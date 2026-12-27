import { useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { InvTransactionModal, type InvFormData } from '@/components/InvTransactionModal'
import { getAccounts, getInvestments, getSecurities } from '@/lib/api'
import { confirmDelete } from '@/lib/changes'
import { errMsg } from '@/lib/errMsg'
import { createInvestment, deleteInvestment, duplicateInvForm, emptyInvForm, updateInvestment } from '@/lib/invTransaction'

type Row = Record<string, unknown>
const text = (v: unknown) => (v == null ? '' : String(v))
const num = (v: string) => (v ? parseFloat(v) : null)
const INVESTMENT_TYPES = ['Brokerage', 'Pension', 'Other Investment', 'Margin']

/** The Investments edit form over any list of investment transactions: `edit(id)` opens it, `modal` is where it shows. `onSaved` runs after a save or delete. */
export function useEditInvTx(onSaved: () => void) {
  const qc = useQueryClient()
  const [editId, setEditId] = useState<number | null>(null)
  const [form, setForm] = useState<InvFormData | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { data: accountsData = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const { data: securities = [] } = useQuery({ queryKey: ['securities'], queryFn: () => getSecurities() })
  const all = accountsData as Row[]
  // the transaction's own account stays in the list even when it is no longer active
  const accounts = all.filter(a => (INVESTMENT_TYPES.includes(text(a.type)) && Boolean(a.is_active)) || text(a.id) === form?.accounts_id)

  const close = () => { setForm(null); setEditId(null); setError(null) }
  const edit = async (id: number) => {
    const r = ((await getInvestments({ id })) as { investments: Row[] }).investments[0]
    if (!r) return
    setForm({
      ...emptyInvForm(),
      accounts_id: text(all.find(a => a.name === r.account)?.id), securities_id: text(r.securities_id), date: text(r.date).slice(0, 10), action: text(r.action),
      quantity: text(r.quantity), price_per_share: text(r.price), commission: text(r.commission), fx_rate: text(r.fx_rate ?? 1), tax_amount: text(r.tax_amount),
      total_amount_acccur: text(r.total), total_amount_seccur: text(r.total_seccur), instrument_type: text(r.instrument_type), description: text(r.notes),
      cash_account_id: text(r.cash_account_id),   // only a cash account it is linked to: suggesting one would add a cash transaction on save
    })
    setEditId(id); setError(null)
  }
  const run = async (work: () => Promise<unknown>, failed: string) => {
    setSaving(true); setError(null)
    try {
      await work()
      for (const k of ['investments', 'holdings', 'accounts', 'inv-cash']) void qc.invalidateQueries({ queryKey: [k] })
      close(); onSaved()
    } catch (e) { setError(errMsg(e, failed)) } finally { setSaving(false) }
  }
  const save = () => {
    if (!form) return
    const data = {
      accounts_id: Number(form.accounts_id), securities_id: form.securities_id ? Number(form.securities_id) : null, date: form.date, action: form.action,
      quantity: num(form.quantity), price_per_share: num(form.price_per_share), commission: num(form.commission), fx_rate: num(form.fx_rate) ?? 1,
      total_amount_acccur: num(form.total_amount_acccur), total_amount_seccur: num(form.total_amount_seccur), tax_amount: num(form.tax_amount),
      instrument_type: form.instrument_type || null, description: form.description || null, cash_account_id: form.cash_account_id ? Number(form.cash_account_id) : null,
    }
    void run(() => (editId ? updateInvestment(editId, data) : createInvestment(data)), 'Save failed')
  }
  const remove = async () => { if (editId && await confirmDelete('investments', [editId])) void run(() => deleteInvestment(editId), 'Delete failed') }

  const modal: ReactNode = form && (
    <InvTransactionModal form={form} onChange={setForm} accounts={accounts} allAccounts={all} securities={securities as Row[]} onSave={save}
      onDelete={editId ? remove : undefined} onDuplicate={editId ? () => { setForm(duplicateInvForm(form)); setEditId(null); setError(null) } : undefined}
      onClose={close} saving={saving} error={error} editId={editId} />
  )
  return { edit, modal, ready: all.length > 0 && (securities as Row[]).length > 0 }
}
