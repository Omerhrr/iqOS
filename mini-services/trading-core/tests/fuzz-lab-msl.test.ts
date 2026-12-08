import { describe, it, expect } from 'bun:test'
import { runFuzz, verifyWithMsl, generateComponents, mkCtx, computeDir, exportMsl, labCatalog } from '../src/analytics/fuzzlab'
import { buildStructuredMsl } from '../src/analytics/fuzzlab-msl'
import { labPrepare } from '../src/analytics/fuzzlab-lab'
import { getIndicatorDef } from '../src/analytics/registry'
import { setBuiltinIndicatorResolver } from '../src/analytics/strategylang'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 + (i % 7) }); p = c }
  return o }

// the kernel installs this resolver in plugins/mslcustom.ts; the test mirrors it (same compute, same marker -> 1/0 reading)
setBuiltinIndicatorResolver((id, params, s) => {
  const def = getIndicatorDef(id)
  if (!def) return undefined
  const p: Record<string, number> = {}
  def.params.forEach((pd, i) => { p[pd.key] = Number.isFinite(params[i]) ? params[i] : pd.default })
  const L = s.close.length
  const cs = s.close.map((c, i) => ({ time: s.time ? s.time[i] : i, open: s.open[i], high: s.high[i], low: s.low[i], close: c, volume: s.volume[i] })) as any
  const out = def.compute(cs, p)
  let markUp: number[] | undefined, markDown: number[] | undefined
  if (out.markers?.some((m: any) => m.shape === 'arrowUp' || m.shape === 'arrowDown') && s.time) {
    const at = new Map<number, number>(); for (let i = 0; i < L; i++) at.set(s.time[i], i)
    markUp = new Array(L).fill(0); markDown = new Array(L).fill(0)
    for (const m of out.markers) { const i = at.get(m.time); if (i === undefined) continue
      if (m.shape === 'arrowUp' || (m.position === 'belowBar' && m.shape !== 'arrowDown')) markUp[i] = 1
      else if (m.shape === 'arrowDown' || m.position === 'aboveBar') markDown[i] = 1 }
  }
  return { lines: out.lines.map((l: any) => ({ key: l.key, values: l.values.slice(0, L) })), ...(out.hist ? { hist: out.hist.values.slice(0, L) } : {}), ...(markUp ? { markUp, markDown } : {}) }
})

describe('generic Indicator Lab parts have a real MSL form', () => {
  it('every usable lab indicator x rule: flat and structured scripts reproduce the native trades', async () => {
    const c = series(1500)
    const ids = labCatalog().map((x) => x.id.slice(4))
    const cache = new Map<string, any>()
    let checked = 0, bad: string[] = []
    const seenRule = new Set<string>()
    for (const id of ids) {
      const pr = labPrepare(c, id, cache)
      if (!pr.ok) continue
      for (const r of pr.rules) {
        if (seenRule.has(r.rule) && seenRule.size >= 6 && checked > 30) continue
        seenRule.add(r.rule)
        const params = { ind: id, vp: JSON.stringify(pr.variants[0]), rule: r.rule, rp: JSON.stringify(r.params) }
        const comp = { id: `lab|${JSON.stringify(params)}|follow`, family: 'lab', label: `${pr.name}: ${r.label}`, params, mode: 'follow' } as any
        const def = { parts: [comp], window: 1, expiryBars: 2 }
        const flat = verifyWithMsl(c, def, 120, 1)
        const st = verifyWithMsl(c, def, 120, 1, buildStructuredMsl(def, comp.label, 1).script)
        checked++
        if (flat.error || !flat.match || st.error || !st.match) bad.push(`${id}/${r.rule}: flat ${flat.nativeTrades}/${flat.mslTrades} ${flat.error ?? ''} struct ${st.mslTrades} ${st.error ?? ''}`)
        if (checked >= 60) break
      }
      if (checked >= 60) break
    }
    console.log('lab MSL checked', checked, 'bad', bad.length, bad.slice(0, 8))
    expect(checked).toBeGreaterThan(5)
    expect(bad).toEqual([])
  }, 240_000)
})

describe('the reported case: Gann HiLo + fractal + VHF, all fade', () => {
  it('a 3-part setup with lab parts gets a script that reproduces the native trades', () => {
    const c = series(1800, 11)
    const cache = new Map<string, any>()
    const mk = (id: string, ruleMatch: RegExp) => {
      const pr = labPrepare(c, id, cache)
      expect(pr.ok).toBe(true)
      const r = pr.rules.find((x) => ruleMatch.test(x.label)) ?? pr.rules[0]
      const params = { ind: id, vp: JSON.stringify(pr.variants[0]), rule: r.rule, rp: JSON.stringify(r.params) }
      return { id: `lab|${JSON.stringify(params)}|fade`, family: 'lab', label: `${pr.name}: ${r.label} (fade)`, params, mode: 'fade' } as any
    }
    const fractal = { id: 'fractal|3|reversal|fade', family: 'fractal', label: 'Fractal 3 reversal (fade)', params: { len: 3, how: 'reversal' }, mode: 'fade' } as any
    const def = { parts: [mk('gann-hilo', /price crosses/), fractal, mk('vhf', /turns/)], window: 3, expiryBars: 3 }
    const msl = exportMsl(def, 'combo', 1)
    expect(msl).toContain('ind.builtin("gann-hilo"')
    expect(msl).not.toContain('no auto-generated')
    const flat = verifyWithMsl(c, def, 120, 1)
    const st = verifyWithMsl(c, def, 120, 1, buildStructuredMsl(def, 'combo', 1).script)
    expect(flat.error).toBeUndefined(); expect(st.error).toBeUndefined()
    expect(flat.match).toBe(true); expect(st.match).toBe(true); expect(flat.nativeTrades).toBeGreaterThan(0); expect(st.mslTrades).toBe(flat.nativeTrades)
  }, 120_000)
})

describe('number text', () => {
  it('fmtN never writes exponent notation and keeps full precision', async () => {
    const { fmtN } = await import('../src/analytics/fuzzlab-lab')
    expect(fmtN(1e-7)).toBe('0.0000001')
    expect(fmtN(12)).toBe('12')
    expect(Number(fmtN(0.1234567891234))).toBe(0.1234567891234)
    expect(fmtN(1.5e-9)).not.toMatch(/e/i)
  })
})
