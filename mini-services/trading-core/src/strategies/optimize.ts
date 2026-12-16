// IQAIR//OS - Research engine: grid optimization, walk-forward validation, asset sweeps
// Fast windowed evaluation paths for the Strategy Lab. Binary settlement only (what
// autopilot bots trade). Results for the finalists are re-verified through the full
// backtester so the numbers the user acts on match the Single-run lab exactly.
import { BudgetError, checkBudget, overBudget } from '../lib/budget'
import type { BacktestResult, BacktestTrade, Candle, StrategyDef, Timeframe } from '../types'
import { defaultParams } from './builtin'
import { backtest, compoundSettle, compoundStakeFor, directionBreakdown, resolveStrategyDef, sliceAuxByStrategy, sliceAuxByStrategyRange, type CompoundCycle, type DirectionMetrics } from './backtest'
import { passesTimeFilter, timeFilterActive, type TimeFilter } from './timeslice'
import type { StakePlan } from '../plugins/autopilot'
import { TIMEFRAME_SECONDS } from '../types'
import type { CustomSpec } from './custom'
import { sharpeRatio } from '../analytics/quant'
import { leadersFor } from '../analytics/leadlag'
import { legsForCross, orientCandles } from '../analytics/triangulation'
import { regimeMask, regimeSliceActive, regimeSliceReport, type RegimeSliceFilter } from './regimeslice'

export type Objective = 'netPnl' | 'sharpe' | 'profitFactor' | 'winRate' | 'expectancy'
export type SweepSpec = Record<string, { from: number; to: number; step: number }>

export interface FastMetrics {
  totalTrades: number
  wins: number
  winRate: number
  netPnl: number
  profitFactor: number
  maxDrawdownPct: number
  sharpe: number
  expectancy: number
  finalEquity: number
  // Wilson score 95% confidence interval on winRate (percentage points) - a
  // win rate computed from a handful of trades is not statistically reliable,
  // and this exposes just how wide the plausible range actually is instead of
  // presenting a single point estimate as if it were exact.
  winRateCiLow: number
  winRateCiHigh: number
  // true when totalTrades is below a professional statistical-significance
  // floor (30) - callers/UI should visibly flag results built on this few
  // trades rather than let them be read as reliable.
  lowSample: boolean
  // Same metrics split by call/put (see backtest.ts's directionBreakdown) -
  // a combo/fold/asset's blended win rate can hide a strategy that's only
  // actually good on one side.
  byDirection: { call: DirectionMetrics; put: DirectionMetrics }
}

export interface OptRow {
  params: Record<string, number | string>
  metrics: FastMetrics
  score: number
  rank: number
  verified: boolean // re-run through the full backtester
}

export interface HeatmapData {
  xKey: string
  yKey: string
  xs: number[]
  ys: number[]
  cells: { x: number; y: number; value: number | null; trades: number; winRate: number }[]
}

export interface GridSearchResult {
  strategy: string
  asset: string
  tf: Timeframe
  objective: Objective
  totalCombos: number
  evaluated: number
  skipped: number // combos that bankrupted or hit the trade guard
  elapsedMs: number
  ranked: OptRow[]
  heatmap: HeatmapData | null
  best: OptRow | null
  /** set when the server time budget ended the search early: only `done` of `total` combinations were tested */
  stoppedEarly?: { done: number; total: number }
}

export interface WalkForwardFold {
  fold: number
  isBars: number
  oosBars: number
  bestParams: Record<string, number | string>
  is: FastMetrics
  oos: FastMetrics
}

export interface WalkForwardResult {
  strategy: string
  asset: string
  tf: Timeframe
  objective: Objective
  folds: WalkForwardFold[]
  oos: FastMetrics // OOS aggregate across folds
  isNet: number
  oosNet: number
  efficiencyPct: number // oosNet / isNet * 100
  foldsProfitable: number
  bestParams: Record<string, number | string> // params of the most consistent fold (best OOS score)
  elapsedMs: number
}

export interface SweepRow {
  asset: string
  category: string
  open: boolean
  payout: number
  metrics: FastMetrics
  score: number
  // % of the candles actually tested that fall inside this asset's REAL
  // archived bar range (market-data.ts's buildSeries layers deterministic
  // synthetic prehistory/gap-fill around the real archive, so a thin or
  // not-yet-live instrument can be backtested almost entirely against the
  // simulator's own price generator instead of a traded market). null when
  // no provenance lookup was supplied (caller didn't pass one in).
  liveDataPct: number | null
}

export interface SweepResult {
  /** set when the server time budget ended the sweep early: only `done` of `total` assets were tested */
  stoppedEarly?: { done: number; total: number }
  strategy: string
  tf: Timeframe
  params: Record<string, number | string>
  objective: Objective
  tested: number
  skipped: number
  elapsedMs: number
  rows: SweepRow[]
  // The shared calendar window every row was evaluated over (null when
  // sharedWindow was disabled or no overlap could be computed) - surfaced so
  // the UI/caller can show exactly what range the ranking is based on.
  sharedWindow: { start: number; end: number } | null
}

// ---------- param warmup profile ----------
// Strategies that fit a Markov chain over 500+ bars need long prefixes; the rest
// converge quickly. Used to pick the evaluation window and fold sizes.
function strategyWarmup(id: string): number {
  if (id === 'markov-edge' || id === 'confluence-core' || id === 'confluence-full') return 560
  if (id === 'calibrated-edge') return 620 // calibration window default 600 + horizon + slack - shorter prefixes are judged on a thinner record
  if (id === 'oracle-fusion') return 400 // ORACLE_MIN_CANDLES 320 + markov/OU/confluence slack
  if (id === 'mtf-alignment') return 340 // needs ~25 resampled 15x bars -> 375 raw bars, plus slack
  if (id === 'garch-vol-expansion') return 320 // window default 300 + slack
  if (id === 'vol-squeeze-breakout') return 130 // squeezeLookback default 100 + armWindow + slack
  if (id === 'liquidity-sweep-reversal') return 260 // S/R lookback default 240 + slack
  if (id === 'vwap-reversion') return 120 // stdev window default 100 + slack
  if (id === 'ichimoku-cloud') return 80 // spanB default 52 + slack
  if (id === 'keltner-chandelier') return 60
  if (id === 'kalman-ou-reversion') return 340 // OU fits need their full estimation window before any signal
  if (id === 'kalman-ou-vol-regime') return 360 // needs baseline window + slack for compression comparison
  if (id === 'kalman-ou-breakout') return 300
  if (id === 'kalman-ou-adaptive-trend') return 200 // window + slopeLookback + slack
  if (id === 'kalman-ou-scalp') return 200
  if (id === 'markov-vol-regime') return 280 // lookback + volWindow + slack
  if (id === 'markov-flow-imbalance') return 100
  if (id === 'mc-fairvalue-edge') return 320 // return-sample lookback + slack
  if (id === 'kalman-mc-reversion-prob') return 260 // OU window + slack
  if (id === 'ema-trend') return 180
  return 80
}

