// IQAIR//OS - extra indicators ported from IQ Option's own Quadcode scripts so the numbers match what the user sees on the platform:
// Relative Volatility, Center of Gravity, KDJ, Ehler's Fisher Transform, Elder Impulse System, Elder Ray Index, Consecutive Candle Count,
// Fractal Chaos Oscillator, Prime Number Bands, Psychological Line and Support / Resistance (Darvas-style boxes).
// Every one is causal (a value at bar i uses bars <= i only), so the Fuzz Lab's look-ahead check accepts them and MSL reads them through ind.builtin().
import type { Candle, IndicatorDef, IndicatorOutput } from '../types'
import { atr as taAtr } from './indicators'

type Lines = IndicatorOutput['lines']
const line = (key: string, color: string, values: number[], style?: 'solid' | 'dashed' | 'dotted' | 'dots', width?: 1 | 2): Lines[number] => ({ key, color, style, width, values })
const num = (par: Record<string, number>, key: string, dflt: number): number => (typeof par[key] === 'number' && Number.isFinite(par[key]) ? par[key] : dflt)
const p = (key: string, label: string, min: number, max: number, dflt: number, step = 1) => ({ key, label, type: 'number' as const, min, max, step, default: dflt })
const fin = Number.isFinite
const nan = (n: number) => new Array<number>(n).fill(NaN)
const C = { green: '#25E154', red: '#FF6C58', blue: '#38bdf8', orange: '#f59e0b', violet: '#a78bfa', slate: '#94a3b8', teal: '#2dd4bf' }

/** EMA that tolerates leading / interior NaN: it starts at the first run of `period` finite values */
function emaN(src: number[], period: number): number[] {
  const out = nan(src.length)
  const k = 2 / (period + 1)
  let seed = 0, cnt = 0, prev = NaN
  for (let i = 0; i < src.length; i++) {
    const v = src[i]
    if (!fin(v)) { seed = 0; cnt = 0; prev = NaN; continue }
    if (!fin(prev)) {
      seed += v; cnt++
      if (cnt === period) { prev = seed / period; out[i] = prev }
    } else { prev = v * k + prev * (1 - k); out[i] = prev }
  }
  return out
}
function smaN(src: number[], period: number): number[] {
  const out = nan(src.length)
  for (let i = period - 1; i < src.length; i++) {
    let s = 0, ok = true
    for (let j = 0; j < period; j++) { const v = src[i - j]; if (!fin(v)) { ok = false; break } s += v }
    if (ok) out[i] = s / period
  }
  return out
}
function stdevPop(src: number[], period: number): number[] {
  const out = nan(src.length)
  for (let i = period - 1; i < src.length; i++) {
    let s = 0, ok = true
    for (let j = 0; j < period; j++) { const v = src[i - j]; if (!fin(v)) { ok = false; break } s += v }
    if (!ok) continue
    const m = s / period
    let a = 0
    for (let j = 0; j < period; j++) a += (src[i - j] - m) ** 2
    out[i] = Math.sqrt(a / period)
  }
  return out
}
const highest = (src: number[], period: number): number[] => { const o = nan(src.length); for (let i = period - 1; i < src.length; i++) { let m = -Infinity; for (let j = 0; j < period; j++) m = Math.max(m, src[i - j]); o[i] = m } return o }
const lowest = (src: number[], period: number): number[] => { const o = nan(src.length); for (let i = period - 1; i < src.length; i++) { let m = Infinity; for (let j = 0; j < period; j++) m = Math.min(m, src[i - j]); o[i] = m } return o }

