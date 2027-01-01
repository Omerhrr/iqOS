import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { breaksOf, insideHours, learnHours, tradingHours } from '../src/analytics/tradinghours'
import { MarketDataService } from '../src/plugins/market-data'
import { Store } from '../src/store'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })
const D = Date.UTC(2026, 11, 31) / 1000, H = 3600, MIN = 1798552800
const TFS = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']
const dir = () => mkdtempSync(join(tmpdir(), 'oc-'))
function mk(store: any = null) {
  const m: any = new MarketDataService(), log: string[] = []
  Object.assign(m, { ctx: { log: (_: string, x: string) => log.push(x), use: () => { throw new Error('none') }, bus: { emit: () => {} } }, mode: 'live', liveUrl: 'http://x', activeAsset: 'EURUSD', store })
  return { m, log }
}
const bar = (time: number, close: number, open = 100) => ({ time, open, high: 110, low: 90, close, volume: 5 })

// ---- opening hours ----
const days = (n: number, skip: number[] = []) => Array.from({ length: n }, (_, i) => D + i * 86400).filter((_, i) => !skip.includes(i)).flatMap((d) => [[d, d + 15 * H], [d + 15.5 * H, d + 86400 - 60]])
test("IQ's schedule: the daily break is found, the 23:59 seam and a missing holiday are not breaks", () => {
  expect(breaksOf(days(7))!.breaks).toEqual([{ fromMin: 900, lenMin: 30 }])
  expect(breaksOf(days(8, [1]))!.breaks!.length).toBe(1)
  expect(breaksOf([[D, D + 86340], [D + 86400, D + 2 * 86400]])).toBeNull()
  expect(breaksOf(days(7))!.text).toBe('daily, closed 15:00-15:30 UTC')
})
test('no trade may be open during the break; ending exactly at its start is fine', () => {
  learnHours('ZZZUSD', days(7)); const h = tradingHours('ZZZUSD'), ok = (from: number, min: number) => insideHours(h, D + from * H, D + from * H + min * 60)
  expect([ok(14.75, 15), ok(14.75, 30), ok(15, 5), ok(15.25, 60), ok(15.5, 5), ok(23.9, 30), ok(2, 5)]).toEqual([true, false, false, false, true, true, true])
})
test('a break on some weekdays only applies there; ATOM is known before the schedule arrives; real pairs keep their own hours', () => {
  const w = Array.from({ length: 7 }, (_, i) => D + i * 86400).flatMap((d) => [0, 2, 6].includes(new Date(d * 1000).getUTCDay()) ? [[d, d + 4 * H], [d + 4.5 * H, d + 86400]] : [[d, d + 86400]])
  const h = breaksOf(w)!
  expect(h.breaks![0].dow).toEqual([0, 2, 6]); expect(h.text).toContain('(Sun Tue Sat)')
  expect(insideHours(h, D + 3.9 * H, D + 5 * H)).toBe(true)                       // 31 Dec 2026 is a Thursday
  expect(insideHours(h, D + 5 * 86400 + 3.9 * H, D + 5 * 86400 + 5 * H)).toBe(false) // Tuesday
  expect(insideHours(tradingHours('ATOMUSD'), D + 14.75 * H, D + 15.25 * H)).toBe(false)
  learnHours('EURUSD', days(7)); expect(tradingHours('EURUSD')!.text).toBe('03:00-20:30 UTC'); expect(tradingHours('BTCUSD')).toBeNull()
})

