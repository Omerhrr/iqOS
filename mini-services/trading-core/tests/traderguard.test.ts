import { describe, expect, test } from 'bun:test'
import { isAmbiguousOrder, staleFeedReason, finiteOr } from '../src/analytics/traderguard'

describe('traderguard', () => {
  test('ambiguous', () => {
    expect(isAmbiguousOrder('the order MAY have landed. CHECK the IQ trades page')).toBe(true)
    expect(isAmbiguousOrder('market closed for X')).toBe(false)
    expect(isAmbiguousOrder(undefined)).toBe(false)
  })
  test('finiteOr', () => { expect(finiteOr(NaN, 5)).toBe(5); expect(finiteOr(3, 5)).toBe(3); expect(finiteOr('3', 5)).toBe(5) })
  test('stale', () => {
    const m = (t: number) => ({ getCandlesDeep: () => [{ time: t }] })
    expect(staleFeedReason(m(1000), 'A', '1m', 1100)).toBeNull()
    expect(staleFeedReason(m(1000), 'A', '1m', 5000)).toMatch(/stale feed/)
    expect(staleFeedReason({ getCandlesDeep: () => { throw new Error('x') } }, 'A', '1m', 1)).toBeNull()
  })
})
