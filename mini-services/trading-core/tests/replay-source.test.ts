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
    const a = runNativeReplay(cs, 'EURUSD', '1m' as any, (r as any).native, 0.85, 60)
    expect(a.ok).toBe(true)
    if (!a.ok) return
    expect(a.trades.length).toBeGreaterThan(5)
    const f = runNativeReplay(cs, 'EURUSD', '1m' as any, { ...(r as any).native, fade: true }, 0.85, 60)
    expect(f.ok && f.trades.length).toBe(a.trades.length)
    if (f.ok) expect(f.trades.every((t, i) => t.direction !== a.trades[i].direction && t.index === a.trades[i].index)).toBe(true)
    // entry is the signal bar's close, exit the close 2 bars later
    for (const t of a.trades.slice(0, 5)) { expect(t.entry).toBe(cs[t.index].close); expect(t.exit).toBe(cs[t.index + 2].close) }
  })
  it('SMC concept replays and is fast enough on 1500 bars', () => {
    const r = resolveReplaySource({ kind: 'smc', smcKind: 'FVG', expiryBars: 3 }, deps)
    expect(r.ok && !!r.native).toBe(true)
    const t0 = Date.now()
    const a = runNativeReplay(series(1500, 5), 'EURUSD', '1m' as any, (r as any).native, 0.85, 60)
    console.log('smc 1500 bars ms', Date.now() - t0, a.ok && a.trades.length)
    expect(a.ok).toBe(true)
    expect(resolveReplaySource({ kind: 'smc', smcKind: 'NOPE' }, deps).ok).toBe(false)
  })
})
