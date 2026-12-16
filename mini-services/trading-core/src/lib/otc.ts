// IQAIR//OS - ONE place that decides whether a ticker is an OTC (broker-generated) feed.
//
// The broker has used several spellings across API generations - EURUSD-OTC, EURUSD_otc, EURUSD-otc, EURUSD(OTC), EURUSD OTC, EURUSDOTC - and the
// kernel used to test only the exact text "-OTC" (case sensitive). Every other spelling counted as a REAL pair, so a "REAL only" trader happily
// traded it and an "OTC only" trader skipped it. The sidecar already treats all of those as one family (live/iqair_sidecar.py _is_otc_ticker); this is the
// same rule for the kernel.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// THE OTC MAP. Some broker OTC pairs carry no "OTC" in their name (USDBDT, HBARUSD ...), so spelling alone cannot decide. The operator marks pairs by hand in the OTC Map
// tab (GET /otc_map): 'otc' or 'real'. A mark ALWAYS wins over the name rule and over the instrument's own flag; an unmarked pair falls back to the name rule.
// Every OTC test in the kernel goes through isOtcTicker / assetIsOtc, so a mark changes what every trader, the order guard and the OTC services see.
// Stored in data/otc_marks.json (older data/otc_extra.json entries are read as 'otc' marks).
export type OtcMark = 'otc' | 'real'
const DIR = join(process.cwd(), 'data')
const MARKS_PATH = join(DIR, 'otc_marks.json')
const LEGACY_PATH = join(DIR, 'otc_extra.json')
const marks = new Map<string, OtcMark>()
try {
  if (existsSync(MARKS_PATH)) {
    const raw = JSON.parse(readFileSync(MARKS_PATH, 'utf8')) as { marks?: Record<string, unknown> }
    for (const [t, v] of Object.entries(raw.marks ?? {})) if (v === 'otc' || v === 'real') marks.set(t.toUpperCase(), v)
  } else if (existsSync(LEGACY_PATH)) {
    const raw = JSON.parse(readFileSync(LEGACY_PATH, 'utf8')) as { tickers?: unknown }
    for (const t of Array.isArray(raw.tickers) ? raw.tickers : []) if (typeof t === 'string' && t.trim()) marks.set(t.trim().toUpperCase(), 'otc')
  } else for (const t of ['USDBDT', 'HBARUSD']) marks.set(t, 'otc')
} catch { /* start with no marks */ }

function saveMarks(): void {
  try { mkdirSync(DIR, { recursive: true }); writeFileSync(MARKS_PATH, JSON.stringify({ marks: Object.fromEntries([...marks].sort()) }, null, 2)) } catch { /* in-memory only */ }
}
export function getOtcMark(ticker: string | null | undefined): OtcMark | undefined { return marks.get(String(ticker ?? '').toUpperCase().trim()) }
export function listOtcMarks(): Record<string, OtcMark> { return Object.fromEntries(marks) }
/** set (or with null clear) the mark of one or many tickers; returns how many changed */
export function setOtcMarks(tickers: string[], value: OtcMark | null): number {
  let n = 0
  for (const t of tickers) {
    const u = String(t).trim().toUpperCase()
    if (!u) continue
    if (value === null) { if (marks.delete(u)) n++ } else if (marks.get(u) !== value) { marks.set(u, value); n++ }
  }
  if (n) saveMarks()
  return n
}
// older API kept so callers written against the first version still work
export function listExtraOtc(): string[] { return [...marks].filter(([, v]) => v === 'otc').map(([k]) => k).sort() }
export function setExtraOtc(add: string[] = [], remove: string[] = []): string[] { setOtcMarks(add, 'otc'); setOtcMarks(remove, null); return listExtraOtc() }

/** the NAME rule alone (no marks): any OTC spelling */
export function nameLooksOtc(ticker: string | null | undefined): boolean {
  const u = String(ticker ?? '').toUpperCase().trim()
  if (!u) return false
  return /OTC\)?$/.test(u) || /[-_ (]OTC[-_ )]/.test(u)
}

/** the operator's mark if there is one, else the name rule */
export function isOtcTicker(ticker: string | null | undefined): boolean {
  const m = getOtcMark(ticker)
  if (m) return m === 'otc'
  return nameLooksOtc(ticker)
}

export type MarketScope = 'all' | 'real' | 'otc'

/** the instrument's own `otc` flag OR the name test (a flag set from an old, suffix-only rule must never hide an OTC spelling) */
export function assetIsOtc(a: { ticker: string; otc?: boolean | null }): boolean {
  const m = getOtcMark(a.ticker)
  if (m) return m === 'otc'
  return Boolean(a.otc) || nameLooksOtc(a.ticker)
}

/** does this pair belong to the trader's Feed-family setting? 'all' = both, 'real' = no OTC feed at all, 'otc' = OTC feeds only */
export function inMarketScope(scope: string | undefined, a: { ticker: string; otc?: boolean | null }): boolean {
  if (scope !== 'real' && scope !== 'otc') return true
  return (scope === 'otc') === assetIsOtc(a)
}

/** the real-market name of an OTC ticker (any spelling): EURUSD_otc -> EURUSD. Non-OTC tickers come back unchanged. */
export function otcBase(ticker: string): string {
  const t = String(ticker ?? '')
  if (!nameLooksOtc(t)) return t
  return t.replace(/\s*\(?[-_ ]?otc\)?\s*$/i, '').replace(/[-_ ]otc(?=[-_ )])/i, '')
}
