// scanner panels follow the OTC Map, put live pairs with an option payout first, and keep their pairs fresh while somebody looks at them
import { afterEach, describe, expect, test } from 'bun:test'
import { MarketDataService } from '../src/plugins/market-data'
import { ScriptPanelService } from '../src/plugins/scriptpanel'
import { setOtcMarks } from '../src/lib/otc'

const realFetch = globalThis.fetch
const realNow = Date.now
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow })

function panel() {
  const scanned: string[] = []
  const assets = [
    { ticker: 'CHART1', open: true }, { ticker: 'CHART2', open: true }, { ticker: 'PAYDEAD', open: true }, { ticker: 'EURUSD', open: true },
    { ticker: 'ZZTESTFLAG', open: true, otc: true }, { ticker: 'EURUSD-OTC', open: true }, { ticker: 'SHUT', open: false }, { ticker: 'ZZTESTMARK', open: true },
  ].map((a) => ({ name: a.ticker, category: 'forex', ...a }))
  const live = new Set(['EURUSD', 'CHART2', 'EURUSD-OTC'])
  const market = { listAssets: () => assets, barAgeSec: (t: string) => (live.has(t) ? 60 : Infinity), sellsOption: (t: string) => !t.startsWith('CHART') }
  const meta = { testScript: (_s: string, asset: string) => { scanned.push(asset); return { ok: true, direction: 'none', confidence: 0 } } }
  const svc: any = new ScriptPanelService()
  svc.ctx = { log() {}, use: (n: string) => (n === 'market' ? market : meta) }
  return { svc, scanned, draft: (o: object) => svc.draft({ name: 'x', script: 'call when false', tf: '1m', source: 'open', limit: 50, ...o }) }
}

describe('panel source "open"', () => {
  test('real only: flagged and spelled OTC pairs stay out, live + payout first', () => {
    const { svc, draft } = panel()
    expect(svc.pairsFor(draft({ includeOtc: false }), 'EURUSD').pairs).toEqual(['EURUSD', 'CHART2', 'PAYDEAD', 'ZZTESTMARK', 'CHART1'])
  })
  test('OTC on adds them; the limit keeps the best ones', () => {
    const { svc, draft } = panel()
    expect(svc.pairsFor(draft({ includeOtc: true }), 'EURUSD').pairs).toContain('ZZTESTFLAG')
    expect(svc.pairsFor(draft({ includeOtc: true, limit: 2 }), 'EURUSD').pairs).toEqual(['EURUSD', 'EURUSD-OTC'])
  })
  test('an OTC Map mark wins over the flag and the name', () => {
    const { svc, draft } = panel()
    const save = setOtcMarks
    save(['ZZTESTFLAG'], 'real'); save(['ZZTESTMARK'], 'otc')
    try {
      const p = svc.pairsFor(draft({ includeOtc: false }), 'EURUSD').pairs
      expect(p).toContain('ZZTESTFLAG'); expect(p).not.toContain('ZZTESTMARK')
    } finally { save(['ZZTESTFLAG', 'ZZTESTMARK'], null) }
  })
  test('its payout pairs are kept fresh only while the panel is looked at', () => {
    const { svc, draft } = panel()
    expect(svc.warmAssets()).toEqual([])
    svc.run(draft({ includeOtc: false }), 'EURUSD', { force: true })
    expect(svc.warmAssets()).toEqual(['EURUSD', 'PAYDEAD', 'ZZTESTMARK'])
    const t = realNow(); Date.now = () => t + 200_000
    expect(svc.warmAssets()).toEqual([])
  })
  test('a "current" panel warms nothing', () => {
    const { svc, draft } = panel()
    svc.run(draft({ source: 'current' }), 'EURUSD', { force: true })
    expect(svc.warmAssets()).toEqual([])
  })
})

