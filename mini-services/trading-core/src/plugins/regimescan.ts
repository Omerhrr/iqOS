// IQAIR//OS - Regime scan plugin
//
// The whole-universe "what regime is each pair in" board for ONE timeframe:
// every open pair is classified (analytics/regimescan.ts) as trending up,
// trending down, ranging or noise, and each bucket is ranked by its own score.
// Closed candles only; per pair/tf results are TTL-cached so a tab polling
// every few seconds does not recompute the universe each time.

import type { KernelContext, Plugin } from '../kernel'
import type { Timeframe } from '../types'
import { ALL_TIMEFRAMES } from '../types'
import { isReversing, classifyRegimeRow, MIN_BARS, REGIME_WINDOW, DEFAULT_REGIME_PARAMS, getRegimeParams, setRegimeParams, resetRegimeParams, type RegimeKind, type RegimeParams, type RegimeRow } from '../analytics/regimescan'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { MarketDataService } from './market-data'
import { isOtcTicker } from '../lib/otc'

const CANDLE_LOOKBACK = 140
const TTL_MS = 15_000
const PARAMS_DIR = 'data'
const PARAMS_PATH = `${PARAMS_DIR}/regime_params.json`

export interface RegimeBoardRow extends RegimeRow {
  asset: string
  name: string
  category: string
  otc: boolean
}

export interface RegimeBoard {
  ok: true
  tf: Timeframe
  scannedTs: number
  /** open instruments considered */
  universe: number
  /** instruments with enough closed candles to classify */
  classified: number
  /** instruments skipped for too little history on this timeframe */
  noData: number
  window: number
  counts: Record<RegimeKind, number>
  up: RegimeBoardRow[]
  down: RegimeBoardRow[]
  ranging: RegimeBoardRow[]
  noise: RegimeBoardRow[]
}

export class RegimeScanService {
  private market!: MarketDataService
  private cache = new Map<string, { ts: number; row: RegimeRow | null }>()

  /** the classifier thresholds in force (Settings > Regime), with the factory defaults and, for the tuning screen, how many open pairs each regime holds right now on `tf` */
  paramsView(tf = '1m'): { ok: true; params: RegimeParams; defaults: RegimeParams; edited: string[]; tf: string; counts: Record<RegimeKind, number> | null; classified: number; universe: number } {
    const params = getRegimeParams()
    const edited = (Object.keys(DEFAULT_REGIME_PARAMS) as (keyof RegimeParams)[]).filter((k) => params[k] !== DEFAULT_REGIME_PARAMS[k])
    const b = this.global({ tf })
    return { ok: true, params, defaults: { ...DEFAULT_REGIME_PARAMS }, edited, tf, counts: b.ok ? b.counts : null, classified: b.ok ? b.classified : 0, universe: b.ok ? b.universe : 0 }
  }

  /** edit the thresholds (null = back to default for that key; reset = all defaults), persist, and drop the caches so every trader / the Regime tab reads the new rules at once */
  setParams(patch: Partial<Record<keyof RegimeParams, number | null>>, reset = false): RegimeParams {
    const next = reset ? resetRegimeParams() : setRegimeParams(patch)
    this.cache.clear()
    this.revCache.clear()
    try { mkdirSync(PARAMS_DIR, { recursive: true }); writeFileSync(PARAMS_PATH, JSON.stringify(next)) } catch { /* in-memory only until the disk is writable */ }
    return next
  }

  async start(ctx: KernelContext): Promise<void> {
    try { if (existsSync(PARAMS_PATH)) setRegimeParams(JSON.parse(readFileSync(PARAMS_PATH, 'utf8'))) } catch { /* unreadable file: defaults */ }
    this.market = ctx.use<MarketDataService>('market')
    ctx.log('regimescan', 'Regime scan online (trend up / trend down / ranging / noise, whole universe, one tf at a time)')
  }

  stop(): void {
    this.cache.clear()
  }

