import { createContext } from 'react'
import type { GridApi } from 'ag-grid-community'
import { getSettings } from './settings'
import { exportReportXlsx } from './api'

// Report → Export to Excel: every table of the report on screen goes into one .xlsx file, one sheet each, named
// after the heading above it. Plain HTML tables are read from the page; data grids (AG Grid, which are not
// <table>s) register themselves through GridExportRegistry from their Copy to Excel button. Cells are typed here
// (numbers, percentages, dates) from the text the page shows, so Excel gets real numbers it can add up. The figure
// tiles (a small label with a bold value under it) go together into a first sheet, Key Figures; the server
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
  const digits = m[3].replace(/\s/g, '')
  if (/^0\d/.test(digits)) return t                     // a code such as 0095, not a number
  const esc = (c: string) => c.replace(/[.,]/, '\\$&')
  const dec = esc(decimalSep)
  let plain: string
  if (new RegExp(`^\\d+(${dec}\\d+)?$`).test(digits)) plain = digits.replace(decimalSep, '.')
  else if (thousandSep.trim() && new RegExp(`^\\d{1,3}(${esc(thousandSep)}\\d{3})+(${dec}\\d+)?$`).test(digits)) plain = digits.split(thousandSep).join('').replace(decimalSep, '.')
  else if (/^\d+\.\d+$/.test(digits)) plain = digits      // a figure the page always writes with a point, such as 32.6%
  else return t
  const n = Number(plain) * ((m[1] || m[2]) === '-' ? -1 : 1)
  const dp = plain.includes('.') ? plain.length - plain.indexOf('.') - 1 : 0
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

// The figure tiles: a bold value right under a small label, outside any table. A tile laid out in another way can mark its
// value with data-kpi, and a setting that looks like a figure is left out with data-no-kpi. What follows the value in the tile is its note.
const VALUE_CLASS = /(^|\s)(font-bold|font-semibold)(\s|$)/
// text-xs (0.75rem) or smaller, on the label itself or inherited; measured on the element that holds the label's text
function isSmallText(el: Element): boolean {
  let e = el
  while (e.firstElementChild && !Array.from(e.childNodes).some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) e = e.firstElementChild
  return parseFloat(getComputedStyle(e).fontSize) <= 0.76 * parseFloat(getComputedStyle(document.documentElement).fontSize)
}
const shownText = (el: Element) => clean((el as HTMLElement).innerText ?? el.textContent ?? '')

// The heading of the section a tile stands in: one written right above it or above a box around it, not one inside another box.
function sectionOf(v: Element): string {
  for (let el = v.parentElement, depth = 0; el && depth < 6; el = el.parentElement, depth++) {
    for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) if (sib.matches('h1,h2,h3,h4')) return clean(sib.textContent ?? '')
  }
  return ''
}

export function keyFigureRows(container: HTMLElement): XCell[][] {
  const rows: XCell[][] = []
  container.querySelectorAll('p,div,span').forEach(v => {
    const marked = v.hasAttribute('data-kpi')
    if (!marked && (!VALUE_CLASS.test(v.className) || v.tagName === 'SPAN')) return
    const lab = v.previousElementSibling
    if (!lab || v.hasAttribute('data-no-kpi') || v.closest('table,.ag-root-wrapper') || !v.getClientRects().length) return
    if (!marked && (!lab.matches('p,div,span') || !isSmallText(lab) || VALUE_CLASS.test(lab.className))) return
    const label = clean(lab.textContent ?? ''), value = shownText(v)
    if (!label || !value || label.length > 80 || value.length > 80) return
    if (!marked && !/\d|^[—–]$/.test(value)) return        // a name or a sentence, not a figure
    const notes: string[] = []
    for (let n = v.nextElementSibling; n; n = n.nextElementSibling) { const t = shownText(n); if (t) notes.push(t) }
    rows.push([sectionOf(v).replace(/^[^\p{L}\p{N}]+/u, '') || null, label, typedCell(value), notes.join(' · ').slice(0, 300) || null])
  })
  // the section and note columns only when some figure has one
  const keep = [0, 1, 2, 3].filter(i => i === 1 || i === 2 || rows.some(r => r[i] != null))
  return [['Section', 'Figure', 'Value', 'Note'], ...rows].map(r => keep.map(i => r[i]))
}

export function collectSheets(container: HTMLElement, grids: Iterable<GridEntry>): XSheet[] {
  const items: { el: Element; rows: () => XCell[][] }[] = []
  container.querySelectorAll('table').forEach(t => items.push({ el: t, rows: () => tableSheetRows(t) }))
  for (const g of grids) if (g.el && container.contains(g.el)) items.push({ el: g.el, rows: () => gridSheetRows(g.api) })
  items.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  const sheets: XSheet[] = []
  const figures = keyFigureRows(container)
  if (figures.length > 1) sheets.push({ name: 'Key Figures', rows: figures })
  const nFigures = sheets.length
  for (const it of items) {
    const rows = it.rows()
    if (rows.length < 2) continue                         // a header with no rows
    sheets.push({ name: headingAbove(it.el).replace(/^[^\p{L}\p{N}]+/u, '') || `Table ${sheets.length - nFigures + 1}`, rows })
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
