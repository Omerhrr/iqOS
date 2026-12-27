import { test, expect } from 'bun:test'
import { MarketDataService } from '../src/plugins/market-data'

// A pair that has had no live tick yet (weekend, right after a restart) carries generated filler up to "now". Charts may show it, research may not.
test('on a live feed research reads only recorded candles; the filler stays for charts and for sim mode', () => {
  const m = new MarketDataService() as any
  const asset = m.assets[0].ticker
  const last = Math.floor(Date.now() / 60_000) * 60 - 2 * 86_400
  const real = Array.from({ length: 900 }, (_, i) => ({ time: last - (899 - i) * 60, open: 1.1, high: 1.1002, low: 1.0998, close: 1.1001, volume: 10 }))
  m.store = { getCandlesArchive: (_a: string, tf: string, n: number) => (tf === '1m' ? real.slice(-n) : []) }
  m.mode = 'live'
  expect(m.getCandles(asset, '1m', 5000, true).length).toBeGreaterThan(real.length) // the chart series has the filler
  const deep = m.getCandlesDeep(asset, '1m', 5000, true)
  expect(deep.length).toBe(real.length)
  expect(deep[deep.length - 1].time).toBe(last)
  expect(m.getCandlesDeep(asset, '5m', 500, true)).toEqual([]) // nothing recorded -> nothing, not invented bars
  m.mode = 'sim'
  expect(m.getCandlesDeep(asset, '1m', 5000, true).length).toBeGreaterThan(real.length)
})
