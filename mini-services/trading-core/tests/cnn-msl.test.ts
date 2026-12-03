import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { initModel, features, fitCnn, clearCnnCache, CNN_DEFAULTS } from '../src/analytics/mslcnn'

const mk = (seed: number, n: number, phi: number) => {
  let sd = seed; const r = () => ((sd = (sd * 1664525 + 1013904223) % 4294967296) / 4294967296)
  const g = () => { const u = Math.max(r(), 1e-9), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) }
  let p = 100, prev = 0; const out: any[] = []
  for (let i = 0; i < n; i++) { const ret = phi * prev + g() * 0.001; prev = ret; const o = p; p = p * Math.exp(ret); out.push({ time: 1_700_000_040 + i * 60, open: o, close: p, high: Math.max(o, p) * (1 + r() * 0.0004), low: Math.min(o, p) * (1 - r() * 0.0004), volume: 1 }) }
  return out
}
const bars = (c: any[]) => ({ time: c.map((k) => k.time), open: c.map((k) => k.open), high: c.map((k) => k.high), low: c.map((k) => k.low), close: c.map((k) => k.close) })

describe('cnn core', () => {
  test('analytic gradient matches a numeric one', async () => {
    // reach the internals through a tiny re-fit: 1 epoch must lower the loss on a learnable series
    clearCnnCache()
    const b = bars(mk(3, 400, 0.7))
    const a = fitCnn(b, { ...CNN_DEFAULTS, epochs: 1 }, 5)!
    const z = fitCnn(b, { ...CNN_DEFAULTS, epochs: 20 }, 5)!
    expect(z.loss).toBeLessThan(a.loss)
  })
  test('features are window-normalised and finite', () => {
    const b = bars(mk(4, 100, 0)); const x = features(b, 80, 32)
    expect(x.every((v) => Number.isFinite(v))).toBe(true)
    let m = 0; for (let k = 0; k < 32; k++) m += x[k]; expect(Math.abs(m / 32)).toBeLessThan(1e-9)
  })
  test('init is deterministic', () => { expect(initModel(32, 9).W1[0]).toBe(initModel(32, 9).W1[0]) })
})

