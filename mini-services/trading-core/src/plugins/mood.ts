// IQAIR//OS - IQ Option traders mood (the buy/sell sentiment bar next to the chart).
// The sidecar subscribes IQ's `traders-mood-changed` stream and serves it at /mood; this plugin polls it for the pairs the OS cares about, keeps a recorded
// history per pair (data/mood_history.json) so MSL can read it in live AND in backtests (`ind.mood()` -> .call .put .bias .age .n), and serves /mood.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelContext, Plugin } from '../kernel'
import { setMoodResolver, setMoodFxResolver, type MslSeriesCtx } from '../analytics/strategylang'
import { activeFullCandles } from '../analytics/mslindicator'

const SWEEP_MS = 10_000
const PULL_CAP = 120 // pairs sampled per sweep (ONE batched request, so a wide watchlist stays fresh instead of only the first few)
const HIST_MAX = 20_000
const MIN_GAP_S = 20
const WATCH_MS = 10 * 60_000
const SAVE_MS = 60_000
// THE CROWD RECORD: does an OTC price move against the majority? IQ keeps no history of its higher / lower bar, so these pairs (sold ONLY as OTC, all week) are sampled around the clock.
// One point a minute when it changed, else one every ten: about two weeks fit in HIST_MAX. Another list: data/mood_record.json = ["USDSGD", ...], [] = off.
const RECORD = ['USDSGD', 'USDINR', 'USDTRY', 'USDZAR', 'USDMXN', 'USDCOP', 'USDDOP', 'USDPHP', 'USDNGN', 'USDPLN', 'USDCLP', 'SOLUSD', 'XRPUSD', 'ETHUSD', 'DOTUSD', 'ATOMUSD', 'TRUMPUSD', 'PEPEUSD', 'CT=F', 'KC=F']
const RECORD_GAP_S = 55
const RECORD_SAME_S = 600

export interface MoodPoint { t: number; call: number }

/** per-bar series from recorded samples: bar i reads the latest sample at or before its CLOSE (what a decision at that close could have seen); NaN before the first sample */
export function moodSeries(hist: MoodPoint[], times: number[], barSec: number): { call: number[]; put: number[] } {
  const call: number[] = [], put: number[] = []
  let j = -1
  for (let i = 0; i < times.length; i++) {
    const end = times[i] + barSec
    while (j + 1 < hist.length && hist[j + 1].t <= end) j++
    const v = j >= 0 ? hist[j].call : NaN
    call.push(v); put.push(Number.isFinite(v) ? 100 - v : NaN)
  }
  return { call, put }
}

