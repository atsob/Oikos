import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { CalendarClock, CheckCircle2 } from 'lucide-react'
import { Badge, Button, Card, CardBody, Input, Spinner } from '@/components/ui'
import type { AlertRow } from '@/components/alerts'
import { useRole } from '@/lib/auth'
import { SettleForm } from '@/components/Settle'
import { OwedModal } from '@/components/OwedToMe'
import { settledText, type Settlement } from '@/lib/settle'
import { errMsg } from '@/lib/errMsg'
import { fmtCur, fmtDate } from '@/lib/utils'
import { addMissingPending, arrivedMissing, closeMissing, getMissingEntries, reopenMissing, type MissingEntry, type MissingRef } from '@/lib/api'

// Instalments and repayments that did not arrive, and Pending entries whose date has passed: the choices on an alert, and
// Recurring → Missing with all of them. Server: database/instalments.py.

function useRefresh() {
  const qc = useQueryClient()
  // The alerts take seconds to compute, so the one that was answered is taken off the list instead of reading them all again.
  return (m: MissingRef, reopened = false) => {
    if (reopened) void qc.invalidateQueries({ queryKey: ['triggered-alerts'] })
    else qc.setQueryData<AlertRow[]>(['triggered-alerts'], old => old?.filter(a => {
      const x = a.missing as MissingRef | undefined
      return !(x && x.id === m.id && x.kind === m.kind)
    }))
    for (const key of ['missing-entries', 'accounts', 'transactions']) void qc.invalidateQueries({ queryKey: [key], exact: false })
  }
}

/** What to do about one of them. "Add as Pending" asks for the date of the first one. */
export function MissingActions({ m }: { m: MissingRef }) {
  const { canWrite } = useRole()
  const refresh = useRefresh()
  const [first, setFirst] = useState<string | null>(null)
  const done = { onSuccess: () => refresh(m) }
  const [closing, setClosing] = useState<'finished' | 'ignored' | null>(null)
  const close = useMutation({ mutationFn: (s: Settlement) => closeMissing(m.id, m.kind, closing ?? 'ignored', s), ...done })
  const arrived = useMutation({ mutationFn: () => arrivedMissing(m.id), ...done })
  const add = useMutation({ mutationFn: (date: string) => addMissingPending(m.id, date), ...done })
  if (!canWrite) return null
  const busy = close.isPending || arrived.isPending || add.isPending
  const error = close.error ?? arrived.error ?? add.error
  return (
    <div className="space-y-1.5" onClick={e => e.stopPropagation()}>
      {closing ? (
        <SettleForm left={m.remaining} count={m.left} each={m.remaining / m.left} currency={m.currency} incoming={m.incoming} busy={busy}
          action={closing === 'finished' ? 'Finished early' : 'Ignore'} onDone={s => close.mutate(s)} onCancel={() => setClosing(null)} />
      ) : first !== null ? (
        <div className="flex items-center gap-2 flex-wrap text-xs text-slate-600">
          <label className="flex items-center gap-2">{m.left > 1 ? `Add ${m.left} as Pending, the first on` : 'Add it as Pending on'}
            <Input type="date" className="w-36 py-1" value={first} onChange={e => setFirst(e.target.value)} />
          </label>
          <Button size="sm" disabled={busy || !first} onClick={() => add.mutate(first)}>Add</Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setFirst(null)}>Cancel</Button>
        </div>
      ) : (
        <div className="flex gap-2 flex-wrap">
          {m.can_add && <Button size="sm" variant="secondary" disabled={busy} onClick={() => setFirst(m.next_date ?? '')} title="Enter what is left, on future dates; today's balance does not change">Add as Pending</Button>}
          {m.kind === 'stopped' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => setClosing('finished')} title="Nothing more is to come">Finished early</Button>}
          {m.kind === 'pending' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => arrived.mutate()} title="The bank has booked it: mark it cleared">It went through</Button>}
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setClosing('ignored')} title="Do not tell me about this one again">Ignore</Button>
        </div>
      )}
      {error != null && <p role="alert" className="text-xs text-red-600">{errMsg(error, 'That did not work.')}</p>}
    </div>
  )
}

// the rhythm of a series (database/instalments.py) → the choice in Owed to me
const EVERY: Record<string, string> = { 'days 7': 'Weekly', 'days 14': 'Every 2 weeks', 'months 1': 'Monthly', 'months 2': 'Every 2 months', 'months 3': 'Quarterly', 'months 6': 'Every 6 months', 'months 12': 'Yearly' }

const KIND: Record<MissingEntry['kind'], string> = { stopped: 'Stopped', skipped: 'One missing', pending: 'Still Pending' }

