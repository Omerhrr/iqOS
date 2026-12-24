import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { moveSide, flowMetric, type QuoteTick } from '../src/analytics/quotes'
import { OtcFootprintService } from '../src/plugins/otcfootprint'

const NOW = 1_800_000_000_000
const P = 0.001
// prices are walked in whole pips from bid 161.960 / ask 161.963; every tick's price is the exact mid, as on IQ
class Tape {
  t: QuoteTick[] = []
  constructor(public ts: number, public b = 161960, public a = 161963) { this.push() }
  push(): void { this.t.push({ ts: this.ts, price: Math.round((this.b + this.a) * 500) / 1e6 * 1, bid: this.b * P, ask: this.a * P }) }
  step(ms: number, db: number, da: number): this { this.ts += ms; this.b += db; this.a += da; this.push(); return this }
}
const mirror = (t: QuoteTick[]): QuoteTick[] => t.map((x) => ({ ts: x.ts, price: 324 - x.price, bid: 324 - (x.ask as number), ask: 324 - (x.bid as number) }))
const shift = (t: QuoteTick[]): QuoteTick[] => { const d = NOW - t[t.length - 1].ts; return t.map((x) => ({ ...x, ts: x.ts + d })) }
const run = (file: string, ticks: QuoteTick[], inputs: Record<string, number> = {}, closes?: number[]) => {
  const S: any = parseStrategyScript(readFileSync(join(import.meta.dir, '..', 'examples', file + '.msl'), 'utf8'))
  expect(S.error).toBeUndefined(); expect(S.ok).toBe(true)
  const close = closes ?? Array.from({ length: 60 }, () => 1.2)
  const ser: any = { asset: 'USDJPY', open: close, high: close, low: close, close, volume: close, time: close.map((_, i) => 1_700_000_000 + i * 60) }
  const r = evaluateStrategyScript(S.ast, {}, undefined, ser, undefined, { ticks, nowMs: NOW } as any, { keyPrefix: file }, undefined, inputs) as any
  expect(r.error).toBeUndefined()
  return r.direction as string
}
/** both directions at once: the mirrored tape must give the opposite answer */
const both = (file: string, ticks: QuoteTick[], want: 'call' | 'put' | 'none', inputs = {}) => {
  expect(run(file, ticks, inputs)).toBe(want)
  expect(run(file, mirror(ticks), inputs)).toBe(want === 'none' ? 'none' : want === 'call' ? 'put' : 'call')
}
// quiet two-sided noise: the broker moves both sides together (neutral)
const noise = (tp: Tape, n: number, ms = 1000) => { for (let i = 0; i < n; i++) { const d = i % 4 < 2 ? 1 : -1; tp.step(ms, d, d) } return tp }

describe('who moved the price', () => {
  const q = (bid: number, ask: number, ts = 1000): QuoteTick => ({ ts, price: (bid + ask) / 2, bid, ask })
  it('four sides + neutral', () => {
    const p = q(100, 104, 0)
    expect(moveSide(p, q(101, 104))).toBe('bought')
    expect(moveSide(p, q(100, 105))).toBe('offersPulled')
    expect(moveSide(p, q(100, 103))).toBe('sold')
    expect(moveSide(p, q(99, 104))).toBe('bidsPulled')
    expect(moveSide(p, q(101, 105))).toBe('neutral')
    expect(moveSide(p, q(101, 104, 60_000))).toBeNull() // feed gap
    expect(moveSide({ ts: 0, price: 100 }, q(101, 104))).toBeNull() // no quote
  })
  it('a quote change behind the same price is not blamed on the next tick', () => {
    // spread went 100/104 -> 98/106 at the same mid; then only the bid rises 98 -> 100: bought
    expect(moveSide({ ts: 0, price: 102, bid: 100, ask: 104, qb: 98, qa: 106 }, q(100, 106))).toBe('bought')
  })
  it('a bid flickering up and down is balanced, not buying', () => {
    const tp = new Tape(0); for (let i = 0; i < 10; i++) tp.step(100, i % 2 ? -1 : 1, 0)
    expect(flowMetric('bought', tp.t)).toBe(5); expect(flowMetric('bidsPulled', tp.t)).toBe(5)
  })
  it('empty and unquoted windows fail closed', () => {
    expect(flowMetric('chase', [])).toBe(0); expect(flowMetric('boughtPoc', [])).toBeNaN()
    expect(flowMetric('vah', [{ ts: 0, price: 1 }, { ts: 1, price: 2 }])).toBeNaN()
  })
})

describe('tick collector', () => {
  const svc = () => { const s: any = new OtcFootprintService(); s.store = {}; return s }
  it('keeps a price that left and came back inside one batch', () => {
    const s = svc(); s.record('X', [{ ts: 1, price: 100 }]); s.record('X', [{ ts: 2, price: 101 }, { ts: 3, price: 100 }, { ts: 4, price: 101 }])
    expect(s.buffers.get('X').map((t: any) => t.price)).toEqual([100, 101, 100, 101])
  })
  it('archives bid / ask incl. the last quote at that price; the newest tick waits for the next one', () => {
    const s = svc(); const saved: any[] = []; s.dbwOf = () => null; s.store = { saveTicks: (r: any[]) => saved.push(...r) }
    s.record('X', [{ ts: 1, price: 102, bid: 100, ask: 104 }, { ts: 2, price: 102, bid: 98, ask: 106 }])
    s.flushTickArchive(); expect(saved.length).toBe(0)
    s.record('X', [{ ts: 3, price: 103, bid: 100, ask: 106 }]); s.flushTickArchive()
    expect(saved).toEqual([{ asset: 'X', ts: 1, price: 102, bid: 100, ask: 104, qb: 98, qa: 106 }])
    s.flushTickArchive(true); expect(saved.length).toBe(2)
  })
})

