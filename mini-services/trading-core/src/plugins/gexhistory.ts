// IQAIR//OS - OPTION TRADES -> GAMMA EXPOSURE FOR REPLAYS. Reads Deribit's public option trades (no login), adds them up per half hour and keeps each finished day on disk.
// A script tested on Bitcoin or Ethereum candles can then read:   pair.close("GEX:BTC", -1)        dealers' net gamma, $ million per 1% move (above 0 = moves get damped)
//   pair.close("GEX:BTC:GROSS", -1) without signs    pair.close("GEX:BTC:FLIP", -1) price where it changes sign    :UP / :DOWN strike with the most damping gamma above / below    (0 = none)
// The first use of a stretch starts a slow download in the background and the replay answers with its progress: run it again when that is done. A bar only sees half hours that were over by its close.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DealerBook, SNAP_SEC, addUpDay, type FlowDay, type GexSnap, type OptTrade } from '../analytics/gex'
import type { HistBar } from './binancehistory'

const DAY = 86_400
/** days of trades collected before the first bar: short-dated options carry nearly all the gamma */
export const GEX_LOOKBACK_DAYS = 35
const FIELDS = { '': 'net', GROSS: 'gross', FLIP: 'flip', UP: 'up', DOWN: 'down' } as const
export interface GexName { coin: 'BTC' | 'ETH'; field: (typeof FIELDS)[keyof typeof FIELDS] }
export function parseGexName(name: string): GexName | null {
  const m = /^GEX:(BTC|ETH)(?::(GROSS|FLIP|UP|DOWN))?$/i.exec(name.trim())
  return m ? { coin: m[1].toUpperCase() as GexName['coin'], field: FIELDS[(m[2] ?? '').toUpperCase() as keyof typeof FIELDS] } : null
}
interface Job { done: number; total: number; error: string; running: boolean }

export class GexHistory {
  private jobs = new Map<string, Job>()
  private today = new Map<string, { day: number; until: number; flow: FlowDay }>()
  private series = new Map<string, Promise<GexSnap[]>>()
  private hosts = (process.env.DERIBIT_REST_URL ?? 'https://www.deribit.com,https://history.deribit.com').split(',').map((h) => h.trim().replace(/\/$/, ''))
  constructor(private dir = join(process.cwd(), 'data', 'deribit', 'flow'), private now: () => number = Date.now, private pauseMs = 220) {}

  private file(coin: string, day: number): string { return join(this.dir, coin, `${new Date(day * 1000).toISOString().slice(0, 10)}.json`) }
  private async ask(host: string, coin: string, from: number, to: number): Promise<{ trades: any[]; more: boolean }> {
    for (let tries = 0; ; tries++) {
      await new Promise((r) => setTimeout(r, this.pauseMs * (tries ? 20 * tries : 1)))
      let why = ''
      try {
        const res = await fetch(`${host}/api/v2/public/get_last_trades_by_currency_and_time?currency=${coin}&kind=option&start_timestamp=${from}&end_timestamp=${to}&count=1000&sorting=asc`, { signal: AbortSignal.timeout(30_000) })
        const j = (await res.json()) as any
        if (res.ok && Array.isArray(j?.result?.trades)) return { trades: j.result.trades, more: !!j.result.has_more }
        why = `HTTP ${res.status} ${String(j?.error?.message ?? '').slice(0, 80)}`
      } catch (e) { why = String(e instanceof Error ? e.message : e).slice(0, 120) }
      if (tries >= 4) throw new Error(`Deribit: ${why}`)
    }
  }
  private async download(coin: string, day: number, untilMs: number): Promise<FlowDay> {
    for (const host of this.hosts) {
      const seen = new Set<string>(), out: OptTrade[] = []
      let from = day * 1000
      for (;;) {
        const { trades, more } = await this.ask(host, coin, from, untilMs)
        let fresh = 0, last = from
        for (const t of trades) {
          last = Math.max(last, Number(t.timestamp))
          if (seen.has(String(t.trade_id))) continue
          seen.add(String(t.trade_id)); fresh++
          const o: OptTrade = { instrument: String(t.instrument_name), side: t.direction === 'sell' ? 'sell' : 'buy', amount: Number(t.amount), iv: Number(t.iv) || 0, index: Number(t.index_price) || 0, ts: Number(t.timestamp) }
          if (o.amount > 0 && o.ts >= day * 1000 && o.ts <= untilMs) out.push(o)
        }
        if (!more || !trades.length) break
        from = fresh ? last : last + 1 // the same millisecond is asked again so nothing is skipped
      }
      if (out.length) return addUpDay(out, day)
    }
    throw new Error(`Deribit gives no ${coin} option trades for ${new Date(day * 1000).toISOString().slice(0, 10)}`)
  }

