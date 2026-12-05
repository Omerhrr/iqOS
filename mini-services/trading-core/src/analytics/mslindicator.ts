// MSL custom indicators: an MSL script that calls plot.* is run once per bar (the same evaluator the strategies use) and the
// per-bar plot output is stitched into an IndicatorOutput, so a saved script behaves like any built-in indicator.
import { parseStrategyScript, evaluateStrategyScript, clearMslState, listScriptInputs, sanitizeInputOverrides, type MslInputValue, type MslPlotOut } from './strategylang'
import type { Candle, IndicatorOutput, IndicatorMarker, IndicatorParamDef, IndicatorCategory, IndicatorLine } from '../types'

const PALETTE = ['#38bdf8', '#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#facc15', '#fb923c', '#94a3b8']
const CATS: IndicatorCategory[] = ['overlap', 'momentum', 'volume', 'volatility', 'trend', 'cycle', 'statistic', 'patterns', 'structural']
const MAX_BARS = 1500
const MAX_EVAL = 800

export interface MslIndicatorMeta {
  title: string
  pane: 'overlay' | 'sub'
  category: IndicatorCategory
  description: string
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
  return { ok: true, meta: { title: lit('title') ?? 'Custom indicator', pane: pane === 'overlay' ? 'overlay' : 'sub', category: cat && CATS.includes(cat) ? cat : 'statistic', description: lit('desc') ?? 'MSL custom indicator', params } }
}

export function computeMslIndicator(candles: Candle[], src: string, params: Record<string, number>, runId = 'mslind'): IndicatorOutput {
  const parsed = parseStrategyScript(src)
  if (!parsed.ok) throw new Error(parsed.error)
  const li = listScriptInputs(src)
  const decls = li.ok ? li.inputs : []
  const { values } = sanitizeInputOverrides(decls, params)
  const inputs: Record<string, MslInputValue> = values
  const cs = candles.length > MAX_BARS ? candles.slice(-MAX_BARS) : candles
  const n = cs.length
  const first = Math.max(0, n - MAX_EVAL)
  const o = cs.map((c) => c.open), h = cs.map((c) => c.high), l = cs.map((c) => c.low), c = cs.map((x) => x.close), v = cs.map((x) => x.volume ?? 0), t = cs.map((x) => x.time)
  const names: string[] = []
  const lineVals = new Map<string, (number)[]>()
  const lineMeta = new Map<string, { color?: string; style?: string; width?: number }>()
  let hist: number[] | undefined, histColor: string | undefined
  const levels: number[] = []
  let band: [number, number] | undefined
  const fills: [string, string][] = []
  const markers: IndicatorMarker[] = []
  const zoneOn: { color: string; on: boolean[] }[] = []
  let firstErr = ''
  try {
    for (let i = first; i < n; i++) {
      const series = { open: o.slice(0, i + 1), high: h.slice(0, i + 1), low: l.slice(0, i + 1), close: c.slice(0, i + 1), volume: v.slice(0, i + 1), time: t.slice(0, i + 1) }
      const nowMs = (t[i] + 60) * 1000
      const out = evaluateStrategyScript(parsed.ast, {}, undefined, series, () => undefined, { nowMs, ticks: [{ ts: nowMs, price: c[i] }] }, { keyPrefix: runId, barTimeSec: t[i] }, undefined, inputs)
      if (out.error) { if (!firstErr) firstErr = out.error; continue }
      const p: MslPlotOut | undefined = out.plots
      if (!p) continue
      for (const ln of p.lines) {
        if (!lineVals.has(ln.name)) { names.push(ln.name); lineVals.set(ln.name, new Array(n).fill(NaN)); lineMeta.set(ln.name, { color: ln.color, style: ln.style, width: ln.width }) }
        lineVals.get(ln.name)![i] = ln.value
      }
      if (p.hist) { hist ??= new Array(n).fill(NaN); hist[i] = p.hist.value; if (p.hist.color) histColor = p.hist.color }
      for (const lv of p.levels) if (!levels.includes(lv) && levels.length < 8) levels.push(lv)
      if (p.band) band = p.band
      for (const f of p.fills) if (!fills.some((x) => x[0] === f[0] && x[1] === f[1])) fills.push(f)
      for (const m of p.markers) markers.push({ time: t[i], position: m.dir === 'up' ? 'belowBar' : 'aboveBar', shape: m.dir === 'up' ? 'arrowUp' : 'arrowDown', color: m.color ?? (m.dir === 'up' ? '#22c55e' : '#ef4444'), ...(m.text ? { text: m.text } : {}) })
      p.zones.forEach((z, zi) => { const col = z.color ?? 'rgba(56,189,248,0.12)'; let e = zoneOn.find((x) => x.color === col); if (!e) { e = { color: col, on: new Array(n).fill(false) }; zoneOn.push(e) } e.on[i] = true; void zi })
    }
  } finally { clearMslState(runId) }
  if (!names.length && !hist && !markers.length && !zoneOn.length) throw new Error(firstErr || 'the script produced no plot.* output - add plot.line("name", value) / plot.hist(...) / plot.marker(...) / plot.zone(...)')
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
  if (firstErr) out.note = `some bars errored: ${firstErr}`
  // computeIndicator callers expect arrays aligned to the candles they passed in
  if (cs.length !== candles.length) {
    const pad = candles.length - cs.length
    for (const ln of out.lines) ln.values = [...new Array(pad).fill(NaN), ...ln.values]
    if (out.hist) out.hist.values = [...new Array(pad).fill(NaN), ...out.hist.values]
    if (out.zones) out.zones = out.zones.map((z) => ({ ...z, on: [...new Array(pad).fill(false), ...z.on] }))
  }
  return out
}

