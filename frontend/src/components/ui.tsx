import { cn, fmtDate } from '@/lib/utils'
import React, { useState, useRef, useEffect, useCallback, useMemo, useContext } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { RefreshCcw, ChevronDown, Columns3, X, ClipboardCopy, Check, Calculator as CalculatorIcon, Delete, CalendarDays } from 'lucide-react'
import { GridExportRegistry } from '@/lib/exportTable'
import { usePersist, useSettings } from '@/lib/hooks'
import { PhoneTitleContext } from '@/lib/phoneTitle'
import { CASH_ACCOUNT_TYPES, INVESTMENT_ACCOUNT_TYPES } from '@/lib/accountTypes'
import type { GridApi } from 'ag-grid-community'

// AG Grid's built-in 'numericColumn' type only sets alignment (right-aligned header/cell) —
// it doesn't include a filter, so columns using it still fall back to defaultColDef's text
// filter (Contains/Equals/...). Pass this as the columnTypes prop on every AgGridReact
// instance so those columns get numeric operators (>, <, =, etc.) instead.
export const AG_GRID_COLUMN_TYPES = {
  numericColumn: { filter: 'agNumberColumnFilter' as const },
}

// ── Escape-key hook (call inside any modal with the close handler) ────────────
export function useEscapeKey(onClose: () => void) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [onClose])
}

// ── Card ──────────────────────────────────────────────────────────────────────
export function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('bg-white rounded-xl border border-slate-200 shadow-sm', className)}>
      {children}
    </div>
  )
}

export function CardHeader({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn('px-5 py-4 border-b border-slate-100', className)}>{children}</div>
}

export function CardTitle({ className, children }: { className?: string; children: React.ReactNode }) {
  return <h2 className={cn('text-base font-semibold text-slate-800', className)}>{children}</h2>
}

export function CardBody({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn('p-5', className)}>{children}</div>
}

// ── Button ────────────────────────────────────────────────────────────────────
interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'destructive' | 'ghost'
  size?: 'sm' | 'md' | 'lg'
}

export function Button({ variant = 'primary', size = 'md', className, children, ...props }: ButtonProps) {
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed',
        {
          'bg-blue-600 text-white hover:bg-blue-700': variant === 'primary',
          'bg-slate-100 text-slate-700 hover:bg-slate-200': variant === 'secondary',
          'bg-red-600 text-white hover:bg-red-700': variant === 'destructive',
          'text-slate-600 hover:bg-slate-100': variant === 'ghost',
          'text-xs px-2.5 py-1.5 pointer-coarse:py-2.5': size === 'sm',
          'text-sm px-3.5 py-2 pointer-coarse:py-2.5': size === 'md',
          'text-sm px-5 py-2.5': size === 'lg',
        },
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}

