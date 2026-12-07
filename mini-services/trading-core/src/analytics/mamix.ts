// IQAIR//OS - extra moving averages for MSL's ind.* (analytics/mamix.ts): DEMA, T3, HEMA (EMA of the Heikin-Ashi open), daily-anchored VWAP, and one selector ind.ma(type, len).
// Written to match the TradingView definitions in common use (the "Bj Bot" getMA() function): DEMA = 2*EMA - EMA(EMA); T3 = Tillson with volume factor 0.7 (six EMAs, weights
// -v^3, 3v^2+3v^3, -6v^2-3v-3v^3, 1+3v+v^3+3v^2); HEMA = EMA of the Heikin-Ashi open; VWAP = sum(hlc3*vol)/sum(vol) restarting each UTC day.
import { ema, sma, wma, hma, vwma, kama as kamaSeries } from './indicators'

/** EMA over a series that starts with NaN warm-up values (the plain ema() poisons everything after a NaN): run it on the finite suffix and pad the front back */
function emaN(src: number[], len: number): number[] {
  const f = src.findIndex(Number.isFinite)
  if (f < 0) return src.map(() => NaN)
  return [...new Array<number>(f).fill(NaN), ...ema(src.slice(f), len)]
}
export function dema(src: number[], len: number): number[] {
  const e1 = emaN(src, len), e2 = emaN(e1, len)
  return e1.map((x, i) => (Number.isFinite(x) && Number.isFinite(e2[i]) ? 2 * x - e2[i] : NaN))
}
export function t3(src: number[], len: number, v = 0.7): number[] {
  const e = [emaN(src, len)]
  for (let k = 1; k < 6; k++) e.push(emaN(e[k - 1], len))
  const c1 = -v * v * v, c2 = 3 * v * v + 3 * v * v * v, c3 = -6 * v * v - 3 * v - 3 * v * v * v, c4 = 1 + 3 * v + v * v * v + 3 * v * v
  return src.map((_, i) => { const a = e[5][i], b = e[4][i], c = e[3][i], d = e[2][i]; return [a, b, c, d].every(Number.isFinite) ? c1 * a + c2 * b + c3 * c + c4 * d : NaN })
}
/** Heikin-Ashi open series: first = (o+c)/2, then (prevHaOpen + prevHaClose)/2 */
export function haOpenSeries(o: number[], h: number[], l: number[], c: number[]): number[] {
  const out = new Array<number>(o.length).fill(NaN)
  for (let i = 0; i < o.length; i++) out[i] = i === 0 ? (o[0] + c[0]) / 2 : (out[i - 1] + (o[i - 1] + h[i - 1] + l[i - 1] + c[i - 1]) / 4) / 2
  return out
}
export const hema = (o: number[], h: number[], l: number[], c: number[], len: number): number[] => ema(haOpenSeries(o, h, l, c), len)
/** VWAP anchored to the UTC day (TradingView's default). Needs bar times. */
export function vwapDaily(h: number[], l: number[], c: number[], vol: number[], time: number[]): number[] {
  const out = new Array<number>(c.length).fill(NaN)
  let pv = 0, v = 0, day = -1
  for (let i = 0; i < c.length; i++) {
    const d = Math.floor(time[i] / 86400)
    if (d !== day) { day = d; pv = 0; v = 0 }
    const w = vol[i] > 0 ? vol[i] : 1 // feeds without volume: equal weights, so this degrades to a daily average price rather than NaN
    pv += ((h[i] + l[i] + c[i]) / 3) * w; v += w
    out[i] = pv / v
  }
  return out
}
// ---- the rest of the common moving averages (so ind.ma(type, len) and the Fuzz Lab cover the usual TradingView / MT list) ----
const fin = Number.isFinite
/** Wilder smoothing (SMMA = RMA = WWMA): seed = SMA of the first `len` finite values, then (prev*(len-1)+x)/len. `seed:'first'` seeds with the first value instead (WWMA as some books define it) */
export function smma(src: number[], len: number, seed: 'sma' | 'first' = 'sma'): number[] {
  const out = new Array<number>(src.length).fill(NaN)
  const f = src.findIndex(fin)
  if (f < 0) return out
  let prev = NaN
  if (seed === 'first') { prev = src[f]; out[f] = prev; for (let i = f + 1; i < src.length; i++) { if (!fin(src[i])) continue; prev = (prev * (len - 1) + src[i]) / len; out[i] = prev } return out }
  if (src.length < f + len) return out
  let sum = 0
  for (let i = f; i < f + len; i++) sum += src[i]
  prev = sum / len; out[f + len - 1] = prev
  for (let i = f + len; i < src.length; i++) { prev = (prev * (len - 1) + src[i]) / len; out[i] = prev }
  return out
}
/** TEMA = 3*EMA1 - 3*EMA2 + EMA3 */
export function temaN(src: number[], len: number): number[] {
  const e1 = emaN(src, len), e2 = emaN(e1, len), e3 = emaN(e2, len)
  return e1.map((x, i) => (fin(x) && fin(e2[i]) && fin(e3[i]) ? 3 * x - 3 * e2[i] + e3[i] : NaN))
}
/** ZLEMA: EMA of (2*price - price[lag]), lag = (len-1)/2 */
export function zlemaN(src: number[], len: number): number[] {
  const lag = Math.floor((len - 1) / 2)
  return emaN(src.map((v, i) => (i >= lag ? 2 * v - src[i - lag] : NaN)), len)
}
/** TRIMA / TMA: SMA of an SMA, each of length ceil((len+1)/2) */
export function trimaN(src: number[], len: number): number[] {
  const h = Math.ceil((len + 1) / 2)
  const a = sma(src, h), f = a.findIndex(fin)
  if (f < 0) return a
  return [...new Array<number>(f).fill(NaN), ...sma(a.slice(f), h)]
}
/** Jurik-style JMA (phase 0, power 2): the widely published open approximation - Jurik's own code is proprietary, so values track but do not equal the commercial JMA */
export function jma(src: number[], len: number, phase = 0, power = 2): number[] {
  const out = new Array<number>(src.length).fill(NaN)
  const beta = (0.45 * (len - 1)) / (0.45 * (len - 1) + 2), alpha = Math.pow(beta, power)
  const pr = phase < -100 ? 0.5 : phase > 100 ? 2.5 : phase / 100 + 1.5
  let e0 = 0, e1 = 0, e2 = 0, j = 0, started = false
  for (let i = 0; i < src.length; i++) {
    if (!fin(src[i])) continue
    if (!started) { e0 = src[i]; e1 = 0; e2 = 0; j = src[i]; started = true; out[i] = j; continue }
    e0 = (1 - alpha) * src[i] + alpha * e0
    e1 = (src[i] - e0) * (1 - beta) + beta * e1
    e2 = (e0 + pr * e1 - j) * Math.pow(1 - alpha, 2) + Math.pow(alpha, 2) * e2
    j = e2 + j
    out[i] = j
  }
  return out
}
/** FRAMA (Ehlers): alpha from the fractal dimension of the last `len` (made even) bars' high-low range */
export function frama(high: number[], low: number[], close: number[], len: number): number[] {
  const n = Math.max(4, len % 2 ? len + 1 : len), h = n / 2
  const out = new Array<number>(close.length).fill(NaN)
  let prev = NaN
  for (let i = 0; i < close.length; i++) {
    if (i < n - 1) continue
    const rng = (a: number, b: number) => { let hh = -Infinity, ll = Infinity; for (let k = a; k <= b; k++) { hh = Math.max(hh, high[k]); ll = Math.min(ll, low[k]) } return hh - ll }
    const n1 = rng(i - h + 1, i) / h, n2 = rng(i - n + 1, i - h) / h, n3 = rng(i - n + 1, i) / n
    let d = n1 > 0 && n2 > 0 && n3 > 0 ? (Math.log(n1 + n2) - Math.log(n3)) / Math.LN2 : 1
    if (!fin(d)) d = 1
    const a = Math.min(1, Math.max(0.01, Math.exp(-4.6 * (d - 1))))
    prev = fin(prev) ? a * close[i] + (1 - a) * prev : close[i]
    out[i] = prev
  }
  return out
}
/** VIDYA (Chande): EMA whose smoothing is scaled by |CMO| over `cmoLen` bars. VAR (LazyBear's "Variable Index Dynamic Average") is the same idea with a fixed 9-bar CMO */
export function vidya(src: number[], len: number, cmoLen = len): number[] {
  const out = new Array<number>(src.length).fill(NaN)
  const k = 2 / (len + 1)
  let prev = NaN
  for (let i = cmoLen; i < src.length; i++) {
    let up = 0, dn = 0
    for (let j = i - cmoLen + 1; j <= i; j++) { const d = src[j] - src[j - 1]; if (d > 0) up += d; else dn -= d }
    const c = up + dn === 0 ? 0 : Math.abs((up - dn) / (up + dn))
    prev = fin(prev) ? k * c * src[i] + (1 - k * c) * prev : src[i]
    out[i] = prev
  }
  return out
}
/** least-squares line over the last `len` bars: LSMA = value at the newest bar, TSF = the line projected ONE bar ahead (Time Series Forecast) */
export function lsma(src: number[], len: number, ahead = 0): number[] {
  const out = new Array<number>(src.length).fill(NaN)
  if (len < 2) return src.slice()
  const sx = (len * (len - 1)) / 2, sxx = ((len - 1) * len * (2 * len - 1)) / 6, den = len * sxx - sx * sx
  for (let i = len - 1; i < src.length; i++) {
    let sy = 0, sxy = 0, ok = true
    for (let j = 0; j < len; j++) { const y = src[i - len + 1 + j]; if (!fin(y)) { ok = false; break } sy += y; sxy += j * y }
    if (!ok) continue
    const slope = (len * sxy - sx * sy) / den, icpt = (sy - slope * sx) / len
    out[i] = icpt + slope * (len - 1 + ahead)
  }
  return out
}
/** weighted average with fixed weights w[0..len-1], w[len-1] on the NEWEST bar */
function weighted(src: number[], w: number[]): number[] {
  const len = w.length, tot = w.reduce((a, b) => a + b, 0)
  const out = new Array<number>(src.length).fill(NaN)
  for (let i = len - 1; i < src.length; i++) { let a = 0, ok = true; for (let j = 0; j < len; j++) { const y = src[i - len + 1 + j]; if (!fin(y)) { ok = false; break } a += w[j] * y } if (ok) out[i] = a / tot }
  return out
}
/** ALMA (Arnaud Legoux): gaussian weights, offset 0.85 (towards the newest bar), sigma 6 */
export function alma(src: number[], len: number, offset = 0.85, sigma = 6): number[] {
  const m = offset * (len - 1), s = len / sigma
  return weighted(src, Array.from({ length: len }, (_, i) => Math.exp(-((i - m) * (i - m)) / (2 * s * s))))
}
/** SWMA: symmetric weights across the window, peaking in the middle: w_i = min(i, len-1-i)+1 (len 4 gives TradingView's 1,2,2,1) */
export const swma = (src: number[], len = 4): number[] => { const L = Math.max(2, Math.round(len)); return weighted(src, Array.from({ length: L }, (_, i) => Math.min(i, L - 1 - i) + 1)) }
/** WWMA: Welles Wilder's smoothing applied to a linearly weighted average (WMA) of the price */
export function wwma(src: number[], len: number): number[] {
  const w = wma(src, len), f = w.findIndex(fin)
  if (f < 0) return w
  return [...new Array<number>(f).fill(NaN), ...smma(w.slice(f), len)]
}
/** SINWMA: sine-weighted */
export const sinwma = (src: number[], len: number): number[] => weighted(src, Array.from({ length: len }, (_, i) => Math.sin((Math.PI * (i + 1)) / (len + 1))))

