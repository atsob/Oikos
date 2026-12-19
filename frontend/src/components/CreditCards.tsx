import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Spinner, Tooltip } from '@/components/ui'
import { fmtEur, fmtDate } from '@/lib/utils'
import { getCreditCards, type CreditCardRow, type CardScenario } from '@/lib/api'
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
        <table className="w-full text-xs max-w-3xl">
          <thead><tr className="text-slate-500 border-b border-slate-200">
            <th className="py-1 pr-3 text-left font-medium">If you…</th>
            <th className="py-1 px-2 text-right font-medium">Paid</th>
            <th className="py-1 px-2 text-right font-medium">Left unpaid</th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Interest on what is left unpaid after the due date, from the statement date to the next statement.">Interest, from the statement date</Tooltip></th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Interest on each purchase from its own date, on the whole statement up to the due date, and on what is left unpaid after it up to the next statement.">Interest, from each purchase date</Tooltip></th>
            <th className="py-1 pl-2 text-right font-medium"><Tooltip text="The same unpaid balance carried for a whole year at the card's rate (and the late surcharge, when late).">For a year</Tooltip></th>
          </tr></thead>
          <tbody>
            {c.scenarios.map(s => (
              <tr key={s.plan} className="border-b border-slate-100">
                <td className="py-1 pr-3">{PLAN_LABEL[s.plan]}{s.late && <span className="ml-1 text-[11px] text-red-600">late: +{c.rate!.late.toFixed(2)} pts</span>}</td>
                <td className="py-1 px-2 text-right tabular-nums">{fmtEur(s.paid)}</td>
                <td className="py-1 px-2 text-right tabular-nums">{money(s.unpaid)}</td>
                <td className={`py-1 px-2 text-right tabular-nums ${s.from_statement ? 'text-red-700' : 'text-green-700'}`}>{s.from_statement ? fmtEur(s.from_statement) : 'none'}</td>
                <td className={`py-1 px-2 text-right tabular-nums ${s.from_purchase ? 'text-red-700' : 'text-green-700'}`}>{s.from_purchase ? fmtEur(s.from_purchase) : 'none'}</td>
                <td className="py-1 pl-2 text-right tabular-nums text-slate-500">{money(s.per_year)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!!st.withdrawn && c.rate && (
        <p className="text-xs text-amber-800">Cash withdrawn on this statement: {fmtEur(st.withdrawn)}. It bears {pct(c.rate.cash != null ? c.rate.cash + c.rate.levy : null)} from the day it was taken,
          about {fmtEur(c.scenarios[0]?.cash_interest ?? 0)} to the due date, even when the statement is paid in full.</p>
      )}
    </div>
  )
}

export default function CreditCards() {
  const { data, isLoading, error } = useQuery({ queryKey: ['credit-cards'], queryFn: getCreditCards })
  const [rates, setRates] = useState<{ id: number; name: string } | null>(null)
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
        <div className="space-y-2">
          {data.recommendations.map((r, i) => (
            <div key={i} className={`border rounded-lg px-3 py-2 text-sm ${LEVEL[r.level]}`}>
              <div className="font-medium">{ICON[r.level]} {r.title}{r.saving ? <span className="ml-2 text-xs font-normal">saves about {fmtEur(r.saving)} a year</span> : null}</div>
              <div className="text-xs mt-0.5">{r.detail}</div>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Rates" tip="The rate in force today, with the levy added. Cheapest first.">
        <table className="w-full text-xs max-w-4xl">
          <thead><tr className="text-slate-500 border-b border-slate-200">
            <th className="py-1 pr-3 text-left font-medium">Card</th>
            <th className="py-1 px-2 text-right font-medium">Purchases</th>
            <th className="py-1 px-2 text-right font-medium">Cash</th>
            <th className="py-1 px-2 text-right font-medium">Late +</th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Interest charged on the card in the last 12 months (categories with Interest in their name).">Interest, 12 months</Tooltip></th>
            <th className="py-1 px-2 text-right font-medium"><Tooltip text="Bank charges on the card in the last 12 months: service charges, card subscriptions, fees.">Fees, 12 months</Tooltip></th>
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
                <td className={`py-1 px-2 text-right tabular-nums ${c.last_12m.interest ? 'text-red-700' : ''}`}>{money(c.last_12m.interest)}</td>
                <td className="py-1 px-2 text-right tabular-nums">{money(c.last_12m.fees)}</td>
                <td className="py-1 px-2 text-right tabular-nums">{fmtEur(c.balance)}</td>
                <td className="py-1 pl-2 text-right"><button className="no-print text-blue-600 hover:underline" onClick={() => setRates({ id: c.id, name: c.name })}>Rates…</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {rated.length === 0 && <p className="text-xs text-slate-500">No card has its rates yet.</p>}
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
    </div>
  )
}
