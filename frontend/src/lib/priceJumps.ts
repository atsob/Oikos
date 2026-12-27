import type { ColDef } from 'ag-grid-community'
import { fmtNum } from './utils'

/** The columns of one price jump (two consecutive prices), shared by Market Data → Anomalies and a security's Price Anomalies tab. */
export const PRICE_JUMP_COLS: ColDef[] = [
  { field: 'held', headerName: 'Held', width: 90, cellDataType: false, headerTooltip: 'An account held this security at the time of the jump', valueFormatter: p => p.value ? 'Yes' : '', filterValueGetter: p => p.data?.held ? 'Yes' : 'No' },
  { field: 'prev_date', headerName: 'From', width: 115 },
  { field: 'prev_close', headerName: 'Price before', width: 125, type: 'numericColumn', filter: 'agNumberColumnFilter', valueFormatter: p => fmtNum(Number(p.value), 4) },
  { field: 'date', headerName: 'To', width: 115 },
  { field: 'close', headerName: 'Price after', width: 120, type: 'numericColumn', filter: 'agNumberColumnFilter', valueFormatter: p => fmtNum(Number(p.value), 4) },
  { field: 'change_pct', headerName: 'Change', width: 115, type: 'numericColumn', filter: 'agNumberColumnFilter', valueFormatter: p => `${Number(p.value) > 0 ? '+' : ''}${fmtNum(Number(p.value), 1)}%` },
  { field: 'days_between', headerName: 'Days', width: 90, type: 'numericColumn', filter: 'agNumberColumnFilter', headerTooltip: 'Days between the two prices' },
  { field: 'source', headerName: 'Source', width: 190, headerTooltip: 'Where the two prices come from', valueGetter: p => p.data?.prev_source === p.data?.source ? (p.data?.source ?? '') : `${p.data?.prev_source ?? 'Unknown'} → ${p.data?.source ?? 'Unknown'}` },
  { field: 'note', headerName: 'Possible reason', width: 190 },
]
