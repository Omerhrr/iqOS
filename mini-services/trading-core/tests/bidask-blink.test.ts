import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'

const NOW = 1_800_000_000_000
type T = { ts: number; price: number; bid?: number; ask?: number }
const q = (ts: number, bid: number, ask: number): T => ({ ts, price: (bid + ask) / 2, bid, ask }) // IQ: price = the mid
const run = (file: string, ticks: T[], inputs: Record<string, number> = {}) => {
  const P: any = parseStrategyScript(readFileSync(join(import.meta.dir, '..', 'examples', file + '.msl'), 'utf8'))
  expect(P.ok).toBe(true)
  const close = Array.from({ length: 60 }, () => 1.2)
  const ser: any = { asset: 'EURUSD', open: close, high: close, low: close, close, volume: close, time: close.map((_, i) => 1_700_000_000 + i * 60) }
  return evaluateStrategyScript(P.ast, {}, undefined, ser, undefined, { ticks, nowMs: NOW } as any, { keyPrefix: file }, undefined, inputs) as any
}
// quiet baseline: one quote a second for 50 s, bid / ask barely moving
const baseline = (): T[] => Array.from({ length: 50 }, (_, i) => q(NOW - 60_000 + i * 1000, 1.1000 + (i % 2) * 0.00001, 1.1003 + (i % 2) * 0.00001))
// busy last 10 s: 5 quotes a second, the bid is lifted then knocked back, the ask never moves
const busyBuyerNoFollow = (): T[] => Array.from({ length: 50 }, (_, i) => q(NOW - 10_000 + i * 200, i % 2 ? 1.1000 : 1.1001, 1.1003))
// the bid keeps climbing and the mid follows
const busyBuyerFollows = (): T[] => Array.from({ length: 50 }, (_, i) => q(NOW - 10_000 + i * 200, 1.1000 + i * 0.00002, 1.1003))

describe('bid/ask blink strategies (IQ price = mid)', () => {
  it('absorption: bid lifted again and again at a high quote rate without the mid following -> PUT', () => {
    expect(run('bidask-1-absorption', [...baseline(), ...busyBuyerNoFollow()]).direction).toBe('put')
  })
  it('absorption: the same push WITH follow-through is not faded, and a quiet feed gives nothing', () => {
    expect(run('bidask-1-absorption', [...baseline(), ...busyBuyerFollows()]).direction).toBe('none')
    expect(run('bidask-1-absorption', baseline()).direction).toBe('none')
  })
  it('flip: sellers cut the ask for a while, then the bid starts being lifted -> CALL', () => {
    const sellers = Array.from({ length: 25 }, (_, i) => q(NOW - 30_000 + i * 1000, 1.1000, 1.1010 - i * 0.00003))
    const buyers = Array.from({ length: 12 }, (_, i) => q(NOW - 5_000 + i * 400, 1.1000 + i * 0.00002, 1.10025))
    expect(run('bidask-5-aggression-flip', [...sellers, ...buyers]).direction).toBe('call')
    expect(run('bidask-5-aggression-flip', sellers).direction).toBe('none')
  })
  it('exhaustion: buyers moved for 25 s, then the quote rate dries up -> PUT; the same push at full speed -> none', () => {
    const push = Array.from({ length: 50 }, (_, i) => q(NOW - 30_000 + i * 400, 1.1000 + i * 0.00002, 1.1003 + i * 0.00002))
    const quiet = Array.from({ length: 2 }, (_, i) => q(NOW - 5_000 + i * 2500, 1.1010, 1.1013))
    expect(run('bidask-6-divergence', [...push, ...quiet]).direction).toBe('put')
    const fast = Array.from({ length: 60 }, (_, i) => q(NOW - 30_000 + i * 500, 1.1000 + i * 0.00002, 1.1003 + i * 0.00002))
    expect(run('bidask-6-divergence', fast).direction).toBe('none')
  })
})