function what(m: MissingEntry) {
  if (m.kind === 'pending') return `Due on ${fmtDate(m.due)}, and not cleared yet`
  const noun = m.amount > 0 ? 'repayment' : 'instalment'
  if (m.kind === 'skipped') return `${noun} ${m.number}/${m.total} is not there, and the later ones are; it was due around ${fmtDate(m.due)}`
  return `${noun} ${m.number}/${m.total} was due around ${fmtDate(m.due)}; ${m.left} left (${fmtCur(m.remaining, m.currency)})${m.late > 1 ? `, ${m.late} of them late` : ''}`
}

export function MissingTab() {
  const { data = [], isLoading, error } = useQuery({ queryKey: ['missing-entries'], queryFn: getMissingEntries })
  const { canWrite, isAdmin } = useRole()
  const [owed, setOwed] = useState<MissingEntry | null>(null)
  const navigate = useNavigate()
  const refresh = useRefresh()
  const [showClosed, setShowClosed] = useState(false)
  const reopen = useMutation({ mutationFn: (m: MissingEntry) => reopenMissing(m.id, m.kind), onSuccess: (_r, m) => refresh(m, true) })
  if (isLoading) return <div className="flex justify-center py-8"><Spinner /></div>
  if (error) return <p role="alert" className="text-sm text-red-600">{errMsg(error, 'Could not read the list.')}</p>
  const open = data.filter(m => !m.closed), closed = data.filter(m => m.closed)
  const card = (m: MissingEntry) => (
    <Card key={`${m.id}-${m.kind}`}>
      <CardBody className="py-3 space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2 flex-wrap text-sm">
              <span className="font-medium text-slate-800">{m.name}</span>
              <Badge label={KIND[m.kind]} variant="yellow" />
              {m.closed && <Badge label={m.closed === 'finished' ? 'Finished early' : 'Ignored'} variant="gray" />}
            </div>
            <p className="text-xs text-slate-600 first-letter:uppercase">{what(m)}</p>
            <p className="text-xs text-slate-500">
              {m.payee && m.payee !== m.name ? `${m.payee} · ` : ''}{m.account} ·{' '}
              <button className="text-blue-600 hover:underline" onClick={() => navigate(`/register?accountsId=${m.accounts_id}&transactionId=${m.last_id}&from=report`)}>
                {m.kind === 'pending' ? 'open it' : `latest entry ${fmtDate(m.last_date)}`}
              </button>
            </p>
          </div>
          <span className={`shrink-0 text-sm font-semibold ${m.amount < 0 ? 'text-red-600' : 'text-green-600'}`}>{fmtCur(m.amount, m.currency)}</span>
        </div>
        {m.closed && <p className="text-xs text-slate-600">{fmtCur(m.remaining, m.currency)} {m.incoming ? 'not repaid' : 'not paid'}{settledText(m.reason, m.note) && ` · ${settledText(m.reason, m.note)}`}</p>}
        {!m.closed && isAdmin && m.kind === 'stopped' && m.incoming && m.payees_id != null && (
          <button className="text-xs text-blue-600 hover:underline" onClick={() => setOwed(m)}>Follow it in Owed to me</button>
        )}
        {!m.closed ? <MissingActions m={m} />
          : canWrite && <Button size="sm" variant="secondary" disabled={reopen.isPending} onClick={() => reopen.mutate(m)}>Watch it again</Button>}
      </CardBody>
    </Card>
  )
  return (
    <div className="space-y-3 max-w-2xl">
      <p className="text-xs text-slate-500">
        <CalendarClock size={13} className="inline mr-1" />
        Series numbered in their description (3/12) that stopped before the last one, and Pending entries whose date has passed, 10 days after the expected date. Each is also an alert on the Dashboard.
      </p>
      {open.length ? open.map(card) : (
        <div className="text-center text-slate-400 py-12">
          <CheckCircle2 size={36} className="mx-auto mb-3 opacity-30" />
          <p className="text-sm">Nothing is missing.</p>
        </div>
      )}
      {closed.length > 0 && (
        <button className="text-xs text-blue-600 hover:underline" onClick={() => setShowClosed(v => !v)}>
          {showClosed ? 'Hide' : 'Show'} the {closed.length} you closed
        </button>
      )}
      {showClosed && closed.map(card)}
      {owed && <OwedModal currency={owed.currency} onClose={() => setOwed(null)} start={{ title: owed.name, people: [{ payees_id: String(owed.payees_id), amount: String(Math.abs(owed.amount)) }],
        repayments: String(owed.total), first_due: owed.first_date, every: EVERY[(owed.every ?? []).join(' ')] ?? 'Monthly', currency_of: owed.last_id }} />}
    </div>
  )
}