// ---- the other market's candles are set aside ----
test('real-market candles of an OTC name move to -REAL once, nothing is lost, other pairs stay', async () => {
  const d = dir(), store = new Store(join(d, 'a.db')), { m } = mk(store), path = join(d, 'charts.json')
  const row = (asset: string, tf: string, i: number) => ({ asset, tf, ...bar(MIN + i * 60, 1 + i) })
  store.saveCandles([...Array.from({ length: 12_000 }, (_, i) => row('USDSGD', '1m', i - 12_000)), row('USDSGD', '5m', 0), row('EURUSD', '1m', 0)])
  m.closed.set(m.key('USDSGD', '1m'), [bar(MIN, 1)]); m.closed.set(m.key('EURUSD', '1m'), [bar(MIN, 1)]); m.archivedUpTo.set(m.key('USDSGD', '1m'), MIN)
  expect(await m.setAsideRealCharts(['USDSGD', 'USDCOP'], path)).toEqual(['USDSGD', 'USDCOP'])
  expect(store.getCandlesArchive('USDSGD', '1m', 40_000).length).toBe(0)
  expect(store.getCandlesArchive('USDSGD-REAL', '1m', 40_000).length).toBe(12_000)
  expect(store.getCandlesArchive('USDSGD-REAL', '5m', 10).length).toBe(1)
  expect(store.getCandlesArchive('EURUSD', '1m', 10).length).toBe(1)
  expect(m.closed.get(m.key('USDSGD', '1m'))).toBeUndefined(); expect(m.closed.get(m.key('EURUSD', '1m')).length).toBe(1); expect(m.archivedUpTo.size).toBe(0)
  store.saveCandles([row('USDSGD', '1m', 5)])
  const again = mk(store).m                                                     // a restart: the list on disk says it is done
  expect(await again.setAsideRealCharts(['USDSGD'], path)).toEqual([])
  expect(store.getCandlesArchive('USDSGD', '1m', 10).length).toBe(1)
})

// ---- the final candle ----
const serve = (answers: any[][]) => { let n = 0; globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, candles: answers[Math.min(n++, answers.length - 1)] }))) as any; return () => n }
const at = (sec: number, f: () => Promise<any>) => { const n = Date.now, t0 = n(); Date.now = () => sec * 1000 + (n() - t0); return f().finally(() => { Date.now = n }) }
test('a close sampled too early is replaced by the broker\'s final one, once the next bar exists', async () => {
  const { m } = mk(), k = m.key('BTCUSD', '1m')
  m.closed.set(k, [bar(MIN - 60, 100), bar(MIN, 50891.59)])
  const calls = serve([[bar(MIN - 60, 100), bar(MIN, 50891.59)], [bar(MIN - 60, 100), bar(MIN, 50897.1), bar(MIN + 60, 50898)]])
  expect(await at(MIN + 60, () => m.settleBar('BTCUSD', '1m', MIN))).toBe(true)
  expect(calls()).toBe(2)
  expect(m.closed.get(k).map((c: any) => c.close)).toEqual([100, 50897.1])
  expect(m.archiveQueue.length).toBe(1)
})
test('a quiet pair without a next bar settles after 2 seconds; no answer = false; simulation does not wait', async () => {
  const { m } = mk()
  serve([[bar(MIN, 7)]])
  expect(await at(MIN + 63, () => m.settleBar('X', '1m', MIN))).toBe(true)
  globalThis.fetch = (async () => { throw new Error('down') }) as any
  expect(await at(MIN + 60, () => m.settleBar('X', '1m', MIN, 700))).toBe(false)
  m.mode = 'sim'; expect(await m.settleBar('X', '1m', MIN)).toBe(true)
})
test('a 5 minute bar is rebuilt from its five final minutes', async () => {
  const { m } = mk(), t = MIN
  serve([Array.from({ length: 6 }, (_, i) => bar(t + i * 60, 101 + i, 100 + i))])
  expect(await at(t + 301, () => m.settleBar('BTCUSD', '5m', t))).toBe(true)
  const c = m.closed.get(m.key('BTCUSD', '5m'))[0]
  expect([c.time, c.open, c.close, c.volume]).toEqual([t, 100, 105, 25])
})

