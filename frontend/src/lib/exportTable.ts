import { createContext, useContext } from 'react'
import type { GridApi } from 'ag-grid-community'
import { getSettings } from './settings'
import { exportReportXlsx } from './api'

// Report → Export to Excel: every table of the report on screen goes into one .xlsx file, one sheet each, named
// after the heading above it. Plain HTML tables are read from the page; data grids (AG Grid, which are not
// <table>s) register themselves through GridExportRegistry from their Copy to Excel button. Cells are typed here
// (numbers, percentages, dates) from the text the page shows, so Excel gets real numbers it can add up. The figure
// tiles (a small label with a bold value under it) go together into a first sheet, Key Figures; the server
// (POST /api/reports/export-xlsx) writes the workbook.

// Nothing has to be expanded first: while a report is being read, ExportingContext is true and everything collapsed or
// cut to its first rows draws itself in full (useExporting). Marks a table can carry:
//   data-sheet="Name" on it or around it   the sheet's name, instead of the heading above
//   data-headers="A|B" on it               column names for a table without a header row
//   data-level="2" on a row                its depth in a tree; the sheet gets a Level column, so one level can be filtered and added up
//   data-key on a header cell              repeat this column in the detail sheet (data-key="Name" renames it there)
//   data-no-export                         leave this out
// A table opened inside a row (the transactions of a security) does not go in the middle of the outer one: all of them
// together make a second sheet, "… detail", each line with the first columns of the row it belongs to.
export const ExportingContext = createContext(false)
export const useExporting = () => useContext(ExportingContext)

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

// The text of a cell, with a space between pieces that only a margin separates on screen (a name and its ticker), without its buttons.
function cellText(cell: Element): string {
  let out = '', last: Element | null = null
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const t = n.textContent ?? ''
      if (!t) return
      if (out && last !== n.parentElement && /[\p{L}\p{N}%)]$/u.test(out) && /^[\p{L}\p{N}(]/u.test(t)) out += ' '
      out += t; last = n.parentElement
    } else if (n instanceof Element && !n.matches('.no-print,[data-no-export]')) n.childNodes.forEach(walk)
  }
  cell.childNodes.forEach(walk)
  return clean(out).replace(/^[▾▸▼▶↳]\s*/, '')
}

const isText = (c: XCell | undefined) => typeof c === 'string' || (typeof c === 'object' && c !== null && 'd' in c)
type DetailTable = { parent: XCell[]; head: string[]; rows: XCell[][] }

