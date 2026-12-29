// IQAIR//OS - OUR OWN GAMMA EXPOSURE. Dealers sell options to traders and hedge by trading the coin. Where they are LONG gamma they buy dips and sell rallies (moves get damped);
// where they are SHORT gamma they must chase the price (moves run on). Exchanges do not publish who holds what, but every option trade says which side was the taker,
// so the dealers' book is taken to be the opposite of everything takers have bought and sold. It is an ESTIMATE: positions opened before the lookback are unknown, and some takers are dealers.
export const SNAP_SEC = 1800
/** a day's option trades, added up: per half hour and contract the coins takers bought minus sold, with the last implied volatility (%), and the coin's price at the end of each half hour */
export interface FlowDay { rows: [slot: number, contract: string, net: number, iv: number][]; px: [slot: number, price: number][] }
export interface OptTrade { instrument: string; side: 'buy' | 'sell'; amount: number; iv: number; index: number; ts: number }
export interface GexSnap { time: number; price: number; /** dealers' gamma, $ million of the coin they trade per 1% move; > 0 = damping */ net: number; /** the same without signs */ gross: number; /** price where net changes sign, 0 = none within 15% */ flip: number; /** strike with the most damping gamma above / below the price, 0 = none */ up: number; down: number }

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
/** BTC-24APR26-72000-C -> strike and expiry (08:00 UTC, seconds). Calls and puts have the same gamma. */
export function parseContract(name: string): { strike: number; expiry: number } | null {
  const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-[CP]$/.exec(name), mo = m ? MONTHS.indexOf(m[2]) : -1
  return m && mo >= 0 ? { strike: Number(m[4]), expiry: Date.UTC(2000 + Number(m[3]), mo, Number(m[1]), 8) / 1000 } : null
}

export function addUpDay(trades: OptTrade[], dayStart: number): FlowDay {
  const m = new Map<string, FlowDay['rows'][number]>(), px = new Map<number, number>()
  for (const t of [...trades].sort((a, b) => a.ts - b.ts)) {
    const slot = Math.floor((t.ts / 1000 - dayStart) / SNAP_SEC), k = `${slot} ${t.instrument}`, r = m.get(k) ?? [slot, t.instrument, 0, 0]
    r[2] += t.side === 'buy' ? t.amount : -t.amount
    if (t.iv > 1 && t.iv < 500) r[3] = t.iv
    m.set(k, r); if (t.index > 0) px.set(slot, t.index)
  }
  return { rows: [...m.values()].map((r) => [r[0], r[1], Math.round(r[2] * 1e4) / 1e4, Math.round(r[3] * 10) / 10]), px: [...px] }
}

interface Held { strike: number; expiry: number; dealer: number; iv: number }
/** $ of coin to trade per 1% move for ONE coin of options: gamma * S^2 / 100 */
export function dollarGamma(S: number, strike: number, volSqrtT: number): number {
  const d1 = Math.log(S / strike) / volSqrtT + volSqrtT / 2
  return (0.3989422804 * Math.exp(-d1 * d1 / 2) * S) / volSqrtT / 100
}

/** the dealers' book followed trade by trade; snapshots in time order */
export class DealerBook {
  private held = new Map<string, Held>()
  price = 0
  add(rows: FlowDay['rows']): void {
    for (const [, name, net, iv] of rows) {
      let h = this.held.get(name)
      if (!h) { const p = parseContract(name); if (!p) continue; this.held.set(name, h = { ...p, dealer: 0, iv: 60 }) }
      h.dealer -= net; if (iv) h.iv = iv
    }
  }
  snap(time: number): GexSnap | null {
    const S = this.price, live: [K: number, v: number, q: number][] = []
    for (const [k, h] of this.held) {
      if (h.expiry <= time) { this.held.delete(k); continue }
      if (Math.abs(h.dealer) > 0.05) live.push([h.strike, (h.iv / 100) * Math.sqrt(Math.max(3600, h.expiry - time) / 31_536_000), h.dealer])
    }
    if (!(S > 0) || !live.length) return null
    const at = (p: number) => { let s = 0; for (const [K, v, q] of live) s += q * dollarGamma(p, K, v); return s }
    const strikes = new Map<number, number>()
    let net = 0, gross = 0
    for (const [K, v, q] of live) { const g = q * dollarGamma(S, K, v); net += g; gross += Math.abs(g); strikes.set(K, (strikes.get(K) ?? 0) + g) }
    // walk outwards from the price, both ways, to the nearest change of sign
    let flip = 0, hi = net, lo = net
    for (let i = 1; i <= 30 && !flip; i++) {
      const a = S * (1 + i * 0.005), b = S * (1 - i * 0.005), ga = at(a), gb = at(b), step = S * 0.005
      if (ga * hi < 0) flip = a - step * (ga / (ga - hi)); else if (gb * lo < 0) flip = b + step * (gb / (gb - lo))
      hi = ga; lo = gb
    }
    let up = 0, down = 0, gu = 0, gd = 0
    for (const [K, g] of strikes) { if (K > S && g > gu) { gu = g; up = K } else if (K <= S && g > gd) { gd = g; down = K } }
    return { time, price: S, net: net / 1e6, gross: gross / 1e6, flip, up, down }
  }
}
