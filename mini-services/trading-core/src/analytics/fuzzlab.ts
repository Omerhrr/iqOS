// IQAIR//OS - Fuzz Lab engine
//
// Searches a LARGE space of indicator setups (moving-average types / periods / crosses, RSI, Stochastic, Bollinger, MACD, fractals, and
// COMBINATIONS of them, each with a range of expiries) on archived candles, and reports the top setups honestly.
//
// Why it is built the way it is:
//  * NATIVE evaluator for the search (millions of bar-checks in seconds): every indicator comes from the SAME functions MSL uses
//    (analytics/indicators.ts, mamix.ts), so a native result and the MSL script exported for it agree - `verifyWithMsl()` proves it.
//  * Signals fire on the CLOSE of bar i and use only bars <= i (no look-ahead); a trade settles at the close of bar i+expiry.
//    Flat = loss (same convention as backtestMslScript). One trade at a time is the default (a signal inside an open trade is skipped).
//  * ANTI-OVERFITTING: setups are RANKED on a TRAIN slice; the best K go to a HOLDOUT the search never saw; the final score is the
//    holdout 95%-style lower bound with the z-value widened for the K candidates carried forward (Bonferroni-style). A setup "survives"
//    only if that deflated bound is above breakeven. The report also prints the win rate pure chance would give the BEST of all trials,
//    so a flattering train number is read against what luck alone produces.
//  * Near-duplicate setups (same trades, e.g. EMA 9/21 vs 10/21) are collapsed so the top 10 are different ideas.
import type { Candle } from '../types'
import { rsi as rsiFn, stochastic as stochFn, bollinger as bbFn, macd as macdFn, kama as kamaFn, roc as rocFn, zscoreSeries as zscoreFn, adx as adxFn, supertrend as supertrendFn, parabolicSar as psarFn, stochRsi as stochRsiFn, smi as smiFn } from './indicators'
import { sessionOf, SESSION_IDS, SESSION_LABEL } from '../strategies/timeslice'
import { maSeries } from './mamix'
import { backtestMslScript } from './mslbacktest'
import { chooseSkips, buildTunedScript, type SkipPlan } from './fuzzlab-tune'
import { buildStructuredMsl, canStructure } from './fuzzlab-msl'
import { searchFilters, composeComboScript, type ComboReport } from './fuzzlab-combo'
import { searchEntryRules, gateScript, type EntryModReport } from './fuzzlab-entry'
import { bakeLines as bakeLinesE } from './fuzzlab-tune'
import { combineRegimeScripts, subsetStats } from './fuzzlab-regime-combine'
import { regimeSeries, regimeSeriesSync, regimeChampions, composeRegimeScript, profileOf, REGIME_IDS, REGIME_KIND, type RegimeSection, type RegimeCombine, type RegimePick, type RegimeCand, type RegTrade, type RegimeId } from './fuzzlab-regime'
export type { RegimeSection } from './fuzzlab-regime'
export type { ComboReport } from './fuzzlab-combo'
export type { EntryModReport } from './fuzzlab-entry'
import { strategyToMsl, MSL_CONVERTIBLE } from '../strategies/tomsl'
import { setBudget, clearBudget, BudgetError } from '../lib/budget'
import { labPrepare, labDir, labMslCore, isFilterRule, type LabCache } from './fuzzlab-lab'
import { candlePatternDirs, CANDLE_ONLY_NAMES } from './patterns'
import { listRegistry } from './registry'
import { chartDirs, chartMsl, chartGrid, trUnit, type ChartKind } from './fuzzlab-chart'

// ---------------------------------------------------------------- math helpers
export function wilsonLowZ(wins: number, n: number, z: number): number | null {
  if (n <= 0) return null
  const p = wins / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return (c - m) / d
}
/** inverse normal CDF (Acklam) */
export function normInv(p: number): number {
  if (p <= 0) return -Infinity
  if (p >= 1) return Infinity
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239]
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1]
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416]
  const pl = 0.02425
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1) }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1) }
  const q = p - 0.5, r = q * q
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
}

// ---------------------------------------------------------------- components (one indicator idea with fixed parameters)
export type FuzzFamily = 'macross' | 'pricema' | 'rsi' | 'stoch' | 'bb' | 'macd' | 'fractal' | 'roc' | 'zscore' | 'adx' | 'supertrend' | 'psar' | 'stochrsi' | 'smi' | 'chart' | 'lab' | 'candle'
export const ALL_FAMILIES: FuzzFamily[] = ['macross', 'pricema', 'rsi', 'stoch', 'bb', 'macd', 'fractal', 'roc', 'zscore', 'adx', 'supertrend', 'psar', 'stochrsi', 'smi', 'chart']
/** what the UI lists: every indicator family the lab can search, with the idea it tests */
export const FAMILY_CATALOG: { id: FuzzFamily; label: string; group: string; desc: string }[] = [
  { id: 'macross', label: 'MA cross', group: 'Trend', desc: 'fast/slow moving-average cross - 22 MA types (SMA, EMA, WMA, SMMA/RMA, WWMA, DEMA, TEMA, HMA, ZLEMA, TRIMA, T3, JMA, KAMA, FRAMA, VIDYA, VAR, VWMA, LSMA, TSF, ALMA, SWMA, SINWMA), many period pairs' },
  { id: 'pricema', label: 'Price x MA', group: 'Trend', desc: 'close crosses a moving average (23 MA types incl. VWAP, 5 lengths)' },
  { id: 'macd', label: 'MACD cross', group: 'Trend', desc: 'MACD line crosses its signal line (5 classic/fast settings)' },
  { id: 'psar', label: 'Parabolic SAR flip', group: 'Trend', desc: 'price crosses the SAR dots (step x max grid)' },
  { id: 'adx', label: 'ADX / DI cross', group: 'Trend', desc: '+DI/-DI cross while ADX is above a strength level' },
  { id: 'rsi', label: 'RSI', group: 'Momentum', desc: 'RSI leaves/enters oversold-overbought or crosses 50 (5 periods, 4 levels)' },
  { id: 'stoch', label: 'Stochastic', group: 'Momentum', desc: '%K crosses %D inside the oversold/overbought zone' },
  { id: 'stochrsi', label: 'Stochastic RSI', group: 'Momentum', desc: 'K/D cross of the stochastic of RSI inside the zone' },
  { id: 'smi', label: 'SMI', group: 'Momentum', desc: 'Stochastic Momentum Index crosses its signal line outside +-zone' },
  { id: 'roc', label: 'Rate of change', group: 'Momentum', desc: 'rate of change crosses zero (5 periods)' },
  { id: 'bb', label: 'Bollinger', group: 'Volatility / reversion', desc: 'close re-enters or breaks the bands (4 periods x 3 widths)' },
  { id: 'zscore', label: 'Z-score reversion', group: 'Volatility / reversion', desc: 'price z-score returns inside +-z (mean reversion)' },
  { id: 'supertrend', label: 'Supertrend flip', group: 'Trend', desc: 'Supertrend changes direction (7/10/14 periods x 2/3/4 multiplier)' },
  { id: 'chart', label: 'Chart types', group: 'Chart types', desc: 'the chart itself as the signal: Heikin Ashi colour flips / runs, Renko bricks, Range bars, Line Break, Kagi reversals, Point & Figure columns - each with brick / box / reversal sizes as multiples of the pair\'s ATR, follow and fade (a chart-type signal is always the TRIGGER, never a follower)' },
  { id: 'fractal', label: 'Williams fractal', group: 'Structure', desc: 'confirmed fractal reversal or break of the last fractal level' },
]
/** every Indicator Lab indicator (built-in registry + custom MSL indicators) the generic lab can try: id is `lab:<indicator id>` */
export function labCatalog(): { id: string; label: string; group: string; desc: string }[] {
  const natives = new Set<string>(['rsi', 'macd', 'stoch', 'bbands', 'bollinger', 'adx', 'supertrend', 'psar', 'roc', 'zscore'])
  return listRegistry().map((d) => ({
    id: `lab:${d.id}`, label: d.name, group: `Indicator Lab - ${d.category}${d.id.startsWith('msl_') ? ' (custom)' : ''}`,
    desc: `${d.description}${natives.has(d.id) ? ' [generic rules; the dedicated family above is tuned for it]' : ''}`,
  }))
}
/** every candlestick pattern of the app's pattern list (analytics/patterns.ts) as its own entry: id is `candle:<pattern name>`; `candle:*` runs them all */
export function candleCatalog(): { id: string; label: string; group: string; desc: string }[] {
  return [
    { id: 'candle:*', label: 'All candle patterns', group: 'Candle patterns', desc: 'every directional candlestick pattern below at once (follow and fade each)' },
    ...CANDLE_ONLY_NAMES.map((n) => ({ id: `candle:${n}`, label: n, group: 'Candle patterns', desc: `${n}: bullish hit = call, bearish hit = put, read on the close of the pattern's last candle (same detector as the Patterns panel and MSL pat.*)` })),
  ]
}
/** moving averages the lab crosses (aliases left out so identical lines are not counted as extra trials: lwma=wma, rma=smma, tma=trima, ama=kama) */
export const MA_FUZZ_TYPES = ['sma', 'ema', 'wma', 'smma', 'wwma', 'dema', 'tema', 'hma', 'zlema', 'trima', 't3', 'jma', 'kama', 'frama', 'vidya', 'var', 'vwma', 'lsma', 'tsf', 'alma', 'swma', 'sinwma'] as const
/** MA with no usable length (daily-anchored VWAP): only tried as "price crosses it", once */
export const MA_FIXED_TYPES = ['vwap'] as const

export interface Component {
  id: string
  family: FuzzFamily
  label: string
  params: Record<string, number | string>
  /** 'follow' trades the indicator's own direction, 'fade' the opposite */
  mode: 'follow' | 'fade'
}

interface Computed {
  /** per-bar direction at that bar's close: +1 call, -1 put, 0 none */
  dir: Int8Array
}

interface Ctx {
  n: number
  open: number[]; high: number[]; low: number[]; close: number[]; volume: number[]; time: number[]
  maCache: Map<string, number[]>
  rsiCache: Map<number, number[]>
  candles: Candle[]
  lab: LabCache
  pat?: Map<string, Int8Array>
  /** first evaluated bar (the replica's streak() memory starts there) */
  warm: number
}
export function mkCtx(c: Candle[], warm = 120): Ctx {
  return {
    n: c.length,
    open: c.map((x) => x.open), high: c.map((x) => x.high), low: c.map((x) => x.low), close: c.map((x) => x.close), volume: c.map((x) => x.volume), time: c.map((x) => x.time),
    maCache: new Map(), rsiCache: new Map(), candles: c, lab: new Map(), warm,
  }
}
const maOf = (cx: Ctx, type: string, len: number): number[] => {
  const k = `${type}:${len}`
  let v = cx.maCache.get(k)
  if (!v) { v = type === 'kama' ? kamaFn(cx.close, len) : maSeries(type, cx, len); cx.maCache.set(k, v) } // MSL's ind.ma special-cases kama the same way
  return v
}
const rsiOf = (cx: Ctx, p: number): number[] => {
  let v = cx.rsiCache.get(p)
  if (!v) { v = rsiFn(cx.close, p); cx.rsiCache.set(p, v) }
  return v
}
const fin = Number.isFinite

/** the raw (follow) direction array of a component */
export function computeDir(cx: Ctx, comp: Component): Int8Array {
  const n = cx.n
  const dir = new Int8Array(n)
  const p = comp.params
  switch (comp.family) {
    case 'macross': {
      const f = maOf(cx, String(p.type), Number(p.fast)), s = maOf(cx, String(p.type), Number(p.slow))
      for (let i = 1; i < n; i++) {
        if (!fin(f[i]) || !fin(s[i]) || !fin(f[i - 1]) || !fin(s[i - 1])) continue
        if (f[i] > s[i] && f[i - 1] <= s[i - 1]) dir[i] = 1
        else if (f[i] < s[i] && f[i - 1] >= s[i - 1]) dir[i] = -1
      }
      break
    }
    case 'pricema': {
      const m = maOf(cx, String(p.type), Number(p.len))
      for (let i = 1; i < n; i++) {
        if (!fin(m[i]) || !fin(m[i - 1])) continue
        if (cx.close[i] > m[i] && cx.close[i - 1] <= m[i - 1]) dir[i] = 1
        else if (cx.close[i] < m[i] && cx.close[i - 1] >= m[i - 1]) dir[i] = -1
      }
      break
    }
    case 'rsi': {
      const r = rsiOf(cx, Number(p.period)), os = Number(p.os), ob = 100 - os, how = String(p.how)
      for (let i = 1; i < n; i++) {
        if (!fin(r[i]) || !fin(r[i - 1])) continue
        if (how === 'reentry') { if (r[i] > os && r[i - 1] <= os) dir[i] = 1; else if (r[i] < ob && r[i - 1] >= ob) dir[i] = -1 }
        else if (how === 'touch') { if (r[i] < os && r[i - 1] >= os) dir[i] = 1; else if (r[i] > ob && r[i - 1] <= ob) dir[i] = -1 }
        else { if (r[i] > 50 && r[i - 1] <= 50) dir[i] = 1; else if (r[i] < 50 && r[i - 1] >= 50) dir[i] = -1 } // mid cross
      }
      break
    }
    case 'stoch': {
      const st = stochFn(cx.high, cx.low, cx.close, Number(p.k), 3, 3), os = Number(p.os), ob = 100 - os
      for (let i = 1; i < n; i++) {
        if (!fin(st.k[i]) || !fin(st.d[i]) || !fin(st.k[i - 1]) || !fin(st.d[i - 1])) continue
        if (st.k[i] > st.d[i] && st.k[i - 1] <= st.d[i - 1] && st.k[i] < os + 20) dir[i] = 1
        else if (st.k[i] < st.d[i] && st.k[i - 1] >= st.d[i - 1] && st.k[i] > ob - 20) dir[i] = -1
      }
      break
    }
    case 'bb': {
      const b = bbFn(cx.close, Number(p.period), Number(p.mult)), how = String(p.how)
      for (let i = 1; i < n; i++) {
        if (!fin(b.upper[i]) || !fin(b.upper[i - 1])) continue
        if (how === 'reentry') { if (cx.close[i] > b.lower[i] && cx.close[i - 1] <= b.lower[i - 1]) dir[i] = 1; else if (cx.close[i] < b.upper[i] && cx.close[i - 1] >= b.upper[i - 1]) dir[i] = -1 }
        else { if (cx.close[i] > b.upper[i] && cx.close[i - 1] <= b.upper[i - 1]) dir[i] = 1; else if (cx.close[i] < b.lower[i] && cx.close[i - 1] >= b.lower[i - 1]) dir[i] = -1 } // break
      }
      break
    }
    case 'macd': {
      const m = macdFn(cx.close, Number(p.fast), Number(p.slow), Number(p.signal))
      for (let i = 1; i < n; i++) {
        if (!fin(m.macd[i]) || !fin(m.signal[i]) || !fin(m.macd[i - 1]) || !fin(m.signal[i - 1])) continue
        if (m.macd[i] > m.signal[i] && m.macd[i - 1] <= m.signal[i - 1]) dir[i] = 1
        else if (m.macd[i] < m.signal[i] && m.macd[i - 1] >= m.signal[i - 1]) dir[i] = -1
      }
      break
    }
    case 'candle': {
      if (!cx.pat) cx.pat = candlePatternDirs(cx.candles)
      const d = cx.pat.get(String(p.name))
      if (d) dir.set(d)
      break
    }
    case 'lab': {
      const d = labDir(cx.candles, String(p.ind), JSON.parse(String(p.vp)), String(p.rule), JSON.parse(String(p.rp)), cx.lab)
      dir.set(d)
      break
    }
    case 'fractal': {
      // Williams fractal of length L at bar j is CONFIRMED L bars later (at bar j+L), so the signal sits on bar i = j+L: no look-ahead.
      const L = Number(p.len), how = String(p.how)
      let lastHigh = NaN, lastLow = NaN
      for (let i = 2 * L; i < n; i++) {
        const j = i - L
        let isLow = true, isHigh = true
        for (let k = 1; k <= L; k++) {
          if (!(cx.low[j] < cx.low[j - k] && cx.low[j] < cx.low[j + k])) isLow = false
          if (!(cx.high[j] > cx.high[j - k] && cx.high[j] > cx.high[j + k])) isHigh = false
        }
        if (how === 'reversal') { if (isLow && !isHigh) dir[i] = 1; else if (isHigh && !isLow) dir[i] = -1 }
        else {
          // break: close pushes beyond the latest confirmed fractal level
          if (isLow) lastLow = cx.low[j]
          if (isHigh) lastHigh = cx.high[j]
          if (fin(lastHigh) && cx.close[i] > lastHigh && cx.close[i - 1] <= lastHigh) { dir[i] = 1 }
          else if (fin(lastLow) && cx.close[i] < lastLow && cx.close[i - 1] >= lastLow) { dir[i] = -1 }
        }
      }
      break
    }
    case 'roc': {
      const r = rocFn(cx.close, Number(p.period))
      for (let i = 1; i < n; i++) {
        if (!fin(r[i]) || !fin(r[i - 1])) continue
        if (r[i] > 0 && r[i - 1] <= 0) dir[i] = 1
        else if (r[i] < 0 && r[i - 1] >= 0) dir[i] = -1
      }
      break
    }
    case 'zscore': {
      const z = zscoreFn(cx.close, Number(p.period)), t = Number(p.z)
      for (let i = 1; i < n; i++) {
        if (!fin(z[i]) || !fin(z[i - 1])) continue
        if (z[i] > -t && z[i - 1] <= -t) dir[i] = 1
        else if (z[i] < t && z[i - 1] >= t) dir[i] = -1
      }
      break
    }
    case 'adx': {
      const a = adxFn(cx.high, cx.low, cx.close, Number(p.period)), lv = Number(p.level)
      for (let i = 1; i < n; i++) {
        if (!fin(a.adx[i]) || !fin(a.plusDI[i]) || !fin(a.minusDI[i]) || !fin(a.plusDI[i - 1]) || !fin(a.minusDI[i - 1])) continue
        if (a.plusDI[i] > a.minusDI[i] && a.plusDI[i - 1] <= a.minusDI[i - 1] && a.adx[i] > lv) dir[i] = 1
        else if (a.plusDI[i] < a.minusDI[i] && a.plusDI[i - 1] >= a.minusDI[i - 1] && a.adx[i] > lv) dir[i] = -1
      }
      break
    }
    case 'supertrend': {
      const st = supertrendFn(cx.high, cx.low, cx.close, Number(p.period), Number(p.mult))
      for (let i = 1; i < n; i++) {
        if (!fin(st.dir[i]) || !fin(st.dir[i - 1])) continue
        if (st.dir[i] > 0 && st.dir[i - 1] <= 0) dir[i] = 1
        else if (st.dir[i] < 0 && st.dir[i - 1] >= 0) dir[i] = -1
      }
      break
    }
    case 'chart': {
      dir.set(chartDirs(cx.candles, p.kind as ChartKind, p, cx.warm))
      break
    }
    case 'psar': {
      const sr = psarFn(cx.high, cx.low, Number(p.step), Number(p.max))
      for (let i = 1; i < n; i++) {
        if (!fin(sr[i]) || !fin(sr[i - 1])) continue
        if (cx.close[i] > sr[i] && cx.close[i - 1] <= sr[i - 1]) dir[i] = 1
        else if (cx.close[i] < sr[i] && cx.close[i - 1] >= sr[i - 1]) dir[i] = -1
      }
      break
    }
    case 'stochrsi': {
      const sr = stochRsiFn(cx.close, Number(p.rsiLen), Number(p.stochLen), 3, 3), os = Number(p.os), ob = 100 - os
      for (let i = 1; i < n; i++) {
        if (!fin(sr.k[i]) || !fin(sr.d[i]) || !fin(sr.k[i - 1]) || !fin(sr.d[i - 1])) continue
        if (sr.k[i] > sr.d[i] && sr.k[i - 1] <= sr.d[i - 1] && sr.k[i] < os + 20) dir[i] = 1
        else if (sr.k[i] < sr.d[i] && sr.k[i - 1] >= sr.d[i - 1] && sr.k[i] > ob - 20) dir[i] = -1
      }
      break
    }
    case 'smi': {
      const m = smiFn(cx.high, cx.low, cx.close, Number(p.len), 3, 3, 3), zn = Number(p.zone)
      for (let i = 1; i < n; i++) {
        if (!fin(m.smi[i]) || !fin(m.signal[i]) || !fin(m.smi[i - 1]) || !fin(m.signal[i - 1])) continue
        if (m.smi[i] > m.signal[i] && m.smi[i - 1] <= m.signal[i - 1] && m.smi[i] < -zn) dir[i] = 1
        else if (m.smi[i] < m.signal[i] && m.smi[i - 1] >= m.signal[i - 1] && m.smi[i] > zn) dir[i] = -1
      }
      break
    }
  }
  if (comp.mode === 'fade') for (let i = 0; i < n; i++) dir[i] = -dir[i] as -1 | 0 | 1
  return dir
}

