import { useState, useMemo, useRef, useEffect, useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getPayeeTopCategories } from '@/lib/api'
import { Input, Button, AccountOptions, AmountCalculator } from '@/components/ui'
import { LabelPicker } from '@/components/LabelPicker'
import { Attachments } from '@/components/Attachments'
import { ExplainWindow } from '@/components/Explain'
import { OwedModal } from '@/components/OwedToMe'
import { useRole } from '@/lib/auth'
import { monthsBefore, seriesOf } from '@/lib/settle'
import { ReadDocument } from '@/components/ReadDocument'
import { joinLabels } from '@/lib/labels'
import { useEscapeKey } from '@/lib/uiHooks'
import { fmtEur, cn } from '@/lib/utils'
import { getSettings } from '@/lib/settings'
import { CASH_ACCOUNT_TYPES } from '@/lib/accountTypes'
import { Plus, X, Save, ArrowLeftRight, Copy, HandCoins, Lightbulb } from 'lucide-react'
import { api, getOwed, type DocumentRead } from '@/lib/api'
import { CATEGORY_TYPES, PERIODICITIES, today } from '@/lib/txModal'

/** The n instalment amounts of a series whose instalment is `amount`, in whole cents, as card issuers book them: each is the
 *  series total ÷ n rounded half up, the last takes what is left (−144.35 in 6 → 5 × −24.06 and −24.05). Whole cents stay equal. */
/** Splits made to add up to an instalment's amount again after rounding: the difference goes to the largest split. */
/** Offsets dateStr by n periods of freq — shared by installment-series creation. */
export type TxForm = {
  id?: number
  accounts_id: number
  date: string
  description: string
  total_amount: string
  payees_id: string
  categories_id: string
  memo: string
  is_draft: boolean
  cleared: boolean
  reconciled: boolean
  is_transfer: boolean
  transfer_account_id: string
  labels_ids?: number[]
  files?: File[]          // chosen for a transaction not saved yet; sent once it is
}

export type SplitRow = { categories_id: string; amount: string; memo: string; labels_ids?: number[] }

interface ModalProps {
  form: TxForm
  splits: SplitRow[]
  useSplits: boolean
  setUseSplits: (v: boolean) => void
  onFormChange: (f: TxForm) => void
  onSplitsChange: (s: SplitRow[]) => void
  payees: Record<string, unknown>[]
  categories: Record<string, unknown>[]
  accounts: Record<string, unknown>[]
  onSave: () => void
  onDelete?: () => void
  onDuplicate?: () => void
  onClose: () => void
  onPayeeCreated: (p: { id: number; name: string }) => void
  onCategoryCreated?: (c: { id: number; full_path: string; type: string }) => void
  saving: boolean
  error: string | null
  recurringEnabled: boolean
  setRecurringEnabled: (v: boolean) => void
  recurringName: string
  setRecurringName: (v: string) => void
  recurringFreq: string
  setRecurringFreq: (v: string) => void
  recurringNextDue: string
  setRecurringNextDue: (v: string) => void
  installmentEnabled: boolean
  setInstallmentEnabled: (v: boolean) => void
  installmentCount: string
  setInstallmentCount: (v: string) => void
  installmentFreq: string
  setInstallmentFreq: (v: string) => void
}

