import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Plus, Tag, X } from 'lucide-react'
import { saveLabel } from '@/lib/api'
import { useLabels } from '@/lib/labels'
import { useRole } from '@/lib/auth'

/** The chosen labels as chips, and a searchable list to add more. An admin can make a new one by typing its name. `compact` shows a small button with the count. */
export function LabelPicker({ value, onChange, compact, placeholder = 'Add a label…' }: {
  value: number[]; onChange: (ids: number[]) => void; compact?: boolean; placeholder?: string
}) {
  const labels = useLabels()
  const qc = useQueryClient()
  const { isAdmin } = useRole()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) { setOpen(false); setQuery('') } }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])

  const q = query.trim().toLowerCase()
  const chosen = value.map(id => labels.find(l => l.id === id)).filter(l => l != null)
  const offered = labels.filter(l => !value.includes(l.id) && l.is_active && l.name.toLowerCase().includes(q))
  const canCreate = isAdmin && q !== '' && !labels.some(l => l.name.toLowerCase() === q)
  const add = (id: number) => { onChange([...value, id].sort((a, b) => a - b)); setQuery(''); input.current?.focus() }
  const create = async () => {
    setError(null)
    try {
      const { id } = await saveLabel({ name: query.trim() })
      await qc.invalidateQueries({ queryKey: ['labels'] })
      add(id)
    } catch (e) { setError(e instanceof Error ? e.message : 'The label was not created') }
  }

  const chips = chosen.map(l => (
    <span key={l.id} className="inline-flex items-center gap-1 rounded-full bg-violet-100 text-violet-800 px-2 py-0.5 text-xs">
      {l.name}
      <button type="button" onClick={() => onChange(value.filter(v => v !== l.id))} aria-label={`Remove the label ${l.name}`} className="hover:text-violet-950"><X size={11} /></button>
    </span>
  ))
  const list = (
    <div className={`absolute z-50 mt-1 w-64 max-w-[80vw] bg-white border border-slate-200 rounded-lg shadow-lg ${compact ? 'right-0' : 'left-0'}`}>
      {compact && chips.length > 0 && <div className="flex flex-wrap gap-1 p-2 border-b border-slate-100">{chips}</div>}
      {compact && <input ref={input} autoFocus value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onKey} placeholder={placeholder} aria-label={placeholder}
        className="w-full px-3 py-1.5 text-sm border-b border-slate-100 focus:outline-none bg-transparent" />}
      <div className="max-h-48 overflow-y-auto py-1">
        {offered.map(l => <button key={l.id} type="button" onClick={() => add(l.id)} className="block w-full text-left px-3 py-1.5 text-sm hover:bg-slate-50">{l.name}</button>)}
        {canCreate && <button type="button" onClick={create} className="flex items-center gap-1 w-full text-left px-3 py-1.5 text-sm text-blue-600 hover:bg-slate-50"><Plus size={13} /> Create “{query.trim()}”</button>}
        {!offered.length && !canCreate && <p className="px-3 py-1.5 text-xs text-slate-400">{labels.length ? 'No other label.' : isAdmin ? 'Type a name to create the first label.' : 'No labels yet.'}</p>}
        {error && <p className="px-3 py-1.5 text-xs text-red-600">{error}</p>}
      </div>
    </div>
  )
  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape' && open) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setOpen(false); setQuery('') }
    if (e.key === 'Enter') { e.preventDefault(); if (q && offered[0]) add(offered[0].id); else if (canCreate) void create() }
  }

  if (compact) return (
    <div ref={box} className="relative inline-block">
      <button type="button" onClick={() => setOpen(o => !o)} title={chosen.length ? `Labels: ${chosen.map(l => l.name).join(', ')}` : 'Labels for this part only'} aria-label="Labels of this split"
        className={`inline-flex items-center gap-0.5 p-1 rounded text-xs ${chosen.length ? 'text-violet-700 bg-violet-100' : 'text-slate-400 hover:text-violet-700'}`}>
        <Tag size={13} />{chosen.length > 0 && chosen.length}
      </button>
      {open && list}
    </div>
  )
  return (
    <div ref={box} className="relative">
      <div className="flex flex-wrap items-center gap-1 rounded-md border border-slate-300 px-2 py-1 min-h-[34px] focus-within:ring-1 focus-within:ring-blue-500">
        {chips}
        <input ref={input} value={query} onFocus={() => setOpen(true)} onChange={e => { setQuery(e.target.value); setOpen(true) }} onKeyDown={onKey} placeholder={placeholder} aria-label="Labels"
          className="flex-1 min-w-[90px] text-sm bg-transparent focus:outline-none" />
      </div>
      {open && list}
    </div>
  )
}
