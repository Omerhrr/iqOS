import { test, expect } from 'bun:test'
import { Store } from '../src/store'
import { DbWriter } from '../src/lib/dbwriter'
import { tmpdir } from 'os'
import { join } from 'path'

test('db worker writes ticks/candles off-thread and serves history reads', async () => {
  const path = join(tmpdir(), `dbw-${Date.now()}.sqlite`)
  const store = new Store(path)
  const w = new DbWriter(path)
  expect(w.alive).toBe(true)
  const rows = Array.from({ length: 500 }, (_, i) => ({ asset: 'EURUSD', ts: 1000 + i, price: 1 + i / 1000 }))
  expect(w.saveTicks(rows)).toBe(true)
  expect(w.saveCandles([{ asset: 'EURUSD', tf: '1m', time: 60, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 }])).toBe(true)
  await w.drain()
  const got = await w.getTicks('EURUSD', 100)
  expect(got.length).toBe(100)
  expect(got[99].ts).toBe(1499)
  expect(store.getTicksArchive('EURUSD', 10).length).toBe(10)
  w.pruneTicks(50)
  await w.drain()
  expect((await w.getTicks('EURUSD', 1000)).length).toBe(50)
  w.close()
  expect(w.saveTicks(rows)).toBe(false)
})
