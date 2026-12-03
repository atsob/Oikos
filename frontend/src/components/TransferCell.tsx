import { transferTooltip } from '@/lib/utils'

// The other account of a transfer with a coloured direction arrow, matching the Amount colours:
// red → for money sent to it, green ← for money received from it.
export function TransferArrow({ amount }: { amount: unknown }) {
  const incoming = Number(amount ?? 0) > 0
  return <span className={`font-semibold ${incoming ? 'text-green-700' : 'text-red-600'}`}>{incoming ? '←' : '→'}</span>
}

export function TransferText({ account, amount, locked }: { account: unknown; amount: unknown; locked?: boolean }) {
  if (account == null || account === '') return null
  return <span title={transferTooltip(account, amount)}>{locked ? '🔒 ' : ''}<TransferArrow amount={amount} /> {String(account)}</span>
}

export function TransferCell({ value, data }: { value?: string; data?: { amount?: number; external_transfer?: boolean } }) {
  return <TransferText account={value} amount={data?.amount} locked={data?.external_transfer} />
}
