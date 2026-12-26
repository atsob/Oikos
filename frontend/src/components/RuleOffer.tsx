// "Always do this": a payee rule from a suggestion the user took (Import & Reconcile).
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { createPayeeRule } from '@/lib/api'
import { apiErrorMsg } from '@/lib/apiError'

export function RuleOffer({ pattern, payee, category, catName, payeeId, onSaved }: {
  pattern: string | null; payee: string; category: number | null; catName: string; payeeId: number | null; onSaved: () => void
}) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState(pattern ?? '')
  const save = useMutation({ mutationFn: () => createPayeeRule({ pattern: text.trim(), match_type: 'contains', payees_id: payeeId, categories_id: category, priority: 0 }), onSuccess: onSaved })
  if (!pattern || !payeeId) return null
  if (save.isSuccess) return <div className="text-[11px] text-green-700">Rule saved: the next import fills this in by itself.</div>
  if (!open) return <button type="button" className="text-[11px] text-primary-600 underline" onClick={() => setOpen(true)}>Always do this</button>
  return (
    <div className="text-[11px] text-slate-600 whitespace-normal space-y-1">
      <label className="flex flex-wrap items-center gap-1">When the text contains
        <input value={text} onChange={e => setText(e.target.value)} className="border border-slate-300 rounded px-1 py-0.5 w-40" /></label>
      <div>use {[payee, catName].filter(Boolean).join(' · ')}{' '}
        <button type="button" className="text-primary-600 underline disabled:opacity-50" disabled={text.trim().length < 3 || save.isPending} onClick={() => save.mutate()}>Save rule</button>{' · '}
        <button type="button" className="underline" onClick={() => setOpen(false)}>Cancel</button></div>
      {save.isError && <div className="text-red-600">{apiErrorMsg(save.error)}</div>}
    </div>
  )
}
