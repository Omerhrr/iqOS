import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { pairLead, conditionalEdge, pairSignal } from '../src/analytics/pairlead'

let seed = 11
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const g = () => { let s = 0; for (let i = 0; i < 12; i++) s += rnd(); return s - 6 }
const T0 = 1_700_000_000
const N = 400
const build = (lead: number, noiseOnly = false) => {
  const p = Array.from({ length: N }, () => g() * 0.0005)
  const a = p.map((_, i) => (noiseOnly ? 0 : i ? lead * p[i - 1] : 0) + 0.7 * g() * 0.0005)
  const mk = (r: number[]) => { let c = 100; return r.map((x, i) => { c *= Math.exp(x); return { time: T0 + i * 60, open: c, high: c, low: c, close: c, volume: 1 } }) }
  return { a: mk(a), p: mk(p) }
}
const toCtx = (c: any[]) => ({ time: c.map((x) => x.time), open: c.map((x) => x.open), high: c.map((x) => x.high), low: c.map((x) => x.low), close: c.map((x) => x.close), volume: c.map((x) => x.volume) })

describe('pairlead', () => {
  test('finds partner->self lead at lag 1, stable, with conditional edge > 50%', () => {
    const { a, p } = build(0.6)
    const pl = pairLead(a, p)!
    expect(pl.leader).toBe('partner')
    expect(pl.partnerLead.lag).toBe(1)
    expect(pl.partnerLead.rho).toBeGreaterThan(0.2)
    expect(pl.stable).toBe(true)
    const ce = conditionalEdge(pl, 1, 1.5, 1)
    expect(ce.trades).toBeGreaterThan(20)
    expect(ce.hitRate).toBeGreaterThan(60)
  })
  test('no lead on independent noise', () => {
    const { a, p } = build(0, true)
    expect(pairLead(a, p)!.leader).toBe('none')
  })
  test('pairSignal direction follows rho * trigger', () => {
    const { a, p } = build(0.6)
    const pl = pairLead(a, p)!
    const s = pairSignal(pl, { needStable: false, minTrig: 0, minExp: 0 })
    expect(s.dir).toBe(Math.sign(pl.partnerLead.rho * pl.partnerZ[pl.partnerZ.length - 1]))
  })
  test('too little history -> null', () => { const { a, p } = build(0.6); expect(pairLead(a.slice(0, 50), p.slice(0, 50))).toBeNull() })
})

describe('xp.*', () => {
  const run = (src: string, a: any[], p: any[] | null) => {
    const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error)
    const ctx: any = toCtx(a)
    ctx.partner = (n: string) => (p && n === 'EURUSD' ? toCtx(p) : undefined)
    return evaluateStrategyScript(pr.ast, {} as any, undefined as any, ctx) as any
  }
  test('readers work and fail clearly without partner', () => {
    const { a, p } = build(0.6)
    const r = run('call when xp.leader("EURUSD") == "partner" and xp.lag("EURUSD") == 1 and xp.stable("EURUSD") and xp.hitn("EURUSD", 1.5, 1) > 20 and xp.rho("EURUSD") > 0.2', a, p)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
    expect(run('call when xp.rho("NOPE") > 0', a, p).error).toMatch(/no candle data/)
    expect(run('call when xp.nope("EURUSD") > 0', a, p).error).toMatch(/unknown xp method/)
  })
})
