import { getPref, setPref, subscribePref } from './preferences'

export interface AppSettings {
  decimalSep: string       // ',' | '.'
  thousandSep: string      // '.' | ',' | ' ' | ''
  dateFormat: string       // 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'YYYY-MM-DD'
  weekStartDay: number     // 0 = Sunday, 1 = Monday
  reportingCurrency: string // 'EUR' — display-only, does not affect stored data
  defaultTransferPayeeName: string // auto-filled as the Payee when a new transaction is marked Transfer, if left blank
  bondAlertLeadDays: number // Dashboard heads-up window for bond maturity/coupon dates
  dividendAlertLeadDays: number // Dashboard heads-up window for security dividend payments
  loanAlertLeadDays: number // Dashboard heads-up window for an upcoming Loan payment (Loan_Next_Due_Date)
  ratingCheckDays: number // Alerts: remind when the credit ratings of a bank or issuer were not checked for this long (0 = off)
  assetCheckMonths: number // Alerts: remind to check the value of each asset, and the shop links Oikos cannot read, after this many months (0 = off)
  changeHistoryDays: number // how long the change history (Tools → Change History) keeps what was changed, so it can be undone
  liveRefreshSeconds: number // auto-refresh interval for price/balance-driven views (0 = off)
  riskFreeRateSource: string // 'eur_estr' | 'us_tbill' — Sharpe Ratio's risk-free rate proxy
  trailingStopPct: number // fixed mode: % below the trailing 1-year high that flags a security's Trailing Stop as triggered
  trailingStopMode: string // 'volatility' (each security's stop = mult × 1-year volatility × √(3/12), within min–max) | 'fixed'
  trailingStopVolMult: number // volatility mode: how many standard deviations of a 3-month move
  trailingStopMinPct: number // volatility mode: the tightest stop
  trailingStopMaxPct: number // volatility mode: the widest stop
  telegramAlerts: boolean // send a Telegram message when Market Watch / Local Market Watch turns red or leaves red (needs TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)
  telegramAlertGroups: Record<string, boolean> // Dashboard alert groups (sr, price, signals, action, events, corporate, portfolio) also sent to Telegram when new — all off by default
  alertGroupOrder: string[] // the user's order of the alert groups, on the Dashboard, the Alerts page and in Telegram — empty = the default order (lib/alerts.ts)
  dashboardAlertGroups: Record<string, boolean> // Dashboard alert groups shown on the Dashboard — a group is shown unless it is set to false here (Telegram has its own list)
  defaultBenchmarkId: number // security id of the benchmark that comparisons (Action backtest) use unless a report picks another — 0 = VWCE
  srAlertMinValue: number // Support / Resistance alerts only for holdings / currency exposure worth at least this many EUR
  priceFeedPauseAfter: number // failed price downloads in a row (per source) before a security is tried only every 6 hours; 0 = never
  homeCountry: string // ISO alpha-2 country of usage ('' = not set) — which market Market Data → Local Market Watch follows
  reconcileDayWindow: number // Import & Reconcile: a statement row and an app transaction this many days apart can still be a possible duplicate
  reconcileAmountTolPct: number // Import & Reconcile: same name, amount up to this % apart → possible duplicate (0 = off)
}

export const SETTINGS_DEFAULTS: AppSettings = {
  decimalSep: ',',
  thousandSep: '.',
  dateFormat: 'DD/MM/YYYY',
  weekStartDay: 1,
  reportingCurrency: 'EUR',
  defaultTransferPayeeName: 'Transfer Money',
  bondAlertLeadDays: 7,
  dividendAlertLeadDays: 3,
  loanAlertLeadDays: 7,
  ratingCheckDays: 90,
  assetCheckMonths: 12,
  changeHistoryDays: 90,
  liveRefreshSeconds: 60,
  riskFreeRateSource: 'eur_estr',
  trailingStopPct: 20,
  trailingStopMode: 'volatility',
  trailingStopVolMult: 2,
  trailingStopMinPct: 15,
  trailingStopMaxPct: 50,
  telegramAlerts: true,
  telegramAlertGroups: {},
  alertGroupOrder: [],
  dashboardAlertGroups: {},
  defaultBenchmarkId: 0,
  srAlertMinValue: 500,
  homeCountry: '',
  reconcileDayWindow: 5,
  priceFeedPauseAfter: 3,
  reconcileAmountTolPct: 5,
}

