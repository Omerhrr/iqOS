import { describe, it, expect } from 'bun:test'
import { runMslFuzz, runStrategyFuzz } from '../src/analytics/fuzzlab'
import { MSL_CONVERTIBLE } from '../src/strategies/tomsl'
import { listScriptInputs } from '../src/analytics/strategylang'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c } return o }

describe('every ranked setting is its own replica script', () => {
  it('MSL strategy: each result carries a script with ITS inputs as defaults', async () => {
    const script = 'input len = 14 min 5 max 30 "len"\ninput lvl = 30 min 15 max 40 "lvl"\nlet r = ind.rsi(len)[-1]\ncall when r < lvl\nput when r > 100 - lvl\nexpiry = 1\n'
    const r = await runMslFuzz(series(1500), { script, trials: 40, budgetMs: 40000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T', top: 4 })
    expect(r.ok).toBe(true)
    expect(r.top.length).toBeGreaterThan(1)
    for (const t of r.top) {
      expect(t.tuned).toBeTruthy()
      const li = listScriptInputs(t.tuned!.script)
      expect(li.ok).toBe(true)
      if (li.ok) { for (const [k, v] of Object.entries(t.inputs)) expect(li.inputs.find((d) => d.name === k)?.def).toBe(v) }
    }
    expect(new Set(r.top.map((t) => t.tuned!.script)).size).toBe(r.top.length)
  }, 120000)
  it('Strategy Lab strategy with an MSL form: each result is a replica script whose OFF-filter run matches the search', async () => {
    expect(MSL_CONVERTIBLE).toContain('rsi-reversion')
    const r = await runStrategyFuzz(series(1500), { strategyId: 'rsi-reversion', tf: '1m' as any, asset: 'T', trials: 40, budgetMs: 40000, barMinutes: 1, expiryBars: [1], payout: 0.85, top: 4 })
    expect(r.ok).toBe(true)
    for (const t of r.top) {
      expect(t.tuned).toBeTruthy()
      if (t.tuned!.verified && !t.tuned!.verified.match) console.log('NOT MATCHING', t.inputs, t.tuned!.verified)
      expect(t.tuned!.verified?.match).toBe(true)
      const li = listScriptInputs(t.tuned!.script)
      expect(li.ok).toBe(true)
      if (li.ok) { for (const [k, v] of Object.entries(t.inputs)) expect(li.inputs.find((d) => d.name === k)?.def).toBe(v) }
    }
  }, 120000)
  it('a Strategy Lab strategy with no MSL form reports values only', async () => {
    const r = await runStrategyFuzz(series(1500), { strategyId: 'supertrend-follow', tf: '1m' as any, asset: 'T', trials: 15, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, top: 2 })
    expect(r.ok).toBe(true)
    for (const t of r.top) expect(t.tuned).toBeUndefined()
  }, 120000)
})
