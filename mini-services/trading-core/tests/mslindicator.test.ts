import { test, expect } from 'bun:test'
import { computeMslIndicator, readMslIndicatorMeta } from '../src/analytics/mslindicator'
const candles = Array.from({ length: 200 }, (_, i) => { const c = 100 + Math.sin(i / 8) * 5; return { time: 1700000000 + i * 60, open: c - 0.2, high: c + 0.5, low: c - 0.5, close: c, volume: 10 } })
const SRC = `plot.title("Test RSI")
plot.pane("sub")
plot.category("momentum")
input len = 14 min 2 max 50 "Length"
plot.line("rsi", ind.rsi(len)[-1], "#38bdf8")
plot.level(30)
plot.level(70)
plot.band(0, 100)
plot.marker(ind.rsi(len)[-1] > 60, "down", "OB")
plot.zone(ind.rsi(len)[-1] < 40)
plot.hist(ind.rsi(len)[-1] - 50, "updown")
`
test('meta', () => {
  const r = readMslIndicatorMeta(SRC)
  expect(r.ok).toBe(true)
  if (r.ok) { expect(r.meta.title).toBe('Test RSI'); expect(r.meta.params[0].key).toBe('len'); expect(r.meta.category).toBe('momentum') }
})
test('compute', () => {
  const o = computeMslIndicator(candles as any, SRC, { len: 10 })
  expect(o.lines[0].key).toBe('rsi')
  expect(o.lines[0].values.length).toBe(200)
  expect(Number.isFinite(o.lines[0].values[199])).toBe(true)
  expect(o.levels).toEqual([30, 70])
  expect(o.hist?.values.length).toBe(200)
  expect(o.markers!.length + (o.zones?.length ?? 0)).toBeGreaterThan(0)
})
test('no plot errors', () => { expect(() => computeMslIndicator(candles as any, 'call when 1 > 0', {})).toThrow() })
test('draws + state + caps', () => {
  const src = `plot.title("D")\nplot.pane("overlay")\nvar e = px.close[-1]\ne = e + 0.2 * (px.close[-1] - e)\nplot.line("e", e)\ndraw.hline(px.high[-5])\ndraw.label(px.high[-1], 0, "now")\nplot.zone(px.close[-1] > px.close[-2])\n`
  const o = computeMslIndicator(candles as any, src, {})
  expect(o.draws!.length).toBe(2)
  expect(o.draws!.find((d) => d.kind === 'label')!.t1).toBe(candles[199].time)
  expect(o.lines[0].values[199]).toBeGreaterThan(0)
})
test('multi-timeframe and partner reads, no look-ahead', () => {
  const c5 = (n: number) => Array.from({ length: n }, (_, i) => { const x = 100 + Math.sin(i / 3) * 4; return { time: 1700000000 + i * 300, open: x, high: x + 1, low: x - 1, close: x, volume: 1 } })
  const base = Array.from({ length: 300 }, (_, i) => { const x = 100 + Math.sin(i / 15) * 4; return { time: 1700000000 + i * 60, open: x, high: x + 1, low: x - 1, close: x, volume: 1 } })
  const hi = Array.from({ length: 60 }, (_, i) => ({ time: 1700000000 + i * 300, open: 0, high: 0, low: 0, close: i, volume: 1 }))
  const src = `plot.title("MTF")\nplot.pane("sub")\nplot.line("h", ind.sma(1, "5m")[-1])\n`
  const o = computeMslIndicator(base as any, src, {}, 'mtf', { candlesFor: (tf) => (tf === '5m' ? (hi as any) : undefined) })
  // at base bar i the newest CLOSED 5m bar is floor((i+1)/5)-1 -> its close equals that index
  for (const i of [20, 100, 299]) expect(o.lines[0].values[i]).toBe(Math.floor((i + 1) / 5) - 1)
  void c5
})
test('runaway script is stopped', () => {
  const src = `plot.title("slow")\nlet s = 0\nfor j = 1 to 9000\n  s = s + j % 7\nend\nfor j = 1 to 9000\n  s = s + j % 5\nend\nfor j = 1 to 9000\n  s = s + j % 3\nend\nplot.line("s", s)\n`
  const big = Array.from({ length: 3000 }, (_, i) => ({ time: 1700000000 + i * 60, open: 1, high: 2, low: 0, close: 1, volume: 1 }))
  const t = Date.now()
  let err = ''
  try { computeMslIndicator(big as any, src, {}) } catch (e) { err = String(e) }
  expect(Date.now() - t).toBeLessThan(15000)
  expect(err).toMatch(/too slow|iterations/i)
}, 20000)
