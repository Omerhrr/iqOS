// IQAIR//OS - OTC Micro-Tick Velocity Footprint collector
// Owns the per-asset micro-tick buffers that everything tick-derived reads:
//
//   sim  - the kernel's own 1s engine emits `tick` bus events; the collector
//          records them (price-CHANGE only, same semantic as the live feed)
//          and lazily backfills from market-data's ring buffer at first read
//          so a fresh boot doesn't start the footprint from zero.
//   live - the iqair sidecar polls the broker's RAM candle table at 100ms
//          and records every price change with a wall-clock ms timestamp;
//          the collector pulls /tick_stats every LIVE_PULL_MS and merges the
//          new prints into a long-running buffer (the sidecar only keeps the
//          last ~1000, so frequent merging is what makes DEEP velocity
//          history possible at all).
//
// The buffer is registered as the analytics/otcfootprint.ts tick provider,
// so builtin strategies and the AI lab's otcv* indicator family all read the
// exact same data the /otc_footprint chart renders - measured-candidate IS
// the deployed math, everywhere.
//
// Invariants respected: read-only over the data chain (never touches candles
// or settlement); buffers are pure memory, rebuilt naturally after restart;
// no fabrication - assets without tick coverage simply report empty / stand
// aside.
//
// TICK ARCHIVE (write-behind, same shape as market-data.ts's candle
// archiveQueue/flushArchive/pruneArchive): record() is the single place
// every tick this collector ever sees passes through, so it's also the
// single place a durable archive can be fed from without creating a second,
// possibly-divergent sample of "what a tick was." Queued ticks are batched
// to store.ts's `ticks_archive` table on TICK_ARCHIVE_FLUSH_MS, pruned to
// TICK_ARCHIVE_CAP ticks per asset every TICK_ARCHIVE_PRUNE_FLUSHES flushes.
// This exists specifically so a future offline validation pass can test the
// tick-fidelity-only MRC measurements (path_efficiency, reversal_count, true
// tick-based directional_delta) that candles_archive alone cannot support -
// before this, NO real tick-level data was ever persisted anywhere in this
// codebase. Best-effort: a store write failure must never break the live
// feed (same reasoning market-data.ts's flushArchive() states for candles).

import { dbWriterFor, type DbWriter } from '../lib/dbwriter'
import type { KernelContext, Plugin } from '../kernel'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MarketDataService } from './market-data'
import type { Store } from '../store'
import { buildFootprint, registerTickProvider, type FootprintResult, type TickPoint } from '../analytics/otcfootprint'

const OTF_MAX_TICKS = 60_000 // per asset (~16h at the sim engine's 1s cadence)
const RECENT_TICKS = 6_000 // what ticksFor() hands to the live consumers (omni loop, tick.*, pulse bars, desks): they run every second, so they get a bounded window; historyFor() has the rest
const ARCHIVE_LOAD = 20_000 // ticks reloaded from the sqlite archive the first time a pair is touched (read on the db worker)
const LIVE_PULL_MS = 8_000 // sidecar /tick_stats merge cadence
const LIVE_PULL_MIN_MS = 5_000 // on-demand throttle (footprint() awaits a fresh pull)
const PULL_ASSETS_CAP = 20 // active + collect list + enabled-bot watchlist assets per sweep
const COLLECT_KEEP_MS = 14 * 86_400_000 // a pair stays on the always-collect list this long after it was last opened
const COLLECT_MAX = 16
const TICK_ARCHIVE_FLUSH_MS = 5_000 // batched write cadence (matches market-data.ts's ARCHIVE_FLUSH_MS)
const TICK_ARCHIVE_PRUNE_FLUSHES = 60 // ~every 5 minutes, same cadence market-data.ts prunes candles at
// per-asset trim cap: ~2-3 days of a busy pair, about 40 MB per 500,000 ticks. TICK_ARCHIVE_CAP in the environment changes it.
const TICK_ARCHIVE_CAP = Math.max(20_000, Math.min(2_000_000, Math.round(Number(process.env.TICK_ARCHIVE_CAP) || 500_000)))
const FAST_PULL_MS = 1_000 // pairs a live tick-reading script is trading: their newest quotes are merged every second (a 5-10 s tick window is useless on an 8 s old buffer)
const FAST_PULL_CAP = 8

