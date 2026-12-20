import { useEffect, useState } from 'react'
import { Copy, Download } from 'lucide-react'
import { Input, Button, Spinner } from '@/components/ui'
import type { MfaSetup } from '@/lib/api'

// Two-factor sign-in set-up: the QR code to scan with an authenticator app (or the key to type in), then the first code to confirm.
// Shared by the login screen (an admin's first sign-in) and Account. `start` makes the new secret; `confirm` checks the code.
export function MfaSetupPanel({ start, confirm, trustOption, busyLabel = 'Checking…' }: {
  start: () => Promise<MfaSetup>
  confirm: (code: string, trust: boolean) => Promise<void>
  trustOption?: boolean
  busyLabel?: string
}) {
  const [setup, setSetup] = useState<MfaSetup | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [trust, setTrust] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showKey, setShowKey] = useState(false)

  useEffect(() => {
    start().then(setSetup).catch(e => setError(errMsg(e, 'Could not start the set-up.')))
  }, [])   // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setError(null)
    try { await confirm(code, trust) } catch (err) { setError(errMsg(err, 'That code is not right.')); setCode('') } finally { setBusy(false) }
  }

  if (!setup) return error ? <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p> : <div className="flex justify-center py-4"><Spinner /></div>
  const key = setup.secret.replace(/(.{4})/g, '$1 ').trim()
  return (
    <form onSubmit={submit} className="space-y-3">
      <ol className="text-xs text-slate-600 space-y-1 list-decimal pl-4">
        <li>Open an authenticator app on your phone (Google or Microsoft Authenticator, 1Password, Bitwarden…).</li>
        <li>Add an account and scan this code.</li>
        <li>Type the 6-digit code it shows.</li>
      </ol>
      <div className="flex justify-center">
        <div className="bg-white p-1 rounded border border-slate-200 w-56 h-56 max-w-full [&>svg]:block [&>svg]:w-full [&>svg]:h-full" dangerouslySetInnerHTML={{ __html: setup.qr_svg }} />
      </div>
      <div className="text-center">
        {showKey
          ? <p className="text-xs text-slate-500">Key to type in instead: <code className="font-mono text-slate-800 select-all break-all">{key}</code></p>
          : <button type="button" className="text-xs text-slate-500 underline" onClick={() => setShowKey(true)}>Can't scan? Show the key to type in</button>}
      </div>
      <div>
        <label className="text-xs font-medium text-slate-500 block mb-1">6-digit code</label>
        <Input value={code} onChange={e => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={7} placeholder="123456" autoFocus required />
      </div>
      {trustOption && (
        <label className="flex items-center gap-2 text-xs text-slate-600">
          <input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> Trust this device for 30 days
        </label>
      )}
      {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
      <Button type="submit" className="w-full justify-center" disabled={busy || code.replace(/\D/g, '').length !== 6}>{busy ? busyLabel : 'Turn on two-factor sign-in'}</Button>
    </form>
  )
}

// The recovery codes, shown once: copy or download them before going on.
export function RecoveryCodes({ codes, onDone, doneLabel = 'I have saved them' }: { codes: string[]; onDone: () => void; doneLabel?: string }) {
  const [copied, setCopied] = useState(false)
  const text = `Oikos recovery codes — each works once\n\n${codes.join('\n')}\n`
  const copy = async () => { try { await navigator.clipboard.writeText(text); setCopied(true) } catch { /* the codes are on screen to copy by hand */ } }
  const download = () => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    a.download = 'oikos-recovery-codes.txt'
    a.click()
    URL.revokeObjectURL(a.href)
  }
  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-600">
        <b>Save these recovery codes</b> in your password manager or print them. Each one signs you in once if you lose your phone.
        They are shown only now.
      </p>
      <div className="grid grid-cols-2 gap-1 font-mono text-sm text-slate-800 bg-slate-50 border border-slate-200 rounded p-3 select-all">
        {codes.map(c => <span key={c}>{c}</span>)}
      </div>
      <div className="flex gap-2">
        <Button type="button" size="sm" variant="secondary" onClick={copy}><Copy size={13} /> {copied ? 'Copied' : 'Copy'}</Button>
        <Button type="button" size="sm" variant="secondary" onClick={download}><Download size={13} /> Download</Button>
      </div>
      <Button type="button" className="w-full justify-center" onClick={onDone}>{doneLabel}</Button>
    </div>
  )
}

export const errMsg = (e: unknown, fallback: string) =>
  (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? fallback
