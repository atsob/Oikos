import { useEffect, useState } from 'react'
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { getAccounts } from '@/lib/api'
import { type ChangeAction, type Effect, type RowInfo, conflictsOf, getChange, getChanges, moneyText, undoChange, valueText } from '@/lib/changes'
import { AccountOptions, Badge, Button, Card, CardBody, Input, Select, Spinner } from '@/components/ui'
import { fmtDate, fmtDateTime } from '@/lib/utils'

export function RowLine({ r }: { r: RowInfo }) {
  return (
    <span>
      {r.date && <span className="text-slate-500">{fmtDate(r.date)} · </span>}{r.what}
      {r.quantity != null && <span> · {valueText('Quantity', r.quantity)}</span>}
      {r.amount != null && <b className="font-medium"> · <span className="whitespace-nowrap">{moneyText(r.amount, r.currency)}</span></b>}
      {r.account && <span className="text-slate-500"> · {r.account}</span>}
    </span>
  )
}

// What an undo or a recovery does to the balances and holdings.
export function EffectTable({ effect }: { effect: Effect }) {
  const moved = effect.balances.filter(b => b.before !== b.after)
  return (
    <div className="space-y-2 text-sm">
      {moved.length === 0 && <p className="text-slate-500">No account balance changes.</p>}
      {moved.length > 0 && (
        <table className="text-sm">
          <thead><tr className="text-left text-xs text-slate-500"><th className="pr-6 font-medium">Account</th><th className="pr-6 font-medium text-right">Balance now</th><th className="font-medium text-right">After</th></tr></thead>
          <tbody>{moved.map(b => (
            <tr key={b.account}><td className="pr-6 py-0.5">{b.account}</td><td className="pr-6 text-right tabular-nums">{moneyText(b.before, b.currency)}</td><td className="text-right tabular-nums font-medium">{moneyText(b.after, b.currency)}</td></tr>
          ))}</tbody>
        </table>
      )}
      {effect.holdings.map(h => <div key={h.account + h.security}>{h.security} in {h.account}: {valueText('Quantity', h.before)} → <b className="font-medium">{valueText('Quantity', h.after)}</b></div>)}
      {effect.notes.map(n => <p key={n} className="text-amber-700">⚠️ {n}</p>)}
    </div>
  )
}

function ActionDetailView({ a, onDone }: { a: ChangeAction; onDone: () => void }) {
  const { data, isLoading, error } = useQuery({ queryKey: ['change', a.id], queryFn: () => getChange(a.id), staleTime: 0, retry: false })
  const [busy, setBusy] = useState(false)
  const [problems, setProblems] = useState<string[]>([])
  if (isLoading) return <Spinner />
  if (error || !data) return <p className="text-sm text-amber-700">{conflictsOf(error).join(' ')}</p>
  const undo = async () => {
    setBusy(true); setProblems([])
    try { await undoChange(a.id); onDone() } catch (e) { setProblems(conflictsOf(e)) } finally { setBusy(false) }
  }
  const refused = problems.length ? problems : data.conflicts
  return (
    <div className="space-y-4">
      <ul className="space-y-2 text-sm">
        {data.rows.map((r, i) => (
          <li key={i}>
            <span className={r.op === 'deleted' ? 'text-red-600' : r.op === 'added' ? 'text-green-700' : 'text-blue-700'}>{r.op === 'deleted' ? 'Deleted' : r.op === 'added' ? 'Added' : 'Changed'}</span>{' '}
            <RowLine r={r} />
            {r.categories && r.categories !== '—' && <div className="pl-4 text-xs text-slate-500">Categories: {r.categories}</div>}
            {r.fields.map(f => <div key={f.field} className="pl-4 text-xs"><span className="text-slate-500">{f.field}:</span> {valueText(f.field, f.before)} → <b className="font-medium">{valueText(f.field, f.after)}</b></div>)}
          </li>
        ))}
        {data.more > 0 && <li className="text-slate-500">and {data.more} more</li>}
      </ul>
      {data.undone_at ? <p className="text-sm text-slate-500">Undone {fmtDateTime(data.undone_at)}.</p> : refused.length > 0 ? (
        <div className="text-sm text-amber-700"><p>This cannot be undone as it is:</p>{refused.map(c => <p key={c}>• {c}</p>)}<p className="text-slate-500 mt-1">Undo the later change first, or correct the row by hand.</p></div>
      ) : (
        <div className="space-y-3">
          <div><div className="text-xs font-medium text-slate-500 mb-1">Undoing it</div>{data.effect && <EffectTable effect={data.effect} />}</div>
          <Button size="sm" onClick={undo} disabled={busy}>{busy && <Spinner size={12} />} Undo this change</Button>
        </div>
      )}
    </div>
  )
}

