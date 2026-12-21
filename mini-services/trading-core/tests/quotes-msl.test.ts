import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { quoteMetric, spreadPos } from '../src/analytics/quotes'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'

const NOW = 1_800_000_000_000
type T = { ts: number; price: number; bid?: number; ask?: number }
// spread of 0.10 around a mid that drifts; price placed at `pos` inside the spread
const mkTicks = (rows: { pos: number; bid: number; spread?: number }[]): T[] => rows.map((r, i) => { const sp = r.spread ?? 0.1; return { ts: NOW - (rows.length - i) * 500, price: r.bid + r.pos * sp, bid: r.bid, ask: r.bid + sp } })
const bought = mkTicks(Array.from({ length: 12 }, (_, i) => ({ pos: i % 4 === 3 ? 0.5 : 0.9, bid: 1.1 + i * 0.001 }))) // mostly at the ask, bid rising
const sold = mkTicks(Array.from({ length: 12 }, (_, i) => ({ pos: i % 4 === 3 ? 0.5 : 0.1, bid: 1.2 - i * 0.001 }))) // mostly at the bid, bid falling

describe('bid / ask reads', () => {
  it('position inside the spread and the print-side counts', () => {
    expect(spreadPos({ ts: 0, price: 175, bid: 100, ask: 200 })).toBe(0.75) // the vest at 175
    expect(spreadPos({ ts: 0, price: 150, bid: 100, ask: 200 })).toBe(0.5) // the mid
    expect(quoteMetric('askPrints', bought, bought)).toBe(9)
    expect(quoteMetric('bidPrints', bought, bought)).toBe(0)
    expect(quoteMetric('midPrints', bought, bought)).toBe(3)
    expect(quoteMetric('aggression', bought, bought)).toBe(1)
    expect(quoteMetric('aggression', sold, sold)).toBe(-1)
    expect(quoteMetric('pos', bought, bought)).toBeGreaterThan(0.7)
    // a wider zone pulls the mid prints in
    expect(quoteMetric('askPrints', bought, bought, 0.49)).toBe(9) // exact-mid prints stay mid at any zone
  })
  it('bid / ask / mid / spread come from the latest quote; nothing quoted reads 0 and quotesOk 0', () => {
    expect(quoteMetric('bid', bought, [])).toBeCloseTo(1.111, 6)
    expect(quoteMetric('ask', bought, [])).toBeCloseTo(1.211, 6)
    expect(quoteMetric('spread', bought, [])).toBeCloseTo(0.1, 9)
    expect(quoteMetric('mid', bought, [])).toBeCloseTo(1.161, 6)
    const bare: T[] = [{ ts: NOW - 1000, price: 1 }, { ts: NOW - 500, price: 1.1 }]
    expect(quoteMetric('quotesOk', bare, bare)).toBe(0)
    expect(quoteMetric('bid', bare, bare)).toBe(0)
    expect(quoteMetric('aggression', bare, bare)).toBe(0)
    expect(quoteMetric('pos', bare, bare)).toBe(0.5)
    expect(quoteMetric('quotesOk', bought, bought)).toBe(1)
  })
  it('blink: a rising bid is the buyer blinking, a falling ask is the seller blinking', () => {
    expect(quoteMetric('buyerBlinks', bought, bought)).toBe(11)
    expect(quoteMetric('sellerBlinks', bought, bought)).toBe(0)
    expect(quoteMetric('blink', bought, bought)).toBe(1)
    expect(quoteMetric('blink', sold, sold)).toBe(-1)
  })
  it('spread widening is visible', () => {
    const t = mkTicks([...Array.from({ length: 10 }, () => ({ pos: 0.5, bid: 1, spread: 0.1 })), { pos: 0.5, bid: 1, spread: 0.5 }])
    expect(quoteMetric('spreadRatio', t, t)).toBeGreaterThan(2)
  })
})

