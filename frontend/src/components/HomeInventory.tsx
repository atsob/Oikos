import { useCallback, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Link2, Paperclip, Plus, X } from 'lucide-react'
import type { ColDef, GridApi, RowClassRules } from 'ag-grid-community'
import AppGrid from '@/components/AppGrid'
import Notice from '@/components/Notice'
import { Badge, Button, Card, CardBody, ColumnsMenu, CopyToExcelButton, Input, Select, Spinner } from '@/components/ui'
import { Attachments } from '@/components/Attachments'
import { ReadDocument } from '@/components/ReadDocument'
import ShopPrices from '@/components/ShopPrices'
import { addAttachment, deleteInventoryItem, getInventory, getPurchasePlan, readShopPrice, saveInventoryItem, searchAllTransactions, type DocumentRead, type InventoryItem, type PurchasePlan } from '@/lib/api'
import { useGridApi, useGridColumnState, useGridFilterState, useGridScrollState } from '@/lib/hooks'
import { AG_GRID_COLUMN_TYPES, useEscapeKey } from '@/lib/uiHooks'
import { usePhone } from '@/lib/useMedia'
import { fmtCur, fmtDate, fmtEur } from '@/lib/utils'

// Belongings for insurance and warranties, not part of net worth. Server side: database/inventory.py.
type Form = Record<'name' | 'item_type' | 'location' | 'room' | 'purchase_date' | 'price' | 'currency' | 'replacement_value' | 'warranty_until' | 'serial_number' | 'status' | 'notes' | 'shop_link', string>
  & { transactions_id: number | null; linked: string | null }
const str = (v: unknown) => v == null ? '' : String(v)
const txLabel = (date: unknown, payee: unknown, amount: unknown, currency: unknown, account: unknown) =>
  `${fmtDate(str(date))} · ${str(payee) || 'Transaction'} · ${fmtCur(Number(amount), str(currency) || 'EUR')} (${str(account)})`

const formOf = (i: InventoryItem | null): Form => ({
  name: str(i?.name), item_type: str(i?.item_type), location: str(i?.location), room: str(i?.room), purchase_date: str(i?.purchase_date), price: str(i?.price), currency: i?.currency ?? 'EUR',
  replacement_value: str(i?.replacement_value), warranty_until: str(i?.warranty_until), serial_number: str(i?.serial_number), status: i?.status ?? 'owned', notes: str(i?.notes), shop_link: str(i?.shop_link),
  transactions_id: i?.transactions_id ?? null, linked: i?.transactions_id ? txLabel(i.tx_date, i.tx_payee, i.tx_amount, i.tx_currency, i.tx_account) : null,
})

const names = (items: InventoryItem[], k: 'location' | 'room' | 'item_type') => [...new Set(items.map(i => i[k]).filter(v => v != null))].sort((a, b) => a.localeCompare(b))
const NO_PLACE = ' '            // the choice for items without a property: names are saved trimmed, so none is a space

function warranty(i: InventoryItem) {
  if (!i.warranty_until) return <span className="text-slate-400">—</span>
  const d = i.warranty_days ?? 0
  return <span><span className="whitespace-nowrap">{fmtDate(i.warranty_until)}</span> {i.status === 'owned' && <Badge label={d < 0 ? 'Ended' : d <= 30 ? `${d} days left` : 'Covered'} variant={d < 0 ? 'gray' : d <= 30 ? 'yellow' : 'green'} />}</span>
}

const planQuery = (txId: number) => ({ queryKey: ['inventory-plan', txId], queryFn: () => getPurchasePlan(txId), staleTime: 30_000 })
const planText = (p: PurchasePlan) => `${p.equal ? `${p.count} × ${fmtCur(p.each, p.currency)} =` : `${p.count} instalments,`} ${fmtCur(p.total, p.currency)}${p.equal ? '' : ' in all'}`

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

