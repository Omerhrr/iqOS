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
const isTie = (t: ReplayTrade): boolean => !t.win && t.entry !== undefined && t.entry === t.exit
function side(all: ReplayTrade[]): Obj { const t = all.filter((x) => !isTie(x)), w = t.filter((x) => x.win).length; return { trades: t.length, wins: w, winRatePct: t.length ? pct(w / t.length) : null } }
const PERIOD_SPLIT = 0.6

/** one trade at a time, counted per UTC hour of entry, for the early 60% and the late 40% of the tested period: choose hours on `early`, believe them only if `late` agrees */
export function hourTable(trades: ReplayTrade[], first: number, last: number, barSec: number): { early: number[][]; late: number[][] } {
  const cut = first + (last - first) * PERIOD_SPLIT, blank = () => Array.from({ length: 24 }, () => [0, 0])
  const out = { early: blank(), late: blank() }
  for (const t of oneAtATime(trades)) {
    if (isTie(t)) continue
    const at = (t.time ?? 0) + barSec, row = out[(t.time ?? 0) < cut ? 'early' : 'late'][new Date(at * 1000).getUTCHours()]
    row[0]++; if (t.win) row[1]++
  }
  return out
}
const hourView = (h: { early: number[][]; late: number[][] }): Obj => {
  const sum = (r: number[][]) => { const n = r.reduce((s, x) => s + x[0], 0), w = r.reduce((s, x) => s + x[1], 0), [lo, hi] = wilson(w, n); return { trades: n, winRatePct: n ? pct(w / n) : null, likelyRangePct: n ? [pct(lo), pct(hi)] : null } }
  return { early: sum(h.early), late: sum(h.late), columns: 'UTC hour, early trades, early win %, late trades, late win %', hours: h.early.map((e, i) => [i, e[0], e[0] ? pct(e[1] / e[0]) : null, h.late[i][0], h.late[i][0] ? pct(h.late[i][1] / h.late[i][0]) : null]) }
}

/** a signal that stays on fires again on the next candle: those trades share the same minutes, so they are not separate evidence. This keeps only trades that start after the previous one ended. */
export function oneAtATime(trades: ReplayTrade[]): ReplayTrade[] {
  const out: ReplayTrade[] = []
  let busy = -Infinity
  for (const t of trades) { const at = t.time ?? 0; if (at < busy) continue; out.push(t); busy = at + (t.expirySec ?? 60) }
  return out
}

export function judge(all: ReplayTrade[], payout: number): Obj {
  // exit = entry: the broker refunds the stake, so a tie is neither a win nor a loss
  const trades = all.filter((t) => !isTie(t)), ties = all.length - trades.length
  const n = trades.length, wins = trades.filter((t) => t.win).length
  const solo = oneAtATime(all).filter((t) => !isTie(t)), sn = solo.length, sw = solo.filter((t) => t.win).length
  const be = 1 / (1 + payout), [lo, hi] = wilson(sw, sn)
  let eq = 0, peak = 0, dd = 0, run = 0, worst = 0
  for (const t of trades) { eq += t.win ? payout : -1; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); run = t.win ? 0 : run + 1; worst = Math.max(worst, run) }
  const verdict = sn < 30 ? 'TOO FEW TRADES to say anything'
    : lo > be ? 'ABOVE BREAK-EVEN even at the low end of the range - promising; confirm it on data it was not tuned on'
    : hi < be ? 'LOSING: below break-even even at the high end of the range'
    : 'NOT PROVEN: the range includes break-even, so this can be luck'
  const mid = Math.floor(n / 2)
  return {
    trades: n, wins, losses: n - wins, ...(ties ? { tiesRefunded: ties } : {}), winRatePct: n ? pct(wins / n) : null, breakEvenPct: pct(be), oneTradeAtATime: { trades: sn, winRatePct: sn ? pct(sw / sn) : null, likelyRangePct: sn ? [pct(lo), pct(hi)] : null }, verdict,
    netPerDollarStake: Math.round(eq * 100) / 100, maxDrawdownStakes: Math.round(dd * 100) / 100, longestLosingStreak: worst,
    calls: side(trades.filter((t) => t.direction === 'call')), puts: side(trades.filter((t) => t.direction === 'put')),
    firstHalf: side(trades.slice(0, mid)), secondHalf: side(trades.slice(mid)),
  }
}

