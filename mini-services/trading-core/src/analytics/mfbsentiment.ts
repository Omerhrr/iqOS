// IQAIR//OS - Myfxbook "Community Outlook" parser + store (pure; the poller lives in plugins/mfbsentiment.ts).
// https://www.myfxbook.com/community/outlook is a public, server-rendered page (refreshed by Myfxbook every 60 s, verified real accounts only): one row per symbol with the share of
// community traders SHORT vs LONG, the lots and the number of open positions on each side, the symbol's popularity, the average short / long entry price and the current price.

export interface MfbRow {
  sym: string          // canonical symbol ("EURUSD", "XAUUSD")
  id: number           // myfxbook symbol id
  shortPct: number     // % of the community's positions that are short (0-100)
  longPct: number
  shortLots: number
  longLots: number
  shortPos: number     // number of open short positions
  longPos: number
  popularity: number   // the symbol's popularity bar (0-100)
  tradersPct: number   // "N% of traders are currently trading <sym>"
  avgShort: number     // average short entry price
  avgLong: number
  shortPips: number    // pips the AVERAGE short is in profit (negative = underwater), as the page shows them
  longPips: number
  price: number        // current price on the page
}

/** one canonical name: "XAUUSD-op", "Gold", "EUR/USD" -> XAUUSD / XAUUSD / EURUSD. OTC names return '' (the feed is real markets only). */
export function mfbCanonical(name: string | null | undefined): string {
  let s = String(name ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!s || s.includes('OTC')) return ''
  if (/^GOLD$/.test(s)) return 'XAUUSD'
  if (/^SILVER$/.test(s)) return 'XAGUSD'
  if (s.length === 8 && s.endsWith('OP')) s = s.slice(0, 6) // the IQ options spelling: XAUUSD-op
  return s
}

const num = (t: string | undefined | null): number => {
  if (t === undefined || t === null) return NaN
  return Number(String(t).replace(/,/g, '').replace(/[^\d.+-]/g, ''))
}
const grab = (s: string, re: RegExp): string | undefined => { const m = re.exec(s); return m ? m[1] : undefined }

