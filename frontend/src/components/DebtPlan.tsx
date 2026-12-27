import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plus, Trash2 } from 'lucide-react'
import MoneyInput from '@/components/MoneyInput'
import Notice from '@/components/Notice'
import Plot from '@/components/Plot'
import { Button, Card, CardBody, Spinner, Tooltip } from '@/components/ui'
import { getDebts } from '@/lib/api'
import { payOff, type Debt, type Plan, type Strategy } from '@/lib/debtPlan'
import { usePersist } from '@/lib/hooks'
import { useExporting } from '@/lib/exportTable'
import { useTheme } from '@/lib/themeContext'
import { fmtEur, plotLayout, toLocalISODate } from '@/lib/utils'

// Which of several debts to pay first. The debts come from the loans and cards; what is typed over them, and the ones added by hand, are kept as a preference.
type Edit = { balance?: string; rate?: string; payment?: string; off?: boolean }
type Own = { id: string; name: string }
const STRATEGIES: { key: Strategy; label: string; tip: string; color: string }[] = [
  { key: 'rate', label: 'Highest rate first', tip: 'Everything spare goes to the debt with the highest interest rate. This costs the least interest.', color: '#16a34a' },
  { key: 'balance', label: 'Smallest balance first', tip: 'Everything spare goes to the smallest debt, so the first ones are gone sooner. It can cost more interest.', color: '#2563eb' },
  { key: 'minimum', label: 'Own payments only', tip: 'Each debt gets only its own monthly payment: nothing extra, and a cleared debt\'s payment is not moved to the next one.', color: '#94a3b8' },
]
const num = (s: string | undefined) => { const v = parseFloat((s ?? '').replace(',', '.')); return Number.isFinite(v) && v >= 0 ? v : 0 }
const monthIn = (n: number) => { const d = new Date(); return toLocalISODate(new Date(d.getFullYear(), d.getMonth() + n, 1)) }
const monthName = (n: number | null) => n == null ? 'Never' : new Date(`${monthIn(n)}T00:00`).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
const span = (n: number | null) => n == null ? 'the payments do not cover the interest' : n < 12 ? `${n} month${n === 1 ? '' : 's'}` : `${Math.floor(n / 12)} y ${n % 12} m`

