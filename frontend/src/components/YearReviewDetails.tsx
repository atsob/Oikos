import { Fragment, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import { AccountLink, CopyToExcelButton, Spinner } from '@/components/ui'
import { getYearReviewDetails, type YearReviewCell, type YearReviewColumn, type YearReviewPart, type YearReviewRow, type YearReviewTable } from '@/lib/api'
import { useEscapeKey } from '@/lib/uiHooks'
import { fmtDate, fmtEur } from '@/lib/utils'

// Year in Review: the window that opens from a figure and shows what it is made of. Server side: ai/year_review_details.py.

type Sub = { columns: YearReviewColumn[]; rows: YearReviewRow[] }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const isMoney = (c: YearReviewColumn) => c.kind === 'eur' || c.kind === 'signed' || c.kind === 'signed_cost'
const signed = (v: number) => `${v >= 0 ? '+' : '−'}${fmtEur(Math.abs(v))}`

function show(c: YearReviewColumn, v: YearReviewCell): string {
  if (v == null || v === '') return ''
  if (typeof v === 'number') return c.kind === 'eur' ? fmtEur(v) : signed(v)
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) {
    if (c.kind === 'date') return fmtDate(v)
    if (c.kind === 'month') return `${MONTHS[Number(v.slice(5, 7)) - 1]} ${v.slice(0, 4)}`
  }
  return v
}

function color(c: YearReviewColumn, v: YearReviewCell) {
  if (typeof v !== 'number' || c.kind === 'eur' || Math.abs(v) < 0.005) return ''
  return (v > 0) === (c.kind === 'signed') ? 'text-green-700' : 'text-red-600'
}

function Cell({ c, row }: { c: YearReviewColumn; row: YearReviewRow }) {
  const navigate = useNavigate()
  const v = row[c.key] as YearReviewCell
  const link = 'text-blue-600 hover:underline text-left'
  if (c.kind === 'date' && row.transactions_id) return <button type="button" className={link} title="Open it in the Cash Register" onClick={() => navigate(`/register?accountsId=${row.accounts_id}&transactionId=${row.transactions_id}&from=report`)}>{show(c, v)}</button>
  if (c.kind === 'date' && row.investments_id) return <button type="button" className={link} title="Open it in Investments" onClick={() => navigate(`/investments?accountsId=${row.accounts_id}&tab=transactions&investmentId=${row.investments_id}&from=report`)}>{show(c, v)}</button>
  if (c.key === 'security' && row.securities_id) return <button type="button" className={link} onClick={() => navigate(`/securities/${row.securities_id}`)}>{show(c, v)}</button>
  if (c.key === 'account' && row.accounts_id && !row.transactions_id && !row.investments_id) return <AccountLink id={row.accounts_id as number} name={String(v ?? '')} type={row.accounts_type as string | null} />
  return <>{show(c, v)}</>
}

function Head({ columns }: { columns: YearReviewColumn[] }) {
  return (
    <thead><tr className="text-xs text-slate-500 border-b border-slate-200">
      {columns.map(c => <th key={c.key} className={`py-1.5 px-2 first:pl-0 last:pr-0 font-medium ${isMoney(c) ? 'text-right' : 'text-left'}`}>{c.label}</th>)}
    </tr></thead>
  )
}

function Cells({ columns, row }: { columns: YearReviewColumn[]; row: YearReviewRow }) {
  return <>{columns.map(c => (
    <td key={c.key} className={`py-1.5 px-2 first:pl-0 last:pr-0 align-top ${isMoney(c) ? `text-right tabular-nums whitespace-nowrap ${color(c, row[c.key] as YearReviewCell)}` : c.kind === 'text' ? 'text-slate-600' : 'whitespace-nowrap'}`}>
      <Cell c={c} row={row} />
    </td>))}</>
}

/** The lines behind one line: sent with it (Other changes), or fetched when it is opened (the entries of a category). */
function Inner({ row, load }: { row: YearReviewRow; load: (category: string) => Promise<Sub> }) {
  const sent = row.children as Sub | undefined
  const { data, error } = useQuery({ queryKey: ['year-review-category', row.group, load], queryFn: () => load(String(row.group)), enabled: !sent })
  const sub = sent ?? data
  if (error) return <p className="text-sm text-red-600 py-2">These entries could not be loaded.</p>
  if (!sub) return <div className="py-2"><Spinner size={16} /></div>
  return (
    <div className="pl-5 pb-3">
      {row.why ? <p className="text-xs text-slate-500 py-1">{String(row.why)}</p> : null}
      {sub.rows.length === 0 ? <p className="text-xs text-slate-400 py-1">No entries in this year.</p> : (
        <div className="overflow-x-auto max-h-80 overflow-y-auto">
          <table className="text-xs w-full"><Head columns={sub.columns} />
            <tbody>{sub.rows.map((r, i) => <tr key={i} className="border-b border-slate-100"><Cells columns={sub.columns} row={r} /></tr>)}</tbody></table>
        </div>)}
    </div>
  )
}

