// IQAIR//OS - "only trade this market regime" for the Backtest Lab (single / optimize / walk-forward / asset sweep), the MSL + meta backtests and the Replay Lab.
// A signal counts only when the regime AT THE SIGNAL BAR was one of the wanted ones. The label of bar i is computed from candles up to and including bar i
// (no look-ahead), with the Regime tab's own classifier (analytics/regimescan.ts) - the same one the live traders' regime filter uses (lib/regimeFilter.ts):
//   up / down / range  - classifyRegimeRow on the last 140 closed bars
//   reverse            - isReversing on the last 60 closed bars (a clean leg that has just turned against itself)
// A bar the classifier cannot read (too little history) or calls noise belongs to no bucket, so it never passes while the filter is on.
// The per-bar labels are expensive (one classification per bar), so they are computed ONCE per candle array and reused by every parameter combination.

import type { Candle } from '../types'
import { classifyRegimeRow, isReversing, MIN_BARS } from '../analytics/regimescan'
import { cleanRegimeWants, type RegimeWant } from '../lib/regimeFilter'

export interface RegimeSliceFilter { wants: RegimeWant[] }

const LOOKBACK = 140
const REV_LOOKBACK = MIN_BARS

/** accepts `['up','reverse']` or `{wants:[...]}` or `{regimes:[...]}`; undefined = off */
export function cleanRegimeSlice(raw: unknown): RegimeSliceFilter | undefined {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? ((raw as { wants?: unknown; regimes?: unknown }).wants ?? (raw as { regimes?: unknown }).regimes) : undefined
  const wants = cleanRegimeWants(arr)
  return wants && wants.length ? { wants } : undefined
}
export function regimeSliceActive(f?: RegimeSliceFilter): f is RegimeSliceFilter { return !!f && f.wants.length > 0 }

interface Codes { kind: Int8Array; rev: Uint8Array }
const KIND_CODE: Record<string, number> = { 'trend-up': 0, 'trend-down': 1, ranging: 2, noise: 3 }
const byArray = new WeakMap<Candle[], Codes>()
const byKey = new Map<string, Codes>()

export function regimeCodes(candles: Candle[]): Codes {
  const hit = byArray.get(candles)
  if (hit) return hit
  const n = candles.length
  const key = n ? `${n}|${candles[0].time}|${candles[n - 1].time}|${candles[n - 1].close}` : '0'
  const k = byKey.get(key)
  if (k) { byArray.set(candles, k); return k }
  const kind = new Int8Array(n).fill(-1)
  const rev = new Uint8Array(n)
  for (let i = MIN_BARS - 1; i < n; i++) {
    const row = classifyRegimeRow(candles.slice(Math.max(0, i + 1 - LOOKBACK), i + 1))
    kind[i] = row ? KIND_CODE[row.regime] ?? -1 : -1
    rev[i] = isReversing(candles.slice(i + 1 - REV_LOOKBACK, i + 1)) ? 1 : 0
  }
  const codes = { kind, rev }
  byArray.set(candles, codes)
  byKey.set(key, codes)
  if (byKey.size > 8) byKey.delete(byKey.keys().next().value as string)
  return codes
}

/** 1 = a signal on this bar may trade */
export function regimeMask(candles: Candle[], f: RegimeSliceFilter): Uint8Array {
  const { kind, rev } = regimeCodes(candles)
  const wantUp = f.wants.includes('up'), wantDown = f.wants.includes('down'), wantRange = f.wants.includes('range'), wantRev = f.wants.includes('reverse')
  const out = new Uint8Array(candles.length)
  for (let i = 0; i < out.length; i++) {
    const k = kind[i]
    out[i] = (wantUp && k === 0) || (wantDown && k === 1) || (wantRange && k === 2) || (wantRev && rev[i] === 1) ? 1 : 0
  }
  return out
}

/** the filter echoed back in a result, with how many signals it dropped */
export function regimeSliceReport(f: RegimeSliceFilter, skipped: number): { wants: RegimeWant[]; skipped: number } { return { wants: f.wants, skipped } }
