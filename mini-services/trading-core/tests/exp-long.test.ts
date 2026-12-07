import { test, expect } from 'bun:test'
import { runFuzz } from '../src/analytics/fuzzlab'
let s = 3; const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
const C: any[] = []; let p = 100
for (let i = 0; i < 4000; i++) { const o = p; p += (r() - 0.5) * 0.4; C.push({ time: 1_700_000_000 + i * 60, open: o, close: p, high: Math.max(o, p) + 0.05, low: Math.min(o, p) - 0.05, volume: 1 }) }
test('15/30/45/60 expiries run, verify against MSL and report the right minutes', async () => {
  const res = await runFuzz(C, { families: ['rsi', 'macross'], expiryBars: [15, 30, 45, 60], thin: 3, minTrainTrades: 15, minHoldoutTrades: 10 })
  console.log(res.ok, res.error, res.top.map((t) => `${t.expiryBars}b/${t.expiryMin}m ${t.verifiedWithMsl?.match}`).join(' | '))
  expect(res.ok).toBe(true)
  for (const t of res.top) { expect([15, 30, 45, 60]).toContain(t.expiryBars); expect(t.expiryMin).toBe(t.expiryBars); expect(t.msl).toContain(`expiry = ${t.expiryBars}`); if (t.verifiedWithMsl) expect(t.verifiedWithMsl.match).toBe(true) }
}, 120000)
