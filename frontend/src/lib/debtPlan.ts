/** Paying off several debts: each month every debt gets its own payment, and what is spare goes to one of them at a time. */
export interface Debt { id: string; name: string; balance: number; rate: number; payment: number }
export type Strategy = 'rate' | 'balance' | 'minimum'
export interface Plan { months: number | null; interest: number; payoff: Record<string, number | null>; series: number[]; order: string[] }

const MAX_MONTHS = 600
const cents = (v: number) => Math.round(v * 100) / 100

/** Simulated month by month: interest of a twelfth of the yearly rate, then the payments. With 'rate' or 'balance' the extra amount, and the payment of each debt
 *  already cleared, go to the debt with the highest rate or the smallest balance; with 'minimum' each debt gets its own payment only. `months` is null when it never ends. */
export function payOff(debts: Debt[], extra: number, strategy: Strategy): Plan {
  const live = debts.filter(d => d.balance > 0).map(d => ({ ...d, bal: cents(d.balance) }))
  const payoff: Plan['payoff'] = Object.fromEntries(live.map(d => [d.id, null]))
  const budget = live.reduce((s, d) => s + d.payment, 0) + extra
  const series = [cents(live.reduce((s, d) => s + d.bal, 0))]
  let interest = 0
  for (let m = 1; m <= MAX_MONTHS && live.some(d => d.bal > 0); m++) {
    let left = budget
    for (const d of live) {
      if (d.bal <= 0) continue
      const i = cents(d.bal * d.rate / 1200)
      interest += i
      d.bal = cents(d.bal + i)
      const p = Math.min(d.payment, d.bal)
      d.bal = cents(d.bal - p)
      left -= p
    }
    if (strategy !== 'minimum') {
      const rest = live.filter(d => d.bal > 0).sort((a, b) => strategy === 'rate' ? b.rate - a.rate || a.bal - b.bal : a.bal - b.bal || b.rate - a.rate)
      for (const d of rest) {
        const p = Math.min(Math.max(left, 0), d.bal)
        d.bal = cents(d.bal - p)
        left -= p
      }
    }
    for (const d of live) if (d.bal <= 0 && payoff[d.id] == null) payoff[d.id] = m
    series.push(cents(live.reduce((s, d) => s + d.bal, 0)))
  }
  const done = live.every(d => d.bal <= 0)
  const order = live.map(d => d.id).sort((a, b) => (payoff[a] ?? Infinity) - (payoff[b] ?? Infinity))
  return { months: done ? series.length - 1 : null, interest: cents(interest), payoff, series, order }
}
