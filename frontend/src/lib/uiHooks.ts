import { sortRows } from '@/lib/sortRows'
import { useState, useEffect, useCallback, useMemo } from 'react'
import { usePersist } from '@/lib/hooks'

// AG Grid's built-in 'numericColumn' type only sets alignment (right-aligned header/cell) —
// it doesn't include a filter, so columns using it still fall back to defaultColDef's text
// filter (Contains/Equals/...). Pass this as the columnTypes prop on every AgGridReact
// instance so those columns get numeric operators (>, <, =, etc.) instead.
export const AG_GRID_COLUMN_TYPES = {
  numericColumn: { filter: 'agNumberColumnFilter' as const },
}

// ── Escape-key hook (call inside any modal with the close handler) ────────────
export function useEscapeKey(onClose: () => void) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [onClose])
}

// ── AccountOptions ────────────────────────────────────────────────────────────
// Canonical account-type order, matching the Accounts_Type Postgres enum.
export const ACCOUNT_TYPE_ORDER = [
  'Cash', 'Checking', 'Savings', 'Credit Card',
  'Brokerage', 'Pension', 'Other Investment', 'Margin',
  'Loan', 'Real Estate', 'Vehicle', 'Asset', 'Liability', 'Other',
]

export function useSortTable<T>(
  data: T[],
  defaultKey: string | null = null,
  defaultDir: 'asc' | 'desc' = 'asc'
) {
  const [sortKey, setSortKey] = useState<string | null>(defaultKey)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(defaultDir)

  const toggleSort = useCallback((key: string) => {
    setSortKey(key)
    setSortDir(d => sortKey === key ? (d === 'asc' ? 'desc' : 'asc') : 'asc')
  }, [sortKey])

  const sorted = useMemo(() => sortRows(data, sortKey, sortDir), [data, sortKey, sortDir])

  return { sorted, sortKey, sortDir, toggleSort }
}

// Same as useSortTable, but the sort column/direction is saved server-side (via
// usePersist) under `persistKey` instead of living in component state — so it
// survives navigating away (e.g. clicking into a Security Detail page) and back,
// instead of resetting to defaultKey/defaultDir on every remount.
export function useSortTablePersisted<T>(
  data: T[],
  persistKey: string,
  defaultKey: string | null = null,
  defaultDir: 'asc' | 'desc' = 'asc'
) {
  const [sortKey, setSortKey] = usePersist<string | null>(`${persistKey}:key`, defaultKey)
  const [sortDir, setSortDir] = usePersist<'asc' | 'desc'>(`${persistKey}:dir`, defaultDir)

  const toggleSort = useCallback((key: string) => {
    setSortDir(sortKey === key ? (sortDir === 'asc' ? 'desc' : 'asc') : 'asc')
    setSortKey(key)
  }, [sortKey, sortDir, setSortKey, setSortDir])

  const setSort = useCallback((key: string, dir: 'asc' | 'desc') => {
    setSortKey(key); setSortDir(dir)
  }, [setSortKey, setSortDir])

  const sorted = useMemo(() => sortRows(data, sortKey, sortDir), [data, sortKey, sortDir])

  return { sorted, sortKey, sortDir, toggleSort, setSort }
}
