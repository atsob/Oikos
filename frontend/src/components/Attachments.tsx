import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FileText, Image as ImageIcon, Paperclip, X } from 'lucide-react'
import { Spinner } from '@/components/ui'
import { addAttachment, attachmentUrl, deleteAttachment, getAttachments, type FileOwner } from '@/lib/api'
import { FILE_TYPES, fileSize, shrinkPhoto } from '@/lib/files'
import { fmtDate } from '@/lib/utils'

/** The files of a transaction or an inventory item. Before it exists (`id` missing) the chosen files wait in `pending` and are sent once it has been saved. */
export function Attachments({ owner, id, pending = [], onPending, readOnly, title = 'Receipts', onChanged }: {
  owner: FileOwner; id?: number; pending?: File[]; onPending?: (files: File[]) => void; readOnly?: boolean; title?: string; onChanged?: () => void
}) {
  const qc = useQueryClient()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const key = ['attachments', owner, id]
  const { data: files = [] } = useQuery({ queryKey: key, queryFn: () => getAttachments(owner, id!), enabled: id != null })
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError(null)
    try { await work() } catch (e) { setError(e instanceof Error ? e.message : 'That did not work') } finally {
      setBusy(false)
      if (id != null) { await qc.invalidateQueries({ queryKey: key }); onChanged?.() }
    }
  }
  const take = (list: FileList | null) => {
    const chosen = [...(list ?? [])]
    if (!chosen.length) return
    void run(async () => {
      const small = await Promise.all(chosen.map(shrinkPhoto))
      if (id == null) onPending?.([...pending, ...small])
      else for (const f of small) await addAttachment(owner, id, f)
    })
  }
  const remove = (fileId: number, name: string) => {
    if (window.confirm(`Delete the file “${name}”? This cannot be undone.`)) void run(() => deleteAttachment(owner, id!, fileId))
  }
  if (readOnly && !files.length) return null
  return (
    <div>
      <div className="flex items-center gap-2 mb-1">
        <span className="text-xs font-medium text-slate-500">{title}</span>
        {!readOnly && <button type="button" disabled={busy} onClick={() => input.current?.click()} className="inline-flex items-center gap-1 text-xs text-blue-600 hover:underline disabled:opacity-50">
          {busy ? <Spinner size={11} /> : <Paperclip size={12} />} Attach a file
        </button>}
        <input ref={input} type="file" multiple accept={FILE_TYPES} className="hidden" aria-label={`Attach to ${title}`} onChange={e => { take(e.target.files); e.target.value = '' }} />
      </div>
      {error && <p className="text-xs text-red-600 mb-1">{error}</p>}
      <div className="space-y-1">
        {files.map(f => (
          <div key={f.id} className="flex items-center gap-2 text-sm">
            {f.mime === 'application/pdf' ? <FileText size={14} className="text-red-500 shrink-0" /> : <ImageIcon size={14} className="text-blue-500 shrink-0" />}
            <a href={attachmentUrl(owner, id!, f.id)} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline truncate">{f.name}</a>
            <span className="text-xs text-slate-400 whitespace-nowrap">{fileSize(f.size)} · {fmtDate(f.added)}</span>
            {!readOnly && <button type="button" onClick={() => remove(f.id, f.name)} aria-label={`Delete ${f.name}`} className="text-slate-400 hover:text-red-500"><X size={13} /></button>}
          </div>
        ))}
        {pending.map((f, i) => (
          <div key={`${f.name}-${i}`} className="flex items-center gap-2 text-sm text-slate-600">
            <Paperclip size={13} className="text-slate-400 shrink-0" /><span className="truncate">{f.name}</span>
            <span className="text-xs text-slate-400 whitespace-nowrap">{fileSize(f.size)} · added when you save</span>
            <button type="button" onClick={() => onPending?.(pending.filter((_, j) => j !== i))} aria-label={`Remove ${f.name}`} className="text-slate-400 hover:text-red-500"><X size={13} /></button>
          </div>
        ))}
      </div>
    </div>
  )
}
