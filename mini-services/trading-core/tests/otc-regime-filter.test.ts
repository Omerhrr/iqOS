import { describe, it, expect } from 'bun:test'
import { isOtcTicker, inMarketScope, assetIsOtc, otcBase } from '../src/lib/otc'
import { regimeAllows, cleanRegimeWants, cleanRegimeTf, regimeFilterOn } from '../src/lib/regimeFilter'

describe('OTC detection', () => {
  it('knows every spelling', () => {
    for (const t of ['EURUSD-OTC', 'EURUSD_otc', 'EURUSD-otc', 'EURUSD(OTC)', 'EURUSD OTC', 'eurusd-otc', 'EURUSDOTC', 'Gold_OTC', 'EURUSD-OTC-2']) expect(isOtcTicker(t)).toBe(true)
  })
  it('does not call real pairs OTC', () => {
    for (const t of ['EURUSD', 'EURUSD-op', 'BTCUSD', 'AAPL', 'XAUUSD', '', 'GOTCHA1']) expect(isOtcTicker(t)).toBe(false)
    expect(isOtcTicker(undefined)).toBe(false)
  })
  it('scope: real drops every spelling, otc keeps only OTC, all keeps both', () => {
    const real = { ticker: 'EURUSD' }, a = { ticker: 'EURUSD-OTC' }, b = { ticker: 'USDBDT_otc' }, flagged = { ticker: 'WEIRD', otc: true }
    expect([real, a, b, flagged].filter((x) => inMarketScope('real', x)).map((x) => x.ticker)).toEqual(['EURUSD'])
    expect([real, a, b, flagged].filter((x) => inMarketScope('otc', x)).map((x) => x.ticker)).toEqual(['EURUSD-OTC', 'USDBDT_otc', 'WEIRD'])
    expect([real, a, b, flagged].filter((x) => inMarketScope('all', x)).length).toBe(4)
    expect(assetIsOtc({ ticker: 'X', otc: false })).toBe(false)
  })
  it('an old suffix-only flag cannot hide an OTC spelling', () => { expect(inMarketScope('real', { ticker: 'EURUSD_otc', otc: false })).toBe(false) })
  it('otcBase', () => { expect(otcBase('EURUSD_otc')).toBe('EURUSD'); expect(otcBase('EURUSD-OTC')).toBe('EURUSD'); expect(otcBase('EURUSD(OTC)')).toBe('EURUSD'); expect(otcBase('EURUSD')).toBe('EURUSD') })
})

describe('regime filter', () => {
  const reader = { regimeOf: (a: string, tf: string) => ({ UP: 'trend-up', DN: 'trend-down', RG: 'ranging', NZ: 'noise' } as any)[a.split(':')[0]] ?? null }
  const r2 = { regimeOf: (a: string, tf: string) => (tf === '5m' ? ('trend-up' as const) : ('ranging' as const)) }
  it('off = everything passes (even unknown pairs, no reader)', () => {
    expect(regimeAllows(undefined, 'UP', {}, '1m')).toBe(true)
    expect(regimeAllows(reader, 'ZZ', { regimeFilter: [] }, '1m')).toBe(true)
    expect(regimeFilterOn({})).toBe(false)
  })
  it('on = only wanted regimes; noise and unknown fail closed', () => {
    const cfg = { regimeFilter: ['up' as const] }
    expect(regimeAllows(reader, 'UP', cfg, '1m')).toBe(true)
    expect(regimeAllows(reader, 'DN', cfg, '1m')).toBe(false)
    expect(regimeAllows(reader, 'RG', cfg, '1m')).toBe(false)
    expect(regimeAllows(reader, 'NZ', cfg, '1m')).toBe(false)
    expect(regimeAllows(reader, 'ZZ', cfg, '1m')).toBe(false)
    expect(regimeAllows(undefined, 'UP', cfg, '1m')).toBe(false)
  })
  it('several regimes at once', () => {
    const cfg = { regimeFilter: ['up' as const, 'range' as const] }
    expect([ 'UP', 'DN', 'RG', 'NZ' ].filter((a) => regimeAllows(reader, a, cfg, '1m'))).toEqual(['UP', 'RG'])
  })
  it('reads the chosen timeframe, else the trader own', () => {
    expect(regimeAllows(r2, 'X', { regimeFilter: ['up'] }, '1m')).toBe(false)
    expect(regimeAllows(r2, 'X', { regimeFilter: ['up'], regimeTf: '5m' }, '1m')).toBe(true)
    expect(regimeAllows(r2, 'X', { regimeFilter: ['up'] }, '5m')).toBe(true)
  })
  it('cleaning', () => {
    expect(cleanRegimeWants(['range', 'up', 'junk', 'up'])).toEqual(['up', 'range'])
    expect(cleanRegimeWants([])).toBeUndefined(); expect(cleanRegimeWants('up')).toBeUndefined()
    expect(cleanRegimeTf('5m')).toBe('5m'); expect(cleanRegimeTf('9x')).toBeUndefined(); expect(cleanRegimeTf('')).toBeUndefined()
  })
})

