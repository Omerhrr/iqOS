// IQAIR//OS - tools for WORKING ON A STRATEGY: read the saved ones, replay a script on real candles over several pairs and judge the result the same way every time.
// Shared by the Copilot and the MCP connector (see agentTools.ts).
import { coreGet, corePost, jobPeek, PendingJob } from '@/lib/kernelCalls'
import type { ToolSpec } from '@/lib/agentTools'
import { MSL_GUIDES, mslGuide } from '@/lib/mslGuides'

type Obj = Record<string, unknown>
interface ReplayTrade { index?: number; time?: number; expirySec?: number; direction: 'call' | 'put'; win: boolean; confidence?: number; entry?: number; exit?: number }

const pct = (x: number): number => Math.round(x * 1000) / 10
/** Wilson 95% interval: what the true win rate could reasonably be, given how few trades there are */
export function wilson(wins: number, n: number): [number, number] {
  if (!n) return [0, 1]
  const z = 1.96, p = wins / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)]
}
function side(t: ReplayTrade[]): Obj { const w = t.filter((x) => x.win).length; return { trades: t.length, wins: w, winRatePct: t.length ? pct(w / t.length) : null } }

/** a signal that stays on fires again on the next candle: those trades share the same minutes, so they are not separate evidence. This keeps only trades that start after the previous one ended. */
export function oneAtATime(trades: ReplayTrade[]): ReplayTrade[] {
  const out: ReplayTrade[] = []
  let busy = -Infinity
  for (const t of trades) { const at = t.time ?? 0; if (at < busy) continue; out.push(t); busy = at + (t.expirySec ?? 60) }
  return out
}

export function judge(trades: ReplayTrade[], payout: number): Obj {
  const n = trades.length, wins = trades.filter((t) => t.win).length
  const solo = oneAtATime(trades), sn = solo.length, sw = solo.filter((t) => t.win).length
  const be = 1 / (1 + payout), [lo, hi] = wilson(sw, sn)
  let eq = 0, peak = 0, dd = 0, run = 0, worst = 0
  for (const t of trades) { eq += t.win ? payout : -1; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); run = t.win ? 0 : run + 1; worst = Math.max(worst, run) }
  const verdict = sn < 30 ? 'TOO FEW TRADES to say anything'
    : lo > be ? 'ABOVE BREAK-EVEN even at the low end of the range - promising; confirm it on data it was not tuned on'
    : hi < be ? 'LOSING: below break-even even at the high end of the range'
    : 'NOT PROVEN: the range includes break-even, so this can be luck'
  const mid = Math.floor(n / 2)
  return {
    trades: n, wins, losses: n - wins, winRatePct: n ? pct(wins / n) : null, breakEvenPct: pct(be), oneTradeAtATime: { trades: sn, winRatePct: sn ? pct(sw / sn) : null, likelyRangePct: sn ? [pct(lo), pct(hi)] : null }, verdict,
    netPerDollarStake: Math.round(eq * 100) / 100, maxDrawdownStakes: Math.round(dd * 100) / 100, longestLosingStreak: worst,
    calls: side(trades.filter((t) => t.direction === 'call')), puts: side(trades.filter((t) => t.direction === 'put')),
    firstHalf: side(trades.slice(0, mid)), secondHalf: side(trades.slice(mid)),
  }
}

/** one /replay_run answer -> a short, judged summary (the raw answer carries every candle) */
export function summariseReplay(r: unknown): Obj {
  const d = (r ?? {}) as Obj
  if (d.ok !== true) return { ok: false, asset: d.asset, error: d.error ?? 'replay failed' }
  const trades = (d.trades as ReplayTrade[]) ?? [], candles = (d.candles as number[][]) ?? [], payout = Number(d.payout ?? 0.85)
  const day = (s?: number) => (s ? new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null)
  return {
    ok: true, asset: d.asset, tf: d.tf, strategy: d.label, from: day(candles[0]?.[0]), to: day(candles[candles.length - 1]?.[0]), candles: candles.length, payout, ...judge(trades, payout),
    lastTrades: trades.slice(-5).map((t) => ({ at: day(t.time), direction: t.direction, win: t.win, entry: t.entry, exit: t.exit })),
    ...(Array.isArray(d.unavailableSources) && d.unavailableSources.length ? { note: 'the script can only be judged on candle reads here; live-only sources read as none' } : {}),
    _w: ((s) => [trades.length, trades.filter((t) => t.win).length, s.length, s.filter((t) => t.win).length])(oneAtATime(trades)),
  }
}

