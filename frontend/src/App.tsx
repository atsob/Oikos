import { Component, useEffect, type ReactNode } from 'react'
import { BrowserRouter, Routes, Route, Outlet, Navigate } from 'react-router-dom'
import { useRole } from '@/lib/auth'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { useSettings } from '@/lib/hooks'
import { setReportingFx } from '@/lib/settings'
import { getCurrenciesMaster } from '@/lib/api'
import { queryClient } from '@/lib/queryClient'
import RequireAuth from '@/components/RequireAuth'
import Login from '@/pages/Login'
import DashboardAccounts from '@/pages/DashboardAccounts'

class ErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null }
  static getDerivedStateFromError(e: Error) { return { error: e.message } }
  render() {
    if (this.state.error) {
      return (
        <div className="p-8 text-red-600">
          <p className="font-semibold">Page error:</p>
          <pre className="text-xs mt-2 whitespace-pre-wrap">{this.state.error}</pre>
          <button className="mt-4 text-sm underline" onClick={() => this.setState({ error: null })}>Retry</button>
        </div>
      )
    }
    return this.props.children
  }
}
import { ThemeProvider } from '@/lib/theme'
import Layout from '@/components/Layout'
import Dashboard from '@/pages/Dashboard'
import Register from '@/pages/Register'
import Reports from '@/pages/Reports'
import StaticData from '@/pages/StaticData'
import MarketData from '@/pages/MarketData'
import News from '@/pages/News'
import Importers from '@/pages/Importers'
import Tools from '@/pages/Tools'
import AIAssistant from '@/pages/AIAssistant'
import Recurring from '@/pages/Recurring'
import Investments from '@/pages/Investments'
import SecurityDetail from '@/pages/SecurityDetail'
import CurrencyDetail from '@/pages/CurrencyDetail'
import Alerts from '@/pages/Alerts'
import Plan from '@/pages/Plan'
import Changes from '@/pages/Changes'
import Help from '@/pages/Help'
import Releases from '@/pages/Releases'

// Keeps the reporting FX rate in sync with the selected reporting currency
function ReportingFxSync() {
  const [{ reportingCurrency }] = useSettings()
  const { data: currencies = [] } = useQuery<Record<string, unknown>[]>({
    queryKey: ['currencies-master'],
    queryFn: getCurrenciesMaster,
    staleTime: 5 * 60_000,
  })

  useEffect(() => {
    if (reportingCurrency === 'EUR') { setReportingFx(1.0, 'EUR'); return }
    const found = currencies.find(c => String(c.code) === reportingCurrency)
    if (found?.latest_rate != null) setReportingFx(Number(found.latest_rate), reportingCurrency)
  }, [reportingCurrency, currencies])

  return null
}

// Pages only an admin can use (api/access.py): the AI Assistant, the Importers and Tools. A limited or read-only user is sent to the Cash Register.
function AdminOnly() {
  const { isAdmin, isLoading } = useRole()
  if (isLoading) return null
  return isAdmin ? <Outlet /> : <Navigate to="/register" replace />
}

function Home() {
  return <ErrorBoundary><Dashboard /></ErrorBoundary>
}

export default function App() {
  return (
    <ThemeProvider>
    <QueryClientProvider client={queryClient}>
      <ReportingFxSync />
      <BrowserRouter>
        <Routes>
          <Route path="login" element={<Login />} />
          <Route element={<RequireAuth />}>
            <Route element={<Layout />}>
              <Route index element={<Home />} />
              <Route path="register" element={<ErrorBoundary><Register /></ErrorBoundary>} />
              <Route path="investments" element={<ErrorBoundary><Investments /></ErrorBoundary>} />
              <Route path="help" element={<ErrorBoundary><Help /></ErrorBoundary>} />
              <Route path="releases" element={<ErrorBoundary><Releases /></ErrorBoundary>} />
              <Route path="dashboard/:group" element={<ErrorBoundary><DashboardAccounts /></ErrorBoundary>} />
              <Route path="recurring" element={<ErrorBoundary><Recurring /></ErrorBoundary>} />
              <Route path="reports" element={<ErrorBoundary><Reports /></ErrorBoundary>} />
              <Route path="static-data" element={<ErrorBoundary><StaticData /></ErrorBoundary>} />
              <Route path="market-data" element={<ErrorBoundary><MarketData /></ErrorBoundary>} />
              <Route path="news" element={<ErrorBoundary><News /></ErrorBoundary>} />
              <Route path="securities/:id" element={<ErrorBoundary><SecurityDetail /></ErrorBoundary>} />
              <Route path="currencies/:id" element={<ErrorBoundary><CurrencyDetail /></ErrorBoundary>} />
              <Route path="alerts" element={<ErrorBoundary><Alerts /></ErrorBoundary>} />
              <Route path="plan" element={<ErrorBoundary><Plan /></ErrorBoundary>} />
              <Route path="changes" element={<ErrorBoundary><Changes /></ErrorBoundary>} />
              <Route element={<AdminOnly />}>
                <Route path="importers" element={<ErrorBoundary><Importers /></ErrorBoundary>} />
                <Route path="tools" element={<ErrorBoundary><Tools /></ErrorBoundary>} />
                <Route path="ai" element={<ErrorBoundary><AIAssistant /></ErrorBoundary>} />
              </Route>
            </Route>
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
    </ThemeProvider>
  )
}
