import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DealerBook, addUpDay, dollarGamma, parseContract } from '../src/analytics/gex'
import { GexHistory, parseGexName } from '../src/plugins/gexhistory'
import { backtestMslScript } from '../src/analytics/mslbacktest'

const real = globalThis.fetch
afterEach(() => { globalThis.fetch = real })
const DAY = 86_400, NOW = Date.UTC(2026, 5, 20, 12, 0, 30) / 1000

test('contracts and names', () => {
  expect(parseContract('BTC-24APR26-72000-C')).toEqual({ strike: 72000, expiry: Date.UTC(2026, 3, 24, 8) / 1000 })
  expect(parseContract('BTC-PERPETUAL')).toBeNull()
  expect(parseGexName('GEX:BTC')).toEqual({ coin: 'BTC', field: 'net' }); expect(parseGexName('gex:eth:flip')).toEqual({ coin: 'ETH', field: 'flip' }); expect(parseGexName('GEX:SOL')).toBeNull()
})
test('gamma agrees with a numerical second derivative of Black-Scholes', () => {
  const N = (x: number) => { const n = 4000, h = (x + 8) / n; let s = 0; for (let i = 0; i <= n; i++) s += (i === 0 || i === n ? 0.5 : 1) * Math.exp(-((-8 + i * h) ** 2) / 2); return s * h / Math.sqrt(2 * Math.PI) }
  const v = 0.6 * Math.sqrt(7 / 365), call = (S: number) => { const d = Math.log(S / 100) / v + v / 2; return S * N(d) - 100 * N(d - v) }
  const g = (call(103.1) - 2 * call(103) + call(102.9)) / 0.01
  expect(dollarGamma(103, 100, v)).toBeCloseTo(g * 103 * 103 / 100, 3)
})
test('takers buying leaves dealers short, takers selling leaves them long; expired contracts leave; flip lies between', () => {
  const t0 = Date.UTC(2026, 5, 1) / 1000, tr = (instrument: string, side: 'buy' | 'sell', amount: number) => ({ instrument, side, amount, iv: 50, index: 100000, ts: (t0 + 60) * 1000 })
  const mk = (...x: ReturnType<typeof tr>[]) => { const d = addUpDay(x, t0), b = new DealerBook(); b.add(d.rows); b.price = 100000; return b }
  expect(mk(tr('BTC-12JUN26-100000-C', 'buy', 100)).snap(t0 + 1800)!.net).toBeLessThan(0)
  const long = mk(tr('BTC-12JUN26-100000-P', 'sell', 100))
  expect(long.snap(t0 + 1800)!.net).toBeGreaterThan(0); expect(long.snap(Date.UTC(2026, 5, 12, 8) / 1000)).toBeNull()
  const s = mk(tr('BTC-12JUN26-104000-C', 'sell', 100), tr('BTC-12JUN26-94000-P', 'buy', 100)).snap(t0 + 1800)!
  expect(s.net).toBeGreaterThan(0); expect(s.flip).toBeGreaterThan(94000); expect(s.flip).toBeLessThan(100000); expect(s.up).toBe(104000); expect(s.gross).toBeGreaterThan(s.net)
})

let asked = 0, oldHostOnly = false
const fake = () => { asked = 0; globalThis.fetch = (async (u: any) => {
  asked++
  const url = new URL(String(u)), q = url.searchParams, a = Number(q.get('start_timestamp')), b = Math.min(Number(q.get('end_timestamp')), NOW * 1000), all: any[] = []
  if (!(oldHostOnly && url.host.startsWith('www'))) for (let t = Math.ceil(a / 60_000) * 60_000; t <= b; t += 60_000) all.push({ trade_id: String(t), timestamp: t, instrument_name: 'BTC-25DEC26-100000-C', direction: new Date(t).getUTCHours() < 6 ? 'sell' : 'buy', amount: 1, iv: 50, index_price: 100000 })
  return new Response(JSON.stringify({ result: { trades: all.slice(0, 1000), has_more: all.length > 1000 } }))
}) as any }
const times = Array.from({ length: 300 }, (_, i) => NOW - (NOW % 60) - 60 * (300 - i))
const ready = async (h: GexHistory) => { for (let i = 0; i < 400; i++) { try { return await h.bars(parseGexName('GEX:BTC')!, times, 60) } catch (e) { if (!/still to download/.test(String(e)) || /Last problem/.test(String(e))) throw e; await new Promise((r) => setTimeout(r, 25)) } } throw new Error('never ready') }

test('downloads in the background, says so, pages without loss, second run asks for finished days from disk', async () => {
  fake(); oldHostOnly = false
  const dir = mkdtempSync(join(tmpdir(), 'gx-')), h = new GexHistory(dir, () => NOW * 1000, 0)
  await expect(h.bars(parseGexName('GEX:BTC')!, times, 60)).rejects.toThrow(/still to download/)
  const b = await ready(h)
  expect(b.length).toBe(300); expect(b.every((x) => x.close < 0)).toBe(true) // 18 hours of buying against 6 of selling
  // no peeking: the value only changes on the bar that closes on a half hour
  for (let i = 1; i < b.length; i++) if (b[i].close !== b[i - 1].close) expect((b[i].time + 60) % 1800).toBe(0)
  const first = asked; expect(first).toBeGreaterThanOrEqual(36 * 2 - 1)
  asked = 0; await ready(new GexHistory(dir, () => NOW * 1000, 0)); expect(asked).toBeLessThanOrEqual(2) // only today
})
test('falls back to the history host, and a script can read a negative value', async () => {
  fake(); oldHostOnly = true
  const h = new GexHistory(mkdtempSync(join(tmpdir(), 'gx-')), () => NOW * 1000, 0), g = await ready(h)
  const own = times.map((time) => ({ time, open: 1, high: 2, low: 0.5, close: 1 + (time % 7) / 100, volume: 1 }))
  const r = backtestMslScript(own as any, 'let g = pair.close("GEX:BTC", -1)\ncall when g < 0\nconfidence = 60\nexpiry = 1', { asset: 'BTCUSD', expiryBars: 1, barSeconds: 60, partners: { 'GEX:BTC': g as any }, warmupBars: 60 } as any)
  expect(r.ok).toBe(true); expect((r as any).trades.length).toBeGreaterThan(100)
})
