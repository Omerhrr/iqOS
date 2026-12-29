import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BinanceHistory, parseBinanceName } from '../src/plugins/binancehistory'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { pairsNeeded } from '../src/analytics/pairlink'

const real = globalThis.fetch
afterEach(() => { globalThis.fetch = real })
const NOW = 1_798_555_230 // half way through a minute
let asked = 0
const fake = () => { asked = 0; globalThis.fetch = (async (u: any) => {
  asked++
  const q = new URL(String(u)).searchParams, a = Number(q.get('startTime')), b = Number(q.get('endTime')), out: unknown[] = []
  for (let t = a; t <= b && t <= NOW * 1000; t += 60_000) { const m = t / 60_000, p = 100 + (m % 7); out.push([t, `${p}`, `${p + 2}`, `${p - 2}`, `${p + 1}`, '10', t + 59_999, '0', 5, `${m % 10}`, '0', '0']) }
  return new Response(JSON.stringify(out))
}) as any }
const mk = (dir = mkdtempSync(join(tmpdir(), 'bh-'))) => new BinanceHistory(dir, () => NOW * 1000)

test('names', () => {
  expect(parseBinanceName('BINANCE:BTCUSD@90')).toEqual({ symbol: 'BTCUSDT', buy: false, daysAgo: 90 })
  expect(parseBinanceName('BINANCE:ETHUSD:BUY')).toEqual({ symbol: 'ETHUSDT', buy: true, daysAgo: 0 })
  expect(parseBinanceName('BTCUSD')).toBeNull(); expect(parseBinanceName('BTCUSD-OTC')).toBeNull()
})

test('newest window: closed minutes only, exact count, in order', async () => {
  fake()
  const c = await mk().window(parseBinanceName('BINANCE:BTCUSD')!, 60, 2500)
  expect(c.length).toBe(2500)
  expect(c[c.length - 1].time).toBe(NOW - (NOW % 60) - 60)
  expect(c.every((x, i) => !i || x.time === c[i - 1].time + 60)).toBe(true)
})

test('an older window ends that many days earlier; finished blocks come from disk the second time', async () => {
  fake()
  const dir = mkdtempSync(join(tmpdir(), 'bh-')), n = parseBinanceName('BINANCE:BTCUSD@30')!
  const c = await mk(dir).window(n, 60, 3000)
  expect(c[c.length - 1].time).toBe(NOW - (NOW % 60) - 60 - 30 * 86_400)
  expect(asked).toBeGreaterThan(2)
  await new Promise((r) => setTimeout(r, 100)); asked = 0
  expect(await mk(dir).window(n, 60, 3000)).toEqual(c); expect(asked).toBe(0)
})

test('buy volume and coarser bars', async () => {
  fake()
  const h = mk(), to = Math.floor(NOW / 300) * 300 - 600
  const all = await h.between(parseBinanceName('BINANCE:BTCUSD')!, 300, to, to), buy = await h.between(parseBinanceName('BINANCE:BTCUSD:BUY')!, 300, to, to)
  expect(all.length).toBe(1); expect(all[0].volume).toBe(50)
  expect(buy[0].volume).toBe([0, 1, 2, 3, 4].reduce((s, i) => s + ((to / 60 + i) % 10), 0))
})

test('a script reads Binance volume next to its own candles', async () => {
  fake()
  const h = mk(), own = await h.window(parseBinanceName('BINANCE:BTCUSD')!, 60, 300)
  const script = 'let v = pair.volume("BINANCE:BTCUSD", -1)\nlet b = pair.volume("BINANCE:BTCUSD:BUY", -1)\ncall when b / v > 0.75\nconfidence = 60\nexpiry = 1'
  const names = pairsNeeded(script, 'BTCUSD'); expect(names).toEqual(['BINANCE:BTCUSD', 'BINANCE:BTCUSD:BUY'])
  const partners = Object.fromEntries(await Promise.all(names.map(async (p) => [p, await h.between(parseBinanceName(p)!, 60, own[0].time, own[own.length - 1].time)] as const)))
  const r = backtestMslScript(own as never, script, { asset: 'BTCUSD', expiryBars: 1, barSeconds: 60, partners: partners as never })
  expect(r.ok).toBe(true); expect(r.trades.length).toBeGreaterThan(20)
  for (const t of r.trades) expect([8, 9]).toContain((own[t.index].time / 60) % 10)
})

test('an unknown coin says so', async () => {
  globalThis.fetch = (async () => new Response('{}', { status: 400 })) as any
  expect(mk().window(parseBinanceName('BINANCE:NOPEUSD')!, 60, 200)).rejects.toThrow('no market NOPEUSDT')
})