  /** ONE pair's regime on one timeframe, from the same cache the board uses (15 s TTL). null = unknown timeframe, too little history, or an unreadable pair.
   *  This is what the traders' regime filter reads. Sync and cheap on a cache hit. */
  regimeOf(asset: string, tf: string): RegimeKind | null {
    if (!(ALL_TIMEFRAMES as string[]).includes(tf)) return null
    const t = tf as Timeframe
    const key = `${asset}:${t}`
    const now = Date.now()
    let hit = this.cache.get(key)
    if (!hit || now - hit.ts >= TTL_MS) {
      let row: RegimeRow | null = null
      try {
        const candles = this.market.getCandlesDeep(asset, t, CANDLE_LOOKBACK, true)
        row = candles && candles.length >= MIN_BARS ? classifyRegimeRow(candles) : null
      } catch {
        row = null
      }
      hit = { ts: now, row }
      this.cache.set(key, hit)
    }
    return hit.row ? hit.row.regime : null
  }

  private revCache = new Map<string, { ts: number; v: boolean }>()
  /** is this pair reversing on this timeframe (analytics/regimescan.ts isReversing), 15 s cache */
  reversingOf(asset: string, tf: string): boolean {
    if (!(ALL_TIMEFRAMES as string[]).includes(tf)) return false
    const key = `${asset}:${tf}`
    const now = Date.now()
    const hit = this.revCache.get(key)
    if (hit && now - hit.ts < TTL_MS) return hit.v
    let v = false
    try { v = isReversing(this.market.getCandlesDeep(asset, tf as Timeframe, CANDLE_LOOKBACK, true)) } catch { v = false }
    this.revCache.set(key, { ts: now, v })
    return v
  }

  global(opts: { tf?: string; category?: string; refresh?: boolean } = {}): RegimeBoard | { ok: false; error: string } {
    const tf = opts.tf ?? '1m'
    if (!(ALL_TIMEFRAMES as string[]).includes(tf)) return { ok: false, error: `unknown timeframe '${tf}'` }
    const t = tf as Timeframe
    const category = opts.category && opts.category !== 'all' ? opts.category : null
    const universe = this.market.listAssets().filter((a) => a.open && (!category || a.category === category))
    const now = Date.now()
    const rows: RegimeBoardRow[] = []
    let noData = 0
    for (const a of universe) {
      const key = `${a.ticker}:${t}`
      let hit = this.cache.get(key)
      if (opts.refresh || !hit || now - hit.ts >= TTL_MS) {
        let row: RegimeRow | null = null
        try {
          const candles = this.market.getCandlesDeep(a.ticker, t, CANDLE_LOOKBACK, true)
          row = candles && candles.length >= MIN_BARS ? classifyRegimeRow(candles) : null
        } catch {
          row = null
        }
        hit = { ts: now, row }
        this.cache.set(key, hit)
      }
      if (!hit.row) {
        noData++
        continue
      }
      rows.push({ ...hit.row, asset: a.ticker, name: a.name, category: a.category, otc: Boolean(a.otc) || isOtcTicker(a.ticker) })
    }
    if (this.cache.size > 3000) {
      for (const [k, v] of [...this.cache.entries()].sort((x, y) => x[1].ts - y[1].ts).slice(0, 800)) this.cache.delete(k)
    }
    const by = (k: RegimeKind) => rows.filter((r) => r.regime === k).sort((x, y) => y.score - x.score || x.asset.localeCompare(y.asset))
    const up = by('trend-up')
    const down = by('trend-down')
    const ranging = by('ranging')
    const noise = by('noise')
    return {
      ok: true,
      tf: t,
      scannedTs: now,
      universe: universe.length,
      classified: rows.length,
      noData,
      window: REGIME_WINDOW,
      counts: { 'trend-up': up.length, 'trend-down': down.length, ranging: ranging.length, noise: noise.length },
      up,
      down,
      ranging,
      noise,
    }
  }
}

export const regimeScanPlugin: Plugin = {
  name: 'regimescan',
  start: async (ctx) => {
    const svc = new RegimeScanService()
    ctx.provide('regimescan', svc)
    await svc.start(ctx)
  },
}