// ---------------------------------------------------------------- search space
export type FuzzFamilyId = FuzzFamily | `lab:${string}` | `candle:${string}`
export interface SpaceOpts {
  families: FuzzFamily[]
  /** the pair's average true range - brick / box sizes of the chart-type family are multiples of it (family skipped without it) */
  unit?: number
  /** which chart kinds the chart-type family tries (ha, renko, range, linebreak, kagi, pf); empty / unset = all of them */
  chartKinds?: string[]
  /** thin the grid (1 = full, 2 = every 2nd value ...) */
  thin?: number
}
const FAST = [3, 5, 7, 9, 12, 14, 21]
const SLOW = [10, 14, 21, 30, 50, 100]
const PMA = [9, 14, 21, 50, 100]
export function generateComponents(o: SpaceOpts): Component[] {
  const out: Component[] = []
  const add = (family: FuzzFamily, label: string, params: Record<string, number | string>, mode: 'follow' | 'fade') => out.push({ id: `${family}|${JSON.stringify(params)}|${mode}`, family, label: `${label}${mode === 'fade' ? ' (fade)' : ''}`, params, mode })
  const thin = Math.max(1, Math.round(o.thin ?? 1))
  const pick = <T,>(a: T[]): T[] => (thin === 1 ? a : a.filter((_, i) => i % thin === 0))
  for (const fam of o.families) {
    for (const mode of ['follow', 'fade'] as const) {
      if (fam === 'macross') for (const type of MA_FUZZ_TYPES) for (const f of pick(FAST)) for (const s of pick(SLOW)) { if (f < s) add(fam, `${type.toUpperCase()} ${f}/${s} cross`, { type, fast: f, slow: s }, mode) }
      if (fam === 'pricema') { for (const type of MA_FUZZ_TYPES) for (const l of pick(PMA)) add(fam, `price x ${type.toUpperCase()} ${l}`, { type, len: l }, mode); for (const type of MA_FIXED_TYPES) add(fam, `price x ${type.toUpperCase()}`, { type, len: 4 }, mode) }
      if (fam === 'rsi') for (const period of pick([5, 7, 9, 14, 21])) for (const os of [20, 25, 30, 35]) for (const how of ['reentry', 'touch']) add(fam, `RSI ${period} ${how} ${os}/${100 - os}`, { period, os, how }, mode)
      if (fam === 'rsi') for (const period of pick([5, 7, 9, 14, 21])) add(fam, `RSI ${period} cross 50`, { period, os: 30, how: 'mid' }, mode)
      if (fam === 'stoch') for (const k of pick([5, 9, 14, 21])) for (const os of [15, 20, 25]) add(fam, `Stoch ${k} cross <${os}/>${100 - os}`, { k, os }, mode)
      if (fam === 'bb') for (const period of pick([10, 14, 20, 30])) for (const mult of [1.5, 2, 2.5]) for (const how of ['reentry', 'break']) add(fam, `BB ${period},${mult} ${how}`, { period, mult, how }, mode)
      if (fam === 'macd') for (const [fast, slow, signal] of [[12, 26, 9], [8, 17, 9], [5, 13, 5], [6, 19, 6], [19, 39, 9]]) add(fam, `MACD ${fast},${slow},${signal} cross`, { fast, slow, signal }, mode)
      if (fam === 'roc') for (const period of pick([3, 5, 9, 14, 21])) add(fam, `ROC ${period} cross 0`, { period }, mode)
      if (fam === 'zscore') for (const period of pick([10, 20, 30, 50])) for (const z of [1.5, 2, 2.5]) add(fam, `Z-score ${period} back inside +-${z}`, { period, z }, mode)
      if (fam === 'adx') for (const period of pick([10, 14, 20])) for (const level of [15, 20, 25]) add(fam, `ADX ${period} DI cross (ADX>${level})`, { period, level }, mode)
      if (fam === 'supertrend') for (const period of pick([7, 10, 14])) for (const mult of [2, 3, 4]) add(fam, `Supertrend ${period},${mult} flip`, { period, mult }, mode)
      if (fam === 'psar') for (const step of [0.01, 0.02, 0.03]) for (const max of [0.1, 0.2]) add(fam, `PSAR ${step},${max} flip`, { step, max }, mode)
      if (fam === 'stochrsi') for (const rsiLen of [7, 14]) for (const stochLen of [7, 14]) for (const os of [20, 30]) add(fam, `StochRSI ${rsiLen},${stochLen} cross <${os}/>${100 - os}`, { rsiLen, stochLen, os }, mode)
      if (fam === 'smi') for (const len of pick([5, 10, 14])) for (const zone of [20, 40]) add(fam, `SMI ${len} cross beyond +-${zone}`, { len, zone }, mode)
      if (fam === 'chart' && o.unit) for (const g of chartGrid(o.unit, thin)) if (!o.chartKinds?.length || o.chartKinds.includes(g.kind)) add(fam, g.label, { kind: g.kind, ...g.params }, mode)
      if (fam === 'fractal') for (const len of [2, 3, 4]) for (const how of ['reversal', 'break']) add(fam, `Fractal ${len} ${how}`, { len, how }, mode)
    }
  }
  return out
}

// ---------------------------------------------------------------- scoring
export interface FuzzOpts {
  /** minutes per bar of the candles (for reporting expiry in minutes) */
  barMinutes: number
  expiryBars: number[]
  payout: number
  trainFrac: number
  /** setups carried from train into the holdout */
  keep: number
  top: number
  minTrainTrades: number
  minHoldoutTrades: number
  /** components used to build combinations (best by train score) and the "recent" window in bars */
  comboFrom: number
  comboWindows: number[]
  maxCombos: number
  warmup: number
  /** the clock the day/session/time report is shown on, as hours from UTC (IQ Option shows UTC+1) */
  utcOffsetHours: number
}
export const DEFAULT_FUZZ: FuzzOpts = {
  barMinutes: 1, expiryBars: [1, 2, 3, 5], payout: 0.85, trainFrac: 0.6, keep: 150, top: 10,
  minTrainTrades: 30, minHoldoutTrades: 20, comboFrom: 24, comboWindows: [1, 3, 6], maxCombos: 2500, warmup: 120, utcOffsetHours: 0,
}

export interface SetupDef {
  /** one component = single idea; 2-3 = combination (first is the trigger, the rest must have fired the SAME way within `window` bars) */
  parts: Component[]
  window: number
  expiryBars: number
  /** only trade when the entry moment (close of the signal bar) falls in these UTC hours [from, to); wraps midnight when from > to */
  gate?: HourGate
}
export interface HourGate { from: number; to: number; label: string }
/** the trading sessions tried as a gate on every strong setup */
export const SESSION_GATES: HourGate[] = [
  { from: 0, to: 8, label: 'Asia 00-08' }, { from: 7, to: 16, label: 'London 07-16' }, { from: 12, to: 21, label: 'New York 12-21' }, { from: 12, to: 16, label: 'London/NY overlap 12-16' },
  { from: 0, to: 4, label: '00-04' }, { from: 4, to: 8, label: '04-08' }, { from: 8, to: 12, label: '08-12' }, { from: 16, to: 20, label: '16-20' }, { from: 20, to: 24, label: '20-24' },
]
export const gateOk = (h: number, g: HourGate) => (g.from <= g.to ? h >= g.from && h < g.to : h >= g.from || h < g.to)
/** zero the direction outside the gate; hour is read at the entry instant = close of the signal bar */
export function applyGate(dir: ArrayLike<number>, g: HourGate, candles: { time: number }[], barMinutes: number): Int8Array {
  const out = new Int8Array(dir.length)
  for (let i = 0; i < dir.length; i++) { if (!dir[i]) continue; const h = Math.floor((((candles[i].time + barMinutes * 60) % 86400) + 86400) % 86400 / 3600); if (gateOk(h, g)) out[i] = dir[i] }
  return out
}
interface Stat { trades: number; wins: number }
interface Eval { idx: number[]; dirs: Int8Array | number[]; train: Stat; test: Stat }

/** trade list of a direction array: skip signals while a trade is open (one at a time) */
function pickTrades(dir: ArrayLike<number>, lo: number, hi: number, expiry: number): number[] {
  const idx: number[] = []
  let busyUntil = -1
  for (let i = lo; i < hi; i++) {
    if (dir[i] === 0 || i <= busyUntil) continue
    idx.push(i)
    busyUntil = i + expiry - 1 // the trade is open through bar i+expiry-1 and settles at the close of i+expiry
  }
  return idx
}
function settleIdx(cx: Ctx, dir: ArrayLike<number>, idx: number[], expiry: number): boolean[] {
  return idx.map((i) => (cx.close[i + expiry] - cx.close[i]) * dir[i] > 0)
}

export function combineDir(parts: Computed[], window: number): Int8Array {
  const n = parts[0].dir.length
  if (parts.length === 1) return parts[0].dir
  const out = new Int8Array(n)
  for (let i = 0; i < n; i++) {
    const d = parts[0].dir[i]
    if (d === 0) continue
    let ok = true
    for (let k = 1; k < parts.length && ok; k++) {
      let hit = false
      for (let b = 0; b < window && i - b >= 0; b++) if (parts[k].dir[i - b] === d) { hit = true; break }
      if (!hit) ok = false
    }
    if (ok) out[i] = d
  }
  return out
}

// ---------------------------------------------------------------- report
// ---------------------------------------------------------------- when does it work? (weekday / session / time of day)
export interface WhenSlice { key: string; label: string; trades: number; wins: number; winRate: number | null; low95: number | null }
export interface WhenStats {
  utcOffsetHours: number
  byWeekday: WhenSlice[]
  bySession: WhenSlice[]
  /** 2-hour blocks of the clock */
  byBlock: WhenSlice[]
  /** best / worst slice that had at least `minSlice` trades (null when none did) */
  best: { weekday: WhenSlice | null; session: WhenSlice | null; block: WhenSlice | null }
  worst: { weekday: WhenSlice | null; session: WhenSlice | null; block: WhenSlice | null }
  minSlice: number
  note: string
}
const DAY_LABEL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const two = (n: number) => String(n).padStart(2, '0')
/** Splits one setup's trades by the weekday / session / 2-hour block of their ENTRY (the close of the signal bar), on the clock shifted by utcOffsetHours.
 * Sessions are the fixed UTC windows of strategies/timeslice.ts (a convention, not a measured property of the pair). DESCRIPTIVE and IN-SAMPLE: slicing one
 * result 7 + 5 + 12 ways is itself a multiple-comparison, so a slice that looks great needs its own out-of-sample check before you trade only then. */
export function whenStats(times: number[], wins: boolean[], barSec: number, utcOffsetHours = 0): WhenStats {
  const off = Math.round(utcOffsetHours * 3600)
  const mk = (n: number, label: (i: number) => string, key: (i: number) => string): { t: number; w: number; label: string; key: string }[] => Array.from({ length: n }, (_, i) => ({ t: 0, w: 0, label: label(i), key: key(i) }))
  const wd = mk(7, (i) => DAY_LABEL[i], (i) => String(i))
  const se = mk(SESSION_IDS.length, (i) => SESSION_LABEL[SESSION_IDS[i]], (i) => SESSION_IDS[i])
  const bl = mk(12, (i) => `${two(i * 2)}:00-${two(i * 2 + 2)}:00`, (i) => String(i * 2))
  times.forEach((t, k) => {
    const d = new Date((t + barSec + off) * 1000)
    const hour = d.getUTCHours()
    const add = (arr: { t: number; w: number }[], i: number) => { arr[i].t++; if (wins[k]) arr[i].w++ }
    add(wd, d.getUTCDay()); add(se, SESSION_IDS.indexOf(sessionOf(hour))); add(bl, Math.floor(hour / 2))
  })
  const fin2 = (a: { t: number; w: number; label: string; key: string }[]): WhenSlice[] => a.map((x) => ({ key: x.key, label: x.label, trades: x.t, wins: x.w, winRate: x.t ? x.w / x.t : null, low95: wilsonLowZ(x.w, x.t, 1.96) }))
  const byWeekday = fin2(wd), bySession = fin2(se), byBlock = fin2(bl)
  const minSlice = Math.max(8, Math.floor(times.length / 40))
  const pickBy = (a: WhenSlice[], hi: boolean): WhenSlice | null => {
    const ok = a.filter((x) => x.trades >= minSlice && x.winRate !== null)
    return ok.length ? ok.reduce((m, x) => (hi ? x.winRate! > m.winRate! : x.winRate! < m.winRate!) ? x : m) : null
  }
  return {
    utcOffsetHours, byWeekday, bySession, byBlock, minSlice,
    best: { weekday: pickBy(byWeekday, true), session: pickBy(bySession, true), block: pickBy(byBlock, true) },
    worst: { weekday: pickBy(byWeekday, false), session: pickBy(bySession, false), block: pickBy(byBlock, false) },
    note: `Judged on the entry time (close of the signal bar) on a UTC${utcOffsetHours >= 0 ? '+' : ''}${utcOffsetHours} clock. Only slices with at least ${minSlice} trades are ranked. Descriptive and in-sample: slicing the same trades many ways finds a "best" slice by chance too, so confirm it on fresh data before trading only that window.`,
  }
}

export interface SetupReport {
  rank: number
  title: string
  parts: { label: string; family: string; params: Record<string, number | string>; mode: string }[]
  window: number
  expiryBars: number
  expiryMin: number
  verdict: 'survives' | 'borderline' | 'does-not-survive'
  verdictWhy: string
  train: { trades: number; winRate: number | null; low95: number | null }
  holdout: { trades: number; winRate: number | null; low95: number | null; lowDeflated: number | null; folds: (number | null)[] }
  /** the same fixed setup judged on equal consecutive time slices of the whole history (no refit): does it hold through time, not just on one holdout */
  walk?: { slices: { trades: number; winRate: number | null; held: boolean | null }[]; held: number; of: number; consistent: boolean }
  /** holdout lower bound widened for EVERY setup tried on the training slice (stricter than the carried-K widening) */
  lowAllTrials?: number | null
  /** nearby settings (each period / level nudged up and down): how many of them still beat breakeven on the whole history */
  /** money view at the real payout, 1 unit staked per trade, one trade at a time */
  risk?: { maxDrawdown: number; profitFactor: number | null; longestWinStreak: number; endingUnits: number; worstDayUnits: number | null; breakevenWinRate: number }
  /** filled by the plugin after a multi-pair run: on how many of the searched pairs the same setup also cleared breakeven on its holdout */
  crossPair?: { pairs: number; of: number; assets: string[] }
  stability?: { neighbours: number; held: number; plateau: boolean; note: string } | null
  all: { trades: number; wins: number; winRate: number | null; expectancy: number | null; netPnlPer1: number | null }
  calls: { trades: number; winRate: number | null }
  puts: { trades: number; winRate: number | null }
  maxLosingStreak: number
  tradesPerDay: number | null
  bestHourUtc: { hour: number; trades: number; winRate: number } | null
  worstHourUtc: { hour: number; trades: number; winRate: number } | null
  when: WhenStats
  luckBaseline: { trials: number; expectedBestWinRate: number; note: string }
  breakeven: number
  msl: string
  /** the same setup as a high-level, configurable script (inputs for every period / level / MA type / window, named indicators, time filter); null for generic Indicator Lab setups */
  structured?: TunedScript | null
  verifiedWithMsl: { mslTrades: number; nativeTrades: number; mslWinRate: number | null; nativeWinRate: number | null; match: boolean } | null
  entryNote: string
}
export interface FuzzResult {
  ok: boolean
  error?: string
  bars: number
  trainBars: number
  holdoutBars: number
  trialsTrain: number
  trialsHoldout: number
  zDeflated: number
  breakeven: number
  components: number
  combos: number
  top: SetupReport[]
  /** the best setup for each market regime (uptrend / downtrend / ranging / noise), re-ranked from the same candidates */
  regime?: RegimeSection
  /** Indicator Lab indicators that were selected but could not be fuzzed, with the reason (e.g. repaints) */
  labSkipped?: { id: string; name: string; why: string }[]
  note: string
}

