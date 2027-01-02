import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query'
import Plot from '@/components/Plot'
import Notice from '@/components/Notice'
import { Button, Select, Spinner, Tooltip } from '@/components/ui'
import { useTheme } from '@/lib/themeContext'
import { usePersist } from '@/lib/hooks'
import { fmtEur, fmtPct, fmtDate, plotLayout, plotAxis } from '@/lib/utils'
import { getYearReview, generateYearReview, type YearReview, type YearReviewFigures, type YearReviewPart } from '@/lib/api'
import { useSearchParams } from 'react-router-dom'
import YearReviewDetails from '@/components/YearReviewDetails'

// Reports → Year in Review: the year's figures (the same queries as the other Reports tabs) and the AI's summary of them.
// Server side: ai/annual_summary.py and /api/reports/year-review. The AI can be re-run at any time, since statements,
// dividends and prices for a year keep arriving in January; the tab says when the figures changed since the text was written.

const POLL_MS = 20_000

const signed = (v: number | null | undefined) => v == null ? '—' : `${v >= 0 ? '+' : '−'}${fmtEur(Math.abs(v))}`
const tone = (v: number | null | undefined, goodWhenUp = true) =>
  v == null || Math.abs(v) < 0.005 ? '' : (v > 0) === goodWhenUp ? 'text-green-700' : 'text-red-600'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const monthLabel = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(2, 4)}`

// onOpen: a click opens what is behind the figure
function Kpi({ label, value, sub, tip, color, onOpen }: { label: string; value: string; sub?: React.ReactNode; tip?: string; color?: string; onOpen?: () => void }) {
  const box = 'bg-slate-50 rounded-lg p-3 text-left w-full h-full'
  const inside = <>
    <p className="text-xs text-slate-500 mb-1">{tip
      ? <span onClick={e => { if (window.matchMedia('(hover: none)').matches) e.stopPropagation() }}><Tooltip text={tip}>{label}</Tooltip></span>   // on a touch screen a tap here shows the explanation, not the details
      : label}</p>
    <p className={`text-base font-bold tabular-nums ${color ?? ''}`}>{value}</p>
    {sub && <div className="text-xs text-slate-400 mt-0.5">{sub}</div>}
  </>
  return onOpen
    ? <div role="button" tabIndex={0} aria-label={`${label}: ${value}. Show the details`} onClick={onOpen} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}
        className={`${box} cursor-pointer border border-transparent hover:border-blue-300 focus-visible:border-blue-400 outline-none transition-colors`}>{inside}</div>
    : <div className={box}>{inside}</div>
}

const PENSION_TIP = 'What your pension accounts gained or lost: the change in their value, plus what was paid out to your bank account, less what you paid in from it. Tax or fees withheld from a payout have a figure of their own. Savings accounts are not here: money put aside is in Saved.'
const WITHHELD_TIP = 'Tax or fees taken off a pension payout before it reached your bank account: what the pension paid out, less what you received.'
// The pension without what was withheld from a payout, which is shown next to it
const pensionOwn = (nw: YearReviewFigures['net_worth']) => nw.pension_result == null ? undefined : nw.pension_result + (nw.pension_withheld ?? 0)
const ASSETS_TIP = 'The change in value of property, vehicles and other assets, without what you paid for them or received for them from your accounts.'
const MOVED_TIP = "Transfers between the preset's accounts and accounts outside it: + came in, − went out. Within the preset (cash to a brokerage, say) a transfer changes nothing."
const REST_TIP = "What no other figure covers. It can include: currency moves on foreign money, stock options exercised, shares moved in or out, broker fees and interest, purchases paid in another year, and entries without a category. Click to see which."

const PART_TITLE: Record<YearReviewPart, string> = {
  net_worth: 'Net worth', income: 'Income', expense: 'Spending', tax: 'Tax', saved: 'Saved', investments: 'Investment result',
  pension: 'Pension', assets: 'Property & other assets', moved: 'Moved from or to other accounts', rest: 'Other changes',
}

function partText(part: YearReviewPart, f: YearReviewFigures): { title: string; value: string; about?: string } {
  const nw = f.net_worth, cf = f.cash_flow
  const value: Record<YearReviewPart, string> = {
    net_worth: fmtEur(nw.end), income: fmtEur(cf.income + cf.interest), expense: fmtEur(cf.expense), tax: fmtEur(cf.tax), saved: signed(cf.net),
    investments: signed(f.investments.result), pension: signed(nw.pension_result), assets: signed(nw.assets_result), moved: signed(nw.moved_in), rest: signed(nw.rest),
  }
  return { title: `${PART_TITLE[part]} ${f.partial ? `to ${fmtDate(f.end)}` : `in ${f.year}`}`, value: value[part],
    about: part === 'pension' && (nw.pension_withheld ?? 0) >= 0.005 ? `With the ${fmtEur(nw.pension_withheld ?? 0)} withheld from the payout.` : part === 'rest' ? 'What no other figure covers, taken apart.' : f.partial && ['income', 'expense', 'tax', 'saved'].includes(part) ? `Compared with the same days of ${f.year - 1}.` : undefined }
}

function Section({ title, tip, children }: { title: string; tip?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold text-slate-700">{tip ? <Tooltip text={tip}>{title}</Tooltip> : title}</h3>
      {children}
    </div>
  )
}

// ── The AI's text ─────────────────────────────────────────────────────────────
function AiSummary({ data, onRun, starting, scopeLabel }: { data: YearReview; onRun: () => void; starting: boolean; scopeLabel?: string }) {
  const { year, summary, running_since, last_error, figures } = data
  const running = !!running_since || starting
  const yearDone = !figures.partial
  // Only accounts that count in this year: one added to the preset with later entries changes nothing here
  const added = summary?.accounts_added ?? [], removed = summary?.accounts_removed ?? []
  const presetChange = [
    added.length ? `Written before ${added.join(', ')} ${added.length > 1 ? 'were' : 'was'} added to this preset.` : '',
    removed.length ? `Written when ${removed.join(', ')} ${removed.length > 1 ? 'were' : 'was'} still in this preset.` : '',
  ].filter(Boolean).join(' ')
  return (
    <div className="rounded-lg border border-violet-200 bg-violet-50/40 p-4 space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <h3 className="text-sm font-semibold text-violet-900">🤖 AI summary of {year}{scopeLabel ? ` — ${scopeLabel}` : ''}</h3>
        {summary?.generated_at && !running && (
          <span className="text-xs text-slate-500">
            written {fmtDate(summary.generated_at)} {summary.generated_at.slice(11, 16)}
            {summary.written_partial && summary.written_to ? `, from figures to ${fmtDate(summary.written_to)}` : ''}
          </span>
        )}
        <div className="ml-auto">
          <Tooltip text={summary
            ? 'Write the text again from today\'s figures — for statements, transactions, dividends or prices that came in after it was written. The new text replaces this one.'
            : 'Ask the AI to write the summary of this year from the figures below.'}>
            <Button size="sm" variant={summary ? 'secondary' : 'primary'} onClick={onRun} disabled={running}>
              {running ? 'Writing…' : summary ? '↻ Re-run AI' : '✨ Write AI summary'}
            </Button>
          </Tooltip>
        </div>
      </div>

      {running && (
        <div className="flex items-start gap-2 text-sm text-violet-900 bg-white/70 rounded p-3">
          <Spinner />
          <div>
            The AI is writing the {year} review{running_since ? ` — started at ${running_since.slice(11, 16)}` : ''}.
            <span className="text-slate-500"> With the local model this can take up to half an hour; you can leave this page and come back.
              {summary ? ' The text below stays until the new one is ready.' : ''}</span>
          </div>
        </div>
      )}

      {last_error && !running && (
        <Notice level="critical">The last run did not finish: {last_error}</Notice>
      )}

      {summary && !running && presetChange && (
        <Notice>{presetChange} Re-run AI to write the text for the accounts the preset has now.</Notice>
      )}
      {summary && !running && !presetChange && summary.changed.length > 0 && (
        <Notice>
          Since this was written, the {summary.changed.join(', ')} figure{summary.changed.length > 1 ? 's have' : ' has'} changed
          — late statements, transactions, dividends or prices. Re-run AI to bring the text up to date.
        </Notice>
      )}
      {summary && !running && yearDone && summary.written_partial && summary.changed.length === 0 && (
        <p className="text-xs text-slate-500">Written while {year} was still running. Re-run AI for a text about the whole year.</p>
      )}

      {summary
        ? <div className="text-sm text-slate-700 leading-relaxed whitespace-pre-line">{summary.text}</div>
        : !running && (
          <p className="text-sm text-slate-500">
            No AI summary of {year} yet. {figures.partial
              ? `${year} is still running — a summary written now covers it to date, and you can re-run it once the year is over.`
              : scopeLabel
                ? 'Write one now. Each Account Preset keeps its own summary; in January the scheduler writes the one for every account, and those of the presets that had one the year before.'
                : 'Write one now, or let the scheduler do it in January (Tools → Scheduled Tasks → Annual AI Summary).'}
          </p>
        )}
      <p className="text-[11px] text-slate-400">
        Written by the AI from the figures on this page only. Check anything important against them — the figures below are worked out, the text is not.
      </p>
    </div>
  )
}

// ── Figures ───────────────────────────────────────────────────────────────────
function Figures({ f, isDark, onOpen }: { f: YearReviewFigures; isDark: boolean; onOpen: (part: YearReviewPart) => void }) {
  const nw = f.net_worth, cf = f.cash_flow, inv = f.investments, p = f.prev
  const toLabel = f.partial ? ` to ${fmtDate(f.end)}` : ''
  const prevLabel = p ? `${p.year}${f.partial ? ' (same days)' : ''}` : ''
  const vsPrev = (now: number, before: number | null | undefined, goodWhenUp = true) => {
    if (before == null || Math.abs(before) < 0.5) return null
    const d = now - before
    return <span className={tone(d, goodWhenUp)}>{signed(d)} vs {prevLabel}</span>
  }
  const ax = (o: Record<string, unknown> = {}) => plotAxis(isDark, o)
  const shown = (...v: (number | undefined)[]) => v.some(x => x != null && Math.abs(x) >= 0.005)
  // Money the cash accounts got from (+) or paid into (−) the pension or an asset, next to what its value did
  const partSub = (value?: number, received?: number) => received && Math.abs(received) >= 0.005
    ? <>Value {signed(value)} · {received > 0 ? 'you received' : 'you paid in'} {fmtEur(Math.abs(received))}</> : null

  return (
    <div className="space-y-6">
      {/* Headline */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi onOpen={() => onOpen('net_worth')} label={`Net worth${f.partial ? ` on ${fmtDate(f.end)}` : ' at year end'}`} value={fmtEur(nw.end)}
          sub={nw.change != null && <span className={tone(nw.change)}>{signed(nw.change)} in the year</span>}
          tip="Net worth as in Reports → Net Worth: cash, investments, pension & savings and assets, less debts." />
        <Kpi onOpen={() => onOpen('income')} label={`Income${toLabel}`} value={fmtEur(cf.income + cf.interest)}
          sub={vsPrev(cf.income + cf.interest, p ? p.income + p.interest : null)}
          tip="Income and interest in your cash accounts, as Reports → Income & Expense." />
        <Kpi onOpen={() => onOpen('expense')} label={`Spending${toLabel}`} value={fmtEur(cf.expense)}
          sub={vsPrev(cf.expense, p?.expense, false)}
          tip="Expense categories from your cash accounts, as Reports → Income & Expense. Tax is shown separately." />
        <Kpi onOpen={() => onOpen('tax')} label={`Tax${toLabel}`} value={fmtEur(cf.tax)}
          sub={vsPrev(cf.tax, p?.tax, false)}
          tip="Tax categories from your cash accounts, as Reports → Income & Expense." />
      </div>

      {/* What the change in net worth is made of: these tiles add up to it */}
      <Section title={nw.change != null ? `What made the ${signed(nw.change)} change in net worth` : 'What changed'}
        tip={nw.change != null ? 'These figures add up to the change in net worth over the year. Income, spending and tax are inside Saved. Click a figure to see what is behind it.' : undefined}>
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-3">
        <Kpi onOpen={() => onOpen('saved')} label={`Saved${toLabel}`} value={signed(cf.net)} color={tone(cf.net)}
          sub={<>{cf.savings_rate != null ? `${fmtPct(cf.savings_rate)} of income` : ''}{p?.savings_rate != null && cf.savings_rate != null ? ` · ${fmtPct(p.savings_rate)} in ${prevLabel}` : ''}</>}
          tip="Income and interest less spending and tax, from your cash and savings accounts (as Reports → Income & Expense). Transfers between your own accounts, to a savings account for example, are left out." />
        <Kpi onOpen={() => onOpen('investments')} label={`Investment result${toLabel}`} value={signed(inv.result)} color={tone(inv.result)}
          sub={vsPrev(inv.result, p?.investment_result)}
          tip="The year's P&L of all investments, as the YTD of Reports → Inv. Performance: price moves, currency and income received, after buying and selling." />
        {nw.change != null && <>
          {shown(pensionOwn(nw), nw.pension_value_change) && (
            <Kpi onOpen={() => onOpen('pension')} label="Pension" value={signed(pensionOwn(nw))} color={tone(pensionOwn(nw))}
              sub={shown(nw.pension_added) ? <>{shown(nw.pension_growth) ? `Growth ${signed(nw.pension_growth)} · paid in` : 'Paid in'} {fmtEur(nw.pension_added ?? 0)}</> : partSub(nw.pension_value_change, nw.pension_received)} tip={PENSION_TIP} />)}
          {shown(nw.pension_withheld) && (
            <Kpi onOpen={() => onOpen('pension')} label="Withheld from the pension payout" value={signed(-(nw.pension_withheld ?? 0))} color={tone(-(nw.pension_withheld ?? 0))}
              sub={<>of {fmtEur(nw.pension_paid_out ?? 0)} paid out</>} tip={WITHHELD_TIP} />)}
          {shown(nw.assets_result, nw.assets_value_change) && (
            <Kpi onOpen={() => onOpen('assets')} label="Property & other assets" value={signed(nw.assets_result)} color={tone(nw.assets_result)}
              sub={partSub(nw.assets_value_change, nw.assets_received)} tip={ASSETS_TIP} />)}
          {shown(nw.moved_in) && (
            <Kpi onOpen={() => onOpen('moved')} label={(nw.moved_in ?? 0) < 0 ? 'Moved out to other accounts' : 'Moved in from other accounts'} value={signed(nw.moved_in)} color={tone(nw.moved_in)} tip={MOVED_TIP} />)}
          {shown(nw.rest) && <Kpi onOpen={() => onOpen('rest')} label="Other changes" value={signed(nw.rest)} color={tone(nw.rest)} tip={REST_TIP} />}
        </>}
        </div>
      </Section>

      {/* Net worth through the year */}
      {nw.series.length > 1 && (
        <Section title="Net worth through the year" tip="Net worth at each month end, starting from the last day of the year before (Dec of the year before).">
          <Plot
            data={[
              { x: nw.series.map(s => monthLabel(s.period)), y: nw.series.map(s => s.net_worth), type: 'scatter', mode: 'lines+markers', name: 'Net worth',
                line: { color: '#2563eb', width: 2.5 }, hovertemplate: '%{x}<br>€%{y:,.0f}<extra></extra>' },
              { x: nw.series.map(s => monthLabel(s.period)), y: nw.series.map(s => s.investments), type: 'scatter', mode: 'lines', name: 'Investments',
                line: { color: '#16a34a', width: 1.5, dash: 'dot' }, hovertemplate: '%{x}<br>€%{y:,.0f}<extra>Investments</extra>' },
              { x: nw.series.map(s => monthLabel(s.period)), y: nw.series.map(s => s.cash), type: 'scatter', mode: 'lines', name: 'Cash',
                line: { color: '#0891b2', width: 1.5, dash: 'dot' }, hovertemplate: '%{x}<br>€%{y:,.0f}<extra>Cash</extra>' },
            ]}
            layout={{ height: 300, margin: { t: 10, r: 10, b: 40, l: 70 }, xaxis: ax(), yaxis: ax({ tickprefix: '€', tickformat: ',.0f' }),
              legend: { orientation: 'h' as const, y: -0.2 }, hovermode: 'x unified' as const, ...plotLayout(isDark) }}
            config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }}
          />
          {nw.change != null && nw.investment_result != null && (
            <table className="text-sm w-full max-w-lg">
              <tbody>
                <tr><td className="py-1 text-slate-500">Net worth at the start of {f.year}</td><td className="py-1 text-right tabular-nums">{fmtEur(nw.start)}</td></tr>
                <tr><td className="py-1 text-slate-500"><Tooltip text="As the KPI above: the year's investment P&L.">+ Investment result</Tooltip></td>
                  <td className={`py-1 text-right tabular-nums ${tone(nw.investment_result)}`}>{signed(nw.investment_result)}</td></tr>
                {nw.saved != null ? <>
                  <tr><td className="py-1 text-slate-500"><Tooltip text="As the Saved KPI: income and interest less spending and tax, in your cash accounts.">+ Saved</Tooltip></td>
                    <td className={`py-1 text-right tabular-nums ${tone(nw.saved)}`}>{signed(nw.saved)}</td></tr>
                  {([['Pension', pensionOwn(nw), PENSION_TIP], ['Withheld from the pension payout', -(nw.pension_withheld ?? 0), WITHHELD_TIP], ['Property & other assets', nw.assets_result, ASSETS_TIP],
                     ['Moved in from / out to other accounts', nw.moved_in, MOVED_TIP], ['Other changes', nw.rest, REST_TIP]] as [string, number | undefined, string][])
                    .filter(([, v]) => shown(v)).map(([label, v, tip]) => (
                      <tr key={label}><td className="py-1 text-slate-500"><Tooltip text={tip}>+ {label}</Tooltip></td>
                        <td className={`py-1 text-right tabular-nums ${tone(v)}`}>{signed(v)}</td></tr>))}
                </> : (
                <tr><td className="py-1 text-slate-500"><Tooltip text="Everything that is not the investment result: money saved or spent, changes in asset values, pension and debts.">+ Everything else (saving, spending, assets, debts)</Tooltip></td>
                  <td className={`py-1 text-right tabular-nums ${tone(nw.other_change)}`}>{signed(nw.other_change)}</td></tr>)}
                <tr className="border-t border-slate-200 font-semibold"><td className="py-1">= Net worth{f.partial ? ` on ${fmtDate(f.end)}` : ` at the end of ${f.year}`}</td>
                  <td className="py-1 text-right tabular-nums">{fmtEur(nw.end)}</td></tr>
              </tbody>
            </table>
          )}
        </Section>
      )}

      {/* Money in and out */}
      <Section title="Money in and out, month by month" tip="Income (with interest) and spending (with tax) from your cash accounts; the line is what was left.">
        <Plot
          data={[
            { x: cf.monthly.map(m => monthLabel(m.month)), y: cf.monthly.map(m => m.income), type: 'bar', name: 'Income', marker: { color: '#16a34a' },
              hovertemplate: '€%{y:,.0f}<extra>Income</extra>' },
            { x: cf.monthly.map(m => monthLabel(m.month)), y: cf.monthly.map(m => -m.expense), type: 'bar', name: 'Spending & tax', marker: { color: '#dc2626' },
              hovertemplate: '€%{y:,.0f}<extra>Spending & tax</extra>' },
            { x: cf.monthly.map(m => monthLabel(m.month)), y: cf.monthly.map(m => m.net), type: 'scatter', mode: 'lines+markers', name: 'Saved',
              line: { color: '#2563eb', width: 2 }, hovertemplate: '€%{y:,.0f}<extra>Saved</extra>' },
          ]}
          layout={{ barmode: 'relative' as const, height: 300, margin: { t: 10, r: 10, b: 40, l: 70 }, xaxis: ax({ type: 'category' }),
            yaxis: ax({ tickprefix: '€', tickformat: ',.0f' }), legend: { orientation: 'h' as const, y: -0.2 }, hovermode: 'x unified' as const, ...plotLayout(isDark) }}
          config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }}
        />
      </Section>

      {/* This year against the year before */}
      {p && (
        <Section title={`${f.year} against ${prevLabel}`}
          tip={f.partial ? `${f.year} is still running, so it is compared with the same days of ${p.year} (to ${fmtDate(p.end)}).` : undefined}>
          <div className="overflow-x-auto">
            <table className="text-sm md:min-w-[28rem]">
              <thead>
                <tr className="text-xs text-slate-500 border-b border-slate-200">
                  <th className="text-left py-1.5 pr-6 font-medium"></th>
                  <th className="text-right py-1.5 px-3 font-medium">{f.year}{f.partial ? ' to date' : ''}</th>
                  <th className="text-right py-1.5 px-3 font-medium">{prevLabel}</th>
                  <th className="text-right py-1.5 pl-3 font-medium">Change</th>
                </tr>
              </thead>
              <tbody>
                {([
                  ['Income', cf.income, p.income, true],
                  ['Interest', cf.interest, p.interest, true],
                  ['Spending', cf.expense, p.expense, false],
                  ['Tax', cf.tax, p.tax, false],
                  ['Saved', cf.net, p.net, true],
                  ['Investment result', inv.result, p.investment_result, true],
                  ['Dividends & interest from investments', inv.dividends, p.dividends, true],
                  ['Net worth change', nw.change, p.net_worth_change, true],
                ] as [string, number | null, number | null, boolean][]).map(([label, a, b, up]) => (
                  <tr key={label} className="border-b border-slate-100">
                    <td className="py-1.5 pr-6 text-slate-600">{label}</td>
                    <td className="py-1.5 px-3 text-right tabular-nums">{fmtEur(a)}</td>
                    <td className="py-1.5 px-3 text-right tabular-nums text-slate-500">{fmtEur(b)}</td>
                    <td className={`py-1.5 pl-3 text-right tabular-nums ${a != null && b != null ? tone(a - b, up) : ''}`}>{a != null && b != null ? signed(a - b) : '—'}</td>
                  </tr>
                ))}
                <tr>
                  <td className="py-1.5 pr-6 text-slate-600">Savings rate</td>
                  <td className="py-1.5 px-3 text-right tabular-nums">{fmtPct(cf.savings_rate)}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums text-slate-500">{fmtPct(p.savings_rate)}</td>
                  <td className={`py-1.5 pl-3 text-right tabular-nums ${cf.savings_rate != null && p.savings_rate != null ? tone(cf.savings_rate - p.savings_rate) : ''}`}>
                    {cf.savings_rate != null && p.savings_rate != null ? `${cf.savings_rate - p.savings_rate >= 0 ? '+' : '−'}${Math.abs(cf.savings_rate - p.savings_rate).toFixed(1)} pts` : '—'}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </Section>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Spending */}
        <Section title="Largest spending categories" tip={`Top-level categories, as Reports → Budget & Spending.${p ? ` Compared with ${prevLabel}.` : ''}`}>
          {f.categories.top.length === 0 ? <p className="text-sm text-slate-400">No spending recorded.</p> : (
            <table className="text-sm w-full">
              <thead>
                <tr className="text-xs text-slate-500 border-b border-slate-200">
                  <th className="text-left py-1.5 font-medium">Category</th>
                  <th className="text-right py-1.5 px-2 font-medium">{f.year}</th>
                  {p && <th className="text-right py-1.5 px-2 font-medium">{p.year}</th>}
                  {p && <th className="text-right py-1.5 font-medium">Change</th>}
                </tr>
              </thead>
              <tbody>
                {f.categories.top.map(c => (
                  <tr key={c.category} className="border-b border-slate-100">
                    <td className="py-1.5 text-slate-600">{c.category}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums">{fmtEur(c.total)}</td>
                    {p && <td className="py-1.5 px-2 text-right tabular-nums text-slate-500">{fmtEur(c.prev_total)}</td>}
                    {p && <td className={`py-1.5 text-right tabular-nums ${tone(c.change, false)}`}>{signed(c.change)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {p && f.categories.changes.length > 0 && (
            <p className="text-xs text-slate-500">
              Biggest changes: {f.categories.changes.slice(0, 4).map(c => `${c.category} ${signed(c.change)}`).join(' · ')}
            </p>
          )}
        </Section>

        {/* Investments */}
        <Section title="Investments" tip="Per security, the year's P&L as in Reports → Inv. Performance (YTD).">
          <div className="grid grid-cols-3 gap-2">
            <Kpi label="Of which realised" value={signed(inv.realized)} color={tone(inv.realized)} tip="Gains and losses locked in by selling during the year." />
            <Kpi label="Of which currency" value={signed(inv.fx)} color={tone(inv.fx)} tip="The part of the result that came from exchange-rate moves." />
            <Kpi label="Dividends & interest" value={fmtEur(inv.dividends)} tip="Dividends and interest received in investment accounts (part of the result)." />
          </div>
          {[['Best', inv.best], ['Worst', inv.worst]].map(([label, rows]) => (rows as { name: string; pnl: number }[]).length > 0 && (
            <div key={label as string}>
              <p className="text-xs font-medium text-slate-500 mt-2 mb-1">{label as string}</p>
              <table className="text-sm w-full">
                <tbody>
                  {(rows as { name: string; pnl: number }[]).map(r => (
                    <tr key={r.name} className="border-b border-slate-100">
                      <td className="py-1 pr-2 text-slate-600 truncate w-full max-w-0" title={r.name}>{r.name}</td>
                      <td className={`py-1 text-right tabular-nums ${tone(r.pnl)}`}>{signed(r.pnl)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </Section>
      </div>

      {f.plan.total > 0 && (
        <Section title="Plan" tip={`Steps of your Plan due in ${f.year}.`}>
          <p className="text-sm text-slate-600">
            {f.plan.total} step{f.plan.total === 1 ? '' : 's'} due in {f.year}: <span className="text-green-700">{f.plan.done} done</span>
            {f.plan.skipped > 0 && <>, {f.plan.skipped} skipped</>}
            {f.plan.open > 0 && <>, <span className="text-amber-700">{f.plan.open} still open</span></>}.
          </p>
        </Section>
      )}
    </div>
  )
}

// accountIds: the Account Preset chosen above the tab (undefined = Full Portfolio); presetName labels its summary.
export default function YearInReview({ accountIds, presetName }: { accountIds?: number[]; presetName?: string }) {
  const { isDark } = useTheme()
  const qc = useQueryClient()
  // The year last looked at comes back next time (also after a reload)
  const [savedYear, setSavedYear] = usePersist<number | null>('year_review_year', null)
  const [chosenYear, setYearState] = useState<number | undefined>(savedYear ?? undefined)
  const [refreshing, setRefreshing] = useState(false)
  // The figure whose details are open is in the address, so Back from an entry opened from them returns to them
  const [params, setParams] = useSearchParams()
  // A link to a year (?year=2026, from the January notice) goes before the remembered one, until another is chosen here
  const linkedYear = /^\d{4}$/.test(params.get('year') ?? '') ? Number(params.get('year')) : undefined
  const year = linkedYear ?? chosenYear
  useEffect(() => { if (linkedYear !== undefined) setSavedYear(linkedYear) }, [linkedYear])   // eslint-disable-line react-hooks/exhaustive-deps
  const setYear = (y: number | undefined) => {
    setYearState(y)
    setSavedYear(y ?? null)
    if (linkedYear !== undefined) setParams(prev => { const n = new URLSearchParams(prev); n.delete('year'); return n }, { replace: true })
  }
  const asked = params.get('figure') as YearReviewPart | null
  const part = asked && asked in PART_TITLE ? asked : null
  const openPart = (p: YearReviewPart | null) => setParams(prev => { const n = new URLSearchParams(prev); if (p) n.set('figure', p); else n.delete('figure'); return n }, { replace: true })
  const idsKey = accountIds?.length ? [...accountIds].sort((a, b) => a - b).join(',') : 'all'
  const scopeLabel = accountIds?.length ? (presetName || 'chosen accounts') : undefined
  const queryKey = ['year-review', year ?? 'default', idsKey]

  const { data, isLoading, isFetching, isPlaceholderData, error } = useQuery({
    queryKey,
    queryFn: async () => {
      try {
        return await getYearReview(year, false, accountIds, presetName)
      } catch (e) {
        // A remembered year Oikos no longer offers (data removed, say): back to the default year
        if (year !== undefined && (savedYear === year || linkedYear === year)) setYear(undefined)
        throw e
      }
    },
    placeholderData: keepPreviousData,
    refetchInterval: q => (q.state.data as YearReview | undefined)?.running_since ? POLL_MS : false,
  })
  // Refresh figures: the same year worked out again now (not the copy from the last few minutes), put in place of the cached one —
  // so the figures on screen stay until the new ones are in.
  const refresh = async () => {
    setRefreshing(true)
    try { qc.setQueryData(queryKey, await getYearReview(year, true, accountIds, presetName)) }
    finally { setRefreshing(false) }
  }

  const run = useMutation({
    mutationFn: (y: number) => generateYearReview(y, accountIds, presetName),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['year-review'] }),
  })

  if (isLoading) return <div className="flex items-center gap-2 text-sm text-slate-500 py-6"><Spinner /> Working out the year's figures…</div>
  // Another year or Account Preset chosen: the previous one's figures are only a placeholder until the new ones arrive, so they are
  // not shown (they read as the new year's).
  const switching = isPlaceholderData
  const shownYear = year ?? data?.year     // no year chosen yet: the default one the server picked
  if (error || !data) return <p className="text-sm text-red-600">The Year in Review could not be loaded{error instanceof Error ? `: ${error.message}` : ''}.</p>

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3 flex-wrap">
        <Select className="w-32 text-sm" value={String(shownYear)} onChange={e => setYear(Number(e.target.value))}>
          {data.years.map(y => <option key={y} value={y}>{y}{data.with_summary.includes(y) ? ' 🤖' : ''}</option>)}
        </Select>
        <span className="text-xs text-slate-500">
          {scopeLabel ? <>Accounts of <b>{scopeLabel}</b> only.</> : 'Every account.'}
          {!switching && data.figures.partial && <> {data.year} is still running — figures to {fmtDate(data.figures.end)}.</>}
        </span>
        {(refreshing || (isFetching && !switching)) && <Spinner />}
        <Tooltip text="Work the figures out again now, rather than use the copy from the last few minutes.">
          <button className="no-print ml-auto text-xs text-blue-600 hover:underline" onClick={() => { void refresh() }} disabled={isFetching || refreshing}>↻ Refresh figures</button>
        </Tooltip>
      </div>

      {switching
        ? <div className="flex items-center gap-2 text-sm text-slate-500 py-6"><Spinner /> Working out the figures of {shownYear}…</div>
        : <>
          <AiSummary data={data} onRun={() => run.mutate(data.year)} starting={run.isPending} scopeLabel={scopeLabel} />
          {run.isError && <p className="text-sm text-red-600">Could not start the AI: {run.error instanceof Error ? run.error.message : 'error'}</p>}

          <Figures f={data.figures} isDark={isDark} onOpen={openPart} />
          {part && <YearReviewDetails key={`${part}-${data.year}`} year={data.year} part={part} {...partText(part, data.figures)} accountsKey={data.figures.accounts_key || undefined} onClose={() => openPart(null)} />}
        </>}
    </div>
  )
}
