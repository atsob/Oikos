import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { X } from 'lucide-react'
import { type ChangeNotice as Notice, conflictsOf, undoChange } from '@/lib/changes'
import { queryClient } from '@/lib/queryClient'

// The line at the bottom right after a change — "3 transactions deleted · Undo". lib/api.ts sends the event from the header the server adds to the answer.
export default function ChangeNotice() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const [notice, setNotice] = useState<Notice | null>(null)
  const [problems, setProblems] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const timer = useRef<number | undefined>(undefined)

  const show = useCallback((n: Notice | null, seconds = 15) => {
    setNotice(n); setProblems(null)
    window.clearTimeout(timer.current)
    if (n) timer.current = window.setTimeout(() => setNotice(null), seconds * 1000)
  }, [])

  useEffect(() => {
    const onChange = (e: Event) => {
      const n = (e as CustomEvent<Notice>).detail
      if (n.kind || !n.only_added) show(n)
      if (n.kind) {                                   // whatever page is open shows the rows as they are again
        queryClient.invalidateQueries()
        window.dispatchEvent(new Event('oikos-undone'))
      }
    }
    window.addEventListener('oikos-change', onChange)
    return () => { window.removeEventListener('oikos-change', onChange); window.clearTimeout(timer.current) }
  }, [show])

  if (!notice) return null

  const undo = async () => {
    window.clearTimeout(timer.current)
    setBusy(true)
    try { await undoChange(notice.id) }               // its own answer brings the next notice
    catch (e) { setProblems(conflictsOf(e)) }
    finally { setBusy(false) }
  }

  return (
    <div role="status" className="fixed z-50 left-1/2 -translate-x-1/2 bottom-[calc(1rem+env(safe-area-inset-bottom))] w-max max-w-[calc(100vw-2rem)] sm:max-w-xl rounded-lg bg-slate-900 text-white text-sm shadow-xl border border-slate-700 px-4 py-2.5">
      <div className="flex items-center gap-3">
        <span>{notice.text}</span>
        {!problems && <button onClick={undo} disabled={busy} className="font-semibold text-blue-300 hover:text-blue-200 disabled:opacity-50 py-1">{busy ? '…' : notice.kind === 'undo' ? 'Redo' : 'Undo'}</button>}
        <button onClick={() => { show(null); if (pathname !== '/changes') navigate('/changes', { state: { back: true } }) }} className="text-slate-300 hover:text-white py-1">History</button>
        <button onClick={() => show(null)} aria-label="Close" className="text-slate-400 hover:text-white p-1"><X size={14} /></button>
      </div>
      {problems && (
        <div className="mt-1.5 text-amber-200 text-xs space-y-0.5">
          <div>Not undone, nothing was changed:</div>
          {problems.slice(0, 5).map(p => <div key={p}>• {p}</div>)}
        </div>
      )}
    </div>
  )
}
