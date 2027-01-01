import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui'
import { useRole } from '@/lib/auth'
import { errMsg } from '@/lib/errMsg'
import { fmtDate } from '@/lib/utils'
import { saveRatingFromNews, type RatingSuggestion } from '@/lib/api'

/** On a Rating news alert whose headline gives the new rating: what would change, with Use and Ignore. */
export function RatingFromNews({ s, alertKey, onIgnore }: { s: RatingSuggestion; alertKey: string; onIgnore: () => void }) {
  const qc = useQueryClient()
  const { isAdmin } = useRole()
  const use = useMutation({
    mutationFn: () => saveRatingFromNews(s, alertKey),
    onSuccess: () => {
      // The alerts take seconds to compute, so the one that was answered is taken off the list instead of reading them all again.
      qc.setQueryData<Record<string, unknown>[]>(['triggered-alerts'], old => old?.filter(a => a.key !== alertKey))
      for (const key of ['institutions', 'issuers', 'ratings-history', 'credit-rating']) void qc.invalidateQueries({ queryKey: [key], exact: false })
    },
  })
  return (
    <div className="space-y-1.5" onClick={e => e.stopPropagation()}>
      <p className="text-sm text-slate-700">
        {s.label} rating of {s.name}: {s.old ?? 'not rated'} → <b>{s.new}</b>, from {fmtDate(s.since)}
        {s.url && <> · <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">Read the article</a></>}
      </p>
      {s.steps > 1 && <p className="text-xs text-slate-500">That is {s.steps} steps at once. Check in the article that it is the same kind of rating: a bank's deposits or its parent company can be rated differently.</p>}
      {isAdmin && (
        <div className="flex gap-2 flex-wrap">
          <Button size="sm" variant="secondary" disabled={use.isPending} onClick={() => use.mutate()} title="Save this rating; the old one is kept in the history">Use</Button>
          <Button size="sm" variant="secondary" disabled={use.isPending} onClick={onIgnore} title="Keep the rating as it is and hide this alert">Ignore</Button>
        </div>
      )}
      {use.error != null && <p role="alert" className="text-xs text-red-600">{errMsg(use.error, 'That did not work.')}</p>}
    </div>
  )
}
