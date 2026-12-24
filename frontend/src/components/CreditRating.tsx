import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { AccountLink, ColHeader, CopyToExcelButton, Spinner } from '@/components/ui'
import { getCreditRating, type RatingLine } from '@/lib/api'
import { usePersist } from '@/lib/hooks'
import { useExporting } from '@/lib/exportTable'
import { useSortTable } from '@/lib/uiHooks'
import { fmtDate, fmtEur, fmtNum } from '@/lib/utils'

// Net Worth → Credit Rating: who stands behind what you own, and how they are rated. Server side: database/credit_rating.py.
const NONE = 'No rating'
const GOOD = new Set(['AAA', 'AA', 'A', 'BBB'])
const COLORS: Record<string, string> = { AAA: '#15803d', AA: '#22c55e', A: '#84cc16', BBB: '#eab308', BB: '#f97316', B: '#ef4444', 'CCC or lower': '#991b1b', [NONE]: '#94a3b8' }
const TH = 'px-3 py-2 text-left', THR = 'px-3 py-2 text-right', TD = 'px-3 py-1.5', TDR = 'px-3 py-1.5 text-right tabular-nums'
const HEAD = 'sticky top-0 z-10 bg-slate-50 text-xs text-slate-500 uppercase tracking-wide'

type Basis = 'firm-broker' | 'firm' | 'holder'
type Rated = { key: string; line: RatingLine; band: string; rating: string; by: string; name: string; holder: string; kind: string; value: number }

function rate(l: RatingLine, basis: Basis): Omit<Rated, 'key' | 'line' | 'holder' | 'kind' | 'value'> {
  const bank = { band: l.holder_rating?.band ?? NONE, rating: l.holder_rating?.rating ?? '—', by: l.own_by === 'bank' ? 'Bank or broker' : 'Broker', name: l.holder ?? '—' }
  if (basis === 'holder' || l.own_by === 'bank') return l.holder_rating ? bank : { ...bank, by: '—' }
  if (l.own) return { band: l.own.band, rating: l.own.rating, by: l.own_by === 'fund' ? 'Bonds in the fund' : 'Firm or issuer', name: l.own_name ?? '—' }
  // money lent to someone is not made safer by a well-rated broker, so bonds never fall back to it
  if (basis === 'firm-broker' && !l.strict && l.holder_rating) return bank
  return { band: NONE, rating: '—', by: '—', name: l.own_name ?? '—' }
}

/** How a left-out account is called in the breakdown that leads to Net Worth. */
function leftOutLabel(l: RatingLine): string {
  if (l.left_out === 'property') return ({ Vehicle: 'Vehicles', 'Real Estate': 'Real estate' } as Record<string, string>)[l.account_type] ?? 'Other assets'
  return ({ 'Credit Card': 'Credit cards', Loan: 'Loans', Liability: 'Other liabilities', Margin: 'Margin loans' } as Record<string, string>)[l.account_type]
    ?? `Overdrawn accounts (${l.account_type})`
}

function Kpi({ label, value, note, tone }: { label: string; value: string; note: string; tone: string }) {
  return (
    <div className="bg-white rounded-lg border border-slate-200 p-3">
      <p className="text-xs text-slate-500">{label}</p>
      <p className={`text-lg font-bold ${tone}`}>{value}</p>
      <p className="text-xs text-slate-400">{note}</p>
    </div>
  )
}

