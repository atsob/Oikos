import type { AlertRow } from '@/components/alerts'
import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { getAlerts, getDataCheckAlerts, getImportAlerts, dismissAlert, dismissAlertGroup } from '@/lib/api'

// Alert groups, in the default order — the same as database/alert_groups.py: what you asked to be told and what has a date first, then what may call for a
// decision on a holding, then housekeeping. Each has its own header, count, collapse state and "Dismiss group".
export const ALERT_GROUPS: { id: string; label: string; hint: string }[] = [
  { id: 'price', label: 'Price Alerts', hint: 'Your own above/below thresholds on a security price or a currency rate (Market Data → Alerts, or the Alerts tab of a security or currency). Dismissing one silences it until the price crosses back and triggers again.' },
  { id: 'events', label: 'Upcoming Events', hint: 'Bond maturities and coupons, dividend payments, loan payments, and card statements the paying account cannot cover, due soon; instalments and repayments that did not arrive, and Pending entries whose date has passed. Dismissing one silences that event only.' },
  { id: 'imports', label: 'Imports', hint: 'A bank account or broker with transactions to import, update or reconcile, and a bank or broker that cannot be read any more (Importers → Background Checks). Click one to open its importer. A dismissed one comes back only when something new turns up.' },
  { id: 'action', label: 'Action', hint: 'A held security whose Action verdict (Securities Analysis → Portfolio Action Signals) moves between Reduce / Sell, Hold and Add — smoothed, so it does not flap day to day.' },
  { id: 'signals', label: 'Signals', hint: 'Signal changes, golden/death cross, trailing stop and Altman Z-Score zone changes.' },
  { id: 'sr', label: 'Support / Resistance', hint: 'Holdings, Watchlist and the currencies you are exposed to approaching or breaking a support or resistance level (1-year daily closes).' },
  { id: 'portfolio', label: 'Portfolio', hint: 'Allocation drift beyond your thresholds.' },
  { id: 'corporate', label: 'Corporate Actions & Data', hint: 'Stock splits, split-amount mismatches, headlines about a credit rating that changed, ratings to check again, and what the checks in Tools → Database find in your data: click one to open its fixer.' },
  { id: 'system', label: 'System', hint: 'Database replication to a standby that stopped or fell behind (Tools → Database → Replication), and in January the notice that the Year in Review of last year is ready, and a scheduled task that failed (click it to see the log of that task). Dismissing one silences it until it happens again.' },
]

// The groups in the user's own order (Tools → App Settings → Dashboard Alerts). An empty order is the default one; a group it does not name goes to the end.
export function orderedAlertGroups(order: string[] | undefined) {
  const at = (id: string) => { const i = (order ?? []).indexOf(id); return i < 0 ? ALERT_GROUPS.length : i }
  return [...ALERT_GROUPS].sort((a, b) => at(a.id) - at(b.id))
}

export const LEVEL_RANK: Record<string, number> = { error: 0, warning: 1, info: 2 }

export const alertGroupOf = (a: AlertRow) => (ALERT_GROUPS.some(x => x.id === a.group) ? String(a.group) : 'portfolio')

export const alertTarget = (a: AlertRow) => a.securities_id != null ? `/securities/${a.securities_id}`
  : a.currencies_id != null ? `/currencies/${a.currencies_id}`
  : typeof a.link === 'string' && a.link.startsWith('/') ? a.link : null      // an app page, e.g. the Year in Review notice

export const worstLevel = (list: AlertRow[]) => list.reduce((w, a) => Math.min(w, LEVEL_RANK[String(a.level)] ?? 3), 3)

export const levelDot = (rank: number) => rank === 0 ? 'bg-red-500' : rank === 1 ? 'bg-amber-500' : 'bg-blue-500'

export function groupAlerts(rows: AlertRow[]) {
  const m = new Map<string, AlertRow[]>()
  for (const a of rows) {
    const g = alertGroupOf(a)
    m.set(g, [...(m.get(g) ?? []), a])
  }
  for (const list of m.values()) list.sort((x, y) => (LEVEL_RANK[String(x.level)] ?? 3) - (LEVEL_RANK[String(y.level)] ?? 3))
  return m
}

// After an import: the Imports alerts at once (a moment on the server); with `all`, every alert after that, which takes several seconds.
export async function refreshImportAlerts(qc: QueryClient, all: boolean) {
  const key = ['triggered-alerts']
  await qc.cancelQueries({ queryKey: key })          // an answer computed before the import must not come in after it
  try {
    const fresh: AlertRow[] = await getImportAlerts()
    qc.setQueryData<AlertRow[]>(key, old => old && [...old.filter(a => alertGroupOf(a) !== 'imports'), ...fresh])
  } finally { if (all) void qc.invalidateQueries({ queryKey: key }) }
}

// After a visit to Tools: the alerts of its checks alone, a moment on the server. Nothing to do when no alerts were read yet.
export async function refreshDataAlerts(qc: QueryClient) {
  const key = ['triggered-alerts']
  if (!qc.getQueryData(key)) return
  const fresh: AlertRow[] = await getDataCheckAlerts()
  qc.setQueryData<AlertRow[]>(key, old => old && [...old.filter(a => a.type !== 'data_check' && a.type !== 'split_mismatch'), ...fresh])
}

export function useTriggeredAlerts() {
  const qc = useQueryClient()
  const { data: alerts = [], isLoading, isFetching, refetch } = useQuery({
    queryKey: ['triggered-alerts'],
    queryFn: getAlerts,
    staleTime: 5 * 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
  })
  // Dismissing removes the just-dismissed row(s) from the cached list directly
  // instead of invalidating/refetching — /dashboard/alerts recomputes several
  // live checks (Golden/Death Cross, Trailing Stop, Support / Resistance, etc.) that
  // take several seconds, and a dismiss doesn't change any of that, only which rows
  // are dismissed. The 5-minute refetchInterval above still keeps the list
  // eventually consistent with the server.
  const removeAlerts = (predicate: (a: AlertRow) => boolean) => {
    qc.setQueryData<AlertRow[]>(['triggered-alerts'], (old) => (old ?? []).filter(a => !predicate(a)))
  }
  // Optimistic: the row(s) leave the list the moment the button is pressed, and come back only if the server refuses.
  const optimistic = (predicate: (a: AlertRow) => boolean) => async () => {
    await qc.cancelQueries({ queryKey: ['triggered-alerts'] })
    const previous = qc.getQueryData<AlertRow[]>(['triggered-alerts'])
    removeAlerts(predicate)
    return { previous }
  }
  const restore = (_e: unknown, _v: unknown, ctx?: { previous?: AlertRow[] }) => {
    if (ctx?.previous) qc.setQueryData(['triggered-alerts'], ctx.previous)
  }
  const dismissOne = useMutation({
    mutationFn: (a: AlertRow) => dismissAlert(a),
    onMutate: (a: AlertRow) => optimistic(x => x.key === a.key)(),
    onError: restore,
  })
  const dismissGroup = useMutation({
    mutationFn: ({ group, list }: { group: string; list: AlertRow[] }) => dismissAlertGroup(group, list),
    onMutate: ({ group }) => optimistic(x => alertGroupOf(x) === group)(),
    onError: restore,
  })
  return { alerts: alerts as AlertRow[], isLoading, isFetching, refetch, dismissOne, dismissGroup }
}
