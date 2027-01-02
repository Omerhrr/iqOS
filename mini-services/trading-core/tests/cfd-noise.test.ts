// CFD work: the noise-area rule, its backtest, the trader that runs it, paper spread and the live CFD book-keeping.
import { expect, test } from 'bun:test'
import { readNoiseArea, backtestNoiseArea, nyOpen, nySession } from '../src/analytics/noisearea'
import { CfdTraderService, DEFAULT_CFD_TRADER, sanitizeCfdConfig } from '../src/plugins/cfdtrader'
import * as X from '../src/plugins/execution'

const D = 86_400, T = (s: string) => Date.parse(s) / 1000
/** one US session of 30m bars from a list of 13 closes */
const day = (d: string, closes: number[], open = 100) => closes.map((c, i) => { const o = i ? closes[i - 1] : open; return { time: nyOpen(T(d + 'T15:00Z')) + i * 1800, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: 0 } })
const days = (from: string, n: number) => { const out: string[] = []; for (let t = T(from + 'T00:00Z'); out.length < n; t += D) { const w = new Date(t * 1000).getUTCDay(); if (w && w < 6) out.push(new Date(t * 1000).toISOString().slice(0, 10)) } return out }
const quiet = (k: number) => Array.from({ length: 13 }, (_, i) => 100 + (k % 2 ? 0.5 : -0.5) * (i === 12 ? 0 : 1)) // always half a percent away, back at 100 by the close
const ds = days('2026-11-09', 16), hist = ds.slice(0, 15).flatMap((d, k) => day(d, quiet(k)))
const up = [100.2, 100.4, 101, 101.2, 101.4, 101.6, 101.8, 102, 102.2, 102.4, 102.6, 102.8, 103]

test('New York hours follow daylight saving, weekends are shut', () => {
  expect(new Date(nyOpen(T('2026-07-01T15:00Z')) * 1000).toISOString()).toContain('13:30'); expect(new Date(nyOpen(T('2026-12-01T15:00Z')) * 1000).toISOString()).toContain('14:30')
  expect(nySession(T('2026-12-05T16:00Z'))).toBeNull(); expect(nySession(T('2026-12-04T21:00Z'))).toBeNull()
})
test('buys only once price is outside the normal move, and looks at nothing newer than now', () => {
  const cs = [...hist, ...day(ds[15], up)], o = nyOpen(T(ds[15] + 'T15:00Z'))
  expect(readNoiseArea(cs, o + 1799).ok).toBe(false)
  const a = readNoiseArea(cs, o + 2 * 1800 + 5); expect(a.signal).toBe('none'); expect(a.upper).toBeCloseTo(100.5, 6); expect(a.lower).toBeCloseTo(99.5, 6)
  const b = readNoiseArea(cs, o + 3 * 1800 + 5); expect(b.signal).toBe('call'); expect(b.price).toBe(101); expect(b.exitLong).toBe(false); expect(b.checkpoint).toBe(o + 5400)
  const c = readNoiseArea(cs, o + 3 * 1800 + 1700); expect(c).toEqual(b)
  expect(readNoiseArea(cs.slice(-40), o + 5405).reason).toContain('earlier sessions')
})
const last = (c: any[], opts = {}) => backtestNoiseArea(c, opts).trades.filter((t) => t.time > nyOpen(T(ds[15] + 'T15:00Z')))
test('backtest: one long held to the close, spread paid once; a fall is shorted unless long only; the stop cuts', () => {
  const r = last([...hist, ...day(ds[15], up)], { spreadPct: 0.05 })
  expect(r.length).toBe(1); expect(r[0].side).toBe('call'); expect(r[0].pct).toBeCloseTo((103 / 101 - 1) * 100 - 0.05, 3); expect(r[0].reason).toBe('close')
  const dn = day(ds[15], up.map((x) => 200 - x))
  expect(last([...hist, ...dn])[0].side).toBe('put'); expect(last([...hist, ...dn], { longOnly: true }).length).toBe(0)
  const spike = day(ds[15], up); spike[5].low = 90
  const s = last([...hist, ...spike], { stopPct: 1, spreadPct: 0 })[0]; expect(s.reason).toBe('stop'); expect(s.pct).toBeCloseTo(-1, 3)
  const turn = day(ds[15], [100.2, 100.4, 101, 101, 100, 100, 100, 100, 100, 100, 100, 100, 100])
  expect(last([...hist, ...turn])[0].reason).toBe('trail')
})

