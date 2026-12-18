// IQAIR//OS - Forex Factory "Trades" feed poller. Fetches the PUBLIC page https://www.forexfactory.com/trades about once a minute (no login, no private data), parses the
// Trade Feed table (analytics/fftrades.ts), keeps a rolling 6 h store, serves it to MSL as `ff.*` and writes a LOG-ONLY signal record for the watched pairs (gold by default)
// so the idea can be measured forward before anything trades on it (GET /ff_eval). Polite by design: one request a minute with jitter, a back-off on any error, and a
// hard stop of 30 minutes if the site answers with a block / challenge page - it never tries to get around one.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelContext, Plugin } from '../kernel'
import { FfStore, TraderBook, ffCanonical, ffDirection, parseFfTrades, type FfSummary, type FfTrade, type TraderStat } from '../analytics/fftrades'
import { setFfReader } from '../analytics/strategylang'
import type { MarketDataService } from './market-data'

const URL_TRADES = 'https://www.forexfactory.com/trades'
const DIR = join(process.cwd(), 'data')
const LOG_PATH = join(DIR, 'ff_signal_log.jsonl')
const CLAIMS_PATH = join(DIR, 'ff_claims.json')
const BOOK_PATH = join(DIR, 'ff_closed.jsonl') // every closed trade we saw with a result: the trader record book (kept 14 days)
const FRESH_SEC = 180
const LOG_MAX_BYTES = 3_000_000

export interface FfConfig { enabled: boolean; intervalSec: number; watch: string[]; windowMin: number; minTraders: number; minShare: number }
export interface FfLogRow { ts: number; sym: string; dir: 1 | -1 | 0; longs: number; shorts: number; opens: number; traders: number; windowMin: number; price: number | null }

