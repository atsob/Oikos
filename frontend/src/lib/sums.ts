import { parseAmount } from '@/lib/utils'
import { getSettings } from '@/lib/settings'

// Sums typed into an amount field or pressed on the calculator: "-50+29", "98.28/6", "(120-15)*2". × ÷ : and − work as well, × and ÷ go before
// + and −, and a number may be written with the user's own separators.

const OPERATORS: Record<string, string> = { '×': '*', x: '*', X: '*', '÷': '/', ':': '/', '−': '-', '–': '-' }
const plain = (text: string) => text.replace(/[×xX÷:−–]/g, c => OPERATORS[c]).replace(/[\s€$£]/g, '')

export interface Sum {
  value: number | null | undefined   // null: nothing typed; undefined: it cannot be worked out
  isSum: boolean                     // more than one number: the value is rounded to cents
}

export function readSum(text: string): Sum {
  // An operator just typed still waits for its number: "50+" is 50 so far
  const t = plain(text).replace(/([\d.,)])[-+*/]+$/, '$1')
  if (!t) return { value: null, isSum: false }
  const tokens = t.match(/[\d.,]+|[-+*/()]/g) ?? []
  if (tokens.join('') !== t) return { value: undefined, isSum: false }
  let at = 0
  const factor = (): number => {
    const k = tokens[at++]
    if (k === '-') return -factor()
    if (k === '+') return factor()
    if (k === '(') {
      const v = terms()
      return at >= tokens.length || tokens[at++] === ')' ? v : NaN       // a bracket not closed yet is closed at the end
    }
    return k && /\d/.test(k) ? parseAmount(k) ?? NaN : NaN
  }
  const product = (): number => {
    let v = factor()
    while (tokens[at] === '*' || tokens[at] === '/') v = tokens[at++] === '*' ? v * factor() : v / factor()
    return v
  }
  const terms = (): number => {
    let v = product()
    while (tokens[at] === '+' || tokens[at] === '-') v = tokens[at++] === '+' ? v + product() : v - product()
    return v
  }
  const v = terms(), isSum = tokens.filter(k => /\d/.test(k)).length > 1
  if (at < tokens.length || !isFinite(v)) return { value: undefined, isSum }
  return { value: isSum ? Math.sign(v) * Math.round((Math.abs(v) + 1e-9) * 100) / 100 + 0 : v, isSum }
}

/** The value as the forms keep it: a plain number with a dot, '' for nothing (or for what is no number). */
export const sumText = (s: Sum): string => s.value == null ? '' : String(s.value)

/** That value as it is shown in a field, with the user's decimal separator. */
export const fieldText = (value: string): string => value.replace('.', getSettings().decimalSep)
