import { test, expect } from 'bun:test'
import { labPrepare, type LabCache } from '../src/analytics/fuzzlab-lab'
import { labCatalog, runFuzz } from '../src/analytics/fuzzlab'
import type { Candle } from '../src/types'

function walk(n: number, seed = 7): Candle[] {
  let s = seed >>> 0, p = 100
  const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
  const out: Candle[] = []
  for (let i = 0; i < n; i++) { const o = p; p = Math.max(1, p + (r() - 0.5) * 0.6); out.push({ time: 1_700_000_000 + i * 60, open: o, high: Math.max(o, p) + r() * 0.1, low: Math.min(o, p) - r() * 0.1, close: p, volume: 100 + r() * 50 } as Candle) }
  return out
}
test('catalog lists the whole registry', () => { const c = labCatalog(); console.log('lab catalog size', c.length); expect(c.length).toBeGreaterThan(80) })
test('prepare every registry indicator: usable vs excluded', () => {
  const cs = walk(1500); const cache: LabCache = new Map(); let ok = 0; const bad: Record<string, number> = {}
  const t0 = Date.now()
  for (const e of labCatalog()) { const r = labPrepare(cs, e.id.slice(4), cache, 4000); if (r.ok) ok++; else { const k = (r.why ?? '').split('(')[0].trim(); bad[k] = (bad[k] ?? 0) + 1 } }
  console.log('usable', ok, 'excluded', bad, 'ms', Date.now() - t0)
  expect(ok).toBeGreaterThan(50)
}, 280000)
test('fuzz a few lab indicators on noise: no survivors, runs', async () => {
  const r = await runFuzz(walk(2500), { families: ['lab:rsi', 'lab:cci', 'lab:ema', 'lab:supertrend', 'lab:williams_fractal'] as any, expiryBars: [1, 3] })
  console.log('ok', r.ok, r.error, 'comps', r.components, 'skipped', JSON.stringify(r.labSkipped), 'survive', r.top.filter((t) => t.verdict === 'survives').length)
  expect(r.ok).toBe(true)
  expect(r.top.filter((t) => t.verdict === 'survives').length).toBe(0)
}, 120000)
import { registerCustomIndicator, listRegistry } from '../src/analytics/registry'
test('a look-ahead indicator is excluded as repainting', () => {
  registerCustomIndicator({ id: 'msl_cheat', name: 'cheat', category: 'momentum' as any, pane: 'sub', params: [], description: 'peeks', compute: (c) => ({ lines: [{ key: 'x', color: '#fff', values: c.map((_, i) => (i + 1 < c.length ? c[i + 1].close - c[i].close : NaN)) }] }) })
  const r = labPrepare(walk(1500), 'msl_cheat', new Map())
  console.log('cheat ->', r.ok, r.why); expect(r.ok).toBe(false); expect(r.why).toContain('repaints')
})

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) }
function planted(n: number, seed: number) {
  const r = rng(seed); const close: number[] = []; let p = 100
  for (let i = 0; i < n; i++) { p += (r() - 0.5) * 0.4; close.push(p) }
  const r2 = rng(seed + 7)
  for (let i = 30; i < n - 5; i++) {
    const m = close.slice(i - 10, i).reduce((a, b) => a + b, 0) / 10, m1 = close.slice(i - 11, i - 1).reduce((a, b) => a + b, 0) / 10
    if (close[i] > m && close[i - 1] <= m1 && r2() < 0.9) for (let k = 1; k <= 3; k++) for (let j = i + k; j < n; j++) close[j] += 0.25
  }
  return close.map((c, i) => ({ time: 1_700_000_000 + i * 60, open: i ? close[i - 1] : c, close: c, high: Math.max(c, i ? close[i - 1] : c) + 0.05, low: Math.min(c, i ? close[i - 1] : c) - 0.05, volume: 100 }))
}
test('repainting structure indicators are excluded, causal ones are kept', () => { for (const id of ['zigzag', 'pivot-points', 'fractals', 'pivots', 'smc']) { const r = labPrepare(planted(1500, 3) as any, id, new Map()); if (id === 'zigzag') expect(r.ok).toBe(false); if (id === 'pivot-points') expect(r.ok).toBe(true) } })
test('lab finds planted edge', async () => {
  const r = await runFuzz(planted(3500, 5) as any, { families: ['lab:ema-9', 'lab:sma', 'lab:cci', 'lab:rsi'] as any, expiryBars: [1, 3, 5] })
  console.log(r.top.slice(0, 3).map((t) => `${t.verdict} ${t.title} hold ${(t.holdout.winRate! * 100).toFixed(0)}%`).join('\n'))
  expect(r.top.some((t) => t.verdict === 'survives')).toBe(true)
}, 120000)
