import { describe, expect, test } from 'bun:test'
import { runHeavy, BusyError } from '../src/lib/heavy'
import { setBudget, clearBudget, BudgetError } from '../src/lib/budget'
import { gridSearch } from '../src/strategies/optimize'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { getStrategy } from '../src/strategies/builtin'

let sd = 5; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
let p = 1.3
const candles = Array.from({ length: 2200 }, (_, i) => { const o = p; p += Math.sin(i / 20) * 0.0006 + (r() - 0.5) * 0.0009; return { time: 1_700_000_040 + i * 60, open: o, close: p, high: Math.max(o, p) + 0.00025, low: Math.min(o, p) - 0.00025, volume: 1 } })
const strat = getStrategy('rsi-reversion')!
const sweep = Object.fromEntries(strat.params.filter((x) => x.type === 'number').slice(0, 2).map((x) => [x.key, { from: Number(x.min ?? 2), to: Number(x.min ?? 2) + 6, step: 1 }]))
const opts: any = { strategy: 'rsi-reversion', sweep, minTrades: 5, maxCombos: 60, expiryBars: 1 }
const strip = (o: any) => JSON.parse(JSON.stringify(o, (k, v) => (k === 'elapsedMs' ? undefined : v)))

describe('heavy jobs', () => {
  test('worker gridSearch equals the inline result', async () => {
    const inline = gridSearch(candles, 'GBPUSD', '1m', opts)
    const viaWorker = await runHeavy<any>({ label: 't', fn: 'gridSearch', args: [candles, 'GBPUSD', '1m', opts], offload: true, inline: () => inline })
    expect(inline.evaluated).toBeGreaterThan(5)
    expect(strip(viaWorker)).toEqual(strip(inline))
  }, 30000)
  test('worker MSL backtest equals the inline result', async () => {
    const script = 'call when ind.rsi(14)[-1] < 40\nput when ind.rsi(14)[-1] > 60\nconfidence = 55\nexpiry = 3'
    const o: any = { scriptExpiry: { barSeconds: 60 }, payout: 0.85, barSeconds: 60, stakePlan: { kind: 'compound', base: 1, rollPct: 100, stopOnLoss: false }, timeFilter: { hourFrom: 2, hourTo: 20 } }
    const inline = backtestMslScript(candles as any, script, o)
    const viaWorker = await runHeavy<any>({ label: 't', fn: 'mslBacktest', args: [candles, script, o], offload: true, inline: () => inline })
    expect(inline.trades.length).toBeGreaterThan(20)
    expect(strip(viaWorker)).toEqual(strip(inline))
  }, 30000)
  test('the time budget stops an optimizer run early with a partial result', () => {
    setBudget(1)
    try { const t = Date.now(); while (Date.now() - t < 5) { /* burn past the budget */ } const g = gridSearch(candles, 'GBPUSD', '1m', opts); expect(g.stoppedEarly).toBeDefined() }
    catch (e) { expect(e instanceof BudgetError).toBe(true) } finally { clearBudget() }
  })
  test('the budget aborts a single long MSL backtest instead of freezing', () => {
    setBudget(1)
    const t = Date.now(); while (Date.now() - t < 5) { /* burn */ }
    try { expect(() => backtestMslScript(candles as any, 'call when ind.rsi(14)[-1] < 40\nexpiry = 3', {})).toThrow(/time budget/) } finally { clearBudget() }
  })
  test('the main thread keeps ticking while a worker job runs', async () => {
    const big: any = { ...opts, maxCombos: 400, sweep: Object.fromEntries(Object.keys(sweep).map((k) => [k, { from: 2, to: 40, step: 1 }])) }
    let maxGap = 0, last = Date.now()
    const iv = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n }, 10)
    const out = await runHeavy<any>({ label: 't', fn: 'gridSearch', args: [candles, 'GBPUSD', '1m', big], offload: true, inline: () => null })
    clearInterval(iv)
    expect(out.evaluated).toBeGreaterThan(50)
    expect(maxGap).toBeLessThan(250)
  }, 60000)
  test('a flooded queue answers busy instead of piling up', async () => {
    const jobs = Array.from({ length: 14 }, () => runHeavy<any>({ label: 't', fn: 'gridSearch', args: [candles, 'GBPUSD', '1m', opts], offload: true, inline: () => null }).then(() => 'ok', (e) => (e instanceof BusyError ? 'busy' : 'err')))
    const res = await Promise.all(jobs)
    expect(res.includes('busy')).toBe(true)
    expect(res.includes('ok')).toBe(true)
  }, 60000)
})
