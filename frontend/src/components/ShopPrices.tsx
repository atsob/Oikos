import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ExternalLink } from 'lucide-react'
import { Button, Card, CardBody, Input } from '@/components/ui'
import { reviewShopPrices, typeShopPrice, type InventoryItem } from '@/lib/api'
import { fmtCur, fmtDate } from '@/lib/utils'

// Home Inventory: the shop prices that wait for a decision, and the links to open yourself. Server side: database/inventory.py (Shop prices).

function LookUp({ item, onOpen, refresh }: { item: InventoryItem; onOpen: (i: InventoryItem) => void; refresh: () => Promise<unknown> }) {
  const [price, setPrice] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async (value: string | null) => {
    setBusy(true); setError(null)
    try { await typeShopPrice(item.id, value); await refresh() } catch (e) { setError(e instanceof Error ? e.message : 'Not saved') } finally { setBusy(false) }
  }
  return (
    <li className="py-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      <button type="button" className="text-blue-600 hover:underline text-left flex-1 basis-48" onClick={() => onOpen(item)}>{item.name}</button>
      <span className="text-slate-500 tabular-nums">{item.replacement_value != null ? fmtCur(item.replacement_value, item.currency) : 'No cost to replace'}</span>
      <a href={item.shop_link ?? undefined} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-blue-600 hover:underline"><ExternalLink size={13} /> Open the shop</a>
      <Input type="number" min={0} step="0.01" className="w-28" value={price} onChange={e => setPrice(e.target.value)} placeholder="Price now" aria-label={`Price of ${item.name} now`} />
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void save(price.trim() || null)}>{price.trim() ? 'Save' : 'No change'}</Button>
      {error && <span className="text-red-600 basis-full">{error}</span>}
    </li>
  )
}

export default function ShopPrices({ items, onOpen }: { items: InventoryItem[]; onOpen: (i: InventoryItem) => void }) {
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const owned = items.filter(i => i.status === 'owned')
  const found = owned.flatMap(item => item.prices.filter(p => p.status === 'new').map(p => ({ item, p })))
  const look = owned.filter(i => i.look_up)
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['inventory'] }), qc.invalidateQueries({ queryKey: ['triggered-alerts'] })])
  const review = async (ids: number[], use: boolean) => {
    setBusy(true); setError(null)
    try { await reviewShopPrices(ids, use); await refresh() } catch (e) { setError(e instanceof Error ? e.message : 'Not saved') } finally { setBusy(false) }
  }
  if (!found.length && !look.length) return null
  return (
    <Card><CardBody>
      {found.length > 0 && <>
        <div className="flex flex-wrap items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-700 mr-auto">New shop prices to review</h3>
          {found.length > 1 && <><Button size="sm" disabled={busy} onClick={() => void review(found.map(f => f.p.id), true)}>Use all {found.length}</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void review(found.map(f => f.p.id), false)}>Keep all old</Button></>}
        </div>
        <ul className="divide-y divide-slate-100">{found.map(({ item, p }) => (
          <li key={p.id} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
            <button type="button" className="text-blue-600 hover:underline text-left flex-1 basis-48" onClick={() => onOpen(item)}>{item.name}</button>
            <span className="tabular-nums">{item.replacement_value != null ? `${fmtCur(item.replacement_value, item.currency)} → ` : ''}<b>{fmtCur(p.price, p.currency)}</b></span>
            {item.shop_link && <a href={item.shop_link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-blue-600 hover:underline"><ExternalLink size={13} /> {item.shop ?? 'Shop'}</a>}
            <span className="text-xs text-slate-400">{fmtDate(p.date)}</span>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void review([p.id], true)}>Use</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void review([p.id], false)}>Keep old</Button>
          </li>))}</ul>
      </>}
      {look.length > 0 && <div className={found.length ? 'mt-4' : ''}>
        <h3 className="text-sm font-semibold text-slate-700">Prices to look up</h3>
        <p className="text-xs text-slate-400">Oikos cannot read these shops. Open the link and type the price you see.</p>
        <ul className="divide-y divide-slate-100">{look.map(i => <LookUp key={i.id} item={i} onOpen={onOpen} refresh={refresh} />)}</ul>
      </div>}
      {error && <p className="text-sm text-red-600 mt-2">{error}</p>}
    </CardBody></Card>
  )
}
