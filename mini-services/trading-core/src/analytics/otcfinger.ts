// IQAIR//OS - OTC GENERATOR FINGERPRINT + DAILY JUMP SCHEDULE.
// Motivation (otc_research.pdf, Dec 2026): IQ's OTC quotes are a server-side generator - a quantized geometric random walk with constant per-pair vol, Gaussian steps,
// no autocorrelation / vol clustering / mean reversion, no gaps - interrupted once a day by a scheduled re-anchor jump at a fixed wall-clock time per pair (then a feed
// silence). That was measured on two exotic pairs over 3-4 days. This module TESTS the same properties on whatever candles iqOS holds, per pair, so the claim is
// checked on the pairs actually traded instead of assumed, and it learns each pair's jump times so a trade can avoid its expiry spanning one.
// Pure functions on closed candles. A fingerprint describes the window; it is not a forecast.
import type { Candle } from '../types'

export const FP_MIN_BARS = 200
export interface OtcFingerprint {
  n: number
  barSec: number
  sigma: number          // robust per-bar sigma of log returns (jump bars excluded)
  annVolPct: number      // sigma annualised on a 24/7 clock
  kurtosis: number       // non-excess (normal = 3), jumps excluded
  acf1: number           // lag-1 autocorrelation of returns
  absAcf1: number        // lag-1 autocorrelation of |returns| (volatility clustering)
  vr4: number; vr8: number; vr16: number  // variance ratios (1 = random walk, <1 mean-reverting, >1 trending)
  flatPct: number        // % of bars with an unchanged close
  gapPct: number         // % of bar-to-bar time gaps longer than 1.5 bars (maintenance / weekend closes)
  jumps: number          // bars whose |return| > jumpSigma robust sigmas
  /** how many of the 5 properties of the generator hold: kurtosis<=4, |acf1|<=.05, |absAcf1|<=.08, VR in .85-1.15 (all three), no gaps */
  generatorScore: number
  verdict: 'generator-like' | 'mixed' | 'market-like'
}

function median(a: number[]): number { const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2 }
function acf(x: number[], k: number): number {
  const n = x.length; if (n < k + 20) return 0
  let m = 0; for (const v of x) m += v; m /= n
  let c0 = 0, ck = 0
  for (let i = 0; i < n; i++) c0 += (x[i] - m) ** 2
  for (let i = k; i < n; i++) ck += (x[i] - m) * (x[i - k] - m)
  return c0 > 0 ? ck / c0 : 0
}
function varRatio(r: number[], k: number): number {
  const n = r.length; if (n < k * 8) return 1
  let m = 0; for (const v of r) m += v; m /= n
  let v1 = 0; for (const v of r) v1 += (v - m) ** 2; v1 /= n - 1
  const s: number[] = []
  for (let i = 0; i + k <= n; i++) { let t = 0; for (let j = 0; j < k; j++) t += r[i + j] - m; s.push(t) }
  let vk = 0; for (const v of s) vk += v * v; vk /= Math.max(1, s.length - 1)
  return v1 > 0 ? vk / (k * v1) : 1
}

export interface JumpBar { time: number; ret: number; z: number }
/** bars whose log return exceeds `jumpSigma` robust sigmas (MAD based, so the jumps themselves cannot inflate the scale) */
export function detectJumps(c: Candle[], jumpSigma = 6): { jumps: JumpBar[]; sigma: number; rets: number[]; idx: number[] } {
  const r: number[] = [], idx: number[] = []
  for (let i = 1; i < c.length; i++) if (c[i].close > 0 && c[i - 1].close > 0) { r.push(Math.log(c[i].close / c[i - 1].close)); idx.push(i) }
  if (r.length < 30) return { jumps: [], sigma: 0, rets: r, idx }
  const med = median(r)
  let sigma = 1.4826 * median(r.map((v) => Math.abs(v - med)))
  if (!(sigma > 0)) { // a quantised feed can have a zero MAD: fall back to the std of the non-extreme half
    const a = r.map(Math.abs).sort((x, y) => x - y); const h = a.slice(0, Math.max(10, a.length >> 1)); sigma = Math.sqrt(h.reduce((s, v) => s + v * v, 0) / h.length) || 0
  }
  const jumps: JumpBar[] = []
  if (sigma > 0) for (let q = 0; q < r.length; q++) { const z = (r[q] - med) / sigma; if (Math.abs(z) > jumpSigma) jumps.push({ time: c[idx[q]].time, ret: r[q], z }) }
  return { jumps, sigma, rets: r, idx }
}

