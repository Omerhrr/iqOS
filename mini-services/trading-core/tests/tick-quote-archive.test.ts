import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Store } from '../src/store'
import { DbWriter } from '../src/lib/dbwriter'
import { tmpdir } from 'os'
import { join } from 'path'

test('an old tick archive is upgraded in place, keeps its rows, and stores bid / ask from then on', async () => {
  const path = join(tmpdir(), `tqa-${Date.now()}.sqlite`)
  const old = new Database(path, { create: true })
  old.run('CREATE TABLE ticks_archive (asset TEXT NOT NULL, ts INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset, ts))')
  old.run("INSERT INTO ticks_archive VALUES ('USDJPY', 1, 161.5)")
  old.close()
  new Store(path)
  const store = new Store(path) // opening twice is harmless
  const w = new DbWriter(path)
  w.saveTicks([{ asset: 'USDJPY', ts: 2, price: 161.6, bid: 161.5, ask: 161.7, qb: 161.4, qa: 161.8 }])
  await w.drain()
  store.saveTicks([{ asset: 'USDJPY', ts: 3, price: 161.7 }])
  const want = [
    { ts: 1, price: 161.5, bid: null, ask: null, qb: null, qa: null },
    { ts: 2, price: 161.6, bid: 161.5, ask: 161.7, qb: 161.4, qa: 161.8 },
    { ts: 3, price: 161.7, bid: null, ask: null, qb: null, qa: null },
  ]
  expect(store.getTicksArchive('USDJPY', 10)).toEqual(want)
  expect(await w.getTicks('USDJPY', 10) as any).toEqual(want)
  w.close()
})
