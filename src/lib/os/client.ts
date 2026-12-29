'use client'

// IQAIR//OS - client runtime: REST client + socket feed + shared types
import { useEffect, useRef } from 'react'
import { io, type Socket } from 'socket.io-client'

export type Timeframe = '5s' | '15s' | '30s' | '1m' | '2m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d'
export const TIMEFRAMES: Timeframe[] = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']
// Mirrors trading-core's types.ts TIMEFRAME_SECONDS - needed client-side to
// turn a lab spec's `horizon` (bars-ahead the learner validated against) into
// an actual expiry duration when deploying it as a bot.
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

export type TradeKind = 'binary' | 'turbo' | 'blitz' | 'digital' | 'cfd'
export const TRADE_KINDS: TradeKind[] = ['binary', 'turbo', 'blitz', 'digital', 'cfd']
export const KIND_LABEL: Record<TradeKind, string> = { binary: 'Binary', turbo: 'Turbo', blitz: 'Blitz', digital: 'Digital', cfd: 'CFD' }
// Blitz expiries are sub-minute (IQ Option's own picker is seconds-based, not
// minutes) - this is a best-effort set reverse-engineered from a single
// captured trade (option_type_id 12, expiration_size in seconds). Confirm
// against IQ Option's own blitz expiry dropdown before relying on the full
// list; start with the smallest stake if you add/remove values here.
// 2-15 minutes added 29 Dec 2026 from the owner's IQ screen (offered on the currency indices, among others).
export const BLITZ_EXPIRY_SECONDS: number[] = [5, 10, 15, 20, 30, 60, 120, 180, 300, 600, 900]
export const fmtBlitz = (s: number): string => (s >= 60 ? `${s / 60}m` : `${s}s`)
// Mirrors trading-core's types.ts BINARY_EXPIRY_MINUTES - every duration IQ
// Option's real binary-option broker call actually accepts (wider than the
// original 1/5m-only assumption). Used both by the manual ticket's expiry
// chip picker and the bot engine's expiry field.
export const BINARY_EXPIRY_MINUTES: number[] = [1, 2, 3, 4, 5, 15, 30, 45, 60, 120]
export function fmtExpiryMinutes(m: number): string {
  return m >= 60 ? `${m / 60}h` : `${m}m`
}

export type ChartType =
  | 'candles' | 'hollow' | 'heikin' | 'bars' | 'line' | 'area' | 'baseline' | 'columns'
  | 'renko' | 'pointfigure'
  // Task 63 chart-type engines (kernel routes: /rangebars /volumebars
  // /footprint /tpo /ticks /iv_hv - engines of record in trading-core)
  | 'rangebars' | 'volumebars' | 'footprint' | 'tpo' | 'tickchart' | 'ivhv'
  // OTC micro-tick velocity footprint (kernel route /otc_footprint)
  | 'otcfootprint'
  // MSL custom chart types (kernel /msl_chart_types): the script builds each bar with plot.candle(); id 'mslc_<slug>'
  | `mslc_${string}`
  // Tick footprint chart type - measured print cluster ladder on the price
  // chart canvas (kernel route /tick_footprint, same engine the Tick
  // Footprint dock tab renders, analytics/tickdesk.ts's computeTickFootprint)
  | 'tickfootprint'
  // Footprint-completion sweep, item 1 ("frontend chart rendering for the
  // 5 analytics-only chart types"): Line Break and Kagi render as
  // pseudo-candles client-side, same INCREMENTAL-rebuild pattern as
  // renko/pointfigure/rangebars/volumebars above (see ChartPanel.tsx's
  // lineBreakChart()/kagiChart()) - mirroring
  // mini-services/trading-core/src/analytics/{linebreak,kagi}.ts's own
  // math, not re-deriving it.
  | 'linebreak' | 'kagi'
  // Meta-Trader-bug-fix sweep follow-up: the 3 remaining analytics-only
  // chart types, each rendered with its own UI shape rather than forced
  // into the pseudo-candle pattern above:
  //  - 'volumeprofile'/'deltaprofile': an opaque canvas overlay (same
  //    pattern as 'footprint'/'tpo'/'otcfootprint'/'tickfootprint' already
  //    use) drawing a horizontal histogram over the visible price range,
  //    client-side mirrors of analytics/{volumeprofile,deltaprofile}.ts's
  //    exact range-overlap/CLV math.
  //  - 'swing': NOT its own series - renders as plain candles (see
  //    ChartPanel.tsx's series-creation dispatch) with a point-overlay of
  //    confirmed swing-high/swing-low markers on top, mirroring
  //    analytics/swing.ts's fractal-pivot logic client-side.
  | 'volumeprofile' | 'deltaprofile' | 'swing'
  // Frontend-for-the-4-new-engines sweep: Effort Bricks and MRC render as
  // pseudo-candles client-side (ChartPanel.tsx's effortBricksChart()/
  // mrcChart()), mirroring analytics/{effortbricks,mrc}.ts's own math -
  // same pattern as linebreak/kagi above, not re-deriving new UI shapes.
  | 'effort' | 'mrc'
  // Anchor Difference: candles measured from the close of the last completed 1h/4h/1d... period (lib/os/anchordiff.ts)
  | 'anchorDiff'
  // Historical Outcome Memory: NOT a bar series - a current-state k-NN
  // read (/outcome_memory) rendered as plain candles + a marker overlay at
  // the matched historical times + a small readout panel (see
  // ChartPanel.tsx), same "not its own series" treatment 'swing' gets.
  | 'outcomeMemory'
  // Pulse-Vector bars: opaque canvas overlay (/pulse_bars, live-tick only -
  // same pattern as 'otcfootprint'/'tickfootprint' above) drawing vector
  // length/node thickness/color-heat-map per fixed micro-interval.
  | 'pulse'
  // "Build all these end to end" follow-up sweep (3 of the 6 proposed chart
  // hypotheses were genuinely buildable from real tick/candle data this
  // platform has - the other 2, Option Dynamics and Options Pressure &
  // Response, need a real options chain/Greeks/NBBO feed IQ Option's binary
  // contracts don't expose, and a 3rd, Micro-Footprint Ladder, is already
  // built as 'otcfootprint'/'tickfootprint' above):
  //  - 'spring'/'echo': plain candles + native LineSeries overlays (same
  //    pane-line pattern 'ivhv' uses, just in pane 0) computed client-side,
  //    mirroring analytics/{liquidityspring,volatilityecho}.ts's own math -
  //    not a canvas, since lightweight-charts' own price-scale-synced lines
  //    are the right tool for a baseline+band overlay.
  //  - 'expiryRadar': a genuinely new radial/clock visual with no backend
  //    analytics engine behind it at all - it's a re-presentation of price
  //    vs. time-to-expiry, not a new tradeable signal, so it carries no MSL
  //    namespace and isn't a MetaConditionSource.
  | 'spring' | 'echo' | 'expiryRadar'
  // Expiry Probability Surface: a heatmap (/expiry_surface, 1m-native) -
  // one column per historical bar, one row per expiry rung, color = the
  // Next-Expiry Oracle's own raw walk-forward pUp at that moment. Overlays
  // the REAL calibrated live read (/next_expiry) as a distinct highlighted
  // column. No MSL namespace - nothing new to query beyond what the
  // 'nextExpiry'/'nextExpiryBest' verdict sources already expose; this is
  // a visualization of an existing engine's history, not a new primitive.
  | 'expirySurface'
  // Time-Anchored Kagi Overlay: the user's own pitch for a chart that
  // "knows trending/ranging/choppy" - built as a DISTINCT chart type from
  // 'kagi' above rather than a toggle on it, because the two render modes
  // are genuinely different series setups (kagi.ts/kagiMethod's own
  // dynamic-ATR reversal sizing and kagi.ts's new regime classifier are
  // reused unchanged either way - nothing new to compute there). 'kagi'
  // REPLACES the candle view with pseudo-candles (ChartPanel.tsx's
  // kagiChart()); 'kagiOverlay' keeps the REAL CandlestickSeries visible
  // (dimmed) and draws the Kagi line as a ribbon locked to the real time
  // axis on a transparent canvas on top - see ChartPanel.tsx's
  // computeKagiOverlayPath()/the kagiOverlay canvas effect for the
  // per-candle running-extreme walk (continuous, unlike kagiChart()'s
  // one-point-per-leg emission) and the tick-velocity glow, which reuses
  // Pulse-Vector's already-computed velocity/acceleration (pulse_bars) -
  // flat/no-glow, honestly, whenever no live tick buffer is available.
  | 'kagiOverlay'
export const CHART_TYPES: { id: ChartType; label: string }[] = [
  { id: 'candles', label: 'Candles' },
  { id: 'hollow', label: 'Hollow' },
  { id: 'heikin', label: 'Heikin Ashi' },
  { id: 'bars', label: 'Bars' },
  { id: 'line', label: 'Line' },
  { id: 'area', label: 'Area' },
  { id: 'baseline', label: 'Baseline' },
  { id: 'columns', label: 'Columns' },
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
  { id: 'linebreak', label: 'Line Break' },
  { id: 'kagi', label: 'Kagi' },
  { id: 'kagiOverlay', label: 'Kagi Overlay' },
  { id: 'volumeprofile', label: 'Volume Profile' },
  { id: 'deltaprofile', label: 'Delta Profile' },
  { id: 'swing', label: 'Swing' },
  { id: 'effort', label: 'Effort Bricks' },
  { id: 'anchorDiff', label: 'Anchor Difference' },
  { id: 'mrc', label: 'Market Response' },
  { id: 'outcomeMemory', label: 'Outcome Memory' },
  { id: 'pulse', label: 'Pulse-Vector' },
  { id: 'spring', label: 'Liquidity Spring' },
  { id: 'echo', label: 'Volatility Echo' },
  { id: 'expiryRadar', label: 'Expiry Radar' },
  { id: 'expirySurface', label: 'Expiry Probability Surface' },
]

// kernel route payloads for the Task 63 chart fetches (ChartPanel)
export interface TickBarRow { time: number; endTime: number; open: number; high: number; low: number; close: number; ticks: number }
export interface TicksResponse { ok: boolean; dataSource: 'tick' | 'candle'; per: number; note: string; bars: TickBarRow[] }

// candlestick pattern detection on the TICK chart (/tick_patterns,
// analytics/tickpatterns.ts) - same detectPatterns() library every other
// pattern surface (Pattern Bias, ADX+Pattern, Candle Math) uses, run
// against tick-bars (tickBars()'s own N-tick aggregation) instead of
// time-candles, so a formation that forms and resolves inside a single
// time-candle still gets caught.
export interface TickPatternHit {
  name: string
  direction: 'bullish' | 'bearish' | 'neutral'
  reliability: 1 | 2 | 3
  barsAgo: number
  note: string
  /** the anchor tick-bar's own close time - lines the hit up against the
   * tick chart's own x-axis, which doesn't share a grid with time candles */
  time: number
  /** ticks aggregated into the anchor bar (== `per` except a half-formed trailing bar) */
  ticks: number
}
export interface TickPatternsResponse {
  ok: boolean
  asset: string
  feed: string
  dataSource: 'tick' | 'candle'
  per: number
  perRule: string
  barCount: number
  lookback: number
  hits: TickPatternHit[]
  note: string
  error?: string
}

export async function getTickPatterns(asset: string, opts?: { per?: number; lookback?: number }): Promise<TickPatternsResponse> {
  return osGet<TickPatternsResponse>('/tick_patterns', { asset, per: opts?.per, lookback: opts?.lookback })
}
export interface IvHvResponse {
  ok: boolean
  hv: { time: number; hv: number }[]
  hvNow: number
  annualization: string
  iv: { time: number; payout: number; breakevenPct: number }[]
  ivSource: 'observed' | 'current' | 'none'
  ivRule: string
  realizedUpProbPct: number
}

export type AssetCategory = 'forex' | 'crypto' | 'commodity' | 'stock' | 'index'
export const CATEGORIES: { id: 'all' | 'otc' | AssetCategory; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'forex', label: 'Forex' },
  { id: 'otc', label: 'OTC' },
  { id: 'crypto', label: 'Crypto' },
  { id: 'commodity', label: 'Comm.' },
  { id: 'stock', label: 'Stocks' },
  { id: 'index', label: 'Indices' },
]

export interface Candle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface AssetRow {
  ticker: string
  name: string
  category: AssetCategory
  otc?: boolean
  price: number
  /** real broker payout (0-1) for binary; null = not reported (IQ margin CFDs/stocks, unknown) */
  payout: number | null
  turboPayout?: number | null
  digitalPayout?: number | null
  leverage?: number
  schedule?: '24/7' | '24/5' | 'market'
  open: boolean
  iq?: boolean // tradeable on the connected IQ account right now
  iqairName?: string
}

export interface InstrumentStats {
  total: number
  forex: number
  otc: number
  crypto: number
  commodities: number
  stocks: number
  indices: number
}

// ---------- Indicator registry types ----------

export interface IndicatorParamDef {
  key: string
  label: string
  type: 'number'
  min: number
  max: number
  step?: number
  default: number
}

export interface RegistryEntry {
  id: string
  name: string
  category: 'overlap' | 'momentum' | 'volume' | 'volatility' | 'trend' | 'cycle' | 'statistic' | 'patterns' | 'structural'
  pane: 'overlay' | 'sub'
  params: IndicatorParamDef[]
  description: string
}

export interface IndicatorSeries {
  id: string
  name: string
  category: string
  pane: 'overlay' | 'sub'
  params: Record<string, number>
  time: number[]
  lines: { key: string; color: string; style?: string; width?: number; values: (number | null)[] }[]
  markers?: {
    time: number
    position: 'aboveBar' | 'belowBar'
    shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square'
    color: string
    text?: string
    size?: number
  }[]
  hist?: { values: (number | null)[]; color: string }
  levels?: number[]
  bands?: [number, number]
  fillBetween?: [number, number]
  /** background shading (MSL plot.zone): bar i is shaded when on[i] */
  zones?: { color: string; on: boolean[] }[]
  /** free-form draw.* objects of a custom MSL indicator (time/price resolved) */
  draws?: { kind: 'line' | 'hline' | 'zone' | 'label' | 'marker' | 'column'; p1?: number; t1?: number; p2?: number; t2?: number; top?: number; bottom?: number; text?: string; color?: string; style?: string }[]
  barSec?: number
  note?: string
}

export interface ChartPatternHit {
  name: string
  direction: 'bullish' | 'bearish' | 'neutral'
  startIndex: number
  endIndex: number
  confidence: number
  note: string
}

export interface Factor {
  name: string
  group: string
  value: number
  vote: number
  weight: number
  note: string
}

// ---------- order flow (approximation - see trading-core/src/analytics/orderflow.ts) ----------
// ---------- Smart Money Concepts / ICT structure (trading-core/src/analytics/smc.ts) ----------
// FVG/IFVG/Order Block/Breaker Block/Liquidity Sweep/BOS/CHoCH/OTE/KRM/
// Supply & Demand/Support & Resistance/Breakout/CRT/Power of 3/Silver Bullet
// on the chart's own asset+tf. Detection-only for now - see smc.ts's module
// header: NOT wired into the Next-Candle Oracle's fusion yet, built so it
// can be once it's measured against real resolved outcomes. Two of these
// (KRM, Silver Bullet) are explicitly-flagged interpretations/approximations
// - see the per-signal note text and smc.ts's header comment.

export type SmcDirection = 'bullish' | 'bearish'

export type SmcKind =
  | 'FVG'
  | 'IFVG'
  | 'ORDER_BLOCK'
  | 'BREAKER_BLOCK'
  | 'LIQUIDITY_SWEEP'
  | 'BOS'
  | 'CHOCH'
  | 'OTE'
  | 'KRM'
  | 'SUPPLY_DEMAND'
  | 'SUPPORT_RESISTANCE'
  | 'BREAKOUT'
  | 'CRT'
  | 'POWER_OF_3'
  | 'SILVER_BULLET'
  | 'EQH_EQL'
  | 'REJECTION_BLOCK'
  | 'INDUCEMENT'

export interface SmcSignal {
  kind: SmcKind
  direction: SmcDirection
  top?: number
  bottom?: number
  level?: number
  index: number
  barsAgo: number
  active: boolean
  touches?: number
  note: string
}

export interface SmcScanResult {
  price: number
  ts: number
  trend: SmcDirection | 'range'
  signals: SmcSignal[]
  summary: { direction: 'call' | 'put' | 'none'; confidence: number; bullish: number; bearish: number }
}

export interface SmcScanResponse {
  ok: true
  asset: string
  tf: Timeframe
  result: SmcScanResult | null
  ts: number
  scanMs: number
  /** true = this is an OTC synthetic pair (ticker ends -OTC). */
  otc: boolean
}

export async function getSmcScan(asset: string, tf: Timeframe): Promise<SmcScanResponse> {
  return osGet<SmcScanResponse>('/smc_scan', { asset, tf })
}

// ---------- Explainer (mini-services/trading-core/src/plugins/explainer.ts) ----------
// One pair + timeframe, five readers (SMC, candle pattern, MRC, swing,
// technical), each as a verdict with plain-language reasons, plus an
// agreement count and the candles/swings for the small swing chart.

export type ExplainerLean = 'call' | 'put' | 'none'
export type ExplainerPanelId = 'smc' | 'candle' | 'mrc' | 'swing' | 'technical'

export interface ExplainerPanel {
  id: ExplainerPanelId
  title: string
  /** false = this reader could not read (warming up / too few bars) */
  ok: boolean
  lean: ExplainerLean
  /** the engine's own 0-100 strength; null where it has none */
  strength: number | null
  headline: string
  reasons: string[]
}

export interface ExplainerSummary {
  call: number
  put: number
  flat: number
  unavailable: number
  readable: number
  lean: ExplainerLean
  grade: 'aligned' | 'leaning' | 'mixed' | 'flat' | 'none'
  headline: string
  note: string
}

export interface ExplainerChart {
  candles: { time: number; open: number; high: number; low: number; close: number }[]
  swings: { time: number; price: number; kind: 'high' | 'low' }[]
  structure: 'hh-hl' | 'lh-ll' | 'none'
  direction: 1 | -1 | 0
  lookback: number
}

export interface ExplainerEffortBrick {
  time: number
  open: number
  close: number
  dir: 1 | -1
  effortRatio: number | null
  confirmed: boolean
}

export interface ExplainerEffort {
  ok: boolean
  lean: ExplainerLean
  strength: number | null
  headline: string
  reasons: string[]
  brickSize: number
  brickRule: string
  effortSource: 'volume' | 'none'
  trend: 'up' | 'down' | 'none'
  streak: number
  confirmedRatio: number
  regime: 'trending' | 'ranging' | 'choppy' | 'none'
  lookback: number
  bricks: ExplainerEffortBrick[]
}

export interface ExplainerRead {
  ok: true
  asset: string
  tf: Timeframe
  ts: number
  price: number
  bars: number
  panels: ExplainerPanel[]
  summary: ExplainerSummary
  chart: ExplainerChart
  /** Effort Renko chart + its own reading (outside the five-panel agreement count) */
  effort: ExplainerEffort
}

export type RegimeKind = 'trend-up' | 'trend-down' | 'ranging' | 'noise'

export interface RegimeBoardRow {
  asset: string
  name: string
  category: string
  otc: boolean
  regime: RegimeKind
  score: number
  er: number
  adx: number
  plusDI: number
  minusDI: number
  tStat: number
  r2: number
  rangePct: number
  rangeAtr: number
  crossings: number
  touchesTop: number
  touchesBottom: number
  position: number
  flipRate: number
  price: number
  windowHigh: number
  windowLow: number
  reason: string
}

export interface RegimeBoard {
  ok: true
  tf: Timeframe
  scannedTs: number
  universe: number
  classified: number
  noData: number
  window: number
  counts: Record<RegimeKind, number>
  up: RegimeBoardRow[]
  down: RegimeBoardRow[]
  ranging: RegimeBoardRow[]
  noise: RegimeBoardRow[]
}

export type SignalAction = 'buy' | 'sell' | 'wait'

export interface SignalEvidence {
  id: string
  title: string
  ok: boolean
  lean: ExplainerLean
  strength: number | null
  headline: string
}

export interface SignalCheck {
  label: string
  state: 'pass' | 'fail' | 'na'
  note: string
}

export interface SignalExpiry {
  bars: number
  minutes: number
  label: string
  basis: string
  rates: { bars: number; rate: number; n: number }[]
}

export interface SignalResult {
  action: SignalAction
  needle: number
  rawNeedle: number
  strength: number
  regime: RegimeKind | 'unreadable'
  setup: string
  headline: string
  reasons: string[]
  checks: SignalCheck[]
  readers: { call: number; put: number; flat: number; unreadable: number }
  evidence: SignalEvidence[]
  expiry: SignalExpiry | null
  note: string
}

export interface SignalRead {
  ok: true
  asset: string
  tf: Timeframe
  ts: number
  price: number
  signal: SignalResult
}

export interface SignalCandidate {
  asset: string
  action: SignalAction
  needle: number
  strength: number
  regime: SignalResult['regime']
  setup: string
  expiryLabel: string | null
}

export interface SignalGlobalRow {
  asset: string
  otc: boolean
  ok: boolean
  error?: string
  action: 'buy' | 'sell' | 'wait'
  needle: number
  strength: number
  regime: string
  setup: string
  expiryLabel: string | null
  price: number
  ts: number
}
export interface SignalGlobal {
  ok: true
  tf: Timeframe
  ts: number
  universe: number
  scanned: number
  buys: number
  sells: number
  waits: number
  warming: number
  rows: SignalGlobalRow[]
}

export interface SignalBest {
  ok: true
  tf: Timeframe
  ts: number
  evaluated: number
  pick: SignalRead | null
  pickIsWait: boolean
  keptCurrent: boolean
  leaderboard: SignalCandidate[]
}

export interface DayLevel {
  id: string
  label: string
  price: number
  side: 'above' | 'below'
  distanceAtr: number
  swept: boolean
  rejectedBar: number | null
  from: string
}
export interface DayLevelsResponse {
  ok: boolean
  error?: string
  reason?: string
  asset?: string
  tf?: string
  price?: number
  atr?: number
  levels?: DayLevel[]
  nearestAbove?: DayLevel | null
  nearestBelow?: DayLevel | null
  note?: string
}

export interface FastLevelsResponse {
  trends?: { kind: 'support' | 'resistance'; touches: number; t0: number; p0: number; t1: number; p1: number }[]
  zones?: { kind: 'demand' | 'supply'; top: number; bottom: number; tests: number; strength: number }[]
  ok: boolean
  reason?: string
  error?: string
  price?: number
  atr?: number
  fastBars?: number
  snr: { price: number; touches: number; strength: number; side: 'support' | 'resistance' }[]
  fib: { price: number; ratio: number; leg: number; side: 'support' | 'resistance'; confluence: number }[]
}
/** Many S/R levels + Fibonacci legs mapped on the fast chart (default 5s), in the trading chart's ATR. */
export async function getFastLevels(asset: string, tf: string, fast: string = '5s'): Promise<FastLevelsResponse> {
  return osGet('/fast_levels', { asset, tf, fast })
}

export interface ExpectedMoveParams { window: number; mode: 'rms' | 'std' | 'ewma' | 'parkinson'; hurst: number; bars: number; ks: string }
export const EM_DEFAULT_PARAMS: ExpectedMoveParams = { window: 100, mode: 'rms', hurst: 0.5, bars: 20, ks: '1,2' }
export interface ExpectedMoveResponse {
  ok: boolean; asset: string; tf: string; bars: number; price: number; sd: number; atr: number; spacing: number; ks: number[]; error?: string
  params?: { window: number; mode: string; hurst: number }
  points: { time: number; step: number; upper: number[]; lower: number[] }[]
}
/** Expected-move cone: the range realized volatility implies over the next `bars` bars (no options chain on IQ Option, so not option-implied). Window, estimator and hurst are tunable. */
export async function getExpectedMove(asset: string, tf: string, p: ExpectedMoveParams = EM_DEFAULT_PARAMS): Promise<ExpectedMoveResponse> {
  return osGet('/expected_move', { asset, tf, bars: String(p.bars), k: p.ks, window: String(p.window), mode: p.mode, hurst: String(p.hurst) })
}

export interface MslDrawObj { kind: 'line' | 'hline' | 'zone' | 'label' | 'marker' | 'column'; p1?: number; t1?: number; p2?: number; t2?: number; top?: number; bottom?: number; text?: string; color?: string; style?: string }
export interface MslDrawResponse { ok: boolean; error?: string; draws: MslDrawObj[]; trades?: number; lastTime?: number; barSec?: number }
/** Run an MSL script bar by bar over recent candles and return the chart overlays it drew (draw.line / hline / zone / column / label / marker). */
export async function runMslDraw(script: string, asset: string, tf: string): Promise<MslDrawResponse> {
  return osPost('/msl_draw', { script, asset, tf })
}

/** Previous day / week highs & lows, today's range and the latest Asia / London / New York session ranges. */
export async function getDayLevels(asset: string, tf: string = '5m'): Promise<DayLevelsResponse> {
  return osGet('/levels', { asset, tf })
}

export async function getSignal(asset: string, tf: Timeframe): Promise<SignalRead | { ok: false; error: string }> {
  return osGet('/signal', { asset, tf })
}

export async function getSignalBest(tf: Timeframe, opts?: { current?: string; refresh?: boolean }): Promise<SignalBest | { ok: false; error: string }> {
  return osGet('/signal_best', { tf, current: opts?.current, refresh: opts?.refresh ? 1 : undefined })
}

export async function getSignalGlobal(tf: Timeframe, opts?: { scope?: 'all' | 'real' | 'otc'; limit?: number; refresh?: boolean }): Promise<SignalGlobal | { ok: false; error: string }> {
  return osGet('/signal_global', { tf, scope: opts?.scope, limit: opts?.limit, refresh: opts?.refresh ? 1 : undefined })
}

export async function getRegimeScan(tf: Timeframe, opts?: { category?: string; refresh?: boolean }): Promise<RegimeBoard | { ok: false; error: string }> {
  return osGet('/regime_scan', { tf, category: opts?.category, refresh: opts?.refresh ? 1 : undefined })
}

// ---- Script panels (kernel plugins/scriptpanel.ts): dock panels built from MSL `panel.*` scripts ----
export type PanelFmt = 'num' | 'int' | 'pct' | 'signed' | 'text' | 'badge' | 'bar' | 'dir' | 'spark' | 'button'
export type PanelSource = 'current' | 'open' | 'best' | 'list'
export interface ScriptPanelSpec {
  id: string
  name: string
  script: string
  tf: Timeframe
  source: PanelSource
  category: string
  limit: number
  pairs: string[]
  includeOtc: boolean
  inputs: Record<string, number | boolean | string>
  refreshSec: number
  tab: boolean
  updatedAt: number
}
/** a safe panel button action (navigation / clipboard / re-run / set one of the script's inputs) - nothing that touches money, orders or trader config */
export interface PanelAction { do: 'load' | 'tab' | 'copy' | 'refresh' | 'set'; a?: string; b?: string | number }
export interface PanelBtn { text: string; act: PanelAction; color?: string }
export interface PanelCell { label: string; value: number | string | number[]; fmt: PanelFmt; color?: string; btns?: PanelBtn[] }
export interface PanelRow { asset: string; name: string; dir: 'call' | 'put' | 'none'; conf: number; cells: Record<string, PanelCell>; detail: string[]; sort: number | null }
export interface PanelGroup { name: string; color?: string; sub?: string; columns: { label: string; fmt: PanelFmt }[]; rows: PanelRow[]; trimmed: number }
export interface PanelAgg { label: string; value: number; fmt: PanelFmt; color?: string; history: number[] }
type PanelPlace = { sec?: string; tab?: string }
export type PanelItem = PanelPlace & (
  | { k: 'card'; label: string; value: number | string; fmt: PanelFmt; color?: string; sub?: string }
  | { k: 'text'; text: string; color?: string; style: 'h' | 'p' | 'small' }
  | { k: 'series'; label: string; kind: 'spark' | 'bars' | 'line'; values: number[]; color?: string }
  | { k: 'gauge'; label: string; value: number; min: number; max: number; color?: string; sub?: string }
  | { k: 'dial'; label: string; value: number; text: string; sub?: string }
  | { k: 'ladder'; label: string; labels: string[]; values: number[]; values2?: number[]; color?: string; color2?: string }
  | { k: 'candles'; label: string; o: number[]; h: number[]; l: number[]; c: number[]; overlays: { values: number[]; color?: string }[]; levels: { price: number; color?: string; text?: string }[] }
  | { k: 'button'; label: string; act: PanelAction; color?: string }
)
export interface PanelInputDecl { name: string; type: 'number' | 'boolean' | 'string'; def: number | boolean | string; min?: number; max?: number; options?: string[]; label?: string }
export interface PanelRun {
  ok: true
  id: string | null
  title: string
  tf: Timeframe
  source: PanelSource
  includeOtc: boolean
  focus: string
  groups: PanelGroup[]
  heat: { cells: { asset: string; value: number; text?: string; color?: string }[]; lo: number; hi: number } | null
  aggs: PanelAgg[]
  items: PanelItem[]
  secs: { name: string; closed: boolean }[]
  layout: { mode: 'stack' | 'columns' | 'tabs'; n?: number }
  controls: string[]
  tfs: string[]
  inputs: { decl: PanelInputDecl; value: number | boolean | string }[]
  rowCount: number
  scanned: number
  evaluated: number
  cached: number
  hidden: number
  failed: number
  errors: { asset: string; error: string }[]
  truncated: boolean
  ms: number
  ts: number
}
/** the viewer's live controls, applied per run (never saved into the panel) */
export interface PanelControls { tf?: string; source?: PanelSource; otc?: boolean; inputs: Record<string, number | boolean | string>; filter: string }
export async function getScriptPanels(): Promise<{ ok: boolean; panels: ScriptPanelSpec[] }> {
  return osGet('/script_panels')
}
export async function saveScriptPanel(spec: Partial<ScriptPanelSpec>): Promise<{ ok: boolean; panel?: ScriptPanelSpec; error?: string }> {
  return osPost('/script_panel_save', spec)
}
export async function deleteScriptPanel(id: string): Promise<{ ok: boolean }> {
  return osPost('/script_panel_delete', { id })
}
/** Make the panel's live controls (timeframe chip, input values) its saved settings, so MSL `panels.*` readers (strategies, bots) use exactly what the panel shows. `reset` clears the input overrides. */
export async function saveScriptPanelLive(id: string, patch: { tf?: string; inputs?: Record<string, number | boolean | string>; reset?: boolean }): Promise<{ ok: boolean; panel?: ScriptPanelSpec; error?: string }> {
  return osPost('/script_panel_live', { id, ...patch })
}

export async function runScriptPanel(id: string, asset: string, force?: boolean, ctl?: Pick<PanelControls, 'tf' | 'source' | 'otc' | 'inputs'>): Promise<PanelRun | { ok: false; error: string }> {
  return osGet('/script_panel_run', {
    id,
    asset,
    force: force ? 1 : undefined,
    tf: ctl?.tf,
    source: ctl?.source,
    otc: ctl?.otc === undefined ? undefined : ctl.otc ? 1 : 0,
    inputs: ctl && Object.keys(ctl.inputs).length ? JSON.stringify(ctl.inputs) : undefined,
  })
}
export async function previewScriptPanel(spec: Partial<ScriptPanelSpec>, asset: string): Promise<PanelRun | { ok: false; error: string }> {
  return osPost('/script_panel_run', { ...spec, asset })
}