const trader = (now: number, cs: any[], open: any[] = [], cfg: any = {}) => {
  const placed: any[] = [], closed: string[] = []
  const s = Object.create(CfdTraderService.prototype) as any
  Object.assign(s, { config: sanitizeCfdConfig({ source: 'noise-area', enabled: true, ...cfg }, DEFAULT_CFD_TRADER), usedCheck: new Map(), exitTried: new Map(), cooldownUntil: new Map([['USNDAQ100:N', now + 999]]), log: [], stats: {}, dayKey: 'd', dayTrades: 0, now: () => now,
    ctx: { use: () => { throw new Error('none') } }, store: { listPositions: () => open.filter((p) => !closed.includes(p.id)), updateCfdLevels: () => {} },
    market: { getCandlesDeep: () => cs.filter((c) => c.time + 1800 <= now), listAssets: () => [{ ticker: 'USNDAQ100:N', open: true, leverage: 10 }], getPrice: () => 101 },
    exec: { account: () => ({ dayKey: 'd', balance: 10_000, dayStartBalance: 0, dayPnl: 0 }), closePosition: (id: string) => (closed.push(id), { ok: true }), placeOrder: async (o: any) => (placed.push(o), { ok: true, position: { id: 'n1' } }) } })
  return { s, placed, closed }
}
const o = nyOpen(T(ds[15] + 'T15:00Z')), cs = [...hist, ...day(ds[15], up)]
test('the trader buys right after the half hour, once, with an emergency stop and no target', async () => {
  const t = trader(o + 5400 + 20, cs); await t.s.scan(); await t.s.scan()
  expect(t.placed.length).toBe(1); expect(t.placed[0]).toMatchObject({ asset: 'USNDAQ100:N', side: 'call', kind: 'cfd', mode: 'paper', sl: 1.5, tp: undefined })
  expect(t.placed[0].amount * t.placed[0].leverage * 0.015).toBeCloseTo(100, 0) // 1% of 10,000 at risk
  const late = trader(o + 5400 + 400, cs); await late.s.scan(); expect(late.placed.length).toBe(0)
  const q = trader(o + 3600 + 20, cs); await q.s.scan(); expect(q.placed.length).toBe(0)
})
test('it lets a good trade run, closes it back inside, before the New York close, after a missed close, and after maxHoldMin', () => {
  const pos = (ts: number) => ({ id: 'p1', kind: 'cfd', note: 'cfd-trader:noise-area rr=0', asset: 'USNDAQ100:N', side: 'call', tsOpen: ts, entryPrice: 101, sl: 1.5, mode: 'live', tf: '1m' })
  const run = (now: number, c: any[], p: any, cfg = {}) => { const t = trader(now, c, [p], cfg); t.s.manage(); return t.closed.length }
  expect(run(o + 9000 + 10, cs, pos(o + 5420))).toBe(0)
  expect(run(o + 13 * 1800 - 100, cs, pos(o + 5420))).toBe(1)
  expect(run(o + D * 3, cs, pos(o + 5420))).toBe(1)
  const turn = [...hist, ...day(ds[15], [100.2, 100.4, 101, 101, 100, 100, 100, 100, 100, 100, 100, 100, 100])]
  expect(run(o + 5430, turn, pos(o + 5420))).toBe(0); expect(run(o + 9000 + 10, turn, pos(o + 5420))).toBe(1)
  expect(run(o + 9000 + 10, cs, pos(o + 5420), { maxHoldMin: 30 })).toBe(1)
  expect(run(o + 9000 + 10, cs, { ...pos(o + 5420), note: 'cfd-trader:plan' }, { source: 'plan' })).toBe(0)
})

const Svc = Object.values(X).find((v: any) => typeof v === 'function' && v.prototype?.settleLiveExpiry) as any
const exec = (pos: any, answers: Record<string, any>, ticks: any[] = []) => {
  const asked: any[] = [], settled: any[] = [], s = Object.create(Svc.prototype)
  Object.assign(s, { closingLive: new Set(), settlingLive: new Set(), closingCfdLive: new Set(), cfdCheckedAt: new Map(), expiryAttempts: new Map(), accountSource: 'iq', now: () => 1_798_533_500,
    store: { listPositions: () => [pos], getPosition: () => pos }, market: { mode: 'live', getPrice: () => 101 }, ctx: { log: () => {}, bus: { emit: () => {} }, use: () => ({ warmTicksFor: () => ticks }) },
    postLive: async (p: string, b: any) => { asked.push([p, b.mode]); return answers[p] }, settle: (...a: any[]) => { settled.push(a); pos.status = 'closed' } })
  Object.defineProperty(s, 'liveReady', { value: true })
  return { s, asked, settled }
}
const cfd = (mode: string) => ({ id: 'c', kind: 'cfd', mode, status: 'open', asset: 'USNDAQ100:N', side: 'call', amount: 100, leverage: 10, entryPrice: 100, liveOrderId: '777', tsOpen: 1_798_530_000, sl: 1.5 })
const wait = () => new Promise((r) => setTimeout(r, 20))
test('paper CFDs pay the spread, quoted when there is one', () => {
  const now = 1_798_533_500, a = exec(cfd('paper'), {}, [{ ts: now - 5, bid: 99.9, ask: 100.1 }])
  expect(a.s.cfdSpreadPct('USNDAQ100:N').pct).toBeCloseTo(0.2, 6); expect(exec(cfd('paper'), {}).s.cfdSpreadPct('USNDAQ100:N')).toEqual({ pct: 0.03, source: 'assumed' })
  a.s.closePosition('c'); expect(a.settled[0][1]).toBeCloseTo(100.899, 6); expect(a.settled[0][3]).toBeCloseTo(8.99, 6)
  const b = exec(cfd('paper'), {}); b.s.checkMargin(cfd('paper'), 98.49, now); expect(b.settled.length).toBe(1)
})
test('a live CFD IQ stopped out is booked with IQ\'s own figure; an open one stays', async () => {
  const closed = { ok: true, found: true, status: 'closed', pnl: -15.4, close_price: 98.5 }
  const a = exec(cfd('live'), { '/order_result': closed }); a.s.settleDue(); await wait()
  expect(a.asked).toEqual([['/order_result', 'cfd']]); expect(a.settled[0].slice(0, 4)).toEqual(['c', 98.5, 'closed', -15.4])
  const b = exec(cfd('live'), { '/order_result': { ok: true, found: true, status: 'open' } }); b.s.settleDue(); b.s.settleDue(); await wait(); expect(b.asked.length).toBe(1); expect(b.settled).toEqual([])
  const c = exec(cfd('live'), { '/close_trade': { ok: true, closed: false }, '/order_result': closed }); await c.s.requestLiveCfdClose(cfd('live')); expect(c.settled[0][3]).toBe(-15.4)
  const d = exec(cfd('live'), { '/close_trade': { ok: true, closed: false }, '/order_result': { ok: true, found: true, status: 'open' } }); await d.s.requestLiveCfdClose(cfd('live')); expect(d.settled).toEqual([])
})
