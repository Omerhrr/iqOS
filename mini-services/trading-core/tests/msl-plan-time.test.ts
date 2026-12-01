import { describe, expect, test } from 'bun:test'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import type { Candle } from '../src/types'

function series(n: number): Candle[] {
  let p = 100, x = 7
  const out: Candle[] = []
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2147483648
    const o = p; p = p + ((x / 2147483648) - 0.5)
    out.push({ time: 1_700_000_000 + i * 300, open: o, high: Math.max(o, p) + 0.1, low: Math.min(o, p) - 0.1, close: p, volume: 1 } as Candle)
  }
  return out
}
const script = 'call when ind.rsi(14)[-1] < 45\nput when ind.rsi(14)[-1] > 55\nconfidence = 55\nexpiry = 15'
const base = { scriptExpiry: { barSeconds: 300 }, payout: 0.85, barSeconds: 300 }
describe('msl backtest: time filter + compounding', () => {
  const c = series(1500)
  const flat = backtestMslScript(c, script, base)
  test('baseline trades', () => expect(flat.trades.length).toBeGreaterThan(50))
  test('time filter drops trades and counts them', () => {
    const r = backtestMslScript(c, script, { ...base, timeFilter: { hourFrom: 8, hourTo: 12 } })
    expect(r.trades.length).toBeLessThan(flat.trades.length)
    expect(r.skippedByTime).toBe(flat.trades.length - r.trades.length)
    for (const t of r.trades) { const h = new Date((t.time + 300) * 1000).getUTCHours(); expect(h >= 8 && h <= 12).toBe(true) }
  })
  test('compounding replays the ladder', () => {
    const r = backtestMslScript(c, script, { ...base, stakePlan: { kind: 'compound', base: 1, rollPct: 100, stopOnLoss: false } as never })
    expect(r.compound).toBeDefined()
    expect(r.trades[0].stake).toBe(1)
    expect(r.trades.length).toBe(r.compound!.taken)
  })
  test('stopOnLoss halts after first loss', () => {
    const r = backtestMslScript(c, script, { ...base, stakePlan: { kind: 'compound', base: 1, rollPct: 100, stopOnLoss: true } as never })
    expect(r.compound!.halted).toBe(true)
    expect(r.compound!.taken + r.compound!.skippedHalted).toBe(flat.trades.length)
  })
})