/** Payee selector with inline "＋ Add new payee" when no match is found. */
export function PayeeSelect({ value, onChange, payees, onPayeeCreated, empty = '— none —' }: {
  value: string
  onChange: (v: string) => void
  payees: Record<string, unknown>[]
  onPayeeCreated: (p: { id: number; name: string }) => void
  empty?: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const selectedLabel = payees.find(p => String(p.id) === value)?.name as string ?? ''
  const filtered = query
    ? payees.filter(p => String(p.name).toLowerCase().includes(query.toLowerCase()))
    : payees
  const noMatch = query.trim() !== '' && filtered.length === 0

  const handleOpen = () => { setOpen(true); setQuery(''); setTimeout(() => inputRef.current?.focus(), 0) }
  const handleSelect = useCallback((val: string) => { onChange(val); setOpen(false); setQuery('') }, [onChange])

  const handleCreate = async () => {
    const name = query.trim()
    if (!name) return
    setCreating(true)
    try {
      const res = await api.post('/static-data/payees', { name })
      const newPayee = { id: res.data.id, name }
      onPayeeCreated(newPayee)
      handleSelect(String(res.data.id))
    } finally {
      setCreating(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { setOpen(false); setQuery('') }
    if (e.key === 'Enter') {
      if (noMatch) { handleCreate(); return }
      if (filtered[0]) handleSelect(String(filtered[0].id))
    }
  }

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => { if (!containerRef.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <div ref={containerRef} className="relative">
      <button type="button" onClick={handleOpen}
        className="w-full flex items-center justify-between rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-left focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500">
        <span className={selectedLabel ? 'text-slate-900' : 'text-slate-400'}>{selectedLabel || empty}</span>
        <svg className="w-4 h-4 text-slate-400 shrink-0 ml-2" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-slate-200 rounded-lg shadow-lg">
          <div className="p-2 border-b border-slate-100">
            <input ref={inputRef} type="text" value={query} onChange={e => setQuery(e.target.value)}
              onKeyDown={handleKeyDown} placeholder="Search or type new name…"
              className="w-full rounded border border-slate-300 px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500" />
          </div>
          <ul className="max-h-52 overflow-y-auto py-1">
            <li className="px-3 py-1.5 text-sm text-slate-400 hover:bg-slate-50 cursor-pointer" onMouseDown={() => handleSelect('')}>{empty}</li>
            {filtered.map(p => (
              <li key={String(p.id)} onMouseDown={() => handleSelect(String(p.id))}
                className={`px-3 py-1.5 text-sm cursor-pointer hover:bg-blue-50 hover:text-blue-700 ${String(p.id) === value ? 'bg-blue-50 text-blue-700 font-medium' : ''}`}>
                {String(p.name)}
              </li>
            ))}
            {noMatch && (
              <li onMouseDown={handleCreate}
                className="px-3 py-2 text-sm cursor-pointer text-blue-600 hover:bg-blue-50 flex items-center gap-1.5 border-t border-slate-100">
                <Plus size={13} /> {creating ? 'Adding…' : `Add "${query.trim()}"`}
              </li>
            )}
            {!noMatch && filtered.length === 0 && (
              <li className="px-3 py-3 text-sm text-slate-400 text-center">No results</li>
            )}
          </ul>
        </div>
      )}
    </div>
  )
}

/**
 * Category selector with inline "＋ Add" when no match is found — like PayeeSelect,
 * but categories are hierarchical (full_path uses " : " as a separator) and require
 * a Categories_Type, so creating one is a small two-step affair: pick/confirm a
 * type, then create. Typing "Vacation : Skiing" walks each " : "-separated segment,
 * reusing any that already exist as an exact full_path match and only creating the
 * missing tail — so nesting a new category under an existing parent needs no
 * separate "choose parent" step.
 */
export function CategorySelect({ value, onChange, categories, onCategoryCreated, className, empty = '— none —' }: {
  value: string
  onChange: (v: string) => void
  categories: Record<string, unknown>[]
  onCategoryCreated?: (c: { id: number; full_path: string; type: string }) => void
  className?: string
  empty?: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [newType, setNewType] = useState('Expense')
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const selectable = categories.filter(c => !c._disabled)
  const selectedLabel = selectable.find(c => String(c.id) === value)?.full_path as string ?? ''
  const filtered = query
    ? categories.filter(c => c._disabled || String(c.full_path).toLowerCase().includes(query.toLowerCase()))
    : categories
  const trimmedQuery = query.trim()
  const exactMatch = selectable.some(c => String(c.full_path).toLowerCase() === trimmedQuery.toLowerCase())
  const noMatch = trimmedQuery !== '' && !exactMatch

  const handleOpen = () => { setOpen(true); setQuery(''); setTimeout(() => inputRef.current?.focus(), 0) }
  const handleClose = () => { setOpen(false); setQuery('') }
  const handleSelect = useCallback((val: string) => { onChange(val); handleClose() }, [onChange])

  const handleCreate = async () => {
    const segments = trimmedQuery.split(':').map(s => s.trim()).filter(Boolean)
    if (!segments.length) return
    setCreating(true)
    try {
      let parentId: number | null = null
      let pathSoFar = ''
      let leafId = ''
      let known = selectable
      for (const seg of segments) {
        pathSoFar = pathSoFar ? `${pathSoFar} : ${seg}` : seg
        const existing = known.find(c => String(c.full_path).toLowerCase() === pathSoFar.toLowerCase())
        if (existing) {
          parentId = Number(existing.id)
          leafId = String(existing.id)
          continue
        }
        const res: { data: { id: number } } = await api.post('/static-data/categories', { name: seg, parent_id: parentId, type: newType })
        const newCat = { id: res.data.id, full_path: pathSoFar, type: newType }
        onCategoryCreated?.(newCat)
        known = [...known, newCat]
        parentId = res.data.id
        leafId = String(res.data.id)
      }
      handleSelect(leafId)
    } finally {
      setCreating(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') handleClose()
    if (e.key === 'Enter') {
      if (noMatch) { handleCreate(); return }
      const first = filtered.find(c => !c._disabled)
      if (first) handleSelect(String(first.id))
    }
  }

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => { if (!containerRef.current?.contains(e.target as Node)) handleClose() }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <button type="button" onClick={handleOpen}
        className="w-full flex items-center justify-between rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-left focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500">
        <span className={selectedLabel ? 'text-slate-900' : 'text-slate-400'}>{selectedLabel || empty}</span>
        <svg className="w-4 h-4 text-slate-400 shrink-0 ml-2" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-slate-200 rounded-lg shadow-lg">
          <div className="p-2 border-b border-slate-100">
            <input ref={inputRef} type="text" value={query} onChange={e => setQuery(e.target.value)}
              onKeyDown={handleKeyDown} placeholder="Search, or type new (e.g. Vacation : Skiing)…"
              className="w-full rounded border border-slate-300 px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500" />
          </div>
          <ul className="max-h-52 overflow-y-auto py-1">
            <li className="px-3 py-1.5 text-sm text-slate-400 hover:bg-slate-50 cursor-pointer" onMouseDown={() => handleSelect('')}>{empty}</li>
            {filtered.map((c, i) => c._disabled
              ? <li key={i} className="px-3 py-1 text-xs text-slate-400 italic select-none">{String(c.full_path)}</li>
              : <li key={String(c.id)} onMouseDown={() => handleSelect(String(c.id))}
                  className={`px-3 py-1.5 text-sm cursor-pointer hover:bg-blue-50 hover:text-blue-700 ${String(c.id) === value ? 'bg-blue-50 text-blue-700 font-medium' : ''}`}>
                  {String(c.full_path)}
                </li>
            )}
            {!noMatch && filtered.filter(c => !c._disabled).length === 0 && (
              <li className="px-3 py-3 text-sm text-slate-400 text-center">No results</li>
            )}
            {noMatch && (
              <li className="border-t border-slate-100 p-2 flex items-center gap-1.5" onMouseDown={e => e.preventDefault()}>
                <select value={newType} onChange={e => setNewType(e.target.value)}
                  className="rounded border border-slate-300 px-1.5 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-blue-500">
                  {CATEGORY_TYPES.map(t => <option key={t}>{t}</option>)}
                </select>
                <button onClick={handleCreate} disabled={creating}
                  className="flex-1 flex items-center gap-1 text-sm text-blue-600 hover:text-blue-700 disabled:opacity-50">
                  <Plus size={13} /> {creating ? 'Adding…' : `Add "${trimmedQuery}"`}
                </button>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  )
}

export function TxModal({
  form, splits, useSplits, setUseSplits,
  onFormChange, onSplitsChange,
  payees, categories, accounts,
  onSave, onDelete, onDuplicate, onClose, onPayeeCreated, onCategoryCreated, saving, error,
  recurringEnabled, setRecurringEnabled,
  recurringName, setRecurringName,
  recurringFreq, setRecurringFreq,
  recurringNextDue, setRecurringNextDue,
  installmentEnabled, setInstallmentEnabled,
  installmentCount, setInstallmentCount,
  installmentFreq, setInstallmentFreq,
}: ModalProps) {
  const set = (k: keyof TxForm, v: unknown) => onFormChange({ ...form, [k]: v })
  const [showInactiveTargets, setShowInactiveTargets] = useState(false)
  const [explain, setExplain] = useState(false)
  const [owed, setOwed] = useState(false)
  const [newShop, setNewShop] = useState<string | null>(null)        // read from a document, and no payee yet
  const fillFrom = (d: DocumentRead, total: number | null, files: File[]) => {
    onFormChange({ ...form, is_transfer: false, date: d.date ?? form.date, total_amount: total != null ? String(-total) : form.total_amount,
      payees_id: d.payee ? String(d.payee.id) : form.payees_id, categories_id: d.payee?.category_id ? String(d.payee.category_id) : form.categories_id,
      description: form.description || [d.about, d.number].filter(Boolean).join(' '), files: [...(form.files ?? []), ...files] })
    setNewShop(d.payee ? null : d.shop)
  }
  const addShop = async () => {
    if (!newShop) return
    try {
      const { data } = await api.post('/static-data/payees', { name: newShop })
      onPayeeCreated({ id: data.id, name: newShop })
      onFormChange({ ...form, payees_id: String(data.id) })
    } finally { setNewShop(null) }
  }

  // Switching to Transfer auto-fills the configured default payee (Settings →
  // Transfers) when none is chosen yet, so most transfers need no payee typing
  // at all. Never overrides a payee the user already picked.
  const handleTransferToggle = async () => {
    if (form.payees_id) { set('is_transfer', true); return }
    const defaultName = getSettings().defaultTransferPayeeName?.trim()
    if (!defaultName) { set('is_transfer', true); return }
    const existing = payees.find(p => String(p.name).toLowerCase() === defaultName.toLowerCase())
    if (existing) {
      onFormChange({ ...form, is_transfer: true, payees_id: String(existing.id) })
      return
    }
    try {
      const res = await api.post('/static-data/payees', { name: defaultName })
      onPayeeCreated({ id: res.data.id, name: defaultName })
      onFormChange({ ...form, is_transfer: true, payees_id: String(res.data.id) })
    } catch {
      set('is_transfer', true)
    }
  }

  useEscapeKey(explain ? () => setExplain(false) : owed ? () => undefined : onClose)          // the Owed to me window closes itself
  // a purchase someone pays back: from "Glasses - 01/10" the form takes the name, 10 repayments and the amount of one
  const { isAdmin } = useRole()
  const paid = -Number(form.total_amount), series = seriesOf(form.description)
  const currency = String(accounts.find(a => a.id === form.accounts_id)?.currency ?? 'EUR')
  const owedFrom = isAdmin && form.id && !form.is_transfer && !form.is_draft && paid > 0 ? {
    title: (series?.name || form.description || String(payees.find(p => String(p.id) === form.payees_id)?.name ?? '')).slice(0, 200),
    people: [{ payees_id: '', amount: paid.toFixed(2) }], repayments: String(series?.total ?? 1),
    first_due: series ? monthsBefore(form.date, series.number - 1) : form.date, transactions_id: form.id } : null
  const { data: debts = [] } = useQuery({ queryKey: ['owed'], queryFn: getOwed, enabled: !!owedFrom })
  const shared = debts.filter(d => d.transactions_id === form.id         // who already pays back this purchase, entered from this or another of its instalments
    || (!!series?.name && d.transactions_id != null && d.title === series.name))
  const payeeId = form.payees_id ? Number(form.payees_id) : null
  const { data: topCats = [] } = useQuery({
    queryKey: ['payee-top-categories', payeeId],
    queryFn: () => getPayeeTopCategories(payeeId!),
    enabled: !!payeeId,
    staleTime: 60_000,
  })

  const sortedCategories = useMemo(() => {
    if (!payeeId || !(topCats as Record<string,unknown>[]).length) return categories
    const topIds = new Set((topCats as Record<string,unknown>[]).map(c => String(c.id)))
    const top = (topCats as Record<string,unknown>[]).map(tc =>
      categories.find(c => String(c.id) === String(tc.id))
    ).filter(Boolean) as Record<string,unknown>[]
    const rest = categories.filter(c => !topIds.has(String(c.id)))
    return top.length ? [
      { id: '__sep__', full_path: '── Recent for this payee ──', _disabled: true },
      ...top,
      { id: '__sep2__', full_path: '── All categories ──', _disabled: true },
      ...rest,
    ] : categories
  }, [categories, topCats, payeeId])

  const addSplit = () => onSplitsChange([...splits, { categories_id: '', amount: '', memo: '' }])
  const removeSplit = (i: number) => onSplitsChange(splits.filter((_, j) => j !== i))
  const setSplit = (i: number, k: keyof SplitRow, v: string | number[]) =>
    onSplitsChange(splits.map((s, j) => j === i ? { ...s, [k]: v } : s))

  // Positive = incoming to this account (green), negative = outgoing (red) —
  // same convention as every amount column elsewhere in the app. Also flips
  // the transfer-target label: a positive transfer amount means the money is
  // arriving here *from* that other account, not being sent *to* it.
  const parsedAmount = form.total_amount === '' ? NaN : Number(form.total_amount)
  const amountColorClass = Number.isNaN(parsedAmount) || parsedAmount === 0 ? ''
    : parsedAmount > 0 ? 'text-green-700' : 'text-red-600'
  const isIncomingTransfer = !Number.isNaN(parsedAmount) && parsedAmount > 0

  const otherAccounts = accounts.filter(a =>
    a.id !== form.accounts_id &&
    CASH_ACCOUNT_TYPES.includes(String(a.type ?? '')) &&
    (showInactiveTargets || a.is_active !== false || String(a.id) === String(form.transfer_account_id))
  )

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-xl max-h-[92dvh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold">{form.id ? 'Edit Transaction' : 'New Transaction'}</h2>
          {form.id && <button type="button" onClick={() => setExplain(true)} className="ml-auto mr-4 inline-flex items-center gap-1 text-sm text-blue-600 hover:underline"><Lightbulb size={14} /> Explain</button>}
          {owedFrom && <button type="button" onClick={() => setOwed(true)} className="mr-4 inline-flex items-center gap-1 text-sm text-blue-600 hover:underline" title="Someone pays you back for this"><HandCoins size={14} /> Owed to me{shared.length ? ` (${shared.length})` : ''}</button>}
          {owedFrom && owed && <OwedModal start={owedFrom} currency={currency} purchase={{ total: paid * (series?.total ?? 1), shared }} onClose={() => setOwed(false)} />}
          {form.id && explain && <ExplainWindow what={{ tx: form.id }} onClose={() => setExplain(false)} />}
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>

        <div className="px-5 py-4 space-y-3">
          {!form.id && <ReadDocument onFill={fillFrom} onAttached={onClose} />}
          {newShop && !form.payees_id && <p className="text-xs text-slate-600">No payee is called “{newShop}” yet. Choose one below, or <button type="button" className="text-blue-600 hover:underline" onClick={() => void addShop()}>add it as a payee</button>.</p>}
          {/* Transfer toggle */}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => set('is_transfer', false)}
              className={`flex-1 py-1.5 text-sm rounded-md border transition-colors ${!form.is_transfer ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}
            >
              Pay/Receive
            </button>
            <button
              type="button"
              onClick={handleTransferToggle}
              className={`flex-1 py-1.5 text-sm rounded-md border transition-colors flex items-center justify-center gap-1.5 ${form.is_transfer ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}
            >
              <ArrowLeftRight size={13} /> Transfer
            </button>
          </div>

          {/* Row 1: Date + Amount */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Date *</label>
              <Input type="date" value={form.date} onChange={e => set('date', e.target.value)} />
              <label className="flex items-center gap-1.5 mt-1 cursor-pointer w-fit">
                <input
                  type="checkbox"
                  className="rounded"
                  checked={form.date === today()}
                  onChange={e => { if (e.target.checked) set('date', today()) }}
                />
                <span className="text-xs text-slate-500">Today</span>
              </label>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Amount *</label>
              <div className="flex gap-1.5">
                <Input className={cn('flex-1 min-w-0 font-medium', amountColorClass)} type="number" step="0.01" placeholder="0.00" value={form.total_amount} onChange={e => set('total_amount', e.target.value)} />
                <AmountCalculator value={form.total_amount} onApply={v => set('total_amount', v)} />
              </div>
            </div>
          </div>

          {form.is_transfer ? (
            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-500">Transfer {isIncomingTransfer ? 'From' : 'To'} Account *</label>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      className="rounded"
                      checked={showInactiveTargets}
                      onChange={e => setShowInactiveTargets(e.target.checked)}
                    />
                    <span className="text-xs text-slate-500">Show inactive</span>
                  </label>
                </div>
                <select
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  value={form.transfer_account_id}
                  onChange={e => set('transfer_account_id', e.target.value)}
                >
                  <option value="">— select target account —</option>
                  <AccountOptions accounts={otherAccounts as Record<string, unknown>[]} />
                </select>
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Payee</label>
                <PayeeSelect value={form.payees_id} onChange={v => set('payees_id', v)}
                  payees={payees} onPayeeCreated={onPayeeCreated} />
              </div>
            </div>
          ) : (
            <>
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Payee</label>
                <PayeeSelect value={form.payees_id} onChange={v => set('payees_id', v)}
                  payees={payees} onPayeeCreated={onPayeeCreated} />
              </div>

              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Description</label>
                <Input value={form.description} onChange={e => set('description', e.target.value)} placeholder="Description / note" />
              </div>

              <div className="flex items-center gap-2">
                <input type="checkbox" id="use-splits" checked={useSplits} onChange={e => {
                  setUseSplits(e.target.checked)
                  // one category again: the labels of the parts become the whole transaction's
                  if (!e.target.checked && splits.some(s => s.labels_ids?.length)) {
                    onFormChange({ ...form, labels_ids: joinLabels(form.labels_ids, ...splits.map(s => s.labels_ids)) })
                    onSplitsChange(splits.map(s => ({ ...s, labels_ids: [] })))
                  }
                  if (!e.target.checked && splits.length === 0) onSplitsChange([{ categories_id: '', amount: '', memo: '' }])
                }} className="rounded" />
                <label htmlFor="use-splits" className="text-sm text-slate-600">Split categories</label>
              </div>

              {!useSplits ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-medium text-slate-500 block mb-1">Category</label>
                    <CategorySelect value={form.categories_id} onChange={v => set('categories_id', v)}
                      categories={sortedCategories} onCategoryCreated={onCategoryCreated} />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-slate-500 block mb-1">Memo</label>
                    <Input value={form.memo} onChange={e => set('memo', e.target.value)} placeholder="Memo" />
                  </div>
                </div>
              ) : (
                <div className="space-y-2 border border-slate-200 rounded-lg p-3">
                  <div className="text-xs font-medium text-slate-500 hidden sm:grid grid-cols-12 gap-2">
                    <span className="col-span-4">Category</span>
                    <span className="col-span-3">Amount</span>
                    <span className="col-span-3">Memo</span>
                  </div>
                  {splits.map((sp, i) => (
                    <div key={i} className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-center border-b border-slate-100 pb-2 sm:border-0 sm:pb-0">
                      <CategorySelect className="col-span-2 sm:col-span-4" value={sp.categories_id} onChange={v => setSplit(i, 'categories_id', v)}
                        categories={sortedCategories} onCategoryCreated={onCategoryCreated} />
                      <Input className="sm:col-span-3 text-xs py-1" type="number" step="0.01" value={sp.amount} onChange={e => setSplit(i, 'amount', e.target.value)} placeholder="0.00" />
                      <Input className="sm:col-span-3 text-xs py-1" value={sp.memo} onChange={e => setSplit(i, 'memo', e.target.value)} placeholder="Memo" />
                      <div className="col-span-2 sm:col-span-2 justify-self-end flex items-center">
                      <LabelPicker compact value={sp.labels_ids ?? []} onChange={v => setSplit(i, 'labels_ids', v)} />
                      <button onClick={() => removeSplit(i)} className="p-1 text-slate-400 hover:text-red-500" title="Remove this split"><X size={14} /></button>
                      </div>
                    </div>
                  ))}
                  <Button size="sm" variant="secondary" onClick={addSplit} className="mt-1"><Plus size={12} /> Add split</Button>
                  {(() => {
                    const splitsTotal = splits.reduce((sum, s) => sum + (parseFloat(s.amount) || 0), 0)
                    const txTotal = parseFloat(form.total_amount) || 0
                    const remaining = txTotal - splitsTotal
                    const pct = txTotal !== 0 ? Math.round((splitsTotal / txTotal) * 100) : 0
                    const isMatch = Math.round(remaining * 100) === 0
                    return (
                      <div className={`flex justify-between text-xs pt-1 border-t border-slate-100 mt-1 ${isMatch ? 'text-green-600' : 'text-red-500'}`}>
                        <span>{fmtEur(splitsTotal)} allocated ({pct}%)</span>
                        <span>{isMatch ? '✓ 100% covered' : `Unallocated: ${fmtEur(remaining)}`}</span>
                      </div>
                    )
                  })()}
                </div>
              )}
            </>
          )}

          {/* Description for transfers */}
          {form.is_transfer && (
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Description</label>
              <Input value={form.description} onChange={e => set('description', e.target.value)} placeholder="Description / note" />
            </div>
          )}

          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Labels</label>
            <LabelPicker value={form.labels_ids ?? []} onChange={v => set('labels_ids', v)} />
          </div>
          <Attachments owner="transaction" id={form.id} pending={form.files} onPending={v => set('files', v)} />

          {/* Status checkboxes */}
          <div className="flex items-center gap-5">
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={form.is_draft} onChange={e => set('is_draft', e.target.checked)} className="rounded" />
              Draft
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={form.cleared} onChange={e => set('cleared', e.target.checked)} className="rounded" />
              Cleared
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={form.reconciled} onChange={e => set('reconciled', e.target.checked)} className="rounded" />
              Reconciled
            </label>
          </div>

          {/* Recurring template: available on both new and existing transactions — on an
              existing one, saving creates a fresh template seeded from its current
              field values, it doesn't change the transaction itself into a recurring
              instance. Installment series: available on edit too, so an existing
              one-off transaction can be converted in place — it becomes installment
              1/N and the remaining installments are created fresh. */}
          <div className="space-y-2">
            <div className="border border-slate-200 rounded-lg">
              <button type="button"
                className="w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50 rounded-lg"
                onClick={() => { setRecurringEnabled(!recurringEnabled); if (!recurringEnabled) setInstallmentEnabled(false) }}>
                <input type="checkbox" checked={recurringEnabled} onChange={() => {}} className="rounded pointer-events-none" />
                Save as recurring template
              </button>
              {recurringEnabled && (
                <div className="px-3 pb-3 space-y-2 border-t border-slate-100">
                  {form.id && (
                    <p className="pt-2 text-xs text-slate-500">
                      Creates a new recurring template from this transaction's current values — this transaction itself is unaffected.
                    </p>
                  )}
                  <div className={form.id ? '' : 'pt-2'}>
                    <label className="text-xs font-medium text-slate-500 block mb-1">Template Name *</label>
                    <Input value={recurringName} onChange={e => setRecurringName(e.target.value)} placeholder="e.g. Monthly Rent" />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Frequency</label>
                      <select className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm" value={recurringFreq} onChange={e => setRecurringFreq(e.target.value)}>
                        {PERIODICITIES.map(p => <option key={p}>{p}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Next Due Date</label>
                      <Input type="date" value={recurringNextDue} onChange={e => setRecurringNextDue(e.target.value)} />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="border border-slate-200 rounded-lg">
              <button type="button"
                className="w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50 rounded-lg"
                onClick={() => { setInstallmentEnabled(!installmentEnabled); if (!installmentEnabled) setRecurringEnabled(false) }}>
                <input type="checkbox" checked={installmentEnabled} onChange={() => {}} className="rounded pointer-events-none" />
                {form.id ? 'Convert to installment series' : 'Create installment series'}
              </button>
              {installmentEnabled && (
                <div className="px-3 pb-3 space-y-2 border-t border-slate-100">
                  <p className="pt-2 text-xs text-slate-500">
                    {form.id
                      ? 'This transaction becomes installment 1 and the remaining installments are created as new transactions.'
                      : 'Creates all transactions immediately.'} Description will be suffixed with (1/{installmentCount || 'N'}), (2/{installmentCount || 'N'}), …
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Number of installments *</label>
                      <Input type="number" min="2" step="1" value={installmentCount} onChange={e => setInstallmentCount(e.target.value)} placeholder="e.g. 6" />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Frequency</label>
                      <select className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm" value={installmentFreq} onChange={e => setInstallmentFreq(e.target.value)}>
                        {PERIODICITIES.map(p => <option key={p}>{p}</option>)}
                      </select>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </div>

        <div className="flex items-center justify-between px-5 py-3 border-t border-slate-200">
          <div className="flex gap-2">
            {form.id && onDelete && <Button variant="destructive" size="sm" onClick={onDelete} disabled={saving}>Delete</Button>}
            {form.id && onDuplicate && <Button variant="secondary" size="sm" onClick={onDuplicate} disabled={saving}><Copy size={13} /> Duplicate</Button>}
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button onClick={onSave} disabled={saving}>
              <Save size={14} /> {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
