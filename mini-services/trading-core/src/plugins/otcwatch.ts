// IQAIR//OS - OTC watch: per OTC pair, the generator FINGERPRINT (does it behave like a random-walk generator or like a market?) and the recurring daily JUMP
// schedule, learned from the candle history iqOS already holds (5m, ~7 days). Two consumers:
//   * GET /otc_clock (and the otc.* MSL readers) - evidence, per pair, of what kind of series it is + WHEN its daily re-anchor happens
//   * the JUMP GATE in ExecutionService.placeOrder - an OTC entry whose expiry window (+ margin) contains the pair's recurring jump is refused.
// The gate does NOT predict anything: the jump is a random-sign shock the entry cannot be right about, so exposure to it is pure variance + a feed silence.
//
// MEASURED PRIORS live in analytics/otcfinger.ts (ANCHOR_PRIORS / anchorPrior) so the MSL otc.* clock works without this service too.
import type { KernelContext, Plugin } from '../kernel'
import { TIMEFRAME_SECONDS } from '../types'
import { otcFingerprint, jumpSchedule, jumpInWindow, anchorPrior, type OtcFingerprint, type JumpSlot } from '../analytics/otcfinger'
import type { MarketDataService } from './market-data'
import { setOtcReader } from '../analytics/strategylang'
import { isOtcTicker } from '../lib/otc'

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

  isOtc(asset: string): boolean { return isOtcTicker(asset) }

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
    const prior = anchorPrior(asset)
    if (prior !== undefined) row.priorMinute = prior
    // governing slot = the NEAREST upcoming of all learned slots (same rule as the MSL reader); the prior only when nothing is learned
    const mod = Math.floor(Date.now() / 60000) % 1440
    const cand = row.slots.length ? row.slots.map((x) => x.minuteOfDay) : (prior !== undefined ? [prior] : [])
    const to = cand.length ? Math.min(...cand.map((m) => (m - mod + 1440) % 1440)) : -1
    const since = cand.length ? Math.min(...cand.map((m) => (mod - m + 1440) % 1440)) : -1
    const govMin = cand.length ? cand.reduce((b, m) => ((m - mod + 1440) % 1440 < (b - mod + 1440) % 1440 ? m : b), cand[0]) : null
    row.anchorMinute = govMin !== null ? `${String(Math.floor(govMin / 60)).padStart(2, '0')}:${String(govMin % 60).padStart(2, '0')}` : undefined
    row.anchorSource = row.slots.length ? 'learned' : (prior !== undefined ? 'prior' : 'none')
    row.state = !cand.length ? 'unknown' : since < 5 ? 'jump' : to <= 5 ? 'blackout' : to <= 15 ? 'pre' : 'open'
    row.minsToAnchor = to
    this.cache.set(asset, { at: Date.now(), row })
    return row
  }

  board(opts: { includeReal?: boolean } = {}): OtcWatchRow[] {
    return this.market.listAssets().filter((a) => a.open && (opts.includeReal || this.isOtc(a.ticker))).map((a) => this.read(a.ticker))
  }

  /** Pairs whose NAME says real (no OTC in it, not on the operator list) but whose candles behave like the broker's generator (fingerprint verdict 'generator-like').
   *  Evidence for the operator's OTC list (lib/otc.ts, GET /otc_extra), not proof: a quiet real pair can look odd. Read-only - nothing is added here. */
  detectUnlabelled(): { asset: string; score: number; verdict: string; kurt: number | null; flatPct: number | null }[] {
    const out: { asset: string; score: number; verdict: string; kurt: number | null; flatPct: number | null }[] = []
    for (const a of this.market.listAssets()) {
      if (!a.open || isOtcTicker(a.ticker)) continue
      const fp = this.read(a.ticker).fingerprint as (OtcFingerprint & Record<string, number>) | null
      if (!fp || fp.verdict !== 'generator-like') continue
      out.push({ asset: a.ticker, score: fp.generatorScore, verdict: fp.verdict, kurt: Number.isFinite(fp.kurtosis) ? fp.kurtosis : null, flatPct: Number.isFinite(fp.flatPct) ? fp.flatPct : null })
    }
    return out.sort((x, y) => y.score - x.score)
  }

  /** the jump gate: is `asset` an OTC pair with a recurring jump inside [startSec, startSec + durSec] (+ margin)? Never throws, never blocks on missing data. */
  check(asset: string, startSec: number, durSec: number): { block: boolean; reason?: string } {
    if (!this.config.gateEnabled || !this.isOtc(asset)) return { block: false }
    try {
      const row = this.read(asset)
      const gateSlots = row.slots.length ? row.slots : (row.priorMinute !== undefined ? [{ minuteOfDay: row.priorMinute, days: 0, hits: 0, meanPct: 0, meanAbsPct: 0, upShare: 0.5, lastTs: 0 } as JumpSlot] : [])
      if (!gateSlots.length) return { block: false }
      const hit = jumpInWindow(gateSlots, startSec, startSec + Math.max(0, durSec), this.config.marginSec, 300)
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
