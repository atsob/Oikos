import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { getSettings, getReportingFx, getCurrencySymbol } from './settings'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

function _formatNumber(abs: number, decimals: number, trimZeros = false): string {
  const { decimalSep, thousandSep } = getSettings()
  const [intPart, rawDec] = abs.toFixed(decimals).split('.')
  const thousands = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousandSep)
  if (!decimals) return thousands
  const decPart = trimZeros ? (rawDec ?? '').replace(/0+$/, '') : rawDec
  return decPart ? `${thousands}${decimalSep}${decPart}` : thousands
}

// fmtQty: like fmtNum but trims insignificant trailing zeros (good for quantities)
export function fmtQty(value: number | null | undefined, maxDecimals = 8): string {
  if (value == null) return '—'
  const n = Number(value)
  if (isNaN(n)) return '—'
  return (n < 0 ? '-' : '') + _formatNumber(Math.abs(n), maxDecimals, true)
}

export function fmt(value: number | null | undefined, decimals = 2, prefix = '') {
  if (value == null) return '—'
  const n = Number(value)
  if (isNaN(n)) return '—'
  const formatted = _formatNumber(Math.abs(n), decimals)
  return `${n < 0 ? '-' : ''}${prefix}${formatted}`
}

export function fmtEur(value: number | null | undefined) {
  if (value == null) return '—'
  const { rate, symbol } = getReportingFx()
  // rate = EUR per 1 unit of reporting currency (e.g. 0.8768 for USD means 1 USD = 0.8768 EUR)
  // so EUR → reporting currency = amount_eur / rate
  return fmt(rate === 0 ? 0 : Number(value) / rate, 2, symbol)
}

export function fmtNum(value: number | null | undefined, decimals = 2): string {
  return fmt(value, decimals)
}

// fmtCur: format a value that is already denominated in a specific currency
// (e.g. a security's native price, or a non-EUR account's own transaction
// amount) — no FX conversion, just the right symbol. Unlike fmtEur, which
// assumes its input is a EUR amount and converts it into the user's chosen
// reporting currency, this is for values that were never in EUR to begin with.
export function fmtCur(value: number | null | undefined, currencyCode: string | null | undefined): string {
  if (value == null) return '—'
  return fmt(value, 2, getCurrencySymbol(currencyCode || 'EUR'))
}

// An amount as plain text to type over: no thousands separators, the user's decimal separator, no needless zeros.
export function amountForEdit(value: number | null | undefined): string {
  if (value == null || isNaN(value)) return ''
  return String(Math.round(value * 1e4) / 1e4).replace('.', getSettings().decimalSep)
}

// Typed text to a number, whichever separator was used: '' is null, text that is no number undefined. "1.250" is 1250 only when the dot is the user's
// thousands separator.
export function parseAmount(text: string): number | null | undefined {
  const { decimalSep, thousandSep } = getSettings()
  let t = text.replace(/[\s€$£]/g, '')
  if (!t) return null
  const sep = thousandSep.trim()
  if (sep) {
    const grouped = t.replace(/^-/, '').split(decimalSep)[0].split(sep)
    if (grouped.length > 1 && (t.includes(decimalSep) || grouped.slice(1).every(g => g.length === 3))) t = t.split(sep).join('')
  }
  t = t.replace(decimalSep, '.').replace(',', '.')
  return /^-?(\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : undefined
}

// Amounts inside a sentence written by the server ("€344,831.41") in the user's separators and reporting currency.
export function localAmounts(text: string): string {
  return text.replace(/€(-?\d{1,3}(?:,\d{3})*\.\d{2})/g, (_, n: string) => fmtEur(Number(n.replace(/,/g, ''))))
}

export function fmtPct(value: number | null | undefined, decimals = 1): string {
  if (value == null) return '—'
  const n = Number(value)
  if (isNaN(n)) return '—'
  return (n < 0 ? '-' : '') + _formatNumber(Math.abs(n), decimals) + '%'
}

// Local date parts, not toISOString() (which converts to UTC first) — in a
// timezone ahead of UTC (e.g. Europe/Athens), formatting "now" or a
// locally-constructed calendar date via toISOString() would silently roll
// the date back a day whenever the local wall-clock time, converted to UTC,
// crosses back into the previous UTC calendar day (routinely true for the
// first few hours after local midnight).
export function toLocalISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function todayLocal(): string {
  return toLocalISODate(new Date())
}

/** Whole days from now until the start of a YYYY-MM-DD date (negative once past). */
export function daysUntil(isoDate: string): number {
  return Math.ceil((new Date(isoDate + 'T00:00:00').getTime() - Date.now()) / 86400000)
}

/** The current time in whole seconds since the epoch. */
export function nowSeconds(): number {
  return Date.now() / 1000
}

/** The local date `days` days before today, as YYYY-MM-DD. */
export function daysAgoLocal(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() - days)
  return toLocalISODate(d)
}

