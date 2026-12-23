import { test, expect } from 'bun:test'
import { MoodService } from '../src/plugins/mood'
import { computeMslIndicator } from '../src/analytics/mslindicator'
const bars = Array.from({ length: 30 }, (_, i) => ({ time: 1700000000 + i * 60, open: 100, high: 101, low: 99, close: 100, volume: 1 }))
const mk = () => {
  const svc = new MoodService() as any
  svc.market = { mode: 'sim', liveUrl: '', activeAsset: 'USDJPY' }
  svc.ctx = { log() {} }
  return svc
}
test('ind.moodFx() reads the forex BUY/SELL history, separate from the binary ind.mood()', async () => {
  const svc = mk()
  svc.fxHist.set('USDJPY', [{ t: 1700000000, call: 40 }, { t: 1700000000 + 20 * 60, call: 70 }])
  svc.hist.set('USDJPY', [{ t: 1700000000, call: 90 }])
  const { setMoodFxResolver, setMoodResolver } = await import('../src/analytics/strategylang')
  setMoodFxResolver((a, s) => svc.resolve(a, s, true))
  setMoodResolver((a, s) => svc.resolve(a, s))
  const out = computeMslIndicator(bars as any, 'plot.title("m")\nplot.pane("sub")\nlet f = ind.moodFx("USDJPY")\nlet b = ind.mood("USDJPY")\nplot.line("buy", f.buy)\nplot.line("sell", f.sell)\nplot.line("call", f.call)\nplot.line("bin", b.call)\nplot.line("bias", f.bias)\n', {}, 'm')
  expect(out.lines[0].values[5]).toBe(40)
  expect(out.lines[0].values[29]).toBe(70)
  expect(out.lines[1].values[29]).toBe(30)
  expect(out.lines[2].values[29]).toBe(70) // .call = alias of .buy
  expect(out.lines[3].values[29]).toBe(90) // the binary crowd is untouched
  expect(out.lines[4].values[29]).toBe(40)
})
test('the batch pull records the margin reading into the forex history only', async () => {
  const svc = mk()
  svc.market = { mode: 'live', liveUrl: 'http://x', activeAsset: 'USDJPY' }
  const real = globalThis.fetch
  ;(globalThis as any).fetch = async () => ({ ok: true, json: async () => ({ ok: true, data: { moods: { USDJPY: { call: null, margin: 43.5, ts: null, history: [] } } } }) })
  try {
    expect(await svc.pullBatch(['USDJPY'])).toBe(true)
  } finally { globalThis.fetch = real }
  expect(svc.history('USDJPY', true).at(-1).call).toBe(43.5)
  expect(svc.history('USDJPY').length).toBe(0)
})
test('no forex sentiment recorded gives a clear error', async () => {
  const svc = mk()
  const { setMoodFxResolver } = await import('../src/analytics/strategylang')
  setMoodFxResolver((a, s) => svc.resolve(a, s, true))
  expect(() => computeMslIndicator(bars as any, 'plot.title("m")\nplot.pane("sub")\nlet f = ind.moodFx("USDJPY")\nplot.line("x", f.buy)\n', {}, 'm')).toThrow()
})
