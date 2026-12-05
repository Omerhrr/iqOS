import { test, expect } from 'bun:test'
import { BUILTIN_DRAWING_TOOLS } from '../src/analytics/builtindrawings'
import { evalDrawingTool, readDrawingMeta } from '../src/analytics/msldrawing'
const cs = Array.from({ length: 300 }, (_, i) => ({ time: 1700000000 + i * 60, open: 100 + Math.sin(i / 9), high: 101 + Math.sin(i / 9), low: 99 + Math.sin(i / 9), close: 100.4 + Math.sin(i / 9), volume: 1 })) as any
test('every built-in drawing tool runs and draws', () => {
  const bad: string[] = []
  for (const t of BUILTIN_DRAWING_TOOLS) {
    const A = Array.from({ length: t.anchors }, (_, i) => ({ t: cs[40 + i * 35].time, p: 99 + ((i * 7) % 5) * 0.6 }))
    const r: any = evalDrawingTool(t.source, A, undefined, cs)
    if (!r.ok) { bad.push(`${t.id}: ${r.error}`); continue }
    const m: any = readDrawingMeta(t.source, cs)
    if (!m.ok || m.meta.anchors !== t.anchors) bad.push(`${t.id}: meta ${JSON.stringify(m).slice(0, 120)}`)
    for (const s of r.out.shapes) for (const v of Object.values(s)) if (typeof v === 'number' && !Number.isFinite(v)) bad.push(`${t.id}: non-finite ${JSON.stringify(s)}`)
  }
  console.log(BUILTIN_DRAWING_TOOLS.length, 'tools', bad)
  expect(bad).toEqual([])
})
