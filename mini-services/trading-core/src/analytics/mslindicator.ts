// MSL custom indicators: an MSL script that calls plot.* is run once per bar (the same evaluator the strategies use) and the
// per-bar plot output is stitched into an IndicatorOutput, so a saved script behaves like any built-in indicator.
import { parseStrategyScript, evaluateStrategyScript, clearMslState, listScriptInputs, sanitizeInputOverrides, type MslInputValue, type MslPlotOut } from './strategylang'
import { TIMEFRAME_SECONDS, type Candle, type IndicatorOutput, type IndicatorMarker, type IndicatorParamDef, type IndicatorCategory, type IndicatorLine, type Timeframe } from '../types'
import type { MslSeriesCtx } from './strategylang'
import { backtestBars } from './btbars'
import { checkBudget } from '../lib/budget'


/** what an indicator/chart-type script may read besides its own pair's candles */
export interface MslIndCtx {
  asset?: string
  /** this pair's candles on ANOTHER timeframe (for ind.rsi(14, "1h") ...) */
  candlesFor?: (tf: string) => Candle[] | undefined
  /** ANOTHER pair's candles on this timeframe (smt.* / xp.*) */
  partnerCandles?: (asset: string) => Candle[] | undefined
}

/** Builds the per-bar series context with NO look-ahead: own bars up to i, higher-timeframe bars only once CLOSED by the end of bar i, partner bars that opened at or before bar i. */
function makeBarCtx(cs: Candle[], tfSec: number, ctx?: MslIndCtx): (i: number) => { series: MslSeriesCtx; seriesFor: (tf: string) => MslSeriesCtx | undefined } {
  const o = cs.map((x) => x.open), h = cs.map((x) => x.high), l = cs.map((x) => x.low), c = cs.map((x) => x.close), v = cs.map((x) => x.volume ?? 0), t = cs.map((x) => x.time)
  const toSeries = (a: Candle[], hi: number): MslSeriesCtx => ({ open: a.slice(0, hi).map((x) => x.open), high: a.slice(0, hi).map((x) => x.high), low: a.slice(0, hi).map((x) => x.low), close: a.slice(0, hi).map((x) => x.close), volume: a.slice(0, hi).map((x) => x.volume ?? 0), time: a.slice(0, hi).map((x) => x.time) })
  const tfCache = new Map<string, Candle[] | null>()
  const partnerCache = new Map<string, Candle[] | null>()
  const upper = (a: Candle[], lim: number, span: number): number => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].time + span <= lim) lo = m + 1; else hi = m } return lo }
  return (i) => {
    const series: MslSeriesCtx = { asset: ctx?.asset, open: o.slice(0, i + 1), high: h.slice(0, i + 1), low: l.slice(0, i + 1), close: c.slice(0, i + 1), volume: v.slice(0, i + 1), time: t.slice(0, i + 1) }
    if (ctx?.partnerCandles) {
      series.partner = (asset: string) => {
        if (!partnerCache.has(asset)) partnerCache.set(asset, ctx.partnerCandles!(asset) ?? null)
        const pc = partnerCache.get(asset)
        if (!pc || !pc.length) return undefined
        const hi = upper(pc, t[i] + 1, 1)
        return hi < 40 ? undefined : toSeries(pc, hi)
      }
    }
    const seriesFor = (tf: string): MslSeriesCtx | undefined => {
      const span = TIMEFRAME_SECONDS[tf as Timeframe]
      if (!span || !ctx?.candlesFor) return undefined
      if (!tfCache.has(tf)) tfCache.set(tf, ctx.candlesFor(tf) ?? null)
      const a = tfCache.get(tf)
      if (!a || !a.length) return undefined
      const hi = upper(a, t[i] + tfSec, span)
      return hi < 1 ? undefined : toSeries(a, hi)
    }
    return { series, seriesFor }
  }
}

