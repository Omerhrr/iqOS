// pair.close("BINANCE:BTCUSD") must mean the same in a running strategy (the live feed) as in a replay (Binance history)
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.chdir(mkdtempSync(join(tmpdir(), 'bnlive-')))
const { MetaStrategyService } = await import('../src/plugins/metastrategy')
const { MarketDataService } = await import('../src/plugins/market-data')
const { BinanceFeed, binanceLiveSeries, setActiveBinanceFeed } = await import('../src/plugins/binancefeed')
const { backtestMslScript } = await import('../src/analytics/mslbacktest')
afterEach(() => setActiveBinanceFeed(null))

const last = Math.floor(Date.now() / 60_000) * 60 - 60
const bars = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => { const c = f(i); return { time: last - (n - 1 - i) * 60, open: c, high: c + 5, low: c - 5, close: c, volume: 10 } })
const mkFeed = (cs: ReturnType<typeof bars>) => {
  const f = new BinanceFeed({ dataDir: join(process.cwd(), 'bn' + Math.random()) }); f.setRecorder(false)
  const fa = f as any; fa.connected = true; fa.lastMsgMs = Date.now(); fa.enabled = true
  for (const c of cs) f.addMinute('BTCUSDT', { ...c, quoteVolume: 0, trades: 1, takerBuy: 4 }, false)
  setActiveBinanceFeed(f); return f
}
const base = bars(300, (i) => 48000 + Math.round(200 * Math.sin(i / 9)) + ((i * 7919) % 13))

test('closed minutes, volume and buy volume; past windows and unknown coins are refused', () => {
  mkFeed(base)
  const s = binanceLiveSeries('BINANCE:BTCUSD', '1m', 240)!
  expect(s.close.length).toBe(240); expect(s.time![239]).toBe(last); expect(s.close[239]).toBe(base[299].close); expect(s.volume[239]).toBe(10)
  expect(binanceLiveSeries('BINANCE:BTCUSD:BUY', '1m', 240)!.volume[239]).toBe(4)
  expect(binanceLiveSeries('BINANCE:BTCUSD:BUY', '5m', 240)!.volume.every((v) => v === 20)).toBe(true)
  for (const [n, tf] of [['BINANCE:BTCUSD@90', '1m'], ['BINANCE:DOGEUSD', '1m'], ['BINANCE:BTCUSD', '5s']]) expect(binanceLiveSeries(n, tf, 240)).toBeUndefined()
})
test('a silent or missing feed gives nothing', () => {
  expect(binanceLiveSeries('BINANCE:BTCUSD', '1m', 240)).toBeUndefined()
  ;(mkFeed(base) as any).lastMsgMs = Date.now() - 60_000
  expect(binanceLiveSeries('BINANCE:BTCUSD', '1m', 240)).toBeUndefined()
})
const script = `let v = (ohlc(-1).c / pair.close("BINANCE:BTCUSD", -1) - 1) * 10000\nput when v > 3\ncall when v < -3\nconfidence = 60\nexpiry = 1`
const service = (iq: ReturnType<typeof bars>) => {
  const svc = new MetaStrategyService() as any, m: any = new MarketDataService()
  m.getCandlesDeep = (_a: string, _t: string, n: number) => iq.slice(-n); svc.market = m; return svc
}
test('live and replay give the same call on the same candles', () => {
  mkFeed(base)
  let seen = 0
  for (let shift of [-40, 0, 40]) {
    const iq = base.map((c, i) => i === 298 || i === 299 ? { ...c, open: c.open + shift, close: c.close + shift, high: c.high + 50, low: c.low - 50 } : c)
    const live = service(iq).testScript(script, 'BTCUSD', '1m')
    expect(live.ok).toBe(true)
    const r = backtestMslScript(iq as never, script, { asset: 'BTCUSD', expiryBars: 1, barSeconds: 60, partners: { 'BINANCE:BTCUSD': base } as never })
    const t = r.trades.find((x: any) => x.index === 298 || x.entryTime === iq[298].time || x.time === iq[298].time) ?? r.trades[r.trades.length - 1]
    expect(live.direction).toBe(shift > 0 ? 'put' : shift < 0 ? 'call' : 'none')
    expect(t?.direction ?? 'none').toBe(live.direction); seen++
  }
  expect(seen).toBe(3)
})
test('the newest Binance minute missing: no trade, never an older price', () => {
  mkFeed(base.slice(0, 299))
  const r = service(base.map((c, i) => i === 299 ? { ...c, close: c.close + 400 } : c)).testScript(script, 'BTCUSD', '1m')
  expect(r.ok).toBe(false); expect(String(r.error)).toMatch(/no candle of "BINANCE:BTCUSD"/)
})
test('a bot on such a script waits for the Binance minute', () => {
  const svc = new MetaStrategyService() as any
  svc.get = () => ({ id: 'x', script })
  expect(svc.usesBinanceData('x')).toBe(true)
  svc.get = () => ({ id: 'x', script: 'call when pair.close("EURUSD", -1) > 1' })
  expect(svc.usesBinanceData('x')).toBe(false)
})
