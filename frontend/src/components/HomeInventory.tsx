import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link2, Paperclip, Plus, X } from 'lucide-react'
import { Badge, Button, Card, CardBody, Input, Select, Spinner } from '@/components/ui'
import { Attachments } from '@/components/Attachments'
import { addAttachment, deleteInventoryItem, getInventory, saveInventoryItem, searchAllTransactions, type InventoryItem } from '@/lib/api'
import { useEscapeKey } from '@/lib/uiHooks'
import { fmtCur, fmtDate, fmtEur } from '@/lib/utils'

// Belongings for insurance and warranties, not part of net worth. Server side: database/inventory.py.
type Form = Record<'name' | 'item_type' | 'location' | 'purchase_date' | 'price' | 'currency' | 'replacement_value' | 'warranty_until' | 'serial_number' | 'status' | 'notes', string>
  & { transactions_id: number | null; linked: string | null }
const str = (v: unknown) => v == null ? '' : String(v)
const txLabel = (date: unknown, payee: unknown, amount: unknown, currency: unknown, account: unknown) =>
  `${fmtDate(str(date))} · ${str(payee) || 'Transaction'} · ${fmtCur(Number(amount), str(currency) || 'EUR')} (${str(account)})`

const formOf = (i: InventoryItem | null): Form => ({
  name: str(i?.name), item_type: str(i?.item_type), location: str(i?.location), purchase_date: str(i?.purchase_date), price: str(i?.price), currency: i?.currency ?? 'EUR',
  replacement_value: str(i?.replacement_value), warranty_until: str(i?.warranty_until), serial_number: str(i?.serial_number), status: i?.status ?? 'owned', notes: str(i?.notes),
  transactions_id: i?.transactions_id ?? null, linked: i?.transactions_id ? txLabel(i.tx_date, i.tx_payee, i.tx_amount, i.tx_currency, i.tx_account) : null,
})

function warranty(i: InventoryItem) {
  if (!i.warranty_until) return <span className="text-slate-400">—</span>
  const d = i.warranty_days ?? 0
  return <span className="whitespace-nowrap">{fmtDate(i.warranty_until)} {i.status === 'owned' && <Badge label={d < 0 ? 'Ended' : d <= 30 ? `${d} days left` : 'Covered'} variant={d < 0 ? 'gray' : d <= 30 ? 'yellow' : 'green'} />}</span>
}

function PurchaseSearch({ onPick }: { onPick: (r: Record<string, unknown>) => void }) {
  const [q, setQ] = useState('')
  const { data = [], isFetching } = useQuery({ queryKey: ['global-search', q.trim()], queryFn: () => searchAllTransactions(q.trim()), enabled: q.trim().length >= 2, staleTime: 30_000 })
  return (
    <div>
      <Input value={q} onChange={e => setQ(e.target.value)} placeholder="Find the purchase: shop, description, category…" aria-label="Find the purchase" />
      {q.trim().length >= 2 && (
        <div className="mt-1 max-h-40 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
          {(data as Record<string, unknown>[]).map(r => (
            <button key={String(r.id)} type="button" onClick={() => onPick(r)} className="block w-full text-left px-2 py-1.5 text-xs hover:bg-slate-50">
              {txLabel(r.date, r.payee || r.description, r.amount, r.currency, r.account_name)}
            </button>
          ))}
          {!(data as unknown[]).length && <p className="px-2 py-1.5 text-xs text-slate-400">{isFetching ? 'Searching…' : 'Nothing found.'}</p>}
        </div>
      )}
    </div>
  )
}

