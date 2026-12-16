import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
const base = readFileSync(join(import.meta.dir, '..', 'examples', 'ms-fib-quarters.msl'), 'utf8')
type In = { swingLen: number; trigger: number; maxLook: number; candleMode: number; rangeSrc: number; legExt: number; mitMode: number; keepMit: number; filterOv: number; ovMode: number; ovSame: number; maxZones: number; history: number }
const DEF: In = { swingLen: 3, trigger: 0, maxLook: 50, candleMode: 1, rangeSrc: 0, legExt: 1, mitMode: 3, keepMit: 0, filterOv: 0, ovMode: 0, ovSame: 0, maxZones: 2, history: 500 }
// independent port straight from the Pine source
function ref(c: any[], I: In) {
  const n = Math.min(c.length, I.history), w = c.slice(c.length - n), O = w.map(x => x.open), H = w.map(x => x.high), L = w.map(x => x.low), C = w.map(x => x.close)
  let hasSH = false, lastSH = 0, lastSHbar = 0, shB = false, hasSL = false, lastSL = 0, lastSLbar = 0, slB = false, bias = 0
  let zones: any[] = []
  const tryAdd = (isBull: boolean, ob: number, top: number, bot: number, j: number) => {
    let add = true
    if (I.filterOv && zones.length) {
      for (let i = zones.length - 1; i >= 0; i--) {
        const e = zones[i], dm = !I.ovSame || e.isBull === isBull
        if (!e.mit && dm && bot <= e.top && top >= e.bot) { if (I.ovMode === 0) zones.splice(i, 1); else { add = false; break } }
      }
    }
    if (add) zones.push({ isBull, ob, conf: j, top, bot, mit: false, mitBar: 0 })
  }
  const opp = (isBull: boolean, lb: number, j: number) => {
    let ch = -1, best = isBull ? 1e18 : -1e18
    for (let i = 1; i <= lb; i++) {
      const b = j - i, isO = isBull ? C[b] < O[b] : C[b] > O[b]
      if (isO) { if (I.candleMode === 0) { ch = i; break } else if (isBull && L[b] < best) { best = L[b]; ch = i } else if (!isBull && H[b] > best) { best = H[b]; ch = i } }
    }
    if (ch === -1) for (let i = 1; i <= lb; i++) { const b = j - i; if (isBull && L[b] < best) { best = L[b]; ch = i } else if (!isBull && H[b] > best) { best = H[b]; ch = i } }
    return ch
  }
  const sw = I.swingLen
  for (let j = 0; j < n; j++) {
    if (j >= 2 * sw) {
      const p = j - sw; let ph = true, pl = true
      for (let q = p - sw; q <= p + sw; q++) { if (q === p) continue; if (q < p) { if (H[q] >= H[p]) ph = false; if (L[q] <= L[p]) pl = false } else { if (H[q] > H[p]) ph = false; if (L[q] < L[p]) pl = false } }
      if (ph) { hasSH = true; lastSH = H[p]; lastSHbar = p; shB = false }
      if (pl) { hasSL = true; lastSL = L[p]; lastSLbar = p; slB = false }
    }
    for (const bull of [true, false]) {
      const brk = bull ? hasSH && !shB && C[j] > lastSH : hasSL && !slB && C[j] < lastSL
      if (!brk) continue
      if (bull) shB = true; else slB = true
      const choch = bull ? bias === -1 : bias === 1; bias = bull ? 1 : -1
      const allow = I.trigger === 2 || (I.trigger === 0 && !choch) || (I.trigger === 1 && choch)
      const lb = Math.min(j - (bull ? lastSHbar : lastSLbar), I.maxLook)
      if (allow && lb >= 1) {
        const off = opp(bull, lb, j)
        if (off > 0) {
          const ob = j - off
          let top = I.rangeSrc === 0 ? H[ob] : Math.max(O[ob], C[ob]), bot = I.rangeSrc === 0 ? L[ob] : Math.min(O[ob], C[ob])
          if (I.legExt) for (let i = 0; i <= lb; i++) { const b = j - i; if (bull) { const v = I.rangeSrc === 0 ? L[b] : Math.min(O[b], C[b]); if (v < bot) bot = v } else { const v = I.rangeSrc === 0 ? H[b] : Math.max(O[b], C[b]); if (v > top) top = v } }
          if (top > bot) tryAdd(bull, ob, top, bot, j)
        }
      }
    }
    while (zones.length > I.maxZones) zones.shift()
    if (I.mitMode > 0) for (let i = zones.length - 1; i >= 0; i--) {
      const z = zones[i]; if (z.mit || j <= z.conf) continue
      const mid = z.bot + (z.top - z.bot) * 0.5
      const hit = I.mitMode === 1 ? (z.isBull ? L[j] <= z.top : H[j] >= z.bot) : I.mitMode === 2 ? (z.isBull ? L[j] <= mid : H[j] >= mid) : (z.isBull ? C[j] < z.bot : C[j] > z.top)
      if (hit) { z.mit = true; z.mitBar = j; if (!I.keepMit) zones.splice(i, 1) }
    }
  }
  return zones.map(z => ({ top: z.top, bot: z.bot, a: n - 1 - z.ob, z: z.mit ? n - 1 - z.mitBar : 0 }))
}
let sd = 11; const rnd = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
const mkc = (N: number) => { const c: any[] = []; let p = 100; for (let i = 0; i < N; i++) { const o = p, cl = o + (rnd() - 0.5) * 1.4 + Math.sin(i / 19) * 0.3; c.push({ time: 1_700_000_040 + i * 60, open: o, close: cl, high: Math.max(o, cl) + rnd() * 0.5, low: Math.min(o, cl) - rnd() * 0.5, volume: 1 }); p = cl } return c }
const variants: Partial<In>[] = [{}, { trigger: 2 }, { trigger: 1 }, { keepMit: 1, maxZones: 6 }, { filterOv: 1, maxZones: 5, trigger: 2 }, { filterOv: 1, ovMode: 1, maxZones: 5, trigger: 2 }, { filterOv: 1, ovSame: 1, maxZones: 8, trigger: 2 }, { mitMode: 1, keepMit: 1, maxZones: 8 }, { mitMode: 2, maxZones: 4, trigger: 2 }, { mitMode: 0, maxZones: 5, trigger: 2 }, { candleMode: 0, rangeSrc: 1, trigger: 2 }, { swingLen: 2, legExt: 0, trigger: 2, maxZones: 5 }, { swingLen: 5, maxLook: 20, trigger: 2 }, { history: 150, trigger: 2 }]
describe('MS Fib Quarters (MSL drawing script) matches an independent port of the Pine logic', () => {
  it('same zones on random walks across 14 input variants', () => {
    let bad = 0
    for (const seed of [1, 2, 3]) {
      const c = mkc(380 + seed * 10); const ser: any = { open: c.map(x => x.open), high: c.map(x => x.high), low: c.map(x => x.low), close: c.map(x => x.close), volume: c.map(x => x.volume), time: c.map(x => x.time) }
      for (const v of variants) {
        const I = { ...DEF, ...v } as In
        let src = base; for (const [k, val] of Object.entries(I)) src = src.replace(new RegExp(`^(input ${k} = )\\d+`, 'm'), `$1${val}`)
        const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
        const r: any = evaluateStrategyScript(P.ast, {}, undefined, ser)
        if (r.error) { console.log('ERR', r.error); bad++; continue }
        const got = (r.draws ?? []).filter((d: any) => d.kind === 'zone').map((d: any) => ({ top: d.top, bot: d.bottom, a: d.b1, z: d.b2 }))
        const exp = ref(c, I)
        const key = (z: any) => `${z.top.toFixed(6)}|${z.bot.toFixed(6)}|${z.a}|${z.z}`
        const same = got.length === exp.length && got.map(key).sort().join() === exp.map(key).sort().join()
        if (!same) { bad++; console.log('MISMATCH seed', seed, JSON.stringify(v), 'got', got.length, 'exp', exp.length) }
      }
    }
    expect(bad).toBe(0)
    
  })
})
