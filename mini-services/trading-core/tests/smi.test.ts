import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { smi } from '../src/analytics/indicators'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
const ld = (f: string) => { const x: any = parseStrategyScript(readFileSync(new URL(`../examples/${f}`, import.meta.url), 'utf8')); if (!x.ok) throw new Error(x.error); return x.ast }
const nat = ld('smi_cross.msl'), man = ld('smi_manual.msl')
let sd = 21; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
function walk(n: number) { let p = 100; const c: any[] = []; for (let i = 0; i < n; i++) { const o = p; p += (r() - 0.5) * 0.6 + Math.sin(i / 25) * 0.08; c.push({ time: 1_700_000_040 + i * 60, open: o, close: p, high: Math.max(o, p) + r() * 0.15, low: Math.min(o, p) - r() * 0.15, volume: 1 }) } return c }
const run = (ast: any, c: any[], inputs: any = {}) => {
  const o: any = evaluateStrategyScript(ast, {}, undefined, { close: c.map((k) => k.close), high: c.map((k) => k.high), low: c.map((k) => k.low), open: c.map((k) => k.open), time: c.map((k) => k.time), volume: c.map(() => 1), asset: 'EURUSD' } as any, undefined, { nowMs: (c[c.length - 1].time + 61) * 1000 }, { keyPrefix: 's' + Math.random(), barTimeSec: c[c.length - 1].time }, undefined, inputs)
  if (o.error) throw new Error(o.error); return o.direction
}
describe('smi', () => {
  test('known properties: bounded, +100 when closes pin the high of a widening range, -100 mirror, flat = 0', () => {
    const n = 80, up = Array.from({ length: n }, (_, i) => 100 + i), hi = up.map((v) => v), lo = up.map((v) => v - 2)
    const a = smi(hi, lo, up); expect(a.smi[n - 1]).toBeGreaterThan(60); expect(a.smi.filter(Number.isFinite).every((v) => v <= 100.0001 && v >= -100.0001)).toBe(true)
    const dn = Array.from({ length: n }, (_, i) => 200 - i); const b = smi(dn.map((v) => v + 2), dn, dn); expect(b.smi[n - 1]).toBeLessThan(-60)
    const fl = new Array(n).fill(100); const f = smi(fl.map((v) => v + 1), fl.map((v) => v - 1), fl); expect(Math.abs(f.smi[n - 1])).toBeLessThan(1e-9)
    expect(Number.isNaN(a.smi[5])).toBe(true)
  })
  test('MSL ind.smi equals the TS function on the last bars', () => {
    const c = walk(300)
    const p = parseStrategyScript('panel.title("t")\npanel.col("s", ind.smi(10,3,3,3).smi[-1], "num")\npanel.col("g", ind.smi(10,3,3,3).signal[-1], "num")\ncall when true\nconfidence = 50\nexpiry = 1\n') as any
    const o: any = evaluateStrategyScript(p.ast, {}, undefined, { close: c.map((k) => k.close), high: c.map((k) => k.high), low: c.map((k) => k.low), open: c.map((k) => k.open), time: c.map((k) => k.time), volume: c.map(() => 1), asset: 'E' } as any, undefined, { nowMs: (c[299].time + 61) * 1000 }, { keyPrefix: 'q', barTimeSec: c[299].time }, undefined, {})
    if (o.error) throw new Error(o.error)
    const t = smi(c.map((k) => k.high), c.map((k) => k.low), c.map((k) => k.close))
    expect(Number(o.panel.cols[0].value)).toBeCloseTo(t.smi[299], 6); expect(Number(o.panel.cols[1].value)).toBeCloseTo(t.signal[299], 6)
  })
  test('native and manual strategies agree on (almost) every bar; sides respected', () => {
    const c = walk(900); let both = 0, diff = 0, nc = 0, np = 0
    for (let i = 260; i < 900; i++) {
      const s = c.slice(0, i + 1); const a = run(nat, s), b = run(man, s)
      if (a !== 'none' || b !== 'none') { both++; if (a !== b) diff++ }
      if (a === 'call') nc++; if (a === 'put') np++
      expect(run(nat, s, { side: 'call' })).not.toBe('put'); expect(run(nat, s, { side: 'put' })).not.toBe('call')
    }
    console.log({ signals: both, disagree: diff, nc, np }); expect(nc + np).toBeGreaterThan(3); expect(diff).toBeLessThanOrEqual(Math.ceil(both * 0.15))
  })
})
