// IQAIR//OS - WHEN IQ SELLS OPTIONS on an instrument. Its candles run (almost) around the clock, so a replay happily "wins" trades at hours where no order can be placed.
// Source: the owner, 28-29 Dec 2026 (UTC). Not measured; US clock changes may move them. Anything not listed is unrestricted here. OTC twins and crypto have their own hours.
import { splitPair } from './pairlink'
/** `breaks` = pauses inside the day (minutes UTC, on weekday `dow` when given, 0 = Sunday); no trade may be open during one */
export interface TradingHours { fromMin: number; toMin: number; text: string; breaks?: { fromMin: number; lenMin: number; dow?: number[] }[] }
const MAJORS: TradingHours = { fromMin: 180, toMin: 1230, text: '03:00-20:30 UTC' }
const US_INDEX: TradingHours = { fromMin: 0, toMin: 1380, text: '00:00-23:00 UTC' }
const CURRENCY_INDEX: TradingHours = { fromMin: 60, toMin: 1380, text: '01:00-23:00 UTC' }

// DAILY BREAKS, read from IQ's own schedule (the connector sends it with the asset list). OTC pairs are NOT open 24/7: IQ closes them around the minute it sets their price back to the
// real one (ATOM 15:00-15:30 UTC), and that jump is exactly what a replay would "win" otherwise. See claude/otc-reset-times-dec-2026.md.
const hm = (m: number) => new Date((m % 1440) * 60_000).toISOString().slice(11, 16)
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const learned = new Map<string, TradingHours>()
const MAX_BREAK_MIN = 180 // longer closures are nights / weekends / holidays, not a daily break
/** the repeating breaks in a list of opening windows [[open, close], ...] (epoch seconds); null = the list shows none */
export function breaksOf(windows: number[][]): TradingHours | null {
  const w = windows.filter((x) => x.length === 2 && x[1] > x[0]).sort((a, b) => a[0] - b[0])
  const seen = new Map<string, { fromMin: number; lenMin: number; dows: Set<number> }>()
  let end = w[0]?.[1] ?? 0
  for (const [a, b] of w.slice(1)) {
    const len = Math.round((a - end) / 60)
    if (len > 2 && len <= MAX_BREAK_MIN) { // up to 2 minutes is the 23:59 seam between two days
      const fromMin = Math.floor((end % 86400) / 60), k = `${fromMin}|${len}`
      const e = seen.get(k) ?? { fromMin, lenMin: len, dows: new Set<number>() }
      e.dows.add(new Date(end * 1000).getUTCDay()); seen.set(k, e)
    }
    end = Math.max(end, b)
  }
  if (!seen.size) return null
  const breaks = [...seen.values()].sort((a, b) => a.fromMin - b.fromMin).map((e) => ({ fromMin: e.fromMin, lenMin: e.lenMin, ...(e.dows.size < 5 ? { dow: [...e.dows].sort() } : {}) }))
  const span = w.length ? (end - w[0][0]) / 86400 : 0
  if (span < 5) for (const b of breaks) delete b.dow // too short a list to tell which weekdays: assume every day
  return { fromMin: 0, toMin: 1440, breaks, text: 'daily, closed ' + breaks.map((b) => `${hm(b.fromMin)}-${hm(b.fromMin + b.lenMin)}${b.dow ? ` (${b.dow.map((d) => DAYS[d]).join(' ')})` : ''}`).join(', ') + ' UTC' }
}
/** remember an instrument's schedule as IQ sent it (null / no break forgets it) */
export function learnHours(asset: string, windows: number[][] | null | undefined): void {
  const h = windows?.length ? breaksOf(windows) : null
  if (h) learned.set(asset.toUpperCase(), h)
  else if (windows?.length) learned.delete(asset.toUpperCase())
}
// seen by the owner on IQ's Trading Conditions page, 31 Dec 2026; used until the schedule itself has been read
const FIXED_BREAK: TradingHours = { fromMin: 0, toMin: 1440, breaks: [{ fromMin: 900, lenMin: 30 }], text: 'daily, closed 15:00-15:30 UTC' }
const FIXED = /^(?:ATOM|ARB|PENGU|RAYDIUM|RENDER)USD(?:-OTC)?$/i

export function tradingHours(asset: string): TradingHours | null {
  if (splitPair(asset)) return MAJORS
  if (/^(?:DX-Y\.NYB|[ABCDEJ]XY|\^XD[ABCEN])$/i.test(asset)) return CURRENCY_INDEX // dollar DXY, Australia AXY, euro EXY, pound BXY; yen JXY and Canada CXY assumed the same; IQ's binaries on them are DX-Y.NYB ^XDA ^XDE ^XDB ^XDN ^XDC
  if (/^(?:(?:US2000|US30)(?::N)?|\^RUT|\^DJI)$/i.test(asset)) return US_INDEX
  return learned.get(asset.toUpperCase()) ?? (FIXED.test(asset) ? FIXED_BREAK : null)
}
/** can an option be bought at `entrySec` AND still end inside the hours? (epoch seconds) */
export function insideHours(h: TradingHours | null, entrySec: number, exitSec: number): boolean {
  if (!h) return true
  if (h.breaks) {
    for (const b of h.breaks) for (let day = Math.floor(entrySec / 86400) - 1; day * 86400 <= exitSec; day++) {
      const a = day * 86400 + b.fromMin * 60
      if (b.dow && !b.dow.includes(new Date(a * 1000).getUTCDay())) continue
      if (entrySec < a + b.lenMin * 60 && exitSec > a) return false // open during the break; ending exactly at its start is sold
    }
    return true
  }
  const m = (((entrySec / 60) % 1440) + 1440) % 1440
  return m >= h.fromMin && m + (exitSec - entrySec) / 60 <= h.toMin
}