import { isReversing } from '../src/analytics/regimescan'
describe('reversing', () => {
  const mk = (cl: number[]) => cl.map((c, i) => ({ time: i * 60, open: c, high: c + 0.1, low: c - 0.1, close: c, vol: 1 }) as any)
  it('detects a turn after a clean leg, not a continuing trend', () => {
    const up = Array.from({ length: 29 }, (_, i) => 100 + i), down = Array.from({ length: 12 }, (_, i) => 128 - (i + 1) * 1.5)
    const pad = Array.from({ length: 20 }, () => 100)
    expect(isReversing(mk([...pad, ...up, ...down]))).toBe(true)
    expect(isReversing(mk([...pad, ...up, ...Array.from({ length: 12 }, (_, i) => 129 + i)]))).toBe(false)
  })
  it('filter passes a reversing pair via reversingOf', () => {
    const r = { regimeOf: () => 'noise' as const, reversingOf: () => true }
    expect(regimeAllows(r, 'X', { regimeFilter: ['reverse'] }, '1m')).toBe(true)
    expect(regimeAllows(r, 'X', { regimeFilter: ['up'] }, '1m')).toBe(false)
  })
})

import { setExtraOtc, listExtraOtc } from '../src/lib/otc'
describe('operator OTC list', () => {
  it('a listed ticker with no OTC in its name is OTC everywhere', () => {
    expect(isOtcTicker('USDBDT')).toBe(true)
    expect(inMarketScope('real', { ticker: 'HBARUSD' })).toBe(false)
    expect(inMarketScope('real', { ticker: 'EURUSD' })).toBe(true)
    setExtraOtc(['FOOBAR'], ['USDBDT'])
    expect(isOtcTicker('foobar')).toBe(true); expect(isOtcTicker('USDBDT')).toBe(false)
    setExtraOtc(['USDBDT'], ['FOOBAR']); expect(listExtraOtc()).toContain('USDBDT')
  })
})

import { setOtcMarks, getOtcMark } from '../src/lib/otc'
describe('OTC map marks', () => {
  it('a mark beats the name rule and the instrument flag; auto clears it', () => {
    setOtcMarks(['QQQ-OTC'], 'real')
    expect(isOtcTicker('QQQ-OTC')).toBe(false)
    expect(inMarketScope('real', { ticker: 'QQQ-OTC', otc: true })).toBe(true)
    setOtcMarks(['QQQ-OTC'], null)
    expect(isOtcTicker('QQQ-OTC')).toBe(true)
    setOtcMarks(['ZZZZ'], 'otc'); expect(getOtcMark('zzzz')).toBe('otc'); expect(inMarketScope('real', { ticker: 'ZZZZ' })).toBe(false)
    setOtcMarks(['ZZZZ'], null)
  })
})

import { staleFeedReason } from '../src/analytics/traderguard'
describe('stale feeds stay out of the pool', () => {
  it('a pair whose newest candle is hours old is reported stale', () => {
    const now = 1_000_000
    const mk = (age: number) => ({ getCandlesDeep: () => [{ time: now - age }] })
    expect(staleFeedReason(mk(23174) as any, 'HCA', '1m', now)).toContain('stale feed')
    expect(staleFeedReason(mk(30) as any, 'EURUSD', '1m', now)).toBeNull()
  })
})
