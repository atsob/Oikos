import type { ReactNode } from 'react'
import { Spinner, Button } from '@/components/ui'
import { MobileCard } from '@/components/mobile'
import { fmtCur, fmtDate, fmtQty, transferLabel } from '@/lib/utils'
import { TransferText } from '@/components/TransferCell'

export type TxRow = Record<string, unknown>

const day = (d: unknown) => String(d ?? '').slice(0, 10)

/** A card's title with a tick box in front, for select mode. */
const tickTitle = (title: ReactNode, on: boolean) => (
  <span className="flex items-center gap-2"><input type="checkbox" readOnly tabIndex={-1} checked={on} className="shrink-0 pointer-events-none" /><span className="truncate">{title}</span></span>
)

/** Above a phone list: the count (or how many are ticked) and the Select / Done switch. */
export function SelectHeader({ label, selecting, count, canSelect, onToggle }: {
  label: ReactNode; selecting: boolean; count: number; canSelect: boolean; onToggle: () => void
}) {
  return (
    <div className="flex items-center justify-between mt-2">
      <p className="text-xs text-slate-400">{selecting ? `${count} selected` : label}</p>
      {canSelect && <button className="text-xs text-blue-600 font-medium px-1 py-1" onClick={onToggle}>{selecting ? 'Done' : 'Select'}</button>}
    </div>
  )
}

/** The batch actions for the ticked cards, fixed to the bottom of the phone's screen. */
export function SelectBar({ children }: { children: ReactNode }) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 bg-white border-t border-slate-200 px-3 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] flex flex-wrap gap-2 justify-center shadow-lg">
      {children}
    </div>
  )
}

/** A batch action's result (or error) above a phone list. */
export function BatchNote({ msg, onClose, children }: { msg: string | null; onClose: () => void; children?: ReactNode }) {
  if (!msg) return null
  return (
    <div className={`mt-2 rounded-lg px-3 py-2 text-sm flex items-start justify-between gap-3 ${msg.startsWith('Error') ? 'bg-red-50 text-red-600' : 'bg-green-50 text-green-700'}`}>
      <div>{msg}{children}</div>
      <button onClick={onClose} className="text-slate-400 shrink-0" aria-label="Close">✕</button>
    </div>
  )
}

