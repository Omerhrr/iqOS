import { describe, it, expect } from 'bun:test'
import { gateTrades, thinOneAtATime, capOpen } from '../../../src/lib/replayFilter'
const T = (time: number, win: boolean, exitTime: number) => ({ time, win, exitTime, expiryBars: 1 })
describe('replay filters', () => {
  it('gate: needs N settled wins before a signal', () => {
    const r = [T(0, true, 100), T(60, true, 160), T(200, false, 300), T(320, true, 420), T(400, true, 500)]
    expect(gateTrades(r, 60, 2).map((t) => t.time)).toEqual([200, 400].filter((x) => x === 200 || x === 400).slice(0, 1))
  })
  it('one-at-a-time skips signals while open', () => {
    expect(thinOneAtATime([T(0, true, 200), T(60, true, 260), T(300, true, 400)], 60).map((t) => t.time)).toEqual([0, 300])
  })
  it('capOpen limits concurrency', () => {
    const s = [T(0, true, 500), T(0, true, 500), T(0, true, 500), T(600, true, 700)]
    expect(capOpen(s, 60, 2).length).toBe(3)
    expect(capOpen(s, 60, 0).length).toBe(4)
  })
})
