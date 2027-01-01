// IQAIR//OS - MSL custom indicators (and, stage 2, chart types)
//
// A saved custom indicator is an MSL script that calls plot.* (analytics/strategylang.ts plotMethod). It is kept in data/msl_custom.json (survives browser clears) and
// registered into the shared indicator REGISTRY, so it appears in the Indicator Library, takes its `input` lines as parameters, and is served by /indicator like any built-in.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelContext, Plugin } from '../kernel'
import type { IndicatorDef } from '../types'
import { registerCustomIndicator, unregisterCustomIndicator } from '../analytics/registry'
import { STARTER_INDICATORS } from '../analytics/mslstarters'
import { computeMslIndicator, computeMslChartType, readMslIndicatorMeta, stitchPlots, activeFullCandles, type MslIndCtx } from '../analytics/mslindicator'
import { setBuiltinIndicatorResolver, setChartTypeResolver, setDrawingResolver, type MslShape } from '../analytics/strategylang'
import { heikinAshiSeries } from '../analytics/chartsignals'
import { backtestBars } from '../analytics/btbars'
import { checkBudget } from '../lib/budget'
import { getIndicatorDef, replacedOriginal, listBuiltinDefs } from '../analytics/registry'
import { builtinMslSource, type BuiltinSource } from '../analytics/builtinmsl'
import type { MslPlotOut, MslInputValue, MslSeriesCtx } from '../analytics/strategylang'
import { sanitizeInputOverrides, listScriptInputs } from '../analytics/strategylang'
import { TIMEFRAME_SECONDS, type Candle, type IndicatorOutput, type Timeframe } from '../types'
import { parseStrategyScript } from '../analytics/strategylang'
import { readDrawingMeta, evalDrawingTool, type MslDrawingMeta, type DrawingAnchor } from '../analytics/msldrawing'
import { BUILTIN_DRAWING_TOOLS } from '../analytics/builtindrawings'

export interface CustomIndicatorSpec { id: string; name: string; script: string; updatedAt: number }
/** an MSL chart type: a script that builds each bar with plot.candle(o,h,l,c) (id 'mslc_...') */
export type CustomChartTypeSpec = CustomIndicatorSpec
/** an MSL drawing tool: a script that calls tool.anchors(n) + shape.* (id 'mslt_...') */
export type CustomDrawingToolSpec = CustomIndicatorSpec
export type DrawingToolInfo = CustomDrawingToolSpec & Partial<MslDrawingMeta> & { error?: string }

const MAX_SCRIPT = 20000
const MAX_SAVED = 60

const cache = new Map<string, IndicatorOutput>()

/** makes ind.builtin("id", ...) work inside MSL: the library engine is computed ONCE over the bars of the running compute, each bar then reads its own prefix (same numbers a bar-by-bar run gives for every
 * causal engine; engines that repaint, like zigzag, show their final shape - exactly what the built-in does) */
/** saved indicators that can not change their past: the script only ever sees the candles up to its own bar, so without the reads below (an engine that may repaint, a drawing, other feeds, an arrow placed on an EARLIER bar)
 * every value is final. Anything else goes through the slower proof in isCausal(). */
const SAFE_SPACES = new Set(['plot', 'draw', 'ind', 'clock', 'px', 'stat', 'ou'])
export function neverRepaints(script: string): boolean {
  const src = script.replace(/#(?![0-9a-fA-F]{3,8}").*$/gm, '').replace(/"[^"\n]*"/g, '""')
  if (/\bind\s*\.\s*(?:builtin|chart|drawing|drawn|mood|moodFx)\b/.test(src)) return false
  const own = new Set([...src.matchAll(/\b(?:let|var|input|for)\s+([A-Za-z_]\w*)/g)].map((m) => m[1]))
  for (const m of src.matchAll(/(?<![\w.)\]])([A-Za-z_]\w*)\s*\.\s*[A-Za-z_]/g)) if (!SAFE_SPACES.has(m[1]) && !own.has(m[1])) return false
  // plot.marker(cond, dir, text, color, barsAgo): the 5th argument draws into the past
  for (const m of src.matchAll(/\bplot\s*\.\s*marker\s*\(/g)) {
    let depth = 1, commas = 0
    for (let i = m.index! + m[0].length; i < src.length && depth > 0; i++) { const c = src[i]; if (c === '(' || c === '[') depth++; else if (c === ')' || c === ']') depth--; else if (c === ',' && depth === 1) commas++ }
    if (commas > 3) return false
  }
  return true
}
const finalDefs = new WeakSet<IndicatorDef>()

