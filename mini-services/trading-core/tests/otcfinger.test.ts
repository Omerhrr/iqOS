import { describe, expect, test } from 'bun:test'
import { otcFingerprint, jumpSchedule, jumpInWindow } from '../src/analytics/otcfinger'

let seed = 3
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const g = () => { let s = 0; for (let i = 0; i < 12; i++) s += rnd(); return s - 6 }
const T0 = 1_700_006_400 // a UTC midnight multiple
const BAR = 300
// generator-like: Gaussian GBM on a 5m clock, no gaps, plus a +2.5% jump at 08:05 UTC every day
const gen = (days: number, jump = true) => {
  const out: any[] = []; let p = 59
  for (let i = 0; i < days * 288; i++) {
    const t = T0 + i * BAR
    const min = Math.floor((t % 86400) / 60)
    p *= Math.exp(g() * 0.0009 + (jump && min === 8 * 60 + 5 ? 0.025 : 0))
    p = Math.round(p * 1e4) / 1e4
    out.push({ time: t, open: p, high: p, low: p, close: p, volume: 0 })
  }
  return out
}
// market-like: fat tails (t-ish via mixture), volatility clustering, weekend gaps
const mkt = (days: number) => {
  const out: any[] = []; let p = 17; let vol = 0.0008
  for (let i = 0; i < days * 288; i++) {
    const t = T0 + i * BAR
    const dow = new Date(t * 1000).getUTCDay()
    if (dow === 6 || (dow === 0 && (t % 86400) < 80000)) continue
    vol = 0.0004 + 0.85 * vol + 0.0001 * Math.abs(g())
    const shock = rnd() < 0.03 ? g() * 4 : g()
    p *= Math.exp(shock * vol)
    out.push({ time: t, open: p, high: p, low: p, close: p, volume: 1 })
  }
  return out
}

describe('otcFingerprint', () => {
  test('generator-like series scores 5/5; jumps are counted, not folded into the stats', () => {
    const f = otcFingerprint(gen(6))!
    expect(f.verdict).toBe('generator-like')
    expect(f.kurtosis).toBeLessThan(4)
    expect(Math.abs(f.acf1)).toBeLessThan(0.08)
    expect(f.jumps).toBeGreaterThanOrEqual(5)
    expect(f.gapPct).toBe(0)
  })
  test('market-like series (fat tails, clustering, weekend gaps) does not score as generator', () => {
    const f = otcFingerprint(mkt(12))!
    expect(f.verdict).not.toBe('generator-like')
    expect(f.gapPct).toBeGreaterThan(0)
  })
  test('too little history -> null', () => { expect(otcFingerprint(gen(0.5))).toBeNull() })
})

describe('jumpSchedule / jumpInWindow', () => {
  test('finds the daily 08:05 UTC slot (>= 3 distinct days), none on a market-like series', () => {
    const s = jumpSchedule(gen(6))
    expect(s.slots.length).toBe(1)
    expect(s.slots[0].minuteOfDay).toBe(8 * 60 + 5)
    expect(s.slots[0].days).toBeGreaterThanOrEqual(5)
    expect(s.slots[0].upShare).toBe(1)
    expect(jumpSchedule(mkt(12)).slots.length).toBe(0)
  })
  test('window overlap: a 5-minute trade placed 08:02 spans it, one placed 08:10 does not, margin widens', () => {
    const s = jumpSchedule(gen(6)).slots
    const day = Math.floor((T0 + 7 * 86400) / 86400) * 86400
    const at = (h: number, m: number) => day + h * 3600 + m * 60
    expect(jumpInWindow(s, at(8, 2), at(8, 7))).not.toBeNull()
    expect(jumpInWindow(s, at(8, 10), at(8, 15))).toBeNull()
    expect(jumpInWindow(s, at(8, 10), at(8, 15), 300)).not.toBeNull()
    expect(jumpInWindow(s, at(7, 59), at(8, 4))).toBeNull()
  })
})
