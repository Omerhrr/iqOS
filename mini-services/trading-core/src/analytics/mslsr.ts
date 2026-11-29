// IQAIR//OS - SUPPORT / RESISTANCE levels for MSL (`sr.*`), candle-derived and backtestable.
// Levels are CLUSTERS of confirmed fractal swing highs AND lows (n bars each side, so a swing is only used n bars after it formed - no look-ahead).
// Two swings belong to one level when their prices are within `tol` x ATR14 of the cluster; the level price is the median of its swings. A level is
// a SUPPORT while price is above it and a RESISTANCE while price is below it, so a broken level simply changes side (role reversal) - no separate bookkeeping.
// touches = distinct swings in the cluster. A single swing is not a level (minTouches defaults to 2).
// An EVENT is a closed bar that wicked into the level (within tol ATR of it, or through it) and closed back on the side it came from (a REJECTION),
// with a real tail (>= 40% of the bar's range) after approaching from at least 0.5 ATR away, or closed through it by 0.3 ATR after the previous close was on the other side (a BREAK). Events are scanned over the last 6 closed bars.
import { atr as atrWilder } from './indicators'
import type { Candle } from '../types'

export const SR_MIN_BARS = 60
export interface SrLevel { price: number; touches: number; highs: number; lows: number; lastIdx: number; firstIdx: number }
export interface SrEvent { kind: 'reject' | 'break'; dir: 1 | -1; level: number; touches: number; age: number }
export interface SrRead {
  atr: number
  last: number
  levels: SrLevel[]
  /** nearest levels below / above the last close, nearest first */
  below: SrLevel[]
  above: SrLevel[]
  events: SrEvent[]
}

function fractals(c: Candle[], w: number): { idx: number; price: number; hi: boolean }[] {
  const out: { idx: number; price: number; hi: boolean }[] = []
  for (let i = w; i < c.length - w; i++) {
    let isH = true, isL = true
    for (let j = 1; j <= w; j++) {
      if (!(c[i].high > c[i - j].high) || !(c[i].high >= c[i + j].high)) isH = false
      if (!(c[i].low < c[i - j].low) || !(c[i].low <= c[i + j].low)) isL = false
    }
    if (isH) out.push({ idx: i, price: c[i].high, hi: true })
    if (isL) out.push({ idx: i, price: c[i].low, hi: false })
  }
  return out
}

export function readSr(candles: Candle[], minTouches = 2, tol = 0.25, w = 3, bars = 300): SrRead | null {
  const c = candles.slice(-Math.max(SR_MIN_BARS, Math.round(bars)))
  if (c.length < SR_MIN_BARS) return null
  const atrS = atrWilder(c.map((x) => x.high), c.map((x) => x.low), c.map((x) => x.close), 14)
  const A = atrS[c.length - 1]
  if (!(A > 0)) return null
  const last = c[c.length - 1].close
  const pts = fractals(c, Math.max(1, Math.round(w))).sort((a, b) => a.price - b.price)
  const clusters: { sum: number; prices: number[]; highs: number; lows: number; lastIdx: number; firstIdx: number }[] = []
  for (const p of pts) {
    const cl = clusters[clusters.length - 1]
    if (cl && p.price - cl.sum / cl.prices.length <= tol * A) {
      cl.sum += p.price; cl.prices.push(p.price); if (p.hi) cl.highs++; else cl.lows++
      cl.lastIdx = Math.max(cl.lastIdx, p.idx); cl.firstIdx = Math.min(cl.firstIdx, p.idx)
    } else clusters.push({ sum: p.price, prices: [p.price], highs: p.hi ? 1 : 0, lows: p.hi ? 0 : 1, lastIdx: p.idx, firstIdx: p.idx })
  }
  const levels: SrLevel[] = clusters
    .filter((cl) => cl.prices.length >= Math.max(1, Math.round(minTouches)))
    .map((cl) => { const s = [...cl.prices].sort((a, b) => a - b); const m = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; return { price: m, touches: cl.prices.length, highs: cl.highs, lows: cl.lows, lastIdx: cl.lastIdx, firstIdx: cl.firstIdx } })
  const below = levels.filter((l) => l.price <= last).sort((a, b) => b.price - a.price)
  const above = levels.filter((l) => l.price > last).sort((a, b) => a.price - b.price)
  // events over the last 6 closed bars, newest first. A level counts only if it had formed (its last swing was confirmed) BEFORE the event bar.
  const events: SrEvent[] = []
  const brk = 0.3 * A
  for (let age = 0; age < 6; age++) {
    const i = c.length - 1 - age
    if (i < 2) break
    const bar = c[i], prev = c[i - 1]
    const rng = bar.high - bar.low
    const prev3 = c[Math.max(0, i - 3)].close
    for (const l of levels) {
      if (l.lastIdx + Math.max(1, Math.round(w)) >= i) continue
      const t = tol * A
      // rejection = the bar wicked into the level, rejected with a real tail (>= 40% of its range) and closed back on its side with a candle in that direction, after approaching from at least 0.5 ATR away
      if (rng > 0 && prev.close > l.price && prev3 >= l.price + 0.5 * A && bar.low <= l.price + t && bar.close > l.price && bar.close > bar.open && Math.min(bar.open, bar.close) - bar.low >= 0.4 * rng) events.push({ kind: 'reject', dir: 1, level: l.price, touches: l.touches, age })
      else if (rng > 0 && prev.close < l.price && prev3 <= l.price - 0.5 * A && bar.high >= l.price - t && bar.close < l.price && bar.close < bar.open && bar.high - Math.max(bar.open, bar.close) >= 0.4 * rng) events.push({ kind: 'reject', dir: -1, level: l.price, touches: l.touches, age })
      if (prev.close <= l.price && bar.close >= l.price + brk) events.push({ kind: 'break', dir: 1, level: l.price, touches: l.touches, age })
      else if (prev.close >= l.price && bar.close <= l.price - brk) events.push({ kind: 'break', dir: -1, level: l.price, touches: l.touches, age })
    }
  }
  events.sort((a, b) => a.age - b.age || b.touches - a.touches)
  return { atr: A, last, levels, below, above, events }
}