const PALETTE = ['#38bdf8', '#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#facc15', '#fb923c', '#94a3b8']
const CATS: IndicatorCategory[] = ['overlap', 'momentum', 'volume', 'volatility', 'trend', 'cycle', 'statistic', 'patterns', 'structural']
const MAX_BARS = 3000
const MAX_EVAL = 3000
/** wall-clock cap for one compute: the kernel is a single process, a runaway script would freeze every chart */
const MAX_MS = 6000
/** inside a backtest / replay an indicator is computed once over the whole block (4,000-5,000 bars). Cutting that to the chart's last MAX_BARS gave other values than the bar-by-bar view, which looked like an indicator
 * that changes its past - and the replay then recomputed it on every single candle and never finished. */
const MAX_BARS_BACKTEST = 6000
const MAX_MS_BACKTEST = 20000
/** the bars of the compute in progress - ind.builtin() computes an engine once over all of them and hands each bar its own prefix */
let activeFull: Candle[] | undefined
export function activeFullCandles(): Candle[] | undefined { return activeFull }
function guard(t0: number, i: number): void { if ((i & 15) !== 0) return; const ms = backtestBars() ? MAX_MS_BACKTEST : MAX_MS; if (backtestBars()) checkBudget('replay'); if (Date.now() - t0 > ms) throw new Error(`the script is too slow (> ${ms / 1000}s for ${MAX_EVAL} bars) - use fewer loops per bar or a higher timeframe`) }

export interface MslIndicatorMeta {
  title: string
  pane: 'overlay' | 'sub'
  category: IndicatorCategory
  description: string
  /** 'bars' = computed from candles; 'live' = sampled from the live feed by the kernel and recorded per bar (non-OHLC data) */
  mode: 'bars' | 'live'
  /** the built-in id this script takes over (plot.replaces("rsi")) */
  replaces?: string
  params: IndicatorParamDef[]
}

/** read plot.title/pane/category/desc string literals and `input` lines WITHOUT running the script */
export function readMslIndicatorMeta(src: string): { ok: true; meta: MslIndicatorMeta } | { ok: false; error: string } {
  const parsed = parseStrategyScript(src)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const lit = (k: string): string | undefined => {
    const m = new RegExp(`plot\\.${k}\\s*\\(\\s*"([^"]*)"`).exec(src)
    return m ? m[1] : undefined
  }
  const li = listScriptInputs(src)
  if (!li.ok) return { ok: false, error: li.error }
  const params: IndicatorParamDef[] = li.inputs.filter((d) => d.type === 'number').map((d) => {
    const def = d.def as number
    const min = d.min ?? Math.min(0, def)
    const max = d.max ?? Math.max(100, def * 4)
    return { key: d.name, label: d.label ?? d.name, type: 'number', min, max, step: (max - min) <= 10 ? 0.1 : 1, default: def }
  })
  const cat = lit('category') as IndicatorCategory | undefined
  const pane = lit('pane')
  return { ok: true, meta: { title: lit('title') ?? 'Custom indicator', pane: pane === 'overlay' ? 'overlay' : 'sub', category: cat && CATS.includes(cat) ? cat : 'statistic', description: lit('desc') ?? 'MSL custom indicator', mode: lit('mode') === 'live' ? 'live' : 'bars', ...(lit('replaces') ? { replaces: lit('replaces') } : {}), params } }
}

