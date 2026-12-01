import { describe, expect, test } from 'bun:test'
import { OtcWatchService } from '../src/plugins/otcwatch'
import { ExecutionService } from '../src/plugins/execution'

let seed = 21
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const g = () => { let s = 0; for (let i = 0; i < 12; i++) s += rnd(); return s - 6 }
const T0 = 1_700_006_400
const candles = (jump: boolean) => { const o: any[] = []; let p = 1.1; for (let i = 0; i < 7 * 288; i++) { const t = T0 + i * 300; const m = Math.floor((t % 86400) / 60); p *= Math.exp(g() * 0.0004 + (jump && m === 485 ? 0.02 : 0)); o.push({ time: t, open: p, high: p, low: p, close: p, volume: 0 }) } return o }
const mkSvc = (byAsset: Record<string, any[]>) => {
  const s: any = new OtcWatchService()
  s.market = { getCandlesDeep: (a: string) => byAsset[a] ?? [], listAssets: () => Object.keys(byAsset).map((t) => ({ ticker: t, open: true })) }
  return s as OtcWatchService
}
const dayStart = Math.floor((T0 + 8 * 86400) / 86400) * 86400

describe('OtcWatchService', () => {
  const svc = mkSvc({ 'EURUSD-OTC': candles(true), 'GBPUSD-OTC': candles(false), EURUSD: candles(true) })
  test('learns the 08:05 slot for a jumping OTC pair, none for a smooth one', () => {
    expect(svc.read('EURUSD-OTC').slots[0].minuteOfDay).toBe(485)
    expect(svc.read('GBPUSD-OTC').slots.length).toBe(0)
    expect(svc.read('EURUSD-OTC').fingerprint?.verdict).toBe('generator-like')
  })
  test('gate blocks an entry spanning the jump, allows others, ignores real pairs and a disabled gate', () => {
    expect(svc.check('EURUSD-OTC', dayStart + 8 * 3600 + 120, 300).block).toBe(true)
    expect(svc.check('EURUSD-OTC', dayStart + 8 * 3600 + 120, 300).reason).toMatch(/08:05 UTC/)
    expect(svc.check('EURUSD-OTC', dayStart + 9 * 3600, 300).block).toBe(false)
    expect(svc.check('GBPUSD-OTC', dayStart + 8 * 3600 + 120, 300).block).toBe(false)
    expect(svc.check('EURUSD', dayStart + 8 * 3600 + 120, 300).block).toBe(false)
    svc.setConfig({ gateEnabled: false })
    expect(svc.check('EURUSD-OTC', dayStart + 8 * 3600 + 120, 300).block).toBe(false)
    svc.setConfig({ gateEnabled: true })
  })
  test('board lists only OTC pairs by default', () => { expect(svc.board().map((r) => r.asset).sort()).toEqual(['EURUSD-OTC', 'GBPUSD-OTC']) })
})

describe('placeOrder jump gate', () => {
  test('refuses an OTC binary whose expiry spans the jump (time faked), passes one that does not', async () => {
    const ow = mkSvc({ 'EURUSD-OTC': candles(true) })
    const ex: any = new (ExecutionService as any)()
    ex.ctx = { use: (n: string) => (n === 'otcwatch' ? ow : {}) }
    const realNow = Date.now
    try {
      Date.now = () => (dayStart + 8 * 3600 + 120) * 1000
      const r = await ex.placeOrder({ asset: 'EURUSD-OTC', tf: '5m', side: 'call', kind: 'binary', amount: 1, expirySec: 300 })
      expect(r.ok).toBe(false); expect(r.error).toMatch(/jump gate/)
      Date.now = () => (dayStart + 9 * 3600) * 1000
      let err = ''; try { err = (await ex.placeOrder({ asset: 'EURUSD-OTC', tf: '5m', side: 'call', kind: 'binary', amount: 1, expirySec: 300 })).error ?? '' } catch (e) { err = String(e) }
      expect(err).not.toMatch(/jump gate/)
    } finally { Date.now = realNow }
  })
})
