import { test, expect } from 'bun:test'
import { evalDrawingTool, readDrawingMeta } from '../src/analytics/msldrawing'
const cs = Array.from({ length: 200 }, (_, i) => ({ time: 1700000000 + i * 60, open: 100 + Math.sin(i / 9), high: 101 + Math.sin(i / 9), low: 99 + Math.sin(i / 9), close: 100.4 + Math.sin(i / 9), volume: 1 })) as any
const FIB = `tool.title("Fib")
tool.anchors(2)
input ext = 0 min 0 max 1 "Extend right"
let dt = anchor.t(2) - anchor.t(1)
let dp = anchor.p(2) - anchor.p(1)
for k = 0 to 4
  let r = k * 0.25
  let pr = anchor.p(2) - dp * r
  shape.line(anchor.t(1), pr, anchor.t(2), pr, "#f59e0b", 1, "solid", "right")
  shape.text(anchor.t(2), pr, "lvl", "#f59e0b")
end
shape.box(anchor.t(1), anchor.p(1), anchor.t(2), anchor.p(2), "#38bdf8", 0.1)
shape.line(anchor.t(1), anchor.hi(1,2), anchor.t(2), anchor.lo(1,2))
shape.line(anchor.t(1), anchor.reg(1,2) - anchor.dev(1,2), anchor.t(2), anchor.reg(1,2) + anchor.slope(1,2) * 0)
shape.poly("#fff", 0.2, 1, anchor.t(1), anchor.p(1), anchor.t(2), anchor.p(2), anchor.shift(2, 5), anchor.p(1))`
test('fib', () => {
  const r: any = evalDrawingTool(FIB, [{ t: cs[50].time, p: 99 }, { t: cs[120].time, p: 102 }], undefined, cs)
  if (!r.ok) console.log(r.error)
  expect(r.ok).toBe(true)
  expect(r.out.shapes.length).toBe(5 + 5 + 1 + 2 + 1)
  expect(r.out.shapes[0].ext).toBe('right')
  const m: any = readDrawingMeta(FIB, cs)
  expect(m.ok).toBe(true); expect(m.meta.anchors).toBe(2); expect(m.meta.title).toBe('Fib'); expect(m.meta.params[0].key).toBe('ext')
  const one: any = evalDrawingTool(FIB, [{ t: cs[50].time, p: 99 }], undefined, cs) // still placing: padded
  expect(one.ok).toBe(true)
})
test('errors', () => {
  expect((evalDrawingTool('shape.line(1,2,3)', [{ t: 1, p: 1 }], undefined, cs) as any).ok).toBe(false)
  expect((evalDrawingTool('tool.anchors(2)\nlet x = 1', [{ t: 1, p: 1 }], undefined, cs) as any).error).toContain('drew nothing')
  expect((evalDrawingTool('tool.anchors(1)\nshape.text(anchor.t(2), 1, "a")', [{ t: 1, p: 1 }], undefined, cs) as any).error).toContain('anchor 2')
})

test('freehand + circle + spiral', () => {
  const pts = Array.from({ length: 120 }, (_, i) => ({ t: cs[10 + i].time, p: 100 + Math.sin(i / 7) }))
  const r: any = evalDrawingTool('tool.freehand()\nshape.path("#fff", 3)', pts, undefined, cs)
  expect(r.ok).toBe(true); expect(r.out.shapes[0].pts.length).toBe(120)
  const m: any = readDrawingMeta('tool.freehand()\nshape.path("#fff", 3)', cs); expect(m.meta.freehand).toBe(true)
  const c: any = evalDrawingTool('tool.anchors(2)\nshape.circle(anchor.t(1), anchor.p(1), anchor.t(2), anchor.p(2), 0.5, "#fff", 0.1, 2)\nshape.spiral(anchor.t(1), anchor.p(1), anchor.t(2), anchor.p(2))', [pts[0], pts[50]], undefined, cs)
  expect(c.ok).toBe(true); expect(c.out.shapes.map((x: any) => x.k)).toEqual(['circle', 'spiral'])
})
