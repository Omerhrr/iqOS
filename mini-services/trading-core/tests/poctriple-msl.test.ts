import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { getStrategy } from '../src/strategies/builtin'

const script = readFileSync(new URL('../examples/poc_triple_confirm.msl', import.meta.url), 'utf8')
let sd = 11; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
let p = 100
// trending / ranging mix with real bodies and wicks so patterns, HA patterns and IB breaks all occur
const candles = Array.from({ length: 2600 }, (_, i) => {
  const phase = Math.floor(i / 120) % 4
  const drift = phase === 0 ? 0.05 : phase === 2 ? -0.05 : 0
  const o = p; p += drift + (r() - 0.5) * 0.6
  return { time: 1_700_000_040 + i * 300, open: o, close: p, high: Math.max(o, p) + r() * 0.25, low: Math.min(o, p) - r() * 0.25, volume: 1 }
})
describe('poc-triple-confirm MSL port', () => {
  const parsed = parseStrategyScript(script)
  test('parses', () => { if (!parsed.ok) throw new Error((parsed as any).error); expect(parsed.ok).toBe(true) })
  for (const params of [{}, { adxLookback: 12, tpoWindow: 120, periodSec: 900 }, { adxLookback: 5, tpoWindow: 200, periodSec: 3600 }]) {
    test(`verdict + score match the built-in ${JSON.stringify(params)}`, () => {
      if (!parsed.ok) throw new Error('parse')
      const strat = getStrategy('poc-triple-confirm')!
      let fired = 0, mism = 0, evaluated = 0
      const det = { ...Object.fromEntries(strat.params.map((x) => [x.key, x.default])), ...params } as any
      for (let i = 300; i < candles.length; i += 1) {
        const slice = candles.slice(Math.max(0, i - 239), i + 1) // the 240 bars a live script is handed
        const want = strat.evaluate(slice as any, det)
        const out = evaluateStrategyScript(parsed.ast, {}, undefined, { close: slice.map((c) => c.close), high: slice.map((c) => c.high), low: slice.map((c) => c.low), open: slice.map((c) => c.open), time: slice.map((c) => c.time), volume: slice.map((c) => c.volume) } as any, undefined, undefined, { keyPrefix: 'pt' + JSON.stringify(params), barTimeSec: slice[slice.length - 1].time }, undefined, params as any)
        evaluated++
        if (out.error) throw new Error(out.error)
        if (want.direction !== 'none') fired++
        if (out.direction !== want.direction) { mism++; if (mism < 4) console.log('MISMATCH', i, want.direction, out.direction, want.notes) }
        else if (want.direction !== 'none' && Math.abs((out.confidence ?? 0) - want.score) > 1.01) mism++
      }
      console.log(JSON.stringify(params), 'evaluated', evaluated, 'builtin fires', fired)
      expect(mism).toBe(0)
    })
  }
})
