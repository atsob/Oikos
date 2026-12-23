import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { AccountLink, Button, Card, CardBody, Input, Spinner, Tooltip } from '@/components/ui'
import { deleteLabel, getLabelLines, getLabelsReport, saveLabel, type LabelLine, type LabelTotal } from '@/lib/api'
import { usePersist } from '@/lib/hooks'
import { useRole } from '@/lib/auth'
import { useExporting } from '@/lib/exportTable'
import { fmtCur, fmtDate, fmtEur } from '@/lib/utils'

// What each label adds up to, across accounts, categories and years. Server side: database/labels.py.
const tone = (v: number) => v < 0 ? 'text-red-600' : v > 0 ? 'text-green-700' : 'text-slate-500'
const TH = 'px-3 py-2 text-left', THR = 'px-3 py-2 text-right', TD = 'px-3 py-1.5', TDR = 'px-3 py-1.5 text-right tabular-nums'
const HEAD = 'sticky top-0 z-10 bg-slate-50 text-xs text-slate-500 uppercase tracking-wide'

function Breakdown({ title, name, lines, keyOf }: { title: string; name: string; lines: LabelLine[]; keyOf: (l: LabelLine) => string }) {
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
            {rows.map(([k, v]) => <tr key={k}><td className={TD}>{k}</td><td className={`${TDR} ${tone(v)}`}>{fmtEur(v)}</td></tr>)}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const byCategory = (l: LabelLine) => l.category ?? 'No category'
const byAccount = (l: LabelLine) => l.account
const byYear = (l: LabelLine) => l.date.slice(0, 4)

function LabelDetail({ label, from, to }: { label: LabelTotal; from: string; to: string }) {
  const navigate = useNavigate()
  const exporting = useExporting()
  const { data: all = [], isLoading } = useQuery({ queryKey: ['label-lines', label.id, from, to], queryFn: () => getLabelLines(label.id, from, to) })
  const counted = useMemo(() => all.filter(l => !l.transfer && !l.scheduled), [all])
  if (isLoading) return <div className="flex justify-center py-8"><Spinner /></div>
  if (!all.length) return <p className="text-sm text-slate-400 py-4">No transaction has this label{from || to ? ' in these dates' : ' yet'}. Add it in a transaction's window, or tick several in the Cash Register and choose Labels….</p>
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Breakdown title="By category" name={label.name} lines={counted} keyOf={byCategory} />
        <Breakdown title="By account" name={label.name} lines={counted} keyOf={byAccount} />
        <Breakdown title="By year" name={label.name} lines={counted} keyOf={byYear} />
      </div>
      <div data-sheet={`${label.name} transactions`}>
        <p className="text-xs font-semibold text-slate-600 mb-1">Transactions</p>
        <div className={`border border-slate-200 rounded-lg overflow-auto ${exporting ? '' : 'max-h-[60dvh]'}`}>
          <table data-cards className="w-full text-sm">
            <thead className={HEAD}><tr>
              <th className={TH}>Date</th><th className={TH}>Payee</th><th className={TH}>Description</th><th className={TH}>Category</th><th className={TH}>Account</th>
              <th className={THR}>Amount</th><th className={THR}>Amount (€)</th><th className={TH}>Note</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {all.map((l, i) => (
                <tr key={`${l.id}-${i}`} className={`hover:bg-slate-50 ${l.transfer || l.scheduled ? 'text-slate-400' : ''}`}>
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
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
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
  const [from, setFrom] = usePersist('labels_from', '')
  const [to, setTo] = usePersist('labels_to', '')
  const [open, setOpen] = usePersist<number | null>('labels_open', null)
  const [archived, setArchived] = usePersist('labels_archived', false)
  const [editing, setEditing] = useState<LabelTotal | 'new' | null>(null)
  const { data = [], isLoading } = useQuery({ queryKey: ['labels-report', from, to], queryFn: () => getLabelsReport(from, to) })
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
        <span className="text-sm text-slate-500">From</span><Input type="date" className="w-36" value={from} onChange={e => setFrom(e.target.value)} />
        <span className="text-sm text-slate-500">to</span><Input type="date" className="w-36" value={to} onChange={e => setTo(e.target.value)} />
        {(from || to) && <button className="text-xs text-blue-600 hover:underline" onClick={() => { setFrom(''); setTo('') }}>All dates</button>}
        <label className="flex items-center gap-1.5 text-sm text-slate-500"><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} /> Show archived</label>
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
      {chosen && <Card><CardBody><h3 className="text-sm font-semibold text-slate-800 mb-3">{chosen.name}</h3><LabelDetail label={chosen} from={from} to={to} /></CardBody></Card>}
    </div>
  )
}
