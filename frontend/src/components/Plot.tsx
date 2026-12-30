/* eslint-disable @typescript-eslint/no-explicit-any */
import { useCallback, useEffect, useRef } from 'react'
import PlotlyReact from 'react-plotly.js'
// @ts-expect-error — the build react-plotly.js itself loads (no second copy); it has no types of its own
import PlotlyLib from 'plotly.js/dist/plotly'
import { usePhone } from '@/lib/useMedia'
import { useSettings } from '@/lib/hooks'

// react-plotly.js is CommonJS: depending on the bundler the component is the default export or its .default
const Base: React.ComponentType<any> = (PlotlyReact as any).default ?? PlotlyReact

const Plotly: any = (PlotlyLib as any).default ?? PlotlyLib

/** The app's Plotly chart, with the number separators of App Settings. On a phone it drops the desktop-sized side margins, uses a smaller font, hides the toolbar and turns drag-to-zoom off —
 *  with it on, a finger that starts on a chart zooms it instead of scrolling the page. Tapping still shows the tooltip. */
export default function Plot(props: any) {
  const phone = usePhone()
  // Plotly follows the window's size only. The room for a chart also changes when the side menu opens, so its own box is watched;
  // `contain` keeps the drawn chart's width from holding that box open, which would stop it from ever getting narrower.
  const seen = useRef<ResizeObserver | null>(null)
  useEffect(() => () => seen.current?.disconnect(), [])
  const { onInitialized } = props
  const init = useCallback((fig: any, gd: any) => {
    seen.current?.disconnect()
    let last = gd.clientWidth
    seen.current = new ResizeObserver(() => {
      const w = gd.clientWidth
      if (!w || Math.abs(w - last) < 1) return
      last = w
      requestAnimationFrame(() => { if (gd.isConnected && gd._fullLayout) Promise.resolve(Plotly.Plots.resize(gd)).catch(() => { /* hidden meanwhile */ }) })
    })
    seen.current.observe(gd)
    onInitialized?.(fig, gd)
  }, [onInitialized])
  const box = { onInitialized: init, style: props.style?.width === '100%' ? { ...props.style, contain: 'inline-size' } : props.style }
  const [{ decimalSep, thousandSep }] = useSettings()
  const separators = decimalSep + thousandSep
  if (!phone) return <Base {...props} {...box} layout={{ separators, ...props.layout }} />
  const m = props.layout?.margin ?? {}
  const layout = {
    separators,
    ...props.layout,
    margin: { ...m, l: Math.min(m.l ?? 60, 44), r: Math.min(m.r ?? 20, 14) },
    dragmode: props.layout?.dragmode ?? false,
    font: { size: 11, ...(props.layout?.font ?? {}) },
  }
  const config = { ...props.config, displayModeBar: false, scrollZoom: false }
  return <Base {...props} {...box} layout={layout} config={config} />
}
