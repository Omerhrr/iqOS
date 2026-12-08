import { describe, it, expect } from 'bun:test'
import { runFuzz, runMslFuzz, runStrategyFuzz } from '../src/analytics/fuzzlab'
import { regimeSeriesSync, REGIME_KIND, REGIME_IDS, composeRegimeScript } from '../src/analytics/fuzzlab-regime'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { listScriptInputs } from '../src/analytics/strategylang'

// drifting up, drifting down, boxed and choppy stretches so every regime shows up
function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const ph = Math.floor(i / 300) % 4; const drift = ph === 0 ? 0.0004 : ph === 1 ? -0.0004 : 0
    const a = p, c = p + (r() - 0.5) * (ph === 3 ? 0.004 : 0.0015) + drift + (ph === 2 ? Math.sin(i / 6) * 0.0006 : 0); o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0006, low: Math.min(a, c) - r() * 0.0006, close: c, volume: 100 + r() * 50 }); p = c }
  return o }
const BASE = 'input len = 14 min 5 max 30 "len"\nlet r = ind.rsi(len)[-1]\ncall when r < 35\nput when r > 65\nexpiry = 1\n'

describe('best setup per market regime', () => {
  it('native regime labels equal MSL regime.kind() at every bar', () => {
    const c = series(1800)
    const reg = regimeSeriesSync(c)
    for (const id of REGIME_IDS) {
      const bt = backtestMslScript(c, `call when regime.kind() == "${REGIME_KIND[id]}"\nexpiry = 1\n`, { asset: 'T', expiryBars: 1, warmupBars: 130, runId: `rgp:${id}` })
      expect(bt.ok).toBe(true)
      const got = new Set(bt.ok ? bt.trades.map((t) => t.index) : [])
      let bad = 0
      for (let i = 130; i < 1799; i++) if ((reg[i] === REGIME_IDS.indexOf(id)) !== got.has(i)) bad++
      expect(bad).toBe(0)
    }
    expect(new Set(reg).size).toBeGreaterThan(2)
  }, 120000)
  it('builtin mode: four regime reports, picks are sane, scripts reproduce the native regime trades', async () => {
    const r = await runFuzz(series(3000), { families: ['rsi', 'macross', 'bb'], thin: 3, expiryBars: [1, 3], barMinutes: 1, payout: 0.85, top: 3, minTrainTrades: 20, minHoldoutTrades: 12 })
    expect(r.ok).toBe(true)
    expect(r.regime?.reports.map((x) => x.regime)).toEqual(['up', 'down', 'range', 'noise'])
    for (const rep of r.regime!.reports) for (const p of rep.picks) {
      expect(p.holdout.trades).toBeGreaterThanOrEqual(0)
      if (p.script?.script) { expect(p.script.verified?.match).toBe(true); expect(listScriptInputs(p.script.script).ok).toBe(true) }
    }
    expect(r.regime!.reports.some((x) => x.picks.length > 0)).toBe(true)
    expect(r.regime!.profiles.length).toBeGreaterThan(0)
  }, 240000)
  it('MSL mode + Strategy Lab mode: per-regime picks with verified gated replica scripts', async () => {
    const a = await runMslFuzz(series(3000), { script: BASE, trials: 25, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T', top: 3, minTrainTrades: 20, minHoldoutTrades: 12, filterSearch: false })
    expect(a.ok).toBe(true)
    expect(a.regime?.reports.length).toBe(4)
    const withScript = a.regime!.reports.flatMap((x) => x.picks).filter((p) => p.script)
    expect(withScript.length).toBeGreaterThan(0)
    for (const p of withScript) { if (!p.script!.verified?.match) console.log('MISMATCH', p.title, p.script!.verified, p.script!.error); expect(p.script!.verified?.match).toBe(true) }
    const b = await runStrategyFuzz(series(3000), { strategyId: 'rsi-reversion', tf: '1m' as any, asset: 'T', trials: 20, budgetMs: 30000, barMinutes: 1, expiryBars: [1], payout: 0.85, top: 2, minTrainTrades: 20, minHoldoutTrades: 12, filterSearch: false })
    expect(b.ok).toBe(true)
    for (const p of b.regime!.reports.flatMap((x) => x.picks).filter((q) => q.script)) expect(p.script!.verified?.match).toBe(true)
  }, 300000)
  it('regimeSearch:false skips it; the gate script keeps comments and has regimeOnly as an input', async () => {
    const r = await runMslFuzz(series(1500), { script: BASE, trials: 6, budgetMs: 20000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T', top: 2, filterSearch: false, regimeSearch: false })
    expect(r.regime).toBeUndefined()
    const g = composeRegimeScript({ script: 'input a = 1 min 1 max 3 "a"\ncall when a > 0  # c\nput when a < 0\nexpiry = 1\n', regime: 'range', header: [] })
    expect(g.signalLines).toBe(2)
    expect(g.script).toContain('and fzRegimeOk  # c')
    const li = listScriptInputs(g.script)
    expect(li.ok && li.inputs.some((d) => d.name === 'regimeOnly' && d.def === 'ranging')).toBe(true)
  }, 120000)
})
