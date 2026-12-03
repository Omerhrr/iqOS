import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript, setOtcReader } from '../src/analytics/strategylang'
import { isUsDst, minsToWeekend, minsToMaintenance, isWeekend, isMaintenance, isClockSafe, dailyCloseMin, clockSession } from '../src/analytics/marketclock'
import { OtcWatchService } from '../src/plugins/otcwatch'
const U = (y: number, m: number, d: number, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi)
const parse = (s: string) => { const x = parseStrategyScript(s); if (!x.ok) throw new Error((x as any).error); return x.ast }
const col = (src: string, ms: number, asset = 'EURUSD-OTC') => {
  const t = Math.floor(ms / 1000) - 60
  const o: any = evaluateStrategyScript(parse(src + '\npanel.title("t")\ncall when true\nconfidence = 60\nexpiry = 1\n'), {}, undefined, { open: [1], high: [1], low: [1], close: [1], volume: [1], time: [t], asset } as any, undefined, { nowMs: ms }, { keyPrefix: 'c' + Math.random(), barTimeSec: t }, undefined, {} as any)
  if (o.error) throw new Error(o.error); return o
}
describe('market clock', () => {
  test('US DST edges 2026', () => {
    expect(isUsDst(U(2026, 3, 8, 6, 59))).toBe(false); expect(isUsDst(U(2026, 3, 8, 7))).toBe(true)
    expect(isUsDst(U(2026, 11, 1, 5, 59))).toBe(true); expect(isUsDst(U(2026, 11, 1, 6))).toBe(false)
    expect(dailyCloseMin(U(2026, 7, 1))).toBe(1260); expect(dailyCloseMin(U(2026, 12, 1))).toBe(1320)
  })
  test('minsToWeekend matches brute force over two weeks (summer + winter)', () => {
    for (const start of [U(2026, 7, 5), U(2026, 12, 6)]) for (let m = 0; m < 14 * 1440; m += 37) {
      const ms = start + m * 60000
      let want = 0; if (!isWeekend(ms)) { let k = 0; while (!isWeekend(ms + k * 60000)) k++; want = k }
      expect(minsToWeekend(ms)).toBe(want)
    }
  })
  test('minsToMaintenance is minutes to window start, 0 inside; safe consistent', () => {
    const ms = U(2026, 12, 2, 21, 0) // winter close 22:00 -> window starts 21:50
    expect(minsToMaintenance(ms)).toBe(50); expect(minsToMaintenance(U(2026, 12, 2, 21, 55))).toBe(0)
    expect(isMaintenance(U(2026, 12, 2, 22, 5))).toBe(true); expect(isMaintenance(U(2026, 12, 2, 22, 11))).toBe(false)
    expect(isClockSafe(ms, 30)).toBe(true); expect(isClockSafe(ms, 60)).toBe(false)
    expect(isClockSafe(U(2026, 12, 4, 10, 0), 60 * 24)).toBe(false) // weekend within a day
  })
  test('session labels follow Backtest Lab buckets; MSL methods agree', () => {
    expect(clockSession(U(2026, 12, 2, 3))).toBe('asia'); expect(clockSession(U(2026, 12, 2, 13))).toBe('overlap')
    const o = col('panel.col("s", clock.session(), "text")\npanel.col("h", clock.hot(), "text")\npanel.col("w", clock.minsToWeekend(), "int")', U(2026, 12, 4, 12, 0))
    expect(o.panel.cols.find((c: any) => c.label === 's').value).toBe('overlap')
    expect(Number(o.panel.cols.find((c: any) => c.label === 'w').value)).toBe(minsToWeekend(U(2026, 12, 4, 12, 0)))
  })
})
describe('otc prior without reader', () => {
  test('time methods work in a backtest via the prior; fingerprint ones error clearly', () => {
    setOtcReader(null as any)
    const o = col('panel.col("a", otc.anchorMinute(), "text")\npanel.col("src", otc.anchorSource(), "text")\npanel.col("m", otc.minsToAnchor(), "int")\npanel.col("st", otc.state(), "text")', U(2026, 12, 2, 8, 0))
    const g = (l: string) => o.panel.cols.find((c: any) => c.label === l).value
    expect(g('a')).toBe('08:10'); expect(g('src')).toBe('prior'); expect(Number(g('m'))).toBe(10); expect(g('st')).toBe('pre')
    expect(() => col('panel.col("v", otc.verdict(), "text")', U(2026, 12, 2, 8, 0))).toThrow()
  })
  test('gate blocks with prior when nothing learned', () => {
    const svc: any = new OtcWatchService(); svc.config = { gateEnabled: true, marginSec: 30, minDays: 3, jumpSigma: 6 }
    svc.market = { getCandlesDeep: () => [] }
    const s = Math.floor(U(2026, 12, 2, 8, 5) / 1000)
    expect(svc.check('EURUSD-OTC', s, 300).block).toBe(true)
    expect(svc.check('EURUSD-OTC', Math.floor(U(2026, 12, 2, 10, 0) / 1000), 300).block).toBe(false)
    expect(svc.check('USDJPY-OTC', s, 300).block).toBe(false)
  })
})
