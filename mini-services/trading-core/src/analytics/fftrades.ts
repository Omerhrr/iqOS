// IQAIR//OS - Forex Factory "Trades" feed: parser + store + query (pure; the poller lives in plugins/fftrades.ts).
// The page https://www.forexfactory.com/trades renders a "Trade Feed / Live Accounts" table server-side: one <tr class="trades_activity__row"> per trade event, with the
// instrument + direction + price, an event ("Opened Long" / "Closed Short" / "Scaled In" / "Scaled Out"), an EXACT epoch `data-timestamp`, the trader and the return.
// There is no lot size in the feed, so every count here is a count of TRADERS, never of volume.

export type FfAction = 'open' | 'close'
export interface FfTrade {
  id: string          // flexActivity_<a>_<ticket>_<ts> - unique per event
  ts: number          // epoch seconds (FF server clock)
  raw: string         // instrument as shown ("Gold/USD", "Xauusdc", "US /OIL")
  sym: string         // canonical symbol ("XAUUSD")
  action: FfAction    // opened (incl. scaled in) / closed (incl. scaled out)
  pos: 'long' | 'short' // the position that was opened / closed
  trader: string
  price: number | null
  scaled: boolean
}

/** one canonical name per instrument: brokers spell the same market many ways ("Gold/USD", "Xauusd.vxc", "Xauusdc", "Oilcash", "US /OIL") */
export function ffCanonical(name: string | null | undefined): string {
  const s = String(name ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!s) return ''
  if (/^(XAU|GOLD)/.test(s)) return 'XAUUSD'
  if (/^(XAG|SILVER)/.test(s)) return 'XAGUSD'
  if (/^(UKO|UKB)(USD)?$/.test(s) || /^(UKOIL|BRENT)/.test(s) || /^UK.?OIL/.test(s)) return 'UKOIL'
  if (/^(USO|WTI)(USD)?$/.test(s) || /OIL|WTI|CRUDE/.test(s)) return 'USOIL'
  if (/^(US500|SPX|SP500|USA500)/.test(s)) return 'US500'
  if (/^(US30|DJ30|DJI|DOW|USA30)/.test(s)) return 'US30'
  if (/^(US100|NAS100|NDX|USTEC|NASDAQ)/.test(s)) return 'US100'
  if (/^(DE40|DE30|GER40|GER30|DAX)/.test(s)) return 'DE40'
  if (/^(UK100|FTSE)/.test(s)) return 'UK100'
  if (/^(JP225|NIK|NI225)/.test(s)) return 'JP225'
  const m = /^([A-Z]{3})([A-Z]{3})/.exec(s)
  return m ? m[1] + m[2] : s
}

const decode = (t: string): string => t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()