// ---- Binance public market data (volume / delta / footprint for BTCUSD + ETHUSD) ----
export interface BinanceHealthView {
  ok: boolean
  enabled: boolean
  connected: boolean
  stale: boolean
  reconnects: number
  lastMessageAgoSec: number | null
  lastError: string | null
  restUrl: string
  wsUrl: string
  symbols: { symbol: string; pair: string; minutesHeld: number; lastClosed: number; lastClosedAgoSec: number | null; footMinutes: number; lastTradeAgoSec: number | null }[]
  recorder: { on: boolean; dir: string; written: number; snapshots?: number }
}
export interface BinanceBarView {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  quoteVolume: number
  trades: number
  buyVolume: number
  sellVolume: number
  delta: number
  deltaPct: number
  poc?: number
  footShare: number
  minutes: number
  expected: number
  complete: boolean
  ladder?: { price: number; buy: number; sell: number }[] | null
}
export type BinanceBarsResult = { ok: true; pair: string; symbol: string; tf: string; bars: BinanceBarView[] } | { ok: false; error: string }
export interface BinanceNowView extends BinanceBarView {
  ageSec: number
  tfSec: number
  ladder: { price: number; buy: number; sell: number }[]
}
export type BinanceNowResult = { ok: true; pair: string; symbol: string; tf: string; fresh: boolean; bar: BinanceNowView | null } | { ok: false; error: string }
export async function getBinanceNow(pair: string, tf: string): Promise<BinanceNowResult> {
  return osGet('/binance/now', { pair, tf })
}
export async function getBinanceHealth(): Promise<BinanceHealthView> {
  return osGet('/binance/health')
}
export async function getBinanceBars(pair: string, tf: string, n = 30): Promise<BinanceBarsResult> {
  return osGet('/binance/bars', { pair, tf, n })
}
export async function setBinanceRecorder(on: boolean): Promise<{ ok: boolean; on: boolean }> {
  return osPost('/binance/recorder', { on })
}
// ---- IQ Option tick activity (tick counts, up/down-tick delta, ladder built from IQ's own quote changes, any pair) ----
export interface IqLadderRow { price: number; up: number; down: number }
export interface IqTickBarView {
  time: number
  open: number
  high: number
  low: number
  close: number
  ticks: number
  up: number
  down: number
  delta: number
  deltaPct: number
  upMove: number
  downMove: number
  poc?: number
  complete: boolean
  ladder?: IqLadderRow[]
  iq?: { open: number; high: number; low: number; close: number; volume: number } | null
}
export interface IqNowBarView extends IqTickBarView { ageSec: number; tfSec: number; ladder: IqLadderRow[] }
export type IqHealthView =
  | { ok: false; error: string }
  | { ok: true; asset: string; name: string; mode: string; live: boolean; source: string; otc: boolean; ticksHeld: number; coverFromAgoSec: number | null; lastTickAgoSec: number | null; ticksPerMin: number; lostWindows: number; price: number; iqCandleVolume: boolean }
export type IqBarsResult = { ok: true; asset: string; tf: string; live: boolean; source: string; step: number; bars: IqTickBarView[] } | { ok: false; error: string }
export type IqNowResult = { ok: true; asset: string; tf: string; live: boolean; source: string; step: number; fresh: boolean; bar: IqNowBarView | null } | { ok: false; error: string }
export async function getIqHealth(asset: string): Promise<IqHealthView> { return osGet('/iq/health', { asset }) }
export async function getIqBars(asset: string, tf: string, n = 30): Promise<IqBarsResult> { return osGet('/iq/bars', { asset, tf, n }) }
export async function getIqNow(asset: string, tf: string): Promise<IqNowResult> { return osGet('/iq/now', { asset, tf }) }
export interface BinanceLeadEst { t: number; lagMs: number; corr: number; leader: 'binance' | 'iq' | 'none' }
export interface BinanceLeadPair {
  pair: string
  leader: 'binance' | 'iq' | 'none'
  lagMs: number
  corr: number
  stable: number
  gapBps: number
  fresh: boolean
  ok: boolean
  binAgeSec: number | null
  iqAgeSec: number | null
  iqPollAgeSec: number | null
  note: string
  binTicks: number
  iqTicks: number
  iqTicksPerMin: number
  recvLatencyMs: number | null
  history: BinanceLeadEst[]
  curve: { lagMs: number; corr: number }[]
  n: number
}
export type BinanceLeadResult = { ok: true; running: boolean; iqLive: boolean; recording: boolean; pairs: BinanceLeadPair[] } | { ok: false; error: string }
export async function getBinanceLead(): Promise<BinanceLeadResult> {
  return osGet('/binance/lead')
}
export interface BinanceLeadEdgeRow {
  thresholdBps: number
  horizonSec: number
  trades: number
  wins: number
  winRate: number | null
  breakeven: number
  expectancy: number | null
  avgMoveBps: number | null
  ci: { lo: number; hi: number } | null
  oos: { trades: number; winRate: number | null; expectancy: number | null } | null
  verdict: 'no-trades' | 'too-few' | 'negative' | 'inconclusive' | 'candidate'
  note: string
}
export type BinanceLeadReport =
  | { ok: false; error: string }
  | {
      ok: true
      pair: string
      files: number
      binTicks: number
      iqTicks: number
      spanSec: number
      overall: { lagMs: number; corr: number; leader: string; n: number; note: string; curve: { lagMs: number; corr: number }[] }
      hours: { from: number; to: number; lagMs: number; corr: number; leader: string; n: number }[]
      edge: { rows: BinanceLeadEdgeRow[]; samples: number; spanSec: number; breakeven: number; note: string }
    }
export async function runBinanceLeadReport(req: { pair: string; delayMs: number; payout: number }): Promise<BinanceLeadReport> {
  return osPost('/binance/lead_report', req)
}
export interface BinanceReplayRow {
  id: string
  label: string
  variant: string
  mode: string
  expiryBars: number
  ok: boolean
  error?: string
  candles: number
  stats: {
    trades: number
    wins: number
    winRate: number | null
    breakeven: number
    expectancy: number | null
    ci: { lo: number; hi: number } | null
    adjLo: number | null
    oos: { trades: number; winRate: number | null; expectancy: number | null } | null
    verdict: 'no-trades' | 'too-few' | 'negative' | 'inconclusive' | 'candidate'
    note: string
  } | null
}
export interface BinanceReplayResult {
  ok: boolean
  error?: string
  pair: string
  tf: string
  payout: number
  breakeven: number
  coverage: { minutes?: number; from?: number; to?: number; [k: string]: unknown } | null
  files: number
  runs: number
  note: string
  rows: BinanceReplayRow[]
}
export async function runBinanceReplay(req: { pair: string; tf: string; expiry: number[]; payout: number; variants?: boolean }): Promise<BinanceReplayResult> {
  return osPost('/binance/replay', req)
}

export async function getExplainer(asset: string, tf: Timeframe): Promise<ExplainerRead | { ok: false; error: string }> {
  return osGet('/explainer', { asset, tf })
}

export interface SmcGlobalResult {
  ok: true
  tf: Timeframe
  scannedTs: number
  universe: number
  scanned: number
  agreeing: number
  rows: SmcScanResponse[]
}

export async function getSmcGlobal(tf: Timeframe, opts: { limit?: number; marketScope?: 'all' | 'real' | 'otc' } = {}): Promise<SmcGlobalResult> {
  return osGet<SmcGlobalResult>('/smc_global', { tf, limit: opts.limit, scope: opts.marketScope })
}

// ---------- Meta-strategy (panel-combinator strategies, trading-core/src/analytics+plugins/metastrategy.ts) ----------
// Build a strategy OUT OF the panels directly - "Oracle call AND HMA/ROC/
// Bull-Bear call AND Accute call AND Renko call" - instead of out of raw
// candles. Two ways to build a spec, per direct instruction ("instead of
// using json, lets create our own strategy language, that we can use to
// achieve almost everything"):
//   - conditions-built (the default, simple path, below) - plain data (a
//     list of conditions + one combine rule), never executable code.
//   - script-built (MetaStrategySpec.script) - the Meta Strategy Lab's
//     own small language (mini-services/trading-core/src/analytics/
//     strategylang.ts), real boolean/arithmetic logic over the same named
//     panel reads, still sandboxed (no loops, no I/O, no raw candles) -
//     see that module's header for the full grammar.

export type MetaConditionSource =
  | 'oracle'
  | 'hmaRocBullBear'
  | 'momentumScore'
  | 'nextExpiry'
  | 'accute'
  | 'renko'
  | 'pointFigure'
  | 'rangeBars'
  | 'candle'
  | 'bar'
  | 'heikinAshi'
  | 'line'
  | 'area'
  | 'baseline'
  | 'volumeBars'
  | 'tick'
  | 'footprint'
  | 'otcFootprint'
  | 'tpo'
  | 'ivHv'
  | 'smc'
  | 'smcNow'
  | 'renkoSmc'
  | 'renkoSmcMajority'
  | 'ict'
  | 'tickSmc'
  | 'tickOracle'
  | 'tickTechnical'
  | 'tickFootprint'
  | 'technical'
  | 'reversal'
  | 'tempo'
  | 'adxPatternBias'
  | 'confluenceSignal'
  | 'confluenceSignalAge'
  | 'bestPairs'
  | 'bestPairsRank'
  | 'regimeBoard'
  | 'regimeBoardRank'
  | 'confluence'
  | 'volArb'
  | 'cointegration'
  | 'screenerRank'
  | 'chartSignals'
  | 'leadLag'
  | 'yesterday'

export const META_CONDITION_SOURCE_LABELS: Record<MetaConditionSource, string> = {
  oracle: 'Next-Candle Oracle',
  hmaRocBullBear: 'HMA/ROC/Bull-Bear',
  momentumScore: 'Market Momentum Score',
  nextExpiry: 'Next-Expiry Oracle',
  accute: 'Accute',
  renko: 'Renko',
  pointFigure: 'Point & Figure',
  rangeBars: 'Range Bars',
  candle: 'Candlestick',
  bar: 'Bar (OHLC)',
  heikinAshi: 'Heikin Ashi',
  line: 'Line',
  area: 'Area',
  baseline: 'Baseline',
  volumeBars: 'Volume Bars',
  tick: 'Tick Bars',
  footprint: 'Footprint (candle-proxy CLV)',
  otcFootprint: 'OTC/Velocity Footprint (real print speed)',
  tpo: 'TPO / Market Profile',
  ivHv: 'IV-HV (realized up-close %)',
  smc: 'Smart Money Concepts (blended)',
  smcNow: 'SMC "now" (this candle only)',
  renkoSmc: 'Renko + SMC "now" confluence (any agrees)',
  renkoSmcMajority: 'Renko + SMC "now" confluence (majority)',
  ict: 'ICT Concepts (FVG/OB/Breaker/Sweep/OTE/KRM/CRT/Po3/Silver Bullet)',
  tickSmc: 'Tick-built SMC',
  tickOracle: 'Tick Next-Candle Oracle',
  tickTechnical: 'Tick Technical Summary',
  tickFootprint: 'Tick Footprint (real prints)',
  technical: 'Technical Summary',
  reversal: 'Reversal Radar',
  tempo: 'Tempo Shot License',
  adxPatternBias: 'ADX/DI + Pattern Bias',
  confluenceSignal: 'Confluence Signal (14-factor, fresh only)',
  confluenceSignalAge: 'Confluence Signal age (bars)',
  bestPairs: 'Signal Best Pairs',
  bestPairsRank: 'Signal Best Pairs rank',
  regimeBoard: 'Regime tab board (trend list)',
  regimeBoardRank: 'Regime tab board rank',
  confluence: 'Confluence Screener',
  volArb: 'Volatility Arbitrage',
  cointegration: 'Cointegration Scanner',
  screenerRank: 'Screener Rank (this pair)',
  chartSignals: 'Chart Signals Committee',
  leadLag: 'Lead-Lag Scanner',
  yesterday: 'Yesterday Echo (T-24h)',
}

/** All 15 SMC concepts, same list Meta Trader's own smc-<kind> sources
 * cover - only meaningful on a 'smcNow' condition's optional smcKind
 * field (undefined = the aggregate "now" read across all of them except
 * Support & Resistance). */
export const ALL_SMC_KINDS = [
  'FVG',
  'IFVG',
  'ORDER_BLOCK',
  'BREAKER_BLOCK',
  'LIQUIDITY_SWEEP',
  'BOS',
  'CHOCH',
  'OTE',
  'KRM',
  'SUPPLY_DEMAND',
  'SUPPORT_RESISTANCE',
  'BREAKOUT',
  'CRT',
  'POWER_OF_3',
  'SILVER_BULLET',
  'EQH_EQL',
  'REJECTION_BLOCK',
  'INDUCEMENT',
] as const

export interface MetaCondition {
  source: MetaConditionSource
  direction: 'call' | 'put' | 'either'
  minConfidence?: number
  /** Comparison operator applied between the source's confidence and
   * minConfidence - "a wide range of conditions" per direct instruction.
   * Default '>=' (unchanged behavior for every spec saved before this
   * field existed). */
  op?: '>=' | '>' | '<=' | '<' | '==' | '!='
  weight?: number
  /** only meaningful when source === 'smcNow' - one of ALL_SMC_KINDS, or
   * undefined for the aggregate "now" read. */
  smcKind?: string
  /** only meaningful when source === 'nextExpiry' - which expiry ladder
   * rung (minutes, one of 1/2/3/5/15) to read instead of the oracle's own
   * best pick. undefined = best pick. */
  expiryMin?: number
  /** only meaningful on the tick-desk sources (tickSmc/tickOracle/
   * tickTechnical/tickFootprint) - which tick-bucket length in seconds to
   * read instead of each engine's own default. */
  tickBucketSec?: number
}

export interface MetaStrategySpec {
  id: string
  name: string
  mode: 'all' | 'any' | 'weighted'
  threshold?: number
  conditions: MetaCondition[]
  /** the strategy-language source, when this spec is script-built - see
   * the module header above. Takes priority over `conditions` whenever
   * it's set (kept non-empty so switching back to the dropdown builder
   * in the UI doesn't lose what was there). */
  script?: string
  /** `input` lines the script declares (kernel-parsed) - empty/absent for builder specs. */
  inputs?: MetaInputDecl[]
  createdTs?: number
  updatedTs?: number
}

/** One editable `input name = default [min N] [max N] [options ...] ["label"]` line of a strategy script. */
export type MetaInputValue = number | boolean | string
export interface MetaInputDecl {
  name: string
  type: 'number' | 'boolean' | 'string'
  def: MetaInputValue
  min?: number
  max?: number
  options?: string[]
  label?: string
  line: number
}
/** Where an engine keeps its own edits: `bot:<botId>`, `auto`, `meta` or `omni`. */
export type MetaInputSlot = string
export interface MetaInputsState {
  ok: boolean
  specId: string
  slot: string
  declared: MetaInputDecl[]
  /** what this slot will actually run with (defaults + edits) */
  values: Record<string, MetaInputValue>
  /** only the names edited away from the script default */
  edited: Record<string, MetaInputValue>
  /** edited names the script no longer declares / that no longer validate */
  dropped: string[]
  rejected?: string[]
  error?: string
}
export async function getMetaInputs(slot: MetaInputSlot, id: string): Promise<MetaInputsState> {
  return osGet<MetaInputsState>('/meta_inputs', { slot, id })
}
/** values[name] = null puts that input back to the script default. */
export async function setMetaInputs(slot: MetaInputSlot, id: string, values: Record<string, MetaInputValue | null>): Promise<MetaInputsState> {
  return osPost<MetaInputsState>('/meta_inputs', { slot, id, values })
}
export async function resetMetaInputs(slot: MetaInputSlot, id: string): Promise<MetaInputsState> {
  return osPost<MetaInputsState>('/meta_inputs_reset', { slot, id })
}

export interface MetaSourceRead {
  source: MetaConditionSource
  direction: 'call' | 'put' | 'none'
  confidence: number
  label: string
}

export interface MetaConditionResult {
  condition: MetaCondition
  read: MetaSourceRead
  passed: boolean
}

export interface MetaEvalResult {
  direction: 'call' | 'put' | 'none'
  score: number
  confidence: number
  conditions: MetaConditionResult[]
  notes: string
}

export interface MetaStrategyEvalResponse {
  ok: true
  spec: MetaStrategySpec
  result: MetaEvalResult
  price: number
  ts: number
}

export async function getMetaStrategies(): Promise<{ ok: true; strategies: MetaStrategySpec[] }> {
  return osGet('/meta_strategy_list')
}

export async function getMetaStrategySources(): Promise<{ ok: true; sources: MetaConditionSource[] }> {
  return osGet('/meta_strategy_sources')
}

export async function saveMetaStrategy(input: {
  id?: string
  name: string
  mode: 'all' | 'any' | 'weighted'
  threshold?: number
  conditions: MetaCondition[]
  script?: string
}): Promise<{ ok: boolean; id: string; spec: MetaStrategySpec; error?: string }> {
  return osPost('/meta_strategy_save', input)
}

export async function deleteMetaStrategy(id: string): Promise<{ ok: boolean; error?: string }> {
  return osPost('/meta_strategy_delete', { id })
}

export async function evalMetaStrategy(id: string, asset: string, tf: Timeframe): Promise<MetaStrategyEvalResponse> {
  return osGet<MetaStrategyEvalResponse>('/meta_strategy_eval', { id, asset, tf })
}

/** Dry-run a strategy-script string against one asset+tf without saving
 * it - backs the Meta Strategy Lab code editor's "test" button. */
export interface MetaStrategyScriptTestResponse {
  ok: boolean
  direction?: 'call' | 'put' | 'none'
  confidence?: number
  trace?: string[]
  price?: number
  error?: string
  ts?: number
}

export interface AiVetResponse {
  ok: boolean
  error?: string
  asset?: string
  tf?: string
  trades?: number
  wins?: number
  winRate?: number | null
  wilsonLow?: number
  breakEven?: number
  firstHalf?: { n: number; wins: number }
  secondHalf?: { n: number; wins: number }
  evidence?: string
  critique?: string
}

/** POST /ai_vet - backtest on ARCHIVE candles, then an AI critique from that evidence only (kernel LLM = Copilot's provider config). */
export async function aiVetScript(script: string, asset: string, tf: Timeframe, expiryBars = 1): Promise<AiVetResponse> {
  return osPost('/ai_vet', { script, asset, tf, expiryBars })
}

export interface ScanRow { asset: string; bars: number; segments: number; trades: number; wins: number; winRate: number | null; wilsonLow: number; firstHalf: string; secondHalf: string; note?: string }
export interface ScanResponse {
  ok: boolean
  error?: string
  tf?: string
  breakEven?: number
  assetsScanned?: number
  assetsWithData?: number
  combined?: { trades: number; wins: number; winRate: number | null; wilsonLow: number }
  aboveBreakEven?: string[]
  rows?: ScanRow[]
  caution?: string
}
/** POST /msl_scan - the same candle backtest on every asset's archive, ranked by the Wilson lower bound. */
export async function scanScriptAllAssets(script: string, tf: Timeframe, expiryBars = 1): Promise<ScanResponse> {
  return osPost('/msl_scan', { script, tf, expiryBars })
}

export async function testMetaStrategyScript(script: string, asset: string, tf: Timeframe): Promise<MetaStrategyScriptTestResponse> {
  return osPost('/meta_strategy_test_script', { script, asset, tf })
}

/** "we should be able to edit and save the builtin meta strategies" per
 * direct instruction - Meta Trader's own built-in signal sources (oracle/
 * accute/smc/renko-smc/renko-smc-majority/meta-strategy, every smc-<KIND>
 * variant) are real pickXxx() methods on the kernel's MetaTraderService,
 * not a saved spec - these back the Meta Strategy panel's "view/edit/save
 * as code" for them (metasourceedit.ts does the actual file surgery).
 * Editing 'smc' or any smc-<KIND> id edits the ONE shared pickSmc() method
 * (it dispatches on kind internally) - `method` says which one changed. */
export async function getMetaSourceCode(id: string): Promise<{ ok: boolean; source?: string; method?: string; error?: string }> {
  return osGet('/meta_source_code', { id })
}

export async function saveMetaSourceCode(id: string, source: string): Promise<{ ok: boolean; message?: string; method?: string; error?: string }> {
  return osPost('/meta_source_save', { id, source })
}

// IQ Option exposes no real bid/ask-tagged trades or order-book depth, so all
// of this is derived from OHLCV candles via a close-location-value (CLV) proxy.
// Never present it as real order-flow data in the UI - always label it approx.

export interface VolumeProfileLevel {
  price: number
  priceLow: number
  priceHigh: number
  volume: number
  buyVolume: number
  sellVolume: number
}

export interface VolumeProfileResult {
  levels: VolumeProfileLevel[]
  poc: number
  valueAreaHigh: number
  valueAreaLow: number
  totalVolume: number
}

export interface CandleDelta {
  time: number
  buyVolume: number
  sellVolume: number
  delta: number
}

export interface CumulativeDeltaPoint {
  time: number
  cumulativeDelta: number
}

export async function getVolumeProfile(asset: string, tf: Timeframe, opts?: { limit?: number; buckets?: number }): Promise<VolumeProfileResult> {
  const d = await osGet<{ ok: boolean; profile: VolumeProfileResult }>('/volume_profile', {
    asset,
    tf,
    limit: opts?.limit,
    buckets: opts?.buckets,
  })
  return d.profile
}

// ---------- Market Profile / TPO (see trading-core/src/analytics/tpo.ts) ----------
// A SECOND, independent way of finding the POC: Volume Profile's POC is the
// price bin with the most (approximated) volume; TPO's POC is the price bin
// touched by the most distinct time periods (classic "single print per
// period" counting) - time-at-price rather than volume-at-price. They often
// agree, and when they don't that disagreement is itself informative.
export interface TpoBin {
  priceLow: number
  priceHigh: number
  mid: number
  tpos: number
  letters: string[]
  inValueArea: boolean
}

export interface TpoPeriod {
  idx: number
  letter: string
  startTime: number
  endTime: number
  high: number
  low: number
  candles: number
}

export interface TpoResult {
  asset: string
  tf: Timeframe
  periodSec: number
  periodRule: string
  countRule: string
  poc: number | null
  valueAreaHigh: number | null
  valueAreaLow: number | null
  ibHigh: number | null
  ibLow: number | null
  totalTpos: number
  bins: TpoBin[]
  periods: TpoPeriod[]
}

export async function getTpoProfile(asset: string, tf: Timeframe, opts?: { limit?: number; periodSec?: number; bins?: number }): Promise<TpoResult> {
  return osGet<TpoResult>('/tpo', {
    asset,
    tf,
    limit: opts?.limit,
    periodSec: opts?.periodSec,
    bins: opts?.bins,
  })
}

// ---------- OTC micro-tick velocity footprint (see trading-core/src/analytics/otcfootprint.ts) ----------
// OTC feeds are generator scripts - no order book, no real volume. This chart
// reads the generator's own price-print stream instead: per price row up/down
// tick speeds, velocity delta, speed ratio and cluster stagnation (the OTC POC).
// The source is REAL captured prints (sidecar 100ms live / sim 1s), with the
// capture cadence labeled honestly on every response.

export interface OtcFootprintRow {
  price: number
  up: number
  dn: number
  upMs: number
  dnMs: number
  upFast: number
  dnFast: number
  total: number
}

export interface OtcFootprintBucket {
  time: number
  open: number
  high: number
  low: number
  close: number
  nTicks: number
  upTicks: number
  dnTicks: number
  upAvgMs: number
  dnAvgMs: number
  speedRatio: number
  velDelta: number
  rows: OtcFootprintRow[]
  pocPrice: number
  pocTicks: number
  stagnation: number
  closePos: number
  divergence: 'put-trap' | 'call-trap' | null
  exhaustion: 'up' | 'down' | null
}

export interface OtcFootprintResult {
  ok: boolean
  asset: string
  bucketSec: number
  tickSize: number
  dataSource: string
  cadenceMs: number | null
  minutes: number
  buckets: OtcFootprintBucket[]
  summary: {
    totalUp: number
    totalDn: number
    netDelta: number
    avgSpeedRatio: number
    dominantPoc: number
    signal: 'call' | 'put' | 'none'
    score: number
    note: string
  }
}

export async function getOtcFootprint(asset: string, opts?: { minutes?: number; bucketSec?: number }): Promise<OtcFootprintResult> {
  return osGet<OtcFootprintResult>('/otc_footprint', {
    asset,
    minutes: opts?.minutes,
    bucketSec: opts?.bucketSec,
  })
}

// ---------- Frontend-for-the-4-new-engines sweep: Historical Outcome Memory
// (mini-services/trading-core/src/analytics/outcomememory.ts) and
// Pulse-Vector bars (.../pulsebars.ts) - the 2 engines that need their own
// kernel route (/outcome_memory, /pulse_bars) rather than a client-side
// candle-math mirror, since one needs a deep historical search and the
// other needs the live tick buffer, neither of which the frontend already
// has fetched. ----------

export interface OutcomeMemoryMatch {
  time: number
  distance: number
  outcomeReturn: number
  outcomeDirection: 'up' | 'down' | 'flat'
}

export interface OutcomeMemoryResponse {
  ok: boolean
  asset: string
  note: string
  k: number
  expiryBars: number
  session: string
  poolSize: number
  matches: OutcomeMemoryMatch[]
  upCount: number
  downCount: number
  flatCount: number
  pUp: number
  avgReturn: number
  medianReturn: number
}

export async function getOutcomeMemory(asset: string, opts?: { tf?: Timeframe; expiryBars?: number; k?: number }): Promise<OutcomeMemoryResponse> {
  return osGet<OutcomeMemoryResponse>('/outcome_memory', {
    asset,
    tf: opts?.tf,
    expiryBars: opts?.expiryBars,
    k: opts?.k,
  })
}

export interface PulseBarRow {
  time: number
  endTime: number
  open: number
  high: number
  low: number
  close: number
  displacement: number
  range: number
  tickCount: number
  velocity: number
  acceleration: number
  exhaustionScore: number
  color: 'accel-up' | 'decel-up' | 'accel-down' | 'decel-down' | 'flat'
  sparse: boolean
}

export interface PulseBarsResponse {
  ok: boolean
  asset: string
  dataSource: 'tick' | 'none'
  intervalSec: number
  bars: PulseBarRow[]
  streak: number
  trend: 'up' | 'down' | 'none'
}

export async function getPulseBars(asset: string, opts?: { intervalSec?: number }): Promise<PulseBarsResponse> {
  return osGet<PulseBarsResponse>('/pulse_bars', {
    asset,
    intervalSec: opts?.intervalSec,
  })
}

// ---------- Next-Expiry Oracle (mini-services/trading-core/src/plugins/nextexpiry.ts) ----------

export interface ExpiryDriver {
  name: string
  pUp: number
  weight: number
  vote: number
  detail: string
}

export interface ExpiryRow {
  expiry: number
  ok: boolean
  note: string
  pUp: number
  direction: 'call' | 'put' | 'none'
  pWin: number
  confidence: number
  rawConfidence: number
  edge: number
  predictability: number
  expectedMove: number
  cone: { low: number; high: number }
  drivers: ExpiryDriver[]
  driversActive: number
  calibration: { n: number; hitRate: number; brier: number } | null
  targetBarTime: number
}

export interface NextExpiryPrediction {
  asset: string
  ts: number
  mode: 'sim' | 'live'
  price: number
  regime: string
  session: string
  halfLifeMin: number | null
  rows: ExpiryRow[]
  best: { expiry: number; direction: 'call' | 'put'; pWin: number; confidence: number; edge: number } | null
  note: string
  calibrationTotal: { n: number; hitRate: number; brier: number } | null
}

export async function getNextExpiry(asset: string): Promise<{ ok: boolean; prediction?: NextExpiryPrediction; error?: string }> {
  return osGet('/next_expiry', { asset })
}

// ---------- Expiry Probability Surface (analytics/expirysurface.ts) - a
// walk-forward HEATMAP replay of the Next-Expiry Oracle above: one column
// per historical 1m bar, one row per expiry rung, RAW/uncalibrated (see
// that module's own honesty note - calibrated is always false here; the
// live current column is overlaid from getNextExpiry() above instead,
// which IS calibrated). ----------

export interface ExpirySurfaceCell {
  expiry: number
  ok: boolean
  pUp: number
  direction: 'call' | 'put' | 'none'
  pWin: number
  confidence: number
}

export interface ExpirySurfaceColumn {
  time: number
  cells: ExpirySurfaceCell[]
}

export interface ExpirySurfaceResponse {
  ok: boolean
  asset: string
  expiries: number[]
  columns: ExpirySurfaceColumn[]
  calibrated: false
  note: string
}

export async function getExpirySurface(asset: string, opts?: { lookback?: number }): Promise<ExpirySurfaceResponse> {
  return osGet<ExpirySurfaceResponse>('/expiry_surface', { asset, lookback: opts?.lookback })
}

export interface NextExpiryStatsResponse {
  ok: boolean
  error?: string
  total: number
  pending: number
  records: { asset: string; expiry: number; n: number; hitRate: number; brier: number; streak: number }[]
  expirySummary: { expiry: number; n: number; hitRate: number; brier: number }[]
  driverWeightMultipliers: Record<string, Record<string, number>>
  recent: {
    asset: string
    expiry: number
    targetBarTime: number
    issuedTs: number
    resolvedTs: number
    predicted: 'call' | 'put'
    pUp: number
    confidence: number
    entry: number
    exit: number
    actual: 'up' | 'down' | 'flat'
    hit: boolean
    score: number
    brier: number
    drivers: { name: string; vote: number; pUp: number }[]
  }[]
}

export async function getNextExpiryStats(): Promise<NextExpiryStatsResponse> {
  return osGet<NextExpiryStatsResponse>('/next_expiry_stats', {})
}

export interface NextExpiryGlobalRow {
  asset: string
  computedTs: number
  ok: boolean
  note: string
  price: number
  regime: string
  session: string
  halfLifeMin: number | null
  best: { expiry: number; direction: 'call' | 'put'; pWin: number; confidence: number; edge: number } | null
  rungs: { expiry: number; ok: boolean; direction: 'call' | 'put' | 'none'; pWin: number; confidence: number }[]
  liveRungs: number
  calibration: { n: number; hitRate: number; brier: number } | null
  mode: 'sim' | 'live'
}

export async function getNextExpiryGlobal(opts?: { limit?: number; category?: string; refresh?: boolean }): Promise<{
  ok: boolean
  error?: string
  scannedTs: number
  universe: number
  scanned: number
  live: number
  warming: number
  refreshed: number
  rows: NextExpiryGlobalRow[]
}> {
  return osGet('/next_expiry_global', {
    limit: opts?.limit,
    category: opts?.category,
    refresh: opts?.refresh ? 1 : undefined,
  })
}

// ---------- Reversal Radar (mini-services/trading-core/src/plugins/reversal.ts) ----------

export type ReversalState = 'calm' | 'forming' | 'reversing' | 'confirmed'
export type ReversalDir = 'up' | 'down' | 'none'

export interface ReversalReason {
  detector: string
  dir: 'up' | 'down'
  weight: number
  note: string
}

export interface ReversalTfRow {
  tf: string
  sec: number
  source: 'ticks' | 'native' | 'agg1m'
  ok: boolean
  note: string
  bars: number
  ticksPerBar: number | null
  state: ReversalState
  direction: ReversalDir
  score: number
  reasons: ReversalReason[]
}

export interface ReversalSummary {
  asset: string
  ts: number
  mode: 'sim' | 'live'
  price: number
  rows: ReversalTfRow[]
  best: { tf: string; state: ReversalState; direction: 'up' | 'down'; score: number } | null
  note: string
}

export async function getReversal(asset: string): Promise<{ ok: boolean; summary?: ReversalSummary; error?: string }> {
  return osGet('/reversal', { asset })
}

