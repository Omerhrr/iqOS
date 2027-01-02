// NOISE AREA: intraday momentum for US indices, traded as a CFD.
//
// Idea (Zarattini, Aziz, Barbon 2024, "Beat the Market"): most of a day's wandering is noise. For every half hour the normal distance from the New York open is the average of the last
// 14 sessions. Price outside that band is a day with real one-sided buying or selling, and such days tend to keep going until the close.
//   upper = max(today's open, yesterday's close) x (1 + normal move)      lower = min(today's open, yesterday's close) x (1 - normal move)
//   looked at only on the half hour, 10:00 - 15:30 New York: above upper = buy, below lower = sell
//   out (again only on the half hour) when a long closes below max(upper, VWAP) or a short above min(lower, VWAP); everything is closed at 16:00 New York
// Expect about 40% winners with bigger wins than losses. Works on 30m candles; IQ sends no usable volume for indices, so the VWAP is then the plain average price of the session.
// HONESTY: independent tests pass it on the Nasdaq (US100) only; on the S&P 500 it stopped paying after costs. Run the backtest on IQ's own candles before trusting it.

import { isUsDst } from './marketclock'
import type { Candle } from '../types'

export const NA_STEP = 1800
const BARS = 13 // half hours between 9:30 and 16:00
const DAY = 86_400

export interface NoiseAreaOpts { lookback?: number; longOnly?: boolean; stopPct?: number; spreadPct?: number }
export interface NoiseAreaRead {
  ok: boolean
  reason: string
  /** epoch seconds of the half hour this read belongs to (the close of the last bar used) */
  checkpoint?: number
  sessionOpen?: number
  sessionClose?: number
  price?: number
  upper?: number
  lower?: number
  vwap?: number
  /** normal move from the open at this half hour, in percent */
  noisePct?: number
  signal: 'call' | 'put' | 'none'
  /** a long / short that is open now has to be closed at this half hour */
  exitLong: boolean
  exitShort: boolean
}

/** 9:30 New York of the UTC day that holds `t`, epoch seconds */
export function nyOpen(t: number): number { const d = Math.floor(t / DAY) * DAY; return d + (isUsDst((d + 15 * 3600) * 1000) ? 13.5 : 14.5) * 3600 }
/** the US session `t` lies in, or null (nights, weekends) */
export function nySession(t: number): { open: number; close: number } | null {
  const open = nyOpen(t), close = open + BARS * NA_STEP, dow = new Date(t * 1000).getUTCDay()
  return dow === 0 || dow === 6 || t < open || t >= close ? null : { open, close }
}

interface Sess { open: number; bars: (Candle | undefined)[] }
function sessions(cs: readonly Candle[]): Sess[] {
  const m = new Map<number, Sess>()
  for (const c of cs) {
    const s = nySession(c.time)
    if (!s || (c.time - s.open) % NA_STEP) continue
    let x = m.get(s.open)
    if (!x) m.set(s.open, (x = { open: s.open, bars: new Array(BARS).fill(undefined) }))
    x.bars[(c.time - s.open) / NA_STEP] = c
  }
  return [...m.values()].sort((a, b) => a.open - b.open)
}

/** bands at the close of half hour `i` of session `k`; null when there is not enough history */
function bands(ss: Sess[], k: number, i: number, lookback: number): { upper: number; lower: number; vwap: number; price: number; noise: number } | string {
  const s = ss[k], o = s.bars[0]?.open, c = s.bars[i]
  if (!o || !c) return 'the candles of this session have a hole'
  const prev = ss[k - 1], pc = prev ? (prev.bars[BARS - 1] ?? prev.bars[BARS - 2]) : undefined
  if (!pc || s.open - prev.open > 5 * DAY) return 'yesterday\'s close is missing'
  const moves: number[] = []
  for (let q = k - 1; q >= 0 && moves.length < lookback && s.open - ss[q].open < 45 * DAY; q--) {
    const b = ss[q].bars
    if (b[0] && b[i]) moves.push(Math.abs(b[i]!.close / b[0]!.open - 1))
  }
  if (moves.length < Math.ceil(lookback * 0.7)) return `only ${moves.length} of ${lookback} earlier sessions in the archive - download 30m history first`
  const noise = moves.reduce((a, b) => a + b, 0) / moves.length
  const done = s.bars.slice(0, i + 1).filter((b): b is Candle => !!b)
  const vol = done.every((b) => b.volume > 0)
  let pv = 0, v = 0
  for (const b of done) { const w = vol ? b.volume : 1; pv += ((b.high + b.low + b.close) / 3) * w; v += w }
  return { upper: Math.max(o, pc.close) * (1 + noise), lower: Math.min(o, pc.close) * (1 - noise), vwap: pv / v, price: c.close, noise }
}