// Backed by lib/preferences.ts (server-side storage) instead of a standalone
// localStorage key, so settings follow the user across devices/browsers/
// origins. LEGACY_KEY is only read once, to migrate anyone upgrading from the
// old localStorage-only version.
const PREF_KEY = 'app-settings'
const LEGACY_KEY = 'oikos-settings'

let _current: AppSettings = { ...SETTINGS_DEFAULTS, ...getPref(PREF_KEY, SETTINGS_DEFAULTS) }

type Listener = (s: AppSettings) => void
const _listeners = new Set<Listener>()

// Keep _current in sync whenever the underlying preference changes (e.g. once
// the initial backend fetch resolves, possibly with a value saved from a
// different device/browser).
subscribePref(k => {
  if (k === PREF_KEY || k === '*') {
    _current = { ...SETTINGS_DEFAULTS, ...getPref(PREF_KEY, SETTINGS_DEFAULTS) }
    _listeners.forEach(fn => fn(_current))
  }
})

export function loadSettings(): AppSettings {
  const hasMigrated = getPref<AppSettings | undefined>(PREF_KEY, undefined) !== undefined
  if (!hasMigrated) {
    try {
      const legacyRaw = localStorage.getItem(LEGACY_KEY)
      if (legacyRaw) {
        setPref(PREF_KEY, { ...SETTINGS_DEFAULTS, ...JSON.parse(legacyRaw) })
        localStorage.removeItem(LEGACY_KEY)
      }
    } catch { /* ignore */ }
  }
  _current = { ...SETTINGS_DEFAULTS, ...getPref(PREF_KEY, SETTINGS_DEFAULTS) }
  return _current
}

export function saveSettings(s: AppSettings): void {
  _current = { ...s }
  setPref(PREF_KEY, s)
  _listeners.forEach(fn => fn(_current))
}

export function getSettings(): AppSettings {
  return _current
}

// Simple pub/sub so React components can re-render when settings change
export function subscribeSettings(fn: Listener): () => void {
  _listeners.add(fn)
  return () => _listeners.delete(fn)
}

// ── Reporting currency FX (runtime-only, not persisted) ───────────────────────
// rate = units of reportingCurrency per 1 EUR  (EUR→EUR = 1.0)
const CURRENCY_SYMBOLS: Record<string, string> = {
  EUR: '€', USD: '$', GBP: '£', JPY: '¥', CHF: 'Fr',
  CAD: 'C$', AUD: 'A$', NZD: 'NZ$', SEK: 'kr', NOK: 'kr',
  DKK: 'kr', HUF: 'Ft', CZK: 'Kč', PLN: 'zł', RON: 'lei',
  BGN: 'лв', HRK: 'kn', TRY: '₺', RUB: '₽', CNY: '¥',
  HKD: 'HK$', SGD: 'S$', KRW: '₩', INR: '₹', BRL: 'R$',
  MXN: '$', ZAR: 'R', SAR: '﷼', AED: 'د.إ', ILS: '₪',
  THB: '฿', IDR: 'Rp', MYR: 'RM', PHP: '₱', PKR: '₨',
}

let _reportingRate = 1.0
let _reportingSymbol = '€'

export function getCurrencySymbol(currencyCode: string): string {
  return CURRENCY_SYMBOLS[currencyCode] ?? currencyCode
}

export function setReportingFx(rate: number, currencyCode: string): void {
  _reportingRate = rate
  _reportingSymbol = getCurrencySymbol(currencyCode)
  _listeners.forEach(fn => fn(_current))
}

export function getReportingFx(): { rate: number; symbol: string } {
  return { rate: _reportingRate, symbol: _reportingSymbol }
}
