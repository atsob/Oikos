import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Search, X } from 'lucide-react'
import { Button, Input, Spinner } from '@/components/ui'
import { CategorySelect, PayeeSelect } from '@/components/TxModal'
import { batchReassign, getCategories, getPayees, getTxLines, type ReassignResult, type TxLine, type TxLinesOf } from '@/lib/api'
import { useRole } from '@/lib/auth'
import { errMsg } from '@/lib/errMsg'
import { useEscapeKey } from '@/lib/uiHooks'
import { useEditTx } from '@/lib/useEditTx'
import { useOnChange } from '@/lib/useOnChange'
import { fmtCur, fmtDate } from '@/lib/utils'

// The transactions of a payee or a category (or those ticked in the Cash Register), one row per split, to give the ticked ones another payee or category.
// Server side: database/reassign.py.
const NONE: TxLine[] = []
const PAGE = 200
const FIELD = 'rounded-md border border-slate-300 px-2 py-1.5 text-sm min-w-0'
// A single line goes by its transaction, whose number stays when it is edited; a split's does not
const keyOf = (l: TxLine) => l.split_id != null && l.splits > 1 ? `s${l.split_id}` : `t${l.id}`
const CHANGED = ['tx-lines', 'payees', 'categories', 'register-cards', 'accounts', 'ie-full', 'global-search', 'label-lines', 'labels-report']
const nothingToDo = () => {}
const some = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

type SortKey = 'date' | 'account' | 'payee' | 'description' | 'category' | 'amount'
const HEADERS: [SortKey, string][] = [['date', 'Date'], ['account', 'Account'], ['payee', 'Payee'], ['description', 'Description'], ['category', 'Category'], ['amount', 'Amount']]

/** The different values of a column, most used first, for a filter list. */
function choices(lines: TxLine[], id: (l: TxLine) => number | null, name: (l: TxLine) => string | null) {
  const seen = new Map<string, { name: string; n: number }>()
  for (const l of lines) { const k = String(id(l) ?? ''), had = seen.get(k); if (had) had.n++; else seen.set(k, { name: name(l) ?? '(none)', n: 1 }) }
  return [...seen].sort((a, b) => a[1].name.localeCompare(b[1].name))
}

function whatHappens(r: ReassignResult, payee: string, category: string): string[] {
  const out: string[] = []
  if (payee) {
    out.push(r.transactions ? `${some(r.transactions, 'transaction')} will get the payee ${payee}.` : `The payee is already ${payee}.`)
    if (r.other_splits) out.push(`A payee belongs to the whole transaction, so it also changes for ${some(r.other_splits, 'other split')} of these transactions that you did not tick.`)
    if (r.other_sides) out.push(`The other side of ${some(r.other_sides, 'transfer')} gets the same payee.`)
  }
  if (category) {
    out.push(r.splits ? `${some(r.splits, 'line')} will get the category ${category}.` : `No category changes.`)
    if (r.transfers_kept) out.push(`${some(r.transfers_kept, 'transfer')} without a category ${r.transfers_kept === 1 ? 'stays' : 'stay'} without one.`)
  }
  if (r.managed_kept) out.push(`${some(r.managed_kept, 'transaction')} kept by Oikos for a margin account ${r.managed_kept === 1 ? 'is' : 'are'} left as ${r.managed_kept === 1 ? 'it is' : 'they are'}.`)
  out.push('Amounts, dates and balances stay the same.')
  return out
}