export default function DebtPlan() {
  const { isDark } = useTheme()
  const exporting = useExporting()           // Export to Excel reads text, not what is typed in a field
  const { data = [], isLoading } = useQuery({ queryKey: ['debts'], queryFn: getDebts })
  const [edits, setEdits] = usePersist<Record<string, Edit>>('debt_plan_edits', {})
  const [own, setOwn] = usePersist<Own[]>('debt_plan_own', [])
  const [extra, setExtra] = usePersist('debt_plan_extra', '100')

  const rows = useMemo(() => [
    ...data.map(d => ({ id: `a${d.accounts_id}`, name: d.name, kind: d.type, own: false, base: { balance: String(d.balance_eur), rate: d.rate_pct == null ? '' : String(d.rate_pct), payment: d.payment_eur == null ? '' : String(d.payment_eur) } })),
    ...own.map(o => ({ id: o.id, name: o.name, kind: 'Added by you', own: true, base: { balance: '', rate: '', payment: '' } })),
  ].map(r => ({ ...r, ...r.base, ...edits[r.id], off: edits[r.id]?.off ?? false })), [data, own, edits])
  const debts: Debt[] = useMemo(() => rows.filter(r => !r.off && num(r.balance) > 0).map(r => ({ id: r.id, name: r.name, balance: num(r.balance), rate: num(r.rate), payment: num(r.payment) })), [rows])
  const spare = num(extra)
  const plans = useMemo(() => Object.fromEntries(STRATEGIES.map(s => [s.key, payOff(debts, spare, s.key)])) as Record<Strategy, Plan>, [debts, spare])

  const edit = (id: string, v: Edit) => setEdits({ ...edits, [id]: { ...edits[id], ...v } })
  const reset = (id: string) => { setEdits(Object.fromEntries(Object.entries(edits).filter(([k]) => k !== id))) }
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  const incomplete = rows.filter(r => !r.off && num(r.balance) > 0 && (r.rate === '' || !num(r.payment)))
  const best = plans.rate, small = plans.balance
  // a debt that is never cleared would stretch the chart over decades: it is drawn as far as the others go, and at least ten years
  const shownMonths = Math.max(...STRATEGIES.map(s => plans[s.key].months ?? 120)) + 1
  const nameOf = (id: string) => debts.find(d => d.id === id)?.name ?? ''
  const cell = (r: typeof rows[number], k: 'balance' | 'rate' | 'payment', label: string) => (
    <td className="px-2 py-1.5 text-right">
      {exporting ? (r[k] === '' ? '' : num(r[k])) : <MoneyInput aria-label={`${label} of ${r.name}`} value={r[k] === '' ? null : num(r[k])} trim={k === 'rate'} onChange={v => edit(r.id, { [k]: v == null ? '' : String(v) })} disabled={r.off}
        className="w-28 ml-auto text-right tabular-nums px-2 py-1 disabled:opacity-40" />}
    </td>
  )
  return (
    <div className="space-y-4">
      <Card><CardBody>
        <div className="overflow-x-auto" data-sheet="Debts">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide"><tr>
              <th className="px-3 py-2 text-left">Debt</th><th className="px-3 py-2 text-left">From</th><th className="px-3 py-2 text-right">Owed (€)</th><th className="px-3 py-2 text-right">Rate (% a year)</th>
              <th className="px-3 py-2 text-right"><Tooltip text="What you pay on it every month whatever happens: a loan's instalment, or a card's minimum payment. It is kept the same until the debt is cleared.">Monthly payment (€)</Tooltip></th><th />
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(r => (
                <tr key={r.id} className={r.off ? 'text-slate-400' : ''}>
                  <td className="px-3 py-1.5"><label className="flex items-center gap-2"><input type="checkbox" checked={!r.off} onChange={e => edit(r.id, { off: !e.target.checked })} />
                    {r.own && !exporting ? <input aria-label="Name of the debt" value={r.name} onChange={e => setOwn(own.map(o => o.id === r.id ? { ...o, name: e.target.value } : o))} className="rounded border border-slate-300 bg-transparent px-2 py-1 text-sm" /> : r.name}</label></td>
                  <td className="px-3 py-1.5 text-xs text-slate-500">{r.kind}</td>
                  {cell(r, 'balance', 'Owed')}{cell(r, 'rate', 'Rate')}{cell(r, 'payment', 'Monthly payment')}
                  <td className="px-2 py-1.5 text-right whitespace-nowrap">
                    {r.own ? <button aria-label={`Remove ${r.name}`} className="p-1 text-slate-400 hover:text-red-600" onClick={() => { setOwn(own.filter(o => o.id !== r.id)); reset(r.id) }}><Trash2 size={13} /></button>
                      : (['balance', 'rate', 'payment'] as const).some(k => edits[r.id]?.[k] != null) && <button className="text-xs text-blue-600 hover:underline" onClick={() => reset(r.id)} title="Back to the account's own figures">Reset</button>}
                  </td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-400">No active loan or credit card owes anything. You can add a debt by hand.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center gap-4 mt-3">
          <Button size="sm" variant="secondary" onClick={() => setOwn([...own, { id: `m${crypto.getRandomValues(new Uint32Array(1))[0]}`, name: 'Another debt' }])}><Plus size={13} /> Add a debt</Button>
          <label className="flex items-center gap-2 text-sm text-slate-600">Extra every month (€)<MoneyInput className="w-28 text-right" value={extra === '' ? null : num(extra)} onChange={v => setExtra(v == null ? '' : String(v))} /></label>
        </div>
        {incomplete.length > 0 && <Notice className="mt-3">Fill in the rate and the monthly payment of {incomplete.map(r => r.name).join(', ')}: a missing one counts as 0. A card you pay in full every month costs no interest and can be unticked.</Notice>}
      </CardBody></Card>

      {debts.length > 0 && <>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {STRATEGIES.map(s => (
            <div key={s.key} className="rounded-lg bg-slate-50 p-3 border-l-4" style={{ borderColor: s.color }}>
              <p className="text-xs text-slate-500"><Tooltip text={s.tip}>{s.label}</Tooltip></p>
              <p className="text-base font-bold" data-kpi>{monthName(plans[s.key].months)}</p>
              <p className="text-xs text-slate-500">{span(plans[s.key].months)}</p>
              <p className="text-xs text-slate-600 mt-1">{plans[s.key].months == null ? 'Interest keeps growing' : <>Interest {fmtEur(plans[s.key].interest)}</>}</p>
            </div>
          ))}
        </div>
        {best.months != null && <p className="text-sm text-slate-700">
          {debts.length > 1 ? <>Pay the extra to <b>{nameOf(debts.reduce((a, d) => d.rate > a.rate || (d.rate === a.rate && d.balance < a.balance) ? d : a).id)}</b> first. </> : null}
          {small.months != null && small.interest - best.interest >= 1 ? <>Paying the highest rate first saves {fmtEur(small.interest - best.interest)} of interest against the smallest balance first. </> : debts.length > 1 ? 'Both orders cost about the same here. ' : null}
          {plans.minimum.months != null && plans.minimum.interest - best.interest >= 1 && <>Against your own payments only, it saves {fmtEur(plans.minimum.interest - best.interest)} and {span(plans.minimum.months - best.months)}.</>}
        </p>}
        <Card><CardBody>
          <Plot data={STRATEGIES.map(s => ({ type: 'scatter', mode: 'lines', name: s.label, x: plans[s.key].series.slice(0, shownMonths).map((_, i) => monthIn(i)), y: plans[s.key].series.slice(0, shownMonths), line: { color: s.color, dash: s.key === 'minimum' ? 'dash' : 'solid' }, hovertemplate: '%{x|%b %Y}: €%{y:,.2f}<extra></extra>' }))}
            layout={{ height: 300, margin: { t: 10, r: 10, b: 50, l: 70 }, xaxis: { type: 'date' }, yaxis: { tickprefix: '€', tickformat: ',.0f', rangemode: 'tozero' }, legend: { orientation: 'h', y: -0.2 }, ...plotLayout(isDark) }}
            config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
          <div className="overflow-x-auto mt-3" data-sheet="Debt-free dates">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide"><tr><th className="px-3 py-2 text-left">Cleared in</th>{STRATEGIES.map(s => <th key={s.key} className="px-3 py-2 text-left">{s.label}</th>)}</tr></thead>
              <tbody className="divide-y divide-slate-100">
                {best.order.map(id => <tr key={id}><td className="px-3 py-1.5">{nameOf(id)}</td>{STRATEGIES.map(s => <td key={s.key} className="px-3 py-1.5 tabular-nums">{monthName(plans[s.key].payoff[id] ?? null)}</td>)}</tr>)}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-400 mt-2">An estimate: interest is charged monthly at a twelfth of the yearly rate, the rates and payments stay the same, and nothing new is borrowed. Check early-repayment fees with the lender.</p>
        </CardBody></Card>
      </>}
    </div>
  )
}
