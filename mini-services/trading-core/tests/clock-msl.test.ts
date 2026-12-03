import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript } from '../src/analytics/strategylang'

// clock.* is pure time math off the evaluated bar. The evaluator reads the bar AFTER the
// series' last one (last.time + 60s spacing), so expected times below are start + 80 min.
const ctx = () => { const c = Array.from({ length: 80 }, (_, i) => 100 + i * 0.01); return { time: c.map((_, i) => 1e9 + i * 60), open: c, high: c, low: c, close: c, volume: c.map(() => 1) } as any }
const run = (src: string) => { const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error); return evaluateStrategyScript(pr.ast, {} as any, undefined as any, ctx()) as any }
const at = (utcMs: number) => { const c = Array.from({ length: 80 }, (_, i) => 100 + i * 0.01); return { time: c.map((_, i) => utcMs / 1000 + i * 60), open: c, high: c, low: c, close: c, volume: c.map(() => 1) } as any }
// utcMs is the INTENDED evaluated bar; the evaluator reads start + 80 bars, so start = utcMs - 80*60s
const runAt = (src: string, utcMs: number) => { const pr: any = parseStrategyScript(src); if (!pr.ok) throw new Error(pr.error); return evaluateStrategyScript(pr.ast, {} as any, undefined as any, at((utcMs / 1000 - 80 * 60) * 1000)) as any }

describe('clock.*', () => {
  test('reads the evaluated bar time (works without any reader, even in a backtest)', () => {
    // 1e9 epoch (2001-09-09 01:46:40 UTC) + 80 bars of 60s = Sunday 03:06:40 UTC -> asia session
    const r = run('call when clock.utc() == "03:06" and clock.hour() == 3 and clock.dow() == 0 and clock.session() == "asia"')
    expect(r.error).toBeUndefined(); expect(r.direction).toBe('call')
    expect(run('call when clock.nope()').error).toMatch(/unknown clock method/)
  })
  test('minuteOfDay / maintenance / weekend / safe agree on the same bar', () => {
    const r = run('call when clock.minuteOfDay() == 186 and clock.weekend() and not clock.maintenance() and not clock.safe(15) and clock.minsToMaintenance() > 1000 and clock.minsToWeekend() == 0')
    expect(r.error).toBeUndefined(); expect(r.direction).toBe('call')
  })
  test('safe(mins) flips false inside the pre-close dark window, true at noon, usData on the 8:30 ET bar', () => {
    // Sept 12 2001 (Wednesday, EDT) daily close 21:00 UTC. Eval bar at 20:50 = inside the measured dark window.
    const preClose = Date.UTC(2001, 8, 12, 20, 50) // inside the 20:50-21:00 UTC pre-close dark window (EDT daily close 21:00)
    expect(runAt('call when clock.safe(15)', preClose)?.direction).toBe('none')
    expect(runAt('call when clock.maintenance()', preClose)?.direction).toBe('call')
    const noon = Date.UTC(2001, 8, 12, 12, 0)
    expect(runAt('call when clock.safe(15)', noon)?.direction).toBe('call')
    // Dec 12 2001 (Wednesday, EST): 8:30 ET = 13:30 UTC
    const dataBar = Date.UTC(2001, 11, 12, 13, 30)
    expect(runAt('call when clock.usData()', dataBar)?.direction).toBe('call')
    expect(runAt('call when clock.usData()', dataBar + 30 * 60_000)?.direction).toBe('none')
    // weekend closure: Saturday
    const sat = Date.UTC(2001, 8, 15, 12, 0)
    expect(runAt('call when clock.weekend() and clock.minsToWeekend() == 0', sat)?.direction).toBe('call')
  })
})
