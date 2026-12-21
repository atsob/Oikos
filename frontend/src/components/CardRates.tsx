import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { X, Trash2, Pencil } from 'lucide-react'
import { Button, Input, Spinner } from '@/components/ui'
import { useEscapeKey } from '@/lib/uiHooks'
import { fmtDate } from '@/lib/utils'
import { getCardRates, saveCardRate, deleteCardRate, type CardRate } from '@/lib/api'

// A credit card's interest rates, as the bank's rate sheet gives them, kept as a history (one row per date they apply from).
// Opened from Static Data → Accounts → % on a credit card, and from Reports → Credit Cards. Server: database/card_interest.py.

type Form = { id?: number; effective_from: string; purchase_rate_pct: string; cash_rate_pct: string; levy_pct: string
  late_surcharge_pct: string; min_payment_pct: string; min_payment_amount: string; notes: string }

const today = () => new Date().toISOString().slice(0, 10)
const EMPTY: Form = { effective_from: '', purchase_rate_pct: '', cash_rate_pct: '', levy_pct: '0.60', late_surcharge_pct: '2.5',
  min_payment_pct: '', min_payment_amount: '', notes: '' }
const s = (v: number | null | undefined) => v == null ? '' : String(v)
const pct = (v: number | null | undefined) => v == null ? '—' : `${Number(v).toFixed(2)}%`

export default function CardRatesModal({ account, onClose }: { account: { id: number; name: string }; onClose: () => void }) {
  useEscapeKey(onClose)
  const qc = useQueryClient()
  const { data: rates = [], isLoading } = useQuery({ queryKey: ['card-rates', account.id], queryFn: () => getCardRates(account.id) })
  const [form, setForm] = useState<Form | null>(null)
  const [error, setError] = useState('')
  const refresh = () => { qc.invalidateQueries({ queryKey: ['card-rates', account.id] }); qc.invalidateQueries({ queryKey: ['credit-cards'] }) }
  const save = useMutation({
    mutationFn: (f: Form) => saveCardRate({ ...f, accounts_id: account.id }),
    onSuccess: () => { setForm(null); setError(''); refresh() },
    onError: (e: unknown) => setError((e as { response?: { data?: { detail?: string } } }).response?.data?.detail || 'Could not save.'),
  })
  const del = useMutation({ mutationFn: (id: number) => deleteCardRate(id), onSuccess: refresh })
  const edit = (r: CardRate) => setForm({ id: r.id, effective_from: r.effective_from, purchase_rate_pct: s(r.purchase_rate_pct),
    cash_rate_pct: s(r.cash_rate_pct), levy_pct: s(r.levy_pct), late_surcharge_pct: s(r.late_surcharge_pct),
    min_payment_pct: s(r.min_payment_pct), min_payment_amount: s(r.min_payment_amount), notes: r.notes ?? '' })
  const latest = rates[0]
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm(f => f && { ...f, [k]: e.target.value })
  const field = (label: string, k: keyof Form, hint?: string, type = 'number') => (
    <label className="block">
      <span className="text-xs font-medium text-slate-600">{label}</span>
      <Input type={type} step="any" value={form?.[k] ?? ''} onChange={set(k)} className="mt-0.5" />
      {hint && <span className="text-[11px] text-slate-500">{hint}</span>}
    </label>
  )

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[92dvh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold">Interest rates — {account.name}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>
        <div className="px-5 py-4 space-y-3 text-sm">
          <p className="text-xs text-slate-500">
            The nominal annual rates from the bank's rate sheet. The levy (Greece: N. 128/75, 0.60%) is added on top, and the
            late-payment surcharge is added when less than the minimum is paid by the due date. Reports → Credit Cards works out
            what a statement would cost if it were not paid in full.
          </p>
          {isLoading ? <Spinner size={16} /> : rates.length === 0 ? (
            <p className="text-slate-500">No rates yet.</p>
          ) : (
            <table className="w-full text-xs">
              <thead><tr className="text-left text-slate-500 border-b border-slate-200">
                <th className="py-1 pr-2">From</th><th className="py-1 px-2 text-right">Purchases</th><th className="py-1 px-2 text-right">Cash</th>
                <th className="py-1 px-2 text-right">Levy</th><th className="py-1 px-2 text-right">Late +</th><th className="py-1 px-2 text-right">Minimum</th><th />
              </tr></thead>
              <tbody>
                {rates.map(r => (
                  <tr key={r.id} className="border-b border-slate-100">
                    <td className="py-1 pr-2">{fmtDate(r.effective_from)}{r.notes ? <div className="text-[11px] text-slate-500">{r.notes}</div> : null}</td>
                    <td className="py-1 px-2 text-right tabular-nums">{pct(r.purchase_rate_pct)}</td>
                    <td className="py-1 px-2 text-right tabular-nums">{pct(r.cash_rate_pct)}</td>
                    <td className="py-1 px-2 text-right tabular-nums">{pct(r.levy_pct)}</td>
                    <td className="py-1 px-2 text-right tabular-nums">{Number(r.late_surcharge_pct).toFixed(2)} pts</td>
                    <td className="py-1 px-2 text-right tabular-nums">
                      {r.min_payment_pct == null && r.min_payment_amount == null ? '—'
                        : `${r.min_payment_pct != null ? `${r.min_payment_pct}%` : ''}${r.min_payment_pct != null && r.min_payment_amount != null ? ', at least ' : ''}${r.min_payment_amount != null ? `€${r.min_payment_amount}` : ''}`}
                    </td>
                    <td className="py-1 pl-2 text-right whitespace-nowrap">
                      <button onClick={() => edit(r)} className="text-blue-500 hover:text-blue-700 p-1" title="Edit"><Pencil size={13} /></button>
                      <button onClick={() => { if (confirm('Delete this rate?')) del.mutate(r.id) }} className="text-red-400 hover:text-red-600 p-1" title="Delete"><Trash2 size={13} /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {form ? (
            <div className="border border-slate-200 rounded-lg p-3 space-y-2">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {field('Applies from', 'effective_from', undefined, 'date')}
                {field('Purchases, % a year', 'purchase_rate_pct', 'Required')}
                {field('Cash withdrawals, % a year', 'cash_rate_pct')}
                {field('Levy, %', 'levy_pct', 'Greece: 0.60')}
                {field('Late surcharge, points', 'late_surcharge_pct', 'Alpha Bank: 2.5')}
                {field('Minimum payment, %', 'min_payment_pct', 'From the card terms')}
                {field('Minimum payment, at least €', 'min_payment_amount')}
              </div>
              {field('Notes', 'notes', "The product's name on the rate sheet, say", 'text')}
              {error && <p className="text-xs text-red-600">{error}</p>}
              <div className="flex gap-2">
                <Button size="sm" onClick={() => save.mutate(form)} disabled={save.isPending || !form.effective_from || !form.purchase_rate_pct}>Save</Button>
                <Button size="sm" variant="secondary" onClick={() => { setForm(null); setError('') }}>Cancel</Button>
              </div>
            </div>
          ) : (
            <Button size="sm" onClick={() => setForm(latest
              ? { ...EMPTY, effective_from: today(), purchase_rate_pct: s(latest.purchase_rate_pct), cash_rate_pct: s(latest.cash_rate_pct),
                  levy_pct: s(latest.levy_pct), late_surcharge_pct: s(latest.late_surcharge_pct), min_payment_pct: s(latest.min_payment_pct),
                  min_payment_amount: s(latest.min_payment_amount), notes: latest.notes ?? '' }
              : { ...EMPTY, effective_from: today() })}>
              {latest ? 'New rate from a date…' : 'Add the rates…'}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
