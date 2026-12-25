import { getPreferences, setPreference } from './api'

// Server-backed UI preference store. localStorage is scoped per browser origin
// (and can be evicted by the browser, e.g. Safari's storage eviction), so it
// doesn't survive being accessed via a different hostname/IP or after a long
// idle period. This module mirrors the same key/value pairs to the backend
// (User_Preferences table) so they follow the user across devices/origins,
// while still hydrating instantly from localStorage on first paint.

const CACHE_KEY = 'oikos-prefs-cache'

let _cache: Record<string, unknown> = {}
try {
  const raw = localStorage.getItem(CACHE_KEY)
  if (raw) _cache = JSON.parse(raw)
} catch { /* ignore */ }

let _loaded = false
// Set before the server's preferences arrived (a link that opens a tab, say): saved there already, so what arrives must not undo it
const _early = new Set<string>()

type Listener = (key: string) => void
const _listeners = new Set<Listener>()

function persistCache() {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(_cache)) } catch { /* ignore */ }
}

export function initPreferences(): Promise<void> {
  return getPreferences()
    .then(remote => {
      const kept = Object.fromEntries([..._early].filter(k => k in _cache).map(k => [k, _cache[k]]))
      _cache = { ..._cache, ...remote, ...kept }
      persistCache()
    })
    .catch(() => { /* offline / backend unavailable — fall back to local cache */ })
    .finally(() => {
      _loaded = true
      _early.clear()
      _listeners.forEach(fn => fn('*'))
    })
}

/** Forget everything kept for the person who was signed in — the local copy of their preferences and the few screen settings kept only in this browser — so the next person to
 *  sign in here starts from their own, not the previous one's. Called on sign-in and sign-out; initPreferences() then loads the new user's. */
export function resetPreferences(): void {
  _cache = {}
  _loaded = false
  _early.clear()
  try {
    localStorage.removeItem(CACHE_KEY)
    for (const k of Object.keys(localStorage)) if (k.startsWith('oikos-') && k !== 'oikos-theme') localStorage.removeItem(k)
  } catch { /* ignore */ }
  _listeners.forEach(fn => fn('*'))
}

export function isPreferencesLoaded(): boolean {
  return _loaded
}

export function getPref<T>(key: string, defaultVal: T): T {
  return key in _cache ? (_cache[key] as T) : defaultVal
}

export function setPref<T>(key: string, value: T): void {
  _cache[key] = value
  if (!_loaded) _early.add(key)
  persistCache()
  _listeners.forEach(fn => fn(key))
  setPreference(key, value).catch(() => { /* will retry via next initPreferences() reconcile */ })
}

export function subscribePref(fn: Listener): () => void {
  _listeners.add(fn)
  return () => _listeners.delete(fn)
}
