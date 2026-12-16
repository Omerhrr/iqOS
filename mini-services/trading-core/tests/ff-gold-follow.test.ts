import { describe, it, expect, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript, setFfReader } from '../src/analytics/strategylang'

const src = readFileSync(join(import.meta.dir, '..', 'examples', 'ff-gold-follow.msl'), 'utf8')
const mkSer = (lastClose: number): any => {
  const close = Array.from({ length: 60 }, (_, i) => (i === 59 ? lastClose : 3600 + Math.sin(i / 5)))
  return { asset: 'XAUUSD', open: close, high: close.map((c) => c + 1), low: close.map((c) => c - 1), close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }
}
let claims: { sym: string; hold: number }[] = []
const reader = (sig: { dir: 1 | -1; price: number | null; ts: number; nowSec: number } | null, ok = true) => {
  claims = []
  setFfReader({ ok: () => ok, ageSec: () => 5, sinceSec: () => 5, summary: (sym, w) => ({ sym, windowSec: w, opens: 0, longs: 0, shorts: 0, net: 0, traders: 0, closedLong: 0, closedShort: 0, lastTs: 0 }), signal: () => sig, claim: (sym, hold) => { claims.push({ sym, hold }) } })
}
const run = (lastClose: number, inputs: Record<string, any> = {}, keyPrefix = 'meta:ff-gold-follow|XAUUSD|1m') => {
  const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
  return evaluateStrategyScript(P.ast, {}, undefined, mkSer(lastClose), undefined, undefined, { keyPrefix }, undefined, inputs) as any
}
afterEach(() => setFfReader(null))
const buy = { dir: 1 as const, price: 3600, ts: 1000, nowSec: 1060 }
const sell = { dir: -1 as const, price: 3600, ts: 1000, nowSec: 1060 }

describe('ff-gold-follow.msl', () => {
  it('buys when a candle closes ABOVE the signal price, and spends the signal', () => {
    reader(buy)
    const r = run(3601)
    expect(r.expiryMin).toBe(3)
    expect(r.error).toBeUndefined()
    expect(r.direction).toBe('call')
    expect(r.expiryMin).toBe(3)
    expect(claims).toEqual([{ sym: 'XAUUSD', hold: 180 }])
  })
  it('waits (no trade, no claim) while the close is not past the price', () => {
    reader(buy)
    expect(run(3599).direction).toBe('none'); expect(run(3600).direction).toBe('none')
    expect(claims).toEqual([])
  })
  it('sells on a close BELOW a sell signal; the percent margin asks for more distance', () => {
    reader(sell)
    expect(run(3599).direction).toBe('put')
    // 0.03% of 3600 = 1.08
    reader(sell); expect(run(3599.2, { marginPct: 0.03 }).direction).toBe('none')
    reader(sell); expect(run(3598.5, { marginPct: 0.03 }).direction).toBe('put')
    reader(buy); expect(run(3600.9, { marginPct: 0.03 }).direction).toBe('none')
    reader(buy); expect(run(3601.5, { marginPct: 0.03 }).direction).toBe('call')
  })
  it('does nothing with no signal, a stale feed, or a missing price', () => {
    reader(null); expect(run(3700).direction).toBe('none')
    reader(buy, false); expect(run(3700).direction).toBe('none')
    reader({ ...buy, price: null }); expect(run(3700).direction).toBe('none')
    expect(claims).toEqual([])
  })
  it('a Test-button preview never spends the live signal', () => {
    reader(buy)
    expect(run(3601, {}, 'test|XAUUSD|1m').direction).toBe('call')
    expect(claims).toEqual([])
  })
})