function ItemWindow({ item, statuses, rooms, types, onClose }: { item: InventoryItem | null; statuses: string[]; rooms: string[]; types: string[]; onClose: () => void }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [f, setF] = useState<Form>(() => formOf(item))
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEscapeKey(onClose)
  const set = (k: keyof Form, v: string) => setF(o => ({ ...o, [k]: v }))
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['inventory'] }), qc.invalidateQueries({ queryKey: ['triggered-alerts'] })])
  const field = (k: keyof Form, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="text-xs font-medium text-slate-500 block">{label}<Input className="mt-1 w-full font-normal" value={str(f[k])} onChange={e => set(k, e.target.value)} {...props} /></label>
  )
  const pick = (r: Record<string, unknown>) => setF(o => ({
    ...o, transactions_id: Number(r.id), linked: txLabel(r.date, r.payee || r.description, r.amount, r.currency, r.account_name),
    name: o.name || str(r.description || r.payee), purchase_date: o.purchase_date || str(r.date).slice(0, 10),
    ...(o.price ? {} : { price: String(Math.abs(Number(r.amount))), currency: str(r.currency) || 'EUR' }),
  }))
  const save = async () => {
    setSaving(true); setError(null)
    try {
      const { id } = await saveInventoryItem(f, item?.id)
      const refused: string[] = []
      for (const x of files) { try { await addAttachment('item', id, x) } catch (e) { refused.push(`${x.name}: ${e instanceof Error ? e.message : 'not attached'}`) } }
      if (refused.length) window.alert(`The item was saved, but not every file was attached.\n\n${refused.join('\n')}`)
      await refresh()
      onClose()
    } catch (e) { setError(e instanceof Error ? e.message : 'Not saved') } finally { setSaving(false) }
  }
  const remove = async () => {
    if (!item || !window.confirm(`Delete “${item.name}” and the files attached to it? This cannot be undone. The transaction it is linked to stays. If you no longer have it, you can change its status instead.`)) return
    await deleteInventoryItem(item.id)
    await refresh()
    onClose()
  }
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center sm:p-4">
      <div role="dialog" aria-label="Inventory item" className="bg-white rounded-t-xl sm:rounded-xl shadow-xl w-full max-w-2xl max-h-[92dvh] overflow-y-auto p-5 space-y-4">
        <div className="flex items-center justify-between"><h2 className="text-base font-semibold text-slate-800">{item ? 'Edit item' : 'New item'}</h2><button onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600"><X size={18} /></button></div>
        <div>
          <p className="text-xs font-medium text-slate-500 mb-1">Purchase transaction (optional)</p>
          {f.transactions_id ? (
            <div className="flex items-center gap-2 text-sm bg-slate-50 rounded-lg px-3 py-2">
              <Link2 size={14} className="text-blue-600 shrink-0" /><span className="truncate">{f.linked}</span>
              {item?.transactions_id === f.transactions_id && <button type="button" className="text-xs text-blue-600 hover:underline ml-auto" onClick={() => navigate(`/register?transactionId=${f.transactions_id}&from=report`)}>Open</button>}
              <button type="button" className={`text-xs text-slate-500 hover:underline ${item?.transactions_id === f.transactions_id ? '' : 'ml-auto'}`} onClick={() => setF(o => ({ ...o, transactions_id: null, linked: null }))}>Unlink</button>
            </div>
          ) : <PurchaseSearch onPick={pick} />}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">{field('name', 'Name *', { placeholder: 'e.g. Washing machine' })}</div>
          {field('location', 'Room or place', { list: 'inv-rooms' })}
          {field('item_type', 'Kind', { list: 'inv-types', placeholder: 'e.g. Appliances' })}
          {field('purchase_date', 'Bought on', { type: 'date' })}
          <div className="grid grid-cols-3 gap-2"><div className="col-span-2">{field('price', 'Price', { type: 'number', step: '0.01', min: 0 })}</div>{field('currency', 'Currency', { maxLength: 3 })}</div>
          {field('replacement_value', 'Cost to replace today', { type: 'number', step: '0.01', min: 0 })}
          {field('warranty_until', 'Warranty until', { type: 'date' })}
          {field('serial_number', 'Serial number')}
          <label className="text-xs font-medium text-slate-500 block">Status<Select className="mt-1 w-full" value={f.status} onChange={e => set('status', e.target.value)}>{statuses.map(s => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}</Select></label>
          <label className="text-xs font-medium text-slate-500 block sm:col-span-2">Notes<textarea className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-normal bg-transparent" rows={2} value={f.notes} onChange={e => set('notes', e.target.value)} /></label>
        </div>
        <datalist id="inv-rooms">{rooms.map(r => <option key={r} value={r} />)}</datalist>
        <datalist id="inv-types">{types.map(r => <option key={r} value={r} />)}</datalist>
        <Attachments owner="item" id={item?.id} pending={files} onPending={setFiles} title="Files of this item" onChanged={() => void refresh()} />
        {item?.transactions_id && f.transactions_id === item.transactions_id && <Attachments owner="transaction" id={item.transactions_id} readOnly title="Receipts of the purchase transaction" />}
        {error && <p className="text-sm text-red-600">{error}</p>}
        <div className="flex items-center gap-2 pt-1">
          {item && <Button variant="destructive" size="sm" onClick={() => void remove()}>Delete</Button>}
          <Button variant="secondary" size="sm" className="ml-auto" onClick={onClose}>Cancel</Button>
          <Button size="sm" disabled={saving || !f.name.trim()} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</Button>
        </div>
      </div>
    </div>
  )
}

const TH = 'px-3 py-2 text-left', TD = 'px-3 py-2'

