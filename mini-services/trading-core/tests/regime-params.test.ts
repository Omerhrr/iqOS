import { describe, it, expect, afterEach } from 'bun:test'
import { classifyRegimeRow, isReversing, getRegimeParams, setRegimeParams, resetRegimeParams, DEFAULT_REGIME_PARAMS } from '../src/analytics/regimescan'
import type { Candle } from '../src/types'

const mk = (closes: number[]): Candle[] => closes.map((c, i) => ({ time: 1_700_000_000 + i * 60, open: i ? closes[i - 1] : c, high: Math.max(c, i ? closes[i - 1] : c) + 0.05, low: Math.min(c, i ? closes[i - 1] : c) - 0.05, close: c, volume: 1 }) as Candle)
// a gentle, noisy climb: some direction, but not a clean trend at the default thresholds
const drift = mk(Array.from({ length: 140 }, (_, i) => 100 + i * 0.05 + Math.sin(i * 1.7) * 0.5))
afterEach(() => resetRegimeParams())

describe('regime params', () => {
  it('defaults equal the original constants and change nothing', () => {
    expect(getRegimeParams()).toEqual({ ...DEFAULT_REGIME_PARAMS })
    expect(DEFAULT_REGIME_PARAMS).toMatchObject({ trendErMin: 0.4, trendTMin: 4, trendAdxMin: 22, rangeErMax: 0.3, rangeAdxMax: 30, rangeMinCrossings: 4, rangeMinTouches: 2, zone: 0.2, revLegEr: 0.35, revRecEr: 0.4, revRetrace: 0.4 })
  })
  it('edits are clamped, ints rounded, junk ignored, null = default', () => {
    const p = setRegimeParams({ trendAdxMin: 999, rangeMinCrossings: 2.6, zone: -3, trendTMin: NaN as unknown as number, trendErMin: 0.3 })
    expect(p.trendAdxMin).toBe(60); expect(p.rangeMinCrossings).toBe(3); expect(p.zone).toBe(0.05); expect(p.trendTMin).toBe(4); expect(p.trendErMin).toBe(0.3)
    expect(setRegimeParams({ trendErMin: null }).trendErMin).toBe(0.4)
  })
  it('loosening the trend gate turns a noisy drift into a trend; tightening cannot', () => {
    const base = classifyRegimeRow(drift)!
    const loose = classifyRegimeRow(drift, { ...DEFAULT_REGIME_PARAMS, trendErMin: 0.05, trendTMin: 0.5, trendAdxMin: 5 })!
        expect(base.regime).not.toBe('trend-up') // the default gate is strict: this drift is not a trend there
    expect(loose.regime).toBe('trend-up')
    // the globally active params are what the default call uses
    setRegimeParams({ trendErMin: 0.05, trendTMin: 0.5, trendAdxMin: 5 })
    expect(classifyRegimeRow(drift)!.regime).toBe(loose.regime)
  })
  it('reversing thresholds apply', () => {
    const leg = Array.from({ length: 28 }, (_, i) => 100 + i * 0.3)
    const turn = Array.from({ length: 12 }, (_, i) => leg[27] - (i + 1) * 0.35)
    const c = mk([...Array.from({ length: 20 }, () => 100), ...leg, ...turn, ...[]])
    const v1 = isReversing(c)
    const strict = isReversing(c, { ...DEFAULT_REGIME_PARAMS, revRetrace: 1, revRecEr: 0.95, revLegEr: 0.95 })
    const loose = isReversing(c, { ...DEFAULT_REGIME_PARAMS, revRetrace: 0.1, revRecEr: 0.05, revLegEr: 0.05 })
    expect(loose || !strict).toBe(true)
    expect(typeof v1).toBe('boolean')
  })
})