export class MoodService {
  private ctx!: KernelContext
  private hist = new Map<string, MoodPoint[]>()
  /** the forex / CFD BUY-SELL bar (IQ's marginal-forex crowd): same shape, kept apart from the binary one so ind.mood() never changes */
  private fxHist = new Map<string, MoodPoint[]>()
  private watch = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | null = null
  private saveTimer: ReturnType<typeof setInterval> | null = null
  private dirty = false
  private lastPull = new Map<string, number>()
  private serCache = new Map<string, { call: number[]; put: number[] }>()
  private recorded = new Set<string>()
  private path = join(process.cwd(), 'data', 'mood_history.json')
  private fxPath = join(process.cwd(), 'data', 'mood_fx_history.json')
  private market!: { mode: string; liveUrl: string; activeAsset: string }

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use('market')
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, MoodPoint[]>
      for (const [a, h] of Object.entries(raw)) if (Array.isArray(h)) this.hist.set(a, h.filter((x) => x && Number.isFinite(x.t) && Number.isFinite(x.call)).slice(-HIST_MAX))
    } catch { /* first run */ }
    try {
      const raw = JSON.parse(readFileSync(this.fxPath, 'utf8')) as Record<string, MoodPoint[]>
      for (const [a, h] of Object.entries(raw)) if (Array.isArray(h)) this.fxHist.set(a, h.filter((x) => x && Number.isFinite(x.t) && Number.isFinite(x.call)).slice(-HIST_MAX))
    } catch { /* first run */ }
    let list: unknown = RECORD
    try { list = JSON.parse(readFileSync(join(process.cwd(), 'data', 'mood_record.json'), 'utf8')) } catch { /* the built-in list */ }
    this.recorded = new Set((Array.isArray(list) ? list : RECORD).map((a) => String(a).trim().toUpperCase()).filter(Boolean).slice(0, 40))
    setMoodResolver((asset, s) => this.resolve(asset, s))
    setMoodFxResolver((asset, s) => this.resolve(asset, s, true))
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS)
    this.saveTimer = setInterval(() => this.save(), SAVE_MS)
    ;(this.timer as { unref?: () => void }).unref?.()
    ;(this.saveTimer as { unref?: () => void }).unref?.()
    ctx.log('mood', 'IQ Option traders-mood recorder online')
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.saveTimer) clearInterval(this.saveTimer)
    this.save()
  }

  private save(): void {
    if (!this.dirty) return
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      writeFileSync(this.path, JSON.stringify(Object.fromEntries(this.hist)))
      writeFileSync(this.fxPath, JSON.stringify(Object.fromEntries(this.fxHist)))
      this.dirty = false
    } catch { /* never break the kernel */ }
  }

  /** keep this pair sampled for the next 10 minutes (scripts / the chart ask for it) */
  ensure(asset: string): void { if (asset) this.watch.set(asset.toUpperCase(), Date.now() + WATCH_MS) }

  history(asset: string, fx = false): MoodPoint[] { return (fx ? this.fxHist : this.hist).get(asset.toUpperCase()) ?? [] }

  latest(asset: string): MoodPoint | undefined { const h = this.history(asset); return h[h.length - 1] }

  private record(asset: string, call: number, t: number, fx = false): void {
    const key = asset.toUpperCase()
    const map = fx ? this.fxHist : this.hist
    let h = map.get(key)
    if (!h) { h = []; map.set(key, h) }
    const last = h[h.length - 1]
    if (last && last.call === call && t - last.t < MIN_GAP_S) return
    if (last && t - last.t < 2) return
    if (last && !fx && this.recorded.has(key) && t - last.t < (last.call === call ? RECORD_SAME_S : RECORD_GAP_S)) return
    h.push({ t, call })
    if (h.length > HIST_MAX) h.splice(0, h.length - HIST_MAX)
    this.dirty = true
  }

  /** one live pull of the sidecar's /mood for an asset; returns the latest reading */
  async pull(asset: string): Promise<{ call: number; put: number; ts: number } | null> {
    if (this.market.mode !== 'live') return null
    try {
      const res = await fetch(`${this.market.liveUrl.replace(/\/$/, '')}/mood?asset=${encodeURIComponent(asset)}`, { signal: AbortSignal.timeout(4_000) })
      const d = (await res.json()) as { ok?: boolean; data?: { call?: number | null; ts?: number | null; history?: [number, number][] }; call?: number | null; ts?: number | null; history?: [number, number][] }
      const body = d?.data ?? d
      if (!d?.ok && !body) return null
      for (const [t, v] of body.history ?? []) if (Number.isFinite(t) && Number.isFinite(v)) this.record(asset, v, t)
      if (body.call == null || !Number.isFinite(body.call)) return null
      const ts = body.ts ?? Date.now() / 1000
      this.record(asset, body.call, ts)
      return { call: body.call, put: 100 - body.call, ts }
    } catch { return null }
  }

  private async sweep(): Promise<void> {
    if (this.market.mode !== 'live') return
    const assets = new Set<string>([this.market.activeAsset.toUpperCase()])
    const now = Date.now()
    for (const [a, exp] of this.watch) { if (exp < now) this.watch.delete(a); else assets.add(a) }
    for (const name of ['metaTrader', 'omniTrader', 'mode', 'autopilot']) {
      try { for (const a of this.ctx.use<{ pinnedAssets?: () => string[] }>(name)?.pinnedAssets?.() ?? []) assets.add(a.toUpperCase()) } catch { /* engine not loaded */ }
    }
    for (const a of this.recorded) assets.add(a)
    const list = [...assets].slice(0, PULL_CAP)
    if (!(await this.pullBatch(list))) for (const a of list.slice(0, 10)) await this.pull(a) // old sidecar without /mood_batch: fall back to one request per pair
  }

  /** every watched pair in one sidecar request; false when the sidecar can not do it */
  private async pullBatch(list: string[]): Promise<boolean> {
    if (!list.length) return true
    try {
      const res = await fetch(`${this.market.liveUrl.replace(/\/$/, '')}/mood_batch?assets=${encodeURIComponent(list.join(','))}`, { signal: AbortSignal.timeout(6_000) })
      if (!res.ok) return false
      const d = (await res.json()) as { ok?: boolean; data?: { moods?: Record<string, { margin?: number | null; call?: number | null; ts?: number | null; history?: [number, number][] }> }; moods?: Record<string, { call?: number | null; ts?: number | null; history?: [number, number][] }> }
      const moods = d?.data?.moods ?? d?.moods
      if (!moods) return false
      for (const [asset, m] of Object.entries(moods)) {
        if (m.margin != null && Number.isFinite(m.margin)) this.record(asset, m.margin, Date.now() / 1000, true)
        for (const [t, v] of m.history ?? []) if (Number.isFinite(t) && Number.isFinite(v)) this.record(asset, v, t)
        if (m.call != null && Number.isFinite(m.call)) this.record(asset, m.call, m.ts ?? Date.now() / 1000)
      }
      return true
    } catch { return false }
  }

  private resolve(asset: string | undefined, s: MslSeriesCtx, fx = false): { call: number[]; put: number[]; ageSec: number; samples: number } | undefined {
    const a = (asset ?? s.asset ?? '').toUpperCase()
    if (!a || !s.time) return undefined
    this.ensure(a)
    if (this.market.mode === 'live' && !this.history(a, fx).length && Date.now() - (this.lastPull.get(a) ?? 0) > 4000) { this.lastPull.set(a, Date.now()); void (fx ? this.pullBatch([a]) : this.pull(a)) }
    const h = this.history(a, fx)
    if (!h.length) return undefined
    const L = s.time.length
    const barSec = L > 1 ? s.time[1] - s.time[0] : 60
    // a script is evaluated bar by bar over growing prefixes: compute the series ONCE over the whole run and hand each bar its prefix (O(n), not O(n^2))
    const full = activeFullCandles()
    const times = full && full.length >= L && full[L - 1].time === s.time[L - 1] ? full.map((c) => c.time) : s.time
    const key = `${fx ? 'fx|' : ''}${a}|${h.length}|${h[h.length - 1].t}|${times.length}|${times[times.length - 1]}|${barSec}`
    let ser = this.serCache.get(key)
    if (!ser) { ser = moodSeries(h, times, barSec); this.serCache.set(key, ser); if (this.serCache.size > 8) this.serCache.delete(this.serCache.keys().next().value as string) }
    const call = ser.call.slice(0, L), put = ser.put.slice(0, L)
    return { call, put, ageSec: Math.max(0, Math.round(Date.now() / 1000 - h[h.length - 1].t)), samples: h.length }
  }
}

export const moodPlugin: Plugin = {
  name: 'mood',
  start: async (ctx) => {
    const svc = new MoodService()
    ctx.provide('mood', svc)
    await svc.start(ctx)
  },
}
