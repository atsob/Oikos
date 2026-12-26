import React, { useState, useEffect, useMemo } from 'react'
import { useSearchParams, useNavigate } from 'react-router-dom'
import { usePersist, useGridColumnState, useGridScrollState, useGridFilterState, useGridApi, useSettings } from '@/lib/hooks'
import { useShownCount, countText } from '@/lib/rowCount'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import AppGrid from '@/components/AppGrid'
import CardRatesModal from '@/components/CardRates'
import { RatingFields } from '@/components/RatingFields'
import type { RowClickedEvent } from 'ag-grid-community'
import {
  api,
  getPayees, getCategories, getInstitutions, getAccountsMaster, getAccounts,
  upsertPayee, upsertCategory, upsertInstitution, mergePayees, mergeCategories, autoDefaultCategory,
  getCurrenciesMaster,
  getPayeeTransactions, getCategoryTransactions,
  getTaxCategoryRules, createTaxCategoryRule, updateTaxCategoryRule,
  getInstrumentTypeOverrides, createInstrumentTypeOverride, updateInstrumentTypeOverride,
  getIssuers, upsertIssuer, getCountryList,
  getAccountInterestRates, upsertAccountInterestRateSchedule, deleteAccountInterestRateSchedule,
} from '@/lib/api'
import { PageHeader, Input, Button, Spinner, Card, ColumnsMenu, CopyToExcelButton, AccountOptions } from '@/components/ui'
import { useEscapeKey, AG_GRID_COLUMN_TYPES } from '@/lib/uiHooks'
import { fmtDate, fmtNum, fmtEur, todayLocal } from '@/lib/utils'
import { INVESTMENT_ACCOUNT_TYPES, LINKABLE_ACCOUNT_TYPES, LOAN_LINKABLE_ASSET_TYPES, LOAN_TYPES, LOAN_LENGTH_UNITS } from '@/lib/accountTypes'
import { PERIODICITIES } from '@/lib/txModal'
import { Search, Plus, Trash2, Save, X, Pencil, ArrowRightLeft, Percent, Copy, Wand2, ArrowLeft, ListChecks } from 'lucide-react'
import { CurrencyCell } from '@/components/CurrencyLink'
import { useOnChange } from '@/lib/useOnChange'
import { BulkReassign } from '@/components/BulkReassign'
import { useRole } from '@/lib/auth'
import { CleanupTab } from '@/components/CleanupTab'

const NO_ROWS: never[] = []   // one empty list for every render: a `= []` default is a new array each time

const INTEREST_RATE_ACCOUNT_TYPES = ['Savings', 'Checking']
const COMPOUNDING_FREQUENCIES = ['Monthly', 'Quarterly', 'Semi-Annual', 'Annual']

const TABS = ['Payees', 'Categories', 'Institutions', 'Issuers', 'Accounts', 'Tax Rules', 'Instrument Tax', 'Clean-up']

const ACCOUNT_TYPES = ['Cash', 'Checking', 'Savings', 'Credit Card', 'Brokerage', 'Pension', 'Other Investment', 'Margin', 'Loan', 'Real Estate', 'Vehicle', 'Asset', 'Liability', 'Other']
const CATEGORY_TYPES = ['Income', 'Expense', 'Transfer', 'Trading', 'Investment', 'Dividend', 'Interest', 'Tax', 'Fee']
const INSTITUTION_TYPES = ['Bank', 'Credit Union', 'Insurance', 'Pension Fund', 'Broker', 'Crypto Exchange', 'Internal', 'Other']

// ── helpers ───────────────────────────────────────────────────────────────────
const deleteRow = (table: string, id: number) =>
  api.delete(`/static-data/${table}/${id}`).then(r => r.data)

const extractError = (e: unknown) =>
  (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ??
  (e instanceof Error ? e.message : 'Operation failed')

// ── Shared Modal shell ────────────────────────────────────────────────────────
function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: React.ReactNode; footer: React.ReactNode; wide?: boolean }) {
  useEscapeKey(onClose)
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className={`bg-white rounded-xl shadow-2xl w-full max-h-[92dvh] overflow-y-auto ${wide ? 'max-w-3xl' : 'max-w-lg'}`}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold">{title}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X size={18} /></button>
        </div>
        <div className="px-5 py-4 space-y-3">{children}</div>
        <div className="flex items-center gap-2 px-5 py-3 border-t border-slate-200">{footer}</div>
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="text-xs font-medium text-slate-500 block mb-1">{label}</label>
      {children}
    </div>
  )
}