// ---------- deterministic PRNG ----------
// mulberry32: tiny, fast, seedable. Used instead of Math.random() so a grid
// that gets randomly sampled down to maxCombos is reproducible - re-running
// the exact same optimize/walk-forward request produces the exact same
// sampled combos and therefore the exact same result, which matters for
// professional use (auditability, comparing "before vs after" a code change).
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hashSeed(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

// Wilson score interval - the standard, textbook way to bound a binomial
// proportion's confidence interval; unlike the naive normal approximation it
// stays well-behaved (never leaves [0,100]) at small n or extreme win rates.
function wilsonInterval(wins: number, total: number, z = 1.96): [number, number] {
  if (total <= 0) return [0, 0]
  const p = wins / total
  const denom = 1 + (z * z) / total
  const center = p + (z * z) / (2 * total)
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))
  const low = (center - margin) / denom
  const high = (center + margin) / denom
  return [Math.max(0, low * 100), Math.min(100, high * 100)]
}

// ---------- grid expansion ----------
export function expandGrid(
  strat: StrategyDef,
  sweep: SweepSpec,
  maxCombos: number,
  seed?: number
): {
  combos: Record<string, number | string>[]
  total: number
  truncated: boolean
} {
  const keys: string[] = []
  const valueLists: number[][] = []

  for (const p of strat.params) {
    const spec = sweep[p.key]
    if (!spec) continue
    if (![spec.from, spec.to, spec.step].every((x) => Number.isFinite(Number(x)))) continue // a blank / NaN / Infinity field is "not swept", never an endless loop
    const from = Math.min(Number(spec.from), Number(spec.to))
    const to = Math.max(Number(spec.from), Number(spec.to))
    const step = Math.max(Number(spec.step), 0.0001)
    const vals: number[] = []
    const count = Math.floor((to - from) / step + 1e-9) + 1
    if (count <= 64) {
      for (let k = 0; k < count; k++) vals.push(Number((from + k * step).toFixed(6)))
    } else {
      // more than 64 steps: sample 64 values evenly ACROSS the whole range (cutting the list at 64 used to drop everything above the first 64 steps)
      for (let k = 0; k < 64; k++) vals.push(Number((from + Math.round((k * (count - 1)) / 63) * step).toFixed(6)))
    }
    if (vals.length) {
      keys.push(p.key)
      valueLists.push(vals)
    }
  }

  let total = 1
  for (const l of valueLists) total *= l.length
  const cap = Math.max(4, maxCombos)
  const truncated = total > cap
  const combos: Record<string, number | string>[] = []

  if (!truncated) {
    // full cartesian product
    const walk = (idx: number, acc: Record<string, number | string>) => {
      if (idx === keys.length) {
        combos.push({ ...acc })
        return
      }
      for (const v of valueLists[idx]) walk(idx + 1, { ...acc, [keys[idx]]: v })
    }
    walk(0, {})
  } else {
    // random sample without replacement when the full grid exceeds the cap -
    // deterministically seeded (defaults to a hash of the strategy id + swept
    // keys + cap when the caller doesn't supply one) so the same request
    // reproduces the exact same sampled combos every time.
    const rng = mulberry32(seed ?? hashSeed(`${strat.id}:${keys.join(',')}:${cap}`))
    const stride = keys.map((_, i) => valueLists[i].length)
    const seen = new Set<string>()
    let guard = cap * 12
    while (combos.length < cap && guard-- > 0) {
      const pick = stride.map((n) => Math.floor(rng() * n))
      const sig = pick.join(',')
      if (seen.has(sig)) continue
      seen.add(sig)
      const combo: Record<string, number | string> = {}
      pick.forEach((pi, ki) => (combo[keys[ki]] = valueLists[ki][pi]))
      combos.push(combo)
    }
  }
  return { combos, total, truncated }
}

// ---------- fast windowed backtest (binary settlement) ----------
const emptyMetrics = (): FastMetrics => ({
  totalTrades: 0,
  wins: 0,
  winRate: 0,
  netPnl: 0,
  profitFactor: 0,
  maxDrawdownPct: 0,
  sharpe: 0,
  expectancy: 0,
  finalEquity: 0,
  winRateCiLow: 0,
  winRateCiHigh: 0,
  lowSample: true,
  byDirection: { call: emptyDirection(), put: emptyDirection() },
})
function emptyDirection(): DirectionMetrics {
  return { trades: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, expectancy: 0 }
}

const MIN_SAMPLE_FOR_SIGNIFICANCE = 30

