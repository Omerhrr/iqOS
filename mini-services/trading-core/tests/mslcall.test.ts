import { test, expect } from 'bun:test'
import { MslCustomService, installBuiltinResolver } from '../src/plugins/mslcustom'
import { computeIndicator } from '../src/analytics/registry'
const bars = Array.from({ length: 120 }, (_, i) => { const c = 100 + Math.sin(i / 7) * 4; return { time: 1700000000 + i * 60, open: c - 0.2, high: c + 1, low: c - 1, close: c, volume: 5 } })
function svc() { const s = new MslCustomService() as any; installBuiltinResolver(s); s.ctx = { log() {} }; s.persist = () => {}; s.setDrawings = (a: string, l: unknown[]) => s.drawings.set(a, l); return s }
const wrap = (s: any, body: string) => { const sp = s.save({ script: `plot.title("Caller")\nplot.pane("sub")\n${body}\n` }); return computeIndicator(sp.id, bars as any, {})! }
test('indicator by saved name (spaces -> underscore)', () => {
  const s = svc()
  s.save({ script: 'plot.title("My pattern")\nplot.pane("sub")\nplot.line("big line", px.close[-1] * 2)\n' })
  const r = wrap(s, 'let a = ind.builtin("my_pattern")\nplot.line("x", a.big_line)')
  expect(r.output.lines[0].values[119]).toBeCloseTo(bars[119].close * 2)
  const r2 = wrap(s, 'let a = ind.builtin("My Pattern")\nplot.line("x", a.value)')
  expect(r2.output.lines[0].values[119]).toBeCloseTo(bars[119].close * 2)
})
test('custom chart type + heikin from a strategy', () => {
  const s = svc()
  s.saveChart({ script: 'plot.title("Dbl")\nplot.candle(px.open[-1] * 2, px.high[-1] * 2, px.low[-1] * 2, px.close[-1] * 2)\n' })
  const r = wrap(s, 'let c = ind.chart("dbl")\nplot.line("x", c.close)')
  expect(r.output.lines[0].values[119]).toBeCloseTo(bars[119].close * 2)
  const r2 = wrap(s, 'let c = ind.chart("heikin ashi")\nplot.line("x", c.close)')
  expect(Number.isFinite(r2.output.lines[0].values[119])).toBe(true)
})
test('drawing tools: built-in with anchors, and drawn on this pair', () => {
  const s = svc()
  const t0 = bars[20].time, t1 = bars[60].time
  const r = wrap(s, `let f = ind.drawing("fib", ${t0}, 104, ${t1}, 96)\nplot.line("lv", f.levels)\nplot.line("hi", f.hi)\nplot.line("lo", f.lo)`)
  expect(r.output.lines[0].values[119]).toBeGreaterThan(3)
  expect(r.output.lines[1].values[119]).toBeCloseTo(104)
  s.setDrawings('EURUSD', [{ id: 'a', type: 'fib', pts: [{ t: t0, p: 104 }, { t: t1, p: 96 }] }])
  const none = wrap(s, 'let f = ind.drawn("fib")\nplot.line("found", f.found)')
  expect(none.output.lines[0].values[119]).toBe(0)
})
