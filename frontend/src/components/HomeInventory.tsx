import { useCallback, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link2, Paperclip, Plus, X } from 'lucide-react'
import type { ColDef, GridApi, RowClassRules } from 'ag-grid-community'
import AppGrid from '@/components/AppGrid'
import { Badge, Button, Card, CardBody, ColumnsMenu, CopyToExcelButton, Input, Select, Spinner } from '@/components/ui'
import { Attachments } from '@/components/Attachments'
import { addAttachment, deleteInventoryItem, getInventory, saveInventoryItem, searchAllTransactions, type InventoryItem } from '@/lib/api'
import { useGridApi, useGridColumnState, useGridFilterState, useGridScrollState } from '@/lib/hooks'
import { AG_GRID_COLUMN_TYPES, useEscapeKey } from '@/lib/uiHooks'
import { usePhone } from '@/lib/useMedia'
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
  return <span><span className="whitespace-nowrap">{fmtDate(i.warranty_until)}</span> {i.status === 'owned' && <Badge label={d < 0 ? 'Ended' : d <= 30 ? `${d} days left` : 'Covered'} variant={d < 0 ? 'gray' : d <= 30 ? 'yellow' : 'green'} />}</span>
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
    { field: 'location', headerName: 'Room', ...TEXT, ...WRAP, flex: 1, minWidth: 100 },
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
    { field: 'notes', headerName: 'Notes', ...TEXT, width: 260, hide: true, tooltipField: 'notes' },
  ]
}

export default function HomeInventory() {
  const { data, isLoading } = useQuery({ queryKey: ['inventory'], queryFn: getInventory })
  const [q, setQ] = useState('')
  const [room, setRoom] = useState('')
  const [kind, setKind] = useState('')
  const [gone, setGone] = useState(false)
  const [open, setOpen] = useState<InventoryItem | 'new' | null>(null)
  const phone = usePhone()                    // there the list is cards, without column filters
  const colDefs = useMemo(() => columns(setOpen), [])
  const gridCols = useGridColumnState('home-inventory', colDefs)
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
  const rooms = useMemo(() => [...new Set(items.map(i => i.location).filter(v => v != null))].sort(), [items])
  const types = useMemo(() => [...new Set(items.map(i => i.item_type).filter(v => v != null))].sort(), [items])
  const rows = useMemo(() => {
    const s = q.trim().toLowerCase()
    return items.filter(i => (gone || i.status === 'owned') && (!room || i.location === room) && (!kind || i.item_type === kind)
      && (!s || [i.name, i.item_type, i.location, i.serial_number, i.notes, i.tx_payee].some(v => v?.toLowerCase().includes(s))))
  }, [items, q, room, kind, gone])
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const shown = phone || !kept ? rows : rows.filter(i => kept.has(i.id))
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
        <Select className="w-44" value={kind} onChange={e => setKind(e.target.value)} aria-label="Kind"><option value="">Every kind</option>{types.map(r => <option key={r}>{r}</option>)}</Select>
        <label className="flex items-center gap-1.5 text-sm text-slate-500"><input type="checkbox" checked={gone} onChange={e => setGone(e.target.checked)} /> Show items no longer owned</label>
        <Button size="sm" className="ml-auto" onClick={() => setOpen('new')}><Plus size={13} /> New item</Button>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {tiles.map(t => <div key={t.label} className="bg-slate-50 rounded-lg p-3"><p className="text-xs text-slate-500 mb-1">{t.label}</p><p className="text-sm font-bold tabular-nums">{t.value}</p>{t.sub && <p className="text-xs text-slate-400 mt-0.5">{t.sub}</p>}</div>)}
      </div>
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
      {open && <ItemWindow item={open === 'new' ? null : open} statuses={data?.statuses ?? ['owned']} rooms={rooms} types={types} onClose={() => setOpen(null)} />}
    </div>
  )
}