export function fastBacktest(
  candles: Candle[],
  strategyId: string,
  params: Record<string, number | string>,
  opts: {
    payout?: number
    amount?: number
    expiryBars?: number
    startEquity?: number
    warmup?: number
    // Round-trip cost modeling (all default to 0, i.e. today's zero-cost
    // behavior is unchanged unless a caller opts in). spreadPct/slippagePct
    // are applied against the entry price before settlement (matching how a
    // real binary/spot fill would be worse than the raw mid-price close);
    // commissionPct is taken off the stake on every trade regardless of
    // outcome, matching a flat broker/platform fee.
    spreadPct?: number
    slippagePct?: number
    commissionPct?: number
    // See backtest.ts's BacktestOptions.customSpec/direction docs - threaded
    // through identically here so the Optimizer/Walk-Forward/Asset-Sweep
    // engines can evaluate AI Lab "custom:" strategies and honor a manually
    // forced trade direction the same way the Single-Run engine does.
    customSpec?: CustomSpec
    direction?: 'call' | 'put' | 'both'
    // Task 58 (P1): edge-trigger simulation (see backtest.ts BacktestOptions)
    edgeTrigger?: boolean
    // Same compounding ladder + weekday / session / hour filter the Single-Run engine has (backtest.ts). `tf` is needed by the time filter (entry time = signal bar close).
    tf?: Timeframe
    stakePlan?: StakePlan
    timeFilter?: TimeFilter
    regimeFilter?: RegimeSliceFilter
    // Evaluation context for tick-driven builtins (OTC velocity footprint) -
    // lets them read the right micro-tick buffer during optimizer replays.
    asset?: string
    // For a lead-lag-style strategy only: the group leader's candles, index-
    // aligned 1:1 with the `candles` array THIS call receives (which may
    // already be a fold's isSlice/oosSlice, not the full history - see
    // backtest.ts's BacktestOptions.leaderCandles doc for the general
    // contract). Callers (gridSearch/walkForward/sweepAssets below) are
    // responsible for slicing their own leaderCandles input to match
    // whatever `candles` they pass in here.
    leaderCandles?: Candle[]
    // triangulation-arb's second leg (B/C) - same alignment contract as
    // leaderCandles above, which carries leg A/B for that strategy.
    leaderCandles2?: Candle[]
    // For a custom:<id> spec whose signals embed a builtin member needing
    // its own aux series - see BacktestOptions.auxByStrategy's doc.
    auxByStrategy?: Record<string, { leaderCandles?: Candle[]; leaderCandles2?: Candle[] }>
  } = {}
): FastMetrics {
  const strat = resolveStrategyDef(strategyId, opts.customSpec)
  const wantDir = opts.direction ?? 'both'
  const filterDir = <T extends { direction: 'call' | 'put' | 'none' }>(ev: T): T =>
    wantDir !== 'both' && ev.direction !== 'none' && ev.direction !== wantDir ? ({ ...ev, direction: 'none' } as T) : ev
  const payout = opts.payout ?? 0.85
  const amount = Math.max(0.01, opts.amount ?? 10)
  const expiryBars = Math.max(1, opts.expiryBars ?? 1)
  const warmup = Math.max(20, opts.warmup ?? strategyWarmup(strategyId))
  let equity = opts.startEquity ?? 1000
  const startEquity = equity
  const costPct = Math.max(0, opts.spreadPct ?? 0) + Math.max(0, opts.slippagePct ?? 0)
  const commissionPct = Math.max(0, opts.commissionPct ?? 0)
  // Index-aligned with THIS call's `candles` array (see opts.leaderCandles
  // doc above) - only used when the caller's leaderCandles is the same
  // length as `candles`, otherwise a lead-lag strategy honestly gets no
  // leaderCandles rather than reading a misaligned bar.
  const alignedLeader = opts.leaderCandles && opts.leaderCandles.length === candles.length ? opts.leaderCandles : undefined
  const alignedLeader2 = opts.leaderCandles2 && opts.leaderCandles2.length === candles.length ? opts.leaderCandles2 : undefined
  const hintsAt = (i: number) => ({
    asset: opts.asset,
    ...(alignedLeader ? { leaderCandles: alignedLeader.slice(0, i + 1) } : {}),
    ...(alignedLeader2 ? { leaderCandles2: alignedLeader2.slice(0, i + 1) } : {}),
    ...(opts.auxByStrategy ? { auxByStrategy: sliceAuxByStrategy(opts.auxByStrategy, i) } : {}),
  })

  const trades: BacktestTrade[] = []
  const rets: number[] = []
  let peak = equity
  let maxDD = 0
  let wins = 0
  let grossWin = 0
  let grossLoss = 0

  const stop = candles.length - expiryBars
  // -------- Task 58 (P1): edge-trigger parity + push accounting --------
  let prevEvalDir: 'call' | 'put' | 'none' = 'none'
  let losses = 0
  const compoundPlan = opts.stakePlan?.kind === 'compound' ? opts.stakePlan : null
  const cycle: CompoundCycle = { pot: 0, rollN: 0, halted: false }
  const useTime = !!opts.tf && timeFilterActive(opts.timeFilter)
  const tfSec = opts.tf ? TIMEFRAME_SECONDS[opts.tf] : 0
  const regimeOk = regimeSliceActive(opts.regimeFilter) ? regimeMask(candles, opts.regimeFilter) : null
  for (let i = warmup; i < stop; i++) {
    if ((i & 31) === 0) checkBudget('backtest')
    if (compoundPlan && cycle.halted) { cycle.pot = 0; cycle.rollN = 0; cycle.halted = false } // stopOnLoss ended a cycle: reseed at base like backtest.ts

    // Full history up to and including the decision candle - no look-ahead,
    // and no truncation to a fixed trailing window either. Path-dependent
    // strategies (markov-edge's chain, kalman-ou's OU fit, confluence-core's
    // multi-signal state) read further back than a fixed window would allow,
    // so a windowed evaluation here could silently diverge from what the
    // full Single-Run engine (backtest.ts) would produce for the exact same
    // params - which defeated the purpose of "verifying the top-3" against
    // it. This matches backtest.ts's evalWindow exactly.
    const win = candles.slice(0, i + 1)
    const ev = filterDir(strat.evaluate(win, params, hintsAt(i)))
    // Task 58 (P1): edge-trigger parity with the live bots (once per episode)
    if (opts.edgeTrigger) {
      const suppress = ev.direction !== 'none' && ev.direction === prevEvalDir
      prevEvalDir = ev.direction
      if (suppress) continue
    }
    if (ev.direction === 'none') continue
    if (useTime && !passesTimeFilter(candles[i].time + tfSec, opts.timeFilter)) continue
    if (regimeOk && !regimeOk[i]) continue
    // Entry price is adjusted for spread/slippage in the unfavorable
    // direction for the side taken, same as a real fill would be worse than
    // the raw mid-price close.
    const rawEntry = candles[i].close
    const entry = ev.direction === 'call' ? rawEntry * (1 + costPct / 100) : rawEntry * (1 - costPct / 100)
    const exitCandle = candles[i + expiryBars]
    const stake = Math.min(compoundPlan ? compoundStakeFor(compoundPlan, cycle) : amount, equity)
    if (stake <= 0) break
    const commission = stake * (commissionPct / 100)
    const won = ev.direction === 'call' ? exitCandle.close > entry : exitCandle.close < entry
    const draw = exitCandle.close === entry
    const pnl = (draw ? 0 : won ? stake * payout : -stake) - commission
    equity += pnl
    if (compoundPlan && !draw) compoundSettle(compoundPlan, cycle, won, stake, payout)
    if (pnl > 0) {
      wins++
      grossWin += pnl
    } else if (pnl < 0) {
      losses++
      grossLoss += -pnl
    }
    rets.push(pnl / Math.max(stake, 0.01))
    trades.push({
      ts: exitCandle.time,
      side: ev.direction === 'call' ? 'call' : 'put',
      entry,
      exit: exitCandle.close,
      amount: stake,
      pnl,
      status: draw ? 'push' : won ? 'won' : 'lost',
    })
    if (equity > peak) peak = equity
    const dd = peak - equity
    if (dd > maxDD) maxDD = dd
    if (equity <= amount * 0.5) break // bankrupt combo, stop wasting cycles
  }

  const total = trades.length
  // Task 58 (P1): winRate is the DECIDED-trade rate (pushes excluded from
  // both sides) - the old wins/total counted pushes as losses here while the
  // full backtester counted them as wins, so the fast score and the
  // re-verified numbers disagreed on the same history.
  const decided = wins + losses
  // Task 58 (P3): annualize Sharpe on the realized trade cadence, not the bar
  // calendar (per-trade returns imply per-trade frequency)
  const tsSorted = trades.map((t) => t.ts).sort((a, b) => a - b)
  let meanGapSec = 0
  if (tsSorted.length > 1) {
    let gaps = 0
    for (let i = 1; i < tsSorted.length; i++) gaps += tsSorted[i] - tsSorted[i - 1]
    meanGapSec = gaps / (tsSorted.length - 1)
  }
  const periodsPerYear = meanGapSec > 0 ? (365 * 24 * 3600) / meanGapSec : 252
  const [ciLow, ciHigh] = wilsonInterval(wins, Math.max(1, decided))
  return {
    totalTrades: total,
    wins,
    winRate: decided ? (wins / decided) * 100 : 0,
    netPnl: equity - startEquity,
    profitFactor: grossLoss === 0 ? (grossWin > 0 ? 99 : 0) : grossWin / grossLoss,
    maxDrawdownPct: startEquity > 0 ? (maxDD / startEquity) * 100 : 0,
    sharpe: sharpeRatio(rets, periodsPerYear),
    expectancy: total ? (equity - startEquity) / total : 0,
    finalEquity: equity,
    winRateCiLow: ciLow,
    winRateCiHigh: ciHigh,
    lowSample: total < MIN_SAMPLE_FOR_SIGNIFICANCE,
    byDirection: directionBreakdown(trades),
  }
}

function scoreOf(m: FastMetrics, objective: Objective, minTrades: number): number {
  if (m.totalTrades < minTrades) return -Infinity
  switch (objective) {
    case 'netPnl':
      return m.netPnl
    case 'sharpe':
      return m.sharpe
    case 'profitFactor':
      return Math.min(m.profitFactor, 10) // cap so 1-win combos don't dominate
    case 'winRate':
      return m.winRate
    case 'expectancy':
      return m.expectancy
  }
}