export interface ReversalGlobalRow {
  asset: string
  price: number
  computedTs: number
  ok: boolean
  note: string
  mode: 'sim' | 'live'
  best: { tf: string; state: ReversalState; direction: 'up' | 'down'; score: number } | null
  state: ReversalState
  direction: 'up' | 'down' | 'none'
  score: number
  cells: { tf: string; ok: boolean; state: ReversalState; direction: string; score: number }[]
}

export async function getReversalGlobal(opts?: { limit?: number; category?: string; refresh?: boolean }): Promise<{
  ok: boolean
  error?: string
  scannedTs: number
  universe: number
  scanned: number
  live: number
  warming: number
  refreshed: number
  rows: ReversalGlobalRow[]
}> {
  return osGet('/reversal_global', {
    limit: opts?.limit,
    category: opts?.category,
    refresh: opts?.refresh ? 1 : undefined,
  })
}

// ---------- MRC Next-Movement Predictor (mini-services/trading-core/src/plugins/mrcpredict.ts) ----------
// Self-calibrating continuation/reversal prediction built on the Market
// Response Clock's own responseRatio read - every number is recomputed
// walk-forward from THIS asset's own trailing confirmed-bar history, never
// a hardcoded constant borrowed from a one-off study.

export type MrcPredictState = 'warming' | 'uncertain' | 'continuation-likely' | 'reversal-likely'

export interface MrcPredictResult {
  ok: boolean
  note: string
  state: MrcPredictState
  direction: 'call' | 'put' | 'none'
  confidence: number
  value: number
  sampleSize: number
  lastResponseRatio: number
  lastDisplacement: number
  fidelity: 'tick' | 'candle'
}

export async function getMrcPredict(asset: string, tf: string = '1m'): Promise<{ ok: boolean; result?: MrcPredictResult; error?: string }> {
  return osGet('/mrc_predict', { asset, tf })
}

export interface MrcPredictGlobalRow {
  asset: string
  tf: string
  price: number
  computedTs: number
  ok: boolean
  result: MrcPredictResult
}

export async function getMrcPredictGlobal(opts?: { tf?: string; limit?: number; category?: string; refresh?: boolean }): Promise<{
  ok: boolean
  error?: string
  scannedTs: number
  universe: number
  scanned: number
  live: number
  warming: number
  refreshed: number
  rows: MrcPredictGlobalRow[]
}> {
  return osGet('/mrc_predict_global', {
    tf: opts?.tf,
    limit: opts?.limit,
    category: opts?.category,
    refresh: opts?.refresh ? 1 : undefined,
  })
}

// ---------- Renko (Effort Bricks) / Kagi reversal event feeds (mini-services/trading-core/src/plugins/reversalevents.ts) ----------
// Event-shaped: only the moments a brick/line chart flipped, newest first,
// plus each event kind's own measured follow-through on this pair's window.

export interface ReversalFollowThrough {
  group: string
  horizon: number
  n: number
  wins: number
  rate: number
  lowerBound: number
  breakeven: number
  enough: boolean
  proven: boolean
}

export type ReversalRegime = 'trending' | 'ranging' | 'choppy' | 'none'

export interface RenkoReversalEvent {
  time: number
  candleIdx: number
  candlesAgo: number
  dir: 'call' | 'put'
  price: number
  priorRun: number
  confirmed: boolean | null
  effortRatio: number | null
  regime: ReversalRegime | null
}

export interface RenkoReversalFeed {
  source: 'effort' | 'renko'
  brickSize: number
  brickRule: string
  effortSource: 'volume' | 'none' | 'n/a'
  trend: 'up' | 'down' | 'none'
  streak: number
  confirmedRatio: number
  regime: ReversalRegime | null
  candleCount: number
  lastCandleTime: number
  totalReversals: number
  events: RenkoReversalEvent[]
  followThrough: ReversalFollowThrough[]
}

export interface KagiFeedEvent {
  time: number
  candleIdx: number
  candlesAgo: number
  type: 'reversal' | 'yang' | 'yin'
  dir: 'call' | 'put'
  price: number
  level: number | null
  thick: boolean
}

export interface KagiReversalFeed {
  reversal: number
  direction: 'up' | 'down' | 'none'
  thick: boolean
  shoulder: number | null
  waist: number | null
  structure: 'hh-hl' | 'lh-ll' | 'none'
  regime: ReversalRegime
  legsInWindow: number
  candleCount: number
  lastCandleTime: number
  counts: { reversal: number; yang: number; yin: number }
  events: KagiFeedEvent[]
  followThrough: ReversalFollowThrough[]
}

export async function getRenkoReversals(
  asset: string,
  tf: string = '1m',
  opts?: { source?: 'effort' | 'renko'; limit?: number; horizon?: number; payout?: number },
): Promise<{ ok: boolean; result?: RenkoReversalFeed; error?: string }> {
  return osGet('/renko_reversals', { asset, tf, source: opts?.source, limit: opts?.limit, horizon: opts?.horizon, payout: opts?.payout })
}

export async function getKagiReversals(
  asset: string,
  tf: string = '1m',
  opts?: { limit?: number; horizon?: number; payout?: number },
): Promise<{ ok: boolean; result?: KagiReversalFeed; error?: string }> {
  return osGet('/kagi_reversals', { asset, tf, limit: opts?.limit, horizon: opts?.horizon, payout: opts?.payout })
}

// Whole-universe "who is reversing NOW" boards: every open pair x every scan
// timeframe (30s..15m), only the series whose newest event is fresh.

export type ReversalBoardTf = '30s' | '1m' | '2m' | '5m' | '15m'
export const REVERSAL_BOARD_TFS: ReversalBoardTf[] = ['30s', '1m', '2m', '5m', '15m']

export interface ReversalBoardMeta {
  ok: boolean
  error?: string
  scannedTs: number
  universe: number
  series: number
  noData: number
  tfs: ReversalBoardTf[]
  fresh: number
}

export interface RenkoReversalBoardRow {
  asset: string
  tf: ReversalBoardTf
  price: number
  computedTs: number
  source: 'effort' | 'renko'
  event: RenkoReversalEvent
  trend: 'up' | 'down' | 'none'
  streak: number
  brickSize: number
  regime: ReversalRegime | null
  confirmedRatio: number
  stat: ReversalFollowThrough | null
}

export interface KagiReversalBoardRow {
  asset: string
  tf: ReversalBoardTf
  price: number
  computedTs: number
  events: KagiFeedEvent[]
  direction: 'up' | 'down' | 'none'
  thick: boolean
  regime: ReversalRegime
  structure: 'hh-hl' | 'lh-ll' | 'none'
  stats: Record<string, ReversalFollowThrough>
}

export async function getRenkoReversalsGlobal(opts?: {
  source?: 'effort' | 'renko'
  fresh?: number
  tfs?: ReversalBoardTf[]
  category?: string
  refresh?: boolean
}): Promise<ReversalBoardMeta & { source: 'effort' | 'renko'; rows: RenkoReversalBoardRow[] }> {
  return osGet('/renko_reversals_global', {
    source: opts?.source,
    fresh: opts?.fresh,
    tfs: opts?.tfs?.length ? opts.tfs.join(',') : undefined,
    category: opts?.category,
    refresh: opts?.refresh ? 1 : undefined,
  })
}

export async function getKagiReversalsGlobal(opts?: {
  fresh?: number
  tfs?: ReversalBoardTf[]
  category?: string
  refresh?: boolean
}): Promise<ReversalBoardMeta & { rows: KagiReversalBoardRow[] }> {
  return osGet('/kagi_reversals_global', {
    fresh: opts?.fresh,
    tfs: opts?.tfs?.length ? opts.tfs.join(',') : undefined,
    category: opts?.category,
    refresh: opts?.refresh ? 1 : undefined,
  })
}

// ---------- Technical Summary (mini-services/trading-core/src/plugins/technical.ts) ----------

export type TechRead = 'buy' | 'sell' | 'neutral' | 'na'
export type TechVerdictLabel = 'STRONG BUY' | 'BUY' | 'NEUTRAL' | 'SELL' | 'STRONG SELL'

export interface TechVote {
  name: string
  read: TechRead
  value: string
}

export interface TechVerdict {
  label: TechVerdictLabel
  score: number
  buys: number
  sells: number
  neutrals: number
  counted: number
}

export interface TechTfRow {
  tf: string
  sec: number
  source: 'ticks' | 'native' | 'agg1m'
  ok: boolean
  note: string
  bars: number
  ticksPerBar: number | null
  osc: TechVote[]
  oscSummary: TechVerdict
  mas: TechVote[]
  maSummary: TechVerdict
  summary: TechVerdict
}

export interface TechnicalSummary {
  asset: string
  ts: number
  mode: 'sim' | 'live'
  price: number
  rows: TechTfRow[]
  overall: TechVerdict
  direction: 'call' | 'put' | 'none'
  note: string
}

export async function getTechnical(asset: string): Promise<{ ok: boolean; summary?: TechnicalSummary; error?: string }> {
  return osGet('/technical', { asset })
}

export interface TechnicalGlobalRow {
  asset: string
  price: number
  computedTs: number
  ok: boolean
  note: string
  mode: 'sim' | 'live'
  overall: TechVerdict
  direction: 'call' | 'put' | 'none'
  cells: { tf: string; ok: boolean; label: TechVerdictLabel; score: number }[]
  strongest: { tf: string; label: TechVerdictLabel; score: number } | null
}

export async function getTechnicalGlobal(opts?: { limit?: number; category?: string; refresh?: boolean }): Promise<{
  ok: boolean
  error?: string
  scannedTs: number
  universe: number
  scanned: number
  live: number
  warming: number
  refreshed: number
  rows: TechnicalGlobalRow[]
}> {
  return osGet('/technical_global', {
    limit: opts?.limit,
    category: opts?.category,
    refresh: opts?.refresh ? 1 : undefined,
  })
}

// ---------- Weis Wave (mini-services/trading-core/src/plugins/weiswave.ts) ----------
export type WwMode = 'atr' | 'close'
export interface WwRung {
  tf: string; ok: boolean; note: string
  direction: 'call' | 'put' | 'none'; strength: number; reason: string
  waveDir: 1 | -1 | 0; waveBars: number; waveVol: number; waveMoveAtr: number
  volRatio: number | null; effortRatio: number | null; prevVol: number
  weak: boolean; strong: boolean; absorption: boolean; shortening: boolean; hot: boolean; newExtreme: boolean
  volumeOk: boolean; waves: number
}
export interface WwRow {
  asset: string; price: number; computedTs: number; ok: boolean; note: string
  mode: WwMode; thr: number
  direction: 'call' | 'put' | 'none'
  net: number; agree: number; live: number
  best: { tf: string; direction: 'call' | 'put'; strength: number } | null
  volumeOk: boolean
  rungs: WwRung[]
}
export interface WwGlobalResult { ok: boolean; error?: string; scannedTs: number; universe: number; live: number; warming: number; calls: number; puts: number; mode: WwMode; thr: number; rows: WwRow[] }

export async function getWeisWave(asset: string, opts?: { mode?: WwMode; thr?: number; tfs?: string[]; refresh?: boolean; live?: boolean }): Promise<{ ok: boolean; error?: string; row: WwRow }> {
  return osGet('/weiswave', { asset, mode: opts?.mode, thr: opts?.thr, tfs: opts?.tfs?.join(','), live: opts?.live === false ? 0 : undefined, refresh: opts?.refresh ? 1 : undefined })
}
export async function getWeisWaveGlobal(opts?: { mode?: WwMode; thr?: number; tfs?: string[]; category?: string; refresh?: boolean; live?: boolean }): Promise<WwGlobalResult> {
  return osGet('/weiswave_global', { mode: opts?.mode, thr: opts?.thr, tfs: opts?.tfs?.join(','), live: opts?.live === false ? 0 : undefined, category: opts?.category, refresh: opts?.refresh ? 1 : undefined })
}

// ---------- Tick Desk (mini-services/trading-core/src/analytics/tickdesk.ts) - the
// four engines read off the raw micro-tick stream (same buffer otc_footprint
// collects): Tick SMC, Tick Oracle, Tick Technical, Tick Footprint. Every
// response carries dataSource + cadenceMs, same honesty-labeling convention
// OtcFootprintResult above uses. ----------

export type TickRating = 'strong-buy' | 'buy' | 'neutral' | 'sell' | 'strong-sell'

export interface TickSmcZone {
  top: number
  bottom: number
  time: number
}

export interface TickSmcBreak {
  dir: 'bull' | 'bear'
  level: number
  time: number
  agoBars: number
}

export interface TickSmcResult {
  ok: boolean
  note?: string
  bucketSec: number
  candles: number
  medTicksPerCandle: number
  trend: 'up' | 'down' | 'range' | 'reverse'
  bos: TickSmcBreak | null
  choch: TickSmcBreak | null
  bullOrderBlock: (TickSmcZone & { mitigated: boolean }) | null
  bearOrderBlock: (TickSmcZone & { mitigated: boolean }) | null
  fvgs: (TickSmcZone & { dir: 'bull' | 'bear'; filled: boolean })[]
  sweeps: (TickSmcZone & { dir: 'bull' | 'bear'; close: number })[]
  premiumDiscount: { eq: number; high: number; low: number; zone: 'premium' | 'discount' | 'equilibrium' } | null
  price: number
  direction: 'call' | 'put' | 'none'
  confidence: number
  reasons: string[]
  dataSource: string
  cadenceMs: number | null
  ticks: number
}

export async function getTickSmc(asset: string, opts?: { bucketSec?: number }): Promise<TickSmcResult> {
  return osGet<TickSmcResult>('/tick_smc', { asset, bucketSec: opts?.bucketSec })
}

export interface TickOracleRow {
  label: string
  bucketSec: number
  ok: boolean
  note?: string
  candles: number
  medTicksPerCandle: number
  direction: 'call' | 'put' | 'none'
  confidence: number
  score: number
  reasons: string[]
  wf: { n: number; hits: number; misses: number; hitRatePct: number | null } | null
}

export interface TickOracleResult {
  ok: boolean
  note?: string
  rows: TickOracleRow[]
  best: TickOracleRow | null
  ticks: number
  dataSource: string
  cadenceMs: number | null
}

export async function getTickOracle(asset: string): Promise<TickOracleResult> {
  return osGet<TickOracleResult>('/tick_oracle', { asset })
}

export interface TickTechRow {
  name: string
  group: 'osc' | 'ma'
  vote: 'buy' | 'sell' | 'neutral'
  value: string
}

export interface TickTechBucket {
  label: string
  bucketSec: number
  ok: boolean
  note?: string
  candles: number
  osc: { buy: number; sell: number; neutral: number; rating: TickRating }
  mas: { buy: number; sell: number; neutral: number; rating: TickRating }
  summary: { buy: number; sell: number; neutral: number; rating: TickRating }
}

export interface TickTechnicalResult {
  ok: boolean
  note?: string
  buckets: TickTechBucket[]
  detail: {
    label: string
    bucketSec: number
    ok: boolean
    note?: string
    candles: number
    rows: TickTechRow[]
    skipped: string[]
    price: number
  }
  ticks: number
  rule: string
  dataSource: string
  cadenceMs: number | null
}

export async function getTickTechnical(asset: string, opts?: { bucketSec?: number }): Promise<TickTechnicalResult> {
  return osGet<TickTechnicalResult>('/tick_technical', { asset, bucketSec: opts?.bucketSec })
}

export interface TickFootprintRow {
  priceLow: number
  priceHigh: number
  mid: number
  up: number
  dn: number
  upMs: number
  dnMs: number
  delta: number
  imbalance: 'buy' | 'sell' | null
}

export interface TickFootprintCandle {
  time: number
  open: number
  high: number
  low: number
  close: number
  ticks: number
  upTicks: number
  dnTicks: number
  delta: number
  /** running net delta from the first bucket of the window */
  cumDelta?: number
  poc: number | null
  rows: TickFootprintRow[]
}

export interface TickFootprintResult {
  ok: boolean
  note?: string
  bucketSec: number
  bins: number
  imbRatio: number
  candles: TickFootprintCandle[]
  /** price height of every ladder row (shared by all buckets) */
  step?: number
  /** first / last print (ms) the window was built from */
  fromTs?: number
  toTs?: number
  summary: {
    netDelta: number
    totalUp: number
    totalDn: number
    dominantPoc: number | null
    buckets: number
  }
  ticks: number
  dataSource: string
  cadenceMs: number | null
}

export async function getTickFootprint(asset: string, opts?: { bucketSec?: number; bins?: number; candles?: number }): Promise<TickFootprintResult> {
  return osGet<TickFootprintResult>('/tick_footprint', {
    asset,
    bucketSec: opts?.bucketSec,
    bins: opts?.bins,
    maxBuckets: opts?.candles,
  })
}

// ---------- chart-signal scanner (Signal Panel) ----------

export type ChartEngineId = 'renko' | 'pnf' | 'range' | 'tick' | 'footprint' | 'otcfootprint' | 'heikin' | 'candle'

export const CHART_ENGINE_LABEL: Record<ChartEngineId, string> = {
  renko: 'RNK',
  pnf: 'P&F',
  range: 'RNG',
  tick: 'TCK',
  footprint: 'FP',
  otcfootprint: 'OTC FP',
  heikin: 'H/A',
  candle: 'CND',
}

export interface ChartEngineVote {
  engine: ChartEngineId
  dir: 1 | -1 | 0
  weight: number
  note: string
}

export interface CfdLevels {
  entry: number
  sl: number
  tp: number
  slDist: number
  tpDist: number
  rr: number
}

export interface ChartSignal {
  asset: string
  name: string
  category: string
  otc: boolean
  price: number
  /** The SUGGESTED trade - the committee's own read FADED (see
   * rawDirection), since the real resolved ledger showed the raw
   * committee read loses on its own suggested-expiry horizon and gets
   * worse the more engines agree. This is what cfd's levels are built for. */
  direction: 'call' | 'put'
  /** The committee's own raw read before the fade - what votes/score/
   * agree/total describe. Equal to `direction` only if the backend's fade
   * is ever turned off. */
  rawDirection: 'call' | 'put'
  score: number
  strength: number
  agree: number
  total: number
  expirySec: number
  votes: ChartEngineVote[]
  cfd: CfdLevels | null
  ts: number
  validUntil: number
  dataSource: string
  /** Epoch seconds (candle-open time) of the last CLOSED bar that fed the votes. */
  barTs?: number
  /** Seconds since that bar closed - the honest age of the read. */
  ageSec?: number
  /** Edge phase vs the previous scan: entered/flip = just became true,
   * held = already qualifying before (stale-ish). */
  phase?: 'entered' | 'held' | 'flip'
  /** Epoch ms when this read first qualified in its current spell. */
  firstSeenTs?: number
  /** Already qualifying at the scanner's first post-boot scan - true age
   * unknowable, never presented as fresh. */
  backfilled?: boolean
}

export interface ChartSignalsResponse {
  ok: boolean
  kind: 'option' | 'cfd'
  /** timeframe the scan actually ran on - the panel shows this so the
   * operator always knows which candles the reads were computed on */
  tf: Timeframe
  scanned: number
  considered: number
  qualifying: number
  /** Open instruments found this pass - scanned should equal it. */
  universe?: number
  /** OTC coverage of the same pass (panel's OTC filter view). */
  otcScanned?: number
  otcConsidered?: number
  otcQualifying?: number
  /** Reads whose condition JUST became true or flipped this scan. */
  freshEdges?: number
  signals: ChartSignal[]
  ts: number
  scanMs: number
}

/** Full scan by default (no top param) - the panel renders every qualifying
 * read; pass a positive `top` to get a short list (kernel clamps at 200).
 * `tf` is the chart's active timeframe - the scan runs on those candles. */
export async function getChartSignals(kind: 'option' | 'cfd', tf: Timeframe, top?: number): Promise<ChartSignalsResponse> {
  return osGet<ChartSignalsResponse>(
    '/signals',
    top && top > 0 ? { kind, tf, top } : { kind, tf },
  )
}

// ---- lead-lag correlation scanner (panel-facing twin of the auto-trader's
// pickLeadLagSignal) ---------------------------------------------------

export interface LeadLagRow {
  leader: string
  asset: string
  name: string
  category: AssetCategory
  otc: boolean
  open: boolean
  price: number
  lag: number
  correlation: number
  lagsTested: number
  n: number
  triggerReturn: number
  triggerZ: number
  direction: 'call' | 'put' | null
  /** true iff this pair currently clears the same gates the auto-trader's
   * lead-lag source requires - exactly what it would act on right now. */
  qualifies: boolean
  ts: number
}

export interface LeadLagScanResult {
  ok: boolean
  tf: Timeframe
  groups: { leader: string; open: boolean; followers: number }[]
  scanned: number
  qualifying: number
  rows: LeadLagRow[]
  ts: number
  scanMs: number
}

export async function getLeadLag(tf: Timeframe): Promise<LeadLagScanResult> {
  return osGet<LeadLagScanResult>('/leadlag', { tf })
}

export interface LeadLagLeaderStats {
  leader: string
  wins: number
  losses: number
  flats: number
  winRate: number | null
  pending: number
}

export interface LeadLagStats {
  ok: boolean
  wins: number
  losses: number
  flats: number
  winRate: number | null
  pending: number
  recorded: number
  avgMovePct: number
  byLeader: LeadLagLeaderStats[]
  recent: {
    id: string
    leader: string
    asset: string
    tf: Timeframe
    otc: boolean
    direction: 'call' | 'put'
    entry: number
    exit: number
    movePct: number
    outcome: 'win' | 'loss' | 'flat'
    correlation: number
    lag: number
    triggerZ: number
    ts: number
    resolvedAt: number
  }[]
  ts: number
}

export async function getLeadLagStats(tf?: Timeframe): Promise<LeadLagStats> {
  return osGet<LeadLagStats>('/leadlag_stats', tf ? { tf } : {})
}

// ---- Chart Signals Distill (Kalman-OU-smoothed combined vote) -----------

export interface ChartSignalsDistillResult {
  filtered: number
  theta: number
  z: number
  tStat: number
  sigmaEq: number
  rawScore: number
  n: number
}

export interface ChartSignalsDistillResponse {
  ok: boolean
  asset: string
  tf: Timeframe
  price: number | null
  result: ChartSignalsDistillResult | null
  direction: 'call' | 'put' | null
  ts: number
}

export async function getChartSignalsDistill(
  asset: string,
  tf: Timeframe,
  opts?: { window?: number; threshold?: number; minAgree?: number }
): Promise<ChartSignalsDistillResponse> {
  return osGet<ChartSignalsDistillResponse>('/distill', {
    asset,
    tf,
    ...(opts?.window !== undefined ? { window: opts.window } : {}),
    ...(opts?.threshold !== undefined ? { threshold: opts.threshold } : {}),
    ...(opts?.minAgree !== undefined ? { minAgree: opts.minAgree } : {}),
  })
}

export interface DistillScanRow {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  filtered: number
  z: number
  rawScore: number
  tStat: number
  direction: 'call' | 'put' | null
}

export interface DistillScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  rows: DistillScanRow[]
  ts: number
}

export async function getDistillScan(tf: Timeframe): Promise<DistillScanResponse> {
  return osGet<DistillScanResponse>('/distill_scan', { tf })
}

// ---- Cointegration (Engle-Granger pairs) ---------------------------------

export interface CointegrationFit {
  beta: number
  alpha: number
  r2: number
  theta: number
  sigmaEq: number
  tStat: number
  halfLifeBars: number
  z: number
  n: number
}

export interface CointegrationResponse {
  ok: boolean
  asset: string
  tf: Timeframe
  leader: string | null
  price: number | null
  result: CointegrationFit | null
  direction: 'call' | 'put' | null
  ts: number
}

export async function getCointegration(asset: string, tf: Timeframe, window?: number): Promise<CointegrationResponse> {
  return osGet<CointegrationResponse>('/cointegration', { asset, tf, ...(window !== undefined ? { window } : {}) })
}

export interface CointegrationScanRow {
  leader: string
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  beta: number
  r2: number
  z: number
  tStat: number
  halfLifeBars: number
  n: number
  direction: 'call' | 'put' | null
  qualifies: boolean
}

export interface CointegrationScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  qualifying: number
  rows: CointegrationScanRow[]
  ts: number
}

export async function getCointegrationScan(tf: Timeframe): Promise<CointegrationScanResponse> {
  return osGet<CointegrationScanResponse>('/cointegration_scan', { tf })
}

// ---- Volatility Arb (close-vol vs range-vol) -----------------------------

export interface VolArbResult {
  closeVol: number
  rangeVol: number
  ratio: number
  momentum: number
  lastBarDir: -1 | 0 | 1
}

export interface VolArbResponse {
  ok: boolean
  asset: string
  tf: Timeframe
  price: number | null
  result: VolArbResult | null
  ts: number
}

export async function getVolArb(asset: string, tf: Timeframe, window?: number): Promise<VolArbResponse> {
  return osGet<VolArbResponse>('/volarb', { asset, tf, ...(window !== undefined ? { window } : {}) })
}

export interface VolArbScanRow {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  closeVol: number
  rangeVol: number
  ratio: number
  momentum: number
  lastBarDir: -1 | 0 | 1
  direction: 'call' | 'put' | null
  regime: 'fade' | 'continue' | 'balanced'
}

export interface VolArbScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  rows: VolArbScanRow[]
  ts: number
}

export async function getVolArbScan(tf: Timeframe): Promise<VolArbScanResponse> {
  return osGet<VolArbScanResponse>('/volarb_scan', { tf })
}

// ---- Triangulation Arbitrage (synthetic vs actual cross-rate) -----------

export interface TriangulationScanRow {
  currencies: string
  legAB: string
  legBC: string
  cross: string
  price: number
  synthetic: number
  deltaPct: number
  z: number
  n: number
  otc: boolean
  open: boolean
  direction: 'call' | 'put' | null
  qualifies: boolean
  /** How many consecutive closed bars (counting this one) the same
   * direction has qualified - 1 = just crossed this bar, 0 = not currently
   * qualifying. Lets the panel tell a fresh divergence apart from one
   * that's simply been sitting there a while (index.ts's scanTriangulation,
   * same backward-walk idea as analytics/edge.ts's evalWithEdge). */
  ageBars: number
}

export interface TriangulationScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  qualifying: number
  rows: TriangulationScanRow[]
  ts: number
}

export async function getTriangulationScan(tf: Timeframe): Promise<TriangulationScanResponse> {
  return osGet<TriangulationScanResponse>('/triangulation_scan', { tf })
}

// ---- ADX/DI + Pattern Bias composite -------------------------------------

export interface AdxPatternBiasScanRow {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  adx: number
  plusDI: number
  minusDI: number
  trending: boolean
  patternBias: number
  topPattern: string | null
  topPatternBarsAgo: number | null
  agree: boolean
  composite: number
  direction: 'call' | 'put' | null
  /** Heikin Ashi pattern read (independent third signal) actively
   * contradicts the proposed direction - a precision veto that only
   * tightens qualification, never loosens it. */
  haDisagrees: boolean
  /** Same ADX/DI read one timeframe rung up ('neutral' when the higher
   * frame isn't itself trending or wasn't available). */
  htfDirection: 'bullish' | 'bearish' | 'neutral'
  /** Same pattern-bias read one timeframe rung up ('neutral' when there's
   * no pattern hit on the higher frame or it wasn't available). */
  htfPatternDirection: 'bullish' | 'bearish' | 'neutral'
  /** The higher-timeframe ADX/DI direction OR the higher-timeframe pattern
   * direction actively contradicts this read's proposed direction -
   * another precision veto, same contract as haDisagrees. Check
   * htfDirection/htfPatternDirection against `direction` to see which one
   * actually triggered it. */
  htfDisagrees: boolean
  /** The Oracle's own 4-way regime classifier, fed this fit's own ADX plus
   * lightweight vol/persistence proxies. A VOLATILE read raises the
   * composite bar this row had to clear (never a hard veto). */
  regime: string
  /** Did the strongest recent pattern hit's bar carry above-average volume?
   * null when volume data is degraded (routine for OTC/binary feeds) -
   * informational only, never gates qualification. */
  volumeConfirms: boolean | null
  qualifies: boolean
}

export interface AdxPatternBiasScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  qualifying: number
  rows: AdxPatternBiasScanRow[]
  ts: number
}

export async function getAdxPatternBiasScan(tf: Timeframe): Promise<AdxPatternBiasScanResponse> {
  return osGet<AdxPatternBiasScanResponse>('/adx_pattern_bias_scan', { tf })
}

/** One resolved ADX/DI+Pattern honesty-loop call
 * (mini-services/trading-core/src/plugins/adxhonesty.ts's ResolvedAdxCall). */
export interface AdxHonestyResolvedCall {
  asset: string
  tf: string
  targetBarTime: number
  issuedTs: number
  resolvedTs: number
  direction: 'call' | 'put'
  adxDirection: 'bullish' | 'bearish' | 'neutral'
  patternDirection: 'bullish' | 'bearish' | 'neutral'
  composite: number
  entry: number
  exit: number
  actual: 'up' | 'down' | 'flat'
  hit: boolean
  /** this read's HTF disagreement flag at track time. */
  htfDisagrees: boolean
  /** this read's HA (Heikin Ashi pattern) disagreement flag at track time. */
  haDisagrees: boolean
  /** this read's volumeConfirms flag at track time - null = no volume
   * data available for this window. */
  volumeConfirms: boolean | null
  /** true = the HTF veto alone blocked this from firing live - it's here
   * purely so the learned HTF-veto penalty can judge whether the veto is
   * worth its cost; never treat a shadow entry as a real signal. */
  shadow: boolean
  /** true = the HA veto alone blocked this from firing live - the haBlocks
   * counterpart of `shadow` above, same non-live, learning-only contract. */
  haShadow: boolean
  /** did the Next-Candle Oracle have an active same-direction read at
   * track time? null = no active oracle read either way. */
  oracleAgrees: boolean | null
}

export interface AdxPatternBiasStatsResponse {
  ok: boolean
  error?: string
  total: number
  pending: number
  hitRate: number | null
  /** learned relative weight of the ADX/DI trend leg vs the candlestick
   * pattern leg (0.5-2 each, re-normalized around 1 in composite()) -
   * null until both legs have >=30 resolved samples. */
  legWeights: { trendWeight: number; patternWeight: number } | null
  /** learned replacement for the flat COMPOSITE_QUALIFY bar - the
   * smallest composite threshold, among a small candidate sweep, whose
   * own resolved hit rate clears 55%. null = still using the hand-set 3.5. */
  qualifyBar: number | null
  /** direction-split counterpart of qualifyBar above - a pair/regime can
   * carry a structural trend bias that makes bullish and bearish reads
   * differently reliable. Each side independently null until it has its
   * own 30+ resolved samples clearing the target hit rate, falling back
   * to the flat qualifyBar (then the hand-set 3.5) when null. */
  qualifyBarByDirection: { bullish: number | null; bearish: number | null }
  /** learned multiplier an HTF-disagreeing read's composite must clear
   * (as a multiple of the normal qualify bar) to still qualify. null =
   * the HTF veto is still a flat hard block (not enough shadow samples
   * yet to judge it either way). */
  htfPenaltyMult: number | null
  /** learned multiplier an HA (Heikin Ashi pattern)-disagreeing read's
   * composite must clear to still qualify - the haBlocks counterpart of
   * htfPenaltyMult above. null = still a flat hard block. */
  haPenaltyMult: number | null
  /** learned confidence/score multiplier (capped at 1.25x) applied when
   * the Next-Candle Oracle actively agrees on direction - 1 = no boost
   * (not enough samples on both sides yet to trust the comparison). */
  confluenceBoost: number
  /** learned, bounded boost (capped at 1.2x) applied to the composite-vs-
   * qualify-bar comparison when volumeConfirms reads true - 1 = no boost
   * (not enough resolved samples on both the confirmed and unconfirmed
   * sides yet, routinely slow on OTC/binary feeds with no real volume
   * data). */
  volumeBoost: number
  /** learned replacement for the flat ADX_TREND_THRESHOLD (25) - the
   * smallest candidate ADX level, among a small ascending sweep, whose
   * own resolved subset clears the target hit rate. Can only ever be
   * raised above 25 (every resolved call already required adx >= the
   * threshold in force), never lowered. null = still using the flat 25. */
  trendThreshold: number | null
  recent: AdxHonestyResolvedCall[]
}

