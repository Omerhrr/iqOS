// IQAIR//OS - ONE place that decides whether a ticker is an OTC (broker-generated) feed.
//
// The broker has used several spellings across API generations - EURUSD-OTC, EURUSD_otc, EURUSD-otc, EURUSD(OTC), EURUSD OTC, EURUSDOTC - and the
// kernel used to test only the exact text "-OTC" (case sensitive). Every other spelling counted as a REAL pair, so a "REAL only" trader happily
// traded it and an "OTC only" trader skipped it. The sidecar already treats all of those as one family (live/iqair_sidecar.py _is_otc_ticker); this is the
// same rule for the kernel.

/** true for any OTC spelling of a ticker */
export function isOtcTicker(ticker: string | null | undefined): boolean {
  const u = String(ticker ?? '').toUpperCase().trim()
  if (!u) return false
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