function heatmapFrom(
  keys: string[],
  valueLists: Map<string, Set<number>>,
  rows: { params: Record<string, number | string>; metrics: FastMetrics; score: number }[],
  objective: Objective
): HeatmapData | null {
  if (keys.length === 0) return null
  const sortedKeys = [...keys].sort((a, b) => (valueLists.get(b)?.size ?? 0) - (valueLists.get(a)?.size ?? 0))
  const xKey = sortedKeys[0]
  const yKey = sortedKeys[1] ?? sortedKeys[0]
  const xs = [...(valueLists.get(xKey) ?? [])].sort((a, b) => a - b)
  const ys = xKey === yKey ? [0] : [...(valueLists.get(yKey) ?? [])].sort((a, b) => a - b)
  const buckets = new Map<string, { sum: number; n: number; trades: number; wins: number }>()
  for (const r of rows) {
    const x = Number(r.params[xKey])
    const y = xKey === yKey ? 0 : Number(r.params[yKey])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    const k = `${x}|${y}`
    const b = buckets.get(k) ?? { sum: 0, n: 0, trades: 0, wins: 0 }
    if (Number.isFinite(r.score)) {
      b.sum += r.score
      b.n++
    }
    b.trades += r.metrics.totalTrades
    b.wins += r.metrics.wins
    buckets.set(k, b)
  }
  const cells = [...buckets.entries()].map(([k, b]) => {
    const [x, y] = k.split('|').map(Number)
    return { x, y: xKey === yKey ? 0 : y, value: b.n ? b.sum / b.n : null, trades: b.trades, winRate: b.trades ? (b.wins / b.trades) * 100 : 0 }
  })
  return { xKey, yKey: xKey === yKey ? xKey : yKey, xs, ys, cells }
}

// ---------- grid search ----------
export interface GridSearchOptions {
  strategy: string
  sweep: SweepSpec
  // Non-swept param overrides, merged under every combo as the base before
  // the swept keys are applied on top. This is the ONLY way to pin a param
  // the grid isn't sweeping to something other than its registered default -
  // essential for a non-numeric ("select") param like ensemble-vote's
  // `members`, which can never be swept via SweepSpec's from/to/step ranges
  // in the first place (there is nothing numeric to step over a comma-
  // separated id list). Without this, any param not listed in `sweep`
  // silently falls back to strat.params default on every combo, with no way
  // for a caller to override it.
  fixedParams?: Record<string, number | string>
  objective?: Objective
  minTrades?: number
  maxCombos?: number
  top?: number
  payout?: number
  amount?: number
  expiryBars?: number
  startEquity?: number
  // Round-trip cost modeling, all opt-in (default 0 - unchanged behavior
  // unless the caller sets one). See fastBacktest's opts doc.
  spreadPct?: number
  slippagePct?: number
  commissionPct?: number
  // See backtest.ts's BacktestOptions docs. A custom spec has no
  // StrategyParam[] to grid-search over, so when customSpec is set the
  // param grid is short-circuited to a single point (see below) - there is
  // nothing to sweep, it's one fixed spec per run.
  customSpec?: CustomSpec
  direction?: 'call' | 'put' | 'both'
  // Task 58 (P1): edge-trigger simulation, threaded to both engines
  edgeTrigger?: boolean
  // compounding ladder + weekday / session / hour filter, same as the Single-Run engine
  stakePlan?: StakePlan
  timeFilter?: TimeFilter
  regimeFilter?: RegimeSliceFilter
  // For a lead-lag-style strategy only: the group leader's FULL candle
  // series, index-aligned 1:1 with the `candles` array passed to
  // gridSearch/walkForward (same tf, same length - the caller, e.g.
  // index.ts's /optimize and /walkforward handlers, looks up the leader via
  // analytics/leadlag.ts's leadersFor(asset) and fetches it the same way).
  // Absent for every strategy that doesn't need a second asset's history.
  leaderCandles?: Candle[]
  // triangulation-arb's second leg (B/C) - same alignment contract as
  // leaderCandles above, which carries leg A/B for that strategy.
  leaderCandles2?: Candle[]
  // For a custom:<id> spec whose signals embed a builtin member needing its
  // own aux series - see BacktestOptions.auxByStrategy's doc. Caller (e.g.
  // index.ts's /optimize handler) fetches it once for the full `candles`
  // array; gridSearch/walkForward slice it per fold the same way they slice
  // leaderCandles.
  auxByStrategy?: Record<string, { leaderCandles?: Candle[]; leaderCandles2?: Candle[] }>
}

