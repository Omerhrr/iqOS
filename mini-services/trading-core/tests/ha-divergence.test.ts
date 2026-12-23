import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'

const P: any = parseStrategyScript(readFileSync(join(import.meta.dir, '..', 'examples', 'ha-divergence.msl'), 'utf8'))
const mk = (path: number[]): any => {
  const open = path.map((p, i) => (i ? path[i - 1] : p))
  const high = path.map((p, i) => Math.max(p, open[i]) + 0.0002), low = path.map((p, i) => Math.min(p, open[i]) - 0.0002)
  return { asset: 'EURUSD', open, high, low, close: path, volume: path.map(() => 1), time: path.map((_, i) => 1_700_000_000 + i * 60) }
}
const seg = (a: number, b: number, n: number) => Array.from({ length: n }, (_, i) => a + (b - a) * (i + 1) / n)
// sharp fall, bounce, slow grind to a LOWER low (weaker momentum), turn up
const bull = [1.2, ...seg(1.2, 1.2, 40), ...seg(1.2, 1.18, 8), ...seg(1.18, 1.19, 10), ...seg(1.19, 1.1795, 24), ...seg(1.1795, 1.186, 8)]
const bear = bull.map((p) => 2.4 - p)
const at = (path: number[], m: number, inputs: Record<string, number> = {}) => {
  const full = mk(path); const cut: any = { ...full }
  for (const k of ['open', 'high', 'low', 'close', 'volume', 'time']) cut[k] = full[k].slice(0, m)
  return evaluateStrategyScript(P.ast, {}, undefined, cut, undefined, undefined, { keyPrefix: 'h' + m }, undefined, inputs) as any
}
describe('ha-divergence.msl', () => {
  it('parses', () => expect(P.ok).toBe(true))
  it('bullish divergence -> call, bearish -> put, never before the pivot is confirmed', () => {
    const calls: number[] = [], puts: number[] = []
    for (let m = 60; m <= bull.length; m++) {
      const a = at(bull, m), b = at(bear, m)
      expect(a.error).toBeUndefined(); expect(b.error).toBeUndefined()
      if (a.direction === 'call') calls.push(m)
      if (b.direction === 'put') puts.push(m)
      expect(a.direction).not.toBe('put'); expect(b.direction).not.toBe('call')
    }
    expect(calls.length).toBeGreaterThan(0); expect(puts.length).toBeGreaterThan(0)
    expect(Math.min(...calls)).toBeGreaterThan(80)
  })
  it('a straight trend with no divergence gives nothing', () => {
    const trend = Array.from({ length: 120 }, (_, i) => 1.2 - i * 0.0004 + (i % 2 ? 0.0001 : 0))
    for (let m = 60; m <= trend.length; m++) expect(at(trend, m).direction).toBe('none')
  })
  it('a demanding RSI gap switches it off', () => {
    let any = false
    for (let m = 60; m <= bull.length; m++) if (at(bull, m, { minRsiDiff: 20 }).direction !== 'none') any = true
    expect(any).toBe(false)
  })
})
