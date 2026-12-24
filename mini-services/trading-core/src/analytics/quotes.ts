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
export interface QuoteTick { ts: number; price: number; bid?: number; ask?: number; qb?: number; qa?: number }

const has = (t: QuoteTick): t is QuoteTick & { bid: number; ask: number } =>
  Number.isFinite(t.bid) && Number.isFinite(t.ask) && (t.ask as number) >= (t.bid as number) && (t.bid as number) > 0

export const QUOTE_METHODS: ReadonlySet<string> = new Set([
  'quotesOk', 'bid', 'ask', 'mid', 'spread', 'spreadPct', 'spreadAvg', 'spreadRatio',
  'pos', 'askPrints', 'bidPrints', 'midPrints', 'aggression',
  'buyerBlinks', 'sellerBlinks', 'blink',
])

/** the tick with its LATEST quote as bid / ask */
function latestQuote(t: QuoteTick & { bid: number; ask: number }): QuoteTick & { bid: number; ask: number } {
  return Number.isFinite(t.qb) && Number.isFinite(t.qa) ? { ts: t.ts, price: t.price, bid: t.qb as number, ask: t.qa as number } : t
}

/** position of a price inside its spread, 0 (bid) .. 1 (ask); 0.5 when there is no spread */
export function spreadPos(t: QuoteTick & { bid: number; ask: number }): number {
  const sp = t.ask - t.bid
  if (!(sp > 0)) return 0.5
  return Math.max(0, Math.min(1, (t.price - t.bid) / sp))
}

/** ticks of the window (newest last) that carry a bid and an ask */
export function quoted(window: readonly QuoteTick[]): (QuoteTick & { bid: number; ask: number })[] {
  return window.filter(has).map(latestQuote)
}

/**
 * `all` = the whole buffer (to find the latest quote), `window` = the ticks inside the asked window.
 * Returns a plain number; 0 (or 0.5 for pos) when there is nothing to read - the script gates on quotesOk().
 */