export function gridSearch(candles: Candle[], asset: string, tf: Timeframe, opts: GridSearchOptions): GridSearchResult {
  const strat = resolveStrategyDef(opts.strategy, opts.customSpec)
  const objective = opts.objective ?? 'netPnl'
  const minTrades = Math.max(1, opts.minTrades ?? 20)
  const top = Math.max(1, Math.min(30, opts.top ?? 20))
  // Only trust leaderCandles when it's index-aligned with the full `candles`
  // array this function received (see fastBacktest's alignedLeader doc) -
  // a length mismatch means a lead-lag strategy honestly stands aside.
  const leaderCandles = opts.leaderCandles && opts.leaderCandles.length === candles.length ? opts.leaderCandles : undefined
  const leaderCandles2 = opts.leaderCandles2 && opts.leaderCandles2.length === candles.length ? opts.leaderCandles2 : undefined
  const common = {
    payout: opts.payout,
    amount: opts.amount,
    expiryBars: opts.expiryBars,
    startEquity: opts.startEquity,
    spreadPct: opts.spreadPct,
    slippagePct: opts.slippagePct,
    commissionPct: opts.commissionPct,
    customSpec: opts.customSpec,
    direction: opts.direction,
    edgeTrigger: opts.edgeTrigger,
    tf,
    stakePlan: opts.stakePlan,
    timeFilter: opts.timeFilter,
    regimeFilter: opts.regimeFilter,
    asset,
    leaderCandles,
    leaderCandles2,
    auxByStrategy: opts.auxByStrategy,
  }
  const sweptKeys = Object.keys(opts.sweep).filter((k) => strat.params.some((p) => p.key === k))
  // Base every combo on the strategy's registered defaults, then let any
  // explicit fixedParams override those defaults (a fixedParams key that
  // also happens to be swept is fine - the swept value below still wins for
  // that specific key since it's spread on last).
  const fixedBase = { ...defaultParams(strat), ...(opts.fixedParams ?? {}) }

  const t0 = Date.now()
  // A custom AI Lab spec has no params to grid-search - force a single-point
  // "grid" (one combo: the fixed base, usually {}) instead of expanding over
  // strat.params (which is [] for a custom strat anyway, so this is mostly
  // documentation of intent, but it also skips expandGrid's bookkeeping).
  const { combos: rawCombos, total, truncated } = opts.customSpec
    ? { combos: [{}], total: 1, truncated: false }
    : expandGrid(strat, opts.sweep, opts.maxCombos ?? 240)
  const combos = rawCombos.map((c) => ({ ...fixedBase, ...c }))
  const valueLists = new Map<string, Set<number>>()
  for (const k of sweptKeys) valueLists.set(k, new Set())

  const scored: { params: Record<string, number | string>; metrics: FastMetrics; score: number }[] = []
  let skipped = 0
  let stoppedEarly: { done: number; total: number } | undefined
  for (const combo of combos) {
    if (overBudget()) { stoppedEarly = { done: scored.length, total: combos.length }; break }
    let m: FastMetrics
    try { m = fastBacktest(candles, strat.id, combo, common) } catch (err) {
      if (err instanceof BudgetError && scored.length) { stoppedEarly = { done: scored.length, total: combos.length }; break }
      throw err
    }
    for (const k of sweptKeys) {
      const v = Number(combo[k])
      if (Number.isFinite(v)) valueLists.get(k)!.add(v)
    }
    const score = scoreOf(m, objective, minTrades)
    if (!Number.isFinite(score)) skipped++
    scored.push({ params: combo, metrics: m, score })
  }

  scored.sort((a, b) => b.score - a.score || b.metrics.totalTrades - a.metrics.totalTrades)

  // re-verify the finalists through the full backtester so numbers match the Single lab
  const ranked: OptRow[] = []
  const head = scored.slice(0, top)
  for (let i = 0; i < head.length; i++) {
    const h = head[i]
    let metrics = h.metrics
    let verified = false
    if (i < 3 && Number.isFinite(h.score)) {
      try {
        const full: BacktestResult = backtest(candles, asset, tf, {
          strategy: strat.id,
          params: h.params,
          mode: 'binary',
          payout: opts.payout ?? 0.85,
          amount: opts.amount ?? 10,
          expiryBars: opts.expiryBars ?? 1,
          startEquity: opts.startEquity ?? 1000,
          // Task 58 (P3): warmup parity - the selection pass warms up with the
          // per-strategy profile (fastBacktest's strategyWarmup), the re-verify
          // used to silently fall back to backtest's 220-bar default, so the
          // "verified" numbers counted a different trade set than the ranking.
          warmupBars: strategyWarmup(strat.id),
          spreadPct: opts.spreadPct,
          slippagePct: opts.slippagePct,
          commissionPct: opts.commissionPct,
          customSpec: opts.customSpec,
          direction: opts.direction,
          edgeTrigger: opts.edgeTrigger,
          stakePlan: opts.stakePlan,
          timeFilter: opts.timeFilter,
          regimeFilter: opts.regimeFilter,
          leaderCandles,
          leaderCandles2,
          auxByStrategy: opts.auxByStrategy,
        })
        const [fciLow, fciHigh] = wilsonInterval(full.metrics.wins, full.metrics.totalTrades)
        const fm: FastMetrics = {
          totalTrades: full.metrics.totalTrades,
          wins: full.metrics.wins,
          winRate: full.metrics.winRate,
          netPnl: full.metrics.netPnl,
          profitFactor: full.metrics.profitFactor,
          maxDrawdownPct: full.metrics.maxDrawdownPct,
          sharpe: full.metrics.sharpe,
          expectancy: full.metrics.expectancy,
          finalEquity: full.metrics.finalEquity,
          winRateCiLow: fciLow,
          winRateCiHigh: fciHigh,
          lowSample: full.metrics.totalTrades < MIN_SAMPLE_FOR_SIGNIFICANCE,
          byDirection: full.metrics.byDirection,
        }
        const fs = scoreOf(fm, objective, minTrades)
        if (Number.isFinite(fs)) {
          metrics = fm
          verified = true
        }
      } catch {
        // keep fast metrics
      }
    }
    ranked.push({ params: h.params, metrics, score: verified ? scoreOf(metrics, objective, minTrades) : h.score, rank: i + 1, verified })
  }
  ranked.sort((a, b) => b.score - a.score)
  ranked.forEach((r, i) => (r.rank = i + 1))

  const heatmap = truncated || scored.length ? heatmapFrom(sweptKeys, valueLists, scored, objective) : null

  return {
    strategy: strat.id,
    asset,
    tf,
    objective,
    totalCombos: total,
    evaluated: scored.length,
    skipped,
    elapsedMs: Date.now() - t0,
    ranked,
    heatmap: sweptKeys.length >= 1 ? heatmap : null,
    best: ranked[0] ?? null,
    ...(stoppedEarly ? { stoppedEarly } : {}),
  }
}

// ---------- walk-forward ----------
export interface WalkForwardOptions extends GridSearchOptions {
  folds?: number
  isRatio?: number
}

