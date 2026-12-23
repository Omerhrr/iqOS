import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
// synthetic ZigZag cycle: warm-up, leg 1 -> 2, a 70% retracement, then a run into the 161.8 projection (last bar touches it)
function bars(dir: number, endMode: string) {
  const pts: number[] = []
  const push = (a: number, b: number, n: number) => { for (let i = 1; i <= n; i++) pts.push(a + (b - a) * i / n) }
  const base = 1.2
  pts.push(base)
  const P1 = dir < 0 ? 1.22 : 1.18, P2 = 1.2
  const leg = Math.abs(P1 - P2)
  // warm-up wiggle then leg to P1
  for (let i = 0; i < 60; i++) pts.push(base + (i % 2 ? 0.0003 : -0.0003))
  push(base, P1 === 1.22 ? 1.2 + 0.0 : 1.2, 1)
  // trend leg P0 -> P1 (high) first : start at 1.2 up to 1.22 then down to 1.2 (=P2)
  if (dir < 0) { push(1.2, 1.22, 50); push(1.22, 1.2, 50); const R = 1.2 + 0.7 * 0.02; push(1.2, R, 35); const t = 1.22 - 1.618 * 0.02; push(R, t + 0.0012, 50); push(t + 0.0012, t - 0.0004, 1) }
  else { push(1.2, 1.18, 50); push(1.18, 1.2, 50); const R = 1.2 - 0.7 * 0.02; push(1.2, R, 35); const t = 1.18 + 1.618 * 0.02; push(R, t - 0.0012, 50); push(t - 0.0012, t + 0.0004, 1) }
  const close = pts, open = pts.map((p, i) => (i ? pts[i - 1] : p))
  const high = pts.map((p, i) => Math.max(p, open[i]) + 0.0003), low = pts.map((p, i) => Math.min(p, open[i]) - 0.0003)
  return { asset: 'EURUSD', open, high, low, close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_000 + i * 60) } as any
}


const run = (f: string, full: any, m: number, inputs: Record<string, number> = {}) => {
  const P: any = parseStrategyScript(readFileSync(join(import.meta.dir, '..', 'examples', f + '.msl'), 'utf8'))
  expect(P.ok).toBe(true)
  const cut: any = { ...full }
  for (const k of ['open', 'high', 'low', 'close', 'volume', 'time']) cut[k] = full[k].slice(0, m)
  return evaluateStrategyScript(P.ast, {}, undefined, cut, undefined, undefined, { keyPrefix: 'f' + m }, undefined, inputs) as any
}
describe('Fibonacci cycle strategies', () => {
  const dn = bars(-1, ''), up = bars(1, '')
  const n = dn.close.length
  it('conservative: calls at 161.8 in a down-trend, puts in an up-trend, and only on the touching candle', () => {
    expect(run('fib-1-conservative', dn, n).direction).toBe('call')
    expect(run('fib-1-conservative', up, n).direction).toBe('put')
    expect(run('fib-1-conservative', dn, n - 20).direction).toBe('none')
  })
  it('conservative: a retracement outside 50-88.6 is refused', () => {
    expect(run('fib-1-conservative', dn, n, { retrMin: 0.8, retrMax: 0.886 }).direction).toBe('none')
  })
  it('semi-conservative: also fires at 161.8 and uses the 161.8 expiry', () => {
    const r = run('fib-2-semi-conservative', dn, n)
    expect(r.direction).toBe('call'); expect(r.expiryMin).toBe(10)
    expect(run('fib-2-semi-conservative', up, n).direction).toBe('put')
  })
  it('aggressive: the trend breakout stages trade WITH the trend and the 161.8 stage reverses', () => {
    let withTrend = 0
    for (let m = 110; m < n; m++) if (run('fib-3-aggressive', dn, m).direction === 'put') withTrend++
    expect(withTrend).toBeGreaterThan(0)
    expect(run('fib-3-aggressive', dn, n, { redK: 1 }).direction).toBe('call')
    expect(run('fib-3-aggressive', up, n, { redK: 1 }).direction).toBe('put')
  })
})