const slug = (x: string): string => x.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
export function installBuiltinResolver(svc?: MslCustomService): void {
  const memo = new Map<string, IndicatorOutput>()
  let depth = 0
  const barsOf = (s: MslSeriesCtx): Candle[] => {
    const L = s.close.length
    const full = activeFullCandles()
    if (full && full.length >= L && s.time && full[L - 1].time === s.time[L - 1]) return full
    return barsOfSeries(s)
  }
  function barsOfSeries(s: MslSeriesCtx): Candle[] {
    return s.close.map((c, i) => ({ time: s.time ? s.time[i] : i, open: s.open[i], high: s.high[i], low: s.low[i], close: c, volume: s.volume[i] }) as Candle)
  }
  // ---- backtests: ONE compute for the whole run, but only for an indicator that never changes the past ----
  // A backtest shows the script a growing prefix of the candles. Recomputing the indicator on every prefix costs O(bars^2) (and far more for a saved Studio indicator, which is itself a script). An indicator whose past values
  // never change gives the same numbers from one full compute. One that repaints (zigzag, pivots, SMC boxes ...) would leak the future, so it is checked first and, when anything differs, computed prefix by prefix as before.
  const causal = new Map<string, boolean>()
  const lastPrefix = new Map<string, { L: number; t0: number; t: number; c0: number; c: number; out: IndicatorOutput }>()
  const same = (a: number, b: number): boolean => a === b || (!Number.isFinite(a) && !Number.isFinite(b)) || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
  const samePrefix = (full: IndicatorOutput, part: IndicatorOutput, L: number, lastTime: number): boolean => {
    if (full.lines.length !== part.lines.length || !full.hist !== !part.hist) return false
    const eq = (x: number[], y: number[]): boolean => { for (let i = 0; i < L; i++) if (!same(x[i], y[i])) return false; return true }
    for (let k = 0; k < full.lines.length; k++) if (full.lines[k].key !== part.lines[k].key || !eq(full.lines[k].values, part.lines[k].values)) return false
    if (full.hist && part.hist && !eq(full.hist.values, part.hist.values)) return false
    const mk = (o: IndicatorOutput): string => (o.markers ?? []).filter((m) => m.time <= lastTime).map((m) => `${m.time}|${m.shape}|${m.position}`).sort().join(';')
    return mk(full) === mk(part)
  }
  /** every single prefix over a 160-bar stretch (catches arrows / pivots drawn a few bars late) plus 24 spread over the whole run */
  const isCausal = (def: IndicatorDef, p: Record<string, number>, full: Candle[], out: IndicatorOutput): boolean => {
    const n = full.length, Ls = new Set<number>()
    const hi = Math.min(n - 1, 420)
    for (let L = Math.max(2, hi - 160); L <= hi; L++) Ls.add(L)
    for (let k = 1; k <= 24; k++) Ls.add(Math.max(2, Math.floor((n * k) / 25)))
    for (const L of Ls) {
      checkBudget('MSL backtest')
      if (!samePrefix(out, def.compute(full.slice(0, L), p), L, full[L - 1].time)) return false
    }
    return true
  }
  const dmemo = new Map<string, MslShape[]>()
  setDrawingResolver((name, anchors, s) => {
    const tid = svc?.findToolId(name) ?? (BUILTIN_DRAWING_TOOLS.some((b) => b.id === name) ? name : undefined)
    if (!tid || !svc) return undefined
    let pts = anchors
    if (!pts) {
      const list = (svc.drawingsFor(s.asset ?? '') as { type?: string; tool?: string; pts?: DrawingAnchor[] }[]).filter((d) => d && Array.isArray(d.pts) && (d.type === 'msl' ? d.tool === tid : d.type === tid))
      const d = list[list.length - 1]
      if (!d) return undefined
      pts = d.pts
    }
    const cs = barsOf(s)
    const key = `${tid}|${JSON.stringify(pts)}|${s.asset ?? ''}|${cs.length}|${cs[cs.length - 1]?.time}`
    let sh = dmemo.get(key)
    if (!sh) {
      const r = svc.evalTool({ tool: tid, anchors: pts as DrawingAnchor[] }, cs, s.asset)
      if (!r.ok) throw new Error(`ind.drawing("${name}"): ${r.error}`)
      sh = r.out.shapes
      dmemo.set(key, sh); if (dmemo.size > 40) dmemo.delete(dmemo.keys().next().value as string)
    }
    return sh
  })
  const cmemo = new Map<string, { open: number[]; high: number[]; low: number[]; close: number[] }>()
  setChartTypeResolver((name, params, s) => {
    const cs = barsOf(s)
    const L = s.close.length
    const key = `${slug(name)}|${params.join(',')}|${cs.length}|${cs[cs.length - 1]?.time}|${cs[cs.length - 1]?.close}`
    const hit = cmemo.get(key)
    if (hit) return { open: hit.open.slice(0, L), high: hit.high.slice(0, L), low: hit.low.slice(0, L), close: hit.close.slice(0, L) }
    let bars: { time: number; open: number; high: number; low: number; close: number }[]
    const sl = slug(name)
    if (sl === 'heikin_ashi' || sl === 'heikin' || sl === 'ha') bars = heikinAshiSeries(cs)
    else {
      const spec = svc?.findChartSpec(name)
      if (!spec) return undefined
      const li = listScriptInputs(spec.script)
      const pv: Record<string, number> = {}
      if (li.ok) li.inputs.forEach((d, i) => { if (Number.isFinite(params[i])) pv[d.name] = params[i] })
      bars = computeMslChartType(cs, spec.script, pv, `mslcc:${spec.id}`)
    }
    const by = new Map(bars.map((b) => [b.time, b]))
    const o: number[] = [], h: number[] = [], l: number[] = [], c: number[] = []
    let last: { open: number; high: number; low: number; close: number } | undefined
    for (let i = 0; i < cs.length; i++) {
      last = by.get(cs[i].time) ?? last
      o.push(last ? last.open : NaN); h.push(last ? last.high : NaN); l.push(last ? last.low : NaN); c.push(last ? last.close : NaN)
    }
    cmemo.set(key, { open: o, high: h, low: l, close: c }); if (cmemo.size > 12) cmemo.delete(cmemo.keys().next().value as string)
    return { open: o.slice(0, L), high: h.slice(0, L), low: l.slice(0, L), close: c.slice(0, L) }
  })
  setBuiltinIndicatorResolver((rawId, params, s) => {
    // the name it was saved with works: "pattern" -> msl_pattern ("my pattern" -> msl_my_pattern)
    const id = getIndicatorDef(rawId) || replacedOriginal(rawId) ? rawId : svc?.findIndicatorId(rawId) ?? rawId
    const def = replacedOriginal(id) ?? getIndicatorDef(id)
    if (!def) return undefined
    // saved Studio indicators (msl_...) are callable too; a script calling itself (directly or in a loop) stops here
    if (depth >= 3) throw new Error(`ind.builtin("${id}"): indicators call each other more than 3 levels deep (a script probably calls itself)`)
    depth++
    try { return resolveInner(id, def, params, s) } finally { depth-- }
  })
  function resolveInner(id: string, def: IndicatorDef, params: number[], s: MslSeriesCtx) {
    const p: Record<string, number> = {}
    def.params.forEach((pd, i) => { p[pd.key] = Number.isFinite(params[i]) ? params[i] : pd.default })
    const L = s.close.length
    const full = activeFullCandles()
    let out: IndicatorOutput
    if (full && full.length >= L && s.time && full[L - 1].time === s.time[L - 1]) {
      const key = `${id}|${JSON.stringify(p)}|${full.length}|${full[full.length - 1].time}|${full[full.length - 1].close}`
      let o = memo.get(key)
      if (!o) { o = def.compute(full, p); memo.set(key, o); if (memo.size > 24) memo.delete(memo.keys().next().value as string) }
      out = o
    } else {
      const pk = `${id}|${JSON.stringify(p)}`
      const bt = backtestBars()
      let whole: IndicatorOutput | undefined
      // exactly this backtest's own candles (not another timeframe or a partner pair)
      if (bt && s.time && L > 1 && L <= bt.length && bt[0].time === s.time[0] && bt[1].time === s.time[1] && bt[L - 1].time === s.time[L - 1] && bt[0].close === s.close[0] && bt[L - 1].close === s.close[L - 1]) {
        const lb = bt[bt.length - 1]
        const key = `bt|${pk}|${bt.length}|${bt[0].time}|${bt[0].close}|${lb.time}|${lb.close}`
        let ok = causal.get(key)
        whole = memo.get(key)
        if (ok === undefined || (ok && !whole)) {
          whole = def.compute(bt, p)
          ok = ok ?? (finalDefs.has(def) || isCausal(def, p, bt, whole))
          causal.set(key, ok); if (causal.size > 200) causal.delete(causal.keys().next().value as string)
          if (ok) { memo.set(key, whole); if (memo.size > 24) memo.delete(memo.keys().next().value as string) }
        }
        if (!ok) whole = undefined
      }
      if (whole) out = whole
      else {
        // the same prefix asked again (a higher timeframe stays the same for several bars, or the script reads the indicator twice)
        const t0 = s.time?.[0] ?? 0, t = s.time?.[L - 1] ?? 0, lp = s.time ? lastPrefix.get(pk) : undefined
        if (lp && lp.L === L && lp.t0 === t0 && lp.t === t && lp.c0 === s.close[0] && lp.c === s.close[L - 1]) out = lp.out
        else {
          out = def.compute(barsOfSeries(s), p)
          if (backtestBars() && s.time) { lastPrefix.set(pk, { L, t0, t, c0: s.close[0], c: s.close[L - 1], out }); if (lastPrefix.size > 24) lastPrefix.delete(lastPrefix.keys().next().value as string) }
        }
      }
    }
    // arrow markers -> per-bar 1/0 series (same up / down reading as the Fuzz Lab's marker rule)
    let markUp: number[] | undefined, markDown: number[] | undefined
    if (out.markers?.some((m) => m.shape === 'arrowUp' || m.shape === 'arrowDown') && s.time) {
      const at = new Map<number, number>()
      for (let i = 0; i < L; i++) at.set(s.time[i], i)
      markUp = new Array<number>(L).fill(0); markDown = new Array<number>(L).fill(0)
      for (const m of out.markers) {
        const i = at.get(m.time)
        if (i === undefined) continue
        if (m.shape === 'arrowUp' || (m.position === 'belowBar' && m.shape !== 'arrowDown')) markUp[i] = 1
        else if (m.shape === 'arrowDown' || m.position === 'aboveBar') markDown[i] = 1
      }
    }
    return { lines: out.lines.map((l) => ({ key: l.key, values: l.values.slice(0, L) })), ...(out.hist ? { hist: out.hist.values.slice(0, L) } : {}), ...(markUp ? { markUp, markDown } : {}) }
  }
}
/** reads (other timeframes / partner pairs) the NEXT custom-indicator compute may use - set by withCtx() around computeIndicator() */
let curCtx: MslIndCtx | undefined

