import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript, setLlBoardReader, type LlBoardLookup, type LlEdgeV } from '../src/analytics/strategylang'
import { LeadLagBoardService } from '../src/plugins/leadlagboard'

const edge = (o: Partial<LlEdgeV>): LlEdgeV => ({ leader: 'EURUSD', follower: 'US2000', lag: 1, rho: 0.3, rho0: 0.4, n: 238, z: 4.6, stable: true, trigZ: 2, trigRet: 0.001, expected: 0.6, dir: 1, pWin: 0.7, fresh: true, hits: 12, trials: 20, ...o })
const look = (leaders: LlEdgeV[], extra: Partial<LlBoardLookup> = {}): LlBoardLookup => ({ tf: '1m', asset: 'US2000', active: true, why: 'active', universe: 60, activeCount: 41, correlated: [{ asset: 'EURUSD', rho: 0.45, n: 238 }, { asset: 'USDCHF', rho: -0.4, n: 238 }], leaders, followers: [], ...extra })
const mk = (n = 80) => { const c = Array.from({ length: n }, (_, i) => 100 + i * 0.01); return { time: c.map((_, i) => 1e9 + i * 60), open: c, high: c.map((x) => x + 0.1), low: c.map((x) => x - 0.1), close: c, volume: c.map(() => 1) } }
const run = (src: string, lk: LlBoardLookup | null) => {
  const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error)
  setLlBoardReader(lk ? { asset: 'US2000', tf: '1m', lookup: () => lk } : null)
  try { return evaluateStrategyScript(pr.ast, {} as any, undefined as any, mk() as any) as any } finally { setLlBoardReader(null) }
}

describe('llboard.*', () => {
  test('fails closed with no reader (backtest / replay)', () => { expect(run('call when llboard.signal() == 1', null).error).toMatch(/live only/) })
  test('reads corr list, leader fields, hit rate (NaN under 10 trials)', () => {
    const r = run('call when llboard.corrCount() == 2 and llboard.corrAsset(1) == "EURUSD" and llboard.corrRho(2) < 0 and llboard.leader(1) == "EURUSD" and llboard.lag(1) == 1 and llboard.stable(1) and llboard.hitRate(1) == 0.6 and llboard.hitRate(2) != llboard.hitRate(2)', look([edge({}), edge({ leader: 'XAUUSD', trials: 3, hits: 3 })]))
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
  })
  test('signal gates: stable, trigger z, expected size, freshness; conflicts cancel', () => {
    expect(run('call when llboard.signal() == 1', look([edge({})])).direction).toBe('call')
    expect(run('call when llboard.signal() == 1', look([edge({ stable: false })])).direction).toBe('none')
    expect(run('call when llboard.signal(1, 0.3, 0) == 1', look([edge({ stable: false })])).direction).toBe('call')
    expect(run('call when llboard.signal() == 1', look([edge({ trigZ: 0.4 })])).direction).toBe('none')
    expect(run('call when llboard.signal() == 1', look([edge({ expected: 0.1 })])).direction).toBe('none')
    expect(run('call when llboard.signal() == 1', look([edge({ fresh: false })])).direction).toBe('none')
    const conflict = look([edge({}), edge({ leader: 'USDCHF', dir: -1, expected: -0.7, rho: -0.3 })])
    expect(run('call when llboard.signal() == 1\nput when llboard.signal() == -1', conflict).direction).toBe('none')
    expect(run('call when llboard.conflict() and llboard.signalCount() == 2', conflict).direction).toBe('call')
    expect(run('put when llboard.signal() == -1 and llboard.signalLeader() == "EURUSD"', look([edge({ dir: -1, expected: -0.8 })])).direction).toBe('put')
  })
  test('stalled pair: active() false and why() says so; an unknown method is a clear error', () => {
    expect(run('call when llboard.active() == false and llboard.why() == "flat feed (40% of the last 60 bars unchanged)"', look([], { active: false, why: 'flat feed (40% of the last 60 bars unchanged)' })).direction).toBe('call')
    expect(run('call when llboard.nope() == 1', look([])).error).toMatch(/unknown llboard method/)
  })
})

