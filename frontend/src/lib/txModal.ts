import type { TxForm, SplitRow } from '@/components/TxModal'
import { instalmentCents, fitSplits } from '@/lib/txSplits'
import { joinLabels } from '@/lib/labels'
import { useState, useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isAssetAccount } from '@/lib/accountTypes'
import { addAttachment, getAccounts, getTransactionById, getSplits, upsertSplits, createTransaction, updateTransaction, deleteTransaction, createTransfer, createRecurringTemplate } from '@/lib/api'
import { fmtEur, todayLocal, toLocalISODate } from '@/lib/utils'
import { useRole } from '@/lib/auth'
import { asOneAction } from '@/lib/api'
import { confirmDelete } from '@/lib/changes'

// Must match Recurring.tsx's own PERIODICITIES (minus 'Once', which only makes sense
// when creating a template directly, not "save this transaction as recurring") and the
// Periodicity values api/routers/recurring.py and database/crud.py's generate_draft_transactions
// actually know how to advance — a mismatched spelling here means saving a template
// with, say, "Annually" instead of "Annual" silently breaks its recurrence.
export const PERIODICITIES = ['Daily', 'Weekly', 'Bi-Weekly', 'Monthly', 'Bi-Monthly', 'Quarterly', 'Semi-Annual', 'Annual']

export const CATEGORY_TYPES = ['Income', 'Expense', 'Transfer', 'Trading', 'Investment', 'Dividend', 'Interest', 'Tax', 'Fee']

export function today() { return todayLocal() }

export function addPeriod(dateStr: string, freq: string, n: number): string {
  const [y, m, day] = dateStr.split('-').map(Number)
  const d = new Date(y, m - 1, day)  // local components, not new Date(dateStr) (parses as UTC midnight)
  switch (freq) {
    case 'Daily':        d.setDate(d.getDate() + n); break
    case 'Weekly':       d.setDate(d.getDate() + 7 * n); break
    case 'Bi-Weekly':    d.setDate(d.getDate() + 14 * n); break
    case 'Monthly':      d.setMonth(d.getMonth() + n); break
    case 'Bi-Monthly':   d.setMonth(d.getMonth() + 2 * n); break
    case 'Quarterly':    d.setMonth(d.getMonth() + 3 * n); break
    case 'Semi-Annual':  d.setMonth(d.getMonth() + 6 * n); break
    case 'Annual':       d.setFullYear(d.getFullYear() + n); break
  }
  return toLocalISODate(d)
}

export function emptyForm(accountId: number): TxForm {
  return {
    accounts_id: accountId,
    date: today(),
    description: '',
    total_amount: '',
    payees_id: '',
    categories_id: '',
    memo: '',
    is_draft: false,
    cleared: false,
    reconciled: false,
    is_transfer: false,
    transfer_account_id: '',
  }
}

// Dummy state hook for callers that don't use recurring/installment features
export function useNoOpRecurring() {
  const [recurringEnabled, setRecurringEnabled] = useState(false)
  const [recurringName, setRecurringName] = useState('')
  const [recurringFreq, setRecurringFreq] = useState('Monthly')
  const [recurringNextDue, setRecurringNextDue] = useState(today())
  const [installmentEnabled, setInstallmentEnabled] = useState(false)
  const [installmentCount, setInstallmentCount] = useState('')
  const [installmentFreq, setInstallmentFreq] = useState('Monthly')
  return {
    recurringEnabled, setRecurringEnabled,
    recurringName, setRecurringName,
    recurringFreq, setRecurringFreq,
    recurringNextDue, setRecurringNextDue,
    installmentEnabled, setInstallmentEnabled,
    installmentCount, setInstallmentCount,
    installmentFreq, setInstallmentFreq,
  }
}