function feed(warm: Record<string, string[]>) {
  const m: any = new MarketDataService()
  Object.assign(m, {
    ctx: { log: () => {}, use: (n: string) => (warm[n] ? { warmAssets: () => warm[n] } : undefined), bus: { emit: () => {} } },
    mode: 'live', liveUrl: 'http://x', activeAsset: 'EURUSD',
  })
  for (const a of ['EURUSD', 'LIVE1', 'DEAD1', 'BUSY1', 'XAUUSD-op']) for (const tf of ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']) m.closed.set(m.key(a, tf), [])
  return m
}
const bars = (end: number) => Array.from({ length: 240 }, (_, i) => ({ time: end - (239 - i) * 60, open: 1 + i / 1e4, high: 1.1 + i / 1e4, low: 0.9, close: 1 + i / 1e4, volume: 5 }))

describe('feed rotation', () => {
  test('panel pairs join the traders, no doubles, IQ spelling kept', () => {
    const m = feed({ mode: ['LIVE1', 'EURUSD'], scriptpanel: ['LIVE1', 'XAUUSD-op'] })
    expect(m.universeRotation(['EURUSD']).sort()).toEqual(['LIVE1', 'XAUUSD-op'])
  })
  test('candles only, live pair stored, closed market rests 10 min, a busy connection proves nothing', async () => {
    const m = feed({ scriptpanel: ['LIVE1', 'DEAD1', 'BUSY1'] })
    const now = Math.floor(realNow() / 60_000) * 60
    const urls: string[] = []
    globalThis.fetch = (async (u: string) => {
      urls.push(String(u))
      if (String(u).includes('BUSY1')) throw new Error('busy')
      return new Response(JSON.stringify({ ok: true, candles: bars(String(u).includes('DEAD1') ? now - 86_400 : now) }))
    }) as any
    for (const a of ['LIVE1', 'DEAD1', 'BUSY1']) await m.pollLiveAsset('http://x', a, true, false)
    expect(urls.length).toBe(3); expect(urls.every((u) => u.includes('/candles'))).toBe(true)
    expect(m.barAgeSec('LIVE1')).toBeLessThan(130); expect(m.barAgeSec('DEAD1')).toBeGreaterThan(80_000); expect(m.barAgeSec('BUSY1')).toBe(Infinity)
    expect(m.closed.get(m.key('LIVE1', '5m')).length).toBeGreaterThan(40)
    expect(m.pollFailStreak).toBe(0)
    expect(m.universeRotation([]).sort()).toEqual(['BUSY1', 'LIVE1'])
    const t = realNow(); Date.now = () => t + 601_000
    expect(m.universeRotation([]).sort()).toEqual(['BUSY1', 'DEAD1', 'LIVE1'])
  })
  test('the normal poll still reads the price', async () => {
    const m = feed({})
    const urls: string[] = []
    globalThis.fetch = (async (u: string) => { urls.push(String(u)); return new Response(JSON.stringify({ ok: true, price: 1.5, candles: bars(Math.floor(realNow() / 60_000) * 60) })) }) as any
    await m.pollLiveAsset('http://x', 'EURUSD', true)
    expect(urls.some((u) => u.includes('/price'))).toBe(true)
  })
  test('sold as an option: every group counts, digital too, chart-only and closed do not', async () => {
    const m = feed({}); m.syncDynamicInstruments = () => {}
    const row = (ticker: string, category: string, is_open: boolean, payout: number | null = null) => ({ ticker, category, is_open, payout })
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, assets: [
      row('NVDA', 'binary', true, 0.85), row('NVDA', 'cfd', true), row('XAUUSD-op', 'digital', true), row('AMD-op', 'digital', false), row('ZTS', 'cfd', true), row('BB1', 'blitz', true, 0.8), row('OLD', 'binary', false, 0.8), row('OLD', 'cfd', true),
    ] }))) as any
    await m.fetchSidecarAssets()
    expect(['NVDA', 'XAUUSD-op', 'AMD-op', 'ZTS', 'BB1', 'OLD', 'NOPE'].filter((t) => m.sellsOption(t))).toEqual(['NVDA', 'XAUUSD-op', 'BB1'])
  })
})

test('a digital twin is skipped only while the plain pair is sold as a real pair', () => {
  const svc: any = new ScriptPanelService()
  const sold = new Set(['EURUSD', 'EURUSD-op', 'XAUUSD-op', 'ETHUSD', 'ETHUSD-op'])
  const market = { sellsOption: (t: string) => sold.has(t), listedOtc: (t: string) => t === 'ETHUSD' }
  expect([...sold].filter((t) => svc.optionPair(market, t))).toEqual(['EURUSD', 'XAUUSD-op', 'ETHUSD', 'ETHUSD-op'])
})
