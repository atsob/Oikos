import React, { useState, useMemo, useCallback, useEffect, useContext, createContext, Fragment } from 'react'
import type { CountryExposureCountry, TaxReturnLine, TaxReturnResult } from '@/lib/api'
import { getPref, setPref } from '@/lib/preferences'
import { usePersist, useLiveRefetchInterval, useGridColumnState, useGridApi, useGridFilterState, useGridScrollState, useScrollRestore, useMainScrollRestore, useSettings } from '@/lib/hooks'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query'
import Plot from '@/components/Plot'
import RetirementPlanner from '@/components/RetirementPlanner'
import PrivateFunds from '@/components/PrivateFunds'
import YearInReview from '@/components/YearInReview'
import CreditCards from '@/components/CreditCards'
import CreditRating from '@/components/CreditRating'
import LabelsReport from '@/components/LabelsReport'
import HomeInventory from '@/components/HomeInventory'
import AssetValues from '@/components/AssetValues'
import MoneyInput from '@/components/MoneyInput'
import Notice from '@/components/Notice'
import DebtPlan from '@/components/DebtPlan'
import { CashWhatIf } from '@/components/CashWhatIf'
import { whatIfFlows, type WhatIfItem } from '@/lib/whatIf'
import {
  getPortfolioSummary,
  getHoldingsSnapshot,
  getCapitalGains,
  getBudgetVsActual, setBudgetCarryOver, getAnnualIncome, getYtdExpenseTransactions, saveBudget,
  getCashFlowForecastFull, getOwedTotal, getPnl, getPnlPeriod,
  getNetWorthByAccount, getInvestmentPositionsHistory,
  getXraySectorWeighting, getXrayAssetAllocation, getXrayAssetAllocationTargets, saveXrayAssetAllocationTargets, getXrayStyleBox, getXrayBondQuality, getXrayStockOverlap, getXrayExpenseRatio, getCountryExposure, getCurrencyExposure,
  getSpendingTrends, getSavingsRateDetail,
  getTwr, getRiskMetrics, getTaxLossHarvesting, getTaxLossHarvestingSummary, getTaxReturn, putTaxReturnCodes, getDividendIncomeTax, getBankInterestTax, getPriceChanges, getPortfolioSignals, getFundamentalScores,
  getGoals, upsertGoal, deleteGoal,
  getBondSchedule, getBondIncome, type BondIncome, getFundsFlow, getBenchmarkCandidates, getBenchmark, getCorrelation, getSavingsAccounts,
  getSavingsForecast, getSavingsRecommendations,
  getDividendsTracker, getDividendsForecast, getDividendRecommendations, getAccounts, getCryptoTax,
  getPortfolioPresets, upsertPortfolioPreset, renamePortfolioPreset, deletePortfolioPreset, getMonteCarlo,
  getIncomeExpenseFull, getCostsByBroker,
  getCustomReportPresets, saveCustomReportPreset, deleteCustomReportPreset,
  getCustomReportFilterData, runCustomReport, runCustomReportDrillDown, runCustomReportInvestmentDrillDown,
  updateTransaction, upsertSplits, getSplits, getCategories, getPayees, deleteTransaction,
  getTransactionById,
  addPrice,
  getSecurities, lookupTicker, upsertSecurity,
  createTransfer, createTransaction,
  api,
} from '@/lib/api'
import { Card, CardBody, Input, Select, Spinner, Button, Tooltip, ColHeader, MobileSort, ColumnsMenu, CopyToExcelButton, AccountLink, DateInput } from '@/components/ui'
import { useSortTable, useSortTablePersisted, ACCOUNT_TYPE_ORDER, AG_GRID_COLUMN_TYPES } from '@/lib/uiHooks'
import PricesUpdatedAuto from '@/components/PricesUpdatedAuto'
import { fmtEur, fmtPct, fmtNum, fmtDate, fmtDateOrMonth, plotLayout, todayLocal, toLocalISODate, daysAgoLocal } from '@/lib/utils'
import { confirmDelete } from '@/lib/changes'
import { asOneAction } from '@/lib/api'
import { ExplainNetWorth, ExplainWindow } from '@/components/Explain'
import { getCurrencySymbol } from '@/lib/settings'
import { ExportingContext, GridExportRegistry, exportReport, useExporting, type GridEntry } from '@/lib/exportTable'
import { LINKABLE_ACCOUNT_TYPES, isAssetAccount } from '@/lib/accountTypes'
import { useTheme } from '@/lib/themeContext'
import { Trash2, Plus, Pencil, RefreshCw, ChevronRight, ChevronDown, Printer, X } from 'lucide-react'
import { TxModal } from '@/components/TxModal'
import { useNoOpRecurring, addPeriod, PERIODICITIES } from '@/lib/txModal'
import type { TxForm, SplitRow } from '@/components/TxModal'
import AppGrid from '@/components/AppGrid'
import StressTestTab from '@/pages/StressTest'
import DayExtremesTab from '@/pages/DayExtremes'
import type { ColDef } from 'ag-grid-community'
import { CurrencyLink, CurrencyCell } from '@/components/CurrencyLink'
import { useRole } from '@/lib/auth'
import { useOnChange } from '@/lib/useOnChange'
import { joinLabels } from '@/lib/labels'

const NO_ROWS: never[] = []   // one empty list for every render: a `= []` default is a new array each time

type Row = Record<string, unknown>

function SecLink({ id, children }: { id: unknown; children: React.ReactNode }) {
  const navigate = useNavigate()
  if (!id) return <>{children}</>
  return (
    <button onClick={() => navigate(`/securities/${id}`)}
      className="text-blue-600 hover:underline text-left">{children}</button>
  )
}

// ── Sidebar tabs ──────────────────────────────────────────────────────────────
const REPORT_TABS = [
  { key: 'year-review',     label: '📅 Year in Review' },
  { key: 'net-worth',       label: '📊 Net Worth' },
  { key: 'income-expense',  label: '💰 Income & Expense' },
  { key: 'cashflow',        label: '🔄 Cash Flow Forecast' },
  { key: 'funds-flow',      label: '🔀 Funds Flow' },
  { key: 'budget',          label: '🎯 Budget & Spending' },
  { key: 'credit-cards',    label: '💳 Credit Cards' },
  { key: 'inv-positions',   label: '📈 Inv. Portfolio' },
  { key: 'inv-performance', label: '💹 Inv. Performance' },
  { key: 'tax',             label: '🧾 Investment Tax' },
  { key: 'securities',      label: '🔍 Securities Analysis' },
  { key: 'planning',        label: '🏖️ Financial Planning' },
  { key: 'private-funds',   label: '🏛️ Private Funds' },
  { key: 'asset-values',    label: '🏷️ Asset Values' },
  { key: 'home-inventory',  label: '🏠 Home Inventory' },
  { key: 'custom',          label: '📋 Custom Reports' },
]

// ── SubTabs ───────────────────────────────────────────────────────────────────
function SubTabs({ tabs, active, onChange }: { tabs: string[]; active: string; onChange: (t: string) => void }) {
  return (
    <div className="flex gap-0.5 border-b border-slate-200 mb-4 overflow-x-auto overflow-y-hidden">
      {tabs.map(t => (
        <button key={t} onClick={() => onChange(t)}
          className={`px-3 py-1.5 pointer-coarse:py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${active === t ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
          {t}
        </button>
      ))}
    </div>
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function KpiCard({ label, value, color = '', subtitle, subtitleNode, tooltip, compact }: { label: string; value: string; color?: string; subtitle?: string; subtitleNode?: React.ReactNode; tooltip?: string; compact?: boolean }) {
  return (
    <div className={`bg-slate-50 rounded-lg ${compact ? 'p-2.5' : 'p-3'}`}>
      <p className="text-slate-500 mb-1 text-xs">
        {tooltip ? <Tooltip text={tooltip}>{label}</Tooltip> : label}
      </p>
      <p className={`font-bold tabular-nums ${compact ? 'text-sm' : 'text-sm'} ${color}`}>{value}</p>
      {subtitle && <p className="text-slate-400 mt-0.5 truncate text-xs">{subtitle}</p>}
      {subtitleNode && <div className="mt-0.5 text-xs">{subtitleNode}</div>}
    </div>
  )
}

// ── Copy-to-Excel wrapper ─────────────────────────────────────────────────────
// `scrollKey`, when given, persists and restores the scroll position of the
// single scrollable child (a `overflow-y-auto` div wrapping a <table>) via
// useScrollRestore — every WithCopy'd table whose rows link to a security/
// account's own page needs this, since navigating there and hitting Back
// remounts this whole page from scratch and would otherwise always reset to
// the top regardless of how far down you'd scrolled to find that row. Reuses
// this already-universal wrapper instead of wiring ref/onScroll onto each of
// the ~30 call sites individually — WithCopy already wraps exactly one such
// div in every case, cloning it in is the one-line-per-site version of the
// same fix already applied directly to Stock Overlap/Expense Ratio.
function WithCopy({ children, scrollKey }: { children: React.ReactNode; scrollKey?: string }) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [copied, setCopied] = React.useState(false)
  const scroll = useScrollRestore<HTMLDivElement>(scrollKey ?? '_unused', !!scrollKey)
  const copy = () => {
    const table = ref.current?.querySelector('table')
    if (!table) return
    const tsv = Array.from(table.querySelectorAll('tr'))
      .map(tr => Array.from(tr.querySelectorAll('th,td')).map(c => c.textContent?.trim() ?? '').join('\t'))
      .join('\n')
    navigator.clipboard.writeText(tsv).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800) })
  }
  const content = scrollKey && React.isValidElement(children)
    ? React.cloneElement(children as React.ReactElement<{ ref?: React.Ref<HTMLDivElement>; onScroll?: (e: React.UIEvent<HTMLDivElement>) => void }>, {
        ref: scroll.ref, onScroll: scroll.onScroll,
      })
    : children
  return (
    <div className="space-y-2" ref={ref}>
      {React.isValidElement(children) && children.type === 'table'      // a table with no box of its own scrolls by itself, not the page with it
        ? <div className="overflow-x-auto" ref={scrollKey ? scroll.ref : undefined} onScroll={scrollKey ? scroll.onScroll : undefined}>{children}</div>
        : content}
      <button onClick={copy} className={`no-print flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors ${copied ? 'bg-green-600 text-white' : 'bg-slate-700 text-white hover:bg-slate-800'}`}>
        {copied ? '✓ Copied!' : '📋 Copy to Excel'}
      </button>
    </div>
  )
}

// ── Pivot table ───────────────────────────────────────────────────────────────
function PivotTable({ data, groupBy, colKey, valKey, showTotal = true, idKey, linkType }: {
  data: Row[]; groupBy: string; colKey: string; valKey: string; showTotal?: boolean
  idKey?: string; linkType?: string
}) {
  const periods = [...new Set(data.map(r => String(r[colKey])))].sort()
  const categories = [...new Set(data.map(r => String(r[groupBy])))]
  const lookup: Record<string, Record<string, number>> = {}
  const idByCategory: Record<string, number> = {}
  for (const r of data) {
    const g = String(r[groupBy]); const c = String(r[colKey])
    if (!lookup[g]) lookup[g] = {}
    lookup[g][c] = (lookup[g][c] ?? 0) + Number(r[valKey] ?? 0)
    if (idKey && r[idKey] != null) idByCategory[g] = Number(r[idKey])
  }
  return (
    <WithCopy scrollKey="inv-positions-summary">
      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table data-matrix className="w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="bg-slate-50">
              <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold sticky left-0 bg-slate-50 min-w-40">{groupBy}</th>
              {periods.map(p => <th key={p} className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold whitespace-nowrap">{p.slice(0, 7)}</th>)}
              {showTotal && <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Total</th>}
            </tr>
          </thead>
          <tbody>
            {categories.map(cat => {
              const rowTotal = periods.reduce((s, p) => s + (lookup[cat]?.[p] ?? 0), 0)
              return (
                <tr key={cat} className="border-b border-slate-100 hover:bg-slate-50">
                  <td className="px-2 py-1.5 sticky left-0 bg-white">
                    {idKey && linkType ? <AccountLink id={idByCategory[cat]} name={cat} type={linkType} /> : cat}
                  </td>
                  {periods.map(p => {
                    const v = lookup[cat]?.[p]
                    const c = v != null ? (v < 0 ? 'text-red-600' : '') : ''
                    return <td key={p} className={`text-right px-2 py-1.5 tabular-nums ${c}`}>{v != null ? fmtEur(v) : '—'}</td>
                  })}
                  {showTotal && <td className="text-right px-2 py-1.5 tabular-nums font-semibold">{fmtEur(rowTotal)}</td>}
                </tr>
              )
            })}
            {/* Column totals row */}
            <tr className="border-t-2 border-slate-300 bg-slate-50 font-semibold text-xs">
              <td className="px-2 py-1.5 sticky left-0 bg-slate-50 text-slate-600">Total</td>
              {periods.map(p => {
                const colTotal = categories.reduce((s, cat) => s + (lookup[cat]?.[p] ?? 0), 0)
                return <td key={p} className="text-right px-2 py-1.5 tabular-nums">{fmtEur(colTotal)}</td>
              })}
              {showTotal && (
                <td className="text-right px-2 py-1.5 tabular-nums">
                  {fmtEur(categories.reduce((s, cat) => s + periods.reduce((ss, p) => ss + (lookup[cat]?.[p] ?? 0), 0), 0))}
                </td>
              )}
            </tr>
          </tbody>
        </table>
      </div>
    </WithCopy>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 1. NET WORTH
// ════════════════════════════════════════════════════════════════════════════

// Savings is grouped with Pension ("Pension & Savings"), not Cash & Bank — matches the
// Dashboard's grouping (see frontend/src/pages/Dashboard.tsx's PEN_SAVINGS_TYPES).
const NW_GROUP_MAP: Record<string, string> = {
  'Cash': 'Cash & Bank', 'Checking': 'Cash & Bank', 'Bank': 'Cash & Bank',
  'Brokerage': 'Investments', 'Margin': 'Investments',
  'Pension': 'Pension & Savings', 'Savings': 'Pension & Savings', 'Other Investment': 'Investments',
  'Real Estate': 'Other Assets', 'Vehicle': 'Other Assets', 'Asset': 'Other Assets',
  'Credit Card': 'Credit Cards',
  'Loan': 'Loans', 'Mortgage': 'Loans',
  'Liability': 'Other Liabilities',
}
const NW_ASSET_GROUPS = ['Cash & Bank', 'Investments', 'Pension & Savings', 'Other Assets']
const NW_LIAB_GROUPS  = ['Credit Cards', 'Loans', 'Other Liabilities']
const NW_ALL_GROUPS   = [...NW_ASSET_GROUPS, ...NW_LIAB_GROUPS]
const NW_GROUP_COLORS: Record<string, string> = {
  'Cash & Bank': '#eab308', 'Investments': '#1e40af', 'Pension & Savings': '#06b6d4',
  'Other Assets': '#8b5cf6', 'Credit Cards': '#ef4444', 'Loans': '#f97316', 'Other Liabilities': '#dc2626',
}
// A margin financing account (a Liability Oikos keeps beside a margin investment account) is part of that account, so it counts with Investments.
function nwGroup(r: Row) { return r.is_margin_financing ? 'Investments' : NW_GROUP_MAP[String(r.accounts_type)] ?? 'Other Assets' }
function fmtPeriodLabel(p: string, grouping: string) {
  if (grouping === 'year') return p.slice(0, 4)
  if (grouping === 'quarter') {
    const [y, m] = p.split('-'); const q = Math.ceil(Number(m) / 3); return `Q${q}/${y}`
  }
  const d = new Date(p + 'T00:00:00'); return d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' })
}
function fmtPeriodHeader(p: string, grouping: string) {
  if (grouping === 'year') return p.slice(0, 4)
  const d = new Date(p + 'T00:00:00')
  if (grouping === 'quarter') { const q = Math.ceil((d.getMonth() + 1) / 3); return `Q${q}/${d.getFullYear()}` }
  return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`
}

// Liquid: what could be turned into cash within days (bank accounts, savings, listed investments, net of card balances).
// Illiquid: pensions and real assets. Debts: loans and other liabilities. An account can be moved between liquid and illiquid below.
const LIQUID_TYPES = new Set(['Cash', 'Checking', 'Savings', 'Credit Card', 'Brokerage', 'Margin', 'Other Investment', 'Other'])
const DEBT_TYPES = new Set(['Loan', 'Mortgage', 'Liability'])
type Liq = 'Liquid' | 'Illiquid' | 'Debts'
const LIQ_COLORS: Record<Liq, string> = { Liquid: '#0ea5e9', Illiquid: '#a855f7', Debts: '#ef4444' }

function NwLiquidity({ rows, allPeriods, grouping }: { rows: Row[]; allPeriods: string[]; grouping: string }) {
  const { isDark } = useTheme()
  const [overrides, setOverrides] = usePersist<Record<string, Liq>>('nw_liquidity_overrides', {})
  const [asPct, setAsPct] = usePersist('nw_liquidity_pct', false)
  const defaultClass = (r: Row): Liq => r.is_margin_financing || LIQUID_TYPES.has(String(r.accounts_type)) ? 'Liquid'
    : DEBT_TYPES.has(String(r.accounts_type)) ? 'Debts' : 'Illiquid'
  const cls = (r: Row): Liq => { const d = defaultClass(r); return d === 'Debts' ? d : overrides[String(r.accounts_name)] ?? d }

  const byPeriod = allPeriods.map(p => {
    const t: Record<Liq, number> = { Liquid: 0, Illiquid: 0, Debts: 0 }
    for (const r of rows) if (String(r.period) === p) t[cls(r)] += Number(r.balance_eur ?? 0)
    return { period: p, ...t, net: t.Liquid + t.Illiquid + t.Debts }
  })
  const last = byPeriod[byPeriod.length - 1]
  const lastPeriod = allPeriods[allPeriods.length - 1]
  const accounts = rows.filter(r => String(r.period) === lastPeriod && Math.abs(Number(r.balance_eur ?? 0)) >= 0.01)
    .sort((a, b) => Math.abs(Number(b.balance_eur)) - Math.abs(Number(a.balance_eur)))
  if (!last) return <p className="text-sm text-slate-400 py-8 text-center">No data.</p>
  const gross = last.Liquid + last.Illiquid
  const x = byPeriod.map(b => fmtPeriodLabel(b.period, grouping))
  const share = (v: number, b: { Liquid: number; Illiquid: number }) => (b.Liquid + b.Illiquid) ? v / (b.Liquid + b.Illiquid) * 100 : 0

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 max-w-4xl">
        <b>Liquid</b>: bank and cash accounts, savings and investment accounts — what you could turn into cash within days — less what you owe on cards.
        <b> Illiquid</b>: pensions, property, vehicles and other assets. <b>Debts</b>: loans and other liabilities. Move an account between liquid and illiquid in the table below (remembered in this browser).
      </p>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="Liquid" value={fmtEur(last.Liquid)} color="text-sky-600" subtitle={`${fmtNum(share(last.Liquid, last), 1)}% of assets`} />
        <KpiCard label="Illiquid" value={fmtEur(last.Illiquid)} color="text-purple-600" subtitle={`${fmtNum(share(last.Illiquid, last), 1)}% of assets`} />
        <KpiCard label="Debts" value={fmtEur(last.Debts)} color="text-red-600" subtitle={gross ? `${fmtNum(-last.Debts / gross * 100, 1)}% of assets` : undefined} />
        <KpiCard label="Net Worth" value={fmtEur(last.net)} color="text-blue-700" subtitle={last.Debts ? `liquid covers debts ${fmtNum(last.Liquid / -last.Debts, 1)}×` : 'no debts'} />
      </div>
      <div className="flex justify-end">
        <label className="text-xs flex items-center gap-1"><input type="checkbox" checked={asPct} onChange={e => setAsPct(e.target.checked)} /> Show as % of assets</label>
      </div>
      <Plot
        data={asPct ? (['Liquid', 'Illiquid'] as Liq[]).map(k => ({
          type: 'scatter' as const, mode: 'lines' as const, stackgroup: 'one', name: k, x, y: byPeriod.map(b => share(b[k], b)),
          line: { color: LIQ_COLORS[k] }, hovertemplate: `${k}: %{y:.1f}%<extra></extra>` }))
          : [
            ...(['Liquid', 'Illiquid'] as Liq[]).map(k => ({ type: 'bar' as const, name: k, x, y: byPeriod.map(b => b[k]), marker: { color: LIQ_COLORS[k] }, hovertemplate: `${k}: €%{y:,.0f}<extra></extra>` })),
            { type: 'bar' as const, name: 'Debts', x, y: byPeriod.map(b => b.Debts), marker: { color: LIQ_COLORS.Debts }, hovertemplate: 'Debts: €%{y:,.0f}<extra></extra>' },
            { type: 'scatter' as const, mode: 'lines+markers' as const, name: 'Net worth', x, y: byPeriod.map(b => b.net), line: { color: isDark ? '#e2e8f0' : '#1e293b' }, hovertemplate: 'Net worth: €%{y:,.0f}<extra></extra>' },
          ]}
        layout={{ barmode: 'relative' as const, height: 360, margin: { t: 10, r: 10, b: 50, l: 70 }, xaxis: { type: 'category' as const },
          yaxis: asPct ? { ticksuffix: '%', range: [0, 100] } : { tickprefix: '€', tickformat: ',.0f' }, legend: { orientation: 'h' as const, y: -0.2 }, hovermode: 'x unified' as const, ...plotLayout(isDark) }}
        config={{ displayModeBar: false }} style={{ width: '100%' }}
      />
      <WithCopy>
        <div className="overflow-x-auto text-xs">
          <table className="w-full">
            <thead><tr className="bg-slate-50 text-slate-500 uppercase tracking-wide">
              <th className="text-left px-2 py-1.5">Account</th><th className="text-left px-2 py-1.5">Type</th>
              <th className="text-right px-2 py-1.5">Balance ({fmtPeriodHeader(lastPeriod, grouping)})</th><th className="text-left px-2 py-1.5">Counts as</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {accounts.map(r => {
                const name = String(r.accounts_name), c = cls(r), d = defaultClass(r)
                return (
                  <tr key={name}>
                    <td className="px-2 py-1">{name}</td>
                    <td className="px-2 py-1 text-slate-500">{String(r.accounts_type)}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{fmtEur(Number(r.balance_eur ?? 0))}</td>
                    <td className="px-2 py-1">
                      {d === 'Debts' ? <span style={{ color: LIQ_COLORS.Debts }}>Debts</span> : (
                        <select className="border border-slate-200 rounded px-1 py-0.5 bg-transparent" value={c}
                          onChange={e => { const v = e.target.value as Liq; const n = { ...overrides }; if (v === d) delete n[name]; else n[name] = v; setOverrides(n) }}>
                          <option value="Liquid">Liquid</option><option value="Illiquid">Illiquid</option>
                        </select>
                      )}
                      {overrides[name] && d !== 'Debts' && <span className="ml-1 text-slate-400">(changed)</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </WithCopy>
    </div>
  )
}

// What others still owe the user (Recurring → Owed to me), beside the net worth: it may never come, so it is in no total.
function OwedLine({ accountIds }: { accountIds?: number[] }) {
  const { data } = useQuery({ queryKey: ['owed', 'total', accountIds], queryFn: () => getOwedTotal(accountIds) })
  if (!data || data.total < 0.005) return null
  const people = data.people
  return (
    <p className="text-xs text-slate-500">
      🤝 <Link to="/recurring?tab=owed" className="text-blue-600 hover:underline">Owed to me</Link> today:{' '}
      <b className="tabular-nums text-slate-700">{fmtEur(data.total)}</b>, not counted in Net Worth.{' '}
      {people.length === 1 ? `From ${people[0].payee}.`
        : `${people.slice(0, 4).map(p => `${p.payee} ${fmtEur(p.amount)}`).join(', ')}${people.length > 4 ? ` and ${people.length - 4} more` : ''}.`}
    </p>
  )
}

function NwOverview({ rows, baselineRows, allPeriods, grouping, note }: { rows: Row[]; baselineRows: Row[]; allPeriods: string[]; grouping: string; note?: React.ReactNode }) {
  const { isDark } = useTheme()
  const byPeriod: Record<string, Record<string, number>> = {}
  for (const r of rows) {
    const p = String(r.period), g = nwGroup(r), v = Number(r.balance_eur ?? 0)
    if (!byPeriod[p]) byPeriod[p] = {}
    byPeriod[p][g] = (byPeriod[p][g] ?? 0) + v
  }
  const latest = allPeriods.length ? byPeriod[allPeriods[allPeriods.length - 1]] ?? {} : {}
  const totalAssets = NW_ASSET_GROUPS.reduce((s, g) => s + (latest[g] ?? 0), 0)
  const totalLiab   = NW_LIAB_GROUPS.reduce((s, g)  => s + (latest[g] ?? 0), 0)
  const netWorth = totalAssets + totalLiab
  const xs = allPeriods.map(p => fmtPeriodLabel(p, grouping))

  // The comparison baseline is the exact Start Date (a dedicated data point the backend
  // always includes, kept out of `rows`/`allPeriods` so it never becomes a spurious chart
  // bar) — not allPeriods[0], since a bucket's end date lands a full grouping-interval after
  // Start Date, which used to make the KPI's "change since Start Date" figure disagree
  // depending on the Year/Quarter/Month toggle.
  const baseByGroup: Record<string, number> = {}
  for (const r of baselineRows) {
    const g = nwGroup(r)
    baseByGroup[g] = (baseByGroup[g] ?? 0) + Number(r.balance_eur ?? 0)
  }
  const basePeriod = baselineRows.length ? String(baselineRows[0].period) : (allPeriods.length ? allPeriods[0] : null)
  const baseNetWorth = baselineRows.length
    ? NW_ASSET_GROUPS.reduce((s, g) => s + (baseByGroup[g] ?? 0), 0) + NW_LIAB_GROUPS.reduce((s, g) => s + (baseByGroup[g] ?? 0), 0)
    : (basePeriod != null ? NW_ASSET_GROUPS.reduce((s, g) => s + (byPeriod[basePeriod]?.[g] ?? 0), 0) + NW_LIAB_GROUPS.reduce((s, g) => s + (byPeriod[basePeriod]?.[g] ?? 0), 0) : null)
  const delta = baseNetWorth != null ? netWorth - baseNetWorth : null
  // The same comparison for the other cards, so their changes add up to the net worth's (liabilities are negative: less debt is +)
  const base = baselineRows.length ? baseByGroup : basePeriod != null ? byPeriod[basePeriod] ?? {} : null
  const sinceStart = (now: number, before: number) => {
    if (!base) return undefined
    const d = now - before
    return Math.abs(d) < 0.005 ? <span className="text-slate-400">no change</span>
      : <span className={`tabular-nums ${d > 0 ? 'text-green-700' : 'text-red-600'}`}>{d > 0 ? '+' : ''}{fmtEur(d)}</span>
  }
  const pctChange = delta != null && baseNetWorth ? (delta / Math.abs(baseNetWorth)) * 100 : null
  // Periods are actual dates, and the range can span anywhere from a few weeks to decades,
  // so derive the annualization factor from real elapsed days rather than assuming a fixed
  // period length.
  const daysElapsed = basePeriod != null && allPeriods.length && basePeriod !== allPeriods[allPeriods.length - 1]
    ? (new Date(allPeriods[allPeriods.length - 1] + 'T00:00:00').getTime() - new Date(basePeriod + 'T00:00:00').getTime()) / 86400000
    : null
  const periodsPerYear = daysElapsed && daysElapsed > 0 ? 365.25 / daysElapsed : null
  const annualizedPct = pctChange != null && periodsPerYear != null ? (Math.pow(1 + pctChange / 100, periodsPerYear) - 1) * 100 : null

  return (
    <div className="space-y-4">
      {/* Net Worth gets extra width as the "hero" card; the rest stay compact so all
          six fit on one line instead of wrapping. Liabilities is shown as its own card
          (balances are stored negative) so the cards visually reconcile to Net Worth
          instead of the four asset cards alone summing to more than it. */}
      <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-[1.3fr_1fr_1fr_1fr_1fr_1fr] gap-3">
        <KpiCard label="Net Worth" value={fmtEur(netWorth)} color={netWorth >= 0 ? 'text-blue-700' : 'text-red-600'}
          tooltip={basePeriod ? `Change since ${fmtPeriodHeader(basePeriod, grouping)}, and that rate of change annualised. The other cards show their own change since then; together they add up to this one.` : undefined}
          subtitleNode={delta != null ? (
            <span className="flex flex-wrap gap-x-2 tabular-nums">
              <span className={delta >= 0 ? 'text-green-700' : 'text-red-600'}>{delta >= 0 ? '+' : ''}{fmtEur(delta)}</span>
              {annualizedPct != null && (
                <span className={annualizedPct >= 0 ? 'text-green-700' : 'text-red-600'}>({annualizedPct >= 0 ? '+' : ''}{annualizedPct.toFixed(1)}% ann.)</span>
              )}
            </span>
          ) : undefined} />
        {NW_ASSET_GROUPS.map(g => <KpiCard key={g} label={g} value={fmtEur(latest[g] ?? 0)} subtitleNode={sinceStart(latest[g] ?? 0, base?.[g] ?? 0)} compact />)}
        <KpiCard label="Liabilities" value={fmtEur(totalLiab)} color={totalLiab < 0 ? 'text-red-600' : ''}
          subtitleNode={sinceStart(totalLiab, NW_LIAB_GROUPS.reduce((s, g) => s + (base?.[g] ?? 0), 0))} compact />
      </div>
      {note}
      <Plot
        data={[
          ...NW_ASSET_GROUPS.map(g => ({ x: xs, y: allPeriods.map(p => byPeriod[p]?.[g] ?? 0), name: g, type: 'bar' as const, marker: { color: NW_GROUP_COLORS[g] } })),
          ...NW_LIAB_GROUPS.map(g => ({ x: xs, y: allPeriods.map(p => byPeriod[p]?.[g] ?? 0), name: g, type: 'bar' as const, marker: { color: NW_GROUP_COLORS[g] } })),
          { x: xs, y: allPeriods.map(p => NW_ASSET_GROUPS.reduce((s,g) => s+(byPeriod[p]?.[g]??0),0) + NW_LIAB_GROUPS.reduce((s,g) => s+(byPeriod[p]?.[g]??0),0)), name: 'Net Worth', type: 'scatter' as const, mode: 'lines+markers' as const, line: { color: '#1e40af', width: 2 }, marker: { size: 4, color: '#1e40af' }, yaxis: 'y' },
        ]}
        layout={{ barmode: 'relative' as const, height: 380, margin: { t: 10, r: 10, b: 40, l: 70 }, yaxis: { tickformat: ',.0f', tickprefix: '€' }, legend: { orientation: 'h' as const, y: -0.25 }, ...plotLayout(isDark), hovermode: 'x unified' as const }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
    </div>
  )
}

function NwAccountBalances({ rows, allPeriods, accountMeta, grouping }: { rows: Row[]; allPeriods: string[]; accountMeta: Record<string, string>; grouping: string }) {
  const [accSortKey, setAccSortKey] = useState<'name' | 'latest'>('latest')
  const [accSortDir, setAccSortDir] = useState<'asc' | 'desc'>('desc')

  const toggleAccSort = (key: 'name' | 'latest') => {
    if (accSortKey === key) setAccSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setAccSortKey(key); setAccSortDir(key === 'name' ? 'asc' : 'desc') }
  }

  const lookup: Record<string, Record<string, number>> = {}
  const idByAccount: Record<string, number> = {}
  for (const r of rows) {
    const a = String(r.accounts_name), p = String(r.period)
    if (!lookup[a]) lookup[a] = {}
    lookup[a][p] = Number(r.balance_eur ?? 0)
    if (r.accounts_id != null) idByAccount[a] = Number(r.accounts_id)
  }
  const lastPeriod = allPeriods[allPeriods.length - 1]
  const accounts = Object.keys(accountMeta)
    .filter(a => lookup[a])
    .sort((a, b) => accountMeta[a].localeCompare(accountMeta[b]) || a.localeCompare(b))
  const typeGroups: Record<string, string[]> = {}
  for (const a of accounts) {
    const t = accountMeta[a] ?? 'Other'
    if (!typeGroups[t]) typeGroups[t] = []
    typeGroups[t].push(a)
  }
  const sortAccounts = (accs: string[]) => [...accs].sort((a, b) => {
    if (accSortKey === 'name') return accSortDir === 'asc' ? a.localeCompare(b) : b.localeCompare(a)
    const av = lookup[a]?.[lastPeriod] ?? 0
    const bv = lookup[b]?.[lastPeriod] ?? 0
    return accSortDir === 'asc' ? av - bv : bv - av
  })
  const headers = allPeriods.map(p => fmtPeriodHeader(p, grouping))
  const totalsByPeriod: Record<string, number> = {}
  for (const p of allPeriods) totalsByPeriod[p] = accounts.reduce((s, a) => s + (lookup[a]?.[p] ?? 0), 0)

  return (
    <div className="space-y-4">
      <WithCopy scrollKey="nw-account-balances">
      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table data-matrix className="w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="bg-slate-50">
              <th className="text-left px-2 py-1.5 border-b border-slate-200 sticky left-0 bg-slate-50 min-w-52">
                <button type="button" onClick={() => toggleAccSort('name')} className="inline-flex items-center gap-0.5 font-semibold cursor-pointer hover:text-slate-700 select-none">
                  Account <span className={`text-[9px] ml-0.5 ${accSortKey === 'name' ? 'text-blue-500' : 'text-slate-300'}`}>{accSortKey === 'name' ? (accSortDir === 'asc' ? '▲' : '▼') : '⇅'}</span>
                </button>
              </th>
              <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold sticky left-52 bg-slate-50 whitespace-nowrap text-slate-400 text-[10px]">type</th>
              {allPeriods.map((p, i) => {
                const isLast = i === allPeriods.length - 1
                return isLast
                  ? <th key={p} className="text-right px-2 py-1.5 border-b border-slate-200 whitespace-nowrap">
                      <button type="button" onClick={() => toggleAccSort('latest')} className="inline-flex items-center gap-0.5 font-semibold cursor-pointer hover:text-slate-700 select-none flex-row-reverse w-full justify-start">
                        {headers[i]} <span className={`text-[9px] ml-0.5 ${accSortKey === 'latest' ? 'text-blue-500' : 'text-slate-300'}`}>{accSortKey === 'latest' ? (accSortDir === 'asc' ? '▲' : '▼') : '⇅'}</span>
                      </button>
                    </th>
                  : <th key={p} className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold whitespace-nowrap">{headers[i]}</th>
              })}
            </tr>
          </thead>
          <tbody>
            {Object.entries(typeGroups).map(([type, accs]) => (
              <React.Fragment key={type}>
                <tr className="bg-slate-100">
                  <td className="px-2 py-1 text-slate-500 uppercase text-xs tracking-wide sticky left-0 bg-slate-100">{type.toUpperCase()}</td>
                  <td className="px-2 py-1 text-slate-400 sticky left-52 bg-slate-100 text-[10px]">group</td>
                  {allPeriods.map(p => <td key={p} className="px-2 py-1 text-slate-300 text-right">—</td>)}
                </tr>
                {sortAccounts(accs).map(acc => (
                  <tr key={acc} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="px-2 py-1.5 pl-5 sticky left-0 bg-white"><AccountLink id={idByAccount[acc]} name={acc} type={accountMeta[acc]} /></td>
                    <td className="px-2 py-1.5 text-slate-400 sticky left-52 bg-white text-[10px]">account</td>
                    {allPeriods.map(p => {
                      const v = lookup[acc]?.[p]
                      if (v == null) return <td key={p} className="text-right px-2 py-1.5 text-slate-300">—</td>
                      return <td key={p} className={`text-right px-2 py-1.5 tabular-nums ${v < 0 ? 'text-red-600' : 'text-slate-700'}`}>{fmtEur(v)}</td>
                    })}
                  </tr>
                ))}
              </React.Fragment>
            ))}
          </tbody>
          <tfoot className="sticky bottom-0 z-10">
            <tr className="bg-slate-100 border-t-2 border-slate-300 font-semibold">
              <td className="px-2 py-1.5 sticky left-0 bg-slate-100">TOTAL</td>
              <td className="px-2 py-1.5 text-slate-400 sticky left-52 bg-slate-100 text-[10px]"></td>
              {allPeriods.map(p => {
                const v = totalsByPeriod[p]
                return <td key={p} className={`text-right px-2 py-1.5 tabular-nums ${v < 0 ? 'text-red-600' : 'text-slate-700'}`}>{fmtEur(v)}</td>
              })}
            </tr>
          </tfoot>
        </table>
      </div>
      </WithCopy>
    </div>
  )
}

function NwSummaryByType({ rows, allPeriods, grouping }: { rows: Row[]; allPeriods: string[]; grouping: string }) {
  const totals: Record<string, Record<string, number>> = {}
  for (const r of rows) {
    const g = nwGroup(r), p = String(r.period), v = Number(r.balance_eur ?? 0)
    if (!totals[g]) totals[g] = {}
    totals[g][p] = (totals[g][p] ?? 0) + v
  }

  const periodData = allPeriods.map(p => {
    const assets = NW_ASSET_GROUPS.reduce((s,g) => s+(totals[g]?.[p]??0),0)
    const liab   = NW_LIAB_GROUPS.reduce((s,g)  => s+(totals[g]?.[p]??0),0)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const row: Record<string, any> = { period: p, total_assets: assets, total_liabilities: liab, net_worth: assets + liab }
    NW_ASSET_GROUPS.forEach(g => { row[g] = totals[g]?.[p]??0 })
    NW_LIAB_GROUPS.forEach(g  => { row[g] = totals[g]?.[p]??0 })
    return row
  })
  const { sorted: sortedPeriods, sortKey: nwSK, sortDir: nwSD, toggleSort: nwSort } = useSortTable(periodData, 'period', 'desc')

  return (
    <div className="space-y-3">
      <WithCopy>
      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="bg-slate-50">
              <ColHeader label="Period" sortKey="period" currentKey={nwSK} currentDir={nwSD} onSort={nwSort} align="left" className="border-b border-slate-200 sticky left-0 bg-slate-50 min-w-16" />
              {NW_ASSET_GROUPS.map(g => <ColHeader key={g} label={g} sortKey={g} currentKey={nwSK} currentDir={nwSD} onSort={nwSort} align="right" className="border-b border-slate-200 whitespace-nowrap" />)}
              {NW_LIAB_GROUPS.map(g => <ColHeader key={g} label={g} sortKey={g} currentKey={nwSK} currentDir={nwSD} onSort={nwSort} align="right" className="border-b border-slate-200 whitespace-nowrap text-red-600" />)}
              <ColHeader label="Total Assets" sortKey="total_assets" currentKey={nwSK} currentDir={nwSD} onSort={nwSort} align="right" className="border-b border-slate-200 whitespace-nowrap border-l border-slate-300" />
              <ColHeader label="Total Liabilities" sortKey="total_liabilities" currentKey={nwSK} currentDir={nwSD} onSort={nwSort} align="right" className="border-b border-slate-200 whitespace-nowrap text-red-600" />
              <ColHeader label="Net Worth" sortKey="net_worth" currentKey={nwSK} currentDir={nwSD} onSort={nwSort} align="right" className="border-b border-slate-200 whitespace-nowrap text-blue-700" />
            </tr>
          </thead>
          <tbody>
            {sortedPeriods.map(pr => {
              const { period: p, total_assets: assets, total_liabilities: liab, net_worth: nw } = pr
              return (
                <tr key={p} className="border-b border-slate-100 hover:bg-slate-50">
                  <td className="px-2 py-1.5 font-medium sticky left-0 bg-white">{fmtPeriodHeader(p, grouping)}</td>
                  {NW_ASSET_GROUPS.map(g => <td key={g} className="text-right px-2 py-1.5 tabular-nums">{fmtEur(pr[g])}</td>)}
                  {NW_LIAB_GROUPS.map(g => {
                    const v = pr[g]
                    return <td key={g} className={`text-right px-2 py-1.5 tabular-nums ${v < 0 ? 'text-red-600' : ''}`}>{fmtEur(v)}</td>
                  })}
                  <td className="text-right px-2 py-1.5 tabular-nums font-medium text-blue-700 border-l border-slate-200">{fmtEur(assets)}</td>
                  <td className={`text-right px-2 py-1.5 tabular-nums font-medium ${liab < 0 ? 'text-red-600' : ''}`}>{fmtEur(liab)}</td>
                  <td className={`text-right px-2 py-1.5 tabular-nums font-bold ${nw >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(nw)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      </WithCopy>
    </div>
  )
}

function NwDetailAnalysis({ rows, allPeriods, grouping }: { rows: Row[]; allPeriods: string[]; accountMeta: Record<string, string>; grouping: string }) {
  const { isDark } = useTheme()
  const [selectedPeriod, setSelectedPeriod] = usePersist('nw_detail_period', '')
  const period = (selectedPeriod && allPeriods.includes(selectedPeriod)) ? selectedPeriod : (allPeriods[allPeriods.length - 1] ?? '')
  const periodRows = rows.filter(r => String(r.period) === period)
  const byGroup: Record<string, number> = {}
  for (const r of periodRows) {
    const g = nwGroup(r)
    byGroup[g] = (byGroup[g] ?? 0) + Number(r.balance_eur ?? 0)
  }
  const assets = NW_ASSET_GROUPS.reduce((s,g) => s+(byGroup[g]??0),0)
  const liab   = NW_LIAB_GROUPS.reduce((s,g)  => s+(byGroup[g]??0),0)
  const nw = assets + liab
  const donutGroups = NW_ASSET_GROUPS.filter(g => (byGroup[g] ?? 0) > 0)
  return (
    <div className="space-y-4">
      <div>
        <label className="text-xs font-medium text-slate-500 block mb-1">Select Period:</label>
        <select className="rounded-md border border-slate-300 px-3 py-1.5 text-sm w-48"
          value={period} onChange={e => setSelectedPeriod(e.target.value)}>
          {[...allPeriods].reverse().map(p => <option key={p} value={p}>{fmtPeriodHeader(p, grouping)}</option>)}
        </select>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <KpiCard label="Net Worth" value={fmtEur(nw)} color={nw >= 0 ? 'text-blue-700' : 'text-red-600'} />
        {NW_ASSET_GROUPS.map(g => <KpiCard key={g} label={g} value={fmtEur(byGroup[g] ?? 0)} />)}
        <KpiCard label="Liabilities" value={fmtEur(liab)} color={liab < 0 ? 'text-red-600' : ''} />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
        <div>
          <h3 className="text-sm font-semibold text-slate-700 mb-2">Net Worth Breakdown — {fmtPeriodHeader(period, grouping)}</h3>
          <Plot
            data={[{ values: donutGroups.map(g => byGroup[g]??0), labels: donutGroups, type: 'pie' as const, hole: 0.45,
              marker: { colors: donutGroups.map(g => NW_GROUP_COLORS[g]) },
              textinfo: 'label+percent' as const, hovertemplate: '%{label}: €%{value:,.2f}<extra></extra>' }]}
            layout={{ height: 340, margin: { t: 10, b: 10, l: 10, r: 10 }, showlegend: false, ...plotLayout(isDark) }}
            config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
        </div>
        <WithCopy>
          <table className="w-full text-sm border-collapse">
            <thead><tr className="bg-slate-50 text-xs text-slate-500 uppercase">
              <th className="px-3 py-2 text-left">Category</th>
              <th className="px-3 py-2 text-right">Value (€)</th>
              <th className="px-3 py-2 text-right">% of NW</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {NW_ALL_GROUPS.map(g => {
                const v = byGroup[g] ?? 0
                if (v === 0) return null
                const pct = nw !== 0 ? (v / nw * 100).toFixed(2) + '%' : '—'
                return (
                  <tr key={g} className="hover:bg-slate-50">
                    <td className="px-3 py-2 flex items-center gap-2">
                      <span className="w-3 h-3 rounded-sm inline-block shrink-0" style={{ backgroundColor: NW_GROUP_COLORS[g] }} />
                      {g}
                    </td>
                    <td className={`px-3 py-2 text-right tabular-nums ${v < 0 ? 'text-red-600' : ''}`}>{fmtEur(v)}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${v < 0 ? 'text-red-600' : ''}`}>{pct}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </WithCopy>
      </div>
    </div>
  )
}

// ── Funds Flow ────────────────────────────────────────────────────────────────
// A Sankey of one period: income by category into the accounts, transfers between them, spending by category out of them (api: /reports/funds-flow).
const FLOW_COLORS = { income: 'rgba(22,163,74,0.45)', transfer: 'rgba(100,116,139,0.45)', spending: 'rgba(220,38,38,0.4)', moved_in: 'rgba(100,116,139,0.45)', moved_out: 'rgba(100,116,139,0.45)', balance: 'rgba(217,119,6,0.35)' }
const ADDED = 'Added to balances', TAKEN = 'Taken from balances'

function FundsFlowSection() {
  const { isDark } = useTheme()
  const today = todayLocal()
  const [range, setRange] = usePersist<'ytd' | '12m' | 'last-year' | 'custom'>('ff_range', 'ytd')
  const [customStart, setCustomStart] = usePersist('ff_start', `${today.slice(0, 4)}-01-01`)
  const [customEnd, setCustomEnd] = usePersist('ff_end', today)
  const [group, setGroup] = usePersist<'type' | 'institution' | 'account'>('ff_group', 'type')
  const [netTwoWay, setNetTwoWay] = usePersist('ff_net', true)
  const [maxCats, setMaxCats] = usePersist('ff_max_cats', 10)
  const y = Number(today.slice(0, 4))
  const [start, end] = range === 'ytd' ? [`${y}-01-01`, today]
    : range === '12m' ? [toLocalISODate(new Date(new Date(today + 'T00:00:00').setFullYear(y - 1))), today]
    : range === 'last-year' ? [`${y - 1}-01-01`, `${y - 1}-12-31`] : [customStart, customEnd]
  const { data, isLoading, error } = useQuery({ queryKey: ['funds-flow', start, end, group, maxCats], queryFn: () => getFundsFlow(start, end, group, maxCats) })

  const sankey = useMemo(() => {
    if (!data) return null
    let links = data.links
    if (netTwoWay) {   // money that went both ways between two account groups is drawn once, as the difference
      const t = new Map<string, number>()
      for (const l of links) if (l.kind === 'transfer') t.set(`${l.source}\u0000${l.target}`, l.value)
      links = links.flatMap(l => {
        if (l.kind !== 'transfer') return [l]
        const back = t.get(`${l.target}\u0000${l.source}`) ?? 0
        return l.value - back >= 0.5 ? [{ ...l, value: Math.round((l.value - back) * 100) / 100 }] : []
      })
    }
    const key = (n: string, side: 'src' | 'dst', kind: string) => {
      if (side === 'src') return kind === 'income' ? `in:${n}` : kind === 'moved_in' ? `from:${n}` : `acc:${n}`
      return kind === 'spending' ? `out:${n}` : kind === 'moved_out' ? `to:${n}` : `acc:${n}`
    }
    const ids: string[] = []
    const idx = (k: string) => { let i = ids.indexOf(k); if (i < 0) { ids.push(k); i = ids.length - 1 } return i }
    const src: number[] = [], dst: number[] = [], val: number[] = [], col: string[] = []
    for (const l of links) {
      src.push(idx(key(l.source, 'src', l.kind))); dst.push(idx(key(l.target, 'dst', l.kind))); val.push(l.value); col.push(FLOW_COLORS[l.kind])
    }
    // What came into a box and did not leave it stayed there, and what left without coming in was there before: drawn too, so that every box adds up
    const left = new Map<string, number>()
    for (const l of links) {
      const s = key(l.source, 'src', l.kind), t = key(l.target, 'dst', l.kind)
      if (s.startsWith('acc:')) left.set(s, (left.get(s) ?? 0) - l.value)
      if (t.startsWith('acc:')) left.set(t, (left.get(t) ?? 0) + l.value)
    }
    for (const [box, v] of left) if (Math.abs(v) >= 1) {
      src.push(v > 0 ? idx(box) : idx(`bal:${TAKEN}`)); dst.push(v > 0 ? idx(`bal:${ADDED}`) : idx(box)); val.push(Math.round(Math.abs(v) * 100) / 100); col.push(FLOW_COLORS.balance)
    }
    const label = ids.map(k => k.slice(k.indexOf(':') + 1))
    const color = ids.map(k => k.startsWith('in:') ? '#16a34a' : k.startsWith('out:') ? '#dc2626' : k.startsWith('bal:') ? '#d97706' : k.startsWith('acc:') ? '#2563eb' : '#64748b')
    return { src, dst, val, col, label, color, n: ids.length }
  }, [data, netTwoWay])

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 max-w-4xl">
        Where your money came from, which accounts it passed through and where it went: income by category flows into your accounts (green),
        transfers move it between them (grey) and spending by category flows out (red). Amounts in EUR at each day's rate. Investment dividends and
        interest count as income; buying and selling securities, and price changes, are not shown. What stayed in the accounts, or came out of money
        they already had, is orange, so every box adds up. Grey boxes at the sides are money that is neither income nor spending, such as a pension paid out.
      </p>
      <div className="flex flex-wrap items-end gap-3 text-xs">
        <label className="flex flex-col gap-0.5 text-slate-500">Period
          <select className="border border-slate-200 rounded px-2 py-1 bg-transparent text-sm" value={range} onChange={e => setRange(e.target.value as typeof range)}>
            <option value="ytd">Year to date</option><option value="12m">Last 12 months</option><option value="last-year">Last year</option><option value="custom">Custom</option>
          </select>
        </label>
        {range === 'custom' && <>
          <label className="flex flex-col gap-0.5 text-slate-500">From<Input type="date" value={customStart} onChange={e => setCustomStart(e.target.value)} /></label>
          <label className="flex flex-col gap-0.5 text-slate-500">To<Input type="date" value={customEnd} onChange={e => setCustomEnd(e.target.value)} /></label>
        </>}
        <label className="flex flex-col gap-0.5 text-slate-500">Accounts
          <select className="border border-slate-200 rounded px-2 py-1 bg-transparent text-sm" value={group} onChange={e => setGroup(e.target.value as typeof group)}>
            <option value="type">By type</option><option value="institution">By institution</option><option value="account">One by one</option>
          </select>
        </label>
        <label className="flex flex-col gap-0.5 text-slate-500">Categories shown
          <select className="border border-slate-200 rounded px-2 py-1 bg-transparent text-sm" value={maxCats} onChange={e => setMaxCats(Number(e.target.value))}>
            {[5, 10, 15, 25].map(n => <option key={n} value={n}>{n} largest</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1 pb-1.5"><input type="checkbox" checked={netTwoWay} onChange={e => setNetTwoWay(e.target.checked)} />
          <Tooltip text="When money moved both ways between two account groups, draw only the difference, in the direction it went.">Net two-way transfers</Tooltip></label>
      </div>
      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div>
        : error ? <p className="text-sm text-red-600">Could not load: {String((error as Error).message)}</p>
        : data && sankey && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <KpiCard label="Income" value={fmtEur(data.income_total)} color="text-green-700" />
            <KpiCard label="Spending" value={fmtEur(data.spending_total)} color="text-red-600" />
            <KpiCard label="Net" value={fmtEur(data.net)} color={data.net >= 0 ? 'text-blue-700' : 'text-red-600'} subtitle={data.income_total ? `${fmtNum(data.net / data.income_total * 100, 1)}% of income kept` : undefined} />
            <KpiCard label="Moved within a group" value={fmtEur(data.internal_transfers)} tooltip="Transfers between two accounts of the same group (for example two current accounts) — not drawn, since they start and end at the same node." />
          </div>
          {sankey.n ? (
            <Plot
              data={[{ type: 'sankey', arrangement: 'snap', valueformat: ',.0f', valuesuffix: ' €',
                node: { label: sankey.label, color: sankey.color, pad: 14, thickness: 16, line: { width: 0 } },
                link: { source: sankey.src, target: sankey.dst, value: sankey.val, color: sankey.col } }]}
              layout={{ height: Math.max(420, Math.min(1100, sankey.n * 26)), margin: { t: 10, b: 10, l: 10, r: 10 }, font: { size: 11 }, ...plotLayout(isDark) }}
              config={{ displayModeBar: false }} style={{ width: '100%' }}
            />
          ) : <p className="text-sm text-slate-400 py-8 text-center">No income, spending or transfers in this period.</p>}
        </>
      )}
    </div>
  )
}

function NetWorthSection() {
  const [tab, setTab] = usePersist('nw_tab', 'Overview')
  const [startDate, setStartDate] = usePersist('nw_startDate', '2000-01-01')
  const today = todayLocal()
  const [endDate, setEndDate] = usePersist('nw_endDate', today)
  const [grouping, setGrouping] = usePersist<'year'|'quarter'|'month'>('nw_grouping', 'year')
  const [showZeroBalance, setShowZeroBalance] = usePersist('nw_showZeroBalance', false)
  // Unlike Dashboard's own "Show Disabled" toggle (which defaults off, since it's a current-
  // snapshot view), this report is historical — closed/inactive accounts still had real
  // balances in the past, so excluding them by default would silently understate history.
  const [showInactive, setShowInactive] = usePersist('nw_showInactive', true)
  const [ytdMode, setYtdMode] = usePersist('nw_ytdMode', false)
  const { isAdmin } = useRole()
  const [showOwed, setShowOwed] = usePersist('nw_showOwed', true)

//  const ytdStart = `${today.slice(0, 4)}-01-01`
  const ytdStart = `${parseInt(today.slice(0, 4)) - 1}-12-31`;
  const effStart   = ytdMode ? ytdStart : startDate
  const effEnd     = ytdMode ? today    : endDate
  const effGrouping: 'year'|'quarter'|'month' = ytdMode ? 'month' : grouping
  const [presetAccountIds, setPresetAccountIds] = useState<number[] | undefined>(undefined)

  const { data: rawData = [], isLoading } = useQuery({
    queryKey: ['nw-by-account', effStart, effEnd, effGrouping],
    queryFn: () => getNetWorthByAccount(effStart, effEnd, effGrouping),
  })
  // is_baseline rows are a dedicated "as of Start Date" data point used only for the Overview
  // KPI's delta calc. is_display_period marks the genuine chart/table buckets — usually the
  // complement of is_baseline, but when Start Date falls exactly on a bucket boundary (e.g.
  // Year grouping with a Dec 31 start) the backend returns ONE row that's both, so it's
  // filtered independently here rather than assuming the two are mutually exclusive.
  const allRows = useMemo(() => (rawData as Row[]).filter(r => r.is_display_period), [rawData])
  const baselineRowsRaw = useMemo(() => (rawData as Row[]).filter(r => r.is_baseline), [rawData])

  const accountMeta = useMemo(() => {
    const m: Record<string, string> = {}
    for (const r of allRows) m[String(r.accounts_name)] = String(r.accounts_type)
    return m
  }, [allRows])
  const accountActive = useMemo(() => {
    const m: Record<string, boolean> = {}
    for (const r of allRows) m[String(r.accounts_name)] = r.is_active !== false
    return m
  }, [allRows])
  const allPeriods = useMemo(() => [...new Set(allRows.map(r => String(r.period)))].sort(), [allRows])

  // presetAccountIds === undefined means "Full Portfolio" (the preset bar's own
  // sentinel) — include everything, matching this report's original default.
  const isIncluded = useCallback((r: Row) =>
    presetAccountIds === undefined || presetAccountIds.includes(Number(r.accounts_id)), [presetAccountIds])

  const accountTotals = useMemo(() => {
    const t: Record<string, number> = {}
    for (const r of allRows) { const n = String(r.accounts_name); t[n] = (t[n]??0) + Math.abs(Number(r.balance_eur??0)) }
    return t
  }, [allRows])
  const isZero = (name: string) => (accountTotals[name] ?? 0) < 0.01

  const filteredRows = useMemo(() =>
    allRows.filter(r => {
      const n = String(r.accounts_name)
      return isIncluded(r) && (showZeroBalance || !isZero(n)) && (showInactive || accountActive[n] !== false)
    }), [allRows, isIncluded, showZeroBalance, showInactive, accountActive])

  // Preset and active/inactive filters apply here too, but deliberately NOT the zero-balance
  // one: isZero() classifies an account by summing its balance across allRows' sampled dates,
  // which differ by grouping (Year sampling only checks each Dec 31, Quarter checks every
  // quarter-end, etc.) — so the same account could be "zero" under one grouping's sample and
  // not under another's, silently changing which accounts count toward the KPI's Start Date
  // baseline depending on the Year/Quarter/Month toggle. The zero filter's actual job (hiding
  // uninteresting rows from the chart/table) doesn't apply here anyway since baseline rows are
  // never rendered as their own row — only summed into one KPI number.
  const filteredBaselineRows = useMemo(() =>
    baselineRowsRaw.filter(r => {
      const n = String(r.accounts_name)
      return isIncluded(r) && (showInactive || accountActive[n] !== false)
    }), [baselineRowsRaw, isIncluded, showInactive, accountActive])

  const inactiveIds = useMemo(() => new Set(allRows.filter(r => r.is_active === false).map(r => Number(r.accounts_id))), [allRows])
  const ratingIncludes = useCallback((id: number) =>
    (presetAccountIds === undefined || presetAccountIds.includes(id)) && (showInactive || !inactiveIds.has(id)), [presetAccountIds, showInactive, inactiveIds])

  const hiddenZeroCount = useMemo(() =>
    allRows.filter((r, i, arr) => arr.findIndex(x => x.accounts_name === r.accounts_name) === i)
      .filter(r => isIncluded(r) && isZero(String(r.accounts_name)) && (showInactive || accountActive[String(r.accounts_name)] !== false)).length,
    [allRows, isIncluded, showZeroBalance, showInactive, accountActive])

  const hiddenInactiveCount = useMemo(() =>
    allRows.filter((r, i, arr) => arr.findIndex(x => x.accounts_name === r.accounts_name) === i)
      .filter(r => isIncluded(r) && accountActive[String(r.accounts_name)] === false).length,
    [allRows, isIncluded, accountActive])

  return (
    <div className="space-y-3">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-3 pb-3 border-b border-slate-100">
        <ChkBox label="YTD" checked={ytdMode} onChange={setYtdMode} />
        <div className={`flex items-center gap-1.5 ${ytdMode ? 'opacity-40 pointer-events-none' : ''}`}>
          <label className="text-xs text-slate-500 whitespace-nowrap">Start Date</label>
          <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={effStart} onChange={e => setStartDate(e.target.value)} />
        </div>
        <div className={`flex items-center gap-1.5 ${ytdMode ? 'opacity-40 pointer-events-none' : ''}`}>
          <label className="text-xs text-slate-500 whitespace-nowrap">End Date</label>
          <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={effEnd} onChange={e => setEndDate(e.target.value)} />
        </div>
        <div className={`flex rounded border border-slate-300 overflow-hidden text-xs ${ytdMode ? 'opacity-40 pointer-events-none' : ''}`}>
          {(['year','quarter','month'] as const).map(g => (
            <button key={g} onClick={() => setGrouping(g)}
              className={`px-3 py-1 font-medium capitalize ${effGrouping === g ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
              {g.charAt(0).toUpperCase() + g.slice(1)}
            </button>
          ))}
        </div>
        <ChkBox label="Show zero-balance accounts" checked={showZeroBalance} onChange={setShowZeroBalance} />
        <ChkBox label="Show inactive accounts" checked={showInactive} onChange={setShowInactive} />
        {isAdmin && tab === 'Overview' && <ChkBox label="Show Owed to me" checked={showOwed} onChange={setShowOwed} />}
        {allPeriods.length > 0 && <ExplainNetWorth start={effStart} end={effEnd < today ? effEnd : today} accounts={presetAccountIds} />}
      </div>

      {/* Account Selection */}
      <PortfolioPresetBar reportScope="net_worth" eligibleTypes={ALL_ACCOUNT_TYPES} onChange={setPresetAccountIds} />

      {/* Zero-balance warning */}
      {!showZeroBalance && hiddenZeroCount > 0 && (
        <Notice>
          {hiddenZeroCount} selected account(s) have zero balance and might be hidden (enable 'Show zero-balance accounts' or click{' '}
          <button onClick={() => setShowZeroBalance(true)} className="text-blue-600 hover:underline whitespace-nowrap">🔄 Refresh Data</button>)
        </Notice>
      )}

      {/* Inactive-accounts warning */}
      {!showInactive && hiddenInactiveCount > 0 && (
        <Notice>
          {hiddenInactiveCount} selected account(s) are inactive and excluded — this may not match Dashboard, which has its own separate "Show Disabled" toggle (enable 'Show inactive accounts' here to include them).
        </Notice>
      )}

      {/* Sub-tabs */}
      <SubTabs tabs={['Overview', 'Account Balances', 'Summary per Type', 'Liquid / Illiquid', 'Credit Rating', 'Detail Analysis']} active={String(tab)} onChange={v => setTab(v as typeof tab)} />

      {isLoading
        ? <div className="flex justify-center py-12"><Spinner /></div>
        : <>
            {tab === 'Overview'          && <NwOverview rows={filteredRows} baselineRows={filteredBaselineRows} allPeriods={allPeriods} grouping={effGrouping}
              note={isAdmin && showOwed ? <OwedLine accountIds={presetAccountIds} /> : undefined} />}
            {tab === 'Account Balances'  && <NwAccountBalances rows={filteredRows} allPeriods={allPeriods} accountMeta={Object.fromEntries(Object.entries(accountMeta).filter(([n]) => filteredRows.some(r => String(r.accounts_name) === n)))} grouping={effGrouping} />}
            {tab === 'Summary per Type'  && <NwSummaryByType rows={filteredRows} allPeriods={allPeriods} grouping={effGrouping} />}
            {tab === 'Liquid / Illiquid' && <NwLiquidity rows={filteredRows} allPeriods={allPeriods} grouping={effGrouping} />}
            {tab === 'Credit Rating'     && <CreditRating endDate={effEnd} includes={ratingIncludes} />}
            {tab === 'Detail Analysis'   && <NwDetailAnalysis rows={filteredRows} allPeriods={allPeriods} accountMeta={accountMeta} grouping={effGrouping} />}
          </>
      }
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 2. INVESTMENT POSITIONS
// ════════════════════════════════════════════════════════════════════════════
function InvPositionsGraph({ startDate, accountIds }: { startDate: string; accountIds?: number[] }) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data = [], isLoading } = useQuery({
    queryKey: ['inv-positions-history', startDate, accountIds],
    queryFn: () => getInvestmentPositionsHistory(startDate, accountIds),
    refetchInterval: liveRefetchMs,
  })
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const rows = data as Row[]
  const accounts = [...new Set(rows.map(r => String(r.accounts_name)))]
  const dates = [...new Set(rows.map(r => String(r.date)))].sort()
  const lookup: Record<string, Record<string, number>> = {}
  for (const r of rows) {
    const a = String(r.accounts_name); const d = String(r.date)
    if (!lookup[a]) lookup[a] = {}
    lookup[a][d] = Number(r.value_eur ?? 0)
  }
  // Forward-fill each account only between its first and last data points.
  // Before the first point → null (account not yet open).
  // After the last point  → null (account closed / no holdings).
  // Gaps in between       → carry the last known value (sparse snapshots).
  function forwardFill(a: string): (number | null)[] {
    const lastIdx = dates.reduce((max, d, i) => (lookup[a]?.[d] != null ? i : max), -1)
    let last: number | null = null
    return dates.map((d, i) => {
      if (lookup[a]?.[d] != null) last = lookup[a][d]
      return i <= lastIdx ? last : null
    })
  }
  const colors = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4']
  const filled = Object.fromEntries(accounts.map(a => [a, forwardFill(a)]))
  const traces = accounts.map((a, i) => ({
    x: dates, y: filled[a],
    name: a, type: 'scatter' as const, mode: 'lines' as const,
    line: { color: colors[i % colors.length], width: 1.5 },
    connectgaps: false,
  }))
  const totalByDate = dates.map((_, i) => accounts.reduce((s, a) => s + (filled[a][i] ?? 0), 0))
  traces.push({ x: dates, y: totalByDate, name: 'Total', type: 'scatter', mode: 'lines', line: { color: '#1e3a8a', width: 2.5, dash: 'dot' } as unknown as typeof traces[0]['line'], connectgaps: false })
  const latestTotal = totalByDate[totalByDate.length - 1] ?? 0
  return (
    <div className="space-y-4">
      <KpiCard label="Current Portfolio Value" value={fmtEur(latestTotal)} color="text-blue-700" />
      <Plot data={traces}
        layout={{ height: 380, margin: { t: 10, r: 10, b: 160, l: 70 }, yaxis: { tickformat: ',.0f', tickprefix: '€' }, legend: { orientation: 'h', y: -0.45, x: 0.5, xanchor: 'center' }, hovermode: 'x unified', ...plotLayout(isDark) }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
    </div>
  )
}

function InvPositionsSummary({ startDate, accountIds }: { startDate: string; accountIds?: number[] }) {
  const liveRefetchMs = useLiveRefetchInterval()
  const { data = [], isLoading } = useQuery({
    queryKey: ['inv-positions-history', startDate, accountIds],
    queryFn: () => getInvestmentPositionsHistory(startDate, accountIds),
    refetchInterval: liveRefetchMs,
  })
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const rows = data as Row[]
  return <PivotTable data={rows} groupBy="accounts_name" colKey="date" valKey="value_eur" showTotal={false} idKey="accounts_id" linkType="Brokerage" />
}

// ── Portfolio X-Ray ──────────────────────────────────────────────────────────
// Look-through ETF/Mutual Fund composition (cached via "Download Fund Composition"
// on MarketData/SecurityDetail Downloads tabs) blended with direct stock/bond
// holdings — see api/routers/reports.py's xray/* endpoints for the blend logic.

// Totals for the Portfolio Analysis summary tables: the sum of what is listed and, with a compare date, the as-of total and its change.
const sumVal = (list: Row[]) => list.reduce((t, r) => t + Number(r.value_eur ?? 0), 0)
function CompareTotalCells({ current, asOf, withPp = false }: { current: number; asOf: number; withPp?: boolean }) {
  const d = current - asOf
  return (
    <>
      <td className="px-2 py-1.5 text-right tabular-nums text-slate-600 bg-amber-50 border-t border-slate-200">{fmtEur(asOf)}</td>
      <td className={`px-2 py-1.5 text-right tabular-nums bg-amber-50 border-t border-slate-200 ${d > 0 ? 'text-green-600' : d < 0 ? 'text-red-500' : ''}`}>{d > 0 ? '+' : ''}{fmtEur(d)}</td>
      {withPp && <td className="px-2 py-1.5 bg-amber-50 border-t border-slate-200"></td>}
    </>
  )
}
const TOTAL_TR = 'font-semibold text-slate-700 bg-slate-50'
const TOTAL_TD = 'px-2 py-1.5 border-t border-slate-200'

const SECTOR_NO_INDUSTRY_BUCKET = 'Fund Look-Through (No Industry Data)'

function XraySectorWeightingTab({ accountIds, compareDate }: { accountIds?: number[]; compareDate?: string }) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data, isLoading } = useQuery({ queryKey: ['xray', 'sector-weighting', accountIds, compareDate], queryFn: () => getXraySectorWeighting(accountIds, compareDate), refetchInterval: liveRefetchMs })
  const resp = data as { summary: Row[]; detail: Row[]; compare?: { summary: Row[] }; compare_date?: string } | undefined
  const rows = resp?.summary ?? []
  const detail = resp?.detail ?? []
  const compareMap = useMemo(() => {
    const m: Record<string, Row> = {}
    for (const r of resp?.compare?.summary ?? []) m[String(r.sector)] = r
    return m
  }, [resp])
  const { sorted, sortKey, sortDir, toggleSort } = useSortTable(rows, 'value_eur', 'desc')
  const [selectedSector, setSelectedSector] = useState<string | null>(null)
  const [selectedIndustry, setSelectedIndustry] = useState<string | null>(null)
  const selectSector = (sec: string) => {
    setSelectedSector(c => c === sec ? null : sec)
    setSelectedIndustry(null)
  }
  const sectorDetailRows = selectedSector ? detail.filter(r => String(r.sector) === selectedSector) : []
  const sectorTotal = sectorDetailRows.reduce((s, r) => s + Number(r.value_eur ?? 0), 0)

  // Industry-level rollup within the selected sector — direct holdings carry a
  // real Industry; fund look-through rows (Yahoo's sector weightings have no
  // industry breakdown) group into one bucket instead of being dropped.
  const industryRows = useMemo(() => {
    const byIndustry = new Map<string, number>()
    for (const r of sectorDetailRows) {
      const ind = r.industry ? String(r.industry) : SECTOR_NO_INDUSTRY_BUCKET
      byIndustry.set(ind, (byIndustry.get(ind) ?? 0) + Number(r.value_eur ?? 0))
    }
    return [...byIndustry.entries()]
      .map(([industry, value_eur]) => ({ industry, value_eur, pct: sectorTotal ? value_eur / sectorTotal * 100 : 0 }))
      .sort((a, b) => b.value_eur - a.value_eur)
  }, [sectorDetailRows, sectorTotal])

  const industryDetailRows = selectedIndustry
    ? sectorDetailRows.filter(r => (r.industry ? String(r.industry) : SECTOR_NO_INDUSTRY_BUCKET) === selectedIndustry)
    : []
  const industryTotal = industryDetailRows.reduce((s, r) => s + Number(r.value_eur ?? 0), 0)

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  return (
    <div className="space-y-4">
      <Plot
        data={[
          {
            x: rows.map(r => Number(r.value_eur)), y: rows.map(r => String(r.sector)),
            type: 'bar', orientation: 'h', text: rows.map(r => fmtEur(Number(r.value_eur))), textposition: 'outside',
            name: 'Current',
            marker: { color: rows.map(r => String(r.sector) === selectedSector ? '#1d4ed8' : '#3b82f6') },
          },
          ...(compareDate ? [{
            x: rows.map(r => { const c = compareMap[String(r.sector)]; return c ? Number(c.value_eur) : null }),
            y: rows.map(r => String(r.sector)),
            type: 'bar' as const, orientation: 'h' as const,
            text: rows.map(r => { const c = compareMap[String(r.sector)]; return c ? fmtEur(Number(c.value_eur)) : '' }),
            textposition: 'outside' as const,
            name: `As of ${fmtDateOrMonth(compareDate)}`,
            marker: { color: '#a3a3a3' },
          }] : []),
        ]}
        layout={{ height: Math.max(280, rows.length * 32), margin: { t: 10, r: 100, b: 40, l: 220 }, xaxis: { tickformat: ',.0f', tickprefix: '€' }, barmode: 'group', showlegend: !!compareDate, legend: { orientation: 'h', y: -0.1 }, ...plotLayout(isDark) }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }}
        onClick={(e: { points?: { y?: string }[] }) => {
          const label = e?.points?.[0]?.y
          if (label) selectSector(label)
        }} />
      <WithCopy>
      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="bg-slate-50 text-xs text-slate-500">
              <ColHeader label="Sector" sortKey="sector" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
              <ColHeader label="Value (€)" sortKey="value_eur" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
              <ColHeader label="Weight %" sortKey="pct" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
              {compareDate && <>
                <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">As of {fmtDateOrMonth(compareDate)} (€)</th>
                <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ Value (€)</th>
                <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ pp</th>
              </>}
            </tr>
          </thead>
          <tbody>
            {sorted.map((r, i) => {
              const sec = String(r.sector)
              const cmp = compareMap[sec]
              const cmpValue = cmp ? Number(cmp.value_eur) : null
              const cmpDeltaValue = cmpValue != null ? Number(r.value_eur) - cmpValue : null
              const cmpDeltaPct = cmp ? Number(r.pct) - Number(cmp.pct) : null
              return (
                <tr key={i} onClick={() => selectSector(sec)}
                  className={`border-b border-slate-100 hover:bg-slate-50 cursor-pointer ${selectedSector === sec ? 'bg-blue-50' : ''}`}>
                  <td className="px-2 py-1.5">{sec}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.value_eur))}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(Number(r.pct))}</td>
                  {compareDate && <>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500 bg-amber-50/50">{cmpValue != null ? fmtEur(cmpValue) : '—'}</td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDeltaValue != null && cmpDeltaValue > 0 ? 'text-green-600' : cmpDeltaValue != null && cmpDeltaValue < 0 ? 'text-red-500' : ''}`}>
                      {cmpDeltaValue != null ? `${cmpDeltaValue > 0 ? '+' : ''}${fmtEur(cmpDeltaValue)}` : '—'}
                    </td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDeltaPct != null && cmpDeltaPct > 0 ? 'text-green-600' : cmpDeltaPct != null && cmpDeltaPct < 0 ? 'text-red-500' : ''}`}>
                      {cmpDeltaPct != null ? `${cmpDeltaPct > 0 ? '+' : ''}${cmpDeltaPct.toFixed(2)}%` : '—'}
                    </td>
                  </>}
                </tr>
              )
            })}
          </tbody>
          <tfoot className="sticky bottom-0 z-10">
            <tr className={TOTAL_TR}>
              <td className={TOTAL_TD}>Total</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtEur(sumVal(rows))}</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtPct(rows.reduce((t, r) => t + Number(r.pct ?? 0), 0))}</td>
              {compareDate && <CompareTotalCells current={sumVal(rows)} asOf={sumVal(Object.values(compareMap))} withPp />}
            </tr>
          </tfoot>
        </table>
      </div>
      </WithCopy>

      {selectedSector && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Industries in "{selectedSector}"</p>
            <button onClick={() => { setSelectedSector(null); setSelectedIndustry(null) }} className="text-xs text-slate-400 hover:text-slate-600 underline">Clear</button>
          </div>
          <WithCopy>
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-500px)] text-xs">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-slate-50">
                <tr className="bg-slate-50 text-xs text-slate-500">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Industry</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Weight % (of {selectedSector})</th>
                </tr>
              </thead>
              <tbody>
                {industryRows.map((r, i) => (
                  <tr key={i} onClick={() => setSelectedIndustry(c => c === r.industry ? null : r.industry)}
                    className={`border-b border-slate-100 hover:bg-slate-50 cursor-pointer ${selectedIndustry === r.industry ? 'bg-blue-50' : ''}`}>
                    <td className="px-2 py-1.5">{r.industry}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(r.value_eur)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(r.pct)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </WithCopy>
        </div>
      )}

      {selectedIndustry && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Securities in "{selectedIndustry}" · {selectedSector}</p>
            <button onClick={() => setSelectedIndustry(null)} className="text-xs text-slate-400 hover:text-slate-600 underline">Clear</button>
          </div>
          <WithCopy scrollKey="xray-sector-weighting-securities">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-500px)] text-xs">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-slate-50">
                <tr className="bg-slate-50 text-xs text-slate-500">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Security</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Weight % (of {selectedIndustry})</th>
                </tr>
              </thead>
              <tbody>
                {industryDetailRows.map((r, i) => (
                  <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="px-2 py-1.5"><SecLink id={r.securities_id}>{String(r.name)}</SecLink></td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.value_eur))}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(industryTotal ? Number(r.value_eur) / industryTotal * 100 : 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </WithCopy>
        </div>
      )}
    </div>
  )
}

// One holding of the Style Box report (api/routers/reports.py::get_xray_style_box): a direct holding, a cash account or a fund.
type StyleItem = {
  securities_id: number | null; name: string; ticker: string | null; value_eur: number; kind: string
  style_box: string | null; other: string; category: string; broad_category: string; manual_style: boolean; manual_category: boolean
}

// Morningstar's two 3x3 grids. Equity: size (rows) by style (columns). Bond: credit quality (rows) by interest-rate sensitivity (columns).
const EQUITY_GRID = {
  rows: [{ name: 'Large', label: 'Large' }, { name: 'Mid-Cap', label: 'Mid' }, { name: 'Small', label: 'Small' }],
  cols: ['Value', 'Blend', 'Growth'],
  cell: (r: string, c: string) => `${r} ${c}`,
}
const BOND_GRID = {
  rows: [{ name: 'High', label: 'High quality' }, { name: 'Medium', label: 'Medium quality' }, { name: 'Low', label: 'Low quality' }],
  cols: ['Limited', 'Moderate', 'Extensive'],
  cell: (r: string, c: string) => `${r} Quality / ${c} Duration`,
}

function XrayStyleBoxTab({ accountIds, compareDate }: { accountIds?: number[]; compareDate?: string }) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data, isLoading } = useQuery({ queryKey: ['xray', 'style-box', accountIds, compareDate], queryFn: () => getXrayStyleBox(accountIds, compareDate), refetchInterval: liveRefetchMs })
  const resp = data as { items: StyleItem[]; compare?: { items: StyleItem[] }; compare_date?: string } | undefined
  const items = useMemo(() => resp?.items ?? [], [resp])
  const [view, setView] = usePersist<'grid' | 'category'>('xray_stylebox_view', 'grid')
  const [broad, setBroad] = usePersist<boolean>('xray_stylebox_broad', false)
  const [selected, setSelected] = useState<string | null>(null)

  const groupOf = (i: StyleItem) => view === 'grid' ? (i.style_box ?? i.other) : (broad ? i.broad_category : i.category)
  const summarize = (list: StyleItem[]) => {
    const m: Record<string, number> = {}
    for (const i of list) { const g = groupOf(i); m[g] = (m[g] ?? 0) + i.value_eur }
    return m
  }
  const total = items.reduce((s, i) => s + i.value_eur, 0)
  const cmpTotal = (resp?.compare?.items ?? []).reduce((s, i) => s + i.value_eur, 0)
  const cur = useMemo(() => summarize(items), [items, view, broad])           // eslint-disable-line react-hooks/exhaustive-deps
  const cmp = useMemo(() => summarize(resp?.compare?.items ?? []), [resp, view, broad])   // eslint-disable-line react-hooks/exhaustive-deps
  const pctOf = (v: number, t: number) => t ? v / t * 100 : 0
  const rows = Object.keys({ ...cur, ...cmp }).map(g => ({ style: g, value_eur: cur[g] ?? 0, pct: pctOf(cur[g] ?? 0, total), cmpValue: cmp[g] ?? null, cmpPct: cmp[g] != null ? pctOf(cmp[g], cmpTotal) : null }))
  const { sorted, sortKey, sortDir, toggleSort } = useSortTable(rows.filter(r => r.value_eur || r.cmpValue), 'value_eur', 'desc')
  const gridLabels = new Set<string>([...EQUITY_GRID.rows.flatMap(r => EQUITY_GRID.cols.map(c => EQUITY_GRID.cell(r.name, c))), ...BOND_GRID.rows.flatMap(r => BOND_GRID.cols.map(c => BOND_GRID.cell(r.name, c)))])
  const otherRows = sorted.filter(r => !gridLabels.has(r.style))
  const detailRows = selected ? items.filter(i => groupOf(i) === selected).sort((a, b) => b.value_eur - a.value_eur) : []
  const detailTotal = detailRows.reduce((s, i) => s + i.value_eur, 0)
  const pick = (g: string) => setSelected(c => c === g ? null : g)

  const delta = (g: string) => {
    if (!compareDate) return null
    const d = pctOf(cur[g] ?? 0, total) - pctOf(cmp[g] ?? 0, cmpTotal)
    return Math.abs(d) < 0.05 ? null : d
  }

  const renderGrid = ({ title, grid, rowHead, colHead }: { title: string; grid: typeof EQUITY_GRID; rowHead: string; colHead: string }) => {
    const labels = grid.rows.flatMap(r => grid.cols.map(c => grid.cell(r.name, c)))
    const max = Math.max(1, ...labels.map(l => cur[l] ?? 0))
    const sum = labels.reduce((s, l) => s + (cur[l] ?? 0), 0)
    const sumCmp = labels.reduce((s, l) => s + (cmp[l] ?? 0), 0)
    return (
      <div className="flex-1 min-w-[300px]">
        <div className="flex items-baseline justify-between mb-1">
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">{title}</p>
          <p className="text-xs text-slate-400">Total {fmtEur(sum)} · {fmtPct(pctOf(sum, total))}{compareDate ? ` · as of ${fmtDateOrMonth(compareDate)}: ${fmtEur(sumCmp)} (${sum - sumCmp >= 0 ? '+' : ''}${fmtEur(sum - sumCmp)})` : ''}</p>
        </div>
        <table data-matrix className="w-full border-collapse text-xs table-fixed">
          <thead>
            <tr><th className="w-24 text-left px-1 py-1 text-slate-400 font-normal">{rowHead} ↓ / {colHead} →</th>
              {grid.cols.map(c => <th key={c} className="px-1 py-1 text-slate-500 font-medium text-center">{c}</th>)}</tr>
          </thead>
          <tbody>
            {grid.rows.map(r => (
              <tr key={r.name}>
                <th className="px-1 py-1 text-left text-slate-500 font-medium">{r.label}</th>
                {grid.cols.map(c => {
                  const l = grid.cell(r.name, c); const v = cur[l] ?? 0; const d = delta(l)
                  return (
                    <td key={c} onClick={() => v || cmp[l] ? pick(l) : undefined} title={l}
                      className={`border border-slate-200 text-center align-middle h-16 ${v || cmp[l] ? 'cursor-pointer hover:ring-2 hover:ring-emerald-400' : ''} ${selected === l ? 'ring-2 ring-emerald-600' : ''}`}
                      style={{ backgroundColor: v ? `rgba(16,185,129,${(0.1 + 0.55 * v / max).toFixed(2)})` : undefined }}>
                      {v ? <>
                        <div className="font-semibold tabular-nums">{fmtEur(v)}</div>
                        <div className="text-[11px] opacity-70 tabular-nums">{fmtPct(pctOf(v, total))}</div>
                      </> : <span className="text-slate-300">{cmp[l] ? '€0' : '—'}</span>}
                      {d != null && <div className={`text-[10px] tabular-nums ${d > 0 ? 'text-green-700' : 'text-red-600'}`}>{d > 0 ? '+' : ''}{d.toFixed(1)} pp</div>}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const catRows = sorted
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <div className="inline-flex rounded-md border border-slate-200 overflow-hidden">
          {([['grid', 'Style Box'], ['category', 'Category']] as const).map(([k, label]) => (
            <button key={k} type="button" onClick={() => { setView(k); setSelected(null) }}
              className={`px-3 py-1.5 ${view === k ? 'bg-emerald-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>{label}</button>
          ))}
        </div>
        {view === 'category' && (
          <label className="flex items-center gap-1.5 text-slate-600 cursor-pointer">
            <input type="checkbox" checked={broad} onChange={e => { setBroad(e.target.checked); setSelected(null) }} className="rounded" />
            Broad groups (Morningstar's coarser category)
          </label>
        )}
        <span className="text-slate-400">{view === 'grid'
          ? "Morningstar's Style Box: size × style for equity funds, credit quality × duration for bond funds — worked out from each fund's holdings."
          : "Morningstar's Category of each fund — what the fund is."}</span>
      </div>

      {view === 'grid' ? (
        <>
          <div className="flex flex-wrap gap-6">
            {renderGrid({ title: "Equity funds", grid: EQUITY_GRID, rowHead: "Size", colHead: "Style" })}
            {renderGrid({ title: "Bond funds", grid: BOND_GRID, rowHead: "Credit", colHead: "Duration" })}
          </div>
          <div>
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1">Without a grid</p>
            <p className="text-xs text-slate-400 mb-2">Direct holdings, cash, and funds Morningstar gives no Style Box (commodity and money-market funds, funds it does not cover).</p>
            <StyleTable rows={otherRows} sortKey={sortKey} sortDir={sortDir} toggleSort={toggleSort} compareDate={compareDate} selected={selected} pick={pick} head="Group" totalLabel="Total without a grid" />
          </div>
        </>
      ) : (
        <>
          <Plot
            data={[
              {
                x: catRows.map(r => r.value_eur), y: catRows.map(r => r.style),
                type: 'bar', orientation: 'h', text: catRows.map(r => fmtEur(r.value_eur)), textposition: 'outside', name: 'Current',
                marker: { color: catRows.map(r => r.style === selected ? '#047857' : '#10b981') },
              },
              ...(compareDate ? [{
                x: catRows.map(r => r.cmpValue), y: catRows.map(r => r.style), type: 'bar' as const, orientation: 'h' as const,
                text: catRows.map(r => r.cmpValue != null ? fmtEur(r.cmpValue) : ''), textposition: 'outside' as const,
                name: `As of ${fmtDateOrMonth(compareDate)}`, marker: { color: '#a3a3a3' },
              }] : []),
            ]}
            layout={{ height: Math.max(280, catRows.length * 32), margin: { t: 10, r: 100, b: 40, l: 260 }, xaxis: { tickformat: ',.0f', tickprefix: '€' }, yaxis: { autorange: 'reversed' }, barmode: 'group', showlegend: !!compareDate, legend: { orientation: 'h', y: -0.1 }, ...plotLayout(isDark) }}
            config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }}
            onClick={(e: { points?: { y?: string }[] }) => { const label = e?.points?.[0]?.y; if (label) pick(label) }} />
          <StyleTable rows={catRows} sortKey={sortKey} sortDir={sortDir} toggleSort={toggleSort} compareDate={compareDate} selected={selected} pick={pick} head={broad ? 'Broad category' : 'Category'} />
        </>
      )}

      {selected && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Securities in "{selected}"</p>
            <button onClick={() => setSelected(null)} className="text-xs text-slate-400 hover:text-slate-600 underline">Clear</button>
          </div>
          <WithCopy scrollKey="xray-style-box-securities">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-500px)] text-xs">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-slate-50">
                <tr className="bg-slate-50 text-xs text-slate-500">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Security</th>
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Style Box</th>
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Category</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Weight % (of {selected})</th>
                </tr>
              </thead>
              <tbody>
                {detailRows.map((r, i) => (
                  <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="px-2 py-1.5">{r.securities_id != null ? <SecLink id={r.securities_id}>{r.name}</SecLink> : r.name}</td>
                    <td className="px-2 py-1.5 text-slate-600">{r.kind === 'Fund' ? (r.style_box ?? '—') : ''}{r.manual_style && <span title="Set by hand on the fund's page" className="ml-1 text-slate-400">✎</span>}</td>
                    <td className="px-2 py-1.5 text-slate-600">{r.kind === 'Fund' ? (broad && view === 'category' ? r.broad_category : r.category) : ''}{r.manual_category && <span title="Set by hand on the fund's page" className="ml-1 text-slate-400">✎</span>}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(r.value_eur)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(pctOf(r.value_eur, detailTotal))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </WithCopy>
        </div>
      )}
    </div>
  )
}

function StyleTable({ rows, sortKey, sortDir, toggleSort, compareDate, selected, pick, head, totalLabel = 'Total' }: {
  rows: { style: string; value_eur: number; pct: number; cmpValue: number | null; cmpPct: number | null }[]
  sortKey: string | null; sortDir: 'asc' | 'desc'; toggleSort: (k: string) => void; compareDate?: string; selected: string | null; pick: (g: string) => void; head: string; totalLabel?: string
}) {
  return (
    <WithCopy>
    <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
      <table className="w-full border-collapse">
        <thead className="sticky top-0 z-10 bg-slate-50">
          <tr className="bg-slate-50 text-xs text-slate-500">
            <ColHeader label={head} sortKey="style" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Value (€)" sortKey="value_eur" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Weight %" sortKey="pct" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
            {compareDate && <>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">As of {fmtDateOrMonth(compareDate)} (€)</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ Value (€)</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ pp</th>
            </>}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const dv = r.cmpValue != null ? r.value_eur - r.cmpValue : r.value_eur
            const dp = r.cmpPct != null ? r.pct - r.cmpPct : r.pct
            return (
              <tr key={r.style} onClick={() => pick(r.style)}
                className={`border-b border-slate-100 hover:bg-slate-50 cursor-pointer ${selected === r.style ? 'bg-emerald-50' : ''}`}>
                <td className="px-2 py-1.5">{r.style}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(r.value_eur)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(r.pct)}</td>
                {compareDate && <>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500 bg-amber-50/50">{r.cmpValue != null ? fmtEur(r.cmpValue) : '—'}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${dv > 0 ? 'text-green-600' : dv < 0 ? 'text-red-500' : ''}`}>{dv > 0 ? '+' : ''}{fmtEur(dv)}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${dp > 0 ? 'text-green-600' : dp < 0 ? 'text-red-500' : ''}`}>{dp > 0 ? '+' : ''}{dp.toFixed(2)}%</td>
                </>}
              </tr>
            )
          })}
        </tbody>
        <tfoot className="sticky bottom-0 z-10">
          <tr className={TOTAL_TR}>
            <td className={TOTAL_TD}>{totalLabel}</td>
            <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtEur(rows.reduce((t, r) => t + r.value_eur, 0))}</td>
            <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtPct(rows.reduce((t, r) => t + r.pct, 0))}</td>
            {compareDate && <CompareTotalCells current={rows.reduce((t, r) => t + r.value_eur, 0)} asOf={rows.reduce((t, r) => t + (r.cmpValue ?? 0), 0)} withPp />}
          </tr>
        </tfoot>
      </table>
    </div>
    </WithCopy>
  )
}

// Set while Portfolio Analysis shows two presets side by side: each half is narrow, so charts that sit two across stack instead.
const XRayCompactContext = createContext(false)

function XrayAssetAllocationTab({ accountIds, compareDate }: { accountIds?: number[]; compareDate?: string }) {
  const compact = useContext(XRayCompactContext)
  const { isDark } = useTheme()
  const qc = useQueryClient()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data, isLoading } = useQuery({ queryKey: ['xray', 'asset-allocation', accountIds, compareDate], queryFn: () => getXrayAssetAllocation(accountIds, compareDate), refetchInterval: liveRefetchMs })
  const { data: targets = NO_ROWS, isLoading: targetsLoading } = useQuery({ queryKey: ['xray-allocation-targets'], queryFn: getXrayAssetAllocationTargets })
  const resp = data as { summary: Row[]; detail: Row[]; compare?: { summary: Row[] }; compare_date?: string } | undefined
  const rows = resp?.summary ?? []
  const detail = resp?.detail ?? []
  const compareMap = useMemo(() => {
    const m: Record<string, Row> = {}
    for (const r of resp?.compare?.summary ?? []) m[String(r.asset_class)] = r
    return m
  }, [resp])
  const [selectedClass, setSelectedClass] = useState<string | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const detailRows = selectedClass ? detail.filter(r => String(r.asset_class) === selectedClass) : []
  const total = rows.reduce((s, r) => s + Number(r.value_eur ?? 0), 0)

  // Local editable target state, pre-filled from current holdings' classes and any
  // previously saved targets — same pattern as the older Allocation tab's editor.
  const [localTargets, setLocalTargets] = useState<Record<string, number>>({})
  if (useOnChange(targets) && (targets as Row[]).length > 0) {
    const m: Record<string, number> = {}
    ;(targets as Row[]).forEach(r => { m[String(r.asset_class)] = Number(r.target_pct) })
    setLocalTargets(m)
  }

  const saveMutation = useMutation({
    mutationFn: saveXrayAssetAllocationTargets,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['xray-allocation-targets'] })
      qc.invalidateQueries({ queryKey: ['xray', 'asset-allocation'] })
      setEditOpen(false)
    },
  })

  const sumTargets = Object.values(localTargets).reduce((s, v) => s + v, 0)
  const sumOk = Math.abs(sumTargets - 100) < 0.01

  if (isLoading || targetsLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  return (
    <div className="space-y-4">
      {/* Edit Target Allocations */}
      <div className="border border-slate-200 rounded-lg overflow-hidden">
        <button
          className="w-full flex items-center gap-2 px-4 py-3 bg-slate-50 hover:bg-slate-100 text-sm font-medium text-left"
          onClick={() => setEditOpen(v => !v)}
        >
          <span>{editOpen ? '▼' : '▶'}</span>
          <span>⚙️ Edit Target Allocations</span>
        </button>
        {editOpen && (
          <div className="p-3 sm:p-4 space-y-3">
            <p className="text-xs text-slate-500">Rows are pre-filled from your current look-through holdings and any previously saved targets. All changes are saved on click.</p>
            <div className="overflow-x-auto text-xs">
              <table className="w-full border-collapse">
                <thead><tr className="bg-slate-50 text-slate-500">
                  <th className="text-left px-3 py-2 border-b border-slate-200">Asset Class</th>
                  <th className="text-right px-3 py-2 border-b border-slate-200">Actual %</th>
                  <th className="text-right px-3 py-2 border-b border-slate-200">Target %</th>
                </tr></thead>
                <tbody>
                  {rows.map((r, i) => {
                    const key = String(r.asset_class)
                    return (
                      <tr key={i} className="border-b border-slate-100">
                        <td className="px-3 py-2 font-medium">{key}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-500">{fmtPct(Number(r.pct))}</td>
                        <td className="px-3 py-2 text-right">
                          <input
                            type="number" min={0} max={100} step={0.5}
                            value={localTargets[key] ?? 0}
                            onChange={e => setLocalTargets(prev => ({ ...prev, [key]: parseFloat(e.target.value) || 0 }))}
                            className="w-20 text-right border border-slate-200 rounded px-2 py-0.5 text-xs focus:outline-none focus:ring-1 focus:ring-blue-400"
                          />
                          %
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between">
              <span className={`text-sm font-medium ${sumOk ? 'text-green-600' : 'text-red-500'}`}>
                Sum of targets: {sumTargets.toFixed(1)}% {sumOk ? '✓' : '✗ (must equal 100%)'}
              </span>
              <button
                disabled={!sumOk || saveMutation.isPending}
                onClick={() => saveMutation.mutate(localTargets)}
                className="px-4 py-1.5 bg-blue-600 text-white text-xs rounded hover:bg-blue-700 disabled:opacity-40"
              >
                {saveMutation.isPending ? 'Saving…' : 'Save Targets'}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className={`grid gap-4 ${compact ? 'grid-cols-1' : 'grid-cols-2'}`}>
        <div>
          <h3 className="text-sm font-semibold text-slate-600 mb-2">Current Allocation</h3>
          <Plot
            data={[{
              values: rows.map(r => Number(r.value_eur)), labels: rows.map(r => String(r.asset_class)),
              type: 'pie', hole: 0.45, textinfo: compact ? 'percent' : 'label+percent',
              pull: rows.map(r => String(r.asset_class) === selectedClass ? 0.06 : 0),
            }]}
            layout={{
              height: 360, margin: { t: 10, r: 10, b: 10, l: 10 }, showlegend: true, legend: compact ? { orientation: 'h', y: -0.05 } : { orientation: 'v' },
              annotations: [{ text: `<b>${fmtEur(total)}</b><br>Total`, showarrow: false, font: { size: 14 }, x: 0.5, y: 0.5 }],
              ...plotLayout(isDark),
            }}
            config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }}
            onClick={(e: { points?: { label?: string }[] }) => {
              const label = e?.points?.[0]?.label
              if (label) setSelectedClass(c => c === label ? null : label)
            }} />
        </div>
        <div>
          <h3 className="text-sm font-semibold text-slate-600 mb-2">Actual vs. Target (%)</h3>
          <Plot
            data={[
              { x: rows.map(r => String(r.asset_class)), y: rows.map(r => Number(r.pct)), name: 'Actual %', type: 'bar', marker: { color: '#3b82f6' } },
              { x: rows.map(r => String(r.asset_class)), y: rows.map(r => Number(r.target_pct)), name: 'Target %', type: 'bar', marker: { color: '#f59e0b' } },
              ...(compareDate ? [{
                x: rows.map(r => String(r.asset_class)),
                y: rows.map(r => { const c = compareMap[String(r.asset_class)]; return c?.pct != null ? Number(c.pct) : null }),
                name: `As of ${fmtDateOrMonth(compareDate)} %`, type: 'bar' as const, marker: { color: '#a3a3a3' },
              }] : []),
            ]}
            layout={{ height: 360, margin: { t: 10, r: 10, b: 60, l: 40 }, barmode: 'group', yaxis: { title: '%' }, legend: { orientation: 'h', y: -0.3 }, ...plotLayout(isDark) }}
            config={{ displayModeBar: false, responsive: true }}
            style={{ width: '100%' }}
          />
        </div>
      </div>

      <WithCopy>
      <div className="overflow-x-auto text-xs">
        <table className="w-full border-collapse">
          <thead><tr className="bg-slate-50 text-xs text-slate-500">
            <th className="text-left px-2 py-1.5 border-b border-slate-200">Asset Class</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Actual %</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Target %</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Delta %</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Rebalance €</th>
            {compareDate && <>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">As of {fmtDateOrMonth(compareDate)} (€)</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ Value (€)</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ %</th>
            </>}
          </tr></thead>
          <tbody>
            {rows.map((r, i) => {
              const cls = String(r.asset_class)
              const deltaPct = Number(r.delta_pct ?? 0)
              const reb = Number(r.rebalance_eur ?? 0)
              const cmp = compareMap[cls]
              const cmpValue = cmp ? Number(cmp.value_eur) : null
              const cmpDeltaValue = cmpValue != null ? Number(r.value_eur) - cmpValue : null
              const cmpDeltaPct = cmp ? Number(r.pct) - Number(cmp.pct) : null
              return (
                <tr key={i} onClick={() => setSelectedClass(c => c === cls ? null : cls)}
                  className={`border-b border-slate-100 hover:bg-slate-50 cursor-pointer ${selectedClass === cls ? 'bg-blue-50' : ''}`}>
                  <td className="px-2 py-1.5">{cls}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.value_eur))}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(Number(r.pct))}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(Number(r.target_pct))}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums font-medium ${deltaPct > 0 ? 'text-red-500' : deltaPct < 0 ? 'text-green-600' : ''}`}>{deltaPct > 0 ? '+' : ''}{deltaPct.toFixed(2)}%</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums font-medium ${reb > 0 ? 'text-green-600' : reb < 0 ? 'text-red-500' : ''}`}>{reb > 0 ? '+' : ''}{fmtEur(reb)}</td>
                  {compareDate && <>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500 bg-amber-50/50">{cmpValue != null ? fmtEur(cmpValue) : '—'}</td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDeltaValue != null && cmpDeltaValue > 0 ? 'text-green-600' : cmpDeltaValue != null && cmpDeltaValue < 0 ? 'text-red-500' : ''}`}>
                      {cmpDeltaValue != null ? `${cmpDeltaValue > 0 ? '+' : ''}${fmtEur(cmpDeltaValue)}` : '—'}
                    </td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDeltaPct != null && cmpDeltaPct > 0 ? 'text-green-600' : cmpDeltaPct != null && cmpDeltaPct < 0 ? 'text-red-500' : ''}`}>
                      {cmpDeltaPct != null ? `${cmpDeltaPct > 0 ? '+' : ''}${cmpDeltaPct.toFixed(2)}%` : '—'}
                    </td>
                  </>}
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className="font-semibold text-slate-700">
              <td className="px-2 py-1.5 border-t border-slate-200">Total</td>
              <td className="px-2 py-1.5 text-right tabular-nums border-t border-slate-200">{fmtEur(total)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums border-t border-slate-200">100.0%</td>
              <td className="px-2 py-1.5 border-t border-slate-200" colSpan={3}></td>
              {compareDate && <CompareTotalCells current={total} asOf={sumVal(Object.values(compareMap))} withPp />}
            </tr>
          </tfoot>
        </table>
      </div>
      </WithCopy>

      {selectedClass && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Securities in "{selectedClass}"</p>
            <button onClick={() => setSelectedClass(null)} className="text-xs text-slate-400 hover:text-slate-600 underline">Clear</button>
          </div>
          <WithCopy scrollKey="xray-asset-allocation-securities">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-500px)] text-xs">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-slate-50">
                <tr className="bg-slate-50 text-xs text-slate-500">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Security</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Weight % (of {selectedClass})</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Unrealized P&L %</th>
                </tr>
              </thead>
              <tbody>
                {detailRows.map((r, i) => {
                  const upnl = r.unrealized_pnl_pct != null ? Number(r.unrealized_pnl_pct) : null
                  return (
                  <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="px-2 py-1.5"><SecLink id={r.securities_id}>{String(r.name)}</SecLink></td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.value_eur))}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(Number(r.pct))}</td>
                    <td className={`px-2 py-1.5 text-right tabular-nums ${upnl == null ? 'text-slate-400' : upnl >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                      {upnl != null ? `${upnl >= 0 ? '+' : ''}${upnl.toFixed(2)}%` : '—'}
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          </WithCopy>
        </div>
      )}
    </div>
  )
}

function XrayBondQualityTab({ accountIds, compareDate }: { accountIds?: number[]; compareDate?: string }) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data, isLoading } = useQuery({ queryKey: ['xray', 'bond-quality', accountIds, compareDate], queryFn: () => getXrayBondQuality(accountIds, compareDate), refetchInterval: liveRefetchMs })
  const resp = data as { summary: Row[]; detail: Row[]; us_government: Row | null; compare?: { summary: Row[] }; compare_date?: string } | undefined
  const rows = resp?.summary ?? []
  const detail = resp?.detail ?? []
  const usGov = resp?.us_government ?? null
  const compareMap = useMemo(() => {
    const m: Record<string, Row> = {}
    for (const r of resp?.compare?.summary ?? []) m[String(r.quality)] = r
    return m
  }, [resp])
  const [selectedQuality, setSelectedQuality] = useState<string | null>(null)
  const detailRows = selectedQuality ? detail.filter(r => String(r.quality) === selectedQuality) : []
  // Rows arrive highest-quality-first for the table; the horizontal bar chart plots
  // its first entry at the bottom, so reverse just for the chart to keep AAA on top.
  const chartRows = [...rows].reverse()

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  return (
    <div className="space-y-4">
      <Plot
        data={[
          {
            x: chartRows.map(r => Number(r.value_eur)), y: chartRows.map(r => String(r.quality)),
            type: 'bar', orientation: 'h', text: chartRows.map(r => fmtEur(Number(r.value_eur))), textposition: 'outside',
            name: 'Current',
            marker: { color: chartRows.map(r => String(r.quality) === selectedQuality ? '#b45309' : '#f59e0b') },
          },
          ...(compareDate ? [{
            x: chartRows.map(r => { const c = compareMap[String(r.quality)]; return c ? Number(c.value_eur) : null }),
            y: chartRows.map(r => String(r.quality)),
            type: 'bar' as const, orientation: 'h' as const,
            text: chartRows.map(r => { const c = compareMap[String(r.quality)]; return c ? fmtEur(Number(c.value_eur)) : '' }),
            textposition: 'outside' as const,
            name: `As of ${fmtDateOrMonth(compareDate)}`,
            marker: { color: '#a3a3a3' },
          }] : []),
        ]}
        layout={{ height: Math.max(240, chartRows.length * 32), margin: { t: 10, r: 100, b: 40, l: 180 }, xaxis: { tickformat: ',.0f', tickprefix: '€' }, barmode: 'group', showlegend: !!compareDate, legend: { orientation: 'h', y: -0.1 }, ...plotLayout(isDark) }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }}
        onClick={(e: { points?: { y?: string }[] }) => {
          const label = e?.points?.[0]?.y
          if (label) setSelectedQuality(c => c === label ? null : label)
        }} />
      <WithCopy>
      <div className="overflow-x-auto text-xs">
        <table className="w-full border-collapse">
          <thead><tr className="bg-slate-50 text-xs text-slate-500">
            <th className="text-left px-2 py-1.5 border-b border-slate-200">Credit Quality</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Weight %</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200">Avg. Duration (yrs)</th>
            {compareDate && <>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">As of {fmtDateOrMonth(compareDate)} (€)</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ Value (€)</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ pp</th>
            </>}
          </tr></thead>
          <tbody>
            {rows.map((r, i) => {
              const quality = String(r.quality)
              const cmp = compareMap[quality]
              const cmpValue = cmp ? Number(cmp.value_eur) : null
              const cmpDeltaValue = cmpValue != null ? Number(r.value_eur) - cmpValue : null
              const cmpDeltaPct = cmp ? Number(r.pct) - Number(cmp.pct) : null
              return (
                <tr key={i} onClick={() => setSelectedQuality(c => c === quality ? null : quality)}
                  className={`border-b border-slate-100 hover:bg-slate-50 cursor-pointer ${selectedQuality === quality ? 'bg-amber-50' : ''}`}>
                  <td className="px-2 py-1.5">{quality}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.value_eur))}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(Number(r.pct))}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{r.avg_duration_years != null ? fmtNum(Number(r.avg_duration_years), 1) : '—'}</td>
                  {compareDate && <>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500 bg-amber-50/50">{cmpValue != null ? fmtEur(cmpValue) : '—'}</td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDeltaValue != null && cmpDeltaValue > 0 ? 'text-green-600' : cmpDeltaValue != null && cmpDeltaValue < 0 ? 'text-red-500' : ''}`}>
                      {cmpDeltaValue != null ? `${cmpDeltaValue > 0 ? '+' : ''}${fmtEur(cmpDeltaValue)}` : '—'}
                    </td>
                    <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDeltaPct != null && cmpDeltaPct > 0 ? 'text-green-600' : cmpDeltaPct != null && cmpDeltaPct < 0 ? 'text-red-500' : ''}`}>
                      {cmpDeltaPct != null ? `${cmpDeltaPct > 0 ? '+' : ''}${cmpDeltaPct.toFixed(2)}%` : '—'}
                    </td>
                  </>}
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className={TOTAL_TR}>
              <td className={TOTAL_TD}>Total</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtEur(sumVal(rows))}</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtPct(rows.reduce((t, r) => t + Number(r.pct ?? 0), 0))}</td>
              <td className={TOTAL_TD}></td>
              {compareDate && <CompareTotalCells current={sumVal(rows)} asOf={sumVal(Object.values(compareMap))} withPp />}
            </tr>
          </tfoot>
        </table>
      </div>
      </WithCopy>
      <p className="text-xs text-slate-400">
        Percentages are of total bond-like exposure (direct bonds + the bond portion of held funds), not the whole portfolio.
        "Direct / Unrated" duration is an approximation (years to maturity), not modified duration like the fund-sourced figures.
        Avg. duration is weighted by value; funds pinned to a non-bond asset class (cash, commodities, other) are left out.
      </p>

      {usGov && (
        <button type="button" onClick={() => setSelectedQuality(c => c === 'Us Government' ? null : 'Us Government')}
          className={`w-full text-left text-xs rounded-md border px-3 py-2 ${selectedQuality === 'Us Government' ? 'bg-amber-50 border-amber-300' : 'bg-slate-50 border-slate-200 hover:bg-slate-100'}`}>
          <span className="text-slate-500">Of this, </span>
          <span className="font-semibold text-slate-700">{fmtEur(Number(usGov.value_eur))} ({fmtPct(Number(usGov.pct))})</span>
          <span className="text-slate-500"> is also US Government-issued — an issuer-type flag, not a rating rung, so it overlaps the buckets above rather than adding a separate slice.</span>
          {usGov.avg_duration_years != null && (
            <span className="text-slate-500"> Avg. duration {fmtNum(Number(usGov.avg_duration_years), 1)}yrs.</span>
          )}
        </button>
      )}

      {selectedQuality && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Securities rated "{selectedQuality}"</p>
            <button onClick={() => setSelectedQuality(null)} className="text-xs text-slate-400 hover:text-slate-600 underline">Clear</button>
          </div>
          <WithCopy scrollKey="xray-bond-quality-securities">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-500px)] text-xs">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-slate-50">
                <tr className="bg-slate-50 text-xs text-slate-500">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Security</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Weight % (of {selectedQuality})</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Duration (yrs)</th>
                </tr>
              </thead>
              <tbody>
                {detailRows.map((r, i) => (
                  <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="px-2 py-1.5"><SecLink id={r.securities_id}>{String(r.name)}</SecLink></td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.value_eur))}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(Number(r.pct))}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{r.duration_years != null ? fmtNum(Number(r.duration_years), 1) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </WithCopy>
        </div>
      )}
    </div>
  )
}

function XrayStockOverlapTab({ accountIds, compareDate }: { accountIds?: number[]; compareDate?: string }) {
  const qc = useQueryClient()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data, isLoading } = useQuery({ queryKey: ['xray', 'stock-overlap', accountIds, compareDate], queryFn: () => getXrayStockOverlap(accountIds, compareDate), refetchInterval: liveRefetchMs })
  const { ref: scrollRef, onScroll: scrollSave } = useScrollRestore<HTMLDivElement>('xray-stock-overlap', !isLoading)
  const resp = data as { rows: Row[]; compare_rows?: Row[]; compare_date?: string } | undefined
  const rows = resp?.rows ?? []
  const totalPortfolio = rows.length > 0 ? Number(rows[0].total_portfolio_eur ?? 0) : 0
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null)
  const [importingSymbol, setImportingSymbol] = useState<string | null>(null)
  const [importErrors, setImportErrors] = useState<Record<string, string>>({})

  const bySymbol = useMemo(() => {
    const m: Record<string, { name: string; total: number; securitiesId: number | null; sources: { label: string; value: number }[] }> = {}
    for (const r of rows) {
      const sym = String(r.symbol ?? '—')
      if (!m[sym]) m[sym] = { name: String(r.name ?? ''), total: 0, securitiesId: null, sources: [] }
      const val = Number(r.value_eur ?? 0)
      m[sym].total += val
      if (r.securities_id != null) m[sym].securitiesId = Number(r.securities_id)
      m[sym].sources.push({ label: r.source_type === 'Direct' ? 'Direct' : `via ${String(r.source_label)}`, value: val })
    }
    return Object.entries(m).sort((a, b) => b[1].total - a[1].total)
  }, [rows])

  const compareBySymbol = useMemo(() => {
    const m: Record<string, number> = {}
    for (const r of resp?.compare_rows ?? []) {
      const sym = String(r.symbol ?? '—')
      m[sym] = (m[sym] ?? 0) + Number(r.value_eur ?? 0)
    }
    return m
  }, [resp])

  const detailRows = selectedSymbol ? bySymbol.find(([sym]) => sym === selectedSymbol)?.[1].sources ?? [] : []

  // One-click import: a fund's top-10 constituent that isn't already a Securities row
  // (you don't hold it directly, and it's never been imported before) — fetches its
  // Yahoo Finance metadata and creates the row directly, no form to fill in, since the
  // exact ticker is already known from the fund's holdings data.
  const handleImport = async (sym: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setImportingSymbol(sym)
    setImportErrors(prev => { const next = { ...prev }; delete next[sym]; return next })
    try {
      const info = await lookupTicker(sym) as Record<string, unknown>
      await upsertSecurity({ ...info, ticker: info.ticker || sym })
      qc.invalidateQueries({ queryKey: ['xray', 'stock-overlap'] })
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? (err instanceof Error ? err.message : 'Import failed')
      setImportErrors(prev => ({ ...prev, [sym]: msg }))
    } finally {
      setImportingSymbol(null)
    }
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  return (
    <div className="space-y-4">
      <WithCopy>
      <div ref={scrollRef} onScroll={scrollSave} className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="bg-slate-50 text-xs text-slate-500">
              <th className="text-left px-2 py-1.5 border-b border-slate-200">Symbol</th>
              <th className="text-left px-2 py-1.5 border-b border-slate-200">Name</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200">Total Value (€)</th>
              <th className="text-right px-2 py-1.5 border-b border-slate-200">% of Portfolio</th>
              <th className="text-left px-2 py-1.5 border-b border-slate-200">Sources</th>
              <th className="text-left px-2 py-1.5 border-b border-slate-200"></th>
              {compareDate && <>
                <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">As of {fmtDateOrMonth(compareDate)} (€)</th>
                <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ Value (€)</th>
              </>}
            </tr>
          </thead>
          <tbody>
            {bySymbol.map(([sym, v], i) => {
              const cmpValue = compareDate ? (compareBySymbol[sym] ?? 0) : null
              const cmpDelta = cmpValue != null ? v.total - cmpValue : null
              return (
              <tr key={i} onClick={() => setSelectedSymbol(c => c === sym ? null : sym)}
                className={`border-b border-slate-100 hover:bg-slate-50 cursor-pointer ${selectedSymbol === sym ? 'bg-slate-100' : ''}`}>
                <td className="px-2 py-1.5 font-mono font-medium">{sym}</td>
                <td className="px-2 py-1.5 text-slate-500"><SecLink id={v.securitiesId}>{v.name}</SecLink></td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(v.total)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(totalPortfolio > 0 ? v.total / totalPortfolio * 100 : 0)}</td>
                <td className="px-2 py-1.5 text-slate-500">
                  {v.sources.map((s) => `${s.label} (${fmtPct(totalPortfolio > 0 ? s.value / totalPortfolio * 100 : 0)})`).join(', ')}
                </td>
                <td className="px-2 py-1.5">
                  {v.securitiesId == null && sym !== '—' && (
                    <button
                      onClick={e => handleImport(sym, e)}
                      disabled={importingSymbol === sym}
                      title={`Look up ${sym} on Yahoo Finance and add it to Securities`}
                      className="text-blue-600 hover:text-blue-800 underline disabled:opacity-50 disabled:no-underline whitespace-nowrap">
                      {importingSymbol === sym ? 'Importing…' : 'Import from Yahoo'}
                    </button>
                  )}
                  {importErrors[sym] && <span className="text-red-600 block mt-0.5">{importErrors[sym]}</span>}
                </td>
                {compareDate && <>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500 bg-amber-50/50">{cmpValue != null ? fmtEur(cmpValue) : '—'}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDelta != null && cmpDelta > 0 ? 'text-green-600' : cmpDelta != null && cmpDelta < 0 ? 'text-red-500' : ''}`}>
                    {cmpDelta != null ? `${cmpDelta > 0 ? '+' : ''}${fmtEur(cmpDelta)}` : '—'}
                  </td>
                </>}
              </tr>
              )
            })}
          </tbody>
          <tfoot className="sticky bottom-0 z-10">
            <tr className={TOTAL_TR}>
              <td className={TOTAL_TD} colSpan={2}>Total</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtEur(bySymbol.reduce((t, [, v]) => t + v.total, 0))}</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtPct(totalPortfolio > 0 ? bySymbol.reduce((t, [, v]) => t + v.total, 0) / totalPortfolio * 100 : 0)}</td>
              <td className={TOTAL_TD} colSpan={2}></td>
              {compareDate && <CompareTotalCells current={bySymbol.reduce((t, [, v]) => t + v.total, 0)} asOf={Object.values(compareBySymbol).reduce((t, v) => t + v, 0)} />}
            </tr>
          </tfoot>
        </table>
      </div>
      </WithCopy>
      <p className="text-xs text-slate-400">
        Fund contributions only capture each fund's top 10 constituents — true overlap for broad-market funds may be higher than shown here.
        Constituents not already in Securities (not held directly, never imported) show an <b>Import from Yahoo</b> button to add them.
      </p>

      {selectedSymbol && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Sources of "{selectedSymbol}" exposure</p>
            <button onClick={() => setSelectedSymbol(null)} className="text-xs text-slate-400 hover:text-slate-600 underline">Clear</button>
          </div>
          <WithCopy>
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-500px)] text-xs">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-slate-50">
                <tr className="bg-slate-50 text-xs text-slate-500">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200">Source</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Value (€)</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200">Weight % (of Portfolio)</th>
                </tr>
              </thead>
              <tbody>
                {detailRows.map((s, i) => (
                  <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="px-2 py-1.5">{s.label}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(s.value)}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(totalPortfolio > 0 ? s.value / totalPortfolio * 100 : 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </WithCopy>
        </div>
      )}
    </div>
  )
}

function XrayExpenseRatioNotes() {
  return (
    <div className="text-xs text-slate-500 space-y-2 mt-3">
      <p><b>What this measures:</b> the value-weighted average annual expense ratio across your ETF/Mutual Fund holdings — what each fund charges you per year, expressed as a % of assets, blended by how much you hold of each.</p>
      <p><b>Why it only covers funds:</b> direct stock/bond holdings have no expense ratio; this metric only applies to the ETF/Mutual Fund portion of your portfolio.</p>
      <p><b>Coverage %:</b> the share of your fund holdings (by value) for which an expense ratio is actually known — a low coverage % means the headline number may not reflect your full fund exposure (some funds haven't had their composition downloaded yet, or Yahoo doesn't report an expense ratio for them).</p>
    </div>
  )
}

function XrayExpenseRatioTab({ accountIds, compareDate }: { accountIds?: number[]; compareDate?: string }) {
  const liveRefetchMs = useLiveRefetchInterval()
  const { data, isLoading } = useQuery({ queryKey: ['xray', 'expense-ratio', accountIds, compareDate], queryFn: () => getXrayExpenseRatio(accountIds, compareDate), refetchInterval: liveRefetchMs })
  const { ref: scrollRef, onScroll: scrollSave } = useScrollRestore<HTMLDivElement>('xray-expense-ratio', !isLoading)
  const resp = data as { summary: Row | null; funds: Row[]; compare?: { summary: Row | null; funds: Row[] }; compare_date?: string } | undefined
  const summary = resp?.summary
  const funds = resp?.funds ?? []
  const compareSummary = resp?.compare?.summary
  const compareFundsMap = useMemo(() => {
    const m: Record<number, Row> = {}
    for (const r of resp?.compare?.funds ?? []) if (r.securities_id != null) m[Number(r.securities_id)] = r
    return m
  }, [resp])
  const { sorted: fundsSorted, sortKey, sortDir, toggleSort } = useSortTable(funds, 'value_eur', 'desc')

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (!summary || summary.weighted_expense_ratio_pct == null) return (
    <div className="max-w-md">
      <div className="text-sm text-slate-400 py-8 text-center">No fund holdings with a known expense ratio.</div>
      <XrayExpenseRatioNotes />
    </div>
  )
  return (
    <div className="space-y-4">
      <div className="max-w-md">
        <Card>
          <CardBody>
            <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">Weighted Average Expense Ratio</p>
            <p className="text-3xl font-bold text-slate-700">{fmtPct(Number(summary.weighted_expense_ratio_pct), 3)}</p>
            <p className="text-xs text-slate-400 mt-2">
              Covers {fmtPct(Number(summary.coverage_pct))} of fund holdings by value ({fmtEur(Number(summary.total_fund_value_eur))} total in ETFs/Mutual Funds).
            </p>
            {compareDate && compareSummary && compareSummary.weighted_expense_ratio_pct != null && (
              <p className="text-xs text-amber-700 mt-2 bg-amber-50 rounded px-2 py-1.5">
                As of {fmtDateOrMonth(compareDate)}: {fmtPct(Number(compareSummary.weighted_expense_ratio_pct), 3)}
                {' '}(Δ {(() => {
                  const d = Number(summary.weighted_expense_ratio_pct) - Number(compareSummary.weighted_expense_ratio_pct)
                  return `${d > 0 ? '+' : ''}${d.toFixed(3)}pp`
                })()})
              </p>
            )}
          </CardBody>
        </Card>
        <XrayExpenseRatioNotes />
      </div>
      <WithCopy>
      <div ref={scrollRef} onScroll={scrollSave} className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-500px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="bg-slate-50 text-xs text-slate-500">
              <ColHeader label="Fund" sortKey="name" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
              <ColHeader label="Value (€)" sortKey="value_eur" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
              <ColHeader label="Weight %" sortKey="pct" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
              <ColHeader label="Expense Ratio" sortKey="expense_ratio_pct" currentKey={sortKey} currentDir={sortDir} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
              {compareDate && <>
                <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">As of {fmtDateOrMonth(compareDate)} (€)</th>
                <th className="text-right px-2 py-1.5 border-b border-slate-200 bg-amber-50">Δ Value (€)</th>
              </>}
            </tr>
          </thead>
          <tbody>
            {fundsSorted.map((r, i) => {
              const cmp = r.securities_id != null ? compareFundsMap[Number(r.securities_id)] : undefined
              const cmpValue = cmp ? Number(cmp.value_eur) : null
              const cmpDelta = cmpValue != null ? Number(r.value_eur) - cmpValue : null
              return (
              <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-2 py-1.5"><SecLink id={r.securities_id}>{String(r.name)}</SecLink></td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.value_eur))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtPct(Number(r.pct))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">
                  {r.expense_ratio_pct != null ? fmtPct(Number(r.expense_ratio_pct), 3) : '—'}
                  {Boolean(r.expense_ratio_is_override) && <Tooltip text="Manually set on the security's own page (Composition & Holdings tab) — Yahoo doesn't report one for this fund.">*</Tooltip>}
                </td>
                {compareDate && <>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500 bg-amber-50/50">{cmpValue != null ? fmtEur(cmpValue) : '—'}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums font-medium bg-amber-50/50 ${cmpDelta != null && cmpDelta > 0 ? 'text-green-600' : cmpDelta != null && cmpDelta < 0 ? 'text-red-500' : ''}`}>
                    {cmpDelta != null ? `${cmpDelta > 0 ? '+' : ''}${fmtEur(cmpDelta)}` : '—'}
                  </td>
                </>}
              </tr>
              )
            })}
          </tbody>
          <tfoot className="sticky bottom-0 z-10">
            <tr className={TOTAL_TR}>
              <td className={TOTAL_TD}>Total</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtEur(sumVal(funds))}</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{fmtPct(funds.reduce((t, r) => t + Number(r.pct ?? 0), 0))}</td>
              <td className={`${TOTAL_TD} text-right tabular-nums`}>{summary?.weighted_expense_ratio_pct != null ? fmtPct(Number(summary.weighted_expense_ratio_pct), 3) : ''}</td>
              {compareDate && <CompareTotalCells current={sumVal(funds)} asOf={sumVal(resp?.compare?.funds ?? [])} />}
            </tr>
          </tfoot>
        </table>
      </div>
      </WithCopy>
    </div>
  )
}

// End of the previous calendar month, e.g. run on any day in August -> 31 July.
function lastMonthEnd(): string {
  const d = new Date()
  d.setDate(0)
  return toLocalISODate(d)
}

const COUNTRY_CAT_COLORS: Record<string, string> = {
  'Stocks': '#3b82f6', 'Government Bonds': '#f59e0b', 'Corporate Bonds': '#a855f7', 'Funds': '#94a3b8',
  'Cash & Deposits': '#14b8a6', 'Crypto': '#f97316', 'Commodities': '#eab308', 'Other': '#64748b', 'Not broken down': '#cbd5e1',
}

// Country -> category -> instrument. Direct holdings take their country from the security / issuer / ISIN;
// a fund is spread over the country rows entered for it (api/routers/country_exposure.py).
function XrayCountryExposureTab({ accountIds, mode = 'country' }: { accountIds?: number[]; mode?: 'country' | 'currency' }) {
  const exporting = useExporting()
  const { isDark } = useTheme()
  const isCcy = mode === 'currency'
  const [liabilities, setLiabilities] = usePersist<boolean>('xray_currency_liabilities', false)
  const { data, isLoading, error } = useQuery({ queryKey: ['xray', isCcy ? 'currency-exposure' : 'country-exposure', accountIds, isCcy && liabilities], queryFn: () => isCcy ? getCurrencyExposure(accountIds, liabilities) : getCountryExposure(accountIds), placeholderData: keepPreviousData })
  // Expanded rows and the filter persist, and so does the scroll position, so clicking through to a security
  // and coming back lands on the same row instead of a collapsed tree at the top.
  const [openList, setOpenList] = usePersist<string[]>(`xray_${mode}_open`, [])
  const open = useMemo(() => new Set(openList), [openList])
  const setOpen = (s: Set<string>) => setOpenList([...s])
  const [search, setSearch] = usePersist<string>(`xray_${mode}_search`, '')
  const toggle = (k: string) => { const n = new Set(open); if (n.has(k)) n.delete(k); else n.add(k); setOpen(n) }
  const scrollRef = useMainScrollRestore(`xray_${mode}`, !isLoading)

  const q = search.trim().toLowerCase()
  const countries = useMemo(() => {
    const list = data?.countries ?? []
    if (!q) return list
    // Keep a country if its name or any instrument under it matches; prune non-matching branches.
    return list.map(c => {
      if (c.name.toLowerCase().includes(q)) return c
      const cats = c.categories.map(k => ({ ...k, items: k.items.filter(i => `${i.name} ${i.ticker}`.toLowerCase().includes(q)) })).filter(k => k.items.length)
      return cats.length ? { ...c, categories: cats } : null
    }).filter(Boolean) as CountryExposureCountry[]
  }, [data, q])

  const chartCountries = useMemo(() => (data?.countries ?? []).slice(0, 15), [data])
  const categories = useMemo(() => [...new Set((data?.countries ?? []).flatMap(c => c.categories.map(k => k.category)))], [data])

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (error || !data) return <p className="text-sm text-red-600">Could not load the {isCcy ? 'currency' : 'country'} exposure.</p>
  const native = (c: CountryExposureCountry, v: number) => c.rate ? Math.round(v / c.rate * 100) / 100 : null
  const impact = (c: CountryExposureCountry, v: number) => c.rate && c.code !== 'EUR' ? Math.round(v * 5) / 100 : null
  const allKeys = () => new Set(countries.flatMap(c => [c.code, ...c.categories.map(k => `${c.code}|${k.category}`)]))
  const flat = (): (string | number)[][] => [
    [isCcy ? 'Currency' : 'Country', 'Category', 'Instrument', 'Via', ...(isCcy ? ['Native amount'] : []), 'Value (EUR)', '% of portfolio', ...(isCcy ? ['5% FX move (EUR)'] : [])],
    ...countries.flatMap(c => c.categories.flatMap(k => k.items.map(i => [c.name, k.category, `${i.name}${i.ticker ? ` (${i.ticker})` : ''}`, i.via === 'Fund' ? 'Fund look-through' : 'Direct',
      ...(isCcy ? [native(c, i.value_eur) ?? ''] : []), i.value_eur, i.pct, ...(isCcy ? [impact(c, i.value_eur) ?? ''] : [])]))),
  ]
  const uncoveredValue = data.uncovered_funds.reduce((s, u) => s + u.value_eur, 0)

  return (
    <div className="space-y-4" ref={scrollRef}>
      {isCcy && (data.derived_funds?.length ?? 0) > 0 && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500">
          Currency of {data.derived_funds!.length} fund{data.derived_funds!.length === 1 ? ' is' : 's are'} <strong>derived</strong> — from its country breakdown, or because it is a hedged share class: {data.derived_funds!.join(', ')}.
          A fund that publishes its own currencies (iShares funds are downloaded automatically) is exact; you can also type them in under Security Detail → Composition → <em>Currency exposure</em>.
        </div>
      )}
      {data.uncovered_funds.length > 0 && (
        <Notice>
          <strong>{data.uncovered_funds.length} fund{data.uncovered_funds.length === 1 ? '' : 's'} ({fmtEur(uncoveredValue)}, {(uncoveredValue / (data.total_eur || 1) * 100).toFixed(1)}% of the portfolio)</strong> {isCcy
            ? <>have nothing to look through and count in the currency they are quoted in (“Funds (no look-through)”). Add a country or currency breakdown under Security Detail → Composition:{' '}</>
            : <>have no country breakdown yet and are shown whole under “No country data”. Enter one in Security Detail → Composition → <em>Country exposure</em>:{' '}</>}
          {data.uncovered_funds.slice(0, 8).map((u, i) => (
            <span key={u.securities_id}>{i > 0 && ', '}<SecLink id={u.securities_id}>{u.ticker || u.name}</SecLink></span>
          ))}{data.uncovered_funds.length > 8 ? '…' : ''}
        </Notice>
      )}

      <Plot
        data={categories.map(cat => ({
          type: 'bar' as const, orientation: 'h' as const, name: cat,
          y: [...chartCountries].reverse().map(c => c.name),
          x: [...chartCountries].reverse().map(c => c.categories.find(k => k.category === cat)?.value_eur ?? 0),
          marker: { color: COUNTRY_CAT_COLORS[cat] ?? '#94a3b8' },
          hovertemplate: `%{y} · ${cat}: €%{x:,.0f}<extra></extra>`,
        }))}
        layout={{ barmode: 'stack' as const, height: Math.max(260, chartCountries.length * 28 + 90), margin: { t: 10, r: 20, b: 60, l: 170 },
          xaxis: { tickformat: ',.0f', tickprefix: '€' }, legend: { orientation: 'h' as const, y: -0.15 }, ...plotLayout(isDark) }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />

      <div className="flex flex-wrap items-center gap-3">
        <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={isCcy ? 'Filter by currency or instrument…' : 'Filter by country or instrument…'}
          className="rounded border border-slate-300 px-2 py-1 text-sm w-64" />
        <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setOpen(allKeys())}>Expand all</button>
        <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setOpen(new Set())}>Collapse all</button>
        {isCcy && (
          <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer" title="Add credit cards, loans and other liabilities (negative) as their own category, so each currency is a net position">
            <input type="checkbox" checked={liabilities} onChange={e => setLiabilities(e.target.checked)} /> Net of credit cards &amp; loans
          </label>
        )}
        <span className="text-xs text-slate-400">Total {fmtEur(data.total_eur)}</span>
        <span className="ml-auto"><CopyToExcelButton getRows={flat} /></span>
      </div>

      <div className="overflow-x-auto border border-slate-200 rounded-lg">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
            <tr>
              <th className="px-3 py-2 text-left">{isCcy ? 'Currency' : 'Country'} / category / instrument</th>
              {isCcy && <th className="px-3 py-2 text-right">Amount in currency</th>}
              <th className="px-3 py-2 text-right">Value (€)</th>
              <th className="px-3 py-2 text-right">% of portfolio</th>
              <th className="px-3 py-2 text-right">{isCcy ? '% of currency' : '% of country'}</th>
              {isCcy && <th className="px-3 py-2 text-right" title="What a 5% move in this currency against the euro would add or subtract (not shown for EUR)">5% FX move (€)</th>}
            </tr>
          </thead>
          <tbody>
            {countries.length === 0 && <tr><td colSpan={isCcy ? 6 : 4} className="px-3 py-6 text-center text-slate-400">Nothing matches.</td></tr>}
            {countries.map(c => {
              const cOpen = exporting || open.has(c.code) || !!q
              return (
                <Fragment key={c.code}>
                  <tr data-level={1} className="border-t border-slate-200 bg-slate-50/60 cursor-pointer hover:bg-slate-100" onClick={() => toggle(c.code)}>
                    <td className="px-3 py-2 font-semibold">{cOpen ? '▾' : '▸'} {c.name}{c.special && <span className="ml-2 text-xs font-normal text-slate-400">not a {isCcy ? 'currency' : 'country'}</span>}</td>
                    {isCcy && <td className="px-3 py-2 text-right tabular-nums">{c.native_value != null ? <>{fmtNum(c.native_value, 2)} <CurrencyLink code={c.code} className="text-xs text-blue-600 hover:underline" /></> : ''}</td>}
                    <td className="px-3 py-2 text-right tabular-nums font-semibold">{fmtEur(c.value_eur)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{c.pct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right text-slate-400">100%</td>
                    {isCcy && <td className="px-3 py-2 text-right tabular-nums text-amber-600">{c.impact_5pct_eur != null ? fmtEur(c.impact_5pct_eur) : ''}</td>}
                  </tr>
                  {cOpen && c.categories.map(k => {
                    const key = `${c.code}|${k.category}`
                    const kOpen = exporting || open.has(key) || !!q
                    return (
                      <Fragment key={key}>
                        <tr data-level={2} className="border-t border-slate-100 cursor-pointer hover:bg-slate-50" onClick={() => toggle(key)}>
                          <td className="pl-8 pr-3 py-1.5">
                            <span className="inline-block w-2.5 h-2.5 rounded-sm mr-2 align-middle" style={{ background: COUNTRY_CAT_COLORS[k.category] ?? '#94a3b8' }} />
                            {kOpen ? '▾' : '▸'} {k.category}
                          </td>
                          {isCcy && <td className="px-3 py-1.5 text-right tabular-nums text-slate-500">{native(c, k.value_eur) != null ? fmtNum(native(c, k.value_eur)!, 2) : ''}</td>}
                          <td className="px-3 py-1.5 text-right tabular-nums">{fmtEur(k.value_eur)}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums text-slate-500">{k.pct.toFixed(2)}%</td>
                          <td className="px-3 py-1.5 text-right tabular-nums text-slate-400">{c.value_eur ? (k.value_eur / c.value_eur * 100).toFixed(1) : '0.0'}%</td>
                          {isCcy && <td className="px-3 py-1.5 text-right tabular-nums text-amber-600/80">{impact(c, k.value_eur) != null ? fmtEur(impact(c, k.value_eur)!) : ''}</td>}
                        </tr>
                        {kOpen && k.items.map(i => (
                          <tr key={`${key}|${i.securities_id}`} data-level={3} className="border-t border-slate-100 text-slate-600">
                            <td className="pl-16 pr-3 py-1">
                              {i.account_id
                                ? <AccountLink id={i.account_id} name={i.name} type={i.ticker || 'Checking'} />
                                : <SecLink id={i.securities_id as number}>{i.name}</SecLink>}
                              {i.ticker && !i.account_id && <span className="ml-1.5 font-mono text-xs text-slate-400">{i.ticker}</span>}
                              {i.via === 'Fund' && <span className="ml-2 text-[10px] bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded-full">via fund</span>}
                            </td>
                            {isCcy && <td className="px-3 py-1 text-right tabular-nums text-slate-400">{native(c, i.value_eur) != null ? fmtNum(native(c, i.value_eur)!, 2) : ''}</td>}
                            <td className="px-3 py-1 text-right tabular-nums">{fmtEur(i.value_eur)}</td>
                            <td className="px-3 py-1 text-right tabular-nums text-slate-400">{i.pct.toFixed(2)}%</td>
                            <td className="px-3 py-1 text-right tabular-nums text-slate-400">{k.value_eur ? (i.value_eur / k.value_eur * 100).toFixed(1) : '0.0'}% of category</td>
                            {isCcy && <td className="px-3 py-1 text-right tabular-nums text-amber-600/70">{impact(c, i.value_eur) != null ? fmtEur(impact(c, i.value_eur)!) : ''}</td>}
                          </tr>
                        ))}
                      </Fragment>
                    )
                  })}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      <ul className="list-disc pl-4 space-y-1 text-xs text-slate-400">{data.notes.map((t, i) => <li key={i}>{t}</li>)}</ul>
    </div>
  )
}

// hideControls: the second column of a side-by-side comparison, which follows the first one's sub-tab and "Compare vs" date (same remembered values).
function XRayTab({ accountIds, hideControls = false }: { accountIds?: number[]; hideControls?: boolean }) {
  const [tab, setTab] = usePersist('xray_tab', 'Asset Allocation')
  const [compareDate, setCompareDate] = usePersist('xray_compare_date', '')
  const today = todayLocal()
  return (
    <div className="space-y-3">
      {!hideControls && <SubTabs tabs={['Asset Allocation', 'Sector Weighting', 'Style Box', 'Bond Quality', 'Country Exposure', 'Currency Exposure', 'Stock Overlap', 'Expense Ratio']} active={tab} onChange={setTab} />}
      {!hideControls && tab !== 'Country Exposure' && tab !== 'Currency Exposure' && (
      <div className="flex flex-wrap items-center gap-2 text-sm bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
        <Tooltip text="Show current values alongside a past date's, reconstructed from your transaction history and historical prices/FX. Sector weights, asset mix, credit ratings, category, and expense ratio always reflect today's fund data — Oikos has no historical version of a fund's own internal makeup.">
          <span className="text-slate-500 cursor-help underline decoration-dotted">Compare vs</span>
        </Tooltip>
        <DateInput type="date" max={today} value={compareDate}
          onChange={e => setCompareDate(e.target.value)}
          className="rounded border border-slate-300 px-2 py-1 text-xs" />
        <button onClick={() => setCompareDate(lastMonthEnd())} className="text-xs text-blue-600 hover:underline">End of last month</button>
        {compareDate && <button onClick={() => setCompareDate('')} className="text-xs text-slate-400 hover:text-slate-600 underline">Clear</button>}
      </div>
      )}
      {tab === 'Country Exposure' && <XrayCountryExposureTab accountIds={accountIds} />}
      {tab === 'Currency Exposure' && <XrayCountryExposureTab accountIds={accountIds} mode="currency" />}
      {tab === 'Asset Allocation' && <XrayAssetAllocationTab accountIds={accountIds} compareDate={compareDate || undefined} />}
      {tab === 'Sector Weighting' && <XraySectorWeightingTab accountIds={accountIds} compareDate={compareDate || undefined} />}
      {tab === 'Style Box' && <XrayStyleBoxTab accountIds={accountIds} compareDate={compareDate || undefined} />}
      {tab === 'Bond Quality' && <XrayBondQualityTab accountIds={accountIds} compareDate={compareDate || undefined} />}
      {tab === 'Stock Overlap' && <XrayStockOverlapTab accountIds={accountIds} compareDate={compareDate || undefined} />}
      {tab === 'Expense Ratio' && <XrayExpenseRatioTab accountIds={accountIds} compareDate={compareDate || undefined} />}
    </div>
  )
}

function HoldingsSnapshotTab({ accountIds }: { accountIds?: number[] }) {
  const liveRefetchMs = useLiveRefetchInterval()
  const { data = [], isLoading } = useQuery({ queryKey: ['portfolio-summary', accountIds], queryFn: () => getPortfolioSummary(accountIds), refetchInterval: liveRefetchMs })
  const rows = data as Row[]
  const { sorted: holdSorted, sortKey: holdSK, sortDir: holdSD, toggleSort: holdSort } = useSortTablePersisted(rows, 'holdings-snapshot-sort', 'value_eur', 'desc')
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const total = rows.reduce((s, r) => s + Number(r.value_eur ?? 0), 0)
  return (
    <div className="space-y-3">
      <KpiCard label="Total Portfolio Value" value={fmtEur(total)} color="text-blue-700" />
      <WithCopy scrollKey="holdings-snapshot">
      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500">
            <ColHeader label="Security" sortKey="security" currentKey={holdSK} currentDir={holdSD} onSort={holdSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Ticker" sortKey="ticker" currentKey={holdSK} currentDir={holdSD} onSort={holdSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Account" sortKey="account" currentKey={holdSK} currentDir={holdSD} onSort={holdSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Quantity" sortKey="quantity" currentKey={holdSK} currentDir={holdSD} onSort={holdSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Price" sortKey="last_price" currentKey={holdSK} currentDir={holdSD} onSort={holdSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Ccy" sortKey="currency" currentKey={holdSK} currentDir={holdSD} onSort={holdSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Value (€)" sortKey="value_eur" currentKey={holdSK} currentDir={holdSD} onSort={holdSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Weight %</th>
          </tr></thead>
          <tbody>
            {holdSorted.map((r, i) => (
              <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-2 py-1.5 font-medium"><SecLink id={r.securities_id}>{String(r.security)}</SecLink></td>
                <td className="px-2 py-1.5 font-mono text-slate-500 text-xs"><SecLink id={r.securities_id}>{String(r.ticker ?? '—')}</SecLink></td>
                <td className="px-2 py-1.5 text-slate-500"><AccountLink id={r.accounts_id as number} name={String(r.account)} type={String(r.account_type ?? '')} /></td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtNum(Number(r.quantity), 4)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtNum(Number(r.last_price ?? 0), 4)}</td>
                <td className="px-2 py-1.5 text-slate-500"><CurrencyLink code={r.currency} /></td>
                <td className="px-2 py-1.5 text-right tabular-nums font-medium">{fmtEur(Number(r.value_eur ?? 0))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{total > 0 ? (Number(r.value_eur ?? 0) / total * 100).toFixed(1) + '%' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </WithCopy>
    </div>
  )
}

function DetailAnalysisTab({ asOf, accountIds }: { asOf: string; accountIds?: number[] }) {
  // Fetch available month-end dates within the reporting period
  const { data: histData = [] } = useQuery({
    queryKey: ['inv-positions-history', asOf, accountIds],
    queryFn: () => getInvestmentPositionsHistory(asOf, accountIds),
  })
  const availableDates = [...new Set((histData as Row[]).map(r => String(r.date)))].sort().reverse()
  const [selectedDate, setSelectedDate] = useState<string>('')
  const snapshotDate = selectedDate || availableDates[0] || asOf

  const { data = [], isLoading } = useQuery({
    queryKey: ['holdings-snapshot', snapshotDate, accountIds],
    queryFn: () => getHoldingsSnapshot(snapshotDate, accountIds),
    enabled: !!snapshotDate,
  })
  const rows = data as Row[]
  const { sorted, sortKey: sk, sortDir: sd, toggleSort } = useSortTablePersisted(rows, 'detail-analysis-sort', 'value_eur', 'desc')
  const total = rows.reduce((s, r) => s + Number(r.value_eur ?? 0), 0)
  return (
    <div className="space-y-3">
      {availableDates.length > 0 && (
        <div className="flex items-center gap-3">
          <label className="text-sm text-slate-500 font-medium whitespace-nowrap">Snapshot Date:</label>
          <select
            value={snapshotDate}
            onChange={e => setSelectedDate(e.target.value)}
            className="border border-slate-200 rounded px-3 py-1.5 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-blue-400"
          >
            {availableDates.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
      )}
    {isLoading ? <div className="flex justify-center py-12"><Spinner /></div> : (
    <WithCopy scrollKey="detail-analysis">
    <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-320px)] text-xs">
      <table className="w-full border-collapse">
        <thead className="sticky top-0 z-10 bg-slate-50">
          <tr className="text-xs text-slate-500">
            <ColHeader label="Account" sortKey="account" currentKey={sk} currentDir={sd} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Security" sortKey="security" currentKey={sk} currentDir={sd} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Ticker" sortKey="ticker" currentKey={sk} currentDir={sd} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Type" sortKey="type" currentKey={sk} currentDir={sd} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Ccy" sortKey="currency" currentKey={sk} currentDir={sd} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Quantity" sortKey="quantity" currentKey={sk} currentDir={sd} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Price" sortKey="price" currentKey={sk} currentDir={sd} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Price Date" sortKey="price_date" currentKey={sk} currentDir={sd} onSort={toggleSort} className="text-left px-2 py-1.5 border-b border-slate-200" />
            <ColHeader label="Value (€)" sortKey="value_eur" currentKey={sk} currentDir={sd} onSort={toggleSort} align="right" className="px-2 py-1.5 border-b border-slate-200" />
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
              <td className="px-2 py-1.5 text-slate-500"><AccountLink id={r.accounts_id as number} name={String(r.account)} type={String(r.account_type ?? '')} /></td>
              <td className="px-2 py-1.5 font-medium"><SecLink id={r.securities_id}>{String(r.security)}</SecLink></td>
              <td className="px-2 py-1.5 font-mono text-slate-400 text-xs">{String(r.ticker ?? '—')}</td>
              <td className="px-2 py-1.5 text-slate-500">{String(r.type ?? '—')}</td>
              <td className="px-2 py-1.5 text-slate-500"><CurrencyLink code={r.currency} /></td>
              <td className="px-2 py-1.5 text-right tabular-nums">{fmtNum(Number(r.quantity), 8)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{fmtNum(Number(r.price), 4)}</td>
              <td className="px-2 py-1.5 text-slate-400 text-xs">{fmtDateOrMonth(r.price_date as string | null)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums font-medium">{fmtEur(Number(r.value_eur))}</td>
            </tr>
          ))}
          <tr className="border-t-2 border-slate-300 bg-slate-50 font-semibold">
            <td colSpan={8} className="px-2 py-1.5 text-right text-xs text-slate-600">Total</td>
            <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(total)}</td>
          </tr>
        </tbody>
      </table>
    </div>
    </WithCopy>
    )}
    </div>
  )
}

// Every investment-related cost, grouped by the broker/institution that
// charged it, so the real all-in cost of holding at each one is visible in
// one place instead of scattered across sub-categories. Two sources, unioned
// server-side: cash-side fees categorised under "Investment Expenses" (Service
// Fees, Custody Fees, VAT on Fees, Transfer Fees, Lawyer Fees, etc.), and
// Investments-table charges recorded directly on the investment account
// itself (Saxo custody/VAT/CFD-financing CashOuts, FxPro MT5 swap MiscExps,
// etc.) — the latter never goes through Splits/Categories at all, so it's
// otherwise invisible everywhere else in the app, Income & Expense included.
// Prompted by working out Alpha Finance's quarterly custody fee (a variable
// "cost" receipt plus a fixed custody+VAT pair) — this generalizes that to
// every broker/institution at once, not just Alpha Finance.
type CostByBrokerRow = {
  broker: string; category: string; source: 'cash' | 'investment'
  transaction_id: number; account_id: number; date: string
  description: string | null; account_name: string; amount: number
}
function CostsByBrokerTab() {
  const exporting = useExporting()
  const navigate = useNavigate()
  const [ytd, setYtd] = usePersist('costs_broker_ytd', false)
  const [lookback, setLookback] = usePersist('costs_broker_lookback', 36500)
  const [expandedBroker, setExpandedBroker] = useState<Set<string>>(new Set())
  const [expandedCategory, setExpandedCategory] = useState<Set<string>>(new Set())

  const today = new Date()
  const startDate = ytd ? `${today.getFullYear()}-01-01` : toLocalISODate(new Date(today.getTime() - lookback * 86400000))
  const endDate = '2099-12-31'

  const { data, isLoading } = useQuery({
    queryKey: ['costs-by-broker', startDate, endDate],
    queryFn: () => getCostsByBroker(startDate, endDate),
  })
  const result = data as { by_broker: { broker: string; total: number; by_category: { category: string; amount: number }[] }[]; transactions: CostByBrokerRow[] } | undefined
  const byBroker = result?.by_broker ?? []
  const allTransactions = result?.transactions ?? []
  const grandTotal = byBroker.reduce((s, b) => s + Number(b.total), 0)

  const toggleBroker = (broker: string) => setExpandedBroker(prev => {
    const next = new Set(prev)
    if (next.has(broker)) next.delete(broker); else next.add(broker)
    return next
  })
  const toggleCategory = (key: string) => setExpandedCategory(prev => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key); else next.add(key)
    return next
  })
  const openTransaction = (r: CostByBrokerRow) => {
    if (r.source === 'cash') {
      navigate(`/register?accountsId=${r.account_id}&transactionId=${r.transaction_id}&from=report`)
    } else {
      navigate(`/investments?accountsId=${r.account_id}&tab=transactions&investmentId=${r.transaction_id}&from=report`)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-slate-500">
          <Tooltip text="Every investment-related cost — cash-side fees categorised under 'Investment Expenses' (Service Fees, Custody Fees, VAT on Fees, Transfer Fees, Lawyer Fees, etc.), plus charges recorded directly on the investment account itself (broker custody/VAT/financing charges, swap fees, etc.) — grouped by the account's Institution. A reimbursement posted under the same category (e.g. someone else's share of a cost you fronted, credited back to you) nets against it rather than adding to it — shown in green when a category or broker nets to a credit overall. Click a broker, then a category, to drill down to individual transactions; double-click one to open it.">
            Lookback
          </Tooltip>
        </label>
        <button onClick={() => setYtd(true)}
          className={`px-2 py-1 text-xs rounded border ${ytd ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
          YTD
        </button>
        {([91, 182, 365, 730, 1095, 1825, 36500] as const).map(d => (
          <button key={d} onClick={() => { setYtd(false); setLookback(d) }}
            className={`px-2 py-1 text-xs rounded border ${!ytd && lookback === d ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
            {d === 91 ? '3M' : d === 182 ? '6M' : d === 365 ? '1Y' : d === 730 ? '2Y' : d === 1095 ? '3Y' : d === 1825 ? '5Y' : 'All'}
          </button>
        ))}
      </div>

      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div> : (
        <WithCopy>
          <div className="space-y-2">
            <div className="bg-slate-50 rounded-lg p-4 flex items-center justify-between">
              <span className="text-sm font-medium text-slate-600">Total across all brokers</span>
              <span data-kpi className={`text-xl font-bold ${grandTotal < 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(grandTotal)}</span>
            </div>
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b-2 border-slate-200 text-xs text-slate-500">
                  <th className="text-left px-2 py-1.5">Broker</th>
                  <th className="text-right px-2 py-1.5">Total Cost</th>
                </tr>
              </thead>
              <tbody>
                {byBroker.map(b => (
                  <React.Fragment key={b.broker}>
                    <tr data-level={1} className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer font-medium" onClick={() => toggleBroker(b.broker)}>
                      <td className="px-2 py-1.5">
                        <span className="inline-flex items-center gap-1">
                          {expandedBroker.has(b.broker) ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          {b.broker}
                        </span>
                      </td>
                      <td className={`px-2 py-1.5 text-right tabular-nums ${Number(b.total) < 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(Number(b.total))}</td>
                    </tr>
                    {(exporting || expandedBroker.has(b.broker)) && b.by_category.map(c => {
                      const catKey = `${b.broker}::${c.category}`
                      const catTransactions = allTransactions.filter(t => t.broker === b.broker && t.category === c.category)
                      return (
                        <React.Fragment key={catKey}>
                          <tr data-level={2} className="border-b border-slate-50 text-slate-500 hover:bg-slate-50 cursor-pointer" onClick={() => toggleCategory(catKey)}>
                            <td className="px-2 py-1 pl-7">
                              <span className="inline-flex items-center gap-1">
                                {expandedCategory.has(catKey) ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                {c.category}
                              </span>
                            </td>
                            <td className={`px-2 py-1 text-right tabular-nums ${Number(c.amount) < 0 ? 'text-green-700' : ''}`}>{fmtEur(Number(c.amount))}</td>
                          </tr>
                          {(exporting || expandedCategory.has(catKey)) && catTransactions.map(t => (
                            <tr key={`${t.source}-${t.transaction_id}`} data-level={3}
                              className="border-b border-slate-50 text-xs text-slate-400 hover:bg-blue-50 hover:text-slate-600 cursor-pointer"
                              onDoubleClick={() => openTransaction(t)}>
                              <td className="px-2 py-1 pl-12">
                                <span className="tabular-nums">{fmtDateOrMonth(String(t.date))}</span>{' — '}
                                {t.description || '—'}{' · '}{t.account_name}
                              </td>
                              <td className={`px-2 py-1 text-right tabular-nums ${Number(t.amount) < 0 ? 'text-green-600' : ''}`}>{fmtEur(Number(t.amount))}</td>
                            </tr>
                          ))}
                        </React.Fragment>
                      )
                    })}
                  </React.Fragment>
                ))}
                {byBroker.length === 0 && (
                  <tr><td colSpan={2} className="px-2 py-8 text-center text-slate-400">No investment expense transactions in this range.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </WithCopy>
      )}
    </div>
  )
}

function InvPositionsSection() {
  const [tab, setTab] = usePersist('inv_positions_tab', 'Graph')
  // One-time migration: this sub-tab was labeled 'X-Ray' before the rename to
  // 'Portfolio Analysis' — a user with that value already persisted would
  // otherwise land on a blank pane, since nothing below matches the old label.
  // 'FX Exposure' was folded into Portfolio Analysis → Currency Exposure; send a persisted old value there.
  useEffect(() => { if (tab === 'X-Ray' || tab === 'FX Exposure') setTab('Portfolio Analysis') }, [tab, setTab])
  const [presetAccountIds, setPresetAccountIds] = useState<number[] | undefined>(undefined)
  // Portfolio Analysis can set a second Account Preset beside the first, to compare two sets of accounts (family members, brokers, entities) side by side.
  const [selPreset] = usePersist<string>('preset_sel_inv_positions', FULL_PORTFOLIO)
  const [comparePreset, setComparePreset] = usePersist<string>('xray_compare_preset', '')
  const { data: savedPresets = EMPTY_PRESET_ROWS } = useQuery({ queryKey: ['portfolio-presets', 'inv_positions'], queryFn: () => getPortfolioPresets('inv_positions') })
  const presetRows = savedPresets as { preset_id: number; preset_name: string; account_ids: number[] }[]
  const compareIds: number[] | undefined | null = !comparePreset ? null : comparePreset === FULL_PORTFOLIO ? undefined : (presetRows.find(p => p.preset_name === comparePreset)?.account_ids ?? null)

  // "Reset" goes to Dec 31 of the previous calendar year; the date chosen is kept, like the other reports' dates
  const defaultDate = `${new Date().getFullYear() - 1}-12-31`
  const [savedAsOf, setAsOf] = usePersist<string>('inv_positions_as_of', '2020-01-01')
  const asOf = savedAsOf || defaultDate

  return (
    <div className="space-y-3">
      <PortfolioPresetBar reportScope="inv_positions" eligibleTypes={INV_POSITION_ACCOUNT_TYPES} onChange={setPresetAccountIds} />

      {/* Shared date control — applies to Graph, Summary and Detail Analysis only; hidden
          elsewhere since Current Holdings and Portfolio Analysis always
          show live data and ignore it, which was confusing to leave visible. */}
      {(tab === 'Graph' || tab === 'Summary' || tab === 'Detail Analysis') && (
        <div className="flex items-center gap-3 pb-1 border-b border-slate-100">
          <label className="text-sm text-slate-500 font-medium whitespace-nowrap">As of date:</label>
          <DateInput
            type="date"
            value={asOf}
            onChange={e => setAsOf(e.target.value)}
            className="border border-slate-200 rounded px-3 py-1 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-blue-400"
          />
          <button
            onClick={() => setAsOf(defaultDate)}
            className="text-xs text-slate-400 hover:text-slate-600 underline"
          >
            Reset to {fmtDateOrMonth(defaultDate)}
          </button>
        </div>
      )}

      <SubTabs tabs={['Graph', 'Summary', 'Detail Analysis', 'Current Holdings', 'Portfolio Analysis', 'Costs by Broker']} active={tab} onChange={setTab} />
      {tab === 'Graph' && <InvPositionsGraph startDate={asOf} accountIds={presetAccountIds} />}
      {tab === 'Summary' && <InvPositionsSummary startDate={asOf} accountIds={presetAccountIds} />}
      {tab === 'Detail Analysis' && <DetailAnalysisTab asOf={asOf} accountIds={presetAccountIds} />}
      {tab === 'Costs by Broker' && <CostsByBrokerTab />}
      {tab === 'Current Holdings' && <HoldingsSnapshotTab accountIds={presetAccountIds} />}
      {tab === 'Portfolio Analysis' && (
        <>
          <div className={`flex flex-wrap items-center gap-2 text-sm rounded-lg border px-3 py-2 ${compareIds !== null ? 'border-blue-300 bg-blue-50' : 'border-slate-200 bg-slate-50'}`}>
            <span className="font-semibold text-slate-700">⚖️ Compare two presets</span>
            <label className="text-slate-500">with</label>
            <select className="rounded border border-slate-300 px-2 py-1 text-sm bg-white" value={comparePreset} onChange={e => setComparePreset(e.target.value)}>
              <option value="">— none —</option>
              <option value={FULL_PORTFOLIO}>{FULL_PORTFOLIO}</option>
              {[...presetRows].sort((a, b) => a.preset_name.localeCompare(b.preset_name)).map(p => <option key={p.preset_id} value={p.preset_name}>{p.preset_name}</option>)}
            </select>
            {compareIds !== null
              ? <><span className="text-xs text-slate-600">shows <b>{selPreset}</b> and <b>{comparePreset}</b> side by side; the sub-tab and date follow the left one</span>
                  <button className="text-xs text-blue-600 hover:underline ml-auto" onClick={() => setComparePreset('')}>Stop comparing</button></>
              : <span className="text-xs text-slate-400">pick a second preset to see it next to <b>{selPreset}</b></span>}
          </div>
          {compareIds !== null ? (
            <XRayCompactContext.Provider value={true}><div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
              <div className="min-w-0 border border-slate-200 rounded-lg p-3"><p className="text-sm font-semibold text-slate-700 mb-2">{selPreset}</p><XRayTab accountIds={presetAccountIds} /></div>
              <div className="min-w-0 border border-slate-200 rounded-lg p-3"><p className="text-sm font-semibold text-slate-700 mb-2">{comparePreset}</p><XRayTab accountIds={compareIds} hideControls /></div>
            </div></XRayCompactContext.Provider>
          ) : <XRayTab accountIds={presetAccountIds} />}
        </>
      )}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 3. INVESTMENT PERFORMANCE
// ════════════════════════════════════════════════════════════════════════════
type PnlWindow = 'dtd' | 'wtd' | 'mtd' | 'qtd' | 'ytd' | '1y' | '3y' | '5y' | 'all' | 'range'
const PNL_WINDOWS = [
  { k: 'dtd' as PnlWindow, label: 'D' }, { k: 'wtd' as PnlWindow, label: 'W' },
  { k: 'mtd' as PnlWindow, label: 'M' }, { k: 'qtd' as PnlWindow, label: 'Q' },
  { k: 'ytd' as PnlWindow, label: 'YTD' },
  { k: '1y' as PnlWindow, label: '1Y' }, { k: '3y' as PnlWindow, label: '3Y' }, { k: '5y' as PnlWindow, label: '5Y' },
  { k: 'all' as PnlWindow, label: 'All' },
  { k: 'range' as PnlWindow, label: 'From–To' },
]

// The From-To window: each end is T (today), T-1…T-3 (that many weekdays back) or a custom date.
const RANGE_FROM_PRESETS = ['T-1', 'T-2', 'T-3', 'custom'] as const
const RANGE_TO_PRESETS = ['T', 'T-1', 'T-2', 'custom'] as const
const isoLocal = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
function presetDate(preset: string, custom: string): string {
  if (preset === 'custom') return custom
  const n = preset === 'T' ? 0 : Number(preset.slice(2))
  const d = new Date()
  for (let i = 0; i < n;) { d.setDate(d.getDate() - 1); if (d.getDay() !== 0 && d.getDay() !== 6) i++ }
  return isoLocal(d)
}
const ddmm = (iso: string) => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '?'
function pnlKey(w: PnlWindow) { return w === 'all' ? 'pnl_net_all_time_eur' : `pnl_${w}_eur` }
const LONG_TERM_YEARS: Record<string, number> = { '1y': 1, '3y': 3, '5y': 5, '1Y': 1, '3Y': 3, '5Y': 5 }

// Long-term P&L (1Y/3Y/5Y) lives in its own endpoint/query, separate from the base P&L
// data (which covers DTD/WTD/MTD/QTD/YTD/All-Time and is live-refetched) — this only
// fetches when one of those long-term periods is actually selected (`years` non-null),
// and merges its per-(account,security) result into the base rows on demand.
function useLongTermPnl(years: number | { from: string; to: string } | null) {
  const { data, isLoading } = useQuery({
    queryKey: ['pnl-period', years],
    queryFn: () => getPnlPeriod(years as number | { from: string; to: string }),
    enabled: years != null,
  })
  return useMemo(() => {
    const map = new Map<string, { eur: number; pct: number | null }>()
    for (const r of (data ?? []) as Row[]) {
      map.set(`${r.accounts_id}-${r.securities_id}`, { eur: Number(r.pnl_eur ?? 0), pct: r.pnl_percent != null ? Number(r.pnl_percent) : null })
    }
    return { map, isLoading: years != null && isLoading }
  }, [data, isLoading, years])
}
function mergeLongTermPnl(rows: Row[], eurKey: string | null, pctKey: string | null, map: Map<string, { eur: number; pct: number | null }>): Row[] {
  if (!eurKey) return rows
  return rows.map(r => {
    const hit = map.get(`${r.accounts_id}-${r.securities_id}`)
    return { ...r, [eurKey]: hit?.eur ?? 0, ...(pctKey ? { [pctKey]: hit?.pct ?? null } : {}) }
  })
}

function PnlCell({ val, pct }: { val: number; pct?: number | null }) {
  const color = val >= 0 ? 'text-green-700' : 'text-red-600'
  return (
    <td className={`px-3 py-2 text-right tabular-nums font-medium ${color}`}>
      {fmtEur(val)}{pct != null && <span className="ml-1 text-xs opacity-70">({fmtPct(pct)})</span>}
    </td>
  )
}

// Lets you type a manual price directly into the P&L drill-down table; on Enter/blur it's
// saved as today's Historical_Prices row for that security (upsert — overwrites any price
// already recorded for today) and the P&L numbers refetch to reflect it.
function EditablePriceCell({ securitiesId, price, currency, onSaved }: {
  securitiesId: unknown; price: number | null; currency: string; onSaved: () => void
}) {
  const [value, setValue] = useState(price != null ? String(price) : '')
  const [saving, setSaving] = useState(false)
  if (useOnChange(price)) setValue(price != null ? String(price) : '')

  const save = async () => {
    const num = Number(value)
    if (!securitiesId || !value.trim() || isNaN(num) || num === price) return
    setSaving(true)
    try {
      await addPrice({ security_id: Number(securitiesId), date: todayLocal(), close: num })
      onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    // On a phone the table is a list of cards whose values sit on the left, so the price does too (it stayed pushed to the right, apart from the rest).
    <td className="px-2 py-1 text-right">
      <div className="flex items-center justify-start md:justify-end gap-1">
        <span className="text-slate-400 text-xs">{getCurrencySymbol(currency)}</span>
        <input
          type="number"
          step="any"
          value={value}
          disabled={saving}
          onChange={e => setValue(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
          onBlur={save}
          className="w-20 text-left md:text-right tabular-nums text-slate-700 bg-transparent border border-transparent hover:border-slate-200 focus:border-blue-400 focus:bg-white rounded px-0 md:px-1 py-0 md:py-0.5 text-sm outline-none disabled:opacity-50"
        />
      </div>
    </td>
  )
}

function ChkBox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="rounded" />
      {label}
    </label>
  )
}

// A closed position's value and quantity are rarely exactly 0: the buys and sells leave floating-point residue such as 1e-17, which shows as -€0.00 and,
// as the divisor of a percentage, gave figures like -7,284,663,793,667,772,416%. Below a cent (or the given tolerance) the amount counts as zero, and a
// percentage of zero is no percentage at all.
const zeroIfDust = (v: number, tol = 0.005) => Math.abs(v) < tol ? 0 : v
const pctOf = (num: number, den: number) => Math.abs(den) < 0.01 ? null : (num / den) * 100
// Realized % is measured against the cost of what was sold: everything ever paid in (buys, fees, transfers in) less the cost of what is still held.
// None is stored, so it is derived here; a position never sold has none (and so no Realized %), and the odd one that comes out negative — a transfer
// or corporate action recorded without its cost — counts as none rather than giving a made-up figure.
const soldCostOf = (r: Row) => {
  const c = Number(r.gross_invested_all_time_eur ?? 0) - (Number(r.current_value_eur ?? 0) - Number(r.unrealized_pnl_eur ?? 0))
  return c >= 0.01 ? c : 0
}
function RealPctCell({ pct }: { pct: number | null }) {
  return <td className={`px-3 py-2 text-right tabular-nums ${pct == null ? 'text-slate-400' : pct >= 0 ? 'text-green-700' : 'text-red-600'}`}>{pct != null ? `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%` : '—'}</td>
}

function PnlReport({ accountIds }: { accountIds?: number[] }) {
  const exporting = useExporting()
  const qc = useQueryClient()
  const liveRefetchMs = useLiveRefetchInterval()
  const [win, setWin] = usePersist<PnlWindow>('pnl_win', 'ytd')
  const [showClosedAccounts, setShowClosedAccounts] = usePersist('pnl_showClosedAccounts', false)
  const [showFxSplit, setShowFxSplit] = usePersist('pnl_showFxSplit', false)
  const [showPct, setShowPct] = usePersist('pnl_showPct', true)
  const [showClosedPositions, setShowClosedPositions] = usePersist('pnl_showClosedPositions', false)
  // By Account: one row per account, click one for its securities. By Security: one row per security, totalled across the accounts that hold it,
  // with a row per account under it when it is held in more than one.
  const [pnlView, setPnlView] = usePersist<'account' | 'security'>('pnl_view', 'account')
  const [collapsedSecs, setCollapsedSecs] = useState<Set<string>>(new Set())
  const [showBenchmark, setShowBenchmark] = useState(false)
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedAccount = searchParams.get('pnl_account')
  const setSelectedAccount = (acc: string | null) => {
    setShowBenchmark(false)
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      if (acc) next.set('pnl_account', acc); else next.delete('pnl_account')
      return next
    }, { replace: false })
  }

  const { data = [], isLoading } = useQuery({ queryKey: ['pnl'], queryFn: () => getPnl('1900-01-01'), refetchInterval: liveRefetchMs })
  const [rangeFrom, setRangeFrom] = usePersist<string>('pnl_range_from', 'T-1')
  const [rangeTo, setRangeTo] = usePersist<string>('pnl_range_to', 'T')
  const [rangeFromDate, setRangeFromDate] = usePersist<string>('pnl_range_from_date', '')
  const [rangeToDate, setRangeToDate] = usePersist<string>('pnl_range_to_date', '')
  const fromIso = presetDate(rangeFrom, rangeFromDate), toIso = presetDate(rangeTo, rangeToDate)
  const rangeOk = !!fromIso && !!toIso && fromIso < toIso
  const ltYears = win === 'range' ? (rangeOk ? { from: fromIso, to: toIso } : null) : (LONG_TERM_YEARS[win] ?? null)
  const { map: ltMap, isLoading: ltLoading } = useLongTermPnl(ltYears)
  const winLabel = win === 'range' ? `${ddmm(fromIso)}→${ddmm(toIso)}` : win.toUpperCase()

  // Derive all data BEFORE any early return so hooks are always called in the same order
  // Only the accounts of the Account Preset (undefined = Full Portfolio).
  const rows = useMemo(
    () => mergeLongTermPnl(data as Row[], ltYears ? pnlKey(win) : null, ltYears ? `pnl_${win}_percent` : null, ltMap)
      .filter(r => !accountIds || accountIds.includes(Number(r.accounts_id))),
    [data, win, ltYears, ltMap, accountIds],
  )
  const pk = pnlKey(win)
  const mktKey = win === 'dtd' ? 'pnl_dtd_market_eur' : win === 'ytd' ? 'pnl_ytd_market_eur' : null
  const fxKey  = win === 'dtd' ? 'pnl_dtd_fx_eur'     : win === 'ytd' ? 'pnl_ytd_fx_eur'     : null

  const accountMap = new Map<string, Row[]>()
  for (const r of rows) {
    const acc = String(r.accounts_name)
    if (!accountMap.has(acc)) accountMap.set(acc, [])
    accountMap.get(acc)!.push(r)
  }

  // Cumulative buy/sell quantities on fully-closed positions rarely net to exactly 0 —
  // floating-point residue (e.g. 1e-15) survives the sum, so compare against a cent
  // tolerance rather than exact equality.
  const isClosedAccount = (acRows: Row[]) => acRows.every(r => Math.abs(Number(r.current_value_eur ?? 0)) < 0.01)
  const isClosedPosition = (r: Row) => Math.abs(Number(r.current_value_eur ?? 0)) < 0.01

  const accounts = Array.from(accountMap.entries())
    .filter(([, acRows]) => showClosedAccounts || !isClosedAccount(acRows))
    .map(([name, acRows]) => {
      const value = acRows.reduce((s, r) => s + Number(r.current_value_eur ?? 0), 0)
      const pnl = acRows.reduce((s, r) => s + Number(r[pk] ?? 0), 0)
      const unrealized = acRows.reduce((s, r) => s + Number(r.unrealized_pnl_eur ?? 0), 0)
      const cost = value - unrealized
      const realizedSum = acRows.reduce((s, r) => s + Number(r.realized_pnl_eur ?? 0), 0)
      return {
        name,
        closed: isClosedAccount(acRows),
        realized_pct: pctOf(realizedSum, acRows.reduce((s, r) => s + soldCostOf(r), 0)),
        value,
        pnl,
        pnl_pct: pctOf(pnl, value),
        unrealized,
        unrealized_pct: pctOf(unrealized, cost),
        realized: acRows.reduce((s, r) => s + Number(r.realized_pnl_eur ?? 0), 0),
        sold_cost: acRows.reduce((s, r) => s + soldCostOf(r), 0),
        market: mktKey ? acRows.reduce((s, r) => s + Number(r[mktKey] ?? 0), 0) : null,
        fx: fxKey ? acRows.reduce((s, r) => s + Number(r[fxKey] ?? 0), 0) : null,
      }
    })

  const totalValue = accounts.reduce((s, a) => s + a.value, 0)
  const totalPnl   = accounts.reduce((s, a) => s + a.pnl, 0)
  const totalUnreal = accounts.reduce((s, a) => s + a.unrealized, 0)
  const totalReal  = accounts.reduce((s, a) => s + a.realized, 0)
  const totalRealPct = pctOf(totalReal, accounts.reduce((s, a) => s + a.sold_cost, 0))
  const totalMkt   = mktKey ? accounts.reduce((s, a) => s + (a.market ?? 0), 0) : null
  const totalFx    = fxKey  ? accounts.reduce((s, a) => s + (a.fx    ?? 0), 0) : null
  // Same conventions already used per-row below: P&L% vs. current value, Unrealized% vs. cost basis.
  // Realized P&L has no cost-basis denominator available (positions are already closed), so it's
  // left without a percentage rather than showing a made-up figure.
  const totalPnlPct    = pctOf(totalPnl, totalValue)
  const totalCostBasis = totalValue - totalUnreal
  const totalUnrealPct = pctOf(totalUnreal, totalCostBasis)

  const selectedAccountId: number | null = selectedAccount
    ? Number(accountMap.get(selectedAccount)?.[0]?.accounts_id ?? NaN) || null
    : null

  // Same daily-historical VaR as Reports → Securities Analysis → Risk Metrics (95% confidence,
  // 3-year/756-trading-day lookback — that tab's own default), reused here as one more Totals
  // figure rather than a full second risk panel. Portfolio-level always runs (no account_ids
  // filter); account-level only once a row's been drilled into, scoped to that one account —
  // the endpoint already supports this account_ids filter, so no backend change was needed.
  const { data: portfolioVar } = useQuery({
    queryKey: ['risk-metrics', 756, null, 'all', accountIds ?? null],
    queryFn: () => getRiskMetrics(756, null, accountIds),
    staleTime: 300_000,
  })
  const { data: accountVar } = useQuery({
    queryKey: ['risk-metrics', 756, null, selectedAccountId],
    queryFn: () => getRiskMetrics(756, null, selectedAccountId ? [selectedAccountId] : undefined),
    enabled: selectedAccountId != null,
    staleTime: 300_000,
  })

  const drillRows = selectedAccount
    ? (accountMap.get(selectedAccount) ?? [])
        .filter(r => showClosedPositions || !isClosedPosition(r))
        .map((r): Row => {
          const unreal = Number(r.unrealized_pnl_eur ?? 0)
          const value = Number(r.current_value_eur ?? 0)
          const cost = value - unreal
          const pnl = Number(r[pk] ?? 0)
          return {
            ...r,
            unrealized_pnl_pct: pctOf(unreal, cost),
            pnl_pct: pctOf(pnl, value),
            realized_pnl_pct: pctOf(Number(r.realized_pnl_eur ?? 0), soldCostOf(r)),
          }
        })
    : null

  // By Security: the per-account rows of each security added up. Qty adds up too (it is the same security); Unrealized % is against the combined
  // cost, P&L % against the combined value, YOC weighted by each account's cost.
  type SecAgg = Row & { key: string; children: Row[] }
  const withPcts = (r: Row): Row => {
    const unreal = Number(r.unrealized_pnl_eur ?? 0), value = Number(r.current_value_eur ?? 0), cost = value - unreal, pnl = Number(r[pk] ?? 0)
    return { ...r, unrealized_pnl_pct: pctOf(unreal, cost), pnl_pct: pctOf(pnl, value),
      realized_pnl_pct: pctOf(Number(r.realized_pnl_eur ?? 0), r.sold_cost_eur != null ? Number(r.sold_cost_eur) : soldCostOf(r)) }
  }
  const securityRows: SecAgg[] = (() => {
    const bySec = new Map<string, Row[]>()
    for (const r of rows) {
      const key = String(r.securities_id ?? r.securities_name)
      if (!bySec.has(key)) bySec.set(key, [])
      bySec.get(key)!.push(r)
    }
    const sum = (rs: Row[], k: string | null) => k ? rs.reduce((s, r) => s + Number(r[k] ?? 0), 0) : 0
    return Array.from(bySec.entries()).map(([key, all]) => {
      const rs = all.filter(r => showClosedPositions || !isClosedPosition(r))
      const first = all[0]
      const value = sum(rs, 'current_value_eur'), unreal = sum(rs, 'unrealized_pnl_eur')
      const yocCost = rs.reduce((s, r) => r.dividend_yoc_pct != null ? s + (Number(r.current_value_eur ?? 0) - Number(r.unrealized_pnl_eur ?? 0)) : s, 0)
      const yoc = yocCost > 0 ? rs.reduce((s, r) => r.dividend_yoc_pct != null ? s + Number(r.dividend_yoc_pct) * (Number(r.current_value_eur ?? 0) - Number(r.unrealized_pnl_eur ?? 0)) : s, 0) / yocCost : null
      const agg: Row = {
        securities_id: first.securities_id, securities_name: first.securities_name, currency: first.currency, price_today: first.price_today,
        qty_today: rs.some(r => r.qty_today != null) ? sum(rs, 'qty_today') : null,
        current_value_eur: value, [pk]: sum(rs, pk), unrealized_pnl_eur: unreal, realized_pnl_eur: sum(rs, 'realized_pnl_eur'),
        dividend_yoc_pct: yoc, accounts_count: rs.length, sold_cost_eur: rs.reduce((s, r) => s + soldCostOf(r), 0),
        ...(mktKey ? { [mktKey]: sum(rs, mktKey) } : {}), ...(fxKey ? { [fxKey]: sum(rs, fxKey) } : {}),
      }
      return { ...withPcts(agg), key, children: rs.map(withPcts).sort((a, b) => Number(b.current_value_eur ?? 0) - Number(a.current_value_eur ?? 0)) }
    }).filter(a => a.children.length > 0)
  })()

  const { sorted: sortedAccounts, sortKey: acSK, sortDir: acSD, toggleSort: acSort, setSort: acSet } = useSortTablePersisted(accounts, 'pnl-accounts-sort', 'value', 'desc')
  const { sorted: sortedSecs, sortKey: scSK, sortDir: scSD, toggleSort: scSort, setSort: scSet } = useSortTablePersisted(securityRows, 'pnl-securities-sort', 'current_value_eur', 'desc')
  const { sorted: sortedDrill,    sortKey: drSK, sortDir: drSD, toggleSort: drSort, setSort: drSet } = useSortTablePersisted(drillRows ?? [], 'pnl-drill-sort', 'current_value_eur', 'desc')

  if (isLoading || ltLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  // Sort list for the phone, where the tables show as cards without their sortable headers.
  const P = winLabel
  const posSortOpts = [
    { key: 'current_value_eur', label: 'Value (€)' }, { key: pk, label: `P&L (${P})` },
    ...(showPct ? [{ key: 'pnl_pct', label: 'P&L %' }] : []),
    { key: 'unrealized_pnl_eur', label: 'Unrealized' }, { key: 'unrealized_pnl_pct', label: 'Unreal. %' },
    { key: 'realized_pnl_eur', label: 'Realized' }, { key: 'realized_pnl_pct', label: 'Real. %' },
    { key: 'dividend_yoc_pct', label: 'YOC %' }, { key: 'securities_name', label: 'Security', text: true },
  ]
  const acctSortOpts = [
    { key: 'value', label: 'Value (€)' }, { key: 'pnl', label: `P&L (${P})` },
    ...(showPct ? [{ key: 'pnl_pct', label: 'P&L %' }] : []),
    { key: 'unrealized', label: 'Unrealized' }, { key: 'unrealized_pct', label: 'Unrealized %' },
    { key: 'realized', label: 'Realized' }, { key: 'realized_pct', label: 'Realized %' },
    { key: 'name', label: 'Account', text: true },
  ]
  const mobileSort = drillRows
    ? <MobileSort options={posSortOpts} currentKey={drSK} currentDir={drSD} onSet={drSet} />
    : pnlView === 'security'
      ? <MobileSort options={posSortOpts} currentKey={scSK} currentDir={scSD} onSet={scSet} />
      : <MobileSort options={acctSortOpts} currentKey={acSK} currentDir={acSD} onSet={acSet} />

  const checkboxBar = (
    <div className="flex flex-wrap gap-4 items-center py-2 px-1 border-b border-slate-100">
      <ChkBox label="Show P&L %" checked={showPct} onChange={setShowPct} />
      <ChkBox label="Show Market / FX Split" checked={showFxSplit} onChange={setShowFxSplit} />
      {!drillRows && pnlView === 'account' && <ChkBox label="Show Closed Accounts" checked={showClosedAccounts} onChange={setShowClosedAccounts} />}
      {(drillRows || pnlView === 'security') && <ChkBox label="Show Closed Positions" checked={showClosedPositions} onChange={setShowClosedPositions} />}
    </div>
  )

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(9.25rem,1fr))] gap-3">
        <KpiCard label="Portfolio Value" value={fmtEur(totalValue)} color="text-blue-700" tooltip="Current market value of all investment holdings across all accounts, converted to EUR." />
        <KpiCard label={`P&L (${winLabel})`} value={fmtEur(totalPnl)} color={totalPnl >= 0 ? 'text-green-700' : 'text-red-600'} tooltip={`Total profit or loss for the ${winLabel} window — includes both unrealized mark-to-market changes and any realized gains.`}
          subtitleNode={(showPct && totalPnlPct != null) || (totalMkt != null && totalFx != null) ? (
            <span className="flex flex-col gap-0.5 tabular-nums">
              {showPct && totalPnlPct != null && (
                <span className={totalPnlPct >= 0 ? 'text-green-700' : 'text-red-600'}>({totalPnlPct >= 0 ? '+' : ''}{totalPnlPct.toFixed(2)}%)</span>
              )}
              {totalMkt != null && totalFx != null && (
                <span className="flex gap-2 flex-wrap">
                  <span>Mkt: <span className={totalMkt >= 0 ? 'text-green-700' : 'text-red-600'}>{fmtEur(totalMkt)}</span></span>
                  <span>FX: <span className={totalFx >= 0 ? 'text-green-700' : 'text-red-600'}>{fmtEur(totalFx)}</span></span>
                </span>
              )}
            </span>
          ) : undefined} />
        <KpiCard label="Unrealized P&L" value={fmtEur(totalUnreal)} color={totalUnreal >= 0 ? 'text-green-700' : 'text-red-600'} tooltip="Open position gain/loss: current market value minus the cost basis of all currently held securities."
          subtitleNode={totalUnrealPct != null ? (
            <span className={`tabular-nums ${totalUnrealPct >= 0 ? 'text-green-700' : 'text-red-600'}`}>({totalUnrealPct >= 0 ? '+' : ''}{totalUnrealPct.toFixed(2)}%)</span>
          ) : undefined} />
        <KpiCard label="Realized P&L" value={fmtEur(totalReal)} color={totalReal >= 0 ? 'text-green-700' : 'text-red-600'} tooltip="Locked-in profit or loss from what has been sold or paid out (sales, dividends, interest), all time. The %: Realized gain or loss per euro of cost sold. With repeated trades in the same position, each purchase counts, so it reads as the average return per trade, not the share of your money gained or lost (see TWR/MWR for that)."
          subtitleNode={totalRealPct != null ? (
            <span className={`tabular-nums ${totalRealPct >= 0 ? 'text-green-700' : 'text-red-600'}`}>({totalRealPct >= 0 ? '+' : ''}{totalRealPct.toFixed(2)}%)</span>
          ) : undefined} />
        <KpiCard label="VaR 95% (daily)" value={portfolioVar?.var_95_pct != null ? `${portfolioVar.var_95_pct.toFixed(2)}%  ·  ${fmtEur(portfolioVar.var_95_eur)}` : '—'} color="text-amber-600" tooltip="Value at Risk (same calculation as Securities Analysis → Risk Metrics, 95% confidence, 3-year daily history): on a typical day, there is only a 5% chance of losing more than this amount across the whole portfolio." />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex flex-wrap gap-1">
          {PNL_WINDOWS.map(w => (
            <button key={w.k} onClick={() => setWin(w.k)}
              className={`px-2.5 py-1 rounded text-xs font-medium ${win === w.k ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{w.label}</button>
          ))}
        </div>
        {win === 'range' && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-500">From</span>
            <select className="rounded border border-slate-300 px-1.5 py-1 text-xs" value={rangeFrom} onChange={e => { setRangeFrom(e.target.value); if (e.target.value === 'custom' && !rangeFromDate) setRangeFromDate(fromIso) }}>
              {RANGE_FROM_PRESETS.map(p => <option key={p} value={p}>{p === 'custom' ? 'Custom' : p}</option>)}
            </select>
            {rangeFrom === 'custom' && <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={rangeFromDate} max={toIso} onChange={e => setRangeFromDate(e.target.value)} />}
            <span className="text-slate-500 ml-1">To</span>
            <select className="rounded border border-slate-300 px-1.5 py-1 text-xs" value={rangeTo} onChange={e => { setRangeTo(e.target.value); if (e.target.value === 'custom' && !rangeToDate) setRangeToDate(toIso) }}>
              {RANGE_TO_PRESETS.map(p => <option key={p} value={p}>{p === 'custom' ? 'Custom' : p === 'T' ? 'T (today)' : p}</option>)}
            </select>
            {rangeTo === 'custom' && <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={rangeToDate} min={fromIso} onChange={e => setRangeToDate(e.target.value)} />}
            {rangeOk
              ? <Tooltip text="P&L from the close of the From date to the close of the To date (the last trading day on or before each): change in market value plus sales, dividends and other cash flows in between. T-1…T-3 are weekdays back from today. Value and Unrealized stay as of today."><span className="text-slate-400">{fromIso.split('-').reverse().join('/')} → {toIso.split('-').reverse().join('/')}</span></Tooltip>
              : <span className="text-red-600">The From date must be before the To date</span>}
          </div>
        )}
        {!drillRows && (
          <div className="flex items-center gap-1 sm:ml-auto">
            <span className="text-xs text-slate-500 mr-1">View</span>
            {([['account', 'By Account'], ['security', 'By Security']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setPnlView(k)}
                className={`px-2.5 py-1 rounded text-xs font-medium ${pnlView === k ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{label}</button>
            ))}
          </div>
        )}
      </div>
      {checkboxBar}
      {mobileSort}
      {drillRows ? (() => {
        const drillValue    = drillRows.reduce((s, r) => s + Number(r.current_value_eur ?? 0), 0)
        const drillPnl      = drillRows.reduce((s, r) => s + Number(r[pk] ?? 0), 0)
        const drillPnlPct   = pctOf(drillPnl, drillValue)
        const drillUnreal   = drillRows.reduce((s, r) => s + Number(r.unrealized_pnl_eur ?? 0), 0)
        const drillCost     = drillValue - drillUnreal
        const drillUnrealPct = pctOf(drillUnreal, drillCost)
        const drillReal     = drillRows.reduce((s, r) => s + Number(r.realized_pnl_eur ?? 0), 0)
        const drillRealPct  = pctOf(drillReal, drillRows.reduce((s, r) => s + soldCostOf(r), 0))
        const drillMkt      = mktKey ? drillRows.reduce((s, r) => s + Number(r[mktKey] ?? 0), 0) : null
        const drillFx       = fxKey  ? drillRows.reduce((s, r) => s + Number(r[fxKey]  ?? 0), 0) : null
        return (
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <button onClick={() => setSelectedAccount(null)} className="text-blue-600 hover:underline text-sm">← {pnlView === 'security' ? 'All Securities' : 'All Accounts'}</button>
            <span className="text-slate-400 text-sm">/</span>
            <span className="text-sm font-semibold text-slate-700">{selectedAccount}</span>
            {selectedAccountId != null && (
              <button onClick={() => setShowBenchmark(v => !v)}
                className={`ml-auto px-2.5 py-1 rounded text-xs font-medium ${showBenchmark ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                📊 Benchmark
              </button>
            )}
          </div>
          {showBenchmark && selectedAccountId != null && (
            <div className="p-3 bg-white border border-slate-200 rounded-lg">
              <BenchmarkTab accountIds={[selectedAccountId]} keyPrefix={`pnl_bench_${selectedAccountId}`} defaultYtd />
            </div>
          )}
          <div className="flex flex-wrap gap-x-6 gap-y-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs">
            <span className="text-slate-500 font-medium">Totals:</span>
            <span className="tabular-nums">Value: <strong>{fmtEur(zeroIfDust(drillValue))}</strong></span>
            <span className={`tabular-nums ${drillPnl >= 0 ? 'text-green-700' : 'text-red-600'}`}>P&amp;L ({winLabel}): <strong>{fmtEur(drillPnl)}</strong>{drillPnlPct != null && <span className="ml-1 opacity-75">({drillPnlPct >= 0 ? '+' : ''}{drillPnlPct.toFixed(2)}%)</span>}</span>
            {drillMkt != null && <span className={`tabular-nums ${drillMkt >= 0 ? 'text-green-700' : 'text-red-600'}`}>Mkt: <strong>{fmtEur(drillMkt)}</strong></span>}
            {drillFx  != null && <span className={`tabular-nums ${drillFx  >= 0 ? 'text-green-700' : 'text-red-600'}`}>FX: <strong>{fmtEur(drillFx)}</strong></span>}
            <span className={`tabular-nums ${drillUnreal >= 0 ? 'text-green-700' : 'text-red-600'}`}>Unrealized: <strong>{fmtEur(drillUnreal)}</strong>{drillUnrealPct != null && <span className="ml-1 opacity-75">({drillUnrealPct >= 0 ? '+' : ''}{drillUnrealPct.toFixed(2)}%)</span>}</span>
            <span className={`tabular-nums ${drillReal >= 0 ? 'text-green-700' : 'text-red-600'}`}>Realized: <strong>{fmtEur(drillReal)}</strong>{drillRealPct != null && <span className="ml-1 opacity-75">({drillRealPct >= 0 ? '+' : ''}{drillRealPct.toFixed(2)}%)</span>}</span>
            <span className="tabular-nums text-amber-600" title="Value at Risk (95% confidence, 3-year daily history): on a typical day, there is only a 5% chance of this account losing more than this amount.">
              VaR 95%: <strong>{accountVar?.var_95_pct != null ? `${accountVar.var_95_pct.toFixed(2)}% · ${fmtEur(accountVar.var_95_eur)}` : '—'}</strong>
            </span>
          </div>
          <WithCopy scrollKey="pnl-report-main">
            <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-280px)]">
              <table data-cards className="w-full text-sm">
                <thead className="sticky top-0 z-20"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                  <ColHeader label="Security" sortKey="securities_name" currentKey={drSK} currentDir={drSD} onSort={drSort} tooltip="Security name as recorded in your portfolio." className="bg-slate-50 md:sticky md:left-0 md:z-20" />
                  <ColHeader label="Qty" sortKey="qty_today" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Current quantity held." />
                  <ColHeader label="Price" sortKey="price_today" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Last available market price in the security's native currency." />
                  <ColHeader label="Value (€)" sortKey="current_value_eur" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Current market value of the position in EUR." />
                  <ColHeader label={`P&L (${winLabel})`} sortKey={pk} currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip={`P&L for the ${winLabel} window — change in market value plus realised gains.`} />
                  {showPct && <ColHeader label="P&L %" sortKey="pnl_pct" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip={`P&L for the ${winLabel} window as a percentage of current value.`} />}
                  {showFxSplit && mktKey && <><ColHeader label="Market" sortKey={mktKey} currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Part of the P&L attributable to the security's price movement in its local currency." /><ColHeader label="FX" sortKey={fxKey ?? ''} currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Part of the P&L attributable to currency (FX) rate movements when converting to EUR." /></>}
                  <ColHeader label="Unrealized" sortKey="unrealized_pnl_eur" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Unrealized gain/loss: current value minus cost basis for still-open positions." />
                  <ColHeader label="Unreal. %" sortKey="unrealized_pnl_pct" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Unrealized gain/loss as a percentage of cost basis." />
                  <ColHeader label="Realized" sortKey="realized_pnl_eur" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Realized gain/loss from already-closed (sold) positions in this security." />
                  <ColHeader label="Real. %" sortKey="realized_pnl_pct" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Realized gain or loss per euro of cost sold. With repeated trades in the same position, each purchase counts, so it reads as the average return per trade, not the share of your money gained or lost (see TWR/MWR for that). — when nothing was sold." />
                  <ColHeader label="YOC %" sortKey="dividend_yoc_pct" currentKey={drSK} currentDir={drSD} onSort={drSort} align="right" tooltip="Dividend Yield on Cost: annual dividends received divided by your cost basis, as a percentage." />
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {sortedDrill.map((r, i) => (
                    <tr key={i} className={`bg-white hover:bg-slate-50 ${isClosedPosition(r) ? 'opacity-60' : ''}`}>
                      {/* The Security column is pinned on the left while the numbers scroll. One line per security on a wide screen (a very long name is cut with an ellipsis, full name on hover); the phone's card layout keeps the whole name. */}
                      <td className="px-3 py-2 font-medium bg-inherit md:whitespace-nowrap md:sticky md:left-0 md:z-10 md:shadow-[1px_0_0_0_#e2e8f0] md:w-full md:max-w-0 md:min-w-[9rem]"><div className="md:truncate" title={String(r.securities_name)}><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink>{isClosedPosition(r) && <span className="ml-1.5 text-xs text-slate-400 font-normal">(closed)</span>}</div></td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-600">{r.qty_today != null ? fmtNum(zeroIfDust(Number(r.qty_today), 1e-9), 4) : '—'}</td>
                      <EditablePriceCell
                        securitiesId={r.securities_id}
                        price={r.price_today != null ? Number(r.price_today) : null}
                        currency={String(r.currency ?? 'EUR')}
                        onSaved={() => qc.invalidateQueries({ queryKey: ['pnl'] })}
                      />
                      <td className="px-3 py-2 text-right tabular-nums">{fmtEur(zeroIfDust(Number(r.current_value_eur ?? 0)))}</td>
                      <PnlCell val={Number(r[pk] ?? 0)} />
                      {showPct && (() => {
                        const pct = r.pnl_pct != null ? Number(r.pnl_pct) : null
                        return (
                          <td className={`px-3 py-2 text-right tabular-nums ${pct == null ? 'text-slate-400' : pct >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                            {pct != null ? fmtPct(pct, 2) : '—'}
                          </td>
                        )
                      })()}
                      {showFxSplit && mktKey && <><PnlCell val={Number(r[mktKey] ?? 0)} /><PnlCell val={fxKey ? Number(r[fxKey] ?? 0) : 0} /></>}
                      {(() => {
                        const unreal = Number(r.unrealized_pnl_eur ?? 0)
                        const pct = r.unrealized_pnl_pct != null ? Number(r.unrealized_pnl_pct) : null
                        return (
                          <>
                            <td className={`px-3 py-2 text-right tabular-nums ${unreal >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                              {fmtEur(unreal)}
                            </td>
                            <td className={`px-3 py-2 text-right tabular-nums ${pct == null ? 'text-slate-400' : pct >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                              {pct != null ? `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%` : '—'}
                            </td>
                          </>
                        )
                      })()}
                      <PnlCell val={Number(r.realized_pnl_eur ?? 0)} />
                      <RealPctCell pct={r.realized_pnl_pct != null ? Number(r.realized_pnl_pct) : null} />
                      <td className="px-3 py-2 text-right tabular-nums text-slate-500">{r.dividend_yoc_pct != null ? `${Number(r.dividend_yoc_pct).toFixed(2)}%` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </WithCopy>
        </div>
        )
      })() : pnlView === 'security' ? (
        <WithCopy scrollKey="pnl-report-securities">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-280px)]">
            <table data-cards className="w-full text-sm">
              <thead className="sticky top-0 z-20"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                <ColHeader label="Security" sortKey="securities_name" currentKey={scSK} currentDir={scSD} onSort={scSort} tooltip="Each security once, totalled over every account that holds it. One held in several accounts lists them below it (click the arrow to fold them); click an account to open its positions." className="bg-slate-50 md:sticky md:left-0 md:z-20" />
                <ColHeader label="Qty" sortKey="qty_today" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Quantity held, all accounts together." />
                <ColHeader label="Price" sortKey="price_today" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Last available market price in the security's native currency." />
                <ColHeader label="Value (€)" sortKey="current_value_eur" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Current market value in EUR, all accounts together." />
                <ColHeader label={`P&L (${winLabel})`} sortKey={pk} currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip={`P&L for the ${winLabel} window — change in market value plus realised gains, all accounts together.`} />
                {showPct && <ColHeader label="P&L %" sortKey="pnl_pct" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip={`P&L for the ${winLabel} window as a percentage of current value.`} />}
                {showFxSplit && mktKey && <><ColHeader label="Market" sortKey={mktKey} currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Part of the P&L from the security's price movement in its local currency." /><ColHeader label="FX" sortKey={fxKey ?? ''} currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Part of the P&L from currency (FX) rate movements when converting to EUR." /></>}
                <ColHeader label="Unrealized" sortKey="unrealized_pnl_eur" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Current value minus cost basis of the open position, all accounts together." />
                <ColHeader label="Unreal. %" sortKey="unrealized_pnl_pct" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Unrealized gain/loss as a percentage of the combined cost basis." />
                <ColHeader label="Realized" sortKey="realized_pnl_eur" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Realized gain/loss from sales of this security, all accounts together." />
                <ColHeader label="Real. %" sortKey="realized_pnl_pct" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Realized gain or loss per euro of cost sold. With repeated trades in the same position, each purchase counts, so it reads as the average return per trade, not the share of your money gained or lost (see TWR/MWR for that). — when nothing was sold." />
                <ColHeader label="YOC %" sortKey="dividend_yoc_pct" currentKey={scSK} currentDir={scSD} onSort={scSort} align="right" tooltip="Dividend Yield on Cost; for several accounts, weighted by each one's cost basis." />
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {sortedSecs.map(sec => {
                  const multi = sec.children.length > 1
                  const open = multi && (exporting || !collapsedSecs.has(sec.key))
                  const toggle = () => setCollapsedSecs(prev => { const n = new Set(prev); if (n.has(sec.key)) n.delete(sec.key); else n.add(sec.key); return n })
                  const cells = (r: Row, sub: boolean) => {
                    const pnlPct = r.pnl_pct != null ? Number(r.pnl_pct) : null
                    const unreal = Number(r.unrealized_pnl_eur ?? 0)
                    const uPct = r.unrealized_pnl_pct != null ? Number(r.unrealized_pnl_pct) : null
                    return (<>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-600">{r.qty_today != null ? fmtNum(zeroIfDust(Number(r.qty_today), 1e-9), 4) : '—'}</td>
                      {sub
                        ? <td className="px-3 py-2" data-empty />
                        : <EditablePriceCell securitiesId={r.securities_id} price={r.price_today != null ? Number(r.price_today) : null}
                            currency={String(r.currency ?? 'EUR')} onSaved={() => qc.invalidateQueries({ queryKey: ['pnl'] })} />}
                      <td className="px-3 py-2 text-right tabular-nums">{fmtEur(zeroIfDust(Number(r.current_value_eur ?? 0)))}</td>
                      <PnlCell val={Number(r[pk] ?? 0)} />
                      {showPct && <td className={`px-3 py-2 text-right tabular-nums ${pnlPct == null ? 'text-slate-400' : pnlPct >= 0 ? 'text-green-700' : 'text-red-600'}`}>{pnlPct != null ? fmtPct(pnlPct, 2) : '—'}</td>}
                      {showFxSplit && mktKey && <><PnlCell val={Number(r[mktKey] ?? 0)} /><PnlCell val={fxKey ? Number(r[fxKey] ?? 0) : 0} /></>}
                      <td className={`px-3 py-2 text-right tabular-nums ${unreal >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(unreal)}</td>
                      <td className={`px-3 py-2 text-right tabular-nums ${uPct == null ? 'text-slate-400' : uPct >= 0 ? 'text-green-700' : 'text-red-600'}`}>{uPct != null ? `${uPct >= 0 ? '+' : ''}${uPct.toFixed(2)}%` : '—'}</td>
                      <PnlCell val={Number(r.realized_pnl_eur ?? 0)} />
                      <RealPctCell pct={r.realized_pnl_pct != null ? Number(r.realized_pnl_pct) : null} />
                      <td className="px-3 py-2 text-right tabular-nums text-slate-500">{r.dividend_yoc_pct != null ? `${Number(r.dividend_yoc_pct).toFixed(2)}%` : '—'}</td>
                    </>)
                  }
                  const single = !multi ? sec.children[0] : null
                  return (
                    <Fragment key={sec.key}>
                      <tr data-level={1} className={`bg-white hover:bg-slate-50 ${sec.children.every(isClosedPosition) ? 'opacity-60' : ''} ${multi ? 'font-semibold' : ''}`}>
                        <td className="px-3 py-2 bg-inherit md:whitespace-nowrap md:sticky md:left-0 md:z-10 md:shadow-[1px_0_0_0_#e2e8f0] md:w-full md:max-w-0 md:min-w-[12rem]">
                          <div className="flex items-center gap-1 md:truncate" title={String(sec.securities_name)}>
                            {multi
                              ? <button onClick={toggle} className="text-slate-400 hover:text-slate-600 shrink-0" title={open ? 'Fold the accounts' : 'Show the accounts'}>{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>
                              : <span className="w-[14px] shrink-0" />}
                            <span className="md:truncate"><SecLink id={sec.securities_id}>{String(sec.securities_name)}</SecLink></span>
                            {multi
                              ? <span className="ml-1.5 text-xs text-slate-400 font-normal shrink-0">{sec.children.length} accounts</span>
                              : single && <button onClick={() => setSelectedAccount(String(single.accounts_name))}
                                  className="ml-1.5 text-xs text-slate-400 font-normal hover:text-blue-600 hover:underline md:truncate">{String(single.accounts_name)}</button>}
                          </div>
                        </td>
                        {cells(sec, false)}
                      </tr>
                      {open && sec.children.map(c => (
                        <tr key={`${sec.key}-${String(c.accounts_id)}`} data-level={2} className={`bg-slate-50/60 hover:bg-slate-100 text-xs ${isClosedPosition(c) ? 'opacity-60' : ''}`}>
                          <td className="px-3 py-1.5 pl-9 bg-inherit md:whitespace-nowrap md:sticky md:left-0 md:z-10 md:shadow-[1px_0_0_0_#e2e8f0] md:w-full md:max-w-0">
                            <button onClick={() => setSelectedAccount(String(c.accounts_name))}
                              className="text-blue-700 hover:underline md:truncate text-left" title={`Open ${String(c.accounts_name)}`}>↳ {String(c.accounts_name)}</button>
                            {isClosedPosition(c) && <span className="ml-1.5 text-slate-400">(closed)</span>}
                          </td>
                          {cells(c, true)}
                        </tr>
                      ))}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        </WithCopy>
      ) : (
        <div className="space-y-3">
          <WithCopy>
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-280px)]">
            <table data-cards className="w-full text-sm">
              <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                <ColHeader label="Account" sortKey="name" currentKey={acSK} currentDir={acSD} onSort={acSort} tooltip="Brokerage or investment account. Click a row to drill into individual security positions." />
                <ColHeader label="Value (€)" sortKey="value" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="Current total market value of all holdings in this account, in EUR." />
                <ColHeader label={`P&L (${winLabel})`} sortKey="pnl" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip={`Total P&L for the ${winLabel} window across all holdings in this account.`} />
                {showPct && <ColHeader label="P&L %" sortKey="pnl_pct" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="P&L as a percentage of the account's current market value." />}
                {showFxSplit && mktKey && <><ColHeader label="Market" sortKey="market" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="P&L from price moves in local currency, excluding FX effects." /><ColHeader label="FX" sortKey="fx" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="P&L from EUR/foreign-currency exchange rate movements." /></>}
                <ColHeader label="Unrealized" sortKey="unrealized" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="Unrealized gain/loss: current value minus cost basis for open positions." />
                <ColHeader label="Unrealized %" sortKey="unrealized_pct" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="Unrealized gain/loss as a percentage of cost basis." />
                <ColHeader label="Realized" sortKey="realized" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="Realized gain/loss from closed positions in this account." />
                <ColHeader label="Realized %" sortKey="realized_pct" currentKey={acSK} currentDir={acSD} onSort={acSort} align="right" tooltip="Realized gain or loss per euro of cost sold. With repeated trades in the same position, each purchase counts, so it reads as the average return per trade, not the share of your money gained or lost (see TWR/MWR for that). — when nothing was sold." />
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {sortedAccounts.map(a => (
                  <tr key={a.name} className={`hover:bg-blue-50 cursor-pointer ${a.closed ? 'opacity-60' : ''}`} onClick={() => setSelectedAccount(a.name)}>
                    <td className="px-3 py-2 font-medium text-blue-700 hover:underline">{a.name}{a.closed && <span className="ml-1.5 text-xs text-slate-400 font-normal">(closed)</span>}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtEur(a.value)}</td>
                    <PnlCell val={a.pnl} />
                    {showPct && <td className={`px-3 py-2 text-right tabular-nums text-xs ${a.pnl_pct == null ? 'text-slate-400' : a.pnl_pct >= 0 ? 'text-green-700' : 'text-red-600'}`}>{a.pnl_pct != null ? fmtPct(a.pnl_pct, 2) : '—'}</td>}
                    {showFxSplit && mktKey && <><PnlCell val={a.market ?? 0} /><PnlCell val={a.fx ?? 0} /></>}
                    <td className={`px-3 py-2 text-right tabular-nums ${a.unrealized >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                      {fmtEur(a.unrealized)}
                    </td>
                    <td className={`px-3 py-2 text-right tabular-nums ${a.unrealized_pct == null ? 'text-slate-400' : a.unrealized_pct >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                      {a.unrealized_pct != null ? `${a.unrealized_pct >= 0 ? '+' : ''}${a.unrealized_pct.toFixed(2)}%` : '—'}
                    </td>
                    <PnlCell val={a.realized} />
                    <RealPctCell pct={a.realized_pct} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </WithCopy>
        </div>
      )}
    </div>
  )
}

// A lookback of "YTD" is stored as -1 and means the days since 1 January of this year, so it follows the calendar; "All" is 36500 days.
const LB_YTD = -1, LB_ALL = 36500
const lookbackDaysOf = (l: number) => l === LB_YTD ? Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 1).getTime()) / 86400000) + 1 : l
const lookbackLabel = (d: number) => d === LB_YTD ? 'YTD' : d === 91 ? '3M' : d === 182 ? '6M' : d === 365 ? '1Y' : d === 730 ? '2Y' : d === 1095 ? '3Y' : d === 1825 ? '5Y' : d === 3650 ? '10Y' : 'All'

function TwrTab({ accountIds }: { accountIds?: number[] }) {
  const exporting = useExporting()
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const [lookback, setLookback] = usePersist('twr_lookback', 730)
  const lb = lookbackDaysOf(lookback)
  const [cfOpen, setCfOpen] = useState(false)
  const [cfScope, setCfScope] = useState<'window' | 'all'>('window')

  const { data, isLoading } = useQuery({
    queryKey: ['twr', lb, accountIds],
    queryFn: () => getTwr(lb, accountIds),
    refetchInterval: liveRefetchMs,
  })

  type TwrData = {
    twr_window_pct: number; twr_ann_pct: number; mwr_pct: number | null
    mwr_window_ann_pct: number | null; mwr_window_cum_pct: number | null
    mwr_window_start_value: number | null; mwr_window_from: string | null; mwr_window_days: number | null
    trading_days: number; date_from: string; date_to: string
    chart: { date: string; twr_cumulative_pct: number }[]
    cashflows: { date: string; action: string; account: string; security: string; amount_eur: number; cf_eur: number }[]
    terminal_value: number | null; terminal_date: string | null
    insufficient: boolean
  }
  const d = data as TwrData | undefined

  return (
    <div className="space-y-5">
      {/* Description */}
      <div className="text-xs text-slate-500 space-y-1">
        <p className="font-medium text-slate-600">Two complementary measures of portfolio performance:</p>
        <ul className="list-disc pl-4 space-y-1">
          <li><strong>TWR (Time-Weighted Return)</strong>: eliminates the effect of <em>when</em> you deposited or withdrew money. It measures the portfolio manager's performance — directly comparable to an index return.</li>
          <li><strong>MWR (Money-Weighted Return / XIRR)</strong>: reflects <em>your actual experience</em> — the return you personally earned given the size and timing of your deposits and withdrawals. If you invested heavily before a downturn, MWR will be lower than TWR.</li>
        </ul>
        <p>TWR is computed from daily price-based portfolio returns. MWR uses the real external cash flows — money put in (buys, pension contributions) and taken out or received (sales, dividends, withdrawals) — plus the portfolio's value at the end, over the selected window (starting from its value at the window's start) and over all time. Cash Flow Detail below lists exactly those inputs.</p>
      </div>

      {/* Lookback slider */}
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1">
          <Tooltip text="How many calendar days to measure. Sets the TWR window and the windowed MWR; the all-time MWR card always uses every recorded cash flow regardless of this setting.">TWR Lookback</Tooltip>
        </label>
        <div className="flex gap-2">
          {([LB_YTD, 91, 182, 365, 730, 1095, 1825, 3650] as const).map(d => (
            <button key={d} onClick={() => setLookback(d)}
              className={`px-2 py-1 text-xs rounded border ${lookback === d ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {lookbackLabel(d)}
            </button>
          ))}
        </div>
      </div>

      {isLoading && <div className="flex justify-center py-12"><Spinner /></div>}

      {d && (
        <>
          {/* KPI cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <KpiCard
              label={`TWR (${lb}-day window)`}
              value={`${d.twr_window_pct >= 0 ? '+' : ''}${d.twr_window_pct.toFixed(2)}%`}
              color={d.twr_window_pct >= 0 ? 'text-green-700' : 'text-red-600'}
              tooltip="Total Time-Weighted Return over the selected lookback window. Eliminates the distortion caused by deposit/withdrawal timing." />
            <KpiCard
              label="TWR (Annualised)"
              value={`${d.twr_ann_pct >= 0 ? '+' : ''}${d.twr_ann_pct.toFixed(2)}%`}
              color={d.twr_ann_pct >= 0 ? 'text-green-700' : 'text-red-600'}
              tooltip="TWR scaled to a one-year equivalent compound rate, comparable across periods of different lengths." />
            <KpiCard
              label="Trading Days Used (TWR)"
              value={String(d.trading_days)}
              tooltip="Number of trading days with price data used to compute TWR in the selected lookback window." />
            <KpiCard
              label={d.mwr_window_days != null ? `MWR (${d.mwr_window_days}-day window)` : 'MWR (window)'}
              value={d.mwr_window_cum_pct != null ? `${d.mwr_window_cum_pct >= 0 ? '+' : ''}${d.mwr_window_cum_pct.toFixed(2)}%` : '—'}
              color={d.mwr_window_cum_pct != null ? (d.mwr_window_cum_pct >= 0 ? 'text-green-700' : 'text-red-600') : ''}
              tooltip="Total money-weighted return over the selected window — your actual return given the size and timing of deposits, withdrawals and income inside it, restated as a total over the window's length (the TWR card above is the comparable time-weighted figure)." />
            <KpiCard
              label="MWR / XIRR (Annualised)"
              value={d.mwr_window_ann_pct != null ? `${d.mwr_window_ann_pct >= 0 ? '+' : ''}${d.mwr_window_ann_pct.toFixed(2)}%` : '—'}
              color={d.mwr_window_ann_pct != null ? (d.mwr_window_ann_pct >= 0 ? 'text-green-700' : 'text-red-600') : ''}
              tooltip="The same windowed money-weighted return expressed as a yearly rate (XIRR). Equal to the window figure for a 1-year window; for shorter windows it extrapolates, so treat 3M/6M with caution." />
            <KpiCard
              label="MWR / XIRR (All-time)"
              value={d.mwr_pct != null ? `${d.mwr_pct >= 0 ? '+' : ''}${d.mwr_pct.toFixed(2)}%` : '—'}
              color={d.mwr_pct != null ? (d.mwr_pct >= 0 ? 'text-green-700' : 'text-red-600') : ''}
              tooltip="Money-Weighted Return (XIRR) computed from all-time cash flows. Reflects your personal return given the actual size and timing of each deposit and withdrawal." />
          </div>

          {d.trading_days > 0 && d.date_from && (
            <p className="text-xs text-slate-500">
              TWR window: <strong>{fmtDateOrMonth(d.date_from)}</strong> → <strong>{fmtDateOrMonth(d.date_to)}</strong>.
              {d.mwr_window_from && d.mwr_window_start_value != null && (
                <> MWR window: opens with the portfolio's value on <strong>{fmtDateOrMonth(d.mwr_window_from)}</strong> (€{d.mwr_window_start_value.toLocaleString(undefined, { maximumFractionDigits: 0 })}, rebuilt from past trades and prices), then every deposit, withdrawal and income flow after it, to today's value.</>
              )}
            </p>
          )}

          {d.insufficient && (
            <Notice>Less than 10 days of price data available for the selected window. Extend the lookback or download more historical prices.</Notice>
          )}

          {/* Cumulative TWR chart */}
          {d.chart.length > 1 && (
            <div>
              <p className="text-sm font-semibold text-slate-700 mb-1">Cumulative Time-Weighted Return (%)</p>
              <Plot
                data={[{
                  x: d.chart.map(r => r.date),
                  y: d.chart.map(r => r.twr_cumulative_pct),
                  name: 'TWR (%)', type: 'scatter', mode: 'lines',
                  line: { color: '#6366f1', width: 1.5 },
                }]}
                layout={{
                  height: 360,
                  margin: { t: 10, r: 20, b: 50, l: 60 },
                  yaxis: { title: 'TWR (%)', zeroline: false },
                  xaxis: { title: 'Date' },
                  shapes: [{ type: 'line', x0: 0, x1: 1, xref: 'paper', y0: 0, y1: 0, line: { color: '#94a3b8', dash: 'dash', width: 1 } }],
                  ...plotLayout(isDark), hovermode: 'x unified',
                }}
                config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
            </div>
          )}

          {/* Cash Flow Detail collapsible — the exact inputs to the MWR (XIRR) of the chosen scope */}
          {d.cashflows.length > 0 && (() => {
            const inWindow = cfScope === 'window' && d.mwr_window_from != null && d.mwr_window_start_value != null
            const flows = inWindow ? d.cashflows.filter(r => r.date > d.mwr_window_from!) : d.cashflows
            type Row = { key: string; date: string; label: string; account: string; security: string; amount: number | null; cf: number; kind: 'flow' | 'value' }
            const rows: Row[] = [
              ...(inWindow ? [{ key: 'open', date: d.mwr_window_from!, label: 'Opening value', account: '—', security: 'Portfolio value at the start of the window', amount: d.mwr_window_start_value, cf: -d.mwr_window_start_value!, kind: 'value' as const }] : []),
              ...flows.map((r, i) => ({ key: `f${i}`, date: r.date, label: r.action, account: r.account, security: r.security, amount: Math.abs(r.amount_eur), cf: r.cf_eur, kind: 'flow' as const })),
              ...(d.terminal_value != null && d.terminal_date ? [{ key: 'close', date: d.terminal_date, label: 'Current value', account: '—', security: 'Portfolio value today', amount: d.terminal_value, cf: d.terminal_value, kind: 'value' as const }] : []),
            ]
            const putIn = flows.reduce((s2, r) => s2 + (r.cf_eur < 0 ? -r.cf_eur : 0), 0)
            const takenOut = flows.reduce((s2, r) => s2 + (r.cf_eur > 0 ? r.cf_eur : 0), 0)
            const feeds = inWindow ? d.mwr_window_ann_pct : d.mwr_pct
            return (
              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <button onClick={() => setCfOpen(!cfOpen)}
                  className="w-full flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 text-left">
                  <span className="text-xs">{cfOpen ? '▼' : '▶'}</span>
                  <span>📋 Cash Flow Detail (MWR inputs)</span>
                </button>
                {(exporting || cfOpen) && (
                  <div data-sheet="Cash Flow Detail (MWR inputs)" className="p-3 space-y-2">
                    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                      <div className="flex gap-1">
                        {([['window', d.mwr_window_days != null ? `Selected window (${d.mwr_window_days} d)` : 'Selected window'], ['all', 'All time']] as const).map(([k, lbl]) => (
                          <button key={k} onClick={() => setCfScope(k)}
                            className={`px-2 py-1 rounded border ${cfScope === k ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>{lbl}</button>
                        ))}
                      </div>
                      <span>{flows.length.toLocaleString()} flows · money put in <strong>{fmtEur(putIn)}</strong> · taken out or received <strong>{fmtEur(takenOut)}</strong></span>
                      {feeds != null && <span>→ {inWindow ? 'MWR / XIRR (annualised)' : 'MWR / XIRR (all-time)'} <strong>{feeds >= 0 ? '+' : ''}{feeds.toFixed(2)}%</strong></span>}
                      {cfScope === 'window' && !inWindow && <span className="text-amber-600">No windowed MWR for this selection — showing all-time flows.</span>}
                    </div>
                    <WithCopy>
                      <div className="overflow-x-auto overflow-y-auto max-h-96">
                        <table className="w-full text-sm">
                          <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                            <th className="px-3 py-2 text-left">Date</th>
                            <th className="px-3 py-2 text-left">Action</th>
                            <th className="px-3 py-2 text-left">Account</th>
                            <th className="px-3 py-2 text-left">Security</th>
                            <th className="px-3 py-2 text-right">Amount (€)</th>
                            <th className="px-3 py-2 text-right">CF Sign</th>
                          </tr></thead>
                          <tbody className="divide-y divide-slate-100">
                            {rows.map(r => {
                              const isOut = r.cf < 0
                              const actionColor = r.kind === 'value' ? 'bg-indigo-50 text-indigo-700'
                                : isOut ? 'bg-red-50 text-red-700'
                                : r.label === 'Sell' ? 'bg-green-50 text-green-700'
                                : ['Dividend', 'IntInc', 'RtrnCap'].includes(r.label) ? 'bg-blue-50 text-blue-700'
                                : 'bg-slate-100 text-slate-600'
                              return (
                                <tr key={r.key} className={`hover:bg-slate-50 ${r.kind === 'value' ? 'bg-slate-50/60 font-medium' : ''}`}>
                                  <td className="px-3 py-2 text-slate-500">{fmtDateOrMonth(r.date)}</td>
                                  <td className="px-3 py-2"><span className={`text-xs font-medium px-1.5 py-0.5 rounded ${actionColor}`}>{r.label}</span></td>
                                  <td className="px-3 py-2 text-slate-600 text-xs">{r.account}</td>
                                  <td className="px-3 py-2 text-slate-500 text-xs">{r.security || '—'}</td>
                                  <td className="px-3 py-2 text-right tabular-nums">{r.amount != null ? fmtEur(r.amount) : '—'}</td>
                                  <td className={`px-3 py-2 text-right tabular-nums font-medium ${isOut ? 'text-red-600' : 'text-green-700'}`}>
                                    {isOut ? '−' : '+'}{fmtEur(Math.abs(r.cf))}
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </WithCopy>
                  </div>
                )}
              </div>
            )
          })()}

          {/* Interpretation guide */}
          <div className="bg-blue-50 border border-blue-100 rounded-lg px-4 py-3 text-xs text-blue-800">
            <strong>Interpretation guide:</strong> If TWR &gt; MWR, you tended to invest more capital <em>before</em> underperforming periods. If MWR &gt; TWR, your larger investments coincided with stronger performance — good market timing added personal value beyond the portfolio's intrinsic return.
          </div>
        </>
      )}
    </div>
  )
}

function RiskMetricsTab({ accountIds }: { accountIds?: number[] }) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const [lookback, setLookback] = usePersist('risk_lookback', 730)
  const lb = lookbackDaysOf(lookback)
  const [benchSecId, setBenchSecId] = usePersist<number | null>('risk_bench_sec_id', null)

  const { data: bmCandidates = [] } = useQuery({
    queryKey: ['benchmark-candidates'], queryFn: () => getBenchmarkCandidates(), staleTime: 3_600_000,
  })
  const bms = bmCandidates as Row[]

  const { data, isLoading } = useQuery({
    queryKey: ['risk-metrics', lb, benchSecId, accountIds],
    queryFn: () => getRiskMetrics(lb, benchSecId, accountIds),
    refetchInterval: liveRefetchMs,
  })

  type RiskData = {
    ann_vol_pct: number; sharpe: number; sortino: number; max_drawdown_pct: number
    var_95_pct: number; cvar_95_pct: number; var_95_eur: number; cvar_95_eur: number
    beta: number | null; alpha: number | null
    trading_days: number; date_from: string; date_to: string
    portfolio_value: number; rolling_sharpe: { date: string; sharpe: number }[]
    insufficient: boolean
  }
  const d = data as RiskData | undefined

  return (
    <div className="space-y-5">
      {/* Description */}
      <div className="text-xs text-slate-500">
        <p>Quantifies the risk profile of your current portfolio using historical price data. Returns are <strong>value-weighted</strong> by current position size and use a <strong>3% risk-free rate</strong>. Hover any metric below for its definition.</p>
      </div>

      {/* Controls */}
      <div className="grid grid-cols-2 gap-6">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">
            <Tooltip text="How many calendar days of price history to use. Longer windows smooth out short-term noise but may include outdated market regimes.">Lookback</Tooltip>
          </label>
          <div className="flex flex-wrap gap-2">
            {([LB_YTD, 91, 182, 365, 730, 1095, 1825, 3650, LB_ALL] as const).map(d => (
              <button key={d} onClick={() => setLookback(d)}
                className={`px-2 py-1 text-xs rounded border ${lookback === d ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
                {lookbackLabel(d)}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1"><Tooltip text="Market index used to compute Beta (sensitivity) and Jensen's Alpha (excess return vs CAPM prediction). Leave blank to skip both.">Benchmark for Beta / Alpha</Tooltip></label>
          <select className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:border-blue-400"
            value={benchSecId ?? ''}
            onChange={e => setBenchSecId(e.target.value ? Number(e.target.value) : null)}>
            <option value="">— None —</option>
            {bms.map(b => <option key={b.id as number} value={b.id as number}>{b.name as string}</option>)}
          </select>
        </div>
      </div>

      {isLoading && <div className="flex justify-center py-12"><Spinner /></div>}

      {d && (
        <>
          {/* Data range info / warning */}
          {d.insufficient
            ? <Notice>
                Only <strong>{d.trading_days} trading days</strong> of data available ({fmtDateOrMonth(d.date_from)} → {fmtDateOrMonth(d.date_to)}), covering less than half the requested {lookback === LB_ALL ? 'history' : `${lb} calendar-day window`}. Download more historical prices to extend the analysis.
              </Notice>
            : d.trading_days > 0
              ? <p className="text-xs text-slate-500">Using <strong>{d.trading_days} trading days</strong> of return data ({fmtDateOrMonth(d.date_from)} → {fmtDateOrMonth(d.date_to)}){lookback === LB_ALL ? ' over all available history.' : ` within a ${lb}-calendar-day window.`}</p>
              : <p className="text-xs text-slate-400">Insufficient price history — need at least 30 days of data for current holdings.</p>
          }

          {d.trading_days > 0 && (
            <>
              {/* Metrics grid — 2 rows of 4 */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <KpiCard label="Ann. Volatility"    value={`${d.ann_vol_pct.toFixed(2)}%`} tooltip="Annualised standard deviation of daily returns, value-weighted by current position size. Higher = more volatile portfolio." />
                <KpiCard label="Sharpe Ratio"       value={d.sharpe.toFixed(2)}  color={d.sharpe >= 1 ? 'text-green-700' : d.sharpe < 0 ? 'text-red-600' : ''} tooltip="Excess return over the 3% risk-free rate, divided by total volatility. Above 1.0 is good; above 2.0 is excellent." />
                <KpiCard label="Sortino Ratio"      value={d.sortino.toFixed(2)} color={d.sortino >= 1 ? 'text-green-700' : d.sortino < 0 ? 'text-red-600' : ''} tooltip="Like Sharpe but only penalises downside volatility, ignoring upside swings. Better metric when return distribution is positively skewed." />
                <KpiCard label="Max Drawdown"       value={`${d.max_drawdown_pct.toFixed(2)}%`} color="text-red-600" tooltip="Largest peak-to-trough decline in portfolio value during the selected lookback period." />
                <KpiCard label="VaR 95% (daily)"    value={`${d.var_95_pct.toFixed(2)}%  ·  € ${fmtNum(d.var_95_eur, 0)}`}  color="text-amber-600" tooltip="Value at Risk: on a typical day, there is only a 5% chance of losing more than this amount. Shown as % and EUR at current portfolio value." />
                <KpiCard label="CVaR 95% (daily)"   value={`${d.cvar_95_pct.toFixed(2)}%  ·  € ${fmtNum(d.cvar_95_eur, 0)}`} color="text-amber-600" tooltip="Conditional VaR (Expected Shortfall): average loss on the worst 5% of days. A more conservative tail-risk measure than plain VaR." />
                <KpiCard label="Beta"               value={d.beta  != null ? d.beta.toFixed(2)   : '—'} subtitle={benchSecId ? bms.find(b => b.id === benchSecId)?.name as string : undefined} tooltip="Sensitivity of your portfolio's returns to the chosen benchmark. Beta > 1 means the portfolio amplifies benchmark moves; < 1 means it dampens them." />
                <KpiCard label="Alpha (annualised)" value={d.alpha != null ? `${d.alpha.toFixed(2)}%` : '—'} color={d.alpha != null ? (d.alpha > 0 ? 'text-green-700' : 'text-red-600') : ''} tooltip="Jensen's Alpha: annualised excess return above what CAPM predicts given your Beta. Positive = genuine outperformance after adjusting for market risk." />
              </div>

              {/* Rolling 30-day Sharpe chart */}
              {d.rolling_sharpe.length > 0 && (
                <div>
                  <p className="text-sm font-semibold text-slate-700 mb-1">Rolling 30-Day Sharpe Ratio</p>
                  <Plot
                    data={[{
                      x: d.rolling_sharpe.map(r => r.date),
                      y: d.rolling_sharpe.map(r => r.sharpe),
                      type: 'scatter', mode: 'lines',
                      line: { color: '#6366f1', width: 1.5 },
                      name: 'Sharpe',
                    }]}
                    layout={{
                      height: 300,
                      margin: { t: 10, r: 10, b: 40, l: 60 },
                      yaxis: { title: 'Sharpe Ratio', zeroline: false },
                      xaxis: { title: 'Date' },
                      shapes: [{ type: 'line', x0: 0, x1: 1, xref: 'paper', y0: 0, y1: 0, line: { color: '#E74C3C', dash: 'dash', width: 1.5 } }],
                      ...plotLayout(isDark), hovermode: 'x unified',
                    }}
                    config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
                  {d.portfolio_value > 0 && (
                    <p className="text-xs text-slate-400 mt-1">
                      Returns are value-weighted by current position size (total: € {fmtNum(d.portfolio_value, 0)}). VaR/CVaR EUR figures assume this portfolio size.
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}

const DIV_PERIODS = ['YTD', 'Previous Year', '1 Year', '2 Years', '3 Years', '5 Years', 'All Time', 'Custom']
const PIE_COLORS = ['#6366f1', '#ef4444', '#10b981', '#a855f7', '#f59e0b', '#3b82f6', '#ec4899', '#84cc16']

function DividendTrackerTab({ accountIds }: { accountIds?: number[] }) {
  const exporting = useExporting()
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const [divView, setDivView] = usePersist<'actual' | 'forecast' | 'recommendations'>('div_view', 'actual')

  // ── Actual state ─────────────────────────────────────────────────────────────
  const [period, setPeriod] = usePersist('div_period', 'YTD')
  const [customFrom, setCustomFrom] = usePersist('div_from', daysAgoLocal(365))
  const [customTo, setCustomTo] = usePersist('div_to', todayLocal())
  const [detailOpen, setDetailOpen] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ['dividends-tracker', period, period === 'Custom' ? customFrom : null, period === 'Custom' ? customTo : null, accountIds ?? null],
    queryFn: () => getDividendsTracker(period, period === 'Custom' ? customFrom : undefined, period === 'Custom' ? customTo : undefined, accountIds),
    refetchInterval: liveRefetchMs,
  })

  // ── Forecast state ────────────────────────────────────────────────────────────
  const [upcomingOpen, setUpcomingOpen] = useState(false)
  const [fcPeriod, setFcPeriod] = usePersist<'eoy' | '6m' | '12m'>('div_forecast_period', '12m')

  const { data: fcData, isLoading: fcLoading } = useQuery({
    queryKey: ['dividends-forecast', fcPeriod, accountIds ?? null],
    queryFn: () => getDividendsForecast(fcPeriod, accountIds),
    enabled: divView === 'forecast',
  })

  // ── Recommendations state ─────────────────────────────────────────────────────
  const [recHolding, setRecHolding] = usePersist<'all' | 'new' | 'held'>('rec_holding', 'all')
  const [recMinYield, setRecMinYield] = usePersist('rec_min_yield', 0)
  const [recType, setRecType] = usePersist('rec_type', 'All')

  const { data: recData, isLoading: recLoading } = useQuery({
    queryKey: ['dividend-recommendations'],
    queryFn: getDividendRecommendations,
    enabled: divView === 'recommendations',
  })

  type RecRow = {
    securities_id: number; securities_name: string; securities_type: string; sector: string | null
    effective_yield_pct: number; five_year_avg_yield: number | null; dividend_frequency: string | null
    yield_source: 'provider' | 'history' | 'income' | null; five_year_calculated: boolean
    analyst_rating: string | null; sharpe_ratio: number | null; div_payments_3yr: number
    trailing_12m_eur: number; market_value_eur: number | null; cost_basis_eur: number | null
    is_held: boolean; yield_score: number; sharpe_score: number | null; consistency_score: number
    growth_score: number | null; analyst_score: number | null; composite_score: number; tags: string[]
  }
  const recRows = (recData ?? []) as RecRow[]
  const recTypes = useMemo(() => ['All', ...Array.from(new Set(recRows.map(r => r.securities_type))).sort()], [recRows])
  const filteredRec = useMemo(() => recRows.filter(r => {
    if (recType !== 'All' && r.securities_type !== recType) return false
    if (recHolding === 'new' && r.is_held) return false
    if (recHolding === 'held' && !r.is_held) return false
    if (r.effective_yield_pct < recMinYield) return false
    return true
  }), [recRows, recType, recHolding, recMinYield])
  const { sorted: recSorted, sortKey: recSK, sortDir: recSD, toggleSort: recSort } = useSortTablePersisted(filteredRec, 'div-tracker-recommendations-sort', 'composite_score', 'desc')

  type TrackerResult = {
    period_label: string
    monthly: { month: string; income_eur: number }[]
    by_security: Row[]
    by_type: { securities_type: string; period_income_eur: number }[]
    detail: Row[]
    summary: Row
  }
  type ForecastResult = {
    period: 'eoy' | '6m' | '12m'
    summary: { total_period_eur: number; total_period_units_eur?: number; total_annual_eur: number; total_monthly_eur: number; securities_count: number; portfolio_yoc_pct: number }
    monthly_forecast: { month: string; income_eur: number }[]
    by_security: Row[]
    upcoming: Row[]
  }

  const result   = data   as TrackerResult  | undefined
  const fcResult = fcData as ForecastResult | undefined

  // Per-month "which securities paid" breakdown for the monthly chart's hover —
  // built client-side from the same per-transaction `detail` rows that back the
  // Full Transaction Detail table below, so it always matches. Capped at the top
  // 8 payers per month (by income) so a month with dozens of small payers doesn't
  // produce an unreadably tall tooltip.
  const monthlyBreakdown = useMemo(() => {
    const byMonth = new Map<string, Map<string, number>>()
    for (const r of result?.detail ?? []) {
      const month = String(r.month)
      const name = String(r.securities_name)
      const income = Number(r.income_eur ?? 0)
      if (!byMonth.has(month)) byMonth.set(month, new Map())
      const bySec = byMonth.get(month)!
      bySec.set(name, (bySec.get(name) ?? 0) + income)
    }
    const out: Record<string, string> = {}
    for (const [month, bySec] of byMonth) {
      const sorted = Array.from(bySec.entries()).sort((a, b) => b[1] - a[1])
      const top = sorted.slice(0, 8).map(([name, inc]) => `${name}: ${fmtEur(inc)}`).join('<br>')
      out[month] = sorted.length > 8 ? `${top}<br>+${sorted.length - 8} more` : top
    }
    return out
  }, [result])

  const { sorted: divSorted,  sortKey: divSK,  sortDir: divSD,  toggleSort: divSort  } = useSortTablePersisted(result?.by_security   ?? [], 'div-tracker-actual-sort', 'period_income_eur',    'desc')
  const { sorted: fcSorted,   sortKey: fcSK,   sortDir: fcSD,   toggleSort: fcSort   } = useSortTablePersisted(fcResult?.by_security ?? [], 'div-tracker-forecast-sort', 'period_forecast_eur',  'desc')

  // Income-by-Security rows are aggregated per security across the whole period —
  // expanding one shows the underlying per-transaction rows from `detail` (same
  // source as the monthly chart's hover and the Full Transaction Detail table),
  // grouped by securities_id so two differently-named-but-same-id edge cases
  // (shouldn't happen, but detail also has securities_name as a fallback key)
  // can't cross-contaminate.
  const [expandedSec, setExpandedSec] = useState<Set<number>>(new Set())
  const toggleSecExpand = (id: number) => setExpandedSec(prev => {
    const s = new Set(prev)
    if (s.has(id)) s.delete(id); else s.add(id)
    return s
  })
  const detailBySecId = useMemo(() => {
    const map = new Map<number, Row[]>()
    for (const r of result?.detail ?? []) {
      const id = Number(r.securities_id)
      if (!map.has(id)) map.set(id, [])
      map.get(id)!.push(r)
    }
    for (const rows of map.values()) rows.sort((a, b) => String(b.date).localeCompare(String(a.date)))
    return map
  }, [result])

  // ── View toggle ───────────────────────────────────────────────────────────────
  const VIEW_LABELS: Record<string, string> = { actual: '📋 Actual', forecast: '🔮 Forecast', recommendations: '💡 Recommendations' }
  const ViewToggle = (
    <div className="flex gap-1 mb-4">
      {(['actual', 'forecast', 'recommendations'] as const).map(v => (
        <button key={v} onClick={() => setDivView(v)}
          className={`px-4 py-1.5 text-xs rounded-full font-medium border transition-colors ${divView === v ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
          {VIEW_LABELS[v]}
        </button>
      ))}
    </div>
  )

  // ── Forecast view ─────────────────────────────────────────────────────────────
  const FC_PERIOD_LABELS: Record<'eoy' | '6m' | '12m', string> = { eoy: 'Till EOY', '6m': 'Next 6 Months', '12m': 'Next 12 Months' }
  const FC_PERIOD_SHORT:  Record<'eoy' | '6m' | '12m', string> = { eoy: 'EOY', '6m': '6mo', '12m': '12mo' }
  if (divView === 'forecast') {
    return (
      <div className="space-y-4">
        {ViewToggle}
        <div className="flex gap-1.5">
          {(['eoy', '6m', '12m'] as const).map(p => (
            <button key={p} onClick={() => setFcPeriod(p)}
              className={`px-3 py-1.5 text-xs rounded border font-medium ${fcPeriod === p ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {FC_PERIOD_LABELS[p]}
            </button>
          ))}
        </div>
        {fcLoading ? <div className="flex justify-center py-12"><Spinner /></div>
          : !fcResult || !fcResult.by_security.length ? (
            <p className="text-slate-400 text-sm py-8 text-center">No forecast data for this period — no holdings with an expected dividend payment before {FC_PERIOD_LABELS[fcPeriod].toLowerCase()}.</p>
          ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text={`Total projected dividend and interest income ${fcPeriod === 'eoy' ? 'between now and the end of this year' : `over the ${fcPeriod === '6m' ? 'next 6 months' : 'next 12 months'}`}, based on current holdings' real expected payment dates.`}>Projected ({FC_PERIOD_SHORT[fcPeriod]})</Tooltip></p>
                <p className="text-xl font-bold text-green-600">{fmtEur(fcResult.summary.total_period_eur)}</p>
                {(fcResult.summary.total_period_units_eur ?? 0) > 0 && (
                  <p className="text-xs text-violet-600" title="Dividends paid in new units instead of cash: income, but no cash">of which {fmtEur(fcResult.summary.total_period_units_eur ?? 0)} in units</p>)}
              </div>
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text="Projected period total divided by the number of months in the period — average expected monthly income.">Monthly Average</Tooltip></p>
                <p className="text-xl font-bold">{fmtEur(fcResult.summary.total_monthly_eur)}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text="Number of currently-held securities with at least one dividend payment expected within this period.">Securities</Tooltip></p>
                <p className="text-xl font-bold">{fcResult.summary.securities_count}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text="Yield on cost of the securities that pay a dividend: a full year's projected income (regardless of the period selected above) divided by what those securities cost. Holdings without a dividend are not counted.">YOC of dividend payers</Tooltip></p>
                <p className="text-xl font-bold">{fcResult.summary.portfolio_yoc_pct.toFixed(2)}%</p>
              </div>
            </div>

            {fcResult.monthly_forecast.length > 0 && (
              <Plot
                data={[{ x: fcResult.monthly_forecast.map(m => m.month), y: fcResult.monthly_forecast.map(m => m.income_eur), type: 'bar', marker: { color: '#3b82f6' }, name: 'Projected' }]}
                layout={{
                  title: `Projected Monthly Dividend Income (€) — ${FC_PERIOD_LABELS[fcPeriod]}`,
                  height: 320, margin: { t: 50, r: 20, b: 40, l: 60 },
                  yaxis: { title: 'Projected Income (€)' },
                  xaxis: { tickformat: '%b %Y', dtick: 'M1', type: 'date' as const },
                  ...plotLayout(isDark),
                }}
                config={{ displayModeBar: false }} style={{ width: '100%' }}
              />
            )}

            <WithCopy scrollKey="dividend-tracker-1">
              <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
                <table data-matrix className="w-full text-[13px] md:table-fixed min-w-[62rem] md:[&_th]:!whitespace-normal [&_th]:align-bottom md:[&_th_button]:!whitespace-normal [&_th.text-right_button]:text-right [&_th.text-left_button]:text-left">
                  <colgroup>
                    <col className="w-[18%]" />
                    <col className="w-[9%]" />
                    <col className="w-[9%]" />
                    <col className="w-[8%]" />
                    <col className="w-[9%]" />
                    <col className="w-[7%]" />
                    <col className="w-[9%]" />
                    <col className="w-[9%]" />
                    <col className="w-[8%]" />
                    <col className="w-[8%]" />
                    <col className="w-[6%]" />
                  </colgroup>
                  <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                    <ColHeader label="Security"      sortKey="securities_name"        currentKey={fcSK} currentDir={fcSD} onSort={fcSort} tooltip="Security name." />
                    <ColHeader label={`Amt (${FC_PERIOD_SHORT[fcPeriod]}) (€)`} sortKey="period_forecast_eur" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Sum of actual expected payments landing within the selected period." />
                    <ColHeader label="Ann. Rate (€)" sortKey="annual_forecast_eur"    currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Full-year projected dividend income in EUR, regardless of the period selected above." />
                    <ColHeader label="Per Pmt (€)"   sortKey="per_payment_eur"        currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Expected income of the next payment: annual ÷ payments per year, or, for a dividend already declared in the security's dividend history, its declared amount × shares held." />
                    <ColHeader label="Frequency"     sortKey="frequency"              currentKey={fcSK} currentDir={fcSD} onSort={fcSort} tooltip="How often dividends are paid." />
                    <ColHeader label="Yield %"       sortKey="dividend_yield"         currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Forward dividend yield from securities metadata. Where it gives none, calculated (marked *): the last 12 months of the dividend history ÷ latest close." />
                    <ColHeader label="Ex-Div"        sortKey="next_expected_ex_date"  currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Projected next ex-dividend date. Must hold shares before this date." />
                    <ColHeader label="Pay Date"      sortKey="next_expected_pay_date" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Projected date cash arrives in your account." />
                    <ColHeader label="Mkt Val (€)"   sortKey="market_value_eur"       currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Current market value of held position." />
                    <ColHeader label="Cost (€)"      sortKey="cost_basis_eur"         currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Total acquisition cost of held position." />
                    <ColHeader label="Basis"         sortKey="method"                 currentKey={fcSK} currentDir={fcSD} onSort={fcSort} tooltip="How the forecast was calculated: Dividend Rate (most accurate), Fwd Yield, Dividend History (the security's own dividends of the last 12 months × shares held, where the provider gives no rate or yield), or Trailing 12m actual income." />
                  </tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {fcSorted.map((r, i) => (
                      <tr key={i} className="hover:bg-slate-50">
                        <td className="px-2 py-1.5 font-medium truncate" title={String(r.securities_name)}><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink></td>
                        <td className="px-2 py-1.5 text-right tabular-nums font-semibold text-green-600">{fmtEur(Number(r.period_forecast_eur))}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{fmtEur(Number(r.annual_forecast_eur))}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.per_payment_eur))}{r.next_paid_in_units ? <span className="ml-1 text-[10px] px-1 py-0.5 rounded bg-violet-100 text-violet-700 font-medium" title="Paid in new units instead of cash: counted as dividend income, but left out of the Cash Flow Forecast">units</span> : null}</td>
                        <td className="px-2 py-1.5 text-slate-500 truncate" title={String(r.frequency)}>{String(r.frequency)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{r.dividend_yield != null ? `${Number(r.dividend_yield).toFixed(2)}%` : '—'}{r.dividend_yield != null && r.yield_calculated ? <span className="text-slate-400" title="Calculated: last 12 months of the dividend history ÷ latest close">*</span> : null}</td>
                        <td className="px-2 py-1.5 text-right text-slate-500 whitespace-nowrap">{r.next_expected_ex_date ? fmtDateOrMonth(String(r.next_expected_ex_date)) : '—'}</td>
                        <td className="px-2 py-1.5 text-right text-slate-500"
                          title={r.next_source === 'expected' && r.regular === false ? 'Pays at irregular times: this date is only a guess, and it is left out of Upcoming payments and the Dividend Payment alerts until a dividend is announced' : undefined}>
                          {r.next_expected_pay_date ? fmtDateOrMonth(String(r.next_expected_pay_date)) : '—'}
                          {r.next_source === 'expected' && r.regular === false ? <> <span className="inline-block text-[10px] px-1 rounded bg-amber-50 text-amber-700">irregular</span></> : null}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.market_value_eur))}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.cost_basis_eur))}</td>
                        <td className="px-2 py-1.5">
                          <span className={`whitespace-nowrap px-1 py-0.5 rounded text-[10px] ${r.method === 'Dividend Rate' ? 'bg-green-100 text-green-700' : r.method === 'Fwd Yield' ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600'}`}>
                            {r.method === 'Dividend Rate' ? 'Div Rate' : r.method === 'Trailing 12m' ? 'Trail 12m' : r.method === 'Dividend History' ? 'Div History' : String(r.method)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </WithCopy>

            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <button onClick={() => setUpcomingOpen(!upcomingOpen)}
                className="w-full flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 text-left">
                <span className="text-xs">{upcomingOpen ? '▼' : '▶'}</span>
                <span>📅 Upcoming payments (next 3 months)</span>
              </button>
              {(exporting || upcomingOpen) && (
                <div data-sheet="Upcoming payments" className="p-3">
                  {fcResult.upcoming.length === 0 ? (
                    <p className="text-slate-400 text-sm text-center py-4">No payments expected in the next 3 months.</p>
                  ) : (
                    <div className="overflow-x-auto overflow-y-auto max-h-80">
                      <table className="w-full text-[13px]">
                        <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                          <th className="px-2 py-1.5 text-left">Ex-Date</th>
                          <th className="px-2 py-1.5 text-left">Pay Date</th>
                          <th className="px-2 py-1.5 text-left">Security</th>
                          <th className="px-2 py-1.5 text-right">Amount (€)</th>
                          <th className="px-2 py-1.5 text-left">Frequency</th>
                          <th className="px-2 py-1.5 text-left">Status</th>
                          <th className="px-2 py-1.5 text-left">Basis</th>
                        </tr></thead>
                        <tbody className="divide-y divide-slate-100">
                          {fcResult.upcoming.map((r, i) => (
                            <tr key={i} className="hover:bg-slate-50">
                              <td className="px-2 py-1.5 text-slate-500">{fmtDateOrMonth(String(r.ex_date))}</td>
                              <td className="px-2 py-1.5 text-slate-500" title={r.pay_date_known === false ? 'Not announced: estimated from the usual gap after the ex-date' : undefined}>
                                {fmtDateOrMonth(String(r.pay_date))}{r.pay_date_known === false ? <span className="text-slate-400"> (est.)</span> : null}
                              </td>
                              <td className="px-2 py-1.5 font-medium"><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink></td>
                              <td className="px-2 py-1.5 text-right tabular-nums font-semibold text-green-600">{fmtEur(Number(r.per_payment_eur))}{r.paid_in_units ? <span className="ml-1 text-[10px] px-1 py-0.5 rounded bg-violet-100 text-violet-700 font-medium" title="Paid in new units instead of cash: counted as dividend income, but left out of the Cash Flow Forecast">units</span> : null}</td>
                              <td className="px-2 py-1.5 text-slate-500">{String(r.frequency)}</td>
                              <td className="px-2 py-1.5"><DividendSourceBadge source={String(r.source ?? 'expected')} /></td>
                              <td className="px-2 py-1.5 text-slate-500">{String(r.method)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    )
  }

  // ── Recommendations view ──────────────────────────────────────────────────────
  const _ANALYST_COLOR: Record<string, string> = {
    strong_buy: 'bg-green-100 text-green-800', buy: 'bg-green-100 text-green-700', outperform: 'bg-green-100 text-green-700',
    hold: 'bg-yellow-100 text-yellow-700', neutral: 'bg-yellow-100 text-yellow-700', market_perform: 'bg-yellow-100 text-yellow-700',
    underperform: 'bg-orange-100 text-orange-700', sell: 'bg-red-100 text-red-700', strong_sell: 'bg-red-100 text-red-800',
  }
  const _scoreBadge = (s: number) =>
    s >= 70 ? 'bg-green-100 text-green-800' : s >= 50 ? 'bg-yellow-100 text-yellow-700' : 'bg-slate-100 text-slate-600'
  const _sharpeColor = (v: number | null) =>
    v === null ? 'text-slate-400' : v >= 1.0 ? 'text-green-600 font-medium' : v >= 0 ? 'text-slate-700' : 'text-red-500'

  if (divView === 'recommendations') {
    return (
      <div className="space-y-4">
        {ViewToggle}
        <p className="text-xs text-slate-400">Scores are data-driven (yield · Sharpe · consistency · analyst signal · dividend growth). Not financial advice.</p>

        {/* Filters */}
        <div className="flex flex-wrap gap-4 items-end">
          <div>
            <p className="text-xs text-slate-500 mb-1">Holdings</p>
            <div className="flex gap-1">
              {(['all', 'new', 'held'] as const).map(v => (
                <button key={v} onClick={() => setRecHolding(v)}
                  className={`px-3 py-1 text-xs rounded border font-medium ${recHolding === v ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
                  {v === 'all' ? 'All' : v === 'new' ? 'Not held' : 'Held'}
                </button>
              ))}
            </div>
          </div>
          <div>
            <p className="text-xs text-slate-500 mb-1">Min Yield</p>
            <div className="flex gap-1">
              {[0, 1, 2, 3, 5].map(y => (
                <button key={y} onClick={() => setRecMinYield(y)}
                  className={`px-3 py-1 text-xs rounded border font-medium ${recMinYield === y ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
                  {y === 0 ? 'Any' : `${y}%+`}
                </button>
              ))}
            </div>
          </div>
          {recTypes.length > 1 && (
            <div>
              <p className="text-xs text-slate-500 mb-1">Type</p>
              <div className="flex flex-wrap gap-1">
                {recTypes.map(t => (
                  <button key={t} onClick={() => setRecType(t)}
                    className={`px-3 py-1 text-xs rounded border font-medium ${recType === t ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
                    {t}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {recLoading ? <div className="flex justify-center py-12"><Spinner /></div>
          : !recSorted.length ? (
            <p className="text-slate-400 text-sm py-8 text-center">No securities match the selected filters.</p>
          ) : (
          <WithCopy scrollKey="dividend-tracker-2">
            <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-260px)]">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                  <ColHeader label="Security"     sortKey="securities_name"     currentKey={recSK} currentDir={recSD} onSort={recSort} />
                  <ColHeader label="Type"         sortKey="securities_type"     currentKey={recSK} currentDir={recSD} onSort={recSort} />
                  <ColHeader label="Score"        sortKey="composite_score"     currentKey={recSK} currentDir={recSD} onSort={recSort} align="right"
                    tooltip="Composite score (0–100): Yield 35% · Sharpe 25% · Consistency 25% · Analyst 10% · Yield Growth 5%. Missing factors are excluded and remaining weights renormalised." />
                  <ColHeader label="Yield %"      sortKey="effective_yield_pct" currentKey={recSK} currentDir={recSD} onSort={recSort} align="right"
                    tooltip="Dividend yield from the data provider. Where it gives none, calculated (marked *): the last 12 months of the dividend history ÷ latest close, or else your own 12-month income ÷ market value." />
                  <ColHeader label="5yr Avg %"    sortKey="five_year_avg_yield" currentKey={recSK} currentDir={recSD} onSort={recSort} align="right"
                    tooltip="5-year average dividend yield — used to assess yield stability and growth trend. Where the provider gives none, calculated (marked *): average over the last five complete years of each year's dividends ÷ that year's average close." />
                  <ColHeader label="Sharpe (1yr)" sortKey="sharpe_ratio"        currentKey={recSK} currentDir={recSD} onSort={recSort} align="right"
                    tooltip="Annualised Sharpe ratio from the last 365 days of daily prices, using 3% as risk-free rate. Requires ≥30 price points." />
                  <ColHeader label="Consistency"  sortKey="div_payments_3yr"    currentKey={recSK} currentDir={recSD} onSort={recSort} align="right"
                    tooltip="Number of dividend payments recorded in the last 3 years. Higher = more reliable payer." />
                  <ColHeader label="Analyst"      sortKey="analyst_score"       currentKey={recSK} currentDir={recSD} onSort={recSort}
                    tooltip="Analyst consensus rating from securities metadata (Strong Buy / Buy / Hold / Sell)." />
                  <ColHeader label="Held"         sortKey="market_value_eur"    currentKey={recSK} currentDir={recSD} onSort={recSort} align="right"
                    tooltip="Current market value of your holding, or — if not held." />
                  <th className="px-3 py-2 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Tags</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {recSorted.map((r, i) => (
                    <tr key={i} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-medium max-w-[180px] truncate"><SecLink id={r.securities_id}>{r.securities_name}</SecLink></td>
                      <td className="px-3 py-2 text-slate-500 text-xs">{r.securities_type}</td>
                      <td className="px-3 py-2 text-right">
                        <Tooltip text={`Yield: ${r.yield_score.toFixed(0)} · Sharpe: ${r.sharpe_score?.toFixed(0) ?? 'n/a'} · Consistency: ${r.consistency_score.toFixed(0)} · Analyst: ${r.analyst_score ?? 'n/a'} · Growth: ${r.growth_score?.toFixed(0) ?? 'n/a'}`}>
                          <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${_scoreBadge(r.composite_score)}`}>{r.composite_score.toFixed(0)}</span>
                        </Tooltip>
                      </td>
                      <td className={`px-3 py-2 text-right tabular-nums font-medium ${r.effective_yield_pct >= 4 ? 'text-green-600' : 'text-slate-700'}`}>
                        {r.effective_yield_pct > 0 ? `${r.effective_yield_pct.toFixed(2)}%` : '—'}
                        {r.effective_yield_pct > 0 && r.yield_source && r.yield_source !== 'provider' && (
                          <span className="text-slate-400 font-normal" title={r.yield_source === 'history'
                            ? 'Calculated: last 12 months of the dividend history ÷ latest close'
                            : 'Calculated: your 12-month dividend income ÷ market value'}>*</span>)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-500 text-xs">
                        {r.five_year_avg_yield != null ? `${r.five_year_avg_yield.toFixed(2)}%` : '—'}
                        {r.five_year_avg_yield != null && r.five_year_calculated && (
                          <span className="text-slate-400" title="Calculated: average of each complete year's dividends ÷ that year's average close">*</span>)}
                      </td>
                      <td className={`px-3 py-2 text-right tabular-nums text-xs ${_sharpeColor(r.sharpe_ratio)}`}>
                        {r.sharpe_ratio != null ? r.sharpe_ratio.toFixed(2) : '—'}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-xs text-slate-600">{r.div_payments_3yr || '—'}</td>
                      <td className="px-3 py-2">
                        {r.analyst_rating ? (
                          <span className={`text-xs px-1.5 py-0.5 rounded font-medium ${_ANALYST_COLOR[r.analyst_rating] ?? 'bg-slate-100 text-slate-600'}`}>
                            {r.analyst_rating.replace(/_/g, ' ')}
                          </span>
                        ) : '—'}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-xs">
                        {r.is_held && r.market_value_eur != null ? (
                          <span className="text-blue-600 font-medium">{fmtEur(r.market_value_eur)}</span>
                        ) : <span className="text-slate-400">—</span>}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap gap-1">
                          {r.tags.map(tag => (
                            <span key={tag} className="text-xs px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-medium">{tag}</span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </WithCopy>
        )}
      </div>
    )
  }

  // ── Actual view ───────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">
      {ViewToggle}
      <div>
        <label className="text-xs text-slate-500 block mb-1"><Tooltip text="Time window for aggregating dividend and interest income. Custom lets you pick any date range.">Period:</Tooltip></label>
        <div className="flex flex-wrap gap-1.5">
          {DIV_PERIODS.map(p => (
            <button key={p} onClick={() => setPeriod(p)}
              className={`px-3 py-1.5 text-xs rounded border font-medium ${period === p ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {p}
            </button>
          ))}
        </div>
        {period === 'Custom' && (
          <div className="flex items-center gap-2 mt-2">
            <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={customFrom} onChange={e => setCustomFrom(e.target.value)} />
            <span className="text-slate-400 text-xs">to</span>
            <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={customTo} onChange={e => setCustomTo(e.target.value)} />
          </div>
        )}
      </div>

      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div> : !result || !result.monthly.length ? (
        <p className="text-slate-400 text-sm py-8 text-center">No dividend or interest income found for the selected period.</p>
      ) : (
        <>
          <h4 className="text-sm font-semibold text-slate-700">Income by Security — {result.period_label}</h4>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Total dividend and interest income received in the selected period, in EUR.">Total ({result.period_label})</Tooltip></p><p className="text-xl font-bold">{fmtEur(Number(result.summary.total_income_eur ?? 0))}</p></div>
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Total income for the selected period divided by the number of months it spans. All Time counts from the first income.">Monthly Average</Tooltip></p><p className="text-xl font-bold">{fmtEur(Number(result.summary.avg_monthly_income_eur ?? 0))}</p></div>
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Number of distinct securities that paid dividends or interest in the selected period.">Securities paying</Tooltip></p><p className="text-xl font-bold">{Number(result.summary.securities_paying ?? 0)}</p></div>
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Average annualised Yield on Cost across all paying securities — income received divided by your cost basis, scaled to a yearly rate. Each security counts by its cost.">Avg Ann. YOC</Tooltip></p><p className="text-xl font-bold">{result.summary.avg_yoc_pct != null ? `${Number(result.summary.avg_yoc_pct).toFixed(2)}%` : 'N/A'}</p></div>
          </div>

          <Plot
            data={[{
              x: result.monthly.map(m => m.month),
              y: result.monthly.map(m => m.income_eur),
              type: 'bar', marker: { color: '#2ecc71' },
              customdata: result.monthly.map(m => monthlyBreakdown[String(m.month)] ?? '(no detail)'),
              hovertemplate: '<b>%{x|%b %Y}</b> — Total €%{y:,.2f}<br>%{customdata}<extra></extra>',
            }]}
            layout={{
              title: `Monthly Dividend & Interest Income (€) — ${result.period_label}`,
              height: 320, margin: { t: 50, r: 20, b: 40, l: 60 },
              yaxis: { title: 'Income (€)' },
              xaxis: { tickformat: '%b %Y', dtick: 'M1', type: 'date' as const },
              ...plotLayout(isDark),
            }}
            config={{ displayModeBar: false }} style={{ width: '100%' }}
          />

          <WithCopy scrollKey="dividend-tracker-3">
            <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                  <th className="w-6 px-1 py-2 border-b border-slate-200"></th>
                  <ColHeader label="Security" sortKey="securities_name" currentKey={divSK} currentDir={divSD} onSort={divSort} tooltip="Security name." />
                  <ColHeader label="Type" sortKey="securities_type" currentKey={divSK} currentDir={divSD} onSort={divSort} tooltip="Asset type — Stock, ETF, Bond, etc." />
                  <ColHeader label={`Income (${result.period_label})`} sortKey="period_income_eur" currentKey={divSK} currentDir={divSD} onSort={divSort} align="right" tooltip="Total dividends and interest received from this security in the selected period." />
                  <ColHeader label="Cost Basis (€)" sortKey="cost_basis_eur" currentKey={divSK} currentDir={divSD} onSort={divSort} align="right" tooltip="Your total cost to acquire current holdings (purchase price × quantity)." />
                  <ColHeader label="Ann. YOC %" sortKey="yoc_pct" currentKey={divSK} currentDir={divSD} onSort={divSort} align="right" tooltip="Annualised Yield on Cost: period income scaled to a yearly rate, divided by your cost basis. All Time uses the time you held it, at least one year." />
                  <ColHeader label="Fwd. Yield %" sortKey="fwd_yield_pct" currentKey={divSK} currentDir={divSD} onSort={divSort} align="right" tooltip="Forward dividend yield based on the most recently declared dividend and the current market price." />
                  <ColHeader label="Ex-Div Date" sortKey="ex_div_date" currentKey={divSK} currentDir={divSD} onSort={divSort} align="right" tooltip="Last known ex-dividend date. You must hold the security before this date to qualify for the dividend." />
                  <ColHeader label="Frequency" sortKey="div_frequency" currentKey={divSK} currentDir={divSD} onSort={divSort} tooltip="How often dividends are paid — monthly, quarterly, semi-annually, or annually." />
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {divSorted.map((r, i) => {
                    const secId = Number(r.securities_id)
                    const txns = detailBySecId.get(secId) ?? []
                    const isOpen = !exporting && expandedSec.has(secId)      // exported once, as Full transaction detail
                    return (
                      <React.Fragment key={i}>
                        <tr className="hover:bg-slate-50 cursor-pointer" onClick={() => toggleSecExpand(secId)}>
                          <td className="px-1 py-2 text-center text-slate-400">{txns.length > 0 ? (isOpen ? '▾' : '▸') : ''}</td>
                          <td className="px-3 py-2 font-medium"><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink></td>
                          <td className="px-3 py-2 text-slate-500">{String(r.securities_type)}</td>
                          <td className="px-3 py-2 text-right tabular-nums font-semibold">{fmtEur(Number(r.period_income_eur ?? 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmtEur(Number(r.cost_basis_eur ?? 0))}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{r.yoc_pct != null ? `${Number(r.yoc_pct).toFixed(2)}%` : '—'}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-500">{r.fwd_yield_pct != null ? `${Number(r.fwd_yield_pct).toFixed(2)}%` : '—'}</td>
                          <td className="px-3 py-2 text-right text-slate-500">{r.ex_div_date ? fmtDateOrMonth(String(r.ex_div_date)) : '—'}</td>
                          <td className="px-3 py-2 text-slate-500">{r.div_frequency != null ? String(r.div_frequency) : '—'}</td>
                        </tr>
                        {isOpen && txns.length > 0 && (
                          <tr>
                            <td></td>
                            <td colSpan={8} className="px-3 pb-3">
                              <table className="w-full text-xs border-collapse">
                                <thead><tr className="bg-slate-100 text-slate-500 uppercase tracking-wide">
                                  <th className="text-left px-2 py-1 border-b border-slate-200">Date</th>
                                  <th className="text-left px-2 py-1 border-b border-slate-200">Account</th>
                                  <th className="text-left px-2 py-1 border-b border-slate-200">Type</th>
                                  <th className="text-right px-2 py-1 border-b border-slate-200">Income (€)</th>
                                </tr></thead>
                                <tbody>
                                  {txns.map((t, j) => (
                                    <tr key={j} className="border-b border-slate-100">
                                      <td className="px-2 py-1 text-slate-500">{fmtDateOrMonth(String(t.date ?? ''))}</td>
                                      <td className="px-2 py-1 text-blue-700"><AccountLink id={t.accounts_id as number} name={String(t.accounts_name ?? '')} type="Brokerage" /></td>
                                      <td className="px-2 py-1 text-slate-500">{String(t.action ?? '')}</td>
                                      <td className={`px-2 py-1 text-right tabular-nums font-medium ${Number(t.income_eur) < 0 ? 'text-red-600' : 'text-green-700'}`}>{fmtEur(Number(t.income_eur ?? 0))}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </WithCopy>

          {result.by_type.length > 0 && (
            <Plot
              data={[{
                type: 'pie', hole: 0.35,
                labels: result.by_type.map(t => t.securities_type),
                values: result.by_type.map(t => t.period_income_eur),
                marker: { colors: PIE_COLORS },
                textinfo: 'percent+label',
                hovertemplate: '<b>%{label}</b><br>€ %{value:,.2f}<br>%{percent}<extra></extra>',
              }]}
              layout={{ title: `Income Allocation by Security Type — ${result.period_label}`, height: 380, margin: { t: 50, l: 20, r: 20, b: 20 }, ...plotLayout(isDark) }}
              config={{ displayModeBar: false }} style={{ width: '100%' }}
            />
          )}

          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <button onClick={() => setDetailOpen(!detailOpen)}
              className="w-full flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 text-left">
              <span className="text-xs">{detailOpen ? '▼' : '▶'}</span>
              <span>Full transaction detail</span>
            </button>
            {(exporting || detailOpen) && (
              <div data-sheet="Full transaction detail" className="p-3">
                <WithCopy scrollKey="dividend-tracker-4">
                  <div className="overflow-x-auto overflow-y-auto max-h-96">
                    <table className="w-full text-sm">
                      <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                        <th className="px-3 py-2 text-left">Month</th>
                        <th className="px-3 py-2 text-left">Security</th>
                        <th className="px-3 py-2 text-left">Account</th>
                        <th className="px-3 py-2 text-left">Action</th>
                        <th className="px-3 py-2 text-right">Income (€)</th>
                      </tr></thead>
                      <tbody className="divide-y divide-slate-100">
                        {result.detail.map((r, i) => (
                          <tr key={i} className="hover:bg-slate-50">
                            <td className="px-3 py-2 text-slate-500">{fmtDateOrMonth(String(r.month))}</td>
                            <td className="px-3 py-2 font-medium"><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink></td>
                            <td className="px-3 py-2 text-blue-700"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name)} type="Brokerage" /></td>
                            <td className="px-3 py-2 text-slate-500">{String(r.action)}</td>
                            <td className="px-3 py-2 text-right tabular-nums">{fmtEur(Number(r.income_eur ?? 0))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </WithCopy>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

const PERF_PERIOD_MAP: Record<string, [string, string, string | null]> = {
  'Daily':    ['pnl_dtd_eur',          'pnl_dtd_pct',              null],
  'WTD':      ['pnl_wtd_eur',          'pnl_wtd_pct',              null],
  'MTD':      ['pnl_mtd_eur',          'pnl_mtd_pct',              null],
  'QTD':      ['pnl_qtd_eur',          'pnl_qtd_pct',              null],
  'YTD':      ['pnl_ytd_eur',          'pnl_ytd_percent',          null],
  '1Y':       ['pnl_1y_eur',           'pnl_1y_percent',           null],
  '3Y':       ['pnl_3y_eur',           'pnl_3y_percent',           null],
  '5Y':       ['pnl_5y_eur',           'pnl_5y_percent',           null],
  'All-Time': ['pnl_net_all_time_eur', 'pnl_net_all_time_percent', 'gross_invested_all_time_eur'],
}

function PerformanceTab({ accountIds }: { accountIds?: number[] }) {
  const exporting = useExporting()
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data = [], isLoading } = useQuery({ queryKey: ['pnl-all'], queryFn: () => getPnl(), refetchInterval: liveRefetchMs })
  const [period, setPeriod] = usePersist('perf_period', 'Daily')
  const [viewPct, setViewPct] = usePersist('perf_view_pct', false)
  const [topN, setTopN] = usePersist('perf_top_n', 15)
  const [rankedOpen, setRankedOpen] = useState(false)

  const ltYears = LONG_TERM_YEARS[period] ?? null
  const { map: ltMap, isLoading: ltLoading } = useLongTermPnl(ltYears)
  const rows = useMemo(
    () => mergeLongTermPnl(data as Row[], ltYears ? PERF_PERIOD_MAP[period][0] : null, null, ltMap)
      .filter(r => !accountIds || accountIds.includes(Number(r.accounts_id))),
    [data, period, ltYears, ltMap, accountIds],
  )

  const bySec = useMemo(() => {
    const agg: Record<string, Record<string, number>> = {}
    const secId: Record<string, unknown> = {}
    const sumCols = ['current_value_eur', 'gross_invested_all_time_eur', 'pnl_net_all_time_eur',
      'unrealized_pnl_eur', 'realized_pnl_eur', 'pnl_dtd_eur', 'pnl_ytd_eur', 'pnl_qtd_eur', 'pnl_mtd_eur', 'pnl_wtd_eur',
      'pnl_1y_eur', 'pnl_3y_eur', 'pnl_5y_eur']
    for (const r of rows) {
      const name = String(r.securities_name)
      if (!agg[name]) agg[name] = {}
      if (secId[name] == null) secId[name] = r.securities_id
      for (const c of sumCols) agg[name][c] = (agg[name][c] ?? 0) + Number(r[c] ?? 0)
    }
    const list: (Record<string, number> & { securities_name: string; securities_id: unknown })[] =
      Object.entries(agg).map(([name, vals]) => ({ ...vals, securities_name: name, securities_id: secId[name] }) as Record<string, number> & { securities_name: string; securities_id: unknown })
    for (const v of list) {
      const inv = v.gross_invested_all_time_eur
      if (inv) {
        // % of total capital ever invested in this security — not "vs. yesterday's
        // value", which breaks the moment a position is fully closed within the
        // period (current value drops to 0, making that denominator meaningless
        // and the result always exactly -100% regardless of the real P&L).
        v.pnl_dtd_pct = v.pnl_dtd_eur / inv * 100
        v.pnl_net_all_time_percent = v.pnl_net_all_time_eur / inv * 100
        v.pnl_ytd_percent = v.pnl_ytd_eur / inv * 100
        v.pnl_wtd_pct = v.pnl_wtd_eur / inv * 100
        v.pnl_mtd_pct = v.pnl_mtd_eur / inv * 100
        v.pnl_qtd_pct = v.pnl_qtd_eur / inv * 100
        v.pnl_1y_percent = v.pnl_1y_eur / inv * 100
        v.pnl_3y_percent = v.pnl_3y_eur / inv * 100
        v.pnl_5y_percent = v.pnl_5y_eur / inv * 100
      } else {
        v.pnl_dtd_pct = NaN
        v.pnl_net_all_time_percent = NaN; v.pnl_ytd_percent = NaN
        v.pnl_wtd_pct = NaN; v.pnl_mtd_pct = NaN; v.pnl_qtd_pct = NaN
        v.pnl_1y_percent = NaN; v.pnl_3y_percent = NaN; v.pnl_5y_percent = NaN
      }
    }
    return list
  }, [rows])

  const [eurCol, pctCol, invCol] = PERF_PERIOD_MAP[period]
  const primary = viewPct ? pctCol : eurCol

  const valid = bySec.filter(v => !isNaN(v[eurCol]))
  const sortable = valid.filter(v => !isNaN(v[primary]))
  const top = [...sortable].sort((a, b) => b[primary] - a[primary]).slice(0, topN)
  const bottom = [...sortable].sort((a, b) => a[primary] - b[primary]).slice(0, topN)

  const totalPnl = valid.reduce((s, v) => s + (v[eurCol] ?? 0), 0)
  const winners = valid.filter(v => v[eurCol] > 0).length
  const losers = valid.filter(v => v[eurCol] < 0).length

  const chartMap = new Map<string, Record<string, number>>()
  for (const v of [...top, ...bottom]) chartMap.set(v.securities_name as unknown as string, v)
  const chartRows = [...chartMap.values()].sort((a, b) => a[primary] - b[primary])

  const allRanked = [...sortable].sort((a, b) => b[primary] - a[primary])

  if (isLoading || ltLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  const PerfRow = ({ v, rank }: { v: Record<string, unknown>; rank?: number }) => (
    <tr className="hover:bg-slate-50">
      {rank != null && <td className="px-3 py-2 text-slate-400">{rank}</td>}
      {/* One line per security: the name takes the width the numbers leave and is cut with an ellipsis (full name on hover). */}
      <td className="px-3 py-2 font-medium text-blue-700 w-full max-w-0 min-w-[8rem] truncate" title={String(v.securities_name)}><SecLink id={v.securities_id}>{String(v.securities_name)}</SecLink></td>
      {viewPct ? (
        <>
          <td className={`px-3 py-2 text-right tabular-nums font-semibold whitespace-nowrap ${Number(v[pctCol] ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{Number(v[pctCol] ?? 0) >= 0 ? '+' : ''}{Number(v[pctCol] ?? 0).toFixed(2)}%</td>
          <td className={`px-3 py-2 text-right tabular-nums whitespace-nowrap ${Number(v[eurCol] ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtDelta(Number(v[eurCol] ?? 0))}</td>
        </>
      ) : (
        <>
          <td className={`px-3 py-2 text-right tabular-nums font-semibold whitespace-nowrap ${Number(v[eurCol] ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtDelta(Number(v[eurCol] ?? 0))}</td>
          {pctCol && !isNaN(Number(v[pctCol])) && <td className={`px-3 py-2 text-right tabular-nums whitespace-nowrap ${Number(v[pctCol] ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{Number(v[pctCol] ?? 0) >= 0 ? '+' : ''}{Number(v[pctCol] ?? 0).toFixed(2)}%</td>}
        </>
      )}
      {invCol && <td className="px-3 py-2 text-right tabular-nums text-slate-500 whitespace-nowrap">{fmtEur(Number(v[invCol] ?? 0))}</td>}
    </tr>
  )

  const fmtDelta = (v: number) => `${v >= 0 ? '+' : ''}${fmtEur(v)}`

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <label className="text-xs text-slate-500 block mb-1">
            <Tooltip text="Which time window to measure P&L over. Daily = today vs yesterday's close; WTD/MTD/QTD/YTD = since the start of the current week/month/quarter/year; All-Time = since first purchase.">Period</Tooltip>
          </label>
          <div className="flex flex-wrap rounded border border-slate-300 overflow-hidden text-xs">
            {([
              ['Daily',    'Change since yesterday\'s close'],
              ['WTD',      'Week-to-date: since Monday\'s open'],
              ['MTD',      'Month-to-date: since 1st of this month'],
              ['QTD',      'Quarter-to-date: since start of this quarter'],
              ['YTD',      'Year-to-date: since 1 Jan'],
              ['1Y',       'Since 1 year ago today'],
              ['3Y',       'Since 3 years ago today'],
              ['5Y',       'Since 5 years ago today'],
              ['All-Time', 'Total P&L since the first recorded purchase'],
            ] as const).map(([p, tip]) => (
              <button key={p} title={tip} onClick={() => setPeriod(p)}
                className={`px-3 py-1.5 font-medium ${period === p ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
                {p}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1">
            <Tooltip text="Sort and display P&L as an absolute euro change, or as a percentage of invested capital for the selected period.">View by</Tooltip>
          </label>
          <div className="flex rounded border border-slate-300 overflow-hidden text-xs">
            <button onClick={() => setViewPct(false)} className={`px-3 py-1.5 font-medium ${!viewPct ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>€ Change</button>
            <button onClick={() => setViewPct(true)} className={`px-3 py-1.5 font-medium ${viewPct ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>% Change</button>
          </div>
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1">
            <Tooltip text="How many securities to show in the Top Gainers and Top Losers lists and the bar chart.">Top N</Tooltip>
          </label>
          <div className="flex items-center gap-1">
            <button onClick={() => setTopN(Math.max(3, topN - 1))} className="px-2 py-1 text-xs rounded border border-slate-300 hover:bg-slate-50">−</button>
            <span className="w-10 text-center text-sm tabular-nums">{topN}</span>
            <button onClick={() => setTopN(Math.min(50, topN + 1))} className="px-2 py-1 text-xs rounded border border-slate-300 hover:bg-slate-50">+</button>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="bg-slate-50 rounded-lg p-4 text-center">
          <p className="text-xs text-slate-500 mb-1"><Tooltip text="Number of distinct securities with a P&L value for the selected period.">Securities</Tooltip></p>
          <p className="text-xl font-bold">{valid.length}</p>
        </div>
        <div className="bg-slate-50 rounded-lg p-4 text-center">
          <p className="text-xs text-slate-500 mb-1"><Tooltip text={`Sum of P&L across all securities for the ${period} period in euros.`}>Total P&L ({period})</Tooltip></p>
          <p className={`text-xl font-bold ${totalPnl >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtDelta(totalPnl)}</p>
        </div>
        <div className="bg-slate-50 rounded-lg p-4 text-center">
          <p className="text-xs text-slate-500 mb-1"><Tooltip text={`Securities with a positive P&L for the ${period} period.`}>Winners</Tooltip></p>
          <p className="text-xl font-bold text-green-700">{winners}</p>
        </div>
        <div className="bg-slate-50 rounded-lg p-4 text-center">
          <p className="text-xs text-slate-500 mb-1"><Tooltip text={`Securities with a negative P&L for the ${period} period.`}>Losers</Tooltip></p>
          <p className="text-xl font-bold text-red-600">{losers}</p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <div className="bg-green-50 border border-green-100 rounded-lg px-4 py-2 mb-2 text-sm font-medium text-green-700">📈 Top {topN} Gainers</div>
          <WithCopy>
            <div className="overflow-x-hidden overflow-y-auto max-h-96">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                  <th className="px-3 py-2 text-left whitespace-nowrap"><Tooltip text="Security name as recorded in your holdings.">Security</Tooltip></th>
                  {viewPct ? <>
                    <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Percentage change in value over the selected period, relative to invested capital.">Change %</Tooltip></th>
                    <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Absolute profit or loss in euros over the selected period.">P&L (€)</Tooltip></th>
                  </> : <>
                    <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Absolute profit or loss in euros over the selected period.">P&L (€)</Tooltip></th>
                    {pctCol && <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Percentage change relative to invested capital.">Change %</Tooltip></th>}
                  </>}
                  {invCol && <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Total capital invested in this security (gross cost basis, excluding fees).">Invested (€)</Tooltip></th>}
                </tr></thead>
                <tbody className="divide-y divide-slate-100">{top.map((v, i) => <PerfRow key={i} v={v} />)}</tbody>
              </table>
            </div>
          </WithCopy>
        </div>
        <div>
          <div className="bg-red-50 border border-red-100 rounded-lg px-4 py-2 mb-2 text-sm font-medium text-red-600">📉 Top {topN} Losers</div>
          <WithCopy>
            <div className="overflow-x-hidden overflow-y-auto max-h-96">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                  <th className="px-3 py-2 text-left whitespace-nowrap"><Tooltip text="Security name as recorded in your holdings.">Security</Tooltip></th>
                  {viewPct ? <>
                    <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Percentage change in value over the selected period, relative to invested capital.">Change %</Tooltip></th>
                    <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Absolute profit or loss in euros over the selected period.">P&L (€)</Tooltip></th>
                  </> : <>
                    <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Absolute profit or loss in euros over the selected period.">P&L (€)</Tooltip></th>
                    {pctCol && <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Percentage change relative to invested capital.">Change %</Tooltip></th>}
                  </>}
                  {invCol && <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Total capital invested in this security (gross cost basis, excluding fees).">Invested (€)</Tooltip></th>}
                </tr></thead>
                <tbody className="divide-y divide-slate-100">{bottom.map((v, i) => <PerfRow key={i} v={v} />)}</tbody>
              </table>
            </div>
          </WithCopy>
        </div>
      </div>

      {chartRows.length > 0 && (
        <Plot
          data={[{
            type: 'bar', orientation: 'h',
            x: chartRows.map(v => v[primary]),
            y: chartRows.map(v => v.securities_name),
            marker: { color: chartRows.map(v => v[primary] >= 0 ? '#2ecc71' : '#e74c3c') },
          }]}
          layout={{
            title: `Top & Least Performers — ${period} (${viewPct ? '% Change' : '€ Change'})`,
            height: Math.max(320, chartRows.length * 28),
            margin: { t: 40, l: 10, r: 40, b: 40 },
            yaxis: { automargin: true },
            xaxis: { title: viewPct ? 'Change %' : `P&L (€) — ${period}`, ticksuffix: viewPct ? '%' : '' },
            ...plotLayout(isDark),
          }}
          config={{ displayModeBar: false }} style={{ width: '100%' }}
        />
      )}

      <div className="border border-slate-200 rounded-lg overflow-hidden">
        <button onClick={() => setRankedOpen(!rankedOpen)}
          className="w-full flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 text-left">
          <span className="text-xs">{rankedOpen ? '▼' : '▶'}</span>
          <span>📋 All Securities Ranked</span>
        </button>
        {(exporting || rankedOpen) && (
          <div data-sheet="All Securities Ranked" className="p-3">
            <WithCopy>
              <div className="overflow-x-auto overflow-y-auto max-h-96">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                    <th className="px-3 py-2 text-left w-12 whitespace-nowrap"><Tooltip text="Performance rank for the selected period — 1 = best performer.">Rank</Tooltip></th>
                    <th className="px-3 py-2 text-left whitespace-nowrap"><Tooltip text="Security name as recorded in your holdings.">Security</Tooltip></th>
                    {viewPct ? <>
                      <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Percentage change in value over the selected period, relative to invested capital.">Change %</Tooltip></th>
                      <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Absolute profit or loss in euros over the selected period.">P&L (€)</Tooltip></th>
                    </> : <>
                      <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Absolute profit or loss in euros over the selected period.">P&L (€)</Tooltip></th>
                      {pctCol && <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Percentage change relative to invested capital.">Change %</Tooltip></th>}
                    </>}
                    {invCol && <th className="px-3 py-2 text-right whitespace-nowrap"><Tooltip text="Total capital invested in this security (gross cost basis, excluding fees).">Invested (€)</Tooltip></th>}
                  </tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {allRanked.map((v, i) => <PerfRow key={i} v={v} rank={i + 1} />)}
                  </tbody>
                </table>
              </div>
            </WithCopy>
          </div>
        )}
      </div>
    </div>
  )
}

function SavingsAccountsTab() {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const [savView, setSavView] = usePersist<'actual' | 'forecast' | 'recommendations'>('sav_view', 'actual')

  // ── Actual state ─────────────────────────────────────────────────────────────
  const [period, setPeriod] = usePersist('sav_period', 'All Time')
  const [customFrom, setCustomFrom] = usePersist('sav_from', daysAgoLocal(365))
  const [customTo, setCustomTo] = usePersist('sav_to', todayLocal())

  const { data, isLoading } = useQuery({
    queryKey: ['savings-accounts', period, period === 'Custom' ? customFrom : null, period === 'Custom' ? customTo : null],
    queryFn: () => getSavingsAccounts(period, period === 'Custom' ? customFrom : undefined, period === 'Custom' ? customTo : undefined),
    refetchInterval: liveRefetchMs,
  })

  // ── Forecast state ────────────────────────────────────────────────────────────
  const [fcPeriod, setFcPeriod] = usePersist<'eoy' | '6m' | '12m'>('sav_forecast_period', '12m')
  const { data: fcData, isLoading: fcLoading } = useQuery({
    queryKey: ['savings-forecast', fcPeriod],
    queryFn: () => getSavingsForecast(fcPeriod),
    enabled: savView === 'forecast',
  })

  // ── Recommendations state ─────────────────────────────────────────────────────
  const { data: recData, isLoading: recLoading } = useQuery({
    queryKey: ['savings-recommendations'],
    queryFn: getSavingsRecommendations,
    enabled: savView === 'recommendations',
  })

  type ActualResult = {
    period_label: string
    summary: Row; detail: Row[]; detail_last: Row[]; monthly: { month: string; income_eur: number }[]
  }
  type ForecastResult = {
    summary: { total_period_eur: number; total_annual_eur: number; total_monthly_eur: number; accounts_count: number; portfolio_apy_pct: number }
    monthly_forecast: { month: string; income_eur: number }[]
    by_account: Row[]
  }
  type RecResult = { ranking: Row[]; idle_opportunities: Row[]; total_potential_gain_eur: number }

  const result    = data    as ActualResult   | undefined
  const fcResult  = fcData  as ForecastResult | undefined
  const recResult = recData as RecResult      | undefined

  const { sorted: detailSorted, sortKey: detailSK, sortDir: detailSD, toggleSort: detailSort } =
    useSortTablePersisted(result?.detail ?? [], 'savings-actual-sort', 'total_interest_eur', 'desc')
  const { sorted: fcSorted, sortKey: fcSK, sortDir: fcSD, toggleSort: fcSort } =
    useSortTablePersisted(fcResult?.by_account ?? [], 'savings-forecast-sort', 'period_forecast_eur', 'desc')
  const { sorted: rankSorted, sortKey: rankSK, sortDir: rankSD, toggleSort: rankSort } =
    useSortTablePersisted(recResult?.ranking ?? [], 'savings-ranking-sort', 'apy_pct', 'desc')
  const { sorted: idleSorted, sortKey: idleSK, sortDir: idleSD, toggleSort: idleSort } =
    useSortTablePersisted(recResult?.idle_opportunities ?? [], 'savings-idle-sort', 'potential_annual_gain_eur', 'desc')

  const pct = (v: unknown) => v != null ? `${Number(v).toFixed(2)}%` : '—'
  const days = (v: unknown) => v != null ? String(Math.round(Number(v))) : '—'
  const dateStr = (v: unknown) => v ? fmtDateOrMonth(String(v)) : '—'

  // Most conservative of Moody's/S&P/Fitch, wherever set on Static Data ->
  // Institutions — null means no agency has rated it at all (distinct from a
  // confirmed sub-investment-grade rating), shown as "Unrated" rather than
  // silently treated as safe.
  const ratingBadge = (rating: unknown, quality: unknown, investmentGrade: unknown) => {
    if (rating == null) return <span className="text-xs text-slate-400 italic">Unrated</span>
    const style = investmentGrade === true ? 'bg-green-50 text-green-700 border-green-200'
      : investmentGrade === false ? 'bg-red-50 text-red-600 border-red-200'
      : 'bg-slate-50 text-slate-500 border-slate-200'
    return (
      <span className={`text-xs px-1.5 py-0.5 rounded border font-semibold ${style}`}
        title={quality != null ? `${String(quality)}${investmentGrade === false ? ' — Non-Investment Grade' : ''}` : undefined}>
        {String(rating)}
      </span>
    )
  }

  // ── View toggle ───────────────────────────────────────────────────────────────
  const VIEW_LABELS: Record<string, string> = { actual: '📋 Actual', forecast: '🔮 Forecast', recommendations: '💡 Recommendations' }
  const ViewToggle = (
    <div className="flex gap-1 mb-4">
      {(['actual', 'forecast', 'recommendations'] as const).map(v => (
        <button key={v} onClick={() => setSavView(v)}
          className={`px-4 py-1.5 text-xs rounded-full font-medium border transition-colors ${savView === v ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
          {VIEW_LABELS[v]}
        </button>
      ))}
    </div>
  )

  // ── Forecast view ─────────────────────────────────────────────────────────────
  const FC_PERIOD_LABELS: Record<'eoy' | '6m' | '12m', string> = { eoy: 'Till EOY', '6m': 'Next 6 Months', '12m': 'Next 12 Months' }
  const FC_PERIOD_SHORT:  Record<'eoy' | '6m' | '12m', string> = { eoy: 'EOY', '6m': '6mo', '12m': '12mo' }
  if (savView === 'forecast') {
    return (
      <div className="space-y-4">
        {ViewToggle}
        <div className="flex gap-1.5">
          {(['eoy', '6m', '12m'] as const).map(p => (
            <button key={p} onClick={() => setFcPeriod(p)}
              className={`px-3 py-1.5 text-xs rounded border font-medium ${fcPeriod === p ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {FC_PERIOD_LABELS[p]}
            </button>
          ))}
        </div>
        {fcLoading ? <div className="flex justify-center py-12"><Spinner /></div>
          : !fcResult || !fcResult.by_account?.length ? (
            <p className="text-slate-400 text-sm py-8 text-center">No forecast data for this period — no savings account has a last real interest period to project from yet.</p>
          ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text={`Total projected interest ${fcPeriod === 'eoy' ? 'between now and the end of this year' : `over the ${fcPeriod === '6m' ? 'next 6 months' : 'next 12 months'}`}, compounding each account's current balance forward at its last real interest period's APY%.`}>Projected ({FC_PERIOD_SHORT[fcPeriod]})</Tooltip></p>
                <p className="text-xl font-bold text-green-600">{fmtEur(fcResult.summary.total_period_eur)}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text="Projected period total divided by the number of months in the period.">Monthly Average</Tooltip></p>
                <p className="text-xl font-bold">{fmtEur(fcResult.summary.total_monthly_eur)}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text="Number of savings accounts with a projected payment within this period.">Accounts</Tooltip></p>
                <p className="text-xl font-bold">{fcResult.summary.accounts_count}</p>
              </div>
              <div className="bg-slate-50 rounded-lg p-4 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text="Balance-weighted average of each account's last real interest period APY%, regardless of the period selected above.">Portfolio APY</Tooltip></p>
                <p className="text-xl font-bold">{fcResult.summary.portfolio_apy_pct.toFixed(2)}%</p>
              </div>
            </div>

            {fcResult.monthly_forecast.length > 0 && (
              <Plot
                data={[{ x: fcResult.monthly_forecast.map(m => m.month), y: fcResult.monthly_forecast.map(m => m.income_eur), type: 'bar', marker: { color: '#3b82f6' }, name: 'Projected' }]}
                layout={{
                  title: `Projected Monthly Interest Income (€) — ${FC_PERIOD_LABELS[fcPeriod]}`,
                  height: 320, margin: { t: 50, r: 20, b: 40, l: 60 },
                  yaxis: { title: 'Projected Income (€)' },
                  xaxis: { tickformat: '%b %Y', dtick: 'M1', type: 'date' as const },
                  ...plotLayout(isDark),
                }}
                config={{ displayModeBar: false }} style={{ width: '100%' }}
              />
            )}

            <WithCopy scrollKey="savings-accounts-1">
              <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                    <ColHeader label="Account" sortKey="accounts_name" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} tooltip="Savings account name." className="sticky left-0 bg-slate-50" />
                    <ColHeader label="Curr" sortKey="currency" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} tooltip="Account currency." />
                    <ColHeader label="Current Balance" sortKey="current_balance" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Current ledger balance — the principal this forecast compounds forward." />
                    <ColHeader label="APY %" sortKey="apy_pct" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Compound annualised rate from the account's last real interest period — the rate this forecast assumes going forward." />
                    <ColHeader label="Cadence (days)" sortKey="cadence_days" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Days between this account's last two interest payments — used as the assumed payment interval going forward." />
                    <ColHeader label={`Amt (${FC_PERIOD_SHORT[fcPeriod]})`} sortKey="period_forecast_eur" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Sum of projected interest payments landing within the selected period, compounding on the running balance." />
                    <ColHeader label="Projected Balance" sortKey="projected_balance_eur" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Current balance plus all projected interest payments through the end of the period." />
                    <ColHeader label="Next Payment" sortKey="next_payment_date" currentKey={fcSK} currentDir={fcSD} onSort={fcSort} align="right" tooltip="Projected date of the next interest payment, based on the account's historical cadence." />
                  </tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {fcSorted.map((r, i) => (
                      <tr key={i} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-medium sticky left-0 bg-white"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name)} type="Savings" /></td>
                        <td className="px-3 py-2 text-slate-500"><CurrencyLink code={r.currency} /></td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmtNum(Number(r.current_balance), 2)}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{pct(r.apy_pct)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-500 whitespace-nowrap">{days(r.cadence_days)}</td>
                        <td className="px-3 py-2 text-right tabular-nums font-semibold text-green-600 whitespace-nowrap">{fmtEur(Number(r.period_forecast_eur))}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmtNum(Number(r.projected_balance_eur), 2)}</td>
                        <td className="px-3 py-2 text-right text-slate-500 whitespace-nowrap">{dateStr(r.next_payment_date)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </WithCopy>
          </>
        )}
      </div>
    )
  }

  // ── Recommendations view ──────────────────────────────────────────────────────
  if (savView === 'recommendations') {
    return (
      <div className="space-y-4">
        {ViewToggle}
        <p className="text-xs text-slate-400">Ranks your own savings accounts and flags idle cash — there's no external market of savings accounts to recommend opening, only what you already have.</p>

        {recLoading ? <div className="flex justify-center py-12"><Spinner /></div>
          : !recResult || !recResult.ranking?.length ? (
            <p className="text-slate-400 text-sm py-8 text-center">No savings accounts with a last real interest period to rank yet.</p>
          ) : (
          <>
            <div>
              <h4 className="text-sm font-semibold text-slate-700 mb-2">Your Savings Accounts, Ranked by APY%</h4>
              <WithCopy scrollKey="savings-accounts-2">
                <div className="overflow-x-auto overflow-y-auto max-h-96">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                      <ColHeader label="Account" sortKey="accounts_name" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} tooltip="Savings account name." className="sticky left-0 bg-slate-50" />
                      <ColHeader label="Curr" sortKey="currency" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} tooltip="Account currency." />
                      <ColHeader label="Institution" sortKey="institution_name" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} tooltip="The bank this savings account is held at (Static Data → Accounts)." />
                      <ColHeader label="Rating" sortKey="investment_grade" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} tooltip="Most conservative of Moody's/S&P/Fitch set on that institution (Static Data → Institutions) — green if Investment Grade, red if not, 'Unrated' if no agency has rated it. Hover a rating for its full grade." />
                      <ColHeader label="Current Balance" sortKey="current_balance" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} align="right" tooltip="Current ledger balance." />
                      <ColHeader label="APY %" sortKey="apy_pct" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} align="right" tooltip="Compound annualised rate from the account's last real interest period." />
                      <ColHeader label="Ann. YOC %" sortKey="annual_yoc_pct" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} align="right" tooltip="Simple annualised Yield on Cost from the same last real interest period." />
                      <ColHeader label="Last Interest" sortKey="last_interest_date" currentKey={rankSK} currentDir={rankSD} onSort={rankSort} align="right" tooltip="Date of the most recent interest payment this ranking is based on." />
                    </tr></thead>
                    <tbody className="divide-y divide-slate-100">
                      {rankSorted.map((r, i) => (
                        <tr key={i} className={`hover:bg-slate-50 ${i === 0 ? 'bg-green-50' : ''}`}>
                          <td className={`px-3 py-2 font-medium whitespace-nowrap sticky left-0 ${i === 0 ? 'bg-green-50' : 'bg-white'}`}>{i === 0 && '🏆 '}<AccountLink id={r.accounts_id as number} name={String(r.accounts_name)} type="Savings" /></td>
                          <td className="px-3 py-2 text-slate-500"><CurrencyLink code={r.currency} /></td>
                          <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{r.institution_name != null ? String(r.institution_name) : '—'}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{ratingBadge(r.rating, r.rating_quality, r.investment_grade)}</td>
                          <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmtNum(Number(r.current_balance), 2)}</td>
                          <td className="px-3 py-2 text-right tabular-nums font-semibold whitespace-nowrap">{pct(r.apy_pct)}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-500 whitespace-nowrap">{pct(r.annual_yoc_pct)}</td>
                          <td className="px-3 py-2 text-right text-slate-500 whitespace-nowrap">{dateStr(r.last_interest_date)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </WithCopy>
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-sm font-semibold text-slate-700">Idle Cash Opportunities</h4>
                {recResult.idle_opportunities.length > 0 && (
                  <span className="text-xs text-slate-500">Total potential gain: <span className="font-semibold text-green-600">{fmtEur(recResult.total_potential_gain_eur)}/yr</span></span>
                )}
              </div>
              {recResult.idle_opportunities.length === 0 ? (
                <p className="text-slate-400 text-sm py-8 text-center">No material idle balances found in Cash/Checking accounts — nothing to redirect right now.</p>
              ) : (
                <WithCopy scrollKey="savings-accounts-3">
                  <div className="overflow-x-auto overflow-y-auto max-h-96">
                    <table className="w-full text-sm">
                      <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                        <ColHeader label="Idle In" sortKey="accounts_name" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} tooltip="Cash/Checking account currently holding the idle balance." className="sticky left-0 bg-slate-50" />
                        <ColHeader label="Type" sortKey="accounts_type" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} tooltip="Account type." />
                        <ColHeader label="Curr" sortKey="currency" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} tooltip="Account currency." />
                        <ColHeader label="Balance" sortKey="balance" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} align="right" tooltip="Current balance sitting idle, earning no structured interest." />
                        <ColHeader label="Move To" sortKey="target_accounts_name" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} tooltip="Your best-performing savings account in the same currency." />
                        <ColHeader label="Rating" sortKey="target_investment_grade" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} tooltip="Target institution's rating — see the Ranking table above for how it's derived. Weigh this against the yield below; a higher APY at a weaker or unrated institution isn't automatically the better move." />
                        <ColHeader label="Target APY %" sortKey="target_apy_pct" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} align="right" tooltip="That account's last real interest period APY%." />
                        <ColHeader label="Potential Gain/yr" sortKey="potential_annual_gain_eur" currentKey={idleSK} currentDir={idleSD} onSort={idleSort} align="right" tooltip="Estimated additional annual interest if this balance earned the target account's APY% instead of sitting idle." />
                      </tr></thead>
                      <tbody className="divide-y divide-slate-100">
                        {idleSorted.map((r, i) => (
                          <tr key={i} className="hover:bg-slate-50">
                            <td className="px-3 py-2 font-medium sticky left-0 bg-white"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name)} type={String(r.accounts_type)} /></td>
                            <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{String(r.accounts_type)}</td>
                            <td className="px-3 py-2 text-slate-500"><CurrencyLink code={r.currency} /></td>
                            <td className="px-3 py-2 text-right tabular-nums">{fmtNum(Number(r.balance), 2)}</td>
                            <td className="px-3 py-2 text-blue-700 whitespace-nowrap">→ <AccountLink id={r.target_accounts_id as number} name={String(r.target_accounts_name)} type="Savings" /></td>
                            <td className="px-3 py-2 whitespace-nowrap">{ratingBadge(r.target_rating, r.target_rating_quality, r.target_investment_grade)}</td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{pct(r.target_apy_pct)}</td>
                            <td className="px-3 py-2 text-right tabular-nums font-semibold text-green-600 whitespace-nowrap">{fmtEur(Number(r.potential_annual_gain_eur))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </WithCopy>
              )}
            </div>
          </>
        )}
      </div>
    )
  }

  // ── Actual view ───────────────────────────────────────────────────────────────
  if (isLoading) return <div className="space-y-4">{ViewToggle}<div className="flex justify-center py-12"><Spinner /></div></div>

  return (
    <div className="space-y-4">
      {ViewToggle}
      <div>
        <label className="text-xs text-slate-500 block mb-1"><Tooltip text="Time window for aggregating savings interest income. Custom lets you pick any date range.">Period:</Tooltip></label>
        <div className="flex flex-wrap gap-1.5">
          {DIV_PERIODS.map(p => (
            <button key={p} onClick={() => setPeriod(p)}
              className={`px-3 py-1.5 text-xs rounded border font-medium ${period === p ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {p}
            </button>
          ))}
        </div>
        {period === 'Custom' && (
          <div className="flex items-center gap-2 mt-2">
            <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={customFrom} onChange={e => setCustomFrom(e.target.value)} />
            <span className="text-slate-400 text-xs">to</span>
            <DateInput type="date" className="rounded border border-slate-300 px-2 py-1 text-xs" value={customTo} onChange={e => setCustomTo(e.target.value)} />
          </div>
        )}
      </div>

      {!result || !result.detail.length ? (
        <p className="text-slate-400 text-sm py-8 text-center">No savings interest found for the selected period.</p>
      ) : (
        <>
          <div className="bg-slate-50 rounded-lg p-3 text-xs text-slate-500">
            <strong>Principal</strong> = non-interest cash inflows within the selected period (deposits/transfers in, excluding interest). <strong>Total Interest</strong> = interest received within the selected period. <strong>Ann. YOC%</strong> = annualised interest ÷ time-weighted average balance over the period × 100. <strong>APY%</strong> = (1 + interest/avg balance) ^ (365/period days) − 1, the compound annualised rate implied by actual interest earned over the period.
          </div>

          <h4 className="text-sm font-semibold text-slate-700">Interest by Account — {result.period_label}</h4>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Total interest received across all savings accounts in the selected period.">Total ({result.period_label})</Tooltip></p><p className="text-xl font-bold text-green-700">{fmtEur(Number(result.summary.total_interest_eur ?? 0))}</p></div>
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Total interest for the selected period divided by the number of calendar months it spans. All Time counts from the first interest.">Monthly Average</Tooltip></p><p className="text-xl font-bold">{fmtEur(Number(result.summary.avg_monthly_interest_eur ?? 0))}</p></div>
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Number of savings accounts with principal or interest activity in the selected period.">Accounts</Tooltip></p><p className="text-xl font-bold">{Number(result.summary.savings_accounts_count ?? 0)}</p></div>
            <div className="bg-slate-50 rounded-lg p-4 text-center"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Average Annual Percentage Yield across accounts for the selected period.">Avg APY</Tooltip></p><p className="text-xl font-bold">{pct(result.summary.avg_apy_pct)}</p></div>
          </div>

          {result.monthly.length > 0 && (
            <Plot
              data={[{
                x: result.monthly.map(m => m.month),
                y: result.monthly.map(m => m.income_eur),
                type: 'bar', marker: { color: '#2ecc71' },
              }]}
              layout={{
                title: `Monthly Interest Income (€) — ${result.period_label}`,
                height: 320, margin: { t: 50, r: 20, b: 40, l: 60 },
                yaxis: { title: 'Income (€)' },
                xaxis: { tickformat: '%b %Y', dtick: 'M1', type: 'date' as const },
                ...plotLayout(isDark),
              }}
              config={{ displayModeBar: false }} style={{ width: '100%' }}
            />
          )}

          <div>
            <h4 className="text-sm font-semibold text-slate-700 mb-2">Detail — {result.period_label}</h4>
            <WithCopy scrollKey="savings-accounts-4">
              <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
                <table className="w-full text-[13px] md:table-fixed md:min-w-[62rem] md:[&_th]:!whitespace-normal [&_th]:align-bottom md:[&_th_button]:!whitespace-normal [&_th.text-right_button]:text-right [&_th.text-left_button]:text-left">
                  <colgroup className="hidden md:table-column-group"><col style={{ width: '14%' }} /><col style={{ width: '6%' }} /><col style={{ width: '5%' }} /><col span={8} style={{ width: '9.375%' }} /></colgroup>
                  <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                    <ColHeader label="Account" sortKey="accounts_name" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} tooltip="Savings account name." className="sticky left-0 bg-slate-50" />
                    <ColHeader label="Type" sortKey="accounts_type" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} tooltip="Account type." />
                    <ColHeader label="Curr" sortKey="currency" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} tooltip="Account currency." />
                    <ColHeader label="Principal" sortKey="principal" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} align="right" tooltip="Non-interest cash inflows within the selected period." />
                    <ColHeader label="Total Interest" sortKey="total_interest" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} align="right" tooltip="Interest received within the selected period." />
                    <ColHeader label="Avg Balance" sortKey="avg_balance" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} align="right" tooltip="Time-weighted average balance during the selected period — the base the yield figures below are computed against." />
                    <ColHeader label="Current Balance" sortKey="current_balance" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} align="right" tooltip="Today's ledger balance (not scoped to the period)." />
                    <ColHeader label="Ann. YOC%" sortKey="annual_yoc_pct" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} align="right" tooltip="Annualised Yield on Cost for the period: annualised interest ÷ average balance × 100." />
                    <ColHeader label="APY%" sortKey="apy_pct" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} align="right" tooltip="Compound annualised rate for the period." />
                    <ColHeader label="Days" sortKey="holding_days" currentKey={detailSK} currentDir={detailSD} onSort={detailSort} align="right" tooltip="Number of days in the selected period. All Time counts from the account's first transaction, to its last one if it is now empty." />
                    <th className="hidden md:table-cell" />
                  </tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {detailSorted.map((r, i) => (
                      <tr key={i} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-medium sticky left-0 bg-white"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name)} type={String(r.accounts_type)} /></td>
                        <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{String(r.accounts_type)}</td>
                        <td className="px-3 py-2 text-slate-500"><CurrencyLink code={r.currency} /></td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmtNum(Number(r.principal ?? 0), 2)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-green-700 whitespace-nowrap">{fmtNum(Number(r.total_interest ?? 0), 2)}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmtNum(Number(r.avg_balance ?? 0), 2)}</td>
                        <td className="px-3 py-2 text-right tabular-nums font-semibold whitespace-nowrap">{fmtNum(Number(r.current_balance ?? 0), 2)}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{pct(r.annual_yoc_pct)}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{pct(r.apy_pct)}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{days(r.holding_days)}</td>
                        <td className="hidden md:table-cell" />
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </WithCopy>
          </div>
        </>
      )}

      <div>
        <h4 className="text-sm font-semibold text-slate-700 mb-2">Detail for Last Interest Period</h4>
        <WithCopy scrollKey="savings-accounts-5">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
            <table className="w-full text-[13px] md:table-fixed md:min-w-[62rem] md:[&_th]:!whitespace-normal [&_th]:align-bottom md:[&_th_button]:!whitespace-normal [&_th.text-right_button]:text-right [&_th.text-left_button]:text-left">
                  <colgroup className="hidden md:table-column-group"><col style={{ width: '14%' }} /><col style={{ width: '6%' }} /><col style={{ width: '5%' }} /><col span={8} style={{ width: '9.375%' }} /></colgroup>
              <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 [&_th]:font-semibold">
                <th className="px-3 py-2 text-left sticky left-0 bg-slate-50"><Tooltip text="Savings account name.">Account</Tooltip></th>
                <th className="px-3 py-2 text-left"><Tooltip text="Account type.">Type</Tooltip></th>
                <th className="px-3 py-2 text-left"><Tooltip text="Account currency.">Curr</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Average principal balance during the last interest period.">Avg Principal</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Total interest received in the most recent interest period.">Last Interest</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Last period's interest extrapolated to a full year.">Annual Interest (cash)</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Annual Yield on Cost for the last period: interest ÷ average principal × 100.">Annual YOC%</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Compound annualised rate for the last period — (1 + interest/principal)^(365/days) − 1. This is what Forecast projects forward.">APY%</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Number of days in the last interest period.">Holding Days</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Start date of the last interest period.">Period Start</Tooltip></th>
                <th className="px-3 py-2 text-right"><Tooltip text="Date when the last interest payment was credited.">Last Interest Date</Tooltip></th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {(result?.detail_last ?? []).map((r, i) => (
                  <tr key={i} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-medium sticky left-0 bg-white"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name)} type={String(r.accounts_type)} /></td>
                    <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{String(r.accounts_type)}</td>
                    <td className="px-3 py-2 text-slate-500 whitespace-nowrap"><CurrencyLink code={r.currency} /></td>
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{r.avg_principal_last != null ? fmtNum(Number(r.avg_principal_last), 2) : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-green-700 whitespace-nowrap">{r.last_interest_sum != null ? fmtNum(Number(r.last_interest_sum), 2) : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{r.annual_interest_cash_last != null ? fmtNum(Number(r.annual_interest_cash_last), 2) : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{pct(r.annual_yoc_pct_last)}</td>
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{pct(r.apy_pct_last)}</td>
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{days(r.holding_days_last)}</td>
                    <td className="px-3 py-2 text-right text-slate-500 whitespace-nowrap">{dateStr(r.period_start_date)}</td>
                    <td className="px-3 py-2 text-right text-slate-500 whitespace-nowrap">{dateStr(r.last_interest_date)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </WithCopy>
      </div>
    </div>
  )
}

// A year typed into a filter: applied (and the report recalculated) only once it is a whole year — four digits — or
// cleared, or on Enter / leaving the field; not on every keystroke. 0 = not set.
function YearInput({ value, onChange, className, placeholder }: { value: number; onChange: (y: number) => void; className?: string; placeholder?: string }) {
  const [text, setText] = useState(value ? String(value) : '')
  const [prev, setPrev] = useState(value)
  if (prev !== value) { setPrev(value); setText(value ? String(value) : '') }
  const commit = (t: string) => {
    const y = t.trim() === '' ? 0 : Number(t)
    if (y === 0 || (Number.isInteger(y) && y >= 1900 && y <= 2200)) { if (y !== value) onChange(y) }
    else setText(value ? String(value) : '')
  }
  return (
    <Input type="number" className={className} value={text} placeholder={placeholder} min={1900} max={2200}
      onChange={e => { const t = e.target.value; setText(t); if (t === '' || /^\d{4}$/.test(t)) commit(t) }}
      onBlur={() => commit(text)}
      onKeyDown={e => { if (e.key === 'Enter') commit(text) }} />
  )
}

function BondScheduleTab({ accountIds }: { accountIds?: number[] }) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const { data = [], isLoading } = useQuery({ queryKey: ['bond-schedule', accountIds ?? null], queryFn: () => getBondSchedule(accountIds), refetchInterval: liveRefetchMs })
  const rows = data as Row[]
  const { sorted: bondSorted, sortKey: bondSK, sortDir: bondSD, toggleSort: bondSort } = useSortTablePersisted(rows, 'bond-schedule-sort', 'days_to_maturity', 'asc')
  const { data: income } = useQuery({ queryKey: ['bond-income', accountIds ?? null], queryFn: () => getBondIncome(accountIds) })
  const [selBond, setSelBond] = useState<number | null>(null)
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  if (!rows.length && !income?.quarters.length) return <p className="text-slate-400 text-sm py-8 text-center">No bond holdings found.</p>

  const totalFace = rows.reduce((s, r) => s + Number(r.total_face_eur ?? 0), 0)
  const totalCoupon = rows.reduce((s, r) => s + Number(r.annual_coupon_eur ?? 0), 0)
  const maturingIn12m = rows.filter(r => r.days_to_maturity != null && Number(r.days_to_maturity) <= 365).length
  // What the bonds held now actually pay in the next 12 months (coupons, and T-bill discounts at maturity) — no rollover assumed.
  const in12m = daysAgoLocal(-365)
  const scheduled12m = (income?.projected ?? []).filter(p => p.kind === 'coupon' && p.date <= in12m).reduce((s, p) => s + p.amount_eur, 0)

  const chartData = rows.filter(r => r.maturity_date).map(r => ({
    x: String(r.maturity_date),
    y: Number(r.total_face_eur ?? 0),
    name: String(r.securities_name),
  }))

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="bg-slate-50 rounded-lg p-4 text-center flex flex-col justify-between"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Sum of face (par) values across all held bonds, converted to EUR. This is the amount you will receive back at maturity for each bond.">Total Face Value (EUR)</Tooltip></p><p className="text-xl font-bold">{fmtEur(totalFace)}</p></div>
        <div className="bg-slate-50 rounded-lg p-4 text-center flex flex-col justify-between"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Income over a full year at current rates: the coupons at their stated rates, and for T-bills and zero-coupon bonds the yield on their face value. For a bill that matures within the year this assumes you roll it over at the same yield; Scheduled Income shows what the bonds you hold actually pay.">Annual Coupon Income (EUR)</Tooltip></p><p className="text-xl font-bold text-green-700">{fmtEur(totalCoupon)}</p></div>
        <div className="bg-slate-50 rounded-lg p-4 text-center flex flex-col justify-between"><p className="text-xs text-slate-500 mb-1"><Tooltip text="What the bonds you hold now pay in the next 12 months: their coupons due in that time, and for T-bills and zero-coupon bonds that mature in it the discount they pay (face value less what they cost). No rollover is assumed, so it is less than Annual Coupon Income when bills mature within the year.">Scheduled, next 12 months (EUR)</Tooltip></p><p className="text-xl font-bold text-green-700">{fmtEur(scheduled12m)}</p></div>
        <div className="bg-slate-50 rounded-lg p-4 text-center flex flex-col justify-between"><p className="text-xs text-slate-500 mb-1"><Tooltip text="Number of bond positions maturing within the next 12 months — these will return face value and stop paying coupons.">Maturing in 12 months</Tooltip></p><p className="text-xl font-bold text-amber-600">{maturingIn12m}</p></div>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div>
          <p className="text-sm font-semibold"><Tooltip text="Bond interest received each quarter — from the bonds you hold now and from bonds you have sold or that have matured — and the coupons still to come from the bonds you hold, worked out from their coupon rate, frequency and maturity. A T-bill or zero-coupon bond pays its income as the discount: what it is repaid at maturity less what it cost, counted in the quarter it matures. Received amounts at the exchange rate of their day, projected ones at today's.">Income by quarter</Tooltip></p>
          {income && income.quarters.length ? (
            <Plot
              data={[
                { type: 'bar', name: 'Received', x: income.quarters.map(q => q.quarter), y: income.quarters.map(q => q.held_eur), marker: { color: '#1d4ed8' }, hovertemplate: '%{x}<br>Received: €%{y:,.0f}<extra></extra>' },
                { type: 'bar', name: 'Received — bonds no longer held', x: income.quarters.map(q => q.quarter), y: income.quarters.map(q => q.prior_eur), marker: { color: '#93c5fd' }, hovertemplate: '%{x}<br>No longer held: €%{y:,.0f}<extra></extra>' },
                { type: 'bar', name: 'Projected income', x: income.quarters.map(q => q.quarter), y: income.quarters.map(q => q.projected_eur), marker: { color: '#16a34a' }, hovertemplate: '%{x}<br>Projected: €%{y:,.0f}<extra></extra>' },
              ]}
              layout={{ barmode: 'stack' as const, height: 300, margin: { t: 10, b: 60, l: 60, r: 10 }, xaxis: { type: 'category' as const }, yaxis: { tickprefix: '€', tickformat: ',.0f' }, legend: { orientation: 'h' as const, y: -0.25 }, ...plotLayout(isDark) }}
              config={{ displayModeBar: false }} style={{ width: '100%' }}
            />
          ) : <p className="text-xs text-slate-400 py-8 text-center">No bond interest recorded yet.</p>}
        </div>
        <div>
          <p className="text-sm font-semibold"><Tooltip text="The face value of the bonds you hold that is still outstanding, stepping down as each one matures and is repaid. The bars mark each maturity.">Face value outstanding</Tooltip></p>
          <Plot
            data={[
              { type: 'scatter', mode: 'lines', name: 'Outstanding', line: { shape: 'hv', color: '#0891b2' }, fill: 'tozeroy', fillcolor: 'rgba(8,145,178,0.25)',
                x: (income?.outstanding ?? []).map(o => o.date), y: (income?.outstanding ?? []).map(o => o.face_eur), hovertemplate: 'From %{x}<br>€%{y:,.0f} outstanding<extra></extra>' },
              { type: 'bar', name: 'Matures', x: chartData.map(d => d.x), y: chartData.map(d => d.y), text: chartData.map(d => d.name), hovertemplate: '%{text}<br>%{x}<br>€%{y:,.0f} repaid<extra></extra>', marker: { color: '#3b82f6' }, width: 1000 * 3600 * 24 * 6 },
            ]}
            layout={{ height: 300, margin: { t: 10, b: 60, l: 70, r: 10 }, yaxis: { tickprefix: '€', tickformat: ',.0f' }, legend: { orientation: 'h' as const, y: -0.25 }, ...plotLayout(isDark) }}
            config={{ displayModeBar: false }} style={{ width: '100%' }}
          />
        </div>
      </div>
      <WithCopy scrollKey="bond-schedule">
        <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
              <ColHeader label="Security" sortKey="securities_name" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} tooltip="Bond security name." />
              <ColHeader label="Qty" sortKey="quantity" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Number of units held." />
              <ColHeader label="Face Value" sortKey="face_value" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Par (face) value per unit — the amount repaid at maturity per bond." />
              <ColHeader label="Total Face (EUR)" sortKey="total_face_eur" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Total par value of your position (quantity × face value), converted to EUR." />
              <ColHeader label="Coupon %" sortKey="coupon_rate" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Annual coupon rate stated on the bond, as a percentage of face value." />
              <ColHeader label="Frequency" sortKey="coupon_frequency" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="How often coupon payments are made — annual, semi-annual, quarterly, or monthly." />
              <ColHeader label="Next Coupon (EUR)" sortKey="next_coupon_eur" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Estimated next coupon payment in EUR based on your quantity and coupon rate. For a T-bill or zero-coupon bond: the discount it pays at maturity (face value less what it cost)." />
              <ColHeader label="Annual Coupon (EUR)" sortKey="annual_coupon_eur" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Total expected coupon income from this bond over a full year. For a T-bill or zero-coupon bond: its yield on face value for a year." />
              <ColHeader label="Maturity" sortKey="maturity_date" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Date when the bond matures and face value is repaid." />
              <ColHeader label="Days Left" sortKey="days_to_maturity" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Calendar days remaining until maturity. Highlighted amber when under 365 days." />
              <ColHeader label="Ccy" sortKey="currency" currentKey={bondSK} currentDir={bondSD} onSort={bondSort} align="right" tooltip="Currency the bond is denominated in." />
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {bondSorted.map((r, i) => (
                <tr key={i} onClick={() => setSelBond(selBond === Number(r.securities_id) ? null : Number(r.securities_id))}
                  className={`cursor-pointer ${selBond === Number(r.securities_id) ? 'bg-blue-50' : 'hover:bg-slate-50'}`} title="Show this bond's transactions and payments to come">
                  <td className="px-3 py-2 font-medium"><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink></td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtNum(Number(r.quantity), 4)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtNum(Number(r.face_value ?? 0), 2)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtEur(Number(r.total_face_eur ?? 0))}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.coupon_rate != null ? `${Number(r.coupon_rate).toFixed(2)}%` : '—'}</td>
                  <td className="px-3 py-2 text-right">{String(r.coupon_frequency ?? '—')}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-green-700">{fmtEur(Number(r.next_coupon_eur ?? 0))}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-green-700">{fmtEur(Number(r.annual_coupon_eur ?? 0))}</td>
                  <td className="px-3 py-2 text-right">{r.maturity_date ? fmtDateOrMonth(String(r.maturity_date)) : '—'}</td>
                  <td className={`px-3 py-2 text-right tabular-nums ${Number(r.days_to_maturity ?? 999) <= 365 ? 'text-amber-600 font-semibold' : ''}`}>{r.days_to_maturity != null ? Number(r.days_to_maturity) : '—'}</td>
                  <td className="px-3 py-2 text-right text-slate-400"><CurrencyLink code={r.currency} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </WithCopy>
      {selBond != null && income && <BondActivity income={income} securitiesId={selBond} name={String(rows.find(r => Number(r.securities_id) === selBond)?.securities_name ?? '')} />}
    </div>
  )
}

// Under the bond table: the selected bond's transactions and the coupons and redemption still to come.
function BondActivity({ income, securitiesId, name }: { income: BondIncome; securitiesId: number; name: string }) {
  const past = income.transactions[String(securitiesId)] ?? []
  const next = income.projected.filter(p => p.securities_id === securitiesId)
  const rows = [
    ...past.map(t => ({ date: t.date, what: t.action, amount: t.amount, ccy: '', note: [t.account, t.quantity != null && t.quantity !== 0 ? `${fmtNum(t.quantity, 4)} units` : '', t.description].filter(Boolean).join(' · '), future: false })),
    ...next.map(p => ({ date: p.date, what: p.kind === 'coupon' ? 'Coupon (expected)' : 'Redemption (expected)', amount: p.amount, ccy: p.currency, note: '', future: true })),
  ].sort((a, b) => a.date.localeCompare(b.date))
  return (
    <div className="border border-slate-200 rounded-lg">
      <p className="text-sm font-semibold px-3 py-2 border-b border-slate-100">{name} <span className="text-xs font-normal text-slate-400">{past.length} transaction{past.length === 1 ? '' : 's'} · {next.length} payment{next.length === 1 ? '' : 's'} to come</span></p>
      <div className="max-h-72 overflow-y-auto">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-slate-50 text-slate-500"><tr><th className="text-left px-3 py-1.5">Date</th><th className="text-left px-3 py-1.5">Transaction</th><th className="text-right px-3 py-1.5">Amount</th><th className="text-left px-3 py-1.5">Details</th></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r, i) => (
              <tr key={i} className={r.future ? 'text-green-700' : ''}>
                <td className="px-3 py-1 tabular-nums">{fmtDate(r.date)}</td>
                <td className="px-3 py-1">{r.what}</td>
                <td className="px-3 py-1 text-right tabular-nums">{r.amount != null ? `${fmtNum(r.amount, 2)}${r.ccy ? ` ${r.ccy}` : ''}` : '—'}</td>
                <td className="px-3 py-1 text-slate-500">{r.note}</td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={4} className="px-3 py-4 text-center text-slate-400">Nothing recorded.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// Distinct colors for each comparison line — cycles if there are more comparisons than
// colors. Blue is reserved for the Portfolio line itself, so it's excluded here.
const BENCHMARK_PALETTE = ['#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#ec4899', '#84cc16', '#0ea5e9', '#f97316']

type BenchmarkTarget = { type: 'index' | 'account'; id: number }

// baseSecuritiesId/baseLabel switch the base line from the account-weighted portfolio
// to a single security's own price history (Security Detail's own Benchmark tab) —
// accountIds is ignored in that mode, and the comparison-securities picker also offers
// ETFs/ETCs (not just Market Indexes), excluding the base security itself.
// Under a Benchmark card in Total return mode: how many distributions were added back to that line.
const distNote = (n?: number | null) => n == null ? '' : n === 0 ? 'no distributions in the data' : `incl. ${n} distribution${n === 1 ? '' : 's'}`

export function BenchmarkTab({ accountIds, keyPrefix = 'bench', defaultYtd = false, baseSecuritiesId, baseLabel }: {
  accountIds?: number[]; keyPrefix?: string; defaultYtd?: boolean
  baseSecuritiesId?: number; baseLabel?: string
}) {
  const { isDark } = useTheme()
  const liveRefetchMs = useLiveRefetchInterval()
  const candidateTypes = baseSecuritiesId ? ['Market Index', 'ETF'] : ['Market Index']
  const { data: candidates = [], isSuccess: candidatesLoaded } = useQuery({
    queryKey: ['benchmark-candidates', candidateTypes, baseSecuritiesId],
    queryFn: () => getBenchmarkCandidates(candidateTypes, baseSecuritiesId),
  })
  const { data: allAccounts = [], isSuccess: accountsLoaded } = useQuery({ queryKey: ['allAccountsForPreset'], queryFn: () => getAccounts() })
  const [targets, setTargets] = usePersist<BenchmarkTarget[]>(`${keyPrefix}_targets`, [])
  const [lookback, setLookback] = usePersist(`${keyPrefix}_lookback`, 365)
  const [ytd, setYtd] = usePersist(`${keyPrefix}_ytd`, defaultYtd)
  const [resample, setResample] = usePersist(`${keyPrefix}_resample`, 'Daily')
  const [totalReturn, setTotalReturn] = usePersist(`${keyPrefix}_total_return`, false)
  const cands = candidates as Row[]
  const otherAccounts = (allAccounts as Row[])
    .filter(a => INV_ACCOUNT_TYPES.includes(String(a.type)))
    .filter(a => a.is_active !== false && a.is_active !== 0 && a.is_active !== 'false')
    .map(a => ({ id: Number(a.id), name: String(a.name ?? '') }))
    .filter(a => !accountIds || !accountIds.includes(a.id))
    .sort((a, b) => a.name.localeCompare(b.name))

  // Never show a fully empty chart: if nothing's been explicitly picked yet (or
  // everything was removed), fall back to the first available market index — the same
  // "always something selected" behavior as before this supported multiple comparisons.
  const effectiveTargets: BenchmarkTarget[] = targets.length > 0
    ? targets
    : (cands[0] ? [{ type: 'index', id: Number(cands[0].id) }] : [])

  // Drop saved comparisons that no longer resolve — a security deleted, retyped away
  // from Market Index/ETF, or left without enough price history, or an account since
  // deleted/deactivated. Otherwise they linger as a bare "Security 317" / "Account 12"
  // chip that plots nothing. Waits for both lists to load so a slow fetch never prunes.
  useEffect(() => {
    if (!candidatesLoaded || !accountsLoaded || targets.length === 0) return
    const valid = targets.filter(t => t.type === 'account'
      ? otherAccounts.some(a => a.id === t.id)
      : cands.some(c => Number(c.id) === t.id))
    if (valid.length !== targets.length) setTargets(valid)
  }, [candidatesLoaded, accountsLoaded, targets, cands, otherAccounts, setTargets])

  const labelFor = (t: BenchmarkTarget) => t.type === 'account'
    ? (otherAccounts.find(a => a.id === t.id)?.name ?? `Account ${t.id}`)
    : (cands.find(c => Number(c.id) === t.id)?.name as string ?? `Security ${t.id}`)

  const availableIndexes = cands.filter(c => !effectiveTargets.some(t => t.type === 'index' && t.id === Number(c.id)))
  const availableAccounts = otherAccounts.filter(a => !effectiveTargets.some(t => t.type === 'account' && t.id === a.id))

  const addTarget = (value: string) => {
    if (!value) return
    const [type, idStr] = value.split(':')
    setTargets([...effectiveTargets, { type: type as 'index' | 'account', id: Number(idStr) }])
  }
  const removeTarget = (i: number) => setTargets(effectiveTargets.filter((_, idx) => idx !== i))

  const benchmarkIds = effectiveTargets.filter(t => t.type === 'index').map(t => t.id)
  const compareAccountIds = effectiveTargets.filter(t => t.type === 'account').map(t => t.id)

  const { data, isLoading } = useQuery({
    queryKey: ['benchmark', benchmarkIds, compareAccountIds, lookback, ytd, accountIds, resample, baseSecuritiesId, totalReturn],
    queryFn: () => getBenchmark(benchmarkIds, compareAccountIds, lookback, accountIds, resample, ytd, baseSecuritiesId, totalReturn),
    enabled: effectiveTargets.length > 0,
    refetchInterval: liveRefetchMs,
  })
  const result = data as { base_label: string; series: { key: string; label: string; type: 'index' | 'account'; first_date?: string | null; distributions?: number | null }[]; rows: Record<string, unknown>[]; total_return?: boolean; base_distributions?: number | null; from_date?: string; requested_from?: string; limited_by?: string | null } | undefined
  const series = result?.series ?? []
  const rows = result?.rows ?? []
  const portLabel = result?.base_label ?? baseLabel ?? 'Portfolio'

  const pctReturn = (v: unknown) => v != null ? (Number(v) / 100 - 1) * 100 : null
  const lastReturn = (key: string): number | null => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = pctReturn(rows[i][key])
      if (r != null) return r
    }
    return null
  }
  const portReturn = rows.length ? pctReturn(rows[rows.length - 1].portfolio) : null

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          <label className="text-xs text-slate-500"><Tooltip text="Compare against any number of market indexes/securities and/or other accounts' own holdings-weighted performance, all plotted together.">Compare vs</Tooltip></label>
          {effectiveTargets.map((t, i) => (
            <span key={`${t.type}-${t.id}`} className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-full text-xs bg-slate-100 text-slate-700">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: BENCHMARK_PALETTE[i % BENCHMARK_PALETTE.length] }} />
              {labelFor(t)}
              <button onClick={() => removeTarget(i)} className="p-0.5 rounded-full hover:bg-slate-200 hover:text-red-600"><X size={11} /></button>
            </span>
          ))}
          {(availableIndexes.length > 0 || availableAccounts.length > 0) && (
            <select className="max-w-full rounded border border-slate-300 px-2 py-1 text-xs bg-white text-slate-500"
              value="" onChange={e => addTarget(e.target.value)}>
              <option value="">+ Add comparison…</option>
              {availableIndexes.filter(c => c.type !== 'ETF').length > 0 && (
                <optgroup label="Market Indexes">
                  {availableIndexes.filter(c => c.type !== 'ETF').map(c => <option key={`index:${c.id}`} value={`index:${c.id}`}>{String(c.name)}{c.ticker ? ` (${c.ticker})` : ''}</option>)}
                </optgroup>
              )}
              {availableIndexes.filter(c => c.type === 'ETF').length > 0 && (
                <optgroup label="ETFs / ETCs">
                  {availableIndexes.filter(c => c.type === 'ETF').map(c => <option key={`index:${c.id}`} value={`index:${c.id}`}>{String(c.name)}{c.ticker ? ` (${c.ticker})` : ''}</option>)}
                </optgroup>
              )}
              {availableAccounts.length > 0 && (
                <optgroup label="Accounts">
                  {availableAccounts.map(a => <option key={`account:${a.id}`} value={`account:${a.id}`}>{a.name}</option>)}
                </optgroup>
              )}
            </select>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs text-slate-500"><Tooltip text="Lookback window: YTD = since Jan 1 this year, 3M = 91 days, 6M = 182, 1Y = 365, 2Y = 730, 3Y = 1095, 5Y = 1825, 10Y = 3650, All = full available history. All series are indexed to 100 at the start date.">Lookback</Tooltip></label>
          <button onClick={() => setYtd(true)}
            className={`px-2 py-1 text-xs rounded border ${ytd ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
            YTD
          </button>
          {([91, 182, 365, 730, 1095, 1825, 3650, 36500] as const).map(d => (
            <button key={d} onClick={() => { setYtd(false); setLookback(d) }}
              className={`px-2 py-1 text-xs rounded border ${!ytd && lookback === d ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {d === 91 ? '3M' : d === 182 ? '6M' : d === 365 ? '1Y' : d === 730 ? '2Y' : d === 1095 ? '3Y' : d === 1825 ? '5Y' : d === 3650 ? '10Y' : 'All'}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
          <input type="checkbox" className="rounded" checked={totalReturn} onChange={e => setTotalReturn(e.target.checked)} />
          <Tooltip text="Adds the distributions back, from the Dividends data (each security's Dividends tab): every amount per share is added to the price on its ex-date and reinvested there, for every line — the securities and the accounts. Use it to compare a distributing fund with an accumulating one, or with an index, on the same footing; without it a distributing fund looks worse by roughly its yield each year. A market index has no distributions in the data, so it stays as it is (a price index). Only as good as the Dividends data: a distribution missing there is missing here, and a price series that already includes its distributions would be counted twice.">Total return</Tooltip>
        </label>
        <div className="flex items-center gap-2">
          <label className="text-xs text-slate-500"><Tooltip text="Frequency at which data points are plotted. Daily shows every trading day; Weekly/Monthly reduce noise and improve readability for long windows.">Resample</Tooltip></label>
          <select className="rounded border border-slate-300 px-2 py-1 text-sm" value={resample} onChange={e => setResample(e.target.value)}>
            <option value="Daily">Daily</option>
            <option value="Weekly">Weekly</option>
            <option value="Monthly">Monthly</option>
          </select>
        </div>
      </div>
      {result?.limited_by && result.from_date && (
        <Notice>
          All lines start on <strong>{fmtDateOrMonth(result.from_date)}</strong>, not {fmtDateOrMonth(result.requested_from)}: <strong>{result.limited_by}</strong> has no prices before then, so every line is
          indexed to 100 on that day and the returns below cover the same period. Choose a shorter lookback, or remove that line, to see the earlier history of the others.
        </Notice>
      )}
      {portReturn != null && (
        <div className="flex flex-wrap gap-3">
          <div className="bg-slate-50 rounded-lg p-4 text-center min-w-[160px] flex-1">
            <p className="text-xs text-slate-500 mb-1"><Tooltip text={baseSecuritiesId ? `${portLabel}'s own total return over the selected period (indexed: end value ÷ start value − 1).` : "Portfolio's total return over the selected period (indexed: end value ÷ start value − 1). Value-weighted by current holdings."}>{portLabel} Return</Tooltip></p>
            <p className={`text-xl font-bold ${portReturn >= 0 ? 'text-green-700' : 'text-red-600'}`}>{portReturn >= 0 ? '+' : ''}{portReturn.toFixed(2)}%</p>
            {result?.total_return && <p className="text-[10px] text-slate-400 mt-0.5">{distNote(result.base_distributions)}</p>}
          </div>
          {series.map((s, i) => {
            const r = lastReturn(s.key)
            return (
              <div key={s.key} className="bg-slate-50 rounded-lg p-4 text-center min-w-[160px] flex-1">
                <p className="text-xs text-slate-500 mb-1 flex items-center justify-center gap-1.5">
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ background: BENCHMARK_PALETTE[i % BENCHMARK_PALETTE.length] }} />
                  <Tooltip text={s.type === 'account' ? "This account's own total return over the same period, indexed to the same start date." : `This benchmark's total return over the same period, indexed to the same start date as ${portLabel}.`}>{s.label} Return</Tooltip>
                </p>
                <p className={`text-xl font-bold ${r == null ? 'text-slate-400' : r >= 0 ? 'text-green-700' : 'text-red-600'}`}>{r != null ? `${r >= 0 ? '+' : ''}${r.toFixed(2)}%` : '—'}</p>
                {result?.total_return && <p className="text-[10px] text-slate-400 mt-0.5">{distNote(s.distributions)}</p>}
              </div>
            )
          })}
        </div>
      )}
      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div> : rows.length > 0 && (
        <Plot
          data={[
            { x: rows.map(r => r.date), y: rows.map(r => r.portfolio), name: portLabel, type: 'scatter', mode: 'lines', line: { color: '#3b82f6', width: 2 } },
            ...series.map((s, i) => ({
              x: rows.map(r => r.date), y: rows.map(r => r[s.key]), name: s.label,
              type: 'scatter' as const, mode: 'lines' as const,
              line: { color: BENCHMARK_PALETTE[i % BENCHMARK_PALETTE.length], width: 2, dash: 'dot' as const },
            })),
          ]}
          layout={{ height: 380, yaxis: { title: result?.total_return ? 'Total return, indexed (100 = start)' : 'Indexed (100 = start)', tickformat: '.1f' }, xaxis: { title: '' }, legend: { orientation: 'h', y: -0.2 }, margin: { t: 20, b: 60, l: 70, r: 20 }, ...plotLayout(isDark) }}
          config={{ displayModeBar: false }} style={{ width: '100%' }}
        />
      )}
    </div>
  )
}

function CorrelationTab({ accountIds }: { accountIds?: number[] }) {
  const liveRefetchMs = useLiveRefetchInterval()
  // The window is in calendar days (the backend's price query is). It used to be saved as 60 / 126 / 252 / 504 "trading days", which the backend
  // read as calendar days — a "1Y" window was really 252 days; a saved old value is read as the calendar window its label promised.
  const [lookbackRaw, setLookback] = usePersist('corr_lookback', 365)
  const lookback = ({ 60: 91, 126: 182, 252: 365, 504: 730 } as Record<number, number>)[lookbackRaw] ?? lookbackRaw
  const lb = lookbackDaysOf(lookback)
  const [maxH, setMaxH] = usePersist('corr_max', 20)

  const { data, isLoading } = useQuery({
    queryKey: ['correlation', lb, maxH, accountIds],
    queryFn: () => getCorrelation(lb, maxH, accountIds),
    refetchInterval: liveRefetchMs,
  })
  const result = data as { tickers: string[]; matrix: (number | null)[][] } | undefined

  const colorScale = (v: number | null) => {
    if (v === null) return '#e2e8f0'
    const r = v >= 0 ? Math.round(v * 220) : 0
    const b = v < 0 ? Math.round(-v * 220) : 0
    const g = Math.round((1 - Math.abs(v)) * 180)
    return `rgb(${r},${g},${b})`
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs text-slate-500"><Tooltip text="Calendar window of daily price returns used to compute pairwise correlations (YTD = since 1 January). Shorter windows are more reactive to recent market regimes.">Lookback</Tooltip></label>
          {([LB_YTD, 91, 182, 365, 730, 1095, 1825, 3650] as const).map(d => (
            <button key={d} onClick={() => setLookback(d)}
              className={`px-2 py-1 text-xs rounded border ${lookback === d ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {lookbackLabel(d)}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-slate-500"><Tooltip text="Limit the matrix to your top N holdings by value. Larger numbers can make the matrix harder to read.">Max Holdings</Tooltip></label>
          {([10, 15, 20, 30] as const).map(n => (
            <button key={n} onClick={() => setMaxH(n)}
              className={`px-2 py-1 text-xs rounded border ${maxH === n ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {n}
            </button>
          ))}
        </div>
      </div>
      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div>
        : !result || !result.tickers.length ? <p className="text-slate-400 text-sm py-8 text-center">No price data available.</p>
        : (
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
            <table data-matrix className="text-xs border-collapse">
              <thead className="sticky top-0 z-10 bg-white">
                <tr>
                  <th className="px-2 py-1 text-left text-slate-500 font-normal min-w-32"></th>
                  {result.tickers.map(t => (
                    <th key={t} className="px-1 py-1 text-center font-medium text-slate-600" style={{ minWidth: 60, maxWidth: 90 }}>
                      <div style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)', height: 80 }} className="text-xs">{t.length > 20 ? t.slice(0, 18) + '…' : t}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.matrix.map((row, i) => (
                  <tr key={i}>
                    <td className="px-2 py-1 font-medium text-slate-700 whitespace-nowrap">{result.tickers[i].length > 28 ? result.tickers[i].slice(0, 26) + '…' : result.tickers[i]}</td>
                    {row.map((v, j) => (
                      <td key={j} className="text-center tabular-nums font-mono" style={{ backgroundColor: colorScale(v), padding: '4px 6px', border: '1px solid #f1f5f9' }}>
                        <span style={{ color: v != null && Math.abs(v) > 0.5 ? '#fff' : '#1e293b' }}>
                          {v != null ? v.toFixed(2) : '—'}
                        </span>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex items-center gap-3 mt-3 text-xs text-slate-500">
              <div className="flex items-center gap-1"><div className="w-4 h-4 rounded" style={{ background: 'rgb(220,0,0)' }} />Strong positive</div>
              <div className="flex items-center gap-1"><div className="w-4 h-4 rounded" style={{ background: 'rgb(0,180,0)' }} />Uncorrelated</div>
              <div className="flex items-center gap-1"><div className="w-4 h-4 rounded" style={{ background: 'rgb(0,0,220)' }} />Strong negative</div>
            </div>
          </div>
        )}
    </div>
  )
}

const FULL_PORTFOLIO = 'Full Portfolio'
const INV_ACCOUNT_TYPES = ['Brokerage', 'Margin', 'Pension', 'Other Investment']
// Investment Position's preset picker also offers Cash/Bank accounts, since a
// position/allocation report can legitimately want to include cash as a bucket
// (see X-Ray Asset Allocation's Cash bucket) — not just investment accounts.
const INV_POSITION_ACCOUNT_TYPES = ['Brokerage', 'Margin', 'Pension', 'Other Investment', 'Cash', 'Checking', 'Savings', 'Credit Card']
// Net Worth can meaningfully include any account type at all — reuses the
// pre-existing ALL_ACCOUNT_TYPES constant defined further down this file.

// Year in Review (components/YearInReview.tsx) with the Account Preset picker: the Net Worth presets, with a choice of its own.
// null until the picker has said which accounts — so the figures are worked out once, for the right accounts.
function YearInReviewSection() {
  const [ids, setIds] = useState<number[] | undefined | null>(null)
  const [selPreset] = usePersist<string>('preset_sel_year_review', FULL_PORTFOLIO)
  return (
    <div className="space-y-4">
      <PortfolioPresetBar reportScope="net_worth" selectionKey="year_review" eligibleTypes={ALL_ACCOUNT_TYPES} onChange={setIds} />
      {ids === null ? <Spinner /> : <YearInReview accountIds={ids} presetName={ids ? selPreset : undefined} />}
    </div>
  )
}

// Shared "which accounts to include" preset picker, backed by Portfolio_Presets
// (Report_Scope keeps each report section's saved preset names in their own
// namespace — see api/routers/reports.py's portfolio-presets endpoints).
const EMPTY_PRESET_ROWS: never[] = []
// `selectionKey` gives a report its own remembered choice while still offering the presets saved under `reportScope`.
function PortfolioPresetBar({ reportScope, eligibleTypes, onChange, selectionKey }: { reportScope: string; eligibleTypes: string[]; onChange: (ids: number[] | undefined) => void; selectionKey?: string }) {
  const { canWrite } = useRole()         // presets are each user's own (the admin's are not shown to others); a read-only user can use them but not save
  const [open, setOpen] = useState(false)
  const [selPreset, setSelPreset] = usePersist(`preset_sel_${selectionKey ?? reportScope}`, FULL_PORTFOLIO)
  const [nameInput, setNameInput] = useState('')
  const [draftIds, setDraftIds] = useState<Set<number> | null>(null)
  const [showInactive, setShowInactive] = useState(false)
  const [renamingTo, setRenamingTo] = useState<string | null>(null)      // until the list and the choice both have the new name
  const qc = useQueryClient()

  // A stable empty-array default matters here: while the query is still loading,
  // `data` is undefined — destructuring a fresh `[]` literal every render would give
  // presetList/presetMap a new reference each time, retriggering the onChange effect
  // below in an infinite loop (setState -> re-render -> "new" empty deps -> setState...).
  const { data: accounts = EMPTY_PRESET_ROWS } = useQuery({ queryKey: ['allAccountsForPreset'], queryFn: () => getAccounts() })
  const { data: presets = EMPTY_PRESET_ROWS, isSuccess: presetsLoaded, refetch: refetchPresets } = useQuery({ queryKey: ['portfolio-presets', reportScope], queryFn: () => getPortfolioPresets(reportScope) })

  // Inactive accounts stay selectable (an already-saved preset can still include one,
  // even with the checkbox off) — showInactive only controls whether they're offered
  // in the list for a *new* selection, matching the Show Inactive pattern used elsewhere.
  const isActive = (a: Row) => a.is_active !== false && a.is_active !== 0 && a.is_active !== 'false'
  const eligibleAccounts = (accounts as Row[]).filter(a => eligibleTypes.includes(String(a.type)) && (showInactive || isActive(a)))
  const groupedEligible = useMemo(() => {
    const byType = new Map<string, Row[]>()
    for (const a of eligibleAccounts) {
      const t = String(a.type ?? 'Other')
      if (!byType.has(t)) byType.set(t, [])
      byType.get(t)!.push(a)
    }
    const orderedTypes = [
      ...ACCOUNT_TYPE_ORDER.filter(t => byType.has(t)),
      ...[...byType.keys()].filter(t => !ACCOUNT_TYPE_ORDER.includes(t)),
    ]
    return orderedTypes.map(t => [t, byType.get(t)!] as const)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, eligibleTypes, showInactive])
  const presetList = presets as { preset_id: number; preset_name: string; account_ids: number[] }[]
  const presetMap = useMemo(() => {
    const m: Record<string, number[]> = {}
    for (const p of presetList) m[p.preset_name] = p.account_ids ?? []
    return m
  }, [presetList])

  if (renamingTo !== null && selPreset === renamingTo && renamingTo in presetMap) setRenamingTo(null)

  const savedIds = selPreset === FULL_PORTFOLIO ? eligibleAccounts.map(a => Number(a.id)) : (presetMap[selPreset] ?? [])
  const currentIds = draftIds ?? new Set(savedIds)
  // A Margin account's cash is the broker's cash, its positions are at market, and its "Margin financing" account holds minus the open cost: cash + positions + financing is the
  // broker's equity. So a selection that holds a Margin account and its cash account must hold the financing account too, or the cash is counted without its offset.
  // (A preset saved before the financing account existed needs no editing.)
  const withFinancing = (ids: number[]): number[] => {
    const have = new Set(ids)
    for (const a of accounts as Row[]) {
      const off = a.margin_offset_id != null ? Number(a.margin_offset_id) : null
      if (off != null && have.has(Number(a.id)) && a.accounts_id_linked != null && have.has(Number(a.accounts_id_linked))) have.add(off)
    }
    return Array.from(have)
  }

  // A remembered selection that is not a preset of this scope (deleted, or remembered under another scope) would mean "no accounts" and an empty report:
  // once the presets have loaded, fall back to the Full Portfolio (a preset just saved is already in the list: it is refetched before it is selected).
  useEffect(() => {
    if (renamingTo !== null) return
    if (presetsLoaded && selPreset !== FULL_PORTFOLIO && !(selPreset in presetMap)) setSelPreset(FULL_PORTFOLIO)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetsLoaded, selPreset, presetMap, renamingTo])

  useEffect(() => {
    // A saved preset's account list lives in `presets` (a real network fetch, never
    // cached like the plain selPreset/draftIds prefs), so on a fresh page load
    // `presetMap` starts out empty regardless of how fast selPreset itself resolved.
    // Firing onChange before presets has actually loaded would commit to
    // `presetMap[selPreset] ?? []` — an empty account list — kicking off the
    // downstream (often expensive, e.g. Cash Flow Forecast) query with the wrong
    // scope, only to redo it a moment later once presets arrives and this effect
    // re-fires for real. Waiting here means a non-default preset costs one query,
    // not two-plus. Full Portfolio needs no such gate — its `onChange(undefined)`
    // doesn't depend on presetMap at all.
    if (selPreset !== FULL_PORTFOLIO && !presetsLoaded) return
    if (selPreset !== FULL_PORTFOLIO && !(selPreset in presetMap)) return      // being renamed, or about to fall back to the Full Portfolio
    onChange(selPreset === FULL_PORTFOLIO ? undefined : withFinancing(Array.from(currentIds)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selPreset, presetMap, presetsLoaded, accounts])

  const toggleAccount = (id: number) => {
    const next = new Set(draftIds ?? savedIds)
    if (next.has(id)) next.delete(id); else next.add(id)
    setDraftIds(next)
    if (selPreset !== FULL_PORTFOLIO) onChange(withFinancing(Array.from(next)))
  }

  const handleSave = async () => {
    const name = nameInput.trim()
    if (!name || name === FULL_PORTFOLIO) { alert("Please enter a valid preset name (not 'Full Portfolio')."); return }
    const ids = Array.from(currentIds)
    if (!ids.length) { alert('Select at least one account before saving.'); return }
    await upsertPortfolioPreset(name, ids, reportScope)
    await refetchPresets()
    setSelPreset(name)
    setDraftIds(null)
    onChange(withFinancing(ids))
  }

  // Same preset, same accounts, another name: every report it is chosen in keeps it, and so do its Year in Review summaries.
  const newName = nameInput.trim()
  const canRename = selPreset !== FULL_PORTFOLIO && newName !== '' && newName !== FULL_PORTFOLIO && newName !== selPreset
  const handleRename = async () => {
    const match = presetList.find(p => p.preset_name === selPreset)
    if (!match || !canRename) return
    setRenamingTo(newName)
    try {
      const done = await renamePortfolioPreset(match.preset_id, newName)
      for (const k of done.choices) if (getPref<string>(k, '') === done.old_name) setPref(k, done.name)
      await qc.invalidateQueries({ queryKey: ['portfolio-presets'] })
    } catch (e) {
      setRenamingTo(null)
      alert((e as { response?: { data?: { detail?: string } } }).response?.data?.detail ?? 'The preset could not be renamed.')
    }
  }

  const handleDelete = async () => {
    const match = presetList.find(p => p.preset_name === selPreset)
    if (!match) return
    if (!window.confirm(`Delete preset '${selPreset}'? This cannot be undone.`)) return
    await deletePortfolioPreset(match.preset_id)
    await refetchPresets()
    setSelPreset(FULL_PORTFOLIO)
    setDraftIds(null)
    onChange(undefined)
  }

  return (
    <div className="border border-slate-200 rounded-lg overflow-hidden mb-4">
      <button onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 text-left">
        <span className="text-xs">{open ? '▼' : '▶'}</span>
        <span>⚙️ Account Preset {selPreset !== FULL_PORTFOLIO && <span className="text-blue-600">— {selPreset}</span>}</span>
      </button>
      {open && (
        <div className="p-3 space-y-3 border-t border-slate-200">
          <div className="flex flex-wrap items-center gap-2">
            <select className="rounded border border-slate-300 px-2 py-1 text-sm" value={selPreset}
              onChange={e => { setSelPreset(e.target.value); setDraftIds(null); setNameInput(e.target.value === FULL_PORTFOLIO ? '' : e.target.value) }}>
              <option value={FULL_PORTFOLIO}>{FULL_PORTFOLIO}</option>
              {[...presetList].sort((a, b) => a.preset_name.localeCompare(b.preset_name)).map(p => (
                <option key={p.preset_id} value={p.preset_name}>{p.preset_name}</option>
              ))}
            </select>
            {canWrite && (<>
              <input className="rounded border border-slate-300 px-2 py-1 text-sm flex-1 min-w-[160px]" placeholder="Name to save as, or new name…"
                value={nameInput} onChange={e => setNameInput(e.target.value)} />
              <button onClick={handleSave} className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white font-medium hover:bg-blue-700">💾 Save</button>
              <Tooltip text="Gives the chosen preset the name you typed. Save makes a second preset instead.">
                <button onClick={handleRename} disabled={!canRename || renamingTo !== null}
                  className="px-3 py-1.5 text-xs rounded bg-slate-100 text-slate-700 font-medium hover:bg-slate-200 disabled:opacity-40 disabled:cursor-not-allowed">✏️ Rename</button>
              </Tooltip>
              <button onClick={handleDelete} disabled={selPreset === FULL_PORTFOLIO}
                className="px-3 py-1.5 text-xs rounded bg-red-50 text-red-600 font-medium hover:bg-red-100 disabled:opacity-40 disabled:cursor-not-allowed">🗑️ Delete</button>
            </>)}
            <label className="flex items-center gap-1.5 text-xs text-slate-500 cursor-pointer select-none ml-auto">
              <input type="checkbox" className="rounded" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} />
              Show inactive
            </label>
          </div>
          <div className="max-h-60 overflow-y-auto border border-slate-200 rounded">
            {groupedEligible.map(([type, accs]) => (
              <div key={type}>
                <div className="px-3 py-1 text-xs font-semibold text-slate-500 bg-slate-50 sticky top-0">{type}</div>
                {accs.map(a => {
                  const id = Number(a.id)
                  const checked = selPreset === FULL_PORTFOLIO ? true : currentIds.has(id)
                  return (
                    <label key={id} className={`flex items-center gap-2 px-3 py-1.5 text-sm border-b border-slate-100 last:border-0 ${selPreset === FULL_PORTFOLIO ? 'opacity-50' : 'hover:bg-slate-50 cursor-pointer'}`}>
                      <input type="checkbox" className="rounded" checked={checked} disabled={selPreset === FULL_PORTFOLIO} onChange={() => toggleAccount(id)} />
                      <span>{String(a.name)}</span>
                      {a.is_active === false && <span className="text-xs text-slate-400">(inactive)</span>}
                    </label>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function MonteCarloTab({ accountIds }: { accountIds?: number[] }) {
  const { isDark } = useTheme()
  const [yearsAhead, setYearsAhead] = usePersist('mc_years', 10)
  const [numSims, setNumSims] = usePersist('mc_sims', 500)
  const [monthlyContrib, setMonthlyContrib] = usePersist('mc_contrib', 500)
  const [lookbackMc, setLookbackMc] = usePersist('mc_lookback', 730)
  const [overrideOpen, setOverrideOpen] = useState(false)
  const [overrideReturn, setOverrideReturn] = useState<string>('')
  const [overrideVol, setOverrideVol] = useState<string>('')
  const [initialOverride, setInitialOverride] = useState<string>('')

  const { data, isLoading } = useQuery({
    queryKey: ['monte-carlo', yearsAhead, numSims, monthlyContrib, lookbackMc, accountIds, overrideReturn, overrideVol, initialOverride],
    queryFn: () => getMonteCarlo({
      yearsAhead, numSims, monthlyContrib, lookbackDays: lookbackMc, accountIds,
      overrideReturnPct: overrideReturn ? Number(overrideReturn) : undefined,
      overrideVolPct: overrideVol ? Number(overrideVol) : undefined,
      initialValue: initialOverride ? Number(initialOverride) : undefined,
    }),
  })

  type MCResult = {
    calibration: { ann_return_pct: number; ann_vol_pct: number }
    used: { ann_return_pct: number; ann_vol_pct: number; initial_value: number }
    chart: { month: number; p10: number; p50: number; p90: number }[]
    probabilities: { target: number; probability_pct: number }[]
  }
  const result = data as MCResult | undefined
  const unrealistic = result != null && Math.abs(result.calibration.ann_return_pct) > 20

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div>
          <label className="text-xs text-slate-500 block mb-1"><Tooltip text="How many years into the future to project the portfolio. Longer horizons show wider uncertainty bands.">Years Ahead</Tooltip></label>
          <input type="range" min={1} max={30} value={yearsAhead} onChange={e => setYearsAhead(Number(e.target.value))} className="w-full" />
          <span className="text-xs text-slate-600">{yearsAhead} years</span>
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1"><Tooltip text="Number of random scenarios to run. More simulations give smoother percentile bands but take longer to compute.">Simulations</Tooltip></label>
          <input type="range" min={100} max={2000} step={100} value={numSims} onChange={e => setNumSims(Number(e.target.value))} className="w-full" />
          <span className="text-xs text-slate-600">{numSims}</span>
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1"><Tooltip text="Fixed amount added to the portfolio each month throughout the projection. Set to 0 to model a buy-and-hold scenario.">Monthly Contribution (€)</Tooltip></label>
          <input type="number" className="w-full rounded border border-slate-300 px-2 py-1 text-sm" value={monthlyContrib} onChange={e => setMonthlyContrib(Number(e.target.value))} />
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1"><Tooltip text="Historical window used to estimate expected return and volatility for the simulation. Shorter windows react faster to recent market conditions.">Calibration Window</Tooltip></label>
          <div className="flex gap-2 flex-wrap">
            {([182, 365, 730, 1095, 1825, 3650] as const).map(d => (
              <button key={d} onClick={() => setLookbackMc(d)}
                className={`px-2 py-1 text-xs rounded border ${lookbackMc === d ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
                {d === 182 ? '6M' : d === 365 ? '1Y' : d === 730 ? '2Y' : d === 1095 ? '3Y' : d === 1825 ? '5Y' : '10Y'}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="border border-slate-200 rounded-lg overflow-hidden">
        <button onClick={() => setOverrideOpen(!overrideOpen)} className="w-full flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 text-left">
          <span className="text-xs">{overrideOpen || unrealistic ? '▼' : '▶'}</span>
          <span>Calibration & Overrides</span>
          {result && <span className="text-xs text-slate-400 ml-2">historical: {result.calibration.ann_return_pct.toFixed(2)}% return / {result.calibration.ann_vol_pct.toFixed(2)}% vol</span>}
        </button>
        {(overrideOpen || unrealistic) && (
          <div className="p-3 border-t border-slate-200 space-y-2">
            {unrealistic && <Notice>Calibrated return looks unrealistic — consider overriding below.</Notice>}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <label className="text-xs text-slate-500 block mb-1">Override Return %</label>
                <input type="number" step="0.1" className="w-full rounded border border-slate-300 px-2 py-1 text-sm" placeholder={result ? result.calibration.ann_return_pct.toFixed(2) : ''} value={overrideReturn} onChange={e => setOverrideReturn(e.target.value)} />
              </div>
              <div>
                <label className="text-xs text-slate-500 block mb-1">Override Volatility %</label>
                <input type="number" step="0.1" className="w-full rounded border border-slate-300 px-2 py-1 text-sm" placeholder={result ? result.calibration.ann_vol_pct.toFixed(2) : ''} value={overrideVol} onChange={e => setOverrideVol(e.target.value)} />
              </div>
              <div>
                <label className="text-xs text-slate-500 block mb-1">Initial Value (€)</label>
                <input type="number" className="w-full rounded border border-slate-300 px-2 py-1 text-sm" placeholder={result ? String(result.used.initial_value) : ''} value={initialOverride} onChange={e => setInitialOverride(e.target.value)} />
              </div>
            </div>
          </div>
        )}
      </div>

      {isLoading ? <div className="flex justify-center py-12"><Spinner /></div> : result && (
        <>
          <Plot
            data={[
              { x: result.chart.map(c => c.month), y: result.chart.map(c => c.p90), name: 'p90', type: 'scatter', mode: 'lines', line: { width: 0 }, showlegend: false },
              { x: result.chart.map(c => c.month), y: result.chart.map(c => c.p10), name: '10th–90th percentile', type: 'scatter', mode: 'lines', fill: 'tonexty', fillcolor: 'rgba(59,130,246,0.15)', line: { width: 0 } },
              { x: result.chart.map(c => c.month), y: result.chart.map(c => c.p50), name: 'Median (p50)', type: 'scatter', mode: 'lines', line: { color: '#3b82f6', width: 2.5 } },
            ]}
            layout={{ height: 400, margin: { t: 30, r: 20, b: 50, l: 70 }, xaxis: { title: 'Months ahead' }, yaxis: { title: 'Portfolio Value (€)', tickformat: ',.0f' }, legend: { orientation: 'h', y: -0.2 }, ...plotLayout(isDark) }}
            config={{ displayModeBar: false }} style={{ width: '100%' }}
          />
          <h4 className="text-sm font-semibold text-slate-700"><Tooltip text="Percentage of simulated paths that reach or exceed each target value at any point within the projection horizon.">Probability of Reaching Target Amounts</Tooltip></h4>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {result.probabilities.map(p => (
              <div key={p.target} className="bg-slate-50 rounded-lg p-3 text-center">
                <p className="text-xs text-slate-500 mb-1"><Tooltip text={`Probability that the portfolio reaches €${fmtNum(p.target, 0)} within ${yearsAhead} years across ${numSims} simulated scenarios.`}>€{fmtNum(p.target, 0)}</Tooltip></p>
                <p className="text-lg font-bold">{p.probability_pct.toFixed(1)}%</p>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function InvPerformanceSection() {
  const [tab, setTab] = usePersist('inv_perf_tab', 'P&L')
  const [presetAccountIds, setPresetAccountIds] = useState<number[] | undefined>(undefined)
  const { isAdmin } = useRole()
  const TABS = ['P&L', 'Performance', 'Best / Worst Days', 'Savings', 'Dividend Tracker', 'Bond Schedule', 'Benchmark', 'Risk Metrics', 'Correlation', 'Monte Carlo', 'Stress Test', 'TWR/MWR']
    .filter(t => isAdmin || t !== 'Stress Test')
  const qc = useQueryClient()
  useEffect(() => {
    qc.prefetchQuery({ queryKey: ['pnl'], queryFn: () => getPnl('1900-01-01') })
    qc.prefetchQuery({ queryKey: ['price-changes'], queryFn: getPriceChanges })
    qc.prefetchQuery({ queryKey: ['bond-schedule', null], queryFn: () => getBondSchedule() })
    qc.prefetchQuery({ queryKey: ['dividends-tracker', 'YTD', null, null, null], queryFn: () => getDividendsTracker('YTD') })
  }, [])
  const needsPreset = tab !== 'Savings'            // every tab that looks at investment accounts shares one Account Preset
  return (
    <div>
      <SubTabs tabs={TABS} active={tab} onChange={setTab} />
      {needsPreset && <PortfolioPresetBar reportScope="inv_performance" eligibleTypes={INV_ACCOUNT_TYPES} onChange={setPresetAccountIds} />}
      {tab === 'P&L'              && <PnlReport accountIds={presetAccountIds} />}
      {tab === 'Performance'      && <PerformanceTab accountIds={presetAccountIds} />}
      {tab === 'TWR/MWR'          && <TwrTab accountIds={presetAccountIds} />}
      {tab === 'Savings'          && <SavingsAccountsTab />}
      {tab === 'Dividend Tracker' && <DividendTrackerTab accountIds={presetAccountIds} />}
      {tab === 'Bond Schedule'    && <BondScheduleTab accountIds={presetAccountIds} />}
      {tab === 'Benchmark'        && <BenchmarkTab accountIds={presetAccountIds} />}
      {tab === 'Risk Metrics'     && <RiskMetricsTab accountIds={presetAccountIds} />}
      {tab === 'Correlation'      && <CorrelationTab accountIds={presetAccountIds} />}
      {tab === 'Monte Carlo'      && <MonteCarloTab accountIds={presetAccountIds} />}
      {tab === 'Stress Test'      && <StressTestTab accountIds={presetAccountIds} />}
      {tab === 'Best / Worst Days' && <DayExtremesTab accountIds={presetAccountIds} />}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 4. SECURITIES ANALYSIS
// ════════════════════════════════════════════════════════════════════════════
function PriceChangesTab() {
  const navigate = useNavigate()
  const { data = [], isLoading } = useQuery({ queryKey: ['price-changes'], queryFn: getPriceChanges })
  const [view, setView] = usePersist<'all' | 'held'>('price-changes-view', 'all')
  const [search, setSearch] = usePersist('price-changes-search', '')

  const filtered = useMemo(() => {
    if (view !== 'held') return data as Row[]
    return (data as Row[]).filter(r => r.is_held)
  }, [data, view])

  const pctFmt = (v: unknown) => v != null ? `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(2)}%` : '—'
  const pctCellClass = (p: { value: unknown }) => p.value != null ? (Number(p.value) >= 0 ? 'text-green-700' : 'text-red-600') : ''
  const pctCol = (field: string, headerName: string, headerTooltip?: string): ColDef => ({
    field, headerName, type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
    headerTooltip, valueFormatter: p => pctFmt(p.value), cellClass: pctCellClass,
  })

  // Stable reference — see PortfolioActionSignalsTab's identical comment: onColumnResized/
  // onColumnMoved persist column state and re-render this component, and a fresh array
  // literal every render would make ag-Grid treat columnDefs as "changed" and reset it.
  const colDefs = useMemo(() => {
    const cols: ColDef[] = [
      { field: 'securities_name', headerName: 'Security', pinned: 'left', minWidth: 200, flex: 2,
        cellRenderer: (p: { value: string; data: Row }) => (
          <button onClick={() => navigate(`/securities/${p.data.securities_id}`)} className="text-blue-600 hover:underline text-left truncate w-full">{p.value}</button>
        ) },
      { field: 'ticker', headerName: 'Ticker', width: 100, cellStyle: { fontFamily: 'monospace' } },
      { field: 'value_eur', headerName: 'Value (€)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120,
        valueFormatter: p => p.data?.is_held ? fmtEur(Number(p.value ?? 0)) : '—' },
      pctCol('dtd_pct', 'D%'),
      pctCol('wtd_pct', 'W%'),
      pctCol('mtd_pct', 'M%'),
      pctCol('qtd_pct', 'Q%'),
      pctCol('ytd_pct', 'YTD%'),
      pctCol('semi_pct', '6M%'),
      pctCol('y1_pct', '1Y%'),
      pctCol('y2_pct', '2Y%'),
      pctCol('y3_pct', '3Y%'),
      pctCol('y5_pct', '5Y%'),
    ]
    return cols
  }, [navigate]) // eslint-disable-line react-hooks/exhaustive-deps
  const gridCols = useGridColumnState('price-changes', colDefs)
  const gridFilter = useGridFilterState('price-changes')
  const gridScroll = useGridScrollState('price-changes')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="space-y-4">
      {/* Filter + Search */}
      <div className="flex flex-wrap items-center gap-1.5">
        {([
          ['all',  'Show All'],
          ['held', 'Active Positions Only'],
        ] as const).map(([v, label]) => (
          <button key={v} onClick={() => setView(v)}
            className={`px-3 py-1.5 text-xs rounded border font-medium ${view === v ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
            {label}
          </button>
        ))}
        <input
          type="text"
          placeholder="Search…"
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="px-2.5 py-1.5 text-xs border border-slate-300 rounded w-44 focus:outline-none focus:border-blue-400"
        />
        {gridFilter.hasFilters && (
          <button onClick={() => gridFilter.clearFilters(gridApi)}
            className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
            ✕ Clear Filters
          </button>
        )}
        <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
        <CopyToExcelButton gridApi={gridApi} />
      </div>

      <div className="ag-theme-alpine" style={{ height: 'calc(100dvh - 300px)', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={filtered}
          columnDefs={gridCols.colDefs}
          defaultColDef={PORTFOLIO_SIGNALS_DEFAULT_COL_DEF}
          columnTypes={AG_GRID_COLUMN_TYPES}
          quickFilterText={search}
          initialState={gridScroll.initialState}
          onStateUpdated={gridScroll.onStateUpdated}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          onSortChanged={gridCols.onSortChanged}
          onFilterChanged={gridFilter.onFilterChanged}
          getRowClass={(p: { data?: Row }) => p.data?.is_held ? '' : 'opacity-60'}
        />
      </div>
    </div>
  )
}

// ── Shared hook for portfolio signals data ────────────────────────────────────
function usePortfolioSignals() {
  return useQuery({ queryKey: ['portfolio-signals'], queryFn: getPortfolioSignals, staleTime: 300_000 })
}

// ── Shared hook for Piotroski F-Score / Altman Z-Score ────────────────────────
// Stocks only, and only for ones with cached financial statements (Tools →
// Scheduled Tasks → Securities Fundamentals, monthly) — a security with none
// simply won't be in this list, so callers merge by securities_id and treat a
// miss as "no data" rather than "zero."
function useFundamentalScores() {
  return useQuery({ queryKey: ['fundamental-scores'], queryFn: getFundamentalScores, staleTime: 300_000 })
}

type FundamentalScore = {
  securities_id: number
  f_score: number | null
  f_score_max: number | null
  f_score_criteria: Record<string, boolean | null> | null
  z_score: number | null
  z_zone: 'Safe' | 'Grey' | 'Distress' | null
  fiscal_year_end: string | null
  data_years: number | null
}

type Signal = {
  securities_id: number
  securities_name: string
  price_today: number | null
  price_today_date: string | null
  daily_chg_pct: number | null
  weekly_chg_pct: number | null
  monthly_chg_pct: number | null
  quarterly_chg_pct: number | null
  semiannual_chg_pct: number | null
  annual_chg_pct: number | null
  triannual_chg_pct: number | null
  ytd_chg_pct: number | null
  vol_1m_ann: number | null
  vol_3m_ann: number | null
  vol_1y_ann: number | null
  vol_ytd_ann: number | null
  quality_score: number | null
  sharpe_ratio: number | null
  current_value_eur: number | null
  unrealized_pnl_eur: number | null
  total_cost_eur: number | null
  wall_street_view: string | null
  target_price: number | null
  upside_pct: number | null
  fair_value: number | null
  fair_value_upside_pct: number | null
  high_3y: number | null
  low_3y: number | null
  pct_from_high_3y: number | null
  pct_from_low_3y: number | null
  recommendation_signal: string | null
  final_signal: string | null
  fwd_yield_pct: number | null
  current_qty: number | null
  ma50: number | null
  ma200: number | null
  ma50_chg_pct: number | null
  ma200_chg_pct: number | null
  above_ma200: boolean | null
  ma_trend: string | null
  ma_cross_event: string | null
  trailing_high_1y: number | null
  trailing_stop_pct: number | null      // this security's own stop distance (scaled to its volatility by default)
  trailing_stop_price: number | null
  trailing_stop_triggered: boolean | null
  trailing_stop_since: string | null    // first day of the current run below the stop
  action: string | null          // the stored Action verdict (database/action_signal.py)
  action_score: number | null
  action_why: string | null
  sector: string | null
}

// ── Volatility Tab ────────────────────────────────────────────────────────────
function VolatilityTab() {
  const { data = [], isLoading } = usePortfolioSignals()
  const [volPeriod, setVolPeriod] = usePersist('vol_period', 'Annual Vol (ann)')
  const [volCount, setVolCount] = usePersist('vol_count', 10)
  const rows = data as Signal[]

  const VOL_MAP: Record<string, keyof Signal> = {
    'Monthly Vol (ann)':   'vol_1m_ann',
    'Quarterly Vol (ann)': 'vol_3m_ann',
    'Annual Vol (ann)':    'vol_1y_ann',
    'YTD Vol (ann)':       'vol_ytd_ann',
  }

  const col = VOL_MAP[volPeriod]
  const filtered = rows
    .filter(r => r[col] != null && Number(r[col]) > 0)
    .map(r => ({ id: r.securities_id, name: r.securities_name, vol: Number(r[col]) }))

  const highVol = [...filtered].sort((a, b) => b.vol - a.vol).slice(0, volCount)
  const lowVol  = [...filtered].sort((a, b) => a.vol - b.vol).slice(0, volCount)

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  const renderVolTable = ({ items, label, style }: { items: typeof highVol; label: string; style: string }) => (
    <div className="min-w-0">
      <div className={`rounded-lg px-4 py-2 mb-2 text-sm font-medium ${style}`}>{label}</div>
      <WithCopy scrollKey="investment-signals">
        <table className="w-full text-sm">
          <thead><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
            <th className="px-3 py-2 text-left whitespace-nowrap">Security</th>
            <th className="px-3 py-2 text-right whitespace-nowrap">Volatility %</th>
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {items.map((r, i) => (
              <tr key={i} className="hover:bg-slate-50">
                {/* One line per security: the name takes the width the number leaves, cut with an ellipsis (full name on hover). */}
                <td className="px-3 py-2 font-medium w-full max-w-0 min-w-[8rem] truncate" title={r.name}><SecLink id={r.id}>{r.name}</SecLink></td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{r.vol.toFixed(2)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </WithCopy>
    </div>
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap gap-1.5">
          {Object.keys(VOL_MAP).map(p => (
            <button key={p} onClick={() => setVolPeriod(p)}
              className={`px-3 py-1.5 text-xs rounded border font-medium ${volPeriod === p ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {p}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-1.5 text-xs text-slate-500">
          Show top
          <input type="number" min={1} max={100} value={volCount}
            onChange={e => setVolCount(Math.max(1, parseInt(e.target.value) || 10))}
            className="w-16 border border-slate-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-blue-400" />
          securities
        </label>
      </div>
      {filtered.length === 0
        ? <p className="text-slate-400 text-sm py-8 text-center">No volatility data available.</p>
        : <div className="grid grid-cols-2 gap-6">
            {renderVolTable({ items: highVol, label: "⚡ High Volatility", style: "bg-amber-50 border border-amber-200 text-amber-800" })}
            {renderVolTable({ items: lowVol, label: "🛡️ Low Volatility", style: "bg-blue-50 border border-blue-100 text-blue-800" })}
          </div>
      }
    </div>
  )
}

// ── Investment Signals Tab ────────────────────────────────────────────────────
function InvestmentSignalsTab() {
  const { isDark } = useTheme()
  const navigate = useNavigate()
  const { data = [], isLoading } = usePortfolioSignals()
  const [volCap, setVolCap] = usePersist('inv_sig_vol_cap', 95)
  const rows = data as Signal[]

  const plotRows = rows.filter(r => r.vol_1y_ann != null && r.annual_chg_pct != null && Number(r.vol_1y_ann) > 0)

  const vols = [...plotRows.map(r => Number(r.vol_1y_ann))].sort((a, b) => a - b)
  const capValue = volCap >= 100
    ? Infinity
    : Math.max(vols[Math.floor(vols.length * volCap / 100)] ?? 10, 10)

  const chartRows = volCap >= 100 ? plotRows : plotRows.filter(r => Number(r.vol_1y_ann) <= capValue)
  const hiddenNames = plotRows.filter(r => Number(r.vol_1y_ann) > capValue).map(r => r.securities_name)

  const topPicks = [...rows]
    .filter(r => r.sharpe_ratio != null)
    .sort((a, b) => Number(b.sharpe_ratio) - Number(a.sharpe_ratio))
    .slice(0, 20)

  const { sorted: sortedTopPicks, sortKey: tpSK, sortDir: tpSD, toggleSort: tpSort } = useSortTablePersisted(topPicks, 'investment-signals-sort', 'sharpe_ratio', 'desc')

  const sharpeValues = chartRows.map(r => r.sharpe_ratio ?? 0)
  const minSharpe = Math.min(...sharpeValues)
  const maxSharpe = Math.max(...sharpeValues)

  const sharpeColor = (v: number) => {
    if (maxSharpe === minSharpe) return '#94a3b8'
    const t = (v - minSharpe) / (maxSharpe - minSharpe)
    if (t < 0.5) {
      const r = Math.round(220 + (255 - 220) * (1 - t * 2))
      const g = Math.round(38 + (200 - 38) * (t * 2))
      return `rgb(${r},${g},38)`
    }
    const t2 = (t - 0.5) * 2
    const r2 = Math.round(255 - (255 - 34) * t2)
    const g2 = Math.round(200 - (200 - 197) * t2)
    return `rgb(${r2},${g2},${Math.round(38 + (94 - 38) * t2)})`
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-4">
        <div className="flex-1">
          <label className="text-xs font-medium text-slate-600 block mb-1">
            <Tooltip text="Securities above this volatility percentile are hidden from the scatter chart for readability. They always appear in the table below.">
              Volatility cap (percentile)
            </Tooltip>
            {' '}— <span className="text-blue-600 font-semibold">{volCap}%</span>
          </label>
          <input type="range" min={50} max={100} step={1} value={volCap}
            onChange={e => setVolCap(Number(e.target.value))}
            className="w-full accent-blue-600" />
        </div>
        {volCap < 100 && (
          <div className="text-right">
            <p className="text-xs text-slate-500">Cap at</p>
            <p data-no-kpi className="text-sm font-bold text-blue-600">{capValue === Infinity ? '∞' : `${capValue.toFixed(0)}%`}</p>
          </div>
        )}
      </div>

      {hiddenNames.length > 0 && (
        <p className="text-xs text-slate-400">
          ℹ️ {hiddenNames.length} securit{hiddenNames.length === 1 ? 'y' : 'ies'} with volatility &gt; {capValue.toFixed(0)}% hidden from chart ({hiddenNames.join(', ')}). They appear in the table below.
        </p>
      )}

      {/* Risk vs Reward scatter */}
      {chartRows.length > 0 && (
        <div>
          <p className="text-sm font-semibold text-slate-700 mb-1">Risk vs. Reward Matrix</p>
          <Plot
            data={[{
              type: 'scatter',
              mode: 'markers',
              x: chartRows.map(r => r.vol_1y_ann),
              y: chartRows.map(r => r.annual_chg_pct),
              text: chartRows.map(r => r.securities_name),
              hovertemplate: '<b>%{text}</b><br>Vol: %{x:.1f}%<br>Return: %{y:.1f}%<extra></extra>',
              marker: {
                size: chartRows.map(r => Math.max((r.quality_score ?? 0) + 5, 5)),
                color: chartRows.map(r => r.sharpe_ratio ?? 0),
                colorscale: [
                  [0, '#ef4444'], [0.25, '#f97316'], [0.5, '#eab308'],
                  [0.75, '#22c55e'], [1, '#16a34a'],
                ],
                colorbar: { title: 'Sharpe', thickness: 12, len: 0.6 },
                showscale: true,
                line: { width: 0.5, color: '#ffffff' },
              },
            }]}
            layout={{
              height: 420,
              margin: { t: 20, r: 80, b: 60, l: 70 },
              xaxis: { title: 'Annual Volatility (%)' },
              yaxis: { title: 'Annual Return (%)' },
              shapes: [
                { type: 'line', x0: 0, x1: 1, xref: 'paper', y0: 0, y1: 0, line: { color: '#94a3b8', dash: 'dash', width: 1 } },
                { type: 'line', x0: chartRows.reduce((s, r) => s + Number(r.vol_1y_ann ?? 0), 0) / chartRows.length, x1: chartRows.reduce((s, r) => s + Number(r.vol_1y_ann ?? 0), 0) / chartRows.length, y0: 0, y1: 1, yref: 'paper', line: { color: '#94a3b8', dash: 'dash', width: 1 } },
              ],
              ...plotLayout(isDark), hovermode: 'closest',
            }}
            config={{ displayModeBar: false, responsive: true }} style={{ width: '100%', cursor: 'pointer' }}
            onClick={(e: { points?: { pointIndex?: number }[] }) => {
              const idx = e?.points?.[0]?.pointIndex
              if (idx == null) return
              const secId = chartRows[idx]?.securities_id
              if (secId != null) navigate(`/securities/${secId}`)
            }} />
        </div>
      )}

      {/* Top efficiency picks table */}
      <div>
        <p className="text-sm font-semibold text-slate-700 mb-2">🏆 Top Efficiency Picks (High Sharpe Ratio)</p>
        <WithCopy scrollKey="portfolio-action-signals-secondary">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                <ColHeader label={<Tooltip text="Security name.">Security</Tooltip>} sortKey="securities_name" currentKey={tpSK} currentDir={tpSD} onSort={tpSort} align="left" className="text-xs text-slate-500 uppercase tracking-wide" />
                <ColHeader label={<Tooltip text="Annual price return over the last 12 months.">Return 1Y</Tooltip>} sortKey="annual_chg_pct" currentKey={tpSK} currentDir={tpSD} onSort={tpSort} align="right" className="text-xs text-slate-500 uppercase tracking-wide" />
                <ColHeader label={<Tooltip text="Annualised volatility over the last 12 months.">Vol 1Y</Tooltip>} sortKey="vol_1y_ann" currentKey={tpSK} currentDir={tpSD} onSort={tpSort} align="right" className="text-xs text-slate-500 uppercase tracking-wide" />
                <ColHeader label={<Tooltip text="Excess return over risk-free rate divided by volatility. Higher is better.">Sharpe</Tooltip>} sortKey="sharpe_ratio" currentKey={tpSK} currentDir={tpSD} onSort={tpSort} align="right" className="text-xs text-slate-500 uppercase tracking-wide" />
                <ColHeader label={<Tooltip text="Composite momentum score: 50% 1M + 30% 3M + 20% 1Y return.">Quality Score</Tooltip>} sortKey="quality_score" currentKey={tpSK} currentDir={tpSD} onSort={tpSort} align="right" className="text-xs text-slate-500 uppercase tracking-wide" />
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {sortedTopPicks.map((r, i) => (
                  <tr key={i} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-medium"><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink></td>
                    <td className={`px-3 py-2 text-right tabular-nums ${Number(r.annual_chg_pct ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                      {r.annual_chg_pct != null ? `${Number(r.annual_chg_pct) >= 0 ? '+' : ''}${Number(r.annual_chg_pct).toFixed(2)}%` : '—'}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-amber-600">
                      {r.vol_1y_ann != null ? `${Number(r.vol_1y_ann).toFixed(2)}%` : '—'}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums font-semibold" style={{ color: sharpeColor(Number(r.sharpe_ratio ?? 0)) }}>
                      {r.sharpe_ratio != null ? Number(r.sharpe_ratio).toFixed(2) : '—'}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-600">
                      {r.quality_score != null ? Number(r.quality_score).toFixed(2) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </WithCopy>
      </div>
    </div>
  )
}

// A fresh object literal every render (the usual inline defaultColDef={{...}} pattern)
// makes ag-Grid treat column config as "changed" on any re-render, which normally goes
// unnoticed since nothing re-renders this component while a filter popup is open — but
// this grid's own filter-change handler now saves the filter server-side on every
// keystroke, re-rendering the component mid-typing and closing the open popup as a
// result. A stable reference sidesteps that entirely.
const PORTFOLIO_SIGNALS_DEFAULT_COL_DEF = { resizable: true, sortable: true, filter: true }

// ── Portfolio Action Signals Tab ──────────────────────────────────────────────
// Direction of a moving average: its change over the last week (5 trading days), flat inside ±0.05%.
const MA_FLAT_PCT = 0.05
const maDir = (v: unknown): 'up' | 'down' | 'flat' | null => v == null ? null : Number(v) > MA_FLAT_PCT ? 'up' : Number(v) < -MA_FLAT_PCT ? 'down' : 'flat'
const maDirCell = (p: { value: unknown }) => {
  const d = maDir(p.value)
  return `text-xs font-semibold ${d === 'up' ? 'text-green-700' : d === 'down' ? 'text-red-600' : 'text-slate-400'}`
}
const maDirFmt = (p: { value: unknown }) => {
  const d = maDir(p.value)
  return d == null ? '—' : `${d === 'up' ? '▲' : d === 'down' ? '▼' : '▬'} ${Number(p.value) >= 0 ? '+' : ''}${Number(p.value).toFixed(2)}%`
}

function PortfolioActionSignalsTab() {
  const navigate = useNavigate()
  const { data = [], isLoading } = usePortfolioSignals()
  const { data: securities = [] } = useQuery({ queryKey: ['securities'], queryFn: () => getSecurities() })
  const { data: fundamentals = [] } = useFundamentalScores()
  // All-time realized P&L per security, same FIFO-based figure Security Detail's
  // Overview/Investment Transactions tabs show, summed across every account.
  const { data: pnlData = [] } = useQuery({ queryKey: ['pnl-all-time'], queryFn: () => getPnl(), staleTime: 300_000 })
  const [view, setView] = usePersist<'all' | 'open_only' | 'shortlist'>('sig_view', 'all')
  const [minScore, setMinScore] = usePersist<number>('sig_short_min6', 6)
  const [shortTypes, setShortTypes] = usePersist<string[] | null>('sig_short_types', null)      // null = every type except those that cannot be bought as such
  const [perSector, setPerSector] = usePersist<number>('sig_short_cap', 2)
  const [settings] = useSettings()

  const secById = useMemo(() => {
    const m = new Map<number, Row>()
    for (const s of securities as Row[]) m.set(Number(s.id), s)
    return m
  }, [securities])

  const fundamentalsById = useMemo(() => {
    const m = new Map<number, FundamentalScore>()
    for (const f of fundamentals as FundamentalScore[]) m.set(Number(f.securities_id), f)
    return m
  }, [fundamentals])

  const realizedById = useMemo(() => {
    const m = new Map<number, number>()
    for (const r of pnlData as Row[]) {
      const sid = r.securities_id != null ? Number(r.securities_id) : null
      if (sid == null) continue
      m.set(sid, (m.get(sid) ?? 0) + Number(r.realized_pnl_eur ?? 0))
    }
    return m
  }, [pnlData])

  // Merges in every Security Detail Overview field not already covered by the
  // signal query itself — Security Details (symbol/type/industry/currency/exchange),
  // My Holdings (shares held, cost basis, avg cost/share, realized P&L), and Quote
  // (open/prev close/high/low/52-week range/volume/avg volume/P-E/market cap/ann
  // div per share/ex-div date) — reusing the same getSecurities()/getPnl() data
  // Security Detail's own Overview tab is built from, rather than duplicating that
  // logic in the portfolio-signals SQL query.
  const rows = useMemo(() => (data as Signal[]).map(r => {
    const sec = secById.get(r.securities_id)
    const fs = fundamentalsById.get(r.securities_id)
    const qty = r.current_qty != null ? Number(r.current_qty) : null
    const costBasis = r.total_cost_eur != null ? Number(r.total_cost_eur) : null
    const prevClose = sec?.prev_close != null ? Number(sec.prev_close) : null
    const change = r.price_today != null && prevClose != null ? Number(r.price_today) - prevClose : null
    return {
      ...r,
      ma_rising: (() => {
        const a = maDir(r.ma50_chg_pct) === 'up', b = maDir(r.ma200_chg_pct) === 'up'
        return r.ma50_chg_pct == null && r.ma200_chg_pct == null ? null : a && b ? 'Both rising' : a ? 'MA50 rising' : b ? 'MA200 rising' : 'Neither'
      })(),
      unrealized_pnl_pct: r.unrealized_pnl_eur != null && costBasis != null && costBasis > 0
        ? Number(r.unrealized_pnl_eur) / costBasis * 100
        : null,
      ticker: sec?.ticker ?? null,
      sec_type: sec?.type ?? null,
      industry: sec?.industry ?? null,
      currency: sec?.currency ?? null,
      exchange: sec?.tv_exchange ?? null,
      shares_held: qty,
      cost_basis_eur: costBasis,
      avg_cost_per_share_eur: qty ? (costBasis ?? 0) / qty : null,
      realized_pnl_eur: realizedById.get(r.securities_id) ?? null,
      change,
      pct_change: change != null && prevClose ? (change / prevClose) * 100 : null,
      day_open: sec?.day_open != null ? Number(sec.day_open) : null,
      prev_close: prevClose,
      day_high: sec?.day_high != null ? Number(sec.day_high) : null,
      day_low: sec?.day_low != null ? Number(sec.day_low) : null,
      week52_high: sec?.week52_high != null ? Number(sec.week52_high) : null,
      week52_low: sec?.week52_low != null ? Number(sec.week52_low) : null,
      volume: sec?.volume != null ? Number(sec.volume) : null,
      avg_volume: sec?.avg_volume != null ? Number(sec.avg_volume) : null,
      trailing_pe: sec?.trailing_pe != null ? Number(sec.trailing_pe) : null,
      market_cap: sec?.market_cap != null ? Number(sec.market_cap) : null,
      dividend_rate: sec?.dividend_rate != null ? Number(sec.dividend_rate) : null,
      ex_dividend_date: sec?.ex_dividend_date ?? null,
      f_score: fs?.f_score ?? null,
      f_score_max: fs?.f_score_max ?? null,
      z_score: fs?.z_score ?? null,
      z_zone: fs?.z_zone ?? null,
    }
  }), [data, secById, fundamentalsById, realizedById, settings.trailingStopPct])

  // Shortlist: Buy candidates only — not held, verdict Buy, of the instrument types you choose (all but indexes, CDs and employee options by default),
  // a score of at least the minimum, best first, and at most N per sector so it is not ten versions of one bet (funds and securities with no sector are
  // not capped).
  const NOT_BOUGHT_AS_SUCH = ['Market Index', 'CD', 'Emp. Stock Opt.']
  const shortTypeList = useMemo(() => [...new Set(rows.filter(r => r.action === 'Buy' && Number(r.current_qty ?? 0) === 0).map(r => String(r.sec_type ?? '')).filter(Boolean))].sort(), [rows])
  const typeOn = (t: string) => shortTypes ? shortTypes.includes(t) : !NOT_BOUGHT_AS_SUCH.includes(t)
  const toggleType = (t: string) => setShortTypes(shortTypeList.filter(x => (x === t ? !typeOn(x) : typeOn(x))))
  const shortlist = useMemo(() => {
    const pool = rows
      .filter(r => Number(r.current_qty ?? 0) === 0 && r.action === 'Buy' && typeOn(String(r.sec_type ?? '')) && Number(r.action_score ?? -99) >= minScore)
      .sort((a, b) => Number(b.action_score) - Number(a.action_score))
    const per = new Map<string, number>()
    const kept = pool.filter(r => {
      const k = r.sector as string | null
      if (!k) return true
      if ((per.get(k) ?? 0) >= Math.max(perSector, 1)) return false
      per.set(k, (per.get(k) ?? 0) + 1)
      return true
    })
    return { kept, capped: pool.length - kept.length }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, minScore, perSector, shortTypes])

  const filtered = useMemo(() => {
    if (view === 'shortlist') return shortlist.kept
    return rows.filter(r => view !== 'open_only' || Number(r.current_value_eur ?? 0) > 0)
  }, [rows, view, shortlist])

  const [search, setSearch] = usePersist('sig_search', '')

  const signalStyle = (sig: string | null): string => {
    if (!sig) return ''
    const v = sig.toUpperCase()
    if (v.includes('CONVICTION SELL') || v.includes('UNDERPERFORM')) return 'text-red-900 font-bold'
    if (v.includes('SELL') || v.includes('CAUTION'))                  return 'text-red-600 font-bold'
    // Checked before the generic BUY/CONVICTION matches below, since this label
    // literally ends in "(Math: Buy)" — it must never read as a buy signal.
    if (v.includes('TREND BREAKDOWN'))                                return 'text-amber-700 font-bold'
    if (v.includes('HIGH CONVICTION BUY'))                            return 'text-green-900 font-bold'
    if (v.includes('STRONG') || v.includes('CONVICTION BUY'))        return 'text-green-700 font-bold'
    if (v.includes('BUY') || v.includes('UPGRADE'))                  return 'text-green-600 font-semibold'
    if (v.includes('CONTRARIAN'))                                     return 'text-orange-600 font-semibold'
    return 'text-slate-500'
  }

  const analystBadge = (v: string | null) => {
    if (!v) return null
    const color = v === 'strong_buy' ? 'bg-green-100 text-green-800'
      : v === 'buy' ? 'bg-emerald-50 text-emerald-700'
      : v === 'hold' ? 'bg-yellow-50 text-yellow-700'
      : v === 'sell' ? 'bg-red-50 text-red-700'
      : v === 'underperform' ? 'bg-red-100 text-red-900'
      : 'bg-slate-100 text-slate-600'
    return <span className={`text-xs px-1.5 py-0.5 rounded font-medium ${color}`}>{v.replace('_', ' ')}</span>
  }

  const pnlCellClass = (p: { value: unknown }) => p.value != null && Number(p.value) < 0 ? 'text-red-600' : p.value != null ? 'text-green-700' : ''
  const pctFmt = (v: unknown) => v != null ? `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(2)}%` : '—'
  const numFmt = (dec = 4) => (p: { value: unknown }) => p.value != null ? fmtNum(Number(p.value), dec) : '—'
  const eurFmt = (p: { value: unknown }) => p.value != null ? fmtEur(Number(p.value)) : '—'

  // Stable reference matters — see MarketData.tsx's identical colDefs comment:
  // onColumnResized/onColumnMoved persist column state and re-render this component,
  // and a fresh array literal every render would make ag-Grid treat columnDefs as
  // "changed" and reset it back to these defaults, undoing the user's own resize/reorder.
  const colDefs = useMemo(() => {
    const cols: ColDef[] = [
      { field: 'securities_name', headerName: 'Security', pinned: 'left', minWidth: 200, flex: 2,
        cellRenderer: (p: { value: string; data: Row }) => (
          <button onClick={() => navigate(`/securities/${p.data.securities_id}`)} className="text-blue-600 hover:underline text-left truncate w-full">{p.value}</button>
        ) },
      { field: 'ticker', headerName: 'Symbol', width: 90, cellStyle: { fontFamily: 'monospace' } },
      { field: 'final_signal', headerName: 'Final Signal', width: 160, sort: 'asc' as const,
        headerTooltip: 'Combined signal: math signal + analyst rating. Conviction signals appear when both agree.',
        cellClass: (p: { value: string | null }) => `text-xs font-semibold ${signalStyle(p.value)}` },
      { field: 'action', headerName: 'Action', width: 120,
        headerTooltip: 'A rules-based verdict from everything in this grid — trend (Golden/Death, MA200, MA50/MA200 direction, crosses, trailing stop), momentum and Sharpe, fair value and analyst target, F-Score and Z-Score. Held positions read Add / Hold / Reduce / Sell, others Buy / Watch / Avoid. It uses the 5-day average of the score and changes only after a clear, confirmed move, so it does not flap day to day (refreshed by the scheduler). A triggered trailing stop or a Death Cross never reads as a buy. A screen to review, not advice — see "Why" for the reasons.',
        cellClass: (p: { value: string | null }) => `text-xs font-semibold ${p.value === 'Add' || p.value === 'Buy' ? 'text-green-700' : p.value === 'Hold / Add' ? 'text-green-600' : p.value === 'Reduce' ? 'text-amber-700' : p.value === 'Sell' || p.value === 'Avoid' ? 'text-red-600' : 'text-slate-500'}`,
        valueFormatter: p => p.value ?? '—' },
      { field: 'action_score', headerName: 'Action Score', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110,
        headerTooltip: 'The 5-day average of the points behind Action: +6 or more Add/Buy, +3 to +5 Hold-Add/Buy, −2 to +2 Hold/Watch, −3 to −5 Reduce/Avoid, −6 or less Sell/Avoid.',
        valueFormatter: p => p.value != null ? `${Number(p.value) > 0 ? '+' : ''}${Number(p.value).toFixed(1)}` : '—',
        cellClass: (p: { value: unknown }) => `font-semibold ${Number(p.value ?? 0) > 0 ? 'text-green-700' : Number(p.value ?? 0) < 0 ? 'text-red-600' : 'text-slate-500'}` },
      { field: 'action_why', headerName: 'Why', width: 360, hide: true, tooltipField: 'action_why',
        headerTooltip: 'The factors behind Action, biggest first, each with its points.' },
      { field: 'recommendation_signal', headerName: 'Math Signal', width: 140,
        headerTooltip: 'Quantitative signal derived from Sharpe ratio and quality score.',
        cellClass: (p: { value: string | null }) => `text-xs font-semibold ${signalStyle(p.value)}` },
      { field: 'wall_street_view', headerName: 'Analyst View', width: 130,
        headerTooltip: 'Wall Street analyst consensus rating.',
        cellRenderer: (p: { value: string | null }) => analystBadge(p.value) },
      { field: 'current_value_eur', headerName: 'Value (€)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110,
        headerTooltip: 'Current market value of the position in EUR.', valueFormatter: eurFmt },
      { field: 'unrealized_pnl_eur', headerName: 'Unreal. P&L', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110,
        headerTooltip: 'Unrealized P&L: market value minus FIFO cost basis.', valueFormatter: eurFmt, cellClass: pnlCellClass },
      { field: 'unrealized_pnl_pct', headerName: 'P&L %', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 90,
        headerTooltip: 'Unrealized P&L as % of cost basis.', valueFormatter: p => pctFmt(p.value), cellClass: pnlCellClass },
      { field: 'realized_pnl_eur', headerName: 'Realized P&L', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120,
        headerTooltip: 'All-time realized P&L (FIFO), summed across every account this security has ever been held in.',
        valueFormatter: eurFmt, cellClass: pnlCellClass },
      { field: 'shares_held', headerName: 'Shares Held', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Current quantity held across all accounts.', valueFormatter: numFmt(4) },
      { field: 'cost_basis_eur', headerName: 'Cost Basis (€)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110,
        headerTooltip: 'FIFO cost basis in EUR.', valueFormatter: eurFmt },
      { field: 'avg_cost_per_share_eur', headerName: 'Avg Cost/Share (€)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 130, hide: true,
        headerTooltip: 'Cost basis divided by shares held, in EUR.', valueFormatter: numFmt(4) },
      { field: 'change', headerName: 'Change', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true,
        headerTooltip: 'Price change vs previous close, in the security’s own currency.', valueFormatter: numFmt(4), cellClass: pnlCellClass },
      { field: 'pct_change', headerName: '% Change', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true,
        headerTooltip: 'Price change vs previous close, as a percentage.', valueFormatter: p => pctFmt(p.value), cellClass: pnlCellClass },
      { field: 'fwd_yield_pct', headerName: 'Fwd Yield %', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110,
        headerTooltip: 'Forward dividend yield based on analyst estimates.',
        valueFormatter: p => p.value != null && Number(p.value) > 0 ? `${Number(p.value).toFixed(2)}%` : '—', cellClass: () => 'text-blue-700' },
      { field: 'sharpe_ratio', headerName: 'Sharpe', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 90,
        headerTooltip: 'Sharpe ratio: excess return divided by annual volatility.',
        valueFormatter: p => p.value != null ? Number(p.value).toFixed(2) : '—',
        cellClass: (p: { value: unknown }) => `font-semibold ${Number(p.value ?? 0) >= 1 ? 'text-green-700' : Number(p.value ?? 0) < 0 ? 'text-red-600' : 'text-slate-600'}` },
      { field: 'quality_score', headerName: 'Quality', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 90,
        headerTooltip: 'Quality score: composite momentum (50% 1M + 30% 3M + 20% 1Y return).',
        valueFormatter: p => p.value != null ? Number(p.value).toFixed(2) : '—' },
      { field: 'vol_1y_ann', headerName: 'Volatility (1Y)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120,
        headerTooltip: 'Annualized volatility over the last 1 year.',
        valueFormatter: p => p.value != null ? `${Number(p.value).toFixed(2)}%` : '—' },
      { field: 'vol_1m_ann', headerName: 'Volatility (1M)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120, hide: true,
        headerTooltip: 'Annualized volatility over the last 1 month.',
        valueFormatter: p => p.value != null ? `${Number(p.value).toFixed(2)}%` : '—' },
      { field: 'vol_3m_ann', headerName: 'Volatility (3M)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120, hide: true,
        headerTooltip: 'Annualized volatility over the last 3 months.',
        valueFormatter: p => p.value != null ? `${Number(p.value).toFixed(2)}%` : '—' },
      { field: 'vol_ytd_ann', headerName: 'Volatility (YTD)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120, hide: true,
        headerTooltip: 'Annualized volatility year-to-date.',
        valueFormatter: p => p.value != null ? `${Number(p.value).toFixed(2)}%` : '—' },
      { field: 'price_today', headerName: 'Price', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Most recent available market price, in the security’s own currency.', valueFormatter: numFmt(4) },
      { field: 'day_open', headerName: 'Open', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true, valueFormatter: numFmt(4) },
      { field: 'prev_close', headerName: 'Prev Close', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true, valueFormatter: numFmt(4) },
      { field: 'day_high', headerName: 'Day High', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true, valueFormatter: numFmt(4) },
      { field: 'day_low', headerName: 'Day Low', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true, valueFormatter: numFmt(4) },
      { field: 'high_3y', headerName: '3Y High', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Highest price in the last 3 years (post-split adjusted).', valueFormatter: numFmt(4) },
      { field: 'pct_from_high_3y', headerName: '% from High', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110,
        headerTooltip: 'Current price vs 3-year high as a percentage.', valueFormatter: p => pctFmt(p.value),
        cellClass: (p: { value: unknown }) => Number(p.value ?? 0) >= 0 ? 'text-green-700' : 'text-red-600' },
      { field: 'low_3y', headerName: '3Y Low', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Lowest price in the last 3 years (post-split adjusted).', valueFormatter: numFmt(4) },
      { field: 'pct_from_low_3y', headerName: '% from Low', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110,
        headerTooltip: 'Current price vs 3-year low as a percentage.', valueFormatter: p => pctFmt(p.value),
        cellClass: (p: { value: unknown }) => Number(p.value ?? 0) >= 0 ? 'text-green-700' : 'text-red-600' },
      { field: 'ma_trend', headerName: 'MA Trend', width: 110,
        headerTooltip: '50-day MA vs 200-day MA regime: Golden (bullish, 50 above 200) or Death (bearish, 50 below 200).',
        cellClass: (p: { value: string | null }) => `text-xs font-semibold ${p.value === 'Golden' ? 'text-green-700' : p.value === 'Death' ? 'text-red-600' : 'text-slate-400'}`,
        valueFormatter: p => p.value ?? '—' },
      { field: 'ma50_chg_pct', headerName: 'MA50 Direction', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 130,
        headerTooltip: `Where the 50-day average is heading: its change over the last week (5 trading days). ▲ rising, ▼ falling, ▬ flat (within ±${MA_FLAT_PCT}%). Sort or filter (e.g. greater than 0) to find the rising ones.`,
        cellClass: maDirCell, valueFormatter: maDirFmt },
      { field: 'ma200_chg_pct', headerName: 'MA200 Direction', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 140,
        headerTooltip: `Where the 200-day average is heading: its change over the last week (5 trading days). ▲ rising, ▼ falling, ▬ flat (within ±${MA_FLAT_PCT}%). Needs 200+ days of prices plus a week.`,
        cellClass: maDirCell, valueFormatter: maDirFmt },
      { field: 'ma_rising', headerName: 'MA Rising', width: 130,
        headerTooltip: 'Which of the two averages are rising: Both rising, MA50 rising, MA200 rising, or Neither. Filter on it to list, for example, every security whose MA50 and/or MA200 points up.',
        cellClass: (p: { value: string | null }) => `text-xs font-semibold ${p.value === 'Both rising' ? 'text-green-700' : p.value === 'Neither' ? 'text-red-600' : p.value ? 'text-amber-600' : 'text-slate-400'}`,
        valueFormatter: p => p.value ?? '—' },
      { field: 'ma_cross_event', headerName: 'Cross Event', width: 120, hide: true,
        headerTooltip: 'Set only on the trading day the 50/200-day MAs actually crossed — a golden cross (buy signal) or death cross (sell/avoid signal).',
        cellClass: (p: { value: string | null }) => `text-xs font-semibold ${p.value === 'Golden Cross' ? 'text-green-700' : p.value === 'Death Cross' ? 'text-red-600' : ''}`,
        valueFormatter: p => p.value ?? '—' },
      { field: 'ma50', headerName: 'MA50', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true,
        headerTooltip: '50-day simple moving average.', valueFormatter: numFmt(4) },
      { field: 'ma200', headerName: 'MA200', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true,
        headerTooltip: '200-day simple moving average — the classic long-term trend filter.', valueFormatter: numFmt(4) },
      { field: 'above_ma200', headerName: 'Above MA200', width: 120, hide: true,
        headerTooltip: 'Whether the current price is above (hold/add) or below (avoid/exit) its 200-day MA.',
        cellClass: (p: { value: boolean | null }) => `text-xs font-semibold ${p.value === true ? 'text-green-700' : p.value === false ? 'text-red-600' : 'text-slate-400'}`,
        valueFormatter: p => p.value == null ? '—' : p.value ? 'Above' : 'Below',
        // Default text filter matches the raw boolean value ("true"/"false"), not the
        // "Above"/"Below" the cell actually shows — filterValueGetter aligns the two.
        filterValueGetter: (p: { data: { above_ma200: boolean | null } }) =>
          p.data.above_ma200 == null ? '—' : p.data.above_ma200 ? 'Above' : 'Below' },
      { field: 'trailing_stop_triggered', headerName: 'Trailing Stop', width: 130,
        headerTooltip: 'Triggered when price has fallen its Stop % or more from its own trailing 1-year high; the date is when the current run below the stop began (Tools → System → App Settings → Trailing Stop).',
        cellClass: (p: { value: boolean | null }) => `text-xs font-semibold ${p.value === true ? 'text-red-600' : p.value === false ? 'text-slate-400' : ''}`,
        valueFormatter: (p: { value: boolean | null; data?: { trailing_stop_since?: string | null } }) => p.value == null ? '—' : p.value
          ? `🔻 since ${p.data?.trailing_stop_since ? fmtDate(p.data.trailing_stop_since) : '?'}` : 'OK',
        filterValueGetter: (p: { data: { trailing_stop_triggered: boolean | null } }) =>
          p.data.trailing_stop_triggered == null ? '—' : p.data.trailing_stop_triggered ? '🔻 Triggered' : 'OK' },
      { field: 'trailing_stop_pct', headerName: 'Stop %', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 90, hide: true,
        headerTooltip: "This security's stop distance below its 1-year high: by default 2 × its 1-year volatility × √(3/12), between the minimum and maximum set in App Settings.", valueFormatter: numFmt(1) },
      { field: 'trailing_stop_since', headerName: 'Stop Since', width: 110, hide: true,
        headerTooltip: 'The first day of the current run below the trailing stop.', valueFormatter: (p: { value: string | null }) => p.value ? fmtDate(p.value) : '' },
      { field: 'trailing_stop_price', headerName: 'Stop Price', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true,
        headerTooltip: 'Trailing 1-year high minus the Stop %.', valueFormatter: numFmt(4) },
      { field: 'trailing_high_1y', headerName: '1Y High', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100, hide: true,
        headerTooltip: 'Highest price in the last 1 year (post-split adjusted) — the reference price for the Trailing Stop.', valueFormatter: numFmt(4) },
      { field: 'week52_high', headerName: '52-Week High', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120, hide: true, valueFormatter: numFmt(4) },
      { field: 'week52_low', headerName: '52-Week Low', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 120, hide: true, valueFormatter: numFmt(4) },
      { field: 'volume', headerName: 'Volume', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110, hide: true,
        valueFormatter: p => p.value != null ? Number(p.value).toLocaleString() : '—' },
      { field: 'avg_volume', headerName: 'Avg Vol', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110, hide: true,
        valueFormatter: p => p.value != null ? Number(p.value).toLocaleString() : '—' },
      { field: 'trailing_pe', headerName: 'P/E', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 90, hide: true, valueFormatter: numFmt(2) },
      { field: 'market_cap', headerName: 'Market Cap', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 140, hide: true,
        valueFormatter: p => p.value != null ? Number(p.value).toLocaleString() : '—' },
      { field: 'dividend_rate', headerName: 'Ann Div/Shr', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 110, hide: true, valueFormatter: numFmt(4) },
      { field: 'ex_dividend_date', headerName: 'Ex-Div Date', width: 110, hide: true,
        valueFormatter: p => typeof p.value === 'string' ? fmtDateOrMonth(p.value) : '—' },
      { field: 'sec_type', headerName: 'Type', width: 100, hide: true },
      { field: 'industry', headerName: 'Industry', width: 160, hide: true },
      { field: 'sector', headerName: 'Sector', width: 150,
        headerTooltip: "The security's sector — what the Shortlist's max per sector counts." },
      { field: 'currency', headerName: 'Currency', width: 90, hide: true, cellRenderer: CurrencyCell },
      { field: 'exchange', headerName: 'Exchange', width: 100, hide: true },
      { field: 'upside_pct', headerName: 'Upside %', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Analyst target price vs current price — expected upside.', valueFormatter: p => pctFmt(p.value),
        cellClass: (p: { value: unknown }) => `font-semibold ${Number(p.value ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}` },
      { field: 'target_price', headerName: 'Target', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Analyst consensus target price.', valueFormatter: p => p.value != null ? Number(p.value).toFixed(2) : '—' },
      { field: 'fair_value_upside_pct', headerName: 'vs Fair Value %', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 130,
        headerTooltip: "Oikos's own fair-value estimate vs current price — this security's own historical median P/E times its current normalized EPS. Approximates the idea behind services like GuruFocus's GF Value, not a reproduction of their actual (undisclosed) formula. Blank for bonds/ETFs/crypto or loss-making companies.",
        valueFormatter: p => pctFmt(p.value),
        cellClass: (p: { value: unknown }) => `font-semibold ${Number(p.value ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}` },
      { field: 'fair_value', headerName: 'Fair Value (Est.)', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 130,
        headerTooltip: "Oikos's own fair-value estimate: historical median P/E × current normalized EPS. See vs Fair Value % for the full explanation.",
        valueFormatter: p => p.value != null ? Number(p.value).toFixed(2) : '—' },
      { field: 'f_score', headerName: 'F-Score', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Piotroski F-Score: 9 fundamental tests of profitability, leverage/liquidity, and operating efficiency, comparing the two most recent fiscal years on file — higher is fundamentally stronger. Stocks only, and only once financial statements are cached (Tools → Scheduled Tasks → Securities Fundamentals). A test whose inputs are missing is left out of both the score and the max shown after the slash.',
        valueFormatter: (p: { value: unknown; data: Row }) => p.value != null ? `${p.value}/${p.data.f_score_max ?? 9}` : '—',
        cellClass: (p: { value: unknown }) => {
          if (p.value == null) return 'text-slate-400'
          const v = Number(p.value)
          return v >= 7 ? 'text-green-700 font-semibold' : v <= 2 ? 'text-red-600 font-semibold' : 'text-slate-600'
        } },
      { field: 'z_score', headerName: 'Z-Score', type: 'numericColumn', filter: 'agNumberColumnFilter', width: 100,
        headerTooltip: 'Altman Z-Score — bankruptcy-risk gauge from balance-sheet/income-statement ratios plus current market cap. Above 2.99: Safe Zone. 1.81-2.99: Grey Zone. Below 1.81: Distress Zone. Designed for public manufacturing companies — treat with more caution for financials, utilities, and other asset-light or heavily-regulated sectors.',
        valueFormatter: p => p.value != null ? Number(p.value).toFixed(2) : '—',
        cellClass: (p: { value: unknown; data: Row }) => {
          const zone = p.data.z_zone
          return zone === 'Safe' ? 'text-green-700 font-semibold'
            : zone === 'Distress' ? 'text-red-600 font-semibold'
            : zone === 'Grey' ? 'text-amber-600 font-semibold'
            : 'text-slate-400'
        } },
      { field: 'z_zone', headerName: 'Z-Zone', width: 100, hide: true,
        headerTooltip: 'Altman Z-Score risk zone: Safe (>2.99), Grey (1.81-2.99), or Distress (<1.81).',
        valueFormatter: p => p.value ?? '—' },
    ]
    return cols
  }, [navigate, settings.trailingStopPct]) // eslint-disable-line react-hooks/exhaustive-deps
  const gridCols = useGridColumnState('portfolio-action-signals', colDefs)
  const gridFilter = useGridFilterState('portfolio-action-signals')
  const gridScroll = useGridScrollState('portfolio-action-signals')
  const { gridApi, onGridReady } = useGridApi(api => {
    if (gridFilter.filterModel) api.setFilterModel(gridFilter.filterModel)
  })

  // Switching to the shortlist sorts it best-first (the Action Score column, descending)
  useEffect(() => {
    if (view === 'shortlist' && gridApi) gridApi.applyColumnState({ state: [{ colId: 'action_score', sort: 'desc' }], defaultState: { sort: null } })
  }, [view, gridApi])

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="space-y-4">
      {/* Filter + Search */}
      <div className="flex flex-wrap items-center gap-1.5">
        {([
          ['all',       'Show All'],
          ['open_only', 'Open Positions Only'],
          ['shortlist', 'Shortlist'],
        ] as const).map(([v, label]) => (
          <button key={v} onClick={() => setView(v)}
            className={`px-3 py-1.5 text-xs rounded border font-medium ${view === v ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
            {label}
          </button>
        ))}
        {view === 'shortlist' && (
          <span className="inline-flex items-center gap-1.5 text-xs text-slate-500" title="Buy candidates you do not hold: verdict Buy, of the chosen types, best score first, at most N per sector">
            score at least
            <input type="number" step="0.5" value={minScore} onChange={e => setMinScore(Number(e.target.value))} className="w-14 px-1.5 py-1 text-xs border border-slate-300 rounded" />
            max per sector
            <input type="number" min={1} step={1} value={perSector} onChange={e => setPerSector(Math.max(1, Number(e.target.value)))} className="w-12 px-1.5 py-1 text-xs border border-slate-300 rounded" />
            {shortTypeList.map(t => (
              <label key={t} className="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" className="rounded" checked={typeOn(t)} onChange={() => toggleType(t)} />{t}</label>
            ))}
            <span className="text-slate-400">{shortlist.kept.length} shown{shortlist.capped ? `, ${shortlist.capped} held back by the sector cap` : ''}</span>
          </span>
        )}
        <input
          type="text"
          placeholder="Search…"
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="px-2.5 py-1.5 text-xs border border-slate-300 rounded w-44 focus:outline-none focus:border-blue-400"
        />
        {gridFilter.hasFilters && (
          <button onClick={() => gridFilter.clearFilters(gridApi)}
            className="px-3 py-1.5 text-xs rounded border font-medium border-slate-300 text-slate-600 hover:bg-slate-50">
            ✕ Clear Filters
          </button>
        )}
        <ColumnsMenu columns={gridCols.columns} onToggle={gridCols.toggleColumn} />
        <CopyToExcelButton gridApi={gridApi} />
      </div>

      <div className="ag-theme-alpine" style={{ height: 'calc(100dvh - 300px)', width: '100%' }}>
        <AppGrid
          theme="legacy"
          onGridReady={onGridReady}
          rowData={filtered}
          columnDefs={gridCols.colDefs}
          defaultColDef={PORTFOLIO_SIGNALS_DEFAULT_COL_DEF}
          columnTypes={AG_GRID_COLUMN_TYPES}
          quickFilterText={search}
          initialState={gridScroll.initialState}
          onStateUpdated={gridScroll.onStateUpdated}
          onColumnMoved={gridCols.onColumnMoved}
          onColumnResized={gridCols.onColumnResized}
          onSortChanged={gridCols.onSortChanged}
          onFilterChanged={gridFilter.onFilterChanged}
          getRowClass={(p: { data?: Row }) => Number(p.data?.current_value_eur ?? 0) === 0 ? 'opacity-60' : ''}
        />
      </div>
    </div>
  )
}

// ── Action Backtest Tab ───────────────────────────────────────────────────────
// Does the Action score work? The score at each month-end (or each day of the daily log) against what the prices did next, measured against a
// benchmark. Runs in the background on the server (data/action_backtest.py) and is polled here.
type BtHorizon = { n: number; mean: number | null; median: number | null; hit: number | null }
type BtGroup = { name: string; n: number; h: Record<string, BtHorizon> }
type BtResult = {
  mode: string; scope: string; samples: number; securities: number; from?: string; to?: string
  benchmark: { id: number; name: string } | null; groups: BtGroup[]; by_score: { score: number; n: number; h: Record<string, BtHorizon> }[]
  timeline: { date: string; score: number | null; '3m': number | null; '6m': number | null; '12m': number | null }[]; notes: string[]
  verdict?: { horizon: string; level: 'works' | 'weak' | 'inverted'; headline: string; lines: string[] } | null
  best_worst?: { horizon: string; tested: number; score_cuts: [number, number]; rows: BtSecurity[] } | null
}
type BtSecurity = { id: number; name: string; n: number; excess: number | null; ret: number | null; hit: number | null; avg_score: number | null; last_score: number | null }
const BT_HORIZONS = ['3m', '6m', '12m'] as const

function ActionBacktestTab() {
  const { isDark } = useTheme()
  const [scope, setScope] = usePersist<'all' | 'holdings' | 'accounts' | 'security'>('ab_scope', 'all')
  const [mode, setMode] = usePersist<'price' | 'log'>('ab_mode', 'price')
  const [bench, setBench] = usePersist<string>('ab_bench', 'default')
  const [secId, setSecId] = usePersist<number>('ab_security', 0)
  const [topN, setTopN] = usePersist<number>('ab_top_n', 10)
  const [secFilter, setSecFilter] = useState('')
  const [accountIds, setAccountIds] = useState<number[] | undefined>(undefined)
  const [result, setResult] = useState<BtResult | null>(null)
  const [running, setRunning] = useState<{ stage: string; seconds: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { data: securities = [] } = useQuery({ queryKey: ['securities'], queryFn: () => getSecurities() })
  const secs = (securities as Row[]).filter(s => s.is_active !== false)
  const byName = (a: Row, b: Row) => String(a.name).localeCompare(String(b.name))

  const run = async () => {
    setError(null); setResult(null); setRunning({ stage: 'Starting…', seconds: 0 })
    try {
      const body: Record<string, unknown> = { mode, scope, account_ids: scope === 'accounts' ? accountIds : undefined, securities_id: scope === 'security' ? secId : undefined }
      if (bench !== 'default') body.benchmark_id = Number(bench)
      const { job_id } = (await api.post('/reports/action-backtest', body)).data as { job_id: string }
      for (;;) {
        await new Promise(r => setTimeout(r, 1500))
        const j = (await api.get(`/reports/action-backtest/${job_id}`)).data as { status: string; stage: string; seconds: number; result?: BtResult; error?: string }
        if (j.status === 'running') { setRunning({ stage: j.stage, seconds: j.seconds }); continue }
        if (j.status === 'error') setError(j.error ?? 'The back-test failed.')
        else setResult(j.result ?? null)
        break
      }
    } catch (e) {
      setError((e as { response?: { data?: { detail?: string } } }).response?.data?.detail ?? 'The back-test could not be started.')
    } finally { setRunning(null) }
  }

  const cell = (h: BtHorizon) => h.n === 0 || h.mean == null
    ? <span className="text-slate-300">not yet</span>
    : <span title={`${h.n} cases`}>
        <span className="tabular-nums">{h.mean >= 0 ? '+' : ''}{h.mean.toFixed(1)}</span><span className="text-slate-400"> / </span>
        <span className="tabular-nums">{(h.median ?? 0) >= 0 ? '+' : ''}{(h.median ?? 0).toFixed(1)}</span>
        <span className={`ml-2 font-semibold tabular-nums ${(h.hit ?? 0) >= 55 ? 'text-green-600' : (h.hit ?? 0) < 45 ? 'text-red-600' : 'text-slate-600'}`}>{(h.hit ?? 0).toFixed(0)}%</span>
      </span>

  const filteredSecs = secs.filter(s => !secFilter || `${s.name} ${s.ticker}`.toLowerCase().includes(secFilter.toLowerCase())).sort(byName).slice(0, 300)

  const pp = (v: number | null) => v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}`
  // Did the score see it coming? A security's typical score is "high" in the upper third of the tested securities, "low" in the lower third.
  // Among the best, a low score is a miss and a high one a call; among the worst, the other way round. The middle third says nothing either way.
  const scoreCall = (r: BtSecurity, best: boolean, cuts: [number, number]): 'called' | 'missed' | null => {
    if (r.avg_score == null) return null
    const high = r.avg_score >= cuts[1], low = r.avg_score <= cuts[0]
    return high ? (best ? 'called' : 'missed') : low ? (best ? 'missed' : 'called') : null
  }
  const securityTable = (rows: BtSecurity[], title: string, tone: string, best: boolean, cuts: [number, number]) => (
    <div className="min-w-0">
      <div className={`rounded-lg px-4 py-2 mb-2 text-sm font-medium ${tone}`}>{title}</div>
      <table className="w-full text-sm">
        <thead><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
          <th className="px-3 py-2 text-left whitespace-nowrap">Security</th>
          <th className="px-3 py-2 text-right whitespace-nowrap" title="Average of the security's return minus the benchmark's over the horizon, across every date tested, in percentage points.">Excess</th>
          <th className="px-3 py-2 text-right whitespace-nowrap" title="Share of the dates on which the security beat the benchmark.">Beat it</th>
          <th className="px-3 py-2 text-right whitespace-nowrap" title="Average Action score it had on the dates tested, and the latest one.">Score avg → now</th>
          <th className="px-3 py-2 text-left whitespace-nowrap" title="Whether its typical score pointed the right way: high for the best, low for the worst = called it; the opposite = missed it.">Score</th>
        </tr></thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map(r => {
            const call = scoreCall(r, best, cuts)
            return (
              <tr key={r.id} className={call === 'missed' ? 'bg-amber-50 hover:bg-amber-100' : 'hover:bg-slate-50'}>
                <td className="px-3 py-2 font-medium w-full max-w-0 min-w-[8rem] truncate" title={`${r.name} — ${r.n} dates tested`}><SecLink id={r.id}>{r.name}</SecLink></td>
                <td className={`px-3 py-2 text-right tabular-nums font-semibold whitespace-nowrap ${(r.excess ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{pp(r.excess)} pp</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{r.hit == null ? '—' : `${r.hit.toFixed(0)}%`}</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-slate-500">{r.avg_score == null ? '—' : r.avg_score.toFixed(1)} → {r.last_score == null ? '—' : r.last_score.toFixed(0)}</td>
                <td className="px-3 py-2 whitespace-nowrap text-xs font-medium">
                  {call === 'missed' ? <span className="text-amber-700" title={best ? 'It beat the benchmark although its typical score was low.' : 'It trailed the benchmark although its typical score was high.'}>⚠ missed</span>
                    : call === 'called' ? <span className="text-green-700" title={best ? 'It beat the benchmark and its typical score was high.' : 'It trailed the benchmark and its typical score was low.'}>✓ called it</span>
                    : <span className="text-slate-400" title="Its typical score was in the middle third — neither high nor low.">—</span>}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 max-w-3xl">
        Does the Action score work? For each month-end since 2016 (or each day of the log) it takes the score a security had, then looks at what it returned over
        the next 3, 6 and 12 months <i>in excess of the benchmark</i> — +5 means it beat the benchmark by 5 percentage points. Each row is a group of cases with a similar score.
        A score that works shows better numbers in the higher-scoring rows; a hit rate near 50% is a coin flip.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-slate-500">Test
          <select className="block mt-0.5 border border-slate-300 rounded px-2 py-1.5 text-sm" value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
            <option value="all">All stocks and ETFs I follow</option>
            <option value="holdings">What I hold now</option>
            <option value="accounts">Chosen accounts</option>
            <option value="security">One security</option>
          </select>
        </label>
        <label className="text-xs text-slate-500 max-w-full">Score from
          <select className="block mt-0.5 border border-slate-300 rounded px-2 py-1.5 text-sm max-w-full" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
            <option value="price">Price-driven points, since 2016 (available now)</option>
            <option value="log">The daily log — the whole score (fills as time passes)</option>
          </select>
        </label>
        <label className="text-xs text-slate-500 max-w-full">Benchmark
          <select className="block mt-0.5 border border-slate-300 rounded px-2 py-1.5 text-sm max-w-[min(20rem,100%)]" value={bench} onChange={e => setBench(e.target.value)}>
            <option value="default">My default (Tools → App Settings → Benchmark)</option>
            <option value="0">The average of what is tested</option>
            {(['ETF', 'Market Index', 'Stock'] as const).map(t => (
              <optgroup key={t} label={t === 'ETF' ? 'ETFs' : t === 'Market Index' ? 'Indexes' : 'Stocks'}>
                {secs.filter(s => String(s.type) === t).sort(byName).map(s => <option key={String(s.id)} value={String(s.id)}>{String(s.name)}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        {scope === 'security' && (
          <div className="flex items-end gap-2">
            <label className="text-xs text-slate-500">Find
              <input className="block mt-0.5 border border-slate-300 rounded px-2 py-1.5 text-sm w-36" placeholder="name or ticker" value={secFilter} onChange={e => setSecFilter(e.target.value)} />
            </label>
            <select className="border border-slate-300 rounded px-2 py-1.5 text-sm max-w-xs" value={secId || ''} onChange={e => setSecId(Number(e.target.value))}>
              <option value="">Choose a security…</option>
              {filteredSecs.map(s => <option key={String(s.id)} value={String(s.id)}>{String(s.name)}{s.ticker ? ` (${String(s.ticker)})` : ''}</option>)}
            </select>
          </div>
        )}
        <Button onClick={run} disabled={!!running || (scope === 'security' && !secId) || (scope === 'accounts' && !(accountIds && accountIds.length))}>{running ? 'Running…' : 'Run back-test'}</Button>
      </div>
      {scope === 'accounts' && <PortfolioPresetBar reportScope="action_backtest" eligibleTypes={INV_ACCOUNT_TYPES} onChange={setAccountIds} />}

      {running && <div className="flex items-center gap-2 text-sm text-slate-500"><Spinner size={14} /> {running.stage} <span className="text-slate-400">({running.seconds}s — all securities takes a couple of minutes, one account or security a few seconds)</span></div>}
      {error && <p className="text-sm text-red-600">{error}</p>}

      {result && (
        <div className="space-y-4">
          <p className="text-sm text-slate-600">
            {result.samples.toLocaleString()} observations · {result.securities} securit{result.securities === 1 ? 'y' : 'ies'}{result.from ? ` · ${fmtDateOrMonth(result.from)} → ${fmtDateOrMonth(result.to)}` : ''} · benchmark: <b>{result.benchmark?.name ?? '—'}</b>
          </p>
          {result.notes.length > 0 && (
            <Notice className="max-w-4xl"><ul className="space-y-0.5 list-disc pl-4">{result.notes.map(n => <li key={n}>{n}</li>)}</ul></Notice>
          )}
          {result.verdict && (
            <Notice className="max-w-4xl" level={result.verdict.level === 'works' ? 'ok' : result.verdict.level === 'inverted' ? 'critical' : 'info'} title={`What this says — ${result.verdict.headline}`}>
              {result.verdict.lines.map(l => <p key={l}>{l}</p>)}
            </Notice>
          )}
          {result.groups.length > 0 && (
            <div className="overflow-x-auto">
              <table className="text-sm">
                <thead>
                  <tr className="text-xs text-slate-500 border-b border-slate-200">
                    <th className="text-left py-1 pr-6">Group (score on that date)</th><th className="text-right px-3">Cases</th>
                    {BT_HORIZONS.map(h => <th key={h} className="text-left px-4">{({ '3m': 'After 3 months', '6m': 'After 6 months', '12m': 'After 12 months' })[h]}<span className="block font-normal text-slate-400">average / median excess · % beat it</span></th>)}
                  </tr>
                </thead>
                <tbody>
                  {result.groups.map(g => (
                    <tr key={g.name} className={`border-b border-slate-100 ${g.name === 'All' ? 'font-semibold bg-slate-50' : ''}`}>
                      <td className="py-1 pr-6">{g.name}</td><td className="text-right px-3 tabular-nums">{g.n.toLocaleString()}</td>
                      {BT_HORIZONS.map(h => <td key={h} className="px-4">{cell(g.h[h])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {result.by_score.length > 1 && (
            <Plot
              data={(['6m', '12m'] as const).map((h, i) => ({
                type: 'bar', name: `${h}: beat the benchmark (%)`, x: result.by_score.map(r => `${r.score}`), y: result.by_score.map(r => r.h[h].hit),
                marker: { color: i ? '#2563eb' : '#f59e0b' },
                hovertemplate: result.by_score.map(r => `score ${r.score}<br>${r.n} cases<br>${r.h[h].hit ?? '—'}% beat it<extra>${h}</extra>`),
              }))}
              layout={{ title: { text: 'Share of cases that beat the benchmark, by score (dotted line = 50%, a coin flip)', font: { size: 12 } }, height: 300, barmode: 'group', margin: { t: 40, r: 10, b: 40, l: 45 }, yaxis: { title: { text: '% beating the benchmark' }, range: [30, 70] }, xaxis: { title: { text: 'score' } },
                shapes: [{ type: 'line', xref: 'paper', x0: 0, x1: 1, y0: 50, y1: 50, line: { color: '#94a3b8', dash: 'dot' } }], legend: { orientation: 'h', y: -0.3 }, ...plotLayout(isDark) }}
              config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} useResizeHandler />
          )}
          {result.best_worst && (() => {
            const bw = result.best_worst
            const n = Math.max(1, Math.min(topN, Math.floor(bw.rows.length / 2)))
            const best = bw.rows.slice(0, n), worst = bw.rows.slice(-n).reverse()
            const tally = (rows: BtSecurity[], isBest: boolean) => rows.map(r => scoreCall(r, isBest, bw.score_cuts))
            const calls = [...tally(best, true), ...tally(worst, false)]
            const called = calls.filter(c => c === 'called').length, missed = calls.filter(c => c === 'missed').length
            return (
              <div className="space-y-2">
                <div className="flex flex-wrap items-end gap-x-6 gap-y-1">
                  <p className="text-sm font-semibold text-slate-700">Best and worst against the benchmark
                    <span className="font-normal text-slate-500"> — over {({ '3m': '3', '6m': '6', '12m': '12' } as Record<string, string>)[bw.horizon]} months, averaged across every date tested ({bw.tested} securities with enough history)</span></p>
                  <div className="flex items-center gap-1 text-xs text-slate-500">Show
                    <button onClick={() => setTopN(Math.max(3, n - 1))} className="px-2 py-0.5 rounded border border-slate-300 hover:bg-slate-50">−</button>
                    <span className="w-8 text-center tabular-nums text-sm text-slate-700">{n}</span>
                    <button onClick={() => setTopN(Math.min(50, n + 1))} className="px-2 py-0.5 rounded border border-slate-300 hover:bg-slate-50">+</button>
                    each
                  </div>
                </div>
                <div className="text-xs text-slate-500 max-w-4xl space-y-1">
                  <p><b>Excess</b> — average return minus the benchmark's, in percentage points. <b>Beat it</b> — on how many dates it did better than the benchmark. <b>Score avg → now</b> — the Action score it typically had on those dates, and has today.</p>
                  <p><b>Score</b> asks: did the score point the right way? The tested securities are split by their typical score into a lower, a middle and an upper third.
                    <span className="text-green-700 font-medium"> ✓ called it</span> — a best security whose typical score was in the upper third, or a worst one in the lower third.
                    <span className="text-amber-700 font-medium"> ⚠ missed</span> (row highlighted) — a best one that the score rated in the lower third, or a worst one it rated in the upper third:
                    the score would have steered you the wrong way. In the {n * 2} shown, the score <b>called {called}</b> and <b>missed {missed}</b>; the rest sat in the middle third. If the score worked, "called" would clearly outnumber "missed".</p>
                </div>
                <div className="grid grid-cols-2 gap-6">
                  {securityTable(best, '🏆 Best', 'bg-green-50 border border-green-100 text-green-700', true, bw.score_cuts)}
                  {securityTable(worst, '📉 Worst', 'bg-red-50 border border-red-100 text-red-600', false, bw.score_cuts)}
                </div>
              </div>
            )
          })()}
          {result.timeline.length > 0 && (
            <Plot
              data={[
                { type: 'bar', name: '6-month excess (pp)', x: result.timeline.map(t => t.date), y: result.timeline.map(t => t['6m']), marker: { color: '#94a3b8' }, yaxis: 'y2', opacity: 0.6 },
                { type: 'scatter', mode: 'lines+markers', name: 'Score', x: result.timeline.map(t => t.date), y: result.timeline.map(t => t.score), line: { color: '#2563eb', width: 2 } },
              ]}
              layout={{ height: 300, margin: { t: 10, r: 50, b: 40, l: 45 }, yaxis: { title: { text: 'score' } }, yaxis2: { overlaying: 'y', side: 'right', title: { text: '6m excess (pp)' }, showgrid: false },
                legend: { orientation: 'h', y: -0.2 }, ...plotLayout(isDark) }}
              config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} useResizeHandler />
          )}
        </div>
      )}
    </div>
  )
}

// ── Securities Section ────────────────────────────────────────────────────────
function SecuritiesSection() {
  const [tab, setTab] = usePersist('sec_tab', 'Price Changes')
  const { isAdmin } = useRole()
  const TABS = ['Price Changes', 'Volatility', 'Investment Signals', 'Portfolio Action Signals', 'Action Backtest'].filter(t => isAdmin || t !== 'Action Backtest')
  return (
    <div>
      <SubTabs tabs={TABS} active={tab} onChange={setTab} />
      {tab === 'Price Changes'             && <PriceChangesTab />}
      {tab === 'Volatility'                && <VolatilityTab />}
      {tab === 'Investment Signals'        && <InvestmentSignalsTab />}
      {tab === 'Portfolio Action Signals'  && <PortfolioActionSignalsTab />}
      {tab === 'Action Backtest'           && <ActionBacktestTab />}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 5. INCOME & EXPENSE
// ════════════════════════════════════════════════════════════════════════════

const DEFAULT_CASH_TYPES = ['Cash', 'Checking', 'Savings', 'Credit Card', 'Loan', 'Real Estate', 'Vehicle', 'Asset', 'Liability', 'Other']
const DEFAULT_INV_TYPES = ['Brokerage', 'Other Investment', 'Margin']
const ALL_ACCOUNT_TYPES = ['Cash', 'Checking', 'Savings', 'Credit Card', 'Brokerage', 'Pension', 'Other Investment', 'Margin', 'Loan', 'Real Estate', 'Vehicle', 'Asset', 'Liability', 'Other']
const REPORT_TYPES = ['Total Summary', 'Income Analysis', 'Expense Analysis', 'Tax Analysis', 'Dividend Analysis', 'Interest Analysis', 'Trading Analysis', 'Investment Analysis'] as const
type ReportType = typeof REPORT_TYPES[number]
const PERIOD_TYPES = ['Monthly', 'Quarterly', 'Yearly'] as const
type PeriodType = typeof PERIOD_TYPES[number]

const TYPE_COLORS: Record<string, string> = {
  Income: '#27AE60', Dividend: '#1ABC9C', Interest: '#2980B9', Expense: '#E74C3C', Tax: '#8E44AD',
}
const INCOME_TYPES = ['Income', 'Dividend', 'Interest']
const EXPENSE_TYPES = ['Expense', 'Tax']

function catTypeForReport(rt: ReportType): string | null {
  if (rt === 'Income Analysis') return 'Income'
  if (rt === 'Expense Analysis') return 'Expense'
  if (rt === 'Tax Analysis') return 'Tax'
  if (rt === 'Dividend Analysis') return 'Dividend'
  if (rt === 'Interest Analysis') return 'Interest'
  if (rt === 'Trading Analysis') return 'Trading'
  if (rt === 'Investment Analysis') return 'Investment'
  return null
}

function getPeriodKey(dateStr: string, pt: PeriodType): string {
  const d = new Date(dateStr)
  if (pt === 'Monthly') return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  if (pt === 'Quarterly') return `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}`
  return String(d.getFullYear())
}

function IEMultiSelect({ label, options, value, onChange }: {
  label: string; options: string[]; value: string[]; onChange: (v: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="relative">
      <button onClick={() => setOpen(o => !o)}
        className="flex items-center gap-1 px-3 py-1.5 text-xs border border-slate-300 rounded bg-white hover:bg-slate-50 min-w-[160px] justify-between">
        <span className="text-slate-600 truncate">{label}: {value.length} selected</span>
        <span className="text-slate-400">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="absolute top-full left-0 mt-1 z-30 bg-white border border-slate-200 rounded shadow-lg p-2 min-w-[200px] max-h-64 overflow-y-auto">
          {options.map(opt => (
            <label key={opt} className="flex items-center gap-2 px-1 py-0.5 text-xs cursor-pointer hover:bg-slate-50 rounded">
              <input type="checkbox" checked={value.includes(opt)}
                onChange={e => onChange(e.target.checked ? [...value, opt] : value.filter(v => v !== opt))} />
              {opt}
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

type IEDrillCell = { category: string; period: string } | null

type CatTreeRow = {
  path: string
  name: string
  depth: number
  cat_type: string
  periods: Record<string, number>
  total: number
  direct: number
  hasChildren: boolean
}

type CatTree = { roots: string[]; nodes: Record<string, CatTreeRow>; childrenOf: Record<string, string[]> }

// Builds a rollup tree from flat "A : B : C" category paths — each ancestor level
// accumulates the totals of every descendant so a parent row (e.g. "Vacation")
// shows the sum of all its subcategories, not just amounts posted directly to it.
function buildCategoryTree(pivotMap: { category: string; cat_type: string; periods: Record<string, number>; total: number }[]): CatTree {
  const nodes: Record<string, CatTreeRow> = {}
  const childrenOf: Record<string, string[]> = {}
  const rootSet = new Set<string>()

  for (const r of pivotMap) {
    const segs = r.category.split(' : ')
    let path = ''
    for (let d = 0; d < segs.length; d++) {
      const parentPath = path
      path = path ? `${path} : ${segs[d]}` : segs[d]
      if (!nodes[path]) {
        nodes[path] = { path, name: segs[d], depth: d, cat_type: r.cat_type, periods: {}, total: 0, direct: 0, hasChildren: false }
        if (d === 0) rootSet.add(path)
        else {
          if (!childrenOf[parentPath]) childrenOf[parentPath] = []
          if (!childrenOf[parentPath].includes(path)) childrenOf[parentPath].push(path)
          nodes[parentPath].hasChildren = true
        }
      }
      for (const [pk, amt] of Object.entries(r.periods)) nodes[path].periods[pk] = (nodes[path].periods[pk] ?? 0) + amt
      nodes[path].total += r.total
    }
    nodes[path].direct += r.total
  }
  return { roots: [...rootSet], nodes, childrenOf }
}

// A category cell matches either the exact leaf path, or is a descendant of a
// selected parent path (so drilling into a rollup row shows all its subcategories' transactions).
function categoryMatches(fullPath: string, selected: string): boolean {
  return fullPath === selected || fullPath.startsWith(selected + ' : ')
}

// Keeps its own periods (YTD, last year, …): the page's date range doesn't apply here.
function IncomeExpenseSection() {
  const exporting = useExporting()
  const { isDark } = useTheme()
  const qc = useQueryClient()
  const today = todayLocal()
  const ytdStart = `${new Date().getFullYear()}-01-01`
  const lastYearStart = `${new Date().getFullYear() - 1}-01-01`
  const lastYearEnd = `${new Date().getFullYear() - 1}-12-31`
  // YTD mode (default on, like Net Worth's) recomputes start/end fresh on every render
  // instead of trusting the persisted dates below, which would otherwise go stale — "today"
  // saved from a week ago is no longer today. Turning it off falls back to those persisted
  // dates, so a deliberately-picked custom range still survives a reload. Last Year mode
  // works the same way and is mutually exclusive with YTD (toggling one clears the other).
  const [ytdMode, setYtdMode] = usePersist('ie_ytd_mode', true)
  const [lastYearMode, setLastYearMode] = usePersist('ie_last_year_mode', false)
  const [startDate, setStartDate] = usePersist('ie_start_date', ytdStart)
  const [endDate, setEndDate] = usePersist('ie_end_date', today)
  const effStart = ytdMode ? ytdStart : lastYearMode ? lastYearStart : startDate
  const effEnd   = ytdMode ? today    : lastYearMode ? lastYearEnd   : endDate
  const [reportType, setReportType] = usePersist<ReportType>('ie_report_type', 'Total Summary')
  const [periodType, setPeriodType] = usePersist<PeriodType>('ie_period_type', 'Monthly')
  const [cashTypes, setCashTypes] = useState<string[]>(DEFAULT_CASH_TYPES)
  const [invTypes, setInvTypes] = useState<string[]>(DEFAULT_INV_TYPES)
  const [topN, setTopN] = useState(10)
  const [ieTab, setIeTab] = usePersist('ie_tab', 'Chart')
  const [drillCat, setDrillCat] = useState<string>('All Categories')
  const [drillPayee, setDrillPayee] = useState<string>('All Payees')

  // Committed params — query only runs when user clicks "Update"
  const [qStart, setQStart] = useState(effStart)
  const [qEnd, setQEnd] = useState(effEnd)
  const [qCash, setQCash] = useState<string[]>(cashTypes)
  const [qInv, setQInv] = useState<string[]>(invTypes)
  const isDirty = effStart !== qStart || effEnd !== qEnd || cashTypes.join(',') !== qCash.join(',') || invTypes.join(',') !== qInv.join(',')
  const commitParams = () => { setQStart(effStart); setQEnd(effEnd); setQCash([...cashTypes]); setQInv([...invTypes]) }

  // Drill-down state
  const [drillCell, setDrillCell] = useState<IEDrillCell>(null)

  // TxModal state (reuses Cash Register modal)
  const [modalOpen, setModalOpen] = useState(false)
  const [modalForm, setModalForm] = useState<TxForm | null>(null)
  const [modalSplits, setModalSplits] = useState<SplitRow[]>([])
  const [modalUseSplits, setModalUseSplits] = useState(false)
  const [modalSaving, setModalSaving] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const recurring = useNoOpRecurring()

  const { data: categoriesRaw = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const { data: payeesRaw = [] } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: accountsRaw = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const categories = categoriesRaw as Record<string, unknown>[]
  const payees = payeesRaw as Record<string, unknown>[]
  const accounts = accountsRaw as Record<string, unknown>[]

  const openEdit = async (r: Row) => {
    if (!r.transaction_id) return
    const txId = Number(r.transaction_id)
    type ApiTx = { id: number; accounts_id: number; date: string; description: string | null; total_amount: number; payees_id: number | null; labels_ids: number[] | null; is_draft: boolean; cleared: boolean; reconciled: boolean; transfer_account_id: number | null }
    type ApiSplit = { id: number; categories_id: number | null; category: string; amount: number; memo: string | null; labels_ids: number[] | null }
    const [tx, txSplits] = await Promise.all([
      getTransactionById(txId) as Promise<ApiTx>,
      getSplits(txId) as Promise<ApiSplit[]>,
    ])
    const loadedSplits: SplitRow[] = txSplits.length > 0
      ? txSplits.map(s => ({
          categories_id: s.categories_id != null ? String(s.categories_id) : '',
          amount: String(s.amount),
          memo: s.memo ?? '',
          labels_ids: txSplits.length > 1 ? s.labels_ids ?? [] : [],
        }))
      : [{ categories_id: '', amount: '0', memo: '' }]
    const splitsTotal = txSplits.reduce((sum, s) => sum + (s.amount || 0), 0)
    setModalForm({
      id: txId,
      accounts_id: tx.accounts_id,
      date: String(tx.date ?? '').slice(0, 10),
      description: tx.description ?? '',
      total_amount: String(tx.total_amount ?? splitsTotal),
      payees_id: tx.payees_id != null ? String(tx.payees_id) : '',
      categories_id: loadedSplits[0]?.categories_id ?? '',
      memo: loadedSplits[0]?.memo ?? '',
      is_draft: Boolean(tx.is_draft),
      cleared: Boolean(tx.cleared),
      reconciled: Boolean(tx.reconciled),
      is_transfer: tx.transfer_account_id != null,
      transfer_account_id: tx.transfer_account_id != null ? String(tx.transfer_account_id) : '',
      labels_ids: joinLabels(tx.labels_ids, txSplits.length === 1 ? txSplits[0].labels_ids : null),
    })
    setModalSplits(loadedSplits)
    setModalUseSplits(loadedSplits.length > 1)
    setModalError(null)
    setModalOpen(true)
  }

  const handleModalSave = async () => {
    if (!modalForm?.id) return

    // Only transfers move money without a spending/income category — everything
    // else must be categorized, or it silently falls out of every spending report.
    // Drafts are exempt — they're explicitly pending review before being confirmed.
    if (!modalForm.is_transfer && !modalForm.is_draft && !isAssetAccount(accountsRaw, modalForm.accounts_id)) {
      const hasCategory = modalUseSplits
        ? modalSplits.some(s => s.amount !== '' && s.amount !== '0' && s.categories_id)
        : !!modalForm.categories_id
      if (!hasCategory) {
        setModalError('Choose a category before saving — only transfers can be left uncategorized')
        return
      }
    }

    setModalSaving(true); setModalError(null)
    try {
      const statusFields = { is_draft: modalForm.is_draft, cleared: modalForm.cleared, reconciled: modalForm.reconciled, labels_ids: modalForm.labels_ids ?? [] }
      await updateTransaction(modalForm.id, {
        date: modalForm.date,
        description: modalForm.description || null,
        total_amount: parseFloat(modalForm.total_amount),
        payees_id: modalForm.payees_id ? Number(modalForm.payees_id) : null,
        ...statusFields,
      })
      if (modalUseSplits) {
        const validSplits = modalSplits.filter(s => s.amount !== '' && s.amount !== '0')
        const splitsTotal = validSplits.reduce((sum, s) => sum + parseFloat(s.amount), 0)
        const txTotal = parseFloat(modalForm.total_amount)
        if (Math.round(splitsTotal * 100) !== Math.round(txTotal * 100))
          throw new Error(`Split amounts (${fmtEur(splitsTotal)}) must equal total amount (${fmtEur(txTotal)})`)
        await upsertSplits(modalForm.id, validSplits.map(s => ({
          categories_id: s.categories_id ? Number(s.categories_id) : null,
          amount: parseFloat(s.amount),
          memo: s.memo || null,
          labels_ids: s.labels_ids ?? [],
        })))
      } else {
        await upsertSplits(modalForm.id, [{
          categories_id: modalForm.categories_id ? Number(modalForm.categories_id) : null,
          amount: parseFloat(modalForm.total_amount),
          memo: modalForm.memo || modalForm.description || null,
          labels_ids: [],
        }])
      }
      await qc.refetchQueries({ queryKey: ['ie-full'], type: 'active' })
      setModalOpen(false)
    } catch (e: unknown) {
      setModalError(e instanceof Error ? e.message : 'Save failed')
    } finally { setModalSaving(false) }
  }

  const handleModalDelete = async () => {
    if (!modalForm?.id || !await confirmDelete('transactions', [modalForm.id])) return
    await deleteTransaction(modalForm.id)
    await qc.refetchQueries({ queryKey: ['ie-full'], type: 'active' })
    setModalOpen(false)
  }

  const { data: rawData = [], isLoading } = useQuery({
    queryKey: ['ie-full', qStart, qEnd, qCash.join(','), qInv.join(',')],
    queryFn: () => getIncomeExpenseFull(qStart, qEnd, qCash, qInv),
    staleTime: 60_000,
    enabled: ieTab !== 'Labels',
  })

  const allRows = rawData as Row[]

  // Filter by report type
  const ctFilter = catTypeForReport(reportType)
  const rows = ctFilter ? allRows.filter(r => String(r.categories_type).toLowerCase() === ctFilter.toLowerCase()) : allRows

  // Summary metrics
  const bankIncome = allRows.filter(r => r.source_type === 'Bank' && r.categories_type === 'Income').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const bankInterest = allRows.filter(r => r.source_type === 'Bank' && r.categories_type === 'Interest').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const invIncome = allRows.filter(r => r.source_type === 'Investment' && r.categories_type === 'Income').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const invDiv = allRows.filter(r => r.source_type === 'Investment' && r.categories_type === 'Dividend').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const invInt = allRows.filter(r => r.source_type === 'Investment' && r.categories_type === 'Interest').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const overallIncome = bankIncome + bankInterest + invIncome + invDiv + invInt

  const bankExpense = allRows.filter(r => r.source_type === 'Bank' && r.categories_type === 'Expense').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const taxTotal = allRows.filter(r => r.categories_type === 'Tax').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const invExpense = allRows.filter(r => r.source_type === 'Investment' && r.categories_type === 'Expense').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const overallExpense = bankExpense + taxTotal + invExpense

  const netSavings = overallIncome + overallExpense
  const savingsRate = overallIncome > 0 ? (netSavings / overallIncome) * 100 : 0

  // Both bankTotal and invTotal exclude realized investment P&L (categories_type
  // 'Trading') and one-off investment distributions (categories_type 'Investment',
  // e.g. a pension/retirement plan cash-out — can land via either a Bank or an
  // Investment account) — both shown separately below instead, since they're lumpy
  // one-off amounts rather than recurring cash flow and would otherwise distort the
  // savings rate (or, for a Bank-side cash-out, silently double-count against the
  // dedicated Investment Distributions line below).
  const bankTotal = allRows.filter(r => r.source_type === 'Bank' && r.categories_type !== 'Investment').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const invTotal = allRows.filter(r => r.source_type === 'Investment' && r.categories_type !== 'Trading' && r.categories_type !== 'Investment').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  const realizedPnl = allRows.filter(r => r.categories_type === 'Trading').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  // categories_type 'Investment' (distinct from source_type 'Investment' above) — a rare
  // category type for one-off investment distributions that aren't recurring income,
  // dividends, or trading gains (e.g. an early pension/retirement plan cash-out, which
  // can be paid out via a regular Bank account rather than an Investment one). Excluded
  // from Overall Income/Net Savings/Savings Rate/bankTotal/invTotal for the same reason
  // Realized P&L is, and shown as its own line so it isn't silently invisible instead.
  const investmentDistributions = allRows.filter(r => r.categories_type === 'Investment').reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
  // Pivot rows by period
  type PivotRow = { category: string; cat_type: string; periods: Record<string, number>; total: number }
  const pivotMap = useMemo<PivotRow[]>(() => {
    const map: Record<string, PivotRow> = {}
    for (const r of rows) {
      const cat = String(r.category_full_path ?? 'Uncategorized')
      const ct = String(r.categories_type ?? '')
      const pk = getPeriodKey(String(r.date ?? ''), periodType)
      const amt = Number(r.split_amount ?? 0)
      if (!map[cat]) map[cat] = { category: cat, cat_type: ct, periods: {}, total: 0 }
      map[cat].periods[pk] = (map[cat].periods[pk] ?? 0) + amt
      map[cat].total += amt
    }
    return Object.values(map).sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
  }, [rows, periodType])

  // Category-hierarchy rollup for the Details table (e.g. a "Vacation" row summing all its subcategories)
  const [collapsedCats, setCollapsedCats] = useState<Set<string>>(new Set())
  const catTree = useMemo(() => buildCategoryTree(pivotMap), [pivotMap])
  const treeRows = useMemo(() => {
    const out: CatTreeRow[] = []
    const visit = (path: string) => {
      const node = catTree.nodes[path]
      if (!node) return
      out.push(node)
      if (node.hasChildren && (exporting || !collapsedCats.has(path))) {
        const kids = [...(catTree.childrenOf[path] ?? [])]
          .sort((a, b) => Math.abs(catTree.nodes[b].total) - Math.abs(catTree.nodes[a].total))
        kids.forEach(visit)
      }
    }
    const sortedRoots = [...catTree.roots].sort((a, b) => Math.abs(catTree.nodes[b].total) - Math.abs(catTree.nodes[a].total))
    sortedRoots.forEach(visit)
    return out
  }, [catTree, collapsedCats, exporting])

  const allPeriods = useMemo(() => {
    const s = new Set<string>()
    for (const r of pivotMap) Object.keys(r.periods).forEach(p => s.add(p))
    return [...s].sort()
  }, [pivotMap])

  // Bar chart data grouped by categories_type
  const barByType = useMemo(() => {
    const map: Record<string, Record<string, number>> = {}
    for (const r of rows) {
      const ct = String(r.categories_type ?? 'Other')
      const pk = getPeriodKey(String(r.date ?? ''), periodType)
      if (!map[ct]) map[ct] = {}
      map[ct][pk] = (map[ct][pk] ?? 0) + Math.abs(Number(r.split_amount ?? 0))
    }
    return map
  }, [rows, periodType])

  // All categories for drill-down
  const allCats = useMemo(() => ['All Categories', ...new Set(rows.map(r => String(r.category_full_path ?? '')).filter(Boolean)).values()].sort(), [rows])
  const allPayees = useMemo(() => ['All Payees', ...new Set(rows.filter(r => r.payees_name).map(r => String(r.payees_name))).values()].sort(), [rows])

  // Category summary for top-cats
  const catSummary = useMemo(() => {
    const map: Record<string, { total: number; count: number; cat_type: string }> = {}
    for (const r of rows) {
      const cat = String(r.category_full_path ?? '')
      const ct = String(r.categories_type ?? '')
      if (!map[cat]) map[cat] = { total: 0, count: 0, cat_type: ct }
      map[cat].total += Number(r.split_amount ?? 0)
      map[cat].count++
    }
    return Object.entries(map).map(([cat, v]) => ({ cat, ...v, abs: Math.abs(v.total) }))
  }, [rows])

  // Payee summary for top-payees
  const payeeSummary = useMemo(() => {
    const map: Record<string, { total: number; count: number; top_cat: string }> = {}
    for (const r of rows) {
      if (!r.payees_name) continue
      const p = String(r.payees_name)
      const cat = String(r.category_full_path ?? '')
      if (!map[p]) map[p] = { total: 0, count: 0, top_cat: cat }
      map[p].total += Number(r.split_amount ?? 0)
      map[p].count++
    }
    return Object.entries(map).map(([p, v]) => ({ payee: p, ...v, abs: Math.abs(v.total) }))
      .sort((a, b) => b.abs - a.abs)
  }, [rows])

  // Monthly trend for top 8 cats
  const trendData = useMemo(() => {
    const map: Record<string, Record<string, number>> = {}
    const catTotals: Record<string, number> = {}
    for (const r of rows) {
      if (!r.date) continue
      const cat = String(r.category_full_path ?? '')
      const mo = String(r.date ?? '').slice(0, 7)
      if (!map[cat]) map[cat] = {}
      map[cat][mo] = (map[cat][mo] ?? 0) + Number(r.split_amount ?? 0)
      catTotals[cat] = (catTotals[cat] ?? 0) + Math.abs(Number(r.split_amount ?? 0))
    }
    const top8 = Object.entries(catTotals).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c]) => c)
    const months = [...new Set(rows.map(r => String(r.date ?? '').slice(0, 7)).filter(Boolean))].sort()
    return { top8, months, map }
  }, [rows])

  // Above the filters, not under them: Labels has dates of its own, so none of what follows applies to it
  const ieTabs = <SubTabs tabs={['Chart', 'Details', 'Trend Analysis', 'Top Categories', 'Top Payees', 'Labels']} active={ieTab} onChange={setIeTab} />
  if (ieTab === 'Labels') return <div>{ieTabs}<LabelsReport /></div>
  if (isLoading) return <div>{ieTabs}<div className="flex justify-center py-12"><Spinner /></div></div>

  return (
    <div className="space-y-4">
      {ieTabs}
      {/* Controls */}
      <div className="flex flex-wrap gap-3 items-center">
        <div className="mt-4">
          <ChkBox label="YTD" checked={ytdMode} onChange={v => { setYtdMode(v); if (v) setLastYearMode(false) }} />
        </div>
        <div className="mt-4">
          <ChkBox label="Last Year" checked={lastYearMode} onChange={v => { setLastYearMode(v); if (v) setYtdMode(false) }} />
        </div>
        <div className={(ytdMode || lastYearMode) ? 'opacity-40 pointer-events-none' : ''}>
          <label className="block text-xs text-slate-500 mb-0.5">Start Date</label>
          <DateInput type="date" value={effStart} onChange={e => setStartDate(e.target.value)}
            className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-400" />
        </div>
        <div className={(ytdMode || lastYearMode) ? 'opacity-40 pointer-events-none' : ''}>
          <label className="block text-xs text-slate-500 mb-0.5">End Date</label>
          <DateInput type="date" value={effEnd} onChange={e => setEndDate(e.target.value)}
            className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-400" />
        </div>
        <div>
          <label className="block text-xs text-slate-500 mb-0.5">Report Type</label>
          <select value={reportType} onChange={e => setReportType(e.target.value as ReportType)}
            className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-400">
            {REPORT_TYPES.map(t => <option key={t}>{t}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-slate-500 mb-0.5">Period</label>
          <select value={periodType} onChange={e => setPeriodType(e.target.value as PeriodType)}
            className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white focus:outline-none focus:ring-1 focus:ring-blue-400">
            {PERIOD_TYPES.map(t => <option key={t}>{t}</option>)}
          </select>
        </div>
        <div className="mt-4">
          <IEMultiSelect label="Cash Accounts" options={ALL_ACCOUNT_TYPES.filter(t => !invTypes.includes(t))}
            value={cashTypes} onChange={setCashTypes} />
        </div>
        <div className="mt-4">
          <IEMultiSelect label="Investment Accounts" options={ALL_ACCOUNT_TYPES.filter(t => !cashTypes.includes(t))}
            value={invTypes} onChange={setInvTypes} />
        </div>
        <button onClick={() => {
          setYtdMode(true); setLastYearMode(false); setStartDate(ytdStart); setEndDate(today)
          setReportType('Total Summary'); setPeriodType('Monthly')
          setCashTypes(DEFAULT_CASH_TYPES); setInvTypes(DEFAULT_INV_TYPES)
          setQStart(ytdStart); setQEnd(today); setQCash(DEFAULT_CASH_TYPES); setQInv(DEFAULT_INV_TYPES)
        }}
          className="mt-4 px-3 py-1.5 text-xs bg-slate-100 text-slate-600 rounded hover:bg-slate-200 border border-slate-300">
          Reset Defaults
        </button>
        <button onClick={commitParams} disabled={!isDirty}
          className={`mt-4 flex items-center gap-1.5 px-3 py-1.5 text-xs rounded border font-medium transition-colors ${isDirty ? 'bg-blue-600 text-white border-blue-700 hover:bg-blue-700' : 'bg-slate-100 text-slate-400 border-slate-300 cursor-not-allowed'}`}>
          <RefreshCw size={11} />
          Update
        </button>
      </div>

      {/* KPI row */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-green-50 rounded-lg p-3">
          <p className="text-xs text-slate-500">Overall Income</p>
          <p className="text-base font-bold text-green-700 tabular-nums">{fmtEur(overallIncome)}</p>
        </div>
        <div className="bg-red-50 rounded-lg p-3">
          <p className="text-xs text-slate-500">Overall Expenses</p>
          <p className="text-base font-bold text-red-600 tabular-nums">{fmtEur(Math.abs(overallExpense))}</p>
        </div>
        {reportType === 'Total Summary' && <>
          <div className={`rounded-lg p-3 ${netSavings >= 0 ? 'bg-blue-50' : 'bg-orange-50'}`}>
            <p className="text-xs text-slate-500">Net Savings</p>
            <p className={`text-base font-bold tabular-nums ${netSavings >= 0 ? 'text-blue-700' : 'text-orange-600'}`}>{fmtEur(netSavings)}</p>
          </div>
          <div className={`rounded-lg p-3 ${savingsRate >= 0 ? 'bg-teal-50' : 'bg-orange-50'}`}>
            <p className="text-xs text-slate-500">Savings Rate</p>
            <p className={`text-base font-bold tabular-nums ${savingsRate >= 0 ? 'text-teal-700' : 'text-orange-600'}`}>{savingsRate.toFixed(1)}%</p>
          </div>
        </>}
      </div>

      {/* Sub-breakdown row */}
      <div className={`grid grid-cols-2 gap-3 text-xs ${investmentDistributions !== 0 ? 'md:grid-cols-5' : 'md:grid-cols-4'}`}>
        <div className="bg-slate-50 rounded p-2 text-center">
          <p className="text-slate-500 mb-0.5">Earned & Reimbursed / Investments</p>
          <p className="text-sm font-semibold">
            <span className={bankIncome + bankInterest >= 0 ? 'text-green-600' : 'text-red-600'}>{fmtEur(bankIncome + bankInterest)}</span>
            {' / '}
            <span className={invIncome + invDiv + invInt >= 0 ? 'text-green-600' : 'text-red-600'}>{fmtEur(invIncome + invDiv + invInt)}</span>
          </p>
        </div>
        <div className="bg-slate-50 rounded p-2 text-center">
          <p className="text-slate-500 mb-0.5">Expenses / Taxes / Investments</p>
          <p className="text-sm font-semibold">
            <span className={bankExpense >= 0 ? 'text-green-600' : 'text-red-600'}>{fmtEur(bankExpense)}</span>
            {' / '}
            <span className={taxTotal >= 0 ? 'text-green-600' : 'text-red-600'}>{fmtEur(taxTotal)}</span>
            {' / '}
            <span className={invExpense >= 0 ? 'text-green-600' : 'text-red-600'}>{fmtEur(invExpense)}</span>
          </p>
        </div>
        <div className="bg-slate-50 rounded p-2 text-center">
          <p className="text-slate-500 mb-0.5">Savings by Cash / Investments</p>
          <p className="text-sm font-semibold">
            <span className={bankTotal >= 0 ? 'text-green-600' : 'text-red-600'}>{fmtEur(bankTotal)}</span>
            {' / '}
            <span className={invTotal >= 0 ? 'text-green-600' : 'text-red-600'}>{fmtEur(invTotal)}</span>
          </p>
        </div>
        <div className="bg-slate-50 rounded p-2 text-center">
          <Tooltip text="Realized gains/losses from closed investment trades (FIFO). Shown separately — excluded from Net Savings and Savings Rate above since it's a lumpy, one-off amount rather than recurring cash flow.">
            <p className="text-slate-500 mb-0.5">Realized Investment P&L</p>
          </Tooltip>
          <p className={`text-sm font-semibold ${realizedPnl >= 0 ? 'text-green-600' : 'text-red-600'}`}>{fmtEur(realizedPnl)}</p>
        </div>
        {investmentDistributions !== 0 && (
          <div className="bg-slate-50 rounded p-2 text-center">
            <Tooltip text="Categorized as a one-off investment-account distribution (e.g. an early pension/retirement plan cash-out) rather than recurring income, dividends, or trading gains. Shown separately — excluded from Net Savings and Savings Rate above for the same reason.">
              <p className="text-slate-500 mb-0.5">Investment Distributions</p>
            </Tooltip>
            <p className={`text-sm font-semibold ${investmentDistributions >= 0 ? 'text-green-600' : 'text-red-600'}`}>{fmtEur(investmentDistributions)}</p>
          </div>
        )}
      </div>

      <div className="border-t border-slate-200" />

      {/* ── CHART TAB ── */}
      {ieTab === 'Chart' && (
        <div className="space-y-6">
          {/* Stacked bar: income vs expense */}
          <div>
            <p className="text-sm font-semibold text-slate-700 mb-2">Income vs Expenses Comparison</p>
            <div className="flex items-center gap-2 mb-2">
              <label className="text-xs text-slate-500">Top N categories</label>
              <input type="range" min={5} max={20} value={topN} onChange={e => setTopN(Number(e.target.value))} className="w-28" />
              <span className="text-xs text-slate-600 font-medium">{topN}</span>
            </div>
            {(() => {
              const incomeTypes = Object.keys(barByType).filter(t => INCOME_TYPES.includes(t))
              const expenseTypes = Object.keys(barByType).filter(t => EXPENSE_TYPES.includes(t))
              const periods = [...new Set([...incomeTypes, ...expenseTypes].flatMap(t => Object.keys(barByType[t] ?? {})))].sort()
              const traces: object[] = []
              incomeTypes.forEach((ct, i) => {
                traces.push({ x: periods, y: periods.map(p => barByType[ct]?.[p] ?? 0), name: ct, type: 'bar', offsetgroup: 'Income', legendgroup: 'Income', marker: { color: TYPE_COLORS[ct] ?? '#16A085' }, hovertemplate: `%{x}<br>${ct}: %{y:,.2f}<extra></extra>`, ...(i === 0 ? { legendgrouptitle: { text: 'Income' } } : {}) })
              })
              expenseTypes.forEach((ct, i) => {
                traces.push({ x: periods, y: periods.map(p => barByType[ct]?.[p] ?? 0), name: ct, type: 'bar', offsetgroup: 'Expenses', legendgroup: 'Expenses', marker: { color: TYPE_COLORS[ct] ?? '#922B21' }, hovertemplate: `%{x}<br>${ct}: %{y:,.2f}<extra></extra>`, ...(i === 0 ? { legendgrouptitle: { text: 'Expenses' } } : {}) })
              })
              return <Plot data={traces} layout={{ barmode: 'stack', height: 420, margin: { t: 10, r: 20, b: 60, l: 70 }, xaxis: { type: 'category', tickangle: -45 }, yaxis: { title: 'Amount (€)', tickformat: ',.0f' }, hovermode: 'x unified', legend: { groupclick: 'toggleitem' }, ...plotLayout(isDark) }} config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
            })()}
          </div>

          {/* Side-by-side pie charts */}
          <div>
            <p className="text-sm font-semibold text-slate-700 mb-2">Distribution Analysis</p>
            <div className="grid grid-cols-2 gap-4">
              {([['Income', INCOME_TYPES, '#10b981'] as const, ['Expenses', EXPENSE_TYPES, '#ef4444'] as const]).map(([label, types]) => {
                const subset = catSummary.filter(r => types.includes(r.cat_type as string)).sort((a, b) => b.abs - a.abs)
                const topCats = subset.slice(0, topN).map(r => r.cat)
                const agg: Record<string, number> = {}
                let other = 0
                subset.forEach(r => { if (topCats.includes(r.cat)) agg[r.cat] = (agg[r.cat] ?? 0) + r.abs; else other += r.abs })
                if (other > 0) agg['Other'] = other
                const vals = Object.values(agg), labs = Object.keys(agg)
                if (vals.length === 0) return <div key={label} className="text-xs text-slate-400 py-4 text-center">No {label} data</div>
                return <Plot key={label} data={[{ type: 'pie', values: vals, labels: labs, hole: 0.4, textposition: 'inside', textinfo: 'percent+label' }]}
                  layout={{ title: { text: `${label} Breakdown`, font: { size: 14 } }, showlegend: false, height: 380, margin: { t: 50, b: 10, l: 10, r: 10 }, ...plotLayout(isDark) }}
                  config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
              })}
            </div>
          </div>
        </div>
      )}

      {/* ── DETAILED TABLE TAB ── */}
      {ieTab === 'Details' && (
        <div className="space-y-3">
          <p className="text-sm font-semibold text-slate-700">{reportType} — {periodType} Breakdown</p>
          <p className="text-xs text-slate-400">Click any period cell to drill down into the underlying transactions.</p>
          <WithCopy scrollKey="income-expense-1">
          <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-340px)] text-xs">
            <table data-cards className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-slate-50">
                <tr className="bg-slate-50">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold sticky left-0 bg-slate-50 whitespace-nowrap">Category</th>
                  <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold whitespace-nowrap">Type</th>
                  {allPeriods.map(p => <th key={p} className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold whitespace-nowrap">{p}</th>)}
                  <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold whitespace-nowrap">Total</th>
                </tr>
              </thead>
              <tbody>
                {treeRows.map((r) => (
                  <tr key={r.path} data-level={r.depth + 1} className={`border-b border-slate-100 hover:bg-slate-50 ${r.hasChildren ? 'bg-slate-50 font-semibold' : ''}`}>
                    <td className={`px-2 py-1 sticky left-0 font-medium ${r.hasChildren ? 'bg-slate-50' : 'bg-white'}`}>
                      <span style={{ paddingLeft: r.depth * 16 }} className="inline-flex items-center gap-1">
                        {r.hasChildren ? (
                          <button
                            onClick={() => setCollapsedCats(prev => {
                              const next = new Set(prev)
                              if (next.has(r.path)) next.delete(r.path); else next.add(r.path)
                              return next
                            })}
                            className="text-slate-400 hover:text-slate-600"
                          >
                            {collapsedCats.has(r.path) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                          </button>
                        ) : <span className="inline-block w-3" />}
                        {r.name}
                      </span>
                    </td>
                    <td className="px-2 py-1 text-slate-500">{r.cat_type}</td>
                    {allPeriods.map(p => {
                      const val = r.periods[p] ?? 0
                      const isActive = drillCell?.category === r.path && drillCell?.period === p
                      return (
                        <td key={p}
                          onClick={() => setDrillCell(isActive ? null : { category: r.path, period: p })}
                          className={`px-2 py-1 text-right tabular-nums whitespace-nowrap cursor-pointer rounded transition-colors ${isActive ? 'bg-blue-100 ring-1 ring-blue-400' : 'hover:bg-blue-50'} ${val >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                          {val !== 0 ? fmtEur(val) : ''}
                        </td>
                      )
                    })}
                    <td className={`px-2 py-1 text-right tabular-nums whitespace-nowrap font-semibold ${r.total >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(r.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </WithCopy>

          {/* Drill-down panel */}
          {drillCell && (() => {
            const drillRows = rows.filter(r => categoryMatches(String(r.category_full_path ?? ''), drillCell.category) && getPeriodKey(String(r.date ?? ''), periodType) === drillCell.period)
            const drillTotal = drillRows.reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
            return (
              <div className="border border-blue-200 rounded-lg bg-blue-50">
                <div className="flex items-center justify-between px-3 py-2 border-b border-blue-200">
                  <p className="text-xs font-semibold text-blue-800">{drillCell.category} — {drillCell.period} <span className="font-normal text-blue-600">({drillRows.length} transactions, total: {fmtEur(drillTotal)})</span></p>
                  <button onClick={() => setDrillCell(null)} className="text-blue-400 hover:text-blue-600 text-xs">✕ Close</button>
                </div>
                <div className="overflow-x-auto max-h-72 overflow-y-auto">
                  <table data-cards className="w-full border-collapse text-xs">
                    <thead className="sticky top-0 bg-blue-50">
                      <tr>
                        <th className="text-left px-2 py-1.5 font-semibold text-slate-600 border-b border-blue-200 whitespace-nowrap">Date</th>
                        <th className="text-left px-2 py-1.5 font-semibold text-slate-600 border-b border-blue-200">Description</th>
                        <th className="text-left px-2 py-1.5 font-semibold text-slate-600 border-b border-blue-200">Payee</th>
                        <th className="text-right px-2 py-1.5 font-semibold text-slate-600 border-b border-blue-200">Amount</th>
                        <th className="text-left px-2 py-1.5 font-semibold text-slate-600 border-b border-blue-200">Account</th>
                        <th className="text-left px-2 py-1.5 font-semibold text-slate-600 border-b border-blue-200">Source</th>
                        <th className="px-2 py-1.5 border-b border-blue-200" />
                      </tr>
                    </thead>
                    <tbody>
                      {drillRows.map((r, i) => (
                        <tr key={i} className="border-b border-blue-100 hover:bg-white">
                          <td className="px-2 py-1 whitespace-nowrap">{fmtDateOrMonth(String(r.date ?? ''))}</td>
                          <td className="px-2 py-1 max-w-[160px] truncate">{String(r.description ?? '')}</td>
                          <td className="px-2 py-1">{String(r.payees_name ?? '')}</td>
                          <td className={`px-2 py-1 text-right tabular-nums font-medium ${Number(r.split_amount ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                            {Number(r.split_amount_original ?? r.split_amount) !== 0
                              ? `${fmtEur(Number(r.split_amount_original ?? r.split_amount))} ${String(r.original_currency ?? 'EUR') !== 'EUR' ? `(${String(r.original_currency)})` : ''}`
                              : ''}
                          </td>
                          <td className="px-2 py-1"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name ?? '')} type={String(r.accounts_type ?? '')} /></td>
                          <td className="px-2 py-1 text-slate-400">{String(r.source_type ?? '')}</td>
                          <td className="px-2 py-1">
                            {Boolean(r.transaction_id) && (
                              <button onClick={() => openEdit(r)} className="text-blue-500 hover:text-blue-700 p-0.5 rounded">
                                <Pencil size={11} />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

              </div>
            )
          })()}
        </div>
      )}

      {/* ── TREND TAB ── */}
      {ieTab === 'Trend Analysis' && (
        <div>
          <p className="text-sm font-semibold text-slate-700 mb-2">Monthly Trend — Top 8 Categories</p>
          {trendData.top8.length === 0
            ? <p className="text-xs text-slate-400">No trend data available.</p>
            : <Plot
                data={trendData.top8.map(cat => ({
                  x: trendData.months,
                  y: trendData.months.map(m => trendData.map[cat]?.[m] ?? 0),
                  name: cat, type: 'scatter', mode: 'lines+markers',
                }))}
                layout={{ height: 480, margin: { t: 10, r: 20, b: 80, l: 70 }, xaxis: { tickangle: -45, title: 'Month' }, yaxis: { title: 'Amount (€)', tickformat: ',.0f' }, hovermode: 'x unified', ...plotLayout(isDark), legend: { orientation: 'h', y: -0.35 } }}
                config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
          }
        </div>
      )}

      {/* ── TOP CATEGORIES TAB ── */}
      {ieTab === 'Top Categories' && (
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-500">Show Top N</label>
            <input type="range" min={5} max={30} value={topN} onChange={e => setTopN(Number(e.target.value))} className="w-28" />
            <span className="text-xs text-slate-600 font-medium">{topN}</span>
          </div>

          <div className="grid grid-cols-2 gap-4">
            {/* Income */}
            {(() => {
              const inc = catSummary.filter(r => INCOME_TYPES.includes(r.cat_type)).sort((a, b) => a.total - b.total).slice(-topN)
              return inc.length === 0
                ? <p className="text-xs text-slate-400">No income categories.</p>
                : <>
                  <div>
                    <p className="text-xs font-semibold text-green-700 mb-1">Top Income Categories</p>
                    <Plot data={[{ x: inc.map(r => r.total), y: inc.map(r => r.cat), type: 'bar', orientation: 'h', marker: { color: '#27AE60' }, text: inc.map(r => fmtEur(r.total)), textposition: 'auto', hovertemplate: '%{y}<br>€ %{x:,.2f}<extra></extra>' }]}
                      layout={{ height: Math.max(250, inc.length * 30), margin: { t: 5, r: 100, b: 30, l: 10 }, xaxis: { tickformat: ',.0f' }, ...plotLayout(isDark) }}
                      config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
                  </div>
                </>
            })()}
            {/* Expense */}
            {(() => {
              const exp = catSummary.filter(r => EXPENSE_TYPES.includes(r.cat_type)).sort((a, b) => a.abs - b.abs).slice(-topN)
              return exp.length === 0
                ? <p className="text-xs text-slate-400">No expense categories.</p>
                : <div>
                    <p className="text-xs font-semibold text-red-600 mb-1">Top Expense Categories</p>
                    <Plot data={[{ x: exp.map(r => r.abs), y: exp.map(r => r.cat), type: 'bar', orientation: 'h', marker: { color: '#E74C3C' }, text: exp.map(r => fmtEur(r.total)), textposition: 'auto', hovertemplate: '%{y}<br>€ %{x:,.2f}<extra></extra>' }]}
                      layout={{ height: Math.max(250, exp.length * 30), margin: { t: 5, r: 100, b: 30, l: 10 }, xaxis: { tickformat: ',.0f' }, ...plotLayout(isDark) }}
                      config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
                  </div>
            })()}
          </div>

          {/* Category detail table */}
          <div>
            <p className="text-xs font-semibold text-slate-600 mb-1">Category Detail</p>
            <WithCopy>
            <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
              <table data-cards className="w-full border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-50">
                  <tr className="bg-slate-50">
                    <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold sticky left-0 bg-slate-50">Category</th>
                    <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Type</th>
                    {allPeriods.map(p => <th key={p} className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">{p}</th>)}
                    <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Total</th>
                    <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold"># Txs</th>
                  </tr>
                </thead>
                <tbody>
                  {pivotMap.map((r, i) => {
                    const cnt = catSummary.find(c => c.cat === r.category)?.count ?? 0
                    return (
                      <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                        <td className="px-2 py-1 sticky left-0 bg-white font-medium">{r.category}</td>
                        <td className="px-2 py-1 text-slate-500">{r.cat_type}</td>
                        {allPeriods.map(p => <td key={p} className={`px-2 py-1 text-right tabular-nums ${(r.periods[p] ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(r.periods[p] ?? 0)}</td>)}
                        <td className={`px-2 py-1 text-right tabular-nums font-semibold ${r.total >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(r.total)}</td>
                        <td className="px-2 py-1 text-right text-slate-500">{cnt}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            </WithCopy>
          </div>

          {/* Drill-down */}
          <div>
            <p className="text-xs font-semibold text-slate-600 mb-1">Category Drill Down</p>
            <select value={drillCat} onChange={e => setDrillCat(e.target.value)}
              className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white mb-2 focus:outline-none">
              {allCats.map(c => <option key={c}>{c}</option>)}
            </select>
            {(() => {
              const drillRows = drillCat === 'All Categories' ? rows : rows.filter(r => r.category_full_path === drillCat)
              return (
                <WithCopy scrollKey="income-expense-2">
                <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
                  <table data-cards className="w-full border-collapse">
                    <thead className="sticky top-0 z-10"><tr className="bg-slate-50">
                      <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold whitespace-nowrap">Date</th>
                      <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Description</th>
                      <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Payee</th>
                      <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Category</th>
                      <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Amount (€)</th>
                      <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Account</th>
                      <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Source</th>
                      <th className="px-2 py-1.5 border-b border-slate-200" />
                    </tr></thead>
                    <tbody>
                      {drillRows.map((r, i) => (
                        <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                          <td className="px-2 py-1 whitespace-nowrap">{fmtDateOrMonth(String(r.date ?? ''))}</td>
                          <td className="px-2 py-1 max-w-[180px] truncate">{String(r.description ?? '')}</td>
                          <td className="px-2 py-1">{String(r.payees_name ?? '')}</td>
                          <td className="px-2 py-1">{String(r.category_full_path ?? '')}</td>
                          <td className={`px-2 py-1 text-right tabular-nums font-medium ${Number(r.split_amount ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(Number(r.split_amount ?? 0))}</td>
                          <td className="px-2 py-1"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name ?? '')} type={String(r.accounts_type ?? '')} /></td>
                          <td className="px-2 py-1 text-slate-500">{String(r.source_type ?? '')}</td>
                          <td className="px-2 py-1">
                            {Boolean(r.transaction_id) && (
                              <button onClick={() => openEdit(r)} className="text-blue-500 hover:text-blue-700 p-0.5 rounded">
                                <Pencil size={11} />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                </WithCopy>
              )
            })()}
          </div>
        </div>
      )}

      {/* ── TOP PAYEES TAB ── */}
      {ieTab === 'Top Payees' && (
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-500">Show Top N</label>
            <input type="range" min={5} max={30} value={topN} onChange={e => setTopN(Number(e.target.value))} className="w-28" />
            <span className="text-xs text-slate-600 font-medium">{topN}</span>
          </div>
          <div className="grid grid-cols-2 gap-4">
            {(() => {
              const inc = payeeSummary.filter(r => r.total > 0).slice(0, topN).sort((a, b) => a.total - b.total)
              return inc.length === 0
                ? <p className="text-xs text-slate-400">No income payees.</p>
                : <div>
                    <p className="text-xs font-semibold text-green-700 mb-1">Top Income Payees</p>
                    <Plot data={[{ x: inc.map(r => r.total), y: inc.map(r => r.payee), type: 'bar', orientation: 'h', marker: { color: '#27AE60' }, text: inc.map(r => fmtEur(r.total)), textposition: 'auto', hovertemplate: '%{y}<br>€ %{x:,.2f}<extra></extra>' }]}
                      layout={{ height: Math.max(250, inc.length * 30), margin: { t: 5, r: 100, b: 30, l: 10 }, xaxis: { tickformat: ',.0f' }, ...plotLayout(isDark) }}
                      config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
                  </div>
            })()}
            {(() => {
              const exp = payeeSummary.filter(r => r.total < 0).slice(0, topN).sort((a, b) => a.abs - b.abs)
              return exp.length === 0
                ? <p className="text-xs text-slate-400">No expense payees.</p>
                : <div>
                    <p className="text-xs font-semibold text-red-600 mb-1">Top Expense Payees</p>
                    <Plot data={[{ x: exp.map(r => r.abs), y: exp.map(r => r.payee), type: 'bar', orientation: 'h', marker: { color: '#E74C3C' }, text: exp.map(r => fmtEur(r.total)), textposition: 'auto', hovertemplate: '%{y}<br>€ %{x:,.2f}<extra></extra>' }]}
                      layout={{ height: Math.max(250, exp.length * 30), margin: { t: 5, r: 100, b: 30, l: 10 }, xaxis: { tickformat: ',.0f' }, ...plotLayout(isDark) }}
                      config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
                  </div>
            })()}
          </div>

          {/* Payee summary table */}
          <div>
            <p className="text-xs font-semibold text-slate-600 mb-1">Payee Summary</p>
            <WithCopy>
            <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
              <table data-cards className="w-full border-collapse">
                <thead className="sticky top-0 z-10"><tr className="bg-slate-50">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold sticky left-0 bg-slate-50">Payee</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Total (€)</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold"># Txs</th>
                  <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Avg / Tx</th>
                  <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Top Category</th>
                </tr></thead>
                <tbody>
                  {payeeSummary.map((r, i) => (
                    <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="px-2 py-1 sticky left-0 bg-white font-medium">{r.payee}</td>
                      <td className={`px-2 py-1 text-right tabular-nums font-medium ${r.total >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(r.total)}</td>
                      <td className="px-2 py-1 text-right text-slate-500">{r.count}</td>
                      <td className={`px-2 py-1 text-right tabular-nums ${r.total / r.count >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(r.total / r.count)}</td>
                      <td className="px-2 py-1 text-slate-500 truncate max-w-[180px]">{r.top_cat}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </WithCopy>
          </div>

          {/* Payee drill-down */}
          <div>
            <p className="text-xs font-semibold text-slate-600 mb-1">Payee Drill Down</p>
            <select value={drillPayee} onChange={e => setDrillPayee(e.target.value)}
              className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white mb-2 focus:outline-none">
              {allPayees.map(p => <option key={p}>{p}</option>)}
            </select>
            {(() => {
              const drillRows = drillPayee === 'All Payees' ? rows.filter(r => r.payees_name) : rows.filter(r => r.payees_name === drillPayee)
              const dTotal = drillRows.reduce((s, r) => s + Number(r.split_amount ?? 0), 0)
              return (
                <div className="space-y-2">
                  {drillPayee !== 'All Payees' && (
                    <div className="flex gap-4 text-xs">
                      <span className={`font-bold ${dTotal >= 0 ? 'text-green-700' : 'text-red-600'}`}>Total: {fmtEur(dTotal)}</span>
                      <span className="text-slate-500">Transactions: {drillRows.length}</span>
                    </div>
                  )}
                  <WithCopy scrollKey="income-expense-3">
                  <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
                    <table data-cards className="w-full border-collapse">
                      <thead className="sticky top-0 z-10"><tr className="bg-slate-50">
                        <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold whitespace-nowrap">Date</th>
                        <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Description</th>
                        <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Category</th>
                        <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Amount (€)</th>
                        <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Account</th>
                        <th className="px-2 py-1.5 border-b border-slate-200" />
                      </tr></thead>
                      <tbody>
                        {drillRows.map((r, i) => (
                          <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                            <td className="px-2 py-1 whitespace-nowrap">{fmtDateOrMonth(String(r.date ?? ''))}</td>
                            <td className="px-2 py-1 max-w-[180px] truncate">{String(r.description ?? '')}</td>
                            <td className="px-2 py-1">{String(r.category_full_path ?? '')}</td>
                            <td className={`px-2 py-1 text-right tabular-nums font-medium ${Number(r.split_amount ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmtEur(Number(r.split_amount ?? 0))}</td>
                            <td className="px-2 py-1"><AccountLink id={r.accounts_id as number} name={String(r.accounts_name ?? '')} type={String(r.accounts_type ?? '')} /></td>
                            <td className="px-2 py-1">
                              {Boolean(r.transaction_id) && (
                                <button onClick={() => openEdit(r)} className="text-blue-500 hover:text-blue-700 p-0.5 rounded">
                                  <Pencil size={11} />
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  </WithCopy>
                </div>
              )
            })()}
          </div>
        </div>
      )}

      {modalOpen && modalForm && (
        <TxModal
          form={modalForm}
          splits={modalSplits}
          useSplits={modalUseSplits}
          setUseSplits={setModalUseSplits}
          onFormChange={setModalForm}
          onSplitsChange={setModalSplits}
          payees={payees}
          categories={categories}
          accounts={accounts}
          onSave={() => asOneAction(handleModalSave)}
          onDelete={handleModalDelete}
          onClose={() => setModalOpen(false)}
          onPayeeCreated={p => qc.setQueryData(['payees'], (old: Record<string,unknown>[]) => [...(old ?? []), { id: p.id, name: p.name }])}
          onCategoryCreated={c => qc.setQueryData(['categories'], (old: Record<string,unknown>[]) => [...(old ?? []), c])}
          saving={modalSaving}
          error={modalError}
          {...recurring}
        />
      )}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 6. CASH FLOW FORECAST
// ════════════════════════════════════════════════════════════════════════════
const CF_HORIZONS = [
  { label: '30d', days: 30 },
  { label: '60d', days: 60 },
  { label: '3m',  days: 90 },
  { label: '6m',  days: 180 },
  { label: '12m', days: 365 },
]
// Days from today through Dec 31 of the current year — recomputed on each use (not a
// fixed CF_HORIZONS entry) since "today" changes daily, unlike the other fixed presets.
function daysUntilEndOfYear(): number {
  const now = new Date()
  const eoy = new Date(now.getFullYear(), 11, 31)
  return Math.max(1, Math.ceil((eoy.getTime() - now.getTime()) / 86400000))
}
// Days from today through Dec 31 of next year, recomputed on each use like daysUntilEndOfYear.
function daysUntilEndOfNextYear(): number {
  const now = new Date()
  const end = new Date(now.getFullYear() + 1, 11, 31)
  return Math.max(1, Math.ceil((end.getTime() - now.getTime()) / 86400000))
}
// Complete calendar months elapsed so far this year (Jan = 0 of them, Aug = 7, Dec = 11) —
// floored at the slider's own minimum of 2 so early-year YTD doesn't request a degenerately
// short recurring window.
function ytdMonthsBack(): number {
  return Math.max(2, new Date().getMonth())
}
const CF_COLOR_MAP: Record<string, string> = {
  'Income · What-if':             '#A78BFA',
  'Expense · What-if':            '#7C3AED',
  'Income · Scheduled':           '#2ECC71',
  'Expense · Scheduled':          '#E74C3C',
  'Income · Recurring Template':  '#3498DB',
  'Expense · Recurring Template': '#F39C12',
  'Income · Recurring (est.)':    '#82E0AA',
  'Expense · Recurring (est.)':   '#F1948A',
  'Income · Seasonal (est.)':     '#A9DFBF',
  'Expense · Seasonal (est.)':    '#C0392B',
  'Income · Dividends (est.)':    '#9B59B6',
  'Income · Interest (est.)':     '#1ABC9C',
  'Income · Bonds (est.)':        '#B7950B',
  'Income · Owed to me (exp.)':   '#F472B6',
}

type CfAlert = {
  account_id: number; name: string; type: string; currency: string; severity: 'critical' | 'warning'
  already_below: boolean; balance_eur: number; floor_eur: number; breach_date: string; days_until: number
  min_balance_eur: number; min_date: string; shortfall_eur: number; recovery_date: string | null; days_below: number
  drivers: { date: string; label: string; amount_eur: number }[]
  suggested_transfers: { from_account_id: number; from_name: string; from_type: string; amount_eur: number; by_date: string; rate_pct: number }[]
  unfunded_eur: number; series: [string, number][]
}
type CfAccountRow = {
  account_id: number; name: string; type: string; currency: string; balance_eur: number; floor_eur: number | null
  min_balance_eur: number; min_date: string; end_balance_eur: number; status: 'ok' | 'warning' | 'critical' | 'excluded'; rate_pct: number; series?: number[]
}
type CfCardPayment = {
  date: string; statement_date: string; label: string; from_account_id: number; from_name: string
  card_account_id: number; card_name: string; amount_eur: number
}
type CfAlerts = { from: string | null; min_balance: number; accounts: CfAccountRow[]; alerts: CfAlert[]; card_payments: CfCardPayment[]; notes: string[] }

// Account-level cash-flow alerts: which day-to-day accounts are projected to run short within the
// horizon, why, and which other account could cover it (computed by api/routers/cash_alerts.py).
function CashFlowAlerts({ data, isDark }: { data: CfAlerts; isDark: boolean }) {
  const exporting = useExporting()
  const [chartFor, setChartFor] = useState<number | null>(null)
  const [showAll, setShowAll] = usePersist<boolean>('cf_alert_accounts_open', false)
  const critical = data.alerts.filter(a => a.severity === 'critical').length
  const warning = data.alerts.length - critical
  const [showCards, setShowCards] = useState(false)
  const badge = (sev: string) => sev === 'critical' ? 'bg-red-100 text-red-700' : sev === 'warning' ? 'bg-amber-100 text-amber-800' : sev === 'excluded' ? 'bg-slate-100 text-slate-500' : 'bg-green-100 text-green-700'

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <h3 className="text-sm font-semibold text-slate-700">⚠️ Account cash-flow alerts</h3>
        {data.alerts.length === 0 ? (
          <span className="text-xs px-2 py-0.5 rounded-full bg-green-100 text-green-700 font-medium">All clear</span>
        ) : (
          <>
            {critical > 0 && <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 text-red-700 font-medium">{critical} critical</span>}
            {warning > 0 && <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-medium">{warning} warning{warning === 1 ? '' : 's'}</span>}
          </>
        )}
        <Tooltip text={data.notes.join('\n\n')}>
          <span className="text-xs text-slate-400 cursor-help underline decoration-dotted">How this is worked out</span>
        </Tooltip>
      </div>

      {data.alerts.length === 0 && (
        <p className="text-sm text-slate-500">
          No account is projected to fall below its threshold ({fmtEur(data.min_balance)}) or credit limit within this horizon.
        </p>
      )}

      {data.alerts.map(a => {
        const floorLabel = a.type === 'Credit Card' ? `credit limit (${fmtEur(a.floor_eur)})` : `threshold (${fmtEur(a.floor_eur)})`
        const opened = chartFor === a.account_id
        return (
          <Notice key={a.account_id} level={a.severity === 'critical' ? 'critical' : 'warning'}
            title={<><AccountLink id={a.account_id} name={a.name} type={a.type} /> <span className="font-normal">· {a.type} · now {fmtEur(a.balance_eur)}</span></>}>
            <p>
              {a.already_below
                ? <>Already below the {floorLabel}.</>
                : <>Projected to fall below the {floorLabel} on <strong>{fmtDateOrMonth(a.breach_date)}</strong> (in {a.days_until} day{a.days_until === 1 ? '' : 's'}).</>}
              {' '}Lowest point <strong>{fmtEur(a.min_balance_eur)}</strong> on {fmtDateOrMonth(a.min_date)} — <strong>{fmtEur(a.shortfall_eur)}</strong> short.
              {' '}{a.recovery_date ? <>Back above on {fmtDateOrMonth(a.recovery_date)} ({a.days_below} day{a.days_below === 1 ? '' : 's'} below).</> : <>Does not recover within the horizon.</>}
            </p>
            {a.drivers.length > 0 && (
              <p>
                Main outflows until then: {a.drivers.map(d => `${d.label || '—'} ${fmtEur(d.amount_eur)} (${fmtDateOrMonth(d.date)})`).join(' · ')}
              </p>
            )}
            <div className="space-y-0.5">
              {a.suggested_transfers.map((t, i) => (
                <p key={i}>
                  Move <strong>{fmtEur(t.amount_eur)}</strong> from <AccountLink id={t.from_account_id} name={t.from_name} type={t.from_type} /> by <strong>{fmtDateOrMonth(t.by_date)}</strong>
                  {` · earns ${fmtPct(t.rate_pct, 2)} a year`}
                </p>
              ))}
              {a.unfunded_eur > 0.5 && (
                <p>
                  {a.suggested_transfers.length ? `${fmtEur(a.unfunded_eur)} of the shortfall` : 'The shortfall'} can't be covered from your other checking or savings accounts.
                </p>
              )}
            </div>
            <button type="button" className="text-blue-600 hover:underline" onClick={() => setChartFor(opened ? null : a.account_id)}>
              {opened ? 'Hide balance chart' : 'Show projected balance'}
            </button>
            {opened && (
              <Plot
                data={[
                  { x: a.series.map(p => p[0]), y: a.series.map(p => p[1]), type: 'scatter', mode: 'lines', name: 'Projected balance', line: { color: '#2563eb', width: 2 } },
                  { x: [a.series[0][0], a.series[a.series.length - 1][0]], y: [a.floor_eur, a.floor_eur], type: 'scatter', mode: 'lines', name: floorLabel, line: { color: '#dc2626', width: 1.5, dash: 'dot' } },
                ]}
                layout={{ height: 240, margin: { t: 10, r: 10, b: 40, l: 70 }, yaxis: { tickformat: ',.0f', tickprefix: '€' },
                  legend: { orientation: 'h' as const, y: -0.25 }, hovermode: 'x unified' as const, ...plotLayout(isDark) }}
                config={{ displayModeBar: false, responsive: true }}
                style={{ width: '100%' }}
              />
            )}
          </Notice>
        )
      })}

      {data.card_payments.length > 0 && (
        <div>
          <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setShowCards(!showCards)}>
            {showCards ? 'Hide' : 'Show'} projected credit-card payments ({data.card_payments.length})
          </button>
          {(exporting || showCards) && (
            <div data-sheet="Card payments" className="mt-2">
              <p className="text-xs text-slate-400 mb-1">Each payment is what the card owes on the statement it settles — its balance at the latest statement date on or before the due date, less payments made since — projected from the card's own spending.</p>
              <WithCopy>
                <div className="overflow-x-auto overflow-y-auto max-h-72 border border-slate-200 rounded-lg">
                  <table data-cards className="w-full text-sm">
                    <thead className="sticky top-0 z-10 bg-slate-50">
                      <tr className="text-xs text-slate-500 uppercase tracking-wide">
                        <th className="px-3 py-2 text-left">Due</th>
                        <th className="px-3 py-2 text-left">Statement</th>
                        <th className="px-3 py-2 text-left">Card</th>
                        <th className="px-3 py-2 text-left">Paid from</th>
                        <th className="px-3 py-2 text-right">Amount (€)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.card_payments.map((p, i) => (
                        <tr key={i} className="hover:bg-slate-50">
                          <td className="px-3 py-2 tabular-nums text-slate-600">{fmtDateOrMonth(p.date)}</td>
                          <td className="px-3 py-2 tabular-nums text-slate-500 text-xs">{fmtDateOrMonth(p.statement_date)}</td>
                          <td className="px-3 py-2 font-medium"><AccountLink id={p.card_account_id} name={p.card_name} type="Credit Card" /></td>
                          <td className="px-3 py-2 text-slate-500 text-xs"><AccountLink id={p.from_account_id} name={p.from_name} type="Checking" /></td>
                          <td className="px-3 py-2 text-right tabular-nums font-semibold">{fmtEur(p.amount_eur)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </WithCopy>
            </div>
          )}
        </div>
      )}

      {data.accounts.length > 0 && (
        <div>
          <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Hide' : 'Show'} all monitored accounts ({data.accounts.length})
          </button>
          {(exporting || showAll) && (
            <div data-sheet="Monitored accounts" className="mt-2">
              <WithCopy>
                <div className="overflow-x-auto overflow-y-auto max-h-72 border border-slate-200 rounded-lg">
                  <table data-cards className="w-full text-sm">
                    <thead className="sticky top-0 z-10 bg-slate-50">
                      <tr className="text-xs text-slate-500 uppercase tracking-wide">
                        <th className="px-3 py-2 text-left">Account</th>
                        <th className="px-3 py-2 text-left">Type</th>
                        <th className="px-3 py-2 text-right">Balance today (€)</th>
                        <th className="px-3 py-2 text-right">Lowest (€)</th>
                        <th className="px-3 py-2 text-left">On</th>
                        <th className="px-3 py-2 text-right">End of horizon (€)</th>
                        <th className="px-3 py-2 text-right">Earns (%/yr)</th>
                        <th className="px-3 py-2 text-left">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {[...data.accounts].sort((x, y) => (x.status === 'ok' || x.status === 'excluded' ? 1 : 0) - (y.status === 'ok' || y.status === 'excluded' ? 1 : 0) || x.min_balance_eur - y.min_balance_eur).map(r => (
                        <tr key={r.account_id} className="hover:bg-slate-50">
                          <td className="px-3 py-2 font-medium"><AccountLink id={r.account_id} name={r.name} type={r.type} /></td>
                          <td className="px-3 py-2 text-slate-500 text-xs">{r.type}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${r.balance_eur < 0 ? 'text-red-600' : ''}`}>{fmtEur(r.balance_eur)}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${r.min_balance_eur < 0 ? 'text-red-600' : ''}`}>{fmtEur(r.min_balance_eur)}</td>
                          <td className="px-3 py-2 text-slate-500 text-xs tabular-nums">{fmtDateOrMonth(r.min_date)}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${r.end_balance_eur < 0 ? 'text-red-600' : ''}`}>{fmtEur(r.end_balance_eur)}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-500">{r.rate_pct ? r.rate_pct.toFixed(2) : '—'}</td>
                          <td className="px-3 py-2"><span className={`text-xs px-2 py-0.5 rounded-full font-medium ${badge(r.status)}`}>{r.status === 'ok' ? 'OK' : r.status === 'excluded' ? 'Alerts off' : r.status}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </WithCopy>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Most months: one missed month allowed from a 3-month window up, then a quarter of them (same rule as the server).
const mostMonthsMin = (mb: number) => Math.max(2, Math.min(mb - 1, Math.ceil(mb * 0.75)))

// The tables of the Cash Flow Forecast share one grid, so that the same thing stands in the same place in each: date, name, account, category, amount, frequency, currency
// (widths in % of the table). A table without one of them gives its width to a neighbour; `gap` then keeps the text where it is in the others.
type CfCol = { label: string; width: number; as: 'date' | 'name' | 'text' | 'amount'; gap?: string }
const cfDate = (label: string): CfCol => ({ label, width: 10, as: 'date' })
const cfName = (label: string, width = 21): CfCol => ({ label, width, as: 'name' })
const cfText = (label: string, width: number): CfCol => ({ label, width, as: 'text' })
const cfAmount = (label = 'Amount (€)'): CfCol => ({ label, width: 11, as: 'amount' })
const CF_CURRENCY = cfText('Currency', 8), CF_CURRENCY_ALONE: CfCol = { label: 'Currency', width: 19, as: 'text', gap: 'md:ml-[calc(57.895%+13.9px)]' }    // skips Frequency (11 of 19)
const CF_COLS = {
  SCHEDULED: [cfDate('Date'), cfName('Payee'), cfText('Account', 22), cfText('Category', 17), cfAmount(), CF_CURRENCY_ALONE],
  TEMPLATES: [cfDate('Due date'), cfName('Payee'), cfText('Account', 22), cfText('Category', 17), cfAmount(), cfText('Frequency', 11), CF_CURRENCY],
  RECURRING: [cfDate('Est. date'), cfName('Payee', 43), cfText('Category', 17), cfAmount('Est. (€)'), cfText('Frequency', 11), CF_CURRENCY],
  SEASONAL: [cfDate('Month'), cfName('Usual payees', 43), cfText('Category', 17), { label: 'Est. (€)', width: 30, as: 'amount', gap: 'md:mr-[calc(63.333%+15.2px)]' }],      // skips Frequency and Currency (19 of 30)
  DIVIDENDS: [cfDate('Pay date'), cfName('Security', 60), cfAmount(), cfText('Frequency', 19)],
  INTEREST: [cfDate('Pay date'), cfName('Account', 60), cfAmount(), cfText('Frequency', 19)],
  OWED: [cfDate('Due date'), cfName('From'), cfText('For', 22), cfText('Repayment', 17), cfAmount(), CF_CURRENCY_ALONE],
  BONDS: [cfDate('Date'), cfName('Security'), cfText('Account', 22), cfText('Type', 17), cfAmount(), CF_CURRENCY_ALONE],
} satisfies Record<string, CfCol[]>
const CF_CELL = { date: 'tabular-nums text-slate-600', name: 'font-medium', text: 'text-slate-500', amount: 'text-right tabular-nums' }

function CfAmount({ v, color }: { v: unknown; color?: string }) {
  return <span className={`font-semibold ${color ?? (Number(v) < 0 ? 'text-red-600' : 'text-green-700')}`}>{fmtEur(Number(v))}</span>
}

function CfTable({ cols, rows, scrollKey }: { cols: CfCol[]; rows: React.ReactNode[][]; scrollKey: string }) {
  return (
    <WithCopy scrollKey={scrollKey}>
      <div className="overflow-x-auto overflow-y-auto max-h-72 border border-slate-200 rounded-lg [scrollbar-gutter:stable]">
        <table data-cards className="w-full text-[13px] md:table-fixed md:min-w-[60rem]">
          <colgroup className="hidden md:table-column-group">{cols.map(c => <col key={c.label} style={{ width: `${c.width}%` }} />)}</colgroup>
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="text-xs text-slate-500 uppercase tracking-wide">
              {cols.map(c => <th key={c.label} className={`px-3 py-2 whitespace-nowrap ${c.as === 'amount' ? 'text-right' : 'text-left'}`}><div className={c.gap}>{c.label}</div></th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((cells, i) => (
              <tr key={i} className="hover:bg-slate-50">
                {cells.map((v, j) => <td key={cols[j].label} className={`px-3 py-2 ${CF_CELL[cols[j].as]}`}><div className={cols[j].gap}>{v}</div></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </WithCopy>
  )
}

function CashFlowSection() {
  const exporting = useExporting()
  const { isDark } = useTheme()
  const [days, setDays] = usePersist<number>('cf_days', 60)
  // EOY is a mode, not a fixed day-count — persisting only a snapshotted "days
  // until Dec 31" (taken at click-time) would go stale the moment the day
  // rolls over: neither the fixed-horizon buttons nor EOY itself would still
  // match it (nothing highlighted, exactly what happened here), and the
  // actual query would keep using that stale count, silently drifting the
  // "through Dec 31" horizon past Dec 31 the longer it's left unclicked.
  // Persisting the mode instead and recomputing eoyDays fresh every render
  // keeps both the highlight and the underlying data correct indefinitely.
  const [isEoy, setIsEoy] = usePersist<boolean>('cf_days_eoy', false)
  // Next Year is a mode for the same reason (through Dec 31 of next year).
  const [isNextYear, setIsNextYear] = usePersist<boolean>('cf_days_next_year', false)
  const [monthsBack, setMonthsBack] = usePersist<number>('cf_months_back', 2)
  const [ytdRecurring, setYtdRecurring] = usePersist<boolean>('cf_recurring_ytd', false)
  const [includeBonds, setIncludeBonds] = usePersist<boolean>('cf_include_bonds', false)
  const [seasonal, setSeasonal] = usePersist<boolean>('cf_seasonal', true)
  const [mostMonths, setMostMonths] = usePersist<boolean>('cf_most_months', true)
  const { isAdmin } = useRole()
  const [owedOn, setOwedOn] = usePersist<boolean>('cf_owed', true)
  const withOwed = isAdmin && owedOn
  const [whatIf, setWhatIf] = usePersist<WhatIfItem[]>('cf_what_if', [])
  const [highlighted, setHighlighted] = useState<string | null>(null)
  const [presetAccountIds, setPresetAccountIds] = useState<number[] | undefined>(undefined)
  // The query waits for the account preset to report its choice: starting it with "all accounts"
  // and then again with the saved preset ran this (heavy) forecast twice on every visit.
  const [presetReady, setPresetReady] = useState(false)
  const [minBalance, setMinBalance] = usePersist<number>('cf_min_balance', 0)
  const [minInput, setMinInput] = useState(String(minBalance))
  const commitMin = () => {
    const v = Number(minInput.replace(',', '.'))
    if (Number.isFinite(v)) setMinBalance(v); else setMinInput(String(minBalance))
  }
  const eoyDays = daysUntilEndOfYear()
  const effectiveDays = isNextYear ? daysUntilEndOfNextYear() : isEoy ? eoyDays : days
  // Next Year shows Jan 1 – Dec 31 of next year only: the server still projects from today (the
  // balances and alerts need the months before), but returns rows and totals from Jan 1 on.
  const fromDate = isNextYear ? `${new Date().getFullYear() + 1}-01-01` : undefined
  const effectiveMonthsBack = ytdRecurring ? ytdMonthsBack() : monthsBack

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['cash-flow-forecast-full', effectiveDays, effectiveMonthsBack, presetAccountIds, minBalance, seasonal, mostMonths, fromDate, withOwed],
    queryFn: () => getCashFlowForecastFull(effectiveDays, effectiveMonthsBack, presetAccountIds, minBalance, seasonal, mostMonths, fromDate, withOwed),
    enabled: presetReady,
    placeholderData: keepPreviousData,   // keep the page on screen while a changed horizon/preset reloads
    staleTime: 120_000,
  })

  const result = data as {
    account_alerts: CfAlerts | null
    scheduled: Row[]
    templates: Row[]
    recurring: Row[]
    seasonal?: Row[]
    dividends: Row[]
    interest: Row[]
    bonds: Row[]
    owed?: Row[]
    owed_late?: Row[]
    metrics: { owed_in?: number; sched_in: number; sched_out: number; tmpl_in: number; tmpl_out: number; recur_in: number; recur_out: number; seas_in?: number; seas_out?: number; div_in: number; int_in: number; bond_in: number; net_total: number }
  } | undefined

  const whatIfRows = useMemo(() => whatIfFlows(whatIf, fromDate ?? todayLocal(), effectiveDays), [whatIf, fromDate, effectiveDays])
  const whatIfTotal = whatIfRows.reduce((t, w) => t + w.amount, 0)

  // Build chart data: aggregate scheduled + templates + recurring + dividends by calendar month
  const chartTraces = useMemo(() => {
    if (!result) return []
    const bySeriesMonth: Record<string, Record<string, number>> = {}
    const addRow = (date: string, amt: number, source: string) => {
      const flow = amt >= 0 ? 'Income' : 'Expense'
      const series = `${flow} · ${source}`
      const month = date.slice(0, 7) // YYYY-MM
      if (!bySeriesMonth[series]) bySeriesMonth[series] = {}
      bySeriesMonth[series][month] = (bySeriesMonth[series][month] ?? 0) + amt
    }
    for (const r of result.scheduled) addRow(String(r.date), Number(r.amount_eur), 'Scheduled')
    for (const r of result.templates) addRow(String(r.date), Number(r.amount_eur), 'Recurring Template')
    for (const r of result.recurring) addRow(String(r.date), Number(r.amount_eur), 'Recurring (est.)')
    for (const r of result.seasonal ?? []) addRow(String(r.date), Number(r.amount_eur), 'Seasonal (est.)')
    for (const r of result.dividends ?? []) addRow(String(r.date), Number(r.amount_eur), 'Dividends (est.)')
    for (const r of result.interest ?? []) addRow(String(r.date), Number(r.amount_eur), 'Interest (est.)')
    if (includeBonds) for (const r of result.bonds ?? []) addRow(String(r.date), Number(r.amount_eur), 'Bonds (est.)')
    for (const r of result.owed ?? []) addRow(String(r.date), Number(r.amount_eur), 'Owed to me (exp.)')
    for (const w of whatIfRows) addRow(w.date, w.amount, 'What-if')

    const allMonths = [...new Set([
      ...Object.values(bySeriesMonth).flatMap(m => Object.keys(m))
    ])].sort()

    return Object.entries(bySeriesMonth).map(([series, monthMap]) => ({
      x: allMonths.map(m => `${m}-01`),
      y: allMonths.map(m => monthMap[m] ?? 0),
      name: series,
      type: 'bar' as const,
      marker: { color: CF_COLOR_MAP[series] ?? '#94a3b8' },
    }))
  }, [result, includeBonds, whatIfRows])

  const m = result?.metrics
  const scheduled = result?.scheduled ?? []
  const templates = result?.templates ?? []
  const recurring = result?.recurring ?? []
  const seasonalRows = result?.seasonal ?? []
  // the seasonal table: one line per month and category (the API gives one per day, account and category)
  const seasonalByMonth = useMemo(() => {
    const acc: Record<string, { month: string; category: string; amount: number; payees: Set<string> }> = {}
    for (const r of seasonalRows) {
      const month = String(r.date).slice(0, 7), category = String(r.category || '—'), k = `${month}|${category}`
      acc[k] ??= { month, category, amount: 0, payees: new Set() }
      acc[k].amount += Number(r.amount_eur)
      if (r.payees_name) acc[k].payees.add(String(r.payees_name).replace(/ \+\d+ more$/, ''))
    }
    return Object.values(acc).sort((a, b) => a.month.localeCompare(b.month) || a.amount - b.amount)
  }, [seasonalRows])
  const dividends = result?.dividends ?? []
  const interest = result?.interest ?? []
  const bonds = includeBonds ? (result?.bonds ?? []) : []
  const owedRows = result?.owed ?? []
  const owedLate = result?.owed_late ?? []
  const effectiveBondIn = includeBonds ? (m?.bond_in ?? 0) : 0
  const effectiveNetTotal = m ? (includeBonds ? m.net_total : m.net_total - m.bond_in) + whatIfTotal : 0

  const KPI_METRICS = m ? [
    { label: 'Scheduled In',  value: fmtEur(m.sched_in),  color: 'text-green-700', tip: 'Total income from explicitly scheduled future transactions within the horizon.', target: 'cf-scheduled' },
    { label: 'Scheduled Out', value: fmtEur(m.sched_out), color: 'text-red-600',   tip: 'Total expenses from explicitly scheduled future transactions within the horizon.', target: 'cf-scheduled' },
    { label: 'Template In',   value: fmtEur(m.tmpl_in),   color: 'text-blue-700',  tip: 'Total income projected from your active Recurring Templates within the horizon.', target: 'cf-templates' },
    { label: 'Template Out',  value: fmtEur(m.tmpl_out),  color: 'text-orange-600', tip: 'Total expenses projected from your active Recurring Templates within the horizon.', target: 'cf-templates' },
    { label: 'Recurring In',  value: fmtEur(m.recur_in),  color: 'text-green-600', tip: 'Estimated income from statistically-detected recurring patterns not already covered by a template or scheduled entries, projected forward.', target: 'cf-recurring' },
    { label: 'Recurring Out', value: fmtEur(m.recur_out), color: 'text-red-500',   tip: 'Estimated expenses from statistically-detected recurring patterns not already covered by a template or scheduled entries, projected forward.', target: 'cf-recurring' },
    { label: 'Seasonal', value: fmtEur((m.seas_in ?? 0) + (m.seas_out ?? 0)), color: 'text-red-700', tip: seasonal ? 'Spending in categories marked Seasonal (Static Data → Categories; a parent covers every category below it), taken from the same dates one and two years back and averaged. Payees already projected above are left out.' : "Off — tick 'Seasonal' above to project holiday and other seasonal spending from the same months of the last two years.", target: 'cf-seasonal' },
    { label: 'Dividend Income', value: fmtEur(m.div_in),  color: 'text-purple-700', tip: 'Projected dividend income from currently-held securities within the horizon (Dividend Rate > Fwd Yield > Trailing 12m actual income).', target: 'cf-dividends' },
    { label: 'Interest Income', value: fmtEur(m.int_in),  color: 'text-teal-700', tip: "Projected interest within the horizon. Uses each account's manually-defined rate schedule (Static Data → Accounts → Interest Rates) where one exists, otherwise falls back to compounding the current balance forward at its last real interest period's APY% and payment cadence — same basis as the Savings tab's own Forecast view.", target: 'cf-interest' },
    { label: 'Bond Cash Flow', value: fmtEur(effectiveBondIn), color: 'text-amber-700', tip: includeBonds ? "Coupon payments and face-value maturity redemptions for currently-held bonds falling within the horizon. Zero-coupon instruments (e.g. T-Bills, Coupon Frequency = 'At Maturity') only contribute their face value at maturity — their return is embedded in the discount purchase price, not paid as a separate coupon." : "Excluded — enable 'Include Bonds' above to project bond coupon payments and maturity redemptions within the horizon.", target: 'cf-bonds' },
    ...(withOwed && (owedRows.length || owedLate.length) ? [{ label: 'Owed to me', value: fmtEur(m.owed_in ?? 0), color: 'text-pink-700', tip: 'What others are still to pay you back within the horizon (Recurring → Owed to me), on its due dates. Expected, not certain: the account alerts do not count on it.', target: 'cf-owed' }] : []),
    ...(whatIfRows.length ? [{ label: 'What-if', value: fmtEur(whatIfTotal), color: 'text-violet-700', tip: 'The possible purchases and income you are trying in “What if…” within the horizon. Included in Total Net and in the chart while they are ticked.', target: 'cf-whatif' }] : []),
    { label: 'Total Net',     value: fmtEur(effectiveNetTotal), color: effectiveNetTotal >= 0 ? 'text-green-700' : 'text-red-600', tip: `Net cash flow: sum of all scheduled, template, recurring, seasonal, dividend, and interest in/out amounts within the horizon${includeBonds ? ', plus bonds' : ' (bonds excluded — enable \'Include Bonds\' above)'}.`, target: 'cf-chart' },
  ] : []

  const scrollToSection = (id: string) => {
    const el = document.getElementById(id)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    setHighlighted(id)
    window.setTimeout(() => setHighlighted(h => h === id ? null : h), 1500)
  }

  return (
    <div className="space-y-6">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-6">
        <div className="flex flex-wrap items-center gap-2">
          <Tooltip text="How far ahead to project cash flows. Scheduled transactions are filtered to this window; recurring patterns are projected until the cutoff date.">
            <span className="text-sm text-slate-500 cursor-help underline decoration-dotted">Horizon</span>
          </Tooltip>
          <div className="flex flex-wrap gap-1">
            {CF_HORIZONS.map(h => (
              <button key={h.days} onClick={() => { setDays(h.days); setIsEoy(false); setIsNextYear(false) }}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${!isEoy && !isNextYear && days === h.days ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                {h.label}
              </button>
            ))}
            <Tooltip text="Project through Dec 31 of the current year.">
              <button onClick={() => { setIsEoy(true); setIsNextYear(false) }}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${isEoy && !isNextYear ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                EOY
              </button>
            </Tooltip>
            <Tooltip text="Show next calendar year only, Jan 1 to Dec 31. Account alerts still cover everything from today to Dec 31 of next year.">
              <button onClick={() => { setIsNextYear(true); setIsEoy(false) }}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${isNextYear ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                Next Year
              </button>
            </Tooltip>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Tooltip text={`A payee + category pair must appear in ${mostMonths ? `at least ${mostMonthsMin(effectiveMonthsBack)} of` : 'every one of'} the last ${effectiveMonthsBack} complete calendar months to be classified as recurring. Increase to require a longer consistent history; decrease to catch newer patterns.`}>
            <span className="text-sm text-slate-500 cursor-help underline decoration-dotted">Recurring window: <strong>{effectiveMonthsBack}m</strong></span>
          </Tooltip>
          <input type="range" min={2} max={6} step={1} value={monthsBack} disabled={ytdRecurring}
            onChange={e => setMonthsBack(Number(e.target.value))}
            className="w-24 accent-blue-600 disabled:opacity-40" />
          <Tooltip text="Use every complete calendar month so far this year instead of the slider above.">
            <label className="flex items-center gap-1.5 text-sm text-slate-500 cursor-pointer">
              <input type="checkbox" checked={ytdRecurring} onChange={e => setYtdRecurring(e.target.checked)}
                className="accent-blue-600" />
              YTD
            </label>
          </Tooltip>
          <Tooltip text="Count a payee + category as recurring when it may miss one month of the window (2 of 3, 3 of 4) or, over 6 months or more, a quarter of them (5 of 6, 9 of 11), so one missed month (a late bill, a month away) does not drop a regular payment. Its interval is then the median gap between months. Matters most with YTD.">
            <label className="flex items-center gap-1.5 text-sm text-slate-500 cursor-pointer">
              <input type="checkbox" checked={mostMonths} onChange={e => setMostMonths(e.target.checked)}
                className="accent-blue-600" />
              Most months
            </label>
          </Tooltip>
          <Tooltip text="Add spending that comes back every summer or Christmas but not every month: categories marked Seasonal in Static Data → Categories (a parent such as Vacation covers every category below it), projected from the same dates one and two years back and averaged.">
            <label className="flex items-center gap-1.5 text-sm text-slate-500 cursor-pointer">
              <input type="checkbox" checked={seasonal} onChange={e => setSeasonal(e.target.checked)}
                className="accent-blue-600" />
              Seasonal
            </label>
          </Tooltip>
          <Tooltip text="Project coupon payments and face-value maturity redemptions for currently-held bonds within the horizon. Off by default since a maturing bond's face value can be a large lump sum that dominates the chart.">
            <label className="flex items-center gap-1.5 text-sm text-slate-500 cursor-pointer">
              <input type="checkbox" checked={includeBonds} onChange={e => setIncludeBonds(e.target.checked)}
                className="accent-blue-600" />
              Include Bonds
            </label>
          </Tooltip>
          {isAdmin && <Tooltip text="Add what others are still to pay you back (Recurring → Owed to me), on its due dates. A repayment already entered as scheduled counts once, and one whose date has passed is listed but not counted.">
            <label className="flex items-center gap-1.5 text-sm text-slate-500 cursor-pointer">
              <input type="checkbox" checked={owedOn} onChange={e => setOwedOn(e.target.checked)}
                className="accent-blue-600" />
              Owed to me
            </label>
          </Tooltip>}
        </div>
        <div className="flex items-center gap-2">
          <Tooltip text="Account alerts flag a checking or savings account whose projected balance falls below this amount (0 = overdrawn). Credit cards are checked against their own credit limit instead.">
            <span className="text-sm text-slate-500 cursor-help underline decoration-dotted">Alert below (€)</span>
          </Tooltip>
          <input type="text" inputMode="decimal" value={minInput} onChange={e => setMinInput(e.target.value)}
            onBlur={commitMin} onKeyDown={e => { if (e.key === 'Enter') commitMin() }}
            className="w-24 rounded border border-slate-300 px-2 py-1 text-sm text-right tabular-nums" />
        </div>
      </div>

      {/* Account Selection — shares Net Worth's saved presets rather than keeping a separate set */}
      <PortfolioPresetBar reportScope="net_worth" eligibleTypes={ALL_ACCOUNT_TYPES}
        onChange={ids => { setPresetAccountIds(ids); setPresetReady(true) }} />

      {(!presetReady || isLoading) && <div className="flex justify-center py-12"><Spinner /></div>}
      {isFetching && !isLoading && presetReady && <p className="text-xs text-slate-400 -mb-3">Updating…</p>}

      {result && (<>
      {/* Account-level alerts */}
      {result.account_alerts && <CashFlowAlerts data={result.account_alerts} isDark={isDark} />}
      {result.account_alerts?.from && <div id="cf-whatif"><CashWhatIf from={result.account_alerts.from} accounts={result.account_alerts.accounts} items={whatIf} onItems={setWhatIf} /></div>}

      {/* KPI metrics */}
      {KPI_METRICS.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 2xl:grid-cols-11 gap-3">
          {KPI_METRICS.map(k => (
            <button
              key={k.label} type="button" onClick={() => scrollToSection(k.target)}
              className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5 text-left hover:bg-slate-100 hover:border-slate-300 transition-colors cursor-pointer"
            >
              <Tooltip text={k.tip}>
                <div className="text-xs text-slate-500 mb-0.5 cursor-help underline decoration-dotted">{k.label}</div>
              </Tooltip>
              <div className={`text-sm font-bold tabular-nums ${k.color}`}>{k.value}</div>
            </button>
          ))}
        </div>
      )}

      {/* Bar chart */}
      <div id="cf-chart" className={highlighted === 'cf-chart' ? 'ring-2 ring-blue-400 rounded-lg transition-shadow' : 'transition-shadow'}>
      {chartTraces.length > 0 ? (
        <Plot
          data={chartTraces}
          layout={{
            barmode: 'relative' as const,
            height: 320,
            margin: { t: 10, r: 10, b: 50, l: 70 },
            yaxis: { tickformat: ',.0f', tickprefix: '€' },
            xaxis: { tickformat: '%b %Y', dtick: 'M1', type: 'date' as const },
            legend: { orientation: 'h' as const, y: -0.35, x: 0.5, xanchor: 'center' as const },
            hovermode: 'x unified' as const,
            ...plotLayout(isDark),
          }}
          config={{ displayModeBar: false, responsive: true }}
          style={{ width: '100%' }}
        />
      ) : (
        <p className="text-sm text-slate-400 text-center py-6">No cash flows found within the selected horizon.</p>
      )}
      </div>

      {/* Explicitly Scheduled Future Transactions */}
      <div id="cf-scheduled" className={highlighted === 'cf-scheduled' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700 mb-2">📅 Explicitly Scheduled Future Transactions</h3>
        {scheduled.length === 0 ? (
          <p className="text-sm text-slate-400">No transactions scheduled within this horizon.</p>
        ) : (
          <CfTable cols={CF_COLS.SCHEDULED} scrollKey="cashflow-1" rows={scheduled.map(r => [fmtDateOrMonth(String(r.date)), String(r.payees_name || '—'),
            <AccountLink id={r.accounts_id as number} name={String(r.accounts_name || '—')} type={String(r.accounts_type ?? '')} />,
            String(r.category || '—'), <CfAmount v={r.amount_eur} />, <CurrencyLink code={r.currency || 'EUR'} />])} />
        )}
      </div>

      {/* Recurring Templates */}
      <div id="cf-templates" className={highlighted === 'cf-templates' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700 mb-1">🔂 Recurring Templates</h3>
        <p className="text-xs text-slate-400 mb-2">
          Every future occurrence of your active <strong>Recurring Templates</strong> (see Recurring page) within this horizon,
          projected forward from each template's own next due date and frequency.
        </p>
        {templates.length === 0 ? (
          <p className="text-sm text-slate-400">No active recurring templates due within this horizon.</p>
        ) : (
          <CfTable cols={CF_COLS.TEMPLATES} scrollKey="cashflow-2" rows={templates.map(r => [fmtDateOrMonth(String(r.date)), String(r.payees_name || '—'),
            <AccountLink id={r.accounts_id as number} name={String(r.accounts_name || '—')} type={String(r.accounts_type ?? '')} />,
            String(r.category || '—'), <CfAmount v={r.amount_eur} />, String(r.periodicity || '—'), <CurrencyLink code={r.currency || 'EUR'} />])} />
        )}
      </div>

      {/* Projected Recurring Payments */}
      <div id="cf-recurring" className={highlighted === 'cf-recurring' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700 mb-1">🔁 Projected Recurring Payments</h3>
        <p className="text-xs text-slate-400 mb-2">
          Payee + Category combinations detected in <strong>{mostMonths ? `at least ${mostMonthsMin(effectiveMonthsBack)}` : 'every one'}</strong> of the last <strong>{effectiveMonthsBack} complete months</strong>,
          projected forward at their average payment interval. A payee + category with an active Recurring Template above is
          left out, and one with scheduled entries is projected only after the last of them (marked below), so nothing is counted twice.
        </p>
        {recurring.length === 0 ? (
          <p className="text-sm text-slate-400">No recurring payments projected within this horizon.</p>
        ) : (
          <CfTable cols={CF_COLS.RECURRING} scrollKey="cashflow-3" rows={recurring.map(r => [fmtDateOrMonth(String(r.date)),
            <>
              {String(r.payees_name || '—')}{!!r.after_scheduled && ' '}
              {!!r.after_scheduled && (
                <Tooltip text={`Scheduled entries for this payee and category end on ${fmtDateOrMonth(String(r.after_scheduled))}; this continues the pattern after them, at its usual amount.`}>
                  <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 text-[10px] font-normal whitespace-nowrap cursor-help">after scheduled</span>
                </Tooltip>
              )}
            </>,
            String(r.category || '—'), <CfAmount v={r.amount_eur} />, Number(r.avg_days_between) === 1 ? 'Every day' : `Every ${String(r.avg_days_between)} days`, <CurrencyLink code={r.currency || 'EUR'} />])} />
        )}
      </div>

      {/* Seasonal spending */}
      <div id="cf-seasonal" className={highlighted === 'cf-seasonal' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700 mb-1">🏖️ Projected Seasonal Spending</h3>
        <p className="text-xs text-slate-400 mb-2">
          Spending in categories marked <strong>Seasonal</strong> (Static Data → Categories; a parent covers every category below it),
          taken from the same dates one and two years back and averaged. Payees with a scheduled entry or Recurring Template, and payee +
          category pairs already projected as recurring above, are left out.
        </p>
        {!seasonal ? (
          <p className="text-sm text-slate-400">Off — tick <strong>Seasonal</strong> above to include it.</p>
        ) : seasonalByMonth.length === 0 ? (
          <p className="text-sm text-slate-400">Nothing projected: no category is marked Seasonal, or there was no spending in them in these months of the last two years.</p>
        ) : (
          <CfTable cols={CF_COLS.SEASONAL} scrollKey="cashflow-4" rows={seasonalByMonth.map(r => [fmtDateOrMonth(r.month),
            `${[...r.payees].slice(0, exporting ? undefined : 3).join(', ')}${!exporting && r.payees.size > 3 ? ` +${r.payees.size - 3}` : ''}`, r.category, <CfAmount v={r.amount} />])} />
        )}
      </div>

      {/* Owed to me */}
      {withOwed && (owedRows.length > 0 || owedLate.length > 0) && (
        <div id="cf-owed" className={highlighted === 'cf-owed' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
          <h3 className="text-sm font-semibold text-slate-700 mb-1">🤝 Expected Repayments</h3>
          <p className="text-xs text-slate-400 mb-2">
            What others are still to pay you back within this horizon, from <Link to="/recurring?tab=owed" className="text-blue-600 hover:underline">Owed to me</Link>, on
            its due dates. Expected, not certain. Repayments already entered as scheduled are in the first table instead.
          </p>
          {owedLate.length > 0 && (
            <p className="text-xs text-amber-700 mb-2">
              {fmtEur(owedLate.reduce((t, r) => t + Number(r.amount_eur), 0))} was due by today and has not arrived ({[...new Set(owedLate.map(r => String(r.payees_name)))].join(', ')}). It is not
              counted here, as there is no telling when it will come.
            </p>
          )}
          {owedRows.length > 0 && (
            <CfTable cols={CF_COLS.OWED} scrollKey="cashflow-8" rows={owedRows.map(r => [fmtDateOrMonth(String(r.date)), String(r.payees_name || '—'), String(r.title || '—'),
              Number(r.of) > 1 ? `${r.no} of ${r.of}` : 'In all', <CfAmount v={r.amount_eur} color="text-pink-700" />, <CurrencyLink code={r.currency || 'EUR'} />])} />
          )}
        </div>
      )}

      {/* Dividend Income */}
      <div id="cf-dividends" className={highlighted === 'cf-dividends' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700 mb-1">💰 Expected Dividend Income</h3>
        <p className="text-xs text-slate-400 mb-2">
          Projected dividend payments for currently-held securities within this horizon, using the same forecast
          logic as the Dividend Tracker (Dividend Rate &gt; Fwd Yield &gt; Trailing 12m actual income).
        </p>
        {dividends.length === 0 ? (
          <p className="text-sm text-slate-400">No dividend payments projected within this horizon.</p>
        ) : (
          <CfTable cols={CF_COLS.DIVIDENDS} scrollKey="cashflow-5" rows={dividends.map(r => [fmtDateOrMonth(String(r.date)), <SecLink id={r.securities_id}>{String(r.payees_name || '—')}</SecLink>,
            <CfAmount v={r.amount_eur} color="text-purple-700" />, String(r.frequency || '—')])} />
        )}
      </div>

      {/* Interest Income */}
      <div id="cf-interest" className={highlighted === 'cf-interest' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700 mb-1">🏦 Expected Interest Income</h3>
        <p className="text-xs text-slate-400 mb-2">
          Projected interest within this horizon. Accounts with a manually-defined rate schedule (Static Data →
          Accounts → Interest Rates) use that balance-tiered rate; other Savings accounts fall back to compounding
          their current balance forward at the last real interest period's APY% and payment cadence — same basis as
          the Savings tab's own Forecast view.
        </p>
        {interest.length === 0 ? (
          <p className="text-sm text-slate-400">No interest projected within this horizon.</p>
        ) : (
          <CfTable cols={CF_COLS.INTEREST} scrollKey="cashflow-6" rows={interest.map(r => [fmtDateOrMonth(String(r.date)), String(r.payees_name || '—'),
            <CfAmount v={r.amount_eur} color="text-teal-700" />, String(r.frequency || '—')])} />
        )}
      </div>

      {/* Bond Coupons & Maturities */}
      <div id="cf-bonds" className={highlighted === 'cf-bonds' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 transition-shadow' : 'p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700 mb-1">🏛️ Bond Coupons &amp; Maturities</h3>
        <p className="text-xs text-slate-400 mb-2">
          Coupon payments and face-value redemptions for currently-held bonds within this horizon, projected from
          each bond's own Maturity Date, Coupon Rate, and Coupon Frequency (Static Data → Securities). Zero-coupon
          instruments (Coupon Frequency = "At Maturity", e.g. T-Bills) only contribute their face value at
          maturity — their return is embedded in the discount purchase price rather than paid separately.
        </p>
        {bonds.length === 0 ? (
          <p className="text-sm text-slate-400">
            {includeBonds ? 'No bond coupons or maturities projected within this horizon.' : "Excluded — enable 'Include Bonds' above to project bond coupon payments and maturity redemptions within this horizon."}
          </p>
        ) : (
          <CfTable cols={CF_COLS.BONDS} scrollKey="cashflow-7" rows={bonds.map(r => [fmtDateOrMonth(String(r.date)), <SecLink id={r.securities_id}>{String(r.payees_name || '—')}</SecLink>,
            <AccountLink id={r.accounts_id as number} name={String(r.accounts_name || '—')} type={String(r.accounts_type ?? '')} />,
            <span className={`px-1.5 py-0.5 rounded-full text-xs font-medium ${r.kind === 'Maturity' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600'}`}>{String(r.kind)}</span>,
            <CfAmount v={r.amount_eur} color="text-amber-700" />, <CurrencyLink code={r.currency || 'EUR'} />])} />
        )}
      </div>
      </>)}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 7. BUDGET & SPENDING
// ════════════════════════════════════════════════════════════════════════════
function BudgetReport() {
  const { isDark } = useTheme()
  const qc = useQueryClient()
  const { readOnly } = useRole()
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [refYears, setRefYears] = useState(2)
  const [budgetEdits, setBudgetEdits] = useState<Record<number, string>>({})
  const [saveMsg, setSaveMsg] = useState<string | null>(null)
  const [drillCat, setDrillCat] = useState<string | null>(null)
  const [why, setWhy] = useState<number | null>(null)
  const [copyFromYear, setCopyFromYear] = useState(now.getFullYear() - 1)
  const [copySource, setCopySource] = useState<'budget' | 'actual'>('budget')
  // Prorated: each annual budget is cut to the part of the year gone by, so a category is judged against where it should be by today.
  const [budgetMode, setBudgetMode] = usePersist<'annual' | 'prorated'>('budget_mode', 'annual')
  const [budgetFilter, setBudgetFilter] = usePersist<'all' | 'over' | 'low'>('budget_filter', 'all')
  const [overPct, setOverPct] = usePersist('budget_over_pct', 10)    // "over budget by more than" this %
  const [lowPct, setLowPct] = usePersist('budget_low_pct', 80)       // "low utilization": less than this % used

  const isCurrentYear = year === now.getFullYear()
  const ytdLabel = isCurrentYear ? 'YTD Actual' : 'Actual'
  const priorLabel = `${year - 1} Actual`
  const avgCol = `Avg/Year (${refYears}y)`

  const { data = [], isLoading } = useQuery({
    queryKey: ['budget-vs-actual', year, refYears],
    queryFn: () => getBudgetVsActual(year, refYears),
  })
  const { data: incomeData } = useQuery({
    queryKey: ['annual-income', year],
    queryFn: () => getAnnualIncome(year),
  })
  const { data: txData = [], isLoading: txLoading } = useQuery({
    queryKey: ['ytd-expense-tx', year],
    queryFn: () => getYtdExpenseTransactions(year),
    staleTime: 120_000,
  })

  const rows = data as Row[]
  const txRows = txData as Row[]

  // Summary KPIs
  const totalAvg    = rows.reduce((s, r) => s + Number(r.avg_annual_hist ?? 0), 0)
  const totalPrior  = rows.reduce((s, r) => s + Number(r.prior_year_amount ?? 0), 0)
  const totalBudget = rows.reduce((s, r) => s + Number(r.budget_amount ?? 0), 0)
  const totalActual = rows.reduce((s, r) => s + Number(r.actual_amount ?? 0), 0)
  const totalCarried = rows.reduce((s, r) => s + Number(r.carried_in ?? 0), 0)
  const variance    = totalBudget + totalCarried - totalActual
  const totalIncome = Number((incomeData as { total_income_eur?: number } | undefined)?.total_income_eur ?? 0)

  // Budget rows with editable amounts
  const budgetedRows = rows.filter(r => Number(r.budget_amount) > 0)
  // Share of the year gone by, today included: 1 for a past year, 0 for a future one.
  const yearStart = new Date(year, 0, 1).getTime()
  const yearDays = (new Date(year + 1, 0, 1).getTime() - yearStart) / 86_400_000
  const pctOfYear = year < now.getFullYear() ? 1 : year > now.getFullYear() ? 0
    : Math.min(1, (Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - yearStart) / 86_400_000) + 1) / yearDays)
  const prorated = budgetMode === 'prorated' && pctOfYear > 0
  // The saved budget: figures, colours and filters change only once an edit is saved, so a row neither
  // recalculates nor drops out of a filter while its new amount is still being typed.
  const budgetOf = (r: Row) => Number(r.budget_amount ?? 0)
  // Carry-over: what earlier years left (or overspent) comes on top of this year's budget, all of it from January.
  const carriedOf = (r: Row) => Number(r.carried_in ?? 0)
  const anyCarry = rows.some(r => r.carry_over)
  // The budget a category is measured against: the annual one, or its prorated share to date.
  const measureOf = (r: Row) => budgetOf(r) * (prorated ? pctOfYear : 1) + carriedOf(r)
  // % used against that budget; an unbudgeted category with spending counts as over by any margin.
  const usedPct = (r: Row) => {
    const m = measureOf(r), act = Number(r.actual_amount ?? 0)
    return m > 0 ? act / m * 100 : act > 0 ? Infinity : null
  }
  const shownRows = rows.filter(r => {
    if (budgetFilter === 'all') return true
    const pct = usedPct(r)
    if (budgetFilter === 'over') return pct != null && pct > 100 + overPct
    return budgetOf(r) > 0 && pct != null && pct < lowPct
  })
  const totalMeasure = rows.reduce((s, r) => s + measureOf(r), 0)
  const estAnnual = pctOfYear > 0 ? totalActual / pctOfYear : 0

  const saveMut = useMutation({
    mutationFn: async () => {
      const promises = Object.entries(budgetEdits).map(([catId, val]) =>
        saveBudget({ year, categories_id: Number(catId), budget_amount: parseFloat(val) || 0 })
      )
      await Promise.all(promises)
    },
    onSuccess: async () => {
      // The saved figures are fetched first, so the inputs never flash back to the old amounts in between.
      await qc.invalidateQueries({ queryKey: ['budget-vs-actual'] })
      setSaveMsg('✅ Budgets saved!')
      setBudgetEdits({})
      setTimeout(() => setSaveMsg(null), 3000)
    },
    onError: () => setSaveMsg('❌ Save failed'),
  })

  const carryMut = useMutation({
    mutationFn: (v: { cat: number; on: boolean }) => setBudgetCarryOver(v.cat, year, v.on),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['budget-vs-actual'] }),
    onError: () => setSaveMsg('❌ Save failed'),
  })

  const copyMut = useMutation({
    mutationFn: async () => {
      const srcRows = (await getBudgetVsActual(copyFromYear, refYears)) as Row[]
      const srcField = copySource === 'budget' ? 'budget_amount' : 'actual_amount'
      const toCopy = srcRows.filter(r => Number(r[srcField]) > 0)
      await Promise.all(toCopy.map(r =>
        saveBudget({ year, categories_id: Number(r.categories_id), budget_amount: Number(r[srcField]) })
      ))
      return toCopy.length
    },
    onSuccess: (n) => {
      const srcLabel = copySource === 'budget' ? 'budget' : 'actuals'
      setSaveMsg(`✅ Copied ${n} ${srcLabel === 'actuals' ? 'categories from' : 'budgets from'} ${copyFromYear} ${srcLabel} to ${year} budget!`)
      setBudgetEdits({})
      qc.invalidateQueries({ queryKey: ['budget-vs-actual'] })
      setTimeout(() => setSaveMsg(null), 3000)
    },
    onError: () => setSaveMsg('❌ Copy failed'),
  })

  // Drill-down categories
  const catTotals: Record<string, number> = {}
  for (const r of txRows) {
    const cat = String(r.category)
    catTotals[cat] = (catTotals[cat] ?? 0) + Number(r.amount_eur ?? 0)
  }
  const allCats = Object.keys(catTotals).sort()
  const drillRows = drillCat ? txRows.filter(r => String(r.category) === drillCat) : []

  // Bar chart for budgeted categories
  const chartRows = rows.filter(r => Number(r.budget_amount) > 0)
  const catNames = chartRows.map(r => String(r.categories_name))

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="space-y-6">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-6">
        <div className="flex items-center gap-2">
          <label className="text-sm font-medium text-slate-600">Year</label>
          <Input type="number" className="w-24" value={year}
            onChange={e => { setYear(Number(e.target.value)); setDrillCat(null) }} />
        </div>
        <div className="flex items-center gap-3">
          <label className="text-sm font-medium text-slate-600">Reference years (hist avg): {refYears}</label>
          <input type="range" min={1} max={5} value={refYears}
            onChange={e => setRefYears(Number(e.target.value))} className="w-28" />
        </div>
        <div className="flex items-center gap-1.5">
          <label className="text-sm font-medium text-slate-600">Copy</label>
          <Select className="w-20" value={copySource} onChange={e => setCopySource(e.target.value as 'budget' | 'actual')}>
            <option value="budget">Budget</option>
            <option value="actual">Actual</option>
          </Select>
          <Input type="number" className="w-20" value={copyFromYear}
            onChange={e => setCopyFromYear(Number(e.target.value))} />
          <Button size="sm" variant="secondary" disabled={(copySource === 'budget' && copyFromYear === year) || copyMut.isPending}
            onClick={() => {
              const srcLabel = copySource === 'budget' ? 'budget' : 'actual spend'
              if (window.confirm(`Copy ${srcLabel} from ${copyFromYear} into ${year}'s budget? This will overwrite any existing ${year} budget for those categories.`)) {
                setSaveMsg(null)
                copyMut.mutate()
              }
            }}>
            {copyMut.isPending ? <Spinner size={12} /> : null} 📋 Copy
          </Button>
        </div>
      </div>

      {/* Mode and filters */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-medium text-slate-600">Compare with</span>
          {([['annual', 'Annual budget'], ['prorated', 'Prorated to date']] as const).map(([k, label]) => (
            <button key={k} onClick={() => setBudgetMode(k)} disabled={k === 'prorated' && pctOfYear === 0}
              title={k === 'prorated' ? `Each budget × ${(pctOfYear * 100).toFixed(1)}% of the year gone by` : 'The whole year\'s budget'}
              className={`px-2.5 py-1 rounded text-xs font-medium disabled:opacity-40 ${budgetMode === k ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{label}</button>
          ))}
          {prorated && pctOfYear < 1 && <span className="text-xs text-slate-400 ml-1">{(pctOfYear * 100).toFixed(1)}% of {year}</span>}
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-medium text-slate-600">Show</span>
          <button onClick={() => setBudgetFilter('all')}
            className={`px-2.5 py-1 rounded text-xs font-medium ${budgetFilter === 'all' ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'}`}>All</button>
          <button onClick={() => setBudgetFilter('over')}
            className={`px-2.5 py-1 rounded text-xs font-medium ${budgetFilter === 'over' ? 'bg-red-600 text-white' : 'bg-slate-100 text-slate-600'}`}>Over by &gt;</button>
          <input type="number" min={0} step={5} value={overPct} onChange={e => setOverPct(Math.max(0, Number(e.target.value) || 0))}
            className="w-14 text-right text-xs border border-slate-300 rounded px-1.5 py-1" />
          <span className="text-xs text-slate-500 mr-2">%</span>
          <button onClick={() => setBudgetFilter('low')}
            className={`px-2.5 py-1 rounded text-xs font-medium ${budgetFilter === 'low' ? 'bg-amber-500 text-white' : 'bg-slate-100 text-slate-600'}`}>Used &lt;</button>
          <input type="number" min={0} step={5} value={lowPct} onChange={e => setLowPct(Math.max(0, Number(e.target.value) || 0))}
            className="w-14 text-right text-xs border border-slate-300 rounded px-1.5 py-1" />
          <span className="text-xs text-slate-500">%</span>
        </div>
      </div>

      {/* Summary KPIs */}
      <div className={`grid grid-cols-2 sm:grid-cols-3 ${prorated ? (anyCarry ? 'lg:grid-cols-9' : 'lg:grid-cols-8') : anyCarry ? 'lg:grid-cols-7' : 'lg:grid-cols-6'} gap-3`}>
        {[
          { label: avgCol,         value: fmtEur(totalAvg),    color: 'text-slate-700' },
          { label: priorLabel,     value: fmtEur(totalPrior),  color: 'text-slate-700' },
          { label: 'Annual Budget',value: fmtEur(totalBudget), color: 'text-blue-700'  },
          ...(anyCarry ? [{ label: 'Carried Over', value: fmtEur(totalCarried), color: totalCarried < 0 ? 'text-red-600' : 'text-blue-700' }] : []),
          ...(prorated ? [{ label: 'Budget to Date', value: fmtEur(totalMeasure), color: 'text-blue-700' }] : []),
          { label: ytdLabel,       value: fmtEur(totalActual), color: 'text-slate-700' },
          ...(prorated ? [{ label: 'Est. Annual', value: fmtEur(estAnnual), color: estAnnual > totalBudget + totalCarried ? 'text-red-600' : 'text-slate-700' }] : []),
          { label: prorated ? 'Variance to Date' : 'Variance', value: fmtEur(prorated ? totalMeasure - totalActual : variance),
            color: (prorated ? totalMeasure - totalActual : variance) >= 0 ? 'text-green-700' : 'text-red-600' },
          { label: isCurrentYear ? 'YTD Income' : 'Annual Income', value: fmtEur(totalIncome), color: 'text-green-700' },
        ].map(m => (
          <div key={m.label} className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5">
            <div className="text-xs text-slate-500 mb-0.5">{m.label}</div>
            <div className={`text-sm font-bold tabular-nums ${m.color}`}>{m.value}</div>
          </div>
        ))}
      </div>

      {/* Editable budget table */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold text-slate-700">
            Set Annual Budgets
            {budgetFilter !== 'all' && <span className="ml-2 text-xs font-normal text-slate-500">
              {shownRows.length} of {rows.length} categories — {budgetFilter === 'over' ? `over ${prorated ? 'the budget to date' : 'budget'} by more than ${overPct}%` : `under ${lowPct}% of ${prorated ? 'the budget to date' : 'budget'} used`}
            </span>}
          </h3>
          {Object.keys(budgetEdits).length > 0 && (
            <Button size="sm" onClick={() => { setSaveMsg(null); saveMut.mutate() }} disabled={saveMut.isPending}>
              {saveMut.isPending ? <Spinner size={12} /> : null} 💾 Save All Budgets
            </Button>
          )}
        </div>
        {saveMsg && <div className="text-sm mb-2 text-green-700">{saveMsg}</div>}
        <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] border border-slate-200 rounded-lg">
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
              <th className="px-3 py-2 text-left">Category</th>
              <th className="px-3 py-2 text-right">{avgCol}</th>
              <th className="px-3 py-2 text-right">{priorLabel}</th>
              <th className="px-3 py-2 text-right">Budget (€) ✏️</th>
              <th className="px-3 py-2 text-right" title={`Tick a category to bring in what its ${year - 1} budget left over, or overspent, and so on for every year after. Off by default.`}>Carry over (€)</th>
              {prorated && <th className="px-3 py-2 text-right" title="The annual budget × the share of the year gone by, and what was carried over">Budget to Date</th>}
              <th className="px-3 py-2 text-right">{ytdLabel}</th>
              {prorated && <th className="px-3 py-2 text-right" title="The spending so far, carried on at the same pace to the end of the year">Est. Annual</th>}
              <th className="px-3 py-2 text-right">{prorated ? 'Variance to Date' : 'Variance'}</th>
              <th className="px-3 py-2 text-right">% Used</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {shownRows.length === 0 && (
                <tr><td colSpan={prorated ? 10 : 8} className="px-3 py-6 text-center text-xs text-slate-400">No category matches this filter.</td></tr>
              )}
              {shownRows.map(r => {
                const catId = Number(r.categories_id)
                const budg = budgetOf(r)
                const meas = measureOf(r)
                const act  = Number(r.actual_amount ?? 0)
                const varE = meas - act
                const pct  = meas > 0 ? act / meas * 100 : null
                const est  = pctOfYear > 0 ? act / pctOfYear : 0
                return (
                  <tr key={catId} className={`hover:bg-slate-50 ${act > meas ? 'bg-red-50/30' : ''}`}>
                    <td className="px-3 py-1.5 text-slate-700 text-xs">{String(r.categories_name)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-slate-400 text-xs">{fmtEur(Number(r.avg_annual_hist ?? 0))}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-slate-400 text-xs">{fmtEur(Number(r.prior_year_amount ?? 0))}</td>
                    <td className="px-2 py-1">
                      <input
                        type="number" min={0} step={100}
                        value={catId in budgetEdits ? budgetEdits[catId] : String(Number(r.budget_amount ?? 0))}
                        onChange={e => setBudgetEdits(prev => ({ ...prev, [catId]: e.target.value }))}
                        className="w-28 text-right text-xs border border-slate-300 rounded px-2 py-1 focus:border-blue-400 focus:outline-none font-medium"
                      />
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-xs whitespace-nowrap">
                      {Boolean(r.carry_over) && <span className={`mr-1.5 ${carriedOf(r) < 0 ? 'text-red-600' : 'text-blue-700'}`} title={`Available in ${year}: ${fmtEur(budg + carriedOf(r))}`}>{fmtEur(carriedOf(r))}</span>}
                      <input type="checkbox" checked={Boolean(r.carry_over)} disabled={readOnly || carryMut.isPending} aria-label={`Carry over ${String(r.categories_name)}`}
                        onChange={e => carryMut.mutate({ cat: catId, on: e.target.checked })} />
                    </td>
                    {prorated && <td className="px-3 py-1.5 text-right tabular-nums text-xs text-blue-700">{fmtEur(meas)}</td>}
                    <td className="px-3 py-1.5 text-right tabular-nums text-xs">{fmtEur(act)}</td>
                    {prorated && <td className={`px-3 py-1.5 text-right tabular-nums text-xs ${est > budg + carriedOf(r) ? 'text-red-600' : 'text-slate-500'}`}>{fmtEur(est)}</td>}
                    <td className={`px-3 py-1.5 text-right tabular-nums text-xs font-medium ${varE >= 0 ? 'text-green-600' : 'text-red-600'}`}>{fmtEur(varE)}</td>
                    <td className="px-3 py-1.5 text-right">
                      {pct != null ? (
                        <div className="flex items-center gap-1.5 justify-end">
                          <div className="w-14 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                            <div className={`h-full rounded-full ${pct > 100 ? 'bg-red-500' : pct > 80 ? 'bg-amber-500' : 'bg-green-500'}`}
                              style={{ width: `${Math.min(pct, 100)}%` }} />
                          </div>
                          <span className="text-xs tabular-nums text-slate-500">{pct.toFixed(0)}%</span>
                        </div>
                      ) : '—'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Bar chart — budgeted categories only */}
      {chartRows.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-slate-700 mb-2">Budget vs Actual — {year}</h3>
          <Plot
            data={[
              { x: catNames, y: chartRows.map(r => Number(r.avg_annual_hist ?? 0)), name: `Avg (${refYears}y)`, type: 'bar', marker: { color: '#94a3b8' } },
              { x: catNames, y: chartRows.map(r => Number(r.prior_year_amount ?? 0)), name: `${year - 1} Actual`, type: 'bar', marker: { color: '#f59e0b' } },
              { x: catNames, y: chartRows.map(r => budgetOf(r) + carriedOf(r)), name: anyCarry ? 'Budget + carried over' : 'Budget', type: 'bar', marker: { color: '#3b82f6' } },
              { x: catNames, y: chartRows.map(r => Number(r.actual_amount ?? 0)), name: ytdLabel, type: 'bar', marker: { color: '#ef4444' } },
            ]}
            layout={{ barmode: 'group', height: 340, margin: { t: 10, r: 10, b: 100, l: 70 },
              xaxis: { tickangle: -35 }, yaxis: { tickformat: ',.0f', tickprefix: '€' },
              legend: { orientation: 'h', y: -0.45 }, ...plotLayout(isDark) }}
            config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
        </div>
      )}

      {/* Progress bars */}
      {budgetedRows.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-slate-700 mb-3">Progress per Category</h3>
          {why != null && <ExplainWindow what={{ year, category: why }} onClose={() => setWhy(null)} />}
          <div className="space-y-3">
            {budgetedRows.map((r, i) => {
              const budget = budgetOf(r) + carriedOf(r)
              const actual = Number(r.actual_amount ?? 0)
              const pct    = budget > 0 ? Math.min(actual / budget, 1) : 0
              const over   = Boolean(r.over_budget)
              const expected = isCurrentYear ? budgetOf(r) * pctOfYear + carriedOf(r) : null
              return (
                <div key={i}>
                  <div className="flex justify-between text-xs mb-1">
                    <span className={`font-medium ${over ? 'text-red-600' : 'text-slate-700'}`}>
                      {over ? '🔴' : '🟢'} {String(r.categories_name)}
                      <button type="button" className="ml-2 font-normal text-blue-600 hover:underline" onClick={() => setWhy(Number(r.categories_id))}>Why?</button>
                    </span>
                    <span className="tabular-nums text-slate-500">
                      {fmtEur(actual)} / {fmtEur(budget)}
                      {expected != null && <span className="text-slate-400 ml-1">(expected {fmtEur(expected)})</span>}
                    </span>
                  </div>
                  <div className="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
                    <div className={`h-full rounded-full transition-all ${over ? 'bg-red-500' : pct > 0.8 ? 'bg-amber-400' : 'bg-green-500'}`}
                      style={{ width: `${pct * 100}%` }} />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Transaction drill-down */}
      <div>
        <h3 className="text-sm font-semibold text-slate-700 mb-2">{year} Transactions by Category</h3>
        {txLoading ? <Spinner /> : (
          <>
            <select value={drillCat ?? ''} onChange={e => setDrillCat(e.target.value || null)}
              className="border border-slate-300 rounded-md px-3 py-1.5 text-sm w-full max-w-md mb-3">
              <option value="">Select category…</option>
              {allCats.map(cat => (
                <option key={cat} value={cat}>{cat} — {fmtEur(catTotals[cat])}</option>
              ))}
            </select>
            {drillCat && drillRows.length > 0 && (
              <div>
                <p className="text-xs text-slate-500 mb-2">{drillRows.length} transaction(s) · total {fmtEur(catTotals[drillCat] ?? 0)}</p>
                <WithCopy>
                <div className="overflow-x-auto border border-slate-200 rounded-lg max-h-72">
                  <table className="w-full text-xs">
                    <thead><tr className="bg-slate-50 sticky top-0">
                      <th className="px-3 py-2 text-left font-medium text-slate-600">Date</th>
                      <th className="px-3 py-2 text-left font-medium text-slate-600">Payee</th>
                      <th className="px-3 py-2 text-right font-medium text-slate-600">Amount (€)</th>
                      <th className="px-3 py-2 text-left font-medium text-slate-600">Notes</th>
                    </tr></thead>
                    <tbody>
                      {drillRows.map((r, i) => (
                        <tr key={i} className={i % 2 === 0 ? 'bg-white' : 'bg-slate-50'}>
                          <td className="px-3 py-1.5 text-slate-500">{fmtDateOrMonth(String(r.date))}</td>
                          <td className="px-3 py-1.5 text-slate-700">{String(r.payee ?? '')}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums font-medium">{fmtEur(Number(r.amount_eur ?? 0))}</td>
                          <td className="px-3 py-1.5 text-slate-500 max-w-xs truncate">{String(r.notes ?? '')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                </WithCopy>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function SpendingTrendsTab() {
  const { isDark } = useTheme()
  const [months, setMonths] = useState(12)
  const { data = [], isLoading } = useQuery({
    queryKey: ['spending-trends', months],
    queryFn: () => getSpendingTrends(months),
  })
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const rows = data as Row[]
  const allCats = [...new Set(rows.map(r => String(r.category)))]
  const catTotals: Record<string, number> = {}
  for (const r of rows) catTotals[String(r.category)] = (catTotals[String(r.category)] ?? 0) + Number(r.amount_eur ?? 0)
  const topCats = allCats.sort((a, b) => (catTotals[b] ?? 0) - (catTotals[a] ?? 0)).slice(0, 10)
  const dates = [...new Set(rows.map(r => String(r.month)))].sort()
  const colors = ['#3b82f6','#10b981','#f59e0b','#8b5cf6','#ef4444','#06b6d4','#f97316','#84cc16','#ec4899','#6366f1']
  const traces = topCats.map((cat, i) => {
    const lookup: Record<string, number> = {}
    for (const r of rows) if (String(r.category) === cat) lookup[String(r.month)] = Number(r.amount_eur ?? 0)
    return { x: dates, y: dates.map(d => lookup[d] ?? 0), name: cat, stackgroup: 'one', fillcolor: colors[i % colors.length], line: { color: colors[i % colors.length] } }
  })
  return (
    <div className="space-y-4">
      <div className="flex gap-2 items-center">
        <span className="text-sm text-slate-600">Months:</span>
        {[6, 12, 24].map(m => (
          <button key={m} onClick={() => setMonths(m)}
            className={`px-2.5 py-1 rounded text-xs font-medium ${months === m ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{m}</button>
        ))}
      </div>
      <Plot data={traces}
        layout={{ height: 380, margin: { t: 10, r: 10, b: 40, l: 70 }, yaxis: { tickformat: ',.0f', tickprefix: '€' }, legend: { orientation: 'h', y: -0.3 }, ...plotLayout(isDark), hovermode: 'x unified' }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
    </div>
  )
}

function SavingsRateTab() {
  const { isDark } = useTheme()
  const [months, setMonths] = useState(24)
  const { data = [], isLoading } = useQuery({
    queryKey: ['savings-rate-detail', months],
    queryFn: () => getSavingsRateDetail(months),
  })
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const d = data as Row[]
  return (
    <div className="space-y-4">
      <div className="flex gap-2 items-center">
        <span className="text-sm text-slate-600">Months:</span>
        {[12, 24, 36].map(m => (
          <button key={m} onClick={() => setMonths(m)}
            className={`px-2.5 py-1 rounded text-xs font-medium ${months === m ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{m}</button>
        ))}
      </div>
      <Plot
        data={[
          { x: d.map(r => String(r.month)), y: d.map(r => Number(r.income_eur)), name: 'Income', type: 'bar', marker: { color: '#10b981' } },
          { x: d.map(r => String(r.month)), y: d.map(r => Number(r.expenses_eur)), name: 'Expenses', type: 'bar', marker: { color: '#ef4444' } },
          { x: d.map(r => String(r.month)), y: d.map(r => Number(r.savings_rate_pct)), name: 'Savings Rate %', type: 'scatter', mode: 'lines+markers', yaxis: 'y2', line: { color: '#3b82f6', width: 2 }, marker: { size: 5 } },
        ]}
        layout={{ barmode: 'group', height: 380, margin: { t: 10, r: 60, b: 40, l: 70 }, yaxis: { tickformat: ',.0f', tickprefix: '€' }, yaxis2: { overlaying: 'y', side: 'right', ticksuffix: '%', showgrid: false }, legend: { orientation: 'h', y: -0.2 }, ...plotLayout(isDark), hovermode: 'x unified' }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
      <WithCopy>
      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10"><tr className="bg-slate-50">
            <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Month</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Income</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Expenses</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Savings</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Rate %</th>
          </tr></thead>
          <tbody>
            {d.map((r, i) => (
              <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-2 py-1.5">{String(r.month).slice(0, 7)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-green-700">{fmtEur(Number(r.income_eur))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-red-600">{fmtEur(Number(r.expenses_eur))}</td>
                <td className={`px-2 py-1.5 text-right tabular-nums font-medium ${Number(r.savings_eur) >= 0 ? 'text-blue-700' : 'text-orange-600'}`}>{fmtEur(Number(r.savings_eur))}</td>
                <td className={`px-2 py-1.5 text-right tabular-nums ${Number(r.savings_rate_pct) >= 0 ? 'text-blue-600' : 'text-orange-600'}`}>{Number(r.savings_rate_pct).toFixed(1)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </WithCopy>
    </div>
  )
}

function BudgetSection() {
  const [tab, setTab] = usePersist('budget_tab', 'Budget vs Actual')
  return (
    <div>
      <SubTabs tabs={['Budget vs Actual', 'Spending Trends', 'Savings Rate']} active={tab} onChange={setTab} />
      {tab === 'Budget vs Actual' && <BudgetReport />}
      {tab === 'Spending Trends' && <SpendingTrendsTab />}
      {tab === 'Savings Rate' && <SavingsRateTab />}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 8. INVESTMENT TAX
// ════════════════════════════════════════════════════════════════════════════
// "Export PDF (All Expanded)" force-expands every group's detail rows — but a
// security with a lot of small automatic transactions (e.g. a crypto position
// with 80+ tiny dividend-reinvestment buys, each worth cents) turns into a
// multi-page wall of noise, and since a group of that size can't fit in one
// print page anyway, forcing it to stay atomic (see .print-avoid-break in
// index.css) just pushes it onto a fresh page and leaves the previous one
// mostly blank. Past this many rows, print leaves the group collapsed —
// its summary row (with the real total) still prints, just not all of its
// individual transactions — with a note pointing back to the app for detail.
const PRINT_MAX_GROUP_ROWS = 20

function CgTable({ rows, method, forceExpandAll }: { rows: Row[]; method: string; forceExpandAll?: boolean }) {
  const exporting = useExporting()
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set())
  const costLabel = method === 'WAC' ? 'WAC Cost (€)' : method === 'FIFO' ? 'FIFO Cost (€)' : 'LIFO Cost (€)'

  // Group by security + account
  type Group = { key: string; secId: unknown; security: string; ticker: string; accountId: unknown; account: string; rows: Row[]; proceeds: number; cost: number; gl: number }
  const groups: Group[] = []
  const groupMap = new Map<string, Group>()
  for (const r of rows) {
    const key = `${r.securities_id}__${r.account}`
    if (!groupMap.has(key)) {
      const g: Group = { key, secId: r.securities_id, security: String(r.security), ticker: String(r.ticker ?? '—'), accountId: r.accounts_id, account: String(r.account), rows: [], proceeds: 0, cost: 0, gl: 0 }
      groupMap.set(key, g)
      groups.push(g)
    }
    const g = groupMap.get(key)!
    g.rows.push(r)
    g.proceeds += Number(r.proceeds_eur ?? 0)
    g.cost     += Number(r.cost_eur ?? 0)
    g.gl       += Number(r.gain_loss_eur ?? 0)
  }

  const toggle = (key: string) => setExpanded(prev => { const s = new Set(prev); if (s.has(key)) s.delete(key); else s.add(key); return s })

  return (
    <WithCopy scrollKey="capital-gains-table">
    <div className="overflow-x-auto overflow-y-auto max-h-[600px]">
      <table className="w-full text-xs">
        <thead className="sticky top-0 z-10"><tr className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
          <th className="px-2 py-1.5 text-left w-6"></th>
          <th className="px-2 py-1.5 text-left">Security</th>
          <th className="px-2 py-1.5 text-left">Account</th>
          <th className="px-2 py-1.5 text-right">Txns</th>
          <th className="px-2 py-1.5 text-right">Proceeds (€)</th>
          <th className="px-2 py-1.5 text-right">Cost Basis (€)</th>
          <th className="px-2 py-1.5 text-right">Gain / Loss (€)</th>
        </tr></thead>
        {groups.map(g => {
          const tooManyForPrint = forceExpandAll && !exporting && g.rows.length > PRINT_MAX_GROUP_ROWS
          const isOpen = exporting || (forceExpandAll && !tooManyForPrint) || expanded.has(g.key)
          return (
            // One <tbody> per group (summary row + its detail sub-table), rather
            // than one shared <tbody> for the whole table — gives print pagination
            // an atomic box to keep together (see .print-avoid-break in index.css),
            // instead of splitting mid-group and orphaning detail rows on the next
            // page with no security name/header for context.
            <tbody key={g.key} className="divide-y divide-slate-100 print-avoid-break">
              {/* Summary row */}
              <tr className="hover:bg-slate-50 cursor-pointer" onClick={() => toggle(g.key)}>
                <td className="px-2 py-1.5 text-slate-400">{isOpen ? '▾' : '▸'}</td>
                <td className="px-2 py-1.5 font-medium">
                  <SecLink id={g.secId}>{g.security}</SecLink>{g.ticker !== '—' && <span className="ml-1 text-slate-400 font-mono">{g.ticker}</span>}
                  {tooManyForPrint && <><br /><span className="mt-0.5 inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold normal-case bg-red-50 text-red-600">⚠ {g.rows.length} txns — too many to list; view in-app for detail</span></>}
                </td>
                <td className="px-2 py-1.5 text-slate-600"><AccountLink id={g.accountId as number} name={g.account} type="Brokerage" /></td>
                <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{g.rows.length}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(g.proceeds)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(g.cost)}</td>
                <td className={`px-2 py-1.5 text-right tabular-nums font-bold ${g.gl >= 0 ? 'text-green-700' : 'text-red-600'}`}>{g.gl >= 0 ? '+' : ''}{fmtEur(g.gl)}</td>
              </tr>
              {/* Detail rows */}
              {isOpen && (
                <tr>
                  <td colSpan={7} className="p-0">
                    <table className="w-full text-xs bg-slate-50 border-l-4 border-slate-200">
                      <thead><tr className="text-slate-400 uppercase tracking-wide">
                        <th className="px-3 py-1 text-left">Date</th>
                        <th className="px-3 py-1 text-right">Qty</th>
                        <th className="px-3 py-1 text-right">Sell Price</th>
                        <th className="px-3 py-1 text-right">{costLabel}</th>
                        <th className="px-3 py-1 text-right">Proceeds (€)</th>
                        <th className="px-3 py-1 text-right">Cost Basis (€)</th>
                        <th className="px-3 py-1 text-right">Gain / Loss (€)</th>
                        <th className="px-3 py-1 text-left">Holding</th>
                      </tr></thead>
                      <tbody className="divide-y divide-slate-100">
                        {g.rows.map((r, i) => {
                          const gl = Number(r.gain_loss_eur ?? 0)
                          return (
                            <tr key={i} className="hover:bg-slate-100">
                              <td className="px-3 py-1 text-slate-500">{fmtDateOrMonth(String(r.date ?? ''))}</td>
                              <td className="px-3 py-1 text-right tabular-nums">{fmtNum(Number(r.quantity), 4)}</td>
                              <td className="px-3 py-1 text-right tabular-nums">{fmtNum(Number(r.sell_price ?? 0), 4)}</td>
                              <td className="px-3 py-1 text-right tabular-nums">{fmtEur(Number(r.avg_cost ?? 0))}</td>
                              <td className="px-3 py-1 text-right tabular-nums">{fmtEur(Number(r.proceeds_eur ?? 0))}</td>
                              <td className="px-3 py-1 text-right tabular-nums">{fmtEur(Number(r.cost_eur ?? 0))}</td>
                              <td className={`px-3 py-1 text-right tabular-nums font-semibold ${gl >= 0 ? 'text-green-700' : 'text-red-600'}`}>{gl >= 0 ? '+' : ''}{fmtEur(gl)}</td>
                              <td className="px-3 py-1">
                                <span className={`px-1.5 py-0.5 rounded text-xs font-medium ${r.holding_type === 'Long-term' ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-700'}`}>
                                  {String(r.holding_type ?? '—')}
                                </span>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </tbody>
          )
        })}
      </table>
    </div>
    </WithCopy>
  )
}

function CapitalGainsReport({ year, method, setMethod, forceExpandAll = false, accountIds }: { year: number; method: 'WAC' | 'FIFO' | 'LIFO'; setMethod: (m: 'WAC' | 'FIFO' | 'LIFO') => void; forceExpandAll?: boolean; accountIds?: number[] }) {
  // HTML radio-button grouping is by `name` across the whole DOM, not scoped to
  // a component instance — since TaxPrintExport always mounts a second, hidden
  // copy of this component (sharing the same method/setMethod), a hardcoded
  // name here made the browser treat both copies' radios as one 6-way native
  // group. That left the native `checked` dot unreliable (clicking still
  // updated `method` — and so the numbers — via React state/onChange, but the
  // visual selection didn't reliably follow). useId keeps each mounted
  // instance's radio group independent.
  const radioGroupName = React.useId()
  const [showExempt, setShowExempt] = useState(false)
  const exemptOpen = forceExpandAll || showExempt
  const [highlighted, setHighlighted] = useState<string | null>(null)
  const scrollToSection = (id: string, expand?: () => void) => {
    expand?.()
    window.setTimeout(() => {
      const el = document.getElementById(id)
      if (!el) return
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setHighlighted(id)
      window.setTimeout(() => setHighlighted(h => h === id ? null : h), 1500)
    }, expand ? 50 : 0)
  }
  const { data = [], isLoading } = useQuery({ queryKey: ['capital-gains', year, method, accountIds ?? null], queryFn: () => getCapitalGains(year, method, accountIds) })
  // Cryptocurrency is on the Crypto tab (every wallet pooled, losses carried forward, rewards, E1) — not counted a second time here.
  const d = (data as Row[]).filter(r => String(r.tax_category) !== 'Crypto' && String(r.securities_type) !== 'Crypto')

  const sum = (rows: Row[]) => rows.reduce((s, r) => s + Number(r.gain_loss_eur ?? 0), 0)
  const fmt2 = (n: number) => `€ ${n >= 0 ? '+' : ''}${fmtNum(n, 2)}`

  const isExempt = (r: Row) => r.is_tax_exempt === true || r.is_tax_exempt === 'true' || r.is_tax_exempt === 1
  const isTaxable = (r: Row) => r.gains_taxable === true || r.gains_taxable === 'true'
  const isEffExempt = (r: Row) => isExempt(r) || (!isTaxable(r))

  const dExempt  = d.filter(r =>  isEffExempt(r))
  const dTaxable = d.filter(r => !isEffExempt(r))

  // Group taxable rows by tax_category for separate sections
  const taxableCategories = useMemo(() => {
    const map = new Map<string, { rows: Row[]; rate: number | null; taxCode: string | null }>()
    for (const r of dTaxable) {
      const cat = String(r.tax_category ?? 'Other')
      if (!map.has(cat)) map.set(cat, { rows: [], rate: r.gains_rate != null ? Number(r.gains_rate) : null, taxCode: r.gains_tax_code ? String(r.gains_tax_code) : null })
      map.get(cat)!.rows.push(r)
    }
    return [...map.entries()].sort((a, b) => Math.abs(sum(b[1].rows)) - Math.abs(sum(a[1].rows)))
  }, [dTaxable])

  // Tax estimate on gross gains only — losses are informational, not deducted
  const totalTaxEst = taxableCategories.reduce((s, [, { rows, rate }]) => {
    const grossGains = rows.filter(r => Number(r.gain_loss_eur ?? 0) > 0).reduce((a, r) => a + Number(r.gain_loss_eur ?? 0), 0)
    return s + (rate != null ? grossGains * (rate / 100) : 0)
  }, 0)

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="space-y-6">
      <p className="text-xs text-slate-500">
        Realized gains/losses for the selected tax year. Tax treatment is driven by each position's{' '}
        <strong>effective tax category</strong> (instrument-type override → security tax category → Tax Rules settings).
        Exempt categories (e.g. Local Listed, UCITS) are shown separately. All amounts in EUR.
      </p>
      <Notice level="info" className="max-w-4xl">
        <b>Cryptocurrency is on the Crypto tab</b>, not here — all your wallets pooled, losses carried forward, rewards and the Form E1 figures.
      </Notice>

      {/* Controls */}
      <div className="flex flex-wrap items-end gap-4">
        <div>
          <label className="text-xs text-slate-500 block mb-1">Cost Basis Method</label>
          <div className="flex gap-3 items-center h-9">
            {([['WAC', 'WAC (Weighted Avg)'], ['FIFO', 'FIFO (First-In First-Out)'], ['LIFO', 'LIFO (Last-In First-Out)']] as const).map(([m, label]) => (
              <label key={m} className="flex items-center gap-1.5 text-sm cursor-pointer">
                <input type="radio" name={radioGroupName} value={m} checked={method === m} onChange={() => setMethod(m)} className="accent-blue-600" />
                {label}
              </label>
            ))}
          </div>
        </div>
      </div>

      {d.length === 0 ? (
        <p className="text-sm text-slate-500 py-4">No sell transactions found for {year}. Try a different year.</p>
      ) : (
        <>
          {/* Exempt banner */}
          {dExempt.length > 0 && (
            <div className="bg-green-50 border border-green-200 rounded-lg px-4 py-3 text-green-700 text-sm font-medium">
              <strong>{dExempt.length} tax-exempt sale(s) excluded</strong>{' '}
              ({fmt2(sum(dExempt))} net G/L) — categories with Gains Taxable = No. Shown separately below.
            </div>
          )}

          {/* Headline summary */}
          {(() => {
            const grossTaxableGains = dTaxable.filter(r => Number(r.gain_loss_eur ?? 0) > 0).reduce((s, r) => s + Number(r.gain_loss_eur ?? 0), 0)
            const grossTaxableLosses = dTaxable.filter(r => Number(r.gain_loss_eur ?? 0) < 0).reduce((s, r) => s + Number(r.gain_loss_eur ?? 0), 0)
            return (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <button type="button" disabled={dExempt.length === 0}
                  onClick={() => scrollToSection('cg-exempt', () => setShowExempt(true))}
                  className="bg-slate-50 rounded-lg px-4 py-3 text-left hover:bg-slate-100 disabled:hover:bg-slate-50 disabled:cursor-default transition-colors">
                  <div className="text-xs text-slate-500 mb-1">Exempt Net G/L</div>
                  <div className={`text-xl font-bold tabular-nums ${sum(dExempt) >= 0 ? 'text-green-700' : 'text-red-600'}`}>{fmt2(sum(dExempt))}</div>
                  <div className="text-xs text-slate-400 mt-0.5">0% tax</div>
                </button>
                <button type="button" disabled={taxableCategories.length === 0}
                  onClick={() => scrollToSection('cg-taxable')}
                  className="bg-slate-50 rounded-lg px-4 py-3 text-left hover:bg-slate-100 disabled:hover:bg-slate-50 disabled:cursor-default transition-colors">
                  <div className="text-xs text-slate-500 mb-1">Taxable Gross Gains</div>
                  <div className="text-xl font-bold tabular-nums text-green-700">{fmt2(grossTaxableGains)}</div>
                  <div className="text-xs text-slate-400 mt-0.5">across all taxable categories</div>
                </button>
                <button type="button" disabled={taxableCategories.length === 0}
                  onClick={() => scrollToSection('cg-taxable')}
                  className="bg-slate-50 rounded-lg px-4 py-3 text-left hover:bg-slate-100 disabled:hover:bg-slate-50 disabled:cursor-default transition-colors">
                  <div className="text-xs text-slate-500 mb-1">Capital Losses (info)</div>
                  <div className="text-xl font-bold tabular-nums text-red-600">{fmt2(grossTaxableLosses)}</div>
                  <div className="text-xs text-slate-400 mt-0.5">not deducted from tax estimate</div>
                </button>
                <button type="button" disabled={taxableCategories.length === 0}
                  onClick={() => scrollToSection('cg-taxable')}
                  className="bg-amber-50 rounded-lg px-4 py-3 text-left hover:bg-amber-100 disabled:hover:bg-amber-50 disabled:cursor-default transition-colors">
                  <div className="text-xs text-amber-600 mb-1">Est. Capital Gains Tax</div>
                  <div className="text-xl font-bold tabular-nums text-amber-700">{fmt2(totalTaxEst)}</div>
                  <div className="text-xs text-slate-400 mt-0.5">on gross gains, per category rates</div>
                </button>
              </div>
            )
          })()}

          <hr className="border-slate-200" />

          {/* Taxable sections — one per tax category */}
          <div id="cg-taxable" className={highlighted === 'cg-taxable' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 space-y-6 transition-shadow' : 'space-y-6 p-2 -m-2 transition-shadow'}>
          {taxableCategories.length === 0 ? (
            <p className="text-sm text-slate-400">No taxable sell transactions found for {year}.</p>
          ) : taxableCategories.map(([cat, { rows: catRows, rate, taxCode }]) => {
            const grossG = catRows.filter(r => Number(r.gain_loss_eur ?? 0) > 0).reduce((s, r) => s + Number(r.gain_loss_eur ?? 0), 0)
            const grossL = catRows.filter(r => Number(r.gain_loss_eur ?? 0) < 0).reduce((s, r) => s + Number(r.gain_loss_eur ?? 0), 0)
            const net    = sum(catRows)
            const taxEst = rate != null ? grossG * (rate / 100) : null
            return (
              <div key={cat} className="space-y-3">
                <h3 className="text-base font-semibold text-red-600">
                  {cat}
                  {rate != null ? ` — ${rate}% CGT` : ' — taxable'}
                  {taxCode && <span className="ml-2 text-xs font-normal text-slate-500">(E1: {taxCode})</span>}
                </h3>
                <div className="flex flex-wrap gap-2">
                  {[
                    { label: 'Gross Gains',       val: grossG,  color: 'text-green-700' },
                    { label: 'Losses (info only)', val: grossL,  color: 'text-red-600' },
                    { label: 'Net G/L',            val: net,     color: net >= 0 ? 'text-green-700' : 'text-red-600' },
                    ...(taxEst != null ? [{ label: `Est. Tax on Gains @ ${rate}%`, val: taxEst, color: 'text-amber-700' }] : []),
                  ].map(({ label, val, color }) => (
                    <div key={label} className="bg-slate-50 rounded px-3 py-2 min-w-[130px]">
                      <div className="text-xs text-slate-500">{label}</div>
                      <div className={`font-semibold tabular-nums text-sm ${color}`}>{fmt2(val)}</div>
                    </div>
                  ))}
                </div>
                <div data-sheet={`Gains – ${cat}`}><CgTable rows={catRows} method={method} forceExpandAll={forceExpandAll} /></div>
                <hr className="border-slate-200" />
              </div>
            )
          })}
          </div>

          {/* Exempt section expander */}
          {dExempt.length > 0 && (() => {
            const exemptGrossG = dExempt.filter(r => Number(r.gain_loss_eur ?? 0) > 0).reduce((s, r) => s + Number(r.gain_loss_eur ?? 0), 0)
            const exemptGrossL = dExempt.filter(r => Number(r.gain_loss_eur ?? 0) < 0).reduce((s, r) => s + Number(r.gain_loss_eur ?? 0), 0)
            const exemptNet    = sum(dExempt)
            return (
              <div id="cg-exempt" className={highlighted === 'cg-exempt' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 space-y-3 transition-shadow' : 'space-y-3 p-2 -m-2 transition-shadow'}>
                <button
                  className="flex items-center gap-2 text-sm font-semibold text-green-700 hover:text-green-800"
                  onClick={() => setShowExempt(v => !v)}
                >
                  <span>{exemptOpen ? '▾' : '▸'}</span>
                  Tax-Exempt Sales — {dExempt.length} transaction(s) (excluded from all totals)
                </button>
                <div className="flex flex-wrap gap-2">
                  {[
                    { label: 'Gross Gains',        val: exemptGrossG, color: 'text-green-700' },
                    { label: 'Losses (info only)',  val: exemptGrossL, color: 'text-red-600' },
                    { label: 'Net G/L',             val: exemptNet,    color: exemptNet >= 0 ? 'text-green-700' : 'text-red-600' },
                  ].map(({ label, val, color }) => (
                    <div key={label} className="bg-slate-50 rounded px-3 py-2 min-w-[130px]">
                      <div className="text-xs text-slate-500">{label}</div>
                      <div className={`font-semibold tabular-nums text-sm ${color}`}>{fmt2(val)}</div>
                    </div>
                  ))}
                </div>
                {exemptOpen && (
                  <div className="space-y-2">
                    <p className="text-xs text-slate-500">
                      Categories with <strong>Gains Taxable = No</strong> (e.g. Local Listed, Foreign Listed, UCITS) or securities marked Tax Exempt. Not included in any taxable total above.
                    </p>
                    <div data-sheet="Gains – tax-exempt"><CgTable rows={dExempt} method={method} forceExpandAll={forceExpandAll} /></div>
                  </div>
                )}
              </div>
            )
          })()}

          {/* Reference note */}
          <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800 space-y-1">
            <div><strong>Greek CGT Quick Reference — all figures are indicative, consult a certified Greek tax advisor.</strong></div>
            <div>
              <strong>Exempt (0% CGT):</strong> Local Listed, Foreign Listed, UCITS — direct holdings only (Art. 42, L.4172/2013).
              Gains must still be declared in <strong>E1 Table 4E, Codes 659–660</strong> to clear living-standard presumptions (<em>τεκμήρια</em>).
            </div>
            <div>
              <strong>Taxable (15% CGT):</strong> Non-UCITS funds/ETFs, CFDs, FX Spot — gains → <strong>E1 Codes 865–866</strong>.
              Losses within the same category → <strong>E1 Codes 869–870</strong> (carry-forward within same category, ≤ 5 years). Tax is computed on <em>gross gains</em>; losses do not offset gains in this report.
            </div>
            <div>
              <strong>Crypto (15% CGT):</strong> Digital assets taxed under Art. 42A, L.4172/2013. Same 15% rate; separate E1 declaration.
            </div>
            <div>
              <strong>Bonds / CDs:</strong> Excluded from Capital Gains — coupon and maturity interest reported under Interest &amp; Dividend Income.
              Tax rates and categories are configurable in <strong>Static Data → Tax Rules</strong>.
            </div>
          </div>

        </>
      )}
    </div>
  )
}

// Tax-loss harvesting: a loss only helps if it can be set against a gain, and only against gains of its own taxable category — so the candidates are grouped
// by tax category, the categories whose gains are exempt (a loss there offsets nothing) are set apart, and each taxable category shows the gains it could be
// set against in the tax year. Server side: /reports/tax-loss-harvesting and /summary.
function TaxLossHarvestingTab({ year, method, forceExpandAll = false, accountIds }: { year: number; method: 'WAC' | 'FIFO' | 'LIFO'; forceExpandAll?: boolean; accountIds?: number[] }) {
  const { data = [], isLoading } = useQuery({ queryKey: ['tax-loss-harvesting', accountIds ?? null], queryFn: () => getTaxLossHarvesting(accountIds) })
  // The crypto figures use the Crypto tab's own settings (same remembered values), so the two tabs always agree.
  const [rewardsIncome] = usePersist<boolean | null>('crypto_tax_rewards_income', null)
  const [cryptoExemption] = usePersist('crypto_tax_exemption', 0)
  const [cryptoRate] = usePersist<number | null>('crypto_tax_rate', null)
  const [cryptoLossesFrom] = usePersist('crypto_tax_losses_from', 0)
  const [cryptoExcluded] = usePersist<number[]>('crypto_tax_excluded_accounts', [])
  const { data: sum } = useQuery({
    queryKey: ['tax-loss-harvesting-summary', year, method, rewardsIncome, cryptoExemption, cryptoRate, cryptoLossesFrom, cryptoExcluded, accountIds ?? null],
    queryFn: () => getTaxLossHarvestingSummary(year, method, { rewardsIncome, exemption: cryptoExemption, rate: cryptoRate, lossesFrom: cryptoLossesFrom, excluded: cryptoExcluded }, accountIds),
  })
  const [showExempt, setShowExempt] = useState(false)
  const [catFilter, setCatFilter] = useState<string | null>(null)
  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const rows = data as Row[]
  const taxableRows = rows.filter(r => r.tax_value === 'taxable')
  const exemptRows = rows.filter(r => r.tax_value !== 'taxable')
  const shown = catFilter ? taxableRows.filter(r => r.tax_category === catFilter) : taxableRows
  const totalTaxable = taxableRows.reduce((s, r) => s + Number(r.unrealized_loss_eur ?? 0), 0)
  const totalExempt = exemptRows.reduce((s, r) => s + Number(r.unrealized_loss_eur ?? 0), 0)
  const th = 'text-right px-2 py-1.5 border-b border-slate-200 font-semibold'

  const positions = (rs: Row[]) => (
    <WithCopy>
      <div data-sheet={rs === exemptRows ? 'Harvesting – no tax value' : 'Harvesting – positions'} className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-420px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10"><tr className="bg-slate-50">
            <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Security</th>
            <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Category</th>
            <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Ticker</th>
            <th className={th}>Qty</th><th className={th}>Cur. Price</th><th className={th}>Cost Basis</th><th className={th}>Cur. Value</th><th className={th}>Cost Total</th><th className={th}>Loss (€)</th><th className={th}>Loss %</th>
          </tr></thead>
          <tbody>
            {rs.map((r, i) => (
              <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-2 py-1.5 font-medium"><SecLink id={r.securities_id}>{String(r.securities_name)}</SecLink></td>
                <td className="px-2 py-1.5 text-slate-500 whitespace-nowrap">{String(r.tax_category)}</td>
                <td className="px-2 py-1.5 font-mono text-slate-500"><SecLink id={r.securities_id}>{String(r.ticker ?? '—')}</SecLink></td>
                <td className="px-2 py-1.5 text-right tabular-nums">{Number(r.quantity).toFixed(4)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.current_price ?? 0))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.cost_basis ?? 0))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.current_value_eur ?? 0))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(Number(r.cost_basis_eur ?? 0))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-red-600 font-medium">{fmtEur(Number(r.unrealized_loss_eur ?? 0))}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-red-600">{Number(r.loss_pct ?? 0).toFixed(2)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </WithCopy>
  )

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 max-w-4xl">
        A loss helps only if it can be set against a gain, and only against gains of its <b>own taxable category</b> (crypto against crypto, FX Spot against FX Spot…). So the positions below are grouped by tax category; categories whose gains are exempt
        are set apart, because selling them at a loss offsets nothing. The gains are those realised in {year} ({method}).
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <KpiCard label="Loss with tax value" value={fmtEur(totalTaxable)} color="text-red-600" tooltip="Unrealized losses in categories whose gains are taxed — the only ones that could offset anything." />
        <KpiCard label={`Tax it could save in ${year}`} value={fmtEur(sum?.totals.saving_eur ?? 0)} color="text-green-700" tooltip="For each taxable category: the loss, up to the gains of that category realised this year (Crypto: the gain left after the losses already carried forward), times the rate." />
        <KpiCard label="No tax value (exempt)" value={fmtEur(totalExempt)} color="text-slate-500" tooltip="Unrealized losses in categories whose gains are exempt (Local Listed, UCITS, foreign listed shares…): selling them offsets nothing." />
      </div>

      {sum && sum.categories.length > 0 && (
        <div>
          <p className="text-sm font-semibold text-slate-700 mb-2">By taxable category <span className="font-normal text-xs text-slate-400">— click one to list its positions</span></p>
          <WithCopy>
            <div className="overflow-x-auto text-xs">
              <table data-sheet="Harvesting – by category" className="w-full border-collapse">
                <thead><tr className="bg-slate-50">
                  <th className="text-left px-2 py-1.5 border-b border-slate-200 font-semibold">Category</th><th className={th}>Positions</th><th className={th}>Loss on offer</th><th className={th}>Gains realised {year}</th>
                  <th className={th}><Tooltip text="What the loss could be set against: this year's realised gains of the category (Crypto: what is still taxable after the losses already carried forward).">Left to offset</Tooltip></th><th className={th}>Could save</th>
                </tr></thead>
                <tbody>
                  {sum.categories.map(c => (
                    <React.Fragment key={c.category}>
                      <tr className={`border-b border-slate-100 cursor-pointer hover:bg-slate-50 ${catFilter === c.category ? 'bg-blue-50' : ''}`} onClick={() => setCatFilter(f => f === c.category ? null : c.category)}>
                        <td className="px-2 py-1.5 font-medium">{c.display_name} <span className="text-slate-400 font-normal">· {c.rate}%</span></td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{c.positions}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-red-600">{fmtEur(c.loss_eur)}</td>
                        <td className={`px-2 py-1.5 text-right tabular-nums ${c.gains_eur >= 0 ? 'text-green-700' : 'text-red-600'}`}>{c.gains_eur >= 0 ? '+' : '−'}{fmtEur(Math.abs(c.gains_eur))}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(c.capacity_eur)}</td>
                        <td className={`px-2 py-1.5 text-right tabular-nums font-semibold ${c.saving_eur > 0 ? 'text-green-700' : 'text-slate-400'}`}>{fmtEur(c.saving_eur)}</td>
                      </tr>
                      <tr className="border-b border-slate-100"><td colSpan={6} className="px-2 pb-1.5 text-slate-400">
                        {c.note}{c.carry_forward_eur != null && c.carry_forward_eur > 0 && <> <b className="text-slate-500">{fmtEur(c.carry_forward_eur)}</b> of crypto losses are already carried forward (Crypto tab), so more crypto losses would only add to that.</>}
                      </td></tr>
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </WithCopy>
        </div>
      )}

      <div>
        <p className="text-sm font-semibold text-slate-700 mb-2">Positions with a loss that has tax value{catFilter ? ` — ${catFilter}` : ''}
          {catFilter && <button className="ml-2 text-xs font-normal text-blue-600 hover:underline" onClick={() => setCatFilter(null)}>show all</button>}</p>
        {shown.length === 0 ? <p className="text-slate-500 text-sm py-2">No positions with unrealized losses in a taxable category.</p> : positions(shown)}
      </div>

      {exemptRows.length > 0 && (
        <div className="border border-slate-200 rounded-lg overflow-hidden">
          <button onClick={() => setShowExempt(o => !o)} className="w-full flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-600 bg-slate-50 hover:bg-slate-100 text-left">
            <span className="text-xs">{showExempt || forceExpandAll ? '▼' : '▶'}</span>
            <span>No tax value — {exemptRows.length} position{exemptRows.length === 1 ? '' : 's'}, {fmtEur(totalExempt)}</span>
            <span className="text-xs font-normal text-slate-400">gains in these categories are exempt, so a loss offsets nothing</span>
          </button>
          {(showExempt || forceExpandAll) && (
            <div className="p-3 space-y-2">
              {sum && <p className="text-xs text-slate-500">{sum.exempt.categories.map(c => `${c.category}: ${fmtEur(c.loss_eur)} (${c.positions})`).join(' · ')}</p>}
              {positions(exemptRows)}
            </div>
          )}
        </div>
      )}

      {/* Reference note */}
      <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800 space-y-1">
        <div><strong>Tax-Loss Harvesting Quick Reference — all figures are indicative, consult a certified Greek tax advisor.</strong></div>
        <div>
          <strong>What is it?</strong> Selling a position at a loss before year-end to realise a taxable loss.
          Under Greek law, losses within a taxable category (e.g. Non-UCITS, CFD, FX Spot, Crypto) can be carried forward for up to <strong>5 years</strong> and offset future gains in the <em>same category</em> (Art. 42, L.4172/2013).
        </div>
        <div>
          <strong>Exempt categories (Local Listed, Foreign Listed, UCITS):</strong> No CGT applies, so realising losses in these categories has no tax benefit. Losses cannot offset gains in taxable categories.
        </div>
        <div>
          <strong>Wash-sale rule:</strong> Greece does not have an explicit wash-sale rule equivalent to the US 30-day rule, but repurchasing the same security immediately may be challenged by AADE on substance grounds. Consult your advisor before re-entering a harvested position.
        </div>
        <div>
          <strong>Timing:</strong> The sale must settle before 31 December to count for the current tax year. Losses are declared in <strong>E1 Codes 869–870</strong> for derivatives / CFDs / FX Spot / Crypto.
        </div>
      </div>
    </div>
  )
}

function IncomeDetailRows({ rows, showSecLink, showIncomeTax = false }: { rows: Row[]; showSecLink: boolean; showIncomeTax?: boolean }) {
  const hasTax = rows.some(r => r.tax_amount_eur != null)
  const hasLib = rows.some(r => r.local_tax_liability != null && Number(r.local_tax_liability) > 0)
  const hasIntTax = showIncomeTax && rows.some(r => r.income_tax_liability != null && Number(r.income_tax_liability) > 0)
  return (
    <div className="overflow-x-auto text-xs ml-4 mt-1 mb-2">
      <table className="w-full border-collapse">
        <thead><tr className="bg-slate-100 text-slate-500 uppercase tracking-wide">
          <th className="text-left px-2 py-1 border-b border-slate-200">Date</th>
          {showSecLink && <th className="text-left px-2 py-1 border-b border-slate-200">Security</th>}
          {!showSecLink && <th className="text-left px-2 py-1 border-b border-slate-200">Bank / Payee</th>}
          {!showSecLink && <th className="text-left px-2 py-1 border-b border-slate-200">Category</th>}
          <th className="text-left px-2 py-1 border-b border-slate-200">Account</th>
          <th className="text-left px-2 py-1 border-b border-slate-200">Type</th>
          {showSecLink && <th className="text-left px-2 py-1 border-b border-slate-200">Tax Cat.</th>}
          <th className="text-right px-2 py-1 border-b border-slate-200">Gross (€)</th>
          {hasTax && <th className="text-right px-2 py-1 border-b border-slate-200">WHT (€)</th>}
          {hasTax && <th className="text-right px-2 py-1 border-b border-slate-200">Net (€)</th>}
          {hasLib && <th className="text-right px-2 py-1 border-b border-slate-200 text-amber-600">Div Local Tax (€)</th>}
          {hasIntTax && <th className="text-right px-2 py-1 border-b border-slate-200 text-amber-600">Int. Tax (€)</th>}
        </tr></thead>
        <tbody>
          {rows.map((r, i) => {
            const gross = Number(r.amount_eur ?? 0)
            const tax = r.tax_amount_eur != null ? Number(r.tax_amount_eur) : null
            const net = tax != null ? gross + tax : null
            const lib = r.local_tax_liability != null ? Number(r.local_tax_liability) : null
            const itax = r.income_tax_liability != null ? Number(r.income_tax_liability) : null
            return (
              <tr key={i} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-2 py-1 text-slate-500">{fmtDateOrMonth(String(r.date ?? ''))}</td>
                {showSecLink && <td className="px-2 py-1 font-medium"><SecLink id={r.securities_id}>{String(r.securities_name ?? r.security ?? '')}</SecLink></td>}
                {!showSecLink && <td className="px-2 py-1 text-slate-500">{String(r.payee ?? '—')}</td>}
                {!showSecLink && <td className="px-2 py-1 text-slate-500">{String(r.category ?? '')}</td>}
                <td className="px-2 py-1 text-slate-500"><AccountLink id={r.accounts_id as number} name={String(r.account_name ?? '')} type={showSecLink ? 'Brokerage' : String(r.account_type ?? '')} /></td>
                <td className="px-2 py-1 text-slate-500">{String(r.action ?? r.currency ?? '')}</td>
                {showSecLink && <td className="px-2 py-1 text-slate-400 text-xs">{String(r.tax_category ?? '—')}</td>}
                <td className={`px-2 py-1 text-right tabular-nums font-medium ${gross < 0 ? 'text-red-600' : 'text-green-700'}`}>{fmtEur(gross)}</td>
                {hasTax && <td className="px-2 py-1 text-right tabular-nums text-red-600">{tax != null ? fmtEur(tax) : '—'}</td>}
                {hasTax && <td className={`px-2 py-1 text-right tabular-nums font-semibold ${(net ?? gross) < 0 ? 'text-red-600' : 'text-green-700'}`}>{net != null ? fmtEur(net) : fmtEur(gross)}</td>}
                {hasLib && <td className={`px-2 py-1 text-right tabular-nums ${lib != null && lib > 0 ? 'text-amber-700 font-semibold' : 'text-slate-300'}`}>{lib != null && lib > 0 ? fmtEur(lib) : '—'}</td>}
                {hasIntTax && <td className={`px-2 py-1 text-right tabular-nums ${itax != null && itax > 0 ? 'text-amber-700 font-semibold' : 'text-slate-300'}`}>{itax != null && itax > 0 ? fmtEur(itax) : '—'}</td>}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function IncomeTable({ rows, showSecLink = true, showIncomeTax = false, forceExpandAll = false }: { rows: Row[]; showSecLink?: boolean; showIncomeTax?: boolean; forceExpandAll?: boolean }) {
  const exporting = useExporting()
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const toggle = (key: string) => setExpanded(prev => { const s = new Set(prev); if (s.has(key)) s.delete(key); else s.add(key); return s })

  type Group = { key: string; label: string; account: string; total: number; taxTotal: number | null; libTotal: number | null; intTaxTotal: number | null; rows: Row[] }
  const groups = useMemo<Group[]>(() => {
    const map = new Map<string, Group>()
    for (const r of rows) {
      const label = showSecLink
        ? String(r.securities_name ?? r.security ?? '—')
        : String(r.payee ?? r.category ?? '—')
      const account = String(r.account_name ?? '')
      const key = `${label}||${account}`
      if (!map.has(key)) map.set(key, { key, label, account, total: 0, taxTotal: null, libTotal: null, intTaxTotal: null, rows: [] })
      const g = map.get(key)!
      g.total += Number(r.amount_eur ?? 0)
      if (r.tax_amount_eur != null) g.taxTotal = (g.taxTotal ?? 0) + Number(r.tax_amount_eur)
      if (r.local_tax_liability != null) g.libTotal = (g.libTotal ?? 0) + Number(r.local_tax_liability)
      if (r.income_tax_liability != null) g.intTaxTotal = (g.intTaxTotal ?? 0) + Number(r.income_tax_liability)
      g.rows.push(r)
    }
    return [...map.values()].sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
  }, [rows, showSecLink])

  const grandTotal = groups.reduce((s, g) => s + g.total, 0)
  const grandTax = groups.some(g => g.taxTotal != null) ? groups.reduce((s, g) => s + (g.taxTotal ?? 0), 0) : null
  const grandLib = groups.some(g => g.libTotal != null && g.libTotal > 0) ? groups.reduce((s, g) => s + (g.libTotal ?? 0), 0) : null
  const grandIntTax = showIncomeTax && groups.some(g => g.intTaxTotal != null && g.intTaxTotal > 0) ? groups.reduce((s, g) => s + (g.intTaxTotal ?? 0), 0) : null
  const hasTax = grandTax != null
  const hasLib = grandLib != null && grandLib > 0
  const hasIntTax = grandIntTax != null && grandIntTax > 0
  const colSpanTotal = 4 + (hasTax ? 2 : 0) + (hasLib ? 1 : 0) + (hasIntTax ? 1 : 0)

  return (
    <div className="text-xs border border-slate-200 rounded-lg overflow-hidden">
      <table className="w-full border-collapse">
        <thead><tr className="bg-slate-50 text-slate-500 uppercase tracking-wide text-xs">
          <th className="text-left px-3 py-2 border-b border-slate-200 w-6"></th>
          <th className="text-left px-3 py-2 border-b border-slate-200">{showSecLink ? 'Security' : 'Payee / Source'}</th>
          <th className="text-left px-3 py-2 border-b border-slate-200">Account</th>
          <th className="text-right px-3 py-2 border-b border-slate-200">Txns</th>
          <th className="text-right px-3 py-2 border-b border-slate-200">Gross (€)</th>
          {hasTax && <th className="text-right px-3 py-2 border-b border-slate-200">WHT (€)</th>}
          {hasTax && <th className="text-right px-3 py-2 border-b border-slate-200">Net (€)</th>}
          {hasLib && <th className="text-right px-3 py-2 border-b border-slate-200 text-amber-600">Div Local Tax (€)</th>}
          {hasIntTax && <th className="text-right px-3 py-2 border-b border-slate-200 text-amber-600">Int. Tax (€)</th>}
        </tr></thead>
        {groups.map(g => {
          const net = g.taxTotal != null ? g.total + g.taxTotal : null
          const tooManyForPrint = forceExpandAll && !exporting && g.rows.length > PRINT_MAX_GROUP_ROWS
          const isOpen = exporting || (forceExpandAll && !tooManyForPrint) || expanded.has(g.key)
          return (
            // One <tbody> per group — see the matching comment in CgTable for why
            // (keeps a group's summary + detail rows atomic across a print page
            // break instead of orphaning detail rows with no header/context).
            <tbody key={g.key} className="print-avoid-break">
              <tr className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer" onClick={() => toggle(g.key)}>
                <td className="px-3 py-2 text-slate-400">{isOpen ? '▾' : '▸'}</td>
                <td className="px-3 py-2 font-medium">
                  {showSecLink ? <SecLink id={g.rows[0].securities_id}>{g.label}</SecLink> : g.label}
                  {tooManyForPrint && <><br /><span className="mt-0.5 inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-50 text-red-600">⚠ {g.rows.length} txns — too many to list; view in-app for detail</span></>}
                </td>
                <td className="px-3 py-2 text-slate-500"><AccountLink id={g.rows[0]?.accounts_id as number} name={g.account} type={showSecLink ? 'Brokerage' : String(g.rows[0]?.account_type ?? '')} /></td>
                <td className="px-3 py-2 text-right text-slate-500">{g.rows.length}</td>
                <td className={`px-3 py-2 text-right tabular-nums font-semibold ${g.total < 0 ? 'text-red-600' : 'text-green-700'}`}>{fmtEur(g.total)}</td>
                {hasTax && <td className="px-3 py-2 text-right tabular-nums text-red-600">{g.taxTotal != null ? fmtEur(g.taxTotal) : '—'}</td>}
                {hasTax && <td className={`px-3 py-2 text-right tabular-nums font-semibold ${(net ?? g.total) < 0 ? 'text-red-600' : 'text-green-700'}`}>{net != null ? fmtEur(net) : fmtEur(g.total)}</td>}
                {hasLib && <td className={`px-3 py-2 text-right tabular-nums ${(g.libTotal ?? 0) > 0 ? 'text-amber-700 font-semibold' : 'text-slate-300'}`}>{(g.libTotal ?? 0) > 0 ? fmtEur(g.libTotal!) : '—'}</td>}
                {hasIntTax && <td className={`px-3 py-2 text-right tabular-nums ${(g.intTaxTotal ?? 0) > 0 ? 'text-amber-700 font-semibold' : 'text-slate-300'}`}>{(g.intTaxTotal ?? 0) > 0 ? fmtEur(g.intTaxTotal!) : '—'}</td>}
              </tr>
              {isOpen && (
                <tr>
                  <td colSpan={colSpanTotal + 1} className="bg-slate-50 border-b border-slate-200 p-0">
                    <IncomeDetailRows rows={g.rows} showSecLink={showSecLink} showIncomeTax={showIncomeTax} />
                  </td>
                </tr>
              )}
            </tbody>
          )
        })}
        <tbody>
          <tr className="bg-slate-50 font-semibold border-t-2 border-slate-300">
            <td className="px-3 py-2" colSpan={4}>Total</td>
            <td className={`px-3 py-2 text-right tabular-nums ${grandTotal < 0 ? 'text-red-600' : 'text-green-700'}`}>{fmtEur(grandTotal)}</td>
            {hasTax && <td className="px-3 py-2 text-right tabular-nums text-red-600">{fmtEur(grandTax!)}</td>}
            {hasTax && <td className={`px-3 py-2 text-right tabular-nums ${(grandTotal + grandTax!) < 0 ? 'text-red-600' : 'text-green-700'}`}>{fmtEur(grandTotal + grandTax!)}</td>}
            {hasLib && <td className="px-3 py-2 text-right tabular-nums text-amber-700">{fmtEur(grandLib!)}</td>}
            {hasIntTax && <td className="px-3 py-2 text-right tabular-nums text-amber-700">{fmtEur(grandIntTax!)}</td>}
          </tr>
        </tbody>
      </table>
    </div>
  )
}

function DividendIncomeTaxTab({ year, forceExpandAll = false, accountIds }: { year: number; forceExpandAll?: boolean; accountIds?: number[] }) {
  const [showRoc, setShowRoc] = useState(true)
  const rocOpen = forceExpandAll || showRoc
  const [highlighted, setHighlighted] = useState<string | null>(null)
  const scrollToSection = (id: string, expand?: () => void) => {
    expand?.()
    window.setTimeout(() => {
      const el = document.getElementById(id)
      if (!el) return
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setHighlighted(id)
      window.setTimeout(() => setHighlighted(h => h === id ? null : h), 1500)
    }, expand ? 50 : 0)
  }
  const qc = useQueryClient()
  useEffect(() => { qc.removeQueries({ queryKey: ['bank-interest-tax'] }) }, [])
  const invQ = useQuery({ queryKey: ['dividend-income-tax', year, accountIds ?? null], queryFn: () => getDividendIncomeTax(year, accountIds) })
  const bankQ = useQuery({ queryKey: ['bank-interest-tax', year, accountIds ?? null], queryFn: () => getBankInterestTax(year, accountIds), staleTime: 0, gcTime: 0 })
  if (invQ.isLoading || bankQ.isLoading) return <div className="flex justify-center py-12"><Spinner /></div>
  const invRows  = Array.isArray(invQ.data)  ? invQ.data  as Row[] : []
  const bankRows = Array.isArray(bankQ.data) ? bankQ.data as Row[] : []

  const isExempt = (r: Row) => r.is_tax_exempt === true || r.is_tax_exempt === 'true' || r.is_tax_exempt === 1

  // Backend already filtered out non-taxable Reinvest; split by section + exempt flag
  const divRows      = invRows.filter(r => r.section === 'dividend' && !isExempt(r) && r.action !== 'RtrnCap')
  const divExempt    = invRows.filter(r => r.section === 'dividend' &&  isExempt(r) && r.action !== 'RtrnCap')
  const intInvRows   = invRows.filter(r => r.section === 'interest'  && !isExempt(r))
  const intExempt    = invRows.filter(r => r.section === 'interest'  &&  isExempt(r))  // T-bills & exempt bonds
  const invRoc       = invRows.filter(r => r.action  === 'RtrnCap')

  const sum       = (rows: Row[]) => rows.reduce((s, r) => s + Number(r.amount_eur ?? 0), 0)
  const sumTax    = (rows: Row[]) => rows.reduce((s, r) => s + Number(r.tax_amount_eur ?? 0), 0)
  const sumLib    = (rows: Row[]) => rows.reduce((s, r) => s + Number(r.local_tax_liability ?? 0), 0)
  const sumIntTax = (rows: Row[]) => rows.reduce((s, r) => s + Number(r.income_tax_liability ?? 0), 0)

  const totalDiv     = sum(divRows)
  const totalIntInv  = sum(intInvRows)
  const totalExempt  = sum(divExempt) + sum(intExempt)
  const totalRoc     = sum(invRoc)
  const totalBank    = sum(bankRows)
  const grandTotal   = totalDiv + totalIntInv + totalBank
  const totalWithheld        = sumTax([...divRows, ...divExempt])
  const totalLocalLiability  = sumLib([...divRows, ...intInvRows])
  const totalIntTaxLiability = sumIntTax(intInvRows)

  const fmt2 = (n: number) => `€ ${fmtNum(n, 2)}`

  return (
    <div className="space-y-5">
      <p className="text-xs text-slate-500">
        Taxable income for the selected tax year.{' '}
        <strong>Dividend Income</strong> uses the effective tax category per transaction (instrument-type override → security category).
        Reinvested dividends are excluded for UCITS and Local/Foreign Listed (not a taxable event).
        CD/Bond interest appears in its own section at the applicable income tax rate.
        All amounts are converted to EUR.
      </p>

      {/* Headline metrics */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: 'Dividend Income',         val: totalDiv,    target: 'dit-dividend' },
          { label: 'CD / Bond Interest',      val: totalIntInv, target: 'dit-cdbond' },
          { label: 'Bank / Savings Interest', val: totalBank,   target: 'dit-bank' },
          { label: 'Taxable Total',           val: grandTotal,  target: 'dit-dividend' },
        ].map(({ label, val, target }) => (
          <button key={label} type="button" onClick={() => scrollToSection(target)}
            className="bg-slate-50 rounded-lg px-4 py-3 text-left hover:bg-slate-100 transition-colors">
            <div className="text-xs text-slate-500 mb-1">{label}</div>
            <div className="text-xl font-bold tabular-nums text-slate-800">{fmt2(val)}</div>
          </button>
        ))}
      </div>

      {/* WHT + local liability row */}
      {(totalWithheld !== 0 || totalLocalLiability > 0) && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {totalWithheld !== 0 && (
            <button type="button" onClick={() => scrollToSection('dit-dividend')}
              className="bg-red-50 rounded-lg px-4 py-3 text-left hover:bg-red-100 transition-colors">
              <div className="text-xs text-red-500 mb-1">Total Withholding Tax</div>
              <div className="text-xl font-bold tabular-nums text-red-700">{fmt2(totalWithheld)}</div>
            </button>
          )}
          {totalWithheld !== 0 && (
            <button type="button" onClick={() => scrollToSection('dit-dividend')}
              className="bg-slate-50 rounded-lg px-4 py-3 text-left hover:bg-slate-100 transition-colors">
              <div className="text-xs text-slate-500 mb-1">Net After Withholding</div>
              <div className="text-xl font-bold tabular-nums text-slate-800">{fmt2(grandTotal + totalWithheld)}</div>
            </button>
          )}
          {totalLocalLiability > 0 && (
            <button type="button" onClick={() => scrollToSection('dit-dividend')}
              className="bg-amber-50 rounded-lg px-4 py-3 text-left hover:bg-amber-100 transition-colors">
              <div className="text-xs text-amber-600 mb-1">Dividend Local Tax Liability</div>
              <div className="text-xl font-bold tabular-nums text-amber-700">{fmt2(totalLocalLiability)}</div>
              <div className="text-xs text-amber-500 mt-1">max(0, gross × local rate − WHT credited)</div>
            </button>
          )}
          {totalIntTaxLiability > 0 && (
            <button type="button" onClick={() => scrollToSection('dit-cdbond')}
              className="bg-amber-50 rounded-lg px-4 py-3 text-left hover:bg-amber-100 transition-colors">
              <div className="text-xs text-amber-600 mb-1">CD / Bond Interest Tax (15%)</div>
              <div className="text-xl font-bold tabular-nums text-amber-700">{fmt2(totalIntTaxLiability)}</div>
              <div className="text-xs text-amber-500 mt-1">max(0, gross × 15% − WHT withheld)</div>
            </button>
          )}
        </div>
      )}

      {/* Tax-exempt banner */}
      {totalExempt !== 0 && (
        <div className="bg-green-50 border border-green-200 rounded-lg px-4 py-3 text-sm text-green-800">
          <strong>Tax-Exempt Investment Income: {fmt2(totalExempt)}</strong> — excluded from taxable total. Shown separately below.
        </div>
      )}

      {/* RtrnCap banner */}
      {totalRoc !== 0 && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-sm text-blue-800">
          <strong>Return of Capital (RtrnCap): {fmt2(totalRoc)}</strong> — not taxable income; reduces cost basis. Shown below for reference.
        </div>
      )}

      {/* Dividend Income */}
      <div id="dit-dividend" className={highlighted === 'dit-dividend' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 space-y-2 transition-shadow' : 'space-y-2 p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700">Dividend Income (incl. taxable Reinvest)</h3>
        {divRows.length === 0
          ? <p className="text-xs text-slate-400">No taxable dividend income for {year}.</p>
          : <div data-sheet="Dividends"><IncomeTable rows={divRows} forceExpandAll={forceExpandAll} /></div>}
      </div>

      {/* CD / Bond Interest */}
      {(intInvRows.length > 0 || intExempt.length > 0) && (
        <div id="dit-cdbond" className={highlighted === 'dit-cdbond' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 space-y-2 transition-shadow' : 'space-y-2 p-2 -m-2 transition-shadow'}>
          <h3 className="text-sm font-semibold text-slate-700">CD / Bond Interest Income</h3>
          {intInvRows.length > 0 && <div data-sheet="Bond interest"><IncomeTable rows={intInvRows} showIncomeTax forceExpandAll={forceExpandAll} /></div>}
          {intExempt.length > 0 && (
            <>
              <p className="text-xs text-green-700 font-medium mt-2">Tax-Exempt Interest (T-Bills, Exempt Bonds)</p>
              <div data-sheet="Bond interest, exempt"><IncomeTable rows={intExempt} forceExpandAll={forceExpandAll} /></div>
            </>
          )}
        </div>
      )}

      {/* Tax-Exempt */}
      {divExempt.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-green-700">Tax-Exempt Investment Income (reference only)</h3>
          <div data-sheet="Tax-exempt income"><IncomeTable rows={divExempt} forceExpandAll={forceExpandAll} /></div>
        </div>
      )}

      {/* Return of Capital */}
      {invRoc.length > 0 && (
        <div>
          <button className="flex items-center gap-2 text-sm font-medium text-slate-600 hover:text-slate-800" onClick={() => setShowRoc(v => !v)}>
            <span>{rocOpen ? '▾' : '▸'}</span>
            Return of Capital — {fmt2(totalRoc)} (not taxable income)
          </button>
          {rocOpen && <div className="mt-2" data-sheet="Return of capital"><IncomeTable rows={invRoc} forceExpandAll={forceExpandAll} /></div>}
        </div>
      )}

      {/* Bank & Savings Interest */}
      <div id="dit-bank" className={highlighted === 'dit-bank' ? 'ring-2 ring-blue-400 rounded-lg p-2 -m-2 space-y-2 transition-shadow' : 'space-y-2 p-2 -m-2 transition-shadow'}>
        <h3 className="text-sm font-semibold text-slate-700">Bank &amp; Savings Interest</h3>
        {bankRows.length === 0
          ? <p className="text-xs text-slate-400">No bank or savings interest found for {year}.</p>
          : <div data-sheet="Bank interest"><IncomeTable rows={bankRows} showSecLink={false} forceExpandAll={forceExpandAll} /></div>}
      </div>

      {/* Reference note */}
      <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800 space-y-1">
        <div><strong>Greek Income Tax Quick Reference — all figures are indicative, consult a certified Greek tax advisor.</strong></div>
        <div>
          <strong>Dividends (5%):</strong> Greek-source dividends are subject to <strong>5% withholding tax</strong> (Art. 36, L.4172/2013), withheld at source.
          Foreign dividends are grossed up and taxed at 5%; foreign WHT is credited up to the Greek rate.
          Declare in <strong>E1 Table 4Δ1</strong>: gross <strong>291–292</strong> (Greek companies) or <strong>295–296</strong> (foreign); tax withheld <strong>293–294</strong> (by the Greek company), <strong>297–298</strong> (by a Greek bank or custodian on foreign dividends), <strong>683–684</strong> (withheld abroad) — codes from the 2016 instructions, check the year you file. The Tax Report tab works these out.
        </div>
        <div>
          <strong>CD / Bond Coupon Interest (15%):</strong> Interest from time deposits and bonds is taxed at <strong>15%</strong>, withheld at source by the paying institution (Art. 40, L.4172/2013).
          T-bill discount at maturity is tax-exempt for Greek government securities (Is_Tax_Exempt flag).
          Declare the gross interest in <strong>E1 Table 4Δ1</strong>: <strong>667–668</strong> from a Greek source, <strong>669–670</strong> from abroad (tax-exempt Greek government securities: Table 6, <strong>659–660</strong>); tax withheld: <strong>675–676</strong> by the Greek issuer or bank, <strong>677–678</strong> by a Greek bank or custodian on interest from abroad, <strong>683–684</strong> withheld abroad. The Tax Report tab works these out.
        </div>
        <div>
          <strong>Bank / Savings Interest (15%):</strong> Taxed at <strong>15%</strong>, withheld at source. Same declaration as bond interest.
        </div>
        <div>
          <strong>Return of Capital:</strong> Not income — reduces your cost basis in the security. No tax due in the year received; affects capital gains calculation on future sale.
        </div>
        <div>
          <strong>Reinvested dividends:</strong> Excluded for UCITS, Local Listed and Foreign Listed (scrip/DRIP — not a taxable income event in Greece). Configurable per category in <strong>Static Data → Tax Rules</strong>.
        </div>
      </div>
    </div>
  )
}

// ── Crypto tax (Greece) ───────────────────────────────────────────────────────────────────────────
// The things the TaxApps.gr crypto calculator asks you to type in — total bought, total sold, commissions, losses of earlier years, rewards — worked out
// from the ledger: every wallet pooled into one FIFO / LIFO queue per coin, moves between your own wallets left out, losses carried forward for five
// years, the tax at the rate of the Crypto tax category, the rewards received and the figures for the Form E1 codes. Server side: /reports/crypto-tax.
function CryptoTaxReport({ year, method, forceExpandAll = false, accountIds }: { year: number; method: 'WAC' | 'FIFO' | 'LIFO'; forceExpandAll?: boolean; accountIds?: number[] }) {
  const [exemption, setExemption] = usePersist('crypto_tax_exemption', 0)
  const [rateOverride, setRateOverride] = usePersist<number | null>('crypto_tax_rate', null)
  const [lossesFrom, setLossesFrom] = usePersist('crypto_tax_losses_from', 0)
  const [excluded, setExcluded] = usePersist<number[]>('crypto_tax_excluded_accounts', [])
  const [rewardsIncome, setRewardsIncome] = usePersist<boolean | null>('crypto_tax_rewards_income', null)      // null = what the Crypto tax category says
  const [showAll, setShowAll] = useState(false)
  const [open, setOpen] = useState<Set<number>>(new Set())
  const m = method === 'LIFO' ? 'LIFO' : 'FIFO'
  const { data: first } = useQuery({ queryKey: ['crypto-tax-accounts'], queryFn: () => getCryptoTax({ year, method: m, exemption: 0 }), staleTime: 300_000 })
  // The Account Preset narrows the accounts first; the ticks below then leave some of those out.
  const inPreset = (first?.accounts ?? []).map(a => a.id).filter(id => !accountIds || accountIds.includes(id))
  const included = inPreset.filter(id => !excluded.includes(id))
  const allIncluded = !first || included.length === first.accounts.length
  const { data, isLoading } = useQuery({
    queryKey: ['crypto-tax', year, m, exemption, rateOverride, lossesFrom, rewardsIncome, allIncluded ? null : included],
    queryFn: () => getCryptoTax({ year, method: m, exemption, rate: rateOverride ?? undefined, lossesFrom, rewardsIncome: rewardsIncome ?? undefined, accountIds: allIncluded ? undefined : included }),
    enabled: !!first,
  })
  if (isLoading || !first) return <div className="flex justify-center py-12"><Spinner /></div>
  if (!data || !data.accounts.length) return <p className="text-sm text-slate-400 py-8 text-center">No cryptocurrency transactions found.</p>
  const s = data.summary
  const signed = (v: number) => `${v >= 0 ? '+' : '−'}${fmtEur(Math.abs(v))}`
  const color = (v: number) => v >= 0 ? 'text-green-700' : 'text-red-600'
  const rows = showAll || forceExpandAll ? data.disposals : data.disposals.slice(0, 15)
  const th = 'px-3 py-2 text-right whitespace-nowrap'
  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 max-w-4xl">
        Crypto tax for <b>{data.year}</b>, worked out from your ledger the way the <a className="text-blue-600 hover:underline" href="https://taxapps.gr/el/calculators/crypto-tax" target="_blank" rel="noreferrer">TaxApps.gr crypto calculator</a> asks for it:
        gain = what you sold for − what it cost (fees are inside both), losses of up to five earlier years offset first, then the rate on the rest. All wallets and accounts are pooled into one {m} queue per coin,
        and moves between your own wallets ({data.transfers_removed} found) are left out — so it can differ from the Capital Gains tab, which works account by account. Swaps and spending crypto count as disposals.
      </p>

      <div className="flex flex-wrap items-end gap-4">
        <label className="text-xs text-slate-500"><Tooltip text="The tax rate on the gain. It starts from the gains rate of the Crypto tax category (Tools → Static Data → Tax Categories); type another to try it.">Rate (%)</Tooltip>
          <Input type="number" className="w-24 mt-0.5" value={rateOverride ?? data.rate} step={0.5} onChange={e => setRateOverride(e.target.value === '' ? null : Number(e.target.value))} />
        </label>
        <label className="text-xs text-slate-500"><Tooltip text="A yearly amount of gain left untaxed, after losses. 0 unless the law in force gives one (a €500 exemption has been proposed).">Annual exemption (€)</Tooltip>
          <Input type="number" className="w-28 mt-0.5" value={exemption} step={100} onChange={e => setExemption(Math.max(Number(e.target.value) || 0, 0))} />
        </label>
        <label className="text-xs text-slate-500"><Tooltip text="Only losses of this year and later are carried forward (0 = every year). Crypto gains were not taxed in every year, so losses from before the tax started may not count.">Losses count from</Tooltip>
          <YearInput className="w-24 mt-0.5" value={lossesFrom} placeholder="all" onChange={setLossesFrom} />
        </label>
        {first.accounts.length > 1 && (
          <div className="text-xs text-slate-500">
            <p><Tooltip text="Untick an account to leave it out, for example the Capital.com account if its crypto is CFD trading rather than coins you own.">Accounts included</Tooltip></p>
            <div className="flex flex-wrap gap-x-3 gap-y-1 mt-1">
              {first.accounts.filter(a => !accountIds || accountIds.includes(a.id)).map(a => (
                <label key={a.id} className="flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={!excluded.includes(a.id)} onChange={e => setExcluded(e.target.checked ? excluded.filter(x => x !== a.id) : [...excluded, a.id])} /> {a.name} <span className="text-slate-400">({a.rows})</span>
                </label>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
        <KpiCard label="Disposals" value={String(s.disposals)} />
        <KpiCard label="Sold for" value={fmtEur(s.proceeds_eur)} tooltip="What the coins sold, swapped or spent in the year were worth, net of fees." />
        <KpiCard label="Cost" value={fmtEur(s.cost_eur)} tooltip="What those same coins cost, fees included (the lots they came from)." />
        <KpiCard label="Result" value={signed(s.result_eur)} color={color(s.result_eur)} />
        <KpiCard label="Losses used" value={fmtEur(s.losses_used_eur)} tooltip="Losses of the previous five years offset against this year's gain, oldest first." />
        <KpiCard label="Taxable gain" value={fmtEur(s.taxable_eur)} />
        <KpiCard label={`Tax at ${data.rate}%`} value={fmtEur(s.tax_eur)} color={s.tax_eur > 0 ? 'text-red-600' : 'text-green-700'} />
      </div>
      {s.losses_available_eur > 0 && <p className="text-xs text-slate-500">Losses still to carry forward after {data.year}: <b>{fmtEur(s.losses_available_eur)}</b>{(() => { const ly = data.years[data.years.length - 1]?.loss_years ?? []; return ly.length ? ` — ${ly.map(l => `${fmtEur(l.remaining)} from ${l.year} (until ${l.expires})`).join(', ')}` : '' })()}.</p>}

      <div className="grid lg:grid-cols-2 gap-4">
        <div>
          <p className="text-sm font-semibold text-slate-700 mb-2">Loss carry-forward by year</p>
          <WithCopy>
            <div className="overflow-x-auto max-h-72 overflow-y-auto">
              <table data-sheet="Crypto – losses by year" className="w-full text-xs">
                <thead className="sticky top-0"><tr className="bg-slate-50 text-slate-500 uppercase tracking-wide"><th className="px-3 py-2 text-left">Year</th><th className={th}>Result</th><th className={th}>Losses used</th><th className={th}>Taxable</th><th className={th}>Tax</th><th className={th}>Losses left</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {[...data.years].reverse().map(y => (
                    <tr key={y.year} className={y.year === data.year ? 'bg-blue-50 font-semibold' : ''}>
                      <td className="px-3 py-1.5">{y.year}</td>
                      <td className={`${th} tabular-nums ${color(y.result)}`}>{signed(y.result)}</td>
                      <td className={`${th} tabular-nums`}>{y.losses_used ? fmtEur(y.losses_used) : '—'}</td>
                      <td className={`${th} tabular-nums`}>{y.taxable ? fmtEur(y.taxable) : '—'}</td>
                      <td className={`${th} tabular-nums`}>{y.tax ? fmtEur(y.tax) : '—'}</td>
                      <td className={`${th} tabular-nums text-slate-500`}>{y.losses_available ? fmtEur(y.losses_available) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </WithCopy>
          <p className="text-xs text-slate-400 mt-1">A loss can offset gains for the next five years, oldest first. Years before crypto gains were taxed show a “tax” that was never due: set “Losses count from”.</p>
        </div>

        <div className="space-y-4">
          <div>
            <p className="text-sm font-semibold text-slate-700 mb-2">For the tax return (Form E1)</p>
            <table data-sheet="Crypto – Form E1" data-headers="Codes|Figure|Amount" className="w-full text-sm">
              <tbody className="divide-y divide-slate-100">
                {data.e1.map(e => (
                  <tr key={e.codes}><td className="py-1.5 pr-3 font-mono text-xs text-slate-500 whitespace-nowrap">{e.codes}</td><td className="py-1.5 pr-3 text-slate-700">{e.label}</td><td className="py-1.5 text-right tabular-nums font-semibold whitespace-nowrap">{fmtEur(e.amount)}</td></tr>
                ))}
              </tbody>
            </table>
            <p className="text-xs text-slate-400 mt-1">The codes are those the calculator lists for the return on {data.year} income (filed in {data.year + 1}). Check them against the E1 instructions.</p>
          </div>

          <div>
            <p className="text-sm font-semibold text-slate-700 mb-2">Rewards received in {data.year} (staking, earn)</p>
            <label className="flex items-start gap-2 text-xs text-slate-600 mb-2 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={data.rewards.taxable} onChange={e => setRewardsIncome(e.target.checked)} />
              <span><Tooltip text="On: the value of a reward on the day it arrives is income (taxed then, as the TaxApps.gr text describes staking and lending) and becomes the cost of those coins. Off: nothing is taxed when it arrives, the coins cost nothing, and their whole value is a gain when they are sold — the view if staking rewards are not income until you sell.">Rewards are income when received</Tooltip>
                {rewardsIncome === null && <span className="text-slate-400"> (as the Crypto tax category says)</span>}</span>
            </label>
            {data.rewards.rows.length === 0 ? <p className="text-xs text-slate-400">None recorded.</p> : (
              <>
                <table data-sheet="Crypto – rewards" data-headers="Coin|Payments|Value when received" className="w-full text-xs">
                  <tbody className="divide-y divide-slate-100">
                    {data.rewards.rows.map(r => <tr key={r.security}><td className="py-1 pr-3">{r.security}</td><td className="py-1 pr-3 text-right text-slate-400">{r.payments} payment{r.payments === 1 ? '' : 's'}</td><td className="py-1 text-right tabular-nums">{fmtEur(r.value_eur)}</td></tr>)}
                    <tr className="font-semibold"><td className="py-1 pr-3" colSpan={2}>Total value when received{data.rewards.taxable ? '' : ' (not taxed then)'}</td><td className="py-1 text-right tabular-nums">{fmtEur(data.rewards.total)}</td></tr>
                  </tbody>
                </table>
                {data.rewards.taxable ? (
                  <p className="text-xs text-slate-600 mt-1">
                    As income: <b>{fmtEur(data.rewards.tax_at_rate ?? 0)}</b> at the {data.income_rate}% your Crypto tax category sets for income, or about <b>{fmtEur(data.rewards.tax_progressive ?? 0)}</b> on the Greek income-tax scale if they were your only income
                    (the calculator puts mining, staking and lending on the 9%–44% scale). Their value when received is their cost when sold. The calculator's “holding is not taxed” is about coins you bought; a reward is taxed when it arrives even if you keep it in the wallet.
                  </p>
                ) : (
                  <p className="text-xs text-slate-600 mt-1">Nothing is taxed when they arrive. They cost nothing, so selling them later is all gain — see the disposals below.</p>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <div>
        <p className="text-sm font-semibold text-slate-700 mb-1">Disposals in {data.year}</p>
        <p className="text-xs text-slate-400 mb-2">Click a row to see the sale and the lots it used. A tiny sale is usually dust left in a wallet after a transfer.</p>
        {data.disposals.length === 0 ? <p className="text-xs text-slate-400">No crypto was sold, swapped or spent in {data.year}.</p> : (
          <>
            <WithCopy>
              <div className="overflow-x-auto max-h-96 overflow-y-auto">
                <table data-sheet="Crypto – disposals" className="w-full text-xs">
                  <thead className="sticky top-0"><tr className="bg-slate-50 text-slate-500 uppercase tracking-wide"><th data-key="Sold on" className="px-3 py-2 text-left">Date</th><th data-key="Coin" className="px-3 py-2 text-left">Coin</th><th className="px-3 py-2 text-left">Account</th><th className="px-3 py-2 text-left">Type</th><th data-key="Quantity sold" className={th}>Quantity</th><th className={th}>Sold for</th><th className={th}>Cost</th><th className={th}>Gain / loss</th><th className="px-3 py-2 text-left">Held</th></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((d, i) => {
                      const isOpen = forceExpandAll || open.has(i)
                      return (
                        <React.Fragment key={i}>
                          <tr className="cursor-pointer hover:bg-slate-50" onClick={() => setOpen(prev => { const n = new Set(prev); if (n.has(i)) n.delete(i); else n.add(i); return n })}>
                            <td className="px-3 py-1.5 whitespace-nowrap"><span className="text-slate-400 mr-1">{isOpen ? '▾' : '▸'}</span>{fmtDateOrMonth(d.date)}</td><td className="px-3 py-1.5">{d.security}</td><td className="px-3 py-1.5 text-slate-500">{d.account ?? '—'}</td><td className="px-3 py-1.5 text-slate-500">{d.kind}</td>
                            <td className={`${th} tabular-nums`}>{fmtNum(d.quantity, 6)}</td><td className={`${th} tabular-nums`}>{fmtEur(d.proceeds_eur)}</td><td className={`${th} tabular-nums`}>{fmtEur(d.cost_eur)}</td>
                            <td className={`${th} tabular-nums font-semibold ${color(d.gain_loss_eur)}`}>{signed(d.gain_loss_eur)}</td><td className="px-3 py-1.5 text-slate-500">{d.holding_type}</td>
                          </tr>
                          {isOpen && (
                            <tr className="bg-slate-50"><td colSpan={9} className="px-6 py-2">
                              <p className="text-slate-600 mb-1">
                                {d.kind === 'Sale' ? 'Sold' : 'Swapped out'} <b>{fmtNum(d.quantity, 8)} {d.security}</b> in <b>{d.account ?? 'the account'}</b> on {fmtDateOrMonth(d.date)} for <b>{fmtEur(d.proceeds_eur)}</b>.
                                It was taken from these lots ({method === 'LIFO' ? 'newest' : 'oldest'} first), which cost <b>{fmtEur(d.cost_eur)}</b> in all:
                              </p>
                              <table className="text-xs">
                                <thead><tr className="text-slate-400 uppercase"><th className="pr-4 text-left">Acquired</th><th className="pr-4 text-left">How</th><th className="pr-4 text-left">Account</th><th className="pr-4 text-right">Quantity used</th><th className="text-right">Cost</th></tr></thead>
                                <tbody>
                                  {d.lots.map((l, j) => <tr key={j}><td className="pr-4 whitespace-nowrap">{fmtDateOrMonth(l.date)}</td><td className="pr-4">{l.how}</td><td className="pr-4 text-slate-500">{l.account ?? '—'}</td><td className="pr-4 text-right tabular-nums">{fmtNum(l.quantity, 8)}</td><td className="text-right tabular-nums">{fmtEur(l.cost_eur)}</td></tr>)}
                                </tbody>
                              </table>
                              {d.lots_total > d.lots.length && <p className="text-slate-400 mt-1">… and {d.lots_total - d.lots.length} more lots.</p>}
                            </td></tr>
                          )}
                        </React.Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </WithCopy>
            {!forceExpandAll && data.disposals.length > 15 && <button className="text-xs text-blue-600 hover:underline mt-1" onClick={() => setShowAll(v => !v)}>{showAll ? 'Show fewer' : `Show all ${data.disposals.length}`}</button>}
          </>
        )}
      </div>
      <ul className="text-xs text-slate-400 space-y-0.5 list-disc pl-5">{data.notes.map(n => <li key={n}>{n}</li>)}</ul>
    </div>
  )
}

// ── Tax return summary ────────────────────────────────────────────────────────────────────────────
// Every figure a return needs for the tax year — capital gains by tax category, crypto, dividends, interest — each with the code of the line it goes on. The codes
// follow the Country of Usage (database/tax_return.py); click one to type your own, kept per country. Server side: /reports/tax-return.
// What one figure of the Tax Report is made of, account by account, then security by security, then the transactions (click to open each level).
function TaxLines({ lines, expandAll }: { lines: TaxReturnLine[]; expandAll?: boolean }) {
  const exporting = useExporting()
  const [open, setOpen] = useState<Set<string>>(new Set())
  const toggle = (k: string) => setOpen(s => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n })
  const tree = useMemo(() => {
    const byAcc = new Map<string, Map<string, TaxReturnLine[]>>()
    for (const l of lines) {
      if (!byAcc.has(l.account)) byAcc.set(l.account, new Map())
      const m = byAcc.get(l.account)!
      m.set(l.security, [...(m.get(l.security) ?? []), l])
    }
    return [...byAcc.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [lines])
  const sum = (ls: TaxReturnLine[], f: (l: TaxReturnLine) => number | null) => ls.reduce((t, l) => t + (f(l) ?? 0), 0)
  const hasPC = lines.some(l => l.proceeds != null || l.cost != null)
  const hasW = lines.some(l => l.withheld != null)
  const money = (v: number | null) => v == null ? '' : `${v < 0 ? '−' : ''}${fmtEur(Math.abs(v))}`
  const cells = (ls: TaxReturnLine[]) => (
    <>
      {hasPC && <td className="px-2 py-1 text-right tabular-nums">{money(sum(ls, l => l.proceeds))}</td>}
      {hasPC && <td className="px-2 py-1 text-right tabular-nums">{money(sum(ls, l => l.cost))}</td>}
      {hasW && <td className="px-2 py-1 text-right tabular-nums">{money(sum(ls, l => l.withheld))}</td>}
      <td className={`px-2 py-1 text-right tabular-nums ${sum(ls, l => l.amount) < 0 ? 'text-red-600' : ''}`}>{money(sum(ls, l => l.amount))}</td>
    </>
  )
  // Excel gets one plain line per transaction, without the subtotals
  if (exporting) return (
    <table>
      <thead><tr><th>Account</th><th>Security</th><th>Date</th><th>Transaction</th>{hasPC && <th>Proceeds</th>}{hasPC && <th>Cost</th>}{hasW && <th>Withheld</th>}<th>Amount</th></tr></thead>
      <tbody>{tree.flatMap(([, secs]) => [...secs.values()].flat()).map((l, i) => <tr key={i}><td>{l.account}</td><td>{l.security}</td><td>{l.date}</td><td>{l.label}</td>{cells([l])}</tr>)}</tbody>
    </table>
  )
  return (
    <table className="w-full text-xs bg-white border border-slate-200 rounded">
      <thead><tr className="text-slate-500">
        <th className="px-2 py-1 text-left">Account · security · transaction</th>
        {hasPC && <th className="px-2 py-1 text-right">Proceeds</th>}{hasPC && <th className="px-2 py-1 text-right">Cost</th>}{hasW && <th className="px-2 py-1 text-right">Withheld</th>}
        <th className="px-2 py-1 text-right">Amount</th>
      </tr></thead>
      <tbody>
        {tree.map(([acc, secs]) => {
          const aOpen = expandAll || open.has(acc)
          const accLines = [...secs.values()].flat()
          return (
            <Fragment key={acc}>
              <tr className="bg-slate-50 font-medium cursor-pointer hover:bg-slate-100" onClick={() => toggle(acc)}>
                <td className="px-2 py-1">{aOpen ? <ChevronDown size={12} className="inline mr-1" /> : <ChevronRight size={12} className="inline mr-1" />}{acc} <span className="text-slate-400 font-normal">· {accLines.length}</span></td>
                {cells(accLines)}
              </tr>
              {aOpen && [...secs.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([sec, ls]) => {
                const k = `${acc}||${sec}`
                const sOpen = expandAll || open.has(k)
                return (
                  <Fragment key={k}>
                    <tr className="cursor-pointer hover:bg-slate-50" onClick={() => toggle(k)}>
                      <td className="px-2 py-1 pl-6">{sOpen ? <ChevronDown size={12} className="inline mr-1" /> : <ChevronRight size={12} className="inline mr-1" />}{sec} <span className="text-slate-400">· {ls.length}</span></td>
                      {cells(ls)}
                    </tr>
                    {sOpen && ls.map((l, i) => (
                      <tr key={i} className="text-slate-500">
                        <td className="px-2 py-0.5 pl-12">{fmtDateOrMonth(l.date)} {l.label}</td>
                        {cells([l])}
                      </tr>
                    ))}
                  </Fragment>
                )
              })}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

// A code typed or pasted with another dash (a hyphen, a non-breaking hyphen, an en dash) is the same code: "659 - 660", "659 ‑ 660" and "659 – 660".
const normCode = (c: string) => c.replace(/[‐-―−-]/g, '–').replace(/\s*–\s*/g, ' – ').replace(/\s+/g, ' ').trim()
type TaxCodeGroup = { code: string; amount: number; withheld: number; figures: string[]; figs: { label: string; amount: number; withheld: number }[]; accounts: Map<string, { amount: number; withheld: number; n: number }> }
function taxCodeGroups(data: TaxReturnResult): TaxCodeGroup[] {
  const by = new Map<string, TaxCodeGroup>()
  for (const s of data.sections) for (const r of s.rows) {
    if (r.key.startsWith('est:') || r.info) continue
    const code = normCode(r.code) || '(no code)'
    if (!by.has(code)) by.set(code, { code, amount: 0, withheld: 0, figures: [], figs: [], accounts: new Map() })
    const g = by.get(code)!
    g.amount += r.amount; g.withheld += r.withheld ?? 0; g.figures.push(r.label); g.figs.push({ label: r.label, amount: r.amount, withheld: r.withheld ?? 0 })
    const add = (acc: string, amount: number, withheld: number, n: number) => { const a = g.accounts.get(acc) ?? { amount: 0, withheld: 0, n: 0 }; a.amount += amount; a.withheld += withheld; a.n += n; g.accounts.set(acc, a) }
    if (!r.lines?.length) { add('Not split by account', r.amount, r.withheld ?? 0, 0); continue }
    for (const l of r.lines) add(l.account, l.amount, l.withheld ?? 0, 1)
    const diff = r.amount - r.lines.reduce((t, l) => t + l.amount, 0)
    if (Math.abs(diff) > 0.01) add('Adjustment (losses brought forward, exemption, rounding)', diff, 0, 0)
  }
  return [...by.values()].sort((a, b) => (a.code === '(no code)' ? 1 : 0) - (b.code === '(no code)' ? 1 : 0) || a.code.localeCompare(b.code, undefined, { numeric: true }))
}

// The figures added up by the code of the return line they go on, each opening into the accounts it comes from. A figure without transactions of its own (money spent buying
// crypto) is shown as "Not split by account"; where the figure differs from its transactions (crypto losses brought forward, an exemption) the difference is its own line.
// Every table of the Tax Report has the same columns in the same places: code, figure, amount, withheld, detail
const TAX_COLS = <colgroup className="hidden md:table-column-group">{[11, 41, 12, 12, 24].map((w, i) => <col key={i} style={{ width: `${w}%` }} />)}</colgroup>

function TaxByCode({ data, expandAll }: { data: TaxReturnResult; expandAll?: boolean }) {
  const exporting = useExporting()
  const [open, setOpen] = useState<Set<string>>(new Set())
  const toggle = (k: string) => setOpen(s => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n })
  const groups = useMemo(() => taxCodeGroups(data), [data])
  if (!groups.length) return null
  const money = (v: number) => v === 0 ? '' : `${v < 0 ? '−' : ''}${fmtEur(Math.abs(v))}`
  // In Excel the codes, their figures and their accounts are three tables, so that each adds up on its own
  if (exporting) return (
    <div>
      <table data-sheet="Summary by code">
        <thead><tr><th>Code</th><th>Figures</th><th>Amount</th><th>Withheld</th></tr></thead>
        <tbody>{groups.map(g => <tr key={g.code}><td>{g.code}</td><td>{g.figures.join('; ')}</td><td>{money(g.amount)}</td><td>{money(g.withheld)}</td></tr>)}</tbody>
      </table>
      <table data-sheet="Codes by figure">
        <thead><tr><th>Code</th><th>Figure</th><th>Amount</th><th>Withheld</th></tr></thead>
        <tbody>{groups.flatMap(g => g.figs.map((f, i) => <tr key={`${g.code}|${i}`}><td>{g.code}</td><td>{f.label}</td><td>{money(f.amount)}</td><td>{money(f.withheld)}</td></tr>))}</tbody>
      </table>
      <table data-sheet="Codes by account">
        <thead><tr><th>Code</th><th>Account</th><th>Transactions</th><th>Amount</th><th>Withheld</th></tr></thead>
        <tbody>{groups.flatMap(g => [...g.accounts.entries()].map(([acc, v]) => <tr key={`${g.code}|${acc}`}><td>{g.code}</td><td>{acc}</td><td>{v.n || ''}</td><td>{money(v.amount)}</td><td>{money(v.withheld)}</td></tr>))}</tbody>
      </table>
    </div>
  )
  return (
    <div>
      <p className="text-sm font-semibold text-slate-700 mb-1">Summary by code</p>
      <p className="text-xs text-slate-400 mb-1">Net of gains and losses sharing a code; the tax withheld has its own codes below. Click a code for the accounts it comes from.</p>
      <div className="overflow-x-auto">
      <table className="w-full text-xs md:table-fixed md:min-w-[56rem]">{TAX_COLS}
        <thead><tr className="bg-slate-50 text-slate-500 uppercase tracking-wide"><th className="px-3 py-1.5 text-left ">Code</th><th className="px-3 py-1.5 text-left">Figures</th><th className="px-3 py-1.5 text-right">Amount</th><th className="px-3 py-1.5 text-right">Withheld</th><th className="hidden md:table-cell" /></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {groups.map(g => {
            const isOpen = expandAll || open.has(g.code)
            return (
              <Fragment key={g.code}>
                <tr className="cursor-pointer hover:bg-slate-50" onClick={() => toggle(g.code)}>
                  <td className="px-3 py-1.5 font-mono text-slate-700 whitespace-nowrap">{isOpen ? <ChevronDown size={12} className="inline mr-1" /> : <ChevronRight size={12} className="inline mr-1" />}{g.code}</td>
                  <td className="px-3 py-1.5 text-slate-500" title={g.figures.join('\n')}>{g.figures.length === 1 ? g.figures[0] : `${g.figures.length} figures: ${g.figures.slice(0, 2).join('; ')}${g.figures.length > 2 ? '…' : ''}`}</td>
                  <td className={`px-3 py-1.5 text-right tabular-nums font-medium ${g.amount < 0 ? 'text-red-600' : ''}`}>{money(g.amount)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-500">{money(g.withheld)}</td>
                  <td className="hidden md:table-cell" />
                </tr>
                {isOpen && g.figs.length > 0 && <tr><td /><td colSpan={4} className="px-3 pt-1 pl-8 text-[10px] uppercase tracking-wide text-slate-400">Figures</td></tr>}
                {isOpen && g.figs.map((f, i) => (
                  <tr key={`f${i}`} className="text-slate-600 bg-slate-50/50">
                    <td />
                    <td className="px-3 py-1 pl-8">{f.label}</td>
                    <td className={`px-3 py-1 text-right tabular-nums ${f.amount < 0 ? 'text-red-600' : ''}`}>{money(f.amount)}</td>
                    <td className="px-3 py-1 text-right tabular-nums">{money(f.withheld)}</td>
                    <td className="hidden md:table-cell" />
                  </tr>
                ))}
                {isOpen && <tr><td /><td colSpan={4} className="px-3 pt-1 pl-8 text-[10px] uppercase tracking-wide text-slate-400">By account</td></tr>}
                {isOpen && [...g.accounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([acc, v]) => (
                  <tr key={acc} className="text-slate-500 bg-slate-50/50">
                    <td />
                    <td className="px-3 py-1 pl-8">{acc}{v.n > 0 && <span className="text-slate-400"> · {v.n}</span>}</td>
                    <td className={`px-3 py-1 text-right tabular-nums ${v.amount < 0 ? 'text-red-600' : ''}`}>{money(v.amount)}</td>
                    <td className="px-3 py-1 text-right tabular-nums">{money(v.withheld)}</td>
                    <td className="hidden md:table-cell" />
                  </tr>
                ))}
              </Fragment>
            )
          })}
        </tbody>
      </table>
      </div>
    </div>
  )
}

function TaxReturnSummary({ year, method, accountIds, scope, expandAll }: { year: number; method: 'WAC' | 'FIFO' | 'LIFO'; accountIds?: number[]; scope: string; expandAll?: boolean }) {
  const qc = useQueryClient()
  const [openRows, setOpenRows] = useState<Set<string>>(new Set())
  const toggleRow = (k: string) => setOpenRows(s => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n })
  // The crypto figures use what is set on the Crypto tab (rewards as income, exemption, rate, losses counted from, accounts left out), so the two tabs agree.
  const [cExemption] = usePersist('crypto_tax_exemption', 0)
  const [cRate] = usePersist<number | null>('crypto_tax_rate', null)
  const [cLossesFrom] = usePersist('crypto_tax_losses_from', 0)
  const [cExcluded] = usePersist<number[]>('crypto_tax_excluded_accounts', [])
  const [cRewards] = usePersist<boolean | null>('crypto_tax_rewards_income', null)
  // Losses on securities carried forward (Greece, 873-874) count only from the year the user says they were declared; 0 shows them for information.
  const [sLossesFrom, setSLossesFrom] = usePersist('tax_securities_losses_from', 0)
  const { data, isLoading } = useQuery({
    queryKey: ['tax-return', year, method, accountIds ?? null, cExemption, cRate, cLossesFrom, cExcluded, cRewards, sLossesFrom],
    queryFn: () => getTaxReturn(year, method, accountIds, { rewardsIncome: cRewards ?? undefined, exemption: cExemption, rate: cRate ?? undefined, lossesFrom: cLossesFrom, exclude: cExcluded, securitiesLossesFrom: sLossesFrom }),
  })
  const [editing, setEditing] = useState<{ key: string; value: string } | null>(null)
  const resetCode = useMutation({
    mutationFn: (key: string) => { const next = { ...(data?.codes_set ?? {}) }; delete next[key]; return putTaxReturnCodes(next) },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tax-return'] }),
  })
  const saveCode = useMutation({
    mutationFn: (v: { key: string; value: string }) => putTaxReturnCodes({ ...(data?.codes_set ?? {}), [v.key]: v.value }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tax-return'] }),
  })
  if (isLoading || !data) return <div className="flex justify-center py-12"><Spinner /></div>
  const eurFmt = (v: number) => `${v < 0 ? '−' : ''}${fmtEur(Math.abs(v))}`
  const exportCsv = () => {
    const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`
    const num = (v: number | null) => v == null ? '' : v.toFixed(2)
    const status = (r: { key: string; info: boolean }) => r.info ? 'Information only' : r.key.startsWith('est:') ? 'Estimate' : ''
    const out: (string | number)[][] = [['Tax year', 'Part', 'Code', 'Section', 'Figure', 'Account', 'Security', 'Date', 'Transaction', 'Proceeds (EUR)', 'Cost (EUR)', 'Withheld (EUR)', 'Amount (EUR)', 'Status', 'Note']]
    out.push([data.year, 'Report', '', '', '', '', '', '', '', '', '', '', '', '', `${scope}; ${data.method} for the securities' gains; ${data.country.name || data.country.code || 'no country set'} ${data.country.form}`.trim()])
    for (const g of taxCodeGroups(data)) {
      out.push([data.year, 'Summary by code', g.code, '', g.figures.join('; '), '', '', '', '', '', '', num(g.withheld || null), g.amount.toFixed(2), '', `${g.figures.length} figure(s)`])
      for (const f of g.figs) out.push([data.year, 'Code by figure', g.code, '', f.label, '', '', '', '', '', '', num(f.withheld || null), f.amount.toFixed(2), '', ''])
      for (const [acc, v] of [...g.accounts.entries()].sort((x, y) => x[0].localeCompare(y[0])))
        out.push([data.year, 'Code by account', g.code, '', '', acc, '', '', '', '', '', num(v.withheld || null), v.amount.toFixed(2), '', v.n ? `${v.n} transaction(s)` : ''])
    }
    for (const s of data.sections) for (const r of s.rows) {
      out.push([data.year, 'Figure', r.code, s.title, r.label, '', '', '', '', '', '', num(r.withheld), r.amount.toFixed(2), status(r), r.detail])
      for (const l of r.lines ?? []) out.push([data.year, 'Transaction', r.code, s.title, r.label, l.account, l.security, l.date, l.label, num(l.proceeds), num(l.cost), num(l.withheld), l.amount.toFixed(2), status(r), ''])
    }
    const blob = new Blob(['\ufeff' + out.map(r => r.map(esc).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob); a.download = `tax-report-${data.year}.csv`; a.click(); URL.revokeObjectURL(a.href)
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-xs text-slate-500 max-w-3xl">
          Everything the return for <b>{data.year}</b> needs, gathered from the other tax tabs ({scope}; {data.method} for the securities' gains), each with the code of the line it goes on.
          {data.country.has_profile
            ? <> Codes start from <b>{data.country.name}</b>'s {data.country.form} (the Country of Usage). Every code can be changed — click it (✎) and type yours; a changed code is marked <span className="text-blue-600">edited</span> and <b>↺</b> brings back the built-in one. They are kept for this country.</>
            : <> There are no built-in codes for <b>{data.country.name || 'the country of usage (not set)'}</b> yet: click ✎ on a line to enter yours — they are kept for this country.</>}
        </p>
        {data.country.has_profile && data.country.code === 'GR' && (
          <label className="text-xs text-slate-500"><Tooltip text="A loss on securities can be offset against the gains of the next five years (Greece: declared on 871-872, carried on 873-874). Oikos computes the losses of the last five years from your trades, but they only count if you declared them: enter the first year whose loss was declared. Empty = shown for information and not netted in the estimate.">Securities losses count from</Tooltip>
            <YearInput className="w-24 mt-0.5" value={sLossesFrom} placeholder="not set" onChange={setSLossesFrom} />
          </label>
        )}
        <Button size="sm" variant="secondary" className="ml-auto" onClick={exportCsv} title="Every transaction behind every figure, with its code, account and tax withheld — one row each, for a spreadsheet or your accountant">Export CSV (all transactions)</Button>
      </div>
      <TaxByCode data={data} expandAll={expandAll} />
      {data.sections.map(s => (
        <div key={s.title} data-sheet={`Return – ${s.title.replace(/ and losses| \(.*\)/g, '')}`}>
          <p className="text-sm font-semibold text-slate-700 mb-1">{s.title}</p>
          {s.rows.length === 0 ? <p className="text-xs text-slate-400 mb-2">Nothing in {data.year}.</p> : (
            <WithCopy>
              <div className="overflow-x-auto">
                <table className="w-full text-xs md:table-fixed md:min-w-[56rem]">{TAX_COLS}
                  <thead><tr className="bg-slate-50 text-slate-500 uppercase tracking-wide"><th className="px-3 py-1.5 text-left ">Code</th><th className="px-3 py-1.5 text-left">Figure</th><th className="px-3 py-1.5 text-right">Amount</th><th className="px-3 py-1.5 text-right">Withheld</th><th className="px-3 py-1.5 text-left">Detail</th></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {s.rows.map(r => (
                      <Fragment key={r.key}>
                      <tr className={`${r.key === 'est:total' ? 'font-semibold bg-slate-50' : ''} ${r.info ? 'bg-amber-50 text-slate-500 italic' : ''} ${r.lines?.length ? 'cursor-pointer hover:bg-slate-50' : ''}`} onClick={() => { if (r.lines?.length) toggleRow(r.key) }}>
                        <td className="px-3 py-1.5 font-mono text-slate-600 whitespace-nowrap" onClick={e => e.stopPropagation()}>
                          {r.key.startsWith('est:') ? '' : editing?.key === r.key ? (
                            <input autoFocus className="w-24 border border-blue-400 rounded px-1 py-0.5 text-xs" value={editing.value}
                              onChange={e => setEditing({ key: r.key, value: e.target.value })}
                              onBlur={() => { if (editing.value !== r.code) saveCode.mutate(editing); setEditing(null) }}
                              onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setEditing(null) }} />
                          ) : (
                            <span className="inline-flex items-center gap-1">
                              <button className={`text-left rounded px-1 hover:bg-slate-100 ${r.code ? (r.custom ? 'text-blue-600' : '') : 'text-slate-300'}`} title={r.custom ? `Your own code (built-in: ${r.default || 'none'}) — click to change` : 'Click to change the code of this line'} onClick={() => setEditing({ key: r.key, value: r.code })}>{r.code || 'set code'} <span className="text-slate-300 no-print">✎</span></button>
                              {r.custom && <button className="text-slate-400 hover:text-slate-700 no-print" title={`Back to the built-in code (${r.default || 'none'})`} onClick={() => resetCode.mutate(r.key)}>↺</button>}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-1.5">{r.lines?.length ? ((expandAll || openRows.has(r.key)) ? <ChevronDown size={12} className="inline mr-1" /> : <ChevronRight size={12} className="inline mr-1" />) : null}{r.label}{r.lines?.length ? <span data-no-export className="text-slate-400"> · {r.lines.length}</span> : null}
                          {r.info && <span className="ml-2 rounded bg-amber-200 text-amber-900 px-1.5 py-0.5 text-[10px] font-medium uppercase not-italic whitespace-nowrap" title="Shown for your information; it is not a figure of the return and is left out of the estimated tax and the summary by code">Information only</span>}
                          {r.key.startsWith('est:') && r.key !== 'est:total' && <span className="ml-2 rounded bg-slate-200 text-slate-600 px-1.5 py-0.5 text-[10px] font-medium uppercase not-italic whitespace-nowrap" title="An indication, not advice">Estimate</span>}</td>
                        <td className={`px-3 py-1.5 text-right tabular-nums ${r.amount < 0 ? 'text-red-600' : ''}`}>{eurFmt(r.amount)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-slate-500">{r.withheld ? eurFmt(r.withheld) : ''}</td>
                        <td className="px-3 py-1.5 text-slate-400">{r.detail}</td>
                      </tr>
                      {r.lines?.length > 0 && (expandAll || openRows.has(r.key)) && (
                        <tr><td colSpan={5} className="px-3 pb-2 pt-0"><TaxLines lines={r.lines} expandAll={expandAll} /></td></tr>
                      )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </WithCopy>
          )}
        </div>
      ))}
      <ul className="text-xs text-slate-400 space-y-0.5 list-disc pl-5">{data.notes.map(n => <li key={n}>{n}</li>)}</ul>
    </div>
  )
}

// Renders all three Investment Tax reports stacked, fully expanded, inside a
// container that's invisible on screen and only shown for printing (see the
// .printable-area rules in index.css) — lets "Export PDF" produce one document
// with everything expanded regardless of which sub-tab or expand/collapse
// state the interactive view is currently in. Shares `year`/`method` with the
// visible tab (lifted to TaxSection) so the two always agree; CapitalGainsReport
// and DividendIncomeTaxTab's own react-query calls use the same query keys, so
// this costs no extra network requests beyond whatever the visible tab already
// fetched.
function TaxPrintExport({ year, method, setMethod, accountIds, scope }: { year: number; method: 'WAC' | 'FIFO' | 'LIFO'; setMethod: (m: 'WAC' | 'FIFO' | 'LIFO') => void; accountIds?: number[]; scope: string }) {
  const exporting = useExporting()
  // Export to Excel reads this copy too: it is then laid out off the screen, since a hidden tile has no text to read.
  return (
    <div className="printable-area p-8 space-y-10 bg-white text-slate-900" style={exporting ? { display: 'block', position: 'fixed', left: -20000, top: 0, width: 1200 } : undefined}>
      <div className="text-center border-b border-slate-300 pb-4 mb-2">
        <h1 className="text-2xl font-bold">Investment Tax Report</h1>
        <p className="text-sm text-slate-500">Tax Year {year} · {scope} · Generated {new Date().toLocaleDateString()}</p>
      </div>
      <section>
        <h2 className="text-xl font-bold mb-3">Tax Report</h2>
        <TaxReturnSummary year={year} method={method} accountIds={accountIds} scope={scope} expandAll />
      </section>
      <section className="print-break-before">
        <h2 className="text-xl font-bold mb-3">Capital Gains</h2>
        <CapitalGainsReport year={year} method={method} setMethod={setMethod} forceExpandAll accountIds={accountIds} />
      </section>
      <section className="print-break-before">
        <h2 className="text-xl font-bold mb-3">Interest &amp; Dividend Income</h2>
        <DividendIncomeTaxTab year={year} forceExpandAll accountIds={accountIds} />
      </section>
      <section className="print-break-before">
        <h2 className="text-xl font-bold mb-3">Crypto</h2>
        <CryptoTaxReport year={year} method={method} forceExpandAll accountIds={accountIds} />
      </section>
      <section className="print-break-before">
        <h2 className="text-xl font-bold mb-3">Tax-Loss Harvesting</h2>
        <TaxLossHarvestingTab year={year} method={method} forceExpandAll accountIds={accountIds} />
      </section>
    </div>
  )
}

function TaxSection() {
  const [tab, setTab] = usePersist('tax_tab', 'Capital Gains')
  useEffect(() => { if (tab === 'Tax Return') setTab('Tax Report') }, [tab, setTab])   // the sub-tab's old name
  const [year, setYear] = usePersist('tax_year', new Date().getFullYear() - 1)
  const [method, setMethod] = useState<'WAC' | 'FIFO' | 'LIFO'>('FIFO')
  // Which accounts the tax figures cover (an Account Preset; undefined = every account). Its own remembered choice, so a preset left on elsewhere never trims a tax report unseen.
  const [accountIds, setAccountIds] = useState<number[] | undefined>(undefined)
  const [presetName] = usePersist<string>('preset_sel_inv_tax', 'Full Portfolio')
  const scope = accountIds === undefined ? 'All accounts' : `Account preset: ${presetName}`

  const handleExportPdf = () => {
    // The dark theme is applied via a `dark` class on <html>, layered on top of
    // light-mode-first Tailwind classes — temporarily dropping it is simpler
    // and more robust than fighting CSS specificity to force light colors back
    // on for print, and the report is meant to be read as a plain document
    // regardless of which theme the app happens to be in on screen.
    const wasDark = document.documentElement.classList.contains('dark')
    if (wasDark) document.documentElement.classList.remove('dark')
    const restore = () => {
      if (wasDark) document.documentElement.classList.add('dark')
      window.removeEventListener('afterprint', restore)
    }
    window.addEventListener('afterprint', restore)
    requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <label className="text-xs text-slate-500 font-medium">Tax Year</label>
        <Input type="number" className="w-24" value={year} onChange={e => setYear(Number(e.target.value))} />
        <Button size="sm" variant="secondary" className="ml-auto" onClick={handleExportPdf}>
          <Printer size={14} /> Export PDF (All Expanded)
        </Button>
      </div>
      <SubTabs tabs={['Tax Report', 'Capital Gains', 'Interest & Dividend Income', 'Crypto', 'Tax-Loss Harvesting']} active={tab} onChange={setTab} />
      <PortfolioPresetBar reportScope="net_worth" selectionKey="inv_tax" eligibleTypes={ALL_ACCOUNT_TYPES} onChange={setAccountIds} />
      {accountIds !== undefined && <p className="text-xs rounded-md border border-blue-200 bg-blue-50 text-blue-800 px-3 py-1.5">These tax figures cover only the accounts of <b>{presetName}</b> ({accountIds.length} account{accountIds.length === 1 ? '' : 's'}) — choose Full Portfolio for the whole return.</p>}
      {/* Both exports read the copy with every tab below, so the tab on screen is left alone */}
      <ExportingContext.Provider value={false}>
        <div data-no-export>
          {tab === 'Tax Report' && <TaxReturnSummary year={year} method={method} accountIds={accountIds} scope={scope} />}
          {tab === 'Capital Gains' && <CapitalGainsReport year={year} method={method} setMethod={setMethod} accountIds={accountIds} />}
          {(tab === 'Interest & Dividend Income' || tab === 'Dividend Income') && <DividendIncomeTaxTab year={year} accountIds={accountIds} />}
          {tab === 'Crypto' && <CryptoTaxReport year={year} method={method} accountIds={accountIds} />}
          {tab === 'Tax-Loss Harvesting' && <TaxLossHarvestingTab year={year} method={method} accountIds={accountIds} />}
        </div>
      </ExportingContext.Provider>
      <TaxPrintExport year={year} method={method} setMethod={setMethod} accountIds={accountIds} scope={scope} />
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 9. FINANCIAL PLANNING
// ════════════════════════════════════════════════════════════════════════════
interface GoalRow { goal_id: number; goal_name: string; target_amount: number; current_amount: number; target_date: string | null; progress_pct: number; notes: string | null }

const numOrNull = (s: string) => s === '' ? null : Number(s)

function GoalsTab() {
  const qc = useQueryClient()
  const { data = [], isLoading } = useQuery({ queryKey: ['goals'], queryFn: getGoals })
  const upsertMut = useMutation({ mutationFn: upsertGoal, onSuccess: () => qc.invalidateQueries({ queryKey: ['goals'] }) })
  const deleteMut = useMutation({ mutationFn: deleteGoal, onSuccess: () => qc.invalidateQueries({ queryKey: ['goals'] }) })

  const [editId, setEditId] = useState<number | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const emptyForm = { goal_name: '', target_amount: '', current_amount: '0', target_date: '', notes: '' }
  const [form, setForm] = useState(emptyForm)

  const goals = data as GoalRow[]

  const save = (goalId?: number) => {
    upsertMut.mutate({ ...(goalId ? { goal_id: goalId } : {}), goal_name: form.goal_name, target_amount: Number(form.target_amount), current_amount: Number(form.current_amount), target_date: form.target_date || null, notes: form.notes || null })
    setEditId(null); setShowAdd(false); setForm(emptyForm)
  }

  if (isLoading) return <div className="flex justify-center py-12"><Spinner /></div>

  return (
    <div className="space-y-4">
      <Button size="sm" onClick={() => { setShowAdd(true); setEditId(null); setForm(emptyForm) }} className="flex items-center gap-1">
        <Plus size={14} /> Add Goal
      </Button>

      {showAdd && (
        <div className="border border-blue-200 rounded-lg p-4 bg-blue-50 space-y-3">
          <p className="text-sm font-semibold text-blue-800">New Goal</p>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="text-xs text-slate-500">Name</label><Input value={form.goal_name} onChange={e => setForm(f => ({ ...f, goal_name: e.target.value }))} placeholder="e.g. Emergency Fund" /></div>
            <div><label className="text-xs text-slate-500">Target (€)</label><MoneyInput value={numOrNull(form.target_amount)} onChange={v => setForm(f => ({ ...f, target_amount: v == null ? '' : String(v) }))} /></div>
            <div><label className="text-xs text-slate-500">Current (€)</label><MoneyInput value={numOrNull(form.current_amount)} onChange={v => setForm(f => ({ ...f, current_amount: v == null ? '' : String(v) }))} /></div>
            <div><label className="text-xs text-slate-500">Target Date</label><Input type="date" value={form.target_date} onChange={e => setForm(f => ({ ...f, target_date: e.target.value }))} /></div>
            <div className="col-span-2"><label className="text-xs text-slate-500">Notes</label><Input value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></div>
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => save()}>Save</Button>
            <Button size="sm" variant="ghost" onClick={() => setShowAdd(false)}>Cancel</Button>
          </div>
        </div>
      )}

      <div className="space-y-3">
        {goals.map(g => {
          const remaining = g.target_amount - g.current_amount
          const isEdit = editId === g.goal_id
          return (
            <div key={g.goal_id} className="border border-slate-200 rounded-lg p-4">
              {isEdit ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div><label className="text-xs text-slate-500">Name</label><Input value={form.goal_name} onChange={e => setForm(f => ({ ...f, goal_name: e.target.value }))} /></div>
                    <div><label className="text-xs text-slate-500">Target (€)</label><MoneyInput value={numOrNull(form.target_amount)} onChange={v => setForm(f => ({ ...f, target_amount: v == null ? '' : String(v) }))} /></div>
                    <div><label className="text-xs text-slate-500">Current (€)</label><MoneyInput value={numOrNull(form.current_amount)} onChange={v => setForm(f => ({ ...f, current_amount: v == null ? '' : String(v) }))} /></div>
                    <div><label className="text-xs text-slate-500">Target Date</label><Input type="date" value={form.target_date} onChange={e => setForm(f => ({ ...f, target_date: e.target.value }))} /></div>
                    <div className="col-span-2"><label className="text-xs text-slate-500">Notes</label><Input value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></div>
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" onClick={() => save(g.goal_id)}>Save</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditId(null)}>Cancel</Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-slate-800">{g.goal_name}</h3>
                    <div className="flex items-center gap-2">
                      <button onClick={() => { setEditId(g.goal_id); setShowAdd(false); setForm({ goal_name: g.goal_name, target_amount: String(g.target_amount), current_amount: String(g.current_amount), target_date: g.target_date ?? '', notes: g.notes ?? '' }) }}
                        className="text-xs text-blue-600 hover:underline">Edit</button>
                      <button onClick={() => deleteMut.mutate(g.goal_id)} className="text-slate-400 hover:text-red-500"><Trash2 size={14} /></button>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="flex-1 h-2 bg-slate-200 rounded-full overflow-hidden">
                      <div className={`h-full rounded-full ${g.progress_pct >= 100 ? 'bg-green-500' : 'bg-blue-500'}`} style={{ width: `${Math.min(g.progress_pct, 100)}%` }} />
                    </div>
                    <span className="text-xs font-medium text-slate-600 tabular-nums">{g.progress_pct.toFixed(1)}%</span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                    <div><span className="text-slate-500">Current: </span><span className="font-medium">{fmtEur(g.current_amount)}</span></div>
                    <div><span className="text-slate-500">Target: </span><span className="font-medium">{fmtEur(g.target_amount)}</span></div>
                    <div><span className="text-slate-500">Remaining: </span><span className="font-medium text-amber-600">{fmtEur(remaining)}</span></div>
                    {g.target_date && <div className="col-span-2"><span className="text-slate-500">By: </span><span>{fmtDateOrMonth(g.target_date)}</span></div>}
                  </div>
                  {g.notes && <p className="text-xs text-slate-500 italic">{g.notes}</p>}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function FireCalculatorTab() {
  const { isDark } = useTheme()
  const [portfolio, setPortfolio] = useState(500000)
  const [monthlySavings, setMonthlySavings] = useState(2000)
  const [annualReturn, setAnnualReturn] = useState(7)
  const [annualExpenses, setAnnualExpenses] = useState(36000)
  const [swr, setSwr] = useState(4)

  const fireNumber = annualExpenses / (swr / 100)
  const progress = portfolio / fireNumber * 100
  const r = annualReturn / 100 / 12

  // Simulate months to FIRE
  const yearsToFire = useMemo(() => {
    if (portfolio >= fireNumber) return 0
    let val = portfolio; let months = 0
    while (val < fireNumber && months < 600) {
      val = val * (1 + r) + monthlySavings
      months++
    }
    return months < 600 ? months / 12 : null
  }, [portfolio, monthlySavings, r, fireNumber])

  // Projection chart (10 years)
  const projYears = Math.max(Math.ceil(yearsToFire ?? 30), 10)
  const chartX: string[] = []; const chartY: number[] = []
  let val = portfolio
  for (let m = 0; m <= projYears * 12; m++) {
    if (m % 6 === 0) { chartX.push(`Y${(m/12).toFixed(1)}`); chartY.push(val) }
    val = val * (1 + r) + monthlySavings
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        <div><label className="text-xs text-slate-500 block mb-1">Current Portfolio (€)</label><MoneyInput value={portfolio} onChange={v => setPortfolio(v ?? 0)} step={1000} /></div>
        <div><label className="text-xs text-slate-500 block mb-1">Monthly Savings (€)</label><MoneyInput value={monthlySavings} onChange={v => setMonthlySavings(v ?? 0)} step={100} /></div>
        <div><label className="text-xs text-slate-500 block mb-1">Annual Return (%)</label><Input type="number" value={annualReturn} onChange={e => setAnnualReturn(Number(e.target.value))} step="0.5" /></div>
        <div><label className="text-xs text-slate-500 block mb-1">Annual Expenses (€)</label><MoneyInput value={annualExpenses} onChange={v => setAnnualExpenses(v ?? 0)} step={500} /></div>
        <div><label className="text-xs text-slate-500 block mb-1">Withdrawal Rate (%)</label><Input type="number" value={swr} onChange={e => setSwr(Number(e.target.value))} step="0.25" /></div>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KpiCard label="FIRE Number" value={fmtEur(fireNumber)} color="text-purple-700" />
        <KpiCard label="Progress to FIRE" value={`${Math.min(progress, 100).toFixed(1)}%`} color={progress >= 100 ? 'text-green-700' : 'text-blue-700'} />
        <KpiCard label="Years to FIRE" value={yearsToFire != null ? yearsToFire.toFixed(1) : '>50'} color={yearsToFire != null && yearsToFire <= 10 ? 'text-green-700' : ''} />
        <KpiCard label="Monthly in Retirement" value={fmtEur(annualExpenses / 12)} />
      </div>
      <Plot
        data={[
          { x: chartX, y: chartY, name: 'Portfolio', type: 'scatter', mode: 'lines', fill: 'tozeroy', fillcolor: 'rgba(59,130,246,0.1)', line: { color: '#3b82f6', width: 2 } },
          { x: chartX, y: chartX.map(() => fireNumber), name: 'FIRE Number', type: 'scatter', mode: 'lines', line: { color: '#8b5cf6', width: 2, dash: 'dot' } },
        ]}
        layout={{ height: 320, margin: { t: 10, r: 10, b: 40, l: 80 }, yaxis: { tickformat: ',.0f', hoverformat: ',.2f', tickprefix: '€' }, legend: { orientation: 'h', y: -0.2 }, ...plotLayout(isDark) }}
        config={{ displayModeBar: false, responsive: true }} style={{ width: '100%' }} />
      <div>
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">SWR Sensitivity</p>
        <div className="overflow-x-auto">
        <table data-matrix className="text-xs border-collapse">
          <thead><tr className="bg-slate-50">{[3, 3.5, 4, 4.5, 5].map(s => <th key={s} className="px-3 py-1.5 border border-slate-200 text-center font-semibold">{s}% SWR</th>)}</tr></thead>
          <tbody><tr>{[3, 3.5, 4, 4.5, 5].map(s => <td key={s} className="px-3 py-1.5 border border-slate-200 text-center tabular-nums">{fmtEur(annualExpenses / (s / 100))}</td>)}</tr></tbody>
        </table>
        </div>
      </div>
    </div>
  )
}

// Payment periods per year for each of TxModal's PERIODICITIES values — shared
// vocabulary for a loan's Compounding Period and Payment Schedule, so a loan set
// up with (say) Semi-Annual compounding but Monthly payments computes correctly.
const PERIODS_PER_YEAR: Record<string, number> = {
  Daily: 365, Weekly: 52, 'Bi-Weekly': 26, Monthly: 12, 'Bi-Monthly': 6, Quarterly: 4, 'Semi-Annual': 2, Annual: 1,
}

// Converts a nominal annual rate under one compounding frequency into the
// effective rate for one payment period, via the standard effective-annual-rate
// bridge — this is what lets Compounding Period and Payment Schedule differ (a
// loan can compound monthly but be paid quarterly). When both are 'Monthly' (the
// default for manual entry and any account without these fields set) this
// reduces to exactly rate/100/12, the plain formula the calculator always used.
function periodRateFromAnnual(annualRatePct: number, compounding: string, paymentFreq: string): number {
  const m = PERIODS_PER_YEAR[compounding] ?? 12
  const n = PERIODS_PER_YEAR[paymentFreq] ?? 12
  const nominal = annualRatePct / 100
  const ear = Math.pow(1 + nominal / m, m) - 1
  return Math.pow(1 + ear, 1 / n) - 1
}

type AmortRow = { month: number; payment: number; principal: number; interest: number; balance: number }

// Builds a schedule, stopping as soon as the balance is paid off rather than
// padding out to termPeriods regardless — matters once extraPerPeriod/oneTime
// can pay a loan off early (the What-If tool), where continuing past payoff
// would otherwise drive the running balance negative and corrupt every later
// row's interest figure.
function buildAmortSchedule(
  principal: number, periodRate: number, termPeriods: number, payment: number,
  extraPerPeriod = 0, oneTime?: { atPeriod: number; amount: number },
): AmortRow[] {
  const rows: AmortRow[] = []
  let balance = principal
  for (let m = 1; m <= termPeriods && balance > 0.005; m++) {
    const int = balance * periodRate
    let prin = payment - int + extraPerPeriod
    if (oneTime && oneTime.atPeriod === m) prin += oneTime.amount
    if (prin > balance) prin = balance
    if (prin < 0) prin = 0
    balance -= prin
    rows.push({ month: m, payment: prin + int, principal: prin, interest: int, balance: Math.max(balance, 0) })
  }
  return rows
}

function LoanAmortizationTab() {
  const exporting = useExporting()
  const qc = useQueryClient()
  const [principal, setPrincipal] = useState(200000)
  const [rate, setRate] = useState(4.5)
  const [termMonths, setTermMonths] = useState(240)
  const [compoundingPeriod, setCompoundingPeriod] = useState('Monthly')
  const [paymentFrequency, setPaymentFrequency] = useState('Monthly')
  const [showAll, setShowAll] = useState(false)
  const [accountId, setAccountId] = useState('')

  // Shares the ['accounts'] query with other Reports tabs — same source Dashboard's
  // own account list is built from, so a Loan account's balance here matches what's
  // shown everywhere else (today's actual balance, future-dated transactions excluded).
  const { data: accounts = [] } = useQuery({ queryKey: ['accounts'], queryFn: () => getAccounts() })
  const loanAccounts = useMemo(() => (accounts as Row[]).filter(a => a.type === 'Loan' && a.is_active !== false), [accounts])
  const selectedAccount = loanAccounts.find(a => String(a.id) === accountId)

  // "Pay from" is any liquid account, same set as an investment account's Linked
  // (settlement) Account picker — Cash/Checking/Savings/Credit Card.
  const cashAccounts = useMemo(() => (accounts as Row[]).filter(a => LINKABLE_ACCOUNT_TYPES.includes(String(a.type ?? '')) && a.is_active !== false), [accounts])
  const { data: categories = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const interestCategories = useMemo(() => (categories as Row[]).filter(c => c.type === 'Interest'), [categories])
  const defaultInterestCategoryId = useMemo(() => {
    const named = interestCategories.find(c => /loan interest/i.test(String(c.full_path ?? '')))
    return String((named ?? interestCategories[0])?.id ?? '')
  }, [interestCategories])

  // Record-a-payment panel: which schedule row it's for (null = closed), and its
  // (fully editable) fields — a real payment rarely matches the schedule exactly
  // (rounding, a partial pre-payment), so every amount here can be overridden
  // before posting rather than being locked to the schedule's own numbers.
  const [payRow, setPayRow] = useState<{ month: number; principal: number; interest: number } | null>(null)
  const [payDate, setPayDate] = useState(todayLocal())
  const [payFromId, setPayFromId] = usePersist('loan_pay_from_account', '')
  const [payPrincipal, setPayPrincipal] = useState('')
  const [payInterest, setPayInterest] = useState('')
  const [payCategoryId, setPayCategoryId] = useState('')
  const [payMemo, setPayMemo] = useState('')
  const [paySaving, setPaySaving] = useState(false)
  const [payMsg, setPayMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const openPayRow = (row: { month: number; principal: number; interest: number }) => {
    setPayRow(row)
    setPayDate(todayLocal())
    setPayPrincipal(row.principal.toFixed(2))
    setPayInterest(row.interest.toFixed(2))
    setPayCategoryId(defaultInterestCategoryId)
    setPayMemo(selectedAccount ? `${String(selectedAccount.name)} payment` : '')
    setPayMsg(null)
  }

  const handlePostPayment = async () => {
    if (!selectedAccount || !payFromId) return
    const prin = parseFloat(payPrincipal) || 0
    const int = parseFloat(payInterest) || 0
    if (prin <= 0 && int <= 0) { setPayMsg({ ok: false, text: 'Enter a principal and/or interest amount.' }); return }
    if (int > 0 && !payCategoryId) { setPayMsg({ ok: false, text: 'Choose a category for the interest portion.' }); return }
    setPaySaving(true); setPayMsg(null)
    try {
      if (prin > 0) {
        await createTransfer({
          from_account_id: Number(payFromId),
          to_account_id: Number(selectedAccount.id),
          date: payDate,
          amount: prin,
          description: payMemo || null,
        })
      }
      if (int > 0) {
        await createTransaction({
          accounts_id: Number(payFromId),
          date: payDate,
          description: payMemo || null,
          total_amount: -int,
          payees_id: null,
          categories_id: Number(payCategoryId),
          memo: payMemo || null,
          cleared: false,
          reconciled: false,
          is_draft: false,
          accounts_id_target: null,
        })
      }
      qc.invalidateQueries({ queryKey: ['accounts'], exact: false })
      setPayMsg({ ok: true, text: `Posted — ${fmtEur(prin)} principal transfer, ${fmtEur(int)} interest expense.` })
      setPayRow(null)
    } catch (e: unknown) {
      setPayMsg({ ok: false, text: e instanceof Error ? e.message : 'Failed to post payment' })
    } finally {
      setPaySaving(false)
    }
  }

  // Prefills Loan Amount, (for a Fixed-rate loan) Annual Rate, Compounding Period,
  // and Payment Schedule from the account's own data — a loan's balance is stored
  // negative (debt reduces net worth, same convention as Credit Card), so it's
  // un-negated here. When Opening Date and Original Length are both set, Term is
  // also derived: total scheduled payments minus however many payment periods
  // have already elapsed since the opening date — i.e. "payments remaining from
  // today", not the loan's original full length. Any of these can still be
  // overridden by hand afterward.
  //
  // Loan Amount falls back to Original Balance when the account's real balance is
  // exactly 0 — Accounts_Balance is purely derived from real Transactions (same as
  // every account in Oikos), so a freshly set-up loan with no opening-balance
  // transaction recorded yet would otherwise always prefill to 0 despite Original
  // Balance being set, which is never a useful starting point for the calculator.
  const applyAccount = (id: string) => {
    setAccountId(id)
    const acc = loanAccounts.find(a => String(a.id) === id)
    if (!acc) return
    const liveBalance = Math.abs(Number(acc.balance ?? 0))
    setPrincipal(liveBalance > 0 ? liveBalance : Number(acc.loan_original_balance ?? 0))
    if (acc.loan_rate_type !== 'Variable' && acc.loan_interest_rate_pct != null) {
      setRate(Number(acc.loan_interest_rate_pct))
    }
    const compounding = String(acc.loan_compounding_period ?? 'Monthly')
    const freq = String(acc.loan_payment_frequency ?? 'Monthly')
    setCompoundingPeriod(compounding)
    setPaymentFrequency(freq)
    if (acc.loan_opening_date && acc.loan_original_length_value) {
      const unit = String(acc.loan_original_length_unit ?? 'Years')
      const lengthYears = unit === 'Years' ? Number(acc.loan_original_length_value)
        : unit === 'Months' ? Number(acc.loan_original_length_value) / 12
        : Number(acc.loan_original_length_value) / 52
      const n = PERIODS_PER_YEAR[freq] ?? 12
      const totalPayments = Math.round(lengthYears * n)
      const elapsedDays = (new Date(todayLocal()).getTime() - new Date(String(acc.loan_opening_date)).getTime()) / 86400000
      const elapsedPeriods = Math.max(0, Math.round(elapsedDays / (365.25 / n)))
      setTermMonths(Math.max(1, totalPayments - elapsedPeriods))
    }
  }

  const periodRate = periodRateFromAnnual(rate, compoundingPeriod, paymentFrequency)
  const payment = periodRate > 0
    ? principal * periodRate * Math.pow(1 + periodRate, termMonths) / (Math.pow(1 + periodRate, termMonths) - 1)
    : principal / termMonths

  const schedule = useMemo(() => buildAmortSchedule(principal, periodRate, termMonths, payment), [principal, periodRate, termMonths, payment])
  const totalInterest = schedule.reduce((s, r) => s + r.interest, 0)
  const totalPaid = principal + totalInterest
  const paymentsToPayoff = schedule.length
  const payoffDate = addPeriod(todayLocal(), paymentFrequency, paymentsToPayoff)
  const display = showAll || exporting ? schedule : schedule.slice(0, 24)

  // Principal-paid progress — only meaningful once Original Balance is set on the
  // account (otherwise there's no "original" to measure progress against).
  const originalBalance = selectedAccount?.loan_original_balance != null ? Number(selectedAccount.loan_original_balance) : null
  const currentBalanceAbs = selectedAccount ? Math.abs(Number(selectedAccount.balance ?? 0)) : null
  const paidPct = originalBalance && originalBalance > 0 && currentBalanceAbs != null
    ? Math.max(0, Math.min(100, ((originalBalance - currentBalanceAbs) / originalBalance) * 100))
    : null

  // Equity — Linked Asset Account's own balance minus what's still owed on the
  // loan. Only shown when a Linked Asset Account is actually set (Static Data →
  // Accounts → this Loan account's edit modal).
  const linkedAsset = selectedAccount?.loan_linked_asset_accounts_id != null
    ? (accounts as Row[]).find(a => String(a.id) === String(selectedAccount.loan_linked_asset_accounts_id))
    : null
  const linkedAssetValue = linkedAsset ? Number(linkedAsset.balance ?? 0) : null
  const equity = linkedAssetValue != null && currentBalanceAbs != null ? linkedAssetValue - currentBalanceAbs : null

  // What-If tool: either a constant extra amount added to every future payment's
  // principal, or a single lump-sum extra payment on a chosen date — recomputed
  // live (no separate "See Results" step) against the same schedule builder used
  // above, so "current" and "what-if" are always directly comparable.
  const [whatIfMode, setWhatIfMode] = useState<'extra' | 'onetime'>('extra')
  const [whatIfExtra, setWhatIfExtra] = useState('')
  const [whatIfLumpSum, setWhatIfLumpSum] = useState('')
  const [whatIfDate, setWhatIfDate] = useState(todayLocal())
  const whatIfSchedule = useMemo(() => {
    if (whatIfMode === 'extra') {
      const extra = parseFloat(whatIfExtra) || 0
      if (extra <= 0) return null
      return buildAmortSchedule(principal, periodRate, termMonths, payment, extra)
    }
    const lump = parseFloat(whatIfLumpSum) || 0
    if (lump <= 0) return null
    const n = PERIODS_PER_YEAR[paymentFrequency] ?? 12
    const daysOut = (new Date(whatIfDate).getTime() - new Date(todayLocal()).getTime()) / 86400000
    const atPeriod = Math.max(1, Math.round(daysOut / (365.25 / n)))
    return buildAmortSchedule(principal, periodRate, termMonths, payment, 0, { atPeriod, amount: lump })
  }, [whatIfMode, whatIfExtra, whatIfLumpSum, whatIfDate, principal, periodRate, termMonths, payment, paymentFrequency])
  const whatIfInterest = whatIfSchedule?.reduce((s, r) => s + r.interest, 0) ?? null
  const whatIfPayoffDate = whatIfSchedule ? addPeriod(todayLocal(), paymentFrequency, whatIfSchedule.length) : null

  return (
    <div className="space-y-4">
      <div>
        <label className="text-xs text-slate-500 block mb-1">Loan Account</label>
        <select className="w-full max-w-md rounded-md border border-slate-300 px-3 py-1.5 text-sm"
          value={accountId} onChange={e => applyAccount(e.target.value)}>
          <option value="">— Manual entry —</option>
          {loanAccounts.map(a => (
            <option key={String(a.id)} value={String(a.id)}>
              {String(a.name)}{a.loan_type ? ` — ${String(a.loan_type)}` : ''}
            </option>
          ))}
        </select>
        {selectedAccount && (
          <p className="mt-1.5 text-xs text-slate-500">
            {selectedAccount.loan_type ? `${String(selectedAccount.loan_type)} · ` : ''}
            {selectedAccount.loan_rate_type === 'Variable'
              ? (selectedAccount.loan_rate_index || selectedAccount.loan_rate_spread_pct != null)
                ? <>Variable rate: <b>{String(selectedAccount.loan_rate_index ?? '?')} + {selectedAccount.loan_rate_spread_pct != null ? fmtNum(Number(selectedAccount.loan_rate_spread_pct), 2) : '?'}%</b> — enter the current total rate below yourself, the index's live value isn't tracked here.</>
                : 'Variable rate (no index/spread set on the account) — enter the current rate below yourself.'
              : <>Loan Amount, Annual Rate, Compounding, Payment Schedule, and (when Opening Date + Original Length are
                  set) Term are pre-filled from this account{selectedAccount.currency !== 'EUR' ? ` (${String(selectedAccount.currency)}, no FX conversion)` : ''} — every field can still be overridden by hand.</>}
          </p>
        )}
      </div>
      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        <div><label className="text-xs text-slate-500 block mb-1">Loan Amount ({selectedAccount ? String(selectedAccount.currency ?? '€') : '€'})</label><MoneyInput value={principal} onChange={v => setPrincipal(v ?? 0)} step={1000} /></div>
        <div><label className="text-xs text-slate-500 block mb-1">Annual Rate (%)</label><Input type="number" value={rate} onChange={e => setRate(Number(e.target.value))} step="0.1" /></div>
        <div><label className="text-xs text-slate-500 block mb-1">Term (# payments)</label><Input type="number" value={termMonths} onChange={e => setTermMonths(Number(e.target.value))} /></div>
        <div>
          <label className="text-xs text-slate-500 block mb-1">Compounding Period</label>
          <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={compoundingPeriod} onChange={e => setCompoundingPeriod(e.target.value)}>
            {PERIODICITIES.filter(p => p !== 'Daily').map(p => <option key={p}>{p}</option>)}
          </select>
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1">Payment Schedule</label>
          <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={paymentFrequency} onChange={e => setPaymentFrequency(e.target.value)}>
            {PERIODICITIES.filter(p => p !== 'Daily').map(p => <option key={p}>{p}</option>)}
          </select>
        </div>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KpiCard label="Payment" value={fmtEur(payment)} color="text-blue-700" />
        <KpiCard label="Total Interest" value={fmtEur(totalInterest)} color="text-red-600" />
        <KpiCard label="Total Paid" value={fmtEur(totalPaid)} />
        <KpiCard label="Payoff Date" value={`${payoffDate.slice(0, 7)} (${paymentsToPayoff})`} />
      </div>

      {paidPct != null && (
        <div>
          <div className="flex justify-between text-xs text-slate-500 mb-1">
            <span>Principal Paid</span>
            <span>{fmtEur(originalBalance! - currentBalanceAbs!)} of {fmtEur(originalBalance!)} ({paidPct.toFixed(1)}%)</span>
          </div>
          <div className="h-2 rounded-full bg-slate-200 overflow-hidden">
            <div className="h-full bg-blue-600" style={{ width: `${paidPct}%` }} />
          </div>
        </div>
      )}

      {equity != null && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          <KpiCard label={`${String(linkedAsset?.name ?? 'Linked Asset')} Value`} value={fmtEur(linkedAssetValue!)} />
          <KpiCard label="Remaining Loan Balance" value={fmtEur(currentBalanceAbs!)} color="text-red-600" />
          <KpiCard label="Equity" value={fmtEur(equity)} color={equity >= 0 ? 'text-green-700' : 'text-red-600'} />
        </div>
      )}

      <Plot
        data={[
          {
            x: [todayLocal(), ...schedule.map(row => addPeriod(todayLocal(), paymentFrequency, row.month))],
            y: [principal, ...schedule.map(row => row.balance)],
            type: 'scatter', mode: 'lines', name: 'Current Schedule',
            line: { color: '#2563eb', width: 2 },
          },
          ...(whatIfSchedule ? [{
            x: [todayLocal(), ...whatIfSchedule.map(row => addPeriod(todayLocal(), paymentFrequency, row.month))],
            y: [principal, ...whatIfSchedule.map(row => row.balance)],
            type: 'scatter' as const, mode: 'lines' as const, name: 'What-If',
            line: { color: '#16a34a', width: 2, dash: 'dot' as const },
          }] : []),
        ]}
        layout={{
          height: 260,
          margin: { t: 10, r: 20, b: 40, l: 60 },
          yaxis: { title: `Balance (${selectedAccount ? String(selectedAccount.currency ?? '€') : '€'})`, tickformat: ',.0f', hoverformat: ',.2f' },
          legend: { orientation: 'h', y: -0.2 },
        }}
        config={{ displayModeBar: false, responsive: true }}
        style={{ width: '100%' }}
      />

      <div className="border border-slate-200 rounded-lg p-4 space-y-3">
        <p className="text-sm font-semibold text-slate-700">What If…</p>
        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input type="radio" name="whatIfMode" checked={whatIfMode === 'extra'} onChange={() => setWhatIfMode('extra')} />
            I paid an extra
            <MoneyInput className="w-28 h-7" value={numOrNull(whatIfExtra)} onChange={v => setWhatIfExtra(v == null ? '' : String(v))} />
            in principal per payment
          </label>
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input type="radio" name="whatIfMode" checked={whatIfMode === 'onetime'} onChange={() => setWhatIfMode('onetime')} />
            I made a one-time payment of
            <MoneyInput className="w-28 h-7" value={numOrNull(whatIfLumpSum)} onChange={v => setWhatIfLumpSum(v == null ? '' : String(v))} />
            on
            <Input type="date" className="w-40 h-7" value={whatIfDate} onChange={e => setWhatIfDate(e.target.value)} />
          </label>
        </div>
        {whatIfSchedule && whatIfInterest != null && whatIfPayoffDate && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-1">
            <KpiCard label="New Payoff Date" value={whatIfPayoffDate.slice(0, 7)} color="text-green-700" />
            <KpiCard label="Payments Saved" value={String(paymentsToPayoff - whatIfSchedule.length)} color="text-green-700" />
            <KpiCard label="Interest Saved" value={fmtEur(totalInterest - whatIfInterest)} color="text-green-700" />
          </div>
        )}
      </div>

      {payMsg && (
        <Notice level={payMsg.ok ? 'ok' : 'critical'}>{payMsg.text}</Notice>
      )}

      {payRow && selectedAccount && (
        <div className="border border-blue-200 bg-blue-50/40 rounded-lg p-4 space-y-3">
          <p className="text-sm font-semibold text-slate-700">Record Payment — Period {payRow.month}</p>
          <p className="text-xs text-slate-500">
            Posts a Transfer from Pay From → {String(selectedAccount.name)} for the Principal amount, and a
            separate Interest-category expense from Pay From for the Interest amount. Every amount below is
            editable — a real payment rarely matches the schedule exactly, and this also covers a partial
            pre-payment (just zero out Interest and adjust Principal).
          </p>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <label className="text-xs text-slate-500 block mb-1">Date</label>
              <Input type="date" value={payDate} onChange={e => setPayDate(e.target.value)} />
            </div>
            <div>
              <label className="text-xs text-slate-500 block mb-1">Pay From</label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={payFromId} onChange={e => setPayFromId(e.target.value)}>
                <option value="">— select —</option>
                {cashAccounts.map(a => <option key={String(a.id)} value={String(a.id)}>{String(a.name)}</option>)}
              </select>
            </div>
            <div>
              <label className="text-xs text-slate-500 block mb-1">Principal ({String(selectedAccount.currency ?? '€')})</label>
              <MoneyInput value={numOrNull(payPrincipal)} onChange={v => setPayPrincipal(v == null ? '' : String(v))} />
            </div>
            <div>
              <label className="text-xs text-slate-500 block mb-1">Interest ({String(selectedAccount.currency ?? '€')})</label>
              <MoneyInput value={numOrNull(payInterest)} onChange={v => setPayInterest(v == null ? '' : String(v))} />
            </div>
            <div className="col-span-2">
              <label className="text-xs text-slate-500 block mb-1">Interest Category</label>
              <select className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm" value={payCategoryId} onChange={e => setPayCategoryId(e.target.value)}>
                <option value="">— select —</option>
                {(categories as Row[]).map(c => <option key={String(c.id)} value={String(c.id)}>{String(c.full_path)}</option>)}
              </select>
            </div>
            <div className="col-span-2">
              <label className="text-xs text-slate-500 block mb-1">Memo</label>
              <Input value={payMemo} onChange={e => setPayMemo(e.target.value)} />
            </div>
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={handlePostPayment} disabled={paySaving || !payFromId}>
              {paySaving ? 'Posting…' : 'Post Payment'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setPayRow(null)} disabled={paySaving}>Cancel</Button>
          </div>
        </div>
      )}

      <WithCopy>
      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)] text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10"><tr className="bg-slate-50">
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Period</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Payment</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Principal</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Interest</th>
            <th className="text-right px-2 py-1.5 border-b border-slate-200 font-semibold">Balance</th>
            {selectedAccount && <th className="px-2 py-1.5 border-b border-slate-200 font-semibold"></th>}
          </tr></thead>
          <tbody>
            {display.map(row => (
              <tr key={row.month} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-2 py-1.5 text-right text-slate-500">{row.month}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{fmtEur(row.payment)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-green-700">{fmtEur(row.principal)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-red-600">{fmtEur(row.interest)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums font-medium">{fmtEur(row.balance)}</td>
                {selectedAccount && (
                  <td className="px-2 py-1.5 text-right">
                    <button onClick={() => openPayRow(row)} className="text-xs text-blue-600 hover:underline">Record</button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {schedule.length > 24 && (
          <button onClick={() => setShowAll(!showAll)} className="mt-2 text-xs text-blue-600 hover:underline">
            {showAll ? 'Show less' : `Show all ${schedule.length} payments`}
          </button>
        )}
      </div>
      </WithCopy>
    </div>
  )
}

function PlanningSection() {
  const [tab, setTab] = usePersist('planning_tab', 'Retirement Planner')
  return (
    <div>
      <SubTabs tabs={['Retirement Planner', 'Goals', 'FIRE Calculator', 'Loan Amortization', 'Debt Plan']} active={tab} onChange={setTab} />
      {tab === 'Retirement Planner' && <RetirementPlanner renderPresetBar={onChange => <PortfolioPresetBar reportScope="net_worth" selectionKey="retirement" eligibleTypes={ALL_ACCOUNT_TYPES} onChange={onChange} />} />}
      {tab === 'Goals' && <GoalsTab />}
      {tab === 'FIRE Calculator' && <FireCalculatorTab />}
      {tab === 'Loan Amortization' && <LoanAmortizationTab />}
      {tab === 'Debt Plan' && <DebtPlan />}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// CUSTOM REPORTS
// ════════════════════════════════════════════════════════════════════════════

type CRConfig = {
  date_range_type?: string
  date_from?: string
  date_to?: string
  date_from_is_today?: boolean
  date_to_is_today?: boolean
  column_grouping?: string
  acct_mode?: 'all' | 'selected'
  account_ids?: number[]
  cat_mode?: 'all' | 'selected'
  category_ids?: number[]
  payee_mode?: 'all' | 'selected'
  payee_names?: string[]
  sec_mode?: 'all' | 'selected'
  security_ids?: number[]
  include_transfers?: boolean
  use_account_currency?: boolean
}

type CRPreset = { preset_id: number; preset_name: string; config: CRConfig }
type CRFilterData = {
  accounts: { accounts_id: number; accounts_name: string }[]
  categories: { categories_id: number; full_path: string; categories_type: string }[]
  payees: { payees_id: number; payees_name: string }[]
  securities: { securities_id: number; securities_name: string }[]
}

const DR_OPTIONS = ['Year to Date', 'Last Year', 'Last 12 Months', 'Last 24 Months', 'All Time', 'Custom']

function drDates(type: string): { dateFrom: string; dateTo: string } {
  const now = new Date()
  const fmt = (d: Date) => toLocalISODate(d)
  const y = now.getFullYear()
  if (type === 'Year to Date') return { dateFrom: `${y}-01-01`, dateTo: fmt(now) }
  if (type === 'Last Year')    return { dateFrom: `${y - 1}-01-01`, dateTo: `${y - 1}-12-31` }
  if (type === 'Last 12 Months') { const d = new Date(now); d.setFullYear(d.getFullYear() - 1); return { dateFrom: fmt(d), dateTo: fmt(now) } }
  if (type === 'Last 24 Months') { const d = new Date(now); d.setFullYear(d.getFullYear() - 2); return { dateFrom: fmt(d), dateTo: fmt(now) } }
  if (type === 'All Time') return { dateFrom: '2000-01-01', dateTo: fmt(now) }
  return { dateFrom: `${y}-01-01`, dateTo: fmt(now) }
}

function FilterSection({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true)
  return (
    <div className="border border-slate-200 rounded-lg">
      <button type="button" onClick={() => setOpen(o => !o)}
        className="w-full flex items-center gap-2 px-4 py-3 bg-slate-50 hover:bg-slate-100 text-sm font-medium text-slate-700 text-left rounded-lg">
        <span className="text-slate-400 text-xs">{open ? '▼' : '▶'}</span>
        {title}
      </button>
      {open && <div className="px-4 py-3 border-t border-slate-100">{children}</div>}
    </div>
  )
}

function MultiSelect({ label, options, selected, onChange, placeholder }: {
  label: string; options: string[]; selected: string[]
  onChange: (v: string[]) => void; placeholder?: string
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const ref = React.useRef<HTMLDivElement>(null)

  const filtered = search.trim()
    ? options.filter(o => o.toLowerCase().includes(search.toLowerCase()))
    : options

  const toggle = (v: string) => onChange(selected.includes(v) ? selected.filter(x => x !== v) : [...selected, v])

  // Close on outside click
  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => { setOpen(o => !o); setSearch('') }}
        className="w-full text-left border border-slate-200 rounded px-3 py-2 text-sm bg-white hover:border-slate-400 flex items-center justify-between"
      >
        <span className="truncate text-slate-600">
          {selected.length === 0 ? (placeholder ?? `All ${label}`) : `${selected.length} selected`}
        </span>
        <span className="text-slate-400 ml-2">▾</span>
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-slate-200 rounded shadow-lg flex flex-col" style={{ maxHeight: 280 }}>
          {/* Search box */}
          <div className="p-2 border-b border-slate-100 flex-shrink-0">
            <input
              autoFocus
              type="text"
              placeholder={`Search ${label}…`}
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="w-full border border-slate-200 rounded px-2 py-1.5 text-sm outline-none focus:border-blue-400"
              onClick={e => e.stopPropagation()}
            />
          </div>
          {/* Select all / none row */}
          <div className="flex items-center gap-3 px-3 py-1.5 border-b border-slate-100 flex-shrink-0">
            <button type="button" className="text-xs text-blue-600 hover:underline"
              onClick={() => onChange(options)}>All</button>
            <button type="button" className="text-xs text-slate-500 hover:underline"
              onClick={() => onChange([])}>None</button>
            {search && filtered.length > 0 && (
              <button type="button" className="text-xs text-slate-500 hover:underline ml-auto"
                onClick={() => onChange([...new Set([...selected, ...filtered])])}>
                + select {filtered.length} shown
              </button>
            )}
          </div>
          {/* Options list */}
          <div className="overflow-y-auto flex-1">
            {filtered.length === 0 && <div className="px-3 py-2 text-sm text-slate-400">No matches</div>}
            {filtered.map(o => (
              <label key={o} className="flex items-center gap-2 px-3 py-1.5 hover:bg-slate-50 cursor-pointer text-sm">
                <input type="checkbox" className="accent-blue-600 flex-shrink-0" checked={selected.includes(o)} onChange={() => toggle(o)} />
                <span className="truncate" title={o}>{o}</span>
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function CustomReportsSection() {
  const today = todayLocal()

  // Filter data
  const { data: filterData } = useQuery<CRFilterData>({
    queryKey: ['cr-filter-data'], queryFn: getCustomReportFilterData, staleTime: 300_000,
  })
  const { data: presets = [], refetch: refetchPresets } = useQuery<CRPreset[]>({
    queryKey: ['cr-presets'], queryFn: getCustomReportPresets,
  })

  // Preset selection
  const [selPreset, setSelPreset] = useState<string>('(New Report)')
  const [presetName, setPresetName] = useState('')

  // Config state
  const [drType, setDrType] = useState('Last 12 Months')
  const [customFrom, setCustomFrom] = useState(today)
  const [customTo, setCustomTo] = useState(today)
  const [fromIsToday, setFromIsToday] = useState(false)
  const [toIsToday, setToIsToday] = useState(false)
  const [grouping, setGrouping] = useState('month')
  const [acctMode, setAcctMode] = useState<'all' | 'selected'>('all')
  const [acctIds, setAcctIds] = useState<number[]>([])
  const [catMode, setCatMode] = useState<'all' | 'selected'>('all')
  const [catIds, setCatIds] = useState<number[]>([])
  const [payeeMode, setPayeeMode] = useState<'all' | 'selected'>('all')
  const [payeeNames, setPayeeNames] = useState<string[]>([])
  const [secMode, setSecMode] = useState<'all' | 'selected'>('all')
  const [secIds, setSecIds] = useState<number[]>([])
  const [includeTransfers, setIncludeTransfers] = useState(false)
  const [useAcctCcy, setUseAcctCcy] = useState(false)

  // Result state
  const [result, setResult] = useState<Row[] | null>(null)
  const [resultParams, setResultParams] = useState<Record<string, unknown>>({})
  const [running, setRunning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState(false)

  // Drill-down state
  const [ddCategory, setDdCategory] = useState('— All —')
  const [ddPeriod, setDdPeriod] = useState('— All Periods —')
  const [ddResult, setDdResult] = useState<Row[] | null>(null)
  const [ddRunning, setDdRunning] = useState(false)
  const { ref: ddScrollRef, onScroll: ddScrollSave } = useScrollRestore<HTMLDivElement>('custom-reports-drilldown', ddResult !== null)

  const accounts   = filterData?.accounts ?? []
  const categories = filterData?.categories ?? []
  const payees     = filterData?.payees ?? []
  const securities = filterData?.securities ?? []

  function loadPreset(name: string) {
    setSelPreset(name)
    setPresetName(name === '(New Report)' ? '' : name)
    setDeleteConfirm(false)
    if (name === '(New Report)') return
    const p = presets.find(p => p.preset_name === name)
    if (!p) return
    const c = p.config
    setDrType(c.date_range_type ?? 'Last 12 Months')
    setCustomFrom(c.date_from ?? today)
    setCustomTo(c.date_to ?? today)
    setGrouping(c.column_grouping ?? 'month')
    const loadedAcctIds = c.account_ids ?? []
    const loadedCatIds  = c.category_ids ?? []
    const loadedPayees  = c.payee_names ?? []
    const loadedSecIds  = c.security_ids ?? []
    setAcctMode(c.acct_mode ?? (loadedAcctIds.length > 0 ? 'selected' : 'all'))
    setAcctIds(loadedAcctIds)
    setCatMode(c.cat_mode ?? (loadedCatIds.length > 0 ? 'selected' : 'all'))
    setCatIds(loadedCatIds)
    setPayeeMode(c.payee_mode ?? (loadedPayees.length > 0 ? 'selected' : 'all'))
    setPayeeNames(loadedPayees)
    setSecMode(c.sec_mode ?? (loadedSecIds.length > 0 ? 'selected' : 'all'))
    setSecIds(loadedSecIds)
    setFromIsToday(c.date_from_is_today ?? false)
    setToIsToday(c.date_to_is_today ?? false)
    setIncludeTransfers(c.include_transfers ?? false)
    setUseAcctCcy(c.use_account_currency ?? false)
    setResult(null); setDdResult(null)
  }

  const { dateFrom, dateTo } = drType === 'Custom'
    ? { dateFrom: fromIsToday ? today : customFrom, dateTo: toIsToday ? today : customTo }
    : drDates(drType)

  async function handleSave() {
    const name = presetName.trim()
    if (!name || name === '(New Report)') return
    setSaving(true)
    try {
      await saveCustomReportPreset(name, {
        date_range_type: drType, date_from: customFrom, date_to: customTo,
        date_from_is_today: fromIsToday, date_to_is_today: toIsToday,
        column_grouping: grouping,
        acct_mode: acctMode, account_ids: acctIds,
        cat_mode: catMode, category_ids: catIds,
        payee_mode: payeeMode, payee_names: payeeNames,
        sec_mode: secMode, security_ids: secIds,
        include_transfers: includeTransfers, use_account_currency: useAcctCcy,
      })
      await refetchPresets()
      setSelPreset(name)
    } finally { setSaving(false) }
  }

  async function handleDelete() {
    const p = presets.find(p => p.preset_name === selPreset)
    if (!p) return
    await deleteCustomReportPreset(p.preset_id)
    await refetchPresets()
    loadPreset('(New Report)')
  }

  const investmentMode = catMode === 'selected' && catIds.length === 0

  async function handleRun() {
    setRunning(true); setResult(null); setDdResult(null)
    try {
      const effAcctIds  = acctMode  === 'selected' ? (acctIds.length  ? acctIds   : null) : null
      const effCatIds   = catMode   === 'selected' ? (catIds.length   ? catIds    : null) : null
      const effPayees   = payeeMode === 'selected' ? (payeeNames.length ? payeeNames : null) : null
      const effSecIds   = secMode   === 'selected' ? (secIds.length   ? secIds    : null) : null
      const rows = await runCustomReport({
        date_from: dateFrom, date_to: dateTo, grouping,
        account_ids: effAcctIds, category_ids: effCatIds,
        payee_names: effPayees, security_ids: effSecIds,
        include_transfers: includeTransfers,
        use_account_currency: useAcctCcy,
        investment_mode: investmentMode,
      })
      setResult(rows)
      setResultParams({
        date_from: dateFrom, date_to: dateTo, grouping,
        account_ids: effAcctIds, category_ids: effCatIds,
        payee_names: effPayees, security_ids: effSecIds,
        include_transfers: includeTransfers,
        use_account_currency: useAcctCcy,
        investment_mode: investmentMode,
      })
      setDdCategory('— All —'); setDdPeriod('— All Periods —')
    } finally { setRunning(false) }
  }

  // Derived pivot data
  const periods = useMemo(() => {
    if (!result) return []
    const seen = new Map<string, string>()
    result.forEach(r => seen.set(String(r.period_order ?? r.period), String(r.period)))
    return [...seen.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(e => e[1])
  }, [result])

  const categories_in_result = useMemo(() => {
    if (!result) return []
    return [...new Set(result.map(r => String(r.category)))].sort()
  }, [result])

  const pivot = useMemo(() => {
    if (!result || periods.length === 0) return {}
    const map: Record<string, Record<string, number>> = {}
    result.forEach(r => {
      const cat = String(r.category)
      const per = String(r.period)
      if (!map[cat]) map[cat] = {}
      map[cat][per] = (map[cat][per] ?? 0) + Number(r.amount_eur ?? 0)
    })
    return map
  }, [result, periods])

  const periodTotals = useMemo(() => {
    const t: Record<string, number> = {}
    periods.forEach(p => { t[p] = categories_in_result.reduce((s, c) => s + (pivot[c]?.[p] ?? 0), 0) })
    return t
  }, [pivot, periods, categories_in_result])

  const grandTotal = useMemo(() => Object.values(periodTotals).reduce((s, v) => s + v, 0), [periodTotals])

  function periodDates(period: string): { from: string; to: string } {
    const grp = String(resultParams.grouping ?? 'month')
    if (grp === 'year') {
      return { from: `${period}-01-01`, to: `${period}-12-31` }
    } else if (grp === 'quarter') {
      const [yr, q] = period.split(' Q')
      const qNum = parseInt(q)
      const mStart = (qNum - 1) * 3 + 1
      const mEnd = mStart + 2
      const lastDay = new Date(parseInt(yr), mEnd, 0).getDate()
      return { from: `${yr}-${String(mStart).padStart(2, '0')}-01`, to: `${yr}-${String(mEnd).padStart(2, '0')}-${lastDay}` }
    } else {
      const lastDay = new Date(parseInt(period.slice(0, 4)), parseInt(period.slice(5, 7)), 0).getDate()
      return { from: `${period}-01`, to: `${period}-${lastDay}` }
    }
  }

  async function handleDrillDown() {
    setDdRunning(true); setDdResult(null)
    try {
      const ddDates = ddPeriod === '— All Periods —'
        ? { date_from: resultParams.date_from, date_to: resultParams.date_to }
        : (() => { const p = periodDates(ddPeriod); return { date_from: p.from, date_to: p.to } })()
      const base = {
        date_from: ddDates.date_from,
        date_to: ddDates.date_to,
        account_ids: resultParams.account_ids,
        use_account_currency: resultParams.use_account_currency,
      }
      if (resultParams.investment_mode) {
        const rows = await runCustomReportInvestmentDrillDown({
          ...base, security_name: ddCategory === '— All —' ? null : ddCategory,
        })
        setDdResult(rows)
      } else {
        const rows = await runCustomReportDrillDown({
          ...base,
          category_path: ddCategory === '— All —' ? null : ddCategory,
          category_ids: resultParams.category_ids,
          payee_names: resultParams.payee_names,
          security_ids: resultParams.security_ids,
          include_transfers: resultParams.include_transfers,
        })
        setDdResult(rows)
      }
    } finally { setDdRunning(false) }
  }

  const grpLabel = grouping === 'year' ? 'Year' : grouping === 'quarter' ? 'Quarter' : 'Month'
  const catLabel = investmentMode ? 'Securities' : 'Categories'

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-slate-800">Custom Reports</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Build a spending report for any date range, accounts, categories, and payees. Save configurations as named presets.
        </p>
      </div>

      {/* Preset bar */}
      <div className="flex gap-2 items-end flex-wrap">
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs text-slate-500 mb-1">Preset</label>
          <select className="w-full border border-slate-200 rounded px-3 py-2 text-sm bg-white"
            value={selPreset} onChange={e => loadPreset(e.target.value)}>
            <option>(New Report)</option>
            {[...presets].sort((a, b) => a.preset_name.localeCompare(b.preset_name)).map(p => (
              <option key={p.preset_id}>{p.preset_name}</option>
            ))}
          </select>
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs text-slate-500 mb-1">Name</label>
          <Input placeholder="Preset name to save as…" value={presetName}
            onChange={e => setPresetName(e.target.value)} className="text-sm" />
        </div>
        <Button onClick={handleSave} disabled={saving || !presetName.trim()} className="self-end">
          {saving ? 'Saving…' : '💾 Save'}
        </Button>
        {selPreset !== '(New Report)' && !deleteConfirm && (
          <Button variant="destructive" onClick={() => setDeleteConfirm(true)} className="self-end">
            🗑️ Delete
          </Button>
        )}
        {deleteConfirm && (
          <div className="flex items-center gap-2 self-end">
            <span className="text-sm text-red-600">Delete "{selPreset}"?</span>
            <Button variant="destructive" onClick={() => { handleDelete(); setDeleteConfirm(false) }}>Yes</Button>
            <Button variant="secondary" onClick={() => setDeleteConfirm(false)}>Cancel</Button>
          </div>
        )}
      </div>

      {/* Date range + grouping */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div>
          <label className="block text-xs text-slate-500 mb-1">Date Range</label>
          <select className="w-full border border-slate-200 rounded px-3 py-2 text-sm bg-white"
            value={drType} onChange={e => setDrType(e.target.value)}>
            {DR_OPTIONS.map(o => <option key={o}>{o}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-slate-500 mb-1">Column Grouping</label>
          <select className="w-full border border-slate-200 rounded px-3 py-2 text-sm bg-white"
            value={grouping} onChange={e => setGrouping(e.target.value)}>
            <option value="year">Year</option>
            <option value="quarter">Quarter</option>
            <option value="month">Month</option>
          </select>
        </div>
        {drType === 'Custom' && (
          <>
            <div>
              <label className="flex items-center gap-1.5 text-xs text-slate-500 mb-1 cursor-pointer">
                <input type="checkbox" className="accent-blue-600" checked={fromIsToday}
                  onChange={e => setFromIsToday(e.target.checked)} />
                Use today
                <Tooltip text="When saved, this preset will always use today's date as the From date.">
                  <span className="text-slate-400 cursor-default">ⓘ</span>
                </Tooltip>
              </label>
              <div>
                <div className="block text-xs text-slate-500 mb-1">From</div>
                <Input type="date" value={fromIsToday ? today : customFrom}
                  disabled={fromIsToday}
                  onChange={e => setCustomFrom(e.target.value)} className="text-sm" />
              </div>
            </div>
            <div>
              <label className="flex items-center gap-1.5 text-xs text-slate-500 mb-1 cursor-pointer">
                <input type="checkbox" className="accent-blue-600" checked={toIsToday}
                  onChange={e => setToIsToday(e.target.checked)} />
                Use today
                <Tooltip text="When saved, this preset will always use today's date as the To date.">
                  <span className="text-slate-400 cursor-default">ⓘ</span>
                </Tooltip>
              </label>
              <div>
                <div className="block text-xs text-slate-500 mb-1">To</div>
                <Input type="date" value={toIsToday ? today : customTo}
                  disabled={toIsToday}
                  onChange={e => setCustomTo(e.target.value)} className="text-sm" />
              </div>
            </div>
          </>
        )}
      </div>

      {/* Filters */}
      <div className="space-y-3">
        {/* Accounts */}
        <FilterSection title="🏦 Accounts">
          <div className="text-xs text-slate-500 mb-2">Accounts to include</div>
          <div className="flex gap-4 mb-3">
            {(['all', 'selected'] as const).map(m => (
              <label key={m} className="flex items-center gap-1.5 text-sm cursor-pointer">
                <input type="radio" className="accent-blue-600" checked={acctMode === m}
                  onChange={() => { setAcctMode(m); if (m === 'all') setAcctIds([]) }} />
                {m === 'all' ? 'All Accounts' : 'Selected Accounts'}
              </label>
            ))}
          </div>
          {acctMode === 'selected' && (
            <MultiSelect label="Accounts"
              options={accounts.map(a => a.accounts_name)}
              selected={accounts.filter(a => acctIds.includes(a.accounts_id)).map(a => a.accounts_name)}
              onChange={names => setAcctIds(names.map(n => accounts.find(a => a.accounts_name === n)!.accounts_id))}
            />
          )}
        </FilterSection>

        {/* Categories */}
        <FilterSection title="🏷️ Categories">
          <div className="text-xs text-slate-500 mb-2">Categories to include</div>
          <div className="flex gap-4 mb-3">
            {(['all', 'selected'] as const).map(m => (
              <label key={m} className="flex items-center gap-1.5 text-sm cursor-pointer">
                <input type="radio" className="accent-blue-600" checked={catMode === m}
                  onChange={() => { setCatMode(m); if (m === 'all') setCatIds([]) }} />
                {m === 'all' ? 'All Expense Categories' : 'Selected Categories'}
              </label>
            ))}
          </div>
          {catMode === 'selected' && (
            <>
              <p className="text-xs text-slate-400 mb-1">Selecting a parent category includes all its sub-categories.</p>
              <MultiSelect label="Categories"
                options={categories.map(c => c.full_path)}
                selected={categories.filter(c => catIds.includes(c.categories_id)).map(c => c.full_path)}
                onChange={paths => setCatIds(paths.map(p => categories.find(c => c.full_path === p)!.categories_id))}
              />
            </>
          )}
        </FilterSection>

        {/* Payees */}
        <FilterSection title="👤 Payees">
          <div className="text-xs text-slate-500 mb-2">Payees to include</div>
          <div className="flex gap-4 mb-3">
            {(['all', 'selected'] as const).map(m => (
              <label key={m} className="flex items-center gap-1.5 text-sm cursor-pointer">
                <input type="radio" className="accent-blue-600" checked={payeeMode === m}
                  onChange={() => { setPayeeMode(m); if (m === 'all') setPayeeNames([]) }} />
                {m === 'all' ? 'All Payees' : 'Selected Payees'}
              </label>
            ))}
          </div>
          {payeeMode === 'selected' && (
            <MultiSelect label="Payees"
              options={payees.map(p => p.payees_name)}
              selected={payeeNames}
              onChange={setPayeeNames}
            />
          )}
        </FilterSection>

        {/* Securities */}
        <FilterSection title="📈 Securities">
          <p className="text-xs text-slate-400 mb-2">
            Filter to transactions linked to specific securities (e.g. dividend income, interest, or fees). Leave empty to include all.
            Select "Selected Categories" with no categories chosen to switch to investment cashflow mode.
          </p>
          <div className="text-xs text-slate-500 mb-2">Securities to include</div>
          <div className="flex gap-4 mb-3">
            {(['all', 'selected'] as const).map(m => (
              <label key={m} className="flex items-center gap-1.5 text-sm cursor-pointer">
                <input type="radio" className="accent-blue-600" checked={secMode === m}
                  onChange={() => { setSecMode(m); if (m === 'all') setSecIds([]) }} />
                {m === 'all' ? 'All Securities' : 'Selected Securities'}
              </label>
            ))}
          </div>
          {secMode === 'selected' && (
            <MultiSelect label="Securities"
              options={securities.map(s => s.securities_name)}
              selected={securities.filter(s => secIds.includes(s.securities_id)).map(s => s.securities_name)}
              onChange={names => setSecIds(names.map(n => securities.find(s => s.securities_name === n)!.securities_id))}
            />
          )}
        </FilterSection>
      </div>

      {/* Additional options */}
      <div className="flex gap-6">
        <label className="flex items-center gap-2 text-sm cursor-pointer">
          <input type="checkbox" className="accent-blue-600" checked={includeTransfers}
            onChange={e => setIncludeTransfers(e.target.checked)} />
          Include transfer transactions
        </label>
        <label className="flex items-center gap-2 text-sm cursor-pointer">
          <input type="checkbox" className="accent-blue-600" checked={useAcctCcy}
            onChange={e => setUseAcctCcy(e.target.checked)} />
          Use account native currency (no EUR conversion)
        </label>
      </div>

      {investmentMode && (
        <div className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded px-3 py-2">
          Investment mode: "Selected Categories" chosen with no categories picked — report will show investment cashflows grouped by security.
          {secMode === 'selected' && secIds.length > 0 && ` Filtered to ${secIds.length} selected securit${secIds.length === 1 ? 'y' : 'ies'}.`}
        </div>
      )}

      {/* Run button */}
      <div>
        <Button onClick={handleRun} disabled={running} className="px-6">
          {running ? <><Spinner size={14} /> Running…</> : '▶ Run Report'}
        </Button>
      </div>

      {/* Results */}
      {result !== null && (
        result.length === 0
          ? <div className="text-sm text-slate-400 py-4">No data found for the selected filters and date range.</div>
          : (
            <div className="space-y-6">
              {/* KPIs */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs text-slate-500 uppercase tracking-wide">Grand Total</div>
                  <div className={`text-2xl font-bold mt-1 ${grandTotal >= 0 ? 'text-slate-800' : 'text-red-600'}`}>{fmtEur(grandTotal)}</div>
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs text-slate-500 uppercase tracking-wide">Periods</div>
                  <div className="text-2xl font-bold mt-1 text-slate-800">{periods.length}</div>
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs text-slate-500 uppercase tracking-wide">{catLabel}</div>
                  <div className="text-2xl font-bold mt-1 text-slate-800">{categories_in_result.length}</div>
                </div>
              </div>

              {/* Bar chart */}
              <Plot
                data={[{
                  type: 'bar', x: periods, y: periods.map(p => periodTotals[p] ?? 0),
                  text: periods.map(p => fmtEur(periodTotals[p] ?? 0)),
                  textposition: 'outside',
                  marker: { color: periods.map(p => (periodTotals[p] ?? 0) >= 0 ? '#3b82f6' : '#ef4444') },
                }]}
                layout={{
                  title: { text: `Total ${investmentMode ? 'Cashflow' : 'Spending'} by ${grpLabel}`, font: { size: 14 } },
                  margin: { l: 60, r: 20, t: 40, b: 60 }, height: 280,
                  paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
                  yaxis: { tickformat: ',.0f', tickprefix: '€' },
                }}
                config={{ displayModeBar: false }}
                style={{ width: '100%' }}
              />

              {/* Pivot table */}
              <div>
                <h3 className="text-sm font-semibold text-slate-700 mb-2">{investmentMode ? 'Cashflow by Security' : 'Spending by Category'}</h3>
                <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-300px)]">
                  <table data-matrix className="w-full text-sm border-collapse">
                    <thead className="sticky top-0 z-10 bg-white">
                      <tr className="border-b-2 border-slate-200">
                        <th className="text-left px-3 py-2 text-xs text-slate-500 uppercase tracking-wide font-medium sticky left-0 bg-white">{catLabel}</th>
                        {periods.map(p => <th key={p} className="text-right px-3 py-2 text-xs text-slate-500 uppercase tracking-wide font-medium whitespace-nowrap">{p}</th>)}
                        <th className="text-right px-3 py-2 text-xs text-slate-500 uppercase tracking-wide font-medium">TOTAL</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {categories_in_result.map(cat => {
                        const rowTotal = periods.reduce((s, p) => s + (pivot[cat]?.[p] ?? 0), 0)
                        return (
                          <tr key={cat} className="hover:bg-slate-50">
                            <td className="px-3 py-1.5 text-slate-700 sticky left-0 bg-white max-w-[300px] truncate" title={cat}>{cat}</td>
                            {periods.map(p => {
                              const v = pivot[cat]?.[p] ?? 0
                              return <td key={p} className={`px-3 py-1.5 text-right tabular-nums whitespace-nowrap ${v < 0 ? 'text-red-600' : ''}`}>{v !== 0 ? fmtEur(v) : '—'}</td>
                            })}
                            <td className={`px-3 py-1.5 text-right tabular-nums whitespace-nowrap font-medium ${rowTotal < 0 ? 'text-red-600' : ''}`}>{fmtEur(rowTotal)}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-slate-200 font-semibold bg-slate-50">
                        <td className="px-3 py-2 sticky left-0 bg-slate-50">TOTAL</td>
                        {periods.map(p => <td key={p} className={`px-3 py-2 text-right tabular-nums whitespace-nowrap ${(periodTotals[p] ?? 0) < 0 ? 'text-red-600' : ''}`}>{fmtEur(periodTotals[p] ?? 0)}</td>)}
                        <td className={`px-3 py-2 text-right tabular-nums whitespace-nowrap ${grandTotal < 0 ? 'text-red-600' : ''}`}>{fmtEur(grandTotal)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>

              {/* Drill-down */}
              <div>
                <h3 className="text-sm font-semibold text-slate-700 mb-3">🔍 {investmentMode ? 'Investment' : 'Transaction'} Drill-Down</h3>
                <div className="flex gap-3 items-end flex-wrap">
                  <div className="flex-1 min-w-[200px]">
                    <label className="block text-xs text-slate-500 mb-1">{investmentMode ? 'Security' : 'Category'}</label>
                    <select className="w-full border border-slate-200 rounded px-3 py-2 text-sm bg-white"
                      value={ddCategory} onChange={e => setDdCategory(e.target.value)}>
                      <option>— All —</option>
                      {categories_in_result.map(c => <option key={c}>{c}</option>)}
                    </select>
                  </div>
                  <div className="flex-1 min-w-[160px]">
                    <label className="block text-xs text-slate-500 mb-1">Period</label>
                    <select className="w-full border border-slate-200 rounded px-3 py-2 text-sm bg-white"
                      value={ddPeriod} onChange={e => setDdPeriod(e.target.value)}>
                      <option>— All Periods —</option>
                      {periods.map(p => <option key={p}>{p}</option>)}
                    </select>
                  </div>
                  <Button onClick={handleDrillDown} disabled={ddRunning} className="self-end">
                    {ddRunning ? <><Spinner size={14} /> Loading…</> : 'Load'}
                  </Button>
                </div>

                {ddResult !== null && (
                  ddResult.length === 0
                    ? <div className="text-sm text-slate-400 mt-3">No entries found.</div>
                    : (
                      <div ref={ddScrollRef} onScroll={ddScrollSave} className="mt-3 overflow-x-auto overflow-y-auto max-h-96">
                        <div className="text-xs text-slate-500 mb-1">
                          {ddResult.length} {investmentMode ? 'entr' : 'transaction'}
                          {ddResult.length === 1 ? (investmentMode ? 'y' : '') : (investmentMode ? 'ies' : 's')}
                          {' · '}net total {fmtEur(ddResult.reduce((s, r) => s + Number(r.amount_eur ?? 0), 0))}
                        </div>
                        <table className="w-full text-sm border-collapse">
                          <thead className="sticky top-0 z-10 bg-white">
                            <tr className="border-b border-slate-200">
                              <th className="text-left px-2 py-1.5 text-xs text-slate-500">Date</th>
                              {investmentMode
                                ? <>
                                    <th className="text-left px-2 py-1.5 text-xs text-slate-500">Security</th>
                                    <th className="text-left px-2 py-1.5 text-xs text-slate-500">Action</th>
                                    <th className="text-right px-2 py-1.5 text-xs text-slate-500">Qty</th>
                                    <th className="text-right px-2 py-1.5 text-xs text-slate-500">Price</th>
                                    <th className="text-right px-2 py-1.5 text-xs text-slate-500">Amount</th>
                                  </>
                                : <>
                                    <th className="text-left px-2 py-1.5 text-xs text-slate-500">Payee</th>
                                    <th className="text-left px-2 py-1.5 text-xs text-slate-500">Category</th>
                                    <th className="text-left px-2 py-1.5 text-xs text-slate-500">Notes</th>
                                  </>
                              }
                              <th className="text-right px-2 py-1.5 text-xs text-slate-500">Amount (€)</th>
                              <th className="text-left px-2 py-1.5 text-xs text-slate-500">Account</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {ddResult.map((r, i) => (
                              <tr key={i} className="hover:bg-slate-50">
                                <td className="px-2 py-1.5 text-slate-500 whitespace-nowrap">{fmtDateOrMonth(String(r.date ?? ''))}</td>
                                {investmentMode
                                  ? <>
                                      <td className="px-2 py-1.5 font-medium max-w-[180px] truncate">{String(r.security ?? '')}</td>
                                      <td className="px-2 py-1.5 text-slate-500">{String(r.action ?? '')}</td>
                                      <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">{r.quantity != null ? fmtNum(Number(r.quantity), 4) : '—'}</td>
                                      <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">{r.price != null ? fmtNum(Number(r.price), 4) : '—'}</td>
                                      <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">{r.amount != null ? fmtEur(Number(r.amount)) : '—'}</td>
                                    </>
                                  : <>
                                      <td className="px-2 py-1.5 max-w-[160px] truncate">{String(r.payee ?? '')}</td>
                                      <td className="px-2 py-1.5 text-slate-500 max-w-[200px] truncate text-xs">{String(r.category ?? '')}</td>
                                      <td className="px-2 py-1.5 text-slate-400 text-xs max-w-[200px] truncate">{String(r.notes ?? '')}</td>
                                    </>
                                }
                                <td className={`px-2 py-1.5 text-right tabular-nums whitespace-nowrap font-medium ${Number(r.amount_eur ?? 0) < 0 ? 'text-red-600' : 'text-slate-800'}`}>
                                  {fmtEur(Number(r.amount_eur ?? 0))}
                                </td>
                                <td className="px-2 py-1.5 text-slate-500 text-xs"><AccountLink id={r.accounts_id as number} name={String(r.account ?? '')} type={investmentMode ? 'Brokerage' : String(r.account_type ?? '')} /></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )
                )}
              </div>
            </div>
          )
      )}
    </div>
  )
}


// ════════════════════════════════════════════════════════════════════════════
// MAIN
// ════════════════════════════════════════════════════════════════════════════
// Where an upcoming dividend comes from — the same sources as the Dividend Payment alerts (database/upcoming_dividends.py).
const DIV_SOURCE: Record<string, { label: string; cls: string; hint: string }> = {
  broker:    { label: 'Confirmed (IB)', cls: 'bg-green-100 text-green-800', hint: "In Interactive Brokers' dividend accruals: past the ex-date, with IB's pay date and rate" },
  announced: { label: 'Announced', cls: 'bg-green-50 text-green-700', hint: 'A dividend with a pay date in the security\'s Dividends tab (entered there, or recorded from the announcement)' },
  ex_date:   { label: 'Ex-date announced', cls: 'bg-blue-50 text-blue-700', hint: 'The next ex-date is known (Yahoo or the Dividends tab); the amount is estimated, and the pay date too unless Yahoo gives a plausible one' },
  expected:  { label: 'Expected', cls: 'bg-slate-100 text-slate-600', hint: 'Not announced: projected from the last ex-date and the payment frequency' },
}
function DividendSourceBadge({ source }: { source: string }) {
  const s = DIV_SOURCE[source] ?? DIV_SOURCE.expected
  return <span className={`whitespace-nowrap px-1.5 py-0.5 rounded text-[10px] font-medium ${s.cls}`} title={s.hint}>{s.label}</span>
}

export default function Reports() {
  const { isAdmin } = useRole()
  const tabs = isAdmin ? REPORT_TABS : REPORT_TABS.filter(t => t.key !== 'private-funds' && t.key !== 'home-inventory' && t.key !== 'asset-values' && t.key !== 'year-review' && t.key !== 'credit-cards')       // the household's private funds and its Year in Review stay with the admin
  const [searchParams, setSearchParams] = useSearchParams()
  const [activeTab, setActiveTab] = usePersist('reports_active_tab', searchParams.get('tab') ?? 'net-worth')
  const [startDate, setStartDate] = useState('2020-01-01')
  const [endDate, setEndDate] = useState(todayLocal())
  const current = tabs.find(t => t.key === activeTab) ?? tabs[0]

  const switchTab = (key: string) => { setActiveTab(key); setSearchParams({ tab: key }, { replace: true }) }
  // Labels was a report of its own at first: where it was the last one open, or is linked to, it opens in its new place
  const [, setIeTab] = usePersist('ie_tab', 'Chart')
  useEffect(() => {
    if (activeTab === 'labels' || searchParams.get('tab') === 'labels') { setIeTab('Labels'); switchTab('income-expense') }
  }, [])   // eslint-disable-line react-hooks/exhaustive-deps
  // A link to a tab (?tab=year-review, from an alert) opens it even when another tab was the last one open
  useEffect(() => {
    const t = searchParams.get('tab')
    if (t && t !== activeTab && tabs.some(x => x.key === t)) setActiveTab(t)
  }, [searchParams])   // eslint-disable-line react-hooks/exhaustive-deps

  // Export to Excel: the figure tiles and every table of the open report, one sheet each (lib/exportTable.ts)
  const reportRef = React.useRef<HTMLDivElement>(null)
  const [grids] = useState(() => new Set<GridEntry>())
  const [exporting, setExporting] = useState<'' | 'busy' | 'none' | 'failed'>('')
  const [expandAll, setExpandAll] = useState(false)      // everything drawn in full while the page is read
  const handleExport = async () => {
    if (!reportRef.current) return
    setExporting('busy')
    setExpandAll(true)
    let result: '' | 'none' | 'failed' = ''
    try {
      const n = await exportReport(String(current?.label ?? 'Report').replace(/^[^\p{L}\p{N}]+/u, ''), reportRef.current, grids, () => setExpandAll(false))
      if (!n) result = 'none'
    } catch { result = 'failed' }
    setExporting(result)
    if (result) setTimeout(() => setExporting(''), 2500)
  }

  return (
    <div className="flex flex-col md:flex-row h-full">
      {/* Vertical rail on desktop; a horizontally-scrollable tab strip on mobile,
          so the report list doesn't permanently eat a third sidebar's worth of
          width alongside the app nav on small screens. */}
      <nav className="shrink-0 md:w-48 border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50 flex flex-row md:flex-col overflow-x-auto md:overflow-visible py-1 md:py-4">
        <p className="hidden md:block px-4 text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Reports</p>
        {tabs.map(t => (
          <button key={t.key} onClick={() => switchTab(t.key)}
            className={`text-left px-4 py-2 text-sm whitespace-nowrap transition-colors border-b-2 md:border-b-0 md:border-r-2 ${activeTab === t.key ? 'bg-blue-50 text-blue-700 font-semibold border-blue-600' : 'text-slate-600 hover:bg-slate-100 border-transparent'}`}>
            {t.label}
          </button>
        ))}
      </nav>

      <div className="flex-1 min-w-0 overflow-auto">
        <div className="flex flex-wrap items-center justify-between gap-y-2 px-3 sm:px-6 py-3 border-b border-slate-200 bg-white sticky top-0 z-10">
          <h2 className="text-base font-semibold text-slate-800">{current?.label}</h2>
          {['net-worth', 'inv-positions', 'inv-performance', 'securities', 'planning', 'custom'].includes(activeTab) && (
            <PricesUpdatedAuto className="ml-auto mr-4" />
          )}
          {activeTab !== 'year-review' && activeTab !== 'home-inventory' && activeTab !== 'asset-values' && activeTab !== 'credit-cards' && activeTab !== 'net-worth' && activeTab !== 'funds-flow' && activeTab !== 'inv-performance' && activeTab !== 'income-expense' && activeTab !== 'securities' && activeTab !== 'custom' && activeTab !== 'inv-positions' && activeTab !== 'cashflow' && activeTab !== 'tax' && activeTab !== 'budget' && activeTab !== 'planning' && (
            <div className="flex items-center gap-2">
              <Input type="date" className="w-36 text-sm" value={startDate} onChange={e => setStartDate(e.target.value)} />
              <span className="text-slate-400 text-sm">to</span>
              <Input type="date" className="w-36 text-sm" value={endDate} onChange={e => setEndDate(e.target.value)} />
            </div>
          )}
          {activeTab !== 'asset-values' && <button onClick={handleExport} disabled={exporting === 'busy'}
            title="Save the figures and every table of this report to one Excel file: the figures on the first sheet, then one sheet per table. Collapsed sections are included; nothing has to be expanded first."
            className="no-print ml-3 flex items-center gap-1.5 px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-600 disabled:opacity-50 whitespace-nowrap">
            {exporting === 'busy' ? 'Exporting…' : exporting === 'none' ? 'Nothing to export' : exporting === 'failed' ? 'Export failed' : '⬇ Export to Excel'}
          </button>}
        </div>

        <GridExportRegistry.Provider value={grids}>
        <ExportingContext.Provider value={expandAll}>
        <div className="p-3 sm:p-6" ref={reportRef}>
          <Card>
            <CardBody>
              {activeTab === 'year-review' && current?.key === 'year-review' && <YearInReviewSection />}
              {activeTab === 'credit-cards' && <CreditCards />}
              {activeTab === 'net-worth' && <NetWorthSection />}
              {activeTab === 'funds-flow' && <FundsFlowSection />}
              {activeTab === 'inv-positions' && <InvPositionsSection />}
              {activeTab === 'inv-performance' && <InvPerformanceSection />}
              {activeTab === 'securities' && <SecuritiesSection />}
              {activeTab === 'income-expense' && <IncomeExpenseSection />}
              {activeTab === 'cashflow' && <CashFlowSection />}
              {activeTab === 'budget' && <BudgetSection />}
              {activeTab === 'tax' && <TaxSection />}
              {activeTab === 'planning' && <PlanningSection />}
              {activeTab === 'private-funds' && <PrivateFunds />}
              {activeTab === 'asset-values' && current?.key === 'asset-values' && <AssetValues />}
              {activeTab === 'home-inventory' && current?.key === 'home-inventory' && <HomeInventory />}
              {activeTab === 'custom' && <CustomReportsSection />}
            </CardBody>
          </Card>
        </div>
        </ExportingContext.Provider>
        </GridExportRegistry.Provider>
      </div>
    </div>
  )
}
