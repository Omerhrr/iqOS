// IQAIR//OS - MONTHS OF BINANCE MINUTES FOR REPLAYS. IQ hands out about 45 days of 1m candles; Binance's public klines go back years and carry the taker-buy volume (who hit the market).
// A replay asks for them by name:  BINANCE:BTCUSD         newest candles
//                                  BINANCE:BTCUSD@90      the window that ended 90 days ago
// and a script can read them next to IQ's own candles: pair.close("BINANCE:BTCUSD", -1), pair.volume("BINANCE:BTCUSD", -1), pair.volume("BINANCE:BTCUSD:BUY", -1) = bought at the ask.
// It is ANOTHER market: good for judging whether an idea holds over a year, not proof of what IQ pays. Full blocks are kept on disk, so a second replay asks Binance for nothing.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface HistBar { time: number; open: number; high: number; low: number; close: number; volume: number }
/** time (s), open, high, low, close, volume, taker-buy volume */
type Row = [number, number, number, number, number, number, number]

const BLOCK_SEC = 60_000 // 1000 minutes = one klines answer
const MEM_BLOCKS = 1200
const PARALLEL = 4

export interface BinanceName { symbol: string; buy: boolean; daysAgo: number }
export function parseBinanceName(name: string): BinanceName | null {
  const m = /^BINANCE:([A-Z0-9]{2,10})USDT?(?::(BUY))?(?:@(\d{1,4}))?$/i.exec(name.trim())
  return m ? { symbol: `${m[1].toUpperCase()}USDT`, buy: !!m[2], daysAgo: Number(m[3] ?? 0) } : null
}

export class BinanceHistory {
  private mem = new Map<string, Row[]>()
  private base = (process.env.BINANCE_REST_URL ?? 'https://api.binance.com').replace(/\/$/, '')
  constructor(private dir = join(process.cwd(), 'data', 'binance', 'hist'), private now: () => number = Date.now) {}

  private keep(key: string, rows: Row[]): Row[] {
    this.mem.delete(key); this.mem.set(key, rows)
    while (this.mem.size > MEM_BLOCKS) this.mem.delete(this.mem.keys().next().value as string)
    return rows
  }

  private async block(symbol: string, b: number): Promise<Row[]> {
    const key = `${symbol}-${b}`, held = this.mem.get(key)
    if (held) return this.keep(key, held)
    const file = join(this.dir, symbol, `${b}.json`)
    if (existsSync(file)) { try { return this.keep(key, JSON.parse(readFileSync(file, 'utf8')) as Row[]) } catch { /* damaged file: ask again */ } }
    const res = await fetch(`${this.base}/api/v3/klines?symbol=${symbol}&interval=1m&limit=1000&startTime=${b * BLOCK_SEC * 1000}&endTime=${(b + 1) * BLOCK_SEC * 1000 - 1}`, { signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(res.status === 400 ? `Binance has no market ${symbol}` : `Binance history ${symbol}: HTTP ${res.status}${res.status === 429 || res.status === 418 ? ' (asked too often, wait a few minutes)' : ''}`)
    const nowMs = this.now()
    const rows = ((await res.json()) as unknown[][]).filter((r) => Number(r[6]) < nowMs) // the minute still forming is left out
      .map((r) => [Math.floor(Number(r[0]) / 1000), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[5]), Number(r[9])] as Row)
      .filter((r) => r.every(Number.isFinite) && r[4] > 0)
    if ((b + 1) * BLOCK_SEC * 1000 > nowMs) return rows // unfinished block: never kept
    if (rows.length) { mkdirSync(join(this.dir, symbol), { recursive: true }); void writeFile(file, JSON.stringify(rows)).catch(() => { /* cache only */ }) }
    return this.keep(key, rows)
  }

  /** closed minutes with from <= time <= to */
  async minutes(symbol: string, from: number, to: number): Promise<Row[]> {
    const first = Math.floor(from / BLOCK_SEC), last = Math.floor(to / BLOCK_SEC)
    const got: Row[][] = new Array(last - first + 1)
    let next = first
    await Promise.all(Array.from({ length: PARALLEL }, async () => { while (next <= last) { const b = next++; got[b - first] = await this.block(symbol, b) } }))
    return got.flat().filter((r) => r[0] >= from && r[0] <= to)
  }

  /** candles of a "BINANCE:..." name between two bar times, on any timeframe of whole minutes; only complete buckets */
  async between(n: BinanceName, tfSec: number, from: number, to: number): Promise<HistBar[]> {
    const rows = await this.minutes(n.symbol, from, to + tfSec - 60)
    const out: HistBar[] = []
    for (const r of rows) {
      const t = r[0] - (r[0] % tfSec), v = n.buy ? r[6] : r[5], cur = out[out.length - 1]
      if (cur && cur.time === t) { cur.high = Math.max(cur.high, r[2]); cur.low = Math.min(cur.low, r[3]); cur.close = r[4]; cur.volume += v }
      else out.push({ time: t, open: r[1], high: r[2], low: r[3], close: r[4], volume: v })
    }
    return out
  }

  /** the last `count` closed candles of the window that ended n.daysAgo days ago */
  async window(n: BinanceName, tfSec: number, count: number): Promise<HistBar[]> {
    const nowSec = Math.floor(this.now() / 1000), end = nowSec - (nowSec % tfSec) - tfSec - n.daysAgo * 86_400
    return this.between(n, tfSec, end - (count - 1) * tfSec, end)
  }
}

let one: BinanceHistory | null = null
export const binanceHistory = (): BinanceHistory => (one ??= new BinanceHistory())
