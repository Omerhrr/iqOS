import { describe, it, expect, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FfStore, TraderBook, wilsonLow, parseFfTrades, ffCanonical, type FfTrade } from '../src/analytics/fftrades'
import { parseStrategyScript, evaluateStrategyScript, setFfReader } from '../src/analytics/strategylang'

const src = readFileSync(join(import.meta.dir, '..', 'examples', 'ff-trader-follow.msl'), 'utf8')
const NOW = 2_000_000
let n = 0
const closeRow = (trader: string, win: boolean, ageSec = 600, sym = 'XAUUSD'): FfTrade => ({ id: `c${n++}`, ts: NOW - ageSec, raw: sym, sym, action: 'close', pos: 'long', trader, price: 3600, scaled: false, ret: win ? 1.2 : -0.8, retSign: win ? 1 : -1, pips: null })
const openRow = (trader: string, pos: 'long' | 'short', price: number, ageSec: number): FfTrade => ({ id: `o${n++}`, ts: NOW - ageSec, raw: 'Gold/USD', sym: 'XAUUSD', action: 'open', pos, trader, price, scaled: false, ret: 0, retSign: 1, pips: null })
const record = (trader: string, wins: number, losses: number): FfTrade[] => [...Array.from({ length: wins }, () => closeRow(trader, true)), ...Array.from({ length: losses }, () => closeRow(trader, false))]

let claims: { sym: string; hold: number }[] = []
const wire = (rows: FfTrade[], opens: FfTrade[], ok = true) => {
  claims = []
  const book = new TraderBook(); book.add(rows, NOW)
  const store = new FfStore(); store.add(opens, NOW)
  setFfReader({
    ok: () => ok, ageSec: () => 5, sinceSec: () => 5,
    summary: (sym, w) => store.summary(sym, w, NOW),
    signal: (sym, w, who) => { const t = store.lastOpen(sym, w, NOW, 0, who ?? ''); return t ? { dir: t.pos === 'long' ? 1 : -1, price: t.price, ts: t.ts, nowSec: NOW } : null },
    claim: (sym, hold) => { claims.push({ sym, hold }) },
    ranking: (sym, h, m) => book.ranking(sym, h, m, NOW),
    statOf: (who, sym, h) => book.statOf(who, sym, h, NOW),
  } as any)
  return book
}
const mkSer = (lastClose: number, up = true): any => {
  const close = Array.from({ length: 60 }, (_, i) => (i === 59 ? lastClose : up ? 3560 + i * 0.7 : 3640 - i * 0.7))
  const open = close.map((c, i) => (i === 0 ? c : close[i - 1]))
  return { asset: 'XAUUSD', open, high: close.map((c, i) => Math.max(c, open[i]) + 0.3), low: close.map((c, i) => Math.min(c, open[i]) - 0.3), close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }
}
const run = (lastClose: number, up: boolean, inputs: Record<string, any> = {}, keyPrefix = 'meta:ff-trader|XAUUSD|1m') => {
  const P: any = parseStrategyScript(src); expect(P.ok).toBe(true)
  const r: any = evaluateStrategyScript(P.ast, {}, undefined, mkSer(lastClose, up), undefined, undefined, { keyPrefix }, undefined, inputs)
  expect(r.error).toBeUndefined()
  return r
}
afterEach(() => setFfReader(null))

describe('trader ranking', () => {
  it('Wilson lower bound ranks a steady record above a lucky streak', () => {
    expect(wilsonLow(5, 5)).toBeLessThan(wilsonLow(170, 200))
    expect(wilsonLow(0, 0)).toBe(0)
    const b = new TraderBook(); b.add([...record('Lucky', 5, 0), ...record('Steady', 170, 30), ...record('Poor', 10, 30)], NOW)
    const r = b.ranking('XAUUSD', 168, 5, NOW)
    expect(r.map((t) => t.trader)).toEqual(['Steady', 'Lucky', 'Poor'])
    expect(r[0]).toMatchObject({ trades: 200, wins: 170, losses: 30 })
    expect(r[0].winRate).toBeCloseTo(85, 5)
    expect(b.ranking('XAUUSD', 168, 10, NOW).map((t) => t.trader)).toEqual(['Steady', 'Poor'])
  })
  it('only closed trades with a result count, on the asked pair and window', () => {
    const b = new TraderBook()
    const fresh = b.add([closeRow('A', true), { ...closeRow('A', true), scaled: true }, { ...closeRow('B', true), ret: null, retSign: 0 }, openRow('A', 'long', 3600, 10), closeRow('A', true, 10 * 3600), closeRow('A', false, 60, 'EURUSD')], NOW)
    expect(fresh.length).toBe(3)
    expect(b.ranking('XAUUSD', 168, 1, NOW).map((t) => [t.trader, t.trades])).toEqual([['A', 2]])
    expect(b.ranking('XAUUSD', 1, 1, NOW).map((t) => [t.trader, t.trades])).toEqual([['A', 1]])
    expect(b.ranking('*', 168, 1, NOW)[0].trades).toBe(3)
    expect(b.statOf('a', 'XAUUSD', 168, NOW)?.trades).toBe(2) // any case
  })
  it('the parser reads the Return and Pips columns of the saved page', () => {
    const rows = parseFfTrades(readFileSync(join(import.meta.dir, 'fixtures', 'ff-trades-table.html'), 'utf8'))
    const m = rows.find((r) => r.trader === 'micmic78')!
    expect(m).toMatchObject({ action: 'close', ret: 5.2, retSign: 1, pips: 34 })
    expect(rows.find((r) => r.action === 'open' && r.ret !== null)).toBeTruthy()
    const w = rows.find((r) => r.trader === 'goldenarm' && r.ret === -0.1)!
    expect(w.retSign).toBe(-1)
    expect(ffCanonical(w.raw)).toBe('XAUUSD')
  })
})

