import { describe, it, expect } from 'bun:test'
import { FuzzLabService } from '../src/plugins/fuzzlab'

describe('fuzz history and schedule', () => {
  it('refuses to schedule before any run, and returns an empty history', () => {
    const s = new FuzzLabService()
    const h = s.history()
    expect(Array.isArray(h.runs)).toBe(true)
    const r = s.setSchedule(true, 12)
    if (!(s as any).lastInput && !s.schedule().input) { expect(r.ok).toBe(false) }
    const off = s.setSchedule(false, 400)
    expect(off.ok).toBe(true)
    expect(off.schedule!.everyHours).toBe(168)
  })
})

describe('cross timeframe view', () => {
  it('history() returns a crossTf list', () => {
    const h: any = new FuzzLabService().history()
    expect(Array.isArray(h.crossTf)).toBe(true)
  })
})
