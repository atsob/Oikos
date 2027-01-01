import React from 'react'
import { AlertCircle, AlertTriangle, Info } from 'lucide-react'
import { useRole } from '@/lib/auth'
import { alertTarget } from '@/lib/alerts'
import { MissingActions } from '@/components/MissingEntries'
import { RatingFromNews } from '@/components/RatingFromNews'
import type { MissingRef, RatingSuggestion } from '@/lib/api'

// What the Dashboard's alert panel and the Alerts page share: the groups, the way an alert row looks, and the
// triggered-alerts query with its instant (optimistic) dismissals.

export type AlertRow = Record<string, unknown>

const SCOPE_LABEL: Record<string, string> = { holding: 'Holding', watchlist: 'Watchlist', currency: 'Currency' }

// Messages mark emphasis with **…** — render it as bold instead of showing the asterisks.
export function AlertText({ text }: { text: string }) {
  const parts = text.split(/\*\*(.+?)\*\*/g)
  return <>{parts.map((p, i) => (i % 2 ? <b key={i}>{p}</b> : <React.Fragment key={i}>{p.replace(/(^|\s)_(.+?)_(?=\s|$)/g, '$1$2')}</React.Fragment>))}</>
}

const levelStyle = (level: string) => {
  if (level === 'error') return 'bg-red-50 border-red-300'
  if (level === 'warning') return 'bg-amber-50 border-amber-300'
  return 'bg-blue-50 border-blue-300'
}
const levelIcon = (level: string) => {
  if (level === 'error') return <AlertCircle size={14} className="text-red-500 shrink-0 mt-0.5" />
  if (level === 'warning') return <AlertTriangle size={14} className="text-amber-500 shrink-0 mt-0.5" />
  return <Info size={14} className="text-blue-500 shrink-0 mt-0.5" />
}

export function AlertItem({ a, onOpen, onDismiss }: { a: AlertRow; onOpen: (to: string) => void; onDismiss: (a: AlertRow) => void }) {
  const { isAdmin } = useRole()          // dismissals are shared between everyone who signs in, so they stay with the admin
  const level = String(a.level ?? 'info')
  const to = alertTarget(a)
  return (
    <div className={`flex gap-2 p-3 rounded-lg border ${levelStyle(level)} ${to ? 'cursor-pointer hover:brightness-95' : ''}`}
      onClick={to ? () => onOpen(to) : undefined}
      title={to ? (a.currencies_id != null ? 'View currency details' : a.securities_id != null ? 'View security details' : 'Open') : undefined}>
      {levelIcon(level)}
      <div className="flex-1 min-w-0 space-y-2">
      <p className="text-sm text-slate-700">
        {a.scope != null && (
          <span className="mr-1.5 text-[10px] uppercase tracking-wide font-semibold text-slate-500 bg-white/70 border border-slate-200 rounded px-1 py-px">
            {SCOPE_LABEL[String(a.scope)] ?? String(a.scope)}
          </span>
        )}
        <AlertText text={String(a.message ?? '')} />
      </p>
      {a.missing != null && <MissingActions m={a.missing as MissingRef} />}
      {a.rating != null && <RatingFromNews s={a.rating as RatingSuggestion} alertKey={String(a.key)} onIgnore={() => onDismiss(a)} />}
      </div>
      {isAdmin && (
        <button
          className="shrink-0 text-xs text-slate-400 hover:text-slate-600 underline self-start"
          onClick={(e) => { e.stopPropagation(); onDismiss(a) }}
          title="Dismiss this alert — it comes back only if the event happens afresh">
          Dismiss
        </button>
      )}
    </div>
  )
}

/** The triggered alerts, and the two dismissals. All alerts, whatever the Dashboard is set to show. */