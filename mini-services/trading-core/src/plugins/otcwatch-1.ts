// IQAIR//OS - OTC watch: per OTC pair, the generator FINGERPRINT (does it behave like a random-walk generator or like a market?) and the recurring daily JUMP
// schedule, learned from the candle history iqOS already holds (5m, ~7 days). Two consumers:
//   * GET /otc_clock (and the otc.* MSL readers) - evidence, per pair, of what kind of series it is + WHEN its daily re-anchor happens
//   * the JUMP GATE in ExecutionService.placeOrder - an OTC entry whose expiry window (+ margin) contains the pair's recurring jump is refused.
// The gate does NOT predict anything: the jump is a random-sign shock the entry cannot be right about, so exposure to it is pure variance + a feed silence.
//
// MEASURED PRIORS (research probe Dec 2026, anonymous candles API, 1000x5m per pair, gap detector - jump-bar OPEN minute UTC, blackout exactly 300s
// before it on every event; cross-checked against the 24-day exotic-fleet study: 275/275 anchors on the pair's fixed minute, zero drift): a prior is
// only a STOPGAP until jumpSchedule has seen minDays of history for the pair - `otc.anchorSource()` says which one is governing. Pairs the probe could
// not pin to a single id (USDJPY-OTC, EURGBP-OTC, NZDUSD-OTC candidates disagreed) deliberately carry no prior - they run learned-only.
const ANCHOR_PRIORS: Record<string, number> = {
  'EURUSD-OTC': 8 * 60 + 10, // 08:10 UTC (id 76, 4/4 events)
  'GBPUSD-OTC': 1 * 60 + 10, // 01:10 UTC (id 1381, 4/4 events)
  'USDCHF-OTC': 8 * 60 + 10, // 08:10 UTC (id 2131, 4/4 events)
  'USDCAD-OTC': 8 * 60 + 10, // 08:10 UTC (id 2112, 4/4 events)
  'AUDCAD-OTC': 8 * 60 + 10, // 08:10 UTC (id 86, 4/4 events)
  'EURJPY-OTC': 8 * 60 + 10, // 08:10 UTC (id 2104, 4/4 events)
  'GBPJPY-OTC': 8 * 60 + 10, // 08:10 UTC (id 2118, 4/4 events)
}
import type { KernelContext, Plugin } from '../kernel'
import { TIMEFRAME_SECONDS } from '../types'
import { otcFingerprint, jumpSchedule, jumpInWindow, type OtcFingerprint, type JumpSlot } from '../analytics/otcfinger'
import type { MarketDataService } from './market-data'
import { setOtcReader } from '../analytics/strategylang'

const TF = '5m' as const
const DEPTH = 2200
const TTL_MS = 15 * 60_000

export interface OtcWatchConfig { gateEnabled: boolean; marginSec: number; minDays: number; jumpSigma: number }
export interface OtcWatchRow { asset: string; ok: boolean; reason?: string; fingerprint: OtcFingerprint | null; slots: JumpSlot[]; jumpCount: number; spanDays: number; asOf: number; priorMinute?: number; anchorMinute?: string; anchorSource?: 'learned' | 'prior' | 'none'; state?: string; minsToAnchor?: number }