function DocumentItems({ doc, busy, onUse, onAll }: { doc: DocumentRead; busy: boolean; onUse: (i: DocumentRead['items'][number]) => void; onAll: (i: DocumentRead['items']) => void }) {
  const [on, setOn] = useState(() => new Set(doc.items.map((_, n) => n)))
  if (!doc.items.length) return <p className="text-xs text-slate-600">No products were found in it. Fill in the item yourself; the file can be attached below.</p>
  const flip = (n: number) => setOn(o => { const s = new Set(o); if (!s.delete(n)) s.add(n); return s })
  return (
    <div className="space-y-1.5">
      {doc.items.map((i, n) => (
        <div key={n} className="flex items-center gap-2">
          {doc.items.length > 1 && <input type="checkbox" checked={on.has(n)} onChange={() => flip(n)} aria-label={i.name} />}
          <span className="flex-1 min-w-0">{i.quantity > 1 ? `${i.quantity} × ` : ''}{i.name}</span>
          <span className="tabular-nums text-slate-600">{i.price != null ? fmtCur(i.price, doc.currency) : 'no price'}</span>
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => onUse(i)}>Use</Button>
        </div>
      ))}
      {doc.items.length > 1 && <Button type="button" size="sm" disabled={busy || !on.size} onClick={() => onAll(doc.items.filter((_, n) => on.has(n)))}>{busy ? 'Saving…' : `Save ${on.size} as separate items`}</Button>}
    </div>
  )
}