export class FfTradesService {
  private ctx!: KernelContext
  private market: MarketDataService | null = null
  private store = new FfStore()
  private book = new TraderBook()
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastOkMs = 0
  private lastTryMs = 0
  private fails = 0
  private blockedUntilMs = 0
  private lastError = ''
  private lastRows = 0
  private lastSig = new Map<string, string>()
  private claims = new Map<string, number>() // canonical symbol -> epoch s: every event up to then is ignored (a spent signal / a trade still running)
  config: FfConfig = { enabled: process.env.FF_TRADES !== 'off', intervalSec: 60, watch: ['XAUUSD'], windowMin: 3, minTraders: 2, minShare: 0.7 }

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    try { this.market = ctx.use<MarketDataService>('market') } catch { this.market = null }
    try {
      if (existsSync(CLAIMS_PATH)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(CLAIMS_PATH, 'utf8')) as Record<string, number>)) if (Number.isFinite(v)) this.claims.set(k, v)
    } catch { /* start with no claims */ }
    this.loadBook()
    setFfReader({
      ok: () => this.fresh(),
      ageSec: () => (this.lastOkMs ? Math.round((Date.now() - this.lastOkMs) / 1000) : 999999),
      summary: (sym, w) => this.store.summary(sym, w, Math.floor(Date.now() / 1000)),
      signal: (sym, w, who) => this.signal(sym, w, who),
      ranking: (sym, hours, minTrades) => this.book.ranking(sym, hours, minTrades, Math.floor(Date.now() / 1000)),
      statOf: (who, sym, hours) => this.book.statOf(who, sym, hours, Math.floor(Date.now() / 1000)),
      claim: (sym, hold) => this.claim(sym, hold),
      sinceSec: (sym) => { const s = this.store.summary(sym, 6 * 3600, Math.floor(Date.now() / 1000)); return s.lastTs ? Math.max(0, Math.floor(Date.now() / 1000) - s.lastTs) : 999999 },
    })
    if (this.config.enabled) this.schedule(5_000)
    ctx.log('fftrades', this.config.enabled ? 'Forex Factory trades feed online (1 request/min, log-only watch: ' + this.config.watch.join(',') + ')' : 'Forex Factory trades feed OFF (FF_TRADES=off)')
  }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; setFfReader(null) }

  /** the newest open on `sym` that has not been spent, as the `ff.signal*` reads see it */
  signal(sym: string, windowSec: number, who = ''): { dir: 1 | -1; price: number | null; ts: number; nowSec: number } | null {
    const nowSec = Math.floor(Date.now() / 1000)
    const t = this.store.lastOpen(sym, windowSec, nowSec, this.claims.get(ffCanonical(sym)) ?? 0, who)
    return t ? { dir: t.pos === 'long' ? 1 : -1, price: t.price, ts: t.ts, nowSec } : null
  }

  /** spend the signal: ignore every event on `sym` up to now + holdSec */
  claim(sym: string, holdSec: number): void {
    const canon = ffCanonical(sym)
    this.claims.set(canon, Math.floor(Date.now() / 1000) + Math.max(0, Math.round(holdSec)))
    try { mkdirSync(DIR, { recursive: true }); writeFileSync(CLAIMS_PATH, JSON.stringify(Object.fromEntries(this.claims))) } catch { /* in-memory only */ }
  }

  /** read the persisted record book back (last 14 days) and rewrite it compact, so the file never grows without bound */
  private loadBook(): void {
    try {
      if (!existsSync(BOOK_PATH)) return
      const nowSec = Math.floor(Date.now() / 1000)
      const rows: FfTrade[] = []
      for (const l of readFileSync(BOOK_PATH, 'utf8').split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l) as FfTrade) } catch { /* skip a torn line */ } }
      this.book.add(rows, nowSec)
      const keep = this.book.all()
      writeFileSync(BOOK_PATH, keep.map((r) => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''))
    } catch { /* an unreadable book just starts empty */ }
  }
  private persistBook(fresh: FfTrade[], _nowSec: number): void {
    if (!fresh.length) return
    try { mkdirSync(DIR, { recursive: true }); appendFileSync(BOOK_PATH, fresh.map((r) => JSON.stringify(r)).join('\n') + '\n') } catch { /* in-memory only */ }
  }

  /** the ranked traders on one pair (or every pair with sym '*'): closed trades we saw, win rate, its Wilson lower bound (the score), average return. For GET /ff_traders and the Copilot. */
  traders(sym: string, hours: number, minTrades: number, top: number): { sym: string; hours: number; minTrades: number; seen: number; oldestAgeH: number | null; traders: TraderStat[] } {
    const nowSec = Math.floor(Date.now() / 1000)
    const oldest = this.book.oldestTs()
    return { sym: sym && sym !== '*' ? ffCanonical(sym) : '*', hours, minTrades, seen: this.book.size(), oldestAgeH: oldest ? Math.round(((nowSec - oldest) / 3600) * 10) / 10 : null, traders: this.book.ranking(sym, hours, minTrades, nowSec).slice(0, Math.max(1, Math.min(100, top))) }
  }

  private fresh(): boolean { return this.lastOkMs > 0 && Date.now() - this.lastOkMs <= FRESH_SEC * 1000 }

  setConfig(p: Partial<FfConfig>): FfConfig {
    if (p.intervalSec !== undefined && Number.isFinite(p.intervalSec)) this.config.intervalSec = Math.max(30, Math.min(600, Math.round(p.intervalSec)))
    if (p.watch) this.config.watch = [...new Set(p.watch.map((w) => ffCanonical(w)).filter(Boolean))].slice(0, 12)
    if (p.windowMin !== undefined && Number.isFinite(p.windowMin)) this.config.windowMin = Math.max(1, Math.min(30, p.windowMin))
    if (p.minTraders !== undefined && Number.isFinite(p.minTraders)) this.config.minTraders = Math.max(1, Math.min(20, Math.round(p.minTraders)))
    if (p.minShare !== undefined && Number.isFinite(p.minShare)) this.config.minShare = Math.max(0.5, Math.min(1, p.minShare))
    if (p.enabled !== undefined) {
      this.config.enabled = !!p.enabled
      if (this.timer) { clearTimeout(this.timer); this.timer = null }
      if (this.config.enabled) this.schedule(1_000)
    }
    return this.config
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.tick() }, ms)
  }

  private async tick(): Promise<void> {
    this.timer = null
    if (!this.config.enabled) return
    let next = this.config.intervalSec * 1000 + Math.round((Math.random() - 0.5) * 20_000)
    const now = Date.now()
    if (now < this.blockedUntilMs) next = this.blockedUntilMs - now + 1000
    else {
      try { await this.pollOnce() } catch (e) { this.noteFail(String(e instanceof Error ? e.message : e), false) }
      if (this.fails > 0) next = Math.min(30 * 60_000, this.config.intervalSec * 1000 * 2 ** Math.min(this.fails, 5))
      if (Date.now() < this.blockedUntilMs) next = this.blockedUntilMs - Date.now() + 1000
    }
    if (this.config.enabled) this.schedule(Math.max(15_000, next))
  }

  private noteFail(msg: string, block: boolean): void {
    this.fails++
    this.lastError = msg.slice(0, 200)
    if (block) this.blockedUntilMs = Date.now() + 30 * 60_000
    this.ctx.log('fftrades', 'poll failed: ' + this.lastError + (block ? ' - backing off 30 min' : ''))
  }

  /** one fetch + parse + store + signal log. Exposed for tests / an on-demand refresh. */
  async pollOnce(fetchFn: typeof fetch = fetch): Promise<{ rows: number; added: number }> {
    this.lastTryMs = Date.now()
    const res = await fetchFn(URL_TRADES, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; iqOS-ffwatch/1.0)', accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-US,en;q=0.8' },
      signal: AbortSignal.timeout(20_000),
    })
    const html = await res.text()
    if (res.status === 403 || res.status === 429 || res.status === 503 || /cf-chl|Just a moment|captcha/i.test(html.slice(0, 6000)) && !html.includes('trades_activity__row')) {
      this.noteFail(`blocked or challenged (HTTP ${res.status})`, true)
      return { rows: 0, added: 0 }
    }
    if (!res.ok) { this.noteFail(`HTTP ${res.status}`, false); return { rows: 0, added: 0 } }
    const trades = parseFfTrades(html)
    if (!trades.length) { this.noteFail('page loaded but no Trade Feed rows were found (layout changed?)', false); return { rows: 0, added: 0 } }
    const nowSec = Math.floor(Date.now() / 1000)
    const added = this.store.add(trades, nowSec)
    this.persistBook(this.book.add(trades, nowSec), nowSec)
    this.fails = 0; this.lastError = ''; this.lastOkMs = Date.now(); this.lastRows = trades.length
    this.logSignals(nowSec)
    return { rows: trades.length, added }
  }

  private priceOf(sym: string): number | null {
    try {
      const a = this.market?.listAssets().find((x) => ffCanonical(x.ticker) === sym && !/otc/i.test(x.ticker) && x.open !== false)
      if (!a) return null
      const c = this.market!.getCandles(a.ticker, '1m', 2, false)
      return c.length ? c[c.length - 1].close : null
    } catch { return null }
  }

  /** log-only: for each watched pair, append a row whenever the call (direction / counts) changes. Nothing here places an order. */
  private logSignals(nowSec: number): void {
    for (const sym of this.config.watch) {
      const s = this.store.summary(sym, this.config.windowMin * 60, nowSec)
      if (!s.opens) { this.lastSig.set(sym, ''); continue }
      const dir = ffDirection(s, this.config.minTraders, this.config.minShare)
      const sig = `${dir}|${s.longs}|${s.shorts}`
      if (this.lastSig.get(sym) === sig) continue
      this.lastSig.set(sym, sig)
      this.appendLog({ ts: nowSec, sym, dir, longs: s.longs, shorts: s.shorts, opens: s.opens, traders: s.traders, windowMin: this.config.windowMin, price: this.priceOf(sym) })
    }
  }

  private appendLog(r: FfLogRow): void {
    try {
      mkdirSync(DIR, { recursive: true })
      if (existsSync(LOG_PATH) && statSync(LOG_PATH).size > LOG_MAX_BYTES) renameSync(LOG_PATH, LOG_PATH + '.old')
      appendFileSync(LOG_PATH, JSON.stringify(r) + '\n')
    } catch { /* logging must never break the feed */ }
  }

  readLog(limit = 200): FfLogRow[] {
    try {
      if (!existsSync(LOG_PATH)) return []
      const lines = readFileSync(LOG_PATH, 'utf8').split('\n').filter(Boolean)
      return lines.slice(-limit).map((l) => JSON.parse(l) as FfLogRow)
    } catch { return [] }
  }

  status(windowMin = this.config.windowMin): { enabled: boolean; fresh: boolean; ageSec: number | null; lastRows: number; stored: number; oldestAgeMin: number | null; fails: number; blockedForMin: number; lastError: string; config: FfConfig; symbols: FfSummary[] } {
    const nowSec = Math.floor(Date.now() / 1000)
    const syms = this.store.symbols(windowMin * 60, nowSec)
    const oldest = this.store.oldestTs()
    return {
      enabled: this.config.enabled, fresh: this.fresh(), ageSec: this.lastOkMs ? Math.round((Date.now() - this.lastOkMs) / 1000) : null,
      lastRows: this.lastRows, stored: this.store.size(), oldestAgeMin: oldest ? Math.round((nowSec - oldest) / 60) : null,
      fails: this.fails, blockedForMin: Math.max(0, Math.round((this.blockedUntilMs - Date.now()) / 60_000)), lastError: this.lastError, config: this.config,
      symbols: syms.map((s) => this.store.summary(s, windowMin * 60, nowSec)).sort((a, b) => b.opens - a.opens),
    }
  }

  /** forward check of the logged calls: for every non-zero call, the move of the real pair's 1m closes `h` minutes later, in the call's direction. */
  evaluate(sym: string, horizons: number[] = [1, 3, 5]): { sym: string; calls: number; byHorizon: { min: number; n: number; hits: number; hitRate: number | null; avgPct: number | null }[]; note?: string } {
    const canon = ffCanonical(sym)
    const rows = this.readLog(5000).filter((r) => r.sym === canon && r.dir !== 0 && r.price)
    const a = this.market?.listAssets().find((x) => ffCanonical(x.ticker) === canon && !/otc/i.test(x.ticker))
    if (!a || !this.market) return { sym: canon, calls: rows.length, byHorizon: [], note: 'no matching real pair in the asset list' }
    const candles = this.market.getCandlesDeep(a.ticker, '1m', 2200, true)
    const out = horizons.map((h) => {
      let n = 0, hits = 0, sum = 0
      for (const r of rows) {
        const t0 = Math.floor(r.ts / 60) * 60
        const c = candles.find((x) => x.time === t0 + h * 60)
        if (!c || !r.price) continue
        const mv = ((c.close - r.price) / r.price) * 100 * r.dir
        n++; sum += mv; if (mv > 0) hits++
      }
      return { min: h, n, hits, hitRate: n ? hits / n : null, avgPct: n ? sum / n : null }
    })
    return { sym: canon, calls: rows.length, byHorizon: out, note: rows.length < 30 ? 'fewer than 30 logged calls: too few to say anything yet' : undefined }
  }
}

export const ffTradesPlugin: Plugin = {
  name: 'fftrades',
  start: async (ctx) => {
    const svc = new FfTradesService()
    ctx.provide('fftrades', svc)
    await svc.start(ctx)
  },
}