// ---- prime helpers (Prime Number Bands) ----
const primeCache = new Map<number, boolean>()
function isPrime(n: number): boolean {
  if (n < 2) return false
  if (n < 4) return true
  if (n % 2 === 0 || n % 3 === 0) return false
  const hit = primeCache.get(n)
  if (hit !== undefined) return hit
  let r = true
  for (let d = 5; d * d <= n; d += 6) if (n % d === 0 || n % (d + 2) === 0) { r = false; break }
  if (primeCache.size > 200_000) primeCache.clear()
  primeCache.set(n, r)
  return r
}
/** how many decimals the instrument's prices use (0-6): primes are taken on the price in its smallest unit (1.08731 -> 108731) */
function priceDecimals(c: Candle[]): number {
  const tail = c.slice(-60)
  for (let d = 0; d <= 6; d++) {
    const f = 10 ** d
    if (tail.every((k) => Math.abs(k.close * f - Math.round(k.close * f)) < 1e-6 * Math.max(1, f) && Math.abs(k.high * f - Math.round(k.high * f)) < 1e-6 * Math.max(1, f))) return d
  }
  return 5
}
const upperPrime = (v: number, f: number): number => { let n = Math.ceil(Math.round(v * f * 1e6) / 1e6); while (!isPrime(n)) n++; return n / f }
const lowerPrime = (v: number, f: number): number => { let n = Math.floor(Math.round(v * f * 1e6) / 1e6); while (n > 2 && !isPrime(n)) n--; return n / f }


function wmaN(src: number[], period: number): number[] {
  const out = nan(src.length), den = (period * (period + 1)) / 2
  for (let i = period - 1; i < src.length; i++) {
    let a = 0, ok = true
    for (let j = 0; j < period; j++) { const v = src[i - j]; if (!fin(v)) { ok = false; break } a += v * (period - j) }
    if (ok) out[i] = a / den
  }
  return out
}
/** the smoothing choices of the IQ scripts' `fn` input: 0 SMA, 1 EMA, 2 WMA */
const avgOf = (src: number[], period: number, fn: number): number[] => (fn >= 2 ? wmaN(src, period) : fn >= 1 ? emaN(src, period) : smaN(src, period))
const RAINBOW = ['#FF6C58', '#DB4931', '#FF7700', '#DBCF0D', '#25E154', '#4BFFB5', '#56CEFF', '#2384C2', '#B42EFF', '#FF6BF1']

/** the time-anchored Kagi ribbon: running extreme of the current leg, leg direction and line thickness (yang = thick, yin = thin); reversal = ATR(bar) x mult (or a fixed size), so past values never change.
 *  Thickness is the standard Kagi rule: it turns thick when price breaks above the last shoulder (the high before the last down-reversal) and thin when it breaks below the last waist. */
export function kagiRibbon(c: Candle[], period: number, mult: number, fixedReversal?: number | number[]): { ext: number[]; dir: number[]; thick: number[] } {
  const n = c.length, ext = nan(n), dir = nan(n), thick = nan(n)
  const a = taAtr(c.map((k) => k.high), c.map((k) => k.low), c.map((k) => k.close), period)
  let e = NaN, d = 1, th = true, shoulder = NaN, waist = NaN
  for (let i = 0; i < n; i++) {
    const r = Array.isArray(fixedReversal) ? fixedReversal[i] : fixedReversal ?? a[i] * mult
    if (!fin(r) || !(r > 0)) continue
    const x = c[i].close
    if (!fin(e)) { e = x; d = 1; th = true }
    else {
      if (fin(shoulder) && x > shoulder) th = true
      if (fin(waist) && x < waist) th = false
      if (d === 1) { if (x >= e) e = x; else if (e - x >= r) { shoulder = e; d = -1; e = x } }
      else if (x <= e) e = x
      else if (x - e >= r) { waist = e; d = 1; e = x }
    }
    ext[i] = e; dir[i] = d; thick[i] = th ? 1 : -1
  }
  return { ext, dir, thick }
}