describe('MSL tick.* bid / ask', () => {
  const run = (src: string, ticks: T[], inputs: Record<string, number> = {}) => {
    const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
    const n = 60
    const close = Array.from({ length: n }, () => 1.2)
    const ser: any = { asset: 'EURUSD', open: close, high: close, low: close, close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_000 + i * 60) }
    return evaluateStrategyScript(P.ast, {}, undefined, ser, undefined, { ticks, nowMs: NOW } as any, { keyPrefix: 'test' }, undefined, inputs) as any
  }
  it('scripts read bid, ask, spread and aggression', () => {
    const r = run('let a = tick.ask()\nlet b = tick.bid()\ncall when tick.aggression(10) > 0.5 and a > b\nexpiry = 1\n', bought)
    expect(r.error).toBeUndefined(); expect(r.direction).toBe('call')
    const r2 = run('call when tick.aggression(10) > 0.5\nput when tick.aggression(10) < -0.5\nexpiry = 1\n', sold)
    expect(r2.direction).toBe('put')
    const r3 = run('call when tick.quotesOk(10) == 1\nexpiry = 1\n', [{ ts: NOW - 500, price: 1 }, { ts: NOW - 300, price: 1.1 }])
    expect(r3.direction).toBe('none')
  })
  it('a bad zone is rejected with a clear message', () => {
    const r = run('call when tick.aggression(10, 0.9) > 0\nexpiry = 1\n', bought)
    expect(String(r.notes ?? r.error ?? '')).toContain('zone')
  })
  it('bidask-pressure.msl trades the side that is pushing and stands aside when the spread blows out', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'examples', 'bidask-pressure.msl'), 'utf8')
    expect(run(src, bought).direction).toBe('call')
    expect(run(src, sold).direction).toBe('put')
    const wide = [...bought.slice(0, -1), { ...bought[bought.length - 1], bid: 1.2, ask: 2.2, price: 2.1 }]
    expect(run(src, wide).direction).toBe('none')
    // price exactly at the mid (no print side): it falls back to the blink side
    const mid = mkTicks(Array.from({ length: 12 }, (_, i) => ({ pos: 0.5, bid: 1.1 + i * 0.001 })))
    expect(run(src, mid).direction).toBe('call')
    expect(run(src, bought.slice(0, 3)).direction).toBe('none') // too few ticks
  })
})

describe('bid/ask starter scripts', () => {
  const files = ['bidask-1-absorption', 'bidask-2-blink-confirm', 'bidask-3-spread-guard', 'bidask-4-spread-squeeze', 'bidask-5-aggression-flip', 'bidask-6-divergence']
  for (const f of files) {
    it(f + ' parses and runs on quoted ticks without error', () => {
      const src = readFileSync(join(import.meta.dir, '..', 'examples', f + '.msl'), 'utf8')
      const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
      const close = Array.from({ length: 80 }, (_, i) => 1.2 + Math.sin(i / 5) * 0.01)
      const ser: any = { asset: 'EURUSD', open: close, high: close, low: close, close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_000 + i * 60) }
      for (const ticks of [bought, sold]) {
        const r: any = evaluateStrategyScript(P.ast, {}, undefined, ser, undefined, { ticks, nowMs: NOW } as any, { keyPrefix: 't' }, undefined, {})
        expect(r.error).toBeUndefined()
      }
    })
  }
  it('absorption: buyers hit the ask but price is flat -> put', () => {
    const flat = mkTicks(Array.from({ length: 12 }, (_, i) => ({ pos: 0.9, bid: i % 2 ? 1.1 : 1.1001 })))
    const src = readFileSync(join(import.meta.dir, '..', 'examples', 'bidask-1-absorption.msl'), 'utf8')
    const P: any = parseStrategyScript(src)
    const close = Array.from({ length: 80 }, () => 1.1)
    const ser: any = { asset: 'EURUSD', open: close, high: close, low: close, close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_000 + i * 60) }
    const r: any = evaluateStrategyScript(P.ast, {}, undefined, ser, undefined, { ticks: flat, nowMs: NOW } as any, { keyPrefix: 't' }, undefined, {})
    expect(r.direction).toBe('put')
  })
})
