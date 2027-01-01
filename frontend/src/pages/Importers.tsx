import { refreshImportAlerts } from '@/lib/alerts'
import { useState, useRef, useEffect } from 'react'
import logoIb from '../assets/brokers/ib.png'
import logoRevolut from '../assets/brokers/revolut.png'
import logoSaxo from '../assets/brokers/saxo.png'
import logoCoinbase from '../assets/brokers/coinbase.png'
import logoCryptocom from '../assets/brokers/cryptocom.png'
import logoCapitalcom from '../assets/brokers/capitalcom.png'
import logoFxpro from '../assets/brokers/fxpro.png'
import logoEnableBanking from '../assets/brokers/enablebanking.png'
import { usePersist } from '@/lib/hooks'
import { useLocation, useSearchParams, useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { PageHeader, Card, CardHeader, CardTitle, CardBody, Button, Select, Spinner, ColHeader, AccountOptions, DateInput } from '@/components/ui'
import { useSortTable } from '@/lib/uiHooks'
import { ArrowLeft, Upload, CheckCircle, XCircle, Trash2, Edit2, RefreshCw, ChevronDown, ChevronUp, AlertTriangle } from 'lucide-react'
import { useImportSuggestions } from '@/lib/importSuggestions'
import { fmtNum, todayLocal, nowSeconds } from '@/lib/utils'
import { apiErrorMsg } from '@/lib/apiError'
import { getSettings } from '@/lib/settings'
import {
  getBankAccounts, getAllAccounts, getImportProfiles, createImportProfile, deleteImportProfile,
  getPayeeRules, createPayeeRule, updatePayeeRule, deletePayeeRule,
  getBankPayees as getPayees, getBankCategories as getCategories, getPayeeCategoryUsage,
  parseStatement, matchStatement, matchRowsByHand, applyBankImport, getBalanceAt, undoImportDeletes, brokerReconcile, brokerReconcileApply,
  getReconciliationHistoryAccounts, getReconciliationHistory, ibFlexFetch, ibFlexParse, ibFlexImport, saveSecurityMappings,
  revtParse, revtImport, revsParse, revsImport, importFile,
  getImporterSettings, saveImporterSettings, getLinkedAccount,
  ebStatus, ebSaveCredentials, ebBanks, ebStartAuth, ebFinishAuth, ebDisconnect, ebSaveAccountMap, ebSetAccountOption, ebLinked, ebFetch,
  saxoGetSettings, saxoSaveAccountMap, saxoSaveChargePayee, saxoGetAuthUrl, saxoExchangeCode, saxoSession, saxoSaveCredentials,
  saxoFetchAccounts, saxoFetchTrades, saxoImport,
  saxoPdfPreview, saxoPdfImport,
  coinbaseGetSettings, coinbaseTest, coinbaseFetch, coinbaseImport,
  cryptocomGetSettings, cryptocomTest, cryptocomFetch, cryptocomImport,
  capitalcomParse, capitalcomImport,
  fxproParse, fxproImport, alphaFinanceParse, alphaFinanceImport,
  getSecurities,
  getQifOptions, qifParse, qifImport, qifClearImpact,
  type QifAccountAction,
} from '@/lib/api'
import { useOnChange } from '@/lib/useOnChange'
import { ImportChecks } from '@/components/ImportChecks'

// ── Helpers ───────────────────────────────────────────────────────────────────

const fmt2 = (n: number) => fmtNum(n, 2)

/** Load saved importer settings and return a save function. Settings are applied once per mount via the `apply` callback.
 *  A save merges into what is stored and updates the cached copy too, so coming back to the tab in the same session shows
 *  the last choice, not the one loaded when the tab was first opened. */
function useImporterSettings(key: string, apply: (s: Record<string, unknown>) => void) {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['importer-settings', key], queryFn: () => getImporterSettings(key), staleTime: Infinity })
  const applied = useRef(false)
  useEffect(() => {
    if (applied.current || !q.data) return
    applied.current = true
    if (Object.keys(q.data).length > 0) apply(q.data)
  }, [q.data])  // eslint-disable-line react-hooks/exhaustive-deps
  const save = async (data: Record<string, unknown>) => {
    // Never write a partial save over settings that have not loaded yet: load them first.
    const cur = (qc.getQueryData(['importer-settings', key]) as Record<string, unknown> | undefined)
      ?? await qc.fetchQuery({ queryKey: ['importer-settings', key], queryFn: () => getImporterSettings(key), staleTime: Infinity }).catch(() => null)
    if (cur === null) return
    const merged = { ...cur, ...data }
    qc.setQueryData(['importer-settings', key], merged)
    return saveImporterSettings(key, merged).catch(() => {})
  }
  return save
}

/** What the last run of an importer used (the date range) and when it ran — remembered with the user's other preferences, so it follows them across
 *  browsers and devices. The dates are put back in the fields the first time the tab is opened; `remember` records a preview or an import.
 *  `start`: opened from an alert, which needs the dates from this day on; the usual dates are kept for the next visit. */
type LastRun = { from?: string; to?: string; preview_at?: string; import_at?: string }
function useLastRun(key: string, setFrom: (v: string) => void, setTo: (v: string) => void, start?: string | null) {
  const [last, setLast] = usePersist<LastRun | null>(`importer_last_run_${key}`, null)
  const restored = useRef(false)
  useEffect(() => {
    if (restored.current || (!last && !start)) return
    restored.current = true
    if (start) { setFrom(start); setTo(''); return }
    if (!last) return
    if (last.from) setFrom(last.from)
    if (last.to) setTo(last.to)
  }, [last]) // eslint-disable-line react-hooks/exhaustive-deps
  const remember = (from: string, to: string, kind: 'preview' | 'import') =>
    setLast({ ...(last ?? {}), ...(start ? {} : { from, to }), [`${kind}_at`]: new Date().toISOString() })
  return { last, remember }
}

// Runs an import once: the second click of a double click comes before the button is drawn as disabled, and would import
// everything twice.
function useOnce(mut: { mutate: (v: void, o?: { onSettled?: () => void }) => void }) {
  const busy = useRef(false)
  return () => {
    if (busy.current) return
    busy.current = true
    mut.mutate(undefined, { onSettled: () => { setTimeout(() => { busy.current = false }, 500) } })
  }
}

function LastRunNote({ last, to }: { last: LastRun | null; to: string }) {
  if (!last || (!last.preview_at && !last.import_at)) return null
  const when = (iso?: string) => iso ? new Date(iso).toLocaleString() : null
  const today = new Date().toISOString().slice(0, 10)
  return (
    <div className="text-xs text-slate-500 space-y-0.5">
      <p>
        {last.import_at ? <>Last import: <b>{when(last.import_at)}</b></> : <>Last preview: <b>{when(last.preview_at)}</b></>}
        {' '}— range used: {last.from || 'start'} → {last.to || 'today (open-ended)'}. The dates above are filled in from it.
      </p>
      {to && to < today && <p className="text-amber-700">⚠ "To" is in the past ({to}) — anything newer than that is left out. Clear it to import up to today.</p>}
    </div>
  )
}

function FileDropZone({ accept, onChange, label }: { accept: string; onChange: (f: File) => void; label?: string }) {
  const ref = useRef<HTMLInputElement>(null)
  return (
    <div
      className="border-2 border-dashed border-slate-300 rounded-lg p-6 text-center cursor-pointer hover:border-blue-400 transition-colors"
      onClick={() => ref.current?.click()}
    >
      <Upload size={20} className="mx-auto text-slate-400 mb-1" />
      <p className="text-sm text-slate-500">{label ?? 'Click to select file'}</p>
      <input ref={ref} type="file" className="hidden" accept={accept}
        onChange={e => { const f = e.target.files?.[0]; if (f) onChange(f) }} />
    </div>
  )
}

/** Status of a preview row. For a row already in the app, `reconciled` tells whether that row is reconciled
 *  (true / false); null means it has nothing to reconcile (an investment without a cash leg), undefined: not known. */
function StatusBadge({ status, reconciled }: { status: string; reconciled?: boolean | null }) {
  const map: Record<string, string> = {
    exists: 'bg-green-100 text-green-700',
    matched: 'bg-green-100 text-green-700',
    likely_dup: 'bg-yellow-100 text-yellow-700',
    possible_dup: 'bg-yellow-100 text-yellow-700',
    new: 'bg-blue-100 text-blue-700',
    ignored: 'bg-gray-100 text-gray-500',
    cent_diff: 'bg-yellow-100 text-yellow-700',
    wrong_date: 'bg-yellow-100 text-yellow-700',
    split: 'bg-green-50 text-green-700',
    combined: 'bg-green-100 text-green-700',
    linked: 'bg-green-100 text-green-700',
    oikos_dup: 'bg-red-100 text-red-700',
    oikos_pending: 'bg-slate-100 text-slate-600',
    oikos_only: 'bg-orange-100 text-orange-700',
    oikos_later: 'bg-slate-100 text-slate-600',
    in_oikos: 'bg-green-100 text-green-700',
  }
  const label: Record<string, string> = {
    exists: '✅ Exists', matched: '✅ Matched', likely_dup: '⚠️ Likely Dup', possible_dup: '⚠️ Possible Dup',
    new: '🆕 New', ignored: '⏭️ Ignored',
    cent_diff: '≈ Cents off', wrong_date: '📅 Other date', split: '🧩 Split in Oikos',
    combined: '🔗 One entry in Oikos', linked: '🔗 Matched by you',
    oikos_dup: '♊ Duplicate in Oikos', oikos_pending: '⏳ Not posted yet', oikos_only: '📒 Only in Oikos', oikos_later: '⏳ After this statement', in_oikos: '✅ In Oikos',
  }
  return (
    <span className="status-badge inline-flex items-center whitespace-nowrap">
      <span className={`px-2 py-0.5 rounded text-xs font-medium ${map[status] ?? ''}`}>{label[status] ?? status}</span>
      <ReconciledTag value={reconciled} />
    </span>
  )
}

/** Beside the status of a row already in the app: whether that row is reconciled (nothing for null / undefined). */
function ReconciledTag({ value }: { value?: boolean | null }) {
  if (value === true) return <span className="ml-1 px-1.5 py-0.5 rounded text-xs bg-slate-100 text-slate-600 whitespace-nowrap"
    title="The matching transaction in the app is already reconciled">🔒 Reconciled</span>
  if (value === false) return <span className="ml-1 px-1.5 py-0.5 rounded text-xs bg-orange-50 text-orange-600 whitespace-nowrap"
    title="The matching transaction in the app is not reconciled yet">Not reconciled</span>
  return null
}

/** Checkbox cell for a broker preview row — records already imported ("exists") can't be re-selected. */
function ImportCheckboxCell({ status, checked, onToggle }: { status: string; checked: boolean; onToggle: (v: boolean) => void }) {
  if (status === 'exists' || status === 'in_oikos') return <span className="text-xs text-slate-300">—</span>
  return <input type="checkbox" checked={checked} onChange={e => onToggle(e.target.checked)} className="rounded" />
}

/** Header "select all" checkbox for a broker preview table's Import column. */
function SelectAllCheckbox({ records, selected, setSelected, keyField = 'desc' }: {
  records: Record<string, unknown>[]
  selected: Set<string>
  setSelected: React.Dispatch<React.SetStateAction<Set<string>>>
  keyField?: string
}) {
  const keys = records.filter(r => r.status !== 'exists' && r.status !== 'in_oikos').map(r => String(r[keyField]))
  const allChecked = keys.length > 0 && keys.every(k => selected.has(k))
  return (
    <input type="checkbox" checked={allChecked} className="rounded"
      onChange={e => setSelected(prev => {
        const next = new Set(prev)
        keys.forEach(k => e.target.checked ? next.add(k) : next.delete(k))
        return next
      })}
    />
  )
}

/** Default selection for a freshly-parsed preview table: only clean "new" rows — likely-dup rows start unchecked so a probable duplicate is never imported without a deliberate opt-in. */
function defaultSelection(records: Record<string, unknown>[], keyField = 'desc'): Set<string> {
  return new Set(records.filter(r => r.status === 'new').map(r => String(r[keyField])))
}

/** A tab with a logo shows the logo instead of its leading emoji (the tab's name, with the emoji, stays its saved key). */
function SubTabs({ tabs, active, onChange, logos }: { tabs: string[]; active: string; onChange: (t: string) => void; logos?: Record<string, string> }) {
  return (
    <div className="flex gap-1 border-b border-slate-200 mb-4 flex-wrap">
      {tabs.map(t => (
        <button key={t} onClick={() => onChange(t)}
          className={`px-3 py-1.5 text-sm font-medium rounded-t border-b-2 transition-colors inline-flex items-center gap-1.5 ${active === t
            ? 'border-blue-500 text-blue-700 bg-blue-50'
            : 'border-transparent text-slate-500 hover:text-slate-700'}`}
        >{logos?.[t]
          ? <><img src={logos[t]} alt="" className="w-4 h-4 rounded-sm shrink-0" />{t.replace(/^\S+\s+/, '')}</>
          : t}</button>
      ))}
    </div>
  )
}

function InfoBox({ children }: { children: React.ReactNode }) {
  return <div className="bg-blue-50 text-blue-800 rounded-lg p-3 text-sm mb-4">{children}</div>
}

function ErrorBox({ msg }: { msg: string }) {
  return <div className="bg-red-50 text-red-700 rounded-lg p-3 text-sm flex gap-2 whitespace-pre-line"><XCircle size={16} className="shrink-0 mt-0.5" />{msg}</div>
}

// Prefer the backend's actual error detail (FastAPI's HTTPException body) over
// axios's generic "Request failed with status code NNN" message.
function WarnBox({ msg }: { msg: string }) {
  return <div className="bg-amber-50 text-amber-800 border border-amber-200 rounded-lg p-3 text-sm flex gap-2"><AlertTriangle size={16} className="shrink-0 mt-0.5" />{msg}</div>
}

// Enable Banking: a bank login that worked but shared no accounts — what to do about it
const EB_NO_ACCOUNTS = "No accounts came through. With a restricted Enable Banking application (the usual personal set-up), the bank shares only the accounts linked to the application: in the Enable Banking Control Panel, open your application, use Link accounts for this bank, then Disconnect here and connect it again. Some accounts (savings accounts at some banks) are not shared through open banking at all."

function SuccessBox({ msg }: { msg: string }) {
  return <div className="bg-green-50 text-green-700 rounded-lg p-3 text-sm flex gap-2"><CheckCircle size={16} className="shrink-0 mt-0.5" />{msg}</div>
}

// ── Bank → Import & Reconcile ─────────────────────────────────────────────────

