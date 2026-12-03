import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript, setOtcReader } from '../src/analytics/strategylang'

const ctx = (asset?: string) => { const c = Array.from({ length: 80 }, (_, i) => 100 + i * 0.01); return { time: c.map((_, i) => 1e9 + i * 60), open: c, high: c, low: c, close: c, volume: c.map(() => 1), asset } as any }
const run = (src: string, asset: string | null = 'EURUSD-OTC') => { const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error); return evaluateStrategyScript(pr.ast, {} as any, undefined as any, ctx(asset ?? undefined)) as any }
const row = { ok: true, jumpCount: 6, fingerprint: { verdict: 'generator-like', generatorScore: 5, kurtosis: 2.96, acf1: -0.001, absAcf1: -0.006, vr4: 1, vr8: 1.02, vr16: 0.98, annVolPct: 30, gapPct: 0, flatPct: 0.5 }, slots: [{ minuteOfDay: 485, days: 6, hits: 6, meanPct: 1.2, meanAbsPct: 1.4, upShare: 0.67, lastTs: 0 }] }

describe('otc.*', () => {
  test('fails closed with no reader, and without the evaluated pair', () => {
    setOtcReader(null); expect(run('call when otc.ok()').error).toMatch(/not available here/)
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

  // ---- anchor-clock extensions (Dec 2026 research): state machine + fingerprint reads + measured prior ----
  // slot at 08:05 -> jump bar [08:05, 08:10), blackout [08:00, 08:05), pre [07:50, 08:00), clean otherwise
  const atUtc = (h: number, m: number) => { const real = Date.now; Date.now = () => (Math.floor(1.8e9 / 86400) * 86400 + h * 3600 + m * 60) * 1000; return real }

  test('state() walks the anchor window: open -> pre -> blackout -> jump -> open', () => {
    setOtcReader(() => row)
    const real = atUtc(7, 40)
    try {
      expect(run('call when otc.state() == "open" and otc.noTrade() == false').direction).toBe('call') // 07:40
      atUtc(7, 55)
      expect(run('call when otc.state() == "pre" and otc.noTrade()').direction).toBe('call') // 07:55
      atUtc(8, 2)
      expect(run('call when otc.state() == "blackout" and otc.noTrade()').direction).toBe('call') // 08:02
      atUtc(8, 7)
      expect(run('call when otc.state() == "jump" and otc.noTrade()').direction).toBe('call') // 08:07
      atUtc(8, 12)
      expect(run('call when otc.state() == "open" and otc.noTrade() == false and otc.minsSinceJump() == 7').direction).toBe('call') // 08:12
    } finally { Date.now = real }
  })

  test('fingerprint reads + out-of-range slot indexes fail closed', () => {
    setOtcReader(() => row)
    expect(run('call when otc.volPct() == 30 and otc.jumps() == 6 and otc.slotPct(1) == 1.4 and otc.anchorMinute() == "08:05" and otc.anchorSource() == "learned"').direction).toBe('call')
    expect(run('call when otc.vr(5) == 1').error).toMatch(/n = 4, 8 or 16/)
    expect(run('call when otc.slotTime(2) == "x"').error).toMatch(/has 1 learned slot/)
  })

  test('measured prior covers a pair until a slot is learned; unknown without either', () => {
    setOtcReader(() => ({ ok: true, jumpCount: 0, fingerprint: null, slots: [], priorMinute: 8 * 60 + 10 } as any))
    let real = atUtc(8, 12)
    try {
      // 08:12 with prior 08:10: jump bar [08:10, 08:15) is in progress
      expect(run('call when otc.anchorSource() == "prior" and otc.anchorMinute() == "08:10" and otc.state() == "jump" and otc.noTrade()').direction).toBe('call')
    } finally { Date.now = real }
    real = atUtc(9, 0)
    try {
      expect(run('call when otc.state() == "open" and otc.minsToAnchor() == 1390 and otc.minsSinceJump() == 50').direction).toBe('call') // 09:00, next anchor 08:10 tomorrow
    } finally { Date.now = real }
    setOtcReader(() => ({ ok: true, jumpCount: 0, fingerprint: null, slots: [] }))
    expect(run('call when otc.state() == "unknown" and otc.noTrade() == false and otc.anchorSource() == "none"').direction).toBe('call')
  })
})