/** the read at `now`, from closed 30m candles */
export function readNoiseArea(candles: readonly Candle[], now: number, opts: NoiseAreaOpts = {}): NoiseAreaRead {
  const none = (reason: string, more: Partial<NoiseAreaRead> = {}): NoiseAreaRead => ({ ok: false, reason, signal: 'none', exitLong: false, exitShort: false, ...more })
  const s = nySession(now)
  if (!s) return none('the New York stock session is closed')
  const win = { sessionOpen: s.open, sessionClose: s.close }
  const i = Math.floor((now - s.open) / NA_STEP) - 1
  if (i < 0) return none('first half hour: waiting for 10:00 New York', win)
  const ss = sessions(candles.filter((c) => c.time + NA_STEP <= now && c.time > now - 50 * DAY)), k = ss.findIndex((x) => x.open === s.open)
  if (k < 0) return none('no candles of today yet', win)
  const b = bands(ss, k, i, opts.lookback ?? 14)
  if (typeof b === 'string') return none(b, win)
  const signal = b.price > b.upper ? 'call' : b.price < b.lower && !opts.longOnly ? 'put' : 'none'
  return {
    ok: true, reason: signal === 'none' ? 'inside the noise area' : `price ${signal === 'call' ? 'above' : 'below'} the noise area`, ...win, checkpoint: s.open + (i + 1) * NA_STEP,
    price: b.price, upper: b.upper, lower: b.lower, vwap: b.vwap, noisePct: b.noise * 100, signal, exitLong: b.price < Math.max(b.upper, b.vwap), exitShort: b.price > Math.min(b.lower, b.vwap),
  }
}

export interface NaTrade { time: number; exitTime: number; side: 'call' | 'put'; entry: number; exit: number; pct: number; reason: 'trail' | 'close' | 'stop' }
export interface NaStats { trades: number; winRate: number | null; avgPct: number; sumPct: number; profitFactor: number | null; tStat: number | null }
const r4 = (v: number) => Math.round(v * 1e4) / 1e4
export function naStats(t: readonly { pct: number }[]): NaStats {
  const n = t.length, sum = t.reduce((a, x) => a + x.pct, 0), avg = n ? sum / n : 0
  const up = t.reduce((a, x) => a + Math.max(0, x.pct), 0), dn = t.reduce((a, x) => a + Math.max(0, -x.pct), 0)
  const sd = n > 1 ? Math.sqrt(t.reduce((a, x) => a + (x.pct - avg) ** 2, 0) / (n - 1)) : 0
  return { trades: n, winRate: n ? r4((t.filter((x) => x.pct > 0).length / n) * 100) : null, avgPct: r4(avg), sumPct: r4(sum), profitFactor: dn > 0 ? r4(up / dn) : null, tStat: sd > 0 ? r4(avg / (sd / Math.sqrt(n))) : null }
}

/** Walks the 30m candles. `spreadPct` is the full spread in percent of the price, paid once per round trip; the hard stop fills at its level, or at the open of a bar that gaps through it. */
export function backtestNoiseArea(candles: readonly Candle[], opts: NoiseAreaOpts = {}) {
  const lookback = opts.lookback ?? 14, spread = opts.spreadPct ?? 0.03, stopPct = opts.stopPct ?? 0
  const ss = sessions(candles), trades: NaTrade[] = []
  let used = 0, skipped = 0
  for (let k = 1; k < ss.length; k++) {
    const s = ss[k]
    let pos: { side: 'call' | 'put'; entry: number; time: number } | null = null, looked = false
    const close = (exit: number, t: number, reason: NaTrade['reason']) => {
      const d = pos!.side === 'call' ? 1 : -1
      trades.push({ time: pos!.time, exitTime: t, side: pos!.side, entry: pos!.entry, exit, pct: r4((exit / pos!.entry - 1) * 100 * d - spread), reason }); pos = null
    }
    let last: Candle | undefined
    for (let i = 0; i < BARS; i++) {
      const c = s.bars[i]
      if (!c) continue
      const end = c.time + NA_STEP
      if (pos && stopPct > 0) {
        const d: number = (pos as { side: string }).side === 'call' ? 1 : -1, lv: number = (pos as { entry: number }).entry * (1 - (d * stopPct) / 100)
        if (d > 0 ? c.low <= lv : c.high >= lv) close((d > 0 ? c.open < lv : c.open > lv) ? c.open : lv, end, 'stop')
      }
      last = c
      if (i === BARS - 1) break
      const b = bands(ss, k, i, lookback)
      if (typeof b === 'string') continue
      looked = true
      if (pos && ((pos as { side: string }).side === 'call' ? b.price < Math.max(b.upper, b.vwap) : b.price > Math.min(b.lower, b.vwap))) close(b.price, end, 'trail')
      if (!pos) {
        if (b.price > b.upper) pos = { side: 'call', entry: b.price, time: end }
        else if (b.price < b.lower && !opts.longOnly) pos = { side: 'put', entry: b.price, time: end }
      }
    }
    if (pos && last) close(last.close, last.time + NA_STEP, 'close')
    if (looked) used++; else skipped++
  }
  let eq = 0, peak = 0, dd = 0
  for (const t of trades) { eq += t.pct; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq) }
  const group = (f: (t: NaTrade) => string) => { const m = new Map<string, NaTrade[]>(); for (const t of trades) m.set(f(t), [...(m.get(f(t)) ?? []), t]); return Object.fromEntries([...m].map(([a, b]) => [a, naStats(b)])) }
  const cut = Math.floor(trades.length * 0.6)
  return {
    sessionsTested: used, sessionsSkipped: skipped, from: ss[0]?.open, to: ss[ss.length - 1]?.open, spreadPct: spread, stopPct, lookback,
    all: naStats(trades), maxDrawdownPct: r4(dd), early: naStats(trades.slice(0, cut)), late: naStats(trades.slice(cut)),
    bySide: group((t) => t.side), byYear: group((t) => String(new Date(t.time * 1000).getUTCFullYear())), byExit: group((t) => t.reason), trades,
  }
}
