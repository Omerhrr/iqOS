// IQAIR//OS - CROSS-PAIR READS (`pair.*` in MSL): another pair's candle at the SAME minute, the price a cross should have from its two dollar pairs, and which of the two
// currencies did the moving. Every read is looked up by the TIME of one of this pair's own closed bars, so it can never see a later price than the evaluated bar.
export interface LinkBar { open: number; high: number; low: number; close: number; volume: number; time: number }
/** the named pair's newest bar that opened at or before `timeSec`; undefined = no candles for that pair / none that old */
export type BarAt = (asset: string, timeSec: number) => LinkBar | undefined

/** the seven dollar pairs every currency is valued through; `inv` = the dollar is the base (USDJPY) */
export const USD_LEGS: Record<string, { pair: string; inv: boolean }> = {
  EUR: { pair: 'EURUSD', inv: false }, GBP: { pair: 'GBPUSD', inv: false }, AUD: { pair: 'AUDUSD', inv: false }, NZD: { pair: 'NZDUSD', inv: false },
  JPY: { pair: 'USDJPY', inv: true }, CHF: { pair: 'USDCHF', inv: true }, CAD: { pair: 'USDCAD', inv: true },
}
export const USD_PAIRS = Object.values(USD_LEGS).map((l) => l.pair)
const CCYS = ['USD', ...Object.keys(USD_LEGS)]

/** "EURGBP" / "EUR/GBP" -> its two currencies; null for anything else (OTC twins follow their own generated price, so they have no triangle) */
export function splitPair(asset: string | undefined): { base: string; quote: string } | null {
  const m = /^([A-Z]{3})\/?([A-Z]{3})$/.exec((asset ?? '').toUpperCase())
  return m && m[1] !== m[2] && CCYS.includes(m[1]) && CCYS.includes(m[2]) ? { base: m[1], quote: m[2] } : null
}
/** the pairs a script's pair.* calls need, so a backtest can load them first: literal tickers, plus the dollar pairs when it asks for a fair price or a currency move */
export function pairsNeeded(script: string, asset: string): string[] {
  const code = script.replace(/#.*$/gm, '')
  const out = new Set<string>()
  for (const m of code.matchAll(/\b(?:smt|xp|pair)\s*\.\s*\w+\s*\(\s*["']([^"']+)["']/g)) if (out.size < 6) out.add(m[1].trim())
  const sp = splitPair(asset)
  if (/\bpair\s*\.\s*(?:base|quote)Move\s*\(/.test(code)) USD_PAIRS.forEach((p) => out.add(p))
  else if (sp && /\bpair\s*\.\s*(?:fair|gap|ok)\s*\(/.test(code)) [sp.base, sp.quote].forEach((c) => USD_LEGS[c] && out.add(USD_LEGS[c].pair))
  return [...out]
}

/** A bar further back may be carried over a few silent minutes; the NEWEST one must be the very same minute, or an old quote would look like a gap. */
export function fresh(bar: LinkBar | undefined, timeSec: number, barSec: number, newest: boolean): LinkBar | undefined {
  return bar && timeSec - bar.time <= (newest ? 0 : 5 * barSec) ? bar : undefined
}
/** one unit of a currency in dollars at that bar */
function usdValue(ccy: string, at: (pair: string) => LinkBar | undefined): number | undefined {
  if (ccy === 'USD') return 1
  const leg = USD_LEGS[ccy], c = leg && at(leg.pair)?.close
  return c && c > 0 ? (leg.inv ? 1 / c : c) : undefined
}
/** what a cross should cost from its two dollar pairs (EURGBP = EURUSD / GBPUSD); undefined for a dollar pair, which has no triangle */
export function fairPrice(asset: string | undefined, at: (pair: string) => LinkBar | undefined): number | undefined {
  const sp = splitPair(asset)
  if (!sp || sp.base === 'USD' || sp.quote === 'USD') return undefined
  const b = usdValue(sp.base, at), q = usdValue(sp.quote, at)
  return b && q ? b / q : undefined
}
/** how far one currency moved against the average of all eight between two bars, in 1/100 of a percent. base minus quote = the pair's own (fair) move */
export function currencyMove(ccy: string, from: (pair: string) => LinkBar | undefined, to: (pair: string) => LinkBar | undefined): number | undefined {
  let sum = 0, own: number | undefined
  for (const c of CCYS) {
    const a = usdValue(c, from), b = usdValue(c, to)
    if (!a || !b) return undefined
    const r = Math.log(b / a)
    sum += r
    if (c === ccy) own = r
  }
  return own === undefined ? undefined : (own - sum / CCYS.length) * 10_000
}
/** newest index whose time is <= t (ascending), -1 = none */
export function lastAtOrBefore(n: number, get: (i: number) => number, t: number): number {
  let lo = 0, hi = n
  while (lo < hi) { const m = (lo + hi) >> 1; if (get(m) <= t) lo = m + 1; else hi = m }
  return lo - 1
}
