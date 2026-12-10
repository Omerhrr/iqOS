import { describe, it, expect } from 'bun:test'
import { generateComponents, ALL_FAMILIES, verifyWithMsl, type SetupDef, type Component } from '../src/analytics/fuzzlab'
import { buildStructuredMsl, canStructure } from '../src/analytics/fuzzlab-msl'
import { listScriptInputs } from '../src/analytics/strategylang'
import { backtestMslScript } from '../src/analytics/mslbacktest'

function series(n: number, seed = 3) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 100; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.6 + Math.sin(i / 18) * 0.12; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.15, low: Math.min(a, c) - r() * 0.15, close: c, volume: 100 + r() * 40 }); p = c } return o }

const comps = generateComponents({ families: ALL_FAMILIES })
const byFamily = (f: string, how?: string) => comps.filter((c) => c.family === f && (!how || c.params.how === how))
const pick = (arr: Component[], n: number) => { const out: Component[] = []; const step = Math.max(1, Math.floor(arr.length / n)); for (let i = 0; i < arr.length && out.length < n; i += step) out.push(arr[i]); return out }

describe('structured MSL export = the native search, family by family', () => {
  const candles = series(900)
  for (const fam of ALL_FAMILIES) {
    const list = pick(byFamily(fam).filter((c) => !(c.family === 'fractal' && c.params.how === 'break')), 5)
    for (const c of list) {
      it(`${fam}: ${c.label}`, () => {
        const def: SetupDef = { parts: [c], window: 1, expiryBars: 2 }
        expect(canStructure(def)).toBe(true)
        const { script } = buildStructuredMsl(def, c.label, 1)
        const li = listScriptInputs(script)
        if (!li.ok) throw new Error(`${li.error}\n${script}`)
        const v = verifyWithMsl(candles, def, 130, 1, script)
        if (v.error || !v.match) console.log('MISMATCH', c.label, v, '\n' + script)
        expect(v.error).toBeUndefined()
        expect(v.mslTrades).toBe(v.nativeTrades)
        expect(v.mslWins).toBe(v.nativeWins)
      })
    }
  }
  it('a 2-part and a 3-part combination with a look-back window, with fade', () => {
    const t = byFamily('rsi')[3], f1 = { ...byFamily('macross')[2], mode: 'fade' as const }, f2 = byFamily('bb', 'reentry')[1]
    for (const def of [{ parts: [t, f1], window: 3, expiryBars: 1 }, { parts: [t, f1, f2], window: 4, expiryBars: 3 }] as SetupDef[]) {
      const { script } = buildStructuredMsl(def, 'combo', 1)
      const v = verifyWithMsl(candles, def, 130, 1, script)
      if (v.error || !v.match) console.log(script, v)
      expect(v.error).toBeUndefined(); expect(v.mslTrades).toBe(v.nativeTrades); expect(v.mslWins).toBe(v.nativeWins)
    }
  })
  it('fractal-break is refused (generic lab parts now have a structured form)', () => {
    expect(canStructure({ parts: [{ ...comps[0], family: 'lab' } as Component], window: 1, expiryBars: 1 })).toBe(true)
    expect(canStructure({ parts: [{ ...comps[0], family: 'fractal', params: { len: 3, how: 'break' } } as Component], window: 1, expiryBars: 1 })).toBe(false)
  })
})

import { runFuzz } from '../src/analytics/fuzzlab'
describe('fuzz report carries the structured script', () => {
  it('top setups get a verified, configurable script with the time filter attached', async () => {
    const res = await runFuzz(series(2600, 11), { families: ['rsi', 'macross', 'bb'], thin: 3, expiryBars: [1, 2], maxCombos: 60, top: 4, verify: true })
    expect(res.ok).toBe(true)
    expect(res.top.length).toBeGreaterThan(0)
    for (const t of res.top) {
      expect(t.structured).toBeTruthy()
      const s = t.structured!
      expect(s.script).toContain('input expiryMin')
      expect(s.script).toContain('expiry = expiryMin')
      expect(s.script).toContain('fzHourOk')
      expect(s.error).toBeUndefined()
      expect(listScriptInputs(s.script).ok).toBe(true)
      expect(backtestMslScript(series(700, 5), s.script, { expiryBars: 1, warmupBars: 150, runId: 'final' }).ok).toBe(true)
      if (s.verified) { if (!s.verified.match) console.log('NOT VERIFIED', t.title, s.verified); expect(s.verified.match).toBe(true) }
    }
  }, 180000)
})
