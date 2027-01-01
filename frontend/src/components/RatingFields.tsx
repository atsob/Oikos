import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Trash2 } from 'lucide-react'
import { Button, DateInput, Input } from '@/components/ui'
import { deleteRatingsHistory, getCreditRatings, getRatingsHistory } from '@/lib/api'
import { useRole } from '@/lib/auth'
import { fmtDate, todayLocal } from '@/lib/utils'

// The credit rating part of the Institutions and Issuers windows (Static Data): the three ratings, when they were last checked and where, and what they were before.
// Server side: database/ratings.py.
type Values = Record<string, unknown>
const SELECT = 'w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm'
const AGENCIES = [['moodys', "Moody's"], ['sp', 'S&P'], ['fitch', 'Fitch']] as const

export function RatingFields({ kind, saved, form, set }: { kind: 'institution' | 'issuer'; saved: Values; form: Record<string, string>; set: (k: string, v: string) => void }) {
  const qc = useQueryClient()
  const { isAdmin } = useRole()
  const id = Number(form.id) || 0          // none for a new one, or a duplicate
  const { data: options = [] } = useQuery({ queryKey: ['credit-ratings'], queryFn: getCreditRatings, staleTime: Infinity })
  const { data: history = [] } = useQuery({ queryKey: ['ratings-history', kind, id], queryFn: () => getRatingsHistory(kind, id), enabled: id > 0 })
  const [error, setError] = useState<string | null>(null)
  const today = todayLocal()
  const had = AGENCIES.some(([k]) => saved[k])
  const changed = id > 0 && (had || history.length > 0) && AGENCIES.some(([k]) => String(saved[k] ?? '') !== (form[k] ?? ''))
  const source = form.ratings_source ?? ''
  const remove = async (row: number) => {
    if (!confirm('Remove this earlier rating? For past dates, the rating before or after it counts instead.')) return
    setError(null)
    try { await deleteRatingsHistory(row); void qc.invalidateQueries({ queryKey: ['ratings-history', kind, id] }); void qc.invalidateQueries({ queryKey: ['credit-rating'] }) }
    catch (e) { setError((e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Could not remove it') }
  }
  return (
    <fieldset className="col-span-2 border border-slate-200 rounded-md px-3 pb-3 space-y-3 min-w-0">
      <legend className="text-xs font-semibold text-slate-500 px-1">Credit rating</legend>
      <div className="grid grid-cols-3 gap-3">
        {AGENCIES.map(([k, label]) => (
          <label key={k} className="block text-xs font-medium text-slate-500">{label}
            <select className={`${SELECT} mt-1`} value={form[k] ?? ''} onChange={e => set(k, e.target.value)}>
              <option value="">— not rated —</option>
              {(options as Values[]).map(o => <option key={String(o[k])} value={String(o[k])}>{String(o[k])}</option>)}
            </select>
          </label>
        ))}
      </div>
      {changed && (
        <label className="block text-xs font-medium text-slate-500">Changed on
          <DateInput type="date" className={`${SELECT} mt-1`} value={form.ratings_since || today} max={today} onChange={e => set('ratings_since', e.target.value)} />
          <span className="block mt-1 font-normal text-slate-400">The day the agency changed it. Reports for earlier dates keep the old rating.</span>
        </label>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block text-xs font-medium text-slate-500">Last checked
          <span className="flex gap-2 mt-1">
            <DateInput type="date" className={SELECT} value={form.ratings_checked ?? ''} max={today} onChange={e => set('ratings_checked', e.target.value)} />
            <Button size="sm" variant="secondary" onClick={() => set('ratings_checked', today)}>Today</Button>
          </span>
        </label>
        <label className="block text-xs font-medium text-slate-500">Source
          <span className="flex gap-2 mt-1 items-center">
            <Input value={source} onChange={e => set('ratings_source', e.target.value)} placeholder="https://… where you check it" />
            {/^https?:\/\/\S+$/.test(source) && <a href={source} target="_blank" rel="noopener noreferrer" aria-label="Open the source" className="text-blue-600 hover:text-blue-800 shrink-0"><ExternalLink size={15} /></a>}
          </span>
        </label>
      </div>
      {history.length > 0 && (
        <div>
          <p className="text-xs font-medium text-slate-500 mb-1">History</p>
          <table className="w-full text-xs">
            <thead><tr className="text-left text-slate-400"><th className="font-medium py-0.5">From</th>{AGENCIES.map(([k, l]) => <th key={k} className="font-medium">{l}</th>)}<th /></tr></thead>
            <tbody>
              {history.map((h, i) => (
                <tr key={h.id} className="border-t border-slate-100">
                  <td className="py-1">{h.valid_from ? fmtDate(h.valid_from) : 'Before'}{h.source && <a href={h.source} target="_blank" rel="noopener noreferrer" aria-label="Open the article" title="The article it came from" className="ml-1 inline-block align-middle text-blue-600 hover:text-blue-800"><ExternalLink size={11} /></a>}</td>
                  {AGENCIES.map(([k]) => <td key={k}>{h[k] ?? '—'}</td>)}
                  <td className="text-right">{i > 0 && isAdmin && <button type="button" aria-label="Remove this earlier rating" className="p-1 text-slate-400 hover:text-red-600" onClick={() => void remove(h.id)}><Trash2 size={12} /></button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </fieldset>
  )
}