function ItemWindow({ item, items, statuses, onClose }: { item: InventoryItem | null; items: InventoryItem[]; statuses: string[]; onClose: () => void }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [f, setF] = useState<Form>(() => formOf(item))
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  useEscapeKey(onClose)
  const live = items.find(i => i.id === item?.id)       // as last read from the server: `item` is as it was when the window opened
  const place = f.location.trim()
  const known = items.some(i => i.location === place)
  const rooms = names(known ? items.filter(i => i.location === place) : items, 'room')      // only the rooms of the property chosen, when it has items already
  const set = (k: keyof Form, v: string) => setF(o => ({ ...o, [k]: v }))
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['inventory'] }), qc.invalidateQueries({ queryKey: ['triggered-alerts'] })])
  const field = (k: keyof Form, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="text-xs font-medium text-slate-500 block">{label}<Input className="mt-1 w-full font-normal" value={str(f[k])} onChange={e => set(k, e.target.value)} {...props} /></label>
  )
  const { data: plan } = useQuery({ ...planQuery(f.transactions_id ?? 0), enabled: f.transactions_id != null })
  // Paid in instalments: the price of them all and the date of the first, not those of the one picked
  const pick = async (r: Record<string, unknown>) => {
    const id = Number(r.id)
    setF(o => ({ ...o, transactions_id: id, linked: txLabel(r.date, r.payee || r.description, r.amount, r.currency, r.account_name) }))
    const p = await qc.fetchQuery(planQuery(id)).catch(() => null)
    setF(o => o.transactions_id !== id ? o : {
      ...o, name: o.name || p?.name || str(r.description || r.payee), purchase_date: o.purchase_date || p?.first_date || str(r.date).slice(0, 10),
      ...(o.price ? {} : { price: String(p?.total ?? Math.abs(Number(r.amount))), currency: p?.currency ?? (str(r.currency) || 'EUR') }),
    })
  }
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
  const fromDocument = (d: DocumentRead, i: DocumentRead['items'][number]) => ({
    name: i.quantity > 1 ? `${i.name} (${i.quantity})` : i.name, purchase_date: d.date ?? '', price: i.price != null ? String(i.price) : '', currency: d.currency,
    notes: [d.shop, d.number && `no. ${d.number}`].filter(Boolean).join(', '),
  })
  // Several products of one order: each becomes an item of its own, linked to the payment when there is exactly one
  const addAll = async (d: DocumentRead, chosen: DocumentRead['items'], docFiles: File[]) => {
    setSaving(true); setError(null)
    try {
      for (const i of chosen) {
        const { id } = await saveInventoryItem({ ...f, ...fromDocument(d, i), transactions_id: d.already.length === 1 ? d.already[0].id : null })
        for (const x of docFiles) await addAttachment('item', id, x)
      }
      onClose()
    } catch (e) { setError(e instanceof Error ? e.message : 'Not everything was saved') } finally { setSaving(false); await refresh() }
  }
  const readPrice = async () => {
    if (!item) return
    setReading(true); setError(null)
    try { await readShopPrice(item.id); await refresh() } catch (e) { setError(e instanceof Error ? e.message : 'The price could not be read') } finally { setReading(false) }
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
        {!item && <ReadDocument>{(d, docFiles, done) => <DocumentItems doc={d} busy={saving} onUse={i => {
          const t = d.already.length === 1 ? d.already[0] : null
          setF(o => ({ ...o, ...fromDocument(d, i), ...(t && !o.transactions_id ? { transactions_id: t.id, linked: txLabel(t.date, t.payee || t.description, t.amount, d.currency, t.account) } : {}) }))
          setFiles(o => [...o, ...docFiles]); done()
        }} onAll={chosen => void addAll(d, chosen, docFiles)} />}</ReadDocument>}
        <div>
          <p className="text-xs font-medium text-slate-500 mb-1">Purchase transaction (optional)</p>
          {f.transactions_id ? (
            <div className="flex items-center gap-2 text-sm bg-slate-50 rounded-lg px-3 py-2">
              <Link2 size={14} className="text-blue-600 shrink-0" /><span className="truncate">{f.linked}</span>
              {item?.transactions_id === f.transactions_id && <button type="button" className="text-xs text-blue-600 hover:underline ml-auto" onClick={() => navigate(`/register?transactionId=${f.transactions_id}&from=report`)}>Open</button>}
              <button type="button" className={`text-xs text-slate-500 hover:underline ${item?.transactions_id === f.transactions_id ? '' : 'ml-auto'}`} onClick={() => setF(o => ({ ...o, transactions_id: null, linked: null }))}>Unlink</button>
            </div>
          ) : <PurchaseSearch onPick={r => void pick(r)} />}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">{field('name', 'Name *', { placeholder: 'e.g. Washing machine' })}</div>
          {field('location', 'Property', { list: 'inv-places', placeholder: 'e.g. Home' })}
          {field('room', 'Room', { list: 'inv-rooms', placeholder: 'e.g. Kitchen' })}
          {field('item_type', 'Kind', { list: 'inv-types', placeholder: 'e.g. Appliances' })}
          {field('purchase_date', 'Bought on', { type: 'date' })}
          <div>
            <div className="grid grid-cols-3 gap-2"><div className="col-span-2">{field('price', 'Price', { type: 'number', step: '0.01', min: 0 })}</div>{field('currency', 'Currency', { maxLength: 3 })}</div>
            {plan && f.transactions_id != null && (
              <p className="mt-1 text-xs text-slate-500">
                Paid in instalments: {planText(plan)}{plan.missing > 0 && `. ${plan.missing} of them ${plan.missing === 1 ? 'is' : 'are'} not in Oikos, counted at ${fmtCur(plan.each, plan.currency)}`}
                {' '}{(Number(f.price) !== plan.total || f.currency !== plan.currency) && <button type="button" className="whitespace-nowrap text-blue-600 hover:underline" onClick={() => setF(o => ({ ...o, price: String(plan.total), currency: plan.currency }))}>Use as price</button>}
              </p>)}
          </div>
          {field('replacement_value', 'Cost to replace today', { type: 'number', step: '0.01', min: 0 })}
          {field('warranty_until', 'Warranty until', { type: 'date' })}
          {field('serial_number', 'Serial number')}
          <label className="text-xs font-medium text-slate-500 block">Status<Select className="mt-1 w-full" value={f.status} onChange={e => set('status', e.target.value)}>{statuses.map(s => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}</Select></label>
          <label className="text-xs font-medium text-slate-500 block sm:col-span-2">Notes<textarea className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-normal bg-transparent" rows={2} value={f.notes} onChange={e => set('notes', e.target.value)} /></label>
        </div>
        <div className="space-y-1.5">
          <div className="flex items-end gap-2">
            <div className="flex-1 min-w-0">{field('shop_link', 'Link to a shop that sells it (optional)', { placeholder: 'https://', inputMode: 'url' })}</div>
            {live?.shop_link && f.shop_link === live.shop_link && <a href={live.shop_link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm text-blue-600 hover:underline pb-1.5"><ExternalLink size={14} /> Open</a>}
            {live?.shop && f.shop_link === live.shop_link && <Button type="button" size="sm" variant="secondary" disabled={reading} onClick={() => void readPrice()}>{reading ? 'Reading…' : 'Read the price'}</Button>}
          </div>
          <p className="text-xs text-slate-400">{live?.shop ? `Oikos reads the price at ${live.shop} once a month and asks before it changes the cost to replace.` : 'For the cost to replace. Oikos reads the price itself at Plaisio; for other shops it reminds you to open the link and look.'}</p>
          {live?.price_problem && <Notice>{live.price_problem}</Notice>}
          {!!live?.prices.length && <ul className="text-xs text-slate-600 space-y-0.5">{live.prices.slice(0, 6).map(p => (
            <li key={p.id}>{fmtDate(p.date)}: {fmtCur(p.price, p.currency)}{p.status === 'new' ? ', to review above the list' : p.status === 'kept' ? ', not used' : p.old != null && p.old !== p.price ? `, was ${fmtCur(p.old, p.currency)}` : ''}</li>))}</ul>}
        </div>
        <datalist id="inv-places">{names(items, 'location').map(r => <option key={r} value={r} />)}</datalist>
        <datalist id="inv-rooms">{rooms.map(r => <option key={r} value={r} />)}</datalist>
        <datalist id="inv-types">{names(items, 'item_type').map(r => <option key={r} value={r} />)}</datalist>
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

type Item = InventoryItem
type Col = ColDef<Item>
const sortText = (a: unknown, b: unknown) => str(a).localeCompare(str(b), undefined, { sensitivity: 'base', numeric: true })
// Amounts sort by their value in euro, since items can be in different currencies
const byEur = (k: 'price_eur' | 'replacement_eur'): Col['comparator'] => (_a, _b, x, y) => (x.data?.[k] ?? -1) - (y.data?.[k] ?? -1)
const TEXT: Col = { filter: 'agTextColumnFilter', comparator: sortText }
const WRAP: Col = { wrapText: true, autoHeight: true, cellStyle: { lineHeight: '1.35', paddingTop: '11px', paddingBottom: '9px', wordBreak: 'normal' } }
const DAY: Col = { cellDataType: 'dateString', filter: 'agDateColumnFilter', valueFormatter: p => p.value ? fmtDate(str(p.value)) : '—' }

const DEFAULT_COL: Col = { resizable: true, sortable: true, filter: true }
const ROW_CLASSES: RowClassRules<Item> = { 'cursor-pointer': () => true, 'opacity-60': p => p.data?.status !== 'owned' }

function columns(open: (i: Item) => void): Col[] {
  return [
    { colId: 'name', headerName: 'Item', ...TEXT, ...WRAP, sort: 'asc', flex: 2, minWidth: 150,
      valueGetter: p => p.data ? p.data.name + (p.data.status === 'owned' ? '' : ` (${p.data.status})`) : '',
      cellRenderer: ({ value, data }: { value: string; data: Item }) => <button className="font-medium text-blue-600 hover:underline text-left" onClick={() => open(data)}>{value}</button> },
    { field: 'location', headerName: 'Property', ...TEXT, ...WRAP, flex: 1, minWidth: 96 },
    { field: 'room', headerName: 'Room', ...TEXT, ...WRAP, flex: 1, minWidth: 90 },
    { field: 'item_type', headerName: 'Kind', ...TEXT, ...WRAP, flex: 1, minWidth: 94 },
    { field: 'purchase_date', headerName: 'Bought', ...DAY, width: 118,
      cellRenderer: ({ valueFormatted, data }: { valueFormatted: string; data: Item }) => <span className="whitespace-nowrap">{valueFormatted}{data.transactions_id && <span title="Linked to its transaction"><Link2 size={12} className="inline ml-1 text-slate-400" /></span>}</span> },
    { field: 'price', headerName: 'Price', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 96, comparator: byEur('price_eur'), valueFormatter: p => p.value != null ? fmtCur(p.value, p.data?.currency ?? 'EUR') : '—' },
    { field: 'replacement_value', headerName: 'To replace', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 108, comparator: byEur('replacement_eur'), valueFormatter: p => p.value != null ? fmtCur(p.value, p.data?.currency ?? 'EUR') : '—' },
    { field: 'warranty_until', headerName: 'Warranty', ...DAY, ...WRAP, width: 156, cellRenderer: ({ data }: { data: Item }) => warranty(data) },
    { field: 'serial_number', headerName: 'Serial number', ...TEXT, width: 118, tooltipField: 'serial_number' },
    { field: 'files', headerName: 'Receipt', width: 92, valueFormatter: p => p.value ? str(p.value) : 'None', filter: 'agNumberColumnFilter',
      filterParams: { maxNumConditions: 1, filterOptions: ['empty',
        { displayKey: 'with', displayName: 'With a receipt', numberOfInputs: 0, predicate: (_: unknown[], v: number | null) => !!v },
        { displayKey: 'without', displayName: 'Without a receipt', numberOfInputs: 0, predicate: (_: unknown[], v: number | null) => !v }] },
      cellRenderer: ({ value }: { value: number }) => value ? <span className="inline-flex items-center gap-1"><Paperclip size={12} />{value}</span> : <span className="text-slate-400">None</span> },
    { field: 'status', headerName: 'Status', ...TEXT, width: 120, hide: true },
    { field: 'shop_link', headerName: 'Shop link', ...TEXT, width: 180, hide: true, tooltipField: 'shop_link' },
    { field: 'notes', headerName: 'Notes', ...TEXT, width: 260, hide: true, tooltipField: 'notes' },
  ]
}

export default function HomeInventory() {
  const { data, isLoading } = useQuery({ queryKey: ['inventory'], queryFn: getInventory })
  const [q, setQ] = useState('')
  const [place, setPlace] = useState('')
  const [room, setRoom] = useState('')
  const [kind, setKind] = useState('')
  const [gone, setGone] = useState(false)
  const [open, setOpen] = useState<InventoryItem | 'new' | null>(null)
  const phone = usePhone()                    // there the list is cards, without column filters
  const colDefs = useMemo(() => columns(setOpen), [])
  const gridCols = useGridColumnState('home-inventory-places', colDefs)      // a new key when Property and Room became two columns: a layout kept from before would put Room last
  const gridScroll = useGridScrollState('home-inventory')
  const gridFilter = useGridFilterState('home-inventory')
  const { gridApi, onGridReady } = useGridApi(api => { if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel) })
  const [kept, setKept] = useState<Set<number> | null>(null)      // what the column filters leave, for the tiles
  const onModelUpdated = useCallback((e: { api: GridApi<Item> }) => {
    const ids = new Set<number>()
    e.api.forEachNodeAfterFilter(n => { if (n.data) ids.add(n.data.id) })
    setKept(old => old && old.size === ids.size && [...ids].every(id => old.has(id)) ? old : ids)      // a new Set each time would redraw the grid without end
  }, [])
  const items = useMemo(() => data?.items ?? [], [data])
  const places = useMemo(() => names(items, 'location'), [items])
  const at = useCallback((i: Item) => !place || (place === NO_PLACE ? !i.location : i.location === place), [place])
  const rooms = useMemo(() => names(items.filter(at), 'room'), [items, at])
  const types = useMemo(() => names(items, 'item_type'), [items])
  const rows = useMemo(() => {
    const s = q.trim().toLowerCase()
    return items.filter(i => (gone || i.status === 'owned') && at(i) && (!room || i.room === room) && (!kind || i.item_type === kind)
      && (!s || [i.name, i.item_type, i.location, i.room, i.serial_number, i.notes, i.tx_payee].some(v => v?.toLowerCase().includes(s))))
  }, [items, q, at, room, kind, gone])
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const shown = phone || !kept ? rows : rows.filter(i => kept.has(i.id))
  const owned = shown.filter(i => i.status === 'owned')
  const sums = (l: Item[]) => ({ count: l.length, paid: l.reduce((t, i) => t + (i.price_eur ?? 0), 0), replace: l.reduce((t, i) => t + (i.replacement_eur ?? i.price_eur ?? 0), 0) })
  const { paid, replace } = sums(owned)
  const perPlace = [...places, null].map(p => ({ place: p, ...sums(owned.filter(i => (i.location ?? null) === p)) })).filter(p => p.count)
  const choosePlace = (p: string) => { setPlace(p); setRoom('') }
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
        <Select className="w-44" value={place} onChange={e => choosePlace(e.target.value)} aria-label="Property"><option value="">Every property</option>{places.map(r => <option key={r}>{r}</option>)}{items.some(i => !i.location) && <option value={NO_PLACE}>No property</option>}</Select>
        <Select className="w-44" value={room} onChange={e => setRoom(e.target.value)} aria-label="Room"><option value="">Every room</option>{rooms.map(r => <option key={r}>{r}</option>)}</Select>
        <Select className="w-44" value={kind} onChange={e => setKind(e.target.value)} aria-label="Kind"><option value="">Every kind</option>{types.map(r => <option key={r}>{r}</option>)}</Select>
        <label className="flex items-center gap-1.5 text-sm text-slate-500"><input type="checkbox" checked={gone} onChange={e => setGone(e.target.checked)} /> Show items no longer owned</label>
        <Button size="sm" className="ml-auto" onClick={() => setOpen('new')}><Plus size={13} /> New item</Button>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {tiles.map(t => <div key={t.label} className="bg-slate-50 rounded-lg p-3"><p className="text-xs text-slate-500 mb-1">{t.label}</p><p className="text-sm font-bold tabular-nums">{t.value}</p>{t.sub && <p className="text-xs text-slate-400 mt-0.5">{t.sub}</p>}</div>)}
      </div>
      {(perPlace.length > 1 || place) && (
        <Card><CardBody>
          <table className="w-full max-w-2xl text-sm">
            <thead><tr className="text-xs text-slate-500 border-b border-slate-200"><th className="text-left font-medium py-1.5">Property</th><th className="text-right font-medium">Items</th><th className="text-right font-medium">Paid</th><th className="text-right font-medium">Cost to replace</th></tr></thead>
            <tbody>{perPlace.map(p => (
              <tr key={p.place ?? NO_PLACE} className="border-b border-slate-100 last:border-0">
                <td className="py-1.5"><button className="text-blue-600 hover:underline text-left" title={place ? 'Show every property' : 'Show only this property'} onClick={() => choosePlace(place ? '' : p.place ?? NO_PLACE)}>{p.place ?? 'No property'}</button></td>
                <td className="text-right tabular-nums">{p.count}</td><td className="text-right tabular-nums">{fmtEur(p.paid)}</td><td className="text-right tabular-nums">{fmtEur(p.replace)}</td>
              </tr>))}</tbody>
          </table>
        </CardBody></Card>
      )}
      <ShopPrices items={items} onOpen={setOpen} />
      <Card><CardBody>
        {!items.length ? <p className="text-sm text-slate-500 text-center py-8">Nothing here yet. Add what you would have to claim for or repair: appliances, electronics, furniture, jewellery.</p> : (
          <div data-sheet="Home inventory">
            {!phone && (
              <div className="flex items-center justify-end gap-2 mb-2">
                {gridFilter.hasFilters && <button onClick={() => gridFilter.clearFilters(gridApi)} className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">✕ Clear Filters</button>}
                <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
                <CopyToExcelButton gridApi={gridApi} />
              </div>
            )}
            <div className={phone ? '' : 'ag-theme-alpine'} style={phone ? undefined : { height: 'max(360px, 65dvh)', width: '100%', '--ag-cell-horizontal-padding': '9px' } as React.CSSProperties}>
              <AppGrid
                theme="legacy"
                onGridReady={onGridReady}
                rowData={rows} onModelUpdated={onModelUpdated}
                getRowId={p => String(p.data.id)}
                onRowClicked={e => { if (e.data) setOpen(e.data as Item) }}
                rowClassRules={ROW_CLASSES}
                initialState={gridScroll.initialState}
                onStateUpdated={gridScroll.onStateUpdated}
                onFilterChanged={gridFilter.onFilterChanged}
                onColumnMoved={gridCols.onColumnMoved}
                onColumnResized={gridCols.onColumnResized}
                onSortChanged={gridCols.onSortChanged}
                columnDefs={gridCols.colDefs}
                overlayNoRowsTemplate="Nothing matches."
                defaultColDef={DEFAULT_COL} columnTypes={AG_GRID_COLUMN_TYPES}
              />
            </div>
          </div>
        )}
        <p className="text-xs text-slate-400 mt-2">A record for insurance and repairs. It is not counted in your net worth.</p>
      </CardBody></Card>
      {/* the item as last read: a cell whose own text did not change still hands over its row from before the last save */}
      {open && <ItemWindow item={open === 'new' ? null : items.find(i => i.id === open.id) ?? open} items={items} statuses={data?.statuses ?? ['owned']} onClose={() => setOpen(null)} />}
    </div>
  )
}
