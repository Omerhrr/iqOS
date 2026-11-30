import { test, expect } from 'bun:test'
import { ExecutionService } from '../src/plugins/execution'
const svc: any = new (ExecutionService as any)()
const base = { tf: '5m', side: 'call', kind: 'binary', amount: 1, expiryBars: 1 }
test('placeOrder refuses an OTC ticker when the trader is real-only, and a real one when otc-only', async () => {
  const a = await svc.placeOrder({ ...base, asset: 'EURUSD-OTC', marketScope: 'real' })
  expect(a.ok).toBe(false); expect(a.error).toMatch(/REAL only/)
  const b = await svc.placeOrder({ ...base, asset: 'eurusd-otc', marketScope: 'real' })
  expect(b.error).toMatch(/REAL only/)
  const c = await svc.placeOrder({ ...base, asset: 'EURUSD', marketScope: 'otc' })
  expect(c.error).toMatch(/OTC only/)
})
test('the guard does not fire for real pair + real scope or for scope all', async () => {
  for (const [asset, marketScope] of [['EURUSD', 'real'], ['EURUSD-OTC', 'all'], ['EURUSD', undefined]] as const) {
    let err = ''
    try { const r = await svc.placeOrder({ ...base, asset, marketScope }); err = r.error ?? '' } catch (e) { err = String(e) }
    expect(err).not.toMatch(/REAL only|OTC only/)
  }
})
