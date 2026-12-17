import { describe, it, expect, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseMfbOutlook, parseMfbWidget, MfbStore, mfbCanonical, mfbDirection } from '../src/analytics/mfbsentiment'
import { parseStrategyScript, evaluateStrategyScript, setMfbReader } from '../src/analytics/strategylang'
import { MfbSentimentService } from '../src/plugins/mfbsentiment'

const html = readFileSync(join(import.meta.dir, 'fixtures', 'mfb-outlook.html'), 'utf8')
const widgetHtml = readFileSync(join(import.meta.dir, 'fixtures', 'mfb-widget.html'), 'utf8')

describe('Myfxbook community outlook parser', () => {
  it('reads shares, lots, positions, entries and prices from the saved page', () => {
    const rows = parseMfbOutlook(html)
    expect(rows.map((r) => r.sym).sort()).toEqual(['EURUSD', 'USDJPY', 'XAUUSD'])
    const eu = rows.find((r) => r.sym === 'EURUSD')!
    expect(eu).toMatchObject({ id: 1, shortPct: 21, longPct: 79, shortLots: 3387.25, longLots: 12388.61, shortPos: 7991, longPos: 24931, popularity: 46, tradersPct: 31, avgShort: 1.0801, avgLong: 1.1172, shortPips: 98, longPips: -469, price: 1.07018 })
    const xau = rows.find((r) => r.sym === 'XAUUSD')!
    expect(xau.longPct + xau.shortPct).toBe(100)
  })
  it('maps spellings and rejects OTC', () => {
    expect(mfbCanonical('XAUUSD-op')).toBe('XAUUSD')
    expect(mfbCanonical('EUR/USD')).toBe('EURUSD')
    expect(mfbCanonical('Gold')).toBe('XAUUSD')
    expect(mfbCanonical('EURUSD-OTC')).toBe('')
  })
  it('direction needs the share to reach minPct', () => {
    const eu = parseMfbOutlook(html).find((r) => r.sym === 'EURUSD')!
    expect(mfbDirection(eu, 60)).toBe(1)
    expect(mfbDirection(eu, 85)).toBe(0)
    expect(mfbDirection(undefined)).toBe(0)
  })
  it('history gives the change of the long share, and null until it is long enough', () => {
    const rows = parseMfbOutlook(html)
    const st = new MfbStore()
    st.add(rows, 1000)
    expect(st.change('EURUSD', 10, 1060)).toBeNull()
    st.add(rows.map((r) => ({ ...r, longPct: r.longPct + 5, longLots: r.longLots + 100 })), 1000 + 15 * 60)
    const c = st.change('EURUSD', 10, 1000 + 15 * 60)!
    expect(c.longPct).toBe(5)
    expect(c.netLots).toBe(100)
  })
})

describe('mfb.* in MSL', () => {
  afterEach(() => setMfbReader(null))
  const close = Array.from({ length: 30 }, (_, i) => 1 + i / 1000)
  const ser: any = { asset: 'EURUSD', open: close, high: close, low: close, close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }
  const run = (src: string, asset = 'EURUSD') => { const P: any = parseStrategyScript(src); expect(P.ok).toBe(true); return evaluateStrategyScript(P.ast, {}, undefined, { ...ser, asset }) as any }
  const live = (ok: boolean) => {
    const st = new MfbStore(); st.add(parseMfbOutlook(html), 5000)
    setMfbReader({ ok: () => ok, ageSec: () => (ok ? 9 : 999999), row: (s) => st.get(s), change: () => ({ longPct: -3, netLots: 250 }) })
  }
  const vals = (r: any) => (r.draws ?? []).filter((d: any) => d.kind === 'column').sort((a: any, b: any) => a.b1 - b.b1).map((d: any) => d.top)
  it('reads the evaluated pair, or a pair passed in any spelling', () => {
    live(true)
    const r = run('draw.column(mfb.long(), 0, 0)\ndraw.column(mfb.short(), 0, 1)\ndraw.column(mfb.dir() + 5, 0, 2)\ndraw.column(mfb.pos(), 0, 3)\ndraw.column(mfb.longChange(15) + 10, 0, 4)\ndraw.column(mfb.skew("XAUUSD-op"), 0, 5)\n')
    expect(r.error).toBeUndefined()
    const v = vals(r)
    expect(v.slice(0, 5)).toEqual([79, 21, 6, 32922, 7])
    expect(v[5]).toBe(14) // XAUUSD: 57 long - 43 short
  })
  it('a stale feed reads 0 and ok() says so', () => {
    live(false)
    const r = run('draw.column(mfb.long() + 1, 0, 0)\ndraw.column(if(mfb.ok(), 9, 8), 0, 1)\n')
    expect(vals(r)).toEqual([1, 8])
  })
  it('errors clearly for OTC pairs, an unknown method, and no feed', () => {
    live(true)
    expect(String(run('draw.column(mfb.long(), 0, 0)\n', 'EURUSD-OTC').error)).toContain('OTC')
    expect(String(run('draw.column(mfb.nope(), 0, 0)\n').error)).toContain('unknown mfb method')
    setMfbReader(null)
    expect(String(run('draw.column(mfb.long(), 0, 0)\n').error)).toContain('no Myfxbook data')
  })
})

describe('Myfxbook embeddable widget (what the poller reads)', () => {
  it('reads shares, lots, positions, entries, pips and price from the widget page', () => {
    const rows = parseMfbWidget(widgetHtml)
    expect(rows.map((r) => r.sym)).toEqual(['EURUSD', 'XAUUSD'])
    expect(rows[0]).toMatchObject({ shortPct: 21, longPct: 78, shortLots: 3384.64, longLots: 12246.73, shortPos: 8270, longPos: 24433, popularity: 46, tradersPct: 31, avgShort: 1.0798, avgLong: 1.1181, shortPips: 99, longPips: -482, price: 1.06989 })
    expect(rows[1].longPips).toBe(-43509)
  })
  it('a page without rows reads as empty, never as zeros', () => { expect(parseMfbWidget('<html>nothing</html>')).toEqual([]) })
})

