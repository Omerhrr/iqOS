import { expect, test } from 'bun:test'
import { insideHours, tradingHours } from '../src/analytics/tradinghours'
const at = (h: number, m = 0) => Date.UTC(2026, 11, 28, h, m) / 1000
const ok = (a: string, h: number, m: number, min: number) => insideHours(tradingHours(a), at(h, m), at(h, m) + min * 60)
test('main pairs 03:00-20:30, and the trade must end inside', () => {
  expect(ok('EURUSD', 2, 59, 5)).toBe(false)
  expect(ok('EURUSD', 3, 0, 5)).toBe(true)
  expect(ok('EURGBP', 19, 35, 55)).toBe(true)
  expect(ok('EURGBP', 19, 36, 55)).toBe(false)
  expect(ok('EURUSD', 22, 5, 55)).toBe(false)
})
test('indices 00:00-23:00, everything else is left alone', () => {
  for (const a of ['US2000', 'US30:N', '^DJI', '^RUT']) { expect(ok(a, 0, 0, 5)).toBe(true); expect(ok(a, 22, 50, 15)).toBe(false) }
  for (const a of ['DXY', 'DX-Y.NYB', 'AXY', 'EXY', 'BXY', '^XDE', '^XDB', '^XDA']) { expect(ok(a, 0, 59, 5)).toBe(false); expect(ok(a, 1, 0, 5)).toBe(true); expect(ok(a, 22, 50, 15)).toBe(false) }
  for (const a of ['EURUSD-OTC', 'BTCUSD', 'US30/JP225', 'DAX']) expect(tradingHours(a)).toBeNull()
})
