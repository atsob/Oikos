import { useState } from 'react'
import { Button } from '@/components/ui'
import { LabelPicker } from '@/components/LabelPicker'
import { useEscapeKey } from '@/lib/uiHooks'

/** Put labels on the ticked transactions, or take them off. */
export function BatchLabels({ count, saving, onApply, onCancel }: { count: number; saving: boolean; onApply: (ids: number[], remove: boolean) => void; onCancel: () => void }) {
  const [ids, setIds] = useState<number[]>([])
  useEscapeKey(onCancel)
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onMouseDown={e => { if (e.target === e.currentTarget) onCancel() }}>
      <div role="dialog" aria-label="Labels" className="bg-white rounded-xl shadow-xl w-full max-w-md p-5 space-y-3">
        <h2 className="text-base font-semibold text-slate-800">Labels of {count} transaction{count === 1 ? '' : 's'}</h2>
        <LabelPicker value={ids} onChange={setIds} />
        <p className="text-xs text-slate-500">Adding keeps the labels they already have. Removing also takes the label off their single splits. Balances and categories stay as they are.</p>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" size="sm" onClick={onCancel}>Cancel</Button>
          <Button variant="secondary" size="sm" disabled={!ids.length || saving} onClick={() => onApply(ids, true)}>Remove</Button>
          <Button size="sm" disabled={!ids.length || saving} onClick={() => onApply(ids, false)}>Add</Button>
        </div>
      </div>
    </div>
  )
}
