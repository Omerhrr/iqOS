// IQAIR//OS - Market Data plugin
// SIM engine: regime-switching geometric brownian motion ticking 1/s per asset,
// with seeded per-timeframe candle history. All timeframes stay consistent with
// the live tick path because every candle is aggregated from the same ticks.
//
// LIVE bridge (iqair): polls the iqair sidecar for candles + prices and merges
// them into the same (asset, tf) series, so the rest of the OS is broker-agnostic.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AssetInfo, Candle, MarketMode, Timeframe } from '../types'
import type { KernelContext } from '../kernel'
import { ALL_TIMEFRAMES, TIMEFRAME_SECONDS } from '../types'
import type { Plugin } from '../kernel'
import { gaussLike } from './random'
import { UNIVERSE, getInstrument, isInstrumentOpen, registerDynamicInstrument } from '../universe'
import type { Store } from '../store'
import { dbWriterFor, type DbWriter } from '../lib/dbwriter'
import { decimalsOf, realDecimals, simTimes } from '../analytics/simfilter'
import { assetIsOtc, isOtcTicker, listExtraOtc, nameLooksOtc, otcBase } from '../lib/otc'
import { learnHours, tradingHours } from '../analytics/tradinghours'

const HISTORY_CANDLES = 760
const MAX_TICKS = 40000
const MEM_CAP = 1500 // in-memory closed bars per asset|tf (unchanged memory profile)
// Task 59: max assets the live poll keeps warm per cycle (charted + watchlists).
// The sidecar serializes broker calls - more than this would stretch the 4s
// poll past the tick cadence. Excess watchlist pairs are skipped (logged hourly).
const MAX_LIVE_POLL_ASSETS = 20
/** how often the traded pairs' prices are read (RAM read on the sidecar, no broker round-trip). The slow poll below shares its loop with 2 s history pulls and needs up to a minute per round,
 * so a bot used to see a candle close 0-60 s late. */
const FAST_PRICE_MS = 2000
/** a pair without a running price stream costs a broker round-trip per read: retry it only this often */
const FAST_RETRY_MS = 20_000
/** pairs the Brain Trader's watchlist gets refreshed per live poll (rotating, candles forced): 50 pairs -> every ~60s at 4s polls */
const BRAIN_ROTATE_PER_POLL = 5
/** pairs of the Auto/Meta Trader universe refreshed per poll (about 4 s apart) */
const UNIVERSE_ROTATE_PER_POLL = 6
/** a rotated pair whose newest bar is older than this has a closed / dead market: it loses its turn for a while, so the live pairs come round more often */
const ROTATE_DEAD_AFTER_SEC = 600
const ROTATE_DEAD_RETRY_MS = 600_000
const ARCHIVE_DEEP = 4000 // max bars hydrated/read from the sqlite archive per asset|tf
const ARCHIVE_CAP = 4000 // archive trim cap per asset|tf (auto-prune)
/** 1m is what strategies are tested on: 4000 bars were under 3 trading days, 40,000 are 4-6 weeks (about 3 MB per pair) */
export const ARCHIVE_CAPS: Record<string, number> = { '1m': 40_000, '30m': 40_000 } // 30m: years of index history for the CFD work
const HISTORY_CHUNK = 1000 // the most candles IQ hands out per request
const HISTORY_BUSY_MS = 600_000
const HISTORY_PAUSE_MS = 1000 // between requests, so live prices and trades keep their turn on the one broker connection
/** timeframes the history download can fetch, and the most days it goes back on each */
const HISTORY_TFS: Record<string, number> = { '1m': 45, '30m': 1500 }
export interface HistoryFill {
  tf?: string
  status: 'idle' | 'running' | 'done' | 'cancelled'; days: number; startedAt?: number; finishedAt?: number; current?: string
  pairs: { asset: string; state: 'waiting' | 'running' | 'done' | 'error'; bars: number; from?: string; note?: string }[]
}
const ARCHIVE_FLUSH_MS = 5000 // batched write cadence
const ARCHIVE_PRUNE_FLUSHES = 60 // ~every 5 minutes
const GAP_FILL_MAX = 720 // max synthetic gap-fill bars per key on boot (12h of 1m)

