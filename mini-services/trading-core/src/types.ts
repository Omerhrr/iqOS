// IQAIR//OS - Kernel type system
// Shared across every plugin: market data, analytics, strategies, execution, agent.

export type Timeframe = '5s' | '15s' | '30s' | '1m' | '2m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d'

export const TIMEFRAME_SECONDS: Record<Timeframe, number> = {
  '5s': 5,
  '15s': 15,
  '30s': 30,
  '1m': 60,
  '2m': 120,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
}

export const ALL_TIMEFRAMES: Timeframe[] = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']

/** Timeframes suitable for options expiry sizing (short TFs). */
export const OPTION_TFS: Timeframe[] = ['5s', '15s', '30s', '1m', '2m', '5m', '15m']
/** Timeframes typical for CFD swing charting. */
export const CFD_TFS: Timeframe[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1d']

export interface Candle {
  time: number // epoch seconds, candle open time
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export type AssetCategory = 'forex' | 'crypto' | 'commodity' | 'stock' | 'index'

export interface AssetInfo {
  ticker: string
  name: string
  category: AssetCategory
  otc?: boolean // OTC weekend variant (24/7, higher payout)
  basePrice: number
  pip: number // price rounding digits
  volatility: number // per-second sigma scale for the sim engine
  payout: number // binary payout, e.g. 0.85 => +85% on win
  turboPayout?: number
  digitalPayout?: number
  leverage?: number // CFD max leverage
  schedule?: '24/7' | '24/5' | 'market' | 'otc-gap' | 'live' // market = exchange hours; otc-gap = open only while its base ticker's market is closed; live = auto-discovered instrument, open state trusted straight from the IQ account feed instead of a time heuristic
  open: boolean
  iqairName?: string // live IQ Option instrument id (defaults to ticker)
}

export type MarketMode = 'sim' | 'live'

export type Side = 'call' | 'put'
export type TradeKind = 'binary' | 'turbo' | 'blitz' | 'digital' | 'cfd'

/** Trade kinds a given instrument supports. */
export const CATEGORY_KINDS: Record<AssetCategory, TradeKind[]> = {
  forex: ['binary', 'turbo', 'blitz', 'digital', 'cfd'],
  crypto: ['binary', 'turbo', 'blitz', 'digital', 'cfd'],
  commodity: ['binary', 'turbo', 'blitz', 'digital', 'cfd'],
  stock: ['binary', 'turbo', 'blitz', 'digital', 'cfd'],
  index: ['binary', 'turbo', 'blitz', 'digital', 'cfd'],
}

export const TRADE_KIND_LABEL: Record<TradeKind, string> = {
  binary: 'Binary',
  turbo: 'Turbo',
  blitz: 'Blitz',
  digital: 'Digital',
  cfd: 'CFD',
}

/** Every duration (in minutes) IQ Option's real binary-option broker call
 * actually accepts - confirmed wider than the original 1/5m-only assumption.
 * Anything else gets rejected by the broker with its own misleading "asset
 * is not available" message, so this is the clamp-and-validate source of
 * truth for both the manual ticket and the autopilot bot engine. */
export const BINARY_EXPIRY_MINUTES: number[] = [1, 2, 3, 4, 5, 15, 30, 45, 60, 120]
/** longest Blitz option in seconds: IQ sells 5 s up to 15 minutes, running exactly that long from the entry */
export const BLITZ_MAX_SEC = 900
export type TradeMode = 'paper' | 'live'
// 'push' = at-the-money refund / broker-reported pnl 0 (Task 58): a neutral
// third outcome. It is NOT a win (win-rate stats must not count it) and NOT a
// loss (the stake comes back) - stats() and the adaptive buckets exclude it,
// and lossStreak treats it as neither extending nor breaking a streak.
export type TradeStatus = 'open' | 'won' | 'lost' | 'closed' | 'push'

export interface Position {
  id: string
  tsOpen: number
  tsClose?: number
  asset: string
  tf: Timeframe
  side: Side
  kind: TradeKind
  mode: TradeMode
  amount: number
  expiryBars: number
  entryPrice: number
  exitPrice?: number
  leverage?: number
  tp?: number
  sl?: number
  payout: number
  pnl?: number
  status: TradeStatus
  strategy?: string
  note?: string
  liveOrderId?: string
  settlesAt?: number // epoch seconds when binary/turbo/digital expires
  strike?: number // digital options strike
  expirySec?: number // digital expiry in seconds (5m/15m)
  /** Snapshot of what the model believed AT ENTRY - the composite signal's
   * score/confidence and the Markov P(up), captured the instant the trade
   * was placed. This is what calibration checks against realized outcome:
   * did "score 72" actually win ~72% of the time? Undefined for trades
   * placed before this was added, or when no analysis was available yet
   * (e.g. still warming up) - calibration simply excludes those rows. */
  entryScore?: number
  entryConfidence?: number
  entryPUp?: number
  /** Task 59: P(next move is down) AT ENTRY - put-side calibration needs the
   * DOWN mass, not 1-P(up) (which includes flat, and a put does not win on
   * flat). Undefined for rows snapshotted before this existed. */
  entryPDown?: number
  /** 4-way regime (classifyRegime) AT ENTRY - the adaptive confidence gate's
   * historical buckets are keyed on this, alongside asset/tf/strategy/side/
   * score, so "this exact strategy on this exact asset in a TRENDING regime"
   * can be judged on its OWN realized record, not the strategy's average
   * across every condition it's ever traded in. */
  entryRegime?: string
  /** Trading session (classifySession) AT ENTRY - ASIA/LONDON/OVERLAP/
   * NEWYORK/OFF by UTC hour. Same purpose as entryRegime: lets the adaptive
   * gate learn "this setup only actually works during the London/NY
   * overlap" instead of pooling a strategy's record across every hour of
   * the day, which behave very differently for real (non-OTC) FX pairs. */
  entrySession?: string
}

export interface AccountState {
  balance: number
  startBalance: number
  mode: MarketMode
  balanceMode: string // PRACTICE / REAL (live)
  dayKey: string
  dayStartBalance: number
  dayPnl: number
  totalPnl: number
  killSwitch: boolean
  openPositions: number
  liveBalance: number | null
  source: 'paper' | 'iq' // which ledger the OS currently trades on
}

// ---------- Analytics ----------

// otcfootprint/tickfootprint added to match the frontend's ChartType
// (src/lib/os/client.ts) - this backend copy had drifted behind it; the
// Unified Chart & Property Registry (analytics/chartpropertyregistry.ts)
// needs both lists to agree so every chart type is addressable from one
// shared type instead of two near-duplicate unions.
export type ChartType = 'candles' | 'hollow' | 'heikin' | 'bars' | 'line' | 'area' | 'baseline' | 'renko' | 'pointfigure' | 'rangebars' | 'volumebars' | 'footprint' | 'otcfootprint' | 'tickfootprint' | 'tpo' | 'tickchart' | 'ivhv' | 'volumeprofile' | 'linebreak' | 'kagi' | 'swing' | 'deltaprofile'

export const CHART_TYPES: { id: ChartType; label: string }[] = [
  { id: 'candles', label: 'Candles' },
  { id: 'hollow', label: 'Hollow' },
  { id: 'heikin', label: 'Heikin Ashi' },
  { id: 'bars', label: 'Bars' },
  { id: 'line', label: 'Line' },
  { id: 'area', label: 'Area' },
  { id: 'baseline', label: 'Baseline' },
  { id: 'renko', label: 'Renko' },
  { id: 'pointfigure', label: 'P&F' },
  { id: 'rangebars', label: 'Range' },
  { id: 'volumebars', label: 'Vol Bars' },
  { id: 'footprint', label: 'Footprint' },
  { id: 'otcfootprint', label: 'OTC Footprint' },
  { id: 'tickfootprint', label: 'Tick FP' },
  { id: 'tpo', label: 'TPO' },
  { id: 'tickchart', label: 'Tick' },
  { id: 'ivhv', label: 'IV·HV' },
  { id: 'volumeprofile', label: 'Volume Profile' },
  { id: 'linebreak', label: 'Line Break' },
  { id: 'kagi', label: 'Kagi' },
  { id: 'swing', label: 'Swing' },
  { id: 'deltaprofile', label: 'Delta Profile' },
]

export type Direction = 'call' | 'put' | 'none'

export interface Factor {
  name: string
  group: 'trend' | 'momentum' | 'mean-reversion' | 'volatility' | 'statistical' | 'patterns'
  value: number // raw value (display)
  vote: number // -2..+2
  weight: number
  note: string
}

export interface CompositeSignal {
  asset: string
  tf: Timeframe
  ts: number
  price: number
  score: number // -100..100
  direction: Direction
  confidence: number // 0..100
  factors: Factor[]
}

export interface IndicatorSnapshot {
  rsi: number
  stochK: number
  stochD: number
  macd: number
  macdSignal: number
  macdHist: number
  bbUpper: number
  bbMid: number
  bbLower: number
  bbPercentB: number
  bbWidth: number
  ema20: number
  ema50: number
  ema200: number
  sma20: number
  atr: number
  atrPct: number // ATR / price * 100
  adx: number
  plusDI: number
  minusDI: number
  cci: number
  williamsR: number
  mfi: number
  obv: number
  vwap: number
  roc: number
  supertrend: number
  supertrendDir: number
  tenkan: number
  kijun: number
  donchianUpper: number
  donchianLower: number
  keltnerUpper: number
  keltnerLower: number
}

export interface PatternHit {
  name: string
  direction: 'bullish' | 'bearish' | 'neutral'
  reliability: 1 | 2 | 3
  barsAgo: number
  note: string
}

export interface MarkovResult {
  states: string[]
  matrix: number[][] // transition probabilities
  counts: number[][]
  stationary: number[] // long-run distribution
  lastState: number
  nextStateProbs: number[]
  probUp: number // aggregate P(next move is up), incl. big up
  probDown: number
  probFlat: number
  expectedReturn: number // E[r_{t+1}] estimated from state means
  trendiness: number // P(up|up) + P(down|down) - P(up|down) - P(down|up), 0..1
  entropy: number // Shannon entropy of next-step distribution (0..1, normalized)
  regime: 'bull' | 'bear' | 'range' | 'chop'
  sampleSize: number
}

export interface MonteCarloResult {
  paths: number[][] // sample paths (20 x horizon)
  horizon: number
  nSims: number
  p5: number
  p25: number
  median: number
  p75: number
  p95: number
  probUp: number
  expectedReturn: number
  var95: number // value at risk (positive fraction of price)
  cvar95: number
  maxDrawdownExpected: number
}

export interface QuantStats {
  hurst: number
  hurstNote: string
  acf: number[] // autocorrelation lags 1..N of returns
  acfSignificance: number
  ewmaVol: number // per-candle vol
  garchVol: number
  annualizedVol: number
  zScore: number
  zScorePeriod: number
  linreg: { slope: number; r2: number; upper: number; mid: number; lower: number }
  dailyVol: number
  sharpe: number // per-candle annualized estimate
  skew: number
  kurtosis: number
}

export interface SRZone {
  price: number
  touches: number
  type: 'support' | 'resistance'
  strength: number // 0..1
}

// ---------- Kalman filter + Ornstein-Uhlenbeck mean reversion ----------

/** OLS fit of the discretized OU process (an AR(1)) over a rolling window. */
export interface OUParams {
  theta: number // long-run equilibrium level the process reverts to
  phi: number // per-bar persistence e^{-kappa}
  kappa: number // mean-reversion speed per bar
  sigmaEps: number // AR(1) innovation std (price units)
  sigmaEq: number // stationary std: sigma_eps / sqrt(1 - phi^2)
  halfLifeBars: number // ln(2)/kappa, capped at 9999 (JSON-safe)
  r2: number // AR(1) regression fit quality
  tStat: number // significance of reversion: (1 - b)/se(b)
  sample: number // pairs used in the fit
}

/** Live OU state for one bar (cheap path used by the screener). */
export interface OULive extends OUParams {
  z: number // (price - theta) / sigma_eq
  meanReverting: boolean
  state: 'stretched-below' | 'stretched-above' | 'neutral'
  signal: 'call' | 'put' | 'none'
  score: number
  note: string
}

/** Per-bar OU + Kalman series, full-length and NaN before warmup. */
export interface OUSeries {
  filtered: number[] // Kalman fair-value estimate of the latent level
  theta: number[] // rolling OU equilibrium
  upper: number[] // theta + zMult * sigma_eq
  lower: number[] // theta - zMult * sigma_eq
  z: number[] // stretch of price from theta in stationary sigmas
  innovationZ: number[] // standardized Kalman innovations
}

/** Full model output: live state + filter series for the UI. */
export interface KalmanOUResult extends OULive {
  window: number
  zMult: number
  innovationZ: number // last standardized Kalman innovation
  zSeries: (number | null)[] // stretch history (last 240 bars)
}

export interface AnalysisResult {
  asset: string
  tf: Timeframe
  ts: number
  price: number
  changePct: number // vs 24 candles ago
  indicators: IndicatorSnapshot
  indicatorSeries: {
    ema20: { time: number; value: number }[]
    ema50: { time: number; value: number }[]
    ema200: { time: number; value: number }[]
    bbUpper: { time: number; value: number }[]
    bbLower: { time: number; value: number }[]
    supertrend: { time: number; value: number; dir: number }[]
    vwap: { time: number; value: number }[]
  }
  /** Number of indicators available in the full registry (UI display). */
  registrySize?: number
  patterns: PatternHit[]
  markov: MarkovResult
  montecarlo: MonteCarloResult
  quant: QuantStats
  kalman: KalmanOUResult
  srZones: SRZone[]
  signal: CompositeSignal
}

// ---------- Strategies ----------

export interface StrategyParam {
  key: string
  label: string
  type: 'number' | 'select' | 'text'
  min?: number
  max?: number
  step?: number
  options?: { value: string; label: string }[]
  default: number | string
}

export interface StrategyEval {
  direction: Direction
  score: number // -100..100
  notes: string
  /** Edge phase vs the previous CLOSED bar (edge.ts): 'entered' = the
   * condition just became true, 'held' = already true on the prior bar
   * (stale), 'flip' = prior bar pointed the opposite way. Absent when
   * direction is 'none'. Consumers that must only act on fresh conditions
   * (bots, the auto-trader) gate on phase !== 'held'. */
  phase?: 'entered' | 'held' | 'flip'
  /** Consecutive closed bars the condition has held (1 = just entered),
   * capped at 20+ - the honest age of a level read. */
  ageBars?: number
  /** Epoch seconds (candle-open time) of the last CLOSED bar that fed this
   * eval - the freshness anchor: consumers compute staleness against this,
   * never against when the eval happened to run. */
  barTs?: number
}

/** Optional evaluation context some strategies need beyond candles - currently
 * just the asset id, so tick-driven builtins (OTC velocity footprint) can read
 * that instrument's micro-tick buffer. Callers that don't know the asset (or
 * legacy call sites) simply omit it; a tick-driven strategy then honestly
 * stands aside instead of fabricating data. */
export interface StrategyHints {
  asset?: string
  /** Timeframe of the `candles` series - lets strategies read per-asset:tf
   * state the rest of the kernel keeps (the oracle-fusion strategy reads the
   * next-candle honesty loop's calibration record for exactly this pair+tf).
   * Optional: callers that don't know it omit it, and strategies must treat
   * a missing tf as "no such state available", never guess one. */
  tf?: string
  /** For a lead-lag-style strategy only: the GROUP LEADER's candles,
   * aligned bar-for-bar with the `candles` the strategy is otherwise being
   * evaluated on (same slice length/position - index i in both arrays is
   * "as of the same point in the backtest"). Absent for every other
   * strategy, and absent here too if the asset being tested isn't a known
   * lead-lag follower or the leader's own history couldn't be fetched - a
   * leader-dependent strategy must stand aside honestly rather than guess
   * when this is missing, the same way tick-driven builtins stand aside
   * without `asset`. */
  leaderCandles?: Candle[]
  /** For the triangulation-arb strategy only: a SECOND auxiliary series,
   * same bar-for-bar alignment rule as leaderCandles. Triangulation needs
   * two extra legs (A/B and B/C) to chain into a synthetic cross alongside
   * the asset's own candles (the actual cross, A/C) - leaderCandles carries
   * leg A/B, this carries leg B/C. Absent whenever the asset isn't the
   * cross side of a known FX triangle, or either leg's history couldn't be
   * fetched - the strategy stands aside honestly rather than guess. */
  leaderCandles2?: Candle[]
  /** For a custom/ensemble spec only: per-builtin-strategy aux series, keyed
   * by builtin strategy id, for a 'builtin' signal (strategies/custom.ts)
   * nested inside the spec that itself needs leaderCandles/leaderCandles2 -
   * lead-lag-echo and cointegration-pairs need their group leader, and
   * triangulation-arb needs its two FX triangle legs. The leaderCandles/
   * leaderCandles2 above only cover the case where the TOP-LEVEL strategy
   * being evaluated is one of those three directly; this covers the same
   * lookup one level down, per nested member. */
  auxByStrategy?: Record<string, { leaderCandles?: Candle[]; leaderCandles2?: Candle[] }>
}

export interface StrategyDef {
  id: string
  name: string
  description: string
  params: StrategyParam[]
  evaluate: (candles: Candle[], params: Record<string, number | string>, hints?: StrategyHints) => StrategyEval
}

export interface BacktestTrade {
  ts: number
  side: Side
  entry: number
  exit: number
  amount: number
  pnl: number
  status: 'won' | 'lost' | 'push' // Task 58: pushes are their own neutral outcome, never wins
  /** unix seconds the order would have been placed (the close of the signal bar); ts is the settlement time */
  entryTs?: number
}

export interface BacktestResult {
  strategy: string
  asset: string
  tf: Timeframe
  mode: 'binary' | 'spot'
  params: Record<string, number | string>
  candlesTested: number
  trades: BacktestTrade[]
  equityCurve: { time: number; value: number }[]
  metrics: {
    totalTrades: number
    wins: number
    losses: number
    winRate: number
    netPnl: number
    profitFactor: number
    maxDrawdown: number
    maxDrawdownPct: number
    sharpe: number
    expectancy: number
    finalEquity: number
    startEquity: number
    /** Same metrics, split by which side the trade actually was (trade.side) -
     * a strategy's blended win rate can hide a lopsided strategy that's
     * genuinely good on CALLs and a coin-flip (or worse) on PUTs, which
     * matters a lot once that strategy gets combined with others in a
     * directional AI Lab group (see custom.ts's GroupSignal/BuiltinSignal) -
     * you want to know which side it's actually trustworthy on BEFORE
     * assigning it a dir there, not find out after. Either side can be 0
     * trades (winRate 0) if the strategy never fired that way over the
     * tested window. */
    byDirection: {
      call: { trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
      put: { trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
    }
  }
  // Set only when a compounding stakePlan was replayed: how many times
  // stopOnLoss ended a cycle and the backtest auto-reseeded at base to keep
  // walking the rest of the history (a live bot would instead stand down
  // for bot_restart - see backtest.ts's compound-cycle loop).
  compoundCycles?: number
  /** present when the run took a day/time/session filter or asked for the time split: when this strategy wins/loses (by entry hour, weekday, session) */
  timeStats?: import('./strategies/timeslice').TimeStats
  /** echo of the filter the run applied, with how many signals it skipped */
  timeFilter?: import('./strategies/timeslice').TimeFilter & { skipped: number }
  regimeFilter?: { wants: ('up' | 'down' | 'range' | 'reverse')[]; skipped: number }
}

// ---------- Indicator registry ----------

export type IndicatorCategory =
  | 'overlap'
  | 'momentum'
  | 'volume'
  | 'volatility'
  | 'trend'
  | 'cycle'
  | 'statistic'
  | 'patterns'
  | 'structural'

export interface IndicatorParamDef {
  key: string
  label: string
  type: 'number'
  min: number
  max: number
  step?: number
  default: number
}

export interface IndicatorLine {
  key: string
  color: string
  style?: 'solid' | 'dashed' | 'dotted' | 'dots' // 'dots' = point-markers only, no connecting line (Parabolic SAR)
  width?: 1 | 2
  values: number[]
}

/** Chart marker pinned to a bar (fractal arrows, swing labels). Rendered by the
 *  markers plugin on the price series: aboveBar/belowBar relative to the candle. */
export interface IndicatorMarker {
  time: number // epoch seconds - must match a candle open time
  position: 'aboveBar' | 'belowBar'
  shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square'
  color: string
  text?: string
  size?: number
}

export interface IndicatorDraw { kind: 'line' | 'hline' | 'zone' | 'label' | 'marker' | 'column'; p1?: number; t1?: number; p2?: number; t2?: number; top?: number; bottom?: number; text?: string; color?: string; style?: string }

export interface IndicatorOutput {
  lines: IndicatorLine[]
  /** bar markers instead of / besides lines (Williams fractal arrows) */
  markers?: IndicatorMarker[]
  /** optional histogram series (MACD hist, CMF...) */
  hist?: { values: number[]; color: 'updown' | string }
  /** horizontal reference levels (RSI 30/70 ...) */
  levels?: number[]
  /** signed +/- bands for oscillators */
  bands?: [number, number]
  /** fill area between two line indices (Bollinger, Keltner, Donchian) */
  fillBetween?: [number, number]
  /** background shading on bars where `on[i]` is true (MSL plot.zone) */
  zones?: { color: string; on: boolean[] }[]
  /** free-form objects from the script's draw.* calls (last bar's evaluation): lines, zones, labels, markers - time/price resolved */
  draws?: IndicatorDraw[]
  note?: string
}

export interface IndicatorDef {
  id: string
  name: string
  category: IndicatorCategory
  pane: 'overlay' | 'sub'
  params: IndicatorParamDef[]
  description: string
  compute: (candles: Candle[], params: Record<string, number>) => IndicatorOutput
}

export interface IndicatorSeriesResponse {
  id: string
  name: string
  category: IndicatorCategory
  pane: 'overlay' | 'sub'
  params: Record<string, number>
  time: number[]
  lines: { key: string; color: string; style?: string; width?: number; values: (number | null)[] }[]
  markers?: IndicatorMarker[]
  hist?: { values: (number | null)[]; color: string }[]
  levels?: number[]
  bands?: [number, number]
  fillBetween?: [number, number]
  zones?: { color: string; on: boolean[] }[]
  draws?: IndicatorDraw[]
  barSec?: number
}

// ---------- Chart patterns ----------

export interface ChartPatternHit {
  name: string
  direction: 'bullish' | 'bearish' | 'neutral'
  startIndex: number
  endIndex: number
  confidence: number // 0..1
  note: string
}

// ---------- Events ----------

export interface BusEvents {
  tick: { asset: string; price: number; ts: number }
  candle: { asset: string; tf: Timeframe; candle: Candle; closed: boolean }
  signal: { asset: string; tf: Timeframe; signal: CompositeSignal }
  positionOpened: { position: Position }
  positionClosed: { position: Position }
  account: { account: AccountState }
  alert: { level: 'info' | 'warn' | 'danger' | 'success'; message: string; ts: number }
  broadcast: { event: string; payload: unknown }
}