// ── Shared create/edit/save/delete logic for a cash Transaction ────────────────
// Single source of truth for the full TxModal workflow (transfers, split categories,
// installment series, "save as recurring template") — used by both the Cash Register
// and the Investments page's Cash tab so the two never drift apart on which fields or
// transaction types are supported (previously Investments.tsx had its own ~250-line
// copy of this modal + save logic that had already drifted, e.g. missing the inline
// "add new payee" feature and the tax_amount field on the investment-transaction side).
export function useTxModal({ onSaved, onDeleted }: { onSaved: () => void; onDeleted?: () => void }) {
  const { readOnly } = useRole()  // a read-only user never gets the editor (the server refuses the change too)
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const [modalOpen, setModalOpen] = useState(false)
  const [form, setForm] = useState<TxForm | null>(null)
  const [splits, setSplits] = useState<SplitRow[]>([])
  const [useSplits, setUseSplits] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const [recurringEnabled, setRecurringEnabled] = useState(false)
  const [recurringName, setRecurringName] = useState('')
  const [recurringFreq, setRecurringFreq] = useState('Monthly')
  const [recurringNextDue, setRecurringNextDue] = useState(today())

  const [installmentEnabled, setInstallmentEnabled] = useState(false)
  const [installmentCount, setInstallmentCount] = useState('')
  const [installmentFreq, setInstallmentFreq] = useState('Monthly')

  const resetExtras = () => {
    setRecurringEnabled(false); setRecurringName(''); setRecurringFreq('Monthly'); setRecurringNextDue(today())
    setInstallmentEnabled(false); setInstallmentCount(''); setInstallmentFreq('Monthly')
  }

  const openNew = useCallback((accountId: number) => {
    if (readOnly) return
    setForm(emptyForm(accountId))
    setSplits([{ categories_id: '', amount: '', memo: '' }])
    setUseSplits(false)
    setSaveError(null)
    resetExtras()
    setModalOpen(true)
  }, [readOnly])

  const openEdit = useCallback(async (row: Record<string, unknown>, accountId: number) => {
    if (readOnly) return
    const [txSplits, full] = await Promise.all([getSplits(Number(row.id)), getTransactionById(Number(row.id)) as Promise<{ labels_ids?: number[] | null }>])
    const single = Array.isArray(txSplits) && txSplits.length === 1      // its split's labels are the whole transaction's
    setForm({
      id: Number(row.id),
      accounts_id: accountId,
      date: String(row.date ?? '').slice(0, 10),
      description: String(row.description ?? ''),
      total_amount: String(row.amount ?? row.total_amount ?? ''),
      payees_id: String(row.payees_id ?? ''),
      categories_id: String((txSplits as Record<string, unknown>[])?.[0]?.categories_id ?? ''),
      memo: String((txSplits as Record<string, unknown>[])?.[0]?.memo ?? ''),
      is_draft: Boolean(row.is_draft),
      cleared: Boolean(row.cleared),
      reconciled: Boolean(row.reconciled),
      is_transfer: Boolean(row.accounts_id_target),
      transfer_account_id: String(row.accounts_id_target ?? ''),
      labels_ids: joinLabels(full.labels_ids, single ? txSplits[0].labels_ids : null),
    })
    const loadedSplits = Array.isArray(txSplits) && txSplits.length > 0
      ? (txSplits as Record<string, unknown>[]).map(s => ({
          categories_id: String(s.categories_id ?? ''),
          amount: String(s.amount ?? ''),
          memo: String(s.memo ?? ''),
          labels_ids: single ? [] : (s.labels_ids as number[] | null) ?? [],
        }))
      : [{ categories_id: '', amount: '', memo: '' }]
    setSplits(loadedSplits)
    setUseSplits(loadedSplits.length > 1)
    setSaveError(null)
    resetExtras()
    setModalOpen(true)
  }, [readOnly])

  const close = useCallback(() => setModalOpen(false), [])

  // The transaction and its splits (or all the instalments) are several requests, but one change to undo
  const handleSave = useCallback(() => asOneAction(async () => {
    if (!form) return

    if (useSplits && !form.is_transfer) {
      const validSplits = splits.filter(s => s.amount !== '' && s.amount !== '0')
      const splitsTotal = validSplits.reduce((sum, s) => sum + parseFloat(s.amount), 0)
      const txTotal = parseFloat(form.total_amount)
      if (Math.round(splitsTotal * 100) !== Math.round(txTotal * 100)) {
        setSaveError(`Split amounts (${fmtEur(splitsTotal)}) must equal total amount (${fmtEur(txTotal)})`)
        return
      }
    }

    // Only transfers move money without a spending/income category — everything
    // else must be categorized, or it silently falls out of every spending report.
    // Drafts are exempt — they're explicitly pending review before being confirmed.
    if (!form.is_transfer && !form.is_draft && !isAssetAccount(accounts, form.accounts_id)) {
      const hasCategory = useSplits
        ? splits.some(s => s.amount !== '' && s.amount !== '0' && s.categories_id)
        : !!form.categories_id
      if (!hasCategory) {
        setSaveError('Choose a category before saving — only transfers can be left uncategorized')
        return
      }
    }

    setSaving(true); setSaveError(null)
    try {
      let savedId = form.id                    // the transaction the chosen receipts go to; the first instalment of a series
      const statusFields = { is_draft: form.is_draft, cleared: form.cleared, reconciled: form.reconciled, labels_ids: form.labels_ids ?? [] }

      // Shared by every save path below (transfer or not) — previously only wired into
      // the plain-transaction path, so checking "Save as recurring template" on a
      // transfer (new or edited) silently saved the transaction but created no template.
      const maybeCreateRecurringTemplate = async (
        accountsIdTarget: number | null,
        splitsForTemplate: { categories_id: number | null; amount: number; memo: string | null; labels_ids?: number[] }[],
      ) => {
        if (!recurringEnabled || !recurringName.trim()) return
        await createRecurringTemplate({
          name: recurringName.trim(),
          accounts_id: form.accounts_id,
          payees_id: form.payees_id ? Number(form.payees_id) : null,
          description: form.description || null,
          total_amount: parseFloat(form.total_amount),
          periodicity: recurringFreq,
          next_due_date: recurringNextDue,
          accounts_id_target: accountsIdTarget,
          labels_ids: form.labels_ids ?? [],
          splits: splitsForTemplate,
        })
      }

      if (form.is_transfer && !form.id) {
        if (!form.transfer_account_id) throw new Error('Select a target account for the transfer')
        const made = await createTransfer({
          from_account_id: form.accounts_id,
          to_account_id: Number(form.transfer_account_id),
          date: form.date,
          amount: parseFloat(form.total_amount),
          description: form.description || null,
          payees_id: form.payees_id ? Number(form.payees_id) : null,
          ...statusFields,
        }) as { from_id: number }
        savedId = made.from_id
        await maybeCreateRecurringTemplate(Number(form.transfer_account_id), [])
      } else if (form.is_transfer && form.id) {
        await updateTransaction(form.id, {
          date: form.date,
          description: form.description || null,
          total_amount: parseFloat(form.total_amount),
          payees_id: form.payees_id ? Number(form.payees_id) : null,
          accounts_id_target: form.transfer_account_id ? Number(form.transfer_account_id) : null,
          ...statusFields,
        })
        await maybeCreateRecurringTemplate(form.transfer_account_id ? Number(form.transfer_account_id) : null, [])
      } else if (!form.id && installmentEnabled && parseInt(installmentCount) >= 2) {
        const n = parseInt(installmentCount)
        const baseDesc = form.description || ''
        const splitPayload = useSplits
          ? splits.filter(s => s.amount !== '' && s.amount !== '0').map(s => ({ categories_id: s.categories_id ? Number(s.categories_id) : null, amount: parseFloat(s.amount), memo: s.memo || null, labels_ids: s.labels_ids ?? [] }))
          : [{ categories_id: form.categories_id ? Number(form.categories_id) : null, amount: parseFloat(form.total_amount), memo: form.memo || form.description || null, labels_ids: [] as number[] }]
        if (useSplits) {
          const splitsTotal = splitPayload.reduce((sum, s) => sum + s.amount, 0)
          const txTotal = parseFloat(form.total_amount)
          if (Math.round(splitsTotal * 100) !== Math.round(txTotal * 100)) throw new Error(`Split amounts (${fmtEur(splitsTotal)}) must equal total amount (${fmtEur(txTotal)})`)
        }
        const amounts = instalmentCents(parseFloat(form.total_amount), n)
        for (let i = 0; i < n; i++) {
          const instDate = addPeriod(form.date, installmentFreq, i)
          const instDesc = baseDesc ? `${baseDesc} (${i + 1}/${n})` : `(${i + 1}/${n})`
          const res = await createTransaction({
            accounts_id: form.accounts_id,
            date: instDate,
            description: instDesc,
            total_amount: amounts[i],
            payees_id: form.payees_id ? Number(form.payees_id) : null,
            accounts_id_target: null,
            ...statusFields,
          }) as { id: number }
          savedId ??= res.id
          if (splitPayload.length > 0) await upsertSplits(res.id, fitSplits(splitPayload, amounts[i]))
        }
      } else if (form.id && installmentEnabled && parseInt(installmentCount) >= 2) {
        // Converts the transaction being edited into installment 1/N in place, then
        // creates the remaining N-1 installments as new transactions going forward.
        const n = parseInt(installmentCount)
        const baseDesc = form.description || ''
        const splitPayload = useSplits
          ? splits.filter(s => s.amount !== '' && s.amount !== '0').map(s => ({ categories_id: s.categories_id ? Number(s.categories_id) : null, amount: parseFloat(s.amount), memo: s.memo || null, labels_ids: s.labels_ids ?? [] }))
          : [{ categories_id: form.categories_id ? Number(form.categories_id) : null, amount: parseFloat(form.total_amount), memo: form.memo || form.description || null, labels_ids: [] as number[] }]
        if (useSplits) {
          const splitsTotal = splitPayload.reduce((sum, s) => sum + s.amount, 0)
          const txTotal = parseFloat(form.total_amount)
          if (Math.round(splitsTotal * 100) !== Math.round(txTotal * 100)) throw new Error(`Split amounts (${fmtEur(splitsTotal)}) must equal total amount (${fmtEur(txTotal)})`)
        }

        const amounts = instalmentCents(parseFloat(form.total_amount), n)
        await updateTransaction(form.id, {
          accounts_id: form.accounts_id,
          date: form.date,
          description: baseDesc ? `${baseDesc} (1/${n})` : `(1/${n})`,
          total_amount: amounts[0],
          payees_id: form.payees_id ? Number(form.payees_id) : null,
          accounts_id_target: null,
          ...statusFields,
        })
        if (splitPayload.length > 0) await upsertSplits(form.id, fitSplits(splitPayload, amounts[0]))

        for (let i = 1; i < n; i++) {
          const instDate = addPeriod(form.date, installmentFreq, i)
          const instDesc = baseDesc ? `${baseDesc} (${i + 1}/${n})` : `(${i + 1}/${n})`
          const res = await createTransaction({
            accounts_id: form.accounts_id,
            date: instDate,
            description: instDesc,
            total_amount: amounts[i],
            payees_id: form.payees_id ? Number(form.payees_id) : null,
            accounts_id_target: null,
            ...statusFields,
          }) as { id: number }
          if (splitPayload.length > 0) await upsertSplits(res.id, fitSplits(splitPayload, amounts[i]))
        }
      } else {
        const payload: Record<string, unknown> = {
          accounts_id: form.accounts_id,
          date: form.date,
          description: form.description || null,
          total_amount: parseFloat(form.total_amount),
          payees_id: form.payees_id ? Number(form.payees_id) : null,
          accounts_id_target: null,
          ...statusFields,
        }

        let txId: number
        if (form.id) {
          await updateTransaction(form.id, payload)
          txId = form.id
        } else {
          const res = await createTransaction(payload) as { id: number }
          txId = res.id
        }
        savedId = txId

        const finalSplits = useSplits
          ? splits
              .filter(s => s.amount !== '' && s.amount !== '0')
              .map(s => ({ categories_id: s.categories_id ? Number(s.categories_id) : null, amount: parseFloat(s.amount), memo: s.memo || null, labels_ids: s.labels_ids ?? [] }))
          : [{
              categories_id: form.categories_id ? Number(form.categories_id) : null,
              amount: parseFloat(form.total_amount),
              memo: form.memo || form.description || null,
              labels_ids: [] as number[],
            }]
        if (!useSplits || finalSplits.length > 0) await upsertSplits(txId, finalSplits)

        await maybeCreateRecurringTemplate(null, finalSplits)
      }

      // The transaction is saved by now: a file that is refused must not leave the form asking to save it again.
      const refused: string[] = []
      for (const f of form.files ?? []) {
        try { await addAttachment('transaction', savedId!, f) } catch (e: unknown) { refused.push(`${f.name}: ${e instanceof Error ? e.message : 'not attached'}`) }
      }
      if (refused.length) window.alert(`The transaction was saved, but not every file was attached.\n\n${refused.join('\n')}`)

      onSaved()
      setModalOpen(false)
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }), [form, accounts, splits, useSplits, installmentEnabled, installmentCount, installmentFreq, recurringEnabled, recurringName, recurringFreq, recurringNextDue, onSaved])

  const handleDelete = useCallback(async () => {
    if (!form?.id || !await confirmDelete('transactions', [form.id])) return
    setSaving(true)
    try {
      await deleteTransaction(form.id)
      ;(onDeleted ?? onSaved)()
      setModalOpen(false)
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : 'Delete failed')
    } finally {
      setSaving(false)
    }
  }, [form, onDeleted, onSaved])

  // Turns the currently-open edit into a fresh, unsaved copy: same account, payee,
  // description, category/splits, and amount, but a new date (today) and reset status
  // (Draft/Cleared/Reconciled all cleared, matching a brand-new transaction) since a
  // duplicate is a distinct new event, not a re-confirmation of the original one.
  // Dropping `id` is what flips the modal from "Edit" to "New" (Save now creates a row
  // instead of updating the one just duplicated), and hides the Delete button.
  const duplicate = useCallback(() => {
    if (!form) return
    setForm({ ...form, id: undefined, files: undefined, date: today(), is_draft: false, cleared: false, reconciled: false })
    setSaveError(null)
    resetExtras()
  }, [form])

  return {
    modalOpen, form, setForm, splits, setSplits, useSplits, setUseSplits, saving, saveError,
    recurringEnabled, setRecurringEnabled, recurringName, setRecurringName,
    recurringFreq, setRecurringFreq, recurringNextDue, setRecurringNextDue,
    installmentEnabled, setInstallmentEnabled, installmentCount, setInstallmentCount, installmentFreq, setInstallmentFreq,
    openNew, openEdit, close, handleSave, handleDelete, duplicate,
  }
}
