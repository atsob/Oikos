import { DateInput, Tooltip } from '@/components/ui'
import { RANGE_FROM_PRESETS, RANGE_TO_PRESETS, type DateRange } from '@/lib/dateRange'

const inputCls = 'w-36 rounded border border-slate-300 px-2 py-1 text-xs'
const dmy = (iso: string) => iso.split('-').reverse().join('/')

// From / To of a report's From–To window (useDateRange); tip explains what the report measures between the two dates.
export default function DateRangePicker({ range: r, tip }: { range: DateRange; tip: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-slate-500">From</span>
      <select aria-label="From" className="rounded border border-slate-300 px-1.5 py-1 text-xs" value={r.from} onChange={e => r.pickFrom(e.target.value)}>
        {RANGE_FROM_PRESETS.map(p => <option key={p} value={p}>{p === 'custom' ? 'Custom' : p}</option>)}
      </select>
      {r.from === 'custom' && <DateInput type="date" className={inputCls} value={r.fromDate} max={r.toIso} onChange={e => r.setFromDate(e.target.value)} />}
      <span className="text-slate-500 ml-1">To</span>
      <select aria-label="To" className="rounded border border-slate-300 px-1.5 py-1 text-xs" value={r.to} onChange={e => r.pickTo(e.target.value)}>
        {RANGE_TO_PRESETS.map(p => <option key={p} value={p}>{p === 'custom' ? 'Custom' : p === 'T' ? 'T (today)' : p}</option>)}
      </select>
      {r.to === 'custom' && <DateInput type="date" className={inputCls} value={r.toDate} min={r.fromIso} onChange={e => r.setToDate(e.target.value)} />}
      {r.ok
        ? <Tooltip text={tip}><span className="text-slate-400">{dmy(r.fromIso)} → {dmy(r.toIso)}</span></Tooltip>
        : <span className="text-red-600">The From date must be before the To date</span>}
    </div>
  )
}
