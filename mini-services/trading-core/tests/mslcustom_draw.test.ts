import { test, expect } from 'bun:test'
import { MslCustomService } from '../src/plugins/mslcustom'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
test('drawing tool library + drawings store', async () => {
  const dir = mkdtempSync(tmpdir() + '/mt-'); const keep = process.cwd(); process.chdir(dir)
  try {
    const s = new MslCustomService(); await s.start({ log() {}, use() { throw new Error('x') } } as never)
    const t = s.saveTool({ script: 'tool.title("My line")\ntool.anchors(2)\nshape.line(anchor.t(1), anchor.p(1), anchor.t(2), anchor.p(2))' })
    expect(t.id).toBe('mslt_my_line'); expect(t.anchors).toBe(2)
    expect(s.listTools().length).toBe(1)
    expect(() => s.saveTool({ script: 'tool.title("bad")\nshape.line(1,2,3,4)' })).toThrow()
    expect(() => s.saveTool({ script: 'tool.title("x")\ntool.anchors(1)\ntool.replaces("nope")\nshape.hline(anchor.p(1))' })).toThrow(/built-in/)
    const r = s.saveTool({ script: 'tool.title("My fib")\ntool.anchors(2)\ntool.replaces("fib")\nshape.hline(anchor.p(1))' })
    expect(s.toolReplacements()).toEqual({ fib: r.id })
    const cs = Array.from({ length: 100 }, (_, i) => ({ time: 1700000000 + i * 60, open: 1, high: 2, low: 0, close: 1, volume: 1 })) as never
    const ev: any = s.evalTool({ tool: 'fib', anchors: [{ t: 1700000600, p: 1 }, { t: 1700003000, p: 2 }] }, cs)
    expect(ev.ok).toBe(true)
    expect(s.removeTool(t.id)).toBe(true)
    s.setDrawings('EURUSD', [{ id: 'a' }]); expect(s.drawingsFor('EURUSD').length).toBe(1)
    const s2 = new MslCustomService(); await s2.start({ log() {}, use() { throw new Error('x') } } as never)
    expect(s2.drawingsFor('EURUSD').length).toBe(1); expect(s2.listTools().length).toBe(1)
  } finally { process.chdir(keep) }
})
