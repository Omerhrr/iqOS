import { test, expect } from 'bun:test'
import { backtestMslScript } from '../src/analytics/mslbacktest'
let p = 1.1, s = 7
const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647
const c = Array.from({ length: 9000 }, (_, i) => { const o = p; p += (rnd() - 0.5) * 2e-4; return { time: 1_700_000_040 + i * 60, open: o, close: p, high: Math.max(o, p) + 1e-5, low: Math.min(o, p) - 1e-5, volume: 9 } })
const run = (script: string, bars: typeof c) => backtestMslScript(bars, script, { asset: 'X', expiryBars: 1, barSeconds: 60, warmupBars: 60, payout: 0.85 } as never)
const direct = 'let up = ind.ema(20)[-1] > ind.ema(50)[-1]\ncall when up and ind.rsi(7)[-1] < 35\nput when not up and ind.rsi(7)[-1] > 65\nconfidence = 60'

test('a long run, done in blocks, gives every bar the signal a short run over the same candles gives it', () => {
  const long = run(direct, c), short = run(direct, c.slice(4000))
  expect(long.trades.length).toBeGreaterThan(300)
  const from = c[4000 + 600].time, pick = (r: typeof long) => r.trades.filter((t) => t.time >= from).map((t) => [t.time, t.direction, t.entry, t.exit, t.win])
  expect(pick(long).length).toBeGreaterThan(100)
  expect(pick(long)).toEqual(pick(short))
  for (const t of long.trades) expect(c[t.index].time).toBe(t.time)
  expect(new Set(long.trades.map((t) => t.index)).size).toBe(long.trades.length)
})
test('state kept between bars and the higher timeframe run across block borders', () => {
  for (const script of ['let x = since(ind.rsi(7)[-1] < 20)\ncall when x == 3\nconfidence = 60', 'let h = ind.rsi(14, "5m")\ncall when h[-1] < 40 and ind.rsi(7)[-1] < 30\nconfidence = 60']) {
    const a = run(script, c), b = run(script, c.slice(4000))
    expect([a.ok, b.ok, a.error]).toEqual([true, true, undefined])
    const f = c[4000 + 1000].time, pick = (r: typeof a) => r.trades.filter((t) => t.time >= f).map((t) => t.time)
    expect(pick(a).length).toBeGreaterThan(10)
    expect(pick(a)).toEqual(pick(b))
  }
})