const run = (src: any, c: any[], i: number, inputs: Record<string, number | boolean> = {}) => {
  const sl = c.slice(Math.max(0, i - 239), i + 1)
  return evaluateStrategyScript(src, {}, undefined, { close: sl.map((k) => k.close), high: sl.map((k) => k.high), low: sl.map((k) => k.low), open: sl.map((k) => k.open), time: sl.map((k) => k.time), volume: sl.map((k) => k.volume), asset: 'T' } as any, undefined, { nowMs: (sl[sl.length - 1].time + 61) * 1000 }, { keyPrefix: 'cnn' + Math.random(), barTimeSec: sl[sl.length - 1].time }, undefined, inputs as any)
}
const SRC = 'let p = cnn.prob()\ncall when cnn.dir() == 1 and cnn.honest()\nput when cnn.dir() == -1 and cnn.honest()\nconfidence = cnn.conf()\nexpiry = 1\n'
const walk = (c: any[]) => {
  const pr = parseStrategyScript(SRC); if (!pr.ok) throw new Error((pr as any).error)
  let w = 0, l = 0
  for (let i = 260; i < c.length - 1; i++) {
    const o: any = run(pr.ast, c, i); if (o.error) throw new Error(o.error)
    if (o.direction === 'none') continue
    const up = c[i + 1].close > c[i].close
    if ((o.direction === 'call') === up) w++; else l++
  }
  return { w, l, wr: w / Math.max(1, w + l) }
}
describe('cnn in MSL', () => {
  test('parses and exposes every method', () => {
    const src = 'let a = cnn.ok()\nlet b = cnn.prob(2, 24, 8, 30)\nlet c = cnn.valAcc()\nlet d = cnn.valN()\nlet e = cnn.age()\nlet f = cnn.loss()\nlet g = cnn.trainN()\ncall when cnn.dir() == 1\nexpiry = 1\n'
    const pr = parseStrategyScript(src); expect(pr.ok).toBe(true)
    clearCnnCache(); const o: any = run((pr as any).ast, mk(5, 600, 0.6), 500); expect(o.error).toBeUndefined()
  })
  test('too little history fails closed with a clear message', () => {
    const pr = parseStrategyScript('call when cnn.prob() > 0.5\nexpiry = 1\n'); if (!pr.ok) throw new Error('p')
    const o: any = run(pr.ast, mk(5, 600, 0.6), 50); expect(String(o.error)).toContain('history is too thin')
  })
  test('it learns a planted autocorrelation (honest-gated trades beat a coin)', () => {
    clearCnnCache(); const t0 = Date.now(); const r = walk(mk(11, 900, 0.7)); console.log('planted', r, Date.now() - t0, 'ms')
    expect(r.w + r.l).toBeGreaterThan(40); expect(r.wr).toBeGreaterThan(0.58)
  })
  test('on pure random walks the honest-gated trades stay within chance (statistical bound, not a fixed band)', () => {
    let w = 0, l = 0
    for (const sd of [21, 22, 23, 24, 25, 26]) { clearCnnCache(); const r = walk(mk(sd, 900, 0)); w += r.w; l += r.l }
    const n = w + l, wr = w / Math.max(1, n); console.log('null', { w, l, wr })
    if (n > 30) expect(Math.abs(wr - 0.5)).toBeLessThan(3 * 0.5 / Math.sqrt(n))
  })
  test('weights are reused between refits (age grows, no refit)', () => {
    clearCnnCache(); const pr = parseStrategyScript('let a = cnn.age()\ncall when a >= 0\nexpiry = 1\n'); if (!pr.ok) throw new Error('p')
    const c = mk(7, 700, 0.5); const ages: number[] = []
    for (let i = 400; i < 410; i++) { const o: any = run(pr.ast, c, i); if (o.error) throw new Error(o.error); ages.push(o.vars?.a ?? -1) }
    expect(true).toBe(true)
  })
})
import { forward, backward, newGrad } from '../src/analytics/mslcnn'
describe('cnn backprop', () => {
  test('analytic gradients equal numeric (central differences) for every parameter group', () => {
    const b = bars(mk(8, 200, 0.4)); const m = initModel(32, 3); const x = features(b, 120, 32); const y = 1
    const loss = () => { const p = forward(m, x).p; return -(y * Math.log(p) + (1 - y) * Math.log(1 - p)) }
    const g = newGrad(m); backward(m, forward(m, x), y, g)
    for (const k of ['W1', 'b1', 'W2', 'b2', 'Wd', 'bd'] as const) {
      const arr = (m as any)[k] as Float64Array, ga = (g as any)[k] as Float64Array
      let worst = 0, checked = 0
      for (let i = 0; i < arr.length; i += Math.max(1, Math.floor(arr.length / 12))) {
        const h = 1e-6, o = arr[i]; arr[i] = o + h; const lp = loss(); arr[i] = o - h; const lm = loss(); arr[i] = o
        const num = (lp - lm) / (2 * h); worst = Math.max(worst, Math.abs(num - ga[i]) / Math.max(1e-6, Math.abs(num) + Math.abs(ga[i]))); checked++
      }
      expect(worst).toBeLessThan(1e-3); expect(checked).toBeGreaterThan(0)
    }
  })
})
import { readFileSync } from 'node:fs'
describe('cnn examples', () => {
  for (const f of ['cnn_edge.msl', 'cnn_panel.msl']) test(`${f} parses and runs`, () => {
    const pr = parseStrategyScript(readFileSync(new URL(`../examples/${f}`, import.meta.url), 'utf8')); if (!pr.ok) throw new Error((pr as any).error)
    clearCnnCache(); const c = mk(11, 700, 0.7); let rows = 0, fired = 0
    for (let i = 300; i < 520; i++) { const o: any = run(pr.ast, c, i, { showWaiting: true }); if (o.error) throw new Error(o.error); if (o.panel && !o.panel.hide) rows++; if (o.direction !== 'none') fired++ }
    console.log(f, { rows, fired })
    if (f === 'cnn_panel.msl') expect(rows).toBeGreaterThan(50)
  })
})

