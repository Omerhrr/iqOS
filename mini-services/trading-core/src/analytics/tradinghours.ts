// IQAIR//OS - WHEN IQ SELLS OPTIONS on an instrument. Its candles run (almost) around the clock, so a replay happily "wins" trades at hours where no order can be placed.
// Source: the owner, 28-29 Dec 2026 (UTC). Not measured; US clock changes may move them. Anything not listed is unrestricted here. OTC twins and crypto have their own hours.
import { splitPair } from './pairlink'
export interface TradingHours { fromMin: number; toMin: number; text: string }
const MAJORS: TradingHours = { fromMin: 180, toMin: 1230, text: '03:00-20:30 UTC' }
const US_INDEX: TradingHours = { fromMin: 0, toMin: 1380, text: '00:00-23:00 UTC' }
const CURRENCY_INDEX: TradingHours = { fromMin: 60, toMin: 1380, text: '01:00-23:00 UTC' }
export function tradingHours(asset: string): TradingHours | null {
  if (splitPair(asset)) return MAJORS
  if (/^(?:DX-Y\.NYB|[ABCDEJ]XY|\^XD[ABCEN])$/i.test(asset)) return CURRENCY_INDEX // dollar DXY, Australia AXY, euro EXY, pound BXY; yen JXY and Canada CXY assumed the same; IQ's binaries on them are DX-Y.NYB ^XDA ^XDE ^XDB ^XDN ^XDC
  return /^(?:(?:US2000|US30)(?::N)?|\^RUT|\^DJI)$/i.test(asset) ? US_INDEX : null
}
/** can an option be bought at `entrySec` AND still end inside the hours? (epoch seconds) */
export function insideHours(h: TradingHours | null, entrySec: number, exitSec: number): boolean {
  if (!h) return true
  const m = (((entrySec / 60) % 1440) + 1440) % 1440
  return m >= h.fromMin && m + (exitSec - entrySec) / 60 <= h.toMin
}
