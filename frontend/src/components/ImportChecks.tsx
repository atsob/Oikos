import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import { Card, CardHeader, CardTitle, CardBody, Button, Select, Spinner } from '@/components/ui'
import { getImportChecks, saveImportChecks, runImportCheck, type ImportCheckResult, type ImportCheckImporter } from '@/lib/api'
import { fmtDateTime } from '@/lib/utils'

const KINDS = [['import', 'to import', 'in the bank or broker, not in Oikos'], ['update', 'to update', 'in both with another amount or date, or a possible duplicate'],
  ['reconcile', 'to reconcile', 'the same in both, not reconciled yet']] as const

/** "at 08:00 and 20:00", or "every 2 hours, from 08:00". */
function when(every: number, at: string) {
  const [h, m] = at.split(':').map(Number)
  if (every < 8) return every === 1 ? `every hour, at ${String(m).padStart(2, '0')} minutes past` : `every ${every} hours, counted from ${at}`
  const times = Array.from({ length: 24 / every }, (_, i) => `${String((h + i * every) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`).sort()
  return `every day at ${times.length > 1 ? `${times.slice(0, -1).join(', ')} and ${times[times.length - 1]}` : times[0]}`
}

function Result({ r, expired }: { r: ImportCheckResult; expired?: boolean }) {
  if (expired || r.status === 'expired') return <span className="text-red-600">Access expired, connect again</span>
  const n = r.counts
  const parts = n ? KINDS.filter(([k]) => n[k] > 0).map(([k, label]) => `${n[k]} ${label}`) : []
  return (
    <>
      {r.status === 'error' && <span className="flex items-start gap-1 text-amber-700 break-words"><AlertTriangle size={13} className="shrink-0 mt-0.5" />{r.message}</span>}
      {parts.length > 0 ? <span className="text-slate-800">{parts.join(', ')}</span>
        : r.status === 'ok' ? <span className="text-green-700">Nothing to do</span>
        : r.status === 'empty' ? <span className="text-slate-500" title="It sent no transactions. Some banks also do this when they were read too often in a day, so it is not taken as proof that there is nothing new.">No transactions sent</span>
        : r.status === null ? <span className="text-slate-400">Not checked yet</span> : null}
    </>
  )
}

const checkedAt = (r: ImportCheckResult) => r.checked_at ? fmtDateTime(r.checked_at) : '—'

/** Importers → Background Checks: which banks and brokers Oikos asks by itself for new transactions, when, and what it found.
 *  The checks only look (data/import_checks.py); what they find is an alert in the Dashboard's Imports group. */
