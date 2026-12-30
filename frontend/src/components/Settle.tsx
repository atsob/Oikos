import { useState } from 'react'
import { Button, Input, Select } from '@/components/ui'
import { fmtCur } from '@/lib/utils'
import { settleReasons, type Settlement } from '@/lib/settle'

// Closing what is still open, a series that stopped or a debt: what is left of it and, if the user likes, how it was settled.

export function SettleForm({ left, count, each, currency, incoming, action, busy, onDone, onCancel }: {
  left: number; count?: number; each?: number; currency: string; incoming: boolean; action: string; busy: boolean
  onDone: (s: Settlement) => void; onCancel: () => void
}) {
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  return (
    <div className="space-y-2 text-xs text-slate-600">
      <p><b>{fmtCur(left, currency)}</b> {incoming ? 'not repaid' : 'not paid'}{count && count > 1 && each ? ` (${count} × ${fmtCur(each, currency)})` : ''}. How was it settled? You can leave this empty.</p>
      <div className="flex items-center gap-2 flex-wrap">
        <Select aria-label="How it was settled" className="w-56 py-1" value={reason} onChange={e => setReason(e.target.value)}>
          <option value="">Not said</option>
          {settleReasons(incoming).map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
        </Select>
        <Input aria-label="Note" className="w-56 py-1" maxLength={500} placeholder="Note, e.g. cash on his birthday" value={note} onChange={e => setNote(e.target.value)} />
        <Button size="sm" disabled={busy} onClick={() => onDone({ reason: reason || null, note: note.trim() || null })}>{action}</Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}