export default function HomeInventory() {
  const { data, isLoading } = useQuery({ queryKey: ['inventory'], queryFn: getInventory })
  const [q, setQ] = useState('')
  const [room, setRoom] = useState('')
  const [gone, setGone] = useState(false)
  const [open, setOpen] = useState<InventoryItem | 'new' | null>(null)
  const items = useMemo(() => data?.items ?? [], [data])
  const rooms = useMemo(() => [...new Set(items.map(i => i.location).filter(v => v != null))].sort(), [items])
  const types = useMemo(() => [...new Set(items.map(i => i.item_type).filter(v => v != null))].sort(), [items])
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const s = q.trim().toLowerCase()
  const shown = items.filter(i => (gone || i.status === 'owned') && (!room || i.location === room)
    && (!s || [i.name, i.item_type, i.location, i.serial_number, i.notes, i.tx_payee].some(v => v?.toLowerCase().includes(s))))
  const owned = shown.filter(i => i.status === 'owned')
  const paid = owned.reduce((t, i) => t + (i.price_eur ?? 0), 0)
  const replace = owned.reduce((t, i) => t + (i.replacement_eur ?? i.price_eur ?? 0), 0)
  const covered = owned.filter(i => (i.warranty_days ?? -1) >= 0)
  const soon = covered.filter(i => (i.warranty_days ?? 0) <= 30).length
  const noReceipt = owned.filter(i => !i.files).length
  const tiles = [
    { label: 'Items', value: String(owned.length), sub: gone ? `${shown.length - owned.length} no longer owned, not counted` : '' },
    { label: 'Paid', value: fmtEur(paid), sub: 'at the latest rates' },
    { label: 'Cost to replace', value: fmtEur(replace), sub: 'the price paid where you gave none' },
    { label: 'Under warranty', value: String(covered.length), sub: soon ? `${soon} ending within 30 days` : '' },
    { label: 'Without a receipt', value: String(noReceipt), sub: '' },
  ]
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Input className="w-56" value={q} onChange={e => setQ(e.target.value)} placeholder="Search…" aria-label="Search the inventory" />
        <Select className="w-44" value={room} onChange={e => setRoom(e.target.value)} aria-label="Room"><option value="">Every room</option>{rooms.map(r => <option key={r}>{r}</option>)}</Select>
        <label className="flex items-center gap-1.5 text-sm text-slate-500"><input type="checkbox" checked={gone} onChange={e => setGone(e.target.checked)} /> Show items no longer owned</label>
        <Button size="sm" className="ml-auto" onClick={() => setOpen('new')}><Plus size={13} /> New item</Button>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {tiles.map(t => <div key={t.label} className="bg-slate-50 rounded-lg p-3"><p className="text-xs text-slate-500 mb-1">{t.label}</p><p className="text-sm font-bold tabular-nums">{t.value}</p>{t.sub && <p className="text-xs text-slate-400 mt-0.5">{t.sub}</p>}</div>)}
      </div>
      <Card><CardBody>
        {!shown.length ? <p className="text-sm text-slate-500 text-center py-8">{items.length ? 'Nothing matches.' : 'Nothing here yet. Add what you would have to claim for or repair: appliances, electronics, furniture, jewellery.'}</p> : (
          <div className="overflow-x-auto" data-sheet="Home inventory">
            <table data-cards className="w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide"><tr>
                <th className={TH}>Item</th><th className={TH}>Room</th><th className={TH}>Kind</th><th className={TH}>Bought</th><th className="px-3 py-2 text-right">Price</th>
                <th className="px-3 py-2 text-right">To replace</th><th className={TH}>Warranty</th><th className={TH}>Serial number</th><th className={TH}>Receipt</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {shown.map(i => (
                  <tr key={i.id} onClick={() => setOpen(i)} className={`cursor-pointer hover:bg-slate-50 ${i.status === 'owned' ? '' : 'text-slate-400'}`}>
                    <td className={TD}><button className="font-medium text-blue-600 hover:underline text-left">{i.name}</button>{i.status !== 'owned' && <span className="text-xs"> ({i.status})</span>}</td>
                    <td className={TD}>{i.location ?? ''}</td><td className={TD}>{i.item_type ?? ''}</td>
                    <td className={`${TD} whitespace-nowrap`}>{i.purchase_date ? fmtDate(i.purchase_date) : ''}{i.transactions_id && <span title="Linked to its transaction"><Link2 size={12} className="inline ml-1 text-slate-400" /></span>}</td>
                    <td className={`${TD} text-right tabular-nums`}>{i.price != null ? fmtCur(i.price, i.currency) : '—'}</td>
                    <td className={`${TD} text-right tabular-nums`}>{i.replacement_value != null ? fmtCur(i.replacement_value, i.currency) : '—'}</td>
                    <td className={TD}>{warranty(i)}</td><td className={`${TD} text-xs`}>{i.serial_number ?? ''}</td>
                    <td className={TD}>{i.files ? <span className="inline-flex items-center gap-1"><Paperclip size={12} />{i.files}</span> : <span className="text-slate-400">None</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-slate-400 mt-2">A record for insurance and repairs. It is not counted in your net worth.</p>
      </CardBody></Card>
      {open && <ItemWindow item={open === 'new' ? null : open} statuses={data?.statuses ?? ['owned']} rooms={rooms} types={types} onClose={() => setOpen(null)} />}
    </div>
  )
}