/** one live-sampled bar of a 'live' indicator: the plot output of the latest sample inside that bar */
interface LiveSub { id: string; asset: string; tf: Timeframe; inputs: Record<string, MslInputValue>; lastReq: number; bars: Map<number, MslPlotOut> }
const LIVE_EVERY_MS = 5000
const LIVE_ACTIVE_MS = 15 * 60 * 1000
const LIVE_MAX_BARS = 2000
const LIVE_MAX_SUBS = 12

let builtinCache: BuiltinSource[] | undefined
/** MSL source of every built-in indicator (generated once from the engines' own output, so names / colours / levels / scale match the library) */
export function builtinIndicatorSources(): BuiltinSource[] {
  if (builtinCache) return builtinCache
  const bars = Array.from({ length: 300 }, (_, i) => { const x = 100 + Math.sin(i / 9) * 5 + Math.sin(i / 3) * 1.5; return { time: 1700000000 + i * 60, open: x - 0.3, high: x + 0.9, low: x - 0.8, close: x + (i % 3 ? 0.2 : -0.2), volume: 100 + (i * 7) % 50 } as Candle })
  const out: BuiltinSource[] = []
  for (const d of listBuiltinDefs()) {
    try {
      const p: Record<string, number> = {}
      for (const q of d.params) p[q.key] = q.default
      out.push(builtinMslSource(d, d.compute(bars, p)))
    } catch { /* an engine that needs more history than the sample: skipped */ }
  }
  builtinCache = out
  return out
}

