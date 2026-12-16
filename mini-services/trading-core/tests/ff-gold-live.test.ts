import { describe, it, expect, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript, setFfReader } from '../src/analytics/strategylang'
import type { FfSummary } from '../src/analytics/fftrades'

const src = readFileSync(join(import.meta.dir, '..', 'examples', 'ff-gold-live.msl'), 'utf8')
const N = 60
const close = Array.from({ length: N }, (_, i) => 3600 + Math.sin(i / 4) * 2)
const ser: any = { asset: 'XAUUSD', open: close.map((c) => c - 0.3), high: close.map((c) => c + 1), low: close.map((c) => c - 1), close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }

const reader = (over: Partial<FfSummary>, ok = true) => setFfReader({
  ok: () => ok, ageSec: () => 10, sinceSec: () => 20,
  summary: (sym, w) => ({ sym, windowSec: w, opens: 4, longs: 4, shorts: 0, net: 4, traders: 4, closedLong: 0, closedShort: 0, lastTs: 0, ...over }),
})
const liveBar = (o: number, c: number) => ({ __mslBar: true as const, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c, v: 10, body: Math.abs(c - o), range: Math.abs(c - o) + 0.4, upper_wick: 0.2, lower_wick: 0.2 })
const ticks = (dir: number) => Array.from({ length: 20 }, (_, i) => ({ ts: Date.now() - 8000 + i * 400, price: 3600 + dir * i * 0.05 }))
const run = (bar: any, tk: any[], inputs: Record<string, any> = {}) => {
  const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
  return evaluateStrategyScript(P.ast, {}, undefined, ser, undefined, { bar, ticks: tk, nowMs: Date.now() }, undefined, undefined, inputs) as any
}
afterEach(() => setFfReader(null))

describe('ff-gold-live.msl', () => {
  it('buys only once the live candle and ticks follow a buy flow', () => {
    reader({})
    expect(run(liveBar(3600, 3602), ticks(1)).direction).toBe('call')
    // flow says buy but the candle has not moved yet / moved against it
    expect(run(liveBar(3600, 3600.05), ticks(1)).direction).toBe('none')
    expect(run(liveBar(3600, 3597), ticks(-1)).direction).toBe('none')
    // candle follows but ticks disagree
    expect(run(liveBar(3600, 3602), ticks(-1)).direction).toBe('none')
    // ...unless the tick check is switched off
    expect(run(liveBar(3600, 3602), ticks(-1), { useTicks: 0 }).direction).toBe('call')
  })
  it('sells on a sell flow with a falling live candle', () => {
    reader({ longs: 0, shorts: 4, net: -4 })
    const r = run(liveBar(3600, 3597.5), ticks(-1))
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('put')
    expect(r.expiryMin).toBe(3)
    expect(r.confidence).toBeGreaterThan(60)
  })
  it('does nothing when the flow is split, thin or the feed is stale', () => {
    reader({ longs: 2, shorts: 2, net: 0, opens: 4 })
    expect(run(liveBar(3600, 3602), ticks(1)).direction).toBe('none')
    reader({ opens: 1, longs: 1, shorts: 0, net: 1, traders: 1 })
    expect(run(liveBar(3600, 3602), ticks(1)).direction).toBe('none')
    reader({}, false)
    expect(run(liveBar(3600, 3602), ticks(1)).direction).toBe('none')
  })
})
