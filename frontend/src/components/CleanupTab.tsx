// Static Data → Clean-up: likely double payees to merge, and categories that do not fit their payee (database/cleanup.py).
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRightLeft, Check, X } from 'lucide-react'
import { askCleanupAgain, batchReassign, getCleanup, keepCleanup, mergePayees, type CleanupCategory, type CleanupPair, type CleanupPayee } from '@/lib/api'
import { useRole } from '@/lib/auth'
import { errMsg } from '@/lib/errMsg'
import { fmtCur, fmtDate } from '@/lib/utils'
import { Button, Spinner } from '@/components/ui'
import { BulkReassign } from '@/components/BulkReassign'

const WHY = { spelling: 'Same name, written differently', typo: 'Nearly the same spelling', part: 'One name is part of the other' } as const
const CHANGED = ['cleanup', 'payees', 'categories', 'register-cards', 'ie-full', 'tx-lines', 'payee-rules']

export function CleanupTab() {
  const qc = useQueryClient()
  const { readOnly } = useRole()
  const { data, isLoading, error } = useQuery({ queryKey: ['cleanup'], queryFn: getCleanup, staleTime: 0 })
  const [looking, setLooking] = useState<CleanupPayee | null>(null)
  const refresh = () => CHANGED.forEach(k => qc.invalidateQueries({ queryKey: [k] }))
  const act = useMutation({ mutationFn: (f: () => Promise<unknown>) => f(), onSettled: refresh })
  const run = (f: () => Promise<unknown>) => act.mutate(f)

  if (isLoading) return <div className="p-6"><Spinner /></div>
  if (error || !data) return <div className="p-6 text-sm text-red-600">{errMsg(error, 'The suggestions could not be loaded')}</div>
  return (
    <div className="p-4 sm:p-5 space-y-8">
      <p className="text-sm text-slate-600 max-w-3xl">
        Oikos looks for payees that are probably one under two names, and for transactions whose category does not fit their payee. Nothing changes until you
        choose it, and what you leave as it is does not come back.
      </p>
      {act.isError && <p className="text-sm text-red-600">{errMsg(act.error, 'That did not work')}</p>}

      <section className="space-y-4">
        <h2 className="text-base font-semibold text-slate-800">Possible double payees <span className="text-slate-500 font-normal">({data.payees.length})</span></h2>
        {!data.payees.length && <p className="text-sm text-slate-500">None found.</p>}
        {(['spelling', 'typo', 'part'] as const).map(why => {
          const pairs = data.payees.filter(p => p.why === why)
          return pairs.length > 0 && (
            <div key={why}>
              <h3 className="text-sm font-medium text-slate-600 mb-1">{WHY[why]} ({pairs.length})</h3>
              <ul className="divide-y divide-slate-100 border-y border-slate-100">
                {pairs.map(p => <Pair key={p.key} pair={p} busy={act.isPending || readOnly} look={setLooking}
                  merge={(from, to) => run(() => mergePayees(from, to))} keep={() => run(() => keepCleanup('payees', p.key))} />)}
              </ul>
            </div>
          )
        })}
      </section>

      <section className="space-y-2">
        <h2 className="text-base font-semibold text-slate-800">Categories to check <span className="text-slate-500 font-normal">({data.categories.length})</span></h2>
        <p className="text-sm text-slate-600 max-w-3xl">Nearly all other transactions of these payees have one and the same category. Many of these are probably meant, so look before you change one.</p>
        <ul className="divide-y divide-slate-100 border-y border-slate-100">
          {data.categories.map(c => <Odd key={c.key} c={c} busy={act.isPending || readOnly}
            change={() => run(() => batchReassign({ ids: [c.id], splits: [c.split_id], payees_id: null, categories_id: c.usual_id }))}
            keep={() => run(() => keepCleanup('category', c.key))} />)}
        </ul>
        {!data.categories.length && <p className="text-sm text-slate-500">None found.</p>}
      </section>

      {data.kept > 0 && !readOnly && (
        <p className="text-sm text-slate-500">{data.kept} left as {data.kept === 1 ? 'it is' : 'they are'}.{' '}
          <button type="button" className="underline" disabled={act.isPending} onClick={() => run(askCleanupAgain)}>Show {data.kept === 1 ? 'it' : 'them'} again</button></p>
      )}
      {looking && <BulkReassign title={`Transactions of ${looking.name}`} of={{ payees_id: looking.id }} onClose={() => setLooking(null)} onChanged={refresh} />}
    </div>
  )
}

function Pair({ pair, busy, merge, keep, look }: { pair: CleanupPair; busy: boolean; merge: (from: number, to: number) => void; keep: () => void; look: (p: CleanupPayee) => void }) {
  const [stays, setStays] = useState(pair.keep.id)
  const both = [pair.keep, pair.other]
  return (
    <li className="py-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <div className="flex-1 min-w-[260px] space-y-0.5" role="radiogroup" aria-label="The name that stays">
        {both.map(p => (
          <div key={p.id} className="flex flex-wrap items-center gap-x-2">
            <label className="flex items-center gap-2 cursor-pointer min-w-0">
              <input type="radio" name={`stay-${pair.key}`} checked={stays === p.id} onChange={() => setStays(p.id)} />
              <span className={stays === p.id ? 'font-medium text-slate-800' : 'text-slate-600'}>{p.name}</span>
            </label>
            {p.transactions > 0 ? <button type="button" className="text-xs text-slate-500 underline" onClick={() => look(p)}>
              {p.transactions} transaction{p.transactions === 1 ? '' : 's'}, last {fmtDate(p.last)}</button> : <span className="text-xs text-slate-500">not used</span>}
          </div>
        ))}
        {!pair.same_category && both.every(p => p.transactions > 0) && <p className="text-xs text-amber-700">They have no category in common, so check first.</p>}
      </div>
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => merge(both.find(p => p.id !== stays)!.id, stays)}><ArrowRightLeft size={13} /> Merge</Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={keep}><X size={13} /> Not the same</Button>
      </div>
    </li>
  )
}

function Odd({ c, busy, change, keep }: { c: CleanupCategory; busy: boolean; change: () => void; keep: () => void }) {
  return (
    <li className="py-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <div className="flex-1 min-w-[260px]">
        <div><span className="font-medium text-slate-800">{c.payee}</span> <span className="text-slate-500">{fmtDate(c.date)} · {fmtCur(c.amount, c.currency)} · {c.account}</span></div>
        {(c.description || c.memo) && <div className="text-slate-600">{[c.description, c.memo].filter(Boolean).join(' · ')}</div>}
        <div className="text-slate-600">Now <b className="font-medium">{c.category}</b>; {c.usual_count} others have <b className="font-medium">{c.usual}</b></div>
      </div>
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={change}><ArrowRightLeft size={13} /> Change</Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={keep}><Check size={13} /> It’s right</Button>
      </div>
    </li>
  )
}
