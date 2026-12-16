// IQAIR//OS - ONE place that decides whether a ticker is an OTC (broker-generated) feed.
//
// The broker has used several spellings across API generations - EURUSD-OTC, EURUSD_otc, EURUSD-otc, EURUSD(OTC), EURUSD OTC, EURUSDOTC - and the
// kernel used to test only the exact text "-OTC" (case sensitive). Every other spelling counted as a REAL pair, so a "REAL only" trader happily
// traded it and an "OTC only" trader skipped it. The sidecar already treats all of those as one family (live/iqair_sidecar.py _is_otc_ticker); this is the
// same rule for the kernel.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Some broker OTC pairs carry NO "OTC" in their name at all (USDBDT, HBARUSD ...). Those cannot be told apart by spelling, so the operator keeps an explicit list
// (data/otc_extra.json, edited through GET|POST /otc_extra). Every OTC test in the kernel goes through isOtcTicker below, so a listed ticker is OTC everywhere.
const EXTRA_PATH = join(process.cwd(), 'data', 'otc_extra.json')
const EXTRA_DEFAULTS = ['USDBDT', 'HBARUSD']
const extraOtc = new Set<string>()
try {
  if (existsSync(EXTRA_PATH)) {
    const raw = JSON.parse(readFileSync(EXTRA_PATH, 'utf8')) as { tickers?: unknown }
    for (const t of Array.isArray(raw.tickers) ? raw.tickers : []) if (typeof t === 'string' && t.trim()) extraOtc.add(t.trim().toUpperCase())
  } else for (const t of EXTRA_DEFAULTS) extraOtc.add(t)
} catch { for (const t of EXTRA_DEFAULTS) extraOtc.add(t) }

function saveExtra(): void {
  try { mkdirSync(join(process.cwd(), 'data'), { recursive: true }); writeFileSync(EXTRA_PATH, JSON.stringify({ tickers: [...extraOtc].sort() }, null, 2)) } catch { /* in-memory only */ }
}
export function listExtraOtc(): string[] { return [...extraOtc].sort() }
export function setExtraOtc(add: string[] = [], remove: string[] = []): string[] {
  for (const t of add) { const u = String(t).trim().toUpperCase(); if (u) extraOtc.add(u) }
  for (const t of remove) extraOtc.delete(String(t).trim().toUpperCase())
  saveExtra()
  return listExtraOtc()
}

/** true for any OTC spelling of a ticker, or a ticker on the operator's OTC list */
export function isOtcTicker(ticker: string | null | undefined): boolean {
  const u = String(ticker ?? '').toUpperCase().trim()
  if (!u) return false
  if (extraOtc.has(u)) return true
  return /OTC\)?$/.test(u) || /[-_ (]OTC[-_ )]/.test(u)
}

export type MarketScope = 'all' | 'real' | 'otc'

/** the instrument's own `otc` flag OR the name test (a flag set from an old, suffix-only rule must never hide an OTC spelling) */
export function assetIsOtc(a: { ticker: string; otc?: boolean | null }): boolean {
  return Boolean(a.otc) || isOtcTicker(a.ticker)
}

/** does this pair belong to the trader's Feed-family setting? 'all' = both, 'real' = no OTC feed at all, 'otc' = OTC feeds only */
export function inMarketScope(scope: string | undefined, a: { ticker: string; otc?: boolean | null }): boolean {
  if (scope !== 'real' && scope !== 'otc') return true
  return (scope === 'otc') === assetIsOtc(a)
}

/** the real-market name of an OTC ticker (any spelling): EURUSD_otc -> EURUSD. Non-OTC tickers come back unchanged. */
export function otcBase(ticker: string): string {
  const t = String(ticker ?? '')
  if (!isOtcTicker(t)) return t
  return t.replace(/\s*\(?[-_ ]?otc\)?\s*$/i, '').replace(/[-_ ]otc(?=[-_ )])/i, '')
}
