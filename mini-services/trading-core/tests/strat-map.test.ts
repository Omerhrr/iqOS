import { test, expect } from 'bun:test'
import { backtest } from '../src/strategies/backtest'
import { STRATEGIES, defaultParams } from '../src/strategies/builtin'
function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) }
test('entryTs maps to the signal bar: win flag equals the price move from that bar', () => {
  const r = rng(31); let p = 100
  const candles = Array.from({ length: 1800 }, (_, i) => { const o = p; const c = o + (r() - 0.5) * 0.4; p = c; return { time: 1_700_000_000 + i * 60, open: o, high: Math.max(o, c) + 0.05, low: Math.min(o, c) - 0.05, close: c, volume: 1 } })
  const s = STRATEGIES.find((x) => x.id === 'rsi-reversion')!
  const e = 3
  const bt = backtest(candles, 'T', '1m', { strategy: s.id, params: defaultParams(s), mode: 'binary', expiryBars: e, warmupBars: 220 })
  const at = new Map(candles.map((c, i) => [c.time, i]))
  let ok = 0, bad = 0, miss = 0
  for (const t of bt.trades) {
    if (t.status === 'push' || t.entryTs === undefined) continue
    const i = at.get(t.entryTs - 60)
    if (i === undefined) { miss++; continue }
    const dir = t.side === 'call' ? 1 : -1
    const won = (candles[i + e].close - candles[i].close) * dir > 0
    if (won === (t.status === 'won')) ok++; else bad++
  }
  console.log({ trades: bt.trades.length, ok, bad, miss })
  expect(bad).toBe(0)
  expect(ok).toBeGreaterThan(20)
})