/** parse the Trade Feed table out of the /trades page (or just the table). Rows it cannot read are skipped, never guessed. */
export function parseFfTrades(html: string): FfTrade[] {
  const out: FfTrade[] = []
  const rowRe = /<tr id="flexActivity_(\d+)_(\d+)_(\d+)" class="trades_activity__row">([\s\S]*?)<\/tr>/g
  let m: RegExpExecArray | null
  while ((m = rowRe.exec(html))) {
    const body = m[4]
    const strong = /<strong>([\s\S]*?)<\/strong>/.exec(body)
    const ts = /data-timestamp="(\d+)"/.exec(body)
    if (!strong || !ts) continue
    const dirAt = strong[1].search(/<span class="trades_activity__direction/)
    const raw = decode(dirAt >= 0 ? strong[1].slice(0, dirAt) : strong[1])
    const price = /([\d][\d,]*\.?\d*)\s*$/.exec(decode(strong[1]))
    const ev = /(Opened|Closed)\s+(Long|Short)/i.exec(body)
    if (!raw || !ev) continue
    const user = /usernamedisplay__username username">([^<]*)</.exec(body)
    out.push({
      id: m[0].slice(m[0].indexOf('flexActivity_'), m[0].indexOf('"', m[0].indexOf('flexActivity_'))),
      ts: Number(ts[1]),
      raw,
      sym: ffCanonical(raw),
      action: /opened/i.test(ev[1]) ? 'open' : 'close',
      pos: /long/i.test(ev[2]) ? 'long' : 'short',
      trader: user ? decode(user[1]) : '',
      price: price ? Number(price[1].replace(/,/g, '')) : null,
      scaled: /Scaled (In|Out)/i.test(body),
    })
  }
  return out
}

export interface FfSummary { sym: string; windowSec: number; opens: number; longs: number; shorts: number; net: number; traders: number; closedLong: number; closedShort: number; lastTs: number }

/** rolling event store: the page only shows ~40 rows (a few minutes), so polling every minute and keeping what it saw builds the real history */
export class FfStore {
  private rows = new Map<string, FfTrade>()
  constructor(private keepSec = 6 * 3600, private maxRows = 8000) {}
  add(trades: FfTrade[], nowSec: number): number {
    let added = 0
    for (const t of trades) if (!this.rows.has(t.id)) { this.rows.set(t.id, t); added++ }
    const cut = nowSec - this.keepSec
    if (this.rows.size > this.maxRows || added) {
      for (const [k, v] of this.rows) if (v.ts < cut) this.rows.delete(k)
      if (this.rows.size > this.maxRows) {
        const sorted = [...this.rows.values()].sort((a, b) => a.ts - b.ts)
        for (const v of sorted.slice(0, this.rows.size - this.maxRows)) this.rows.delete(v.id)
      }
    }
    return added
  }
  size(): number { return this.rows.size }
  oldestTs(): number { let o = Infinity; for (const v of this.rows.values()) if (v.ts < o) o = v.ts; return Number.isFinite(o) ? o : 0 }
  /** events for `sym` (canonical) no older than windowSec before nowSec. Each TRADER counts once per direction (a scale-in is not a second vote). */
  summary(sym: string, windowSec: number, nowSec: number): FfSummary {
    const canon = ffCanonical(sym)
    const from = nowSec - windowSec
    const L = new Set<string>(), S = new Set<string>(), all = new Set<string>(), cl = new Set<string>(), cs = new Set<string>()
    let lastTs = 0
    for (const t of this.rows.values()) {
      if (t.sym !== canon || t.ts < from || t.ts > nowSec + 60) continue
      if (t.ts > lastTs) lastTs = t.ts
      const who = t.trader || t.id
      all.add(who)
      if (t.action === 'open') (t.pos === 'long' ? L : S).add(who)
      else (t.pos === 'long' ? cl : cs).add(who)
    }
    return { sym: canon, windowSec, opens: L.size + S.size, longs: L.size, shorts: S.size, net: L.size - S.size, traders: all.size, closedLong: cl.size, closedShort: cs.size, lastTs }
  }
  /** the NEWEST open (incl. scale-in) on `sym` inside the window whose time is after `afterTs` (events up to a claim are invisible). One trader is enough. */
  lastOpen(sym: string, windowSec: number, nowSec: number, afterTs = 0): FfTrade | null {
    const canon = ffCanonical(sym)
    const from = Math.max(nowSec - windowSec, afterTs)
    let best: FfTrade | null = null
    for (const t of this.rows.values()) {
      if (t.sym !== canon || t.action !== 'open' || t.ts <= from || t.ts > nowSec + 60) continue
      if (!best || t.ts > best.ts) best = t
    }
    return best
  }
  symbols(windowSec: number, nowSec: number): string[] { const s = new Set<string>(); for (const t of this.rows.values()) if (t.ts >= nowSec - windowSec && t.sym) s.add(t.sym); return [...s].sort() }
}

/** direction call from a summary: +1 long / -1 short / 0 unclear. Needs `minTraders` distinct openers and the winning side to hold `minShare` (default 0.7) of the opens. */
export function ffDirection(s: FfSummary, minTraders = 2, minShare = 0.7): 1 | -1 | 0 {
  if (s.opens < Math.max(1, minTraders)) return 0
  if (s.longs / s.opens >= minShare) return 1
  if (s.shorts / s.opens >= minShare) return -1
  return 0
}
