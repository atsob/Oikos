import { useState } from 'react'
import { Input, AmountCalculator } from '@/components/ui'
import { cn, fmtNum } from '@/lib/utils'
import { useSettings } from '@/lib/hooks'
import { fieldText, readSum, sumText } from '@/lib/sums'

// The iPhone's decimal keypad has no minus key
const KEYPAD = /iP(hone|ad|od)/.test(navigator.userAgent) ? 'text' : 'decimal'

/** The amount of a transaction or a split. It takes a sum as well ("-50+29"): what it comes to shows above the field and is what the form holds
 *  while it is being typed; Enter or leaving the field puts it in place. `calculator` adds the calculator button. */
export default function AmountInput({ value, onChange, calculator, className, wrapperClassName, ...rest }: {
  value: string; onChange: (v: string) => void; calculator?: boolean; wrapperClassName?: string
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'>) {
  useSettings()                                                // redraw when the separators change
  const [draft, setDraft] = useState<string | null>(null)      // what is being typed; null = the form's value is shown
  const sum = draft != null ? readSum(draft) : null
  const wrong = sum != null && sum.value === undefined && !/^\s*[-−+(.,]*\s*$/.test(draft!)
  const shown = draft != null && sumText(sum!) === value ? draft : fieldText(value)     // the form changed it meanwhile: the draft is out of date
  const field = (
    <div className={cn('relative min-w-0', calculator ? 'flex-1' : wrapperClassName)}>
      <Input placeholder="0.00" {...rest} className={className} type="text" inputMode={KEYPAD} autoComplete="off" value={shown} aria-invalid={wrong || undefined}
        onChange={e => { setDraft(e.target.value); onChange(sumText(readSum(e.target.value))) }}
        onBlur={() => { if (!wrong) setDraft(null) }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || !sum?.isSum || wrong) return
          e.preventDefault(); e.stopPropagation()
          setDraft(null)
        }} />
      {draft != null && shown === draft && (sum!.isSum || wrong) && (
        <div role="status" className={cn('absolute right-0 bottom-full mb-1 z-20 whitespace-nowrap rounded-md border bg-white px-2 py-1 text-xs font-mono shadow-md pointer-events-none',
          wrong ? 'border-red-200 text-red-600' : 'border-slate-200 text-slate-700')}>
          {wrong ? 'Not an amount' : `= ${fmtNum(sum!.value as number, 2)}`}
        </div>
      )}
    </div>
  )
  if (!calculator) return field
  return <div className={cn('flex gap-1.5', wrapperClassName)}>{field}<AmountCalculator value={value} onApply={v => { setDraft(null); onChange(v) }} /></div>
}
