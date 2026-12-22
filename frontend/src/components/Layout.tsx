import React, { useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { cn } from '@/lib/utils'
import { type Theme } from '@/lib/theme'
import { useTheme } from '@/lib/themeContext'
import { usePersist } from '@/lib/hooks'
import { PhoneTitleContext } from '@/lib/phoneTitle'
import { useRole } from '@/lib/auth'
import { useCardTables } from '@/lib/useCardTables'
import { logout } from '@/lib/api'
import { queryClient } from '@/lib/queryClient'
import { resetPreferences } from '@/lib/preferences'
import AccountModal from '@/components/AccountModal'
import ChangeNotice from '@/components/ChangeNotice'
import {
  LayoutDashboard, BookOpen, Bell, CalendarCheck, RefreshCw, BarChart2,
  Database, TrendingUp, Download, Wrench, BrainCircuit, PieChart, Newspaper,
  Sun, Moon, Monitor, PanelLeftClose, PanelLeftOpen, HelpCircle, History, Menu, X, LogOut, UserCircle, Undo2,
} from 'lucide-react'
import { useOnChange } from '@/lib/useOnChange'

const THEME_OPTIONS: { value: Theme; icon: React.ReactNode; label: string }[] = [
  { value: 'light',  icon: <Sun    size={13} />, label: 'Light'  },
  { value: 'system', icon: <Monitor size={13} />, label: 'System' },
  { value: 'dark',   icon: <Moon   size={13} />, label: 'Dark'   },
]

// The menu, in groups separated by a thin line: overview, everyday money work, analysis, setup & data, support.
const nav = [
  [
    { to: '/', label: 'Dashboard', icon: LayoutDashboard, exact: true },
    { to: '/alerts', label: 'Alerts', icon: Bell },
    { to: '/plan', label: 'Plan', icon: CalendarCheck },
  ],
  [
    { to: '/register', label: 'Cash Register', icon: BookOpen },
    { to: '/investments', label: 'Investments', icon: PieChart },
    { to: '/recurring', label: 'Recurring', icon: RefreshCw },
  ],
  [
    { to: '/reports', label: 'Reports', icon: BarChart2 },
    { to: '/market-data', label: 'Market Data', icon: TrendingUp },
    { to: '/news', label: 'News', icon: Newspaper },
    { to: '/ai', label: 'AI Assistant', icon: BrainCircuit },
  ],
  [
    { to: '/static-data', label: 'Static Data', icon: Database },
    { to: '/importers', label: 'Importers', icon: Download },
    { to: '/changes', label: 'Change History', icon: Undo2 },
    { to: '/tools', label: 'Tools', icon: Wrench },
  ],
  [
    { to: '/help', label: 'Help', icon: HelpCircle },
    { to: '/releases', label: 'Release Notes', icon: History },
  ],
]

// What a limited or read-only user does not get: the AI Assistant, the Importers and Tools.
const ADMIN_ONLY = ['/ai', '/importers', '/tools']

export default function Layout() {
  const { theme, setTheme } = useTheme()
  const [collapsed, setCollapsed] = usePersist('sidebar_collapsed', false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  const [phoneTitle, setPhoneTitle] = useState('')
  const { isAdmin, canWrite, demo } = useRole()
  const [refused, setRefused] = useState<string | null>(null)
  // A limited or read-only user gets the whole app over their own accounts, except the admin's tools (api/access.py).
  // The Change History is a tool for an admin (Tools → Database); a limited user, who has no Tools, finds their own changes in the menu.
  const menu = nav.map(g => g.filter(n => n.to === '/changes' ? canWrite && !isAdmin : isAdmin || !ADMIN_ONLY.includes(n.to))).filter(g => g.length > 0)
  // Static Data, Market Data and the security / currency pages are read-only for a limited or read-only user: the controls that add, edit, delete, merge,
  // save or download are hidden (index.css, by their icon) while one of these pages is open. The server refuses the changes whatever the screen shows.
  const loc = useLocation()
  const dataPageReadOnly = !isAdmin && /^\/(static-data|market-data|securities|currencies)(\/|$)/.test(loc.pathname)
  React.useEffect(() => {
    document.body.classList.toggle('oikos-readonly-data', dataPageReadOnly)
    return () => document.body.classList.remove('oikos-readonly-data')
  }, [dataPageReadOnly])
  React.useEffect(() => {
    let timer: number | undefined
    const onRefused = (e: Event) => { setRefused(String((e as CustomEvent).detail)); window.clearTimeout(timer); timer = window.setTimeout(() => setRefused(null), 6000) }
    window.addEventListener('oikos-forbidden', onRefused)
    return () => { window.removeEventListener('oikos-forbidden', onRefused); window.clearTimeout(timer) }
  }, [])
  useCardTables()
  const location = useLocation()
  const navigate = useNavigate()

  // Close the mobile drawer whenever the route changes (e.g. after tapping a nav link).
  if (useOnChange(location.pathname)) { setMobileOpen(false); setPhoneTitle('') }
  // The app bar's title: what the page's header says, else the menu entry for this address.
  const barTitle = phoneTitle || menu.flat().find(n => 'exact' in n && n.exact ? location.pathname === n.to : location.pathname.startsWith(n.to))?.label || 'Oikos'

  const handleLogout = async () => {
    try { await logout() } catch { /* revoke server-side if reachable; proceed regardless */ }
    queryClient.clear()
    resetPreferences()
    navigate('/login', { replace: true })
  }

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* Phone app bar — the menu button and the page's title; hidden on desktop, where the sidebar is always part of the normal flex flow instead. */}
      <div className="md:hidden fixed top-0 inset-x-0 z-30 box-content h-14 pt-[env(safe-area-inset-top)] pl-[max(0.25rem,env(safe-area-inset-left))] pr-3 flex items-center gap-1 bg-slate-900 text-white shadow-md">
        <button onClick={() => setMobileOpen(true)} title="Open menu" aria-label="Open menu" className="flex items-center justify-center w-11 h-11 rounded-md active:bg-slate-700">
          <Menu size={20} />
        </button>
        <span className="text-base font-semibold truncate">{barTitle}</span>
      </div>

      {/* Backdrop, mobile-only, shown while the drawer is open */}
      {mobileOpen && (
        <div
          className="md:hidden fixed inset-0 z-30 bg-black/40"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Sidebar — static in the flex flow on desktop; a fixed off-canvas drawer
          (slides in over the content) below the md breakpoint. */}
      <aside className={cn(
        'flex flex-col shrink-0 bg-slate-900 text-slate-100 overflow-y-auto overflow-x-hidden transition-[width] duration-200',
        'fixed inset-y-0 left-0 z-40 w-[220px] transition-transform duration-200 md:static md:transition-[width]',
        mobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0',
        collapsed ? 'md:w-14' : 'md:w-[220px]',
      )}>
        <div className={cn('flex items-center border-b border-slate-700 py-4 px-5 justify-between', collapsed && 'md:justify-center md:px-2')}>
          <div className={cn('flex items-center gap-2', collapsed && 'md:hidden')}>
            <img src="/logo.png" alt="A²360 Consulting" className="w-8 h-8 shrink-0 object-contain" />
            <div className="leading-tight">
              <div className="text-base font-bold tracking-tight text-white">Oikos</div>
              <div className="text-[10px] text-slate-400 tracking-wide">Finance</div>
            </div>
          </div>
          {collapsed && <img src="/logo.png" alt="A²360 Consulting" className="hidden md:block w-7 h-7 object-contain" />}
          <button
            onClick={() => (mobileOpen ? setMobileOpen(false) : setCollapsed(true))}
            title="Collapse sidebar"
            className={cn('text-slate-400 hover:text-white shrink-0', collapsed && 'md:hidden')}
          >
            <X size={17} className="md:hidden" />
            <PanelLeftClose size={17} className="hidden md:block" />
          </button>
        </div>
        {collapsed && (
          <button
            onClick={() => setCollapsed(false)}
            title="Expand sidebar"
            className="hidden md:flex items-center justify-center py-2 text-slate-400 hover:text-white hover:bg-slate-700 border-b border-slate-700"
          >
            <PanelLeftOpen size={17} />
          </button>
        )}
        <nav className="oikos-menu flex-1 px-2 py-3 space-y-0.5">
          {menu.map((group, gi) => (
            <div key={gi} className={cn('space-y-0.5', gi > 0 && 'mt-2 pt-2 border-t border-slate-700/70')}>
              {group.map(({ to, label, icon: Icon, ...rest }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={'exact' in rest ? rest.exact : undefined}
                  title={collapsed ? label : undefined}
                  className={({ isActive }) =>
                    cn(
                      'flex items-center gap-2.5 px-3 py-2 pointer-coarse:py-3 rounded-md text-sm font-medium transition-colors',
                      collapsed && 'md:justify-center md:px-0',
                      isActive
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-300 hover:bg-slate-700 hover:text-white',
                    )
                  }
                >
                  <Icon size={16} />
                  <span className={collapsed ? 'md:hidden' : undefined}>{label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className={cn('px-4 py-3 border-t border-slate-700 space-y-2', collapsed && 'md:hidden')}>
          <div className="flex items-center gap-3">
            {!demo && (
              <button onClick={() => setAccountOpen(true)} className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-white">
                <UserCircle size={13} /> Account
              </button>
            )}
            <button onClick={handleLogout} className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-white">
              <LogOut size={13} /> Log out
            </button>
          </div>
          <div className="flex rounded-md overflow-hidden border border-slate-600">
            {THEME_OPTIONS.map(opt => (
              <button
                key={opt.value}
                onClick={() => setTheme(opt.value)}
                title={opt.label}
                className={cn(
                  'flex-1 flex items-center justify-center py-1 transition-colors',
                  theme === opt.value
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:bg-slate-700 hover:text-slate-200'
                )}
              >
                {opt.icon}
              </button>
            ))}
          </div>
          <a href="https://allabout360c.com" target="_blank" rel="noopener noreferrer" className="text-xs text-slate-400 hover:text-white block">
            allabout360c.com
          </a>
          <a href="https://allabout360c.com/oikos/" target="_blank" rel="noopener noreferrer" className="text-xs text-slate-400 hover:text-white block">
            About Oikos
          </a>
          <a href="mailto:info@allabout360c.com" className="text-xs text-slate-400 hover:text-white block">
            info@allabout360c.com
          </a>
          <p className="text-xs text-slate-600" title={__GIT_DATE__ ? `${__APP_VERSION__ ? `Release ${__APP_VERSION__} — ` : ''}built from commit ${__GIT_HASH__} on ${__GIT_DATE__}` : undefined}>
            {__APP_VERSION__ || `${__GIT_HASH__}${__GIT_DATE__ ? ` · ${__GIT_DATE__}` : ''}`}
          </p>
          {window.location.protocol === 'https:' && window.location.hostname !== 'localhost' && (
            <a
              href={`http://${window.location.hostname}:8444/ca.crt`}
              className="text-xs text-slate-400 hover:text-blue-400 underline leading-tight"
              title="Download & install the CA certificate to trust this app on this device"
            >
              Install CA cert
            </a>
          )}
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 min-w-0 overflow-y-auto overscroll-contain bg-slate-50 pt-[calc(3.5rem+env(safe-area-inset-top))] md:pt-0 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
        {demo && (
          <div className="sticky top-0 z-20 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-amber-50 border-b border-amber-200 text-amber-900 text-xs px-4 py-1.5 text-center">
            <span><b>Demo</b> with made-up data. Look around: changes, Tools, Importers and the AI Assistant are off here.</span>
            <a className="underline hover:text-amber-700" href="https://github.com/atsob/Oikos" target="_blank" rel="noreferrer">Get Oikos for your own server</a>
            <a className="underline hover:text-amber-700" href="https://youtu.be/S_TY7MmHlQo" target="_blank" rel="noreferrer">▶ 60-second tour</a>
            <a className="underline hover:text-amber-700" href="https://allabout360c.com/oikos/" target="_blank" rel="noreferrer">About Oikos</a>
          </div>
        )}
        {refused && (
          <div role="alert" className="sticky top-0 z-30 flex items-start justify-between gap-3 bg-red-50 border-b border-red-200 text-red-700 text-sm px-4 py-2">
            <span>{refused}</span>
            <button className="text-red-400 hover:text-red-600" onClick={() => setRefused(null)} aria-label="Dismiss">✕</button>
          </div>
        )}
        <PhoneTitleContext.Provider value={setPhoneTitle}>
          <Outlet />
        </PhoneTitleContext.Provider>
      </main>
      <ChangeNotice />

      {accountOpen && !demo && <AccountModal onClose={() => setAccountOpen(false)} />}
    </div>
  )
}