// ---- names IQ sells both ways stay the real market ----
test('EURUSD, sent to the OTC price by the first version, gets its real candles back; the OTC minutes go to EURUSD-OTC', async () => {
  const { writeFileSync, readFileSync } = await import('node:fs')
  const d = dir(), store = new Store(join(d, 'a.db')), { m } = mk(store), path = join(d, 'charts.json'), M0 = MIN - (MIN % 86400)
  const row = (asset: string, tf: string, time: number, close: number) => ({ asset, tf, ...bar(time, close) })
  store.saveCandles([row('EURUSD-REAL', '1m', M0 - 86400, 1.05), row('EURUSD-REAL', '1m', M0 + 60, 9.99), row('EURUSD', '1m', M0 + 60, 1.03), row('GBPUSD', '1m', M0 + 60, 1.2)])
  writeFileSync(path, JSON.stringify({ done: ['EURUSD', 'USDSGD'] }))
  m.closed.set(m.key('EURUSD', '1m'), [bar(M0 + 60, 1.03)])
  const real = Array.from({ length: 600 }, (_, i) => bar(M0 + i * 60, 1.06, 1.06))
  serve([real])
  expect(await m.restoreRealCharts(['EURUSD', 'GBPUSD'], path)).toEqual(['EURUSD', 'GBPUSD'])
  const c = store.getCandlesArchive('EURUSD', '1m', 40_000)
  expect([c.length, c[0].close, c[2].time - c[1].time, new Set(c.slice(1).map((x) => x.close)).size]).toEqual([601, 1.05, 60, 1])
  expect(store.getCandlesArchive('EURUSD', '1h', 100).length).toBe(10)
  expect(store.getCandlesArchive('EURUSD-OTC', '1m', 10).map((x) => x.close)).toEqual([1.03])
  expect(store.getCandlesArchive('EURUSD-REAL', '1m', 10).length).toBe(0)
  expect(store.getCandlesArchive('GBPUSD', '1m', 40_000)[1].close).toBe(1.06)      // half-overwritten, never moved: just read again
  expect(m.closed.get(m.key('EURUSD', '1m'))).toBeUndefined()
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ done: ['USDSGD'], restored: ['EURUSD', 'GBPUSD'] })
  expect(await m.restoreRealCharts(['EURUSD'], path)).toEqual([])
  await m.setAsideRealCharts(['USDCOP'], path)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ done: ['USDCOP', 'USDSGD'], restored: ['EURUSD', 'GBPUSD'] })
})
test('no answer from IQ: nothing is moved, it is tried again; a fresh install has nothing to undo', async () => {
  const { writeFileSync } = await import('node:fs')
  const d = dir(), store = new Store(join(d, 'a.db')), { m } = mk(store), path = join(d, 'charts.json')
  serve([[]]); expect(await m.restoreRealCharts(['EURUSD'], path)).toEqual([])
  store.saveCandles([{ asset: 'EURUSD-REAL', tf: '1m', ...bar(MIN, 1.05) }]); writeFileSync(path, JSON.stringify({ done: ['EURUSD'] }))
  expect(await m.restoreRealCharts(['EURUSD'], path)).toEqual([])
  expect(store.getCandlesArchive('EURUSD-REAL', '1m', 10).length).toBe(1)
})

// ---- the digital list's long names know their payout ----
test('USDNGN-OTC / XAUUSD-op take the payout of the name IQ sells them under; a digital-only name stays a guess', () => {
  const { m } = mk()
  m.sidecarPayouts = new Map<string, any>([['USDNGN', { binary: 0.86, turbo: 0.79, blitz: 0.81 }], ['GC=F', { binary: 0.87, turbo: 0.84, blitz: null }], ...['USDNGN-OTC', 'XAUUSD-op', 'ONLYDIG-OTC'].map((t) => [t, { binary: null, turbo: null, blitz: null }] as [string, any])])
  m.optionNames = { USDNGN: 'turbo 2435 front.USDNGN-OTC*; blitz 2435 front.USDNGN-OTC*', 'GC=F': 'turbo 1857 front.XAUUSD-OTC; turbo 1912 front.XAUUSD-op (off)*' }
  expect([m.payoutFor('USDNGN-OTC', 'binary'), m.payoutFor('USDNGN-OTC', 'turbo'), m.payoutFor('USDNGN-OTC', 'blitz'), m.payoutFor('USDNGN', 'binary')]).toEqual([0.86, 0.79, 0.81, 0.86])
  expect(m.payoutFor('XAUUSD-op', 'turbo')).toBe(0.84)
  expect(m.payoutFor('ONLYDIG-OTC', 'binary')).not.toBe(0.86)
})