export function walkForward(candles: Candle[], asset: string, tf: Timeframe, opts: WalkForwardOptions): WalkForwardResult {
  const strat = resolveStrategyDef(opts.strategy, opts.customSpec)
  const objective = opts.objective ?? 'netPnl'
  const minTrades = Math.max(1, opts.minTrades ?? 10)
  const folds = Math.max(2, Math.min(5, Math.round(opts.folds ?? 3)))
  const isRatio = Math.max(0.5, Math.min(0.85, opts.isRatio ?? 0.7))
  // Index-aligned with the full `candles` array (see gridSearch's identical
  // guard) - sliced per-fold below to match each fold's isSlice/oosSlice.
  const leaderCandles = opts.leaderCandles && opts.leaderCandles.length === candles.length ? opts.leaderCandles : undefined
  const leaderCandles2 = opts.leaderCandles2 && opts.leaderCandles2.length === candles.length ? opts.leaderCandles2 : undefined
  const common = {
    payout: opts.payout,
    amount: opts.amount,
    expiryBars: opts.expiryBars,
    startEquity: opts.startEquity,
    spreadPct: opts.spreadPct,
    slippagePct: opts.slippagePct,
    commissionPct: opts.commissionPct,
    customSpec: opts.customSpec,
    direction: opts.direction,
    edgeTrigger: opts.edgeTrigger,
    tf,
    stakePlan: opts.stakePlan,
    timeFilter: opts.timeFilter,
    regimeFilter: opts.regimeFilter,
    asset,
  }
  const warmup = strategyWarmup(strat.id)
  // Same fixedParams merge as gridSearch - see that function's comment.
  // Without this, bestParams below is seeded from raw registered defaults
  // and a caller's fixedParams (e.g. ensemble-vote's `members`) is silently
  // dropped on every fold, with the result still REPORTING the unused
  // default as if it had been evaluated.
  const fixedBase = { ...defaultParams(strat), ...(opts.fixedParams ?? {}) }

  const t0 = Date.now()
  const usable = candles.length - warmup
  const foldSize = Math.floor(usable / folds)
  if (foldSize < 140) {
    throw new Error(
      `history too short for ${folds} walk-forward folds on ${strat.id} (needs ~${(warmup + 140 * folds).toFixed(0)} candles, have ${candles.length}) — try fewer folds or a faster-warming strategy`
    )
  }
  const { combos: rawCombos } = opts.customSpec
    ? { combos: [{}] }
    : expandGrid(strat, opts.sweep, opts.maxCombos ?? 120)
  const combos = rawCombos.map((c) => ({ ...fixedBase, ...c }))

  const outFolds: WalkForwardFold[] = []
  let isNet = 0
  const oosMetrics: FastMetrics[] = []
  // Pooled OOS trade-level data across all folds, used to compute a single
  // statistically valid aggregate Sharpe and profit factor at the end (see
  // below) instead of naively averaging each fold's own ratio.
  const pooledTrades: BacktestTrade[] = []
  // Task 58 (P2): the returned bestParams used to be the combo with the best
  // OOS (holdout) score - selection ON the holdout, i.e. the exact leakage
  // walk-forward exists to prevent. The per-fold IS→OOS procedure itself was
  // honest and the OOS aggregate still is; the single recommended param set
  // is now the one with the best IN-SAMPLE score across folds (the OOS
  // aggregate next to it stays the honest "what it did out-of-sample").
  const isScoreByCombo = new Map<string, { score: number; params: Record<string, number | string> }>()
  let bestParams: Record<string, number | string> = { ...fixedBase }

  for (let f = 0; f < folds; f++) {
    checkBudget('walk-forward')
    const isStart = warmup + f * foldSize
    const isBars = Math.max(80, Math.floor(foldSize * isRatio))
    const oosStart = isStart + isBars
    const oosEnd = Math.min(candles.length, isStart + foldSize)
    const isSlice = candles.slice(isStart, isStart + isBars)
    const oosSlice = candles.slice(oosStart, oosEnd)
    if (isSlice.length < 80 || oosSlice.length < 40) continue

    // in-sample: pick the best params on this fold
    let bestScore = -Infinity
    let bestCombo = combos[0] ?? ({} as Record<string, number | string>)
    let bestIsMetrics = emptyMetrics()
    // In-sample param search must warm up each strategy's own indicators
    // (markov-edge/confluence-core need 560 bars, kalman-ou-reversion 340,
    // ema-trend 180) - a flat "60 or 20% of the slice" guard was letting
    // slow-warming strategies pick "best params" off garbage/uninitialized
    // signals, since their real warmup requirement is often larger than the
    // whole IS slice.
    // STRATEGY VET FIX: the IS slice used to start COLD at isStart with a
    // warmup capped at 40% of its own length (~147 bars on the research
    // gate's 2200-candle / 3-fold run), so any strategy whose estimation
    // window is longer than that was either graded on half-warmed signals
    // or - for the ones that honestly refuse to speak until warm
    // (markov-edge, calibrated-edge, accute) - produced ZERO in-sample
    // trades, got "no combo passed the trade guard", and could never earn a
    // verdict at all: the gate structurally failed exactly the strategies
    // that measure before they trade. The OOS leg below already solved this
    // by extending its slice BACKWARDS over already-seen history; the IS leg
    // now does the same. No lookahead: the prefix is strictly earlier bars,
    // and trades only fire after the warmup guard - i.e. inside the true IS
    // region, ALL of it now instead of its last 60%. isStart >= the
    // strategy's warmup by construction (isStart = warmup + f * foldSize),
    // so the full prefix always exists.
    const isPrefix = Math.min(strategyWarmup(strat.id), isStart)
    const isEvalStart = isStart - isPrefix
    const isEvalSlice = candles.slice(isEvalStart, isStart + isBars)
    const isWarmup = isPrefix > 0 ? isPrefix : Math.min(strategyWarmup(strat.id), Math.floor(isSlice.length * 0.4))
    // Leader slice for THIS fold's IS window - sliced from the full,
    // index-aligned leaderCandles the same way isEvalSlice is sliced from the
    // full `candles`, so fastBacktest's own alignedLeader check (candles vs
    // leaderCandles length) passes and index i means the same bar in both.
    const isLeaderSlice = leaderCandles ? leaderCandles.slice(isEvalStart, isStart + isBars) : undefined
    const isLeaderSlice2 = leaderCandles2 ? leaderCandles2.slice(isEvalStart, isStart + isBars) : undefined
    const isAuxByStrategy = opts.auxByStrategy ? sliceAuxByStrategyRange(opts.auxByStrategy, isEvalStart, isStart + isBars) : undefined
    for (const combo of combos) {
      const m = fastBacktest(isEvalSlice, strat.id, combo, {
        ...common,
        warmup: isWarmup,
        startEquity: 1000,
        leaderCandles: isLeaderSlice,
        leaderCandles2: isLeaderSlice2,
        auxByStrategy: isAuxByStrategy,
      })
      const s = scoreOf(m, objective, minTrades)
      if (Number.isFinite(s) && s > bestScore) {
        bestScore = s
        bestCombo = combo
        bestIsMetrics = m
      }
    }
    if (!Number.isFinite(bestScore)) {
      // no combo passed the trade guard on this fold — record zeros
      const zero = emptyMetrics()
      outFolds.push({ fold: f + 1, isBars: isSlice.length, oosBars: oosSlice.length, bestParams: bestCombo, is: bestIsMetrics, oos: zero })
      oosMetrics.push(zero)
      continue
    }

    // out-of-sample: settle the chosen params with the REAL settlement engine.
    // Slow-warming strategies (OU fits, Markov chains) cannot produce signals
    // off a cold 40-bar prefix - extend the slice BACKWARDS over already-seen
    // history for estimation (no lookahead: trades only fire after the warmup
    // guard, i.e. strictly inside the true OOS region).
    const oosWarmup = Math.min(strategyWarmup(strat.id), isStart)
    const oosSliceStart = Math.max(0, oosStart - oosWarmup)
    // Same alignment as the IS leader slice above, over the OOS window
    // (including its own warmup prefix, matching the main candles slice).
    const oosLeaderSlice = leaderCandles ? leaderCandles.slice(oosSliceStart, oosEnd) : undefined
    const oosLeaderSlice2 = leaderCandles2 ? leaderCandles2.slice(oosSliceStart, oosEnd) : undefined
    const oosAuxByStrategy = opts.auxByStrategy ? sliceAuxByStrategyRange(opts.auxByStrategy, oosSliceStart, oosEnd) : undefined
    const oosFull = backtest(candles.slice(oosSliceStart, oosEnd), asset, tf, {
      strategy: strat.id,
      params: bestCombo,
      mode: 'binary',
      payout: opts.payout ?? 0.85,
      amount: opts.amount ?? 10,
      expiryBars: opts.expiryBars ?? 1,
      startEquity: 1000,
      warmupBars: oosWarmup,
      spreadPct: opts.spreadPct,
      slippagePct: opts.slippagePct,
      commissionPct: opts.commissionPct,
      customSpec: opts.customSpec,
      direction: opts.direction,
      stakePlan: opts.stakePlan,
      timeFilter: opts.timeFilter,
      regimeFilter: opts.regimeFilter,
      leaderCandles: oosLeaderSlice,
      leaderCandles2: oosLeaderSlice2,
      auxByStrategy: oosAuxByStrategy,
    })
    const [oosCiLow, oosCiHigh] = wilsonInterval(oosFull.metrics.wins, oosFull.metrics.totalTrades)
    const oosM: FastMetrics = {
      totalTrades: oosFull.metrics.totalTrades,
      wins: oosFull.metrics.wins,
      winRate: oosFull.metrics.winRate,
      netPnl: oosFull.metrics.netPnl,
      profitFactor: oosFull.metrics.profitFactor,
      maxDrawdownPct: oosFull.metrics.maxDrawdownPct,
      sharpe: oosFull.metrics.sharpe,
      expectancy: oosFull.metrics.expectancy,
      finalEquity: oosFull.metrics.finalEquity,
      winRateCiLow: oosCiLow,
      winRateCiHigh: oosCiHigh,
      lowSample: oosFull.metrics.totalTrades < MIN_SAMPLE_FOR_SIGNIFICANCE,
      byDirection: oosFull.metrics.byDirection,
    }
    outFolds.push({ fold: f + 1, isBars: isSlice.length, oosBars: oosSlice.length, bestParams: bestCombo, is: bestIsMetrics, oos: oosM })
    oosMetrics.push(oosM)
    pooledTrades.push(...oosFull.trades)
    isNet += bestIsMetrics.netPnl
    const isScore = scoreOf(bestIsMetrics, objective, 1)
    if (Number.isFinite(isScore)) {
      const k = JSON.stringify(bestCombo)
      const prev = isScoreByCombo.get(k)
      if (!prev || isScore > prev.score) isScoreByCombo.set(k, { score: isScore, params: bestCombo })
    }
  }

  // Task 58 (P2): pick the recommended params by aggregate IS score (never
  // the OOS score - see the note above). Fallback: the first fold's IS winner.
  let bestIsPick: { score: number; params: Record<string, number | string> } | null = null
  for (const v of isScoreByCombo.values()) if (!bestIsPick || v.score > bestIsPick.score) bestIsPick = v
  if (bestIsPick) bestParams = bestIsPick.params
  else if (outFolds.length) bestParams = outFolds[0].bestParams

  // OOS aggregate (per-fold net summed on equal start equity)
  const agg = emptyMetrics()
  for (const m of oosMetrics) {
    agg.totalTrades += m.totalTrades
    agg.wins += m.wins
    agg.netPnl += m.netPnl
    agg.finalEquity += m.finalEquity - 1000
  }
  agg.winRate = agg.totalTrades ? (agg.wins / agg.totalTrades) * 100 : 0
  agg.expectancy = agg.totalTrades ? agg.netPnl / agg.totalTrades : 0
  agg.maxDrawdownPct = Math.max(0, ...oosMetrics.map((m) => m.maxDrawdownPct))
  const [aggCiLow, aggCiHigh] = wilsonInterval(agg.wins, agg.totalTrades)
  agg.winRateCiLow = aggCiLow
  agg.winRateCiHigh = aggCiHigh
  agg.lowSample = agg.totalTrades < MIN_SAMPLE_FOR_SIGNIFICANCE
  // Pooled, trade-level aggregate stats instead of averaging each fold's own
  // ratio (averaging Sharpe ratios or profit factors across folds is not
  // statistically valid - a ratio computed over a pooled series is not the
  // same as the mean of the per-fold ratios, especially with uneven fold
  // trade counts). profitFactor above (grossPos/grossNeg) was also fold-net
  // based rather than true trade-level gross win/gross loss; both are now
  // recomputed here from every OOS trade across all folds.
  if (pooledTrades.length) {
    const avgTfSec = candles.length > 1 ? candles[candles.length - 1].time - candles[candles.length - 2].time : 60
    const periodsPerYear = (365 * 24 * 3600) / Math.max(1, avgTfSec)
    const pooledRets = pooledTrades.map((t) => t.pnl / Math.max(t.amount, 0.01))
    agg.sharpe = sharpeRatio(pooledRets, periodsPerYear)
    const pooledGrossWin = pooledTrades.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0)
    const pooledGrossLoss = Math.abs(pooledTrades.filter((t) => t.pnl < 0).reduce((a, t) => a + t.pnl, 0))
    agg.profitFactor = pooledGrossLoss === 0 ? (pooledGrossWin > 0 ? 99 : 0) : pooledGrossWin / pooledGrossLoss
    // Same "pool the real trades, don't average the per-fold ratio" logic
    // as sharpe/profitFactor above - a fold-net average of winRate by
    // direction would be a weaker, less honest number than the true
    // trade-level split across every OOS trade in every fold.
    agg.byDirection = directionBreakdown(pooledTrades)
  } else {
    agg.sharpe = 0
    agg.profitFactor = 0
  }

  const foldsProfitable = oosMetrics.filter((m) => m.netPnl > 0).length
  return {
    strategy: strat.id,
    asset,
    tf,
    objective,
    folds: outFolds,
    oos: agg,
    isNet,
    oosNet: agg.netPnl,
    efficiencyPct: isNet !== 0 ? (agg.netPnl / Math.abs(isNet)) * 100 : 0,
    foldsProfitable,
    bestParams,
    elapsedMs: Date.now() - t0,
  }
}

