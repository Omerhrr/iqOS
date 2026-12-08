import { describe, it, expect } from 'bun:test'
import { runFuzz, verifyWithMsl, ALL_FAMILIES, generateComponents, mkCtx, computeDir, exportMsl } from '../src/analytics/fuzzlab'
import { buildStructuredMsl } from '../src/analytics/fuzzlab-msl'
import { chartGrid, chartDirs, trUnit } from '../src/analytics/fuzzlab-chart'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c }
  return o }

describe('Fuzz Lab chart-type family', () => {
  it('is on by default and skipped without a scale', () => {
    expect(ALL_FAMILIES).toContain('chart')
    expect(generateComponents({ families: ['chart'] }).length).toBe(0)
    expect(generateComponents({ families: ['chart'], unit: 0.001 }).length).toBeGreaterThan(100)
  })
  it('every chart kind: flat script and structured script reproduce the native trades exactly', () => {
    const c = series(1800), cx = mkCtx(c), u = trUnit(c)
    const comps = generateComponents({ families: ['chart'], unit: u }).filter((x) => x.mode === 'follow')
    const kinds = new Set<string>()
    for (const comp of comps) {
      const key = `${comp.params.kind}|${comp.params.n}`
      if (kinds.has(key)) continue
      kinds.add(key)
      const def = { parts: [comp], window: 1, expiryBars: 2 }
      const flat = verifyWithMsl(c, def, 120, 1)
      expect(flat.error).toBeUndefined()
      if (!flat.match) console.log('FLAT MISMATCH', comp.label, flat)
      expect(flat.match).toBe(true)
      const st = verifyWithMsl(c, def, 120, 1, buildStructuredMsl(def, comp.label, 1).script)
      if (!st.match) console.log('STRUCT MISMATCH', comp.label, st)
      expect(st.match).toBe(true)
    }
    expect([...kinds].map((k) => k.split('|')[0]).filter((v, i, a) => a.indexOf(v) === i).sort()).toEqual(['ha', 'kagi', 'linebreak', 'pf', 'range', 'renko'])
    void exportMsl; void computeDir; void cx
  }, 240000)
  it('no look-ahead: cutting the history never changes an earlier signal', () => {
    const c = series(1500), u = trUnit(c)
    for (const g of chartGrid(u)) {
      const full = chartDirs(c, g.kind, g.params, 0)
      const cut = chartDirs(c.slice(0, 1000), g.kind, g.params, 0)
      for (let i = 0; i < 1000; i++) if (full[i] !== cut[i]) throw new Error(`${g.label}: bar ${i} differs (${full[i]} vs ${cut[i]})`)
    }
  })
  it('a mixed run (indicators + charts) only ever uses a chart as the trigger and every script verifies', async () => {
    const r = await runFuzz(series(2600), { families: ['chart', 'rsi', 'roc'], expiryBars: [1, 3], payout: 0.85, barMinutes: 1, top: 8, verify: true, comboFrom: 12, maxCombos: 150 } as any)
    expect(r.ok).toBe(true)
    for (const t of r.top) {
      t.parts.slice(1).forEach((p: any) => expect(p.family ?? p.label).not.toMatch(/chart|Renko|Kagi|P&F|Heikin|Line Break|Range bars/i))
      if (t.structured?.verified) expect(t.structured.verified.match).toBe(true)
    }
  }, 240000)
  it('chartKinds filters the grid to the picked kinds', () => {
    const all = generateComponents({ families: ['chart'], unit: 0.001 })
    const two = generateComponents({ families: ['chart'], unit: 0.001, chartKinds: ['renko', 'kagi'] })
    expect(two.length).toBeGreaterThan(0)
    expect(two.length).toBeLessThan(all.length)
    expect(new Set(two.map((x) => x.params.kind))).toEqual(new Set(['renko', 'kagi']))
  })
})

describe('Fuzz Lab search mode / combo trigger', () => {
  const c = series(1800)
  const fams = ['rsi', 'bb', 'macd', 'ema'] as any
  it('singles only runs no combinations; combos only ranks only combinations; trigger restricts the first part', async () => {
    const s = await runFuzz(c, { barMinutes: 1, expiryBars: [2], payout: 0.85, families: fams, searchMode: 'singles', verify: false } as any)
    expect(s.combos).toBe(0)
    const k = await runFuzz(c, { barMinutes: 1, expiryBars: [2], payout: 0.85, families: fams, searchMode: 'combos', verify: false } as any)
    if (k.ok) { expect(k.combos).toBeGreaterThan(0); for (const t of k.top) expect(t.parts.length).toBeGreaterThan(1) }
    const t = await runFuzz(c, { barMinutes: 1, expiryBars: [2], payout: 0.85, families: fams, triggerFamilies: ['rsi'], verify: false } as any)
    if (t.ok) for (const x of t.top) if (x.parts.length > 1) expect(x.parts[0].family).toBe('rsi')
  })
})