// ── Payees Tab ────────────────────────────────────────────────────────────────
function PayeesTab({ search, onSearchChange, deepLinkEditId, onDeepLinkHandled, onDeepLinkClosed }: {
  search: string; onSearchChange: (v: string) => void
  deepLinkEditId?: string | null; onDeepLinkHandled?: () => void
  // Called when the edit window a link opened is saved or cancelled (e.g. to go back
  // to the Cash Register the link came from). Not called after Delete or Duplicate.
  onDeepLinkClosed?: () => void
}) {
  const qc = useQueryClient()
  const [editRow, setEditRow] = useState<Record<string, unknown> | null>(null)
  const [editName, setEditName] = useState('')
  const [editCatId, setEditCatId] = useState('')
  const [editTrackForNews, setEditTrackForNews] = useState(false)
  const [editNotes, setEditNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeSource, setMergeSource] = useState('')
  const [mergeTarget, setMergeTarget] = useState('')
  const [merging, setMerging] = useState(false)
  const [mergeError, setMergeError] = useState<string | null>(null)
  const [txOf, setTxOf] = useState<Record<string, unknown> | null>(null)     // whose transactions are listed
  const [autoDefaultRunning, setAutoDefaultRunning] = useState(false)
  const [autoDefaultMsg, setAutoDefaultMsg] = useState<string | null>(null)
  const [openedByLink, setOpenedByLink] = useState(false)

  const { data: payees = NO_ROWS, isLoading } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: categories = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const { data: mergePreview = [] } = useQuery({
    queryKey: ['payee-tx-preview', mergeSource],
    queryFn: () => getPayeeTransactions(Number(mergeSource)),
    enabled: !!mergeSource,
  })

  const shownCount = useShownCount()
  const filtered = search
    ? (payees as Record<string, unknown>[]).filter(r =>
        String(r.name ?? '').toLowerCase().includes(search.toLowerCase()) ||
        String(r.default_category ?? '').toLowerCase().includes(search.toLowerCase()) ||
        String(r.notes ?? '').toLowerCase().includes(search.toLowerCase()))
    : payees as Record<string, unknown>[]

  const openEdit = (row: Record<string, unknown>) => {
    setEditRow(row)
    setEditName(String(row.name ?? ''))
    setEditCatId(row.categories_id != null ? String(row.categories_id) : '')
    setEditTrackForNews(Boolean(row.track_for_news))
    setEditNotes(String(row.notes ?? ''))
    setError(null)
  }

  // Arriving here via a "?tab=Payees&edit=123" link (e.g. from News) — open that
  // payee's edit modal once its data has loaded, then tell the parent to clear the
  // link so it doesn't reopen on a later re-render or a manual tab switch back.
  if (useOnChange([deepLinkEditId, isLoading, payees]) && deepLinkEditId && !isLoading) {
    const row = (payees as Record<string, unknown>[]).find(p => String(p.id) === deepLinkEditId)
    if (row) { openEdit(row); setOpenedByLink(true) }
  }
  useEffect(() => {
    if (deepLinkEditId && !isLoading) onDeepLinkHandled?.()
  }, [deepLinkEditId, isLoading]) // eslint-disable-line react-hooks/exhaustive-deps

  // Closing (Save or Cancel) the edit window a link opened hands back to the parent.
  const closeEdit = () => {
    setEditRow(null)
    if (openedByLink) { setOpenedByLink(false); onDeepLinkClosed?.() }
  }

  const handleSave = async () => {
    if (!editRow) return
    setSaving(true); setError(null)
    try {
      await upsertPayee({ id: editRow.id ?? undefined, name: editName, categories_id: editCatId ? Number(editCatId) : null, track_for_news: editTrackForNews, notes: editNotes })
      qc.invalidateQueries({ queryKey: ['payees'] })
      closeEdit()
    } catch (e: unknown) { setError(e instanceof Error ? e.message : 'Save failed') }
    finally { setSaving(false) }
  }

  const [deleteError, setDeleteError] = useState<string | null>(null)

  const handleDelete = async (id: number) => {
    if (!confirm('Delete this payee?')) return
    setDeleteError(null)
    try {
      await deleteRow('payees', id)
      qc.invalidateQueries({ queryKey: ['payees'] })
    } catch (e) { setDeleteError(extractError(e)) }
  }

  // Turns the currently-open edit into a fresh, unsaved copy (same name/category/
  // news-tracking flag, no id) — dropping `id` is what flips the modal from "Edit" to
  // "New" (Save now creates a row instead of updating the one just duplicated), and
  // hides the Delete button, matching TxModal's duplicate behavior.
  const handleDuplicate = () => {
    if (!editRow) return
    setEditRow({ ...editRow, id: null })
    setError(null)
  }

  const handleMerge = async () => {
    if (!mergeSource || !mergeTarget || mergeSource === mergeTarget) return
    setMerging(true); setMergeError(null)
    try {
      await mergePayees(Number(mergeSource), Number(mergeTarget))
      qc.invalidateQueries({ queryKey: ['payees'] })
      setMergeOpen(false); setMergeSource(''); setMergeTarget('')
    } catch (e: unknown) { setMergeError(e instanceof Error ? e.message : 'Merge failed') }
    finally { setMerging(false) }
  }

  // Bulk-recomputes every payee's Default Category from its own transaction history —
  // whichever category its splits use most often, overwriting whatever was already
  // set. Unlike Merge (which only ever touches the two payees you pick), this can
  // change many rows at once and has no per-row confirmation, so the button itself
  // confirms before running.
  const handleAutoDefaultCategory = async () => {
    if (!confirm("Recompute every payee's Default Category as whichever category it's used with most often, overwriting any already set? This can't be undone.")) return
    setAutoDefaultRunning(true); setAutoDefaultMsg(null)
    try {
      const { updated } = await autoDefaultCategory()
      qc.invalidateQueries({ queryKey: ['payees'] })
      setAutoDefaultMsg(`Updated ${updated} payee${updated === 1 ? '' : 's'}.`)
    } catch (e: unknown) { setAutoDefaultMsg(extractError(e)) }
    finally { setAutoDefaultRunning(false) }
  }

  // Stable reference matters — see Reports.tsx's PortfolioActionSignalsTab for the
  // identical comment/pattern: onColumnResized/onColumnMoved persist column state and
  // re-render this component, and a fresh array literal every render (this one wasn't
  // memoized) makes ag-Grid treat columnDefs as "changed" and reset all column state
  // back to these defaults on every re-render — including the user's applied sort,
  // which is what made a sort chosen before editing/deleting a payee disappear right
  // after the save/delete-triggered refetch re-rendered this component. openEdit/
  // handleDelete are safe to close over from the first render only: they just forward
  // to stable setState functions and the id/row AG Grid passes them at click time, so
  // there's no stale-closure risk from leaving them out of the dependency array.
  const payeeColDefs = useMemo(() => [
    { field: 'id', headerName: 'ID', width: 70 },
    { field: 'name', headerName: 'Payee Name', flex: 2, minWidth: 160 },
    { field: 'default_category', headerName: 'Default Category', flex: 2, minWidth: 180 },
    { field: 'track_for_news', headerName: 'News', width: 70, valueFormatter: (p: { value: boolean }) => p.value ? 'Yes' : '—' },
    { field: 'notes', headerName: 'Notes', flex: 2, minWidth: 160 },
    {
      field: 'transactions_count', headerName: '# Txns', width: 90, type: 'numericColumn' as const, filter: 'agNumberColumnFilter',
      cellRenderer: (p: { value: number | null; data: Record<string, unknown> }) => (
        <button onClick={e => { e.stopPropagation(); setTxOf(p.data) }} title="Show the transactions" className="text-blue-600 hover:underline tabular-nums">{p.value ?? 0}</button>
      ),
    },
    { field: 'last_transaction', headerName: 'Last Used', width: 110, valueFormatter: (p: { value: string | null }) => p.value?.slice(0, 10) ?? '—' },
    {
      colId: 'actions', headerName: '', width: 110, minWidth: 110, sortable: false, filter: false,
      cellRenderer: (p: { data: Record<string, unknown> }) => (
        <div className="flex gap-1 items-center h-full">
          <button onClick={() => setTxOf(p.data)} title="Show transactions" aria-label="Show transactions" className="text-slate-500 hover:text-slate-700 p-1"><ListChecks size={14} /></button>
          <button onClick={() => openEdit(p.data)} className="text-blue-500 hover:text-blue-700 p-1"><Pencil size={13} /></button>
          <button onClick={() => handleDelete(Number(p.data.id))} className="text-red-400 hover:text-red-600 p-1"><Trash2 size={13} /></button>
        </div>
      ),
    },
  ], []) // eslint-disable-line react-hooks/exhaustive-deps
  const gridCols = useGridColumnState('static-data-payees', payeeColDefs)
  const gridScroll = useGridScrollState('static-data-payees')
  const gridFilter = useGridFilterState('static-data-payees')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-slate-100 bg-slate-50 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input className="pl-8 w-56" placeholder="Search…" value={search} onChange={e => onSearchChange(e.target.value)} />
          </div>
          {deleteError && <span className="text-xs text-red-600 bg-red-50 rounded px-3 py-1">{deleteError}</span>}
          {autoDefaultMsg && <span className="text-xs text-slate-500 bg-slate-100 rounded px-3 py-1">{autoDefaultMsg}</span>}
          <span className="text-xs text-slate-400 whitespace-nowrap">{countText(shownCount.shown ?? filtered.length, (payees as unknown[]).length, 'payees')} · double-click to edit</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => openEdit({ id: null, name: '', categories_id: null })}>
            <Plus size={13} /> Add Payee
          </Button>
          <Button size="sm" variant="secondary" onClick={() => { setMergeSource(''); setMergeTarget(''); setMergeError(null); setMergeOpen(true) }}>
            <ArrowRightLeft size={13} /> Merge Payees
          </Button>
          <Button size="sm" variant="secondary" onClick={handleAutoDefaultCategory} disabled={autoDefaultRunning}
            title="Set every payee's Default Category to whichever category its transactions use most often">
            <Wand2 size={13} /> {autoDefaultRunning ? 'Setting…' : 'Set Default Categories'}
          </Button>
          {gridFilter.hasFilters && (
            <button onClick={() => gridFilter.clearFilters(gridApi)}
              className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
              ✕ Clear Filters
            </button>
          )}
          <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
          <CopyToExcelButton gridApi={gridApi} />
        </div>
      </div>
      <div className="ag-theme-alpine" style={{ height: '560px', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={filtered} onModelUpdated={shownCount.onModelUpdated}
          getRowId={p => String(p.data.id)}
          onRowClicked={(e: RowClickedEvent) => { if ((e.event as MouseEvent)?.detail === 2) openEdit(e.data as Record<string, unknown>) }}
          initialState={gridScroll.initialState}
          onStateUpdated={gridScroll.onStateUpdated}
          onFilterChanged={gridFilter.onFilterChanged}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          onSortChanged={gridCols.onSortChanged}
          columnDefs={gridCols.colDefs}
          defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
        />
      </div>

      {editRow && (
        <Modal title={editRow.id ? 'Edit Payee' : 'New Payee'} onClose={closeEdit}
          footer={<>
            {editRow.id && <Button variant="destructive" onClick={() => { setEditRow(null); setOpenedByLink(false); handleDelete(Number(editRow.id)) }} disabled={saving}><Trash2 size={14} /> Delete</Button>}
            {editRow.id && <Button variant="secondary" onClick={() => { setOpenedByLink(false); handleDuplicate() }} disabled={saving}><Copy size={14} /> Duplicate</Button>}
            <span className="flex-1" />
            <Button variant="secondary" onClick={closeEdit}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving || !editName.trim()}><Save size={14} /> {saving ? 'Saving…' : 'Save'}</Button>
          </>}>
          <Field label="Name *">
            <Input value={editName} onChange={e => setEditName(e.target.value)} />
          </Field>
          <Field label="Default Category">
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={editCatId} onChange={e => setEditCatId(e.target.value)}>
              <option value="">— none —</option>
              {(categories as Record<string, unknown>[]).map(c => (
                <option key={String(c.id)} value={String(c.id)}>{String(c.full_path ?? c.name)}</option>
              ))}
            </select>
          </Field>
          <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer mt-1">
            <input type="checkbox" checked={editTrackForNews} onChange={e => setEditTrackForNews(e.target.checked)} className="rounded" />
            Track for news (e.g. an employer — shows up on the News page)
          </label>
          <Field label="Notes">
            <textarea className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm resize-none" rows={2} value={editNotes} onChange={e => setEditNotes(e.target.value)} />
          </Field>
          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </Modal>
      )}

      {txOf && <BulkReassign title={`Transactions of ${String(txOf.name)}`} of={{ payees_id: Number(txOf.id) }} onClose={() => setTxOf(null)} />}

      {mergeOpen && (
        <Modal title="Merge Payees" wide onClose={() => setMergeOpen(false)}
          footer={<>
            <Button variant="secondary" onClick={() => setMergeOpen(false)}>Cancel</Button>
            <Button variant="destructive" onClick={handleMerge} disabled={merging || !mergeSource || !mergeTarget || mergeSource === mergeTarget}>
              <ArrowRightLeft size={14} /> {merging ? 'Merging…' : 'Merge'}
            </Button>
          </>}>
          <p className="text-sm text-slate-600">All transactions from the <strong>source</strong> payee will be reassigned to the <strong>target</strong>, then the source is deleted.</p>
          <Field label="Source payee (will be deleted)">
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={mergeSource} onChange={e => setMergeSource(e.target.value)}>
              <option value="">— select —</option>
              {(payees as Record<string, unknown>[]).map(p => (
                <option key={String(p.id)} value={String(p.id)}>{String(p.name)} ({String(p.transactions_count)} txns)</option>
              ))}
            </select>
          </Field>
          <Field label="Target payee (will be kept)">
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={mergeTarget} onChange={e => setMergeTarget(e.target.value)}>
              <option value="">— select —</option>
              {(payees as Record<string, unknown>[]).filter(p => String(p.id) !== mergeSource).map(p => (
                <option key={String(p.id)} value={String(p.id)}>{String(p.name)} ({String(p.transactions_count)} txns)</option>
              ))}
            </select>
          </Field>
          {mergeSource && (
            <div className="mt-2">
              <p className="text-xs font-medium text-slate-500 mb-1">Transactions to be reassigned</p>
              {(mergePreview as Record<string, unknown>[]).length === 0
                ? <p className="text-xs text-slate-400 italic">No transactions found.</p>
                : <div className="max-h-48 overflow-y-auto rounded border border-slate-200">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 sticky top-0">
                        <tr>
                          <th className="px-2 py-1 text-left font-medium text-slate-500">Date</th>
                          <th className="px-2 py-1 text-left font-medium text-slate-500">Account</th>
                          <th className="px-2 py-1 text-left font-medium text-slate-500">Description</th>
                          <th className="px-2 py-1 text-left font-medium text-slate-500">Category</th>
                          <th className="px-2 py-1 text-right font-medium text-slate-500">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {(mergePreview as Record<string, unknown>[]).map((tx, i) => (
                          <tr key={i} className="hover:bg-slate-50">
                            <td className="px-2 py-1 text-slate-600 whitespace-nowrap">{String(tx.date ?? '').slice(0, 10)}</td>
                            <td className="px-2 py-1 text-slate-600">{String(tx.account ?? '')}</td>
                            <td className="px-2 py-1 text-slate-600 truncate max-w-[180px]">{String(tx.description ?? '')}</td>
                            <td className="px-2 py-1 text-slate-500 truncate max-w-[180px]">{String(tx.category ?? '')}</td>
                            <td className="px-2 py-1 text-right font-mono text-slate-700">{fmtNum(Number(tx.amount ?? 0), 2)} {String(tx.currency ?? '')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
              }
            </div>
          )}
          {mergeError && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{mergeError}</p>}
        </Modal>
      )}
    </div>
  )
}

// ── Categories Tab ────────────────────────────────────────────────────────────
function CategoriesTab({ search, onSearchChange }: { search: string; onSearchChange: (v: string) => void }) {
  const qc = useQueryClient()
  const [editRow, setEditRow] = useState<Record<string, unknown> | null>(null)
  const [form, setForm] = useState({ name: '', parent_id: '', type: 'Expense', exclude_from_forecast: false, seasonal: false })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [txOf, setTxOf] = useState<Record<string, unknown> | null>(null)     // whose transactions are listed
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeSource, setMergeSource] = useState('')
  const [mergeTarget, setMergeTarget] = useState('')
  const [merging, setMerging] = useState(false)
  const [mergeError, setMergeError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const { data: categories = [], isLoading } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const { data: catMergePreview = [] } = useQuery({
    queryKey: ['category-tx-preview', mergeSource],
    queryFn: () => getCategoryTransactions(Number(mergeSource)),
    enabled: !!mergeSource,
  })

  const shownCount = useShownCount()
  const filtered = search
    ? (categories as Record<string, unknown>[]).filter(r =>
        String(r.full_path ?? '').toLowerCase().includes(search.toLowerCase()) ||
        String(r.type ?? '').toLowerCase().includes(search.toLowerCase()))
    : categories as Record<string, unknown>[]

  const openEdit = (row: Record<string, unknown>) => {
    setEditRow(row)
    const namePart = String(row.full_path ?? '').split(' : ').pop() ?? ''
    setForm({ name: namePart, parent_id: row.parent_id != null ? String(row.parent_id) : '', type: String(row.type ?? 'Expense'), exclude_from_forecast: Boolean(row.exclude_from_forecast), seasonal: Boolean(row.seasonal) })
    setError(null)
  }

  const openNew = () => {
    setEditRow({})
    setForm({ name: '', parent_id: '', type: 'Expense', exclude_from_forecast: false, seasonal: false })
    setError(null)
  }

  const handleSave = async () => {
    setSaving(true); setError(null)
    try {
      await upsertCategory({
        id: editRow?.id ?? undefined,
        name: form.name,
        parent_id: form.parent_id ? Number(form.parent_id) : null,
        type: form.type,
        exclude_from_forecast: form.exclude_from_forecast,
        seasonal: form.seasonal,
      })
      qc.invalidateQueries({ queryKey: ['categories'] })
      setEditRow(null)
    } catch (e: unknown) { setError(e instanceof Error ? e.message : 'Save failed') }
    finally { setSaving(false) }
  }

  const handleDelete = async (id: number) => {
    if (!confirm('Delete this category? This will also delete all sub-categories.')) return
    setDeleteError(null)
    try {
      await deleteRow('categories', id)
      qc.invalidateQueries({ queryKey: ['categories'] })
    } catch (e) { setDeleteError(extractError(e)) }
  }

  // Same "Edit" → "New" flip as PayeesTab's handleDuplicate: dropping the id keeps the
  // form values (name/parent/type/forecast flag) but Save now creates a fresh row.
  const handleDuplicate = () => {
    if (!editRow) return
    setEditRow({ ...editRow, id: undefined })
    setError(null)
  }

  const handleMerge = async () => {
    if (!mergeSource || !mergeTarget || mergeSource === mergeTarget) return
    setMerging(true); setMergeError(null)
    try {
      await mergeCategories(Number(mergeSource), Number(mergeTarget))
      qc.invalidateQueries({ queryKey: ['categories'] })
      setMergeOpen(false); setMergeSource(''); setMergeTarget('')
    } catch (e: unknown) { setMergeError(e instanceof Error ? e.message : 'Merge failed') }
    finally { setMerging(false) }
  }

  // See PayeesTab's identical comment: memoized so columnDefs keeps a stable reference
  // across re-renders (a fresh array/object every render makes ag-Grid reset all column
  // state, including sort, right after a save/delete-triggered refetch re-renders this
  // component). openEdit/handleDelete are safe to close over from the first render only.
  const categoryColDefs = useMemo(() => [
    { field: 'id', headerName: 'ID', width: 70 },
    { field: 'full_path', headerName: 'Category', flex: 3, minWidth: 200 },
    { field: 'type', headerName: 'Type', width: 120 },
    { field: 'level', headerName: 'Level', width: 70, type: 'numericColumn' as const, filter: 'agNumberColumnFilter' },
    {
      field: 'transactions_count', headerName: '# Txns', width: 90, type: 'numericColumn' as const, filter: 'agNumberColumnFilter',
      cellRenderer: (p: { value: number | null; data: Record<string, unknown> }) => (
        <button onClick={e => { e.stopPropagation(); setTxOf(p.data) }} title="Show the transactions" className="text-blue-600 hover:underline tabular-nums">{p.value ?? 0}</button>
      ),
    },
    { field: 'exclude_from_forecast', headerName: 'Excl. Forecast', width: 110, valueFormatter: (p: { value: boolean }) => p.value ? 'Yes' : '—' },
    { field: 'seasonal_status', headerName: 'Seasonal', width: 110, valueFormatter: (p: { value: string | null }) => p.value ?? '—' },
    {
      colId: 'actions', headerName: '', width: 110, minWidth: 110, sortable: false, filter: false,
      cellRenderer: (p: { data: Record<string, unknown> }) => (
        <div className="flex gap-1 items-center h-full">
          <button onClick={() => setTxOf(p.data)} title="Show transactions" aria-label="Show transactions" className="text-slate-500 hover:text-slate-700 p-1"><ListChecks size={14} /></button>
          <button onClick={() => openEdit(p.data)} className="text-blue-500 hover:text-blue-700 p-1"><Pencil size={13} /></button>
          <button onClick={() => handleDelete(Number(p.data.id))} className="text-red-400 hover:text-red-600 p-1"><Trash2 size={13} /></button>
        </div>
      ),
    },
  ], []) // eslint-disable-line react-hooks/exhaustive-deps
  const gridCols = useGridColumnState('static-data-categories', categoryColDefs)
  const gridScroll = useGridScrollState('static-data-categories')
  const gridFilter = useGridFilterState('static-data-categories')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  const catList = categories as Record<string, unknown>[]

  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-slate-100 bg-slate-50 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input className="pl-8 w-56" placeholder="Search…" value={search} onChange={e => onSearchChange(e.target.value)} />
          </div>
          {deleteError && <span className="text-xs text-red-600 bg-red-50 rounded px-3 py-1">{deleteError}</span>}
          <span className="text-xs text-slate-400 whitespace-nowrap">{countText(shownCount.shown ?? filtered.length, (categories as unknown[]).length, 'categories')} · double-click to edit</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={openNew}><Plus size={13} /> Add Category</Button>
          <Button size="sm" variant="secondary" onClick={() => { setMergeSource(''); setMergeTarget(''); setMergeError(null); setMergeOpen(true) }}>
            <ArrowRightLeft size={13} /> Merge Categories
          </Button>
          {gridFilter.hasFilters && (
            <button onClick={() => gridFilter.clearFilters(gridApi)}
              className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
              ✕ Clear Filters
            </button>
          )}
          <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
          <CopyToExcelButton gridApi={gridApi} />
        </div>
      </div>
      <div className="ag-theme-alpine" style={{ height: '560px', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={filtered} onModelUpdated={shownCount.onModelUpdated}
          getRowId={p => String(p.data.id)}
          onRowClicked={(e: RowClickedEvent) => { if ((e.event as MouseEvent)?.detail === 2) openEdit(e.data as Record<string, unknown>) }}
          initialState={gridScroll.initialState}
          onStateUpdated={gridScroll.onStateUpdated}
          onFilterChanged={gridFilter.onFilterChanged}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          onSortChanged={gridCols.onSortChanged}
          columnDefs={gridCols.colDefs}
          defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
        />
      </div>

      {editRow !== null && (
        <Modal title={editRow.id ? 'Edit Category' : 'New Category'} onClose={() => setEditRow(null)}
          footer={<>
            {editRow.id && <Button variant="destructive" onClick={() => { setEditRow(null); handleDelete(Number(editRow.id)) }} disabled={saving}><Trash2 size={14} /> Delete</Button>}
            {editRow.id && <Button variant="secondary" onClick={handleDuplicate} disabled={saving}><Copy size={14} /> Duplicate</Button>}
            <span className="flex-1" />
            <Button variant="secondary" onClick={() => setEditRow(null)}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving || !form.name.trim()}><Save size={14} /> {saving ? 'Saving…' : 'Save'}</Button>
          </>}>
          <Field label="Name *">
            <Input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="Category name" />
          </Field>
          <Field label="Parent category">
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.parent_id} onChange={e => setForm(f => ({ ...f, parent_id: e.target.value }))}>
              <option value="">— top level —</option>
              {(catList as Record<string, unknown>[])
                .filter(c => !editRow.id || c.id !== editRow.id)
                .map(c => (
                  <option key={String(c.id)} value={String(c.id)}>{String(c.full_path)}</option>
                ))}
            </select>
          </Field>
          <Field label="Type *">
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value }))}>
              {CATEGORY_TYPES.map(t => <option key={t}>{t}</option>)}
            </select>
          </Field>
          <label className="flex items-start gap-2 text-sm mt-1">
            <input type="checkbox" className="mt-0.5" checked={form.exclude_from_forecast} onChange={e => setForm(f => ({ ...f, exclude_from_forecast: e.target.checked }))} />
            <span>
              Exclude from Cash Flow Forecast
              <span className="block text-xs text-slate-400">Skips this category in the projected recurring payments (statistically-detected patterns only — scheduled transactions and active recurring templates are unaffected).</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm mt-1">
            <input type="checkbox" className="mt-0.5" checked={form.seasonal} onChange={e => setForm(f => ({ ...f, seasonal: e.target.checked }))} />
            <span>
              Seasonal
              <span className="block text-xs text-slate-400">Spending that comes back at the same time each year (holidays, Christmas gifts). With "Seasonal" ticked, the Cash Flow Forecast projects it from the same months of the last two years. Applies to every category below this one too.</span>
            </span>
          </label>
          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </Modal>
      )}

      {txOf && <BulkReassign title={`Transactions in ${String(txOf.full_path)}`} of={{ categories_id: Number(txOf.id) }} onClose={() => setTxOf(null)} />}

      {mergeOpen && (
        <Modal title="Merge Categories" wide onClose={() => setMergeOpen(false)}
          footer={<>
            <Button variant="secondary" onClick={() => setMergeOpen(false)}>Cancel</Button>
            <Button variant="destructive" onClick={handleMerge} disabled={merging || !mergeSource || !mergeTarget || mergeSource === mergeTarget}>
              <ArrowRightLeft size={14} /> {merging ? 'Merging…' : 'Merge'}
            </Button>
          </>}>
          <p className="text-sm text-slate-600">All transaction splits assigned to the <strong>source</strong> category will be reassigned to the <strong>target</strong>, then the source is deleted.</p>
          <Field label="Source category (will be deleted)">
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={mergeSource} onChange={e => setMergeSource(e.target.value)}>
              <option value="">— select —</option>
              {catList.map(c => (
                <option key={String(c.id)} value={String(c.id)}>{String(c.full_path)} ({String(c.transactions_count)} splits)</option>
              ))}
            </select>
          </Field>
          <Field label="Target category (will be kept)">
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={mergeTarget} onChange={e => setMergeTarget(e.target.value)}>
              <option value="">— select —</option>
              {catList.filter(c => String(c.id) !== mergeSource).map(c => (
                <option key={String(c.id)} value={String(c.id)}>{String(c.full_path)} ({String(c.transactions_count)} splits)</option>
              ))}
            </select>
          </Field>
          {mergeSource && (
            <div className="mt-2">
              <p className="text-xs font-medium text-slate-500 mb-1">Splits to be reassigned</p>
              {(catMergePreview as Record<string, unknown>[]).length === 0
                ? <p className="text-xs text-slate-400 italic">No transactions found.</p>
                : <div className="max-h-48 overflow-y-auto rounded border border-slate-200">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 sticky top-0">
                        <tr>
                          <th className="px-2 py-1 text-left font-medium text-slate-500 whitespace-nowrap">Date</th>
                          <th className="px-2 py-1 text-left font-medium text-slate-500">Account</th>
                          <th className="px-2 py-1 text-left font-medium text-slate-500">Payee</th>
                          <th className="px-2 py-1 text-left font-medium text-slate-500">Description</th>
                          <th className="px-2 py-1 text-right font-medium text-slate-500 whitespace-nowrap">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {(catMergePreview as Record<string, unknown>[]).map((tx, i) => (
                          <tr key={i} className="hover:bg-slate-50">
                            <td className="px-2 py-1 text-slate-600 whitespace-nowrap">{String(tx.date ?? '').slice(0, 10)}</td>
                            <td className="px-2 py-1 text-slate-600 whitespace-nowrap">{String(tx.account ?? '')}</td>
                            <td className="px-2 py-1 text-slate-600 whitespace-nowrap">{String(tx.payee ?? '')}</td>
                            <td className="px-2 py-1 text-slate-600 truncate max-w-[220px]">{String(tx.description ?? '')}</td>
                            <td className="px-2 py-1 text-right font-mono text-slate-700 whitespace-nowrap">{Number(tx.amount ?? 0).toFixed(2)} {String(tx.currency ?? '')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
              }
            </div>
          )}
          {mergeError && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{mergeError}</p>}
        </Modal>
      )}
    </div>
  )
}

// ── Accounts Tab ──────────────────────────────────────────────────────────────
function AccountsTab({ search, onSearchChange }: { search: string; onSearchChange: (v: string) => void }) {
  const qc = useQueryClient()
  const [{ reportingCurrency }] = useSettings()
  const [editRow, setEditRow] = useState<Record<string, unknown> | null>(null)
  const [form, setForm] = useState<Record<string, unknown>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showInactive, setShowInactive] = useState(false)
  const [showInactiveLinked, setShowInactiveLinked] = useState(false)
  const [ratesAccount, setRatesAccount] = useState<Record<string, unknown> | null>(null)
  const [cardRatesAccount, setCardRatesAccount] = useState<{ id: number; name: string } | null>(null)

  const { data: accounts = [], isLoading } = useQuery({ queryKey: ['accounts-master'], queryFn: () => getAccountsMaster() })
  const { data: institutions = [] } = useQuery({ queryKey: ['institutions'], queryFn: () => getInstitutions() })
  const { data: currencies = [] } = useQuery({ queryKey: ['currencies-master'], queryFn: () => getCurrenciesMaster() })

  // Read-only "Balance (EUR)" column: same convention as Institutions' Exposure column
  // (see InstitutionsTab) — reuses Dashboard's own accounts endpoint so Brokerage/Margin/
  // Other Investment accounts show their full holdings market value. The plain "Balance"
  // column above is the raw ledger Accounts_Balance, which for those account types only
  // tracks a residual cash sliver (buys/sells netted) rather than the account's real
  // worth, and can look wildly wrong — e.g. negative on an account actually worth tens
  // of thousands in holdings.
  const { data: accountsForBalanceEur = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const balanceEurByAccount = useMemo(() => {
    const map: Record<number, number> = {}
    for (const a of accountsForBalanceEur as Record<string, unknown>[]) {
      map[Number(a.id)] = Number(a.balance_eur ?? 0)
    }
    return map
  }, [accountsForBalanceEur])
  const rowsWithBalanceEur = useMemo<Record<string, unknown>[]>(() =>
    (accounts as Record<string, unknown>[]).map(r => ({ ...r, balance_eur: balanceEurByAccount[Number(r.id)] ?? 0 })),
    [accounts, balanceEurByAccount]
  )

  const visible = showInactive
    ? rowsWithBalanceEur
    : rowsWithBalanceEur.filter(a => Boolean(a.is_active))

  const shownCount = useShownCount()
  const filtered = search
    ? visible.filter(r =>
        Object.values(r).some(v => String(v ?? '').toLowerCase().includes(search.toLowerCase())))
    : visible

  const openEdit = (row: Record<string, unknown>) => {
    setEditRow(row)
    setForm({ ...row })
    setError(null)
  }

  const openNew = () => {
    setEditRow({})
    setForm({
      name: '', type: 'Checking', currencies_id: '', institutions_id: '', iban: '', credit_limit: '', is_active: true, accounts_id_linked: '', notes: '',
      exclude_balance_alerts: false, statement_day: '',
      loan_type: '', loan_rate_type: 'Fixed', loan_interest_rate_pct: '', loan_rate_index: '', loan_rate_spread_pct: '', loan_linked_asset_accounts_id: '',
      loan_opening_date: '', loan_original_balance: '', loan_original_length_value: '', loan_original_length_unit: 'Years',
      loan_compounding_period: 'Monthly', loan_payment_frequency: 'Monthly', loan_next_due_date: '',
    })
    setError(null)
  }

  const handleSave = async () => {
    setSaving(true); setError(null)
    try {
      await api.post('/static-data/accounts', {
        id: form.id ?? undefined,
        name: form.name,
        type: form.type,
        currencies_id: form.currencies_id ? Number(form.currencies_id) : null,
        institutions_id: form.institutions_id ? Number(form.institutions_id) : null,
        iban: form.iban || null,
        credit_limit: form.credit_limit ? Number(form.credit_limit) : 0,
        exclude_balance_alerts: Boolean(form.exclude_balance_alerts),
        statement_day: String(form.type) === 'Credit Card' && form.statement_day ? Number(form.statement_day) : null,
        is_active: form.is_active,
        accounts_id_linked: form.accounts_id_linked ? Number(form.accounts_id_linked) : null,
        notes: form.notes || null,
        loan_type: form.loan_type || null,
        loan_rate_type: form.loan_rate_type || 'Fixed',
        loan_interest_rate_pct: form.loan_interest_rate_pct ? Number(form.loan_interest_rate_pct) : null,
        loan_rate_index: form.loan_rate_index || null,
        loan_rate_spread_pct: form.loan_rate_spread_pct ? Number(form.loan_rate_spread_pct) : null,
        loan_linked_asset_accounts_id: form.loan_linked_asset_accounts_id ? Number(form.loan_linked_asset_accounts_id) : null,
        loan_opening_date: form.loan_opening_date || null,
        loan_original_balance: form.loan_original_balance ? Number(form.loan_original_balance) : null,
        loan_original_length_value: form.loan_original_length_value ? Number(form.loan_original_length_value) : null,
        loan_original_length_unit: form.loan_original_length_unit || 'Years',
        loan_compounding_period: form.loan_compounding_period || 'Monthly',
        loan_payment_frequency: form.loan_payment_frequency || 'Monthly',
        loan_next_due_date: form.loan_next_due_date || null,
      })
      qc.invalidateQueries({ queryKey: ['accounts-master'] })
      qc.invalidateQueries({ queryKey: ['accounts'] })
      setEditRow(null)
    } catch (e: unknown) { setError(e instanceof Error ? e.message : 'Save failed') }
    finally { setSaving(false) }
  }

  const [deleteError, setDeleteError] = useState<string | null>(null)

  const handleDeactivate = async (id: number) => {
    if (!confirm('Delete this account?')) return
    setDeleteError(null)
    try {
      await deleteRow('accounts', id)
      qc.invalidateQueries({ queryKey: ['accounts-master'] })
      qc.invalidateQueries({ queryKey: ['accounts'] })
    } catch (e) { setDeleteError(extractError(e)) }
  }

  // Same "Edit" → "New" flip as PayeesTab's handleDuplicate: dropping the id keeps every
  // field (type/currency/institution/etc.) but Save now creates a fresh account.
  const handleDuplicate = () => {
    if (!editRow) return
    setForm(f => ({ ...f, id: undefined }))
    setError(null)
  }

  const set = (k: string, v: unknown) => setForm(f => ({ ...f, [k]: v }))

  // See PayeesTab's identical comment: memoized so columnDefs keeps a stable reference
  // across re-renders (a fresh array/object every render makes ag-Grid reset all column
  // state, including sort, right after a save/deactivate-triggered refetch re-renders
  // this component). setRatesAccount/openEdit/handleDeactivate are safe to close over
  // from the first render only.
  const accountColDefs = useMemo(() => [
    { field: 'id', headerName: 'ID', width: 70 },
    { field: 'name', headerName: 'Account', flex: 2, minWidth: 160 },
    { field: 'type', headerName: 'Type', width: 130 },
    { field: 'currency', headerName: 'Currency', width: 90, cellRenderer: CurrencyCell },
    {
      field: 'balance', headerName: 'Balance ⓘ', width: 120, type: 'numericColumn' as const, filter: 'agNumberColumnFilter',
      headerTooltip: `Raw ledger balance, in the account's own currency: the literal sum of every transaction ever entered on this account, including ones dated in the future (e.g. an already-scheduled payment or charge). For Brokerage/Margin/Other Investment accounts this is NOT the account's value — those types track cash flows only (deposits/withdrawals/dividends netted against buys/sells), not holdings — see "Balance (${reportingCurrency})" for their real worth.`,
      valueFormatter: (p: { value: unknown }) => p.value != null ? fmtNum(Number(p.value), 2) : '—',
      cellClass: (p: { value: unknown }) => { const v = Number(p.value ?? 0); return v < 0 ? 'text-red-600' : v > 0 ? 'text-green-600' : undefined },
    },
    {
      field: 'balance_eur', headerName: `Balance (${reportingCurrency}) ⓘ`, width: 150, type: 'numericColumn' as const, filter: 'agNumberColumnFilter',
      headerTooltip: `True account value today, converted to your reporting currency (${reportingCurrency}, set in Tools → System → App Settings). For Brokerage/Margin/Other Investment accounts this is the current market value of holdings (not the cash-flow figure in "Balance"); for every other account type it's "Balance" converted to ${reportingCurrency}, with any future-dated transactions already entered excluded — so it reflects what the balance actually is today, not the full ledger total. Read-only, computed from live account/holdings data.`,
      valueFormatter: (p: { value: unknown }) => fmtEur(Number(p.value ?? 0)),
      cellClass: (p: { value: unknown }) => { const v = Number(p.value ?? 0); return v < 0 ? 'text-red-600' : v > 0 ? 'text-green-600' : undefined },
    },
    { field: 'institution', headerName: 'Institution', flex: 1, minWidth: 140 },
    { field: 'iban', headerName: 'IBAN', flex: 1, minWidth: 140 },
    { field: 'linked_account_name', headerName: 'Linked Account', flex: 1, minWidth: 140 },
    { field: 'loan_type', headerName: 'Loan Type', width: 130, hide: true },
    { field: 'loan_interest_rate_pct', headerName: 'Interest Rate', width: 140, hide: true,
      valueFormatter: (p: { data?: Record<string, unknown> }) => {
        const r = p.data ?? {}
        if (r.loan_rate_type === 'Variable') {
          if (!r.loan_rate_index && r.loan_rate_spread_pct == null) return '—'
          return `${String(r.loan_rate_index ?? '?')} + ${r.loan_rate_spread_pct != null ? fmtNum(Number(r.loan_rate_spread_pct), 2) : '?'}%`
        }
        return r.loan_interest_rate_pct != null ? `${fmtNum(Number(r.loan_interest_rate_pct), 2)}%` : '—'
      } },
    { field: 'loan_linked_asset_account_name', headerName: 'Linked Asset', flex: 1, minWidth: 140, hide: true },
    { field: 'notes', headerName: 'Notes', flex: 1, minWidth: 160, hide: true },
    { field: 'exclude_balance_alerts', headerName: 'No Balance Alerts', width: 140, hide: true, headerTooltip: 'Excluded from the negative-balance and projected-shortfall alerts (Dashboard and Cash Flow Forecast).',
      cellRenderer: (p: { value: boolean }) => p.value ? '✓' : '' },
    { field: 'is_active', headerName: 'Active', width: 80, cellRenderer: (p: { value: boolean }) => p.value ? '✓' : '' },
    {
      colId: 'actions', headerName: '', width: 80, sortable: false, filter: false,
      cellRenderer: (p: { data: Record<string, unknown> }) => (
        <div className="flex gap-1 items-center h-full">
          {INTEREST_RATE_ACCOUNT_TYPES.includes(String(p.data.type)) && (
            <button onClick={() => setRatesAccount(p.data)} className="text-emerald-500 hover:text-emerald-700 p-1" title="Interest Rates"><Percent size={13} /></button>
          )}
          {String(p.data.type) === 'Credit Card' && (
            <button onClick={() => setCardRatesAccount({ id: Number(p.data.id), name: String(p.data.name) })} className="text-emerald-500 hover:text-emerald-700 p-1" title="Interest rates (purchases, cash withdrawals)"><Percent size={13} /></button>
          )}
          <button onClick={() => openEdit(p.data)} className="text-blue-500 hover:text-blue-700 p-1"><Pencil size={13} /></button>
          <button onClick={() => handleDeactivate(Number(p.data.id))} className="text-red-400 hover:text-red-600 p-1" title="Delete"><Trash2 size={13} /></button>
        </div>
      ),
    },
  ], [reportingCurrency]) // eslint-disable-line react-hooks/exhaustive-deps
  const gridCols = useGridColumnState('static-data-accounts', accountColDefs)
  const gridScroll = useGridScrollState('static-data-accounts')
  const gridFilter = useGridFilterState('static-data-accounts')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  const instList = institutions as Record<string, unknown>[]
  const currList = currencies as Record<string, unknown>[]
  const acctList = accounts as Record<string, unknown>[]

  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-slate-100 bg-slate-50 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input className="pl-8 w-56" placeholder="Search…" value={search} onChange={e => onSearchChange(e.target.value)} />
          </div>
          <label className="flex items-center gap-1.5 text-xs text-slate-500 cursor-pointer select-none">
            <input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} className="rounded" />
            Show inactive
          </label>
          {deleteError && <span className="text-xs text-red-600 bg-red-50 rounded px-3 py-1">{deleteError}</span>}
          <span className="text-xs text-slate-400 whitespace-nowrap">{countText(shownCount.shown ?? filtered.length, visible.length, 'accounts')} · double-click to edit</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={openNew}><Plus size={13} /> Add Account</Button>
          {gridFilter.hasFilters && (
            <button onClick={() => gridFilter.clearFilters(gridApi)}
              className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
              ✕ Clear Filters
            </button>
          )}
          <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
          <CopyToExcelButton gridApi={gridApi} />
        </div>
      </div>
      <div className="ag-theme-alpine" style={{ height: '560px', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={filtered} onModelUpdated={shownCount.onModelUpdated}
          getRowId={p => String(p.data.id)}
          onRowClicked={(e: RowClickedEvent) => { if ((e.event as MouseEvent)?.detail === 2) openEdit(e.data as Record<string, unknown>) }}
          initialState={gridScroll.initialState}
          onStateUpdated={gridScroll.onStateUpdated}
          onFilterChanged={gridFilter.onFilterChanged}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          onSortChanged={gridCols.onSortChanged}
          columnDefs={gridCols.colDefs}
          defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
        />
      </div>

      {editRow !== null && (
        <Modal title={form.id ? 'Edit Account' : 'New Account'} onClose={() => setEditRow(null)}
          footer={<>
            {form.id && <Button variant="destructive" onClick={() => { setEditRow(null); handleDeactivate(Number(form.id)) }} disabled={saving}><Trash2 size={14} /> Delete</Button>}
            {form.id && <Button variant="secondary" onClick={handleDuplicate} disabled={saving}><Copy size={14} /> Duplicate</Button>}
            <span className="flex-1" />
            <Button variant="secondary" onClick={() => setEditRow(null)}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving || !String(form.name ?? '').trim() || !form.currencies_id}>
              <Save size={14} /> {saving ? 'Saving…' : 'Save'}
            </Button>
          </>}>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <Field label="Account Name *">
                <Input value={String(form.name ?? '')} onChange={e => set('name', e.target.value)} placeholder="e.g. Revolut - Main" />
              </Field>
            </div>
            <Field label="Type *">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.type ?? '')} onChange={e => {
                const t = e.target.value
                setForm(f => ({
                  ...f, type: t,
                  // Linked Account only applies to investment accounts — drop any
                  // existing link rather than silently keep saving a now-hidden value.
                  ...(!INVESTMENT_ACCOUNT_TYPES.includes(t) ? { accounts_id_linked: '' } : {}),
                  // Loan fields only apply to Loan accounts — same reasoning.
                  ...(t !== 'Loan' ? {
                    loan_type: '', loan_rate_type: 'Fixed', loan_interest_rate_pct: '',
                    loan_rate_index: '', loan_rate_spread_pct: '', loan_linked_asset_accounts_id: '',
                    loan_opening_date: '', loan_original_balance: '', loan_original_length_value: '',
                    loan_original_length_unit: 'Years', loan_compounding_period: 'Monthly',
                    loan_payment_frequency: 'Monthly', loan_next_due_date: '',
                  } : {}),
                }))
              }}>
                {ACCOUNT_TYPES.map(t => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Currency *">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.currencies_id ?? '')} onChange={e => set('currencies_id', e.target.value)}>
                <option value="">— select —</option>
                {currList.map(c => <option key={String(c.id)} value={String(c.id)}>{String(c.code)} – {String(c.name)}</option>)}
              </select>
            </Field>
            <div className="col-span-2">
              <Field label="Institution">
                <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.institutions_id ?? '')} onChange={e => set('institutions_id', e.target.value)}>
                  <option value="">— none —</option>
                  {instList.map(i => <option key={String(i.id)} value={String(i.id)}>{String(i.name)}</option>)}
                </select>
              </Field>
            </div>
            <div className="col-span-2">
              <Field label="IBAN">
                <Input value={String(form.iban ?? '')} onChange={e => set('iban', e.target.value)} placeholder="GR12 3456 7890 1234 5678 901" />
              </Field>
            </div>
            <Field label="Credit Limit">
              <Input type="number" step="0.01" value={String(form.credit_limit ?? '')} onChange={e => set('credit_limit', e.target.value)} placeholder="0.00" />
            </Field>
            {String(form.type ?? '') === 'Credit Card' && (
              <Field label="Statement day (1–31)">
                <Input type="number" min="1" max="31" step="1" value={String(form.statement_day ?? '')}
                  onChange={e => set('statement_day', e.target.value)} placeholder="e.g. 9" />
                <p className="text-xs text-slate-400 mt-1">The day of the month the balance to be paid is issued. A card-payment Recurring Template uses it to work out what to pay.</p>
              </Field>
            )}
            {['Checking', 'Savings', 'Cash', 'Credit Card'].includes(String(form.type ?? '')) && (
              <div className="col-span-2">
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input type="checkbox" className="rounded" checked={Boolean(form.exclude_balance_alerts)}
                    onChange={e => set('exclude_balance_alerts', e.target.checked)} />
                  Exclude from balance alerts
                </label>
                <p className="text-xs text-slate-400 mt-1">No negative-balance or projected-shortfall alerts for this account — on the Dashboard or in the Cash Flow Forecast.</p>
              </div>
            )}
            {INVESTMENT_ACCOUNT_TYPES.includes(String(form.type ?? '')) && (
              <div className="col-span-2">
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-500">Linked Account</label>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input type="checkbox" className="rounded" checked={showInactiveLinked} onChange={e => setShowInactiveLinked(e.target.checked)} />
                    <span className="text-xs text-slate-500">Show inactive</span>
                  </label>
                </div>
                <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.accounts_id_linked ?? '')} onChange={e => set('accounts_id_linked', e.target.value)}>
                  <option value="">— none —</option>
                  <AccountOptions accounts={acctList.filter(a =>
                    String(a.id) !== String(form.id) && LINKABLE_ACCOUNT_TYPES.includes(String(a.type ?? '')) &&
                    (showInactiveLinked || a.is_active !== false || String(a.id) === String(form.accounts_id_linked))
                  ) as Record<string, unknown>[]} />
                </select>
              </div>
            )}
            {String(form.type ?? '') === 'Loan' && (
              <>
                <div className="col-span-2">
                  <Field label="Loan Type">
                    <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.loan_type ?? '')} onChange={e => set('loan_type', e.target.value)}>
                      <option value="">— none —</option>
                      {LOAN_TYPES.map(t => <option key={t}>{t}</option>)}
                    </select>
                  </Field>
                </div>
                <div>
                  <Field label="Opening Date">
                    <Input type="date" value={String(form.loan_opening_date ?? '')} onChange={e => set('loan_opening_date', e.target.value)} />
                  </Field>
                  <p className="mt-1 text-xs text-slate-400">Date the loan started.</p>
                </div>
                <div>
                  <Field label="Original Balance">
                    <Input type="number" step="0.01" value={String(form.loan_original_balance ?? '')} onChange={e => set('loan_original_balance', e.target.value)} placeholder="e.g. 10000.00" />
                  </Field>
                  <p className="mt-1 text-xs text-slate-400">Amount of the loan on the opening date.</p>
                </div>
                <div>
                  <Field label="Original Length">
                    <div className="flex gap-2">
                      <Input type="number" min={0} className="flex-1" value={String(form.loan_original_length_value ?? '')} onChange={e => set('loan_original_length_value', e.target.value)} />
                      <select className="rounded-md border border-slate-300 px-2 py-1.5 text-sm" value={String(form.loan_original_length_unit ?? 'Years')} onChange={e => set('loan_original_length_unit', e.target.value)}>
                        {LOAN_LENGTH_UNITS.map(u => <option key={u}>{u}</option>)}
                      </select>
                    </div>
                  </Field>
                </div>
                <div>
                  <Field label="Next Payment Due">
                    <Input type="date" value={String(form.loan_next_due_date ?? '')} onChange={e => set('loan_next_due_date', e.target.value)} />
                  </Field>
                </div>
                <div>
                  <Field label="Compounding Period">
                    <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.loan_compounding_period ?? 'Monthly')} onChange={e => set('loan_compounding_period', e.target.value)}>
                      {PERIODICITIES.filter(p => p !== 'Daily').map(p => <option key={p}>{p}</option>)}
                    </select>
                  </Field>
                  <p className="mt-1 text-xs text-slate-400">How often interest is calculated.</p>
                </div>
                <div>
                  <Field label="Payment Schedule">
                    <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.loan_payment_frequency ?? 'Monthly')} onChange={e => set('loan_payment_frequency', e.target.value)}>
                      {PERIODICITIES.filter(p => p !== 'Daily').map(p => <option key={p}>{p}</option>)}
                    </select>
                  </Field>
                  <p className="mt-1 text-xs text-slate-400">How often payments are due.</p>
                </div>
                <div className="col-span-2">
                  <label className="text-xs font-medium text-slate-500 block mb-1">Interest Rate</label>
                  <div className="flex gap-3 mb-2">
                    {(['Fixed', 'Variable'] as const).map(rt => (
                      <label key={rt} className="flex items-center gap-1.5 text-xs cursor-pointer">
                        <input type="radio" name="loanRateType" checked={String(form.loan_rate_type ?? 'Fixed') === rt} onChange={() => set('loan_rate_type', rt)} />
                        {rt === 'Fixed' ? 'Fixed %' : 'Variable (Index + Spread)'}
                      </label>
                    ))}
                  </div>
                  {String(form.loan_rate_type ?? 'Fixed') === 'Fixed' ? (
                    <Input type="number" step="0.01" value={String(form.loan_interest_rate_pct ?? '')} onChange={e => set('loan_interest_rate_pct', e.target.value)} placeholder="e.g. 3.50" />
                  ) : (
                    <div className="grid grid-cols-2 gap-3">
                      <Input value={String(form.loan_rate_index ?? '')} onChange={e => set('loan_rate_index', e.target.value)} placeholder="Index, e.g. Euribor 12M" />
                      <Input type="number" step="0.01" value={String(form.loan_rate_spread_pct ?? '')} onChange={e => set('loan_rate_spread_pct', e.target.value)} placeholder="Spread %, e.g. 1.50" />
                    </div>
                  )}
                </div>
                <div className="col-span-2">
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-medium text-slate-500">Linked Asset Account</label>
                    <label className="flex items-center gap-1.5 cursor-pointer select-none">
                      <input type="checkbox" className="rounded" checked={showInactiveLinked} onChange={e => setShowInactiveLinked(e.target.checked)} />
                      <span className="text-xs text-slate-500">Show inactive</span>
                    </label>
                  </div>
                  <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={String(form.loan_linked_asset_accounts_id ?? '')} onChange={e => set('loan_linked_asset_accounts_id', e.target.value)}>
                    <option value="">— none —</option>
                    <AccountOptions accounts={acctList.filter(a =>
                      String(a.id) !== String(form.id) && LOAN_LINKABLE_ASSET_TYPES.includes(String(a.type ?? '')) &&
                      (showInactiveLinked || a.is_active !== false || String(a.id) === String(form.loan_linked_asset_accounts_id))
                    ) as Record<string, unknown>[]} />
                  </select>
                  <p className="mt-1 text-xs text-slate-400">The Real Estate/Vehicle/Asset account this loan financed, if any.</p>
                </div>
              </>
            )}
            <div className="col-span-2">
              <Field label="Notes">
                <textarea className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" rows={3}
                  value={String(form.notes ?? '')} onChange={e => set('notes', e.target.value)}
                  placeholder="Account type, holders, etc." />
              </Field>
            </div>
            <div className="col-span-2">
              <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                <input type="checkbox" checked={Boolean(form.is_active)} onChange={e => set('is_active', e.target.checked)} className="rounded" />
                Active
              </label>
            </div>
          </div>
          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </Modal>
      )}

      {ratesAccount && (
        <InterestRatesModal account={ratesAccount} onClose={() => setRatesAccount(null)} />
      )}
      {cardRatesAccount && <CardRatesModal account={cardRatesAccount} onClose={() => setCardRatesAccount(null)} />}
    </div>
  )
}

