// IQAIR//OS - Screener2 plugin (DISCOVERY layer, Confluence Signal engine)
// NOT a Screener clone - a market-wide sweep of the SAME engine the
// single-asset Confluence Signal panel/confluence_read use (confluenceSignalOnly,
// on the same deep candle read - market.getCandlesDeep(asset, tf, 1500),
// archived + live tail). A row carries the real CompositeSignal.factors array
// (EMA Stack, ADX/DI, Regression Slope, Supertrend, RSI, MACD Hist, Stochastic
// K/D, Bollinger %B, Z-Score, Williams %R, Markov P(up), Hurst Exponent,
// Kalman/OU Stretch, Pattern Bias) - the exact factor breakdown the panel
// shows for one pair - not the Screener's derived scalar columns (rsi/adx/
// regime/hurst/ouZ/pUp as plain numbers, topPattern as a name). The UI is
// responsible for rendering each row as a shrunk version of the panel's own
// meter + factor list, not a data-table row.

import type { AssetCategory, Factor, Timeframe } from '../types'
import { TIMEFRAME_SECONDS } from '../types'
import type { KernelContext, Plugin } from '../kernel'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MarketDataService } from './market-data'
import { confluenceSignalOnly } from '../analytics/engine'
import { searchInstruments } from '../universe'
import { runScan, BusyError } from '../lib/heavy'

/** One pair's full Confluence Signal read - everything the single-asset panel
 * shows (meter + factor votes), plus the metadata needed to list/sort/click it. */
export interface ConfluenceRow {
  asset: string
  name: string
  category: AssetCategory
  otc: boolean
  tf: Timeframe
  price: number
  score: number // -100..100, same as the panel's meter
  direction: 'call' | 'put' | 'none'
  confidence: number // 0..100
  factors: Factor[] // the exact 14-factor breakdown the panel lists
  payout: number
  ts: number // candle time the row was computed on
  computedTs: number // wall clock when computed
  /** closed bars this CALL/PUT has been standing as of the bar the row was scored on (0 = it just appeared). When the row had to be rebuilt without history the count is a lower bound capped at freshBars + 1, which is already "stale". */
  age: number
}

/** A row as served: the stored row plus how far it lags the newest closed candle and whether it still counts as a FRESH signal. */
export interface ConfluenceRowOut extends ConfluenceRow {
  /** closed bars between the candle this row was scored on and the newest closed candle (0 = current) */
  behind: number
  /** CALL/PUT that has been standing no more than `freshBars` bars (age + behind), i.e. a signal that is still new */
  fresh: boolean
}

export interface Screener2Config {
  /** false = the sweep is paused (no scanning, rows stay as they were). Saved across restarts. */
  enabled: boolean
  tfs: Timeframe[]
  category: 'all' | AssetCategory | 'otc'
  batch: number // small - each pair re-fits the full engine on 1500 deep candles
  minCandles: number
  /** a signal older than this many closed bars is stale, not fresh */
  freshBars: number
}

export const DEFAULT_SCREENER2_CONFIG: Screener2Config = {
  enabled: true,
  tfs: ['1m', '5m', '15m'],
  category: 'all',
  batch: 3,
  minCandles: 240,
  freshBars: 3,
}

/** Deep-read depth, matching AnalyticsService.analyze()'s getCandlesDeep call
 * exactly - the real source of a "panel vs sweep" divergence is candle depth
 * (EMA200/Markov lookback 500/Hurst/regression all starved on a shallow
 * window), not the OU model, which is identical either way. */
const DEEP_CANDLES = 1500

const VALID_TFS: Timeframe[] = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']
const SWEEP_COOLDOWN_MS = 20_000

export class Screener2Service {
  private ctx!: KernelContext
  private market!: MarketDataService
  config: Screener2Config = { ...DEFAULT_SCREENER2_CONFIG }
  private rows = new Map<string, ConfluenceRow>()
  private queue: { asset: string; tf: Timeframe }[] = []
  private stale = new Set<string>()
  /** per pair+tf: the direction last seen, the candle it was seen on and how many closed bars it has held */
  private dirState = new Map<string, { dir: 'call' | 'put' | 'none'; ts: number; age: number }>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private lastSweepTs = 0
  private lastSweepMs = 0
  private sweeping = false
  private started = 0

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use<MarketDataService>('market')
    this.started = Math.floor(Date.now() / 1000)
    try { const f = join(process.cwd(), 'data', 'screener2-enabled.json'); if (existsSync(f)) this.config.enabled = JSON.parse(readFileSync(f, 'utf8')).enabled !== false } catch { /* default: on */ }

