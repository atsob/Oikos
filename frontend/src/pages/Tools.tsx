import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { usePersist, useSettings } from '@/lib/hooks'
import { SETTINGS_DEFAULTS } from '@/lib/settings'
import ChangeHistory from '@/components/ChangeHistory'
import RecoverRows from '@/components/RecoverRows'
import { errMsg } from '@/lib/errMsg'
import { orderedAlertGroups } from '@/lib/alerts'
import { ChevronDown, ChevronUp } from 'lucide-react'
import type { AppSettings } from '@/lib/settings'
import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  getDbHealth, runDbMaintenance, getReferentialIntegrity, toolsSyncBalances,
  runSql, exportExcel, runBackup,
  getToolsPriceAnomalies, deleteHistoricalPrices,
  getMissingTxPrices, insertMissingPrices,
  getDummyPrices, normalizeInvestments, refreshHoldings,
  getSchedulerJobs, updateSchedulerJob, triggerSchedulerJob, getSchedulerJobLog,
  getBackupDbInfo, getReplicationStatus, listBackups, downloadBackupUrl, deleteBackup, restoreBackup, restoreBackupUpload,
  getInvestmentConsistency, updateInvestmentRow,
  getMissingTransferMirrors, fixTransferMirrors,
  getMissingSplitTransactions, fixSplitTransactions,
  getSplitAmountMismatches, fixSplitAmountMismatches,
  getUnlinkedTransferPairs, linkTransferPairs,
  getTransferSignMismatches, fixTransferSign,
  getMissingInvCashLinks, fixInvCashLinks,
  getMissingInvAccountTarget, fixInvAccountTarget,
  getDuplicateInvCashLinks, fixDuplicateInvCashLinks,
  getLogs,
  getCurrenciesMaster,
  getCountryList,
  getNotifyStatus,
  sendNotifyTest,
  getPayees,
  getSecurities,
} from '@/lib/api'
import { PageHeader, Card, CardHeader, CardTitle, CardBody, Button, Spinner, ColHeader } from '@/components/ui'
import { useSortTable } from '@/lib/uiHooks'
import { cn, todayLocal, fmtDateTime } from '@/lib/utils'
import { AlertText } from '@/components/alerts'
import { useOnChange } from '@/lib/useOnChange'

const NO_ROWS: never[] = []   // one empty list for every render: a `= []` default is a new array each time

// ── Tiny UI helpers ────────────────────────────────────────────────────────────
function Alert({ type, children }: { type: 'success' | 'error' | 'warning' | 'info'; children: React.ReactNode }) {
  const cls = {
    success: 'bg-green-50 border-green-200 text-green-800',
    error: 'bg-red-50 border-red-200 text-red-800',
    warning: 'bg-amber-50 border-amber-200 text-amber-800',
    info: 'bg-blue-50 border-blue-200 text-blue-800',
  }[type]
  return <div className={cn('rounded-md border px-4 py-2.5 text-sm', cls)}>{children}</div>
}

function ConfirmBanner({ message, onYes, onNo, yesLabel = 'Yes', noLabel = 'Cancel', isPending }:
  { message: string; onYes: () => void; onNo: () => void; yesLabel?: string; noLabel?: string; isPending?: boolean }) {
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-4 space-y-3">
      <p className="text-sm text-amber-900">{message}</p>
      <div className="flex gap-2">
        <Button variant="primary" size="sm" onClick={onYes} disabled={isPending}>
          {isPending ? <Spinner size={12} /> : null} {yesLabel}
        </Button>
        <Button variant="secondary" size="sm" onClick={onNo}>
          {noLabel}
        </Button>
      </div>
    </div>
  )
}

type Row = Record<string, unknown>