export async function getAdxPatternBiasStats(): Promise<AdxPatternBiasStatsResponse> {
  return osGet<AdxPatternBiasStatsResponse>('/adx_pattern_bias_stats', {})
}

export interface ShockPressureScanRow {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  atr: number
  barReturn: number
  shockRatio: number
  shock: boolean
  shockDirection: 'bullish' | 'bearish' | 'neutral'
  netDelta: number
  netVolume: number
  volumeDegraded: boolean
  pressureRatio: number
  pressureDirection: 'bullish' | 'bearish' | 'neutral'
  agree: boolean
  composite: number
  direction: 'call' | 'put' | null
  qualifies: boolean
}

export interface ShockPressureScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  qualifying: number
  rows: ShockPressureScanRow[]
  ts: number
}

export async function getShockPressureScan(tf: Timeframe): Promise<ShockPressureScanResponse> {
  return osGet<ShockPressureScanResponse>('/shock_pressure_scan', { tf })
}

export interface RenkoFootprintScanRow {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  renkoDir: 'call' | 'put' | null
  renkoWeight: number
  renkoNote: string
  fpDir: 'call' | 'put' | null
  fpWeight: number
  fpNote: string
  agree: boolean
  composite: number
  direction: 'call' | 'put' | null
  qualifies: boolean
}

export interface RenkoFootprintScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  qualifying: number
  rows: RenkoFootprintScanRow[]
  ts: number
}

export async function getRenkoFootprintScan(tf: Timeframe): Promise<RenkoFootprintScanResponse> {
  return osGet<RenkoFootprintScanResponse>('/renko_footprint_scan', { tf })
}

export async function getRenkoOtcFootprintScan(tf: Timeframe): Promise<RenkoFootprintScanResponse> {
  return osGet<RenkoFootprintScanResponse>('/renko_otc_footprint_scan', { tf })
}

export interface VolumeFootprintScanRow {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  volDir: 'call' | 'put' | null
  volWeight: number
  volNote: string
  relVolume: number
  fpDir: 'call' | 'put' | null
  fpWeight: number
  fpNote: string
  agree: boolean
  composite: number
  direction: 'call' | 'put' | null
  qualifies: boolean
}

export interface VolumeFootprintScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  qualifying: number
  rows: VolumeFootprintScanRow[]
  ts: number
}

export async function getVolumeFootprintScan(tf: Timeframe): Promise<VolumeFootprintScanResponse> {
  return osGet<VolumeFootprintScanResponse>('/volume_footprint_scan', { tf })
}

export interface TickVolumeScanRow {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  tickDir: 'call' | 'put' | null
  tickWeight: number
  tickNote: string
  volDir: 'call' | 'put' | null
  volWeight: number
  volNote: string
  relVolume: number
  agree: boolean
  composite: number
  direction: 'call' | 'put' | null
  qualifies: boolean
}

export interface TickVolumeScanResponse {
  ok: boolean
  tf: Timeframe
  scanned: number
  qualifying: number
  rows: TickVolumeScanRow[]
  ts: number
}

export async function getTickVolumeScan(tf: Timeframe): Promise<TickVolumeScanResponse> {
  return osGet<TickVolumeScanResponse>('/tick_volume_scan', { tf })
}

export interface PatternHit {
  name: string
  direction: 'bullish' | 'bearish' | 'neutral'
  reliability: 1 | 2 | 3
  barsAgo: number
  note: string
}

export interface AdxPatternBiasFit {
  adx: number
  plusDI: number
  minusDI: number
  trending: boolean
  adxDirection: 'bullish' | 'bearish' | 'neutral'
  patternBias: number
  patternDirection: 'bullish' | 'bearish' | 'neutral'
  topPattern: string | null
  topPatternBarsAgo: number | null
  /** every pattern hit in the lookback window, most recent first (raw
   * OHLC - this also IS the "bar chart" pattern read, since a Bar chart and
   * a Candles chart plot the same OHLC values) */
  patterns: PatternHit[]
  /** same detectors, run against the Heikin Ashi transform of this series */
  haPatterns: PatternHit[]
  haPatternBias: number
  haPatternDirection: 'bullish' | 'bearish' | 'neutral'
  agree: boolean
  composite: number
  direction: 'bullish' | 'bearish' | 'neutral'
  qualifies: boolean
}

/** One closed candle's buy-sell delta (footprint.ts's FootprintCandle.delta,
 * CLV-proxy - same approximation-honesty caveat as the Footprint panels:
 * no true bid/ask feed, volume spread by CLV ratio). */
export interface PairCompareDelta {
  time: number
  delta: number
  close: number
}

export interface PairCompareSide {
  asset: string
  name: string
  category: string
  otc: boolean
  open: boolean
  price: number
  fit: AdxPatternBiasFit | null
  direction: 'call' | 'put' | null
  /** trailing 24 closed candles' per-candle delta, oldest first */
  delta: PairCompareDelta[]
}

export interface LeadLagSignal {
  fit: { lag: number; correlation: number; lagsTested: number; n: number }
  triggerReturn: number
  triggerZ: number
  direction: 'call' | 'put'
}

export interface PairCompareLeadLag {
  lag: number
  correlation: number
  lagsTested: number
  n: number
  signal: LeadLagSignal | null
  qualifies: boolean
}

export interface PairCompareResponse {
  ok: boolean
  tf: Timeframe
  a: PairCompareSide
  b: PairCompareSide
  leadlag: {
    aLeadsB: PairCompareLeadLag
    bLeadsA: PairCompareLeadLag
    strongerDirection: 'aLeadsB' | 'bLeadsA' | 'none'
  }
  ts: number
}

export async function getPairCompare(a: string, b: string, tf: Timeframe): Promise<PairCompareResponse> {
  return osGet<PairCompareResponse>('/pair_compare', { a, b, tf })
}

/** Single-asset twin of PairCompareResponse - same side shape (ADX/DI +
 * pattern bias + HA pattern bias + per-candle delta), no second asset and
 * no lead-lag section. */
export interface PairSignalResponse {
  ok: boolean
  tf: Timeframe
  side: PairCompareSide
  ts: number
}

export async function getPairSignal(asset: string, tf: Timeframe): Promise<PairSignalResponse> {
  return osGet<PairSignalResponse>('/pair_signal', { asset, tf })
}

// ---- chart-signal outcome stats (Task 64-c: the honesty loop) ------------

export type SignalOutcomeId = 'win' | 'loss' | 'flat' | 'timeout'

export interface ResolvedSignalOutcome {
  id: string
  kind: 'option' | 'cfd'
  asset: string
  otc: boolean
  direction: 'call' | 'put'
  entry: number
  exit: number
  expirySec: number
  ts: number
  resolvedAt: number
  movePct: number
  outcome: SignalOutcomeId
  touched: 'tp' | 'sl' | null
  maxFavPct: number
  maxAdvPct: number
  score: number
  strength: number
  agree: number
  total: number
  engines: { engine: ChartEngineId; dir: 1 | -1; hit: boolean }[]
}

export interface SignalEngineStat {
  engine: ChartEngineId
  votes: number
  hits: number
  winRate: number | null
}

export interface SignalKindStats {
  recorded: number
  pending: number
  resolved: number
  wins: number
  losses: number
  flats: number
  timeouts: number
  winRate: number | null
  avgMovePct: number
  engines: SignalEngineStat[]
  byMarket: { real: { wins: number; losses: number; winRate: number | null }; otc: { wins: number; losses: number; winRate: number | null } }
  recent: ResolvedSignalOutcome[]
}

/** Outcome stats - `tf` scores only reads computed on that timeframe's
 * candles (the honesty loop attributes per tf); omitted = all blended. */
export async function getSignalStats(tf?: Timeframe): Promise<{ ok: boolean; option: SignalKindStats; cfd: SignalKindStats; ts: number }> {
  return osGet<{ ok: boolean; option: SignalKindStats; cfd: SignalKindStats; ts: number }>(
    '/signals_stats',
    tf ? { tf } : {},
  )
}

// ---- chart candles ----------------------------------------------------------
// Kernel route /candles: the chart's feed. `deep` reads the kernel's
// accumulated archive + live tail (getCandlesDeep) instead of the live series
// alone - the Yesterday panel's echo click-through uses it to pull a full day
// plus the replay window of bars so the T-24h story is actually on the chart.
// Plain reads clamp at 1000 bars; deep reads may reach the archive's own
// 4000-bar depth. Bars the feed never remembered come back absent (a gap on
// the chart), never as synthetic filler.

export async function getCandles(
  asset: string,
  tf: Timeframe,
  opts?: { limit?: number; deep?: boolean },
): Promise<{ ok: boolean; asset: string; tf: Timeframe; candles: Candle[]; price: number; deep?: boolean }> {
  return osGet('/candles', {
    asset,
    tf,
    ...(opts?.limit != null ? { limit: opts.limit } : {}),
    ...(opts?.deep ? { deep: 1 } : {}),
  })
}

// ---- same-time-yesterday scanner (Task: "what did the market do at this
// time yesterday?") ----------------------------------------------------------
// Kernel route /yesterday: per open instrument, the story of the window that
// started exactly 24h ago - price at the moment, the window's net move /
// range / run-up / drawdown, where price has gone since, the session the
// market was in, and coverage honesty (bars found vs expected, how many came
// from the kernel's own store vs deterministic prehistory).

export type YdayDir = 'up' | 'down' | 'none'
export type YdaySession = 'ASIA' | 'LONDON' | 'OVERLAP' | 'NEWYORK' | 'OFF' | 'OTC'

/** The per-prior-day echo: today's lead-in vs THAT day's lead-in, same
 * three-part rhyme score as the row echo. Kernel sends null when either side
 * is under half covered; optional on the wire so an older kernel still parses. */
export interface YdayPriorEcho {
  /** 0..100 - direction agreement (50) + move magnitude vs this day's own travel (30) + travel ratio (20) */
  rhyme: number
  dirAgree: 'same' | 'partial' | 'opposite'
  /** both lead-ins flat (|move| < 10% of travel either side) - a real but
   * trivial agreement; the panel marks it and keeps it out of the aggregates.
   * Optional on the wire so an older kernel still parses. */
  quiet?: boolean
}

/** One remembered day BEFORE yesterday (T-48h, T-72h, ...): the same forward
 * window. Days whose coverage failed the >= half gate are ABSENT - gaps are
 * information. Optional on the wire so an older kernel still parses. */
export interface YdayPrior {
  /** how many days back (2 = T-48h, 3 = T-72h, ...) */
  back: number
  /** epoch seconds of the bar that was forming at that moment (window start) */
  thenTs: number
  /** net move over the window, % */
  movePct: number
  dir: YdayDir
  /** high-low travel across the window, % */
  rangePct: number
  barsFound: number
  barsExpected: number
  /** session the market was in at that moment */
  session: YdaySession
  /** today's lead-in vs this day's lead-in ("does today rhyme with the whole
   * week at this hour?"); null/absent = either side under half covered */
  echo?: YdayPriorEcho | null
}

/** The window leading INTO the moment (same length as the replay window),
 * yesterday vs today - "is today repeating yesterday's lead-in?". Kernel
 * sends null when either side is under half covered (dark session, asset
 * never warmed); optional on the wire so an older kernel still parses. */
export interface YesterdayEcho {
  /** net move over the lead-in window, yesterday (%) */
  ydayMovePct: number
  /** high-low travel over the lead-in window, yesterday (%) */
  ydayRangePct: number
  /** same wall-clock lead-in window, today (%) */
  todayMovePct: number
  todayRangePct: number
  /** bars present on today's side of the comparison */
  todayBarsFound: number
  /** 'same' = both pushed the same way (or both flat), 'opposite' = pushed against each other, 'partial' = one went nowhere */
  dirAgree: 'same' | 'partial' | 'opposite'
  /** 0..100 - direction agreement (50) + move magnitude vs yesterday's own travel (30) + travel ratio (20) */
  rhyme: number
  /** both lead-ins flat (|move| < 10% of travel either side) - a real but
   * trivial agreement (two dead hours rhyme perfectly); the panel marks it
   * and keeps it out of the aggregates. Optional on the wire so an older
   * kernel still parses. */
  quiet?: boolean
}

/** One session bucket of the row's per-session rhyme profile: the SAME
 * adjacent-day lead-in echo scored at every hour of the day (kernel-side,
 * from the candles the scan already pulled), aggregated per session. Quiet
 * echoes (both lead-ins flat) count in obs but are excluded from avg - same
 * rule as every other aggregate. -OTC tickers get one day-wide 'OTC' bucket
 * (they have no sessions). Optional on the wire so an older kernel parses. */
export interface YdaySessionRhyme {
  session: YdaySession
  /** adjacent-day lead-in echoes scored in this session's hours */
  obs: number
  /** of those, both lead-ins flat (trivial agreement - kept out of avg) */
  quiet: number
  /** total rhyme of the non-quiet echoes in this bucket (the unrounded
   * numerator behind avg) - folding many rows per class from sum stays exact
   * instead of averaging rounded averages. Optional so an older kernel
   * parses; the panel falls back to avg x (obs - quiet) when absent. */
  sum?: number
  /** mean rhyme of the non-quiet echoes, 0..100; null when none survived */
  avg: number | null
  /** the distinct UTC hours whose NON-quiet pairs fed avg, ascending - the
   * hours a peak (or any measured cell) is actually made of, named in the
   * cell's tooltip. Empty when avg is null (quiet pairs feed obs, not the
   * average). Optional so an older kernel parses; the panel just omits the
   * hours clause then. */
  hours?: number[]
}

export interface YesterdayRow {
  asset: string
  name: string
  category: AssetCategory
  otc: boolean
  /** epoch seconds of the bar that was forming exactly 24h ago (window start) */
  thenTs: number
  /** price at that moment (open of the bar containing T-24h) */
  thenPrice: number
  /** price right now */
  nowPrice: number
  /** (now - then) / then, % - where the market has gone since that moment */
  sincePct: number
  /** net move over the window that started at that moment, % */
  movePct: number
  dir: YdayDir
  /** high-low travel across the window, % of thenPrice */
  rangePct: number
  /** best excursion above thenPrice inside the window, % */
  runUpPct: number
  /** deepest excursion below thenPrice inside the window, % */
  drawdownPct: number
  /** window bars present vs expected - coverage is displayed, never implied */
  barsFound: number
  barsExpected: number
  /** of the bars found, how many came from the kernel's store (accumulated history) */
  archived: number
  /** session the market was in at that moment yesterday */
  session: YdaySession
  /** lead-in comparison, yesterday vs today (see YesterdayEcho); null/absent = either side under half covered */
  echo?: YesterdayEcho | null
  /** deeper same-hour history, most recent first (back = 2, 3, ...); empty unless the scan asked for more than one day */
  prior?: YdayPrior[]
  /** per-session rhyme profile (see YdaySessionRhyme) - present only when the
   * scan asked for it (profile=1); five ordered session buckets on real rows,
   * one OTC bucket on -OTC rows */
  profile?: YdaySessionRhyme[]
}

export interface YesterdayResponse {
  ok: boolean
  tf: Timeframe
  /** effective forward window in minutes (snapped to whole bars of the tf) */
  windowMin: number
  /** requested day depth (1 = yesterday only; rows carry `prior` beyond that) */
  days?: number
  /** feed behind the scan: 'sim' = deterministic sim engine, 'live' = broker feed */
  mode: 'sim' | 'live'
  scanned: number
  considered: number
  skipped: number
  rows: YesterdayRow[]
  ts: number
  scanMs: number
}

/** Same-time-yesterday scan. `tf` = the chart's active timeframe - the
 * lookback runs on those candles (the kernel refuses timeframes whose
 * 24h + 2x window lookback cannot fit the 4000-bar archive depth). `windowMin`
 * is the forward window replayed after T-24h (5..240, default 60); `days`
 * (1..7, default 1) walks the same window back over more days - every row
 * then carries `prior`, and finer tfs fit fewer days. Every row also carries
 * the echo lead-in comparison where coverage allows. `profile` (opt-in) adds
 * each row's per-session rhyme profile - the same echo scored at every hour
 * of the day, so "does the script differ ASIA vs LONDON vs NY?" is one line. */
export async function getYesterday(tf: Timeframe, windowMin = 60, days = 1, profile = false): Promise<YesterdayResponse> {
  return osGet<YesterdayResponse>('/yesterday', { tf, window: windowMin, days, ...(profile ? { profile: 1 } : {}) })
}

// ---- engine-edge research (both loops merged: honesty + lab) -------------
// Kernel route /engines_edge: per chart engine, the live honesty loop's real
// resolved reads AND a deep-history lab measurement (engine votes replayed
// through the binary settlement engine, Wilson interval vs payout breakeven),
// pooled into edge / watch / thin / coinflip / fade verdicts.

export interface EngineEdgeLiveStat {
  votes: number
  hits: number
  winRate: number | null
}

export interface EngineEdgeDirRow {
  dir: 'call' | 'put'
  n: number
  wins: number
  winRate: number | null
  edgeLB: number | null
  assets: { asset: string; n: number; wins: number; winRate: number; netPnl: number; pf: number }[]
}

export interface EngineEdgeEngine {
  engine: string
  label: string
  verdict: 'edge' | 'watch' | 'thin' | 'coinflip' | 'fade' | 'live-only' | 'no-data'
  n: number
  winRate: number | null
  wilsonLB: number | null
  wilsonUB: number | null
  edgeLB: number | null
  live: { option?: EngineEdgeLiveStat; cfd?: EngineEdgeLiveStat }
  byDir: EngineEdgeDirRow[]
}

export interface EnginesEdgeResponse {
  ok: boolean
  tf: Timeframe
  window: number
  expiryBars: number
  payout: number
  breakevenWinRate: number
  minN: number
  assets: string[]
  engines: EngineEdgeEngine[]
  liveKinds: {
    option: { resolved: number; wins: number; losses: number; winRate: number | null; pending: number }
    cfd: { resolved: number; wins: number; losses: number; winRate: number | null; timeouts: number; pending: number }
  }
  labSpecs: { id: string; name: string; asset: string; tf: string; trades: number; winRate: number | null; ciLow: number | null; decayed: boolean }[]
  note: string
  ts: number
}

export async function getEnginesEdge(
  params: { tf?: string; assets?: string; window?: number; expiryBars?: number; payout?: number; minN?: number } = {}
): Promise<EnginesEdgeResponse> {
  return osGet<EnginesEdgeResponse>('/engines_edge', params as Record<string, string | number | undefined>)
}

export async function getDelta(asset: string, tf: Timeframe, opts?: { limit?: number }): Promise<{ deltas: CandleDelta[]; cumulative: CumulativeDeltaPoint[] }> {
  const d = await osGet<{ ok: boolean; deltas: CandleDelta[]; cumulative: CumulativeDeltaPoint[] }>('/delta', {
    asset,
    tf,
    limit: opts?.limit,
  })
  return { deltas: d.deltas, cumulative: d.cumulative }
}

/** Latest Kalman/OU stretch z-score for one asset - thin wrapper over the
 * generic /indicator endpoint + the 'kalman-ou-z' registry entry
 * (analytics/kalman.ts's ouSeries), just the last finite value instead of
 * the full series a SubPane would render. Returns null when the feed is too
 * short to fit an OU model yet. */
export async function getKalmanOuZ(asset: string, tf: Timeframe, window = 240): Promise<number | null> {
  const d = await osGet<{ ok: boolean; series: { lines: { key: string; values: (number | null)[] }[] } }>('/indicator', {
    id: 'kalman-ou-z',
    asset,
    tf,
    p_window: window,
  })
  const z = d.series.lines.find((l) => l.key === 'z')
  if (!z) return null
  for (let i = z.values.length - 1; i >= 0; i--) {
    const v = z.values[i]
    if (v !== null && Number.isFinite(v)) return v
  }
  return null
}

// ---------- Next-Candle Oracle (analytics/nextcandle.ts, plugins/nextcandle.ts) ----------
// Fused multi-model next-candle forecast (Monte Carlo + chart-engine
// committee + Markov/regime context) with a live self-calibration honesty
// loop - the panel shows the forecast next to the oracle's own resolved
// track record for that exact asset:tf.

export type OracleRegime = 'TRENDING' | 'RANGING' | 'VOLATILE' | 'MIXED'

export interface OracleDriver {
  name: string
  /** this model's own read of P(next close > current close) */
  pUp: number
  /** weight used in the fusion (post-regime adjustment) */
  weight: number
  /** signed -1..+1 convenience read for the UI */
  vote: number
  /** one-line human explanation of what the model sees */
  detail: string
}

export interface NextCandlePrediction {
  asset: string
  tf: string
  ts: number
  /** bar-open timestamp the prediction targets (current forming bar's open) */
  targetBarTime: number
  price: number
  /** fused probability the next candle closes above the current close */
  pUp: number
  direction: 'call' | 'put' | 'none'
  /** 0..100 - agreement + distance from coin-flip, discounted by live calibration */
  confidence: number
  /** raw confidence before the calibration discount (panel shows both) */
  rawConfidence: number
  regime: OracleRegime
  /** expected absolute move of the next candle, price units */
  expectedMove: number
  /** ATR(14) of the series - the cone's natural denominator */
  atr: number
  /** expected next-candle range cone (price units) */
  range: { low: number; high: number }
  /** expected body vs range ratio 0..1 */
  bodyRatio: number
  /** expected close position within the range 0..1 (wick asymmetry read) */
  closePos: number
  /** plain-language label for the kind of candle shape this geometry
   * implies (marubozu-like, doji/indecision, rejection-wick, etc.) - see
   * analytics/nextcandle.ts's classifyExpectedCandleType(). */
  expectedCandleType: string
  drivers: OracleDriver[]
  /** how many drivers were actually usable (had enough history) */
  driversActive: number
  /** live self-calibration (null = no resolved record yet) */
  calibration: { n: number; hitRate: number; brier: number } | null
  mode: 'sim' | 'live'
  /** A SEPARATE, deliberately simple secondary read (Hull MA slope + ROC +
   * Elder Ray Bull/Bear Power, averaged) for the panel to show next to the
   * Oracle's own fused prediction - not one of the drivers above, not
   * fused through the Oracle's calibration/correlation machinery, and not
   * tracked by the honesty loop. null when there wasn't enough history. */
  altPrediction?: HmaRocBullBearPrediction | null
  /** Third secondary read - the user's own multi-timeframe "Market
   * Momentum Score" formula (analytics/momentumscore.ts). Same treatment
   * as altPrediction: deliberately simple, untracked, not fused with the
   * Oracle's own prediction, shown alongside it for comparison. */
  momentumPrediction?: MomentumScorePrediction | null
  /** "who fully has control right now" - buy/sell transaction-pressure
   * dominance (analytics/orderflow.ts computeControlRead), NOT a direction
   * prediction. This is what the panel's "full domination" chip and
   * Global Dom actually surface, replacing momentumPrediction.domination. */
  controlRead?: ControlRead | null
}

/** The HMA/ROC/Bull-Bear secondary read attached to NextCandlePrediction.altPrediction
 * - see analytics/hmarocbullbear.ts. Deliberately simple/untracked; shown
 * next to the Oracle's own prediction for comparison, not fused with it. */
export interface HmaRocBullBearPrediction {
  direction: 'call' | 'put' | 'none'
  /** combined -1..1 score, simple average of the three normalized reads */
  score: number
  /** 0..100 - |score| scaled; NOT the Oracle's confidence (no calibration discount) */
  strength: number
  hmaSlope: number
  rocValue: number
  bullPower: number
  bearPower: number
  bodyRatio: number
  closePos: number
  expectedCandleType: string
}

/** The Market Momentum Score secondary read attached to
 * NextCandlePrediction.momentumPrediction - see analytics/momentumscore.ts.
 * Score = W1*T15m + W2*T5m + W3*T1m + W4*T30s, each T_<tf> a pure
 * candle-math (body-direction-within-range) term on that timeframe's own
 * candles - genuinely cross-timeframe, not a resample of one series. */
export interface MomentumScorePrediction {
  direction: 'call' | 'put' | 'none'
  score: number
  strength: number
  weights: { w15m: number; w5m: number; w1m: number; w30s: number }
  components: { t15m: number; t5m: number; t1m: number; t30s: number }
  bodyRatio: number
  closePos: number
  expectedCandleType: string
  /** true only when all four timeframes agree in direction AND each one
   * individually clears the backend's domination threshold - manual-trade
   * confirmation signal. Superseded by controlRead.fullControl as what the
   * panel's "full domination" chip actually shows; kept as a field for
   * anything else still reading it. */
  domination: boolean
}

/** "Who fully has control right now" (analytics/orderflow.ts
 * computeControlRead) - buy/sell transaction-pressure dominance over a
 * short recent window on the asset's own tf, NOT a direction prediction.
 * `dominance` is the WEAKEST bar's dominant-side share in the window (not
 * the average) - fullControl requires the SAME side to have held every
 * bar AND even the weakest one to clear the threshold. */
export interface ControlRead {
  direction: 'buy' | 'sell' | 'none'
  dominance: number
  fullControl: boolean
  barsChecked: number
  note: string
}

/** One resolved prediction from the oracle's honesty ledger. */
export interface OracleRecentResolution {
  asset: string
  tf: string
  targetBarTime: number
  issuedTs: number
  resolvedTs: number
  predicted: 'call' | 'put' | 'none'
  pUp: number
  confidence: number
  entry: number
  exit: number
  actual: 'up' | 'down' | 'flat'
  hit: boolean
  score: number
  brier: number
}

/** One learned calibration bucket - shape shared by regime/session/
 * direction splits (mini-services/trading-core/src/plugins/nextcandle.ts). */
export interface OracleCalibrationBucket {
  n: number
  hitRate: number
  brier: number
}

export type OracleSession = 'ASIA' | 'LONDON' | 'OVERLAP' | 'NEWYORK' | 'OFF' | 'OTC'

export interface NextCandleStatsResponse {
  ok: boolean
  error?: string
  total: number
  pending: number
  records: {
    asset: string
    tf: string
    n: number
    hitRate: number
    brier: number
    streak: number
    /** learned calibration buckets - whichever is thick enough (n>=20)
     * actually gets used, in order regime -> session -> direction ->
     * blended (see predictNextCandle's preference order). Shown here so a
     * panel can explain WHY a prediction's confidence badge differs from
     * the plain blended record above. */
    regimeCalibration: Partial<Record<OracleRegime, OracleCalibrationBucket>>
    sessionCalibration: Partial<Record<OracleSession, OracleCalibrationBucket>>
    directionCalibration: Partial<Record<'call' | 'put', OracleCalibrationBucket>>
    /** learned realized-move / predicted-move ratio for this pair - 1 =
     * untouched (thin data), >1 = the model has been predicting too
     * NARROW a move historically, <1 = too WIDE. null = not trusted yet. */
    magnitudeCalibration: number | null
    /** this pair's own "physiology" - its own per-driver win-rate
     * multipliers (blended + per-regime), calibration-quality
     * multipliers, and driver-correlation discounts, computed from only
     * this asset:tf's own resolved history. Takes priority over the
     * universe-wide tables below, per driver, once this pair has enough
     * of its own resolved history; empty objects mean every driver is
     * still falling back to the universe-wide read. */
    pairDriverWeightMultipliers: Record<string, number>
    pairRegimeDriverWeightMultipliers: Partial<Record<OracleRegime, Record<string, number>>>
    pairDriverCalibrationMultipliers: Record<string, number>
    pairDriverCorrelation: Record<string, number>
    /** this pair's own learned confidence-blend weight and per-pattern
     * reliability table - same priority as the physiology tables above:
     * takes precedence over the universe-wide values once this pair has
     * enough of its own resolved history. */
    pairConfidenceBlendWeight: number | null
    pairPatternReliability: Record<string, number>
    /** intermediate asset-category fallback tier (e.g. "forex",
     * "crypto:otc") between this pair's own tables and the universe-wide
     * ones - null when this ticker's category couldn't be resolved. */
    clusterKey: string | null
    clusterDriverWeightMultipliers: Record<string, number>
    clusterRegimeDriverWeightMultipliers: Partial<Record<OracleRegime, Record<string, number>>>
    clusterDriverCalibrationMultipliers: Record<string, number>
    clusterDriverCorrelation: Record<string, number>
  }[]
  /** universe-wide learned driver weight multipliers (0.75-1.3), blended
   * across regimes - a driver sitting meaningfully above/below 50% hit
   * rate over a real sample gets up/down-weighted here. */
  driverWeightMultipliers: Record<string, number>
  /** same driver weights, split one table per regime when that regime has
   * enough of its own resolutions - falls back to the blended table above
   * when a regime bucket is thin or absent. */
  regimeDriverWeightMultipliers: Partial<Record<OracleRegime, Record<string, number>>>
  /** universe-wide CALIBRATION-quality multiplier per driver (0.8-1.2) -
   * independent of the win-rate multiplier above: rewards a driver for
   * being honest about its own uncertainty (low resolved Brier), not just
   * lucky on direction. */
  driverCalibrationMultipliers: Record<string, number>
  /** learned pairwise driver correlation discount, keyed by "NameA|NameB"
   * (alphabetical) - a pair agreeing meaningfully more than chance gets
   * discounted toward 0.5 so their shared evidence isn't double-counted;
   * a pair not in this table has no learned discount (the fusion still
   * applies ONE hand-set default pair, Candle patterns/Bar physics, as a
   * fallback when nothing's been learned for it yet). */
  driverCorrelation: Record<string, number>
  /** learned agreement-weight in the final rawConfidence blend
   * (confidence = blend*agreement + (1-blend)*distance) - replaces the
   * flat hand-set 0.55 once there's enough resolved history to pick a
   * better one. null = still using 0.55. */
  confidenceBlendWeight: number | null
  /** universe-wide learned per-pattern reliability (0.3-4 scale, same
   * range the hand-set table used) - feeds every patternBias() caller in
   * the codebase, not just this engine. */
  patternReliability: Record<string, number>
  recent: OracleRecentResolution[]
}

export async function getNextCandle(asset: string, tf: Timeframe): Promise<{ ok: boolean; prediction?: NextCandlePrediction; error?: string }> {
  return osGet('/next_candle', { asset, tf })
}

export async function getNextCandleStats(): Promise<NextCandleStatsResponse> {
  return osGet('/next_candle_stats', {})
}

/** One row of the Next Global board - the oracle's fused read for one
 * instrument, whole-universe scan (plugins/nextcandle.ts's GlobalScanRow). */
