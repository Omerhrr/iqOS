import { describe, it, expect } from 'bun:test'
import { FuzzLabService } from '../src/plugins/fuzzlab'
import { runMslFuzz } from '../src/analytics/fuzzlab'
import { strategyToMsl, MSL_CONVERTIBLE } from '../src/strategies/tomsl'
import { STRATEGIES } from '../src/strategies/builtin'
import { backtestMslScript } from '../src/analytics/mslbacktest'

function series(n: number, seed = 7, step = 60) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * step, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c } return o }

function makeService(pairs: string[], bars = 1200) {
  const svc = new FuzzLabService()
  const market = { listAssets: () => pairs.map((t) => ({ ticker: t, open: true, otc: false, name: t })), getCandlesDeep: (t: string) => (t === 'SHORT' ? series(100) : series(bars, t.charCodeAt(0))) }
  const ctx: any = { use: () => market, log: () => {}, provide: () => {} }
  return svc.start(ctx).then(() => svc)
}
async function until(svc: FuzzLabService) { for (let i = 0; i < 600; i++) { if (svc.status().status !== 'running') return svc.status(); await new Promise((r) => setTimeout(r, 100)) } throw new Error('run never finished') }

const RSI = 'input len = 14 min 5 max 30 "len"\ninput lvl = 30 min 15 max 40 "lvl"\nlet r = ind.rsi(len)[-1]\ncall when r < lvl\nput when r > 100 - lvl\nexpiry = 1\n'
const MACD = 'input fast = 12 min 5 max 20 "fast"\ninput slow = 26 min 15 max 40 "slow"\nlet h = ind.macd(fast, slow, 9).hist\ncall when h[-2] <= 0 and h[-1] > 0\nput when h[-2] >= 0 and h[-1] < 0\nexpiry = 1\n'

describe('fuzz plugin: several MSL strategies per run', () => {
  it('runs scripts x pairs and labels every result', async () => {
    const svc = await makeService(['AAA', 'BBB'])
    const r = svc.begin({ mode: 'msl', assets: ['AAA', 'BBB'], tf: '1m', bars: 1200, expiryBars: [1], scripts: [{ name: 'RSI', script: RSI }, { name: 'MACD', script: MACD }], trials: 12, budgetSec: 15 })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.total).toBe(4)
    const st = await until(svc)
    expect(st.status).toBe('done')
    expect(st.results.map((x) => `${x.asset}|${x.label}`).sort()).toEqual(['AAA|MACD', 'AAA|RSI', 'BBB|MACD', 'BBB|RSI'])
    for (const x of st.results) { expect(x.script).toContain('input'); expect(x.msl?.ok).toBe(true) }
  }, 120000)
  it('a short-history pair is skipped with a reason, the others still run', async () => {
    const svc = await makeService(['AAA', 'SHORT'])
    svc.begin({ mode: 'msl', assets: ['AAA', 'SHORT'], tf: '1m', bars: 1200, expiryBars: [1], scripts: [{ name: 'RSI', script: RSI }], trials: 10, budgetSec: 15 })
    const st = await until(svc)
    expect(st.results.length).toBe(1)
    expect(st.skipped.length).toBe(1)
    expect(st.skipped[0].asset).toContain('SHORT')
  }, 60000)
  it('too many runs, empty scripts, bad strategy and bad timeframe are refused cleanly', async () => {
    const svc = await makeService(['AAA'])
    expect(svc.begin({ mode: 'msl', scripts: [{ name: 'x', script: '  ' }], assets: ['AAA'] }).ok).toBe(false)
    expect(svc.begin({ mode: 'strategy', strategyId: 'nope', assets: ['AAA'] }).ok).toBe(false)
    expect(svc.begin({ mode: 'msl', script: RSI, assets: ['AAA'], tf: '9x' }).ok).toBe(false)
    const many = Array.from({ length: 20 }, (_, i) => `P${i}`)
    const svc2 = await makeService(many)
    const r = svc2.begin({ mode: 'msl', assets: many, scripts: Array.from({ length: 4 }, (_, i) => ({ name: `s${i}`, script: RSI })) })
    expect(r.ok).toBe(false)
  })
  it('strategy mode and a broken script both finish without crashing the run', async () => {
    const svc = await makeService(['AAA'])
    svc.begin({ mode: 'strategy', strategyId: 'rsi-reversion', assets: ['AAA'], tf: '1m', bars: 1200, expiryBars: [1], trials: 10, budgetSec: 15 })
    expect((await until(svc)).results.length).toBe(1)
    svc.begin({ mode: 'msl', assets: ['AAA'], tf: '1m', bars: 1200, expiryBars: [1], script: 'input a = 1\ncall when nonsense(\n', trials: 10 })
    const st = await until(svc)
    expect(st.status).toBe('done'); expect(st.results.length).toBe(0); expect(st.skipped.length).toBe(1)
  }, 90000)
})

