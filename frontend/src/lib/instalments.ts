// Instalment numbers in transaction descriptions: "GERMANOS DOSH 45/48", "APPLE iPhone 14 - 08/04/2023 - 44/48",
// "plaisio [15/24, orig: 05/04/2025]". A date (08/04/2023) is not one: a number next to another slash is skipped.

/** The last "n/m" instalment number in a description (n ≤ m, m ≥ 2), or null. */
export function instalmentOf(text: unknown): { n: number; of: number } | null {
  let found: { n: number; of: number } | null = null
  for (const m of String(text ?? '').matchAll(/(?<![\d/])(\d{1,3})\/(\d{1,3})(?![\d/])/g)) {
    const n = Number(m[1]), of = Number(m[2])
    if (n >= 1 && of >= 2 && n <= of) found = { n, of }
  }
  return found
}

/** True when both descriptions carry an instalment number of the same plan size but a different instalment:
 *  another month's instalment of the same purchase, not the same transaction. */
export function otherInstalment(a: unknown, b: unknown): boolean {
  const x = instalmentOf(a), y = instalmentOf(b)
  return !!x && !!y && x.of === y.of && x.n !== y.n
}