// ---------- asset sweep ----------
export interface AssetSweepOptions {
  strategy: string
  params?: Record<string, number | string>
  objective?: Objective
  minTrades?: number
  payout?: number
  amount?: number
  expiryBars?: number
  startEquity?: number
  maxAssets?: number
  spreadPct?: number
  slippagePct?: number
  commissionPct?: number
  // When true (default), every asset is evaluated over the SAME overlapping
  // time window (the intersection of all fetched assets' candle ranges)
  // instead of each asset's own most-recent N candles - otherwise "rank
  // fairly" is comparing, say, one asset's Jan-Mar performance against
  // another's Feb-Apr, which can be a meaningfully different market regime.
  // Set false to restore the old per-asset "most recent candles" behavior.
  sharedWindow?: boolean
  // Optional lookup for data provenance: given a ticker, return the
  // [oldest, newest] timestamp range actually backed by real archived bars
  // (store.archiveBounds). When supplied, each row gets liveDataPct = the
  // share of its tested candles whose time falls inside that range - the
  // rest are deterministic synthetic fill. Omit to skip the check (rows get
  // liveDataPct: null) rather than silently claiming 100% live.
  provenance?: (ticker: string) => { oldest: number; newest: number } | null
  customSpec?: CustomSpec
  direction?: 'call' | 'put' | 'both'
  edgeTrigger?: boolean
  stakePlan?: StakePlan
  timeFilter?: TimeFilter
  regimeFilter?: RegimeSliceFilter
  // triangulation-arb only: the FULL FX ticker universe (not just the
  // assets being swept) so legsForCross can find a triangle leg pair that
  // isn't itself one of the rows being tested. Omit for every other
  // strategy, and omit here too if the caller has no forex universe handy -
  // triangulation-arb then honestly stands aside on every row.
  allForexTickers?: string[]
}

/** sweepAssets' own equivalent of AnalyticsService.auxByStrategyMap - for a
 * custom:<id> spec whose signals embed a builtin member needing a second
 * series, fetched per-row via the caller's own fetchCandles (sweepAssets has
 * no market access of its own). Called only when opts.customSpec is set. */
function auxByStrategyForRow(
  ticker: string,
  fetchCandles: CandleFetcher,
  allForexTickers: string[],
  windowFilter: (c: Candle[]) => Candle[],
  expectedLength: number
): Record<string, { leaderCandles?: Candle[]; leaderCandles2?: Candle[] }> {
  const map: Record<string, { leaderCandles?: Candle[]; leaderCandles2?: Candle[] }> = {}
  try {
    const leaders = leadersFor(ticker)
    if (leaders.length > 0) {
      const lc = windowFilter(fetchCandles(leaders[0]))
      if (lc.length === expectedLength) {
        map['leadlag-echo'] = { leaderCandles: lc }
        map['cointegration-pairs'] = { leaderCandles: lc }
      }
    }
  } catch {
    /* leader history unavailable for this row - those members stand aside */
  }
  try {
    const legs = legsForCross(ticker, allForexTickers)
    if (legs) {
      const ab = windowFilter(fetchCandles(legs.legAB.ticker))
      const bc = windowFilter(fetchCandles(legs.legBC.ticker))
      if (ab.length === expectedLength && bc.length === expectedLength) {
        map['triangulation-arb'] = { leaderCandles: orientCandles(ab, legs.legAB.invert), leaderCandles2: orientCandles(bc, legs.legBC.invert) }
      }
    }
  } catch {
    /* triangle leg history unavailable for this row - that member stands aside */
  }
  return map
}

export interface CandleFetcher {
  (asset: string): Candle[]
}

