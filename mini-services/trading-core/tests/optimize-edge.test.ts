import { describe, it, expect } from 'bun:test'
import { expandGrid, gridSearch, walkForward } from '../src/strategies/optimize'
import { STRATEGIES } from '../src/strategies/builtin'

const rsi = STRATEGIES.find((s) => s.id === 'rsi-reversion')!
function series(n: number) { let s = 5; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c } return o }

describe('grid expansion', () => {
  it('a long range is sampled across its whole length, not cut at 64 steps', () => {
    const g = expandGrid(rsi, { period: { from: 5, to: 205, step: 1 } }, 500)
    const vs = g.combos.map((c) => Number(c.period))
    expect(vs.length).toBe(64); expect(Math.min(...vs)).toBe(5); expect(Math.max(...vs)).toBe(205)
  })
  it('exact ranges are exact; reversed and tiny steps are fine; NaN/Infinity fields are ignored', () => {
    expect(expandGrid(rsi, { period: { from: 10, to: 20, step: 5 } }, 50).combos.map((c) => c.period)).toEqual([10, 15, 20])
    expect(expandGrid(rsi, { period: { from: 20, to: 10, step: 5 } }, 50).combos.length).toBe(3)
    expect(expandGrid(rsi, { period: { from: 1, to: 2, step: 0 } }, 50).combos.length).toBeGreaterThan(0)
    expect(expandGrid(rsi, { period: { from: NaN, to: 20, step: 1 } as any }, 50).combos).toEqual([{}])
    expect(expandGrid(rsi, { period: { from: 1, to: Infinity, step: 1 } as any }, 50).combos).toEqual([{}])
  })
  it('the cap is respected and reproducible', () => {
    const a = expandGrid(rsi, { period: { from: 5, to: 40, step: 1 }, oversold: { from: 10, to: 45, step: 1 }, overbought: { from: 55, to: 90, step: 1 } }, 100)
    const b = expandGrid(rsi, { period: { from: 5, to: 40, step: 1 }, oversold: { from: 10, to: 45, step: 1 }, overbought: { from: 55, to: 90, step: 1 } }, 100)
    expect(a.combos.length).toBe(100); expect(a.truncated).toBe(true); expect(JSON.stringify(a.combos)).toBe(JSON.stringify(b.combos))
  })
})
describe('engines on bad input do not throw or hang', () => {
  const base = { strategy: 'rsi-reversion', sweep: { period: { from: 8, to: 20, step: 4 } }, fixedParams: {}, objective: 'netPnl' as const, minTrades: 5, maxCombos: 20, top: 5, payout: 0.85, amount: 10, expiryBars: 1, startEquity: 1000 }
  it('tiny history', () => { expect(() => gridSearch(series(30), 'T', '1m', base as any)).not.toThrow() })
  it('empty sweep', () => { expect(() => gridSearch(series(600), 'T', '1m', { ...base, sweep: {} } as any)).not.toThrow() })
  it('NaN options', () => { expect(() => gridSearch(series(600), 'T', '1m', { ...base, minTrades: NaN, top: NaN, maxCombos: NaN, payout: NaN } as any)).not.toThrow() })
  it('walk-forward on too little data gives a clear message', () => { expect(() => walkForward(series(80), 'T', '1m', { ...base, folds: 5 } as any)).toThrow(/history too short/) })
  it('walk-forward on a normal series', () => { const r = walkForward(series(1200), 'T', '1m', { ...base, folds: 3 } as any); expect(r).toBeTruthy() })
})

import { sweepAssets } from '../src/strategies/optimize'
describe('asset sweep', () => {
  const mk = (n: number, start: number) => series(n).map((c: any, i: number) => ({ ...c, time: start + i * 60 }))
  const assets = ['A', 'B', 'C', 'NEW'].map((t) => ({ ticker: t, category: 'forex', open: true, payout: 0.85 }))
  const data: Record<string, any[]> = { A: mk(900, 1.7e9), B: mk(900, 1.7e9), C: mk(900, 1.7e9), NEW: mk(120, 1.7e9 + 800 * 60) }
  it('one young asset does not wipe out the shared window of the others', () => {
    const r = sweepAssets(assets as any, (t) => data[t] ?? [], '1m', { strategy: 'rsi-reversion', minTrades: 5 } as any)
    expect(r.rows.map((x) => x.asset).sort()).toEqual(['A', 'B', 'C'])
    expect(r.skipped).toBeGreaterThanOrEqual(1)
  })
  it('an asset whose data fetch throws is skipped, the rest still rank', () => {
    const r = sweepAssets(assets as any, (t) => { if (t === 'B') throw new Error('no data'); return data[t] ?? [] }, '1m', { strategy: 'rsi-reversion', minTrades: 5 } as any)
    expect(r.rows.length).toBeGreaterThanOrEqual(2)
  })
  it('nothing usable gives an empty, honest result', () => {
    const r = sweepAssets(assets as any, () => [], '1m', { strategy: 'rsi-reversion' } as any)
    expect(r.rows.length).toBe(0)
  })
})
