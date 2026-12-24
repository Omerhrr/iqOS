import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { replayMslScript, barsFromTicks, type MslTick } from '../src/analytics/mslbacktest'
import { MarketDataService } from '../src/plugins/market-data'
import { OtcFootprintService } from '../src/plugins/otcfootprint'

const T0 = 1_700_000_040_000
/** quiet noise with a failed buyers' push every 10 minutes (chase up, fight at the top, sellers chase it back down) */
function tape(cycles: number): MslTick[] {
  let ts = T0, b = 161960, a = 161963
  const out: MslTick[] = []
  const s = (ms: number, db: number, da: number) => { ts += ms; b += db; a += da; out.push({ ts, price: Math.round((b + a) * 500) / 1e6, bid: b / 1000, ask: a / 1000 }) }
  s(0, 0, 0)
  for (let c = 0; c < cycles; c++) {
    for (let i = 0; i < 560; i++) { const d = i % 4 < 2 ? 1 : -1; s(1000, d, d) }
    for (let i = 0; i < 14; i++) { s(500, 1, 0); s(500, 0, 1) }
    for (let i = 0; i < 10; i++) { s(600, 1, 0); s(600, -1, 0) }
    for (let i = 0; i < 14; i++) { s(700, 0, -1); s(700, -1, 0) }
  }
  return out
}
const chart = (t: MslTick[]) => { // chart bars incl. 80 minutes of history before the first tick
  const m = barsFromTicks(t, 60), first = m[0]
  return [...Array.from({ length: 80 }, (_, i) => ({ ...first, time: first.time - (80 - i) * 60 })), ...m]
}
const TRAP = readFileSync(join(import.meta.dir, '..', 'examples', 'bidask-7-trapped.msl'), 'utf8')
const run = (t: MslTick[], script = TRAP, o = {}) => replayMslScript(chart(t), [], script, { ticks: t, stepSec: 5, scriptExpiry: true, expirySec: 60, warmupBars: 60, maxEvals: 80000, ...o })

describe('replay on recorded bid / ask ticks', () => {
  const t = tape(4)
  it('finds the failed push in every cycle, inside the candle, as a PUT', () => {
    const r = run(t)
    expect(r.error).toBeUndefined(); expect(r.scriptError).toBeUndefined()
    expect(r.trades.length).toBeGreaterThanOrEqual(3)
    expect(r.trades.every((x) => x.direction === 'put')).toBe(true)
    expect(r.trades.some((x) => x.time % 60 !== 0)).toBe(true)
    expect(r.trades.every((x) => x.expirySec === 120)).toBe(true) // the script's own expiry
    for (const x of r.trades) { // entry and exit are the last recorded prices at those moments
      const at = (sec: number) => t.filter((k) => k.ts < sec * 1000).at(-1)!.price
      expect(x.entry).toBe(at(x.time)); expect(x.exit).toBe(at(x.time + 120))
    }
  })
  it('does not look ahead: cutting the future off changes none of the earlier trades', () => {
    const full = run(t).trades, cut = t.slice(0, Math.floor(t.length * 0.6)), endSec = cut[cut.length - 1].ts / 1000 - 130
    const strip = (x: any[]) => x.filter((k) => k.time < endSec)
    expect(strip(run(cut).trades)).toEqual(strip(full))
    expect(strip(full).length).toBeGreaterThan(0)
  })
  it('script inputs reach the replay; the same ticks without quotes give no trade', () => {
    expect(run(t, TRAP, { inputs: { minTrapped: 50 } }).trades.length).toBe(0)
    expect(run(t.map(({ ts, price }) => ({ ts, price }))).trades.length).toBe(0)
  })
  it('a recording pause longer than a minute splits the run and nothing settles across it', () => {
    const a = tape(2), hole = a[a.length - 1].ts + 3_600_000 - T0
    const r = run([...a, ...tape(2).map((x) => ({ ...x, ts: x.ts + hole }))], 'call when true\nexpiry = 2\n')
    expect(r.segments).toBe(2)
    const end = a[a.length - 1].ts / 1000
    expect(r.trades.every((x) => x.time + 120 <= end + 5 || x.time > end + 3000)).toBe(true)
  })
  it('a broken script reports its error', () => {
    expect(run(t, 'call when tick.boughtAbove(10) > 0\nexpiry = 1\n').scriptError).toContain('price level')
  })
})

describe('one-second quote lane', () => {
  const svc = () => {
    const s: any = new OtcFootprintService()
    s.ctx = { log() {}, use: (n: string) => (n === 'omniTrader' ? { pinnedAssets: () => ['USDJPY'] } : undefined) }
    s.market = { mode: 'live', activeAsset: 'EURUSD', recentTicks: () => [{ ts: 99, price: 5 }] }
    return s
  }
  it('merges only the newest quotes of the pairs live scripts trade', async () => {
    const s = svc(), now = Date.now(); let asked = 0
    s.market.getTickSeries = async () => ({ dataSource: 'tick', points: [{ time: now / 1000 - 1, price: 1, bid: 0.9, ask: 1.1 }] })
    s.market.getQuotesSince = async (a: string, since: number) => { asked = since; return [{ time: now / 1000 - 1, price: 1 }, { time: now / 1000, price: 2, bid: 1.9, ask: 2.1 }] }
    await s.sweepFast(); await s.sweepFast()
    expect(asked).toBe(now - 1000)
    expect(s.buffers.get('USDJPY').map((t: any) => t.price)).toEqual([1, 2])
    expect(s.buffers.has('EURUSD')).toBe(false)
  })
  it('live price polls never enter the tick buffer', () => { const s = svc(); expect(s.ticksFor('USDJPY')).toEqual([]) })
  it('the sampled fallback is not taken for quotes', async () => {
    const m: any = Object.create(MarketDataService.prototype); m.mode = 'live'; m.liveUrl = 'http://x/'
    const real = globalThis.fetch; let src = 'sampled'
    ;(globalThis as any).fetch = async () => ({ json: async () => ({ ok: true, source: src, points: [{ time: 1, price: 1 }] }) })
    try {
      expect(await m.getQuotesSince('USDJPY', 1000)).toBeNull()
      src = 'quotes'; expect((await m.getQuotesSince('USDJPY', 1000)).length).toBe(1)
    } finally { globalThis.fetch = real }
  })
})