describe('LeadLagBoardService (fake market)', () => {
  let seed = 7
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
  const g = () => { let s = 0; for (let i = 0; i < 12; i++) s += rnd(); return s - 6 }
  const T0 = 1_700_000_000, STEP = 60
  const mkMarket = (rets: Record<string, number[]>, open: Record<string, boolean> = {}) => {
    const closes: Record<string, number[]> = {}
    for (const [k, r] of Object.entries(rets)) { const c = [100]; for (const x of r) c.push(c[c.length - 1] * Math.exp(x)); closes[k] = c }
    return {
      assets: Object.keys(rets).map((t) => ({ ticker: t, open: open[t] ?? true })),
      getCandles: (a: string, _tf: string, limit: number) => { const c = closes[a], n = c.length; const from = Math.max(0, n - limit); return c.slice(from).map((x, i) => ({ time: T0 + (from + i) * STEP, open: x, high: x, low: x, close: x, volume: 1 })) },
      closes,
    }
  }
  const mkSvc = (m: any) => { const s: any = new LeadLagBoardService(); s.market = m; return s as LeadLagBoardService }
  const N = 300
  const noise = () => Array.from({ length: N }, () => g() * 0.0005)

  test('discovers a lead nobody listed, reports stalled assets, and lookup() returns it for the follower', () => {
    const lead = noise(), fol = lead.map((_, i) => (i ? 0.6 * lead[i - 1] : 0) + 0.7 * g() * 0.0005)
    const m = mkMarket({ EURUSD: lead, US2000: fol, A: noise(), B: noise(), C: noise(), DEAD: noise().map((x, i) => (i % 2 ? 0 : x)) }, { CLOSEDX: false })
    const svc = mkSvc(m)
    const s: any = svc.summary('1m')
    expect(s.ok).toBe(true)
    expect(s.edges.some((e: any) => e.leader === 'EURUSD' && e.follower === 'US2000' && e.lag === 1)).toBe(true)
    expect(s.stalled.some((x: any) => x.asset === 'DEAD' && /flat feed/.test(x.why))).toBe(true)
    const v = svc.lookup('US2000', '1m')!
    expect(v.active).toBe(true)
    expect(v.leaders[0].leader).toBe('EURUSD')
    expect(v.followers.length).toBe(0)
    expect(svc.lookup('NOPE', '1m')).toBeNull()
    expect((svc.summary('7y') as any).ok).toBe(false)
  })
  test('forward tracker scores gated signals on the follower\'s next bar', () => {
    const lead = noise(), fol = lead.map((_, i) => (i ? 0.6 * lead[i - 1] : 0) + 0.5 * g() * 0.0005)
    const extraL: number[] = [], extraF: number[] = []
    for (let i = 0; i < 40; i++) { const l = g() * 0.0012; extraL.push(l); extraF.push(0.6 * (i ? extraL[i - 1] : lead[lead.length - 1]) + 0.5 * g() * 0.0005) }
    const A = noise(), B = noise(), C = noise()
    let resolved = 0
    const rets = { EURUSD: [...lead], US2000: [...fol], A: [...A], B: [...B], C: [...C] } as Record<string, number[]>
    const svc = mkSvc(mkMarket(rets))
    for (let i = 0; i < 40; i++) {
      for (const k of Object.keys(rets)) rets[k].push(k === 'EURUSD' ? extraL[i] : k === 'US2000' ? extraF[i] : g() * 0.0005)
      const svc2 = svc as any
      svc2.market = mkMarket(rets)
      svc.summary('1m') && svc2.board('1m', true)
    }
    const s: any = svc.summary('1m')
    resolved = s.forward.trials
    expect(resolved).toBeGreaterThan(5)
    expect(s.forward.hitRate).toBeGreaterThan(0.55) // planted lead really predicts the next bar
  })
})