/** one /replay_run answer -> a short, judged summary (the raw answer carries every candle) */
export function summariseReplay(r: unknown, byHour = false): Obj {
  const d = (r ?? {}) as Obj
  if (d.ok !== true) return { ok: false, asset: d.asset, error: d.error ?? 'replay failed' }
  const trades = (d.trades as ReplayTrade[]) ?? [], candles = (d.candles as number[][]) ?? [], payout = Number(d.payout ?? 0.85)
  const day = (s?: number) => (s ? new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null)
  return {
    ok: true, asset: d.asset, tf: d.tf, strategy: d.label, from: day(candles[0]?.[0]), to: day(candles[candles.length - 1]?.[0]), candles: candles.length, payout, ...judge(trades, payout),
    ...(d.hours ? { tradingHours: d.hours } : {}),
    lastTrades: trades.slice(-5).map((t) => ({ at: day(t.time), direction: t.direction, win: t.win, entry: t.entry, exit: t.exit })),
    ...(Array.isArray(d.unavailableSources) && d.unavailableSources.length ? { note: 'the script can only be judged on candle reads here; live-only sources read as none' } : {}),
    ...(byHour && candles.length ? { _h: hourTable(trades, candles[0][0], candles[candles.length - 1][0], Number(d.barSeconds ?? 60)) } : {}),
    _w: ((a, s) => [a.length, a.filter((t) => t.win).length, s.length, s.filter((t) => t.win).length])(trades.filter((t) => !isTie(t)), oneAtATime(trades).filter((t) => !isTie(t))),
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
    description: 'THE way to test a strategy: replays an MSL script (script) or a saved strategy (id) on real recorded candles, on one or several pairs, settling every trade at its exact expiry. Returns per pair: trades, win rate, the break-even rate for that payout, the result when only one trade is open at a time with the likely range of the true win rate (95%), drawdown, losing streak, calls vs puts, first vs second half, and a plain verdict, plus all pairs combined. A tie (exit = entry) is refunded and left out of the win rate. byHour: true adds a table per UTC hour, split into the early 60% and late 40% of the period: pick hours on early, trust them only if late agrees. Scripts that read bid/ask (tick.bought, tick.chase ...) are replayed on recorded quotes. Trades IQ would not sell are dropped: the main forex pairs trade 03:00-20:30 UTC, US2000 / US30 00:00-23:00 UTC, the currency indices (DXY, EXY, BXY, AXY) 01:00-23:00 UTC. IQ sells options on indices and commodities under their own tickers: DX-Y.NYB dollar, ^XDE euro, ^XDB pound, ^XDA Australia, ^XDN yen, ^XDC Canada index, ^DJI US30, ^RUT US2000, ^NDX US100, GC=F gold, SI=F silver, CL=F oil (allHours: true keeps them; never judge a strategy on those). Rules for honest use: judge on 100+ trades; tune on one set of pairs or dates and confirm on another; the more variants you try, the more likely one looks good by luck, so say how many you tried.',
    args: '{"script": "call when ind.rsi(14)[-1] < 30\\nput when ind.rsi(14)[-1] > 70\\nconfidence = 60\\nexpiry = 3", "id": "", "assets": ["EURUSD", "GBPUSD"], "tf": "1m", "candles": 3000, "expiryMin": 3, "payout": 0.85, "inputs": {"rsiLen": 14}, "fade": false, "byHour": false, "allHours": false}',
    run: async (a) => {
      const script = String(a.script ?? ''), id = String(a.id ?? '')
      if (!script.trim() && !id) return { ok: false, error: 'pass script (MSL text) or id (a saved strategy)' }
      const assets = [...new Set((Array.isArray(a.assets) ? a.assets : [a.asset ?? 'EURUSD']).map((x) => String(x).toUpperCase()).filter(Boolean))].slice(0, 10)
      const mode = a.fade === true ? { mode: 'fade' } : {}
      const body = {
        source: script.trim() ? { kind: 'script', script, ...mode } : { kind: 'saved', id, ...mode }, tf: String(a.tf ?? '1m'), candles: Math.max(200, Math.min(40_000, Number(a.candles) || 3000)),
        tradingHours: a.allHours !== true,
        payout: Number(a.payout) > 0 && Number(a.payout) <= 1 ? Number(a.payout) : 0.85,
        ...(Number(a.expiryMin) > 0 ? { expiryMin: Number(a.expiryMin) } : {}), ...(a.inputs && typeof a.inputs === 'object' ? { inputs: a.inputs } : {}),
      }
      const perPair: Obj[] = []
      for (const asset of assets) {
        try { perPair.push(summariseReplay(await corePost('/replay_run', { ...body, asset }), a.byHour === true)) } catch (err) {
          if (!(err instanceof PendingJob)) { perPair.push({ ok: false, asset, error: (err as Error).message }); continue }
          perPair.push({ ok: false, asset, stillRunning: true, jobId: err.jobId, next: 'call job_result with this jobId in about 20 seconds' })
          const left = assets.slice(assets.indexOf(asset) + 1)
          if (left.length) perPair.push({ ok: false, notStarted: left, next: 'run replay_strategy again for these pairs' })
          break
        }
      }
      let hours: { early: number[][]; late: number[][] } | undefined
      for (const p of perPair) {
        const h = p._h as typeof hours
        if (!h) continue
        p.byHour = hourView(h); delete p._h
        if (!hours) hours = { early: h.early.map((x) => [...x]), late: h.late.map((x) => [...x]) }
        else for (const k of ['early', 'late'] as const) h[k].forEach((x, i) => { hours![k][i][0] += x[0]; hours![k][i][1] += x[1] })
      }
      let n = 0, w = 0, sn = 0, sw = 0
      for (const p of perPair) { const x = p._w as number[] | undefined; if (x) { n += x[0]; w += x[1]; sn += x[2]; sw += x[3] } delete p._w }
      const be = 1 / (1 + body.payout), [lo, hi] = wilson(sw, sn)
      return { ok: perPair.some((p) => p.ok === true || p.stillRunning), combined: n ? { ...(hours ? { byHour: hourView(hours) } : {}), trades: n, wins: w, winRatePct: pct(w / n), breakEvenPct: pct(be), oneTradeAtATime: { trades: sn, winRatePct: pct(sw / sn), likelyRangePct: [pct(lo), pct(hi)] }, netPerDollarStake: Math.round((w * body.payout - (n - w)) * 100) / 100, pairsAboveBreakEven: `${perPair.filter((p) => Number(p.winRatePct) > Number(p.breakEvenPct)).length} of ${perPair.filter((p) => p.ok === true && Number(p.trades) > 0).length}` } : null, perPair }
    },
  },
  {
    name: 'history_download',
    description: 'Download older 1-minute candles from IQ into the archive, so replays have weeks instead of days (up to 45 days, about 40 seconds per pair for a month, max 20 pairs, runs in the background). tf 30m goes back up to 1500 days (for the CFD index test). Pass assets to start; call it without assets to see progress; cancel: true stops it. Check first with archive_status {"asset": "EURUSD"} what is already there. Needs the live IQ feed.',
    args: '{"assets": ["EURUSD", "GBPUSD"], "days": 30, "tf": "1m|30m", "cancel": false}',
    run: async (a) => a.cancel === true ? corePost('/history_fill', { cancel: true })
      : Array.isArray(a.assets) && a.assets.length ? corePost('/history_fill', { assets: a.assets, days: Number(a.days) || 30, ...(a.tf ? { tf: String(a.tf) } : {}) }) : coreGet('/history_fill'),
  },
  {
    name: 'cfd_backtest',
    description: 'Test the noise-area rule (intraday momentum on US indices, in and out on the half hour, flat at the New York close) as a CFD on all stored 30m candles. Results are in percent of the price without leverage, after the spread. First: history_download {"assets": ["USNDAQ100:N"], "days": 1000, "tf": "30m"}. Judge on 100+ trades, on early against late and year by year; about 40% winners is normal for it.',
    args: '{"asset": "USNDAQ100:N", "spreadPct": 0.03, "stopPct": 1.5, "lookback": 14, "longOnly": false}',
    run: (a) => corePost('/cfd_backtest', { ...a, strategy: 'noise-area' }),
  },
  {
    name: 'cfd_trader_status',
    description: 'What the CFD Trader is set to and doing: on or off, paper or live, its source, open trades, and for the noise-area source the bands of each pair now plus the spread it sees. Read only.',
    args: '{}',
    run: () => coreGet('/cfd_trader_status'),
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
