import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
const load = (f: string) => readFileSync(new URL(`../examples/${f}`, import.meta.url), 'utf8')
let sd = 7; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
let p = 100
// alternating quiet ranges and bursts so both fade and breakout regimes occur
const candles = Array.from({ length: 2400 }, (_, i) => { const quiet = Math.floor(i / 70) % 2 === 0; const amp = quiet ? 0.12 : 0.9; const o = p; p += (r() - 0.5) * amp + (quiet ? (100 - p) * 0.05 : 0); return { time: 1_700_000_040 + i * 300, open: o, close: p, high: Math.max(o, p) + r() * amp * 0.4, low: Math.min(o, p) - r() * amp * 0.4, volume: 1 } })
const run = (src: any, i: number, inputs: Record<string, number | boolean> = {}) => {
  const sl = candles.slice(Math.max(0, i - 239), i + 1)
  return evaluateStrategyScript(src, {}, undefined, { close: sl.map((c) => c.close), high: sl.map((c) => c.high), low: sl.map((c) => c.low), open: sl.map((c) => c.open), time: sl.map((c) => c.time), volume: sl.map((c) => c.volume) } as any, undefined, { nowMs: (sl[sl.length - 1].time + 301) * 1000 }, { keyPrefix: 'vr' + Math.random(), barTimeSec: sl[sl.length - 1].time }, undefined, inputs as any)
}
describe('volatility range', () => {
  const a = parseStrategyScript(load('volatility_range.msl')); const b = parseStrategyScript(load('volatility_range_panel.msl'))
  test('parse', () => { expect(a.ok).toBe(true); if (!b.ok) throw new Error((b as any).error); expect(b.ok).toBe(true) })
  test('strategy and panel agree, both modes fire', () => {
    if (!a.ok || !b.ok) throw new Error('parse')
    let calls = 0, puts = 0, mism = 0, rows = 0, fade = 0, brk = 0
    for (let i = 300; i < candles.length; i++) {
      const s = run(a.ast, i); const pn = run(b.ast, i, { showWaiting: true })
      if (s.error) throw new Error(s.error); if (pn.error) throw new Error(pn.error)
      if (s.direction === 'call') calls++; if (s.direction === 'put') puts++
      if (s.direction !== pn.direction) mism++
      if (pn.panel && !pn.panel.hide) { rows++; const st = JSON.stringify(pn.panel.cols); if (st.includes('FADE')) fade++; if (st.includes('BREAKOUT')) brk++ }
    }
    console.log({ calls, puts, mism, rows, fade, brk })
    expect(calls).toBeGreaterThan(3); expect(puts).toBeGreaterThan(3); expect(mism).toBe(0); expect(rows).toBeGreaterThan(100); expect(fade).toBeGreaterThan(0); expect(brk).toBeGreaterThan(0)
  })
  test('panel declares refresh', () => { if (!b.ok) throw new Error('parse'); expect(run(b.ast, 500, { showWaiting: true }).panel?.refresh).toBe(5) })
})