// ---------------------------------------------------------------- MSL export (so a result can be pasted straight into MSL)
function sma0(x: string): string { return x }
/** MSL boolean expression: the component's CALL / PUT event on the bar `off` bars before the latest closed bar */
export function mslEvent(comp: Component, off: number, tag = 'lb0'): { call: string; put: string } {
  const a = (name: string, o: number) => `${name}[-${1 + off + o}]`
  const p = comp.params
  let call = 'false', put = 'false'
  switch (comp.family) {
    case 'macross': {
      const f = `ind.ma("${p.type}", ${p.fast})`, s = `ind.ma("${p.type}", ${p.slow})`
      call = `${f}[-${1 + off}] > ${s}[-${1 + off}] and ${f}[-${2 + off}] <= ${s}[-${2 + off}]`
      put = `${f}[-${1 + off}] < ${s}[-${1 + off}] and ${f}[-${2 + off}] >= ${s}[-${2 + off}]`
      break
    }
    case 'pricema': {
      const m = `ind.ma("${p.type}", ${p.len})`
      call = `ohlc(-${1 + off}).c > ${m}[-${1 + off}] and ohlc(-${2 + off}).c <= ${m}[-${2 + off}]`
      put = `ohlc(-${1 + off}).c < ${m}[-${1 + off}] and ohlc(-${2 + off}).c >= ${m}[-${2 + off}]`
      break
    }
    case 'rsi': {
      const r = `ind.rsi(${p.period})`, os = Number(p.os), ob = 100 - os, r0 = `${r}[-${1 + off}]`, r1 = `${r}[-${2 + off}]`
      if (p.how === 'reentry') { call = `${r0} > ${os} and ${r1} <= ${os}`; put = `${r0} < ${ob} and ${r1} >= ${ob}` }
      else if (p.how === 'touch') { call = `${r0} < ${os} and ${r1} >= ${os}`; put = `${r0} > ${ob} and ${r1} <= ${ob}` }
      else { call = `${r0} > 50 and ${r1} <= 50`; put = `${r0} < 50 and ${r1} >= 50` }
      break
    }
    case 'stoch': {
      const st = `ind.stoch(${p.k}, 3, 3)`, os = Number(p.os), ob = 100 - os
      call = `${st}.k[-${1 + off}] > ${st}.d[-${1 + off}] and ${st}.k[-${2 + off}] <= ${st}.d[-${2 + off}] and ${st}.k[-${1 + off}] < ${os + 20}`
      put = `${st}.k[-${1 + off}] < ${st}.d[-${1 + off}] and ${st}.k[-${2 + off}] >= ${st}.d[-${2 + off}] and ${st}.k[-${1 + off}] > ${ob - 20}`
      break
    }
    case 'bb': {
      const b = `ind.bb(${p.period}, ${p.mult})`, c0 = `ohlc(-${1 + off}).c`, c1 = `ohlc(-${2 + off}).c`
      if (p.how === 'reentry') { call = `${c0} > ${b}.lower[-${1 + off}] and ${c1} <= ${b}.lower[-${2 + off}]`; put = `${c0} < ${b}.upper[-${1 + off}] and ${c1} >= ${b}.upper[-${2 + off}]` }
      else { call = `${c0} > ${b}.upper[-${1 + off}] and ${c1} <= ${b}.upper[-${2 + off}]`; put = `${c0} < ${b}.lower[-${1 + off}] and ${c1} >= ${b}.lower[-${2 + off}]` }
      break
    }
    case 'macd': {
      const m = `ind.macd(${p.fast}, ${p.slow}, ${p.signal})`
      call = `${m}.macd[-${1 + off}] > ${m}.signal[-${1 + off}] and ${m}.macd[-${2 + off}] <= ${m}.signal[-${2 + off}]`
      put = `${m}.macd[-${1 + off}] < ${m}.signal[-${1 + off}] and ${m}.macd[-${2 + off}] >= ${m}.signal[-${2 + off}]`
      break
    }
    case 'roc': {
      const r = `ind.roc(${p.period})`
      call = `${r}[-${1 + off}] > 0 and ${r}[-${2 + off}] <= 0`
      put = `${r}[-${1 + off}] < 0 and ${r}[-${2 + off}] >= 0`
      break
    }
    case 'zscore': {
      const z = `ind.zscore(${p.period})`, t = Number(p.z)
      call = `${z}[-${1 + off}] > ${-t} and ${z}[-${2 + off}] <= ${-t}`
      put = `${z}[-${1 + off}] < ${t} and ${z}[-${2 + off}] >= ${t}`
      break
    }
    case 'adx': {
      const a = `ind.adx(${p.period})`, lv = Number(p.level)
      call = `${a}.plusDI[-${1 + off}] > ${a}.minusDI[-${1 + off}] and ${a}.plusDI[-${2 + off}] <= ${a}.minusDI[-${2 + off}] and ${a}.adx[-${1 + off}] > ${lv}`
      put = `${a}.plusDI[-${1 + off}] < ${a}.minusDI[-${1 + off}] and ${a}.plusDI[-${2 + off}] >= ${a}.minusDI[-${2 + off}] and ${a}.adx[-${1 + off}] > ${lv}`
      break
    }
    case 'supertrend': {
      const st = `ind.supertrend(${p.mult}, ${p.period})` // MSL takes (multiplier, length)
      call = `${st}.dir[-${1 + off}] > 0 and ${st}.dir[-${2 + off}] <= 0`
      put = `${st}.dir[-${1 + off}] < 0 and ${st}.dir[-${2 + off}] >= 0`
      break
    }
    case 'psar': {
      const sr = `ind.psar(${p.step}, ${p.max})`
      call = `ohlc(-${1 + off}).c > ${sr}[-${1 + off}] and ohlc(-${2 + off}).c <= ${sr}[-${2 + off}]`
      put = `ohlc(-${1 + off}).c < ${sr}[-${1 + off}] and ohlc(-${2 + off}).c >= ${sr}[-${2 + off}]`
      break
    }
    case 'stochrsi': {
      const sr = `ind.stochrsi(${p.rsiLen}, ${p.stochLen}, 3, 3)`, os = Number(p.os), ob = 100 - os
      call = `${sr}.k[-${1 + off}] > ${sr}.d[-${1 + off}] and ${sr}.k[-${2 + off}] <= ${sr}.d[-${2 + off}] and ${sr}.k[-${1 + off}] < ${os + 20}`
      put = `${sr}.k[-${1 + off}] < ${sr}.d[-${1 + off}] and ${sr}.k[-${2 + off}] >= ${sr}.d[-${2 + off}] and ${sr}.k[-${1 + off}] > ${ob - 20}`
      break
    }
    case 'smi': {
      const m = `ind.smi(${p.len}, 3, 3, 3)`, zn = Number(p.zone)
      call = `${m}.smi[-${1 + off}] > ${m}.signal[-${1 + off}] and ${m}.smi[-${2 + off}] <= ${m}.signal[-${2 + off}] and ${m}.smi[-${1 + off}] < ${-zn}`
      put = `${m}.smi[-${1 + off}] < ${m}.signal[-${1 + off}] and ${m}.smi[-${2 + off}] >= ${m}.signal[-${2 + off}] and ${m}.smi[-${1 + off}] > ${zn}`
      break
    }
    case 'chart': {
      if (off !== 0) break // no look-back form: never a follower
      const m = chartMsl(p.kind as ChartKind, p, 'ct', true)
      call = m.call; put = m.put
      break
    }
    case 'candle': {
      // the app's own pattern list (pat.*): newest hit of the pattern sits `off` bars back, with the direction of that pattern
      const L = `${off + 1}`
      call = `pat.age("${p.name}", ${L}) == ${off} and pat.dir("${p.name}", ${L}) == 1`
      put = `pat.age("${p.name}", ${L}) == ${off} and pat.dir("${p.name}", ${L}) == -1`
      break
    }
    case 'lab': {
      // generic Indicator Lab indicator: read through ind.builtin() (its `let` lines come from exportMsl, one per part)
      const m = labMslCore(p, tag, (n) => `-${n + off}`, (n) => `ohlc(-${n + off}).c`)
      if (m) { call = m.call; put = m.put }
      break
    }
    case 'fractal': {
      // only the reversal form has a compact closed expression; 'break' needs the running last-fractal level (not exportable as one line)
      const L = Number(p.len), j = L + off // the pivot bar is L bars before the signal bar
      const lowAt = (k: number) => `ohlc(-${1 + k}).l`, highAt = (k: number) => `ohlc(-${1 + k}).h`
      const lows: string[] = [], highs: string[] = []
      for (let k = 1; k <= L; k++) {
        lows.push(`${lowAt(j)} < ${lowAt(j + k)} and ${lowAt(j)} < ${lowAt(j - k)}`)
        highs.push(`${highAt(j)} > ${highAt(j + k)} and ${highAt(j)} > ${highAt(j - k)}`)
      }
      if (p.how === 'reversal') { call = `(${lows.join(' and ')}) and not (${highs.join(' and ')})`; put = `(${highs.join(' and ')}) and not (${lows.join(' and ')})` }
      else { call = 'false'; put = 'false' }
      break
    }
  }
  void a; void sma0
  if (comp.mode === 'fade') return { call: put, put: call }
  return { call, put }
}
export function exportMsl(setup: SetupDef, title: string, barMinutes = 1): string {
  const [first, ...rest] = setup.parts
  const tagOf = (c: Component) => `lb${setup.parts.indexOf(c)}`
  const ev0 = mslEvent(first, 0, tagOf(first))
  const within = (c: Component, side: 'call' | 'put') => {
    const terms: string[] = []
    for (let b = 0; b < setup.window; b++) terms.push(`(${mslEvent(c, b, tagOf(c))[side]})`)
    return terms.join(' or ')
  }
  const gateTerm = setup.gate ? [setup.gate.from <= setup.gate.to ? `(clock.hour() >= ${setup.gate.from} and clock.hour() < ${setup.gate.to})` : `(clock.hour() >= ${setup.gate.from} or clock.hour() < ${setup.gate.to})`] : []
  const callTerms = [`(${ev0.call})`, ...rest.map((c) => `(${within(c, 'call')})`), ...gateTerm]
  const putTerms = [`(${ev0.put})`, ...rest.map((c) => `(${within(c, 'put')})`), ...gateTerm]
  const pre = first.family === 'chart' ? (() => { const m = chartMsl(first.params.kind as ChartKind, first.params, 'ct', true); return [...m.configs, ...m.lets] })() : []
  setup.parts.forEach((c) => { if (c.family === 'lab') { const m = labMslCore(c.params, tagOf(c), (n) => `-${n}`, (n) => `ohlc(-${n}).c`); if (m) pre.push(...m.lets) } })
  return [
    `# Fuzz Lab setup: ${title}`,
    `# expiry ${setup.expiryBars} bar(s) = ${setup.expiryBars * barMinutes} min (set by the expiry line below)`,
    ...pre,
    `call when ${callTerms.join(' and ')}`,
    `put when ${putTerms.join(' and ')}`,
    'confidence = 60',
    `expiry = ${Math.max(1, Math.round(setup.expiryBars * barMinutes))}`,
  ].join('\n')
}