    ctx.bus.on('candle', ({ asset, tf, closed }) => {
      if (!closed) return
      const key = `${asset}|${tf}`
      if (this.rows.has(key)) this.stale.add(key)
    })

    this.scheduleNext(1_200)
    ctx.log('screener2', `Confluence Signal sweep online - targets ${this.config.tfs.join('/')} across the full universe`)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  // ---------- configuration ----------

  configure(patch: Partial<Screener2Config>): { ok: boolean; config: Screener2Config; error?: string } {
    if (patch.enabled !== undefined) {
      this.config.enabled = Boolean(patch.enabled)
      try { mkdirSync(join(process.cwd(), 'data'), { recursive: true }); writeFileSync(join(process.cwd(), 'data', 'screener2-enabled.json'), JSON.stringify({ enabled: this.config.enabled })) } catch { /* not saved - still applies until restart */ }
      this.ctx.log('screener2', this.config.enabled ? 'resumed' : 'paused - no scanning until resumed')
    }
    if (patch.tfs !== undefined) {
      const tfs = (Array.isArray(patch.tfs) ? patch.tfs : [])
        .map((t) => String(t) as Timeframe)
        .filter((t) => VALID_TFS.includes(t))
      if (!tfs.length) return { ok: false, config: this.config, error: `tfs must be a non-empty list from ${VALID_TFS.join('|')}` }
      this.config.tfs = [...new Set(tfs)].slice(0, 4)
      this.resetSweep()
    }
    if (patch.category !== undefined) {
      const c = String(patch.category)
      if (!['all', 'otc', 'forex', 'crypto', 'commodity', 'stock', 'index'].includes(c)) {
        return { ok: false, config: this.config, error: `unknown category ${c}` }
      }
      this.config.category = c as Screener2Config['category']
      this.resetSweep()
    }
    if (patch.batch !== undefined) this.config.batch = Math.min(12, Math.max(1, Math.round(Number(patch.batch) || DEFAULT_SCREENER2_CONFIG.batch)))
    if (patch.freshBars !== undefined) { this.config.freshBars = Math.min(30, Math.max(1, Math.round(Number(patch.freshBars) || DEFAULT_SCREENER2_CONFIG.freshBars))); this.dirState.clear(); this.rows.clear() }
    if (patch.minCandles !== undefined) this.config.minCandles = Math.min(700, Math.max(60, Math.round(Number(patch.minCandles) || DEFAULT_SCREENER2_CONFIG.minCandles)))
    this.ctx.log('screener2', `config updated - tfs ${this.config.tfs.join('/')} category ${this.config.category}`)
    return { ok: true, config: { ...this.config } }
  }

  private resetSweep(): void {
    this.queue = []
    this.lastSweepTs = 0
  }

  // ---------- scanning ----------