export class OtcFootprintService {
  private ctx!: KernelContext
  private market!: MarketDataService
  private store: Store | null = null
  private buffers = new Map<string, TickPoint[]>()
  private backfilled = new Set<string>()
  private archiveLoads = new Map<string, Promise<void>>()
  private dbw: DbWriter | null = null
  private watermark = new Map<string, number>() // live-pull ts (ms) per asset
  private lastPull = new Map<string, number>()
  private pulling = new Set<string>()
  private unsub: (() => void) | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private fastTimer: ReturnType<typeof setInterval> | null = null
  private archiveTimer: ReturnType<typeof setInterval> | null = null
  private archiveQueue: { asset: string; tick: TickPoint }[] = []
  private archiveFlushCount = 0
  private lastWarn = new Map<string, number>()
  // IQ Option tab support: from when each asset's ticks are trustworthy, where samples were lost, and which assets the tab is watching right now
  private coverFrom = new Map<string, number>()
  private losses = new Map<string, { from: number; to: number }[]>()
  private tabWatch = new Map<string, number>()
  /** pairs the user has opened lately (asset -> last seen ms): their ticks keep being collected and archived even while nothing is watching them, so a tick chart opened later still has history */
  private collect = new Map<string, number>()
  private collectDirty = false
  private collectPath = join(process.cwd(), 'data', 'tick_collect.json')

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use<MarketDataService>('market')
    try {
      this.store = ctx.use<Store>('storeRaw')
    } catch {
      // store not available - tick archive disabled, pure in-memory mode (same fallback market-data.ts takes for candles)
    }
    registerTickProvider((asset) => this.ticksFor(asset))
    try {
      const raw = JSON.parse(readFileSync(this.collectPath, 'utf8')) as Record<string, number>
      for (const [a, ts] of Object.entries(raw)) if (typeof ts === 'number' && Date.now() - ts < COLLECT_KEEP_MS) this.collect.set(a, ts)
    } catch { /* first run */ }
    // sim engine ticks (1s cadence, price may repeat) - record changes only
    this.unsub = ctx.bus.on('tick', ({ asset, price, ts }) => {
      this.record(asset, [{ ts: ts * 1000, price }])
    })
    // live sidecar capture merge
    this.timer = setInterval(() => void this.sweepLive(), LIVE_PULL_MS)
    this.fastTimer = setInterval(() => void this.sweepFast(), FAST_PULL_MS)
    if (this.store) this.archiveTimer = setInterval(() => this.flushTickArchive(), TICK_ARCHIVE_FLUSH_MS)
    ctx.log('otc-footprint', `micro-tick velocity collector online (sim bus + sidecar 100ms capture${this.store ? ', tick archive on' : ', tick archive off - no store'})`)
  }

  stop(): void {
    if (this.unsub) this.unsub()
    this.unsub = null
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.fastTimer) clearInterval(this.fastTimer)
    this.fastTimer = null
    if (this.archiveTimer) clearInterval(this.archiveTimer)
    this.archiveTimer = null
    this.saveCollect()
    this.flushTickArchive(true) // final write-back, same reasoning market-data.ts's stop() states for candles
    this.dbw?.drain(2000).catch(() => {})
  }

  /** Append ticks, capped, order-preserving. Consecutive same-price prints
   * carry no direction - drop them (the sidecar already dedupes; the sim bus
   * doesn't). Every tick that clears this (the ONLY ones this collector ever
   * considers real) is also queued for durable archiving, so the archive is
   * never a second, possibly-divergent sample of "what a tick was" from what
   * every tick-aware strategy/indicator reads live. */
  private record(asset: string, ticks: TickPoint[], archive = true): void {
    if (!ticks.length) return
    let buf = this.buffers.get(asset)
    if (!buf) {
      buf = []
      this.buffers.set(asset, buf)
    }
    const last = buf.length ? buf[buf.length - 1] : null
    if (!this.coverFrom.has(asset)) { const f = ticks.find((x) => Number.isFinite(x.ts)); if (f) this.coverFrom.set(asset, f.ts) }
    for (const t of ticks) {
      if (!Number.isFinite(t.ts) || !Number.isFinite(t.price)) continue
      if (last && t.ts <= last.ts) continue // monotonic guard (double events, clock jitter)
      const tail = buf.length ? buf[buf.length - 1] : null
      if (tail && t.ts < tail.ts) continue
      const hasQ = Number.isFinite(t.bid) && Number.isFinite(t.ask)
      // compare with the RUNNING tail, not the tail from before this batch: otherwise a price that left and came back inside one pull was dropped
      if (tail && t.price === tail.price) {
        // no direction -> not a tick, but the broker's QUOTE may have moved behind the same price: remember the latest one beside the original
        if (hasQ) {
          if (!Number.isFinite(tail.bid)) { tail.bid = t.bid; tail.ask = t.ask }
          else { tail.qb = t.bid; tail.qa = t.ask }
        }
        continue
      }
      const tick: TickPoint = hasQ ? { ts: t.ts, price: t.price, bid: t.bid, ask: t.ask } : { ts: t.ts, price: t.price }
      buf.push(tick)
      if (this.store && archive) this.archiveQueue.push({ asset, tick })
    }
    if (buf.length > OTF_MAX_TICKS) buf.splice(0, buf.length - OTF_MAX_TICKS)
  }

  /** Write-behind: flush queued real ticks to the sqlite archive (batched),
   * same shape as market-data.ts's flushArchive() for candles. */
  private dbwOf(): DbWriter | null {
    if (!this.store) return null
    if (!this.dbw || !this.dbw.alive) this.dbw = dbWriterFor(this.store.path)
    return this.dbw
  }

  /** merge archived rows UNDER whatever live ticks are already buffered */
  private mergeArchive(asset: string, rows: { ts: number; price: number; bid?: number | null; ask?: number | null; qb?: number | null; qa?: number | null }[]): void {
    if (!rows.length) return
    const cur = this.buffers.get(asset) ?? []
    const firstCur = cur.length ? cur[0].ts : Infinity
    const older = rows.filter((r) => Number.isFinite(r.ts) && Number.isFinite(r.price) && r.ts < firstCur).map((r): TickPoint => {
      const t: TickPoint = { ts: r.ts, price: r.price }
      if (r.bid != null && r.ask != null) { t.bid = r.bid; t.ask = r.ask }
      if (r.qb != null && r.qa != null) { t.qb = r.qb; t.qa = r.qa }
      return t
    })
    if (older.length) this.buffers.set(asset, older.concat(cur))
    this.watermark.set(asset, Math.max(this.watermark.get(asset) ?? 0, rows[rows.length - 1].ts))
  }

  private flushTickArchive(final = false): void {
    if (!this.store || !this.archiveQueue.length) return
    const queued = this.archiveQueue.splice(0, this.archiveQueue.length)
    const batch: ({ asset: string } & TickPoint)[] = []
    for (const q of queued) {
      const buf = this.buffers.get(q.asset)
      // the newest tick of a pair can still get a later quote at the same price: write it once the next tick has arrived
      if (!final && buf && buf[buf.length - 1] === q.tick) this.archiveQueue.push(q)
      else batch.push({ asset: q.asset, ...q.tick })
    }
    if (!batch.length) return
    try {
      if (!this.dbwOf()?.saveTicks(batch)) this.store.saveTicks(batch)
    } catch {
      // archive write failure must never break the live tick feed
    }
    this.archiveFlushCount += 1
    if (this.archiveFlushCount % TICK_ARCHIVE_PRUNE_FLUSHES === 0) {
      try {
        if (!this.dbwOf()?.pruneTicks(TICK_ARCHIVE_CAP)) this.store.pruneTicksArchive(TICK_ARCHIVE_CAP)
      } catch {
        // pruning is best-effort
      }
    }
  }

  /** One-time lazy backfill from the sim engine's ring buffer (seconds -> ms)
   * so the collector inherits the kernel's already-accumulated tick history. */
  private backfill(asset: string): void {
    if (this.backfilled.has(asset)) return
    this.backfilled.add(asset)
    // durable history first: the sqlite tick archive survives restarts, so a tick chart (and every tick tool) opens with what already happened, not just what arrived since boot
    if (this.store) {
      const w = this.dbwOf()
      if (w) {
        // worker thread: the history arrives a moment later and is merged UNDER the live ticks (never blocks the main loop)
        const store = this.store
        this.archiveLoads.set(asset, w.getTicks(asset, ARCHIVE_LOAD).then((rows) => this.mergeArchive(asset, rows)).catch(() => {
          try { this.mergeArchive(asset, store.getTicksArchive(asset, ARCHIVE_LOAD)) } catch { /* archive unreadable */ }
        }).finally(() => { this.archiveLoads.delete(asset) }))
      } else {
        try { this.mergeArchive(asset, this.store.getTicksArchive(asset, ARCHIVE_LOAD)) } catch { /* archive unreadable - start from live data */ }
      }
    }
    // live: that ring only holds the price polls (no bid / ask) stamped up to now, and merging them would shut out the sidecar's real quotes for the same seconds
    if (this.market.mode === 'live') return
    try {
      const raw = this.market.recentTicks(asset, OTF_MAX_TICKS)
      const now = Date.now()
      this.record(
        asset,
        raw.map((t) => ({ ts: t.ts * 1000, price: t.price })).filter((t) => t.ts <= now + 5_000),
      )
      this.watermark.set(asset, Math.max(this.watermark.get(asset) ?? 0, raw.length ? raw[raw.length - 1].ts * 1000 : 0))
    } catch {
      // sim buffer unavailable - footprint just starts from now
    }
  }

  /** Sync provider target (builtin strategies, lab otcv* series). */
  ticksFor(asset: string): TickPoint[] {
    this.backfill(asset)
    const b = this.buffers.get(asset) ?? []
    return b.length > RECENT_TICKS ? b.slice(-RECENT_TICKS) : b
  }

  /** Like ticksFor() but NEVER loads anything: only a pair whose buffer is already warm (charted, on a trader watchlist, recently opened) returns ticks, every other pair returns []. For whole-universe scans (script panels), where touching every pair would backfill and hold 60+ tick buffers and stall the kernel. */
  warmTicksFor(asset: string): TickPoint[] {
    if (!this.backfilled.has(asset)) return []
    const b = this.buffers.get(asset) ?? []
    return b.length > RECENT_TICKS ? b.slice(-RECENT_TICKS) : b
  }

  /** the long history (archive + everything since): only for surfaces that draw it (tick chart, tick footprint) - never for per-second consumers */
  historyFor(asset: string, n = OTF_MAX_TICKS): TickPoint[] {
    this.backfill(asset)
    const b = this.buffers.get(asset) ?? []
    return b.length > n ? b.slice(-n) : b
  }

  /** Merge the sidecar's latest 100ms-captured prints for one asset. Ignores
   * the candle fallback (getTickSeries dataSource:'candle' would pollute a
   * TICK buffer with candle closes - exactly what this chart must not do). */
  private async pullLive(asset: string): Promise<void> {
    if (this.pulling.has(asset)) return
    this.pulling.add(asset)
    try {
      const { points, dataSource } = await this.market.getTickSeries(asset)
      if (dataSource !== 'tick' || !points.length) {
        this.warn(asset, 'sidecar tick buffer unavailable - velocity footprint waiting for 100ms captures')
        return
      }
      const wm = this.watermark.get(asset) ?? 0
      // the sidecar keeps only its last ~1000 changes: if the oldest one it still holds is newer than what we already merged AND its buffer is full, samples were lost in between
      if (wm > 0 && points.length >= 990 && Math.round(points[0].time * 1000) > wm + 1000) {
        const l = this.losses.get(asset) ?? []
        l.push({ from: wm, to: Math.round(points[0].time * 1000) })
        if (l.length > 50) l.shift()
        this.losses.set(asset, l)
      }
      const fresh = points
        .map((p) => ({ ts: Math.round(p.time * 1000), price: p.price, ...(Number.isFinite(p.bid) && Number.isFinite(p.ask) ? { bid: p.bid, ask: p.ask } : {}) }))
        .filter((p) => p.ts > wm)
      if (fresh.length) {
        this.record(asset, fresh)
        this.watermark.set(asset, fresh[fresh.length - 1].ts)
      }
      this.lastPull.set(asset, Date.now())
    } catch (err) {
      this.warn(asset, `sidecar tick pull failed: ${(err as Error).message}`)
    } finally {
      this.pulling.delete(asset)
    }
  }

  /** the pairs live tick-reading scripts are trading right now (Omni / Meta / Auto Trader and Autopilot pins) */
  private fastAssets(): string[] {
    const out = new Set<string>()
    for (const name of ['omniTrader', 'metaTrader', 'autopilot', 'mode']) {
      try { for (const a of this.ctx.use<{ pinnedAssets?: () => string[] }>(name)?.pinnedAssets?.() ?? []) out.add(a) } catch { /* engine not loaded */ }
    }
    return [...out].slice(0, FAST_PULL_CAP)
  }

  /** merge just the newest quotes of those pairs, every second. A pair must have been through a full pullLive() first (that sets its watermark). */
  private async sweepFast(): Promise<void> {
    if (this.market.mode !== 'live') return
    await Promise.all(this.fastAssets().map(async (asset) => {
      const wm = this.watermark.get(asset) ?? 0
      if (!this.lastPull.has(asset) || Date.now() - wm > 60_000) return this.pullLive(asset)
      if (this.pulling.has(asset)) return
      this.pulling.add(asset)
      try {
        const points = await this.market.getQuotesSince(asset, wm)
        const fresh = (points ?? []).map((p) => ({ ts: Math.round(p.time * 1000), price: p.price, bid: p.bid, ask: p.ask })).filter((p) => p.ts > wm)
        if (fresh.length) {
          this.record(asset, fresh)
          this.watermark.set(asset, fresh[fresh.length - 1].ts)
        }
      } finally { this.pulling.delete(asset) }
    }))
  }

  private warn(asset: string, msg: string): void {
    const now = Date.now()
    if (now - (this.lastWarn.get(asset) ?? 0) < 10 * 60_000) return // once per 10 min per asset
    this.lastWarn.set(asset, now)
    this.ctx.log('otc-footprint', `${asset}: ${msg}`)
  }

  /** Periodic live sweep: active asset + every enabled bot's watchlist, so
   * bots trading OTC pairs accumulate velocity history even when nobody is
   * watching that chart. */
  private async sweepLive(): Promise<void> {
    if (this.market.mode !== 'live') return
    const assets = new Set<string>([this.market.activeAsset])
    this.noteCollect(this.market.activeAsset)
    for (const [a] of [...this.collect.entries()].sort((x, y) => y[1] - x[1])) assets.add(a)
    this.saveCollect()
    const nowW = Date.now()
    for (const [a, exp] of this.tabWatch) { if (exp < nowW) this.tabWatch.delete(a); else assets.add(a) }
    try {
      // sub-minute scripts' pinned pairs (Meta/Omni Trader) first - same set market-data keeps live
      for (const name of ['metaTrader', 'omniTrader', 'mode', 'autopilot']) {
        for (const a of this.ctx.use<{ pinnedAssets?: () => string[] }>(name)?.pinnedAssets?.() ?? []) assets.add(a)
      }
    } catch {
      /* engines not loaded */
    }
    try {
      const ap = this.ctx.use<{ listBots(): { bot: { enabled: boolean; watchlist: string[] } }[] }>('autopilot')
      for (const { bot } of ap.listBots()) {
        if (!bot.enabled) continue
        for (const a of bot.watchlist) assets.add(a)
      }
    } catch {
      // autopilot not loaded - active asset only
    }
    try {
      // THE SAME FROZEN-TICK GAP market-data.ts's livePollAssets() had for
      // candles: AI Trader's own scanned asset(s) were never kept warm here
      // either, so its tick desk (tick SMC / tick oracle / tick technical /
      // tick footprint - see deskBriefingFor seat 17 in aitrader.ts) and the
      // OTC velocity footprint (seat 18) would silently sit empty/stale for
      // an asset AI Trader scans that isn't also charted or on a bot
      // watchlist - exactly the class of bug the candle-side fix closed,
      // just on the tick collector instead of the candle one.
      const ai = this.ctx.use<{ watchedAssets?: () => string[] }>('aiTrader')
      for (const a of ai?.watchedAssets?.() ?? []) assets.add(a)
    } catch {
      // ai-trader plugin absent
    }
    for (const asset of [...assets].slice(0, PULL_ASSETS_CAP)) {
      await this.pullLive(asset)
    }
  }

  private saveCollect(): void {
    if (!this.collectDirty) return
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      writeFileSync(this.collectPath, JSON.stringify(Object.fromEntries(this.collect)))
      this.collectDirty = false
    } catch { /* never break the collector */ }
  }

  /** remember a pair as "collect its ticks from now on" (refreshes its last-seen time) */
  noteCollect(asset: string): void {
    const a = String(asset ?? '').toUpperCase()
    if (!a) return
    if (!this.collect.has(a) && this.collect.size >= COLLECT_MAX) {
      let oldest = '', oldestTs = Infinity
      for (const [k, ts] of this.collect) if (ts < oldestTs) { oldest = k; oldestTs = ts }
      if (oldest) this.collect.delete(oldest)
    }
    const had = this.collect.get(a)
    this.collect.set(a, Date.now())
    if (had === undefined || Date.now() - had > 60_000) this.collectDirty = true
  }

  /** pairs being collected, newest first */
  collectList(): { asset: string; lastSeen: number; ticks: number }[] {
    return [...this.collect.entries()].reverse().sort((x, y) => y[1] - x[1]).map(([asset, lastSeen]) => ({ asset, lastSeen, ticks: this.buffers.get(asset)?.length ?? 0 }))
  }

  /** stop collecting a pair (its saved history stays) */
  dropCollect(asset: string): boolean {
    const had = this.collect.delete(String(asset ?? '').toUpperCase())
    if (had) { this.collectDirty = true; this.saveCollect() }
    return had
  }

  /** IQ Option tab: keep this asset's ticks flowing for the next 2 minutes (sweeps skip it otherwise) and, live, merge once now so the tab is not stale. */
  async ensure(asset: string, full = false): Promise<TickPoint[]> {
    const a = String(asset ?? '').toUpperCase() || this.market.activeAsset
    this.tabWatch.set(a, Date.now() + 120_000)
    this.noteCollect(a)
    if (this.market.mode === 'live' && Date.now() - (this.lastPull.get(a) ?? 0) > 1500) await this.pullLive(a)
    if (full) { this.backfill(a); await this.archiveLoads.get(a) }
    return full ? this.historyFor(a) : this.ticksFor(a)
  }
  coverage(asset: string): { from: number; losses: { from: number; to: number }[] } {
    return { from: this.coverFrom.get(asset) ?? Date.now(), losses: this.losses.get(asset) ?? [] }
  }

  /** The /otc_footprint read: live mode awaits one fresh sidecar merge (so a
   * chart opened after an idle stretch isn't stale), then builds. */
  async footprint(asset: string, opts: { minutes?: number; bucketSec?: number; fastMs?: number; minDelta?: number; ratioAt?: number; stagnationAt?: number } = {}): Promise<FootprintResult> {
    const a = String(asset ?? '').toUpperCase() || this.market.activeAsset
    if (this.market.mode === 'live') {
      const age = Date.now() - (this.lastPull.get(a) ?? 0)
      if (age > LIVE_PULL_MIN_MS) await this.pullLive(a)
    }
    const ticks = this.ticksFor(a)
    const live = this.market.mode === 'live'
    return buildFootprint(ticks, {
      ...opts,
      asset: a,
      dataSourceLabel: live ? 'sidecar-tick-100ms' : ticks.length ? 'sim-tick-1s' : 'no-ticks-yet',
    })
  }
}

let instance: OtcFootprintService | null = null

export const otcFootprintPlugin: Plugin = {
  name: 'otc-footprint',
  start: async (ctx) => {
    const svc = new OtcFootprintService()
    instance = svc
    ctx.provide('otcFootprint', svc)
    await svc.start(ctx)
  },
  stop: () => {
    instance?.stop()
    instance = null
  },
}