export function quoteMetric(name: string, all: readonly QuoteTick[], window: readonly QuoteTick[], zone = 0.25): number {
  const q = quoted(window)
  const latestAll = (() => { for (let i = all.length - 1; i >= 0; i--) { const t = all[i]; if (has(t)) return latestQuote(t) } return null })()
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

// ---------------- WHO MOVED THE PRICE (the four-way read) ----------------
//
// IQ's price is the exact mid, so a print never sits at the bid or the ask. What a tick DOES show is which side of the quote carried it:
//
//   price UP,   the bid rose more   -> BOUGHT          buyers chased
//   price UP,   the ask rose more   -> OFFERS PULLED   sellers stepped back, nobody had to chase
//   price DOWN, the ask fell more   -> SOLD            sellers chased
//   price DOWN, the bid fell more   -> BIDS PULLED     buyers stepped back
//   both moved the same             -> NEUTRAL         the broker repriced both sides
//
// It is an INFERENCE from the broker's own quotes, not traded volume. Unlike blink it counts all four moves, so a bid that flickers up and down reads as bought + bids pulled, not as buying only.
export type QuoteSide = 'bought' | 'offersPulled' | 'sold' | 'bidsPulled' | 'neutral'
const MAX_GAP_MS = 15_000 // a longer silence is a feed gap: the move across it says nothing about one tick

export const FLOW_METHODS: ReadonlySet<string> = new Set([
  'bought', 'sold', 'offersPulled', 'bidsPulled', 'chase',
  'boughtAbove', 'offersPulledAbove', 'soldBelow', 'bidsPulledBelow',
  'boughtPoc', 'soldPoc', 'vah', 'val', 'high', 'low', 'move', 'price',
])

/** which side carried the move from `prev` to `t`; null when either has no quote, price did not move, or there is a feed gap */
export function moveSide(prev: QuoteTick | undefined, t: QuoteTick): QuoteSide | null {
  if (!prev || !has(prev) || !has(t) || t.price === prev.price || t.ts - prev.ts > MAX_GAP_MS) return null
  const p = latestQuote(prev)
  const db = t.bid - p.bid, da = t.ask - p.ask
  const eps = t.price * 1e-9
  if (t.price > p.price) return db > da + eps ? 'bought' : da > db + eps ? 'offersPulled' : 'neutral'
  return -da > -db + eps ? 'sold' : -db > -da + eps ? 'bidsPulled' : 'neutral'
}

/** price level with the most weight; ties go to the level nearest the newest tick */
function pocOf(items: { price: number; w: number }[], row: number, near: number): number {
  const m = new Map<number, number>()
  for (const x of items) { const k = Math.round(x.price / row); m.set(k, (m.get(k) ?? 0) + x.w) }
  let best = NaN, n = 0
  for (const [k, w] of m) if (w > n || (w === n && Math.abs(k * row - near) < Math.abs(best * row - near))) { best = k; n = w }
  return best * row
}

/** 70% value area of the tick count per price level (row = the window's average spread) */
function valueArea(window: readonly QuoteTick[], row: number): { vah: number; val: number } {
  const m = new Map<number, number>()
  for (const t of window) { const k = Math.round(t.price / row); m.set(k, (m.get(k) ?? 0) + 1) }
  const ks = [...m.keys()]
  let lo = ks[0]
  for (const k of ks) if ((m.get(k) as number) > (m.get(lo) as number)) lo = k
  let hi = lo, sum = m.get(lo) as number
  const min = Math.min(...ks), max = Math.max(...ks)
  while (sum < 0.7 * window.length && (lo > min || hi < max)) {
    const up = hi < max ? m.get(hi + 1) ?? 0 : -1, dn = lo > min ? m.get(lo - 1) ?? 0 : -1
    if (up >= dn) { hi++; sum += up } else { lo--; sum += dn }
  }
  return { vah: hi * row, val: lo * row }
}

/** counts are 0 and prices are NaN when the window has nothing to read (a comparison with NaN is false, so a script does not fire) */
export function flowMetric(name: string, window: readonly QuoteTick[], level = NaN): number {
  if (!window.length) return name === 'chase' || name === 'move' || /^(bought|sold|offersPulled|bidsPulled)(Above|Below)?$/.test(name) ? 0 : NaN
  const lastPx = window[window.length - 1].price
  switch (name) {
    case 'price': return lastPx
    case 'move': return lastPx - window[0].price
    case 'high': return window.reduce((s, t) => Math.max(s, t.price), -Infinity)
    case 'low': return window.reduce((s, t) => Math.min(s, t.price), Infinity)
  }
  if (name === 'vah' || name === 'val' || name === 'boughtPoc' || name === 'soldPoc') {
    const row = quoteMetric('spreadAvg', window, window)
    if (!(row > 0)) return NaN
    if (name === 'vah' || name === 'val') return valueArea(window, row)[name]
    const want: QuoteSide = name === 'boughtPoc' ? 'bought' : 'sold'
    const items: { price: number; w: number }[] = []
    for (let i = 1; i < window.length; i++) if (moveSide(window[i - 1], window[i]) === want) items.push({ price: window[i].price, w: 1 })
    return items.length ? pocOf(items, row, lastPx) : NaN
  }
  const above = name.endsWith('Above'), below = name.endsWith('Below')
  const side = name.replace(/(Above|Below)$/, '')
  let b = 0, s = 0, n = 0
  for (let i = 1; i < window.length; i++) {
    const t = window[i]
    if (above && !(t.price >= level)) continue
    if (below && !(t.price <= level)) continue
    const k = moveSide(window[i - 1], t)
    if (k === 'bought') b++
    else if (k === 'sold') s++
    if (k === side) n++
  }
  if (name === 'chase') return b + s > 0 ? (b - s) / (b + s) : 0
  return n
}
