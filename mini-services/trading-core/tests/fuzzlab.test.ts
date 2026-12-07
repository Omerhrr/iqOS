import { describe, test, expect } from 'bun:test'
import { runFuzz, generateComponents, ALL_FAMILIES, normInv, wilsonLowZ } from '../src/analytics/fuzzlab'
import type { Candle } from '../src/types'

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) }
/** pure random walk: no edge anywhere */
function noise(n: number, seed: number): Candle[] {
  const r = rng(seed); let p = 100; const out: Candle[] = []
  for (let i = 0; i < n; i++) { const o = p; const c = o + (r() - 0.5) * 0.4; out.push({ time: 1_700_000_000 + i * 60, open: o, high: Math.max(o, c) + r() * 0.1, low: Math.min(o, c) - r() * 0.1, close: c, volume: 100 }); p = c }
  return out
}
/** after every fast-EMA(5)/slow(21) up-cross the next 3 bars drift up: a planted, findable edge */
function planted(n: number, seed: number): Candle[] {
  const base = noise(n, seed)
  const close = base.map((c) => c.close)
  // plant: a drift bump of +0.5 across 3 bars following every bar where close crosses its own 10-bar mean upward
  const r = rng(seed + 7)
  for (let i = 30; i < n - 5; i++) {
    const m = close.slice(i - 10, i).reduce((a, b) => a + b, 0) / 10, m1 = close.slice(i - 11, i - 1).reduce((a, b) => a + b, 0) / 10
    if (close[i] > m && close[i - 1] <= m1 && r() < 0.9) for (let k = 1; k <= 3; k++) for (let j = i + k; j < n; j++) close[j] += 0.25
  }
  return base.map((c, i) => ({ ...c, open: i ? close[i - 1] : close[i], close: close[i], high: Math.max(close[i], i ? close[i - 1] : close[i]) + 0.05, low: Math.min(close[i], i ? close[i - 1] : close[i]) - 0.05 }))
}

describe('fuzz lab', () => {
  test('math helpers', () => {
    expect(normInv(0.975)).toBeCloseTo(1.96, 2)
    expect(wilsonLowZ(60, 100, 1.96)!).toBeLessThan(0.6)
  })
  test('space is large and every component has a unique id', () => {
    const c = generateComponents({ families: ALL_FAMILIES })
    expect(c.length).toBeGreaterThan(500)
    expect(new Set(c.map((x) => x.id)).size).toBe(c.length)
  })
  test('pure noise: nothing survives the deflated holdout', async () => {
    const res = await runFuzz(noise(3000, 11), { thin: 2, expiryBars: [1, 3], maxCombos: 300, verify: false })
    expect(res.ok).toBe(true)
    expect(res.top.length).toBeGreaterThan(0)
    expect(res.top.filter((t) => t.verdict === 'survives').length).toBe(0)
  }, 120000)
  test('planted edge is found and exported MSL matches native', async () => {
    const res = await runFuzz(planted(3000, 5), { thin: 1, expiryBars: [1, 2, 3, 5], maxCombos: 400, families: ['pricema', 'macross'] })
    expect(res.ok).toBe(true)
    const best = res.top[0]
    console.log(res.top.slice(0, 5).map((t) => `${t.title} e${t.expiryBars} hold ${(100 * (t.holdout.winRate ?? 0)).toFixed(1)}% n=${t.holdout.trades} ${t.verdict} msl:${JSON.stringify(t.verifiedWithMsl)}`).join('\n'))
    expect(best.all.winRate!).toBeGreaterThan(0.55)
    for (const t of res.top) if (t.verifiedWithMsl) expect(t.verifiedWithMsl.match).toBe(true)
  }, 180000)
})

import { verifyWithMsl } from '../src/analytics/fuzzlab'
import type { Component } from '../src/analytics/fuzzlab'
const mk = (family: Component['family'], params: Component['params'], mode: 'follow' | 'fade' = 'follow'): Component => ({ id: `${family}${JSON.stringify(params)}${mode}`, family, label: family, params, mode })
describe('exported MSL equals native, every family', () => {
  const data = noise(2500, 3)
  const cases: [string, Component][] = [
    ['macross hma', mk('macross', { type: 'hma', fast: 9, slow: 30 })],
    ['macross kama fade', mk('macross', { type: 'kama', fast: 5, slow: 21 }, 'fade')],
    ['pricema dema', mk('pricema', { type: 'dema', len: 21 })],
    ['rsi reentry', mk('rsi', { period: 14, os: 30, how: 'reentry' })],
    ['rsi touch', mk('rsi', { period: 7, os: 25, how: 'touch' })],
    ['rsi mid', mk('rsi', { period: 14, os: 30, how: 'mid' })],
    ['stoch', mk('stoch', { k: 9, os: 20 })],
    ['bb reentry', mk('bb', { period: 20, mult: 2, how: 'reentry' })],
    ['bb break', mk('bb', { period: 14, mult: 1.5, how: 'break' })],
    ['macd', mk('macd', { fast: 12, slow: 26, signal: 9 })],
    ['fractal 2 reversal', mk('fractal', { len: 2, how: 'reversal' })],
    ['fractal 3 reversal fade', mk('fractal', { len: 3, how: 'reversal' }, 'fade')],
  ]
  for (const [name, c] of cases) test(name, () => {
    const r = verifyWithMsl(data, { parts: [c], window: 1, expiryBars: 3 })
    console.log(name, JSON.stringify(r))
    expect(r.error).toBeUndefined()
    expect(r.nativeTrades).toBeGreaterThan(5)
    expect(r.match).toBe(true)
  }, 90000)
  test('combo rsi + fractal + macross', () => {
    const r = verifyWithMsl(data, { parts: [mk('fractal', { len: 2, how: 'reversal' }), mk('rsi', { period: 9, os: 45, how: 'mid' }), mk('pricema', { type: 'ema', len: 21 })], window: 12, expiryBars: 2 })
    console.log('combo', JSON.stringify(r)); expect(r.nativeTrades).toBeGreaterThan(3); expect(r.match).toBe(true)
  }, 90000)
})

