
export function instalmentCents(amount: number, n: number): number[] {
  const totalC = Math.round(Math.abs(amount) * n * 100 + 1e-7) * Math.sign(amount)
  const baseC = Math.round(Math.abs(totalC) / n + 1e-9) * Math.sign(totalC)
  return Array.from({ length: n }, (_, i) => (i < n - 1 ? baseC : totalC - baseC * (n - 1)) / 100)
}

export function fitSplits<T extends { amount: number }>(splits: T[], amount: number): T[] {
  if (splits.length === 0) return splits
  const out = splits.map(s => ({ ...s }))
  const diff = Math.round((amount - out.reduce((a, s) => a + s.amount, 0)) * 1e8) / 1e8
  if (diff) {
    const big = out.reduce((bi, s, i) => (Math.abs(s.amount) > Math.abs(out[bi].amount) ? i : bi), 0)
    out[big].amount = Math.round((out[big].amount + diff) * 1e8) / 1e8
  }
  return out
}
