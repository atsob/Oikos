import type { ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { TxModal } from '@/components/TxModal'
import { getAccounts, getCategories, getPayees, getTransactionById } from '@/lib/api'
import { useTxModal } from '@/lib/txModal'

/** The Cash Register's edit form over a list of transactions: `edit(id)` opens it, `modal` is where it shows. `changed` are the queries to read again after a save or delete. */
export function useEditTx(changed: string[], onSaved?: () => void) {
  const qc = useQueryClient()
  const refresh = () => { for (const k of changed) void qc.invalidateQueries({ queryKey: [k] }); onSaved?.() }
  const { data: payees = [] } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: categories = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const tx = useTxModal({ onSaved: refresh })
  const { openEdit } = tx
  const edit = async (id: number) => {
    const t = await getTransactionById(id)
    await openEdit({ ...t, accounts_id_target: t.transfer_account_id }, Number(t.accounts_id))
  }
  const added = (key: string) => (x: object) => qc.setQueryData([key], (old: object[] | undefined) => [...(old ?? []), x])
  const open = tx.modalOpen && !!tx.form
  const modal: ReactNode = tx.modalOpen && tx.form && (
    <TxModal {...tx} form={tx.form} onFormChange={tx.setForm} onSplitsChange={tx.setSplits} payees={payees} categories={categories} accounts={accounts}
      onSave={tx.handleSave} onDelete={tx.form.id ? tx.handleDelete : undefined} onDuplicate={tx.form.id ? tx.duplicate : undefined} onClose={tx.close}
      onPayeeCreated={added('payees')} onCategoryCreated={added('categories')} error={tx.saveError} />
  )
  return { edit, open, modal, refresh }
}
