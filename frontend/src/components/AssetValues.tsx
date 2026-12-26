import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, X } from 'lucide-react'
import { AccountLink, Badge, Button, Input, Select, Spinner } from '@/components/ui'
import { CategorySelect } from '@/components/TxModal'
import { getAssetValues, getCategories, saveAssetSettings, saveAssetValue, type AssetValue, type AssetValues as Data } from '@/lib/api'
import { useEscapeKey } from '@/lib/uiHooks'
import { fmtCur, fmtDate, todayLocal } from '@/lib/utils'

// Reports → Asset Values: homes, cars and valuables. The value is the account's balance, in net worth; the market estimate counts nowhere. Server side: database/asset_values.py.

const GROUPS = [['Real Estate', 'Real estate'], ['Vehicle', 'Vehicles'], ['Asset', 'Other assets']] as const
// Whether a loss of value is a cost depends on why it happens: wear, or the market
const LOSS_ADVICE = {
  Vehicle: 'Makes sense for most cars, motorbikes and boats: they lose value as you use them, so the loss is a cost of having one, like fuel or insurance. Choose for example Automobile : Depreciation. For a classic that keeps or gains value, leave it empty.',
  'Real Estate': 'Usually better left empty: a home’s value follows the market or the tax tables, and no money is spent when it falls. With a category, a new tax value could look like thousands of spending in one month.',
  Asset: 'It depends. Yes for things that wear out with use, such as a yacht, a camper, tools or equipment. Better left empty for watches, jewellery, art and collectibles, whose value follows the market.',
} as const
const ERR = (e: unknown, fallback: string) => e instanceof Error ? e.message : fallback
const text = (v: number | null | undefined) => v == null ? '' : String(v)
const host = (link: string) => { try { return new URL(link).hostname.replace(/^www\./, '') } catch { return 'the link' } }

