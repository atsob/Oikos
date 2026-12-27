// Read a bill, receipt or order to fill in a new transaction or inventory item (ai/read_document.py). Nothing is saved until the user does.
import { useRef, useState } from 'react'
import { FileSearch, Paperclip } from 'lucide-react'
import { addAttachment, readDocument, type DocumentRead } from '@/lib/api'
import { errMsg } from '@/lib/errMsg'
import { fmtCur, fmtDate } from '@/lib/utils'
import { Button, Select, Spinner } from '@/components/ui'

const attachable = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name)

/** onFill: put it in the form, with the chosen total. The file comes along when it can be attached (a PDF). children: what the caller shows of the items. */
export function ReadDocument({ onFill, onAttached, children }: {
  onFill?: (d: DocumentRead, total: number | null, files: File[]) => void; onAttached?: () => void; children?: (d: DocumentRead, files: File[], done: () => void) => React.ReactNode
}) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [doc, setDoc] = useState<DocumentRead | null>(null)
  const [total, setTotal] = useState<number | null>(null)
  const done = () => { setDoc(null); setFile(null) }
  const read = async (f: File) => {
    setBusy(true); setError(null); setDoc(null); setFile(f)
    try { const d = await readDocument(f); setDoc(d); setTotal(d.total) } catch (e) { setError(errMsg(e, 'The document could not be read')) } finally { setBusy(false) }
  }
  const attach = async (id: number) => {
    if (!file) return
    setBusy(true); setError(null)
    try { await addAttachment('transaction', id, file); done(); onAttached?.() } catch (e) { setError(errMsg(e, 'Not attached')) } finally { setBusy(false) }
  }
  const files = file && attachable(file) ? [file] : []
  const sums = doc ? [...new Set([doc.total, doc.other_total, ...doc.amounts].filter((v): v is number => v != null))] : []
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => input.current?.click()}>{busy ? <Spinner size={13} /> : <FileSearch size={13} />} Read a document</Button>
        <span className="text-xs text-slate-500">{busy ? 'Reading… this can take up to a minute.' : 'A bill, receipt or order as PDF or saved e-mail (.eml) fills in this form.'}</span>
        <input ref={input} type="file" accept="application/pdf,.eml,message/rfc822" className="hidden" aria-label="Document to read" onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void read(f) }} />
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
      {doc && (
        <div className="space-y-2 border-t border-slate-200 pt-2">
          {!doc.ai && <p className="text-xs text-amber-700">The AI did not answer, so only the date and total were looked for.</p>}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-700">
            <span><b className="font-medium">{doc.shop ?? 'Shop not found'}</b>{doc.payee && doc.payee.name !== doc.shop ? ` (your payee ${doc.payee.name})` : ''}</span>
            <span>{doc.date ? fmtDate(doc.date) : 'no date'}</span>
            {doc.due && <span>pay by {fmtDate(doc.due)}</span>}
            {doc.number && <span className="text-slate-500">no. {doc.number}</span>}
            {sums.length > 0 ? <label className="inline-flex items-center gap-1.5">Total
              <Select className="py-1" value={total ?? ''} onChange={e => setTotal(Number(e.target.value))} aria-label="Total">{sums.map(v => <option key={v} value={v}>{fmtCur(v, doc.currency)}</option>)}</Select></label> : <span>no amount to pay found</span>}
            {doc.instalments && <span className="text-slate-500">in {doc.instalments.count} instalments of {fmtCur(doc.instalments.amount, doc.currency)}, the first by {fmtDate(doc.instalments.first)}</span>}
          </div>
          {onFill && doc.already.map(t => (
            <div key={t.id} className="flex flex-wrap items-center gap-2 text-xs bg-amber-50 border border-amber-200 rounded px-2 py-1.5 text-amber-900">
              <span className="flex-1 min-w-[200px]">Probably there already: {fmtDate(t.date)}, {t.payee ?? t.description ?? 'no payee'}, {fmtCur(t.amount, doc.currency)}, {t.account}{t.files > 0 ? ', with a file' : ''}</span>
              {files.length > 0 && <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void attach(t.id)}><Paperclip size={12} /> Attach it there</Button>}
            </div>
          ))}
          {children?.(doc, files, done)}
          {onFill && <Button type="button" size="sm" disabled={busy} onClick={() => { onFill(doc, total, files); done() }}>Fill in the form</Button>}
        </div>
      )}
    </div>
  )
}