/** Deterministic PRNG stream per ticker so the SIM universe tells the SAME story on every boot. */
function hashSeed(s: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Glitch filter for candle INGESTION and archive reads (the NaN defense's
 * outermost layer - the screener's finGte gates and NaN-core row rejection
 * are the inner ones). A bar whose OHLC carries a non-finite or non-positive
 * value is not a bar: a glitched freshest candle poisons the direct tail
 * reads downstream (probe-verified: scanSnapshot's price/atrPct/changePct
 * go NaN while score/confidence stay finite), survives the sqlite archive
 * across restarts, and shows the user literal NaN/null on panels and charts.
 * volume 0 is VALID (live tick-rolled bars carry it) - only negative volume
 * is garbage. Shape policing (high>=low etc.) is deliberately NOT done:
 * real feeds can sample the extremes at odd moments and the NaN class is
 * the one that matters. */
export function validCandle(c: Candle): boolean {
  return (
    Number.isFinite(c.time) &&
    Number.isFinite(c.open) && c.open > 0 &&
    Number.isFinite(c.high) && c.high > 0 &&
    Number.isFinite(c.low) && c.low > 0 &&
    Number.isFinite(c.close) && c.close > 0 &&
    Number.isFinite(c.volume) && c.volume >= 0
  )
}

interface Regime {
  drift: number
  anchor: number
}

export class MarketDataService {
  private ctx!: KernelContext
  mode: MarketMode = 'sim'
  // Docker default (see docker-compose.yml) - overwritten by connectLive()'s
  // url argument as soon as the operator connects; this is just the value
  // before any connect ever happens.
  liveUrl = 'http://iqos-sidecar:47313'
  // Sandbox resets kill the sidecar daemon between sessions; the kernel is
  // environment-supervised and always comes back, so IT owns sidecar revival:
  // on a failed connect, spawn the sidecar once and retry (see ensureSidecar).
  private sidecarSpawnTs = 0
  private connectRetrying = false
  private static SIDECAR_CMD = ['/home/z/.venv/bin/python3', '/home/z/my-project/live/iqair_sidecar.py']
  assets: AssetInfo[] = UNIVERSE.map((a) => ({ ...a }))
  private prices = new Map<string, number>()
  private regimes = new Map<string, Regime>()
  private ticks = new Map<string, { ts: number; price: number; vol: number }[]>()
  // candle series per asset per tf (aggregated from ticks)
  private candles = new Map<string, Candle>() // key = asset|tf -> current forming candle
  private closed = new Map<string, Candle[]>() // key = asset|tf -> closed candles
  private seeded = new Set<string>() // assets whose history is materialized
  // PROVENANCE: candles that did NOT come from the broker - deterministic prehistory / gap-fill and anything the SIM engine formed. Kept in a WeakSet (no schema change, no flag on the
  // candle) so they can be dropped the moment real data arrives and are never archived. Before this, sim bars were archived under the real asset name and mixed with real bars.
  private synthBars = new WeakSet<Candle>()
  // keys (asset|tf) whose synthetic bars were already dropped since the feed last went live
  private liveClean = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private liveTimer: ReturnType<typeof setInterval> | null = null
  private fastTimer: ReturnType<typeof setInterval> | null = null
  private fastBusy = false
  private fastRetryAt = new Map<string, number>()
  private flushTimer: ReturnType<typeof setInterval> | null = null
  // live-poll cadence control: ticks (/price) every 4s, the heavy 240-bar
  // candle rebuild only every 60s - it shares the sidecar's single serialized
  // bus with batch price sweeps and used to make the 4s poll time out
  private lastCandlePull = 0
  private lastFeedBarTs = 0 // time of the newest real bar seen (feed freshness)
  private pollFailStreak = 0 // consecutive swallowed pollLive failures (Task 58 alert)
  // Task 59 multi-asset live poll state:
  private pollInFlight = false // re-entrancy guard (poll can outlive the 4s timer)
  private extraCandlePull = new Map<string, number>() // per-extra-asset 60s candle cadence
  private lastFeedBarByAsset = new Map<string, number>() // per-asset freshness anchor
  private archivedUpTo = new Map<string, number>() // incremental real-bar archive watermark
  private warnedPollCap = 0
  private lastCandleTs = new Map<string, number>()
  // glitch-guard accounting (ingestion filter): dropped ticks/bars so feed
  // corruption is visible in the kernel log instead of silently becoming
  // NaN panels. Throttled to one line per minute.
  private glitchDrops = 0
  private lastGlitchLogTs = 0
  private store: Store | null = null
  private dbw: DbWriter | null = null
  private archiveQueue: { asset: string; tf: string; time: number; open: number; high: number; low: number; close: number; volume: number }[] = []
  private flushCount = 0
  activeAsset = 'EURUSD'
  // The sidecar's authenticated account decides which instruments exist on IQ
  // right now (incl. weekend OTC). Fetched from GET /assets on the sidecar.
  private sidecarRows: { ticker: string; category: string; open: boolean; payout: number | null }[] = []
  private sidecarAssets: Set<string> | null = null
  // REAL per-instrument payouts from the IQ account metadata (0-1 fractions;
  // binary + turbo groups report them, margin/digital groups do not).
  private sidecarOptions = new Map<string, boolean>() // ticker -> open now, for everything IQ sells as an option (see fetchSidecarAssets)
  private sidecarPayouts: Map<string, { binary: number | null; turbo: number | null; blitz?: number | null }> = new Map()
  private sidecarAssetsTs = 0
  private static SIDECAR_ASSETS_TTL = 10 * 60_000
  // Payout sample history per instrument (for the /iv_hv IV-proxy series):
  // {t, payout} appended on every metadata refresh that carries a payout,
  // deduped against the last sample so unchanged quotes do not create
  // stair-steps. In-memory by design - accrues live, resets on restart
  // (the /iv_hv response discloses ivSource honestly).
  private payoutHistory: Map<string, { t: number; payout: number }[]> = new Map()
  private static PAYOUT_HISTORY_CAP = 2000

  // Meta-Strategy historical replay: when set, every getCandlesDeep() read
  // (ANY caller - the chart engines, Technical/Reversal panels, the MSL
  // signal-function resolver, ...) is transparently truncated to bars at or
  // before this timestamp instead of "whatever's live right now". This is
  // the ONE primitive that makes a pure-candle Meta-Strategy honestly
  // backtestable: every consumer already funnels through getCandlesDeep (or
  // the shallow getCandles it wraps), so flipping this single flag makes the
  // WHOLE call graph underneath a backtest replay step see the correct
  // historical window with zero changes at each of those call sites - see
  // MetaStrategyService.backtestMeta()'s own doc comment for why this
  // deliberately does NOT extend to every Meta-Strategy source (several
  // read OTHER plugins' live-only scan caches / claim trackers, which this
  // flag cannot make retroactively honest).
  private replayAsof: number | null = null

  setReplayAsof(ts: number | null): void {
    this.replayAsof = ts
  }

  isReplaying(): boolean {
    return this.replayAsof !== null
  }

  /** Refresh the IQ tradable-asset list from the sidecar (10 min TTL).
   * NOTE: the sidecar's get_asset_metadata round-trip against IQ is SLOW
   * (~95s for the full instrument table) - callers must not block on this;
   * kick it and serve the last cached rows (dedupe prevents stampedes when
   * /assets, /instruments and the source switch all fire at once). */
  private sidecarFetch: Promise<Set<string> | null> | null = null
  async ensureSidecarAssets(): Promise<Set<string> | null> {
    if (this.sidecarAssets && Date.now() - this.sidecarAssetsTs < MarketDataService.SIDECAR_ASSETS_TTL) return this.sidecarAssets
    if (this.sidecarFetch) return this.sidecarFetch
    this.sidecarFetch = this.fetchSidecarAssets().finally(() => {
      this.sidecarFetch = null
    })
    return this.sidecarFetch
  }

  /** Force the next ensureSidecarAssets() caller to hit the sidecar instead
   * of serving the (up to 10 min stale) cached rows - used right after a
   * live order comes back rejected as "asset not available", which means
   * our is_open cache is already wrong for that pair and the normal TTL
   * would otherwise let callers keep trusting it for several more minutes. */
  forceRefreshSidecarAssets(): void {
    this.sidecarAssetsTs = 0
    void this.ensureSidecarAssets()
  }

  /**
   * Until 31 Dec 2026 the candles of USDSGD, USDTRY, ETHUSD ... were the REAL market's while IQ sells those options on a machine-made OTC price of the same name. The connector now reads the
   * right instrument; what was stored before is another market and is filed under "<name>-REAL" (nothing is deleted), so no script ever sees the two glued together. Once per name.
   */
  private chartsDone: Set<string> | null = null
  private chartsBusy = new Set<string>() // names being moved: their polls wait
  private static CHARTS_PATH = join(process.cwd(), 'data', 'option_charts.json')
  private optionNames: Record<string, string> = {}
  private sorting = false
  private async sortCharts(moved: string[], kept: string[]): Promise<void> {
    if (this.sorting) return
    this.sorting = true
    try {
      await this.restoreRealCharts(kept)
      await this.setAsideRealCharts(moved)
    } finally { this.sorting = false }
  }

  /**
   * Names IQ sells both as the real market and as OTC are the REAL market here. Undo what the first version did to them (31 Dec 2026, a few hours): their real candles come back from "-REAL",
   * what was stored in between goes to "<name>-OTC", and the last 1000 minutes are read from IQ again so no OTC minute is left among the real ones. Once per name.
   */
  async restoreRealCharts(names: string[], path = MarketDataService.CHARTS_PATH): Promise<string[]> {
    let f: { done?: string[]; restored?: string[] } = {}
    try { f = JSON.parse(readFileSync(path, 'utf8')) } catch { return [] } // the first version never ran here: nothing to undo
    const restored = new Set(f.restored ?? []), done = new Set(f.done ?? []), out: string[] = []
    const url = this.liveUrl.replace(/\/$/, '')
    for (const t of names) {
      if (restored.has(t)) continue
      this.chartsBusy.add(t)
      try {
        const bars = ((await fetch(`${url}/candles?asset=${encodeURIComponent(t)}&size=1000&tf=60`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).catch(() => null)) as { ok?: boolean; candles?: Candle[] } | null)?.candles?.filter((c) => c && validCandle(c)) ?? []
        if (bars.length < 100) { if (done.has(t)) this.ctx.log('market-data', `${t}: could not read its real candles yet - tried again at the next refresh`); continue }
        this.dropMemory(t)
        await this.dbw?.drain(5000).catch(() => {})
        const before = Math.floor(Date.now() / 1000) + 60
        if (done.has(t)) {
          await this.moveAll(t, `${t}-OTC`, before)
          await this.moveAll(`${t}-REAL`, t, before)
        }
        const now = Math.floor(Date.now() / 1000), rows: { asset: string; tf: string; time: number; open: number; high: number; low: number; close: number; volume: number }[] = []
        for (const tf of ALL_TIMEFRAMES) {
          const sec = TIMEFRAME_SECONDS[tf]
          if (sec < 60) continue
          for (const c of this.aggregate(bars, sec)) if (c.time >= bars[0].time && c.time + sec <= now) rows.push({ asset: t, tf, time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })
        }
        this.store?.saveCandles(rows)
        done.delete(t); this.chartsDone?.delete(t); restored.add(t); out.push(t)
        try { writeFileSync(path, JSON.stringify({ done: [...done].sort(), restored: [...restored].sort() })) } catch { this.ctx.log('market-data', `could not write ${path}`) }
        this.ctx.log('market-data', `${t}: back on the real market, last ${bars.length} minutes read again`)
      } finally { this.chartsBusy.delete(t); this.extraCandlePull.delete(t) }
      await new Promise((r) => setTimeout(r, 300))
    }
    return out
  }
  private dropMemory(t: string): void {
    for (const tf of ALL_TIMEFRAMES) { const k = this.key(t, tf); this.closed.delete(k); this.candles.delete(k); this.archivedUpTo.delete(k) }
    this.ticks.set(t, [])
    this.lastFeedBarByAsset.delete(t)
    this.archiveQueue = this.archiveQueue.filter((r) => r.asset !== t)
  }
  private async moveAll(from: string, to: string, before: number): Promise<number> {
    let rows = 0
    for (let n = 1; n > 0; await new Promise((r) => setTimeout(r, 5))) rows += n = this.store?.moveArchive(from, to, before) ?? 0
    return rows
  }

  async setAsideRealCharts(names: string[], path = MarketDataService.CHARTS_PATH): Promise<string[]> {
    if (!this.chartsDone) {
      this.chartsDone = new Set()
      try { for (const t of JSON.parse(readFileSync(path, 'utf8')).done ?? []) this.chartsDone.add(String(t)) } catch { /* first run */ }
    }
    const todo = names.filter((t) => t && !this.chartsDone!.has(t) && !this.chartsBusy.has(t))
    for (const t of todo) this.chartsBusy.add(t)
    const moved: string[] = []
    for (const t of todo) {
      try {
        this.dropMemory(t)
        await this.dbw?.drain(5000).catch(() => {}) // rows already handed to the writer thread land first
        const rows = await this.moveAll(t, `${t}-REAL`, Math.floor(Date.now() / 1000) + 60)
        this.chartsDone.add(t)
        moved.push(t)
        try { mkdirSync(join(path, '..'), { recursive: true }); let restored: string[] = []; try { restored = JSON.parse(readFileSync(path, 'utf8')).restored ?? [] } catch { /* new file */ } writeFileSync(path, JSON.stringify({ done: [...this.chartsDone].sort(), restored })) } catch { this.ctx.log('market-data', `could not write ${path}: after a restart ${t} would be moved again`) }
        this.ctx.log('market-data', `${t}: now reads the OTC price its options are sold on; ${rows} stored rows of the real market kept as ${t}-REAL`)
      } finally { this.chartsBusy.delete(t); this.extraCandlePull.delete(t) }
    }
    return moved
  }

  /**
   * The broker's FINAL candle for the bar that opened at `barTimeSec`. Live closes are sampled every 2 s, so a "closed" candle can miss the last second or two; for a script that compares IQ
   * with another feed to the dollar that miss IS the signal. Reads IQ's own candles until the bar after it exists (or 2 s have passed since it ended) and puts the true bar in memory.
   * false = no answer in time: the caller must not trade on it.
   */
  async settleBar(asset: string, tf: Timeframe, barTimeSec: number, maxMs = 5000): Promise<boolean> {
    if (this.mode !== 'live') return true
    const sec = TIMEFRAME_SECONDS[tf]
    if (sec < 60) return true
    const end = barTimeSec + sec, t0 = Date.now(), url = this.liveUrl.replace(/\/$/, '')
    while (Date.now() - t0 < maxMs) {
      const askedAt = Date.now() / 1000
      const j = (await fetch(`${url}/candles?asset=${encodeURIComponent(asset)}&size=${sec / 60 + 3}&tf=60`, { signal: AbortSignal.timeout(Math.max(500, maxMs - (Date.now() - t0))) }).then((r) => r.json()).catch(() => null)) as { ok?: boolean; candles?: Candle[] } | null
      const bars = (j?.ok ? j.candles ?? [] : []).filter((c) => c && validCandle(c))
      const has = (t: number) => bars.some((c) => c.time === t)
      if (has(end - 60) && (has(end) || askedAt >= end + 2)) {
        const bar = this.aggregate(bars.filter((c) => c.time >= barTimeSec && c.time < end), sec)[0]
        const full = tf === '1m' || has(barTimeSec)
        if (!bar || bar.time !== barTimeSec || !full) return false
        const k = this.key(asset, tf), list = this.closed.get(k) ?? []
        const i = list.findIndex((c) => c.time === barTimeSec)
        if (i >= 0) list[i] = bar
        else { list.push(bar); list.sort((a, b) => a.time - b.time) }
        this.closed.set(k, list)
        this.archiveQueue.push({ asset, tf, time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume })
        return true
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    return false
  }

  private async fetchSidecarAssets(): Promise<Set<string> | null> {
    try {
      // names the owner marked OTC go along: the connector then reads their chart from the instrument the option is sold on
      const otc = listExtraOtc().filter((t) => !nameLooksOtc(t)).join(',')
      const res = await fetch(`${this.liveUrl.replace(/\/$/, '')}/assets${otc ? `?otc=${encodeURIComponent(otc)}` : ''}`, { signal: AbortSignal.timeout(150_000) })
      const data = (await res.json()) as { ok?: boolean; chart_moved?: string[]; chart_kept?: string[]; option_names?: Record<string, string>; assets?: { ticker?: string; asset?: string; category?: string; is_open?: boolean; payout?: number | null; schedule?: number[][] | null }[] }
      const rows = data?.assets ?? []
      for (const r of rows) if (r.schedule?.length && (r.ticker ?? r.asset)) learnHours((r.ticker ?? r.asset)!, r.schedule)
      if (data?.option_names) this.optionNames = data.option_names
      // only a connector that knows about double listings (chart_kept) may give the word: the first version sent EURUSD, sold both as the real pair and as OTC, over to the OTC price
      if (data?.chart_kept) void this.sortCharts(data.chart_moved ?? [], data.chart_kept).catch((err) => this.ctx.log('market-data', `stored candles not sorted: ${(err as Error).message}`))
      // IQ returns the SAME ticker under several groups (binary/digital/
      // turbo/cfd/forex/crypto). Dedupe by ticker; resolve the category by
      // priority (explicit asset class beats option-type group) and open =
      // open in ANY group. Payouts: the turbo/binary groups carry the real
      // commission-derived payout - binary wins the primary field, turbo is
      // kept per kind (null everywhere => payout genuinely unknown).
      const PRIORITY: Record<string, number> = { crypto: 4, forex: 3, cfd: 2 }
      const options = new Map<string, boolean>() // sold as a binary / turbo / blitz / digital option -> open in one of those groups (digital comes without a payout figure)
      const byTicker = new Map<string, { ticker: string; category: string; open: boolean; score: number; binary: number | null; turbo: number | null; blitz: number | null }>()
      for (const r of rows) {
        const t = r.ticker ?? r.asset
        if (!t) continue
        const rawCat = String(r.category ?? '').toLowerCase()
        const score = PRIORITY[rawCat] ?? 1
        const open = Boolean(r.is_open)
        if (rawCat === 'binary' || rawCat === 'turbo' || rawCat === 'blitz' || rawCat === 'digital') options.set(t, (options.get(t) ?? false) || open)
        const pay = typeof r.payout === 'number' && Number.isFinite(r.payout) && r.payout > 0 && r.payout <= 1 ? r.payout : null
        const prev = byTicker.get(t)
        if (!prev) byTicker.set(t, { ticker: t, category: rawCat, open, score, binary: rawCat === 'binary' ? pay : null, turbo: rawCat === 'turbo' ? pay : null, blitz: rawCat === 'blitz' ? pay : null })
        else {
          if (score > prev.score) prev.category = rawCat
          prev.open = prev.open || open
          prev.score = Math.max(prev.score, score)
          if (rawCat === 'binary' && pay !== null) prev.binary = prev.binary === null ? pay : Math.max(prev.binary, pay)
          if (rawCat === 'blitz' && pay !== null) prev.blitz = prev.blitz === null ? pay : Math.max(prev.blitz, pay)
          if (rawCat === 'turbo' && pay !== null) prev.turbo = prev.turbo === null ? pay : Math.max(prev.turbo, pay)
        }
      }
      const out = [...byTicker.values()].map((r) => ({ ticker: r.ticker, category: r.category, open: r.open, payout: r.binary ?? r.turbo, turbo: r.turbo, blitz: r.blitz }))
      if (out.length) {
        this.sidecarRows = out.map((r) => ({ ticker: r.ticker, category: r.category, open: r.open, payout: r.payout }))
        this.sidecarAssets = new Set(out.map((r) => r.ticker))
        this.sidecarOptions = options
        this.sidecarPayouts = new Map(out.map((r) => [r.ticker, { binary: r.payout, turbo: r.turbo ?? r.payout, blitz: r.blitz }]))
        // Task 63: sample the payout curve for the IV-proxy series (dedup:
        // only when the quote actually moved since the last sample)
        const nowSec = Date.now() / 1000
        for (const r of out) {
          if (r.payout === null || !Number.isFinite(r.payout) || r.payout <= 0) continue
          const hist = this.payoutHistory.get(r.ticker) ?? []
          const last = hist[hist.length - 1]
          if (last && Math.abs(last.payout - r.payout) < 1e-9) continue
          hist.push({ t: nowSec, payout: r.payout })
          if (hist.length > MarketDataService.PAYOUT_HISTORY_CAP) hist.splice(0, hist.length - MarketDataService.PAYOUT_HISTORY_CAP)
          this.payoutHistory.set(r.ticker, hist)
        }
        this.sidecarAssetsTs = Date.now()
        const withPay = out.filter((r) => r.payout !== null).length
        this.ctx.log('market-data', `IQ asset universe refreshed: ${out.length} instruments (${out.filter((r) => r.open).length} open, ${out.filter((r) => isOtcTicker(r.ticker)).length} OTC, ${withPay} with real payouts, ${options.size} sold as options of which ${[...options.values()].filter(Boolean).length} open)`)
        this.syncDynamicInstruments(out)
      }
    } catch {
      // sidecar dark / not connected / still crunching - keep the previous set
    }
    return this.sidecarAssets
  }

  /** Catalog any IQ-account instrument we've never seen before, so the user
   * never has to hand-add a pair to universe.ts just because it's tradable
   * on IQ but wasn't part of our curated 115-row starter list (this is how
   * SNAP/SNAP-OTC got added manually before this existed). New rows get
   * schedule 'live' - their open/closed state is trusted straight from IQ's
   * own is_open flag (kept fresh every refresh cycle) rather than guessed at
   * with a time-of-day heuristic. Defaults for fields IQ's metadata doesn't
   * carry (pip size, sim volatility, leverage) are conservative placeholders
   * good enough for trading/backtesting; they don't affect real order sizing,
   * which always goes through the sidecar's own price/expiry quotes. */
  private syncDynamicInstruments(
    rows: { ticker: string; category: string; open: boolean; payout: number | null; turbo: number | null }[]
  ): void {
    let added = 0
    for (const r of rows) {
      if (getInstrument(r.ticker)) continue // already curated or already auto-added
      // Closed AND no payout = a dead listing (about 1100 of the 1395 IQ extras): registering it adds it to every whole-universe scanner, each of which then seeds deep candle history for it from the 1 GB archive. It is picked up on a later refresh once it opens or quotes a payout.
      if (!r.open && r.payout == null) continue
      const otc = isOtcTicker(r.ticker)
      const category = this.mapIQCategory(r.category, r.ticker)
      const base = otcBase(r.ticker).replace(/_/g, ' ')
      const info: AssetInfo = {
        ticker: r.ticker,
        name: base + (otc ? ' OTC' : ''),
        category,
        otc,
        basePrice: this.prices.get(r.ticker) ?? 1,
        pip: category === 'forex' ? 5 : category === 'crypto' ? 2 : 2,
        volatility: category === 'crypto' ? 0.0006 : category === 'forex' ? 0.00005 : 0.0002,
        payout: r.payout ?? 0.8,
        turboPayout: r.turbo ?? undefined,
        digitalPayout: undefined,
        leverage: category === 'forex' ? 30 : 10,
        schedule: 'live',
        open: r.open,
        iqairName: r.ticker,
      }
      if (registerDynamicInstrument(info)) {
        this.assets.push(info)
        this.prices.set(info.ticker, info.basePrice)
        this.regimes.set(info.ticker, { drift: (Math.random() - 0.5) * 2e-5, anchor: info.basePrice })
        this.ticks.set(info.ticker, [])
        added++
      }
    }
    if (added) this.ctx.log('market-data', `auto-discovered ${added} new IQ instrument(s) not in the curated catalog - added live`)
  }

  /** Does this ticker exist on the connected IQ account at all? (membership,
   * not schedule - a closed-but-existing pair is still an IQ asset.) */
  isIQAsset(ticker: string): boolean {
    return this.sidecarAssets?.has(ticker) ?? false
  }

  /** How many IQ instruments are known right now (0 = metadata not loaded yet). */
  get iqAssetCount(): number {
    return this.sidecarAssets?.size ?? 0
  }

  /** Sidecar category strings + ticker shape -> kernel AssetCategory.
   * IQ groups option AVAILABILITY (binary/digital/turbo) alongside asset
   * classes (forex/crypto/cfd) - the option groups carry no class info, so
   * the ticker shape decides: 6-letter bases are currency pairs, the rest
   * are single-name instruments (stocks, some funds). */
  private mapIQCategory(cat: string, ticker: string): 'forex' | 'crypto' | 'commodity' | 'stock' | 'index' {
    const base = otcBase(ticker).toUpperCase()
    const c = cat.toLowerCase()
    if (c === 'crypto') return 'crypto'
    if (c === 'forex') return 'forex'
    if (c === 'cfd') {
      if (/^(XAU|XAG|XPT|XPD|OIL|BRENT|WTI|NGAS|COPPER|SILVER)/.test(base)) return 'commodity'
      if (/SP500|NSDQ|US30|US100|US2000|RUSSELL|DAX|FTSE|NIKKEI|HSI|ESTX|CAC|IBEX|MIB|ASX|SMI|AEX/.test(base)) return 'index'
      if (/^[A-Z]{6}$/.test(base)) return 'forex'
      return 'stock'
    }
    // binary / digital / turbo (and anything unknown)
    if (/^[A-Z]{6}$/.test(base)) return 'forex'
    return 'stock'
  }

  /**
   * THE IQ account's own asset list, built from the authenticated session's
   * metadata - this is the ONLY universe served in IQ mode; the 115-pair sim
   * universe never leaks into it. Prices are known only for polled assets
   * (the active one) - rows without a tick carry price 0 and the UI shows a
   * dash until the pair is opened.
   */
  iqAssetRows(): { ticker: string; name: string; category: 'forex' | 'crypto' | 'commodity' | 'stock' | 'index'; otc: boolean; price: number; payout: number | null; turboPayout?: number | null; schedule: string | undefined; soldAs: string | undefined; open: boolean; iq: boolean }[] {
    return this.sidecarRows.map((r) => {
      const otc = isOtcTicker(r.ticker)
      const pay = this.sidecarPayouts.get(r.ticker)
      return {
        ticker: r.ticker,
        name: otcBase(r.ticker).replace(/_/g, ' ') + (otc ? ' OTC' : ''),
        category: this.mapIQCategory(r.category, r.ticker),
        otc,
        price: this.prices.get(r.ticker) ?? 0,
        // the account's REAL payout - null when IQ doesn't report one for
        // this instrument (margin CFDs/stocks have no fixed payout)
        payout: pay?.binary ?? null,
        turboPayout: pay?.turbo ?? null,
        schedule: tradingHours(r.ticker)?.text, // undefined = not known (never "24/7": IQ closes OTC pairs around their daily reset)
        soldAs: this.optionNames[r.ticker], // IQ's own names of the options behind this ticker; * = the ones this OS buys
        open: r.open,
        iq: true,
      }
    })
  }

  /** Can this instrument be traded on the connected IQ account right now? */
  isIQAvailable(ticker: string): boolean {
    if (!this.sidecarAssets || this.sidecarAssets.size === 0) return true // unknown -> don't hide anything
    const a = this.assets.find((x) => x.ticker === ticker)
    const sym = a?.iqairName ?? ticker
    return this.sidecarAssets.has(sym) || this.sidecarAssets.has(ticker)
  }

  /**
   * Can this ticker actually be traded as an OPTION (binary/turbo) on the
   * connected IQ account? IQ lists every instrument in its metadata, but only
   * some carry a binary/turbo payout - margin CFDs (stocks, indices, many
   * commodities) exist purely as CFDs, and an option order on them is always
   * rejected with "is not a turbo/binary/digital instrument". The honest
   * signal is the account's own payout map: binary/turbo payout reported =
   * options-capable, null = CFD-only. Permissive while the metadata hasn't
   * loaded yet (or in sim mode, where every universe instrument is
   * options-capable by construction) - same "unknown -> don't hide anything"
   * contract as isIQAvailable above, so a cold kernel never blind-drops
   * candidates; the reactive broker-rejection path remains the backstop.
   */
  isOptionInstrument(ticker: string): boolean {
    if (!this.sidecarPayouts || this.sidecarPayouts.size === 0) return true // sim mode / metadata not loaded yet
    const a = this.assets.find((x) => x.ticker === ticker)
    const sym = a?.iqairName ?? ticker
    const pay = this.sidecarPayouts.get(sym) ?? this.sidecarPayouts.get(ticker)
    // Not on the account at all, or on it with no binary/turbo payout (CFD-only)
    return !!pay && pay.binary !== null
  }

  /** Kick an immediate live poll for the active asset (used after /asset switch). */
  refreshActiveLive(): void {
    // force a candle rebuild for the NEW asset and hold ticks until it lands
    // (lastFeedBarTs=0) - never seed the new chart from the old asset's state
    this.lastCandlePull = 0
    this.lastFeedBarTs = 0
    if (this.mode === 'live') void this.pollLive()
  }

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    try {
      this.store = ctx.use<Store>('storeRaw')
    } catch {
      // store not available - archive disabled, pure in-memory mode
    }
    for (const a of this.assets) {
      this.prices.set(a.ticker, a.basePrice)
      this.regimes.set(a.ticker, { drift: (Math.random() - 0.5) * 2e-5, anchor: a.basePrice })
      const zero: { ts: number; price: number; vol: number }[] = []
      this.ticks.set(a.ticker, zero)
    }
    // lazy seed: only the default active asset boots with full history;
    // every other asset seeds on first access (memory-friendly with 100+ instruments)
    this.ensureSeeded(this.activeAsset)
    // wrapped: this runs every 1s outside any request's try/catch - a single
    // bad tick (one asset's data throwing) must never take the whole process
    // down with it. index.ts also has a process-level uncaughtException
    // safety net now, but catching it HERE means one bad asset doesn't skip
    // every OTHER asset's tick for that cycle either.
    this.timer = setInterval(() => {
      try {
        this.tickAll()
      } catch (err) {
        ctx.log('market-data', `tickAll() threw, skipping this cycle: ${(err as Error).message}`)
      }
    }, 1000)
    if (this.store) {
      this.flushTimer = setInterval(() => this.flushArchive(), ARCHIVE_FLUSH_MS)
      ctx.log('market-data', 'candle archive attached - closed bars persist across restarts')
    }
    ctx.log('market-data', `universe online: ${this.assets.length} instruments, ${ALL_TIMEFRAMES.length} timeframes (lazy seeding)`)
    // NOTE: no boot-time session adoption here. The account source (paper vs
    // IQ) is the single routing truth and lives in the execution plugin - the
    // feed only goes live when the operator switches to IQ (or the boot
    // restore finds a persisted IQ source). Otherwise the sim feed would be
    // hijacked by a warm sidecar session the moment the kernel respawns.
  }

  /**
   * Adopt an already-connected iqair sidecar session: no credentials needed,
   * the sidecar holds the authenticated websocket. Returns true when LIVE
   * polling resumed. Safe to call at any time (boot, reconnect, watchdog).
   */
  async adoptSidecarSession(url = this.liveUrl): Promise<boolean> {
    if (this.mode === 'live') return true
    const base = url.replace(/\/$/, '')
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(6000) }) // a busy sidecar (global lock, session resume) can take several seconds to answer /health
      const data = (await res.json()) as { ok?: boolean; connected?: boolean }
      if (!data?.connected) return false
      this.liveUrl = url
      this.mode = 'live'
      this.liveClean.clear()
      this.lastCandlePull = 0
      this.lastFeedBarTs = 0
      this.startFastPrices()
      if (this.liveTimer) clearInterval(this.liveTimer)
      // fire-and-forget async call with no .catch() - a rejected promise
      // here is an unhandled rejection (same crash risk as tickAll above).
      this.liveTimer = setInterval(
        () => void this.pollLive().catch((err) => this.ctx.log('market-data', `pollLive() rejected, skipping this cycle: ${(err as Error).message}`)),
        4000,
      )
      void this.pollLive()
      void this.ensureSidecarAssets()
      this.ctx.log('market-data', `LIVE resumed - adopted connected iqair sidecar @ ${base}`)
      return true
    } catch {
      return false
    }
  }

  /** Materialize history for an instrument on first use: prehistory + archive + gap-fill. */
  ensureSeeded(ticker: string): void {
    if (this.seeded.has(ticker)) return
    const a = this.assets.find((x) => x.ticker === ticker)
    if (!a) return
    this.seeded.add(ticker)
    for (const tf of ALL_TIMEFRAMES) {
      const k = this.key(ticker, tf)
      let series: Candle[] = []
      try {
        if (this.store) series = this.buildSeries(a, tf)
      } catch {
        series = []
      }
      if (!series.length) {
        const nowBucket = this.bucketNow(TIMEFRAME_SECONDS[tf])
        series = this.tagSynth(this.synthPrehistory(a, tf, HISTORY_CANDLES, nowBucket, a.basePrice, mulberry32(hashSeed(`${a.ticker}|${tf}|seed`))))
      }
      this.closed.set(k, series.slice(-MEM_CAP))
    }
  }

  private bucketNow(tfSec: number): number {
    const now = Math.floor(Date.now() / 1000)
    return now - (now % tfSec)
  }

  /**
   * Layered series: [deterministic prehistory][archived bars][deterministic gap-fill].
   * The archive is the real accumulated story; the synthetic parts are pure
   * functions of (ticker, tf, timestamps) so restarts never rewrite history.
   */
  private buildSeries(a: AssetInfo, tf: Timeframe): Candle[] {
    if (!this.store) return []
    const tfSec = TIMEFRAME_SECONDS[tf]
    // glitch guard on the read side: rows archived before the ingestion filter
    // existed must not re-enter the series (and through gap-fill anchoring,
    // not shape the synthetic continuation either)
    const arch = this.store.getCandlesArchive(a.ticker, tf, ARCHIVE_DEEP).filter((c) => c && validCandle(c))
    if (!arch.length) return []
    const series: Candle[] = [...arch]
    // bridge downtime with a deterministic forward walk (continuity up to now)
    const nowBucket = this.bucketNow(tfSec)
    const last = series[series.length - 1]
    const gap = Math.floor((nowBucket - last.time) / tfSec) - 1
    if (gap > 0) {
      const count = Math.min(gap, GAP_FILL_MAX)
      series.push(...this.tagSynth(this.synthForward(a, tf, count, last.time + tfSec, last.close, mulberry32(hashSeed(`${a.ticker}|${tf}|gap`)))))
    }
    // top up with deterministic prehistory so the seeded window stays >= HISTORY_CANDLES
    if (series.length < HISTORY_CANDLES) {
      const need = HISTORY_CANDLES - series.length
      const pre = this.tagSynth(this.synthPrehistory(a, tf, need, series[0].time, series[0].open, mulberry32(hashSeed(`${a.ticker}|${tf}|pre`))))
      series.unshift(...pre)
    }
    return series
  }

  /** Walk forward from (startTs, startPrice) - used for deterministic gap-fill. */
  private synthForward(asset: AssetInfo, tf: Timeframe, count: number, startTs: number, startPrice: number, rng: () => number): Candle[] {
    const tfSec = TIMEFRAME_SECONDS[tf]
    const sigma = asset.volatility * Math.sqrt(tfSec) * (tf === '5s' ? 1.15 : tf === '15s' ? 1.1 : 1)
    const out: Candle[] = []
    let price = startPrice
    let drift = 0
    for (let i = 0; i < count; i++) {
      if (rng() < 0.015) drift = (rng() - 0.5) * sigma * 0.9
      const open = price
      const ret = drift + (sigma * (rng() + rng() + rng() + rng() - 2)) * 0.87
      const close = open * Math.exp(ret)
      const wick = Math.abs(ret) * 1.8 + sigma * 0.6
      const high = Math.max(open, close) * (1 + wick * rng() * 0.55)
      const low = Math.min(open, close) * (1 - wick * rng() * 0.55)
      const volume = Math.round(500 + rng() * 2500 * (1 + Math.abs(ret) / sigma))
      out.push({ time: startTs + i * tfSec, open, high, low, close, volume })
      price = close
    }
    return out
  }

  refreshSchedules(): void {
    const now = new Date()
    for (const a of this.assets) {
      // 'live' (auto-discovered) instruments carry their open state straight
      // from the sidecar's own is_open field (set/kept fresh in
      // fetchSidecarAssets) - recomputing it here would just be a worse
      // heuristic guess at the same fact IQ already told us.
      if (a.schedule === 'live') continue
      a.open = isInstrumentOpen(a, now)
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.liveTimer) clearInterval(this.liveTimer)
    if (this.fastTimer) clearInterval(this.fastTimer)
    if (this.flushTimer) clearInterval(this.flushTimer)
    this.flushArchive() // final write-back
    this.dbw?.drain(2000).catch(() => {})
  }

  /** the archive worker (own thread + connection) when available; null -> inline writes on the main thread */
  private dbwOf(): DbWriter | null {
    if (!this.store) return null
    if (!this.dbw || !this.dbw.alive) this.dbw = dbWriterFor(this.store.path)
    return this.dbw
  }

  /** Write-behind: flush queued closed candles to the sqlite archive (batched). */
  private flushArchive(): void {
    if (!this.store || !this.archiveQueue.length) return
    const batch = this.archiveQueue.splice(0, this.archiveQueue.length)
    try {
      if (!this.dbwOf()?.saveCandles(batch)) this.store.saveCandles(batch)
    } catch {
      // archive write failure must never break the feed
    }
    this.flushCount += 1
    if (this.flushCount % ARCHIVE_PRUNE_FLUSHES === 0) {
      try {
        if (!this.dbwOf()?.pruneCandles(ARCHIVE_CAP, ARCHIVE_CAPS)) this.store.pruneArchive(ARCHIVE_CAP, ARCHIVE_CAPS)
      } catch {
        // pruning is best-effort
      }
    }
  }

  private key(asset: string, tf: Timeframe) {
    return `${asset}|${tf}`
  }

  /** mark generated candles as synthetic (not from the broker) */
  private tagSynth(bars: Candle[]): Candle[] {
    for (const c of bars) this.synthBars.add(c)
    return bars
  }

  /** drop every synthetic / sim-formed bar of one asset|tf (closed history and the forming bar). Returns how many closed bars went. */
  private dropSynthetic(k: string): number {
    const arr = this.closed.get(k)
    let n = 0
    if (arr && arr.length) {
      const keep = arr.filter((c) => !this.synthBars.has(c))
      n = arr.length - keep.length
      if (n) this.closed.set(k, keep)
    }
    const cur = this.candles.get(k)
    if (cur && this.synthBars.has(cur)) this.candles.delete(k)
    return n
  }

  /**
   * `count` bars ENDING right before endTs, rescaled to end at endPrice.
   * Deterministic via the caller's rng stream - the same (ticker, tf) always
   * tells the same story, so research results are reproducible across restarts.
   */
  private synthPrehistory(asset: AssetInfo, tf: Timeframe, count: number, endTs: number, endPrice: number, rng: () => number): Candle[] {
    const tfSec = TIMEFRAME_SECONDS[tf]
    const sigma = asset.volatility * Math.sqrt(tfSec) * (tf === '5s' ? 1.15 : tf === '15s' ? 1.1 : 1)
    const out: Candle[] = []
    const t0 = endTs - count * tfSec
    let price = asset.basePrice * (1 - asset.volatility * Math.sqrt(tfSec) * 6)
    // walk forward with occasional regime shifts so the data has trend + range phases
    let drift = 0
    for (let i = 0; i < count; i++) {
      if (rng() < 0.015) drift = (rng() - 0.5) * sigma * 0.9
      const open = price
      const ret = drift + (sigma * (rng() + rng() + rng() + rng() - 2)) * 0.87
      const close = open * Math.exp(ret)
      const wick = Math.abs(ret) * 1.8 + sigma * 0.6
      const high = Math.max(open, close) * (1 + wick * rng() * 0.55)
      const low = Math.min(open, close) * (1 - wick * rng() * 0.55)
      const volume = Math.round(500 + rng() * 2500 * (1 + Math.abs(ret) / sigma))
      out.push({ time: t0 + i * tfSec, open, high, low, close, volume })
      price = close
    }
    // rescale so the series ends exactly at endPrice
    const scale = endPrice / out[out.length - 1].close
    return out.map((c) => ({
      ...c,
      open: c.open * scale,
      high: c.high * scale,
      low: c.low * scale,
      close: c.close * scale,
    }))
  }

  private tickAll(): void {
    const now = Math.floor(Date.now() / 1000)
    this.refreshSchedules()
    for (const a of this.assets) {
      if (this.mode !== 'sim') break
      const r = this.regimes.get(a.ticker)!
      // occasionally switch regime; mean-revert toward anchor in range mode
      if (Math.random() < 0.004) {
        const roll = Math.random()
        r.drift = roll < 0.38 ? a.volatility * (0.2 + Math.random() * 0.5) : roll < 0.76 ? -a.volatility * (0.2 + Math.random() * 0.5) : 0
      }
      const price = this.prices.get(a.ticker)!
      const pull = r.drift === 0 ? (r.anchor - price) / r.anchor * a.volatility * 0.5 : 0
      const ret = r.drift + pull + gaussLike() * a.volatility
      const next = Math.max(price * Math.exp(ret), a.basePrice * 0.5)
      this.prices.set(a.ticker, next)
      // only form candles for materialized assets (UI/strategy touched them)
      if (!this.seeded.has(a.ticker)) continue
      const tickArr = this.ticks.get(a.ticker)!
      tickArr.push({ ts: now, price: next, vol: Math.round(50 + Math.random() * 300) })
      if (tickArr.length > MAX_TICKS) tickArr.splice(0, tickArr.length - MAX_TICKS)
      this.ctx.bus.emit('tick', { asset: a.ticker, price: next, ts: now })
      for (const tf of ALL_TIMEFRAMES) this.applyTick(a.ticker, tf, tickArr[tickArr.length - 1])
    }
  }

  private applyTick(asset: string, tf: Timeframe, tick: { ts: number; price: number; vol: number }): void {
    // ingestion guard: the tick is the single funnel every timeframe's candle
    // forms through - a non-finite/non-positive price here poisons the forming
    // bar (high/low/close) for ALL timeframes at once. Sim ticks are finite by
    // construction; the live /price poll is truthy-guarded only, so Inf/neg
    // used to slip through. volume NaN would ride the accumulation the same way.
    if (!Number.isFinite(tick.ts) || !Number.isFinite(tick.price) || tick.price <= 0 || !Number.isFinite(tick.vol)) {
      this.dropGlitch(asset, 'ticks', 1)
      return
    }
    const tfSec = TIMEFRAME_SECONDS[tf]
    const bucket = tick.ts - (tick.ts % tfSec)
    const k = this.key(asset, tf)
    // first LIVE tick of this series since the feed went live: the simulated bars (seed, gap-fill, sim ticks) must not sit under real ones
    if (this.mode === 'live' && !this.liveClean.has(k)) {
      this.liveClean.add(k)
      this.dropSynthetic(k)
    }
    const current = this.candles.get(k)
    if (this.mode === 'live' && current && bucket < current.time) return // a slow poll's old price must not reopen a finished bar
    if (!current || current.time !== bucket) {
      if (current) {
        const arr = this.closed.get(k)!
        // regression guard: never file a candle OLDER than the newest closed
        // bar (can happen when sim state and live poll momentarily disagree)
        const lastClosed = arr[arr.length - 1]
        if (!lastClosed || lastClosed.time < current.time) {
          arr.push(current)
          if (arr.length > MEM_CAP) arr.splice(0, arr.length - MEM_CAP)
        }
        // only REAL bars are archived: nothing the sim engine formed (or touched) ever reaches the database under the real asset name
        if (this.mode === 'live' && !this.synthBars.has(current)) {
          this.archiveQueue.push({ asset, tf, time: current.time, open: current.open, high: current.high, low: current.low, close: current.close, volume: current.volume })
        }
        this.ctx.bus.emit('candle', { asset, tf, candle: current, closed: true })
      }
      const fresh: Candle = { time: bucket, open: tick.price, high: tick.price, low: tick.price, close: tick.price, volume: tick.vol }
      if (this.mode === 'sim') this.synthBars.add(fresh)
      this.candles.set(k, fresh)
      this.ctx.bus.emit('candle', { asset, tf, candle: fresh, closed: false })
    } else {
      if (this.mode === 'sim') this.synthBars.add(current) // a real forming bar touched by a sim tick is tainted: never archived, dropped when the feed is live
      current.high = Math.max(current.high, tick.price)
      current.low = Math.min(current.low, tick.price)
      current.close = tick.price
      current.volume += tick.vol
      this.ctx.bus.emit('candle', { asset, tf, candle: current, closed: false })
    }
    this.lastCandleTs.set(k, bucket)
  }

  /** Count + throttled-log one glitch-drop event (ingestion filter). The
   * kernel log is the operator surface - a silent drop would just be a
   * mysteriously missing bar, a logged one is a diagnosable feed. */
  private dropGlitch(asset: string, what: string, n: number): void {
    this.glitchDrops += n
    const now = Date.now()
    if (now - this.lastGlitchLogTs >= 60_000) {
      this.lastGlitchLogTs = now
      this.ctx.log('market-data', `glitch guard: dropped ${n} non-finite ${what} for ${asset} (total ${this.glitchDrops})`)
    }
  }

  // ---------- LIVE bridge (iqair sidecar) ----------

  /**
   * Ensure the iqair sidecar is answering on `url`. Returns true when /health
   * responds. If the sidecar is dark and we have not just tried, spawn it
   * detached (survives kernel restarts; orphaned to init) and give it a
   * grace period before re-checking.
   */
  private async ensureSidecar(url: string): Promise<boolean> {
    const base = url.replace(/\/$/, '')
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) return true
    } catch { /* dark */ }
    if (Date.now() - this.sidecarSpawnTs < 30_000) return false
    this.sidecarSpawnTs = Date.now()
    const [bin, script] = MarketDataService.SIDECAR_CMD
    try {
      if (!existsSync(script)) {
        this.ctx.log('market-data', `sidecar script missing: ${script}`)
        return false
      }
      const child = spawn(bin, [script], { cwd: '/home/z/my-project/live', detached: true, stdio: 'ignore' })
      child.unref()
      this.ctx.log('market-data', 'sidecar dark - spawned live/iqair_sidecar.py')
    } catch (err) {
      this.ctx.log('market-data', `sidecar spawn failed: ${(err as Error).message}`)
      return false
    }
    await new Promise((r) => setTimeout(r, 1200))
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) })
      return res.ok
    } catch {
      return false
    }
  }

  async connectLive(url: string, email: string, password: string, balanceMode: string): Promise<{ ok: boolean; error?: string }> {
    // AUDIT FIX (Task 58, P1): empty credentials + an already-authenticated
    // sidecar used to call adoptSidecarSession() HERE - which flipped the
    // data feed LIVE while the account source stayed 'paper'. The paper
    // settle gate (`mode !== 'sim'` skip) then never settled due paper
    // options: they piled up and settled later at a much-later price. That
    // violated this file's own invariant (see the comment below: the feed
    // goes live EXCLUSIVELY through adoptSidecarSession() when the account
    // source switch demands it). An empty-credential connect now only
    // VERIFIES the sidecar session (health read, no state touched) so the
    // user isn't forced to re-type secrets; the feed switch stays exactly
    // where the invariant says it lives.
    if (!email.trim() && !password.trim()) {
      const base = url.replace(/\/$/, '')
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(4000) })
        const data = (await res.json()) as { ok?: boolean; connected?: boolean }
        if (data?.connected) {
          this.liveUrl = url // remember the endpoint for the later source-switch adopt
          return { ok: true }
        }
        return { ok: false, error: 'sidecar has no authenticated IQ session - enter your credentials to log in' }
      } catch {
        return { ok: false, error: 'sidecar unreachable - cannot verify session' }
      }
    }
    try {
      const res = await fetch(`${url.replace(/\/$/, '')}/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // /connect = login + balance-mode change_balance() on the sidecar -
        // a chain of slow websocket round-trips (can legitimately take ~40s).
        // Without a signal here a hung sidecar pinned the kernel request.
        signal: AbortSignal.timeout(90_000),
        body: JSON.stringify({ email, password, balance_mode: balanceMode }),
      })
      const data = (await res.json()) as { ok: boolean; error?: string }
      if (!data.ok) return { ok: false, error: data.error ?? 'sidecar rejected connection' }
      this.liveUrl = url
      // NOTE: authentication only - the data feed is NOT switched here.
      // Logging in credentials must never hijack a running paper session;
      // the feed goes live exclusively through adoptSidecarSession() when
      // the account source switch (execution plugin) demands it.
      void this.ensureSidecarAssets()
      this.ctx.log('market-data', `iqair session authenticated @ ${url} (feed unchanged - governed by account source)`)
      return { ok: true }
    } catch (err) {
      // Sidecar dark (sandbox reset / fresh boot)? Spawn it and retry once.
      if (!this.connectRetrying && (await this.ensureSidecar(url))) {
        this.connectRetrying = true
        try {
          return await this.connectLive(url, email, password, balanceMode)
        } finally {
          this.connectRetrying = false
        }
      }
      return { ok: false, error: `sidecar unreachable at ${url}: ${(err as Error).message}` }
    }
  }

  disconnectLive(): void {
    this.mode = 'sim'
    this.liveClean.clear()
    if (this.liveTimer) clearInterval(this.liveTimer)
    this.liveTimer = null
    if (this.fastTimer) clearInterval(this.fastTimer)
    this.fastTimer = null
    this.ctx.bus.emit('alert', { level: 'info', message: 'Switched back to SIM engine', ts: Math.floor(Date.now() / 1000) })
  }

  /** prices of the traded pairs, all at once, every 2 s: this is what makes a candle close reach the bots on time */
  private async fastPrices(): Promise<void> {
    if (this.fastBusy || this.mode !== 'live') return
    this.fastBusy = true
    try {
      const url = this.liveUrl.replace(/\/$/, '')
      const t0 = Date.now()
      const due = this.livePollAssets().filter((a) => !this.chartsBusy.has(a) && t0 >= (this.fastRetryAt.get(a) ?? 0))
      await Promise.all(due.map(async (asset) => {
        const d = (await fetch(`${url}/price?asset=${encodeURIComponent(asset)}`, { signal: AbortSignal.timeout(2_500) }).then((r) => r.json()).catch(() => null)) as { ok?: boolean; price?: number; src?: string } | null
        if (!d?.ok || d.src !== 'stream' || typeof d.price !== 'number' || !Number.isFinite(d.price) || d.price <= 0) {
          this.fastRetryAt.set(asset, Date.now() + FAST_RETRY_MS)
          return
        }
        if (this.mode !== 'live') return
        const now = Math.floor(Date.now() / 1000)
        // same freshness rule as the slow poll: a closed market must not tick at its last price
        const feedTs = asset === this.activeAsset ? Math.max(this.lastFeedBarTs, this.lastFeedBarByAsset.get(asset) ?? 0) : (this.lastFeedBarByAsset.get(asset) ?? 0)
        if (!(feedTs > 0 && now - feedTs <= 150)) return
        this.prices.set(asset, d.price)
        for (const tf of ALL_TIMEFRAMES) {
          const cur = this.candles.get(this.key(asset, tf))
          if (cur && cur.close === d.price && now - cur.time < TIMEFRAME_SECONDS[tf]) continue // nothing new for this bar: no event storm
          this.applyTick(asset, tf, { ts: now, price: d.price, vol: 0 })
        }
      }))
    } finally {
      this.fastBusy = false
    }
  }

  private startFastPrices(): void {
    if (this.fastTimer) clearInterval(this.fastTimer)
    this.fastTimer = setInterval(() => void this.fastPrices().catch((err) => this.ctx.log('market-data', `fast prices skipped: ${(err as Error).message}`)), FAST_PRICE_MS)
  }

  /** the broker's newest bar replaces the forming one. It never goes backwards, and when it opens a new bar the finished one is announced (it used to be swallowed, so bots skipped that minute). */
  private adoptForming(asset: string, tf: Timeframe, last: Candle): void {
    const k = this.key(asset, tf)
    const prev = this.candles.get(k)
    if (prev && last.time < prev.time) return
    this.candles.set(k, last)
    if (prev && last.time > prev.time && last.time - prev.time <= TIMEFRAME_SECONDS[tf] * 2) {
      const done = (this.closed.get(k) ?? []).find((c) => c.time === prev.time) ?? prev
      this.ctx.bus.emit('candle', { asset, tf, candle: done, closed: true })
    }
  }

  private async pollLive(): Promise<void> {
    // Task 59: one poll in flight at a time - the multi-asset loop below can
    // outlive the 4s timer when the sidecar is slow; overlapping polls would
    // double-fetch and race the candle merge.
    if (this.pollInFlight) return
    this.pollInFlight = true
    try {
      const url = `${this.liveUrl.replace(/\/$/, '')}`
      // Ticks (/price) every 4s; the 240-bar history rebuild every 60s — but
      // every 8s until the FIRST freshness anchor lands (right after connect
      // or asset switch) so ticks start as soon as possible instead of after
      // a whole minute. Pulling both every 4s used to queue the poll behind
      // batch price sweeps on the sidecar's serialized bus -> "live feed
      // hiccup: timed out".
      const candleEvery = this.lastFeedBarTs === 0 ? 8_000 : 60_000
      const wantCandles = Date.now() - this.lastCandlePull > candleEvery
      if (wantCandles) this.lastCandlePull = Date.now()
      // Task 59 (P1-residual): pollLive used to feed ONLY the charted asset -
      // bots / the auto-trader on any other pair got ZERO candle events, never
      // evaluated, and could not even produce a rejection (silent death).
      // Poll the traded set instead: charted asset + enabled bot watchlists +
      // the auto-trader watchlist, capped to bound sidecar load.
      const assets = this.livePollAssets()
      for (const asset of assets) {
        const extraWantCandles = Date.now() - (this.extraCandlePull.get(asset) ?? 0) > 60_000
        await this.pollLiveAsset(url, asset, asset === this.activeAsset ? wantCandles : extraWantCandles)
      }
      // Brain Trader: its watchlist can be 50+ pairs, far past the 8-pair cap above (the sidecar serializes broker calls), so refresh a rotating
      // slice each poll with candles forced - every pair gets fresh bars about once a minute, which is what a 1m trader reads.
      for (const asset of this.brainRotation(assets)) {
        await this.pollLiveAsset(url, asset, Date.now() - (this.extraCandlePull.get(asset) ?? 0) > 30_000)
      }
      // Auto Trader / Meta Trader scan the whole open universe, but their pools only keep pairs with a FRESH feed - so a pair nobody warmed could never get in (only the charted pair did).
      // Rotate a slice of their unfiltered universe through a forced candle pull every poll so those pairs come alive.
      for (const asset of this.universeRotation([...assets])) {
        // candles only: the /price read next to it armed a price stream per pair (the sidecar keeps 48), so a long rotation kept starting and stopping streams on the broker's one connection
        if (Date.now() - (this.extraCandlePull.get(asset) ?? 0) > 30_000) await this.pollLiveAsset(url, asset, true, false)
      }
    } catch (err) {
      this.ctx.bus.emit('alert', { level: 'warn', message: `live feed hiccup: ${(err as Error).message}`, ts: Math.floor(Date.now() / 1000) })
    } finally {
      this.pollInFlight = false
    }
  }

  /**
   * Assets the live feed must keep warm: the charted asset first, then every
   * enabled bot's watchlist, then the auto-trader watchlist. Capped at
   * MAX_LIVE_POLL_ASSETS - the sidecar serializes broker calls, and an
   * unbounded set would stretch each 4s poll past the tick cadence.
   */
  private livePollAssets(): string[] {
    const out: string[] = []
    const push = (a: unknown) => {
      const up = String(a ?? '').trim().toUpperCase()
      // keep IQ's own spelling: "XAUUSD-op" polled as "XAUUSD-OP" filed its candles under a name no bot watches, so bots on -op tickers never got a single bar
      const t = this.assets?.find((x) => x.ticker === up)?.ticker ?? this.assets?.find((x) => x.ticker.toUpperCase() === up)?.ticker ?? up
      if (t && !out.includes(t)) out.push(t)
    }
    push(this.activeAsset)
    try {
      // SUB-MINUTE PINS: Meta/Omni Trader running a story.sp/ssp/tick/timing script need the live 5s/tick path of the pairs they scan. They name a small STABLE set (not the rotating
      // universe window) and it goes right after the charted pair, so a long bot/auto watchlist can no longer push it past the cap.
      for (const name of ['metaTrader', 'omniTrader', 'mode', 'autopilot']) {
        const eng = this.ctx.use<{ pinnedAssets?: () => string[] }>(name)
        for (const a of eng?.pinnedAssets?.() ?? []) push(a)
      }
    } catch {
      /* engines not loaded */
    }
    try {
      for (const b of this.store?.listBots() ?? []) {
        if (!b?.bot?.enabled) continue
        for (const a of b.bot.watchlist ?? []) push(a)
      }
    } catch {
      /* store unavailable - the charted asset is still polled */
    }
    try {
      const mode = this.ctx.use<{ config?: { watchlist?: string[] } }>('mode')
      for (const a of mode?.config?.watchlist ?? []) push(a)
    } catch {
      /* mode plugin absent */
    }
    try {
      // THE FROZEN-CANDLE BUG (see AiTraderService.watchedAssets' comment):
      // AI Trader's own scanned asset(s) were never kept warm here, so an
      // asset that is only ever scanned by AI Trader (not charted, not on
      // any bot/auto-trader watchlist) never got a live tick/candle - every
      // cycle re-read the same frozen bars, which is why RSI/price/ATR can
      // print IDENTICAL numbers for 30+ minutes straight.
      const ai = this.ctx.use<{ watchedAssets?: () => string[] }>('aiTrader')
      for (const a of ai?.watchedAssets?.() ?? []) push(a)
    } catch {
      /* ai-trader plugin absent */
    }
    try {
      // BUG FIX (reported directly: "Meta Trader only trades the pair I
      // have the chart open on, instead of being global"): Meta Trader's
      // own candidatePool()/pick*() methods were always market-wide (every
      // open asset, never chart-scoped) - but market-data's live poll never
      // kept any of those other assets warm, so in practice only the
      // charted asset (or one on a bot/auto-trader/AI-Trader watchlist) ever
      // had fresh enough candles to produce a tradeable read. This is THE
      // FROZEN-CANDLE BUG (see AiTraderService.watchedAssets()' doc comment
      // above) recurring a third time for a fourth consumer - ported the
      // exact same fix: expose Meta Trader's own candidate universe here so
      // it gets pulled into the warm set too, same as AI Trader's was.
      const metaTrader = this.ctx.use<{ watchedAssets?: () => string[] }>('metaTrader')
      for (const a of metaTrader?.watchedAssets?.() ?? []) push(a)
    } catch {
      /* meta-trader plugin absent */
    }
    try {
      // CFD Trader's pairs, when it is on or still has a trade open
      for (const a of this.ctx.use<{ watchedAssets?: () => string[] }>('cfdTrader')?.watchedAssets?.() ?? []) push(a)
    } catch {
      /* cfd-trader plugin absent */
    }
    try {
      // Omni Trader's scanned pairs (same frozen-candle fix - without it timing.hold saw a frozen price and always aborted "went nowhere")
      const omni = this.ctx.use<{ watchedAssets?: () => string[] }>('omniTrader')
      for (const a of omni?.watchedAssets?.() ?? []) push(a)
    } catch {
      /* omni-trader plugin absent */
    }
    if (out.length > MAX_LIVE_POLL_ASSETS && Date.now() - this.warnedPollCap > 3_600_000) {
      this.warnedPollCap = Date.now()
      this.ctx.log('market-data', `live poll capped at ${MAX_LIVE_POLL_ASSETS} assets - ${out.length - MAX_LIVE_POLL_ASSETS} watchlist pair(s) beyond the cap get no live candles`)
    }
    return out.slice(0, MAX_LIVE_POLL_ASSETS)
  }

  private universeCursor = 0
  private rotateDeadUntil = new Map<string, number>() // rotated pair -> when it may be tried again (its market was closed at the last pull)
  /** the next few pairs of the Auto/Meta Trader scan universe (their warmAssets(), freshness not applied) to refresh, round-robin, skipping pairs already polled this cycle */
  private universeRotation(already: string[]): string[] {
    const seen = new Set<string>(already)
    const pool: string[] = []
    const now = Date.now()
    // scriptpanel = the pairs of the scanner panels somebody is looking at right now
    for (const name of ['mode', 'metaTrader', 'omniTrader', 'scriptpanel']) {
      try {
        for (const a of this.ctx.use<{ warmAssets?: () => string[] }>(name)?.warmAssets?.() ?? []) {
          const t = String(a).trim() // IQ's own spelling: upper-casing it filed "XAUUSD-op" under a name nobody reads
          if (!t || seen.has(t)) continue
          seen.add(t)
          if (now >= (this.rotateDeadUntil.get(t) ?? 0)) pool.push(t)
        }
      } catch { /* engine not loaded */ }
    }
    if (!pool.length) return []
    const take = Math.min(UNIVERSE_ROTATE_PER_POLL, pool.length)
    const out: string[] = []
    for (let i = 0; i < take; i++) out.push(pool[(this.universeCursor + i) % pool.length])
    this.universeCursor = (this.universeCursor + take) % pool.length
    return out
  }

  private brainCursor = 0
  /** the next few Brain Trader pairs to refresh (round-robin), skipping any already polled this cycle */
  private brainRotation(already: string[]): string[] {
    let pool: string[] = []
    try {
      const brain = this.ctx.use<{ watchedAssets?: () => string[] }>('brainTrader')
      pool = (brain?.watchedAssets?.() ?? []).map((a) => String(a).trim().toUpperCase()).filter((a) => a && !already.includes(a))
    } catch {
      return []
    }
    if (!pool.length) return []
    const take = Math.min(BRAIN_ROTATE_PER_POLL, pool.length)
    const out: string[] = []
    for (let i = 0; i < take; i++) out.push(pool[(this.brainCursor + i) % pool.length])
    this.brainCursor = (this.brainCursor + take) % pool.length
    return out
  }

  private async pollLiveAsset(url: string, asset: string, wantCandles: boolean, wantPrice = true): Promise<void> {
    if (this.chartsBusy.has(asset)) return
    try {
      if (wantCandles) this.extraCandlePull.set(asset, Date.now())
      // fire both fetches in parallel, but CONSUME the price first so the
      // tick lands even while the candle pull is still streaming
      const candleJson = (wantCandles
        ? fetch(`${url}/candles?asset=${asset}&size=240&tf=60`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json())
        : Promise.resolve(null)
      ).catch(() => null) as Promise<{ ok: boolean; candles?: Candle[] } | null>
      const priceData = (wantPrice
        ? await fetch(`${url}/price?asset=${asset}`, { signal: AbortSignal.timeout(12_000) })
            .then((r) => r.json())
            .catch(() => null)
        : null) as { ok: boolean; price?: number } | null
      // AUDIT FIX (Task 58, P2): both fetches swallowed EVERY error via
      // `.catch(() => null)` - a dead/busy sidecar silently froze ticks and
      // candles (the freshness gate then stopped all applyTick, starving the
      // live CFD margin monitor) and the "live feed hiccup" alert below
      // never fired because the outer catch only sees non-fetch errors.
      // Consecutive null polls now surface a throttled alert.
      if (!wantPrice) {
        // candle-only refresh of a rotated pair: remember how new its newest bar is (freshness anchor) and rest a closed market. No answer at all (busy connection) proves nothing.
        const j = await candleJson
        if (j?.ok && Array.isArray(j.candles)) {
          const t = j.candles[j.candles.length - 1]?.time ?? 0
          if (t) this.lastFeedBarByAsset.set(asset, Math.max(this.lastFeedBarByAsset.get(asset) ?? 0, t))
          if (Date.now() / 1000 - t > ROTATE_DEAD_AFTER_SEC) this.rotateDeadUntil.set(asset, Date.now() + ROTATE_DEAD_RETRY_MS)
          else this.rotateDeadUntil.delete(asset)
        }
      } else if (!priceData) {
        this.pollFailStreak++
        if (this.pollFailStreak === 3 || (this.pollFailStreak > 0 && this.pollFailStreak % 30 === 0)) {
          this.ctx.bus.emit('alert', {
            level: 'warn',
            message: `live feed failing: ${this.pollFailStreak} consecutive sidecar polls returned nothing - ticks/candles frozen, TP/SL monitoring starved (sidecar @ ${url})`,
            ts: Math.floor(Date.now() / 1000),
          })
        }
      } else {
        this.pollFailStreak = 0
      }
      if (priceData?.ok && typeof priceData.price === 'number' && Number.isFinite(priceData.price) && priceData.price > 0) {
        const now = Math.floor(Date.now() / 1000)
        this.prices.set(asset, priceData.price)
        // Market closed (weekend / session gap)? The sidecar's last REAL bar
        // may be hours old - ticking then would fabricate fake candles at
        // Friday's price. Freshness is judged from the newest bar seen in the
        // 60s candle pulls (any open market forms a bar newer than ~2min;
        // a closed market stays stale between pulls, so no phantom ticks).
        // Task 59: per-asset freshness - a watchlist pair whose market is dark
        // must not tick just because the charted pair's market is open.
        const fresh = await candleJson
        const lastC = fresh?.candles?.[fresh.candles.length - 1]
        if (lastC?.time) {
          this.lastFeedBarByAsset.set(asset, Math.max(this.lastFeedBarByAsset.get(asset) ?? 0, lastC.time))
          if (asset === this.activeAsset) this.lastFeedBarTs = Math.max(this.lastFeedBarTs, lastC.time)
        }
        const feedTs = asset === this.activeAsset ? this.lastFeedBarTs : (this.lastFeedBarByAsset.get(asset) ?? 0)
        if (feedTs > 0 && now - feedTs <= 150) {
          for (const tf of ALL_TIMEFRAMES) this.applyTick(asset, tf, { ts: now, price: priceData.price, vol: 0 })
          // THE DEAD SECONDS-RUNGS FIX: this ring used to be sim-engine-only
          // (tickAll() bailed on mode !== 'sim'), so on a LIVE IQ feed the
          // technical/reversal panels' 1s/2s/3s rungs - which build their
          // bars from recentTicks() - never had a single observation and sat
          // at "warming up" forever. Every real broker quote the poll already
          // fetches lands here too (4s cadence - the rungs' ticksPerBar
          // disclosure shows the honest density); the sidecar's 100ms
          // capture stays the sub-4s source for the tick-desk views.
          const tickArr = this.ticks.get(asset)
          if (tickArr) {
            tickArr.push({ ts: now, price: priceData.price, vol: 0 })
            if (tickArr.length > MAX_TICKS) tickArr.splice(0, tickArr.length - MAX_TICKS)
          }
        }
      } else {
        void (await candleJson) // drain the in-flight candle fetch
      }
      const candleData = wantCandles ? await candleJson : null
      if (candleData?.ok && candleData.candles?.length) {
        // ingestion guard (see validCandle): sidecar bars merge wholesale AND
        // get archived here - an unfiltered glitched bar would poison the
        // closed series, the persistent archive AND prices.set's quote, then
        // come back on every restart via the archive hydration reads.
        const clean = candleData.candles.filter((c) => c && validCandle(c))
        const dropped = candleData.candles.length - clean.length
        if (dropped > 0) this.dropGlitch(asset, 'sidecar candles', dropped)
        if (clean.length) {
          for (const tf of ALL_TIMEFRAMES) {
            // The broker tail is 60s bars. Folding them into a sub-minute timeframe (5s/15s/30s) used to stamp each 1m bar as ONE fake "5s" bar, overwriting the real tick-built bar at
            // that timestamp and leaving the series with one point a minute - which is what story.sp/ssp, the 5s technical rungs etc. then read. Sub-minute bars come ONLY from live ticks.
            // (Still mark the series live and drop the simulated seed under it, as before.)
            if (TIMEFRAME_SECONDS[tf] < 60) {
              const ks = this.key(asset, tf)
              this.liveClean.add(ks)
              this.dropSynthetic(ks)
              continue
            }
            let agg = this.aggregate(clean, TIMEFRAME_SECONDS[tf])
            // the broker tail starts mid-bucket for coarse timeframes: the FIRST bucket is only partly covered, so its OHLC would be wrong. Never merge or archive it.
            if (agg.length && clean[0].time % TIMEFRAME_SECONDS[tf] !== 0) agg = agg.slice(1)
            if (agg.length >= 1) {
              // MERGE, not clobber: the sidecar only serves a short tail (~240
              // 1m bars, even unauthenticated). Replacing wholesale used to
              // throw away the seeded prehistory + archived depth for the
              // active asset every 60s, starving the research lab / backtests
              // of history. Fresh bars win a timestamp collision, older memory
              // survives, capped at the usual MEM_CAP.
              const k = this.key(asset, tf)
              this.liveClean.add(k)
              this.dropSynthetic(k) // real bars are here: the simulated seed / gap-fill under them goes
              const byTime = new Map<number, Candle>()
              for (const c of this.closed.get(k) ?? []) byTime.set(c.time, c)
              // the broker's LAST bar is still forming until its end has passed: it belongs in `candles` (adoptForming below), never among the closed ones,
              // or every "last closed candle" read (bots, panels, scripts) sees a half-made bar until the minute is over
              const lastBar = agg[agg.length - 1], forming = lastBar.time + TIMEFRAME_SECONDS[tf] > Math.floor(Date.now() / 1000)
              for (const c of forming ? agg.slice(0, -1) : agg) byTime.set(c.time, c)
              const merged = [...byTime.values()].sort((a, b) => a.time - b.time)
              this.closed.set(k, merged.slice(-MEM_CAP))
              this.adoptForming(asset, tf, agg[agg.length - 1])
              // Task 59 (P2): archive the real broker bars. The only other
              // archive writer is applyTick's rollover, which in live mode
              // files 4s-sampled bars with volume 0 - the archive (and every
              // post-restart deep read: delta, volume profile, orderflow
              // strategies) was being poisoned with dead volume. agg's last
              // element is the broker's FORMING bar - excluded here. The
              // archive UPSERT (ON CONFLICT DO UPDATE) overwrites the degraded
              // tick-rolled row for the same timestamp.
              const lastArchived = this.archivedUpTo.get(k) ?? 0
              const closedAgg = agg.slice(0, -1).filter((c) => c.time > lastArchived)
              if (closedAgg.length) {
                for (const c of closedAgg)
                  this.archiveQueue.push({ asset, tf, time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })
                this.archivedUpTo.set(k, closedAgg[closedAgg.length - 1].time)
              }
            }
          }
          const lastC = clean[clean.length - 1]
          this.prices.set(asset, lastC.close)
        }
      }
    } catch {
      // per-asset failure must not kill the remaining assets' polls; the
      // pollFailStreak alert above covers systemic sidecar failure
    }
  }

  private aggregate(source: Candle[], tfSec: number): Candle[] {
    const out: Candle[] = []
    let cur: Candle | null = null
    for (const c of source) {
      const bucket = c.time - (c.time % tfSec)
      if (!cur || cur.time !== bucket) {
        if (cur) out.push(cur)
        cur = { time: bucket, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }
      } else {
        cur.high = Math.max(cur.high, c.high)
        cur.low = Math.min(cur.low, c.low)
        cur.close = c.close
        cur.volume += c.volume
      }
    }
    if (cur) out.push(cur)
    return out
  }

  // ---------- public API ----------

  /**
   * closedOnly (Task 59): skip the just-opened forming bar. Decision and
   * analytics reads (confluence, markov, screener, delta, candle math) MUST
   * use it - a 1-tick forming bar read as the "last candle" made every live
   * signal evaluate the freshly-opened bar (markov lastState -> flat ~86% of
   * the time on 1m) while backtests evaluated closed bars only. The chart
   * keeps the default (forming bar included) - it renders the live bar.
   */
  getCandles(asset: string, tf: Timeframe, limit = 400, closedOnly = false): Candle[] {
    this.ensureSeeded(asset)
    const k = this.key(asset, tf)
    const closedArr = this.closed.get(k) ?? []
    const forming = closedOnly ? undefined : this.candles.get(k)
    // The sim engine, the live poll and the archive can momentarily disagree
    // (e.g. right after connecting IQ on a weekend: closed=Friday real bars,
    // forming=stale Sunday sim bar). The chart asserts ascending time - so
    // sort + dedupe here; the newest write wins a timestamp collision.
    const merged = forming ? [...closedArr, forming] : [...closedArr]
    merged.sort((a, b) => a.time - b.time)
    const deduped: Candle[] = []
    for (const c of merged) {
      if (deduped.length && deduped[deduped.length - 1].time === c.time) deduped[deduped.length - 1] = c
      else deduped.push(c)
    }
    return deduped.slice(-limit)
  }

  /**
   * DEEP read: archived bars + in-memory tail merged by time (in-memory wins on overlap).
   * The research lab reads through this so optimizer / walk-forward see the full
   * accumulated history instead of the seeded window.
   */
  getCandlesDeep(asset: string, tf: Timeframe, limit = 2200, closedOnly = false): Candle[] {
    const mode = this.dataSourceMode
    const ov = this.candleOverlay
    if (mode === 'iq' || !ov) return this.getCandlesDeepRaw(asset, tf, limit, closedOnly)
    // 'binance' mode does not need IQ's candles at all; 'volume' mode keeps them and swaps only the volume
    const iq = mode === 'volume' ? this.getCandlesDeepRaw(asset, tf, limit, closedOnly) : []
    const out = ov(asset, tf, iq, limit, closedOnly, mode)
    return out ? this.applyReplayWindow(out, limit) : (mode === 'volume' ? iq : this.getCandlesDeepRaw(asset, tf, limit, closedOnly))
  }

  // ---- external data source (Binance volume / candles): see plugins/binancefeed.ts ----
  // The mode is set only for the duration of ONE synchronous script evaluation (withDataSource), so every
  // other consumer of the market service (charts, scanners, the live feed) keeps seeing IQ's own candles.
  private dataSourceMode: 'iq' | 'volume' | 'binance' = 'iq'
  private candleOverlay: ((asset: string, tf: string, candles: Candle[], limit: number, closedOnly: boolean, mode: 'volume' | 'binance') => Candle[] | null) | null = null
  setCandleOverlay(fn: MarketDataService['candleOverlay']): void { this.candleOverlay = fn }
  withDataSource<T>(mode: 'iq' | 'volume' | 'binance', fn: () => T): T {
    const prev = this.dataSourceMode
    this.dataSourceMode = mode
    try { return fn() } finally { this.dataSourceMode = prev }
  }

  private getCandlesDeepRaw(asset: string, tf: Timeframe, limit = 2200, closedOnly = false): Candle[] {
    // On a live feed the generated filler (seed, up to 12 h of gap-fill after downtime) stays in memory until the pair's first live tick, which on a weekend is days away.
    // Charts may show it; research must not: backtests and replays would settle trades on made-up prices. In sim mode everything is simulated, so it stays.
    const mem = this.getCandles(asset, tf, limit, closedOnly)
    const live = this.mode === 'live' ? mem.filter((c) => !this.synthBars.has(c)) : mem
    let out: Candle[]
    if (!this.store) {
      out = live
    } else {
      let archived: Candle[] = []
      try {
        // read-side glitch guard (see buildSeries): the research lab, screener2's
        // deep read and the backtests all come through here
        archived = this.store.getCandlesArchive(asset, tf, limit).filter((c) => c && validCandle(c))
      } catch {
        out = live
        return this.applyReplayWindow(out, limit)
      }
      if (!archived.length) {
        out = live
      } else if (!live.length) {
        out = archived.slice(-limit)
      } else {
        const liveFirst = live[0].time
        const archLast = archived[archived.length - 1].time
        if (archLast < liveFirst) {
          out = [...archived, ...live].slice(-limit)
        } else {
          // overlap: newest source wins per timestamp
          const byTime = new Map<number, Candle>()
          for (const c of archived) byTime.set(c.time, c)
          for (const c of live) byTime.set(c.time, c)
          out = [...byTime.values()].sort((a, b) => a.time - b.time).slice(-limit)
        }
      }
    }
    return this.applyReplayWindow(out, limit)
  }

  /** Meta-Strategy replay truncation - see `replayAsof`'s own doc comment.
   * Binary search for the cutoff (candles are always time-ascending) so this
   * costs O(log n) + a slice, not a per-call O(n) filter, even though a
   * multi-timeframe replay (the Technical/Reversal ladder) calls this many
   * times per simulated bar. */
  private applyReplayWindow(candles: Candle[], limit: number): Candle[] {
    if (this.replayAsof === null || !candles.length) return candles
    const asof = this.replayAsof
    let lo = 0, hi = candles.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (candles[mid].time <= asof) lo = mid + 1
      else hi = mid
    }
    return lo === candles.length ? candles.slice(-limit) : candles.slice(0, lo).slice(-limit)
  }

  /**
   * Lookback read for the same-time-yesterday scanner: like getCandlesDeep,
   * but when the accumulated series is shallower than `limit` bars the front
   * is extended with the deterministic prehistory walk (the same generator
   * ensureSeeded uses - pure function of ticker|tf, so restarts never rewrite
   * the story), ending exactly at the series' oldest bar. READ-ONLY: nothing
   * is retained or archived. Lets a fresh boot answer "what happened here
   * 24h ago" without first aging a day, while the caller counts real store
   * bars separately to keep the synthetic part visible.
   */
  getCandlesLookback(asset: string, tf: Timeframe, limit: number): Candle[] {
    const base = this.getCandlesDeep(asset, tf, limit, true)
    if (!base.length || base.length >= limit) return base
    const a = this.assets.find((x) => x.ticker === asset)
    if (!a) return base
    const need = limit - base.length
    const pre = this.synthPrehistory(a, tf, need, base[0].time, base[0].open, mulberry32(hashSeed(`${asset}|${tf}|deep`)))
    return [...pre, ...base]
  }

  getPrice(asset: string): number {
    return this.prices.get(asset) ?? 0
  }

  /**
   * Read-only view of the per-asset tick ring (sim: the engine's own 1s
   * prints; LIVE: every real broker quote the 4s poll fetches - see the
   * DEAD SECONDS-RUNGS FIX in pollLiveAsset). ~MAX_TICKS deep. The OTC
   * footprint collector lazily backfills its per-asset micro-tick history
   * from here so a fresh kernel boot doesn't start the velocity footprint
   * from zero. Sub-4s live ticks come from the sidecar's 100ms capture via
   * getTickSeries().
   */
  recentTicks(asset: string, limit = 60000): { ts: number; price: number }[] {
    const arr = this.ticks.get(asset)
    if (!arr || !arr.length) return []
    return arr.slice(-limit).map((t) => ({ ts: t.ts, price: t.price }))
  }


  /**
   * Randomness-audit price series: real sub-candle ticks from the sidecar's
   * buffer when LIVE/IQ and the buffer has enough samples, otherwise the
   * finest candle resolution this OS tracks ('5s'). Always says which one
   * it used (dataSource) so the UI can label the result honestly instead of
   * implying raw tick data when it is really candle-close data.
   */
  /**
   * LAZY sidecar pull for assets this kernel process never warmed (e.g.
   * OTC forensics on an arbitrary pair the UI never opened). One sidecar
   * /candles round trip, capped at IQ's 1000-per-call. No caching - the
   * caller paces itself; the sidecar's global lock stays fair.
   */
  async fetchSidecarCandles(asset: string, tf: Timeframe, limit: number): Promise<Candle[]> {
    try {
      const tfSec = TIMEFRAME_SECONDS[tf] ?? 60
      const url = `${this.liveUrl.replace(/\/$/, '')}/candles?asset=${encodeURIComponent(asset)}&size=${Math.min(1000, Math.max(100, Math.floor(limit)))}&tf=${tfSec}`
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json()) as { ok?: boolean; candles?: Candle[] }
      return (res?.candles ?? []).filter((c) => c && validCandle(c))
    } catch {
      return []
    }
  }

  // ---- history download: older 1m candles from IQ into the archive, on request, one pair at a time ----
  private fill: HistoryFill = { status: 'idle', days: 0, pairs: [] }
  historyStatus(): HistoryFill { return this.fill }
  cancelHistory(): void { if (this.fill.status === 'running') this.fill.status = 'cancelled' }
  startHistory(assets: string[], days: number, tf = '1m'): { ok: boolean; error?: string } {
    if (!this.store) return { ok: false, error: 'no archive attached' }
    if (this.mode !== 'live') return { ok: false, error: 'the IQ feed is not live - connect IQ first' }
    if (this.fill.status === 'running') return { ok: false, error: `a download is already running (${this.fill.current ?? 'starting'})` }
    const list = [...new Set(assets.map((a) => String(a).trim().toUpperCase()).filter(Boolean))].slice(0, 20)
    if (!list.length) return { ok: false, error: 'assets (one or more pairs) is required' }
    if (!HISTORY_TFS[tf]) return { ok: false, error: `tf must be one of ${Object.keys(HISTORY_TFS).join(', ')}` }
    const job: HistoryFill = { status: 'running', tf, days: Math.max(1, Math.min(HISTORY_TFS[tf], Math.round(days) || 30)), startedAt: Date.now(), pairs: list.map((asset) => ({ asset, state: 'waiting', bars: 0 })) }
    this.fill = job
    void this.runHistory(job).catch((err) => this.ctx.log('market-data', `history download stopped: ${(err as Error).message}`)).finally(() => { if (job.status === 'running') job.status = 'done'; job.current = undefined; job.finishedAt = Date.now() })
    return { ok: true }
  }

  /** the 1000 archived 1m bars ending at `end`, when they are there without holes (a weekend is not a hole); null = fetch them */
  private storedChunk(asset: string, end: number): Candle[] | null {
    const rows = this.store?.getCandlesArchiveBefore?.(asset, '1m', end, HISTORY_CHUNK) ?? []
    if (rows.length < HISTORY_CHUNK) return null
    for (let i = 1; i <= rows.length; i++) {
      const from = rows[i - 1].time, gap = (i < rows.length ? rows[i].time : end + 1) - from
      const weekend = !isOtcTicker(asset) && gap >= 40 * 3600 && gap <= 75 * 3600 && [5, 6].includes(new Date((from + 60) * 1000).getUTCDay())
      if (gap > 300 && !weekend) return null
    }
    return rows
  }

  private async runHistory(job: HistoryFill, pauseMs = HISTORY_PAUSE_MS): Promise<void> {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const tf = job.tf ?? '1m', step = TIMEFRAME_SECONDS[tf as Timeframe]
    for (const p of job.pairs) {
      if (job.status !== 'running') return
      p.state = 'running'; job.current = p.asset
      const bucket = this.bucketNow(step), since = bucket - job.days * 86_400, cap = ARCHIVE_CAPS[tf]
      let end = bucket - 1, oldest: Candle | null = null, fails = 0, busySince = 0
      while (job.status === 'running' && end > since && p.bars < cap) {
        const have = tf === '1m' ? this.storedChunk(p.asset, end) : null
        if (have) { p.bars += have.length; oldest = have[0]; end = oldest.time - 1; p.from = new Date(oldest.time * 1000).toISOString(); await sleep(0); continue }
        let got: Candle[] | null = null, why = 'no answer'
        try {
          const url = `${this.liveUrl.replace(/\/$/, '')}/candles?asset=${encodeURIComponent(p.asset)}&tf=${step}&size=${HISTORY_CHUNK}&end=${end}`
          const r = await fetch(url, { signal: AbortSignal.timeout(30_000) }).then((x) => x.json()) as { ok?: boolean; error?: string; candles?: Candle[] }
          if (r?.ok && Array.isArray(r.candles)) got = r.candles; else why = String(r?.error ?? why)
        } catch (err) { why = (err as Error).message }
        if (got) {
          // only closed bars older than what is already here; the newest one must join up with the next bar we hold - otherwise the broker answered for another pair
          const cut: number = oldest ? oldest.time : bucket
          got = got.filter((c) => c && validCandle(c) && c.time < cut && c.time % step === 0)
          const join: Candle | undefined = got[got.length - 1]
          if (oldest && join && Math.abs(join.close / oldest.open - 1) > (oldest.time - join.time <= 10 * step ? 0.02 : 0.1)) { got = null; why = 'the prices did not join up with the newer candles' }
        }
        if (!got) {
          // the one broker connection is shared with live prices and scans: "busy" means wait, not give up (up to 10 minutes)
          if (/busy|timed? ?out|abort/i.test(why)) {
            busySince ||= Date.now()
            if (Date.now() - busySince < HISTORY_BUSY_MS) { p.note = 'waiting: the broker link is busy'; await sleep(pauseMs * 8); continue }
          }
          if (++fails >= 4) { p.state = 'error'; p.note = `stopped after ${p.bars} candles: ${why}`; break }
          await sleep(pauseMs * 3); continue
        }
        fails = 0; busySince = 0; p.note = undefined
        if (!got.length) { p.note = 'IQ has no older candles'; break }
        const rows = got.filter((c) => c.time >= since).map((c) => ({ asset: p.asset, tf, time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: Math.round(c.volume || 0) }))
        if (rows.length && !this.dbwOf()?.saveCandles(rows)) this.store?.saveCandles(rows)
        p.bars += rows.length
        oldest = got[0]; end = oldest.time - 1
        p.from = new Date(Math.max(oldest.time, since) * 1000).toISOString()
        await sleep(pauseMs)
      }
      if (p.state === 'running') p.state = job.status === 'running' ? 'done' : 'waiting'
    }
  }

  /**
   * SIM-BAR CLEANER for the archive. Measures the broker's quote precision on fresh sidecar bars, then finds archived bars (every timeframe) with a longer float tail than any real quote can have
   * (see analytics/simfilter.ts) and, only when `apply` is true, deletes them from the archive and from memory. Dry run by default. Needs the LIVE feed (the precision is measured on real bars).
   * Refuses to apply when more than 90% of an asset's rows look simulated (probably a wrong precision, not a polluted archive) unless `force`.
   */
  async cleanArchive(asset: string, apply: boolean, force = false): Promise<Record<string, unknown>> {
    if (!this.store) return { ok: false, error: 'no archive attached' }
    if (this.mode !== 'live') return { ok: false, error: 'the cleaner needs the live IQ feed (it measures the real quote precision on fresh broker bars) - connect IQ first' }
    const real = await this.fetchSidecarCandles(asset, '1m', 240)
    const dec = realDecimals(real)
    if (dec === null) return { ok: false, error: `could not read at least 20 real bars for ${asset} from the sidecar - is the pair open and the sidecar reachable?` }
    const perTf: Array<{ tf: string; rows: number; sim: number; deleted: number; first?: string; last?: string; sample?: { time: number; close: number } }> = []
    let totalRows = 0, totalSim = 0
    const bad = new Map<string, number[]>()
    for (const tf of ALL_TIMEFRAMES) {
      const rows = this.store.getCandlesArchive(asset, tf, ARCHIVE_CAPS[tf] ?? ARCHIVE_DEEP)
      const times = simTimes(rows, dec)
      totalRows += rows.length
      totalSim += times.length
      bad.set(tf, times)
      const first = times.length ? times[0] : undefined, last = times.length ? times[times.length - 1] : undefined
      const sm = times.length ? rows.find((r) => r.time === times[0]) : undefined
      perTf.push({ tf, rows: rows.length, sim: times.length, deleted: 0, first: first ? new Date(first * 1000).toISOString() : undefined, last: last ? new Date(last * 1000).toISOString() : undefined, sample: sm ? { time: sm.time, close: sm.close } : undefined })
    }
    if (apply && totalRows > 0 && totalSim / totalRows > 0.9 && !force) {
      return { ok: false, error: `${totalSim} of ${totalRows} archived rows look simulated (>90%) - that looks like a wrong precision reading (${dec} decimals), not a polluted archive. Nothing deleted; re-run with force=1 only if you are sure.`, realDecimals: dec, perTf }
    }
    if (apply) {
      for (const row of perTf) {
        const times = bad.get(row.tf) ?? []
        if (!times.length) continue
        row.deleted = this.store.deleteCandleRows(asset, row.tf, times)
        const k = this.key(asset, row.tf as Timeframe)
        const set = new Set(times)
        const arr = this.closed.get(k)
        if (arr) this.closed.set(k, arr.filter((c) => !set.has(c.time)))
        this.archivedUpTo.delete(k)
      }
    }
    return { ok: true, asset, applied: apply, realDecimals: dec, totalRows, simRows: totalSim, deleted: perTf.reduce((n, r) => n + r.deleted, 0), perTf, note: apply ? 'deleted from the archive and from memory' : 'DRY RUN - nothing deleted. Add apply=1 to delete.' }
  }

  /** the sidecar's 100 ms sampled IQ quotes (ms timestamps on the sidecar's clock), LIVE only; null when not live or unreachable. The Binance lead/lag monitor polls this. */
  async liveTickPoints(asset: string): Promise<{ t: number; p: number }[] | null> {
    if (this.mode !== 'live') return null
    try {
      const res = await fetch(`${this.liveUrl.replace(/\/$/, '')}/tick_stats?asset=${encodeURIComponent(asset)}`, { signal: AbortSignal.timeout(2_500) })
      const data = (await res.json()) as { ok?: boolean; points?: { time: number; price: number }[] }
      if (!data?.ok || !Array.isArray(data.points)) return null
      return data.points.map((x) => ({ t: Math.round(x.time * 1000), p: x.price }))
    } catch { return null }
  }

  /** only the sidecar's quote ticks newer than `sinceMs` (a small, cheap read for the one-second lane of the tick collector); [] when nothing new, null when the sidecar has no true quotes for this pair */
  async getQuotesSince(asset: string, sinceMs: number): Promise<{ time: number; price: number; bid?: number; ask?: number }[] | null> {
    if (this.mode !== 'live') return null
    try {
      const url = `${this.liveUrl.replace(/\/$/, '')}/tick_stats?asset=${encodeURIComponent(asset)}&since=${sinceMs / 1000}`
      const res = await fetch(url, { signal: AbortSignal.timeout(3_000) })
      const data = (await res.json()) as { ok?: boolean; source?: string; points?: { time: number; price: number; bid?: number; ask?: number }[] }
      // with nothing newer the sidecar answers from its sampled fallback (no bid / ask): not quotes, ignore it
      return data?.ok && data.source === 'quotes' && Array.isArray(data.points) ? data.points : null
    } catch {
      return null
    }
  }

  async getTickSeries(asset: string): Promise<{ points: { time: number; price: number; bid?: number; ask?: number }[]; dataSource: 'tick' | 'candle' }> {
    if (this.mode === 'live') {
      try {
        const url = `${this.liveUrl.replace(/\/$/, '')}/tick_stats?asset=${encodeURIComponent(asset)}`
        const res = await fetch(url, { signal: AbortSignal.timeout(8_000) })
        const data = (await res.json()) as { ok?: boolean; points?: { time: number; price: number; bid?: number; ask?: number }[] }
        if (data?.ok && Array.isArray(data.points) && data.points.length >= 20) {
          return { points: data.points, dataSource: 'tick' }
        }
      } catch {
        // sidecar unreachable / buffer too young - fall through to candles
      }
    }
    const candles = this.getCandles(asset, '5s', 1000)
    return { points: candles.map((c) => ({ time: c.time, price: c.close })), dataSource: 'candle' }
  }

  /** seconds since the newest 1m bar in memory opened (Infinity = none): a cheap map read, for sorting hundreds of pairs */
  barAgeSec(asset: string): number {
    const k = this.key(asset, '1m')
    const arr = this.closed.get(k)
    const t = Math.max(this.candles.get(k)?.time ?? 0, arr?.[arr.length - 1]?.time ?? 0)
    return t > 0 ? Date.now() / 1000 - t : Infinity
  }

  /** IQ sells this pair as an option (binary, turbo, blitz or digital) and that option is open: most of the 1000+ listed stocks are chart / CFD only */
  sellsOption(asset: string): boolean {
    return this.sidecarOptions.get(this.iqairSymbol(asset)) ?? this.sidecarOptions.get(asset) ?? false
  }

  /** the pair is OTC by the OTC Map (mark, else its own flag, else its name) */
  listedOtc(asset: string): boolean {
    return assetIsOtc(this.assets.find((a) => a.ticker === asset) ?? { ticker: asset })
  }

  listAssets(): (AssetInfo & { price: number; iq: boolean })[] {
    return this.assets.map((a) => ({ ...a, price: this.prices.get(a.ticker) ?? a.basePrice, iq: this.isIQAvailable(a.ticker) }))
  }

  setMode(mode: MarketMode): void {
    if (mode === 'live') throw new Error('use connectLive() to enter live mode')
    this.disconnectLive()
  }

  /** Payout lookup per trade kind. IQ-native instruments (and any trade in
   * live mode) use the account's REAL reported payouts; the sim universe
   * keeps its own modeled payouts for paper settlement. Digital has no real
   * IQ figure in iqair 1.0.0 - the binary payout is the honest estimate. */
  payoutFor(ticker: string, kind: 'binary' | 'turbo' | 'blitz' | 'digital' | 'cfd'): number {
    if (kind === 'cfd') return 1
    // AUDIT FIX (Task 58, P2): the lookup used the OS ticker only, so remapped
    // instruments (UKBrent→OIL_BRENT, USCrude→OIL_WTI, NASDAQ100→NSDQ100,
    // DJI30→DJ30) never matched sidecarPayouts and always got the sim-modeled
    // payout - the auto-trader's EV gate judged them on a made-up number even
    // live. isOptionInstrument/isIQAvailable map through iqairName first;
    // payoutFor now does too.
    const sym = this.iqairSymbol(ticker)
    let iq = (sym !== ticker ? this.sidecarPayouts.get(sym) : undefined) ?? this.sidecarPayouts.get(ticker)
    if (iq && iq.binary == null && iq.turbo == null && iq.blitz == null) iq = this.twinPayouts(sym) ?? iq
    const a = getInstrument(ticker)
    if (iq && (!a || this.mode === 'live')) {
      const base = iq.binary ?? (a ? a.payout : 0.85)
      // no real blitz payout figure comes back from the sidecar (iqair never
      // reports one) - turbo is the closest real proxy, same reasoning as the
      // sim branch below
      if (kind === 'blitz' && iq.blitz) return iq.blitz // the blitz table's own payout, when IQ sends one
      if (kind === 'turbo' || kind === 'blitz') return iq.turbo ?? base
      return base // binary + digital (no real digital figure available)
    }
    if (!a) return 0.8
    if (kind === 'turbo' || kind === 'blitz') return a.turboPayout ?? a.payout - 0.02
    if (kind === 'digital') return a.digitalPayout ?? a.payout + 0.05
    return a.payout
  }

  /** IQ's digital list says "USDNGN-OTC", its binary / turbo / blitz tables sell the same market as USDNGN (named "front.USDNGN-OTC"): the payout sits under the short name */
  private twinPayouts(longName: string): { binary: number | null; turbo: number | null; blitz?: number | null } | undefined {
    if (!/-(otc|op)$/i.test(longName)) return undefined
    const want = `.${longName.toUpperCase()}`
    for (const [ticker, names] of Object.entries(this.optionNames)) {
      if (names.split(';').some((n) => n.replace(/\(off\)|\*/g, '').trim().toUpperCase().endsWith(want))) return this.sidecarPayouts.get(ticker)
    }
    return undefined
  }

  /** Map an OS ticker to the live iqair instrument id. */
  iqairSymbol(ticker: string): string {
    const a = getInstrument(ticker)
    return a?.iqairName ?? ticker
  }

  /** Observed payout samples for the /iv_hv IV-proxy series (Task 63).
   * Accepts either the OS ticker or the iqair symbol. In-memory, accrues
   * live, resets on kernel restart - callers must disclose that. */
  getPayoutHistory(ticker: string): { t: number; payout: number }[] {
    const sym = this.iqairSymbol(ticker)
    return (sym !== ticker ? this.payoutHistory.get(sym) : undefined) ?? this.payoutHistory.get(ticker) ?? []
  }
}

let activeService: MarketDataService | null = null

export const marketDataPlugin: Plugin = {
  name: 'market-data',
  start(ctx) {
    const svc = new MarketDataService()
    activeService = svc
    ctx.provide('market', svc)
    return svc.start(ctx)
  },
  stop() {
    activeService?.stop()
    activeService = null
  },
}
