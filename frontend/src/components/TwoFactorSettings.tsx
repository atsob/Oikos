import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ShieldCheck, Trash2 } from 'lucide-react'
import { Input, Button, Spinner } from '@/components/ui'
import { getMfa, mfaSetup, mfaSetupConfirm, mfaNewRecoveryCodes, mfaDisable, mfaForgetDevice } from '@/lib/api'
import { fmtDateTime } from '@/lib/utils'
import { MfaSetupPanel, RecoveryCodes } from '@/components/MfaSetup'
import { errMsg } from '@/lib/errMsg'

// Account → Two-factor sign-in: turn it on, new recovery codes, trusted devices, and (when not required) turn it off.
export default function TwoFactorSettings() {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({ queryKey: ['auth-mfa'], queryFn: getMfa })
  const [mode, setMode] = useState<'idle' | 'setup' | 'newcodes' | 'disable'>('idle')
  const [codes, setCodes] = useState<string[] | null>(null)
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const refresh = () => qc.invalidateQueries({ queryKey: ['auth-mfa'] })
  const reset = () => { setMode('idle'); setInput(''); setError(null) }

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null)
    try { await fn() } catch (e) { setError(errMsg(e, 'That did not work.')) } finally { setBusy(false) }
  }

  if (isLoading || !data) return <div className="flex justify-center py-2"><Spinner /></div>
  return (
    <div>
      <h3 className="text-sm font-semibold text-slate-700 mb-1 flex items-center gap-1.5">
        <ShieldCheck size={15} className={data.enabled ? 'text-green-600' : 'text-slate-400'} /> Two-factor sign-in
      </h3>
      <p className="text-xs text-slate-500 mb-2">
        {data.enabled
          ? <>On since {fmtDateTime(data.enabled_at)}. Signing in asks for a code from your authenticator app after the password. {data.recovery_left} recovery code{data.recovery_left === 1 ? '' : 's'} left.</>
          : <>Off. With it on, signing in also asks for a 6-digit code from an authenticator app on your phone.</>}
        {data.required && ' Required for admins.'}
      </p>
      {!data.available && !data.enabled && <p className="text-xs text-amber-700 bg-amber-50 rounded px-3 py-2 mb-2">{data.unavailable_reason}</p>}

      {codes ? (
        <RecoveryCodes codes={codes} onDone={() => { setCodes(null); reset(); refresh() }} doneLabel="Done" />
      ) : mode === 'setup' ? (
        <div className="border border-slate-200 rounded-lg p-3 bg-slate-50 space-y-2">
          <MfaSetupPanel start={mfaSetup} confirm={async c => { const r = await mfaSetupConfirm(c); setCodes(r.recovery_codes) }} />
          <button type="button" className="text-xs text-slate-400 hover:text-slate-600" onClick={reset}>Cancel</button>
        </div>
      ) : mode === 'newcodes' || mode === 'disable' ? (
        <form className="border border-slate-200 rounded-lg p-3 bg-slate-50 space-y-2" onSubmit={e => {
          e.preventDefault()
          run(async () => {
            if (mode === 'newcodes') setCodes((await mfaNewRecoveryCodes(input)).recovery_codes)
            else { await mfaDisable(input); reset(); refresh() }
          })
        }}>
          <label className="text-xs font-medium text-slate-500 block">
            {mode === 'newcodes' ? 'A current 6-digit code from your authenticator (the old recovery codes stop working)' : 'Your password, to turn two-factor sign-in off'}
            <Input type={mode === 'disable' ? 'password' : 'text'} inputMode={mode === 'newcodes' ? 'numeric' : undefined} value={input}
              onChange={e => setInput(e.target.value)} autoFocus required className="mt-1" />
          </label>
          {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant={mode === 'disable' ? 'destructive' : 'primary'} disabled={busy}>{mode === 'newcodes' ? 'Make new codes' : 'Turn off'}</Button>
            <Button type="button" size="sm" variant="secondary" onClick={reset}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          {!data.enabled && data.available && <Button size="sm" onClick={() => setMode('setup')}>Turn on</Button>}
          {data.enabled && <Button size="sm" variant="secondary" onClick={() => setMode('newcodes')}>New recovery codes</Button>}
          {data.enabled && !data.required && <Button size="sm" variant="secondary" onClick={() => setMode('disable')}>Turn off</Button>}
        </div>
      )}

      {data.enabled && data.devices.length > 0 && !codes && (
        <div className="mt-3">
          <p className="text-xs font-medium text-slate-500 mb-1">Trusted devices — they skip the code until the date shown</p>
          <div className="space-y-1">
            {data.devices.map(d => (
              <div key={d.id} className="flex items-center justify-between text-xs px-2 py-1 rounded hover:bg-slate-50 gap-2">
                <span className="text-slate-700">{d.label}{d.this_device && <span className="text-slate-400"> (this device)</span>}
                  <span className="text-slate-400"> · last used {fmtDateTime(d.last_used_at ?? d.created_at)} · until {fmtDateTime(d.expires_at)}</span></span>
                <button title="Forget this device" className="text-slate-300 hover:text-red-500" onClick={() => run(async () => { await mfaForgetDevice(d.id); refresh() })}><Trash2 size={13} /></button>
              </div>
            ))}
          </div>
          {data.devices.length > 1 && <button type="button" className="text-xs text-slate-500 underline mt-1" onClick={() => run(async () => { await mfaForgetDevice(); refresh() })}>Forget all</button>}
        </div>
      )}
      {error && mode === 'idle' && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2 mt-2">{error}</p>}
    </div>
  )
}
