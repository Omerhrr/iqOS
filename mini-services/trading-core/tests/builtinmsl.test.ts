import { test, expect } from 'bun:test'
import { REGISTRY } from '../src/analytics/registry'
import { builtinMslSource } from '../src/analytics/builtinmsl'
import { computeMslIndicator, readMslIndicatorMeta, activeFullCandles } from '../src/analytics/mslindicator'
import { setBuiltinIndicatorResolver } from '../src/analytics/strategylang'
import { installBuiltinResolver } from '../src/plugins/mslcustom'
import { performance } from 'node:perf_hooks'

const candles = Array.from({ length: 500 }, (_, i) => { const x = 100 + Math.sin(i / 9) * 5 + Math.sin(i / 3) * 1.5; return { time: 1700000000 + i * 60, open: x - 0.3, high: x + 0.9, low: x - 0.8, close: x + (i % 3 ? 0.2 : -0.2), volume: 100 + (i * 7) % 50 } })

test('every built-in has MSL source that reproduces the engine', () => {
  installBuiltinResolver()
  const bad: string[] = []
  const tiers: Record<string, number> = { native: 0, formula: 0, bridge: 0 }
  for (const d of REGISTRY) {
    const p: Record<string, number> = {}
    for (const q of d.params) p[q.key] = q.default
    const sample = d.compute(candles as any, p)
    const src = builtinMslSource(d, sample)
    tiers[src.tier]++
    const meta = readMslIndicatorMeta(src.source)
    if (!meta.ok) { bad.push(`${d.id}: parse ${meta.error}`); continue }
    let got
    try { got = computeMslIndicator(candles as any, src.source, {}, 'bt:' + d.id) } catch (e) { bad.push(`${d.id}: run ${String(e).slice(0, 100)}`); continue }
    const n = Math.min(got.lines.length, sample.lines.length)
    if (got.lines.length !== sample.lines.length) { bad.push(`${d.id}: ${got.lines.length} lines vs ${sample.lines.length}`); continue }
    for (let k = 0; k < n; k++) {
      let worst = 0
      for (let i = 150; i < candles.length; i++) {
        const a = got.lines[k].values[i], b = sample.lines[k].values[i]
        if (!Number.isFinite(a) && !Number.isFinite(b)) continue
        if (!Number.isFinite(a) || !Number.isFinite(b)) { worst = Infinity; break }
        worst = Math.max(worst, Math.abs(a - b) / (Math.abs(b) + 1e-9))
      }
      if (worst > 1e-6) bad.push(`${d.id}[${sample.lines[k].key}] ${src.tier} differs ${worst}`)
    }
  }
  console.log(JSON.stringify(tiers))
  console.log(bad.join('\n'))
  expect(bad).toEqual([])
  void activeFullCandles; void setBuiltinIndicatorResolver; void performance
}, 120000)
test('fractals MSL source marks the same bars as the engine', () => {
  installBuiltinResolver()
  const d = REGISTRY.find((x) => x.id === 'fractals')!
  const sample = d.compute(candles as any, { wing: 2 })
  const got = computeMslIndicator(candles as any, builtinMslSource(d, sample).source, {}, 'fr')
  const key = (m: any) => `${m.time}|${m.shape}`
  const want = new Set((sample.markers ?? []).map(key))
  const have = new Set((got.markers ?? []).map(key))
  expect(want.size).toBeGreaterThan(10)
  for (const k of want) expect(have.has(k)).toBe(true)
  for (const k of have) expect(want.has(k)).toBe(true)
})
test('bridge on the full set is fast enough', () => {
  installBuiltinResolver()
  const big = Array.from({ length: 1500 }, (_, i) => { const x = 100 + Math.sin(i / 9) * 5; return { time: 1700000000 + i * 60, open: x, high: x + 1, low: x - 1, close: x + 0.1, volume: 10 } })
  for (const id of ['tsk', 'supertrend', 'ichimoku', 'zigzag']) {
    const d = REGISTRY.find((x) => x.id === id)!
    const sample = d.compute(big as any, Object.fromEntries(d.params.map((p) => [p.key, p.default])))
    const t = performance.now()
    computeMslIndicator(big as any, builtinMslSource(d, sample).source, {}, 'sp:' + id)
    expect(performance.now() - t).toBeLessThan(5000)
  }
}, 30000)
import { BUILTIN_CHART_SOURCES } from '../src/analytics/builtincharts'
import { computeMslChartType } from '../src/analytics/mslindicator'
test('built-in chart sources: candles identity, heikin matches the textbook', () => {
  const cand = BUILTIN_CHART_SOURCES.find((c) => c.id === 'candles')!
  const a = computeMslChartType(candles as any, cand.source, {})
  expect(a[10].close).toBe(candles[candles.length - a.length + 10].close)
  const ha = BUILTIN_CHART_SOURCES.find((c) => c.id === 'heikin')!
  const b = computeMslChartType(candles as any, ha.source, {})
  // textbook HA over the SAME window the script saw (it starts at the first bar of the window)
  const w = candles.slice(candles.length - b.length)
  let po = 0, pc = 0
  w.forEach((c, i) => {
    const hc = (c.open + c.high + c.low + c.close) / 4
    const ho = i === 0 ? (c.open + c.close) / 2 : (po + pc) / 2
    po = ho; pc = hc
    expect(b[i].close).toBeCloseTo(hc, 9); expect(b[i].open).toBeCloseTo(ho, 9)
    expect(b[i].high).toBeCloseTo(Math.max(c.high, ho, hc), 9)
  })
})