/** every type ind.ma() accepts. Aliases: lwma=wma, rma=smma, tma=trima, ama=kama */
export const MA_TYPES = ['sma', 'ema', 'wma', 'lwma', 'smma', 'rma', 'dema', 'tema', 'hma', 'hema', 'zlema', 'tma', 'trima', 't3', 'jma', 'kama', 'ama', 'frama', 'vidya', 'var', 'vwma', 'vwap', 'lsma', 'tsf', 'alma', 'swma', 'wwma', 'sinwma'] as const
export function maSeries(type: string, x: { open: number[]; high: number[]; low: number[]; close: number[]; volume: number[]; time?: number[] }, len: number, v = 0.7): number[] {
  const t = type.toLowerCase()
  switch (t) {
    case 'ema': return ema(x.close, len)
    case 'sma': return sma(x.close, len)
    case 'wma': case 'lwma': return wma(x.close, len)
    case 'hma': return hma(x.close, len)
    case 'vwma': return vwma(x.close, x.volume, len)
    case 'dema': return dema(x.close, len)
    case 'smma': case 'rma': return smma(x.close, len)
    case 'wwma': return wwma(x.close, len)
    case 'tema': return temaN(x.close, len)
    case 'zlema': return zlemaN(x.close, len)
    case 'tma': case 'trima': return trimaN(x.close, len)
    case 'jma': return jma(x.close, len)
    case 'kama': case 'ama': return kamaSeries(x.close, len)
    case 'frama': return frama(x.high, x.low, x.close, len)
    case 'vidya': return vidya(x.close, len)
    case 'var': return vidya(x.close, len, 9)
    case 'lsma': return lsma(x.close, len)
    case 'tsf': return lsma(x.close, len, 1)
    case 'alma': return alma(x.close, len)
    case 'swma': return swma(x.close, len)
    case 'sinwma': return sinwma(x.close, len)
    case 't3': return t3(x.close, len, v)
    case 'hema': return hema(x.open, x.high, x.low, x.close, len)
    case 'vwap': { if (!x.time) throw new Error('vwap needs bar times, which this evaluation context does not provide'); return vwapDaily(x.high, x.low, x.close, x.volume, x.time) }
    default: throw new Error(`unknown moving-average type "${type}" - use ${MA_TYPES.join('/')}`)
  }
}