export function ImportChecks() {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['import-checks'], queryFn: getImportChecks,
    refetchInterval: s => s.state.data?.importers.some(i => i.running) ? 2500 : false })
  const save = useMutation({ mutationFn: saveImportChecks, onSuccess: d => { qc.setQueryData(['import-checks'], d); qc.invalidateQueries({ queryKey: ['triggered-alerts'] }) } })
  const runNow = useMutation({ mutationFn: runImportCheck, onSuccess: () => qc.invalidateQueries({ queryKey: ['import-checks'] }) })
  const anyRunning = !!q.data?.importers.some(i => i.running)
  useEffect(() => { if (!anyRunning) qc.invalidateQueries({ queryKey: ['triggered-alerts'] }) }, [anyRunning, qc])
  if (q.isLoading) return <div className="flex items-center gap-2 text-sm text-slate-500"><Spinner size={14} /> Loading…</div>
  if (!q.data) return <p className="text-sm text-red-600">The background checks could not be loaded.</p>
  const { kinds, importers, max_days } = q.data
  const set = (id: string, v: Partial<ImportCheckImporter>) => save.mutate({ [id]: v })

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader><CardTitle>Background Checks</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <p className="text-sm text-slate-600">
            Oikos can ask your connected banks and brokers for new transactions by itself and compare them with what you have. It never imports or changes
            anything: when there is something to do you get an alert on the Dashboard, which opens the importer for you to review and apply.
          </p>
          <div>
            <p className="text-xs font-medium text-slate-500 mb-1">Alert me when there are transactions:</p>
            <div className="flex flex-wrap gap-x-5 gap-y-1">
              {KINDS.map(([k, label, hint]) => (
                <label key={k} className="flex items-center gap-2 text-sm cursor-pointer" title={hint}>
                  <input type="checkbox" className="rounded" checked={kinds[k]} disabled={save.isPending} onChange={e => save.mutate({ kinds: { [k]: e.target.checked } })} /> {label}
                </label>
              ))}
            </div>
          </div>
          {save.isError && <p className="text-sm text-red-600">Not saved. Try again.</p>}
        </CardBody>
      </Card>

      {importers.map(i => (
        <Card key={i.id}>
          <CardHeader>
            <div className="flex flex-wrap items-center gap-3 justify-between">
              <label className={`flex items-center gap-2 ${i.connected ? 'cursor-pointer' : 'opacity-60'}`}>
                <input type="checkbox" className="rounded" checked={i.connected && i.enabled} disabled={!i.connected || save.isPending}
                  aria-label={`Check ${i.name} in the background`} onChange={e => set(i.id, { enabled: e.target.checked })} />
                <CardTitle>{i.name}</CardTitle>
              </label>
              {i.connected && i.enabled && (
                <Button size="sm" variant="secondary" disabled={i.running || runNow.isPending} onClick={() => runNow.mutate(i.id)}>
                  {i.running ? <><Spinner size={13} /> Checking…</> : 'Check now'}
                </Button>
              )}
            </div>
          </CardHeader>
          {!i.connected ? (
            <CardBody><p className="text-sm text-slate-500">{i.id === 'eb' ? 'Not connected. Connect a bank and link its accounts in Bank → Enable Banking.'
              : `Not connected. Enter its details and choose its account in Brokerage → ${i.name}.`}</p></CardBody>
          ) : i.enabled && (
            <CardBody className="space-y-3">
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor={`every-${i.id}`}>How often</label>
                  <Select id={`every-${i.id}`} value={i.every_hours} disabled={i.choices.length < 2} onChange={e => set(i.id, { every_hours: Number(e.target.value) })}>
                    {i.choices.map(h => <option key={h} value={h}>{h === 24 ? 'Once a day' : h === 12 ? 'Twice a day' : h === 8 ? '3 times a day' : h === 1 ? 'Every hour' : `Every ${h} hours`}</option>)}
                  </Select>
                </div>
                <Field key={`at-${i.at}`} id={`at-${i.id}`} label="Starting at" type="time" value={i.at} onSave={v => set(i.id, { at: v })} />
                <Field key={`days-${i.days}`} id={`days-${i.id}`} label="Days to look back" type="number" value={String(i.days)} max={max_days}
                  onSave={v => set(i.id, { days: Math.min(max_days, Math.max(1, Math.round(Number(v)) || 30)) })} />
                <span className="text-xs text-slate-500 pb-2">
                  Checked {when(i.every_hours, i.at)}.
                  {i.id === 'eb' ? ' Banks allow only a few reads a day.' : i.id === 'ib' ? ' IB makes a new statement once a day.' : ''}
                </span>
              </div>
              {i.accounts ? <BankAccounts i={i} busy={save.isPending} onExclude={exclude => set(i.id, { exclude })} /> : (
                <p className="text-sm"><Result r={i} /> <span className="text-xs text-slate-500 ml-2">Last checked: {checkedAt(i)}</span></p>
              )}
            </CardBody>
          )}
        </Card>
      ))}
      <p className="text-xs text-slate-500">
        Importers that read a file (statements, Revolut, QIF, Capital.com, FXPro, Alpha Finance) cannot be checked in the background.
        Telegram can send these alerts too: Tools → System → App Settings → Telegram Alerts, group Imports.
      </p>
    </div>
  )
}

/** A field saved when you leave it or press Enter, not at every key. */
function Field({ id, label, type, value, max, onSave }: { id: string; label: string; type: 'time' | 'number'; value: string; max?: number; onSave: (v: string) => void }) {
  const [v, setV] = useState(value)
  const commit = () => { if (v && v !== value) onSave(v); else setV(value) }
  return (
    <div>
      <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor={id}>{label}</label>
      <input id={id} type={type} value={v} min={type === 'number' ? 1 : undefined} max={max} onChange={e => setV(e.target.value)} onBlur={commit}
        onKeyDown={e => { if (e.key === 'Enter') commit() }} className="w-28 border border-slate-300 rounded px-2 py-1.5 text-sm" />
    </div>
  )
}

function BankAccounts({ i, busy, onExclude }: { i: ImportCheckImporter; busy: boolean; onExclude: (ids: number[]) => void }) {
  const accounts = i.accounts!, out = new Set(i.exclude ?? [])
  const all = accounts.every(a => !out.has(a.id))
  return (
    <div className="overflow-x-auto">
      <table data-cards className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-slate-500 border-b border-slate-200">
            <th className="py-1.5 pr-3"><label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" className="rounded" checked={all} disabled={busy} onChange={e => onExclude(e.target.checked ? [] : accounts.map(a => a.id))} /> Account</label></th>
            <th className="py-1.5 pr-3">Bank</th><th className="py-1.5 pr-3">Found</th><th className="py-1.5">Last checked</th>
          </tr>
        </thead>
        <tbody>
          {accounts.map(a => {
            const on = !out.has(a.id)
            return (
              <tr key={a.id} className={`border-b border-slate-100 ${on ? '' : 'text-slate-400'}`}>
                <td className="py-1.5 pr-3"><label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" className="rounded" checked={on} disabled={busy}
                    onChange={() => onExclude(on ? [...out, a.id] : [...out].filter(x => x !== a.id))} /> {a.name}</label></td>
                <td className="py-1.5 pr-3" data-label="Bank">{a.bank}</td>
                <td className="py-1.5 pr-3" data-label="Found">{on ? <Result r={a} expired={a.expired} /> : 'Left out'}</td>
                <td className="py-1.5 whitespace-nowrap text-xs text-slate-500" data-label="Last checked">{on ? checkedAt(a) : ''}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
