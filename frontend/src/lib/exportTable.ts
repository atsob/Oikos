import { createContext } from 'react'
import type { GridApi } from 'ag-grid-community'
import { getSettings } from './settings'
import { exportReportXlsx } from './api'

// Report → Export to Excel: every table of the report on screen goes into one .xlsx file, one sheet each, named
// after the heading above it. Plain HTML tables are read from the page; data grids (AG Grid, which are not
// <table>s) register themselves through GridExportRegistry from their Copy to Excel button. Cells are typed here
// (numbers, percentages, dates) from the text the page shows, so Excel gets real numbers it can add up; the server
// (POST /api/reports/export-xlsx) writes the workbook.

// a number shown with decimals carries how many ({ n, dp }), so Excel shows it the same way
export type XCell = string | number | null | { p: number; dp?: number } | { d: string } | { n: number; dp: number }
export interface XSheet { name: string; rows: XCell[][] }

export interface GridEntry { el: HTMLElement | null; api: GridApi }
export const GridExportRegistry = createContext<Set<GridEntry> | null>(null)

const pad = (n: number) => String(n).padStart(2, '0')
const clean = (s: string) => s.replace(/ⓘ/g, '').replace(/\s+/g, ' ').trim()

// "−€1.234,56" → -1234.56, "12,5%" → { p: 0.125 }, "15/07/2027" or "2027-07-15" → { d: "2027-07-15" }, "—" → null.
export function typedCell(raw: unknown): XCell {
  if (raw == null) return null
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'boolean') return raw ? 'Yes' : 'No'
  const t = clean(String(raw))
  if (t === '' || t === '—' || t === '–') return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return { d: t }
  const { decimalSep, thousandSep, dateFormat } = getSettings()
  const dm = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (dm) {
    const [a, b, y] = [Number(dm[1]), Number(dm[2]), dm[3]]
    const [d, m] = dateFormat === 'MM/DD/YYYY' ? [b, a] : [a, b]
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) return { d: `${y}-${pad(m)}-${pad(d)}` }
  }
  const m = t.replace(/−/g, '-').match(/^([+-]?)\s*[€$£¥]?\s*([+-]?)\s*(\d[\d.,\s]*?)\s*(%?)\s*[€$£¥]?$/)
  if (!m) return t
  let digits = m[3]
  if (thousandSep) digits = digits.split(thousandSep === ' ' ? /\s/ : thousandSep).join('')
  digits = digits.replace(/\s/g, '')
  const dec = decimalSep === '.' ? '\\.' : ','
  if (!new RegExp(`^\\d+(${dec}\\d+)?$`).test(digits)) return t
  if (/^0\d/.test(digits)) return t                     // a code such as 0095, not a number
  const n = Number(digits.replace(decimalSep, '.')) * ((m[1] || m[2]) === '-' ? -1 : 1)
  const dp = digits.includes(decimalSep) ? digits.length - digits.indexOf(decimalSep) - 1 : 0
  if (m[4]) return { p: n / 100, dp }
  return dp ? { n, dp } : n
}

function tableSheetRows(table: HTMLTableElement): XCell[][] {
  return Array.from(table.querySelectorAll('tr'))
    .map(tr => Array.from(tr.querySelectorAll('th,td')).map(c => {
      const text = clean(c.textContent ?? '')
      return c.tagName === 'TH' ? (text || null) : typedCell(text)
    }))
    .filter(r => r.length > 0)
}

function gridSheetRows(api: GridApi): XCell[][] {
  // columns with no data of their own (Edit / Delete buttons) are left out
  const cols = (api.getAllDisplayedColumns() ?? []).filter(c => { const d = c.getColDef(); return d.field || d.valueGetter })
  const rows: XCell[][] = [cols.map(c => api.getDisplayNameForColumn(c, null) ?? '')]
  api.forEachNodeAfterFilterAndSort(node => {
    if (!node.data) return
    rows.push(cols.map(c => typedCell(api.getCellValue({ rowNode: node, colKey: c, useFormatter: !!c.getColDef().valueFormatter }))))
  })
  return rows
}

// The heading nearest above an element (its section or card title).
export function headingAbove(from: Element | null): string {
  let el: Element | null = from
  for (let depth = 0; el && depth < 8; depth++, el = el.parentElement) {
    for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) {
      const h = sib.matches('h1,h2,h3,h4') ? sib : Array.from(sib.querySelectorAll('h1,h2,h3,h4')).pop()
      const t = clean(h?.textContent ?? '')
      if (t) return t
    }
  }
  return ''
}

export function collectSheets(container: HTMLElement, grids: Iterable<GridEntry>): XSheet[] {
  const items: { el: Element; rows: () => XCell[][] }[] = []
  container.querySelectorAll('table').forEach(t => items.push({ el: t, rows: () => tableSheetRows(t) }))
  for (const g of grids) if (g.el && container.contains(g.el)) items.push({ el: g.el, rows: () => gridSheetRows(g.api) })
  items.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  const sheets: XSheet[] = []
  for (const it of items) {
    const rows = it.rows()
    if (rows.length < 2) continue                         // a header with no rows
    sheets.push({ name: headingAbove(it.el).replace(/^[^\p{L}\p{N}]+/u, '') || `Table ${sheets.length + 1}`, rows })
  }
  return sheets
}

export async function exportReport(title: string, container: HTMLElement, grids: Iterable<GridEntry>): Promise<number> {
  const sheets = collectSheets(container, grids)
  if (!sheets.length) return 0
  const blob = await exportReportXlsx({ title, date_format: getSettings().dateFormat, sheets })
  const d = new Date()
  const slug = title.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'Report'
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `Oikos_${slug}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.xlsx`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return sheets.length
}
