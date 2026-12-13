import { describe, it, expect } from 'bun:test'
import { runMslFuzz } from '../src/analytics/fuzzlab'
import { applyEntryRules } from '../src/analytics/fuzzlab-entry'
import { backtestMslScript } from '../src/analytics/mslbacktest'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c }
  return o }
const BASE = 'input len = 14 min 5 max 30 "len"\nlet r = ind.rsi(len)[-1]\ncall when r < 35\nput when r > 65\nexpiry = 1\n'

describe('Fuzz Lab entry rules (wait for confirmation / win-streak gate)', () => {
  it('reports entry-rule combinations; gate-only replicas reproduce the native trades', async () => {
    const r = await runMslFuzz(series(2500), { script: BASE, trials: 20, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T', top: 3, filterBudgetMs: 4000 })
    expect(r.ok).toBe(true)
    expect(r.entryMods?.length).toBeGreaterThan(0)
    for (const m of r.entryMods!) { expect(m.confirm + m.gate).toBeGreaterThan(0); expect(m.holdout.trades).toBeLessThanOrEqual(m.base.holdoutTrades + 5) }
    const withScript = r.entryMods!.filter((m) => m.script)
    for (const m of withScript) { expect(m.script!.error).toBeUndefined(); if (!m.script!.verified?.match) console.log('MISMATCH', m.confirm, m.gate, m.script!.verified); expect(m.script!.verified?.match).toBe(true) }
    console.log('entry reports', r.entryMods!.length, 'with script', withScript.length)
  }, 180000)
  it('applyEntryRules: gate stream equals the in-script sig.won on the same signals', () => {
    const c = series(2500)
    const raw = backtestMslScript(c, BASE, { asset: 'T', expiryBars: 1, warmupBars: 130, runId: 'en:r' })
    const gated = backtestMslScript(c, BASE.replace('call when r < 35', 'call when r < 35 and sig.won(2, 600)').replace('put when r > 65', 'put when r > 65 and sig.won(2, 600)'), { asset: 'T', expiryBars: 1, warmupBars: 130, runId: 'en:g' })
    expect(raw.ok && gated.ok).toBe(true)
    if (!raw.ok || !gated.ok) return
    const rr = raw.trades.map((x) => ({ index: x.index, win: x.win, dir: x.direction }))
    const nat = applyEntryRules(c, rr as any, 1, 0, 2).trades.map((t) => t.index)
    expect(nat.filter((i) => i >= 190)).toEqual(gated.trades.map((t) => t.index).filter((i) => i >= 190))
  }, 120000)
})
