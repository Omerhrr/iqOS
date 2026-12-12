import { describe, it, expect } from 'bun:test'
import { simulateBalance } from '../../../src/lib/replayBalance'

const mk = (i: number, win: boolean, expBars = 1) => ({ time: i * 600, win, expiryBars: expBars, exitTime: i * 600 + 600 + 60 })
const o = { useBal: true, startBal: 100, compound: false, stakePct: 10, stake: 10, payoutPct: 85, barSec: 600 }
describe('replay balance', () => {
  it('off: every trade gets the fixed stake, nothing is skipped', () => {
    const t = [mk(0, false), mk(1, false)]
    const r = simulateBalance(t, { ...o, useBal: false })
    expect([...r.info.values()].every((x) => x.stake === 10 && !x.skipped)).toBe(true)
    expect(r.wipedAt).toBeNull()
  })
  it('fixed stake: ten straight losses on a 100 balance wipe it out and later signals are skipped', () => {
    const t = Array.from({ length: 14 }, (_, i) => mk(i, false))
    const r = simulateBalance(t, o)
    expect(r.wipedAt).not.toBeNull()
    const placed = [...r.info.values()].filter((x) => !x.skipped).length
    expect(placed).toBe(10)
    expect([...r.info.values()].slice(10).every((x) => x.skipped)).toBe(true)
  })
  it('compounding: stake follows the balance, grows after a win, and never wipes on losses alone as fast', () => {
    const t = [mk(0, true), mk(1, true), mk(2, false)]
    const r = simulateBalance(t, { ...o, compound: true, stakePct: 10 })
    const st = [...r.info.values()].map((x) => x.stake)
    expect(st[0]).toBe(10)            // 10% of 100
    expect(st[1]).toBeGreaterThan(st[0]) // after a 0.85 win the balance is 108.5 -> 10.85
    const c = simulateBalance(Array.from({ length: 40 }, (_, i) => mk(i, false)), { ...o, compound: true, stakePct: 10 })
    expect([...c.info.values()].filter((x) => !x.skipped).length).toBeGreaterThan(10) // 10% of a shrinking balance lasts far longer than a fixed 10
  })
  it('a stake is capped at the cash left, and overlapping open trades reserve cash', () => {
    const t = [{ time: 0, win: false, expiryBars: 1, exitTime: 5000 }, { time: 10, win: false, expiryBars: 1, exitTime: 5000 }]
    const r = simulateBalance(t, { ...o, startBal: 15, stake: 10 })
    const [a, b] = [...r.info.values()]
    expect(a.stake).toBe(10); expect(b.stake).toBe(5)
  })
})