  /** Self-pacing loop (replaces a fixed 1.2 s interval): the next tick waits at least 3x as long as this one WORKED, so a heavy sweep can never use more than ~25% of the event loop, and a tick is skipped outright while the kernel is already lagging (the sweeps over a 1000-pair universe were pinning the loop and freezing every request, including the data export). */
  private scheduleNext(delayMs: number): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      const t = Date.now()
      const lag = Number((globalThis as { __kernelLagMs?: number }).__kernelLagMs ?? 0)
      if (!this.config.enabled) { this.scheduleNext(5_000); return }
      const done = () => {
        const work = Date.now() - t
        this.scheduleNext(Math.min(30_000, Math.max(1_200, work * 3, lag > 400 ? 4_000 : 0)))
      }
      if (lag < 400) void this.pump().catch(() => { /* pump never throws out of the loop */ }).finally(done); else done()
    }, delayMs)
  }

  private buildQueue(): void {
    const t0 = Date.now()
    const instruments = searchInstruments('', this.config.category).filter((i) => i.open && this.market.isOptionInstrument(i.ticker)) // only pairs the broker actually quotes a payout for (the auto-discovered ~1400 instruments are mostly not tradeable)
    const queue: { asset: string; tf: Timeframe }[] = []
    for (const tf of this.config.tfs) {
      for (const inst of instruments) queue.push({ asset: inst.ticker, tf })
    }
    const fresh = queue.filter((p) => !this.stale.has(`${p.asset}|${p.tf}`))
    const hot = queue.filter((p) => this.stale.has(`${p.asset}|${p.tf}`))
    this.queue = [...hot, ...fresh]
    this.lastSweepTs = Math.floor(Date.now() / 1000)
    this.lastSweepMs = Date.now() - t0
    this.sweeping = true
  }

  private async pump(): Promise<void> {
    if (this.sweeping && this.queue.length === 0) {
      this.sweeping = false
      this.ctx.log('screener2', `sweep complete - ${this.rows.size} pairs scored (queue drain ${this.lastSweepMs}ms)`)
    }
    if (!this.queue.length) {
      const nowSec = Math.floor(Date.now() / 1000)
      if (nowSec - this.lastSweepTs >= SWEEP_COOLDOWN_MS / 1000 || !this.rows.size) this.buildQueue()
      return
    }
    const batch = this.queue.splice(0, this.config.batch)
    // candles are read here (cheap, needs live services); the heavy indicator maths runs on the scan worker thread, so the kernel keeps answering sockets during a sweep
    const items: { asset: string; tf: Timeframe; candles: ReturnType<MarketDataService['getCandles']> }[] = []
    for (const { asset, tf } of batch) {
      try {
        const candles = this.market.getCandlesDeep(asset, tf, DEEP_CANDLES, true)
        if (candles.length >= this.config.minCandles) items.push({ asset, tf, candles })
      } catch {
        // closed market / unknown pair - dropped, next sweep retries
      }
    }
    if (!items.length) return
    let out: ({ snap?: unknown; error?: string })[] | null = null
    try {
      out = await runScan<({ snap?: unknown; error?: string })[]>('confluenceBatch', [items])
    } catch (err) {
      if (err instanceof BusyError) { this.queue.unshift(...items.map((i) => ({ asset: i.asset, tf: i.tf }))); return } // worker busy: try these again next tick
      out = null // worker unavailable -> score inline below (never stop scanning)
    }
    for (let i = 0; i < items.length; i++) {
      try {
        const r = out?.[i]
        if (r && r.error) continue // thin / garbage pair - next sweep retries
        this.scorePair(items[i].asset, items[i].tf, r?.snap ? { candles: items[i].candles, snap: r.snap } : undefined)
      } catch {
        // thin history / closed market - drop silently, next sweep retries
      }
      if (!out && i % 4 === 3) await new Promise<void>((res) => setImmediate(res)) // inline fallback: yield between pairs
    }
  }

  /** Score one pair with confluenceSignalOnly on the panel's own deep candle
   * read - the row IS the panel's CompositeSignal, nothing derived/renamed. */
  private scorePair(asset: string, tf: Timeframe, pre?: { candles: unknown[]; snap: unknown }): ConfluenceRow {
    // Task 59 (P1): closedOnly - same forming-bar fix as AnalyticsService;
    // the panel's rows must equal what the backtest engine would score.
    const candles = pre ? (pre.candles as ReturnType<MarketDataService['getCandlesDeep']>) : this.market.getCandlesDeep(asset, tf, DEEP_CANDLES, true)
    if (candles.length < this.config.minCandles) throw new Error(`thin history ${asset} ${tf}`)
    const sig = pre ? (pre.snap as ReturnType<typeof confluenceSignalOnly>) : confluenceSignalOnly(candles, asset, tf)
    // Layer-2 NaN hardening (see screener.ts scorePair): the deep read rescues
    // the indicator arrays but a glitched tail candle still leaves sig.price
    // (and anything derived from it) non-finite while score/confidence stay
    // finite - never emit such a row; the next sweep retries.
    for (const [k, v] of [
      ['price', sig.price],
      ['score', sig.score],
      ['confidence', sig.confidence],
    ] as const) {
      if (!Number.isFinite(v)) throw new Error(`non-finite core ${asset} ${tf}: ${k}`)
    }
    const key = `${asset}|${tf}`
    const tfSec = TIMEFRAME_SECONDS[tf]
    const prev = this.dirState.get(key)
    let age = 0
    if (sig.direction !== 'none') {
      const gap = prev ? Math.round((sig.ts - prev.ts) / tfSec) : -1
      if (prev && gap >= 0 && gap <= 1) {
        age = prev.dir === sig.direction ? prev.age + gap : 0
      } else {
        // no continuous history (first look, or the sweep skipped bars): walk back bar by bar until the direction differs, far enough to tell fresh from stale
        const cap = this.config.freshBars + 1
        for (let k = 1; k <= cap && candles.length - k >= this.config.minCandles; k++) {
          let d: 'call' | 'put' | 'none' = 'none'
          try { d = confluenceSignalOnly(candles.slice(0, candles.length - k), asset, tf).direction } catch { d = 'none' }
          if (d === sig.direction) age = k
          else break
        }
      }
    }
    this.dirState.set(key, { dir: sig.direction, ts: sig.ts, age })
    const inst = this.market.assets.find((a) => a.ticker === asset)
    const row: ConfluenceRow = {
      asset,
      name: inst?.name ?? asset,
      category: inst?.category ?? 'forex',
      otc: inst?.otc ?? false,
      tf,
      price: sig.price,
      score: Math.round(sig.score * 10) / 10,
      direction: sig.direction,
      confidence: Math.round(sig.confidence),
      factors: sig.factors,
      payout: this.market.payoutFor(asset, 'binary'),
      ts: sig.ts,
      computedTs: Math.floor(Date.now() / 1000),
      age,
    }
    this.rows.set(`${asset}|${tf}`, row)
    this.stale.delete(`${asset}|${tf}`)
    return row
  }

  // ---------- public API ----------

  /** how far a row lags the newest closed candle, and whether its signal is still fresh */
  private enrich(r: ConfluenceRow): ConfluenceRowOut {
    const tfSec = TIMEFRAME_SECONDS[r.tf]
    const latestClosed = Math.floor(Date.now() / 1000 / tfSec) * tfSec - tfSec
    const behind = Math.max(0, Math.round((latestClosed - r.ts) / tfSec))
    return { ...r, behind, fresh: r.direction !== 'none' && r.age + behind <= this.config.freshBars }
  }

  evaluate(asset: string, tf: Timeframe): ConfluenceRowOut {
    const key = `${asset}|${tf}`
    if (!this.stale.has(key)) {
      const cached = this.rows.get(key)
      if (cached) return this.enrich(cached)
    }
    return this.enrich(this.scorePair(asset, tf))
  }

  hasRow(asset: string, tf: Timeframe): boolean {
    return this.rows.has(`${asset}|${tf}`)
  }

  top(opts: {
    tf?: Timeframe
    category?: string
    direction?: 'all' | 'call' | 'put'
    minScore?: number
    q?: string
    limit?: number
    /** only CALL/PUT signals that are still fresh (standing <= freshBars bars, row not lagging the newest candle) */
    freshOnly?: boolean
  }): { rows: ConfluenceRowOut[]; total: number } {
    const q = (opts.q ?? '').toLowerCase().trim()
    let rows = [...this.rows.values()].map((r) => this.enrich(r))
    if (opts.freshOnly) rows = rows.filter((r) => r.fresh)
    if (opts.tf) rows = rows.filter((r) => r.tf === opts.tf)
    if (opts.category && opts.category !== 'all') {
      if (opts.category === 'otc') rows = rows.filter((r) => r.otc)
      else rows = rows.filter((r) => r.category === opts.category)
    }
    if (opts.direction && opts.direction !== 'all') rows = rows.filter((r) => r.direction === opts.direction)
    if (opts.minScore && opts.minScore > 0) rows = rows.filter((r) => Math.abs(r.score) >= opts.minScore!)
    if (q) rows = rows.filter((r) => `${r.asset} ${r.name}`.toLowerCase().includes(q))
    rows.sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || b.confidence - a.confidence)
    return { rows: rows.slice(0, Math.min(opts.limit ?? 40, 200)), total: rows.length }
  }

  status(): {
    pairs: number
    tfs: Timeframe[]
    category: string
    queue: number
    stale: number
    instruments: number
    lastSweepTs: number
    sweeping: boolean
    uptimeSec: number
    enabled: boolean
  } {
    const instruments = new Set([...this.rows.values()].map((r) => r.asset)).size
    return {
      pairs: this.rows.size,
      tfs: this.config.tfs,
      category: this.config.category,
      queue: this.queue.length,
      stale: this.stale.size,
      instruments,
      enabled: this.config.enabled,
      lastSweepTs: this.lastSweepTs,
      sweeping: this.queue.length > 0,
      uptimeSec: Math.floor(Date.now() / 1000) - this.started,
    }
  }
}

let active: Screener2Service | null = null

export const screener2Plugin: Plugin = {
  name: 'screener2',
  start: async (ctx) => {
    const svc = new Screener2Service()
    active = svc
    ctx.provide('screener2', svc)
    await svc.start(ctx)
  },
  stop: () => {
    active?.stop()
    active = null
  },
}
