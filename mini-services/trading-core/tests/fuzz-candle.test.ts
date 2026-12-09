import { describe, it, expect } from 'bun:test'
import { runFuzz, verifyWithMsl, candleCatalog, mkCtx, computeDir } from '../src/analytics/fuzzlab'
import { buildStructuredMsl } from '../src/analytics/fuzzlab-msl'
import { candlePatternDirs, CANDLE_ONLY_NAMES } from '../src/analytics/patterns'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const op = p; const cl = op + (r() - 0.5) * 0.004; const hi = Math.max(op, cl) + r() * 0.002; const lo = Math.min(op, cl) - r() * 0.002; o.push({ time: 1_700_000_000 + i * 300, open: op, high: hi, low: lo, close: cl, volume: 100 }); p = cl } return o }

describe('candle patterns in the Fuzz Lab', () => {
  it('catalog lists every candle pattern plus an all entry', () => {
    const c = candleCatalog()
    expect(c.length).toBe(CANDLE_ONLY_NAMES.length + 1)
    expect(c[0].id).toBe('candle:*')
  })
  it('per-bar directions exist and a pattern setup is replicated by its MSL script', () => {
    const c = series(1600, 3)
    const dirs = candlePatternDirs(c)
    expect(dirs.size).toBeGreaterThan(5)
    const t0 = Date.now()
    const ranked = [...dirs.entries()].map(([k, a]) => [k, a.reduce((x, y) => x + (y ? 1 : 0), 0)] as [string, number]).sort((a, b) => b[1] - a[1]).slice(0, 4)
    let checked = 0
    for (const [name] of ranked) {
      const comp = { id: 'x', family: 'candle', label: name, params: { name }, mode: 'follow' } as any
      const d = { parts: [comp], window: 1, expiryBars: 2 }
      const f = verifyWithMsl(c, d, 120, 1)
      const s = verifyWithMsl(c, d, 120, 1, buildStructuredMsl(d, 'm', 1).script)
      if (!f.match || !s.match) console.log('MISMATCH', name, JSON.stringify(f), JSON.stringify(s))
      expect(f.error).toBeUndefined(); expect(f.match).toBe(true); expect(s.match).toBe(true); checked++
    }
    console.log('candle verify', checked, 'in', Date.now() - t0, 'ms')
  }, 300_000)
  it('runFuzz with candle:* returns candle setups', async () => {
    const c = series(2500, 11)
    const r = await runFuzz(c, { families: ['candle:*'] as any, expiryBars: [1, 2], minTrainTrades: 20 } as any)
    console.log('candle fuzz', r.ok, r.error, r.components, r.top.slice(0, 2).map((t: any) => t.label ?? t.parts?.map((p: any) => p.label)))
    expect(r.ok).toBe(true)
    expect(r.components).toBeGreaterThan(4)
  }, 300_000)
})
