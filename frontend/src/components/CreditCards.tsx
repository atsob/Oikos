import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { X } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Spinner, Tooltip } from '@/components/ui'
import { useEscapeKey } from '@/lib/uiHooks'
import { fmtEur, fmtDate } from '@/lib/utils'
import { getCreditCards, markInterestChecked, unmarkInterestChecked, dismissCardRecommendation, type CreditCardRow, type CardScenario, type InterestCheck, type CardRecommendation } from '@/lib/api'
import CardRatesModal from '@/components/CardRates'

// Reports → Credit Cards: each card's rates, what its current statement would cost if it were not paid in full — worked out
// both ways, interest from the statement date and from each purchase date, since card terms differ — the interest and fees
// actually charged, and recommendations. Server: database/card_interest.py (/api/reports/credit-cards).

const PLAN_LABEL: Record<CardScenario['plan'], string> = {
  'In full': 'Pay in full', Minimum: 'Pay the minimum', Half: 'Pay half', Nothing: 'Pay nothing (late)',
}
const LEVEL: Record<string, string> = {
  ok: 'border-green-200 bg-green-50 text-green-800', info: 'border-sky-200 bg-sky-50 text-sky-900',
  warning: 'border-amber-200 bg-amber-50 text-amber-900', critical: 'border-red-200 bg-red-50 text-red-800',
}
const ICON: Record<string, string> = { ok: '✅', info: '💡', warning: '⚠️', critical: '🚨' }
const pct = (v: number | null | undefined) => v == null ? '—' : `${v.toFixed(2)}%`
const money = (v: number) => (v === 0 ? '—' : fmtEur(v))

function Section({ title, tip, children }: { title: string; tip?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold text-slate-700">{tip ? <Tooltip text={tip}>{title}</Tooltip> : title}</h3>
      {children}
    </section>
  )
}