describe('ff-trader-follow.msl', () => {
  it('follows a NAMED trader and ignores everyone else', () => {
    wire([], [openRow('Alice', 'long', 3600, 90), openRow('Bob', 'short', 3600, 30)])
    const r = run(3603, true, { follow: 'alice' })
    expect(r.direction).toBe('call')
    expect(claims).toEqual([{ sym: 'XAUUSD', hold: 180 }])
    wire([], [openRow('Bob', 'long', 3600, 90)])
    expect(run(3603, true, { follow: 'Alice' }).direction).toBe('none') // only Bob opened
  })
  it('picks the best ranked trader on the pair when no name is given', () => {
    wire([...record('Lucky', 5, 0), ...record('Steady', 170, 30)], [openRow('Steady', 'long', 3600, 90), openRow('Lucky', 'short', 3600, 20)])
    expect(run(3603, true).direction).toBe('call') // Steady (rank 1) went long; Lucky's short is ignored
    wire([...record('Lucky', 5, 0), ...record('Steady', 170, 30)], [openRow('Steady', 'long', 3600, 90), openRow('Lucky', 'short', 3600, 90)])
    expect(run(3597, false, { pickRank: 2 }).direction).toBe('put') // rank 2 = Lucky, short
  })
  it('does not trade a picked trader without the trades / win rate to qualify', () => {
    wire([...record('Rookie', 3, 0)], [openRow('Rookie', 'long', 3600, 90)])
    expect(run(3603, true).direction).toBe('none') // only 3 closed trades seen, minTrades = 5
    wire([...record('Loser', 20, 40)], [openRow('Loser', 'long', 3600, 90)])
    expect(run(3603, true, { minTrades: 5 }).direction).toBe('none') // 33% win rate
    expect(run(3603, true, { follow: 'Loser' }).direction).toBe('call') // a named trader is followed regardless of record
  })
  it('still needs the candle past their price, a fresh candle and the Parabolic SAR', () => {
    wire([], [openRow('Alice', 'long', 3600, 90)])
    expect(run(3600.05, true, { follow: 'Alice' }).direction).toBe('none') // inside the ATR margin
    wire([], [openRow('Alice', 'long', 3600, 20)])
    expect(run(3603, true, { follow: 'Alice' }).direction).toBe('none') // entered 20 s ago: that candle closed before them
    wire([], [openRow('Alice', 'long', 3590, 90)])
    expect(run(3597, false, { follow: 'Alice' }).direction).toBe('none') // downtrend: SAR above price
    expect(run(3597, false, { follow: 'Alice', useSar: 0 }).direction).toBe('call')
  })
  it('stands aside on a stale feed, with nobody to follow, and never spends on the Test button', () => {
    wire([], [openRow('Alice', 'long', 3600, 90)], false)
    expect(run(3603, true, { follow: 'Alice' }).direction).toBe('none')
    wire([], [openRow('Alice', 'long', 3600, 90)])
    expect(run(3603, true).direction).toBe('none') // no record anywhere, nobody picked
    expect(run(3603, true, { follow: 'Alice' }, 'test|XAUUSD|1m').direction).toBe('call')
    expect(claims).toEqual([])
  })
  it('confidence grows with the trader record', () => {
    wire(record('Steady', 170, 30), [openRow('Steady', 'long', 3600, 90)])
    const a = run(3603, true).confidence
    wire(record('Steady', 8, 2), [openRow('Steady', 'long', 3600, 90)])
    const b = run(3603, true).confidence
    expect(a).toBeGreaterThan(b)
    expect(a).toBeLessThanOrEqual(90)
  })
})