// ---------------------------------------------------------------- the search
export const pct = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`)
function winStat(cx: Ctx, dir: ArrayLike<number>, lo: number, hi: number, e: number): { idx: number[]; st: Stat } {
  const idx = pickTrades(dir, lo, hi, e)
  let wins = 0
  for (const i of idx) if ((cx.close[i + e] - cx.close[i]) * dir[i] > 0) wins++
  return { idx, st: { trades: idx.length, wins } }
}
export const jaccard = (a: number[], b: number[]): number => {
  if (!a.length || !b.length) return 0
  const sb = new Set(b); let inter = 0
  for (const x of a) if (sb.has(x)) inter++
  return inter / (a.length + b.length - inter)
}

export interface FuzzProgress { phase: string; done: number; total: number }


/** nudge every numeric parameter of a component up and down; returns the variants (labels are for the report only) */
function nudgeComponent(c: Component): Component[] {
  const out: Component[] = []
  const bump = (v: number, f: number) => { const x = v * f; const r = Number.isInteger(v) ? Math.round(x) : Math.round(x * 1e4) / 1e4; return r === v ? (Number.isInteger(v) ? v + (f > 1 ? 1 : -1) : x) : r }
  const mk = (params: Record<string, number | string>, tag: string): Component => ({ ...c, id: `${c.id}~${tag}`, params })
  for (const [k, v] of Object.entries(c.params)) {
    if (typeof v === 'number' && Number.isFinite(v) && v !== 0 && !/^(off|age|n_?bars|window)$/i.test(k)) {
      for (const f of [0.8, 1.25]) { const nv = bump(v, f); if (nv !== v && nv > 0 === v > 0 && (!Number.isInteger(v) || nv >= 1)) out.push(mk({ ...c.params, [k]: nv }, `${k}${f}`)) }
    } else if (k === 'vp' && typeof v === 'string') {
      try {
        const vp = JSON.parse(v) as Record<string, unknown>
        for (const [pk, pv] of Object.entries(vp)) if (typeof pv === 'number' && pv > 0) for (const f of [0.8, 1.25]) { const nv = bump(pv, f); if (nv !== pv && (!Number.isInteger(pv) || nv >= 2)) out.push(mk({ ...c.params, vp: JSON.stringify({ ...vp, [pk]: nv }) }, `vp${pk}${f}`)) }
      } catch { /* not json */ }
    }
  }
  return out.slice(0, 8)
}
export async function runFuzz(
  candles: Candle[],
  o: Partial<FuzzOpts> & { families?: FuzzFamilyId[]; thin?: number; verify?: boolean; regimeSearch?: boolean; regimeBudgetMs?: number; chartKinds?: string[]; depth?: number; scenarios?: string[]; searchMode?: 'both' | 'singles' | 'combos'; triggerFamilies?: string[]; sessionGates?: boolean; evolve?: boolean },
  hooks: { yieldNow?: () => Promise<void>; cancelled?: () => boolean; progress?: (p: FuzzProgress) => void } = {},
): Promise<FuzzResult> {
  const opt: FuzzOpts = { ...DEFAULT_FUZZ, ...o }
  const famAll: FuzzFamilyId[] = o.families?.length ? o.families : ALL_FAMILIES
  const families = famAll.filter((f): f is FuzzFamily => !f.startsWith('lab:') && !f.startsWith('candle:'))
  const candleSel = famAll.filter((f) => f.startsWith('candle:')).map((f) => f.slice(7))
  const candleNames = candleSel.includes('*') ? CANDLE_ONLY_NAMES : CANDLE_ONLY_NAMES.filter((n) => candleSel.includes(n))
  const labIds = famAll.filter((f) => f.startsWith('lab:')).map((f) => f.slice(4))
  const n = candles.length
  const maxE = Math.max(...opt.expiryBars)
  const be = 1 / (1 + opt.payout)
  const empty = (error: string): FuzzResult => ({ ok: false, error, bars: n, trainBars: 0, holdoutBars: 0, trialsTrain: 0, trialsHoldout: 0, zDeflated: 0, breakeven: be, components: 0, combos: 0, top: [], note: '' })
  if (n < opt.warmup + maxE + 300) return empty(`need at least ${opt.warmup + maxE + 300} closed bars for a meaningful train/holdout split, got ${n}`)
  const yieldNow = hooks.yieldNow ?? (async () => {})
  const cancelled = hooks.cancelled ?? (() => false)
  const prog = hooks.progress ?? (() => {})

  const cx = mkCtx(candles)
  const lo = opt.warmup, hi = n - maxE, split = lo + Math.floor((hi - lo) * opt.trainFrac)
  cx.warm = opt.warmup
  const comps = generateComponents({ families, thin: o.thin, unit: families.includes('chart') ? trUnit(candles) : undefined, chartKinds: o.chartKinds })
  const labSkipped: { id: string; name: string; why: string }[] = []
  for (let li = 0; li < labIds.length; li++) {
    if (cancelled()) return empty('cancelled')
    if (li % 3 === 0) { prog({ phase: 'preparing indicator lab indicators', done: li, total: labIds.length }); await yieldNow() }
    const pr = labPrepare(candles, labIds[li], cx.lab, 2500, { depth: o.depth, scenarios: o.scenarios })
    if (!pr.ok) { labSkipped.push({ id: pr.id, name: pr.name, why: pr.why ?? 'unusable' }); continue }
    for (const vp of pr.variants) for (const r of pr.rules) for (const mode of ['follow', 'fade'] as const) {
      const params = { ind: pr.id, vp: JSON.stringify(vp), rule: r.rule, rp: JSON.stringify(r.params) }
      const vtxt = Object.keys(vp).length ? ` (${Object.entries(vp).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''
      comps.push({ id: `lab|${JSON.stringify(params)}|${mode}`, family: 'lab', label: `${pr.name}${vtxt}: ${r.label}${mode === 'fade' ? ' (fade)' : ''}`, params, mode })
    }
  }
  if (candleNames.length) {
    prog({ phase: 'reading candle patterns', done: 0, total: 1 }); await yieldNow()
    cx.pat = candlePatternDirs(candles)
    for (const nm of candleNames) {
      const a = cx.pat.get(nm)
      if (!a) continue
      let fires = 0; for (let i = lo; i < hi; i++) if (a[i]) fires++
      if (fires < opt.minTrainTrades) continue
      for (const mode of ['follow', 'fade'] as const) comps.push({ id: `candle|${nm}|${mode}`, family: 'candle', label: `Candle pattern: ${nm}${mode === 'fade' ? ' (fade)' : ''}`, params: { name: nm }, mode })
    }
  }
  const dirs = new Map<string, Int8Array>()
  const trainStat = (dir: ArrayLike<number>, e: number) => winStat(cx, dir, lo, split, e)

  /** a confirmation-state component (e.g. RSI above 50): never traded alone, only used as an extra condition inside a combination */
  const isFilter = (c: Component) => c.family === 'lab' && isFilterRule(String(c.params.rule))
  interface Cand { def: SetupDef; dir: ArrayLike<number>; train: Stat; low: number }
  const cands: Cand[] = []
  let trialsTrain = 0
  const consider = (def: SetupDef, dir: ArrayLike<number>) => {
    const { st } = trainStat(dir, def.expiryBars)
    trialsTrain++
    if (st.trades < opt.minTrainTrades) return
    cands.push({ def, dir, train: st, low: wilsonLowZ(st.wins, st.trades, 1.96) ?? -1 })
  }

  prog({ phase: 'single indicators', done: 0, total: comps.length })
  for (let ci = 0; ci < comps.length; ci++) {
    if (cancelled()) return empty('cancelled')
    const c = comps[ci]
    const d = computeDir(cx, c)
    dirs.set(c.id, d)
    if (!isFilter(c)) for (const e of opt.expiryBars) consider({ parts: [c], window: 1, expiryBars: e }, d)
    if (ci % 25 === 0) { prog({ phase: 'single indicators', done: ci, total: comps.length }); await yieldNow() }
  }

  // combination search: seed from the best single components (one per component, its best expiry)
  const bestPerComp = new Map<string, Cand>()
  for (const c of cands) if (c.def.parts.length === 1) { const id = c.def.parts[0].id; const b = bestPerComp.get(id); if (!b || c.low > b.low) bestPerComp.set(id, c) }
  // a combination must join DIFFERENT indicators: seeds are taken round-robin over the sources (best of each first), so they are not 18 settings of one indicator
  const srcKey = (c: Component) => (c.family === 'lab' ? `lab:${c.params.ind}` : c.family === 'candle' ? `candle:${c.params.name}` : c.family)
  const diverse = (list: Cand[], n: number): Component[] => {
    const by = new Map<string, Cand[]>()
    for (const c of [...list].sort((a, b) => b.low - a.low)) { const k = srcKey(c.def.parts[0]); const a = by.get(k) ?? []; a.push(c); by.set(k, a) }
    const out: Component[] = []
    for (let round = 0; out.length < n; round++) {
      let any = false
      for (const a of [...by.values()].sort((x, y) => y[0].low - x[0].low)) { if (round < a.length && out.length < n) { out.push(a[round].def.parts[0]); any = true } }
      if (!any) break
    }
    return out
  }
  const seeds = diverse([...bestPerComp.values()], opt.comboFrom)
  const searchMode = o.searchMode === 'singles' || o.searchMode === 'combos' ? o.searchMode : 'both'
  // optional: only these families may be a combination's TRIGGER (first part); followers can be any family
  const trigFam = new Set((o.triggerFamilies ?? []).map(String))
  const trigSeeds = trigFam.size ? diverse([...bestPerComp.values()].filter((c) => trigFam.has(c.def.parts[0].family)), opt.comboFrom) : seeds
  const comboDefs: { parts: Component[]; w: number }[] = []
  if (searchMode !== 'singles') for (const a of trigSeeds) for (const b of seeds) {
    if (a.id === b.id || srcKey(a) === srcKey(b) || b.family === 'chart') continue // a chart-type signal can only be the trigger (its MSL form has no look-back)
    for (const w of opt.comboWindows) comboDefs.push({ parts: [a, b], w })
  }
  const tri = diverse([...bestPerComp.values()], 8)
  if (searchMode !== 'singles') for (const a of trigSeeds.slice(0, 8)) for (const b of tri) for (const c of tri) {
    if (a.id === b.id || a.id === c.id || b.id >= c.id || srcKey(a) === srcKey(b) || srcKey(a) === srcKey(c) || srcKey(b) === srcKey(c) || b.family === 'chart' || c.family === 'chart') continue
    for (const w of opt.comboWindows) comboDefs.push({ parts: [a, b, c], w })
  }
  // confirmation states: a trigger plus an indicator that must be in the right state (same direction) at that moment or within the window - the way people stack indicators
  const filterComps = comps.filter(isFilter)
  if (searchMode !== 'singles' && filterComps.length) {
    const trigPool = [...bestPerComp.values()].filter((c) => !trigFam.size || trigFam.has(c.def.parts[0].family)).sort((a, b) => b.low - a.low)
    const trig = diverse(trigPool, Math.min(opt.comboFrom, 14))
    for (const a of trig) for (const f of filterComps) {
      if (srcKey(a) === srcKey(f)) continue
      for (const w of [1, 3]) comboDefs.push({ parts: [a, f], w })
    }
  }
  // too few different-indicator pairs (e.g. only one indicator picked): also pair different SETTINGS of the same indicator, so a search never ends empty
  if (searchMode !== 'singles' && comboDefs.length < 300) {
    const pool = [...bestPerComp.values()].sort((a, b) => b.low - a.low).map((c) => c.def.parts[0]).filter((c) => !isFilter(c)).slice(0, 40)
    for (const a of pool) {
      if (trigFam.size && !trigFam.has(a.family)) continue
      for (const b of pool) {
        if (a.id === b.id || srcKey(a) !== srcKey(b) || b.family === 'chart') continue
        for (const w of opt.comboWindows) comboDefs.push({ parts: [a, b], w })
      }
    }
  }
  // spread the cap evenly instead of cutting the tail
  const stride = Math.max(1, Math.ceil(comboDefs.length / opt.maxCombos))
  const chosen = comboDefs.filter((_, i) => i % stride === 0).slice(0, opt.maxCombos)
  prog({ phase: 'combinations', done: 0, total: chosen.length })
  let combos = 0
  for (let i = 0; i < chosen.length; i++) {
    if (cancelled()) return empty('cancelled')
    const { parts, w } = chosen[i]
    const d = combineDir(parts.map((p) => ({ dir: dirs.get(p.id)! })), w)
    combos++
    for (const e of opt.expiryBars) consider({ parts, window: w, expiryBars: e }, d)
    if (i % 40 === 0) { prog({ phase: 'combinations', done: i, total: chosen.length }); await yieldNow() }
  }
  // evolution: breed new setups from the best ones - nudge a setting, swap a follower, add a 3rd/4th confirming indicator, change the window or expiry. Children are judged on TRAINING only and every one counts as a trial.
  if (o.evolve !== false && cands.length >= 6 && searchMode !== 'singles') {
    let rs = 987654321
    const rnd = () => (rs = (rs * 1664525 + 1013904223) % 4294967296) / 4294967296
    const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]
    const known = new Set(cands.map((c) => `${c.def.parts.map((p) => p.id).join('&')}|${c.def.window}|${c.def.expiryBars}|${c.def.gate?.label ?? ''}`))
    const pool = [...bestPerComp.values()].map((c) => c.def.parts[0]).filter((c) => !isFilter(c) && c.family !== 'chart')
    const t0 = Date.now()
    const gens = 4, kids = 90
    for (let g = 0; g < gens && Date.now() - t0 < 25_000; g++) {
      prog({ phase: `evolving setups (generation ${g + 1} of ${gens})`, done: g, total: gens }); await yieldNow()
      if (cancelled()) return empty('cancelled')
      const parents = [...cands].sort((a, b) => b.low - a.low).slice(0, 30)
      for (let k = 0; k < kids; k++) {
        const par = pick(parents)
        let parts = [...par.def.parts], window = par.def.window, expiryBars = par.def.expiryBars
        const m = rnd()
        try {
          if (m < 0.35) { // nudge one part's setting
            const i = Math.floor(rnd() * parts.length); const nb = nudgeComponent(parts[i]); if (!nb.length) continue
            const c = pick(nb); if (!dirs.has(c.id)) dirs.set(c.id, computeDir(cx, c)); parts[i] = c
          } else if (m < 0.55 && parts.length > 1) { // swap a follower for another indicator
            const i = 1 + Math.floor(rnd() * (parts.length - 1)); const c = pick(pool)
            if (parts.some((q, qi) => qi !== i && srcKey(q) === srcKey(c))) continue
            parts[i] = c
          } else if (m < 0.8 && parts.length < 4) { // add a confirming indicator
            const c = pick(pool); if (parts.some((q) => srcKey(q) === srcKey(c))) continue
            parts = [...parts, c]
          } else if (m < 0.9) window = pick(opt.comboWindows)
          else expiryBars = pick(opt.expiryBars)
        } catch { continue }
        const key = `${parts.map((p) => p.id).join('&')}|${window}|${expiryBars}|${par.def.gate?.label ?? ''}`
        if (known.has(key)) continue
        known.add(key)
        let d: ArrayLike<number> = combineDir(parts.map((p) => ({ dir: dirs.get(p.id)! })), window)
        if (par.def.gate) d = applyGate(d, par.def.gate, candles, opt.barMinutes)
        trialsTrain++
        const { st } = trainStat(d, expiryBars)
        if (st.trades < opt.minTrainTrades) continue
        cands.push({ def: { parts, window, expiryBars, ...(par.def.gate ? { gate: par.def.gate } : {}) }, dir: d, train: st, low: wilsonLowZ(st.wins, st.trades, 1.96) ?? -1 })
      }
    }
  }
  // session gates: the strongest setups (by training) re-tried inside each trading session / 4-hour block. Every one counts as a trial, so the luck correction grows with them.
  if (o.sessionGates !== false) {
    prog({ phase: 'session gates', done: 0, total: 1 }); await yieldNow()
    const base = [...cands].sort((a, b) => b.low - a.low).slice(0, 40)
    for (const b of base) for (const g of SESSION_GATES) {
      const gd = applyGate(b.dir, g, candles, opt.barMinutes)
      const { st } = trainStat(gd, b.def.expiryBars)
      trialsTrain++
      if (st.trades < Math.max(10, Math.floor(opt.minTrainTrades * 0.6))) continue
      cands.push({ def: { ...b.def, gate: g }, dir: gd, train: st, low: wilsonLowZ(st.wins, st.trades, 1.96) ?? -1 })
    }
  }
  const nSingles = cands.filter((c) => c.def.parts.length === 1).length
  if (searchMode === 'combos') for (let i = cands.length - 1; i >= 0; i--) if (cands[i].def.parts.length < 2) cands.splice(i, 1)
  if (!cands.length) return empty(searchMode === 'combos' ? `no combination produced enough trades on the training slice (${comps.length} indicator settings tried, ${nSingles} had enough training trades on their own, ${combos} pairs built) - pick more indicators, allow more trigger families, or use a longer history` : 'no setup produced enough trades on the training slice - try a longer history or a lower timeframe')

  // carry the best K of the TRAIN ranking into the holdout
  cands.sort((a, b) => b.low - a.low || b.train.trades - a.train.trades)
  const K = Math.min(opt.keep, cands.length)
  // 'both': keep half the holdout slots for combinations, otherwise a single indicator (more trades, so a tighter lower bound) crowds every combination out
  let carried = cands.slice(0, K)
  if (searchMode === 'both') {
    const multi = cands.filter((c) => c.def.parts.length > 1), single = cands.filter((c) => c.def.parts.length === 1)
    const nm = Math.min(multi.length, Math.ceil(K / 2)), ns = Math.min(single.length, K - nm)
    const rest = K - nm - ns
    carried = [...multi.slice(0, nm + Math.max(0, rest)), ...single.slice(0, ns)].sort((a, b) => b.low - a.low || b.train.trades - a.train.trades)
  }
  const carriedCombos = carried.filter((c) => c.def.parts.length > 1).length
  const zDef = normInv(1 - 0.05 / Math.max(1, K))
  prog({ phase: 'holdout', done: 0, total: K })
  interface Scored { c: Cand; hold: Stat; folds: (number | null)[]; score: number; fullIdx: number[] }
  const scored: Scored[] = []
  const mid = split + Math.floor((hi - split) / 2)
  for (const c of carried) {
    const h = winStat(cx, c.dir, split, hi, c.def.expiryBars)
    const f1 = winStat(cx, c.dir, split, mid, c.def.expiryBars).st
    const f2 = winStat(cx, c.dir, mid, hi, c.def.expiryBars).st
    const fr = (s: Stat) => (s.trades >= 5 ? s.wins / s.trades : null)
    const low = h.st.trades >= opt.minHoldoutTrades ? wilsonLowZ(h.st.wins, h.st.trades, zDef) ?? -1 : -1
    scored.push({ c, hold: h.st, folds: [fr(f1), fr(f2)], score: low, fullIdx: pickTrades(c.dir, lo, hi, c.def.expiryBars) })
  }
  await yieldNow()
  scored.sort((a, b) => b.score - a.score || (b.hold.wins / Math.max(1, b.hold.trades)) - (a.hold.wins / Math.max(1, a.hold.trades)))

  // collapse near-duplicates, keep the top N distinct ideas
  const picked: Scored[] = []
  for (const s of scored) {
    if (picked.length >= opt.top) break
    if (picked.some((p) => p.c.def.expiryBars === s.c.def.expiryBars && jaccard(p.fullIdx, s.fullIdx) >= 0.6)) continue
    picked.push(s)
  }

  const meanTrainTrades = cands.reduce((a, c) => a + c.train.trades, 0) / cands.length
  const luckBest = 0.5 + normInv(1 - 1 / Math.max(2, trialsTrain)) * Math.sqrt(0.25 / Math.max(1, meanTrainTrades))
  const spanDays = ((candles[hi].time - candles[lo].time) / 86400) || null

  const top: SetupReport[] = []
  for (let r = 0; r < picked.length; r++) {
    const s = picked[r]
    const def = s.c.def
    const e = def.expiryBars
    const idx = s.fullIdx
    const res = idx.map((i) => (cx.close[i + e] - cx.close[i]) * (s.c.dir[i] as number) > 0)
    const wins = res.filter(Boolean).length
    const wr = idx.length ? wins / idx.length : null
    const calls = idx.filter((i) => s.c.dir[i] === 1), puts = idx.filter((i) => s.c.dir[i] === -1)
    const side = (a: number[]) => ({ trades: a.length, winRate: a.length ? a.filter((i) => (cx.close[i + e] - cx.close[i]) * (s.c.dir[i] as number) > 0).length / a.length : null })
    let streak = 0, maxStreak = 0
    for (const w of res) { if (w) streak = 0; else { streak++; maxStreak = Math.max(maxStreak, streak) } }
    const byHour = new Map<number, { t: number; w: number }>()
    idx.forEach((i, k) => { const h = new Date(candles[i].time * 1000).getUTCHours(); const b = byHour.get(h) ?? { t: 0, w: 0 }; b.t++; if (res[k]) b.w++; byHour.set(h, b) })
    const hours = [...byHour.entries()].filter(([, b]) => b.t >= 10).map(([hour, b]) => ({ hour, trades: b.t, winRate: b.w / b.t }))
    const best = hours.length ? hours.reduce((a, b) => (b.winRate > a.winRate ? b : a)) : null
    const worst = hours.length ? hours.reduce((a, b) => (b.winRate < a.winRate ? b : a)) : null
    const hw = s.hold.trades ? s.hold.wins / s.hold.trades : null
    const low95h = wilsonLowZ(s.hold.wins, s.hold.trades, 1.96)
    const lowDef = s.score >= 0 || s.hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(s.hold.wins, s.hold.trades, zDef) : null
    const foldsOk = s.folds.every((f) => f === null || f >= be)
    const foldsSeen = s.folds.some((f) => f !== null)
    let verdict: SetupReport['verdict'] = 'does-not-survive'
    let why = ''
    if (s.hold.trades < opt.minHoldoutTrades) why = `only ${s.hold.trades} holdout trades (need ${opt.minHoldoutTrades})`
    else if (lowDef !== null && lowDef > be && foldsOk && foldsSeen) { verdict = 'survives'; why = `holdout lower bound ${pct(lowDef)} (widened for ${K} candidates) clears breakeven ${pct(be)} and both holdout halves held` }
    else if (low95h !== null && low95h > be) { verdict = 'borderline'; why = `holdout clears breakeven at plain 95% (${pct(low95h)}) but not once ${K} candidates are accounted for (${pct(lowDef)})` }
    else why = `holdout win rate ${pct(hw)} on ${s.hold.trades} trades; lower bound ${pct(low95h)} does not clear breakeven ${pct(be)}`
    // walk-forward style consistency: the same fixed setup on 5 consecutive slices of the whole history
    const SL = 5, sw = (hi - lo) / SL
    const wSlices = Array.from({ length: SL }, (_, k) => { const st = winStat(cx, s.c.dir, Math.floor(lo + k * sw), Math.floor(lo + (k + 1) * sw), e).st; return { trades: st.trades, winRate: st.trades ? st.wins / st.trades : null, held: st.trades >= 8 ? st.wins / st.trades >= be : null } })
    const seen = wSlices.filter((x) => x.held !== null), heldN = seen.filter((x) => x.held).length
    const walk = { slices: wSlices, held: heldN, of: seen.length, consistent: seen.length >= 3 && heldN >= Math.ceil(seen.length * 0.6) }
    const zAll = normInv(1 - 0.05 / Math.max(1, trialsTrain))
    const lowAllTrials = s.hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(s.hold.wins, s.hold.trades, zAll) : null
    // parameter plateau: nudge each period/level of each part up and down and re-run on the whole history
    let stability: SetupReport['stability'] = null
    try {
      let tried = 0, heldNb = 0
      for (let pi = 0; pi < def.parts.length && tried < 16; pi++) {
        for (const nb of nudgeComponent(def.parts[pi])) {
          if (tried >= 16) break
          const nd = computeDir(cx, nb)
          const parts = def.parts.map((q, qi) => ({ dir: qi === pi ? nd : dirs.get(q.id)! }))
          let dd: ArrayLike<number> = combineDir(parts, def.window)
          if (def.gate) dd = applyGate(dd, def.gate, candles, opt.barMinutes)
          const st = winStat(cx, dd, lo, hi, e).st
          if (st.trades < 20) continue
          tried++
          if (st.wins / st.trades >= be) heldNb++
        }
      }
      if (tried >= 3) stability = { neighbours: tried, held: heldNb, plateau: heldNb >= Math.ceil(tried * 0.7), note: heldNb >= Math.ceil(tried * 0.7) ? `${heldNb} of ${tried} nearby settings also beat breakeven: a plateau, not a lucky spike` : `only ${heldNb} of ${tried} nearby settings beat breakeven: this looks like a spike at one exact setting` }
    } catch { stability = null }
    if (verdict === 'survives' && !walk.consistent && walk.of >= 3) { verdict = 'borderline'; why += `; but it beat breakeven in only ${walk.held} of ${walk.of} time slices, so it is not consistent through time` }
    if (verdict === 'survives' && stability && !stability.plateau) { verdict = 'borderline'; why += `; ${stability.note}` }
    let eq = 0, peak = 0, mdd = 0, gw = 0, gl = 0, ws = 0, bestWs = 0
    const dayPnl = new Map<number, number>()
    res.forEach((w, k) => { const u = w ? opt.payout : -1; eq += u; if (w) { gw += u; ws++; bestWs = Math.max(bestWs, ws) } else { gl += 1; ws = 0 } peak = Math.max(peak, eq); mdd = Math.max(mdd, peak - eq); const dk = Math.floor(candles[idx[k]].time / 86400); dayPnl.set(dk, (dayPnl.get(dk) ?? 0) + u) })
    const risk = { maxDrawdown: mdd, profitFactor: gl ? gw / gl : null, longestWinStreak: bestWs, endingUnits: eq, worstDayUnits: dayPnl.size ? Math.min(...dayPnl.values()) : null, breakevenWinRate: be }
    const title = def.parts.map((p) => p.label).join(def.parts.length > 1 ? ` + (within ${def.window} bars) ` : '') + (def.gate ? ` | only ${def.gate.label} UTC` : '')
    const exportable = !def.parts.some((p) => p.family === 'fractal' && p.params.how === 'break')
    const msl = exportMsl(def, title, opt.barMinutes)
    let verified: SetupReport['verifiedWithMsl'] = null
    if (o.verify !== false && exportable) {
      await yieldNow()
      try {
        // checked on the most recent 1200 bars only: the MSL engine is much slower than the native one and this runs inside the kernel
        const v = verifyWithMsl(candles.slice(-1200), def, opt.warmup, opt.barMinutes)
        verified = v.error ? null : { mslTrades: v.mslTrades, nativeTrades: v.nativeTrades, mslWinRate: null, nativeWinRate: null, match: v.match }
      } catch { verified = null }
    }
    let structured: TunedScript | null = null
    if (o.verify !== false && canStructure(def)) {
      await yieldNow()
      try { structured = structuredReport(candles, def, title, opt.barMinutes, opt.warmup, be, { lo, split, hi }, idx.map((i, k) => ({ time: candles[i].time + opt.barMinutes * 60, win: res[k], index: i }))) } catch (err) { structured = null; void err }
    }
    const pnl = idx.length ? (wins * opt.payout - (idx.length - wins)) : null
    top.push({
      rank: r + 1, title, parts: def.parts.map((p) => ({ label: p.label, family: p.family, params: p.params, mode: p.mode })), window: def.window,
      expiryBars: e, expiryMin: e * opt.barMinutes, verdict, verdictWhy: why,
      train: { trades: s.c.train.trades, winRate: s.c.train.trades ? s.c.train.wins / s.c.train.trades : null, low95: wilsonLowZ(s.c.train.wins, s.c.train.trades, 1.96) },
      holdout: { trades: s.hold.trades, winRate: hw, low95: low95h, lowDeflated: lowDef, folds: s.folds },
      walk, lowAllTrials, stability, risk,
      all: { trades: idx.length, wins, winRate: wr, expectancy: idx.length ? pnl! / idx.length : null, netPnlPer1: pnl },
      calls: side(calls), puts: side(puts), maxLosingStreak: maxStreak,
      tradesPerDay: spanDays ? idx.length / spanDays : null, bestHourUtc: best, worstHourUtc: worst,
      when: whenStats(idx.map((i) => candles[i].time), res, opt.barMinutes * 60, opt.utcOffsetHours),
      luckBaseline: { trials: trialsTrain, expectedBestWinRate: luckBest, note: `with ${trialsTrain} setups tried, pure chance alone gives the best one about ${pct(luckBest)} on the training slice` },
      breakeven: be, msl, structured, verifiedWithMsl: verified,
      entryNote: `${e} bar(s) = ${(e * opt.barMinutes).toFixed(opt.barMinutes < 1 ? 2 : 0)} min nominal expiry. The broker sets the real expiry from ITS clock (a 1-min order can become 1:30), so enter right after a bar opens and check the planned expiry before trusting the numbers.`,
    })
  }
  let regime: RegimeSection | undefined
  if (o.regimeSearch !== false) {
    try {
      prog({ phase: 'finding the best setup per market regime', done: 0, total: 1 }); await yieldNow()
      const reg = await regimeSeries(candles, yieldNow, cancelled)
      if (cancelled()) return empty('cancelled')
      const rawOf = (dir: ArrayLike<number>, e: number): RegTrade[] => { const out: RegTrade[] = []; for (let i = lo; i < hi; i++) { const d = dir[i]; if (d === 0) continue; out.push({ index: i, win: (cx.close[i + e] - cx.close[i]) * d > 0, dir: d === 1 ? 'call' : 'put' }) } return out }
      const titleOf = (d: SetupDef) => d.parts.map((p) => p.label).join(d.parts.length > 1 ? ` + (within ${d.window} bars) ` : '')
      const rc: RegimeCand[] = cands.map((c, k) => ({ key: String(k), label: () => titleOf(c.def), e: c.def.expiryBars, raw: () => rawOf(c.dir, c.def.expiryBars) }))
      const win = { lo, split, hi }
      const rr = await regimeChampions(reg, rc, win, { payout: opt.payout, keep: opt.keep, minTrainTrades: opt.minTrainTrades, minHoldoutTrades: opt.minHoldoutTrades, budgetMs: o.regimeBudgetMs ?? 10_000 }, { yieldNow, cancelled })
      const profiles = picked.slice(0, 3).map((x, i) => profileOf(reg, rawOf(x.c.dir, x.c.def.expiryBars), x.c.def.expiryBars, win, titleOf(x.c.def), i + 1))
      // parts of each pick (for the UI) and a regime-gated replica script for the best pick of each regime
      for (const rep of rr.reports) for (const pk of rep.picks) {
        const c = cands[Number(pk.key)]
        pk.extra = { parts: c.def.parts.map((p) => ({ label: p.label, family: p.family, params: p.params, mode: p.mode })), window: c.def.window }
        if (pk.rank !== 1 || o.verify === false) continue
        const def = c.def
        const exportable = !def.parts.some((p) => (p.family === 'fractal' && p.params.how === 'break'))
        if (!exportable) { pk.script = { script: '', verified: null, error: 'this setup uses a generic Indicator Lab indicator, which has no MSL form' }; continue }
        await yieldNow()
        try {
          const title = titleOf(def)
          const base = canStructure(def) ? buildStructuredMsl(def, title, opt.barMinutes).script : exportMsl(def, title, opt.barMinutes)
          const g = composeRegimeScript({ script: base, regime: rep.regime, header: [
            `Fuzz Lab - best setup for the ${rep.title.toUpperCase()} regime`,
            `${title} | expiry ${def.expiryBars * opt.barMinutes} min (${def.expiryBars} bar${def.expiryBars === 1 ? '' : 's'}) | verdict ${pk.verdict.replace(/-/g, ' ')} | holdout ${pct(pk.holdout.winRate)} on ${pk.holdout.trades} trades (same setup in every regime: ${pct(pk.overall.holdoutWinRate)} on ${pk.overall.holdoutTrades}), breakeven ${pct(be)}`,
            'The signal only counts while the Regime tab classifier reads this regime on the signal bar (input regimeOnly; "any" = off). Run it on OTHER pairs and days, then shadow-trade it, before trusting it.',
          ] })
          let verified: NonNullable<RegimePick['script']>['verified'] = null
          try {
            const sl = candles.slice(-1200), cx2 = mkCtx(sl), regSl = regimeSeriesSync(sl), ridx = REGIME_IDS.indexOf(rep.regime)
            const dir = combineDir(def.parts.map((p) => ({ dir: computeDir(cx2, p) })), def.window)
            const e = def.expiryBars
            let nt = 0, nw = 0
            for (let i = opt.warmup; i <= sl.length - 1 - e; i++) { const d = dir[i]; if (d === 0 || regSl[i] !== ridx) continue; nt++; if ((cx2.close[i + e] - cx2.close[i]) * d > 0) nw++ }
            const bt = backtestMslScript(sl, g.script, { expiryBars: e, warmupBars: opt.warmup, runId: `fuzz:rg:${Date.now()}:${Math.random()}` })
            if (bt.ok) verified = { match: bt.trades.length === nt && bt.wins === nw, searchTrades: nt, scriptTrades: bt.trades.length, searchWins: nw, scriptWins: bt.wins }
          } catch { verified = null }
          pk.script = { script: g.script, verified, ...(g.signalLines === 0 ? { error: 'no signal line found to attach the regime gate to' } : {}) }
        } catch { /* a pick without a script is still a result */ }
      }
      let combine: RegimeCombine | undefined
      try {
        const have = REGIME_IDS.filter((id) => rr.rawIn.has(`${id}:1`)).map((id) => { const pk = rr.reports.find((x) => x.regime === id)!.picks[0]; return { regime: id, e: rr.rawIn.get(`${id}:1`)!.e, rawIn: rr.rawIn.get(`${id}:1`)!.raw, script: pk?.script?.script ?? '', def: cands[Number(pk.key)].def } })
        const avail = have.filter((h) => h.script)
        let verified: RegimeCombine['verified'] = null
        if (avail.length >= 1 && o.verify !== false) {
          const cm = combineRegimeScripts(avail.map((h) => ({ regime: h.regime, script: h.script })))
          if (!cm.error) {
            try {
              const sl = candles.slice(-1200), cx2 = mkCtx(sl), regSl = regimeSeriesSync(sl)
              let nt = 0, nw = 0
              const maxE = Math.max(...avail.map((h) => h.e))
              for (const h of avail) {
                const dir = combineDir(h.def.parts.map((p) => ({ dir: computeDir(cx2, p) })), h.def.window), ridx = REGIME_IDS.indexOf(h.regime), e = h.e
                for (let i = opt.warmup; i < sl.length - maxE; i++) { const d = dir[i]; if (d === 0 || regSl[i] !== ridx) continue; nt++; if ((cx2.close[i + e] - cx2.close[i]) * d > 0) nw++ }
              }
              setBudget(TRIAL_BUDGET_MS)
              try {
                const bt = backtestMslScript(sl, cm.script, { expiryBars: avail[0].e, warmupBars: opt.warmup, scriptExpiry: { barSeconds: opt.barMinutes * 60, maxBars: maxE }, runId: `fuzz:rgc:${Date.now()}:${Math.random()}` })
                if (bt.ok) verified = { match: bt.trades.length === nt && bt.wins === nw, searchTrades: nt, scriptTrades: bt.trades.length, searchWins: nw, scriptWins: bt.wins }
              } finally { clearBudget() }
            } catch { verified = null }
          }
        }
        combine = { available: avail.map((h) => h.regime), subsets: subsetStats(have, win, opt.payout), verified, note: COMBINE_NOTE }
      } catch { combine = undefined }
      regime = { combine, reports: rr.reports, profiles, stoppedEarly: rr.stoppedEarly, note: `Every bar is labelled by the Regime tab's classifier using only the bars up to it (so the label is known when the signal candle closes). A setup counts in a regime only when its signal bar was in it. Same procedure as the main search: ranked on training, best ${Math.min(opt.keep, cands.length)} carried to the unseen holdout. Fewer trades fall inside one regime, so the minimums are scaled down to ${rr.thresholds.train} training and ${rr.thresholds.holdout} holdout trades. A regime label describes the last 40 bars; it can flip on the next candle.` }
    } catch (err) { regime = { reports: [], profiles: [], stoppedEarly: false, note: `the regime search failed: ${err instanceof Error ? err.message : String(err)}` } }
  }
  prog({ phase: 'done', done: 1, total: 1 })
  return {
    ok: true, regime, bars: n, trainBars: split - lo, holdoutBars: hi - split, trialsTrain, trialsHoldout: K, zDeflated: zDef, breakeven: be,
    components: comps.length, combos, top, labSkipped,
    note: `${cands.filter((c) => c.def.gate).length} session-gated and ${cands.filter((c) => c.def.parts.length > 2).length} 3-4 indicator setups also had enough training trades (${trialsTrain} setups tried in all). ${combos} combinations of different indicators were tried (${cands.filter((c) => c.def.parts.length > 1).length} had enough training trades, ${carriedCombos} reached the holdout). Ranked on the first ${Math.round(opt.trainFrac * 100)}% of the history, then the best ${K} were scored on the unseen remainder with a lower bound widened for ${K} candidates (z=${zDef.toFixed(2)}). Archived history only; a setup that survives is a candidate to shadow-trade, not a promise.`,
  }
}