export interface NextGlobalRow {
  asset: string
  tf: string
  computedTs: number
  targetBarTime: number
  ok: boolean
  note: string
  pUp: number
  direction: 'call' | 'put' | 'none'
  confidence: number
  rawConfidence: number
  regime: string
  price: number
  expectedMove: number
  atr: number
  driversActive: number
  calibration: { n: number; hitRate: number; brier: number } | null
  /** passthrough of this row's own Momentum Score read (see
   * analytics/momentumscore.ts) - computed alongside the fused oracle read
   * above in the same backend call, not a second fetch. Global Dom reuses
   * this same row shape filtered to momentumDomination === true. */
  momentumDirection?: 'call' | 'put' | 'none' | null
  momentumScore?: number | null
  momentumDomination?: boolean
  momentumExpectedCandleType?: string | null
  /** "who fully has control right now" - buy/sell transaction-pressure
   * dominance (analytics/orderflow.ts), NOT a direction prediction. Global
   * Dom filters/sorts on controlFullControl/controlDominance, not the
   * momentum fields above - see domGlobalScan()'s own doc comment. */
  controlDirection?: 'buy' | 'sell' | 'none' | null
  controlDominance?: number | null
  controlFullControl?: boolean
  controlNote?: string | null
}

export interface NextGlobalResponse {
  ok: boolean
  error?: string
  tf: string
  scannedTs: number
  universe: number
  scanned: number
  live: number
  warming: number
  refreshed: number
  rows: NextGlobalRow[]
}

export async function getNextGlobal(
  tf: Timeframe,
  opts?: { limit?: number; category?: string; refresh?: boolean },
): Promise<NextGlobalResponse> {
  return osGet('/next_global', { tf, limit: opts?.limit, category: opts?.category, refresh: opts?.refresh ? 1 : undefined })
}

/** Global Dom - the whole universe filtered to pairs whose Momentum Score
 * is in full domination right now (plugins/nextcandle.ts's domGlobalScan(),
 * backed by /dom_global). Shares Next Global's TTL-cached rows, so polling
 * this costs nothing extra; rows use the same shape as NextGlobalRow. */
export interface DomGlobalResponse {
  ok: boolean
  error?: string
  tf: string
  scannedTs: number
  universe: number
  scanned: number
  dominating: number
  refreshed: number
  rows: NextGlobalRow[]
}

export async function getDomGlobal(
  tf: Timeframe,
  opts?: { limit?: number; category?: string; refresh?: boolean },
): Promise<DomGlobalResponse> {
  return osGet('/dom_global', { tf, limit: opts?.limit, category: opts?.category, refresh: opts?.refresh ? 1 : undefined })
}

// ---------- Tempo (analytics/tempo.ts, plugins/tempo.ts) ----------
// The "patience" engine: a shared 10-bar hunting window per asset:tf, one
// shot fired at the single most-convicted bar in that window (or none, if
// nothing clears the patience bar) - optimal-stopping on the oracle's own
// per-bar conviction trace rather than trading every qualifying bar.

export interface TempoFiredSignal {
  direction: 'call' | 'put'
  pUp: number
  confidence: number
  conviction: number
  threshold: number
  price: number
  targetBarTime: number
  ts: number
  reason: string
}

export interface TempoRow {
  asset: string
  tf: string
  ok: boolean
  note: string
  windowIdx: number
  barIndex: number
  barsRemaining: number
  /** wall-clock ms when the window closes (the license expires) */
  windowEndsAt: number
  conviction: number
  threshold: number
  patienceBar: number
  /** fire = the shot is live and unclaimed; done = license spent; wait/skip = not this bar */
  decision: 'fire' | 'wait' | 'skip' | 'done'
  decisionReason: string
  fired: boolean
  firedSignal: TempoFiredSignal | null
  bestConviction: number
  trace: { barTime: number; conviction: number; direction: 'call' | 'put' | 'none'; confidence: number; pUp: number }[]
  direction: 'call' | 'put' | 'none'
  pUp: number
  confidence: number
  price: number
  regime: string
  driversActive: number
  calibration: { n: number; hitRate: number; brier: number } | null
  lastShot: { direction: 'call' | 'put'; hit: boolean; conviction: number; resolvedTs: number } | null
  shotStats: { n: number; hitRate: number | null } | null
  /** signed Renko/Footprint votes nudging conviction (tempoCrossSignalMult())
   * - 0 when that driver wasn't active this bar. Passthrough of the
   * Oracle's own drivers, not a separate calculation. */
  renkoVote: number
  footprintVote: number
  /** plain-language candle-shape label, passthrough of the Oracle's own
   * classification. */
  expectedCandleType: string
}

export interface TempoScanResponse {
  ok: boolean
  error?: string
  tf: string
  ts: number
  /** the tf-wide window clock every pair shares (epoch-aligned windows) */
  window: { index: number; barIndex: number; barsRemaining: number; startedAt: number; endsAt: number }
  scanned: number
  live: number
  /** rows whose shot is live and unclaimed RIGHT NOW */
  firing: number
  windowsSpent: number
  windowsMissed: number
  rows: TempoRow[]
}

export async function getTempoScan(tf: Timeframe, opts?: { limit?: number }): Promise<TempoScanResponse> {
  return osGet('/tempo_scan', { tf, limit: opts?.limit })
}

/** One resolved Tempo shot (mini-services/trading-core/src/plugins/tempo.ts's
 * ResolvedShot). */
export interface TempoResolvedShot {
  asset: string
  tf: string
  windowIdx: number
  targetBarTime: number
  direction: 'call' | 'put'
  entry: number
  exit: number
  confidence: number
  conviction: number
  barIndex: number
  ts: number
  resolvedTs: number
  hit: boolean
  flat: boolean
}

export interface TempoStatsResponse {
  ok: boolean
  error?: string
  totalShots: number
  hits: number
  losses: number
  hitRate: number | null
  /** per-pair lifetime hit rate and the learned floor multiplier
   * pairAccuracyMult() is currently applying - mult > 1 means this pair's
   * lifetime hit rate reads below target and Tempo is dampening it; mult
   * === 1 means either healthy or still too thin (n<20) to judge.
   * callMult/putMult: the same dampening judged separately per direction
   * (min 12 of that direction's own resolved shots, else falls back to
   * the combined mult) - lets a pair that's fine on calls but weak on
   * puts (or vice versa) get dampened only on its actually-weak side. */
  pairAccuracy: { asset: string; tf: string; n: number; hitRate: number; mult: number; callMult: number; putMult: number }[]
  /** fleet-learned pairFloor() coefficient (searched against the resolved
   * shot ledger for whichever fraction of a pair's expected window-max
   * would have maximized net hit rate) - replaces the hand-set 0.35 once
   * there's enough resolved history (n>=40 fleet-wide) to trust one. */
  patienceCoeff: number
  recent: TempoResolvedShot[]
}

export async function getTempoStats(): Promise<TempoStatsResponse> {
  return osGet<TempoStatsResponse>('/tempo_stats', {})
}

// ---------- Accute (multi-model prediction fusion) ----------
// Used to be a strict "ADX/Pattern + Tempo + Oracle must all agree, and
// zone/renko must not disagree" confluence gate. Now a weighted log-odds
// fusion across up to 5 independent drivers (ADX/Pattern, Tempo, the
// Next-Candle Oracle, the support/resistance zone, Renko trend), the same
// shape the Next-Candle Oracle itself produces - a continuous pUp/
// confidence/direction prediction, not a unanimous-agreement requirement.
// See mini-services/trading-core/src/analytics/accute.ts for the fusion
// and src/plugins/accute.ts for the live engine.

export type AccuteDirection = 'call' | 'put' | 'none'
export type AccuteDriverName = 'adxPattern' | 'tempo' | 'oracle' | 'zone' | 'renko'

export interface AccuteDriver {
  name: AccuteDriverName
  pUp: number
  weight: number
  vote: number
  label: string
}

/** Self-adaptive confidence gate read-out: this exact pair+timeframe+
 * session+regime bucket's own learned adjustment (or the hand-set macro
 * volatility bump / default floor, below the bucket's own sample floor).
 * The only thing left that can force a fused prediction to WAITING - see
 * mini-services/trading-core/src/plugins/accute.ts's adaptiveAdjustment()
 * for the graduated fallback and override rule. */
export interface AccuteAdaptive {
  bucket: string
  session: string
  regime: string
  n: number
  hitRate: number | null
  minConfidenceUsed: number
  overridden: boolean
  note: string
}

/** Support/resistance + buy-zone/sell-zone read (analytics/structure.ts's
 * trendPullbackSeries / rangeZoneSeries): 'trend' = a trending structure's
 * own support/resistance pullback, 'range' = a ranging channel's own buy/
 * sell zone, 'none' = price isn't currently in a recognized zone at all.
 * Feeds the fusion as a driver only while `side` is 'buy'/'sell' - see
 * plugins/accute.ts's zoneRead(). */
export interface AccuteZone {
  source: 'trend' | 'range' | 'none'
  side: 'buy' | 'sell' | 'none'
  strength: number
  label: string
}

/** Current Renko brick trend (analytics/renko.ts's renkoBricks(), the same
 * engine of record the Renko + Footprint panel/strategies use). Feeds the
 * fusion as a driver only while `trend` is 'up'/'down' - see
 * plugins/accute.ts's renkoRead(). */
export interface AccuteRenko {
  trend: 'up' | 'down' | 'none'
  streak: number
  brickSize: number
  label: string
}

export interface AccuteSignal {
  asset: string
  tf: string
  ok: boolean
  note: string
  direction: AccuteDirection
  waiting: boolean
  summary: string
  /** fused probability of the next window resolving 'up' - 0.5 = no lean. */
  pUp: number
  /** 0-100, the fused prediction's own confidence. */
  confidence: number
  /** every driver that had a nonzero weight this bar (up to 5). */
  drivers: AccuteDriver[]
  driversActive: number
  /** share of the active weight agreeing with the winning side, 0..1. */
  agreement: number
  price: number
  targetBarTime: number
  computedTs: number
  calibration: { n: number; hitRate: number } | null
  adaptive: AccuteAdaptive
  zone: AccuteZone
  renko: AccuteRenko
}

export async function getAccute(asset: string, tf: Timeframe, opts?: { minConfidence?: number }): Promise<{ ok: boolean; error?: string; signal?: AccuteSignal }> {
  return osGet('/accute', { asset, tf, minConfidence: opts?.minConfidence })
}

export interface AccuteScanResponse {
  ok: boolean
  error?: string
  tf: string
  scannedTs: number
  universe: number
  scanned: number
  /** rows with a non-'none' fused direction */
  agreeing: number
  rows: AccuteSignal[]
}

export async function getAccuteScan(tf: Timeframe, opts?: { limit?: number; refresh?: boolean }): Promise<AccuteScanResponse> {
  return osGet('/accute_scan', { tf, limit: opts?.limit, refresh: opts?.refresh ? 1 : undefined })
}

export interface AccuteStatsResponse {
  ok: boolean
  error?: string
  total: number
  pending: number
  hitRate: number | null
  records: { asset: string; tf: string; n: number; hitRate: number }[]
  /** session+regime bucket breakdown for buckets with enough samples to be
   * trusted (same floor the adaptive gate itself uses) - worst hit rate
   * first, so a dampened pair/session/regime combo is easy to spot. */
  buckets: { bucket: string; n: number; hitRate: number }[]
  recent: {
    asset: string
    tf: string
    targetBarTime: number
    issuedTs: number
    resolvedTs: number
    direction: 'call' | 'put'
    entry: number
    exit: number
    actual: 'up' | 'down' | 'flat'
    hit: boolean
  }[]
}

export async function getAccuteStats(): Promise<AccuteStatsResponse> {
  return osGet<AccuteStatsResponse>('/accute_stats', {})
}

// ---------- randomness audit (descriptive feed statistics) ----------
// Characterizes an OTC feed's empirical behavior - step size, return
// volatility/skew/kurtosis, update cadence. Purely descriptive: this is
// NOT a prediction mechanism and says nothing about a broker's internal
// RNG/seed, just what the observable price series statistically looks
// like. dataSource is 'tick' (real sub-candle price observations buffered
// by the sidecar) or 'candle' (finest available candle resolution, '5s') -
// always label which one was used, same honesty convention as order flow's
// "(approx)" tagging.

export interface RandomnessStepStats {
  meanAbsStep: number
  stdDevReturns: number
  skewness: number
  excessKurtosis: number
  n: number
}

export interface RandomnessIntervalStats {
  meanIntervalMs: number
  medianIntervalMs: number
  updatesPerSecond: number
  jitterStdDevMs: number
  n: number
}

export interface RandomnessAudit {
  asset: string
  dataSource: 'tick' | 'candle'
  stepStats: RandomnessStepStats
  intervalStats: RandomnessIntervalStats
}

export async function getRandomnessAudit(asset: string, tf?: Timeframe): Promise<RandomnessAudit> {
  const d = await osGet<{ ok: boolean } & RandomnessAudit>('/randomness_audit', { asset, tf })
  return { asset: d.asset, dataSource: d.dataSource, stepStats: d.stepStats, intervalStats: d.intervalStats }
}

// ---------- candle math (candle blending / candlestick algebra) ----------
// See trading-core/src/analytics/candlemath.ts for the exact blend rule
// (Open=first, High=max, Low=min, Close=last) and the pattern-confirmed
// "smart grouping" heuristic (a group is only reported when blending it
// reveals a candlestick pattern that the raw, unblended candles don't show).

export interface CandleMathBlend {
  startIdx: number
  endIdx: number
  blended: Candle
  patterns: string[]
  rawPatterns: string[]
}

export interface CandleMathResult {
  raw: Candle[]
  blends: CandleMathBlend[]
}

export async function getCandleMath(
  asset: string,
  tf: Timeframe,
  opts?: { limit?: number; maxGroup?: number },
): Promise<CandleMathResult> {
  const d = await osGet<{ ok: boolean; raw: Candle[]; blends: CandleMathBlend[] }>('/candle_math', {
    asset,
    tf,
    limit: opts?.limit,
    maxGroup: opts?.maxGroup,
  })
  return { raw: d.raw, blends: d.blends }
}

// ---------- OTC defense (placebo-test gate for generator-driven markets) ----------
// OTC charts are machine-generated, so a TA edge claimed on them must prove
// itself against our OWN calibrated chart generator (see
// trading-core/src/analytics/synthfeed.ts): the same strategy is run on the
// real pair AND on K synthetic twins that reproduce the pair's measured
// statistics with zero learnable structure. edgeZ = how many sigmas the real
// win rate sits above the placebo mean. Verdicts: 'edge' (real beats the
// placebo), 'weak' (suggestive), 'no_edge' (indistinguishable from luck),
// 'inconclusive' (too few real trades).

export type OtcVerdictClass = 'edge' | 'weak' | 'no_edge' | 'inconclusive'
export type OtcPolicy = 'enforce' | 'warn' | 'off'

export interface OtcConfig {
  policy: OtcPolicy
  minEdgeZ: number
  seriesK: number
  ttlDays: number
  minRealTrades: number
}

export interface OtcDefenseReport {
  ok: boolean
  asset: string
  strategyKey: string
  tf: string
  isOtc: boolean
  verdict: OtcVerdictClass
  edgeZ: number
  real: { winRate: number; totalTrades: number; profitFactor: number; expectancy: number; netPnl: number }
  placebo: { series: number; winRateMean: number; winRateStd: number; winRateP95: number; expectancyMean: number }
  calibration: { source: 'tick' | 'candle'; n: number; blockLen: number; seedBase: number; meanAbsStep: number; excessKurtosis: number }
  /** 'live' (real broker feed) or 'sim' (sandbox simulator) - a verdict on sim data reflects the sim's own structure, not a real OTC feed. */
  dataMode: 'live' | 'sim'
  /** Which link of the honest source chain won: 'sidecar' = live broker pull, 'harvest' = recorded REAL live archive, 'active-feed' = kernel memory. */
  dataSource?: 'sidecar' | 'harvest' | 'active-feed'
  config: OtcConfig
  testedAt: number
  summary: string
}

export interface OtcVerdictRow {
  asset: string
  strategyKey: string
  tf: string
  verdict: OtcVerdictClass
  edgeZ: number
  realWinRate: number
  realTrades: number
  placeboWrMean: number
  placeboSeries: number
  calibrationSource: 'tick' | 'candle'
  ts: number
}

export interface OtcStatus {
  ok: boolean
  asset: string
  strategyKey: string
  isOtc: boolean
  policy: OtcPolicy
  verdict: { verdict: OtcVerdictClass; edgeZ: number; realWinRate: number; realTrades: number; placeboWrMean: number; placeboSeries: number; calibrationSource: 'tick' | 'candle'; ts: number } | null
}

export async function runOtcDefense(input: {
  asset: string
  strategyId: string
  tf?: string
  k?: number
  payout?: number
}): Promise<OtcDefenseReport> {
  return osPost<OtcDefenseReport>('/otc_defense_run', input)
}

export async function getOtcStatus(asset: string, strategyKey: string): Promise<OtcStatus> {
  return osGet<OtcStatus>('/otc_status', { asset, strategy: strategyKey })
}

export async function getOtcVerdicts(limit = 50): Promise<{ ok: boolean; verdicts: OtcVerdictRow[] }> {
  return osGet<{ ok: boolean; verdicts: OtcVerdictRow[] }>('/otc_verdicts', { limit })
}

export async function getOtcConfig(): Promise<{ ok: boolean; config: OtcConfig }> {
  return osGet<{ ok: boolean; config: OtcConfig }>('/otc_config')
}

export async function setOtcConfig(patch: Partial<OtcConfig>): Promise<{ ok: boolean; config: OtcConfig }> {
  return osPost<{ ok: boolean; config: OtcConfig }>('/otc_config', patch)
}

// ---------- tradeability: single combined readout ----------

export interface TradeabilityResult {
  ok: boolean
  asset: string
  tf: Timeframe
  strategy: string | null
  verdict: 'favorable' | 'caution' | 'avoid' | 'inconclusive'
  score: number
  reason: string
  structure: {
    state: 'detected' | 'none'
    hurst: number
    hurstNote: string
    acfMaxAbs: number
    acfSignificance: number
    markovRegime: string
    markovEntropy: number
    markovTrendiness: number
  }
  randomness: {
    state: 'normal' | 'fat_tailed' | 'unknown'
    excessKurtosis: number
    stdDevReturns: number
    meanAbsStep: number
    n: number
    dataSource: 'tick' | 'candle'
  }
  guard: {
    state: 'edge' | 'weak' | 'no_edge' | 'inconclusive' | 'not_tested' | 'skipped'
    isOtc: boolean
    strategy: string | null
    detail: {
      ok: boolean
      asset: string
      strategyKey: string
      isOtc: boolean
      policy: OtcPolicy
      verdict: { verdict: OtcVerdictClass; edgeZ: number; realWinRate: number; realTrades: number; placeboWrMean: number; placeboSeries: number; calibrationSource: 'tick' | 'candle'; ts: number } | null
    } | null
  }
}

export async function getTradeability(asset: string, tf: Timeframe, strategy?: string | null): Promise<TradeabilityResult> {
  return osGet<TradeabilityResult>('/tradeability', { asset, tf, strategy: strategy ?? undefined })
}

// ---------- soak report: supervised paper-trading diagnostics ----------

export interface SoakReport {
  ok: boolean
  sinceMs: number
  sinceTs: number
  generatedAt: number
  alertsInWindow: number
  trades: {
    dataAvailable: boolean
    total: number
    nonAutoTraderPositions: number
    byMode: { paper: number; live: number }
    byOutcome: { won: number; lost: number; push: number; open: number; closed: number }
    bySource: Record<string, number>
  }
  settlement: {
    dataAvailable: boolean
    stillAwaitingIqConfirmationCount: number
    recentStillAwaiting: AlertRow[]
    stuckOpenPositions: { id: string; asset: string; settlesAt?: number; secondsPastExpiry: number }[]
    noBrokerOrderIdSettledCount: number
    iqSessionLostCount: number
    brokerLookupFailingCount: number
    errorAlertCount: number
  }
  otcGuard: {
    dataAvailable: boolean
    policy: OtcPolicy
    blockedCount: number
    consultedCount: number | null
    consultedCountAvailable: boolean
    consultedCountNote: string
    verdictRunsInWindow: number
    verdictsByResult: { robust: number; weak: number; failed: number }
  }
  chartsignals:
    | { dataAvailable: true; tradeCount: number; samples: number; avgAgree: number; avgTotal: number; avgAgreePct: number }
    | { dataAvailable: false; tradeCount: number; note: string }
  standdowns: { reason: string; count: number }[]
}

/** sinceMs: how far back to summarize (default 24h). */
export async function getSoakReport(sinceMs = 24 * 60 * 60 * 1000): Promise<SoakReport> {
  return osGet<SoakReport>('/soak_report', { sinceMs })
}

/** /otc_forensics - fair-coin drift probe over the broker's own OTC feed. */
export interface OtcForensics {
  ok: boolean
  asset: string
  tf: string
  n: number
  upRateClose: number
  zClose: number
  /** share of transitions where close == previous close (flat = push in a binary trade) */
  flatRate: number
  /** the HONEST directional test: up vs down among NON-FLAT transitions only */
  decided: { share: number; upRate: number; z: number }
  upRateOpen: number
  zOpen: number
  rolling500: { upRate: number; z: number }
  persistence: { hours: number; negFrac: number; posFrac: number; consistent: boolean }
  lattice: { grid: number; gridCov: number }
  /** vol-memory fingerprint (Task 53): real feeds cluster vol (|r| acf ~0.25, LB p~0);
   *  the OTC generator emits IID steps (acf ~0.00). A validated synthetic-feed tell. */
  authenticity?: {
    absAcf1: number
    ljungBoxP: number
    nAbs: number
    hourSpread: number
    verdict: 'synthetic-like' | 'real-like' | 'inconclusive'
  }
  drift: 'drift_up' | 'drift_down' | 'suggestive' | 'none'
  dataSource?: 'sidecar' | 'harvest' | 'active-feed'
  summary: string
  testedAt: number
}

export async function getOtcForensics(asset: string, tf = '1m', limit = 2000): Promise<OtcForensics> {
  return osGet<OtcForensics>('/otc_forensics', { asset, tf, limit })
}

export interface CompositeSignal {
  asset: string
  tf: Timeframe
  ts: number
  price: number
  score: number
  direction: 'call' | 'put' | 'none'
  confidence: number
  factors: Factor[]
}

export interface MarkovResult {
  states: string[]
  matrix: number[][]
  counts: number[][]
  stationary: number[]
  lastState: number
  nextStateProbs: number[]
  probUp: number
  probDown: number
  probFlat: number
  expectedReturn: number
  trendiness: number
  entropy: number
  regime: 'bull' | 'bear' | 'range' | 'chop'
  sampleSize: number
}

export interface MonteCarloResult {
  paths: number[][]
  horizon: number
  nSims: number
  p5: number
  p25: number
  median: number
  p75: number
  p95: number
  probUp: number
  expectedReturn: number
  var95: number
  cvar95: number
  maxDrawdownExpected: number
}

export interface PatternHit {
  name: string
  direction: 'bullish' | 'bearish' | 'neutral'
  reliability: 1 | 2 | 3
  barsAgo: number
  note: string
}

export interface QuantStats {
  hurst: number
  hurstNote: string
  acf: number[]
  acfSignificance: number
  ewmaVol: number
  garchVol: number
  annualizedVol: number
  zScore: number
  zScorePeriod: number
  linreg: { slope: number; r2: number; upper: number; mid: number; lower: number }
  dailyVol: number
  sharpe: number
  skew: number
  kurtosis: number
}

export interface SRZone {
  price: number
  touches: number
  type: 'support' | 'resistance'
  strength: number
}

// Kalman filter + Ornstein-Uhlenbeck mean reversion (mirrors kernel types)
export interface OUVerdict {
  asset: string
  tf: Timeframe
  verdict: 'robust' | 'weak' | 'failed'
  oosNet: number
  isNet: number
  winRate: number
  efficiencyPct: number
  foldsProfitable: number
  folds: number
  totalTrades: number
  bestParams: Record<string, number | string>
  elapsedMs: number
  ts: number
}

