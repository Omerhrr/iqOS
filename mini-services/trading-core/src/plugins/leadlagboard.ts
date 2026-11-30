// IQAIR//OS - Lead / lag board service (plugins/leadlagboard.ts)
// Scans EVERY open asset on one timeframe (analytics/leadlagboard.ts), caches the board for a few seconds, and keeps a live FORWARD tracker:
// every time an edge fires a gated signal (stable link, |trigger z| >= 1, |expected| >= 0.3 sigma) the service remembers it and, once the follower's next bar has closed, scores
// it hit/miss. That is the only honest answer to "does this lead actually generate a signal"; the in-sample pWin is just the model's own optimism. Memory only (a restart resets it).
import type { KernelContext, Plugin } from '../kernel'
import type { Timeframe } from '../types'
import { ALL_TIMEFRAMES, TIMEFRAME_SECONDS } from '../types'
import type { MarketDataService } from './market-data'
import { computeLeadLagBoard, type LbBoard, type LbCorr, type LbEdge, type LbSeries } from '../analytics/leadlagboard'

const TTL_MS = 8_000
const WINDOW = 240
const MAX_LAG = 5
export const LLB_GATE = { trigZ: 1, expected: 0.3 }

export interface LbEdgeView extends LbEdge { hits: number; trials: number }
export interface LbView {
  tf: string
  asset: string
  active: boolean
  why: string
  universe: number
  activeCount: number
  correlated: LbCorr[]
  leaders: LbEdgeView[]
  followers: LbEdgeView[]
}
interface Pending { key: string; leader: string; follower: string; dir: 1 | -1; gridEnd: number; px0: number }

export class LeadLagBoardService {
  private market!: MarketDataService
  private cache = new Map<string, { ts: number; board: LbBoard }>()
  private pending = new Map<string, Pending[]>()
  private score = new Map<string, { hits: number; trials: number }>()
  private lastGrid = new Map<string, number>()
  private total = new Map<string, { hits: number; trials: number }>()

  async start(ctx: KernelContext): Promise<void> {
    this.market = ctx.use<MarketDataService>('market')
    ctx.log('leadlagboard', 'Lead/lag board online (whole open universe, discovered correlations + lags, forward hit tracker)')
  }
  stop(): void { this.cache.clear(); this.pending.clear() }

  private series(tf: Timeframe): LbSeries[] {
    const out: LbSeries[] = []
    for (const a of this.market.assets) {
      if (!a.open) continue
      try {
        const c = this.market.getCandles(a.ticker, tf, WINDOW + 5, true)
        out.push({ asset: a.ticker, times: c.map((x) => x.time), closes: c.map((x) => x.close), open: true })
      } catch { /* an unreadable asset is simply not on the board */ }
    }
    return out
  }

  board(tf: string, refresh = false): LbBoard | { ok: false; error: string } {
    if (!(ALL_TIMEFRAMES as string[]).includes(tf)) return { ok: false, error: `unknown timeframe '${tf}'` }
    const hit = this.cache.get(tf)
    const now = Date.now()
    if (!refresh && hit && now - hit.ts < TTL_MS) return hit.board
    const t = tf as Timeframe, sec = TIMEFRAME_SECONDS[t]
    const series = this.series(t)
    const board = computeLeadLagBoard(series, { tfSec: sec, nowSec: Math.floor(now / 1000), window: WINDOW, maxLag: MAX_LAG, zCut: 4.5 })
    if (board.ok) this.track(tf, sec, board, series)
    this.cache.set(tf, { ts: now, board })
    return board
  }