/** native vs MSL for ONE setup (every fire, same window) - the proof the exported script trades what the search measured */
export function verifyWithMsl(candles: Candle[], def: SetupDef, warmup = 120, barMinutes = 1, script?: string): { mslTrades: number; nativeTrades: number; mslWins: number; nativeWins: number; match: boolean; error?: string } {
  const cx = mkCtx(candles, warmup)
  let dir: ArrayLike<number> = combineDir(def.parts.map((p) => ({ dir: computeDir(cx, p) })), def.window)
  if (def.gate) dir = applyGate(dir, def.gate, candles, barMinutes)
  const e = def.expiryBars
  let nt = 0, nw = 0
  for (let i = warmup; i <= candles.length - 1 - e; i++) { const d = dir[i]; if (d === 0) continue; nt++; if ((cx.close[i + e] - cx.close[i]) * d > 0) nw++ }
  const bt = backtestMslScript(candles, script ?? exportMsl(def, def.parts.map((p) => p.label).join(' + '), barMinutes), { expiryBars: e, warmupBars: warmup, runId: `fuzz:v:${Date.now()}:${Math.random()}` })
  if (!bt.ok) return { mslTrades: 0, nativeTrades: nt, mslWins: 0, nativeWins: nw, match: false, error: bt.error }
  return { mslTrades: bt.trades.length, nativeTrades: nt, mslWins: bt.wins, nativeWins: nw, match: bt.trades.length === nt && bt.wins === nw }
}