export const EXTRA_INDICATORS: IndicatorDef[] = [
  {
    id: 'rel-volatility', name: 'Relative Volatility Index', category: 'volatility', pane: 'sub',
    params: [p('stdev', 'StdDev Period', 2, 100, 10), p('avg', 'Smoothing Period', 2, 100, 14), p('fn', 'Smoothing (0 EMA, 1 SMA)', 0, 1, 0)],
    description: 'Relative Volatility (IQ Option): the standard deviation of price is split into up-moves and down-moves, each smoothed, and shown as a 0-100 share. Above 70 = volatility is coming from rising prices, below 30 = from falling prices.',
    compute: (c, par) => {
      const n = c.length, sp = Math.round(num(par, 'stdev', 10)), ap = Math.round(num(par, 'avg', 14)), useSma = num(par, 'fn', 0) >= 1
      const close = c.map((k) => k.close)
      const dev = stdevPop(close, sp)
      const up = nan(n), dn = nan(n)
      for (let i = 0; i < n; i++) { if (!fin(dev[i])) continue; const ch = i > 0 ? close[i] - close[i - 1] : 0; up[i] = ch >= 0 ? dev[i] : 0; dn[i] = ch < 0 ? dev[i] : 0 }
      const smooth = useSma ? smaN : emaN
      const us = smooth(up, ap), ds = smooth(dn, ap)
      const res = nan(n)
      for (let i = 0; i < n; i++) if (fin(us[i]) && fin(ds[i]) && us[i] + ds[i] > 0) res[i] = (100 * us[i]) / (us[i] + ds[i])
      return { lines: [line('rvol', C.green, res)], levels: [30, 50, 70], bands: [0, 100] }
    },
  },
  {
    id: 'cog', name: 'Center of Gravity', category: 'momentum', pane: 'sub',
    params: [p('period', 'Period', 2, 200, 10)],
    description: 'Center of Gravity (Ehlers, IQ Option version): a weighted centre of the last N median prices. The line and its one-bar-lagged trigger cross at turning points.',
    compute: (c, par) => {
      const n = c.length, per = Math.max(2, Math.round(num(par, 'period', 10)))
      const hl2 = c.map((k) => (k.high + k.low) / 2)
      const cg = nan(n)
      for (let i = per - 1; i < n; i++) {
        let nu = 0, de = 0
        for (let j = 0; j < per; j++) { nu += (1 + j) * hl2[i - j]; de += hl2[i - j] }
        if (de !== 0) cg[i] = -nu / de
      }
      const trig = nan(n)
      for (let i = 1; i < n; i++) trig[i] = cg[i - 1]
      return { lines: [line('cog', C.green, cg), line('trigger', C.red, trig, 'dashed')] }
    },
  },
  {
    id: 'kdj', name: 'KDJ', category: 'momentum', pane: 'sub',
    params: [p('n', 'Period', 2, 100, 9), p('m1', 'K Smoothing', 1, 20, 3), p('m2', 'D Smoothing', 1, 20, 3)],
    description: 'KDJ: a stochastic with an extra J line (3K - 2D) that swings past 0 and 100 first. K crossing D from below 20 = buy idea, from above 80 = sell idea; J beyond 100 / 0 marks stretched moves.',
    compute: (c, par) => {
      const n = c.length, per = Math.max(2, Math.round(num(par, 'n', 9))), m1 = Math.max(1, num(par, 'm1', 3)), m2 = Math.max(1, num(par, 'm2', 3))
      const hh = highest(c.map((k) => k.high), per), ll = lowest(c.map((k) => k.low), per)
      const K = nan(n), D = nan(n), J = nan(n)
      let k = 50, d = 50
      for (let i = per - 1; i < n; i++) {
        const rng = hh[i] - ll[i]
        const rsv = rng > 0 ? ((c[i].close - ll[i]) / rng) * 100 : 50
        k = ((m1 - 1) * k + rsv) / m1
        d = ((m2 - 1) * d + k) / m2
        K[i] = k; D[i] = d; J[i] = 3 * k - 2 * d
      }
      return { lines: [line('k', C.blue, K), line('d', C.orange, D), line('j', C.violet, J)], levels: [20, 50, 80] }
    },
  },
  {
    id: 'ehlers-fisher', name: "Ehler's Fisher Transform", category: 'momentum', pane: 'sub',
    params: [p('period', 'Period', 3, 100, 10)],
    description: "Ehler's Fisher Transform (IQ Option version): the median price's position in its range, smoothed with EMA 5, run through the Fisher transform and smoothed again with EMA 3. The trigger is the line one bar back; crosses are the signals.",
    compute: (c, par) => {
      const n = c.length, per = Math.max(3, Math.round(num(par, 'period', 10)))
      const hl2 = c.map((k) => (k.high + k.low) / 2)
      const hh = highest(hl2, per), ll = lowest(hl2, per)
      const x = nan(n)
      for (let i = 0; i < n; i++) if (fin(hh[i]) && hh[i] > ll[i]) x[i] = (2 * (hl2[i] - ll[i])) / (hh[i] - ll[i]) - 1
      const xs = emaN(x, 5)
      const f = nan(n)
      for (let i = 0; i < n; i++) if (fin(xs[i])) { const v = Math.max(-0.999, Math.min(0.999, xs[i])); f[i] = Math.log((1 + v) / (1 - v)) }
      const eft = emaN(f, 3)
      const trig = nan(n)
      for (let i = 1; i < n; i++) trig[i] = eft[i - 1]
      return { lines: [line('fisher', C.green, eft), line('trigger', C.red, trig, 'dashed')], levels: [0] }
    },
  },
  {
    id: 'elder-impulse', name: 'Elder Impulse System', category: 'trend', pane: 'sub',
    params: [p('fast', 'MACD Fast', 1, 250, 12), p('slow', 'MACD Slow', 1, 250, 26), p('signal', 'MACD Signal', 1, 250, 9), p('ema', 'EMA Period', 1, 250, 13)],
    description: 'Elder Impulse System: +1 (green) when the EMA and the MACD histogram both rise, -1 (red) when both fall, 0 (neutral) otherwise. Elder: never buy on red, never sell on green.',
    compute: (c, par) => {
      const n = c.length
      const close = c.map((k) => k.close)
      const fastE = emaN(close, Math.round(num(par, 'fast', 12))), slowE = emaN(close, Math.round(num(par, 'slow', 26)))
      const macd = fastE.map((v, i) => v - slowE[i])
      const sig = smaN(macd, Math.round(num(par, 'signal', 9)))
      const hist = macd.map((v, i) => v - sig[i])
      const e = emaN(close, Math.round(num(par, 'ema', 13)))
      const out = nan(n)
      for (let i = 1; i < n; i++) {
        if (!fin(e[i]) || !fin(e[i - 1]) || !fin(hist[i]) || !fin(hist[i - 1])) continue
        out[i] = e[i] > e[i - 1] && hist[i] > hist[i - 1] ? 1 : e[i] < e[i - 1] && hist[i] < hist[i - 1] ? -1 : 0
      }
      return { lines: [line('impulse', C.teal, out)], levels: [-1, 0, 1] }
    },
  },
  {
    id: 'elder-ray', name: 'Elder Ray Index', category: 'momentum', pane: 'sub',
    params: [p('period', 'EMA Period', 1, 250, 13)],
    description: 'Elder Ray: Bull Power = high - EMA, Bear Power = low - EMA. Buy when the trend is up and Bear Power is negative but rising; sell when the trend is down and Bull Power is positive but falling.',
    compute: (c, par) => {
      const e = emaN(c.map((k) => k.close), Math.round(num(par, 'period', 13)))
      return { lines: [line('bull', C.green, c.map((k, i) => k.high - e[i])), line('bear', C.red, c.map((k, i) => k.low - e[i]))], levels: [0] }
    },
  },
  {
    id: 'ccc', name: 'Consecutive Candle Count', category: 'momentum', pane: 'sub',
    params: [],
    description: 'Consecutive Candle Count: +N after N rising closes in a row, -N after N falling closes in a row (0 on an unchanged close). A long run is stretched; the count snapping back through 0 is the reversal.',
    compute: (c) => {
      const n = c.length, out = nan(n)
      let sinceDown = 0, sinceUp = 0
      for (let i = 1; i < n; i++) {
        const up = c[i].close > c[i - 1].close, dn = c[i].close < c[i - 1].close
        sinceDown = dn ? 0 : sinceDown + 1
        sinceUp = up ? 0 : sinceUp + 1
        out[i] = up ? sinceDown : dn ? -sinceUp : 0
      }
      return { lines: [line('ccc', C.blue, out)], levels: [0] }
    },
  },
  {
    id: 'fractal-chaos', name: 'Fractal Chaos Oscillator', category: 'trend', pane: 'sub',
    params: [],
    description: 'Fractal Chaos Oscillator: +1 on the bar a Williams up-fractal (swing high) is confirmed, -1 when a down-fractal (swing low) is confirmed, else 0. Confirmed two bars after the pivot, so it never repaints.',
    compute: (c) => {
      const n = c.length, out = nan(n)
      for (let i = 4; i < n; i++) {
        const ph = c[i - 2].high, pl = c[i - 2].low
        const hf = c[i].high <= ph && c[i - 1].high <= ph && c[i - 3].high <= ph && c[i - 4].high <= ph
        const lf = c[i].low >= pl && c[i - 1].low >= pl && c[i - 3].low >= pl && c[i - 4].low >= pl
        out[i] = (hf ? 1 : 0) - (lf ? 1 : 0)
      }
      return { lines: [line('fco', C.red, out)], levels: [0] }
    },
  },
  {
    id: 'prime-bands', name: 'Prime Number Bands', category: 'volatility', pane: 'overlay',
    params: [],
    description: 'Prime Number Bands: the upper band is the nearest prime number at or above the high, the lower band the nearest prime at or below the low (price read in its smallest unit, e.g. 1.08731 = 108731). A price that closes outside its own bands is a stretched bar.',
    compute: (c) => {
      const f = 10 ** priceDecimals(c)
      return { lines: [line('upper', C.green, c.map((k) => upperPrime(k.high, f)), 'solid', 2), line('lower', C.red, c.map((k) => lowerPrime(k.low, f)), 'solid', 2)], fillBetween: [1, 0] }
    },
  },
  {
    id: 'psy-line', name: 'Psychological Line', category: 'momentum', pane: 'sub',
    params: [p('period', 'Period', 1, 250, 28)],
    description: 'Psychological Line: the share of the last N bars that closed up, 0-100. Above 75 = buyers exhausted, below 25 = sellers exhausted, 50 = balanced.',
    compute: (c, par) => {
      const n = c.length, per = Math.max(1, Math.round(num(par, 'period', 28)))
      const up = nan(n)
      for (let i = 1; i < n; i++) up[i] = c[i].close > c[i - 1].close ? 1 : 0
      return { lines: [line('psy', '#96ADBC', smaN(up, per).map((v) => v * 100))], levels: [25, 50, 75], bands: [0, 100] }
    },
  },
  {
    id: 'sr-boxes', name: 'Support & Resistance', category: 'structural', pane: 'overlay',
    params: [p('length', 'Box Length', 2, 250, 25)],
    description: 'Support & Resistance (Darvas-style): resistance = the high of the last bar that set a new N-bar high, support = the low of the last bar that set a new N-bar low. The levels step only when a fresh N-bar extreme prints.',
    compute: (c, par) => {
      const n = c.length, len = Math.max(2, Math.round(num(par, 'length', 25)))
      const hh = highest(c.map((k) => k.high), len), ll = lowest(c.map((k) => k.low), len)
      const res = nan(n), sup = nan(n)
      let r = NaN, s = NaN
      for (let i = 0; i < n; i++) {
        if (fin(hh[i]) && c[i].high >= hh[i]) r = c[i].high
        if (fin(ll[i]) && c[i].low <= ll[i]) s = c[i].low
        res[i] = r; sup[i] = s
      }
      return { lines: [line('resistance', C.green, res, 'solid', 2), line('support', C.red, sup, 'solid', 2)] }
    },
  },
  {
    id: 'alma', name: 'ALMA', category: 'overlap', pane: 'overlay',
    params: [p('period', 'Period', 1, 100, 9), p('offset', 'Offset', 0, 1, 0.85, 0.01), p('sigma', 'Sigma', 0.01, 10, 6, 0.01)],
    description: 'Arnaud Legoux Moving Average (IQ Option): a Gaussian-weighted MA. Offset moves the weight peak toward the newest bar (0.85 = fast), sigma sets how sharp the peak is.',
    compute: (c, par) => {
      const n = c.length, per = Math.max(1, Math.round(num(par, 'period', 9))), off = num(par, 'offset', 0.85), sg = Math.max(0.01, num(par, 'sigma', 6))
      const m = Math.floor(off * (per - 1)), sd = per / sg
      const w = Array.from({ length: per }, (_, i) => Math.exp(-((i - m) ** 2) / (2 * sd * sd)))
      const ws = w.reduce((a, b) => a + b, 0)
      const out = nan(n)
      for (let i = per - 1; i < n; i++) { let a = 0; for (let j = 0; j < per; j++) a += w[j] * c[i - per + 1 + j].close; out[i] = a / ws }
      return { lines: [line('alma', '#56CEFF', out)] }
    },
  },
  {
    id: 'lsma', name: 'LSMA', category: 'overlap', pane: 'overlay',
    params: [p('period', 'Period', 1, 200, 25), p('offset', 'Offset', -100, 100, 0)],
    description: 'Least Squares Moving Average (IQ Option): the end of a rolling regression line. A positive offset reads the line that many bars back, a negative offset projects it forward.',
    compute: (c, par) => {
      const n = c.length, per = Math.max(2, Math.round(num(par, 'period', 25))), off = Math.round(num(par, 'offset', 0))
      const out = nan(n)
      let sx = 0, sxx = 0
      for (let x = 0; x < per; x++) { sx += x; sxx += x * x }
      const den = per * sxx - sx * sx
      for (let i = per - 1; i < n; i++) {
        let sy = 0, sxy = 0
        for (let x = 0; x < per; x++) { const y = c[i - per + 1 + x].close; sy += y; sxy += x * y }
        const slope = den === 0 ? 0 : (per * sxy - sx * sy) / den, icpt = (sy - slope * sx) / per
        out[i] = icpt + slope * (per - 1 - off)
      }
      return { lines: [line('lsma', '#56CEFF', out)] }
    },
  },
  {
    id: 'kama-iq', name: 'KAMA (IQ Option)', category: 'overlap', pane: 'overlay',
    params: [p('length', 'Period', 1, 250, 21), p('fast', 'Fast', 1, 250, 4), p('slow', 'Slow', 1, 250, 30)],
    description: 'Kaufman Adaptive MA with the IQ Option script\'s exact definition (efficiency ratio over `period` bars, defaults 21 / 4 / 30).',
    compute: (c, par) => {
      const n = c.length, L = Math.max(1, Math.round(num(par, 'length', 21))), fa = 2 / (num(par, 'fast', 4) + 1), sl = 2 / (num(par, 'slow', 30) + 1)
      const src = c.map((k) => k.close), out = nan(n)
      let prev = NaN
      for (let i = 0; i < n; i++) {
        let er = 0
        if (i >= L) {
          let vol = 0
          for (let j = 0; j < L; j++) vol += Math.abs(src[i - j] - src[i - j - 1])
          const ch = Math.abs(src[i] - src[i - (L - 1)])
          er = vol !== 0 ? ch / vol : 0
        }
        const sc = (er * (fa - sl) + sl) ** 2
        prev = fin(prev) ? sc * src[i] + (1 - sc) * prev : src[i]
        out[i] = prev
      }
      return { lines: [line('kama', '#57A1D0', out)] }
    },
  },
  {
    id: 'ma-deviation', name: 'Moving Average Deviation', category: 'momentum', pane: 'sub',
    params: [p('period', 'Period', 1, 250, 12), p('fn', 'Average (0 SMA, 1 EMA, 2 WMA)', 0, 2, 1)],
    description: 'Moving Average Deviation (IQ Option): price minus its moving average. Positive and rising = price pulling away upward; the zero line is the average itself.',
    compute: (c, par) => {
      const src = c.map((k) => k.close)
      const mean = avgOf(src, Math.max(1, Math.round(num(par, 'period', 12))), Math.round(num(par, 'fn', 1)))
      return { lines: [line('mad', '#2CAC40', src.map((v, i) => v - mean[i]))], levels: [0] }
    },
  },
  {
    id: 'rainbow-ma', name: 'Rainbow MA', category: 'overlap', pane: 'overlay',
    params: [p('start', 'Starting Period', 1, 100, 2), p('bands', 'Bands', 1, 20, 10), p('fn', 'Average (0 SMA, 1 EMA, 2 WMA)', 0, 2, 1)],
    description: 'Rainbow MA (IQ Option): a stack of moving averages, each one the average of the previous. A fanned-out rainbow = strong trend, a knot = chop. The first lines are the fastest.',
    compute: (c, par) => {
      const per = Math.max(1, Math.round(num(par, 'start', 2))), bands = Math.max(1, Math.min(20, Math.round(num(par, 'bands', 10)))), fn = Math.round(num(par, 'fn', 1))
      let cur = c.map((k) => k.close)
      const lines: Lines = []
      for (let i = 1; i <= bands; i++) { cur = avgOf(cur, per, fn); lines.push(line(`b${i}`, RAINBOW[i % 10], cur)) }
      return { lines }
    },
  },
  {
    id: 'kagi-overlay', name: 'Kagi Overlay', category: 'trend', pane: 'overlay',
    params: [p('atr', 'ATR Period', 2, 200, 14), p('mult', 'Reversal = ATR x', 0.1, 10, 1, 0.1)],
    description: 'Kagi ribbon anchored to time: the line follows the running extreme of the current leg and flips only when price pulls back by ATR x multiplier. Drawn thick (yang, green) after price breaks the last shoulder and thin (yin, red) after it breaks the last waist. The line turning = a Kagi reversal.',
    compute: (c, par) => {
      const k = kagiRibbon(c, Math.max(2, Math.round(num(par, 'atr', 14))), Math.max(0.1, num(par, 'mult', 1)))
      return { lines: [line('kagi', '#38bdf8', k.ext, 'solid', 1), line('yang', C.green, k.ext.map((v, i) => (k.thick[i] === 1 ? v : NaN)), 'solid', 2), line('yin', C.red, k.ext.map((v, i) => (k.thick[i] === -1 ? v : NaN)), 'solid', 1)] }
    },
  },
  {
    id: 'kagi-dir', name: 'Kagi Direction', category: 'trend', pane: 'sub',
    params: [p('atr', 'ATR Period', 2, 200, 14), p('mult', 'Reversal = ATR x', 0.1, 10, 1, 0.1)],
    description: 'Kagi leg direction: +1 while the ribbon is on an up leg (green), -1 on a down leg (red). A cross of 0 is a Kagi reversal.',
    compute: (c, par) => {
      const k = kagiRibbon(c, Math.max(2, Math.round(num(par, 'atr', 14))), Math.max(0.1, num(par, 'mult', 1)))
      return { lines: [line('dir', C.teal, k.dir)], levels: [-1, 0, 1] }
    },
  },
  {
    id: 'kagi-thickness', name: 'Kagi Thick / Thin', category: 'trend', pane: 'sub',
    params: [p('atr', 'ATR Period', 2, 200, 14), p('mult', 'Reversal = ATR x', 0.1, 10, 1, 0.1)],
    description: 'Kagi line thickness: +1 = thick (yang: price broke above the last shoulder, demand in control), -1 = thin (yin: price broke below the last waist, supply in control). A cross of 0 is a thickness flip - it can happen mid-leg, not only at a reversal.',
    compute: (c, par) => {
      const k = kagiRibbon(c, Math.max(2, Math.round(num(par, 'atr', 14))), Math.max(0.1, num(par, 'mult', 1)))
      return { lines: [line('thick', C.violet, k.thick)], levels: [-1, 0, 1] }
    },
  },
]