function Statement({ c, onRates }: { c: CreditCardRow; onRates: () => void }) {
  const st = c.statement
  if (!st) return <p className="text-xs text-slate-500">No statement day set (Static Data → Accounts), so its statements cannot be worked out.</p>
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-600">
        {st.issued ? <>Statement of <b>{fmtDate(st.statement_date)}</b>: <b>{fmtEur(st.owed)}</b></>
          : <>Next statement on <b>{fmtDate(st.statement_date)}</b>, so far <b>{fmtEur(st.owed)}</b></>}
        {st.due_date ? <>, due <b>{fmtDate(st.due_date)}</b>{c.pay_from ? <> from {c.pay_from}</> : null}</>
          : <> — due date not known (no card-payment template): about 20 days after the statement is assumed</>}
        {st.minimum != null && <>; minimum {fmtEur(st.minimum)}</>}.
        {st.pay_from_short && <span className="text-red-700 font-medium"> {c.pay_from} has {fmtEur(c.pay_from_balance ?? 0)} today
          {st.pay_from_needs != null && st.pay_from_needs - st.owed >= 0.01 ? `, and ${fmtEur(st.pay_from_needs)} of card statements to pay by then` : ''}.</span>}
      </p>
      {!c.rate ? (
        <p className="text-xs text-slate-500">No interest rate for this card yet. <button className="text-blue-600 hover:underline" onClick={onRates}>Add its rates</button> to see what not paying it in full would cost.</p>
      ) : st.owed < 0.01 ? (
        <p className="text-xs text-slate-500">Nothing owed on it.</p>
      ) : (
        <div className="overflow-x-auto"><table className="w-full text-xs md:table-fixed md:min-w-[52rem]"><colgroup className="hidden md:table-column-group">{[24, 11, 11, 22, 11, 11, 10].map((w, i) => <col key={i} style={{ width: `${w}%` }} />)}</colgroup>
          <thead><tr className="text-slate-500 border-b border-slate-200">
            <th className="py-1 pr-3 text-left font-medium">If you…</th>
            <th className="py-1 px-2 text-right font-medium">Paid</th>
            <th className="py-1 px-2 text-right font-medium">Left unpaid</th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Interest on what is left unpaid after the due date, from the statement date to the next statement.">Interest, from the statement date</Tooltip></th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Interest on each purchase from its own date, on the whole statement up to the due date, and on what is left unpaid after it up to the next statement.">Interest, from each purchase date</Tooltip></th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="The same unpaid balance carried for a whole year at the card's rate (and the late surcharge, when late).">For a year</Tooltip></th>
            <th className="hidden md:table-cell" />
          </tr></thead>
          <tbody>
            {c.scenarios.map(s => (
              <tr key={s.plan} className="border-b border-slate-100">
                <td className="py-1 pr-3">{PLAN_LABEL[s.plan]}{s.late && <span className="ml-1 text-[11px] text-red-600">late: +{c.rate!.late.toFixed(2)} pts</span>}</td>
                <td className="py-1 px-2 text-right tabular-nums">{fmtEur(s.paid)}</td>
                <td className="py-1 px-2 text-right tabular-nums">{money(s.unpaid)}</td>
                <td className={`py-1 px-2 text-right tabular-nums ${s.from_statement ? 'text-red-700' : 'text-green-700'}`}>{s.from_statement ? fmtEur(s.from_statement) : 'none'}</td>
                <td className={`py-1 px-2 text-right tabular-nums ${s.from_purchase ? 'text-red-700' : 'text-green-700'}`}>{s.from_purchase ? fmtEur(s.from_purchase) : 'none'}</td>
                <td className="py-1 px-2 text-right tabular-nums text-slate-500">{money(s.per_year)}</td>
                <td className="hidden md:table-cell" />
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {!!st.withdrawn && c.rate && (
        <p className="text-xs text-amber-800">Cash withdrawn on this statement: {fmtEur(st.withdrawn)}. It bears {pct(c.rate.cash != null ? c.rate.cash + c.rate.levy : null)} from the day it was taken,
          about {fmtEur(c.scenarios[0]?.cash_interest ?? 0)} to the due date, even when the statement is paid in full.</p>
      )}
    </div>
  )
}

const VERDICT: Record<InterestCheck['verdict'], { label: string; cls: string }> = {
  matches: { label: 'As expected', cls: 'text-green-700' },
  lower: { label: 'Less than expected', cls: 'text-sky-700' },
  higher: { label: 'More than expected', cls: 'text-red-700 font-semibold' },
  not_expected: { label: 'Not expected', cls: 'text-red-700 font-semibold' },
  no_rate: { label: 'No rate set', cls: 'text-slate-500' },
}

function why(x: InterestCheck): string {
  if (x.verdict === 'no_rate') return "The card has no interest rate in Oikos, so the charge cannot be checked."
  const paid = `Statement of ${fmtDate(x.previous_statement)}: ${fmtEur(x.owed ?? 0)}, ${fmtEur(x.paid_by_due ?? 0)} paid by ${fmtDate(x.due_date)}`
    + (x.last_payment ? ` (last on ${fmtDate(x.last_payment)})` : '') + '.'
  const parts = [paid]
  if (x.verdict === 'not_expected') {
    parts.push(x.paid_on_due_day
      ? 'Paid in full on the due date itself: the bank may have credited the payment a day later, or its due date was earlier than the one Oikos assumes. Worth asking for it back.'
      : 'Paid in full by the due date and no cash withdrawn, so no interest was due. Check the due date and when the payment reached the card.')
  } else if (x.verdict === 'matches') {
    parts.push(`Matches the interest counted ${x.basis === 'statement' ? 'from the statement date' : 'from each purchase date'}.`)
  } else if (x.verdict === 'higher') {
    parts.push(`About ${fmtEur(x.difference ?? 0)} more than the closer estimate. Ask the bank how it was worked out; a payment recorded in Oikos on another date, or a rate that changed, can explain it.`)
  } else if (x.verdict === 'lower') {
    parts.push('Less than both estimates: a lower rate then, or a payment that reached the card earlier.')
  }
  if (x.late) parts.push(`Less than the minimum was paid by the due date: the late surcharge (+${x.rate?.late.toFixed(2)} pts) is included.`)
  if (x.cash_withdrawn) parts.push(`Cash withdrawn in the cycle: ${fmtEur(x.cash_withdrawn)}, about ${fmtEur(x.cash_interest ?? 0)} of the interest.`)
  if (x.rate_assumed && x.rate) parts.push(`No rate entered for then: the first one entered (from ${fmtDate(x.rate.effective_from)}) is used.`)
  return parts.join(' ')
}

const regLink = (accountId: number, txId: number) => `/register?accountsId=${accountId}&transactionId=${txId}&from=report`

function ChargesModal({ card, kind, onClose }: { card: CreditCardRow; kind: 'interest' | 'fees'; onClose: () => void }) {
  useEscapeKey(onClose)
  const navigate = useNavigate()
  const items = (card.charges ?? []).filter(c => c.kind === kind)
  const total = items.reduce((a, c) => a + c.amount, 0)
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[92dvh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold">{kind === 'interest' ? 'Interest' : 'Fees'}, last 12 months — {card.name}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>
        <div className="px-5 py-4">
          {items.length === 0 ? <p className="text-sm text-slate-500">None.</p> : (
            <table className="w-full text-xs">
              <thead><tr className="text-slate-500 border-b border-slate-200">
                <th className="py-1 pr-2 text-left font-medium">Date</th><th className="py-1 px-2 text-left font-medium">Description</th>
                <th className="py-1 px-2 text-left font-medium">Category</th><th className="py-1 pl-2 text-right font-medium">Amount</th>
              </tr></thead>
              <tbody>
                {items.map(c => (
                  <tr key={`${c.id}-${c.kind}`} className="border-b border-slate-100 cursor-pointer hover:bg-slate-50" title="Open in the Cash Register"
                    onClick={() => navigate(regLink(card.id, c.id))}>
                    <td className="py-1 pr-2 whitespace-nowrap text-blue-600">{fmtDate(c.date)}</td>
                    <td className="py-1 px-2">{c.payee || c.description || '—'}{c.payee && c.description ? <div className="text-[11px] text-slate-500">{c.description}</div> : null}</td>
                    <td className="py-1 px-2 text-slate-500">{c.category}</td>
                    <td className="py-1 pl-2 text-right tabular-nums">{fmtEur(c.amount)}</td>
                  </tr>
                ))}
                <tr><td colSpan={3} className="py-1 pr-2 font-medium">Total</td><td className="py-1 pl-2 text-right tabular-nums font-medium">{fmtEur(total)}</td></tr>
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  )
}

function InterestChecks({ checks }: { checks: InterestCheck[] }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: ['credit-cards'] })
  const mark = useMutation({ mutationFn: ({ id, note }: { id: number; note: string }) => markInterestChecked(id, note), onSuccess: refresh })
  const unmark = useMutation({ mutationFn: (id: number) => unmarkInterestChecked(id), onSuccess: refresh })
  const ask = (x: InterestCheck) => {
    const note = window.prompt('Checked with the bank? A short note (refunded, bank confirmed, my payment was late…):', x.checked?.note ?? '')
    if (note !== null) mark.mutate({ id: x.transaction_id, note })
  }
  if (!checks.length) return <p className="text-xs text-slate-500">No interest charged on any card in the last 24 months.</p>
  return (
    <div className="overflow-x-auto"><table className="w-full text-xs md:table-fixed md:min-w-[52rem]"><colgroup className="hidden md:table-column-group">{[9, 26, 11, 11, 11, 11, 21].map((w, i) => <col key={i} style={{ width: `${w}%` }} />)}</colgroup>
      <thead><tr className="text-slate-500 border-b border-slate-200">
        <th className="py-1 pr-3 text-left font-medium">Charged</th>
        <th className="py-1 px-2 text-left font-medium">Card</th>
        <th className="py-1 px-2 text-right font-medium">Charged</th>
        <th className="py-1 px-2 text-right font-medium"><Tooltip text="What was left unpaid at the due date, for the whole cycle since the previous statement.">From the statement date</Tooltip></th>
        <th className="py-1 px-2 text-right font-medium"><Tooltip text="The previous statement's purchases from their own dates, the balance owed day by day as payments came in, and the cycle's new purchases from their dates.">From each purchase date</Tooltip></th>
        <th className="py-1 px-2 text-left font-medium">Check</th>
        <th className="py-1 pl-2 text-left font-medium">Why</th>
      </tr></thead>
      <tbody>
        {checks.map(x => (
          <tr key={x.transaction_id} className="border-b border-slate-100 align-top">
            <td className="py-1 pr-3 whitespace-nowrap">
              <button className="text-blue-600 hover:underline" title="Open in the Cash Register" onClick={() => navigate(regLink(x.card_id, x.transaction_id))}>{fmtDate(x.date)}</button>
            </td>
            <td className="py-1 px-2">{x.card}</td>
            <td className="py-1 px-2 text-right tabular-nums">{fmtEur(x.actual)}</td>
            <td className={`py-1 px-2 text-right tabular-nums ${x.basis === 'statement' ? 'font-semibold' : ''}`}>{x.from_statement != null ? fmtEur(x.from_statement) : '—'}</td>
            <td className={`py-1 px-2 text-right tabular-nums ${x.basis === 'purchase' ? 'font-semibold' : ''}`}>{x.from_purchase != null ? fmtEur(x.from_purchase) : '—'}</td>
            <td className="py-1 px-2">
              <div className={x.checked ? 'text-slate-500' : VERDICT[x.verdict].cls}>{VERDICT[x.verdict].label}</div>
              {x.checked ? (
                <div className="text-[11px] text-green-700">✓ Checked {fmtDate(x.checked.at.slice(0, 10))}{' '}
                  <button className="no-print text-blue-600 hover:underline" onClick={() => unmark.mutate(x.transaction_id)}>undo</button>
                </div>
              ) : x.verdict !== 'matches' && (
                <button className="no-print text-[11px] text-blue-600 hover:underline" onClick={() => ask(x)}>Mark as checked…</button>
              )}
            </td>
            <td className="py-1 pl-2 text-slate-600">
              {x.checked?.note && <div className="text-green-800 font-medium">Your note: {x.checked.note}</div>}
              {why(x)}
            </td>
          </tr>
        ))}
      </tbody>
    </table></div>
  )
}

function Recommendations({ recs, dismissed }: { recs: CardRecommendation[]; dismissed: CardRecommendation[] }) {
  const qc = useQueryClient()
  const [showDismissed, setShowDismissed] = useState(false)
  const dismiss = useMutation({
    mutationFn: ({ key, on }: { key: string; on: boolean }) => dismissCardRecommendation(key, on),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['credit-cards'] }),
  })
  const box = (r: CardRecommendation, i: number, gone: boolean) => (
    <div key={r.key ?? i} className={`border rounded-lg px-3 py-2 text-sm ${gone ? 'border-slate-200 bg-slate-50 text-slate-500' : LEVEL[r.level]}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="font-medium">{ICON[r.level]} {r.title}{r.saving ? <span className="ml-2 text-xs font-normal">saves about {fmtEur(r.saving)} a year</span> : null}</div>
        {r.dismissible && r.key && (
          <button className="no-print shrink-0 text-xs text-slate-500 hover:text-slate-800 hover:underline"
            title={gone ? 'Show it among the recommendations again' : 'Hide it until its figure changes'}
            onClick={() => dismiss.mutate({ key: r.key!, on: !gone })}>{gone ? 'Restore' : 'Dismiss'}</button>
        )}
      </div>
      <div className="text-xs mt-0.5">{r.detail}</div>
    </div>
  )
  return (
    <div className="space-y-2">
      {recs.map((r, i) => box(r, i, false))}
      {!recs.length && <p className="text-xs text-slate-500">Nothing to recommend.</p>}
      {dismissed.length > 0 && (
        <button className="no-print text-xs text-blue-600 hover:underline" onClick={() => setShowDismissed(v => !v)}>
          {showDismissed ? 'Hide' : 'Show'} {dismissed.length} dismissed
        </button>
      )}
      {showDismissed && dismissed.map((r, i) => box(r, i, true))}
    </div>
  )
}

export default function CreditCards() {
  const { data, isLoading, error } = useQuery({ queryKey: ['credit-cards'], queryFn: getCreditCards })
  const [rates, setRates] = useState<{ id: number; name: string } | null>(null)
  const [charges, setCharges] = useState<{ card: CreditCardRow; kind: 'interest' | 'fees' } | null>(null)
  if (isLoading) return <div className="flex items-center gap-2 text-sm text-slate-500 py-6"><Spinner /> Working out the cards…</div>
  if (error || !data) return <p className="text-sm text-red-600">Credit Cards could not be loaded.</p>
  if (!data.cards.length) return <p className="text-sm text-slate-500">No active credit card accounts.</p>
  const rated = data.cards.filter(c => c.rate)

  return (
    <div className="space-y-6">
      <p className="text-xs text-slate-500">
        A statement paid in full by its due date costs no interest. Below, what each card's current statement would cost if it
        were not, worked out both ways, since card terms differ: interest counted <b>from the statement date</b>, or <b>from each
        purchase date</b>. Check your card's terms for which applies. Rates come from Static Data → Accounts → %, or from the Rates button here.
      </p>

      <Section title="Recommendations">
        <Recommendations recs={data.recommendations} dismissed={data.dismissed_recommendations ?? []} />
      </Section>

      <Section title="Rates" tip="The rate in force today, with the levy added. Cheapest first.">
        <div className="overflow-x-auto"><table className="w-full text-xs md:table-fixed md:min-w-[52rem]"><colgroup className="hidden md:table-column-group">{[24, 11, 11, 11, 11, 11, 11, 10].map((w, i) => <col key={i} style={{ width: `${w}%` }} />)}</colgroup>
          <thead><tr className="text-slate-500 border-b border-slate-200">
            <th className="py-1 pr-3 text-left font-medium">Card</th>
            <th className="py-1 px-2 text-right font-medium">Purchases</th>
            <th className="py-1 px-2 text-right font-medium">Cash</th>
            <th className="py-1 px-2 text-right font-medium">Late +</th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Interest charged on the card in the last 12 months (categories with Interest in their name). Click it for the transactions.">Interest, 12 months</Tooltip></th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Bank charges on the card in the last 12 months: service charges, card subscriptions, fees. Click it for the transactions.">Fees, 12 months</Tooltip></th>
            <th className="py-1 px-2 text-right font-medium">Balance</th>
            <th className="py-1 pl-2" />
          </tr></thead>
          <tbody>
            {[...data.cards].sort((a, b) => (a.rate ? a.rate.purchase + a.rate.levy : 999) - (b.rate ? b.rate.purchase + b.rate.levy : 999)).map(c => (
              <tr key={c.id} className="border-b border-slate-100">
                <td className="py-1 pr-3">{c.name}{c.rate && <div className="text-[11px] text-slate-500">since {fmtDate(c.rate.effective_from)}</div>}</td>
                <td className="py-1 px-2 text-right tabular-nums">{c.rate ? pct(c.rate.purchase + c.rate.levy) : '—'}</td>
                <td className="py-1 px-2 text-right tabular-nums">{c.rate && c.rate.cash != null ? pct(c.rate.cash + c.rate.levy) : '—'}</td>
                <td className="py-1 px-2 text-right tabular-nums">{c.rate ? `${c.rate.late.toFixed(2)} pts` : '—'}</td>
                <td className={`py-1 px-2 text-right tabular-nums ${c.last_12m.interest ? 'text-red-700' : ''}`}>
                  {c.last_12m.interest ? <button className="hover:underline" title="Show the transactions" onClick={() => setCharges({ card: c, kind: 'interest' })}>{fmtEur(c.last_12m.interest)}</button> : '—'}
                </td>
                <td className="py-1 px-2 text-right tabular-nums">
                  {c.last_12m.fees ? <button className="hover:underline text-blue-700" title="Show the transactions" onClick={() => setCharges({ card: c, kind: 'fees' })}>{fmtEur(c.last_12m.fees)}</button> : '—'}
                </td>
                <td className="py-1 px-2 text-right tabular-nums">{fmtEur(c.balance)}</td>
                <td className="py-1 pl-2 text-right"><button className="no-print text-blue-600 hover:underline" onClick={() => setRates({ id: c.id, name: c.name })}>Rates…</button></td>
              </tr>
            ))}
          </tbody>
        </table></div>
        {rated.length === 0 && <p className="text-xs text-slate-500">No card has its rates yet.</p>}
      </Section>

      <Section title="Interest charged, checked" tip="Each interest charge of the last 24 months, against what the card's transactions and rates say it should have been, both ways. Within 10% (50 cents at least) counts as expected.">
        <InterestChecks checks={data.interest_checks ?? []} />
      </Section>

      <Section title="What the current statement would cost">
        <div className="space-y-5">
          {data.cards.map(c => (
            <div key={c.id} className="space-y-1">
              <h4 className="text-sm font-medium">{c.name}</h4>
              <Statement c={c} onRates={() => setRates({ id: c.id, name: c.name })} />
            </div>
          ))}
        </div>
      </Section>

      {rates && <CardRatesModal account={rates} onClose={() => setRates(null)} />}
      {charges && <ChargesModal card={charges.card} kind={charges.kind} onClose={() => setCharges(null)} />}
    </div>
  )
}