  private day(coin: string, day: number): FlowDay | null {
    const t = this.today.get(coin)
    if (t?.day === day) return t.flow
    const f = this.file(coin, day)
    if (!existsSync(f)) return null
    try { return JSON.parse(readFileSync(f, 'utf8')) as FlowDay } catch { return null }
  }
  private stale(coin: string, day: number): boolean {
    const cur = Math.floor(this.now() / 1000 / DAY) * DAY, t = this.today.get(coin)
    if (day === cur) return !(t && t.day === day && this.now() - t.until < 6 * 3_600_000)
    return !existsSync(this.file(coin, day))
  }
  private start(coin: string, days: number[]): Job {
    const held = this.jobs.get(coin)
    if (held?.running) return held
    const job: Job = { done: 0, total: days.length, error: '', running: true }
    this.jobs.set(coin, job)
    void (async () => {
      try {
        for (const d of days) {
          const until = Math.min(this.now(), (d + DAY) * 1000 - 1), whole = this.now() > (d + DAY) * 1000 + 600_000
          const flow = await this.download(coin, d, until)
          if (whole) { mkdirSync(join(this.dir, coin), { recursive: true }); writeFileSync(this.file(coin, d), JSON.stringify(flow)) }
          else this.today.set(coin, { day: d, until, flow })
          job.done++
        }
      } catch (e) { job.error = String(e instanceof Error ? e.message : e) }
      job.running = false
    })()
    return job
  }

  /** throws with the progress while days are missing */
  private need(coin: string, first: number, last: number): void {
    const miss: number[] = []
    for (let d = last; d >= first; d -= DAY) if (this.stale(coin, d)) miss.push(d)
    if (!miss.length) return
    const before = this.jobs.get(coin), failed = before && !before.running && before.error ? ` Last problem: ${before.error}.` : ''
    const job = this.start(coin, miss)
    throw new Error(`gamma data for ${coin}: ${miss.length} day(s) still to download, running in the background now (${job.done} of ${job.total} done).${failed} Run this again in a few minutes.`)
  }

  private async build(coin: string, first: number, last: number): Promise<GexSnap[]> {
    const book = new DealerBook(), out: GexSnap[] = [], lookEnd = first + GEX_LOOKBACK_DAYS * DAY
    for (let d = first; d <= last; d += DAY) {
      const flow = this.day(coin, d), rows = new Map<number, FlowDay['rows']>(), px = new Map(flow?.px ?? [])
      for (const r of flow?.rows ?? []) { const a = rows.get(r[0]); if (a) a.push(r); else rows.set(r[0], [r]) }
      const t = this.today.get(coin), until = t?.day === d ? t.until / 1000 : Infinity
      for (let s = 0; s < DAY / SNAP_SEC; s++) {
        const end = d + (s + 1) * SNAP_SEC
        if (end > until) return out
        book.add(rows.get(s) ?? []); book.price = px.get(s) ?? book.price
        if (end >= lookEnd) { const g = book.snap(end); if (g) out.push(g) }
      }
      await new Promise((r) => setTimeout(r, 0)) // the live bots share this process
    }
    return out
  }
  async snaps(coin: string, from: number, to: number): Promise<GexSnap[]> {
    const day0 = Math.floor(from / DAY) * DAY, first = day0 - GEX_LOOKBACK_DAYS * DAY, last = Math.floor(to / DAY) * DAY
    this.need(coin, first, last)
    const key = `${coin}-${first}-${last}-${this.today.get(coin)?.day === last ? this.today.get(coin)!.until : 0}`
    let p = this.series.get(key)
    if (!p) { p = this.build(coin, first, last); this.series.set(key, p); p.catch(() => this.series.delete(key)); while (this.series.size > 6) this.series.delete(this.series.keys().next().value as string) }
    return p
  }

  /** one bar per asked bar time (seconds), holding the newest snapshot that was finished when the bar closed; none older than 2 hours */
  async bars(n: GexName, times: number[], tfSec: number): Promise<HistBar[]> {
    if (!times.length) return []
    const s = await this.snaps(n.coin, times[0], times[times.length - 1] + tfSec), out: HistBar[] = []
    let i = -1
    for (const t of times) {
      while (i + 1 < s.length && s[i + 1].time <= t + tfSec) i++
      if (i < 0 || t + tfSec - s[i].time > 7200) continue
      const v = s[i][n.field]; out.push({ time: t, open: v, high: v, low: v, close: v, volume: 0 })
    }
    return out
  }
}
let one: GexHistory | null = null
export const gexHistory = (): GexHistory => (one ??= new GexHistory())
