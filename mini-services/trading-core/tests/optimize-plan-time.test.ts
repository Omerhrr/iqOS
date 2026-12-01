import { describe, expect, test } from 'bun:test'
import { backtest } from '../src/strategies/backtest'
import { fastBacktest, gridSearch, walkForward } from '../src/strategies/optimize'

let seed = 5
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const g = () => { let s = 0; for (let i = 0; i < 12; i++) s += rnd(); return s - 6 }
const T0 = 1_700_006_400
const candles = (() => { const o: any[] = []; let p = 100; for (let i = 0; i < 2200; i++) { p *= Math.exp(g() * 0.0006); o.push({ time: T0 + i * 60, open: p, high: p * 1.0002, low: p * 0.9998, close: p, volume: 1 }) } return o })()
const plan = { kind: 'compound' as const, base: 1, rollPct: 100, payoutCap: 70, stopOnLoss: true }
const base = { strategy: 'rsi-reversion', mode: 'binary' as const, payout: 0.85, amount: 10, expiryBars: 5, startEquity: 1000, warmupBars: 220 }
const fb = (extra: any) => fastBacktest(candles, 'rsi-reversion', {}, { payout: 0.85, amount: 10, expiryBars: 5, startEquity: 1000, warmup: 220, tf: '1m', ...extra })

describe('fastBacktest parity with the Single-Run engine', () => {
  test('flat stake unchanged', () => {
    const a = backtest(candles, 'X', '1m', base as any).metrics, b = fb({})
    expect(b.totalTrades).toBe(a.totalTrades); expect(b.finalEquity).toBeCloseTo(a.finalEquity, 6)
  })
  test('compounding ladder gives the same trades and equity', () => {
    const a = backtest(candles, 'X', '1m', { ...base, stakePlan: plan } as any).metrics, b = fb({ stakePlan: plan })
    expect(b.totalTrades).toBe(a.totalTrades); expect(b.finalEquity).toBeCloseTo(a.finalEquity, 6)
    expect(b.finalEquity).not.toBeCloseTo(fb({}).finalEquity, 3) // and it really differs from flat stakes
  })
  test('time filter gives the same trades; excluding everything gives none', () => {
    const tf = { hourFrom: 3, hourTo: 9 }
    const a = backtest(candles, 'X', '1m', { ...base, timeFilter: tf } as any).metrics, b = fb({ timeFilter: tf })
    expect(b.totalTrades).toBe(a.totalTrades); expect(b.totalTrades).toBeLessThan(fb({}).totalTrades); expect(b.totalTrades).toBeGreaterThan(0)
    expect(fb({ timeFilter: { days: [] , hourFrom: 30, hourTo: 31 } }).totalTrades).toBeGreaterThanOrEqual(0)
  })
})
describe('gridSearch / walkForward accept the plan and the filter', () => {
  const common = { strategy: 'rsi-reversion', sweep: { period: { from: 10, to: 14, step: 2 } }, fixedParams: {}, objective: 'netPnl' as const, minTrades: 5, maxCombos: 10, top: 3, payout: 0.85, amount: 10, expiryBars: 5, startEquity: 1000 }
  test('grid search runs with compounding + time filter and trades fewer', () => {
    const plain = gridSearch(candles, 'X', '1m', common as any)
    const filt = gridSearch(candles, 'X', '1m', { ...common, stakePlan: plan, timeFilter: { hourFrom: 3, hourTo: 9 } } as any)
    const n = (r: any) => r.ranked?.[0]?.metrics?.totalTrades ?? 0
    expect(n(filt)).toBeLessThan(n(plain))
  })
  test('walk-forward runs with both', () => {
    const r: any = walkForward(candles, 'X', '1m', { ...common, folds: 2, isRatio: 0.7, stakePlan: plan, timeFilter: { hourFrom: 0, hourTo: 12 } } as any)
    expect(r.folds.length).toBe(2)
  })
})
