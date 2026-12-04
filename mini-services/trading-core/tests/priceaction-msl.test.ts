import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
const load = (f: string) => readFileSync(new URL(`../examples/${f}`, import.meta.url), 'utf8')
let sd = 7; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
let p = 100
// alternating quiet ranges and bursts so both fade and breakout regimes occur
const candles = Array.from({ length: 2400 }, (_, i) => { const quiet = Math.floor(i / 70) % 2 === 0; const amp = quiet ? 0.5 : 0.9; const o = p; p += (r() - 0.5) * amp + (quiet ? (100 - p) * 0.05 : 0); return { time: 1_700_000_040 + i * 300, open: o, close: p, high: Math.max(o, p) + r() * amp * 0.4, low: Math.min(o, p) - r() * amp * 0.4, volume: 1 } })
const run = (src: any, i: number, inputs: Record<string, number | boolean> = {}) => {
  const sl = candles.slice(Math.max(0, i - 239), i + 1)
  return evaluateStrategyScript(src, {}, undefined, { close: sl.map((c) => c.close), high: sl.map((c) => c.high), low: sl.map((c) => c.low), open: sl.map((c) => c.open), time: sl.map((c) => c.time), volume: sl.map((c) => c.volume) } as any, undefined, { nowMs: (sl[sl.length - 1].time + 301) * 1000 }, { keyPrefix: 'vr' + Math.random(), barTimeSec: sl[sl.length - 1].time }, undefined, inputs as any)
}
describe('price action', () => {
  const a = parseStrategyScript(load('price_action.msl')); const b = parseStrategyScript(load('price_action_panel.msl'))
  test('parse', () => { expect(a.ok).toBe(true); if (!b.ok) throw new Error((b as any).error); expect(b.ok).toBe(true) })
  test('strategy and panel agree, both modes fire', () => {
    if (!a.ok || !b.ok) throw new Error('parse')
    let calls = 0, puts = 0, mism = 0, rows = 0, fade = 0, brk = 0
    for (let i = 300; i < candles.length; i++) {
      const s = run(a.ast, i); const pn = run(b.ast, i, { showWaiting: true, maxAge: 0, dropFailed: false })
      if (s.error) throw new Error(s.error); if (pn.error) throw new Error(pn.error)
      if (s.direction === 'call') calls++; if (s.direction === 'put') puts++
      if (s.direction !== pn.direction) mism++
      if (pn.panel && !pn.panel.hide) { rows++; const st = JSON.stringify(pn.panel.cols); if (st.includes('CALL')) fade++; if (st.includes('PUT')) brk++ }
    }
    console.log({ calls, puts, mism, rows, fade, brk })
    expect(calls).toBeGreaterThan(3); expect(puts).toBeGreaterThan(3); expect(mism).toBe(0); expect(rows).toBeGreaterThan(100); expect(fade).toBeGreaterThan(0); expect(brk).toBeGreaterThan(0)
  })
  test('panel declares refresh', () => { if (!b.ok) throw new Error('parse'); expect(run(b.ast, 500, { showWaiting: true }).panel?.refresh).toBe(5) })
})
describe('price action views', () => {
  test('every pattern fires on its own and the all-view groups by pattern', () => {
    const b = parseStrategyScript(load('price_action_panel.msl')); if (!b.ok) throw new Error('parse')
    const counts: Record<string, number> = {}; const groups = new Set<string>()
    for (const v of ['rejection', 'engulfing', 'inside-break', 'sweep', 'star', 'pullback']) {
      counts[v] = 0
      for (let i = 300; i < candles.length; i++) { const o: any = run(b.ast, i, { view: v as any }); if (o.error) throw new Error(o.error); if (o.direction !== 'none') counts[v]++ }
    }
    for (let i = 300; i < candles.length; i++) { const o: any = run(b.ast, i); if (o.panel && !o.panel.hide) groups.add(JSON.stringify(o.panel.group?.name ?? o.panel.group)) }
    console.log(counts, [...groups])
    for (const v of Object.keys(counts)) expect(counts[v]).toBeGreaterThan(0)
    expect(groups.size).toBeGreaterThan(2)
  })
})
describe('stale feed guard', () => {
  test('a row whose newest bar is far behind the clock is hidden, an on-time one is not', () => {
    const b = parseStrategyScript(load('price_action_panel.msl')); if (!b.ok) throw new Error('parse')
    const i = 500, sl = candles.slice(i - 239, i + 1)
    const ser = { close: sl.map((c) => c.close), high: sl.map((c) => c.high), low: sl.map((c) => c.low), open: sl.map((c) => c.open), time: sl.map((c) => c.time), volume: sl.map((c) => c.volume) } as any
    const at = (nowMs: number) => evaluateStrategyScript(b.ast, {}, undefined, ser, undefined, { nowMs }, { keyPrefix: 'st' + Math.random(), barTimeSec: sl[sl.length - 1].time }, undefined, { showWaiting: true } as any) as any
    const t = sl[sl.length - 1].time
    expect(at((t + 310) * 1000).panel?.hide).toBeFalsy()
    expect(at((t + 300 * 5) * 1000).panel?.hide).toBe(true)
  })
})
describe('cnn confirmation gate', () => {
  test('cnnGate on keeps a subset of the ungated signals and never adds one', () => {
    const a = parseStrategyScript(load('price_action.msl')); if (!a.ok) throw new Error('parse')
    let off = 0, on = 0, extra = 0
    for (let i = 320; i < 700; i++) {
      const x: any = run(a.ast, i); const y: any = run(a.ast, i, { cnnGate: true, cnnMode: 0 })
      if (x.error) throw new Error(x.error); if (y.error) throw new Error(y.error)
      if (x.direction !== 'none') off++
      if (y.direction !== 'none') { on++; if (y.direction !== x.direction) extra++ }
    }
    console.log({ off, on, extra }); expect(extra).toBe(0); expect(on).toBeLessThanOrEqual(off)
  })
})