export interface MslChartBar { time: number; open: number; high: number; low: number; close: number; volume: number; up?: string; down?: string }

/** MSL custom CHART TYPE: the script runs once per bar and builds that bar with plot.candle(o, h, l, c). Bars the script does not draw are skipped (a Renko-style type may skip bars). */
export function computeMslChartType(candles: Candle[], src: string, params: Record<string, number>, runId = 'mslchart'): MslChartBar[] {
  const parsed = parseStrategyScript(src)
  if (!parsed.ok) throw new Error(parsed.error)
  const li = listScriptInputs(src)
  const { values } = sanitizeInputOverrides(li.ok ? li.inputs : [], params)
  const cs = candles.length > MAX_BARS ? candles.slice(-MAX_BARS) : candles
  const n = cs.length
  const first = Math.max(0, n - MAX_EVAL)
  const o = cs.map((x) => x.open), h = cs.map((x) => x.high), l = cs.map((x) => x.low), c = cs.map((x) => x.close), v = cs.map((x) => x.volume ?? 0), t = cs.map((x) => x.time)
  const bars: MslChartBar[] = []
  let firstErr = ''
  try {
    for (let i = first; i < n; i++) {
      const series = { open: o.slice(0, i + 1), high: h.slice(0, i + 1), low: l.slice(0, i + 1), close: c.slice(0, i + 1), volume: v.slice(0, i + 1), time: t.slice(0, i + 1) }
      const nowMs = (t[i] + 60) * 1000
      const out = evaluateStrategyScript(parsed.ast, {}, undefined, series, () => undefined, { nowMs, ticks: [{ ts: nowMs, price: c[i] }] }, { keyPrefix: runId, barTimeSec: t[i] }, undefined, values)
      if (out.error) { if (!firstErr) firstErr = out.error; continue }
      const b = out.plots?.bar
      if (!b) continue
      bars.push({ time: t[i], open: b.o, high: b.h, low: b.l, close: b.c, volume: v[i], ...(b.up ? { up: b.up } : {}), ...(b.down ? { down: b.down } : {}) })
    }
  } finally { clearMslState(runId) }
  if (!bars.length) throw new Error(firstErr || 'the script drew no bars - call plot.candle(open, high, low, close) on every bar you want to show')
  return bars
}
