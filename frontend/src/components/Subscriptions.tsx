import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import Plot from '@/components/Plot'
import { Badge, Button, Card, CardBody, Input, Spinner, Tooltip } from '@/components/ui'
import { useTheme } from '@/lib/themeContext'
import { usePersist } from '@/lib/hooks'
import { fmtDate, fmtEur, fmtNum, plotLayout } from '@/lib/utils'
import { createTemplateFromSubscription, dismissSubscription, getSubscriptions, setSubscriptionKind, type Subscription } from '@/lib/api'
import { useRole } from '@/lib/auth'
import { Check, EyeOff, Eye, Plus, Search, TrendingUp, TrendingDown } from 'lucide-react'

// Subscriptions and regular bills found in the spending history (server side: find_subscriptions in api/routers/recurring.py).
const money = (v: number, cur: string) => cur === 'EUR' ? fmtEur(v) : `${fmtNum(v, 2)} ${cur}`
const PER: Record<string, string> = {
  Weekly: 'weekly', 'Bi-Weekly': 'every 2 weeks', Monthly: 'monthly', 'Bi-Monthly': 'every 2 months',
  Quarterly: 'quarterly', 'Semi-Annual': 'every 6 months', Annual: 'yearly',
}
const LONG = new Set(['Quarterly', 'Semi-Annual', 'Annual'])

function Kpi({ label, value, sub, tip, color }: { label: string; value: string; sub?: string; tip?: string; color?: string }) {
  return (
    <div className="bg-slate-50 rounded-lg p-3">
      <p className="text-xs text-slate-500 mb-1">{tip ? <Tooltip text={tip}>{label}</Tooltip> : label}</p>
      <p className={`text-lg font-bold tabular-nums ${color ?? ''}`}>{value}</p>
      {sub && <p className="text-xs text-slate-400 mt-0.5">{sub}</p>}
    </div>
  )
}

function NextCell({ s }: { s: Subscription }) {
  const d = s.days_to_next
  let note: React.ReactNode = null
  if (s.instalments && s.instalments.left <= 0) note = <span className="text-slate-400">all {s.instalments.of} instalments paid</span>
  else if (!s.active) note = <span className="text-slate-400">stopped? last {fmtDate(s.last_date)}</span>
  else if (d < 0) note = <span className="text-amber-600">expected {-d} day{d === -1 ? '' : 's'} ago</span>
  else if (LONG.has(s.periodicity) && d <= 30) note = <span className="text-amber-600 font-medium">renews in {d} day{d === 1 ? '' : 's'}</span>
  else if (d <= 7) note = <span className="text-slate-500">in {d} day{d === 1 ? '' : 's'}</span>
  return (
    <div>
      <div className="tabular-nums">{fmtDate(s.next_date)}</div>
      {note && <div className="text-xs">{note}</div>}
    </div>
  )
}

