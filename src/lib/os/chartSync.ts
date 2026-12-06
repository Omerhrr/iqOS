// Keeps the main chart and every indicator sub-pane on the SAME window, INCLUDING the empty space to the right of the newest bar (the chart's shift): scroll or zoom any one of them and the rest follow.
// It syncs by LOGICAL range shifted by each pane's own index offset for the same bar time, so panes with a different bar count still line up, and the right-hand shift carries over (a time-range sync cannot,
// because a time range stops at the last bar).
import type { IChartApi, ISeriesApi, LogicalRange, SeriesType, Time } from 'lightweight-charts'

/** empty bars kept right of the newest bar on the main chart AND every sub-pane (they must match or the panes drag the main chart's gap away) */
export const SHIFT_BARS = 25

interface Entry { chart: IChartApi; isMain: boolean; off: () => void; series?: () => ISeriesApi<SeriesType> | undefined }
const entries = new Set<Entry>()
let busy = false
/** a range change only travels to the other panes while the USER is dragging / wheeling / pinching that chart (or a control asked for it with syncNow). A data refresh, a setData or an
 * alignToMain also changes a pane's range - letting those echo back used to yank the main chart to the pane's default window, so a drag snapped straight back. */
const activeUntil = new WeakMap<IChartApi, number>()
const markActive = (c: IChartApi, ms: number) => { activeUntil.set(c, Math.max(activeUntil.get(c) ?? 0, Date.now() + ms)) }
const isActive = (c: IChartApi) => (activeUntil.get(c) ?? 0) > Date.now()
/** push this chart's window to every other pane now (Fit / reset buttons, chart-type switch) */
export function syncNow(chart: IChartApi) { markActive(chart, 400); push(chart) }

const near = (a: LogicalRange | null, b: LogicalRange) => !!a && Math.abs(a.from - b.from) < 0.01 && Math.abs(a.to - b.to) < 0.01

/** The logical range `src` shows, expressed in `dst`'s own bar indexes (anchored on a bar time both charts have). */
function mapRange(src: IChartApi, dst: IChartApi): LogicalRange | null {
  const lr = src.timeScale().getVisibleLogicalRange()
  const tr = src.timeScale().getVisibleRange()
  if (!lr || !tr) return null
  const a = src.timeScale().timeToIndex(tr.to, true)
  const b = dst.timeScale().timeToIndex(tr.to, true)
  if (a === null || b === null) return null
  const d = (b as number) - (a as number)
  return { from: (lr.from + d) as LogicalRange["from"], to: (lr.to + d) as LogicalRange["to"] }
}

function push(from: IChartApi) {
  if (busy) return
  busy = true
  try {
    for (const e of entries) {
      if (e.chart === from) continue
      try {
        const m = mapRange(from, e.chart)
        if (m && !near(e.chart.timeScale().getVisibleLogicalRange(), m)) e.chart.timeScale().setVisibleLogicalRange(m)
      } catch { /* that pane has no data in the window yet */ }
    }
  } finally { busy = false }
}

let xBusy = false
/** Hover on one chart draws the vertical crosshair on every other chart at the same bar time (so an indicator move lines up with the candle above it). */
function pushCrosshair(from: IChartApi, time: Time | undefined) {
  if (xBusy) return
  xBusy = true
  try {
    for (const e of entries) {
      if (e.chart === from) continue
      try {
        const s = e.series?.()
        if (!s || time === undefined) { e.chart.clearCrosshairPosition(); continue }
        const idx = e.chart.timeScale().timeToIndex(time, true)
        const d = idx === null ? null : (s.dataByIndex(idx as number, 0) as { value?: number; close?: number } | null)
        const price = d?.value ?? d?.close ?? 0
        e.chart.setCrosshairPosition(Number.isFinite(price) ? price : 0, time, s)
      } catch { /* pane has no data yet */ }
    }
  } finally { xBusy = false }
}

/** Register a chart; returns the unregister function. The main chart leads when a pane first loads (alignToMain). `series` = any series of this chart (anchors the linked crosshair). */
export function registerSyncChart(chart: IChartApi, isMain = false, series?: () => ISeriesApi<SeriesType> | undefined): () => void {
  const handler = () => { if (isActive(chart)) push(chart) }
  const el = (() => { try { return chart.chartElement() } catch { return null } })()
  const down = () => { markActive(chart, 60_000) }          // held until pointer-up (+ a short tail for kinetic scroll)
  const up = () => { activeUntil.set(chart, Date.now() + 600) }
  const wheel = () => { markActive(chart, 600) }
  el?.addEventListener('pointerdown', down)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', up)
  el?.addEventListener('wheel', wheel, { passive: true })
  el?.addEventListener('touchstart', down, { passive: true })
  el?.addEventListener('touchend', up, { passive: true })
  const xHandler = (p: { time?: Time }) => pushCrosshair(chart, p.time)
  chart.timeScale().subscribeVisibleLogicalRangeChange(handler)
  chart.subscribeCrosshairMove(xHandler)
  const e: Entry = { chart, isMain, series, off: () => { try { chart.timeScale().unsubscribeVisibleLogicalRangeChange(handler); chart.unsubscribeCrosshairMove(xHandler) } catch { /* chart already removed */ } el?.removeEventListener('pointerdown', down); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); el?.removeEventListener('wheel', wheel); el?.removeEventListener('touchstart', down); el?.removeEventListener('touchend', up) } }
  entries.add(e)
  return () => { e.off(); entries.delete(e) }
}

/** Snap one pane to the main chart's current window (call after the pane's data is set). */
export function alignToMain(chart: IChartApi) {
  for (const e of entries) {
    if (!e.isMain || e.chart === chart) continue
    try {
      const m = mapRange(e.chart, chart)
      if (m) chart.timeScale().setVisibleLogicalRange(m)
    } catch { /* no data yet */ }
    return
  }
}