export function sweepAssets(
  assets: { ticker: string; category: string; open: boolean; payout: number }[],
  fetchCandles: CandleFetcher,
  tf: Timeframe,
  opts: AssetSweepOptions
): SweepResult {
  const strat = resolveStrategyDef(opts.strategy, opts.customSpec)
  const objective = opts.objective ?? 'netPnl'
  const minTrades = Math.max(1, opts.minTrades ?? 20)
  const base = defaultParams(strat)
  const params = { ...base, ...(opts.params ?? {}) }
  const t0 = Date.now()
  const rows: SweepRow[] = []
  let skipped = 0
  const cap = Math.max(1, Math.min(80, opts.maxAssets ?? 40))
  const sharedWindow = opts.sharedWindow !== false
  const picked = assets.slice(0, cap)

  // Pass 1: fetch every asset's candles up front. Needed either way (to build
  // the shared window below), and keeps a single fetch per asset regardless.
  const fetched: { a: (typeof picked)[number]; candles: Candle[] }[] = []
  for (const a of picked) {
    try {
      const candles = fetchCandles(a.ticker)
      if (candles.length >= 300) fetched.push({ a, candles })
      else skipped++
    } catch {
      skipped++
    }
  }

  // Shared time window: intersect every asset's [first, last] candle
  // timestamp so every asset is judged over the exact same calendar range,
  // not each asset's own arbitrary "most recent N candles" (which can span a
  // different market regime per asset otherwise).
  let winStart = -Infinity
  let winEnd = Infinity
  if (sharedWindow) {
    // one young / patchy asset must not shrink everyone else's window to nothing: while the shared window holds fewer than 300 bars for some asset, drop the asset that cuts the
    // window the most (the latest start or the earliest end) and count it as skipped
    for (;;) {
      winStart = -Infinity; winEnd = Infinity
      for (const { candles } of fetched) {
        winStart = Math.max(winStart, candles[0].time)
        winEnd = Math.min(winEnd, candles[candles.length - 1].time)
      }
      const inWin = (cs: Candle[]) => cs.reduce((n, c) => n + (c.time >= winStart && c.time <= winEnd ? 1 : 0), 0)
      if (fetched.length <= 1 || (winStart < winEnd && fetched.every((f) => inWin(f.candles) >= 300))) break
      let worst = 0, worstLoss = -1
      fetched.forEach((f, i) => {
        const loss = f.candles.length - inWin(f.candles)
        const cut = Math.max(f.candles[0].time - winStart, 0) + Math.max(winEnd - f.candles[f.candles.length - 1].time, 0)
        const own = winStart < winEnd ? loss : cut || f.candles[0].time
        if (own > worstLoss) { worstLoss = own; worst = i }
      })
      // the asset that BOUNDS the window is the one whose own range sets winStart or winEnd
      const bound = fetched.findIndex((f) => f.candles[0].time === winStart || f.candles[f.candles.length - 1].time === winEnd)
      fetched.splice(bound >= 0 ? bound : worst, 1)
      skipped++
    }
  }

  let stoppedEarly: { done: number; total: number } | undefined
  for (const { a, candles: allCandles } of fetched) {
    if (overBudget()) { stoppedEarly = { done: rows.length + skipped, total: fetched.length }; break }
    try {
      const candles = sharedWindow && winStart < winEnd ? allCandles.filter((c) => c.time >= winStart && c.time <= winEnd) : allCandles
      if (candles.length < 300) {
        skipped++
        continue
      }
      // Lead-lag-style strategies (leadlag-echo) need the group leader's own
      // candles for THIS asset, filtered to the exact same window as
      // `candles` above so the two arrays stay index-aligned bar-for-bar.
      // Fetched per-row (not in the Pass 1 loop) since not every asset has a
      // leader, and a fetch/alignment failure here only costs that one row
      // the lead-lag read - every other strategy ignores the unused option.
      let leaderCandles: Candle[] | undefined
      let leaderCandles2: Candle[] | undefined
      if (strat.id === 'triangulation-arb') {
        try {
          const legs = legsForCross(a.ticker, opts.allForexTickers ?? [])
          if (legs) {
            const abFiltered0 = fetchCandles(legs.legAB.ticker)
            const bcFiltered0 = fetchCandles(legs.legBC.ticker)
            const abFiltered = sharedWindow && winStart < winEnd ? abFiltered0.filter((c) => c.time >= winStart && c.time <= winEnd) : abFiltered0
            const bcFiltered = sharedWindow && winStart < winEnd ? bcFiltered0.filter((c) => c.time >= winStart && c.time <= winEnd) : bcFiltered0
            if (abFiltered.length === candles.length && bcFiltered.length === candles.length) {
              leaderCandles = orientCandles(abFiltered, legs.legAB.invert)
              leaderCandles2 = orientCandles(bcFiltered, legs.legBC.invert)
            }
          }
        } catch {
          /* triangle leg history unavailable for this row - strategy stands aside */
        }
      } else {
        const leaders = leadersFor(a.ticker)
        if (leaders.length > 0) {
          try {
            const rawLeader = fetchCandles(leaders[0])
            const leaderFiltered = sharedWindow && winStart < winEnd ? rawLeader.filter((c) => c.time >= winStart && c.time <= winEnd) : rawLeader
            if (leaderFiltered.length === candles.length) leaderCandles = leaderFiltered
          } catch {
            /* leader history unavailable for this row - strategy stands aside */
          }
        }
      }
      // A custom:<id> spec's signals can embed a builtin member needing its
      // own aux series one level down (see sliceAuxByStrategy/auxByStrategy's
      // doc) - computed per-row here the same way leaderCandles/
      // leaderCandles2 are above for a top-level builtin strategy.
      const auxByStrategy = opts.customSpec
        ? auxByStrategyForRow(
            a.ticker,
            fetchCandles,
            opts.allForexTickers ?? [],
            (cs) => (sharedWindow && winStart < winEnd ? cs.filter((c) => c.time >= winStart && c.time <= winEnd) : cs),
            candles.length
          )
        : undefined
      // Per-asset real payout by default (each instrument's own broker payout,
      // as reported live by the connected IQ account or curated in the
      // catalog) - a single flat payout across every asset made "rank assets
      // fairly" meaningless, since real payouts vary meaningfully (e.g. 0.75
      // vs 0.92) between assets/categories. opts.payout, when the caller
      // explicitly sets it, still overrides for an apples-to-apples what-if
      // comparison.
      const m = fastBacktest(candles, strat.id, params, {
        asset: a.ticker,
        payout: opts.payout ?? (a.payout > 0 ? a.payout : undefined),
        amount: opts.amount,
        expiryBars: opts.expiryBars,
        startEquity: opts.startEquity,
        spreadPct: opts.spreadPct,
        slippagePct: opts.slippagePct,
        commissionPct: opts.commissionPct,
        customSpec: opts.customSpec,
        direction: opts.direction,
        edgeTrigger: opts.edgeTrigger,
        tf,
        stakePlan: opts.stakePlan,
        timeFilter: opts.timeFilter,
        regimeFilter: opts.regimeFilter,
        leaderCandles,
        leaderCandles2,
        auxByStrategy,
      })
      const score = scoreOf(m, objective, minTrades)
      let liveDataPct: number | null = null
      if (opts.provenance) {
        const bounds = opts.provenance(a.ticker)
        liveDataPct = bounds
          ? Math.round((candles.filter((c) => c.time >= bounds.oldest && c.time <= bounds.newest).length / Math.max(candles.length, 1)) * 1000) / 10
          : 0
      }
      rows.push({ asset: a.ticker, category: a.category, open: a.open, payout: a.payout, metrics: m, score, liveDataPct })
    } catch {
      skipped++
    }
  }

  rows.sort((a, b) => b.score - a.score || b.metrics.netPnl - a.metrics.netPnl)
  return {
    strategy: strat.id,
    tf,
    params,
    objective,
    tested: rows.length,
    skipped,
    elapsedMs: Date.now() - t0,
    rows,
    sharedWindow: sharedWindow && winStart < winEnd ? { start: winStart, end: winEnd } : null,
    ...(stoppedEarly ? { stoppedEarly } : {}),
  }
}
