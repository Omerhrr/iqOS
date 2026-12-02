import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { getStrategy } from '../src/strategies/builtin'

const load = (f: string) => readFileSync(new URL(`../examples/${f}`, import.meta.url), 'utf8')
let sd = 11; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
let p = 100
const candles = Array.from({ length: 1800 }, (_, i) => { const phase = Math.floor(i / 120) % 4; const drift = phase === 0 ? 0.05 : phase === 2 ? -0.05 : 0; const o = p; p += drift + (r() - 0.5) * 0.6; return { time: 1_700_000_040 + i * 300, open: o, close: p, high: Math.max(o, p) + r() * 0.25, low: Math.min(o, p) - r() * 0.25, volume: 1 } })
const run = (src: any, i: number, inputs: Record<string, number | boolean> = {}) => {
  const sl = candles.slice(Math.max(0, i - 239), i + 1)
  return evaluateStrategyScript(src, {}, undefined, { close: sl.map((c) => c.close), high: sl.map((c) => c.high), low: sl.map((c) => c.low), open: sl.map((c) => c.open), time: sl.map((c) => c.time), volume: sl.map((c) => c.volume) } as any, undefined, { nowMs: (sl[sl.length - 1].time + 301) * 1000 }, { keyPrefix: 'pn' + Math.random(), barTimeSec: sl[sl.length - 1].time }, undefined, inputs as any)
}
for (const [file, id] of [['volatility_arb_panel.msl', 'volatility-arb'], ['poc_triple_confirm_panel.msl', 'poc-triple-confirm']] as const) {
  describe(`${file}`, () => {
    const pr = parseStrategyScript(load(file))
    test('parses', () => { if (!pr.ok) throw new Error((pr as any).error); expect(pr.ok).toBe(true) })
    test('its call/put matches the built-in strategy on every bar, and the panel renders', () => {
      if (!pr.ok) throw new Error('parse')
      const strat = getStrategy(id)!
      const det = Object.fromEntries(strat.params.map((x) => [x.key, x.default])) as any
      let fired = 0, mism = 0, rows = 0, cols = 0
      for (let i = 300; i < candles.length; i++) {
        const want = strat.evaluate(candles.slice(Math.max(0, i - 239), i + 1) as any, det)
        const out = run(pr.ast, i, { showWaiting: true, showNear: true })
        if (out.error) throw new Error(out.error)
        if (out.panel && !out.panel.hide) { rows++; cols = out.panel.cols.length }
        if (want.direction !== 'none') fired++
        if (out.direction !== want.direction) mism++
      }
      console.log(file, 'builtin fires', fired, 'panel rows', rows, 'cols', cols)
      expect(fired).toBeGreaterThan(5)
      expect(mism).toBe(0)
      expect(rows).toBeGreaterThan(100)
    })
    test('declares its own refresh so it never serves a stale row', () => {
      if (!pr.ok) throw new Error('parse')
      const o = run(pr.ast, 400, { showWaiting: true, showNear: true })
      expect(o.panel?.refresh).toBe(5)
    })
    test('default view hides rows with nothing to show', () => {
      if (!pr.ok) throw new Error('parse')
      let hidden = 0, shown = 0
      for (let i = 300; i < 700; i++) { const o = run(pr.ast, i); if (o.error) throw new Error(o.error); if (o.panel?.hide) hidden++; else shown++ }
      expect(hidden).toBeGreaterThan(0)
    })
  })
}
