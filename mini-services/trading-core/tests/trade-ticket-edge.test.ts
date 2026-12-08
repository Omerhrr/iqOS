import { describe, expect, test } from 'bun:test'
import { ExecutionService } from '../src/plugins/execution'

// placeOrder must reject garbage BEFORE touching risk/broker/ledger
const svc = Object.create(ExecutionService.prototype) as ExecutionService
const base = { asset: 'EURUSD', tf: '1m' as const, side: 'call' as const, kind: 'binary' as const, amount: 10 }
describe('trade ticket input guard', () => {
  for (const [name, patch] of [
    ['NaN amount', { amount: NaN }], ['Infinity', { amount: Infinity }], ['zero', { amount: 0 }], ['negative', { amount: -5 }],
    ['huge', { amount: 1e9 }], ['bad side', { side: 'buy' as never }], ['NaN expirySec', { expirySec: NaN }],
    ['neg leverage', { leverage: -1 }], ['NaN tp', { tp: NaN }], ['empty asset', { asset: '' }],
  ] as const)
    test(name, async () => {
      const r = await svc.placeOrder({ ...base, ...patch } as never)
      expect(r.ok).toBe(false)
      expect(r.error).toMatch(/invalid/)
    })
})
