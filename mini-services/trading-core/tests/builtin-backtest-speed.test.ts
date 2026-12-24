import { describe, it, expect, afterAll } from 'bun:test'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { setBuiltinIndicatorResolver, evaluateStrategyScript, parseStrategyScript } from '../src/analytics/strategylang'
import { installBuiltinResolver } from '../src/plugins/mslcustom'
import { getIndicatorDef } from '../src/analytics/registry'
import { vortex } from '../src/analytics/indicators'

let s = 7
const r = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296)
const mk = (n: number): any[] => { let x = 160; return Array.from({ length: n }, (_, i) => { const o = x; x += (r() - 0.5) * 0.02; return { time: 1_700_000_040 + i * 60, open: o, close: x, high: Math.max(o, x) + r() * 0.01, low: Math.min(o, x) - r() * 0.01, volume: 100 + (i % 50) } }) }
afterAll(() => setBuiltinIndicatorResolver(undefined))
/** what the backtest must equal: every bar evaluated alone on the candles known at that bar */
const honest = (c: any[], script: string): string[] => {
  const P: any = parseStrategyScript(script), out: string[] = []
  for (let i = 60; i < c.length - 1; i++) {
    const k = c.slice(0, i + 1)
    const ser: any = { open: k.map((x) => x.open), high: k.map((x) => x.high), low: k.map((x) => x.low), close: k.map((x) => x.close), volume: k.map((x) => x.volume), time: k.map((x) => x.time) }
    const o: any = evaluateStrategyScript(P.ast, {}, undefined, ser, undefined, undefined, { keyPrefix: 'h' }, undefined, {})
    if (!o.error && o.direction !== 'none') out.push(`${i}${o.direction}`)
  }
  return out
}
const bt = (c: any[], script: string) => (backtestMslScript(c, script, { expiryBars: 1, warmupBars: 60, runId: 'b' }) as any).trades.map((t: any) => `${t.index}${t.direction}`)

describe('library indicators in a backtest', () => {
  installBuiltinResolver()
  const c = mk(500)
  for (const id of ['rsi', 'zigzag', 'pivots', 'sr-boxes', 'smc', 'ichimoku', 'vortex', 'trendlines']) {
    it(`${id}: same signals as evaluating every bar on its own past`, () => {
      const script = `let a = ind.builtin("${id}")\ncall when a.value[-1] > a.value[-3]\nput when a.value[-1] < a.value[-2]\nexpiry = 1\n`
      expect(bt(c, script)).toEqual(honest(c, script))
    })
  }
  it('two different runs do not share results', () => {
    const script = 'call when ind.builtin("ema", 20).value[-1] > ohlc(-1).c\nexpiry = 1\n', d = mk(500)
    bt(c, script)
    expect(bt(d, script)).toEqual(honest(d, script))
  })
  it('a causal indicator is not recomputed on every bar', () => {
    const def = getIndicatorDef('rsi')!, real = def.compute
    let n = 0
    ;(def as any).compute = (...a: any[]) => { n++; return (real as any)(...a) }
    try { bt(mk(3000), 'call when ind.builtin("rsi", 14).value[-1] < 30\nexpiry = 1\n') } finally { (def as any).compute = real }
    expect(n).toBeGreaterThan(1); expect(n).toBeLessThan(250)
  })
})
it('vortex values are unchanged', () => {
  const c = mk(80), v = vortex(c.map((x) => x.high), c.map((x) => x.low), c.map((x) => x.close), 14), i = 60
  let p = 0, t = 0
  for (let j = i - 13; j <= i; j++) { p += Math.abs(c[j].high - c[j - 1].low); t += Math.max(c[j].high - c[j].low, Math.abs(c[j].high - c[j - 1].close), Math.abs(c[j].low - c[j - 1].close)) }
  expect(v.viPlus[i]).toBeCloseTo(p / t, 9)
})