export interface KalmanOUResult {
  theta: number // long-run equilibrium level
  phi: number // per-bar persistence e^-kappa
  kappa: number // mean-reversion speed per bar
  sigmaEps: number // AR(1) innovation std
  sigmaEq: number // stationary std
  halfLifeBars: number // ln(2)/kappa, 9999 = effectively no reversion
  r2: number
  tStat: number // significance of reversion
  sample: number
  z: number // (price - theta) / sigma_eq
  meanReverting: boolean
  state: 'stretched-below' | 'stretched-above' | 'neutral'
  signal: 'call' | 'put' | 'none'
  score: number
  note: string
  window: number
  zMult: number
  innovationZ: number
  zSeries: (number | null)[]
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
  atrPct: number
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

export interface AnalysisResult {
  asset: string
  tf: Timeframe
  ts: number
  price: number
  changePct: number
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
  registrySize?: number
  patterns: PatternHit[]
  markov: MarkovResult
  montecarlo: MonteCarloResult
  quant: QuantStats
  kalman: KalmanOUResult
  srZones: SRZone[]
  signal: CompositeSignal
}

export interface Position {
  id: string
  tsOpen: number
  tsClose?: number
  asset: string
  tf: Timeframe
  side: 'call' | 'put'
  kind: TradeKind | 'spot'
  mode: 'paper' | 'live'
  amount: number
  expiryBars: number
  entryPrice: number
  exitPrice?: number
  payout: number
  pnl?: number
  status: 'open' | 'won' | 'lost' | 'closed' | 'push'
  strategy?: string
  note?: string
  settlesAt?: number
  strike?: number
  expirySec?: number
  tp?: number
  sl?: number
  leverage?: number
}

export interface AccountState {
  balance: number
  startBalance: number
  mode: string
  balanceMode: string
  dayKey: string
  dayStartBalance: number
  dayPnl: number
  totalPnl: number
  killSwitch: boolean
  openPositions: number
  liveBalance?: number | null
  source?: 'paper' | 'iq'
}

export interface RiskConfig {
  maxStake: number
  dailyLossLimit: number
  maxOpenPositions: number
  lossStreakCooldown: number
  cooldownSeconds: number
}

// ---------- sentinel (risk governance) ----------

export interface SentinelConfig {
  maxExposurePct: number
  perAssetCapPct: number
  maxTradesPerHour: number
  drawdownHaltPct: number
  autoKillOnDailyLoss: boolean
  autoKillOnDrawdown: boolean
}

export interface SentinelBreaker {
  id: 'daily' | 'drawdown'
  label: string
  tripped: boolean
  reason: string
  ts: number | null
}

export interface RiskEvent {
  ts: number
  kind: string
  message: string
}

export interface SentinelStatus {
  armed: boolean
  killSwitch: boolean
  balance: number
  hwm: number
  dayLoss: number
  baseDailyLimit: number
  drawdownPct: number
  exposure: { total: number; byAsset: Record<string, number> }
  exposureCap: number
  perAssetCap: number
  tradesLastHour: number
  openPositions: number
  maxOpenPositions: number
  maxStake: number
  config: SentinelConfig
  breakers: SentinelBreaker[]
  events: RiskEvent[]
}

// ---------- watchdog (strategy health) ----------

export interface WatchdogConfig {
  windowTrades: number
  minTrades: number
  winRateFloorPct: number
  winRateDriftPct: number
  profitFactorFloor: number
  maxConsecLosses: number
  graceTrades: number
  holdMinutes: number
  botDrawdownUsd: number
  autoDisarm: boolean
  expectedWinRatePct: number
}

export interface WatchdogMetrics {
  windowSize: number
  trades: number
  wins: number
  winRatePct: number
  pf: number
  netPnl: number
  consecLosses: number
  baselinePct: number
  totalTrades: number
  totalWins: number
  cumPnl: number
  peakPnl: number
  ddFromPeak: number
}

export interface WatchdogBotHealth {
  botId: string
  name: string
  strategyId: string
  tf: string
  enabled: boolean
  level: 0 | 1 | 2 | 3
  levelLabel: 'HEALTHY' | 'WATCH' | 'HOLD' | 'DISARMED'
  reason: string
  sinceTs: number
  holdUntil: number
  degradedStreak: number
  acks: number
  baselineOverridePct: number
  metrics: WatchdogMetrics
}

export interface WatchdogEvent {
  ts: number
  botId: string
  kind: string
  message: string
}

export interface WatchdogSummary {
  total: number
  healthy: number
  watch: number
  hold: number
  disarmed: number
}

export interface WatchdogStatus {
  config: WatchdogConfig
  bots: WatchdogBotHealth[]
  summary: WatchdogSummary
  events: WatchdogEvent[]
}

export interface StrategyInfo {
  id: string
  name: string
  description: string
  params: { key: string; label: string; type: 'number' | 'select' | 'text'; min?: number; max?: number; step?: number; options?: { value: string; label: string }[]; default: number | string }[]
  defaults: Record<string, number | string>
}

// ---------- autopilot ----------

export interface BotConfig {
  id: string
  name: string
  enabled: boolean
  watchlist: string[]
  /** Ignore the (then normally empty) watchlist entirely and hunt the WHOLE
   * open universe instead, via the Next Global board (plugins/autopilot.ts's
   * sweepers path) - one fused read per open pair, ranked by tradability,
   * same strategy/tf/risk gates applied market-wide instead of pinned to a
   * fixed pair list. undefined/false = normal watchlist-only behavior. */
  universeSweep?: boolean
  /** LIVE mode (like the Omni Trader): a saved SCRIPT strategy (meta:*) is evaluated every livePollMs (1000-10000, default 2000) on the forming candle, ticks and ff.* instead of once per closed candle. */
  live?: boolean
  livePollMs?: number
  /** universeSweep bots only: how many trades to take off the Next Global
   * board per bar, at most (1-10, default 1) - the board is ranked by
   * tradability so this takes the top N qualifying rows, not a random N. */
  sweepMaxTrades?: number
  strategyId: string
  tf: Timeframe
  params?: Record<string, number | string>
  kind: TradeKind
  stake: number
  expiryBars: number
  /** Exact binary/turbo expiry in whole minutes (1,2,3,4,5,15,30,45,60). null/undefined = use expiryTf / bars. */
  expiryMin?: number | null
  /** Explicit time expiry in seconds for digital bots (900 = 15 minutes). */
  expirySec?: number
  /** Session filter: only trade inside the UTC window. 'overlap' = London x NY. */
  session?: 'all' | 'london' | 'newyork' | 'overlap' | 'asia' | 'sydney'
  minScore: number
  direction: 'both' | 'call' | 'put'
  regime: 'all' | 'trend' | 'range' | 'avoid-volatile'
  maxOpen: number
  cooldownSec: number
  dailyProfitTarget?: number
  dailyLossLimit?: number
  /** Adaptive confidence gate: only fires setups whose own realized record
   * (this asset/tf/strategy/side/score-bucket[/regime]) clears the fleet
   * win-rate floor with statistical confidence. undefined/true = on. */
  adaptive?: boolean
  /** 'compound': a pot seeded at base (e.g. $1) rolls rollPct% of itself into
   * every trade; wins fold the payout in (capped at payoutCap%, default+max
   * 70). stopOnLoss (default true): one loss ENDS the cycle - the bot stands
   * down until an explicit restart. periods (e.g. 7): the Nth win COMPLETES
   * the cycle (halt, or auto re-seed with onComplete 'reseed').
   * deriskAfter/deriskPct: after that many wins, stake only that % of the pot
   * (e.g. 50 = half) so a late loss cannot give back the whole ladder. */
  stakePlan?: null | {
    kind: 'fixed' | 'compound'
    base: number
    rollPct?: number
    maxStake?: number
    payoutCap?: number
    stopOnLoss?: boolean
    periods?: number
    deriskAfter?: number
    deriskPct?: number
    onComplete?: 'halt' | 'reseed'
    /** Caps how many times onComplete:'reseed' auto-starts a fresh cycle.
     * undefined = unlimited (reseeds forever until a loss or a manual
     * restart). Set = after this many auto-reseeds the bot halts instead. */
    reseedLimit?: number
    /** Only when stopOnLoss is false ("On loss: Re-seed"). Caps how many
     * LOSSES IN A ROW the bot will silently re-seed through before being
     * forced to stop (halted, same as stopOnLoss:true). undefined =
     * unlimited. Resets to 0 on the next win. */
    lossReseedLimit?: number
  }
  planState?: { pot: number; rollN: number; restarts: number; reseedCount?: number; lossReseedCount?: number; halted?: boolean; complete?: boolean }
  /** true when this bot was armed with force:true past a FAILING research
   * gate (no/stale/non-robust walk-forward verdict) - a deliberate user
   * override, not a validated edge. Surface this prominently; never let a
   * forced bot render indistinguishably from one that passed the gate. */
  forcedUnvalidated?: boolean
  /** PAYOUT FLOOR (the EV gate): skip signals on pairs whose live payout
   * for this bot's kind is below this percent. 0/undefined = off. */
  minPayoutPct?: number
  /** Self-bench after 3+ consecutive losses (15min, doubling per extra
   * loss, 4h cap; a win clears it). Default off for bots. */
  streakBreaker?: boolean
}

export interface BotStats {
  trades: number
  wins: number
  losses: number
  pnlToday: number
  pnlTotal: number
  openCount: number
  lastTradeTs: number
  streak: number
  pot: number
  rollN: number
  restarts: number
  reseedCount: number
  lossReseedCount: number
  halted: boolean
  /** halted because the periods target was reached (win-side completion) */
  complete: boolean
  /** Why the bot's last evaluation DIDN'T trade (score below floor, payout
   * floor, bench, session window...). undefined = nothing rejected since the
   * runtime was built - NOT proof the bot is healthy. */
  lastRejection?: string
}

export interface BotRow {
  bot: BotConfig
  stats: BotStats
  createdTs: number
}

// ---------- Strategy Lab (AI-learned strategies) ----------

/** Mirror of trading-core's analytics/patterns.ts CANDLE_PATTERN_NAMES - every
 * pattern name the backend's detectors can produce, for the AI Lab's manual
 * "custom candlestick pattern" picker (replacing the old free-text input).
 * Kept here in sync by hand, same convention as BINARY_EXPIRY_MINUTES. */
export const CANDLE_PATTERN_NAMES: string[] = [
  'Upside Tasuki Gap', 'Downside Tasuki Gap', 'Rising Window', 'Falling Window', 'Long Upper Shadow', 'Long Lower Shadow',
  'Ascending Triangle', 'Descending Triangle', 'Symmetrical Triangle', 'Falling Wedge', 'Rising Wedge', 'Rectangle', 'Bullish Rectangle', 'Bearish Rectangle',
  'Bullish Pennant', 'Bearish Pennant', 'Bull Flag', 'Bear Flag', 'Head and Shoulders', 'Inverse Head and Shoulders', 'Cup and Handle', 'Inverted Cup and Handle',
  'Auto Trend Up', 'Auto Trend Down', 'Up Trendline Break', 'Down Trendline Break',
  'Elliott Wave 3 Up', 'Elliott Wave 3 Down', 'Elliott Wave 5 Up', 'Elliott Wave 5 Down', 'Elliott Five Waves Up Done', 'Elliott Five Waves Down Done', 'Elliott ABC Bottom', 'Elliott ABC Top',
  'Doji', 'Hammer', 'Inverted Hammer', 'Shooting Star', 'Hanging Man',
  'Bullish Engulfing', 'Bearish Engulfing', 'Morning Star', 'Evening Star',
  'Three White Soldiers', 'Three Black Crows', 'Piercing Line', 'Dark Cloud Cover',
  'Tweezer Bottom', 'Tweezer Top', 'Bullish Marubozu', 'Bearish Marubozu',
  'Inside Bar', 'Bullish Outside Bar', 'Bearish Outside Bar',
  'Bullish Harami', 'Bearish Harami', 'Harami Cross',
  'Three Inside Up', 'Three Inside Down', 'Three Outside Up', 'Three Outside Down',
  'Morning Doji Star', 'Evening Doji Star', 'Rising Three Methods', 'Falling Three Methods',
  'Homing Pigeon', 'Matching Low', 'Stick Sandwich',
  'Bullish Separating Lines', 'Bearish Separating Lines',
  'Abandoned Baby (Bull)', 'Abandoned Baby (Bear)',
  'Bullish Kicker', 'Bearish Kicker', 'Spinning Top', 'High Wave',
  'Dragonfly Doji', 'Gravestone Doji', 'Long-Legged Doji',
  'Bullish Belt Hold', 'Bearish Belt Hold',
  'Bullish Three Line Strike', 'Bearish Three Line Strike',
  'Two Crows', 'Upside Gap Two Crows',
  'Advance Block', 'Deliberation',
  'Concealing Baby Swallow', 'Ladder Bottom',
  'Bullish Tri-Star', 'Bearish Tri-Star',
  'Unique Three River Bottom',
  'On-Neck Line', 'In-Neck Line', 'Thrusting Line',
  'Bullish Side-by-Side White Lines', 'Bearish Side-by-Side White Lines',
  'Bullish Hikkake', 'Bearish Hikkake',
  'Bullish Breakaway', 'Bearish Breakaway',
]

export type LabSignalDef =
  | { kind: 'candle'; name: string; series?: 'bar' | 'heikin'; dir: 'call' | 'put'; weight: number }
  | { kind: 'bar'; variant: 'wide-bull' | 'wide-bear'; atrK?: number; dir: 'call' | 'put'; weight: number }
  | {
      kind: 'ha'
      variant: 'flip-up' | 'flip-down' | 'streak-up' | 'streak-down' | 'strong-bull' | 'strong-bear'
      len?: number
      dir: 'call' | 'put'
      weight: number
    }
  | { kind: 'line'; variant: 'breakout-up' | 'breakout-down' | 'hh-hl' | 'lh-ll'; lookback?: number; dir: 'call' | 'put'; weight: number }
  | {
      kind: 'indicator'
      ind: string
      params?: Record<string, number>
      /** sub-selector for the generic indicator families (madist/osc0100/
       * oscpm100/oscz/trenddist/bandpos/volflow/levels) - mirrors
       * trading-core's IndicatorSignal.type, previously missing here. */
      type?: string
      /** 'between'/'outside' - a band test against [threshold, threshold2],
       * e.g. "rangezone > 0.05 AND rangezone < 0.07" expressed as ONE rule
       * (op:'between', threshold:0.05, threshold2:0.07) instead of two
       * separately-voting signals - mirrors trading-core's IndicatorSignal. */
      op: '>' | '<' | 'between' | 'outside'
      threshold: number
      threshold2?: number
      dir: 'call' | 'put'
      weight: number
    }
  | { kind: 'mtf'; factor: 5 | 15; dir: 'call' | 'put'; weight: number }
  | {
      /** Renko brick structure (mirrors trading-core's RenkoSignal - see
       * analytics/renko.ts). flip-* = trend reversed to this side within the
       * last `len` bricks (young reversal); streak-* = same-color run has
       * reached `len` bricks. Sized ATR-trailing per bar like the renko-flip
       * builtin, or a fixed brickSize when given. */
      kind: 'renko'
      variant: 'flip-up' | 'flip-down' | 'streak-up' | 'streak-down'
      len?: number
      atrPeriod?: number
      atrMult?: number
      brickSize?: number
      dir: 'call' | 'put'
      weight: number
    }
  | {
      /** Point & Figure breakout pattern (mirrors trading-core's PFSignal -
       * see analytics/pointfigure.ts). Fires ONLY on the bar that painted
       * the breakout box - stale patterns never vote. */
      kind: 'pf'
      variant: 'double-top-breakout' | 'double-bottom-breakdown' | 'triple-top-breakout' | 'triple-bottom-breakdown'
      atrPeriod?: number
      atrMult?: number
      boxSize?: number
      reversalBoxes?: number
      dir: 'call' | 'put'
      weight: number
    }
  | {
      /** One of the Signal Panel's chart-engine votes (mirrors trading-core's
       * EngineVoteSignal - see analytics/chartsignals.ts MINABLE_ENGINES).
       * The def fires on bars where that engine's scanner read points the
       * def's way; the lab mines these over deep history and survivors can
       * be deployed like any other learned signal. The OTC velocity
       * footprint is not minable (its tick buffer can't be rebuilt from
       * OHLC history). No params by design: the vote is the scanner's exact
       * math on its own 240-candle feed. */
      kind: 'engine'
      engine: 'renko' | 'pnf' | 'range' | 'tick' | 'footprint' | 'heikin' | 'candle'
      dir: 'call' | 'put'
      weight: number
    }
  | {
      /** AND/OR combination of DIFFERENT signal types into one voting unit
       * - e.g. "Range Sell Zone" AND "Wide Bear Bar" AND "RSI(14) > 70" only
       * counts when ALL (op:'and') or ANY (op:'or') member signals fire on
       * the same bar. Mirrors trading-core's GroupSignal. Member dir fields
       * are each member's own natural direction; the group's own dir/weight
       * is what actually votes. */
      kind: 'group'
      op: 'and' | 'or'
      signals: LabSignalDef[]
      dir: 'call' | 'put'
      weight: number
    }
  | {
      /** A full builtin strategy (trading-core's STRATEGIES registry - e.g.
       * "rsi-reversion", "trend-structure-pullback", the Markov/Kalman/MC
       * ones) used as ONE voting signal instead of traded standalone - lets
       * it be combined with the rest of the signal vocabulary, including
       * inside a GroupSignal. `params` are that strategy's own tunable
       * params (StrategyInfo.params/defaults); omitted keys use the
       * strategy's own defaults server-side. `dir` is which of the
       * strategy's own call/put outputs counts as active - its 'none' or
       * the opposite side never counts. */
      kind: 'builtin'
      id: string
      params?: Record<string, number | string>
      dir: 'call' | 'put'
      weight: number
    }

/** Port of trading-core's labelOf() (strategies/custom.ts) - same formatting,
 * kept in sync by hand since the two are separate deployables. Used to
 * display a human-readable name for both a measured LabSignalStat and a
 * template the user is about to add by hand in the manual strategy builder. */
export function labelOfSignal(s: LabSignalDef, strategies?: StrategyInfo[]): string {
  switch (s.kind) {
    case 'candle':
      return s.series === 'heikin' ? `${s.name} (HA)` : s.name
    case 'bar':
      return s.variant === 'wide-bull' ? 'Wide Bull Bar' : 'Wide Bear Bar'
    case 'ha':
      return (
        {
          'flip-up': 'HA Flip Up',
          'flip-down': 'HA Flip Down',
          'streak-up': 'HA Streak Up',
          'streak-down': 'HA Streak Down',
          'strong-bull': 'HA Strong Bull',
          'strong-bear': 'HA Strong Bear',
        }[s.variant] ?? s.variant
      )
    case 'line':
      return (
        {
          'breakout-up': `Breakout Up(${s.lookback ?? 20})`,
          'breakout-down': `Breakout Down(${s.lookback ?? 20})`,
          'hh-hl': 'Higher Highs & Lows',
          'lh-ll': 'Lower Highs & Lows',
        }[s.variant] ?? s.variant
      )
    case 'indicator': {
      // trendpullback/rangezone get real names - see trading-core's labelOf()
      // for why (otherwise they're nearly impossible to spot in a signal
      // list full of cryptic "ind op threshold" rows like everything else).
      if (s.ind === 'trendpullback') return s.dir === 'call' ? 'Trend Pullback (Bull Continuation)' : 'Trend Pullback (Bear Continuation)'
      if (s.ind === 'rangezone') return s.dir === 'call' ? 'Range Buy Zone' : 'Range Sell Zone'
      // order-flow (CLV-based approximation) families - see
      // trading-core's analytics/orderflow.ts and strategies/custom.ts labelOf()
      if (s.ind === 'ofdelta' || s.ind === 'ofcumdelta' || s.ind === 'ofpocdist' || s.ind === 'ofvapos') {
        const ofName = (
          {
            ofdelta: 'Delta (approx)',
            ofcumdelta: 'Cumulative Delta Slope (approx)',
            ofpocdist: 'POC Distance (approx)',
            ofvapos: 'Value Area Position (approx)',
          } as Record<string, string>
        )[s.ind]
        if (s.op === 'between' || s.op === 'outside') {
          const lo = Math.min(s.threshold, s.threshold2 ?? s.threshold)
          const hi = Math.max(s.threshold, s.threshold2 ?? s.threshold)
          return `${ofName} ${s.op} [${lo}, ${hi}]`
        }
        return `${ofName} ${s.op} ${s.threshold}`
      }
      if (s.ind === 'otcvdelta' || s.ind === 'otcvratio' || s.ind === 'otcstagn') {
        const name = ({ otcvdelta: 'OTC Tick Velocity Delta', otcvratio: 'OTC Tick Speed Ratio', otcstagn: 'OTC Cluster Stagnation' } as Record<string, string>)[s.ind]
        if (s.op === 'between' || s.op === 'outside') {
          const lo = Math.min(s.threshold, s.threshold2 ?? s.threshold)
          const hi = Math.max(s.threshold, s.threshold2 ?? s.threshold)
          return `${name} ${s.op} [${lo}, ${hi}]`
        }
        return `${name} ${s.op} ${s.threshold}`
      }
      const p = s.params ?? {}
      const pd = p.period ?? p.fast
      const tag = s.type ? `:${s.type}` : ''
      const name = `${s.ind}${tag}${Number.isFinite(pd) ? `(${pd})` : ''}`
      if (s.op === 'between' || s.op === 'outside') {
        const lo = Math.min(s.threshold, s.threshold2 ?? s.threshold)
        const hi = Math.max(s.threshold, s.threshold2 ?? s.threshold)
        return `${name} ${s.op} [${lo}, ${hi}]`
      }
      return `${name} ${s.op} ${s.threshold}`
    }
    case 'mtf':
      return `MTF ${s.factor}x Trend ${s.dir === 'call' ? 'Up' : 'Down'}`
    case 'renko':
      return (
        {
          'flip-up': 'Renko Flip Up',
          'flip-down': 'Renko Flip Down',
          'streak-up': `Renko Streak Up(${s.len ?? 3})`,
          'streak-down': `Renko Streak Down(${s.len ?? 3})`,
        }[s.variant] ?? s.variant
      )
    case 'pf':
      return (
        {
          'double-top-breakout': 'P&F Double Top Breakout',
          'double-bottom-breakdown': 'P&F Double Bottom Breakdown',
          'triple-top-breakout': 'P&F Triple Top Breakout',
          'triple-bottom-breakdown': 'P&F Triple Bottom Breakdown',
        }[s.variant] ?? s.variant
      )
    case 'engine': {
      // mirrors trading-core's ENGINE_LABEL (analytics/chartsignals.ts)
      const name = ({ renko: 'Renko', pnf: 'P&F', range: 'Range', tick: 'Tick', footprint: 'Footprint', heikin: 'H/A', candle: 'Candles' } as Record<string, string>)[s.engine] ?? s.engine
      return `${name} Vote (${s.dir === 'call' ? 'CALL' : 'PUT'})`
    }
    case 'group':
      return `(${s.signals.map((m) => labelOfSignal(m, strategies)).join(s.op === 'and' ? ' AND ' : ' OR ')})`
    case 'builtin': {
      const name = strategies?.find((st) => st.id === s.id)?.name ?? s.id
      return `${name} (${s.dir === 'call' ? 'CALL' : 'PUT'})`
    }
  }
}

/** Mirrors trading-core's lab.ts CANDIDATE_SIGNALS - the exact same
 * parametric vocabulary the learner mines, offered here as ready-made
 * templates for the manual strategy builder. Candlestick patterns aren't
 * listed (the learner discovers those by scanning live history; building one
 * by hand instead takes a free-typed pattern name - see the builder UI). */
export const SIGNAL_TEMPLATES: LabSignalDef[] = [
  { kind: 'mtf', factor: 5, dir: 'call', weight: 10 },
  { kind: 'mtf', factor: 5, dir: 'put', weight: 10 },
  { kind: 'mtf', factor: 15, dir: 'call', weight: 10 },
  { kind: 'mtf', factor: 15, dir: 'put', weight: 10 },
  { kind: 'bar', variant: 'wide-bull', atrK: 1.1, dir: 'call', weight: 10 },
  { kind: 'bar', variant: 'wide-bear', atrK: 1.1, dir: 'put', weight: 10 },
  { kind: 'ha', variant: 'flip-up', len: 2, dir: 'call', weight: 10 },
  { kind: 'ha', variant: 'flip-down', len: 2, dir: 'put', weight: 10 },
  { kind: 'ha', variant: 'streak-up', len: 3, dir: 'call', weight: 10 },
  { kind: 'ha', variant: 'streak-down', len: 3, dir: 'put', weight: 10 },
  { kind: 'ha', variant: 'strong-bull', dir: 'call', weight: 10 },
  { kind: 'ha', variant: 'strong-bear', dir: 'put', weight: 10 },
  // renko brick structures + P&F breakout patterns - mirror trading-core's
  // lab.ts CANDIDATE_SIGNALS additions (see analytics/renko.ts and
  // analytics/pointfigure.ts for the engines)
  { kind: 'renko', variant: 'flip-up', len: 2, dir: 'call', weight: 10 },
  { kind: 'renko', variant: 'flip-down', len: 2, dir: 'put', weight: 10 },
  { kind: 'renko', variant: 'streak-up', len: 3, dir: 'call', weight: 10 },
  { kind: 'renko', variant: 'streak-down', len: 3, dir: 'put', weight: 10 },
  { kind: 'pf', variant: 'double-top-breakout', dir: 'call', weight: 10 },
  { kind: 'pf', variant: 'double-bottom-breakdown', dir: 'put', weight: 10 },
  { kind: 'pf', variant: 'triple-top-breakout', dir: 'call', weight: 10 },
  { kind: 'pf', variant: 'triple-bottom-breakdown', dir: 'put', weight: 10 },
  // chart-engine votes - the Signal Panel's scanners as one minable signal
  // each (mirrors trading-core's lab.ts CANDIDATE_SIGNALS engine family; no
  // params by design - the vote IS the scanner's exact math). The OTC
  // velocity footprint can't be rebuilt from history and is absent.
  { kind: 'engine', engine: 'renko', dir: 'call', weight: 10 },
  { kind: 'engine', engine: 'renko', dir: 'put', weight: 10 },
  { kind: 'engine', engine: 'pnf', dir: 'call', weight: 10 },
  { kind: 'engine', engine: 'pnf', dir: 'put', weight: 10 },
  { kind: 'engine', engine: 'range', dir: 'call', weight: 10 },
  { kind: 'engine', engine: 'range', dir: 'put', weight: 10 },
  { kind: 'engine', engine: 'tick', dir: 'call', weight: 10 },
  { kind: 'engine', engine: 'tick', dir: 'put', weight: 10 },
  { kind: 'engine', engine: 'footprint', dir: 'call', weight: 10 },
  { kind: 'engine', engine: 'footprint', dir: 'put', weight: 10 },
  { kind: 'engine', engine: 'heikin', dir: 'call', weight: 10 },
  { kind: 'engine', engine: 'heikin', dir: 'put', weight: 10 },
  { kind: 'engine', engine: 'candle', dir: 'call', weight: 10 },
  { kind: 'engine', engine: 'candle', dir: 'put', weight: 10 },
  { kind: 'line', variant: 'breakout-up', lookback: 10, dir: 'call', weight: 10 },
  { kind: 'line', variant: 'breakout-down', lookback: 10, dir: 'put', weight: 10 },
  { kind: 'line', variant: 'breakout-up', lookback: 20, dir: 'call', weight: 10 },
  { kind: 'line', variant: 'breakout-down', lookback: 20, dir: 'put', weight: 10 },
  { kind: 'line', variant: 'hh-hl', lookback: 3, dir: 'call', weight: 10 },
  { kind: 'line', variant: 'lh-ll', lookback: 3, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'rsi', params: { period: 14 }, op: '<', threshold: 30, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'rsi', params: { period: 14 }, op: '<', threshold: 35, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'rsi', params: { period: 14 }, op: '>', threshold: 70, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'rsi', params: { period: 14 }, op: '>', threshold: 65, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'rsi', params: { period: 7 }, op: '<', threshold: 25, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'rsi', params: { period: 7 }, op: '>', threshold: 75, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'bbpos', params: { period: 20, mult: 2 }, op: '<', threshold: 0.05, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'bbpos', params: { period: 20, mult: 2 }, op: '>', threshold: 0.95, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'zscore', params: { period: 20 }, op: '<', threshold: -1.5, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'zscore', params: { period: 20 }, op: '>', threshold: 1.5, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'zscore', params: { period: 50 }, op: '<', threshold: -2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'zscore', params: { period: 50 }, op: '>', threshold: 2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'wickbias', op: '>', threshold: 0.45, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'wickbias', op: '<', threshold: -0.45, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'bodypos', op: '<', threshold: 0.15, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'bodypos', op: '>', threshold: 0.85, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'donchianpos', params: { period: 20 }, op: '>', threshold: 0.95, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'donchianpos', params: { period: 20 }, op: '<', threshold: 0.05, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'macdz', op: '>', threshold: 0.4, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'macdz', op: '<', threshold: -0.4, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'slope', params: { period: 20 }, op: '>', threshold: 0.35, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'slope', params: { period: 20 }, op: '<', threshold: -0.35, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'streak', op: '>', threshold: 2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'streak', op: '<', threshold: -2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'emasign', params: { fast: 9, slow: 21 }, op: '>', threshold: 0.5, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'emasign', params: { fast: 9, slow: 21 }, op: '<', threshold: -0.5, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'hadist', op: '>', threshold: 0.6, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'hadist', op: '<', threshold: -0.6, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'psar', params: { afStep: 0.02, afMax: 0.2 }, op: '>', threshold: 0.1, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'psar', params: { afStep: 0.02, afMax: 0.2 }, op: '<', threshold: -0.1, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'psar', params: { afStep: 0.01, afMax: 0.15 }, op: '>', threshold: 0.05, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'psar', params: { afStep: 0.01, afMax: 0.15 }, op: '<', threshold: -0.05, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'fractal', params: { left: 2, right: 2 }, op: '>', threshold: 0.05, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'fractal', params: { left: 2, right: 2 }, op: '<', threshold: -0.05, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'fractal', params: { left: 3, right: 3 }, op: '>', threshold: 0.1, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'fractal', params: { left: 3, right: 3 }, op: '<', threshold: -0.1, dir: 'put', weight: 10 },
  // Trending-market pullback (swing HH/HL or LH/LL structure + pullback near
  // the last confirmed swing point) and ranging-market buy/sell zone - mirror
  // trading-core's analytics/structure.ts, added to the Lab's vocabulary so
  // these can be learned per-pair (not just the fixed builtin strategy).
  { kind: 'indicator', ind: 'trendpullback', params: { pivotFlank: 3, pullbackAtr: 0.75, minLegAtr: 2 }, op: '>', threshold: 0.05, dir: 'call', weight: 12 },
  { kind: 'indicator', ind: 'trendpullback', params: { pivotFlank: 3, pullbackAtr: 0.75, minLegAtr: 2 }, op: '<', threshold: -0.05, dir: 'put', weight: 12 },
  { kind: 'indicator', ind: 'trendpullback', params: { pivotFlank: 5, pullbackAtr: 1, minLegAtr: 3 }, op: '>', threshold: 0.05, dir: 'call', weight: 12 },
  { kind: 'indicator', ind: 'trendpullback', params: { pivotFlank: 5, pullbackAtr: 1, minLegAtr: 3 }, op: '<', threshold: -0.05, dir: 'put', weight: 12 },
  { kind: 'indicator', ind: 'rangezone', params: { window: 40, rangeThreshold: 0.35, zoneAtr: 0.4 }, op: '>', threshold: 0.05, dir: 'call', weight: 12 },
  { kind: 'indicator', ind: 'rangezone', params: { window: 40, rangeThreshold: 0.35, zoneAtr: 0.4 }, op: '<', threshold: -0.05, dir: 'put', weight: 12 },
  { kind: 'indicator', ind: 'rangezone', params: { window: 60, rangeThreshold: 0.25, zoneAtr: 0.5 }, op: '>', threshold: 0.05, dir: 'call', weight: 12 },
  { kind: 'indicator', ind: 'rangezone', params: { window: 60, rangeThreshold: 0.25, zoneAtr: 0.5 }, op: '<', threshold: -0.05, dir: 'put', weight: 12 },
  { kind: 'indicator', ind: 'madist', type: 'hma', params: { period: 20 }, op: '>', threshold: 0.2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'madist', type: 'hma', params: { period: 20 }, op: '<', threshold: -0.2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'madist', type: 'kama', params: { period: 10 }, op: '>', threshold: 0.2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'madist', type: 'kama', params: { period: 10 }, op: '<', threshold: -0.2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'madist', type: 'tema', params: { period: 20 }, op: '>', threshold: 0.2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'madist', type: 'tema', params: { period: 20 }, op: '<', threshold: -0.2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'madist', type: 'vwma', params: { period: 20 }, op: '>', threshold: 0.2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'madist', type: 'vwma', params: { period: 20 }, op: '<', threshold: -0.2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'stochk', params: { period: 14 }, op: '<', threshold: 20, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'stochk', params: { period: 14 }, op: '>', threshold: 80, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'willr', params: { period: 14 }, op: '<', threshold: 20, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'willr', params: { period: 14 }, op: '>', threshold: 80, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'mfi', params: { period: 14 }, op: '<', threshold: 20, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'mfi', params: { period: 14 }, op: '>', threshold: 80, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'aroonup', params: { period: 14 }, op: '>', threshold: 90, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'osc0100', type: 'aroondown', params: { period: 14 }, op: '>', threshold: 90, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'oscpm100', type: 'cci', params: { period: 20 }, op: '<', threshold: -100, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'oscpm100', type: 'cci', params: { period: 20 }, op: '>', threshold: 100, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'oscpm100', type: 'cmo', params: { period: 14 }, op: '<', threshold: -50, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'oscpm100', type: 'cmo', params: { period: 14 }, op: '>', threshold: 50, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'oscpm100', type: 'tsi', op: '<', threshold: -25, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'oscpm100', type: 'tsi', op: '>', threshold: 25, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'oscz', type: 'roc', params: { period: 12 }, op: '>', threshold: 0.5, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'oscz', type: 'roc', params: { period: 12 }, op: '<', threshold: -0.5, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'oscz', type: 'fisher', params: { period: 9 }, op: '<', threshold: -1.5, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'oscz', type: 'fisher', params: { period: 9 }, op: '>', threshold: 1.5, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'oscz', type: 'awesomeosc', op: '>', threshold: 0.2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'oscz', type: 'awesomeosc', op: '<', threshold: -0.2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'trenddist', type: 'supertrend', params: { period: 10, mult: 3 }, op: '>', threshold: 0.1, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'trenddist', type: 'supertrend', params: { period: 10, mult: 3 }, op: '<', threshold: -0.1, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'trenddist', type: 'ichimoku', op: '>', threshold: 0.1, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'trenddist', type: 'ichimoku', op: '<', threshold: -0.1, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'bandpos', type: 'keltner', params: { period: 20 }, op: '<', threshold: 0.05, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'bandpos', type: 'keltner', params: { period: 20 }, op: '>', threshold: 0.95, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'volflow', type: 'cmf', params: { period: 20 }, op: '>', threshold: 0.1, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'volflow', type: 'cmf', params: { period: 20 }, op: '<', threshold: -0.1, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'volflow', type: 'vwapdist', op: '>', threshold: 0.2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'volflow', type: 'vwapdist', op: '<', threshold: -0.2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'levels', type: 'pivot', op: '>', threshold: 0.3, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'levels', type: 'pivot', op: '<', threshold: -0.3, dir: 'put', weight: 10 },
  // order flow (CLV-based approximation - see analytics/orderflow.ts; no
  // real tick/order-book data exists on this platform)
  { kind: 'indicator', ind: 'ofdelta', params: { period: 20 }, op: '>', threshold: 1, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'ofdelta', params: { period: 20 }, op: '<', threshold: -1, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'ofcumdelta', params: { lookback: 10, period: 20 }, op: '>', threshold: 1, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'ofcumdelta', params: { lookback: 10, period: 20 }, op: '<', threshold: -1, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'ofpocdist', params: { period: 40 }, op: '<', threshold: -1.2, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'ofpocdist', params: { period: 40 }, op: '>', threshold: 1.2, dir: 'put', weight: 10 },
  { kind: 'indicator', ind: 'ofvapos', params: { period: 40 }, op: '>', threshold: 1.05, dir: 'call', weight: 10 },
  { kind: 'indicator', ind: 'ofvapos', params: { period: 40 }, op: '<', threshold: -0.05, dir: 'put', weight: 10 },
  // OTC micro-tick velocity footprint family (kernel analytics/otcfootprint.ts)
  { kind: 'indicator', ind: 'otcvdelta', params: { period: 20 }, op: '>', threshold: 1, dir: 'call', weight: 11 },
  { kind: 'indicator', ind: 'otcvdelta', params: { period: 20 }, op: '<', threshold: -1, dir: 'put', weight: 11 },
  { kind: 'indicator', ind: 'otcvratio', params: { period: 20 }, op: '>', threshold: 1, dir: 'call', weight: 11 },
  { kind: 'indicator', ind: 'otcvratio', params: { period: 20 }, op: '<', threshold: -1, dir: 'put', weight: 11 },
  { kind: 'indicator', ind: 'otcstagn', params: { period: 20 }, op: '>', threshold: 1, dir: 'call', weight: 11 },
  { kind: 'indicator', ind: 'otcstagn', params: { period: 20 }, op: '<', threshold: -1, dir: 'put', weight: 11 },
]

export interface LabSpec {
  name: string
  description?: string
  signals: LabSignalDef[]
  minScore: number
  minVotes: number
  horizon: number
  /** candle basis the signals read: raw (default), Heiken-Ashi, or Kalman-smoothed */
  basis?: 'candles' | 'heikin' | 'kalman' | 'typical' | 'smoothed'
  /** Meta-Strategy Lab's own script language (MSL), addressing this spec's
   * signal vocabulary via strategies/signalscript.ts's resolver functions
   * (candle/bar/ha/line/renko/pf/indicator/mtf/builtinSig/engine) instead
   * of `signals`. Wins over signals[] when present - same convention
   * MetaStrategySpec's own script field uses. */
  script?: string
}

export interface LabSignalStat {
  key: string
  kind: LabSignalDef['kind']
  label: string
  dir: 'call' | 'put'
  n: number
  wins: number
  winRate: number
  edgePts: number
  edgeLB: number
  weight: number
  selected: boolean
  /** full definition this stat was measured from - lets the UI compose a
   * spec out of any manually-checked subset, not just the auto-selected one */
  def: LabSignalDef
}

export interface LabSimMetrics {
  trades: number
  wins: number
  losses: number
  winRate: number
  netPnl: number
  profitFactor: number
  maxDrawdown: number
  expectancy: number
  winRateCiLow: number
  winRateCiHigh: number
  lowSample: boolean
}

export type LabRegime = 'TRENDING' | 'RANGING' | 'VOLATILE' | 'MIXED'

export interface LabLearnResult {
  ok: boolean
  asset: string
  tf: Timeframe
  basis: 'candles' | 'heikin' | 'kalman' | 'typical' | 'smoothed'
  candlesTested: number
  horizon: number
  minSamples: number
  minEdge: number
  breakevenWinRate: number
  signals: LabSignalStat[]
  spec: LabSpec | null
  calibration: { thresholds: { minScore: number; trades: number; winRate: number }[]; chosen: number; votes: number }
  backtest: LabSimMetrics | null
  holdout: LabSimMetrics | null
  holdoutFolds: LabSimMetrics[]
  foldsProfitable: number
  confluenceWeak: boolean
  regime: LabRegime
  note: string
  error?: string
}

export interface LabStrategyRow {
  id: string
  spec: LabSpec
  asset: string
  tf: string
  stats: { backtest?: LabSimMetrics; holdout?: LabSimMetrics; breakeven?: number; decayed?: boolean; decayedTs?: number } | null
  createdTs: number
  updatedTs: number
}

// ---------- calibration & research gate ----------

export interface CalibrationBucket {
  rangeLabel: string
  predictedMid: number
  n: number
  wins: number
  realizedWinRate: number
}

export interface CalibrationReport {
  n: number
  excluded: number
  byConfidence: CalibrationBucket[]
  byMarkovProb: CalibrationBucket[]
  brierConfidence: number | null
  brierMarkov: number | null
  note: string
}

/** One (asset, tf, strategy) walk-forward verdict, as saved by POST
 * /walkforward and read back by GET /validation - the research gate
 * bot_create/bot_toggle check before arming a bot. */
export interface ValidationVerdict {
  verdict: 'robust' | 'weak' | 'failed'
  oosNet: number
  isNet: number
  winRate: number
  efficiencyPct: number
  folds: number
  foldsProfitable: number
  totalTrades: number
  ts: number // unix SECONDS
}

export interface ValidationRow extends ValidationVerdict {
  asset: string
  tf: string
  strategyId: string
}

export interface JournalGroupRow {
  key: string
  trades: number
  wins: number
  pnl: number
  winRate: number
}

export interface JournalSummary {
  scope: string
  overall: {
    trades: number
    wins: number
    losses: number
    winRate: number
    netPnl: number
    profitFactor: number
    bestTrade: number
    worstTrade: number
    avgWin: number
    avgLoss: number
  }
  curve: { ts: number; equity: number }[]
  byStrategy: JournalGroupRow[]
  byOrigin: JournalGroupRow[]
  byAsset: JournalGroupRow[]
  byKind: JournalGroupRow[]
  bySide: JournalGroupRow[]
  recent: Position[]
  /** not-yet-settled trades of the same scope (newest first) */
  open?: Position[]
}

export interface BacktestResult {
  strategy: string
  asset: string
  tf: Timeframe
  mode: 'binary' | 'spot'
  candlesTested: number
  trades: { ts: number; entryTs?: number; side: string; entry: number; exit: number; amount: number; pnl: number; status: string }[]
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
    winRateCiLow: number
    winRateCiHigh: number
    lowSample: boolean
    /** Same metrics, split by which side the trade actually was - a
     * strategy's blended win rate can hide one that's genuinely good on
     * CALLs and a coin-flip (or worse) on PUTs, which matters once it gets
     * combined into an AI Lab group with a chosen dir. */
    byDirection: {
      call: { trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
      put: { trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
    }
  }
  // Present only when a compounding stakePlan was sent: how many times a
  // stopOnLoss cycle ended and the backtest auto-reseeded at base to keep
  // walking the rest of history (a live bot would instead stand down for
  // bot_restart).
  compoundCycles?: number
  /** when this strategy wins / loses, by ENTRY hour, weekday and session (binary runs) */
  timeStats?: TimeStats
  /** echo of the day/time/session filter the run applied + how many signals it skipped */
  timeFilter?: BacktestTimeFilter & { skipped: number }
  /** echo of the regime filter the run applied + how many signals it skipped */
  regimeFilter?: { wants: ('up' | 'down' | 'range' | 'reverse')[]; skipped: number }
}

export type SessionId = 'asia' | 'london' | 'overlap' | 'newyork' | 'late'
/** Which signals a Backtest Lab run may take. Empty/undefined = all. Weekdays 0 = Sunday; hours 0-23 (hourFrom > hourTo wraps midnight); utcOffsetHours shifts the clock. */
export interface BacktestTimeFilter {
  days?: number[]
  sessions?: SessionId[]
  hourFrom?: number
  hourTo?: number
  utcOffsetHours?: number
}
export interface TimeSlice { key: string; label: string; trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
export interface TimeStats {
  utcOffsetHours: number
  byHour: TimeSlice[]
  byWeekday: TimeSlice[]
  bySession: TimeSlice[]
  grid: Array<{ dow: number; hour: number; trades: number; wins: number; losses: number; winRate: number }>
}

// Mirrors mini-services/trading-core's autopilot.ts StakePlan - the SAME
// shape bot_create/compound_plan use, so a config tuned in Backtest Lab can
// be pasted straight into a bot without translation.
export interface StakePlan {
  kind: 'compound'
  base: number
  rollPct?: number
  maxStake?: number
  payoutCap?: number
  stopOnLoss?: boolean
  periods?: number
  deriskAfter?: number
  deriskPct?: number
  onComplete?: 'halt' | 'reseed'
  reseedLimit?: number
  lossReseedLimit?: number
}

// ---------- research: optimizer / walk-forward / asset sweep ----------

export type ResearchObjective = 'netPnl' | 'sharpe' | 'profitFactor' | 'winRate' | 'expectancy'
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
  winRateCiLow: number
  winRateCiHigh: number
  lowSample: boolean
  /** Same metrics split by call/put - a combo/fold/asset's blended win rate
   * can hide a strategy that's only actually good on one side. */
  byDirection: {
    call: { trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
    put: { trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }
  }
}

export interface OptRow {
  params: Record<string, number | string>
  metrics: FastMetrics
  score: number
  rank: number
  verified: boolean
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
  objective: ResearchObjective
  totalCombos: number
  evaluated: number
  skipped: number
  elapsedMs: number
  ranked: OptRow[]
  heatmap: HeatmapData | null
  best: OptRow | null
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
  objective: ResearchObjective
  folds: WalkForwardFold[]
  oos: FastMetrics
  isNet: number
  oosNet: number
  efficiencyPct: number
  foldsProfitable: number
  bestParams: Record<string, number | string>
  elapsedMs: number
}

export interface SweepRow {
  asset: string
  category: string
  open: boolean
  payout: number
  metrics: FastMetrics
  score: number
  // % of tested candles backed by REAL archived bars vs the market
  // simulator's deterministic synthetic fill (null if the backend didn't
  // compute it). A thin/not-yet-live instrument scoring too well is often
  // the strategy re-detecting the simulator's own generative process, not a
  // real edge - see store.archiveBounds on the kernel side.
  liveDataPct: number | null
}

export interface SweepResult {
  strategy: string
  tf: Timeframe
  params: Record<string, number | string>
  objective: ResearchObjective
  tested: number
  skipped: number
  elapsedMs: number
  rows: SweepRow[]
  sharedWindow: { start: number; end: number } | null
}

export interface AlertRow {
  level: 'info' | 'warn' | 'danger' | 'success'
  message: string
  ts: number
}

// ---------- discovery: screener + alert rules ----------

export type AlertMetric =
  | 'price_above'
  | 'price_below'
  | 'score_call'
  | 'score_put'
  | 'score_abs'
  | 'rsi_above'
  | 'rsi_below'
  | 'adx_above'
  | 'atr_above'
  | 'regime'
  | 'pattern_bull'
  | 'pattern_bear'

export interface AlertMetricDef {
  metric: AlertMetric
  label: string
  needsValue: boolean
  hint: string
}

export interface AlertRule {
  id: string
  name: string
  enabled: boolean
  asset: string
  tf: Timeframe
  metric: AlertMetric
  value?: number
  note?: string
  cooldownSec: number
  oneShot: boolean
  lastFiredTs?: number
  fires: number
}

export interface ScreenRow {
  asset: string
  name: string
  category: AssetCategory
  otc: boolean
  tf: Timeframe
  price: number
  score: number
  direction: 'call' | 'put' | 'none'
  confidence: number
  pUp: number
  regime: 'bull' | 'bear' | 'range' | 'chop'
  ouZ: number
  ouHalfLife: number
  ouMeanReverting: boolean
  ouTStat: number
  rsi: number
  adx: number
  atrPct: number
  hurst: number
  changePct: number
  payout: number
  topPattern: { name: string; direction: string; reliability: number } | null
  ts: number
  computedTs: number
}

/** One pair's full Confluence Signal read, market-wide - the exact
 * CompositeSignal the single-asset panel (SignalPanel.tsx) shows for one pair
 * (same `factors` breakdown: EMA Stack, ADX/DI, Supertrend, RSI, Markov P(up),
 * Hurst, Kalman/OU Stretch, Pattern Bias, etc.), plus list metadata. This is
 * NOT a ScreenRow - it carries no screener-derived scalars (rsi/adx/regime/
 * hurst/ouZ/pUp/topPattern), only the real factor votes. */
export interface ConfluenceRow {
  asset: string
  name: string
  category: AssetCategory
  otc: boolean
  tf: Timeframe
  price: number
  score: number
  direction: 'call' | 'put' | 'none'
  confidence: number
  factors: Factor[]
  payout: number
  ts: number
  computedTs: number
  /** closed bars this CALL/PUT has been standing when the row was scored (0 = just appeared) */
  age?: number
  /** closed bars the row lags the newest closed candle */
  behind?: number
  /** CALL/PUT still new: age + behind within the server's freshBars */
  fresh?: boolean
}

export interface ScreenerStatus {
  /** false while the scanner is paused */
  enabled?: boolean
  pairs: number
  tfs: Timeframe[]
  category: string
  queue: number
  stale: number
  instruments: number
  lastSweepTs: number
  sweeping: boolean
  uptimeSec: number
}

// ---------- OS mode (human-in-the-loop governor) ----------

export type OsMode = 'human' | 'auto'

export interface AutoTraderConfig {
  enabled: boolean
  signalSource: 'cointegration' | 'triangulation' | 'adx-pattern-bias' | 'pair-signal' | 'shock-pressure' | 'poc-triple-confirm' | 'oracle-fusion' | 'tempo' | 'accute' | 'strategy' | 'chartsignals' | 'leadlag' | 'meta-strategy'
  tf: Timeframe
  /** The trade's own expiry, as a timeframe - SEPARATE from `tf` (which
   * candles signals are read from). Unset = old behavior (expiry tracks tf
   * 1:1, i.e. exactly one bar). Set to decouple them, e.g. read signals on
   * '1m' but let each trade run '5m' before it settles. */
  /** Exact binary/turbo expiry in whole minutes (1,2,3,4,5,15,30,45,60). null/undefined = use expiryTf / bars. */
  expiryMin?: number | null
  expiryTf?: Timeframe
  /** Instrument type to trade. Undefined/unset = 'binary' (the historical
   * behavior). 'blitz'/'digital' settle on `expirySec` instead of
   * expiryTf's bar math; 'turbo' reuses expiryTf/bars exactly like binary;
   * 'cfd' has no expiry at all (tp/sl-based). */
  kind?: TradeKind
  /** Explicit wall-clock expiry in seconds - only read for kind 'blitz'
   * (1-60s) or 'digital' (60-86400s). Undefined = kind default (15s blitz,
   * 300s digital). */
  expirySec?: number
  stake: number
  minScore: number
  minConfidence: number
  cointegrationZEntry: number
  cointegrationMaxHalfLife: number
  triangulationZEntry: number
  /** strategy source: id from the combined Strategy Lab catalog (builtin id,
   * or "custom:<id>" for an AI Lab-learned spec) - same as a bot's strategyId.
   * @deprecated superseded by strategyIds; kept for older saved configs. */
  strategyId?: string
  /** meta-strategy source: which saved panel-combinator spec (id
   * "meta:<slug>") to trade - see the Meta-Strategy panel/section above. */
  metaStrategyId?: string
  /** strategy source: one or more ids to trade. One id = that single
   * strategy (score-gated only). Two+ = an ENSEMBLE - every member votes,
   * the majority direction wins, and minConfidence is reused as the
   * minimum agreement % the majority must reach. */
  strategyIds?: string[]
  /** How a 2+-member strategyIds pool combines into one signal per pair.
   * 'ensemble' (default) - every member votes, majority wins. 'best' - the
   * OS's own auto-learn: for each candidate pair, trades whichever pool
   * member has the strongest PROVEN (Wilson-lower-bound, from its own
   * settled trades on that exact pair) win rate, falling back to raw score
   * for members still building a record. */
  strategyPickMode?: 'ensemble' | 'best'
  /** Only matters with strategyPickMode 'best'. true = ranks the FULL
   * builtin + AI Lab catalog per pair (not just manually-picked
   * strategyIds) and periodically mines new AI Lab specs for pairs without
   * a fresh one yet. Default false. */
  autoDiscover?: boolean
  /** Per-strategy param overrides, keyed by strategy id - same shape as a
   * bot's own params. Ignored for an AI Lab "custom:<id>" spec. */
  strategyParams?: Record<string, Record<string, number | string>>
  /** Per-pair strategy pin, keyed by exact ticker - "for THIS pair always
   * use THIS strategy", bypassing the global strategyIds/ensemble/best pool
   * entirely for that pair. A pair with no entry here keeps using the
   * global pool unchanged. If the pinned id no longer resolves, that pair
   * sits out rather than falling back to the pool. */
  pairStrategy?: Record<string, string>
  /** Direction pin: "for every CALL use THIS strategy, for every PUT use
   * THIS one" - the direction analog of pairStrategy above. Either key may
   * be set alone (the other side keeps using the global pool) or both. A
   * pair's own pairStrategy pin, if it has one, still wins over this. */
  directionStrategy?: { call?: string; put?: string }
  direction: 'both' | 'call' | 'put'
  /** Instead of always locking onto the single highest-ranked qualifying
   * pair every tick, collect the top N qualifying candidates this tick and
   * pick ONE at random - spreads trades across what's genuinely in the
   * "best range" instead of one pair (whose score moves slowly between 10s
   * ticks) monopolizing every slot for minutes on end. 1 (default/unset) =
   * original strict-best behavior. Only affects the 'screener' and
   * 'strategy' sources, which already rank/score the whole pool. */
  pickVariety?: number
  maxOpen: number
  cooldownSec: number
  paceSec: number
  dailyProfitTarget: number
  dailyLossLimit: number
  /** Empty = global (every open instrument, any signalSource). Non-empty =
   * gated by watchlistMode. */
  watchlist: string[]
  /** 'only' (default when unset) = trade ONLY the watchlist tickers. 'exclude'
   * = trade every open instrument EXCEPT the watchlist tickers - a deny-list. */
  watchlistMode?: 'only' | 'exclude'
  /** Market-scope separation: 'all' (default) = real and -OTC feeds alike,
   * 'real' = REAL exchange-traded feeds only, 'otc' = broker-generated -OTC
   * feeds only. Keeps a config built for one feed family from ever firing on
   * the other. */
  marketScope?: 'all' | 'real' | 'otc'
  /** regime filter: only pairs currently in these regimes are fed to the strategy (empty = off) */
  regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]
  regimeTf?: string
  /** Scales the stake with signal confidence (0.5x-1.5x) instead of a flat
   * `stake` every trade. Default false. */
  smartStaking?: boolean
  /** Blocks opening a new position in a pair correlated with one already
   * open (same FX-major/metals/crypto group), not just raw maxOpen count.
   * Default true. */
  correlationGuard?: boolean
  /** how pairs are found: 'all' = every open pair in rotating windows; 'setups' = only pairs the Trading Plan scan rates favourable; 'best' = the Signal tab's Best Pairs board */
  poolMode?: 'all' | 'setups' | 'best'
  /** pairs evaluated per tick (10-150) */
  scanBatch?: number
  /** how often the Trading Plan scan is redone, seconds (5-600) */
  setupScanSec?: number
  /** minimum plan-setup quality 0-100 for poolMode 'setups' */
  setupMinQuality?: number
  /** Benches a (strategy, pair) combo after 3+ consecutive losses, cooldown
   * growing with streak length. Default true. */
  streakBreaker?: boolean
  /** Stands aside on non-OTC pairs during the 21:00-23:00 UTC thin-liquidity
   * window. Default false. */
  avoidDeadHours?: boolean
  /** PAYOUT FLOOR (the EV gate): never place a trade when the pair's live
   * binary payout is below this percent (0 = off, kernel default 70).
   * Breakeven at payout p is 1/(1+p) - the one lever that provably moves EV. */
  minPayoutPct?: number
  /** Vol-spike gate: 'avoid-volatile' stands a pair down while the 4-way
   * regime classifier reads VOLATILE for it (garchVol > 1.6x ewmaVol).
   * Default 'off'. */
  volGate?: 'off' | 'avoid-volatile'
  /** Optional compounding plan - same StakePlan shape as a bot's. undefined =
   * fixed `stake` every trade. null (in a patch) = explicitly Fixed: clears a saved plan. */
  stakePlan?: StakePlan | null
  /** Server-persisted roll state (read-only from the client - the server
   * is the only writer; informational for the dialog/strip). */
  planState?: { pot: number; rollN: number; restarts: number; reseedCount?: number; lossReseedCount?: number; halted: boolean; complete: boolean }
}

// ---------- Meta Trader (plugins/metatrader.ts) ----------
// "Like the auto-trader, but without its frictions" per direct instruction:
// one flat stake, no cooldown/pacing/payout-floor/vol-gate/OTC-guard/daily-
// limits/streak-breaker - the one quality gate it keeps is Min confidence.
// Still fully subject to the kill switch/risk manager (ExecutionService
// enforces those for every caller) and to the same global OS mode switch
// the auto-trader and bots obey.

export type MetaTraderSource =
  | 'meta-strategy'
  | 'oracle'
  | 'next-expiry'
  | 'accute'
  | 'smc'
  | 'smc-fvg'
  | 'smc-ifvg'
  | 'smc-order-block'
  | 'smc-breaker-block'
  | 'smc-liquidity-sweep'
  | 'smc-bos'
  | 'smc-choch'
  | 'smc-ote'
  | 'smc-krm'
  | 'smc-supply-demand'
  | 'smc-support-resistance'
  | 'smc-breakout'
  | 'smc-crt'
  | 'smc-power-of-3'
  | 'smc-silver-bullet'
  | 'renko-smc'
  | 'renko-smc-majority'

/** Every Meta Trader signal source, in the same order the kernel's own
 * META_TRADER_SOURCES array lists them (plugins/metatrader.ts) - exported
 * here so any panel (AutopilotPanel's picker, MetaStrategyPanel's "all
 * strats" list) can enumerate them without duplicating the list. */
export const ALL_META_TRADER_SOURCES: readonly MetaTraderSource[] = [
  'meta-strategy',
  'oracle',
  'next-expiry',
  'accute',
  'smc',
  'smc-fvg',
  'smc-ifvg',
  'smc-order-block',
  'smc-breaker-block',
  'smc-liquidity-sweep',
  'smc-bos',
  'smc-choch',
  'smc-ote',
  'smc-krm',
  'smc-supply-demand',
  'smc-support-resistance',
  'smc-breakout',
  'smc-crt',
  'smc-power-of-3',
  'smc-silver-bullet',
  'renko-smc',
  'renko-smc-majority',
]

export const META_TRADER_SOURCE_LABELS: Record<MetaTraderSource, string> = {
  'meta-strategy': 'Meta-Strategy',
  oracle: 'Oracle',
  'next-expiry': 'Next-Expiry Oracle',
  accute: 'Accute',
  smc: 'SMC (now)',
  'smc-fvg': 'SMC: FVG',
  'smc-ifvg': 'SMC: IFVG',
  'smc-order-block': 'SMC: Order Block',
  'smc-breaker-block': 'SMC: Breaker Block',
  'smc-liquidity-sweep': 'SMC: Liquidity Sweep',
  'smc-bos': 'SMC: BOS',
  'smc-choch': 'SMC: CHoCH',
  'smc-ote': 'SMC: OTE',
  'smc-krm': 'SMC: KRM',
  'smc-supply-demand': 'SMC: Supply & Demand',
  'smc-support-resistance': 'SMC: Support & Resistance',
  'smc-breakout': 'SMC: Breakout',
  'smc-crt': 'SMC: CRT',
  'smc-power-of-3': 'SMC: Power of 3',
  'smc-silver-bullet': 'SMC: Silver Bullet',
  'renko-smc': 'Renko + SMC confluence (any agrees)',
  'renko-smc-majority': 'Renko + SMC confluence (majority)',
}

export interface MetaStakePlan {
  kind: 'compound'
  base: number
  rollPct?: number
  payoutCap?: number
  stopOnLoss?: boolean
}

export interface MetaTraderConfig {
  enabled: boolean
  signalSource: MetaTraderSource
  /** only meaningful when signalSource === 'meta-strategy'. */
  metaStrategyId?: string
  tf: Timeframe
  direction: 'call' | 'put' | 'both'
  minConfidence: number
  stake: number
  maxOpen: number
  kind: TradeKind
  /** trade's own expiry as a timeframe, separate from `tf` - undefined
   * tracks `tf` 1:1 (1 bar). Only meaningful for binary/turbo. */
  /** Exact binary/turbo expiry in whole minutes (1,2,3,4,5,15,30,45,60). null/undefined = use expiryTf / bars. */
  expiryMin?: number | null
  expiryTf?: Timeframe
  /** wall-clock expiry in seconds - only read for kind 'blitz'/'digital'. */
  expirySec?: number
  marketScope: 'all' | 'real' | 'otc'
  /** regime filter: only pairs currently in these regimes are fed to the strategy (empty = off) */
  regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]
  regimeTf?: string
  /** per-asset cooldown in seconds after a placed trade - no hard floor. */
  cooldownSec: number
  /** global cooldown: no new trade on any pair for this many seconds after the last one (0 = off) */
  globalCooldownSec: number
  /** use the strategy script's own `expiry = <minutes>` for each order instead of the fixed expiry (off by default) */
  useScriptExpiry?: boolean
  /** trade whenever the strategy signals, not only on a fresh edge (for strategies whose signal stays on) */
  levelTrigger?: boolean
  /** null = explicitly Fixed (clears a saved compounding plan); omitted = unchanged */
  stakePlan?: MetaStakePlan | null
  /** explicit watchlist override - undefined/empty = the same liquid-first
   * default pool, market-wide. Set = scan ONLY these tickers. Same
   * override Omni Trader's own `assets` field already has. */
  assets?: string[]
  /** how pairs are found: 'all' = every open pair in rotating windows; 'setups' = only pairs the Trading Plan scan rates favourable; 'best' = the Signal tab's Best Pairs board */
  poolMode?: 'all' | 'setups' | 'best'
  /** pairs evaluated per tick (10-150) */
  scanBatch?: number
  /** how often the Trading Plan scan is redone, seconds (5-600) */
  setupScanSec?: number
  /** minimum plan-setup quality 0-100 for poolMode 'setups' */
  setupMinQuality?: number
  correlationGuard?: boolean
}

export interface MetaTraderRuntime {
  trades: number
  wins: number
  losses: number
  pnlTotal: number
  openCount: number
  lastTradeTs: number
  lastAction?: string
  lastRejection?: string
  pot: number
  rollN: number
  halted: boolean
}

/** pairs a trader may trade right now (after feed family / regime filter / watchlist / pool mode) and how many it checks per tick */
export interface TraderPoolInfo { size: number; batch: number; mode: string }

/** what a trader's last sweep did: shown as the "sweep ·" line under the Auto / Meta / Omni trader strips */
export interface SweepDiag { ts: number; pool: number; evaluated: number; thrown: number; scriptErrors: number; signals: number; firstError: string; note: string; noLive?: number; funnel?: string; stale?: number }

export interface MetaTraderStatus {
  pool?: TraderPoolInfo
  diag?: SweepDiag | null
  enabled: boolean
  mode: OsMode
  active: boolean
  config: MetaTraderConfig
  runtime: MetaTraderRuntime
  sources: readonly MetaTraderSource[]
}

// ---------- Omni Trader ----------
// IQAIR//OS - the 4th execution engine (plugins/omnitrader.ts), built
// specifically for strategies whose entry signal is sub-bar/tick-time
// reactive - Autopilot/Meta Trader/the OS auto-trader all evaluate on
// CLOSED candles only, so none of them can express "tick velocity
// collapses then bursts the other way, all within one still-forming
// candle." Trades exactly one saved SCRIPT meta-strategy spec on its own
// tight wall-clock poll loop (default 2s, 1-10s range), feeding the
// currently-forming bar (live()) and the real tick buffer (tick.*/foot.*)
// into it alongside the normal closed-bar reads. Same account-level floor
// as every other engine (kill switch/risk manager/OS mode gate) - "a
// faster loop" is its only difference from Meta Trader, never freedom from
// those. No signalSource picker (always meta-strategy) and no stakePlan -
// kept deliberately simpler than Meta Trader's own config shape.

export interface OmniTraderConfig {
  enabled: boolean
  /** MUST resolve to a SCRIPT meta-strategy spec (built with a script in
   * the Meta-Strategy tab, not conditions) - a conditions-built spec id
   * evaluates but never fires (evaluateLive() fails it closed). */
  metaStrategyId?: string
  /** timeframe the script's CLOSED-bar ind.* / ohlc() / panel reads use -
   * separate from the live tick/forming-bar feed, which has no tf of its own. */
  tf: Timeframe
  direction: 'call' | 'put' | 'both'
  minConfidence: number
  stake: number
  maxOpen: number
  kind: TradeKind
  /** Exact binary/turbo expiry in whole minutes (1,2,3,4,5,15,30,45,60). null/undefined = use expiryTf / bars. */
  expiryMin?: number | null
  expiryTf?: Timeframe
  expirySec?: number
  marketScope: 'all' | 'real' | 'otc'
  /** regime filter: only pairs currently in these regimes are fed to the strategy (empty = off) */
  regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]
  regimeTf?: string
  cooldownSec: number
  /** global cooldown: no new trade on any pair for this many seconds after the last one (0 = off) */
  globalCooldownSec: number
  /** use the strategy script's own `expiry = <minutes>` for each order instead of the fixed expiry (off by default) */
  useScriptExpiry?: boolean
  /** trade whenever the strategy signals, not only on a fresh edge (for strategies whose signal stays on) */
  levelTrigger?: boolean
  /** wall-clock poll interval in ms, 1000-10000 (default 2000) - THIS,
   * not candle closes, paces the whole engine. */
  intervalMs: number
  /** explicit watchlist override - undefined = the same liquid-first
   * default pool Meta Trader uses. */
  assets?: string[]
  /** how pairs are found: 'all' = every open pair in rotating windows; 'setups' = only pairs the Trading Plan scan rates favourable; 'best' = the Signal tab's Best Pairs board */
  poolMode?: 'all' | 'setups' | 'best'
  /** pairs evaluated per tick (10-150) */
  scanBatch?: number
  /** how often the Trading Plan scan is redone, seconds (5-600) */
  setupScanSec?: number
  /** minimum plan-setup quality 0-100 for poolMode 'setups' */
  setupMinQuality?: number
  correlationGuard?: boolean
}