function DataTable({ rows, hideCols = [] }: { rows: Row[]; hideCols?: string[] }) {
  const { sorted, sortKey, sortDir, toggleSort } = useSortTable(rows ?? [], null)
  if (!rows || rows.length === 0) return <p className="text-sm text-slate-500">No results.</p>
  const cols = Object.keys(rows[0]).filter(c => !hideCols.includes(c))
  return (
    <div className="overflow-auto border border-slate-200 rounded-lg">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 sticky top-0">
          <tr>
            {cols.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} className="px-3 py-2 text-left text-slate-600" />)}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, i) => (
            <tr key={i} className={i % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
              {cols.map(c => (
                <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ── DB Maintenance ─────────────────────────────────────────────────────────────
function DbMaintenance() {
  const { data, isLoading, refetch } = useQuery({ queryKey: ['db-health'], queryFn: getDbHealth })
  const [riResult, setRiResult] = useState<Row[] | null>(null)
  const [riLoading, setRiLoading] = useState(false)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [selectedTable, setSelectedTable] = useState('')
  const [selectedOp, setSelectedOp] = useState('VACUUM ANALYZE')
  const [showIndexes, setShowIndexes] = useState(false)

  const maintMut = useMutation({
    mutationFn: ({ op, table, dbName }: { op: string; table?: string; dbName?: string }) =>
      runDbMaintenance(op, table, dbName),
    onSuccess: (d: { message: string }) => { setMsg({ type: 'success', text: d.message }); refetch() },
    onError: (e: { response?: { data?: { detail?: string } } }) =>
      setMsg({ type: 'error', text: e.response?.data?.detail ?? 'Operation failed' }),
  })

  const balMut = useMutation({
    mutationFn: (target: string) => toolsSyncBalances(target),
    onSuccess: () => setMsg({ type: 'success', text: 'Balances recalculated.' }),
    onError: () => setMsg({ type: 'error', text: 'Failed to recalculate balances.' }),
  })

  const tables = useMemo(() => (data?.tables ?? []).map((r: Row) => r.table_name as string), [data])

  async function runRI() {
    setRiLoading(true)
    try {
      const rows = await getReferentialIntegrity()
      setRiResult(rows)
    } finally {
      setRiLoading(false)
    }
  }

  const riIssues = riResult?.filter(r => typeof r.orphaned_rows === 'number' && (r.orphaned_rows as number) > 0) ?? []
  const riClean = riResult?.filter(r => typeof r.orphaned_rows === 'number' && (r.orphaned_rows as number) === 0) ?? []

  return (
    <div className="space-y-6">
      {msg && <Alert type={msg.type}>{msg.text}</Alert>}

      <Card>
        <CardHeader><CardTitle>📊 Table Health</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          {isLoading ? <Spinner /> : (
            <>
              {(data?.tables ?? []).some((r: Row) => (r.dead_pct as number) > 10) && (
                <Alert type="warning">⚠️ Some tables have &gt;10% dead rows — consider running VACUUM ANALYZE.</Alert>
              )}
              <DataTable rows={data?.tables ?? []} />
              <button className="text-xs text-blue-600 underline" onClick={() => setShowIndexes(v => !v)}>
                {showIndexes ? '▾ Hide' : '▸ Show'} index usage
              </button>
              {showIndexes && <DataTable rows={data?.indexes ?? []} />}
            </>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>⚡ Database-Wide Operations</CardTitle></CardHeader>
        <CardBody>
          <p className="text-xs text-slate-500 mb-4">VACUUM reclaims dead tuples. ANALYZE updates planner statistics. REINDEX rebuilds indexes.</p>
          <div className="flex flex-wrap gap-3">
            {['ANALYZE', 'VACUUM ANALYZE', 'REINDEX DATABASE'].map(op => (
              <Button key={op} variant="secondary" size="sm" disabled={maintMut.isPending}
                onClick={() => maintMut.mutate({ op })}>
                {maintMut.isPending ? <Spinner size={12} /> : null} ▶ {op}
              </Button>
            ))}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>💰 Recalculate Account Balances</CardTitle></CardHeader>
        <CardBody>
          <div className="flex flex-wrap gap-3">
            {[
              { label: 'Cash / Bank / Assets', target: 'cash' },
              { label: 'Brokerage / Investment', target: 'investment' },
              { label: 'Pension', target: 'pension' },
            ].map(({ label, target }) => (
              <Button key={target} variant="secondary" size="sm"
                disabled={balMut.isPending} onClick={() => balMut.mutate(target)}>
                {balMut.isPending ? <Spinner size={12} /> : null} ▶ Recalculate {label}
              </Button>
            ))}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>🎯 Per-Table Operations</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="flex flex-wrap gap-3 items-center">
            <select value={selectedTable} onChange={e => setSelectedTable(e.target.value)}
              className="border border-slate-300 rounded-md px-2 py-1.5 text-sm">
              <option value="">Select table…</option>
              {tables.map((t: string) => <option key={t} value={t}>{t}</option>)}
            </select>
            <select value={selectedOp} onChange={e => setSelectedOp(e.target.value)}
              className="border border-slate-300 rounded-md px-2 py-1.5 text-sm">
              {['VACUUM ANALYZE', 'VACUUM', 'ANALYZE', 'REINDEX TABLE', 'VACUUM FULL'].map(op => (
                <option key={op} value={op}>{op}</option>
              ))}
            </select>
            <Button size="sm" disabled={!selectedTable || maintMut.isPending}
              onClick={() => maintMut.mutate({ op: selectedOp, table: selectedTable })}>
              ▶ Run
            </Button>
          </div>
          {selectedOp === 'VACUUM FULL' && (
            <Alert type="warning">⚠️ VACUUM FULL holds an exclusive lock — no reads or writes possible during this time.</Alert>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>🔗 Referential Integrity Check</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <p className="text-xs text-slate-500">Scans every foreign-key constraint and counts orphaned rows.</p>
          <Button size="sm" variant="secondary" onClick={runRI} disabled={riLoading}>
            {riLoading ? <Spinner size={12} /> : null} 🔍 Run Integrity Check
          </Button>
          {riResult && (
            <>
              {riIssues.length === 0 && riClean.length > 0 && (
                <Alert type="success">✅ All {riClean.length} foreign-key constraints satisfied — no orphaned rows.</Alert>
              )}
              {riIssues.length > 0 && (
                <div>
                  <Alert type="error">❌ {riIssues.length} constraint(s) have orphaned rows</Alert>
                  <div className="mt-2"><DataTable rows={riIssues} /></div>
                </div>
              )}
              {riClean.length > 0 && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-slate-500">✅ {riClean.length} clean constraint(s)</summary>
                  <div className="mt-2"><DataTable rows={riClean} /></div>
                </details>
              )}
            </>
          )}
        </CardBody>
      </Card>
    </div>
  )
}

// ── SQL Interface ──────────────────────────────────────────────────────────────
function SqlInterface() {
  const DEFAULT_SQL = "SELECT table_name\nFROM information_schema.tables\nWHERE table_schema = 'public'\nORDER BY table_name;"
  const [sql, setSql] = useState(DEFAULT_SQL)
  const [result, setResult] = useState<{ type: string; rows?: Row[]; rows_affected?: number; error?: string } | null>(null)

  const runMut = useMutation({
    mutationFn: runSql,
    onSuccess: d => setResult(d),
    onError: (e: { response?: { data?: { detail?: string } }; message?: string }) =>
      setResult({ type: 'error', error: e.response?.data?.detail ?? e.message }),
  })

  function exportCsv() {
    if (!result?.rows) return
    const cols = Object.keys(result.rows[0])
    const csv = [cols.join(','), ...result.rows.map(r => cols.map(c => JSON.stringify(r[c] ?? '')).join(','))].join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'query_result.csv'
    a.click()
  }

  return (
    <Card>
      <CardHeader><CardTitle>🛢 SQL Query Interface</CardTitle></CardHeader>
      <CardBody className="space-y-3">
        <p className="text-xs text-slate-500">SELECT, INSERT, UPDATE and DELETE allowed. DROP, TRUNCATE, ALTER, CREATE blocked.</p>
        <textarea
          value={sql}
          onChange={e => setSql(e.target.value)}
          rows={8}
          spellCheck={false}
          className="w-full font-mono text-sm border border-slate-300 rounded-md p-3 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
        <div className="flex gap-2">
          <Button size="sm" onClick={() => runMut.mutate(sql)} disabled={runMut.isPending}>
            {runMut.isPending ? <Spinner size={12} /> : null} ▶ Run Query
          </Button>
          <Button size="sm" variant="secondary" onClick={() => { setSql(DEFAULT_SQL); setResult(null) }}>
            ✖ Clear
          </Button>
          {result?.rows && result.rows.length > 0 && (
            <Button size="sm" variant="secondary" onClick={exportCsv}>⬇ Export CSV</Button>
          )}
        </div>
        {result?.error && <Alert type="error">{result.error}</Alert>}
        {result?.type === 'dml' && (
          <Alert type="success">✅ Query executed — {result.rows_affected} row(s) affected.</Alert>
        )}
        {result?.type === 'select' && result.rows && (
          <div className="space-y-1">
            <p className="text-xs text-slate-500">{result.rows.length.toLocaleString()} row(s)</p>
            <div className="max-h-96 overflow-auto"><DataTable rows={result.rows} /></div>
          </div>
        )}
      </CardBody>
    </Card>
  )
}

// ── Data Export ────────────────────────────────────────────────────────────────
function DataExport() {
  const [status, setStatus] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function generate() {
    setLoading(true)
    setStatus(null)
    try {
      const blob = await exportExcel()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `oikos_export_${todayLocal()}.xlsx`
      a.click()
      setStatus('Export downloaded.')
    } catch {
      setStatus('Export failed.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>📤 Full Data Export</CardTitle></CardHeader>
      <CardBody className="space-y-3">
        <p className="text-xs text-slate-500">
          Exports all major tables to a single Excel workbook. Historical prices limited to last 2 years.
        </p>
        <Button onClick={generate} disabled={loading}>
          {loading ? <Spinner size={14} /> : null} ⬇️ Generate &amp; Download Export
        </Button>
        {status && <Alert type={status.includes('failed') ? 'error' : 'success'}>{status}</Alert>}
      </CardBody>
    </Card>
  )
}

// ── Backup & Restore ───────────────────────────────────────────────────────────
type BackupEntry = { filename: string; size_mb: number; modified: string }
type DbInfo = { db_name: string; db_user: string; db_host: string; db_port: string; total_mb: number; tables: { table_name: string; size: string; size_bytes: number }[] }

function BackupRestore() {
  const qc = useQueryClient()
  const [subtab, setSubtab] = useState<'create' | 'recover' | 'restore'>('create')
  const [customName, setCustomName] = useState('')
  const [excludeBlobs, setExcludeBlobs] = useState(false)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [confirmUploadRestore, setConfirmUploadRestore] = useState(false)

  const { data: dbInfo } = useQuery<DbInfo>({
    queryKey: ['backup-db-info'], queryFn: getBackupDbInfo, staleTime: 300_000,
  })
  const { data: backups = [], isLoading: listLoading, refetch } = useQuery<BackupEntry[]>({
    queryKey: ['backup-list'], queryFn: listBackups, staleTime: 30_000,
  })

  const createMut = useMutation({
    mutationFn: () => runBackup({ custom_name: customName || undefined, exclude_blobs: excludeBlobs }),
    onSuccess: (d: { filename: string; size_mb: number }) => {
      setMsg({ type: 'success', text: `✅ Backup created: ${d.filename} (${d.size_mb.toFixed(1)} MB)` })
      setCustomName('')
      qc.invalidateQueries({ queryKey: ['backup-list'] })
    },
    onError: (e: { response?: { data?: { detail?: string } } }) =>
      setMsg({ type: 'error', text: e.response?.data?.detail ?? 'Backup failed' }),
  })

  const deleteMut = useMutation({
    mutationFn: (filename: string) => deleteBackup(filename),
    onSuccess: () => { setMsg({ type: 'success', text: 'Backup deleted.' }); setConfirmDelete(null); refetch() },
    onError: () => { setMsg({ type: 'error', text: 'Delete failed.' }); setConfirmDelete(null) },
  })

  const restoreMut = useMutation({
    mutationFn: (filename: string) => restoreBackup(filename),
    onSuccess: (d: { message: string }) => { setMsg({ type: 'success', text: `✅ ${d.message}` }); setConfirmRestore(null) },
    onError: (e: { response?: { data?: { detail?: string } } }) => {
      setMsg({ type: 'error', text: e.response?.data?.detail ?? 'Restore failed' }); setConfirmRestore(null)
    },
  })

  const uploadRestoreMut = useMutation({
    mutationFn: (file: File) => restoreBackupUpload(file),
    onSuccess: (d: { message: string }) => {
      setMsg({ type: 'success', text: `✅ ${d.message}` }); setUploadFile(null); setConfirmUploadRestore(false)
    },
    onError: (e: { response?: { data?: { detail?: string } } }) => {
      setMsg({ type: 'error', text: e.response?.data?.detail ?? 'Restore failed' }); setConfirmUploadRestore(false)
    },
  })

  const tabCls = (t: typeof subtab) => cn(
    'px-4 py-2 text-sm font-medium border-b-2 transition-colors',
    subtab === t ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-600 hover:text-slate-800',
  )

  return (
    <div className="space-y-4">
      {msg && <Alert type={msg.type}>{msg.text}</Alert>}

      <div className="flex gap-1 border-b border-slate-200">
        <button className={tabCls('create')} onClick={() => setSubtab('create')}>📤 Create Backup</button>
        <button className={tabCls('recover')} onClick={() => setSubtab('recover')}>🩹 Recover Rows</button>
        <button className={tabCls('restore')} onClick={() => setSubtab('restore')}>📥 Restore</button>
      </div>

      {subtab === 'recover' && <RecoverRows backups={backups} />}

      {/* ── Create tab ── */}
      {subtab === 'create' && (
        <div className="space-y-4">
          {/* DB connection info */}
          {dbInfo && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { label: 'Database', value: dbInfo.db_name },
                { label: 'User', value: dbInfo.db_user },
                { label: 'Host', value: dbInfo.db_host },
                { label: 'Port', value: dbInfo.db_port },
              ].map(m => (
                <div key={m.label} className="bg-slate-50 border border-slate-200 rounded-lg px-4 py-3">
                  <div className="text-xs text-slate-500 mb-0.5">{m.label}</div>
                  <div className="text-sm font-semibold text-slate-800 font-mono">{m.value}</div>
                </div>
              ))}
            </div>
          )}

          {/* Table sizes collapsible */}
          {dbInfo && (
            <details className="border border-slate-200 rounded-lg">
              <summary className="px-4 py-2.5 text-sm font-medium cursor-pointer select-none flex items-center gap-2">
                📊 Current Database Size
                <span className="ml-auto text-xs font-normal text-slate-500">Total: {dbInfo.total_mb.toFixed(2)} MB</span>
              </summary>
              <div className="px-4 pb-3 pt-1 space-y-1">
                <Alert type="info">Total Database Size: {dbInfo.total_mb.toFixed(2)} MB</Alert>
                <div className="overflow-auto border border-slate-100 rounded-lg max-h-64">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 sticky top-0">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium text-slate-600">Table</th>
                        <th className="px-3 py-2 text-left font-medium text-slate-600">Size</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dbInfo.tables.map((t, i) => (
                        <tr key={t.table_name} className={i % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                          <td className="px-3 py-1.5 text-slate-700 font-mono">{t.table_name}</td>
                          <td className="px-3 py-1.5 text-slate-600">{t.size}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </details>
          )}

          <Card>
            <CardHeader><CardTitle>📤 Create Backup</CardTitle></CardHeader>
            <CardBody className="space-y-4">
              <p className="text-xs text-slate-500">Creates a pg_dump (.dump) backup of the full database in the container's backup directory.</p>
              <div className="flex flex-wrap gap-4 items-end">
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Custom name (optional)</label>
                  <input value={customName} onChange={e => setCustomName(e.target.value)}
                    placeholder="e.g. before_migration"
                    className="border border-slate-300 rounded px-2 py-1.5 text-sm w-56 focus:outline-none focus:border-blue-400" />
                </div>
                <label className="flex items-center gap-2 text-sm pb-1">
                  <input type="checkbox" checked={excludeBlobs} onChange={e => setExcludeBlobs(e.target.checked)} />
                  Exclude price history (smaller file)
                </label>
              </div>
              <Button onClick={() => { setMsg(null); createMut.mutate() }} disabled={createMut.isPending}>
                {createMut.isPending ? <Spinner size={14} /> : null} 💾 Create Backup
              </Button>
            </CardBody>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>📂 Existing Backups</CardTitle>
                <Button size="sm" variant="secondary" onClick={() => refetch()}>↻ Refresh</Button>
              </div>
            </CardHeader>
            <CardBody className="space-y-3">
              {listLoading ? <Spinner /> : backups.length === 0 ? (
                <p className="text-sm text-slate-500">No backups found. Create your first backup above.</p>
              ) : (
                <>
                  {confirmDelete && (
                    <ConfirmBanner
                      message={`Delete "${confirmDelete}"? This cannot be undone.`}
                      onYes={() => deleteMut.mutate(confirmDelete)} onNo={() => setConfirmDelete(null)}
                      yesLabel="🗑 Delete" isPending={deleteMut.isPending} />
                  )}
                  <div className="overflow-auto border border-slate-200 rounded-lg">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-50">
                        <tr>
                          {['Filename', 'Size (MB)', 'Created', ''].map(h => (
                            <th key={h} className="px-3 py-2 text-left font-medium text-slate-600 whitespace-nowrap">{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {backups.map((b, i) => (
                          <tr key={b.filename} className={i % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                            <td className="px-3 py-2 font-mono text-xs text-slate-700">{b.filename}</td>
                            <td className="px-3 py-2 text-slate-600">{b.size_mb.toFixed(2)}</td>
                            <td className="px-3 py-2 text-slate-600 whitespace-nowrap">{b.modified.slice(0, 16).replace('T', ' ')}</td>
                            <td className="px-3 py-2">
                              <div className="flex gap-2">
                                <a href={downloadBackupUrl(b.filename)}
                                  className="text-xs text-blue-600 hover:text-blue-800 underline whitespace-nowrap">
                                  ⬇ Download
                                </a>
                                <button onClick={() => setConfirmDelete(b.filename)}
                                  className="text-xs text-red-500 hover:text-red-700 underline whitespace-nowrap">
                                  🗑 Delete
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </CardBody>
          </Card>
        </div>
      )}

      {/* ── Restore tab ── */}
      {subtab === 'restore' && (
        <div className="space-y-4">
          <Alert type="warning">⚠️ Restoring will overwrite the current database. This action cannot be undone. To bring back only some transactions, use Recover Rows.</Alert>

          <Card>
            <CardHeader><CardTitle>📥 Restore from Existing Backup</CardTitle></CardHeader>
            <CardBody className="space-y-3">
              {listLoading ? <Spinner /> : backups.length === 0 ? (
                <p className="text-sm text-slate-500">No backups available.</p>
              ) : (
                <>
                  {confirmRestore && (
                    <ConfirmBanner
                      message={`Restore "${confirmRestore}"? The current database will be overwritten. This cannot be undone.`}
                      onYes={() => restoreMut.mutate(confirmRestore)} onNo={() => setConfirmRestore(null)}
                      yesLabel="🔄 Yes, restore" isPending={restoreMut.isPending} />
                  )}
                  <div className="overflow-auto border border-slate-200 rounded-lg">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-50">
                        <tr>
                          {['Filename', 'Size (MB)', 'Created', ''].map(h => (
                            <th key={h} className="px-3 py-2 text-left font-medium text-slate-600 whitespace-nowrap">{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {backups.map((b, i) => (
                          <tr key={b.filename} className={i % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                            <td className="px-3 py-2 font-mono text-xs text-slate-700">{b.filename}</td>
                            <td className="px-3 py-2 text-slate-600">{b.size_mb.toFixed(2)}</td>
                            <td className="px-3 py-2 text-slate-600 whitespace-nowrap">{b.modified.slice(0, 16).replace('T', ' ')}</td>
                            <td className="px-3 py-2">
                              <button onClick={() => { setMsg(null); setConfirmRestore(b.filename) }}
                                className="text-xs text-amber-600 hover:text-amber-800 underline whitespace-nowrap"
                                disabled={restoreMut.isPending}>
                                🔄 Restore
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader><CardTitle>📤 Restore from Uploaded File</CardTitle></CardHeader>
            <CardBody className="space-y-3">
              <p className="text-xs text-slate-500">Upload a .dump file from your machine to restore it.</p>
              <input type="file" accept=".dump"
                onChange={e => { setUploadFile(e.target.files?.[0] ?? null); setConfirmUploadRestore(false) }}
                className="text-sm" />
              {uploadFile && (
                <>
                  <p className="text-xs text-slate-600">Selected: <span className="font-mono">{uploadFile.name}</span> ({(uploadFile.size / 1024 / 1024).toFixed(2)} MB)</p>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={confirmUploadRestore} onChange={e => setConfirmUploadRestore(e.target.checked)} />
                    I understand this will overwrite the current database
                  </label>
                  <Button variant="secondary" disabled={!confirmUploadRestore || uploadRestoreMut.isPending}
                    onClick={() => { setMsg(null); uploadRestoreMut.mutate(uploadFile) }}>
                    {uploadRestoreMut.isPending ? <Spinner size={14} /> : null} 🔄 Restore from Uploaded File
                  </Button>
                </>
              )}
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  )
}

// ── Price Quality ──────────────────────────────────────────────────────────────
function PriceQuality() {
  const [threshold, setThreshold] = useState(100)
  const [selectedSecs, setSelectedSecs] = useState<string[]>([])
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: allRows = [], isLoading, refetch } = useQuery({
    queryKey: ['price-anomalies', threshold],
    queryFn: () => getToolsPriceAnomalies(threshold),
    staleTime: 60_000,
  })

  const secNames = useMemo(() => [...new Set((allRows as Row[]).map(r => r.security_name as string))].sort(), [allRows])
  const rows: Row[] = useMemo(
    () => selectedSecs.length ? (allRows as Row[]).filter(r => selectedSecs.includes(r.security_name as string)) : allRows as Row[],
    [allRows, selectedSecs],
  )

  const { sorted: sortedRows, sortKey: pqSK, sortDir: pqSD, toggleSort: pqSort } = useSortTable(rows, 'date', 'desc')

  const delMut = useMutation({
    mutationFn: deleteHistoricalPrices,
    onSuccess: (d: { deleted: number }) => {
      setMsg({ type: 'success', text: `Deleted ${d.deleted} price record(s).` })
      setChecked(new Set()); setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Delete failed.' }); setConfirm(null) },
  })

  function toggleCheck(i: number) {
    setChecked(prev => { const s = new Set(prev); if (s.has(i)) s.delete(i); else s.add(i); return s })
  }

  function doDelete(target: Row[]) {
    delMut.mutate(target.map(r => ({ securities_id: r.securities_id as number, date: r.date as string })))
  }

  if (isLoading) return <Spinner />
  const display = ['security_name', 'date', 'price', 'prev_close', 'next_close', 'pct_vs_prev', 'pct_vs_next', 'source']
  const selectedRows = rows.filter((_, i) => checked.has(i))

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader><CardTitle>🔍 Price Data Quality</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <p className="text-xs text-slate-500">Flags prices that changed by more than the threshold vs the previous or next trading day.</p>
          <div className="flex items-center gap-4">
            <label className="text-sm font-medium">Flag when move exceeds (%):</label>
            <input type="range" min={10} max={1000} step={10} value={threshold}
              onChange={e => { setThreshold(Number(e.target.value)); setChecked(new Set()) }}
              className="w-40" />
            <span className="text-sm font-mono">{threshold}%</span>
          </div>

          {allRows.length === 0 ? (
            <Alert type="success">No prices flagged at the {threshold}% threshold.</Alert>
          ) : (
            <>
              <Alert type="warning">{(allRows as Row[]).length.toLocaleString()} suspicious price record(s) — {secNames.length} security/ies.</Alert>

              <div className="flex flex-wrap gap-2">
                {secNames.map(s => (
                  <button key={s}
                    className={cn('px-2 py-0.5 rounded-full text-xs border transition-colors',
                      selectedSecs.includes(s) ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}
                    onClick={() => setSelectedSecs(prev => prev.includes(s) ? prev.filter(x => x !== s) : [...prev, s])}>
                    {s}
                  </button>
                ))}
                {selectedSecs.length > 0 && (
                  <button className="text-xs text-slate-400 underline" onClick={() => setSelectedSecs([])}>clear filter</button>
                )}
              </div>

              {msg && <Alert type={msg.type}>{msg.text}</Alert>}

              {confirm === 'selected' && (
                <ConfirmBanner
                  message={`Delete ${selectedRows.length} selected price record(s)? This cannot be undone.`}
                  onYes={() => doDelete(selectedRows)} onNo={() => setConfirm(null)}
                  yesLabel="Yes, delete" isPending={delMut.isPending} />
              )}
              {confirm === 'all' && (
                <ConfirmBanner
                  message={`Delete all ${rows.length} listed price record(s)? This cannot be undone.`}
                  onYes={() => doDelete(rows)} onNo={() => setConfirm(null)}
                  yesLabel="Yes, delete all" isPending={delMut.isPending} />
              )}

              <div className="flex gap-2">
                <Button size="sm" variant={checked.size > 0 ? 'destructive' : 'secondary'}
                  disabled={checked.size === 0} onClick={() => setConfirm('selected')}>
                  🗑 Delete {checked.size > 0 ? `${checked.size} selected` : 'selected'}
                </Button>
                <Button size="sm" variant="destructive" onClick={() => setConfirm('all')}>
                  🗑 Delete all {rows.length} listed
                </Button>
              </div>

              <div className="overflow-auto border border-slate-200 rounded-lg max-h-96">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 sticky top-0">
                    <tr>
                      <th className="px-2 py-2 text-left">
                        <input type="checkbox"
                          checked={rows.length > 0 && checked.size === rows.length}
                          onChange={e => setChecked(e.target.checked ? new Set(rows.map((_, i) => i)) : new Set())} />
                      </th>
                      {display.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={pqSK} currentDir={pqSD} onSort={pqSort} className="px-3 py-2 text-left text-slate-600" />)}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedRows.map((row) => { const i = rows.indexOf(row); return (
                      <tr key={i} className={cn(checked.has(i) ? 'bg-red-50' : i % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                        <td className="px-2 py-1.5">
                          <input type="checkbox" checked={checked.has(i)} onChange={() => toggleCheck(i)} />
                        </td>
                        {display.map(c => (
                          <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>
                        ))}
                      </tr>
                    )})}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </CardBody>
      </Card>
    </div>
  )
}

// ── Fill Missing Prices ────────────────────────────────────────────────────────
function FillMissingPrices() {
  const [selectedSecs, setSelectedSecs] = useState<string[]>([])
  const [confirm, setConfirm] = useState<'filtered' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: allRows = [], isLoading, refetch } = useQuery({
    queryKey: ['missing-tx-prices'], queryFn: getMissingTxPrices, staleTime: 60_000,
  })

  const secNames = useMemo(() => [...new Set((allRows as Row[]).map(r => r.security_name as string))].sort(), [allRows])
  const filtered: Row[] = useMemo(
    () => selectedSecs.length ? (allRows as Row[]).filter(r => selectedSecs.includes(r.security_name as string)) : allRows as Row[],
    [allRows, selectedSecs],
  )

  const insMut = useMutation({
    mutationFn: insertMissingPrices,
    onSuccess: (d: { inserted: number }) => {
      setMsg({ type: 'success', text: `Inserted ${d.inserted} price record(s).` })
      setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Insert failed.' }); setConfirm(null) },
  })

  function doInsert(target: Row[]) {
    insMut.mutate(target.map(r => ({ securities_id: r.securities_id as number, date: r.date as string, price: r.price as number })))
  }

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>📥 Fill Missing Prices from Transactions</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Finds transaction dates with no Historical Price entry and fills them from the transaction's Price Per Share.
        </p>
        {allRows.length === 0 ? (
          <Alert type="success">No missing prices found — every transaction date already has a Historical Price entry.</Alert>
        ) : (
          <>
            <Alert type="info">{(allRows as Row[]).length.toLocaleString()} missing price record(s) across {secNames.length} security/ies.</Alert>

            <div className="flex flex-wrap gap-2">
              {secNames.map(s => (
                <button key={s}
                  className={cn('px-2 py-0.5 rounded-full text-xs border transition-colors',
                    selectedSecs.includes(s) ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}
                  onClick={() => setSelectedSecs(prev => prev.includes(s) ? prev.filter(x => x !== s) : [...prev, s])}>
                  {s}
                </button>
              ))}
              {selectedSecs.length > 0 && (
                <button className="text-xs text-slate-400 underline" onClick={() => setSelectedSecs([])}>clear filter</button>
              )}
            </div>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm === 'filtered' && (
              <ConfirmBanner
                message={`Insert ${filtered.length.toLocaleString()} missing price record(s)? Existing prices will not be overwritten.`}
                onYes={() => doInsert(filtered)} onNo={() => setConfirm(null)}
                yesLabel="Yes, insert" isPending={insMut.isPending} />
            )}
            {confirm === 'all' && (
              <ConfirmBanner
                message={`Insert all ${(allRows as Row[]).length.toLocaleString()} missing price records? Existing prices will not be overwritten.`}
                onYes={() => doInsert(allRows as Row[])} onNo={() => setConfirm(null)}
                yesLabel="Yes, insert all" isPending={insMut.isPending} />
            )}

            <div className="flex gap-2">
              <Button size="sm" onClick={() => setConfirm('filtered')}>
                📥 Insert {selectedSecs.length > 0 ? `filtered (${filtered.length})` : 'all'}
              </Button>
              {selectedSecs.length > 0 && (
                <Button size="sm" variant="secondary" onClick={() => setConfirm('all')}>
                  📥 Insert all ({(allRows as Row[]).length})
                </Button>
              )}
            </div>

            <div className="max-h-80 overflow-auto">
              <DataTable rows={filtered} hideCols={['securities_id']} />
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ── Normalize Investments ──────────────────────────────────────────────────────
function NormalizeInvestments() {
  const [tolerancePct, setTolerancePct] = useState(10)
  const [selectedAccs, setSelectedAccs] = useState<string[]>([])
  const [selectedSecs, setSelectedSecs] = useState<string[]>([])
  const [confirm, setConfirm] = useState<'filtered' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: allRows = [], isLoading, refetch } = useQuery({
    queryKey: ['dummy-prices', tolerancePct],
    queryFn: () => getDummyPrices(tolerancePct),
    staleTime: 30_000,
  })

  const accNames = useMemo(() => [...new Set((allRows as Row[]).map(r => r.account_name as string))].sort(), [allRows])
  const filtered1: Row[] = useMemo(
    () => selectedAccs.length ? (allRows as Row[]).filter(r => selectedAccs.includes(r.account_name as string)) : allRows as Row[],
    [allRows, selectedAccs],
  )
  const secNames = useMemo(() => [...new Set(filtered1.map(r => r.security_name as string))].sort(), [filtered1])
  const filtered: Row[] = useMemo(
    () => selectedSecs.length ? filtered1.filter(r => selectedSecs.includes(r.security_name as string)) : filtered1,
    [filtered1, selectedSecs],
  )

  const normMut = useMutation({
    mutationFn: (ids: number[]) => normalizeInvestments(ids),
    onSuccess: (d: { updated: number }) => {
      setMsg({ type: 'success', text: `Updated ${d.updated} investment row(s).` })
      setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Normalize failed.' }); setConfirm(null) },
  })

  const holdMut = useMutation({
    mutationFn: refreshHoldings,
    onSuccess: () => setMsg({ type: 'success', text: 'Holdings recalculated.' }),
  })

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>⚖ Normalize Investment Prices</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Finds transactions with placeholder prices and updates Price Per Share to the actual historical close.
        </p>

        <div className="flex items-center gap-4">
          <label className="text-sm font-medium">Price tolerance vs. historical close (%):</label>
          <input type="range" min={5} max={50} step={1} value={tolerancePct}
            onChange={e => { setTolerancePct(Number(e.target.value)); setSelectedAccs([]); setSelectedSecs([]) }}
            className="w-32" />
          <span className="text-sm font-mono">{tolerancePct}%</span>
        </div>

        {allRows.length === 0 ? (
          <Alert type="success">No investments with dummy prices found.</Alert>
        ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-center">
              {[
                { label: 'Total flagged', value: (allRows as Row[]).length },
                { label: 'Accounts', value: accNames.length },
                { label: 'After filters', value: filtered.length },
              ].map(m => (
                <div key={m.label} className="bg-slate-50 rounded-lg p-3">
                  <div className="text-2xl font-bold text-slate-800">{m.value}</div>
                  <div className="text-xs text-slate-500">{m.label}</div>
                </div>
              ))}
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-600">Filter by account:</p>
              <div className="flex flex-wrap gap-2">
                {accNames.map(a => (
                  <button key={a}
                    className={cn('px-2 py-0.5 rounded-full text-xs border transition-colors',
                      selectedAccs.includes(a) ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}
                    onClick={() => setSelectedAccs(prev => prev.includes(a) ? prev.filter(x => x !== a) : [...prev, a])}>
                    {a}
                  </button>
                ))}
              </div>
              {secNames.length > 0 && (
                <>
                  <p className="text-xs font-medium text-slate-600">Filter by security:</p>
                  <div className="flex flex-wrap gap-2">
                    {secNames.map(s => (
                      <button key={s}
                        className={cn('px-2 py-0.5 rounded-full text-xs border transition-colors',
                          selectedSecs.includes(s) ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}
                        onClick={() => setSelectedSecs(prev => prev.includes(s) ? prev.filter(x => x !== s) : [...prev, s])}>
                        {s}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm === 'filtered' && (
              <ConfirmBanner
                message={`This will overwrite prices and quantities for ${filtered.length.toLocaleString()} investment row(s). Cannot be undone.`}
                onYes={() => normMut.mutate(filtered.map(r => r.investments_id as number))}
                onNo={() => setConfirm(null)} yesLabel="Yes, normalize" isPending={normMut.isPending} />
            )}
            {confirm === 'all' && (
              <ConfirmBanner
                message={`This will overwrite prices and quantities for all ${(allRows as Row[]).length.toLocaleString()} flagged rows. Cannot be undone.`}
                onYes={() => normMut.mutate((allRows as Row[]).map(r => r.investments_id as number))}
                onNo={() => setConfirm(null)} yesLabel="Yes, normalize all" isPending={normMut.isPending} />
            )}

            <div className="flex gap-2 flex-wrap">
              <Button size="sm" onClick={() => setConfirm('filtered')} disabled={filtered.length === 0}>
                ⚖ Normalize {(selectedAccs.length || selectedSecs.length) ? `filtered (${filtered.length})` : 'all'}
              </Button>
              {(selectedAccs.length || selectedSecs.length) > 0 && (
                <Button size="sm" variant="secondary" onClick={() => setConfirm('all')}>
                  ⚖ Normalize all ({(allRows as Row[]).length})
                </Button>
              )}
              <Button size="sm" variant="secondary" onClick={() => holdMut.mutate()} disabled={holdMut.isPending}>
                {holdMut.isPending ? <Spinner size={12} /> : null} 🔄 Refresh Holdings
              </Button>
            </div>

            <div className="max-h-80 overflow-auto">
              <DataTable rows={filtered} hideCols={['investments_id', 'accounts_id', 'securities_id']} />
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ── Investment Data Quality ────────────────────────────────────────────────────
function InvestmentDataQuality() {
  const [accountIds, setAccountIds] = useState<number[]>([])
  const [actionFilter, setActionFilter] = useState<string[]>([])
  const [anomaliesOnly, setAnomaliesOnly] = useState(true)
  const [excludeZeroPrice, setExcludeZeroPrice] = useState(true)
  const [excludeZeroQty, setExcludeZeroQty] = useState(false)
  const [runResult, setRunResult] = useState<Row[] | null>(null)
  const [edits, setEdits] = useState<Record<number, Record<string, number | null>>>({})
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [loading, setLoading] = useState(false)

  const ALL_ACTIONS = ['Buy', 'Sell', 'Dividend', 'IntInc', 'RtrnCap', 'CashIn', 'CashOut', 'MiscExp', 'Reinvest', 'ShrIn', 'ShrOut']
  const EDITABLE = ['quantity', 'price', 'commission', 'total_acc', 'total_sec', 'fx_rate']

  // Accounts derived from results — only accounts that have issues appear as chips
  const invAccounts: { id: number; name: string }[] = useMemo(() => {
    if (!runResult) return []
    const seen = new Map<number, string>()
    runResult.forEach(r => {
      const id = r.accounts_id as number
      if (id != null && !seen.has(id)) seen.set(id, r.account as string)
    })
    return [...seen.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [runResult])

  function applyFilters(rows: Row[]) {
    let d = rows
    if (accountIds.length) d = d.filter(r => accountIds.includes(r.accounts_id as number))
    if (actionFilter.length) d = d.filter(r => actionFilter.includes(r.action as string))
    if (anomaliesOnly) d = d.filter(r => (r.anomalies as string) !== '')
    return d
  }

  function filterAnomalyText(text: string) {
    if (excludeZeroPrice) text = text.replace(/(?:;\s*)?Price is 0 \/ NULL/g, '').replace(/^;\s*/, '').trim().replace(/^; /, '')
    if (excludeZeroQty) text = text.replace(/(?:;\s*)?Quantity is 0 \/ NULL/g, '').replace(/^;\s*/, '').trim().replace(/^; /, '')
    return text
  }

  async function runCheck() {
    setLoading(true)
    setRunResult(null); setEdits({}); setAccountIds([])
    try {
      const rows = await getInvestmentConsistency()
      setRunResult(rows)
    } finally {
      setLoading(false)
    }
  }

  const displayed = useMemo(() => {
    if (!runResult) return []
    return applyFilters(runResult.map(r => ({
      ...r,
      anomalies: filterAnomalyText(r.anomalies as string || ''),
    })))
  }, [runResult, accountIds, actionFilter, anomaliesOnly, excludeZeroPrice, excludeZeroQty])

  const { sorted: idSorted, sortKey: idSK, sortDir: idSD, toggleSort: idSort } = useSortTable(displayed, 'date', 'desc')

  const saveMut = useMutation({
    mutationFn: async () => {
      let saved = 0
      for (const [idStr, changes] of Object.entries(edits)) {
        if (Object.keys(changes).length > 0) {
          await updateInvestmentRow(Number(idStr), changes)
          saved++
        }
      }
      return saved
    },
    onSuccess: (saved: number) => {
      setMsg({ type: 'success', text: `Saved ${saved} row(s). Re-run the check to refresh anomaly flags.` })
      setEdits({}); setRunResult(null)
    },
    onError: () => setMsg({ type: 'error', text: 'Save failed.' }),
  })

  const totalRecords = runResult?.length ?? 0
  const anomalyCount = runResult?.filter(r => filterAnomalyText(r.anomalies as string || '') !== '').length ?? 0

  return (
    <Card>
      <CardHeader><CardTitle>🩺 Investment Data Quality</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">Detects anomalies in Quantity × Price, Commission, Total and FX Rate.</p>

        <div className="flex flex-wrap gap-4 items-center">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={anomaliesOnly} onChange={e => setAnomaliesOnly(e.target.checked)} />
            Anomalies only
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={excludeZeroPrice} onChange={e => setExcludeZeroPrice(e.target.checked)} />
            Exclude "Price is 0 / NULL"
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={excludeZeroQty} onChange={e => setExcludeZeroQty(e.target.checked)} />
            Exclude "Quantity is 0 / NULL"
          </label>
        </div>

        {invAccounts.length > 0 && (
          <div className="flex flex-wrap gap-2 items-center">
            <span className="text-xs text-slate-500 font-medium">Account:</span>
            {invAccounts.map(a => (
              <button key={a.id}
                className={cn('px-2 py-0.5 rounded-full text-xs border transition-colors',
                  accountIds.includes(a.id) ? 'bg-indigo-100 border-indigo-400 text-indigo-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}
                onClick={() => setAccountIds(prev => prev.includes(a.id) ? prev.filter(x => x !== a.id) : [...prev, a.id])}>
                {a.name}
              </button>
            ))}
            {accountIds.length > 0 && <button className="text-xs text-slate-400 underline" onClick={() => setAccountIds([])}>clear</button>}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          {ALL_ACTIONS.map(a => (
            <button key={a}
              className={cn('px-2 py-0.5 rounded-full text-xs border transition-colors',
                actionFilter.includes(a) ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}
              onClick={() => setActionFilter(prev => prev.includes(a) ? prev.filter(x => x !== a) : [...prev, a])}>
              {a}
            </button>
          ))}
          {actionFilter.length > 0 && <button className="text-xs text-slate-400 underline" onClick={() => setActionFilter([])}>clear</button>}
        </div>

        <Button size="sm" onClick={runCheck} disabled={loading}>
          {loading ? <Spinner size={12} /> : null} 🔍 Run Check
        </Button>

        {runResult && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-center">
            {[
              { label: 'Total records', value: totalRecords },
              { label: '⚠️ Anomalies', value: anomalyCount },
              { label: '✅ Clean', value: totalRecords - anomalyCount },
            ].map(m => (
              <div key={m.label} className="bg-slate-50 rounded-lg p-3">
                <div className="text-2xl font-bold text-slate-800">{m.value}</div>
                <div className="text-xs text-slate-500">{m.label}</div>
              </div>
            ))}
          </div>
        )}

        {msg && <Alert type={msg.type}>{msg.text}</Alert>}

        {displayed.length > 0 && (
          <>
            <p className="text-xs text-slate-500">Showing {displayed.length} record(s). Edit numeric fields inline.</p>
            <div className="overflow-auto border border-slate-200 rounded-lg max-h-96">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    {(['date', 'account', 'security', 'action'] as const).map(c => (
                      <ColHeader key={c} label={c} sortKey={c} currentKey={idSK} currentDir={idSD} onSort={idSort} className="px-3 py-2 text-left text-slate-600" />
                    ))}
                    {['quantity', 'price', 'commission', 'total_acc', 'total_sec', 'fx_rate', '⚠️ anomalies', '💡 recommendations'].map(c => (
                      <th key={c} className="px-3 py-2 text-left font-medium text-slate-600 whitespace-nowrap">{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {idSorted.map((row, i) => {
                    const id = row.investments_id as number
                    const rowEdits = edits[id] ?? {}
                    return (
                      <tr key={id ?? i} className={i % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                        {['date', 'account', 'security', 'action'].map(c => (
                          <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>
                        ))}
                        {EDITABLE.map(c => (
                          <td key={c} className="px-1 py-1">
                            <input type="number" step="any"
                              defaultValue={String(rowEdits[c] !== undefined ? rowEdits[c] : (row[c] ?? ''))}
                              className="w-24 border border-transparent rounded px-1 py-0.5 text-xs focus:border-blue-400 focus:outline-none"
                              onChange={e => {
                                const val = e.target.value === '' ? null : Number(e.target.value)
                                setEdits(prev => ({ ...prev, [id]: { ...(prev[id] ?? {}), [c]: val } }))
                              }} />
                          </td>
                        ))}
                        <td className="px-3 py-1.5 text-amber-700 max-w-xs truncate">{String(row.anomalies ?? '')}</td>
                        <td className="px-3 py-1.5 text-blue-700 max-w-xs truncate">{String(row.recommendations ?? '')}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <Button size="sm" onClick={() => saveMut.mutate()} disabled={Object.keys(edits).length === 0 || saveMut.isPending}>
              {saveMut.isPending ? <Spinner size={12} /> : null} 💾 Save Changes
            </Button>
          </>
        )}
        {runResult && displayed.length === 0 && (
          <Alert type="success">No anomalies found — all investment records look consistent!</Alert>
        )}
      </CardBody>
    </Card>
  )
}

// ── Fix Missing Transfer Mirrors ───────────────────────────────────────────────
function FixMissingTransferMirrors() {
  const [filterAcc, setFilterAcc] = useState<string>('')
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null)

  const { data: allRows = [], isLoading, refetch } = useQuery({
    queryKey: ['missing-transfer-mirrors'], queryFn: getMissingTransferMirrors, staleTime: 30_000,
  })

  const tgtAccounts = useMemo(() => {
    const m = new Map<string, string>()
    ;(allRows as Row[]).forEach(r => m.set(r.tgt_acc_id as string, r.target_account as string))
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allRows])

  const rows: Row[] = useMemo(
    () => filterAcc ? (allRows as Row[]).filter(r => String(r.tgt_acc_id) === filterAcc) : allRows as Row[],
    [allRows, filterAcc],
  )

  const { sorted: fmtSorted, sortKey: fmtSK, sortDir: fmtSD, toggleSort: fmtSort } = useSortTable(rows, 'date', 'asc')

  const COLS = ['transactions_id', 'issue_type', 'date', 'source_account', 'payee', 'description', 'source_amount', 'target_account', 'transfers_id']

  const fixMut = useMutation({
    mutationFn: (ids: number[]) => fixTransferMirrors(ids),
    onSuccess: (d: { created: number; errors: string[] }) => {
      setMsg({ type: d.errors.length > 0 ? 'warning' : 'success', text: `Created ${d.created} mirror(s). ${d.errors.join(' ')}` })
      setChecked(new Set()); setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Fix failed.' }); setConfirm(null) },
  })

  const selectedIds = rows.filter((_, i) => checked.has(i)).map(r => r.transactions_id as number)

  if (isLoading) return <Spinner />

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader><CardTitle>🔄 Fix Missing Transfer Mirrors</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <p className="text-xs text-slate-500">
            Detects transactions with Accounts_Id_Target set but no corresponding mirror transaction. Creates the missing mirror row.
          </p>

          {allRows.length === 0 ? (
            <Alert type="success">✅ No missing transfer mirrors found.</Alert>
          ) : (
            <>
              <Alert type="warning">⚠️ {rows.length.toLocaleString()} transaction(s) missing their mirror leg.</Alert>

              <div className="flex items-center gap-3">
                <label className="text-sm font-medium">Filter by target account:</label>
                <select value={filterAcc} onChange={e => { setFilterAcc(e.target.value); setChecked(new Set()) }}
                  className="border border-slate-300 rounded-md px-2 py-1.5 text-sm">
                  <option value="">All accounts</option>
                  {tgtAccounts.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
              </div>

              {msg && <Alert type={msg.type}>{msg.text}</Alert>}

              {confirm === 'selected' && (
                <ConfirmBanner
                  message={`Create ${selectedIds.length} mirror transaction(s) for selected rows? Cannot be undone.`}
                  onYes={() => fixMut.mutate(selectedIds)} onNo={() => setConfirm(null)}
                  yesLabel="✅ Yes, create" isPending={fixMut.isPending} />
              )}
              {confirm === 'all' && (
                <ConfirmBanner
                  message={`Create ${rows.length} mirror transaction(s) for all listed rows? Cannot be undone.`}
                  onYes={() => fixMut.mutate(rows.map(r => r.transactions_id as number))}
                  onNo={() => setConfirm(null)} yesLabel="✅ Yes, create all" isPending={fixMut.isPending} />
              )}

              <div className="flex gap-2">
                <Button size="sm" variant={checked.size > 0 ? 'primary' : 'secondary'}
                  disabled={checked.size === 0} onClick={() => setConfirm('selected')}>
                  🔄 Fix {checked.size > 0 ? `${checked.size} selected` : 'selected'}
                </Button>
                {filterAcc && (
                  <Button size="sm" onClick={() => setConfirm('all')}>
                    🔄 Fix all {rows.length} for this account
                  </Button>
                )}
              </div>

              <div className="overflow-auto border border-slate-200 rounded-lg max-h-96">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 sticky top-0">
                    <tr>
                      <th className="px-2 py-2"><input type="checkbox"
                        checked={rows.length > 0 && checked.size === rows.length}
                        onChange={e => setChecked(e.target.checked ? new Set(rows.map((_, i) => i)) : new Set())} /></th>
                      {COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={fmtSK} currentDir={fmtSD} onSort={fmtSort} className="px-3 py-2 text-left text-slate-600" />)}
                    </tr>
                  </thead>
                  <tbody>
                    {fmtSorted.map((row) => { const i = rows.indexOf(row); return (
                      <tr key={i} className={cn(checked.has(i) ? 'bg-blue-50' : i % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                        <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(i)} onChange={() => {
                          setChecked(prev => { const s = new Set(prev); if (s.has(i)) s.delete(i); else s.add(i); return s })
                        }} /></td>
                        {COLS.map(c => <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>)}
                      </tr>
                    )})}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </CardBody>
      </Card>

      <UnlinkedTransferPairs />
    </div>
  )
}

// ── Fix Missing Split Transactions ─────────────────────────────────────────────
function FixMissingSplitTransactions() {
  const navigate = useNavigate()
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null)

  const { data: rows = [], isLoading, refetch } = useQuery({
    queryKey: ['missing-split-transactions'], queryFn: getMissingSplitTransactions, staleTime: 30_000,
  })
  const allRows = rows as Row[]

  const { sorted: fmtSorted, sortKey: fmtSK, sortDir: fmtSD, toggleSort: fmtSort } = useSortTable(allRows, 'date', 'desc')

  const COLS = ['corporate_actions_id', 'securities_name', 'action_type', 'date', 'ratio_new', 'ratio_old', 'affected_accounts', 'existing_unlinked_entries', 'description']

  const fixMut = useMutation({
    mutationFn: (ids: number[]) => fixSplitTransactions(ids),
    onSuccess: (d: { created: number; errors: string[] }) => {
      setMsg({ type: d.errors.length > 0 ? 'warning' : 'success', text: `Created ${d.created} transaction(s). ${d.errors.join(' ')}` })
      setChecked(new Set()); setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Fix failed.' }); setConfirm(null) },
  })

  const selectedIds = allRows.filter((_, i) => checked.has(i)).map(r => r.corporate_actions_id as number)

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>🔀 Splits/Reverse Splits Missing Transactions</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Detects Split/Reverse Split records with no linked investment transactions — recorded but never applied to
          holdings (e.g. downloaded from Yahoo, or logged manually without using Preview → Execute). Applying inserts
          the required ShrIn/ShrOut transaction for every account that held the security as of the effective date.
          Accounts that already have an unlinked ShrIn/ShrOut on that exact date (a split entered manually before
          this tool existed) are skipped automatically to avoid double-counting — see{' '}
          <b>existing_unlinked_entries</b> and check those accounts by hand.
        </p>

        {allRows.length === 0 ? (
          <Alert type="success">✅ No splits are missing their transactions.</Alert>
        ) : (
          <>
            <Alert type="warning">⚠️ {allRows.length.toLocaleString()} split(s) with no linked transactions.</Alert>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm === 'selected' && (
              <ConfirmBanner
                message={`Apply ${selectedIds.length} split(s) — insert the required ShrIn/ShrOut transactions? Cannot be undone.`}
                onYes={() => fixMut.mutate(selectedIds)} onNo={() => setConfirm(null)}
                yesLabel="✅ Yes, apply" isPending={fixMut.isPending} />
            )}
            {confirm === 'all' && (
              <ConfirmBanner
                message={`Apply all ${allRows.length} split(s) — insert the required ShrIn/ShrOut transactions? Cannot be undone.`}
                onYes={() => fixMut.mutate(allRows.map(r => r.corporate_actions_id as number))}
                onNo={() => setConfirm(null)} yesLabel="✅ Yes, apply all" isPending={fixMut.isPending} />
            )}

            <div className="flex gap-2">
              <Button size="sm" variant={checked.size > 0 ? 'primary' : 'secondary'}
                disabled={checked.size === 0} onClick={() => setConfirm('selected')}>
                🔀 Apply {checked.size > 0 ? `${checked.size} selected` : 'selected'}
              </Button>
              <Button size="sm" onClick={() => setConfirm('all')}>
                🔀 Apply all {allRows.length}
              </Button>
            </div>

            <div className="overflow-auto border border-slate-200 rounded-lg max-h-96">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    <th className="px-2 py-2"><input type="checkbox"
                      checked={allRows.length > 0 && checked.size === allRows.length}
                      onChange={e => setChecked(e.target.checked ? new Set(allRows.map((_, i) => i)) : new Set())} /></th>
                    {COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={fmtSK} currentDir={fmtSD} onSort={fmtSort} className="px-3 py-2 text-left text-slate-600" />)}
                  </tr>
                </thead>
                <tbody>
                  {fmtSorted.map((row) => { const i = allRows.indexOf(row); return (
                    <tr key={i} className={cn(checked.has(i) ? 'bg-blue-50' : i % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                      <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(i)} onChange={() => {
                        setChecked(prev => { const s = new Set(prev); if (s.has(i)) s.delete(i); else s.add(i); return s })
                      }} /></td>
                      {COLS.map(c => (
                        <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">
                          {c === 'securities_name' ? (
                            <button onClick={() => navigate(`/securities/${row.securities_id}`)}
                              className="text-blue-600 hover:underline text-left">
                              {String(row[c] ?? '')}
                            </button>
                          ) : String(row[c] ?? '')}
                        </td>
                      ))}
                    </tr>
                  )})}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

function FixSplitAmountMismatches() {
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null)

  const { data: rows = [], isLoading, refetch } = useQuery({
    queryKey: ['split-amount-mismatches'], queryFn: getSplitAmountMismatches, staleTime: 30_000,
  })
  const allRows = rows as Row[]

  const { sorted: samSorted, sortKey: samSK, sortDir: samSD, toggleSort: samSort } = useSortTable(allRows, 'date', 'desc')

  const COLS = ['transactions_id', 'date', 'account', 'payee', 'description', 'total_amount', 'splits_sum', 'diff', 'split_count']

  const fixMut = useMutation({
    mutationFn: (ids: number[]) => fixSplitAmountMismatches(ids),
    onSuccess: (d: { fixed: number; errors: string[] }) => {
      setMsg({ type: d.errors.length > 0 ? 'warning' : 'success', text: `Fixed ${d.fixed} transaction(s) — single-split ones had their split corrected to the full total; multi-split ones got an uncategorized split added for the remainder (assign it a category via the Register). ${d.errors.join(' ')}` })
      setChecked(new Set()); setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Fix failed.' }); setConfirm(null) },
  })

  const selectedIds = allRows.filter((_, i) => checked.has(i)).map(r => r.transactions_id as number)

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>🧮 Fix Split Amount Mismatches</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Detects cash transactions where the existing Splits don't sum to the transaction's Total_Amount — e.g. a
          category was assigned but only for part of the amount. Excludes transfers and transactions with zero
          splits (see the Dashboard's Uncategorized Transactions panel for those instead). Applying corrects a
          <b> single-split</b> transaction by setting that split's own amount to the full total — a lone split was
          almost certainly meant to cover the whole transaction. For a <b>multi-split</b> transaction, it's unclear
          which existing split drifted, so instead a new, uncategorized split is added for the remainder, leaving
          the existing splits untouched — go to the Register afterwards to assign it a category. Total_Amount is
          never changed either way.
        </p>

        {allRows.length === 0 ? (
          <Alert type="success">✅ No split amount mismatches found.</Alert>
        ) : (
          <>
            <Alert type="warning">⚠️ {allRows.length.toLocaleString()} transaction(s) with splits that don't sum to the total.</Alert>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm === 'selected' && (
              <ConfirmBanner
                message={`Fix ${selectedIds.length} transaction(s) — insert an uncategorized split for the remainder on each?`}
                onYes={() => fixMut.mutate(selectedIds)} onNo={() => setConfirm(null)}
                yesLabel="✅ Yes, fix" isPending={fixMut.isPending} />
            )}
            {confirm === 'all' && (
              <ConfirmBanner
                message={`Fix all ${allRows.length} transaction(s) — insert an uncategorized split for the remainder on each?`}
                onYes={() => fixMut.mutate(allRows.map(r => r.transactions_id as number))}
                onNo={() => setConfirm(null)} yesLabel="✅ Yes, fix all" isPending={fixMut.isPending} />
            )}

            <div className="flex gap-2">
              <Button size="sm" variant={checked.size > 0 ? 'primary' : 'secondary'}
                disabled={checked.size === 0} onClick={() => setConfirm('selected')}>
                🧮 Fix {checked.size > 0 ? `${checked.size} selected` : 'selected'}
              </Button>
              <Button size="sm" onClick={() => setConfirm('all')}>
                🧮 Fix all {allRows.length}
              </Button>
            </div>

            <div className="overflow-auto border border-slate-200 rounded-lg max-h-96">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    <th className="px-2 py-2"><input type="checkbox"
                      checked={allRows.length > 0 && checked.size === allRows.length}
                      onChange={e => setChecked(e.target.checked ? new Set(allRows.map((_, i) => i)) : new Set())} /></th>
                    {COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={samSK} currentDir={samSD} onSort={samSort} className="px-3 py-2 text-left text-slate-600" />)}
                  </tr>
                </thead>
                <tbody>
                  {samSorted.map((row) => { const i = allRows.indexOf(row); return (
                    <tr key={i} className={cn(checked.has(i) ? 'bg-blue-50' : i % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                      <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(i)} onChange={() => {
                        setChecked(prev => { const s = new Set(prev); if (s.has(i)) s.delete(i); else s.add(i); return s })
                      }} /></td>
                      {COLS.map(c => (
                        <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">
                          {String(row[c] ?? '')}
                        </td>
                      ))}
                    </tr>
                  )})}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

function UnlinkedTransferPairs() {
  const [filterAcc, setFilterAcc] = useState<string>('')
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: allRows = [], isLoading, refetch } = useQuery({
    queryKey: ['unlinked-transfer-pairs'], queryFn: getUnlinkedTransferPairs, staleTime: 30_000,
  })

  const tgtAccounts = useMemo(() => {
    const m = new Map<string, string>()
    ;(allRows as Row[]).forEach(r => m.set(r.tgt_acc_id as string, r.target_account as string))
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allRows])

  // Deduplicate: show each pair only once (lower src_tx_id wins)
  const deduped: Row[] = useMemo(() => {
    const seen = new Set<string>()
    return (allRows as Row[]).filter(r => {
      const a = r.src_tx_id as number, b = r.candidate_tx_id as number
      const key = `${Math.min(a, b)}-${Math.max(a, b)}`
      if (seen.has(key)) return false
      seen.add(key); return true
    })
  }, [allRows])

  const rows: Row[] = useMemo(
    () => filterAcc ? deduped.filter(r => String(r.tgt_acc_id) === filterAcc) : deduped,
    [deduped, filterAcc],
  )

  const { sorted: utpSorted, sortKey: utpSK, sortDir: utpSD, toggleSort: utpSort } = useSortTable(rows, 'date', 'asc')

  const UTP_COLS = ['src_tx_id', 'date', 'source_account', 'description', 'source_amount', 'target_account', 'candidate_tx_id', 'candidate_amount', 'candidate_desc', 'transfers_id']

  const linkMut = useMutation({
    mutationFn: (pairs: Row[]) => linkTransferPairs(pairs.map(r => ({
      src_tx_id: r.src_tx_id as number, candidate_tx_id: r.candidate_tx_id as number,
      transfers_id: r.transfers_id as number, src_acc_id: r.src_acc_id as number, tgt_acc_id: r.tgt_acc_id as number,
    }))),
    onSuccess: (d: { linked: number; errors: string[] }) => {
      setMsg({ type: 'success', text: `Linked ${d.linked} pair(s). ${d.errors.join(' ')}` })
      setChecked(new Set()); setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Link failed.' }); setConfirm(null) },
  })

  if (isLoading) return <Spinner />

  const selectedRows = rows.filter((_, i) => checked.has(i))

  return (
    <Card>
      <CardHeader><CardTitle>🔗 Unlinked Transfer Pairs</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Both legs exist but are not linked — the target transaction lacks a Transfers_Id back-link. Matching is done by date + absolute amount.
        </p>

        {allRows.length === 0 ? (
          <Alert type="success">✅ No unlinked transfer pairs found.</Alert>
        ) : (
          <>
            <Alert type="warning">⚠️ {rows.length.toLocaleString()} unlinked pair(s) found.</Alert>

            <div className="flex items-center gap-3">
              <label className="text-sm font-medium">Filter by target account:</label>
              <select value={filterAcc} onChange={e => { setFilterAcc(e.target.value); setChecked(new Set()) }}
                className="border border-slate-300 rounded-md px-2 py-1.5 text-sm">
                <option value="">All accounts</option>
                {tgtAccounts.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </div>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm === 'selected' && (
              <ConfirmBanner
                message={`Link ${selectedRows.length} selected pair(s)? This will UPDATE existing transactions. Cannot be undone.`}
                onYes={() => linkMut.mutate(selectedRows)} onNo={() => setConfirm(null)}
                yesLabel="✅ Yes, link" isPending={linkMut.isPending} />
            )}
            {confirm === 'all' && (
              <ConfirmBanner
                message={`Link all ${rows.length} pair(s) for this account? Cannot be undone.`}
                onYes={() => linkMut.mutate(rows)} onNo={() => setConfirm(null)}
                yesLabel="✅ Yes, link all" isPending={linkMut.isPending} />
            )}

            <div className="flex gap-2">
              <Button size="sm" disabled={checked.size === 0} onClick={() => setConfirm('selected')}>
                🔗 Link {checked.size > 0 ? `${checked.size} selected` : 'selected'}
              </Button>
              {filterAcc && (
                <Button size="sm" onClick={() => setConfirm('all')}>
                  🔗 Link all {rows.length} for this account
                </Button>
              )}
            </div>

            <div className="overflow-auto border border-slate-200 rounded-lg max-h-72">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    <th className="px-2 py-2"><input type="checkbox"
                      checked={rows.length > 0 && checked.size === rows.length}
                      onChange={e => setChecked(e.target.checked ? new Set(rows.map((_, i) => i)) : new Set())} /></th>
                    {UTP_COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={utpSK} currentDir={utpSD} onSort={utpSort} className="px-3 py-2 text-left text-slate-600" />)}
                  </tr>
                </thead>
                <tbody>
                  {utpSorted.map((row) => { const i = rows.indexOf(row); return (
                    <tr key={i} className={cn(checked.has(i) ? 'bg-blue-50' : i % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                      <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(i)} onChange={() => {
                        setChecked(prev => { const s = new Set(prev); if (s.has(i)) s.delete(i); else s.add(i); return s })
                      }} /></td>
                      {UTP_COLS.map(c => <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>)}
                    </tr>
                  )})}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ── Fix Investment Account Target ───────────────────────────────────────────────
function FixInvAccountTarget() {
  const [confirm, setConfirm] = useState(false)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: rows = [], isLoading, refetch } = useQuery({
    queryKey: ['missing-inv-account-target'], queryFn: getMissingInvAccountTarget, staleTime: 30_000,
  })

  const { sorted, sortKey: sk, sortDir: sd, toggleSort } = useSortTable(rows as Row[], 'date', 'desc')

  const fixMut = useMutation({
    mutationFn: fixInvAccountTarget,
    onSuccess: (d: { updated: number }) => {
      setMsg({ type: 'success', text: `✅ Fixed ${d.updated} transaction(s).` })
      setConfirm(false); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Fix failed.' }); setConfirm(false) },
  })

  const COLS = ['date', 'cash_account', 'action', 'security', 'total_amount', 'investment_account']

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>🏦 Fix Missing Investment Account on Cash Transactions</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Finds linked cash transactions (Dividend, IntInc, RtrnCap, MiscInc, CashIn, Sell) where
          Accounts_Id_Target is NULL. Sets it to the originating investment account so the "Transfer To"
          column shows correctly in the Cash Register.
        </p>

        {(rows as Row[]).length === 0 ? (
          <Alert type="success">✅ No affected transactions found.</Alert>
        ) : (
          <>
            <Alert type="warning">⚠️ {(rows as Row[]).length} cash transaction(s) missing their investment account reference.</Alert>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm ? (
              <ConfirmBanner
                message={`Set Accounts_Id_Target on ${(rows as Row[]).length} transaction(s)? Cannot be undone.`}
                onYes={() => fixMut.mutate()}
                onNo={() => setConfirm(false)}
                yesLabel="✅ Yes, fix all"
                isPending={fixMut.isPending}
              />
            ) : (
              <Button size="sm" onClick={() => setConfirm(true)}>
                🔧 Fix all {(rows as Row[]).length} transaction(s)
              </Button>
            )}

            <div className="overflow-auto border border-slate-200 rounded-lg max-h-72">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    {COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={sk} currentDir={sd} onSort={toggleSort} className="px-3 py-2 text-left text-slate-600" />)}
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((row, i) => (
                    <tr key={i} className={i % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                      {COLS.map(c => <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ── Fix Transfer Sign Mismatches ───────────────────────────────────────────────
function FixTransferSignMismatches() {
  const [filterAcc, setFilterAcc] = useState<string>('')
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [flipChoice, setFlipChoice] = useState<'TX1' | 'TX2'>('TX1')
  const [confirm, setConfirm] = useState(false)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: allRows = [], isLoading, refetch } = useQuery({
    queryKey: ['transfer-sign-mismatches'], queryFn: getTransferSignMismatches, staleTime: 30_000,
  })

  const accounts = useMemo(() => {
    const m = new Map<string, string>()
    ;(allRows as Row[]).forEach(r => {
      m.set(r.acc1_id as string, r.account1 as string)
      m.set(r.acc2_id as string, r.account2 as string)
    })
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allRows])

  const rows: Row[] = useMemo(
    () => filterAcc ? (allRows as Row[]).filter(r => String(r.acc1_id) === filterAcc || String(r.acc2_id) === filterAcc) : allRows as Row[],
    [allRows, filterAcc],
  )

  const { sorted: ftsSorted, sortKey: ftsSK, sortDir: ftsSD, toggleSort: ftsSort } = useSortTable(rows, 'date', 'asc')

  const FTS_COLS = ['mismatch_type', 'date', 'transfers_id', 'tx1_id', 'account1', 'amount1', 'tx2_id', 'account2', 'amount2', 'payee', 'description']

  const selectedRows = rows.filter((_, i) => checked.has(i))

  const fixMut = useMutation({
    mutationFn: () => {
      const txIds = selectedRows.map(r => flipChoice === 'TX1' ? r.tx1_id as number : r.tx2_id as number)
      const allAccIds = [...new Set(selectedRows.flatMap(r => [r.acc1_id as number, r.acc2_id as number]))]
      return fixTransferSign(txIds, allAccIds)
    },
    onSuccess: (d: { flipped: number; errors: string[] }) => {
      setMsg({ type: 'success', text: `Flipped sign for ${d.flipped} transaction(s). ${d.errors.join(' ')}` })
      setChecked(new Set()); setConfirm(false); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Fix failed.' }); setConfirm(false) },
  })

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>🔀 Fix Transfer Sign Mismatches</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Finds linked transfer pairs where both legs have the same sign. For a correct transfer one leg must be positive and the other negative.
        </p>

        {allRows.length === 0 ? (
          <Alert type="success">✅ No transfer sign mismatches found.</Alert>
        ) : (
          <>
            <Alert type="warning">⚠️ {rows.length.toLocaleString()} transfer pair(s) have mismatched signs.</Alert>

            <div className="flex items-center gap-3">
              <label className="text-sm font-medium">Filter by account:</label>
              <select value={filterAcc} onChange={e => { setFilterAcc(e.target.value); setChecked(new Set()) }}
                className="border border-slate-300 rounded-md px-2 py-1.5 text-sm">
                <option value="">All accounts</option>
                {accounts.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </div>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            <div className="overflow-auto border border-slate-200 rounded-lg max-h-72">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    <th className="px-2 py-2"><input type="checkbox"
                      checked={rows.length > 0 && checked.size === rows.length}
                      onChange={e => setChecked(e.target.checked ? new Set(rows.map((_, i) => i)) : new Set())} /></th>
                    {FTS_COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={ftsSK} currentDir={ftsSD} onSort={ftsSort} className="px-3 py-2 text-left text-slate-600" />)}
                  </tr>
                </thead>
                <tbody>
                  {ftsSorted.map((row) => { const i = rows.indexOf(row); return (
                    <tr key={i} className={cn(checked.has(i) ? 'bg-blue-50' : i % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                      <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(i)} onChange={() => {
                        setChecked(prev => { const s = new Set(prev); if (s.has(i)) s.delete(i); else s.add(i); return s })
                      }} /></td>
                      {FTS_COLS.map(c => <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>)}
                    </tr>
                  )})}
                </tbody>
              </table>
            </div>

            {selectedRows.length > 0 && (
              <>
                <div className="flex items-center gap-4">
                  <span className="text-sm font-medium">{selectedRows.length} pair(s) selected. Flip sign of:</span>
                  {(['TX1', 'TX2'] as const).map(opt => (
                    <label key={opt} className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" checked={flipChoice === opt} onChange={() => setFlipChoice(opt)} />
                      {opt === 'TX1' ? 'TX1 (Account 1)' : 'TX2 (Account 2)'}
                    </label>
                  ))}
                </div>
                <Button size="sm" onClick={() => setConfirm(true)}>
                  🔀 Flip Sign for {selectedRows.length} Selected ({flipChoice})
                </Button>
                {confirm && (
                  <ConfirmBanner
                    message={`This will negate Total_Amount, Total_Amount_Target, and all Splits amounts for ${selectedRows.length} transaction(s). Cannot be undone.`}
                    onYes={() => fixMut.mutate()} onNo={() => setConfirm(false)}
                    yesLabel="✅ Yes, flip" isPending={fixMut.isPending} />
                )}
              </>
            )}
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ── Fix Missing Investment Cash Links ─────────────────────────────────────────
function FixMissingInvCashLinks() {
  const [filterAcc, setFilterAcc] = useState<string>('')
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: allRows = [], isLoading, refetch } = useQuery({
    queryKey: ['missing-inv-cash-links'], queryFn: getMissingInvCashLinks, staleTime: 30_000,
  })

  const invAccounts = useMemo(() => {
    const m = new Map<string, string>()
    ;(allRows as Row[]).forEach(r => m.set(r.inv_acc_id as string, `${r.investment_account} → ${r.cash_account}`))
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allRows])

  const rows: Row[] = useMemo(
    () => filterAcc ? (allRows as Row[]).filter(r => String(r.inv_acc_id) === filterAcc) : allRows as Row[],
    [allRows, filterAcc],
  )

  const { sorted: fmlSorted, sortKey: fmlSK, sortDir: fmlSD, toggleSort: fmlSort } = useSortTable(rows, 'date', 'asc')

  const FML_COLS = ['investments_id', 'investment_account', 'date', 'action', 'security', 'inv_amount', 'candidate_tx_id', 'cash_account', 'candidate_amount', 'candidate_payee', 'candidate_description']

  const linkMut = useMutation({
    mutationFn: (pairs: { investments_id: number; candidate_tx_id: number }[]) => fixInvCashLinks(pairs),
    onSuccess: (d: { linked: number; errors: string[] }) => {
      setMsg({ type: 'success', text: `Linked ${d.linked} investment entr(y/ies). ${d.errors.join(' ')}` })
      setChecked(new Set()); setConfirm(null); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Link failed.' }); setConfirm(null) },
  })

  const selectedRows = rows.filter((_, i) => checked.has(i))

  function buildPairs(target: Row[]) {
    return target.map(r => ({ investments_id: r.investments_id as number, candidate_tx_id: r.candidate_tx_id as number }))
  }

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>🔗 Fix Missing Investment Cash Links</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Finds unlinked investment entries where a matching cash transaction exists on the linked cash account. Updates Investments.Transactions_Id — no new rows created.
        </p>

        {allRows.length === 0 ? (
          <Alert type="success">✅ No linkable pairs found.</Alert>
        ) : (
          <>
            <Alert type="warning">⚠️ {rows.length.toLocaleString()} potential link(s) found.</Alert>

            <div className="flex items-center gap-3">
              <label className="text-sm font-medium">Filter by investment account:</label>
              <select value={filterAcc} onChange={e => { setFilterAcc(e.target.value); setChecked(new Set()) }}
                className="border border-slate-300 rounded-md px-2 py-1.5 text-sm">
                <option value="">All accounts</option>
                {invAccounts.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </div>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm === 'selected' && (
              <ConfirmBanner
                message={`Link ${selectedRows.length} investment entr(y/ies) to existing cash transactions? Cannot be undone.`}
                onYes={() => linkMut.mutate(buildPairs(selectedRows))} onNo={() => setConfirm(null)}
                yesLabel="✅ Yes, link" isPending={linkMut.isPending} />
            )}
            {confirm === 'all' && (
              <ConfirmBanner
                message={`Link all ${rows.length} pair(s) for this account? Cannot be undone.`}
                onYes={() => linkMut.mutate(buildPairs(rows))} onNo={() => setConfirm(null)}
                yesLabel="✅ Yes, link all" isPending={linkMut.isPending} />
            )}

            <div className="flex gap-2">
              <Button size="sm" disabled={checked.size === 0} onClick={() => setConfirm('selected')}>
                🔗 Link {checked.size > 0 ? `${checked.size} selected` : 'selected'}
              </Button>
              {filterAcc && (
                <Button size="sm" onClick={() => setConfirm('all')}>
                  🔗 Link all {rows.length} for this account
                </Button>
              )}
            </div>

            <div className="overflow-auto border border-slate-200 rounded-lg max-h-72">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    <th className="px-2 py-2"><input type="checkbox"
                      checked={rows.length > 0 && checked.size === rows.length}
                      onChange={e => setChecked(e.target.checked ? new Set(rows.map((_, i) => i)) : new Set())} /></th>
                    {FML_COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={fmlSK} currentDir={fmlSD} onSort={fmlSort} className="px-3 py-2 text-left text-slate-600" />)}
                  </tr>
                </thead>
                <tbody>
                  {fmlSorted.map((row) => { const i = rows.indexOf(row); return (
                    <tr key={i} className={cn(checked.has(i) ? 'bg-blue-50' : i % 2 === 0 ? 'bg-white' : 'bg-slate-50')}>
                      <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(i)} onChange={() => {
                        setChecked(prev => { const s = new Set(prev); if (s.has(i)) s.delete(i); else s.add(i); return s })
                      }} /></td>
                      {FML_COLS.map(c => <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{String(row[c] ?? '')}</td>)}
                    </tr>
                  )})}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ── Fix Duplicate Investment Cash Links ─────────────────────────────────────────
function FixDuplicateInvCashLinks() {
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [confirm, setConfirm] = useState(false)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: rows = NO_ROWS, isLoading, refetch } = useQuery({
    queryKey: ['duplicate-inv-cash-links'], queryFn: getDuplicateInvCashLinks, staleTime: 30_000,
  })

  const { sorted, sortKey: sk, sortDir: sd, toggleSort } = useSortTable(rows as Row[], 'transactions_id', 'asc')

  const COLS = ['investments_id', 'transactions_id', 'date', 'action', 'security', 'investment_account', 'inv_amount', 'tx_amount', 'tx_description', 'amount_matches']

  // Rows whose sign/amount doesn't match the shared transaction are the ones that
  // actually need detaching — default the checkboxes to just those, since the row
  // that DOES match is presumably the transaction's real owner and should stay put.
  const mismatchIds = useMemo(
    () => new Set((rows as Row[]).filter(r => !r.amount_matches).map(r => r.investments_id as number)),
    [rows],
  )
  if (useOnChange(mismatchIds)) setChecked(new Set(mismatchIds))

  const fixMut = useMutation({
    mutationFn: (ids: number[]) => fixDuplicateInvCashLinks(ids),
    onSuccess: (d: { fixed: number; errors: string[] }) => {
      setMsg({ type: 'success', text: `✅ Fixed ${d.fixed} investment entr(y/ies) with a fresh cash transaction. ${d.errors.join(' ')}` })
      setConfirm(false); refetch()
    },
    onError: () => { setMsg({ type: 'error', text: 'Fix failed.' }); setConfirm(false) },
  })

  if (isLoading) return <Spinner />

  return (
    <Card>
      <CardHeader><CardTitle>🧩 Fix Duplicate Investment Cash Links</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Finds cash transactions claimed by more than one Investments row (e.g. a same-day CD
          rollover whose Sell and Buy got cross-linked to a single cash entry instead of one each).
          Detaches the selected row(s) and creates a brand-new, correctly-signed cash transaction for
          each — the row you leave unchecked keeps the original transaction.
        </p>

        {(rows as Row[]).length === 0 ? (
          <Alert type="success">✅ No duplicate links found.</Alert>
        ) : (
          <>
            <Alert type="warning">⚠️ {(rows as Row[]).length} row(s) across {new Set((rows as Row[]).map(r => r.transactions_id)).size} shared transaction(s) found.</Alert>

            {msg && <Alert type={msg.type}>{msg.text}</Alert>}

            {confirm && (
              <ConfirmBanner
                message={`Detach ${checked.size} selected row(s) and give each its own cash transaction? Cannot be undone.`}
                onYes={() => fixMut.mutate([...checked])} onNo={() => setConfirm(false)}
                yesLabel="✅ Yes, fix selected" isPending={fixMut.isPending} />
            )}

            <Button size="sm" disabled={checked.size === 0} onClick={() => setConfirm(true)}>
              🔧 Fix {checked.size > 0 ? `${checked.size} selected` : 'selected'}
            </Button>

            <div className="overflow-auto border border-slate-200 rounded-lg max-h-72">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 sticky top-0">
                  <tr>
                    <th className="px-2 py-2"></th>
                    {COLS.map(c => <ColHeader key={c} label={c} sortKey={c} currentKey={sk} currentDir={sd} onSort={toggleSort} className="px-3 py-2 text-left text-slate-600" />)}
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((row) => {
                    const id = row.investments_id as number
                    return (
                      <tr key={id} className={cn(checked.has(id) ? 'bg-blue-50' : 'bg-white')}>
                        <td className="px-2 py-1.5"><input type="checkbox" checked={checked.has(id)} onChange={() => {
                          setChecked(prev => { const s = new Set(prev); if (s.has(id)) s.delete(id); else s.add(id); return s })
                        }} /></td>
                        {COLS.map(c => <td key={c} className="px-3 py-1.5 text-slate-700 whitespace-nowrap">{c === 'amount_matches' ? (row[c] ? '✓' : '✗ MISMATCH') : String(row[c] ?? '')}</td>)}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

// ── Log Viewer ─────────────────────────────────────────────────────────────────
const LOG_LEVELS = ['ERROR', 'WARNING', 'INFO', 'DEBUG']

// `job` in the address (/tools?log=<task>) shows the log of that scheduled task only.
function LogViewer() {
  const [params, setParams] = useSearchParams()
  const job = params.get('log') ?? ''
  const navigate = useNavigate()
  const opened = useLocation().key !== 'default'          // from a link in the app: Back returns there
  const pickJob = (id: string) => setParams({ log: id }, { replace: true })
  const { data: jobs = [] } = useQuery<Row[]>({ queryKey: ['scheduler-jobs'], queryFn: getSchedulerJobs, staleTime: 15_000 })
  return (
    <Card>
      <CardHeader><CardTitle>📋 Log Viewer</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="log-task" className="text-sm font-medium">Show:</label>
          <select id="log-task" value={job} onChange={e => pickJob(e.target.value)}
            className="border border-slate-300 rounded-md px-2 py-1.5 text-sm max-w-full">
            <option value="">Everything</option>
            <optgroup label="One scheduled task">
              {[...jobs].sort((a, b) => String(a.name).localeCompare(String(b.name))).map(j =>
                <option key={String(j.job_id)} value={String(j.job_id)}>{String(j.name)}</option>)}
            </optgroup>
          </select>
          {job && opened && <Button size="sm" variant="secondary" onClick={() => navigate(-1)}>← Back</Button>}
        </div>
        {job ? <TaskLog key={job} job={job} row={jobs.find(j => j.job_id === job)} /> : <FullLog />}
      </CardBody>
    </Card>
  )
}

function LevelButtons({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-sm font-medium">Level:</span>
      <div className="flex gap-1">
        {LOG_LEVELS.map(l => (
          <button key={l}
            className={cn('px-2 py-0.5 rounded text-xs border transition-colors',
              value.includes(l) ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}
            onClick={() => onChange(value.includes(l) ? value.filter(x => x !== l) : [...value, l])}>
            {l}
          </button>
        ))}
      </div>
    </div>
  )
}

function saveLog(text: string, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
  a.download = name
  a.click()
}

const LOG_BOX = 'bg-slate-900 text-green-400 text-xs rounded-lg p-4 overflow-auto max-h-[calc(100dvh-380px)] min-h-32 whitespace-pre-wrap break-words'

function TaskLog({ job, row }: { job: string; row?: Row }) {
  const [allRuns, setAllRuns] = useState(false)
  const [levels, setLevels] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['scheduler-job-log', job, allRuns, levels.join(','), search],
    queryFn: () => getSchedulerJobLog(job, { all_runs: allRuns, level: levels.join(',') || undefined, search: search || undefined, lines: 5000 }),
    staleTime: 5_000, placeholderData: keepPreviousData, refetchInterval: q => (q.state.data?.running ? 3_000 : false),
  })
  const qc = useQueryClient()
  const running = !!data?.running
  const ended = !!data && !running
  useEffect(() => { if (ended) qc.invalidateQueries({ queryKey: ['scheduler-jobs'] }) }, [ended, qc])          // read its result
  const failed = row?.last_status === 'error'
  return (
    <div className="space-y-4">
      {running ? <Alert type="info">Running now. The log below updates by itself.</Alert> : row && (row.last_run
        ? <Alert type={failed ? 'error' : 'success'}>
            <b>{failed ? 'The last run failed' : 'The last run went well'}</b> ({String(row.last_run).slice(0, 16)})
            {row.last_message && row.last_message !== 'Completed OK' ? <>: <span className="break-words">{String(row.last_message)}</span></> : '.'}
          </Alert>
        : <Alert type="info">This task has not run yet.</Alert>)}
      <div className="flex flex-wrap gap-4 items-center">
        <div className="flex gap-1">
          {([[false, 'Last run'], [true, 'All runs']] as const).map(([v, label]) => (
            <button key={label} onClick={() => setAllRuns(v)}
              className={cn('px-2.5 py-0.5 rounded text-xs border transition-colors',
                allRuns === v ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50')}>{label}</button>
          ))}
        </div>
        <LevelButtons value={levels} onChange={setLevels} />
        <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search…" aria-label="Search in the log"
          className="border border-slate-300 rounded-md px-2 py-1.5 text-sm w-40" />
        <Button size="sm" variant="secondary" onClick={() => refetch()}>{isFetching ? <Spinner size={12} /> : null} Refresh</Button>
      </div>
      {error ? (
        <Alert type="error">
          {(error as { response?: unknown }).response
            ? <>Could not read the log: {errMsg(error, 'the server gave no reason')}</>
            : <>Your browser could not reach Oikos. Press Refresh to try again; if that does not help, reload the page: your sign-in or connection may have ended.</>}
        </Alert>
      ) : isLoading ? <Spinner /> : (
        <>
          {!!data?.runs && <p className="text-xs text-slate-500">{data.lines} line(s) shown · {data.runs} run(s) kept{data.more ? ` · ${data.more} older line(s) left out` : ''}</p>}
          <pre className={LOG_BOX}>
            {data?.text || (data?.runs ? '(no lines match the current filters)' : '(nothing kept yet: the log of a task starts with its next run)')}
          </pre>
          {data?.text && <Button size="sm" variant="secondary" onClick={() => saveLog(data.text, `${job}.log`)}>⬇️ Download log</Button>}
        </>
      )}
    </div>
  )
}

function FullLog() {
  const [lines, setLines] = useState(500)
  const [levelFilter, setLevelFilter] = useState<string[]>(['ERROR', 'WARNING'])
  const [search, setSearch] = useState('')
  const [fileFilter, setFileFilter] = useState<'all' | 'app' | 'scheduler'>('all')

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['logs', lines, levelFilter.join(','), search, fileFilter],
    queryFn: () => getLogs(lines, levelFilter.length ? levelFilter.join(',') : undefined, search || undefined, fileFilter),
    staleTime: 10_000,
  })

  const logs = data as { sources_found?: Record<string, string>; lines?: number } | undefined
  const sourcesFound: Record<string, string> = logs?.sources_found ?? {}
  const noFilesFound = Object.keys(sourcesFound).length === 0

  return (
    <div className="space-y-4">
        <p className="text-xs text-slate-500">Shows application and scheduler logs from the app data directory.</p>

        <div className="flex flex-wrap gap-4 items-center">
          <div className="flex items-center gap-2">
            <label className="text-sm font-medium">File:</label>
            <div className="flex gap-1">
              {(['all', 'app', 'scheduler'] as const).map(f => {
                const found = f === 'all' ? Object.keys(sourcesFound).length > 0 : !!sourcesFound[f]
                return (
                  <button key={f}
                    className={cn('px-2.5 py-0.5 rounded text-xs border transition-colors relative',
                      fileFilter === f ? 'bg-blue-100 border-blue-400 text-blue-800' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50',
                      !found && 'opacity-40')}
                    onClick={() => setFileFilter(f)}
                    title={found ? undefined : 'Log file not found'}>
                    {{ all: 'Both', app: 'App', scheduler: 'Scheduler' }[f]}
                    {!found && <span className="ml-0.5 text-red-400">✗</span>}
                  </button>
                )
              })}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-sm font-medium">Last N lines:</label>
            <input type="number" min={50} max={50000} step={100} value={lines}
              onChange={e => setLines(Number(e.target.value))}
              className="w-24 border border-slate-300 rounded-md px-2 py-1.5 text-sm" />
          </div>
          <LevelButtons value={levelFilter} onChange={setLevelFilter} />
          <div className="flex items-center gap-2">
            <label className="text-sm font-medium">Search:</label>
            <input type="text" value={search} onChange={e => setSearch(e.target.value)}
              placeholder="keyword…"
              className="border border-slate-300 rounded-md px-2 py-1.5 text-sm w-40" />
          </div>
          <Button size="sm" variant="secondary" onClick={() => refetch()}>Refresh</Button>
        </div>

        {isLoading ? <Spinner /> : (
          <>
            {noFilesFound && (
              <Alert type="warning">
                No log files found. Make sure <code>APP_DATA_DIR</code> is set correctly and the scheduler container has written at least one log entry.
              </Alert>
            )}
            {!noFilesFound && (
              <p className="text-xs text-slate-500">
                Available: {Object.entries(sourcesFound).map(([k, v]) => <span key={k} title={v} className="mr-2"><strong>{k}</strong></span>)}
                · {logs?.lines ?? 0} line(s) shown
              </p>
            )}
            <pre className={LOG_BOX}>
              {data?.text || '(no lines match the current filters)'}
            </pre>
            {data?.text && (
              <Button size="sm" variant="secondary" onClick={() => saveLog(data.text, fileFilter === 'all' ? 'combined.log' : `${fileFilter}.log`)}>⬇️ Download log</Button>
            )}
          </>
        )}
    </div>
  )
}

// ── App Settings ──────────────────────────────────────────────────────────────
function AppSettingsPanel() {
  const [saved, setSaved] = useSettings()
  const [form, setForm] = useState<AppSettings>(saved)
  const { data: currencyRows = [] } = useQuery<Record<string, unknown>[]>({ queryKey: ['currencies-master'], queryFn: getCurrenciesMaster })
  const { data: notifyStatus } = useQuery({ queryKey: ['notify-status'], queryFn: getNotifyStatus, staleTime: 60_000 })
  const [tgMsg, setTgMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const { data: countryRows = [] } = useQuery<{ code: string; name: string }[]>({ queryKey: ['country-list'], queryFn: getCountryList, staleTime: Infinity })
  const { data: payeeRows = [] } = useQuery<Record<string, unknown>[]>({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: securityRows = [] } = useQuery<Record<string, unknown>[]>({ queryKey: ['securities'], queryFn: () => getSecurities(), staleTime: 300_000 })
  const [dirty, setDirty] = useState(false)
  const [saved_, setSaved_] = useState(false)

  const set = (k: keyof AppSettings, v: string | number | boolean | string[] | Record<string, boolean>) => {
    setForm(f => ({ ...f, [k]: v }))
    setDirty(true)
    setSaved_(false)
  }

  const alertGroups = orderedAlertGroups(form.alertGroupOrder)
  const moveAlertGroup = (i: number, by: number) => {
    const ids = alertGroups.map(g => g.id)
    ;[ids[i], ids[i + by]] = [ids[i + by], ids[i]]
    set('alertGroupOrder', ids)
  }

  const handleSave = () => {
    setSaved(form)
    setDirty(false)
    setSaved_(true)
    setTimeout(() => setSaved_(false), 2000)
  }

  const handleReset = () => {
    setForm({ ...SETTINGS_DEFAULTS })
    setDirty(true)
    setSaved_(false)
  }

  const preview = (n: number) => {
    const { decimalSep, thousandSep } = form
    const [i, d] = Math.abs(n).toFixed(2).split('.')
    const th = i.replace(/\B(?=(\d{3})+(?!\d))/g, thousandSep)
    return `${n < 0 ? '-' : ''}€${th}${decimalSep}${d}`
  }

  const previewDate = (iso: string) => {
    const [y, m, d] = iso.split('-')
    if (form.dateFormat === 'DD/MM/YYYY') return `${d}/${m}/${y}`
    if (form.dateFormat === 'MM/DD/YYYY') return `${m}/${d}/${y}`
    return iso
  }

  return (
    <Card>
      <CardHeader><CardTitle>⚙️ Application Settings</CardTitle></CardHeader>
      <CardBody>
        <div className="space-y-6 max-w-lg">

          {/* Number formatting */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Number Formatting</h3>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Decimal separator</label>
                <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  value={form.decimalSep} onChange={e => set('decimalSep', e.target.value)}>
                  <option value=",">, (comma) — 1.234,56</option>
                  <option value=".">. (dot) — 1,234.56</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Thousand separator</label>
                <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  value={form.thousandSep} onChange={e => set('thousandSep', e.target.value)}>
                  <option value=".">. (dot)</option>
                  <option value=",">, (comma)</option>
                  <option value=" ">  (space)</option>
                  <option value="">None</option>
                </select>
              </div>
            </div>
            <p className="mt-2 text-xs text-slate-400">Preview: {preview(1234567.89)} · {preview(-0.5)}</p>
          </div>

          {/* Date format */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Date Format</h3>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.dateFormat} onChange={e => set('dateFormat', e.target.value)}>
              <option value="DD/MM/YYYY">DD/MM/YYYY (European)</option>
              <option value="YYYY-MM-DD">YYYY-MM-DD (ISO)</option>
              <option value="MM/DD/YYYY">MM/DD/YYYY (US)</option>
            </select>
            <p className="mt-2 text-xs text-slate-400">Preview: {previewDate('2026-06-29')}</p>
          </div>

          {/* Calendar */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Calendar</h3>
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Week starts on</label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
                value={form.weekStartDay} onChange={e => set('weekStartDay', Number(e.target.value))}>
                <option value={1}>Monday</option>
                <option value={0}>Sunday</option>
                <option value={6}>Saturday</option>
              </select>
            </div>
          </div>

          {/* Benchmark */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Benchmark</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Compare against</label>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-md"
              value={form.defaultBenchmarkId ?? 0} onChange={e => set('defaultBenchmarkId', Number(e.target.value))}>
              <option value={0}>Vanguard FTSE All-World (VWCE) — the default</option>
              {(['ETF', 'Market Index'] as const).map(t => (
                <optgroup key={t} label={t === 'ETF' ? 'ETFs' : 'Indexes'}>
                  {securityRows.filter(s => String(s.type) === t && s.is_active !== false).sort((a, b) => String(a.name).localeCompare(String(b.name)))
                    .map(s => <option key={String(s.id)} value={Number(s.id)}>{String(s.name)}{s.ticker ? ` (${String(s.ticker)})` : ''}</option>)}
                </optgroup>
              ))}
            </select>
            <p className="mt-2 text-xs text-slate-400">
              What "did it beat the market?" means: the Action backtest measures each security's return in EUR against this one, over the same
              window. Any report can pick another for itself, and "the average of what is tested" is offered there too.
            </p>
          </div>

          {/* Dashboard alerts */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Dashboard Alerts</h3>
            <p className="text-xs font-medium text-slate-500">Show these alert groups on the Dashboard, in this order:</p>
            <ol className="mt-1 max-w-xs">
              {alertGroups.map((g, i) => (
                <li key={g.id} className="flex items-center gap-1 text-sm">
                  <label className="flex-1 flex items-center gap-2 cursor-pointer py-1">
                    <input type="checkbox" className="rounded"
                      checked={form.dashboardAlertGroups?.[g.id] !== false}
                      onChange={e => set('dashboardAlertGroups', { ...(form.dashboardAlertGroups ?? {}), [g.id]: e.target.checked })} />
                    {g.label}
                  </label>
                  <button type="button" className="p-1.5 rounded text-slate-500 hover:bg-slate-100 disabled:opacity-25" disabled={i === 0} onClick={() => moveAlertGroup(i, -1)}
                    title="Move up" aria-label={`Move ${g.label} up`}><ChevronUp size={16} /></button>
                  <button type="button" className="p-1.5 rounded text-slate-500 hover:bg-slate-100 disabled:opacity-25" disabled={i === alertGroups.length - 1} onClick={() => moveAlertGroup(i, 1)}
                    title="Move down" aria-label={`Move ${g.label} down`}><ChevronDown size={16} /></button>
                </li>
              ))}
            </ol>
            {!!form.alertGroupOrder?.length && <button type="button" className="mt-1 text-xs text-blue-600 hover:underline" onClick={() => set('alertGroupOrder', [])}>Back to the default order</button>}
            <p className="mt-2 text-xs text-slate-400">
              The Alerts page and the Telegram messages follow the same order.
              All groups are shown by default. A group you untick is hidden from the Dashboard's alert panel only — the alerts are
              still raised, so Telegram (below) is unaffected, the Alerts page (sidebar) still lists every group, and ticking it again brings them back.
            </p>
          </div>

          {/* Telegram alerts */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Telegram Alerts</h3>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" checked={form.telegramAlerts} onChange={e => set('telegramAlerts', e.target.checked)} className="rounded" />
              Message me when Market Watch or Local Market Watch turns red, or leaves red
            </label>
            <p className="mt-3 text-xs font-medium text-slate-500">Also send new Dashboard alerts from these groups (each alert once):</p>
            <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 max-w-md">
              {alertGroups.map(({ id: g, label }) => (
                <label key={g} className="flex items-center gap-2 text-sm cursor-pointer">
                  <input type="checkbox" className="rounded" disabled={!form.telegramAlerts}
                    checked={!!form.telegramAlertGroups?.[g]}
                    onChange={e => set('telegramAlertGroups', { ...(form.telegramAlertGroups ?? {}), [g]: e.target.checked })} />
                  {label}
                </label>
              ))}
            </div>
            <div className="mt-2 flex items-center gap-3">
              <button type="button" className="px-3 py-1.5 text-sm rounded border border-slate-300 hover:bg-slate-50 disabled:opacity-50" disabled={!notifyStatus?.configured}
                onClick={() => { setTgMsg(null); sendNotifyTest().then(() => setTgMsg({ ok: true, text: 'Sent — check Telegram.' })).catch((e: { response?: { data?: { detail?: string } } }) => setTgMsg({ ok: false, text: e.response?.data?.detail ?? 'Could not send.' })) }}>
                Send test message
              </button>
              <span className={`text-xs ${notifyStatus?.configured ? 'text-green-700' : 'text-amber-700'}`}>
                {notifyStatus ? (notifyStatus.configured ? 'Bot configured' : 'Not configured — set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env and restart') : ''}
              </span>
              {tgMsg && <span className={`text-xs ${tgMsg.ok ? 'text-green-700' : 'text-red-600'}`}>{tgMsg.text}</span>}
            </div>
            <p className="mt-2 text-xs text-slate-400">
              Only the two moments that call for action — a banner turning red (with your playbook in the message) and leaving
              red — never the daily readings. Set up a bot with @BotFather and put its token and your chat id in <code>.env</code>
              (see <code>.env.example</code>); the token is a secret, so it is not stored in the database or shown here.
            </p>
          </div>

          {/* Country of usage */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Country of Usage</h3>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.homeCountry} onChange={e => set('homeCountry', e.target.value)}>
              <option value="">— not set —</option>
              {countryRows.map(c => <option key={c.code} value={c.code}>{c.name}</option>)}
            </select>
            <p className="mt-2 text-xs text-slate-400">
              The country whose market <b>Market Data → Local Market Watch</b> (and its Dashboard tile) follows: its benchmark
              index, its banks, its large caps and its 10-year yield against Germany's. Built-in for Greece, France, Germany,
              Italy, Spain, the Netherlands, Portugal, the United Kingdom and the United States; for another country the tab
              says so (a country is a few lines in <code>database/local_markets.py</code>). Save to apply.
            </p>
          </div>

          {/* Transfers */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Transfers</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Default transfer payee</label>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.defaultTransferPayeeName} onChange={e => set('defaultTransferPayeeName', e.target.value)}>
              {!payeeRows.some(p => String(p.name) === form.defaultTransferPayeeName) && form.defaultTransferPayeeName && (
                <option value={form.defaultTransferPayeeName}>{form.defaultTransferPayeeName} (not yet created)</option>
              )}
              {[...payeeRows].sort((a, b) => String(a.name).localeCompare(String(b.name))).map(p => (
                <option key={String(p.id)} value={String(p.name)}>{String(p.name)}</option>
              ))}
            </select>
            <p className="mt-2 text-xs text-slate-400">
              Auto-filled as the Payee when a new cash transaction is marked as a Transfer and no payee has been chosen yet.
            </p>
          </div>

          {/* Bond alerts */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Bond Alerts</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Days of advance notice</label>
            <input type="number" min={0} max={365} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.bondAlertLeadDays} onChange={e => set('bondAlertLeadDays', Math.max(0, Number(e.target.value) || 0))} />
            <p className="mt-2 text-xs text-slate-400">
              How many days before a held bond's maturity or coupon date the Dashboard alert shows up.
            </p>
          </div>

          {/* Dividend alerts */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Dividend Alerts</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Days of advance notice</label>
            <input type="number" min={0} max={365} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.dividendAlertLeadDays} onChange={e => set('dividendAlertLeadDays', Math.max(0, Number(e.target.value) || 0))} />
            <p className="mt-2 text-xs text-slate-400">
              How many days before a held security's dividend payment date (or its ex-date, while the payment date is not announced) the Dashboard alert shows up.
            </p>
          </div>

          {/* Loan payment alerts */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Loan Payment Alerts</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Days of advance notice</label>
            <input type="number" min={0} max={365} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.loanAlertLeadDays} onChange={e => set('loanAlertLeadDays', Math.max(0, Number(e.target.value) || 0))} />
            <p className="mt-2 text-xs text-slate-400">
              How many days before a Loan account's Next Payment Due date (Static Data → Accounts → that
              account's edit modal) the Dashboard alert shows up.
            </p>
          </div>

          {/* Credit ratings */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Credit Ratings</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1" htmlFor="rating-check-days">Remind me after (days)</label>
            <input id="rating-check-days" type="number" min={0} max={3650} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.ratingCheckDays} onChange={e => set('ratingCheckDays', Math.min(3650, Math.max(0, Math.floor(Number(e.target.value) || 0))))} />
            <p className="mt-2 text-xs text-slate-400">
              An alert when the ratings of a bank, broker or issuer you use (Static Data → Institutions and Issuers) were not checked for this long. 0 = no reminder.
            </p>
          </div>

          {/* Asset values */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Asset Values</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1" htmlFor="asset-check-months">Remind me after (months)</label>
            <input id="asset-check-months" type="number" min={0} max={120} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.assetCheckMonths} onChange={e => set('assetCheckMonths', Math.min(120, Math.max(0, Math.floor(Number(e.target.value) || 0))))} />
            <p className="mt-2 text-xs text-slate-400">
              An alert when the value of a home, vehicle or other asset (Reports → Asset Values) was not checked for this long, and for the shop links in Home Inventory that Oikos cannot read itself. 0 = no reminder. An asset can have its own.
            </p>
          </div>

          {/* Change history */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Change History</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1" htmlFor="change-history-days">Days of history to keep</label>
            <input id="change-history-days" type="number" min={1} max={3650} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.changeHistoryDays || ''} onChange={e => set('changeHistoryDays', Math.min(3650, Math.max(0, Math.floor(Number(e.target.value) || 0))))}
              onBlur={() => { if (!form.changeHistoryDays) set('changeHistoryDays', SETTINGS_DEFAULTS.changeHistoryDays) }} />
            <p className="mt-2 text-xs text-slate-400">
              How long changes to transactions can be looked up and undone in Tools → Database → Change History. Older ones are removed before the daily backup, so a shorter
              time cannot be taken back.
            </p>
          </div>

          {/* Risk-free rate */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Risk-Free Rate</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Sharpe Ratio proxy</label>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.riskFreeRateSource} onChange={e => set('riskFreeRateSource', e.target.value)}>
              <option value="eur_estr">EUR Overnight Rate (€STR)</option>
              <option value="us_tbill">US 13-Week T-Bill (^IRX)</option>
            </select>
            <p className="mt-2 text-xs text-slate-400">
              The "risk-free" rate subtracted from a security's 1-year return before dividing by its volatility, in
              every Sharpe Ratio shown across the app (Securities Analysis, Security Detail's Analysis tab, and the
              Dashboard's signal-change alerts). <b>EUR Overnight Rate</b> (default) is currency-consistent with this
              app's EUR-denominated figures — read from the Xtrackers €STR swap ETF's own 1-year return, since €STR
              (the ECB's official reference rate) has no simple standalone Yahoo ticker. <b>US 13-Week T-Bill</b> is
              the textbook-standard proxy regardless of portfolio currency.
            </p>
          </div>

          {/* Trailing stop */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Trailing Stop</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Stop distance</label>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs bg-white"
              value={form.trailingStopMode} onChange={e => set('trailingStopMode', e.target.value)}>
              <option value="volatility">Scaled to each security's volatility</option>
              <option value="fixed">The same % for every security</option>
            </select>
            {form.trailingStopMode === 'fixed' ? (
              <div className="mt-3">
                <label className="text-xs font-medium text-slate-500 block mb-1">% below trailing 1-year high</label>
                <input type="number" min={1} max={90} step={1} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
                  value={form.trailingStopPct} onChange={e => set('trailingStopPct', Math.min(90, Math.max(1, Number(e.target.value) || 1)))} />
              </div>
            ) : (
              <div className="mt-3 grid grid-cols-3 gap-3 max-w-md">
                <div>
                  <label className="text-xs font-medium text-slate-500 block mb-1">× volatility</label>
                  <input type="number" min={0.5} max={5} step={0.5} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                    value={form.trailingStopVolMult} onChange={e => set('trailingStopVolMult', Math.min(5, Math.max(0.5, Number(e.target.value) || 2)))} />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-500 block mb-1">Minimum %</label>
                  <input type="number" min={1} max={90} step={1} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                    value={form.trailingStopMinPct} onChange={e => set('trailingStopMinPct', Math.min(90, Math.max(1, Number(e.target.value) || 15)))} />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-500 block mb-1">Maximum %</label>
                  <input type="number" min={1} max={95} step={1} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                    value={form.trailingStopMaxPct} onChange={e => set('trailingStopMaxPct', Math.min(95, Math.max(1, Number(e.target.value) || 50)))} />
                </div>
              </div>
            )}
            <p className="mt-2 text-xs text-slate-400">
              How far a security's price can fall from its own trailing 1-year high before the Trailing Stop flag
              trips (Securities Analysis → Portfolio Action Signals, Security Detail, Dashboard alerts and the Action
              verdict). <b>Scaled to volatility</b> (default): stop % = {form.trailingStopVolMult} × the security's 1-year
              volatility × √(3/12) — about {form.trailingStopVolMult} standard deviations of a three-month move — kept between{' '}
              {form.trailingStopMinPct}% and {form.trailingStopMaxPct}%: a broad ETF at 13% volatility gets {form.trailingStopMinPct}%,
              a stock at 40% gets {Math.min(form.trailingStopMaxPct, Math.max(form.trailingStopMinPct, form.trailingStopVolMult * 40 * 0.5))}%,
              silver or a volatile stock is capped at {form.trailingStopMaxPct}%. A fixed % fits low-volatility
              holdings but trips on ordinary swings of volatile ones. The Stop % column and the badges show each security's own figure.
            </p>
          </div>

          {/* Support / Resistance alerts */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Support / Resistance Alerts</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Minimum position or currency exposure (EUR)</label>
            <input type="number" min={0} step={100} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.srAlertMinValue} onChange={e => set('srAlertMinValue', Math.max(0, Number(e.target.value) || 0))} />
            <p className="mt-2 text-xs text-slate-400">
              The Dashboard's Support / Resistance alerts cover your holdings, your Watchlist and the currencies you are
              exposed to; a holding or a currency exposure worth less than this is left out, so small positions don't
              generate alerts. Watchlist securities are always included.
            </p>
          </div>

          {/* Price feeds */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Price Feeds</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Failed downloads in a row before pausing</label>
            <input type="number" min={0} max={50} step={1} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.priceFeedPauseAfter} onChange={e => set('priceFeedPauseAfter', Math.min(50, Math.max(0, Math.round(Number(e.target.value) || 0))))} />
            <p className="mt-2 text-xs text-slate-400">
              {form.priceFeedPauseAfter > 0
                ? <>A security whose price download from Yahoo or TradingView fails {form.priceFeedPauseAfter} time(s) in a row is
                  then tried only every 6 hours instead of on every price refresh, until a download works again. Market Data →
                  Price Feeds lists them.</>
                : <>0: a failing security is tried on every price refresh. Market Data → Price Feeds still lists one that failed 3
                  times in a row.</>}
            </p>
          </div>

          {/* Import & Reconcile matching */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Import &amp; Reconcile Matching</h3>
            <div className="grid grid-cols-2 gap-3 max-w-md">
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Days apart</label>
                <input type="number" min={0} max={30} step={1} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  value={form.reconcileDayWindow} onChange={e => set('reconcileDayWindow', Math.min(30, Math.max(0, Math.round(Number(e.target.value) || 0))))} />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Amount difference %</label>
                <input type="number" min={0} max={50} step={1} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  value={form.reconcileAmountTolPct} onChange={e => set('reconcileAmountTolPct', Math.min(50, Math.max(0, Number(e.target.value) || 0)))} />
              </div>
            </div>
            <p className="mt-2 text-xs text-slate-400">
              When a statement row has no transaction in Oikos with the same date and amount, Importers → Bank → Import &amp;
              Reconcile offers one as a <i>Possible Dup</i> when it is at most {form.reconcileDayWindow} day(s) away and either has
              the same amount, or shares a word of its name and its amount is at most {form.reconcileAmountTolPct}% off (0 turns
              this second check off). The row can then be reconciled, or updated to the statement's date and amount.
            </p>
          </div>

          {/* Live data refresh */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Live Data Refresh</h3>
            <label className="text-xs font-medium text-slate-500 block mb-1">Refresh interval (seconds)</label>
            <input type="number" min={0} max={3600} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.liveRefreshSeconds} onChange={e => set('liveRefreshSeconds', Math.max(0, Number(e.target.value) || 0))} />
            <p className="mt-2 text-xs text-slate-400">
              How often the Dashboard, Inv. Performance, and Cash Register pull fresh data while left open — picks up
              price syncs, balance updates, and transactions inserted in the background (e.g. an Investment
              Transaction's linked cash entry) without needing a manual reload. Set to 0 to disable.
            </p>
          </div>

          {/* Reporting currency */}
          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-3">Reporting Currency</h3>
            <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm max-w-xs"
              value={form.reportingCurrency} onChange={e => set('reportingCurrency', e.target.value)}>
              {currencyRows.map(c => (
                <option key={String(c.code)} value={String(c.code)}>
                  {String(c.code)}{c.name ? ` — ${String(c.name)}` : ''}
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs text-slate-400">
              Monetary values in tables and cards are converted to the selected currency using the latest available FX rate. Charts remain in EUR as their data is already the result of historical FX calculations.
            </p>
          </div>

          {/* Actions */}
          <div className="flex items-center gap-3 pt-2 border-t border-slate-100">
            <Button onClick={handleSave} disabled={!dirty}>Save Settings</Button>
            <Button variant="secondary" onClick={handleReset}>Reset to Defaults</Button>
            {saved_ && <span className="text-sm text-green-600 font-medium">✓ Saved</span>}
          </div>
        </div>
      </CardBody>
    </Card>
  )
}

// ── Scheduled Tasks ───────────────────────────────────────────────────────────

type SchedType = 'interval' | 'daily' | 'weekly' | 'monthly' | 'january' | 'once-per-day'   // january: days of January (the Annual AI Summary)
interface JobForm { name: string; description: string; schedule: string; enabled: boolean }

const WEEKDAYS = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday']

function ordinal(n: number) {
  const s = ['th','st','nd','rd'], v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}

function detectType(schedule: string): SchedType {
  if (/every\s+\d+\s*min/i.test(schedule))  return 'interval'
  if (/(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+at\s+\d/i.test(schedule)) return 'weekly'
  if (/\d+(?:st|nd|rd|th)?\s+of\s+month\s+at\s+\d/i.test(schedule)) return 'monthly'
  if (/january\s+[\d\s,&and]+at\s+\d/i.test(schedule)) return 'january'
  if (/\bat\s+\d{1,2}:\d{2}/i.test(schedule)) return 'daily'
  return 'once-per-day'
}

function janDaysList(s: string): number[] {
  return [...new Set((s.match(/\d+/g) ?? []).map(Number).filter(d => d >= 1 && d <= 31))].sort((a, b) => a - b)
}

function buildSchedule(type: SchedType, interval: number, weekday: number, monthDay: number, hour: number, minute: number, janDays = '2, 16'): string {
  const t = `${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}`
  if (type === 'interval')    return `Every ${interval} min, 24×7`
  if (type === 'daily')       return `Daily at ${t}`
  if (type === 'weekly')      return `${WEEKDAYS[weekday]} at ${t}`
  if (type === 'monthly')     return `${ordinal(monthDay)} of month at ${t}`
  if (type === 'january')     { const d = janDaysList(janDays); return `January ${(d.length ? d : [2]).join(' and ')} at ${t}` }
  return 'Once per calendar day'
}

function parseSchedule(schedule: string) {
  const mInterval = schedule.match(/every\s+(\d+)\s*min/i)
  const mTime     = schedule.match(/at\s+(\d{1,2}):(\d{2})/i)
  const mWeekday  = schedule.match(/(monday|tuesday|wednesday|thursday|friday|saturday|sunday)/i)
  const mMonthDay = schedule.match(/(\d+)(?:st|nd|rd|th)?\s+of\s+month/i)
  return {
    interval: mInterval ? parseInt(mInterval[1]) : 5,
    hour:     mTime     ? parseInt(mTime[1])     : 6,
    minute:   mTime     ? parseInt(mTime[2])     : 0,
    weekday:  mWeekday  ? WEEKDAYS.map(d => d.toLowerCase()).indexOf(mWeekday[1].toLowerCase()) : 0,
    monthDay: mMonthDay ? parseInt(mMonthDay[1]) : 1,
    janDays:  /january/i.test(schedule) ? janDaysList(schedule.replace(/at\s+\d{1,2}:\d{2}.*/i, '')).join(', ') : '2, 16',
  }
}

function ScheduleEditor({ schedule, onChange }: { schedule: string; onChange: (s: string) => void }) {
  const [type, setType]     = useState<SchedType>(() => detectType(schedule))
  const parsed              = parseSchedule(schedule)
  const [interval, setInterval] = useState(parsed.interval)
  const [weekday,  setWeekday]  = useState(parsed.weekday)
  const [monthDay, setMonthDay] = useState(parsed.monthDay)
  const [hour,     setHour]     = useState(parsed.hour)
  const [minute,   setMinute]   = useState(parsed.minute)
  const [janDays,  setJanDays]  = useState(parsed.janDays)

  const inp = 'border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:border-blue-400'

  function emit(overrides: Partial<{ type: SchedType; interval: number; weekday: number; monthDay: number; hour: number; minute: number; janDays: string }>) {
    const t  = overrides.type     ?? type
    const iv = overrides.interval ?? interval
    const wd = overrides.weekday  ?? weekday
    const md = overrides.monthDay ?? monthDay
    const h  = overrides.hour     ?? hour
    const m  = overrides.minute   ?? minute
    onChange(buildSchedule(t, iv, wd, md, h, m, overrides.janDays ?? janDays))
  }

  function changeType(t: SchedType) { setType(t); emit({ type: t }) }
  function changeInterval(v: number) { setInterval(v); emit({ interval: v }) }
  function changeWeekday(v: number)  { setWeekday(v);  emit({ weekday: v }) }
  function changeMonthDay(v: number) { setMonthDay(v); emit({ monthDay: v }) }
  function changeHour(v: number)     { setHour(v);     emit({ hour: v }) }
  function changeMinute(v: number)   { setMinute(v);   emit({ minute: v }) }
  function changeJanDays(v: string)  { setJanDays(v);  emit({ janDays: v }) }

  const numInp = `${inp} w-20 text-center`

  return (
    <div className="space-y-2">
      <div className="flex gap-1 flex-wrap">
        {(['interval','daily','weekly','monthly','january','once-per-day'] as SchedType[]).map(t => (
          <button key={t} type="button"
            className={`px-2.5 py-1 rounded text-xs font-medium border transition-colors ${type === t ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-slate-600 border-slate-300 hover:border-blue-400'}`}
            onClick={() => changeType(t)}>
            {{ interval: 'Interval', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', january: 'January', 'once-per-day': 'Once per day' }[t]}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-2 flex-wrap pt-1">
        {type === 'interval' && <>
          <span className="text-xs text-slate-500">Every</span>
          <input type="number" min={1} max={120} className={numInp} value={interval}
            onChange={e => changeInterval(Math.max(1, parseInt(e.target.value) || 1))} />
          <span className="text-xs text-slate-500">minutes, 24×7</span>
        </>}

        {type === 'daily' && <>
          <span className="text-xs text-slate-500">at</span>
          <input type="number" min={0} max={23} className={numInp} value={hour}
            onChange={e => changeHour(Math.min(23, Math.max(0, parseInt(e.target.value) || 0)))} />
          <span className="text-slate-400 font-bold">:</span>
          <input type="number" min={0} max={59} className={numInp} value={minute}
            onChange={e => changeMinute(Math.min(59, Math.max(0, parseInt(e.target.value) || 0)))} />
        </>}

        {type === 'weekly' && <>
          <select className={`${inp} w-36`} value={weekday} onChange={e => changeWeekday(parseInt(e.target.value))}>
            {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
          </select>
          <span className="text-xs text-slate-500">at</span>
          <input type="number" min={0} max={23} className={numInp} value={hour}
            onChange={e => changeHour(Math.min(23, Math.max(0, parseInt(e.target.value) || 0)))} />
          <span className="text-slate-400 font-bold">:</span>
          <input type="number" min={0} max={59} className={numInp} value={minute}
            onChange={e => changeMinute(Math.min(59, Math.max(0, parseInt(e.target.value) || 0)))} />
        </>}

        {type === 'monthly' && <>
          <span className="text-xs text-slate-500">Day</span>
          <input type="number" min={1} max={28} className={numInp} value={monthDay}
            onChange={e => changeMonthDay(Math.min(28, Math.max(1, parseInt(e.target.value) || 1)))} />
          <span className="text-xs text-slate-500">of month at</span>
          <input type="number" min={0} max={23} className={numInp} value={hour}
            onChange={e => changeHour(Math.min(23, Math.max(0, parseInt(e.target.value) || 0)))} />
          <span className="text-slate-400 font-bold">:</span>
          <input type="number" min={0} max={59} className={numInp} value={minute}
            onChange={e => changeMinute(Math.min(59, Math.max(0, parseInt(e.target.value) || 0)))} />
        </>}

        {type === 'january' && <>
          <span className="text-xs text-slate-500">Days</span>
          <input type="text" className={`${inp} w-28 text-center`} value={janDays} placeholder="2, 16"
            title="Days of January, separated by commas — e.g. 2, 16"
            onChange={e => changeJanDays(e.target.value)} />
          <span className="text-xs text-slate-500">of January at</span>
          <input type="number" min={0} max={23} className={numInp} value={hour}
            onChange={e => changeHour(Math.min(23, Math.max(0, parseInt(e.target.value) || 0)))} />
          <span className="text-slate-400 font-bold">:</span>
          <input type="number" min={0} max={59} className={numInp} value={minute}
            onChange={e => changeMinute(Math.min(59, Math.max(0, parseInt(e.target.value) || 0)))} />
        </>}

        {type === 'once-per-day' && (
          <span className="text-xs text-slate-500 italic">Triggered once at scheduler startup each calendar day — no time configuration.</span>
        )}

        {type !== 'once-per-day' && (
          <code className="ml-1 text-xs bg-slate-200 px-1.5 py-0.5 rounded text-slate-600">{schedule}</code>
        )}
      </div>
    </div>
  )
}

function ScheduledTasks() {
  const qc = useQueryClient()
  const [editing, setEditing] = useState<string | null>(null)
  const [form, setForm] = useState<JobForm>({ name: '', description: '', schedule: '', enabled: true })
  const [triggering, setTriggering] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data: jobs = [], isLoading, refetch } = useQuery({
    queryKey: ['scheduler-jobs'], queryFn: getSchedulerJobs, staleTime: 15_000,
  })
  const rows = jobs as Row[]

  function openEdit(r: Row) {
    setForm({
      name: r.name as string,
      description: String(r.description ?? ''),
      schedule: String(r.schedule ?? ''),
      enabled: Boolean(r.enabled),
    })
    setEditing(r.job_id as string)
    setMsg(null)
  }

  const saveMut = useMutation({
    mutationFn: () => updateSchedulerJob(editing!, { ...form }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['scheduler-jobs'] })
      setMsg({ type: 'success', text: 'Job saved.' })
      setEditing(null)
    },
    onError: (e: Error) => setMsg({ type: 'error', text: e.message }),
  })

  async function triggerJob(jobId: string) {
    setTriggering(jobId); setMsg(null)
    try {
      const r = await triggerSchedulerJob(jobId)
      setMsg({ type: 'success', text: (r as { message?: string }).message ?? `'${jobId}' started in background.` })
    } catch (e: unknown) {
      setMsg({ type: 'error', text: e instanceof Error ? e.message : 'Failed to trigger.' })
    } finally {
      setTriggering(null)
    }
  }

  const f = (k: keyof JobForm, v: unknown) => setForm(p => ({ ...p, [k]: v }))
  const inp = 'w-full border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:border-blue-400'

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle>📅 Scheduled Tasks</CardTitle>
          <Button size="sm" variant="secondary" onClick={() => refetch()}>↻ Refresh</Button>
        </div>
      </CardHeader>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-500">
          Background jobs executed by the scheduler container. New job types require a code addition to <code className="bg-slate-100 px-1 rounded">scheduler.py</code> — the list below reflects all available jobs. You can edit metadata and enable/disable each job, or trigger it on demand.
        </p>

        {msg && <Alert type={msg.type}>{msg.text}</Alert>}

        {/* ── Edit form ── */}
        {editing !== null && (
          <div className="border border-slate-200 rounded-lg p-4 space-y-3 bg-slate-50">
            <h3 className="text-sm font-semibold text-slate-700">Edit: {form.name}</h3>
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-slate-500 mb-1">Name</label>
                <input className={inp} value={form.name} onChange={e => f('name', e.target.value)} />
              </div>
              <div>
                <label className="block text-xs text-slate-500 mb-1">Description</label>
                <input className={inp} value={form.description} onChange={e => f('description', e.target.value)} />
              </div>
              <div>
                <label className="block text-xs text-slate-500 mb-1">Schedule</label>
                <ScheduleEditor schedule={form.schedule} onChange={v => f('schedule', v)} />
              </div>
              <div className="flex items-center justify-between pt-1">
                <p className="text-xs text-blue-600">✓ Changes take effect at the next scheduler tick (within 60 s) — no restart needed.</p>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={form.enabled} onChange={e => f('enabled', e.target.checked)} />
                  Enabled
                </label>
              </div>
            </div>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => saveMut.mutate()} disabled={!form.name || saveMut.isPending}>
                {saveMut.isPending ? <Spinner size={12} /> : null} 💾 Save
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
            </div>
          </div>
        )}

        {/* ── Jobs table ── */}
        {isLoading ? <Spinner /> : (
          <div className="overflow-auto border border-slate-200 rounded-lg">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 sticky top-0">
                <tr>
                  {['Job', 'Description', 'Schedule', 'Last Run', 'Status', 'On', ''].map(h => (
                    <th key={h} className="px-3 py-2 text-left font-medium text-slate-600 whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-400">No jobs found.</td></tr>
                )}
                {rows.map((r, i) => {
                  const jid = r.job_id as string
                  const status = r.last_status as string | null
                  return (
                    <tr key={jid} className={cn(i % 2 === 0 ? 'bg-white' : 'bg-slate-50', !r.enabled ? 'opacity-50' : '')}>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <div className="font-medium text-slate-800">{r.name as string}</div>
                        <div className="text-xs text-slate-400 font-mono">{jid}</div>
                      </td>
                      <td className="px-3 py-2 text-xs text-slate-600 max-w-xs">{String(r.description ?? '')}</td>
                      <td className="px-3 py-2 text-xs font-mono text-slate-700 min-w-36 max-w-52">{String(r.schedule ?? '—')}</td>
                      <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap">
                        {r.last_run ? String(r.last_run).slice(0, 16).replace('T', ' ') : '—'}
                      </td>
                      <td className="px-3 py-2 text-xs whitespace-nowrap">
                        {status === 'success' && <span className="text-green-600 font-medium">✓ OK</span>}
                        {status === 'error' && <Link to={`/tools?log=${jid}`} className="text-red-600 font-medium underline" title={`${String(r.last_message ?? '')}\n\nClick to see the log`}>✗ Error</Link>}
                        {!status && <span className="text-slate-400">—</span>}
                      </td>
                      <td className="px-3 py-2 text-center">
                        {r.enabled ? <span className="text-green-500">●</span> : <span className="text-slate-300">●</span>}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <div className="flex gap-2 items-center">
                          <Button size="sm" variant="secondary" disabled={triggering === jid}
                            onClick={() => triggerJob(jid)}>
                            {triggering === jid ? <Spinner size={10} /> : '▶'}
                          </Button>
                          <button className="text-blue-500 hover:text-blue-700 text-xs underline"
                            onClick={() => openEdit(r)}>Edit</button>
                          <Link to={`/tools?log=${jid}`} className="text-blue-500 hover:text-blue-700 text-xs underline" title="The log of this task">Log</Link>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
    </Card>
  )
}

// ── Replication ────────────────────────────────────────────────────────────────
type ReplProblem = { level: 'error' | 'warning'; kind: string; message: string }
type ReplStatus = {
  role: 'primary' | 'standby'; configured: boolean; can_see_details: boolean; checked_at: string
  wal_level: string; max_wal_senders: number; max_slot_wal_keep_size: string
  replicas: { application_name: string; client_addr: string | null; state: string | null; sync_state: string | null
    backend_start: string | null; reply_time: string | null; behind_bytes: number | null
    write_lag_s: number | null; flush_lag_s: number | null; replay_lag_s: number | null }[]
  slots: { slot_name: string; active: boolean; wal_status: string | null; inactive_since: string | null
    retained_bytes: number | null; safe_wal_size: number | null }[]
  receiver: { status: string; sender_host?: string; sender_port?: number; slot_name?: string
    replay_gap_bytes?: number | null; last_replayed_at?: string | null; last_msg_receipt_time?: string | null } | null
  problems: ReplProblem[]
}

const fmtBytes = (b: number | null | undefined) => {
  if (b == null) return '—'
  if (b < 1024) return `${b} B`
  const u = ['kB', 'MB', 'GB', 'TB']
  let v = b / 1024, i = 0
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(1)} ${u[i]}`
}
const fmtLag = (s: number | null | undefined) =>
  s == null ? 'none (idle)' : s < 1 ? `${Math.round(s * 1000)} ms` : s < 120 ? `${s.toFixed(1)} s` : `${Math.round(s / 60)} min`

function Replication() {
  const { data, isLoading, isFetching, error, refetch } = useQuery<ReplStatus>({
    queryKey: ['replication-status'], queryFn: getReplicationStatus, refetchInterval: 30_000,
  })
  if (isLoading) return <Spinner />
  if (error || !data) return <Alert type="error">Could not read the replication status.</Alert>

  const ok = data.configured && data.problems.length === 0
  const field = ({ label, value }: { label: string; value: React.ReactNode }) => (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="font-mono text-sm text-slate-800 mt-0.5">{value}</div>
    </div>
  )
  const stateBadge = (good: boolean, text: string) => (
    <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
      good ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800')}>{good ? '●' : '▲'} {text}</span>
  )

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        {!data.configured
          ? <Alert type="info">No replication is set up: this database has no replication slot and no standby connected.</Alert>
          : ok
            ? <Alert type="success">✅ Replication is working: {data.role === 'primary'
                ? `${data.replicas.length} standby${data.replicas.length !== 1 ? 's' : ''} streaming from this database.`
                : 'this database is a standby, receiving from the primary.'}</Alert>
            : null}
        {data.problems.map((p, i) => (
          <Alert key={i} type={p.level === 'error' ? 'error' : 'warning'}><AlertText text={p.message} /></Alert>
        ))}
      </div>
      {!data.can_see_details && (
        <Alert type="warning">Oikos's database user can't see the replication details (it needs to be a superuser or have
          the pg_monitor role), so addresses and lag show as empty.</Alert>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {field({ label: "This database", value: data.role === 'primary' ? 'Primary' : 'Standby (read-only)' })}
        {field({ label: "WAL level", value: data.wal_level })}
        {field({ label: "Max standby connections", value: data.max_wal_senders })}
        {field({ label: "Changes kept for a standby, at most", value: data.max_slot_wal_keep_size === '-1' ? 'no limit' : data.max_slot_wal_keep_size })}
      </div>

      {data.role === 'primary' && data.configured && (
        <>
          <Card>
            <CardHeader><CardTitle>🔗 Connected standbys</CardTitle></CardHeader>
            <CardBody>
              {data.replicas.length === 0 ? <p className="text-sm text-slate-500">No standby is connected now.</p> : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="text-left text-xs text-slate-500 border-b">
                      <th className="py-1.5 pr-3">Standby</th><th className="pr-3">Address</th><th className="pr-3">State</th><th className="pr-3">Mode</th>
                      <th className="pr-3 text-right">Behind</th><th className="pr-3 text-right">Replay lag</th><th className="pr-3">Connected since</th><th>Last reply</th>
                    </tr></thead>
                    <tbody>{data.replicas.map((r, i) => (
                      <tr key={i} className="border-b border-slate-100">
                        <td className="py-1.5 pr-3 font-medium">{r.application_name || '—'}</td>
                        <td className="pr-3 font-mono">{r.client_addr ?? '—'}</td>
                        <td className="pr-3">{stateBadge(r.state === 'streaming', r.state ?? 'unknown')}</td>
                        <td className="pr-3">{r.sync_state ?? '—'}</td>
                        <td className="pr-3 text-right font-mono">{fmtBytes(r.behind_bytes)}</td>
                        <td className="pr-3 text-right font-mono">{fmtLag(r.replay_lag_s)}</td>
                        <td className="pr-3">{fmtDateTime(r.backend_start)}</td>
                        <td>{fmtDateTime(r.reply_time, true)}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader><CardTitle>🎰 Replication slots</CardTitle></CardHeader>
            <CardBody>
              {data.slots.length === 0 ? <p className="text-sm text-slate-500">No replication slot. A standby without one can fall behind for good while it is away.</p> : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="text-left text-xs text-slate-500 border-b">
                      <th className="py-1.5 pr-3">Slot</th><th className="pr-3">In use</th><th className="pr-3">Changes kept</th>
                      <th className="pr-3 text-right">Kept for it</th><th className="pr-3 text-right">Room left</th><th>Not connected since</th>
                    </tr></thead>
                    <tbody>{data.slots.map(s => (
                      <tr key={s.slot_name} className="border-b border-slate-100">
                        <td className="py-1.5 pr-3 font-medium">{s.slot_name}</td>
                        <td className="pr-3">{stateBadge(s.active, s.active ? 'yes' : 'no')}</td>
                        <td className="pr-3">{stateBadge(s.wal_status === 'reserved' || s.wal_status === 'extended', s.wal_status ?? '—')}</td>
                        <td className="pr-3 text-right font-mono">{fmtBytes(s.retained_bytes)}</td>
                        <td className="pr-3 text-right font-mono">{s.safe_wal_size == null ? '—' : fmtBytes(s.safe_wal_size)}</td>
                        <td>{s.active ? '—' : fmtDateTime(s.inactive_since)}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
            </CardBody>
          </Card>
        </>
      )}

      {data.role === 'standby' && data.receiver && (
        <Card>
          <CardHeader><CardTitle>📥 Receiving from the primary</CardTitle></CardHeader>
          <CardBody>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {field({ label: "Status", value: stateBadge(data.receiver.status === 'streaming', data.receiver.status) })}
              {field({ label: "Primary", value: data.receiver.sender_host ? `${data.receiver.sender_host}:${data.receiver.sender_port}` : '—' })}
              {field({ label: "Received, not yet applied", value: fmtBytes(data.receiver.replay_gap_bytes) })}
              {field({ label: "Last change applied", value: fmtDateTime(data.receiver.last_replayed_at, true) })}
            </div>
          </CardBody>
        </Card>
      )}

      <div className="flex items-center gap-3 text-xs text-slate-500">
        <span>Checked {fmtDateTime(data.checked_at, true)} · refreshes every 30 seconds</span>
        <Button size="sm" variant="secondary" onClick={() => refetch()} disabled={isFetching}>↻ Refresh</Button>
      </div>
      <p className="text-xs text-slate-500">
        A problem here also shows as an alert in the <b>System</b> group on the Dashboard and the Alerts page: a standby not
        connected for 30 minutes or more, one over an hour behind, or the changes kept for it near or past the limit.
      </p>
    </div>
  )
}

// ── Main Page ──────────────────────────────────────────────────────────────────

const CATEGORIES: Record<string, string[]> = {
  '💾 Database': [
    '💾 Backup & Restore',
    '🕘 Change History',
    '🔁 Replication',
    '🔧 DB Maintenance',
    '🛢 SQL Interface',
    '📤 Data Export',
    '🔄 Fix Missing Transfer Mirrors',
    '🔀 Fix Transfer Sign Mismatches',
    '🧮 Fix Split Amount Mismatches',
    '🔗 Fix Missing Investment Cash Links',
    '🧩 Fix Duplicate Investment Cash Links',
    '🏦 Fix Missing Investment Account on Cash Tx',
    '✂️ Splits/Reverse Splits Missing Transactions',
  ],
  '⚙️ System': [
    '⚙️ App Settings',
    '📅 Scheduled Tasks',
  ],
  '📊 Market Data & Prices': [
    '📥 Fill Missing Prices',
    '🔍 Price Quality',
    '⚖ Normalize Investments',
    '🩺 Investment Data Quality',
  ],
  '📋 Logs': ['📋 Log Viewer'],
}

const TOOL_COMPONENTS: Record<string, React.ComponentType> = {
  '💾 Backup & Restore': BackupRestore,
  '🕘 Change History': ChangeHistory,
  '🔁 Replication': Replication,
  '🔧 DB Maintenance': DbMaintenance,
  '🛢 SQL Interface': SqlInterface,
  '📤 Data Export': DataExport,
  '⚙️ App Settings': AppSettingsPanel,
  '📅 Scheduled Tasks': ScheduledTasks,
  '🔄 Fix Missing Transfer Mirrors': FixMissingTransferMirrors,
  '🔀 Fix Transfer Sign Mismatches': FixTransferSignMismatches,
  '🧮 Fix Split Amount Mismatches': FixSplitAmountMismatches,
  '🔗 Fix Missing Investment Cash Links': FixMissingInvCashLinks,
  '🧩 Fix Duplicate Investment Cash Links': FixDuplicateInvCashLinks,
  '🏦 Fix Missing Investment Account on Cash Tx': FixInvAccountTarget,
  '✂️ Splits/Reverse Splits Missing Transactions': FixMissingSplitTransactions,
  '📥 Fill Missing Prices': FillMissingPrices,
  '🔍 Price Quality': PriceQuality,
  '⚖ Normalize Investments': NormalizeInvestments,
  '🩺 Investment Data Quality': InvestmentDataQuality,
  '📋 Log Viewer': LogViewer,
}

const TOOL_DEFAULTS: Record<string, string> = {
  '💾 Database': '💾 Backup & Restore',
  '⚙️ System': '⚙️ App Settings',
  '📊 Market Data & Prices': '📥 Fill Missing Prices',
  '📋 Logs': '📋 Log Viewer',
}

export default function Tools() {
  const [category, setCategory] = usePersist('tools_category', '💾 Database')
  // The tool last opened in each category is remembered (server-side, like the category), so coming back opens it again.
  const [tool, setTool] = usePersist<Record<string, string>>('tools_tool', TOOL_DEFAULTS)

  // A category or tool saved before it was renamed or removed falls back to the default.
  // A link to a task's log (/tools?log=…) opens the Log Viewer without changing what is remembered.
  const [params, setParams] = useSearchParams()
  const taskLog = params.has('log')
  const activeCat = taskLog ? '📋 Logs' : CATEGORIES[category] ? category : '💾 Database'
  const leave = () => { if (taskLog) setParams({}, { replace: true }) }
  const toolsInCategory = CATEGORIES[activeCat]
  const currentTool = toolsInCategory.includes(tool[activeCat]) ? tool[activeCat] : TOOL_DEFAULTS[activeCat]
  const ToolComponent = TOOL_COMPONENTS[currentTool]

  return (
    <div>
      <PageHeader title="Tools" subtitle="Database maintenance and admin utilities" />

      <div className="px-3 sm:px-6 py-6 space-y-6">
        {/* Category selector */}
        <div className="flex gap-2 flex-wrap">
          {Object.keys(CATEGORIES).map(cat => (
            <button key={cat}
              className={cn(
                'px-4 py-1.5 rounded-full text-sm font-medium border transition-colors',
                activeCat === cat
                  ? 'bg-blue-600 border-blue-600 text-white'
                  : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50',
              )}
              onClick={() => { setCategory(cat); leave() }}>
              {cat}
            </button>
          ))}
        </div>

        <hr className="border-slate-200" />

        {/* Tool selector — selectbox for large categories, tabs for small */}
        {toolsInCategory.length > 3 ? (
          <div>
            <select
              value={currentTool}
              onChange={e => setTool({ ...tool, [activeCat]: e.target.value })}
              className="border border-slate-300 rounded-md px-3 py-2 text-sm w-full max-w-sm"
            >
              {toolsInCategory.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
        ) : (
          <div className="flex gap-1 border-b border-slate-200">
            {toolsInCategory.map(t => (
              <button key={t}
                className={cn(
                  'px-4 py-2 text-sm font-medium border-b-2 transition-colors',
                  currentTool === t
                    ? 'border-blue-600 text-blue-700'
                    : 'border-transparent text-slate-600 hover:text-slate-800',
                )}
                onClick={() => setTool({ ...tool, [activeCat]: t })}>
                {t}
              </button>
            ))}
          </div>
        )}

        <hr className="border-slate-200" />

        {/* Render selected tool */}
        {ToolComponent && <ToolComponent />}
      </div>
    </div>
  )
}