export default function CreditRating({ endDate, includes }: { endDate: string; includes: (accountId: number) => boolean }) {
  const exporting = useExporting()
  const [basis, setBasis] = usePersist<Basis>('nw_rating_basis', 'firm-broker')
  const [band, setBand] = useState<string | null>(null)
  const [holder, setHolder] = useState<string | null>(null)
  const { data, isLoading, error } = useQuery({ queryKey: ['credit-rating', endDate], queryFn: () => getCreditRating(endDate) })

  const { rows, leftOut } = useMemo(() => {
    const mine = (data?.lines ?? []).filter(l => includes(l.accounts_id))
    const left = new Map<string, number>()
    for (const l of mine) if (l.left_out) left.set(leftOutLabel(l), (left.get(leftOutLabel(l)) ?? 0) + l.value_eur)
    // one row per account, security and rating: a fund can hold two parts of the same rating
    const m = new Map<string, Rated>()
    for (const l of mine) {
      if (l.left_out) continue
      const r = rate(l, basis)
      const key = `${l.accounts_id}|${l.securities_id ?? ''}|${r.band}|${r.by}`
      const had = m.get(key)
      if (had) had.value += l.value_eur
      else m.set(key, { key, line: l, ...r, holder: l.holder ?? 'No institution', kind: l.kind, value: l.value_eur })
    }
    return { rows: [...m.values()], leftOut: [...left].map(([label, value]) => ({ label, value })).filter(x => Math.abs(x.value) >= 0.005).sort((a, b) => b.value - a.value) }
  }, [data, includes, basis])

  const total = rows.reduce((s, r) => s + r.value, 0)
  const share = (v: number) => total ? v / total * 100 : 0
  const bands = [...(data?.bands ?? []), NONE].map(b => ({ band: b, value: rows.filter(r => r.band === b && (!holder || r.holder === holder)).reduce((s, r) => s + r.value, 0) })).filter(b => b.value >= 0.005)
  const holders = useMemo(() => {
    const m = new Map<string, { name: string; rating: string; band: string; value: number }>()
    for (const r of rows) {
      if (band && r.band !== band) continue
      const h = m.get(r.holder) ?? { name: r.holder, rating: r.line.holder_rating?.rating ?? '—', band: r.line.holder_rating?.band ?? NONE, value: 0 }
      h.value += r.value; m.set(r.holder, h)
    }
    return [...m.values()].sort((a, b) => b.value - a.value)
  }, [rows, band])
  const order = [...(data?.bands ?? []), NONE]
  const shown = rows.filter(r => (!band || r.band === band) && (!holder || r.holder === holder))
    .map(r => ({ ...r, item: r.line.security ?? r.line.account, account: r.line.account, rank: order.indexOf(r.band) }))
  const { sorted, sortKey, sortDir, toggleSort } = useSortTable(shown, 'value', 'desc')

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (error || !data) return <p className="text-sm text-red-600">Could not load: {String((error as Error | null)?.message ?? 'no data')}</p>
  if (!rows.length) return <p className="text-sm text-slate-400 py-8 text-center">No accounts or investments with a value on this date.</p>

  const sum = (f: (r: Rated) => boolean) => rows.filter(f).reduce((s, r) => s + r.value, 0)
  const good = sum(r => GOOD.has(r.band)), none = sum(r => r.band === NONE), low = total - good - none
  const pct = (v: number) => `${fmtNum(share(v), 1)}%`
  const badge = (b: string, rating: string) => <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: COLORS[b] }} />{rating}</span>
  const pick = (chosen: boolean) => `cursor-pointer ${chosen ? 'bg-blue-50' : 'hover:bg-slate-50'}`
  const sortable = { currentKey: sortKey, currentDir: sortDir, onSort: toggleSort }

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 max-w-4xl">
        Who stands behind what you own on {fmtDate(data.as_of)}, and how they are rated: the bank for your accounts, the issuer for a bond, the company for a share, and the bonds
        inside a bond fund. The lowest of Moody's, S&amp;P and Fitch counts. A rating says how likely someone is to pay their debts; it does not say whether a share is a good investment.
      </p>
      <label className="inline-flex flex-col gap-0.5 text-xs text-slate-500">Rate investments by
        <select className="border border-slate-200 rounded px-2 py-1 bg-transparent text-sm max-w-full" value={basis} onChange={e => { setBasis(e.target.value as Basis); setBand(null) }}>
          <option value="firm-broker">Firm or issuer, else the broker</option>
          <option value="firm">Firm or issuer only</option>
          <option value="holder">Bank or broker only</option>
        </select>
      </label>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi label="Bank accounts and investments" value={fmtEur(total)} note="the 100% of this page" tone="text-blue-700" />
        <Kpi label="Investment grade" value={fmtEur(good)} note={`${pct(good)} · BBB- or better`} tone="text-green-700" />
        <Kpi label="Below investment grade" value={fmtEur(low)} note={`${pct(low)} · BB+ or lower`} tone={low > 0 ? 'text-red-600' : 'text-slate-500'} />
        <Kpi label="No rating" value={fmtEur(none)} note={pct(none)} tone="text-slate-500" />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <div className="space-y-6">
          <div data-sheet="Credit rating">
          <h3 className="text-sm font-semibold text-slate-700 mb-2">By rating{holder ? ` — ${holder}` : ''}</h3>
          <div className="border border-slate-200 rounded-lg overflow-auto">
            <table className="w-full text-sm">
              <thead className={HEAD}><tr><th className={TH}>Rating</th><th className={THR}>Value (€)</th><th className={THR}>Share</th><th className="w-1/4" data-no-export /></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {bands.map(b => (
                  <tr key={b.band} className={pick(band === b.band)} onClick={() => setBand(c => c === b.band ? null : b.band)}>
                    <td className={TD}><button type="button" aria-pressed={band === b.band} className={band === b.band ? 'font-semibold text-blue-700' : ''}>{badge(b.band, b.band)}</button></td>
                    <td className={TDR}>{fmtEur(b.value)}</td>
                    <td className={TDR}>{pct(b.value)}</td>
                    <td className="pr-3" data-no-export><div className="h-2 rounded" style={{ width: `${Math.max(1, share(b.value))}%`, backgroundColor: COLORS[b.band] }} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        {leftOut.length > 0 && (
          <div data-sheet="To Net Worth">
            <h3 className="text-sm font-semibold text-slate-700 mb-2">From here to your Net Worth</h3>
            <div className="border border-slate-200 rounded-lg overflow-auto">
              <table className="w-full text-sm">
                <thead className={HEAD}><tr><th className={TH}>Part of Net Worth</th><th className={THR}>Value (€)</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  <tr><td className={TD}>Bank accounts and investments</td><td className={TDR}>{fmtEur(total)}</td></tr>
                  {leftOut.map(x => <tr key={x.label}><td className={TD}>{x.label}</td><td className={`${TDR} ${x.value < 0 ? 'text-red-600' : ''}`}>{fmtEur(x.value)}</td></tr>)}
                  <tr className="font-semibold"><td className={TD}>Net Worth</td><td className={TDR}>{fmtEur(leftOut.reduce((s, x) => s + x.value, total))}</td></tr>
                </tbody>
              </table>
            </div>
            <p className="text-xs text-slate-400 mt-1">Property and other things you own have nobody who must pay you back, and debts are money you owe, so neither has a rating here.</p>
          </div>
        )}
        </div>
        <div data-sheet="Banks and brokers">
          <h3 className="text-sm font-semibold text-slate-700 mb-2">Where it is held{band ? ` — ${band}` : ''}</h3>
          <div className="border border-slate-200 rounded-lg overflow-auto">
            <table className="w-full text-sm">
              <thead className={HEAD}><tr><th className={TH}>Bank or broker</th><th className={TH}>Its rating</th><th className={THR}>Value (€)</th><th className={THR}>Share</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {holders.map(h => (
                  <tr key={h.name} className={pick(holder === h.name)} onClick={() => setHolder(c => c === h.name ? null : h.name)}>
                    <td className={TD}><button type="button" aria-pressed={holder === h.name} className={`text-left ${holder === h.name ? 'font-semibold text-blue-700' : ''}`}>{h.name}</button></td>
                    <td className={TD}>{badge(h.band, h.rating)}</td>
                    <td className={TDR}>{fmtEur(h.value)}</td>
                    <td className={TDR}>{pct(h.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <div data-sheet="Rated items">
        <div className="flex flex-wrap items-center gap-3 mb-2">
          <h3 className="text-sm font-semibold text-slate-700">Accounts and investments{band ? ` — ${band}` : ''}{holder ? ` — ${holder}` : ''}</h3>
          {(band || holder) && <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => { setBand(null); setHolder(null) }}>Show all</button>}
          <CopyToExcelButton getRows={() => [['Account or security', 'Type', 'Account', 'Rating', 'Rated by', 'Whose rating', 'Value (€)', 'Share'],
            ...sorted.map(r => [r.item, r.kind, r.account, r.rating, r.by, r.name, fmtEur(r.value), pct(r.value)])]} />
        </div>
        <div className={`border border-slate-200 rounded-lg overflow-auto ${exporting ? '' : 'max-h-[32rem]'}`}>
          <table className="w-full text-sm">
            <thead className={HEAD}><tr>
              <ColHeader label="Account or security" sortKey="item" {...sortable} />
              <ColHeader label="Type" sortKey="kind" {...sortable} />
              <ColHeader label="Account" sortKey="account" {...sortable} />
              <ColHeader label="Rating" sortKey="rank" {...sortable} />
              <ColHeader label="Rated by" sortKey="by" {...sortable} tooltip="Whose rating this is. Broker: the firm behind the investment has no rating in Oikos, so the broker's is shown." />
              <ColHeader label="Whose rating" sortKey="name" {...sortable} />
              <ColHeader label="Value (€)" sortKey="value" align="right" {...sortable} />
              <th className={THR}>Share</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {sorted.map(r => (
                <tr key={r.key} className="hover:bg-slate-50">
                  <td className={TD}>{r.line.securities_id
                    ? <Link className="text-blue-700 hover:underline" to={`/securities/${r.line.securities_id}`}>{r.item}</Link>
                    : <AccountLink id={r.line.accounts_id} name={r.item} type={r.line.account_type} />}</td>
                  <td className={`${TD} whitespace-nowrap`}>{r.kind}</td>
                  <td className={TD}>{r.account}</td>
                  <td className={TD}>{badge(r.band, r.rating)}</td>
                  <td className={`${TD} whitespace-nowrap`}>{r.by}</td>
                  <td className={TD}>{r.name}</td>
                  <td className={TDR}>{fmtEur(r.value)}</td>
                  <td className={TDR}>{pct(r.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <p className="text-xs text-slate-400 max-w-4xl">
        For a past date the rating of that day counts, once Oikos has seen it change; the bonds inside a fund always count at today's. Set ratings in Static Data → Institutions and Issuers, and link a share or bond to its issuer in the security's Setup tab. A bond without a rated issuer stays
        under No rating: the broker does not pay it back.
      </p>
    </div>
  )
}