// ── Interest Rate Schedules modal ────────────────────────────────────────────
type RateTierForm = { id?: number; min_balance: string; max_balance: string; nominal_rate_pct: string; eay_pct: string }
type RateSchedule = {
  id: number; accounts_id: number; effective_from: string; compounding_frequency: string
  tiering_method: string; notes: string | null
  tiers: { id: number; min_balance: number; max_balance: number | null; nominal_rate_pct: number; eay_pct: number }[]
}

const EMPTY_TIER: RateTierForm = { min_balance: '0', max_balance: '', nominal_rate_pct: '', eay_pct: '' }
const TIERING_METHODS: { value: string; label: string; hint: string }[] = [
  { value: 'Whole Balance', label: 'Whole Balance', hint: 'The entire balance earns whichever single tier it currently falls into.' },
  { value: 'Marginal', label: 'Marginal', hint: "Like a tax bracket — each portion of the balance earns its own tier's rate." },
]

function InterestRatesModal({ account, onClose }: { account: Record<string, unknown>; onClose: () => void }) {
  const qc = useQueryClient()
  const accountsId = Number(account.id)
  const { data: schedules = [], isLoading } = useQuery<RateSchedule[]>({
    queryKey: ['account-interest-rates', accountsId],
    queryFn: () => getAccountInterestRates(accountsId),
  })

  const [editSchedule, setEditSchedule] = useState<RateSchedule | 'new' | null>(null)
  const [effectiveFrom, setEffectiveFrom] = useState('')
  const [frequency, setFrequency] = useState('Monthly')
  const [tieringMethod, setTieringMethod] = useState('Whole Balance')
  const [notes, setNotes] = useState('')
  const [tiers, setTiers] = useState<RateTierForm[]>([{ ...EMPTY_TIER }])
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const openNewSchedule = () => {
    setEditSchedule('new')
    setEffectiveFrom(todayLocal())
    setFrequency('Monthly')
    setTieringMethod('Whole Balance')
    setNotes('')
    setTiers([{ ...EMPTY_TIER }])
    setError(null)
  }

  const openEditSchedule = (s: RateSchedule) => {
    setEditSchedule(s)
    setEffectiveFrom(s.effective_from.slice(0, 10))
    setFrequency(s.compounding_frequency)
    setTieringMethod(s.tiering_method)
    setNotes(s.notes ?? '')
    setTiers(s.tiers.map(t => ({
      id: t.id,
      min_balance: String(t.min_balance),
      max_balance: t.max_balance != null ? String(t.max_balance) : '',
      nominal_rate_pct: String(t.nominal_rate_pct),
      eay_pct: String(t.eay_pct),
    })))
    setError(null)
  }

  const setTier = (i: number, k: keyof RateTierForm, v: string) =>
    setTiers(ts => ts.map((t, idx) => idx === i ? { ...t, [k]: v } : t))
  const addTier = () => setTiers(ts => [...ts, { ...EMPTY_TIER, min_balance: '' }])
  const removeTier = (i: number) => setTiers(ts => ts.filter((_, idx) => idx !== i))

  const handleSaveSchedule = async () => {
    setError(null)
    if (!effectiveFrom) { setError('Effective date is required.'); return }
    if (tiers.length === 0) { setError('At least one balance tier is required.'); return }
    for (const t of tiers) {
      if (t.nominal_rate_pct === '' || t.eay_pct === '') { setError('Every tier needs a nominal rate and an effective annual yield.'); return }
    }
    setSaving(true)
    try {
      await upsertAccountInterestRateSchedule({
        id: editSchedule !== 'new' ? editSchedule?.id : undefined,
        accounts_id: accountsId,
        effective_from: effectiveFrom,
        compounding_frequency: frequency,
        tiering_method: tieringMethod,
        notes: notes || null,
        tiers: tiers.map(t => ({
          id: t.id,
          min_balance: t.min_balance === '' ? 0 : Number(t.min_balance),
          max_balance: t.max_balance === '' ? null : Number(t.max_balance),
          nominal_rate_pct: Number(t.nominal_rate_pct),
          eay_pct: Number(t.eay_pct),
        })),
      })
      qc.invalidateQueries({ queryKey: ['account-interest-rates', accountsId] })
      setEditSchedule(null)
    } catch (e: unknown) { setError(extractError(e)) }
    finally { setSaving(false) }
  }

  const handleDeleteSchedule = async (id: number) => {
    if (!confirm('Delete this rate schedule?')) return
    try {
      await deleteAccountInterestRateSchedule(id)
      qc.invalidateQueries({ queryKey: ['account-interest-rates', accountsId] })
    } catch (e: unknown) { setError(extractError(e)) }
  }

  return (
    <Modal title={`Interest Rates — ${String(account.name)}`} onClose={onClose} wide
      footer={<>
        <span className="flex-1" />
        <Button variant="secondary" onClick={onClose}>Close</Button>
      </>}>
      {isLoading ? <div className="flex justify-center py-8"><Spinner /></div> : (
        <div className="space-y-3">
          <p className="text-xs text-slate-500">
            Balance-tiered rates as published by the bank — either <b>Whole Balance</b> (the entire balance earns
            whichever single tier it falls into) or <b>Marginal</b> (like a tax bracket — each portion of the
            balance earns its own tier's rate), per schedule. Dated by effective date, so a future rate change can
            be entered ahead of time — the Cash Flow Forecast uses whichever schedule is effective on each
            forecast date.
          </p>

          {schedules.length === 0 && editSchedule === null && (
            <p className="text-sm text-slate-400 italic py-2">No rate schedule defined yet.</p>
          )}

          {schedules.map(s => (
            <div key={s.id} className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="flex items-center justify-between px-3 py-2 bg-slate-50 border-b border-slate-200">
                <div className="text-sm">
                  <span className="font-medium">Effective {s.effective_from.slice(0, 10)}</span>
                  <span className="text-slate-400 ml-2">· {s.compounding_frequency} compounding</span>
                  <span className="text-slate-400 ml-2">· {s.tiering_method}</span>
                  {s.notes && <span className="text-slate-400 ml-2">· {s.notes}</span>}
                </div>
                <div className="flex gap-1">
                  <button onClick={() => openEditSchedule(s)} className="text-blue-500 hover:text-blue-700 p-1"><Pencil size={13} /></button>
                  <button onClick={() => handleDeleteSchedule(s.id)} className="text-red-400 hover:text-red-600 p-1"><Trash2 size={13} /></button>
                </div>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-slate-500">
                    <th className="text-left px-3 py-1.5">Balance From</th>
                    <th className="text-left px-3 py-1.5">Balance To</th>
                    <th className="text-right px-3 py-1.5">Nominal Rate</th>
                    <th className="text-right px-3 py-1.5">Effective Annual Yield</th>
                  </tr>
                </thead>
                <tbody>
                  {s.tiers.map(t => (
                    <tr key={t.id} className="border-t border-slate-100">
                      <td className="px-3 py-1.5">{fmtNum(t.min_balance, 2)}</td>
                      <td className="px-3 py-1.5">{t.max_balance != null ? fmtNum(t.max_balance, 2) : '—'}</td>
                      <td className="px-3 py-1.5 text-right">{fmtNum(t.nominal_rate_pct, 4)}%</td>
                      <td className="px-3 py-1.5 text-right">{fmtNum(t.eay_pct, 4)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

          {editSchedule !== null ? (
            <div className="border border-blue-200 rounded-lg p-4 bg-blue-50 space-y-3">
              <p className="text-sm font-semibold text-slate-700">{editSchedule === 'new' ? 'New Rate Schedule' : 'Edit Rate Schedule'}</p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Effective From *">
                  <Input type="date" value={effectiveFrom} onChange={e => setEffectiveFrom(e.target.value)} />
                </Field>
                <Field label="Compounding Frequency">
                  <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={frequency} onChange={e => setFrequency(e.target.value)}>
                    {COMPOUNDING_FREQUENCIES.map(f => <option key={f}>{f}</option>)}
                  </select>
                </Field>
                <div className="col-span-2">
                  <Field label="Tiering Method">
                    <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={tieringMethod} onChange={e => setTieringMethod(e.target.value)}>
                      {TIERING_METHODS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                    </select>
                    <p className="text-xs text-slate-400 mt-1">{TIERING_METHODS.find(m => m.value === tieringMethod)?.hint}</p>
                  </Field>
                </div>
                <div className="col-span-2">
                  <Field label="Notes">
                    <Input value={notes} onChange={e => setNotes(e.target.value)} placeholder="e.g. Alpha Έξυπνη Αποταμίευση" />
                  </Field>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-500">Balance Tiers</label>
                  <button onClick={addTier} className="text-xs text-blue-600 hover:underline flex items-center gap-1"><Plus size={12} /> Add Tier</button>
                </div>
                <div className="space-y-1.5">
                  {tiers.map((t, i) => (
                    <div key={i} className="grid grid-cols-[1fr_1fr_1fr_1fr_auto] gap-1.5 items-center">
                      <Input placeholder="From" type="number" step="0.01" value={t.min_balance} onChange={e => setTier(i, 'min_balance', e.target.value)} />
                      <Input placeholder="To (blank = no limit)" type="number" step="0.01" value={t.max_balance} onChange={e => setTier(i, 'max_balance', e.target.value)} />
                      <Input placeholder="Nominal %" type="number" step="0.0001" value={t.nominal_rate_pct} onChange={e => setTier(i, 'nominal_rate_pct', e.target.value)} />
                      <Input placeholder="Eff. Yield %" type="number" step="0.0001" value={t.eay_pct} onChange={e => setTier(i, 'eay_pct', e.target.value)} />
                      <button onClick={() => removeTier(i)} disabled={tiers.length <= 1} className="text-red-400 hover:text-red-600 disabled:opacity-30 p-1"><Trash2 size={13} /></button>
                    </div>
                  ))}
                </div>
              </div>

              {error && <p className="text-xs text-red-600 bg-red-100 rounded px-3 py-2">{error}</p>}
              <div className="flex items-center gap-2">
                <Button size="sm" onClick={handleSaveSchedule} disabled={saving}><Save size={13} /> {saving ? 'Saving…' : 'Save'}</Button>
                <Button size="sm" variant="secondary" onClick={() => setEditSchedule(null)}><X size={13} /> Cancel</Button>
              </div>
            </div>
          ) : (
            <Button size="sm" variant="secondary" onClick={openNewSchedule}><Plus size={13} /> Add Rate Schedule</Button>
          )}
        </div>
      )}
    </Modal>
  )
}

// ── Institutions modal for full edit ─────────────────────────────────────────
function InstitutionsTab({ search, onSearchChange, deepLinkEditId, onDeepLinkHandled }: {
  search: string; onSearchChange: (v: string) => void
  deepLinkEditId?: string | null; onDeepLinkHandled?: () => void
}) {
  const qc = useQueryClient()
  const [{ reportingCurrency }] = useSettings()
  const [editRow, setEditRow] = useState<Record<string, unknown> | null>(null)
  const [form, setForm] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const { data = NO_ROWS, isLoading } = useQuery({ queryKey: ['institutions'], queryFn: () => getInstitutions() })

  // Read-only "Exposure" column: total EUR balance across every account at this
  // institution, any account type — reuses Dashboard's own accounts endpoint so
  // investment accounts count their full holdings market value (not just their
  // cash sliver), the same convention Net Worth/Dashboard already use.
  const { data: accountsForExposure = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const exposureByInstitution = useMemo(() => {
    const map: Record<number, number> = {}
    for (const a of accountsForExposure as Record<string, unknown>[]) {
      if (a.institutions_id == null) continue
      const id = Number(a.institutions_id)
      map[id] = (map[id] ?? 0) + Number(a.balance_eur ?? 0)
    }
    return map
  }, [accountsForExposure])
  const rowsWithExposure = useMemo(() =>
    (data as Record<string, unknown>[]).map(r => ({ ...r, exposure_eur: exposureByInstitution[Number(r.id)] ?? 0 })),
    [data, exposureByInstitution]
  )

  const shownCount = useShownCount()
  const filtered = search
    ? rowsWithExposure.filter(r => Object.values(r).some(v => String(v ?? '').toLowerCase().includes(search.toLowerCase())))
    : rowsWithExposure

  const openEdit = (row: Record<string, unknown>) => {
    setEditRow(row)
    setForm(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v != null ? String(v) : ''])))
    setError(null)
  }

  // Arriving here via a "?tab=Institutions&edit=123" link (e.g. from News) — see
  // PayeesTab's identical effect above for why.
  if (useOnChange([deepLinkEditId, isLoading, data]) && deepLinkEditId && !isLoading) {
    const row = (data as Record<string, unknown>[]).find(d => String(d.id) === deepLinkEditId)
    if (row) openEdit(row)
  }
  useEffect(() => {
    if (deepLinkEditId && !isLoading) onDeepLinkHandled?.()
  }, [deepLinkEditId, isLoading]) // eslint-disable-line react-hooks/exhaustive-deps

  const openNew = () => {
    setEditRow({})
    setForm({ name: '', type: 'Bank', bic: '', moodys: '', sp: '', fitch: '', contact: '', phone: '', email: '', website: '', notes: '' })
    setError(null)
  }

  const handleSave = async () => {
    if ((form.bic ?? '').length > 11) { setError('BIC Code must be 11 characters or fewer'); return }
    setSaving(true); setError(null)
    try {
      await upsertInstitution({ id: editRow?.id ?? undefined, ...form })
      qc.invalidateQueries({ queryKey: ['institutions'] })
      for (const k of ['ratings-history', 'credit-rating', 'triggered-alerts']) qc.invalidateQueries({ queryKey: [k] })
      setEditRow(null)
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
      setError(detail ?? (e instanceof Error ? e.message : 'Save failed'))
    }
    finally { setSaving(false) }
  }

  const [deleteError, setDeleteError] = useState<string | null>(null)

  const handleDelete = async (id: number) => {
    if (!confirm('Delete this institution?')) return
    setDeleteError(null)
    try {
      await deleteRow('institutions', id)
      qc.invalidateQueries({ queryKey: ['institutions'] })
    } catch (e: unknown) {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? (e instanceof Error ? e.message : 'Delete failed')
      setDeleteError(msg)
    }
  }

  // Same "Edit" → "New" flip as PayeesTab's handleDuplicate. handleSave's spread order
  // means form.id (not editRow.id) is what actually wins as the save payload's id, so
  // both must be cleared together to fully detach this from the original row.
  const handleDuplicate = () => {
    if (!editRow) return
    setForm(f => ({ ...f, id: '' }))
    setEditRow(er => er ? { ...er, id: undefined } : er)
    setError(null)
  }

  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  // See PayeesTab's identical comment: memoized so columnDefs keeps a stable reference
  // across re-renders (a fresh array/object every render makes ag-Grid reset all column
  // state, including sort, right after a save/delete-triggered refetch re-renders this
  // component). openEdit/handleDelete are safe to close over from the first render only.
  const institutionColDefs = useMemo(() => [
    { field: 'id', headerName: 'ID', width: 70 },
    { field: 'name', headerName: 'Institution', flex: 2, minWidth: 160 },
    { field: 'type', headerName: 'Type', width: 130 },
    {
      field: 'exposure_eur', headerName: `Exposure (${reportingCurrency}) ⓘ`, width: 150, type: 'numericColumn' as const, filter: 'agNumberColumnFilter',
      headerTooltip: `Total balance across every account at this institution (any account type), converted to your reporting currency (${reportingCurrency}, set in Tools → System → App Settings) — investment accounts count their full holdings market value, not just cash. Read-only, computed from live account data.`,
      valueFormatter: (p: { value: unknown }) => fmtEur(Number(p.value ?? 0)),
      cellClass: (p: { value: unknown }) => { const v = Number(p.value ?? 0); return v < 0 ? 'text-red-600' : v > 0 ? 'text-green-600' : undefined },
    },
    { field: 'bic', headerName: 'BIC', width: 110 },
    { field: 'moodys', headerName: "Moody's", width: 90 },
    { field: 'sp', headerName: 'S&P', width: 80 },
    { field: 'fitch', headerName: 'Fitch', width: 80 },
    { field: 'ratings_checked', headerName: 'Ratings checked', width: 130, valueFormatter: (p: { value: unknown }) => p.value ? fmtDate(String(p.value)) : '' },
    { field: 'website', headerName: 'Website', flex: 1, minWidth: 140 },
    { field: 'contact', headerName: 'Contact', flex: 1, minWidth: 120 },
    {
      colId: 'actions', headerName: '', width: 80, sortable: false, filter: false,
      cellRenderer: (p: { data: Record<string, unknown> }) => (
        <div className="flex gap-1 items-center h-full">
          <button onClick={() => openEdit(p.data)} className="text-blue-500 hover:text-blue-700 p-1"><Pencil size={13} /></button>
          <button onClick={() => handleDelete(Number(p.data.id))} className="text-red-400 hover:text-red-600 p-1"><Trash2 size={13} /></button>
        </div>
      ),
    },
  ], [reportingCurrency]) // eslint-disable-line react-hooks/exhaustive-deps
  const gridCols = useGridColumnState('static-data-institutions', institutionColDefs)
  const gridScroll = useGridScrollState('static-data-institutions')
  const gridFilter = useGridFilterState('static-data-institutions')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-slate-100 bg-slate-50 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input className="pl-8 w-56" placeholder="Search…" value={search} onChange={e => onSearchChange(e.target.value)} />
          </div>
          {deleteError && <span className="text-xs text-red-600 bg-red-50 rounded px-3 py-1">{deleteError}</span>}
          <span className="text-xs text-slate-400 whitespace-nowrap">{countText(shownCount.shown ?? filtered.length, rowsWithExposure.length, 'institutions')} · double-click to edit</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={openNew}><Plus size={13} /> Add Institution</Button>
          {gridFilter.hasFilters && (
            <button onClick={() => gridFilter.clearFilters(gridApi)}
              className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
              ✕ Clear Filters
            </button>
          )}
          <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
          <CopyToExcelButton gridApi={gridApi} />
        </div>
      </div>
      <div className="ag-theme-alpine" style={{ height: '560px', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={filtered} onModelUpdated={shownCount.onModelUpdated}
          getRowId={p => String(p.data.id)}
          onRowClicked={(e: RowClickedEvent) => { if ((e.event as MouseEvent)?.detail === 2) openEdit(e.data as Record<string, unknown>) }}
          initialState={gridScroll.initialState}
          onStateUpdated={gridScroll.onStateUpdated}
          onFilterChanged={gridFilter.onFilterChanged}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          onSortChanged={gridCols.onSortChanged}
          columnDefs={gridCols.colDefs}
          defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
        />
      </div>

      {editRow !== null && (
        <Modal title={form.id ? 'Edit Institution' : 'New Institution'} onClose={() => setEditRow(null)}
          footer={<>
            {form.id && <Button variant="destructive" onClick={() => { setEditRow(null); handleDelete(Number(form.id)) }} disabled={saving}><Trash2 size={14} /> Delete</Button>}
            {form.id && <Button variant="secondary" onClick={handleDuplicate} disabled={saving}><Copy size={14} /> Duplicate</Button>}
            <span className="flex-1" />
            <Button variant="secondary" onClick={() => setEditRow(null)}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving || !form.name?.trim()}><Save size={14} /> {saving ? 'Saving…' : 'Save'}</Button>
          </>}>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <Field label="Name *"><Input value={form.name ?? ''} onChange={e => set('name', e.target.value)} /></Field>
            </div>
            <Field label="Type *">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.type ?? 'Bank'} onChange={e => set('type', e.target.value)}>
                {INSTITUTION_TYPES.map(t => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="BIC Code"><Input value={form.bic ?? ''} onChange={e => set('bic', e.target.value)} placeholder="ABCDGRAA" maxLength={11} /></Field>
            <RatingFields kind="institution" saved={editRow} form={form} set={set} />
            <Field label="Contact"><Input value={form.contact ?? ''} onChange={e => set('contact', e.target.value)} /></Field>
            <Field label="Phone"><Input value={form.phone ?? ''} onChange={e => set('phone', e.target.value)} /></Field>
            <div className="col-span-2">
              <Field label="Email"><Input value={form.email ?? ''} onChange={e => set('email', e.target.value)} /></Field>
            </div>
            <div className="col-span-2">
              <Field label="Website"><Input value={form.website ?? ''} onChange={e => set('website', e.target.value)} placeholder="https://…" /></Field>
            </div>
            <div className="col-span-2">
              <Field label="Notes">
                <textarea className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm resize-none" rows={2} value={form.notes ?? ''} onChange={e => set('notes', e.target.value)} />
              </Field>
            </div>
          </div>
          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </Modal>
      )}
    </div>
  )
}

// ── Issuers Tab ───────────────────────────────────────────────────────────────
function IssuersTab({ search, onSearchChange, deepLinkEditId, onDeepLinkHandled }: {
  search: string; onSearchChange: (v: string) => void
  deepLinkEditId?: string | null; onDeepLinkHandled?: () => void
}) {
  const qc = useQueryClient()
  const [editRow, setEditRow] = useState<Record<string, unknown> | null>(null)
  const [form, setForm] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { data: countryList = [] } = useQuery({ queryKey: ['country-list'], queryFn: getCountryList, staleTime: Infinity })

  const { data = NO_ROWS, isLoading } = useQuery({ queryKey: ['issuers'], queryFn: () => getIssuers() })

  const shownCount = useShownCount()
  const filtered = search
    ? (data as Record<string, unknown>[]).filter(r => Object.values(r).some(v => String(v ?? '').toLowerCase().includes(search.toLowerCase())))
    : data as Record<string, unknown>[]

  const openEdit = (row: Record<string, unknown>) => {
    setEditRow(row)
    setForm(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v != null ? String(v) : ''])))
    setError(null)
  }

  // "?tab=Issuers&edit=123" (the credit rating alerts), as on Institutions.
  if (useOnChange([deepLinkEditId, isLoading, data]) && deepLinkEditId && !isLoading) {
    const row = (data as Record<string, unknown>[]).find(d => String(d.id) === deepLinkEditId)
    if (row) openEdit(row)
  }
  useEffect(() => {
    if (deepLinkEditId && !isLoading) onDeepLinkHandled?.()
  }, [deepLinkEditId, isLoading]) // eslint-disable-line react-hooks/exhaustive-deps

  const openNew = () => {
    setEditRow({})
    setForm({ name: '', moodys: '', sp: '', fitch: '', notes: '', country: '', is_government: '' })
    setError(null)
  }

  const handleSave = async () => {
    setSaving(true); setError(null)
    try {
      await upsertIssuer({ id: editRow?.id ?? undefined, ...form })
      qc.invalidateQueries({ queryKey: ['issuers'] })
      for (const k of ['ratings-history', 'credit-rating', 'triggered-alerts']) qc.invalidateQueries({ queryKey: [k] })
      setEditRow(null)
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
      setError(detail ?? (e instanceof Error ? e.message : 'Save failed'))
    }
    finally { setSaving(false) }
  }

  const [deleteError, setDeleteError] = useState<string | null>(null)

  const handleDelete = async (id: number) => {
    if (!confirm('Delete this issuer?')) return
    setDeleteError(null)
    try {
      await deleteRow('issuers', id)
      qc.invalidateQueries({ queryKey: ['issuers'] })
    } catch (e: unknown) {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? (e instanceof Error ? e.message : 'Delete failed')
      setDeleteError(msg)
    }
  }

  // Same "Edit" → "New" flip as InstitutionsTab's handleDuplicate (see its comment for
  // why both form.id and editRow.id must be cleared together).
  const handleDuplicate = () => {
    if (!editRow) return
    setForm(f => ({ ...f, id: '' }))
    setEditRow(er => er ? { ...er, id: undefined } : er)
    setError(null)
  }

  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  // See PayeesTab's identical comment: memoized so columnDefs keeps a stable reference
  // across re-renders (a fresh array/object every render makes ag-Grid reset all column
  // state, including sort, right after a save/delete-triggered refetch re-renders this
  // component). openEdit/handleDelete are safe to close over from the first render only.
  const issuerColDefs = useMemo(() => [
    { field: 'id', headerName: 'ID', width: 70 },
    { field: 'name', headerName: 'Issuer', flex: 2, minWidth: 200 },
    { field: 'moodys', headerName: "Moody's", width: 90 },
    { field: 'sp', headerName: 'S&P', width: 80 },
    { field: 'fitch', headerName: 'Fitch', width: 80 },
    { field: 'ratings_checked', headerName: 'Ratings checked', width: 130, valueFormatter: (p: { value: unknown }) => p.value ? fmtDate(String(p.value)) : '' },
    { field: 'country', headerName: 'Country', width: 90 },
    { field: 'is_government', headerName: 'Government', width: 110, valueFormatter: (p: { value: unknown }) => p.value == null ? '' : p.value ? 'Yes' : 'No' },
    { field: 'notes', headerName: 'Notes', flex: 2, minWidth: 160 },
    {
      colId: 'actions', headerName: '', width: 80, sortable: false, filter: false,
      cellRenderer: (p: { data: Record<string, unknown> }) => (
        <div className="flex gap-1 items-center h-full">
          <button onClick={() => openEdit(p.data)} className="text-blue-500 hover:text-blue-700 p-1"><Pencil size={13} /></button>
          <button onClick={() => handleDelete(Number(p.data.id))} className="text-red-400 hover:text-red-600 p-1"><Trash2 size={13} /></button>
        </div>
      ),
    },
  ], []) // eslint-disable-line react-hooks/exhaustive-deps
  const gridCols = useGridColumnState('static-data-issuers', issuerColDefs)
  const gridScroll = useGridScrollState('static-data-issuers')
  const gridFilter = useGridFilterState('static-data-issuers')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-slate-100 bg-slate-50 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input className="pl-8 w-56" placeholder="Search…" value={search} onChange={e => onSearchChange(e.target.value)} />
          </div>
          {deleteError && <span className="text-xs text-red-600 bg-red-50 rounded px-3 py-1">{deleteError}</span>}
          <span className="text-xs text-slate-400 whitespace-nowrap">{countText(shownCount.shown ?? filtered.length, (data as unknown[]).length, 'issuers')} · double-click to edit</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={openNew}><Plus size={13} /> Add Issuer</Button>
          {gridFilter.hasFilters && (
            <button onClick={() => gridFilter.clearFilters(gridApi)}
              className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
              ✕ Clear Filters
            </button>
          )}
          <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
          <CopyToExcelButton gridApi={gridApi} />
        </div>
      </div>
      <div className="ag-theme-alpine" style={{ height: '560px', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={filtered} onModelUpdated={shownCount.onModelUpdated}
          getRowId={p => String(p.data.id)}
          onRowClicked={(e: RowClickedEvent) => { if ((e.event as MouseEvent)?.detail === 2) openEdit(e.data as Record<string, unknown>) }}
          initialState={gridScroll.initialState}
          onStateUpdated={gridScroll.onStateUpdated}
          onFilterChanged={gridFilter.onFilterChanged}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          onSortChanged={gridCols.onSortChanged}
          columnDefs={gridCols.colDefs}
          defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
        />
      </div>

      {editRow !== null && (
        <Modal title={form.id ? 'Edit Issuer' : 'New Issuer'} onClose={() => setEditRow(null)}
          footer={<>
            {form.id && <Button variant="destructive" onClick={() => { setEditRow(null); handleDelete(Number(form.id)) }} disabled={saving}><Trash2 size={14} /> Delete</Button>}
            {form.id && <Button variant="secondary" onClick={handleDuplicate} disabled={saving}><Copy size={14} /> Duplicate</Button>}
            <span className="flex-1" />
            <Button variant="secondary" onClick={() => setEditRow(null)}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving || !form.name?.trim()}><Save size={14} /> {saving ? 'Saving…' : 'Save'}</Button>
          </>}>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <Field label="Name *"><Input value={form.name ?? ''} onChange={e => set('name', e.target.value)} /></Field>
            </div>
            <Field label="Country">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.country ?? ''} onChange={e => set('country', e.target.value)}>
                <option value="">— from the bond's ISIN —</option>
                {(countryList as { code: string; name: string }[]).map(c => <option key={c.code} value={c.code}>{c.name}</option>)}
              </select>
            </Field>
            <Field label="Government issuer?">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={form.is_government ?? ''} onChange={e => set('is_government', e.target.value)}>
                <option value="">Decide automatically (name / sector)</option>
                <option value="true">Yes — a state / government</option>
                <option value="false">No — a company</option>
              </select>
            </Field>
            <RatingFields kind="issuer" saved={editRow} form={form} set={set} />
            <div className="col-span-2">
              <Field label="Notes">
                <textarea className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm resize-none" rows={2} value={form.notes ?? ''} onChange={e => set('notes', e.target.value)} />
              </Field>
            </div>
          </div>
          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
        </Modal>
      )}
    </div>
  )
}

// ── Tax Rules Tab ─────────────────────────────────────────────────────────────
type TaxRule = Record<string, unknown>

function TaxRuleField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-xs font-medium text-slate-500 mb-1">{label}</label>
      {children}
    </div>
  )
}

/** A cell of the Tax Categories table: double-click to edit in place, Enter or leaving the cell saves, Esc cancels. */
function TaxRuleCell({ value, kind, display, onSave, nullable = true, align = 'left', title }: {
  value: unknown; kind: 'text' | 'pct' | 'bool'; display: React.ReactNode; onSave: (v: unknown) => void
  nullable?: boolean; align?: 'left' | 'center' | 'right'; title?: string
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const boolText = (v: unknown) => v === true ? 'true' : v === false ? 'false' : ''
  const start = () => { setDraft(kind === 'bool' ? boolText(value) : value != null ? String(value) : ''); setEditing(true) }
  const commit = (text: string) => {
    setEditing(false)
    const next = kind === 'bool' ? (text === '' ? null : text === 'true') : text.trim() === '' ? null : text.trim()
    const same = kind === 'bool' ? next === (value ?? null) : kind === 'pct' ? (next == null ? value == null : value != null && Number(next) === Number(value)) : (next ?? '') === String(value ?? '')
    if (!same) onSave(next)
  }
  const cls = `px-3 py-2 whitespace-nowrap ${align === 'center' ? 'text-center' : align === 'right' ? 'text-right' : 'text-left'}`
  if (!editing) return <td className={`${cls} cursor-cell`} onDoubleClick={start} title={title ?? 'Double-click to edit'}>{display}</td>
  const box = 'w-full min-w-[4.5rem] rounded border border-blue-400 px-1.5 py-0.5 text-xs bg-white'
  return (
    <td className={cls}>
      {kind === 'bool' ? (
        <select autoFocus className={box} value={draft} onChange={e => commit(e.target.value)} onBlur={() => setEditing(false)} onKeyDown={e => e.key === 'Escape' && setEditing(false)}>
          {nullable && <option value="">— n/a —</option>}
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      ) : (
        <input autoFocus className={box} type={kind === 'pct' ? 'number' : 'text'} step={kind === 'pct' ? '0.01' : undefined} value={draft}
          onChange={e => setDraft(e.target.value)} onBlur={() => commit(draft)}
          onKeyDown={e => { if (e.key === 'Enter') commit(draft); else if (e.key === 'Escape') setEditing(false) }} />
      )}
    </td>
  )
}

const EMPTY_TAX_RULE: TaxRule = {
  tax_category: '', display_name: '',
  gains_taxable: null, gains_rate: null, gains_tax_code: null, gains_tax_code_foreign: null, dividend_tax_code: null, dividend_tax_code_foreign: null,
  dividend_local_tax_rate: null, dividend_wht_creditable: null,
  reinvest_taxable: null, income_tax_rate: null, show_in_capital_gains: true, notes: null,
}

function TaxRulesTab() {
  const qc = useQueryClient()
  const { data: rules = [], isLoading } = useQuery<TaxRule[]>({
    queryKey: ['tax-category-rules'], queryFn: getTaxCategoryRules,
  })
  const [editKey, setEditKey] = useState<string | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [form, setForm] = useState<TaxRule>({})
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const set = (k: string, v: unknown) => setForm(f => ({ ...f, [k]: v }))

  const openEdit = (r: TaxRule) => {
    setIsNew(false)
    setEditKey(String(r.tax_category))
    setForm({ ...r })
    setSaveMsg(null)
  }

  const openNew = () => {
    setIsNew(true)
    setEditKey('__new__')
    setForm({ ...EMPTY_TAX_RULE })
    setSaveMsg(null)
  }

  const saveMut = useMutation({
    mutationFn: () => isNew
      ? createTaxCategoryRule(form)
      : updateTaxCategoryRule(String(editKey), form),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tax-category-rules'] })
      setSaveMsg({ ok: true, text: 'Saved.' })
      if (isNew) { setIsNew(false); setEditKey(String(form.tax_category)) }
    },
    onError: (e: Error) => setSaveMsg({ ok: false, text: e.message }),
  })

  const cellMut = useMutation({
    mutationFn: ({ r, field, value }: { r: TaxRule; field: string; value: unknown }) => updateTaxCategoryRule(String(r.tax_category), { ...r, [field]: value }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['tax-category-rules'] }); setSaveMsg(null) },
    onError: (e: Error) => setSaveMsg({ ok: false, text: e.message }),
  })
  const save = (r: TaxRule, field: string) => (value: unknown) => cellMut.mutate({ r, field, value })
  const codeText = (v: unknown) => v ? <span className="text-slate-600">{String(v)}</span> : <span className="text-slate-300">—</span>

  const BoolCell = ({ val }: { val: unknown }) =>
    val === true ? <span className="text-green-600 font-medium">Yes</span>
    : val === false ? <span className="text-slate-400">No</span>
    : <span className="text-slate-300">—</span>

  const PctCell = ({ val }: { val: unknown }) =>
    val != null ? <span>{Number(val).toFixed(2)}%</span> : <span className="text-slate-300">—</span>

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="p-3 sm:p-4 space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-slate-500">
          Investment tax rates applied per security category in reports and corporate actions.
          Changes take effect immediately across all Investment Tax reports. Double-click a cell to edit it.
        </p>
        <Button size="sm" onClick={openNew}><Plus size={13} /> Add Category</Button>
      </div>

      {saveMsg && !saveMsg.ok && !editKey && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{saveMsg.text}</p>}
      <div className="border border-slate-200 rounded-lg overflow-x-auto text-xs">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-slate-500 uppercase tracking-wide">
              <th className="text-left px-3 py-2 border-b border-slate-200">Category</th>
              <th className="text-center px-3 py-2 border-b border-slate-200">Gains Taxable</th>
              <th className="text-right px-3 py-2 border-b border-slate-200">Gains Rate</th>
              <th className="text-left px-3 py-2 border-b border-slate-200" title="The line of the tax return the category's gains go on: the home country's issuers, or every issuer where the next column is empty. Empty: the Tax Return uses the country's built-in line.">Gains Code</th>
              <th className="text-left px-3 py-2 border-b border-slate-200" title="The line for the gains on a foreign issuer's securities. Empty: the same as Gains Code.">Gains Code Foreign</th>
              <th className="text-left px-3 py-2 border-b border-slate-200" title="The line of the tax return the category's dividends go on (a home-country company's, or every company where the next column is empty). Empty: the Tax Return uses the country's built-in line.">Div. Code</th>
              <th className="text-left px-3 py-2 border-b border-slate-200" title="Only for a category that can hold both home and foreign companies: the line for the dividends of foreign companies. Empty: the same as Div. Code.">Div. Code Foreign</th>
              <th className="text-right px-3 py-2 border-b border-slate-200" title="The tax rate on a dividend. It is the default rate when a dividend is entered, so a foreign category holds the usual withholding at the source (Canada 25%, Belgium 30%); the Tax Return charges the home country's own rate (Greece 5%) and credits the foreign tax against it.">Dividend Tax Rate</th>
              <th className="text-center px-3 py-2 border-b border-slate-200">WHT Credit</th>
              <th className="text-center px-3 py-2 border-b border-slate-200">Reinvest Taxable</th>
              <th className="text-right px-3 py-2 border-b border-slate-200" title="The tax rate on interest (bond coupons, deposits) and on crypto staking rewards when received. It does not apply to dividends (Dividend Tax Rate) or to capital gains (Gains Rate).">Interest Tax Rate</th>
              <th className="text-center px-3 py-2 border-b border-slate-200">Show Cap. Gains</th>
              <th className="px-3 py-2 border-b border-slate-200 w-16"></th>
            </tr>
          </thead>
          <tbody>
            {(rules as TaxRule[]).map(r => (
              <tr key={String(r.tax_category)} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-3 py-2 font-medium">
                  <div>{String(r.display_name)}</div>
                  <div className="text-slate-400 font-normal">{String(r.tax_category)}</div>
                </td>
                <TaxRuleCell kind="bool" align="center" value={r.gains_taxable} display={<BoolCell val={r.gains_taxable} />} onSave={save(r, 'gains_taxable')} />
                <TaxRuleCell kind="pct" align="right" value={r.gains_rate} display={<PctCell val={r.gains_rate} />} onSave={save(r, 'gains_rate')} />
                <TaxRuleCell kind="text" value={r.gains_tax_code} display={codeText(r.gains_tax_code)} onSave={save(r, 'gains_tax_code')} />
                <TaxRuleCell kind="text" value={r.gains_tax_code_foreign} display={codeText(r.gains_tax_code_foreign)} onSave={save(r, 'gains_tax_code_foreign')} />
                <TaxRuleCell kind="text" value={r.dividend_tax_code} display={codeText(r.dividend_tax_code)} onSave={save(r, 'dividend_tax_code')} />
                <TaxRuleCell kind="text" value={r.dividend_tax_code_foreign} display={codeText(r.dividend_tax_code_foreign)} onSave={save(r, 'dividend_tax_code_foreign')} />
                <TaxRuleCell kind="pct" align="right" value={r.dividend_local_tax_rate} display={<PctCell val={r.dividend_local_tax_rate} />} onSave={save(r, 'dividend_local_tax_rate')} />
                <TaxRuleCell kind="bool" align="center" value={r.dividend_wht_creditable} display={<BoolCell val={r.dividend_wht_creditable} />} onSave={save(r, 'dividend_wht_creditable')} />
                <TaxRuleCell kind="bool" align="center" value={r.reinvest_taxable} display={<BoolCell val={r.reinvest_taxable} />} onSave={save(r, 'reinvest_taxable')} />
                <TaxRuleCell kind="pct" align="right" value={r.income_tax_rate} display={<PctCell val={r.income_tax_rate} />} onSave={save(r, 'income_tax_rate')} />
                <TaxRuleCell kind="bool" align="center" nullable={false} value={r.show_in_capital_gains ?? true} display={<BoolCell val={r.show_in_capital_gains ?? true} />} onSave={save(r, 'show_in_capital_gains')} />
                <td className="px-3 py-2">
                  <button onClick={() => openEdit(r)} className="text-blue-600 hover:underline flex items-center gap-1">
                    <Pencil size={11} /> Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editKey && (
        <div className="border border-blue-200 rounded-lg p-4 bg-blue-50 space-y-3">
          <p className="text-sm font-semibold text-slate-700">
            {isNew ? 'New Tax Category' : <>Edit: <span className="text-blue-600">{String(form.display_name)}</span><span className="text-slate-400 font-normal ml-2 text-xs">({editKey})</span></>}
          </p>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {isNew && (
              <div className="col-span-2">
                <TaxRuleField label="Category Key (no spaces, e.g. My Category)">
                  <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono"
                    value={String(form.tax_category ?? '')} onChange={e => set('tax_category', e.target.value)}
                    placeholder="e.g. REITs" />
                </TaxRuleField>
              </div>
            )}
            <div className="col-span-2">
              <TaxRuleField label="Display Name">
                <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  value={String(form.display_name ?? '')} onChange={e => set('display_name', e.target.value)} />
              </TaxRuleField>
            </div>
            <TaxRuleField label="Gains Taxable">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.gains_taxable === true ? 'true' : form.gains_taxable === false ? 'false' : ''}
                onChange={e => set('gains_taxable', e.target.value === '' ? null : e.target.value === 'true')}>
                <option value="">— n/a —</option>
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            </TaxRuleField>
            <TaxRuleField label="Gains Rate (%)">
              <input type="number" step="0.01" className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.gains_rate != null ? String(form.gains_rate) : ''}
                onChange={e => set('gains_rate', e.target.value === '' ? null : e.target.value)}
                placeholder="—" />
            </TaxRuleField>
            <TaxRuleField label="Gains Code (tax return line)">
              <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={String(form.gains_tax_code ?? '')} onChange={e => set('gains_tax_code', e.target.value)}
                placeholder="e.g. 829 – 830" />
            </TaxRuleField>
            <TaxRuleField label="Gains Code, foreign issuer">
              <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={String(form.gains_tax_code_foreign ?? '')} onChange={e => set('gains_tax_code_foreign', e.target.value)}
                placeholder="empty: same as Gains Code" />
            </TaxRuleField>
            <TaxRuleField label="Dividend Code (tax return line)">
              <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={String(form.dividend_tax_code ?? '')} onChange={e => set('dividend_tax_code', e.target.value)}
                placeholder="e.g. 291 – 292" />
            </TaxRuleField>
            <TaxRuleField label="Dividend Code, foreign company (empty: same as Dividend Code)">
              <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={String(form.dividend_tax_code_foreign ?? '')} onChange={e => set('dividend_tax_code_foreign', e.target.value)}
                placeholder="e.g. 295 – 296" />
            </TaxRuleField>
            <TaxRuleField label="Dividend Tax Rate (%) — default when a dividend is entered">
              <input type="number" step="0.01" className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.dividend_local_tax_rate != null ? String(form.dividend_local_tax_rate) : ''}
                onChange={e => set('dividend_local_tax_rate', e.target.value === '' ? null : e.target.value)}
                placeholder="—" />
            </TaxRuleField>
            <TaxRuleField label="WHT Creditable">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.dividend_wht_creditable === true ? 'true' : form.dividend_wht_creditable === false ? 'false' : ''}
                onChange={e => set('dividend_wht_creditable', e.target.value === '' ? null : e.target.value === 'true')}>
                <option value="">— n/a —</option>
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            </TaxRuleField>
            <TaxRuleField label="Reinvest Taxable">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.reinvest_taxable === true ? 'true' : form.reinvest_taxable === false ? 'false' : ''}
                onChange={e => set('reinvest_taxable', e.target.value === '' ? null : e.target.value === 'true')}>
                <option value="">— n/a —</option>
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            </TaxRuleField>
            <TaxRuleField label="Interest Tax Rate (%) — interest and crypto rewards, not dividends or gains">
              <input type="number" step="0.01" className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.income_tax_rate != null ? String(form.income_tax_rate) : ''}
                onChange={e => set('income_tax_rate', e.target.value === '' ? null : e.target.value)}
                placeholder="—" />
            </TaxRuleField>
            <TaxRuleField label="Show in Capital Gains">
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={(form.show_in_capital_gains ?? true) ? 'true' : 'false'}
                onChange={e => set('show_in_capital_gains', e.target.value === 'true')}>
                <option value="true">Yes</option>
                <option value="false">No (e.g. CDs — principal return, not a gain event)</option>
              </select>
            </TaxRuleField>
            <div className="col-span-2 md:col-span-4">
              <TaxRuleField label="Notes">
                <textarea className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" rows={2}
                  value={String(form.notes ?? '')} onChange={e => set('notes', e.target.value)} />
              </TaxRuleField>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" disabled={saveMut.isPending} onClick={() => saveMut.mutate()}>
              <Save size={13} /> {saveMut.isPending ? 'Saving…' : 'Save'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => { setEditKey(null); setSaveMsg(null) }}>
              <X size={13} /> Cancel
            </Button>
            {saveMsg && (
              <span className={`text-xs ${saveMsg.ok ? 'text-green-600' : 'text-red-600'}`}>{saveMsg.text}</span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}


// ── Instrument Tax Override Tab ───────────────────────────────────────────────
type InstrumentOverride = { instrument_type: string; tax_category_override: string | null; notes: string | null }

function InstrumentTaxTab() {
  const qc = useQueryClient()
  const { data: overrides = [], isLoading } = useQuery<InstrumentOverride[]>({
    queryKey: ['instrument-type-overrides'], queryFn: getInstrumentTypeOverrides,
  })
  const { data: taxRules = [] } = useQuery<TaxRule[]>({
    queryKey: ['tax-category-rules'], queryFn: getTaxCategoryRules,
  })
  const [editKey, setEditKey] = useState<string | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [form, setForm] = useState<InstrumentOverride>({ instrument_type: '', tax_category_override: null, notes: null })
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const openEdit = (r: InstrumentOverride) => {
    setIsNew(false)
    setEditKey(r.instrument_type)
    setForm({ ...r })
    setSaveMsg(null)
  }

  const openNew = () => {
    setIsNew(true)
    setEditKey('__new__')
    setForm({ instrument_type: '', tax_category_override: null, notes: null })
    setSaveMsg(null)
  }

  const saveMut = useMutation({
    mutationFn: () => isNew
      ? createInstrumentTypeOverride(form as Record<string, unknown>)
      : updateInstrumentTypeOverride(String(editKey), form as Record<string, unknown>),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['instrument-type-overrides'] })
      setSaveMsg({ ok: true, text: 'Saved.' })
      if (isNew) { setIsNew(false); setEditKey(form.instrument_type) }
    },
    onError: (e: Error) => setSaveMsg({ ok: false, text: e.message }),
  })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="p-3 sm:p-4 space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-slate-500">
          When an investment's Instrument Type has an override set here, it takes precedence over the
          underlying security's Tax Category in all reports. Leave override blank to use the security's category.
        </p>
        <Button size="sm" onClick={openNew}><Plus size={13} /> Add Override</Button>
      </div>

      <div className="border border-slate-200 rounded-lg overflow-hidden text-xs">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-slate-500 uppercase tracking-wide">
              <th className="text-left px-3 py-2 border-b border-slate-200">Instrument Type</th>
              <th className="text-left px-3 py-2 border-b border-slate-200">Effective Tax Category</th>
              <th className="text-left px-3 py-2 border-b border-slate-200">Notes</th>
              <th className="px-3 py-2 border-b border-slate-200 w-16"></th>
            </tr>
          </thead>
          <tbody>
            {(overrides as InstrumentOverride[]).map(r => (
              <tr key={r.instrument_type} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-3 py-2 font-medium font-mono">{r.instrument_type}</td>
                <td className="px-3 py-2">
                  {r.tax_category_override
                    ? <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 font-medium">{r.tax_category_override}</span>
                    : <span className="text-slate-400 italic">use security's category</span>}
                </td>
                <td className="px-3 py-2 text-slate-500 max-w-xs truncate">{r.notes ?? '—'}</td>
                <td className="px-3 py-2">
                  <button onClick={() => openEdit(r)} className="text-blue-600 hover:underline flex items-center gap-1">
                    <Pencil size={11} /> Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editKey && (
        <div className="border border-blue-200 rounded-lg p-4 bg-blue-50 space-y-3">
          <p className="text-sm font-semibold text-slate-700">
            {isNew ? 'New Instrument Type Override' : <>Edit: <span className="font-mono text-blue-600">{editKey}</span></>}
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {isNew && (
              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">Instrument Type</label>
                <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono"
                  value={form.instrument_type}
                  onChange={e => setForm(f => ({ ...f, instrument_type: e.target.value }))}
                  placeholder="e.g. CFDOnCrypto" />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Tax Category Override</label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.tax_category_override ?? ''}
                onChange={e => setForm(f => ({ ...f, tax_category_override: e.target.value || null }))}>
                <option value="">— use security's Tax Category —</option>
                {(taxRules as TaxRule[]).map(r => (
                  <option key={String(r.tax_category)} value={String(r.tax_category)}>
                    {String(r.display_name)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Notes</label>
              <input className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                value={form.notes ?? ''}
                onChange={e => setForm(f => ({ ...f, notes: e.target.value || null }))} />
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" disabled={saveMut.isPending} onClick={() => saveMut.mutate()}>
              <Save size={13} /> {saveMut.isPending ? 'Saving…' : 'Save'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => { setEditKey(null); setSaveMsg(null) }}>
              <X size={13} /> Cancel
            </Button>
            {saveMsg && (
              <span className={`text-xs ${saveMsg.ok ? 'text-green-600' : 'text-red-600'}`}>{saveMsg.text}</span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}


// ── Main page ─────────────────────────────────────────────────────────────────
export default function StaticData() {
  const { isAdmin } = useRole()
  const [tab, setTab] = usePersist('static_data_tab', 'Payees')
  const [search, setSearch] = useState('')

  // Deep-link support: "?tab=Payees&edit=123" (used by News' Company/Institution
  // links) switches to that tab and opens that row's edit modal. Cleared once the
  // target tab has consumed it, so it doesn't reopen on a later re-render or a
  // manual tab switch back.
  const [searchParams, setSearchParams] = useSearchParams()
  const deepLinkTab = searchParams.get('tab')
  const deepLinkEditId = searchParams.get('edit')
  useEffect(() => {
    if (deepLinkTab && TABS.includes(deepLinkTab)) setTab(deepLinkTab)
  }, [deepLinkTab]) // eslint-disable-line react-hooks/exhaustive-deps
  const clearDeepLink = () => setSearchParams({}, { replace: true })

  // "&from=register" (the Cash Register's Payee links): remembered past clearDeepLink so
  // the page keeps a Back button, and closing the payee's window returns there.
  const navigate = useNavigate()
  const [cameFromRegister, setCameFromRegister] = useState(searchParams.get('from') === 'register')
  const backToRegister = () => { setCameFromRegister(false); navigate(-1) }

  return (
    <div>
      <PageHeader title="Static Data" subtitle="Master reference data"
        actions={cameFromRegister ? (
          <Button size="sm" variant="secondary" onClick={backToRegister}>
            <ArrowLeft size={13} /> Back to Cash Register
          </Button>
        ) : undefined} />
      <div className="px-3 sm:px-6 py-4 space-y-4">
        <div className="flex gap-1 border-b border-slate-200 overflow-x-auto">
          {TABS.filter(t => isAdmin || t !== 'Clean-up').map(t => (
            <button key={t} onClick={() => setTab(t)}
              className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 transition-colors whitespace-nowrap ${tab === t ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
              {t}
            </button>
          ))}
        </div>

        <Card className="overflow-hidden">
          {tab === 'Payees'       && <PayeesTab search={search} onSearchChange={setSearch}
            deepLinkEditId={deepLinkTab === 'Payees' ? deepLinkEditId : null} onDeepLinkHandled={clearDeepLink}
            onDeepLinkClosed={cameFromRegister ? backToRegister : undefined} />}
          {tab === 'Categories'   && <CategoriesTab search={search} onSearchChange={setSearch} />}
          {tab === 'Institutions' && <InstitutionsTab search={search} onSearchChange={setSearch}
            deepLinkEditId={deepLinkTab === 'Institutions' ? deepLinkEditId : null} onDeepLinkHandled={clearDeepLink} />}
          {tab === 'Issuers' && <IssuersTab search={search} onSearchChange={setSearch}
            deepLinkEditId={deepLinkTab === 'Issuers' ? deepLinkEditId : null} onDeepLinkHandled={clearDeepLink} />}
          {tab === 'Accounts'     && <AccountsTab search={search} onSearchChange={setSearch} />}
          {tab === 'Tax Rules'      && <TaxRulesTab />}
          {tab === 'Instrument Tax' && <InstrumentTaxTab />}
          {tab === 'Clean-up' && isAdmin && <CleanupTab />}
        </Card>
      </div>
    </div>
  )
}
