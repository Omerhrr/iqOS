// IQAIR//OS - bid / ask reads (pure). Used by MSL `tick.bid() ... tick.aggression()`.
//
// IQ Option streams QUOTES (a price with the broker's bid and ask), not exchange trades, so there is no traded size. What IS measurable from a quote stream, in the
// "who is pushing the transaction" sense:
//
//   PRINT SIDE   where the price sits INSIDE the spread: pos = (price - bid) / (ask - bid). 1 = at the ask, 0 = at the bid, 0.5 = the mid.
//                A print in the top slice of the spread (pos >= 1 - zone) was paid up for = the BUYER chased ("bought"); in the bottom slice (pos <= zone) the SELLER gave
//                way ("sold"); in between it is a mid print = liquidity changing hands at a fair price, no aggressor (the market-maker / customer exchange).
//   BLINK        which side MOVED ITS PRICE to meet the other: a bid that rises = the buyer blinked (will pay more); an ask that falls = the seller blinked (will take less).
//                bid up vs ask down, counted quote to quote. More buyer blinks = the buyers are in a hurry, more seller blinks = the sellers are conceding.
//
// If the broker's price is always the exact mid, every print reads 0.5 (no print side): the quotes and BLINK reads still work. quotesOk() says whether a window has bid/ask at all.
export interface QuoteTick { ts: number; price: number; bid?: number; ask?: number }

const has = (t: QuoteTick): t is QuoteTick & { bid: number; ask: number } =>
  Number.isFinite(t.bid) && Number.isFinite(t.ask) && (t.ask as number) >= (t.bid as number) && (t.bid as number) > 0

export const QUOTE_METHODS: ReadonlySet<string> = new Set([
  'quotesOk', 'bid', 'ask', 'mid', 'spread', 'spreadPct', 'spreadAvg', 'spreadRatio',
  'pos', 'askPrints', 'bidPrints', 'midPrints', 'aggression',
  'buyerBlinks', 'sellerBlinks', 'blink',
])

/** position of a price inside its spread, 0 (bid) .. 1 (ask); 0.5 when there is no spread */
export function spreadPos(t: QuoteTick & { bid: number; ask: number }): number {
  const sp = t.ask - t.bid
  if (!(sp > 0)) return 0.5
  return Math.max(0, Math.min(1, (t.price - t.bid) / sp))
}

/** ticks of the window (newest last) that carry a bid and an ask */
export function quoted(window: readonly QuoteTick[]): (QuoteTick & { bid: number; ask: number })[] {
  return window.filter(has) as (QuoteTick & { bid: number; ask: number })[]
}

/**
 * `all` = the whole buffer (to find the latest quote), `window` = the ticks inside the asked window.
 * Returns a plain number; 0 (or 0.5 for pos) when there is nothing to read - the script gates on quotesOk().
 */
export function quoteMetric(name: string, all: readonly QuoteTick[], window: readonly QuoteTick[], zone = 0.25): number {
  const q = quoted(window)
  const latestAll = (() => { for (let i = all.length - 1; i >= 0; i--) if (has(all[i])) return all[i] as QuoteTick & { bid: number; ask: number }; return null })()
  switch (name) {
    case 'quotesOk': return q.length >= 2 ? 1 : 0
    case 'bid': return latestAll ? latestAll.bid : 0
    case 'ask': return latestAll ? latestAll.ask : 0
    case 'mid': return latestAll ? (latestAll.bid + latestAll.ask) / 2 : 0
    case 'spread': return latestAll ? latestAll.ask - latestAll.bid : 0
    case 'spreadPct': return latestAll && latestAll.price > 0 ? ((latestAll.ask - latestAll.bid) / latestAll.price) * 100 : 0
    case 'spreadAvg': return q.length ? q.reduce((s, t) => s + (t.ask - t.bid), 0) / q.length : 0
    case 'spreadRatio': {
      // latest spread / the window's average: above 1 the book is thinning out (makers backing away), below 1 it is tightening
      if (!q.length || !latestAll) return 0
      const avg = q.reduce((s, t) => s + (t.ask - t.bid), 0) / q.length
      return avg > 0 ? (latestAll.ask - latestAll.bid) / avg : 0
    }
    case 'pos': return q.length ? q.reduce((s, t) => s + spreadPos(t), 0) / q.length : 0.5
    case 'askPrints': case 'bidPrints': case 'midPrints': case 'aggression': {
      const z = Math.max(0.01, Math.min(0.49, zone))
      let a = 0, b = 0, m = 0
      for (const t of q) {
        if (!(t.ask - t.bid > 0)) { m++; continue } // a locked / zero spread says nothing about who pushed
        const p = spreadPos(t)
        if (p >= 1 - z) a++
        else if (p <= z) b++
        else m++
      }
      if (name === 'askPrints') return a
      if (name === 'bidPrints') return b
      if (name === 'midPrints') return m
      return a + b > 0 ? (a - b) / (a + b) : 0
    }
    case 'buyerBlinks': case 'sellerBlinks': case 'blink': {
      let up = 0, down = 0
      for (let i = 1; i < q.length; i++) {
        if (q[i].bid > q[i - 1].bid) up++ // the buyer raised the bid to meet the market
        if (q[i].ask < q[i - 1].ask) down++ // the seller lowered the ask to meet the market
      }
      if (name === 'buyerBlinks') return up
      if (name === 'sellerBlinks') return down
      return up + down > 0 ? (up - down) / (up + down) : 0
    }
    default: return 0
  }
}
