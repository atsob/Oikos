import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getAccounts } from '@/lib/api'
import { type RecoverPreview, conflictsOf, recoverClose, recoverLoad, recoverRestore, recoverRows, recoverStatus, valueText } from '@/lib/changes'
import { EffectTable, RowLine } from '@/components/ChangeHistory'
import { AccountOptions, Badge, Button, Card, CardBody, CardHeader, CardTitle, DateInput, Input, Select, Spinner } from '@/components/ui'

// Tools → Backup & Restore → Recover rows: put back single transactions from a backup, leaving everything else as it is (database/recover.py).
export default function RecoverRows({ backups }: { backups: { filename: string; modified: string }[] }) {
  const qc = useQueryClient()
  const [file, setFile] = useState('')
  const [kind, setKind] = useState<'transactions' | 'investments'>('transactions')
  const [account, setAccount] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [typed, setTyped] = useState('')
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState(false)
  const [picked, setPicked] = useState<{ transactions: number[]; investments: number[] }>({ transactions: [], investments: [] })
  const [preview, setPreview] = useState<RecoverPreview | null>(null)
  const [done, setDone] = useState<RecoverPreview | null>(null)
  const [problems, setProblems] = useState<string[]>([])
  useEffect(() => { const t = window.setTimeout(() => setSearch(typed.trim()), 300); return () => window.clearTimeout(t) }, [typed])

  const { data: st } = useQuery({ queryKey: ['recover-status'], queryFn: recoverStatus, staleTime: 0, refetchInterval: q => q.state.data?.state === 'loading' ? 1000 : false })
  const ready = st?.state === 'ready'
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const rows = useQuery({
    queryKey: ['recover-rows', st?.filename, kind, account, from, to, search, status], enabled: ready, staleTime: 0,
    queryFn: () => recoverRows({ kind, account_id: account ? Number(account) : undefined, date_from: from || undefined, date_to: to || undefined, search: search || undefined, status_changes: status }),
  })

  const reset = () => { setPicked({ transactions: [], investments: [] }); setPreview(null); setProblems([]) }
  const failed = (e: unknown) => { setPreview(null); setProblems(conflictsOf(e)) }
  const load = useMutation({ mutationFn: recoverLoad, onSuccess: d => { reset(); setDone(null); qc.setQueryData(['recover-status'], d) }, onError: failed })
  const close = useMutation({ mutationFn: recoverClose, onSuccess: d => { reset(); setDone(null); qc.setQueryData(['recover-status'], d) }, onError: failed })
  const look = useMutation({ mutationFn: () => recoverRestore(picked), onSuccess: d => { setProblems([]); setDone(null); setPreview(d) }, onError: failed })
  const save = useMutation({
    mutationFn: () => recoverRestore({ ...picked, token: preview!.token }),
    onSuccess: d => { reset(); setDone(d); qc.invalidateQueries({ predicate: q => q.queryKey[0] !== 'recover-status' }) }, onError: failed,
  })

  const n = picked.transactions.length + picked.investments.length
  const toggle = (id: number) => { setPreview(null); setPicked(p => ({ ...p, [kind]: p[kind].includes(id) ? p[kind].filter(x => x !== id) : [...p[kind], id] })) }
  const listed = rows.data?.rows ?? []
  const all = listed.length > 0 && listed.every(r => picked[kind].includes(r.id))

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">
        Put back single transactions as they were in a backup. Everything else stays as it is now. For a recent change, <b>Change History</b> is quicker.
      </p>
      <Card>
        <CardHeader><CardTitle>1. Choose a backup</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="flex flex-wrap gap-3 items-center">
            <Select value={file || st?.filename || ''} onChange={e => setFile(e.target.value)} className="w-full sm:w-96" aria-label="Backup">
              <option value="">Choose a backup…</option>
              {backups.map(b => <option key={b.filename} value={b.filename}>{b.modified.slice(0, 16).replace('T', ' ')} · {b.filename}</option>)}
            </Select>
            <Button onClick={() => load.mutate(file || st?.filename || '')} disabled={!(file || st?.filename) || load.isPending || st?.state === 'loading'}>
              {(load.isPending || st?.state === 'loading') && <Spinner size={14} />} {st?.state === 'loading' ? 'Loading…' : 'Load'}
            </Button>
            {(ready || st?.state === 'error') && <Button variant="secondary" onClick={() => close.mutate()} disabled={close.isPending}>Close backup</Button>}
          </div>
          {st?.state === 'error' && <p className="text-sm text-red-600">The backup could not be loaded. {st.message}</p>}
          {ready && <p className="text-sm text-slate-600">Loaded: the backup of <b className="font-medium">{st.backup_time}</b>, next to your data and separate from it.</p>}
        </CardBody>
      </Card>

      {ready && (
        <Card>
          <CardHeader><CardTitle>2. Choose what to recover</CardTitle></CardHeader>
          <CardBody className="space-y-3">
            <div className="flex flex-wrap gap-3 items-center">
              <Select value={kind} onChange={e => setKind(e.target.value as typeof kind)} className="w-full sm:w-52" aria-label="Kind"><option value="transactions">Cash transactions</option><option value="investments">Investment transactions</option></Select>
              <Select value={account} onChange={e => setAccount(e.target.value)} className="w-full sm:w-64" aria-label="Account"><option value="">All accounts</option><AccountOptions accounts={accounts as Record<string, unknown>[]} /></Select>
              <label className="flex items-center gap-2 text-sm text-slate-600">From <DateInput value={from} onChange={e => setFrom(e.target.value)} /></label>
              <label className="flex items-center gap-2 text-sm text-slate-600">To <DateInput value={to} onChange={e => setTo(e.target.value)} /></label>
              <Input value={typed} onChange={e => setTyped(e.target.value)} placeholder={kind === 'transactions' ? 'Payee or description' : 'Security or description'} className="w-full sm:w-56" aria-label="Search" />
              {kind === 'transactions' && <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={status} onChange={e => setStatus(e.target.checked)} /> Include rows where only Cleared or Reconciled changed</label>}
            </div>
            {rows.isLoading ? <Spinner /> : rows.error ? <p className="text-sm text-red-600">{conflictsOf(rows.error).join(' ')}</p> : listed.length === 0 ? (
              <p className="text-sm text-slate-500">Nothing was deleted or changed since this backup{account || from || to || search ? ' for this filter' : ''}.</p>
            ) : (
              <>
                <label className="flex items-center gap-2 text-sm text-slate-600">
                  <input type="checkbox" checked={all} onChange={() => { setPreview(null); setPicked(p => ({ ...p, [kind]: all ? p[kind].filter(id => !listed.some(r => r.id === id)) : [...new Set([...p[kind], ...listed.map(r => r.id)])] })) }} />
                  {rows.data!.deleted} deleted and {rows.data!.changed} changed since the backup{rows.data!.total > listed.length ? `; the latest ${listed.length} are shown, use the filters for the rest` : ''}
                </label>
                <ul className="border border-slate-200 rounded-lg divide-y divide-slate-200 max-h-[28rem] overflow-auto">
                  {listed.map(r => (
                    <li key={r.id}>
                      <label className="flex gap-3 px-3 py-2 text-sm cursor-pointer hover:bg-slate-50">
                        <input type="checkbox" className="mt-1" checked={picked[kind].includes(r.id)} onChange={() => toggle(r.id)} />
                        <span className="min-w-0">
                          <Badge label={r.op === 'deleted' ? 'Deleted' : 'Changed'} variant={r.op === 'deleted' ? 'red' : 'blue'} /> <RowLine r={r} />
                          {r.transfer && r.other_account && <span className="text-slate-500"> ⇄ {r.other_account}</span>}
                          {r.op === 'deleted' && r.categories && <span className="block text-xs text-slate-500">Categories: {r.categories}</span>}
                          {r.fields.map(f => <span key={f.field} className="block text-xs"><span className="text-slate-500">{f.field}:</span> in the backup <b className="font-medium">{valueText(f.field, f.before)}</b>, now {valueText(f.field, f.after)}</span>)}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {n > 0 && !preview && <Button onClick={() => look.mutate()} disabled={look.isPending}>{look.isPending && <Spinner size={14} />} Preview {n} row{n === 1 ? '' : 's'}</Button>}
          </CardBody>
        </Card>
      )}

      {problems.length > 0 && <div className="rounded-md border border-amber-200 bg-amber-50 text-amber-800 px-4 py-2.5 text-sm"><p>Nothing was changed:</p>{problems.map(p => <p key={p}>• {p}</p>)}</div>}

      {preview && (
        <Card>
          <CardHeader><CardTitle>3. Check and save</CardTitle></CardHeader>
          <CardBody className="space-y-4">
            <ul className="text-sm space-y-1 max-h-64 overflow-auto">
              {preview.rows.map((r, i) => <li key={i}><span className="text-green-700">{r.op === 'restored' ? 'Put back' : 'Changed back'}</span> <RowLine r={r} />{!r.chosen && <span className="text-xs text-slate-500"> (belongs with a chosen row)</span>}</li>)}
            </ul>
            <EffectTable effect={preview} />
            <div className="flex gap-2">
              <Button onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending && <Spinner size={14} />} Recover {preview.rows.length} row{preview.rows.length === 1 ? '' : 's'}</Button>
              <Button variant="secondary" onClick={() => setPreview(null)}>Cancel</Button>
            </div>
          </CardBody>
        </Card>
      )}
      {done && <div className="rounded-md border border-green-200 bg-green-50 text-green-800 px-4 py-2.5 text-sm">✅ {done.rows.length} row{done.rows.length === 1 ? '' : 's'} recovered. It is in the Change History, where it can be undone.</div>}
    </div>
  )
}