/** A timestamp (ISO with time) as the App Settings date format plus the local time, 24-hour. */
export function fmtDateTime(ts: string | null | undefined, seconds = false): string {
  if (!ts) return '—'
  const d = new Date(ts)
  if (isNaN(d.getTime())) return String(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${fmtDate(toLocalISODate(d))} ${p(d.getHours())}:${p(d.getMinutes())}${seconds ? ':' + p(d.getSeconds()) : ''}`
}

/** A date (YYYY-MM-DD) or a month (YYYY-MM) in the App Settings format: a month as MM/YYYY, or YYYY-MM for ISO. */
export function fmtDateOrMonth(v: string | null | undefined): string {
  if (!v) return '—'
  const s = String(v)
  if (/^\d{4}-\d{2}$/.test(s)) return getSettings().dateFormat === 'YYYY-MM-DD' ? s : `${s.slice(5, 7)}/${s.slice(0, 4)}`
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? fmtDate(s) : s
}

/** A timestamp's local calendar day in the App Settings date format. */
export function fmtDay(ts: string | null | undefined): string {
  if (!ts) return '—'
  const d = new Date(ts)
  return isNaN(d.getTime()) ? String(ts) : fmtDate(toLocalISODate(d))
}

export function fmtDate(date: string | null | undefined): string {
  if (!date) return '—'
  const iso = date.slice(0, 10) // YYYY-MM-DD
  const { dateFormat } = getSettings()
  if (dateFormat === 'DD/MM/YYYY') return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`
  if (dateFormat === 'MM/DD/YYYY') return `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`
  return iso // YYYY-MM-DD
}

// ── Plotly dark-mode helpers ──────────────────────────────────────────────────
const DARK_BG   = '#1e293b'
const DARK_GRID = '#334155'
const DARK_TICK = '#94a3b8'
const DARK_TEXT = '#e2e8f0'

export function plotLayout(isDark: boolean): Record<string, unknown> {
  if (!isDark) return { paper_bgcolor: 'white', plot_bgcolor: 'white' }
  return {
    paper_bgcolor: DARK_BG,
    plot_bgcolor:  DARK_BG,
    font: { color: DARK_TEXT },
  }
}

export function plotAxis(isDark: boolean, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  if (!isDark) return overrides
  return { gridcolor: DARK_GRID, linecolor: DARK_GRID, zerolinecolor: DARK_GRID, color: DARK_TICK, ...overrides }
}

// The other account of a transfer, with its direction: money leaving this account goes "→ to" it, money arriving
// came "← from" it. One column serves both legs, so the arrow is what tells them apart.
export function transferLabel(account: unknown, amount: unknown): string {
  if (account == null || account === '') return ''
  return `${Number(amount ?? 0) > 0 ? '←' : '→'} ${String(account)}`
}
export function transferTooltip(account: unknown, amount: unknown): string | undefined {
  if (account == null || account === '') return undefined
  return `${Number(amount ?? 0) > 0 ? 'Transfer from' : 'Transfer to'} ${String(account)}`
}
