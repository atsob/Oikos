import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardBody, Input, Button } from '@/components/ui'
import { login, loginCode, loginSetup, loginSetupConfirm, getMe, getDemo, demoSignIn, type LoginResult } from '@/lib/api'
import { initPreferences, resetPreferences } from '@/lib/preferences'
import { MfaSetupPanel, RecoveryCodes } from '@/components/MfaSetup'
import { errMsg } from '@/lib/errMsg'

// Sign-in: the password, then — with two-factor sign-in — the authenticator's code (or a recovery code), or for an admin who has
// not set it up yet, the set-up itself and the recovery codes. 'unprotected': an admin is in with the password alone, because the
// server has nowhere safe to keep the two-factor key; they are told why before going on.
type Step = 'password' | 'code' | 'setup' | 'codes' | 'unprotected'

export default function Login() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [step, setStep] = useState<Step>('password')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [useRecovery, setUseRecovery] = useState(false)
  const [trust, setTrust] = useState(false)
  const [codes, setCodes] = useState<string[]>([])
  const [whyUnprotected, setWhyUnprotected] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  // Already logged in (e.g. navigated here directly with a live session) — skip the form.
  const { data: me } = useQuery({ queryKey: ['auth-me'], queryFn: getMe, retry: false })
  useEffect(() => { if (me && step !== 'codes' && step !== 'unprotected') navigate('/', { replace: true }) }, [me, navigate, step])

  // The public demo: no password form, one button signs the visitor in as the read-only demo user.
  // Local state, not the query cache: a 401 elsewhere on this page clears that cache (lib/api.ts), and the button would vanish with it.
  const [isDemo, setIsDemo] = useState(false)
  useEffect(() => { getDemo().then(d => setIsDemo(!!d.demo)).catch(() => {}) }, [])
  const handleDemo = async () => {
    setSubmitting(true); setError(null)
    try { await demoSignIn(); await enter() }
    catch (err: unknown) { setError(errMsg(err, 'The demo is not available right now.')) }
    finally { setSubmitting(false) }
  }

  const enter = async () => {
    resetPreferences()                 // what the last person here had set is not theirs
    await initPreferences()
    await qc.invalidateQueries({ queryKey: ['auth-me'] })
    navigate('/', { replace: true })
  }

  const signedIn = async (r: LoginResult) => {
    if (r.recovery_codes?.length) { setCodes(r.recovery_codes); setStep('codes'); return }
    if (r.recovery_left != null) {
      window.alert(r.recovery_left
        ? `Signed in with a recovery code. ${r.recovery_left} left — make new ones in Account if you are running low.`
        : 'Signed in with your last recovery code. Make new ones in Account now.')
    }
    if (r.mfa_unavailable) { setWhyUnprotected(r.mfa_unavailable); setStep('unprotected'); return }
    await enter()
  }

  const handlePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitting(true); setError(null); setNotice(null)
    try {
      const r = await login(username, password)
      setPassword('')
      if (r.mfa === 'code') { setStep('code'); return }
      if (r.mfa === 'setup') { setStep('setup'); return }
      await signedIn(r)
    } catch (err: unknown) {
      setError(errMsg(err, 'Login failed'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCode = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitting(true); setError(null)
    try {
      await signedIn(await loginCode(code, trust))
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status
      setCode('')
      if (status === 401 && /took too long/.test(errMsg(err, ''))) { setStep('password'); setNotice(errMsg(err, '')) }
      else setError(errMsg(err, 'That code is not right.'))
    } finally {
      setSubmitting(false)
    }
  }

  const restart = () => { setStep('password'); setCode(''); setError(null); setUseRecovery(false) }

  return (
    <div className="min-h-dvh flex items-center justify-center bg-slate-50 px-4">
      <Card className="w-full max-w-sm">
        <CardBody className="space-y-5">
          <div className="flex flex-col items-center gap-2 text-center">
            <img src="/logo.png" alt="A²360 Consulting" className="w-10 h-10 object-contain" />
            <div>
              <div className="text-lg font-bold tracking-tight text-slate-900">Oikos</div>
              <div className="text-xs text-slate-500">Finance</div>
            </div>
          </div>

          {isDemo && (
            <div className="space-y-3 text-center">
              <p className="text-sm text-slate-700">This is the public demo of Oikos, the self-hosted personal finance app.</p>
              <p className="text-xs text-slate-500">
                Every figure is made up and rebuilt each night. You can look at everything a read-only user sees; changes, Tools, Importers
                and the AI Assistant are off here.
              </p>
              {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
              <Button className="w-full justify-center" onClick={handleDemo} disabled={submitting}>
                {submitting ? 'Opening…' : 'Try the demo'}
              </Button>
              <a className="block text-xs text-blue-600 underline" href="https://github.com/atsob/Oikos" target="_blank" rel="noreferrer">
                Get Oikos for your own server
              </a>
              <p className="text-xs text-slate-500">
                <a className="text-blue-600 underline" href="https://youtu.be/S_TY7MmHlQo" target="_blank" rel="noreferrer">▶ 60-second tour</a>
                {' · '}
                <a className="text-blue-600 underline" href="https://allabout360c.com/oikos/" target="_blank" rel="noreferrer">About Oikos</a>
              </p>
            </div>
          )}

          {!isDemo && step === 'password' && (
            <form onSubmit={handlePassword} className="space-y-3">
              {notice && <p className="text-xs text-amber-700 bg-amber-50 rounded px-3 py-2">{notice}</p>}
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Username</label>
                <Input value={username} onChange={e => setUsername(e.target.value)} autoFocus required autoComplete="username" />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-500 block mb-1">Password</label>
                <Input type="password" value={password} onChange={e => setPassword(e.target.value)} required autoComplete="current-password" />
              </div>
              {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
              <Button type="submit" className="w-full justify-center" disabled={submitting}>
                {submitting ? 'Signing in…' : 'Sign in'}
              </Button>
            </form>
          )}

          {step === 'code' && (
            <form onSubmit={handleCode} className="space-y-3">
              <p className="text-sm font-semibold text-slate-700">Two-factor sign-in</p>
              <p className="text-xs text-slate-500">
                {useRecovery ? 'Type one of your recovery codes. Each works once.' : 'Type the 6-digit code from your authenticator app.'}
              </p>
              <Input key={useRecovery ? 'r' : 'c'} value={code} onChange={e => setCode(e.target.value)} autoFocus required
                inputMode={useRecovery ? 'text' : 'numeric'} autoComplete="one-time-code"
                placeholder={useRecovery ? 'xxxxx-xxxxx' : '123456'} maxLength={useRecovery ? 14 : 7} />
              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> Trust this device for 30 days
              </label>
              {error && <p className="text-xs text-red-600 bg-red-50 rounded px-3 py-2">{error}</p>}
              <Button type="submit" className="w-full justify-center" disabled={submitting}>{submitting ? 'Checking…' : 'Verify'}</Button>
              <div className="flex justify-between text-xs">
                <button type="button" className="text-slate-500 underline" onClick={() => { setUseRecovery(!useRecovery); setCode(''); setError(null) }}>
                  {useRecovery ? 'Use the authenticator code' : 'Lost your phone? Use a recovery code'}
                </button>
                <button type="button" className="text-slate-400 hover:text-slate-600" onClick={restart}>Back</button>
              </div>
            </form>
          )}

          {step === 'setup' && (
            <div className="space-y-3">
              <p className="text-sm font-semibold text-slate-700">Set up two-factor sign-in</p>
              <p className="text-xs text-slate-500">Admins need a code from their phone as well as the password. This takes a minute, once.</p>
              <MfaSetupPanel trustOption start={loginSetup}
                confirm={async (c, t) => { await signedIn(await loginSetupConfirm(c, t)) }} />
              <button type="button" className="text-xs text-slate-400 hover:text-slate-600" onClick={restart}>Back</button>
            </div>
          )}

          {step === 'unprotected' && (
            <div className="space-y-3">
              <p className="text-sm font-semibold text-amber-700">Your password is the only protection</p>
              <p className="text-xs text-slate-600">
                Admins should sign in with a code from their phone as well, but this server cannot offer it yet.
              </p>
              <p className="text-xs text-amber-700 bg-amber-50 rounded px-3 py-2">{whyUnprotected}</p>
              <Button className="w-full justify-center" onClick={enter}>Continue without it</Button>
            </div>
          )}

          {step === 'codes' && (
            <div className="space-y-3">
              <p className="text-sm font-semibold text-green-700">Two-factor sign-in is on</p>
              <RecoveryCodes codes={codes} onDone={enter} doneLabel="I have saved them — continue" />
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  )
}