function ImportReconcileTab({ startAccountId = null, startFromBank = false, startDate = null }: { startAccountId?: number | null; startFromBank?: boolean; startDate?: string | null }) {
  const qcReconcile = useQueryClient()
  const [step, setStep] = useState(1)
  // Opened from Enable Banking's Import button (that account, from the bank) or from a register's Import button (that account).
  const [accountId, setAccountId] = useState<number | null>(startAccountId)
  const [profileId, setProfileId] = useState<number | null>(null)
  const [file, setFile] = useState<File | null>(null)
  // profilePerAccount: {account_id: profile_id} — last profile used per account
  const [profilePerAccount, setProfilePerAccount] = useState<Record<number, number>>({})
  const [ebLastTo, setEbLastTo] = useState<Record<number, string>>({})   // per account: end date of the last bank fetch
  // per account: the last source chosen (from the bank or a statement file)
  const [sourcePerAccount, setSourcePerAccount] = useState<Record<number, 'file' | 'bank'>>({})
  const saveSettings = useImporterSettings('bank_import', s => {
    if (s.account_id && !startAccountId) setAccountId(s.account_id as number)
    if (s.profile_per_account) setProfilePerAccount(s.profile_per_account as Record<number, number>)
    if (s.source_per_account) setSourcePerAccount(s.source_per_account as Record<number, 'file' | 'bank'>)
    if (s.eb_last_to) setEbLastTo(s.eb_last_to as Record<number, string>)
  })

  useEffect(() => { if (startAccountId) saveSettings({ account_id: startAccountId }) }, [])  // eslint-disable-line react-hooks/exhaustive-deps

  // When account changes, restore last-used profile for that account
  if (useOnChange([accountId, profilePerAccount])) setProfileId(accountId && profilePerAccount[accountId] ? profilePerAccount[accountId] : null)
  // Picking a profile is remembered for the account straight away, not only after Parse & Match.
  const chooseProfile = (id: number | null) => {
    setProfileId(id)
    if (!accountId || !id) return
    const newMap = { ...profilePerAccount, [accountId]: id }
    setProfilePerAccount(newMap)
    saveSettings({ profile_per_account: newMap })
  }
  const [parsedRows, setParsedRows] = useState<Record<string, unknown>[]>([])
  const [reviewRows, setReviewRows] = useState<Record<string, unknown>[]>([])
  const [payeeAssign, setPayeeAssign] = useState<Record<number, { payee_name: string; category_id: number | null }>>({})
  const [notes, setNotes] = useState('')
  const [result, setResult] = useState<Record<string, unknown> | null>(null)
  const [reviewFilter, setReviewFilter] = useState<string | null>(null)   // a counter clicked: only those rows
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)           // a row and the row it relates to, highlighted
  const [manualBal, setManualBal] = useState('')                          // statement closing balance typed in

  // From the bank (Enable Banking): for an account linked in Importers → Bank → Enable Banking, the rows come
  // straight from the bank instead of a statement file, with the bank's balance as the statement balance.
  const [savedSource, setSavedSource] = usePersist<'file' | 'bank'>('bank_import_source', 'bank')
  const [sourceOverride, setSourceOverride] = useState<'bank' | null>(startAccountId && startFromBank ? 'bank' : null)
  // Each account opens on the source last used for it; an account never used yet opens on the last source used anywhere.
  const source = sourceOverride ?? (accountId ? sourcePerAccount[accountId] : undefined) ?? savedSource
  const setSource = (v: 'file' | 'bank') => {
    setSourceOverride(null); setSavedSource(v)
    if (!accountId) return
    const newMap = { ...sourcePerAccount, [accountId]: v }
    setSourcePerAccount(newMap)
    saveSettings({ source_per_account: newMap })
  }
  const ebConnected = useQuery({ queryKey: ['eb-status', 'lite'], queryFn: () => ebStatus(false) })
  const hasBanks = (ebConnected.data?.connections.length ?? 0) > 0
  const [stmtBalance, setStmtBalance] = useState<number | null>(null)
  const [stmtDate, setStmtDate] = useState<string | null>(null)
  const [emptyMsg, setEmptyMsg] = useState('')
  const [linking, setLinking] = useState<{ idx: number; rows: number[] } | null>(null)   // a transaction being matched by hand, and the rows ticked
  const [autoNote, setAutoNote] = useState('')   // the note last filled in from a bank fetch
  // A new account starts over: rows fetched or parsed for the previous one must never be applied to it.
  const clearReview = () => {
    setStep(1); setParsedRows([]); setReviewRows([]); setPayeeAssign({}); setResult(null)
    setStmtBalance(null); setStmtDate(null); setEmptyMsg(''); setReviewFilter(null); setManualBal(''); setLinking(null)
  }
  const changeAccount = (id: number) => {
    setAccountId(id || null)
    setSourceOverride(null)   // the new account opens on its own last source
    if (id) saveSettings({ account_id: id })   // the next visit opens on this account
    clearReview()
    if (notes === autoNote) setNotes('')
  }
  const linked = useQuery({ queryKey: ['eb-linked', accountId], queryFn: () => ebLinked(accountId!), enabled: !!accountId })
  const fromBank = source === 'bank' && !!linked.data?.linked
  // The range starts a week before the end of the last fetch for this account (the overlap is matched, not
  // imported twice), or 30 days back the first time; dates the user changes hold for that account only.
  const [ebRange, setEbRange] = useState<{ acc: number | null; from: string; to: string } | null>(
    startAccountId && startDate ? { acc: startAccountId, from: startDate, to: todayLocal() } : null)
  const shiftDays = (iso: string, days: number) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + days); return d.toISOString().slice(0, 10) }
  const lastTo = accountId ? ebLastTo[accountId] : undefined
  const range = ebRange && ebRange.acc === accountId ? ebRange
    : { acc: accountId, from: lastTo ? shiftDays(lastTo, -7) : shiftDays(todayLocal(), -30), to: todayLocal() }
  const ebFrom = range.from, ebTo = range.to
  const setEbFrom = (v: string) => setEbRange({ ...range, from: v })
  const setEbTo = (v: string) => setEbRange({ ...range, to: v })

  const { data: accounts = [] } = useQuery({ queryKey: ['bank-accounts'], queryFn: getBankAccounts })
  const { data: profiles = [] } = useQuery({ queryKey: ['import-profiles'], queryFn: getImportProfiles })
  const { data: payees = [] } = useQuery({ queryKey: ['payees', 'bank'], queryFn: getPayees })
  const { data: categories = [] } = useQuery({ queryKey: ['categories', 'bank'], queryFn: getCategories })
  const { data: payeeCatUsage = [] } = useQuery({ queryKey: ['payee-category-usage'], queryFn: getPayeeCategoryUsage })

  const [matchedAt, setMatchedAt] = useState(0)   // when the rows on screen were matched
  const suggest = useImportSuggestions(reviewRows, payeeAssign, setPayeeAssign, categories as Record<string, unknown>[], payees as Record<string, unknown>[])

  const parseMut = useMutation({
    mutationFn: () => parseStatement(profileId!, file!),
    onMutate: clearReview,
    onSuccess: async (data) => {
      // Save account + profile mapping so next visit restores both
      if (accountId && profileId) {
        const newMap = { ...profilePerAccount, [accountId]: profileId }
        setProfilePerAccount(newMap)
        saveSettings({ account_id: accountId, profile_per_account: newMap, eb_last_to: ebLastTo })
      }
      const rows: Record<string, unknown>[] = data.rows ?? []
      if (!rows.length) return
      setStmtBalance(null); setStmtDate(null)
      await matchRows(rows)
    },
  })

  const fetchMut = useMutation({
    mutationFn: () => ebFetch({ account_id: accountId!, date_from: ebFrom, date_to: ebTo }),
    onMutate: clearReview,   // a new fetch never shows the previous rows, even when it finds none
    onSuccess: async (data) => {
      const lastTo = { ...ebLastTo, [accountId!]: ebTo }
      setEbLastTo(lastTo)
      setEbRange({ acc: accountId, from: ebFrom, to: ebTo })   // keep the fetched range on screen: the default moves with the new last fetch
      saveSettings({ account_id: accountId, profile_per_account: profilePerAccount, eb_last_to: lastTo })
      setStmtBalance(data.balance?.amount ?? null)
      qcReconcile.invalidateQueries({ queryKey: ['eb-balances'] })   // the fetch stored the bank's new balance
      setStmtDate(data.balance?.date ?? ebTo)
      setEmptyMsg(data.rows.length
        ? (data.cached ? `${data.bank} sent no transactions this time (banks sometimes do for a few minutes after several reads in a row), so these are the ones it sent at the last fetch.` : '')
        : `${data.bank} sent no booked transactions for this account between those dates. Right after several fetches in a row a bank can send none for a few minutes; if you expected some, try again shortly.`)
      const note = `${data.bank}, ${ebFrom} to ${ebTo}`
      if (!notes || notes === autoNote) setNotes(note)   // keep a note the user typed
      setAutoNote(note)
      if (data.rows.length) await matchRows(data.rows as unknown as Record<string, unknown>[])
    },
  })

  // Match statement rows (from a file or the bank) against the account's transactions in the app, on the server
  // (data/bank_match.py, also used by the background checks). It pre-fills the payee and category of new ones too.
  // How far apart two dates or amounts may be is set in Tools → System → App Settings → Import & Reconcile matching.
  async function matchRows(rows: Record<string, unknown>[]) {
      setParsedRows(rows)
      setMatchedAt(Date.now())
      const { reconcileDayWindow, reconcileAmountTolPct } = getSettings()
      const d = await matchStatement({ account_id: accountId!, rows, today: todayLocal(),
        day_window: Math.max(0, Number(reconcileDayWindow ?? 5)), amount_tol_pct: Math.max(0, Number(reconcileAmountTolPct ?? 5)) })
      setPayeeAssign(d.payee_assign)
      setReviewRows(d.rows)
      setStep(2)
      void suggest.load(d.rows, d.payee_assign)   // the list shows first, the suggestions follow
  }
  // A receipt split into items in Oikos. One statement row: "Kiosk −2.80 + Kiosk −12.00". Several payments of one day:
  // every row shows the whole sum, so each can be checked on its own.
  const splitNote = (r: Record<string, unknown>) => {
    const parts = (r.split_parts ?? []) as { label: string; amount: number }[], pays = (r.split_amounts ?? []) as number[]
    const items = parts.map(p => `${p.label} ${fmt2(p.amount)}`).join(' + ')
    const total = fmt2(parts.reduce((t, p) => t + Math.round(p.amount * 100), 0) / 100)
    return pays.length <= 1 ? `In Oikos: ${items}` : `Payments of this day ${pays.map(fmt2).join(' + ')} = ${total}; in Oikos: ${items} = ${total}`
  }

  // Several statement rows that are one transaction in Oikos (status "combined"): what is done to one is done to all.
  const groupOf = (r: Record<string, unknown>) => r.status === 'combined' ? reviewRows.filter(x => (r.split_of as number[]).includes(x._idx as number)) : [r]
  const combinedNote = (r: Record<string, unknown>) =>
    `In Oikos: ${r.match_date} · ${r.match_payee} ${fmt2(Number(r.match_amount))}; at the bank: ${(r.group_amounts as number[]).map(fmt2).join(' + ')} = ${fmt2(Number(r.group_total))}`
  const combinedDiffers = (r: Record<string, unknown>) => !r.same_total || !r.same_splits || r.match_date !== r.group_date

  const linkMut = useMutation({
    mutationFn: (l: { idx: number; rows: number[] }) => {
      const own = reviewRows.find(r => r._idx === l.idx)!
      return matchRowsByHand({ account_id: accountId!, tx_id: Number(own.match_tx_id),
        rows: reviewRows.filter(r => l.rows.includes(r._idx as number)).map(r => ({ _idx: r._idx, date: r.date, description: r.description, amount: r.amount })) })
    },
    onSuccess: (d, l) => {
      const got = new Map(d.rows.map(r => [r._idx as number, r]))
      setReviewRows(prev => {
        const group = prev.filter(r => got.has(r._idx as number)).map(r => ({ ...r, ...got.get(r._idx as number) }))
        return prev.flatMap(r => r._idx === l.idx ? [] : !got.has(r._idx as number) ? [r] : r._idx === group[0]._idx ? group : [])
      })
      setLinking(null); setReviewFilter(null)
    },
  })
  const unlink = (r: Record<string, unknown>) => {
    const ids = groupOf(r).map(g => g._idx), entry = r.entry as Record<string, unknown> | null
    setReviewRows(prev => {
      const next = Math.max(...prev.map(x => x._idx as number)) + 1
      return prev.flatMap(x => {
        const back = ids.includes(x._idx) ? { _idx: x._idx, date: x.date, description: x.description, amount: x.amount, payee: x.payee, status: 'new', action: 'Import', match_tx_id: null, already_reconciled: false } : x
        return x._idx === ids[ids.length - 1] && entry ? [back, { ...entry, _idx: next }] : [back]
      })
    })
  }

  const undoMut = useMutation({ mutationFn: (sid: number) => undoImportDeletes(sid),
    onSuccess: () => {
      qcReconcile.invalidateQueries({ queryKey: ['bank-accounts'] })
      qcReconcile.invalidateQueries({ queryKey: ['balance-at'] })
    } })

  const applyMut = useMutation({
    onMutate: () => undoMut.reset(),   // the undo of an earlier import says nothing about this one
    mutationFn: () => {
      const acc = (accounts as Record<string, unknown>[]).find(a => a.id === accountId)
      return applyBankImport({
        account_id: accountId,
        stmt_date: stmtDate ?? (parsedRows.length ? parsedRows[parsedRows.length - 1].date : null),
        stmt_balance: stmtBalance ?? (manualBal.trim() !== '' && !isNaN(Number(manualBal.replace(',', '.'))) ? Number(manualBal.replace(',', '.')) : null),
        app_balance: acc ? Number(acc.balance) : null,
        notes,
        rows: reviewRows.map(r => ({
          date: r.date,
          description: r.description,
          amount: r.amount,
          action: r.action,
          match_tx_id: r.match_tx_id,
          match_tx_ids: r.match_tx_ids ?? null,
          // Several rows that are one transaction: its first row carries them all, with the whole's date and amount.
          ...(r.status === 'combined' && !r.split_member && (r.action === 'Update' || r.action === 'Reconcile') ? {
            date: r.group_date, amount: r.group_total,
            combine: groupOf(r).map(g => ({ split_id: g.split_id ?? null, amount: g.amount, category_id: g.split_category_id ?? null })),
          } : {}),
          already_reconciled: r.already_reconciled,
          payee_name: payeeAssign[r._idx as number]?.payee_name ?? '',
          category_id: payeeAssign[r._idx as number]?.category_id ?? null,
        })),
      })
    },
    onSuccess: (data) => {
      setResult(data); setStep(3)
      qcReconcile.invalidateQueries({ queryKey: ['bank-accounts'] })
    },
  })
  const runApply = useOnce(applyMut)
  // Once applied, the list is only a record of what was done: applying it again would import the new rows twice.
  const applied = step === 3
  const locked = applied || applyMut.isPending

  const updateRow = (idx: number, field: string, value: unknown) => {
    const row = reviewRows.find(r => r._idx === idx)
    const ids = field === 'action' && row ? groupOf(row).map(g => g._idx) : [idx]
    setReviewRows(prev => prev.map(r => ids.includes(r._idx) ? { ...r, [field]: value } : r))
  }

  const follows = (r: Record<string, unknown>) => r.status === 'combined' && !!r.split_member   // counted with the first row of its transaction
  const nMatched = reviewRows.filter(r => r.action === 'Reconcile' && !r.already_reconciled && !follows(r)).length
  const nUpdate = reviewRows.filter(r => r.action === 'Update' && !follows(r)).length
  // The matched app transaction has another date or amount than the statement row (Update would change it)
  const differs = (r: Record<string, unknown>) =>
    r.match_date !== r.date || Math.abs(Number(r.match_amount) - Number(r.amount)) >= 0.005
  const nImport = reviewRows.filter(r => r.action === 'Import').length
  const nDelete = reviewRows.filter(r => r.action === 'Delete').length
  // Counters, which are also filters of the list
  const isOikos = (r: Record<string, unknown>) => r.source === 'oikos'
  const isLater = (r: Record<string, unknown>) => r.status === 'oikos_later'
  const groups: [string, string, string, (r: Record<string, unknown>) => boolean][] = [
    ['matched', '✅', 'matched', r => r.status === 'matched'],
    ['possible', '⚠️', 'possible dup / to update', r => ['possible_dup', 'cent_diff', 'wrong_date'].includes(String(r.status))],
    ['split', '🧩', 'split in Oikos', r => r.status === 'split'],
    ...(reviewRows.some(r => r.status === 'combined' || r.status === 'linked') ? [['one', '🔗', 'matched to one entry', r => r.status === 'combined' || r.status === 'linked'] as [string, string, string, (r: Record<string, unknown>) => boolean]] : []),
    ['new', '🆕', 'new', r => r.status === 'new'],
    ['oikos', '📒', 'only in Oikos', r => isOikos(r) && !isLater(r)],
    ...(reviewRows.some(isLater) ? [['later', '⏳', 'after this statement', isLater] as [string, string, string, typeof isLater]] : []),
  ]
  const groupColor: Record<string, string> = { matched: 'text-green-600', possible: 'text-yellow-600', split: 'text-green-700', one: 'text-green-700', new: 'text-blue-600', oikos: 'text-orange-600', later: 'text-slate-600' }
  const shownRows = reviewFilter ? reviewRows.filter(groups.find(g => g[0] === reviewFilter)![3]) : reviewRows
  const hovered = hoverIdx != null ? reviewRows.find(r => r._idx === hoverIdx) : undefined
  const relatedRow = (r: Record<string, unknown>) => hovered != null && r._idx !== hoverIdx && (r.twin_idx === hoverIdx
    || hovered.twin_idx === r._idx || ((hovered.split_of as number[] | undefined)?.includes(r._idx as number) ?? false))
  // Balance check: the app's balance on the statement's last date, after what Apply would do, against the statement's.
  const stmtLast = parsedRows.length ? parsedRows.map(r => String(r.date)).sort().slice(-1)[0] : null
  const balDate = stmtDate ?? stmtLast
  // (matchedAt: read again with every fetch or file, never the balance remembered from before the last Apply)
  const balAt = useQuery({ queryKey: ['balance-at', accountId, balDate, matchedAt, result], queryFn: () => getBalanceAt(accountId!, balDate!),
    enabled: !!accountId && !!balDate && step >= 2 })
  const effect = applied ? 0 : reviewRows.reduce((t, r) => {
    if (r.action === 'Import') return t + Number(r.amount)
    if (r.action === 'Delete') return t - Number(r.amount)
    // a draft is not in the balance yet: Apply confirms it
    if (r.action === 'Reconcile' && r.match_draft && r.match_amount != null && !follows(r)) return t + (String(r.match_date) <= String(balDate) ? Number(r.match_amount) : 0)
    if (r.action === 'Update' && r.match_amount != null && !follows(r)) {
      const whole = r.status === 'combined'
      const inNow = !r.match_draft && String(r.match_date) <= String(balDate), inAfter = String(whole ? r.group_date : r.date) <= String(balDate)
      return t - (inNow ? Number(r.match_amount) : 0) + (inAfter ? Number(whole ? r.group_total : r.amount) : 0)
    }
    return t
  }, 0)
  const typedBal = manualBal.trim() !== '' && !isNaN(Number(manualBal.replace(',', '.'))) ? Number(manualBal.replace(',', '.')) : null
  const bankBal = stmtBalance ?? typedBal
  const afterBal = balAt.data ? Math.round((balAt.data.balance + effect) * 100) / 100 : null
  const balDiff = bankBal != null && afterBal != null ? Math.round((bankBal - afterBal) * 100) / 100 : null

  // The category choice of a row: the payee's usual ones first
  const categorySelect = (value: number | null, payee: string, onPick: (id: number | null) => void) => (
    <select value={value ?? ''} onChange={e => onPick(e.target.value ? Number(e.target.value) : null)}
      className="text-xs border border-slate-200 rounded px-1 py-0.5 w-40">
        <option value="">(none)</option>
        {(() => {
          const cats = categories as Record<string, unknown>[]
          const selectedPayee = payee
          // Find top categories for the selected payee, then fall back to overall usage
          const usageRows = (payeeCatUsage as Record<string, unknown>[])
            .filter(u => String(u.payee_name ?? '') === selectedPayee)
          const topIds = usageRows.map(u => Number(u.category_id))
          const top = topIds.length > 0
            ? topIds.slice(0, 8).map(id => cats.find(c => Number(c.id) === id)).filter(Boolean) as Record<string, unknown>[]
            : cats.filter(c => Number(c.usage_count ?? 0) > 0).slice(0, 8)
          const topIdSet = new Set(top.map(c => Number(c.id)))
          const rest = cats.filter(c => !topIdSet.has(Number(c.id)))
          const topLabel = topIds.length > 0 ? `── ${selectedPayee} ──` : '── Most used ──'
          return <>
            {top.length > 0 && <option disabled>{topLabel}</option>}
            {top.map(c => <option key={`top-${c.id}`} value={c.id as number}>{c.name as string}</option>)}
            {top.length > 0 && rest.length > 0 && <option disabled>── All ──</option>}
            {rest.map(c => <option key={c.id as number} value={c.id as number}>{c.name as string}</option>)}
          </>
        })()}
    </select>
  )
  // Match…: the statement rows still new, to tick the ones that are this transaction
  const linkPanel = (own: Record<string, unknown>) => {
    const open = reviewRows.filter(r => r.status === 'new'), picked = open.filter(r => linking!.rows.includes(r._idx as number))
    const sum = picked.reduce((t, r) => t + Math.round(Number(r.amount) * 100), 0) / 100, off = Math.round((sum - Number(own.amount)) * 100) / 100
    return (
      <tr key={`link-${own._idx}`} className="border-b border-slate-100 bg-slate-50">
        <td colSpan={7} className="py-2 px-3">
          <div className="text-slate-600 mb-1">Which rows of the statement are this transaction ({fmt2(Number(own.amount))})? Tick one, or up to four that belong together, such as interest and its tax.</div>
          <div className="max-h-48 overflow-y-auto space-y-0.5">
            {open.map(r => {
              const on = linking!.rows.includes(r._idx as number)
              return (
                <label key={r._idx as number} className="flex items-center gap-2">
                  <input type="checkbox" className="rounded" checked={on} disabled={!on && picked.length >= 4}
                    onChange={() => setLinking(l => l && { ...l, rows: on ? l.rows.filter(i => i !== r._idx) : [...l.rows, r._idx as number] })} />
                  <span className="whitespace-nowrap">{r.date as string}</span>
                  <span className="truncate max-w-[320px]">{r.description as string}</span>
                  <span className={`font-mono ${Number(r.amount) < 0 ? 'text-red-600' : 'text-green-600'}`}>{fmt2(Number(r.amount))}</span>
                </label>
              )
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <Button size="sm" disabled={!picked.length || linkMut.isPending} onClick={() => linkMut.mutate(linking!)}>Match</Button>
            <Button size="sm" variant="secondary" onClick={() => setLinking(null)}>Cancel</Button>
            {picked.length > 0 && <span className={off ? 'text-amber-700' : 'text-green-700'}>Ticked: {fmt2(sum)}{off ? `, ${fmt2(off)} from the one in Oikos. After Match, Update can correct it.` : ', the same amount'}</span>}
            {linkMut.isError && <span className="text-red-600">{apiErrorMsg(linkMut.error)}</span>}
          </div>
        </td>
      </tr>
    )
  }

  return (
    <div className="space-y-6">
      <InfoBox>
        Import a CSV or Excel bank statement, or fetch the transactions straight from the bank for an account linked in
        Enable Banking; match transactions already in the app, import new ones, and mark everything reconciled.
      </InfoBox>

      {/* Step 1: Account + Profile + File */}
      {step >= 1 && (
        <Card>
          <CardHeader><CardTitle>{fromBank ? 'Step 1 — Account & Dates' : 'Step 1 — Account, Profile & File'}</CardTitle></CardHeader>
          <CardBody className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Account</label>
                <Select value={accountId ?? ''} onChange={e => changeAccount(Number(e.target.value))}>
                  <option value="">— select account —</option>
                  <AccountOptions accounts={accounts as Record<string, unknown>[]} />
                </Select>
              </div>
              {!fromBank && (
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Import Profile</label>
                <Select value={profileId ?? ''} onChange={e => chooseProfile(Number(e.target.value) || null)}>
                  <option value="">— select profile —</option>
                  {(profiles as Record<string, unknown>[]).map(p => (
                    <option key={p.profile_id as number} value={p.profile_id as number}>{p.profile_name as string}</option>
                  ))}
                </Select>
              </div>
              )}
            </div>
            {hasBanks && !!accountId && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-xs font-medium text-slate-600">Source</span>
                {([['bank', linked.data?.linked ? `From the bank (${linked.data.bank})` : 'From the bank'], ['file', 'Statement file']] as const).map(([k, label]) => {
                  const on = k === 'bank' ? fromBank : !fromBank
                  return (
                    <button key={k} type="button" onClick={() => setSource(k)} disabled={k === 'bank' && !linked.data?.linked}
                      className={`px-2.5 py-1 rounded text-xs font-medium disabled:opacity-50 ${on ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{label}</button>
                  )
                })}
                {linked.data && !linked.data.linked && (
                  <span className="text-xs text-slate-500">This account is not linked to a bank account: link it in Importers → Bank → Enable Banking.</span>
                )}
              </div>
            )}
            {fromBank ? (
              <div className="space-y-3">
                <div className="flex flex-wrap gap-3 items-end">
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">From</label>
                    <DateInput className="w-36" value={ebFrom} onChange={e => setEbFrom(e.target.value)} />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">To</label>
                    <DateInput className="w-36" value={ebTo} onChange={e => setEbTo(e.target.value)} />
                  </div>
                </div>
                <p className="text-xs text-slate-500">
                  {linked.data?.account || 'Bank account'} {linked.data?.iban && <span className="font-mono">({linked.data.iban})</span>} at {linked.data?.bank}.
                  Only booked transactions are fetched; pending ones come once the bank books them.
                  {accountId && ebLastTo[accountId] && <> Last fetched up to {ebLastTo[accountId]}.</>}
                </p>
                <Button disabled={!accountId || !ebFrom || fetchMut.isPending} onClick={() => fetchMut.mutate()}>
                  {fetchMut.isPending ? <><Spinner size={14} /> Fetching from the bank…</> : <>Fetch &amp; Match</>}
                </Button>
                {fetchMut.isError && <ErrorBox msg={apiErrorMsg(fetchMut.error)} />}
                {emptyMsg && !fetchMut.isPending && <InfoBox>{emptyMsg}</InfoBox>}
              </div>
            ) : (<>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Statement File (CSV / XLSX)</label>
              {file ? (
                <div className="flex items-center gap-3 p-3 bg-slate-50 rounded-lg border border-slate-200">
                  <CheckCircle size={16} className="text-green-500" />
                  <span className="text-sm font-medium">{file.name}</span>
                  <span className="text-xs text-slate-400">{(file.size / 1024).toFixed(1)} KB</span>
                  <button className="ml-auto text-xs text-red-500 hover:underline" onClick={() => setFile(null)}>Remove</button>
                </div>
              ) : (
                <FileDropZone accept=".csv,.xlsx,.xls" onChange={setFile} label="Click to select CSV or Excel file" />
              )}
            </div>
            <Button
              disabled={!accountId || !profileId || !file || parseMut.isPending}
              onClick={() => parseMut.mutate()}
            >
              {parseMut.isPending ? <><Spinner size={14} /> Parsing…</> : <>Parse & Match</>}
            </Button>
            {parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}
            </>)}
          </CardBody>
        </Card>
      )}

      {/* Step 2: Review */}
      {step >= 2 && reviewRows.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Step 2 — Review & Assign</CardTitle>
            <div className="flex flex-wrap gap-2 text-sm text-slate-600 mt-1 items-center">
              {groups.map(([key, icon, label, test]) => {
                const n = reviewRows.filter(test).length
                if (!n && key !== 'matched' && key !== 'new') return null
                return (
                  <button key={key} type="button" onClick={() => setReviewFilter(reviewFilter === key ? null : key)}
                    title={reviewFilter === key ? 'Show all rows' : 'Show only these rows'}
                    className={`px-2 py-0.5 rounded ${groupColor[key]} ${reviewFilter === key ? 'bg-slate-200 font-semibold' : 'hover:bg-slate-100'}`}>
                    {icon} {n} {label}
                  </button>
                )
              })}
              <span className="text-slate-500 px-2">🔒 {reviewRows.filter(r => r.status !== 'new' && r.already_reconciled).length} already reconciled</span>
            </div>
            <p className="text-xs text-slate-500 mt-1">🏦 a row of the statement · 📒 a transaction in Oikos that is not in the statement. Hover a row to highlight the one it relates to.</p>
          </CardHeader>
          <CardBody>
            <fieldset disabled={locked} className={`min-w-0 ${applied ? 'opacity-60' : ''}`}>
            {!applied && suggest.bar}
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-1 px-2 text-left">Date</th>
                    <th className="py-1 px-2 text-left">Description</th>
                    <th className="py-1 px-2 text-right">Amount</th>
                    <th className="py-1 px-2 text-left">Status</th>
                    <th className="py-1 px-2 text-left">Action</th>
                    <th className="py-1 px-2 text-left">Payee</th>
                    <th className="py-1 px-2 text-left">Category</th>
                  </tr>
                </thead>
                <tbody>
                  {shownRows.flatMap(r => [(
                    <tr key={r._idx as number} onMouseEnter={() => setHoverIdx(r._idx as number)} onMouseLeave={() => setHoverIdx(null)}
                      className={`border-b border-slate-100 ${relatedRow(r) ? 'bg-sky-100' : isOikos(r) && !isLater(r) ? 'bg-orange-50/60 hover:bg-orange-100/60' : 'hover:bg-slate-50'}`}>
                      <td className="py-1 px-2 whitespace-nowrap">
                        <span className="mr-1" title={isLater(r) ? "In Oikos, dated after the statement's last row" : isOikos(r) ? 'In Oikos, not in the statement' : 'A row of the statement'}>{isOikos(r) ? '📒' : '🏦'}</span>
                        {r.date as string}
                      </td>
                      <td className="py-1 px-2 max-w-[260px]">
                        <div className="truncate" title={r.description as string}>{r.description as string}</div>
                        {isOikos(r) && !!r.payee && r.payee !== r.description && (
                          <div className="text-[11px] text-slate-500 truncate">{r.payee as string}</div>
                        )}
                        {isOikos(r) && r.status === 'oikos_dup' && (
                          <div className="text-[11px] text-red-600">The same amount is matched to the statement row above: this one looks entered twice.</div>
                        )}
                        {!isOikos(r) && !!r.match_draft && (r.action === 'Reconcile' || r.action === 'Update') && (
                          <div className="text-[11px] text-sky-700">Matched to a recurring draft in Oikos: it is confirmed when you apply, not imported again.</div>
                        )}
                        {suggest.line(r)}
                        {r.status === 'split' && (
                          <div className="text-[11px] text-slate-500 truncate" title={splitNote(r)}>{splitNote(r)}</div>
                        )}
                        {r.status === 'combined' && !r.split_member && (
                          <div className={`text-[11px] ${combinedDiffers(r) ? 'text-amber-700' : 'text-slate-500'}`}>
                            {combinedNote(r)}
                            {!r.same_total && !r.can_update && <> · Oikos cannot change it here: {r.update_why as string}.</>}
                          </div>
                        )}
                        {r.status === 'combined' && !!r.can_update && (r.split_id == null
                          ? <div className="text-[11px] text-amber-700">Not a split in Oikos yet{r.action === 'Update' ? ': Update adds it' : ''}</div>
                          : Math.abs(Number(r.split_amount) - Number(r.amount)) >= 0.005 && (
                            <div className="text-[11px] text-amber-700">Split in Oikos: {r.split_category as string} {fmt2(Number(r.split_amount))}{r.action === 'Update' ? ` → ${fmt2(Number(r.amount))}` : ''}</div>))}
                        {(r.status === 'combined' || r.status === 'linked') && !r.split_member && !applied && (
                          <button type="button" className="text-[11px] text-blue-600 hover:underline" onClick={() => unlink(r)}>Undo this match</button>
                        )}
                        {!isOikos(r) && r.status !== 'split' && r.status !== 'combined' && r.match_tx_id != null && differs(r) && (
                          <div className="text-[11px] text-slate-500 truncate" title="The transaction in Oikos it was matched to">
                            In Oikos:{' '}
                            <span className={r.match_date !== r.date ? 'text-amber-600 font-semibold' : ''}>{r.match_date as string}</span>{' · '}
                            <span className={`font-mono ${Math.abs(Number(r.match_amount) - Number(r.amount)) >= 0.005 ? 'text-amber-600 font-semibold' : ''}`}>
                              {fmt2(Number(r.match_amount))}</span>{' · '}
                            {r.match_payee as string}
                          </div>
                        )}
                      </td>
                      <td className={`py-1 px-2 text-right font-mono ${Number(r.amount) < 0 ? 'text-red-600' : 'text-green-600'}`}>
                        {fmt2(Number(r.amount))}
                      </td>
                      <td className="py-1 px-2"><StatusBadge status={r.status as string}
                        reconciled={r.status !== 'new' ? Boolean(r.already_reconciled) : undefined} /></td>
                      <td className="py-1 px-2">
                        {isLater(r) ? <span className="text-slate-300">—</span> : follows(r) ? <span className="text-slate-500 whitespace-nowrap">with the row above</span> : <select
                          value={linking?.idx === r._idx ? 'Match…' : r.action as string}
                          onChange={e => {
                            if (e.target.value === 'Match…') { linkMut.reset(); setLinking({ idx: r._idx as number, rows: [] }); return }
                            if (linking?.idx === r._idx) setLinking(null)
                            updateRow(r._idx as number, 'action', e.target.value)
                          }}
                          className="text-xs border border-slate-200 rounded px-1 py-0.5"
                          title={r.action === 'Update' ? r.status === 'combined' ? 'Give the transaction in Oikos and its splits the amounts of these statement rows, then reconcile it' : 'Give the transaction in Oikos the date and amount of this statement row, then reconcile it'
                            : r.action === 'Delete' ? 'Delete this transaction from Oikos (Undo is offered after Apply)' : undefined}
                        >
                          {(isOikos(r) ? ['Keep', ...(reviewRows.some(x => x.status === 'new') ? ['Match…'] : []), 'Delete']
                            : r.status === 'combined' ? ['Reconcile', ...(r.can_update && combinedDiffers(r) ? ['Update'] : []), 'Import', 'Skip']
                            : r.status === 'split' ? ['Reconcile', 'Import', 'Skip']
                            : r.match_tx_id == null ? ['Import', 'Skip']
                            : differs(r) ? ['Reconcile', 'Update', 'Import', 'Skip'] : ['Reconcile', 'Import', 'Skip'])
                            .map(a => <option key={a}>{a}</option>)}
                        </select>}
                      </td>
                      <td className="py-1 px-2">
                        {r.action === 'Import' && (
                          <select
                            value={payeeAssign[r._idx as number]?.payee_name ?? ''}
                            onChange={e => setPayeeAssign(prev => ({
                              ...prev, [r._idx as number]: { ...prev[r._idx as number], payee_name: e.target.value }
                            }))}
                            className="text-xs border border-slate-200 rounded px-1 py-0.5 w-32"
                          >
                            <option value="">(none)</option>
                            {(payees as Record<string, unknown>[]).map(p => (
                              <option key={p.id as number} value={p.name as string}>{p.name as string}</option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td className="py-1 px-2">
                        {r.action === 'Import' && (
                          categorySelect(payeeAssign[r._idx as number]?.category_id ?? null, payeeAssign[r._idx as number]?.payee_name ?? '',
                            id => setPayeeAssign(prev => ({ ...prev, [r._idx as number]: { ...prev[r._idx as number], category_id: id } })))
                        )}
                        {r.status === 'combined' && r.action === 'Update' && (r.split_id != null ? <span className="text-slate-500">{r.split_category as string}</span>
                          : categorySelect(r.split_category_id as number | null, String(r.match_payee ?? ''), id => updateRow(r._idx as number, 'split_category_id', id)))}
                      </td>
                    </tr>
                  ), ...(linking?.idx === r._idx && !locked ? [linkPanel(r)] : [])])}
                </tbody>
              </table>
            </div>
            </fieldset>

            <div className="mt-4 pt-4 border-t border-slate-100 space-y-3">
              {!applied && <div className="text-sm text-slate-600">
                Ready to <strong>reconcile {nMatched}</strong>,{' '}
                {nUpdate > 0 && <><strong>update and reconcile {nUpdate}</strong>, </>}
                {nDelete > 0 && <><strong className="text-red-600">delete {nDelete}</strong>, </>}and <strong>import {nImport}</strong> transaction(s).
              </div>}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm bg-slate-50 rounded-lg px-3 py-2">
                <span className="text-slate-500">Balance check{balDate ? <> on {balDate}</> : null}:</span>
                {stmtBalance != null ? <span>Bank <span className="font-mono">{fmt2(stmtBalance)}</span></span> : (
                  <label className="flex items-center gap-1">Statement balance
                    <input value={manualBal} disabled={locked} onChange={e => setManualBal(e.target.value)} placeholder="optional"
                      className="w-28 border border-slate-300 rounded px-2 py-0.5 text-sm font-mono" />
                  </label>
                )}
                <span>{applied ? 'Oikos now' : 'Oikos after Apply'} <span className="font-mono">{afterBal != null ? fmt2(afterBal) : '…'}</span></span>
                {balDiff != null && (balDiff === 0
                  ? <span className="text-green-700 font-semibold">✅ reconciles to the cent</span>
                  : <span className="text-amber-700 font-semibold">difference <span className="font-mono">{fmt2(balDiff)}</span></span>)}
              </div>
              <input
                type="text" value={notes} disabled={locked} onChange={e => setNotes(e.target.value)}
                placeholder="Session notes (optional, e.g. 'Alpha Bank Feb 2026')"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
              <Button onClick={runApply} disabled={locked}>
                {applyMut.isPending ? <><Spinner size={14} /> Applying…</> : applied ? <>✅ Applied</> : <>✅ Apply & Reconcile</>}
              </Button>
              {applyMut.isError && <ErrorBox msg={apiErrorMsg(applyMut.error)} />}
            </div>
          </CardBody>
        </Card>
      )}

      {/* Step 3: Done */}
      {step === 3 && result && (
        <Card>
          <CardBody>
            <SuccessBox msg={`Done! Reconciled ${result.reconciled}${result.updated ? ` (${result.updated} updated)` : ''}${result.confirmed_drafts ? `, ${result.confirmed_drafts} recurring draft(s) confirmed` : ''}, imported ${result.imported}${result.deleted ? ` and deleted ${result.deleted}` : ''} transaction(s).${(result.errors as string[])?.length ? ` Errors: ${(result.errors as string[]).join(', ')}` : ''}`} />
            {Number(result.deleted) > 0 && result.session_id != null && (
              <div className="mt-2 text-sm flex items-center gap-2">
                {undoMut.isSuccess ? <span className="text-green-700">Put back {undoMut.data.restored} deleted transaction(s).</span> : (
                  <Button variant="secondary" disabled={undoMut.isPending} onClick={() => undoMut.mutate(Number(result.session_id))}>
                    {undoMut.isPending ? <Spinner size={14} /> : '↩'} Undo the deletes
                  </Button>
                )}
                {undoMut.isError && <ErrorBox msg={apiErrorMsg(undoMut.error)} />}
              </div>
            )}
            <Button variant="secondary" className="mt-3" onClick={() => { setStep(1); setFile(null); setParsedRows([]); setReviewRows([]); setResult(null) }}>
              Start New Import
            </Button>
          </CardBody>
        </Card>
      )}
    </div>
  )
}

// ── Bank → Import Profiles ────────────────────────────────────────────────────

const EMPTY_PROFILE = {
  profile_name: '', bank_name: '', file_type: 'xlsx', sign_convention: 'debit_credit',
  date_column: '', description_column: '', debit_column: '', credit_column: '',
  amount_column: '', balance_column: '', installment_column: '', secondary_date_column: '', fee_columns: '',
  date_format: '%d/%m/%Y', encoding: 'utf-8', skip_rows: 0,
  decimal_separator: ',', thousands_separator: '.', invert_amounts: false,
}

function ImportProfilesTab() {
  const qc = useQueryClient()
  const [editing, setEditing] = useState<Record<string, unknown>>(EMPTY_PROFILE)
  const { data: profiles = [], isLoading } = useQuery({ queryKey: ['import-profiles'], queryFn: getImportProfiles })
  const { sorted: ipSorted, sortKey: ipSK, sortDir: ipSD, toggleSort: ipSort } = useSortTable(profiles as Record<string, unknown>[], 'profile_name', 'asc')

  const saveMut = useMutation({
    mutationFn: (d: Record<string, unknown>) => createImportProfile(d),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['import-profiles'] }); setEditing(EMPTY_PROFILE) },
  })
  const delMut = useMutation({
    mutationFn: (id: number) => deleteImportProfile(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['import-profiles'] }),
  })

  const set = (field: string, value: unknown) => setEditing(prev => ({ ...prev, [field]: value }))

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader><CardTitle>Import Profiles ({(profiles as Record<string, unknown>[]).length})</CardTitle></CardHeader>
        <CardBody>
          {isLoading ? <Spinner /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead><tr className="border-b border-slate-200 text-slate-500">
                  <ColHeader label="Name" sortKey="profile_name" currentKey={ipSK} currentDir={ipSD} onSort={ipSort} className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Bank" sortKey="bank_name" currentKey={ipSK} currentDir={ipSD} onSort={ipSort} className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Type" sortKey="file_type" currentKey={ipSK} currentDir={ipSD} onSort={ipSort} className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Convention" sortKey="sign_convention" currentKey={ipSK} currentDir={ipSD} onSort={ipSort} className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Date Format" sortKey="date_format" currentKey={ipSK} currentDir={ipSD} onSort={ipSort} className="py-1 px-2 text-slate-500" />
                  <th className="py-1 px-2" />
                </tr></thead>
                <tbody>
                  {ipSorted.map(p => (
                    <tr key={p.profile_id as number} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="py-1 px-2 font-medium">{p.profile_name as string}</td>
                      <td className="py-1 px-2">{p.bank_name as string}</td>
                      <td className="py-1 px-2">{p.file_type as string}</td>
                      <td className="py-1 px-2">{p.sign_convention as string}</td>
                      <td className="py-1 px-2">{p.date_format as string}</td>
                      <td className="py-1 px-2 flex gap-1">
                        <button onClick={() => setEditing({ ...p })} className="text-blue-500 hover:text-blue-700"><Edit2 size={13} /></button>
                        <button onClick={() => { if (confirm('Delete profile?')) delMut.mutate(p.profile_id as number) }} className="text-red-500 hover:text-red-700"><Trash2 size={13} /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!(profiles as Record<string, unknown>[]).length && <p className="text-sm text-slate-400 py-4 text-center">No profiles yet. Create one below.</p>}
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>{editing.profile_id ? 'Edit Profile' : 'Create Profile'}</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Profile Name *</label>
              <input type="text" value={editing.profile_name as string} onChange={e => set('profile_name', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Bank Name</label>
              <input type="text" value={editing.bank_name as string} onChange={e => set('bank_name', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">File Type</label>
              <Select value={editing.file_type as string} onChange={e => set('file_type', e.target.value)}>
                {['xlsx', 'csv', 'xls'].map(v => <option key={v} value={v}>{v}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Sign Convention</label>
              <Select value={editing.sign_convention as string} onChange={e => set('sign_convention', e.target.value)}>
                <option value="debit_credit">Separate Debit/Credit columns</option>
                <option value="signed_amount">Single signed Amount column</option>
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Date Column</label>
              <input type="text" value={editing.date_column as string} onChange={e => set('date_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Description Column</label>
              <input type="text" value={editing.description_column as string} onChange={e => set('description_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Debit Column</label>
              <input type="text" value={editing.debit_column as string} onChange={e => set('debit_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Credit Column</label>
              <input type="text" value={editing.credit_column as string} onChange={e => set('credit_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Amount Column (signed_amount)</label>
              <input type="text" value={editing.amount_column as string} onChange={e => set('amount_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Balance Column</label>
              <input type="text" value={editing.balance_column as string} onChange={e => set('balance_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Date Format</label>
              <input type="text" value={editing.date_format as string} onChange={e => set('date_format', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" placeholder="%d/%m/%Y" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Skip Rows (header offset)</label>
              <input type="number" min={0} value={editing.skip_rows as number} onChange={e => set('skip_rows', Number(e.target.value))}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Decimal Separator</label>
              <Select value={editing.decimal_separator as string} onChange={e => set('decimal_separator', e.target.value)}>
                <option value=",">,</option>
                <option value=".">.</option>
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Thousands Separator</label>
              <Select value={editing.thousands_separator as string} onChange={e => set('thousands_separator', e.target.value)}>
                <option value=".">.</option>
                <option value=",">,</option>
                <option value="">(none)</option>
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Installment Column (optional)</label>
              <input type="text" value={editing.installment_column as string} onChange={e => set('installment_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" placeholder="e.g. ΔΟΣΗ" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Original Date Column (optional)</label>
              <input type="text" value={editing.secondary_date_column as string} onChange={e => set('secondary_date_column', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1" title="Charges listed beside the amount (a currency-conversion or cash-withdrawal fee), added to the row's amount. Several columns: separate them with commas.">Fee Columns (optional)</label>
              <input type="text" value={(editing.fee_columns as string) ?? ''} onChange={e => set('fee_columns', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" placeholder="e.g. ΕΞΟΔΑ ΣΥΝΑΛΛΑΓΜΑΤΟΣ (€)" />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input type="checkbox" id="invert" checked={!!editing.invert_amounts} onChange={e => set('invert_amounts', e.target.checked)} />
            <label htmlFor="invert" className="text-sm text-slate-700">Invert amounts (for credit-card exports where purchases are positive)</label>
          </div>
          <div className="flex gap-2">
            <Button onClick={() => saveMut.mutate(editing)} disabled={!editing.profile_name || saveMut.isPending}>
              {saveMut.isPending ? <Spinner size={14} /> : null} Save Profile
            </Button>
            <Button variant="secondary" onClick={() => setEditing(EMPTY_PROFILE)}>Clear</Button>
          </div>
          {saveMut.isError && <ErrorBox msg={apiErrorMsg(saveMut.error)} />}
          {saveMut.isSuccess && <SuccessBox msg="Profile saved." />}
        </CardBody>
      </Card>
    </div>
  )
}

// ── Bank → Payee Rules ────────────────────────────────────────────────────────

const EMPTY_RULE = { pattern: '', match_type: 'contains', payees_id: null, categories_id: null, priority: 0 }

function PayeeRulesTab() {
  const qc = useQueryClient()
  const [editing, setEditing] = useState<Record<string, unknown>>(EMPTY_RULE)
  const { data: rules = [] } = useQuery({ queryKey: ['payee-rules'], queryFn: getPayeeRules })
  const { sorted: prSorted, sortKey: prSK, sortDir: prSD, toggleSort: prSort } = useSortTable(rules as Record<string, unknown>[], 'priority', 'desc')
  const { data: payees = [] } = useQuery({ queryKey: ['payees', 'bank'], queryFn: getPayees })
  const { data: categories = [] } = useQuery({ queryKey: ['categories', 'bank'], queryFn: getCategories })

  const saveMut = useMutation({
    mutationFn: (d: Record<string, unknown>) => d.rule_id
      ? updatePayeeRule(d.rule_id as number, d)
      : createPayeeRule(d),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['payee-rules'] }); setEditing(EMPTY_RULE) },
  })
  const delMut = useMutation({
    mutationFn: (id: number) => deletePayeeRule(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['payee-rules'] }),
  })

  const [ruleSearch, setRuleSearch] = useState('')
  const set = (field: string, value: unknown) => setEditing(prev => ({ ...prev, [field]: value }))

  const filteredRules = ruleSearch.trim()
    ? prSorted.filter(r =>
        String(r.pattern ?? '').toLowerCase().includes(ruleSearch.toLowerCase()) ||
        String(r.payee_name ?? '').toLowerCase().includes(ruleSearch.toLowerCase()) ||
        String(r.category_name ?? '').toLowerCase().includes(ruleSearch.toLowerCase())
      )
    : prSorted

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <CardTitle>Payee Rules ({(rules as Record<string, unknown>[]).length})</CardTitle>
            <input
              type="text"
              placeholder="Search…"
              value={ruleSearch}
              onChange={e => setRuleSearch(e.target.value)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded w-44 focus:outline-none focus:border-blue-400"
            />
          </div>
        </CardHeader>
        <CardBody>
          <p className="text-sm text-slate-500 mb-3">Rules automatically assign a Payee and/or Category to imported transactions based on their description. Rules are evaluated by Priority (highest first).</p>
          <div className="overflow-x-auto overflow-y-auto max-h-72">
            <table className="w-full text-xs">
              <thead className="sticky top-0 z-10"><tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                <ColHeader label="Pattern" sortKey="pattern" currentKey={prSK} currentDir={prSD} onSort={prSort} className="py-1 px-2 text-slate-500 bg-slate-50" />
                <ColHeader label="Match" sortKey="match_type" currentKey={prSK} currentDir={prSD} onSort={prSort} className="py-1 px-2 text-slate-500 bg-slate-50" />
                <ColHeader label="Payee" sortKey="payee_name" currentKey={prSK} currentDir={prSD} onSort={prSort} className="py-1 px-2 text-slate-500 bg-slate-50" />
                <ColHeader label="Category" sortKey="category_name" currentKey={prSK} currentDir={prSD} onSort={prSort} className="py-1 px-2 text-slate-500 bg-slate-50" />
                <ColHeader label="Priority" sortKey="priority" currentKey={prSK} currentDir={prSD} onSort={prSort} align="right" className="py-1 px-2 text-slate-500 bg-slate-50" />
                <th className="py-1 px-2 bg-slate-50" />
              </tr></thead>
              <tbody>
                {filteredRules.map(r => (
                  <tr key={r.rule_id as number} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="py-1 px-2 font-mono">{r.pattern as string}</td>
                    <td className="py-1 px-2">{r.match_type as string}</td>
                    <td className="py-1 px-2">{r.payee_name as string ?? '—'}</td>
                    <td className="py-1 px-2 max-w-[150px] truncate">{r.category_name as string ?? '—'}</td>
                    <td className="py-1 px-2 text-right">{r.priority as number}</td>
                    <td className="py-1 px-2 flex gap-1">
                      <button onClick={() => setEditing({ ...r })} className="text-blue-500 hover:text-blue-700"><Edit2 size={13} /></button>
                      <button onClick={() => { if (confirm('Delete rule?')) delMut.mutate(r.rule_id as number) }} className="text-red-500 hover:text-red-700"><Trash2 size={13} /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!(rules as Record<string, unknown>[]).length && <p className="text-sm text-slate-400 py-4 text-center">No rules yet.</p>}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>{editing.rule_id ? 'Edit Rule' : 'Add Rule'}</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Pattern *</label>
              <input type="text" value={editing.pattern as string} onChange={e => set('pattern', e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" placeholder="Text to match in description" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Match Type</label>
              <Select value={editing.match_type as string} onChange={e => set('match_type', e.target.value)}>
                {['contains', 'starts_with', 'exact', 'regex'].map(v => <option key={v} value={v}>{v}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Assign Payee (optional)</label>
              <Select value={editing.payees_id as number ?? ''} onChange={e => set('payees_id', e.target.value ? Number(e.target.value) : null)}>
                <option value="">— none —</option>
                {(payees as Record<string, unknown>[]).map(p => <option key={p.id as number} value={p.id as number}>{p.name as string}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Assign Category (optional)</label>
              <Select value={editing.categories_id as number ?? ''} onChange={e => set('categories_id', e.target.value ? Number(e.target.value) : null)}>
                <option value="">— none —</option>
                {(categories as Record<string, unknown>[]).map(c => <option key={c.id as number} value={c.id as number}>{c.name as string}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Priority (higher = checked first)</label>
              <input type="number" value={editing.priority as number} onChange={e => set('priority', Number(e.target.value))}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
          </div>
          <div className="flex gap-2">
            <Button onClick={() => saveMut.mutate(editing)} disabled={!editing.pattern || saveMut.isPending}>
              {saveMut.isPending ? <Spinner size={14} /> : null} {editing.rule_id ? 'Update Rule' : 'Add Rule'}
            </Button>
            <Button variant="secondary" onClick={() => setEditing(EMPTY_RULE)}>Clear</Button>
          </div>
          {saveMut.isError && <ErrorBox msg={apiErrorMsg(saveMut.error)} />}
          {saveMut.isSuccess && <SuccessBox msg="Rule saved." />}
        </CardBody>
      </Card>
    </div>
  )
}

// ── Bank → Import History ─────────────────────────────────────────────────────

function ImportHistoryTab() {
  const { data: accounts = [] } = useQuery({ queryKey: ['import-history-accounts'], queryFn: getReconciliationHistoryAccounts })
  const [accountId, setAccountId] = useState<number | null>(null)
  const { data: history = [], isLoading } = useQuery({
    queryKey: ['reconciliation-history', accountId],
    queryFn: () => getReconciliationHistory(accountId!),
    enabled: !!accountId,
  })
  const { sorted: ihSorted, sortKey: ihSK, sortDir: ihSD, toggleSort: ihSort } = useSortTable(history as Record<string, unknown>[], 'session_date', 'desc')

  return (
    <div className="space-y-4">
      <Card>
        <CardBody>
          <div className="flex gap-4 items-end">
            <div className="flex-1">
              <label className="block text-xs font-medium text-slate-600 mb-1">Account</label>
              <Select value={accountId ?? ''} onChange={e => setAccountId(Number(e.target.value))}>
                <option value="">— select account —</option>
                <AccountOptions accounts={accounts as Record<string, unknown>[]} />
              </Select>
            </div>
          </div>
        </CardBody>
      </Card>
      {isLoading && <Spinner />}
      {accountId && !isLoading && (
        <Card>
          <CardBody>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead><tr className="border-b border-slate-200 text-slate-500">
                  <ColHeader label="Session Date" sortKey="session_date" currentKey={ihSK} currentDir={ihSD} onSort={ihSort} className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Statement Date" sortKey="statement_date" currentKey={ihSK} currentDir={ihSD} onSort={ihSort} className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Statement Bal" sortKey="statement_balance" currentKey={ihSK} currentDir={ihSD} onSort={ihSort} align="right" className="py-1 px-2 text-slate-500" />
                  <ColHeader label="App Bal" sortKey="app_balance" currentKey={ihSK} currentDir={ihSD} onSort={ihSort} align="right" className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Difference" sortKey="difference" currentKey={ihSK} currentDir={ihSD} onSort={ihSort} align="right" className="py-1 px-2 text-slate-500" />
                  <ColHeader label="# Txns" sortKey="tx_count" currentKey={ihSK} currentDir={ihSD} onSort={ihSort} align="right" className="py-1 px-2 text-slate-500" />
                  <ColHeader label="Notes" sortKey="notes" currentKey={ihSK} currentDir={ihSD} onSort={ihSort} className="py-1 px-2 text-slate-500" />
                </tr></thead>
                <tbody>
                  {ihSorted.map(h => (
                    <tr key={h.id as number} className="border-b border-slate-100">
                      <td className="py-1 px-2">{String(h.session_date ?? '').substring(0, 19)}</td>
                      <td className="py-1 px-2">{h.statement_date as string}</td>
                      <td className="py-1 px-2 text-right">{h.statement_balance != null ? fmt2(Number(h.statement_balance)) : 'N/A'}</td>
                      <td className="py-1 px-2 text-right">{h.app_balance != null ? fmt2(Number(h.app_balance)) : 'N/A'}</td>
                      <td className={`py-1 px-2 text-right ${Number(h.difference) === 0 ? 'text-green-600' : 'text-red-600'}`}>
                        {h.difference != null ? (Number(h.difference) >= 0 ? '+' : '') + fmt2(Number(h.difference)) : 'N/A'}
                      </td>
                      <td className="py-1 px-2 text-right">{h.tx_count as number}</td>
                      <td className="py-1 px-2 text-slate-500">{h.notes as string}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!(history as Record<string, unknown>[]).length && <p className="text-sm text-slate-400 py-4 text-center">No reconciliation sessions found.</p>}
            </div>
          </CardBody>
        </Card>
      )}
    </div>
  )
}

// ── Bank → Enable Banking (PSD2 open banking) ─────────────────────────────────
// Links the user's own bank accounts (Alpha Bank, Eurobank, Piraeus, NBG …) through Enable Banking, which holds the
// PSD2 licence a bank's account API requires. The private key stays on the server; this page only uploads it once.
// The bank's login sends the browser back to /importers?code=…&state=eb_…, which this tab picks up to finish.

const EB_COUNTRIES = ['GR', 'CY', 'DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'PT', 'IE', 'LT', 'FI']

function daysLeft(iso: string | null): number | null {
  if (!iso) return null
  return Math.floor((new Date(iso).getTime() - Date.now()) / 86400000)
}

function EnableBankingTab({ onImport }: { onImport?: (accountId: number) => void }) {
  const qc = useQueryClient()
  const redirectUrl = `${window.location.origin}/importers`
  const status = useQuery({ queryKey: ['eb-status'], queryFn: () => ebStatus(true) })
  const { data: accounts = [] } = useQuery({ queryKey: ['bank-accounts'], queryFn: getBankAccounts })
  const [appIdInput, setAppId] = useState<string | null>(null)
  const [pem, setPem] = useState<{ name: string; text: string } | null>(null)
  const [country, setCountry] = usePersist('eb_country', 'GR')
  const [bank, setBank] = useState('')
  // Back from the bank: ?code=…&state=eb_… (or ?error=…). Read once; the effect below finishes the connection.
  const [back] = useState(() => {
    const params = new URLSearchParams(window.location.search)
    const state = params.get('state') ?? ''
    return state.startsWith('eb_')
      ? { state, code: params.get('code'), error: params.get('error_description') || params.get('error') || 'cancelled' }
      : null
  })
  const [msg, setMsg] = useState<{ ok: boolean; warn?: boolean; text: string } | null>(
    back && !back.code ? { ok: false, text: `The bank did not give access: ${back.error}.` } : null)
  const finishing = useRef(false)

  const s = status.data
  const appId = appIdInput ?? s?.app_id ?? ''
  const ready = !!(s?.app_id && s?.key_set)
  const banks = useQuery({ queryKey: ['eb-banks', country], queryFn: () => ebBanks(country), enabled: ready, staleTime: 3600_000 })

  // Finish the connection once, then clean the address bar.
  useEffect(() => {
    if (!back || finishing.current) return
    finishing.current = true
    const url = new URL(window.location.href)
    ;['code', 'state', 'error', 'error_description'].forEach(k => url.searchParams.delete(k))
    window.history.replaceState({}, '', url.toString())
    if (!back.code) return
    ebFinishAuth({ code: back.code, state: back.state })
      .then(c => {
        setMsg(c.accounts.length
          ? { ok: true, text: `${c.bank} connected: ${c.accounts.length} account(s). Link each one to an Oikos account below.` }
          : { ok: true, warn: true, text: `${c.bank} connected, but the bank shared no accounts. ${EB_NO_ACCOUNTS}` })
        qc.invalidateQueries({ queryKey: ['eb-status'] })
      })
      .catch(e => setMsg({ ok: false, text: apiErrorMsg(e) }))
  }, [])  // eslint-disable-line react-hooks/exhaustive-deps

  const saveCreds = useMutation({
    mutationFn: () => ebSaveCredentials({ app_id: appId.trim(), private_key: pem?.text }),
    onSuccess: () => { setPem(null); setMsg({ ok: true, text: 'Saved, and Enable Banking accepted the key.' }); qc.invalidateQueries({ queryKey: ['eb-status'] }) },
    onError: e => setMsg({ ok: false, text: apiErrorMsg(e) }),
  })
  const connect = useMutation({
    mutationFn: () => ebStartAuth({ bank, country, redirect_url: redirectUrl }),
    onSuccess: d => { window.location.href = d.url },
    onError: e => setMsg({ ok: false, text: apiErrorMsg(e) }),
  })
  const disconnect = useMutation({
    mutationFn: (id: string) => ebDisconnect(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['eb-status'] }),
    onError: e => setMsg({ ok: false, text: apiErrorMsg(e) }),
  })
  const setInvert = useMutation({
    mutationFn: (v: { hash: string; invert: boolean }) => ebSetAccountOption(v.hash, v.invert),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['eb-status'] }),
  })
  const mapAccount = useMutation({
    mutationFn: (m: Record<string, number | null>) => ebSaveAccountMap(m),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['eb-status'] }); qc.invalidateQueries({ queryKey: ['eb-linked'] }) },
  })

  const app = s?.application
  const redirectMissing = !!app && !(app.redirect_urls ?? []).includes(redirectUrl)

  return (
    <div className="space-y-4">
      <InfoBox>
        Read your bank accounts' transactions and balances straight from the bank (PSD2 open banking) through{' '}
        <strong>Enable Banking</strong>: Alpha Bank, Eurobank, Piraeus, NBG and most European banks. Link each bank account
        to an Oikos account here, then use <strong>Import &amp; Reconcile → From the bank</strong> to bring its transactions in
        with the usual matching and payee rules.
      </InfoBox>
      {msg && (!msg.ok ? <ErrorBox msg={msg.text} /> : msg.warn ? <WarnBox msg={msg.text} /> : <SuccessBox msg={msg.text} />)}

      <Card>
        <CardHeader><CardTitle>1 — Your Enable Banking application</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <ol className="text-sm text-slate-600 space-y-1 list-decimal list-inside">
            <li>In the Enable Banking Control Panel, register an application with environment <strong>Production</strong> and
              <strong> Generate in the browser</strong>; the browser downloads its private key as <code>&lt;application ID&gt;.pem</code>.</li>
            <li>Add this redirect URL to the application (and the address of every other way you open Oikos):{' '}
              <code className="bg-slate-100 px-1 rounded break-all">{redirectUrl}</code></li>
            <li>Click <strong>Activate by linking accounts</strong> there and link the bank accounts you want. The application then
              runs in restricted mode: it can read only those accounts.</li>
            <li>Enter the application ID and the .pem file below.</li>
          </ol>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Application ID</label>
              <input className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm font-mono" value={appId}
                onChange={e => setAppId(e.target.value)} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Private key (.pem){s?.key_set && !pem && <span className="text-green-600 font-normal"> — stored on the server</span>}
              </label>
              <label className="flex items-center gap-2 border border-dashed border-slate-300 rounded px-2 py-1.5 text-sm text-slate-600 cursor-pointer hover:bg-slate-50">
                <Upload size={14} />
                <span className="truncate">{pem ? pem.name : s?.key_set ? 'Replace the key…' : 'Choose the .pem file…'}</span>
                <input type="file" accept=".pem,.key,.txt" className="hidden"
                  onChange={e => { const f = e.target.files?.[0]; if (f) f.text().then(text => setPem({ name: f.name, text })); e.target.value = '' }} />
              </label>
            </div>
          </div>
          <Button disabled={!appId.trim() || (!pem && !s?.key_set) || saveCreds.isPending} onClick={() => saveCreds.mutate()}>
            {saveCreds.isPending ? <><Spinner size={14} /> Checking…</> : 'Save & check'}
          </Button>
          {app && (
            <div className="text-sm text-slate-600 space-y-1">
              <div>
                Application <strong>{app.name}</strong> ({app.environment?.toLowerCase()}):{' '}
                {app.active ? <span className="text-green-700">active</span> : <span className="text-amber-700">not active yet — use <em>Activate by linking accounts</em> in the Control Panel</span>}
              </div>
              {redirectMissing && <div className="text-amber-700">The redirect URL above is not in the application's list; the bank login will be refused until it is added.</div>}
            </div>
          )}
          {s?.application_error && <ErrorBox msg={s.application_error} />}
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>2 — Connect a bank</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          {!ready ? <p className="text-sm text-slate-500">Save the application ID and key first.</p> : (
            <>
              <div className="flex flex-wrap gap-3 items-end">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Country</label>
                  <Select value={country} onChange={e => { setCountry(e.target.value); setBank('') }}>
                    {EB_COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </Select>
                </div>
                <div className="flex-1 min-w-[12rem]">
                  <label className="block text-xs font-medium text-slate-600 mb-1">Bank</label>
                  <Select value={bank} onChange={e => setBank(e.target.value)}>
                    <option value="">{banks.isLoading ? 'Loading…' : '— select bank —'}</option>
                    {(banks.data ?? []).map(b => <option key={b.name} value={b.name}>{b.name}{b.beta ? ' (beta)' : ''}</option>)}
                  </Select>
                </div>
                <Button disabled={!bank || connect.isPending} onClick={() => connect.mutate()}>
                  {connect.isPending ? <><Spinner size={14} /> Opening the bank…</> : 'Connect'}
                </Button>
              </div>
              {banks.isError && <ErrorBox msg={apiErrorMsg(banks.error)} />}
              <p className="text-xs text-slate-500">
                You log in at the bank (its app or an SMS code) and approve read access to balances and transactions. The
                approval lasts as long as the bank allows, usually 180 days; then connect the bank again here. Connecting a bank
                again replaces its old connection and keeps the account links.
              </p>
            </>
          )}
        </CardBody>
      </Card>

      {(s?.connections ?? []).map(c => {
        const left = daysLeft(c.valid_until)
        return (
          <Card key={c.session_id}>
            <CardHeader>
              <div className="flex flex-wrap items-center gap-2 justify-between">
                <CardTitle>{c.bank} <span className="text-xs font-normal text-slate-500">{c.country}</span></CardTitle>
                <div className="flex items-center gap-3 text-xs">
                  {c.expired || (left != null && left < 0)
                    ? <span className="text-red-600">Access expired — connect the bank again</span>
                    : left != null && <span className={left <= 14 ? 'text-amber-700' : 'text-slate-500'}>Access for {left} more day{left === 1 ? '' : 's'}</span>}
                  <button className="text-red-500 hover:underline" disabled={disconnect.isPending}
                    onClick={() => { if (confirm(`Disconnect ${c.bank}? Oikos stops reading its accounts; the links to Oikos accounts are kept for a new connection.`)) disconnect.mutate(c.session_id) }}>
                    Disconnect
                  </button>
                </div>
              </div>
            </CardHeader>
            <CardBody>
              {c.accounts.length === 0 ? <WarnBox msg={EB_NO_ACCOUNTS} /> : (
              <table data-cards className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-slate-500 border-b border-slate-200">
                    <th className="py-1.5 pr-3">Bank account</th><th className="py-1.5 pr-3">IBAN</th><th className="py-1.5 pr-3">Ccy</th><th className="py-1.5 pr-3">Oikos account</th>
                    <th className="py-1.5 px-2 text-center" title="Tick when the bank shows this account's purchases as + (some credit cards, such as Eurobank's): every amount and the balance change sign">Reverse +/−</th>
                    <th className="py-1.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {c.accounts.map(a => (
                    <tr key={a.hash} className="border-b border-slate-100">
                      <td className="py-1.5 pr-3">{a.name || a.product || '—'}</td>
                      <td className="py-1.5 pr-3 font-mono text-xs">{a.iban || '—'}</td>
                      <td className="py-1.5 pr-3">{a.currency}</td>
                      <td className="py-1.5">
                        <Select value={a.oikos_account_id ?? ''} onChange={e => mapAccount.mutate({ [a.hash]: e.target.value ? Number(e.target.value) : null })}>
                          <option value="">— not linked —</option>
                          <AccountOptions accounts={accounts as Record<string, unknown>[]} />
                        </Select>
                      </td>
                      <td className="py-1.5 px-2 text-center" data-label="Reverse +/−">
                        <input type="checkbox" checked={!!a.invert} disabled={setInvert.isPending}
                          onChange={e => setInvert.mutate({ hash: a.hash, invert: e.target.checked })} />
                      </td>
                      <td className="py-1.5 pl-2 text-right whitespace-nowrap">
                        {a.oikos_account_id && !c.expired && onImport && (
                          <button className="text-xs text-blue-600 hover:underline" onClick={() => onImport(a.oikos_account_id!)}
                            title="Fetch this account's transactions in Import & Reconcile">Import →</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              )}
            </CardBody>
          </Card>
        )
      })}
    </div>
  )
}

// ── Bank → Revolut Personal ───────────────────────────────────────────────────

function RevolutPersonalTab() {
  const [file, setFile] = useState<File | null>(null)
  const [result, setResult] = useState<Record<string, unknown> | null>(null)
  const { data: accounts = [] } = useQuery({ queryKey: ['bank-accounts'], queryFn: getBankAccounts })
  const [accountId, setAccountId] = useState<number | null>(null)
  const saveSettings = useImporterSettings('revp', s => {
    if (s.account_id) setAccountId(s.account_id as number)
  })

  const importMut = useMutation({
    mutationFn: () => {
      const fd = new FormData(); fd.append('file', file!)
      return importFile('revolut', fd)
    },
    onSuccess: (d) => { setResult(d); saveSettings({ account_id: accountId }) },
  })
  const runImport = useOnce(importMut)

  return (
    <div className="space-y-4">
      <InfoBox>
        Import transactions from a <strong>Revolut Personal</strong> account CSV export.<br />
        In the Revolut app: <strong>Account → Statements → Download CSV</strong>
      </InfoBox>
      <Card>
        <CardHeader><CardTitle>Revolut Personal Import</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Target Account</label>
            <Select value={accountId ?? ''} onChange={e => { setAccountId(Number(e.target.value)); setResult(null) }}>
              <option value="">— select account —</option>
              <AccountOptions accounts={accounts as Record<string, unknown>[]} />
            </Select>
          </div>
          {file ? (
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
              <CheckCircle size={16} className="text-green-500" />
              <span className="text-sm font-medium">{file.name}</span>
              <button className="ml-auto text-xs text-red-500" onClick={() => { setFile(null); setResult(null) }}>Remove</button>
            </div>
          ) : (
            <FileDropZone accept=".csv" onChange={f => { setFile(f); setResult(null) }} label="Upload Revolut CSV export" />
          )}
          <Button onClick={runImport} disabled={!file || importMut.isPending || !!result}>
            {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>Import</>}
          </Button>
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
          {result && <SuccessBox msg={result.message as string ?? `Imported ${result.imported ?? 0}, skipped ${result.skipped ?? 0}`} />}
        </CardBody>
      </Card>
    </div>
  )
}

// ── Bank → Revolut Savings ────────────────────────────────────────────────────

function RevolutSavingsTab() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<'tx' | 'inv'>('inv')
  const [accountId, setAccountId] = useState<number | null>(null)
  const [replaceMode, setReplaceMode] = useState(false)
  const [parseResult, setParseResult] = useState<Record<string, unknown> | null>(null)
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)
  const [expandedInv, setExpandedInv] = useState(true)
  const [expandedTx, setExpandedTx] = useState(true)

  const { data: allAccounts = [] } = useQuery({ queryKey: ['all-accounts'], queryFn: getAllAccounts })
  const brokerAccTypes = ['Brokerage', 'Margin', 'Other Investment', 'Pension']
  const invAccounts  = (allAccounts as Record<string, unknown>[]).filter(a => brokerAccTypes.includes(a.type as string))
  const cashAccounts = (allAccounts as Record<string, unknown>[]).filter(a => !brokerAccTypes.includes(a.type as string))
  const accounts = mode === 'inv' ? invAccounts : cashAccounts

  const saveSettings = useImporterSettings('revs', s => {
    if (s.account_id) setAccountId(s.account_id as number)
    if (s.mode) setMode(s.mode as 'tx' | 'inv')
  })

  // Reset account when mode changes to avoid showing wrong account type
  const handleModeChange = (m: 'tx' | 'inv') => {
    setMode(m)
    setAccountId(null)
    setParseResult(null)
  }

  const parseMut = useMutation({
    mutationFn: () => revsParse(file!, accountId!, mode),
    onSuccess: (d) => { setParseResult(d); setImportResult(null); saveSettings({ account_id: accountId, mode }) },
  })

  const importMut = useMutation({
    mutationFn: () => revsImport(file!, accountId!, mode, replaceMode),
    onSuccess: (d) => { setImportResult(d); setParseResult(null); saveSettings({ account_id: accountId, mode }) },
  })
  const runImport = useOnce(importMut)

  const inv = (parseResult?.inv_records as Record<string, unknown>[]) ?? []
  const tx  = (parseResult?.tx_records  as Record<string, unknown>[]) ?? []
  const newInv = inv.filter(r => r.status === 'new').length
  const newTx  = tx.filter(r => r.status === 'new').length
  const summary = parseResult?.summary as Record<string, unknown> ?? {}
  const secInfo = parseResult?.sec_info as Record<string, unknown> | null ?? null

  return (
    <div className="space-y-4">
      <InfoBox>
        Import from a <strong>Revolut Savings</strong> (Flexible Cash Funds) account CSV statement.<br />
        In the Revolut app: <strong>Savings → ⋮ → Statement → Download CSV</strong>
      </InfoBox>
      <Card>
        <CardHeader><CardTitle>Revolut Savings Import</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-2">Import Mode</label>
            <div className="flex gap-3">
              {[
                { value: 'inv', label: '📈 Investment mode', desc: 'Record fund units as Buy/Dividend (Brokerage / Other Investment account)' },
                { value: 'tx',  label: '💳 Transaction mode', desc: 'Map events to plain cash transactions (Savings/Checking account)' },
              ].map(o => (
                <label key={o.value} className={`flex-1 border rounded-lg p-3 cursor-pointer ${mode === o.value ? 'border-blue-500 bg-blue-50' : 'border-slate-200'}`}>
                  <input type="radio" name="revs_mode" value={o.value} checked={mode === o.value} onChange={() => handleModeChange(o.value as 'tx' | 'inv')} className="sr-only" />
                  <div className="text-sm font-medium">{o.label}</div>
                  <div className="text-xs text-slate-500 mt-1">{o.desc}</div>
                </label>
              ))}
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">
              Target Account {mode === 'inv' ? '(Brokerage / Other Investment)' : '(Savings / Checking)'}
            </label>
            <Select value={accountId ?? ''} onChange={e => setAccountId(Number(e.target.value))}>
              <option value="">— select account —</option>
              <AccountOptions accounts={accounts as Record<string, unknown>[]} />
            </Select>
          </div>
          {file ? (
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
              <CheckCircle size={16} className="text-green-500" />
              <span className="text-sm font-medium">{file.name}</span>
              <button className="ml-auto text-xs text-red-500" onClick={() => { setFile(null); setParseResult(null) }}>Remove</button>
            </div>
          ) : (
            <FileDropZone accept=".csv" onChange={setFile} label="Upload Revolut Savings CSV statement" />
          )}
          <div className="flex items-center gap-2">
            <input type="checkbox" id="revs_replace" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} />
            <label htmlFor="revs_replace" className="text-sm text-slate-700">Replace mode (delete existing Revolut Savings records)</label>
          </div>
          <Button onClick={() => parseMut.mutate()} disabled={!file || !accountId || parseMut.isPending}>
            {parseMut.isPending ? <><Spinner size={14} /> Parsing…</> : <>🔍 Parse & Preview</>}
          </Button>
          {parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}
        </CardBody>
      </Card>

      {parseResult && (
        <div className="space-y-4">
          {summary.rows != null && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="bg-slate-50 rounded-lg p-3"><p className="text-xs text-slate-500">Rows in file</p><p className="text-2xl font-bold">{summary.rows as number}</p></div>
              <div className="bg-slate-50 rounded-lg p-3"><p className="text-xs text-slate-500">Date range from</p><p className="text-sm font-medium">{summary.date_from as string}</p></div>
              <div className="bg-slate-50 rounded-lg p-3"><p className="text-xs text-slate-500">Date range to</p><p className="text-sm font-medium">{summary.date_to as string}</p></div>
            </div>
          )}
          {secInfo && (
            <div className="text-xs bg-blue-50 border border-blue-200 rounded px-3 py-2 text-blue-700">
              ℹ️ Security match: <strong>{secInfo.name as string}</strong> ({secInfo.match_type as string})
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: '🆕 New investments', value: newInv },
              { label: '🔄 Skip investments', value: inv.length - newInv },
              { label: '🆕 New transactions', value: newTx },
              { label: '🔄 Skip transactions', value: tx.length - newTx },
            ].map(s => (
              <div key={s.label} className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">{s.label}</p>
                <p className="text-2xl font-bold">{s.value}</p>
              </div>
            ))}
          </div>

          {inv.length > 0 && (
            <Card>
              <CardHeader>
                <button className="flex items-center gap-2 w-full text-left" onClick={() => setExpandedInv(x => !x)}>
                  <CardTitle>Preview — Investments ({inv.length})</CardTitle>
                  {expandedInv ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </button>
              </CardHeader>
              {expandedInv && (
                <CardBody>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead><tr className="border-b border-slate-200 text-slate-500">
                        <th className="py-1 px-2 text-left">Status</th>
                        <th className="py-1 px-2 text-left">Date</th>
                        <th className="py-1 px-2 text-left">Action</th>
                        <th className="py-1 px-2 text-right">Qty</th>
                        <th className="py-1 px-2 text-right">Price</th>
                        <th className="py-1 px-2 text-right">Total (€)</th>
                      </tr></thead>
                      <tbody>
                        {inv.slice(0, 100).map((r, i) => (
                          <tr key={i} className="border-b border-slate-100">
                            <td className="py-1 px-2"><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></td>
                            <td className="py-1 px-2">{r.date as string}</td>
                            <td className="py-1 px-2">{r.action as string}</td>
                            <td className="py-1 px-2 text-right">{fmtNum(Number(r.quantity ?? 0), 4)}</td>
                            <td className="py-1 px-2 text-right">{fmtNum(Number(r.price ?? 0), 4)}</td>
                            <td className="py-1 px-2 text-right">{fmtNum(Number(r.total_eur ?? 0), 2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {inv.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {inv.length} records</p>}
                  </div>
                </CardBody>
              )}
            </Card>
          )}

          {tx.length > 0 && (
            <Card>
              <CardHeader>
                <button className="flex items-center gap-2 w-full text-left" onClick={() => setExpandedTx(x => !x)}>
                  <CardTitle>Preview — Cash Transactions ({tx.length})</CardTitle>
                  {expandedTx ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </button>
              </CardHeader>
              {expandedTx && (
                <CardBody>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead><tr className="border-b border-slate-200 text-slate-500">
                        <th className="py-1 px-2 text-left">Status</th>
                        <th className="py-1 px-2 text-left">Date</th>
                        <th className="py-1 px-2 text-left">Description</th>
                        <th className="py-1 px-2 text-right">Amount (€)</th>
                      </tr></thead>
                      <tbody>
                        {tx.slice(0, 100).map((r, i) => (
                          <tr key={i} className="border-b border-slate-100">
                            <td className="py-1 px-2"><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></td>
                            <td className="py-1 px-2">{r.date as string}</td>
                            <td className="py-1 px-2">{r.description as string}</td>
                            <td className="py-1 px-2 text-right">{fmtNum(Number(r.amount ?? 0), 2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {tx.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {tx.length} records</p>}
                  </div>
                </CardBody>
              )}
            </Card>
          )}

          {newInv + newTx > 0 ? (
            <Button onClick={runImport} disabled={importMut.isPending}>
              {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>✅ Confirm Import ({newInv + newTx} records)</>}
            </Button>
          ) : (
            <InfoBox>Nothing new to import. All records already exist in the database.</InfoBox>
          )}
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
        </div>
      )}
      {importResult && <SuccessBox msg={`Import complete! Investments: ${(importResult as Record<string, unknown>).investments ?? 0} imported, ${(importResult as Record<string, unknown>).investments_skip ?? 0} skipped. Transactions: ${(importResult as Record<string, unknown>).transactions ?? 0} imported.`} />}
    </div>
  )
}

// ── Shared: Security Mapping Panel ───────────────────────────────────────────
// sec_matches: { [isin_or_name]: [sec_id | null, match_type_str] }
// overrides:   user choices { [isin_or_name]: sec_id | 0 (=create new) }

function SecurityMappingPanel({
  secMatches,
  overrides,
  onChange,
}: {
  secMatches: Record<string, { sec_id: number | null; match_type: string }>
  overrides: Record<string, number>
  onChange: (key: string, val: number) => void
}) {
  const { data: allSecs = [] } = useQuery({
    queryKey: ['all-securities'],
    queryFn: () => getSecurities(),
    staleTime: 60_000,
  })
  const newEntries = Object.entries(secMatches).filter(([, v]) => v.sec_id === null)
  if (newEntries.length === 0) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle>🔗 Security Mapping ({newEntries.length} unmatched)</CardTitle>
      </CardHeader>
      <CardBody>
        <p className="text-xs text-slate-500 mb-3">
          These securities were not found in your database. Map each to an existing security or leave as "Create new" to add it automatically.
        </p>
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-slate-500">
              <th className="py-1 px-2 text-left">IB Name / ISIN</th>
              <th className="py-1 px-2 text-left">Map to existing security</th>
            </tr>
          </thead>
          <tbody>
            {newEntries.map(([key]) => (
              <tr key={key} className="border-b border-slate-100">
                <td className="py-1.5 px-2 font-mono text-slate-700">{key}</td>
                <td className="py-1.5 px-2">
                  <Select
                    value={String(overrides[key] ?? '')}
                    onChange={e => onChange(key, Number(e.target.value))}
                  >
                    <option value="">— Create new security —</option>
                    {(allSecs as Record<string, unknown>[]).map(s => (
                      <option key={s.id as number} value={String(s.id)}>
                        {s.name as string} ({s.ticker as string})
                      </option>
                    ))}
                  </Select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardBody>
    </Card>
  )
}

// ── Brokerage → Interactive Brokers ──────────────────────────────────────────

// ── Broker review (Saxo / IB): what Oikos has against what the broker booked ─────────────────────────────────

const BR_KIND: Record<string, [string, string]> = {
  amount_diff: ['≈ Amount differs', 'bg-yellow-100 text-yellow-700'],
  oikos_link: ['🔗 Already in Oikos', 'bg-sky-100 text-sky-700'],
  oikos_only: ['📒 Only in Oikos', 'bg-orange-100 text-orange-700'],
  oikos_later: ['⏳ After this statement', 'bg-slate-100 text-slate-600'],
}

type Rec = Record<string, unknown>

/** The broker review: a Saxo or IB preview checked against Oikos — the records already imported whose cash in Oikos is
 *  not what the broker booked, the investments in Oikos that no broker record names (linked to the broker's record of
 *  the same trade where there is one), the broker's cash records found in Oikos, and the cash account against the
 *  broker's cash balance. The preview shows each finding on the record's own line (ReviewCell); BrokerReconcilePanel
 *  shows the rest. */
function useBrokerReview({ broker, records, txRecords, brokerCash: ibCash, invAccountIds, cashAccountId, dateFrom, dateTo, statementTo }: {
  broker: 'saxo' | 'ib' | 'revolut' | 'alpha'; records: Rec[]; invAccountIds: number[]; cashAccountId?: number | null
  /** IB: the cash records (deposits, fees…), checked so the matching ones can be reconciled; IB's cash balance by date */
  txRecords?: Rec[]; brokerCash?: Record<string, number> | null
  dateFrom?: string | null; dateTo?: string | null
  /** the last day the statement covers: Oikos trades after it are shown as not in it yet */
  statementTo?: string | null
}) {
  const qc = useQueryClient()
  const brokerName = broker === 'saxo' ? 'Saxo' : broker === 'revolut' ? 'Revolut' : broker === 'alpha' ? 'Alpha Finance' : 'Interactive Brokers'
  const enabled = records.length > 0 && invAccountIds.length > 0
  const q = useQuery({
    queryKey: ['broker-reconcile', broker, invAccountIds, cashAccountId, dateFrom, dateTo, statementTo, records.length,
      records.filter(r => r.status === 'exists').length, (txRecords ?? []).length,
      broker === 'alpha' ? records.map(r => `${String(r.desc)}:${String(r.isin ?? '')}`).join() : ''],
    queryFn: () => brokerReconcile({ broker, records, tx_records: txRecords ?? [], broker_cash: ibCash ?? {},
      inv_account_ids: invAccountIds, cash_account_id: cashAccountId ?? null,
      date_from: dateFrom || null, date_to: dateTo || null, statement_to: statementTo || null }),
    enabled, staleTime: 0,
  })
  const [actions, setActions] = useState<Record<string, string>>({})
  const [typedCash, setTypedCash] = useState('')
  const [reconcileOn, setReconcileOn] = useState(true)
  const rows = (enabled ? q.data?.rows ?? [] : []) as Rec[]
  const toReconcile = (enabled ? q.data?.reconcile ?? [] : []) as { tx_id: number; label: string }[]
  const txMatches = (enabled ? q.data?.tx_matches ?? {} : {}) as Record<string, { tx_id: number; reconciled: boolean }>
  const keyOf = (r: Rec) => `${r.kind}|${r.inv_id}|${r.desc ?? ''}`
  const defaultAction = (r: Rec) =>
    r.kind === 'amount_diff' ? (r.can_update ? 'Update' : 'Keep') : r.kind === 'oikos_link' ? (r.fixes ? 'Link & correct' : 'Link') : 'Keep'
  const optionsOf = (r: Rec) => r.kind === 'amount_diff' ? (r.can_update ? ['Update', 'Keep'] : ['Keep'])
    : r.kind === 'oikos_link' ? (r.fixes ? ['Link & correct', 'Link', 'Keep'] : ['Link', 'Keep']) : ['Keep']
  const corrects = (a: string) => a === 'Update' || a === 'Link & correct'
  const actionOf = (r: Rec) => actions[keyOf(r)] ?? defaultAction(r)
  const setAction = (r: Rec, a: string) => setActions(prev => ({ ...prev, [keyOf(r)]: a }))
  const titleOf = (a: string, r: Rec) => a === 'Update' ? (r.fixes ? `Give the trade ${brokerName}'s commission and total, and its cash side ${brokerName}'s cash`
      : `Give the cash side ${brokerName}'s amount, kept as the booked amount so later edits keep it`)
    : a === 'Link & correct' && (r.fixes as Rec[] | null)?.[0]?.cash_only
      ? `Give this investment the ${brokerName} record's reference, and its cash ${brokerName}'s amount; the price and commission you typed stay`
    : a === 'Link & correct' ? `Give this investment the ${brokerName} record's reference, and the trade ${brokerName}'s commission and total`
    : a === 'Link' ? `Give this investment the ${brokerName} record's reference, so the record counts as imported`
    : 'Leave it as it is'
  // the preview record each finding belongs to: a linked record, or the records of an amount that differs
  const byRecord = new Map<string, Rec>()
  for (const r of rows) {
    if (r.kind === 'oikos_link' && r.link_desc) byRecord.set(String(r.link_desc), r)
    if (r.kind === 'amount_diff') for (const d of ((r.descs as string[] | undefined) ?? [String(r.desc)])) byRecord.set(d, r)
  }
  const applyMut = useMutation({
    mutationFn: () => brokerReconcileApply({ items: rows.filter(r => actionOf(r) !== 'Keep').map(r => ({
      action: actionOf(r), inv_id: r.inv_id, tx_id: r.tx_id, broker_amount: r.broker_amount, link_desc: r.link_desc,
      fixes: r.fixes ?? null, date: r.date, label: r.symbol || r.description || r.desc })),
      reconcile_tx_ids: reconcileOn ? toReconcile.map(t => t.tx_id) : [], reconcile_fixed: reconcileOn }),
    onSuccess: () => {
      setActions({})
      qc.invalidateQueries({ queryKey: ['broker-reconcile'] })
      qc.invalidateQueries({ queryKey: ['bank-accounts'] })
    },
  })
  const nFixed = rows.filter(r => corrects(actionOf(r))).length
  const nChanges = rows.filter(r => actionOf(r) !== 'Keep').length + (reconcileOn ? toReconcile.length : 0)
  return { broker, brokerName, enabled, q, rows, toReconcile, txMatches, byRecord, keyOf, actionOf, setAction, optionsOf,
    titleOf, corrects, typedCash, setTypedCash, reconcileOn, setReconcileOn, applyMut, nFixed, nChanges }
}
type BrokerReview = ReturnType<typeof useBrokerReview>

const amt6 = (v: unknown) => v == null ? '—' : fmtNum(Number(v), Math.abs(Number(v) * 100 % 1) > 1e-6 ? 6 : 2)

/** The import cell of a preview line: a tick box for a record not in Oikos yet; for one already in Oikos, what the
 *  review found and the action to take, so each broker record is shown once. */
function ReviewCell({ review, rec, status, checked, onToggle }: {
  review: BrokerReview; rec: Rec; status: string; checked: boolean; onToggle: (v: boolean) => void
}) {
  const desc = String(rec.desc)
  const row = review.byRecord.get(desc)
  if (row) {
    return (
      <select value={review.actionOf(row)} onChange={e => review.setAction(row, e.target.value)}
        className="text-xs border border-slate-200 rounded px-1 py-0.5" title={review.titleOf(review.actionOf(row), row)}>
        {review.optionsOf(row).map(o => <option key={o}>{o}</option>)}
      </select>
    )
  }
  if (review.txMatches[desc]) return <span className="text-xs text-slate-300">—</span>
  return <ImportCheckboxCell status={status} checked={checked} onToggle={onToggle} />
}

/** The status of a preview line, with the review's finding for a record already in Oikos. */
function ReviewStatus({ review, rec, children }: { review: BrokerReview; rec: Rec; children: React.ReactNode }) {
  const desc = String(rec.desc)
  const row = review.byRecord.get(desc)
  const tm = review.txMatches[desc]
  if (row) {
    const [label, cls] = BR_KIND[String(row.kind)]
    const descs = (row.descs as string[] | undefined) ?? []
    const later = descs.length > 1 && descs[0] !== desc
    return (
      <div className="space-y-0.5">
        <span className={`px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${cls}`}>{label}</span>
        {row.kind === 'oikos_link' && <div className="text-[11px] text-slate-500">your entry{row.description ? ` “${String(row.description)}”` : ', no reference yet'}{row.link_by === 'trade' ? ' · same day, quantity and security' : ''}</div>}
        {later ? <div className="text-[11px] text-slate-500">one order with the line above</div> : (<>
          {!!row.why && <div className="text-[11px] text-slate-500">{String(row.why)}</div>}
          {Math.abs(Number(row.oikos_amount ?? 0) - Number(row.broker_amount ?? 0)) >= 0.000001 && row.broker_amount != null && (
            <div className="text-[11px] text-slate-500 font-mono whitespace-nowrap">cash Oikos {amt6(row.oikos_amount)} · {review.broker === 'ib' ? 'IB' : review.brokerName} {amt6(row.broker_amount)}</div>
          )}
        </>)}
      </div>
    )
  }
  if (tm) {
    return (
      <span className="inline-flex items-center whitespace-nowrap">
        <span className="px-2 py-0.5 rounded text-xs font-medium bg-green-100 text-green-700">✅ In Oikos</span>
        {tm.reconciled ? <ReconciledTag value={true} />
          : review.reconcileOn ? <span className="ml-1 text-[11px] text-slate-500">to be reconciled</span> : <ReconciledTag value={false} />}
      </span>
    )
  }
  return <>{children}</>
}

/** Under a Saxo or IB preview: the review's findings that have no line in the preview (records outside the dates shown,
 *  investments in Oikos that the broker has no record of), the cash check and the reconcile choice. The Apply button is
 *  the tab's own, which applies these together with the import. */
function BrokerReconcilePanel({ review, shownDescs, dateNote }: {
  review: BrokerReview; shownDescs: Set<string>; dateNote?: string
}) {
  const { brokerName, q, rows, toReconcile, actionOf, corrects } = review
  const [filter, setFilter] = useState<string | null>(null)
  if (!review.enabled) return null
  const cash = q.data?.cash as Rec | null | undefined
  const typedCash = review.typedCash
  const typed = typedCash.trim() !== '' && !isNaN(Number(typedCash.replace(',', '.'))) ? Number(typedCash.replace(',', '.')) : null
  const brokerCash = cash?.broker != null ? Number(cash.broker) : typed
  // Oikos's cash after Apply: the corrections change it by the difference
  const delta = rows.reduce((t, r) => t + (corrects(actionOf(r)) && r.broker_amount != null && r.oikos_amount != null
    && String(r.date) <= String(cash?.date ?? '9999') ? Number(r.broker_amount) - Number(r.oikos_amount) : 0), 0)
  const oikosAfter = cash ? Math.round((Number(cash.oikos) + delta) * 100) / 100 : null
  const cashDiff = brokerCash != null && oikosAfter != null ? Math.round((brokerCash - oikosAfter) * 100) / 100 : null
  // what the preview lines above do not already show
  const inPreview = (r: Rec) => r.kind === 'oikos_link' ? shownDescs.has(String(r.link_desc))
    : r.kind === 'amount_diff' ? ((r.descs as string[] | undefined) ?? [String(r.desc)]).some(d => shownDescs.has(d)) : false
  const rest = rows.filter(r => !inPreview(r))
  const ofPeriod = (r: Rec) => r.kind === 'oikos_only' || r.kind === 'oikos_link'
  const counts = Object.keys(BR_KIND).map(k => [k, rest.filter(r => r.kind === k).length] as const).filter(([, n]) => n > 0)
  const shown = filter ? rest.filter(r => r.kind === filter) : rest
  return (
    <Card>
      <CardHeader>
        <CardTitle>🔎 Oikos against {brokerName}</CardTitle>
        <p className="text-xs text-slate-500 mt-1">
          Records already in Oikos are shown once, in the lists above, with what to do with them.
          {rest.length > 0 && <> Below: {rest.some(r => r.kind === 'amount_diff') ? `earlier ${brokerName} records whose cash in Oikos differs` : ''}
            {rest.some(r => r.kind === 'amount_diff') && rest.some(ofPeriod) ? ', and ' : ''}
            {rest.some(ofPeriod) ? <>investments in Oikos{q.data?.date_from ? <> from {String(q.data.date_from)} to {String(q.data.date_to)}</> : null} that {brokerName} has no record of</> : ''}
            {rest.some(r => r.kind === 'oikos_later') ? <>{rest.some(r => r.kind !== 'oikos_later') ? ', and ' : ''}investments in Oikos dated after {String(q.data?.statement_to)}, the last day in the statement: a later statement will show whether {brokerName} has them</> : ''}.</>}
          {review.broker === 'ib' && ' Records in another currency are not compared one by one: IB converts them itself, so the cash check covers them.'}
          {dateNote ? ` ${dateNote}` : ''}
        </p>
        {counts.length > 1 && (
          <div className="flex flex-wrap gap-2 text-sm mt-1">
            {counts.map(([k, n]) => (
              <button key={k} type="button" onClick={() => setFilter(filter === k ? null : k)}
                className={`px-2 py-0.5 rounded ${filter === k ? 'bg-slate-200 font-semibold' : 'hover:bg-slate-100'}`}>
                {BR_KIND[k][0]} · {n}
              </button>
            ))}
          </div>
        )}
      </CardHeader>
      <CardBody className="space-y-3">
        {q.isLoading && <div className="text-sm text-slate-500 flex items-center gap-2"><Spinner size={14} /> Checking…</div>}
        {q.isError && <ErrorBox msg={apiErrorMsg(q.error)} />}
        {q.data && rows.length === 0 && toReconcile.length === 0 && (
          <SuccessBox msg={`Every record already in Oikos has the cash ${brokerName} booked, and every investment in the period is a ${brokerName} record.`} />
        )}
        {shown.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-1 px-2 text-left">Date</th>
                  <th className="py-1 px-2 text-left">Investment</th>
                  <th className="py-1 px-2 text-right">Oikos cash</th>
                  <th className="py-1 px-2 text-right">{brokerName}</th>
                  <th className="py-1 px-2 text-left">Finding</th>
                  <th className="py-1 px-2 text-left">Action</th>
                </tr>
              </thead>
              <tbody>
                {shown.map(r => {
                  const diff = r.oikos_amount != null && r.broker_amount != null && Math.abs(Number(r.oikos_amount) - Number(r.broker_amount)) >= 0.005
                  return (
                    <tr key={review.keyOf(r)} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="py-1 px-2 whitespace-nowrap">{String(r.date)}</td>
                      <td className="py-1 px-2 max-w-[320px]">
                        <div className="truncate">{String(r.action)} · {String(r.symbol || r.name || '')}</div>
                        {r.kind !== 'amount_diff' && <div className="text-[11px] text-slate-500 truncate" title={String(r.description)}>In Oikos as {String(r.description || '(no reference)')}</div>}
                        {r.kind === 'oikos_link' && <div className="text-[11px] text-sky-700 truncate" title={String(r.link_desc)}>{brokerName} record {String(r.link_desc)}{r.link_by === 'trade' ? ' — the same trade: day, quantity and security' : ''}</div>}
                        {!!r.why && <div className="text-[11px] text-slate-500">{String(r.why)}</div>}
                      </td>
                      <td className={`py-1 px-2 text-right font-mono ${diff ? 'text-amber-700 font-semibold' : ''}`}>{amt6(r.oikos_amount)}</td>
                      <td className="py-1 px-2 text-right font-mono">{amt6(r.broker_amount)}</td>
                      <td className="py-1 px-2"><span className={`px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${BR_KIND[String(r.kind)][1]}`}>{BR_KIND[String(r.kind)][0]}</span></td>
                      <td className="py-1 px-2">
                        {r.kind === 'oikos_later' ? <span className="text-slate-300">—</span> : <select value={actionOf(r)} onChange={e => review.setAction(r, e.target.value)}
                          className="text-xs border border-slate-200 rounded px-1 py-0.5" title={review.titleOf(actionOf(r), r)}>
                          {review.optionsOf(r).map(o => <option key={o}>{o}</option>)}
                        </select>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {cash && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm bg-slate-50 rounded-lg px-3 py-2">
            <span className="text-slate-500">Cash check, {String(cash.account_name)} on {String(cash.date)}:</span>
            {cash.broker != null ? <span>{String(cash.broker_source)} <span className="font-mono">{fmt2(Number(cash.broker))}</span></span> : (
              <label className="flex items-center gap-1">{brokerName} cash
                <input value={typedCash} onChange={e => review.setTypedCash(e.target.value)} placeholder="type it in"
                  inputMode="decimal" className="w-28 border border-slate-300 rounded px-2 py-0.5 text-sm font-mono" />
              </label>
            )}
            <span>Oikos{delta ? ' after Apply' : ''} <span className="font-mono">{oikosAfter != null ? fmt2(oikosAfter) : '…'}</span></span>
            {cashDiff != null && (cashDiff === 0
              ? <span className="text-green-700 font-semibold">✅ matches to the cent</span>
              : <span className="text-amber-700 font-semibold">difference <span className="font-mono">{fmt2(cashDiff)}</span></span>)}
            {cash.broker == null && review.broker === 'saxo' && <span className="text-xs text-slate-500">(Saxo's live balance is today's: it is fetched when the period ends today)</span>}
            {cash.broker == null && review.broker === 'revolut' && <span className="text-xs text-slate-500">(Revolut's statement has no cash balance: type in the cash the Revolut app shows in the trading account)</span>}
            {cash.hint === 'ib_cash_report' && <span className="text-xs text-slate-500">(to have IB's cash filled in, tick <b>Cash Report</b> in your Flex query's sections at IB)</span>}
          </div>
        )}
        {(toReconcile.length > 0 || review.nFixed > 0) && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={review.reconcileOn} onChange={e => review.setReconcileOn(e.target.checked)} />
            <span>
              Mark the cash entries that match {brokerName} to the cent as cleared and reconciled
              {' '}<span className="text-slate-500">({toReconcile.length} already match{review.nFixed > 0 ? `, ${review.nFixed} corrected` : ''})</span>
              {toReconcile.length > 0 && (
                <details className="text-xs text-slate-500 mt-0.5">
                  <summary className="cursor-pointer">Show them</summary>
                  <ul className="list-disc list-inside">{toReconcile.map(t => <li key={t.tx_id}>{t.label}</li>)}</ul>
                </details>
              )}
            </span>
          </label>
        )}
      </CardBody>
    </Card>
  )
}

/** The tab's one Apply button: the review's changes first (links give records their reference, so they no longer count
 *  as new), then the import of the ticked records. */
function ApplyBar({ review, importCount, importing, onImport, onDone }: {
  review: BrokerReview; importCount: number; importing: boolean; onImport: () => void; onDone: () => void
}) {
  const [busy, setBusy] = useState(false)
  const running = useRef(false)   // stops the second click of a double click, before the button is drawn as disabled
  const n = review.nChanges
  const parts = [importCount ? `${importCount} to import` : '', n ? `${n} change${n === 1 ? '' : 's'}` : ''].filter(Boolean)
  const run = async () => {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      if (n) await review.applyMut.mutateAsync()
      if (importCount) onImport()
      else onDone()
    } catch { /* shown below */ } finally { setBusy(false); running.current = false }
  }
  const res = review.applyMut.data as Rec | undefined
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3 flex-wrap">
        <Button onClick={run} disabled={busy || importing || (importCount === 0 && n === 0)}>
          {busy || importing ? <><Spinner size={14} /> Applying…</> : <>✅ Apply{parts.length ? ` (${parts.join(', ')})` : ''}</>}
        </Button>
        {review.applyMut.isSuccess && res && (
          <span className="text-sm text-green-700">
            {res.updated ? `${res.updated} corrected. ` : ''}{res.linked ? `${res.linked} linked. ` : ''}{res.reconciled ? `${res.reconciled} reconciled. ` : ''}
            {(res.errors as string[])?.length ? <span className="text-amber-700">Not done: {(res.errors as string[]).join('; ')}</span> : null}
          </span>
        )}
      </div>
      {importCount === 0 && n === 0 && review.q.data && <InfoBox>Nothing to import or change: every record is already in Oikos as {review.brokerName} booked it.</InfoBox>}
      {review.applyMut.isError && <ErrorBox msg={apiErrorMsg(review.applyMut.error)} />}
    </div>
  )
}

function IBFlexTab({ startDate }: { startDate?: string | null }) {
  const [sourceMode, setSourceMode] = useState<'api' | 'paste'>('api')
  const [token, setToken] = useState('')
  const [queryId, setQueryId] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [rawXml, setRawXml] = useState('')
  const [xml, setXml] = useState('')
  const [accountId, setAccountId] = useState<number | null>(null)
  const [cashAccountId, setCashAccountId] = useState<number | null>(null)
  const [excludeFxSpot, setExcludeFxSpot] = useState(true)
  const saveSettings = useImporterSettings('ib', s => {
    if (s.token)           setToken(s.token as string)
    if (s.query_id)        setQueryId(s.query_id as string)
    if (s.account_id)      setAccountId(s.account_id as number)
    if (s.cash_account_id) setCashAccountId(s.cash_account_id as number)
    if (s.exclude_fx_spot != null) setExcludeFxSpot(Boolean(s.exclude_fx_spot))
  })
  const [filterFrom, setFilterFrom] = useState('')
  const [filterTo, setFilterTo] = useState('')
  const lastRun = useLastRun('ib', setFilterFrom, setFilterTo, startDate)
  const [replaceMode, setReplaceMode] = useState(false)
  const [parseResult, setParseResult] = useState<Record<string, unknown> | null>(null)
  const [secMappingOverrides, setSecMappingOverrides] = useState<Record<string, number>>({})
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)
  const [expandedInv, setExpandedInv] = useState(true)
  const [expandedTx, setExpandedTx] = useState(true)
  const [selectedInv, setSelectedInv] = useState<Set<string>>(new Set())
  const [selectedTx, setSelectedTx] = useState<Set<string>>(new Set())
  const reparseRef = useRef<(() => void) | null>(null)

  const { data: allAccounts = [] } = useQuery({ queryKey: ['all-accounts'], queryFn: getAllAccounts })
  const brokerageAccTypes = ['Brokerage', 'Margin', 'Other Investment', 'Pension']
  const brokerAccounts = (allAccounts as Record<string, unknown>[]).filter(a => brokerageAccTypes.includes(a.type as string))
  const cashAccounts = (allAccounts as Record<string, unknown>[]).filter(a => !brokerageAccTypes.includes(a.type as string))

  const _persistSettings = () =>
    saveSettings({ token, query_id: queryId, account_id: accountId, cash_account_id: cashAccountId, exclude_fx_spot: excludeFxSpot })

  const [wasCached, setWasCached] = useState<boolean | null>(null)
  const fetchMut = useMutation({
    mutationFn: (forceRefresh: boolean) => ibFlexFetch(token, queryId, forceRefresh),
    onSuccess: async (data) => {
      setXml(data.xml)
      setWasCached(Boolean(data.cached))
      _persistSettings()
      lastRun.remember(filterFrom, filterTo, 'preview')
      if (accountId) {
        const parsed = await ibFlexParse(data.xml, accountId, cashAccountId ?? undefined)
        setParseResult(parsed)
        setSecMappingOverrides({})
        setSelectedInv(defaultSelection(parsed.inv_records ?? []))
        setSelectedTx(defaultSelection(parsed.tx_records ?? []))
      }
    },
  })

  const parseMut = useMutation({
    mutationFn: () => ibFlexParse(rawXml, accountId!, cashAccountId ?? undefined),
    onSuccess: (d) => {
      setParseResult(d); setSecMappingOverrides({}); _persistSettings(); lastRun.remember(filterFrom, filterTo, 'preview')
      setSelectedInv(defaultSelection(d.inv_records ?? []))
      setSelectedTx(defaultSelection(d.tx_records ?? []))
    },
  })

  const importMut = useMutation({
    mutationFn: async () => {
      // Save any user-defined security mappings before importing so _get_or_create_security picks them up
      const toSave = Object.fromEntries(
        Object.entries(secMappingOverrides).filter(([, v]) => v > 0)
      ) as Record<string, number>
      if (Object.keys(toSave).length > 0) {
        await saveSecurityMappings('Interactive Brokers', toSave)
      }
      return ibFlexImport({
        xml: xml || rawXml,
        account_id: accountId,
        cash_account_id: cashAccountId,
        replace_mode: replaceMode,
        import_inv: true,
        import_tx: true,
        filter_from: filterFrom || null,
        filter_to: filterTo || null,
        exclude_fx_spot: excludeFxSpot,
        selected_inv: Array.from(selectedInv).filter(d => !inOikos(d)),
        selected_tx: Array.from(selectedTx).filter(d => !inOikos(d)),
      })
    },
    onSuccess: (d) => {
      setImportResult(d)
      _persistSettings()
      lastRun.remember(filterFrom, filterTo, 'import')
      reparseRef.current?.()
    },
  })
  const runImport = useOnce(importMut)

  const inv = (parseResult?.inv_records as Record<string, unknown>[]) ?? []
  const tx = (parseResult?.tx_records as Record<string, unknown>[]) ?? []
  const meta = parseResult?.meta as Record<string, unknown> ?? {}
  const review = useBrokerReview({ broker: 'ib', records: inv, txRecords: tx,
    brokerCash: (meta.cash_balances ?? null) as Record<string, number> | null,
    invAccountIds: accountId ? [accountId] : [], cashAccountId, dateFrom: filterFrom || null, dateTo: filterTo || null,
    statementTo: (meta.to_date as string | null | undefined) ?? null })
  const [reparsing, setReparsing] = useState(false)
  const reparse = async () => {
    const src = xml || rawXml
    if (!src || !accountId) return
    setReparsing(true)
    try { await readAgain(src, accountId) } finally { setReparsing(false) }
  }
  const readAgain = async (src: string, accountId: number) => {
    const d = await ibFlexParse(src, accountId, cashAccountId ?? undefined)
    setParseResult(d)
    setSelectedInv(defaultSelection(d.inv_records ?? []))
    setSelectedTx(defaultSelection(d.tx_records ?? []))
  }
  useEffect(() => { reparseRef.current = () => { void reparse() } })     // the import's onSuccess re-parses with the latest state
  const inOikos = (desc: string) => review.byRecord.has(desc) || !!review.txMatches[desc]
  const rawSecMatches = (parseResult?.sec_matches ?? {}) as Record<string, { sec_id: number | null; match_type: string }>

  // Apply date + FX-spot filters to preview display (same logic as server-side import filter)
  const FX_SPOT_CATS = new Set(['CASH', 'FX', 'FXSPOT'])
  const isFxSpot = (r: Record<string, unknown>) => FX_SPOT_CATS.has(String(r.asset_category ?? '').toUpperCase())
  const filterRecord = (r: Record<string, unknown>) => {
    const d = r.date as string
    if (filterFrom && d < filterFrom) return false
    if (filterTo && d > filterTo) return false
    if (excludeFxSpot && isFxSpot(r)) return false
    return true
  }

  // The Security Mapping panel is keyed the same way the backend matches
  // securities (ISIN if present, else name) — drop the keys that belong only
  // to FX-spot rows once those are excluded, so this panel doesn't ask you to
  // map/create a security for something that won't actually be imported.
  const secMatchKey = (r: Record<string, unknown>) => (r.isin as string) || (r.name as string) || ''
  const fxSpotKeys = new Set(inv.filter(isFxSpot).map(secMatchKey))
  const secMatches = excludeFxSpot
    ? Object.fromEntries(Object.entries(rawSecMatches).filter(([k]) => !fxSpotKeys.has(k)))
    : rawSecMatches
  const visibleInv = (filterFrom || filterTo || excludeFxSpot) ? inv.filter(filterRecord) : inv
  const visibleTx  = (filterFrom || filterTo) ? tx.filter(filterRecord)  : tx

  const newInv = visibleInv.filter(r => r.status === 'new').length
  const newTx = visibleTx.filter(r => r.status === 'new').length
  // a record the review found in Oikos is linked or corrected, never imported again
  const toImport = (r: Record<string, unknown>, sel: Set<string>) => sel.has(r.desc as string) && !inOikos(r.desc as string)
  const selInvCount = visibleInv.filter(r => toImport(r, selectedInv)).length
  const selTxCount = visibleTx.filter(r => toImport(r, selectedTx)).length

  return (
    <div className="space-y-6">
      <details className="bg-slate-50 border border-slate-200 rounded-lg p-4">
        <summary className="cursor-pointer text-sm font-medium text-slate-700">ℹ️ One-time IB setup (click to expand)</summary>
        <ol className="mt-3 text-sm text-slate-600 space-y-1 list-decimal list-inside">
          <li>Log in to the IB Client Portal → <strong>Performance &amp; Reports → Flex Queries</strong></li>
          <li>Next to <strong>Activity Flex Query</strong>, click <strong>+</strong> (or the pencil, to edit the one you have)</li>
          <li>Tick these <strong>Sections</strong>, choosing <strong>Select All</strong> for each one's fields:
            <ul className="list-disc list-inside ml-5 mt-1 space-y-0.5">
              <li><strong>Trades</strong> (Executions) — buys and sells, with IB's commission and exact cash</li>
              <li><strong>Cash Transactions</strong> — deposits, withdrawals, dividends, withholding tax, interest and fees</li>
              <li><strong>Transaction Taxes</strong> — taxes on a trade, such as UK stamp duty or the Spanish trade charge</li>
              <li><strong>Cash Report</strong> — IB's cash balance, so the cash check fills in by itself</li>
              <li><strong>Open Positions</strong> — IB's closing prices, compared with Oikos's in Market Data</li>
              <li><strong>Open Dividend Accruals</strong> — dividends IB has confirmed after the ex-date, for the dividend alerts and forecast</li>
            </ul>
          </li>
          <li>Delivery: Format <strong>XML</strong>, Period <strong>Last 365 Calendar Days</strong> (or shorter; the date filter below narrows it), Date Format <code>yyyyMMdd</code></li>
          <li>Tick <strong>Allow Web Service Access</strong>, save, and note the query's numeric <strong>Query ID</strong></li>
          <li>On the Flex Queries page, open <strong>Flex Web Service Configuration</strong> (the gear) → generate a <strong>Token</strong>, and enter it with the Query ID below. A token expires after the period you choose there: when IB says it is invalid, generate a new one</li>
          <li>IB refreshes the statement once a day: after changing the query, its new sections arrive with the next day's fetch, or now with "force a fresh fetch"</li>
        </ol>
      </details>

      <Card>
        <CardHeader><CardTitle>Statement Source</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <div className="flex gap-3">
            {[{ v: 'api', l: '🌐 Fetch via API (Token + Query ID)' }, { v: 'paste', l: '📋 Paste XML from IB portal' }].map(o => (
              <button key={o.v} onClick={() => { setSourceMode(o.v as 'api' | 'paste'); fetchMut.reset(); parseMut.reset() }}
                className={`px-3 py-2 rounded-lg text-sm border transition-colors ${sourceMode === o.v ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                {o.l}
              </button>
            ))}
          </div>

          {sourceMode === 'api' ? (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Flex Token</label>
                <div className="relative">
                  <input type={showToken ? 'text' : 'password'} value={token} onChange={e => setToken(e.target.value)}
                    className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm pr-16" />
                  <button type="button" onClick={() => setShowToken(x => !x)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-500 hover:text-slate-700">
                    {showToken ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Query ID</label>
                <input type="text" value={queryId} onChange={e => setQueryId(e.target.value)}
                  className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
              </div>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Flex XML</label>
              <textarea value={rawXml} onChange={e => setRawXml(e.target.value)} rows={6}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm font-mono"
                placeholder="<FlexQueryResponse queryName=...>...</FlexQueryResponse>" />
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>Account Mapping</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Import into account (investments)</label>
              <Select value={accountId ?? ''} onChange={e => setAccountId(Number(e.target.value))}>
                <option value="">— select account —</option>
                <AccountOptions accounts={brokerAccounts as Record<string, unknown>[]} />
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Cash account for deposits/fees (optional)</label>
              <Select value={cashAccountId ?? ''} onChange={e => setCashAccountId(e.target.value ? Number(e.target.value) : null)}>
                <option value="">— None (use margin account) —</option>
                <AccountOptions accounts={cashAccounts as Record<string, unknown>[]} />
              </Select>
            </div>
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>Date Filter</CardTitle></CardHeader>
        <CardBody>
          <p className="text-xs text-slate-500 mb-3">Use these filters to narrow the import to a specific period after the statement is fetched.</p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Import from</label>
              <DateInput type="date" value={filterFrom} onChange={e => setFilterFrom(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Import to</label>
              <DateInput type="date" value={filterTo} onChange={e => setFilterTo(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm" />
            </div>
          </div>
          <div className="mt-3"><LastRunNote last={lastRun.last} to={filterTo} /></div>
        </CardBody>
      </Card>

      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
          <input type="checkbox" checked={excludeFxSpot} onChange={e => {
            setExcludeFxSpot(e.target.checked)
            saveSettings({ token, query_id: queryId, account_id: accountId, cash_account_id: cashAccountId, exclude_fx_spot: e.target.checked })
          }} />
          Exclude FX Spot / currency-conversion trades (e.g. EUR.GBP, EUR.USD — IB's own housekeeping to fund foreign-currency buys, not real positions)
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
          <input type="checkbox" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} />
          Replace mode (delete all existing IB records for this account)
        </label>
      </div>

      <div className="flex items-center gap-3">
        <Button
          onClick={() => sourceMode === 'api' ? fetchMut.mutate(false) : parseMut.mutate()}
          disabled={
          (sourceMode === 'api' ? (!token || !queryId || !accountId) : (!rawXml || !accountId))
          || fetchMut.isPending || parseMut.isPending
        }
        >
          {fetchMut.isPending || parseMut.isPending ? <><Spinner size={14} /> {sourceMode === 'api' ? 'Fetching…' : 'Parsing…'}</> : sourceMode === 'api' ? '📡 Fetch & Preview' : '🔍 Parse XML'}
        </Button>
        {sourceMode === 'api' && wasCached && (
          <button
            onClick={() => fetchMut.mutate(true)}
            disabled={fetchMut.isPending}
            className="text-xs text-blue-600 hover:underline"
          >
            ↻ Using today's cached statement — force a fresh fetch from IB instead
          </button>
        )}
      </div>
      {sourceMode === 'api' && wasCached && !fetchMut.isError && (
        <p className="text-xs text-slate-400">
          Reused the statement already fetched today — IB's Activity Statements only refresh once daily, so this avoids an unnecessary request.
        </p>
      )}
      {sourceMode === 'api' && fetchMut.isError && <ErrorBox msg={apiErrorMsg(fetchMut.error)} />}
      {sourceMode === 'paste' && parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}

      {parseResult && (
        <div className="space-y-4">
          {Object.keys(meta).length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {['account_id', 'from_date', 'to_date'].map(k => meta[k] != null && (
                <div key={k} className="bg-slate-50 rounded-lg p-3">
                  <p className="text-xs text-slate-500">{k.replace('_', ' ')}</p>
                  <p className="text-sm font-medium">{meta[k] as string}</p>
                </div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: '🆕 New investments', value: newInv },
              { label: '🔄 Skip investments', value: visibleInv.length - newInv },
              { label: '🆕 New transactions', value: newTx },
              { label: '🔄 Skip transactions', value: visibleTx.length - newTx },
            ].map(s => (
              <div key={s.label} className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">{s.label}</p>
                <p className="text-2xl font-bold">{s.value}</p>
              </div>
            ))}
          </div>
          {(filterFrom || filterTo) && (inv.length !== visibleInv.length || tx.length !== visibleTx.length) && (
            <p className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded px-3 py-2">
              ⚠️ Date filter active: showing {visibleInv.length} of {inv.length} investment records and {visibleTx.length} of {tx.length} cash records from the XML.
            </p>
          )}

          <Card>
            <CardHeader>
              <button className="flex items-center gap-2 w-full text-left" onClick={() => setExpandedInv(x => !x)}>
                <CardTitle>Preview — Investments ({visibleInv.length})</CardTitle>
                {expandedInv ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>
            </CardHeader>
            {expandedInv && (
              <CardBody>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead><tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1 px-2 text-left"><SelectAllCheckbox records={visibleInv} selected={selectedInv} setSelected={setSelectedInv} /></th>
                      <th className="py-1 px-2 text-left">Status</th>
                      <th className="py-1 px-2 text-left">Date</th>
                      <th className="py-1 px-2 text-left">Action</th>
                      <th className="py-1 px-2 text-left">Symbol</th>
                      <th className="py-1 px-2 text-right">Qty</th>
                      <th className="py-1 px-2 text-right">Price</th>
                      <th className="py-1 px-2 text-right">Total (€)</th>
                      <th className="py-1 px-2 text-right">Tax (€)</th>
                    </tr></thead>
                    <tbody>
                      {visibleInv.slice(0, 100).map((r, i) => (
                        <tr key={i} className="border-b border-slate-100">
                          <td className="py-1 px-2">
                            <ReviewCell review={review} rec={r} status={r.status as string} checked={selectedInv.has(r.desc as string)}
                              onToggle={v => setSelectedInv(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                          </td>
                          <td className="py-1 px-2"><ReviewStatus review={review} rec={r}><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></ReviewStatus></td>
                          <td className="py-1 px-2">{r.date as string}</td>
                          <td className="py-1 px-2">{r.action as string}</td>
                          <td className="py-1 px-2 font-mono">{r.symbol as string}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.quantity ?? 0), 4)}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.price ?? 0), 4)}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.total_eur ?? 0), 2)}</td>
                          <td className="py-1 px-2 text-right text-red-600">{r.tax_amount_eur != null ? fmtNum(Number(r.tax_amount_eur), 2) : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {visibleInv.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {visibleInv.length} records</p>}
                </div>
              </CardBody>
            )}
          </Card>

          {visibleTx.length > 0 && (
            <Card>
              <CardHeader>
                <button className="flex items-center gap-2 w-full text-left" onClick={() => setExpandedTx(x => !x)}>
                  <CardTitle>Preview — Cash Transactions ({visibleTx.length})</CardTitle>
                  {expandedTx ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </button>
              </CardHeader>
              {expandedTx && (
                <CardBody>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead><tr className="border-b border-slate-200 text-slate-500">
                        <th className="py-1 px-2 text-left"><SelectAllCheckbox records={visibleTx} selected={selectedTx} setSelected={setSelectedTx} /></th>
                        <th className="py-1 px-2 text-left">Status</th>
                        <th className="py-1 px-2 text-left">Date</th>
                        <th className="py-1 px-2 text-left">Description</th>
                        <th className="py-1 px-2 text-right">Amount (€)</th>
                      </tr></thead>
                      <tbody>
                        {visibleTx.slice(0, 100).map((r, i) => (
                          <tr key={i} className="border-b border-slate-100">
                            <td className="py-1 px-2">
                              <ReviewCell review={review} rec={r} status={r.status as string} checked={selectedTx.has(r.desc as string)}
                                onToggle={v => setSelectedTx(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                            </td>
                            <td className="py-1 px-2"><ReviewStatus review={review} rec={r}><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></ReviewStatus></td>
                            <td className="py-1 px-2">{r.date as string}</td>
                            <td className="py-1 px-2">{r.description as string}</td>
                            <td className="py-1 px-2 text-right">{fmtNum(Number(r.amount ?? 0), 2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {visibleTx.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {visibleTx.length} records</p>}
                  </div>
                </CardBody>
              )}
            </Card>
          )}

          {Object.keys(secMatches).length > 0 && (
            <SecurityMappingPanel
              secMatches={secMatches}
              overrides={secMappingOverrides}
              onChange={(key, val) => setSecMappingOverrides(prev => ({ ...prev, [key]: val }))}
            />
          )}

          {accountId && (
            <BrokerReconcilePanel review={review} shownDescs={new Set(visibleInv.concat(visibleTx).map(r => String(r.desc)))} />
          )}

          <ApplyBar review={review} importCount={selInvCount + selTxCount} importing={importMut.isPending || reparsing}
            onImport={runImport} onDone={() => { void reparse() }} />
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
          {importResult && <SuccessBox msg={`Import complete! Investments: ${(importResult as Record<string, unknown>).investments ?? 0} imported, ${(importResult as Record<string, unknown>).investments_skip ?? 0} skipped. Transactions: ${(importResult as Record<string, unknown>).transactions ?? 0} imported.`} />}
        </div>
      )}
    </div>
  )
}

// ── Brokerage → Revolut Trading ───────────────────────────────────────────────

function RevolutTradingTab() {
  const [file, setFile] = useState<File | null>(null)
  const [accountId, setAccountId] = useState<number | null>(null)
  const [replaceMode, setReplaceMode] = useState(false)
  const [importInv, setImportInv] = useState(true)
  const [importTx, setImportTx] = useState(true)
  const saveSettings = useImporterSettings('revt', s => {
    if (s.account_id) setAccountId(s.account_id as number)
  })
  const [parseResult, setParseResult] = useState<Record<string, unknown> | null>(null)
  const [secMappingOverrides, setSecMappingOverrides] = useState<Record<string, number>>({})
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)
  const [selectedInv, setSelectedInv] = useState<Set<string>>(new Set())
  const [selectedTx, setSelectedTx] = useState<Set<string>>(new Set())

  const { data: allAccounts = [] } = useQuery({ queryKey: ['all-accounts'], queryFn: getAllAccounts })
  const brokerAccounts = (allAccounts as Record<string, unknown>[]).filter(a =>
    ['Brokerage', 'Margin', 'Other Investment', 'Pension'].includes(a.type as string))

  const { data: linkedAccountData } = useQuery({
    queryKey: ['linked-account', accountId],
    queryFn: () => getLinkedAccount(accountId!),
    enabled: !!accountId,
  })
  const linkedAccountName = linkedAccountData?.linked_account_id
    ? (allAccounts as Record<string, unknown>[]).find(a => a.id === linkedAccountData.linked_account_id)?.name as string | undefined
    : undefined

  const [expandedInv, setExpandedInv] = useState(true)
  const [expandedTx, setExpandedTx] = useState(true)

  const parseMut = useMutation({
    mutationFn: () => revtParse(file!, accountId!),
    onSuccess: (d) => {
      setParseResult(d); setSecMappingOverrides({}); saveSettings({ account_id: accountId })
      setSelectedInv(defaultSelection((d.inv_records as Record<string, unknown>[]) ?? []))
      setSelectedTx(defaultSelection((d.tx_records as Record<string, unknown>[]) ?? []))
    },
  })

  const importMut = useMutation({
    mutationFn: async () => {
      const toSave = Object.fromEntries(Object.entries(secMappingOverrides).filter(([, v]) => v > 0))
      if (Object.keys(toSave).length > 0) {
        await saveSecurityMappings('Revolut Trading', toSave)
      }
      return revtImport(file!, accountId!, replaceMode, importInv, importTx,
        Array.from(selectedInv).filter(d => !inOikos(d)), Array.from(selectedTx).filter(d => !inOikos(d)))
    },
    onSuccess: (d) => { setImportResult(d); saveSettings({ account_id: accountId }); parseMut.mutate() },
  })
  const runImport = useOnce(importMut)

  const inv = (parseResult?.inv_records as Record<string, unknown>[]) ?? []
  const tx = (parseResult?.tx_records as Record<string, unknown>[]) ?? []
  const newInv = inv.filter(r => r.status === 'new').length
  const newTx = tx.filter(r => r.status === 'new').length
  const selInvCount = inv.filter(r => selectedInv.has(r.desc as string)).length
  const selTxCount = tx.filter(r => selectedTx.has(r.desc as string)).length
  const summary = parseResult?.summary as Record<string, unknown> ?? {}
  const secMatches = (parseResult?.sec_matches ?? {}) as Record<string, { sec_id: number | null; match_type: string }>
  // Oikos against Revolut, as for IB and Saxo: the cash of each trade already in Oikos, the investments in the file's dates
  // that Revolut has no record of, reconciling what matches, and the cash held in the trading account
  const review = useBrokerReview({ broker: 'revolut', records: inv, txRecords: tx,
    invAccountIds: accountId ? [accountId] : [], cashAccountId: accountId,
    dateFrom: (summary.date_from as string | undefined) ?? null, dateTo: (summary.date_to as string | undefined) ?? null,
    statementTo: (summary.date_to as string | undefined) ?? null })
  const inOikos = (desc: string) => review.byRecord.has(desc) || !!review.txMatches[desc]
  const invToImport = importInv ? inv.filter(r => selectedInv.has(r.desc as string) && !inOikos(r.desc as string)).length : 0
  const txToImport = importTx ? tx.filter(r => selectedTx.has(r.desc as string) && !inOikos(r.desc as string)).length : 0

  return (
    <div className="space-y-6">
      <details className="bg-slate-50 border border-slate-200 rounded-lg p-4">
        <summary className="cursor-pointer text-sm font-medium text-slate-700">ℹ️ How to export from Revolut Trading</summary>
        <ol className="mt-3 text-sm text-slate-600 space-y-1 list-decimal list-inside">
          <li>Open the Revolut app → tap <strong>Stocks</strong> (or Investing)</li>
          <li>Tap the <strong>clock / History</strong> icon (top-right)</li>
          <li>Tap the <strong>↓ Download / Export</strong> button</li>
          <li>Choose format <strong>CSV</strong> and a date range → tap Download</li>
        </ol>
      </details>

      <Card>
        <CardBody className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Import into account</label>
            <Select value={accountId ?? ''} onChange={e => setAccountId(Number(e.target.value))}>
              <option value="">— select account —</option>
              <AccountOptions accounts={brokerAccounts as Record<string, unknown>[]} />
            </Select>
          </div>
          {file ? (
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
              <CheckCircle size={16} className="text-green-500" />
              <span className="text-sm font-medium">{file.name}</span>
              <button className="ml-auto text-xs text-red-500" onClick={() => { setFile(null); setParseResult(null) }}>Remove</button>
            </div>
          ) : (
            <FileDropZone accept=".csv" onChange={setFile} label="Upload Revolut Trading CSV export" />
          )}
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-600">What to import</p>
            <div className="flex gap-4">
              <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                <input type="checkbox" checked={importInv} onChange={e => setImportInv(e.target.checked)} />
                Investments (trades, dividends)
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                <input type="checkbox" checked={importTx} onChange={e => setImportTx(e.target.checked)} />
                Cash transactions (top-ups, withdrawals)
              </label>
            </div>
            {importTx && linkedAccountName && (
              <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded px-3 py-2">
                ℹ️ Cash transactions will be recorded on <strong>{linkedAccountName}</strong> (linked cash account). Matching entries in that account will be auto-created.
              </p>
            )}
            {importTx && !linkedAccountName && accountId && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
                ⚠️ No linked cash account configured for this brokerage account. Cash transactions will be recorded directly on the brokerage account.
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input type="checkbox" id="revt_replace" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} />
            <label htmlFor="revt_replace" className="text-sm text-slate-700">Replace mode (delete existing Revolut Trading records)</label>
          </div>
          <Button onClick={() => parseMut.mutate()} disabled={!file || !accountId || parseMut.isPending}>
            {parseMut.isPending ? <><Spinner size={14} /> Parsing…</> : <>🔍 Parse & Preview</>}
          </Button>
          {parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}
        </CardBody>
      </Card>

      {parseResult && (
        <div className="space-y-4">
          {summary.rows != null && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">Rows in file</p>
                <p className="text-2xl font-bold">{summary.rows as number}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">Date range from</p>
                <p className="text-sm font-medium">{summary.date_from as string}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">Date range to</p>
                <p className="text-sm font-medium">{summary.date_to as string}</p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: '🆕 New investments', value: newInv },
              { label: '🔄 Skip investments', value: inv.length - newInv },
              { label: '🆕 New transactions', value: newTx },
              { label: '🔄 Skip transactions', value: tx.length - newTx },
            ].map(s => (
              <div key={s.label} className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">{s.label}</p>
                <p className="text-2xl font-bold">{s.value}</p>
              </div>
            ))}
          </div>

          <Card>
            <CardHeader>
              <button className="flex items-center gap-2 w-full text-left" onClick={() => setExpandedInv(x => !x)}>
                <CardTitle>Preview — Investments ({inv.length})</CardTitle>
                {expandedInv ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>
            </CardHeader>
            {expandedInv && (
              <CardBody>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead><tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1 px-2 text-left"><SelectAllCheckbox records={inv} selected={selectedInv} setSelected={setSelectedInv} /></th>
                      <th className="py-1 px-2 text-left">Status</th>
                      <th className="py-1 px-2 text-left">Date</th>
                      <th className="py-1 px-2 text-left">Action</th>
                      <th className="py-1 px-2 text-left">Symbol</th>
                      <th className="py-1 px-2 text-right">Qty</th>
                      <th className="py-1 px-2 text-right">Price</th>
                      <th className="py-1 px-2 text-right">Total</th>
                    </tr></thead>
                    <tbody>
                      {inv.slice(0, 100).map((r, i) => (
                        <tr key={i} className="border-b border-slate-100">
                          <td className="py-1 px-2">
                            <ReviewCell review={review} rec={r} status={r.status as string} checked={importInv && selectedInv.has(r.desc as string)}
                              onToggle={v => setSelectedInv(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                          </td>
                          <td className="py-1 px-2"><ReviewStatus review={review} rec={r}><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></ReviewStatus></td>
                          <td className="py-1 px-2">{r.date as string}</td>
                          <td className="py-1 px-2">{r.action as string}</td>
                          <td className="py-1 px-2 font-mono">{r.symbol as string}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.quantity ?? 0), 4)}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.price ?? 0), 4)}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.total_eur ?? 0), 2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {inv.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {inv.length} records</p>}
                </div>
              </CardBody>
            )}
          </Card>

          {tx.length > 0 && (
            <Card>
              <CardHeader>
                <button className="flex items-center gap-2 w-full text-left" onClick={() => setExpandedTx(x => !x)}>
                  <CardTitle>Preview — Cash Transactions ({tx.length})</CardTitle>
                  {expandedTx ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </button>
              </CardHeader>
              {expandedTx && (
                <CardBody>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead><tr className="border-b border-slate-200 text-slate-500">
                        <th className="py-1 px-2 text-left"><SelectAllCheckbox records={tx} selected={selectedTx} setSelected={setSelectedTx} /></th>
                        <th className="py-1 px-2 text-left">Status</th>
                        <th className="py-1 px-2 text-left">Date</th>
                        <th className="py-1 px-2 text-left">Description</th>
                        <th className="py-1 px-2 text-right">Amount (€)</th>
                      </tr></thead>
                      <tbody>
                        {tx.slice(0, 100).map((r, i) => (
                          <tr key={i} className="border-b border-slate-100">
                            <td className="py-1 px-2">
                              <span className={importTx ? '' : 'opacity-40 pointer-events-none'} title={importTx ? undefined : 'Tick “Cash transactions” to import these'}>
                              <ReviewCell review={review} rec={r} status={r.status as string} checked={importTx && selectedTx.has(r.desc as string)}
                                onToggle={v => setSelectedTx(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                            </span>
                            </td>
                            <td className="py-1 px-2">
                              <ReviewStatus review={review} rec={r}><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></ReviewStatus>
                              {r.status === 'in_oikos' && !!r.covered_by && (
                                <div className="text-[11px] text-slate-500" title="Revolut moves the money for a buy into the trading account first; in Oikos the buy is paid straight from the cash account, so this top-up is already there">
                                  paid with the trade: {String(r.covered_by)}
                                </div>)}
                            </td>
                            <td className="py-1 px-2">{r.date as string}</td>
                            <td className="py-1 px-2">{r.description as string}</td>
                            <td className="py-1 px-2 text-right">{fmtNum(Number(r.amount ?? 0), 2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {tx.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {tx.length} records</p>}
                  </div>
                </CardBody>
              )}
            </Card>
          )}

          <div className="flex flex-wrap items-center gap-4 p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={importInv} onChange={e => setImportInv(e.target.checked)} />
              Investments ({importInv ? selInvCount : 0} selected)
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={importTx} onChange={e => setImportTx(e.target.checked)} />
              Cash transactions ({importTx ? selTxCount : 0} selected)
            </label>
            {linkedAccountName && importTx && (
              <span className="text-xs text-blue-600">→ will land on <strong>{linkedAccountName}</strong></span>
            )}
          </div>

          {Object.keys(secMatches).length > 0 && (
            <SecurityMappingPanel
              secMatches={secMatches}
              overrides={secMappingOverrides}
              onChange={(key, val) => setSecMappingOverrides(prev => ({ ...prev, [key]: val }))}
            />
          )}

          {accountId && (
            <BrokerReconcilePanel review={review} shownDescs={new Set(inv.concat(tx).map(r => String(r.desc)))} />
          )}

          <ApplyBar review={review} importCount={invToImport + txToImport} importing={importMut.isPending || parseMut.isPending}
            onImport={runImport} onDone={() => parseMut.mutate()} />
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
          {importResult && <SuccessBox msg={`Import complete! Investments: ${(importResult as Record<string, unknown>).investments ?? 0} imported, ${(importResult as Record<string, unknown>).investments_skip ?? 0} skipped. Transactions: ${(importResult as Record<string, unknown>).transactions ?? 0} imported.`} />}
        </div>
      )}
    </div>
  )
}

// ── Brokerage → Alpha Finance ─────────────────────────────────────────────────

const AF_CHARGES: [string, string][] = [['exchange', 'Exchange'], ['clearing', 'Clearing'], ['commission', 'Commission'], ['tax', 'Tax']]
const AF_MATCH: Record<string, [string, string]> = {
  saved: ['', ''],
  trade: ['found by your entry of that day', 'text-slate-500'],
  name: ['found by its name: please check', 'text-amber-700'],
}

/** The brokerage account remembered for each kind of confirmation (athens:EUR, foreign:USD). Before there were kinds, one account was kept: Athens'. */
const afAccounts = (s: Record<string, unknown>): Record<string, number> =>
  ({ ...(s.account_id ? { 'athens:EUR': Number(s.account_id) } : {}), ...((s.accounts ?? {}) as Record<string, number>) })

/** Alpha Finance's order confirmation (PDF), for Athens or a foreign exchange: its trades, each with its share of the charges. The PDF says
 *  which kind it is, and the account used last for that kind is suggested. A trade already typed into Oikos is corrected by the review instead
 *  of being imported again. */
function AlphaFinanceTab() {
  const [file, setFile] = useState<File | null>(null)
  const [accounts, setAccounts] = useState<Record<string, number>>({})   // kind of confirmation → account
  const saveSettings = useImporterSettings('alphafinance', s => setAccounts(afAccounts(s)))
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [chosen, setChosen] = useState<Record<string, number>>({})      // broker's name → security, where changed here
  const [done, setDone] = useState<Rec | null>(null)
  const { data: allAccounts = [] } = useQuery({ queryKey: ['all-accounts'], queryFn: getAllAccounts })
  const { data: securities = [] } = useQuery({ queryKey: ['all-securities'], queryFn: () => getSecurities(), staleTime: 60_000 })
  const secs = securities as Rec[]
  const brokerAccounts = (allAccounts as Rec[]).filter(a => ['Brokerage', 'Margin', 'Other Investment', 'Pension'].includes(a.type as string))

  const parseMut = useMutation({
    mutationFn: (accs: Record<string, number>) => alphaFinanceParse(file!, accs),
    onSuccess: d => setSelected(defaultSelection((d.inv_records as Rec[]) ?? [])),
  })
  const reset = () => { parseMut.reset(); setDone(null); setChosen({}) }
  const secOf = (r: Rec) => chosen[String(r.name)] ?? (r.securities_id as number | null) ?? null
  const records = ((parseMut.data?.inv_records as Rec[]) ?? []).map(r => {
    const id = secOf(r)
    const s = id != null ? secs.find(x => x.id === id) : undefined
    return { ...r, isin: s ? s.isin ?? '' : r.isin, symbol: s ? s.ticker || r.name : r.symbol } as Rec
  })
  const docs = (parseMut.data?.confirmations as Rec[]) ?? []
  const kinds = [...new Map(docs.map(d => [String(d.key), d])).values()]
  const noAccount = kinds.some(d => !d.account_id)
  const booked = records.filter(r => r.account_id)
  const review = useBrokerReview({ broker: 'alpha', records: booked, invAccountIds: [...new Set(booked.map(r => Number(r.account_id)))] })
  const chooseAccount = (key: string, id: number) => {
    const next = { ...accounts }
    if (id) next[key] = id
    else delete next[key]
    setAccounts(next); setDone(null); setChosen({})
    if (id) saveSettings({ account_id: null, accounts: next })
    parseMut.mutate(next)
  }
  const toImport = booked.filter(r => r.status === 'new' && selected.has(String(r.desc)) && !review.byRecord.has(String(r.desc)))
  const missing = toImport.filter(r => !secOf(r))
  const importMut = useMutation({
    mutationFn: () => alphaFinanceImport(file!, accounts, toImport.map(r => String(r.desc)),
      Object.fromEntries(toImport.map(r => [String(r.name), secOf(r)!]))),
    onSuccess: d => { setDone(d); parseMut.mutate(accounts) },
  })
  const runImport = useOnce(importMut)

  return (
    <div className="space-y-6">
      <InfoBox>
        The order confirmation Alpha Finance sends after each trading day (<i>Συγκεντρωτική Επιβεβαίωση Εκτέλεσης Εντολών</i>, PDF), for Athens or for a foreign exchange. It gives the charges once
        for all the trades of a side: exchange, clearing and transfer, commission, and the tax on sales. Each is split over those trades in proportion to their
        value, to the cent, and goes into the trade's commission, so the total is what you paid or received. A foreign trade is taken in its own currency, so it goes into a brokerage account in that currency.
      </InfoBox>
      <Card>
        <CardBody className="space-y-4">
          {file ? (
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
              <CheckCircle size={16} className="text-green-500" />
              <span className="text-sm font-medium break-all">{file.name}</span>
              <button className="ml-auto text-xs text-red-500" onClick={() => { setFile(null); reset() }}>Remove</button>
            </div>
          ) : <FileDropZone accept=".pdf" onChange={f => { setFile(f); reset() }} label="Upload Alpha Finance order confirmation (PDF)" />}
          <Button onClick={() => { setDone(null); parseMut.mutate(accounts) }} disabled={!file || parseMut.isPending}>
            {parseMut.isPending ? <><Spinner size={14} /> Reading…</> : <>🔍 Read & Preview</>}
          </Button>
          {parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}
        </CardBody>
      </Card>

      {parseMut.data && (
        <div className="space-y-4">
          <Card>
            <CardHeader><CardTitle>Import into account</CardTitle></CardHeader>
            <CardBody className="space-y-3">
              {kinds.map(d => {
                const key = String(d.key), cur = String(d.currency)
                const fitting = brokerAccounts.filter(a => a.currency === cur && (a.is_active !== false || a.id === d.account_id))
                return (
                  <div key={key}>
                    <label htmlFor={`af-${key}`} className="block text-xs font-medium text-slate-600 mb-1">{d.kind === 'foreign' ? 'Foreign' : 'Athens'} trades in {cur}</label>
                    <Select id={`af-${key}`} className={d.account_id ? '' : 'border-amber-500'} value={(d.account_id as number | null) ?? ''} disabled={parseMut.isPending}
                      onChange={e => chooseAccount(key, Number(e.target.value))}>
                      <option value="">— choose the account —</option>
                      <AccountOptions accounts={fitting} />
                    </Select>
                    {fitting.length === 0 && <div className="text-[11px] text-amber-700 mt-1">You have no brokerage account in {cur}. Add one in Static Data → Accounts.</div>}
                  </div>
                )
              })}
              <p className="text-xs text-slate-500">Remembered for the next confirmation of the same kind. The cash goes to the cash account linked to it.</p>
            </CardBody>
          </Card>
          {docs.map(d => {
            const mine = records.filter(r => r.confirmation === d.no)
            const total = (d.charges ?? {}) as Record<string, number>
            const num = 'py-1 px-2 text-right font-mono whitespace-nowrap'
            return (
              <Card key={String(d.no)}>
                <CardHeader><CardTitle>{d.action === 'Buy' ? 'Buys' : 'Sales'} of {String(d.date)} — confirmation {String(d.no)}, in {String(d.currency)}</CardTitle></CardHeader>
                <CardBody>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead><tr className="border-b border-slate-200 text-slate-500">
                        <th className="py-1 px-2 text-left"><SelectAllCheckbox records={mine} selected={selected} setSelected={setSelected} /></th>
                        <th className="py-1 px-2 text-left">Status</th>
                        <th className="py-1 px-2 text-left">On the confirmation</th>
                        <th className="py-1 px-2 text-left">Security in Oikos</th>
                        <th className="py-1 px-2 text-right">Qty</th>
                        <th className="py-1 px-2 text-right">Price</th>
                        <th className="py-1 px-2 text-right">Value</th>
                        {AF_CHARGES.map(([k, label]) => <th key={k} className="py-1 px-2 text-right">{label}</th>)}
                        <th className="py-1 px-2 text-right">Charges</th>
                        <th className="py-1 px-2 text-right">Total</th>
                      </tr></thead>
                      <tbody>
                        {mine.map(r => {
                          const desc = String(r.desc), sec = secOf(r), c = (r.charges ?? {}) as Record<string, number>
                          const [note, cls] = chosen[String(r.name)] != null ? ['', ''] : AF_MATCH[String(r.match)] ?? ['', '']
                          return (
                            <tr key={desc} className="border-b border-slate-100">
                              <td className="py-1 px-2"><ReviewCell review={review} rec={r} status={String(r.status)} checked={selected.has(desc)}
                                onToggle={v => setSelected(prev => { const n = new Set(prev); if (v) n.add(desc); else n.delete(desc); return n })} /></td>
                              <td className="py-1 px-2"><ReviewStatus review={review} rec={r}><StatusBadge status={String(r.status)} reconciled={r.reconciled as boolean | null | undefined} /></ReviewStatus></td>
                              <td className="py-1 px-2">{String(r.name)}</td>
                              <td className="py-1 px-2">
                                {r.status === 'exists' || !r.account_id ? <span>{String(r.security_name ?? '—')}</span> : (
                                  <Select className={`min-w-44 ${sec ? '' : 'border-amber-500'}`} aria-label={`Security for ${String(r.name)}`} value={sec ?? ''}
                                    onChange={e => setChosen(prev => ({ ...prev, [String(r.name)]: Number(e.target.value) }))}>
                                    <option value="">— choose the security —</option>
                                    {secs.map(s => <option key={s.id as number} value={s.id as number}>{String(s.name)} ({String(s.ticker ?? '')})</option>)}
                                  </Select>)}
                                {!!note && r.status !== 'exists' && <div className={`text-[11px] ${cls}`}>{note}</div>}
                              </td>
                              <td className={num}>{fmtNum(Number(r.quantity), Number(r.quantity) % 1 ? 4 : 0)}</td>
                              <td className={num}>{fmtNum(Number(r.price), 4)}</td>
                              <td className={num}>{fmt2(Number(r.value))}</td>
                              {AF_CHARGES.map(([k]) => <td key={k} className={num}>{fmt2(Number(c[k] ?? 0))}</td>)}
                              <td className={num}>{fmt2(Number(r.commission))}</td>
                              <td className={`${num} font-semibold`}>{fmt2(Number(r.total_eur))}</td>
                            </tr>
                          )
                        })}
                        <tr className="font-semibold">
                          <td className="py-1 px-2" colSpan={6}>As on the confirmation</td>
                          <td className={num}>{fmt2(Number(d.gross))}</td>
                          {AF_CHARGES.map(([k]) => <td key={k} className={num}>{fmt2(Number(total[k] ?? 0))}</td>)}
                          <td className={num}>{fmt2(AF_CHARGES.reduce((t, [k]) => t + Number(total[k] ?? 0), 0))}</td>
                          <td className={num}>{fmt2(Number(d.final))}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </CardBody>
              </Card>
            )
          })}
          <BrokerReconcilePanel review={review} shownDescs={new Set(records.map(r => String(r.desc)))} />
          {noAccount && <WarnBox msg="Choose the account above. Trades without one are only shown, not imported." />}
          {missing.length > 0
            ? <WarnBox msg={`Choose the security for ${[...new Set(missing.map(r => String(r.name)))].join(', ')}, or untick it. A security Oikos does not have yet is added in Static Data → Securities.`} />
            : <ApplyBar review={review} importCount={toImport.length} importing={importMut.isPending || parseMut.isPending} onImport={runImport} onDone={() => parseMut.mutate(accounts)} />}
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
          {done && <SuccessBox msg={`Import complete: ${String(done.investments ?? 0)} investment transaction(s) added.`} />}
        </div>
      )}
    </div>
  )
}

// ── Brokerage → Saxo Bank ─────────────────────────────────────────────────────

function SaxoTab({ startDate }: { startDate?: string | null }) {
  const allAccounts = useQuery({ queryKey: ['allAccounts'], queryFn: getAllAccounts })
  const settingsQuery = useQuery({ queryKey: ['saxoSettings'], queryFn: saxoGetSettings })

  // Credentials
  const [appKey, setAppKey] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [useSim, setUseSim] = useState(false)
  // Saxo sends the browser back to this page after the login, so the redirect URL is simply wherever Oikos is open
  // (localhost, the LAN address, Tailscale …). Every one you use must be listed as a redirect URL in your Saxo app.
  const redirectUri = `${window.location.origin}/importers`

  // Auth state — the server owns the tokens (data/saxo_session.py) and keeps them fresh; this is just the current one
  const [accessToken, setAccessToken] = useState('')
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [sessionMsg, setSessionMsg] = useState('')
  const [returnCode, setReturnCode] = useState(() => {
    const params = new URLSearchParams(window.location.search)
    return params.get('state') === 'saxo_import' ? params.get('code') ?? '' : ''
  })
  const sessionStarted = useRef(false)

  // Saxo's login redirects back here as ?code=…&state=saxo_import — pick the code up and finish the connection
  // below, instead of making the user copy it out of the address bar.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    if (code && params.get('state') === 'saxo_import') {     // the code itself is read into returnCode above
      const url = new URL(window.location.href)
      url.searchParams.delete('code')
      url.searchParams.delete('state')
      window.history.replaceState({}, '', url.toString())
    }
  }, [])

  // Saxo accounts from API
  const [clientKey, setClientKey] = useState('')
  const [saxoAccounts, setSaxoAccounts] = useState<Array<{ AccountId: string; AccountKey: string; AccountType: string; Currency: string; app_account_id?: number }>>([])
  const [savedAccountMap, setSavedAccountMap] = useState<Record<string, number>>({})

  // Pre-fill credentials + account map from saved settings
  if (useOnChange(settingsQuery.data) && settingsQuery.data) {
    const s = settingsQuery.data
    if (s.app_key) setAppKey(s.app_key)
    if (s.app_secret) setAppSecret(s.app_secret)
    setUseSim(!!s.use_sim)
    if (s.account_map && Object.keys(s.account_map).length > 0) setSavedAccountMap(s.account_map)
  }

  // Load the accounts for a token and apply the saved mapping
  const loadAccounts = (token: string, sim: boolean, map: Record<string, number>) =>
    saxoFetchAccounts(token, sim).then((d: { client_key: string; accounts: Record<string, unknown>[] }) => {
      setClientKey(d.client_key)
      setSaxoAccounts(d.accounts.map(a => ({ ...a, app_account_id: map[a.AccountId as string] ?? undefined })) as typeof saxoAccounts)
    })
  const applySession = (d: { access_token?: string; expires_at?: number }, sim: boolean, map: Record<string, number>) => {
    setAccessToken(d.access_token || ''); setExpiresAt(d.expires_at ?? null); setSessionMsg('')
    return loadAccounts(d.access_token || '', sim, map)
  }

  // Back from Saxo's login with a code: exchange it (the server stores the tokens), then load the accounts
  useEffect(() => {
    const s = settingsQuery.data
    if (!returnCode || !s || sessionStarted.current) return
    sessionStarted.current = true
    saxoExchangeCode({ app_key: s.app_key, app_secret: s.app_secret, code: returnCode, redirect_uri: redirectUri, use_sim: !!s.use_sim, remember: true })
      .then(d => applySession(d, !!s.use_sim, (s.account_map || {}) as Record<string, number>))
      .catch(e => setSessionMsg(apiErrorMsg(e)))
      .finally(() => setReturnCode(''))
  }, [returnCode, settingsQuery.data])  // eslint-disable-line react-hooks/exhaustive-deps

  // Otherwise ask the server for a valid token (it refreshes it itself and keeps it alive in the background)
  useEffect(() => {
    const s = settingsQuery.data
    if (!s || returnCode || sessionStarted.current) return
    sessionStarted.current = true
    saxoSession().then(d => {
      if (d.connected) return applySession(d, !!d.use_sim, (s.account_map || {}) as Record<string, number>)
      if (d.status === 'expired' || d.transient) setSessionMsg(d.reason || '')
    }).catch(() => { /* not reachable — the Connect button is still there */ })
  }, [settingsQuery.data, returnCode])  // eslint-disable-line react-hooks/exhaustive-deps

  // Import options
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const lastRun = useLastRun('saxo', setDateFrom, setDateTo, startDate)
  const [replaceMode, setReplaceMode] = useState(false)
  const [importInv, setImportInv] = useState(true)
  const [importCharges, setImportCharges] = useState(true)

  // Preview + import
  const [preview, setPreview] = useState<{ inv_records: unknown[]; charge_records: unknown[]; sec_matches: Record<string, unknown> } | null>(null)
  const [selectedInv, setSelectedInv] = useState<Set<string>>(new Set())
  const [secMappingOverrides, setSecMappingOverrides] = useState<Record<string, number>>({})
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)

  const isAuthenticated = !!accessToken && !!expiresAt && nowSeconds() < expiresAt
  const minutesLeft = expiresAt ? Math.max(0, Math.round((expiresAt - nowSeconds()) / 60)) : 0

  // One click: remember the credentials, then go to Saxo's login — it returns here and the code above does the rest
  const connectMut = useMutation({
    mutationFn: async () => {
      await saxoSaveCredentials({ app_key: appKey, app_secret: appSecret, use_sim: useSim })
      const d = await saxoGetAuthUrl(appKey, appSecret, redirectUri, useSim)
      window.location.href = d.url
    },
  })
  const refreshMut = useMutation({
    mutationFn: () => saxoSession(true),
    onSuccess: (d) => {
      if (d.connected) { setAccessToken(d.access_token || ''); setExpiresAt(d.expires_at ?? null) }
      else setSessionMsg(d.reason || 'The Saxo login has expired — connect again.')
    },
  })
  const fetchAccountsMut = useMutation({
    mutationFn: () => loadAccounts(accessToken, useSim, savedAccountMap),
  })

  // Keep the page's token fresh while it is open: the server refreshes it, we just ask again shortly before it runs out
  useEffect(() => {
    if (!expiresAt) return
    const t = setInterval(() => {
      if (Date.now() / 1000 > expiresAt - 300) refreshMut.mutate()
    }, 60_000)
    return () => clearInterval(t)
  }, [expiresAt])  // eslint-disable-line react-hooks/exhaustive-deps

  // Map a Saxo account to the app account whose name contains its id (e.g. "Saxo - 928371INET"), when exactly one does
  const saxoApps = (allAccounts.data || []) as Array<{ id: number; name: string }>
  if (useOnChange([saxoAccounts, allAccounts.data]) && saxoApps.length && saxoAccounts.some(a => !a.app_account_id)) {
    const next = saxoAccounts.map(a => {
      if (a.app_account_id) return a
      const hits = saxoApps.filter(x => String(x.name).toLowerCase().includes(String(a.AccountId).toLowerCase()))
      return hits.length === 1 ? { ...a, app_account_id: hits[0].id } : a
    })
    if (next.some((a, i) => a !== saxoAccounts[i])) setSaxoAccounts(next)
  }

  // Keep the account mapping in step with the accounts (and save it) whenever they change
  const saxoMapOf = (list: typeof saxoAccounts) => {
    const map: Record<string, number> = {}
    list.forEach(a => { if (a.app_account_id) map[a.AccountId] = a.app_account_id })
    return map
  }
  if (useOnChange(saxoAccounts) && saxoAccounts.length) setSavedAccountMap(saxoMapOf(saxoAccounts))
  useEffect(() => {
    if (saxoAccounts.length) saxoSaveAccountMap(saxoMapOf(saxoAccounts)).catch(() => {})
  }, [saxoAccounts])  // eslint-disable-line react-hooks/exhaustive-deps
  const fetchTradesMut = useMutation({
    mutationFn: () => saxoFetchTrades({ access_token: accessToken, client_key: clientKey, saxo_accounts: saxoAccounts, date_from: dateFrom, date_to: dateTo, use_sim: useSim }),
    onSuccess: (d) => {
      setPreview(d)
      setSelectedInv(new Set([
        ...defaultSelection(d.inv_records as Array<Record<string, unknown>>),
        ...defaultSelection((d.charge_records ?? []) as Array<Record<string, unknown>>),
      ]))
      setSecMappingOverrides({})
      lastRun.remember(dateFrom, dateTo, 'preview')
    },
  })
  const importMut = useMutation({
    mutationFn: async () => {
      const toSave = Object.fromEntries(Object.entries(secMappingOverrides).filter(([, v]) => v > 0))
      if (Object.keys(toSave).length > 0) {
        await saveSecurityMappings('Saxo Bank', toSave)
      }
      const selectedDescs = preview
        ? (preview.inv_records as Array<Record<string, unknown>>)
            .concat((preview.charge_records as Array<Record<string, unknown>>) ?? [])
            .filter(r => selectedInv.has(r.desc as string) && !inOikos(r.desc as string))
            .map(r => r.desc as string)
        : null
      return saxoImport({ access_token: accessToken, client_key: clientKey, saxo_accounts: saxoAccounts, date_from: dateFrom, date_to: dateTo, use_sim: useSim, replace_mode: replaceMode, import_inv: importInv, import_charges: importCharges, selected_descs: selectedDescs })
    },
    onSuccess: (d) => { setImportResult(d); setPreview(null); lastRun.remember(dateFrom, dateTo, 'import') },
  })
  const runImport = useOnce(importMut)

  const previewRecs = preview ? (preview.inv_records as Record<string, unknown>[]).concat((preview.charge_records as Record<string, unknown>[]) ?? []) : []
  const review = useBrokerReview({ broker: 'saxo', records: previewRecs,
    invAccountIds: saxoAccounts.filter(a => a.app_account_id).map(a => Number(a.app_account_id)),
    dateFrom: dateFrom || null, dateTo: dateTo || todayLocal() })
  // a record the review found in Oikos is linked or corrected, never imported again
  const inOikos = (desc: string) => review.byRecord.has(desc)
  const statusColor = (s: string) => ({ new: 'text-green-600 bg-green-50', exists: 'text-slate-400 bg-slate-50', likely_dup: 'text-orange-500 bg-orange-50' }[s] || 'text-slate-600 bg-slate-100')
  const statusLabel = (s: string) => ({ new: 'New', exists: 'Exists', likely_dup: 'Fuzzy Dup' }[s] || s)

  return (
    <div className="space-y-4">
      <InfoBox>
        Import trading history from <strong>Saxo Bank</strong> via the OpenAPI. Enter your app credentials once and click <strong>Connect to Saxo</strong>; after that Oikos keeps the connection alive and you go straight to fetching and importing trades.
      </InfoBox>

      {/* Credentials */}
      <Card>
        <CardHeader><CardTitle>🔐 Credentials</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">App Key (Client ID)</label>
              <input className="w-full border rounded px-3 py-1.5 text-sm" placeholder="AppKey…" value={appKey} onChange={e => setAppKey(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">App Secret</label>
              <input type="password" className="w-full border rounded px-3 py-1.5 text-sm" placeholder="AppSecret…" value={appSecret} onChange={e => setAppSecret(e.target.value)} />
            </div>
          </div>
          <div className="text-xs text-slate-500">
            Redirect URL for this address: <code className="bg-slate-100 px-1 rounded select-all">{redirectUri}</code> — add it (and the one for every other
            address you open Oikos from) to your Saxo app's redirect URLs.
          </div>
          <div className="text-xs text-slate-500">
            If Saxo's login page answers <i>Invalid or unknown client_id</i>, the key is right but Saxo has deactivated the app (it can still be listed as
            <i> Live App – Approved</i>): open the Saxo developer portal → Apps → Live Apps and re-activate it, then connect again.
          </div>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={useSim} onChange={e => setUseSim(e.target.checked)} className="rounded" />
              Use Simulation environment
            </label>
          </div>
          {useSim && <div className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded p-2">⚠️ Simulation mode active — connects to sim.logonvalidation.net</div>}
        </CardBody>
      </Card>

      {/* Authentication */}
      <Card>
        <CardHeader><CardTitle>🔑 Authentication</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          {isAuthenticated ? (
            <div className="flex items-center gap-3">
              <span className="text-green-600 font-medium text-sm">✅ Authenticated</span>
              <span className="text-xs bg-slate-100 px-2 py-0.5 rounded">{useSim ? 'Simulation' : 'Live'}</span>
              <span className="text-xs text-slate-500">Token expires in {minutesLeft} min</span>
              {minutesLeft < 5 && (
                <Button size="sm" onClick={() => refreshMut.mutate()} disabled={refreshMut.isPending}>
                  {refreshMut.isPending ? <Spinner size={12} /> : <RefreshCw size={12} />} Refresh
                </Button>
              )}
              <button className="ml-auto text-xs text-red-500" onClick={() => { setAccessToken(''); setExpiresAt(null); setSaxoAccounts([]) }}>
                Logout
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {sessionMsg && <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">{sessionMsg}</div>}
              <div className="flex items-center gap-3">
                <Button onClick={() => connectMut.mutate()} disabled={!appKey || !appSecret || connectMut.isPending || !!returnCode}>
                  {connectMut.isPending || returnCode ? <Spinner size={14} /> : null} {returnCode ? 'Finishing…' : 'Connect to Saxo'}
                </Button>
                <span className="text-xs text-slate-500">Saxo's login opens in this tab and brings you back here. You only do this once — Oikos keeps the connection alive in the background.</span>
              </div>
            </div>
          )}
          {(connectMut.isError || refreshMut.isError) && (
            <ErrorBox msg={(() => {
              const err = connectMut.error || refreshMut.error
              if (!err) return ''
              const axiosErr = err as { response?: { data?: { detail?: string } }; message?: string }
              return axiosErr.response?.data?.detail || axiosErr.message || 'Unknown error'
            })()} />
          )}
        </CardBody>
      </Card>

      {/* Account Mapping */}
      {isAuthenticated && (
        <Card>
          <CardHeader>
            <CardTitle>🏦 Account Mapping</CardTitle>
            <Button size="sm" onClick={() => fetchAccountsMut.mutate()} disabled={fetchAccountsMut.isPending}>
              {fetchAccountsMut.isPending ? <Spinner size={12} /> : <RefreshCw size={12} />} Fetch Saxo Accounts
            </Button>
          </CardHeader>
          <CardBody>
            {fetchAccountsMut.isError && <ErrorBox msg={apiErrorMsg(fetchAccountsMut.error)} />}
            {saxoAccounts.length === 0 ? (
              <p className="text-sm text-slate-400">No accounts fetched yet. Click "Fetch Saxo Accounts" above.</p>
            ) : (
              <table className="w-full text-sm">
                <thead><tr className="text-xs text-slate-500 border-b">
                  <th className="text-left py-1 pr-3">Saxo Account</th>
                  <th className="text-left py-1 pr-3">Type</th>
                  <th className="text-left py-1 pr-3">Currency</th>
                  <th className="text-left py-1">Map to App Account</th>
                </tr></thead>
                <tbody>
                  {saxoAccounts.map((acc, i) => (
                    <tr key={acc.AccountId} className="border-b last:border-0">
                      <td className="py-1.5 pr-3 font-mono text-xs">{acc.AccountId}</td>
                      <td className="py-1.5 pr-3 text-slate-500">{acc.AccountType}</td>
                      <td className="py-1.5 pr-3 text-slate-500">{acc.Currency}</td>
                      <td className="py-1.5">
                        <Select value={acc.app_account_id ?? ''} onChange={e => {
                          const v = e.target.value ? Number(e.target.value) : undefined
                          setSaxoAccounts(prev => prev.map((a, j) => j === i ? { ...a, app_account_id: v } : a))
                        }}>
                          <option value="">— not mapped —</option>
                          <AccountOptions accounts={(allAccounts.data || []) as Record<string, unknown>[]} />
                        </Select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      )}

      {/* Import Options */}
      {isAuthenticated && saxoAccounts.some(a => a.app_account_id) && (
        <Card>
          <CardHeader><CardTitle>📅 Import Options</CardTitle></CardHeader>
          <CardBody className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Date From</label>
                <DateInput type="date" className="w-full border rounded px-3 py-1.5 text-sm" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Date To</label>
                <DateInput type="date" className="w-full border rounded px-3 py-1.5 text-sm" value={dateTo} onChange={e => setDateTo(e.target.value)} />
              </div>
            </div>
            <LastRunNote last={lastRun.last} to={dateTo} />
            <div className="flex gap-4 text-sm">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} className="rounded" />
                Replace mode (re-import existing)
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={importInv} onChange={e => setImportInv(e.target.checked)} className="rounded" />
                Import trades
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={importCharges} onChange={e => setImportCharges(e.target.checked)} className="rounded" />
                Import charges
              </label>
            </div>
            <Button onClick={() => { setPreview(null); setImportResult(null); fetchTradesMut.mutate() }}
              disabled={fetchTradesMut.isPending}>
              {fetchTradesMut.isPending ? <><Spinner size={14} /> Fetching…</> : <>🔍 Fetch & Preview</>}
            </Button>
            {fetchTradesMut.isError && <ErrorBox msg={apiErrorMsg(fetchTradesMut.error)} />}
          </CardBody>
        </Card>
      )}

      {/* Preview */}
      {preview && (
        <Card>
          <CardHeader>
            {(() => {
              const recs = preview.inv_records as Array<Record<string, unknown>>
              const chg = preview.charge_records as Array<Record<string, unknown>>
              const importCount = recs.concat(chg).filter(r => selectedInv.has(r.desc as string) && !inOikos(r.desc as string)).length
              return <CardTitle>Preview — {recs.length} trades, {chg.length} account entries · <span className="text-green-600">{importCount} to import</span></CardTitle>
            })()}
          </CardHeader>
          <CardBody className="space-y-3">
            {(preview.inv_records as unknown[]).length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead><tr className="text-slate-500 border-b">
                    <th className="text-left py-1 pr-3">
                      <SelectAllCheckbox records={preview.inv_records as Record<string, unknown>[]} selected={selectedInv} setSelected={setSelectedInv} />
                    </th>
                    {['Status', 'Date', 'Account', 'Action', 'Security', 'Qty', 'Price', 'Amount'].map(h => (
                      <th key={h} className="text-left py-1 pr-3">{h}</th>
                    ))}
                  </tr></thead>
                  <tbody>
                    {(preview.inv_records as Array<Record<string, unknown>>).map((r, i) => {
                      const willImport = selectedInv.has(r.desc as string) && !inOikos(r.desc as string)
                      return (
                        <tr key={i} className={`border-b last:border-0 ${!willImport && r.status !== 'exists' ? 'opacity-50' : ''}`}>
                          <td className="py-1 pr-3">
                            <ReviewCell review={review} rec={r} status={r.status as string} checked={willImport}
                              onToggle={v => setSelectedInv(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                          </td>
                          <td className="py-1 pr-3">
                            <ReviewStatus review={review} rec={r}>
                              <span className={`px-1.5 py-0.5 rounded text-xs font-medium ${statusColor(r.status as string)}`}>
                                {statusLabel(r.status as string)}
                              </span>
                              <ReconciledTag value={r.reconciled as boolean | null | undefined} />
                            </ReviewStatus>
                          </td>
                          <td className="py-1 pr-3 font-mono">{r.date as string}</td>
                          <td className="py-1 pr-3">{r.account as string}</td>
                          <td className="py-1 pr-3">{r.action as string}</td>
                          <td className="py-1 pr-3">{r.symbol as string ?? r.description as string}</td>
                          <td className="py-1 pr-3 text-right">{typeof r.quantity === 'number' ? fmtNum(r.quantity, 4) : ''}</td>
                          <td className="py-1 pr-3 text-right">{typeof r.price === 'number' ? fmtNum(r.price, 4) : ''}</td>
                          <td className="py-1 pr-3 text-right">{typeof r.total === 'number' ? fmtNum(r.total, 2) : ''}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {(preview.charge_records as unknown[]).length > 0 && (
              <div className="overflow-x-auto">
                <div className="text-xs font-medium text-slate-600 mb-1">Account entries — CFD financing, dividends (net of withholding tax), custody fees, VAT …</div>
                <table className="w-full text-xs">
                  <thead><tr className="text-slate-500 border-b">
                    <th className="text-left py-1 pr-3">
                      <SelectAllCheckbox records={preview.charge_records as Record<string, unknown>[]} selected={selectedInv} setSelected={setSelectedInv} />
                    </th>
                    {['Status', 'Date', 'Entry', 'Security', 'Action', 'Amount'].map(h => (
                      <th key={h} className="text-left py-1 pr-3">{h}</th>
                    ))}
                  </tr></thead>
                  <tbody>
                    {(preview.charge_records as Array<Record<string, unknown>>).map((r, i) => {
                      const willImport = selectedInv.has(r.desc as string) && !inOikos(r.desc as string)
                      return (
                        <tr key={i} className={`border-b last:border-0 ${!willImport && r.status !== 'exists' ? 'opacity-50' : ''}`}>
                          <td className="py-1 pr-3">
                            <ReviewCell review={review} rec={r} status={String(r.status ?? 'new')} checked={willImport}
                              onToggle={v => setSelectedInv(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                          </td>
                          <td className="py-1 pr-3">
                            <ReviewStatus review={review} rec={r}>
                              <span className={`px-1.5 py-0.5 rounded text-xs font-medium ${statusColor(String(r.status ?? 'new'))}`}>{statusLabel(String(r.status ?? 'new'))}</span>
                              <ReconciledTag value={r.reconciled as boolean | null | undefined} />
                            </ReviewStatus>
                          </td>
                          <td className="py-1 pr-3 font-mono">{r.date as string}</td>
                          <td className="py-1 pr-3">{r.charge_type as string}</td>
                          <td className="py-1 pr-3">{(r.symbol as string) || (r.name as string) || '—'}</td>
                          <td className="py-1 pr-3">{r.action as string}</td>
                          <td className="py-1 pr-3 text-right">{typeof r.total_eur === 'number' ? fmtNum(r.total_eur, 2) : ''}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {Object.keys(preview.sec_matches).length > 0 && (
              <SecurityMappingPanel
                secMatches={preview.sec_matches as Record<string, { sec_id: number | null; match_type: string }>}
                overrides={secMappingOverrides}
                onChange={(key, val) => setSecMappingOverrides(prev => ({ ...prev, [key]: val }))}
              />
            )}
            <BrokerReconcilePanel review={review} shownDescs={new Set(previewRecs.map(r => String(r.desc)))} />
            {(() => {
              const importCount = previewRecs.filter(r => selectedInv.has(r.desc as string) && !inOikos(r.desc as string)).length
              return (
                <ApplyBar review={review} importCount={importCount} importing={importMut.isPending || fetchTradesMut.isPending}
                  onImport={runImport} onDone={() => fetchTradesMut.mutate()} />
              )
            })()}
            {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
          </CardBody>
        </Card>
      )}

      {importResult && (
        <SuccessBox msg={
          (importResult.imported as number ?? 0) === 0 && (importResult.investments_inserted as number ?? 0) === 0
            ? `All records already exist in the database — nothing new to import.`
            : `Import complete. Investments: ${importResult.investments_inserted ?? importResult.imported ?? 0} inserted. Charges: ${importResult.charges_inserted ?? 0} inserted.`
        } />
      )}

      {/* PDF Reconciliation for charges/fees */}
      <SaxoPdfSection allAccounts={allAccounts.data || []} saxoAccounts={saxoAccounts} />
    </div>
  )
}

function SaxoPdfSection({ allAccounts, saxoAccounts }: { allAccounts: Array<{ id: number; name: string }>; saxoAccounts: Array<{ AccountId: string; app_account_id?: number }> }) {
  const qc = useQueryClient()
  const [pdfFile, setPdfFile] = useState<File | null>(null)
  const [pdfAccountId, setPdfAccountId] = useState<number | ''>('')
  const [replaceMode, setReplaceMode] = useState(false)
  const [pdfPreview, setPdfPreview] = useState<{ records: Array<Record<string, unknown>>; sec_matches: Record<string, unknown> } | null>(null)
  const [pdfResult, setPdfResult] = useState<Record<string, unknown> | null>(null)

  // Pre-fill account from saxo mapping if only one mapped
  const mappedAppId = saxoAccounts.find(a => a.app_account_id)?.app_account_id
  const effectiveAccountId = pdfAccountId !== '' ? pdfAccountId : (mappedAppId ?? '')

  const settingsQuery = useQuery({ queryKey: ['saxoSettings'], queryFn: saxoGetSettings })
  const { data: payees = [] } = useQuery({ queryKey: ['payees', 'bank'], queryFn: getPayees })
  const chargePayeeId: number | '' = settingsQuery.data?.charge_payee_id ?? ''
  const chargePayeeMut = useMutation({
    mutationFn: (payeeId: number | null) => saxoSaveChargePayee(payeeId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['saxoSettings'] }),
  })

  const previewMut = useMutation({
    mutationFn: () => saxoPdfPreview(pdfFile!),
    onSuccess: setPdfPreview,
  })
  const importMut = useMutation({
    mutationFn: () => saxoPdfImport(pdfFile!, effectiveAccountId as number, '', replaceMode),
    onSuccess: (d) => { setPdfResult(d); setPdfPreview(null) },
  })
  const runImport = useOnce(importMut)

  const statusColor = (s: string) => s === 'exists' ? 'text-slate-400 bg-slate-50' : 'text-green-600 bg-green-50'
  const newCount = pdfPreview ? pdfPreview.records.filter(r => r.status === 'new').length : 0

  return (
    <Card>
      <CardHeader><CardTitle>💸 Account Charges (CFD Finance · Dividends · Fees)</CardTitle></CardHeader>
      <CardBody className="space-y-3">
        <InfoBox>
          The Saxo API's <strong>Fetch &amp; Preview</strong> (Saxo Bank tab) already brings in these account entries — overnight CFD financing, custody fees, VAT, dividends and CFD dividend adjustments — through the <code>/cs/v1/reports/bookings/</code> endpoint, alongside the trades. Use the <strong>Transaction and Balance Report PDF</strong> (Saxo → My Portfolio → Reports) for periods the API doesn't return, or to cross-check.
        </InfoBox>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Target App Account</label>
            <Select value={effectiveAccountId} onChange={e => setPdfAccountId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">— select account —</option>
              <AccountOptions accounts={allAccounts as Record<string, unknown>[]} />
            </Select>
          </div>
          <div className="flex items-end">
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} className="rounded" />
              Replace mode
            </label>
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">
            Charge Payee <span className="font-normal text-slate-400">— used for account-level entries (VAT, CustodyFee, FinancingCost, …) that have no security</span>
          </label>
          <Select
            value={chargePayeeId}
            onChange={e => chargePayeeMut.mutate(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">— default (auto-create "Saxo Bank") —</option>
            {(payees as Record<string, unknown>[]).map(p => (
              <option key={String(p.id)} value={String(p.id)}>{String(p.name)}</option>
            ))}
          </Select>
        </div>

        {pdfFile ? (
          <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
            <CheckCircle size={16} className="text-green-500" />
            <span className="text-sm font-medium">{pdfFile.name}</span>
            <button className="ml-auto text-xs text-red-500" onClick={() => { setPdfFile(null); setPdfPreview(null); setPdfResult(null) }}>Remove</button>
          </div>
        ) : (
          <FileDropZone accept=".pdf" onChange={f => { setPdfFile(f); setPdfPreview(null); setPdfResult(null) }}
            label="Upload Transaction and Balance Report (PDF)" />
        )}

        {pdfFile && (
          <Button onClick={() => { setPdfResult(null); previewMut.mutate() }} disabled={previewMut.isPending}>
            {previewMut.isPending ? <><Spinner size={14} /> Parsing…</> : <>🔍 Preview Charges</>}
          </Button>
        )}
        {previewMut.isError && <ErrorBox msg={apiErrorMsg(previewMut.error)} />}

        {pdfPreview && (
          <div className="space-y-3">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead><tr className="text-slate-500 border-b">
                  {['Status', 'Date', 'Type', 'Description', 'Amount', 'Currency'].map(h => (
                    <th key={h} className="text-left py-1 pr-3">{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {pdfPreview.records.map((r, i) => (
                    <tr key={i} className="border-b last:border-0">
                      <td className="py-1 pr-3">
                        <span className={`px-1.5 py-0.5 rounded text-xs font-medium ${statusColor(r.status as string)}`}>
                          {r.status === 'exists' ? 'Exists' : 'New'}
                        </span>
                        <ReconciledTag value={r.reconciled as boolean | null | undefined} />
                      </td>
                      <td className="py-1 pr-3 font-mono">{r.date as string}</td>
                      <td className="py-1 pr-3">{r.charge_type as string}</td>
                      <td className="py-1 pr-3 max-w-xs truncate">{r.name as string ?? r.desc as string}</td>
                      <td className="py-1 pr-3 text-right">{typeof r.total_eur === 'number' ? fmtNum(r.total_eur, 2) : ''}</td>
                      <td className="py-1 pr-3">{r.currency as string}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Button onClick={runImport} disabled={importMut.isPending || !effectiveAccountId || newCount === 0}>
              {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>✅ Import {newCount} new charges</>}
            </Button>
            {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
          </div>
        )}

        {pdfResult && (
          <SuccessBox msg={`PDF import complete. ${pdfResult.imported ?? 0} charges inserted, ${pdfResult.skipped ?? 0} skipped.`} />
        )}
      </CardBody>
    </Card>
  )
}

// ── Brokerage → Coinbase ──────────────────────────────────────────────────────

const TEXT_SECURITY = typeof CSS !== 'undefined' && CSS.supports('-webkit-text-security', 'disc')

function CoinbaseTab({ startDate }: { startDate?: string | null }) {
  const allAccounts = useQuery({ queryKey: ['allAccounts'], queryFn: getAllAccounts })
  const settingsQuery = useQuery({ queryKey: ['coinbaseSettings'], queryFn: coinbaseGetSettings })

  const [apiKey, setApiKey] = useState('')
  const [apiSecret, setApiSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [remember, setRemember] = useState(true)
  const [accountId, setAccountId] = useState<number | ''>('')
  const [cashAccountId, setCashAccountId] = useState<number | ''>('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const lastRun = useLastRun('coinbase', setDateFrom, setDateTo, startDate)
  const [replaceMode, setReplaceMode] = useState(false)

  const [testResult, setTestResult] = useState<Array<Record<string, unknown>> | null>(null)
  const [preview, setPreview] = useState<{ raw_count: number; inv_records: Array<Record<string, unknown>>; tx_records: Array<Record<string, unknown>>; sec_matches: Record<string, unknown> } | null>(null)
  const [selectedInv, setSelectedInv] = useState<Set<string>>(new Set())
  const [selectedTx, setSelectedTx] = useState<Set<string>>(new Set())
  const [secMappingOverrides, setSecMappingOverrides] = useState<Record<string, number>>({})
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)
  // saved keys: the key fields stay folded away and the tab connects by itself; "Change keys" opens them
  const [editKeys, setEditKeys] = useState(false)
  const [savedNow, setSavedNow] = useState(false)
  const savedKeys = savedNow || !!(settingsQuery.data?.api_key && settingsQuery.data?.api_secret)

  const testMut = useMutation({
    mutationFn: (keys?: { api_key: string; api_secret: string }) =>
      coinbaseTest(keys ? { ...keys, remember: false } : { api_key: apiKey, api_secret: apiSecret, remember }),
    onSuccess: (d, keys) => {
      setTestResult(d.accounts)
      if (!keys && remember) { setSavedNow(true); setEditKeys(false) }    // typed in and saved: fold the fields away
    },
  })

  if (useOnChange(settingsQuery.data) && settingsQuery.data) {
    const s = settingsQuery.data
    if (s.api_key)    setApiKey(s.api_key)
    if (s.api_secret) setApiSecret(s.api_secret)
    if (s.account_id)      setAccountId(Number(s.account_id))
    if (s.cash_account_id) setCashAccountId(Number(s.cash_account_id))
  }
  // Test saved keys once, when the saved settings arrive
  useEffect(() => {
    const s = settingsQuery.data
    if (s?.api_key && s.api_secret) testMut.mutate({ api_key: s.api_key, api_secret: s.api_secret })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsQuery.data])
  const fetchMut = useMutation({
    mutationFn: () => coinbaseFetch({ api_key: apiKey, api_secret: apiSecret, account_id: accountId || null, cash_account_id: cashAccountId || null, date_from: dateFrom, date_to: dateTo, remember }),
    onSuccess: (d) => {
      setPreview(d)
      setSelectedInv(defaultSelection(d.inv_records as Array<Record<string, unknown>>))
      setSelectedTx(defaultSelection(d.tx_records as Array<Record<string, unknown>>))
      setSecMappingOverrides({})
      lastRun.remember(dateFrom, dateTo, 'preview')
    },
  })
  const importMut = useMutation({
    mutationFn: async () => {
      const toSave = Object.fromEntries(Object.entries(secMappingOverrides).filter(([, v]) => v > 0))
      if (Object.keys(toSave).length > 0) {
        await saveSecurityMappings('Coinbase', toSave)
      }
      const invRecs = preview!.inv_records
      const txRecs  = preview!.tx_records
      return coinbaseImport({
        api_key: apiKey, api_secret: apiSecret,
        account_id: accountId || null, cash_account_id: cashAccountId || null,
        date_from: dateFrom, date_to: dateTo, replace_mode: replaceMode,
        selected_inv: invRecs.filter(r => selectedInv.has(r.desc as string)).map(r => r.desc),
        selected_tx:  txRecs.filter(r  => selectedTx.has(r.desc as string)).map(r => r.desc),
      })
    },
    onSuccess: (d) => { setImportResult(d); setPreview(null); lastRun.remember(dateFrom, dateTo, 'import') },
  })
  const runImport = useOnce(importMut)

  const sc = (s: string) => ({ new: 'text-green-600 bg-green-50', exists: 'text-slate-400 bg-slate-50', likely_dup: 'text-orange-500 bg-orange-50' }[s] ?? 'text-slate-600 bg-slate-100')
  const sl = (s: string) => ({ new: 'New', exists: 'Exists', likely_dup: 'Fuzzy Dup' }[s] ?? s)

  const PreviewTable = ({ records, selected, setSelected, cols }: {
    records: Array<Record<string, unknown>>; selected: Set<string>; setSelected: React.Dispatch<React.SetStateAction<Set<string>>>
    cols: Array<{ key: string; label: string; right?: boolean }>
  }) => (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead><tr className="text-slate-500 border-b">
          <th className="text-left py-1 pr-3"><SelectAllCheckbox records={records} selected={selected} setSelected={setSelected} /></th>
          <th className="text-left py-1 pr-3">Status</th>
          {cols.map(c => <th key={c.key} className={`${c.right ? 'text-right' : 'text-left'} py-1 pr-3`}>{c.label}</th>)}
        </tr></thead>
        <tbody>
          {records.map((r, i) => {
            const willImport = selected.has(r.desc as string)
            return (
              <tr key={i} className={`border-b last:border-0 ${r.status !== 'exists' && !willImport ? 'opacity-40' : ''}`}>
                <td className="py-1 pr-3">
                  <ImportCheckboxCell status={r.status as string} checked={willImport}
                    onToggle={v => setSelected(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                </td>
                <td className="py-1 pr-3"><span className={`px-1.5 py-0.5 rounded text-xs font-medium ${sc(r.status as string)}`}>{sl(r.status as string)}</span></td>
                {cols.map(c => <td key={c.key} className={`py-1 pr-3 ${c.right ? 'text-right font-mono' : ''}`}>{String(r[c.key] ?? '')}</td>)}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )

  return (
    <div className="space-y-4">
      <InfoBox>
        Import trades, staking rewards, and transfers from <strong>Coinbase</strong> using the REST API. Staking rewards are recorded as <strong>Reinvest</strong> (new units received as income, cost basis set at FMV on receipt date).
      </InfoBox>

      <details className="border rounded-lg p-3 text-sm">
        <summary className="cursor-pointer text-slate-600 font-medium">ℹ️ How to create Coinbase API keys (click to expand)</summary>
        <div className="mt-3 space-y-2 text-xs text-slate-600">
          <p><strong>Option A — CDP / Cloud API keys (recommended)</strong></p>
          <p>Go to <code>cloud.coinbase.com/access/api</code> → Create API Key. Enable <code>wallet:accounts:read</code> + <code>wallet:transactions:read</code>. Paste the <strong>Key Name</strong> into API Key and the full <strong>PEM block</strong> into API Secret.</p>
          <p><strong>Option B — Legacy API keys</strong></p>
          <p>Log in to coinbase.com → avatar → Settings → API → New API Key. Tick the read permissions and paste the short key + secret below.</p>
        </div>
      </details>

      {/* Credentials */}
      <Card>
        <CardHeader><CardTitle>🔑 API Credentials</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          {savedKeys && !editKeys ? (
            <div className="flex items-center gap-3 flex-wrap text-sm">
              {testMut.isPending ? <span className="text-slate-500 flex items-center gap-2"><Spinner size={12} /> Connecting with your saved keys…</span>
                : testMut.isError ? <span className="text-amber-700">Your saved keys did not connect.</span>
                : testResult ? null : <span className="text-slate-500">Using your saved keys.</span>}
              <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setEditKeys(true)}>Change keys</button>
              {!testMut.isPending && (
                <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => testMut.mutate(undefined)}>Reconnect</button>
              )}
            </div>
          ) : (<>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">API Key (or CDP Key Name)</label>
              <input className="w-full border rounded px-3 py-1.5 text-sm font-mono" placeholder="organizations/…/apiKeys/…" value={apiKey} onChange={e => setApiKey(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">API Secret (or CDP Private Key PEM)</label>
              <div className="relative">
                {/* a textarea has no password type: hide the key's characters, or blur them where the browser can't */}
                <textarea className={`w-full border rounded px-3 py-1.5 text-sm font-mono h-20 resize-none pr-14 ${!showSecret && apiSecret && !TEXT_SECURITY ? 'blur-sm select-none' : ''}`}
                  style={!showSecret && TEXT_SECURITY ? { WebkitTextSecurity: 'disc' } as React.CSSProperties : undefined}
                  spellCheck={false} autoComplete="off"
                  placeholder="-----BEGIN EC PRIVATE KEY-----…" value={apiSecret} onChange={e => setApiSecret(e.target.value)} />
                <button type="button" onClick={() => setShowSecret(x => !x)}
                  className="absolute right-3 top-2 text-xs text-slate-500 hover:text-slate-700">
                  {showSecret ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} className="rounded" />
            💾 Remember credentials (stored in app settings)
          </label>
          <div className="flex gap-2">
            <Button onClick={() => testMut.mutate(undefined)} disabled={!apiKey || !apiSecret || testMut.isPending} size="sm">
              {testMut.isPending ? <Spinner size={12} /> : null} 🔌 Establish Connection
            </Button>
          </div>
          </>)}
          {testMut.isError && <ErrorBox msg={apiErrorMsg(testMut.error)} />}
          {testResult && (
            <div className="text-xs text-green-700 bg-green-50 border border-green-200 rounded p-2">
              ✅ Connected — {testResult.length} account(s): {testResult.map(a => `${a.currency_code as string} (${(a.balance as number)?.toFixed(4)})`).join(', ')}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Account Mapping */}
      <Card>
        <CardHeader><CardTitle>🏦 Account Mapping</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Investment account (buys, sells, staking)</label>
              <Select value={accountId} onChange={e => setAccountId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">— select account —</option>
                <AccountOptions accounts={(allAccounts.data || []) as Record<string, unknown>[]} />
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Cash account <span className="text-slate-400">(optional — fiat deposits/withdrawals)</span></label>
              <Select value={cashAccountId} onChange={e => setCashAccountId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">— none (use investment account) —</option>
                <AccountOptions accounts={(allAccounts.data || []) as Record<string, unknown>[]} />
              </Select>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Date + Options */}
      <Card>
        <CardHeader><CardTitle>📅 Date Filter & Options</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <p className="text-xs text-slate-500">The Coinbase API has no server-side date filter — all pages are fetched then filtered client-side. Set a narrow range to reduce fetch time.</p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">From</label>
              <DateInput type="date" className="w-full border rounded px-3 py-1.5 text-sm" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">To</label>
              <DateInput type="date" className="w-full border rounded px-3 py-1.5 text-sm" value={dateTo} onChange={e => setDateTo(e.target.value)} />
            </div>
          </div>
          <LastRunNote last={lastRun.last} to={dateTo} />
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input type="checkbox" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} className="rounded" />
            Replace mode — delete all existing Coinbase records before importing
          </label>
          <Button onClick={() => { setPreview(null); setImportResult(null); fetchMut.mutate() }}
            disabled={!apiKey || !apiSecret || !accountId || fetchMut.isPending}>
            {fetchMut.isPending ? <><Spinner size={14} /> Fetching…</> : <>📡 Fetch & Preview</>}
          </Button>
          {fetchMut.isError && <ErrorBox msg={apiErrorMsg(fetchMut.error)} />}
        </CardBody>
      </Card>

      {/* Preview */}
      {preview && (() => {
        const invImportCount = preview.inv_records.filter(r => selectedInv.has(r.desc as string)).length
        const txImportCount  = preview.tx_records.filter(r  => selectedTx.has(r.desc as string)).length
        return (
          <Card>
            <CardHeader>
              <CardTitle>Preview — {preview.raw_count} raw · {preview.inv_records.length} inv · {preview.tx_records.length} tx · <span className="text-green-600">{invImportCount + txImportCount} to import</span></CardTitle>
            </CardHeader>
            <CardBody className="space-y-4">
              {preview.inv_records.length > 0 && (
                <>
                  <p className="text-xs font-medium text-slate-600">Investment records</p>
                  <PreviewTable records={preview.inv_records} selected={selectedInv} setSelected={setSelectedInv}
                    cols={[{ key: 'date', label: 'Date' }, { key: 'action', label: 'Action' }, { key: 'symbol', label: 'Symbol' }, { key: 'quantity', label: 'Qty', right: true }, { key: 'total_eur', label: 'Amount', right: true }]} />
                </>
              )}
              {preview.tx_records.length > 0 && (
                <>
                  <p className="text-xs font-medium text-slate-600">Cash transactions</p>
                  <PreviewTable records={preview.tx_records} selected={selectedTx} setSelected={setSelectedTx}
                    cols={[{ key: 'date', label: 'Date' }, { key: 'description', label: 'Description' }, { key: 'amount', label: 'Amount', right: true }, { key: 'currency', label: 'Ccy' }]} />
                </>
              )}
              {Object.keys(preview.sec_matches).length > 0 && (
                <SecurityMappingPanel
                  secMatches={preview.sec_matches as Record<string, { sec_id: number | null; match_type: string }>}
                  overrides={secMappingOverrides}
                  onChange={(key, val) => setSecMappingOverrides(prev => ({ ...prev, [key]: val }))}
                />
              )}
              <Button onClick={runImport} disabled={importMut.isPending || (invImportCount + txImportCount === 0)}>
                {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>✅ Confirm Import ({invImportCount + txImportCount} records)</>}
              </Button>
              {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
            </CardBody>
          </Card>
        )
      })()}

      {importResult && (
        <SuccessBox msg={`Import complete. Investments: ${importResult.investments ?? 0} imported. Transactions: ${importResult.transactions ?? 0} imported. Skipped: ${importResult.investments_skip ?? 0}.`} />
      )}
    </div>
  )
}

// ── Brokerage → Crypto.com ────────────────────────────────────────────────────

function CryptoComTab({ startDate }: { startDate?: string | null }) {
  const allAccounts = useQuery({ queryKey: ['allAccounts'], queryFn: getAllAccounts })
  const settingsQuery = useQuery({ queryKey: ['cryptocomSettings'], queryFn: cryptocomGetSettings })

  const [apiKey, setApiKey] = useState('')
  const [apiSecret, setApiSecret] = useState('')
  const [remember, setRemember] = useState(true)
  const [accountId, setAccountId] = useState<number | ''>('')
  const [cashAccountId, setCashAccountId] = useState<number | ''>('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const lastRun = useLastRun('cryptocom', setDateFrom, setDateTo, startDate)
  const [replaceMode, setReplaceMode] = useState(false)

  const [testResult, setTestResult] = useState<Array<Record<string, unknown>> | null>(null)
  const [preview, setPreview] = useState<{ raw_count: number; inv_records: Array<Record<string, unknown>>; tx_records: Array<Record<string, unknown>>; sec_matches: Record<string, unknown> } | null>(null)
  const [selectedInv, setSelectedInv] = useState<Set<string>>(new Set())
  const [selectedTx, setSelectedTx] = useState<Set<string>>(new Set())
  const [secMappingOverrides, setSecMappingOverrides] = useState<Record<string, number>>({})
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)

  if (useOnChange(settingsQuery.data) && settingsQuery.data) {
    const s = settingsQuery.data
    if (s.api_key)    setApiKey(s.api_key)
    if (s.api_secret) setApiSecret(s.api_secret)
    if (s.account_id)      setAccountId(Number(s.account_id))
    if (s.cash_account_id) setCashAccountId(Number(s.cash_account_id))
  }

  const testMut = useMutation({
    mutationFn: () => cryptocomTest({ api_key: apiKey, api_secret: apiSecret, remember }),
    onSuccess: (d) => setTestResult(d.accounts),
  })
  const fetchMut = useMutation({
    mutationFn: () => cryptocomFetch({ api_key: apiKey, api_secret: apiSecret, account_id: accountId || null, cash_account_id: cashAccountId || null, date_from: dateFrom, date_to: dateTo, remember }),
    onSuccess: (d) => {
      setPreview(d)
      setSelectedInv(defaultSelection(d.inv_records as Array<Record<string, unknown>>))
      setSelectedTx(defaultSelection(d.tx_records as Array<Record<string, unknown>>))
      setSecMappingOverrides({})
      lastRun.remember(dateFrom, dateTo, 'preview')
    },
  })
  const importMut = useMutation({
    mutationFn: async () => {
      const toSave = Object.fromEntries(Object.entries(secMappingOverrides).filter(([, v]) => v > 0))
      if (Object.keys(toSave).length > 0) {
        await saveSecurityMappings('Crypto.com', toSave)
      }
      const invRecs = preview!.inv_records
      const txRecs  = preview!.tx_records
      return cryptocomImport({
        api_key: apiKey, api_secret: apiSecret,
        account_id: accountId || null, cash_account_id: cashAccountId || null,
        date_from: dateFrom, date_to: dateTo, replace_mode: replaceMode,
        selected_inv: invRecs.filter(r => selectedInv.has(r.desc as string)).map(r => r.desc),
        selected_tx:  txRecs.filter(r  => selectedTx.has(r.desc as string)).map(r => r.desc),
      })
    },
    onSuccess: (d) => { setImportResult(d); setPreview(null); lastRun.remember(dateFrom, dateTo, 'import') },
  })
  const runImport = useOnce(importMut)

  const sc = (s: string) => ({ new: 'text-green-600 bg-green-50', exists: 'text-slate-400 bg-slate-50', likely_dup: 'text-orange-500 bg-orange-50' }[s] ?? 'text-slate-600 bg-slate-100')
  const sl = (s: string) => ({ new: 'New', exists: 'Exists', likely_dup: 'Fuzzy Dup' }[s] ?? s)

  const PreviewTable = ({ records, selected, setSelected, cols }: {
    records: Array<Record<string, unknown>>; selected: Set<string>; setSelected: React.Dispatch<React.SetStateAction<Set<string>>>
    cols: Array<{ key: string; label: string; right?: boolean }>
  }) => (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead><tr className="text-slate-500 border-b">
          <th className="text-left py-1 pr-3"><SelectAllCheckbox records={records} selected={selected} setSelected={setSelected} /></th>
          <th className="text-left py-1 pr-3">Status</th>
          {cols.map(c => <th key={c.key} className={`${c.right ? 'text-right' : 'text-left'} py-1 pr-3`}>{c.label}</th>)}
        </tr></thead>
        <tbody>
          {records.map((r, i) => {
            const willImport = selected.has(r.desc as string)
            return (
              <tr key={i} className={`border-b last:border-0 ${r.status !== 'exists' && !willImport ? 'opacity-40' : ''}`}>
                <td className="py-1 pr-3">
                  <ImportCheckboxCell status={r.status as string} checked={willImport}
                    onToggle={v => setSelected(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                </td>
                <td className="py-1 pr-3"><span className={`px-1.5 py-0.5 rounded text-xs font-medium ${sc(r.status as string)}`}>{sl(r.status as string)}</span></td>
                {cols.map(c => <td key={c.key} className={`py-1 pr-3 ${c.right ? 'text-right font-mono' : ''}`}>{String(r[c.key] ?? '')}</td>)}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )

  return (
    <div className="space-y-4">
      <InfoBox>
        Import trades, deposits, and withdrawals from <strong>Crypto.com Exchange</strong> using the REST API.
      </InfoBox>

      <details className="border rounded-lg p-3 text-sm">
        <summary className="cursor-pointer text-slate-600 font-medium">ℹ️ How to create Crypto.com Exchange API keys (click to expand)</summary>
        <div className="mt-3 space-y-2 text-xs text-slate-600">
          <p>Log in to <code>crypto.com/exchange</code> → Settings → API Management → Create API Key.</p>
          <p>Enable the read-only <strong>View</strong> permission (no trading/withdrawal permissions needed). Paste the API Key and Secret below.</p>
        </div>
      </details>

      {/* Credentials */}
      <Card>
        <CardHeader><CardTitle>🔑 API Credentials</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">API Key</label>
              <input className="w-full border rounded px-3 py-1.5 text-sm font-mono" value={apiKey} onChange={e => setApiKey(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">API Secret</label>
              <input className="w-full border rounded px-3 py-1.5 text-sm font-mono" type="password" value={apiSecret} onChange={e => setApiSecret(e.target.value)} />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} className="rounded" />
            💾 Remember credentials (stored in app settings)
          </label>
          <div className="flex gap-2">
            <Button onClick={() => testMut.mutate()} disabled={!apiKey || !apiSecret || testMut.isPending} size="sm">
              {testMut.isPending ? <Spinner size={12} /> : null} 🔌 Establish Connection
            </Button>
          </div>
          {testMut.isError && <ErrorBox msg={apiErrorMsg(testMut.error)} />}
          {testResult && (
            <div className="text-xs text-green-700 bg-green-50 border border-green-200 rounded p-2">
              ✅ Connected — {testResult.length} account(s): {testResult.map(a => `${a.currency as string} (${(a.balance as number)?.toFixed(4)})`).join(', ')}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Account Mapping */}
      <Card>
        <CardHeader><CardTitle>🏦 Account Mapping</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Investment account (buys, sells, transfers)</label>
              <Select value={accountId} onChange={e => setAccountId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">— select account —</option>
                <AccountOptions accounts={(allAccounts.data || []) as Record<string, unknown>[]} />
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Cash account <span className="text-slate-400">(optional — fiat deposits/withdrawals)</span></label>
              <Select value={cashAccountId} onChange={e => setCashAccountId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">— none (use investment account) —</option>
                <AccountOptions accounts={(allAccounts.data || []) as Record<string, unknown>[]} />
              </Select>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Date + Options */}
      <Card>
        <CardHeader><CardTitle>📅 Date Filter & Options</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">From</label>
              <DateInput type="date" className="w-full border rounded px-3 py-1.5 text-sm" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">To</label>
              <DateInput type="date" className="w-full border rounded px-3 py-1.5 text-sm" value={dateTo} onChange={e => setDateTo(e.target.value)} />
            </div>
          </div>
          <LastRunNote last={lastRun.last} to={dateTo} />
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input type="checkbox" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} className="rounded" />
            Replace mode — delete all existing Crypto.com records before importing
          </label>
          <Button onClick={() => { setPreview(null); setImportResult(null); fetchMut.mutate() }}
            disabled={!apiKey || !apiSecret || !accountId || fetchMut.isPending}>
            {fetchMut.isPending ? <><Spinner size={14} /> Fetching…</> : <>📡 Fetch & Preview</>}
          </Button>
          {fetchMut.isError && <ErrorBox msg={apiErrorMsg(fetchMut.error)} />}
        </CardBody>
      </Card>

      {/* Preview */}
      {preview && (() => {
        const invImportCount = preview.inv_records.filter(r => selectedInv.has(r.desc as string)).length
        const txImportCount  = preview.tx_records.filter(r  => selectedTx.has(r.desc as string)).length
        return (
          <Card>
            <CardHeader>
              <CardTitle>Preview — {preview.raw_count} raw · {preview.inv_records.length} inv · {preview.tx_records.length} tx · <span className="text-green-600">{invImportCount + txImportCount} to import</span></CardTitle>
            </CardHeader>
            <CardBody className="space-y-4">
              {preview.inv_records.length > 0 && (
                <>
                  <p className="text-xs font-medium text-slate-600">Investment records</p>
                  <PreviewTable records={preview.inv_records} selected={selectedInv} setSelected={setSelectedInv}
                    cols={[{ key: 'date', label: 'Date' }, { key: 'action', label: 'Action' }, { key: 'symbol', label: 'Symbol' }, { key: 'quantity', label: 'Qty', right: true }, { key: 'total_eur', label: 'Amount', right: true }]} />
                </>
              )}
              {preview.tx_records.length > 0 && (
                <>
                  <p className="text-xs font-medium text-slate-600">Cash transactions</p>
                  <PreviewTable records={preview.tx_records} selected={selectedTx} setSelected={setSelectedTx}
                    cols={[{ key: 'date', label: 'Date' }, { key: 'description', label: 'Description' }, { key: 'amount', label: 'Amount', right: true }, { key: 'currency', label: 'Ccy' }]} />
                </>
              )}
              {Object.keys(preview.sec_matches).length > 0 && (
                <SecurityMappingPanel
                  secMatches={preview.sec_matches as Record<string, { sec_id: number | null; match_type: string }>}
                  overrides={secMappingOverrides}
                  onChange={(key, val) => setSecMappingOverrides(prev => ({ ...prev, [key]: val }))}
                />
              )}
              <Button onClick={runImport} disabled={importMut.isPending || (invImportCount + txImportCount === 0)}>
                {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>✅ Confirm Import ({invImportCount + txImportCount} records)</>}
              </Button>
              {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
            </CardBody>
          </Card>
        )
      })()}

      {importResult && (
        <SuccessBox msg={`Import complete. Investments: ${importResult.investments ?? 0} imported. Transactions: ${importResult.transactions ?? 0} imported. Skipped: ${importResult.investments_skip ?? 0}.`} />
      )}
    </div>
  )
}

// ── Brokerage → Capital.com ───────────────────────────────────────────────────

function CapitalComTab() {
  const { data: allAccounts = [] } = useQuery({ queryKey: ['allAccounts'], queryFn: getAllAccounts })
  const [tradesFile, setTradesFile] = useState<File | null>(null)
  const [fundsFile, setFundsFile] = useState<File | null>(null)
  const [accountId, setAccountId] = useState<number | null>(null)
  const [includeSwaps, setIncludeSwaps] = useState(true)
  const [includeDividends, setIncludeDividends] = useState(true)
  const [replaceMode, setReplaceMode] = useState(false)
  const saveSettings = useImporterSettings('capitalcom', s => { if (s.account_id) setAccountId(s.account_id as number) })

  const [parseResult, setParseResult] = useState<Record<string, unknown> | null>(null)
  const [secMappingOverrides, setSecMappingOverrides] = useState<Record<string, number>>({})
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)
  const [selectedInv, setSelectedInv] = useState<Set<string>>(new Set())
  const [selectedTx, setSelectedTx] = useState<Set<string>>(new Set())

  const parseMut = useMutation({
    mutationFn: () => capitalcomParse(tradesFile!, fundsFile!, accountId!, includeSwaps, includeDividends),
    onSuccess: (d) => {
      setParseResult(d); setImportResult(null); setSecMappingOverrides({}); saveSettings({ account_id: accountId })
      setSelectedInv(defaultSelection((d.inv_records as Record<string, unknown>[]) ?? []))
      setSelectedTx(defaultSelection((d.tx_records as Record<string, unknown>[]) ?? [], 'description'))
    },
  })
  const importMut = useMutation({
    mutationFn: async () => {
      const toSave = Object.fromEntries(Object.entries(secMappingOverrides).filter(([, v]) => v > 0))
      if (Object.keys(toSave).length > 0) {
        await saveSecurityMappings('Capital.com', toSave)
      }
      return capitalcomImport(tradesFile!, fundsFile!, accountId!, includeSwaps, includeDividends, replaceMode, Array.from(selectedInv), Array.from(selectedTx))
    },
    onSuccess: (d) => { setImportResult(d); setParseResult(null) },
  })
  const runImport = useOnce(importMut)

  const inv = (parseResult?.inv_records as Record<string, unknown>[]) ?? []
  const tx = (parseResult?.tx_records as Record<string, unknown>[]) ?? []
  const newInv = inv.filter(r => r.status === 'new').length
  const newTx = tx.filter(r => r.status === 'new').length
  const importableInv = inv.filter(r => r.status !== 'exists').length
  const importableTx = tx.filter(r => r.status !== 'exists').length
  const selInvCount = inv.filter(r => selectedInv.has(r.desc as string)).length
  const selTxCount = tx.filter(r => selectedTx.has(r.description as string)).length
  const secMatches = (parseResult?.sec_matches ?? {}) as Record<string, { sec_id: number | null; match_type: string }>

  return (
    <div className="space-y-4">
      <InfoBox>
        Import leveraged trades from <strong>Capital.com</strong> using two CSV exports.<br />
        In Capital.com: <strong>History → Trades → Download report (CSV)</strong> and <strong>History → Funds → Download report (CSV)</strong>
      </InfoBox>
      <Card>
        <CardBody className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Target Account</label>
            <Select value={accountId ?? ''} onChange={e => setAccountId(Number(e.target.value))}>
              <option value="">— select account —</option>
              <AccountOptions accounts={allAccounts as Record<string, unknown>[]} />
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <p className="text-xs font-medium text-slate-600 mb-1">Trades CSV</p>
              {tradesFile ? (
                <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
                  <CheckCircle size={16} className="text-green-500" />
                  <span className="text-sm font-medium truncate">{tradesFile.name}</span>
                  <button className="ml-auto text-xs text-red-500" onClick={() => { setTradesFile(null); setParseResult(null) }}>Remove</button>
                </div>
              ) : (
                <FileDropZone accept=".csv" onChange={setTradesFile} label="Upload Trades CSV" />
              )}
            </div>
            <div>
              <p className="text-xs font-medium text-slate-600 mb-1">Funds CSV</p>
              {fundsFile ? (
                <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
                  <CheckCircle size={16} className="text-green-500" />
                  <span className="text-sm font-medium truncate">{fundsFile.name}</span>
                  <button className="ml-auto text-xs text-red-500" onClick={() => { setFundsFile(null); setParseResult(null) }}>Remove</button>
                </div>
              ) : (
                <FileDropZone accept=".csv" onChange={setFundsFile} label="Upload Funds CSV" />
              )}
            </div>
          </div>
          <div className="flex gap-4">
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={includeSwaps} onChange={e => setIncludeSwaps(e.target.checked)} />
              Include swap/financing costs
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={includeDividends} onChange={e => setIncludeDividends(e.target.checked)} />
              Include dividends
            </label>
          </div>
          <div className="flex items-center gap-2">
            <input type="checkbox" id="cap_replace" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} />
            <label htmlFor="cap_replace" className="text-sm text-slate-700">Replace mode (delete existing Capital.com records for this account)</label>
          </div>
          <Button onClick={() => parseMut.mutate()} disabled={!tradesFile || !fundsFile || !accountId || parseMut.isPending}>
            {parseMut.isPending ? <><Spinner size={14} /> Parsing…</> : <>🔍 Parse & Preview</>}
          </Button>
          {parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}
        </CardBody>
      </Card>

      {parseResult && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: '🆕 New investments', value: newInv },
              { label: '🔄 Skip investments', value: inv.length - newInv },
              { label: '🆕 New transactions', value: newTx },
              { label: '🔄 Skip transactions', value: tx.length - newTx },
            ].map(s => (
              <div key={s.label} className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">{s.label}</p>
                <p className="text-2xl font-bold">{s.value}</p>
              </div>
            ))}
          </div>

          <Card>
            <CardHeader><CardTitle>Preview — Investments ({inv.length})</CardTitle></CardHeader>
            <CardBody>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead><tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-1 px-2 text-left"><SelectAllCheckbox records={inv} selected={selectedInv} setSelected={setSelectedInv} /></th>
                    <th className="py-1 px-2 text-left">Status</th>
                    <th className="py-1 px-2 text-left">Date</th>
                    <th className="py-1 px-2 text-left">Action</th>
                    <th className="py-1 px-2 text-left">Symbol</th>
                    <th className="py-1 px-2 text-right">Qty</th>
                    <th className="py-1 px-2 text-right">Price</th>
                    <th className="py-1 px-2 text-right">Total (€)</th>
                  </tr></thead>
                  <tbody>
                    {inv.slice(0, 100).map((r, i) => (
                      <tr key={i} className="border-b border-slate-100">
                        <td className="py-1 px-2">
                          <ImportCheckboxCell status={r.status as string} checked={selectedInv.has(r.desc as string)}
                            onToggle={v => setSelectedInv(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                        </td>
                        <td className="py-1 px-2"><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></td>
                        <td className="py-1 px-2">{r.date as string}</td>
                        <td className="py-1 px-2">{r.action as string}</td>
                        <td className="py-1 px-2 font-mono">{r.symbol as string}</td>
                        <td className="py-1 px-2 text-right">{fmtNum(Number(r.quantity ?? 0), 4)}</td>
                        <td className="py-1 px-2 text-right">{fmtNum(Number(r.price ?? 0), 4)}</td>
                        <td className="py-1 px-2 text-right">{fmtNum(Number(r.total_eur ?? 0), 2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {inv.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {inv.length} records</p>}
              </div>
            </CardBody>
          </Card>

          {tx.length > 0 && (
            <Card>
              <CardHeader><CardTitle>Preview — Cash Transactions ({tx.length})</CardTitle></CardHeader>
              <CardBody>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead><tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1 px-2 text-left"><SelectAllCheckbox records={tx} selected={selectedTx} setSelected={setSelectedTx} keyField="description" /></th>
                      <th className="py-1 px-2 text-left">Status</th>
                      <th className="py-1 px-2 text-left">Date</th>
                      <th className="py-1 px-2 text-left">Description</th>
                      <th className="py-1 px-2 text-right">Amount (€)</th>
                    </tr></thead>
                    <tbody>
                      {tx.slice(0, 100).map((r, i) => (
                        <tr key={i} className="border-b border-slate-100">
                          <td className="py-1 px-2">
                            <ImportCheckboxCell status={r.status as string} checked={selectedTx.has(r.description as string)}
                              onToggle={v => setSelectedTx(prev => { const n = new Set(prev); if (v) n.add(r.description as string); else n.delete(r.description as string); return n })} />
                          </td>
                          <td className="py-1 px-2"><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></td>
                          <td className="py-1 px-2">{r.date as string}</td>
                          <td className="py-1 px-2">{r.description as string}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.amount ?? 0), 2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {tx.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {tx.length} records</p>}
                </div>
              </CardBody>
            </Card>
          )}

          {Object.keys(secMatches).length > 0 && (
            <SecurityMappingPanel
              secMatches={secMatches}
              overrides={secMappingOverrides}
              onChange={(key, val) => setSecMappingOverrides(prev => ({ ...prev, [key]: val }))}
            />
          )}

          {importableInv + importableTx > 0 ? (
            <Button onClick={runImport} disabled={importMut.isPending || selInvCount + selTxCount === 0}>
              {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>✅ Confirm Import ({selInvCount + selTxCount} records)</>}
            </Button>
          ) : (
            <InfoBox>Nothing new to import. All records already exist in the database.</InfoBox>
          )}
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
        </div>
      )}
      {importResult && <SuccessBox msg={`Import complete! Investments: ${(importResult as Record<string, unknown>).investments ?? 0} imported, ${(importResult as Record<string, unknown>).investments_skip ?? 0} skipped. Transactions: ${(importResult as Record<string, unknown>).transactions ?? 0} imported.`} />}
    </div>
  )
}

// ── Brokerage → FXPro ─────────────────────────────────────────────────────────

function FxProTab() {
  const { data: allAccounts = [] } = useQuery({ queryKey: ['allAccounts'], queryFn: getAllAccounts })
  const [file, setFile] = useState<File | null>(null)
  const [accountId, setAccountId] = useState<number | null>(null)
  const [replaceMode, setReplaceMode] = useState(false)
  const saveSettings = useImporterSettings('fxpro', s => { if (s.account_id) setAccountId(s.account_id as number) })

  const [parseResult, setParseResult] = useState<Record<string, unknown> | null>(null)
  const [secMappingOverrides, setSecMappingOverrides] = useState<Record<string, number>>({})
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null)
  const [selectedInv, setSelectedInv] = useState<Set<string>>(new Set())
  const [selectedTx, setSelectedTx] = useState<Set<string>>(new Set())

  const parseMut = useMutation({
    mutationFn: () => fxproParse(file!, accountId!),
    onSuccess: (d) => {
      setParseResult(d); setImportResult(null); setSecMappingOverrides({}); saveSettings({ account_id: accountId })
      setSelectedInv(defaultSelection((d.inv_records as Record<string, unknown>[]) ?? []))
      setSelectedTx(defaultSelection((d.tx_records as Record<string, unknown>[]) ?? [], 'description'))
    },
  })
  const importMut = useMutation({
    mutationFn: async () => {
      const toSave = Object.fromEntries(Object.entries(secMappingOverrides).filter(([, v]) => v > 0))
      if (Object.keys(toSave).length > 0) {
        await saveSecurityMappings('FxPro', toSave)
      }
      return fxproImport(file!, accountId!, replaceMode, Array.from(selectedInv), Array.from(selectedTx))
    },
    onSuccess: (d) => { setImportResult(d); setParseResult(null) },
  })
  const runImport = useOnce(importMut)

  const inv = (parseResult?.inv_records as Record<string, unknown>[]) ?? []
  const tx = (parseResult?.tx_records as Record<string, unknown>[]) ?? []
  const newInv = inv.filter(r => r.status === 'new').length
  const newTx = tx.filter(r => r.status === 'new').length
  const importableInv = inv.filter(r => r.status !== 'exists').length
  const importableTx = tx.filter(r => r.status !== 'exists').length
  const selInvCount = inv.filter(r => selectedInv.has(r.desc as string)).length
  const selTxCount = tx.filter(r => selectedTx.has(r.description as string)).length
  const secMatches = (parseResult?.sec_matches ?? {}) as Record<string, { sec_id: number | null; match_type: string }>
  const parseErrors = (parseResult?.errors as string[]) ?? []

  return (
    <div className="space-y-4">
      <InfoBox>Import trading history from an <strong>FxPro</strong> MT4 or MT5 PDF statement.</InfoBox>
      <Card>
        <CardBody className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Target Account</label>
            <Select value={accountId ?? ''} onChange={e => setAccountId(Number(e.target.value))}>
              <option value="">— select account —</option>
              <AccountOptions accounts={allAccounts as Record<string, unknown>[]} />
            </Select>
          </div>
          {file ? (
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
              <CheckCircle size={16} className="text-green-500" />
              <span className="text-sm font-medium">{file.name}</span>
              <button className="ml-auto text-xs text-red-500" onClick={() => { setFile(null); setParseResult(null) }}>Remove</button>
            </div>
          ) : (
            <FileDropZone accept=".pdf" onChange={setFile} label="Upload FxPro PDF statement" />
          )}
          <div className="flex items-center gap-2">
            <input type="checkbox" id="fxp_replace" checked={replaceMode} onChange={e => setReplaceMode(e.target.checked)} />
            <label htmlFor="fxp_replace" className="text-sm text-slate-700">Replace mode (delete existing FxPro records for this account)</label>
          </div>
          <Button onClick={() => parseMut.mutate()} disabled={!file || !accountId || parseMut.isPending}>
            {parseMut.isPending ? <><Spinner size={14} /> Parsing…</> : <>🔍 Parse & Preview</>}
          </Button>
          {parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}
        </CardBody>
      </Card>

      {parseResult && (
        <div className="space-y-4">
          {parseErrors.length > 0 && <ErrorBox msg={parseErrors.join('; ')} />}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: '🆕 New investments', value: newInv },
              { label: '🔄 Skip investments', value: inv.length - newInv },
              { label: '🆕 New transactions', value: newTx },
              { label: '🔄 Skip transactions', value: tx.length - newTx },
            ].map(s => (
              <div key={s.label} className="bg-slate-50 rounded-lg p-3">
                <p className="text-xs text-slate-500">{s.label}</p>
                <p className="text-2xl font-bold">{s.value}</p>
              </div>
            ))}
          </div>

          <Card>
            <CardHeader><CardTitle>Preview — Investments ({inv.length})</CardTitle></CardHeader>
            <CardBody>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead><tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-1 px-2 text-left"><SelectAllCheckbox records={inv} selected={selectedInv} setSelected={setSelectedInv} /></th>
                    <th className="py-1 px-2 text-left">Status</th>
                    <th className="py-1 px-2 text-left">Date</th>
                    <th className="py-1 px-2 text-left">Action</th>
                    <th className="py-1 px-2 text-left">Symbol</th>
                    <th className="py-1 px-2 text-right">Qty</th>
                    <th className="py-1 px-2 text-right">Price</th>
                    <th className="py-1 px-2 text-right">Total (€)</th>
                  </tr></thead>
                  <tbody>
                    {inv.slice(0, 100).map((r, i) => (
                      <tr key={i} className="border-b border-slate-100">
                        <td className="py-1 px-2">
                          <ImportCheckboxCell status={r.status as string} checked={selectedInv.has(r.desc as string)}
                            onToggle={v => setSelectedInv(prev => { const n = new Set(prev); if (v) n.add(r.desc as string); else n.delete(r.desc as string); return n })} />
                        </td>
                        <td className="py-1 px-2"><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></td>
                        <td className="py-1 px-2">{r.date as string}</td>
                        <td className="py-1 px-2">{r.action as string}</td>
                        <td className="py-1 px-2 font-mono">{r.symbol as string}</td>
                        <td className="py-1 px-2 text-right">{fmtNum(Number(r.quantity ?? 0), 4)}</td>
                        <td className="py-1 px-2 text-right">{fmtNum(Number(r.price ?? 0), 4)}</td>
                        <td className="py-1 px-2 text-right">{fmtNum(Number(r.total_eur ?? 0), 2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {inv.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {inv.length} records</p>}
              </div>
            </CardBody>
          </Card>

          {tx.length > 0 && (
            <Card>
              <CardHeader><CardTitle>Preview — Cash Transactions ({tx.length})</CardTitle></CardHeader>
              <CardBody>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead><tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1 px-2 text-left"><SelectAllCheckbox records={tx} selected={selectedTx} setSelected={setSelectedTx} keyField="description" /></th>
                      <th className="py-1 px-2 text-left">Status</th>
                      <th className="py-1 px-2 text-left">Date</th>
                      <th className="py-1 px-2 text-left">Description</th>
                      <th className="py-1 px-2 text-right">Amount (€)</th>
                    </tr></thead>
                    <tbody>
                      {tx.slice(0, 100).map((r, i) => (
                        <tr key={i} className="border-b border-slate-100">
                          <td className="py-1 px-2">
                            <ImportCheckboxCell status={r.status as string} checked={selectedTx.has(r.description as string)}
                              onToggle={v => setSelectedTx(prev => { const n = new Set(prev); if (v) n.add(r.description as string); else n.delete(r.description as string); return n })} />
                          </td>
                          <td className="py-1 px-2"><StatusBadge status={r.status as string} reconciled={r.reconciled as boolean | null | undefined} /></td>
                          <td className="py-1 px-2">{r.date as string}</td>
                          <td className="py-1 px-2">{r.description as string}</td>
                          <td className="py-1 px-2 text-right">{fmtNum(Number(r.amount ?? 0), 2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {tx.length > 100 && <p className="text-xs text-slate-400 py-2 text-center">Showing 100 of {tx.length} records</p>}
                </div>
              </CardBody>
            </Card>
          )}

          {Object.keys(secMatches).length > 0 && (
            <SecurityMappingPanel
              secMatches={secMatches}
              overrides={secMappingOverrides}
              onChange={(key, val) => setSecMappingOverrides(prev => ({ ...prev, [key]: val }))}
            />
          )}

          {importableInv + importableTx > 0 ? (
            <Button onClick={runImport} disabled={importMut.isPending || selInvCount + selTxCount === 0}>
              {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>✅ Confirm Import ({selInvCount + selTxCount} records)</>}
            </Button>
          ) : (
            <InfoBox>Nothing new to import. All records already exist in the database.</InfoBox>
          )}
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
        </div>
      )}
      {importResult && <SuccessBox msg={`Import complete! Investments: ${(importResult as Record<string, unknown>).investments ?? 0} imported, ${(importResult as Record<string, unknown>).investments_skip ?? 0} skipped. Transactions: ${(importResult as Record<string, unknown>).transactions ?? 0} imported.`} />}
    </div>
  )
}

// ── QIF Importer ──────────────────────────────────────────────────────────────
// A bulk migration tool (import historical data from Quicken/other finance apps
// into a fresh install), not an incremental connector like the tabs above — so
// instead of a per-row preview/selection step, it confirms file-level options
// up front: which tables to optionally clear first (all unchecked/safe by
// default — nothing is cleared unless explicitly opted into), which accounts
// to preserve when clearing, and which data types to import.
//
// "Clear this table" isn't as scoped as the checkbox implies: Postgres's
// TRUNCATE ... CASCADE (which is what a clear with no account-exclusions
// applies) also truncates every other table with a foreign key pointing at
// it, recursively — e.g. clearing just Categories cascades all the way through
// Payees and Transactions to Splits and Investments. The impact preview below
// queries the actual foreign-key graph (via qif-clear-impact) rather than
// guessing, and the 5 checkboxes auto-check (and lock) themselves whenever
// another selection's cascade would wipe them anyway, so the checked state
// never understates what will really happen.

const QIF_TABLE_LABELS: Record<string, string> = {
  categories: 'Categories', transactions: 'Bank Transactions', splits: 'Bank Transaction Splits',
  investments: 'Investment Transactions', holdings: 'Holdings',
  payees: 'Payees', recurring_templates: 'Recurring Templates', recurring_template_splits: 'Recurring Template Splits',
  budgets: 'Budgets', annual_budgets: 'Annual Budgets', payee_rules: 'Payee Rules',
  import_statement_history: 'Import Statement History', transfer_issues: 'Transfer Issues',
}
const qifTableLabel = (t: string) => QIF_TABLE_LABELS[t] ?? t

// Duplicated from StaticData.tsx's ACCOUNT_TYPES (this file already duplicates
// rather than imports account-type lists/filters elsewhere) for the QIF
// wizard's "create new account" type dropdown.
const QIF_ACCOUNT_TYPES = ['Cash', 'Checking', 'Savings', 'Credit Card', 'Brokerage', 'Pension', 'Other Investment', 'Margin', 'Loan', 'Real Estate', 'Vehicle', 'Asset', 'Liability', 'Other']

const QIF_GROUP_LABELS: Record<string, string> = {
  cash: 'Cash / Bank', credit: 'Credit', investment: 'Investment',
  asset_liability: 'Asset / Liability', other: 'Other',
}
const QIF_GROUP_ORDER = ['cash', 'credit', 'investment', 'asset_liability', 'other']

/** Step 2's per-account resolution table — one row per account found in the QIF
 * file, grouped by suggested_group, each with a Skip/Map/Create choice. */
function AccountMappingTable({ accounts, accountMap, onChange, allAccounts }: {
  accounts: Record<string, unknown>[]
  accountMap: Record<string, QifAccountAction>
  onChange: (qifName: string, action: QifAccountAction) => void
  allAccounts: { id: number; name: string; type?: string }[]
}) {
  const byGroup: Record<string, Record<string, unknown>[]> = {}
  for (const a of accounts) {
    const g = (a.suggested_group as string) ?? 'other'
    ;(byGroup[g] ??= []).push(a)
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500">
        QIF can't distinguish Checking from Savings (both are just "Bank") — pick the actual type when creating a new account below.
      </p>
      {QIF_GROUP_ORDER.filter(g => byGroup[g]?.length).map(g => (
        <div key={g}>
          <p className="text-xs font-semibold text-slate-600 mb-1">{QIF_GROUP_LABELS[g]}</p>
          <div className="border border-slate-200 rounded divide-y divide-slate-100">
            {byGroup[g].map(a => {
              const qifName = a.qif_name as string
              const act: QifAccountAction = accountMap[qifName] ?? { action: 'create', new_name: qifName, new_type: a.suggested_oikos_type as string }
              const totalTx = (a.bank_tx_count as number) + (a.inv_tx_count as number)
              return (
                <div key={qifName} className="p-2 flex flex-wrap items-center gap-3 text-sm">
                  <div className="min-w-[160px]">
                    <div className="font-medium">{qifName}</div>
                    <div className="text-xs text-slate-400">
                      {a.qif_type as string} · {totalTx} tx
                      {a.min_date ? ` · ${a.min_date as string} → ${a.max_date as string}` : ''}
                    </div>
                  </div>
                  <select
                    value={act.action}
                    onChange={e => {
                      const action = e.target.value as QifAccountAction['action']
                      if (action === 'map') onChange(qifName, { action, oikos_account_id: (a.existing_match_id as number) ?? null })
                      else if (action === 'create') onChange(qifName, { action, new_name: qifName, new_type: a.suggested_oikos_type as string })
                      else onChange(qifName, { action })
                    }}
                    className="text-xs border border-slate-300 rounded px-2 py-1"
                  >
                    <option value="skip">Skip</option>
                    <option value="map">Map to existing</option>
                    <option value="create">Create new</option>
                  </select>
                  {act.action === 'map' && (
                    <select
                      value={act.oikos_account_id ?? ''}
                      onChange={e => onChange(qifName, { ...act, oikos_account_id: e.target.value ? Number(e.target.value) : null })}
                      className="text-xs border border-slate-300 rounded px-2 py-1 flex-1 min-w-[160px]"
                    >
                      <option value="">— select account —</option>
                      <AccountOptions accounts={allAccounts as Record<string, unknown>[]} />
                    </select>
                  )}
                  {act.action === 'create' && (
                    <>
                      <input
                        type="text" value={act.new_name ?? ''}
                        onChange={e => onChange(qifName, { ...act, new_name: e.target.value })}
                        className="text-xs border border-slate-300 rounded px-2 py-1 flex-1 min-w-[140px]"
                      />
                      <select
                        value={act.new_type ?? ''}
                        onChange={e => onChange(qifName, { ...act, new_type: e.target.value })}
                        className="text-xs border border-slate-300 rounded px-2 py-1"
                      >
                        {QIF_ACCOUNT_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

function QIFTab() {
  const [step, setStep] = useState(1)
  const [file, setFile] = useState<File | null>(null)
  const [filePreview, setFilePreview] = useState('')
  const [showPreview, setShowPreview] = useState(false)
  const [result, setResult] = useState<Record<string, unknown> | null>(null)

  const { data: opts } = useQuery({ queryKey: ['qif-options'], queryFn: getQifOptions })
  const allAccounts = (opts?.all_accounts ?? []) as { id: number; name: string; type?: string }[]
  const invAccounts = (opts?.investment_accounts ?? []) as { id: number; name: string }[]

  const [clearCategories, setClearCategories] = useState(false)
  const [clearBankTx, setClearBankTx] = useState(false)
  const [clearBankSplits, setClearBankSplits] = useState(false)
  const [clearInvTx, setClearInvTx] = useState(false)
  const [clearHoldings, setClearHoldings] = useState(false)

  const [exclBank, setExclBank] = useState<number[]>([])
  const [exclInv, setExclInv] = useState<number[]>([])
  const [saveExclusions, setSaveExclusions] = useState(false)

  // Seed exclusion pickers from previously saved settings, once loaded.
  if (useOnChange(opts) && opts) {
    setExclBank((opts.saved_exclude_bank_ids ?? []) as number[])
    setExclInv((opts.saved_exclude_inv_ids ?? []) as number[])
  }

  const [importCategories, setImportCategories] = useState(true)
  const [importSecurities, setImportSecurities] = useState(true)
  const [importAccounts, setImportAccounts] = useState(true)
  const [importPrices, setImportPrices] = useState(true)
  const [forceBalances, setForceBalances] = useState(true)
  const [forceHoldings, setForceHoldings] = useState(true)

  // Step 1 → 2: Parse-step output feeding the Map/Define step.
  const [parseResult, setParseResult] = useState<Record<string, unknown> | null>(null)
  const [accountMap, setAccountMap] = useState<Record<string, QifAccountAction>>({})
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  const handleFile = async (f: File) => {
    setFile(f)
    setParseResult(null)
    setResult(null)
    try {
      const text = await f.text()
      setFilePreview(text.split('\n').slice(0, 50).join('\n'))
    } catch { setFilePreview('') }
  }

  const parseMut = useMutation({
    mutationFn: () => qifParse(file!),
    onSuccess: (data) => {
      setParseResult(data)
      const accounts = (data.accounts ?? []) as Record<string, unknown>[]
      setAccountMap(Object.fromEntries(accounts.map(a => [
        a.qif_name as string,
        a.existing_match_id != null
          ? { action: 'map' as const, oikos_account_id: a.existing_match_id as number }
          : { action: 'create' as const, new_name: a.qif_name as string, new_type: a.suggested_oikos_type as string },
      ])))
      const range = (data.date_range ?? {}) as Record<string, unknown>
      setDateFrom((range.min as string) ?? '')
      setDateTo((range.max as string) ?? '')
      setStep(2)
    },
  })

  const setAccountAction = (qifName: string, action: QifAccountAction) =>
    setAccountMap(prev => ({ ...prev, [qifName]: action }))

  const toggleId = (list: number[], setList: (v: number[]) => void, id: number) =>
    setList(list.includes(id) ? list.filter(x => x !== id) : [...list, id])

  // The 5 checkboxes as the user directly set them — this (not the auto-checked
  // effective state below) is what's actually sent to the impact/import calls,
  // since the backend recomputes the true cascade closure from these itself.
  const directTablesToClear = [
    clearCategories && 'Categories',
    clearBankTx && 'Transactions',
    clearBankSplits && 'Splits',
    clearInvTx && 'Investments',
    clearHoldings && 'Holdings',
  ].filter((t): t is string => Boolean(t))

  const { data: impact } = useQuery({
    queryKey: ['qif-clear-impact', directTablesToClear, exclBank, exclInv],
    queryFn: () => qifClearImpact(
      directTablesToClear,
      (clearBankTx || clearBankSplits) ? exclBank : null,
      clearInvTx ? exclInv : null,
    ),
    enabled: directTablesToClear.length > 0,
  })
  const truncatedTables = (impact?.truncated_tables ?? []) as { table: string; row_count: number | null; checked_directly: boolean }[]
  const scopedTables = (impact?.scoped_delete_tables ?? []) as { table: string; rows_to_delete: number; rows_preserved: number | null; rows_unlinked?: number; cascade?: boolean }[]
  // A table can be "forced" either via a full TRUNCATE CASCADE closure, or —
  // when account exclusions route Transactions into a scoped DELETE instead —
  // via that DELETE's own ON DELETE CASCADE (e.g. Splits, which really is
  // deleted, just scoped to the doomed transactions rather than wiped whole).
  const forced = new Set([
    ...truncatedTables.filter(t => !t.checked_directly).map(t => t.table),
    ...scopedTables.filter(t => t.cascade && t.rows_unlinked == null).map(t => t.table.toLowerCase()),
  ])
  const extraTables = truncatedTables.filter(t => !['categories', 'transactions', 'splits', 'investments', 'holdings'].includes(t.table))

  // Categories has no exclusion mechanism at all, and its cascade reaches
  // Transactions/Investments unconditionally — so once it's checked, any
  // account exclusions below are moot for the cascade-forced portion.
  const exclusionsMoot = clearCategories

  const parsedAccounts = (parseResult?.accounts ?? []) as Record<string, unknown>[]
  const step2Valid = parsedAccounts.every(a => {
    const act = accountMap[a.qif_name as string]
    if (!act) return false
    if (act.action === 'map') return !!act.oikos_account_id
    if (act.action === 'create') return !!(act.new_name && act.new_name.trim())
    return true
  })
  const mapCount = parsedAccounts.filter(a => accountMap[a.qif_name as string]?.action === 'map').length
  const createCount = parsedAccounts.filter(a => accountMap[a.qif_name as string]?.action === 'create').length
  const skipCount = parsedAccounts.filter(a => accountMap[a.qif_name as string]?.action === 'skip').length

  const importMut = useMutation({
    mutationFn: () => qifImport(
      file!,
      directTablesToClear,
      {
        import_categories: importCategories,
        import_securities: importSecurities,
        import_accounts: importAccounts,
        import_prices: importPrices,
        force_update_balances: forceBalances,
        force_update_holdings: forceHoldings,
      },
      (clearBankTx || clearBankSplits) ? exclBank : null,
      clearInvTx ? exclInv : null,
      saveExclusions,
      accountMap,
      dateFrom || null,
      dateTo || null,
    ),
    onSuccess: setResult,
  })
  const runImport = useOnce(importMut)

  const clearCheckbox = (label: string, checked: boolean, direct: boolean, onChange: (v: boolean) => void) => (
    <label className={`flex items-center gap-2 ${!direct && checked ? 'text-slate-400' : ''}`}>
      <input type="checkbox" checked={checked} disabled={!direct && checked} onChange={e => onChange(e.target.checked)} />
      {label}{!direct && checked && <span className="text-xs italic">(forced by cascade)</span>}
    </label>
  )

  const startOver = () => {
    setStep(1); setFile(null); setFilePreview(''); setParseResult(null); setAccountMap({}); setResult(null)
  }

  const totals = (parseResult?.totals ?? {}) as Record<string, unknown>

  return (
    <div className="space-y-4">
      <InfoBox>
        Import transactions from a <strong>QIF</strong> (Quicken Interchange Format) file.<br />
        Most personal finance apps (Quicken, MS Money, Banktivity) support QIF export.
      </InfoBox>
      <div className="bg-amber-50 text-amber-800 rounded-lg p-3 text-sm flex gap-2">
        <XCircle size={16} className="shrink-0 mt-0.5" />
        This is a bulk import tool that can add or delete a large amount of data at once. Back up your
        database first, especially if you plan to clear any tables below.
      </div>

      <div className="flex items-center gap-2 text-sm">
        {([[1, 'Parse'], [2, 'Map / Define'], [3, 'Import']] as [number, string][]).map(([n, label]) => (
          <div key={n} className={`px-3 py-1 rounded-full font-medium ${
            step === n ? 'bg-blue-600 text-white' : step > n ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-400'
          }`}>
            {n}. {label}
          </div>
        ))}
      </div>

      {/* Step 1 — Upload & Parse */}
      {step === 1 && (
        <Card>
          <CardBody className="space-y-4">
            {file ? (
              <div className="flex items-center gap-3 p-3 bg-slate-50 rounded border border-slate-200">
                <CheckCircle size={16} className="text-green-500" />
                <span className="text-sm font-medium">{file.name}</span>
                <button className="ml-auto text-xs text-red-500" onClick={() => { setFile(null); setFilePreview(''); setResult(null) }}>Remove</button>
              </div>
            ) : (
              <FileDropZone accept=".qif" onChange={handleFile} label="Upload QIF file" />
            )}

            {file && filePreview && (
              <div>
                <button className="text-xs text-blue-600 hover:underline" onClick={() => setShowPreview(s => !s)}>
                  {showPreview ? 'Hide' : 'Show'} file preview (first 50 lines)
                </button>
                {showPreview && (
                  <pre className="mt-2 bg-slate-900 text-slate-100 text-xs p-3 rounded max-h-64 overflow-auto whitespace-pre-wrap">{filePreview}</pre>
                )}
              </div>
            )}

            <Button onClick={() => parseMut.mutate()} disabled={!file || parseMut.isPending}>
              {parseMut.isPending ? <><Spinner size={14} /> Parsing…</> : <>Parse File →</>}
            </Button>
            {parseMut.isError && <ErrorBox msg={apiErrorMsg(parseMut.error)} />}
          </CardBody>
        </Card>
      )}

      {/* Step 2 — Map & Define */}
      {step === 2 && parseResult && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Map Accounts ({parsedAccounts.length})</CardTitle>
            </CardHeader>
            <CardBody>
              <AccountMappingTable
                accounts={parsedAccounts}
                accountMap={accountMap}
                onChange={setAccountAction}
                allAccounts={allAccounts}
              />
            </CardBody>
          </Card>

          <Card>
            <CardHeader><CardTitle>Date Range</CardTitle></CardHeader>
            <CardBody>
              <p className="text-xs text-slate-500 mb-3">
                Only transactions within this range are imported. Defaults to the full range found in the file
                ({(totals.bank_tx as number) ?? 0} bank tx, {(totals.inv_tx as number) ?? 0} investment tx).
              </p>
              <div className="flex gap-4 items-end">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">From</label>
                  <DateInput type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">To</label>
                  <DateInput type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5 text-sm" />
                </div>
              </div>
            </CardBody>
          </Card>

          <Card>
            <CardBody className="space-y-4">
              <div>
                <p className="text-sm font-semibold text-slate-700 mb-1">🗑️ Tables to Clear Before Import</p>
                <p className="text-xs text-red-600 mb-3">
                  Clearing a table permanently deletes its existing data — and, in Postgres, cascades to every
                  other table that references it (see the impact list below). Leave everything unchecked to
                  append instead.
                </p>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  {clearCheckbox('Categories', clearCategories, true, setClearCategories)}
                  {clearCheckbox('Investment Transactions', clearInvTx || forced.has('investments'), clearInvTx, setClearInvTx)}
                  {clearCheckbox('Bank Transactions', clearBankTx || forced.has('transactions'), clearBankTx, setClearBankTx)}
                  {clearCheckbox('Holdings', clearHoldings, true, setClearHoldings)}
                  {clearCheckbox('Bank Transaction Splits', clearBankSplits || forced.has('splits'), clearBankSplits, setClearBankSplits)}
                </div>
              </div>

              {truncatedTables.length > 0 && (
                <div className="border-t border-slate-200 pt-4">
                  <p className="text-sm font-semibold text-red-700 mb-1">⚠️ Tables that will be completely wiped</p>
                  <p className="text-xs text-slate-500 mb-2">
                    Computed from the actual foreign-key relationships in the database, not just the checkboxes above.
                  </p>
                  <div className="border border-red-200 bg-red-50 rounded p-2 text-xs space-y-0.5 max-h-40 overflow-y-auto">
                    {truncatedTables.map(t => (
                      <div key={t.table} className="flex justify-between">
                        <span>{qifTableLabel(t.table)}{!t.checked_directly && <span className="text-slate-400 italic"> — cascade</span>}</span>
                        <span className="tabular-nums text-red-700 font-medium">{t.row_count ?? '—'} rows</span>
                      </div>
                    ))}
                  </div>
                  {extraTables.length > 0 && (
                    <p className="text-xs text-slate-500 mt-2">
                      {extraTables.map(t => qifTableLabel(t.table)).join(', ')} have no checkbox of their own — they're
                      swept in automatically because they reference one of the tables above.
                    </p>
                  )}
                </div>
              )}

              {scopedTables.length > 0 && (
                <div className="border-t border-slate-200 pt-4">
                  <p className="text-sm font-semibold text-amber-700 mb-1">Rows that will be deleted (excluded accounts preserved)</p>
                  <p className="text-xs text-slate-500 mb-2">
                    Includes rows cascaded from a scoped delete above, even for tables without their own checkbox checked.
                  </p>
                  <div className="border border-amber-200 bg-amber-50 rounded p-2 text-xs space-y-0.5">
                    {scopedTables.map((t, i) => (
                      <div key={`${t.table}-${i}`} className="flex justify-between">
                        <span>{qifTableLabel(t.table.toLowerCase())}{t.cascade && <span className="text-slate-400 italic"> — cascade</span>}</span>
                        <span className="tabular-nums text-amber-700 font-medium">
                          {t.rows_unlinked != null
                            ? `${t.rows_unlinked} unlinked (not deleted)`
                            : `${t.rows_to_delete} deleted${t.rows_preserved != null ? `, ${t.rows_preserved} preserved` : ''}`}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(clearBankTx || clearBankSplits || clearInvTx) && (
                <div className="border-t border-slate-200 pt-4">
                  <p className="text-sm font-semibold text-slate-700 mb-1">🔒 Preserve These Accounts When Clearing</p>
                  {exclusionsMoot ? (
                    <p className="text-xs text-red-600 mb-3">
                      Categories is checked, which wipes these tables via cascade regardless of any exclusions —
                      account selections below won't have any effect while Categories is checked.
                    </p>
                  ) : (
                    <p className="text-xs text-slate-500 mb-3">Data for selected accounts will not be deleted by the clear above.</p>
                  )}
                  <div className="grid grid-cols-2 gap-4">
                    {(clearBankTx || clearBankSplits) && (
                      <div>
                        <p className="text-xs font-medium text-slate-500 mb-1">Bank TX &amp; Splits</p>
                        <div className="border border-slate-200 rounded max-h-40 overflow-y-auto p-2 space-y-1">
                          {allAccounts.map(a => (
                            <label key={a.id} className="flex items-center gap-2 text-xs">
                              <input type="checkbox" checked={exclBank.includes(a.id)} onChange={() => toggleId(exclBank, setExclBank, a.id)} />
                              {a.name}
                            </label>
                          ))}
                        </div>
                      </div>
                    )}
                    {clearInvTx && (
                      <div>
                        <p className="text-xs font-medium text-slate-500 mb-1">Investment TX</p>
                        <div className="border border-slate-200 rounded max-h-40 overflow-y-auto p-2 space-y-1">
                          {invAccounts.map(a => (
                            <label key={a.id} className="flex items-center gap-2 text-xs">
                              <input type="checkbox" checked={exclInv.includes(a.id)} onChange={() => toggleId(exclInv, setExclInv, a.id)} />
                              {a.name}
                            </label>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                  <label className="flex items-center gap-2 text-xs text-slate-500 mt-2">
                    <input type="checkbox" checked={saveExclusions} onChange={e => setSaveExclusions(e.target.checked)} />
                    Remember these exclusions for next time
                  </label>
                </div>
              )}

              <div className="border-t border-slate-200 pt-4">
                <p className="text-sm font-semibold text-slate-700 mb-3">📥 Import Options</p>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <label className="flex items-center gap-2"><input type="checkbox" checked={importCategories} onChange={e => setImportCategories(e.target.checked)} /> Categories</label>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={importPrices} onChange={e => setImportPrices(e.target.checked)} /> Historical Prices</label>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={importSecurities} onChange={e => setImportSecurities(e.target.checked)} /> Securities</label>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={forceBalances} onChange={e => setForceBalances(e.target.checked)} /> Force update balances</label>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={importAccounts} onChange={e => setImportAccounts(e.target.checked)} /> Accounts &amp; Transactions</label>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={forceHoldings} onChange={e => setForceHoldings(e.target.checked)} /> Force update holdings</label>
                </div>
              </div>
            </CardBody>
          </Card>

          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setStep(1)}>← Back</Button>
            <Button onClick={() => setStep(3)} disabled={!step2Valid}>Next: Review &amp; Import →</Button>
          </div>
          {!step2Valid && (
            <p className="text-xs text-red-600">Every account needs a target: pick an existing account for "Map to existing", or a name for "Create new".</p>
          )}
        </>
      )}

      {/* Step 3 — Review & Import */}
      {step === 3 && (
        <>
          <Card>
            <CardHeader><CardTitle>Review</CardTitle></CardHeader>
            <CardBody className="space-y-2 text-sm">
              <p>{mapCount} account(s) mapped to existing accounts, {createCount} new account(s) will be created, {skipCount} account(s) skipped.</p>
              <p>Date range: {dateFrom || 'earliest'} → {dateTo || 'latest'}.</p>
              <p>Tables to clear: {directTablesToClear.length ? directTablesToClear.map(qifTableLabel).join(', ') : 'none (appending only)'}.</p>
            </CardBody>
          </Card>

          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setStep(2)} disabled={importMut.isPending || !!result}>← Back</Button>
            <Button onClick={runImport} disabled={importMut.isPending || !!result}>
              {importMut.isPending ? <><Spinner size={14} /> Importing…</> : <>Start QIF Import</>}
            </Button>
          </div>
          {importMut.isError && <ErrorBox msg={apiErrorMsg(importMut.error)} />}
          {result && (
            <>
              <SuccessBox msg={result.message as string ?? 'Import completed.'} />
              <Button variant="secondary" onClick={startOver}>Start New Import</Button>
            </>
          )}
        </>
      )}
    </div>
  )
}

// ── QIF Transfer Issues ───────────────────────────────────────────────────────

function TransferIssuesTab() {
  return (
    <div className="space-y-4">
      <InfoBox>
        Review and fix transfer transaction issues that arise when importing QIF files with inter-account transfers.
        Transfer records that couldn't be matched to both sides appear here for manual resolution.
      </InfoBox>
      <Card>
        <CardBody>
          <p className="text-sm text-slate-500 py-4 text-center">Transfer issue detection coming soon.</p>
        </CardBody>
      </Card>
    </div>
  )
}

// ── Main Importers Page ───────────────────────────────────────────────────────

const BANK_TABS = ['📥 Import & Reconcile', '🏦 Enable Banking', '💚 Revolut Personal', '🐣 Revolut Savings', '⚙️ Import Profiles', '🏷️ Payee Rules', '📋 Import History']
const BROKERAGE_TABS = ['📊 Interactive Brokers', '💚 Revolut Trading', '📈 Saxo Bank', '₿ Coinbase', '🔷 Crypto.com', '📉 Capital.com', '💱 FXPro', '🏛️ Alpha Finance']
const BROKER_LOGOS: Record<string, string> = Object.fromEntries(
  [logoIb, logoRevolut, logoSaxo, logoCoinbase, logoCryptocom, logoCapitalcom, logoFxpro].map((src, i) => [BROKERAGE_TABS[i], src]))
// The brokerage tab of each importer the background checks can read (data/import_checks.py)
const IMPORTER_TAB: Record<string, number> = { ib: 0, saxo: 2, coinbase: 3, cryptocom: 4 }
const QIF_TABS = ['📁 QIF Importer', '🔁 Transfer Issues']
const BANK_LOGOS: Record<string, string> = { [BANK_TABS[1]]: logoEnableBanking, [BANK_TABS[2]]: logoRevolut, [BANK_TABS[3]]: logoRevolut }

/** Which importer a register's Import button opens for an account: the importer whose saved settings use that account
 *  (Revolut, a broker, Coinbase, …), else Import & Reconcile for a cash account and the last brokerage tab for an investment one. */
type ImporterTarget = { section: 'bank' | 'brokerage'; tab: string; reconcile?: boolean }
async function findImporter(qc: ReturnType<typeof useQueryClient>, accountId: number, kind: 'cash' | 'investment'): Promise<ImporterTarget | null> {
  const load = (key: string, fn: () => Promise<Record<string, unknown>>) =>
    qc.fetchQuery({ queryKey: [key], queryFn: fn, staleTime: 60_000 }).catch(() => ({} as Record<string, unknown>))
  const imp = (key: string) =>
    qc.fetchQuery({ queryKey: ['importer-settings', key], queryFn: () => getImporterSettings(key), staleTime: Infinity }).catch(() => ({} as Record<string, unknown>))
  const uses = (s: Record<string, unknown>, ...fields: string[]) => fields.some(f => Number(s?.[f]) === accountId)
  const [revp, revs, ib, revt, capcom, fxpro, alphaFin, saxo, cb, cdc] = await Promise.all([
    imp('revp'), imp('revs'), imp('ib'), imp('revt'), imp('capitalcom'), imp('fxpro'), imp('alphafinance'),
    load('saxoSettings', saxoGetSettings), load('coinbaseSettings', coinbaseGetSettings), load('cryptocomSettings', cryptocomGetSettings),
  ])
  if (uses(revp, 'account_id')) return { section: 'bank', tab: BANK_TABS[2] }
  if (uses(revs, 'account_id')) return { section: 'bank', tab: BANK_TABS[3] }
  if (uses(ib, 'account_id', 'cash_account_id')) return { section: 'brokerage', tab: BROKERAGE_TABS[0] }
  if (uses(revt, 'account_id')) return { section: 'brokerage', tab: BROKERAGE_TABS[1] }
  if (Object.values((saxo?.account_map ?? {}) as Record<string, number>).some(v => Number(v) === accountId)) return { section: 'brokerage', tab: BROKERAGE_TABS[2] }
  if (uses(cb, 'account_id', 'cash_account_id')) return { section: 'brokerage', tab: BROKERAGE_TABS[3] }
  if (uses(cdc, 'account_id', 'cash_account_id')) return { section: 'brokerage', tab: BROKERAGE_TABS[4] }
  if (uses(capcom, 'account_id')) return { section: 'brokerage', tab: BROKERAGE_TABS[5] }
  if (uses(fxpro, 'account_id')) return { section: 'brokerage', tab: BROKERAGE_TABS[6] }
  if (Object.values(afAccounts(alphaFin)).some(v => Number(v) === accountId)) return { section: 'brokerage', tab: BROKERAGE_TABS[7] }
  return kind === 'cash' ? { section: 'bank', tab: BANK_TABS[0], reconcile: true } : null
}

export default function Importers() {
  const [section, setSection] = usePersist<'bank' | 'brokerage' | 'qif' | 'checks'>('importers_section', 'bank')
  const [savedBankTab, setBankTab] = usePersist('importers_bank_tab', BANK_TABS[0])
  const bankTab = BANK_TABS.includes(savedBankTab) ? savedBankTab : BANK_TABS[0]   // a renamed tab (Salt Edge) falls back
  const qc = useQueryClient()
  // The Imports alerts follow what is done here: after every change, and once more on leaving (Back to alerts, or any other page)
  useEffect(() => {
    let changed = false
    const refresh = (all: boolean) => { refreshImportAlerts(qc, all).catch(() => { /* the full refresh on leaving, or the next one, brings them */ }) }
    const onChange = () => { changed = true; refresh(false) }
    window.addEventListener('oikos-change', onChange)
    return () => { window.removeEventListener('oikos-change', onChange); refresh(changed) }
  }, [qc])
  const [searchParams, setSearchParams] = useSearchParams()
  // From an Imports alert (?importer=ib&account=…&from=…, or ?importer=ib-setup when it cannot be read)
  // The account Import & Reconcile opens on: set by an alert or Enable Banking's Import button (fromBank), or a register's Import button
  const [reconcileStart, setReconcileStart] = useState<{ id: number; fromBank: boolean } | null>(() => {
    const id = Number(searchParams.get('account'))
    return id && searchParams.get('importer') === 'eb' ? { id, fromBank: true } : null
  })
  const [startDate] = useState(() => searchParams.get('importer') ? searchParams.get('from') : null)
  const [opening, setOpening] = useState(() => !!searchParams.get('account') && !searchParams.get('importer'))
  // Opened from a register's Import button: a Back button returns to it (the register keeps its account and dates)
  // Kept in the history entry too, so the button is still there after going on to Change History and back
  const { state: navState } = useLocation()
  const [cameFrom] = useState<string | null>(() => searchParams.get('importer') ? 'alerts' : searchParams.get('account') ? (searchParams.get('kind') === 'investment' ? 'Investments' : 'Cash Register') : (navState as { cameFrom?: string } | null)?.cameFrom ?? null)
  const navigate = useNavigate()
  const [brokerTab, setBrokerTab] = usePersist('importers_broker_tab', BROKERAGE_TABS[0])
  const [qifTab, setQifTab] = usePersist('importers_qif_tab', QIF_TABS[0])

  // Back from Saxo's login (?code=…&state=saxo_import): show the Saxo tab, which finishes the connection
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('state') === 'saxo_import') { setSection('brokerage'); setBrokerTab(BROKERAGE_TABS[2]) }
    if (new URLSearchParams(window.location.search).get('state')?.startsWith('eb_')) { setSection('bank'); setBankTab(BANK_TABS[1]) }
  }, [])  // eslint-disable-line react-hooks/exhaustive-deps

  // From a register's Import button (?account=…&kind=cash|investment): open the importer that account uses
  useEffect(() => {
    const id = Number(searchParams.get('account'))
    const [importer, setup] = (searchParams.get('importer') ?? '').split('-')
    if (importer) {
      if (importer === 'eb') {
        setSection('bank'); setBankTab(BANK_TABS[setup ? 1 : 0])
      } else if (IMPORTER_TAB[importer] != null) { setSection('brokerage'); setBrokerTab(BROKERAGE_TABS[IMPORTER_TAB[importer]]) }
      setSearchParams(p => { ['account', 'importer', 'from'].forEach(k => p.delete(k)); return p }, { replace: true, state: { cameFrom } })
      return
    }
    if (!id) return
    const kind = searchParams.get('kind') === 'investment' ? 'investment' : 'cash'
    findImporter(qc, id, kind).then(t => {
      if (t) {
        setSection(t.section)
        if (t.section === 'bank') setBankTab(t.tab); else setBrokerTab(t.tab)
        if (t.reconcile) setReconcileStart({ id, fromBank: false })
      } else setSection('brokerage')
    }).finally(() => {
      setOpening(false)
      setSearchParams(p => { p.delete('account'); p.delete('kind'); return p }, { replace: true, state: { cameFrom } })
    })
  }, [])  // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div>
      <PageHeader title="Importers" subtitle="Import transactions from banks and brokers"
        actions={cameFrom ? (
          <Button size="sm" variant="secondary" onClick={() => navigate(-1)}>
            <ArrowLeft size={13} /> Back to {cameFrom}
          </Button>
        ) : undefined} />

      <div className="px-3 sm:px-6 py-4">
        {/* Section selector */}
        <div className="flex flex-wrap gap-2 mb-6">
          {([
            { key: 'bank', label: '🏦 Bank' },
            { key: 'brokerage', label: '📊 Brokerage' },
            { key: 'qif', label: '📁 QIF' },
            { key: 'checks', label: '🔔 Background Checks' },
          ] as { key: 'bank' | 'brokerage' | 'qif' | 'checks'; label: string }[]).map(s => (
            <button key={s.key} onClick={() => setSection(s.key)}
              className={`px-5 py-2.5 rounded-lg font-medium text-sm border transition-colors ${section === s.key
                ? 'bg-blue-600 text-white border-blue-600'
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>
              {s.label}
            </button>
          ))}
        </div>

        {opening && <div className="flex items-center gap-2 text-sm text-slate-500"><Spinner size={14} /> Opening the importer for this account…</div>}

        {/* Bank section */}
        {!opening && section === 'bank' && (
          <>
            <SubTabs tabs={BANK_TABS} active={bankTab} onChange={setBankTab} logos={BANK_LOGOS} />
            {bankTab === BANK_TABS[0] && <ImportReconcileTab key={reconcileStart?.id ?? 0} startAccountId={reconcileStart?.id ?? null} startFromBank={reconcileStart?.fromBank ?? false} startDate={startDate} />}
            {bankTab === BANK_TABS[1] && <EnableBankingTab onImport={id => { setReconcileStart({ id, fromBank: true }); setBankTab(BANK_TABS[0]) }} />}
            {bankTab === BANK_TABS[2] && <RevolutPersonalTab />}
            {bankTab === BANK_TABS[3] && <RevolutSavingsTab />}
            {bankTab === BANK_TABS[4] && <ImportProfilesTab />}
            {bankTab === BANK_TABS[5] && <PayeeRulesTab />}
            {bankTab === BANK_TABS[6] && <ImportHistoryTab />}
          </>
        )}

        {/* Brokerage section */}
        {!opening && section === 'brokerage' && (
          <>
            <SubTabs tabs={BROKERAGE_TABS} active={brokerTab} onChange={setBrokerTab} logos={BROKER_LOGOS} />
            {brokerTab === BROKERAGE_TABS[0] && <IBFlexTab startDate={startDate} />}
            {brokerTab === BROKERAGE_TABS[1] && <RevolutTradingTab />}
            {brokerTab === BROKERAGE_TABS[2] && <SaxoTab startDate={startDate} />}
            {brokerTab === BROKERAGE_TABS[3] && <CoinbaseTab startDate={startDate} />}
            {brokerTab === BROKERAGE_TABS[4] && <CryptoComTab startDate={startDate} />}
            {brokerTab === BROKERAGE_TABS[5] && <CapitalComTab />}
            {brokerTab === BROKERAGE_TABS[6] && <FxProTab />}
            {brokerTab === BROKERAGE_TABS[7] && <AlphaFinanceTab />}
          </>
        )}

        {!opening && section === 'checks' && <ImportChecks />}

        {/* QIF section */}
        {!opening && section === 'qif' && (
          <>
            <SubTabs tabs={QIF_TABS} active={qifTab} onChange={setQifTab} />
            {qifTab === QIF_TABS[0] && <QIFTab />}
            {qifTab === QIF_TABS[1] && <TransferIssuesTab />}
          </>
        )}
      </div>
    </div>
  )
}