  private track(tf: string, sec: number, b: LbBoard, series: LbSeries[]): void {
    const px = new Map(series.map((s) => [s.asset, new Map(s.times.map((t, i) => [t, s.closes[i]]))]))
    // resolve pending predictions whose follower bar (gridEnd + sec) has now closed
    const list = this.pending.get(tf) ?? []
    const keep: Pending[] = []
    for (const p of list) {
      const m = px.get(p.follower)
      const next = m?.get(p.gridEnd + sec)
      if (next !== undefined) {
        const move = next - p.px0
        if (move !== 0) {
          const hit = Math.sign(move) === p.dir
          for (const k of [p.key, '*|' + tf]) {
            const s = (k === p.key ? this.score : this.total)
            const cur = s.get(k) ?? { hits: 0, trials: 0 }
            cur.trials++; if (hit) cur.hits++
            s.set(k, cur)
          }
        }
      } else if (b.gridEnd - p.gridEnd <= 4 * sec) keep.push(p)
    }
    // record this grid bar's gated signals once per grid bar
    if (this.lastGrid.get(tf) !== b.gridEnd) {
      this.lastGrid.set(tf, b.gridEnd)
      for (const e of b.edges) {
        if (!e.stable || !e.fresh || e.dir === 0 || Math.abs(e.trigZ) < LLB_GATE.trigZ || Math.abs(e.expected) < LLB_GATE.expected) continue
        const px0 = px.get(e.follower)?.get(b.gridEnd)
        if (px0 === undefined) continue
        keep.push({ key: `${e.leader}>${e.follower}|${tf}`, leader: e.leader, follower: e.follower, dir: e.dir as 1 | -1, gridEnd: b.gridEnd, px0 })
      }
    }
    this.pending.set(tf, keep.slice(-4000))
    if (this.score.size > 6000) this.score.clear()
  }

  private view(e: LbEdge, tf: string): LbEdgeView {
    const s = this.score.get(`${e.leader}>${e.follower}|${tf}`)
    return { ...e, hits: s?.hits ?? 0, trials: s?.trials ?? 0 }
  }

  /** what the board says about ONE asset (as follower, as leader, and what it is correlated with) */
  lookup(asset: string, tf: string): LbView | null {
    const b = this.board(tf)
    if (!b.ok) return null
    const info = b.assets.get(asset)
    if (!info) return null
    return {
      tf, asset, active: info.active, why: info.why, universe: b.universe, activeCount: b.active,
      correlated: b.correlated.get(asset) ?? [],
      leaders: (b.leaders.get(asset) ?? []).map((e) => this.view(e, tf)),
      followers: (b.followers.get(asset) ?? []).map((e) => this.view(e, tf)),
    }
  }

  /** JSON for GET /leadlag_board */
  summary(tf: string, opts: { asset?: string; limit?: number } = {}): unknown {
    const b = this.board(tf)
    if (!b.ok) return b
    const lim = Math.max(1, Math.min(500, opts.limit ?? 60))
    const stalled = [...b.assets.values()].filter((a) => !a.active).map((a) => ({ asset: a.asset, why: a.why }))
    const gated = (e: LbEdge) => e.stable && e.fresh && e.dir !== 0 && Math.abs(e.trigZ) >= LLB_GATE.trigZ && Math.abs(e.expected) >= LLB_GATE.expected
    let edges = b.edges
    if (opts.asset) edges = edges.filter((e) => e.leader === opts.asset || e.follower === opts.asset)
    const tot = this.total.get('*|' + tf)
    return {
      ok: true, tf, window: b.window, maxLag: b.maxLag, zCut: b.zCut, universe: b.universe, active: b.active, stalled,
      edges: edges.slice(0, lim).map((e) => ({ ...this.view(e, tf), signal: gated(e) })),
      signalsNow: b.edges.filter(gated).length,
      correlatedPairs: [...b.correlated.entries()].flatMap(([a, l]) => l.filter((c) => a < c.asset).map((c) => ({ a, b: c.asset, rho: c.rho }))).sort((x, y) => Math.abs(y.rho) - Math.abs(x.rho)).slice(0, lim),
      forward: { hits: tot?.hits ?? 0, trials: tot?.trials ?? 0, hitRate: tot && tot.trials ? tot.hits / tot.trials : null, note: 'live, in memory, resets on restart; counts gated signals scored on the follower\'s next bar' },
      ts: Date.now(),
    }
  }
}

export const leadLagBoardPlugin: Plugin = {
  name: 'leadlag-board',
  start: async (ctx) => {
    const svc = new LeadLagBoardService()
    ctx.provide('leadLagBoard', svc)
    await svc.start(ctx)
  },
}
