// IQAIR//OS - the REAL-MARKET CLOCK as pure functions of a UTC timestamp (the maths behind MSL `clock.*`). No I/O, no wall clock: every answer is a function of the
// `ms` you hand in, so a backtest bar and a live bar are judged by the same rules.
// MEASURED (research Dec 2026, ~52 days of 5m candles on 3 real IQ instruments): a DAILY maintenance break (the feed goes dark ~10 min before the daily close),
// a WEEKLY closure (49.2 h: Fri ~21:55 UTC -> Sun ~22:00 UTC), a session vol curve (06-17 UTC hot, 17-23 UTC ~0.5x) and a fixed 8:30 ET data minute.
// The daily close is New York 17:00 = 21:00 UTC in US daylight time, 22:00 UTC otherwise. FX/CFD-style schedule only: an exchange-hours instrument (a stock, an index)
// has its own session and is NOT described by this clock.
import { sessionOf, type SessionId } from '../strategies/timeslice'

/** US daylight time: second Sunday of March 07:00 UTC (2:00 local) up to the first Sunday of November 06:00 UTC */
export function isUsDst(ms: number): boolean {
  const y = new Date(ms).getUTCFullYear()
  const nthSunday = (month: number, n: number): number => { const first = new Date(Date.UTC(y, month, 1)).getUTCDay(); return 1 + ((7 - first) % 7) + (n - 1) * 7 }
  return ms >= Date.UTC(y, 2, nthSunday(2, 2), 7) && ms < Date.UTC(y, 10, nthSunday(10, 1), 6)
}
export const MAINT_PRE_MIN = 10   // the dark window starts this many minutes before the daily close (measured)
export const MAINT_POST_MIN = 10  // and is assumed to last this long after it (NOT measured - the research only saw the pre-close side)
export const WEEKEND_PRE_MIN = 5  // the weekly closure starts this many minutes before the Friday daily close
export const WEEKEND_POST_MIN = 5 // and ends this many minutes after the Sunday re-open

/** minute-of-day (UTC) of the daily close that applies at `ms` */
export function dailyCloseMin(ms: number): number { return isUsDst(ms) ? 21 * 60 : 22 * 60 }
const minuteOfDay = (ms: number): number => { const d = new Date(ms); return d.getUTCHours() * 60 + d.getUTCMinutes() }

/** inside the weekly closure (Fri close-5 min ... Sun close+5 min, all of Saturday) */
export function isWeekend(ms: number): boolean {
  const d = new Date(ms), dow = d.getUTCDay(), mod = minuteOfDay(ms), close = dailyCloseMin(ms)
  return dow === 6 || (dow === 5 && mod >= close - WEEKEND_PRE_MIN) || (dow === 0 && mod < close + WEEKEND_POST_MIN)
}
/** inside the daily maintenance window [close - 10 min, close + 10 min] */
export function isMaintenance(ms: number): boolean {
  const mod = minuteOfDay(ms), close = dailyCloseMin(ms)
  const off = (close - mod + 1440) % 1440
  return off <= MAINT_PRE_MIN || off >= 1440 - MAINT_POST_MIN
}
/** minutes until the daily dark window BEGINS (0 = inside it now) */
export function minsToMaintenance(ms: number): number {
  if (isMaintenance(ms)) return 0
  const mod = minuteOfDay(ms), close = dailyCloseMin(ms)
  return ((close - MAINT_PRE_MIN - mod) % 1440 + 1440) % 1440
}
/** minutes until the weekly closure begins (0 = inside it now) */
export function minsToWeekend(ms: number): number {
  if (isWeekend(ms)) return 0
  const day0 = Math.floor(ms / 86400000) * 86400000
  for (let k = 0; k <= 7; k++) {
    const dayStart = day0 + k * 86400000
    if (new Date(dayStart).getUTCDay() !== 5) continue
    const t = dayStart + (dailyCloseMin(dayStart + 12 * 3600000) - WEEKEND_PRE_MIN) * 60000
    if (t >= ms) return Math.round((t - ms) / 60000)
  }
  return 0
}
/** no maintenance window and no weekend closure starts within the next `mins` minutes, and none is happening now */
export function isClockSafe(ms: number, mins: number): boolean {
  return !isWeekend(ms) && !isMaintenance(ms) && minsToMaintenance(ms) > mins && minsToWeekend(ms) > mins
}
/** the Backtest Lab's own session buckets (asia 00-07, london 07-12, overlap 12-16, newyork 16-21, late 21-24 UTC) - one definition for the whole OS */
export function clockSession(ms: number): SessionId { return sessionOf(new Date(ms).getUTCHours()) }
/** the measured hot window: robust sigma ~1.5-2.9x between 06:00 and 17:00 UTC, decaying to ~0.5x afterwards */
export function isHot(ms: number): boolean { const h = new Date(ms).getUTCHours(); return h >= 6 && h < 17 }
/** inside the fixed 8:30 ET data minute (+-5 min), Monday-Friday. The minute is mechanical; whether a release actually lands that day is not known here. */
export function isUsDataWindow(ms: number): boolean {
  const dow = new Date(ms).getUTCDay(), mod = minuteOfDay(ms)
  const dataMin = isUsDst(ms) ? 12 * 60 + 30 : 13 * 60 + 30
  return dow >= 1 && dow <= 5 && Math.abs(mod - dataMin) < 5
}