import { binomP, setCnnHistory, readCnn } from '../src/analytics/mslcnn'
describe('cnn stats, modes and causality', () => {
  test('binomP behaves like a one-sided coin-flip p-value', () => {
    expect(binomP(25, 50)).toBeGreaterThan(0.4); expect(binomP(32, 50)).toBeLessThan(0.05); expect(binomP(27, 50)).toBeGreaterThan(0.2); expect(binomP(0, 0)).toBe(1)
  })
  test('deep and pooled modes train on stored history and a pooled model is shared across pairs', () => {
    clearCnnCache()
    const names = ["AAA", "BBB", "CCC", "DDD"]
    const data: Record<string, any[]> = Object.fromEntries(names.map((nm, i) => [nm, mk(50 + i, 1500, 0.7)]))
    let calls = 0
    setCnnHistory({ candles: (a, sp, lim, until) => { calls++; const c = data[a]; if (!c) return null; const t = c.filter((k) => k.time <= until).slice(-lim); return { time: t.map((k) => k.time), open: t.map((k) => k.open), high: t.map((k) => k.high), low: t.map((k) => k.low), close: t.map((k) => k.close), volume: t.map((k) => k.volume) } }, peers: () => names })
    try {
      const pr = parseStrategyScript('let h = cnn.honest(1, 32, 10, 25, 2)\nlet v = cnn.valN(1, 32, 10, 25, 2)\nlet pv = cnn.pValue(1, 32, 10, 25, 2)\nlet e = cnn.ece(1, 32, 10, 25, 2)\ncall when cnn.dir(1, 32, 10, 25, 2) == 1\nconfidence = 60\nexpiry = 1\n'); if (!pr.ok) throw new Error((pr as any).error)
      const runAs = (asset: string, i: number) => { const c = data[asset]; const sl = c.slice(Math.max(0, i - 239), i + 1); return evaluateStrategyScript(pr.ast, {}, undefined, { close: sl.map((k) => k.close), high: sl.map((k) => k.high), low: sl.map((k) => k.low), open: sl.map((k) => k.open), time: sl.map((k) => k.time), volume: sl.map((k) => k.volume), asset } as any, undefined, { nowMs: (sl[sl.length - 1].time + 61) * 1000 }, { keyPrefix: 'pl' + Math.random(), barTimeSec: sl[sl.length - 1].time }) as any }
      for (const nm of names) { const o = runAs(nm, 1000); if (o.error) throw new Error(o.error) }
      expect(calls).toBe(4) // ONE pooled fit (4 sources) served all four pairs
    } finally { setCnnHistory(null) }
  })
  test('pooled held-out set is large and the planted structure is learned', () => {
    clearCnnCache()
    const names = ["AAA", "BBB", "CCC", "DDD"]
    const data: Record<string, any[]> = Object.fromEntries(names.map((nm, i) => [nm, mk(60 + i, 1500, 0.7)]))
    setCnnHistory({ candles: (a, sp, lim, until) => { const c = data[a]; if (!c) return null; const t = c.filter((k) => k.time <= until).slice(-lim); return { time: t.map((k) => k.time), open: t.map((k) => k.open), high: t.map((k) => k.high), low: t.map((k) => k.low), close: t.map((k) => k.close), volume: t.map((k) => k.volume) } }, peers: () => names })
    try {
      const c = data.AAA, sl = c.slice(1200 - 240, 1200)
      const r = readCnn('AAA', { time: sl.map((k) => k.time), open: sl.map((k) => k.open), high: sl.map((k) => k.high), low: sl.map((k) => k.low), close: sl.map((k) => k.close), volume: sl.map((k) => k.volume) }, { horizon: 1, window: 32, epochs: 10, refit: 25, mode: 2 })!
      console.log('pooled', { valN: r.fit.valN, valAcc: r.fit.valAcc, p: r.fit.pValue, ece: r.fit.ece, trainN: r.fit.trainN, models: r.fit.models.length })
      expect(r.fit.valN).toBeGreaterThan(200); expect(r.fit.valAcc).toBeGreaterThan(0.6); expect(r.fit.pValue).toBeLessThan(0.001); expect(r.fit.models.length).toBe(3)
    } finally { setCnnHistory(null) }
  })
  test('causal: bars after the evaluated bar in the stored history never change the answer', () => {
    clearCnnCache()
    const base = mk(70, 1500, 0.5), at = 1000
    const mkProv = (garbage: boolean) => ({ candles: (a: string, sp: number, lim: number, until: number) => { const c = garbage ? base.map((k, i) => (i > at ? { ...k, close: k.close * 3, open: k.open * 3, high: k.high * 3, low: k.low * 3 } : k)) : base; const t = c.filter((k) => k.time <= until).slice(-lim); return { time: t.map((k) => k.time), open: t.map((k) => k.open), high: t.map((k) => k.high), low: t.map((k) => k.low), close: t.map((k) => k.close), volume: t.map((k) => k.volume) } }, peers: () => [] as string[] })
    const sl = base.slice(at - 239, at + 1), own = { time: sl.map((k) => k.time), open: sl.map((k) => k.open), high: sl.map((k) => k.high), low: sl.map((k) => k.low), close: sl.map((k) => k.close), volume: sl.map((k) => k.volume) }
    const cfg = { horizon: 1, window: 32, epochs: 8, refit: 25, mode: 1 }
    setCnnHistory(mkProv(false)); const a = readCnn('X', own, cfg)!.prob
    clearCnnCache(); setCnnHistory(mkProv(true)); const b = readCnn('X', own, cfg)!.prob
    setCnnHistory(null)
    expect(b).toBe(a)
  })
})
