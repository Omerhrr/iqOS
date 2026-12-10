// IQAIR//OS - Fuzz Lab (background job)
//
// POST /fuzz_start   {mode:'builtin'|'msl', assets[] | scope+limit, tf, bars, expiryBars[], payout, families[], thin, script (msl mode), trials (msl mode)}
// GET  /fuzz         progress + per-pair results
// POST /fuzz_cancel
// The search itself lives in analytics/fuzzlab.ts. This file only walks the pairs, one at a time, yielding to the event loop so the kernel stays
// responsive, and keeps the latest run's results in memory. Archived candles only; nothing here places an order.
import type { KernelContext, Plugin } from '../kernel'
import type { Timeframe } from '../types'
import { ALL_TIMEFRAMES, TIMEFRAME_SECONDS } from '../types'
import { mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { CHART_KINDS } from '../analytics/fuzzlab-chart'
import { join } from 'node:path'
import { SCENARIO_GROUPS } from '../analytics/fuzzlab-lab'
import { tmpdir } from 'node:os'

/** the last finished run is kept on disk so a kernel restart (or a deploy) does not wipe it */
const LAST_PATH = process.env.FUZZ_LAST_PATH || (process.env.NODE_ENV === 'test' ? join(tmpdir(), 'iqos-test-fuzz-last.json') : join(process.cwd(), 'data', 'fuzz-last.json'))
function saveLast(st: unknown): void {
  try { mkdirSync(join(LAST_PATH, '..'), { recursive: true }); const t = JSON.stringify(st); if (t.length > 60 * 1024 * 1024) return; writeFileSync(`${LAST_PATH}.tmp`, t); renameSync(`${LAST_PATH}.tmp`, LAST_PATH) } catch { /* best effort */ }
}
const HIST_PATH = LAST_PATH.replace(/\.json$/, '') + '-history.json'
const SCHED_PATH = LAST_PATH.replace(/\.json$/, '') + '-schedule.json'
function readJson<T>(p: string, d: T): T { try { return JSON.parse(readFileSync(p, 'utf8')) as T } catch { return d } }
function writeJson(p: string, v: unknown): void { try { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(`${p}.tmp`, JSON.stringify(v)); renameSync(`${p}.tmp`, p) } catch { /* best effort */ } }
export interface HistSetup { asset: string; title: string; expiryBars: number; verdict: string; holdoutWinRate: number | null; holdoutTrades: number; allWinRate: number | null; allTrades: number }
export interface HistRun { at: number; tf: string; assets: string[]; families: string[]; setups: HistSetup[] }
export interface Schedule { enabled: boolean; everyHours: number; input: Record<string, unknown> | null; lastRunAt: number | null }
function loadLast(): unknown | null { try { return JSON.parse(readFileSync(LAST_PATH, 'utf8')) } catch { return null } }
import { MSL_CONVERTIBLE } from '../strategies/tomsl'
import { runFuzz, runMslFuzz, runStrategyFuzz, ALL_FAMILIES, FAMILY_CATALOG, labCatalog, candleCatalog, type FuzzResult, type MslFuzzResult, type FuzzFamily, type FuzzFamilyId } from '../analytics/fuzzlab'
import { STRATEGIES } from '../strategies/builtin'
import type { MarketDataService } from './market-data'

const MIN_BARS = 700
const MAX_PAIRS = 20
const MAX_SCRIPTS = 6
/** pair x strategy runs in one go, and the wall-clock cap for a whole run (each run's own budget is shrunk so the total fits) */
const MAX_RUNS = 60
const TOTAL_BUDGET_MS = 30 * 60_000
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

export interface FuzzStartOpts {
  mode?: 'builtin' | 'msl' | 'strategy'
  tf?: string
  assets?: string[]
  scope?: 'all' | 'real' | 'otc'
  limit?: number
  bars?: number
  expiryBars?: number[]
  payout?: number
  families?: string[]
  /** builtin mode: which chart kinds to fuzz (ha, renko, range, linebreak, kagi, pf). Non-empty also switches the chart-type family on; empty = every kind when the family is on */
  chartKinds?: string[]
  /** builtin mode: 'both' (default) = singles and combinations, 'singles' = no combinations, 'combos' = only combinations are ranked */
  searchMode?: 'both' | 'singles' | 'combos'
  /** indicator-instance depth 1..3 (how many settings per indicator) */
  depth?: number
  /** try each strong setup inside the trading sessions (default on) */
  sessionGates?: boolean
  /** scenario groups to try on Indicator Lab indicators (see catalog.scenarioGroups) */
  scenarios?: string[]
  /** builtin mode: only these families may be the TRIGGER (first part) of a combination; empty = any */
  triggerFamilies?: string[]
  thin?: number
  top?: number
  /** msl mode */
  script?: string
  /** msl mode, several strategies in one run: each is searched on every pair and its results are labelled with `name` */
  scripts?: { name: string; script: string }[]
  /** strategy mode: a Strategy Lab strategy id (strategies/builtin.ts) */
  strategyId?: string
  trials?: number
  /** msl / strategy modes: also try each best setting with one extra indicator filter (default on) */
  filterSearch?: boolean
  /** all modes: also pick the best setup for each market regime (default on) */
  regimeSearch?: boolean
  budgetSec?: number
  /** the clock the day / session / time report is shown on, hours from UTC (IQ Option shows UTC+1). Default 0 */
  utcOffsetHours?: number
}
export interface FuzzPairResult { asset: string; otc: boolean; bars: number; barsRequested: number; builtin?: FuzzResult; msl?: MslFuzzResult; error?: string; ms: number; label?: string; script?: string }
export interface FuzzState {
  status: 'idle' | 'running' | 'done' | 'error'
  mode: 'builtin' | 'msl' | 'strategy'
  startedAt: number | null
  finishedAt: number | null
  progress: { done: number; total: number; current: string | null; phase: string; phaseDone: number; phaseTotal: number }
  opts: Record<string, unknown>
  results: FuzzPairResult[]
  skipped: { asset: string; reason: string }[]
  note: string
  error?: string
}

export class FuzzLabService {
  private ctx!: KernelContext
  private market!: MarketDataService
  private runId = 0
  private state: FuzzState = this.fresh()
  private timer: ReturnType<typeof setInterval> | null = null
  private lastInput: Record<string, unknown> | null = null

  private fresh(): FuzzState {
    return {
      status: 'idle', mode: 'builtin', startedAt: null, finishedAt: null,
      progress: { done: 0, total: 0, current: null, phase: '', phaseDone: 0, phaseTotal: 0 },
      opts: {}, results: [], skipped: [],
      note: 'Archived history only. Ranked on a training slice, scored on an unseen holdout with a lower bound widened for the number of candidates. A setup that survives is a candidate to shadow-trade, not a promise.',
    }
  }
  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use<MarketDataService>('market')
    const last = loadLast() as FuzzState | null
    if (last && last.status === 'done' && Array.isArray(last.results)) this.state = { ...last, note: last.note.includes('restored after a restart') ? last.note : `${last.note} (restored after a restart)` }
    // scheduled re-fuzz: every N hours the last builtin run is repeated, so a setup whose edge faded shows up in /fuzz_history
    this.timer = setInterval(() => {
      const sc = readJson<Schedule>(SCHED_PATH, { enabled: false, everyHours: 24, input: null, lastRunAt: null })
      if (!sc.enabled || !sc.input || this.state.status === 'running') return
      if (sc.lastRunAt && Date.now() - sc.lastRunAt < sc.everyHours * 3_600_000) return
      const r = this.begin({ ...(sc.input as FuzzStartOpts), scheduledRun: true } as FuzzStartOpts)
      ctx.log('fuzzlab', r.ok ? `scheduled re-fuzz started (${r.total} pair(s))` : `scheduled re-fuzz not started: ${r.error}`)
      if (r.ok) writeJson(SCHED_PATH, { ...sc, lastRunAt: Date.now() })
    }, 10 * 60_000)
    ;(this.timer as { unref?: () => void }).unref?.()
    ctx.log('fuzzlab', 'fuzz lab online (on-demand: search many setups on archived candles, rank on unseen data)')
  }
  /** what the UI can offer: the indicator families the lab searches and the Strategy Lab strategies whose params it can sweep */
  catalog() {
    return {
      families: [...FAMILY_CATALOG, ...candleCatalog(), ...labCatalog()],
      chartKinds: CHART_KINDS,
      scenarioGroups: SCENARIO_GROUPS.map((g) => ({ id: g.id, label: g.label, desc: g.desc })),
      strategies: STRATEGIES.map((x) => ({
        id: x.id, name: x.name, description: x.description,
        params: x.params.map((p) => ({ key: p.key, label: p.label, type: p.type, min: p.min, max: p.max, step: p.step, default: p.default })),
        mslConvertible: MSL_CONVERTIBLE.includes(x.id),
        sweepable: x.params.some((p) => (p.type === 'number' && p.min !== undefined && p.max !== undefined && p.max > p.min) || (p.type === 'select' && (p.options?.length ?? 0) > 1)),
      })),
    }
  }
  stop(): void { this.runId++; if (this.timer) clearInterval(this.timer) }
  /** past builtin runs (newest last) and what happened to the setups that survived the run before the latest one */
  history() {
    const runs = readJson<HistRun[]>(HIST_PATH, [])
    const latest = runs[runs.length - 1]
    const same = (a: HistRun, b: HistRun) => a.tf === b.tf && a.assets.slice().sort().join() === b.assets.slice().sort().join()
    const prev = latest ? [...runs.slice(0, -1)].reverse().find((r) => same(r, latest)) : undefined
    const rows = prev && latest ? prev.setups.filter((x) => x.verdict !== 'does-not-survive').map((x) => {
      const now = latest.setups.find((y) => y.asset === x.asset && y.title === x.title && y.expiryBars === x.expiryBars)
      const decayed = !now || now.verdict === 'does-not-survive' || (now.holdoutWinRate !== null && x.holdoutWinRate !== null && now.holdoutWinRate < x.holdoutWinRate - 0.05)
      return { asset: x.asset, title: x.title, expiryBars: x.expiryBars, prevVerdict: x.verdict, prevWinRate: x.holdoutWinRate, nowVerdict: now?.verdict ?? 'not in the latest top list', nowWinRate: now?.holdoutWinRate ?? null, decayed }
    }) : []
    // the same idea on another timeframe (latest run of each other tf that searched any of the same pairs)
    const crossTf: { asset: string; title: string; tf: string; verdict: string; winRate: number | null; otherTf: { tf: string; verdict: string; winRate: number | null }[] }[] = []
    if (latest) {
      const others = new Map<string, HistRun>()
      for (const r of runs) if (r.tf !== latest.tf && r.assets.some((a) => latest.assets.includes(a))) others.set(r.tf, r)
      for (const x of latest.setups) {
        if (x.verdict === 'does-not-survive') continue
        const hit = [...others.values()].map((r) => { const m = r.setups.filter((y) => y.asset === x.asset && y.title === x.title && y.verdict !== 'does-not-survive').sort((a, b) => (b.holdoutWinRate ?? 0) - (a.holdoutWinRate ?? 0))[0]; return m ? { tf: r.tf, verdict: m.verdict, winRate: m.holdoutWinRate } : null }).filter((v): v is { tf: string; verdict: string; winRate: number | null } => !!v)
        if (hit.length) crossTf.push({ asset: x.asset, title: x.title, tf: latest.tf, verdict: x.verdict, winRate: x.holdoutWinRate, otherTf: hit })
      }
    }
    return { crossTf, runs: runs.map((r) => ({ at: r.at, tf: r.tf, assets: r.assets, survives: r.setups.filter((x) => x.verdict === 'survives').length, setups: r.setups.length })), compare: prev && latest ? { prevAt: prev.at, latestAt: latest.at, rows } : null, schedule: this.schedule() }
  }
  schedule(): Schedule { return readJson<Schedule>(SCHED_PATH, { enabled: false, everyHours: 24, input: null, lastRunAt: null }) }
  setSchedule(enabled: boolean, everyHours: number): { ok: boolean; error?: string; schedule?: Schedule } {
    const sc = this.schedule()
    const input = this.lastInput ?? sc.input
    if (enabled && !input) return { ok: false, error: 'run a search once first - the schedule repeats the last one' }
    const next: Schedule = { enabled, everyHours: Math.max(1, Math.min(168, Math.round(everyHours) || 24)), input, lastRunAt: sc.lastRunAt ?? Date.now() }
    writeJson(SCHED_PATH, next)
    return { ok: true, schedule: next }
  }
  status(): FuzzState { return this.state }
  /** wipe every result (and the saved copy); a running search is stopped first */
  clear(): boolean {
    const was = this.state.status === 'running'
    this.runId++
    this.state = this.fresh()
    try { rmSync(LAST_PATH, { force: true }) } catch { /* nothing saved */ }
    return was
  }
  cancel(): boolean {
    if (this.state.status !== 'running') return false
    this.runId++
    this.state = { ...this.state, status: 'idle', progress: { ...this.state.progress, current: null } }
    return true
  }

  begin(o: FuzzStartOpts = {}): { ok: true; total: number } | { ok: false; error: string } {
    if (this.state.status === 'running') return { ok: false, error: 'a fuzz run is already in progress - poll /fuzz or cancel it' }
    if (!(o as { scheduledRun?: boolean }).scheduledRun && (o.mode ?? 'builtin') === 'builtin') this.lastInput = JSON.parse(JSON.stringify(o))
    const mode = o.mode === 'msl' ? 'msl' : o.mode === 'strategy' ? 'strategy' : 'builtin'
    const tf = o.tf ?? '1m'
    if (!(ALL_TIMEFRAMES as string[]).includes(tf)) return { ok: false, error: `unknown timeframe '${tf}'` }
    const multi = mode === 'msl' && Array.isArray(o.scripts)
      ? o.scripts.filter((x) => x && typeof x.script === 'string' && x.script.trim()).slice(0, MAX_SCRIPTS).map((x, i) => ({ name: String(x.name || `strategy ${i + 1}`).slice(0, 60), script: x.script }))
      : []
    if (mode === 'msl' && !multi.length && !(typeof o.script === 'string' && o.script.trim())) return { ok: false, error: 'msl mode needs a `script` (or a `scripts` list)' }
    if (mode === 'strategy' && !STRATEGIES.some((x) => x.id === o.strategyId)) return { ok: false, error: `strategy mode needs a Strategy Lab \`strategyId\` (see /fuzz_catalog); got '${String(o.strategyId)}'` }
    const bars = Math.max(MIN_BARS, Math.min(5000, Math.round(Number(o.bars) || 3000)))
    const expiryBars = (Array.isArray(o.expiryBars) && o.expiryBars.length ? o.expiryBars : mode === 'builtin' ? [1, 2, 3, 5] : [3])
      .map((x) => Math.round(Number(x))).filter((x) => Number.isFinite(x) && x >= 1 && x <= 60).slice(0, 10)
    if (!expiryBars.length) return { ok: false, error: 'expiryBars must hold whole numbers between 1 and 60' }
    const payout = Number.isFinite(Number(o.payout)) && Number(o.payout) > 0 && Number(o.payout) <= 2 ? Number(o.payout) : 0.85
    const labOk = new Set([...labCatalog(), ...candleCatalog()].map((x) => x.id))
    const families = (Array.isArray(o.families) && (o.families.length || (Array.isArray(o.chartKinds) && o.chartKinds.length)) ? o.families : ALL_FAMILIES).filter((f): f is FuzzFamilyId => (ALL_FAMILIES as string[]).includes(f) || labOk.has(f))
    const kindOk = new Set(CHART_KINDS.map((k) => k.id as string))
    const chartKinds = (Array.isArray(o.chartKinds) ? o.chartKinds : []).map(String).filter((k) => kindOk.has(k))
    if (Array.isArray(o.chartKinds) && o.chartKinds.length && !chartKinds.length) return { ok: false, error: `unknown chart kinds - use ${[...kindOk].join(', ')}` }
    if (chartKinds.length && !families.includes('chart')) families.push('chart')
    const depth = Math.max(1, Math.min(3, Math.round(Number(o.depth) || 2)))
    const known = new Set(SCENARIO_GROUPS.map((g: any) => g.id))
    const scenarios = Array.isArray(o.scenarios) ? o.scenarios.map(String).filter((x) => known.has(x)) : undefined
    const searchMode = o.searchMode === 'singles' || o.searchMode === 'combos' ? o.searchMode : 'both'
    const triggerFamilies = (Array.isArray(o.triggerFamilies) ? o.triggerFamilies : []).map(String).filter((f) => families.includes(f as FuzzFamilyId))
    if (mode === 'builtin' && !families.length) return { ok: false, error: `unknown families - use ${ALL_FAMILIES.join(', ')}` }
    const universe = this.market.listAssets().filter((a) => a.open)
    let list: { ticker: string; otc: boolean; label?: string; script?: string }[]
    if (Array.isArray(o.assets) && o.assets.length) {
      const want = new Set(o.assets.map((a) => String(a).trim().toUpperCase()))
      list = universe.filter((a) => want.has(a.ticker.toUpperCase())).map((a) => ({ ticker: a.ticker, otc: Boolean(a.otc) }))
    } else {
      const scope = o.scope === 'real' || o.scope === 'otc' ? o.scope : 'all'
      list = universe.filter((a) => scope === 'all' || (scope === 'otc') === Boolean(a.otc)).slice(0, Math.max(1, Math.min(5, Math.round(Number(o.limit) || 1)))).map((a) => ({ ticker: a.ticker, otc: Boolean(a.otc) }))
    }
    list = list.slice(0, MAX_PAIRS)
    if (multi.length) list = multi.flatMap((m) => list.map((l) => ({ ...l, label: m.name, script: m.script })))
    if (list.length > MAX_RUNS) return { ok: false, error: `${list.length} pair x strategy runs is too many for one go (max ${MAX_RUNS}) - pick fewer pairs or strategies` }
    if (!list.length) return { ok: false, error: 'no matching open pairs - pass `assets` (open ones) or a scope' }
    this.runId++
    const id = this.runId
    const barMinutes = TIMEFRAME_SECONDS[tf as Timeframe] / 60
    const utcOffsetHours = Number.isFinite(Number(o.utcOffsetHours)) ? Math.max(-12, Math.min(14, Number(o.utcOffsetHours))) : 0
    this.state = {
      ...this.fresh(), status: 'running', mode, startedAt: Date.now(),
      progress: { done: 0, total: list.length, current: null, phase: 'starting', phaseDone: 0, phaseTotal: 0 },
      opts: { mode, tf, bars, expiryBars, payout, families: mode === 'builtin' ? families : undefined, chartKinds: mode === 'builtin' && chartKinds.length ? chartKinds : undefined, searchMode: mode === 'builtin' ? searchMode : undefined, depth, scenarios, sessionGates: o.sessionGates !== false, triggerFamilies: mode === 'builtin' && triggerFamilies.length ? triggerFamilies : undefined, thin: o.thin, strategyId: mode === 'strategy' ? o.strategyId : undefined, utcOffsetHours, assets: list.map((l) => l.ticker) },
    }
    // start the work on a LATER macrotask, never inside this call: begin() answers the HTTP request first (a heavy first step must not delay that answer - that is how a start request ends in a 524), then the search runs in its own turns
    setTimeout(() => {
      if (id !== this.runId) return
      void this.run(id, list, tf as Timeframe, bars, barMinutes, expiryBars, payout, families, o, utcOffsetHours).catch((err) => {
        if (id !== this.runId) return
        this.state = { ...this.state, status: 'error', finishedAt: Date.now(), error: err instanceof Error ? err.message : String(err) }
        this.ctx.log('fuzzlab', `run failed: ${this.state.error}`)
      })
    }, 40)
    return { ok: true, total: list.length }
  }

  private async run(id: number, list: { ticker: string; otc: boolean; label?: string; script?: string }[], tf: Timeframe, bars: number, barMinutes: number, expiryBars: number[], payout: number, families: FuzzFamilyId[], o: FuzzStartOpts, utcOffsetHours: number): Promise<void> {
    const hooks = (ticker: string) => ({
      yieldNow: tick,
      cancelled: () => id !== this.runId,
      progress: (p: { phase: string; done: number; total: number }) => { if (id === this.runId) this.state.progress = { ...this.state.progress, current: ticker, phase: p.phase, phaseDone: p.done, phaseTotal: p.total } },
    })
    const runStart = Date.now()
    const results: FuzzPairResult[] = []
    const skipped: { asset: string; reason: string }[] = []
    for (let i = 0; i < list.length; i++) {
      if (id !== this.runId) return
      const { ticker, otc, label, script: itemScript } = list[i]
      const tag = label ? `${ticker} · ${label}` : ticker
      this.state.progress = { ...this.state.progress, done: i, current: tag }
      await tick()
      const t0 = Date.now()
      try {
        const candles = this.market.getCandlesDeep(ticker, tf, bars, true)
        if (!candles || candles.length < MIN_BARS) { skipped.push({ asset: ticker, reason: `only ${candles?.length ?? 0} closed bars (need ${MIN_BARS})` }); continue }
        if (this.state.mode === 'builtin') {
          const r = await runFuzz(candles, { barMinutes, expiryBars, payout, families, chartKinds: this.state.opts.chartKinds as string[] | undefined, searchMode: this.state.opts.searchMode as 'both' | 'singles' | 'combos' | undefined, depth: this.state.opts.depth as number | undefined, scenarios: this.state.opts.scenarios as string[] | undefined, sessionGates: this.state.opts.sessionGates as boolean | undefined, triggerFamilies: this.state.opts.triggerFamilies as string[] | undefined, thin: o.thin, utcOffsetHours, top: Math.max(1, Math.min(25, Math.round(Number(o.top) || 10))), regimeSearch: o.regimeSearch !== false }, hooks(ticker))
          if (id !== this.runId) return
          if (!r.ok) skipped.push({ asset: ticker, reason: r.error ?? 'fuzz failed' })
          else results.push({ asset: ticker, otc, bars: candles.length, barsRequested: bars, builtin: r, ms: Date.now() - t0 })
        } else {
          // the whole run must fit TOTAL_BUDGET_MS: this run gets its own budget, shrunk to its fair share of what is left
          const wanted = Math.max(10, Math.min(900, Number(o.budgetSec) || 120)) * 1000
          const share = (TOTAL_BUDGET_MS - (Date.now() - runStart)) / (list.length - i)
          if (share < 8_000) { skipped.push({ asset: tag, reason: 'the 30 minute cap for one fuzz run was reached before this one' }); continue }
          const common = { asset: ticker, barMinutes, expiryBars, payout, utcOffsetHours, trials: Math.max(10, Math.min(1000, Math.round(Number(o.trials) || 200))), budgetMs: Math.min(wanted, share), top: Math.max(1, Math.min(25, Math.round(Number(o.top) || 10))), filterSearch: o.filterSearch !== false, regimeSearch: o.regimeSearch !== false }
          const r = this.state.mode === 'strategy'
            ? await runStrategyFuzz(candles, { ...common, strategyId: o.strategyId!, tf }, hooks(ticker))
            : await runMslFuzz(candles, { ...common, script: itemScript ?? o.script! }, hooks(ticker))
          if (id !== this.runId) return
          if (!r.ok) skipped.push({ asset: tag, reason: r.error ?? 'fuzz failed' })
          else results.push({ asset: ticker, otc, bars: candles.length, barsRequested: bars, msl: r, ms: Date.now() - t0, ...(label ? { label, script: itemScript } : {}) })
        }
      } catch (err) {
        skipped.push({ asset: tag, reason: err instanceof Error ? err.message : String(err) })
      }
      this.state.results = [...results]
      this.state.skipped = [...skipped]
    }
    if (id !== this.runId) return
    // the same idea holding on several pairs is far more credible than one pair's winner
    if (this.state.mode === 'builtin' && results.length > 1) {
      const sig = (t: { title: string; expiryBars: number }) => `${t.title}|${t.expiryBars}`
      const holds = new Map<string, string[]>()
      for (const r of results) for (const t of r.builtin?.top ?? []) if ((t.holdout.winRate ?? 0) >= t.breakeven && t.holdout.trades >= 10) { const k = sig(t); const a = holds.get(k) ?? []; if (!a.includes(r.asset)) a.push(r.asset); holds.set(k, a) }
      for (const r of results) for (const t of r.builtin?.top ?? []) { const a = holds.get(sig(t)) ?? []; t.crossPair = { pairs: a.length, of: results.length, assets: a } }
    }
    this.state = { ...this.state, status: 'done', finishedAt: Date.now(), progress: { ...this.state.progress, done: list.length, current: null, phase: 'done' }, results, skipped }
    saveLast(this.state)
    if (this.state.mode === 'builtin' && results.length) {
      const setups: HistSetup[] = []
      for (const r of results) for (const t of r.builtin?.top ?? []) setups.push({ asset: r.asset, title: t.title, expiryBars: t.expiryBars, verdict: t.verdict, holdoutWinRate: t.holdout.winRate, holdoutTrades: t.holdout.trades, allWinRate: t.all.winRate, allTrades: t.all.trades })
      const runs = readJson<HistRun[]>(HIST_PATH, [])
      runs.push({ at: Date.now(), tf: String(tf), assets: results.map((r) => r.asset), families: families.map(String), setups })
      writeJson(HIST_PATH, runs.slice(-20))
    }
    this.ctx.log('fuzzlab', `done: ${results.length} pair(s) searched, ${skipped.length} skipped`)
  }
}

export const fuzzLabPlugin: Plugin = {
  name: 'fuzzlab',
  start: async (ctx) => {
    const svc = new FuzzLabService()
    ctx.provide('fuzzlab', svc)
    await svc.start(ctx)
  },
}