/** Stitch per-bar plot output (plotAt(i), i = 0..n-1; undefined = nothing plotted on that bar) into one IndicatorOutput aligned to `times`. */
export function stitchPlots(times: number[], plotAt: (i: number) => MslPlotOut | undefined, draws?: IndicatorOutput['draws'], note?: string): IndicatorOutput {
  const n = times.length
  const names: string[] = []
  const lineVals = new Map<string, number[]>()
  const lineMeta = new Map<string, { color?: string; style?: string; width?: number }>()
  let hist: number[] | undefined, histColor: string | undefined
  const levels: number[] = []
  let band: [number, number] | undefined
  const fills: [string, string][] = []
  const markers: IndicatorMarker[] = []
  const zoneOn: { color: string; on: boolean[] }[] = []
  for (let i = 0; i < n; i++) {
    const p = plotAt(i)
    if (!p) continue
    for (const ln of p.lines) {
      if (!lineVals.has(ln.name)) { names.push(ln.name); lineVals.set(ln.name, new Array(n).fill(NaN)); lineMeta.set(ln.name, { color: ln.color, style: ln.style, width: ln.width }) }
      lineVals.get(ln.name)![i] = ln.value
    }
    if (p.hist) { hist ??= new Array(n).fill(NaN); hist[i] = p.hist.value; if (p.hist.color) histColor = p.hist.color }
    for (const lv of p.levels) if (!levels.includes(lv) && levels.length < 16) levels.push(lv)
    if (p.band) band = p.band
    for (const f of p.fills) if (!fills.some((x) => x[0] === f[0] && x[1] === f[1])) fills.push(f)
    for (const m of p.markers) markers.push({ time: times[Math.max(0, i - (m.ago ?? 0))], position: m.dir === 'up' ? 'belowBar' : 'aboveBar', shape: m.dir === 'up' ? 'arrowUp' : 'arrowDown', color: m.color ?? (m.dir === 'up' ? '#22c55e' : '#ef4444'), ...(m.text ? { text: m.text } : {}) })
    for (const z of p.zones) { const col = z.color ?? 'rgba(56,189,248,0.12)'; let e = zoneOn.find((x) => x.color === col); if (!e) { e = { color: col, on: new Array(n).fill(false) }; zoneOn.push(e) } e.on[i] = true }
  }
  if (!names.length && !hist && !markers.length && !zoneOn.length && !draws) throw new Error(note || 'the script produced no plot.* output - add plot.line("name", value) / plot.hist(...) / plot.marker(...) / plot.zone(...)')
  const lines: IndicatorLine[] = names.map((nm, k) => {
    const m = lineMeta.get(nm)!
    return { key: nm, color: m.color ?? PALETTE[k % PALETTE.length], ...(m.style ? { style: m.style as IndicatorLine['style'] } : {}), ...(m.width ? { width: m.width as 1 | 2 } : {}), values: lineVals.get(nm)! }
  })
  const out: IndicatorOutput = { lines }
  if (hist) out.hist = { values: hist, color: histColor ?? 'updown' }
  if (levels.length) out.levels = levels
  if (band) out.bands = band
  if (fills.length) { const a = names.indexOf(fills[0][0]), b = names.indexOf(fills[0][1]); if (a >= 0 && b >= 0) out.fillBetween = [a, b] }
  if (markers.length) out.markers = markers
  if (zoneOn.length) out.zones = zoneOn
  if (draws) out.draws = draws
  return out
}