export function otcFingerprint(c: Candle[], jumpSigma = 6): OtcFingerprint | null {
  if (c.length < FP_MIN_BARS) return null
  const gaps = c.slice(1).map((k, i) => k.time - c[i].time).filter((d) => d > 0)
  const barSec = gaps.length ? median(gaps) : 0
  if (!(barSec > 0)) return null
  const d = detectJumps(c, jumpSigma)
  if (!(d.sigma > 0)) return null
  const jumpSet = new Set(d.jumps.map((j) => j.time))
  const rClean: number[] = []
  for (let q = 0; q < d.rets.length; q++) if (!jumpSet.has(c[d.idx[q]].time)) rClean.push(d.rets[q])
  const n = rClean.length
  let m = 0; for (const v of rClean) m += v; m /= n
  let s2 = 0, s4 = 0; for (const v of rClean) { const e = v - m; s2 += e * e; s4 += e ** 4 }
  s2 /= n; s4 /= n
  const kurt = s2 > 0 ? s4 / (s2 * s2) : 0
  const abs = rClean.map(Math.abs)
  let flat = 0; for (let i = 1; i < c.length; i++) if (c[i].close === c[i - 1].close) flat++
  const longGaps = gaps.filter((g) => g > 1.5 * barSec).length
  const sd = Math.sqrt(s2)
  const fp: OtcFingerprint = {
    n: c.length, barSec, sigma: d.sigma, annVolPct: d.sigma * Math.sqrt((365 * 24 * 3600) / barSec) * 100,
    kurtosis: kurt, acf1: acf(rClean, 1), absAcf1: acf(abs, 1),
    vr4: varRatio(rClean, 4), vr8: varRatio(rClean, 8), vr16: varRatio(rClean, 16),
    flatPct: (flat / Math.max(1, c.length - 1)) * 100, gapPct: (longGaps / Math.max(1, gaps.length)) * 100,
    jumps: d.jumps.length, generatorScore: 0, verdict: 'mixed',
  }
  void sd
  let score = 0
  if (fp.kurtosis > 0 && fp.kurtosis <= 4) score++
  if (Math.abs(fp.acf1) <= 0.05) score++
  if (Math.abs(fp.absAcf1) <= 0.08) score++
  if ([fp.vr4, fp.vr8, fp.vr16].every((v) => v >= 0.85 && v <= 1.15)) score++
  if (fp.gapPct === 0) score++
  fp.generatorScore = score
  fp.verdict = score >= 5 ? 'generator-like' : score <= 2 ? 'market-like' : 'mixed'
  return fp
}

export interface JumpSlot { minuteOfDay: number; days: number; hits: number; meanPct: number; meanAbsPct: number; upShare: number; lastTs: number }
/**
 * The pair's recurring jump times. Jump bars are bucketed by UTC minute-of-day (tolerance = one bar either side, so a jump landing in neighbouring bars on
 * different days is one slot); a slot counts when it recurs on >= minDays DISTINCT UTC days. A real-market pair has news jumps at scattered times and
 * produces no slot; a scheduled re-anchor repeats at the same minute.
 */
