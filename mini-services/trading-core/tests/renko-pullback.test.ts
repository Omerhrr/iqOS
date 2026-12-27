import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { backtestMslScript } from '../src/analytics/mslbacktest'

const SRC = readFileSync(join(import.meta.dir, '..', 'examples', 'renko-pullback.msl'), 'utf8')
const bars = (close: number[]): any[] => close.map((c, i) => { const o = i ? close[i - 1] : c; return { time: 1_700_000_040 + i * 60, open: o, close: c, high: Math.max(o, c) + 0.1, low: Math.min(o, c) - 0.1, volume: 1 } })
/** signals on a path of brick-sized steps (brick = 1), as "candle:direction" */
const sig = (close: number[], inputs: Record<string, number> = {}) => {
  const r: any = backtestMslScript(bars(close), SRC, { expiryBars: 1, warmupBars: 70, runId: 'r', inputs: { brickSize: 1, ...inputs } })
  expect(r.ok).toBe(true)
  return r.trades.map((t: any) => `${t.index}:${t.direction}`)
}
// 80 candles of steady rise ending at 140, then the given moves, then a few flat candles
const path = (moves: number[]) => { const c = Array.from({ length: 80 }, (_, i) => 100.02 + i * 0.5 + 0.48); let x = Math.round(c[79]); c[79] = x; for (const m of moves) c.push((x += m)); for (let i = 0; i < 4; i++) c.push(x); return c }
const flip = (c: number[]) => c.map((x) => 300 - x)
const both = (moves: number[], at: number[]) => {
  expect(sig(path(moves))).toEqual(at.map((i) => `${i}:call`))
  expect(sig(flip(path(moves)))).toEqual(at.map((i) => `${i}:put`))
}
describe('renko-pullback.msl', () => {
  // a turn needs 2 bricks of movement and paints 1 brick, so 3 steps down = 2 red bricks; 2 steps up from the low = the green brick
  it('2 red bricks, then green: one signal, on the turning candle only', () => both([-1, -1, -1, 1, 1], [84]))
  it('3 red bricks, then green', () => both([-1, -1, -1, -1, 1, 1], [85]))
  it('1 red brick is too few, 4 are too many', () => { both([-1, -1, 1, 1], []); both([-1, -1, -1, -1, -1, 1, 1], []) })
  it('no turn yet = no trade; one brick up is not a turn', () => { both([-1, -1, -1], []); both([-1, -1, -1, 1], []) })
  it('the same pattern against the trend is ignored', () => {
    // long fall under the average, then a normal "2 red, green" pattern: no call
    const c = path([]); let x = c[c.length - 1]; for (let i = 0; i < 40; i++) c.push((x -= 0.5)); const n = c.length
    for (const m of [2, 1, -1, -1, -1, 1, 1]) c.push((x += m)); c.push(x, x)
    expect(sig(c).filter((s: string) => Number(s.split(':')[0]) >= n && s.endsWith('call'))).toEqual([])
  })
  it('automatic brick size works at any price scale and gives the same signals', () => {
    let s = 5; const r = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296)
    let x = 1000; const c = Array.from({ length: 1500 }, () => (x += (r() - 0.5) * 2))
    const run = (k: number) => (backtestMslScript(bars(c).map((b) => ({ ...b, open: b.open * k, close: b.close * k, high: b.high * k, low: b.low * k })), SRC, { expiryBars: 1, warmupBars: 120, runId: 'a' }) as any).trades
    expect(run(1).length).toBeGreaterThan(5)
    expect(run(1 / 1024).map((t: any) => t.index)).toEqual(run(1).map((t: any) => t.index))
  })
})
