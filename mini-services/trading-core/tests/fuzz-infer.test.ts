import { describe, it, expect } from 'bun:test'
import { runMslFuzz } from '../src/analytics/fuzzlab'
import { strategyToMsl } from '../src/strategies/tomsl'
function series(n: number) { let s = 7; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c } return o }
describe('msl fuzz infers ranges', () => {
  it('sweeps inputs with no min/max', async () => {
    const script = 'input len = 14 "len"\ninput lvl = 30 "lvl"\nlet r = ind.rsi(len)[-1]\ncall when r < lvl\nput when r > 100 - lvl\nexpiry = 1\n'
    const r = await runMslFuzz(series(1500), { script, trials: 30, budgetMs: 20000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T' })
    expect(r.ok).toBe(true)
    expect(r.sweepable).toEqual(['len', 'lvl'])
    expect(r.note).toContain('0.4x')
  })
  it('fuzzes a generated Strategy Lab script', async () => {
    const g = strategyToMsl('rsi-reversion', {}, 1); if (!g.ok) throw new Error(g.error)
    const r = await runMslFuzz(series(1500), { script: g.script, trials: 30, budgetMs: 20000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T' })
    expect(r.ok).toBe(true); expect(r.sweepable.length).toBeGreaterThan(2)
  })
})