// ── Recalculate Balances dropdown (works balances out from Oikos's own transactions; nothing is fetched) ──────────────────────────────────────────────────────
// Data-fetching stays with the caller (via onSync) so this component has no dependency
// on the API layer — each page passes only the sync targets relevant to its own accounts.
export interface SyncOption { label: string; target: string; emphasize?: boolean }
export function SyncBalancesButton({ options, onSync }: {
  options: SyncOption[]
  onSync: (target: string) => Promise<unknown>
}) {
  const [syncing, setSyncing] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  // Click-to-toggle (not CSS :hover) so this works on touch devices too — a hover-only
  // dropdown never opens on mobile, since taps don't produce a hover state.
  useEffect(() => {
    if (!open) return
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [open])

  const handleClick = async (target: string, label: string) => {
    setOpen(false)
    setSyncing(target); setMsg(null)
    try {
      await onSync(target)
      setMsg(`${label.replace(/^\S+\s/, '')} recalculated`)
    } catch { setMsg('Recalculation failed') }
    finally { setSyncing(null) }
  }

  return (
    <div className="flex items-center gap-2">
      {msg && <span className="text-xs text-slate-500">{msg}</span>}
      <div className="relative" ref={wrapRef}>
        <Button variant="secondary" size="sm" disabled={!!syncing} onClick={() => setOpen(o => !o)}>
          <RefreshCcw size={13} className={syncing ? 'animate-spin' : ''} />
          {syncing ? 'Recalculating…' : 'Recalculate Balances'}
          <ChevronDown size={12} />
        </Button>
        {open && (
          <div className="absolute right-0 top-full mt-1 w-52 bg-white border border-slate-200 rounded-lg shadow-lg z-20">
            {options.map(o => (
              <button
                key={o.target}
                onClick={() => handleClick(o.target, o.label)}
                className={cn(
                  'w-full text-left px-4 py-2 text-sm hover:bg-slate-50 first:rounded-t-lg last:rounded-b-lg',
                  o.emphasize ? 'font-semibold text-blue-600 border-t border-slate-100' : 'text-slate-700',
                )}
              >
                {o.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ── Badge ─────────────────────────────────────────────────────────────────────
interface BadgeProps { label: string; variant?: 'green' | 'red' | 'blue' | 'gray' | 'yellow' | 'purple' }
export function Badge({ label, variant = 'gray' }: BadgeProps) {
  return (
    <span className={cn(
      'inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium',
      variant === 'green' && 'bg-green-100 text-green-700',
      variant === 'red' && 'bg-red-100 text-red-700',
      variant === 'blue' && 'bg-blue-100 text-blue-700',
      variant === 'yellow' && 'bg-yellow-100 text-yellow-700',
      variant === 'purple' && 'bg-purple-100 text-purple-700',
      variant === 'gray' && 'bg-slate-100 text-slate-600',
    )}>
      {label}
    </span>
  )
}

// ── Input ─────────────────────────────────────────────────────────────────────
// type="date" goes through DateInput, so every date field shows the Date Format setting.
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => {
    const cls = cn(
      'block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-slate-50 disabled:text-slate-500',
      className,
    )
    if (props.type === 'date') return <DateInput ref={ref} className={cls} {...props} />
    return <input ref={ref} className={cls} {...props} />
  }
)
Input.displayName = 'Input'

// ── Date input ────────────────────────────────────────────────────────────────
// A browser's own <input type="date"> shows its date in the browser's locale (often MM/DD/YYYY),
// whatever Tools -> System -> App Settings -> Date Format says. This is a text field in that
// format instead, with a calendar button that opens the browser's picker. The value in and out
// stays YYYY-MM-DD, and onChange gets an event whose target.value is that, like the native one.
// Two-digit years ("3/11/26") are only taken once the field is left, so typing "2026" doesn't
// pass through 2020 on the way.
function parseDateText(text: string, format: string, shortYear = false): string | null {
  const t = text.trim()
  if (!t) return ''
  // Digits only, as typed on a phone's number keypad (no "/" key): 8 digits in the setting's order.
  const compact = /^\d{8}$/.test(t)
    ? (format === 'YYYY-MM-DD' ? [t.slice(0, 4), t.slice(4, 6), t.slice(6)] : [t.slice(0, 2), t.slice(2, 4), t.slice(4)])
    : null
  const parts = compact ?? t.split(/[/.\-\s]+/)
  if (parts.length !== 3 || parts.some(p => !/^\d+$/.test(p))) return null
  // A 4-digit first part is always year-first, whatever the setting.
  const [y, m, d] = parts[0].length === 4 ? parts
    : format === 'MM/DD/YYYY' ? [parts[2], parts[0], parts[1]]
    : [parts[2], parts[1], parts[0]]
  const year = y.length === 2 ? 2000 + Number(y) : Number(y)
  const dt = new Date(year, Number(m) - 1, Number(d))
  if (y.length !== 4 && !(shortYear && y.length === 2)) return null
  if (dt.getFullYear() !== year || dt.getMonth() !== Number(m) - 1 || dt.getDate() !== Number(d)) return null
  return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

// The field opens the number keypad on phones, which has no "/" key: while typing forward, add
// the separator once a day/month (or year) part is complete. Deleting is left alone, and a
// separator the user types right after an added one is not doubled.
function autoSeparate(next: string, prev: string, format: string): string {
  if (next.length <= prev.length || !/\d$/.test(next)) {
    return next.length > prev.length ? next.replace(/([/.\-\s])[/.\-\s]+$/, '$1') : next
  }
  const sep = format === 'YYYY-MM-DD' ? '-' : '/'
  const sizes = format === 'YYYY-MM-DD' ? [4, 2] : [2, 2]
  const parts = next.split(/[/.\-\s]+/)
  if (parts.length > 2 || parts.join('').length === 8) return next
  return parts[parts.length - 1].length === sizes[parts.length - 1] ? next + sep : next
}

export const DateInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, value, onChange, min, max, disabled, placeholder, title, id, name, required, autoFocus, onBlur, onKeyDown }, ref) => {
    const [{ dateFormat }] = useSettings()
    const iso = value == null ? '' : String(value).slice(0, 10)
    const shown = iso ? fmtDate(iso) : ''
    const [text, setText] = useState(shown)
    const [editing, setEditing] = useState(false)
    const pickerRef = useRef<HTMLInputElement>(null)
    useEffect(() => { if (!editing) setText(shown) }, [shown, editing])

    const emit = (v: string) => {
      if (v === iso) return
      onChange?.({ target: { value: v }, currentTarget: { value: v } } as React.ChangeEvent<HTMLInputElement>)
    }
    const openPicker = () => {
      const el = pickerRef.current
      if (!el || disabled) return
      try { el.showPicker() } catch { el.focus(); el.click() }
    }
    const invalid = editing && parseDateText(text, dateFormat) === null
    // Width classes (w-36, w-full...) size the wrapper; the field fills it.
    const sized = /(^|\s)(w-|min-w-|flex-1)/.test(className ?? '')

    return (
      <div className={cn('relative', sized ? 'inline-block align-middle' : 'block w-full', sized && className?.match(/(^|\s)(w-\S+|min-w-\S+|flex-1)/g)?.join(' '))}>
        <input
          ref={ref}
          type="text"
          inputMode="numeric"
          id={id}
          name={name}
          required={required}
          autoFocus={autoFocus}
          title={title}
          disabled={disabled}
          placeholder={placeholder ?? dateFormat}
          className={cn(className, 'w-full !pr-8', invalid && '!border-red-400')}
          value={text}
          onFocus={() => setEditing(true)}
          onChange={e => {
            const typed = autoSeparate(e.target.value, text, dateFormat)
            setText(typed)
            const v = parseDateText(typed, dateFormat)
            if (v !== null) emit(v)
          }}
          onBlur={e => {
            const v = parseDateText(text, dateFormat, true)
            if (v !== null) emit(v)
            setEditing(false); setText(v ? fmtDate(v) : v === '' ? '' : shown); onBlur?.(e)
          }}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); openPicker() }
            onKeyDown?.(e)
          }}
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          onClick={openPicker}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 disabled:opacity-40"
          title="Pick a date"
        >
          <CalendarDays size={14} />
        </button>
        <input
          ref={pickerRef}
          type="date"
          tabIndex={-1}
          aria-hidden
          min={min}
          max={max}
          value={iso}
          onChange={e => emit(e.target.value)}
          // Sits over the calendar button, invisible, so a tap lands on the native date field
          // itself: phones (iOS Safari above all) open their own picker for that, while a
          // scripted showPicker() on a hidden field is often ignored there. A click on a
          // computer still calls showPicker(), since a desktop date field opens its picker only
          // from its own icon. 16px text stops iOS zooming in when the field takes focus.
          onClick={e => { try { e.currentTarget.showPicker() } catch { /* opens natively */ } }}
          disabled={disabled}
          className="absolute right-0 top-0 h-full w-8 opacity-0 cursor-pointer text-base disabled:cursor-default"
        />
      </div>
    )
  }
)
DateInput.displayName = 'DateInput'

// ── Amount calculator ────────────────────────────────────────────────────────
// A button + popover pocket calculator for Amount fields — e.g. dividing a purchase into
// N monthly installments. Sequential (not algebraic-precedence) evaluation, matching how a
// real pocket calculator works: each operator immediately applies to the running total.
type CalcOp = '+' | '-' | '×' | '÷'
const calcApply = (a: number, op: CalcOp, b: number): number => {
  switch (op) {
    case '+': return a + b
    case '-': return a - b
    case '×': return a * b
    case '÷': return b !== 0 ? a / b : NaN
  }
}
// Rounds away binary floating-point noise (0.1 + 0.2 -> 0.30000000000000004) without
// truncating amounts that genuinely need more than 2 decimals (e.g. share prices).
const calcFormat = (n: number): string => {
  if (!isFinite(n)) return 'Error'
  return String(parseFloat(n.toFixed(6)))
}

export function AmountCalculator({ value, onApply }: { value: string; onApply: (v: string) => void }) {
  const [open, setOpen] = useState(false)
  const [display, setDisplay] = useState('0')
  const [acc, setAcc] = useState<number | null>(null)
  const [op, setOp] = useState<CalcOp | null>(null)
  const [resetOnNextDigit, setResetOnNextDigit] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  const handleOpen = () => {
    const seed = parseFloat(value)
    setDisplay(!isNaN(seed) ? String(seed) : '0')
    setAcc(null)
    setOp(null)
    setResetOnNextDigit(false)
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => { if (!containerRef.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])
  // Local (not the shared document-level useEscapeKey) so Escape closes just this popover —
  // stopPropagation keeps it from also bubbling up to the host modal's own Escape-to-close.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) }
  }

  const pressDigit = (d: string) => {
    setDisplay(cur => {
      if (resetOnNextDigit || cur === 'Error') return d === '.' ? '0.' : d
      if (d === '.') return cur.includes('.') ? cur : cur + '.'
      if (cur === '0') return d
      return cur + d
    })
    setResetOnNextDigit(false)
  }
  const pressOp = (nextOp: CalcOp) => {
    const cur = parseFloat(display)
    if (op !== null && acc !== null && !resetOnNextDigit) {
      const result = calcApply(acc, op, cur)
      setAcc(result)
      setDisplay(calcFormat(result))
    } else {
      setAcc(cur)
    }
    setOp(nextOp)
    setResetOnNextDigit(true)
  }
  const pressEquals = () => {
    const cur = parseFloat(display)
    const result = op !== null && acc !== null ? calcApply(acc, op, cur) : cur
    setDisplay(calcFormat(result))
    setAcc(null)
    setOp(null)
    setResetOnNextDigit(true)
    if (isFinite(result)) { onApply(calcFormat(result)); setOpen(false) }
  }
  const pressClear = () => { setDisplay('0'); setAcc(null); setOp(null); setResetOnNextDigit(false) }
  const pressBackspace = () => setDisplay(cur => (cur.length > 1 && cur !== 'Error' ? cur.slice(0, -1) : '0'))
  const pressSign = () => setDisplay(cur => cur === '0' ? cur : cur.startsWith('-') ? cur.slice(1) : '-' + cur)

  const btn = 'rounded-md py-2 text-sm font-medium hover:bg-slate-100 active:bg-slate-200'
  return (
    <div ref={containerRef} className="relative shrink-0" onKeyDown={handleKeyDown}>
      <button type="button" onClick={() => (open ? setOpen(false) : handleOpen())} title="Calculator"
        className="flex items-center justify-center w-9 h-9 rounded-md border border-slate-300 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-700">
        <CalculatorIcon size={16} />
      </button>
      {open && (
        <div className="absolute z-50 mt-1 right-0 w-52 bg-white border border-slate-200 rounded-lg shadow-lg p-2">
          <div className="text-right text-lg font-mono px-2 py-1.5 mb-1.5 bg-slate-50 rounded border border-slate-100 truncate">{display}</div>
          <div className="grid grid-cols-4 gap-1">
            <button type="button" onClick={pressClear} className={cn(btn, 'text-red-500')}>C</button>
            <button type="button" onClick={pressBackspace} className={cn(btn, 'flex items-center justify-center')}><Delete size={14} /></button>
            <button type="button" onClick={pressSign} className={btn}>±</button>
            <button type="button" onClick={() => pressOp('÷')} className={cn(btn, 'text-blue-600')}>÷</button>
            <button type="button" onClick={() => pressDigit('7')} className={btn}>7</button>
            <button type="button" onClick={() => pressDigit('8')} className={btn}>8</button>
            <button type="button" onClick={() => pressDigit('9')} className={btn}>9</button>
            <button type="button" onClick={() => pressOp('×')} className={cn(btn, 'text-blue-600')}>×</button>
            <button type="button" onClick={() => pressDigit('4')} className={btn}>4</button>
            <button type="button" onClick={() => pressDigit('5')} className={btn}>5</button>
            <button type="button" onClick={() => pressDigit('6')} className={btn}>6</button>
            <button type="button" onClick={() => pressOp('-')} className={cn(btn, 'text-blue-600')}>−</button>
            <button type="button" onClick={() => pressDigit('1')} className={btn}>1</button>
            <button type="button" onClick={() => pressDigit('2')} className={btn}>2</button>
            <button type="button" onClick={() => pressDigit('3')} className={btn}>3</button>
            <button type="button" onClick={() => pressOp('+')} className={cn(btn, 'text-blue-600')}>+</button>
            <button type="button" onClick={() => pressDigit('0')} className={cn(btn, 'col-span-2')}>0</button>
            <button type="button" onClick={() => pressDigit('.')} className={btn}>.</button>
            <button type="button" onClick={pressEquals} className={cn(btn, 'bg-blue-600 text-white hover:bg-blue-700')}>=</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Select ────────────────────────────────────────────────────────────────────
export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, children, ...props }, ref) => (
    <select
      ref={ref}
      className={cn(
        'block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500',
        className,
      )}
      {...props}
    >
      {children}
    </select>
  )
)
Select.displayName = 'Select'

// ── AccountOptions ────────────────────────────────────────────────────────────
// Canonical account-type order, matching the Accounts_Type Postgres enum.
export const ACCOUNT_TYPE_ORDER = [
  'Cash', 'Checking', 'Savings', 'Credit Card',
  'Brokerage', 'Pension', 'Other Investment', 'Margin',
  'Loan', 'Real Estate', 'Vehicle', 'Asset', 'Liability', 'Other',
]

// Renders <optgroup> blocks (one per account type present, in canonical order) for a
// native <select>/<Select> — drop-in replacement for `accounts.map(a => <option>...)`
// wherever a dropdown lists accounts, so every account picker in the app groups them
// the same way (Cash Register was first; this makes it consistent everywhere else).
// Any type not in ACCOUNT_TYPE_ORDER still gets its own group, appended at the end,
// so an account is never silently dropped just because its type is unrecognized.
export function AccountOptions({ accounts }: { accounts: Record<string, unknown>[] }) {
  const byType = new Map<string, Record<string, unknown>[]>()
  for (const a of accounts) {
    const t = String(a.type ?? 'Other')
    if (!byType.has(t)) byType.set(t, [])
    byType.get(t)!.push(a)
  }
  const orderedTypes = [
    ...ACCOUNT_TYPE_ORDER.filter(t => byType.has(t)),
    ...[...byType.keys()].filter(t => !ACCOUNT_TYPE_ORDER.includes(t)),
  ]
  return (
    <>
      {orderedTypes.map(type => (
        <optgroup key={type} label={type}>
          {byType.get(type)!.map(a => (
            <option key={String(a.id)} value={String(a.id)}>
              {String(a.name)}{a.is_active === false ? ' (inactive)' : ''}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  )
}

// ── AccountLink ───────────────────────────────────────────────────────────────
// Renders an account name as a link into its Cash Register or Investment Register
// entry (scoped to that one account via ?accountsId=), used wherever a report shows
// an account name. Routes by type: CASH_ACCOUNT_TYPES -> /register, INVESTMENT_
// ACCOUNT_TYPES -> /investments; anything else (id/type unknown, or a type with no
// register of its own, e.g. Liability) falls back to plain text. The ?from=report
// marker tells Register/Investments to show a Back button (plain navigate(-1) —
// their own tab/filter state is persisted, not component-local, so browser-back
// naturally restores it without any return-path plumbing).
export function AccountLink({ id, name, type }: { id?: number | string | null; name: string; type?: string | null }) {
  const navigate = useNavigate()
  const numId = id != null ? Number(id) : null
  if (numId == null || !Number.isFinite(numId) || !type) return <>{name}</>
  const isCash = CASH_ACCOUNT_TYPES.includes(type)
  const isInvestment = INVESTMENT_ACCOUNT_TYPES.includes(type)
  if (!isCash && !isInvestment) return <>{name}</>
  const href = isCash
    ? `/register?accountsId=${numId}&from=report`
    : `/investments?accountsId=${numId}&tab=transactions&from=report`
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); navigate(href) }}
      className="text-blue-700 hover:underline text-left"
    >
      {name}
    </button>
  )
}

// ── BatchAccountPicker (shared confirm popover for batch move actions) ────────
// A small target-account picker used by grid multi-row-select "move to..." actions
// (Investments Transactions/Cash, Cash Register) — lets the caller supply whatever
// account list/title fits its own context (investment accounts, cash accounts, etc.).
export function BatchAccountPicker({ title, count, accounts, saving, onCancel, onApply }: {
  title: string
  count: number
  accounts: Record<string, unknown>[]
  saving: boolean
  onCancel: () => void
  onApply: (accountId: number) => void
}) {
  const [target, setTarget] = useState('')
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm">
        <div className="flex items-center justify-between px-5 py-2.5 border-b border-slate-200">
          <h2 className="text-base font-semibold">{title}</h2>
          <button onClick={onCancel} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>
        <div className="px-5 py-3 space-y-3">
          <p className="text-sm text-slate-600">{count} transaction{count === 1 ? '' : 's'} selected.</p>
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Target account *</label>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={target} onChange={e => setTarget(e.target.value)}>
              <option value="">— select —</option>
              <AccountOptions accounts={accounts} />
            </select>
          </div>
        </div>
        <div className="flex justify-end gap-2 px-5 py-3 border-t border-slate-200">
          <Button variant="secondary" size="sm" onClick={onCancel}>Cancel</Button>
          <Button size="sm" disabled={!target || saving} onClick={() => onApply(Number(target))}>
            {saving ? 'Applying…' : 'Apply'}
          </Button>
        </div>
      </div>
    </div>
  )
}

// ── SearchableSelect ──────────────────────────────────────────────────────────
export interface SearchableOption { value: string; label: string; disabled?: boolean }

export function SearchableSelect({ value, onChange, options, placeholder = '— none —', className }: {
  value: string
  onChange: (value: string) => void
  options: SearchableOption[]
  placeholder?: string
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const selectedLabel = options.find(o => o.value === value && !o.disabled)?.label ?? ''

  const filtered = query
    ? options.filter(o => o.disabled || o.label.toLowerCase().includes(query.toLowerCase()))
    : options

  const handleOpen = () => { setOpen(true); setQuery(''); setTimeout(() => inputRef.current?.focus(), 0) }

  const handleSelect = useCallback((val: string) => { onChange(val); setOpen(false); setQuery('') }, [onChange])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { setOpen(false); setQuery('') }
    if (e.key === 'Enter') {
      const first = filtered.find(o => !o.disabled)
      if (first) handleSelect(first.value)
    }
  }

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => { if (!containerRef.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <button type="button" onClick={handleOpen}
        className="w-full flex items-center justify-between rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-left focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500">
        <span className={selectedLabel ? 'text-slate-900' : 'text-slate-400'}>{selectedLabel || placeholder}</span>
        <svg className="w-4 h-4 text-slate-400 shrink-0 ml-2" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-slate-200 rounded-lg shadow-lg">
          <div className="p-2 border-b border-slate-100">
            <input ref={inputRef} type="text" value={query} onChange={e => setQuery(e.target.value)}
              onKeyDown={handleKeyDown} placeholder="Search…"
              className="w-full rounded border border-slate-300 px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500" />
          </div>
          <ul className="max-h-52 overflow-y-auto py-1">
            <li className="px-3 py-1.5 text-sm text-slate-400 hover:bg-slate-50 cursor-pointer"
              onMouseDown={() => handleSelect('')}>{placeholder}</li>
            {filtered.map((o, i) => o.disabled
              ? <li key={i} className="px-3 py-1 text-xs text-slate-400 italic select-none">{o.label}</li>
              : <li key={i} onMouseDown={() => handleSelect(o.value)}
                  className={cn('px-3 py-1.5 text-sm cursor-pointer hover:bg-blue-50 hover:text-blue-700',
                    o.value === value && 'bg-blue-50 text-blue-700 font-medium')}>
                  {o.label}
                </li>
            )}
            {filtered.filter(o => !o.disabled).length === 0 && (
              <li className="px-3 py-3 text-sm text-slate-400 text-center">No results</li>
            )}
          </ul>
        </div>
      )}
    </div>
  )
}

// ── Spinner ───────────────────────────────────────────────────────────────────
export function Spinner({ size = 20 }: { size?: number }) {
  return (
    <svg
      className="animate-spin text-blue-500"
      width={size} height={size}
      viewBox="0 0 24 24" fill="none"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
    </svg>
  )
}

// ── PageHeader ────────────────────────────────────────────────────────────────
export function PageHeader({ title, subtitle, actions, phoneTitle }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode; phoneTitle?: string }) {
  // On a phone the title is shown in the app bar at the top (see Layout), so it is not repeated here.
  const setPhoneTitle = useContext(PhoneTitleContext)
  const barTitle = phoneTitle || title        // a page whose own title is empty (Security Detail) can still name itself in the bar
  useEffect(() => { setPhoneTitle(barTitle) }, [barTitle, setPhoneTitle])
  return (
    <div className={cn('items-center justify-between gap-3 flex-wrap px-3 sm:px-6 py-3 sm:py-4 border-b border-slate-200 bg-white', subtitle || actions ? 'flex' : 'hidden sm:flex')}>
      <div>
        <h1 className="hidden sm:block text-lg font-semibold text-slate-900">{title}</h1>
        {subtitle && <p className="text-sm text-slate-500 mt-0.5">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2 flex-wrap">{actions}</div>}
    </div>
  )
}

// ── Prices-updated indicator ──────────────────────────────────────────────────
// "Prices updated 4 min ago · 18:20" — turns amber after 30 min and red after 3 h, so a view
// that has gone stale (or a refresh that stopped) is obvious at a glance. `at` is an ISO time.
export function PricesUpdated({ at, detail, className }: { at?: string | null; detail?: string; className?: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t) }, [])
  if (!at) return null
  const t = new Date(at).getTime()
  if (Number.isNaN(t)) return null
  const min = Math.max(0, Math.floor((now - t) / 60_000))
  const rel = min < 1 ? 'just now'
    : min < 60 ? `${min} min ago`
    : min < 48 * 60 ? `${Math.floor(min / 60)} h ${min % 60} min ago`
    : `${Math.floor(min / 1440)} days ago`
  const tone = min >= 180 ? 'text-red-600' : min >= 30 ? 'text-amber-600' : 'text-slate-500'
  const when = new Date(t).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
  const tip = `Last price download: ${when}.${detail ? ` ${detail}` : ''} Turns amber after 30 minutes and red after 3 hours.`
  return (
    <Tooltip text={tip}>
      <span className={`text-xs whitespace-nowrap ${tone} ${className ?? ''}`}>
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-current mr-1.5 align-middle" />
        Prices updated {rel}
      </span>
    </Tooltip>
  )
}

// ── Stat card ─────────────────────────────────────────────────────────────────
export function StatCard({ label, value, sub, color, subs, compact, onClick, className: extra }: {
  label: string; value: string; sub?: string; color?: string; className?: string
  subs?: { text: string; color?: string; parts?: { text: string; color?: string }[] }[]   // `parts`: several figures, each in its own colour, on one line
  compact?: boolean; onClick?: () => void
}) {
  const content = (
    <>
      <p className={cn('font-medium text-slate-500 uppercase tracking-wide', compact ? 'text-xs' : 'text-xs')}>{label}</p>
      <p className={cn('font-bold mt-1', compact ? 'text-lg' : 'text-2xl', color ?? 'text-slate-900')}>{value}</p>
      {subs?.map((s, i) => <p key={i} className={cn('mt-0.5', compact ? 'text-xs sm:truncate' : 'text-xs', s.color ?? 'text-slate-400')}>
        {s.parts ? s.parts.map((p, j) => <span key={j} className={cn(j > 0 && 'ml-2', p.color)}>{p.text}</span>) : s.text}
      </p>)}
      {!subs && sub && <p className={cn('mt-0.5 text-slate-400 text-xs')}>{sub}</p>}
    </>
  )
  const className = cn(
    'bg-white rounded-xl border border-slate-200 shadow-sm',
    compact ? 'p-2.5' : 'p-4',
    onClick && 'text-left w-full hover:border-blue-300 hover:shadow-md transition-shadow cursor-pointer',
    extra,
  )
  if (onClick) return <button onClick={onClick} className={className}>{content}</button>
  return <div className={className}>{content}</div>
}

// ── Tooltip ────────────────────────────────────────────────────────────────────
// Portal-based so it isn't clipped by table overflow or sticky headers.
// Also opens on tap (not just hover), since touch devices never produce a hover
// state — without this, none of these info hints would ever be reachable on mobile.
export function Tooltip({ text, children }: { text: string; children: React.ReactNode }) {
  const [pos, setPos] = useState<{ x: number; top: number; bottom: number } | null>(null)
  const ref = useRef<HTMLSpanElement>(null)

  const show = (e: React.SyntheticEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setPos({ x: r.left + r.width / 2, top: r.top, bottom: r.bottom })
  }

  useEffect(() => {
    if (!pos) return
    const onOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setPos(null)
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [pos])

  return (
    <span
      ref={ref}
      className="inline-flex items-center gap-0.5 cursor-help"
      onMouseEnter={show}
      onMouseLeave={() => setPos(null)}
      onClick={show}
    >
      {children}
      <span className="ml-0.5 text-slate-400 text-[10px] leading-none">ⓘ</span>
      {pos && createPortal(
        <div
          style={
            pos.top > 160
              ? { position: 'fixed', left: pos.x, top: pos.top - 8, transform: 'translate(-50%, -100%)', zIndex: 9999 }
              : { position: 'fixed', left: pos.x, top: pos.bottom + 8, transform: 'translateX(-50%)', zIndex: 9999 }
          }
          className="w-56 rounded bg-slate-800 px-2.5 py-1.5 text-xs text-white shadow-lg whitespace-normal text-center pointer-events-none"
        >
          {text}
        </div>,
        document.body
      )}
    </span>
  )
}

// ── Columns menu (show/hide grid columns) ──────────────────────────────────────
// Pairs with useGridColumnState's `columns`/`toggleColumn`:
//   <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
export function ColumnsMenu({ columns, onToggle }: {
  columns: { colId: string; headerName: string; hidden: boolean }[]
  onToggle: (colId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onOutside = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [open])

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen(o => !o)}
        className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-600">
        <Columns3 size={13} /> Columns
      </button>
      {open && (
        <div className="absolute top-full right-0 mt-1 z-30 bg-white border border-slate-200 rounded shadow-lg p-2 min-w-[180px] max-h-72 overflow-y-auto">
          {columns.map(c => (
            <label key={c.colId} className="flex items-center gap-2 px-1.5 py-1 text-xs cursor-pointer hover:bg-slate-50 rounded">
              <input type="checkbox" checked={!c.hidden} onChange={() => onToggle(c.colId)} />
              {c.headerName}
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Copy to Excel button ────────────────────────────────────────────────────────
// Copies the grid's current view — respecting sort, filter and column
// visibility/order, same as what's on screen — to the clipboard as tab-separated
// text, which Excel/Sheets paste back into cells/columns rather than one text blob.
// For a grid using an infinite/server-side row model, this only copies whichever
// rows have been scrolled into view and loaded client-side, not the full server dataset.
// Inside a report, a grid's button also registers the grid for the report's Export to Excel (lib/exportTable.ts),
// since an AG Grid is not a <table> the export could find on the page.
export function CopyToExcelButton({ gridApi, getRows }: {
  gridApi?: GridApi | null
  // For a table that isn't an ag-Grid: the rows to copy, already formatted the way the page shows them.
  getRows?: () => (string | number | null | undefined)[][]
}) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const spanRef = useRef<HTMLSpanElement>(null)
  const registry = useContext(GridExportRegistry)
  useEffect(() => {
    if (!registry || !gridApi) return
    const entry = { el: spanRef.current, api: gridApi }
    registry.add(entry)
    return () => { registry.delete(entry) }
  }, [registry, gridApi])

  const handleCopy = async () => {
    const tsv = getRows
      ? getRows().map(r => r.map(c => String(c ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n')
      : gridApi?.getDataAsCsv({ columnSeparator: '\t' })
    if (!tsv) return
    try {
      await navigator.clipboard.writeText(tsv)
      setStatus('copied')
    } catch {
      setStatus('failed')
    }
    setTimeout(() => setStatus('idle'), 1500)
  }

  return (
    <span ref={spanRef} className={!getRows && !gridApi ? 'max-sm:hidden' : undefined}>   {/* on a phone a grid is a list of cards: nothing for this button to copy */}
    <button onClick={handleCopy} disabled={!getRows && !gridApi}
      className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-600 disabled:opacity-50 disabled:cursor-not-allowed">
      {status === 'copied' ? <><Check size={13} /> Copied</>
        : status === 'failed' ? <><X size={13} /> Copy failed</>
        : <><ClipboardCopy size={13} /> Copy to Excel</>}
    </button>
    </span>
  )
}

// ── useSortTable ───────────────────────────────────────────────────────────────
function _sortRows<T>(data: T[], sortKey: string | null, sortDir: 'asc' | 'desc'): T[] {
  if (!sortKey) return data
  return [...data].sort((a, b) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const av = (a as any)[sortKey], bv = (b as any)[sortKey]
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'number' && typeof bv === 'number')
      return sortDir === 'asc' ? av - bv : bv - av
    return sortDir === 'asc'
      ? String(av).localeCompare(String(bv))
      : String(bv).localeCompare(String(av))
  })
}

export function useSortTable<T>(
  data: T[],
  defaultKey: string | null = null,
  defaultDir: 'asc' | 'desc' = 'asc'
) {
  const [sortKey, setSortKey] = useState<string | null>(defaultKey)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(defaultDir)

  const toggleSort = useCallback((key: string) => {
    setSortKey(key)
    setSortDir(d => sortKey === key ? (d === 'asc' ? 'desc' : 'asc') : 'asc')
  }, [sortKey])

  const sorted = useMemo(() => _sortRows(data, sortKey, sortDir), [data, sortKey, sortDir])

  return { sorted, sortKey, sortDir, toggleSort }
}

// Same as useSortTable, but the sort column/direction is saved server-side (via
// usePersist) under `persistKey` instead of living in component state — so it
// survives navigating away (e.g. clicking into a Security Detail page) and back,
// instead of resetting to defaultKey/defaultDir on every remount.
export function useSortTablePersisted<T>(
  data: T[],
  persistKey: string,
  defaultKey: string | null = null,
  defaultDir: 'asc' | 'desc' = 'asc'
) {
  const [sortKey, setSortKey] = usePersist<string | null>(`${persistKey}:key`, defaultKey)
  const [sortDir, setSortDir] = usePersist<'asc' | 'desc'>(`${persistKey}:dir`, defaultDir)

  const toggleSort = useCallback((key: string) => {
    setSortDir(sortKey === key ? (sortDir === 'asc' ? 'desc' : 'asc') : 'asc')
    setSortKey(key)
  }, [sortKey, sortDir, setSortKey, setSortDir])

  const setSort = useCallback((key: string, dir: 'asc' | 'desc') => {
    setSortKey(key); setSortDir(dir)
  }, [setSortKey, setSortDir])

  const sorted = useMemo(() => _sortRows(data, sortKey, sortDir), [data, sortKey, sortDir])

  return { sorted, sortKey, sortDir, toggleSort, setSort }
}

// ── MobileSort ────────────────────────────────────────────────────────────────
// On a phone a report table shows as cards, without its header row, so its columns can't be
// tapped to sort. This "Sort by" list with an up/down button stands in for them there (hidden
// from 768px up). It sets the same saved sort as the column headers. Picking a column sorts
// numbers largest first and text A to Z; the arrow button reverses it.
export function MobileSort({ options, currentKey, currentDir, onSet }: {
  options: { key: string; label: string; text?: boolean }[]
  currentKey: string | null
  currentDir: 'asc' | 'desc'
  onSet: (key: string, dir: 'asc' | 'desc') => void
}) {
  const key = options.some(o => o.key === currentKey) ? currentKey! : ''
  return (
    <div className="md:hidden flex items-center gap-2 py-2 px-1 text-sm">
      <span className="text-slate-500 whitespace-nowrap">Sort by</span>
      <select
        className="flex-1 min-w-0 rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900"
        value={key}
        onChange={e => { const o = options.find(x => x.key === e.target.value); if (o) onSet(o.key, o.text ? 'asc' : 'desc') }}
      >
        {!key && <option value="">—</option>}
        {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
      </select>
      <button
        type="button"
        disabled={!key}
        onClick={() => onSet(key, currentDir === 'asc' ? 'desc' : 'asc')}
        className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-slate-700 disabled:opacity-40"
        title={currentDir === 'asc' ? 'Ascending: tap for descending' : 'Descending: tap for ascending'}
      >
        {currentDir === 'asc' ? '▲' : '▼'}
      </button>
    </div>
  )
}

// ── ColHeader ─────────────────────────────────────────────────────────────────
interface ColHeaderProps {
  label: React.ReactNode
  sortKey: string
  currentKey: string | null
  currentDir: 'asc' | 'desc'
  onSort: (k: string) => void
  align?: 'left' | 'right' | 'center'
  tooltip?: string
  className?: string
}

export function ColHeader({ label, sortKey, currentKey, currentDir, onSort, align = 'left', tooltip, className }: ColHeaderProps) {
  const active = currentKey === sortKey
  const content = (
    <button
      type="button"
      onClick={() => onSort(sortKey)}
      className={cn(
        'inline-flex items-center gap-0.5 cursor-pointer hover:text-slate-700 select-none whitespace-nowrap',
        align === 'right' && 'flex-row-reverse w-full justify-start'
      )}
    >
      {label}
      <span className={cn('text-[9px] ml-0.5', active ? 'text-blue-500' : 'text-slate-300')}>
        {active ? (currentDir === 'asc' ? '▲' : '▼') : '⇅'}
      </span>
    </button>
  )
  return (
    <th className={cn(
      'px-3 py-2 font-semibold',
      align === 'left' && 'text-left',
      align === 'right' && 'text-right',
      align === 'center' && 'text-center',
      className
    )}>
      {tooltip ? <Tooltip text={tooltip}>{content}</Tooltip> : content}
    </th>
  )
}
