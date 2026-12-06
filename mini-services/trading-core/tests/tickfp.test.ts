import { test, expect } from 'bun:test'
import { computeTickFootprint } from '../src/analytics/tickdesk'
test('tick footprint: one fixed ladder, cumulative delta, history span', () => {
  const T0 = 1_700_000_000_000
  const ticks: { ts: number; price: number }[] = []
  let p = 1.1
  for (let i = 0; i < 1800; i++) { p += (i % 3 === 0 ? -1 : 1) * 0.00002 + (i % 50 === 0 ? 0.0001 : 0); ticks.push({ ts: T0 + i * 1000, price: +p.toFixed(6) }) }
  const r = computeTickFootprint(ticks, { bucketSec: 60, maxBuckets: 100, nowMs: T0 + 1800_000 })
  expect(r.ok).toBe(true)
  expect(r.step).toBeGreaterThan(0)
  for (const c of r.candles) for (const row of c.rows) expect(Math.abs((row.priceHigh - row.priceLow) - r.step!)).toBeLessThan(1e-9)
  // same price level = same row key across buckets
  const mids = new Set(r.candles.flatMap((c) => c.rows.map((x) => +x.mid.toFixed(9))))
  const rowsPerBucket = r.candles.reduce((n, c) => n + c.rows.length, 0)
  expect(mids.size).toBeLessThan(rowsPerBucket)
  const last = r.candles[r.candles.length - 1]
  expect(last.cumDelta).toBe(r.candles.reduce((n, c) => n + c.delta, 0))
  expect(r.fromTs).toBe(T0); expect(r.toTs).toBe(T0 + 1799_000)
  expect(computeTickFootprint(ticks, { bucketSec: 60, maxBuckets: 500, nowMs: T0 + 1800_000 }).candles.length).toBeLessThanOrEqual(30)
})
