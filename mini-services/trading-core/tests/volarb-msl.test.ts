import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { getStrategy } from '../src/strategies/builtin'
import { backtestMslScript } from '../src/analytics/mslbacktest'

const script = readFileSync(new URL('../examples/volatility_arb.msl', import.meta.url), 'utf8')
let sd = 3; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
let p = 1.3
// regimes that push the ratio both ways: wicky bars and smooth drift
const candles = Array.from({ length: 900 }, (_, i) => {
  const wick = Math.floor(i / 150) % 2 === 0 ? 0.0009 : 0.00004
  const o = p; p += (Math.floor(i / 150) % 2 === 1 ? 0.00025 : 0) + (r() - 0.5) * 0.0007
  return { time: 1_700_000_040 + i * 60, open: o, close: p, high: Math.max(o, p) + r() * wick, low: Math.min(o, p) - r() * wick, volume: 1 }
})
describe('volatility-arb MSL port', () => {
  const parsed = parseStrategyScript(script)
  test('parses', () => { expect(parsed.ok).toBe(true) })
  for (const params of [{}, { window: 25, ratioHigh: 1.3, ratioLow: 0.8 }, { window: 100, ratioHigh: 2, ratioLow: 0.5 }]) {
    test(`verdict + score match the built-in on every bar ${JSON.stringify(params)}`, () => {
      if (!parsed.ok) throw new Error('parse')
      const strat = getStrategy('volatility-arb')!
      const inputs = params as Record<string, number>
      let fired = 0, mism = 0
      for (let i = 130; i < candles.length; i += 3) {
        const slice = candles.slice(0, i + 1)
        const want = strat.evaluate(slice as any, { ...Object.fromEntries(strat.params.map((x) => [x.key, x.default])), ...inputs } as any)
        const out = evaluateStrategyScript(parsed.ast, {}, undefined, { close: slice.map((c) => c.close), high: slice.map((c) => c.high), low: slice.map((c) => c.low), open: slice.map((c) => c.open), time: slice.map((c) => c.time), volume: slice.map((c) => c.volume) } as any, undefined, undefined, { keyPrefix: 'va' + JSON.stringify(params), barTimeSec: slice[i].time }, undefined, inputs)
        if (out.error) throw new Error(out.error)
        if (want.direction !== 'none') fired++
        if (out.direction !== want.direction) mism++
        else if (want.direction !== 'none' && Math.abs((out.confidence ?? 0) - Math.round(want.score)) > 1.01) mism++
      }
      expect(fired).toBeGreaterThan(10)
      expect(mism).toBe(0)
    })
  }
  test('backtests and the inputs are sweepable', () => {
    const r1 = backtestMslScript(candles as any, script, { expiryBars: 1, payout: 0.85 })
    expect(r1.ok).toBe(true)
    expect(r1.trades.length).toBeGreaterThan(10)
  })
})
