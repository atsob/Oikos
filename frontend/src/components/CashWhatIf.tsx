import { useMemo, useState } from 'react'
import { Plus, X } from 'lucide-react'
import Plot from '@/components/Plot'
import Notice from '@/components/Notice'
import { Button, Input, Select, Tooltip } from '@/components/ui'
import { useTheme } from '@/lib/themeContext'
import { fmtDate, fmtEur, plotLayout, todayLocal } from '@/lib/utils'
import { whatIfDates, type WhatIfItem } from '@/lib/whatIf'

export interface WhatIfAccount { account_id: number; name: string; type: string; floor_eur: number | null; series?: number[] }
const DAY = 86_400_000
const at = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d) }
const low = (s: number[]) => s.reduce((b, v, i) => v < s[b] ? i : b, 0)

/** Try purchases or income on the forecast: how low would the accounts go, and when? Nothing here is saved as a transaction. */
export function CashWhatIf({ from, accounts, items, onItems }: { from: string; accounts: WhatIfAccount[]; items: WhatIfItem[]; onItems: (i: WhatIfItem[]) => void }) {
  const { isDark } = useTheme()
  const cash = useMemo(() => accounts.filter(a => (a.type === 'Checking' || a.type === 'Savings') && a.series?.length), [accounts])
  const [name, setName] = useState('')
  const [date, setDate] = useState(todayLocal())
  const [amount, setAmount] = useState('')
  const [kind, setKind] = useState<'out' | 'in'>('out')
  const [account, setAccount] = useState('')
  const [repeat, setRepeat] = useState<WhatIfItem['repeat']>('once')
  const value = parseFloat(amount.replace(',', '.'))
  const valid = Number.isFinite(value) && value > 0 && /^\d{4}-\d\d-\d\d$/.test(date)

  const calc = useMemo(() => {
    if (!cash.length) return null
    const n = Math.min(...cash.map(a => a.series!.length))
    const dayOf = (i: number) => new Date(at(from) + i * DAY).toISOString().slice(0, 10)
    const last = dayOf(n - 1)
    const change = (keep: (i: WhatIfItem) => boolean) => {
      const d = new Array<number>(n).fill(0)
      for (const i of items) if (i.on && keep(i)) for (const on of whatIfDates(i, last)) d[Math.max(0, Math.round((at(on) - at(from)) / DAY))] += i.amount
      let run = 0
      return d.map(v => (run += v))
    }
    const row = (key: string, label: string, before: number[], floor: number | null, delta: number[]) => {
      const after = before.map((v, i) => v + delta[i])
      const b = low(before), a = low(after)
      return { key, label, before, after, floor, changed: delta.some(v => v !== 0), lowBefore: before[b], dateBefore: dayOf(b), lowAfter: after[a], dateAfter: dayOf(a), endAfter: after[n - 1] }
    }
    const total = Array.from({ length: n }, (_, i) => cash.reduce((s, a) => s + a.series![i], 0))
    return {
      days: Array.from({ length: n }, (_, i) => dayOf(i)), last,
      total: row('total', 'All checking and savings accounts', total, null, change(i => i.accountId == null || cash.some(a => a.account_id === i.accountId))),
      rows: cash.map(a => row(String(a.account_id), a.name, a.series!.slice(0, n), a.floor_eur, change(i => i.accountId === a.account_id))).filter(r => r.changed),
    }
  }, [cash, items, from])

  const add = () => {
    onItems([...items, { id: String(crypto.getRandomValues(new Uint32Array(1))[0]), name: name.trim() || (kind === 'out' ? 'Purchase' : 'Income'), date, amount: kind === 'out' ? -value : value, accountId: account ? Number(account) : null, repeat, on: true }])
    setName(''); setAmount('')
  }
  const active = items.some(i => i.on)
  const under = calc ? [calc.total, ...calc.rows].filter(r => r.lowAfter < (r.floor ?? 0) - 0.005) : []
  return (
    <div className="border border-violet-200 rounded-lg p-3 space-y-3" data-testid="what-if">
      <h3 className="text-sm font-semibold text-slate-700"><Tooltip text="Add a possible purchase or income and see how low your balances would go within the horizon. It is not saved as a transaction and changes nothing else; it stays here until you remove it.">🧪 What if…</Tooltip></h3>
      <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); if (valid) add() }}>
        <Select className="w-28" value={kind} onChange={e => setKind(e.target.value as 'out' | 'in')} aria-label="Pay or receive"><option value="out">I pay</option><option value="in">I receive</option></Select>
        <Input className="w-28 text-right" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="Amount (€)" aria-label="What-if amount" />
        <Input className="w-40" value={name} onChange={e => setName(e.target.value)} placeholder="for, e.g. a car" aria-label="What it is for" />
        <Input type="date" className="w-36" value={date} onChange={e => setDate(e.target.value)} aria-label="What-if date" />
        <Select className="w-32" value={repeat} onChange={e => setRepeat(e.target.value as WhatIfItem['repeat'])} aria-label="How often"><option value="once">Once</option><option value="monthly">Every month</option><option value="yearly">Every year</option></Select>
        <Select className="w-52" value={account} onChange={e => setAccount(e.target.value)} aria-label="What-if account"><option value="">No particular account</option>{cash.map(a => <option key={a.account_id} value={a.account_id}>{a.name}</option>)}</Select>
        <Button size="sm" type="submit" disabled={!valid}><Plus size={13} /> Add</Button>
      </form>
      {items.length > 0 && <div className="flex flex-wrap gap-2">
        {items.map(i => (
          <span key={i.id} className={`inline-flex items-center gap-1.5 text-xs rounded-full border px-2.5 py-1 ${i.on ? 'border-violet-300 bg-violet-50 text-violet-900' : 'border-slate-200 text-slate-400'}`}>
            <input type="checkbox" checked={i.on} aria-label={`Count ${i.name}`} onChange={e => onItems(items.map(o => o.id === i.id ? { ...o, on: e.target.checked } : o))} />
            {i.name} · {fmtEur(i.amount)} · {fmtDate(i.date)}{i.repeat !== 'once' && `, ${i.repeat}`}{i.accountId != null && ` · ${cash.find(a => a.account_id === i.accountId)?.name ?? 'an account not shown here'}`}
            {calc && i.on && whatIfDates(i, calc.last).length === 0 && <span className="text-amber-700">after the horizon</span>}
            <button onClick={() => onItems(items.filter(o => o.id !== i.id))} aria-label={`Remove ${i.name}`} className="hover:text-red-600"><X size={12} /></button>
          </span>
        ))}
      </div>}
      {!calc && <p className="text-xs text-slate-400">No checking or savings account in this selection to project.</p>}
      {calc && active && <>
        <Notice level={under.length ? 'critical' : 'ok'}>
          {under.length ? <>{under.map(r => `${r.label} would fall to ${fmtEur(r.lowAfter)} on ${fmtDate(r.dateAfter)}`).join('; ')}.</> : <>It fits: together, your checking and savings accounts would not go below {fmtEur(calc.total.lowAfter)} (on {fmtDate(calc.total.dateAfter)}).</>}
        </Notice>
        <div className="overflow-x-auto border border-slate-200 rounded-lg" data-sheet="What if">
          <table data-cards className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide"><tr><th className="px-3 py-2 text-left">Account</th><th className="px-3 py-2 text-right">Lowest now (€)</th><th className="px-3 py-2 text-left">On</th><th className="px-3 py-2 text-right">Lowest with it (€)</th><th className="px-3 py-2 text-left">On</th><th className="px-3 py-2 text-right">At the end (€)</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {[calc.total, ...calc.rows].map(r => (
                <tr key={r.key} className={r.key === 'total' ? 'font-medium' : ''}><td className="px-3 py-1.5">{r.label}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{fmtEur(r.lowBefore)}</td><td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(r.dateBefore)}</td>
                  <td className={`px-3 py-1.5 text-right tabular-nums ${r.lowAfter < (r.floor ?? 0) - 0.005 ? 'text-red-600' : ''}`}>{fmtEur(r.lowAfter)}</td><td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(r.dateAfter)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{fmtEur(r.endAfter)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <Plot data={[
          { type: 'scatter', mode: 'lines', name: 'Checking and savings now', x: calc.days, y: calc.total.before, line: { color: '#94a3b8', dash: 'dash' }, hovertemplate: '%{x}: €%{y:,.0f}<extra></extra>' },
          { type: 'scatter', mode: 'lines', name: 'With the what-if', x: calc.days, y: calc.total.after, line: { color: '#7c3aed' }, hovertemplate: '%{x}: €%{y:,.0f}<extra></extra>' },
        ]} layout={{ height: 240, margin: { t: 10, r: 10, b: 40, l: 70 }, xaxis: { type: 'date' }, yaxis: { tickprefix: '€', tickformat: ',.0f' }, legend: { orientation: 'h', y: -0.2 }, ...plotLayout(isDark) }}
          config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
        <p className="text-xs text-slate-400">From today to {fmtDate(calc.last)}, on the same projection as the account alerts. Dividends and bond payments are not in it, nor spending that is neither scheduled nor recurring.</p>
      </>}
    </div>
  )
}
