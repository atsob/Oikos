import { usePersist } from '@/lib/hooks'
import { toLocalISODate } from '@/lib/utils'

// The From–To window of a report: each end is T (today), T-1…T-3 (that many weekdays back) or a custom date.
export const RANGE_FROM_PRESETS = ['T-1', 'T-2', 'T-3', 'custom'] as const
export const RANGE_TO_PRESETS = ['T', 'T-1', 'T-2', 'custom'] as const

function presetDate(preset: string, custom: string): string {
  if (preset === 'custom') return custom
  const n = preset === 'T' ? 0 : Number(preset.slice(2))
  const d = new Date()
  for (let i = 0; i < n;) { d.setDate(d.getDate() - 1); if (d.getDay() !== 0 && d.getDay() !== 6) i++ }
  return toLocalISODate(d)
}
const ddmm = (iso: string) => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '?'

// Remembered per report under `<key>_from`, `<key>_to` and, for the custom dates, `<key>_from_date`, `<key>_to_date`.
export function useDateRange(key: string) {
  const [from, setFrom] = usePersist<string>(`${key}_from`, 'T-1')
  const [to, setTo] = usePersist<string>(`${key}_to`, 'T')
  const [fromDate, setFromDate] = usePersist<string>(`${key}_from_date`, '')
  const [toDate, setToDate] = usePersist<string>(`${key}_to_date`, '')
  const fromIso = presetDate(from, fromDate), toIso = presetDate(to, toDate)
  return {
    from, to, fromDate, toDate, fromIso, toIso, setFromDate, setToDate,
    ok: !!fromIso && !!toIso && fromIso < toIso,
    label: `${ddmm(fromIso)}→${ddmm(toIso)}`,
    // Choosing Custom starts from the date shown until then.
    pickFrom: (p: string) => { setFrom(p); if (p === 'custom' && !fromDate) setFromDate(fromIso) },
    pickTo: (p: string) => { setTo(p); if (p === 'custom' && !toDate) setToDate(toIso) },
  }
}
export type DateRange = ReturnType<typeof useDateRange>
