// Explain this: the reasons behind a payment, a category against its budget or a change in net worth (database/explain.py).
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Lightbulb, X } from 'lucide-react'
import { getExplanation, type ExplainWhat } from '@/lib/api'
import { errMsg } from '@/lib/errMsg'
import { useEscapeKey } from '@/lib/uiHooks'
import { Button, Input, Spinner } from '@/components/ui'

function Facts({ what }: { what: ExplainWhat }) {
  const { data, isFetching, error } = useQuery({ queryKey: ['explain', what], queryFn: () => getExplanation(what), staleTime: 0, retry: false })
  if (isFetching && !data) return <div className="flex justify-center py-8"><Spinner /></div>
  if (error || !data) return <p className="text-sm text-red-600">{errMsg(error, 'This could not be explained')}</p>
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-500">{data.title}</p>
      <p className="text-base font-medium text-slate-800">{data.main}</p>
      <ul className="list-disc pl-5 space-y-1.5 text-sm text-slate-700">{data.facts.map(f => <li key={f}>{f}</li>)}</ul>
    </div>
  )
}

export function ExplainWindow({ what, onClose, children }: { what: ExplainWhat; onClose: () => void; children?: React.ReactNode }) {
  useEscapeKey(onClose)
  return (
    <div className="fixed inset-0 z-[60] bg-black/40 flex items-center justify-center p-4" onClick={onClose}>
      <div role="dialog" aria-label="Explain this" className="bg-white rounded-xl shadow-2xl w-full max-w-xl max-h-[85dvh] overflow-y-auto p-5 space-y-4" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold flex items-center gap-2"><Lightbulb size={16} className="text-amber-500" /> Explain this</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>
        {children}
        <Facts what={what} />
      </div>
    </div>
  )
}

/** Net worth between two dates of the user's choice, starting with the Start and End Date of the report. */
export function ExplainNetWorth({ start, end, accounts }: { start: string; end: string; accounts?: number[] }) {
  const [open, setOpen] = useState(false)
  const [range, setRange] = useState<{ from: string; to: string } | null>(null)
  const { from, to } = range ?? { from: start, to: end }
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => { setRange(null); setOpen(true) }}><Lightbulb size={13} /> Why did it change?</Button>
      {open && (
        <ExplainWindow what={{ start: from, end: to, accounts }} onClose={() => setOpen(false)}>
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs text-slate-500">From<Input type="date" className="mt-1" value={from} max={to} onChange={e => e.target.value && setRange({ from: e.target.value, to })} /></label>
            <label className="text-xs text-slate-500">To<Input type="date" className="mt-1" value={to} min={from} onChange={e => e.target.value && setRange({ from, to: e.target.value })} /></label>
          </div>
        </ExplainWindow>
      )}
    </>
  )
}
