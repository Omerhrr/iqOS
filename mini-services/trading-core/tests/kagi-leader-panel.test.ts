import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'
import { readFileSync } from 'node:fs'

const tplSrc = readFileSync(new URL('../../../src/components/os/scriptPanelTemplates.ts', import.meta.url), 'utf8')
const m = tplSrc.match(/id: 'kagi-leader-velocity'[\s\S]*?script: `([\s\S]*?)`,\n  \},/)
const SCRIPT = m![1]

function series(n: number, f: (i: number) => number) {
  const close = Array.from({ length: n }, (_, i) => f(i))
  return { open: close.map((c) => c - 0.1), high: close.map((c) => c + 0.3), low: close.map((c) => c - 0.3), close, volume: close.map(() => 100), time: close.map((_, i) => 1_700_000_000 + i * 60) } as never
}
const run = (s: never, ticks?: { ts: number; price: number }[], over?: Record<string, number | boolean>) => {
  const pr = parseStrategyScript(SCRIPT)
  if (!pr.ok) throw new Error(pr.error)
  return evaluateStrategyScript(pr.ast, {}, undefined, s, undefined, ticks ? { ticks, nowMs: ticks[ticks.length - 1].ts } : undefined, undefined, undefined, over as never)
}
// 5s buckets: slow tape then a burst of fast, rising ticks in the last bucket
function tape(up: boolean) {
  const out: { ts: number; price: number }[] = []
  const t0 = 1_700_000_000_000
  let p = 100
  for (let b = 0; b < 12; b++) for (let k = 0; k < 2; k++) { out.push({ ts: t0 + b * 5000 + k * 2000, price: (p += up ? 0.001 : -0.001) }) }
  for (let k = 0; k < 20; k++) out.push({ ts: t0 + 12 * 5000 + k * 200, price: (p += up ? 0.01 : -0.01) })
  return out
}
const UP = series(200, (i) => 100 + i * 0.2)
const DOWN = series(200, (i) => 140 - i * 0.2)

describe('Kagi leader + velocity panel template', () => {
  test('parses and runs with no live ticks: leader shown, velocity off, never an error', () => {
    const o = run(UP)
    expect(o.error).toBeUndefined()
    const col = (l: string) => o.panel!.cols.find((c) => c.label === l)!
    expect(col('Leader').value).toBe('green')
    expect(col('Velocity on').value).toBe('none')
    expect(col('Surge x').value).toBe(0)
    expect(o.panel!.group?.name).toBe('green leading')
  })
  test('red leader on a falling series', () => {
    const o = run(DOWN)
    expect(o.error).toBeUndefined()
    expect(o.panel!.cols.find((c) => c.label === 'Leader')!.value).toBe('red')
  })
  test('a fast rising burst puts velocity on green; with a green leader it is "with it"', () => {
    const o = run(UP, tape(true))
    expect(o.error).toBeUndefined()
    const col = (l: string) => o.panel!.cols.find((c) => c.label === l)!
    expect(Number(col('Surge x').value)).toBeGreaterThanOrEqual(1.3)
    expect(col('Velocity on').value).toBe('green')
    expect(o.panel!.group?.name).toBe('green leading + velocity with it')
  })
  test('a fast falling burst on a green leader is velocity against it', () => {
    const o = run(UP, tape(false))
    expect(o.error).toBeUndefined()
    expect(o.panel!.cols.find((c) => c.label === 'Velocity on')!.value).toBe('red')
    expect(o.panel!.group?.name).toBe('green leading, velocity against')
  })
  test('onlyVel hides pairs without velocity', () => {
    expect(run(UP, undefined, { onlyVel: true }).panel?.hide).toBe(true)
    expect(run(UP, tape(true), { onlyVel: true }).panel?.hide).toBeFalsy()
  })
})
