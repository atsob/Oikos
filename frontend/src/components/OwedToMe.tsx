import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { HandCoins, Plus, X } from 'lucide-react'
import { Badge, Button, Card, CardBody, Input, Select, Spinner } from '@/components/ui'
import { PayeeSelect } from '@/components/TxModal'
import { SettleForm } from '@/components/Settle'
import { errMsg } from '@/lib/errMsg'
import { settledText } from '@/lib/settle'
import { useEscapeKey } from '@/lib/uiHooks'
import { fmtCur, fmtDate, todayLocal } from '@/lib/utils'
import { deleteOwed, getOwed, getOwedCandidates, getPayees, reopenOwed, saveOwed, setOwedRepayment, settleOwed, type Owed, type OwedInput } from '@/lib/api'

// Recurring → Owed to me: what others are to pay back and what is still open. Server: database/owed.py.

const EVERY = ['Weekly', 'Every 2 weeks', 'Monthly', 'Every 2 months', 'Quarterly', 'Every 6 months', 'Yearly']

function useRefresh() {
  const qc = useQueryClient()
  return () => { for (const key of ['owed', 'missing-entries', 'triggered-alerts']) void qc.invalidateQueries({ queryKey: [key], exact: false }) }
}

/** Enter a debt, or change one. Opened here, from a purchase in the Cash Register and from a series that stopped. */
export function OwedModal({ start, id, currency = 'EUR', onClose }: { start: Partial<OwedInput>; id?: number; currency?: string; onClose: () => void }) {
  useEscapeKey(onClose)
  const qc = useQueryClient()
  const refresh = useRefresh()
  const { data: payees = [] } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const [f, setF] = useState<OwedInput>({ title: '', payees_id: '', amount: '', repayments: '1', every: 'Monthly', first_due: todayLocal(), note: '', ...start })
  const set = (k: keyof OwedInput, v: string) => setF(x => ({ ...x, [k]: v }))
  const save = useMutation({ mutationFn: () => saveOwed(f, id), onSuccess: () => { refresh(); onClose() } })
  const count = Number(f.repayments) || 0, total = (Number(f.amount) || 0) * count
  return (
    <div className="fixed inset-0 z-[60] bg-black/40 flex items-center justify-center p-4">
      <form role="dialog" aria-label="Owed to me" className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[92dvh] overflow-y-auto p-5 space-y-3 text-sm"
        onSubmit={e => { e.preventDefault(); e.stopPropagation(); save.mutate() }}>
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold flex items-center gap-2"><HandCoins size={16} /> Owed to me</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>
        <label className="block text-xs text-slate-500">What for<Input className="mt-1" autoFocus maxLength={200} value={f.title} onChange={e => set('title', e.target.value)} placeholder="Glasses" /></label>
        <div className="text-xs text-slate-500">Who pays you back
          <div className="mt-1 text-sm text-slate-900"><PayeeSelect value={f.payees_id} onChange={v => set('payees_id', v)} payees={payees as Record<string, unknown>[]}
            onPayeeCreated={p => { void qc.invalidateQueries({ queryKey: ['payees'] }); set('payees_id', String(p.id)) }} /></div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-slate-500">Repayments<Input type="number" min={1} max={360} className="mt-1" value={f.repayments} onChange={e => set('repayments', e.target.value)} /></label>
          <label className="text-xs text-slate-500">{count > 1 ? 'Amount of each' : 'Amount'} ({currency})<Input type="number" step="0.01" min={0.01} className="mt-1" value={f.amount} onChange={e => set('amount', e.target.value)} /></label>
          <label className="text-xs text-slate-500">{count > 1 ? 'First one due' : 'Due'}<Input type="date" className="mt-1" value={f.first_due} onChange={e => set('first_due', e.target.value)} /></label>
          {count > 1 && <label className="text-xs text-slate-500">How often
            <Select className="mt-1" value={f.every} onChange={e => set('every', e.target.value)}>{EVERY.map(x => <option key={x}>{x}</option>)}</Select></label>}
        </div>
        <label className="block text-xs text-slate-500">Note<Input className="mt-1" maxLength={500} value={f.note} onChange={e => set('note', e.target.value)} /></label>
        <p className="text-xs text-slate-500">
          {total > 0 && <><b>{fmtCur(total, currency)}</b> in all. </>}Repayments already in Oikos are found by themselves. It is not counted in Net Worth, and no transaction changes.
        </p>
        {save.error != null && <p role="alert" className="text-xs text-red-600">{errMsg(save.error, 'It could not be saved.')}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" size="sm" disabled={save.isPending || !f.title.trim() || !f.payees_id || !(total > 0) || !f.first_due}>Save</Button>
        </div>
      </form>
    </div>
  )
}

function AddRepayment({ d, onDone }: { d: Owed; onDone: () => void }) {
  const refresh = useRefresh()
  const { data = [], isLoading, error } = useQuery({ queryKey: ['owed-candidates', d.id, d.received], queryFn: () => getOwedCandidates(d.id) })
  const link = useMutation({ mutationFn: (tx: number) => setOwedRepayment(d.id, tx, true), onSuccess: () => { refresh(); onDone() } })
  const failed = error ?? link.error
  return (
    <div className="border border-slate-200 rounded-md p-2 space-y-1 text-xs">
      <div className="flex justify-between text-slate-500"><span>Money that came in: which one is a repayment?</span><button type="button" onClick={onDone} aria-label="Close"><X size={14} /></button></div>
      {failed != null && <p role="alert" className="text-red-600">{errMsg(failed, 'That did not work.')}</p>}
      {isLoading ? <Spinner size={14} /> : data.length === 0 ? <p className="text-slate-400">Nothing that fits.</p> : (
        <ul className="max-h-48 overflow-y-auto divide-y divide-slate-100">
          {data.map(t => (
            <li key={t.id}><button type="button" disabled={link.isPending} className="w-full text-left py-1 hover:bg-slate-50 flex gap-2" onClick={() => link.mutate(t.id)}>
              <span className="shrink-0 text-slate-500">{fmtDate(t.date)}</span>
              <span className="flex-1 min-w-0 truncate">{[t.payee, t.description].filter(Boolean).join(' · ')}</span>
              <span className="shrink-0 font-medium">{fmtCur(t.amount, d.currency)}</span>
            </button></li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Debt({ d }: { d: Owed }) {
  const navigate = useNavigate()
  const refresh = useRefresh()
  const [view, setView] = useState<'' | 'entries' | 'add' | 'settle' | 'edit' | 'delete'>('')
  const back = { onSuccess: () => { refresh(); setView('') } }
  const settle = useMutation({ mutationFn: (s: { reason: string | null; note: string | null }) => settleOwed(d.id, s), ...back })
  const reopen = useMutation({ mutationFn: () => reopenOwed(d.id), ...back })
  const remove = useMutation({ mutationFn: () => deleteOwed(d.id), ...back })
  const notThis = useMutation({ mutationFn: (tx: number) => setOwedRepayment(d.id, tx, false), onSuccess: refresh })
  const error = settle.error ?? reopen.error ?? remove.error ?? notThis.error
  const open = d.status === 'open'
  const link = (account: number, tx: number) => navigate(`/register?accountsId=${account}&transactionId=${tx}&from=report`)
  return (
    <Card>
      <CardBody className="py-3 space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2 flex-wrap text-sm">
              <span className="font-medium text-slate-800">{d.title}</span>
              {d.status === 'paid' ? <Badge label="Paid back" variant="green" /> : d.status === 'settled' ? <Badge label="Settled" variant="gray" />
                : d.late > 0 && <Badge label={d.late > 1 ? `${d.late} late` : 'Late'} variant="yellow" />}
            </div>
            <p className="text-xs text-slate-500">
              {d.payee} · {d.repayments > 1 ? `${d.repayments} × ${fmtCur(d.amount, d.currency)}, ${d.every.toLowerCase()}` : fmtCur(d.amount, d.currency)}
              {open && d.next_due ? ` · ${d.late ? 'was due' : 'next'} ${fmtDate(d.next_due)}` : ''}
              {d.transactions_id != null && d.purchase_account != null && <> · <button type="button" className="text-blue-600 hover:underline" onClick={() => link(d.purchase_account!, d.transactions_id!)}>the purchase</button></>}
            </p>
            {d.note && <p className="text-xs text-slate-500">{d.note}</p>}
            {d.settled_on && <p className="text-xs text-slate-600">Settled {fmtDate(d.settled_on)}{settledText(d.settled_how, d.settled_note) && ` · ${settledText(d.settled_how, d.settled_note)}`}</p>}
          </div>
          <div className="shrink-0 text-right">
            <p className={`text-sm font-semibold ${open ? 'text-slate-800' : 'text-slate-400'}`}>{fmtCur(d.left, d.currency)}</p>
            <p className="text-xs text-slate-500">{d.status === 'settled' ? 'not repaid' : 'still owed'}</p>
          </div>
        </div>
        <div className="h-1.5 rounded bg-slate-100 overflow-hidden" title={`${fmtCur(d.received, d.currency)} of ${fmtCur(d.total, d.currency)}`}>
          <div className="h-full bg-green-500" style={{ width: `${Math.min(100, d.received / d.total * 100)}%` }} />
        </div>
        <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setView(view === 'entries' ? '' : 'entries')}>
          {fmtCur(d.received, d.currency)} of {fmtCur(d.total, d.currency)} received{d.entries.length ? `, ${d.entries.length} ${d.entries.length === 1 ? 'repayment' : 'repayments'}` : ''}
        </button>
        {view === 'entries' && d.entries.length > 0 && (
          <ul className="text-xs divide-y divide-slate-100">
            {d.entries.map(e => (
              <li key={e.id} className="py-1 flex gap-2">
                <button type="button" className="shrink-0 text-blue-600 hover:underline" onClick={() => link(e.accounts_id, e.id)}>{fmtDate(e.date)}</button>
                <span className="flex-1 min-w-0 truncate text-slate-600">{e.description || e.payee}</span>
                <span className="shrink-0">{fmtCur(e.amount, d.currency)}</span>
                <button type="button" className="shrink-0 text-slate-400 hover:text-red-600" disabled={notThis.isPending} title="This is not a repayment of it; the transaction stays" onClick={() => notThis.mutate(e.id)}>Not this</button>
              </li>
            ))}
          </ul>
        )}
        {view === 'add' ? <AddRepayment d={d} onDone={() => setView('')} />
          : view === 'settle' ? <SettleForm left={d.left} currency={d.currency} incoming action="Settle" busy={settle.isPending} onDone={s => settle.mutate(s)} onCancel={() => setView('')} />
          : view === 'delete' ? (
            <div className="flex items-center gap-2 flex-wrap text-xs text-slate-600">Take it off the list? No transaction is deleted.
              <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>Delete</Button>
              <Button size="sm" variant="secondary" onClick={() => setView('')}>Cancel</Button>
            </div>
          ) : (
            <div className="flex gap-2 flex-wrap">
              {open && <Button size="sm" variant="secondary" onClick={() => setView('add')}>Add a repayment</Button>}
              {open && <Button size="sm" variant="secondary" onClick={() => setView('settle')}>Settle</Button>}
              {d.status === 'settled' && <Button size="sm" variant="secondary" disabled={reopen.isPending} onClick={() => reopen.mutate()}>Open it again</Button>}
              <Button size="sm" variant="ghost" onClick={() => setView('edit')}>Edit</Button>
              <Button size="sm" variant="ghost" onClick={() => setView('delete')}>Delete</Button>
            </div>
          )}
        {error != null && <p role="alert" className="text-xs text-red-600">{errMsg(error, 'That did not work.')}</p>}
        {view === 'edit' && <OwedModal id={d.id} currency={d.currency} onClose={() => setView('')} start={{ title: d.title, payees_id: String(d.payees_id), amount: String(d.amount),
          repayments: String(d.repayments), every: d.every, first_due: d.first_due, note: d.note ?? '' }} />}
      </CardBody>
    </Card>
  )
}

export function OwedTab() {
  const { data = [], isLoading, error } = useQuery({ queryKey: ['owed'], queryFn: getOwed })
  const [adding, setAdding] = useState(false)
  const [showDone, setShowDone] = useState(false)
  if (isLoading) return <div className="flex justify-center py-8"><Spinner /></div>
  if (error) return <p role="alert" className="text-sm text-red-600">{errMsg(error, 'Could not read the list.')}</p>
  const open = data.filter(d => d.status === 'open'), done = data.filter(d => d.status !== 'open')
  // one line per person and currency
  const owes = new Map<string, { payee: string; currency: string; left: number }>()
  for (const d of open) {
    const k = `${d.payees_id}-${d.currency}`, x = owes.get(k)
    owes.set(k, { payee: d.payee, currency: d.currency, left: (x?.left ?? 0) + d.left })
  }
  return (
    <div className="space-y-3 max-w-2xl">
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs text-slate-500">What others are to pay you back. From a purchase: open it in the Cash Register and choose <i>Owed to me</i>. A repayment more than 10 days late is an alert on the Dashboard.</p>
        <Button size="sm" className="shrink-0" onClick={() => setAdding(true)}><Plus size={13} /> Add</Button>
      </div>
      {owes.size > 0 && (
        <div className="flex gap-2 flex-wrap text-sm">
          {[...owes.entries()].map(([k, o]) => <span key={k} className="rounded-md bg-slate-100 text-slate-700 px-2.5 py-1">{o.payee}: <b>{fmtCur(o.left, o.currency)}</b></span>)}
        </div>
      )}
      {open.length ? open.map(d => <Debt key={d.id} d={d} />) : (
        <div className="text-center text-slate-400 py-12"><HandCoins size={36} className="mx-auto mb-3 opacity-30" /><p className="text-sm">Nobody owes you anything here.</p></div>
      )}
      {done.length > 0 && <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setShowDone(v => !v)}>{showDone ? 'Hide' : 'Show'} paid back and settled ({done.length})</button>}
      {showDone && done.map(d => <Debt key={d.id} d={d} />)}
      {adding && <OwedModal start={{}} onClose={() => setAdding(false)} />}
    </div>
  )
}
