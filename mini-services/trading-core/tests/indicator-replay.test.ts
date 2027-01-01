import { expect, test } from 'bun:test'
import { MslCustomService, installBuiltinResolver, neverRepaints } from '../src/plugins/mslcustom'
import { getIndicatorDef } from '../src/analytics/registry'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { setBacktestBars } from '../src/analytics/btbars'
import { resolveReplaySource } from '../src/analytics/replaysource'

let seed = 7
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5 }
const bars = (n: number) => { let p = 100; return Array.from({ length: n }, (_, i) => { const o = p; p += rnd() * 0.1; return { time: 1_700_000_000 + i * 60, open: o, high: Math.max(o, p) + 0.01, low: Math.min(o, p) - 0.01, close: p, volume: 1 } }) }
const mk = () => { const s = new MslCustomService() as any; s.ctx = { log() {} }; s.persist = () => {}; installBuiltinResolver(s); return s }
// keeps state from the very first candle, so a different starting point gives different numbers
const WALK = 'plot.title("Walk")\nplot.pane("sub")\nvar n = 0\nvar e = 0\nvar S = array(0)\nlet c = ohlc(-1).c\nif n == 0\n  e = c\nend\nn += 1\ne = e + 0.001 * (c - e)\nS.push(c)\nif S.len() > 5\n  S.shift()\nend\nplot.line("x", c - e + n * 0.000001)\n'

test('a saved indicator that remembers things replays on more than 3,000 candles, quickly and with the bar-by-bar values', () => {
  const svc = mk(), sp = svc.save({ script: WALK }), cs = bars(4200)
  const t0 = Date.now()
  const r = backtestMslScript(cs as any, `let L = ind.builtin("${sp.id}")\nlet x = L.x\ncall when x[-1] > 0 and x[-2] <= 0\nput when x[-1] < 0 and x[-2] >= 0\nconfidence = 60`, { asset: 'X', expiryBars: 5, barSeconds: 60, warmupBars: 60, payout: 0.85 } as any)
  expect(r.ok).toBe(true); expect(r.trades.length).toBeGreaterThan(5); expect(Date.now() - t0).toBeLessThan(15_000)
  const def = getIndicatorDef(sp.id)!
  setBacktestBars(cs as any)
  try {
    const full = def.compute(cs as any, {}).lines[0].values
    for (const i of [70, 2999, 3001, 3700, 4199]) expect(full[i]).toBe(def.compute(cs.slice(0, i + 1) as any, {}).lines[0].values[i])
  } finally { setBacktestBars(undefined) }
  svc.remove(sp.id)
})
test('the chart still shows the last 3,000 candles only', () => {
  const svc = mk(), sp = svc.save({ script: WALK }), v = getIndicatorDef(sp.id)!.compute(bars(3500) as any, {}).lines[0].values
  expect(Number.isNaN(v[499])).toBe(true); expect(Number.isFinite(v[500])).toBe(true); svc.remove(sp.id)
})
test('only scripts that can not touch their past skip the repaint check', () => {
  expect(neverRepaints(WALK)).toBe(true)
  expect(neverRepaints('# uses otc.state()\nplot.line("a", ind.rsi(14)[-1], "#38bdf8")\nplot.marker(ohlc(-1).c > ohlc(-2).c, "up", "x, y", "#22c55e")')).toBe(true)
  expect(neverRepaints('plot.marker(true, "up", "x", "#22c55e", 2)')).toBe(false)
  for (const s of ['ind.builtin("zigzag")', 'ind.drawn("fib").hi', 'otc.minsToJump()', 'sw.low(1)', 'pair.close("EURUSD", -1)']) expect(neverRepaints(`plot.line("a", ${s})`)).toBe(false)
})
test('an indicator script given as a strategy says what to do instead of "no trades"', () => {
  const r = resolveReplaySource({ kind: 'script', script: WALK } as any, { getSaved: () => null })
  expect(r.ok).toBe(false); if (!r.ok) expect(r.error).toContain('indicator rule')
  expect(resolveReplaySource({ kind: 'script', script: 'plot.line("a", 1)\ncall when true' } as any, { getSaved: () => null }).ok).toBe(true)
})
