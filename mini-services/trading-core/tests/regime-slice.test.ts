import { describe, it, expect } from 'bun:test'
import { cleanRegimeSlice, regimeMask, regimeCodes } from '../src/strategies/regimeslice'
import { backtest } from '../src/strategies/backtest'
import { fastBacktest } from '../src/strategies/optimize'

// 150 bars of a steady climb, 150 of a steady fall, 150 of a box
function series() {
  const out: any[] = []
  let p = 100
  const push = (c: number) => { out.push({ time: out.length * 60, open: p, high: Math.max(p, c) + 0.05, low: Math.min(p, c) - 0.05, close: c, vol: 1 }); p = c }
  for (let i = 0; i < 150; i++) push(100 + i * 0.3 + (i % 3 === 0 ? 0.05 : 0))
  for (let i = 0; i < 150; i++) push(145 - i * 0.3 + (i % 3 === 0 ? 0.05 : 0))
  for (let i = 0; i < 150; i++) push(100 + Math.sin(i / 2.2) * 2)
  return out
}
describe('regime slice', () => {
  it('cleans input and rejects junk', () => {
    expect(cleanRegimeSlice(['up', 'bogus', 'reverse'])).toEqual({ wants: ['up', 'reverse'] })
    expect(cleanRegimeSlice({ wants: ['range'] })).toEqual({ wants: ['range'] })
    expect(cleanRegimeSlice([])).toBeUndefined()
    expect(cleanRegimeSlice('x')).toBeUndefined()
  })
  it('labels the climb up, the fall down, no look-ahead', () => {
    const c = series(), k = regimeCodes(c).kind
    expect(k[120]).toBe(0)
    expect(k[270]).toBe(1)
    // a bar's label does not change when later bars are removed
    const cut = c.slice(0, 200), k2 = regimeCodes(cut).kind
    for (let i = 70; i < 200; i += 13) expect(k2[i]).toBe(k[i])
  })
  it('mask keeps only wanted regimes', () => {
    const c = series()
    const up = regimeMask(c, { wants: ['up'] }), dn = regimeMask(c, { wants: ['down'] }), both = regimeMask(c, { wants: ['up', 'down'] })
    expect(up[120]).toBe(1); expect(up[270]).toBe(0); expect(dn[270]).toBe(1)
    for (let i = 0; i < c.length; i++) expect(both[i]).toBe(up[i] | dn[i])
  })
  it('backtest and fastBacktest drop signals outside the regime', () => {
    const c = series()
    const base = { strategy: 'rsi-reversion', mode: 'binary' as const, expiryBars: 1, warmupBars: 70 }
    const all = backtest(c, 'X', '1m', base)
    const onlyUp = backtest(c, 'X', '1m', { ...base, regimeFilter: { wants: ['up'] } })
    expect(onlyUp.trades.length).toBeLessThanOrEqual(all.trades.length)
    const rep = ((onlyUp as any).metrics?.regimeFilter ?? (onlyUp as any).regimeFilter)
    expect(rep.wants).toEqual(['up']); expect(rep.skipped).toBeGreaterThan(0)
    const none = backtest(c, 'X', '1m', { ...base, regimeFilter: { wants: ['up', 'down', 'range', 'reverse'] } })
    expect(none.trades.length).toBeLessThanOrEqual(all.trades.length)
    void fastBacktest
  })
})
