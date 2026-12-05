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
test('live (non-OHLC) indicator: sampled per bar and aligned to candles', () => {
  let n = 0
  const svc = new MslCustomService() as any
  svc.persist = () => {}
  svc.ctx = { log() {}, use: () => ({ testScript: () => ({ ok: true, plots: { lines: [{ name: 'payout', value: 80 + n++ }], levels: [], fills: [], markers: [], zones: [] } }) }) }
  const spec = svc.save({ script: 'plot.title("Payout")\nplot.mode("live")\nplot.pane("sub")\nplot.line("payout", payout.value)\n' })
  expect(svc.isLive(spec.id)).toBe(true)
  const span = 60
  const now = Math.floor(Date.now() / 1000 / span) * span
  const cs = Array.from({ length: 5 }, (_, i) => ({ time: now - (4 - i) * span, open: 1, high: 1, low: 1, close: 1, volume: 0 }))
  const out = svc.liveSeries(spec.id, 'EURUSD', '1m', {}, cs)
  expect(out.lines[0].values[4]).toBe(80)
  expect(Number.isNaN(out.lines[0].values[0])).toBe(true)
  expect(() => getIndicatorDef(spec.id)!.compute(cs as any, {})).toThrow()
  svc.stop()
})
import { builtinIndicatorSources } from '../src/plugins/mslcustom'
test('a script can REPLACE a built-in, and removing it restores the original', () => {
  const svc = new MslCustomService() as any
  svc.ctx = { log() {} }; svc.persist = () => {}
  const before = computeIndicator('sma', candles as any, { period: 5 })!.output.lines[0].values[119]
  const spec = svc.save({ script: 'plot.title("My SMA")\nplot.pane("overlay")\nplot.replaces("sma")\ninput period = 20 min 2 max 200 "Period"\nplot.line("sma", ind.sma(period)[-1] + 1000)\n' })
  const mid = computeIndicator('sma', candles as any, { period: 5 })!.output.lines[0].values[119]
  expect(mid).toBeGreaterThan(before + 900)
  expect(svc.replacements()).toEqual({ sma: spec.id })
  expect(svc.specIdFor('sma')).toBe(spec.id)
  // the generated source of the ORIGINAL is still available while replaced
  expect(builtinIndicatorSources().find((b) => b.id === 'sma')).toBeTruthy()
  svc.remove(spec.id)
  expect(computeIndicator('sma', candles as any, { period: 5 })!.output.lines[0].values[119]).toBeCloseTo(before, 9)
  expect(svc.replacements()).toEqual({})
  expect(() => svc.save({ script: 'plot.title("x")\nplot.replaces("nope")\nplot.line("a", 1)\n' })).toThrow()
})
