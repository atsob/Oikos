import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Link2, Undo2 } from 'lucide-react'
import { fmtDate, fmtEur } from '@/lib/utils'
import { getRecurringLinked, acknowledgeRecurringLink, rejectRecurringLink, applyExistingForDraft, type RecurringTwin } from '@/lib/api'

// Recurring entries already in Oikos (imported from the bank, or typed before the template came due): linked to the
// template instead of a draft copy being made. Shown in Dashboard → Pending Drafts and Recurring → Pending Drafts.
// Server: database/recurring_match.py.

function useRefresh() {
  const qc = useQueryClient()
  return () => {
    qc.invalidateQueries({ queryKey: ['recurring-linked'] })
    qc.invalidateQueries({ queryKey: ['recurring-drafts'] })
    qc.invalidateQueries({ queryKey: ['accounts'], exact: false })
  }
}

export function useRecurringLinked() {
  return useQuery({ queryKey: ['recurring-linked'], queryFn: getRecurringLinked })
}

/** The links made on their own, until acknowledged (OK) or undone (Not the same: unlinked, and the draft is made). */
export function LinkedEntries({ compact }: { compact?: boolean }) {
  const { data: links = [] } = useRecurringLinked()
  const refresh = useRefresh()
  const ok = useMutation({ mutationFn: acknowledgeRecurringLink, onSuccess: refresh })
  const undo = useMutation({ mutationFn: rejectRecurringLink, onSuccess: refresh })
  if (!links.length) return null
  return (
    <div className={compact ? 'border-b border-slate-100' : 'space-y-2 max-w-2xl'}>
      {links.map(l => (
        <div key={l.id} className={`flex items-center justify-between gap-2 bg-sky-50 text-sky-900 ${compact ? 'px-4 py-2 border-b border-sky-100 last:border-0' : 'border border-sky-200 rounded-lg px-3 py-2'}`}>
          <div className="min-w-0 text-xs">
            <p className="font-medium truncate"><Link2 size={12} className="inline mr-1" />Already entered on {fmtDate(l.date)}, linked</p>
            <p className="truncate text-sky-800">
              {l.template} · {fmtEur(l.amount)}
              {l.template_amount != null && Math.abs(l.template_amount - l.amount) >= 0.005 && <> (template: {fmtEur(l.template_amount)})</>}
              {' '}· {l.account} — no draft made for {fmtDate(l.due_date)}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button className="text-green-700 hover:text-green-800 p-0.5" title="OK, that is the entry" onClick={() => ok.mutate(l.id)}>
              <Check size={15} />
            </button>
            <button className="text-slate-500 hover:text-red-600 p-0.5" title="Not the same: unlink it and make the draft"
              onClick={() => undo.mutate(l.id)}>
              <Undo2 size={14} />
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

/** Under a draft whose entry looks already in Oikos: the twin, and "Use it" (link it, delete the draft). */
export function TwinHint({ draftId, twin }: { draftId: number; twin?: RecurringTwin | null }) {
  const refresh = useRefresh()
  const use = useMutation({ mutationFn: () => applyExistingForDraft(draftId, twin!.id), onSuccess: refresh })
  if (!twin) return null
  return (
    <p className="text-[11px] text-amber-800">
      Looks already entered: {fmtDate(twin.date)} · {fmtEur(twin.amount)}{twin.payee || twin.description ? ` · ${twin.payee || twin.description}` : ''}
      {twin.count > 1 ? ` (and ${twin.count - 1} more)` : ''}{' '}
      <button className="text-blue-600 hover:underline font-medium" disabled={use.isPending}
        title="Link that transaction to the template and delete this draft" onClick={() => use.mutate()}>
        Use it, delete the draft
      </button>
    </p>
  )
}
