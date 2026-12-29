import { afterEach, expect, test } from 'bun:test'
import { MarketDataService } from '../src/plugins/market-data'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })
const MIN = 1798552800 // a full minute

function mk(assets = ['BTCUSD']) {
  const events: any[] = []
  const m: any = new MarketDataService()
  Object.assign(m, {
    ctx: { log: () => {}, use: () => { throw new Error('none') }, bus: { emit: (n: string, p: any) => { if (n === 'candle' && p.tf === '1m' && p.closed) events.push([p.asset, p.candle.time, p.candle.close]) } } },
    mode: 'live', liveUrl: 'http://x', activeAsset: 'EURUSD',
  })
  m.livePollAssets = () => assets
  for (const a of assets) for (const tf of ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']) { m.closed.set(m.key(a, tf), []); m.liveClean.add(m.key(a, tf)) }
  return { m, events }
}
const at = (sec: number, f: () => Promise<any>) => { const n = Date.now; Date.now = () => sec * 1000; return f().finally(() => { Date.now = n }) }
const price = (p: number, src = 'stream') => { globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, price: p, src }))) as any }

test('a finished candle is announced by the next fast price, for every traded pair', async () => {
  const { m, events } = mk(['BTCUSD', '^XDE'])
  m.lastFeedBarByAsset.set('BTCUSD', MIN); m.lastFeedBarByAsset.set('^XDE', MIN)
  price(100); await at(MIN + 57, () => m.fastPrices())
  price(101); await at(MIN + 59, () => m.fastPrices())
  expect(events.length).toBe(0)
  await at(MIN + 61, () => m.fastPrices())
  expect(events).toEqual([['BTCUSD', MIN, 101], ['^XDE', MIN, 101]])
})

test('an unchanged price still closes the bar at the minute', async () => {
  const { m, events } = mk(); m.lastFeedBarByAsset.set('BTCUSD', MIN)
  price(100); await at(MIN + 58, () => m.fastPrices()); await at(MIN + 60, () => m.fastPrices())
  expect(events).toEqual([['BTCUSD', MIN, 100]])
})

test('a closed market does not tick, and a pair without a stream is not hammered', async () => {
  const { m } = mk(); m.lastFeedBarByAsset.set('BTCUSD', MIN - 4000)
  price(100); await at(MIN, () => m.fastPrices())
  expect(m.candles.size).toBe(0)
  let calls = 0
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ ok: true, price: 100, src: 'roundtrip' })) }) as any
  await at(MIN + 2, () => m.fastPrices()); await at(MIN + 4, () => m.fastPrices()); await at(MIN + 6, () => m.fastPrices())
  expect(calls).toBe(1)
})

test('an old price of the slow poll cannot reopen a finished bar (it would be announced twice)', async () => {
  const { m, events } = mk()
  m.applyTick('BTCUSD', '1m', { ts: MIN + 58, price: 100, vol: 0 })
  m.applyTick('BTCUSD', '1m', { ts: MIN + 61, price: 101, vol: 0 })
  m.applyTick('BTCUSD', '1m', { ts: MIN + 59, price: 99, vol: 0 })
  m.applyTick('BTCUSD', '1m', { ts: MIN + 63, price: 102, vol: 0 })
  expect(events).toEqual([['BTCUSD', MIN, 100]])
})

test('history refresh: a new bar announces the finished one once, an old answer changes nothing', async () => {
  const { m, events } = mk()
  const bar = (time: number, close: number) => ({ time, open: 1, high: 1, low: 1, close, volume: 5 })
  m.applyTick('BTCUSD', '1m', { ts: MIN + 50, price: 100, vol: 0 })
  m.closed.set(m.key('BTCUSD', '1m'), [bar(MIN, 100.5), bar(MIN + 60, 101)])
  m.adoptForming('BTCUSD', '1m', bar(MIN + 60, 101))
  expect(events).toEqual([['BTCUSD', MIN, 100.5]])
  m.adoptForming('BTCUSD', '1m', bar(MIN, 100))
  m.applyTick('BTCUSD', '1m', { ts: MIN + 65, price: 102, vol: 0 })
  expect(events.length).toBe(1)
  expect(m.candles.get(m.key('BTCUSD', '1m')).time).toBe(MIN + 60)
})

test('a pair is polled under IQ\'s own spelling, so a bot on XAUUSD-op sees its candles', () => {
  const m: any = Object.assign(Object.create(MarketDataService.prototype), {
    activeAsset: 'EURUSD', warnedPollCap: 0, assets: [{ ticker: 'EURUSD' }, { ticker: 'XAUUSD-op' }],
    store: { listBots: () => [{ bot: { enabled: true, watchlist: ['XAUUSD-op', 'btcusd'] } }] }, ctx: { log: () => {}, use: () => undefined },
  })
  expect(m.livePollAssets()).toEqual(['EURUSD', 'XAUUSD-op', 'BTCUSD'])
})