export interface OmniTraderRuntime {
  trades: number
  wins: number
  losses: number
  pnlTotal: number
  openCount: number
  lastTradeTs: number
  lastAction?: string
  lastRejection?: string
}

export interface OmniTraderStatus {
  pool?: TraderPoolInfo
  diag?: SweepDiag | null
  enabled: boolean
  mode: OsMode
  active: boolean
  config: OmniTraderConfig
  runtime: OmniTraderRuntime
}

export interface OsModeStatus {
  mode: OsMode
  ts: number
  reason: string
  autotrader: {
    pool?: TraderPoolInfo
    config: AutoTraderConfig
    trades: number
    wins: number
    losses: number
    pnlToday: number
    pnlTotal: number
    openCount: number
    lastTradeTs: number
    lastAction?: string
    lastRejection?: string
    active: boolean
    /** Edge memory of the ACTIVE signal source (kernel epoch-SECOND stamps):
     * the already-true conditions the trader is refusing to act on. cold = the
     * first sweep after an arm hasn't run yet (it records, never trades).
     * held/screenerHeld rows carry when the hold started and why (backfilled at
     * arm vs consumed by an executed trade). 'strategy' keeps no memory. */
    edges?: {
      source: string
      cold: boolean
      held: Array<{ asset: string; dir: string; origin: 'backfill' | 'executed'; since: number }>
      screenerHeld: Array<{ asset: string; dir: string; origin: 'backfill' | 'executed'; since: number }>
      diag?: { ts: number; pool: number; evaluated: number; thrown: number; scriptErrors: number; signals: number; firstError: string; note: string; funnel?: string; stale?: number } | null
    }
  }
}

// ---------- REST client (direct to core via gateway port param) ----------

const CORE_PORT = Number((typeof process !== 'undefined' && process.env && (process.env as Record<string, string | undefined>).NEXT_PUBLIC_KERNEL_PORT) || 3030)

function qs(params: Record<string, string | number | undefined>): string {
  const usp = new URLSearchParams()
  usp.set('XTransformPort', String(CORE_PORT))
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) usp.set(k, String(v))
  }
  return usp.toString()
}

// AUDIT FIX (Task 58, P2): the wrappers used to discard the kernel's error
// BODY ("GET x failed: 400") - kernel 400s carry rich diagnostics (thin
// history, lab validation errors, OTC trial breakdowns) that the panels were
// never shown. Non-2xx now rethrows with the kernel's own message when the
// body carries one.
async function errorFrom(res: Response, label: string): Promise<Error> {
  try {
    const body = (await res.json()) as { error?: string }
    if (body?.error) return new Error(body.error)
  } catch {
    // body not JSON - fall through to the generic message
  }
  return new Error(`${label} failed: ${res.status}`)
}

// ---------- AI Trader (LLM-reasoned opportunity-scan trader) ----------
// "its like having meta or auto trader with brains" per direct instruction -
// unlike every other auto-trader here, it decides with actual LLM reasoning
// over a snapshot of the same panel reads the fixed-rule traders use, on a
// timer (default every 10min) rather than every candle close. Starts in
// SHADOW mode (live:false) by direct instruction - logs every decision
// including skips, places nothing real until explicitly flipped live.
export type AiTraderScanMode = 'single' | 'selected' | 'global'

export interface AiTraderConfig {
  enabled: boolean
  live: boolean
  /** 'single' - only ever scans `asset`. 'selected' - scans
   *  `selectedAssets`. 'global' - scans whatever the Screener currently
   *  ranks as the best opportunities across the whole instrument universe. */
  scanMode: AiTraderScanMode
  regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]
  regimeTf?: string
  asset: string
  selectedAssets: string[]
  tf: Timeframe
  intervalMin: number
  stake: number
  kind: TradeKind
  minConfidence: number
  expiryChoices: number[]
  /** Explainer mode (default on): the Explainer - five readers, swing chart and Effort Renko chart, read in full - is the only analytic engine. false = the full scanner desk. */
  explainerMode?: boolean
  /** Max OPEN positions this trader may hold at once - enforced in LIVE
   *  mode only. At the cap, a cycle skips entirely (no analysis, no LLM
   *  call) rather than deciding something it has no room to act on. */
  maxConcurrent: number
  /** Hard ceiling on how many assets get analyzed in ONE cycle under
   *  'selected'/'global' (and the live concurrency budget is clamped to
   *  this too). Always 1 for 'single'. */
  maxScanPerCycle: number
  provider?: string
  /** Base URL of THIS Next.js app, as trading-core (a separate process)
   * reaches it - the AI Trader's decision calls go through this app's
   * /api/ai_trader_decide first (same chatComplete the Copilot already
   * uses, same keys, nothing extra to configure), falling back to trading-
   * core's own .env only if this app is unreachable. Default localhost:3000. */
  appUrl?: string
  /** Optional compounding plan (AiTraderStakePlan below). undefined = flat
   *  `stake` every trade. When armed, every LIVE order (and the shadow log
   *  line) sizes off the running pot instead, and a loss ends the cycle -
   *  the trader stands down until restartCompound(). */
  stakePlan?: AiTraderStakePlan
  /** Free-text operator spec - what to use in its analysis and what to
   *  consider. When set: (1) injected into the decision prompt as an
   *  operator focus/instructions block (never overrides the hard risk/
   *  confidence gates); (2) replaces the per-cycle triage LLM call with a
   *  deterministic keyword match of this text against the optional desk
   *  seats - fewer LLM calls and fewer seats pulled per cycle. Leave empty
   *  for the original behavior (a cheap triage call decides per cycle). */
  spec?: string
}