export class MslCustomService {
  private ctx!: KernelContext
  private items = new Map<string, CustomIndicatorSpec>()
  private charts = new Map<string, CustomChartTypeSpec>()
  private tools = new Map<string, CustomDrawingToolSpec>()
  /** placed drawings per asset (kernel-side so every browser / device and the Copilot see the same ones) */
  private drawings = new Map<string, unknown[]>()
  private drawingsPath = join(process.cwd(), 'data', 'msl_drawings.json')
  private live = new Map<string, LiveSub>()
  private timer: ReturnType<typeof setInterval> | null = null
  private livePath = join(process.cwd(), 'data', 'msl_live.json')
  private path = join(process.cwd(), 'data', 'msl_custom.json')
  private seeded = new Set<string>()

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    installBuiltinResolver(this)
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { indicators?: CustomIndicatorSpec[]; chartTypes?: CustomChartTypeSpec[]; drawingTools?: CustomDrawingToolSpec[]; seeded?: string[] }
      for (const id of raw.seeded ?? []) if (typeof id === 'string') this.seeded.add(id)
      for (const s of raw.drawingTools ?? []) if (s && typeof s.id === 'string' && typeof s.script === 'string') this.tools.set(s.id, s)
      for (const s of raw.chartTypes ?? []) if (s && typeof s.id === 'string' && typeof s.script === 'string') this.charts.set(s.id, s)
      for (const s of raw.indicators ?? []) {
        if (!s || typeof s.id !== 'string' || typeof s.script !== 'string') continue
        try { this.items.set(s.id, s); this.register(s) } catch { /* a script that no longer parses is kept but not offered */ }
      }
    } catch { /* first run */ }
    this.seedStarters()
    try {
      const rd = JSON.parse(readFileSync(this.drawingsPath, 'utf8')) as Record<string, unknown[]>
      for (const [a, d] of Object.entries(rd)) if (Array.isArray(d)) this.drawings.set(a, d)
    } catch { /* no drawings yet */ }
    try {
      const rawLive = JSON.parse(readFileSync(this.livePath, 'utf8')) as { subs?: { key: string; id: string; asset: string; tf: Timeframe; inputs: Record<string, MslInputValue>; bars: [number, MslPlotOut][] }[] }
      for (const s of rawLive.subs ?? []) this.live.set(s.key, { id: s.id, asset: s.asset, tf: s.tf, inputs: s.inputs ?? {}, lastReq: 0, bars: new Map(s.bars) })
    } catch { /* no recorded history yet */ }
    this.timer = setInterval(() => this.sampleAll(), LIVE_EVERY_MS)
    ;(this.timer as { unref?: () => void }).unref?.()
    ctx.log('mslcustom', `MSL custom indicators online (${this.items.size} saved)`)
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.saveLive() }

  /** add each starter indicator once; one the user deleted (or edited) is never put back */
  private seedStarters(): void {
    let added = false
    for (const st of STARTER_INDICATORS) {
      if (this.seeded.has(st.id)) continue
      this.seeded.add(st.id)
      added = true
      if (this.items.has(st.id)) continue
      try { const spec: CustomIndicatorSpec = { id: st.id, name: st.name, script: st.script, updatedAt: Date.now() }; this.register(spec); this.items.set(st.id, spec) } catch { /* not offered */ }
    }
    if (added) this.persist()
  }

  private persist(): void {
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      writeFileSync(this.path, JSON.stringify({ indicators: [...this.items.values()], chartTypes: [...this.charts.values()], drawingTools: [...this.tools.values()], seeded: [...this.seeded] }, null, 2))
    } catch { /* never break the kernel */ }
  }

  /** library id each saved script is registered under: its own id, or the built-in it replaces (plot.replaces("rsi")) */
  private regIds = new Map<string, string>()

  /** the saved script behind a library id (its own msl_ id, or the built-in id it replaces) */
  specIdFor(id: string): string | undefined {
    if (this.items.has(id)) return id
    for (const [spec, reg] of this.regIds) if (reg === id) return spec
    return undefined
  }

  private register(s: CustomIndicatorSpec): void {
    const m = readMslIndicatorMeta(s.script)
    if (!m.ok) throw new Error(m.error)
    const script = s.script
    const want = m.meta.replaces
    if (want && (want.startsWith('msl_') || !getIndicatorDef(want))) throw new Error(`plot.replaces("${want}"): not a built-in indicator id (see Indicator Studio)`)
    const target = want ?? s.id
    const old = this.regIds.get(s.id)
    if (old && old !== target) unregisterCustomIndicator(old)
    const def: IndicatorDef = {
      id: target,
      name: s.name || m.meta.title,
      category: m.meta.category,
      pane: m.meta.pane,
      params: m.meta.params,
      description: `${m.meta.description} (MSL custom)`,
      compute: (candles, params) => {
        if (m.meta.mode === 'live') throw new Error('live indicator: served by the live sampler, not computed from candles')
        // same bars + params = same answer: the chart polls /indicator, the script only needs re-running when a bar or a parameter changes
        const last = candles[candles.length - 1]
        const key = `${s.id}|${s.updatedAt}|${curCtx?.asset ?? ''}|${candles.length}|${last?.time}|${last?.close}|${JSON.stringify(params)}`
        const hit = cache.get(key)
        if (hit) return hit
        const out = computeMslIndicator(candles, script, params, `mslind:${s.id}`, curCtx)
        cache.set(key, out)
        if (cache.size > 40) cache.delete(cache.keys().next().value as string)
        return out
      },
    }
    if (m.meta.mode !== 'live' && neverRepaints(script)) finalDefs.add(def)
    registerCustomIndicator(def)
    this.regIds.set(s.id, target)
  }

  /** run `fn` (a computeIndicator call) with extra reads available to custom scripts */
  withCtx<T>(c: MslIndCtx, fn: () => T): T {
    curCtx = c
    try { return fn() } finally { curCtx = undefined }
  }

  isLive(id: string): boolean {
    const s = this.items.get(this.specIdFor(id) ?? id)
    if (!s) return false
    const m = readMslIndicatorMeta(s.script)
    return m.ok && m.meta.mode === 'live'
  }

  private evalLive(script: string, asset: string, tf: Timeframe, inputs: Record<string, MslInputValue>, prefix: string): { plots?: MslPlotOut; error?: string } {
    try {
      const meta = this.ctx.use<{ testScript: (s: string, a: string, t: Timeframe, i?: Record<string, MslInputValue>, p?: string) => { ok: boolean; plots?: MslPlotOut; error?: string } }>('metaStrategy')
      const r = meta.testScript(script, asset, tf, inputs, prefix)
      return r.ok ? { plots: r.plots } : { error: r.error }
    } catch (err) { return { error: err instanceof Error ? err.message : String(err) } }
  }

  private sampleOne(key: string, sub: LiveSub): void {
    const spec = this.items.get(sub.id)
    if (!spec) return
    const r = this.evalLive(spec.script, sub.asset, sub.tf, sub.inputs, `msllive:${key}`)
    if (!r.plots) return
    const span = TIMEFRAME_SECONDS[sub.tf] || 60
    const barT = Math.floor(Date.now() / 1000 / span) * span
    sub.bars.set(barT, r.plots)
    while (sub.bars.size > LIVE_MAX_BARS) sub.bars.delete(sub.bars.keys().next().value as number)
  }

  private sampleAll(): void {
    const now = Date.now()
    let any = false
    for (const [key, sub] of this.live) {
      if (now - sub.lastReq > LIVE_ACTIVE_MS) continue
      this.sampleOne(key, sub); any = true
    }
    if (any && Math.floor(now / LIVE_EVERY_MS) % 12 === 0) this.saveLive()
  }

  private saveLive(): void {
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      const subs = [...this.live.entries()].map(([key, s]) => ({ key, id: s.id, asset: s.asset, tf: s.tf, inputs: s.inputs, bars: [...s.bars.entries()].slice(-LIVE_MAX_BARS) }))
      writeFileSync(this.livePath, JSON.stringify({ subs }))
    } catch { /* never break the kernel */ }
  }

  /** A 'live' (non-OHLC) indicator: the script is sampled on the live feed every few seconds while a chart shows it, one recorded value per bar. History starts when it was first shown (earlier bars stay empty). */
  liveSeries(libId: string, asset: string, tf: Timeframe, params: Record<string, number>, candles: Candle[]): IndicatorOutput {
    const id = this.specIdFor(libId) ?? libId
    const spec = this.items.get(id)
    if (!spec) throw new Error('unknown custom indicator')
    const li = listScriptInputs(spec.script)
    const { values } = sanitizeInputOverrides(li.ok ? li.inputs : [], params)
    const key = `${id}|${asset}|${tf}|${JSON.stringify(values)}`
    let sub = this.live.get(key)
    if (!sub) {
      if (this.live.size >= LIVE_MAX_SUBS) { const oldest = [...this.live.entries()].sort((a, b) => a[1].lastReq - b[1].lastReq)[0]; if (oldest) this.live.delete(oldest[0]) }
      sub = { id, asset, tf, inputs: values, lastReq: 0, bars: new Map() }
      this.live.set(key, sub)
    }
    const first = sub.lastReq === 0 || Date.now() - sub.lastReq > LIVE_ACTIVE_MS
    sub.lastReq = Date.now()
    if (first || !sub.bars.size) this.sampleOne(key, sub)
    const times = candles.map((c) => c.time)
    const bars = sub.bars
    if (!bars.size) { const r = this.evalLive(spec.script, asset, tf, values, `msllive:${key}`); throw new Error(r.error ?? 'no sample yet - the script has produced no plot.* output') }
    const out = stitchPlots(times, (i) => bars.get(times[i]))
    out.note = `live-sampled: ${bars.size} recorded bar(s); history fills in while this indicator is on a chart`
    return out
  }

  /** which saved script (if any) currently replaces each built-in id */
  replacements(): Record<string, string> {
    const r: Record<string, string> = {}
    for (const [spec, reg] of this.regIds) if (reg !== spec) r[reg] = spec
    return r
  }

  list(): CustomIndicatorSpec[] { return [...this.items.values()].sort((a, b) => b.updatedAt - a.updatedAt) }

  save(input: { id?: string; name?: string; script?: string }): CustomIndicatorSpec {
    const script = String(input.script ?? '')
    if (!script.trim()) throw new Error('script is empty')
    if (script.length > MAX_SCRIPT) throw new Error(`script is too long (max ${MAX_SCRIPT} chars)`)
    const m = readMslIndicatorMeta(script)
    if (!m.ok) throw new Error(m.error)
    const name = (input.name ?? m.meta.title).trim().slice(0, 40) || 'Custom indicator'
    let id = input.id && /^msl_[a-z0-9_]{1,40}$/.test(input.id) ? input.id : ''
    if (!id) {
      const base = 'msl_' + (name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'indicator')
      id = base
      for (let k = 2; this.items.has(id); k++) id = `${base}_${k}`
    }
    if (!this.items.has(id) && this.items.size >= MAX_SAVED) throw new Error(`at most ${MAX_SAVED} custom indicators`)
    const spec: CustomIndicatorSpec = { id, name, script, updatedAt: Date.now() }
    this.register(spec)
    this.items.set(id, spec)
    this.persist()
    return spec
  }

  // ---------- drawing tools ----------
  private sampleBars(): Candle[] { return Array.from({ length: 200 }, (_, i) => { const x = 100 + Math.sin(i / 9) * 3; return { time: 1700000000 + i * 60, open: x - 0.2, high: x + 0.6, low: x - 0.6, close: x + 0.1, volume: 1 } as Candle }) }
  listTools(): DrawingToolInfo[] {
    const bars = this.sampleBars()
    return [...this.tools.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((s) => { const m = readDrawingMeta(s.script, bars); return m.ok ? { ...s, ...m.meta } : { ...s, error: m.error } })
  }
  getTool(id: string): CustomDrawingToolSpec | undefined { return this.tools.get(id) }
  builtinTools() { return BUILTIN_DRAWING_TOOLS }
  /** the saved tool that takes over a built-in tool id (tool.replaces("fib")), if any */
  toolReplacements(): Record<string, string> { const r: Record<string, string> = {}; for (const i of this.listTools()) if (i.replaces) r[i.replaces] = i.id; return r }
  /** script of a tool id: a saved 'mslt_' tool, or a built-in tool's own source */
  toolScript(id: string): string | undefined { return this.tools.get(id)?.script ?? BUILTIN_DRAWING_TOOLS.find((b) => b.id === id)?.source }
  saveTool(input: { id?: string; name?: string; script?: string }): DrawingToolInfo {
    const script = String(input.script ?? '')
    if (!script.trim()) throw new Error('script is empty')
    if (script.length > MAX_SCRIPT) throw new Error(`script is too long (max ${MAX_SCRIPT} chars)`)
    const m = readDrawingMeta(script, this.sampleBars())
    if (!m.ok) throw new Error(m.error)
    if (m.meta.replaces && !BUILTIN_DRAWING_TOOLS.some((b) => b.id === m.meta.replaces)) throw new Error(`tool.replaces("${m.meta.replaces}"): not a built-in drawing tool id (see Drawing Studio)`)
    const name = (input.name ?? m.meta.title).trim().slice(0, 40) || 'Custom tool'
    let id = input.id && /^mslt_[a-z0-9_]{1,40}$/.test(input.id) ? input.id : ''
    if (!id) {
      const base = 'mslt_' + (name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'tool')
      id = base
      for (let k = 2; this.tools.has(id); k++) id = `${base}_${k}`
    }
    if (!this.tools.has(id) && this.tools.size >= 80) throw new Error('at most 80 custom drawing tools')
    const spec: CustomDrawingToolSpec = { id, name, script, updatedAt: Date.now() }
    this.tools.set(id, spec)
    this.persist()
    return { ...spec, ...m.meta }
  }
  removeTool(id: string): boolean { const had = this.tools.delete(id); if (had) this.persist(); return had }
  /** run a tool (saved id, built-in id, or a raw script) for the clicked anchors */
  evalTool(a: { tool?: string; script?: string; anchors: DrawingAnchor[]; inputs?: Record<string, number | string | boolean> }, candles: Candle[], asset?: string) {
    const script = a.script ?? (a.tool ? this.toolScript(a.tool) : undefined)
    if (!script) return { ok: false as const, error: `unknown drawing tool "${a.tool ?? ''}"` }
    return evalDrawingTool(script, a.anchors, a.inputs, candles, asset)
  }

  /** library id of a saved indicator by the NAME it was saved with (spaces -> underscores, case ignored), or its id with / without the msl_ prefix */
  findIndicatorId(name: string): string | undefined {
    const s = slug(name)
    for (const sp of this.items.values()) if (sp.id === name || sp.id === 'msl_' + s || slug(sp.name) === s) return this.regIds.get(sp.id) ?? sp.id
    return undefined
  }
  findChartSpec(name: string): CustomChartTypeSpec | undefined {
    const s = slug(name)
    for (const sp of this.charts.values()) if (sp.id === name || sp.id === 'mslc_' + s || slug(sp.name) === s) return sp
    return undefined
  }
  /** drawing tool id by saved name, saved id, or built-in id */
  findToolId(name: string): string | undefined {
    const s = slug(name)
    if (this.tools.has(name)) return name
    for (const sp of this.tools.values()) if (sp.id === 'mslt_' + s || slug(sp.name) === s) return sp.id
    return BUILTIN_DRAWING_TOOLS.some((b) => b.id === name) ? name : BUILTIN_DRAWING_TOOLS.find((b) => slug(b.id) === s)?.id
  }

  // ---------- placed drawings (kernel-side) ----------
  drawingsFor(asset: string): unknown[] { return this.drawings.get(asset) ?? [] }
  setDrawings(asset: string, list: unknown[]): void {
    if (!asset || asset.length > 40) throw new Error('bad asset')
    if (!Array.isArray(list) || list.length > 500) throw new Error('at most 500 drawings per asset')
    if (JSON.stringify(list).length > 600_000) throw new Error('drawings too large')
    if (list.length) this.drawings.set(asset, list); else this.drawings.delete(asset)
    try { mkdirSync(join(process.cwd(), 'data'), { recursive: true }); writeFileSync(this.drawingsPath, JSON.stringify(Object.fromEntries(this.drawings))) } catch { /* never break the kernel */ }
  }

  listCharts(): CustomChartTypeSpec[] { return [...this.charts.values()].sort((a, b) => b.updatedAt - a.updatedAt) }
  getChart(id: string): CustomChartTypeSpec | undefined { return this.charts.get(id) }

  saveChart(input: { id?: string; name?: string; script?: string }): CustomChartTypeSpec {
    const script = String(input.script ?? '')
    if (!script.trim()) throw new Error('script is empty')
    if (script.length > MAX_SCRIPT) throw new Error(`script is too long (max ${MAX_SCRIPT} chars)`)
    const p = parseStrategyScript(script)
    if (!p.ok) throw new Error(p.error)
    if (!/plot\.candle\s*\(/.test(script)) throw new Error('a chart type must call plot.candle(open, high, low, close)')
    const name = (input.name ?? /plot\.title\s*\(\s*"([^"]*)"/.exec(script)?.[1] ?? 'Custom chart').trim().slice(0, 30) || 'Custom chart'
    let id = input.id && /^mslc_[a-z0-9_]{1,40}$/.test(input.id) ? input.id : ''
    if (!id) {
      const base = 'mslc_' + (name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'chart')
      id = base
      for (let k = 2; this.charts.has(id); k++) id = `${base}_${k}`
    }
    if (!this.charts.has(id) && this.charts.size >= 30) throw new Error('at most 30 custom chart types')
    const spec: CustomChartTypeSpec = { id, name, script, updatedAt: Date.now() }
    this.charts.set(id, spec)
    this.persist()
    return spec
  }

  removeChart(id: string): boolean {
    const had = this.charts.delete(id)
    if (had) this.persist()
    return had
  }

  remove(id: string): boolean {
    const had = this.items.delete(id)
    if (had) { unregisterCustomIndicator(this.regIds.get(id) ?? id); this.regIds.delete(id); for (const k of [...this.live.keys()]) if (k.startsWith(`${id}|`)) this.live.delete(k); this.persist() }
    return had
  }
}

export const mslCustomPlugin: Plugin = {
  name: 'mslcustom',
  start: async (ctx) => {
    const svc = new MslCustomService()
    ctx.provide('mslcustom', svc)
    await svc.start(ctx)
  },
}
