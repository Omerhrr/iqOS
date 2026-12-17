import { describe, it, expect, afterEach, beforeAll, afterAll } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFfTrades, FfStore, ffDirection, ffCanonical } from '../src/analytics/fftrades'
import { parseStrategyScript, evaluateStrategyScript, setFfReader } from '../src/analytics/strategylang'

const html = readFileSync(join(import.meta.dir, 'fixtures', 'ff-trades-table.html'), 'utf8')
const NOW = 1797443600 // just after the newest row in the saved page

describe('Forex Factory trades parser', () => {
  it('reads every row of the saved Trade Feed table', () => {
    const rows = parseFfTrades(html)
    expect(rows.length).toBe(40)
    const first = rows[0]
    expect(first).toMatchObject({ ts: 1797443412, raw: 'US /OIL', sym: 'USOIL', action: 'close', pos: 'long', price: 78.254, trader: 'iminwarn' })
    // a scaled-in row keeps the position it opened
    const sc = rows.find((r) => r.trader === 'Raden Winata' && r.action === 'open')
    expect(sc).toMatchObject({ scaled: true, pos: 'short', sym: 'XAUUSD' })
    expect(new Set(rows.map((r) => r.id)).size).toBe(40)
  })
  it('maps every spelling of gold / oil / indices to one symbol', () => {
    for (const g of ['Gold/USD', 'Gold', 'Gold#', 'Xauusdc', 'Xauusdb', 'Xauusd.vxc', 'Xauusd.sc', 'XAUUSD', 'xauusdx']) expect(ffCanonical(g)).toBe('XAUUSD')
    for (const o of ['Oilcash', 'US /OIL', 'USOIL', 'USOUSD', 'USCrude', 'OIL_WTI', 'WTI']) expect(ffCanonical(o)).toBe('USOIL')
    expect(ffCanonical('Us500')).toBe('US500')
    expect(ffCanonical('EUR/USD')).toBe('EURUSD')
    expect(ffCanonical('EURUSDc')).toBe('EURUSD')
    expect(ffCanonical('ETH/USD')).toBe('ETHUSD')
  })
  it('counts distinct traders who OPENED inside the window, by side', () => {
    const st = new FfStore(); st.add(parseFfTrades(html), NOW)
    const s5 = st.summary('Gold/USD', 600, NOW)
    expect(s5.sym).toBe('XAUUSD')
    // opens in the last 10 min on gold (>= 1797443000): sina.keshawa L, Mrafi1982 S, goldenarm L, phrixusong L -> 3 long, 1 short
    expect(s5.longs).toBe(3)
    expect(s5.shorts).toBe(1)
    expect(s5.net).toBe(2)
    expect(ffDirection(s5, 2, 0.7)).toBe(1)
    // a 1-minute window sees nothing old
    expect(st.summary('XAUUSD', 60, NOW).opens).toBe(0)
    expect(ffDirection(st.summary('XAUUSD', 60, NOW))).toBe(0)
    // adding the same page twice does not double count
    expect(st.add(parseFfTrades(html), NOW)).toBe(0)
  })
  it('refuses a call when the opens are split or too few', () => {
    expect(ffDirection({ sym: 'X', windowSec: 1, opens: 2, longs: 1, shorts: 1, net: 0, traders: 2, closedLong: 0, closedShort: 0, lastTs: 0 })).toBe(0)
    expect(ffDirection({ sym: 'X', windowSec: 1, opens: 1, longs: 1, shorts: 0, net: 1, traders: 1, closedLong: 0, closedShort: 0, lastTs: 0 })).toBe(0)
    expect(ffDirection({ sym: 'X', windowSec: 1, opens: 3, longs: 0, shorts: 3, net: -3, traders: 3, closedLong: 0, closedShort: 0, lastTs: 0 })).toBe(-1)
  })
})