export interface AiTraderStakePlan {
  kind: 'compound'
  base: number
  rollPct?: number
  maxStake?: number
  payoutCap?: number
  stopOnLoss?: boolean
  periods?: number
  deriskAfter?: number
  deriskPct?: number
  onComplete?: 'halt' | 'reseed'
  reseedLimit?: number
  lossReseedLimit?: number
}

/** Persisted roll state (pot/rollN/restarts/halted) - mirrors
 * mini-services/trading-core/src/plugins/aitrader.ts's AiTraderPlanState. */
export interface AiTraderPlanState {
  pot: number
  rollN: number
  restarts: number
  reseedCount: number
  lossReseedCount: number
  halted: boolean
  complete: boolean
}

export interface AiTraderStatus {
  config: AiTraderConfig
  enabled: boolean
  live: boolean
  running: boolean
  cycles: number
  lastRunTs: number
  nextRunTs: number | null
  lastError: string | null
  /** compounding roll state - only meaningful while config.stakePlan is set */
  planState: AiTraderPlanState
  /** the stake the NEXT trade would place - mirrors
   *  mini-services/trading-core/src/plugins/aitrader.ts's private
   *  stakeFor(): flat config.stake (compound: false) when no stakePlan is
   *  armed, the pot-derived size when one is. */
  nextStake: { amount: number; pot: number; rollN: number; compound: boolean; phase: 'compound' | 'derisk' }
  /** The app URL a cycle will ACTUALLY call right now, after APP_URL env /
   * saved config / default resolution - shown directly so there's nothing
   * to guess about which one is in effect. */
  resolvedAppUrl: string
  llm: {
    order: string[]
    providers: { id: string; enabled: boolean; ready: boolean; model: string }[]
  }
}

export interface AiTraderDecision {
  id: number
  asset: string
  tf: string
  direction: 'call' | 'put' | 'skip'
  confidence: number
  expiryMin: number | null
  reasoning: string
  snapshot: { source: string; direction: string; confidence: number; label: string }[]
  live: boolean
  acted: boolean
  positionId: string | null
  provider: string | null
  model: string | null
  error: string | null
  ts: number
}

export async function osGet<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const clean = path.replace(/^\/+/, '')
  const res = await fetch(`/${clean}?${qs(params)}`, { cache: 'no-store' })
  if (!res.ok) throw await errorFrom(res, `GET ${clean}`)
  return res.json() as Promise<T>
}

/** A long route (backtest / optimizer / walk-forward / asset sweep ...) can outlive the proxy in front of the kernel (Cloudflare answers 524 after ~100 s). Every POST therefore asks the kernel to run
 * it as a JOB (`job=1`): the kernel answers at once with a job id and this helper polls GET /job until it is done - no HTTP request ever waits long. A route that is not a long route ignores the
 * flag and answers normally, so callers keep getting exactly the same value (or the same thrown error) as before. */
const JOB_POLL_MS = 1500
const JOB_MAX_WAIT_MS = 30 * 60_000
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const jobStoreKey = (k: string) => `iqos.job.${k}`
function jobStoreSet(k: string, v: { jobId: string; clean: string; at: number } | null): void { try { if (v) localStorage.setItem(jobStoreKey(k), JSON.stringify(v)); else localStorage.removeItem(jobStoreKey(k)) } catch { /* private window: no reattach, everything else works */ } }
function jobStoreGet(k: string): { jobId: string; clean: string; at: number } | null { try { const t = localStorage.getItem(jobStoreKey(k)); return t ? (JSON.parse(t) as { jobId: string; clean: string; at: number }) : null } catch { return null } }
export interface OsPostOpts {
  /** remember the job under this key so a reloaded page can pick it up again with resumeJob(key) */
  key?: string
  /** told the kernel's job id as soon as the job starts (for a Cancel button) */
  onJob?: (jobId: string) => void
}
/** pick up a long job that was started before the page was reloaded / the tab was closed. null = nothing pending under this key. Resolves with the route's answer, rejects like osPost would. */
export function resumeJob<T>(key: string, onJob?: (jobId: string) => void): Promise<T> | null {
  const st = jobStoreGet(key)
  if (!st || Date.now() - st.at > JOB_MAX_WAIT_MS) { if (st) jobStoreSet(key, null); return null }
  onJob?.(st.jobId)
  return pollJob<T>(st.jobId, st.clean).finally(() => jobStoreSet(key, null))
}
/** stop a running long job on the kernel (a worker thread is terminated; the waiting call then rejects with "cancelled") */
export async function cancelJob(jobId: string): Promise<{ ok: boolean; result?: string }> {
  const res = await fetch('/job_cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: jobId }), cache: 'no-store' })
  return (await res.json().catch(() => ({ ok: false }))) as { ok: boolean; result?: string }
}
async function pollJob<T>(jobId: string, clean: string): Promise<T> {
  const t0 = Date.now()
  let failures = 0
  let wait = 700
  for (;;) {
    if (Date.now() - t0 > JOB_MAX_WAIT_MS) throw new Error(`${clean} is still running after ${Math.round(JOB_MAX_WAIT_MS / 60000)} minutes - stopped waiting (it may still finish on the server)`)
    await sleep(wait)
    wait = Math.min(JOB_POLL_MS, wait + 200)
    let res: Response
    try {
      res = await fetch(`/job?${qs({ id: jobId })}`, { cache: 'no-store' })
    } catch {
      if (++failures >= 6) throw new Error(`lost contact with the kernel while ${clean} was running`)
      continue
    }
    if (res.status === 404) throw new Error(`${clean}: the kernel no longer knows this job (it was restarted while the job ran). Run it again.`)
    if (!res.ok) { if (++failures >= 6) throw await errorFrom(res, `GET /job (${clean})`); continue } // a proxy hiccup (502 / 524 on ONE poll) is not the end of the job
    failures = 0
    const j = (await res.json()) as { status?: string; code?: number | null; data?: unknown }
    if (j.status !== 'done') continue
    const code = j.code ?? 200
    if (code >= 400) throw await errorFrom(new Response(JSON.stringify(j.data ?? {}), { status: code, headers: { 'content-type': 'application/json' } }), `POST ${clean}`)
    return j.data as T
  }
}
export async function osPost<T>(path: string, body: unknown = {}, opts: OsPostOpts = {}): Promise<T> {
  const clean = path.replace(/^\/+/, '')
  // the kernel answers 429 {busy} when its long-job slots are all taken: wait a little and try again (up to ~1 minute) instead of failing a sweep the user just started
  let res: Response
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`/${clean}?${qs({ job: 1 })}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    })
    if (res.status === 429 && attempt < 6) { await sleep(Math.min(15_000, 4_000 + attempt * 2_000)); continue }
    break
  }
  if (!res.ok) throw await errorFrom(res, `POST ${clean}`)
  const out = (await res.json()) as T & { async?: boolean; jobId?: string }
  if (out && (out as { async?: boolean }).async === true && typeof (out as { jobId?: string }).jobId === 'string') {
    const jobId = (out as { jobId: string }).jobId
    opts.onJob?.(jobId)
    if (opts.key) jobStoreSet(opts.key, { jobId, clean, at: Date.now() })
    try { return await pollJob<T>(jobId, clean) } finally { if (opts.key) jobStoreSet(opts.key, null) }
  }
  return out as T
}

/** "invoke the ai and describe it so it will build the strat... if any
 * error, we can have the ai scan and fix" per direct instruction - backs
 * every code editor's shared "AI" bar (CodeAssistBar.tsx). This hits this
 * NEXT.JS APP's own /api/code_assist route directly (like /api/agent),
 * NOT the kernel via osPost - it calls the LLM layer in src/lib/llm, which
 * only runs server-side here, not in trading-core. */
export type CodeAssistKind = 'msl' | 'ai_lab_script' | 'builtin_strategy_ts' | 'meta_source_ts' | 'panel_msl'

export interface CodeAssistResult {
  ok: boolean
  code?: string
  explanation?: string
  provider?: string
  model?: string
  error?: string
}

export async function codeAssist(input: {
  kind: CodeAssistKind
  mode: 'build' | 'fix'
  instruction?: string
  currentCode?: string
  error?: string
  context?: Record<string, string | number | undefined>
}): Promise<CodeAssistResult> {
  const res = await fetch('/api/code_assist', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
    cache: 'no-store',
  })
  const body = (await res.json().catch(() => ({ ok: false, error: `request failed: ${res.status}` }))) as CodeAssistResult
  return body
}

// ---------- socket feed ----------

export interface OSFeedHandlers {
  onTick?: (p: { asset: string; price: number; ts: number }) => void
  onCandle?: (p: { asset: string; tf: Timeframe; candle: Candle; closed: boolean }) => void
  onAccount?: (p: { account: AccountState }) => void
  onPositionOpened?: (p: { position: Position }) => void
  onPositionClosed?: (p: { position: Position }) => void
  onAlert?: (p: AlertRow) => void
  onUi?: (p: { event: string; asset?: string }) => void
  onConnectChange?: (connected: boolean) => void
}

export function useOSFeed(asset: string, tf: Timeframe, handlers: OSFeedHandlers): void {
  const socketRef = useRef<Socket | null>(null)
  const handlersRef = useRef(handlers)

  // Task 59 (P2): the socket effect below has [] deps, so its `connect`
  // handler closes over the FIRST render's asset/tf - on every reconnect it
  // re-subscribed the mount-time pair, silently freezing the feed for the
  // pair the user is actually viewing (page-level guards kept data clean,
  // but the active pair got no live events until re-picked). Route the
  // reconnect subscribe through a ref of the CURRENT pair.
  const pairRef = useRef({ asset, tf })
  useEffect(() => {
    pairRef.current = { asset, tf }
  }, [asset, tf])

  useEffect(() => {
    handlersRef.current = handlers
  }, [handlers])

  useEffect(() => {
    const socket = io(`/?XTransformPort=${CORE_PORT}`, {
      // Polling first, websocket as an opportunistic upgrade. Behind the Next
      // :3000 proxy the WS upgrade request hangs (rewrites never respond to
      // it), and engine.io's WS-fail path cannot fall back cleanly: by the
      // time the 10s open-timeout fires, readyState has left "opening", so
      // tryAllTransports does not shift to the next transport and every
      // reconnect retries the hanging websocket forever - the OS stayed on
      // "reconnecting…". Polling always completes (the 308 redirect is
      // followed transparently by XHR), then engine.io upgrades to websocket
      // whenever the path allows it (full WS through the Caddy :81 gateway).
      transports: ['polling', 'websocket'],
      reconnection: true,
      // never give up: 20 attempts (~30s) used to end the socket for good if the kernel stalled that long, leaving the OS on "reconnecting..." until a manual reload
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1500,
      reconnectionDelayMax: 8000,
      timeout: 10000,
    })
    socketRef.current = socket

    socket.on('connect', () => {
      handlersRef.current.onConnectChange?.(true)
      socket.emit('subscribe', { asset: pairRef.current.asset, tf: pairRef.current.tf })
    })
    socket.on('disconnect', () => handlersRef.current.onConnectChange?.(false))
    socket.on('tick', (p) => handlersRef.current.onTick?.(p))
    socket.on('candle', (p) => handlersRef.current.onCandle?.(p))
    socket.on('account', (p) => handlersRef.current.onAccount?.(p))
    // The backend emits 'positionOpened' for EVERY new position, not just
    // ones placed through the trade ticket (autopilot/bot-placed live
    // trades go through this path too, with no local onPlaced callback to
    // trigger a refresh) - without this listener those positions never
    // appear in the blotter until some unrelated position happens to close
    // and onPositionClosed's refresh incidentally picks them up.
    socket.on('positionOpened', (p) => handlersRef.current.onPositionOpened?.(p))
    socket.on('positionClosed', (p) => handlersRef.current.onPositionClosed?.(p))
    socket.on('alert', (p) => handlersRef.current.onAlert?.(p))
    socket.on('ui', (p) => handlersRef.current.onUi?.(p))

    return () => {
      socket.disconnect()
      socketRef.current = null
    }
  }, [])

  // re-subscribe when asset/tf changes
  useEffect(() => {
    socketRef.current?.emit('subscribe', { asset, tf })
  }, [asset, tf])
}

// ---------- formatting helpers ----------

// Digits for a quote, by instrument convention: 5 for majors quoted ~1.xx,
// 3 for JPY-style quotes >= 100, scaled for indices/metals/stocks. Shared by
// the DOM formatter and the chart engine so the axis never disagrees with
// the footer, watch, or ticket.
export function priceDigits(v: number, ticker?: string): number {
  const abs = Math.abs(v)
  if (ticker?.endsWith('-OTC') || ticker === 'USDJPY') return abs >= 100 ? 3 : 5
  if (ticker === 'EURUSD' || ticker === 'GBPUSD' || (abs > 1 && abs < 20 && (ticker?.includes('USD') || ticker?.length === 6))) return 5
  return abs >= 1000 ? 1 : abs >= 100 ? 2 : abs >= 10 ? 2 : abs >= 1 ? 4 : 5
}

export function fmtPrice(v: number, ticker?: string): string {
  const digits = priceDigits(v, ticker)
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

// lightweight-charts mirror of fmtPrice. The library defaults to 2 decimals,
// which mangles forex quotes (1.10283 -> 1.10) on the axis, crosshair, and
// price-line labels - this restores the asset's quote convention there.
export function chartPriceFormat(ticker: string | undefined, v: number): { type: 'price'; precision: number; minMove: number } {
  const precision = priceDigits(v, ticker)
  return { type: 'price', precision, minMove: Math.pow(10, -precision) }
}

export function fmtMoney(v: number): string {
  const sign = v < 0 ? '-' : ''
  return `${sign}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function fmtPct(v: number, digits = 2): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`
}

export function fmtTime(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString('en-US', { hour12: false })
}

export function fmtClock(ts: number): string {
  const d = new Date(ts * 1000)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')} UTC`
}

// ---- Fuzz Lab (kernel plugins/fuzzlab.ts, analytics/fuzzlab.ts): search many setups on archived candles, rank them on unseen data ----
export type FuzzVerdict = 'survives' | 'borderline' | 'does-not-survive'
export interface FuzzStatBlock { trades: number; winRate: number | null; low95: number | null }
export interface FuzzHoldout extends FuzzStatBlock { lowDeflated: number | null; folds: (number | null)[] }
export interface FuzzHour { hour: number; trades: number; winRate: number }
export interface FuzzLuck { trials: number; expectedBestWinRate: number; note: string }
export interface FuzzWhenSlice { key: string; label: string; trades: number; wins: number; winRate: number | null; low95: number | null }
export interface FuzzWhen {
  utcOffsetHours: number
  byWeekday: FuzzWhenSlice[]
  bySession: FuzzWhenSlice[]
  byBlock: FuzzWhenSlice[]
  best: { weekday: FuzzWhenSlice | null; session: FuzzWhenSlice | null; block: FuzzWhenSlice | null }
  worst: { weekday: FuzzWhenSlice | null; session: FuzzWhenSlice | null; block: FuzzWhenSlice | null }
  minSlice: number
  note: string
}
export interface FuzzSetup {
  rank: number
  title: string
  parts: { label: string; family: string; params: Record<string, number | string>; mode: string }[]
  window: number
  expiryBars: number
  expiryMin: number
  verdict: FuzzVerdict
  verdictWhy: string
  train: FuzzStatBlock
  holdout: FuzzHoldout
  all: { trades: number; wins: number; winRate: number | null; expectancy: number | null; netPnlPer1: number | null }
  calls: { trades: number; winRate: number | null }
  puts: { trades: number; winRate: number | null }
  maxLosingStreak: number
  tradesPerDay: number | null
  bestHourUtc: FuzzHour | null
  worstHourUtc: FuzzHour | null
  when: FuzzWhen
  luckBaseline: FuzzLuck
  walk?: { slices: { trades: number; winRate: number | null; held: boolean | null }[]; held: number; of: number; consistent: boolean }
  lowAllTrials?: number | null
  stability?: { neighbours: number; held: number; plateau: boolean; note: string } | null
  crossPair?: { pairs: number; of: number; assets: string[] }
  risk?: { maxDrawdown: number; profitFactor: number | null; longestWinStreak: number; endingUnits: number; worstDayUnits: number | null; breakevenWinRate: number }
  breakeven: number
  msl: string
  verifiedWithMsl: { mslTrades: number; nativeTrades: number; match: boolean } | null
  /** the same setup as a high-level, configurable script (inputs for every period / level / MA type / window, time filter); null when the setup has no MSL form */
  structured?: FuzzTuned | null
  entryNote: string
}
export interface FuzzBuiltinResult {
  ok: boolean; error?: string; bars: number; trainBars: number; holdoutBars: number; trialsTrain: number; trialsHoldout: number
  zDeflated: number; breakeven: number; components: number; combos: number; top: FuzzSetup[]; note: string
  regime?: FuzzRegimeSection
}
export interface FuzzMslSetup {
  rank: number
  inputs: Record<string, number | boolean | string>
  changedFromDefault: Record<string, number | boolean | string>
  expiryBars: number
  expiryMin: number
  verdict: FuzzVerdict
  verdictWhy: string
  train: FuzzStatBlock
  holdout: FuzzHoldout
  all: FuzzSetup['all']
  calls: FuzzSetup['calls']
  puts: FuzzSetup['puts']
  maxLosingStreak: number
  bestHourUtc: FuzzHour | null
  worstHourUtc: FuzzHour | null
  when: FuzzWhen
  luckBaseline: FuzzLuck
  walk?: { slices: { trades: number; winRate: number | null; held: boolean | null }[]; held: number; of: number; consistent: boolean }
  lowAllTrials?: number | null
  stability?: { neighbours: number; held: number; plateau: boolean; note: string } | null
  crossPair?: { pairs: number; of: number; assets: string[] }
  risk?: { maxDrawdown: number; profitFactor: number | null; longestWinStreak: number; endingUnits: number; worstDayUnits: number | null; breakevenWinRate: number }
  breakeven: number
  /** a ready-to-run version of the script: tuned input defaults, the measured expiry and an inputable time filter (msl mode only) */
  tuned?: FuzzTuned
}
export interface FuzzTuned {
  script: string
  verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null
  changed: { name: string; was: number | boolean | string; now: number | boolean | string }[]
  filter: {
    plan: { windows: { from: number; to: number; trades: number; winRate: number }[]; dow: { day: number; label: string; trades: number; winRate: number } | null; basis: string }
    on: boolean
    holdoutOff: { trades: number; winRate: number | null }
    holdoutOn: { trades: number; winRate: number | null } | null
    why: string
  }
  signalLines: number
  error?: string
}
export interface FuzzMslResult {
  ok: boolean; error?: string; kind: 'msl' | 'strategy'; sweepable: string[]; bars: number; trainBars: number; holdoutBars: number; trialsRun: number; trialsPlanned: number; stoppedEarly: boolean
  zDeflated: number; breakeven: number; baseline: { trades: number; winRate: number | null; holdoutWinRate: number | null } | null
  top: FuzzMslSetup[]; note: string
  /** the best settings re-searched with ONE extra indicator filter each, with a replica script per kept combination */
  combos?: FuzzCombo[]; comboNote?: string
  /** the best settings re-tried with the entry rules: wait k bars in favour / only after the last g signals won */
  entryMods?: FuzzEntryMod[]; entryNote?: string
  regime?: FuzzRegimeSection
}
export type FuzzRegimeId = 'up' | 'down' | 'range' | 'reverse' | 'noise'
export interface FuzzRegimePick {
  rank: number; key: string; title: string; expiryBars: number
  verdict: FuzzVerdict; verdictWhy: string
  train: FuzzStatBlock; holdout: FuzzHoldout
  all: { trades: number; wins: number; winRate: number | null }
  overall: { holdoutTrades: number; holdoutWinRate: number | null }
  script?: { script: string; verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null; error?: string }
  extra?: { parts?: { label: string }[]; inputs?: Record<string, number | boolean | string>; changedFromDefault?: Record<string, number | boolean | string> }
}
export interface FuzzRegimeReport { regime: FuzzRegimeId; title: string; share: { train: number; holdout: number }; qualified: number; picks: FuzzRegimePick[]; note: string }
export interface FuzzRegimeProfile { title: string; rank: number; byRegime: { regime: FuzzRegimeId; all: { trades: number; winRate: number | null }; holdout: { trades: number; winRate: number | null } }[] }
export interface FuzzRegimeSubset {
  regimes: FuzzRegimeId[]
  train: FuzzStatBlock
  holdout: FuzzStatBlock & { folds: (number | null)[] }
  all: { trades: number; winRate: number | null; netPnlPer1: number | null }
}
export interface FuzzRegimeCombine {
  available: FuzzRegimeId[]
  subsets: FuzzRegimeSubset[]
  verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null
  note: string
}
export interface FuzzRegimeSection { reports: FuzzRegimeReport[]; profiles: FuzzRegimeProfile[]; note: string; stoppedEarly: boolean; combine?: FuzzRegimeCombine }
/** merge the best-setup scripts of the chosen regimes into ONE script (regimes left out have no section, so they never trade) */
export async function combineRegimeScripts(parts: { regime: FuzzRegimeId; script: string }[]): Promise<{ ok: boolean; script?: string; error?: string }> {
  return osPost<{ ok: boolean; script?: string; error?: string }>('/regime_combine', { parts })
}
export interface FuzzEntryMod extends Omit<FuzzCombo, 'filter'> { confirm: number; gate: number }
export interface FuzzCombo {
  rank: number; baseRank: number
  filter: { label: string; family: string; params: Record<string, number | string>; mode: string; window: number }
  verdict: FuzzVerdict; verdictWhy: string
  train: FuzzStatBlock
  holdout: FuzzHoldout
  all: { trades: number; wins: number; winRate: number | null }
  base: { holdoutTrades: number; holdoutWinRate: number | null }
  lift: number | null; keptShare: number | null; candidates: number
  script?: { script: string; verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null; signalLines: number; error?: string }
}
export interface FuzzPairResult { asset: string; otc: boolean; bars: number; barsRequested: number; builtin?: FuzzBuiltinResult; msl?: FuzzMslResult; error?: string; ms: number; label?: string; script?: string }
export interface FuzzState {
  ok: boolean
  status: 'idle' | 'running' | 'done' | 'error'
  mode: 'builtin' | 'msl' | 'strategy'
  startedAt: number | null
  finishedAt: number | null
  progress: { done: number; total: number; current: string | null; phase: string; phaseDone: number; phaseTotal: number }
  opts: Record<string, unknown>
  results: FuzzPairResult[]
  skipped: { asset: string; reason: string }[]
  note: string
  error?: string
}
export interface FuzzStartInput {
  mode: 'builtin' | 'msl' | 'strategy'
  assets: string[]
  tf: string
  bars: number
  expiryBars: number[]
  payout: number
  families?: string[]
  chartKinds?: string[]
  searchMode?: 'both' | 'singles' | 'combos'
  depth?: number
  scenarios?: string[]
  sessionGates?: boolean
  triggerFamilies?: string[]
  thin?: number
  top?: number
  script?: string
  scripts?: { name: string; script: string }[]
  strategyId?: string
  trials?: number
  budgetSec?: number
  utcOffsetHours?: number
}
export interface FuzzCatalog {
  ok: boolean
  families: { id: string; label: string; group: string; desc: string }[]
  chartKinds?: { id: string; label: string; desc: string }[]
  scenarioGroups?: { id: string; label: string; desc: string }[]
  strategies: { id: string; name: string; description: string; sweepable: boolean; mslConvertible?: boolean; params: { key: string; label: string; type: string; min?: number; max?: number; step?: number; default: number | string }[] }[]
}
export async function getFuzzCatalog(): Promise<FuzzCatalog> {
  return osGet('/fuzz_catalog')
}
export async function getFuzz(): Promise<FuzzState> {
  return osGet('/fuzz')
}
export async function startFuzz(input: FuzzStartInput): Promise<{ ok: boolean; total?: number; error?: string }> {
  return osPost('/fuzz_start', input)
}
export interface FuzzHistory {
  ok: boolean
  crossTf?: { asset: string; title: string; tf: string; verdict: string; winRate: number | null; otherTf: { tf: string; verdict: string; winRate: number | null }[] }[]
  runs: { at: number; tf: string; assets: string[]; survives: number; setups: number }[]
  compare: { prevAt: number; latestAt: number; rows: { asset: string; title: string; expiryBars: number; prevVerdict: string; prevWinRate: number | null; nowVerdict: string; nowWinRate: number | null; decayed: boolean }[] } | null
  schedule: { enabled: boolean; everyHours: number; lastRunAt: number | null }
}
/** save a Fuzz Lab setup as a strategy and point a trader at it. Only the strategy and expiry are set - the trader's on/off switch, stake and pairs are left exactly as they are. */
export async function sendSetupToTrader(engine: 'omni' | 'meta', name: string, script: string, tf: Timeframe, expiryMin: number): Promise<{ ok: boolean; id?: string; error?: string }> {
  const saved = await saveMetaStrategy({ name, mode: 'all', conditions: [], script })
  if (!saved.ok) return { ok: false, error: saved.error ?? 'could not save the strategy' }
  const patch = engine === 'omni' ? { metaStrategyId: saved.id, tf, expiryMin } : { signalSource: 'meta-strategy', metaStrategyId: saved.id, tf, expiryMin }
  const r = await osPost<{ ok: boolean; error?: string }>(engine === 'omni' ? '/omni_trader_config' : '/meta_trader_config', patch)
  return { ok: r.ok, id: saved.id, error: r.error }
}
export async function getFuzzHistory(): Promise<FuzzHistory> {
  return osGet('/fuzz_history')
}
export async function setFuzzSchedule(enabled: boolean, everyHours: number): Promise<{ ok: boolean; error?: string }> {
  return osPost('/fuzz_schedule', { enabled, everyHours })
}
export async function clearFuzz(): Promise<{ ok: boolean; wasRunning: boolean }> {
  return osPost('/fuzz_clear', {})
}
export async function cancelFuzz(): Promise<{ ok: boolean; cancelled: boolean }> {
  return osPost('/fuzz_cancel', {})
}

// ---------- Copy trading (kernel plugins/copytrade.ts) ----------
export type CopyStakeKind = 'same' | 'mult' | 'fixed'
export interface CopyFollower {
  id: string
  label: string
  email: string
  balanceMode: 'PRACTICE' | 'REAL'
  stake: { kind: CopyStakeKind; value: number }
  maxStake: number
  enabled: boolean
  createdAt: number
  status: { running: boolean; connected: boolean; balance?: number; mode?: string }
}
export interface CopyLogRow { ts: number; masterOrderId: string; asset: string; direction: string; followerId: string; label: string; ok: boolean; amount: number; orderId?: string | number; error?: string; ms: number }
export interface CopyLastOrder { ts: number; asset: string; masterOrderId: string; direction: string; result: string }
export interface CopyTradeState { ok: boolean; master: boolean; lastOrder: CopyLastOrder | null; followers: CopyFollower[]; log: CopyLogRow[]; stats: Record<string, { ok: number; failed: number }>; error?: string }
export async function getCopyTrade(): Promise<CopyTradeState> {
  return osGet('/copytrade')
}
export async function addCopyFollower(o: { label?: string; email: string; password: string; balanceMode: 'PRACTICE' | 'REAL'; stake: { kind: CopyStakeKind; value: number }; maxStake?: number }): Promise<{ ok: boolean; error?: string }> {
  return osPost('/copytrade_add', o)
}
export async function updateCopyFollower(id: string, patch: { label?: string; stake?: { kind: CopyStakeKind; value: number }; maxStake?: number; enabled?: boolean }): Promise<{ ok: boolean; error?: string }> {
  return osPost('/copytrade_update', { id, ...patch })
}
export async function setCopyFollowerBalance(id: string, mode: 'PRACTICE' | 'REAL'): Promise<{ ok: boolean; error?: string }> {
  return osPost('/copytrade_balance', { id, mode })
}
export async function reconnectCopyFollower(id: string, password: string): Promise<{ ok: boolean; error?: string }> {
  return osPost('/copytrade_reconnect', { id, password })
}
export async function removeCopyFollower(id: string): Promise<{ ok: boolean; error?: string }> {
  return osPost('/copytrade_remove', { id })
}
export async function setCopyMaster(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  return osPost('/copytrade_master', { enabled })
}

// ---------- Replay Lab ----------
export type ReplaySourceInput =
  | { kind: 'script'; script: string; name?: string; mode?: 'follow' | 'fade' }
  | { kind: 'saved'; id: string; mode?: 'follow' | 'fade' }
  | { kind: 'strategy'; id: string; params?: Record<string, number | string>; expiryBars?: number; mode?: 'follow' | 'fade' }
  | { kind: 'smc'; smcKind: string; mode?: 'follow' | 'fade'; expiryBars?: number }
  | { kind: 'indicator'; ind: string; vp?: Record<string, number>; rule: string; rp?: Record<string, number | string>; mode?: 'follow' | 'fade'; expiryBars?: number; name?: string }
  | { kind: 'candle'; pattern: string; mode?: 'follow' | 'fade'; expiryBars?: number }
export interface ReplayTrade { index: number; time: number; direction: 'call' | 'put'; confidence?: number; entry: number; exit: number; win: boolean; expiryBars: number; /** exact expiry in seconds */ expirySec?: number; /** unix seconds the trade settles at */ exitTime?: number }
export interface ReplayRunResult {
  ok: boolean
  regimeFilter?: { wants: ('up' | 'down' | 'range' | 'reverse')[]; skipped: number }
  error?: string
  asset?: string
  tf?: string
  label?: string
  script?: string
  barSeconds?: number
  expiryBars?: number
  /** the exact expiry (minutes) every trade used, or null when each trade used its script's own `expiry =` */
  expiryMin?: number | null
  scriptExpiry?: boolean
  warmupBars?: number
  payout?: number
  unavailableSources?: string[]
  barsEvaluated?: number
  candles?: [number, number, number, number, number][]
  trades?: ReplayTrade[]
}
export async function replayRun(input: { regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]; source: ReplaySourceInput; asset: string; tf: string; candles?: number; expiryBars?: number; expiryMin?: number; fallbackExpiryMin?: number; payout?: number; warmupBars?: number; inputs?: Record<string, number | string> }): Promise<ReplayRunResult> {
  return osPost('/replay_run', input)
}
export interface ReplayRulesResult { ok: boolean; error?: string; name?: string; variants?: Record<string, number>[]; rules?: { rule: string; label: string; params: Record<string, number | string> }[] }
export async function replayRules(input: { asset: string; tf: string; ind: string; candles?: number }): Promise<ReplayRulesResult> {
  return osPost('/replay_rules', input)
}

// ---------- OTC map: which pairs the traders treat as OTC vs real ----------
export interface OtcMapRow { ticker: string; name: string; category: string; open: boolean; auto: 'otc' | 'real'; mark: 'otc' | 'real' | null; otc: boolean }
export async function getOtcMap(set?: string[], value?: 'otc' | 'real' | 'auto'): Promise<{ ok: boolean; changed: number; rows: OtcMapRow[] }> {
  return osGet<{ ok: boolean; changed: number; rows: OtcMapRow[] }>('/otc_map', set && set.length && value ? { set: set.join(','), value } : {})
}
