// IQAIR//OS - day / time-of-day / session slicing for the Backtest Lab.
// A TimeFilter limits WHICH SIGNALS ARE TAKEN (weekday, session, hour window) and timeStats() answers "what time works best" by splitting a run's
// trades by hour, weekday and session. Everything is judged on the ENTRY time (the close of the signal bar, when the order would be placed),
// shifted by utcOffsetHours so "09:00" means the user's own clock. Sessions are fixed UTC windows (a convention, not a measured property of the pair):
//   asia 00-07 | london 07-12 | overlap 12-16 (London + New York) | newyork 16-21 | late 21-24
// Weekdays use 0 = Sunday ... 6 = Saturday, in the shifted clock. Hours are 0-23. hourFrom > hourTo wraps midnight (22 -> 3 = 22:00-03:59).
import type { BacktestTrade } from '../types'

export type SessionId = 'asia' | 'london' | 'overlap' | 'newyork' | 'late'
export const SESSION_IDS: SessionId[] = ['asia', 'london', 'overlap', 'newyork', 'late']
export const SESSION_LABEL: Record<SessionId, string> = {
  asia: 'Asia 00-07',
  london: 'London 07-12',
  overlap: 'London/NY 12-16',
  newyork: 'New York 16-21',
  late: 'Late 21-24',
}

export interface TimeFilter {
  /** weekdays allowed, 0 = Sunday. Empty/undefined = every day */
  days?: number[]
  /** sessions allowed. Empty/undefined = every session */
  sessions?: SessionId[]
  /** inclusive hour window (0-23); both must be set to apply. hourFrom > hourTo wraps midnight */
  hourFrom?: number
  hourTo?: number
  /** the user's clock as an offset from UTC in hours (e.g. 1 for UTC+1, -5 for UTC-5). Default 0 */
  utcOffsetHours?: number
}

export function sessionOf(hour: number): SessionId {
  if (hour < 7) return 'asia'
  if (hour < 12) return 'london'
  if (hour < 16) return 'overlap'
  if (hour < 21) return 'newyork'
  return 'late'
}

/** hour (0-23) and weekday (0 = Sunday) of a unix-seconds timestamp on the shifted clock */
export function timeParts(tsSec: number, utcOffsetHours = 0): { hour: number; dow: number } {
  const d = new Date((tsSec + Math.round(utcOffsetHours * 3600)) * 1000)
  return { hour: d.getUTCHours(), dow: d.getUTCDay() }
}

export function cleanTimeFilter(f: unknown): TimeFilter | undefined {
  if (!f || typeof f !== 'object') return undefined
  const o = f as Record<string, unknown>
  const out: TimeFilter = {}
  if (Array.isArray(o.days)) { const d = [...new Set(o.days.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))]; if (d.length) out.days = d }
  if (Array.isArray(o.sessions)) { const s = [...new Set(o.sessions.filter((x): x is SessionId => SESSION_IDS.includes(x as SessionId)))]; if (s.length) out.sessions = s }
  const hf = Number(o.hourFrom), ht = Number(o.hourTo)
  if (o.hourFrom !== undefined && o.hourTo !== undefined && o.hourFrom !== '' && o.hourTo !== '' && Number.isFinite(hf) && Number.isFinite(ht)) {
    out.hourFrom = Math.min(23, Math.max(0, Math.trunc(hf))); out.hourTo = Math.min(23, Math.max(0, Math.trunc(ht)))
  }
  const off = Number(o.utcOffsetHours)
  if (Number.isFinite(off) && off !== 0) out.utcOffsetHours = Math.min(14, Math.max(-12, off))
  return out.days || out.sessions || out.hourFrom !== undefined ? out : undefined
}

export function timeFilterActive(f?: TimeFilter): boolean {
  return !!f && (!!f.days?.length || !!f.sessions?.length || (f.hourFrom !== undefined && f.hourTo !== undefined))
}

export function passesTimeFilter(tsSec: number, f?: TimeFilter): boolean {
  if (!timeFilterActive(f)) return true
  const { hour, dow } = timeParts(tsSec, f!.utcOffsetHours ?? 0)
  if (f!.days?.length && !f!.days.includes(dow)) return false
  if (f!.sessions?.length && !f!.sessions.includes(sessionOf(hour))) return false
  if (f!.hourFrom !== undefined && f!.hourTo !== undefined) {
    const a = f!.hourFrom, b = f!.hourTo
    if (a <= b ? hour < a || hour > b : hour > b && hour < a) return false
  }
  return true
}

export interface SliceStat { key: string; label: string; trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
export interface TimeStats {
  utcOffsetHours: number
  byHour: SliceStat[]
  byWeekday: SliceStat[]
  bySession: SliceStat[]
  /** the same winners/losers, hour x weekday, only cells with >= 1 trade */
  grid: Array<{ dow: number; hour: number; trades: number; wins: number; losses: number; winRate: number }>
}
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
type Acc = { trades: number; wins: number; losses: number; pnl: number }
const stat = (key: string, label: string, a: Acc): SliceStat => ({
  key, label, trades: a.trades, wins: a.wins, losses: a.losses,
  winRate: a.wins + a.losses ? (a.wins / (a.wins + a.losses)) * 100 : 0,
  netPnl: a.pnl, expectancy: a.trades ? a.pnl / a.trades : 0,
})
const empty = (): Acc => ({ trades: 0, wins: 0, losses: 0, pnl: 0 })

/** Splits settled trades by entry hour / weekday / session. `entryTs` (the order time) is used when present, else exit time - expirySec. */
export function timeStats(trades: Array<Pick<BacktestTrade, 'ts' | 'status' | 'pnl'> & { entryTs?: number }>, expirySec: number, utcOffsetHours = 0): TimeStats {
  const hr = Array.from({ length: 24 }, empty)
  const wd = Array.from({ length: 7 }, empty)
  const ss: Record<SessionId, Acc> = { asia: empty(), london: empty(), overlap: empty(), newyork: empty(), late: empty() }
  const cells = new Map<number, Acc>()
  for (const t of trades) {
    const { hour, dow } = timeParts(t.entryTs ?? t.ts - expirySec, utcOffsetHours)
    for (const a of [hr[hour], wd[dow], ss[sessionOf(hour)], cells.get(dow * 24 + hour) ?? (cells.set(dow * 24 + hour, empty()), cells.get(dow * 24 + hour)!)]) {
      a.trades++; a.pnl += t.pnl
      if (t.status === 'won') a.wins++
      else if (t.status === 'lost') a.losses++
    }
  }
  return {
    utcOffsetHours,
    byHour: hr.map((a, h) => stat(String(h), `${String(h).padStart(2, '0')}:00`, a)),
    byWeekday: wd.map((a, d) => stat(String(d), DOW[d], a)),
    bySession: SESSION_IDS.map((s) => stat(s, SESSION_LABEL[s], ss[s])),
    grid: [...cells.entries()].map(([k, a]) => ({ dow: Math.floor(k / 24), hour: k % 24, trades: a.trades, wins: a.wins, losses: a.losses, winRate: a.wins + a.losses ? (a.wins / (a.wins + a.losses)) * 100 : 0 })),
  }
}
