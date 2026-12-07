// IQAIR//OS - tests: timing.runs / toBoundary / entryIn / entryOk / iqClock / iqHour (the broker-clock reads) through the real MSL evaluator
import assert from 'node:assert/strict'
import type { Candle } from '../src/types'
import { evaluateStrategyScript, parseStrategyScript, clearMslState, type MslSeriesCtx } from '../src/analytics/strategylang'
import { resetBrokerClock, setIqZoneHours } from '../src/lib/brokerclock'

const T0 = 1_700_000_040
const rng = (seed: number) => { let s = seed; return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296) }
const C: Candle[] = (() => { const r = rng(9), out: Candle[] = []; let x = 100; for (let i = 0; i < 80; i++) { const o = x; x += (r() - 0.5) * 0.4; out.push({ time: T0 + i * 60, open: o, close: x, high: Math.max(o, x) + 0.05, low: Math.min(o, x) - 0.05, volume: 1 }) } return out })()
const series: MslSeriesCtx = { open: C.map((c) => c.open), high: C.map((c) => c.high), low: C.map((c) => c.low), close: C.map((c) => c.close), volume: C.map((c) => c.volume), time: C.map((c) => c.time) } as MslSeriesCtx
let pass = 0, total = 0
const test = (n: string, f: () => void) => { total++; try { f(); console.log('ok ', n); pass++ } catch (e) { console.log('FAIL', n, (e as Error).message) } }
const at = (min: number, sec: number): number => Date.UTC(2026, 10, 13, 10, min, sec, 0)
const val = (expr: string, nowMs: number): number => {
  const p = parseStrategyScript(`call when true\nconfidence = ${expr}`)
  if (!p.ok) throw new Error('parse: ' + JSON.stringify(p))
  clearMslState('et')
  const r = evaluateStrategyScript(p.ast, {}, undefined, series, undefined, { nowMs, ticks: [{ ts: nowMs, price: 100 }] }, { keyPrefix: 'et', barTimeSec: C[C.length - 1].time })
  return r.confidence as number
}
resetBrokerClock()
test('runs(1) at :20 is 40 s, at :40 is 80 s, at :29 is 31 s', () => { assert.equal(val('timing.runs(1)', at(5, 20)), 40); assert.equal(val('timing.runs(1)', at(5, 40)), 80); assert.equal(val('timing.runs(1)', at(5, 29)), 31) })
test('toBoundary at :20 is 40', () => assert.equal(val('timing.toBoundary()', at(5, 20)), 40))
test('entryIn(33) at :20 waits about 7 s; at :27 is 0', () => { const w = val('timing.entryIn(33, 0)', at(5, 20)); assert.ok(w > 6 && w < 7.2, String(w)); assert.equal(val('timing.entryIn(33, 1)', at(5, 27)), 0) })
test('entryOk(33,1) is 1 only around :27', () => { assert.equal(val('timing.entryOk(33, 1)', at(5, 27)), 1); assert.equal(val('timing.entryOk(33, 1)', at(5, 10)), 0); assert.equal(val('timing.entryOk(33, 1)', at(5, 45)), 0) })
test('iqHour follows the zone, same instant', () => { setIqZoneHours(1); assert.equal(val('timing.iqHour()', at(5, 0)), 11); setIqZoneHours(0); assert.equal(val('timing.iqHour()', at(5, 0)), 10); setIqZoneHours(1) })
console.log(`${pass}/${total} passed`)
if (pass !== total) process.exit(1)
