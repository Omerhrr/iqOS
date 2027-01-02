import { test, expect } from 'bun:test'
import { tmpdir } from 'os'
import { join } from 'path'
import { MarketDataService, ARCHIVE_CAPS } from '../src/plugins/market-data'
import { Store } from '../src/store'
import { DbWriter } from '../src/lib/dbwriter'

const now = Math.floor(Date.now() / 60_000) * 60
const bar = (t: number, p = 1.1) => ({ time: t, open: p, high: p + 0.0002, low: p - 0.0002, close: p + 0.0001, volume: 5 })
/** a sidecar that answers like IQ: `size` bars ending at `end`, nothing on "closed" minutes, history starting at `first` */
function broker(first: number, opts: { wrongAt?: number; failFirst?: number } = {}) {
  let calls = 0
  const s = Bun.serve({ port: 0, fetch(req) {
    const q = new URL(req.url).searchParams, end = Number(q.get('end')), size = Number(q.get('size'))
    calls++
    if (opts.failFirst && calls <= opts.failFirst) return Response.json({ ok: false, error: 'iqair bus busy' })
    const out = []
    for (let t = Math.floor(end / 60) * 60; t >= first && out.length < size; t -= 60) { const d = (now - t) / 86_400; if (d > 2 && d < 4) continue; out.unshift(bar(t, opts.wrongAt && calls >= opts.wrongAt ? 150 : 1.1)) }
    return Response.json({ ok: true, candles: out })
  } })
  return { url: `http://127.0.0.1:${s.port}`, stop: () => s.stop(true), calls: () => calls }
}
async function run(b: ReturnType<typeof broker>, days: number) {
  const m = new MarketDataService() as any
  const store = new Store(join(tmpdir(), `hist-${Math.random().toString(36).slice(2)}.sqlite`))
  Object.assign(m, { store, mode: 'live', liveUrl: b.url, ctx: { log: () => {} }, dbwOf: () => null })
  const job = { status: 'running', days, pairs: [{ asset: 'EURUSD', state: 'waiting', bars: 0 }] }
  await m.runHistory(job, 0)
  b.stop()
  return { p: job.pairs[0] as any, rows: store.getCandlesArchive('EURUSD', '1m', 40_000), store }
}

test('walks back over a closed weekend to the requested day, no duplicates, no forming bar', async () => {
  const { p, rows } = await run(broker(0, { failFirst: 2 }), 10)
  expect(p.state).toBe('done')
  expect(rows.length).toBe(p.bars)
  expect(rows.length).toBeGreaterThan(8 * 1440 - 5)
  expect(rows[rows.length - 1].time).toBe(now - 60 + (Math.floor(Date.now() / 60_000) * 60 - now) * 0)
  expect(rows[0].time).toBeGreaterThanOrEqual(now - 10 * 86_400)
  expect(new Set(rows.map((r) => r.time)).size).toBe(rows.length)
})
test('stops where IQ has no more', async () => { const { p, rows } = await run(broker(now - 1500 * 60), 30); expect(p.note).toContain('no older'); expect(rows.length).toBe(1500) })
test('an answer with another pair\'s prices is never stored', async () => {
  const { p, rows } = await run(broker(0, { wrongAt: 3 }), 30)
  expect(p.state).toBe('error'); expect(rows.length).toBe(2000); expect(rows.every((r) => r.close < 2)).toBe(true)
})
test('pruning keeps a month of 1m and 4000 of the rest, on both the worker and the main thread', async () => {
  for (const viaWorker of [true, false]) {
    const path = join(tmpdir(), `prune-${Math.random().toString(36).slice(2)}.sqlite`), store = new Store(path)
    const rows = (tf: string, n: number) => Array.from({ length: n }, (_, i) => ({ asset: 'EURUSD', tf, ...bar(60 * i) }))
    store.saveCandles([...rows('1m', 40_050), ...rows('5m', 4_050)])
    if (viaWorker) { const w = new DbWriter(path); w.pruneCandles(4000, ARCHIVE_CAPS); await w.drain(20_000); w.close() } else store.pruneArchive(4000, ARCHIVE_CAPS)
    expect(store.getCandlesArchive('EURUSD', '1m', 99_999).length).toBe(40_000)
    expect((store.archiveStatsForAsset('EURUSD') as any).perTf.map((x: any) => x.n)).toEqual([40_000, 4_000])
  }
})
test('a busy broker link is waited out, however many times it says so', async () => { const { p, rows } = await run(broker(now - 1500 * 60, { failFirst: 9 }), 30); expect(p.state).toBe('done'); expect(rows.length).toBe(1500) })
test('candles already stored are not asked for again; a hole is', async () => {
  const m = new MarketDataService() as any
  const store = new Store(join(tmpdir(), `have-${Math.random().toString(36).slice(2)}.sqlite`))
  const all = Array.from({ length: 5000 }, (_, i) => bar(now - 60 * (i + 1))).filter((c) => { const d = (now - c.time) / 60; return d < 2300 || d > 2500 })
  store.saveCandles(all.map((c) => ({ asset: 'EURUSD', tf: '1m', ...c })))
  const b = broker(now - 5000 * 60)
  Object.assign(m, { store, mode: 'live', liveUrl: b.url, ctx: { log: () => {} }, dbwOf: () => null })
  const job = { status: 'running', days: 30, pairs: [{ asset: 'EURUSD', state: 'waiting', bars: 0 }] }
  await m.runHistory(job, 0); b.stop()
  expect(b.calls()).toBeLessThanOrEqual(3)
  expect(store.getCandlesArchive('EURUSD', '1m', 40_000).length).toBe(5000)
})
test('refuses without a live feed', () => { const m = new MarketDataService() as any; m.store = {}; expect(m.startHistory(['EURUSD'], 30).ok).toBe(false) })
test('30m candles go back years and land under their own timeframe', async () => {
  const at = Math.floor(Date.now() / 1_800_000) * 1800, sizes: string[] = []
  const srv = Bun.serve({ port: 0, fetch(req) { const q = new URL(req.url).searchParams, end = Number(q.get('end')); sizes.push(q.get('tf')!); const out = []; for (let t = Math.floor(end / 1800) * 1800; out.length < 1000; t -= 1800) out.unshift(bar(t)); return Response.json({ ok: true, candles: out }) } })
  const m = new MarketDataService() as any, store = new Store(join(tmpdir(), `h30-${Math.random().toString(36).slice(2)}.sqlite`))
  Object.assign(m, { store, mode: 'live', liveUrl: `http://127.0.0.1:${srv.port}`, ctx: { log: () => {} }, dbwOf: () => null })
  await m.runHistory({ status: 'running', tf: '30m', days: 100, pairs: [{ asset: 'USNDAQ100:N', state: 'waiting', bars: 0 }] }, 0); srv.stop(true)
  const rows = store.getCandlesArchive('USNDAQ100:N', '30m', 40_000)
  expect(new Set(sizes)).toEqual(new Set(['1800'])); expect(rows.length).toBe(4800); expect(rows[0].time).toBe(at - 100 * 86_400)
  expect(m.startHistory(['EURUSD'], 30, '7m').ok).toBe(false)
})