export function computeMslIndicator(candles: Candle[], src: string, params: Record<string, number>, runId = 'mslind', ctx?: MslIndCtx): IndicatorOutput {
  const parsed = parseStrategyScript(src)
  if (!parsed.ok) throw new Error(parsed.error)
  const li = listScriptInputs(src)
  const { values } = sanitizeInputOverrides(li.ok ? li.inputs : [], params)
  const inputs: Record<string, MslInputValue> = values
  const cap = backtestBars() ? MAX_BARS_BACKTEST : MAX_BARS
  const cs = candles.length > cap ? candles.slice(-cap) : candles
  const n = cs.length
  const first = Math.max(0, n - Math.max(cap, MAX_EVAL))
  const t0 = Date.now()
  const barCtx = makeBarCtx(cs, cs.length > 1 ? cs[1].time - cs[0].time : 60, ctx)
  const t = cs.map((x) => x.time), c = cs.map((x) => x.close)
  const prevFull = activeFull
  activeFull = cs
  const per: (MslPlotOut | undefined)[] = new Array(n).fill(undefined)
  let firstErr = ''
  let lastDraws: IndicatorOutput['draws']
  try {
    for (let i = first; i < n; i++) {
      guard(t0, i)
      const { series, seriesFor } = barCtx(i)
      const nowMs = (t[i] + 60) * 1000
      const out = evaluateStrategyScript(parsed.ast, {}, undefined, series, seriesFor, { nowMs, ticks: [{ ts: nowMs, price: c[i] }] }, { keyPrefix: runId, barTimeSec: t[i] }, undefined, inputs)
      if (out.error) { if (!firstErr) firstErr = out.error; continue }
      lastDraws = out.draws && out.draws.length ? out.draws.map(({ kind, p1, t1, p2, t2, top, bottom, text, color, style }) => ({ kind, p1, t1, p2, t2, top, bottom, text, color, style })) : undefined
      per[i] = out.plots
    }
  } finally { clearMslState(runId); activeFull = prevFull }
  const res = stitchPlots(t, (i) => per[i], lastDraws, firstErr)
  if (firstErr) res.note = `some bars errored: ${firstErr}`
  // computeIndicator callers expect arrays aligned to the candles they passed in
  if (cs.length !== candles.length) {
    const pad = candles.length - cs.length
    for (const ln of res.lines) ln.values = [...new Array(pad).fill(NaN), ...ln.values]
    if (res.hist) res.hist.values = [...new Array(pad).fill(NaN), ...res.hist.values]
    if (res.zones) res.zones = res.zones.map((z) => ({ ...z, on: [...new Array(pad).fill(false), ...z.on] }))
  }
  return res
}

export interface MslChartBar { time: number; open: number; high: number; low: number; close: number; volume: number; up?: string; down?: string }

/** MSL custom CHART TYPE: the script runs once per bar and builds that bar with plot.candle(o, h, l, c). Bars the script does not draw are skipped (a Renko-style type may skip bars). */
export function computeMslChartType(candles: Candle[], src: string, params: Record<string, number>, runId = 'mslchart', ctx?: MslIndCtx): MslChartBar[] {
  const parsed = parseStrategyScript(src)
  if (!parsed.ok) throw new Error(parsed.error)
  const li = listScriptInputs(src)
  const { values } = sanitizeInputOverrides(li.ok ? li.inputs : [], params)
  const cs = candles.length > MAX_BARS ? candles.slice(-MAX_BARS) : candles
  const n = cs.length
  const first = Math.max(0, n - MAX_EVAL)
  const t0 = Date.now()
  const barCtx = makeBarCtx(cs, cs.length > 1 ? cs[1].time - cs[0].time : 60, ctx)
  const o = cs.map((x) => x.open), h = cs.map((x) => x.high), l = cs.map((x) => x.low), c = cs.map((x) => x.close), v = cs.map((x) => x.volume ?? 0), t = cs.map((x) => x.time)
  const bars: MslChartBar[] = []
  let firstErr = ''
  try {
    for (let i = first; i < n; i++) {
      guard(t0, i)
      const { series, seriesFor } = barCtx(i)
      const nowMs = (t[i] + 60) * 1000
      const out = evaluateStrategyScript(parsed.ast, {}, undefined, series, seriesFor, { nowMs, ticks: [{ ts: nowMs, price: c[i] }] }, { keyPrefix: runId, barTimeSec: t[i] }, undefined, values)
      if (out.error) { if (!firstErr) firstErr = out.error; continue }
      const b = out.plots?.bar
      if (!b) continue
      bars.push({ time: t[i], open: b.o, high: b.h, low: b.l, close: b.c, volume: v[i], ...(b.up ? { up: b.up } : {}), ...(b.down ? { down: b.down } : {}) })
    }
  } finally { clearMslState(runId) }
  if (!bars.length) throw new Error(firstErr || 'the script drew no bars - call plot.candle(open, high, low, close) on every bar you want to show')
  return bars
}
