import { describe, test, expect } from 'bun:test'
import { maSeries, MA_TYPES, lsma, smma, alma, swma } from '../src/analytics/mamix'
import { MA_FUZZ_TYPES, MA_FIXED_TYPES, verifyWithMsl, type SetupDef } from '../src/analytics/fuzzlab'
import { backtestMslScript } from '../src/analytics/mslbacktest'

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) }
function noise(n: number, seed = 5) { const r = rng(seed); let p = 100; const t: any = []; for (let i = 0; i < n; i++) { const o = p, c = o + (r() - 0.5) * 0.5; t.push({ time: 1_700_000_000 + i * 60, open: o, high: Math.max(o, c) + r() * 0.1, low: Math.min(o, c) - r() * 0.1, close: c, volume: 50 + r() * 100 }); p = c } return t as any[] }
const pack = (c: any[]) => ({ open: c.map((x) => x.open), high: c.map((x) => x.high), low: c.map((x) => x.low), close: c.map((x) => x.close), volume: c.map((x) => x.volume), time: c.map((x) => x.time) })

describe('moving averages', () => {
  test('exact values', () => {
    const lin = Array.from({ length: 40 }, (_, i) => 10 + 2 * i)
    expect(lsma(lin, 9)[30]).toBeCloseTo(lin[30], 9)           // LSMA of a straight line = the line
    expect(lsma(lin, 9, 1)[30]).toBeCloseTo(lin[30] + 2, 9)    // TSF = one bar ahead
    expect(smma([1, 2, 3, 4, 5, 6], 3)[2]).toBeCloseTo(2, 9)   // seed = SMA
    expect(smma([1, 2, 3, 4, 5, 6], 3)[3]).toBeCloseTo((2 * 2 + 4) / 3, 9)
    expect(swma([1, 2, 3, 4, 5], 4)[3]).toBeCloseTo((1 * 1 + 2 * 2 + 2 * 3 + 1 * 4) / 6, 9)
    const flat = Array(120).fill(7)
    for (const t of MA_TYPES) { const o = maSeries(t, { open: flat, high: flat, low: flat, close: flat, volume: flat.map(() => 1), time: flat.map((_, i) => 1_700_000_000 + i) }, 9); if (!(Math.abs(o[119] - 7) < 1e-6)) console.log('FLAT FAIL', t, o[119]); expect(Math.abs(o[119] - 7)).toBeLessThan(1e-6) }
    expect(alma(flat, 9)[20]).toBeCloseTo(7, 9)
  })
  test('every type is finite, causal (no repaint) and aliases agree', () => {
    const c = noise(600), x = pack(c), cut = pack(c.slice(0, 450))
    for (const t of MA_TYPES) {
      const a = maSeries(t, x, 14), b = maSeries(t, cut, 14)
      expect(a.length).toBe(600)
      expect(Number.isFinite(a[599])).toBe(true)
      for (let i = 300; i < 450; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(1e-9)
    }
    const eq = (p: string, q: string) => { const a = maSeries(p, x, 14), b = maSeries(q, x, 14); for (let i = 100; i < 600; i++) expect(a[i]).toBeCloseTo(b[i], 9) }
    eq('wma', 'lwma'); eq('smma', 'rma'); eq('trima', 'tma'); eq('kama', 'ama')
  })
  test('fuzz MA lists are real MA types', () => { for (const t of [...MA_FUZZ_TYPES, ...MA_FIXED_TYPES]) expect((MA_TYPES as readonly string[]).includes(t)).toBe(true) })
  test('native macross == MSL for every new type (trade counts and wins)', () => {
    const c = noise(900, 11)
    for (const type of MA_FUZZ_TYPES) {
      const def: SetupDef = { parts: [{ id: `x${type}`, family: 'macross', label: type, params: { type, fast: 9, slow: 21 }, mode: 'follow' }], window: 1, expiryBars: 2 }
      const v = verifyWithMsl(c as any, def, 120, 1)
      if (!v.match) console.log('MISMATCH', type, v)
      expect(v.error).toBeUndefined(); expect(v.match).toBe(true)
    }
    for (const type of MA_FIXED_TYPES) {
      const def: SetupDef = { parts: [{ id: `p${type}`, family: 'pricema', label: type, params: { type, len: 4 }, mode: 'follow' }], window: 1, expiryBars: 2 }
      const v = verifyWithMsl(c as any, def, 120, 1); if (!v.match) console.log('MISMATCH', type, v)
      expect(v.error).toBeUndefined(); expect(v.match).toBe(true)
    }
  }, 200000)
  test('ind.ma accepts all 28 names in MSL', () => {
    const c = noise(400)
    for (const t of MA_TYPES) { const r = backtestMslScript(c as any, `call when ohlc(-1).c > ind.ma("${t}", 10)[-1]\nput when ohlc(-1).c < ind.ma("${t}", 10)[-1]\nexpiry = 1`, { expiryBars: 1, warmupBars: 60, runId: `ma:${t}` } as any); expect((r as any).error).toBeUndefined() }
  }, 120000)
})