describe('Myfxbook poller', () => {
  const mk = () => { const s: any = new MfbSentimentService(); s.ctx = { log() {} }; return s as MfbSentimentService & { fails: number; blockedUntilMs: number; lastError: string } }
  const page = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch
  it('stores a good page and marks the feed fresh', async () => {
    const s = mk()
    expect((await s.pollOnce(page(widgetHtml))).rows).toBe(2)
    const st = s.status('EURUSD')
    expect(st.fresh).toBe(true)
    expect(st.rows[0].sym).toBe('EURUSD')
  })
  it('a block page stops the poller for 30 minutes, a layout change is reported', async () => {
    const s = mk()
    await s.pollOnce(page('<html>Just a moment...</html>', 403))
    expect(s.blockedUntilMs).toBeGreaterThan(Date.now() + 25 * 60_000)
    const t = mk()
    await t.pollOnce(page('<html>hello</html>'))
    expect(t.lastError).toContain('no Community Outlook rows')
    expect(t.blockedUntilMs).toBe(0)
  })
})

import { parseMfbHeat, mfbHeatFrame, MfbHeatStore } from '../src/analytics/mfbsentiment'
const heatHtml = readFileSync(join(import.meta.dir, 'fixtures', 'mfb-heat.html'), 'utf8')

describe('Myfxbook heat map', () => {
  it('reads every window of every symbol', () => {
    const rows = parseMfbHeat(heatHtml)
    expect(rows.map((r) => r.sym).sort()).toEqual(['EURUSD', 'XAUUSD'])
    const x = rows.find((r) => r.sym === 'XAUUSD')!
    expect(x.price).toBe(3680.24)
    expect(x.frames[15]).toEqual({ pct: -0.08, open: 3683.18 })
    expect(x.frames[43200]).toEqual({ pct: 1.384, open: 3630 })
    expect(Object.keys(x.frames).length).toBe(9)
  })
  it('reads the embeddable widget: pips in the cell, the percent worked out from open and close', () => {
    const rows = parseMfbHeat(readFileSync(join(import.meta.dir, 'fixtures', 'mfb-heat-widget.html'), 'utf8'))
    expect(rows.map((r) => r.sym)).toEqual(['AUDCAD'])
    expect(rows[0].price).toBe(0.93333)
    expect(rows[0].frames[1].open).toBe(0.93345)
    expect(rows[0].frames[1].pct).toBeCloseTo(-0.0129, 3) // (0.93333 - 0.93345) / 0.93345
    expect(rows[0].frames[43200].pct).toBeCloseTo(-1.0453, 3)
    expect(Object.keys(rows[0].frames).length).toBe(9)
  })
  it('snaps a requested window to the nearest one', () => {
    expect([mfbHeatFrame(1), mfbHeatFrame(3), mfbHeatFrame(10), mfbHeatFrame(20), mfbHeatFrame(45), mfbHeatFrame(120), mfbHeatFrame(1000), mfbHeatFrame(100000)]).toEqual([1, 5, 15, 15, 60, 60, 1440, 43200])
  })
  it('mfb.heat reads the window, heatOk says whether the feed is fresh, and it works without the outlook feed', () => {
    const hs = new MfbHeatStore(); hs.add(parseMfbHeat(heatHtml))
    const mk = (ok: boolean) => setMfbReader({ ok: () => false, ageSec: () => 1, row: () => undefined, change: () => null, heatOk: () => ok, heat: (s) => hs.get(s) })
    const close = Array.from({ length: 30 }, (_, i) => 3600 + i)
    const ser: any = { asset: 'XAUUSD-op', open: close, high: close, low: close, close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }
    const run = (src: string) => { const P: any = parseStrategyScript(src); expect(P.ok).toBe(true); return evaluateStrategyScript(P.ast, {}, undefined, ser) as any }
    const vals = (r: any) => (r.draws ?? []).filter((d: any) => d.kind === 'column').sort((a: any, b: any) => a.b1 - b.b1).map((d: any) => d.top)
    mk(true)
    expect(vals(run('draw.column(mfb.heat(15) + 1, 0, 0)\ndraw.column(mfb.heatOpen(1440), 0, 1)\ndraw.column(mfb.heat(1440, "EURUSD") * 1000, 0, 2)\n'))[0]).toBeCloseTo(0.92, 5)
    expect(vals(run('draw.column(mfb.heatOpen(1440), 0, 1)\n'))[0]).toBe(3660.21)
    mk(false)
    expect(vals(run('draw.column(mfb.heat(15) + 1, 0, 0)\ndraw.column(if(mfb.heatOk(), 9, 8), 0, 1)\n'))).toEqual([1, 8])
    setMfbReader(null)
  })
  it('the poller stores the heat map, and says so when no cells are found', async () => {
    const s: any = new MfbSentimentService(); s.ctx = { log() {} }
    const page = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch
    expect((await s.pollHeatOnce(page(heatHtml))).rows).toBe(2)
    expect(s.status('XAUUSD').heat.rows[0].sym).toBe('XAUUSD')
    const t: any = new MfbSentimentService(); t.ctx = { log() {} }
    await t.pollHeatOnce(page('<html>hi</html>'))
    expect(t.heatError).toContain('no heat-map cells')
    await t.pollHeatOnce(page('Just a moment', 403))
    expect(t.heatBlockedUntilMs).toBeGreaterThan(Date.now() + 25 * 60_000)
  })
})
