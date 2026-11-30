import { describe, expect, test } from 'bun:test'
import { cleanTimeFilter, passesTimeFilter, sessionOf, timeParts, timeStats, timeFilterActive } from '../src/strategies/timeslice'
// 2024-01-01 is a Monday. 09:30 UTC:
const mon0930 = Date.UTC(2024, 0, 1, 9, 30) / 1000
const sat2300 = Date.UTC(2024, 0, 6, 23, 0) / 1000
describe('timeslice', () => {
  test('time parts and sessions follow the shifted clock', () => {
    expect(timeParts(mon0930)).toEqual({ hour: 9, dow: 1 })
    expect(timeParts(mon0930, 3)).toEqual({ hour: 12, dow: 1 })
    expect(timeParts(sat2300, 2)).toEqual({ hour: 1, dow: 0 }) // crosses midnight into Sunday
    expect([0, 6, 7, 11, 12, 15, 16, 20, 21, 23].map(sessionOf)).toEqual(['asia', 'asia', 'london', 'london', 'overlap', 'overlap', 'newyork', 'newyork', 'late', 'late'])
  })
  test('filters: days, sessions, hour window (with wrap) and combinations', () => {
    expect(passesTimeFilter(mon0930, undefined)).toBe(true)
    expect(passesTimeFilter(mon0930, { days: [1] })).toBe(true)
    expect(passesTimeFilter(mon0930, { days: [2, 3] })).toBe(false)
    expect(passesTimeFilter(mon0930, { sessions: ['london'] })).toBe(true)
    expect(passesTimeFilter(mon0930, { sessions: ['asia', 'newyork'] })).toBe(false)
    expect(passesTimeFilter(mon0930, { hourFrom: 9, hourTo: 9 })).toBe(true)
    expect(passesTimeFilter(mon0930, { hourFrom: 10, hourTo: 12 })).toBe(false)
    expect(passesTimeFilter(sat2300, { hourFrom: 22, hourTo: 3 })).toBe(true) // wraps midnight
    expect(passesTimeFilter(mon0930, { hourFrom: 22, hourTo: 3 })).toBe(false)
    expect(passesTimeFilter(mon0930, { days: [1], sessions: ['london'], hourFrom: 8, hourTo: 10 })).toBe(true)
    expect(passesTimeFilter(mon0930, { days: [1], sessions: ['asia'] })).toBe(false)
    expect(passesTimeFilter(mon0930, { hourFrom: 9, hourTo: 9, utcOffsetHours: 1 })).toBe(false) // 10:30 on the user's clock
  })
  test('cleanTimeFilter drops junk and an empty filter is inactive', () => {
    expect(cleanTimeFilter(null)).toBeUndefined()
    expect(cleanTimeFilter({ days: [], sessions: [] })).toBeUndefined()
    expect(cleanTimeFilter({ days: [1, 1, 9, 'x'], sessions: ['london', 'nope'], hourFrom: '8', hourTo: 99, utcOffsetHours: 99 })).toEqual({ days: [1], sessions: ['london'], hourFrom: 8, hourTo: 23, utcOffsetHours: 14 })
    expect(timeFilterActive({})).toBe(false)
  })
  test('timeStats splits wins/losses by entry hour, weekday and session and totals match', () => {
    const t = (ts: number, status: 'won' | 'lost' | 'push', pnl: number) => ({ ts: ts + 300, entryTs: ts, status, pnl })
    const trades = [t(mon0930, 'won', 8), t(mon0930 + 60, 'lost', -10), t(mon0930 + 86400, 'won', 8), t(sat2300, 'lost', -10), t(mon0930 + 120, 'push', 0)]
    const s = timeStats(trades, 300)
    expect(s.byHour[9]).toMatchObject({ trades: 4, wins: 2, losses: 1, netPnl: 6 }) // Mon x3 (win, loss, push) + Tue win
    expect(s.byHour[9].winRate).toBeCloseTo(66.67, 1)
    expect(s.byWeekday[1].trades).toBe(3)
    expect(s.byWeekday[2]).toMatchObject({ trades: 1, wins: 1, winRate: 100 })
    expect(s.bySession.find((x) => x.key === 'london')!.trades).toBe(4)
    expect(s.bySession.find((x) => x.key === 'late')!.losses).toBe(1)
    expect(s.byHour.reduce((a, x) => a + x.trades, 0)).toBe(5)
    expect(s.byWeekday.reduce((a, x) => a + x.trades, 0)).toBe(5)
    expect(s.bySession.reduce((a, x) => a + x.trades, 0)).toBe(5)
    expect(s.grid.reduce((a, x) => a + x.trades, 0)).toBe(5)
    // falls back to exit time - expiry when entryTs is missing
    expect(timeStats([{ ts: mon0930 + 300, status: 'won', pnl: 1 }], 300).byHour[9].trades).toBe(1)
    // shifted clock moves the bucket
    expect(timeStats(trades, 300, 2).byHour[11].trades).toBe(4)
  })
})

import { backtest } from '../src/strategies/backtest'
describe('backtest() honours the time filter (built-in strategy path)', () => {
  let sd = 5; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
  let p = 100
  const candles = Array.from({ length: 2400 }, (_, i) => { const o = p; p += Math.sin(i / 7) * 0.3 + (r() - 0.5) * 0.4; return { time: Date.UTC(2024, 0, 1) / 1000 + i * 300, open: o, close: p, high: Math.max(o, p) + 0.1, low: Math.min(o, p) - 0.1, volume: 1 } })
  const run = (timeFilter?: any, stakePlan?: any) => backtest(candles as any, 'EURUSD', '5m', { strategy: 'rsi-reversion', params: { period: 30, oversold: 40, overbought: 60 }, expiryBars: 12, amount: 1, startEquity: 1000, timeFilter, stakePlan } as any) as any
  test('session filter keeps only that session, counts the skipped, and the unfiltered split sums to the trades', () => {
    const base = run()
    expect(base.trades.length).toBeGreaterThan(30)
    expect(base.timeStats.byHour.reduce((a: number, x: any) => a + x.trades, 0)).toBe(base.trades.length)
    expect(base.timeFilter).toBeUndefined()
    const lon = run({ sessions: ['london'] })
    expect(lon.trades.length).toBeGreaterThan(0)
    expect(lon.trades.length).toBeLessThan(base.trades.length)
    expect(lon.trades.every((t: any) => { const h = new Date(t.entryTs * 1000).getUTCHours(); return h >= 7 && h < 12 })).toBe(true)
    expect(lon.timeFilter.skipped).toBeGreaterThan(0)
  })
  test('weekday filter + compounding: skipped signals never reach the ladder', () => {
    const plan = { kind: 'compound', base: 2, rollPct: 100, stopOnLoss: false }
    const w = run({ days: [1, 2] }, plan)
    expect(w.trades.length).toBeGreaterThan(0)
    expect(w.trades.every((t: any) => [1, 2].includes(new Date(t.entryTs * 1000).getUTCDay()))).toBe(true)
    expect(w.trades[0].amount).toBe(2)
  })
})