export function jumpSchedule(c: Candle[], opts: { jumpSigma?: number; minDays?: number } = {}): { slots: JumpSlot[]; jumps: JumpBar[]; spanDays: number } {
  const d = detectJumps(c, opts.jumpSigma ?? 6)
  const minDays = opts.minDays ?? 3
  const barMin = Math.max(1, Math.round((median(c.slice(1).map((k, i) => k.time - c[i].time).filter((x) => x > 0)) || 60) / 60))
  const spanDays = c.length ? (c[c.length - 1].time - c[0].time) / 86400 : 0
  const mod = (t: number) => Math.floor((t % 86400) / 60)
  const sorted = d.jumps.map((j) => ({ ...j, m: mod(j.time), day: Math.floor(j.time / 86400) })).sort((a, b) => a.m - b.m)
  const slots: JumpSlot[] = []
  let cur: typeof sorted = []
  const flush = () => {
    if (!cur.length) return
    const days = new Set(cur.map((x) => x.day))
    if (days.size >= minDays) {
      const ms = cur.map((x) => x.m).sort((a, b) => a - b)
      slots.push({ minuteOfDay: ms[ms.length >> 1], days: days.size, hits: cur.length, meanPct: (cur.reduce((s, x) => s + x.ret, 0) / cur.length) * 100, meanAbsPct: (cur.reduce((s, x) => s + Math.abs(x.ret), 0) / cur.length) * 100, upShare: cur.filter((x) => x.ret > 0).length / cur.length, lastTs: Math.max(...cur.map((x) => x.time)) })
    }
    cur = []
  }
  for (const j of sorted) { if (cur.length && j.m - cur[cur.length - 1].m > barMin) flush(); cur.push(j) }
  flush()
  return { slots, jumps: d.jumps, spanDays }
}

/** does any recurring jump fall inside [startSec, endSec] (epoch s) widened by marginSec each side? Returns the first slot hit with its UTC time.
 * spanSec = how long the jump bar stays exposed (60s on a 1m feed, 300s on the 5m feed otcwatch reads - the jump lands inside the bar that OPENS at minuteOfDay). */
export function jumpInWindow(slots: JumpSlot[], startSec: number, endSec: number, marginSec = 0, spanSec = 60): { slot: JumpSlot; at: number } | null {
  const a = startSec - marginSec, b = endSec + marginSec
  const day0 = Math.floor(a / 86400) - 1, day1 = Math.floor(b / 86400) + 1
  for (let day = day0; day <= day1; day++) for (const s of slots) {
    const t = day * 86400 + s.minuteOfDay * 60
    // the jump bar OPENS at minuteOfDay and the jump lands inside it, so the exposed span is [open, open + spanSec)
    if (t + spanSec >= a && t <= b) return { slot: s, at: t }
  }
  return null
}

/** measured daily re-anchor minute (UTC minute-of-day) per OTC pair - a stopgap until jumpSchedule has learned the pair. Caveat: measured once in one DST regime; if the generator follows US time the minute shifts 60 min across the DST change, so the learned schedule must win once available. */
export const ANCHOR_PRIORS: Record<string, number> = {
  'EURUSD-OTC': 8 * 60 + 10, // 08:10 UTC (id 76, 4/4 events)
  'GBPUSD-OTC': 1 * 60 + 10, // 01:10 UTC (id 1381, 4/4 events)
  'USDCHF-OTC': 8 * 60 + 10, // 08:10 UTC (id 2131, 4/4 events)
  'USDCAD-OTC': 8 * 60 + 10, // 08:10 UTC (id 2112, 4/4 events)
  'AUDCAD-OTC': 8 * 60 + 10, // 08:10 UTC (id 86, 4/4 events)
  'EURJPY-OTC': 8 * 60 + 10, // 08:10 UTC (id 2104, 4/4 events)
  'GBPJPY-OTC': 8 * 60 + 10, // 08:10 UTC (id 2118, 4/4 events)
}
export function anchorPrior(asset: string): number | undefined { return ANCHOR_PRIORS[asset.toUpperCase()] }
