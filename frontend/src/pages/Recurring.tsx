import { useState, useEffect, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { usePersist } from '@/lib/hooks'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  getRecurringTemplates, getTemplateSplits, createRecurringTemplate,
  updateRecurringTemplate, deleteRecurringTemplate, runRecurringTemplate,
  getRecurringDrafts, generateRecurringDrafts, updateRecurringDraft,
  confirmRecurringDraft, deleteRecurringDraft,
  getAccounts, getPayees, getCategories, getSplits, getPayeeTopCategories,
  getRecentTransactionsForTemplate, createTemplateFromTransaction,
  getCardPaymentPreview, getInterestPreview, getInterestDefaults, getMissingEntries,
} from '@/lib/api'
import { LinkedEntries, TwinHint } from '@/components/RecurringLinked'
import { MissingTab } from '@/components/MissingEntries'
import { OwedTab } from '@/components/OwedToMe'
import { useRole } from '@/lib/auth'
import type { RecurringTwin } from '@/lib/api'
import { PageHeader, Card, CardBody, Button, Badge, Input, Spinner, ColHeader, AccountOptions, AmountCalculator } from '@/components/ui'
import { useSortTable, useEscapeKey } from '@/lib/uiHooks'
import { fmtEur, fmtDate, fmtNum, toLocalISODate, todayLocal } from '@/lib/utils'
import { instalmentCents, fitSplits } from '@/lib/txSplits'
import { Play, Plus, Pencil, Trash2, X, Save, RefreshCw, Check, List, Calendar, Copy, Search } from 'lucide-react'
import { PayeeSelect, CategorySelect } from '@/components/TxModal'
import { LabelPicker } from '@/components/LabelPicker'
import { useLabels } from '@/lib/labels'
import { errMsg } from '@/lib/errMsg'
import Subscriptions from '@/components/Subscriptions'

type Row = Record<string, unknown>

// 'Daily' was missing here even though the backend (both the scheduled draft
// generator and the manual confirm-draft endpoint) has always supported it —
// a Daily template could be created but never edited back to Daily afterward.
const PERIODICITIES = ['Daily', 'Weekly', 'Bi-Weekly', 'Monthly', 'Bi-Monthly', 'Quarterly', 'Semi-Annual', 'Annual', 'Once']
// 'Once' only makes sense for Periodicity (when the template itself fires); as spacing
// between installments within a series it's nonsensical, and periodicity_advance_fn has no
// 'Once' key — matches TxModal.tsx's own installment-series Frequency field.
const INTEREST_PERIODS = ['Monthly', 'Bi-Monthly', 'Quarterly', 'Semi-Annual', 'Annual']
const canBeInterest = (accounts: Row[], f: TplForm) => !f.accounts_id_target
  && ['Savings', 'Checking'].includes(String(accounts.find(a => String(a.id) === f.accounts_id)?.type ?? ''))
const INSTALLMENT_FREQUENCIES = PERIODICITIES.filter(p => p !== 'Once')

// ── Template form ─────────────────────────────────────────────────────────────
interface TplForm {
  name: string
  accounts_id: string
  payees_id: string
  description: string
  total_amount: string
  periodicity: string
  next_due_date: string
  end_date: string
  auto_confirm: boolean
  active: boolean
  accounts_id_target: string
  is_card_payment: boolean
  is_interest: boolean
  interest_tax_pct: string
  interest_day_count: string
  total_occurrences: string
  installment_frequency: string
  labels_ids: number[]
}

interface SplitRow { categories_id: string; amount: string; memo: string; labels_ids?: number[] }

const emptyForm = (): TplForm => ({
  name: '',
  accounts_id: '',
  payees_id: '',
  description: '',
  total_amount: '',
  periodicity: 'Monthly',
  next_due_date: '',
  end_date: '',
  auto_confirm: false,
  active: true,
  accounts_id_target: '',
  is_card_payment: false,
  is_interest: false,
  interest_tax_pct: '',
  interest_day_count: '365',
  total_occurrences: '',
  installment_frequency: 'Monthly',
  labels_ids: [],
})

// ── Modal ─────────────────────────────────────────────────────────────────────
interface ModalProps {
  form: TplForm
  onChange: (f: TplForm) => void
  splits: SplitRow[]
  onSplitsChange: (s: SplitRow[]) => void
  accounts: Row[]
  payees: Row[]
  categories: Row[]
  onSave: () => void
  onClose: () => void
  saving: boolean
  error: string | null
  isEdit: boolean
  copyOf: string | null
  onPayeeCreated: (p: { id: number; name: string }) => void
  onCategoryCreated: (c: { id: number; full_path: string; type: string }) => void
}

