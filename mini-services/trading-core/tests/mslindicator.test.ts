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