// ---- Hull Suite (InSilico / DashTrader): HMA, EHMA, THMA exactly as that script defines them ----
// Pine v4 passes `length / 2` etc. to wma()/ema() as integers (truncated), and HMA/EHMA use round(sqrt(length)) for the smoothing leg (the built-in ta.hma uses floor, this script does not).
// THMA is called with len/2 by the script's Mode() switch, so THMA(src, len/2): wma(wma(src, L/3)*3 - wma(src, L/2) - wma(src, L), L) with L = len/2.
const tr = (x: number): number => Math.max(1, Math.trunc(x))
function wmaN(src: number[], len: number): number[] {
  const f = src.findIndex(Number.isFinite)
  return f < 0 ? src.map(() => NaN) : [...new Array<number>(f).fill(NaN), ...wma(src.slice(f), len)]
}
function emaP(src: number[], len: number): number[] { const f = src.findIndex(Number.isFinite); return f < 0 ? src.map(() => NaN) : [...new Array<number>(f).fill(NaN), ...ema(src.slice(f), len)] }
export type HullMode = 'hma' | 'ehma' | 'thma'
export const HULL_MODES: HullMode[] = ['hma', 'ehma', 'thma']
export function hullSeries(mode: string, src: number[], len: number): number[] {
  const L = Math.max(2, Math.round(len))
  const comb = (a: number[], b: number[], f: (x: number, y: number) => number): number[] => a.map((v, i) => (Number.isFinite(v) && Number.isFinite(b[i]) ? f(v, b[i]) : NaN))
  switch (mode.toLowerCase()) {
    case 'hma': { const raw = comb(wmaN(src, tr(L / 2)), wmaN(src, L), (a, b) => 2 * a - b); return wmaN(raw, tr(Math.round(Math.sqrt(L)))) }
    case 'ehma': { const raw = comb(emaP(src, tr(L / 2)), emaP(src, L), (a, b) => 2 * a - b); return emaP(raw, tr(Math.round(Math.sqrt(L)))) }
    case 'thma': {
      const l = L / 2
      const a = wmaN(src, tr(l / 3)), b = wmaN(src, tr(l / 2)), c = wmaN(src, tr(l))
      const raw = a.map((v, i) => (Number.isFinite(v) && Number.isFinite(b[i]) && Number.isFinite(c[i]) ? v * 3 - b[i] - c[i] : NaN))
      return wmaN(raw, tr(l))
    }
    default: throw new Error(`unknown Hull variation "${mode}" - use ${HULL_MODES.join('/')}`)
  }
}
