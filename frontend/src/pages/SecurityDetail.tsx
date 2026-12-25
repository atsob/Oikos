import React, { useState, useMemo, useRef, useEffect } from 'react'
import { usePersist, useGridColumnState, useGridScrollState, useGridFilterState, useLiveRefetchInterval, useGridApi, useSettings } from '@/lib/hooks'
import { useShownCount, countText } from '@/lib/rowCount'
import { yahooUrl, tradingViewUrl } from '@/lib/externalLinks'
import ExtLink from '@/components/ExtLink'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import AppGrid from '@/components/AppGrid'
import Plot from '@/components/Plot'
import { ArrowLeft, Plus, Trash2, Pencil, Save, X, Search, ArrowLeftRight } from 'lucide-react'
import { Card, CardBody, PageHeader, Button, Input, Spinner, StatCard, ColumnsMenu, CopyToExcelButton, Tooltip, DateInput } from '@/components/ui'
import { AG_GRID_COLUMN_TYPES } from '@/lib/uiHooks'
import PricesUpdatedAuto from '@/components/PricesUpdatedAuto'
import { plotLayout, plotAxis, fmtNum, fmtPct, fmtEur, fmtDate, todayLocal, toLocalISODate, daysAgoLocal } from '@/lib/utils'
import { usePhone } from '@/lib/useMedia'
import { MobileCard } from '@/components/mobile'
import { useTheme } from '@/lib/themeContext'
import type { FundCountryRow } from '@/lib/api'
import {
  getSecurities, getPriceHistory, getTechnicalLevels, addPrice, deletePrice, deletePricesBulk,
  getSecurityTransactions, getSecurityHoldings,
  getSecurityFundComposition, getSecurityFundMembership, getFundCountryExposure, saveFundCountryExposure, clearFundCountryExposure, parseCountryText, getCountryList, getFundCountrySource, setFundCountrySource, downloadCountryExposure, getFundCurrencyExposure, saveFundCurrencyExposure, clearFundCurrencyExposure, setSecurityCategoryOverride,
  setSecurityMorningstarCategory,
  setSecurityAssetMixOverride, setSecurityAssetClassOverride, setSecurityExpenseRatioOverride, setSecurityFieldOverride, setSecurityBreakdownOverride,
  addSecurityTopHolding, updateSecurityTopHolding, deleteSecurityTopHolding,
  getSecurityDividends, getSecurityDividendStats, createSecurityDividend, updateSecurityDividend, deleteSecurityDividend, deleteSecurityDividendsBulk,
  getSecurityCorporateActions, updateCorporateAction, deleteCorporateAction,
  previewCorporateAction, executeCorporateAction, applySplitCorporateAction,
  getSecurityPriceAnomalies, deleteSecurityPrice,
  downloadYahooInfo, downloadYahooDividends, downloadStockSplits, downloadFundComposition, downloadMorningstar, downloadFundamentals, downloadYahooPrices, downloadTvInfo, downloadTvPrices, downloadIsin, downloadSolidusBonds,
  importPricesFromFile, upsertSecurity, getCurrencies,
  getTaxCategoryRules,
  getAccounts, getPortfolioSignals, getFundamentalScores, getPnl, getIssuers,
  getNews, markNewsRead,
  getAlertsDefinitions, saveAlert, toggleAlert, deleteAlert,
} from '@/lib/api'
import { InvTransactionModal } from '@/components/InvTransactionModal'
import { duplicateInvForm, emptyInvForm, createInvestment, updateInvestment, deleteInvestment } from '@/lib/invTransaction'
import type { InvFormData } from '@/components/InvTransactionModal'
import { InvTransferModal } from '@/components/InvTransferModal'
import { SecurityFormFields } from '@/components/SecurityForm'
import { EMPTY_SECURITY_FORM } from '@/lib/securityForm'
import { NewsList } from '@/pages/News'
import { BenchmarkTab } from '@/pages/Reports'
import type { NewsItem } from '@/pages/News'
import { STYLE_BOX_CATEGORIES, ASSET_CLASS_OVERRIDE_OPTIONS } from '@/lib/xrayCategories'
import { periodToFromDate, type ChartPeriod } from '@/lib/chartPeriods'
import { PeriodSelector } from '@/components/PeriodSelector'
import { SrSummary, LineToggles } from '@/components/SupportResistance'
import { srTraces, groupLegends, filterLines } from '@/lib/technical'
import { CurrencyLink, CurrencyCell } from '@/components/CurrencyLink'
import { useOnChange } from '@/lib/useOnChange'


function fmt(n: unknown, dec = 4) { return fmtNum(n != null ? Number(n) : null, dec) }
function fmtPctLocal(n: unknown, dec = 2) {
  if (n == null) return '—'
  return fmtPct(Number(n), dec)
}

// Simple moving average, keyed by ISO date string. Takes a separate, further-back
// -reaching price history than what's actually plotted, so a fixed MA50/MA200 line
// has real values from the very first date of the visible window instead of
// starting blank for its first 50/200 points — the same "seed further back, trim
// to the display window" idea used for Benchmark's price ffill.
function maSeriesMap(rows: Record<string, unknown>[], days: number): Map<string, number> {
  const map = new Map<string, number>()
  for (let i = days - 1; i < rows.length; i++) {
    let sum = 0
    for (let j = i - days + 1; j <= i; j++) sum += Number(rows[j].close)
    map.set(String(rows[i].date).slice(0, 10), sum / days)
  }
  return map
}

// ── Prices Tab ────────────────────────────────────────────────────────────────
const PRICES_TAB_COLS = [
  { colId: 'select', checkboxSelection: true, headerCheckboxSelection: true, width: 40, pinned: 'left' as const, sortable: false, filter: false, resizable: false },
  { field: 'date', headerName: 'Date', width: 110, sort: 'desc' as const },
  { field: 'close',  headerName: 'Close',  width: 110, valueFormatter: (p: { value: unknown }) => p.value != null ? fmtNum(Number(p.value), 4) : '' },
  { field: 'high',   headerName: 'High',   width: 110, valueFormatter: (p: { value: unknown }) => p.value != null ? fmtNum(Number(p.value), 4) : '—' },
  { field: 'low',    headerName: 'Low',    width: 110, valueFormatter: (p: { value: unknown }) => p.value != null ? fmtNum(Number(p.value), 4) : '—' },
  { field: 'volume', headerName: 'Volume', width: 120, valueFormatter: (p: { value: unknown }) => p.value != null ? Number(p.value).toLocaleString() : '—' },
  { field: 'source', headerName: 'Source', width: 110 },
  { field: 'downloaded_at', headerName: 'Downloaded At', flex: 1 },
]

