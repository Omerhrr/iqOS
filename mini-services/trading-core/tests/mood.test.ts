import { test, expect } from 'bun:test'
import { moodSeries, MoodService } from '../src/plugins/mood'
import { computeMslIndicator } from '../src/analytics/mslindicator'
const bars = Array.from({ length: 30 }, (_, i) => ({ time: 1700000000 + i * 60, open: 100, high: 101, low: 99, close: 100, volume: 1 }))
test('series: each bar reads the latest sample at/before its close; NaN before the first', () => {
  const h = [{ t: 1700000000 + 5 * 60 + 10, call: 27 }, { t: 1700000000 + 10 * 60 + 30, call: 60 }]
  const s = moodSeries(h, bars.map((b) => b.time), 60)
  expect(Number.isNaN(s.call[4])).toBe(true)
  expect(s.call[5]).toBe(27)            // bar 5 closes at +360s, sample at +310s
  expect(s.put[5]).toBe(73)
  expect(s.call[9]).toBe(27)
  expect(s.call[10]).toBe(60)           // bar 10 closes +660, sample at +630
  expect(s.call[29]).toBe(60)
})
test('ind.mood() in a script', async () => {
  const svc = new MoodService() as any
  svc.market = { mode: 'sim', liveUrl: '', activeAsset: 'EURUSD' }
  svc.ctx = { log() {} }
  svc.hist.set('EURUSD', [{ t: 1700000000, call: 30 }, { t: 1700000000 + 20 * 60, call: 80 }])
  const { setMoodResolver } = await import('../src/analytics/strategylang')
  setMoodResolver((a, s) => svc.resolve(a, s))
  const out = computeMslIndicator(bars as any, 'plot.title("m")\nplot.pane("sub")\nlet m = ind.mood("EURUSD")\nplot.line("call", m.call)\nplot.line("bias", m.bias)\n', {}, 'm')
  expect(out.lines[0].values[5]).toBe(30)
  expect(out.lines[0].values[29]).toBe(80)
  expect(out.lines[1].values[29]).toBe(60)
})
test('no recorded sentiment gives a clear error', async () => {
  const svc = new MoodService() as any
  svc.market = { mode: 'sim', liveUrl: '', activeAsset: 'EURUSD' }
  const { setMoodResolver } = await import('../src/analytics/strategylang')
  setMoodResolver((a, s) => svc.resolve(a, s))
  expect(() => computeMslIndicator(bars as any, 'plot.title("m")\nplot.pane("sub")\nlet m = ind.mood("GBPUSD")\nplot.line("c", m.call)\n', {}, 'm2')).toThrow(/no sentiment/)
})
test('crowd record: the OTC list is sampled without anyone watching, one point a minute when it moves, one every ten when not', async () => {
  const svc = new MoodService() as any
  svc.market = { mode: 'live', liveUrl: 'http://x', activeAsset: 'EURUSD' }
  svc.ctx = { use: () => { throw new Error('none') } }
  svc.recorded = new Set(['USDCOP', 'CT=F'])
  const f = globalThis.fetch; let asked = '', call = 60, ts = 1_700_000_000
  globalThis.fetch = (async (u: any) => { asked = decodeURIComponent(String(u)); return new Response(JSON.stringify({ ok: true, moods: { USDCOP: { call, ts, history: [[ts - 30, call], [ts, call]] }, EURUSD: { call, ts, history: [] } } })) }) as any
  try {
    for (let i = 0; i <= 120; i++) { if (i === 60) call = 70; await svc.sweep(); ts += 10 }   // 20 minutes: 60 for ten, then 70
    for (let i = 0; i < 12; i++) { call = 40 + i; await svc.sweep(); ts += 10 }                 // two minutes of constant change
  } finally { globalThis.fetch = f }
  expect(asked.endsWith('assets=EURUSD,USDCOP,CT=F')).toBe(true)
  const h = svc.history('USDCOP')
  expect(h.length).toBeGreaterThanOrEqual(5); expect(h.length).toBeLessThanOrEqual(7)
  expect(h.every((x: any, i: number) => !i || x.t - h[i - 1].t >= 55)).toBe(true)
  expect(svc.history('EURUSD').length).toBeGreaterThan(60)      // a watched real pair keeps its fine sampling
})