function DetailTable({ t, load }: { t: YearReviewTable; load: (category: string) => Promise<Sub> }) {
  const [open, setOpen] = useState<number | null>(null)
  const copy = () => [t.columns.map(c => c.label), ...[...t.rows, ...(t.total ? [t.total] : [])].map(r => t.columns.map(c => {
    const v = r[c.key] as YearReviewCell
    return typeof v === 'number' ? v : show(c, v)
  }))]
  return (
    <section>
      <div className="flex items-end gap-2 mb-1">
        <div><h4 className="text-sm font-semibold text-slate-700">{t.title}</h4>{t.note && <p className="text-xs text-slate-400">{t.note}</p>}</div>
        <div className="ml-auto max-sm:hidden"><CopyToExcelButton getRows={copy} /></div>
      </div>
      {t.rows.length === 0 ? <p className="text-sm text-slate-400">Nothing in this year.</p> : (
        <div className="overflow-x-auto">
          <table className="text-sm w-full">
            <Head columns={t.columns} />
            <tbody>
              {t.rows.map((r, i) => {
                const opens = !!r.children || r.group != null
                return (
                  <Fragment key={i}>
                    <tr className={`border-b border-slate-100 ${opens ? 'cursor-pointer hover:bg-slate-50' : ''}`} onClick={opens ? () => setOpen(open === i ? null : i) : undefined}>
                      {opens
                        ? t.columns.map((c, n) => n > 0 ? null : (
                          <td key={c.key} className="py-1.5 pr-2 align-top text-slate-600">
                            <button type="button" aria-expanded={open === i} className="flex items-start gap-1 text-left" onClick={e => { e.stopPropagation(); setOpen(open === i ? null : i) }}>
                              {open === i ? <ChevronDown size={14} className="mt-0.5 shrink-0" /> : <ChevronRight size={14} className="mt-0.5 shrink-0" />}{show(c, r[c.key] as YearReviewCell)}
                            </button>
                          </td>))
                        : null}
                      <Cells columns={opens ? t.columns.slice(1) : t.columns} row={r} />
                    </tr>
                    {opens && open === i && <tr className="border-b border-slate-100"><td colSpan={t.columns.length}><Inner row={r} load={load} /></td></tr>}
                  </Fragment>
                )
              })}
            </tbody>
            {t.total && <tfoot><tr className="border-t border-slate-300 font-semibold"><Cells columns={t.columns} row={t.total} /></tr></tfoot>}
          </table>
        </div>)}
    </section>
  )
}

export default function YearReviewDetails({ year, part, title, value, about, accountsKey, onClose }: {
  year: number; part: YearReviewPart; title: string; value: string; about?: string; accountsKey?: string; onClose: () => void
}) {
  useEscapeKey(onClose)
  const { data, isLoading, error } = useQuery({ queryKey: ['year-review-details', year, part, accountsKey ?? ''], queryFn: () => getYearReviewDetails(year, part, accountsKey) })
  const [load] = useState(() => async (category: string): Promise<Sub> => (await getYearReviewDetails(year, part, accountsKey, category)).tables[0])
  return (
    <div className="no-print fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center sm:p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div role="dialog" aria-modal="true" aria-label={title} className="bg-white w-full sm:max-w-4xl max-h-[92vh] flex flex-col rounded-t-xl sm:rounded-xl shadow-xl">
        <div className="flex items-start gap-3 p-4 border-b border-slate-200">
          <div className="min-w-0">
            <h3 className="font-semibold text-slate-800">{title}: <span className="tabular-nums">{value}</span></h3>
            {about && <p className="text-xs text-slate-500 mt-0.5">{about}</p>}
          </div>
          <button type="button" aria-label="Close" className="ml-auto p-1 text-slate-400 hover:text-slate-600" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="p-4 overflow-y-auto space-y-6">
          {isLoading && <div className="flex items-center gap-2 text-sm text-slate-500"><Spinner /> Working out the details…</div>}
          {error && <p className="text-sm text-red-600">The details could not be loaded{error instanceof Error ? `: ${error.message}` : ''}.</p>}
          {data?.tables.map(t => <DetailTable key={t.title} t={t} load={load} />)}
        </div>
      </div>
    </div>
  )
}
