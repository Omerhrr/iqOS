import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
let sd = 5; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
let p = 100
const candles = Array.from({ length: 700 }, (_, i) => { const o = p; p += (r() - 0.5) * 0.6; return { time: 1_700_000_040 + i * 60, open: o, close: p, high: Math.max(o, p) + r() * 0.1, low: Math.min(o, p) - r() * 0.1, volume: 1 } })
const run = (src: any, i: number, inputs: Record<string, number | boolean> = {}) => {
  const sl = candles.slice(Math.max(0, i - 239), i + 1)
  return evaluateStrategyScript(src, {}, undefined, { close: sl.map((c) => c.close), high: sl.map((c) => c.high), low: sl.map((c) => c.low), open: sl.map((c) => c.open), time: sl.map((c) => c.time), volume: sl.map((c) => c.volume), asset: 'T' } as any, undefined, { nowMs: (sl[sl.length - 1].time + 61) * 1000 }, { keyPrefix: 'sg' + Math.random(), barTimeSec: sl[sl.length - 1].time }, undefined, inputs as any) as any
}
const parse = (s: string) => { const x = parseStrategyScript(s); if (!x.ok) throw new Error((x as any).error); return x.ast }
// raw signal: last bar closed up more than 0.2
const RAW = 'let up = ohlc(-1).c - ohlc(-1).o > 0.15\n'
describe('sig.*', () => {
  test('age equals a brute-force count of bars since the raw signal (read through a panel column)', () => {
    const a = parse(RAW + 'panel.title("t")\npanel.col("age", sig.age(15), "int")\npanel.col("call", sig.callAge(15), "int")\npanel.col("put", sig.putAge(15), "int")\npanel.col("d2", sig.dir(2), "int")\npanel.col("n", sig.count(15), "int")\ncall when up\nconfidence = 60\nexpiry = 1\n')
    let n = 0
    for (let i = 300; i < 520; i++) {
      const o = run(a, i); if (o.error) throw new Error(o.error)
      const col = (l: string) => Number(o.panel.cols.find((c: any) => c.label === l)?.value)
      let want = 99, cnt = 0; for (let j = 0; j <= 15; j++) { const k = candles[i - j]; if (k.close - k.open > 0.15) { if (want === 99) want = j; cnt++ } }
      expect(col('age')).toBe(want); expect(col('call')).toBe(want); expect(col('put')).toBe(99)
      expect(col('d2')).toBe(candles[i - 2].close - candles[i - 2].open > 0.15 ? 1 : 0); expect(col('n')).toBe(cnt); n++
    }
    expect(n).toBe(220)
  })
  test('fresh() gates a signal to young ones and callAge/putAge/dir/count agree', () => {
    const a = parse('let up = ohlc(-1).c - ohlc(-1).o > 0.15\nlet dn = ohlc(-1).o - ohlc(-1).c > 0.15\nlet raw = up\nput when dn\ncall when raw and sig.fresh(0)\nexpiry = 1\nconfidence = 60\n')
    let fired = 0
    for (let i = 300; i < 520; i++) { const o = run(a, i); if (o.error) throw new Error(o.error); const k = candles[i]; const upNow = k.close - k.open > 0.15; if (upNow) { expect(o.direction).toBe('call'); fired++ } }
    expect(fired).toBeGreaterThan(5)
    const b = parse(RAW + 'call when up\nlet d0 = sig.dir(0)\nlet d3 = sig.dir(3)\nlet c = sig.count(10)\nlet ca = sig.callAge(10)\nlet pa = sig.putAge(10)\nput when false\nexpiry = 1\nconfidence = 60\n')
    expect(run(b, 400).error).toBeUndefined()
  })
  test('inside the replay sig.* reads neutral, so a script can gate on its own raw signal', () => {
    const a = parse(RAW + 'call when up and sig.age(5) <= 2\nconfidence = 60\nexpiry = 1\n')
    for (let i = 300; i < 400; i++) { const o = run(a, i); if (o.error) throw new Error(o.error); const k = candles[i]; expect(o.direction === 'call').toBe(k.close - k.open > 0.15) }
  })
  test('a script that cannot be replayed says so instead of guessing', () => {
    const a = parse('let p = since(ohlc(-1).c > ohlc(-1).o)\ncall when sig.age(5) <= 5\nconfidence = 60\nexpiry = 1\n')
    const o = run(a, 400)
    expect(typeof o.error === 'string' ? o.error : '').toContain('cannot replay')
  })
})
describe('sig.started', () => {
  test('counts how long the current same-side run has been on', () => {
    const a = parse('let u = ohlc(-1).c > ohlc(-1).o\nlet pu = ohlc(-2).c > ohlc(-2).o\npanel.title("t")\npanel.col("st", sig.started(10), "int")\ncall when u\nput when u == false\nconfidence = 60\nexpiry = 1\n')
    for (let i = 300; i < 460; i++) {
      const o = run(a, i); if (o.error) throw new Error(o.error)
      let want = 0; const up = (k: any) => k.close > k.open
      while (want < 10 && up(candles[i - want - 1]) === up(candles[i])) want++
      expect(Number(o.panel.cols.find((c: any) => c.label === 'st')?.value)).toBe(want)
    }
  })
})