function PricesTab({ secId }: { secId: number }) {
  const gridCols = useGridColumnState('security-detail-prices', PRICES_TAB_COLS)
  // No scroll restore here: the price list is newest first and should open at the newest date (a saved offset —
  // shared by every security — opened it some rows down, at an older date).
  const gridFilter = useGridFilterState('security-detail-prices')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })
  const { isDark } = useTheme()
  const qc = useQueryClient()
  const liveRefetchMs = useLiveRefetchInterval()
  const [period, setPeriod] = usePersist<ChartPeriod>('sec_chart_period', 'YTD')
  const fromDate = periodToFromDate(period)
  const [priceSearch, setPriceSearch] = useState('')
  const [selectedDates, setSelectedDates] = useState<string[]>([])
  const [action, setAction] = useState<'save' | 'delete'>('save')
  const [entryDate, setEntryDate] = useState(todayLocal())
  const [entryValue, setEntryValue] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [importFile, setImportFile] = useState<File | null>(null)
  const [importConflict, setImportConflict] = useState<'skip' | 'overwrite'>('skip')
  const [importMsg, setImportMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const { data: history = [], isLoading } = useQuery({
    queryKey: ['price-history', secId, fromDate],
    queryFn: () => getPriceHistory(secId, fromDate),
    refetchInterval: liveRefetchMs,
  })
  // Extra lookback purely to seed the MA50/MA200 lines below — see maSeriesMap's comment.
  const maSeedFromDate = useMemo(() => {
    const d = new Date(fromDate)
    d.setDate(d.getDate() - 400)
    return toLocalISODate(d)
  }, [fromDate])
  const { data: maSeedHistory = [] } = useQuery({
    queryKey: ['price-history', secId, maSeedFromDate],
    queryFn: () => getPriceHistory(secId, maSeedFromDate),
    refetchInterval: liveRefetchMs,
  })
  const ma50Map = useMemo(() => maSeriesMap(maSeedHistory as Record<string, unknown>[], 50), [maSeedHistory])
  const ma200Map = useMemo(() => maSeriesMap(maSeedHistory as Record<string, unknown>[], 200), [maSeedHistory])
  const ma50Trace = useMemo(() => {
    const h = history as Record<string, unknown>[]
    return { x: h.map(r => r.date), y: h.map(r => ma50Map.get(String(r.date).slice(0, 10)) ?? null) }
  }, [history, ma50Map])
  const ma200Trace = useMemo(() => {
    const h = history as Record<string, unknown>[]
    return { x: h.map(r => r.date), y: h.map(r => ma200Map.get(String(r.date).slice(0, 10)) ?? null) }
  }, [history, ma200Map])
  // Shares the ['portfolio-signals'] query with AnalysisTab/PortfolioActionSignalsTab.
  const { data: signalsData = [] } = useQuery({ queryKey: ['portfolio-signals'], queryFn: getPortfolioSignals, staleTime: 300_000 })
  const signal = (signalsData as Record<string, unknown>[]).find(s => Number(s.securities_id) === secId)
  const [settings] = useSettings()
  // the security's own stop (scaled to its volatility by default), worked out with the signals
  const trailingStopPrice = signal?.trailing_stop_price != null ? Number(signal.trailing_stop_price) : null
  const trailingStopTriggered = signal?.trailing_stop_triggered == null ? null : Boolean(signal.trailing_stop_triggered)
  const trailingStopPct = signal?.trailing_stop_pct != null ? Number(signal.trailing_stop_pct) : settings.trailingStopPct
  const trailingStopSince = signal?.trailing_stop_since ? String(signal.trailing_stop_since) : null
  // Shares the ['sec-transactions', secId] query with InvestmentTransactionsTab —
  // switching tabs doesn't re-fetch.
  const { data: txHistory = [] } = useQuery({
    queryKey: ['sec-transactions', secId],
    queryFn: () => getSecurityTransactions(secId),
    refetchInterval: liveRefetchMs,
  })
  // Shares the ['alert-definitions'] query with AlertsTab.
  const { data: allAlerts = [] } = useQuery({
    queryKey: ['alert-definitions'],
    queryFn: getAlertsDefinitions,
    refetchInterval: liveRefetchMs,
  })
  const priceAlerts = useMemo(() => (allAlerts as Record<string, unknown>[]).filter(a =>
    Boolean(a.is_active) &&
    (a.alert_type === 'price_above' || a.alert_type === 'price_below' || a.alert_type === 'pct_below_high') &&
    Number(a.securities_id) === secId &&
    a.trigger_level != null
  ), [allAlerts, secId])
  // Shares the ['sec-holdings', secId] query with OverviewTab/InvestmentTransactionsTab.
  const { data: holdingsData } = useQuery({
    queryKey: ['sec-holdings', secId],
    queryFn: () => getSecurityHoldings(secId),
    refetchInterval: liveRefetchMs,
  })
  const avgCostPerShare = useMemo(() => {
    const holdings = ((holdingsData as { holdings: Record<string, unknown>[] }) ?? { holdings: [] }).holdings
    const totalQty = holdings.reduce((s, r) => s + Number(r.qty_held ?? 0), 0)
    const totalCost = holdings.reduce((s, r) => s + Number(r.cost_basis ?? 0), 0)
    return totalQty ? totalCost / totalQty : null
  }, [holdingsData])

  const importMut = useMutation({
    mutationFn: () => importPricesFromFile(importFile!, secId, importConflict),
    onSuccess: (d) => {
      setImportMsg({ ok: true, text: `Imported ${d.inserted} row(s) — ${d.skipped} skipped (${d.total_rows} total in file).` })
      qc.invalidateQueries({ queryKey: ['price-history', secId] })
    },
    onError: (e: { response?: { data?: { detail?: unknown } } }) => {
      const d = e.response?.data?.detail
      const text = Array.isArray(d) ? (d as { msg?: string }[]).map(x => x.msg ?? String(x)).join('; ') : (typeof d === 'string' ? d : 'Import failed')
      setImportMsg({ ok: false, text })
    },
  })

  const addMut = useMutation({
    mutationFn: addPrice,
    onSuccess: () => { setMsg('Saved.'); qc.invalidateQueries({ queryKey: ['price-history', secId] }); qc.invalidateQueries({ queryKey: ['securities'] }); setEntryValue('') },
    onError: (e: Error) => setMsg(`Error: ${e.message}`),
  })
  const delMut = useMutation({
    mutationFn: ({ sid, d }: { sid: number; d: string }) => deletePrice(sid, d),
    onSuccess: () => { setMsg('Deleted.'); qc.invalidateQueries({ queryKey: ['price-history', secId] }) },
    onError: (e: Error) => setMsg(`Error: ${e.message}`),
  })

  const handleSubmit = () => {
    if (!entryDate) return
    setMsg(null)
    if (action === 'delete') delMut.mutate({ sid: secId, d: entryDate })
    else { if (!entryValue) return; addMut.mutate({ security_id: secId, date: entryDate, close: Number(entryValue) }) }
  }

  const deleteSelected = async () => {
    const dates = [...selectedDates]
    setMsg(null)
    try {
      await deletePricesBulk(secId, dates.map(d => d.trim()))
      setSelectedDates([])
      qc.invalidateQueries({ queryKey: ['price-history', secId] })
      setMsg(`Deleted ${dates.length} record(s).`)
    } catch (e) {
      setMsg(`Error: ${(e as Error).message}`)
    }
  }

  const [maDays, setMaDays] = useState(5)

  const isPending = addMut.isPending || delMut.isPending
  const rows = useMemo(() => [...(history as Record<string, unknown>[])].reverse(), [history])

  const maData = useMemo(() => {
    const h = history as Record<string, unknown>[]
    if (h.length < 2 || maDays < 2) return { x: [] as string[], y: [] as (number | null)[] }
    const x: string[] = [], y: (number | null)[] = []
    for (let i = 0; i < h.length; i++) {
      x.push(h[i].date as string)
      if (i < maDays - 1) { y.push(null); continue }
      let sum = 0
      for (let j = i - maDays + 1; j <= i; j++) sum += Number(h[j].close)
      y.push(sum / maDays)
    }
    return { x, y }
  }, [history, maDays])

  const pctChange = (() => {
    const h = history as Record<string, unknown>[]
    if (h.length < 2) return null
    const first = Number(h[0].close), last = Number(h[h.length - 1].close)
    if (!first) return null
    return ((last - first) / first) * 100
  })()

  // Markers for Buy/Sell (and equivalent) investment transactions, plotted on
  // top of the price line so it's obvious where in time a trade happened.
  // Reinvest gets its own marker rather than being lumped in with Buy — it
  // still adds to the position, but it's funded by a dividend rather than
  // fresh cash, which is worth being able to tell apart at a glance.
  const txMarkers = useMemo(() => {
    const h = history as Record<string, unknown>[]
    const closeByDate = new Map(h.map(r => [String(r.date).slice(0, 10), Number(r.close)]))
    const BUY_LIKE = new Set(['Buy', 'ShrIn', 'Grant', 'Vest', 'Exercise'])
    const REINVEST_LIKE = new Set(['Reinvest'])
    const SELL_LIKE = new Set(['Sell', 'ShrOut', 'Expire'])
    const inRange = (txHistory as Record<string, unknown>[]).filter(r => String(r.date).slice(0, 10) >= fromDate)
    const pts = (set: Set<string>) => mergeSameDayTrades(inRange.filter(r => set.has(String(r.action))), closeByDate)
    return { buys: pts(BUY_LIKE), reinvests: pts(REINVEST_LIKE), sells: pts(SELL_LIKE) }
  }, [history, txHistory, fromDate])

  // Avg Cost, Trailing Stop, and price alerts render as ordinary legend-toggleable line
  // traces spanning the visible date range (same idea as the Close/MA50/MA200 traces
  // above, and how Buy/Sell already appear in the legend) instead of paper-anchored
  // shapes with floating text labels — those floated labels either sat on top of the
  // price line or, pushed into the margin, ended up clipped next to the volume axis.
  // A trace needs none of that: it's real chart data, so it can never be clipped or
  // overlap anything it isn't actually drawn under, and its value lives in the legend.
  const historyDates = useMemo(() => {
    const h = history as Record<string, unknown>[]
    return h.length ? [h[0].date as string, h[h.length - 1].date as string] : []
  }, [history])

  const alertTraces = useMemo(() => !historyDates.length ? [] : priceAlerts.map(a => {
    const isAbove = a.alert_type === 'price_above'
    const y = Number(a.trigger_level)
    const pct = a.alert_type === 'pct_below_high' ? ` (${fmtNum(Number(a.threshold), 2)}% below 52W high)` : ''
    const label = `${isAbove ? '▲' : '▼'} Alert ${fmtNum(y, 4)}${pct}${a.note ? ` · ${String(a.note)}` : ''}`
    return {
      x: historyDates, y: [y, y], type: 'scatter' as const, mode: 'lines' as const, name: label,
      line: { color: isAbove ? '#0d9488' : '#db2777', width: 2, dash: 'dash' as const },
      hovertemplate: `${label}<extra></extra>`,
    }
  }), [priceAlerts, historyDates])

  const avgCostTrace = useMemo(() => avgCostPerShare == null || !historyDates.length ? null : {
    x: historyDates, y: [avgCostPerShare, avgCostPerShare], type: 'scatter' as const, mode: 'lines' as const,
    name: `Avg Cost ${fmtNum(avgCostPerShare, 4)}`,
    line: { color: '#6d28d9', width: 2.4, dash: 'dot' as const },
    hovertemplate: `Avg Cost ${fmtNum(avgCostPerShare, 4)}<extra></extra>`,
  }, [avgCostPerShare, historyDates])

  // Trailing-stop reference line — trailing 1-year high minus the configured %
  // (Tools → System → App Settings → Trailing Stop), same figure as Portfolio
  // Action Signals and the Analysis tab's Trend section.
  const trailingStopTrace = useMemo(() => trailingStopPrice == null || !historyDates.length ? null : {
    x: historyDates, y: [trailingStopPrice, trailingStopPrice], type: 'scatter' as const, mode: 'lines' as const,
    name: `Trailing Stop ${fmtNum(trailingStopPrice, 4)}`,
    line: { color: '#b45309', width: 2.4, dash: 'dashdot' as const },
    hovertemplate: `Trailing Stop ${fmtNum(trailingStopPrice, 4)}<extra></extra>`,
  }, [trailingStopPrice, historyDates])

  // Support / resistance from the plotted period (daily high/low where stored).
  const [showSr, setShowSr] = usePersist('chart_sr_show', true)
  const { data: srLevels = [] } = useQuery({
    queryKey: ['sr-levels', 'security', secId, fromDate],
    queryFn: () => getTechnicalLevels({ kind: 'security', id: secId }, fromDate),
    enabled: showSr,
    refetchInterval: liveRefetchMs,
  })
  const srLineTraces = useMemo(() => showSr && historyDates.length ? srTraces(srLevels, historyDates[0], historyDates[1], v => fmtNum(v, 4)) : [],
    [showSr, srLevels, historyDates])

  const chartTraces = [
            {
              x: (history as Record<string, unknown>[]).map(r => r.date),
              y: (history as Record<string, unknown>[]).map(r => r.close),
              type: 'scatter', mode: 'lines', name: 'Close',
              line: { color: '#2563eb', width: 2 },
              yaxis: 'y',
            },
            {
              x: maData.x, y: maData.y,
              type: 'scatter', mode: 'lines', name: `MA${maDays}`,
              line: { color: '#f59e0b', width: 2, dash: 'dot' },
              yaxis: 'y',
              connectgaps: false,
            },
            {
              x: ma50Trace.x, y: ma50Trace.y,
              type: 'scatter', mode: 'lines', name: 'MA50',
              line: { color: '#06b6d4', width: 2 },
              yaxis: 'y',
              connectgaps: false,
            },
            {
              x: ma200Trace.x, y: ma200Trace.y,
              type: 'scatter', mode: 'lines', name: 'MA200',
              line: { color: '#c026d3', width: 2 },
              yaxis: 'y',
              connectgaps: false,
            },
            ...(avgCostTrace ? [avgCostTrace] : []),
            ...(trailingStopTrace ? [trailingStopTrace] : []),
            ...alertTraces,
            ...srLineTraces,
            {
              x: (history as Record<string, unknown>[]).map(r => r.date),
              y: (history as Record<string, unknown>[]).map(r => r.volume != null ? Number(r.volume) : null),
              type: 'bar', name: 'Volume',
              marker: { color: 'rgba(148,163,184,0.4)' },
              yaxis: 'y2',
              hovertemplate: '%{y:,.0f}<extra>Volume</extra>',
            },
            {
              // Drawn before Buy/Sell — Plotly stacks later traces on top, and
              // Reinvest is by far the most frequent marker (a dividend reinvest
              // can land on the same day as a real Buy/Sell), so it must sit
              // underneath or it silently covers the rarer, more important ones.
              x: txMarkers.reinvests.map(p => p.d),
              y: txMarkers.reinvests.map(p => p.y),
              type: 'scatter', mode: 'markers', name: 'Reinvest',
              marker: { color: '#14b8a6', size: 10, symbol: 'diamond', line: { color: '#0f766e', width: 1 } },
              yaxis: 'y',
              text: txMarkers.reinvests.map(p => `${p.action}: ${fmt(p.quantity, 4)} @ ${fmt(p.price)}${p.fills > 1 ? ` (${p.fills} fills)` : ''}`),
              hovertemplate: '%{text}<extra></extra>',
            },
            {
              x: txMarkers.buys.map(p => p.d),
              y: txMarkers.buys.map(p => p.y),
              type: 'scatter', mode: 'markers', name: 'Buy',
              marker: { color: '#22c55e', size: 11, symbol: 'triangle-up', line: { color: '#15803d', width: 1 } },
              yaxis: 'y',
              text: txMarkers.buys.map(p => `${p.action}: ${fmt(p.quantity, 4)} @ ${fmt(p.price)}${p.fills > 1 ? ` (${p.fills} fills, avg)` : ''}`),
              hovertemplate: '%{text}<extra></extra>',
            },
            {
              x: txMarkers.sells.map(p => p.d),
              y: txMarkers.sells.map(p => p.y),
              type: 'scatter', mode: 'markers', name: 'Sell',
              marker: { color: '#ef4444', size: 11, symbol: 'triangle-down', line: { color: '#b91c1c', width: 1 } },
              yaxis: 'y',
              text: txMarkers.sells.map(p => `${p.action}: ${fmt(p.quantity, 4)} @ ${fmt(p.price)}${p.fills > 1 ? ` (${p.fills} fills, avg)` : ''}`),
              hovertemplate: '%{text}<extra></extra>',
            },
  ]
  const [showMa, setShowMa] = usePersist('chart_ma_show', true)
  const [showRef, setShowRef] = usePersist('chart_ref_show', true)
  const lg = groupLegends(filterLines(chartTraces, showMa, showRef), isDark, 340)

  return (
    <div className="p-3 sm:p-4 space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <PeriodSelector value={period} onChange={setPeriod} />
        {pctChange != null && !isLoading && (
          <span className={`text-sm font-semibold tabular-nums ${pctChange >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
            {pctChange >= 0 ? '+' : ''}{fmtPctLocal(pctChange)}
          </span>
        )}
        {signal?.ma_trend != null && (
          <span className={`text-xs font-semibold px-2 py-1 rounded ${signal.ma_trend === 'Golden' ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>
            {signal.ma_trend === 'Golden' ? '▲' : '▼'} {String(signal.ma_trend)} Cross
          </span>
        )}
        {trailingStopTriggered != null && (
          <span className={`text-xs font-semibold px-2 py-1 rounded ${trailingStopTriggered ? 'bg-red-50 text-red-600' : 'bg-slate-100 text-slate-500'}`}>
            {trailingStopTriggered ? `🔻 Trailing Stop Triggered (${fmtNum(trailingStopPct, 1)}% off 1Y high${trailingStopSince ? `, since ${fmtDate(trailingStopSince)}` : ''})` : `Trailing Stop OK (${fmtNum(trailingStopPct, 1)}%)`}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2">
        <label className="text-xs font-medium text-slate-500">MA Days</label>
        <input
          type="number" min={2} max={200} value={maDays}
          onChange={e => setMaDays(Math.max(2, Math.min(200, Number(e.target.value) || 5)))}
          className="w-16 rounded border border-slate-300 px-2 py-0.5 text-xs text-center"
        />
        <span className="text-xs text-slate-400">plus the fixed MA50/MA200 trend lines below</span>
      </div>

      {!isLoading && <SrSummary levels={srLevels} show={showSr} onToggle={setShowSr} fmt={v => fmtNum(v, 4)}
        lead={<LineToggles showMa={showMa} onMa={setShowMa} showRef={showRef} onRef={setShowRef} />} />}
      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div> : (
        <Plot
          data={lg.data}
          layout={{
            height: 340 + lg.extra,
            margin: { t: 10, r: 60, b: 40 + lg.extra, l: 70, autoexpand: false },
            hovermode: 'x unified',
            yaxis: plotAxis(isDark, { tickformat: '.4f', title: 'Price' }),
            yaxis2: { overlaying: 'y', side: 'right', showgrid: false, tickformat: '.2s',
              title: 'Volume', color: isDark ? '#94a3b8' : '#64748b', tickfont: { size: 10 } },
            ...lg.layout,
            bargap: 0.1,
            ...plotLayout(isDark),
          }}
          config={{ displayModeBar: true, responsive: true }}
          style={{ width: '100%' }}
        />
      )}

      <div className="flex items-center gap-3">
        <Search size={14} className="text-slate-400" />
        <Input className="w-56 h-7 text-xs" placeholder="Search…" value={priceSearch} onChange={e => setPriceSearch(e.target.value)} />
        {selectedDates.length > 0 && (
          <Button size="sm" variant="destructive" disabled={isPending} onClick={deleteSelected}>
            <Trash2 size={13} /> Delete {selectedDates.length} selected
          </Button>
        )}
        {gridFilter.hasFilters && (
          <button onClick={() => gridFilter.clearFilters(gridApi)}
            className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
            ✕ Clear Filters
          </button>
        )}
        <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
        <CopyToExcelButton gridApi={gridApi} />
      </div>
      <div className="ag-theme-alpine" style={{ height: '300px', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={rows}
          quickFilterText={priceSearch}
          rowSelection="multiple"
          onSelectionChanged={e => setSelectedDates(e.api.getSelectedRows().map((r: Record<string, unknown>) => r.date as string))}
          onFilterChanged={gridFilter.onFilterChanged}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          columnDefs={gridCols.colDefs}
          defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
        />
      </div>

      <div className="border-t border-slate-200 pt-4">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Import from File</p>
        <p className="text-xs text-slate-500 mb-3">
          Upload a tab-separated <code className="bg-slate-100 px-1 rounded">.txt</code> / <code className="bg-slate-100 px-1 rounded">.csv</code> / <code className="bg-slate-100 px-1 rounded">.tsv</code> file.
          The importer finds the <code className="bg-slate-100 px-1 rounded">Date</code> header row automatically.
        </p>
        <div className="flex flex-wrap gap-4 items-end mb-4">
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">File</label>
            <label className="cursor-pointer flex items-center gap-2">
              <span className="px-3 py-1.5 bg-slate-800 text-white text-xs rounded hover:bg-slate-700 transition-colors">⬆ Choose file</span>
              <span className="text-xs text-slate-500">{importFile ? importFile.name : 'TXT, CSV, TSV'}</span>
              <input type="file" accept=".txt,.csv,.tsv" className="hidden"
                onChange={e => { setImportFile(e.target.files?.[0] ?? null); setImportMsg(null) }} />
            </label>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">If date exists</label>
            <div className="flex gap-3">
              {(['skip', 'overwrite'] as const).map(v => (
                <label key={v} className="flex items-center gap-1.5 text-xs cursor-pointer">
                  <input type="radio" name="sdImportConflict" value={v} checked={importConflict === v} onChange={() => setImportConflict(v)} />
                  {v === 'skip' ? 'Skip' : 'Overwrite'}
                </label>
              ))}
            </div>
          </div>
          <Button variant="primary" disabled={!importFile || importMut.isPending}
            onClick={() => { setImportMsg(null); importMut.mutate() }}>
            {importMut.isPending ? <><Spinner size={12} /> Importing…</> : '📂 Import'}
          </Button>
          {importMsg && (
            <span className={`text-xs px-3 py-1.5 rounded ${importMsg.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>
              {importMsg.text}
            </span>
          )}
        </div>
      </div>

      <div className="border-t border-slate-200 pt-4">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Manual Entry</p>
        <div className="flex flex-wrap gap-3 items-end">
          <div className="flex gap-1">
            {(['save', 'delete'] as const).map(a => (
              <button key={a} onClick={() => { setAction(a); setMsg(null) }}
                className={`px-3 py-1.5 rounded text-xs font-medium ${action === a ? (a === 'delete' ? 'bg-red-600 text-white' : 'bg-blue-600 text-white') : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                {a === 'save' ? 'Save / Upsert' : 'Delete Record'}
              </button>
            ))}
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Date</label>
            <Input type="date" className="w-36" value={entryDate} onChange={e => setEntryDate(e.target.value)} />
          </div>
          {action === 'save' && (
            <div>
              <label className="text-xs font-medium text-slate-500 block mb-1">Close Price</label>
              <Input type="number" step="any" className="w-32" value={entryValue} onChange={e => setEntryValue(e.target.value)} placeholder="0.0000" />
            </div>
          )}
          <Button onClick={handleSubmit} disabled={isPending} variant={action === 'delete' ? 'destructive' : 'primary'}>
            {action === 'delete' ? <><Trash2 size={14} /> Delete</> : <><Plus size={14} /> Save</>}
          </Button>
          {msg && <span className={`text-xs px-3 py-1.5 rounded ${msg.startsWith('Error') ? 'bg-red-50 text-red-600' : 'bg-green-50 text-green-700'}`}>{msg}</span>}
        </div>
      </div>
    </div>
  )
}

// ── Investment Transactions Tab ────────────────────────────────────────────────
const HOLDINGS_BY_ACCOUNT_COLS = [
  { field: 'account', headerName: 'Account', flex: 2 },
  { field: 'qty_held', headerName: 'Qty Held', flex: 1, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
  { field: 'cost_basis', headerName: 'Cost Basis', flex: 1, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
  {
    colId: 'cost_per_share', headerName: 'Cost/Share', flex: 1,
    valueGetter: (p: { data?: Record<string, unknown> }) => {
      const qty = Number(p.data?.qty_held ?? 0)
      const cost = Number(p.data?.cost_basis ?? 0)
      return qty ? cost / qty : null
    },
    valueFormatter: (p: { value: unknown }) => fmt(p.value, 4),
  },
  { field: 'current_value', headerName: 'Cur. Value', flex: 1, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
  {
    field: 'unrealised_pnl', headerName: 'Unrealised P&L', flex: 1,
    valueFormatter: (p: { value: unknown }) => fmt(p.value, 2),
    cellStyle: (p: { value: unknown }) => ({ color: Number(p.value) >= 0 ? '#16a34a' : '#dc2626' }),
  },
  {
    colId: 'pnl_pct', headerName: 'P&L %', flex: 1,
    valueGetter: (p: { data?: Record<string, unknown> }) => {
      const cost = Number(p.data?.cost_basis ?? 0)
      const pnl = Number(p.data?.unrealised_pnl ?? 0)
      return cost ? pnl / cost * 100 : null
    },
    valueFormatter: (p: { value: unknown }) => p.value != null ? `${(Number(p.value) >= 0 ? '+' : '')}${Number(p.value).toFixed(2)}%` : '—',
    cellStyle: (p: { value: unknown }) => ({ color: Number(p.value) >= 0 ? '#16a34a' : '#dc2626' }),
  },
]

const ALL_TRANSACTIONS_COLS = [
  { field: 'account', headerName: 'Account', width: 180 },
  { field: 'date', headerName: 'Date', width: 120 },
  { field: 'action', headerName: 'Action', width: 100 },
  { field: 'quantity', headerName: 'Quantity', width: 110, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
  { field: 'qty_held', headerName: 'Qty Held', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
  { field: 'price_per_share', headerName: 'Price/Share', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value) },
  { field: 'commission', headerName: 'Commission', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
  { field: 'tax_amount', headerName: 'W. Tax', width: 100, valueFormatter: (p: { value: unknown }) => p.value != null ? fmt(p.value, 2) : '—', cellStyle: (p: { value: unknown }) => p.value != null ? { color: '#dc2626' } : null },
  { field: 'total_sec_cur', headerName: 'Total (Sec. Cur.)', width: 140, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
  { field: 'total_acc_cur', headerName: 'Total (Acc. Cur.)', width: 140, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
  { field: 'currency', headerName: 'Currency', width: 90, cellRenderer: CurrencyCell },
  { field: 'description', headerName: 'Description', flex: 1 },
]

// ── Analysis Tab ──────────────────────────────────────────────────────────────
// Signal-derived metrics (Sharpe, quality, volatility, agent/analyst signals) for
// this one security, pulled from the same portfolio-signals feed that backs
// Reports → Securities Analysis. Nothing here is holdings-specific — a security
// with no position at all can still show analysis, unlike Investment Transactions.
function signalStyle(sig: unknown): string {
  if (!sig) return ''
  const v = String(sig).toUpperCase()
  if (v.includes('CONVICTION SELL') || v.includes('UNDERPERFORM')) return 'text-red-900'
  if (v.includes('SELL') || v.includes('CAUTION'))                 return 'text-red-600'
  // Checked before the generic BUY/CONVICTION matches below, since this label
  // literally ends in "(Math: Buy)" — it must never read as a buy signal.
  if (v.includes('TREND BREAKDOWN'))                                return 'text-amber-700'
  if (v.includes('HIGH CONVICTION BUY'))                           return 'text-green-900'
  if (v.includes('STRONG') || v.includes('CONVICTION BUY'))        return 'text-green-700'
  if (v.includes('BUY') || v.includes('UPGRADE'))                  return 'text-green-600'
  if (v.includes('CONTRARIAN'))                                    return 'text-orange-600'
  return 'text-slate-500'
}
function pctColor(v: unknown): string | undefined {
  return v == null ? undefined : (Number(v) >= 0 ? 'text-green-600' : 'text-red-600')
}
function pctVal(v: unknown): string {
  return v == null ? '—' : `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(2)}%`
}

// Sized generously — cols (below) already keeps each section to one row, so
// there's no need to shrink the cards themselves to fit one screen.
function MiniStat({ label, value, color }: { label: React.ReactNode; value: string; color?: string }) {
  return (
    <div className="bg-white rounded-lg border border-slate-200 px-3 py-3 text-center">
      <p className="text-xs font-medium text-slate-500 uppercase tracking-wide leading-tight">{label}</p>
      <p className={`text-xl font-bold mt-1 ${color ?? 'text-slate-900'}`}>{value}</p>
    </div>
  )
}

// cols sizes each section to fit on one row (rather than the fixed 2/4-column
// wrap StatCard grids use) so 5 sections stack into one screen's height.
function AnalysisSection({ title, cols, children }: { title: string; cols: number; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-sm font-semibold text-slate-700 mb-2">{title}</p>
      <div className="grid gap-3 grid-cols-2 sm:[grid-template-columns:var(--cols)]" style={{ ['--cols' as string]: `repeat(${cols}, minmax(0, 1fr))` }}>{children}</div>
    </div>
  )
}

// Piotroski F-Score criterion keys -> a short human label, in the same order
// database/queries.py::get_fundamental_scores evaluates them.
const F_SCORE_LABELS: Record<string, string> = {
  roa_positive: 'ROA > 0',
  cfo_positive: 'Operating CF > 0',
  roa_improving: 'ROA improving YoY',
  accruals_quality: 'Operating CF > Net Income',
  leverage_decreasing: 'Long-term debt ratio down YoY',
  liquidity_improving: 'Current ratio up YoY',
  no_dilution: 'No new shares issued',
  margin_improving: 'Gross margin up YoY',
  turnover_improving: 'Asset turnover up YoY',
}

function AnalysisTab({ secId }: { secId: number }) {
  const { data: signalsData = [], isLoading } = useQuery({ queryKey: ['portfolio-signals'], queryFn: getPortfolioSignals, staleTime: 300_000 })
  const { data: fundamentalsData = [] } = useQuery({ queryKey: ['fundamental-scores'], queryFn: getFundamentalScores, staleTime: 300_000 })
  const [settings] = useSettings()
  const signal = (signalsData as Record<string, unknown>[]).find(s => Number(s.securities_id) === secId)
  const fundamental = (fundamentalsData as Record<string, unknown>[]).find(f => Number(f.securities_id) === secId)
  // the security's own stop (scaled to its volatility by default), worked out with the signals
  const trailingStopPrice = signal?.trailing_stop_price != null ? Number(signal.trailing_stop_price) : null
  const trailingStopTriggered = signal?.trailing_stop_triggered == null ? null : Boolean(signal.trailing_stop_triggered)
  const trailingStopPct = signal?.trailing_stop_pct != null ? Number(signal.trailing_stop_pct) : settings.trailingStopPct
  const trailingStopSince = signal?.trailing_stop_since ? String(signal.trailing_stop_since) : null

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (!signal) return <p className="text-sm text-slate-400 py-8 text-center">No analysis data available for this security yet.</p>

  return (
    <div className="p-3 sm:p-4 space-y-4">
      <AnalysisSection title="Signals" cols={4}>
        <MiniStat label="Final Signal" value={String(signal.final_signal ?? '—')} color={signalStyle(signal.final_signal)} />
        <MiniStat label="Math Signal" value={String(signal.recommendation_signal ?? '—')} color={signalStyle(signal.recommendation_signal)} />
        <MiniStat label="Analyst View" value={signal.wall_street_view ? String(signal.wall_street_view).replace('_', ' ') : '—'} />
        <MiniStat label="Quality Score" value={signal.quality_score != null ? Number(signal.quality_score).toFixed(2) : '—'} />
      </AnalysisSection>

      <AnalysisSection title="Risk & Volatility" cols={5}>
        <MiniStat label="Sharpe Ratio" value={signal.sharpe_ratio != null ? Number(signal.sharpe_ratio).toFixed(2) : '—'}
          color={signal.sharpe_ratio != null ? (Number(signal.sharpe_ratio) >= 1 ? 'text-green-600' : Number(signal.sharpe_ratio) < 0 ? 'text-red-600' : undefined) : undefined} />
        <MiniStat label="Vol (1M, ann.)" value={signal.vol_1m_ann != null ? `${Number(signal.vol_1m_ann).toFixed(2)}%` : '—'} />
        <MiniStat label="Vol (3M, ann.)" value={signal.vol_3m_ann != null ? `${Number(signal.vol_3m_ann).toFixed(2)}%` : '—'} />
        <MiniStat label="Vol (1Y, ann.)" value={signal.vol_1y_ann != null ? `${Number(signal.vol_1y_ann).toFixed(2)}%` : '—'} />
        <MiniStat label="Vol (YTD, ann.)" value={signal.vol_ytd_ann != null ? `${Number(signal.vol_ytd_ann).toFixed(2)}%` : '—'} />
      </AnalysisSection>

      <AnalysisSection title="Price Performance" cols={8}>
        <MiniStat label="1D" value={pctVal(signal.daily_chg_pct)} color={pctColor(signal.daily_chg_pct)} />
        <MiniStat label="1W" value={pctVal(signal.weekly_chg_pct)} color={pctColor(signal.weekly_chg_pct)} />
        <MiniStat label="1M" value={pctVal(signal.monthly_chg_pct)} color={pctColor(signal.monthly_chg_pct)} />
        <MiniStat label="1Q" value={pctVal(signal.quarterly_chg_pct)} color={pctColor(signal.quarterly_chg_pct)} />
        <MiniStat label="6M" value={pctVal(signal.semiannual_chg_pct)} color={pctColor(signal.semiannual_chg_pct)} />
        <MiniStat label="1Y" value={pctVal(signal.annual_chg_pct)} color={pctColor(signal.annual_chg_pct)} />
        <MiniStat label="3Y" value={pctVal(signal.triannual_chg_pct)} color={pctColor(signal.triannual_chg_pct)} />
        <MiniStat label="YTD" value={pctVal(signal.ytd_chg_pct)} color={pctColor(signal.ytd_chg_pct)} />
      </AnalysisSection>

      <AnalysisSection title="3-Year Range" cols={4}>
        <MiniStat label="3Y High" value={signal.high_3y != null ? fmt(signal.high_3y, 4) : '—'} />
        <MiniStat label="% from High" value={pctVal(signal.pct_from_high_3y)} color={pctColor(signal.pct_from_high_3y)} />
        <MiniStat label="3Y Low" value={signal.low_3y != null ? fmt(signal.low_3y, 4) : '—'} />
        <MiniStat label="% from Low" value={pctVal(signal.pct_from_low_3y)} color={pctColor(signal.pct_from_low_3y)} />
      </AnalysisSection>

      <AnalysisSection title="Trend" cols={6}>
        <MiniStat
          label={<Tooltip text="50-day vs 200-day moving average regime: Golden (bullish, 50 above 200) or Death (bearish, 50 below 200).">MA Trend</Tooltip>}
          value={String(signal.ma_trend ?? '—')} color={signal.ma_trend === 'Golden' ? 'text-green-600' : signal.ma_trend === 'Death' ? 'text-red-600' : undefined} />
        <MiniStat
          label={<Tooltip text="Set only on the trading day the 50/200-day MAs actually crossed.">Cross Event</Tooltip>}
          value={String(signal.ma_cross_event ?? '—')} color={signal.ma_cross_event === 'Golden Cross' ? 'text-green-600' : signal.ma_cross_event === 'Death Cross' ? 'text-red-600' : undefined} />
        <MiniStat label="MA50" value={signal.ma50 != null ? fmt(signal.ma50, 4) : '—'} />
        <MiniStat label="MA200" value={signal.ma200 != null ? fmt(signal.ma200, 4) : '—'} />
        <MiniStat
          label={<Tooltip text="Whether the current price is above (hold/add) or below (avoid/exit) its 200-day MA — the classic long-term trend filter.">Above MA200</Tooltip>}
          value={signal.above_ma200 == null ? '—' : signal.above_ma200 ? 'Above' : 'Below'}
          color={signal.above_ma200 == null ? undefined : signal.above_ma200 ? 'text-green-600' : 'text-red-600'} />
        <MiniStat
          label={<Tooltip text={`Triggered when price has fallen ${fmtNum(trailingStopPct, 1)}% or more from its own trailing 1-year high — this security's own stop, scaled to its volatility unless set to a fixed % under Tools → System → App Settings → Trailing Stop.`}>Trailing Stop</Tooltip>}
          value={trailingStopTriggered == null ? '—' : trailingStopTriggered ? `🔻 Triggered @ ${fmt(trailingStopPrice, 4)}${trailingStopSince ? ` since ${fmtDate(trailingStopSince)}` : ''}` : `OK (stop @ ${fmt(trailingStopPrice, 4)}, −${fmtNum(trailingStopPct, 1)}%)`}
          color={trailingStopTriggered == null ? undefined : trailingStopTriggered ? 'text-red-600' : undefined} />
      </AnalysisSection>

      <AnalysisSection title="Valuation" cols={5}>
        <MiniStat label="Analyst Target" value={signal.target_price != null ? fmt(signal.target_price, 2) : '—'} />
        <MiniStat label="Upside %" value={pctVal(signal.upside_pct)} color={pctColor(signal.upside_pct)} />
        <MiniStat
          label={<Tooltip text="Oikos's own estimate: this security's own historical median P/E (from its price history and up to ~4 years of annual EPS — Yahoo's free-tier limit) times its current normalized EPS. Approximates the 'reversion to historical multiple' idea behind services like GuruFocus's GF Value — not a fetch of their actual number, which uses a longer history and an undisclosed formula. Blank for bonds/ETFs/crypto or loss-making companies.">Fair Value (Est.)</Tooltip>}
          value={signal.fair_value != null ? fmt(signal.fair_value, 2) : '—'} />
        <MiniStat
          label={<Tooltip text="How far the current price sits above (+) or below (−) the Fair Value estimate.">vs Fair Value %</Tooltip>}
          value={pctVal(signal.fair_value_upside_pct)} color={pctColor(signal.fair_value_upside_pct)} />
        <MiniStat label="Fwd Dividend Yield" value={signal.fwd_yield_pct != null && Number(signal.fwd_yield_pct) > 0 ? `${Number(signal.fwd_yield_pct).toFixed(2)}%` : '—'} />
      </AnalysisSection>

      {fundamental && (
        <AnalysisSection title="Fundamentals" cols={3}>
          <MiniStat
            label={<Tooltip text="Piotroski F-Score: 9 fundamental tests of profitability, leverage/liquidity, and operating efficiency, comparing the two most recent fiscal years on file. Higher is fundamentally stronger. A test whose inputs are missing is left out of both the score and the max shown below.">F-Score</Tooltip>}
            value={fundamental.f_score != null ? `${fundamental.f_score}/${fundamental.f_score_max ?? 9}` : '—'}
            color={fundamental.f_score != null ? (Number(fundamental.f_score) >= 7 ? 'text-green-600' : Number(fundamental.f_score) <= 2 ? 'text-red-600' : undefined) : undefined} />
          <MiniStat
            label={<Tooltip text="Altman Z-Score: bankruptcy-risk gauge from balance-sheet/income-statement ratios plus current market cap. Designed for public manufacturing companies — treat with more caution for financials, utilities, and other asset-light or heavily-regulated sectors.">Z-Score</Tooltip>}
            value={fundamental.z_score != null ? Number(fundamental.z_score).toFixed(2) : '—'}
            color={fundamental.z_zone === 'Safe' ? 'text-green-600' : fundamental.z_zone === 'Distress' ? 'text-red-600' : fundamental.z_zone === 'Grey' ? 'text-amber-600' : undefined} />
          <MiniStat
            label={<Tooltip text="Safe Zone (>2.99): low bankruptcy risk. Grey Zone (1.81-2.99): some risk. Distress Zone (<1.81): high risk.">Z-Zone</Tooltip>}
            value={String(fundamental.z_zone ?? '—')}
            color={fundamental.z_zone === 'Safe' ? 'text-green-600' : fundamental.z_zone === 'Distress' ? 'text-red-600' : fundamental.z_zone === 'Grey' ? 'text-amber-600' : undefined} />
          {!!fundamental.f_score_criteria && (
            <div className="col-span-3 flex flex-wrap gap-1.5 mt-1">
              {Object.entries(fundamental.f_score_criteria as Record<string, boolean | null>).map(([key, val]) => (
                <span key={key}
                  className={`text-xs px-2 py-0.5 rounded-full border ${
                    val === true ? 'bg-green-50 text-green-700 border-green-200'
                    : val === false ? 'bg-red-50 text-red-600 border-red-200'
                    : 'bg-slate-50 text-slate-400 border-slate-200'}`}>
                  {val === true ? '✓' : val === false ? '✗' : '–'} {F_SCORE_LABELS[key] ?? key}
                </span>
              ))}
            </div>
          )}
          <p className="col-span-3 text-xs text-slate-400">
            As of fiscal year end {String(fundamental.fiscal_year_end ?? '—')} ({String(fundamental.data_years ?? 0)} year{fundamental.data_years === 1 ? '' : 's'} of statements on file).
          </p>
        </AnalysisSection>
      )}
    </div>
  )
}

const invActionColor = (a: string) => a === 'Buy' ? 'text-blue-700' : a === 'Sell' ? 'text-red-600' : ['Dividend', 'Reinvest', 'IntInc', 'MiscInc'].includes(a) ? 'text-green-700' : 'text-slate-600'

function InvestmentTransactionsTab({ secId }: { secId: number }) {
  const phone = usePhone()
  const holdingsGridCols = useGridColumnState('security-detail-holdings-by-account', HOLDINGS_BY_ACCOUNT_COLS)
  const holdingsGridScroll = useGridScrollState(`security-detail-holdings-by-account-${secId}`)   // per security: an offset from another one means nothing here
  const { gridApi: holdingsGridApi, onGridReady: onHoldingsGridReady } = useGridApi()
  const txGridCols = useGridColumnState('security-detail-all-transactions', ALL_TRANSACTIONS_COLS)
  const txGridScroll = useGridScrollState(`security-detail-all-transactions-${secId}`)   // per security: an offset from another one means nothing here
  const txGridFilter = useGridFilterState('security-detail-all-transactions')
  const { gridApi: txGridApi, onGridReady: onTxGridReady } = useGridApi(api => {
    if (txGridFilter.filterModel) api.setFilterModel(txGridFilter.filterModel)
  })
  const qc = useQueryClient()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data: txData = [], isLoading: txLoading } = useQuery({
    queryKey: ['sec-transactions', secId],
    queryFn: () => getSecurityTransactions(secId),
    refetchInterval: liveRefetchMs,
  })
  const { data: holdingsData, isLoading: holdingsLoading } = useQuery({
    queryKey: ['sec-holdings', secId],
    queryFn: () => getSecurityHoldings(secId),
    refetchInterval: liveRefetchMs,
  })
  const { data: accountsData = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const { data: securitiesData = [] } = useQuery({ queryKey: ['securities'], queryFn: () => getSecurities() })
  // All-time realized gain/loss, same FIFO-based figure as Reports → Inv. Performance → P&L,
  // just summed across every account this security has ever been held in.
  const { data: pnlData = [] } = useQuery({ queryKey: ['pnl-all-time'], queryFn: () => getPnl(), staleTime: 300_000 })
  const secPnlRows = (pnlData as Record<string, unknown>[]).filter(r => Number(r.securities_id) === secId)
  const hasRealized = secPnlRows.length > 0
  const realizedPnl = secPnlRows.reduce((s, r) => s + Number(r.realized_pnl_eur ?? 0), 0)
  const grossInvested = secPnlRows.reduce((s, r) => s + Number(r.gross_invested_all_time_eur ?? 0), 0)
  const realizedPct = grossInvested > 0 ? (realizedPnl / grossInvested) * 100 : null

  const [modalOpen, setModalOpen] = useState(false)
  const [editId, setEditId] = useState<number | null>(null)
  const [form, setForm] = useState<InvFormData>(emptyInvForm())
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [transferOpen, setTransferOpen] = useState(false)
  const [txSearch, setTxSearch] = useState('')
  const txShown = useShownCount()

  const accounts = accountsData as Record<string, unknown>[]
  const investmentAccounts = accounts
    .filter(a => ['Brokerage', 'Pension', 'Other Investment', 'Margin'].includes(String(a.type ?? '')))
    .filter(a => Boolean(a.is_active))
  // The transaction being edited may belong to an inactive account that's filtered
  // out above — without this, the modal's account <select> would have no matching
  // <option>, silently showing no account selected even though form.accounts_id is set.
  const modalAccounts = useMemo(() => {
    if (!form.accounts_id || investmentAccounts.some(a => String(a.id) === form.accounts_id)) return investmentAccounts
    const current = accounts.find(a => String(a.id) === form.accounts_id)
    return current ? [...investmentAccounts, current] : investmentAccounts
  }, [investmentAccounts, accounts, form.accounts_id])
  const securities = securitiesData as Record<string, unknown>[]

  // Same modal used by the Investments register page — new transactions here start
  // pre-filled with this security, matching what "New Transaction" does there.
  const openNew = () => {
    setEditId(null)
    setForm({ ...emptyInvForm(), securities_id: String(secId) })
    setSaveError(null); setModalOpen(true)
  }

  const openEdit = (row: Record<string, unknown>) => {
    setForm({
      accounts_id: row.accounts_id != null ? String(row.accounts_id) : '',
      securities_id: row.securities_id != null ? String(row.securities_id) : String(secId),
      date: String(row.date ?? '').slice(0, 10),
      action: String(row.action ?? 'Buy'),
      quantity: row.quantity != null ? String(row.quantity) : '',
      price_per_share: row.price_per_share != null ? String(row.price_per_share) : '',
      commission: row.commission != null ? String(row.commission) : '',
      fx_rate: row.fx_rate != null ? String(row.fx_rate) : '1',
      tax_amount: row.tax_amount != null ? String(row.tax_amount) : '',
      total_amount_acccur: row.total_acc_cur != null ? String(row.total_acc_cur) : '',
      total_amount_seccur: row.total_sec_cur != null ? String(row.total_sec_cur) : '',
      instrument_type: String(row.instrument_type ?? ''),
      description: String(row.description ?? ''),
      cash_account_id: row.cash_account_id != null ? String(row.cash_account_id) : '',
    })
    setEditId(Number(row.id))
    setSaveError(null); setModalOpen(true)
  }

  const handleSave = async () => {
    setSaving(true); setSaveError(null)
    const payload = {
      accounts_id: Number(form.accounts_id),
      securities_id: form.securities_id ? Number(form.securities_id) : null,
      date: form.date,
      action: form.action,
      quantity: form.quantity ? parseFloat(form.quantity) : null,
      price_per_share: form.price_per_share ? parseFloat(form.price_per_share) : null,
      commission: form.commission ? parseFloat(form.commission) : null,
      fx_rate: form.fx_rate ? parseFloat(form.fx_rate) : 1,
      total_amount_acccur: form.total_amount_acccur ? parseFloat(form.total_amount_acccur) : null,
      total_amount_seccur: form.total_amount_seccur ? parseFloat(form.total_amount_seccur) : null,
      tax_amount: form.tax_amount ? parseFloat(form.tax_amount) : null,
      instrument_type: form.instrument_type || null,
      description: form.description || null,
      cash_account_id: form.cash_account_id ? Number(form.cash_account_id) : null,
    }
    try {
      if (editId) { await updateInvestment(editId, payload) } else { await createInvestment(payload) }
      qc.invalidateQueries({ queryKey: ['sec-transactions', secId] })
      qc.invalidateQueries({ queryKey: ['sec-holdings', secId] })
      setModalOpen(false); setEditId(null); setForm(emptyInvForm())
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : 'Save failed')
    } finally { setSaving(false) }
  }

  const handleDelete = async () => {
    if (!editId || !confirm('Delete this investment transaction?')) return
    setSaving(true); setSaveError(null)
    try {
      await deleteInvestment(editId)
      qc.invalidateQueries({ queryKey: ['sec-transactions', secId] })
      qc.invalidateQueries({ queryKey: ['sec-holdings', secId] })
      setModalOpen(false); setEditId(null); setForm(emptyInvForm())
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : 'Delete failed')
    } finally { setSaving(false) }
  }

  const transactions = txData as Record<string, unknown>[]
  const holdings = (holdingsData as { holdings: Record<string, unknown>[]; latest_price: number | null; price_date: string | null }) ?? { holdings: [], latest_price: null, price_date: null }
  const totalQty = holdings.holdings.reduce((s, r) => s + Number(r.qty_held ?? 0), 0)
  const totalValue = holdings.holdings.reduce((s, r) => s + Number(r.current_value ?? 0), 0)
  const totalCost = holdings.holdings.reduce((s, r) => s + Number(r.cost_basis ?? 0), 0)
  const totalPnl = totalValue - totalCost
  const totalPnlPct = totalCost ? (totalPnl / totalCost) * 100 : null

  if (txLoading || holdingsLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="p-3 sm:p-4 space-y-6">
      {/* Stats */}
      <div className={`grid gap-3 ${hasRealized ? 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5' : 'grid-cols-2 md:grid-cols-4'}`}>
        <StatCard compact label="Transactions" value={String(transactions.length)} />
        <StatCard compact label="Total Qty Held" value={fmt(totalQty, 8)} />
        <StatCard
          compact
          label={holdings.latest_price != null ? `Price (${holdings.price_date})` : 'Price'}
          value={holdings.latest_price != null ? fmt(holdings.latest_price, 4) : '—'}
        />
        <StatCard
          compact
          label="Current Value"
          value={totalValue ? fmt(totalValue, 2) : '—'}
          subs={totalPnl !== 0 ? [{
            text: `${totalPnl >= 0 ? '+' : ''}${fmt(totalPnl, 2)} P&L${totalPnlPct != null ? ` (${totalPnlPct >= 0 ? '+' : ''}${totalPnlPct.toFixed(2)}%)` : ''}`,
            color: totalPnl >= 0 ? 'text-green-600' : 'text-red-600',
          }] : undefined}
        />
        {hasRealized && (
          <StatCard
            compact
            label="Realized Gain/Loss"
            value={fmtEur(realizedPnl)}
            color={realizedPnl >= 0 ? 'text-green-600' : 'text-red-600'}
            sub={realizedPct != null ? `${realizedPct >= 0 ? '+' : ''}${realizedPct.toFixed(2)}% of invested` : undefined}
          />
        )}
      </div>

      {/* Holdings by Account */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <p className="text-sm font-semibold text-slate-700">Holdings by Account</p>
          <div className="hidden sm:flex items-center gap-2">
            <ColumnsMenu columns={holdingsGridCols.columns} onToggle={holdingsGridCols.toggleColumn} />
            <CopyToExcelButton gridApi={holdingsGridApi} />
          </div>
        </div>
        {phone ? (
          <div className="space-y-1.5">
            {holdings.holdings.map((h, i) => {
              const pnl = Number(h.unrealised_pnl ?? 0), cost = Number(h.cost_basis ?? 0), qty = Number(h.qty_held ?? 0)
              const pct = cost ? pnl / cost * 100 : null
              return (
                <MobileCard key={i} title={String(h.account ?? '')}
                  subtitle={`${fmt(qty, 8)} held · cost ${fmt(cost, 2)}${qty ? ` (${fmt(cost / qty, 4)} each)` : ''}`}
                  amount={fmt(h.current_value, 2)}
                  amountSub={<span className={pnl < 0 ? 'text-red-600' : 'text-green-700'}>{pnl >= 0 ? '+' : ''}{fmt(pnl, 2)}{pct != null ? ` · ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%` : ''}</span>}
                  accent={pnl < 0 ? 'red' : 'green'} />
              )
            })}
            {holdings.holdings.length === 0 && <p className="text-sm text-slate-400 text-center py-6">Not held in any account.</p>}
          </div>
        ) : (
        <div className="ag-theme-alpine" style={{ height: `${Math.min(holdings.holdings.length * 42 + 48, 300)}px`, width: '100%' }}>
          <AppGrid
            theme="legacy"
            onGridReady={onHoldingsGridReady}
            rowData={holdings.holdings}
            initialState={holdingsGridScroll.initialState}
            onStateUpdated={holdingsGridScroll.onStateUpdated}
            onColumnMoved={holdingsGridCols.onColumnMoved}
            onColumnResized={holdingsGridCols.onColumnResized}
            columnDefs={holdingsGridCols.colDefs}
            defaultColDef={{ resizable: true, sortable: true }}
          />
        </div>
        )}
      </div>

      {/* All Transactions */}
      <div>
        <p className="text-sm font-semibold text-slate-700 mb-2">All Transactions</p>
        <div className="-mx-4 flex items-center justify-between gap-2 px-4 py-2 border-y border-slate-100 bg-slate-50 flex-wrap">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="relative">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input className="pl-8 w-44 sm:w-56" placeholder="Search…" value={txSearch} onChange={e => setTxSearch(e.target.value)} />
            </div>
            <span className="text-xs text-slate-400 whitespace-nowrap">{countText(txShown.shown, transactions.length, 'transactions')}</span>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={openNew}><Plus size={14} /> New Transaction</Button>
            <Button size="sm" variant="secondary" onClick={() => setTransferOpen(true)}>
              <ArrowLeftRight size={14} /> Transfer
            </Button>
            <div className="hidden sm:flex items-center gap-2">
            {txGridFilter.hasFilters && (
              <button onClick={() => txGridFilter.clearFilters(txGridApi)}
                className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
                ✕ Clear Filters
              </button>
            )}
            <ColumnsMenu columns={txGridCols.columns} onToggle={txGridCols.toggleColumn} />
            <CopyToExcelButton gridApi={txGridApi} />
            </div>
          </div>
        </div>
        {phone ? (
          <div className="space-y-1.5 mt-2">
            {(() => {
              const q = txSearch.trim().toLowerCase()
              const shown = q ? transactions.filter(r => Object.values(r).some(v => v != null && String(v).toLowerCase().includes(q))) : transactions
              if (!shown.length) return <p className="text-sm text-slate-400 text-center py-6">No transactions.</p>
              return shown.map(r => {
                const action = String(r.action ?? '')
                const trade = r.quantity != null && Number(r.quantity) !== 0
                return (
                  <MobileCard key={String(r.id)}
                    title={<><span className={`font-semibold ${invActionColor(action)}`}>{action}</span> <span className="text-slate-500 font-normal">{fmtDate(String(r.date ?? '').slice(0, 10))}</span></>}
                    subtitle={trade ? `${fmt(r.quantity, 8)} × ${r.price_per_share != null ? fmt(r.price_per_share, 4) : '—'}` : (r.description && !String(r.description).startsWith('IB|') ? String(r.description) : undefined)}
                    meta={<><span>{String(r.account ?? '')}</span>{r.qty_held != null && <span>held after: {fmt(r.qty_held, 8)}</span>}</>}
                    amount={fmt(r.total_acc_cur, 2)}
                    amountSub={r.commission ? `fee ${fmt(r.commission, 2)}` : undefined}
                    accent={action === 'Sell' ? 'red' : ['Dividend', 'Reinvest', 'IntInc', 'MiscInc'].includes(action) ? 'green' : 'slate'}
                    onClick={() => openEdit(r)} />
                )
              })
            })()}
          </div>
        ) : (
        <div className="ag-theme-alpine mt-2" style={{ height: '400px', width: '100%' }}>
          <AppGrid
            theme="legacy"
            onGridReady={onTxGridReady}
            rowData={transactions}
            quickFilterText={txSearch}
            onModelUpdated={txShown.onModelUpdated}
            initialState={txGridScroll.initialState}
            onStateUpdated={txGridScroll.onStateUpdated}
            onFilterChanged={txGridFilter.onFilterChanged}
            onColumnMoved={txGridCols.onColumnMoved}
            onColumnResized={txGridCols.onColumnResized}
            columnDefs={txGridCols.colDefs}
            defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
            rowStyle={{ cursor: 'pointer' }}
            onRowDoubleClicked={e => { if (e.data) openEdit(e.data as Record<string, unknown>) }}
          />
        </div>
        )}
      </div>

      {modalOpen && (
        <InvTransactionModal
          form={form}
          onChange={setForm}
          accounts={modalAccounts}
          allAccounts={accounts}
          securities={securities}
          onSave={handleSave}
          onDelete={editId ? handleDelete : undefined}
          onDuplicate={editId ? () => { setForm(duplicateInvForm(form)); setEditId(null); setSaveError(null) } : undefined}
          onClose={() => { setModalOpen(false); setEditId(null); setSaveError(null) }}
          saving={saving}
          error={saveError}
          editId={editId}
        />
      )}

      {transferOpen && (
        <InvTransferModal
          accounts={accounts}
          onClose={() => setTransferOpen(false)}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ['sec-transactions', secId] })
            qc.invalidateQueries({ queryKey: ['sec-holdings', secId] })
            qc.invalidateQueries({ queryKey: ['holdings'], exact: false })
            qc.invalidateQueries({ queryKey: ['investments'], exact: false })
          }}
        />
      )}
    </div>
  )
}

// ── Price Anomalies Tab ───────────────────────────────────────────────────────
const anomalyPctFmt = (v: unknown) => v != null ? fmtPctLocal((Number(v) - 1) * 100, 1) : '—'
const PRICE_ANOMALIES_COLS = [
  { colId: 'select', checkboxSelection: true, width: 50, pinned: 'left' as const },
  { field: 'date', headerName: 'Date', width: 120 },
  { field: 'close', headerName: 'Price', width: 110, valueFormatter: (p: { value: unknown }) => fmt(p.value) },
  { field: 'prev_close', headerName: 'Prev Close', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value) },
  { field: 'next_close', headerName: 'Next Close', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value) },
  { field: 'ratio_prev', headerName: '% vs Prev', width: 110, valueFormatter: (p: { value: unknown }) => anomalyPctFmt(p.value) },
  { field: 'ratio_next', headerName: '% vs Next', width: 110, valueFormatter: (p: { value: unknown }) => anomalyPctFmt(p.value) },
  { field: 'explained_by_split', headerName: 'Split', width: 90, cellDataType: false, headerTooltip: 'A recorded split or reverse split explains this move', valueFormatter: (p: { value: unknown }) => p.value ? 'Explained' : '' },
]

function PriceAnomaliesTab({ secId }: { secId: number }) {
  const gridCols = useGridColumnState('security-detail-anomalies', PRICE_ANOMALIES_COLS)
  const gridScroll = useGridScrollState(`security-detail-anomalies-${secId}`)   // per security: an offset from another one means nothing here
  const { gridApi, onGridReady } = useGridApi()
  const qc = useQueryClient()
  const [threshold, setThreshold] = useState(100)
  const [selected, setSelected] = useState<string[]>([])
  const [showExplained, setShowExplained] = useState(false)

  const { data = [], isLoading } = useQuery({
    queryKey: ['sec-anomalies', secId, threshold],
    queryFn: () => getSecurityPriceAnomalies(secId, threshold),
  })
  // A move that a recorded split or reverse split explains is not a bad price: hidden unless asked for (and never part of "Delete all listed").
  const all = data as Record<string, unknown>[]
  const explained = useMemo(() => all.filter(r => r.explained_by_split).length, [all])
  const anomalies = useMemo(() => showExplained ? all : all.filter(r => !r.explained_by_split), [all, showExplained])     // memoised: a new array each render reloads the grid

  const deleteMut = useMutation({
    mutationFn: (date: string) => deleteSecurityPrice(secId, date),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sec-anomalies', secId] })
      qc.invalidateQueries({ queryKey: ['price-history', secId] })
      setSelected([])
    },
  })

  const deleteSelected = async () => {
    for (const d of selected) await deleteMut.mutateAsync(d)
  }
  const deleteAll = async () => {
    for (const r of anomalies) await deleteMut.mutateAsync(r.date as string)
  }

  return (
    <div className="p-3 sm:p-4 space-y-4">
      <p className="text-sm text-slate-500">
        Flags prices that changed by more than the chosen threshold vs the previous or next trading day.
      </p>
      <div className="space-y-1">
        <label className="text-xs font-medium text-slate-500">Flag when move exceeds (%): <span className="font-bold text-slate-700">{threshold}</span></label>
        <input type="range" min={5} max={500} step={5} value={threshold} onChange={e => setThreshold(Number(e.target.value))}
          className="w-full max-w-md accent-red-500" />
      </div>

      {isLoading ? <div className="flex justify-center py-8"><Spinner /></div> : (
        <>
          {anomalies.length > 0 && (
            <div className="bg-yellow-50 border border-yellow-200 rounded-lg px-4 py-2 text-sm text-yellow-800 font-medium">
              {anomalies.length} suspicious price record(s).
            </div>
          )}
          {explained > 0 && (
            <label className="flex items-center gap-2 text-xs text-slate-500 cursor-pointer select-none">
              <input type="checkbox" className="rounded" checked={showExplained} onChange={e => setShowExplained(e.target.checked)} />
              Show {explained} move{explained === 1 ? '' : 's'} explained by a recorded split or reverse split {showExplained ? '' : '(hidden)'}
            </label>
          )}
          <div className="ag-theme-alpine" style={{ height: '400px', width: '100%' }}>
            <AppGrid
              theme="legacy"
              onGridReady={onGridReady}
              rowData={anomalies}
              rowSelection="multiple"
              onSelectionChanged={e => setSelected(e.api.getSelectedRows().map((r: Record<string, unknown>) => r.date as string))}
              initialState={gridScroll.initialState}
              onStateUpdated={gridScroll.onStateUpdated}
              onColumnMoved={gridCols.onColumnMoved}
              onColumnResized={gridCols.onColumnResized}
              columnDefs={gridCols.colDefs}
              defaultColDef={{ resizable: true, sortable: true }}
            />
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" variant="secondary" disabled={selected.length === 0 || deleteMut.isPending} onClick={deleteSelected}>
              <Trash2 size={13} /> Delete selected
            </Button>
            <Button size="sm" variant="destructive" disabled={anomalies.length === 0 || deleteMut.isPending} onClick={deleteAll}>
              <Trash2 size={13} /> Delete all {anomalies.length} listed
            </Button>
            <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
            <CopyToExcelButton gridApi={gridApi} />
          </div>
        </>
      )}
    </div>
  )
}

const apiDetail = (e: unknown) =>
  (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? (e instanceof Error ? e.message : 'Failed')

// ── Dividends Tab ─────────────────────────────────────────────────────────────
function DividendsTab({ secId, security }: { secId: number; security: Record<string, unknown> }) {
  const phone = usePhone()
  const qc = useQueryClient()
  const { isDark } = useTheme()
  const { data = [], isLoading } = useQuery({
    queryKey: ['sec-dividends', secId],
    queryFn: () => getSecurityDividends(secId),
  })
  const dividends = data as Record<string, unknown>[]
  // A dividend row is kept in step with its corporate action (and the amounts on its transactions), so refresh those too
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['sec-dividends', secId] })
    qc.invalidateQueries({ queryKey: ['sec-corporate-actions', secId] })
    qc.invalidateQueries({ queryKey: ['sec-transactions', secId] })
    qc.invalidateQueries({ queryKey: ['sec-holdings', secId] })      // a Paid As switch re-books cash ⇄ units
  }

  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [msg, setMsg] = useState<string | null>(null)
  const [newExDate, setNewExDate] = useState(todayLocal())
  const [newPayDate, setNewPayDate] = useState('')
  const [newAmount, setNewAmount] = useState('')
  const [newPaidAs, setNewPaidAs] = useState('')
  const [editRow, setEditRow] = useState<Record<string, unknown> | null>(null)
  const [editForm, setEditForm] = useState<{ ex_date: string; pay_date: string; amount: string; paid_as: string }>({ ex_date: '', pay_date: '', amount: '', paid_as: '' })
  const secPaidAs = security.dividend_paid_as === 'Units' ? 'Units' : 'Cash'

  const updateMut = useMutation({
    mutationFn: ({ id, d }: { id: number; d: Record<string, unknown> }) => updateSecurityDividend(secId, id, d),
    onSuccess: () => { invalidate(); setEditRow(null) },
    onError: (e: Error) => setMsg(`Error: ${apiDetail(e)}`),
  })
  const createMut = useMutation({
    mutationFn: (d: Record<string, unknown>) => createSecurityDividend(secId, d),
    onSuccess: () => { invalidate(); setNewAmount(''); setNewPayDate(''); setNewPaidAs(''); setMsg('Added.') },
    onError: (e: Error) => setMsg(`Error: ${apiDetail(e)}`),
  })
  const deleteMut = useMutation({
    mutationFn: (id: number) => deleteSecurityDividend(secId, id),
    onSuccess: invalidate,
    onError: (e: Error) => setMsg(`Error: ${e.message}`),
  })
  const bulkDeleteMut = useMutation({
    mutationFn: (ids: number[]) => deleteSecurityDividendsBulk(secId, ids),
    onSuccess: (res: { deleted: number }) => { invalidate(); setSelectedIds([]); setMsg(`Deleted ${res.deleted} record(s).`) },
    onError: (e: Error) => setMsg(`Error: ${e.message}`),
  })

  const openEdit = (row: Record<string, unknown>) => {
    setMsg(null)
    setEditRow(row)
    setEditForm({
      ex_date: String(row.ex_date ?? ''),
      pay_date: String(row.pay_date ?? ''),
      amount: String(row.amount ?? ''),
      paid_as: row.paid_as === 'Cash' || row.paid_as === 'Units' ? String(row.paid_as) : '',
    })
  }

  const saveEdit = () => {
    if (!editRow || !editForm.ex_date || !editForm.amount) return
    updateMut.mutate({
      id: Number(editRow.id),
      d: { ex_date: editForm.ex_date, pay_date: editForm.pay_date || null, amount: Number(editForm.amount), paid_as: editForm.paid_as || null },
    })
  }

  const DIVIDENDS_COLS = useMemo(() => [
    {
      colId: 'select', headerName: '', width: 42, pinned: 'left' as const,
      checkboxSelection: true, headerCheckboxSelection: true, sortable: false, filter: false, resizable: false,
    },
    { field: 'ex_date', headerName: 'Ex-Date', width: 130, sort: 'desc' as const },
    { field: 'pay_date', headerName: 'Pay Date', width: 130 },
    { field: 'amount', headerName: 'Amount per Share', flex: 1, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
    { field: 'paid_as', headerName: 'Paid As', width: 120,
      headerTooltip: "How this dividend reaches you: Cash, or Units (new units/shares instead of cash). Grey = the security's own setting.",
      cellRenderer: (p: { value: unknown }) => p.value === 'Cash' || p.value === 'Units'
        ? <span>{String(p.value)}</span>
        : <span className="text-slate-400">{secPaidAs}</span> },
    { field: 'ca_id', headerName: 'Corp. Action', width: 120, valueFormatter: (p: { value: unknown }) => p.value != null ? `✓ #${p.value}` : '—' },
    {
      colId: 'actions', headerName: '', width: 85, pinned: 'right' as const, sortable: false, filter: false, resizable: false,
      cellRenderer: (p: { data: Record<string, unknown> }) => (
        <div className="flex items-center gap-2 h-full">
          <button onClick={() => openEdit(p.data)} className="text-blue-600 hover:underline" title="Edit">
            <Pencil size={13} />
          </button>
          <button onClick={() => { if (confirm('Delete this dividend record?')) deleteMut.mutate(Number(p.data.id)) }}
            className="text-slate-400 hover:text-red-500" title="Delete">
            <Trash2 size={13} />
          </button>
        </div>
      ),
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [deleteMut])
  const gridCols = useGridColumnState('security-detail-dividends', DIVIDENDS_COLS)
  const gridFilter = useGridFilterState('security-detail-dividends')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  const handleAdd = () => {
    if (!newExDate || !newAmount) return
    setMsg(null)
    createMut.mutate({ ex_date: newExDate, pay_date: newPayDate || null, amount: Number(newAmount), paid_as: newPaidAs || null })
  }

  // Provider (Yahoo) figures first; where it gave none, the figure worked out from the dividend history and prices, marked "Calculated"
  const { data: statsData } = useQuery({ queryKey: ['sec-dividends', secId, 'stats'], queryFn: () => getSecurityDividendStats(secId) })
  const stats = (statsData ?? {}) as Record<string, unknown>
  const pick = (key: string, fmt: (v: number) => string, note: string) => {
    if (security[key] != null && security[key] !== '') return { value: fmt(Number(security[key])) }
    if (stats[key] != null) return { value: fmt(Number(stats[key])), sub: note }
    return { value: '—' }
  }
  const pickText = (key: string, note: string) => {
    if (security[key] != null && security[key] !== '') return { value: String(security[key]) }
    if (stats[key] != null) return { value: String(stats[key]), sub: note }
    return { value: '—' }
  }
  const statsRateNote = 'Calculated: dividends of the last 12 months'
  const statsYieldNote = `Calculated: last 12 months over the ${stats.price_date ?? 'latest'} close`
  const statsFiveNote = `Calculated: average of ${Number(stats.five_year_years ?? 0)} complete year(s), dividends over average close`

  // Bar chart: total per year
  const byYear = useMemo(() => {
    const map: Record<string, number> = {}
    for (const d of dividends) {
      const yr = String(d.ex_date ?? '').slice(0, 4)
      if (yr) map[yr] = (map[yr] ?? 0) + Number(d.amount ?? 0)
    }
    return Object.entries(map).sort(([a], [b]) => a.localeCompare(b))
  }, [dividends])

  return (
    <div className="p-3 sm:p-4 space-y-5">
      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <StatCard label="Dividend Yield" {...pick('dividend_yield', v => fmtPct(v), statsYieldNote)} />
        <StatCard label="Annual Rate" {...pick('dividend_rate', v => fmtNum(v, 4), statsRateNote)} />
        <StatCard label="5Y Avg Yield" {...pick('five_year_avg_yield', v => fmtPct(v), statsFiveNote)} />
        <StatCard label="Payout Ratio" value={fmtPct(security.payout_ratio != null ? Number(security.payout_ratio) : null)}
          sub={security.payout_ratio == null ? 'Needs earnings data; not calculated' : undefined} />
      </div>
      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        <StatCard label="Ex-Dividend Date" {...pickText('ex_dividend_date', 'Calculated: last ex-date in history')} />
        <StatCard label="Payment Date" {...pickText('dividend_pay_date', 'Calculated: last pay date in history')} />
        <StatCard label="Frequency" {...pickText('dividend_frequency', `Calculated: ${Number(stats.payments_12m ?? 0)} payments in the last 12 months`)} />
      </div>

      {isLoading ? <div className="flex justify-center py-8"><Spinner /></div> : (
        <>
          <div>
            <p className="text-sm font-semibold text-slate-700 mb-2">Dividend History</p>
            {byYear.length > 0 ? (
              <Plot
                data={[{
                  x: byYear.map(([yr]) => yr),
                  y: byYear.map(([, v]) => v),
                  type: 'bar',
                  marker: { color: '#3b82f6' },
                  name: 'Total Dividend per Share',
                }]}
                layout={{ height: 300, margin: { t: 10, r: 10, b: 40, l: 60 }, yaxis: plotAxis(isDark, { title: { text: 'Total Dividend per Share' } }), xaxis: plotAxis(isDark), ...plotLayout(isDark) }}
                config={{ displayModeBar: false, responsive: true }}
                style={{ width: '100%' }}
              />
            ) : <p className="text-sm text-slate-400">No dividend history found.</p>}
          </div>

          {/* Manual add row */}
          <div className="flex items-end gap-2 flex-wrap">
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Ex-Date</label>
              <Input type="date" className="h-8 text-xs" value={newExDate} onChange={e => setNewExDate(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Pay Date (optional)</label>
              <Input type="date" className="h-8 text-xs" value={newPayDate} onChange={e => setNewPayDate(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Amount per Share</label>
              <Input type="number" step="any" className="h-8 text-xs w-32" value={newAmount} onChange={e => setNewAmount(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Paid As</label>
              <select className="h-8 rounded-md border border-slate-300 px-2 text-xs" value={newPaidAs} onChange={e => setNewPaidAs(e.target.value)}
                  title="How this dividend reaches you. Default = the security's own setting (Setup → Dividends Paid As). Units: new units or shares instead of cash, e.g. a scrip option taken for this dividend.">
                  <option value="">Default ({secPaidAs})</option>
                  <option value="Cash">Cash</option>
                  <option value="Units">Units (reinvested)</option>
                </select>
            </div>
            <Button size="sm" disabled={!newExDate || !newAmount || createMut.isPending} onClick={handleAdd}>
              <Plus size={13} /> Add
            </Button>
            {selectedIds.length > 0 && (
              <Button size="sm" variant="destructive" disabled={bulkDeleteMut.isPending}
                onClick={() => { if (confirm(`Delete ${selectedIds.length} selected record(s)?`)) bulkDeleteMut.mutate(selectedIds) }}>
                <Trash2 size={13} /> Delete {selectedIds.length} selected
              </Button>
            )}
            {msg && <span className="text-xs text-slate-500">{msg}</span>}
          </div>
          <p className="text-xs text-slate-400">Select rows with the checkboxes to bulk-delete, or click the pencil to edit a single record. Amounts should be per-share, in the security's own currency. A row with a ✓ is booked as a Dividend on the Corporate Actions tab — editing its ex-date, pay date or amount updates that action and its transactions too.</p>

          {editRow && (
            <div className="border border-blue-200 rounded-lg p-4 bg-blue-50 flex items-end gap-2 flex-wrap">
              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">Ex-Date</label>
                <Input type="date" className="h-8 text-xs" value={editForm.ex_date} onChange={e => setEditForm(f => ({ ...f, ex_date: e.target.value }))} />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">Pay Date (optional)</label>
                <Input type="date" className="h-8 text-xs" value={editForm.pay_date} onChange={e => setEditForm(f => ({ ...f, pay_date: e.target.value }))} />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">Amount per Share</label>
                <Input type="number" step="any" className="h-8 text-xs w-32" value={editForm.amount} onChange={e => setEditForm(f => ({ ...f, amount: e.target.value }))} />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">Paid As</label>
                <select className="h-8 rounded-md border border-slate-300 px-2 text-xs" value={editForm.paid_as} onChange={e => setEditForm(f => ({ ...f, paid_as: e.target.value }))}
                  title="How this dividend reaches you. Default = the security's own setting (Setup → Dividends Paid As). Units: new units or shares instead of cash, e.g. a scrip option taken for this dividend.">
                  <option value="">Default ({secPaidAs})</option>
                  <option value="Cash">Cash</option>
                  <option value="Units">Units (reinvested)</option>
                </select>
              </div>
              <Button size="sm" disabled={!editForm.ex_date || !editForm.amount || updateMut.isPending} onClick={saveEdit}>
                <Save size={13} /> Save
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setEditRow(null)}>
                <X size={13} /> Cancel
              </Button>
            </div>
          )}

          <div className="hidden sm:flex justify-end gap-2">
            {gridFilter.hasFilters && (
              <button onClick={() => gridFilter.clearFilters(gridApi)}
                className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
                ✕ Clear Filters
              </button>
            )}
            <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
            <CopyToExcelButton gridApi={gridApi} />
          </div>
          {phone ? (
            <div className="space-y-1.5">
              {dividends.length === 0 && <p className="text-sm text-slate-400 text-center py-6">No dividend records.</p>}
              {dividends.map(d => (
                <MobileCard key={String(d.id)}
                  title={`Ex-date ${fmtDate(String(d.ex_date ?? '').slice(0, 10))}`}
                  subtitle={d.pay_date ? `Paid ${fmtDate(String(d.pay_date).slice(0, 10))}` : 'No pay date'}
                  meta={d.ca_id != null ? <span>✓ corporate action #{String(d.ca_id)}</span> : undefined}
                  amount={fmt(d.amount, 8)} amountSub="per share" accent="green"
                  footer={
                    <div className="flex items-center gap-5 text-sm">
                      <button onClick={() => openEdit(d)} className="flex items-center gap-1 text-blue-600 py-1"><Pencil size={14} /> Edit</button>
                      <button onClick={() => { if (confirm('Delete this dividend record?')) deleteMut.mutate(Number(d.id)) }} className="flex items-center gap-1 text-red-600 py-1"><Trash2 size={14} /> Delete</button>
                    </div>
                  } />
              ))}
            </div>
          ) : (
          <div className="ag-theme-alpine" style={{ height: '300px', width: '100%' }}>
            {/* newest ex-date first, and no remembered scroll: it always opens at the top with the latest dividends */}
            <AppGrid
              theme="legacy"
              onGridReady={onGridReady}
              rowData={dividends}
              onFilterChanged={gridFilter.onFilterChanged}
              onColumnMoved={gridCols.onColumnMoved}
              onColumnResized={gridCols.onColumnResized}
              columnDefs={gridCols.colDefs}
              defaultColDef={{ resizable: true, sortable: true, filter: true }} columnTypes={AG_GRID_COLUMN_TYPES}
              rowSelection="multiple"
              suppressRowClickSelection
              onSelectionChanged={e => setSelectedIds(e.api.getSelectedRows().map((r: Record<string, unknown>) => Number(r.id)))}
            />
          </div>
          )}
        </>
      )}
    </div>
  )
}

// ── Corporate Actions Tab ─────────────────────────────────────────────────────
type EventGroup = 'split' | 'default_delisting' | 'dividend' | 'return_of_capital'

const TODAY = todayLocal()

function CorporateActionsTab({ secId, security }: { secId: number; security: Record<string, unknown> }) {
  const phone = usePhone()
  const qc = useQueryClient()
  const secName = String(security.name ?? '') + (security.currency ? ` (${security.currency})` : '')

  const { data: taxRulesRaw = [] } = useQuery({ queryKey: ['tax-category-rules'], queryFn: getTaxCategoryRules })
  const taxRules = taxRulesRaw as Record<string, unknown>[]
  const secTaxCategory = String(security.tax_category ?? '')
  const defaultTaxRate = useMemo(() => {
    const rule = taxRules.find(r => String(r.tax_category) === secTaxCategory)
    const rate = rule?.dividend_local_tax_rate
    return rate != null ? String(rate) : '0'
  }, [taxRules, secTaxCategory])

  // ── existing CA list ──────────────────────────────────────────────────────
  const [deleteId, setDeleteId] = useState('')
  const [editRow, setEditRow] = useState<Record<string, unknown> | null>(null)
  const [editForm, setEditForm] = useState<Record<string, string>>({})

  const { data = [], isLoading } = useQuery({
    queryKey: ['sec-corporate-actions', secId],
    queryFn: () => getSecurityCorporateActions(secId),
  })
  const actions = data as Record<string, unknown>[]
  const invalidateCA = () => qc.invalidateQueries({ queryKey: ['sec-corporate-actions', secId] })

  const deleteMut = useMutation({ mutationFn: (id: number) => deleteCorporateAction(secId, id), onSuccess: () => { invalidateCA(); setDeleteId('') } })
  const updateMut = useMutation({
    mutationFn: ({ id, d }: { id: number; d: Record<string, unknown> }) => updateCorporateAction(secId, id, d),
    onSuccess: () => {
      invalidateCA(); qc.invalidateQueries({ queryKey: ['sec-dividends', secId] }); setEditRow(null)
      qc.invalidateQueries({ queryKey: ['sec-transactions', secId] }); qc.invalidateQueries({ queryKey: ['sec-holdings', secId] })   // Paid As may have re-booked them
    },
    onError: (e: unknown) => setEditApplyMsg({ ok: false, text: apiDetail(e) }),
  })

  // ── edit-flow: preview + apply transactions for a not-yet-applied split ────
  const [editPreview, setEditPreview] = useState<Record<string, unknown>[] | null>(null)
  const [editPreviewLoading, setEditPreviewLoading] = useState(false)
  const [editApplyMsg, setEditApplyMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const isEditSplitType = ['Split', 'Reverse Split'].includes(editForm.type ?? '')
  const isBareEditSplit = isEditSplitType && editRow != null && !(editRow.has_transactions as boolean)

  const applySplitMut = useMutation({
    mutationFn: (caId: number) => applySplitCorporateAction(secId, caId),
    onSuccess: (res: unknown) => {
      const r = res as { transactions_inserted: number; skipped: { accounts_id: number; existing_investments_id: number }[] }
      const skipNote = r.skipped.length > 0
        ? ` Skipped ${r.skipped.length} account(s) with an existing unlinked ShrIn/ShrOut on this date — review manually (investments_id: ${r.skipped.map(s => s.existing_investments_id).join(', ')}).`
        : ''
      setEditApplyMsg({ ok: r.skipped.length === 0, text: `Saved — ${r.transactions_inserted} transaction(s) inserted.${skipNote}` })
      invalidateCA()
      qc.invalidateQueries({ queryKey: ['sec-transactions', secId] })
      qc.invalidateQueries({ queryKey: ['sec-holdings', secId] })
    },
    onError: (e: Error) => setEditApplyMsg({ ok: false, text: e.message }),
  })

  const handleEditPreview = async () => {
    setEditPreviewLoading(true)
    setEditPreview(null)
    try {
      const rows = await previewCorporateAction(secId, {
        event_group: 'split', account_names: null,
        date: editForm.date, ratio_new: editForm.ratio_new, ratio_old: editForm.ratio_old,
      }) as Record<string, unknown>[]
      setEditPreview(rows)
    } finally {
      setEditPreviewLoading(false)
    }
  }

  const handleSaveEdit = () => {
    const caId = Number(editRow!.id)
    const shouldApply = isBareEditSplit
    setEditApplyMsg(null)
    updateMut.mutate(
      { id: caId, d: { type: editForm.type, date: editForm.date, ex_date: editForm.ex_date || null, ratio_new: editForm.ratio_new || null, ratio_old: editForm.ratio_old || null, gross_per_share: editForm.gross_per_share || null, tax_rate: editForm.tax_rate || null, description: editForm.description || null, paid_as: editForm.type === 'Dividend' ? editForm.paid_as : null, reinvest_price: editForm.type === 'Dividend' && editForm.paid_as === 'Units' ? (editForm.reinvest_price || null) : null } },
      { onSuccess: () => { if (shouldApply) applySplitMut.mutate(caId) } },
    )
  }

  // ── new CA form ───────────────────────────────────────────────────────────
  const [eventGroup, setEventGroup] = useState<EventGroup>('dividend')
  const [selectedAccounts, setSelectedAccounts] = useState<string[]>([])
  const [date, setDate] = useState(TODAY)               // effective date; the payment date for a dividend / return of capital
  const [exDate, setExDate] = useState('')                // dividend / return of capital: holdings before this date are eligible
  // split
  const [ratioNew, setRatioNew] = useState('2')
  const [ratioOld, setRatioOld] = useState('1')
  // default/delisting
  const [ddType, setDdType] = useState('Default')
  // dividend
  const [grossPerShare, setGrossPerShare] = useState('0')
  const [taxRate, setTaxRate] = useState(defaultTaxRate)
  // paid in new units instead of cash (the security's setting, or the picked Dividends row's own): Reinvest at this price, no cash
  const secPaidAs = security.dividend_paid_as === 'Units' ? 'Units' : 'Cash'
  const [paidAs, setPaidAs] = useState<'Cash' | 'Units'>(secPaidAs)
  const [reinvestPrice, setReinvestPrice] = useState('')

  // The Dividends tab's rows: a dividend that is already known there (ex-date, pay date, amount per share) is offered here instead of being retyped
  const { data: divData } = useQuery({ queryKey: ['sec-dividends', secId], queryFn: () => getSecurityDividends(secId) })
  const divRows = useMemo(() => ((divData ?? []) as { id: number; ex_date: string; pay_date: string | null; amount: number; ca_id: number | null; paid_as?: string | null }[]), [divData])
  const [preview, setPreview] = useState<Record<string, unknown>[] | null>(null)
  const applyDividendRow = (r: { ex_date: string; pay_date: string | null; amount: number; paid_as?: string | null }) => {
    setExDate(r.ex_date)
    if (r.pay_date) setDate(r.pay_date)
    setGrossPerShare(String(r.amount))
    setPaidAs(r.paid_as === 'Units' || r.paid_as === 'Cash' ? r.paid_as : secPaidAs)
    setPreview(null)
  }
  // Start from the latest dividend that is not booked yet (if it is recent) — the usual case is booking what the Dividends tab just showed
  const [divAutoFilled, setDivAutoFilled] = useState(false)
  if (!divAutoFilled && divRows.length) {
    setDivAutoFilled(true)
    const next = divRows.find(r => r.ca_id == null)
    if (next && next.ex_date >= daysAgoLocal(120)) applyDividendRow(next)
  }

  // Keep taxRate in sync when tax rules load or security changes
  if (useOnChange(defaultTaxRate)) setTaxRate(defaultTaxRate)

  const switchEventGroup = (eg: EventGroup) => {
    setEventGroup(eg)
    if (eg === 'dividend') setTaxRate(defaultTaxRate)
  }

  const [previewLoading, setPreviewLoading] = useState(false)
  const [executeMsg, setExecuteMsg] = useState<{ ok: boolean; text: string } | null>(null)

  // Holdings to populate account multi-select
  const { data: holdingsData } = useQuery({ queryKey: ['sec-holdings', secId], queryFn: () => getSecurityHoldings(secId) })
  const holdingAccounts = ((holdingsData as { holdings: Record<string, unknown>[] })?.holdings ?? [])
    .filter(h => Number(h.qty_held) !== 0)

  // Auto-description
  const autoDesc = useMemo(() => {
    if (eventGroup === 'split') {
      const rn = ratioNew || '?', ro = ratioOld || '?'
      const isForward = Number(rn) >= Number(ro)
      return `${secName} ${rn}-for-${ro} ${isForward ? 'Stock Split' : 'Reverse Split'}`
    }
    if (eventGroup === 'default_delisting') return `${secName} — ${ddType}`
    if (eventGroup === 'return_of_capital') return `${secName} Return of Capital — ${Number(grossPerShare).toFixed(10)} per share`
    const g = Number(grossPerShare).toFixed(10)
    const tax = Number(taxRate)
    const net = (Number(grossPerShare) * (1 - tax / 100)).toFixed(10)
    return `${secName} Dividend — ${g} gross / ${net} net per share${paidAs === 'Units' ? `, reinvested in units at ${reinvestPrice || '?'}` : ''}`
  }, [eventGroup, secName, ratioNew, ratioOld, ddType, grossPerShare, taxRate, paidAs, reinvestPrice])

  const buildPayload = () => ({
    event_group: eventGroup,
    account_names: selectedAccounts.length ? selectedAccounts : null,
    date,
    ex_date: (eventGroup === 'dividend' || eventGroup === 'return_of_capital') ? (exDate || null) : null,
    description: autoDesc,
    // split
    ratio_new: eventGroup === 'split' ? ratioNew : null,
    ratio_old: eventGroup === 'split' ? ratioOld : null,
    // default/delisting
    action_type: eventGroup === 'default_delisting' ? ddType : null,
    // dividend / return of capital
    gross_per_share: (eventGroup === 'dividend' || eventGroup === 'return_of_capital') ? grossPerShare : null,
    tax_rate: eventGroup === 'dividend' ? taxRate : null,
    paid_as: eventGroup === 'dividend' ? paidAs : null,
    reinvest_price: eventGroup === 'dividend' && paidAs === 'Units' ? (reinvestPrice || null) : null,
  })

  const handlePreview = async () => {
    setPreviewLoading(true)
    setPreview(null)
    setExecuteMsg(null)
    try {
      const rows = await previewCorporateAction(secId, buildPayload()) as Record<string, unknown>[]
      setPreview(rows)
    } finally {
      setPreviewLoading(false)
    }
  }

  const executeMut = useMutation({
    mutationFn: () => executeCorporateAction(secId, buildPayload()),
    onSuccess: (res: unknown) => {
      const r = res as { transactions_inserted: number; skipped_accounts?: number[] }
      const skipNote = r.skipped_accounts && r.skipped_accounts.length > 0
        ? ` Skipped ${r.skipped_accounts.length} account(s) with an existing unlinked ShrIn/ShrOut on this date — review manually.`
        : ''
      setExecuteMsg({ ok: !skipNote, text: `Done — ${r.transactions_inserted} transaction(s) inserted.${skipNote}` })
      setPreview(null)
      invalidateCA()
      qc.invalidateQueries({ queryKey: ['sec-transactions', secId] })
      qc.invalidateQueries({ queryKey: ['sec-holdings', secId] })
      qc.invalidateQueries({ queryKey: ['sec-dividends', secId] })      // the Dividends tab shows the same ex-date, pay date and amount
    },
    onError: (e: Error) => setExecuteMsg({ ok: false, text: apiDetail(e) }),
  })

  // Preview column defs vary by event group
  const previewCols = useMemo(() => {
    if (eventGroup === 'split' || eventGroup === 'default_delisting') return [
      { field: 'account', headerName: 'Account', flex: 2 },
      { field: 'action', headerName: 'Action', width: 90 },
      { field: 'qty_before', headerName: 'Qty Before', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
      { field: 'delta', headerName: 'Delta', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
      { field: 'qty_after', headerName: 'Qty After', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
    ]
    if (eventGroup === 'return_of_capital') return [
      { field: 'account', headerName: 'Account', flex: 2 },
      { field: 'qty_held', headerName: 'Qty Held', width: 110, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
      { field: 'amount_per_share', headerName: 'Amount/Share', width: 130, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
      { field: 'total', headerName: 'Total', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
      { field: 'currency', headerName: 'Ccy', width: 70, cellRenderer: CurrencyCell },
    ]
    return [
      { field: 'account', headerName: 'Account', flex: 2 },
      { field: 'action', headerName: 'Action', width: 95 },
      { field: 'qty_held', headerName: 'Qty Held', width: 110, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
      { field: 'gross_per_share', headerName: 'Gross/Share', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 8) },
      { field: 'gross_total', headerName: 'Gross Total', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
      { field: 'tax', headerName: 'Tax', width: 100, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
      { field: 'net_total', headerName: 'Net Total', width: 110, valueFormatter: (p: { value: unknown }) => fmt(p.value, 2) },
      ...(paidAs === 'Units' ? [
        { field: 'reinvest_price', headerName: 'Unit Price', width: 110, valueFormatter: (p: { value: unknown }) => fmt(p.value, 6) },
        { field: 'new_units', headerName: 'New Units', width: 120, valueFormatter: (p: { value: unknown }) => fmt(p.value, 6) },
      ] : []),
      { field: 'currency', headerName: 'Ccy', width: 70, cellRenderer: CurrencyCell },
    ]
  }, [eventGroup, paidAs])
  const { gridApi: previewGridApi, onGridReady: onPreviewGridReady } = useGridApi()

  const actionsColDefs = [
    { field: 'id', headerName: 'ID', width: 65 },
    { field: 'ex_date', headerName: 'Ex-Date', width: 120, valueFormatter: (p: { value: unknown }) => p.value ? String(p.value) : '—' },
    { field: 'date', headerName: 'Date / Pay Date', width: 130 },
    { field: 'type', headerName: 'Type', width: 140 },
    { field: 'ratio_new', headerName: 'Ratio New', width: 100, valueFormatter: (p: { value: unknown }) => p.value != null ? String(p.value) : '—' },
    { field: 'ratio_old', headerName: 'Ratio Old', width: 100, valueFormatter: (p: { value: unknown }) => p.value != null ? String(p.value) : '—' },
    { field: 'gross_per_share', headerName: 'Gross/Share', width: 110, type: 'numericColumn' as const, filter: 'agNumberColumnFilter', valueFormatter: (p: { value: unknown }) => p.value != null ? Number(p.value).toFixed(8) : '—' },
    { field: 'tax_rate', headerName: 'Tax Rate %', width: 100, type: 'numericColumn' as const, filter: 'agNumberColumnFilter', valueFormatter: (p: { value: unknown }) => p.value != null ? `${p.value}%` : '—' },
    { field: 'paid_as', headerName: 'Paid As', width: 100, valueFormatter: (p: { value: unknown; data: Record<string, unknown> }) => p.data?.type === 'Dividend' ? (p.value === 'Units' ? `Units @ ${Number(p.data.reinvest_price ?? 0)}` : 'Cash') : '—' },
    { field: 'description', headerName: 'Description', flex: 1 },
    { field: 'recorded_at', headerName: 'Recorded At', width: 180 },
    {
      colId: 'actions', headerName: '', width: 75, pinned: 'right' as const,
      cellRenderer: (p: { data: Record<string, unknown> }) => (
        <button onClick={() => { setEditRow(p.data); setEditForm({ type: String(p.data.type), date: String(p.data.date), ex_date: String(p.data.ex_date ?? ''), ratio_new: String(p.data.ratio_new ?? ''), ratio_old: String(p.data.ratio_old ?? ''), gross_per_share: String(p.data.gross_per_share ?? ''), tax_rate: String(p.data.tax_rate ?? ''), description: String(p.data.description ?? ''), paid_as: p.data.paid_as === 'Units' ? 'Units' : 'Cash', reinvest_price: String(p.data.reinvest_price ?? '') }); setEditPreview(null); setEditApplyMsg(null) }}
          className="text-blue-600 hover:underline text-xs flex items-center gap-1 mt-2">
          <Pencil size={11} /> Edit
        </button>
      ),
    },
  ]
  const startEdit = (p: Record<string, unknown>) => {
    setEditRow(p)
    setEditForm({ type: String(p.type), date: String(p.date), ex_date: String(p.ex_date ?? ''), ratio_new: String(p.ratio_new ?? ''), ratio_old: String(p.ratio_old ?? ''), gross_per_share: String(p.gross_per_share ?? ''), tax_rate: String(p.tax_rate ?? ''), description: String(p.description ?? ''), paid_as: p.paid_as === 'Units' ? 'Units' : 'Cash', reinvest_price: String(p.reinvest_price ?? '') })
    setEditPreview(null); setEditApplyMsg(null)
  }
  const gridCols = useGridColumnState('security-detail-corporate-actions', actionsColDefs)
  const gridScroll = useGridScrollState(`security-detail-corporate-actions-${secId}`)   // per security: an offset from another one means nothing here
  const { gridApi, onGridReady } = useGridApi()

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="p-3 sm:p-4 space-y-6">

      {/* Existing CA list */}
      <div>
        <p className="text-sm text-slate-500 mb-2">
          {actions.length} corporate action(s) on record
          {actions.length > 0 ? ' — click Edit to modify, or delete individual rows.' : '.'}
        </p>
        {actions.length > 0 && (
          <>
            <div className="hidden sm:flex justify-end gap-2 mb-2">
              <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
              <CopyToExcelButton gridApi={gridApi} />
            </div>
            {phone ? (
              <div className="space-y-1.5">
                {actions.map(r => {
                  const type = String(r.type ?? '')
                  const split = r.ratio_new != null && r.ratio_old != null && (type.includes('Split'))
                  return (
                    <MobileCard key={String(r.id)}
                      title={type || 'Corporate action'}
                      subtitle={split ? `${String(r.ratio_new)} for ${String(r.ratio_old)}` : (r.gross_per_share != null ? `${Number(r.gross_per_share)} per share${r.tax_rate != null ? ` · tax ${String(r.tax_rate)}%` : ''}` : (r.description ? String(r.description) : undefined))}
                      meta={<>{r.ex_date ? <span>Ex {fmtDate(String(r.ex_date).slice(0, 10))}</span> : null}<span>{r.date ? fmtDate(String(r.date).slice(0, 10)) : ''}</span><span>#{String(r.id)}</span></>}
                      accent="slate"
                      footer={<button onClick={() => startEdit(r)} className="flex items-center gap-1 text-sm text-blue-600 py-1"><Pencil size={14} /> Edit</button>} />
                  )
                })}
              </div>
            ) : (
            <div className="ag-theme-alpine" style={{ height: `${Math.min(actions.length * 42 + 52, 260)}px`, width: '100%' }}>
              <AppGrid
                theme="legacy"
                onGridReady={onGridReady}
                rowData={actions}
                initialState={gridScroll.initialState}
                onStateUpdated={gridScroll.onStateUpdated}
                onColumnMoved={gridCols.onColumnMoved}
                onColumnResized={gridCols.onColumnResized}
                columnDefs={gridCols.colDefs}
                defaultColDef={{ resizable: true, sortable: true }}
              />
            </div>
            )}

            {editRow && (
              <div className="border border-blue-200 rounded-lg p-4 bg-blue-50 space-y-3 mt-3">
                <p className="text-sm font-semibold text-slate-700">Edit Corporate Action #{String(editRow.id)} — <span className="text-blue-600">{editRow.type as string}</span></p>
                {['Dividend', 'Return of Capital'].includes(editForm.type) && (
                  <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
                    Saving will update the gross amount, withholding tax, and totals on all linked investment transactions. For a Dividend, the Dividends tab row with this ex-date is updated too (ex-date, pay date, amount per share).
                  </p>
                )}
                <div className="flex flex-wrap gap-3">
                  {['Dividend', 'Return of Capital'].includes(editForm.type) && (
                    <div><label className="text-xs text-slate-500 block mb-1">Ex-Date</label>
                      <Input type="date" className="w-36" value={editForm.ex_date ?? ''} onChange={e => setEditForm(f => ({ ...f, ex_date: e.target.value }))} /></div>
                  )}
                  <div><label className="text-xs text-slate-500 block mb-1">{['Dividend', 'Return of Capital'].includes(editForm.type) ? 'Payment date' : 'Date'}</label>
                    <Input type="date" className="w-36" value={editForm.date} onChange={e => { setEditForm(f => ({ ...f, date: e.target.value })); setEditPreview(null) }} /></div>
                  {['Split', 'Reverse Split'].includes(editForm.type) && <>
                    <div><label className="text-xs text-slate-500 block mb-1">Ratio New</label>
                      <Input className="w-24" value={editForm.ratio_new} onChange={e => { setEditForm(f => ({ ...f, ratio_new: e.target.value })); setEditPreview(null) }} /></div>
                    <div><label className="text-xs text-slate-500 block mb-1">Ratio Old</label>
                      <Input className="w-24" value={editForm.ratio_old} onChange={e => { setEditForm(f => ({ ...f, ratio_old: e.target.value })); setEditPreview(null) }} /></div>
                  </>}
                  {['Dividend', 'Return of Capital'].includes(editForm.type) && <>
                    <div><label className="text-xs text-slate-500 block mb-1">Gross/Share</label>
                      <Input type="number" step="any" className="w-32" value={editForm.gross_per_share} onChange={e => setEditForm(f => ({ ...f, gross_per_share: e.target.value }))} placeholder="0.00" /></div>
                    {editForm.type === 'Dividend' && (
                      <div><label className="text-xs text-slate-500 block mb-1">Tax Rate (%)</label>
                        <Input type="number" step="any" className="w-24" value={editForm.tax_rate} onChange={e => setEditForm(f => ({ ...f, tax_rate: e.target.value }))} placeholder="0" /></div>
                    )}
                    {editForm.gross_per_share && (
                      <div className="self-end pb-1.5 text-xs text-slate-500">
                        Net/Share: <strong>{(parseFloat(editForm.gross_per_share) * (1 - parseFloat(editForm.tax_rate || '0') / 100)).toFixed(8)}</strong>
                      </div>
                    )}
                    {editForm.type === 'Dividend' && <>
                      <div><label className="text-xs text-slate-500 block mb-1">Paid As</label>
                        <select className="rounded-md border border-slate-300 px-2 py-1.5 text-sm w-40" value={editForm.paid_as ?? 'Cash'}
                          onChange={e => setEditForm(f => ({ ...f, paid_as: e.target.value }))}
                          title="Switching an executed dividend re-books its transactions: cash Dividends (with their cash transactions) or Reinvest entries (new units, no cash).">
                          <option value="Cash">Cash</option>
                          <option value="Units">Units (reinvested)</option>
                        </select></div>
                      {editForm.paid_as === 'Units' && (
                        <div><label className="text-xs text-slate-500 block mb-1">Unit price</label>
                          <Input type="number" step="any" className="w-32" value={editForm.reinvest_price ?? ''} onChange={e => setEditForm(f => ({ ...f, reinvest_price: e.target.value }))} placeholder="0.00" /></div>
                      )}
                    </>}
                  </>}
                  <div className="flex-1 min-w-48"><label className="text-xs text-slate-500 block mb-1">Description</label>
                    <Input value={editForm.description} onChange={e => setEditForm(f => ({ ...f, description: e.target.value }))} /></div>
                </div>

                {isEditSplitType && (editRow.has_transactions ? (
                  <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
                    This split already has linked transactions — saving only updates the record's fields, existing transactions are left untouched.
                  </p>
                ) : (
                  <div className="space-y-2 border-t border-blue-200 pt-3">
                    <p className="text-xs text-slate-500">
                      This split has no linked transactions yet. Saving will also insert the ShrIn/ShrOut transaction
                      for every account that held the security as of the effective date.
                    </p>
                    <Button size="sm" variant="secondary" disabled={editPreviewLoading} onClick={handleEditPreview}>
                      {editPreviewLoading ? 'Loading…' : 'Preview affected holdings'}
                    </Button>
                    {editPreview && (
                      editPreview.length === 0 ? (
                        <p className="text-xs text-slate-400">No accounts held this security as of {editForm.date}.</p>
                      ) : (
                        <div className="overflow-auto border border-slate-200 rounded max-h-48">
                          <table className="w-full text-xs">
                            <thead className="bg-slate-50"><tr>
                              <th className="text-left px-2 py-1">Account</th>
                              <th className="text-right px-2 py-1">Action</th>
                              <th className="text-right px-2 py-1">Qty Before</th>
                              <th className="text-right px-2 py-1">Delta</th>
                              <th className="text-right px-2 py-1">Qty After</th>
                            </tr></thead>
                            <tbody>
                              {editPreview.map((r, i) => (
                                <tr key={i} className="border-t border-slate-100">
                                  <td className="px-2 py-1">{String(r.account)}</td>
                                  <td className="px-2 py-1 text-right">{String(r.action)}</td>
                                  <td className="px-2 py-1 text-right">{fmt(r.qty_before, 8)}</td>
                                  <td className="px-2 py-1 text-right">{fmt(r.delta, 8)}</td>
                                  <td className="px-2 py-1 text-right">{fmt(r.qty_after, 8)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )
                    )}
                  </div>
                ))}

                {editApplyMsg && (
                  <p className={`text-xs ${editApplyMsg.ok ? 'text-green-700' : 'text-red-600'}`}>{editApplyMsg.text}</p>
                )}

                <div className="flex gap-2">
                  <Button size="sm" disabled={updateMut.isPending || applySplitMut.isPending} onClick={handleSaveEdit}>
                    <Save size={13} /> {isBareEditSplit ? 'Save & Apply' : 'Save'}
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => { setEditRow(null); setEditPreview(null); setEditApplyMsg(null) }}><X size={13} /> Cancel</Button>
                </div>
              </div>
            )}

            <div className="border-t border-slate-200 pt-3 space-y-2">
              <p className="text-xs font-semibold text-slate-500">Delete a corporate action:</p>
              <div className="flex gap-3 items-center">
                <select className="rounded-md border border-slate-300 px-3 py-1.5 text-sm w-72" value={deleteId} onChange={e => setDeleteId(e.target.value)}>
                  <option value="">— choose —</option>
                  {actions.map(a => <option key={String(a.id)} value={String(a.id)}>#{String(a.id)} · {String(a.date)} · {String(a.type)}</option>)}
                </select>
                <Button size="sm" variant="destructive" disabled={!deleteId || deleteMut.isPending} onClick={() => deleteMut.mutate(Number(deleteId))}>
                  <Trash2 size={13} /> Delete
                </Button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Record new corporate action */}
      <div className="border-t border-slate-200 pt-4 space-y-5">
        <p className="text-sm font-semibold text-slate-700">Record New Corporate Action</p>

        {/* Event type radio */}
        <div>
          <p className="text-xs font-medium text-slate-500 mb-2">Event type</p>
          <div className="flex gap-6">
            {([['split', 'Stock Split / Reverse Split'], ['default_delisting', 'Default / Delisting'], ['dividend', 'Dividend'], ['return_of_capital', 'Return of Capital']] as [EventGroup, string][]).map(([v, label]) => (
              <label key={v} className="flex items-center gap-2 cursor-pointer">
                <input type="radio" name="event-group" value={v} checked={eventGroup === v}
                  onChange={() => { switchEventGroup(v); setPreview(null); setExecuteMsg(null); setSelectedAccounts([]) }}
                  className="accent-red-500 w-4 h-4" />
                <span className={`text-sm ${eventGroup === v ? 'font-semibold text-blue-700' : 'text-slate-600'}`}>{label}</span>
              </label>
            ))}
          </div>
        </div>

        {/* Account limit */}
        {holdingAccounts.length > 0 && (
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-medium text-slate-500">
                Limit to accounts <span className="text-slate-400">(none selected = all accounts)</span>
              </label>
              {selectedAccounts.length > 0 && (
                <button className="text-xs text-blue-600 hover:underline" onClick={() => setSelectedAccounts([])}>Clear selection</button>
              )}
            </div>
            <div className="flex flex-wrap gap-3">
              {holdingAccounts.map(h => {
                const name = String(h.account)
                const checked = selectedAccounts.includes(name)
                return (
                  <label key={name} className={`flex items-center gap-2 px-3 py-1.5 rounded-full border cursor-pointer text-sm transition-colors ${checked ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-slate-300 text-slate-600 hover:border-blue-400'}`}>
                    <input type="checkbox" className="hidden" checked={checked}
                      onChange={() => setSelectedAccounts(prev => checked ? prev.filter(x => x !== name) : [...prev, name])} />
                    {name}
                    {h.qty_held != null && <span className={`text-xs ${checked ? 'text-blue-100' : 'text-slate-400'}`}>({fmt(h.qty_held, 2)})</span>}
                  </label>
                )
              })}
            </div>
          </div>
        )}

        {/* Instructional text */}
        {eventGroup === 'split' && (
          <p className="text-xs text-slate-500">
            Records a split by inserting a <strong>ShrIn</strong> (forward split) or <strong>ShrOut</strong> (reverse split) entry
            for the delta shares on the effective date. All existing broker-imported records are left untouched.
          </p>
        )}
        {eventGroup === 'default_delisting' && (
          <p className="text-xs text-slate-500">
            Records a company default or delisting by inserting a <strong>ShrOut</strong> for the <strong>full remaining quantity</strong> in
            each account, bringing the position to zero. All existing broker-imported records are left untouched.
          </p>
        )}
        {eventGroup === 'dividend' && (
          <p className="text-xs text-slate-500">
            Records a dividend payment by inserting a <strong>Dividend</strong> entry, dated on the payment date, for each account that held the shares
            <strong>before the ex-date</strong>. Enter the gross amount per share and the applicable withholding tax rate; the net amount is computed
            automatically. A dividend already on the Dividends tab can be picked below, and the Dividends tab is updated with what you record.
            Paid in <strong>Units</strong> (new units or shares instead of cash): a <strong>Reinvest</strong> entry is inserted instead, with the
            new units = net amount ÷ the reinvestment price, and no cash transaction.
          </p>
        )}
        {eventGroup === 'return_of_capital' && (
          <p className="text-xs text-slate-500">
            Records a return of capital by inserting a <strong>RtrnCap</strong> entry per account that held the shares before the ex-date.
            No shares are created or destroyed — only a cash inflow per share held is recorded.
          </p>
        )}

        {/* Type-specific fields */}
        {eventGroup === 'split' && (
          <div className="space-y-3">
            <p className="text-sm font-semibold text-slate-700">Split ratio</p>
            <div className="flex gap-6">
              <div className="flex-1 max-w-xs">
                <label className="text-xs text-slate-500 block mb-1">New shares</label>
                <div className="flex items-center border border-slate-300 rounded-md">
                  <input type="number" step="any" className="flex-1 px-3 py-2 text-sm rounded-l-md outline-none" value={ratioNew} onChange={e => { setRatioNew(e.target.value); setPreview(null) }} />
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setRatioNew(v => String(Math.max(0, Number(v) - 1)))}>−</button>
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setRatioNew(v => String(Number(v) + 1))}>+</button>
                </div>
              </div>
              <div className="flex-1 max-w-xs">
                <label className="text-xs text-slate-500 block mb-1">Old shares</label>
                <div className="flex items-center border border-slate-300 rounded-md">
                  <input type="number" step="any" className="flex-1 px-3 py-2 text-sm rounded-l-md outline-none" value={ratioOld} onChange={e => { setRatioOld(e.target.value); setPreview(null) }} />
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setRatioOld(v => String(Math.max(0, Number(v) - 1)))}>−</button>
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setRatioOld(v => String(Number(v) + 1))}>+</button>
                </div>
              </div>
            </div>
          </div>
        )}

        {eventGroup === 'default_delisting' && (
          <div>
            <label className="text-xs text-slate-500 block mb-1">Event type</label>
            <select className="rounded-md border border-slate-300 px-3 py-1.5 text-sm w-48" value={ddType}
              onChange={e => { setDdType(e.target.value); setPreview(null) }}>
              <option>Default</option>
              <option>Delisting</option>
            </select>
          </div>
        )}

        {eventGroup === 'return_of_capital' && (
          <div className="flex-1 max-w-xs">
            <label className="text-xs text-slate-500 block mb-1">Amount per share</label>
            <div className="flex items-center border border-slate-300 rounded-md">
              <input type="number" step="any" className="flex-1 px-3 py-2 text-sm rounded-l-md outline-none" value={grossPerShare} onChange={e => { setGrossPerShare(e.target.value); setPreview(null) }} />
              <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setGrossPerShare(v => String(Math.max(0, Number(v) - 0.01).toFixed(10)))}>−</button>
              <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setGrossPerShare(v => String((Number(v) + 0.01).toFixed(10)))}>+</button>
            </div>
          </div>
        )}

        {eventGroup === 'dividend' && (
          <div className="space-y-3">
            <div className="flex gap-6">
              <div className="flex-1 max-w-xs">
                <label className="text-xs text-slate-500 block mb-1">Gross amount per share</label>
                <div className="flex items-center border border-slate-300 rounded-md">
                  <input type="number" step="any" className="flex-1 px-3 py-2 text-sm rounded-l-md outline-none" value={grossPerShare} onChange={e => { setGrossPerShare(e.target.value); setPreview(null) }} />
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setGrossPerShare(v => String(Math.max(0, Number(v) - 0.01).toFixed(10)))}>−</button>
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setGrossPerShare(v => String((Number(v) + 0.01).toFixed(10)))}>+</button>
                </div>
              </div>
              <div className="flex-1 max-w-xs">
                <label className="text-xs text-slate-500 block mb-1">
                  Withholding tax rate (%)
                  {secTaxCategory && <span className="ml-2 text-blue-500">← {secTaxCategory}</span>}
                </label>
                <div className="flex items-center border border-slate-300 rounded-md">
                  <input type="number" step="any" className="flex-1 px-3 py-2 text-sm rounded-l-md outline-none" value={taxRate} onChange={e => { setTaxRate(e.target.value); setPreview(null) }} />
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setTaxRate(v => String(Math.max(0, Number(v) - 1)))}>−</button>
                  <button className="px-3 py-2 text-slate-500 hover:bg-slate-100" onClick={() => setTaxRate(v => String(Number(v) + 1))}>+</button>
                </div>
              </div>
            </div>
            {eventGroup === 'dividend' && (
              <p className="text-xs text-slate-500">
                Net per share: <strong>{(Number(grossPerShare) * (1 - Number(taxRate) / 100)).toFixed(10)}</strong>{' '}
                (gross {Number(grossPerShare).toFixed(10)} − {taxRate}% tax)
              </p>
            )}
            <div className="flex gap-6 flex-wrap items-end">
              <div>
                <label className="text-xs text-slate-500 block mb-1">Paid as</label>
                <select className="rounded-md border border-slate-300 px-3 py-1.5 text-sm w-48" value={paidAs}
                  onChange={e => { setPaidAs(e.target.value === 'Units' ? 'Units' : 'Cash'); setPreview(null) }}>
                  <option value="Cash">Cash</option>
                  <option value="Units">Units (reinvested)</option>
                </select>
              </div>
              {paidAs === 'Units' && (
                <div>
                  <label className="text-xs text-slate-500 block mb-1">Reinvestment price per unit <span className="text-slate-400">({String(security.currency ?? '')}, e.g. the NAV on the pay date)</span></label>
                  <Input type="number" step="any" className="w-40" value={reinvestPrice} onChange={e => { setReinvestPrice(e.target.value); setPreview(null) }} placeholder="0.00" />
                </div>
              )}
            </div>
            {paidAs === 'Units' && (
              <p className="text-xs text-slate-500">Compare the new units in the preview with your broker statement; if they differ, adjust the price.</p>
            )}
          </div>
        )}

        {/* Ex-date (dividend / return of capital) and Effective / Payment date */}
        {eventGroup === 'dividend' && divRows.length > 0 && (
          <div>
            <label className="text-xs text-slate-500 block mb-1">Use a dividend from the Dividends tab</label>
            <select className="rounded-md border border-slate-300 px-3 py-1.5 text-sm w-full max-w-md"
              value={String(divRows.find(r => r.ex_date === exDate)?.id ?? '')}
              onChange={e => { const r = divRows.find(x => String(x.id) === e.target.value); if (r) applyDividendRow(r) }}>
              <option value="">— enter manually —</option>
              {divRows.slice(0, 40).map(r => (
                <option key={r.id} value={String(r.id)}>
                  Ex {r.ex_date} · pay {r.pay_date ?? '—'} · {Number(r.amount).toFixed(4)}{r.ca_id != null ? ' · already recorded' : ''}
                </option>
              ))}
            </select>
          </div>
        )}
        {(eventGroup === 'dividend' || eventGroup === 'return_of_capital') && (
          <div>
            <label className="text-xs text-slate-500 block mb-1">Ex-date <span className="text-slate-400">(who was holding before this day gets it)</span></label>
            <Input type="date" className="w-36" value={exDate} onChange={e => {
              const v = e.target.value
              setExDate(v); setPreview(null)
              const r = eventGroup === 'dividend' ? divRows.find(x => x.ex_date === v) : undefined      // known on the Dividends tab: bring its pay date and amount
              if (r) { if (r.pay_date) setDate(r.pay_date); setGrossPerShare(String(r.amount)); setPaidAs(r.paid_as === 'Units' || r.paid_as === 'Cash' ? r.paid_as : secPaidAs) }
            }} />
            {!exDate && <p className="text-xs text-amber-600 mt-1">No ex-date: the holdings on the payment date are used.</p>}
          </div>
        )}
        <div>
          <label className="text-xs text-slate-500 block mb-1">{(eventGroup === 'dividend' || eventGroup === 'return_of_capital') ? 'Payment date' : 'Effective date'}</label>
          <Input type="date" className="w-36" value={date} onChange={e => { setDate(e.target.value); setPreview(null) }} />
        </div>

        {/* Auto description */}
        <div>
          <label className="text-xs text-slate-500 block mb-1">Description</label>
          <div className="w-full max-w-2xl rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-blue-700 font-medium">{autoDesc}</div>
        </div>

        {/* Preview button */}
        <div className="flex gap-3 items-center">
          <Button size="sm" variant="secondary" onClick={handlePreview} disabled={previewLoading || (eventGroup === 'dividend' && paidAs === 'Units' && !(Number(reinvestPrice) > 0))}>
            {previewLoading ? <><Spinner size={14} /> Computing…</> : 'Preview'}
          </Button>
          {preview && preview.length === 0 && (
            <span className="text-xs text-slate-400">No accounts with holdings found for this selection.</span>
          )}
        </div>

        {/* Preview table */}
        {preview && preview.length > 0 && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Preview — transactions to be created</p>
              <CopyToExcelButton gridApi={previewGridApi} />
            </div>
            <div className="ag-theme-alpine" style={{ height: `${Math.min(preview.length * 42 + 52, 300)}px`, width: '100%' }}>
              <AppGrid theme="legacy" onGridReady={onPreviewGridReady} rowData={preview} columnDefs={previewCols} defaultColDef={{ resizable: true }} />
            </div>
            <div className="flex gap-3 items-center">
              <Button onClick={() => executeMut.mutate()} disabled={executeMut.isPending}>
                {executeMut.isPending ? <><Spinner size={14} /> Executing…</> : 'Execute'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setPreview(null)}><X size={13} /> Cancel</Button>
            </div>
          </div>
        )}

        {executeMsg && (
          <div className={`text-sm px-4 py-2 rounded-lg ${executeMsg.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>
            {executeMsg.text}
          </div>
        )}
      </div>
    </div>
  )
}

// ── Security Setup Tab ────────────────────────────────────────────────────────
// ── Overview Tab ──────────────────────────────────────────────────────────────
function OverviewRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between py-1.5 border-b border-slate-50 last:border-0">
      <span className="text-xs text-slate-500">{label}</span>
      <span className="text-sm font-medium text-slate-700 tabular-nums text-right">{value}</span>
    </div>
  )
}

function OverviewPanel({ title, actions, children }: { title: string; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white">
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-100">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">{title}</p>
        {actions}
      </div>
      <div className="px-4 py-1">{children}</div>
    </div>
  )
}

function OverviewTab({ secId, security, securityLoading, onEditDetails }: { secId: number; security: Record<string, unknown>; securityLoading: boolean; onEditDetails: () => void }) {
  const liveRefetchMs = useLiveRefetchInterval()
  const { data: holdingsData, isLoading } = useQuery({
    queryKey: ['sec-holdings', secId],
    queryFn: () => getSecurityHoldings(secId),
    refetchInterval: liveRefetchMs,
  })
  const holdings = ((holdingsData as { holdings: Record<string, unknown>[] }) ?? { holdings: [] }).holdings
  const totalQty = holdings.reduce((s, r) => s + Number(r.qty_held ?? 0), 0)
  const totalValue = holdings.reduce((s, r) => s + Number(r.current_value ?? 0), 0)
  const totalCost = holdings.reduce((s, r) => s + Number(r.cost_basis ?? 0), 0)
  const gain = totalValue - totalCost
  const pctGain = totalCost ? (gain / totalCost) * 100 : null
  const avgCostPerShare = totalQty ? totalCost / totalQty : null

  // All-time realized gain/loss, same FIFO-based figure as Reports → Inv. Performance → P&L
  // and the Investment Transactions tab, summed across every account this security has
  // ever been held in. Already EUR-denominated, unlike the rest of this panel which uses
  // the security's own currency.
  const { data: pnlData = [] } = useQuery({ queryKey: ['pnl-all-time'], queryFn: () => getPnl(), staleTime: 300_000 })
  const secPnlRows = (pnlData as Record<string, unknown>[]).filter(r => Number(r.securities_id) === secId)
  const hasRealized = secPnlRows.length > 0
  const realizedPnl = secPnlRows.reduce((s, r) => s + Number(r.realized_pnl_eur ?? 0), 0)

  const curr = String(security.currency ?? '')
  const money = (n: number | null) => n == null ? '—' : `${fmt(n, 2)}${curr ? ` ${curr}` : ''}`
  const gainColor = (n: number | null) => n == null ? '' : n >= 0 ? 'text-green-600' : 'text-red-600'

  const latestPrice = security.latest_price != null ? Number(security.latest_price) : null
  const prevClose = security.prev_close != null ? Number(security.prev_close) : null
  const change = latestPrice != null && prevClose != null ? latestPrice - prevClose : null
  const pctChange = change != null && prevClose ? (change / prevClose) * 100 : null

  if (isLoading || securityLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="p-5 grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
      <OverviewPanel title="My Holdings">
        <OverviewRow label="Shares Held" value={fmt(totalQty, totalQty % 1 === 0 ? 0 : 4)} />
        <OverviewRow label="Market Value" value={money(totalValue)} />
        <OverviewRow label="Cost Basis" value={money(totalCost)} />
        <OverviewRow label="Gain" value={<span className={gainColor(gain)}>{money(gain)}</span>} />
        <OverviewRow label="% Gain" value={pctGain != null ? <span className={gainColor(pctGain)}>{fmtPct(pctGain)}</span> : '—'} />
        <OverviewRow label="Avg Cost / Share" value={money(avgCostPerShare)} />
        {hasRealized && <OverviewRow label="Realized P&L" value={<span className={gainColor(realizedPnl)}>{fmtEur(realizedPnl)}</span>} />}
      </OverviewPanel>

      <OverviewPanel title="Security Details" actions={<Button size="sm" variant="secondary" onClick={onEditDetails}>Edit Details</Button>}>
        <OverviewRow label="Name" value={String(security.name ?? '—')} />
        {/* With a TV symbol, its TradingView row (EXCHANGE:SYMBOL, linked) stands in for Symbol and Market. */}
        {!String(security.tv_symbol ?? '').trim() && <OverviewRow label="Symbol" value={String(security.ticker ?? '—')} />}
        <OverviewRow label="Type" value={String(security.type ?? '—')} />
        <OverviewRow label="Sector" value={String(security.sector ?? '') || '—'} />
        <OverviewRow label="Industry" value={String(security.industry ?? '') || '—'} />
        {!String(security.tv_symbol ?? '').trim() && String(security.tv_exchange ?? '').trim() && <OverviewRow label="Market" value={String(security.tv_exchange)} />}
        {!!String(security.yahoo_ticker ?? '').trim() && <OverviewRow label="Yahoo Finance" value={
          <ExtLink href={yahooUrl(String(security.yahoo_ticker).trim())} title="Open on Yahoo Finance">{String(security.yahoo_ticker).trim()} ↗</ExtLink>} />}
        {!!String(security.tv_symbol ?? '').trim() && <OverviewRow label="TradingView" value={
          <ExtLink href={tradingViewUrl(String(security.tv_symbol).trim(), String(security.tv_exchange ?? '').trim() || undefined)} title="Open on TradingView">
            {String(security.tv_exchange ?? '').trim() ? `${String(security.tv_exchange).trim()}:` : ''}{String(security.tv_symbol).trim()} ↗</ExtLink>} />}
        <OverviewRow label="Currency" value={<CurrencyLink code={curr} />} />
      </OverviewPanel>

      <div className="md:row-span-2">
        <OverviewPanel title="Quote">
          <OverviewRow label="Data as of" value={security.price_date ? String(security.price_date).slice(0, 10) : '—'} />
          <OverviewRow label="Price" value={money(latestPrice)} />
          <OverviewRow label="Change" value={<span className={gainColor(change)}>{money(change)}</span>} />
          <OverviewRow label="% Change" value={pctChange != null ? <span className={gainColor(pctChange)}>{fmtPct(pctChange)}</span> : '—'} />
          <OverviewRow label="Open" value={money(security.day_open != null ? Number(security.day_open) : null)} />
          <OverviewRow label="Prev Close" value={money(prevClose)} />
          <OverviewRow label="High" value={money(security.day_high != null ? Number(security.day_high) : null)} />
          <OverviewRow label="Low" value={money(security.day_low != null ? Number(security.day_low) : null)} />
          <OverviewRow label="52-Week High" value={money(security.week52_high != null ? Number(security.week52_high) : null)} />
          <OverviewRow label="52-Week Low" value={money(security.week52_low != null ? Number(security.week52_low) : null)} />
          <OverviewRow label="Volume" value={security.volume != null ? Number(security.volume).toLocaleString() : '—'} />
          <OverviewRow label="Avg Vol" value={security.avg_volume != null ? Number(security.avg_volume).toLocaleString() : '—'} />
          <OverviewRow label="P/E" value={security.trailing_pe != null ? fmt(security.trailing_pe, 2) : '—'} />
          <OverviewRow label="Market Cap" value={money(security.market_cap != null ? Number(security.market_cap) : null)} />
          <OverviewRow label="Div Yield" value={security.dividend_yield != null ? fmtPct(Number(security.dividend_yield)) : '—'} />
          <OverviewRow label="Ann Div/Shr" value={security.dividend_rate != null ? fmt(security.dividend_rate, 4) : '—'} />
          <OverviewRow label="Ex-Div Date" value={security.ex_dividend_date ? String(security.ex_dividend_date).slice(0, 10) : '—'} />
          <OverviewRow label="Exchange" value={String(security.tv_exchange ?? '') || '—'} />
        </OverviewPanel>
      </div>

      <div className="md:col-span-2">
        <OverviewPriceChart secId={secId} avgCostPerShare={avgCostPerShare} />
      </div>
    </div>
  )
}

// Compact price chart for the Overview tab — same underlying price-history/
// transaction-marker data and 'sec_chart_period' persisted period as the
// Prices tab's full chart, plus the fixed MA50/MA200 trend lines, trailing-stop
// line, and Golden/Death Cross + Trailing Stop badges, just without the
// adjustable custom-MA line or the editing/import tooling below it (those stay
// on the Prices tab).
function OverviewPriceChart({ secId, avgCostPerShare }: { secId: number; avgCostPerShare: number | null }) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const [period, setPeriod] = usePersist<ChartPeriod>('sec_chart_period', 'YTD')
  const fromDate = periodToFromDate(period)

  const { data: history = [], isLoading } = useQuery({
    queryKey: ['price-history', secId, fromDate],
    queryFn: () => getPriceHistory(secId, fromDate),
    refetchInterval: liveRefetchMs,
  })
  // Extra lookback purely to seed the MA50/MA200 lines below — see maSeriesMap's comment.
  const maSeedFromDate = useMemo(() => {
    const d = new Date(fromDate)
    d.setDate(d.getDate() - 400)
    return toLocalISODate(d)
  }, [fromDate])
  const { data: maSeedHistory = [] } = useQuery({
    queryKey: ['price-history', secId, maSeedFromDate],
    queryFn: () => getPriceHistory(secId, maSeedFromDate),
    refetchInterval: liveRefetchMs,
  })
  const ma50Map = useMemo(() => maSeriesMap(maSeedHistory as Record<string, unknown>[], 50), [maSeedHistory])
  const ma200Map = useMemo(() => maSeriesMap(maSeedHistory as Record<string, unknown>[], 200), [maSeedHistory])
  const ma50Trace = useMemo(() => {
    const h = history as Record<string, unknown>[]
    return { x: h.map(r => r.date), y: h.map(r => ma50Map.get(String(r.date).slice(0, 10)) ?? null) }
  }, [history, ma50Map])
  const ma200Trace = useMemo(() => {
    const h = history as Record<string, unknown>[]
    return { x: h.map(r => r.date), y: h.map(r => ma200Map.get(String(r.date).slice(0, 10)) ?? null) }
  }, [history, ma200Map])
  const { data: txHistory = [] } = useQuery({
    queryKey: ['sec-transactions', secId],
    queryFn: () => getSecurityTransactions(secId),
    refetchInterval: liveRefetchMs,
  })
  // Shares the ['alert-definitions'] query with AlertsTab/PricesTab.
  const { data: allAlerts = [] } = useQuery({
    queryKey: ['alert-definitions'],
    queryFn: getAlertsDefinitions,
    refetchInterval: liveRefetchMs,
  })
  const priceAlerts = useMemo(() => (allAlerts as Record<string, unknown>[]).filter(a =>
    Boolean(a.is_active) &&
    (a.alert_type === 'price_above' || a.alert_type === 'price_below' || a.alert_type === 'pct_below_high') &&
    Number(a.securities_id) === secId &&
    a.trigger_level != null
  ), [allAlerts, secId])
  // Shares the ['portfolio-signals'] query with AnalysisTab/PricesTab/PortfolioActionSignalsTab.
  const { data: signalsData = [] } = useQuery({ queryKey: ['portfolio-signals'], queryFn: getPortfolioSignals, staleTime: 300_000 })
  const signal = (signalsData as Record<string, unknown>[]).find(s => Number(s.securities_id) === secId)
  const [settings] = useSettings()
  // the security's own stop (scaled to its volatility by default), worked out with the signals
  const trailingStopPrice = signal?.trailing_stop_price != null ? Number(signal.trailing_stop_price) : null
  const trailingStopTriggered = signal?.trailing_stop_triggered == null ? null : Boolean(signal.trailing_stop_triggered)
  const trailingStopPct = signal?.trailing_stop_pct != null ? Number(signal.trailing_stop_pct) : settings.trailingStopPct
  const trailingStopSince = signal?.trailing_stop_since ? String(signal.trailing_stop_since) : null

  const pctChange = (() => {
    const h = history as Record<string, unknown>[]
    if (h.length < 2) return null
    const first = Number(h[0].close), last = Number(h[h.length - 1].close)
    if (!first) return null
    return ((last - first) / first) * 100
  })()

  // Avg Cost, Trailing Stop, and price alerts render as ordinary legend-toggleable line
  // traces — see the identical comment on the Prices tab chart for why (floated
  // paper-anchored labels either sat on the price line or, pushed into the margin,
  // ended up clipped next to the volume axis).
  const historyDates = useMemo(() => {
    const h = history as Record<string, unknown>[]
    return h.length ? [h[0].date as string, h[h.length - 1].date as string] : []
  }, [history])

  const alertTraces = useMemo(() => !historyDates.length ? [] : priceAlerts.map(a => {
    const isAbove = a.alert_type === 'price_above'
    const y = Number(a.trigger_level)
    const pct = a.alert_type === 'pct_below_high' ? ` (${fmtNum(Number(a.threshold), 2)}% below 52W high)` : ''
    const label = `${isAbove ? '▲' : '▼'} Alert ${fmtNum(y, 4)}${pct}${a.note ? ` · ${String(a.note)}` : ''}`
    return {
      x: historyDates, y: [y, y], type: 'scatter' as const, mode: 'lines' as const, name: label,
      line: { color: isAbove ? '#0d9488' : '#db2777', width: 2, dash: 'dash' as const },
      hovertemplate: `${label}<extra></extra>`,
    }
  }), [priceAlerts, historyDates])

  const avgCostTrace = useMemo(() => avgCostPerShare == null || !historyDates.length ? null : {
    x: historyDates, y: [avgCostPerShare, avgCostPerShare], type: 'scatter' as const, mode: 'lines' as const,
    name: `Avg Cost ${fmtNum(avgCostPerShare, 4)}`,
    line: { color: '#6d28d9', width: 2.4, dash: 'dot' as const },
    hovertemplate: `Avg Cost ${fmtNum(avgCostPerShare, 4)}<extra></extra>`,
  }, [avgCostPerShare, historyDates])

  // Same trailing-stop reference line as the Prices tab chart — trailing 1-year
  // high minus the configured % (Tools → System → App Settings → Trailing Stop).
  const trailingStopTrace = useMemo(() => trailingStopPrice == null || !historyDates.length ? null : {
    x: historyDates, y: [trailingStopPrice, trailingStopPrice], type: 'scatter' as const, mode: 'lines' as const,
    name: `Trailing Stop ${fmtNum(trailingStopPrice, 4)}`,
    line: { color: '#b45309', width: 2.4, dash: 'dashdot' as const },
    hovertemplate: `Trailing Stop ${fmtNum(trailingStopPrice, 4)}<extra></extra>`,
  }, [trailingStopPrice, historyDates])

  // Support / resistance from the plotted period (daily high/low where stored).
  const [showSr, setShowSr] = usePersist('chart_sr_show', true)
  const { data: srLevels = [] } = useQuery({
    queryKey: ['sr-levels', 'security', secId, fromDate],
    queryFn: () => getTechnicalLevels({ kind: 'security', id: secId }, fromDate),
    enabled: showSr,
    refetchInterval: liveRefetchMs,
  })
  const srLineTraces = useMemo(() => showSr && historyDates.length ? srTraces(srLevels, historyDates[0], historyDates[1], v => fmtNum(v, 4)) : [],
    [showSr, srLevels, historyDates])

  const txMarkers = useMemo(() => {
    const h = history as Record<string, unknown>[]
    const closeByDate = new Map(h.map(r => [String(r.date).slice(0, 10), Number(r.close)]))
    const BUY_LIKE = new Set(['Buy', 'ShrIn', 'Grant', 'Vest', 'Exercise'])
    const REINVEST_LIKE = new Set(['Reinvest'])
    const SELL_LIKE = new Set(['Sell', 'ShrOut', 'Expire'])
    const inRange = (txHistory as Record<string, unknown>[]).filter(r => String(r.date).slice(0, 10) >= fromDate)
    const pts = (set: Set<string>) => mergeSameDayTrades(inRange.filter(r => set.has(String(r.action))), closeByDate)
    return { buys: pts(BUY_LIKE), reinvests: pts(REINVEST_LIKE), sells: pts(SELL_LIKE) }
  }, [history, txHistory, fromDate])

  const chartTraces = [
            {
              x: (history as Record<string, unknown>[]).map(r => r.date),
              y: (history as Record<string, unknown>[]).map(r => r.close),
              type: 'scatter', mode: 'lines', name: 'Close',
              line: { color: '#2563eb', width: 2 },
              yaxis: 'y',
            },
            {
              x: ma50Trace.x, y: ma50Trace.y,
              type: 'scatter', mode: 'lines', name: 'MA50',
              line: { color: '#06b6d4', width: 2 },
              yaxis: 'y',
              connectgaps: false,
            },
            {
              x: ma200Trace.x, y: ma200Trace.y,
              type: 'scatter', mode: 'lines', name: 'MA200',
              line: { color: '#c026d3', width: 2 },
              yaxis: 'y',
              connectgaps: false,
            },
            ...(avgCostTrace ? [avgCostTrace] : []),
            ...(trailingStopTrace ? [trailingStopTrace] : []),
            ...alertTraces,
            ...srLineTraces,
            {
              x: (history as Record<string, unknown>[]).map(r => r.date),
              y: (history as Record<string, unknown>[]).map(r => r.volume != null ? Number(r.volume) : null),
              type: 'bar', name: 'Volume',
              marker: { color: 'rgba(148,163,184,0.4)' },
              yaxis: 'y2',
              hovertemplate: '%{y:,.0f}<extra>Volume</extra>',
            },
            {
              x: txMarkers.reinvests.map(p => p.d),
              y: txMarkers.reinvests.map(p => p.y),
              type: 'scatter', mode: 'markers', name: 'Reinvest',
              marker: { color: '#14b8a6', size: 9, symbol: 'diamond', line: { color: '#0f766e', width: 1 } },
              yaxis: 'y',
              text: txMarkers.reinvests.map(p => `${p.action}: ${fmt(p.quantity, 4)} @ ${fmt(p.price)}${p.fills > 1 ? ` (${p.fills} fills)` : ''}`),
              hovertemplate: '%{text}<extra></extra>',
            },
            {
              x: txMarkers.buys.map(p => p.d),
              y: txMarkers.buys.map(p => p.y),
              type: 'scatter', mode: 'markers', name: 'Buy',
              marker: { color: '#22c55e', size: 10, symbol: 'triangle-up', line: { color: '#15803d', width: 1 } },
              yaxis: 'y',
              text: txMarkers.buys.map(p => `${p.action}: ${fmt(p.quantity, 4)} @ ${fmt(p.price)}${p.fills > 1 ? ` (${p.fills} fills, avg)` : ''}`),
              hovertemplate: '%{text}<extra></extra>',
            },
            {
              x: txMarkers.sells.map(p => p.d),
              y: txMarkers.sells.map(p => p.y),
              type: 'scatter', mode: 'markers', name: 'Sell',
              marker: { color: '#ef4444', size: 10, symbol: 'triangle-down', line: { color: '#b91c1c', width: 1 } },
              yaxis: 'y',
              text: txMarkers.sells.map(p => `${p.action}: ${fmt(p.quantity, 4)} @ ${fmt(p.price)}${p.fills > 1 ? ` (${p.fills} fills, avg)` : ''}`),
              hovertemplate: '%{text}<extra></extra>',
            },
  ]
  const [showMa, setShowMa] = usePersist('chart_ma_show', true)
  const [showRef, setShowRef] = usePersist('chart_ref_show', true)
  const lg = groupLegends(filterLines(chartTraces, showMa, showRef), isDark, 280)

  return (
    <OverviewPanel
      title="Price History"
      actions={
        <div className="flex items-center gap-3">
          {signal?.ma_trend != null && (
            <span className={`text-xs font-semibold px-2 py-1 rounded ${signal.ma_trend === 'Golden' ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>
              {signal.ma_trend === 'Golden' ? '▲' : '▼'} {String(signal.ma_trend)} Cross
            </span>
          )}
          {trailingStopTriggered != null && (
            <span className={`text-xs font-semibold px-2 py-1 rounded ${trailingStopTriggered ? 'bg-red-50 text-red-600' : 'bg-slate-100 text-slate-500'}`}>
              {trailingStopTriggered ? `🔻 Trailing Stop Triggered (${fmtNum(trailingStopPct, 1)}% off 1Y high${trailingStopSince ? `, since ${fmtDate(trailingStopSince)}` : ''})` : `Trailing Stop OK (${fmtNum(trailingStopPct, 1)}%)`}
            </span>
          )}
          {pctChange != null && !isLoading && (
            <span className={`text-sm font-semibold tabular-nums ${pctChange >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
              {pctChange >= 0 ? '+' : ''}{fmtPctLocal(pctChange)}
            </span>
          )}
          <PeriodSelector value={period} onChange={setPeriod} />
        </div>
      }
    >
      {!isLoading && <SrSummary levels={srLevels} show={showSr} onToggle={setShowSr} fmt={v => fmtNum(v, 4)}
        lead={<LineToggles showMa={showMa} onMa={setShowMa} showRef={showRef} onRef={setShowRef} />} />}
      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div> : (
        <Plot
          data={lg.data}
          layout={{
            height: 280 + lg.extra,
            margin: { t: 10, r: 60, b: 40 + lg.extra, l: 70, autoexpand: false },
            hovermode: 'x unified',
            yaxis: plotAxis(isDark, { tickformat: '.4f', title: 'Price' }),
            yaxis2: { overlaying: 'y', side: 'right', showgrid: false, tickformat: '.2s',
              title: 'Volume', color: isDark ? '#94a3b8' : '#64748b', tickfont: { size: 10 } },
            ...lg.layout,
            bargap: 0.1,
            ...plotLayout(isDark),
          }}
          config={{ displayModeBar: false, responsive: true }}
          style={{ width: '100%' }}
        />
      )}
    </OverviewPanel>
  )
}

function SecuritySetupTab({ security, onSaved }: { security: Record<string, unknown>; onSaved?: () => void }) {
  const qc = useQueryClient()
  const [form, setForm] = useState<Record<string, string>>(() => ({
    ...EMPTY_SECURITY_FORM,
    ...Object.fromEntries(Object.entries(security).map(([k, v]) => [k, v != null ? String(v) : ''])),
  }))
  const [saving, setSaving] = useState(false)
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null)

  // Re-sync form when security data loads (first render may have empty security object)
  const securityRef = React.useRef(security)
  React.useEffect(() => {
    if (security.id && security.id !== securityRef.current.id) {
      securityRef.current = security
      setForm({ ...EMPTY_SECURITY_FORM, ...Object.fromEntries(Object.entries(security).map(([k, v]) => [k, v != null ? String(v) : ''])) })
      setSaveMsg(null)
    }
  }, [security])

  const { data: currencies = [] } = useQuery({ queryKey: ['currencies'], queryFn: getCurrencies })
  const { data: taxRules = [] } = useQuery({ queryKey: ['tax-category-rules'], queryFn: getTaxCategoryRules })
  const { data: issuers = [] } = useQuery({ queryKey: ['issuers'], queryFn: () => getIssuers() })

  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  const handleSave = async () => {
    setSaving(true); setSaveMsg(null)
    try {
      await upsertSecurity({ ...form, id: form.id ? Number(form.id) : undefined, currencies_id: form.currencies_id ? Number(form.currencies_id) : null })
      qc.invalidateQueries({ queryKey: ['securities'] })
      setSaveMsg({ ok: true, text: 'Security saved.' })
      onSaved?.()
    } catch (e) {
      const err = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? (e instanceof Error ? e.message : 'Save failed')
      setSaveMsg({ ok: false, text: String(err) })
    } finally { setSaving(false) }
  }

  return (
    <div className="p-5 max-w-4xl space-y-4">
      <SecurityFormFields form={form} set={set} currencies={currencies as Record<string, unknown>[]} taxRules={taxRules as Record<string, unknown>[]} issuers={issuers as Record<string, unknown>[]} />

      <div className="flex items-center gap-3 pt-2 border-t border-slate-100">
        <Button onClick={handleSave} disabled={saving || !form.name?.trim() || !form.ticker?.trim()}>
          <Save size={14} /> {saving ? 'Saving…' : 'Save Changes'}
        </Button>
        {saveMsg && (
          <span className={`text-xs px-3 py-1.5 rounded ${saveMsg.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>
            {saveMsg.text}
          </span>
        )}
      </div>
    </div>
  )
}

// ── Downloads Tab ─────────────────────────────────────────────────────────────
const PERIODS = ['1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', 'max']

function DownloadsTab({ secId, security }: { secId: number; security: Record<string, unknown> }) {
  const qc = useQueryClient()
  const [period, setPeriod] = useState('1mo')
  const [overwrite, setOverwrite] = useState(false)
  const [status, setStatus] = useState<Record<string, 'running' | 'ok' | 'error'>>({})
  const [messages, setMessages] = useState<Record<string, string>>({})

  const extractError = (e: unknown) =>
    (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ??
    (e instanceof Error ? e.message : 'Error')

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setStatus(s => ({ ...s, [key]: 'running' }))
    setMessages(m => ({ ...m, [key]: '' }))
    try {
      const res = await fn() as { message?: string }
      setStatus(s => ({ ...s, [key]: 'ok' }))
      setMessages(m => ({ ...m, [key]: res?.message ?? 'Done' }))
      qc.invalidateQueries({ queryKey: ['securities'] })
      qc.invalidateQueries({ queryKey: ['price-history', secId] })
      qc.invalidateQueries({ queryKey: ['sec-dividends', secId] })
      qc.invalidateQueries({ queryKey: ['xray'] })
      qc.invalidateQueries({ queryKey: ['portfolio-signals'] })
    } catch (e) {
      setStatus(s => ({ ...s, [key]: 'error' }))
      setMessages(m => ({ ...m, [key]: extractError(e) }))
    }
  }

  const StatusBadge = ({ id }: { id: string }) => {
    const s = status[id]
    if (!s) return null
    if (s === 'running') return <span className="inline-block w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
    if (s === 'ok') return <span className="text-green-600 font-bold">✓</span>
    return <span className="text-red-500 font-bold">✗</span>
  }

  const ActionRow = ({ id, label, onClick }: { id: string; label: string; onClick: () => void }) => (
    <div className="flex items-center gap-3 py-2 border-b border-slate-100 last:border-0">
      <Button size="sm" variant="secondary" onClick={onClick} disabled={status[id] === 'running'}>
        {status[id] === 'running'
          ? <><span className="inline-block w-3 h-3 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" /> Running…</>
          : label}
      </Button>
      <span className="flex items-center gap-1.5 text-xs">
        <StatusBadge id={id} />
        {messages[id] && <span className={status[id] === 'error' ? 'text-red-600' : 'text-slate-500'}>{messages[id]}</span>}
      </span>
    </div>
  )

  const isFund = ['ETF', 'Mutual Fund'].includes(String(security.type ?? ''))
  const isStock = String(security.type ?? '') === 'Stock'
  const isBond = String(security.type ?? '') === 'Bond'
  const hasYahoo = !!(security.yahoo_ticker && String(security.yahoo_ticker).trim())
  const hasTv = !!(security.tv_symbol && String(security.tv_symbol).trim() && security.tv_exchange && String(security.tv_exchange).trim())
  const [downloadAllRunning, setDownloadAllRunning] = useState(false)

  const handleDownloadAll = async () => {
    setDownloadAllRunning(true)
    const jobs: Array<[string, () => Promise<unknown>]> = []
    if (hasYahoo) {
      jobs.push(['yahoo-info', () => downloadYahooInfo(secId)])
      jobs.push(['yahoo-divs', () => downloadYahooDividends(secId)])
      jobs.push(['yahoo-splits', () => downloadStockSplits(secId)])
      if (isFund) jobs.push(['fund-composition', () => downloadFundComposition(secId)])
      if (isStock) jobs.push(['fundamentals', () => downloadFundamentals(secId)])
      jobs.push(['yahoo-px',   () => downloadYahooPrices('max', secId)])
    }
    if (hasTv) {
      jobs.push(['tv-info', () => downloadTvInfo(secId, overwrite)])
      jobs.push(['tv-px',   () => downloadTvPrices('max', secId)])
    }
    jobs.push(['eodhd-isin', () => downloadIsin(secId)])
    if (isFund) jobs.push(['morningstar', () => downloadMorningstar(secId)])    // after the ISIN fetch: it looks the fund up by ISIN
    if (isBond) jobs.push(['solidus', () => downloadSolidusBonds(secId)])
    for (const [key, fn] of jobs) await run(key, fn)
    setDownloadAllRunning(false)
  }

  return (
    <div className="p-5 space-y-6 max-w-2xl">
      <div className="flex flex-wrap gap-4 items-end p-4 bg-slate-50 rounded-lg border border-slate-200">
        <div>
          <label className="text-xs font-medium text-slate-500 block mb-1">Period (for price downloads)</label>
          <select className="rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={period} onChange={e => setPeriod(e.target.value)}>
            {PERIODS.map(p => <option key={p}>{p}</option>)}
          </select>
        </div>
        {hasTv && (
          <label className="flex items-center gap-2 text-sm text-slate-600 cursor-pointer">
            <input type="checkbox" checked={overwrite} onChange={e => setOverwrite(e.target.checked)} className="accent-blue-600" />
            Overwrite existing TradingView data
          </label>
        )}
        {(hasYahoo || hasTv) && (
          <Button variant="primary" disabled={downloadAllRunning} onClick={handleDownloadAll}>
            {downloadAllRunning
              ? <><span className="inline-block w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" /> Downloading…</>
              : 'Download All & Max'}
          </Button>
        )}
      </div>

      {hasYahoo ? (
        <div>
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">Yahoo Finance</p>
          <p className="text-xs text-slate-400 mb-2">Ticker: <span className="font-mono text-slate-600">{String(security.yahoo_ticker)}</span></p>
          <div className="rounded-lg border border-slate-200 bg-white divide-y divide-slate-100 px-4">
            <ActionRow id="yahoo-info" label="Update Security Info" onClick={() => run('yahoo-info', () => downloadYahooInfo(secId))} />
            <ActionRow id="yahoo-divs" label="Download Dividend History" onClick={() => run('yahoo-divs', () => downloadYahooDividends(secId))} />
            <ActionRow id="yahoo-splits" label="Download Split History" onClick={() => run('yahoo-splits', () => downloadStockSplits(secId))} />
            {isFund && <ActionRow id="fund-composition" label="Download Fund Composition (X-Ray)" onClick={() => run('fund-composition', () => downloadFundComposition(secId))} />}
            {isFund && <ActionRow id="fund-countries" label="Download Country Exposure" onClick={() => run('fund-countries', () => downloadCountryExposure(secId))} />}
            {isStock && <ActionRow id="fundamentals" label="Download Fundamentals (F-Score/Z-Score)" onClick={() => run('fundamentals', () => downloadFundamentals(secId))} />}
            <ActionRow id="yahoo-px" label={`Download Prices (${period})`} onClick={() => run('yahoo-px', () => downloadYahooPrices(period, secId))} />
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-400">
          <span className="font-semibold text-slate-500">Yahoo Finance</span> — not configured. Set a <span className="font-mono">Yahoo Ticker</span> on this security to enable these downloads.
        </div>
      )}

      {hasTv ? (
        <div>
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">TradingView</p>
          <p className="text-xs text-slate-400 mb-2">Symbol: <span className="font-mono text-slate-600">{String(security.tv_symbol)}</span> · Exchange: <span className="font-mono text-slate-600">{String(security.tv_exchange)}</span></p>
          <div className="rounded-lg border border-slate-200 bg-white divide-y divide-slate-100 px-4">
            <ActionRow id="tv-info" label={`Update Security Info${overwrite ? ' (overwrite)' : ''}`} onClick={() => run('tv-info', () => downloadTvInfo(secId, overwrite))} />
            <ActionRow id="tv-px" label={`Download Prices (${period})`} onClick={() => run('tv-px', () => downloadTvPrices(period, secId))} />
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-400">
          <span className="font-semibold text-slate-500">TradingView</span> — not configured. Set a <span className="font-mono">TV Symbol</span> and <span className="font-mono">TV Exchange</span> on this security to enable these downloads.
        </div>
      )}

      <div>
        <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">ISIN</p>
        <p className="text-xs text-slate-400 mb-2">Looks up a missing ISIN on TradingView (the listing of this security's TV Symbol and Exchange), then in EODHD's search on the same exchange.</p>
        <div className="rounded-lg border border-slate-200 bg-white divide-y divide-slate-100 px-4">
          <ActionRow id="eodhd-isin" label="Fetch ISIN" onClick={() => run('eodhd-isin', () => downloadIsin(secId))} />
        </div>
      </div>

      {isFund && (
        <div>
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">Morningstar</p>
          <p className="text-xs text-slate-400 mb-2">
            {String(security.isin ?? '').trim()
              ? <>Looks this fund up by its ISIN (<span className="font-mono text-slate-600">{String(security.isin)}</span>): Morningstar Category, Style Box and, for a bond fund, effective duration and maturity. Values you set by hand are kept.</>
              : <>Needs an ISIN — set one on this security or use <span className="font-mono">Fetch ISIN</span> above.</>}
          </p>
          <div className="rounded-lg border border-slate-200 bg-white divide-y divide-slate-100 px-4">
            <ActionRow id="morningstar" label="Download Morningstar Category & Style Box" onClick={() => run('morningstar', () => downloadMorningstar(secId))} />
          </div>
        </div>
      )}

      {isBond && (
        <div>
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">Greek Bonds (Solidus)</p>
          <p className="text-xs text-slate-400 mb-2">
            Matches this security's ISIN (via its Ticker/Yahoo Ticker) against the daily Solidus bond price list. Only Greek government bonds/T-bills are covered.
          </p>
          <div className="rounded-lg border border-slate-200 bg-white divide-y divide-slate-100 px-4">
            <ActionRow id="solidus" label="Download Bond Price (Solidus)" onClick={() => run('solidus', () => downloadSolidusBonds(secId))} />
          </div>
        </div>
      )}
    </div>
  )
}

// ── Composition & Holdings Tab (ETF/Fund only) ─────────────────────────────────
function CompositionSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white">
      <div className="px-4 py-2.5 border-b border-slate-100">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">{title}</p>
      </div>
      <div className="px-4 py-1">{children}</div>
    </div>
  )
}

// field -> DB column name used as the Manual_Overrides JSONB key (must match
// api/routers/securities.py's _OVERRIDABLE_FIELDS mapping exactly).
const OVERRIDABLE_FIELD_COLUMNS: Record<string, string> = {
  fund_family: 'Fund_Family', legal_type: 'Legal_Type',
  category_avg_expense_ratio_pct: 'Category_Avg_Expense_Ratio_Pct',
  total_net_assets: 'Total_Net_Assets', holdings_turnover_pct: 'Holdings_Turnover_Pct',
  bond_duration: 'Bond_Duration', bond_maturity: 'Bond_Maturity',
  equity_pe: 'Equity_PE', equity_pb: 'Equity_PB', equity_ps: 'Equity_PS', equity_pcf: 'Equity_PCF',
  equity_median_market_cap: 'Equity_Median_Market_Cap',
  equity_3yr_earnings_growth_pct: 'Equity_3yr_Earnings_Growth_Pct',
}

// One reusable editable row for any Fund_Composition scalar field lacking its own
// bespoke override (Category/Asset_Class/Expense_Ratio have dedicated UI above/below
// this, with extra semantics beyond a plain value swap). `field` is the snake_case key
// both api.ts's setSecurityFieldOverride and OVERRIDABLE_FIELD_COLUMNS above expect.
// kind 'pct': raw/override values are stored as fractions (like Expense_Ratio_Pct) —
// the input and display both work in percentage points. 'num': no conversion. 'text':
// plain string.
function EditableCompositionField({ secId, field, label, kind, rawValue, composition, decimals = 2, suffix = '', onSaved }: {
  secId: number; field: string; label: string; kind: 'text' | 'num' | 'pct'
  rawValue: unknown; composition: Record<string, unknown> | null; decimals?: number; suffix?: string
  onSaved: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const overrides = (composition?.manual_overrides as Record<string, unknown> | null) ?? null
  const overrideValue = overrides?.[OVERRIDABLE_FIELD_COLUMNS[field]]
  const isOverridden = overrideValue != null

  const toDisplay = (v: unknown) => v == null ? null : (kind === 'pct' ? Number(v) * 100 : Number(v))
  const round = (n: number) => Math.round(n * 10 ** decimals) / 10 ** decimals
  const fmtRawText = (v: unknown) => kind === 'text' ? String(v) : `${fmtNum(round(toDisplay(v) as number), decimals)}${suffix}`

  const inputValue = draft ?? (
    !isOverridden ? '' : kind === 'text' ? String(overrideValue) : String(round(toDisplay(overrideValue) as number))
  )

  const save = async (v: string) => {
    setSaving(true)
    try {
      await setSecurityFieldOverride(secId, field, v.trim() === '' ? null : (kind === 'text' ? v.trim() : Number(v)))
      onSaved()
      setDraft(null)
    } finally { setSaving(false) }
  }

  return (
    <>
      <OverviewRow label={label} value={
        <div className="flex items-center gap-1.5 justify-end">
          <Input
            type={kind === 'text' ? 'text' : 'number'} step={kind === 'text' ? undefined : 'any'}
            placeholder={rawValue != null ? (kind === 'text' ? String(rawValue) : String(round(toDisplay(rawValue) as number))) : '—'}
            className={kind === 'text' ? 'w-36 text-right' : 'w-24 text-right'}
            disabled={saving}
            value={inputValue}
            onChange={e => setDraft(e.target.value)}
            onBlur={e => { if (draft != null) save(e.target.value) }}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
          />
          {kind !== 'text' && suffix && <span className="text-slate-400">{suffix}</span>}
        </div>
      } />
      {isOverridden && (
        <p className="text-xs text-slate-400 pb-1.5 text-right">
          Manually set{rawValue != null ? ` — overrides Yahoo's ${fmtRawText(rawValue)}` : ' (Yahoo reports none)'}.
          {' '}<button className="text-blue-600 hover:underline" disabled={saving} onClick={() => save('')}>Reset to Yahoo</button>
        </p>
      )}
    </>
  )
}

// Canonical bucket keys match what Yahoo itself reports (see
// api/routers/securities.py's matching constants) — a manual entry lines up with a
// fund whose other data still comes from Yahoo, and with what a later real download
// would use if the override is ever cleared.
const SECTOR_WEIGHTING_BUCKETS: [string, string][] = [
  ['realestate', 'Real Estate'], ['technology', 'Technology'], ['healthcare', 'Healthcare'],
  ['financial_services', 'Financial Services'], ['industrials', 'Industrials'],
  ['communication_services', 'Communication Services'], ['consumer_cyclical', 'Consumer Cyclical'],
  ['consumer_defensive', 'Consumer Defensive'], ['energy', 'Energy'], ['basic_materials', 'Basic Materials'],
  ['utilities', 'Utilities'],
  // Bond-fund sectors (issuer type) — a bond fund has no equity-style sector split, so these
  // stand in for it. The Sector Weighting report shows them as their own slices.
  ['government', 'Government'], ['government_related', 'Government Related'], ['corporate', 'Corporate'],
  ['securitized', 'Securitized'], ['cash', 'Cash'], ['other', 'Other'],
]
const BOND_RATING_BUCKETS: [string, string][] = [
  ['aaa', 'AAA'], ['aa', 'AA'], ['a', 'A'], ['bbb', 'BBB'], ['bb', 'BB'], ['b', 'B'],
  ['below_b', 'Below B'], ['us_government', 'US Government'], ['other', 'Other'],
]

// Editor for one of Fund_Composition's two JSONB breakdowns (Sector Weightings or Bond
// Ratings) — a {bucket: fraction} dict rather than a single scalar, so unlike
// EditableCompositionField this edits the whole set of buckets at once (a fixed list
// of rows + one Save), not save-per-field-on-blur. `rawValue` is Yahoo's own breakdown
// (if any); an override, once set, always takes precedence over it in both this view
// and every report that reads the field.
function BreakdownEditor({ secId, field, buckets, rawValue, composition, onSaved }: {
  secId: number; field: 'sector_weightings' | 'bond_ratings'; buckets: [string, string][]
  rawValue: Record<string, number> | null; composition: Record<string, unknown> | null
  onSaved: () => void
}) {
  const overrideKey = field === 'sector_weightings' ? 'Sector_Weightings' : 'Bond_Ratings'
  const overrides = (composition?.manual_overrides as Record<string, unknown> | null) ?? null
  const overrideValue = overrides?.[overrideKey] as Record<string, number> | undefined
  const isOverridden = overrideValue != null
  const effective = overrideValue ?? rawValue ?? {}

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)

  const startEdit = () => {
    const init: Record<string, string> = {}
    for (const [key] of buckets) {
      const v = effective[key]
      init[key] = v != null ? String(Math.round(Number(v) * 100 * 100) / 100) : ''
    }
    setDraft(init)
    setEditing(true)
  }

  const total = Object.values(draft).reduce((sum, v) => sum + (Number(v) || 0), 0)

  const save = async () => {
    setSaving(true)
    try {
      const payload: Record<string, number> = {}
      for (const [key, v] of Object.entries(draft)) if (v.trim() !== '') payload[key] = Number(v)
      await setSecurityBreakdownOverride(secId, field, payload)
      onSaved()
      setEditing(false)
    } finally { setSaving(false) }
  }

  const clearOverride = async () => {
    setSaving(true)
    try {
      await setSecurityBreakdownOverride(secId, field, null)
      onSaved()
    } finally { setSaving(false) }
  }

  if (!editing) {
    const rows = buckets.filter(([key]) => effective[key] != null)
    return (
      <>
        {rows.length === 0
          ? <p className="text-xs text-slate-400 py-1.5">No breakdown yet.</p>
          : rows.sort((a, b) => Number(effective[b[0]]) - Number(effective[a[0]])).map(([key, label]) => (
              <OverviewRow key={key} label={label} value={fmtPct(Number(effective[key]) * 100)} />
            ))}
        <div className="flex items-center justify-between py-1.5">
          <button className="text-xs text-blue-600 hover:underline" onClick={startEdit}>
            {rows.length > 0 ? 'Edit breakdown' : 'Enter breakdown manually'}
          </button>
          {isOverridden && (
            <span className="text-xs text-slate-400">
              Manually set — <button className="text-blue-600 hover:underline" disabled={saving} onClick={clearOverride}>Reset to Yahoo</button>
            </span>
          )}
        </div>
      </>
    )
  }

  return (
    <div className="py-2 space-y-1.5">
      {buckets.map(([key, label]) => (
        <div key={key} className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-500">{label}</span>
          <div className="flex items-center gap-1">
            <Input type="number" step="any" className="w-20 text-right" disabled={saving}
              value={draft[key] ?? ''}
              onChange={e => setDraft(d => ({ ...d, [key]: e.target.value }))} />
            <span className="text-slate-400 text-xs">%</span>
          </div>
        </div>
      ))}
      <div className="flex items-center justify-between pt-1.5 mt-1 border-t border-slate-100">
        <span className={`text-xs ${Math.abs(total - 100) > 1 ? 'text-amber-600' : 'text-slate-400'}`}>Total: {total.toFixed(1)}%</span>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" disabled={saving} onClick={() => setEditing(false)}>Cancel</Button>
          <Button size="sm" disabled={saving} onClick={save}>Save</Button>
        </div>
      </div>
    </div>
  )
}

// Cash / stocks / bonds / preferred / convertible / other, as Yahoo reports them — editable, for a fund whose mix is missing or wrong.
// Saved into the same columns the reports read; a mark in Manual_Overrides keeps the Yahoo download from overwriting it.
const ASSET_MIX_KEYS = ['cash', 'stock', 'bond', 'preferred', 'convertible', 'other']
function AssetMixEditor({ secId, mix, composition, onSaved }: {
  secId: number; mix: [string, unknown][]; composition: Record<string, unknown> | null; onSaved: () => void
}) {
  const isManual = Boolean((composition?.manual_overrides as Record<string, unknown> | null)?.Asset_Mix)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const present = mix.some(([, v]) => v != null)
  const total = draft.reduce((s, v) => s + (Number(v) || 0), 0)

  const startEdit = () => {
    setDraft(mix.map(([, v]) => v != null ? String(Math.round(Number(v) * 100 * 100) / 100) : ''))
    setError('')
    setEditing(true)
  }
  const save = async () => {
    setSaving(true); setError('')
    try {
      const payload: Record<string, number> = {}
      ASSET_MIX_KEYS.forEach((k, i) => { payload[k] = Number(draft[i]) || 0 })
      await setSecurityAssetMixOverride(secId, payload)
      onSaved(); setEditing(false)
    } catch (e) { setError(extractHoldingError(e)) } finally { setSaving(false) }
  }
  const reset = async () => {
    if (!confirm("Remove the asset mix you entered and fetch Yahoo's again?")) return
    setSaving(true); setError('')
    try {
      await setSecurityAssetMixOverride(secId, null)
      await downloadFundComposition(secId)
      onSaved()
    } catch (e) { setError(extractHoldingError(e)) } finally { setSaving(false) }
  }

  if (!editing) {
    return (
      <>
        {!present
          ? <p className="text-xs text-slate-400 py-1.5">No asset mix yet.</p>
          : mix.filter(([, v]) => v != null).map(([label, v]) => <OverviewRow key={label} label={label} value={fmtPct(Number(v) * 100)} />)}
        <div className="flex items-center justify-between py-1.5">
          <button className="text-xs text-blue-600 hover:underline" onClick={startEdit}>{present ? 'Edit asset mix' : 'Enter asset mix manually'}</button>
          {isManual && (
            <span className="text-xs text-slate-400">
              Manually set — <button className="text-blue-600 hover:underline" disabled={saving} onClick={reset}>Reset to Yahoo</button>
            </span>
          )}
        </div>
        {error && <p className="text-xs text-red-600 pb-1.5">{error}</p>}
      </>
    )
  }
  return (
    <div className="py-2 space-y-1.5">
      {mix.map(([label], i) => (
        <div key={label} className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-500">{label}</span>
          <div className="flex items-center gap-1">
            <Input type="number" step="any" min={0} max={100} className="w-20 text-right" disabled={saving}
              value={draft[i] ?? ''} onChange={e => setDraft(d => d.map((x, j) => j === i ? e.target.value : x))} />
            <span className="text-slate-400 text-xs">%</span>
          </div>
        </div>
      ))}
      <div className="flex items-center justify-between pt-1.5 mt-1 border-t border-slate-100">
        <span className={`text-xs ${Math.abs(total - 100) > 0.5 ? 'text-amber-600' : 'text-slate-400'}`}>Total: {total.toFixed(1)}% (must be 100)</span>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" disabled={saving} onClick={() => setEditing(false)}>Cancel</Button>
          <Button size="sm" disabled={saving || Math.abs(total - 100) > 0.5} onClick={save}>Save</Button>
        </div>
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
      <p className="text-xs text-slate-400">Your mix is kept when Yahoo is downloaded again; use Reset to Yahoo to go back.</p>
    </div>
  )
}

const extractHoldingError = (e: unknown) =>
  (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? (e instanceof Error ? e.message : 'Save failed')

type HoldingDraft = { symbol: string; holding_name: string; weight_pct: string }
const emptyHoldingDraft: HoldingDraft = { symbol: '', holding_name: '', weight_pct: '' }
const holdingWeightDisplay = (h: Record<string, unknown>) => String(Math.round(Number(h.weight_pct) * 100 * 100) / 100)

// Symbol -> registered Security, keyed the same way the backend already links a fund
// constituent back to a Security (Yahoo_Ticker match — see get_security_fund_composition
// and X-Ray Stock Overlap's identical fund_constituents CTE). Built client-side from the
// securities list already cached under ['securities'] elsewhere on this page, so typing
// a symbol that matches one shows the link instantly, before any save round-trip.
type SecurityMatch = { id: number; name: string }
function useSecurityByYahooTicker(): Map<string, SecurityMatch> {
  const { data = [] } = useQuery({ queryKey: ['securities'], queryFn: () => getSecurities() })
  return useMemo(() => {
    const m = new Map<string, SecurityMatch>()
    for (const s of data as Record<string, unknown>[]) {
      const t = String(s.yahoo_ticker ?? '').trim().toUpperCase()
      if (t) m.set(t, { id: Number(s.id), name: String(s.name ?? '') })
    }
    return m
  }, [data])
}

// One row of the Top Holdings table — Symbol/Weight are plain inputs, always live (no
// separate "click to edit" step): change a value and tab/click away and it saves, same
// save-on-blur feel as EditableCompositionField elsewhere on this tab. Local drafts so
// each cell is independently editable without re-rendering the whole table on every
// keystroke; a blur only calls the API when something actually changed from what's
// already saved, so tabbing through untouched cells is free. Name is only free-text
// when Symbol doesn't match a Security already in the database — when it does, Name is
// that security's own (always-current) name, shown as a link to its page instead of a
// second, independently-editable copy that could drift out of sync with it.
function TopHoldingRow({ secId, index, holding, bySymbol, onSaved, onDelete }: {
  secId: number; index: number; holding: Record<string, unknown>; bySymbol: Map<string, SecurityMatch>
  onSaved: () => void; onDelete: (id: number) => void
}) {
  const navigate = useNavigate()
  const id = Number(holding.id)
  const [symbol, setSymbol] = useState(String(holding.symbol ?? ''))
  const [name, setName] = useState(String(holding.holding_name ?? ''))
  const [weight, setWeight] = useState(holdingWeightDisplay(holding))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const match = bySymbol.get(symbol.trim().toUpperCase())

  const original = { symbol: String(holding.symbol ?? ''), name: String(holding.holding_name ?? ''), weight: holdingWeightDisplay(holding) }
  const dirty = symbol !== original.symbol || name !== original.name || weight !== original.weight

  const save = async () => {
    if (!dirty) return
    if (!symbol.trim() || weight.trim() === '') { setError('Symbol and weight are required'); setSymbol(original.symbol); setWeight(original.weight); return }
    setSaving(true); setError(null)
    try {
      const effectiveName = match ? match.name : (name.trim() || null)
      await updateSecurityTopHolding(secId, id, { symbol: symbol.trim(), holding_name: effectiveName, weight_pct: Number(weight) })
      if (match) setName(match.name)
      onSaved()
    } catch (e) { setError(extractHoldingError(e)) }
    finally { setSaving(false) }
  }

  return (
    <>
      <tr className={error ? '' : 'border-b border-slate-50 last:border-0'}>
        <td className="py-1 pr-2 text-slate-400">{index + 1}</td>
        <td className="py-1 pr-2">
          <Input value={symbol} onChange={e => setSymbol(e.target.value)} onBlur={save} disabled={saving} className="w-20 font-mono" />
        </td>
        <td className="py-1 pr-2">
          {match ? (
            <button className="text-blue-600 hover:underline text-left" onClick={() => navigate(`/securities/${match.id}`)}>{match.name}</button>
          ) : (
            <Input value={name} onChange={e => setName(e.target.value)} onBlur={save} disabled={saving} placeholder="Name (not in your Securities database)" />
          )}
        </td>
        <td className="py-1 pr-2">
          <div className="flex items-center justify-end gap-1">
            <Input type="number" step="any" value={weight} onChange={e => setWeight(e.target.value)} onBlur={save}
              onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
              disabled={saving} className="w-16 text-right" />
            <span className="text-slate-400">%</span>
          </div>
        </td>
        <td className="py-1 whitespace-nowrap text-right">
          {holding.source === 'manual' && <span className="text-[10px] text-slate-400 mr-1.5">manual</span>}
          <button className="text-red-400 hover:text-red-600 p-0.5" disabled={saving} onClick={() => onDelete(id)}><Trash2 size={12} /></button>
        </td>
      </tr>
      {error && (
        <tr className="border-b border-slate-50 last:border-0">
          <td></td>
          <td colSpan={4} className="pb-1 text-red-600">{error}</td>
        </tr>
      )}
    </>
  )
}

// Full CRUD table for Fund_Top_Holdings — Yahoo caps its own top_holdings at ~10, so
// this is the only way to track further down a fund's constituents (or fix one Yahoo
// got wrong). Editing or adding a row always marks it Source='manual', which protects
// it from a future "Download Fund Composition" re-run (see add/update endpoints'
// docstrings in api/routers/securities.py for the rank-collision-avoidance mechanics).
function TopHoldingsEditor({ secId, holdings, onSaved }: {
  secId: number; holdings: Record<string, unknown>[]; onSaved: () => void
}) {
  const bySymbol = useSecurityByYahooTicker()
  const [adding, setAdding] = useState(false)
  const [addDraft, setAddDraft] = useState<HoldingDraft>(emptyHoldingDraft)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const addMatch = bySymbol.get(addDraft.symbol.trim().toUpperCase())

  const remove = async (id: number) => {
    if (!confirm('Remove this holding?')) return
    setSaving(true); setError(null)
    try {
      await deleteSecurityTopHolding(secId, id)
      onSaved()
    } catch (e) { setError(extractHoldingError(e)) }
    finally { setSaving(false) }
  }

  const saveAdd = async () => {
    if (!addDraft.symbol.trim() || addDraft.weight_pct.trim() === '') { setError('Symbol and weight are required'); return }
    setSaving(true); setError(null)
    try {
      const effectiveName = addMatch ? addMatch.name : (addDraft.holding_name.trim() || null)
      await addSecurityTopHolding(secId, { symbol: addDraft.symbol.trim(), holding_name: effectiveName, weight_pct: Number(addDraft.weight_pct) })
      onSaved()
      setAddDraft(emptyHoldingDraft)
      setAdding(false)
    } catch (e) { setError(extractHoldingError(e)) }
    finally { setSaving(false) }
  }

  return (
    <div className="-mx-4">
      <div className="overflow-x-auto px-4">
        <table className="w-full text-xs">
          <thead><tr className="text-slate-500 border-b border-slate-100">
            <th className="text-left py-1.5 pr-2">#</th>
            <th className="text-left py-1.5 pr-2">Symbol</th>
            <th className="text-left py-1.5 pr-2">Name</th>
            <th className="text-right py-1.5 pr-2">Weight</th>
            <th className="py-1.5"></th>
          </tr></thead>
          <tbody>
            {holdings.length === 0 && <tr><td colSpan={5} className="py-4 text-center text-slate-400">No holdings yet.</td></tr>}
            {holdings.map((h, i) => (
              <TopHoldingRow key={Number(h.id)} secId={secId} index={i} holding={h} bySymbol={bySymbol} onSaved={onSaved} onDelete={remove} />
            ))}
          </tbody>
        </table>
      </div>
      {error && <p className="text-xs text-red-600 px-4 pt-2">{error}</p>}
      {adding ? (
        <div className="flex items-center gap-2 px-4 pt-2">
          <Input value={addDraft.symbol} onChange={e => setAddDraft(d => ({ ...d, symbol: e.target.value }))} placeholder="Symbol" className="w-20 font-mono" disabled={saving} />
          {addMatch ? (
            <span className="flex-1 text-blue-600 text-xs truncate" title="Linked to this security — its own name is used, not editable here">{addMatch.name}</span>
          ) : (
            <Input value={addDraft.holding_name} onChange={e => setAddDraft(d => ({ ...d, holding_name: e.target.value }))} placeholder="Name (optional)" className="flex-1" disabled={saving} />
          )}
          <Input type="number" step="any" value={addDraft.weight_pct} onChange={e => setAddDraft(d => ({ ...d, weight_pct: e.target.value }))} placeholder="Weight %" className="w-20 text-right" disabled={saving} />
          <Button size="sm" disabled={saving} onClick={saveAdd}>Add</Button>
          <Button size="sm" variant="secondary" disabled={saving} onClick={() => { setAdding(false); setAddDraft(emptyHoldingDraft); setError(null) }}>Cancel</Button>
        </div>
      ) : (
        <div className="px-4 pt-2">
          <button className="text-xs text-blue-600 hover:underline" onClick={() => setAdding(true)}>+ Add Holding</button>
        </div>
      )}
    </div>
  )
}

// A fund's own breakdown by country — the share of the fund per kind of holding and country, typed or
// pasted from the provider's page. Reports → Inv. Portfolio → Country Exposure spreads the fund's value over it.
const COUNTRY_KINDS = ['Stocks', 'Government Bonds', 'Corporate Bonds', 'Other']
function CountryExposureEditor({ secId }: { secId: number }) {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({ queryKey: ['fund-country', secId], queryFn: () => getFundCountryExposure(secId) })
  const { data: countryList = [] } = useQuery({ queryKey: ['country-list'], queryFn: getCountryList, staleTime: Infinity })
  const [editing, setEditing] = useState(false)
  const [rows, setRows] = useState<FundCountryRow[]>([])
  const [paste, setPaste] = useState('')
  const [pasteKind, setPasteKind] = useState('Stocks')
  const [source, setSource] = useState('')
  const [asOf, setAsOf] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const guessKind = () => {
    const mix = data?.asset_mix
    if ((mix?.bond ?? 0) >= 0.7) return /gov|treasur|sovereign/i.test(String(mix?.category ?? '')) ? 'Government Bonds' : 'Corporate Bonds'
    return 'Stocks'
  }
  const startEdit = () => {
    setRows((data?.rows ?? []).map(r => ({ kind: r.kind, country: r.country, weight_pct: r.weight_pct })))
    setSource(data?.source ?? ''); setAsOf(data?.as_of ?? ''); setPaste(''); setPasteKind(guessKind()); setMsg(null); setEditing(true)
  }
  const total = rows.reduce((s, r) => s + (Number(r.weight_pct) || 0), 0)

  const addPasted = async () => {
    setMsg(null)
    try {
      const res = await parseCountryText(paste)
      setRows(prev => {
        const next = [...prev]
        for (const p of res.rows) {
          const i = next.findIndex(r => r.kind === pasteKind && r.country === p.country)
          if (i >= 0) next[i] = { ...next[i], weight_pct: p.weight_pct }; else next.push({ kind: pasteKind, country: p.country, weight_pct: p.weight_pct })
        }
        return next
      })
      setPaste('')
      if (res.unrecognised.length) setMsg({ ok: false, text: `Not recognised (skipped): ${res.unrecognised.join(' · ')}` })
    } catch { setMsg({ ok: false, text: 'Could not read that text.' }) }
  }
  const save = async () => {
    setSaving(true); setMsg(null)
    try {
      await saveFundCountryExposure(secId, { rows, source, as_of: asOf })
      await qc.invalidateQueries({ queryKey: ['fund-country', secId] })
      qc.invalidateQueries({ queryKey: ['xray', 'country-exposure'] })
      setEditing(false)
    } catch (e) {
      setMsg({ ok: false, text: (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Could not save.' })
    } finally { setSaving(false) }
  }
  const clear = async () => {
    if (!confirm('Remove this fund\'s country breakdown?')) return
    await clearFundCountryExposure(secId)
    await qc.invalidateQueries({ queryKey: ['fund-country', secId] })
    qc.invalidateQueries({ queryKey: ['xray', 'country-exposure'] })
  }
  const sel = 'rounded border border-slate-300 px-2 py-1 text-sm'

  // Where this fund's rows are refreshed from automatically (monthly job + the Update button).
  const { data: srcCfg } = useQuery({ queryKey: ['fund-country-source', secId], queryFn: () => getFundCountrySource(secId) })
  const [srcOpen, setSrcOpen] = useState(false)
  const [srcUrl, setSrcUrl] = useState('')
  const [updating, setUpdating] = useState(false)
  const [updMsg, setUpdMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const providerLabel = (p: string | null | undefined) => p === 'ishares' ? 'iShares daily holdings' : p === 'vanguard' ? 'Vanguard market allocation' : p === 'invesco' ? 'Invesco fund data' : p === 'vaneck' ? 'VanEck fund data' : p === 'file' ? 'a holdings file' : p === 'index' ? 'the index definition (single-country index)' : 'justETF (top countries only)'
  const refreshAll = async () => {
    await qc.invalidateQueries({ queryKey: ['fund-country', secId] })
    qc.invalidateQueries({ queryKey: ['xray', 'country-exposure'] })
  }
  const updateNow = async (force: boolean) => {
    setUpdating(true); setUpdMsg(null)
    try {
      const r = await downloadCountryExposure(secId, force)
      setUpdMsg({ ok: r.ok, text: r.message })
      await refreshAll()
    } catch (e) {
      setUpdMsg({ ok: false, text: (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Update failed.' })
    } finally { setUpdating(false) }
  }
  const saveSource = async () => {
    try {
      await setFundCountrySource(secId, { url: srcUrl, kind: srcCfg?.kind ?? null })
      await qc.invalidateQueries({ queryKey: ['fund-country-source', secId] })
      setSrcOpen(false); setUpdMsg(null)
    } catch (e) {
      setUpdMsg({ ok: false, text: (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Could not save the source.' })
    }
  }
  const autoPanel = (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 space-y-1.5 text-xs text-slate-500">
      <p>
        {data?.origin === 'manual'
          ? <>Entered by hand — automatic updates leave it alone.</>
          : data?.origin === 'index'
            ? <>Set from the fund's index definition (a single-country index) — it doesn't change, so it isn't refreshed.</>
            : data?.origin
            ? <>Updated automatically from <strong>{providerLabel(data.origin)}</strong> (monthly).</>
            : <>Not updated automatically yet.</>}
        {' '}Source: <strong>{srcCfg?.url ? providerLabel(srcCfg.provider) : 'justETF by ISIN (top countries only)'}</strong>
        {srcCfg?.url && <span className="font-mono break-all"> · {srcCfg.url}</span>}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="text-blue-600 hover:underline disabled:opacity-50" disabled={updating} onClick={() => updateNow(data?.origin === 'manual' ? window.confirm('Replace the rows you entered by hand with the provider\'s data?') : false)}>
          {updating ? 'Updating…' : 'Update now'}
        </button>
        <button type="button" className="text-blue-600 hover:underline" onClick={() => { setSrcUrl(srcCfg?.url ?? ''); setSrcOpen(o => !o) }}>Change source…</button>
      </div>
      {srcOpen && (
        <div className="space-y-1.5 pt-1">
          <input className={`${sel} w-full font-mono`} value={srcUrl} onChange={e => setSrcUrl(e.target.value)}
            placeholder="iShares / Vanguard product page, or a direct link to a CSV/XLSX holdings file (SPDR, Xtrackers, Amundi, VanEck …) — empty = justETF by ISIN" />
          <div className="flex gap-2"><Button size="sm" onClick={saveSource}>Save source</Button><Button size="sm" variant="secondary" onClick={() => setSrcOpen(false)}>Cancel</Button></div>
        </div>
      )}
      {updMsg && <p className={updMsg.ok ? 'text-green-700' : 'text-red-600'}>{updMsg.text}</p>}
    </div>
  )

  if (isLoading) return <div className="py-3"><Spinner /></div>
  if (!editing) {
    const rs = data?.rows ?? []
    return (
      <div className="py-2 space-y-2">
        {rs.length === 0 ? (
          data?.commodity
            ? <p className="text-sm text-slate-500">Commodity fund — no country applies. Reports → Inv. Portfolio → Country Exposure counts it under Commodities (“Not country-specific”), so there is nothing to download or enter.</p>
            : <p className="text-sm text-slate-500">No country breakdown yet — Reports → Inv. Portfolio → Country Exposure shows this fund under “No country data”.</p>
        ) : (
          <table className="w-full text-sm">
            <thead><tr className="text-xs text-slate-400 uppercase tracking-wide"><th className="text-left py-1">Country</th><th className="text-left py-1">Kind</th><th className="text-right py-1">% of fund</th></tr></thead>
            <tbody>
              {rs.map(r => (
                <tr key={`${r.kind}|${r.country}`} className="border-t border-slate-100">
                  <td className="py-1">{r.name ?? r.country}</td><td className="py-1 text-slate-500">{r.kind}</td>
                  <td className="py-1 text-right tabular-nums">{r.weight_pct.toFixed(2)}%</td>
                </tr>
              ))}
              <tr className="border-t border-slate-200 font-medium"><td className="py-1" colSpan={2}>Total{data?.total_pct != null && data.total_pct < 99.995 ? ` (${(100 - data.total_pct).toFixed(2)}% not broken down)` : ''}</td><td className="py-1 text-right tabular-nums">{(data?.total_pct ?? 0).toFixed(2)}%</td></tr>
            </tbody>
          </table>
        )}
        {rs.length > 0 && (data?.source || data?.as_of) && <p className="text-xs text-slate-400">{data?.source}{data?.source && data?.as_of ? ' · ' : ''}{data?.as_of ? `as of ${data.as_of}` : ''}</p>}
        {!(data?.commodity && rs.length === 0) && autoPanel}
        <div className="flex gap-3">
          <button type="button" className="text-xs text-blue-600 hover:underline" onClick={startEdit}>{rs.length ? 'Edit' : 'Add country breakdown'}</button>
          {rs.length > 0 && <button type="button" className="text-xs text-red-600 hover:underline" onClick={clear}>Remove</button>}
        </div>
      </div>
    )
  }
  return (
    <div className="py-2 space-y-3">
      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2">
        <p className="text-xs text-slate-500">Paste the provider's country table — one country and its weight per line, e.g. “France 40.8” or “Italy;34” — choose what kind of holdings it describes, and add it. Repeat for another kind (a fund with both government and corporate bonds).</p>
        <textarea className="w-full rounded border border-slate-300 px-2 py-1 text-sm font-mono" rows={4} value={paste} onChange={e => setPaste(e.target.value)} placeholder={'France\t40.8\nItaly\t34.0\nGermany\t12.5'} />
        <div className="flex items-center gap-2">
          <select className={sel} value={pasteKind} onChange={e => setPasteKind(e.target.value)}>{COUNTRY_KINDS.map(k => <option key={k}>{k}</option>)}</select>
          <Button size="sm" variant="secondary" onClick={addPasted} disabled={!paste.trim()}>Add rows</Button>
        </div>
      </div>
      <table className="w-full text-sm">
        <thead><tr className="text-xs text-slate-400 uppercase tracking-wide"><th className="text-left py-1">Country</th><th className="text-left py-1">Kind</th><th className="text-right py-1">% of fund</th><th /></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-slate-100">
              <td className="py-1 pr-2">
                <select className={`${sel} w-full`} value={r.country} onChange={e => setRows(rows.map((x, j) => j === i ? { ...x, country: e.target.value } : x))}>
                  {countryList.map(c => <option key={c.code} value={c.code}>{c.name}</option>)}
                </select>
              </td>
              <td className="py-1 pr-2">
                <select className={sel} value={r.kind} onChange={e => setRows(rows.map((x, j) => j === i ? { ...x, kind: e.target.value } : x))}>{COUNTRY_KINDS.map(k => <option key={k}>{k}</option>)}</select>
              </td>
              <td className="py-1 pr-2 text-right"><input type="number" step="0.01" min="0" max="100" className={`${sel} w-24 text-right`} value={r.weight_pct}
                onChange={e => setRows(rows.map((x, j) => j === i ? { ...x, weight_pct: Number(e.target.value) } : x))} /></td>
              <td className="py-1"><button type="button" className="text-slate-400 hover:text-red-600" onClick={() => setRows(rows.filter((_, j) => j !== i))}>✕</button></td>
            </tr>
          ))}
          <tr className="border-t border-slate-200 font-medium">
            <td className="py-1" colSpan={2}>Total <span className={total > 100.005 ? 'text-red-600 font-normal' : 'text-slate-400 font-normal'}>{total > 100.005 ? '(over 100%)' : total < 99.995 && total > 0 ? `(${(100 - total).toFixed(2)}% will show as not broken down)` : ''}</span></td>
            <td className="py-1 text-right tabular-nums">{total.toFixed(2)}%</td><td />
          </tr>
        </tbody>
      </table>
      <div className="flex flex-wrap items-center gap-3">
        <input className={`${sel} w-64`} placeholder="Source (e.g. iShares factsheet)" value={source} onChange={e => setSource(e.target.value)} />
        <label className="text-xs text-slate-500">As of <DateInput type="date" className={sel} value={asOf} onChange={e => setAsOf(e.target.value)} /></label>
      </div>
      {msg && <p className={`text-xs ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</p>}
      <div className="flex gap-2">
        <Button size="sm" onClick={save} disabled={saving}>Save</Button>
        <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </div>
  )
}

// A fund's own breakdown by currency (what its holdings are denominated in). iShares funds download it with the
// country breakdown; for others it is derived (stocks by country, bonds in the fund's currency) unless typed in here.
function CurrencyExposureEditor({ secId }: { secId: number }) {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({ queryKey: ['fund-currency', secId], queryFn: () => getFundCurrencyExposure(secId) })
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const done = async () => {
    await qc.invalidateQueries({ queryKey: ['fund-currency', secId] })
    qc.invalidateQueries({ queryKey: ['xray', 'currency-exposure'] })
  }
  const start = () => { setText((data?.rows ?? []).map(r => `${r.currency}\t${r.weight_pct}`).join('\n')); setMsg(null); setEditing(true) }
  const save = async () => {
    const rows: { currency: string; weight_pct: number }[] = []
    for (const line of text.split(/\r?\n/)) {
      const m = line.trim().match(/^([A-Za-z]{3})[\s:;,\t]+(-?\d+(?:[.,]\d+)?)\s*%?$/)
      if (line.trim() && !m) { setMsg(`Not understood: “${line.trim()}” — write a currency code and a weight, e.g. USD 62.5`); return }
      if (m) rows.push({ currency: m[1].toUpperCase(), weight_pct: Number(m[2].replace(',', '.')) })
    }
    try {
      await saveFundCurrencyExposure(secId, { rows, source: 'entered by hand', as_of: new Date().toISOString().slice(0, 10) })
      await done(); setEditing(false)
    } catch (e) { setMsg((e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Could not save.') }
  }
  if (isLoading) return <div className="py-3"><Spinner /></div>
  const rs = data?.rows ?? []
  if (editing) return (
    <div className="py-2 space-y-2">
      <p className="text-xs text-slate-500">One currency and its share of the fund per line (“USD 62.5”). A hedged share class is simply 100% its own currency.</p>
      <textarea className="w-full rounded border border-slate-300 px-2 py-1 text-sm font-mono" rows={5} value={text} onChange={e => setText(e.target.value)} placeholder={'USD\t62.5\nEUR\t20\nJPY\t5.5'} />
      {msg && <p className="text-xs text-red-600">{msg}</p>}
      <div className="flex gap-2"><Button size="sm" onClick={save}>Save</Button><Button size="sm" variant="secondary" onClick={() => setEditing(false)}>Cancel</Button></div>
    </div>
  )
  return (
    <div className="py-2 space-y-2">
      {rs.length === 0
        ? <p className="text-sm text-slate-500">None stored — the Currency Exposure report derives it from the country breakdown (stocks by each country's currency, bonds in the fund's own currency).</p>
        : (
          <table className="w-full text-sm">
            <tbody>
              {rs.map(r => <tr key={r.currency} className="border-t border-slate-100"><td className="py-1">{r.currency}</td><td className="py-1 text-right tabular-nums">{r.weight_pct.toFixed(2)}%</td></tr>)}
              <tr className="border-t border-slate-200 font-medium"><td className="py-1">Total</td><td className="py-1 text-right tabular-nums">{data?.total_pct.toFixed(2)}%</td></tr>
            </tbody>
          </table>
        )}
      {rs.length > 0 && <p className="text-xs text-slate-400">{data?.source}{data?.as_of ? ` · as of ${data.as_of}` : ''}{data?.origin === 'manual' ? ' · entered by hand (kept on updates)' : ' · updated automatically'}</p>}
      <div className="flex gap-3">
        <button type="button" className="text-xs text-blue-600 hover:underline" onClick={start}>{rs.length ? 'Edit' : 'Enter currencies'}</button>
        {rs.length > 0 && <button type="button" className="text-xs text-red-600 hover:underline" onClick={async () => { if (confirm('Remove the stored currency breakdown?')) { await clearFundCurrencyExposure(secId); await done() } }}>Remove</button>}
      </div>
    </div>
  )
}

function CompositionHoldingsTab({ secId }: { secId: number }) {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: ['sec-fund-composition', secId],
    queryFn: () => getSecurityFundComposition(secId),
  })
  const composition = (data as { composition: Record<string, unknown> | null; top_holdings: Record<string, unknown>[] } | undefined)?.composition ?? null
  const topHoldings = (data as { top_holdings: Record<string, unknown>[] } | undefined)?.top_holdings ?? []
  const refetchComposition = () => {
    qc.invalidateQueries({ queryKey: ['sec-fund-composition', secId] })
    qc.invalidateQueries({ queryKey: ['xray'] })
  }

  const [saving, setSaving] = useState(false)
  const handleCategoryChange = async (value: string) => {
    setSaving(true)
    try {
      await setSecurityCategoryOverride(secId, value || null)
      qc.invalidateQueries({ queryKey: ['sec-fund-composition', secId] })
      qc.invalidateQueries({ queryKey: ['xray'] })
    } finally { setSaving(false) }
  }
  const [savingMsCategory, setSavingMsCategory] = useState(false)
  const handleMsCategorySave = async (value: string) => {
    setSavingMsCategory(true)
    try {
      await setSecurityMorningstarCategory(secId, value.trim() || null)
      qc.invalidateQueries({ queryKey: ['sec-fund-composition', secId] })
      qc.invalidateQueries({ queryKey: ['xray'] })
    } finally { setSavingMsCategory(false) }
  }
  const [savingAssetClass, setSavingAssetClass] = useState(false)
  const handleAssetClassChange = async (value: string) => {
    setSavingAssetClass(true)
    try {
      await setSecurityAssetClassOverride(secId, value || null)
      qc.invalidateQueries({ queryKey: ['sec-fund-composition', secId] })
      qc.invalidateQueries({ queryKey: ['xray'] })
    } finally { setSavingAssetClass(false) }
  }

  const [savingExpenseRatio, setSavingExpenseRatio] = useState(false)
  const [expenseRatioDraft, setExpenseRatioDraft] = useState<string | null>(null)
  const handleExpenseRatioSave = async (value: string) => {
    setSavingExpenseRatio(true)
    try {
      await setSecurityExpenseRatioOverride(secId, value.trim() === '' ? null : Number(value))
      qc.invalidateQueries({ queryKey: ['sec-fund-composition', secId] })
      qc.invalidateQueries({ queryKey: ['xray'] })
      setExpenseRatioDraft(null)
    } finally { setSavingExpenseRatio(false) }
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  const assetMix: [string, unknown][] = [
    ['Cash', composition?.asset_cash_pct], ['Stocks', composition?.asset_stock_pct], ['Bonds', composition?.asset_bond_pct],
    ['Preferred', composition?.asset_preferred_pct], ['Convertible', composition?.asset_convertible_pct], ['Other', composition?.asset_other_pct],
  ]
  const sectorWeightings = (composition?.sector_weightings as Record<string, number> | null) ?? null
  const bondRatings = (composition?.bond_ratings as Record<string, number> | null) ?? null

  return (
    <div className="p-5 space-y-4 max-w-4xl">
      <CompositionSection title="Morningstar">
        <OverviewRow label="Morningstar Style Box" value={
          <select
            className="rounded-md border border-slate-300 px-2 py-1 text-xs"
            value={String(composition?.category_override ?? '')}
            disabled={saving}
            onChange={e => handleCategoryChange(e.target.value)}
          >
            <option value="">— {composition?.morningstar_style_box ? String(composition.morningstar_style_box) : composition?.category_name ? String(composition.category_name) : 'N/A (no Style Box)'} —</option>
            {STYLE_BOX_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        } />
        {composition && Boolean(composition.category_override) && (
          <p className="text-xs text-slate-400 pb-1.5">Set by hand — used in Portfolio Analysis's Style Box instead of Morningstar's ({composition.morningstar_style_box ? String(composition.morningstar_style_box) : 'none on file'}). Pick the first entry to go back to Morningstar's.</p>
        )}
        <OverviewRow label="Morningstar Category" value={
          <input
            key={String(composition?.morningstar_category_override ?? '')}
            className="rounded-md border border-slate-300 px-2 py-1 text-xs w-72"
            defaultValue={String(composition?.morningstar_category_override ?? '')}
            placeholder={composition?.morningstar_category ? String(composition.morningstar_category) : composition?.category_name ? String(composition.category_name) : 'N/A — type one to set it by hand'}
            disabled={savingMsCategory}
            onBlur={e => { if (e.target.value.trim() !== String(composition?.morningstar_category_override ?? '')) handleMsCategorySave(e.target.value) }}
          />
        } />
        <p className="text-xs text-slate-400 pb-1.5">
          {composition?.morningstar_updated ? `Fetched from Morningstar ${String(composition.morningstar_updated).slice(0, 10)} (monthly job or Market Data → Downloads). ` : 'Fetched from Morningstar by ISIN (monthly job or Market Data → Downloads). '}
          {composition?.morningstar_portfolio_date ? `Morningstar's portfolio is from ${String(composition.morningstar_portfolio_date).slice(0, 10)}; it fills in an Asset Mix or Sector Weightings Yahoo lacks. ` : ''}The Style Box is worked out from the fund's holdings — size and style for equity funds, credit quality and duration for bond funds; cash and commodity funds have a Category only. Leave the category blank to use Morningstar's.
        </p>
      </CompositionSection>

      <CompositionSection title="Asset Allocation Class">
        <OverviewRow label="Portfolio Analysis Asset Class Override" value={
          <select
            className="rounded-md border border-slate-300 px-2 py-1 text-xs"
            value={String(composition?.asset_class_override ?? '')}
            disabled={savingAssetClass}
            onChange={e => handleAssetClassChange(e.target.value)}
          >
            <option value="">— auto (split by Yahoo's asset mix) —</option>
            {ASSET_CLASS_OVERRIDE_OPTIONS.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        } />
        {composition && Boolean(composition.asset_class_override) && (
          <p className="text-xs text-slate-400 pb-1.5">Manually set — routes this fund's whole value to "{String(composition.asset_class_override)}" in Portfolio Analysis's Asset Allocation, instead of splitting it across Yahoo's stock/bond/cash/other mix above.</p>
        )}
      </CompositionSection>

      <CompositionSection title="Expense Ratio">
        <OverviewRow label="Annual Expense Ratio Override" value={
          <div className="flex items-center gap-1.5">
            <Input
              type="number" step="0.001" placeholder={composition?.expense_ratio_pct != null ? fmtNum(Number(composition.expense_ratio_pct) * 100, 3) : 'e.g. 0.20'}
              className="w-24 text-right"
              disabled={savingExpenseRatio}
              value={expenseRatioDraft ?? (composition?.expense_ratio_override != null ? String(Math.round(Number(composition.expense_ratio_override) * 100000) / 1000) : '')}
              onChange={e => setExpenseRatioDraft(e.target.value)}
              onBlur={e => { if (expenseRatioDraft != null) handleExpenseRatioSave(e.target.value) }}
              onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
            />
            <span className="text-slate-400">%</span>
          </div>
        } />
        <p className="text-xs text-slate-400 pb-1.5">
          {composition?.expense_ratio_override != null
            ? <>Manually set — overrides {composition.expense_ratio_pct != null ? `Yahoo's ${fmtPct(Number(composition.expense_ratio_pct) * 100, 3)}` : 'Yahoo (which reports none for this fund)'} in the Inv. Portfolio -&gt; Expense Ratio report.{' '}
                <button className="text-blue-600 hover:underline" disabled={savingExpenseRatio} onClick={() => handleExpenseRatioSave('')}>Reset to Yahoo</button></>
            : <>Leave blank to use Yahoo's own value{composition?.expense_ratio_pct != null ? ` (currently ${fmtPct(Number(composition.expense_ratio_pct) * 100, 3)})` : ' — Yahoo reports none for this fund, so it\'s excluded from the Expense Ratio report until set here'}.</>}
        </p>
      </CompositionSection>

      <CompositionSection title="Fund Details">
        <EditableCompositionField secId={secId} field="fund_family" label="Family" kind="text" rawValue={composition?.fund_family ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="legal_type" label="Legal Type" kind="text" rawValue={composition?.legal_type ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="category_avg_expense_ratio_pct" label="Category Avg Expense Ratio" kind="pct" decimals={3} suffix="%" rawValue={composition?.category_avg_expense_ratio_pct ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="total_net_assets" label="Total Net Assets" kind="num" decimals={0} rawValue={composition?.total_net_assets ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="holdings_turnover_pct" label="Holdings Turnover" kind="pct" suffix="%" rawValue={composition?.holdings_turnover_pct ?? null} composition={composition} onSaved={refetchComposition} />
        {composition?.last_updated != null && <OverviewRow label="Last Updated" value={String(composition.last_updated).slice(0, 10)} />}
        {composition?.fetch_error != null && <OverviewRow label="Last Fetch Error" value={<span className="text-red-600">{String(composition.fetch_error)}</span>} />}
      </CompositionSection>

      {!composition && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-6 text-sm text-slate-400 text-center">
          No fund composition data yet — use <span className="font-mono">Download Fund Composition (X-Ray)</span> on the Downloads tab to fetch sector weights, asset mix, top holdings, expense ratio, and more from Yahoo Finance, or fill in what you know by hand above and below.
        </div>
      )}

      <CompositionSection title="Asset Mix">
        <AssetMixEditor secId={secId} mix={assetMix} composition={composition} onSaved={refetchComposition} />
      </CompositionSection>

      <CompositionSection title="Sector Weightings">
        <BreakdownEditor secId={secId} field="sector_weightings" buckets={SECTOR_WEIGHTING_BUCKETS}
          rawValue={sectorWeightings} composition={composition} onSaved={refetchComposition} />
      </CompositionSection>

      <CompositionSection title="Country Exposure">
        <CountryExposureEditor secId={secId} />
      </CompositionSection>

      <CompositionSection title="Currency Exposure">
        <CurrencyExposureEditor secId={secId} />
      </CompositionSection>

      <CompositionSection title="Bond Stats">
        <BreakdownEditor secId={secId} field="bond_ratings" buckets={BOND_RATING_BUCKETS}
          rawValue={bondRatings} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="bond_duration" label="Duration (yrs)" kind="num" rawValue={composition?.bond_duration ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="bond_maturity" label="Maturity (yrs)" kind="num" rawValue={composition?.bond_maturity ?? null} composition={composition} onSaved={refetchComposition} />
      </CompositionSection>

      <CompositionSection title="Equity Stats">
        <EditableCompositionField secId={secId} field="equity_pe" label="P/E" kind="num" rawValue={composition?.equity_pe ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="equity_pb" label="P/B" kind="num" rawValue={composition?.equity_pb ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="equity_ps" label="P/S" kind="num" rawValue={composition?.equity_ps ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="equity_pcf" label="P/CF" kind="num" rawValue={composition?.equity_pcf ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="equity_median_market_cap" label="Median Market Cap" kind="num" decimals={0} rawValue={composition?.equity_median_market_cap ?? null} composition={composition} onSaved={refetchComposition} />
        <EditableCompositionField secId={secId} field="equity_3yr_earnings_growth_pct" label="3Y Earnings Growth" kind="pct" suffix="%" rawValue={composition?.equity_3yr_earnings_growth_pct ?? null} composition={composition} onSaved={refetchComposition} />
      </CompositionSection>

      <CompositionSection title="Top Holdings">
        <TopHoldingsEditor secId={secId} holdings={topHoldings} onSaved={refetchComposition} />
      </CompositionSection>
    </div>
  )
}

// Reverse lookup of Composition & Holdings' own "Top Holdings" table — which funds in
// the database list *this* security among their tracked constituents, and at what weight.
function FundMembershipTab({ secId }: { secId: number }) {
  const navigate = useNavigate()
  const { data: rows = [], isLoading } = useQuery({
    queryKey: ['sec-fund-membership', secId],
    queryFn: () => getSecurityFundMembership(secId),
  })
  const funds = rows as Record<string, unknown>[]

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="p-5 space-y-4 max-w-4xl">
      <p className="text-xs text-slate-500">
        ETFs and Mutual Funds in your database that list this security among their own tracked holdings, and at
        what weight. Only as complete as each fund's own Top Holdings list (Composition -&gt; Top Holdings on that
        fund's own page — Yahoo's own data tops out around 10 constituents, but that list can be extended by hand)
        — a fund holding this security outside that list won't show up here. <b>Your Position</b> is your own
        current holding value in that fund (— if you don't hold it);{' '}
        <b>Related Amount</b> is the slice of that value attributable to this one security (Your Position × Weight).
      </p>
      {funds.length === 0 ? (
        <p className="text-sm text-slate-400 py-8 text-center">Not currently in the tracked holdings of any fund in your database.</p>
      ) : (
        <div className="overflow-x-auto -mx-1">
          <table className="w-full text-sm">
            <thead><tr className="text-slate-500 border-b border-slate-100 text-xs">
              <th className="text-left px-3 py-2">Fund</th>
              <th className="text-left px-3 py-2">Symbol</th>
              <th className="text-right px-3 py-2">Rank</th>
              <th className="text-right px-3 py-2">Weight</th>
              <th className="text-right px-3 py-2">Your Position</th>
              <th className="text-right px-3 py-2">Related Amount</th>
            </tr></thead>
            <tbody>
              {funds.map(f => (
                <tr key={String(f.fund_securities_id)} className="border-b border-slate-50 last:border-0 hover:bg-slate-50">
                  <td className="px-3 py-2">
                    <button onClick={() => navigate(`/securities/${f.fund_securities_id}`)} className="text-blue-600 hover:underline font-medium text-left">
                      {String(f.fund_name)}
                    </button>
                  </td>
                  <td className="px-3 py-2 font-mono text-slate-500">{String(f.fund_ticker ?? '')}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-400">#{String(f.rank)}</td>
                  <td className="px-3 py-2 text-right tabular-nums font-semibold">{fmtPct(Number(f.weight_pct) * 100)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-600">{f.fund_value_eur != null ? fmtEur(Number(f.fund_value_eur)) : '—'}</td>
                  <td className="px-3 py-2 text-right tabular-nums font-semibold">{f.fund_value_eur != null ? fmtEur(Number(f.related_value_eur)) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function NewsTab({ secId }: { secId: number }) {
  const qc = useQueryClient()
  const { data: items = [], isLoading } = useQuery<NewsItem[]>({
    queryKey: ['news', 'Security', secId],
    queryFn: () => getNews({ source_type: 'Security', source_id: secId, limit: 100 }),
  })

  const handleOpen = (item: NewsItem) => {
    if (item.id != null && !item.is_read) {
      markNewsRead(item.id, true).then(() => qc.invalidateQueries({ queryKey: ['news'] }))
    }
    window.open(item.url, '_blank', 'noopener,noreferrer')
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (items.length === 0) {
    return <p className="text-sm text-slate-400 text-center py-12">No news yet for this security. It'll appear here once the News Fetch job runs, or check the News page's Refresh button.</p>
  }
  return (
    <div className="p-4">
      <NewsList items={items} onOpen={handleOpen} />
    </div>
  )
}

function AlertsTab({ secId }: { secId: number }) {
  const qc = useQueryClient()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data = [], isLoading } = useQuery({ queryKey: ['alert-definitions'], queryFn: getAlertsDefinitions, refetchInterval: liveRefetchMs })
  // Price alerts are the only kind tied to a single security (allocation-drift alerts are
  // asset-type-wide and belong on the Market Data page instead).
  const rows = (data as Record<string, unknown>[]).filter(r =>
    (r.alert_type === 'price_above' || r.alert_type === 'price_below' || r.alert_type === 'pct_below_high') && Number(r.securities_id) === secId
  )

  const [showForm, setShowForm] = useState(false)
  const [form, setForm] = useState({ alert_type: 'price_above', threshold: '', note: '' })
  const [editId, setEditId] = useState<number | null>(null)
  const [err, setErr] = useState('')

  const extractError = (e: unknown) =>
    (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ??
    (e instanceof Error ? e.message : 'Error')

  const saveMut = useMutation({
    mutationFn: saveAlert,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['alert-definitions'] }); setShowForm(false); setEditId(null); setErr('') },
    onError: (e: unknown) => setErr(extractError(e)),
  })
  const toggleMut = useMutation({
    mutationFn: ({ id, is_active }: { id: number; is_active: boolean }) => toggleAlert(id, is_active),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['alert-definitions'] }),
  })
  const deleteMut = useMutation({
    mutationFn: deleteAlert,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['alert-definitions'] }),
  })

  const openAdd = () => { setForm({ alert_type: 'price_above', threshold: '', note: '' }); setEditId(null); setErr(''); setShowForm(true) }
  const openEdit = (row: Record<string, unknown>) => {
    setForm({ alert_type: String(row.alert_type ?? 'price_above'), threshold: String(row.threshold ?? ''), note: String(row.note ?? '') })
    setEditId(Number(row.alert_id))
    setErr('')
    setShowForm(true)
  }

  const doSave = () => {
    if (!form.threshold) { setErr('Threshold is required'); return }
    if (form.alert_type === 'pct_below_high' && !(Number(form.threshold) > 0 && Number(form.threshold) < 100)) { setErr('Enter a percentage between 0 and 100'); return }
    saveMut.mutate({
      alert_id: editId ?? undefined,
      alert_type: form.alert_type,
      securities_id: secId,
      asset_type: null,
      threshold: Number(form.threshold),
      direction: form.alert_type === 'price_above' ? 'above' : 'below',
      note: form.note || null,
    })
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="p-3 sm:p-4 space-y-4">
      <div className="flex justify-between items-center">
        <p className="text-sm text-slate-500">{rows.length} alert{rows.length !== 1 ? 's' : ''} for this security</p>
        <Button size="sm" onClick={openAdd}><Plus size={14} /> Add Alert</Button>
      </div>

      {showForm && (
        <div className="border border-slate-200 rounded-lg p-4 space-y-3 bg-slate-50">
          <p className="text-sm font-semibold text-slate-700">{editId ? 'Edit Alert' : 'New Alert'}</p>
          {err && <p className="text-xs text-red-600">{err}</p>}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Alert Type *</label>
              <select className="block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
                value={form.alert_type} onChange={e => setForm(f => ({ ...f, alert_type: e.target.value }))}>
                <option value="price_above">▲ Price Above Threshold</option>
                <option value="price_below">▼ Price Below Threshold</option>
                <option value="pct_below_high">▼ Below 52-Week High by %</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">{form.alert_type === 'pct_below_high' ? '% Below 52-Week High *' : 'Price Threshold *'}</label>
              <Input type="number" step="any" value={form.threshold} onChange={e => setForm(f => ({ ...f, threshold: e.target.value }))} />
              {form.alert_type === 'pct_below_high' && <p className="mt-1 text-xs text-slate-400">20 = 52-week high × 0.8; the level follows the high.</p>}
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Note</label>
            <Input value={form.note} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} placeholder="optional" />
          </div>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => { setShowForm(false); setErr('') }}>Cancel</Button>
            <Button size="sm" onClick={doSave} disabled={saveMut.isPending}>Save</Button>
          </div>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
            <th className="px-3 py-2 text-left font-medium">Status</th>
            <th className="px-3 py-2 text-left font-medium">Type</th>
            <th className="px-3 py-2 text-right font-medium">Threshold</th>
            <th className="px-3 py-2 text-right font-medium">Current Price</th>
            <th className="px-3 py-2 text-left font-medium">Note</th>
            <th className="px-3 py-2 text-left font-medium">Created</th>
            <th className="px-3 py-2"></th>
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map(row => {
              const isActive = Boolean(row.is_active)
              const triggered = row.current_price != null && row.threshold != null && (
                (row.alert_type === 'price_above' && Number(row.current_price) > Number(row.threshold)) ||
                (row.alert_type === 'price_below' && Number(row.current_price) < Number(row.threshold)) ||
                (row.alert_type === 'pct_below_high' && row.trigger_level != null && Number(row.current_price) < Number(row.trigger_level))
              )
              return (
                <tr key={String(row.alert_id)} className={`hover:bg-slate-50 ${!isActive ? 'opacity-50' : ''}`}>
                  <td className="px-3 py-2">
                    <button onClick={() => toggleMut.mutate({ id: Number(row.alert_id), is_active: !isActive })}
                      className={`w-8 h-4 rounded-full transition-colors ${isActive ? 'bg-blue-500' : 'bg-slate-300'} relative`}>
                      <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-transform ${isActive ? 'left-4.5' : 'left-0.5'}`} />
                    </button>
                    {triggered && <span className="ml-1.5 text-[10px] bg-red-100 text-red-700 px-1.5 py-0.5 rounded-full font-medium">🔔 triggered</span>}
                  </td>
                  <td className="px-3 py-2">
                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${row.alert_type === 'price_above' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                      {row.alert_type === 'price_above' ? '▲ Price Above' : row.alert_type === 'pct_below_high' ? '▼ Below 52W High' : '▼ Price Below'}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums font-medium">{row.threshold == null ? '—' : row.alert_type === 'pct_below_high'
                    ? <span title={row.high_1y != null ? `52-week high ${fmtNum(Number(row.high_1y), 4)}` : undefined}>{fmtNum(Number(row.threshold), 2)}% → {row.trigger_level != null ? fmtNum(Number(row.trigger_level), 4) : '—'}</span>
                    : fmtNum(Number(row.threshold), 4)}</td>
                  <td className={`px-3 py-2 text-right tabular-nums ${triggered ? 'text-red-600 font-semibold' : 'text-slate-600'}`}>
                    {row.current_price != null ? fmtNum(Number(row.current_price), 4) : '—'}
                  </td>
                  <td className="px-3 py-2 text-slate-400 text-xs">{row.note != null ? String(row.note) : ''}</td>
                  <td className="px-3 py-2 text-slate-400 text-xs whitespace-nowrap">{row.created_at != null ? String(row.created_at).slice(0, 16) : '—'}</td>
                  <td className="px-3 py-2">
                    <div className="flex gap-1">
                      <button onClick={() => openEdit(row)} className="p-1 text-slate-400 hover:text-blue-600"><Pencil size={13} /></button>
                      <button onClick={() => deleteMut.mutate(Number(row.alert_id))} className="p-1 text-slate-400 hover:text-red-600"><Trash2 size={13} /></button>
                    </div>
                  </td>
                </tr>
              )
            })}
            {rows.length === 0 && <tr><td colSpan={7} className="px-3 py-8 text-center text-slate-400 text-sm">No price alerts defined for this security yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ── Main Page ─────────────────────────────────────────────────────────────────
const TABS = ['Overview', 'Setup', 'Analysis', 'Prices', 'Benchmark', 'Transactions', 'Price Anomalies', 'Dividends', 'Corporate Actions', 'News', 'Alerts', 'Downloads', 'Composition', 'In Funds'] as const
type Tab = typeof TABS[number]

export default function SecurityDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [tab, setTab] = usePersist<Tab>('security_detail_tab', 'Setup')
  const tabsRef = useRef<HTMLDivElement>(null)
  useEffect(() => { tabsRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' }) }, [tab, id])

  const secId = Number(id)

  const { data: securitiesRaw = [], isLoading: securitiesLoading } = useQuery({
    queryKey: ['securities'],
    queryFn: () => getSecurities(),
  })
  const securities = securitiesRaw as Record<string, unknown>[]
  const security = securities.find(s => Number(s.id) === secId) ?? {} as Record<string, unknown>
  const isFund = ['ETF', 'Mutual Fund'].includes(String(security.type ?? ''))
  const isStockOrBond = ['Stock', 'Bond'].includes(String(security.type ?? ''))
  const isEtf = String(security.type ?? '') === 'ETF'

  return (
    <div>
      <PageHeader
        title=""
        phoneTitle={String(security.name ?? '')}
        actions={
          <>
            <PricesUpdatedAuto securityId={secId || undefined} />
            <Button size="sm" variant="secondary" onClick={() => navigate(-1)}>
              <ArrowLeft size={13} /> Back
            </Button>
          </>
        }
      />

      <div className="px-3 sm:px-6 pb-6 space-y-4">
        {/* Security selector */}
        <div>
          <select
            className="w-full rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-medium bg-white shadow-sm"
            value={secId || ''}
            disabled={securitiesLoading}
            onChange={e => { if (e.target.value) navigate(`/securities/${e.target.value}`) }}>
            <option value="">{securitiesLoading ? 'Loading securities…' : '— Select a security —'}</option>
            {securities.map(s => (
              <option key={String(s.id)} value={String(s.id)}>
                {String(s.name)} ({String(s.currency ?? '?')})
                {s.price_records ? ` (${Number(s.price_records).toLocaleString()} prices · last: ${String(s.price_date ?? '').slice(0, 10)})` : ''}
              </option>
            ))}
          </select>
        </div>

        {!secId ? (
          <p className="text-sm text-slate-400 py-8 text-center">Select a security above to view its details.</p>
        ) : (
          <Card>
            {/* Sub-tabs */}
            <div className="border-b border-slate-200 px-1 sm:px-4">
              <div ref={tabsRef} className="flex gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {TABS.filter(t => (t !== 'Composition' || isFund) && (t !== 'In Funds' || isStockOrBond) && (t !== 'Benchmark' || isEtf)).map(t => (
                  <button key={t} onClick={() => setTab(t)} data-active={tab === t}
                    className={`px-3 sm:px-4 py-3 text-sm font-medium -mb-px border-b-2 transition-colors whitespace-nowrap ${tab === t ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
                    {t}
                  </button>
                ))}
              </div>
            </div>

            <CardBody className="p-0">
              {tab === 'Overview' && <OverviewTab secId={secId} security={security} securityLoading={securitiesLoading} onEditDetails={() => setTab('Setup')} />}
              {tab === 'Setup' && <SecuritySetupTab security={security} />}
              {tab === 'Analysis' && <AnalysisTab secId={secId} />}
              {tab === 'Prices' && <PricesTab secId={secId} />}
              {tab === 'Transactions' && <InvestmentTransactionsTab secId={secId} />}
              {tab === 'Price Anomalies' && <PriceAnomaliesTab secId={secId} />}
              {tab === 'Dividends' && <DividendsTab secId={secId} security={security} />}
              {tab === 'Corporate Actions' && <CorporateActionsTab secId={secId} security={security} />}
              {tab === 'News' && <NewsTab secId={secId} />}
              {tab === 'Alerts' && <AlertsTab secId={secId} />}
              {tab === 'Downloads' && <DownloadsTab secId={secId} security={security} />}
              {tab === 'Composition' && <CompositionHoldingsTab secId={secId} />}
              {tab === 'Benchmark' && (
                <div className="p-5">
                  <BenchmarkTab baseSecuritiesId={secId} baseLabel={String(security.name ?? '')} keyPrefix={`sec_bench_${secId}`} />
                </div>
              )}
              {tab === 'In Funds' && <FundMembershipTab secId={secId} />}
            </CardBody>
          </Card>
        )}
      </div>
    </div>
  )
}

// One chart marker per day and kind of trade. A single order is often filled in several pieces
// (IBKR books each fill as its own row), and stacked markers on the same date let the hover show
// just one of them — a 5.9527-share buy read as 0.9526. Fills of one day are merged: quantities
// add up and the price is the quantity-weighted average of the fills that have one.
function mergeSameDayTrades(rows: Record<string, unknown>[], closeByDate: Map<string, number>) {
  const byDay = new Map<string, Record<string, unknown>[]>()
  for (const r of rows) {
    const d = String(r.date).slice(0, 10)
    byDay.set(d, [...(byDay.get(d) ?? []), r])
  }
  return [...byDay.entries()].map(([d, fills]) => {
    const qty = fills.reduce((a, r) => a + Math.abs(Number(r.quantity) || 0), 0)
    const priced = fills.filter(r => r.price_per_share != null && Number(r.quantity))
    const pq = priced.reduce((a, r) => a + Math.abs(Number(r.quantity)), 0)
    const price = pq > 0 ? priced.reduce((a, r) => a + Math.abs(Number(r.quantity)) * Number(r.price_per_share), 0) / pq : null
    const actions = [...new Set(fills.map(r => String(r.action ?? '')))]
    return {
      d, y: price ?? closeByDate.get(d) ?? null,
      action: actions.join(' + '), quantity: qty, price, fills: fills.length,
    }
  }).filter(p => p.y != null)
}
