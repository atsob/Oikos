export type Settlement = { reason: string | null; note: string | null }

// The same ids as REASONS in database/owed.py; `incoming`: money that was to come to you.
const REASONS: { id: string; label: string; when?: 'incoming' | 'outgoing' }[] = [
  { id: 'paid_elsewhere', label: 'Paid another way (cash, other account)' },
  { id: 'paid_off', label: 'Paid off at once' },
  { id: 'offset', label: 'Set off against something else' },
  { id: 'gift', label: 'Given away', when: 'incoming' },
  { id: 'cancelled', label: 'Cancelled or returned' },
  { id: 'other', label: 'Something else' },
]

export const settleReasons = (incoming: boolean) => REASONS.filter(r => !r.when || r.when === (incoming ? 'incoming' : 'outgoing'))

export const settledText = (reason: string | null | undefined, note: string | null | undefined) =>
  [REASONS.find(r => r.id === reason)?.label, note].filter(Boolean).join(': ')

// "Phone - 03/12" → its name and how many there are; the date many descriptions carry before the number goes too ("Phone - 14/08/2025 - 01/10").
export function seriesOf(description: string): { name: string; number: number; total: number } | null {
  const m = /^(.*?)[\s(–-]*\b(\d{1,2})\s*\/\s*(\d{1,2})\s*\)?\s*$/.exec(description)
  if (!m || /[/.]$/.test(m[1]) || Number(m[3]) < 2 || Number(m[2]) > Number(m[3])) return null
  return { name: m[1].replace(/[\s–-]*\d{1,2}\/\d{1,2}\/\d{2,4}\s*$/, '').trim(), number: Number(m[2]), total: Number(m[3]) }
}

// The same day `months` earlier (the last day of a shorter month): when the first instalment was, seen from a later one.
export function monthsBefore(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  if (!y || !m || !d) return iso
  const at = y * 12 + (m - 1) - months, year = Math.floor(at / 12), month = at % 12
  const day = Math.min(d, new Date(year, month + 1, 0).getDate())
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** `total` in `people` equal parts, in whole cents; the cents left over go one each to the first ones. */
export function equalShares(total: number, people: number): string[] {
  const cents = Math.max(0, Math.round(total * 100)), each = Math.floor(cents / people), over = cents - each * people
  return Array.from({ length: people }, (_, i) => ((each + (i < over ? 1 : 0)) / 100).toFixed(2))
}
