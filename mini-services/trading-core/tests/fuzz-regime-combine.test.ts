import { describe, it, expect } from 'bun:test'
import { runFuzz, runMslFuzz, runStrategyFuzz } from '../src/analytics/fuzzlab'
import { combineRegimeScripts } from '../src/analytics/fuzzlab-regime-combine'
import { regimeSeriesSync, REGIME_IDS } from '../src/analytics/fuzzlab-regime'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { listScriptInputs } from '../src/analytics/strategylang'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const ph = Math.floor(i / 300) % 4; const drift = ph === 0 ? 0.0004 : ph === 1 ? -0.0004 : 0
    const a = p, c = p + (r() - 0.5) * (ph === 3 ? 0.004 : 0.0015) + drift + (ph === 2 ? Math.sin(i / 6) * 0.0006 : 0); o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0006, low: Math.min(a, c) - r() * 0.0006, close: c, volume: 100 + r() * 50 }); p = c }
  return o }
const BASE = 'input len = 14 min 5 max 30 "len"\nlet r = ind.rsi(len)[-1]\ncall when r < 35\nput when r > 65\nexpiry = 1\n'
const run = (c: any[], script: string, e = 1) => backtestMslScript(c, script, { asset: 'T', expiryBars: e, warmupBars: 130, scriptExpiry: { barSeconds: 60, maxBars: 3 }, runId: `cmb:${script.length}:${Math.random()}` })

describe('combine the best setup of each regime into one script', () => {
  it('MSL mode: every subset of regimes builds, parses, trades ONLY inside the chosen regimes, and the full merge is verified', async () => {
    const c = series(3000)
    const r = await runMslFuzz(c, { script: BASE, trials: 25, budgetMs: 30000, barMinutes: 1, expiryBars: [1, 3], payout: 0.85, asset: 'T', top: 3, minTrainTrades: 20, minHoldoutTrades: 12, filterSearch: false })
    expect(r.ok).toBe(true)
    const cb = r.regime!.combine!
    expect(cb.available.length).toBeGreaterThan(1)
    expect(cb.verified?.match).toBe(true)
    expect(cb.subsets.length).toBe((1 << r.regime!.reports.filter((x) => x.picks.length).length) - 1)
    const scripts = Object.fromEntries(r.regime!.reports.filter((x) => x.picks[0]?.script?.script).map((x) => [x.regime, x.picks[0].script!.script]))
    const reg = regimeSeriesSync(c)
    const ids = cb.available
    for (let mask = 1; mask < 1 << ids.length; mask++) {
      const sel = ids.filter((_, i) => mask & (1 << i))
      const g = combineRegimeScripts(sel.map((id) => ({ regime: id, script: scripts[id] })))
      expect(g.error).toBeUndefined()
      expect(listScriptInputs(g.script).ok).toBe(true)
      const bt = run(c, g.script)
      expect(bt.ok).toBe(true)
      if (!bt.ok) continue
      for (const t of bt.trades) expect(sel.map((id) => REGIME_IDS.indexOf(id))).toContain(reg[t.index])
      // the merge fires exactly what the single-regime scripts fire together
      const parts = sel.map((id) => run(c, scripts[id])).map((b) => (b.ok ? b.trades.map((t) => t.index) : []))
      const union = [...new Set(parts.flat())].sort((a, b) => a - b)
      expect(bt.trades.map((t) => t.index)).toEqual(union)
    }
  }, 300000)
  it('builtin + strategy modes expose combine too', async () => {
    const a = await runFuzz(series(3000), { families: ['rsi', 'macross', 'bb'], thin: 3, expiryBars: [1, 3], barMinutes: 1, payout: 0.85, top: 3, minTrainTrades: 20, minHoldoutTrades: 12 })
    expect(a.regime?.combine?.available.length).toBeGreaterThan(0)
    if (a.regime!.combine!.verified) expect(a.regime!.combine!.verified.match).toBe(true)
    const b = await runStrategyFuzz(series(3000), { strategyId: 'rsi-reversion', tf: '1m' as any, asset: 'T', trials: 15, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, top: 2, minTrainTrades: 20, minHoldoutTrades: 12, filterSearch: false })
    expect(b.regime?.combine).toBeTruthy()
  }, 300000)
  it('rejects empty / blocked input honestly', () => {
    expect(combineRegimeScripts([]).error).toBeTruthy()
    expect(combineRegimeScripts([{ regime: 'up', script: 'input a = 1 "a"\nif a > 0\n  call when true\nend\n' }]).error).toBeTruthy()
  })
})