export default function Subscriptions({ onOpenTemplate }: { onOpenTemplate?: (id: number) => void }) {
  const { isDark } = useTheme()
  const qc = useQueryClient()
  const { data = [], isLoading, error } = useQuery({ queryKey: ['subscriptions'], queryFn: getSubscriptions })
  const { isAdmin } = useRole()   // the type, the template and hiding are the household's: others only look
  const [kind, setKind] = usePersist<'all' | 'subscription' | 'bill'>('subs_kind', 'all')
  const [showStopped, setShowStopped] = usePersist('subs_show_stopped', false)
  const [showHidden, setShowHidden] = usePersist('subs_show_hidden', false)
  const [search, setSearch] = useState('')
  const [msg, setMsg] = useState<string | null>(null)

  const dismiss = useMutation({
    mutationFn: ({ key, dismissed }: { key: string; dismissed: boolean }) => dismissSubscription(key, dismissed),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['subscriptions'] }),
  })
  const saveKind = useMutation({
    mutationFn: ({ key, kind }: { key: string; kind: 'subscription' | 'bill' | null }) => setSubscriptionKind(key, kind),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['subscriptions'] }),
  })
  const makeTemplate = useMutation({
    mutationFn: (s: Subscription) => createTemplateFromSubscription(s),
    onSuccess: (r, s) => {
      setMsg(`Template created for ${s.name}: ${PER[s.periodicity] ?? s.periodicity}, next on ${fmtDate(s.next_date)}.`)
      qc.invalidateQueries({ queryKey: ['subscriptions'] })
      qc.invalidateQueries({ queryKey: ['recurring-templates'] })
      onOpenTemplate?.(r.id)
    },
    onError: (e: unknown) => setMsg(`Could not create the template: ${e instanceof Error ? e.message : String(e)}`),
  })

  // The overview counts what is running now and not hidden, whatever the filters below show.
  const live = useMemo(() => data.filter(s => s.active && !s.dismissed), [data])
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return data.filter(s =>
      (showStopped || s.active) && (showHidden || !s.dismissed) && (kind === 'all' || s.kind === kind) &&
      (!q || [s.name, s.category, s.account].some(v => String(v ?? '').toLowerCase().includes(q))))
  }, [data, kind, showStopped, showHidden, search])

  const monthly = live.reduce((a, s) => a + s.monthly_eur, 0)
  const ym = new Date().toISOString().slice(0, 7)
  const thisMonth = live.filter(s => s.next_date.slice(0, 7) === ym || s.last_date.slice(0, 7) === ym)
  const renewals = live.filter(s => LONG.has(s.periodicity) && s.days_to_next >= 0 && s.days_to_next <= 30)
  const rises = live.filter(s => s.price_change && s.price_change.to > s.price_change.from)
  const byCat = useMemo(() => {
    const m = new Map<string, number>()
    for (const s of live) {
      const c = (s.category ?? 'Uncategorized').split(':')[0]
      m.set(c, (m.get(c) ?? 0) + s.monthly_eur)
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [live])

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (error) return <p className="text-sm text-red-600 py-6">Could not look for subscriptions: {String((error as Error).message ?? error)}</p>

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-500">
        Payments that come back on a steady rhythm — weekly to yearly — from the same payee and account, found in the last two years of your registers.
        A <b>subscription</b> keeps one price, changed now and then; a <b>regular bill</b>'s amount changes most times, and a purchase or tax paid in instalments (a description ending in "3/10") is a regular bill that ends —
        set the Type yourself where Oikos gets it wrong. Transfers, card instalments and investment cash are left out.
        Create a template to have the next one drafted for you, or hide anything that isn't really recurring.
      </p>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <Kpi label="Active" value={String(live.length)} sub={`${thisMonth.length} charged or due this month`} />
        <Kpi label="Per month" value={fmtEur(monthly)} sub={`${fmtEur(monthly * 12)} a year`} tip="Every active payment turned into a monthly amount (a yearly one counts 1/12) and converted to EUR at the latest rate." />
        <Kpi label="Subscriptions" value={String(live.filter(s => s.kind === 'subscription').length)} sub={`${live.filter(s => s.kind === 'bill').length} regular bills`} />
        <Kpi label="Renewals in 30 days" value={String(renewals.length)} color={renewals.length ? 'text-amber-600' : ''}
          sub={renewals.length ? fmtEur(renewals.reduce((a, s) => a + (s.monthly ? s.amount * s.monthly_eur / s.monthly : s.amount), 0)) : 'none due'} tip="Quarterly, half-yearly and yearly payments expected within the next 30 days — the ones that are easy to forget." />
        <Kpi label="Price rises" value={String(rises.length)} color={rises.length ? 'text-red-600' : ''} sub="latest charge above the one before" />
      </div>

      {msg && <div className="text-sm rounded border border-blue-200 bg-blue-50 text-blue-800 px-3 py-2 flex justify-between gap-2"><span>{msg}</span><button onClick={() => setMsg(null)} className="text-blue-500">×</button></div>}

      <div className="grid grid-cols-1 lg:grid-cols-[280px_minmax(0,1fr)] gap-4 items-start">
        <Card>
          <CardBody>
            <p className="text-sm font-semibold mb-1">By category, per month</p>
            {byCat.length ? (
              <Plot
                data={[{ type: 'pie', hole: 0.55, labels: byCat.map(c => c[0]), values: byCat.map(c => Math.round(c[1] * 100) / 100),
                  textinfo: 'percent', hovertemplate: '%{label}<br>€%{value:,.2f} a month<extra></extra>', sort: false }]}
                layout={{ height: 260, margin: { t: 10, b: 10, l: 10, r: 10 }, showlegend: false, ...plotLayout(isDark),
                  annotations: [{ text: `${fmtEur(monthly)}<br>a month`, showarrow: false, font: { size: 12 } }] }}
                config={{ displayModeBar: false }} style={{ width: '100%' }}
              />
            ) : <p className="text-xs text-slate-400 py-8 text-center">Nothing active.</p>}
            <ul className="text-xs space-y-0.5 mt-1">
              {byCat.map(([c, v]) => (
                <li key={c} className="flex justify-between gap-2"><span className="truncate">{c}</span><span className="tabular-nums text-slate-500">{monthly ? Math.round(v / monthly * 100) : 0}%</span></li>
              ))}
            </ul>
          </CardBody>
        </Card>

        <Card>
          <CardBody>
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <div className="flex rounded border border-slate-200 overflow-hidden text-xs">
                {([['all', 'All'], ['subscription', 'Subscriptions'], ['bill', 'Regular bills']] as const).map(([k, l]) => (
                  <button key={k} onClick={() => setKind(k)} className={`px-2.5 py-1 ${kind === k ? 'bg-blue-600 text-white' : 'hover:bg-slate-50'}`}>{l}</button>
                ))}
              </div>
              <label className="text-xs flex items-center gap-1"><input type="checkbox" checked={showStopped} onChange={e => setShowStopped(e.target.checked)} /> Stopped</label>
              <label className="text-xs flex items-center gap-1"><input type="checkbox" checked={showHidden} onChange={e => setShowHidden(e.target.checked)} /> Hidden</label>
              <div className="relative ml-auto">
                <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <Input className="pl-8 w-48" placeholder="Search…" value={search} onChange={e => setSearch(e.target.value)} />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                  <th className="text-left px-2 py-2">Payee</th>
                  <th className="text-left px-2 py-2">Next payment</th>
                  <th className="text-left px-2 py-2">Account</th>
                  <th className="text-right px-2 py-2">Amount</th>
                  <th className="text-right px-2 py-2"><Tooltip text="What it costs over a year at the latest amount, in its own currency.">Per year</Tooltip></th>
                  <th className="text-left px-2 py-2"><Tooltip text="Subscription: a fixed price that changes now and then. Regular bill: an amount that changes most times. Oikos decides from the charges; pick one to decide yourself (Auto goes back to Oikos's choice).">Type</Tooltip></th>
                  <th className="text-left px-2 py-2">Template</th>
                  <th className="px-2 py-2" />
                </tr></thead>
                <tbody>
                  {rows.map(s => (
                    <tr key={s.key} className={`border-t border-slate-100 ${!s.active || s.dismissed ? 'opacity-60' : ''}`}>
                      <td className="px-2 py-1.5">
                        <div className="font-medium flex items-center gap-1.5">{s.name}
                          {s.instalments ? <Badge label={`instalment ${s.instalments.paid} of ${s.instalments.of}`} />
                            : s.amount_varies && <Badge label="varies" />}
                        </div>
                        <div className="text-xs text-slate-400">{s.category ?? 'Uncategorized'} · {s.charges} charges since {fmtDate(s.first_date)}
                          {s.instalments && s.instalments.left > 0 && <> · {s.instalments.left} left, last on {fmtDate(s.instalments.ends)}</>}</div>
                      </td>
                      <td className="px-2 py-1.5"><NextCell s={s} /></td>
                      <td className="px-2 py-1.5 text-slate-600">{s.account}</td>
                      <td className="px-2 py-1.5 text-right">
                        <div className="tabular-nums">{money(s.amount, s.currency)}</div>
                        <div className="text-xs text-slate-400" title={s.from_template ? `From the template "${s.template?.name}": the charges so far came at another rhythm` : undefined}>
                          {PER[s.periodicity] ?? s.periodicity}{s.from_template && ' · template'}</div>
                        {s.paid_in && <div className="text-xs text-slate-500">in {s.paid_in.parts} {s.paid_in.frequency.toLowerCase()} instalments of {money(s.paid_in.amount, s.currency)}</div>}
                        {s.price_change && (
                          <div className={`text-xs flex items-center justify-end gap-0.5 ${s.price_change.to > s.price_change.from ? 'text-red-600' : 'text-green-700'}`}
                            title={`Changed on ${fmtDate(s.price_change.date)}`}>
                            {s.price_change.to > s.price_change.from ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
                            was {money(s.price_change.from, s.currency)}{s.price_change.per === 'year' && ' a year'}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{money(s.yearly, s.currency)}</td>
                      <td className="px-2 py-1.5">
                        {!isAdmin ? <span className="text-xs text-slate-600">{s.kind === 'bill' ? 'Regular bill' : 'Subscription'}</span> :
                        <select className="text-xs border border-slate-200 rounded px-1 py-0.5 bg-transparent" disabled={saveKind.isPending}
                          value={s.kind_set ? s.kind : 'auto'} title={s.kind_set ? 'Set by you' : `Oikos's choice: ${s.kind === 'bill' ? 'regular bill' : 'subscription'}`}
                          onChange={e => saveKind.mutate({ key: s.key, kind: e.target.value === 'auto' ? null : e.target.value as 'subscription' | 'bill' })}>
                          <option value="auto">Auto ({s.kind_set ? '…' : s.kind === 'bill' ? 'bill' : 'subscription'})</option>
                          <option value="subscription">Subscription</option>
                          <option value="bill">Regular bill</option>
                        </select>}
                      </td>
                      <td className="px-2 py-1.5">
                        {s.template ? (
                          <button className="text-xs text-green-700 flex items-center gap-1 hover:underline" onClick={() => onOpenTemplate?.(s.template!.id)}
                            title={`${s.template.name} · ${s.template.periodicity} · next ${fmtDate(s.template.next_date)}`}>
                            <Check size={12} /> {s.template.periodicity}
                          </button>
                        ) : isAdmin && (
                          <Button size="sm" variant="secondary" disabled={makeTemplate.isPending} onClick={() => makeTemplate.mutate(s)}
                            title="Create a recurring template from the latest charge, with this rhythm and the next date shown">
                            <Plus size={12} /> Template
                          </Button>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        {isAdmin && <button className="text-slate-400 hover:text-slate-700" title={s.dismissed ? 'Show again' : 'Hide: not really a recurring payment'}
                          onClick={() => dismiss.mutate({ key: s.key, dismissed: !s.dismissed })}>
                          {s.dismissed ? <Eye size={14} /> : <EyeOff size={14} />}
                        </button>}
                      </td>
                    </tr>
                  ))}
                  {!rows.length && <tr><td colSpan={8} className="text-center text-slate-400 py-10 text-sm">No recurring payments match.</td></tr>}
                </tbody>
              </table>
            </div>
          </CardBody>
        </Card>
      </div>
    </div>
  )
}
