import { fmtNum } from '@/lib/utils'

export const signed = (v: number | null | undefined, d = 2, unit = '') => v == null ? '—' : `${v >= 0 ? '+' : '−'}${fmtNum(Math.abs(v), d)}${unit}`

export const tone = (v: number | null | undefined, goodWhenDown = false) => v == null || v === 0 ? '' : ((v > 0) === goodWhenDown ? 'text-red-600' : 'text-green-700')

export const SPELL_COLS: [string, string][] = [['Red from', 'from'], ['Until', 'until'], ['Days', 'days'], ['S&P 500', 'spx'], ['+3 months', 'm3_pct'], ['+6 months', 'm6_pct'], ['Worst fall in 6 months', 'worst_6m_pct']]
