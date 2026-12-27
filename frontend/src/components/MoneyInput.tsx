import { useState } from 'react'
import { Input } from '@/components/ui'
import { amountForEdit, fmtNum, fmtQty, parseAmount } from '@/lib/utils'
import { useSettings } from '@/lib/hooks'

/** A field for an amount, shown like every other amount: two decimals and the separators of Tools → System → App Settings. While it is being typed in
 *  it holds plain digits. Empty gives null. `trim` leaves out decimals that are zero (rates). Arrow up/down change it by `step`. */
export default function MoneyInput({ value, onChange, step, trim, ...rest }: {
  value: number | null; onChange: (v: number | null) => void; step?: number; trim?: boolean
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'step' | 'type'>) {
  useSettings()                                                // redraw when the separators change
  const [draft, setDraft] = useState<string | null>(null)      // what is being typed; null = not being edited
  const shown = value == null ? '' : trim ? fmtQty(value, 4) : fmtNum(value)
  const put = (text: string) => {
    setDraft(text)
    const v = parseAmount(text)
    if (v !== undefined && v !== value) onChange(v)            // half-typed text ("-", "12,") that is no number yet changes nothing
  }
  return <Input {...rest} type="text" inputMode="decimal" value={draft ?? shown}
    onFocus={e => {
      const el = e.currentTarget, text = amountForEdit(value)
      setDraft(text)
      requestAnimationFrame(() => { if (document.activeElement === el && el.value === text) el.select() })     // unless typing has begun
    }}
    onBlur={() => setDraft(null)}
    onChange={e => put(e.target.value)}
    onKeyDown={e => {
      if (!step || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
      e.preventDefault()
      put(amountForEdit(Math.max((value ?? 0) + (e.key === 'ArrowUp' ? step : -step), 0)))
    }} />
}
