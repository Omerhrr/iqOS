import { test, expect } from 'bun:test'
import { computeMslChartType } from '../src/analytics/mslindicator'
const candles = Array.from({ length: 80 }, (_, i) => { const c = 100 + Math.sin(i / 5) * 3; return { time: 1700000000 + i * 60, open: c - 0.3, high: c + 0.6, low: c - 0.6, close: c, volume: 3 } })
test('smoothed candles', () => {
  const src = 'input n = 3 min 1 max 20 "Smooth"\nplot.candle(ind.sma(n)[-2], px.high[-1], px.low[-1], ind.sma(n)[-1])\n'
  const bars = computeMslChartType(candles as any, src, { n: 4 })
  expect(bars.length).toBeGreaterThan(40)
  for (const b of bars) { expect(b.high).toBeGreaterThanOrEqual(Math.max(b.open, b.close)); expect(b.low).toBeLessThanOrEqual(Math.min(b.open, b.close)) }
})
test('no candle -> error', () => { expect(() => computeMslChartType(candles as any, 'plot.line("x", 1)', {})).toThrow() })
