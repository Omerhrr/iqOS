import { describe, it, expect } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'

const N = 30
const close = Array.from({ length: N }, (_, i) => 100 + i)
const ser: any = { open: close.map((c) => c - 0.5), high: close.map((c) => c + 1), low: close.map((c) => c - 1), close, volume: close.map(() => 1), time: close.map((_, i) => 1_700_000_040 + i * 60) }

const run = (src: string) => {
  const P: any = parseStrategyScript(src)
  expect(P.ok).toBe(true)
  return evaluateStrategyScript(P.ast, {}, undefined, ser) as any
}

describe('draw.column', () => {
  it('draws a floating column per call with resolved time, ordered top/bottom and colour', () => {
    const r = run('draw.column(105, 100, 0, "#10b981", "up")\ndraw.column(90, 95, 3)\n')
    expect(r.error).toBeUndefined()
    const cols = (r.draws ?? []).filter((d: any) => d.kind === 'column')
    expect(cols.length).toBe(2)
    expect(cols[0]).toMatchObject({ kind: 'column', top: 105, bottom: 100, b1: 0, color: '#10b981', text: 'up' })
    expect(cols[0].t1).toBe(ser.time[N - 1])
    // swapped top/bottom are normalised, barsAgo 3 -> 4th newest bar
    expect(cols[1]).toMatchObject({ top: 95, bottom: 90, b1: 3 })
    expect(cols[1].t1).toBe(ser.time[N - 1 - 3])
  })
  it('reports usage on too few arguments', () => {
    const r = run('draw.column(1, 2)\n')
    expect(String(r.error ?? '')).toContain('draw.column(top, bottom, barsAgo')
  })
})
