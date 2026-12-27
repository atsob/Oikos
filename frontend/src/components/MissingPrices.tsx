import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, ColHeader, Spinner } from '@/components/ui'
import { getMissingTxPrices, insertMissingPrices } from '@/lib/api'
import { useSortTable } from '@/lib/uiHooks'
import { cn, fmtDate, fmtNum } from '@/lib/utils'

type Row = Record<string, unknown>
const keyOf = (r: Row) => `${r.securities_id}|${r.date}`

/** Market Data → Anomalies → Missing prices: days with a trade but no stored closing price, to add from the trade's price. */
export default function MissingPrices() {
  const qc = useQueryClient()
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const { data = [], isLoading } = useQuery({ queryKey: ['missing-tx-prices'], queryFn: getMissingTxPrices, staleTime: 60_000 })
  const rows = data as Row[]
  const { sorted, sortKey, sortDir, toggleSort } = useSortTable(rows, '', 'asc')
  const selected = rows.filter(r => checked.has(keyOf(r)))

  const addMut = useMutation({
    mutationFn: insertMissingPrices,
    onSuccess: (d: { inserted: number }) => {
      setMsg({ type: 'success', text: `Added ${d.inserted} price${d.inserted === 1 ? '' : 's'}.` })
      setChecked(new Set())
      for (const k of ['missing-tx-prices', 'price-anomalies', 'trade-price-mismatches', 'price-history']) qc.invalidateQueries({ queryKey: [k] })
    },
    onError: () => setMsg({ type: 'error', text: 'The prices could not be added.' }),
  })
  const toggle = (k: string) => setChecked(prev => { const s = new Set(prev); if (s.has(k)) s.delete(k); else s.add(k); return s })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const cols: [string, string, boolean][] = [['security_name', 'Security', false], ['date', 'Date', false], ['actions', 'Action', false], ['tx_count', 'Trades', true],
    ['price', 'Trade price', true], ['near_price', 'Closest stored price', true], ['near_date', 'Stored on', false], ['near_diff_pct', 'Difference', true]]

  return (
    <div className="p-4 space-y-4">
      <p className="text-xs text-slate-500">
        Days you traded a security for which no closing price is stored. Select the ones to add with your trade's price (the average, for several trades in a day);
        be careful where it is far from the closest stored price. Stored prices are never overwritten.
      </p>
      {msg && <p className={cn('text-sm', msg.type === 'error' ? 'text-red-600' : 'text-emerald-700')}>{msg.text}</p>}
      {rows.length === 0 ? <p className="text-sm text-slate-500">Every day you traded has a stored price.</p> : (
        <>
          <p className="text-sm text-slate-600">{rows.length} day{rows.length === 1 ? '' : 's'} without a price.</p>
          <Button size="sm" variant={selected.length > 0 ? 'primary' : 'secondary'} disabled={selected.length === 0 || addMut.isPending}
            onClick={() => addMut.mutate(selected.map(r => ({ securities_id: r.securities_id as number, date: r.date as string, price: Number(r.price) })))}>
            Add price{selected.length === 1 ? '' : 's'}{selected.length > 0 ? ` (${selected.length})` : ''}
          </Button>
          <div className="overflow-auto border border-slate-200 rounded-lg max-h-[60vh]">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 sticky top-0">
                <tr>
                  <th className="px-2 py-2 text-left">
                    <input type="checkbox" aria-label="Select all" checked={selected.length === rows.length}
                      onChange={e => setChecked(e.target.checked ? new Set(rows.map(keyOf)) : new Set())} />
                  </th>
                  {cols.map(([k, label, num]) => <ColHeader key={k} label={label} sortKey={k} currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} className={cn('px-3 py-2 text-slate-600', num ? 'text-right' : 'text-left')} />)}
                </tr>
              </thead>
              <tbody>
                {sorted.map((r, n) => { const k = keyOf(r); return (
                  <tr key={k} className={checked.has(k) ? 'bg-blue-50' : n % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                    <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(k)} onChange={() => toggle(k)} /></td>
                    <td className="px-3 py-1.5 whitespace-nowrap"><Link to={`/securities/${r.securities_id}`} className="text-blue-600 hover:underline">{String(r.security_name)}</Link></td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(r.date as string)}</td>
                    <td className="px-3 py-1.5">{String(r.actions)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{String(r.tx_count)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{fmtNum(Number(r.price), 4)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{r.near_price == null ? '—' : fmtNum(Number(r.near_price), 4)}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{r.near_date == null ? '' : fmtDate(r.near_date as string)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{r.near_diff_pct == null ? '' : `${Number(r.near_diff_pct) > 0 ? '+' : ''}${fmtNum(Number(r.near_diff_pct), 1)}%`}</td>
                  </tr>
                )})}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