describe('ff.* in MSL', () => {
  afterEach(() => setFfReader(null))
  const close = Array.from({ length: 30 }, (_, i) => 3600 + i)
  const ser: any = { asset: 'XAUUSD', open: close, high: close.map((c) => c + 1), low: close.map((c) => c - 1), close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }
  const run = (src: string, asset = 'XAUUSD') => {
    const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
    return evaluateStrategyScript(P.ast, {}, undefined, { ...ser, asset }) as any
  }
  const live = (ok: boolean) => {
    const st = new FfStore(); st.add(parseFfTrades(html), NOW)
    setFfReader({ ok: () => ok, ageSec: () => (ok ? 12 : 999999), summary: (sym, w) => st.summary(sym, w, NOW), sinceSec: (sym) => { const s = st.summary(sym, 3600, NOW); return s.lastTs ? NOW - s.lastTs : 999999 } })
  }
  const vals = (r: any) => (r.draws ?? []).filter((d: any) => d.kind === 'column').sort((a: any, b: any) => a.b1 - b.b1).map((d: any) => d.top)
  it('reads direction and counts for the evaluated pair', () => {
    live(true)
    const r = run('draw.column(ff.longs(10), 0, 0)\ndraw.column(ff.shorts(10), 0, 1)\ndraw.column(ff.dir(10) + 5, 0, 2)\ndraw.column(ff.opens(1) + 5, 0, 3)\n')
    expect(r.error).toBeUndefined()
    expect(vals(r)).toEqual([3, 1, 6, 5])
  })
  it('accepts the pair as the last argument and any broker spelling', () => {
    live(true)
    const r = run('draw.column(ff.longs(10, "Gold/USD"), 0, 0)\ndraw.column(ff.longs(10, "EURUSD"), 0, 1)\n', 'USDJPY')
    expect(vals(r)).toEqual([3, 0])
  })
  it('fails closed: a stale feed gives 0 / dir 0 and ff.ok() false', () => {
    live(false)
    const r = run('draw.column(ff.longs(10) + 1, 0, 0)\ndraw.column(ff.dir(10) + 1, 0, 1)\ndraw.column(ff.ok() + 1, 0, 2)\n')
    expect(vals(r)).toEqual([1, 1, 1])
  })
  it('errors clearly on OTC pairs, with no feed, and on unknown methods', () => {
    live(true)
    expect(String(run('draw.column(ff.dir(3), 0, 0)\n', 'EURUSD-OTC').error)).toContain('synthetic')
    expect(String(run('draw.column(ff.bogus(3), 0, 0)\n').error)).toContain('unknown ff method')
    setFfReader(null)
    expect(String(run('draw.column(ff.dir(3), 0, 0)\n').error)).toContain('no Forex Factory feed')
  })
})

import { FfTradesService } from '../src/plugins/fftrades'
describe('Forex Factory poller', () => {
  // the fixture is a captured page: pin the clock just after its newest row so the 6 h retention never drops it as time passes
  const fixNow = Math.max(...parseFfTrades(html).map((t) => t.ts)) * 1000 + 30_000
  const realNow = Date.now
  beforeAll(() => { Date.now = () => fixNow })
  afterAll(() => { Date.now = realNow })
  const mk = () => { const s: any = new FfTradesService(); s.ctx = { log() {} }; s.config.watch = []; return s as FfTradesService & { fails: number; blockedUntilMs: number; lastError: string } }
  const page = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch
  it('stores a good page and marks the feed fresh', async () => {
    const s = mk()
    const r = await s.pollOnce(page(html))
    expect(r.rows).toBe(40)
    const st = s.status()
    expect(st.fresh).toBe(true)
    expect(st.stored).toBe(40)
    expect(st.fails).toBe(0)
  })
  it('stops for 30 minutes on a block page and never retries around it', async () => {
    const s = mk()
    const r = await s.pollOnce(page('<html>Just a moment...</html>', 403))
    expect(r.rows).toBe(0)
    expect(s.status().blockedForMin).toBeGreaterThanOrEqual(29)
    expect(s.status().fresh).toBe(false)
  })
  it('treats a page without Trade Feed rows as a failure, not as "no trades"', async () => {
    const s = mk()
    await s.pollOnce(page('<html><body>layout changed</body></html>'))
    const st = s.status()
    expect(st.fails).toBe(1)
    expect(st.lastError).toContain('no Trade Feed rows')
    expect(st.fresh).toBe(false)
  })
})

describe('one-trader signal + claim', () => {
  it('lastOpen returns the newest open after the claim line, not older, not closes', () => {
    const st = new FfStore(); st.add(parseFfTrades(html), NOW)
    const a = st.lastOpen('XAUUSD', 900, NOW)
    expect(a).toMatchObject({ ts: 1797443218, pos: 'long', trader: 'sina.keshawa', price: 3627.481 })
    // a close (kleybenny at ...3108) is never a signal; anything up to a claim is invisible
    expect(st.lastOpen('XAUUSD', 900, NOW, 1797443100)?.ts).toBe(1797443218) // claim older than the newest open: still visible
    expect(st.lastOpen('XAUUSD', 900, NOW, 1797443218)).toBeNull() // claim at/after it: spent
    expect(st.lastOpen('XAUUSD', 900, NOW, 1797443300)).toBeNull()
    expect(st.lastOpen('XAUUSD', 60, NOW)).toBeNull()
  })
})
