import { test, expect } from 'bun:test'
import { runScan } from '../src/lib/heavy'
import { scanSnapshot } from '../src/analytics/engine'

const candles = Array.from({ length: 400 }, (_, i) => {
  const c = 1 + Math.sin(i / 9) * 0.01 + i * 0.00005
  return { time: 1_700_000_000 + i * 60, open: c - 0.0002, high: c + 0.0005, low: c - 0.0005, close: c, volume: 100 + (i % 7) }
})

test('scan worker returns the same snapshot as inline scoring, and isolates a bad pair', async () => {
  const items = [{ asset: 'EURUSD', tf: '1m', candles }, { asset: 'BAD', tf: '1m', candles: [] }]
  const out = await runScan<{ snap?: any; error?: string }[]>('scanSnapshots', [items])
  expect(out.length).toBe(2)
  const inline = scanSnapshot(candles as any, 'EURUSD', '1m' as any)
  expect(out[0].snap.score).toBe(inline.score)
  expect(out[0].snap.price).toBe(inline.price)
  expect(out[1].error || out[1].snap).toBeDefined()
})
