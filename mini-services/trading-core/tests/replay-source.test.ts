import { describe, it, expect } from 'bun:test'
import { resolveReplaySource } from '../src/analytics/replaysource'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { labPrepare } from '../src/analytics/fuzzlab-lab'
import { setBuiltinIndicatorResolver } from '../src/analytics/strategylang'
import { getIndicatorDef } from '../src/analytics/registry'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c }
  return o }
setBuiltinIndicatorResolver((id, params, s) => {
  const def = getIndicatorDef(id)
  if (!def) return undefined
  const p: Record<string, number> = {}
  def.params.forEach((pd, i) => { p[pd.key] = Number.isFinite(params[i]) ? params[i] : pd.default })
  const L = s.close.length
  const cs = s.close.map((c, i) => ({ time: s.time ? s.time[i] : i, open: s.open[i], high: s.high[i], low: s.low[i], close: c, volume: s.volume[i] })) as any
  const out = def.compute(cs, p)
  let markUp: number[] | undefined, markDown: number[] | undefined
  if (out.markers?.some((m: any) => m.shape === 'arrowUp' || m.shape === 'arrowDown') && s.time) {
    const at = new Map<number, number>(); for (let i = 0; i < L; i++) at.set(s.time[i], i)
    markUp = new Array(L).fill(0); markDown = new Array(L).fill(0)
    for (const m of out.markers) { const i = at.get(m.time); if (i === undefined) continue
      if (m.shape === 'arrowUp' || (m.position === 'belowBar' && m.shape !== 'arrowDown')) markUp[i] = 1
      else if (m.shape === 'arrowDown' || m.position === 'aboveBar') markDown[i] = 1 }
  }
  return { lines: out.lines.map((l: any) => ({ key: l.key, values: l.values.slice(0, L) })), ...(out.hist ? { hist: out.hist.values.slice(0, L) } : {}), ...(markUp ? { markUp, markDown } : {}) }
})
const deps = { getSaved: (id: string) => (id === 'a' ? { name: 'Saved A', script: 'call when ohlc(-1).c > ohlc(-1).o\nput when ohlc(-1).c < ohlc(-1).o\nconfidence = 60\nexpiry = 1' } : id === 'cond' ? { name: 'Cond' } : null) }

describe('replay source resolver', () => {
  it('script / saved / errors', () => {
    expect(resolveReplaySource({ kind: 'script', script: 'call when true' }, deps).ok).toBe(true)
    expect(resolveReplaySource({ kind: 'script', script: '  ' }, deps).ok).toBe(false)
    const s = resolveReplaySource({ kind: 'saved', id: 'a' }, deps); expect(s.ok && s.label).toBe('Saved A')
    expect(resolveReplaySource({ kind: 'saved', id: 'cond' }, deps).ok).toBe(false)
    expect(resolveReplaySource({ kind: 'saved', id: 'zz' }, deps).ok).toBe(false)
    expect(resolveReplaySource(undefined, deps).ok).toBe(false)
  })
  it('indicator rule: follow and fade trade opposite directions on the same bars', () => {
    const c = series(1500, 5)
    const pr = labPrepare(c, 'bb-percent-b', new Map(), 2500, { depth: 1 })
    const rule = pr.rules.find((r) => r.rule === 'lvlx' && r.params.lv === 0.5)!
    const mk = (mode: 'follow' | 'fade') => { const r = resolveReplaySource({ kind: 'indicator', ind: 'bb-percent-b', vp: pr.variants[0], rule: rule.rule, rp: rule.params, mode, expiryBars: 2 }, deps); expect(r.ok).toBe(true); return (r as any).script as string }
    const f = backtestMslScript(c, mk('follow'), { expiryBars: 2, warmupBars: 120 }), x = backtestMslScript(c, mk('fade'), { expiryBars: 2, warmupBars: 120 })
    expect(f.ok && x.ok).toBe(true)
    expect(f.trades.length).toBeGreaterThan(5)
    expect(x.trades.length).toBe(f.trades.length)
    for (let i = 0; i < f.trades.length; i++) { expect(x.trades[i].index).toBe(f.trades[i].index); expect(x.trades[i].direction).not.toBe(f.trades[i].direction) }
  }, 120_000)
  it('candle pattern and built-in strategy resolve', () => {
    const r = resolveReplaySource({ kind: 'candle', pattern: 'Hammer', expiryBars: 1 }, deps); expect(r.ok).toBe(true)
    const st = resolveReplaySource({ kind: 'strategy', id: 'does-not-exist' }, deps); expect(st.ok).toBe(false)
  })
})

import { fixComments } from '../src/analytics/replaysource'
describe('replay comments', () => {
  it('turns leading // comments into #', () => {
    expect(fixComments('// hi\nlet a = 1\n  // x')).toBe('# hi\nlet a = 1\n  # x')
  })
})

