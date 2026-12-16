import { describe, it, expect } from 'bun:test'
const { AutopilotService } = await import('../src/plugins/autopilot')

const bot = (id: string, over: Record<string, unknown> = {}) => ({ id, enabled: true, tf: '1m', strategyId: 'meta:ff', watchlist: ['XAUUSD', 'EURUSD'], universeSweep: false, live: true, ...over })
const mk = (list: any[], calls: string[], fire = false) => {
  const svc: any = Object.assign(Object.create(AutopilotService.prototype), {
    store: { listBots: () => list.map((b) => ({ bot: b })) },
    meta: { needsSubMinute: () => true },
    evaluating: new Set(), subMinuteDone: new Map(), liveLastRun: new Map(),
    runtime: new Map(list.map((b) => [b.id, { trades: 0 }])),
    reject: () => {},
  })
  svc.tradeForBot = async (b: any, asset: string) => { calls.push(`${b.id}:${asset}`); if (fire) svc.runtime.get(b.id).trades++ }
  return svc
}

describe('live bots', () => {
  it('liveBots = enabled live meta bots; sub-minute bots exclude them', () => {
    const svc = mk([bot('a'), bot('b', { live: false }), bot('c', { strategyId: 'rsi' }), bot('d', { enabled: false }), bot('e', { universeSweep: true })], [])
    expect(svc.liveBots().map((b: any) => b.id)).toEqual(['a'])
    expect(svc.subMinuteBots().map((b: any) => b.id)).toEqual(['b'])
  })
  it('pins the live bot pairs so market-data keeps them live', () => {
    const svc = mk([bot('a', { watchlist: ['XAUUSD'] })], [])
    expect(svc.pinnedAssets()).toEqual(['XAUUSD'])
  })
  it('runs at its own poll interval, on every pair, anywhere inside the candle', async () => {
    const real = Date.now
    const calls: string[] = []
    const svc = mk([bot('a', { livePollMs: 3000 })], calls)
    try {
      const base = 1_800_000_000_000 - (1_800_000_000_000 % 60_000)
      Date.now = () => base + 2_000 // 3% into the bar: the old sub-minute sweep would refuse
      await svc.liveSweep(); expect(calls).toEqual(['a:XAUUSD', 'a:EURUSD'])
      calls.length = 0; Date.now = () => base + 3_500; await svc.liveSweep(); expect(calls).toEqual([]) // 1.5 s later: not due
      Date.now = () => base + 5_100; await svc.liveSweep(); expect(calls.length).toBe(2) // 3.1 s later: due
    } finally { Date.now = real }
  })
  it('stops after a trade on that pair this candle, resumes next candle', async () => {
    const real = Date.now
    const calls: string[] = []
    const svc = mk([bot('a', { watchlist: ['XAUUSD'], livePollMs: 1000 })], calls, true)
    try {
      const base = 1_800_000_000_000 - (1_800_000_000_000 % 60_000)
      Date.now = () => base + 10_000; await svc.liveSweep(); expect(calls).toEqual(['a:XAUUSD'])
      Date.now = () => base + 20_000; await svc.liveSweep(); expect(calls.length).toBe(1) // traded this bar already
      Date.now = () => base + 70_000; await svc.liveSweep(); expect(calls.length).toBe(2) // new candle
    } finally { Date.now = real }
  })
  it('the live engine feeds a forming bar to the script and skips an already-closed one', () => {
    const svc: any = Object.assign(Object.create(AutopilotService.prototype), {
      market: { getCandlesDeep: (_a: string, _tf: string, _n: number, closedOnly: boolean) => (closedOnly ? [{ time: 60, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }] : [{ time: 60, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }, { time: 120, open: 1.5, high: 1.9, low: 1.4, close: 1.8, volume: 2 }]) },
    })
    const b = svc.liveBarOf('XAUUSD', '1m')
    expect(b).toMatchObject({ o: 1.5, h: 1.9, l: 1.4, c: 1.8, body: 0.30000000000000004 })
    svc.market = { getCandlesDeep: (_a: string, _tf: string, _n: number, _c: boolean) => [{ time: 60, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }] }
    expect(svc.liveBarOf('XAUUSD', '1m')).toBeUndefined()
  })
})
