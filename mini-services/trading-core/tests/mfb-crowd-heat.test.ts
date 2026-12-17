import { describe, it, expect, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript, evaluateStrategyScript, setMfbReader } from '../src/analytics/strategylang'

const src = readFileSync(join(import.meta.dir, '..', 'examples', 'mfb-crowd-heat.msl'), 'utf8')

describe('mfb-crowd-heat.msl', () => {
  afterEach(() => setMfbReader(null))
  const ser = (green: boolean): any => {
    const close = Array.from({ length: 30 }, (_, i) => 1.1 + i / 10000)
    const open = close.map((c) => (green ? c - 0.00005 : c + 0.00005))
    return { asset: 'EURUSD', open, high: close.map((c) => c + 0.0002), low: close.map((c) => c - 0.0002), close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }
  }
  const feed = (o: { longPct: number; pos?: number; heatPct: number; ok?: boolean; heatOk?: boolean }) => setMfbReader({
    ok: () => o.ok ?? true, ageSec: () => 5, heatOk: () => o.heatOk ?? true,
    row: () => ({ longPct: o.longPct, shortPct: 100 - o.longPct, shortLots: 1, longLots: 1, shortPos: (o.pos ?? 5000) / 2, longPos: (o.pos ?? 5000) / 2, popularity: 30, tradersPct: 20, avgShort: 1, avgLong: 1, shortPips: 0, longPips: 0, price: 1.1 }),
    change: () => null,
    heat: () => ({ price: 1.1, frames: { 15: { pct: o.heatPct, open: 1.1 } } as any }),
  })
  const run = (green: boolean, inputs?: Record<string, number>) => {
    const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
    const r: any = evaluateStrategyScript(P.ast, {}, undefined, ser(green), undefined, undefined, undefined, undefined, inputs)
    expect(r.error).toBeUndefined()
    return r
  }
  it('FADE: crowd long + price falling + a red candle = put', () => {
    feed({ longPct: 78, heatPct: -0.05 })
    expect(run(false).direction).toBe('put')
  })
  it('FADE: crowd short + price rising + a green candle = call', () => {
    feed({ longPct: 22, heatPct: 0.05 })
    expect(run(true).direction).toBe('call')
  })
  it('does nothing when the crowd is not lopsided, the move is too small, the candle disagrees or the symbol is thin', () => {
    feed({ longPct: 60, heatPct: -0.05 }); expect(run(false).direction).toBe('none')
    feed({ longPct: 78, heatPct: -0.005 }); expect(run(false).direction).toBe('none')
    feed({ longPct: 78, heatPct: -0.05 }); expect(run(true).direction).toBe('none')
    feed({ longPct: 78, pos: 200, heatPct: -0.05 }); expect(run(false).direction).toBe('none')
  })
  it('FOLLOW mode trades with the crowd', () => {
    feed({ longPct: 78, heatPct: 0.05 })
    expect(run(true, { fadeCrowd: 0 }).direction).toBe('call')
    expect(run(true).direction).toBe('none')
  })
  it('a stale feed stands aside', () => {
    feed({ longPct: 78, heatPct: -0.05, ok: false }); expect(run(false).direction).toBe('none')
    feed({ longPct: 78, heatPct: -0.05, heatOk: false }); expect(run(false).direction).toBe('none')
  })
  it('confidence grows with how lopsided the crowd is, capped', () => {
    feed({ longPct: 78, heatPct: -0.05 }); expect(run(false).confidence).toBe(68)
    feed({ longPct: 99, heatPct: -0.05 }); expect(run(false).confidence).toBe(80)
  })
})