function TemplateModal({ form, onChange, splits, onSplitsChange, accounts, payees, categories, onSave, onClose, saving, error, isEdit, copyOf, onPayeeCreated, onCategoryCreated }: ModalProps) {
  useEscapeKey(onClose)
  const set = (k: keyof TplForm, v: unknown) => onChange({ ...form, [k]: v as string & boolean })

  // Inactive accounts are hidden by default so they don't clutter the picker for new
  // templates; the checkbox reveals them. Whichever account(s) the template already
  // points at stay visible either way, so editing an existing template never blanks
  // out its current selection.
  const [showInactiveAccounts, setShowInactiveAccounts] = useState(false)
  const visibleAccounts = useMemo(() => {
    if (showInactiveAccounts) return accounts
    return accounts.filter(a =>
      a.is_active !== false || String(a.id) === form.accounts_id || String(a.id) === form.accounts_id_target)
  }, [accounts, showInactiveAccounts, form.accounts_id, form.accounts_id_target])

  const addSplit = () => onSplitsChange([...splits, { categories_id: '', amount: '', memo: '' }])
  const removeSplit = (i: number) => onSplitsChange(splits.filter((_, j) => j !== i))
  const setSplit = (i: number, k: keyof SplitRow, v: string | number[]) =>
    onSplitsChange(splits.map((s, j) => j === i ? { ...s, [k]: v } : s))

  // Same payee -> "categories you've actually used with this payee before" sorting
  // as the Cash Register / Investments Cash modal, so the dropdown surfaces the
  // likely category first instead of a flat alphabetical list every time.
  const payeeId = form.payees_id ? Number(form.payees_id) : null
  const { data: topCats = [] } = useQuery({
    queryKey: ['payee-top-categories', payeeId],
    queryFn: () => getPayeeTopCategories(payeeId!),
    enabled: !!payeeId,
    staleTime: 60_000,
  })
  const sortedCategories = useMemo(() => {
    if (!payeeId || !(topCats as Row[]).length) return categories
    const topIds = new Set((topCats as Row[]).map(c => String(c.id)))
    const top = (topCats as Row[]).map(tc => categories.find(c => String(c.id) === String(tc.id))).filter(Boolean) as Row[]
    const rest = categories.filter(c => !topIds.has(String(c.id)))
    return top.length ? [
      { id: '__sep__', full_path: '── Recent for this payee ──', _disabled: true },
      ...top,
      { id: '__sep2__', full_path: '── All categories ──', _disabled: true },
      ...rest,
    ] : categories
  }, [categories, topCats, payeeId])

  // A transfer into a credit card can be a "card payment": its amount isn't typed in but worked out
  // from the card's balance at its latest statement date (database/card_statements.py).
  const targetIsCard = String((accounts.find(a => String(a.id) === form.accounts_id_target) as Row | undefined)?.type ?? '') === 'Credit Card'
  const isCardPay = form.is_card_payment && targetIsCard
  const { data: cardPreview } = useQuery({
    queryKey: ['card-payment-preview', form.accounts_id_target, form.next_due_date],
    queryFn: () => getCardPaymentPreview(Number(form.accounts_id_target), form.next_due_date || new Date().toISOString().slice(0, 10)),
    enabled: isCardPay && !!form.accounts_id_target,
  })

  // The interest a bank pays on the account: worked out, with its tax, from the account's rates and daily balances
  // (database/interest_payments.py). Its two splits are the interest and the tax.
  const interestOffered = canBeInterest(accounts, form)
  const isInterest = form.is_interest && interestOffered
  const taxPct = parseFloat(form.interest_tax_pct) || 0
  const { data: interest } = useQuery({
    queryKey: ['interest-preview', form.accounts_id, form.next_due_date, form.periodicity, taxPct, form.interest_day_count],
    queryFn: () => getInterestPreview({ account_id: Number(form.accounts_id), due_date: form.next_due_date, periodicity: form.periodicity, tax_pct: taxPct, day_count: Number(form.interest_day_count) }),
    enabled: isInterest && /^[12]\d{3}-/.test(form.next_due_date) && taxPct >= 0 && taxPct < 100,
  })
  const [interestError, setInterestError] = useState<string | null>(null)
  const splitAt = (i: number, categories_id: string): SplitRow => ({ ...(splits[i] ?? { amount: '', memo: '' }), categories_id })
  const turnInterest = async (on: boolean) => {
    setInterestError(null)
    if (!on) { onChange({ ...form, is_interest: false }); return }
    try {
      const d = await getInterestDefaults(Number(form.accounts_id))
      // what is already filled in stays, as does a date still to come
      onChange({ ...form, is_interest: true, total_occurrences: '', name: form.name || d.name, description: form.description || d.description,
        payees_id: form.payees_id || (d.payees_id != null ? String(d.payees_id) : ''), periodicity: d.periodicity,
        next_due_date: form.next_due_date || d.next_due_date, interest_tax_pct: String(d.tax_pct), interest_day_count: String(d.day_count) })
      const cat = (i: number, id: number | null) => splitAt(i, splits[i]?.categories_id || (id != null ? String(id) : ''))
      onSplitsChange([cat(0, d.interest_category_id), cat(1, d.tax_category_id)])
    } catch (e) { setInterestError(errMsg(e, 'Could not read the account’s interest.')) }
  }
  const interestSplit = (i: number, v: string) =>
    onSplitsChange([0, 1].map(j => splitAt(j, j === i ? v : splits[j]?.categories_id ?? '')))

  const splitsTotal = splits.reduce((sum, s) => sum + (parseFloat(s.amount) || 0), 0)
  const tplTotal = parseFloat(form.total_amount) || 0
  const remaining = tplTotal - splitsTotal
  const splitsMatch = Math.round(remaining * 100) === 0

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-xl max-h-[90dvh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold">{isEdit ? 'Edit Template' : copyOf ? 'Duplicate Template' : 'New Template'}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>

        <div className="px-5 py-4 space-y-3">
          {copyOf && !isEdit && (
            <p className="rounded-md bg-blue-50 text-blue-800 text-xs px-3 py-2">
              A copy of <b>{copyOf}</b>. Change what is different and press Save: until then nothing is created, and the original stays as it is.
            </p>
          )}
          {/* Name */}
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Name *</label>
            <Input value={form.name} onChange={e => set('name', e.target.value)} placeholder="Template name" />
          </div>

          {/* Account + Payee */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-slate-500">Account *</label>
                <label className="flex items-center gap-1 text-xs text-slate-500">
                  <input type="checkbox" checked={showInactiveAccounts} onChange={e => setShowInactiveAccounts(e.target.checked)} className="rounded" />
                  Show inactive
                </label>
              </div>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.accounts_id} onChange={e => set('accounts_id', e.target.value)}>
                <option value="">— select —</option>
                <AccountOptions accounts={visibleAccounts as Record<string, unknown>[]} />
              </select>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Payee</label>
              <PayeeSelect value={form.payees_id} onChange={v => set('payees_id', v)}
                payees={payees as Record<string, unknown>[]} onPayeeCreated={onPayeeCreated} />
            </div>
          </div>

          {/* Amount + Periodicity */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Amount</label>
              <div className="flex gap-1.5">
                <Input className="flex-1 min-w-0" type="number" step="0.01" disabled={isCardPay || isInterest}
                  value={isInterest ? (interest?.net != null ? String(interest.net) : '') : isCardPay && cardPreview && !cardPreview.error && cardPreview.amount != null ? String(cardPreview.amount) : form.total_amount}
                  onChange={e => set('total_amount', e.target.value)} placeholder="0.00" />
                {!isCardPay && !isInterest && <AmountCalculator value={form.total_amount} onApply={v => set('total_amount', v)} />}
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Periodicity</label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.periodicity} onChange={e => set('periodicity', e.target.value)}>
                {(isInterest ? INTEREST_PERIODS : PERIODICITIES).map(p => <option key={p}>{p}</option>)}
              </select>
            </div>
          </div>

          {/* Dates */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Next Due Date</label>
              <Input type="date" value={form.next_due_date} onChange={e => set('next_due_date', e.target.value)} />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">End Date (optional)</label>
              <Input type="date" value={form.end_date} onChange={e => set('end_date', e.target.value)} />
            </div>
          </div>

          {/* Description */}
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Description</label>
            <Input value={form.description} onChange={e => set('description', e.target.value)} placeholder="Description / memo" />
          </div>

          {/* Transfer account */}
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Transfer to Account (optional)</label>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.accounts_id_target} onChange={e => set('accounts_id_target', e.target.value)}>
              <option value="">— none —</option>
              <AccountOptions accounts={visibleAccounts as Record<string, unknown>[]} />
            </select>
          </div>

          {targetIsCard && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input type="checkbox" className="rounded" checked={form.is_card_payment}
                  onChange={e => set('is_card_payment', e.target.checked)} />
                Credit card payment — calculate the amount automatically
              </label>
              {isCardPay && (
                <p className="text-xs text-slate-500 mt-1.5">
                  {!cardPreview ? 'Working out the amount…'
                    : cardPreview.error ? <span className="text-red-600">{cardPreview.error}</span>
                    : <>Pays the statement issued on <strong>{cardPreview.statement_date}</strong>{cardPreview.issued ? '' : ' (not issued yet — the figure so far)'}:
                        the card's balance at that date of {fmtEur(-(cardPreview.balance_at_statement ?? 0))}
                        {(cardPreview.credits_since ?? 0) > 0 ? <>, less {fmtEur(cardPreview.credits_since ?? 0)} paid since</> : null}
                        {' '}= <strong>{fmtEur(cardPreview.owed ?? 0)}</strong>. Recalculated every day, and again when the draft is created.</>}
                </p>
              )}
            </div>
          )}

          {interestOffered && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input type="checkbox" className="rounded" checked={form.is_interest} onChange={e => turnInterest(e.target.checked)} />
                Interest from the bank — calculate the amount and the tax automatically
              </label>
              {interestError && <p className="text-xs text-red-600 mt-1.5">{interestError}</p>}
              {isInterest && (
                <div className="mt-2 space-y-2">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Tax the bank withholds (%)</label>
                      <Input type="number" min="0" max="99" step="0.1" value={form.interest_tax_pct} onChange={e => set('interest_tax_pct', e.target.value)} placeholder="0" />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Days in a year</label>
                      <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.interest_day_count} onChange={e => set('interest_day_count', e.target.value)}>
                        <option value="360">360</option><option value="365">365</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Category of the interest</label>
                      <CategorySelect value={splits[0]?.categories_id ?? ''} onChange={v => interestSplit(0, v)} categories={sortedCategories} onCategoryCreated={onCategoryCreated} />
                    </div>
                    {taxPct > 0 && <div>
                      <label className="text-xs font-medium text-slate-500 block mb-1">Category of the tax</label>
                      <CategorySelect value={splits[1]?.categories_id ?? ''} onChange={v => interestSplit(1, v)} categories={sortedCategories} onCategoryCreated={onCategoryCreated} />
                    </div>}
                  </div>
                  <p className="text-xs text-slate-500">
                    {!form.next_due_date ? 'Enter the date of the next payment above.' : !interest ? 'Working out the amount…'
                      : interest.error ? <span className="text-red-600">{interest.error}</span>
                      : <>From {fmtDate(interest.from ?? '')} to {fmtDate(interest.to ?? '')}: interest {fmtNum(interest.gross ?? 0, 2)}{(interest.tax ?? 0) > 0 && <>, less tax {fmtNum(interest.tax ?? 0, 2)}</>}
                          {' '}= <strong>{fmtNum(interest.net ?? 0, 2)}</strong>{interest.so_far ? ', if the balance stays as it is today' : ''}. Recalculated every day, and again when the draft is created.
                          {interest.rates_from && <> Rates are entered from {fmtDate(interest.rates_from)}; the days before use the same rates.</>}</>}
                  </p>
                  {interest?.last && (
                    <p className={`text-xs ${Math.abs(interest.last.paid - interest.last.calculated) < 0.055 ? 'text-green-700' : 'text-amber-700'}`}>
                      Check: for {fmtDate(interest.last.date)} this gives {fmtNum(interest.last.calculated, 2)}; the bank paid {fmtNum(interest.last.paid, 2)}.
                      {Math.abs(interest.last.paid - interest.last.calculated) >= 0.055 && (interest.last.rates_from ? ` The rates before ${fmtDate(interest.last.rates_from)} are not entered, so it can differ.` : ' Check the rates, the tax and the days in a year.')}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Flags */}
          <div className="flex items-center gap-6">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.active} onChange={e => set('active', e.target.checked)} className="rounded" />
              Active
            </label>
            <label className={`flex items-center gap-2 text-sm ${form.total_occurrences ? 'opacity-40 cursor-not-allowed' : ''}`}>
              <input type="checkbox" checked={form.auto_confirm} disabled={!!form.total_occurrences}
                onChange={e => set('auto_confirm', e.target.checked)} className="rounded" />
              Auto-confirm drafts
            </label>
          </div>

          {/* Installment series — mutually exclusive with Auto-confirm: each cycle's draft is
              expanded into a series by confirming it, so an auto-confirmed one (never
              manually confirmed) would never generate the rest. Independent of Periodicity:
              Periodicity/Next Due Date/End Date still govern only when the template itself
              fires its next draft; Installment Frequency only spaces the installments
              generated within one series. */}
          {!isInterest && <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Number of installments (optional)</label>
              <Input type="number" min="2" step="1" value={form.total_occurrences}
                disabled={form.auto_confirm}
                onChange={e => onChange({ ...form, total_occurrences: e.target.value, auto_confirm: e.target.value ? false : form.auto_confirm })}
                placeholder="Leave blank for a plain recurring template" />
            </div>
            <div className={!form.total_occurrences ? 'opacity-40' : ''}>
              <label className="text-xs font-medium text-slate-500 block mb-1">Installment Frequency</label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.installment_frequency}
                disabled={!form.total_occurrences}
                onChange={e => set('installment_frequency', e.target.value)}>
                {INSTALLMENT_FREQUENCIES.map(p => <option key={p}>{p}</option>)}
              </select>
            </div>
            <p className="text-xs text-slate-400 col-span-2">
              {form.total_occurrences
                ? `Each due draft from this template is generated and reviewed normally. Confirming it generates the remaining ${Math.max(0, (parseInt(form.total_occurrences) || 0) - 1)} as new drafts, spaced by ${form.installment_frequency}. The template itself keeps recurring on its own Periodicity/Next Due Date — the next time it comes due, it starts a fresh series.`
                : form.auto_confirm
                  ? "Can't set an installment count while Auto-confirm is on — turn it off first."
                  : 'Set this to turn each generated draft into a fixed-length installment series instead of a single transaction.'}
            </p>
          </div>}

          {/* Splits */}
          {!isInterest && <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-medium text-slate-500">Category Splits</span>
              <Button size="sm" variant="secondary" onClick={addSplit}><Plus size={12} /> Add</Button>
            </div>
            {splits.length > 0 && (
              <div className="space-y-2 border border-slate-200 rounded-lg p-3">
                <div className="text-xs font-medium text-slate-400 hidden sm:grid grid-cols-12 gap-2">
                  <span className="col-span-5">Category</span>
                  <span className="col-span-3">Amount</span>
                  <span className="col-span-2">Memo</span>
                </div>
                {splits.map((sp, i) => (
                  <div key={i} className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-center border-b border-slate-100 pb-2 sm:border-0 sm:pb-0">
                    <CategorySelect className="col-span-2 sm:col-span-5" value={sp.categories_id} onChange={v => setSplit(i, 'categories_id', v)}
                      categories={sortedCategories} onCategoryCreated={onCategoryCreated} />
                    <Input className="sm:col-span-3 text-xs py-1" type="number" step="0.01" value={sp.amount} onChange={e => setSplit(i, 'amount', e.target.value)} placeholder="0.00" />
                    <Input className="sm:col-span-2 text-xs py-1" value={sp.memo} onChange={e => setSplit(i, 'memo', e.target.value)} placeholder="Memo" />
                    <div className="col-span-2 sm:col-span-2 justify-self-end flex items-center">
                      <LabelPicker compact value={sp.labels_ids ?? []} onChange={v => setSplit(i, 'labels_ids', v)} />
                      <button onClick={() => removeSplit(i)} className="p-1 text-slate-400 hover:text-red-500" title="Remove this split"><X size={14} /></button>
                    </div>
                  </div>
                ))}
                {tplTotal !== 0 && (
                  <div className={`flex justify-between text-xs pt-1 border-t border-slate-100 mt-1 ${splitsMatch ? 'text-green-600' : 'text-red-500'}`}>
                    <span>{fmtEur(splitsTotal)} allocated ({Math.round((splitsTotal / tplTotal) * 100)}%)</span>
                    <span>{splitsMatch ? '✓ 100% covered' : `Unallocated: ${fmtEur(remaining)}`}</span>
                  </div>
                )}
              </div>
            )}
          </div>}

          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Labels <span className="font-normal text-slate-400">— go on every transaction made from this template</span></label>
            <LabelPicker value={form.labels_ids} onChange={v => onChange({ ...form, labels_ids: v })} />
          </div>

          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 px-5 py-3 border-t border-slate-200">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={onSave} disabled={saving}><Save size={14} /> {saving ? 'Saving…' : 'Save'}</Button>
        </div>
      </div>
    </div>
  )
}