function tableSheets(table: HTMLTableElement): { rows: XCell[][]; detail: XCell[][] } {
  const rowsOf = (t: Element) => Array.from(t.querySelectorAll('tr')).filter(tr => tr.closest('table') === t)
  const cellsOf = (tr: Element) => Array.from(tr.children).filter(c => c.matches('th,td')) as HTMLTableCellElement[]
  const read = (tr: Element): XCell[] => cellsOf(tr).flatMap(c => {
    const text = cellText(c)
    return [c.tagName === 'TH' ? (text.replace(/\s*[⇅▲▼]$/, '') || null) : typedCell(text), ...Array<XCell>(Math.max(c.colSpan - 1, 0)).fill(null)]
  })
  const isHead = (tr: Element) => cellsOf(tr).every(c => c.tagName === 'TH')
  const all = rowsOf(table)
  const levels = all.some(tr => Number(tr.getAttribute('data-level')) > 1)

  const rows: XCell[][] = [], parents: XCell[][] = [], details: DetailTable[] = []
  const headers = table.getAttribute('data-headers')
  if (headers) rows.push(headers.split('|'))
  let parent: XCell[] = []
  for (const tr of all) {
    const inner = Array.from(tr.querySelectorAll('table')).filter(t => t.parentElement?.closest('table') === table)
    if (inner.length) {
      if (parents[parents.length - 1] !== parent) parents.push(parent)
      for (const t of inner) {
        const trs = rowsOf(t), head = trs.find(isHead)
        details.push({ parent, head: head ? read(head).map(h => String(h ?? '')) : [], rows: trs.filter(r => r !== head).map(read) })
      }
      continue
    }
    const cells = read(tr)
    if (!cells.length) continue
    if (!isHead(tr)) parent = cells
    rows.push(levels ? [isHead(tr) ? 'Level' : Number(tr.getAttribute('data-level')) || null, ...cells] : cells)
  }
  // a column with neither a name nor anything in it (the ▸ of rows that open) is left out
  const used = (rows[0] ?? []).map((_, i) => rows.some(r => r[i] != null && r[i] !== ''))
  const trimmed = rows.map(r => r.filter((_, i) => used[i] ?? true))
  if (!details.length) return { rows: trimmed, detail: [] }

  // The columns that say which row a line belongs to: those marked data-key, else the first two that hold text or a date
  const headRow = all.find(isHead)
  const names = headRow ? read(headRow).map(h => String(h ?? '')) : []
  const marks = new Map<number, string>()
  if (headRow) cellsOf(headRow).reduce((i, c) => { if (c.hasAttribute('data-key')) marks.set(i, c.getAttribute('data-key') ?? ''); return i + c.colSpan }, 0)
  const cols = [...new Set(details.flatMap(d => d.head))]
  let keys = marks.size ? [...marks].map(([i, n]) => ({ i, name: n && n !== 'true' ? n : names[i] }))
    : names.map((name, i) => ({ i, name })).filter(k => k.name && parents.some(p => isText(p[k.i]))).slice(0, 2)
  keys = keys.filter(k => !cols.includes(k.name))
  const detail: XCell[][] = [[...keys.map(k => k.name), ...cols]]
  for (const d of details) for (const r of d.rows)
    detail.push([...keys.map(k => d.parent[k.i] ?? null), ...cols.map(c => { const i = d.head.indexOf(c); return i < 0 ? null : r[i] ?? null })])
  return { rows: trimmed, detail }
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
    if (!lab || v.hasAttribute('data-no-kpi') || v.closest('table,.ag-root-wrapper,[data-no-export]') || !v.getClientRects().length) return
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
  const items: { el: Element; read: () => { rows: XCell[][]; detail: XCell[][] } }[] = []
  container.querySelectorAll('table').forEach(t => {
    if (!t.parentElement?.closest('table') && !t.closest('[data-no-export]')) items.push({ el: t, read: () => tableSheets(t) })
  })
  for (const g of grids) if (g.el && container.contains(g.el) && !g.el.closest('[data-no-export]')) items.push({ el: g.el, read: () => ({ rows: gridSheetRows(g.api), detail: [] }) })
  items.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  const sheets: XSheet[] = []
  const figures = keyFigureRows(container)
  if (figures.length > 1) sheets.push({ name: 'Key Figures', rows: figures })
  const nFigures = sheets.length
  for (const it of items) {
    const { rows, detail } = it.read()
    if (rows.length < 2) continue                         // a header with no rows
    const given = it.el.closest('[data-sheet]')?.getAttribute('data-sheet')
    const name = (given || headingAbove(it.el)).replace(/^[^\p{L}\p{N}]+/u, '') || `Table ${sheets.length - nFigures + 1}`
    sheets.push({ name, rows })
    if (detail.length > 1) sheets.push({ name: `${name.slice(0, 24).trim()} detail`, rows: detail })      // Excel allows 31 characters
  }
  return sheets
}

// Parts that were just told to draw themselves in full may still be fetching: wait until nothing shows a spinner.
async function settled(container: HTMLElement) {
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
  await wait(100)
  for (let i = 0; container.querySelector('.animate-spin'); i++) {
    if (i >= 300) throw new Error('The report is still loading')
    await wait(200)
  }
}

// `onRead` is called once the page has been read, so it can be collapsed again while the file is being made.
export async function exportReport(title: string, container: HTMLElement, grids: Iterable<GridEntry>, onRead: () => void): Promise<number> {
  let sheets: XSheet[]
  try {
    await settled(container)
    sheets = collectSheets(container, grids)
  } finally { onRead() }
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
