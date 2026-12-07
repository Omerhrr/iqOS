import { test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { maSeries } from '../src/analytics/mamix'
import { bollinger } from '../src/analytics/indicators'
const SCRIPT = readFileSync(join(import.meta.dir, '../examples/bbma.msl'), 'utf8')
let s = 99; const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296)
const C: any[] = []; let p = 100, drift = 0
for (let i = 0; i < 2500; i++) { if (i % 60 === 0) drift = (rnd() - 0.5) * 0.4; const o = p; p = o + drift + (rnd() - 0.5) * 0.6; C.push({ time: 1_700_000_040 + i * 60, open: o, close: p, high: Math.max(o, p) + rnd() * 0.2, low: Math.min(o, p) - rnd() * 0.2, volume: 1 }) }
const run = (mode: string) => backtestMslScript(C, SCRIPT.replace('input mode = "Re-entry"', `input mode = "${mode}"`), { expiryBars: 5, warmupBars: 100 })
test('parses and trades in every mode', () => {
  for (const m of ['Re-entry', 'Extreme', 'MHV', 'Any']) { const r = run(m); console.log(m, r.ok, (r as any).error ?? '', r.trades?.length); expect((r as any).error).toBeUndefined(); expect(r.trades!.length).toBeGreaterThan(0) }
})
test('ind.maon matches a hand LWMA of the high', () => {
  const hi = C.map((c) => c.high), x = { open: [], high: hi, low: [], close: hi, volume: [] } as any
  const lw = maSeries('lwma', x, 5)
  const i = 300; let a = 0, w = 0; for (let k = 0; k < 5; k++) { a += (k + 1) * hi[i - 4 + k]; w += k + 1 }
  expect(lw[i]).toBeCloseTo(a / w, 9)
})
test('Extreme mode: every trade fires on a real extreme + candle in the right direction', () => {
  const hi = C.map((c) => c.high), lo = C.map((c) => c.low), cl = C.map((c) => c.close)
  const xh = { open: [], high: hi, low: lo, close: hi, volume: [] } as any, xl = { ...xh, close: lo }
  const fh = maSeries('lwma', xh, 5), fl = maSeries('lwma', xl, 5), bb = bollinger(cl, 20, 2)
  const r = run('Extreme'); let bad = 0
  for (const t of r.trades as any[]) { const k = t.index; const ok = t.direction === 'put' ? fh[k] >= bb.upper[k] && C[k].close < C[k].open : fl[k] <= bb.lower[k] && C[k].close > C[k].open; if (!ok) bad++ }
  console.log('Extreme trades', r.trades!.length, 'bad', bad); expect(bad).toBe(0)
})
