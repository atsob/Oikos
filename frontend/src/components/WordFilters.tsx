// What a search in the user's own words was understood as: one chip per filter, each with a cross (ai/word_search.py).
import { X } from 'lucide-react'
import type { WordFilters } from '@/lib/api'
import { fmtDate, fmtNum } from '@/lib/utils'

function Chip({ children, off, title }: { children: React.ReactNode; off: () => void; title: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 border border-blue-200 text-blue-800 px-2.5 py-0.5 text-xs">
      <span>{children}</span>
      <button type="button" onClick={off} aria-label={`Remove: ${title}`} className="text-blue-400 hover:text-blue-700"><X size={12} /></button>
    </span>
  )
}

export function WordFilterChips({ filters: f, onChange }: { filters: WordFilters; onChange: (f: WordFilters) => void }) {
  const day = f.from && f.from === f.to ? fmtDate(f.from) : f.from && f.to ? `${fmtDate(f.from)} – ${fmtDate(f.to)}` : f.from ? `from ${fmtDate(f.from)}` : f.to ? `until ${fmtDate(f.to)}` : null
  const size = f.min != null && f.min === f.max ? fmtNum(f.min) : f.min != null && f.max != null ? `${fmtNum(f.min)} – ${fmtNum(f.max)}` : f.min != null ? `at least ${fmtNum(f.min)}` : f.max != null ? `at most ${fmtNum(f.max)}` : null
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-4 py-2 border-b border-slate-100">
      <span className="text-xs text-slate-500">Looking for</span>
      {f.terms.map((t, i) => (
        <Chip key={t.word} title={t.word} off={() => onChange({ ...f, terms: f.terms.filter((_, j) => j !== i) })}>
          “{t.word}”{t.categories.length > 0 && <> or category {t.categories[0].name}
            {t.categories.length > 1 && <span title={t.categories.map(c => c.name).join('\n')}> and {t.categories.length - 1} more</span>}
            {' '}<button type="button" className="underline" onClick={() => onChange({ ...f, terms: f.terms.map((x, j) => j === i ? { ...x, categories: [] } : x) })}>word only</button></>}
        </Chip>
      ))}
      {day && <Chip title="dates" off={() => onChange({ ...f, from: null, to: null })}>{day}</Chip>}
      {size && <Chip title="amount" off={() => onChange({ ...f, min: null, max: null })}>{size}</Chip>}
      {f.direction && <Chip title="direction" off={() => onChange({ ...f, direction: null })}>{f.direction === 'in' ? 'money in' : 'money out'}</Chip>}
      {f.transfers && <Chip title="transfers" off={() => onChange({ ...f, transfers: false })}>transfers</Chip>}
      {f.accounts.length > 0 && <Chip title="accounts" off={() => onChange({ ...f, accounts: [] })}><span title={f.accounts.map(a => a.name).join('\n')}>
        {f.accounts.length === 1 ? f.accounts[0].name : `${f.accounts.length} accounts`}</span></Chip>}
    </div>
  )
}
