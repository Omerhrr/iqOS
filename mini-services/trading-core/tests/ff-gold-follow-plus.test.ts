import { describe, it, expect, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript, setFfReader, setMfbReader } from '../src/analytics/strategylang'

const src = readFileSync(join(import.meta.dir, '..', 'examples', 'ff-gold-follow-plus.msl'), 'utf8')
// an uptrend (SAR below price) or a downtrend (SAR above price); the last close is set by the test, 1 point candles
const mkSer = (lastClose: number, up = true): any => {
  const close = Array.from({ length: 60 }, (_, i) => (i === 59 ? lastClose : up ? 3560 + i * 0.7 : 3640 - i * 0.7))
  const open = close.map((c, i) => (i === 0 ? c : close[i - 1]))
  return { asset: 'XAUUSD', open, high: close.map((c, i) => Math.max(c, open[i]) + 0.3), low: close.map((c, i) => Math.min(c, open[i]) - 0.3), close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }
}
let claims: { sym: string; hold: number }[] = []
type Sig = { dir: 1 | -1; price: number | null; ts: number; nowSec: number } | null
const ff = (sig: Sig, o: { ok?: boolean; dirVal?: 1 | -1 | 0; traders?: number } = {}) => {
  claims = []
  setFfReader({
    ok: () => o.ok ?? true, ageSec: () => 5, sinceSec: () => 5,
    summary: (sym, w) => ({ sym, windowSec: w, opens: o.traders ?? 1, longs: o.dirVal === 1 ? o.traders ?? 1 : 0, shorts: o.dirVal === -1 ? o.traders ?? 1 : 0, net: 0, traders: o.traders ?? 1, closedLong: 0, closedShort: 0, lastTs: 0 }),
    signal: () => sig, claim: (sym, hold) => { claims.push({ sym, hold }) },
  } as any)
}
const mfb = (o: { heat?: number; heatOk?: boolean; longPct?: number } = {}) => setMfbReader({
  ok: () => true, ageSec: () => 3, heatOk: () => o.heatOk ?? true,
  row: () => ({ longPct: o.longPct ?? 50, shortPct: 100 - (o.longPct ?? 50), shortLots: 1, longLots: 1, shortPos: 500, longPos: 500, popularity: 30, tradersPct: 20, avgShort: 1, avgLong: 1, shortPips: 0, longPips: 0, price: 1 }),
  change: () => null, heat: () => ({ price: 3600, frames: { 15: { pct: o.heat ?? 0.05, open: 3600 } } as any }),
})
afterEach(() => { setFfReader(null); setMfbReader(null) })
const run = (lastClose: number, up: boolean, inputs: Record<string, any> = {}, keyPrefix = 'meta:ff-plus|XAUUSD|1m') => {
  const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
  const r: any = evaluateStrategyScript(P.ast, {}, undefined, mkSer(lastClose, up), undefined, undefined, { keyPrefix }, undefined, inputs)
  expect(r.error).toBeUndefined()
  return r
}
const buy = (price = 3600, age = 90): Sig => ({ dir: 1, price, ts: 1000, nowSec: 1000 + age })
const sell = (price = 3600, age = 90): Sig => ({ dir: -1, price, ts: 1000, nowSec: 1000 + age })

describe('ff-gold-follow-plus.msl', () => {
  it('buys: signal buy, close past price by the ATR margin, SAR below, heat agrees; then spends the signal', () => {
    ff(buy()); mfb()
    const r = run(3603, true)
    expect(r.direction).toBe('call')
    expect(r.confidence).toBeGreaterThanOrEqual(60)
    expect(r.confidence).toBeLessThanOrEqual(90)
    expect(claims).toEqual([{ sym: 'XAUUSD', hold: 180 }])
  })
  it('sells in a downtrend (SAR above price)', () => {
    ff(sell()); mfb({ heat: -0.05 })
    expect(run(3597, false).direction).toBe('put')
  })
  it('does NOT trade against the Parabolic SAR even when the candle closed past the price', () => {
    ff(buy(3590)); mfb()
    expect(run(3597, false).direction).toBe('none') // downtrend: SAR above price, although 3597 is past the 3590 signal
    ff(sell(3610)); mfb({ heat: -0.05 })
    expect(run(3603, true).direction).toBe('none') // uptrend: SAR below price, although 3603 is under the 3610 signal
    expect(claims).toEqual([])
  })
  it('the margin is the bigger of the percent and the ATR distance', () => {
    ff(buy(3600)); mfb()
    expect(run(3600.05, true).direction).toBe('none') // inside 0.1 ATR
    ff(buy(3600)); mfb()
    expect(run(3603, true, { marginPct: 0.2 }).direction).toBe('none') // 0.2% of 3600 = 7.2
    ff(buy(3600)); mfb()
    expect(run(3608, true, { marginPct: 0.2 }).direction).toBe('call')
  })
  it('freshCandle: a signal younger than one candle cannot be confirmed by a candle that closed before it', () => {
    ff(buy(3600, 20)); mfb()
    expect(run(3603, true).direction).toBe('none')
    ff(buy(3600, 20)); mfb()
    expect(run(3603, true, { freshCandle: 0 }).direction).toBe('call')
    ff(buy(3600, 130)); mfb()
    expect(run(3603, true, { candleMin: 2 }).direction).toBe('call')
    ff(buy(3600, 100)); mfb()
    expect(run(3603, true, { candleMin: 2 }).direction).toBe('none')
  })
  it('minTraders above 1 asks several traders to agree', () => {
    ff(buy(), { dirVal: 1, traders: 1 }); mfb()
    expect(run(3603, true, { minTraders: 2 }).direction).toBe('none')
    ff(buy(), { dirVal: 1, traders: 3 }); mfb()
    expect(run(3603, true, { minTraders: 2 }).direction).toBe('call')
    ff(buy(), { dirVal: -1, traders: 3 }); mfb()
    expect(run(3603, true, { minTraders: 2 }).direction).toBe('none')
  })
  it('the heat map must agree (and be fresh) unless useMfb is 0', () => {
    ff(buy()); mfb({ heat: -0.05 }); expect(run(3603, true).direction).toBe('none')
    ff(buy()); mfb({ heat: 0.05, heatOk: false }); expect(run(3603, true).direction).toBe('none')
    ff(buy()); mfb({ heat: -0.05 }); expect(run(3603, true, { useMfb: 0 }).direction).toBe('call')
  })
  it('a crowd lopsided against the trade adds confidence', () => {
    ff(buy()); mfb({ longPct: 50 }); const base = run(3603, true).confidence
    ff(buy()); mfb({ longPct: 25 }); expect(run(3603, true).confidence).toBe(base + 5)
  })
  it('stands aside on a stale Forex Factory feed, and the Test button never spends the signal', () => {
    ff(buy(), { ok: false }); mfb(); expect(run(3603, true).direction).toBe('none')
    ff(buy()); mfb(); expect(run(3603, true, {}, 'test|XAUUSD|1m').direction).toBe('call')
    expect(claims).toEqual([])
  })
})