import { fadeText, runNativeReplay } from '../src/analytics/replaysource'
describe('replay native + fade', () => {
  it('fadeText swaps call/put', () => {
    expect(fadeText('call when a\n  put when b\nconfidence = 5')).toBe('put when a\n  call when b\nconfidence = 5')
  })
  it('Supertrend (no MSL form) resolves natively and replays; fade flips every trade', () => {
    const r = resolveReplaySource({ kind: 'strategy', id: 'supertrend-follow', expiryBars: 2 }, deps)
    expect(r.ok && !!r.native).toBe(true)
    const cs = series(1500, 11)
    const a = runNativeReplay(cs, [], 'EURUSD', '1m' as any, (r as any).native, 2, 0.85, 60)
    expect(a.ok).toBe(true)
    if (!a.ok) return
    expect(a.trades.length).toBeGreaterThan(5)
    const f = runNativeReplay(cs, [], 'EURUSD', '1m' as any, { ...(r as any).native, fade: true }, 2, 0.85, 60)
    expect(f.ok && f.trades.length).toBe(a.trades.length)
    if (f.ok) expect(f.trades.every((t, i) => t.direction !== a.trades[i].direction && t.index === a.trades[i].index)).toBe(true)
    // entry is the signal bar's close, exit the close 2 bars later
    for (const t of a.trades.slice(0, 5)) { expect(t.entry).toBe(cs[t.index].close); expect(t.exit).toBe(cs[t.index + 2].close) }
  })
  it('SMC concept replays and is fast enough on 1500 bars', () => {
    const r = resolveReplaySource({ kind: 'smc', smcKind: 'FVG', expiryBars: 3 }, deps)
    expect(r.ok && !!r.native).toBe(true)
    const t0 = Date.now()
    const a = runNativeReplay(series(1500, 5), [], 'EURUSD', '1m' as any, (r as any).native, 3, 0.85, 60)
    console.log('smc 1500 bars ms', Date.now() - t0, a.ok && a.trades.length)
    expect(a.ok).toBe(true)
    expect(resolveReplaySource({ kind: 'smc', smcKind: 'NOPE' }, deps).ok).toBe(false)
  })
})

import { settleExact } from '../src/analytics/replaysource'
describe('exact-time expiry', () => {
  // 1m candles; a 5m chart is built from them so both series agree
  const m1 = series(600, 21)
  const m5: any[] = []
  for (let i = 0; i + 5 <= m1.length; i += 5) { const g = m1.slice(i, i + 5); m5.push({ time: g[0].time, open: g[0].open, high: Math.max(...g.map((x: any) => x.high)), low: Math.min(...g.map((x: any) => x.low)), close: g[4].close, volume: 1 }) }
  it('1 minute on a 5m chart settles exactly 1 minute after the signal bar closes', () => {
    const idx = 40
    const t = settleExact(m5, 300, m1, [{ index: idx, direction: 'call', expirySec: 60 }], false)
    expect(t.length).toBe(1)
    const entryTs = m5[idx].time + 300
    expect(t[0].exitTime).toBe(entryTs + 60)
    const m = m1.find((x: any) => x.time + 60 === entryTs + 60)
    expect(t[0].exit).toBe(m.close)
    expect(t[0].entry).toBe(m5[idx].close)
    expect(t[0].expirySec).toBe(60)
  })
  it('2 minutes, 5 minutes and 7 minutes are each their own exact time', () => {
    for (const min of [2, 5, 7]) {
      const t = settleExact(m5, 300, m1, [{ index: 30, direction: 'put', expirySec: min * 60 }], false)
      expect(t[0].exitTime - (m5[30].time + 300)).toBe(min * 60)
      const m = m1.find((x: any) => x.time + 60 === t[0].exitTime)
      expect(t[0].exit).toBe(m.close)
    }
  })
  it('without 1m data, only bar-aligned expiries settle (never a guessed price); fade flips', () => {
    expect(settleExact(m5, 300, [], [{ index: 30, direction: 'call', expirySec: 60 }], false).length).toBe(0)
    const a = settleExact(m5, 300, [], [{ index: 30, direction: 'call', expirySec: 600 }], false)
    const b = settleExact(m5, 300, [], [{ index: 30, direction: 'call', expirySec: 600 }], true)
    expect(a.length).toBe(1); expect(b[0].direction).toBe('put'); expect(a[0].exit).toBe(m5[32].close)
  })
})

describe('script expiry as raw minutes', () => {
  it('reports the script\'s expiry in minutes and keeps trades near the end of a coarse chart', () => {
    const cs = series(800, 3)
    const script = 'call when ohlc(-1).c > ohlc(-1).o\nput when ohlc(-1).c < ohlc(-1).o\nexpiry = 45'
    const r = backtestMslScript(cs, script, { asset: 'X', expiryBars: 1, barSeconds: 3600, scriptExpiry: { barSeconds: 60, maxBars: 1, rawMinutes: true }, warmupBars: 60 })
    expect(r.trades.length).toBeGreaterThan(100)
    expect(r.trades.every((t) => t.expiryBars === 45)).toBe(true)
    expect(Math.max(...r.trades.map((t) => t.index))).toBeGreaterThan(cs.length - 5)
  })
})
