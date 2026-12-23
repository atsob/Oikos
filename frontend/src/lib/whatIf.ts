import { toLocalISODate } from '@/lib/utils'

/** Possible purchases and income tried on the Cash Flow Forecast: never saved as transactions. */
export interface WhatIfItem { id: string; name: string; date: string; amount: number; accountId: number | null; repeat: 'once' | 'monthly' | 'yearly'; on: boolean }

/** The dates an item falls on up to `to`; one on the 31st falls on the last day of a shorter month. */
export function whatIfDates(i: WhatIfItem, to: string): string[] {
  const [y, m, d] = i.date.split('-').map(Number)
  if (!y || !m || !d) return []
  const out: string[] = []
  for (let n = 0; n < 1200; n++) {
    const first = new Date(y, m - 1 + (i.repeat === 'yearly' ? 12 * n : n), 1)
    const on = toLocalISODate(new Date(first.getFullYear(), first.getMonth(), Math.min(d, new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate())))
    if (on > to) break
    out.push(on)
    if (i.repeat === 'once') break
  }
  return out
}

/** The what-if amounts per date within a period, for the monthly chart and the totals. */
export function whatIfFlows(items: WhatIfItem[], from: string, days: number): { date: string; amount: number }[] {
  const end = new Date()
  end.setDate(end.getDate() + days)
  return items.filter(i => i.on).flatMap(i => whatIfDates(i, toLocalISODate(end)).filter(d => d >= from).map(date => ({ date, amount: i.amount })))
}