export class OtcWatchService {
  private ctx!: KernelContext
  private market!: MarketDataService
  private cache = new Map<string, { at: number; row: OtcWatchRow }>()
  config: OtcWatchConfig = { gateEnabled: true, marginSec: 5, minDays: 3, jumpSigma: 6 }

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use<MarketDataService>('market')
    setOtcReader((a) => (a ? (this.read(a) as never) : null))
    ctx.log('otcwatch', 'OTC fingerprint + jump gate online')
  }
  stop(): void {}

  setConfig(p: Partial<OtcWatchConfig>): OtcWatchConfig {
    if (p.gateEnabled !== undefined) this.config.gateEnabled = !!p.gateEnabled
    if (p.marginSec !== undefined && Number.isFinite(p.marginSec)) this.config.marginSec = Math.max(0, Math.min(600, Math.round(p.marginSec)))
    if (p.minDays !== undefined && Number.isFinite(p.minDays)) this.config.minDays = Math.max(2, Math.min(10, Math.round(p.minDays)))
    if (p.jumpSigma !== undefined && Number.isFinite(p.jumpSigma)) this.config.jumpSigma = Math.max(4, Math.min(12, p.jumpSigma))
    this.cache.clear()
    return this.config
  }

  isOtc(asset: string): boolean { return asset.toUpperCase().includes('-OTC') }

  read(asset: string, force = false): OtcWatchRow {
    const hit = this.cache.get(asset)
    if (!force && hit && Date.now() - hit.at < TTL_MS) return hit.row
    let row: OtcWatchRow
    try {
      const c = this.market.getCandlesDeep(asset, TF, DEPTH, true)
      if (!c || c.length < 200) row = { asset, ok: false, reason: `only ${c?.length ?? 0} closed ${TF} bars (needs 200+)`, fingerprint: null, slots: [], jumpCount: 0, spanDays: 0, asOf: Date.now() }
      else {
        const fp = otcFingerprint(c, this.config.jumpSigma)
        const js = jumpSchedule(c, { jumpSigma: this.config.jumpSigma, minDays: this.config.minDays })
        row = { asset, ok: !!fp, reason: fp ? undefined : 'flat or degenerate series', fingerprint: fp, slots: js.slots, jumpCount: js.jumps.length, spanDays: js.spanDays, asOf: Date.now() }
      }
    } catch (e) {
      row = { asset, ok: false, reason: String((e as Error).message ?? e).slice(0, 120), fingerprint: null, slots: [], jumpCount: 0, spanDays: 0, asOf: Date.now() }
    }
    // anchor-clock fields: learned slots win; the measured research prior covers a pair until jumpSchedule has seen minDays of history for it
    const prior = ANCHOR_PRIORS[asset.toUpperCase()]
    if (prior !== undefined) row.priorMinute = prior
    const gov = row.slots.length ? row.slots[0] : (prior !== undefined ? { minuteOfDay: prior, days: 0 } : null)
    const mod = Math.floor(Date.now() / 60000) % 1440
    const to = gov ? (gov.minuteOfDay - mod + 1440) % 1440 : -1
    const since = gov ? (mod - gov.minuteOfDay + 1440) % 1440 : -1
    row.anchorMinute = gov ? `${String(Math.floor(gov.minuteOfDay / 60)).padStart(2, '0')}:${String(gov.minuteOfDay % 60).padStart(2, '0')}` : undefined
    row.anchorSource = row.slots.length ? 'learned' : (prior !== undefined ? 'prior' : 'none')
    row.state = !gov ? 'unknown' : since < 5 ? 'jump' : to <= 5 ? 'blackout' : to <= 15 ? 'pre' : 'open'
    row.minsToAnchor = to
    this.cache.set(asset, { at: Date.now(), row })
    return row
  }

  board(opts: { includeReal?: boolean } = {}): OtcWatchRow[] {
    return this.market.listAssets().filter((a) => a.open && (opts.includeReal || this.isOtc(a.ticker))).map((a) => this.read(a.ticker))
  }

  /** the jump gate: is `asset` an OTC pair with a recurring jump inside [startSec, startSec + durSec] (+ margin)? Never throws, never blocks on missing data. */
  check(asset: string, startSec: number, durSec: number): { block: boolean; reason?: string } {
    if (!this.config.gateEnabled || !this.isOtc(asset)) return { block: false }
    try {
      const row = this.read(asset)
      if (!row.slots.length) return { block: false }
      const hit = jumpInWindow(row.slots, startSec, startSec + Math.max(0, durSec), this.config.marginSec, 300)
      if (!hit) return { block: false }
      const hh = new Date(hit.at * 1000).toISOString().slice(11, 16)
      return { block: true, reason: `OTC jump gate: ${asset} re-anchors daily at ${hh} UTC (seen on ${hit.slot.days} days, avg ${hit.slot.meanAbsPct.toFixed(2)}%) and this trade's expiry spans it - a random-sign shock, skipped` }
    } catch { return { block: false } }
  }
}

export const otcWatchPlugin: Plugin = {
  name: 'otcwatch',
  start: async (ctx) => {
    const svc = new OtcWatchService()
    ctx.provide('otcwatch', svc)
    await svc.start(ctx)
  },
}
void TIMEFRAME_SECONDS