export function BulkReassign({ title, of, onClose, onChanged, onEdited }: {
  title: string; of: TxLinesOf; onClose: () => void; onChanged?: () => void; onEdited?: () => void
}) {
  const qc = useQueryClient()
  const { readOnly } = useRole()
  const { edit, open: editing, modal } = useEditTx(CHANGED, onEdited)
  useEscapeKey(editing ? nothingToDo : onClose)             // Escape closes the edit form first
  const { data: all = NONE, isLoading, error } = useQuery({ queryKey: ['tx-lines', of], queryFn: () => getTxLines(of), staleTime: 0, gcTime: 0 })
  const { data: payees = [] } = useQuery({ queryKey: ['payees'], queryFn: () => getPayees() })
  const { data: categories = [] } = useQuery({ queryKey: ['categories'], queryFn: () => getCategories() })
  const root = 'categories_id' in of ? of.categories_id : null

  const [text, setText] = useState('')
  const [account, setAccount] = useState('')
  const [byPayee, setByPayee] = useState('')
  const [byCategory, setByCategory] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [least, setLeast] = useState('')
  const [most, setMost] = useState('')
  const [below, setBelow] = useState(true)                  // a category: with those under it
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'date', desc: true })
  const [limit, setLimit] = useState(PAGE)
  const [more, setMore] = useState(false)                    // phone: the filters besides the search

  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [started, setStarted] = useState(false)
  if (!started && 'ids' in of && all.length) {              // ticked in the Cash Register already: they start ticked here
    setStarted(true)
    setTicked(new Set(all.map(keyOf)))
  }
  const [newPayee, setNewPayee] = useState('')
  const [newCategory, setNewCategory] = useState('')
  const [review, setReview] = useState<ReassignResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const hasBelow = root != null && all.some(l => l.categories_id !== root)
  const shown = useMemo(() => {
    const q = text.trim().toLowerCase(), lo = least === '' ? null : Number(least), hi = most === '' ? null : Number(most)
    const rows = all.filter(l =>
      (below || root == null || l.categories_id === root)
      && (!account || String(l.accounts_id) === account)
      && (!byPayee || String(l.payees_id ?? '') === byPayee.slice(1))
      && (!byCategory || String(l.categories_id ?? '') === byCategory.slice(1))
      && (!from || l.date >= from) && (!to || l.date <= to)
      && (lo === null || Math.abs(l.amount) >= lo - 0.004) && (hi === null || Math.abs(l.amount) <= hi + 0.004)
      && (!q || [l.payee, l.description, l.memo, l.category].some(v => v?.toLowerCase().includes(q))))
    const { key, desc } = sort, dir = desc ? -1 : 1
    if (key === 'date' && desc) return rows                 // as it comes
    return [...rows].sort((a, b) => dir * (key === 'amount' ? a.amount - b.amount : String(a[key] ?? '').localeCompare(String(b[key] ?? ''))))
  }, [all, text, account, byPayee, byCategory, from, to, least, most, below, root, sort])
  if (useOnChange([text, account, byPayee, byCategory, from, to, least, most, below, sort])) setLimit(PAGE)

  // Only what the filters show counts as ticked: a hidden row is never changed, and is ticked again when it comes back
  const open = useMemo(() => shown.filter(l => !l.locked), [shown])
  const picked = useMemo(() => open.filter(l => ticked.has(keyOf(l))), [open, ticked])
  const pickedTx = new Set(picked.map(l => l.id)).size
  if (useOnChange([picked, newPayee, newCategory]) && review) setReview(null)      // the summary is of what was chosen when it was asked for
  const tick = (lines: TxLine[], on: boolean) => setTicked(prev => { const next = new Set(prev); for (const l of lines) { if (on) next.add(keyOf(l)); else next.delete(keyOf(l)) } return next })
  const filtered = shown.length !== all.length
  const clear = () => { setText(''); setAccount(''); setByPayee(''); setByCategory(''); setFrom(''); setTo(''); setLeast(''); setMost(''); setBelow(true) }

  const payeeName = String(payees.find((p: Record<string, unknown>) => String(p.id) === newPayee)?.name ?? '')
  const categoryName = String(categories.find((c: Record<string, unknown>) => String(c.id) === newCategory)?.full_path ?? '')
  const openTx = (l: TxLine) => {
    if (readOnly || l.locked) return
    window.getSelection()?.removeAllRanges()                 // a double-click selects a word
    setMsg(null)
    edit(l.id).catch((e: unknown) => setMsg({ ok: false, text: errMsg(e, 'Could not open the transaction.') }))
  }
  const run = async (preview: boolean) => {
    setBusy(true); setMsg(null)
    try {
      const r = await batchReassign({
        ids: [...new Set(picked.map(l => l.id))], splits: picked.flatMap(l => l.split_id != null ? [l.split_id] : []),
        payees_id: newPayee ? Number(newPayee) : null, categories_id: newCategory ? Number(newCategory) : null, preview,
      })
      if (preview) { setReview(r); return }
      setReview(null); setTicked(new Set()); setNewPayee(''); setNewCategory('')
      setMsg({ ok: true, text: ['Done.', r.transactions ? `Payee ${payeeName}: ${some(r.transactions, 'transaction')}.` : '', r.splits ? `Category ${categoryName}: ${some(r.splits, 'line')}.` : ''].filter(Boolean).join(' ') })
      void qc.invalidateQueries()
      onChanged?.()
    } catch (e) { setMsg({ ok: false, text: errMsg(e, 'Nothing was changed: the server did not answer.') }) } finally { setBusy(false) }
  }
  const created = (key: string) => (x: object) => qc.setQueryData([key], (old: object[] | undefined) => [...(old ?? []), x])

  const tickAll = (
    <input type="checkbox" aria-label={`Tick all ${shown.length} shown`} disabled={!open.length} checked={open.length > 0 && picked.length === open.length}
      ref={el => { if (el) el.indeterminate = picked.length > 0 && picked.length < open.length }} onChange={e => tick(open, e.target.checked)} />
  )
  const lists: [string, string, (v: string) => void, ReturnType<typeof choices>][] = [
    ['Account', account && `=${account}`, v => setAccount(v.slice(1)), choices(all, l => l.accounts_id, l => l.account)],
    ['Payee', byPayee, setByPayee, 'payees_id' in of ? [] : choices(all, l => l.payees_id, l => l.payee)],
    ['Category', byCategory, setByCategory, choices(all, l => l.categories_id, l => l.category)],
  ]
  const nothing = review && !review.transactions && !review.splits

  return (
    <div className="fixed inset-0 z-40 bg-black/40 flex items-center justify-center p-2 sm:p-4">
      <div role="dialog" aria-label={title} className="bg-white rounded-xl shadow-2xl w-full max-w-6xl h-[94dvh] flex flex-col">
        <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3 border-b border-slate-200">
          <div className="min-w-0 flex-1 basis-0">
            <h2 className="text-base font-semibold text-slate-800 break-words">{title}</h2>
            <p className="text-xs text-slate-500">{isLoading ? 'Loading…' : `${filtered ? `${shown.length.toLocaleString('en-US')} of ` : ''}${some(all.length, 'line')}. Each split of a transaction is a line of its own.`}{!readOnly && <span className="hidden sm:inline"> Double-click a line to edit its transaction.</span>}</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600 p-1"><X size={18} /></button>
        </div>

        <div className="flex flex-wrap items-center gap-2 px-4 sm:px-5 py-2 border-b border-slate-100 bg-slate-50">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input className="pl-8 w-48" placeholder="Search…" aria-label="Search" value={text} onChange={e => setText(e.target.value)} />
          </div>
          <Button size="sm" variant="secondary" className="sm:hidden" aria-expanded={more} onClick={() => setMore(v => !v)}>Filters</Button>
          <div className={`${more ? 'flex' : 'hidden'} sm:contents flex-wrap items-center gap-2`}>
          {lists.map(([name, value, set, opts]) => opts.length > 1 && (
            <select key={name} aria-label={name} className={`${FIELD} max-w-44 bg-white`} value={value} onChange={e => set(e.target.value)}>
              <option value="">{name}: all</option>
              {opts.map(([id, o]) => <option key={id} value={`=${id}`}>{o.name} ({o.n})</option>)}
            </select>
          ))}
          <label className="flex items-center gap-1 text-xs text-slate-500">From <Input type="date" className="w-36" aria-label="From date" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label className="flex items-center gap-1 text-xs text-slate-500">to <Input type="date" className="w-36" aria-label="To date" value={to} onChange={e => setTo(e.target.value)} /></label>
          <label className="flex items-center gap-1 text-xs text-slate-500">Amount <Input type="number" min="0" step="any" className="w-20" aria-label="Amount from" placeholder="from" value={least} onChange={e => setLeast(e.target.value)} />
            <Input type="number" min="0" step="any" className="w-20" aria-label="Amount to" placeholder="to" value={most} onChange={e => setMost(e.target.value)} /></label>
          {hasBelow && <label className="flex items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" checked={below} onChange={e => setBelow(e.target.checked)} /> With subcategories</label>}
          </div>
          {filtered && <button type="button" onClick={clear} className="text-xs text-blue-600 hover:underline">Clear filters</button>}
        </div>

        {!readOnly && (
          <div className="px-4 sm:px-5 py-2 border-b border-slate-200 space-y-2" onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              <label className="flex items-center gap-1.5 sm:hidden text-xs text-slate-500">{tickAll} All</label>
              <span className="text-xs text-slate-600 min-w-40">{picked.length ? `${some(picked.length, 'line')} ticked, in ${some(pickedTx, 'transaction')}` : 'Tick the lines to change'}</span>
              <div className="flex items-center gap-1.5 text-xs text-slate-500">New payee
                <div className="w-48 text-sm"><PayeeSelect value={newPayee} onChange={setNewPayee} payees={payees} onPayeeCreated={created('payees')} empty="keep as is" /></div></div>
              <div className="flex items-center gap-1.5 text-xs text-slate-500">New category
                <div className="w-56 text-sm"><CategorySelect value={newCategory} onChange={setNewCategory} categories={categories} onCategoryCreated={created('categories')} empty="keep as is" /></div></div>
              <Button size="sm" disabled={!picked.length || !(newPayee || newCategory) || busy || !!review} onClick={() => void run(true)}>{busy && !review ? 'Checking…' : 'Review change'}</Button>
            </div>
            {review && (
              <div role="region" aria-label="What will change" className="rounded-md border border-blue-200 bg-blue-50 text-slate-800 text-sm px-3 py-2 space-y-1">
                {whatHappens(review, payeeName, categoryName).map(t => <p key={t}>{t}</p>)}
                {!!(review.rules || review.templates) && (
                  <p className="text-amber-700">{[review.rules && some(review.rules, 'payee rule'), review.templates && some(review.templates, 'recurring template')].filter(Boolean).join(' and ')} still {(review.rules ?? 0) + (review.templates ?? 0) === 1 ? 'uses' : 'use'} the old payee or category, so new transactions can keep getting it. Change {(review.rules ?? 0) + (review.templates ?? 0) === 1 ? 'it' : 'them'} separately if needed.</p>
                )}
                <div className="flex gap-2 pt-1">
                  <Button size="sm" disabled={busy || !!nothing} onClick={() => void run(false)}>{busy ? 'Changing…' : 'Change'}</Button>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => setReview(null)}>Back</Button>
                </div>
              </div>
            )}
            {msg && <p role="status" className={`text-sm ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</p>}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-auto">
          {isLoading ? <div className="flex justify-center py-12"><Spinner /></div>
            : error ? <p className="text-sm text-red-600 p-5">{errMsg(error, 'Could not read the transactions.')}</p>
              : !shown.length ? <p className="text-sm text-slate-400 text-center py-12">{all.length ? 'Nothing matches these filters.' : 'No transactions.'}</p> : (
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10 bg-slate-50 text-xs text-slate-500 hidden sm:table-header-group">
                    <tr>
                      {!readOnly && <th className="pl-4 pr-1 py-2 w-8 text-left">{tickAll}</th>}
                      {HEADERS.map(([key, label]) => (
                        <th key={key} className={`px-2 py-2 font-medium ${key === 'amount' ? 'text-right pr-4' : 'text-left'}`} aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
                          <button type="button" className="hover:text-slate-800" onClick={() => setSort(s => ({ key, desc: s.key === key ? !s.desc : key === 'date' }))}>{label}{sort.key === key ? (sort.desc ? ' ↓' : ' ↑') : ''}</button>
                        </th>
                      ))}
                      {!readOnly && <th className="w-8" />}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {shown.slice(0, limit).map(l => {
                      const k = keyOf(l), on = !l.locked && ticked.has(k)
                      return (
                        <tr key={k} className={`align-top flex flex-wrap items-baseline gap-x-2 px-3 py-2 sm:table-row sm:p-0 ${on ? 'bg-blue-50' : 'hover:bg-slate-50'} ${readOnly || l.locked ? '' : 'cursor-pointer'}`}
                          onClick={() => { if (!readOnly && !l.locked) tick([l], !on) }} onDoubleClick={() => openTx(l)}>
                          {!readOnly && <td className="sm:pl-4 sm:pr-1 sm:py-1.5" onDoubleClick={e => e.stopPropagation()}><input type="checkbox" aria-label={`Tick ${fmtDate(l.date)} ${l.payee ?? ''}`} checked={on} disabled={l.locked}
                            title={l.locked ? 'Kept by Oikos, or a transfer with an account that is not yours' : undefined} onClick={e => e.stopPropagation()} onChange={e => tick([l], e.target.checked)} /></td>}
                          <td className="sm:px-2 sm:py-1.5 whitespace-nowrap">{fmtDate(l.date)}{l.draft && <span className="ml-1 text-xs text-amber-600">draft</span>}</td>
                          <td className="sm:px-2 sm:py-1.5 text-slate-500 sm:text-slate-700">{l.account}</td>
                          <td className="sm:px-2 sm:py-1.5 w-full sm:w-auto font-medium sm:font-normal">{l.payee ?? '—'}</td>
                          <td className="sm:px-2 sm:py-1.5 w-full sm:w-auto break-words text-slate-600">{l.description}{l.memo && l.memo !== l.description && <span className="block text-xs text-slate-400">{l.memo}</span>}</td>
                          <td className="sm:px-2 sm:py-1.5 grow">{l.category ?? (l.transfer ? <span className="text-slate-400">Transfer: {l.transfer}</span> : <span className="text-amber-600">No category</span>)}
                            {l.splits > 1 && <span className="ml-1.5 text-xs text-slate-400 whitespace-nowrap">one of {l.splits} splits</span>}</td>
                          <td className={`sm:px-2 sm:py-1.5 text-right tabular-nums whitespace-nowrap ${readOnly ? 'sm:pr-4' : ''} ${l.amount < 0 ? 'text-red-600' : 'text-green-700'}`}>{fmtCur(l.amount, l.currency)}</td>
                          {!readOnly && <td className="sm:pl-1 sm:pr-3 sm:py-1.5 w-8" onDoubleClick={e => e.stopPropagation()}>{!l.locked && (
                            <button type="button" title="Edit (or double-click the row)" aria-label={`Edit ${fmtDate(l.date)} ${l.payee ?? ''}`} className="text-slate-400 hover:text-blue-600 p-0.5"
                              onClick={e => { e.stopPropagation(); openTx(l) }}><Pencil size={14} /></button>)}</td>}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
          {shown.length > limit && (
            <div className="text-center py-3 text-xs text-slate-500">
              {limit.toLocaleString('en-US')} of {shown.length.toLocaleString('en-US')} listed; the box at the top ticks all of them.{' '}
              <button type="button" className="text-blue-600 hover:underline" onClick={() => setLimit(n => n + 1000)}>List more</button>
            </div>
          )}
        </div>
      </div>
      {modal}
    </div>
  )
}
