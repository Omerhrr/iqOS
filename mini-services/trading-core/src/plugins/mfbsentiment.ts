// IQAIR//OS - Myfxbook "Community Outlook" poller. Fetches the PUBLIC page https://www.myfxbook.com/community/outlook (no login) about every 75 s (Myfxbook refreshes it every 60 s),
// parses it (analytics/mfbsentiment.ts), keeps the latest snapshot + a 6 h history of the long share and serves it to MSL as `mfb.*`.
// Polite by design: one request per interval with jitter, back-off on any error, and a 30-minute stop if the site answers with a block / challenge page - it never tries to get around one.
import type { KernelContext, Plugin } from '../kernel'
import { MfbStore, MfbHeatStore, mfbCanonical, parseMfbHeat, parseMfbWidget, type MfbHeatRow, type MfbRow } from '../analytics/mfbsentiment'
import { setMfbReader } from '../analytics/strategylang'

// The main Community Outlook page answers the VPS with HTTP 403 (datacenter addresses are refused), so the feed reads Myfxbook's own EMBEDDABLE widget instead: it is published for other sites to embed, lives on a
// different host and carries the same numbers for the symbols asked for (the 30 below). The 30 are myfxbook symbol ids, in this order: EURUSD GBPUSD USDJPY GBPJPY USDCAD EURAUD EURJPY AUDCAD AUDJPY AUDNZD AUDUSD CADJPY EURCAD EURCHF EURGBP
// EURNZD GBPCAD GBPCHF NZDCAD NZDJPY NZDUSD USDCHF CHFJPY AUDCHF GBPNZD NZDCHF XAGUSD XAUUSD CADCHF GBPAUD.
const URL_OUTLOOK = 'https://widgets.mfbcdn.net/widgets/outlook.html?type=1&symbols=,1,2,3,4,5,6,7,8,9,10,11,12,13,14,17,20,24,25,26,27,28,29,46,47,48,49,50,51,103,107'
// the heat-map page is refused (403) from the VPS like the main outlook page, so this reads Myfxbook's embeddable heat-map widget (same host as the outlook widget): AUDCAD AUDCHF AUDJPY AUDNZD AUDUSD CADCHF CADJPY CHFJPY EURAUD EURCAD EURCHF EURGBP EURJPY EURNZD EURUSD GBPAUD GBPCAD GBPCHF GBPJPY GBPNZD GBPUSD NZDCAD NZDCHF NZDJPY NZDUSD USDCAD USDCHF USDJPY XAGUSD XAUUSD
const URL_HEAT = 'https://widgets.mfbcdn.net/widgets/heat-map.html?symbols=8,9,10,11,12,6,13,14,17,7,1,4,2,28,5,29,3,50,47,103,46,25,24,107,20,48,26,49,27,51&type=0'
const FRESH_SEC = 300

export interface MfbConfig { enabled: boolean; intervalSec: number; heat: boolean }

