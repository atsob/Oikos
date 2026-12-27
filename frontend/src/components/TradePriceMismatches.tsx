import { useState } from 'react'
import { Link } from 'react-router-dom'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { Button, ColHeader, Spinner } from '@/components/ui'
import { deleteHistoricalPrices, getTradePriceMismatches } from '@/lib/api'
import { useSortTable } from '@/lib/uiHooks'
import { cn, fmtDate, fmtNum } from '@/lib/utils'

type Row = Record<string, unknown>

/** Market Data → Anomalies → Compared with your trades: trades whose price is far from the stored closing price of that day. */
export default function TradePriceMismatches() {
  const qc = useQueryClient()
  const [threshold, setThreshold] = useState(25)
  const [checked, setChecked] = useState<Set<number>>(new Set())   // investments_id
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data = [], isLoading, refetch } = useQuery({
    queryKey: ['trade-price-mismatches', threshold],
    queryFn: () => getTradePriceMismatches(threshold),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  })
  const rows = data as Row[]
  const { sorted, sortKey, sortDir, toggleSort } = useSortTable(rows, '', 'desc')   // as the server sends them: biggest difference first

  // several trades of one day share one stored price
  const toDelete = [...new Map(rows.filter(r => checked.has(r.investments_id as number))
    .map(r => [`${r.securities_id}|${r.price_date}`, { securities_id: r.securities_id as number, date: r.price_date as string }])).values()]
  const securities = new Set(rows.map(r => r.securities_id)).size

  const delMut = useMutation({
    mutationFn: deleteHistoricalPrices,
    onSuccess: (d: { deleted: number }) => {
      setMsg({ type: 'success', text: `Deleted ${d.deleted} stored price${d.deleted === 1 ? '' : 's'}.` })
      setChecked(new Set()); refetch()
      qc.invalidateQueries({ queryKey: ['price-anomalies'] })
    },
    onError: () => { setMsg({ type: 'error', text: 'Delete failed.' }) },
  })
  const toggle = (id: number) => setChecked(prev => { const s = new Set(prev); if (s.has(id)) s.delete(id); else s.add(id); return s })

  const askDelete = () => {
    if (window.confirm(`Delete ${toDelete.length} stored price${toDelete.length === 1 ? '' : 's'}? Your trades are not changed. This cannot be undone.`)) delMut.mutate(toDelete)
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const cols: [string, string, boolean][] = [['security_name', 'Security', false], ['date', 'Trade date', false], ['action', 'Action', false], ['quantity', 'Quantity', true],
    ['trade_price', 'Trade price', true], ['price_date', 'Price date', false], ['price', 'Stored price', true], ['diff_pct', 'Difference', true], ['source', 'Source', false]]

  return (
        <div className="p-4 space-y-4">
          <p className="text-xs text-slate-500">
            Your buys, sells and reinvestments whose price is far from the stored closing price of that day. Either can be the wrong one: open the
            security to check.
          </p>
          <div className="flex items-center gap-4">
            <label className="text-sm font-medium">Show differences of more than (%):</label>
            <input type="range" min={5} max={300} step={5} value={threshold}
              onChange={e => { setThreshold(Number(e.target.value)); setChecked(new Set()) }}
              className="w-40" />
            <span className="text-sm font-mono">{threshold}%</span>
          </div>
          {msg && <p className={cn('text-sm', msg.type === 'error' ? 'text-red-600' : 'text-emerald-700')}>{msg.text}</p>}

          {rows.length === 0 ? (
            <p className="text-sm text-slate-500">No trade differs by more than {threshold}% from the stored price.</p>
          ) : (
            <>
              <p className="text-sm text-slate-600">{rows.length.toLocaleString()} trade{rows.length === 1 ? '' : 's'} in {securities} securit{securities === 1 ? 'y' : 'ies'}.</p>
              <Button size="sm" variant={checked.size > 0 ? 'destructive' : 'secondary'} disabled={checked.size === 0 || delMut.isPending} onClick={askDelete}>
                <Trash2 size={13} /> Delete stored price{toDelete.length > 0 ? ` (${toDelete.length})` : ''}
              </Button>
              <div className="overflow-auto border border-slate-200 rounded-lg max-h-[60vh]">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 sticky top-0">
                    <tr>
                      <th className="px-2 py-2" />
                      {cols.map(([k, label, num]) => <ColHeader key={k} label={label} sortKey={k} currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} className={cn('px-3 py-2 text-slate-600', num ? 'text-right' : 'text-left')} />)}
                    </tr>
                  </thead>
                  <tbody>
                    {sorted.map((r, n) => { const id = r.investments_id as number; return (
                      <tr key={id} className={cn(checked.has(id) ? 'bg-red-50' : n % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                        <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(id)} onChange={() => toggle(id)} /></td>
                        <td className="px-3 py-1.5 whitespace-nowrap"><Link to={`/securities/${r.securities_id}`} className="text-blue-600 hover:underline">{String(r.security_name)}</Link></td>
                        <td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(r.date as string)}</td>
                        <td className="px-3 py-1.5">{String(r.action)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{fmtNum(Number(r.quantity), 4)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{fmtNum(Number(r.trade_price), 4)} {String(r.currency)}</td>
                        <td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(r.price_date as string)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{fmtNum(Number(r.price), 4)} {String(r.currency)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{Number(r.diff_pct) > 0 ? '+' : ''}{fmtNum(Number(r.diff_pct), 1)}%</td>
                        <td className="px-3 py-1.5 whitespace-nowrap">{String(r.source ?? '')}</td>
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
