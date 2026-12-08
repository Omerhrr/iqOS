import { describe, it, expect } from 'bun:test'
import { ModeService } from '../src/plugins/os-mode'

const mk = (cfg: any = {}) => Object.assign(Object.create(ModeService.prototype), { config: { enabled: false, watchlist: [], watchlistMode: 'only', strategyIds: [], ...cfg }, ctx: { log: () => {}, use: () => ({}) }, rt: {}, setups: { invalidate() {} }, emit() {}, persist() {}, save() {}, strategyTickCursor: 0 }) as any
const liquid = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'XAUUSD', 'BTCUSD']
const pool = [...liquid, ...Array.from({ length: 200 }, (_, i) => `PAIR${i}`)]

describe('Auto Trader pair finding', () => {
  it('scanBatch is clamped 10..150 and poolMode / setup settings are accepted', () => {
    const a = mk()
    expect(a.configure({ scanBatch: 500, poolMode: 'setups', setupMinQuality: 40 }).config).toMatchObject({ scanBatch: 150, poolMode: 'setups', setupMinQuality: 40 })
    expect(a.configure({ scanBatch: 2 }).config.scanBatch).toBe(10)
    expect(a.configure({ poolMode: 'best' }).config.poolMode).toBe('best')
  })
  it('default batch is the old fixed 40: liquid majors + a rotating slice of the rest, every pair reached over successive ticks', () => {
    const a = mk(); const seen = new Set<string>()
    for (let k = 0; k < 8; k++) { const r = a.strategyScanSet(pool); expect(liquid.length + r.length).toBe(40); r.forEach((x: string) => seen.add(x)) }
    expect(seen.size).toBe(200)
  })
  it('a bigger batch covers the universe faster, a small one is clamped to at least the liquid majors + a few', () => {
    const big = mk({ scanBatch: 100 }); expect(liquid.length + big.strategyScanSet(pool).length).toBe(100)
    const small = mk({ scanBatch: 10 }); expect(liquid.length + small.strategyScanSet(pool).length).toBe(10)
    const all = mk({ scanBatch: 150 }); const seen = new Set<string>(); for (let k = 0; k < 2; k++) all.strategyScanSet(pool).forEach((x: string) => seen.add(x)); expect(seen.size).toBe(200)
  })
})