export class MfbSentimentService {
  private ctx!: KernelContext
  private store = new MfbStore()
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastOkMs = 0
  private fails = 0
  private blockedUntilMs = 0
  private lastError = ''
  private lastRows = 0
  // the heat-map feed has its own timer, back-off and block state: a problem with one page never slows or stops the other
  private heat = new MfbHeatStore()
  private heatTimer: ReturnType<typeof setTimeout> | null = null
  private heatLastOkMs = 0
  private heatFails = 0
  private heatBlockedUntilMs = 0
  private heatError = ''
  config: MfbConfig = { enabled: process.env.MFB_OUTLOOK !== 'off', intervalSec: 75, heat: process.env.MFB_HEAT !== 'off' }

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    setMfbReader({
      ok: () => this.fresh(),
      ageSec: () => (this.lastOkMs ? Math.round((Date.now() - this.lastOkMs) / 1000) : 999999),
      row: (sym) => this.store.get(sym),
      change: (sym, mins) => this.store.change(sym, mins, Math.floor(Date.now() / 1000)),
      heatOk: () => this.heatFresh(),
      heat: (sym) => this.heat.get(sym),
    })
    if (this.config.enabled) { this.schedule(7_000); if (this.config.heat) this.scheduleHeat(25_000) }
    ctx.log('mfbsentiment', this.config.enabled ? 'Myfxbook community outlook online (1 request / ~75 s)' : 'Myfxbook community outlook OFF (MFB_OUTLOOK=off)')
  }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; if (this.heatTimer) clearTimeout(this.heatTimer); this.heatTimer = null; setMfbReader(null) }

  private fresh(): boolean { return this.lastOkMs > 0 && Date.now() - this.lastOkMs <= FRESH_SEC * 1000 }
  private heatFresh(): boolean { return this.heatLastOkMs > 0 && Date.now() - this.heatLastOkMs <= FRESH_SEC * 1000 }

  setConfig(p: Partial<MfbConfig>): MfbConfig {
    if (p.intervalSec !== undefined && Number.isFinite(p.intervalSec)) this.config.intervalSec = Math.max(60, Math.min(900, Math.round(p.intervalSec)))
    if (p.enabled !== undefined) {
      this.config.enabled = !!p.enabled
      if (this.timer) { clearTimeout(this.timer); this.timer = null }
      if (this.heatTimer) { clearTimeout(this.heatTimer); this.heatTimer = null }
      if (this.config.enabled) { this.schedule(1_000); if (this.config.heat) this.scheduleHeat(6_000) }
    }
    if (p.heat !== undefined) {
      this.config.heat = !!p.heat
      if (this.heatTimer) { clearTimeout(this.heatTimer); this.heatTimer = null }
      if (this.config.enabled && this.config.heat) this.scheduleHeat(1_000)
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
    if (this.config.enabled) this.schedule(Math.max(30_000, next))
  }

  private noteFail(msg: string, block: boolean): void {
    this.fails++
    this.lastError = msg.slice(0, 200)
    if (block) this.blockedUntilMs = Date.now() + 30 * 60_000
    this.ctx?.log('mfbsentiment', 'poll failed: ' + this.lastError + (block ? ' - backing off 30 min' : ''))
  }

  /** one fetch + parse + store. Exposed for tests / an on-demand refresh. */
  async pollOnce(fetchFn: typeof fetch = fetch): Promise<{ rows: number }> {
    const res = await fetchFn(URL_OUTLOOK, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; iqOS-mfbwatch/1.0)', accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-US,en;q=0.8' },
      signal: AbortSignal.timeout(25_000),
    })
    const html = await res.text()
    if (res.status === 403 || res.status === 429 || res.status === 503 || (/cf-chl|Just a moment|captcha/i.test(html.slice(0, 6000)) && !html.includes('symbolNameCell'))) {
      this.noteFail(`blocked or challenged (HTTP ${res.status})`, true)
      return { rows: 0 }
    }
    if (!res.ok) { this.noteFail(`HTTP ${res.status}`, false); return { rows: 0 } }
    const rows = parseMfbWidget(html)
    if (!rows.length) { this.noteFail('page loaded but no Community Outlook rows were found in the widget (layout changed?)', false); return { rows: 0 } }
    this.store.add(rows, Math.floor(Date.now() / 1000))
    this.fails = 0; this.lastError = ''; this.lastOkMs = Date.now(); this.lastRows = rows.length
    return { rows: rows.length }
  }

  private scheduleHeat(ms: number): void {
    if (this.heatTimer) clearTimeout(this.heatTimer)
    this.heatTimer = setTimeout(() => { void this.heatTick() }, ms)
  }

  private async heatTick(): Promise<void> {
    this.heatTimer = null
    if (!this.config.enabled || !this.config.heat) return
    let next = this.config.intervalSec * 1000 + Math.round((Math.random() - 0.5) * 20_000)
    const now = Date.now()
    if (now < this.heatBlockedUntilMs) next = this.heatBlockedUntilMs - now + 1000
    else {
      try { await this.pollHeatOnce() } catch (e) { this.noteHeatFail(String(e instanceof Error ? e.message : e), false) }
      if (this.heatFails > 0) next = Math.min(30 * 60_000, this.config.intervalSec * 1000 * 2 ** Math.min(this.heatFails, 5))
      if (Date.now() < this.heatBlockedUntilMs) next = this.heatBlockedUntilMs - Date.now() + 1000
    }
    if (this.config.enabled && this.config.heat) this.scheduleHeat(Math.max(30_000, next))
  }

  private noteHeatFail(msg: string, block: boolean): void {
    this.heatFails++
    this.heatError = msg.slice(0, 200)
    if (block) this.heatBlockedUntilMs = Date.now() + 30 * 60_000
    this.ctx?.log('mfbsentiment', 'heat-map poll failed: ' + this.heatError + (block ? ' - backing off 30 min' : ''))
  }

  /** one fetch + parse + store of the forex heat map. Exposed for tests. */
  async pollHeatOnce(fetchFn: typeof fetch = fetch): Promise<{ rows: number }> {
    const res = await fetchFn(URL_HEAT, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; iqOS-mfbwatch/1.0)', accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-US,en;q=0.8' },
      signal: AbortSignal.timeout(25_000),
    })
    const html = await res.text()
    if (res.status === 403 || res.status === 429 || res.status === 503 || (/cf-chl|Just a moment|captcha/i.test(html.slice(0, 6000)) && !html.includes('TimeScale'))) {
      this.noteHeatFail(`blocked or challenged (HTTP ${res.status})`, true)
      return { rows: 0 }
    }
    if (!res.ok) { this.noteHeatFail(`HTTP ${res.status}`, false); return { rows: 0 } }
    const rows = parseMfbHeat(html)
    if (!rows.length) { this.noteHeatFail('page loaded but no heat-map cells were found in the widget (layout changed?)', false); return { rows: 0 } }
    this.heat.add(rows)
    this.heatFails = 0; this.heatError = ''; this.heatLastOkMs = Date.now()
    return { rows: rows.length }
  }

  status(sym?: string): { enabled: boolean; fresh: boolean; ageSec: number | null; symbols: number; fails: number; blockedForMin: number; lastError: string; config: MfbConfig; heat: { fresh: boolean; ageSec: number | null; symbols: number; fails: number; blockedForMin: number; lastError: string; rows: MfbHeatRow[] }; rows: (MfbRow & { change15m: { longPct: number; netLots: number } | null })[] } {
    const nowSec = Math.floor(Date.now() / 1000)
    const want = sym ? sym.split(',').map((s) => mfbCanonical(s)).filter(Boolean) : []
    const all = this.store.symbols().map((s) => this.store.get(s)!).filter(Boolean)
    const rows = (want.length ? all.filter((r) => want.includes(r.sym)) : all.filter((r) => r.longPos + r.shortPos >= 200).sort((a, b) => b.longPos + b.shortPos - (a.longPos + a.shortPos)).slice(0, 40))
    return {
      enabled: this.config.enabled, fresh: this.fresh(), ageSec: this.lastOkMs ? Math.round((Date.now() - this.lastOkMs) / 1000) : null,
      symbols: this.store.size(), fails: this.fails, blockedForMin: Math.max(0, Math.round((this.blockedUntilMs - Date.now()) / 60_000)), lastError: this.lastError, config: this.config,
      heat: {
        fresh: this.heatFresh(), ageSec: this.heatLastOkMs ? Math.round((Date.now() - this.heatLastOkMs) / 1000) : null, symbols: this.heat.size(), fails: this.heatFails,
        blockedForMin: Math.max(0, Math.round((this.heatBlockedUntilMs - Date.now()) / 60_000)), lastError: this.heatError,
        rows: (want.length ? want : this.heat.symbols().slice(0, 40)).map((s) => this.heat.get(s)).filter((r): r is MfbHeatRow => !!r),
      },
      rows: rows.map((r) => ({ ...r, change15m: this.store.change(r.sym, 15, nowSec) })),
    }
  }
}

export const mfbSentimentPlugin: Plugin = {
  name: 'mfbsentiment',
  start: async (ctx) => {
    const svc = new MfbSentimentService()
    ctx.provide('mfbsentiment', svc)
    await svc.start(ctx)
  },
}
