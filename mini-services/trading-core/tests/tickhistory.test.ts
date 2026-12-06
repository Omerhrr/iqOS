import { test, expect } from 'bun:test'
import { OtcFootprintService } from '../src/plugins/otcfootprint'
test('tick history survives a restart: the archive is loaded before live ticks', () => {
  const svc: any = new OtcFootprintService()
  const T0 = 1_700_000_000_000
  const rows = Array.from({ length: 500 }, (_, i) => ({ ts: T0 + i * 1000, price: 1 + i * 1e-5 }))
  svc.market = { mode: 'live', activeAsset: 'EURUSD', recentTicks: () => [] }
  svc.store = { getTicksArchive: (a: string, n: number) => rows.slice(-n) }
  svc.ctx = { log() {} }
  const t = svc.ticksFor('EURUSD')
  expect(t.length).toBe(500)
  expect(t[0].ts).toBe(T0)
  expect(svc.archiveQueue.length).toBe(0)        // loaded history is not written back
  svc.record('EURUSD', [{ ts: T0 + 600_000, price: 2 }])
  expect(svc.ticksFor('EURUSD').length).toBe(501)
  expect(svc.archiveQueue.length).toBe(1)
})
