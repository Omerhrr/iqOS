import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'

const seg = (a: number, b: number, n: number) => Array.from({ length: n }, (_, i) => a + ((b - a) * (i + 1)) / n)
const mk = (c: number[]) => ({ time: c.map((_, i) => 1e9 + i * 60), open: c.map((x, i) => (i ? c[i - 1] : x)), high: c.map((x, i) => Math.max(x, i ? c[i - 1] : x) + 0.15), low: c.map((x, i) => Math.min(x, i ? c[i - 1] : x) - 0.15), close: c, volume: c.map(() => 1) })
const run = (src: string, c: number[]) => { const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error); return evaluateStrategyScript(pr.ast, {} as any, undefined as any, mk(c) as any) as any }
// range 95..105 bounced 4 times
const range: number[] = [100]
for (let k = 0; k < 5; k++) range.push(...seg(range[range.length - 1], 105, 7), ...seg(105, 95, 14), ...seg(95, 100, 7))
const flatStart = [...Array(30).fill(100), ...range]

describe('sr.* namespace', () => {
  test('finds the range edges as touched levels', () => {
    const c = [...flatStart, ...seg(100, 98, 4)]
    const r = run(`call when sr.ok() and abs(sr.resistance(1, 3) - 105) < 0.6 and abs(sr.support(1, 3) - 95) < 0.6 and sr.resTouches(1) >= 3 and sr.supTouches(1) >= 3`, c)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
  })
  test('rejection of support is +1 and only for a bullish bar that closed back above', () => {
    const c = [...flatStart, ...seg(100, 96, 4), 95.6, 96.6]
    const m = mk(c); m.open[c.length - 1] = 95.6; m.low[c.length - 1] = 94.7; m.high[c.length - 1] = 96.8
    const pr: any = parseStrategyScript('call when sr.rejDir(3) == 1 and sr.rejAge(3) <= 1 and abs(sr.rejLevel(3) - 95) < 0.6')
    const r: any = evaluateStrategyScript(pr.ast, {} as any, undefined as any, m as any)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
  })
  test('break through resistance reads brokeDir +1; a level that broke is support afterwards', () => {
    const c = [...flatStart, ...seg(100, 104.5, 6), ...seg(104.5, 107.5, 3)]
    const r = run(`call when sr.brokeDir(3) == 1 and sr.brokeAge(3) <= 2 and abs(sr.brokeLevel(3) - 105) < 0.6`, c)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
    const r2 = run(`call when abs(sr.support(1, 3) - 105) < 0.6`, [...c, 108, 108.2, 108.1, 108.3])
    expect(r2.direction).toBe('call')
  })
  test('thin history fails closed; no level reads 0 / 99', () => {
    expect(run('call when sr.ok()', flatStart.slice(0, 40)).direction).toBe('none')
    expect(run('call when sr.count() > 0', flatStart.slice(0, 40)).error).toMatch(/at least 60/)
    const r = run('call when sr.supDist(9) == 99 and sr.resistance(9) == 0', flatStart)
    expect(r.direction).toBe('call')
  })
})
