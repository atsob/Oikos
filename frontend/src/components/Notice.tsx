import type { ReactNode } from 'react'

export type NoticeLevel = 'ok' | 'info' | 'warning' | 'critical'

const LEVEL: Record<NoticeLevel, { box: string; icon: string }> = {
  ok:       { icon: '✅', box: 'border-green-200 bg-green-50 text-green-800' },
  info:     { icon: '💡', box: 'border-blue-200 bg-blue-50 text-blue-800' },
  warning:  { icon: '⚠️', box: 'border-amber-300 bg-amber-50 text-amber-800' },
  critical: { icon: '🚨', box: 'border-red-300 bg-red-50 text-red-800' },
}

/** The one box for everything a report has to warn about: same colours, text size and icon everywhere. `title` is the bold first line, `children` the
 *  explanation, `action` a button on the right. `muted` greys it out (a dismissed one). Write no icon into the text: the box shows it. */
export default function Notice({ level = 'warning', title, action, muted, className = '', children }: {
  level?: NoticeLevel; title?: ReactNode; action?: ReactNode; muted?: boolean; className?: string; children?: ReactNode
}) {
  const l = LEVEL[level]
  return (
    <div data-notice={level} className={`rounded-lg border px-4 py-2.5 text-sm font-normal ${muted ? 'border-slate-200 bg-slate-50 text-slate-500' : l.box} ${className}`}>
      <div className="flex items-start gap-2">
        <span aria-hidden className="shrink-0">{l.icon}</span>
        <div className="min-w-0 flex-1 space-y-1">
          {title && <div className="font-semibold">{title}</div>}
          {children}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
    </div>
  )
}