/** Cash transactions as a list of cards, newest first with a date heading — the phone's view of the Cash Register and of an investment account's cash tab. */
export function TxCards({ rows, currency, loading, hasMore, loadingMore, onMore, onOpen, selectedIds, onToggle }: {
  rows: TxRow[]; currency: string; loading: boolean; hasMore?: boolean; loadingMore?: boolean; onMore?: () => void; onOpen: (r: TxRow) => void
  /** Select mode: given, a tap ticks or unticks the card instead of opening it. */
  selectedIds?: number[]; onToggle?: (r: TxRow) => void
}) {
  if (loading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (!rows.length) return <p className="text-sm text-slate-400 text-center py-12">No transactions in this period.</p>
  return (
    <div className="space-y-1.5 pb-24">
      {rows.map((r, i) => {
        const d = day(r.date)
        const header = i === 0 || d !== day(rows[i - 1].date) ? <p className="text-xs font-semibold text-slate-500 pt-3 pb-1 px-1">{fmtDate(d)}</p> : null
        const amount = Number(r.amount ?? 0)
        const splits = Number(r.split_count ?? 0) > 1
        const title = String(r.payee || r.description || (r.target_account ? transferLabel(r.target_account, amount) : '—'))
        const labels = (r.labels as string[] | undefined) ?? []
        const sub = [Number(r.files ?? 0) > 0 ? '📎' : null, splits ? 'Split' : r.category, r.payee && r.description ? r.description : null, labels.length ? `🏷 ${labels.join(', ')}` : null].filter(Boolean).map(String).join(' · ')
        const state = r.is_draft ? 'Draft' : (!r.cleared && !r.reconciled) ? 'Pending' : r.reconciled ? 'Reconciled' : null
        return (
          <div key={String(r.id)}>
            {header}
            <MobileCard
              title={onToggle ? tickTitle(title, !!selectedIds?.includes(Number(r.id))) : title}
              subtitle={sub || undefined}
              meta={<>{r.target_account && r.payee ? <TransferText account={r.target_account} amount={amount} /> : null}{state && <span className={state === 'Pending' ? 'text-amber-600' : state === 'Draft' ? 'text-slate-500' : 'text-blue-600'}>{state}</span>}</>}
              amount={<span className={amount < 0 ? 'text-red-600' : 'text-green-700'}>{fmtCur(amount, currency)}</span>}
              amountSub={r.running_balance != null ? fmtCur(Number(r.running_balance), currency) : undefined}
              accent={amount < 0 ? 'red' : 'green'}
              onClick={() => (onToggle ? onToggle(r) : onOpen(r))}
            />
          </div>
        )
      })}
      {hasMore && onMore && <div className="pt-3 flex justify-center"><Button variant="secondary" onClick={onMore} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load more'}</Button></div>}
    </div>
  )
}

const ACTION_ACCENT: Record<string, 'green' | 'red' | 'amber' | 'slate'> = { Buy: 'slate', Sell: 'red', Dividend: 'green', Reinvest: 'green', IntInc: 'green', MiscExp: 'amber' }
const ACTION_COLOR = (a: string) => a === 'Buy' ? 'text-blue-700' : a === 'Sell' ? 'text-red-600' : ['Dividend', 'Reinvest', 'IntInc'].includes(a) ? 'text-green-700' : 'text-slate-600'

/** Investment transactions as cards: the action and the security, what was traded, and the total in the account's currency. */
export function InvCards({ rows, loading, hasMore, loadingMore, onMore, onOpen, selectedIds, onToggle }: {
  rows: TxRow[]; loading: boolean; hasMore?: boolean; loadingMore?: boolean; onMore?: () => void; onOpen: (r: TxRow) => void
  /** Select mode: given, a tap ticks or unticks the card instead of opening it. */
  selectedIds?: number[]; onToggle?: (r: TxRow) => void
}) {
  if (loading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (!rows.length) return <p className="text-sm text-slate-400 text-center py-12">No transactions in this period.</p>
  return (
    <div className="space-y-1.5 pb-24">
      {rows.map((r, i) => {
        const d = day(r.date)
        const header = i === 0 || d !== day(rows[i - 1].date) ? <p className="text-xs font-semibold text-slate-500 pt-3 pb-1 px-1">{fmtDate(d)}</p> : null
        const action = String(r.action ?? '')
        const trade = r.quantity != null && Number(r.quantity) !== 0
        const total = Number(r.total ?? 0)
        return (
          <div key={String(r.id)}>
            {header}
            <MobileCard
              title={(() => { const t = <><span className={`font-semibold ${ACTION_COLOR(action)}`}>{action}</span> <span>{String(r.security ?? r.ticker ?? '')}</span></>; return onToggle ? tickTitle(t, !!selectedIds?.includes(Number(r.id))) : t })()}
              subtitle={trade ? `${fmtQty(Number(r.quantity), 8)} × ${r.price != null ? fmtCur(Number(r.price), r.currency as string) : '—'}` : (r.notes && !String(r.notes).startsWith('IB|') ? String(r.notes) : undefined)}
              meta={<><span>{String(r.account ?? '')}</span>{r.ticker ? <span className="font-mono">{String(r.ticker)}</span> : null}</>}
              amount={<span className={action === 'Sell' || ['Dividend', 'Reinvest', 'IntInc', 'MiscInc'].includes(action) ? 'text-green-700' : 'text-slate-800'}>{fmtCur(total, r.account_currency as string)}</span>}
              amountSub={r.commission ? `fee ${fmtCur(Number(r.commission), r.currency as string)}` : undefined}
              accent={ACTION_ACCENT[action] ?? 'slate'}
              onClick={() => (onToggle ? onToggle(r) : onOpen(r))}
            />
          </div>
        )
      })}
      {hasMore && onMore && <div className="pt-3 flex justify-center"><Button variant="secondary" onClick={onMore} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load more'}</Button></div>}
    </div>
  )
}

/** Holdings as cards: the security, how much you hold and where, its value in EUR and the gain or loss on it. Tap one to open the security. */
export function HoldingCards({ holdings, onOpen }: { holdings: TxRow[]; onOpen: (r: TxRow) => void }) {
  if (!holdings.length) return <p className="text-sm text-slate-400 text-center py-12">No holdings.</p>
  const rows = holdings.map(row => {
    const gain = Number(row.quantity) * (Number(row.last_price ?? 0) - Number(row.fifo_avg_price ?? row.simple_avg_price ?? 0)) * Number(row.fx_rate ?? 1)
    const cost = Number(row.value_eur ?? 0) - gain
    return { row, gain, pct: cost !== 0 ? gain / cost * 100 : null }
  }).sort((a, b) => Number(b.row.value_eur ?? 0) - Number(a.row.value_eur ?? 0))
  const fmtE = (v: number) => new Intl.NumberFormat(undefined, { style: 'currency', currency: 'EUR', maximumFractionDigits: 2 }).format(v)
  return (
    <div className="space-y-1.5 pb-24">
      {rows.map(({ row, gain, pct }) => (
        <MobileCard key={String(row.id)}
          title={String(row.security ?? row.ticker ?? '')}
          subtitle={`${fmtQty(Number(row.quantity), 8)} × ${row.last_price != null ? fmtCur(Number(row.last_price), row.currency as string) : '—'}`}
          meta={<><span className="font-mono">{String(row.ticker ?? '')}</span><span>{String(row.account ?? '')}</span></>}
          amount={fmtE(Number(row.value_eur ?? 0))}
          amountSub={<span className={gain < 0 ? 'text-red-600' : 'text-green-700'}>{gain >= 0 ? '+' : ''}{fmtE(gain)}{pct != null ? ` · ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%` : ''}</span>}
          accent={gain < 0 ? 'red' : 'green'}
          onClick={() => onOpen(row)}
        />
      ))}
    </div>
  )
}
