import { api } from './api'
import { fmtCur, fmtDate, fmtNum, fmtQty } from './utils'

// The change history (database/change_log.py): what was changed, by whom, and undoing it; and recovering rows from a backup (database/recover.py).

export type RowInfo = { date?: string; account?: string; accounts_id?: number; currency?: string; what: string; amount?: string | null; quantity?: string | null }
export type FieldChange = { field: string; before: unknown; after: unknown }
export type ChangedRow = RowInfo & { table: 'transactions' | 'investments'; op: 'added' | 'deleted' | 'changed'; fields: FieldChange[]; categories?: string }
export type Effect = {
  balances: { accounts_id?: number; account: string; currency: string; before: string; after: string }[]
  holdings: { account: string; security: string; before: string; after: string }[]
  notes: string[]
}
export type ChangeAction = {
  id: string; cursor: number; at: string; user: string | null; source: string; kind: 'undo' | 'redo' | null; undone_at: string | null
  text: string; too_big?: boolean; examples: RowInfo[]; more?: number; accounts: string[]
}
export type ActionDetail = { id: string; rows: ChangedRow[]; more: number; undone_at: string | null; conflicts: string[]; effect: Effect | null }
export type ChangeNotice = { id: string; text: string; only_added: boolean; kind: 'undo' | 'redo' | null }

export const getChanges = (p: { account_id?: number; search?: string; before?: number }): Promise<{ actions: ChangeAction[]; next: number | null; days: number }> =>
  api.get('/history/actions', { params: p }).then(r => r.data)
export const getChange = (id: string): Promise<ActionDetail> => api.get(`/history/actions/${id}`).then(r => r.data)
export const undoChange = (id: string): Promise<Effect & { text: string }> => api.post(`/history/actions/${id}/undo`).then(r => r.data)

export type RecoverStatus = { state: 'none' | 'loading' | 'ready' | 'error'; message?: string; filename?: string; backup_time?: string; transactions?: number; investments?: number }
export type RecoverRow = RowInfo & { id: number; op: 'deleted' | 'changed'; transfer: boolean; fields: FieldChange[]; categories?: string | null; other_account?: string | null }
export type RecoverPreview = Effect & { rows: (RowInfo & { table: string; op: string; chosen: boolean })[]; token: string; saved: boolean }
export type RecoverFilter = { kind: 'transactions' | 'investments'; account_id?: number; date_from?: string; date_to?: string; search?: string; status_changes?: boolean }

export const recoverStatus = (): Promise<RecoverStatus> => api.get('/history/backup/status').then(r => r.data)
export const recoverLoad = (filename: string): Promise<RecoverStatus> => api.post('/history/backup/load', { filename }).then(r => r.data)
export const recoverClose = (): Promise<RecoverStatus> => api.delete('/history/backup').then(r => r.data)
export const recoverRows = (f: RecoverFilter): Promise<{ rows: RecoverRow[]; total: number; deleted: number; changed: number }> =>
  api.get('/history/backup/rows', { params: f }).then(r => r.data)
export const recoverRestore = (b: { transactions: number[]; investments: number[]; token?: string }): Promise<RecoverPreview> =>
  api.post('/history/backup/restore', b).then(r => r.data)

// What a refused undo or recovery says: the reasons, one per line.
export function conflictsOf(e: unknown): string[] {
  const d = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  if (d && typeof d === 'object' && 'conflicts' in d) return (d as { conflicts: string[] }).conflicts
  return [typeof d === 'string' ? d : e instanceof Error ? e.message : 'It failed']
}

// A value of a changed field, as the rest of the app writes it.
export function valueText(field: string, v: unknown): string {
  if (v == null || v === '') return '—'
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (field === 'Date') return fmtDate(String(v))
  if (field !== 'Description' && field !== 'Categories' && /^-?\d+(\.\d+)?$/.test(String(v))) return /Amount|Total|Tax|Commission|cash/.test(field) ? fmtNum(Number(v)) : fmtQty(Number(v))
  return String(v)
}

const money = (v: string | null | undefined, cur?: string) => v == null ? '' : fmtCur(Number(v), cur)
export const moneyText = money

// The question before deleting: what goes along with the rows (a transfer's other side, a trade's cash leg) and the balances after.
export async function confirmDelete(kind: 'transactions' | 'investments', ids: number[]): Promise<boolean> {
  const word = kind === 'investments' ? 'investment transaction' : 'transaction'
  let text = ids.length === 1 ? `Delete this ${word}?` : `Delete ${ids.length} ${word}s?`
  try {
    const p: { also: RowInfo[]; balances: Effect['balances'] } = (await api.post(kind === 'investments' ? '/investments/transactions/delete-preview' : '/register/transactions/delete-preview', { ids })).data
    if (p.also.length) {
      text += kind === 'investments' ? '\n\nThis also deletes the linked cash transaction:' : '\n\nThis also deletes the other side of the transfer:'
      text += p.also.slice(0, 5).map(r => `\n• ${r.account}: ${money(r.amount, r.currency)}`).join('')
      if (p.also.length > 5) text += `\n• and ${p.also.length - 5} more`
    }
    if (p.balances.length) {
      text += '\n\nBalance after:' + p.balances.slice(0, 6).map(b => `\n• ${b.account}: ${money(b.before, b.currency)} → ${money(b.after, b.currency)}`).join('')
      if (p.balances.length > 6) text += `\n• and ${p.balances.length - 6} more accounts`
    }
  } catch { /* the plain question then */ }
  return window.confirm(text + '\n\nYou can undo it afterwards.')
}