export default function ChangeHistory() {
  const [account, setAccount] = useState('')
  const [typed, setTyped] = useState('')
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  useEffect(() => { const t = window.setTimeout(() => setSearch(typed.trim()), 300); return () => window.clearTimeout(t) }, [typed])
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage, refetch, error } = useInfiniteQuery({
    queryKey: ['changes', account, search],
    queryFn: ({ pageParam }) => getChanges({ account_id: account ? Number(account) : undefined, search: search || undefined, before: pageParam ?? undefined }),
    initialPageParam: null as number | null, getNextPageParam: p => p.next, placeholderData: keepPreviousData, staleTime: 0,
  })
  const actions = data?.pages.flatMap(p => p.actions) ?? []
  const days = data?.pages[0]?.days
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">
        Every change to transactions, their categories and investment transactions{days ? <>, kept for {days} days</> : null}. Open one to see what it changed and to undo it.
      </p>
      <div className="flex flex-wrap gap-3">
        <Select value={account} onChange={e => setAccount(e.target.value)} className="w-full sm:w-72" aria-label="Account"><option value="">All accounts</option><AccountOptions accounts={accounts as Record<string, unknown>[]} /></Select>
        <Input value={typed} onChange={e => setTyped(e.target.value)} placeholder="Payee, security, description or user" className="w-full sm:w-72" aria-label="Search" />
      </div>
      <Card>
        <CardBody className="p-0">
          {isLoading ? <div className="p-4"><Spinner /></div> : error ? <p className="p-4 text-sm text-red-600">{conflictsOf(error).join(' ')}</p> : actions.length === 0 ? <p className="p-4 text-sm text-slate-500">No changes recorded{account || search ? ' for this filter' : ' yet'}.</p> : (
            <ul className="divide-y divide-slate-200">
              {actions.map(a => (
                <li key={a.id}>
                  <button className="w-full text-left px-4 py-3 flex gap-2 hover:bg-slate-50 disabled:cursor-default" disabled={a.too_big} aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? null : a.id)}>
                    <span className="mt-0.5 text-slate-400">{open === a.id ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
                    <span className="min-w-0 flex-1 text-sm">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <b className="font-medium text-slate-800">{a.text}</b>
                        {a.kind === 'redo' && <Badge label="Redo" variant="blue" />}
                        {a.undone_at && <Badge label="Undone" variant="gray" />}
                        <span className="text-xs text-slate-500">{fmtDateTime(a.at)} · {a.user ?? 'Oikos'} · {a.source}</span>
                      </span>
                      {open !== a.id && a.examples.map((r, i) => <span key={i} className="block text-slate-600 truncate"><RowLine r={r} /></span>)}
                      {open !== a.id && !!a.more && <span className="block text-xs text-slate-500">and {a.more} more</span>}
                      {a.too_big && <span className="block text-xs text-slate-500">Too large to undo here. Recover its rows from a backup instead.</span>}
                    </span>
                  </button>
                  {open === a.id && <div className="px-4 pb-4 pl-10"><ActionDetailView a={a} onDone={() => { setOpen(null); refetch() }} /></div>}
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
      {hasNextPage && <Button variant="secondary" size="sm" onClick={() => fetchNextPage()} disabled={isFetchingNextPage}>{isFetchingNextPage && <Spinner size={12} />} Show older</Button>}
    </div>
  )
}
