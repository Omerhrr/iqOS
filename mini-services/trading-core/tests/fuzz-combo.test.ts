import { describe, it, expect } from 'bun:test'
import { runMslFuzz, runStrategyFuzz, generateComponents, ALL_FAMILIES, mkCtx, computeDir } from '../src/analytics/fuzzlab'
import { composeComboScript } from '../src/analytics/fuzzlab-combo'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { listScriptInputs } from '../src/analytics/strategylang'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 + r() * 50 }); p = c }
  return o }
const BASE = 'input len = 14 min 5 max 30 "len"\nlet r = ind.rsi(len)[-1]\ncall when r < 35\nput when r > 65\nexpiry = 1\n'

describe('base strategy + extra filter search', () => {
  it('MSL strategy: reports combos, each with a replica script that reproduces the native filtered trades', async () => {
    const r = await runMslFuzz(series(2500), { script: BASE, trials: 20, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T', top: 3, filterBudgetMs: 8000 })
    expect(r.ok).toBe(true)
    expect(r.combos?.length).toBeGreaterThan(0)
    const withScript = r.combos!.filter((c) => c.script)
    expect(withScript.length).toBeGreaterThan(0)
    for (const c of withScript) {
      expect(c.script!.error).toBeUndefined()
      if (!c.script!.verified?.match) console.log('MISMATCH', c.filter.label, c.filter.window, c.script!.verified)
      expect(c.script!.verified?.match).toBe(true)
      expect(listScriptInputs(c.script!.script).ok).toBe(true)
      expect(c.holdout.trades).toBeLessThanOrEqual(c.base.holdoutTrades)
    }
    for (const c of r.combos!) if (c.verdict === 'survives') expect(c.lift!).toBeGreaterThan(0)
  }, 180000)
  it('Strategy Lab strategy with an MSL form gets combo replicas too; one without reports combos without scripts', async () => {
    const a = await runStrategyFuzz(series(2500), { strategyId: 'rsi-reversion', tf: '1m' as any, asset: 'T', trials: 20, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, top: 3, filterBudgetMs: 8000 })
    expect(a.ok).toBe(true)
    expect(a.combos!.some((c) => c.script?.verified?.match)).toBe(true)
    const b = await runStrategyFuzz(series(2500), { strategyId: 'supertrend-follow', tf: '1m' as any, asset: 'T', trials: 10, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, top: 2, filterBudgetMs: 6000 })
    expect(b.ok).toBe(true)
    for (const c of b.combos ?? []) expect(c.script).toBeUndefined()
  }, 240000)
  it('filterSearch:false skips it', async () => {
    const r = await runMslFuzz(series(1500), { script: BASE, trials: 8, budgetMs: 20000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T', top: 2, filterSearch: false })
    expect(r.ok).toBe(true)
    expect(r.combos).toBeUndefined()
  }, 120000)
  it('every filter family: the composed script fires exactly where the native same-direction-within-window rule does', () => {
    const c = series(1800)
    const cx = mkCtx(c)
    const base = backtestMslScript(c, BASE, { asset: 'T', expiryBars: 1, warmupBars: 130, runId: 'cmb:base' })
    expect(base.ok).toBe(true)
    const raw = base.ok ? base.trades.map((x) => ({ index: x.index, win: x.win, dir: x.direction })) : []
    const decls = (listScriptInputs(BASE) as any).inputs
    const seen = new Set<string>()
    for (const comp of generateComponents({ families: ALL_FAMILIES, thin: 3 })) {
      const k = comp.family + comp.mode
      if (seen.has(k) || (comp.family === 'fractal' && comp.params.how === 'break')) continue
      seen.add(k)
      const dir = computeDir(cx, comp)
      const w = 3
      const expect_ = raw.filter((t) => { const d = t.dir === 'call' ? 1 : -1; for (let b = 0; b < w; b++) if (dir[t.index - b] === d) return true; return false })
      const cs = composeComboScript({ script: BASE, decls, inputs: {}, expiryMin: 1, comp, window: w, header: [] })
      expect(cs.signalLines).toBe(2)
      const run = backtestMslScript(c, cs.script, { asset: 'T', expiryBars: 1, warmupBars: 130, runId: `cmb:${k}` })
      if (!run.ok) console.log('RUN FAIL', k, (run as any).error)
      expect(run.ok).toBe(true)
      const got = run.ok ? run.trades.map((x) => x.index) : []
      const same = got.length === expect_.length && got.every((x, i) => x === expect_[i].index)
      if (!same) console.log('DIFF', k, got.length, expect_.length)
      expect(same).toBe(true)
    }
    expect(seen.size).toBeGreaterThan(20)
  }, 180000)
})
