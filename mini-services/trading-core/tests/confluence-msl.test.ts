// IQAIR//OS - tests: examples/confluence.msl (Triple Confluence) parses, runs, and trades only on real EMA crosses with a real nearby fractal
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import type { Candle } from '../src/types'
const SCRIPT = readFileSync(join(import.meta.dir, '../examples/confluence.msl'), 'utf8')
let s = 12345; const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296)
const T0 = 1_700_000_040
const C: Candle[] = []; let p = 100, drift = 0
for (let i = 0; i < 1500; i++) { if (i % 70 === 0) drift = (rnd() - 0.5) * 0.25; const o = p; p = o + drift + (rnd() - 0.5) * 0.5; C.push({ time: T0 + i * 60, open: o, close: p, high: Math.max(o, p) + rnd() * 0.15, low: Math.min(o, p) - rnd() * 0.15, volume: 1 }) }
const run = (extra: string) => backtestMslScript(C, extra + SCRIPT, { expiryBars: 5, warmupBars: 80 })
const r = run('')
console.log('ok', r.ok, r.error ?? '', 'trades', r.trades?.length, 'signals', (r as any).signals)
const r2 = backtestMslScript(C, SCRIPT.replace('input useFractal = true', 'input useFractal = false'), { expiryBars: 5, warmupBars: 80 })
console.log('no fractal: trades', r2.trades?.length, r2.error ?? '')
const r3 = backtestMslScript(C, SCRIPT.replace('input requireSweep = false', 'input requireSweep = true'), { expiryBars: 5, warmupBars: 80 })
console.log('require sweep: trades', r3.trades?.length, r3.error ?? '')
// reference: EMA crosses + RSI (python-free, simple)
const cl = C.map((c) => c.close)
const ema = (n: number) => { const a = 2 / (n + 1); let e = cl[0]; return cl.map((x, i) => (i ? (e = e + a * (x - e)) : e)) }
const e7 = ema(7), e14 = ema(14)
let up = 0, dn = 0
for (let i = 81; i < cl.length - 5; i++) { if (e7[i] > e14[i] && e7[i - 1] <= e14[i - 1]) up++; if (e7[i] < e14[i] && e7[i - 1] >= e14[i - 1]) dn++ }
console.log('raw EMA crosses (up/down) in range:', up, dn)
console.log(JSON.stringify(r2.trades?.[0]))
let bad = 0
for (const t of r2.trades ?? []) {
  const x: any = t; const i = x.index
  const side = x.direction
  // signal bar = the closed bar before the entry bar
  const k = i
  if (k < 2) continue
  const wantCall = e7[k] > e14[k] && e7[k - 1] <= e14[k - 1]
  const wantPut = e7[k] < e14[k] && e7[k - 1] >= e14[k - 1]
  if ((side === 'call' && !wantCall) || (side === 'put' && !wantPut)) bad++
}
console.log('trades whose side disagrees with the EMA cross on the signal bar:', bad, 'of', r2.trades?.length)
// fractal reference check: every trade of the fractal-on run must have a matching fractal near price (ATR approximated by the platform's own ind.atr -> use Wilder 14 here)
const tr = C.map((c, i) => i ? Math.max(c.high - c.low, Math.abs(c.high - C[i - 1].close), Math.abs(c.low - C[i - 1].close)) : c.high - c.low)
let a = tr.slice(1, 15).reduce((x, y) => x + y, 0) / 14; const atrs: number[] = []; for (let i = 0; i < C.length; i++) { if (i >= 15) a = (a * 13 + tr[i]) / 14; atrs.push(a) }
let nofrac = 0
for (const t of r.trades ?? []) {
  const k = (t as any).index, dir = (t as any).direction; let ok = false
  for (let b = 3; b <= 10; b++) { const j = k - (b - 1); // offset -b with -1 = k  => bar index k-b+1
    const lowOk = C[j].low < C[j - 1].low && C[j].low < C[j - 2].low && C[j].low < C[j + 1].low && C[j].low < C[j + 2].low
    const hiOk = C[j].high > C[j - 1].high && C[j].high > C[j - 2].high && C[j].high > C[j + 1].high && C[j].high > C[j + 2].high
    if (dir === 'call' && lowOk && Math.abs(C[k].close - C[j].low) <= 2.3 * atrs[k]) ok = true
    if (dir === 'put' && hiOk && Math.abs(C[k].close - C[j].high) <= 2.3 * atrs[k]) ok = true }
  if (!ok) nofrac++
}
console.log('fractal-on trades with no matching fractal found by the reference:', nofrac, 'of', r.trades?.length)

assert.equal(r.ok, true)
assert.ok((r2.trades?.length ?? 0) >= (r.trades?.length ?? 0), 'the fractal filter can only remove signals')
assert.ok((r3.trades?.length ?? 0) <= (r.trades?.length ?? 0), 'requiring a sweep can only remove signals')
assert.equal(bad, 0)
assert.equal(nofrac, 0)
console.log('confluence msl: ok')