import { runMslFuzz } from '../src/analytics/fuzzlab'
describe('fuzz your own MSL strategy', () => {
  const script = [
    'input fastP = 7 min 3 max 15 "fast EMA"',
    'input slowP = 21 min 10 max 40 "slow EMA"',
    'input rsiLo = 50 min 30 max 70 "RSI level"',
    'let f = ind.ema(fastP)',
    'let s = ind.ema(slowP)',
    'let r = ind.rsi(14)[-1]',
    'call when f[-1] > s[-1] and f[-2] <= s[-2] and r > rsiLo',
    'put when f[-1] < s[-1] and f[-2] >= s[-2] and r < rsiLo',
  ].join('\n')
  test('sweeps inputs, reports baseline, nothing survives on pure noise', async () => {
    const r = await runMslFuzz(noise(2500, 21), { script, trials: 30, budgetMs: 100000 })
    console.log(JSON.stringify({ ok: r.ok, err: r.error, run: r.trialsRun, sweepable: r.sweepable, base: r.baseline, v: r.top.map((t) => t.verdict) }))
    expect(r.ok).toBe(true)
    expect(r.sweepable).toEqual(['fastP', 'slowP', 'rsiLo'])
    expect(r.top.filter((t) => t.verdict === 'survives').length).toBe(0)
  }, 200000)
  test('refuses a script with no sweepable inputs', async () => {
    const r = await runMslFuzz(noise(2000, 2), { script: 'call when ind.rsi(14)[-1] < 30' })
    expect(r.ok).toBe(false)
  })
})

import { whenStats, runStrategyFuzz, FAMILY_CATALOG } from '../src/analytics/fuzzlab'
import { STRATEGIES } from '../src/strategies/builtin'
describe('new families export to MSL exactly', () => {
  const data = noise(2500, 8)
  const cases: [string, Component][] = [
    ['roc', mk('roc', { period: 9 })],
    ['zscore', mk('zscore', { period: 20, z: 2 })],
    ['zscore fade', mk('zscore', { period: 30, z: 1.5 }, 'fade')],
    ['adx', mk('adx', { period: 14, level: 15 })],
    ['psar', mk('psar', { step: 0.02, max: 0.2 })],
    ['stochrsi', mk('stochrsi', { rsiLen: 14, stochLen: 14, os: 30 })],
    ['smi', mk('smi', { len: 10, zone: 20 })],
  ]
  for (const [name, c] of cases) test(name, () => {
    const r = verifyWithMsl(data, { parts: [c], window: 1, expiryBars: 3 })
    console.log(name, JSON.stringify(r))
    expect(r.error).toBeUndefined()
    expect(r.nativeTrades).toBeGreaterThan(5)
    expect(r.match).toBe(true)
  }, 90000)
  test('catalog covers every family once', () => {
    expect(FAMILY_CATALOG.map((f) => f.id).sort()).toEqual([...ALL_FAMILIES].sort())
  })
})
describe('when analysis', () => {
  test('slices by weekday, session and block; best needs enough trades', () => {
    // 2024-01-01 is a Monday. 60 entries on Monday 09:00 UTC all win, 60 on Tuesday 20:00 all lose.
    const mon = Date.UTC(2024, 0, 1, 9, 0, 0) / 1000 - 60, tue = Date.UTC(2024, 0, 2, 20, 0, 0) / 1000 - 60
    const times = [...Array(60).fill(mon), ...Array(60).fill(tue)]
    const wins = [...Array(60).fill(true), ...Array(60).fill(false)]
    const w = whenStats(times, wins, 60, 0)
    expect(w.best.weekday?.label).toBe('Monday')
    expect(w.worst.weekday?.label).toBe('Tuesday')
    expect(w.best.session?.key).toBe('london')
    expect(w.worst.session?.key).toBe('newyork')
    expect(w.best.block?.label).toBe('08:00-10:00')
    // the same trades seen from UTC+1 land an hour later
    expect(whenStats(times, wins, 60, 1).best.block?.label).toBe('10:00-12:00')
  })
})
describe('fuzz a Strategy Lab strategy', () => {
  test('sweeps its params; nothing survives on noise', async () => {
    const strat = STRATEGIES.find((s) => s.params.some((p) => p.type === 'number' && p.min !== undefined && p.max !== undefined))!
    console.log('strategy under test:', strat.id)
    const r = await runStrategyFuzz(noise(1800, 31), { strategyId: strat.id, tf: '1m', asset: 'TEST', trials: 12, budgetMs: 120000 })
    console.log(JSON.stringify({ ok: r.ok, err: r.error, kind: r.kind, run: r.trialsRun, sw: r.sweepable, base: r.baseline, top: r.top.length }))
    expect(r.ok).toBe(true)
    expect(r.kind).toBe('strategy')
    expect(r.top.filter((t) => t.verdict === 'survives').length).toBe(0)
    expect(r.top[0].when.byWeekday.length).toBe(7)
  }, 300000)
  test('unknown strategy is refused', async () => {
    const r = await runStrategyFuzz(noise(1500, 1), { strategyId: 'nope-nope', tf: '1m', asset: 'T' })
    expect(r.ok).toBe(false)
  })
})
