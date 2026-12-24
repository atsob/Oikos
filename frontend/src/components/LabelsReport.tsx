import { useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { AccountLink, Button, Card, CardBody, Input, Spinner, Tooltip } from '@/components/ui'
import { TxModal } from '@/components/TxModal'
import { batchSetLabels, deleteLabel, getAccounts, getCategories, getLabelLines, getLabelsReport, getPayees, getTransactionById, saveLabel, type LabelLine, type LabelTotal } from '@/lib/api'
import { usePersist } from '@/lib/hooks'
import { useRole } from '@/lib/auth'
import { useExporting } from '@/lib/exportTable'
import { useTxModal } from '@/lib/txModal'
import { usePhone } from '@/lib/useMedia'
import { fmtCur, fmtDate, fmtEur, todayLocal } from '@/lib/utils'

// What each label adds up to, across accounts, categories and years. Server side: database/labels.py.
const tone = (v: number) => v < 0 ? 'text-red-600' : v > 0 ? 'text-green-700' : 'text-slate-500'
const TH = 'px-3 py-2 text-left', THR = 'px-3 py-2 text-right', TD = 'px-3 py-1.5', TDR = 'px-3 py-1.5 text-right tabular-nums'
const HEAD = 'sticky top-0 z-10 bg-slate-50 text-xs text-slate-500 uppercase tracking-wide'

function Breakdown({ title, name, lines, keyOf, chosen, onChoose }: { title: string; name: string; lines: LabelLine[]; keyOf: (l: LabelLine) => string; chosen: string | null; onChoose: (k: string | null) => void }) {
  const rows = useMemo(() => {
    const sums = new Map<string, number>()
    for (const l of lines) sums.set(keyOf(l), (sums.get(keyOf(l)) ?? 0) + l.amount_eur)
    return [...sums].sort((a, b) => title === 'By year' ? b[0].localeCompare(a[0]) : a[1] - b[1])
  }, [lines, keyOf, title])
  return (
    <div data-sheet={`${name} ${title.toLowerCase()}`}>
      <p className="text-xs font-semibold text-slate-600 mb-1">{title}</p>
      <div className="border border-slate-200 rounded-lg max-h-64 overflow-auto">
        <table className="w-full text-sm">
          <thead className={HEAD}><tr><th className={TH}>{title.slice(3)}</th><th className={THR}>Net (€)</th></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map(([k, v]) => (
              <tr key={k} className={`cursor-pointer ${chosen === k ? 'bg-blue-50' : 'hover:bg-slate-50'}`} onClick={() => onChoose(chosen === k ? null : k)}>
                <td className={TD}><button type="button" aria-pressed={chosen === k} className={`text-left ${chosen === k ? 'font-semibold text-blue-700' : ''}`}>{k}</button></td>
                <td className={`${TDR} ${tone(v)}`}>{fmtEur(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const byCategory = (l: LabelLine) => l.category ?? 'No category'
const byAccount = (l: LabelLine) => l.account
const byYear = (l: LabelLine) => l.date.slice(0, 4)
const KEYS = [byCategory, byAccount, byYear]
const TITLES = ['By category', 'By account', 'By year']

const CHANGED = ['label-lines', 'labels-report', 'labels', 'register-cards', 'accounts', 'ie-full', 'global-search']
const transactions = (n: number) => `${n} transaction${n === 1 ? '' : 's'}`

function useLabelTx() {
  const qc = useQueryClient()
  const refresh = () => { for (const k of CHANGED) void qc.invalidateQueries({ queryKey: [k] }) }
  const { data: payees = [] } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: categories = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const tx = useTxModal({ onSaved: refresh })
  const { openEdit } = tx
  const edit = async (id: number) => {
    const t = await getTransactionById(id)
    await openEdit({ ...t, accounts_id_target: t.transfer_account_id }, Number(t.accounts_id))
  }
  const added = (key: string) => (x: object) => qc.setQueryData([key], (old: object[] | undefined) => [...(old ?? []), x])
  const modal: ReactNode = tx.modalOpen && tx.form && (
    <TxModal {...tx} form={tx.form} onFormChange={tx.setForm} onSplitsChange={tx.setSplits} payees={payees} categories={categories} accounts={accounts}
      onSave={tx.handleSave} onDelete={tx.form.id ? tx.handleDelete : undefined} onDuplicate={tx.form.id ? tx.duplicate : undefined} onClose={tx.close}
      onPayeeCreated={added('payees')} onCategoryCreated={added('categories')} error={tx.saveError} />
  )
  return { edit, modal, refresh }
}

function LabelDetail({ label, from, to }: { label: LabelTotal; from: string; to: string }) {
  const navigate = useNavigate()
  const exporting = useExporting()
  const { readOnly } = useRole()
  const phone = usePhone()
  const { edit, modal, refresh } = useLabelTx()
  const [ticked, setTicked] = useState<Set<number>>(new Set())
  const [removing, setRemoving] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  const { data: all = [], isLoading } = useQuery({ queryKey: ['label-lines', label.id, from, to], queryFn: () => getLabelLines(label.id, from, to), placeholderData: p => p })
  // The chosen row of each table (category, account, year). One that is no longer there, after an edit or other dates, counts as not chosen.
  const [picked, setPicked] = useState<(string | null)[]>([null, null, null])
  const chosen = useMemo(() => picked.map((k, i) => k !== null && all.some(l => KEYS[i](l) === k) ? k : null), [picked, all])
  // A table is narrowed by what is chosen in the other two, not by its own row, so another one can be picked in it
  const matching = useMemo(() => (except: number) => all.filter(l => KEYS.every((key, i) => i === except || chosen[i] === null || key(l) === chosen[i])), [all, chosen])
  const tables = useMemo(() => KEYS.map((_, i) => matching(i).filter(l => !l.transfer && !l.scheduled)), [matching])
  const shown = useMemo(() => matching(-1), [matching])
  const filtered = chosen.some(k => k !== null)
  const open = (id: number) => { setOpenError(null); edit(id).catch((e: unknown) => setOpenError(e instanceof Error ? e.message : 'Could not open the transaction')) }
  // Only what is on screen counts as ticked: one hidden by a filter is left alone, and is ticked again when it comes back
  const shownIds = [...new Set(shown.map(l => l.id))]
  const selected = shownIds.filter(id => ticked.has(id))
  const canTick = !readOnly && !exporting
  const tick = (ids: number[], on: boolean) => setTicked(prev => { const next = new Set(prev); for (const id of ids) { if (on) next.add(id); else next.delete(id) } return next })
  const takeOff = async () => {
    // The label goes off a whole transaction. Say so when other splits of it, hidden by the filter, carry it too.
    const lines = (of: LabelLine[]) => { const n = new Map<number, number>(); for (const l of of) n.set(l.id, (n.get(l.id) ?? 0) + 1); return n }
    const every = lines(all), here = lines(shown)
    const partly = selected.filter(id => every.get(id) !== here.get(id)).length
    if (partly && !window.confirm(`${partly === selected.length ? (partly === 1 ? 'This transaction has' : 'These transactions have') : `${partly} of the ${selected.length} transactions ${partly === 1 ? 'has' : 'have'}`} other splits with this label that the filter hides. The label is taken off all their splits.\n\nTo change a single split, edit the transaction instead. Continue?`)) return
    setOpenError(null); setRemoving(true)
    try {
      await batchSetLabels(selected, [], [label.id])
      setTicked(new Set())
      refresh()
    } catch (e) { setOpenError(e instanceof Error ? e.message : 'The label was not removed') } finally { setRemoving(false) }
  }
  const tickAll = <input type="checkbox" aria-label="Tick all transactions shown" checked={selected.length > 0 && selected.length === shownIds.length}
    ref={el => { if (el) el.indeterminate = selected.length > 0 && selected.length < shownIds.length }} onChange={e => tick(shownIds, e.target.checked)} />
  if (isLoading) return <div className="flex justify-center py-8"><Spinner /></div>
  if (!all.length) return <p className="text-sm text-slate-400 py-4">No transaction has this label{from || to ? ' in these dates' : ' yet'}. Add it in a transaction's window, or tick several in the Cash Register and choose Labels….</p>
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {TITLES.map((title, i) => (
          <Breakdown key={title} title={title} name={label.name} lines={tables[i]} keyOf={KEYS[i]} chosen={chosen[i]} onChoose={k => setPicked(chosen.map((c, j) => j === i ? k : c))} />
        ))}
      </div>
      <div data-sheet={`${label.name} transactions`}>
        <p className="text-xs font-semibold text-slate-600 mb-1">Transactions</p>
        {filtered && !exporting && (
          <p className="text-xs text-slate-500 mb-1">
            {chosen.filter(k => k !== null).join(' · ')}: {new Set(shown.map(l => l.id)).size} of {new Set(all.map(l => l.id)).size} transactions, net {fmtEur(shown.reduce((s, l) => l.transfer || l.scheduled ? s : s + l.amount_eur, 0))}
            <button type="button" className="ml-2 text-blue-600 hover:underline" onClick={() => setPicked([null, null, null])}>Show all</button>
          </p>
        )}
        {openError && <p className="text-xs text-red-600 mb-1">{openError}</p>}
        {canTick && (
          <div className="flex flex-wrap items-center gap-3 min-h-8 mb-1 text-xs text-slate-500">
            {phone && <label className="flex items-center gap-1.5">{tickAll} All shown</label>}
            {selected.length ? <>
              <span>{transactions(selected.length)} ticked</span>
              <Button size="sm" variant="secondary" disabled={removing} onClick={() => void takeOff()}>Remove label</Button>
            </> : <span>Tick transactions to remove the label from them.</span>}
          </div>
        )}
        <div className={`border border-slate-200 rounded-lg overflow-auto ${exporting ? '' : 'max-h-[60dvh]'}`}>
          <table data-cards className="w-full text-sm">
            <thead className={HEAD}><tr>
              {canTick && <th className={`${TH} w-8`}>{tickAll}</th>}<th className={TH}>Date</th><th className={TH}>Payee</th><th className={TH}>Description</th><th className={TH}>Category</th><th className={TH}>Account</th>
              <th className={THR}>Amount</th><th className={THR}>Amount (€)</th><th className={TH}>Note</th>{!readOnly && !exporting && <th />}
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {shown.map((l, i) => (
                <tr key={`${l.id}-${i}`} className={`hover:bg-slate-50 ${readOnly ? '' : 'cursor-pointer'} ${l.transfer || l.scheduled ? 'text-slate-400' : ''}`}
                  title={readOnly ? undefined : 'Double-click to edit'} onDoubleClick={readOnly ? undefined : () => open(l.id)}>
                  {canTick && <td className={TD} onDoubleClick={e => e.stopPropagation()}><input type="checkbox" aria-label={`Tick ${l.payee ?? l.description ?? 'transaction'}, ${fmtDate(l.date)}`} checked={ticked.has(l.id)} onChange={e => tick([l.id], e.target.checked)} /></td>}
                  <td className={`${TD} whitespace-nowrap`}>
                    <button className="text-blue-600 hover:underline" title="Open this transaction in the Cash Register" onClick={() => navigate(`/register?accountsId=${l.accounts_id}&transactionId=${l.id}&from=report`)}>{fmtDate(l.date)}</button>
                  </td>
                  <td className={TD}>{l.payee ?? ''}</td>
                  <td className={TD}>{l.description ?? l.memo ?? ''}</td>
                  <td className={TD}>{l.category ?? ''}</td>
                  <td className={TD}><AccountLink id={l.accounts_id} name={l.account} type={l.account_type} /></td>
                  <td className={TDR}>{fmtCur(l.amount, l.currency)}</td>
                  <td className={`${TDR} font-medium ${l.transfer ? '' : tone(l.amount_eur)}`}>{fmtEur(l.amount_eur)}</td>
                  <td className={`${TD} text-xs`}>{l.transfer ? 'Transfer, not counted' : l.scheduled ? 'Scheduled' : ''}</td>
                  {!readOnly && !exporting && <td className={`${TD} text-right`}><button type="button" aria-label="Edit transaction" className="p-1 text-slate-400 hover:text-blue-600" onClick={() => open(l.id)} onDoubleClick={e => e.stopPropagation()}><Pencil size={13} /></button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {modal}
    </div>
  )
}

function LabelForm({ label, onDone }: { label: LabelTotal | null; onDone: () => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState(label?.name ?? '')
  const [notes, setNotes] = useState(label?.notes ?? '')
  const [active, setActive] = useState(label?.is_active ?? true)
  const [error, setError] = useState<string | null>(null)
  const save = async () => {
    try {
      await saveLabel({ name, notes, is_active: active }, label?.id)
      await Promise.all([qc.invalidateQueries({ queryKey: ['labels'] }), qc.invalidateQueries({ queryKey: ['labels-report'] })])
      onDone()
    } catch (e) { setError(e instanceof Error ? e.message : 'Not saved') }
  }
  return (
    <form className="flex flex-wrap items-end gap-2 bg-slate-50 rounded-lg p-3" onSubmit={e => { e.preventDefault(); void save() }}>
      <label className="text-xs text-slate-500">Name<Input autoFocus className="w-56 mt-1" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Kitchen renovation" /></label>
      <label className="text-xs text-slate-500 flex-1 min-w-48">Notes<Input className="w-full mt-1" value={notes} onChange={e => setNotes(e.target.value)} /></label>
      <label className="flex items-center gap-1.5 text-sm text-slate-600 pb-2" title="An archived label keeps its transactions, but is no longer offered for new ones"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} /> In use</label>
      <Button size="sm" type="submit" disabled={!name.trim()}>Save</Button>
      <Button size="sm" type="button" variant="secondary" onClick={onDone}>Cancel</Button>
      {error && <p className="w-full text-xs text-red-600">{error}</p>}
    </form>
  )
}

export default function LabelsReport() {
  const { isAdmin } = useRole()
  const qc = useQueryClient()
  const exporting = useExporting()
  const [customFrom, setFrom] = usePersist('labels_from', '')
  const [customTo, setTo] = usePersist('labels_to', '')
  // As in the other tabs: the dates of YTD and Last Year are worked out each time, and the typed ones come back when it is unticked
  const [preset, setPreset] = usePersist<'' | 'ytd' | 'last-year'>('labels_preset', '')
  const today = todayLocal(), year = Number(today.slice(0, 4))
  const [from, to] = preset === 'ytd' ? [`${year}-01-01`, today] : preset === 'last-year' ? [`${year - 1}-01-01`, `${year - 1}-12-31`] : [customFrom, customTo]
  const [open, setOpen] = usePersist<number | null>('labels_open', null)
  const [archived, setArchived] = usePersist('labels_archived', false)
  const [editing, setEditing] = useState<LabelTotal | 'new' | null>(null)
  const { data = [], isLoading } = useQuery({ queryKey: ['labels-report', from, to], queryFn: () => getLabelsReport(from, to), placeholderData: p => p })
  const rows = data.filter(l => archived || l.is_active)
  const chosen = rows.find(l => l.id === open) ?? null

  const remove = async (l: LabelTotal) => {
    if (!window.confirm(`Delete the label “${l.name}”? It is taken off every transaction that has it; the transactions themselves stay. To keep it on them, edit it and untick “In use” instead.`)) return
    await deleteLabel(l.id)
    await Promise.all(['labels', 'labels-report', 'register-cards'].map(k => qc.invalidateQueries({ queryKey: [k] })))
  }
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        {([['ytd', 'YTD'], ['last-year', 'Last Year']] as const).map(([key, name]) => (
          <label key={key} className="flex items-center gap-1.5 text-sm text-slate-500"><input type="checkbox" checked={preset === key} onChange={e => setPreset(e.target.checked ? key : '')} /> {name}</label>
        ))}
        <div className={`flex flex-wrap items-center gap-3 ${preset ? 'opacity-40 pointer-events-none' : ''}`}>
          <span className="text-sm text-slate-500">From</span><Input type="date" className="w-36" disabled={!!preset} value={from} onChange={e => setFrom(e.target.value)} />
          <span className="text-sm text-slate-500">to</span><Input type="date" className="w-36" disabled={!!preset} value={to} onChange={e => setTo(e.target.value)} />
        </div>
        {(from || to) && <button className="text-xs text-blue-600 hover:underline" onClick={() => { setPreset(''); setFrom(''); setTo('') }}>All dates</button>}
        <label className="flex items-center gap-1.5 text-sm text-slate-500" title="Labels you no longer use: edit a label and untick “In use” to archive it. It keeps its transactions but is not offered for new ones."><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} /> Show archived</label>
        {isAdmin && <Button size="sm" className="ml-auto" onClick={() => setEditing('new')}><Plus size={13} /> New label</Button>}
      </div>
      {editing && <LabelForm key={editing === 'new' ? 'new' : editing.id} label={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      {!rows.length ? <p className="text-sm text-slate-500 py-8 text-center">No labels yet. A label groups transactions of any category, account or year: a trip, a renovation, a family member.</p> : (
        <Card><CardBody>
          <div className="overflow-x-auto" data-sheet="Labels">
            <table data-cards className="w-full text-sm">
              <thead className={HEAD}><tr>
                <th className={TH}>Label</th><th className={THR}>Spent (€)</th><th className={THR}>Received (€)</th><th className={THR}>Net (€)</th>
                <th className={THR}><Tooltip text="Transactions dated after today, not in the other figures">Scheduled (€)</Tooltip></th>
                <th className={THR}>Transactions</th><th className={TH}>First</th><th className={TH}>Last</th>{isAdmin && !exporting && <th />}
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map(l => (
                  <tr key={l.id} className={`hover:bg-slate-50 cursor-pointer ${chosen?.id === l.id ? 'bg-blue-50' : ''} ${l.is_active ? '' : 'text-slate-400'}`} onClick={() => setOpen(chosen?.id === l.id ? null : l.id)}>
                    <td className={TD}><span className="font-medium">{l.name}</span>{!l.is_active && <span className="text-xs"> (archived)</span>}{l.notes && <span className="block text-xs text-slate-400">{l.notes}</span>}</td>
                    <td className={`${TDR} ${tone(l.out_eur)}`}>{fmtEur(l.out_eur)}</td>
                    <td className={`${TDR} ${tone(l.in_eur)}`}>{fmtEur(l.in_eur)}</td>
                    <td className={`${TDR} font-semibold ${tone(l.net_eur)}`}>{fmtEur(l.net_eur)}</td>
                    <td className={`${TDR} text-slate-500`}>{l.scheduled_eur ? fmtEur(l.scheduled_eur) : '—'}</td>
                    <td className={TDR} title={l.transfers ? `and ${l.transfers} transfer${l.transfers === 1 ? '' : 's'}, not counted in the totals` : undefined}>{l.transactions}</td>
                    <td className={`${TD} whitespace-nowrap`}>{l.first_date ? fmtDate(l.first_date) : '—'}</td>
                    <td className={`${TD} whitespace-nowrap`}>{l.last_date ? fmtDate(l.last_date) : '—'}</td>
                    {isAdmin && !exporting && <td className={`${TD} whitespace-nowrap text-right`} onClick={e => e.stopPropagation()}>
                      <button aria-label={`Edit ${l.name}`} className="p-1 text-slate-400 hover:text-blue-600" onClick={() => setEditing(l)}><Pencil size={13} /></button>
                      <button aria-label={`Delete ${l.name}`} className="p-1 text-slate-400 hover:text-red-600" onClick={() => void remove(l)}><Trash2 size={13} /></button>
                    </td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-400 mt-2">Amounts in EUR at the latest rate. A transaction with two labels counts in both, so labels do not add up to a total. Transfers are listed but not counted: they move money, they do not spend it.</p>
        </CardBody></Card>
      )}
      {chosen && <Card><CardBody><h3 className="text-sm font-semibold text-slate-800 mb-3">{chosen.name}</h3><LabelDetail key={chosen.id} label={chosen} from={from} to={to} /></CardBody></Card>}
    </div>
  )
}
