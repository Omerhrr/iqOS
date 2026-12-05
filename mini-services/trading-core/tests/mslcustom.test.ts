import { test, expect } from 'bun:test'
import { MslCustomService } from '../src/plugins/mslcustom'
import { getIndicatorDef, computeIndicator } from '../src/analytics/registry'
const candles = Array.from({ length: 120 }, (_, i) => { const c = 100 + Math.sin(i / 7) * 4; return { time: 1700000000 + i * 60, open: c, high: c + 1, low: c - 1, close: c, volume: 5 } })
test('save registers into the library and computes', () => {
  const svc = new MslCustomService() as any
  svc.ctx = { log() {} }; svc.persist = () => {}
  const spec = svc.save({ script: 'plot.title("Close x2")\nplot.pane("sub")\ninput k = 2 min 1 max 5 "Mult"\nplot.line("x", px.close[-1] * k)\n' })
  expect(spec.id).toBe('msl_close_x2')
  const d = getIndicatorDef(spec.id)!
  expect(d.params[0].key).toBe('k')
  const r = computeIndicator(spec.id, candles as any, { k: 3 })!
  expect(r.output.lines[0].values[119]).toBeCloseTo(candles[119].close * 3, 6)
  expect(svc.remove(spec.id)).toBe(true)
  expect(getIndicatorDef(spec.id)).toBeUndefined()
})
test('chart types save/list/remove', () => {
  const svc = new MslCustomService() as any
  svc.ctx = { log() {} }; svc.persist = () => {}
  const c = svc.saveChart({ script: 'plot.title("Smooth")\nplot.candle(ind.sma(3)[-2], px.high[-1], px.low[-1], ind.sma(3)[-1])\n' })
  expect(c.id).toBe('mslc_smooth')
  expect(svc.listCharts().length).toBe(1)
  expect(() => svc.saveChart({ script: 'plot.line("x",1)' })).toThrow()
  expect(svc.removeChart(c.id)).toBe(true)
})
