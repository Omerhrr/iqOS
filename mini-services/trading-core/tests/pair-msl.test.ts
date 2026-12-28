import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { pairsNeeded, splitPair } from '../src/analytics/pairlink'

let seed = 7
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const T0 = 1_700_000_040
const walk = (start: number, n: number) => { let c = start; return Array.from({ length: n }, (_, i) => { c *= 1 + (rnd() - 0.5) * 0.0004; return { time: T0 + i * 60, open: c, high: c, low: c, close: c, volume: i } }) }
const N = 300
const P: Record<string, any[]> = { EURUSD: walk(1.1, N), GBPUSD: walk(1.3, N), AUDUSD: walk(0.7, N), NZDUSD: walk(0.6, N), USDJPY: walk(150, N), USDCHF: walk(0.85, N), USDCAD: walk(1.36, N) }
const mk = (f: (i: number) => number) => Array.from({ length: N }, (_, i) => { const c = f(i); return { time: T0 + i * 60, open: c, high: c, low: c, close: c, volume: 1 } })
const EURGBP = mk((i) => (P.EURUSD[i].close / P.GBPUSD[i].close) * 1.0002)
const CHFJPY = mk((i) => P.USDJPY[i].close / P.USDCHF[i].close)
const ctx = (c: any[], asset: string, partners = P): any => {
  const col = (k: string) => c.map((x) => x[k])
  return { asset, time: col('time'), open: col('open'), high: col('high'), low: col('low'), close: col('close'), volume: col('volume'), partner: (a: string) => (partners[a] ? ctx(partners[a], a) : undefined) }
}
const run = (src: string, c: any) => { const p: any = parseStrategyScript(src); if (!p.ok) throw new Error(p.error); return evaluateStrategyScript(p.ast, {} as any, undefined as any, c) as any }
const yes = (cond: string, c: any) => { const r = run(`call when ${cond}`, c); expect(r.error).toBeUndefined(); expect(r.direction).toBe('call') }

describe('pair.*', () => {
  test('reads the other pair at the same minute', () => {
    yes(`pair.close("EURUSD") == ${P.EURUSD[N - 1].close} and pair.close("EURUSD", -11) == ${P.EURUSD[N - 11].close} and pair.volume("EURUSD", -5) == ${N - 5}`, ctx(EURGBP, 'EURGBP'))
  })
  test('fair price and gap of a cross, both ways round the dollar', () => {
    yes('pair.ok() and pair.gap() > 1.99 and pair.gap() < 2.01 and pair.gap(-50) > 1.99 and pair.gap(-50) < 2.01', ctx(EURGBP, 'EURGBP'))
    yes('abs(pair.gap()) < 0.0001', ctx(CHFJPY, 'CHFJPY'))
  })
  test('base move minus quote move is the pair\'s own move', () => {
    const own = Math.log(CHFJPY[N - 1].close / CHFJPY[N - 16].close) * 10000
    yes(`abs(pair.baseMove(15) - pair.quoteMove(15) - (${own})) < 0.0001`, ctx(CHFJPY, 'CHFJPY'))
    const eu = Math.log(P.EURUSD[N - 1].close / P.EURUSD[N - 16].close) * 10000
    yes(`abs(pair.baseMove(15) - pair.quoteMove(15) - (${eu})) < 0.0001`, ctx(P.EURUSD, 'EURUSD'))
  })
  test('an old quote never passes as a gap; a silent minute further back is carried', () => {
    const late = { ...P, GBPUSD: P.GBPUSD.slice(0, -1) }
    expect(run('call when pair.gap() > 0', ctx(EURGBP, 'EURGBP', late)).error).toMatch(/no fair price/)
    yes('not pair.ok()', ctx(EURGBP, 'EURGBP', late))
    yes('pair.gap(-10) > 0', ctx(EURGBP, 'EURGBP', { ...P, GBPUSD: P.GBPUSD.filter((_, i) => i !== N - 10) }))
  })
  test('clear errors', () => {
    expect(run('call when pair.close("NOPE") > 0', ctx(EURGBP, 'EURGBP')).error).toMatch(/no candle of "NOPE"/)
    expect(run('call when pair.gap() > 0', ctx(P.EURUSD, 'EURUSD')).error).toMatch(/crosses/)
    expect(run('call when pair.close("EURUSD", 0) > 0', ctx(EURGBP, 'EURGBP')).error).toMatch(/closed bars/)
    expect(run('call when pair.what() > 0', ctx(EURGBP, 'EURGBP')).error).toMatch(/unknown pair method/)
    expect(run('call when pair.gap() > 0', { ...ctx(EURGBP, 'EURGBP'), partner: undefined }).error).toMatch(/needs the other pairs/)
    expect(splitPair('EURGBP-OTC')).toBeNull()
  })
  test('loads only what a script names', () => {
    expect(pairsNeeded('call when pair.gap() > 1', 'EURGBP').sort()).toEqual(['EURUSD', 'GBPUSD'])
    expect(pairsNeeded('call when pair.gap() > 1', 'EURJPY').sort()).toEqual(['EURUSD', 'USDJPY'])
    expect(pairsNeeded('call when pair.baseMove(5) > 1', 'EURGBP').length).toBe(7)
    expect(pairsNeeded('call when smt.ok("GBPUSD") and pair.close("AUDUSD") > 0', 'EURUSD').sort()).toEqual(['AUDUSD', 'GBPUSD'])
    expect(pairsNeeded('# pair.gap()\ncall when ohlc(-1).c > 0', 'EURGBP')).toEqual([])
  })
})

describe('pair.* in a backtest', () => {
  const script = 'call when pair.gap() - pair.gap(-6) > 0.5\nput when pair.gap() - pair.gap(-6) < -0.5\nconfidence = 60'
  const bt = (own: any[], partners: any) => backtestMslScript(own as any, script, { asset: 'EURGBP', expiryBars: 1, warmupBars: 60, partners } as any)
  const noisy = EURGBP.map((c) => { const x = c.close * (1 + (rnd() - 0.5) * 0.0002); return { ...c, open: x, high: x, low: x, close: x } })
  test('same signals as evaluating bar by bar, and future partner prices change nothing', () => {
    const a = bt(noisy, P)
    expect(a.ok).toBe(true)
    expect(a.trades.length).toBeGreaterThan(20)
    for (const t of a.trades.slice(0, 30)) {
      const cut: any = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v.slice(0, t.index + 1)]))
      expect(run(script, ctx(noisy.slice(0, t.index + 1), 'EURGBP', cut)).direction).toBe(t.direction)
    }
    const K = 200
    const poisoned: any = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v.map((c, i) => (i > K ? { ...c, close: c.close * 1.5 } : c))]))
    const early = (r: any) => r.trades.filter((t: any) => t.index <= K).map((t: any) => `${t.index}${t.direction}`)
    expect(early(bt(noisy, poisoned))).toEqual(early(a))
  })
  test('a 40,000 candle run (block by block) stays fast', () => {
    const n = 40_000, L: any = { EURUSD: walk(1.1, n), GBPUSD: walk(1.3, n) }
    const own = L.EURUSD.map((c: any, i: number) => { const x = (c.close / L.GBPUSD[i].close) * (1 + (rnd() - 0.5) * 0.0002); return { ...c, open: x, high: x, low: x, close: x } })
    const at = Date.now(), r = bt(own, L)
    console.log('40k bars ms', Date.now() - at, 'trades', r.trades.length)
    expect(r.trades.length).toBeGreaterThan(1000)
    expect(Date.now() - at).toBeLessThan(40_000)
  }, 60_000)
})
