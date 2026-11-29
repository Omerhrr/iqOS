import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { detectPatterns } from '../src/analytics/patterns'

const seg = (a: number, b: number, n: number) => Array.from({ length: n }, (_, i) => a + ((b - a) * (i + 1)) / n)
const mk = (c: number[]) => ({ time: c.map((_, i) => 1e9 + i * 60), open: c.map((x, i) => (i ? c[i - 1] : x)), high: c.map((x, i) => Math.max(x, i ? c[i - 1] : x) + 0.1), low: c.map((x, i) => Math.min(x, i ? c[i - 1] : x) - 0.1), close: c, volume: c.map(() => 1) })
const candles = (c: number[]) => { const m = mk(c); return c.map((_, i) => ({ time: m.time[i], open: m.open[i], high: m.high[i], low: m.low[i], close: m.close[i], volume: 1 })) }
const run = (src: string, c: number[]) => { const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error); return evaluateStrategyScript(pr.ast, {} as any, (() => ({ direction: 'none', confidence: 0 })) as any, mk(c) as any) as any }
const base = [...Array(80).fill(100), ...seg(100, 110, 12), ...seg(110, 104, 8), ...seg(104, 113, 6)]

describe('pat.* namespace', () => {
  test('matches detectPatterns exactly (names, ages, reliability, direction)', () => {
    const hits = detectPatterns(candles(base), 12)
    const top = hits[0]
    const r = run(`let h = pat.hit(0, 12)\nconfidence = 1\ncall when h.ok and h.name == "${top.name}" and h.age == ${top.barsAgo} and h.rel == ${top.reliability}`, base)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe(top.direction === 'bullish' ? 'call' : 'none')
  })
  test('has/age/rel/dir by name, 99/0 when absent', () => {
    const hits = detectPatterns(candles(base), 8)
    const h = hits.find((x) => x.name === 'Three White Soldiers')!
    expect(h).toBeDefined()
    const r = run(`call when pat.has("three white soldiers") and pat.age("Three White Soldiers") == ${h.barsAgo} and pat.rel("Three White Soldiers") == ${h.reliability} and pat.dir("Three White Soldiers") == 1 and pat.age("Evening Star") == 99 and pat.rel("Evening Star") == 0`, base)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
  })
  test('count filters by kind and maxAge; out-of-range hit is ok:false', () => {
    const r = run(`call when pat.count(12, 1) > 0 and pat.count(12, 1) <= pat.count(12) and pat.hit(99).ok == false`, base)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
  })
  test('thin history fails closed and ok() is false', () => {
    expect(run(`call when pat.ok()`, base.slice(0, 40)).direction).toBe('none')
    expect(run(`call when pat.count() > 0`, base.slice(0, 40)).error).toMatch(/at least 60/)
  })
})
