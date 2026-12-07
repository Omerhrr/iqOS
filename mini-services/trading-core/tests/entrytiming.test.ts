import { describe, test, expect, beforeEach } from 'bun:test'
import { predictNominal, planEntry, DEFAULT_ENTRY_TIMING, normalizeEntryTiming } from '../src/analytics/entrytiming'
import { noteBrokerSample, brokerNowMs, resetBrokerClock, brokerClockInfo, noteOrderRtt, orderLeadMs } from '../src/lib/brokerclock'
const at = (min: number, sec: number, ms = 0): number => Date.UTC(2026, 10, 13, 10, min, sec, ms)
describe('predictNominal - the broker rule', () => {
  test('1 min landing at :20 runs 40 s (expires at the next :00)', () => { expect(predictNominal(at(5, 20), 1).remainingSec).toBe(40) })
  test('1 min landing at :00 runs 60 s', () => { expect(predictNominal(at(5, 0), 1).remainingSec).toBe(60) })
  test('1 min landing at :29 runs 31 s', () => { expect(predictNominal(at(5, 29), 1).remainingSec).toBe(31) })
  test('1 min landing at :30 jumps a boundary: runs 90 s', () => { const p = predictNominal(at(5, 30), 1); expect(p.remainingSec).toBe(90); expect(p.boundaryJumped).toBe(true) })
  test('1 min landing at :40 runs 80 s', () => { expect(predictNominal(at(5, 40), 1).remainingSec).toBe(80) })
  test('2 min landing at :20 runs 100 s (closest boundary to 120 s: 100 vs 160)', () => { expect(predictNominal(at(5, 20), 2).remainingSec).toBe(100) })
  test('5 min lands on a boundary 5 minutes out or one short', () => { const r = predictNominal(at(5, 5), 5).remainingSec; expect(r % 60).toBe(55) })
})
describe('planEntry', () => {
  const cfg = normalizeEntryTiming({ mode: 'wait', wantSec: 33, tolSec: 1 })
  test('want 33 s at :20 -> wait until it lands at :27', () => {
    const p = planEntry(at(5, 20), cfg, 1, 100)
    expect(p.ok).toBe(true); expect(p.runSec).toBe(33)
    expect(new Date(p.arrivalMs).getUTCSeconds()).toBe(27); expect(p.expiryMs).toBe(at(6, 0)); expect(p.sendAtMs).toBe(at(5, 27) - 100)
  })
  test('want 33 s at :28 -> already inside the window? no (too close) -> next minute :27', () => {
    const p = planEntry(at(5, 28), cfg, 1, 100)
    expect(p.expiryMs).toBe(at(7, 0)); expect(new Date(p.arrivalMs).getUTCSeconds()).toBe(27)
  })
  test('want 33 s at exactly :26.9 sends now', () => {
    const p = planEntry(at(5, 26, 900) - 100, cfg, 1, 100)
    expect(p.waitMs).toBeLessThanOrEqual(110)
  })
  test('nominal 1 min wanted -> lands on :00, runs 60 s', () => {
    const c = normalizeEntryTiming({ mode: 'wait', tolSec: 0 })
    const p = planEntry(at(5, 20), c, 1, 100)
    expect(p.runSec).toBe(60); expect(new Date(p.arrivalMs).getUTCSeconds()).toBe(0); expect(p.waitMs).toBeLessThan(41_000)
  })
  test('nominal 1 min with tolerance 5 enters straight away at :56 (runs 64? no: window 55..65)', () => {
    const c = normalizeEntryTiming({ mode: 'wait', tolSec: 5 })
    const p = planEntry(at(5, 58), c, 1, 0)
    expect(p.waitMs).toBe(0); expect(p.runSec).toBe(62)
  })
  test('anything below the floor is raised, never promised', () => {
    const c = normalizeEntryTiming({ mode: 'wait', wantSec: 10 })
    const p = planEntry(at(5, 0), c, 1, 0)
    expect(p.clamped).toBe(true); expect(p.runSec).toBeGreaterThanOrEqual(31)
  })
  test('a plan always lands on a boundary that is truly >30 s away', () => {
    for (let s = 0; s < 60; s++) for (const want of [33, 45, 60, 90, 120]) {
      const p = planEntry(at(5, s, 123), normalizeEntryTiming({ mode: 'wait', wantSec: want, tolSec: 1 }), 1, 150)
      expect(p.ok).toBe(true)
      expect(p.expiryMs % 60000).toBe(0)
      expect((p.expiryMs - p.arrivalMs) / 1000).toBeGreaterThan(30)
      expect(Math.abs((p.expiryMs - p.arrivalMs) / 1000 - Math.max(want, 32))).toBeLessThanOrEqual(1.05)
      expect(p.waitMs).toBeLessThanOrEqual(61_000)
    }
  })
  test('over 5 minutes is refused', () => { expect(planEntry(at(5, 0), normalizeEntryTiming({ mode: 'wait', wantSec: 400 }), 1, 0).ok).toBe(false) })
})
describe('broker clock', () => {
  beforeEach(() => resetBrokerClock())
  test('keeps the lowest-latency sample as the offset', () => {
    const t = Date.now()
    noteBrokerSample(t + 5000 + 40, t, t + 80)   // rtt 80 -> off 5000
    noteBrokerSample(t + 5000 + 400, t, t + 900) // rtt 900 (noisy) -> off 4950, ignored
    expect(brokerClockInfo().offsetMs).toBe(5000)
    expect(Math.abs(brokerNowMs() - (Date.now() + 5000))).toBeLessThan(5)
  })
  test('order lead adapts to measured round trips', () => { for (let i = 0; i < 30; i++) noteOrderRtt(200); expect(orderLeadMs()).toBeGreaterThan(90); expect(orderLeadMs()).toBeLessThan(110) })
})