/** parse the Community Outlook table out of the page. Rows it cannot read completely are skipped, never guessed. */
export function parseMfbOutlook(html: string): MfbRow[] {
  const out: MfbRow[] = []
  const parts = html.split(/<tr class="outlook-symbol-row"/).slice(1)
  for (const p of parts) {
    const sym = mfbCanonical(grab(p, /symbolname="([^"]+)"/))
    const id = num(grab(p, /symbolid="(\d+)"/))
    if (!sym) continue
    const side = (name: 'Short' | 'Long') => {
      const m = new RegExp(`<td>${name}</td>\\s*<td[^>]*>\\s*([\\d.]+)%\\s*</td>\\s*<td[^>]*>\\s*([\\d.,]+)\\s*lots\\s*</td>\\s*<td[^>]*>\\s*([\\d,]+)\\s*</td>`).exec(p)
      return m ? { pct: num(m[1]), lots: num(m[2]), pos: num(m[3]) } : null
    }
    const sh = side('Short'), lg = side('Long')
    const avgShort = num(grab(p, /id="shortPriceCell[^"]*"[^>]*>\s*([\d.,]+)\s*</))
    const avgLong = num(grab(p, /id="longPriceCell[^"]*"[^>]*>\s*([\d.,]+)\s*</))
    const price = num(grab(p, /id="rateCell[^"]*"[^>]*>(?:\s*<i[^>]*><\/i>)?\s*([\d.,]+)\s*</))
    if (!sh || !lg || !(price > 0) || !Number.isFinite(avgShort) || !Number.isFinite(avgLong)) continue
    const dis = (kind: 'short' | 'long'): number => {
      const m = new RegExp(`id="${kind}DisCell[^"]*"[\\s\\S]{0,400}?unicode-bidi-isolate">\\s*([+-]?[\\d.,]+)\\s*</span>`).exec(p)
      return m ? num(m[1]) : 0
    }
    out.push({
      sym, id: Number.isFinite(id) ? id : 0,
      shortPct: sh.pct, longPct: lg.pct, shortLots: sh.lots, longLots: lg.lots, shortPos: sh.pos, longPos: lg.pos,
      popularity: num(grab(p, /yellow-casablanca"[^>]*width:\s*(\d+)%/)) || 0,
      tradersPct: num(grab(p, /(\d+)% of traders are currently trading/)) || 0,
      avgShort, avgLong, shortPips: dis('short'), longPips: dis('long'), price,
    })
  }
  return out
}

/** parse the Myfxbook EMBEDDABLE widget (https://widgets.mfbcdn.net/widgets/outlook.html?...): the same data as the Community Outlook page for the symbols asked for, laid out differently - the lots / positions / shares sit in a hidden
 * tooltip per row, the average entries and pip distances in the cells, the live price in the rate cell. The shares are whole numbers there (21% + 78%), the popularity is the width of its bar. */
export function parseMfbWidget(html: string): MfbRow[] {
  const out: MfbRow[] = []
  const parts = html.split('id="symbolNameCell').slice(1)
  for (const p of parts) {
    const symRaw = grab(p, /^([A-Za-z0-9]+)"/)
    const sym = mfbCanonical(symRaw)
    if (!sym) continue
    const side = (name: 'Short' | 'Long') => {
      const m = new RegExp(`<td>${name}</td>\\s*<td>\\s*([\\d.]+)%\\s*</td>\\s*<td>\\s*([\\d.,]+)\\s*Lots\\s*</td>\\s*<td>\\s*([\\d,]+)\\s*</td>`, 'i').exec(p)
      return m ? { pct: num(m[1]), lots: num(m[2]), pos: num(m[3]) } : null
    }
    const sh = side('Short'), lg = side('Long')
    const avgShort = num(grab(p, /id="shortPriceCell[^"]*"[^>]*>\s*([\d.,]+)\s*</))
    const avgLong = num(grab(p, /id="longPriceCell[^"]*"[^>]*>\s*([\d.,]+)\s*</))
    const price = num(grab(p, /id="rateCell[^"]*"[^>]*>\s*([\d.,]+)\s*</))
    if (!sh || !lg || !(price > 0) || !Number.isFinite(avgShort) || !Number.isFinite(avgLong)) continue
    const dis = (kind: 'short' | 'long'): number => {
      const m = new RegExp(`id="${kind}DisCell[^"]*"[\\s\\S]{0,200}?>\\s*([+-]?[\\d.,]+)\\s*pips`).exec(p)
      return m ? num(m[1]) : 0
    }
    out.push({
      sym, id: 0,
      shortPct: sh.pct, longPct: lg.pct, shortLots: sh.lots, longLots: lg.lots, shortPos: sh.pos, longPos: lg.pos,
      popularity: num(grab(p, /outlookYellow[^>]*width:\s*(\d+)/)) || 0,
      tradersPct: num(grab(p, /(\d+)% of traders are currently trading/)) || 0,
      avgShort, avgLong, shortPips: dis('short'), longPips: dis('long'), price,
    })
  }
  return out
}

const KEEP_SEC = 6 * 3600

/** latest snapshot per symbol + a rolling 6 h history of the long share, so scripts can read how the crowd is MOVING, not just where it stands */
export class MfbStore {
  private rows = new Map<string, MfbRow>()
  private hist = new Map<string, { ts: number; longPct: number; longLots: number; shortLots: number }[]>()
  private lastTs = 0

  add(rows: MfbRow[], nowSec: number): void {
    for (const r of rows) {
      this.rows.set(r.sym, r)
      const h = this.hist.get(r.sym) ?? []
      if (!h.length || nowSec - h[h.length - 1].ts >= 20) h.push({ ts: nowSec, longPct: r.longPct, longLots: r.longLots, shortLots: r.shortLots })
      while (h.length && h[0].ts < nowSec - KEEP_SEC) h.shift()
      this.hist.set(r.sym, h)
    }
    this.lastTs = nowSec
  }
  get(sym: string): MfbRow | undefined { return this.rows.get(mfbCanonical(sym)) }
  size(): number { return this.rows.size }
  symbols(): string[] { return [...this.rows.keys()] }
  lastUpdate(): number { return this.lastTs }
  /** change of the long share (percentage points) and of the net lots (long - short) over the last `mins`; null until the history is at least ~80% that long */
  change(sym: string, mins: number, nowSec: number): { longPct: number; netLots: number } | null {
    const c = mfbCanonical(sym)
    const h = this.hist.get(c)
    const cur = this.rows.get(c)
    if (!h || !h.length || !cur) return null
    const target = nowSec - mins * 60
    if (h[0].ts > target + mins * 60 * 0.2) return null
    let base = h[0]
    for (const x of h) { if (x.ts <= target) base = x; else break }
    return { longPct: cur.longPct - base.longPct, netLots: (cur.longLots - cur.shortLots) - (base.longLots - base.shortLots) }
  }
}

/** the crowd's side: +1 when the long share is at least `minPct`, -1 when the short share is, else 0. (The crowd is often wrong: a script decides whether to follow or fade it.) */
export function mfbDirection(r: MfbRow | undefined, minPct = 60): 1 | -1 | 0 {
  if (!r) return 0
  if (r.longPct >= minPct) return 1
  if (r.shortPct >= minPct) return -1
  return 0
}

// ---------------- the Myfxbook forex HEAT MAP (https://www.myfxbook.com/forex-market/heat-map) ----------------
// One row per symbol, one cell per window (1, 5, 15, 30, 60, 240 minutes, daily, weekly, monthly): the % change over that window plus the window's opening price and the current price.
export const MFB_HEAT_FRAMES = [1, 5, 15, 30, 60, 240, 1440, 10080, 43200] as const
export interface MfbHeatRow { sym: string; price: number; frames: Record<number, { pct: number; open: number }> }

/** parse the heat-map table (the main page or the embeddable widget). A symbol needs every window readable, else it is skipped (never guessed).
 * The main page gives the change as a percent in `value`; the widget gives PIPS in `value` (and again in `val`), so for the widget the percent is worked out from the window's open and the current price. */
export function parseMfbHeat(html: string): MfbHeatRow[] {
  const bySym = new Map<string, MfbHeatRow>()
  const re = /<span\s[^>]*?name="([A-Z0-9]{6,8})TimeScale(\d+)"[^>]*>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const tag = m[0]
    const attr = (n: string): string | undefined => { const x = new RegExp(`\\s${n}="([^"]*)"`, 'i').exec(tag); return x ? x[1] : undefined }
    const sym = mfbCanonical(m[1])
    const tf = Number(m[2])
    const close = Number(attr('close')), open = Number(attr('openval'))
    if (!sym || !(close > 0) || !(open > 0)) continue
    const pct = attr('val') !== undefined ? ((close - open) / open) * 100 : Number(attr('value'))
    if (!Number.isFinite(pct)) continue
    const r = bySym.get(sym) ?? { sym, price: close, frames: {} }
    r.price = close
    r.frames[tf] = { pct: attr('val') !== undefined ? Math.round(pct * 1e4) / 1e4 : pct, open }
    bySym.set(sym, r)
  }
  return [...bySym.values()].filter((r) => MFB_HEAT_FRAMES.every((f) => r.frames[f] !== undefined))
}

/** the heat-map window a script asked for: the nearest of 1/5/15/30/60/240 minutes, daily (1440), weekly (10080), monthly (43200) */
export function mfbHeatFrame(mins: number): number {
  let best: number = MFB_HEAT_FRAMES[0]
  for (const f of MFB_HEAT_FRAMES) if (Math.abs(Math.log(f / mins)) < Math.abs(Math.log(best / mins))) best = f
  return best
}

export class MfbHeatStore {
  private rows = new Map<string, MfbHeatRow>()
  add(rows: MfbHeatRow[]): void { for (const r of rows) this.rows.set(r.sym, r) }
  get(sym: string): MfbHeatRow | undefined { return this.rows.get(mfbCanonical(sym)) }
  size(): number { return this.rows.size }
  symbols(): string[] { return [...this.rows.keys()] }
}
