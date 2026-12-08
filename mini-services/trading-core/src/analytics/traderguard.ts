/** Shared edge-case guards for Auto / Meta / Omni Trader (one source of truth so the three engines cannot drift apart). */
import { TIMEFRAME_SECONDS, type Timeframe } from '../types'

/** an order whose outcome is UNKNOWN (broker timeout / unreadable reply / recorded-failure after landing): the trader must never retry it */
export const AMBIGUOUS_ORDER_RE = /MAY have landed|do NOT resend|CHECK the IQ/i
export const AMBIGUOUS_LOCK_SEC = 600

export const isAmbiguousOrder = (reason: string | undefined): boolean => AMBIGUOUS_ORDER_RE.test(reason ?? '')

/** finite number or fallback */
export const finiteOr = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fb)

/** a feed is stale when its newest candle (forming or closed) is older than ~3 bars: the pair is frozen / market paused, any "signal" on it is a read of dead data */
export function staleFeedReason(
  market: { getCandlesDeep(asset: string, tf: Timeframe, n: number, closedOnly: boolean): Array<{ time: number }> },
  asset: string,
  tf: Timeframe,
  nowSec: number,
): string | null {
  try {
    const c = market.getCandlesDeep(asset, tf, 2, false)
    if (!c.length) return `no candles for ${asset}`
    const age = nowSec - c[c.length - 1].time
    const limit = 3 * (TIMEFRAME_SECONDS[tf] ?? 60) + 120
    if (age > limit) return `stale feed: ${asset} ${tf} last candle is ${Math.round(age)}s old (limit ${limit}s) - skipped`
    return null
  } catch {
    return null // unknown is not stale: never block on a diagnostic that could not run
  }
}