describe('strategies on the four-way read (IQ price = mid)', () => {
  it('pressure', () => {
    const tp = noise(new Tape(0), 30); for (let i = 0; i < 8; i++) tp.step(500, 1, 0).step(500, 0, 1)
    both('bidask-pressure', shift(tp.t), 'call')
    both('bidask-pressure', shift(noise(new Tape(0), 40).t), 'none')
  })
  it('1 absorption: buyers keep lifting the bid, it keeps being withdrawn, price goes nowhere', () => {
    const tp = noise(new Tape(0), 50); for (let i = 0; i < 25; i++) tp.step(200, 1, 0).step(200, -1, 0)
    both('bidask-1-absorption', shift(tp.t), 'put')
    const up = noise(new Tape(0), 50); for (let i = 0; i < 25; i++) up.step(200, 1, 0).step(200, 0, 1)
    both('bidask-1-absorption', shift(up.t), 'none')
  })
  it('2 confirmation needs the RSI setup and the chase', () => {
    const tp = noise(new Tape(0), 20); for (let i = 0; i < 6; i++) tp.step(500, 1, 0).step(500, 0, 1)
    const down = Array.from({ length: 60 }, (_, i) => 2 - i * 0.001)
    expect(run('bidask-2-blink-confirm', shift(tp.t), {}, down)).toBe('call')
    expect(run('bidask-2-blink-confirm', mirror(shift(tp.t)), {}, down)).toBe('none')
  })
  it('4 squeeze', () => {
    const tp = noise(new Tape(0, 161950, 161960), 16); tp.step(500, 2, 0).step(500, 2, 0).step(500, 2, 0)
    both('bidask-4-spread-squeeze', shift(tp.t), 'call')
  })
  it('5 flip', () => {
    const tp = new Tape(0); for (let i = 0; i < 25; i++) tp.step(500, 0, -1).step(500, -1, 0)
    for (let i = 0; i < 4; i++) tp.step(600, 1, 0).step(600, 0, 1)
    both('bidask-5-aggression-flip', shift(tp.t), 'call')
  })
  it('6 exhaustion: the push then near silence', () => {
    const tp = new Tape(0); for (let i = 0; i < 24; i++) tp.step(500, 1, 0).step(500, 0, 1)
    const t = shift(tp.t).map((x) => ({ ...x, ts: x.ts - 5500 }))
    both('bidask-6-divergence', t, 'put')
    both('bidask-6-divergence', shift(tp.t), 'none')
  })
  // 7: four quiet minutes, a push up, then a failure
  const seven = (opts: { chased: boolean; fail: boolean }) => {
    const tp = noise(new Tape(0), 230)
    for (let i = 0; i < 14; i++) opts.chased ? tp.step(500, 1, 0).step(500, 0, 1) : tp.step(500, 0, 1).step(500, 1, 0)
    // fighting at the top: buyers chase (or sellers just step back), price is knocked back
    for (let i = 0; i < 10; i++) opts.chased ? tp.step(600, 1, 0).step(600, -1, 0) : tp.step(600, 0, 1).step(600, 0, -1)
    if (opts.fail) for (let i = 0; i < 7; i++) tp.step(400, 0, -1).step(400, -1, 0)
    return shift(tp.t)
  }
  it('7 trapped buyers -> PUT, trapped sellers -> CALL', () => both('bidask-7-trapped', seven({ chased: true, fail: true }), 'put'))
  it('7 no trade while the push is still holding', () => both('bidask-7-trapped', seven({ chased: true, fail: false }), 'none'))
  it('7 no trade when the spread blows out', () => {
    const t = seven({ chased: true, fail: true }); const l = t[t.length - 1]
    t[t.length - 1] = { ...l, bid: (l.bid as number) - 0.01, ask: (l.ask as number) + 0.01 }
    both('bidask-7-trapped', t, 'none')
  })
  it('7 no trade when the top was mostly sellers stepping back', () => {
    const tp = noise(new Tape(0), 230)
    for (let i = 0; i < 16; i++) tp.step(500, 1, 0).step(500, 0, 1)
    for (let i = 0; i < 14; i++) tp.step(500, 0, 1).step(500, 0, -1)
    for (let i = 0; i < 6; i++) tp.step(600, 1, 0).step(600, -1, 0)
    for (let i = 0; i < 7; i++) tp.step(400, 0, -1).step(400, -1, 0)
    both('bidask-7-trapped', shift(tp.t), 'none')
    both('bidask-7-trapped', shift(tp.t), 'put', { minShare: 0.05 }) // ...and that share is the only thing that stopped it
  })
  it('quotes missing -> silence everywhere', () => {
    const bare = seven({ chased: true, fail: true }).map((t) => ({ ts: t.ts, price: t.price }))
    for (const f of ['bidask-pressure', 'bidask-1-absorption', 'bidask-4-spread-squeeze', 'bidask-5-aggression-flip', 'bidask-6-divergence', 'bidask-7-trapped']) both(f, bare, 'none')
  })
})
