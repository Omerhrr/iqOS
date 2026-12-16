// IQAIR//OS - the REGIME FILTER every trader can use: only pairs whose current regime is one of the wanted ones (uptrend / downtrend / ranging) are fed
// to the trader's strategy. The classifier is the Regime tab's own (analytics/regimescan.ts, last 40 closed candles of the chosen timeframe), so a pair listed
// under "Trending up" on that tab is exactly a pair this filter lets through for "up".
//
// Fail-closed: a pair with too little history, or one the classifier calls NOISE, is not in any of the three buckets and is therefore filtered out
// whenever the filter is on. An empty / missing wanted list = filter off = nothing changes.

import type { Timeframe } from '../types'
import { ALL_TIMEFRAMES } from '../types'
import type { RegimeKind } from '../analytics/regimescan'

export type RegimeWant = 'up' | 'down' | 'range' | 'reverse'
export const REGIME_WANTS: RegimeWant[] = ['up', 'down', 'range', 'reverse']

export interface RegimeFilterConfig {
  /** which regimes are allowed; empty / undefined = filter off */
  regimeFilter?: RegimeWant[]
  /** timeframe the regime is read on; undefined / '' = the trader's own timeframe */
  regimeTf?: string
}

const KIND_TO_WANT: Record<RegimeKind, RegimeWant | null> = { 'trend-up': 'up', 'trend-down': 'down', ranging: 'range', noise: null }

/** validate a patch value: unknown entries dropped, duplicates removed, order fixed. Returns undefined (= off) when nothing valid is left. */
export function cleanRegimeWants(v: unknown): RegimeWant[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out = REGIME_WANTS.filter((w) => v.includes(w))
  return out.length ? out : undefined
}

export function cleanRegimeTf(v: unknown): string | undefined {
  const s = String(v ?? '').trim()
  return s && (ALL_TIMEFRAMES as string[]).includes(s) ? s : undefined
}

/** the minimum the filter needs from the Regime scan plugin */
export interface RegimeReader {
  regimeOf(asset: string, tf: string): RegimeKind | null
  /** true when the pair's prior leg has just turned against itself (see analytics/regimescan.ts isReversing); optional so older readers still work */
  reversingOf?(asset: string, tf: string): boolean
}

export function regimeFilterOn(cfg: RegimeFilterConfig): boolean { return Boolean(cfg.regimeFilter && cfg.regimeFilter.length) }

/** does this pair's regime on `fallbackTf` (or the configured regimeTf) match one of the wanted regimes? Always true when the filter is off or no reader is available is NOT assumed:
 *  with the filter ON and no reader the pair is refused (fail closed), because letting everything through would silently ignore the user's setting. */
export function regimeAllows(reader: RegimeReader | undefined, asset: string, cfg: RegimeFilterConfig, fallbackTf: string): boolean {
  if (!regimeFilterOn(cfg)) return true
  if (!reader) return false
  const tf = cfg.regimeTf || fallbackTf
  const wanted = cfg.regimeFilter as RegimeWant[]
  if (wanted.includes('reverse')) {
    let rev = false
    try { rev = reader.reversingOf ? reader.reversingOf(asset, tf) : false } catch { rev = false }
    if (rev) return true
  }
  let kind: RegimeKind | null = null
  try { kind = reader.regimeOf(asset, tf) } catch { kind = null }
  const want = kind ? KIND_TO_WANT[kind] : null
  return want !== null && wanted.includes(want)
}

/** a short plain-language description for status lines */
export function describeRegimeFilter(cfg: RegimeFilterConfig, fallbackTf: string): string {
  if (!regimeFilterOn(cfg)) return 'off'
  const names: Record<RegimeWant, string> = { up: 'uptrend', down: 'downtrend', range: 'ranging', reverse: 'reversing' }
  return `${(cfg.regimeFilter as RegimeWant[]).map((w) => names[w]).join(' / ')} on ${cfg.regimeTf || fallbackTf}`
}
