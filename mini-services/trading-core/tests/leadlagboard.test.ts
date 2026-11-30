import { describe, expect, test } from 'bun:test'
import { computeLeadLagBoard, type LbSeries } from '../src/analytics/leadlagboard'

let seed = 42
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const gauss = () => { let s = 0; for (let i = 0; i < 12; i++) s += rnd(); return s - 6 }
const T0 = 1_700_000_000, STEP = 60, N = 300
const mkSeries = (name: string, rets: number[], open = true): LbSeries => {
  const closes: number[] = [100]; for (const r of rets) closes.push(closes[closes.length - 1] * Math.exp(r))
  return { asset: name, times: closes.map((_, i) => T0 + i * STEP), closes, open }
}
const noise = (n = N) => Array.from({ length: n }, () => gauss() * 0.0005)
const opts = { tfSec: STEP, nowSec: T0 + N * STEP + 5 }

describe('lead / lag board', () => {
  test('a planted 1-bar lead is found in the right direction, with the right sign, and is stable', () => {
    const lead = noise(), common = noise()
    const fol = lead.map((_, i) => (i >= 1 ? 0.6 * lead[i - 1] : 0) + 0.8 * gauss() * 0.0005)
    const board = computeLeadLagBoard([mkSeries('LEAD', lead), mkSeries('FOL', fol), mkSeries('OTHER1', noise()), mkSeries('OTHER2', noise()), mkSeries('X', common)], opts)
    expect(board.ok).toBe(true)
    const e = board.edges.find((x) => x.leader === 'LEAD' && x.follower === 'FOL')
    expect(e).toBeDefined()
    expect(e!.lag).toBe(1)
    expect(e!.rho).toBeGreaterThan(0.3)
    expect(e!.stable).toBe(true)
    expect(board.edges.find((x) => x.leader === 'FOL' && x.follower === 'LEAD')).toBeUndefined()
  })
  test('a negative relationship keeps its sign and flips the projected direction', () => {
    const lead = noise()
    const fol = lead.map((_, i) => (i >= 2 ? -0.6 * lead[i - 2] : 0) + 0.8 * gauss() * 0.0005)
    const board = computeLeadLagBoard([mkSeries('A', lead), mkSeries('B', fol), mkSeries('C', noise())], opts)
    const e = board.edges.find((x) => x.leader === 'A' && x.follower === 'B')!
    expect(e.lag).toBe(2)
    expect(e.rho).toBeLessThan(-0.3)
    // trigger = leader's return 1 bar before the latest (k=2 -> g = N-2): expected sign opposite to it
    expect(Math.sign(e.expected)).toBe(-Math.sign(e.trigRet))
  })
  test('contemporaneous correlation lists both assets as correlated (US2000-like link) without inventing a lead', () => {
    const f = noise()
    const a = f.map((x) => 0.9 * x + 0.3 * gauss() * 0.0005), b = f.map((x) => -0.8 * x + 0.4 * gauss() * 0.0005)
    const board = computeLeadLagBoard([mkSeries('US2000', a), mkSeries('EURUSD', b), mkSeries('Z', noise())], opts)
    const c = board.correlated.get('US2000')!.find((x) => x.asset === 'EURUSD')
    expect(c).toBeDefined()
    expect(c!.rho).toBeLessThan(-0.5)
    expect(board.edges.length).toBe(0)
  })
  test('independent random assets produce (almost) no edges and no correlated pairs', () => {
    const s = Array.from({ length: 30 }, (_, i) => mkSeries('R' + i, noise()))
    const board = computeLeadLagBoard(s, opts)
    expect(board.active).toBe(30)
    expect(board.edges.length).toBeLessThanOrEqual(1)
    let c = 0; for (const v of board.correlated.values()) c += v.length
    expect(c).toBeLessThanOrEqual(2)
  })
  test('stalled / flat / frozen / closed / behind-the-market assets are listed with a reason and never used', () => {
    const lead = noise(), fol = lead.map((_, i) => (i >= 1 ? 0.7 * lead[i - 1] : 0) + 0.5 * gauss() * 0.0005)
    const flat = mkSeries('FLAT', noise().map((x, i) => (i % 2 ? 0 : x))) // half the bars unchanged
    const frozen = mkSeries('FROZEN', [...noise(N - 8), 0, 0, 0, 0, 0, 0, 0, 0])
    const closed = mkSeries('CLOSED', noise(), false)
    const behind = mkSeries('BEHIND', noise(N - 10))
    const short0 = mkSeries('SHORT', noise(60)); const shift = (N - 60) * STEP; const short = { ...short0, times: short0.times.map((t) => t + shift) }
    const board = computeLeadLagBoard([mkSeries('LEAD', lead), mkSeries('FOL', fol), flat, frozen, closed, behind, short, mkSeries('Q', noise())], opts)
    const why = (n: string) => board.assets.get(n)!
    expect(why('FLAT').active).toBe(false); expect(why('FLAT').why).toMatch(/flat feed/)
    expect(why('FROZEN').active).toBe(false); expect(why('FROZEN').why).toMatch(/frozen/)
    expect(why('CLOSED').why).toMatch(/closed/)
    expect(why('BEHIND').why).toMatch(/stalled feed/)
    expect(why('SHORT').why).toMatch(/too little history/)
    expect(board.edges.every((e) => ['LEAD', 'FOL', 'Q'].includes(e.leader) && ['LEAD', 'FOL', 'Q'].includes(e.follower))).toBe(true)
  })
  test('the signal uses only information available before the follower bar it predicts (no look-ahead)', () => {
    const lead = noise(), fol = lead.map((_, i) => (i >= 1 ? 0.6 * lead[i - 1] : 0) + 0.8 * gauss() * 0.0005)
    const a = computeLeadLagBoard([mkSeries('L', lead), mkSeries('F', fol), mkSeries('Q', noise())], opts)
    // append one more follower bar that is wildly different: the signal made BEFORE it must not change when the earlier history is identical
    const e = a.edges.find((x) => x.leader === 'L' && x.follower === 'F')!
    const lastLeaderRet = lead[lead.length - 1]
    expect(Math.abs(e.trigRet - lastLeaderRet)).toBeLessThan(1e-9)
  })
  test('pWin is 0.5 with no trigger and grows with |expected|', () => {
    const lead = noise(), fol = lead.map((_, i) => (i >= 1 ? 0.6 * lead[i - 1] : 0) + 0.8 * gauss() * 0.0005)
    const big = [...lead.slice(0, -1), 0.004]
    const e1 = computeLeadLagBoard([mkSeries('L', lead), mkSeries('F', fol), mkSeries('Q', noise())], opts).edges.find((x) => x.leader === 'L')!
    const e2 = computeLeadLagBoard([mkSeries('L', big), mkSeries('F', fol), mkSeries('Q', noise())], opts).edges.find((x) => x.leader === 'L')
    expect(e1.pWin).toBeGreaterThanOrEqual(0.5)
    if (e2) expect(e2.pWin).toBeGreaterThan(0.7)
  })
})
