// Import & Reconcile: payee and category suggestions for the new rows no payee rule filled in (ai/import_suggest.py).
import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Lightbulb, Sparkles } from 'lucide-react'
import { suggestPayeeAi, suggestPayees, type PayeeSuggestion } from '@/lib/api'
import { apiErrorMsg } from '@/lib/apiError'
import { Button, Spinner } from '@/components/ui'
import { RuleOffer } from '@/components/RuleOffer'

type Row = Record<string, unknown>
export type Assign = Record<number, { payee_name: string; category_id: number | null }>
const why = (s: PayeeSuggestion) =>
  s.how === 'same' ? `the same text before, last seen ${s.last}`
    : s.how === 'similar' ? `like “${s.like}”, last seen ${s.last}`
      : s.how === 'name' ? 'the payee’s name is in the text'
        : s.how === 'payee' ? 'this payee’s usual category' : `AI: ${s.business}`

/** Everything the review list needs: the suggestions, the buttons above the list and the line under a row. */
export function useImportSuggestions(rows: Row[], assign: Assign, setAssign: React.Dispatch<React.SetStateAction<Assign>>, categories: Row[], payees: Row[]) {
  const qc = useQueryClient()
  const [found, setFound] = useState<Record<number, PayeeSuggestion>>({})
  const [used, setUsed] = useState<Record<number, boolean>>({})
  const [none, setNone] = useState<Record<number, boolean>>({})       // asked the AI, no idea
  const [hosted, setHosted] = useState(false)
  const [asking, setAsking] = useState<{ n: number; of: number } | null>(null)
  const [aiError, setAiError] = useState('')
  const run = useRef(0)                                                // a new list stops the questions about the old one

  const reset = () => { run.current++; setFound({}); setUsed({}); setNone({}); setAsking(null); setAiError('') }
  const load = async (list: Row[], given: Assign) => {
    reset()
    const mine = run.current
    const open = list.filter(r => r.status === 'new' && !(given[r._idx as number]?.payee_name && given[r._idx as number]?.category_id))
    if (!open.length) return
    try {
      const d = await suggestPayees({
        rows: open.map(r => ({ idx: r._idx, description: r.description, amount: r.amount, payee_name: given[r._idx as number]?.payee_name ?? '' })),
        matched: list.filter(r => r.source !== 'oikos' && r.match_tx_id != null && r.status !== 'split' && r.status !== 'combined')
          .map(r => ({ description: r.description, amount: r.amount, date: r.date, tx_id: r.match_tx_id })),
      })
      if (mine === run.current) { setFound(d.suggestions); setHosted(d.hosted_ai) }
    } catch { /* suggestions are an extra: the list works without them */ }
  }

  const missing = (r: Row) => {
    const a = assign[r._idx as number]
    return r.status === 'new' && r.action === 'Import' && !(a?.payee_name && a?.category_id)
  }
  const usable = rows.filter(r => missing(r) && found[r._idx as number] && !used[r._idx as number])
  const unknown = rows.filter(r => missing(r) && !assign[r._idx as number]?.payee_name && !found[r._idx as number] && !none[r._idx as number] && String(r.description ?? '').trim())
  const take = (list: Row[]) => {
    setAssign(prev => ({ ...prev, ...Object.fromEntries(list.map(r => {
      const i = r._idx as number, s = found[i], a = prev[i]
      return [i, { payee_name: a?.payee_name || s.payee_name || '', category_id: a?.category_id ?? s.category_id }]
    })) }))
    setUsed(prev => ({ ...prev, ...Object.fromEntries(list.map(r => [r._idx as number, true])) }))
  }
  const askAi = async () => {
    const mine = ++run.current
    setAiError('')
    // the same text is asked once
    const texts = new Map<string, Row[]>()
    for (const r of unknown) { const k = `${Number(r.amount) > 0}|${r.description}`; texts.set(k, [...(texts.get(k) ?? []), r]) }
    let n = 0
    for (const same of texts.values()) {
      setAsking({ n: ++n, of: texts.size })
      try {
        const { suggestion } = await suggestPayeeAi(String(same[0].description), Number(same[0].amount))
        if (mine !== run.current) return
        const ids = same.map(r => r._idx as number)
        if (suggestion) setFound(p => ({ ...p, ...Object.fromEntries(ids.map(i => [i, suggestion])) }))
        else setNone(p => ({ ...p, ...Object.fromEntries(ids.map(i => [i, true])) }))
      } catch (e) {
        if (mine !== run.current) return
        setAiError(apiErrorMsg(e)); break
      }
    }
    setAsking(null)
  }
  const stop = () => { run.current++; setAsking(null) }

  const catName = (id: number | null) => (categories.find(c => Number(c.id) === id)?.name as string | undefined) ?? ''
  const bar = (usable.length > 0 || unknown.length > 0 || asking || aiError) ? (
    <div className="flex flex-wrap items-center gap-2 mb-3 text-sm">
      {usable.length > 0 && <Button size="sm" variant="secondary" onClick={() => take(usable)}><Lightbulb size={14} /> Use {usable.length === 1 ? 'the suggestion' : `all ${usable.length} suggestions`}</Button>}
      {asking ? <span className="flex items-center gap-2 text-slate-600"><Spinner size={14} /> Asking the AI, {asking.n} of {asking.of}… <button type="button" className="underline" onClick={stop}>Stop</button></span>
        : unknown.length > 0 && <Button size="sm" variant="secondary" onClick={askAi}
          title={hosted ? 'Sends the bank text of these rows, and the names of your payees and categories, to Claude' : 'Your local AI looks at the bank text of these rows; nothing leaves your server'}>
          <Sparkles size={14} /> Ask the AI about {unknown.length === 1 ? '1 row' : `${unknown.length} rows`}</Button>}
      {aiError && <span className="text-red-600">{aiError}</span>}
    </div>
  ) : null

  const line = (r: Row) => {
    const i = r._idx as number, s = found[i]
    if (r.status !== 'new' || r.action !== 'Import') return null
    if (!s) return none[i] && missing(r) ? <div className="text-[11px] text-slate-500">The AI has no suggestion for this one.</div> : null
    if (used[i]) return <RuleOffer pattern={s.rule} payee={assign[i]?.payee_name ?? ''} category={assign[i]?.category_id ?? null} catName={catName(assign[i]?.category_id ?? null)}
      payeeId={(payees.find(p => p.name === assign[i]?.payee_name)?.id as number | undefined) ?? null} onSaved={() => qc.invalidateQueries({ queryKey: ['payee-rules'] })} />
    if (!missing(r)) return null
    return (
      <div className="text-[11px] text-slate-600 whitespace-normal">
        {s.how === 'ai' ? '✨' : '💡'} <b className="font-medium">{[s.how === 'payee' ? null : s.payee_name, catName(s.category_id)].filter(Boolean).join(' · ')}</b>
        <span className="text-slate-500"> ({why(s)})</span>{' '}
        <button type="button" className="text-primary-600 underline" onClick={() => take([r])}>Use</button>
      </div>
    )
  }
  return { load, reset, bar, line }
}
