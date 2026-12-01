import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript, setOtcReader } from '../src/analytics/strategylang'

const ctx = (asset?: string) => { const c = Array.from({ length: 80 }, (_, i) => 100 + i * 0.01); return { time: c.map((_, i) => 1e9 + i * 60), open: c, high: c, low: c, close: c, volume: c.map(() => 1), asset } as any }
const run = (src: string, asset: string | null = 'EURUSD-OTC') => { const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error); return evaluateStrategyScript(pr.ast, {} as any, undefined as any, ctx(asset ?? undefined)) as any }
const row = { ok: true, jumpCount: 6, fingerprint: { verdict: 'generator-like', generatorScore: 5, kurtosis: 2.96, acf1: -0.001, absAcf1: -0.006, vr4: 1, vr8: 1.02, vr16: 0.98, annVolPct: 30, gapPct: 0, flatPct: 0.5 }, slots: [{ minuteOfDay: 485, days: 6, hits: 6, meanPct: 1.2, meanAbsPct: 1.4, upShare: 0.67, lastTs: 0 }] }

describe('otc.*', () => {
  test('fails closed with no reader, and without the evaluated pair', () => {
    setOtcReader(null); expect(run('call when otc.ok()').error).toMatch(/live only/)
    setOtcReader(() => row); expect(run('call when otc.ok()', null).error).toMatch(/needs the evaluated pair/)
  })
  test('readers return the fingerprint and slots', () => {
    setOtcReader(() => row)
    const r = run('call when otc.ok() and otc.verdict() == "generator-like" and otc.score() == 5 and otc.kurt() < 3 and otc.vr(8) > 1 and otc.slots() == 1 and otc.slotTime(1) == "08:05" and otc.slotDays(1) == 6 and otc.slotUp(1) > 0.6 and otc.gaps() == 0')
    expect(r.error).toBeUndefined(); expect(r.direction).toBe('call')
    expect(run('call when otc.nope()').error).toMatch(/unknown otc method/)
  })
  test('minsToJump / safe agree with the clock', () => {
    setOtcReader(() => row)
    const real = Date.now
    try {
      Date.now = () => (Math.floor(1.8e9 / 86400) * 86400 + 8 * 3600) * 1000 // 08:00 UTC
      expect(run('call when otc.minsToJump() == 5 and otc.safe(3) and otc.safe(5) == false').direction).toBe('call')
      Date.now = () => (Math.floor(1.8e9 / 86400) * 86400 + 8 * 3600 + 10 * 60) * 1000 // 08:10
      expect(run('call when otc.minsSinceJump() == 5 and otc.minsToJump() == 1435').direction).toBe('call')
    } finally { Date.now = real }
    setOtcReader(() => ({ ok: true, jumpCount: 0, fingerprint: null, slots: [] }))
    expect(run('call when otc.minsToJump() == -1 and otc.safe(60)').direction).toBe('call')
  })
})
