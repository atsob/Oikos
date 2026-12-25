import type { InvFormData } from '@/components/InvTransactionModal'
import { api, invalidatePnl } from '@/lib/api'
import { todayLocal } from '@/lib/utils'

export const ACTIONS = [
  'Buy', 'Sell', 'Dividend', 'Reinvest', 'Split',
  'ShrIn', 'ShrOut', 'IntInc', 'CashIn', 'CashOut',
  'Grant', 'Vest', 'Exercise', 'Expire', 'MiscExp', 'MiscInc', 'RtrnCap',
]

export const INSTRUMENT_TYPES = [
  '', 'Stock', 'ETF', 'Bond', 'CFD', 'CEF', 'CFDOnETF', 'CFDOnStock',
  'CFDOnIndex', 'CFDOnFutures', 'CFDOnFund', 'Fund', 'Option', 'FX Spot', 'Other',
]

export const CASH_ACTIONS = new Set(['Buy', 'Sell', 'Dividend', 'IntInc', 'RtrnCap', 'MiscExp', 'MiscInc', 'CashOut', 'CashIn'])

export const emptyInvForm = (): InvFormData => ({
  accounts_id: '',
  securities_id: '',
  date: todayLocal(),
  action: 'Buy',
  quantity: '',
  price_per_share: '',
  commission: '',
  fx_rate: '1',
  total_amount_acccur: '',
  total_amount_seccur: '',
  tax_amount: '',
  instrument_type: '',
  description: '',
  cash_account_id: '',
})

/** A copy to save as a new transaction, dated today (without the id, the form saves a new one). */
export const duplicateInvForm = (form: InvFormData): InvFormData => ({ ...form, date: todayLocal() })

export const createInvestment = (data: Record<string, unknown>) =>
  api.post('/investments/transactions', data).then(r => { invalidatePnl(); return r.data })

export const updateInvestment = (id: number, data: Record<string, unknown>) =>
  api.put(`/investments/transactions/${id}`, data).then(r => { invalidatePnl(); return r.data })

export const deleteInvestment = (id: number) =>
  api.delete(`/investments/transactions/${id}`).then(r => { invalidatePnl(); return r.data })