/** The middle one of the prices asked, less a percentage: the same sum as the server's (middle, _round). */
function middle(prices: number[], discount: number) {
  if (!prices.length) return null
  const s = [...prices].sort((a, b) => a - b), m = s.length >> 1
  const v = (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * (1 - discount / 100)
  const step = v >= 1000 ? 50 : v >= 100 ? 10 : 1
  return Math.round(v / step) * step
}

function Window({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEscapeKey(onClose)
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center sm:p-4">
      <div role="dialog" aria-label={title} className="bg-white rounded-t-xl sm:rounded-xl shadow-xl w-full max-w-xl max-h-[92dvh] overflow-y-auto p-5 space-y-4">
        <div className="flex items-center justify-between gap-3"><h2 className="text-base font-semibold text-slate-800">{title}</h2>
          <button onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600"><X size={18} /></button></div>
        {children}
      </div>
    </div>
  )
}

const Label = ({ label, children, className = '' }: { label: string; children: React.ReactNode; className?: string }) =>
  <label className={`text-xs font-medium text-slate-500 block ${className}`}>{label}<div className="mt-1 font-normal">{children}</div></label>

function CheckWindow({ a, discount: usual, onClose, onSettings }: { a: AssetValue; discount: number; onClose: () => void; onSettings: () => void }) {
  const qc = useQueryClient()
  const home = a.type === 'Real Estate'
  const [prices, setPrices] = useState(['', '', '', '', ''])
  const [discount, setDiscount] = useState(text(a.discount_pct ?? usual))
  const [typed, setTyped] = useState<string | null>(null)          // null = follow the prices, or keep the value
  const [date, setDate] = useState(todayLocal())
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const given = prices.map(Number).filter(n => n > 0)
  const mid = middle(given, Number(discount) || 0)
  const value = typed ?? text(mid ?? a.value)
  const same = Math.abs(Number(value) - a.value) < 0.005
  const save = async () => {
    setSaving(true); setError(null)
    try {
      await saveAssetValue(a.id, { value, date, expected: a.value, prices: given, discount_pct: discount })
      await qc.invalidateQueries()
      onClose()
    } catch (e) { setError(ERR(e, 'Not saved')) } finally { setSaving(false) }
  }
  return (
    <Window title={`Check the value of ${a.name}`} onClose={onClose}>
      <p className="text-sm text-slate-600">In Oikos now: <b>{fmtCur(a.value, a.currency)}</b>{a.last_checked && <>, checked on {fmtDate(a.last_checked)}</>}.</p>
      {a.link
        ? <a href={a.link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:underline"><ExternalLink size={14} /> Open {host(a.link)}</a>
        : !home && <p className="text-sm text-slate-500">Save a link to a search for similar ones in <button type="button" className="text-blue-600 hover:underline" onClick={onSettings}>Settings</button>, and it opens from here next time.</p>}
      {a.notes && <p className="text-sm text-slate-600 whitespace-pre-line">{a.notes}</p>}
      {home ? <p className="text-sm text-slate-500">For a tax value, copy it from your latest property tax statement (ENFIA in Greece). If it is the same, just save: Oikos notes that you checked it.</p> : (
        <div className="space-y-2">
          <p className="text-xs font-medium text-slate-500">Prices asked for similar ones (three to five)</p>
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">{prices.map((p, i) => <Input key={i} type="number" min={0} value={p} aria-label={`Price ${i + 1}`} onChange={e => { setTyped(null); setPrices(prices.map((x, j) => j === i ? e.target.value : x)) }} />)}</div>
          <Label label="Take off (%), as prices asked are usually above prices paid" className="sm:max-w-xs"><Input type="number" min={0} max={90} value={discount} onChange={e => { setTyped(null); setDiscount(e.target.value) }} /></Label>
          {mid != null && <p className="text-sm text-slate-600">The middle price less {Number(discount) || 0}% is about <b>{fmtCur(mid, a.currency)}</b>.</p>}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Label label={`Value (${a.currency})`}><Input type="number" step="0.01" min={0} value={value} onChange={e => setTyped(e.target.value)} /></Label>
        <Label label="On"><Input type="date" value={date} max={todayLocal()} onChange={e => setDate(e.target.value)} /></Label>
      </div>
      <p className="text-xs text-slate-400">{same ? 'The value stays as it is; only the date of the check is saved.' : `The difference is entered in the account as a Balance Adjustment, ${a.loss_category && Number(value) < a.value ? `under ${a.loss_category}` : 'not as income or spending'}. You can undo it in Tools → Database → Change History.`}</p>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-2"><Button variant="secondary" size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" disabled={saving || value.trim() === ''} onClick={() => void save()}>{saving ? 'Saving…' : same ? 'Value is right' : 'Save new value'}</Button></div>
    </Window>
  )
}

function SettingsWindow({ a, data, onClose }: { a: AssetValue; data: Data; onClose: () => void }) {
  const qc = useQueryClient()
  const home = a.type === 'Real Estate'
  const [f, setF] = useState({ link: a.link ?? '', notes: a.notes ?? '', remind_months: text(a.remind_months), yearly_pct: text(a.yearly_pct), discount_pct: text(a.discount_pct),
    market_value: text(a.market?.value), market_date: a.market?.date ?? '', index_country: a.index_country ?? '', loss_category_id: text(a.loss_category_id) })
  const { data: categories = [] } = useQuery<Record<string, unknown>[]>({ queryKey: ['categories'], queryFn: () => getCategories() })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF(o => ({ ...o, [k]: e.target.value }))
  const save = async () => {
    setSaving(true); setError(null)
    try {
      await saveAssetSettings(a.id, f)
      await Promise.all([qc.invalidateQueries({ queryKey: ['asset-values'] }), qc.invalidateQueries({ queryKey: ['triggered-alerts'] })])
      onClose()
    } catch (e) { setError(ERR(e, 'Not saved')) } finally { setSaving(false) }
  }
  return (
    <Window title={`Settings of ${a.name}`} onClose={onClose}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Label label={home ? 'Link to open when you check it (optional)' : 'Link to a search for similar ones'} className="sm:col-span-2"><Input value={f.link} onChange={set('link')} placeholder="https://" inputMode="url" /></Label>
        <Label label="What to look for" className="sm:col-span-2"><Input value={f.notes} onChange={set('notes')} placeholder={home ? 'e.g. the total value on the tax statement' : 'e.g. model, year, mileage or reference number'} /></Label>
        <Label label="Remind me every (months)"><Input type="number" min={0} max={120} value={f.remind_months} onChange={set('remind_months')} placeholder={`${data.default_months}, as in App Settings`} /></Label>
        {!home && <Label label="Take off prices asked (%)"><Input type="number" min={0} max={90} value={f.discount_pct} onChange={set('discount_pct')} placeholder={String(data.default_discount)} /></Label>}
        {!home && <Label label="Loses a year (%)"><Input type="number" min={0} max={90} step="0.1" value={f.yearly_pct} onChange={set('yearly_pct')} placeholder={a.yearly_found != null ? `${a.yearly_found}, from its past values` : 'none'} /></Label>}
      </div>
      <p className="text-xs text-slate-400">0 months = no reminder.{!home && ' 0% a year = no suggestion of a lower value.'}</p>
      <div className="border-t border-slate-100 pt-3 space-y-2">
        <p className="text-sm font-medium text-slate-700">Category when the value falls (optional)</p>
        <CategorySelect className="sm:max-w-sm" value={f.loss_category_id} onChange={v => setF(o => ({ ...o, loss_category_id: v }))} categories={categories} />
        <p className="text-xs text-slate-500">{LOSS_ADVICE[a.type]}</p>
        <p className="text-xs text-slate-400">Net Worth is the same either way. With a category, the loss also counts as a cost in Income &amp; Expense; with none, it does not. A higher value never gets one, and past entries stay as they are.</p>
      </div>
      {home && (
        <div className="border-t border-slate-100 pt-3 space-y-3">
          <div><p className="text-sm font-medium text-slate-700">Market estimate (optional)</p>
            <p className="text-xs text-slate-400">Shown next to the value and not counted in net worth. Give what the home would have sold for on a date, and it moves with the country's house prices every quarter. The index is for homes, not for land.</p></div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Label label={`Market value (${a.currency})`}><Input type="number" min={0} value={f.market_value} onChange={set('market_value')} /></Label>
            <Label label="On"><Input type="date" value={f.market_date} max={todayLocal()} onChange={set('market_date')} /></Label>
            <Label label="House price index"><Select className="w-full" value={f.index_country} onChange={set('index_country')}><option value="">None: keep as typed</option>{data.indexes.map(i => <option key={i.country} value={i.country}>{i.name}</option>)}</Select></Label>
          </div>
        </div>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-2"><Button variant="secondary" size="sm" onClick={onClose}>Cancel</Button><Button size="sm" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</Button></div>
    </Window>
  )
}

function Asset({ a, onCheck, onSettings }: { a: AssetValue; onCheck: () => void; onSettings: () => void }) {
  const qc = useQueryClient()
  const [history, setHistory] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const accept = async () => {
    setBusy(true); setError(null)
    try { await saveAssetValue(a.id, { value: a.suggested, date: todayLocal(), expected: a.value }); await qc.invalidateQueries() } catch (e) { setError(ERR(e, 'Not saved')) } finally { setBusy(false) }
  }
  const pct = a.yearly_pct ?? a.yearly_found
  return (
    <div className="border border-slate-200 rounded-lg p-3 sm:p-4 space-y-2">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-52">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium"><AccountLink id={a.id} name={a.name} type={a.type} />{a.due && <Badge label="Check due" variant="yellow" />}</div>
          <p className="text-xs text-slate-500 mt-0.5">{a.last_checked ? `Checked on ${fmtDate(a.last_checked)}` : 'Not checked yet'}{a.due_on && !a.due ? ` · next on ${fmtDate(a.due_on)}` : ''}{pct ? ` · loses about ${pct}% a year` : ''}</p>
        </div>
        <div className="text-right tabular-nums"><p className="text-sm font-bold">{fmtCur(a.value, a.currency)}</p>
          {a.market && <p className="text-xs text-slate-500" title="Not counted in net worth">Market estimate {fmtCur(a.market.now ?? a.market.value, a.currency)}{a.market.as_of ? ` (${a.market.as_of})` : a.market.date ? ` (${fmtDate(a.market.date)})` : ''}</p>}</div>
      </div>
      {a.suggested != null && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-blue-50 rounded-md px-3 py-2 text-sm text-slate-700">
          <span>Losing {pct}% a year since the last check, it may now be worth about <b>{fmtCur(a.suggested, a.currency)}</b>.</span>
          <Button size="sm" variant="secondary" className="bg-white border border-slate-300" disabled={busy} onClick={() => void accept()}>{busy ? 'Saving…' : 'Use this value'}</Button>
        </div>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant={a.due ? 'primary' : 'secondary'} onClick={onCheck}>{a.type === 'Real Estate' ? 'Check value' : 'Check prices'}</Button>
        <Button size="sm" variant="secondary" onClick={onSettings}>Settings</Button>
        {a.checks.length > 0 && <button type="button" className="text-xs text-blue-600 hover:underline" aria-expanded={history} onClick={() => setHistory(!history)}>{history ? 'Hide past checks' : `Past checks (${a.checks.length})`}</button>}
      </div>
      {history && <ul className="text-xs text-slate-600 space-y-1">{a.checks.map((c, i) => (
        <li key={i}>{fmtDate(c.date)}: {c.old === c.new ? `${fmtCur(c.new, a.currency)}, unchanged` : `${fmtCur(c.old, a.currency)} → ${fmtCur(c.new, a.currency)}`}
          {c.prices?.length ? ` · prices asked ${c.prices.map(p => fmtCur(p, a.currency)).join(', ')}${c.discount_pct ? `, less ${c.discount_pct}%` : ''}` : ''}</li>))}</ul>}
    </div>
  )
}

export default function AssetValues() {
  const { data, isLoading, error } = useQuery({ queryKey: ['asset-values'], queryFn: getAssetValues })
  const [open, setOpen] = useState<{ id: number; what: 'check' | 'settings' } | null>(null)
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (!data) return <p className="text-sm text-red-600">{ERR(error, 'Could not be loaded')}</p>
  const chosen = open && data.items.find(i => i.id === open.id)
  return (
    <div className="space-y-6">
      <p className="text-sm text-slate-500 max-w-3xl">Your homes, vehicles and other assets at the value they have in Net Worth. Oikos reminds you to check each one and suggests a value where it can; nothing changes until you accept it.</p>
      {!data.items.length && <p className="text-sm text-slate-500 text-center py-8">No account of the type Real Estate, Vehicle or Asset yet. Add one in Static Data → Accounts.</p>}
      {GROUPS.map(([type, label]) => {
        const items = data.items.filter(i => i.type === type)
        return items.length > 0 && (
          <section key={type}><h3 className="text-sm font-semibold text-slate-700 mb-2">{label}</h3>
            <div className="space-y-3">{items.map(a => <Asset key={a.id} a={a} onCheck={() => setOpen({ id: a.id, what: 'check' })} onSettings={() => setOpen({ id: a.id, what: 'settings' })} />)}</div></section>
        )
      })}
      {chosen && open?.what === 'check' && <CheckWindow a={chosen} discount={data.default_discount} onClose={() => setOpen(null)} onSettings={() => setOpen({ id: chosen.id, what: 'settings' })} />}
      {chosen && open?.what === 'settings' && <SettingsWindow a={chosen} data={data} onClose={() => setOpen(null)} />}
    </div>
  )
}