/** Date of the last of n installments, stepped one by one from the first as the server does (31 Jan → 28 Feb → 28 Mar). */
function lastInstallmentDate(first: string, freq: string, n: number): string {
  let [y, m, d] = first.split('-').map(Number)
  if (!y || !m || !d) return first
  const days = { Daily: 1, Weekly: 7, 'Bi-Weekly': 14 }[freq]
  if (days) return toLocalISODate(new Date(y, m - 1, d + days * (n - 1)))
  const months = { 'Bi-Monthly': 2, Quarterly: 3, 'Semi-Annual': 6, Annual: 12 }[freq] ?? 1
  for (let i = 1; i < n; i++) {
    const next = new Date(y, m - 1 + months, 1)
    y = next.getFullYear(); m = next.getMonth() + 1
    d = Math.min(d, new Date(y, m, 0).getDate())
  }
  return toLocalISODate(new Date(y, m - 1, d))
}

// ── Draft review modal ────────────────────────────────────────────────────────
interface DraftSplit { categories_id: string; amount: string; memo: string; labels_ids?: number[] }
interface DraftForm {
  date: string; description: string; amount: string
  accounts_id: string; payees_id: string; accounts_id_target: string
}

export function DraftReviewModal({ draft, accounts, payees, categories, onClose, onSaved, onConfirmed, onDeleted }: {
  draft: Row
  accounts: Row[]; payees: Row[]; categories: Row[]
  onClose: () => void
  onSaved: () => void
  onConfirmed: () => void
  onDeleted: () => void
}) {
  useEscapeKey(onClose)
  const [form, setForm] = useState<DraftForm>({
    date: String(draft.date ?? '').slice(0, 10),
    description: String(draft.description ?? ''),
    amount: draft.amount != null ? String(draft.amount) : '',
    accounts_id: draft.accounts_id != null ? String(draft.accounts_id) : '',
    payees_id: draft.payees_id != null ? String(draft.payees_id) : '',
    accounts_id_target: draft.accounts_id_target != null ? String(draft.accounts_id_target) : '',
  })
  // Single transaction or installments: this draft only, the template keeps its own setting. Not for a transfer, nor
  // for a draft that already belongs to a series.
  const startCount = draft.installments != null ? Number(draft.installments) : 0
  const [instOn, setInstOn] = useState(startCount > 0)
  const [instCount, setInstCount] = useState(startCount > 0 ? String(startCount) : '')
  const [instFreq, setInstFreq] = useState(String(draft.installment_frequency ?? 'Monthly'))
  const [amountIsTotal, setAmountIsTotal] = useState(false)
  const canSwitch = !draft.in_series && !form.accounts_id_target
  const count = /^\d+$/.test(instCount.trim()) ? parseInt(instCount) : 0
  const seriesCount = canSwitch ? (instOn && count >= 2 ? count : 0) : startCount
  const [splits, setSplits] = useState<DraftSplit[]>([])
  const [labelIds, setLabelIds] = useState<number[]>((draft.labels_ids as number[] | null) ?? [])
  const [splitsLoaded, setSplitsLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const set = (k: keyof DraftForm, v: string) => setForm(f => ({ ...f, [k]: v }))

  const payeeId = form.payees_id ? Number(form.payees_id) : null
  const { data: topCats = [] } = useQuery({
    queryKey: ['payee-top-categories', payeeId],
    queryFn: () => getPayeeTopCategories(payeeId!),
    enabled: !!payeeId,
    staleTime: 60_000,
  })
  const sortedCategories = useMemo(() => {
    if (!payeeId || !(topCats as Row[]).length) return categories
    const topIds = new Set((topCats as Row[]).map(c => String(c.id)))
    const top = (topCats as Row[]).map(tc => categories.find(c => String(c.id) === String(tc.id))).filter(Boolean) as Row[]
    const rest = categories.filter(c => !topIds.has(String(c.id)))
    return top.length ? [
      { id: '__sep__', full_path: '── Recent for this payee ──', _disabled: true },
      ...top,
      { id: '__sep2__', full_path: '── All categories ──', _disabled: true },
      ...rest,
    ] : categories
  }, [categories, topCats, payeeId])

  useEffect(() => {
    getSplits(Number(draft.id)).then((rows: Row[]) => {
      setSplits(rows.map(r => ({
        categories_id: r.categories_id != null ? String(r.categories_id) : '',
        amount: r.amount != null ? String(r.amount) : '',
        memo: String(r.memo ?? ''),
        labels_ids: (r.labels_ids as number[] | null) ?? [],
      })))
      setSplitsLoaded(true)
    })
  }, [draft.id])

  const splitsTotal = splits.reduce((sum, s) => sum + (parseFloat(s.amount) || 0), 0)
  const draftTotal = parseFloat(form.amount) || 0
  const remaining = draftTotal - splitsTotal
  const splitsMatch = Math.round(remaining * 100) === 0

  const addSplit = () => setSplits(s => [...s, { categories_id: '', amount: '', memo: '' }])
  const removeSplit = (i: number) => setSplits(s => s.filter((_, j) => j !== i))
  const setSplit = (i: number, k: keyof DraftSplit, v: string | number[]) =>
    setSplits(s => s.map((sp, j) => j === i ? { ...sp, [k]: v } : sp))

  /** The draft as saved: with "the total, to be split", the amount and its splits become those of one installment. */
  const savedAmounts = () => {
    const rows = splits.filter(s => s.amount).map(s => ({
      categories_id: s.categories_id ? Number(s.categories_id) : null,
      amount: parseFloat(s.amount),
      memo: s.memo || null,
      labels_ids: s.labels_ids ?? [],
    }))
    const amount = form.amount ? parseFloat(form.amount) : null
    if (!amount || !seriesCount || !canSwitch || !amountIsTotal) return { amount, splits: rows }
    // not rounded to cents, so that the installments add up to exactly this total once confirmed
    const each = Number((amount / seriesCount).toFixed(10))
    return { amount: each, splits: fitSplits(rows.map(s => ({ ...s, amount: Math.round(s.amount / seriesCount * 100) / 100 })), each) }
  }

  /** null = as the template, so a later change of the template still applies. */
  const installmentChoice = () => {
    if (draft.in_series) return {}
    const tplCount = draft.template_total_occurrences != null ? Number(draft.template_total_occurrences) : 1
    const n = seriesCount || 1
    const asTemplate = !canSwitch || (n === tplCount && (n === 1 || instFreq === draft.template_installment_frequency))
    return { installments: asTemplate ? null : n, installment_frequency: !asTemplate && n > 1 ? instFreq : null }
  }

  const buildPayload = () => ({
    date: form.date || null,
    description: form.description || null,
    accounts_id: form.accounts_id ? Number(form.accounts_id) : null,
    payees_id: form.payees_id ? Number(form.payees_id) : null,
    accounts_id_target: form.accounts_id_target ? Number(form.accounts_id_target) : null,
    labels_ids: labelIds,
    ...savedAmounts(),
    ...installmentChoice(),
  })

  const validateSplits = () => {
    if (canSwitch && instOn && (count < 2 || count > 600)) throw new Error('Number of installments must be a whole number from 2 to 600')
    const validSplits = splits.filter(s => s.amount)
    if (!form.accounts_id_target && validSplits.length > 0 && draftTotal !== 0) {
      const total = validSplits.reduce((sum, s) => sum + parseFloat(s.amount), 0)
      if (Math.round(total * 100) !== Math.round(draftTotal * 100)) {
        throw new Error(`Split amounts (${fmtEur(total)}) must equal total amount (${fmtEur(draftTotal)})`)
      }
    }
  }

  const handleSave = async () => {
    setSaving(true); setError(null)
    try {
      validateSplits()
      await updateRecurringDraft(Number(draft.id), buildPayload())
      onSaved()
    } catch (e) { setError(e instanceof Error ? e.message : 'Save failed') }
    finally { setSaving(false) }
  }

  const handleSaveConfirm = async () => {
    setSaving(true); setError(null)
    try {
      validateSplits()
      await updateRecurringDraft(Number(draft.id), buildPayload())
      await confirmRecurringDraft(Number(draft.id))
      onConfirmed()
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed') }
    finally { setSaving(false) }
  }

  const handleDiscard = async () => {
    setSaving(true)
    try {
      await deleteRecurringDraft(Number(draft.id))
      onDeleted()
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed') }
    finally { setSaving(false) }
  }

  const amtNum = parseFloat(form.amount)

  // What confirming makes, in whole cents like the server
  const plan = seriesCount && amtNum ? instalmentCents(amountIsTotal ? amtNum / seriesCount : amtNum, seriesCount) : []
  const planTotal = plan.reduce((sum, a) => sum + a, 0)
  // A series switched off: the amount is still one installment's, so offer that of the whole
  const wholeAmount = canSwitch && !instOn && startCount > 0 && draft.amount != null && Math.round(amtNum * 100) === Math.round(Number(draft.amount) * 100)
    ? instalmentCents(Number(draft.amount), startCount).reduce((sum, a) => sum + a, 0) : 0
  const useWholeAmount = () => {
    const total = Math.round(wholeAmount * 100) / 100
    set('amount', String(total))
    const rows = splits.map(s => ({ ...s, amount: Math.round((parseFloat(s.amount) || 0) * startCount * 100) / 100 }))
    setSplits(fitSplits(rows, total).map(s => ({ ...s, amount: String(s.amount) })))
  }

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[92dvh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-200 bg-slate-50 rounded-t-xl">
          <div className="flex items-center gap-2 flex-wrap text-sm font-medium text-slate-700 min-w-0">
            <Calendar size={14} className="text-slate-400 shrink-0" />
            <span>{form.date}</span>
            {form.accounts_id && <span className="text-slate-400">|</span>}
            <span className="truncate">{accounts.find(a => String(a.id) === form.accounts_id)?.name as string ?? ''}</span>
            {form.accounts_id_target
              ? <><span className="text-slate-400">|</span><span className="text-blue-600">⇒ {accounts.find(a => String(a.id) === form.accounts_id_target)?.name as string ?? ''}</span></>
              : form.payees_id && <><span className="text-slate-400">|</span><span>{payees.find(p => String(p.id) === form.payees_id)?.name as string ?? ''}</span></>
            }
            {form.amount && <><span className="text-slate-400">|</span>
              <span className={`font-semibold ${amtNum < 0 ? 'text-red-600' : 'text-green-600'}`}>{fmtEur(amtNum)}</span></>}
            {Boolean(draft.template_name) && <span className="text-slate-400 italic text-xs font-normal">(from: {String(draft.template_name)}{draft.template_periodicity ? ` · ${draft.template_periodicity}` : ''})</span>}
            {seriesCount > 0 && <Badge label={`Installment ${String(draft.occurrence_number)}/${seriesCount}`} variant="purple" />}
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 ml-3 shrink-0"><X size={18} /></button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {/* Date + Amount */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Date</label>
              <Input type="date" value={form.date} onChange={e => set('date', e.target.value)} />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Amount</label>
              <div className="flex gap-1.5">
                <Input className="flex-1 min-w-0" type="number" step="0.01" value={form.amount} onChange={e => set('amount', e.target.value)} />
                <AmountCalculator value={form.amount} onApply={v => set('amount', v)} />
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Description</label>
              <Input value={form.description} onChange={e => set('description', e.target.value)} placeholder="Description / memo" />
            </div>
          </div>

          {/* Account + Payee / Transfer To */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Account</label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.accounts_id} onChange={e => set('accounts_id', e.target.value)}>
                <option value="">— select —</option>
                <AccountOptions accounts={accounts as Record<string, unknown>[]} />
              </select>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">
                Transfer To Account
                {!form.accounts_id_target && <span className="text-slate-400 font-normal"> — or use Payee below</span>}
              </label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.accounts_id_target} onChange={e => { set('accounts_id_target', e.target.value); if (e.target.value) set('payees_id', '') }}>
                <option value="">— none (not a transfer) —</option>
                <AccountOptions accounts={accounts as Record<string, unknown>[]} />
              </select>
            </div>
          </div>
          {!form.accounts_id_target && (
            <div className="grid grid-cols-2 gap-4">
              <div />
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Payee</label>
                <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.payees_id} onChange={e => set('payees_id', e.target.value)}>
                  <option value="">— none —</option>
                  {payees.map(p => <option key={String(p.id)} value={String(p.id)}>{String(p.name)}</option>)}
                </select>
              </div>
            </div>
          )}

          {/* Single transaction ⇄ installments */}
          {canSwitch && (
            <div className="border border-slate-200 rounded-lg px-3 py-2 space-y-2">
              <label className="flex items-center gap-2 text-sm text-slate-600 cursor-pointer">
                <input type="checkbox" className="rounded" checked={instOn} onChange={e => { setInstOn(e.target.checked); if (!e.target.checked) setAmountIsTotal(false) }} />
                Pay in installments
                {Boolean(draft.template_name) && <span className="text-xs text-slate-400">— this draft only, the template stays as it is</span>}
              </label>
              {instOn && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <label className="text-xs font-medium text-slate-500">Number of installments
                      <Input className="mt-1" type="number" min="2" max="600" step="1" value={instCount} onChange={e => setInstCount(e.target.value)} placeholder="e.g. 6" />
                    </label>
                    <label className="text-xs font-medium text-slate-500">Frequency
                      <select className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-normal text-slate-700" value={instFreq} onChange={e => setInstFreq(e.target.value)}>
                        {INSTALLMENT_FREQUENCIES.map(p => <option key={p}>{p}</option>)}
                      </select>
                    </label>
                    <label className="text-xs font-medium text-slate-500">The amount above is
                      <select className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-normal text-slate-700" value={amountIsTotal ? 'total' : 'each'} onChange={e => setAmountIsTotal(e.target.value === 'total')}>
                        <option value="each">each installment</option>
                        <option value="total">the total, to split</option>
                      </select>
                    </label>
                  </div>
                  {plan.length > 0 && (
                    <p className="text-xs text-slate-500">
                      Confirming adds {seriesCount} × {fmtEur(plan[0])}{plan[plan.length - 1] !== plan[0] && <> (the last {fmtEur(plan[plan.length - 1])})</>} = <b>{fmtEur(planTotal)}</b>
                      {form.date && <>, from {fmtDate(form.date)} to {fmtDate(lastInstallmentDate(form.date, instFreq, seriesCount))}</>}.
                    </p>
                  )}
                </>
              )}
              {!instOn && startCount > 0 && (
                <p className="text-xs text-slate-500">
                  Confirming adds one transaction{amtNum ? <> of <b>{fmtEur(amtNum)}</b></> : null}.
                  {wholeAmount !== 0 && <> <button type="button" className="text-blue-600 hover:underline" onClick={useWholeAmount}>Use the total of the {startCount} installments, {fmtEur(wholeAmount)}</button></>}
                </p>
              )}
            </div>
          )}

          {/* Splits */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-semibold text-slate-700">Splits</span>
              <Button size="sm" variant="secondary" onClick={addSplit}><Plus size={12} /> Add Row</Button>
            </div>
            {!splitsLoaded ? (
              <div className="flex justify-center py-3"><Spinner /></div>
            ) : (
              <div className="border border-slate-200 rounded-lg">
                <div className="space-y-2 p-3">
                  {splits.length === 0 ? <p className="text-center text-xs text-slate-400 py-2">No splits — add a row to categorise</p> : (
                    <div className="text-xs font-medium text-slate-400 hidden sm:grid grid-cols-12 gap-2">
                      <span className="col-span-5">Category</span>
                      <span className="col-span-3">Amount</span>
                      <span className="col-span-2">Memo</span>
                    </div>
                  )}
                  {splits.map((sp, i) => (
                    <div key={i} className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-center border-b border-slate-100 pb-2 sm:border-0 sm:pb-0">
                      <select aria-label="Category" className="col-span-2 sm:col-span-5 w-full rounded border border-slate-300 px-2 py-1 text-xs" value={sp.categories_id} onChange={e => setSplit(i, 'categories_id', e.target.value)}>
                        <option value="">— none —</option>
                        {sortedCategories.map(c => (
                          <option key={String(c.id)} value={String(c.id)} disabled={!!c._disabled}>{String(c.full_path)}</option>
                        ))}
                      </select>
                      <Input className="sm:col-span-3 text-xs py-1" type="number" step="0.01" value={sp.amount} onChange={e => setSplit(i, 'amount', e.target.value)} placeholder="0.00" />
                      <Input className="sm:col-span-2 text-xs py-1" value={sp.memo} onChange={e => setSplit(i, 'memo', e.target.value)} placeholder="Memo" />
                      <div className="col-span-2 sm:col-span-2 justify-self-end flex items-center">
                        <LabelPicker compact value={sp.labels_ids ?? []} onChange={v => setSplit(i, 'labels_ids', v)} />
                        <button onClick={() => removeSplit(i)} className="p-1 text-slate-400 hover:text-red-500" title="Remove this split"><X size={14} /></button>
                      </div>
                    </div>
                  ))}
                </div>
                {splits.length > 0 && draftTotal !== 0 && !form.accounts_id_target && (
                  <div className={`flex justify-between text-xs px-3 py-1.5 border-t border-slate-100 ${splitsMatch ? 'text-green-600' : 'text-red-500'}`}>
                    <span>{fmtEur(splitsTotal)} allocated ({Math.round((splitsTotal / draftTotal) * 100)}%)</span>
                    <span>{splitsMatch ? '✓ 100% covered' : `Unallocated: ${fmtEur(remaining)}`}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Labels</label>
            <LabelPicker value={labelIds} onChange={setLabelIds} />
          </div>

          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </div>

        {/* Footer actions */}
        <div className="flex items-center justify-between px-5 py-3 border-t border-slate-200 gap-2">
          <Button variant="destructive" onClick={handleDiscard} disabled={saving}>
            <Trash2 size={14} /> Discard draft
          </Button>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={handleSave} disabled={saving}>
              <Save size={14} /> {saving ? 'Saving…' : 'Save'}
            </Button>
            <Button onClick={handleSaveConfirm} disabled={saving}>
              <Check size={14} /> Save & Confirm
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Drafts tab ────────────────────────────────────────────────────────────────
function DraftsTab() {
  const qc = useQueryClient()
  const [reviewDraft, setReviewDraft] = useState<Row | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const { data: drafts = [], isLoading } = useQuery({ queryKey: ['recurring-drafts'], queryFn: getRecurringDrafts })
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const { data: payees = [] } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: categories = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['recurring-drafts'] })
    qc.invalidateQueries({ queryKey: ['accounts'], exact: false })
  }

  const genMut = useMutation({
    mutationFn: generateRecurringDrafts,
    onSuccess: (res: Record<string, unknown>) => {
      invalidate()
      qc.invalidateQueries({ queryKey: ['recurring-templates'] })
      qc.invalidateQueries({ queryKey: ['recurring-linked'] })
      const n = Number(res.generated), linked = Number(res.linked ?? 0)
      const waiting = (drafts as Row[]).length
      setNote([
        n ? `${n} draft${n === 1 ? '' : 's'} created.` : linked ? '' : `No ${waiting ? 'other ' : ''}template is due, so there was nothing to create.`,
        linked ? `${linked} already entered, linked instead.` : '',
        !n && waiting ? `${waiting === 1 ? 'The draft' : `The ${waiting} drafts`} below ${waiting === 1 ? 'is' : 'are'} waiting for your review.` : '',
      ].filter(Boolean).join(' '))
    },
    onError: e => setNote(errMsg(e, 'Could not generate the drafts.')),
  })

  const confirmMut = useMutation({ mutationFn: confirmRecurringDraft, onSuccess: invalidate })
  const confirmAllMut = useMutation({
    mutationFn: async () => { for (const d of drafts as Row[]) await confirmRecurringDraft(Number(d.id)) },
    onSuccess: invalidate,
  })
  const deleteMut = useMutation({ mutationFn: deleteRecurringDraft, onSuccess: invalidate })

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <Button size="sm" onClick={() => genMut.mutate()} disabled={genMut.isPending}>
          <RefreshCw size={13} /> Generate Due Drafts
        </Button>
        {(drafts as Row[]).length > 0 && (
          <Button size="sm" variant="secondary" onClick={() => confirmAllMut.mutate()} disabled={confirmAllMut.isPending}>
            <Check size={13} /> Confirm All ({(drafts as Row[]).length})
          </Button>
        )}
      </div>

      {note && (
        <div role="status" className="max-w-2xl flex items-center gap-3 rounded-md border border-blue-200 bg-blue-50 text-blue-800 px-3 py-2 text-sm">
          <span className="flex-1 min-w-0">{note}</span>
          <button onClick={() => setNote(null)} aria-label="Close" className="opacity-60 hover:opacity-100"><X size={15} /></button>
        </div>
      )}
      <LinkedEntries />
      {isLoading ? (
        <div className="flex justify-center py-8"><Spinner /></div>
      ) : (drafts as Row[]).length === 0 ? (
        <div className="text-center text-slate-400 py-12">
          <List size={36} className="mx-auto mb-3 opacity-30" />
          <p className="text-sm">No pending drafts. Click Generate Due Drafts to create from templates.</p>
        </div>
      ) : (
        <div className="space-y-2 max-w-2xl">
          {(drafts as Row[]).map(d => (
            <Card key={String(d.id)}>
              <CardBody className="flex items-center justify-between py-3">
                <div className="space-y-0.5 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap text-sm">
                    <span className="font-medium text-slate-800">{String(d.description || d.payee || '—')}</span>
                    {Boolean(d.template_name) && <Badge label={String(d.template_name)} variant="blue" />}
                    {d.installments != null &&
                      <Badge label={`Installment ${String(d.occurrence_number)}/${String(d.installments)}`} variant="purple" />}
                  </div>
                  <div className="flex gap-4 text-xs text-slate-500">
                    <span>{fmtDate(String(d.date))}</span>
                    {Boolean(d.account) && <span>{String(d.account)}</span>}
                    {Boolean(d.payee) && <span>{String(d.payee)}</span>}
                    <span className={`font-semibold ${Number(d.amount) < 0 ? 'text-red-600' : 'text-green-600'}`}>
                      {fmtEur(Number(d.amount))}
                    </span>
                  </div>
                  <TwinHint draftId={Number(d.id)} twin={d.twin as RecurringTwin | null} />
                </div>
                <div className="flex gap-1 ml-3 shrink-0">
                  <Button size="sm" variant="secondary" onClick={() => setReviewDraft(d)}><Pencil size={13} /> Review</Button>
                  <Button size="sm" onClick={() => confirmMut.mutate(Number(d.id))} disabled={confirmMut.isPending}><Check size={13} /> Confirm</Button>
                  <Button size="sm" variant="destructive" onClick={() => deleteMut.mutate(Number(d.id))}><Trash2 size={13} /></Button>
                </div>
              </CardBody>
            </Card>
          ))}
        </div>
      )}

      {reviewDraft && (
        <DraftReviewModal
          draft={reviewDraft}
          accounts={accounts as Row[]}
          payees={payees as Row[]}
          categories={categories as Row[]}
          onClose={() => setReviewDraft(null)}
          onSaved={() => { invalidate(); setReviewDraft(null) }}
          onConfirmed={() => { invalidate(); setReviewDraft(null) }}
          onDeleted={() => { invalidate(); setReviewDraft(null) }}
        />
      )}
    </div>
  )
}

// ── From-Transaction picker modal ─────────────────────────────────────────────
function FromTransactionModal({ onCreated, onClose }: { onCreated: (id: number) => void; onClose: () => void }) {
  useEscapeKey(onClose)
  const [search, setSearch] = useState('')
  const [months, setMonths] = useState(24)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // the server searches the whole period; the rows already here are filtered at once while it answers
  const [query, setQuery] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  const { data = [], isLoading, isFetching } = useQuery({
    queryKey: ['recent-transactions-for-template', months, query],
    queryFn: () => getRecentTransactionsForTemplate(months, query),
    staleTime: 60_000,
    placeholderData: prev => prev,
  })
  const rows = data as Row[]

  const { sorted: sortedRows, sortKey: ftSK, sortDir: ftSD, toggleSort: ftSort } = useSortTable(rows, 'date', 'desc')

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return sortedRows.filter(r =>
      !q ||
      String(r.description ?? '').toLowerCase().includes(q) ||
      String(r.payees_name ?? '').toLowerCase().includes(q) ||
      String(r.accounts_name ?? '').toLowerCase().includes(q)
    )
  }, [sortedRows, search])

  const handleCreate = async () => {
    if (!selectedId) return
    setCreating(true); setError(null)
    try {
      const res = await createTemplateFromTransaction(selectedId) as { id: number }
      onCreated(res.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create template')
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl mx-4 flex flex-col max-h-[80dvh]">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold text-slate-800">Create Template from Transaction</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>

        <div className="px-5 py-3 border-b border-slate-100 flex gap-2 items-center">
          <Input
            placeholder="Search by description, payee, account…"
            value={search} onChange={e => setSearch(e.target.value)}
            className="flex-1 text-sm"
          />
          <select value={months} onChange={e => setMonths(Number(e.target.value))}
            className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white focus:outline-none shrink-0">
            {[3, 6, 12, 24, 36, 60].map(m => <option key={m} value={m}>Last {m}mo</option>)}
          </select>
        </div>

        <div className="flex-1 overflow-y-auto">
          {isLoading || (filtered.length === 0 && (isFetching || query !== search.trim())) ? (
            <div className="flex justify-center py-8"><Spinner /></div>
          ) : filtered.length === 0 ? (
            <p className="text-center text-slate-400 py-8 text-sm">No transactions found</p>
          ) : (
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-50">
                <tr className="text-slate-600">
                  <ColHeader label="Date" sortKey="date" currentKey={ftSK} currentDir={ftSD} onSort={ftSort} className="px-3 py-2 border-b border-slate-200" />
                  <ColHeader label="Account" sortKey="accounts_name" currentKey={ftSK} currentDir={ftSD} onSort={ftSort} className="px-3 py-2 border-b border-slate-200" />
                  <ColHeader label="Payee" sortKey="payees_name" currentKey={ftSK} currentDir={ftSD} onSort={ftSort} className="px-3 py-2 border-b border-slate-200" />
                  <ColHeader label="Description" sortKey="description" currentKey={ftSK} currentDir={ftSD} onSort={ftSort} className="px-3 py-2 border-b border-slate-200" />
                  <ColHeader label="Amount" sortKey="total_amount" currentKey={ftSK} currentDir={ftSD} onSort={ftSort} align="right" className="px-3 py-2 border-b border-slate-200" />
                </tr>
              </thead>
              <tbody>
                {filtered.map(r => {
                  const id = Number(r.id)
                  const selected = selectedId === id
                  return (
                    <tr key={id} onClick={() => setSelectedId(id)}
                      className={`border-b border-slate-100 cursor-pointer ${selected ? 'bg-blue-50' : 'hover:bg-slate-50'}`}>
                      <td className="px-3 py-1.5 tabular-nums">{String(r.date ?? '').slice(0, 10)}</td>
                      <td className="px-3 py-1.5 text-slate-500">{String(r.accounts_name ?? '')}</td>
                      <td className="px-3 py-1.5">{String(r.payees_name ?? '')}</td>
                      <td className="px-3 py-1.5 max-w-[180px] truncate text-slate-600">{String(r.description ?? '')}</td>
                      <td className={`px-3 py-1.5 text-right tabular-nums font-medium ${Number(r.total_amount ?? 0) < 0 ? 'text-red-600' : 'text-green-700'}`}>
                        {fmtEur(Number(r.total_amount ?? 0))}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>

        {rows.length >= 1000 && !isFetching && (
          <p className="px-5 py-2 text-xs text-slate-500 border-t border-slate-100">Showing the latest 1,000. Search to find older ones.</p>
        )}
        {error && <p className="px-5 py-2 text-xs text-red-600 border-t border-red-100">{error}</p>}

        <div className="flex justify-end gap-2 px-5 py-4 border-t border-slate-200">
          <Button variant="secondary" size="sm" onClick={onClose}>Cancel</Button>
          <Button size="sm" onClick={handleCreate} disabled={!selectedId || creating}>
            {creating ? <Spinner /> : <Copy size={13} />}
            {creating ? 'Creating…' : 'Create Template'}
          </Button>
        </div>
      </div>
    </div>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────
export default function Recurring() {
  const qc = useQueryClient()
  type Tab = 'templates' | 'drafts' | 'subscriptions' | 'missing' | 'owed'
  const [savedTab, setSavedTab] = usePersist<Tab>('recurring_tab', 'templates')
  const [params, setParams] = useSearchParams()
  const { isAdmin } = useRole()
  const asked = params.get('tab'), wanted: Tab = asked === 'missing' || asked === 'owed' ? asked : savedTab       // ?tab=missing: from an alert
  const tab: Tab = wanted === 'owed' && !isAdmin ? 'templates' : wanted
  const setTab = (t: Tab) => { setSavedTab(t); if (params.has('tab')) setParams({}, { replace: true }) }
  const { data: missing = [] } = useQuery({ queryKey: ['missing-entries'], queryFn: getMissingEntries })
  const missingCount = missing.filter(m => !m.closed).length
  const [modalOpen, setModalOpen] = useState(false)
  const [fromTxOpen, setFromTxOpen] = useState(false)
  const [editId, setEditId] = useState<number | null>(null)
  const [copyOf, setCopyOf] = useState<string | null>(null)
  const [form, setForm] = useState<TplForm>(emptyForm())
  const [splits, setSplits] = useState<SplitRow[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const labels = useLabels()

  const { data: templates = [], isLoading } = useQuery({ queryKey: ['recurring-templates'], queryFn: getRecurringTemplates })
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const { data: payees = [] } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: categories = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const { data: drafts = [] } = useQuery({ queryKey: ['recurring-drafts'], queryFn: getRecurringDrafts })

  // What the last Run did: it makes the draft at once, so the page says so and leads to it
  const [ran, setRan] = useState<{ ok: boolean; text: string } | null>(null)
  const runMut = useMutation({
    mutationFn: runRecurringTemplate,
    onMutate: () => setRan(null),
    onSuccess: (r: { name: string; next_due_date: string | null }) => {
      qc.invalidateQueries({ queryKey: ['recurring-templates'] })
      qc.invalidateQueries({ queryKey: ['recurring-drafts'] })
      setRan({ ok: true, text: `Draft created from ${r.name}, dated today.${r.next_due_date ? ` Next due: ${fmtDate(r.next_due_date)}.` : ''}` })
    },
    onError: e => setRan({ ok: false, text: errMsg(e, 'Could not run the template.') }),
  })

  const openNew = () => {
    setEditId(null)
    setCopyOf(null)
    setForm(emptyForm())
    setSplits([])
    setSaveError(null)
    setModalOpen(true)
  }

  const openTemplateById = async (id: number) => {
    const all = await qc.fetchQuery({ queryKey: ['recurring-templates'], queryFn: getRecurringTemplates }) as Row[]
    const t = all.find(r => Number(r.id) === id)
    if (t) openEdit(t)
  }

  // copy: the form opens filled in from this template, to be saved as a new one
  const openEdit = async (t: Row, copy = false) => {
    const spls = await getTemplateSplits(Number(t.id)) as Row[]
    const day = (v: unknown) => String(v ?? '').slice(0, 10)
    const past = (d: string) => copy && !!d && d < todayLocal()       // a copy must not make entries for dates gone by
    setEditId(copy ? null : Number(t.id))
    setCopyOf(copy ? String(t.name ?? '') : null)
    setForm({
      name: copy ? `${String(t.name ?? '').slice(0, 93)} (copy)` : String(t.name ?? ''),
      accounts_id: t.account_id != null ? String(t.account_id) : '',
      payees_id: t.payee_id != null ? String(t.payee_id) : '',
      description: String(t.description ?? ''),
      total_amount: t.total_amount != null ? String(t.total_amount) : '',
      periodicity: String(t.frequency ?? 'Monthly'),
      next_due_date: past(day(t.next_date)) ? todayLocal() : day(t.next_date),
      end_date: past(day(t.end_date)) ? '' : day(t.end_date),
      auto_confirm: Boolean(t.auto_confirm),
      active: Boolean(t.is_active),
      accounts_id_target: t.accounts_id_target != null ? String(t.accounts_id_target) : '',
      is_card_payment: Boolean(t.is_card_payment),
      is_interest: Boolean(t.is_interest),
      interest_tax_pct: t.interest_tax_pct != null ? String(t.interest_tax_pct) : '',
      interest_day_count: String(t.interest_day_count ?? 365),
      total_occurrences: t.total_occurrences != null ? String(t.total_occurrences) : '',
      installment_frequency: String(t.installment_frequency ?? 'Monthly'),
      labels_ids: (t.labels_ids as number[] | null) ?? [],
    })
    setSplits(spls.map(s => ({ categories_id: String(s.categories_id ?? ''), amount: String(s.amount ?? ''), memo: String(s.memo ?? ''), labels_ids: (s.labels_ids as number[] | null) ?? [] })))
    setSaveError(null)
    setModalOpen(true)
  }

  const handleDelete = async (id: number) => {
    const tpl = (templates as Row[]).find(t => Number(t.id) === id)
    const linkedDrafts = (drafts as Row[]).filter(d => Number(d.template_id) === id)
    const msg = tpl?.total_occurrences != null && linkedDrafts.length > 0
      ? `This template still has ${linkedDrafts.length} pending installment draft(s). Deleting it will not delete those drafts, but they'll lose their "Installment" badge and grouping. Delete anyway?`
      : 'Delete this template?'
    if (!confirm(msg)) return
    await deleteRecurringTemplate(id)
    qc.invalidateQueries({ queryKey: ['recurring-templates'] })
  }

  const handleSave = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      const isInterest = form.is_interest && canBeInterest(accounts as Row[], form)
      // an interest payment's two splits have no amounts here: the server works them out
      const validSplits = isInterest ? splits.slice(0, 2).map(s => ({ ...s, amount: '0' })) : splits.filter(s => s.amount)
      const tplTotal = form.total_amount ? parseFloat(form.total_amount) : 0
      if (!isInterest && validSplits.length > 0 && tplTotal !== 0) {
        const splitsTotal = validSplits.reduce((sum, s) => sum + parseFloat(s.amount), 0)
        if (Math.round(splitsTotal * 100) !== Math.round(tplTotal * 100)) {
          throw new Error(`Split amounts (${fmtEur(splitsTotal)}) must equal total amount (${fmtEur(tplTotal)})`)
        }
      }
      const totalOccurrences = form.total_occurrences && !isInterest ? parseInt(form.total_occurrences) : null
      if (totalOccurrences != null) {
        if (totalOccurrences < 2) throw new Error('Number of installments must be at least 2')
        if (form.auto_confirm) throw new Error("An installment series can't also be Auto-confirm")
        if (!form.installment_frequency) throw new Error('Installment Frequency is required when Number of installments is set')
      }

      const payload: Record<string, unknown> = {
        name: form.name,
        accounts_id: form.accounts_id ? Number(form.accounts_id) : null,
        payees_id: form.payees_id ? Number(form.payees_id) : null,
        description: form.description || null,
        total_amount: form.total_amount ? parseFloat(form.total_amount) : null,
        periodicity: form.periodicity,
        next_due_date: form.next_due_date || null,
        end_date: form.end_date || null,
        auto_confirm: form.auto_confirm,
        active: form.active,
        accounts_id_target: form.accounts_id_target ? Number(form.accounts_id_target) : null,
        is_card_payment: form.is_card_payment && String(((accounts as Row[]).find(a => String(a.id) === form.accounts_id_target))?.type ?? '') === 'Credit Card',
        is_interest: isInterest,
        interest_tax_pct: isInterest ? parseFloat(form.interest_tax_pct) || 0 : null,
        interest_day_count: isInterest ? Number(form.interest_day_count) : null,
        total_occurrences: totalOccurrences,
        installment_frequency: totalOccurrences != null ? form.installment_frequency : null,
        labels_ids: form.labels_ids,
        splits: validSplits.map(s => ({
          categories_id: s.categories_id ? Number(s.categories_id) : null,
          amount: parseFloat(s.amount),
          memo: s.memo || null,
          labels_ids: s.labels_ids ?? [],
        })),
      }

      if (editId) {
        await updateRecurringTemplate(editId, payload)
      } else {
        await createRecurringTemplate(payload)
      }
      qc.invalidateQueries({ queryKey: ['recurring-templates'] })
      setModalOpen(false)
    } catch (e: unknown) {
      setSaveError(errMsg(e, e instanceof Error ? e.message : 'Save failed'))
    } finally {
      setSaving(false)
    }
  }

  const filteredTemplates = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return templates as Row[]
    return (templates as Row[]).filter(t =>
      String(t.name ?? '').toLowerCase().includes(q) ||
      String(t.account_name ?? '').toLowerCase().includes(q) ||
      String(t.payee_name ?? '').toLowerCase().includes(q) ||
      String(t.frequency ?? '').toLowerCase().includes(q)
    )
  }, [templates, search])

  return (
    <div>
      <PageHeader
        title="Recurring Transactions"
        subtitle="Templates for scheduled recurring entries"
        actions={
          tab === 'templates' ? (
            <div className="flex gap-2 flex-wrap">
              <Button size="sm" variant="secondary" onClick={() => qc.invalidateQueries({ queryKey: ['recurring-templates'] })}>
                <RefreshCw size={13} /> Refresh
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setFromTxOpen(true)}>
                <Copy size={13} /> From Transaction
              </Button>
              <Button size="sm" onClick={openNew}><Plus size={13} /> New Template</Button>
            </div>
          ) : undefined
        }
      />

      <div className="px-3 sm:px-6 pt-4 pb-6 space-y-4">
        {/* Tabs */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 flex-wrap">
          <div className="flex gap-1">
            {([
              { k: 'templates', label: 'Templates' },
              { k: 'drafts',    label: `Pending Drafts${(drafts as Row[]).length ? ` (${(drafts as Row[]).length})` : ''}` },
              { k: 'subscriptions', label: 'Subscriptions' },
              { k: 'missing', label: `Missing${missingCount ? ` (${missingCount})` : ''}` },
              ...(isAdmin ? [{ k: 'owed', label: 'Owed to me' } as const] : []),
            ] as const).map(t => (
              <button key={t.k} onClick={() => setTab(t.k)}
                className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${tab === t.k ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
                {t.label}
              </button>
            ))}
          </div>
          {tab === 'templates' && (
            <div className="relative mb-2">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input className="pl-8 w-56" placeholder="Search templates…" value={search} onChange={e => setSearch(e.target.value)} />
            </div>
          )}
        </div>

        {tab === 'templates' && ran && (
          <div role="status" className={`sticky top-2 z-10 max-w-3xl flex items-center gap-3 flex-wrap rounded-md border px-3 py-2 text-sm ${ran.ok ? 'border-green-200 bg-green-50 text-green-800' : 'border-red-200 bg-red-50 text-red-800'}`}>
            <span className="flex-1 min-w-0">{ran.text}</span>
            {ran.ok && <Button size="sm" variant="secondary" onClick={() => { setRan(null); setTab('drafts') }}>Review draft</Button>}
            <button onClick={() => setRan(null)} aria-label="Close" className="opacity-60 hover:opacity-100"><X size={15} /></button>
          </div>
        )}

        {tab === 'owed' ? <OwedTab /> : tab === 'missing' ? <MissingTab /> : tab === 'subscriptions' ? <Subscriptions onOpenTemplate={openTemplateById} /> : tab === 'drafts' ? <DraftsTab /> : (
          isLoading ? (
            <div className="flex justify-center py-12"><Spinner /></div>
          ) : (templates as Row[]).length === 0 ? (
            <div className="text-center text-slate-400 py-16">
              <RefreshCw size={40} className="mx-auto mb-3 opacity-30" />
              <p className="text-sm">No recurring templates configured</p>
              <Button className="mt-4" size="sm" onClick={openNew}><Plus size={13} /> Create Template</Button>
            </div>
          ) : filteredTemplates.length === 0 ? (
            <div className="text-center text-slate-400 py-16">
              <Search size={40} className="mx-auto mb-3 opacity-30" />
              <p className="text-sm">No templates match "{search}"</p>
            </div>
          ) : (
            <div className="grid gap-3 max-w-3xl">
              {filteredTemplates.map(t => (
                <Card key={String(t.id)}>
                  <CardBody className="flex items-center justify-between">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-slate-800">{String(t.name ?? '—')}</span>
                        {Boolean(t.frequency) && <Badge label={String(t.frequency)} variant="blue" />}
                        {t.total_occurrences != null &&
                          <Badge label={`Installment: ${String(t.total_occurrences)}× ${String(t.installment_frequency)}`} variant="purple" />}
                        <Badge label={t.is_active ? 'Active' : 'Inactive'} variant={t.is_active ? 'green' : 'gray'} />
                        {Boolean(t.auto_confirm) && <Badge label="Auto-confirm" variant="blue" />}
                        {Boolean(t.is_card_payment) && <Badge label="Card payment · auto amount" variant="purple" />}
                        {Boolean(t.is_interest) && <Badge label="Interest · auto amount" variant="purple" />}
                        {labels.filter(l => ((t.labels_ids as number[] | null) ?? []).includes(l.id)).map(l =>
                          <span key={l.id} className="rounded-full bg-violet-100 text-violet-800 px-2 py-0.5 text-xs">{l.name}</span>)}
                      </div>
                      <div className="flex items-center gap-4 text-xs text-slate-500 flex-wrap">
                        {Boolean(t.account_name) && <span>Account: {String(t.account_name)}</span>}
                        {Boolean(t.payee_name) && <span>Payee: {String(t.payee_name)}</span>}
                        {t.total_amount != null && (
                          <span className={`font-semibold ${Number(t.total_amount) < 0 ? 'text-red-600' : 'text-green-600'}`}>
                            {fmtEur(Number(t.total_amount))}
                          </span>
                        )}
                        {Boolean(t.next_date) && <span>Next due: {fmtDate(String(t.next_date))}</span>}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 ml-3 shrink-0">
                      <Button size="sm" variant="secondary" onClick={() => openEdit(t)} title="Edit" aria-label="Edit">
                        <Pencil size={13} />
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => openEdit(t, true)} title="Duplicate" aria-label="Duplicate">
                        <Copy size={13} />
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => runMut.mutate(Number(t.id))} disabled={runMut.isPending}>
                        <Play size={13} /> Run
                      </Button>
                      <Button size="sm" variant="destructive" onClick={() => handleDelete(Number(t.id))}>
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  </CardBody>
                </Card>
              ))}
            </div>
          )
        )}
      </div>

      {modalOpen && (
        <TemplateModal
          form={form}
          onChange={setForm}
          splits={splits}
          onSplitsChange={setSplits}
          accounts={accounts as Row[]}
          payees={payees as Row[]}
          categories={categories as Row[]}
          onSave={handleSave}
          onClose={() => setModalOpen(false)}
          saving={saving}
          error={saveError}
          isEdit={editId !== null}
          copyOf={copyOf}
          onPayeeCreated={p => qc.setQueryData(['payees'], (old: Record<string, unknown>[]) => [...(old ?? []), { id: p.id, name: p.name }])}
          onCategoryCreated={c => qc.setQueryData(['categories'], (old: Record<string, unknown>[]) => [...(old ?? []), c])}
        />
      )}

      {fromTxOpen && (
        <FromTransactionModal
          onClose={() => setFromTxOpen(false)}
          onCreated={async (newId) => {
            setFromTxOpen(false)
            await qc.invalidateQueries({ queryKey: ['recurring-templates'] })
            // Load the newly created template into the edit modal
            const all = await qc.fetchQuery({ queryKey: ['recurring-templates'], queryFn: getRecurringTemplates }) as Row[]
            const t = all.find(r => Number(r.id) === newId)
            if (t) openEdit(t)
          }}
        />
      )}
    </div>
  )
}
