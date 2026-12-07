import { describe, it, expect } from 'bun:test'
import { STRATEGIES } from '../src/strategies/builtin'
import { strategyToMsl, MSL_CONVERTIBLE } from '../src/strategies/tomsl'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import type { Candle } from '../src/types'

function series(n: number): Candle[] {
  let s = 12345; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296
  let p = 1.1; const out: Candle[] = []
  for (let i = 0; i < n; i++) {
    const o = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004
    out.push({ time: 1_700_000_000 + i * 60, open: o, high: Math.max(o, c) + r() * 0.0008, low: Math.min(o, c) - r() * 0.0008, close: c, volume: 100 + r() * 50 } as Candle)
    p = c
  }
  return out
}
describe('strategy -> msl', () => {
  const candles = series(900)
  for (const id of MSL_CONVERTIBLE) {
    it(`${id} signals on the same bars`, () => {
      const def = STRATEGIES.find((s) => s.id === id)!
      const g = strategyToMsl(id, {}, 1)
      expect(g.ok).toBe(true)
      if (!g.ok) return
      const bt = backtestMslScript(candles, g.script, { expiryBars: 1, warmupBars: 60, runId: 't' })
      expect(bt.ok).toBe(true)
      if (!bt.ok) return
      const params: Record<string, number> = {}; for (const p of def.params) params[p.key] = Number(p.default)
      const want = new Map<number, string>()
      for (let i = 60; i < candles.length - 1; i++) { const ev = def.evaluate(candles.slice(0, i + 1), params); if (ev.direction !== 'none') want.set(i, ev.direction) }
      const got = new Map<number, string>(); for (const t of bt.trades) got.set(t.index, t.direction)
      const diff = [...want.keys()].filter((k) => got.get(k) !== want.get(k)).length + [...got.keys()].filter((k) => !want.has(k)).length
      console.log(id, 'want', want.size, 'got', got.size, 'diff', diff)
      expect(diff).toBe(0)
    })
  }
  it('non-convertible says so', () => { const g = strategyToMsl('markov-edge'); expect(g.ok).toBe(false) })
})