/** the high-level configurable script for one setup: structured inputs + the time filter, checked against the native search and judged once on the unseen holdout (same procedure as the tuned MSL script) */
function structuredReport(candles: Candle[], def: SetupDef, title: string, barMinutes: number, warmup: number, be: number, w: { lo: number; split: number; hi: number }, trades: { time: number; win: boolean; index: number }[]): TunedScript {
  const barSec = barMinutes * 60, e = def.expiryBars
  const expiryMin = Math.max(1, Math.round(e * barMinutes))
  const base = buildStructuredMsl(def, title, barMinutes).script
  const decls = listScriptInputs(base)
  if (!decls.ok) return { script: base, verified: null, changed: [], filter: { plan: { windows: [], dow: null, basis: '' } as unknown as SkipPlan, on: false, holdoutOff: { trades: 0, winRate: null }, holdoutOn: null, why: 'the script did not parse' }, signalLines: 0, error: decls.error }
  const run = (script: string, from: number): { index: number; win: boolean }[] | null => {
    setBudget(TRIAL_BUDGET_MS)
    try { const bt = backtestMslScript(candles.slice(from), script, { expiryBars: e, warmupBars: Math.min(warmup + 80, 260), runId: `fuzz:s:${Date.now()}:${Math.random()}` }); return bt.ok ? bt.trades.map((t) => ({ index: t.index + from, win: t.win })) : null } finally { clearBudget() }
  }
  const thin = <T extends { index: number }>(a: T[]): T[] => { const out: T[] = []; let busy = -1; for (const x of a) { if (x.index <= busy) continue; out.push(x); busy = x.index + e - 1 } return out }
  const stat = (a: { index: number; win: boolean }[], i0: number, i1: number) => { const q = a.filter((x) => x.index >= i0 && x.index < i1); const wn = q.filter((x) => x.win).length; return { trades: q.length, winRate: q.length ? wn / q.length : null } }
  const plan = chooseSkips(trades.filter((t) => t.index < w.split).map((t) => ({ time: t.time, win: t.win })), be)
  const mk = (filterOn: boolean, header: string[]) => {
    const o = buildTunedScript({ script: base, decls: decls.inputs, inputs: {}, expiryMin, plan, filterOn, header })
    // keep `expiry = expiryMin` (an input the user can change) instead of the literal buildTunedScript writes
    return { ...o, script: o.script.replace(/^expiry = \d+ {2}# fuzz lab: measured at this expiry.*$/m, 'expiry = expiryMin') }
  }
  // 1) filter OFF must fire the trades the search measured (checked on the most recent 1200 bars, like the flat export)
  const v = verifyWithMsl(candles.slice(-1200), def, warmup, barMinutes, mk(false, []).script)
  const verified: TunedScript['verified'] = v.error ? null : { match: v.match, searchTrades: v.nativeTrades, scriptTrades: v.mslTrades, searchWins: v.nativeWins, scriptWins: v.mslWins }
  // 2) with the filter ON, judged on the unseen holdout by actually running the script
  const from = Math.max(0, w.split - 320)
  const hasSkips = plan.windows.length > 0 || plan.dow !== null
  let on = false, hOn: { trades: number; winRate: number | null } | null = null
  let hOff: { trades: number; winRate: number | null } = { trades: 0, winRate: null }
  let why = hasSkips ? '' : `no 2-hour block or weekday lost clearly in the training trades (${plan.basis}), so the filter windows are all switched off`
  try {
    const offRun = run(mk(false, []).script, from)
    if (offRun) hOff = stat(thin(offRun), w.split, w.hi)
    if (hasSkips) {
      const onRun = run(mk(true, []).script, from)
      if (onRun) {
        const q = stat(thin(onRun), w.split, w.hi); hOn = q
        const kept = hOff.trades ? q.trades / hOff.trades : 0
        on = q.winRate !== null && hOff.winRate !== null && kept >= 0.6 && q.winRate >= hOff.winRate + 0.02
        why = on
          ? `skipping the hours chosen on the training slice raised the UNSEEN holdout win rate from ${pct(hOff.winRate)} to ${pct(q.winRate)} (${hOff.trades} -> ${q.trades} trades), so the filter ships ON`
          : `skipping the hours chosen on the training slice did not clearly help the unseen holdout (${pct(hOff.winRate)} on ${hOff.trades} trades without it, ${pct(q.winRate)} on ${q.trades} with it), so the filter ships OFF - it is still in the script as inputs`
      } else why = 'the filtered script could not be run, so the filter ships OFF'
    }
  } catch { why = why || 'the filtered script ran over the time limit, so the filter ships OFF' }
  const header = [
    'Fuzz Lab - configurable version of this setup',
    `${title} | expiry ${expiryMin} min (${e} bar${e === 1 ? '' : 's'}) | history ${candles.length} bars (train ${w.split - w.lo}, holdout ${w.hi - w.split})`,
    `time filter: ${why || 'n/a'}`,
    'Every period / level / MA type / window / expiry is an input. The values are the ones the search found - they are a starting point, not a promise. Run it on OTHER pairs and days in the Backtest Lab, then shadow-trade it.',
  ]
  const final = mk(on, header)
  return { script: final.script, verified, changed: [], filter: { plan, on, holdoutOff: hOff, holdoutOn: hOn, why }, signalLines: final.signalLines, ...(final.signalLines === 0 ? { error: 'no signal line found to attach the time filter to' } : {}) }
}

// ---------------------------------------------------------------- fuzz an existing STRATEGY: your MSL script's `input`s, or a Strategy Lab strategy's params
import { listScriptInputs } from './strategylang'
import type { MslInputValue, MslInputDecl } from './strategylang'
import { backtest as labBacktest, resolveStrategyDef } from '../strategies/backtest'
import { defaultParams } from '../strategies/builtin'
import type { Timeframe } from '../types'

export interface MslFuzzOpts {
  script: string
  asset?: string
  barMinutes: number
  expiryBars: number[]
  payout: number
  trainFrac: number
  /** random samples of the input space (the strategy's own defaults are always trial 0) */
  trials: number
  keep: number
  top: number
  minTrainTrades: number
  minHoldoutTrades: number
  warmup: number
  /** after ranking, also try each best setting with ONE extra indicator filter (default on) */
  filterSearch?: boolean
  /** after ranking, also pick the best setting for each market regime (default on) */
  regimeSearch?: boolean
  regimeBudgetMs?: number
  /** time allowed for that filter search, ms (default 12 s) */
  filterBudgetMs?: number
  /** stop sampling after this many ms and report what was tried */
  budgetMs: number
  seed: number
  utcOffsetHours: number
}
export const DEFAULT_MSL_FUZZ: Omit<MslFuzzOpts, 'script'> = {
  barMinutes: 1, expiryBars: [3], payout: 0.85, trainFrac: 0.6, trials: 200, keep: 40, top: 10, minTrainTrades: 25, minHoldoutTrades: 15, warmup: 130, budgetMs: 120_000, seed: 12345, utcOffsetHours: 0,
}
export interface MslFuzzReport {
  rank: number
  inputs: Record<string, MslInputValue>
  changedFromDefault: Record<string, MslInputValue>
  expiryBars: number
  expiryMin: number
  verdict: SetupReport['verdict']
  verdictWhy: string
  train: SetupReport['train']
  holdout: SetupReport['holdout']
  all: SetupReport['all']
  calls: SetupReport['calls']
  puts: SetupReport['puts']
  maxLosingStreak: number
  bestHourUtc: SetupReport['bestHourUtc']
  worstHourUtc: SetupReport['worstHourUtc']
  when: WhenStats
  luckBaseline: SetupReport['luckBaseline']
  breakeven: number
  /** a ready-to-run version of the script: tuned input defaults, the measured expiry and an inputable time filter (msl mode only) */
  tuned?: TunedScript
}
export interface TunedScript {
  script: string
  /** does the script with the filter OFF reproduce the trades the search measured? (same count and wins) */
  verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null
  changed: { name: string; was: MslInputValue; now: MslInputValue }[]
  filter: {
    plan: SkipPlan
    /** the filter shipped switched ON because it did better on the unseen holdout (measured by running the script) */
    on: boolean
    holdoutOff: { trades: number; winRate: number | null }
    holdoutOn: { trades: number; winRate: number | null } | null
    why: string
  }
  signalLines: number
  error?: string
}
export interface MslFuzzResult {
  ok: boolean; error?: string
  /** 'msl' = a script's inputs, 'strategy' = a Strategy Lab strategy's params */
  kind: 'msl' | 'strategy'
  inputs: MslInputDecl[]
  sweepable: string[]
  bars: number
  trainBars: number
  holdoutBars: number
  trialsRun: number
  trialsPlanned: number
  stoppedEarly: boolean
  zDeflated: number
  breakeven: number
  baseline: { trades: number; winRate: number | null; holdoutWinRate: number | null } | null
  top: MslFuzzReport[]
  /** the best settings re-searched with ONE extra indicator filter each (a base signal is kept only when the filter agrees), with a replica script per combination */
  combos?: ComboReport[]
  comboNote?: string
  /** the best settings re-tried with the two entry rules (wait k bars in favour / only after the last g signals won) */
  entryMods?: EntryModReport[]
  entryNote?: string
  /** the best setting for each market regime (uptrend / downtrend / ranging / noise), re-ranked from the same tried settings */
  regime?: RegimeSection
  note: string
}

/** one script / strategy run may take at most this long: the kernel is one thread, a longer run freezes every request (and the browser sees 524) */
export const TRIAL_BUDGET_MS = 20_000
function seededRng(seed: number) { let s = seed >>> 0 || 1; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) }

interface RowTrade { index: number; win: boolean; dir: 'call' | 'put' }
interface Row { inputs: Record<string, MslInputValue>; e: number; trades: RowTrade[] }
type RankOpts = Pick<MslFuzzOpts, 'barMinutes' | 'payout' | 'trainFrac' | 'keep' | 'top' | 'minTrainTrades' | 'minHoldoutTrades' | 'warmup' | 'utcOffsetHours'>

/** shared by both strategy modes: rows of (settings, expiry, trades) -> train ranking -> holdout scoring -> top setups */
interface RankDetail { tr: RowTrade[]; raw: RowTrade[]; e: number; inputs: Record<string, MslInputValue>; lo: number; split: number; hi: number }
function rankRows(candles: Candle[], rows: Row[], defaults: Record<string, MslInputValue>, opt: RankOpts, maxE: number, tried: number): { top: MslFuzzReport[]; detail: RankDetail[]; baseline: MslFuzzResult['baseline']; zDef: number; trainBars: number; holdoutBars: number } | { error: string } {
  const n = candles.length
  const be = 1 / (1 + opt.payout)
  const lo = opt.warmup, hi = n - maxE, split = lo + Math.floor((hi - lo) * opt.trainFrac), mid = split + Math.floor((hi - split) / 2)
  // one-at-a-time rule (same as the built-in search): drop a signal that fires while a trade of the same row is still open
  const thinTrades = (r: Row) => { const out: RowTrade[] = []; let busy = -1; for (const x of r.trades) { if (x.index <= busy) continue; out.push(x); busy = x.index + r.e - 1 } return out }
  const st = (a: RowTrade[], a0: number, a1: number): Stat => { const q = a.filter((x) => x.index >= a0 && x.index < a1); return { trades: q.length, wins: q.filter((x) => x.win).length } }
  interface R2 { r: Row; tr: RowTrade[]; train: Stat; low: number }
  const scored: R2[] = rows.map((r) => { const tr = thinTrades(r); const train = st(tr, lo, split); return { r, tr, train, low: train.trades >= opt.minTrainTrades ? wilsonLowZ(train.wins, train.trades, 1.96) ?? -1 : -1 } })
  const base = scored.find((x) => x.r.inputs === rows[0].inputs)
  const eligible = scored.filter((x) => x.low >= 0).sort((a, b) => b.low - a.low)
  if (!eligible.length) return { error: 'no setting produced enough trades on the training slice (lower the minimum or use a longer history)' }
  const K = Math.min(opt.keep, eligible.length)
  const zDef = normInv(1 - 0.05 / Math.max(1, K))
  const final = eligible.slice(0, K).map((c) => {
    const hold = st(c.tr, split, hi), f1 = st(c.tr, split, mid), f2 = st(c.tr, mid, hi)
    const fr = (q: Stat) => (q.trades >= 5 ? q.wins / q.trades : null)
    return { c, hold, folds: [fr(f1), fr(f2)] as (number | null)[], score: hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(hold.wins, hold.trades, zDef) ?? -1 : -1 }
  }).sort((a, b) => b.score - a.score || (b.hold.wins / Math.max(1, b.hold.trades)) - (a.hold.wins / Math.max(1, a.hold.trades)))
  const picked: typeof final = []
  for (const x of final) {
    if (picked.length >= opt.top) break
    const idx = x.c.tr.map((t) => t.index)
    if (picked.some((p) => p.c.r.e === x.c.r.e && jaccard(p.c.tr.map((t) => t.index), idx) >= 0.6)) continue
    picked.push(x)
  }
  const meanTrain = eligible.reduce((a, c) => a + c.train.trades, 0) / eligible.length
  const luckBest = 0.5 + normInv(1 - 1 / Math.max(2, tried)) * Math.sqrt(0.25 / Math.max(1, meanTrain))
  const top: MslFuzzReport[] = picked.map((x, i) => {
    const tr = x.c.tr, wins = tr.filter((t) => t.win).length
    const side = (d: 'call' | 'put') => { const a = tr.filter((t) => t.dir === d); return { trades: a.length, winRate: a.length ? a.filter((t) => t.win).length / a.length : null } }
    let streak = 0, maxStreak = 0
    for (const t of tr) { if (t.win) streak = 0; else { streak++; maxStreak = Math.max(maxStreak, streak) } }
    const byHour = new Map<number, { t: number; w: number }>()
    for (const t of tr) { const h = new Date(candles[t.index].time * 1000).getUTCHours(); const b = byHour.get(h) ?? { t: 0, w: 0 }; b.t++; if (t.win) b.w++; byHour.set(h, b) }
    const hrs = [...byHour.entries()].filter(([, b]) => b.t >= 10).map(([hour, b]) => ({ hour, trades: b.t, winRate: b.w / b.t }))
    const hw = x.hold.trades ? x.hold.wins / x.hold.trades : null
    const low95 = wilsonLowZ(x.hold.wins, x.hold.trades, 1.96)
    const lowDef = x.hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(x.hold.wins, x.hold.trades, zDef) : null
    const foldsOk = x.folds.every((f) => f === null || f >= be), foldsSeen = x.folds.some((f) => f !== null)
    let verdict: SetupReport['verdict'] = 'does-not-survive', why: string
    if (x.hold.trades < opt.minHoldoutTrades) why = `only ${x.hold.trades} holdout trades (need ${opt.minHoldoutTrades})`
    else if (lowDef !== null && lowDef > be && foldsOk && foldsSeen) { verdict = 'survives'; why = `holdout lower bound ${pct(lowDef)} (widened for ${K} candidates) clears breakeven ${pct(be)} and both holdout halves held` }
    else if (low95 !== null && low95 > be) { verdict = 'borderline'; why = `clears breakeven at plain 95% (${pct(low95)}) but not once ${K} candidates are accounted for (${pct(lowDef)})` }
    else why = `holdout win rate ${pct(hw)} on ${x.hold.trades} trades; lower bound ${pct(low95)} does not clear breakeven ${pct(be)}`
    const changed: Record<string, MslInputValue> = {}
    for (const [k, v] of Object.entries(x.c.r.inputs)) if (v !== defaults[k]) changed[k] = v
    const pnl = tr.length ? wins * opt.payout - (tr.length - wins) : null
    return {
      rank: i + 1, inputs: x.c.r.inputs, changedFromDefault: changed, expiryBars: x.c.r.e, expiryMin: x.c.r.e * opt.barMinutes, verdict, verdictWhy: why,
      train: { trades: x.c.train.trades, winRate: x.c.train.trades ? x.c.train.wins / x.c.train.trades : null, low95: wilsonLowZ(x.c.train.wins, x.c.train.trades, 1.96) },
      holdout: { trades: x.hold.trades, winRate: hw, low95, lowDeflated: lowDef, folds: x.folds },
      all: { trades: tr.length, wins, winRate: tr.length ? wins / tr.length : null, expectancy: tr.length ? pnl! / tr.length : null, netPnlPer1: pnl },
      calls: side('call'), puts: side('put'), maxLosingStreak: maxStreak,
      bestHourUtc: hrs.length ? hrs.reduce((a, b) => (b.winRate > a.winRate ? b : a)) : null,
      worstHourUtc: hrs.length ? hrs.reduce((a, b) => (b.winRate < a.winRate ? b : a)) : null,
      when: whenStats(tr.map((t) => candles[t.index].time), tr.map((t) => t.win), opt.barMinutes * 60, opt.utcOffsetHours),
      luckBaseline: { trials: tried, expectedBestWinRate: luckBest, note: `with ${tried} settings tried, pure chance alone gives the best about ${pct(luckBest)} on the training slice` },
      breakeven: be,
    }
  })
  const baseline = base ? { trades: base.tr.length, winRate: base.tr.length ? base.tr.filter((t) => t.win).length / base.tr.length : null, holdoutWinRate: (() => { const h = st(base.tr, split, hi); return h.trades ? h.wins / h.trades : null })() } : null
  const detail: RankDetail[] = picked.map((x) => ({ tr: x.c.tr, raw: x.c.r.trades, e: x.c.r.e, inputs: x.c.r.inputs, lo, split, hi }))
  return { top, detail, baseline, zDef, trainBars: split - lo, holdoutBars: hi - split }
}

const COMBINE_NOTE = 'Numbers for every mix of regimes, from the same picks the cards show, one trade at a time across them. The picks were each chosen on this same history (and the holdout helped choose among the best of each), so a mix is judged on data that already shaped it - read these as a ceiling, not as proof. Regimes you leave out have no section in the merged script, so nothing trades in them.'
interface ComboCtx {
  scriptFor: (d: RankDetail) => ScriptFor | null
  runScript: (script: string, e: number, inputs: Record<string, MslInputValue> | undefined, tag: string) => RowTrade[] | null
  thin: (a: RowTrade[], e: number) => RowTrade[]
}
interface Sweepable { name: string; def: MslInputValue; draw: (rnd: () => number) => MslInputValue }

/** a drawn setting where a 'fast' length lands above its 'slow' partner (fast/slow, fastLen/slowLen, fastP/slowP, fastMa/slowMa, ...) is the same setting with the two swapped - never waste a trial on the inverted one */
function orderPairs(inputs: Record<string, MslInputValue>): void {
  for (const k of Object.keys(inputs)) {
    const m = /^([a-z]?)fast(.*)$/i.exec(k)
    if (!m) continue
    const sk = Object.keys(inputs).find((x) => x.toLowerCase() === `${m[1]}slow${m[2]}`.toLowerCase())
    if (!sk) continue
    const a = inputs[k], b = inputs[sk]
    if (typeof a === 'number' && typeof b === 'number' && a > b) { inputs[k] = b; inputs[sk] = a }
  }
}

async function sampleAndRank(
  kind: 'msl' | 'strategy', candles: Candle[], decls: MslInputDecl[], sweep: Sweepable[], opt: MslFuzzOpts,
  runOne: (inputs: Record<string, MslInputValue>, e: number, tag: string) => RowTrade[] | null,
  hooks: { yieldNow?: () => Promise<void>; cancelled?: () => boolean; progress?: (p: FuzzProgress) => void },
  tune?: (rep: MslFuzzReport, d: RankDetail, tr: { lo: number; split: number; hi: number }) => Promise<void>,
  comboCtx?: ComboCtx,
): Promise<MslFuzzResult> {
  const be = 1 / (1 + opt.payout)
  const fail = (error: string, extra: Partial<MslFuzzResult> = {}): MslFuzzResult => ({ ok: false, error, kind, inputs: decls, sweepable: sweep.map((d) => d.name), bars: candles.length, trainBars: 0, holdoutBars: 0, trialsRun: 0, trialsPlanned: 0, stoppedEarly: false, zDeflated: 0, breakeven: be, baseline: null, top: [], note: '', ...extra })
  const maxE = Math.max(...opt.expiryBars)
  const n = candles.length
  if (n < opt.warmup + maxE + 300) return fail(`need at least ${opt.warmup + maxE + 300} closed bars, got ${n}`)
  const rnd = seededRng(opt.seed)
  const yieldNow = hooks.yieldNow ?? (async () => {})
  const cancelled = hooks.cancelled ?? (() => false)
  const prog = hooks.progress ?? (() => {})
  const defaults: Record<string, MslInputValue> = {}
  for (const d of sweep) defaults[d.name] = d.def
  const rows: Row[] = []
  const t0 = Date.now()
  const planned = opt.trials + 1
  let run = 0, stoppedEarly = false, slowSkipped = 0
  for (let t = 0; t < planned; t++) {
    if (cancelled()) return fail('cancelled')
    if (Date.now() - t0 > opt.budgetMs) { stoppedEarly = true; break }
    const inputs: Record<string, MslInputValue> = {}
    for (const d of sweep) inputs[d.name] = t === 0 ? d.def : d.draw(rnd)
    if (t !== 0) orderPairs(inputs)
    for (const e of opt.expiryBars) {
      let trades: RowTrade[] | null = null
      try { trades = runOne(inputs, e, `${opt.seed}:${t}:${e}`) } catch (err) {
        if (t === 0) return fail(err instanceof BudgetError ? `one run of this ${kind === 'msl' ? 'script' : 'strategy'} on ${n.toLocaleString()} bars takes longer than ${Math.round(TRIAL_BUDGET_MS / 1000)} s, so searching it would freeze the kernel. Use fewer bars (try ${Math.max(800, Math.floor(n / 3))}) or a lighter script.` : `it does not run on this data: ${err instanceof Error ? err.message : String(err)}`)
        slowSkipped++
      }
      if (!trades) { if (t === 0) return fail('it does not run on this data'); continue }
      rows.push({ inputs, e, trades })
    }
    run++
    prog({ phase: 'trying settings', done: t, total: planned }); await yieldNow() // every trial: a slow script must never hold the event loop for more than one run
  }
  const r = rankRows(candles, rows, defaults, opt, maxE, rows.length)
  if ('error' in r) return fail(r.error, { trialsRun: run, trialsPlanned: planned, stoppedEarly })
  if (tune) {
    for (let i = 0; i < r.top.length; i++) {
      if (cancelled()) return fail('cancelled')
      prog({ phase: 'writing the tuned script', done: i, total: r.top.length }); await yieldNow()
      try { await tune(r.top[i], r.detail[i], { lo: r.detail[i].lo, split: r.detail[i].split, hi: r.detail[i].hi }) } catch { /* a report without a script is still a report */ }
    }
  }
  let combos: ComboReport[] | undefined, comboNote: string | undefined
  if (opt.filterSearch !== false && r.detail.length) {
    try {
      prog({ phase: 'trying extra filters on the best settings', done: 0, total: 1 }); await yieldNow()
      const nb = Math.min(3, r.detail.length)
      const so = await searchFilters(candles, r.detail.slice(0, nb).map((d, i) => ({ rank: i + 1, e: d.e, raw: d.raw })), { lo: r.detail[0].lo, split: r.detail[0].split, hi: r.detail[0].hi },
        { payout: opt.payout, keep: opt.keep, minTrainTrades: opt.minTrainTrades, minHoldoutTrades: opt.minHoldoutTrades, budgetMs: opt.filterBudgetMs ?? 12_000 }, { yieldNow, cancelled })
      if (cancelled()) return fail('cancelled')
      combos = so.combos
      comboNote = `${so.tried.toLocaleString()} base x filter x window combinations scored from ${so.componentsTried} indicator filters${so.stoppedEarly ? ' (stopped at the time limit)' : ''}. A base signal is kept only when the filter fired the SAME direction within the last 1 / 3 / 6 bars. Ranked on the training slice, carried to the holdout with the bound widened for the number carried, and a filter can only "survive" if it also beats its own base setting on the holdout.`
      // replica scripts for the best few (each verified against the native filtered trades)
      if (comboCtx) {
        const order = [...combos].sort((a, b) => ({ survives: 0, borderline: 1, 'does-not-survive': 2 }[a.verdict] - { survives: 0, borderline: 1, 'does-not-survive': 2 }[b.verdict]) || (b.holdout.lowDeflated ?? -1) - (a.holdout.lowDeflated ?? -1)).slice(0, 5)
        const deadline = t0 + opt.budgetMs + 90_000
        for (const cr of order) {
          if (cancelled()) return fail('cancelled')
          if (Date.now() > deadline) break
          const d = r.detail[cr.baseRank - 1]
          const kept = so.keptByBase.get(cr.baseRank)?.find((k) => k.comp.label === cr.filter.label && k.window === cr.filter.window)
          const sf = comboCtx.scriptFor(d)
          if (!sf || !kept) continue
          prog({ phase: 'writing the filter replica scripts', done: order.indexOf(cr), total: order.length }); await yieldNow()
          try {
            const expiryMin = Math.max(1, Math.round(d.e * opt.barMinutes))
            const base = r.top[cr.baseRank - 1]
            const header = [
              'Fuzz Lab - base strategy + extra filter',
              `asset ${opt.asset ?? '?'} | ${opt.barMinutes < 1 ? `${opt.barMinutes * 60}s` : `${opt.barMinutes}m`} bars | expiry ${expiryMin} min (${d.e} bar${d.e === 1 ? '' : 's'}) | history ${candles.length} bars`,
              `base setting #${cr.baseRank}: ${Object.keys(base.changedFromDefault).length ? Object.entries(base.changedFromDefault).map(([k, v]) => `${k}=${v}`).join(', ') : 'defaults'}`,
              `filter: ${cr.filter.label} within ${cr.filter.window} bar${cr.filter.window === 1 ? '' : 's'} | verdict ${cr.verdict.replace(/-/g, ' ')} | holdout ${pct(cr.holdout.winRate)} on ${cr.holdout.trades} trades (base alone ${pct(cr.base.holdoutWinRate)} on ${cr.base.holdoutTrades}), breakeven ${pct(be)}`,
              'Caveats: the filter was picked out of many on the training slice and checked once on the holdout. Run it on OTHER pairs and days, then shadow-trade it, before trusting it.',
            ]
            const c = composeComboScript({ script: sf.script, decls: sf.decls, inputs: sf.inputs, expiryMin, comp: kept.comp, window: kept.window, header })
            let verified: NonNullable<ComboReport['script']>['verified'] = null
            let error: string | undefined
            if (c.signalLines === 0) error = 'the base script has no `call when` / `put when` line, so the filter could not be attached'
            else {
              try {
                const run = comboCtx.runScript(c.script, d.e, undefined, `combo:${cr.rank}`)
                if (run) {
                  const t = comboCtx.thin(run, d.e), w1 = t.filter((x) => x.win).length
                  const nw = kept.trades.filter((x) => x.win).length
                  verified = { match: t.length === kept.trades.length && w1 === nw, searchTrades: kept.trades.length, scriptTrades: t.length, searchWins: nw, scriptWins: w1 }
                } else error = 'the combined script did not run'
              } catch { error = 'the combined script ran over the time limit, so it could not be verified' }
            }
            cr.script = { script: c.script, verified, signalLines: c.signalLines, ...(error ? { error } : {}) }
          } catch { /* a combination without a script is still a result */ }
        }
      }
    } catch (err) { comboNote = `the extra-filter search failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  let entryMods: EntryModReport[] | undefined, entryNote: string | undefined
  if ((opt as { entrySearch?: boolean }).entrySearch !== false && r.detail.length) {
    try {
      prog({ phase: 'trying entry rules (wait for confirmation / win-streak gate)', done: 0, total: 1 }); await yieldNow()
      const nb = Math.min(3, r.detail.length)
      const er = searchEntryRules(candles, r.detail.slice(0, nb).map((d, i) => ({ rank: i + 1, e: d.e, raw: d.raw })), { lo: r.detail[0].lo, split: r.detail[0].split, hi: r.detail[0].hi },
        { payout: opt.payout, keep: opt.keep, minTrainTrades: opt.minTrainTrades, minHoldoutTrades: opt.minHoldoutTrades })
      entryMods = er.reports
      entryNote = `${er.tried} entry-rule combinations scored on the best ${nb} setting${nb === 1 ? '' : 's'}: wait 0-3 bars for the signal to hold (each must close past the signal bar's close, entry at the last one) x only trade after the last 0-3 signals won (sig.won). Ranked on the training slice, checked once on the holdout with the bound widened for the combinations tried. Scripts are written for the win-streak gate (verified); a wait cannot be attached to an arbitrary script, so those are numbers only.`
      if (comboCtx) {
        for (const er1 of entryMods.filter((x) => x.confirm === 0 && x.gate > 0).sort((a, b) => (b.holdout.lowDeflated ?? -1) - (a.holdout.lowDeflated ?? -1)).slice(0, 3)) {
          if (cancelled()) return fail('cancelled')
          const d = r.detail[er1.baseRank - 1]
          const sf = comboCtx.scriptFor(d)
          const nat = er.kept.get(`${er1.baseRank}:${er1.confirm}:${er1.gate}`)
          if (!sf || !nat) continue
          try {
            const expiryMin = Math.max(1, Math.round(d.e * opt.barMinutes))
            const baked = bakeLinesE(sf.script, sf.decls, sf.inputs, expiryMin)
            const header = [`Fuzz Lab - base setting #${er1.baseRank} + win-streak gate: only after the last ${er1.gate} signals won`, `asset ${opt.asset ?? '?'} | expiry ${expiryMin} min | verdict ${er1.verdict.replace(/-/g, ' ')} | holdout ${pct(er1.holdout.winRate)} on ${er1.holdout.trades} trades (base alone ${pct(er1.base.holdoutWinRate)})`]
            const body = [...baked.lines, ...(baked.hadExpiry ? [] : ['', `expiry = ${expiryMin}`])].join('\n')
            const g = gateScript(body, er1.gate, header)
            let verified: NonNullable<EntryModReport['script']>['verified'] = null
            let error: string | undefined
            if (g.signalLines === 0) error = 'the base script has no `call when` / `put when` line'
            else {
              try {
                const run = comboCtx.runScript(g.script, d.e, undefined, `entry:${er1.rank}`)
                if (run) { const t = comboCtx.thin(run, d.e), w1 = t.filter((x) => x.win).length, nw = nat.filter((x) => x.win).length; verified = { match: t.length === nat.length && w1 === nw, searchTrades: nat.length, scriptTrades: t.length, searchWins: nw, scriptWins: w1 } } else error = 'the gated script did not run'
              } catch { error = 'the gated script ran over the time limit, so it could not be verified' }
            }
            er1.script = { script: g.script, verified, signalLines: g.signalLines, ...(error ? { error } : {}) }
          } catch { /* numbers without a script are still a result */ }
        }
      }
    } catch (err) { entryNote = `the entry-rule search failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  let regime: RegimeSection | undefined
  if (opt.regimeSearch !== false && r.detail.length) {
    try {
      prog({ phase: 'finding the best setting per market regime', done: 0, total: 1 }); await yieldNow()
      const reg = await regimeSeries(candles, yieldNow, cancelled)
      if (cancelled()) return fail('cancelled')
      const win = { lo: r.detail[0].lo, split: r.detail[0].split, hi: r.detail[0].hi }
      const labelOf = (row: Row) => { const ch = Object.entries(row.inputs).filter(([k, v]) => v !== defaults[k]).map(([k, v]) => `${k}=${v}`); return `${ch.length ? ch.join(', ') : 'defaults'} · exp ${row.e}` }
      const rc: RegimeCand[] = rows.map((row, k) => ({ key: String(k), label: () => labelOf(row), e: row.e, raw: () => row.trades }))
      const rr = await regimeChampions(reg, rc, win, { payout: opt.payout, keep: opt.keep, minTrainTrades: opt.minTrainTrades, minHoldoutTrades: opt.minHoldoutTrades, budgetMs: opt.regimeBudgetMs ?? 10_000 }, { yieldNow, cancelled })
      const profiles = r.detail.slice(0, 3).map((d, i) => profileOf(reg, d.raw, d.e, win, `#${i + 1}: ${Object.keys(r.top[i].changedFromDefault).length ? Object.entries(r.top[i].changedFromDefault).map(([k, v]) => `${k}=${v}`).join(', ') : 'defaults'} · exp ${d.e}`, i + 1))
      for (const rep of rr.reports) for (const pk of rep.picks) {
        const row = rows[Number(pk.key)]
        pk.extra = { inputs: row.inputs, changedFromDefault: Object.fromEntries(Object.entries(row.inputs).filter(([k, v]) => v !== defaults[k])) }
        if (pk.rank !== 1 || !comboCtx) continue
        const sf = comboCtx.scriptFor({ tr: [], raw: row.trades, e: row.e, inputs: row.inputs, lo: win.lo, split: win.split, hi: win.hi })
        if (!sf) continue
        await yieldNow()
        try {
          const expiryMin = Math.max(1, Math.round(row.e * opt.barMinutes))
          const g = composeRegimeScript({ script: sf.script, decls: sf.decls, inputs: sf.inputs, expiryMin, regime: rep.regime, header: [
            `Fuzz Lab - best setting for the ${rep.title.toUpperCase()} regime`,
            `asset ${opt.asset ?? '?'} | expiry ${expiryMin} min (${row.e} bar${row.e === 1 ? '' : 's'}) | ${labelOf(row)} | verdict ${pk.verdict.replace(/-/g, ' ')} | holdout ${pct(pk.holdout.winRate)} on ${pk.holdout.trades} trades (same setting in every regime: ${pct(pk.overall.holdoutWinRate)} on ${pk.overall.holdoutTrades}), breakeven ${pct(be)}`,
            'The signal only counts while the Regime tab classifier reads this regime on the signal bar (input regimeOnly; "any" = off). Run it on OTHER pairs and days, then shadow-trade it, before trusting it.',
          ] })
          let verified: NonNullable<RegimePick['script']>['verified'] = null
          let error: string | undefined
          if (g.signalLines === 0) error = 'the script has no `call when` / `put when` line, so the regime gate could not be attached'
          else {
            try {
              const run = comboCtx.runScript(g.script, row.e, undefined, `regime:${rep.regime}`)
              if (run) {
                const t = comboCtx.thin(run, row.e), w1 = t.filter((x) => x.win).length
                const kept = rr.kept.get(`${rep.regime}:1`) ?? [], nw = kept.filter((x) => x.win).length
                verified = { match: t.length === kept.length && w1 === nw, searchTrades: kept.length, scriptTrades: t.length, searchWins: nw, scriptWins: w1 }
              } else error = 'the gated script did not run'
            } catch { error = 'the gated script ran over the time limit, so it could not be verified' }
          }
          pk.script = { script: g.script, verified, ...(error ? { error } : {}) }
        } catch { /* a pick without a script is still a result */ }
      }
      let combine: RegimeCombine | undefined
      try {
        const have = REGIME_IDS.filter((id) => rr.rawIn.has(`${id}:1`)).map((id) => ({ regime: id, e: rr.rawIn.get(`${id}:1`)!.e, rawIn: rr.rawIn.get(`${id}:1`)!.raw, script: rr.reports.find((x) => x.regime === id)?.picks[0]?.script?.script ?? '' }))
        const avail = have.filter((h) => h.script)
        let verified: RegimeCombine['verified'] = null
        if (avail.length >= 1 && comboCtx) {
          const cm = combineRegimeScripts(avail.map((h) => ({ regime: h.regime, script: h.script })))
          if (!cm.error) {
            setBudget(TRIAL_BUDGET_MS)
            try {
              // the backtester stops evaluating `maxBars` before the end, so the native side is cut at the same place
              const maxE = Math.max(...avail.map((h) => h.e))
              const bt = backtestMslScript(candles, cm.script, { asset: opt.asset, expiryBars: avail[0].e, warmupBars: opt.warmup, scriptExpiry: { barSeconds: opt.barMinutes * 60, maxBars: maxE }, runId: `fuzzmsl:rgc:${Date.now()}` })
              if (bt.ok) { const nat = avail.flatMap((h) => h.rawIn).filter((t) => t.index < candles.length - maxE); verified = { match: bt.trades.length === nat.length && bt.wins === nat.filter((t) => t.win).length, searchTrades: nat.length, scriptTrades: bt.trades.length, searchWins: nat.filter((t) => t.win).length, scriptWins: bt.wins } }
            } catch { verified = null } finally { clearBudget() }
          }
        }
        combine = { available: avail.map((h) => h.regime), subsets: subsetStats(have, win, opt.payout), verified, note: COMBINE_NOTE }
      } catch { combine = undefined }
      regime = { combine, reports: rr.reports, profiles, stoppedEarly: rr.stoppedEarly, note: `Every bar is labelled by the Regime tab's classifier using only the bars up to it (known when the signal candle closes). A setting counts in a regime only when its signal bar was in it. Same procedure as the main search over the ${rows.length} settings tried: ranked on training, best ${Math.min(opt.keep, rows.length)} carried to the unseen holdout; minimums scaled down to ${rr.thresholds.train} training and ${rr.thresholds.holdout} holdout trades because fewer trades fall inside one regime. A regime label describes the last 40 bars; it can flip on the next candle.` }
    } catch (err) { regime = { reports: [], profiles: [], stoppedEarly: false, note: `the regime search failed: ${err instanceof Error ? err.message : String(err)}` } }
  }
  const K = Math.min(opt.keep, rows.length)
  return {
    ok: true, kind, combos, comboNote, entryMods, entryNote, regime, inputs: decls, sweepable: sweep.map((d) => d.name), bars: n, trainBars: r.trainBars, holdoutBars: r.holdoutBars, trialsRun: run, trialsPlanned: planned, stoppedEarly,
    zDeflated: r.zDef, breakeven: be, baseline: r.baseline, top: r.top,
    note: `${slowSkipped ? `${slowSkipped} trial(s) were skipped because one run went over the ${Math.round(TRIAL_BUDGET_MS / 1000)} s per-run limit. ` : ''}The strategy's own defaults are the baseline. Settings were ranked on the first ${Math.round(opt.trainFrac * 100)}% of history, the best ${K} then scored on the unseen rest with a lower bound widened for ${K} candidates.`,
  }
}

/** what a ranked setting needs to be written out as a script: the script text, its input declarations, and the input values to bake in (null = this setting has no MSL form) */
interface ScriptFor { script: string; decls: MslInputDecl[]; inputs: Record<string, MslInputValue> }
interface TuneCtx {
  candles: Candle[]; opt: MslFuzzOpts; decls: MslInputDecl[]; be: number; barSec: number
  runScript: (script: string, e: number, inputs: Record<string, MslInputValue> | undefined, tag: string) => RowTrade[] | null
  thin: (a: RowTrade[], e: number) => RowTrade[]
  stat: (a: RowTrade[], i0: number, i1: number) => { trades: number; winRate: number | null; wins: number }
  scriptFor: (d: RankDetail) => ScriptFor | null
}
/** the replica of ONE ranked setting: the strategy written out as a script with THIS setting's own input values, its measured expiry and the out-of-sample-checked time filter */
function makeTune(c: TuneCtx) {
  const { candles, opt, decls, be, barSec, runScript, thin, stat } = c
  const inner = async (rep: MslFuzzReport, d: RankDetail, w: { lo: number; split: number; hi: number }): Promise<void> => {
    const sf = c.scriptFor(d)
    if (!sf) return
    const trainTrades = d.tr.filter((x) => x.index >= w.lo && x.index < w.split).map((x) => ({ time: candles[x.index].time + barSec, win: x.win }))
    const plan = chooseSkips(trainTrades, be)
    const expiryMin = Math.max(1, Math.round(d.e * opt.barMinutes))
    const hasSkips = plan.windows.length > 0 || plan.dow !== null
    const mk = (filterOn: boolean, header: string[]) => buildTunedScript({ script: sf.script, decls: sf.decls, inputs: sf.inputs, expiryMin, plan, filterOn, header })
    // 1) the tuned script with the filter OFF must reproduce what the search measured
    const off = mk(false, [])
    let verified: TunedScript['verified'] = null
    let offTrades: RowTrade[] | null = null
    try {
      offTrades = runScript(off.script, d.e, undefined, `tune0:${rep.rank}`)
      if (offTrades) {
        const t = thin(offTrades, d.e), w0 = t.filter((x) => x.win).length
        verified = { match: t.length === d.tr.length && w0 === d.tr.filter((x) => x.win).length, searchTrades: d.tr.length, scriptTrades: t.length, searchWins: d.tr.filter((x) => x.win).length, scriptWins: w0 }
      }
    } catch { /* too slow: reported below */ }
    // 2) with the filter ON, judged on the unseen holdout by actually running the script
    const hOff = stat(thin(offTrades ?? d.tr, d.e), w.split, w.hi)
    let hOn: { trades: number; winRate: number | null } | null = null
    let on = false
    let why = hasSkips ? '' : `no 2-hour block or weekday lost clearly in the training trades (${plan.basis}), so the filter windows are all switched off`
    if (hasSkips) {
      try {
        const onRun = runScript(mk(true, []).script, d.e, undefined, `tune1:${rep.rank}`)
        if (onRun) {
          const q = stat(thin(onRun, d.e), w.split, w.hi)
          hOn = { trades: q.trades, winRate: q.winRate }
          const kept = hOff.trades ? q.trades / hOff.trades : 0
          on = q.winRate !== null && hOff.winRate !== null && kept >= 0.6 && q.winRate >= hOff.winRate + 0.02
          why = on
            ? `skipping the hours chosen on the training slice raised the UNSEEN holdout win rate from ${pct(hOff.winRate)} to ${pct(q.winRate)} (${hOff.trades} -> ${q.trades} trades), so the filter ships ON`
            : `skipping the hours chosen on the training slice did not clearly help the unseen holdout (${pct(hOff.winRate)} on ${hOff.trades} trades without it, ${pct(q.winRate)} on ${q.trades} with it), so the filter ships OFF - it is still in the script as inputs`
        } else why = 'the filtered script could not be run, so the filter ships OFF'
      } catch { why = 'the filtered script ran over the time limit, so the filter ships OFF' }
    }
    const holdTxt = `holdout ${pct(rep.holdout.winRate)} on ${rep.holdout.trades} trades (lower bound ${pct(rep.holdout.low95)}), breakeven ${pct(be)}`
    const header = [
      'Fuzz Lab - tuned version of your script',
      `asset ${opt.asset ?? '?'} | ${opt.barMinutes < 1 ? `${opt.barMinutes * 60}s` : `${opt.barMinutes}m`} bars | expiry ${expiryMin} min (${d.e} bar${d.e === 1 ? '' : 's'}) | history ${candles.length} bars (train ${w.split - w.lo}, holdout ${w.hi - w.split})`,
      `verdict: ${rep.verdict.replace(/-/g, ' ')} | train ${pct(rep.train.winRate)} on ${rep.train.trades} trades | ${holdTxt}`,
      Object.keys(rep.changedFromDefault).length ? `tuned inputs: ${Object.entries(rep.changedFromDefault).map(([k, v]) => `${k} ${fmtV(defaultsOf(decls)[k])} -> ${fmtV(v)}`).join(', ')}` : 'tuned inputs: none - your own defaults were already the best setting found',
      `time filter: ${why || 'n/a'}`,
      'Caveats: the hours / weekday were picked from the training trades only and checked once on the holdout - a thin sample. Run it in the Backtest Lab on OTHER pairs and days, then shadow-trade it, before trusting it.',
    ]
    const final = mk(on, header)
    rep.tuned = { script: final.script, verified, changed: final.changed, filter: { plan, on, holdoutOff: { trades: hOff.trades, winRate: hOff.winRate }, holdoutOn: hOn, why }, signalLines: final.signalLines }
    if (final.signalLines === 0) rep.tuned.error = 'your script has no `call when` / `put when` line, so the time filter could not be attached - add `and fzHourOk` to your signal conditions by hand'
  
  }
  return async (rep: MslFuzzReport, d: RankDetail, w: { lo: number; split: number; hi: number }): Promise<void> => {
    try { await inner(rep, d, w) } catch (err) {
      // never lose the replica: write the inputs into the script even when the verified / time-filtered build could not run
      const sf = c.scriptFor(d)
      if (!sf) return
      const lines = sf.script.split('\n')
      for (const x of sf.decls) { const v = sf.inputs[x.name]; if (v === undefined || x.line < 1 || x.line > lines.length) continue; lines[x.line - 1] = lines[x.line - 1].replace(new RegExp(`^(\\s*input\\s+${x.name}\\s*=\\s*)("[^"]*"|\\S+)`), `$1${typeof v === 'string' ? JSON.stringify(v) : String(v)}`) }
      rep.tuned = { script: lines.join('\n'), verified: null, changed: [], filter: { plan: { windows: [], dow: null, basis: '' } as unknown as SkipPlan, on: false, holdoutOff: { trades: 0, winRate: null }, holdoutOn: null, why: 'the verified, time-filtered build could not be made' }, signalLines: 0, error: `the checks on this replica could not run (${err instanceof Error ? err.message : String(err)}); it is your script with this setting's inputs written in, unchecked` }
    }
  }
}

export async function runMslFuzz(
  candles: Candle[],
  o: Partial<MslFuzzOpts> & { script: string },
  hooks: { yieldNow?: () => Promise<void>; cancelled?: () => boolean; progress?: (p: FuzzProgress) => void } = {},
): Promise<MslFuzzResult> {
  const opt: MslFuzzOpts = { ...DEFAULT_MSL_FUZZ, ...o }
  const li = listScriptInputs(opt.script)
  if (!li.ok) return { ok: false, error: `script error: ${li.error}`, kind: 'msl', inputs: [], sweepable: [], bars: candles.length, trainBars: 0, holdoutBars: 0, trialsRun: 0, trialsPlanned: 0, stoppedEarly: false, zDeflated: 0, breakeven: 1 / (1 + opt.payout), baseline: null, top: [], note: '' }
  const decls = li.inputs
  // only inputs with a usable range are swept: numbers need min AND max, strings need options, booleans toggle
  const sweep: Sweepable[] = []
  const inferred: string[] = []
  for (const d of decls) {
    if (/^expir/i.test(d.name)) continue // the lab sweeps the expiry itself; an `expiry` input would only add meaningless trials
    if (d.type === 'number') {
      // an input with no min / max is still swept: a range of 0.4x - 2.5x around its default is inferred (reported in the note)
      let lo = d.min, hi = d.max
      const dv = Number(d.def)
      if ((lo === undefined || hi === undefined || !(hi > lo)) && Number.isFinite(dv) && dv !== 0) {
        const a = dv * 0.4, b = dv * 2.5
        const isInt = Number.isInteger(dv)
        lo = Math.min(a, b); hi = Math.max(a, b)
        if (isInt) { lo = Math.max(dv > 0 ? 1 : -Infinity, Math.floor(lo)); hi = Math.ceil(hi) }
        if (!(hi > lo)) continue
        inferred.push(d.name)
      }
      if (lo === undefined || hi === undefined || !(hi > lo)) continue
      const L = lo, H = hi
      const integral = Number.isInteger(L) && Number.isInteger(H) && Number.isInteger(Number(d.def))
      sweep.push({ name: d.name, def: d.def, draw: (r) => { const x = L + r() * (H - L); return integral ? Math.round(x) : Math.round(x * 100) / 100 } })
    } else if (d.type === 'boolean') sweep.push({ name: d.name, def: d.def, draw: (r) => r() < 0.5 })
    else if (d.type === 'string' && (d.options?.length ?? 0) > 1) sweep.push({ name: d.name, def: d.def, draw: (r) => d.options![Math.floor(r() * d.options!.length)] })
  }
  if (!sweep.length) return { ok: false, error: 'this script declares no inputs to sweep - add some (input len = 14), booleans, or string inputs with `options`', kind: 'msl', inputs: decls, sweepable: [], bars: candles.length, trainBars: 0, holdoutBars: 0, trialsRun: 0, trialsPlanned: 0, stoppedEarly: false, zDeflated: 0, breakeven: 1 / (1 + opt.payout), baseline: null, top: [], note: '' }
  const be = 1 / (1 + opt.payout), barSec = opt.barMinutes * 60
  const thin = (a: RowTrade[], e: number) => { const out: RowTrade[] = []; let busy = -1; for (const x of a) { if (x.index <= busy) continue; out.push(x); busy = x.index + e - 1 } return out }
  const runScript = (script: string, e: number, inputs: Record<string, MslInputValue> | undefined, tag: string): RowTrade[] | null => {
    setBudget(TRIAL_BUDGET_MS)
    try {
      const bt = backtestMslScript(candles, script, { asset: opt.asset, expiryBars: e, warmupBars: opt.warmup, inputs, runId: `fuzzmsl:${tag}` })
      if (!bt.ok) return null
      return bt.trades.map((x) => ({ index: x.index, win: x.win, dir: x.direction }))
    } finally { clearBudget() }
  }
  const stat = (a: RowTrade[], i0: number, i1: number) => { const q = a.filter((x) => x.index >= i0 && x.index < i1); return { trades: q.length, winRate: q.length ? q.filter((x) => x.win).length / q.length : null, wins: q.filter((x) => x.win).length } }
  const tune = makeTune({ candles, opt, decls, be, barSec, runScript, thin, stat, scriptFor: (d) => ({ script: opt.script, decls, inputs: d.inputs }) })
  const res = await sampleAndRank('msl', candles, decls, sweep, opt, (inputs, e, tag) => runScript(opt.script, e, inputs, tag), hooks, tune, { scriptFor: (d) => ({ script: opt.script, decls, inputs: d.inputs }), runScript, thin })
  if (inferred.length && res.ok) res.note = `Inputs without a min / max were swept over 0.4x - 2.5x of their default: ${inferred.join(', ')}. ${res.note}`
  return res
}
const fmtV = (v: MslInputValue | undefined) => (typeof v === 'string' ? `"${v}"` : String(v))
const defaultsOf = (decls: MslInputDecl[]): Record<string, MslInputValue> => Object.fromEntries(decls.map((d) => [d.name, d.def]))

/** Strategy Lab strategies (strategies/builtin.ts): sweep the strategy's own params within their declared min / max / step (or select options) */
export async function runStrategyFuzz(
  candles: Candle[],
  o: Partial<MslFuzzOpts> & { strategyId: string; tf: Timeframe; asset: string },
  hooks: { yieldNow?: () => Promise<void>; cancelled?: () => boolean; progress?: (p: FuzzProgress) => void } = {},
): Promise<MslFuzzResult> {
  const opt: MslFuzzOpts = { ...DEFAULT_MSL_FUZZ, warmup: 220, ...o, script: '' }
  let def
  try { def = resolveStrategyDef(o.strategyId) } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), kind: 'strategy', inputs: [], sweepable: [], bars: candles.length, trainBars: 0, holdoutBars: 0, trialsRun: 0, trialsPlanned: 0, stoppedEarly: false, zDeflated: 0, breakeven: 1 / (1 + opt.payout), baseline: null, top: [], note: '' }
  }
  const defs = defaultParams(def)
  const sweep: Sweepable[] = []
  for (const p of def.params) {
    if (p.type === 'number' && p.min !== undefined && p.max !== undefined && p.max > p.min) {
      const step = p.step && p.step > 0 ? p.step : Number.isInteger(p.min) && Number.isInteger(p.max) ? 1 : (p.max - p.min) / 20
      const cells = Math.max(1, Math.floor((p.max - p.min) / step + 1e-9))
      sweep.push({ name: p.key, def: defs[p.key], draw: (r) => { const v = p.min! + Math.floor(r() * (cells + 1)) * step; return Math.round(Math.min(p.max!, v) * 1e6) / 1e6 } })
    } else if (p.type === 'select' && (p.options?.length ?? 0) > 1) sweep.push({ name: p.key, def: defs[p.key], draw: (r) => p.options![Math.floor(r() * p.options!.length)].value })
  }
  const decls: MslInputDecl[] = def.params.map((p) => ({ name: p.key, type: p.type === 'number' ? 'number' : 'string', def: defs[p.key], min: p.min, max: p.max, options: p.options?.map((x) => x.value), label: p.label, line: 0 }))
  if (!sweep.length) return { ok: false, error: `"${def.name}" has no numeric parameter with a min and max, or select with options, to sweep`, kind: 'strategy', inputs: decls, sweepable: [], bars: candles.length, trainBars: 0, holdoutBars: 0, trialsRun: 0, trialsPlanned: 0, stoppedEarly: false, zDeflated: 0, breakeven: 1 / (1 + opt.payout), baseline: null, top: [], note: '' }
  const barSec = opt.barMinutes * 60
  const at = new Map<number, number>()
  candles.forEach((c, i) => at.set(c.time, i))
  // a Strategy Lab strategy that has a native MSL form gets its own replica script per ranked setting (its params baked in as input defaults); the rest report the values only
  const be = 1 / (1 + opt.payout)
  const runScript = (script: string, e: number, inputs: Record<string, MslInputValue> | undefined, tag: string): RowTrade[] | null => {
    setBudget(TRIAL_BUDGET_MS)
    try {
      const bt = backtestMslScript(candles, script, { asset: opt.asset, expiryBars: e, warmupBars: opt.warmup, inputs, runId: `fuzzstr:${tag}` })
      return bt.ok ? bt.trades.map((x) => ({ index: x.index, win: x.win, dir: x.direction })) : null
    } finally { clearBudget() }
  }
  const thin = (a: RowTrade[], e: number) => { const out: RowTrade[] = []; let busy = -1; for (const x of a) { if (x.index <= busy) continue; out.push(x); busy = x.index + e - 1 } return out }
  const stat = (a: RowTrade[], i0: number, i1: number) => { const q = a.filter((x) => x.index >= i0 && x.index < i1); return { trades: q.length, winRate: q.length ? q.filter((x) => x.win).length / q.length : null, wins: q.filter((x) => x.win).length } }
  const tune = MSL_CONVERTIBLE.includes(o.strategyId)
    ? makeTune({ candles, opt, decls, be, barSec, runScript, thin, stat, scriptFor: (d) => {
        const g = strategyToMsl(o.strategyId, d.inputs as Record<string, number | string>, d.e)
        if (!g.ok) return null
        const li = listScriptInputs(g.script)
        return li.ok ? { script: g.script, decls: li.inputs, inputs: {} } : null
      } })
    : undefined
  return sampleAndRank('strategy', candles, decls, sweep, opt, (inputs, e) => {
    const params = { ...defs, ...inputs } as Record<string, number | string>
    const bt = labBacktest(candles, o.asset, o.tf, { strategy: o.strategyId, params, mode: 'binary', payout: opt.payout, expiryBars: e, warmupBars: opt.warmup, amount: 1, startEquity: 1e12 }) // equity must never run out: the lab backtester STOPS trading when it does, which would silently cut a losing setting's history short
    const out: RowTrade[] = []
    for (const t of bt.trades) {
      if (t.status === 'push' || t.entryTs === undefined) continue
      const idx = at.get(t.entryTs - barSec)
      if (idx === undefined) continue
      out.push({ index: idx, win: t.status === 'won', dir: t.side })
    }
    return out
  }, hooks, tune, { scriptFor: (d) => {
    if (!MSL_CONVERTIBLE.includes(o.strategyId)) return null
    const g = strategyToMsl(o.strategyId, d.inputs as Record<string, number | string>, d.e)
    if (!g.ok) return null
    const li = listScriptInputs(g.script)
    return li.ok ? { script: g.script, decls: li.inputs, inputs: {} } : null
  }, runScript, thin })
}
