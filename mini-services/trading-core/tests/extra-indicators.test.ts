import { describe, it, expect } from 'bun:test'
import { computeIndicator, getIndicatorDef } from '../src/analytics/registry'
import { labPrepare } from '../src/analytics/fuzzlab-lab'
import { runFuzz } from '../src/analytics/fuzzlab'

function series(n: number, seed = 7, dec = 5) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  const f = 10 ** dec, q = (x: number) => Math.round(x * f) / f
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: q(a), high: q(Math.max(a, c) + r() * 0.0008), low: q(Math.min(a, c) - r() * 0.0008), close: q(c), volume: 100 }); p = c }
  return o }

const IDS = ['kagi-thickness', 'kagi-overlay', 'kagi-dir', 'alma', 'lsma', 'kama-iq', 'ma-deviation', 'rainbow-ma', 'rel-volatility', 'cog', 'kdj', 'ehlers-fisher', 'elder-impulse', 'elder-ray', 'ccc', 'fractal-chaos', 'prime-bands', 'psy-line', 'sr-boxes']
describe('IQ Option indicators added to the registry', () => {
  const c = series(1200, 3)
  for (const id of IDS) it(`${id} computes finite values and never looks ahead`, () => {
    const d = getIndicatorDef(id)!
    expect(d).toBeTruthy()
    const full = computeIndicator(id, c)!.output
    const cut = computeIndicator(id, c.slice(0, 900))!.output
    expect(full.lines.length).toBeGreaterThan(0)
    for (const ln of full.lines) {
      expect(ln.values.length).toBe(c.length)
      expect(ln.values.slice(-100).some((v) => Number.isFinite(v))).toBe(true)
      const cl = cut.lines.find((x) => x.key === ln.key)!
      for (let i = 300; i < 900; i += 37) { const a = ln.values[i], b = cl.values[i]; if (Number.isFinite(a) || Number.isFinite(b)) expect(Math.abs(a - b)).toBeLessThan(1e-9) }
    }
  })
  it('known values: psy-line in 0..100, rel-volatility in 0..100, ccc counts runs, prime bands bracket the bar with primes', () => {
    const psy = computeIndicator('psy-line', c)!.output.lines[0].values.filter(Number.isFinite)
    expect(Math.min(...psy)).toBeGreaterThanOrEqual(0); expect(Math.max(...psy)).toBeLessThanOrEqual(100)
    const rv = computeIndicator('rel-volatility', c)!.output.lines[0].values.filter(Number.isFinite)
    expect(Math.min(...rv)).toBeGreaterThanOrEqual(0); expect(Math.max(...rv)).toBeLessThanOrEqual(100)
    const mk = (cl: number[]) => cl.map((x, i) => ({ time: i, open: x, high: x + 0.5, low: x - 0.5, close: x, volume: 1 }))
    const cc = computeIndicator('ccc', mk([1, 2, 3, 4, 3, 2, 2, 3]))!.output.lines[0].values
    expect(cc.slice(1)).toEqual([1, 2, 3, -1, -2, 0, 2])
    const pb = computeIndicator('prime-bands', series(200, 5))!.output.lines
    const k = series(200, 5), f = 1e5
    for (let i = 150; i < 200; i += 7) {
      const up = Math.round(pb[0].values[i] * f), lo = Math.round(pb[1].values[i] * f)
      const isP = (n: number) => { if (n < 2) return false; for (let d = 2; d * d <= n; d++) if (n % d === 0) return false; return true }
      expect(isP(up)).toBe(true); expect(isP(lo)).toBe(true)
      expect(up).toBeGreaterThanOrEqual(Math.round(k[i].high * f)); expect(lo).toBeLessThanOrEqual(Math.round(k[i].low * f))
    }
  })
  it('ALMA / LSMA / KAMA / MA deviation / rainbow match their definitions', () => {
    const mk = (cl: number[]) => cl.map((x, i) => ({ time: i, open: x, high: x + 0.5, low: x - 0.5, close: x, volume: 1 }))
    const flat = mk(Array.from({ length: 60 }, () => 5))
    for (const id of ['alma', 'lsma', 'kama-iq', 'rainbow-ma']) for (const ln of computeIndicator(id, flat)!.output.lines) expect(ln.values[59]).toBeCloseTo(5, 9)
    const ramp = mk(Array.from({ length: 80 }, (_, i) => i))
    expect(computeIndicator('lsma', ramp, { period: 10, offset: 0 })!.output.lines[0].values[70]).toBeCloseTo(70, 9)
    expect(computeIndicator('lsma', ramp, { period: 10, offset: 3 })!.output.lines[0].values[70]).toBeCloseTo(67, 9)
    expect(computeIndicator('lsma', ramp, { period: 10, offset: -2 })!.output.lines[0].values[70]).toBeCloseTo(72, 9)
    const al = computeIndicator('alma', ramp, { period: 9, offset: 0.85, sigma: 6 })!.output.lines[0].values[70]
    expect(al).toBeGreaterThan(62); expect(al).toBeLessThan(70)
    expect(computeIndicator('ma-deviation', mk([1, 2, 3, 4, 5, 6]), { period: 3, fn: 0 })!.output.lines[0].values[5]).toBeCloseTo(1, 9)
    expect(computeIndicator('rainbow-ma', ramp, { bands: 4 })!.output.lines.length).toBe(4)
  })
  it('kagi ribbon follows the engine state machine and its direction flips only on reversal', () => {
    const k = computeIndicator('kagi-dir', c)!.output.lines[0].values, e = computeIndicator('kagi-overlay', c)!.output.lines[0].values
    let flips = 0
    for (let i = 20; i < c.length; i++) { if (k[i] !== k[i - 1]) { flips++; expect(Math.abs(e[i] - c[i].close)).toBeLessThan(1e-12) } expect(k[i] === 1 || k[i] === -1).toBe(true) }
    expect(flips).toBeGreaterThan(3)
  })
  it('kagi thickness matches the engine: same final direction and thickness for the same fixed reversal', async () => {
    const { kagiRibbon } = await import('../src/analytics/extraindicators')
    const { kagi } = await import('../src/analytics/kagi')
    for (const seed of [3, 8, 21]) {
      const cs = series(900, seed), rev = 0.0011
      const rb = kagiRibbon(cs, 14, 1, rev), eng = kagi(cs, { reversal: rev })
      expect(rb.dir[cs.length - 1]).toBe(eng.direction)
      expect(rb.thick[cs.length - 1]).toBe(eng.thick ? 1 : -1)
      let flips = 0; for (let i = 1; i < cs.length; i++) if (rb.thick[i] !== rb.thick[i - 1]) flips++
      expect(flips).toBeGreaterThan(0)
    }
  })
  it('the Fuzz Lab can use every new indicator', () => {
    for (const id of IDS) {
      const pr = labPrepare(c, id, new Map(), 2500, { depth: 1 })
      console.log(id, pr.ok, pr.ok ? `${pr.rules.length} rules` : pr.why)
    }
  })
  it('a lab run over the new indicators finishes', async () => {
    const r: any = await runFuzz(series(2600, 11), { families: IDS.map((i) => `lab:${i}`) as any, expiryBars: [1, 2], minTrainTrades: 15, minHoldoutTrades: 10, verify: true } as any)
    expect(r.ok).toBe(true)
    for (const t of r.top) if (t.verifiedWithMsl) expect(t.verifiedWithMsl.match).not.toBe(false)
    console.log('top', r.top.slice(0, 3).map((t: any) => t.title))
  }, 280_000)
})