async function savedList(): Promise<{ id: string; name: string; script?: string; conditions?: unknown[]; mode?: string }[]> {
  const r = (await coreGet('/meta_strategy_list')) as { specs?: never[]; strategies?: never[]; list?: never[] }
  return (r.specs ?? r.strategies ?? r.list ?? (Array.isArray(r) ? (r as never[]) : [])) as never[]
}

export const STRATEGY_TOOLS: ToolSpec[] = [
  {
    name: 'strategy_get',
    description: 'Read one saved strategy in full (its MSL script or its conditions) by id, e.g. to improve it. Ids come from strategy_list.',
    args: '{"id": "meta:ai-ema-pullback"}',
    run: async (a) => {
      const s = (await savedList()).find((x) => x.id === String(a.id ?? ''))
      return s ? { ok: true, strategy: s } : { ok: false, error: `no saved strategy "${String(a.id ?? '')}" - see strategy_list` }
    },
  },
  {
    name: 'strategy_list',
    description: 'List every saved script strategy: id, name and the first comment line. Short on purpose; strategy_get returns the full script.',
    args: '{"q": "renko"}',
    run: async (a) => {
      const q = String(a.q ?? '').toLowerCase()
      const rows = (await savedList()).map((s) => ({ id: s.id, name: s.name, about: /^\s*#\s*(.+)$/m.exec(s.script ?? '')?.[1]?.slice(0, 160) ?? (s.script ? 'script' : `${s.conditions?.length ?? 0} conditions (${s.mode ?? 'all'})`) }))
      return { ok: true, strategies: q ? rows.filter((r) => `${r.id} ${r.name} ${r.about}`.toLowerCase().includes(q)) : rows }
    },
  },
  {
    name: 'replay_strategy',
    description: 'THE way to test a strategy: replays an MSL script (script) or a saved strategy (id) on real recorded candles, on one or several pairs, settling every trade at its exact expiry. Returns per pair: trades, win rate, the break-even rate for that payout, the result when only one trade is open at a time with the likely range of the true win rate (95%), drawdown, losing streak, calls vs puts, first vs second half, and a plain verdict, plus all pairs combined. Scripts that read bid/ask (tick.bought, tick.chase ...) are replayed on recorded quotes. Rules for honest use: judge on 100+ trades; tune on one set of pairs or dates and confirm on another; the more variants you try, the more likely one looks good by luck, so say how many you tried.',
    args: '{"script": "call when ind.rsi(14)[-1] < 30\\nput when ind.rsi(14)[-1] > 70\\nconfidence = 60\\nexpiry = 3", "id": "", "assets": ["EURUSD", "GBPUSD"], "tf": "1m", "candles": 3000, "expiryMin": 3, "payout": 0.85, "inputs": {"rsiLen": 14}, "fade": false}',
    run: async (a) => {
      const script = String(a.script ?? ''), id = String(a.id ?? '')
      if (!script.trim() && !id) return { ok: false, error: 'pass script (MSL text) or id (a saved strategy)' }
      const assets = [...new Set((Array.isArray(a.assets) ? a.assets : [a.asset ?? 'EURUSD']).map((x) => String(x).toUpperCase()).filter(Boolean))].slice(0, 10)
      const mode = a.fade === true ? { mode: 'fade' } : {}
      const body = {
        source: script.trim() ? { kind: 'script', script, ...mode } : { kind: 'saved', id, ...mode }, tf: String(a.tf ?? '1m'), candles: Math.max(200, Math.min(40_000, Number(a.candles) || 3000)),
        payout: Number(a.payout) > 0 && Number(a.payout) <= 1 ? Number(a.payout) : 0.85,
        ...(Number(a.expiryMin) > 0 ? { expiryMin: Number(a.expiryMin) } : {}), ...(a.inputs && typeof a.inputs === 'object' ? { inputs: a.inputs } : {}),
      }
      const perPair: Obj[] = []
      for (const asset of assets) {
        try { perPair.push(summariseReplay(await corePost('/replay_run', { ...body, asset }))) } catch (err) {
          if (!(err instanceof PendingJob)) { perPair.push({ ok: false, asset, error: (err as Error).message }); continue }
          perPair.push({ ok: false, asset, stillRunning: true, jobId: err.jobId, next: 'call job_result with this jobId in about 20 seconds' })
          const left = assets.slice(assets.indexOf(asset) + 1)
          if (left.length) perPair.push({ ok: false, notStarted: left, next: 'run replay_strategy again for these pairs' })
          break
        }
      }
      let n = 0, w = 0, sn = 0, sw = 0
      for (const p of perPair) { const x = p._w as number[] | undefined; if (x) { n += x[0]; w += x[1]; sn += x[2]; sw += x[3] } delete p._w }
      const be = 1 / (1 + body.payout), [lo, hi] = wilson(sw, sn)
      return { ok: perPair.some((p) => p.ok === true || p.stillRunning), combined: n ? { trades: n, wins: w, winRatePct: pct(w / n), breakEvenPct: pct(be), oneTradeAtATime: { trades: sn, winRatePct: pct(sw / sn), likelyRangePct: [pct(lo), pct(hi)] }, netPerDollarStake: Math.round((w * body.payout - (n - w)) * 100) / 100, pairsAboveBreakEven: `${perPair.filter((p) => Number(p.winRatePct) > Number(p.breakEvenPct)).length} of ${perPair.filter((p) => p.ok === true && Number(p.trades) > 0).length}` } : null, perPair }
    },
  },
  {
    name: 'history_download',
    description: 'Download older 1-minute candles from IQ into the archive, so replays have weeks instead of days (up to 45 days, about 40 seconds per pair for a month, max 20 pairs, runs in the background). Pass assets to start; call it without assets to see progress; cancel: true stops it. Check first with archive_status {"asset": "EURUSD"} what is already there. Needs the live IQ feed.',
    args: '{"assets": ["EURUSD", "GBPUSD"], "days": 30, "cancel": false}',
    run: async (a) => a.cancel === true ? corePost('/history_fill', { cancel: true })
      : Array.isArray(a.assets) && a.assets.length ? corePost('/history_fill', { assets: a.assets, days: Number(a.days) || 30 }) : coreGet('/history_fill'),
  },
  {
    name: 'job_result',
    description: 'Collect the result of a long run (replay, backtest, optimizer, walk-forward ...) that answered with a jobId because it was still working. Returns the result, or stillRunning: true.',
    args: '{"jobId": "jabc123"}',
    run: async (a) => {
      const id = String(a.jobId ?? a.id ?? '')
      const r = await jobPeek(id)
      if (!r) return { ok: true, stillRunning: true, jobId: id, next: 'ask again in about 20 seconds' }
      const d = r.data as Obj
      if (d && Array.isArray(d.candles) && 'scriptExpiry' in d) { const s = summariseReplay(d); delete s._w; return s }
      return d
    },
  },
  {
    name: 'msl_guide',
    description: `Read this BEFORE writing or editing a strategy, indicator or panel: the reference for MSL, the iqOS script language. Topics: ${Object.entries(MSL_GUIDES).map(([k, v]) => `${k} (${v.about})`).join('; ')}. Start with "syntax".`,
    args: '{"topic": "syntax"}',
    run: async (a) => mslGuide(String(a.topic ?? 'syntax')),
  },
]