describe('range inference edge cases', () => {
  const run = (script: string) => runMslFuzz(series(1200), { script, trials: 15, budgetMs: 15000, barMinutes: 1, expiryBars: [1], payout: 0.85, asset: 'T' })
  it('default 0 is skipped, expiry inputs are not swept, fast <= slow is kept', async () => {
    const r = await run('input off = 0 "off"\ninput expiryMin = 1 "e"\ninput fastLen = 12 min 5 max 40 "f"\ninput slowLen = 20 min 5 max 40 "s"\nlet h = ind.ema(fastLen)[-1] - ind.ema(slowLen)[-1]\ncall when h > 0\nput when h < 0\nexpiry = expiryMin\n')
    if (!r.ok) console.log('ERR', r.error)
    expect(r.ok).toBe(true)
    expect(r.sweepable).toEqual(['fastLen', 'slowLen'])
    for (const t of r.top) { const i = t.inputs as any; expect(i.fastLen).toBeLessThanOrEqual(i.slowLen) }
  }, 60000)
  it('a negative or fractional default still gets a sane range', async () => {
    const r = await run('input off = -2.5 "o"\ninput k = 0.5 "k"\nlet r = ind.rsi(14)[-1]\ncall when r < 30 + off\nput when r > 70 + off + k\nexpiry = 1\n')
    expect(r.ok).toBe(true); expect(r.sweepable).toContain('k')
  }, 60000)
  it('a script with nothing to sweep says so', async () => {
    const r = await run('let r = ind.rsi(14)[-1]\ncall when r < 30\nput when r > 70\nexpiry = 1\n')
    expect(r.ok).toBe(false); expect(r.error).toContain('no inputs')
  })
})

describe('strategy -> msl with other params and timeframes', () => {
  function rnd(seed: number) { let s = seed; return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296 }
  for (const id of MSL_CONVERTIBLE) {
    it(`${id}: random params inside their range, 5m bars`, () => {
      const def = STRATEGIES.find((x) => x.id === id)!
      const r = rnd(id.length * 31)
      const candles = series(700, 9, 300)
      for (let round = 0; round < 3; round++) {
        const params: Record<string, number> = {}
        for (const p of def.params) { if (p.type !== 'number') continue; const lo = p.min ?? Number(p.default), hi = p.max ?? Number(p.default); const raw = lo + r() * (hi - lo); params[p.key] = Number.isInteger(Number(p.default)) ? Math.round(raw) : Math.round(raw * 10) / 10 }
        const g = strategyToMsl(id, params, 1); if (!g.ok) throw new Error(g.error)
        const warm = 150
        const bt: any = backtestMslScript(candles, g.script, { expiryBars: 1, warmupBars: warm, runId: `v${round}`, barSeconds: 300 })
        expect(bt.ok).toBe(true)
        const got = new Map<number, string>(bt.trades.map((t: any) => [t.index, t.direction]))
        let diff = 0
        for (let i = warm; i < candles.length - 1; i++) { const ev = def.evaluate(candles.slice(0, i + 1), params); const w = ev.direction === 'none' ? undefined : ev.direction; if (got.get(i) !== w) diff++ }
        if (diff) console.log(id, JSON.stringify(params), 'diff', diff)
        expect(diff).toBe(0)
      }
    })
  }
})
