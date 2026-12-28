// IQAIR//OS - Meta Strategy Lab's own strategy language ("MSL")
//
// Per direct instruction: "i thought we build a way to write a strat using
// json in meta strategy... instead of using json, lets create our own
// strategy language, that we can use to achieve almost everything." The
// dropdown-built MetaStrategySpec (conditions[] + mode: all/any/weighted,
// see analytics/metastrategy.ts) stays the default, simple path - this
// module is the alternative, more expressive path: a small, safe, line-
// based language that reads the SAME panel verdicts (Oracle, HMA/ROC/
// Bull-Bear, Momentum Score, Accute, Renko, SMC's blended summary, SMC
// "now" aggregate and per-kind, and the Renko+SMC confluence) and combines
// them with real boolean/arithmetic logic instead of a fixed combine mode.
//
// Still deliberately NOT an arbitrary scripting language - same reasoning
// analytics/metastrategy.ts's own module header gives for the JSON spec:
// handing a live trading loop something that can do I/O, loop unboundedly,
// or reach outside its sandbox is a 1000x bigger blast radius than the
// payoff. This language can only read named sources' .dir/.conf/.active/
// .call/.put, combine them with and/or/not/comparisons/arithmetic, and
// assign the result to `call`/`put`/`confidence` - there is no loop, no
// function definition, no I/O, no way to reach anything but the `reads`
// map (and, since MSL below, the caller's optional raw-series ctx) the
// caller hands in. Evaluation is pure and terminates in O(script length) -
// no unbounded recursion, no host object ever exposed.
//
// MSL ("lets make it a multipurpose lang... have all indicators, have
// all charts and their own specs... should be able to compute anything") -
// per direct instruction, the language now ALSO has:
//   - a `series` value (MslSeriesValue) and `ser[-1]`/`ser[-2]`/... offset
//     indexing (indexSeries() below), plus series methods .crossed(...)/
//     .slope(n)/.max/min/mean/stddev(n) (seriesMethod() below);
//   - the `ind.*` namespace (indicatorCall() below) - raw indicator
//     PRIMITIVES (continuous series, not a boolean threshold check), reusing
//     analytics/indicators.ts's existing implementations verbatim: rsi, ema,
//     sma, wma, hma, kama, vwma, atr, roc, momentum, zscore, obv, cmf,
//     forceindex, psar (single series), and macd, bb, stoch, smi, adx, supertrend
//     (bundles of named sub-series - .hist, .upper, .k, .plusDI, .line, ...);
//   - `ohlc(-n)` - one historical bar's raw OHLCV + derived shape (.body,
//     .range, .upper_wick, .lower_wick), `-1` = the latest closed bar;
//   - `cross(a, b)` / `between(x, lo, hi)` function-call aliases.
// This is a genuine, scoped exception to "doesn't know about candles or
// indicators" above: `ind.*`/`ohlc()` DO need the caller's raw per-bar
// history (EvalEnv.series, duck-typed to analytics/indicators.ts's own
// array shapes - still no import of custom.ts/metastrategy.ts, so the
// dependency direction this module's header describes elsewhere is
// unchanged), and are the deliberate point where this module stops being
// "panel verdicts only" and starts being able to express a genuinely novel
// indicator/candle strategy, not just compose what other engines already
// computed. Still bounded the same way as everything else here: no loop, no
// I/O, no unbounded recursion - `ind.*` calls one existing pure function and
// returns, same cost shape as any other primitive in this language.
//
// SINCE ADDED (this section originally listed these as not-yet-built -
// corrected in place rather than left stale): `live()` - the currently
// FORMING bar (EvalEnv.liveBar), and `tick.delta/velocity/ratio/count()` -
// RAW live tick-window stats over the real broker tick buffer
// (EvalEnv.liveTicks/liveNowMs) - both only meaningful in a context that
// wires live data in (today: only the omni-trader, plugins/omnitrader.ts -
// every candle-close-paced evaluator fails these closed with a clear
// error, not a silent zero); an `<TF>` suffix on `ind.*`/`ohlc()` calls
// (EvalEnv.seriesFor) for reading a DIFFERENT timeframe's own history; and
// the `foot.*` namespace (footMethod() below) - RAW per-price-NODE
// footprint primitives (foot.poc/pocTicks/stagnation/delta/speedRatio,
// foot.imbalance(side, ratio, windowSec?) for a diagonal buy/sell
// imbalance at the busiest node, foot.consecutiveDense(n, factor,
// windowSec?) for a run of n price-adjacent dense nodes) - same
// omni-trader-only, real-tick-buffer contract as tick.*, built on top of
// buildFootprint() (analytics/otcfootprint.ts) verbatim, nothing
// recomputed. This closes the "aggregate stats only, no price-level
// breakdown" gap tick.* deliberately left open.
//
// SINCE ADDED (2): `since(cond)` / `streak(cond)` - narrow, deliberately-
// scoped persisted cross-cycle state (MslStateStore below), NOT a general
// state.*/read-write primitive. `since(cond)` counts whole CLOSED bars
// since `cond` last evaluated true for THIS script+asset+tf+call-site (0
// while true, a large sentinel if it has never been true yet); `streak(
// cond)` counts the current run of consecutive closed bars `cond` has
// been true (0 once it goes false). Scope is per (spec id, asset, tf, the
// call site's position in the script source) - two `since(...)` calls in
// the same script track independently even with an identical condition
// expression. In-memory, reset on process restart, AND reset whenever a
// script-built spec is re-saved (editing the script invalidates its old
// counters rather than silently carrying stale state into new logic).
// Dedupes by the bar's own close time, not by call count, so being
// evaluated more than once on the same closed bar (the two-pass configure
// re-run, a tight omni-trader poll loop re-checking a bar that hasn't
// closed yet) never double-advances a counter. Only meaningful wherever a
// caller threads EvalEnv.stateKeyPrefix/barTimeSec through (today: every
// script evaluator, via metastrategy.ts's evaluateScript) - still fails
// closed with a clear error if neither is wired in.
//
// SINCE ADDED (3): `renko.bricks(n?)`/`renko.brickSize()`, `pf.boxes(n?)`/
// `pf.boxSize()`, `ha.bars(n?)`/`ha.streak()`/`ha.flip()`/`ha.bodyAtr()` -
// brick/box/HA-candle-LEVEL primitives (renkoMethod/pfMethod/haMethod
// below), closing the gap the plain `renko`/`pointFigure`/`heikinAshi`
// verdict reads leave open: those only ever vote on the AGGREGATE trend,
// never let a script pattern-match the bricks/boxes/candles themselves.
// `renko`/`pf`/`ha` are METHOD-CALL namespaces (parens required - `ha.flip`
// with no parens is a FIELD access on a different identifier and fails
// closed with "unknown field"), and `.bricks(n)`/`.boxes(n)`/`.bars(n)`
// return a SERIES (same as `ind.*`) - index it (`[-1]`) before using it in
// a comparison, exactly like any `ind.*` series; using the bare series
// value fails closed with the same "can't be used directly" error `ind.*`
// already gives. Reuses the EXISTING renkoBricks()/pointFigure()/
// heikinAshiSeries() engines verbatim via a shared candle conversion -
// nothing re-derived. `tick.*`/`foot.*` (above) also each gained a
// `<x>Series(windowSec?, buckets?)` historical sibling of their scalar
// form, for the same reason - `.slope()`/`.mean(n)` rate-of-change on the
// tape, not just a now-snapshot.
//
// Grammar (line-oriented; '#' to end-of-line is a comment; blank lines
// ignored):
//   let <name> = <expr>          bind an intermediate value for reuse
//   call when <boolExpr>         sets the CALL verdict if true
//   put when <boolExpr>          sets the PUT verdict if true
//   confidence = <numExpr>       optional - overrides the default 0-100
//                                 confidence (clamped); may appear once
//   expiry = <numExpr>           optional - the expiry this script PREFERS
//                                 for its trade, whole minutes (clamped 1-60;
//                                 1/2/3/5/15 are the rungs the engines
//                                 actually price). Evaluated only when a side
//                                 actually fired, like confidence. Surfaces
//                                 as MslEvalResult.expiryMin for the caller.
//   configure <a.b> = <expr>     optional, repeatable - per-script overrides
//                                 for HOW a source computes its read (chart
//                                 engine knobs like renko.atrMult = 0.5,
//                                 pf.reversalBoxes = 4, tpo.periodSec = 900,
//                                 strategy param overrides like
//                                 strategy.ema-cross.fast = 5). Paths are
//                                 dotted identifiers (at least one dot); the
//                                 CALLER owns the whitelist - unknown keys or
//                                 out-of-range values are a script ERROR (fail
//                                 closed), never silently ignored. Collected
//                                 into MslEvalResult.configs (last write wins
//                                 per key).
//
// Expressions (standard precedence, low to high):
//   or  <  and  <  not  <  comparisons (== != >= <= > <)  <  + -  <  * /
//   <  unary -  <  atoms
// Atoms: number literals, true/false, call/put/none (direction literals,
// also valid as bare identifiers), string literal '...'/"...", identifier
// (a source key the caller provided in `reads`, or a `let` binding),
// identifier '.' field (field in dir/direction/conf/confidence/active/
// call/put/value - 'value' is the source's own headline NUMBER in its
// native scale, e.g. the next-expiry rung's pWin 0..1 or renko's signed
// streak; 0 when a source has none), '(' expr ')', func(args...) where
// func in {avg, sum, min, max, count, abs, if, clamp, round, floor, ceil,
// sign, sqrt, pow, mod}.
//
// Source identifiers may contain ':' (e.g. `smc:FVG`, `smc:now`) - the
// caller (plugins/metastrategy.ts) builds the `reads` map with exactly the
// keys a script is allowed to reference: 'oracle', 'hmaRocBullBear',
// 'momentumScore', 'accute', 'renko', 'pointFigure', 'rangeBars', 'candle',
// 'bar', 'heikinAshi', 'line', 'area', 'baseline', 'volumeBars', 'tick',
// 'footprint', 'tpo', 'ivHv', 'smc', 'smcNow', 'renkoSmc',
// 'renkoSmcMajority', the tick-desk engines 'tickSmc', 'tickOracle',
// 'tickTechnical', 'tickFootprint' (raw micro-tick reads), 'nextExpiry'
// (the Next-Expiry Oracle's best pick, honesty-floored) plus
// 'nextExpiry:<E>' for each ladder rung (nextExpiry:1/2/3/5/15 - same ':'
// convention), the pinned tick-desk buckets 'tickOracle:<SEC>' /
// 'tickTechnical:<SEC>' (SEC = one of 1/2/3/5/15/30/60/120/180/300), and
// 'screenerRank' (the market-wide Screener board's row for this pair+tf),
// 'chartSignals' (the chart-signal pattern committee's fade-adjusted
// suggested trade), 'leadLag' (is a correlated leader already moving
// first) and 'yesterday' (the T-24h replay echo - a deliberately weak
// prior, confidence capped 30-80), plus
// 'technical' (the Technical Summary panel's whole-ladder consensus) plus
// 'technical:<TF>' for each TECH_LADDER rung (technical:1s, technical:2s,
// technical:3s, technical:5s, technical:15s, technical:30s, technical:1m,
// technical:2m, technical:3m, technical:5m, ... - same TF tokens the panel
// itself uses), and 'reversal' (the Reversal Radar's single most-urgent
// live read) plus 'reversal:<TF>' for the same rungs - a reversal rung
// only ever claims .dir in its two tradeable states (reversing-now or
// confirmed); calm/forming honestly read .dir == none, so "is NOT
// reversing" at a rung is simply `not reversal:1s.active`, and
// 'smc:<KIND>' for each of the 15 SMC concepts (smcNowRead() per kind) -
// "any of the smcs" per direct instruction, without needing 15 new
// MetaConditionSource union members. 'pointFigure'/
// 'rangeBars' are the same "not just renko - p&f, range and all others as
// we see fit" instruction: every chart engine this codebase already keeps
// as its own pure module (analytics/renko.ts, pointfigure.ts, rangebars.ts)
// is reachable from a script the same way, so a new chart type only ever
// needs a new `reads` key here, never a language change.

// MSL's `ind.*` namespace (indicatorCall(), further below) is a thin
// script-callable wrapper over these EXISTING array-returning
// implementations - aliased on import (never renamed in indicators.ts
// itself) purely to keep this module's own helper names (rsi/ema/sma/...
// would otherwise shadow nothing here, but the alias makes "this came from
// indicators.ts, unmodified" unmistakable at every call site below).
import { classifyRegimeRow, MIN_BARS, REGIME_WINDOW, type RegimeRow } from './regimescan'
import { QUOTE_METHODS, quoteMetric, FLOW_METHODS, flowMetric, type QuoteTick } from './quotes'
import {
  rsi as rsiInd,
  ema as emaInd,
  sma as smaInd,
  wma as wmaInd,
  hma as hmaInd,
  kama as kamaInd,
  vwma as vwmaInd,
  atr as atrInd,
  roc as rocInd,
  mom as momInd,
  zscoreSeries as zscoreInd,
  obv as obvInd,
  cmf as cmfInd,
  forceIndex as forceIndexInd,
  parabolicSar as parabolicSarInd,
  macd as macdInd,
  bollinger as bollingerInd,
  stochastic as stochasticInd,
  stochRsi as stochRsiInd,
  smi as smiInd,
  adx as adxInd,
  supertrend as supertrendInd,
} from './indicators'
import { velocitySeriesFor as velSeriesPP, buildFootprint, footprintValueArea, diagonalImbalance, footprintAbsorption, unfinishedAuction, type FootprintBucket } from './otcfootprint'
// `renko.*`/`pf.*`/`ha.*` namespaces (renkoMethod/pfMethod/haMethod below) -
// reuse the SAME pure engines the 'renko'/'pointFigure'/'heikinAshi' verdict
// reads already call (plugins/metastrategy.ts), nothing re-derived. A type-
// only import of Candle (types.ts is a plain shared type module, not a
// domain plugin, so this doesn't break the "no import of custom.ts/
// metastrategy.ts" isolation this file's header describes) plus the three
// engines' own pure functions.
import type { Candle } from '../types'
import { renkoBricks, renkoAtr } from './renko'
import { pointFigure } from './pointfigure'
import { heikinAshiSeries } from './chartsignals'
import { rangeBars } from './rangebars'
import { volumeBars } from './volumebars'
import { computeTpo } from './tpo'
import { computeVolumeProfile } from './volumeprofile'
import { computeDeltaProfile } from './deltaprofile'
import { lineBreak } from './linebreak'
import { kagi, kagiOverlay } from './kagi'
import { computeSwing } from './swing'
import { tickBars, type TickPoint } from './tickbars'
import { computeBaseline } from './baseline'
import { computeAnchorDiff, parseAnchorPeriod, parseAnchorSpec, SP_DEFAULTS, type AnchorSpParams, valueArea, ANCHOR_SIGNALS, parseCondition, evalClause, condFieldNames, conditionStats } from './anchordiff'
import { hvSeries, realizedUpProb, ivFromPayout } from './ivhv'
import { expiryMomentum, priceDisplacement, volAdjustedExpectedMove, reversalRisk, expiryStagnationExhaustion, candleCompletionProbability } from './expiryintel'
import { detectGaps } from './gap'
import { effortBricks } from './effortbricks'
import { computeMrc } from './mrc'
import { computePulseBars } from './pulsebars'
import { computeLiquiditySpring } from './liquidityspring'
import { computeVolatilityEcho } from './volatilityecho'
import { computeTickFootprint } from './tickdesk'
import { computeOutcomeMemory } from './outcomememory'
import { readSignalCore, SIGNAL_MIN_BARS, type SignalCore } from './signalcore'
import { AMD_MIN_BARS, readAmd, type AmdRead } from './mslamd'
import { WYCKOFF_MIN_BARS, readWyckoff, type WyckoffRead } from './mslwyckoff'
import { WW_MIN_BARS, readWeisWave, type WwRead } from './weiswave'
import { buildConfig as schedBuild, setSchedule, schedKey, registerSchedule, lookupSchedule, scheduleBlock, recordScheduleTrade, scheduleText, scheduleTradesToday, scheduleTradesThisHour } from './schedule'
import { SMCX_MIN_BARS, readSmcx, type SmcxRead } from './mslsmcx'
import { smtDivergence } from './smt'
import { pairLead, conditionalEdge, pairSignal } from './pairlead'
import { type BarAt, currencyMove, fairPrice, fresh, lastAtOrBefore, splitPair } from './pairlink'
import { readBlocks, readJudas, readSoup, type BlockRead, type JudasRead } from './mslpatterns'
import { computeSwings, nth as swNth, legPrice as swLegPrice, legBars as swLegBars, retraceOfLast, readEw2, ewLen, ewRatio, ewProj, ewInvalid, ewConfirmed, EW_STAGES, SW_MIN_BARS, type Swings } from './swingengine'
import { luxSmc, LUX_FIELDS } from './luxsmc'
import { pmax, pmaxSource } from './pmax'
import { maSeries, dema, t3, hema, vwapDaily, hullSeries } from './mamix'
import { readEm, emUpper, emLower, emZ, emSigmaAt, emModeFromCode, emParams, EM_MIN_BARS } from './expectedmove'
import { detectChartPatterns2, readAutoTrend, readElliott, CP_MIN_BARS, CHART_PATTERN_NAMES, type CpHit, type AutoTrend, type EwRead } from './patternengine'
import { readPmm } from './pmm'
import { detectPatterns } from './patterns'
import { readSr, SR_MIN_BARS, type SrRead } from './mslsr'
import type { PatternHit } from '../types'
import { stepSage, sageKey, sageRec, sageStats, sageText } from './sage'
import { readSp, readSsp, type SpPoint, type ShockMode, type PressureMode } from './sp'
import { stepLimit, limitKey, limitRec, limitText, buildLevelBook, type LimitMode } from './sagelimit'
import { stepHold, holdKey, holdRec, clearHolds, inReplay, replayBypassOn, stepBypass, clearBypass } from './timing'
import { brokerNowMs, iqZoneHours, orderLeadMs } from '../lib/brokerclock'
import { ffCanonical, ffDirection, type FfSummary, type TraderStat } from './fftrades'
import { mfbCanonical, mfbDirection, mfbHeatFrame, type MfbRow } from './mfbsentiment'
import { isOtcTicker } from '../lib/otc'
import { planEntry, predictNominal, normalizeEntryTiming, DEFAULT_ENTRY_TIMING } from './entrytiming'
import { liveRiskOutcomes, riskStats, sessionAt, minsIn, minsLeft, inWindow, inDates, weekendAt, type RiskOutcome } from './mslrisk'
import { readPullback, PB_MIN_BARS, type PullbackRead } from './pullback'
import { readSnr, readFibs, readZones, readTrend, FASTLEVELS_MIN_FAST } from './fastlevels'
import { readMsnr, readCrt, MSNR_MIN_BARS, type MsnrRead } from './msnr'
import { readPolarity, POLAR_MIN_BARS, POLAR_BASES, type PolarRead, type PolarBaseRead } from './polarity'
import { readReversal, REVMSL_MIN_BARS, type RevRead } from './revmsl'
import { readControl, CONTROL_MIN_BARS, type ControlSnap } from './control'
import { predictNextCandle, ORACLE_MIN_CANDLES, ORACLE_EVAL_WINDOW, type NextCandlePrediction } from './nextcandle'
import { aiReadingFor, inMslBacktest } from './mslai'
import { readLearn, DISCOVER_MIN_BARS, type LearnRead } from './discover'
import { readMarket, readAdapt, MARKETMIND_MIN_BARS, type MarketRead, type AdaptRead } from './marketmind'
import { readPowerProb, POWERPROB_MIN_BARS, type PowerProbRead } from './powerprob'
import { MMXM_MIN_BARS, readMmxm, type MmxmRead } from './mslmmxm'
import { PV_MIN_BARS, readPv, type PvRead } from './mslpv'
import { anchorPrior } from './otcfinger'
import { isUsDst, isWeekend, isMaintenance, minsToMaintenance, minsToWeekend, isClockSafe, clockSession, isHot, isUsDataWindow } from './marketclock'
import { CNN_DEFAULTS, HONEST_MIN_N, HONEST_P, cnnMinBars, readCnn, type CnnConfig, type CnnRead } from './mslcnn'
import {
  FIB_MIN_BARS, FIB_RATIOS, VOL_MIN_BARS, fibSwing, fibRetr, fibExt, fibPos, fibArc, fibTimeZone, readPivots, readVol, type FibSwing,
} from './mslfib'
import {
  MODEL_MIN_BARS, HURST_MIN_BARS, CM_MIN_BARS, STAT_NAMES, readOU, readMarkov, statValue, cmRead, cmHas, cmRevealedHas, cmDir, cmSmart,
  type OUModel, type MarkovModel,
} from './mslmodels'
import { storyRenko, storyKagi, storyEffort, storyHeikin, storyTickBars, storyTicks, storyBaseline, storyFootprint, CHART_STORY_TYPES, type ChartStory } from './charttypestory'
import { readMtf } from './mtfstory'
import { readCauseEffect, combineCeMtf } from './causeeffect'
import { readCfdPlan } from './cfdplan'
import { readNextMove, combineNmPm } from './nextmove'
import { readWeather } from './weather'
import { readEditor } from './editor'
import { readDao } from './dao'
import { readChess } from './chess'
import { readHa, haFilter } from './hapredict'
import { readPlan } from './tradingplan'
import { readStory, readRoc, readWindowStory, readStructure, readFormingStory, cutBars } from './candlestory'
import { oscillatorVotes, maVotes, TECH_MIN_BARS, TECH_BARS_PER_RUNG, type TechVote } from './technicals'

export interface MslSourceRead {
  direction: 'call' | 'put' | 'none'
  confidence: number // 0..100
  /** OPTIONAL: the source's own headline numeric metric, in its native scale
   * (documented per source by whoever builds the reads map - e.g. a
   * next-expiry rung reports pWin 0..1, the tick oracle its walk-forward
   * score, renko its signed streak). Exposed to scripts as the `.value`
   * field; a source without a headline number omits it and `.value`
   * honestly reads 0. */
  value?: number
}

/** A source read, tagged so it's distinguishable from a plain string at
 * runtime (MslValue has no other object variant). Both the caller's static
 * `reads` map AND a signal-function call (see MslSignalResolver below) now
 * produce this SAME shape, so `.dir`/`.conf`/etc. work identically either
 * way - "oracle.dir" and "candle('Bullish Engulfing', call).dir" are the
 * same kind of thing to the evaluator. */
export interface MslReadValue extends MslSourceRead {
  readonly __mslRead: true
}

function readValue(r: MslSourceRead): MslReadValue {
  return {
    __mslRead: true,
    direction: r.direction,
    confidence: r.confidence,
    ...(r.value !== undefined && Number.isFinite(r.value) ? { value: r.value } : {}),
  }
}

function isReadValue(v: unknown): v is MslReadValue {
  return typeof v === 'object' && v !== null && (v as MslReadValue).__mslRead === true
}

/** MSL: a rolling numeric series (e.g. `ind.rsi(14)`) - chronological
 * ascending, same convention as EvalCtx's own close/high/low/... arrays
 * (last element = the latest closed bar). `[-1]`/`[-2]`/... index FROM that
 * latest end: `ser[-1]` = values[length-1] (latest), `ser[-2]` = one bar
 * back, etc - see indexSeries() below for the exact mapping. Tagged the
 * same way MslReadValue is, so evalExpr's existing "is this a composite
 * value, not a plain number" guards (truthy/asNum) extend to it for free. */
export interface MslSeriesValue {
  readonly __mslSeries: true
  values: number[]
}

function seriesValue(values: number[]): MslSeriesValue {
  return { __mslSeries: true, values }
}

function isSeriesValue(v: unknown): v is MslSeriesValue {
  return typeof v === 'object' && v !== null && (v as MslSeriesValue).__mslSeries === true
}

/** MSL: one historical bar's OHLCV + derived shape, from `bar(-n)`.
 * Field access only (`.o`/`.open`, `.h`/`.high`, `.l`/`.low`, `.c`/`.close`,
 * `.v`/`.volume`, `.body`, `.range`, `.upper_wick`, `.lower_wick`) - see
 * fieldOf() below. */
export interface MslBarValue {
  readonly __mslBar: true
  o: number
  h: number
  l: number
  c: number
  v: number
  body: number
  range: number
  upperWick: number
  lowerWick: number
}

function isBarValue(v: unknown): v is MslBarValue {
  return typeof v === 'object' && v !== null && (v as MslBarValue).__mslBar === true
}

/** MSL: a named bundle of sub-values, for an indicator call that
 * naturally returns more than one series (`ind.macd(12,26,9)` ->
 * `{macd, signal, hist}`, `ind.bb(20,2)` -> `{upper, mid, lower, width,
 * percentB}`, `ind.stoch(14,3,3)` -> `{k, d}`, `ind.adx(14)` -> `{adx,
 * plusDI, minusDI}`, `ind.supertrend(10,3)` -> `{line, dir}`). Each named
 * field is itself a full MslValue (almost always a series) - `.field`
 * access just looks the name up, see fieldOf() below. */
export interface MslBundleValue {
  readonly __mslBundle: true
  fields: Record<string, MslValue>
}

function bundleValue(fields: Record<string, MslValue>): MslBundleValue {
  return { __mslBundle: true, fields }
}

function isBundleValue(v: unknown): v is MslBundleValue {
  return typeof v === 'object' && v !== null && (v as MslBundleValue).__mslBundle === true
}

/** MSL: a script-built array (`[1, 2, 3]`, `array()`), 0-based, negative index counts from the end. Plain values only (numbers/booleans/text/arrays). */
export interface MslArrayValue {
  readonly __mslArray: true
  items: MslValue[]
}
function arrayValue(items: MslValue[]): MslArrayValue {
  return { __mslArray: true, items }
}
function isArrayValue(v: unknown): v is MslArrayValue {
  return typeof v === 'object' && v !== null && (v as MslArrayValue).__mslArray === true
}

/** MSL: a script-built map / record (`{ a: 1, b: [2, 3] }`): string keys, any values. Read `m.a` / `m["a"]`, write `m.a = v` / `m["a"] = v`. */
export interface MslMapValue {
  readonly __mslMap: true
  fields: Record<string, MslValue>
}
function mapValue(fields: Record<string, MslValue>): MslMapValue {
  return { __mslMap: true, fields }
}
function isMapValue(v: unknown): v is MslMapValue {
  return typeof v === 'object' && v !== null && (v as MslMapValue).__mslMap === true
}
const MSL_MAX_KEYS = 500

/** Any non-plain MSL value - a source/signal read, a series, a bar, or a
 * bundle. None of these can be used directly as a number/boolean (compare,
 * add, "and"/"or") - a script must narrow to a plain value first, via
 * `.field` (read/bar/bundle) or `[n]`/`.method()` (series). Centralizes the
 * guard truthy()/asNum() both already had for reads alone. */
function isComposite(v: unknown): v is MslReadValue | MslSeriesValue | MslBarValue | MslBundleValue | MslArrayValue | MslMapValue {
  return isReadValue(v) || isSeriesValue(v) || isBarValue(v) || isBundleValue(v) || isArrayValue(v) || isMapValue(v)
}

export type MslValue = number | boolean | string | MslReadValue | MslSeriesValue | MslBarValue | MslBundleValue | MslArrayValue | MslMapValue

/** The raw per-bar history a script's `ind.*`/`bar(-n)` primitives read
 * from - chronological ascending, index n-1 = the latest CLOSED bar, same
 * shape/convention strategies/custom.ts's EvalCtx already uses for its own
 * close/high/low/open/volume/atr/body/range arrays (passed in directly,
 * duck-typed - this module still never imports custom.ts, same dependency-
 * isolation this file's header already explains for the reads map). Optional
 * everywhere: a caller with no candle history (or one that only wants the
 * panel-source side of the language) simply omits it, and `ind.*`/`bar()`
 * fail closed with a clear error instead of silently reading nothing. */
export interface MslSeriesCtx {
  open: number[]
  high: number[]
  low: number[]
  close: number[]
  volume: number[]
  /** Candle open times (epoch seconds), one per bar. Optional: only the `signal.*`
   * namespace needs them (SMC kill-zones key on the UTC hour, the bar length
   * comes from the gaps). Every production producer fills it in; a context
   * without it makes `signal.*` fail closed. */
  time?: number[]
  /** `smt.*`: resolves ANOTHER pair's series on this evaluation's timeframe (live: the partner's closed candles; backtest: the partner candles up to
   * the evaluated bar). Absent = the context has no partner support and `smt.*` fails closed. */
  partner?: (asset: string) => MslSeriesCtx | undefined
  /** `pair.*`: one partner bar by time (the newest at or before it). A backtest supplies it because copying a partner's whole history per bar is slow; live it is read out of `partner`. */
  partnerAt?: BarAt
  /** WHICH pair this series is (the evaluator's own asset, live and backtest);
   * `otc.*` resolves its per-pair anchor clock through it, so a script can trade
   * AROUND the pair's daily re-anchor instead of through it. Optional: callers
   * that don't set it make `otc.*` fail closed with "needs the evaluated pair". */
  asset?: string
}

/** Bundles the three things every evalExpr/explainExpr call threads through
 * unchanged (the static `reads` map, the signal-function `resolve`r, and the
 * optional raw-series `series` ctx) into one object, so a deeper recursive
 * call is `(subExpr, env, ctx)` instead of three positional params that have
 * to be repeated correctly at every call site. */
export interface EvalEnv {
  /** `sig.*`: re-runs THIS script on the series with its newest j bars removed (null inside such a replay, where `sig.*` reads neutral) */
  selfReplay?: (j: number) => { direction: 'call' | 'put' | 'none'; error?: string; expiryMin?: number; barSec?: number }
  /** true while this evaluation IS a `sig.*` replay */
  inReplay?: boolean
  sigScan?: Map<number, { dirs: number[]; errors: number; firstError: string }>
  sigOut?: Map<string, number>
  reads: Record<string, MslSourceRead>
  /** values for the script's `input` statements (a slot's edits); anything missing / invalid uses the script default */
  inputs?: Record<string, MslInputValue>
  resolve?: MslSignalResolver
  series?: MslSeriesCtx
  /** MSL: the optional trailing timeframe string on `ind.*(...)`/
   * `ohlc(-n, tf)` ("5m", "1h", ...) - looks up (and the caller is expected
   * to cache) that timeframe's OWN MslSeriesCtx, fetched from a SEPARATE
   * candle history than this pair's native tf. Undefined means the caller
   * built no cross-timeframe support (e.g. a context with only panel
   * reads) - a TF-suffixed call then fails closed with a clear error, same
   * convention as `series` being absent. Returning undefined for an
   * unrecognized/unavailable tf (vs throwing) lets the caller distinguish
   * "no cross-TF support at all" from "that specific tf has no data yet" -
   * both still fail the call closed, just with a more specific message. */
  seriesFor?: (tf: string) => MslSeriesCtx | undefined
  /** MSL/omni-trader: the CURRENTLY FORMING (unclosed) bar's OHLCV-so-
   * far, snapshotted at evaluation time - a `live()` call reads this.
   * Deliberately separate from `series`/`ohlc()` (which only ever see
   * CLOSED, settled bars - that guarantee stays intact for every existing
   * script): a caller that wants sub-bar reactivity passes this in
   * ADDITIONALLY, it never replaces the closed-bar series. Undefined
   * (every caller except the omni-trader) means `live()` fails closed. */
  liveBar?: MslBarValue
  /** MSL/omni-trader: the raw tick buffer (price-change events, ms
   * timestamps, chronological ascending) backing the `tick.*` namespace -
   * real broker tick data (see plugins/otcfootprint.ts), not a candle-
   * bucket aggregate. Undefined means no live tick feed was wired in (the
   * normal case for every evaluator except the omni-trader) - `tick.*`
   * calls then fail closed with a clear error, same convention as
   * `series`/`liveBar` being absent. */
  liveTicks?: readonly { ts: number; price: number; bid?: number; ask?: number }[]
  /** Wall-clock "now" (ms) that `tick.*` windows are measured back FROM.
   * AUDIT FIX: measuring back from the LAST TICK'S OWN timestamp instead
   * (the first version of this) can never detect a real stall - if ticks
   * genuinely stop arriving, the buffer's last entry stops advancing, but
   * the window just before it still has the same old ticks in it forever,
   * so "velocity dropped to zero 3 seconds ago" would never show up no
   * matter how long the real stall lasts. Measuring from actual wall-clock
   * now means a stall becomes visible as soon as it's been quiet for
   * `windowSec`. Defaults to Date.now() when ticks are supplied but this
   * isn't (set explicitly for a deterministic replay/test). */
  liveNowMs?: number
  /** `since()`/`streak()`'s scope key - everything except the call-site
   * sequence number (ctx builds `${stateKeyPrefix}|${seq}`). The CALLER
   * decides what this identifies (metastrategy.ts uses `${specId}|
   * ${asset}|${tf}`) - this module never knows or cares what a spec/asset/
   * tf even are, same dependency-isolation every other EvalEnv field here
   * already keeps. Undefined means the caller wired no state tracking in
   * - `since()`/`streak()` then fail closed. */
  stateKeyPrefix?: string
  /** The CLOSED bar this evaluation is for, epoch seconds - `since()`/
   * `streak()`'s dedup key (MslStateStore.observe() below only advances a
   * counter the FIRST time it sees a given barTimeSec for a given key, so
   * a re-run on the same still-open bar - the two-pass configure retry, a
   * tight poll loop - never double-counts). Undefined means the same as
   * stateKeyPrefix being undefined: `since()`/`streak()` fail closed. */
  barTimeSec?: number
  /** BUG FIX (flagged repeatedly across the roadmap tracker and capability
   * matrix as a standing gap, closed in the footprint-completion follow-up):
   * the SAME `configure <path> = <value>` statements a script already
   * collects into MslEvalResult.configs (see evaluateStrategyScript below)
   * - but by reference, LIVE, so a namespace method evaluated LATER in the
   * same script (the renko, pf, rangebars, volumebars, vp, dp, linebreak,
   * kagi, and swing namespaces) can read its own sizing overrides
   * at call time, not just have them collected and handed to the CALLER for
   * a SEPARATE future run. Before this fix, `configure vp.binCount = 30`
   * followed by `vp.poc()` in the same script had ZERO effect on that call
   * - the override only ever reached `plugins/metastrategy.ts`'s readSource()
   * switch (the live VERDICT-source path), never a raw namespace call
   * evaluated directly inside evaluateStrategyScript(). Undefined (the
   * normal case for a reads-only evaluation with no configure statements,
   * or a caller that built no `configs` object at all) means every
   * namespace method below falls back to its engine's own hardcoded
   * default, exactly the pre-fix behavior - this is purely additive. */
  configs?: Record<string, number | boolean | string>
  /** user fn definitions + the interpreter's budgets / scopes (see execBlock) */
  fns?: Record<string, MslFn>
  globalEnv?: Record<string, MslValue>
  ops?: { n: number }
  fnDepth?: number
  effFrame?: boolean
  /** the feed's latest price at evaluation time (market.getPrice) - timing.hold's fallback when the tick buffer is empty or stale */
  spotPrice?: number
  trace?: string[]
  arrFrame?: WeakSet<object>
  persist?: Set<string>
  varRec?: { committed: Map<string, PV>; pending: Map<string, PV> }
  draws?: MslDraw[]
  drawKeys?: Set<string>
  plots?: MslPlotOut
  /** drawing-tool scripts: shape.* output + the anchors the user clicked */
  shapes?: MslShapeOut
  anchorsIn?: { t: number; p: number }[]
  panel?: MslPanelOut
  positions?: MslPosView[]
  posUpdates?: Map<number, Record<string, number>>
  exits?: { id: number; frac: number }[]
}

/** Shared config-override readers for the namespace methods below - same
 * shape as plugins/metastrategy.ts's own cfgNum()/cfgBool(), duplicated
 * rather than imported (dependency-isolation convention this codebase keeps
 * throughout; see e.g. analytics/momentumscore.ts's module header for the
 * same reasoning applied elsewhere). Reads from ctx.configs, which is
 * either the live, in-progress `configs` map a script's own `configure`
 * statements are writing into THIS SAME run (see EvalEnv.configs' doc
 * comment), or whatever a caller pre-seeded it with (e.g. a saved spec's
 * previously-collected overrides) - either way, undefined/missing/wrong-
 * typed always means "use the engine's own default", never a thrown error -
 * configure overrides are an optional convenience, not a requirement. */
function cfgNumLang(ctx: EvalEnv, key: string, fallback: number | undefined): number | undefined {
  const v = ctx.configs?.[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** `since()`/`streak()`'s per-call-site memory. Deliberately NOT a general
 * state.* read/write primitive (see the module header's "SINCE ADDED (2)"
 * note) - just these two narrow counters, in-memory, reset on restart. One
 * module-level singleton; `clearMslState()` lets a caller invalidate every
 * key under one prefix (metastrategy.ts calls it when a script-built spec
 * is re-saved, so an edited script never inherits a stale counter from its
 * previous version). */
interface MslStateRecord {
  lastBarTimeSec: number
  lastTrue: boolean
  sinceBars: number
  streakBars: number
}
/** Sentinel for "cond has never been true yet" - large rather than -1 so a
 * script written as `since(x) > 20` (or any plain threshold check) reads
 * correctly as true without a special "never happened" case to guard for. */
const MSL_SINCE_NEVER = 1_000_000

class MslStateStore {
  private recs = new Map<string, MslStateRecord>()

  observe(key: string, barTimeSec: number, condTrue: boolean): MslStateRecord {
    const existing = this.recs.get(key)
    if (existing && existing.lastBarTimeSec === barTimeSec) return existing // already advanced for this bar
    const rec: MslStateRecord = existing
      ? {
          lastBarTimeSec: barTimeSec,
          lastTrue: condTrue,
          sinceBars: condTrue ? 0 : existing.sinceBars >= MSL_SINCE_NEVER ? MSL_SINCE_NEVER : existing.sinceBars + 1,
          streakBars: condTrue ? (existing.lastTrue ? existing.streakBars + 1 : 1) : 0,
        }
      : { lastBarTimeSec: barTimeSec, lastTrue: condTrue, sinceBars: condTrue ? 0 : MSL_SINCE_NEVER, streakBars: condTrue ? 1 : 0 }
    this.recs.set(key, rec)
    return rec
  }

  clearPrefix(prefix: string): void {
    const needle = `${prefix}|`
    for (const key of this.recs.keys()) if (key.startsWith(needle)) this.recs.delete(key)
  }
}

const mslStateStore = new MslStateStore()

/** Invalidate every `since()`/`streak()` counter scoped under one
 * `stateKeyPrefix` (e.g. a meta-strategy spec id) - call this whenever the
 * script that prefix belongs to changes, so edited logic never resumes
 * counting from a previous version's state. */
type PV = number | boolean | string | PV[] | { __pvmap: true; f: Record<string, PV> }
class MslVarStore {
  private recs = new Map<string, { bar: number; committed: Map<string, PV>; pending: Map<string, PV> }>()
  /** state as of the START of this bar: the previous bar's last evaluation commits when a NEW bar time shows up, so a repeated evaluation of the same bar (live polling) never double-advances a variable */
  begin(prefix: string, bar: number): { committed: Map<string, PV>; pending: Map<string, PV> } {
    let r = this.recs.get(prefix)
    if (!r) this.recs.set(prefix, (r = { bar, committed: new Map(), pending: new Map() }))
    else if (r.bar !== bar) { r.committed = new Map(r.pending); r.bar = bar }
    return r
  }
  clearPrefix(prefix: string): void { this.recs.delete(prefix) }
}
const mslVarStore = new MslVarStore()
const clonePV = (v: PV): PV => (Array.isArray(v) ? v.map(clonePV) : typeof v === 'object' ? { __pvmap: true, f: Object.fromEntries(Object.entries(v.f).map(([k, x]) => [k, clonePV(x)])) } : v)
function toPV(v: MslValue, name: string): PV {
  if (isArrayValue(v)) return v.items.map((x) => toPV(x, name))
  if (isMapValue(v)) return { __pvmap: true, f: Object.fromEntries(Object.entries(v.fields).map(([k, x]) => [k, toPV(x, name)])) }
  if (isComposite(v)) throw new MslRuntimeError(`variable "${name}": persistent variables hold numbers, booleans, text, arrays and maps of those - not ${compositeKind(v)}`)
  return v as number | boolean | string
}
const fromPV = (v: PV): MslValue => (Array.isArray(v) ? arrayValue(v.map(fromPV)) : typeof v === 'object' ? mapValue(Object.assign(Object.create(null), Object.fromEntries(Object.entries(v.f).map(([k, x]) => [k, fromPV(x)])))) : v)

export function clearMslState(stateKeyPrefix: string): void {
  mslVarStore.clearPrefix(stateKeyPrefix)
  mslStateStore.clearPrefix(stateKeyPrefix)
  clearHolds(stateKeyPrefix)
  clearBypass(stateKeyPrefix)
}

function requireMslState(ctx: EvalEnv, fn: string, seq: number | undefined, condTrue: boolean): MslStateRecord {
  if (seq === undefined) throw new MslRuntimeError(`"${fn}(...)" internal error - call site wasn't assigned a state slot (parser bug)`)
  if (ctx.stateKeyPrefix === undefined || ctx.barTimeSec === undefined) {
    throw new MslRuntimeError(`${fn}() needs bar-close state tracking, which is not available in this evaluation context`)
  }
  return mslStateStore.observe(`${ctx.stateKeyPrefix}|${seq}`, ctx.barTimeSec, condTrue)
}

/** Resolves a function call the core language doesn't itself know (i.e.
 * not one of avg/sum/min/max/count/abs) into a source read - this is how
 * AI Lab's signal vocabulary (candle/bar/ha/line/renko/pf/indicator/...,
 * see strategies/signalscript.ts) plugs into the SAME language Meta-
 * Strategy already uses, without this module needing to know anything
 * about candles, indicators, or any other domain - it just asks the
 * caller "what does this call resolve to right now" and gets back a
 * direction+confidence, exactly like a named `reads` entry. Args are
 * already-evaluated plain values (never another read - see the guard in
 * evalExpr's 'call' case); the resolver throws to fail the whole script
 * evaluation (caught the same way any other runtime error is), or returns
 * a read normally. */
export type MslSignalResolver = (fn: string, args: (number | boolean | string)[]) => MslSourceRead

export interface MslEvalResult {
  direction: 'call' | 'put' | 'none'
  confidence: number // 0..100
  /** set by an "expiry = <minutes>" statement (whole minutes, clamped 1-60)
   * - the caller decides what to do with the script's preferred horizon
   * (Meta Trader surfaces it in its eval result; the engines' own honesty
   * gates still apply on top of it). */
  expiryMin?: number
  /** collected "configure <key> = <value>" statements (last write wins) -
   * the CALLER validates every key against its own whitelist and applies
   * them when building the reads; unknown keys fail the script closed. */
  configs?: Record<string, number | boolean | string>
  /** human-readable evaluation trace - which when-clauses fired, final
   * confidence source - surfaced in the Meta Strategy Lab's test panel so
   * a script's behavior is inspectable, not a black box. */
  trace: string[]
  error?: string
  /** `draw.*` output of this evaluation (chart overlays), deduplicated */
  draws?: MslDraw[]
  /** `plot.*` output of this evaluation (indicator script: lines / histogram / levels / markers / zones for ONE bar) */
  plots?: MslPlotOut
  /** `shape.*`/`tool.*` output of a DRAWING-TOOL script */
  shapes?: MslShapeOut
  /** `panel.*` output of this evaluation (dock-panel row / tiles / notes / mini charts); absent when the script never calls panel.* */
  panel?: MslPanelOut
  /** managed-trade directives evaluated at entry when a side fired (`pos.stop = ...` etc.) */
  entry?: { stop?: number; target?: number; trail?: number; breakeven?: number; size?: number; max?: number }
  /** per-open-position level updates (`pos.stop = ...` re-evaluated on each later bar) and exit orders (`exit when ...`) */
  posUpdates?: { id: number; stop?: number; target?: number; trail?: number; breakeven?: number; size?: number }[]
  exits?: { id: number; frac: number }[]
}

/** One open managed position as a script sees it through `pos.*` (see backtestMslManaged). */
export interface MslPosView { id: number; dir: 1 | -1; entry: number; bars: number; best: number; worst: number; left: number; stop: number; target: number; trail: number; size: number; initStop: number; breakeven?: number }

/** `panel.*` output (see panelMethod): what a script wants shown in a dock panel. One evaluation = one pair. Per-pair parts: `cols` (that pair's table row), `group` (which list it joins), `detail` (expandable row lines), `heat` (its heatmap cell), `aggs` (its contribution to cross-pair stats), `sort`/`hide`.
 * Focus-pair parts (the pair on the user's chart): `items` (tiles, notes, charts, gauges, ladders, candles, buttons) plus `layout`/`limit`/`controls`/`tfs`. */
export type MslPanelFmt = 'num' | 'int' | 'pct' | 'signed' | 'text' | 'badge' | 'bar' | 'dir' | 'spark' | 'button'
/** a SAFE panel button action: navigation / clipboard / re-run / set one of the script's own inputs. Nothing here touches money, orders or trader config. */
export interface MslPanelAction { do: 'load' | 'tab' | 'copy' | 'refresh' | 'set'; a?: string; b?: string | number }
export interface MslPanelBtn { text: string; act: MslPanelAction; color?: string }
export interface MslPanelCell { label: string; value: number | string | number[]; fmt: MslPanelFmt; color?: string; btns?: MslPanelBtn[] }
export interface MslPanelPlace { sec?: string; tab?: string }
export type MslPanelItem = MslPanelPlace & (
  | { k: 'card'; label: string; value: number | string; fmt: MslPanelFmt; color?: string; sub?: string }
  | { k: 'text'; text: string; color?: string; style: 'h' | 'p' | 'small' }
  | { k: 'series'; label: string; kind: 'spark' | 'bars' | 'line'; values: number[]; color?: string }
  | { k: 'gauge'; label: string; value: number; min: number; max: number; color?: string; sub?: string }
  | { k: 'dial'; label: string; value: number; text: string; sub?: string }
  | { k: 'ladder'; label: string; labels: string[]; values: number[]; values2?: number[]; color?: string; color2?: string }
  | { k: 'candles'; label: string; o: number[]; h: number[]; l: number[]; c: number[]; overlays: { values: number[]; color?: string }[]; levels: { price: number; color?: string; text?: string }[] }
  | { k: 'button'; label: string; act: MslPanelAction; color?: string }
)
export type MslPanelAggFn = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'pct'
export interface MslPanelAgg { label: string; value: number; fn: MslPanelAggFn; fmt: MslPanelFmt; color?: string }
export interface MslPanelOut {
  title?: string
  cols: MslPanelCell[]
  sort?: { value: number; dir: 'asc' | 'desc' }
  hide?: boolean
  group?: { name: string; color?: string; sub?: string }
  detail: string[]
  heat?: { value: number; text?: string; color?: string }
  heatScale?: { lo: number; hi: number }
  aggs: MslPanelAgg[]
  items: MslPanelItem[]
  secs: { name: string; closed: boolean }[]
  layout?: { mode: 'stack' | 'columns' | 'tabs'; n?: number }
  limit?: number
  /** panel.refresh(sec): how often the panel re-runs (and how long a pair's result may be reused) - overrides the panel's saved refresh */
  refresh?: number
  controls?: string[]
  tfs?: string[]
  /** the placement the NEXT item gets (set by panel.section / panel.tab) */
  cur: MslPanelPlace
}
export function emptyPanelOut(): MslPanelOut { return { cols: [], detail: [], aggs: [], items: [], secs: [], cur: {} } }

/** `plot.*` output of ONE evaluation (= one bar) of an INDICATOR script - see plotMethod. analytics/mslindicator.ts evaluates the script bar by bar and stitches these into chart series. */
export interface MslPlotLine { name: string; value: number; color?: string; style?: string; width?: number }
export interface MslPlotOut {
  title?: string
  mode?: 'bars' | 'live'
  replaces?: string
  pane?: 'overlay' | 'sub'
  desc?: string
  category?: string
  lines: MslPlotLine[]
  hist?: { value: number; color?: string }
  levels: number[]
  band?: [number, number]
  fills: [string, string][]
  markers: { dir: 'up' | 'down'; text?: string; color?: string; ago?: number }[]
  zones: { color?: string }[]
  /** plot.candle(o,h,l,c): the CHART-TYPE bar this evaluation builds (a script that calls it is a chart type, not an indicator) */
  bar?: { o: number; h: number; l: number; c: number; up?: string; down?: string }
}
export function emptyPlotOut(): MslPlotOut { return { lines: [], levels: [], fills: [], markers: [], zones: [] } }
export function plotUsed(p: MslPlotOut): boolean { return !!(p.title || p.pane || p.mode || p.replaces || p.lines.length || p.hist || p.levels.length || p.band || p.fills.length || p.markers.length || p.zones.length || p.bar) }

/** `shape.*` output of a drawing-tool script. Times are epoch seconds, prices absolute; the chart maps them to pixels. */
export type MslShape =
  | { k: 'line'; t1: number; p1: number; t2: number; p2: number; color?: string; width?: number; style?: string; ext?: 'none' | 'right' | 'both' }
  | { k: 'hline'; p: number; color?: string; width?: number; style?: string; text?: string }
  | { k: 'vline'; t: number; color?: string; width?: number; style?: string }
  | { k: 'box' | 'ellipse'; t1: number; p1: number; t2: number; p2: number; color?: string; fill?: number; width?: number; ext?: 'none' | 'right' }
  | { k: 'arrow'; t1: number; p1: number; t2: number; p2: number; color?: string; width?: number }
  | { k: 'text'; t: number; p: number; text: string; color?: string; size?: number }
  | { k: 'poly'; pts: { t: number; p: number }[]; color?: string; fill?: number; width?: number; closed?: boolean }
  /** circle / spiral are drawn in PIXEL space (a true circle, whatever the zoom): centre = point 1, radius = pixel distance to point 2 times scale */
  | { k: 'circle'; t1: number; p1: number; t2: number; p2: number; scale?: number; color?: string; fill?: number; width?: number }
  | { k: 'spiral'; t1: number; p1: number; t2: number; p2: number; color?: string; width?: number }
export interface MslShapeOut { title?: string; desc?: string; category?: string; replaces?: string; anchors?: number; freehand?: boolean; shapes: MslShape[] }
export function emptyShapeOut(): MslShapeOut { return { shapes: [] } }
export function shapeUsed(o: MslShapeOut): boolean { return !!(o.title || o.anchors || o.freehand || o.replaces || o.shapes.length) }

export type MslDrawKind = 'line' | 'hline' | 'zone' | 'label' | 'marker' | 'column'
export interface MslDraw { kind: MslDrawKind; p1?: number; t1?: number; b1?: number; p2?: number; t2?: number; b2?: number; top?: number; bottom?: number; text?: string; color?: string; style?: string }

// ---------- tokenizer ----------

type TokKind =
  | 'num' | 'str' | 'ident' | 'dot' | 'comma' | 'lparen' | 'rparen' | 'lbracket' | 'rbracket' | 'eq_assign'
  | 'lbrace' | 'rbrace' | 'colon' | 'percent' | 'opassign' | 'eqeq' | 'neq' | 'gte' | 'lte' | 'gt' | 'lt' | 'plus' | 'minus' | 'star' | 'slash'
  | 'and' | 'or' | 'not' | 'let' | 'call_kw' | 'put_kw' | 'when' | 'confidence_kw'
  | 'expiry_kw' | 'configure_kw' | 'eof'

interface Token {
  kind: TokKind
  value: string
  line: number
}

const KEYWORDS: Record<string, TokKind> = {
  and: 'and',
  or: 'or',
  not: 'not',
  let: 'let',
  call: 'call_kw',
  put: 'put_kw',
  when: 'when',
  confidence: 'confidence_kw',
  expiry: 'expiry_kw',
  configure: 'configure_kw',
}

class MslSyntaxError extends Error {}

/** AUDIT: strip a '#' comment to end-of-line WITHOUT cutting '#' inside a
 * string literal (`candle('Bull #3', call)` used to lose the tail of its
 * own first argument to the comment pass, then fail to parse). Quote-aware
 * scan: a '#' opens a comment only outside '...' / "...". */
function stripComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if (c === '#') return line.slice(0, i)
  }
  return line
}

function tokenize(src: string): Token[] {
  const lines = src.split('\n')
  const toks: Token[] = []
  for (let li = 0; li < lines.length; li++) {
    const line = stripComment(lines[li]) // '#' starts a comment - rest of the line is dropped
    let i = 0
    while (i < line.length) {
      const c = line[i]
      if (c === ' ' || c === '\t' || c === '\r') {
        i++
        continue
      }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(line[i + 1] ?? ''))) {
        let j = i
        while (j < line.length && /[0-9.]/.test(line[j])) j++
        const word = line.slice(i, j)
        // AUDIT: a multi-dot token like "1.2.3" used to tokenize happily and
        // Number() to NaN - a NaN atom that flowed through arithmetic into
        // confidence (Math.max/min pass NaN straight through) and OUT of the
        // evaluator as a tradeable decision. Reject at the source instead:
        // the parser only ever sees finite literals now.
        const numVal = Number(word)
        if (!Number.isFinite(numVal)) throw new MslSyntaxError(`line ${li + 1}: malformed number "${word}"`)
        toks.push({ kind: 'num', value: word, line: li + 1 })
        i = j
        continue
      }
      if (c === "'" || c === '"') {
        const quote = c
        let j = i + 1
        while (j < line.length && line[j] !== quote) j++
        // AUDIT: an unterminated string used to be silently accepted as the
        // rest-of-line (a typo like 'Bullish Engulfing without its closing
        // quote changed the script's meaning instead of failing at save).
        if (j >= line.length) throw new MslSyntaxError(`line ${li + 1}: unterminated string literal - missing closing ${quote}`)
        toks.push({ kind: 'str', value: line.slice(i + 1, j), line: li + 1 })
        i = j + 1
        continue
      }
      if (/[A-Za-z_]/.test(c)) {
        let j = i
        // a ':' belongs to a source id only when glued to a following letter/digit (smc:FVG, nextExpiry:5) - "{x: 1}" keeps its colon;
        // a '-' only inside such an id and before a letter (so "i-1" is i minus 1, but meta ids with a colon may still contain one)
        while (j < line.length) {
          const ch = line[j]
          if (/[A-Za-z0-9_]/.test(ch)) { j++; continue }
          if (ch === ':' && /[A-Za-z0-9_]/.test(line[j + 1] ?? '')) { j++; continue }
          if (ch === '-' && line.slice(i, j).includes(':') && /[A-Za-z]/.test(line[j + 1] ?? '')) { j++; continue }
          break
        }
        const word = line.slice(i, j)
        const kw = KEYWORDS[word]
        toks.push({ kind: kw ?? 'ident', value: word, line: li + 1 })
        i = j
        continue
      }
      if (c === '.') {
        toks.push({ kind: 'dot', value: '.', line: li + 1 })
        i++
        continue
      }
      if (c === ',') {
        toks.push({ kind: 'comma', value: ',', line: li + 1 })
        i++
        continue
      }
      if (c === '(') {
        toks.push({ kind: 'lparen', value: '(', line: li + 1 })
        i++
        continue
      }
      if (c === ')') {
        toks.push({ kind: 'rparen', value: ')', line: li + 1 })
        i++
        continue
      }
      if (c === '[') {
        toks.push({ kind: 'lbracket', value: '[', line: li + 1 })
        i++
        continue
      }
      if (c === ']') {
        toks.push({ kind: 'rbracket', value: ']', line: li + 1 })
        i++
        continue
      }
      if (c === '=' && line[i + 1] === '=') {
        toks.push({ kind: 'eqeq', value: '==', line: li + 1 })
        i += 2
        continue
      }
      if (c === '!' && line[i + 1] === '=') {
        toks.push({ kind: 'neq', value: '!=', line: li + 1 })
        i += 2
        continue
      }
      if (c === '>' && line[i + 1] === '=') {
        toks.push({ kind: 'gte', value: '>=', line: li + 1 })
        i += 2
        continue
      }
      if (c === '<' && line[i + 1] === '=') {
        toks.push({ kind: 'lte', value: '<=', line: li + 1 })
        i += 2
        continue
      }
      if (c === '>') {
        toks.push({ kind: 'gt', value: '>', line: li + 1 })
        i++
        continue
      }
      if (c === '<') {
        toks.push({ kind: 'lt', value: '<', line: li + 1 })
        i++
        continue
      }
      if (c === '=') {
        toks.push({ kind: 'eq_assign', value: '=', line: li + 1 })
        i++
        continue
      }
      if ((c === '+' || c === '-' || c === '*' || c === '/' || c === '%') && line[i + 1] === '=' && line[i + 2] !== '=') {
        toks.push({ kind: 'opassign', value: c, line: li + 1 })
        i += 2
        continue
      }
      if (c === '{' || c === '}' || c === ':') {
        toks.push({ kind: c === '{' ? 'lbrace' : c === '}' ? 'rbrace' : 'colon', value: c, line: li + 1 })
        i++
        continue
      }
      if (c === '%') {
        toks.push({ kind: 'percent', value: '%', line: li + 1 })
        i++
        continue
      }
      if (c === '+') {
        toks.push({ kind: 'plus', value: '+', line: li + 1 })
        i++
        continue
      }
      if (c === '-') {
        toks.push({ kind: 'minus', value: '-', line: li + 1 })
        i++
        continue
      }
      if (c === '*') {
        toks.push({ kind: 'star', value: '*', line: li + 1 })
        i++
        continue
      }
      if (c === '/') {
        toks.push({ kind: 'slash', value: '/', line: li + 1 })
        i++
        continue
      }
      throw new MslSyntaxError(`line ${li + 1}: unexpected character "${c}"`)
    }
    toks.push({ kind: 'eof', value: '\\n', line: li + 1 }) // line terminator, reused as a statement separator below
  }
  toks.push({ kind: 'eof', value: '', line: lines.length })
  return toks
}

// ---------- AST ----------

type Expr =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'dir'; v: 'call' | 'put' | 'none' }
  | { t: 'ident'; name: string }
  | { t: 'field'; obj: Expr; field: string }
  | { t: 'unary'; op: 'not' | 'neg'; e: Expr }
  | { t: 'bin'; op: 'and' | 'or' | '==' | '!=' | '>=' | '<=' | '>' | '<' | '+' | '-' | '*' | '/' | '%'; l: Expr; r: Expr }
  | { t: 'array'; items: Expr[] }
  | { t: 'map'; entries: { key: string; value: Expr }[] }
  /** `seq` is only set for a `since(...)`/`streak(...)` call - its stable,
   * parse-order call-site index within THIS script (Parser.stateSeq below),
   * used to scope that call's MslStateStore memory from every other
   * since()/streak() call in the same script, even an identical-looking
   * one. Every other function ignores it. */
  | { t: 'call'; fn: string; args: Expr[]; seq?: number }
  /** MSL: `ser[-1]` - idx must evaluate to a (usually negative, whole)
   * number; see indexSeries() for the exact "-1 = latest" mapping. */
  | { t: 'index'; obj: Expr; idx: Expr }
  /** MSL: `obj.name(args)` - a dotted call, distinct from plain `.field`
   * access (no parens). Covers BOTH a namespace pseudo-call where `obj` is
   * a bare `ind`/`foot`/`tick` identifier never meant to be evaluated on
   * its own (methodCall() below special-cases those before touching `obj`
   * at all), and a real series/bar method call (`ser.crossed(...)`,
   * `ser.slope(5)`) where `obj` IS evaluated normally first. */
  | { t: 'method'; obj: Expr; name: string; args: Expr[] }

/** one editable `input` declared by a script (what the Autopilot / Meta Trader / Omni Trader / bot forms are built from) */
export type MslInputValue = number | boolean | string
export interface MslInputDecl {
  name: string
  type: 'number' | 'boolean' | 'string'
  def: MslInputValue
  min?: number
  max?: number
  /** string inputs only: the allowed values (a dropdown) */
  options?: string[]
  label?: string
  line: number
}

/** keep only overrides that name a declared input AND match its type/range/options; everything else is reported in `dropped` and the default is used instead (a stale or hand-edited override can never break a script) */
export function sanitizeInputOverrides(decls: MslInputDecl[], raw: unknown): { values: Record<string, MslInputValue>; dropped: string[] } {
  const values: Record<string, MslInputValue> = {}
  const dropped: string[] = []
  if (!raw || typeof raw !== 'object') return { values, dropped }
  const by = new Map(decls.map((d) => [d.name, d]))
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const d = by.get(k)
    if (!d) { dropped.push(`${k}: no longer declared by the script`); continue }
    if (d.type === 'number') {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
      if (!Number.isFinite(n)) { dropped.push(`${k}: not a number`); continue }
      if (d.min !== undefined && n < d.min) { dropped.push(`${k}: ${n} is below the minimum ${d.min}`); continue }
      if (d.max !== undefined && n > d.max) { dropped.push(`${k}: ${n} is above the maximum ${d.max}`); continue }
      values[k] = n
    } else if (d.type === 'boolean') {
      if (typeof v === 'boolean') values[k] = v
      else if (v === 'true' || v === 'false') values[k] = v === 'true'
      else dropped.push(`${k}: not true/false`)
    } else {
      if (typeof v !== 'string') { dropped.push(`${k}: not text`); continue }
      if (d.options && !d.options.includes(v)) { dropped.push(`${k}: "${v}" is not one of ${d.options.join(', ')}`); continue }
      if (v.length > 80) { dropped.push(`${k}: text longer than 80 characters`); continue }
      values[k] = v
    }
  }
  return { values, dropped }
}

type Stmt =
  | { kind: 'let'; name: string; expr: Expr }
  | { kind: 'call'; expr: Expr }
  | { kind: 'put'; expr: Expr }
  | { kind: 'confidence'; expr: Expr }
  | { kind: 'expiry'; expr: Expr }
  | { kind: 'configure'; path: string; expr: Expr }
  /** `input name = <default> [min N] [max N] [options "a", "b"] ["label"]` - an EDITABLE setting: the default lives in the script, a trader slot may override it without touching the script */
  | { kind: 'input'; name: string; decl: MslInputDecl; line: number }
  /** `if <cond> ... elseif <cond> ... else ... end` - the first branch whose condition is true runs; `else` runs when none did */
  | { kind: 'if'; branches: { cond: Expr; body: Stmt[]; line: number }[]; elseBody?: Stmt[] }
  /** `var x = init` - a PERSISTENT variable: init runs once, the value is carried bar to bar (see MslVarStore) */
  | { kind: 'var'; name: string; expr: Expr }
  | { kind: 'assign'; name: string; expr: Expr }
  | { kind: 'setidx'; name: string; idx: Expr; expr: Expr }
  | { kind: 'setfield'; name: string; field: string; expr: Expr }
  | { kind: 'for'; name: string; from: Expr; to: Expr; step?: Expr; body: Stmt[]; line: number }
  | { kind: 'while'; cond: Expr; body: Stmt[]; line: number }
  | { kind: 'break' }
  | { kind: 'continue' }
  | { kind: 'return'; expr?: Expr }
  /** a bare call used for its effect: `arr.push(x)`, `draw.line(...)`, `myFn(x)` */
  | { kind: 'expr'; expr: Expr }
  /** `pos.stop = <price>` / `pos.target` / `pos.trail` (distance) / `pos.breakeven` (distance) / `pos.size` / `pos.max` (concurrent positions) - managed-trade directives */
  | { kind: 'posset'; key: string; expr: Expr }
  /** `exit when <cond>` / `exit 0.5 when <cond>` / `hold until <cond>` - evaluated for every open position each bar, `pos.*` readable */
  | { kind: 'exit'; cond: Expr; frac?: Expr }

export type MslStmt = Stmt

/** every statement in the script, branch bodies included (depth-first, source order) */
export function flattenStmts(stmts: Stmt[]): Stmt[] {
  const out: Stmt[] = []
  const walk = (list: Stmt[]) => {
    for (const s of list) {
      out.push(s)
      if (s.kind === 'if') {
        for (const b of s.branches) walk(b.body)
        if (s.elseBody) walk(s.elseBody)
      }
      if (s.kind === 'for' || s.kind === 'while') walk(s.body)
    }
  }
  walk(stmts)
  return out
}

export interface MslFn { name: string; params: string[]; body: Stmt[]; line: number }
export interface MslAst {
  stmts: Stmt[]
  /** user-defined `fn name(a, b) ... return x end` definitions (hoisted: callable from anywhere, including before the definition) */
  fns?: Record<string, MslFn>
}

// Read fields (unchanged) PLUS bar fields (MslBarValue) PLUS the named
// sub-fields the ind.* bundle indicators return (MslBundleValue) - all in
// one flat set the PARSER checks for an early typo-catch; which subset
// actually applies to a given value is a RUNTIME question (fieldOf()
// throws a clear "not valid on this kind of value" error there), same
// split every other type error in this language already uses.
const FIELDS = new Set([
  'dir', 'direction', 'conf', 'confidence', 'active', 'call', 'put', 'value',
  // bar (MslBarValue)
  'o', 'open', 'h', 'high', 'l', 'low', 'c', 'close', 'v', 'volume', 'body', 'range', 'upper_wick', 'lower_wick',
  // bundle sub-fields across every ind.* multi-series indicator
  'macd', 'signal', 'hist', 'upper', 'mid', 'lower', 'width', 'percentB', 'k', 'd', 'adx', 'plusDI', 'minusDI', 'line', 'ma', 'trend', 'tsl', 'atr', 'entry', 'bars', 'best', 'worst', 'left', 'stop', 'target', 'trail', 'size', 'pnl', 'pnlAtr', 'risk', 'initStop', 'hl2', 'hlc3', 'ohlc4', 'chg', 'tr', ...LUX_FIELDS,
  // bundle sub-fields on pf.column(offset) - top/bottom price boundary,
  // unsigned box count (signed direction is already pf.boxes(n)'s own job,
  // not duplicated here)
  'top', 'bottom', 'boxes',
  // bundle sub-fields on foot.row(levelIndex, bucketsAgo?, bucketSec?) -
  // the footprint-completion sweep's raw per-price-level ladder walk (see
  // that method's own doc comment in footMethod()). 'price'/'up'/'dn'/
  // 'total' are genuinely new names; 'delta'/'imbalance' already exist as
  // foot.* METHOD names (foot.delta()/foot.imbalance()) but never as a
  // FIELD before - no collision, since a method call (foot.delta()) and a
  // bundle field access (r.delta) are different grammar productions and
  // this same set is already shared safely across every bundle kind above.
  'price', 'up', 'dn', 'total', 'delta', 'imbalance',
])
// Core arithmetic funcs (avg/sum/min/max/count/abs) are no longer special-
// cased at PARSE time - any identifier followed by "(" parses as a call
// (see parsePrimary's doc comment). evalExpr's 'call' case still handles
// those six itself; every other name falls through to a caller-supplied
// resolver (signal functions, etc - see MslSignalResolver above).

// ---------- parser (recursive descent, one statement per source line) ----------

class Parser {
  private pos = 0
  /** Assigns each `since(...)`/`streak(...)` call site a stable, parse-
   * order index (see Expr's `seq` field) - deterministic across re-parses
   * of the SAME script text (single-pass recursive descent, always visits
   * call sites in the same left-to-right order), which is exactly the
   * stability MslStateStore's keys need. */
  private stateSeq = 0
  private loopDepth = 0
  private seenInputs = new Set<string>()
  private inFn = false
  private fns: Record<string, MslFn> = {}
  constructor(private toks: Token[]) {}
  private look(n: number): Token | undefined {
    return this.toks[this.pos + n]
  }

  private peek(): Token {
    return this.toks[this.pos]
  }
  private next(): Token {
    return this.toks[this.pos++]
  }
  private expect(kind: TokKind): Token {
    const t = this.next()
    if (t.kind !== kind) throw new MslSyntaxError(`line ${t.line}: expected ${kind}, got "${t.value}"`)
    return t
  }
  private skipLineBreaks(): void {
    while (this.peek().kind === 'eof' && this.toks[this.pos + 1] && this.toks[this.pos + 1].kind !== 'eof') {
      // 'eof' tokens inserted per source line double as line breaks; the
      // true end-of-input is the LAST token in the stream.
      if (this.pos === this.toks.length - 1) break
      this.pos++
    }
  }

  parseProgram(): MslAst {
    const stmts: Stmt[] = []
    this.skipLineBreaks()
    while (this.peek().kind !== 'eof' || this.pos < this.toks.length - 1) {
      if (this.peek().kind === 'eof') {
        this.pos++
        continue
      }
      if (this.isBlockWord(['elseif', 'else', 'end'])) throw new MslSyntaxError(`line ${this.peek().line}: "${this.peek().value}" without a matching "if"`)
      if (this.isBlockWord(['fn'])) {
        this.parseFn()
        continue
      }
      stmts.push(this.parseStatement(0))
      // a statement must end at a line-break ('eof' token) or real eof
      if (this.peek().kind !== 'eof') throw new MslSyntaxError(`line ${this.peek().line}: unexpected "${this.peek().value}" after statement`)
    }
    return { stmts, ...(Object.keys(this.fns).length ? { fns: this.fns } : {}) }
  }

  /** the next token is a bare word (identifier) spelling one of these - block keywords are only special at the START of a statement */
  private isBlockWord(words: string[]): boolean {
    const t = this.peek()
    return t.kind === 'ident' && words.includes(t.value)
  }

  /** statements up to (not including) one of the stop words; line breaks between them are skipped */
  private parseBlockBody(stop: string[], depth: number, openLine: number, what = 'if'): Stmt[] {
    const body: Stmt[] = []
    for (;;) {
      while (this.peek().kind === 'eof' && this.pos < this.toks.length - 1) this.pos++
      if (this.peek().kind === 'eof') throw new MslSyntaxError(`line ${openLine}: this "${what}" block is never closed - add "end"`)
      if (this.isBlockWord(['fn'])) throw new MslSyntaxError(`line ${this.peek().line}: "fn" definitions go at the top level of the script, not inside a block`)
      if (this.isBlockWord(stop)) return body
      body.push(this.parseStatement(depth))
      if (this.peek().kind !== 'eof') throw new MslSyntaxError(`line ${this.peek().line}: unexpected "${this.peek().value}" after statement`)
    }
  }

  /** if <cond> [then] / elseif <cond> / else if <cond> / else / end */
  /** `input name = <default> [min N] [max N] [options "a", "b"] ["label"]` - top level only, one line */
  private parseInput(depth: number): Stmt {
    const kw = this.next() // 'input'
    if (depth > 0 || this.inFn) throw new MslSyntaxError(`line ${kw.line}: "input" must be at the top of the script, not inside an if / loop / fn`)
    const name = this.expect('ident').value
    if (this.seenInputs.has(name)) throw new MslSyntaxError(`line ${kw.line}: input "${name}" is declared twice`)
    this.expect('eq_assign')
    const readNum = (what: string): number => {
      let sign = 1
      if (this.peek().kind === 'minus') { this.next(); sign = -1 }
      const n = this.next()
      if (n.kind !== 'num') throw new MslSyntaxError(`line ${kw.line}: ${what} needs a plain number`)
      return sign * Number(n.value)
    }
    let type: MslInputDecl['type'], def: MslInputValue
    const first = this.peek()
    if (first.kind === 'str') { this.next(); type = 'string'; def = first.value }
    else if (first.kind === 'ident' && (first.value === 'true' || first.value === 'false')) { this.next(); type = 'boolean'; def = first.value === 'true' }
    else { type = 'number'; def = readNum(`the default of input "${name}"`) }
    const decl: MslInputDecl = { name, type, def, line: kw.line }
    while (this.peek().kind !== 'eof') {
      const w = this.peek()
      if (w.kind === 'str') { this.next(); decl.label = w.value; continue }
      if (w.kind === 'ident' && (w.value === 'min' || w.value === 'max')) {
        if (type !== 'number') throw new MslSyntaxError(`line ${kw.line}: "${w.value}" only applies to a number input`)
        this.next(); decl[w.value as 'min' | 'max'] = readNum(`${w.value} of input "${name}"`); continue
      }
      if (w.kind === 'ident' && w.value === 'options') {
        if (type !== 'string') throw new MslSyntaxError(`line ${kw.line}: "options" only applies to a text input`)
        this.next()
        const opts: string[] = []
        for (;;) {
          const s = this.next()
          if (s.kind !== 'str') throw new MslSyntaxError(`line ${kw.line}: options for "${name}" must be quoted text, e.g. options "atr", "z"`)
          opts.push(s.value)
          if (this.peek().kind === 'comma') { this.next(); continue }
          break
        }
        decl.options = opts; continue
      }
      throw new MslSyntaxError(`line ${kw.line}: unexpected "${w.value}" in input "${name}" - use: input name = default [min N] [max N] [options "a", "b"] ["label"]`)
    }
    if (decl.min !== undefined && decl.max !== undefined && decl.min > decl.max) throw new MslSyntaxError(`line ${kw.line}: input "${name}" has min above max`)
    if (type === 'number') {
      if (decl.min !== undefined && (def as number) < decl.min) throw new MslSyntaxError(`line ${kw.line}: the default of "${name}" is below its min`)
      if (decl.max !== undefined && (def as number) > decl.max) throw new MslSyntaxError(`line ${kw.line}: the default of "${name}" is above its max`)
    }
    if (decl.options && !decl.options.includes(def as string)) throw new MslSyntaxError(`line ${kw.line}: the default of "${name}" must be one of its options`)
    this.seenInputs.add(name)
    return { kind: 'input', name, decl, line: kw.line }
  }

  private parseIf(depth: number): Stmt {
    if (depth >= 8) throw new MslSyntaxError(`line ${this.peek().line}: "if" blocks nested more than 8 deep`)
    const openLine = this.peek().line
    const branches: { cond: Expr; body: Stmt[]; line: number }[] = []
    let elseBody: Stmt[] | undefined
    this.next() // 'if'
    const readCond = (): Expr => {
      const cond = this.parseOr()
      if (this.isBlockWord(['then'])) this.next()
      if (this.peek().kind !== 'eof') throw new MslSyntaxError(`line ${this.peek().line}: unexpected "${this.peek().value}" after the if condition - put the statements on the following lines`)
      return cond
    }
    branches.push({ line: openLine, cond: readCond(), body: this.parseBlockBody(['elseif', 'else', 'end'], depth + 1, openLine) })
    for (;;) {
      const w = this.peek()
      if (this.isBlockWord(['elseif'])) {
        this.next()
        branches.push({ line: w.line, cond: readCond(), body: this.parseBlockBody(['elseif', 'else', 'end'], depth + 1, openLine) })
        continue
      }
      if (this.isBlockWord(['else'])) {
        this.next()
        if (this.isBlockWord(['if'])) {
          // "else if <cond>" is the same as "elseif <cond>"
          this.next()
          branches.push({ line: w.line, cond: readCond(), body: this.parseBlockBody(['elseif', 'else', 'end'], depth + 1, openLine) })
          continue
        }
        if (this.peek().kind !== 'eof') throw new MslSyntaxError(`line ${w.line}: "else" takes no condition (use "elseif <cond>" for another test)`)
        elseBody = this.parseBlockBody(['elseif', 'else', 'end'], depth + 1, openLine)
        if (!this.isBlockWord(['end'])) throw new MslSyntaxError(`line ${this.peek().line}: nothing may follow "else" except "end" (found "${this.peek().value}")`)
        break
      }
      break
    }
    if (!this.isBlockWord(['end'])) throw new MslSyntaxError(`line ${openLine}: this "if" block is never closed - add "end"`)
    this.next() // 'end'
    return { kind: 'if', branches, ...(elseBody ? { elseBody } : {}) }
  }

  /** fn name(a, b) ... end - body may use anything a script can. Used in an expression an fn only computes; called as a statement on its own line it may also fire signals, set pos.*, use var and change outer variables / arrays */
  private parseFn(): void {
    const open = this.next() // 'fn'
    const name = this.expect('ident').value
    if (this.fns[name]) throw new MslSyntaxError(`line ${open.line}: fn "${name}" is defined twice`)
    this.expect('lparen')
    const params: string[] = []
    if (this.peek().kind !== 'rparen') {
      params.push(this.expect('ident').value)
      while (this.peek().kind === 'comma') {
        this.next()
        params.push(this.expect('ident').value)
      }
    }
    this.expect('rparen')
    if (this.peek().kind !== 'eof') throw new MslSyntaxError(`line ${this.peek().line}: unexpected "${this.peek().value}" after the fn header - put the body on the following lines`)
    const prevFn = this.inFn, prevLoop = this.loopDepth
    this.inFn = true
    this.loopDepth = 0
    const body = this.parseBlockBody(['end'], 1, open.line, 'fn')
    this.inFn = prevFn
    this.loopDepth = prevLoop
    this.next() // 'end'
    this.fns[name] = { name, params, body, line: open.line }
    if (this.peek().kind !== 'eof') throw new MslSyntaxError(`line ${this.peek().line}: unexpected "${this.peek().value}" after "end"`)
  }

  private parseLoop(depth: number): Stmt {
    if (depth >= 8) throw new MslSyntaxError(`line ${this.peek().line}: blocks nested more than 8 deep`)
    const open = this.next() // for / while
    const noTrail = (what: string) => {
      if (this.peek().kind !== 'eof') throw new MslSyntaxError(`line ${this.peek().line}: unexpected "${this.peek().value}" after the ${what} header - put the statements on the following lines`)
    }
    let st: Stmt
    if (open.value === 'for') {
      const name = this.expect('ident').value
      this.expect('eq_assign')
      const from = this.parseOr()
      if (!this.isBlockWord(['to'])) throw new MslSyntaxError(`line ${open.line}: expected "to" in "for ${name} = <from> to <to> [step <n>]"`)
      this.next()
      const to = this.parseOr()
      let step: Expr | undefined
      if (this.isBlockWord(['step'])) {
        this.next()
        step = this.parseOr()
      }
      noTrail('for')
      this.loopDepth++
      const body = this.parseBlockBody(['end'], depth + 1, open.line, 'for')
      this.loopDepth--
      st = { kind: 'for', name, from, to, ...(step ? { step } : {}), body, line: open.line }
    } else {
      const cond = this.parseOr()
      noTrail('while')
      this.loopDepth++
      const body = this.parseBlockBody(['end'], depth + 1, open.line, 'while')
      this.loopDepth--
      st = { kind: 'while', cond, body, line: open.line }
    }
    this.next() // 'end'
    return st
  }

  private parseStatement(depth = 0): Stmt {
    const line = this.peek().line
    const st = this.parseStatementInner(depth)
    ;(st as { line?: number }).line = (st as { line?: number }).line ?? line
    return st
  }

  private parseStatementInner(depth = 0): Stmt {
    const t = this.peek()
    if (t.kind === 'ident' && t.value === 'input' && this.look(1)?.kind === 'ident' && this.look(2)?.kind === 'eq_assign') return this.parseInput(depth)
    if (t.kind === 'ident' && t.value === 'if') return this.parseIf(depth)
    if (t.kind === 'ident' && (t.value === 'for' || t.value === 'while') && this.look(1)?.kind !== 'eq_assign') return this.parseLoop(depth)
    if (t.kind === 'ident' && t.value === 'break' && this.look(1)?.kind === 'eof') {
      if (!this.loopDepth) throw new MslSyntaxError(`line ${t.line}: "break" only works inside a for/while loop`)
      this.next()
      return { kind: 'break' }
    }
    if (t.kind === 'ident' && t.value === 'continue' && this.look(1)?.kind === 'eof') {
      if (!this.loopDepth) throw new MslSyntaxError(`line ${t.line}: "continue" only works inside a for/while loop`)
      this.next()
      return { kind: 'continue' }
    }
    if (t.kind === 'ident' && t.value === 'return' && this.look(1)?.kind !== 'eq_assign') {
      if (!this.inFn) throw new MslSyntaxError(`line ${t.line}: "return" only works inside an fn`)
      this.next()
      return this.peek().kind === 'eof' ? { kind: 'return' } : { kind: 'return', expr: this.parseOr() }
    }
    if (t.kind === 'ident' && t.value === 'var' && this.look(1)?.kind === 'ident' && this.look(2)?.kind === 'eq_assign') {
      this.next()
      const name = this.expect('ident').value
      this.next()
      return { kind: 'var', name, expr: this.parseOr() }
    }
    if (t.kind === 'ident' && t.value === 'pos' && this.look(1)?.kind === 'dot' && this.look(2)?.kind === 'ident' && this.look(3)?.kind === 'eq_assign') {
      const key = this.look(2)!.value
      if (!['stop', 'target', 'trail', 'breakeven', 'size', 'max'].includes(key)) throw new MslSyntaxError(`line ${t.line}: unknown position setting "pos.${key}" - use pos.stop / pos.target / pos.trail / pos.breakeven / pos.size / pos.max`)
      this.pos += 4
      return { kind: 'posset', key, expr: this.parseOr() }
    }
    if (t.kind === 'ident' && (t.value === 'exit' || t.value === 'hold') && this.look(1)?.kind !== 'eq_assign') {
      const hold = t.value === 'hold'
      const nx = this.look(1)
      const isWhen = nx?.kind === 'when'
      const isUntil = nx?.kind === 'ident' && nx.value === 'until'
      if ((!hold && (isWhen || nx?.kind === 'num' || nx?.kind === 'ident' || nx?.kind === 'lparen')) || (hold && isUntil)) {
        this.next()
        let frac: Expr | undefined
        if (!hold && !isWhen) {
          frac = this.parseOr()
        }
        if (hold) this.next() // 'until'
        else this.expectWord('when')
        return { kind: 'exit', cond: this.parseOr(), ...(frac ? { frac } : {}) }
      }
    }
    // assignment / compound assignment / bare effectful call
    if (t.kind === 'ident' && !['let', 'true', 'false', 'none'].includes(t.value)) {
      const n1 = this.look(1)
      if (n1?.kind === 'eq_assign' || n1?.kind === 'opassign') {
        this.next()
        const op = this.next()
        const rhs = this.parseOr()
        return { kind: 'assign', name: t.value, expr: op.kind === 'opassign' ? { t: 'bin', op: op.value as '+' | '-' | '*' | '/' | '%', l: { t: 'ident', name: t.value }, r: rhs } : rhs }
      }
      if (n1?.kind === 'dot' && this.look(2)?.kind === 'ident' && (this.look(3)?.kind === 'eq_assign' || this.look(3)?.kind === 'opassign') && t.value !== 'pos') {
        const field = this.look(2)!.value
        this.pos += 3
        const op = this.next()
        const rhs = this.parseOr()
        return { kind: 'setfield', name: t.value, field, expr: op.kind === 'opassign' ? { t: 'bin', op: op.value as '+' | '-' | '*' | '/' | '%', l: { t: 'field', obj: { t: 'ident', name: t.value }, field }, r: rhs } : rhs }
      }
      const start = this.pos
      const e = this.parseAtom()
      const nk = this.peek().kind
      if ((nk === 'eq_assign' || nk === 'opassign') && e.t === 'index' && e.obj.t === 'ident') {
        const op = this.next()
        const rhs = this.parseOr()
        return { kind: 'setidx', name: e.obj.name, idx: e.idx, expr: op.kind === 'opassign' ? { t: 'bin', op: op.value as '+' | '-' | '*' | '/' | '%', l: e, r: rhs } : rhs }
      }
      if (e.t === 'call' || e.t === 'method') return { kind: 'expr', expr: e }
      this.pos = start
    }
    if (t.kind === 'let') {
      this.next()
      const name = this.expect('ident').value
      this.expect('eq_assign')
      const expr = this.parseOr()
      return { kind: 'let', name, expr }
    }
    if (t.kind === 'call_kw') {
      this.next()
      this.expectWord('when')
      return { kind: 'call', expr: this.parseOr() }
    }
    if (t.kind === 'put_kw') {
      this.next()
      this.expectWord('when')
      return { kind: 'put', expr: this.parseOr() }
    }
    if (t.kind === 'confidence_kw') {
      this.next()
      this.expect('eq_assign')
      return { kind: 'confidence', expr: this.parseOr() }
    }
    if (t.kind === 'expiry_kw') {
      this.next()
      this.expect('eq_assign')
      return { kind: 'expiry', expr: this.parseOr() }
    }
    if (t.kind === 'configure_kw') {
      // configure <ident>(.<ident>)+ = <expr> - the path is collected as a
      // dotted string; which keys are legal (and their ranges) is the
      // CALLER's whitelist (plugins/metastrategy.ts), applied at eval time
      // so a stale parser can never bless a key the kernel no longer honors.
      this.next()
      let path = this.expect('ident').value
      while (this.peek().kind === 'dot') {
        this.next()
        // BUG FIX (strategy vet): a path SEGMENT that happens to spell a
        // keyword (`configure memory.expiry = 2` - 'expiry' tokenizes as
        // expiry_kw, not ident) used to die here with `expected ident, got
        // "expiry"`, so the whitelisted 'memory.expiry' knob could never be
        // set from a script at all - Outcome Memory was stuck on its 5-bar
        // default horizon no matter what expiry the script itself traded.
        // After a dot inside a configure path a word is always a key
        // segment, never a statement keyword, so accept it as one.
        const seg = this.peek()
        if (seg.kind !== 'ident' && KEYWORDS[seg.value] !== undefined) {
          this.next()
          path += `.${seg.value}`
        } else {
          path += `.${this.expect('ident').value}`
        }
        // a builtin strategy id may contain hyphens (strategy.calibrated-edge.window): minus + word inside a configure path joins the segment
        while (this.peek().kind === 'minus' && (this.look(1)?.kind === 'ident' || this.look(1)?.kind === 'num')) {
          this.next()
          path += `-${this.next().value}`
        }
      }
      if (!path.includes('.')) throw new MslSyntaxError(`line ${t.line}: "configure" needs a dotted key like configure renko.atrMult = 0.5 (got "${path}")`)
      this.expect('eq_assign')
      return { kind: 'configure', path, expr: this.parseOr() }
    }
    throw new MslSyntaxError(`line ${t.line}: expected "let", "var", an assignment, "call when", "put when", "confidence =", "expiry =", "configure ... =", "pos.stop/target/trail/size = ...", "exit when ...", or an if/for/while block, got "${t.value}"`)
  }

  private expectWord(word: string): void {
    const t = this.next()
    if (t.kind !== 'when') throw new MslSyntaxError(`line ${t.line}: expected "${word}", got "${t.value}"`)
  }

  private parseOr(): Expr {
    let l = this.parseAnd()
    while (this.peek().kind === 'or') {
      this.next()
      l = { t: 'bin', op: 'or', l, r: this.parseAnd() }
    }
    return l
  }
  private parseAnd(): Expr {
    let l = this.parseNot()
    while (this.peek().kind === 'and') {
      this.next()
      l = { t: 'bin', op: 'and', l, r: this.parseNot() }
    }
    return l
  }
  private parseNot(): Expr {
    if (this.peek().kind === 'not') {
      this.next()
      return { t: 'unary', op: 'not', e: this.parseNot() }
    }
    return this.parseCompare()
  }
  private parseCompare(): Expr {
    const l = this.parseAdd()
    const k = this.peek().kind
    const cmp: Record<string, string> = { eqeq: '==', neq: '!=', gte: '>=', lte: '<=', gt: '>', lt: '<' }
    if (cmp[k]) {
      this.next()
      const r = this.parseAdd()
      return { t: 'bin', op: cmp[k] as '==' | '!=' | '>=' | '<=' | '>' | '<', l, r }
    }
    return l
  }
  private parseAdd(): Expr {
    let l = this.parseMul()
    while (this.peek().kind === 'plus' || this.peek().kind === 'minus') {
      const op = this.next().kind === 'plus' ? '+' : '-'
      l = { t: 'bin', op, l, r: this.parseMul() }
    }
    return l
  }
  private parseMul(): Expr {
    let l = this.parseUnary()
    while (this.peek().kind === 'star' || this.peek().kind === 'slash' || this.peek().kind === 'percent') {
      const k = this.next().kind
      const op = k === 'star' ? '*' : k === 'slash' ? '/' : '%'
      l = { t: 'bin', op, l, r: this.parseUnary() }
    }
    return l
  }
  private parseUnary(): Expr {
    if (this.peek().kind === 'minus') {
      this.next()
      return { t: 'unary', op: 'neg', e: this.parseUnary() }
    }
    return this.parseAtom()
  }
  // Postfix chain, generic over ANY primary expression (a bare source
  // identifier, a function call like `candle(...)`, now also a series or
  // bar expression):
  //   ".field"      - field access, no parens (read/bar/bundle - FIELDS
  //                   whitelist below, fieldOf() does the real per-kind
  //                   check at eval time)
  //   ".name(args)" - a dotted METHOD call (MSL: ind.rsi(14),
  //                   ser.crossed(...), ser.slope(5), ...) - distinct AST
  //                   node from plain field access since it takes args and
  //                   its name isn't restricted to the FIELDS whitelist
  //                   (methodCall()/the ind.* namespace own their own name
  //                   lists, checked at eval time for a clearer error).
  //   "[idx]"       - series indexing (MSL: ser[-1]) - idx is itself a
  //                   full expression so `ser[-n]` with a let-bound `n`
  //                   works too.
  private parseAtom(): Expr {
    let e = this.parsePrimary()
    for (;;) {
      if (this.peek().kind === 'dot') {
        this.next()
        // AUDIT FIX (caught by scripts/msl_unit.ts): `.call` / `.put` are
        // documented FIELDS (fieldOf implements them, the grammar comment
        // lists them), but `call`/`put` tokenize as KEYWORDS everywhere - so
        // expect('ident') here rejected them and EVERY script using the
        // documented `oracle.call` / `accute.put` shape failed to parse.
        // Accept the two direction keywords as field names; the value slot
        // carries the literal word either way.
        const ft = this.next()
        const fieldKw = ft.kind === 'call_kw' || ft.kind === 'put_kw'
        if (ft.kind !== 'ident' && !fieldKw)
          throw new MslSyntaxError(`line ${ft.line}: unknown field/method ".${ft.value}"`)
        if (this.peek().kind === 'lparen') {
          // a dotted call - name isn't checked against FIELDS (methods
          // have their own vocabulary, validated at eval time by
          // methodCall()/the ind./foot./tick. namespace dispatchers).
          this.next()
          const args: Expr[] = []
          if (this.peek().kind !== 'rparen') {
            args.push(this.parseOr())
            while (this.peek().kind === 'comma') {
              this.next()
              args.push(this.parseOr())
            }
          }
          this.expect('rparen')
          e = { t: 'method', obj: e, name: ft.value, args }
          continue
        }
        if (!FIELDS.has(ft.value) && ft.kind !== 'ident') throw new MslSyntaxError(`line ${ft.line}: unknown field ".${ft.value}" - use dir/direction/conf/confidence/active/call/put/value, a bar field (o/h/l/c/v/body/range/upper_wick/lower_wick), or an indicator bundle field (macd/signal/hist/upper/mid/lower/width/percentB/k/d/adx/plusDI/minusDI/line/ma/trend/tsl/atr)`)
        e = { t: 'field', obj: e, field: ft.value }
        continue
      }
      if (this.peek().kind === 'lbracket') {
        this.next()
        const idx = this.parseOr()
        this.expect('rbracket')
        e = { t: 'index', obj: e, idx }
        continue
      }
      break
    }
    return e
  }

  private parsePrimary(): Expr {
    const t = this.next()
    if (t.kind === 'num') return { t: 'num', v: Number(t.value) }
    if (t.kind === 'str') return { t: 'str', v: t.value }
    if (t.kind === 'lparen') {
      const e = this.parseOr()
      this.expect('rparen')
      return e
    }
    if (t.kind === 'lbrace') {
      const entries: { key: string; value: Expr }[] = []
      while (this.peek().kind === 'eof' && this.pos < this.toks.length - 1) this.pos++
      if (this.peek().kind !== 'rbrace') {
        for (;;) {
          while (this.peek().kind === 'eof' && this.pos < this.toks.length - 1) this.pos++
          const kt = this.next()
          if (kt.kind !== 'ident' && kt.kind !== 'str') throw new MslSyntaxError(`line ${kt.line}: map keys are names or strings, got "${kt.value}"`)
          this.expect('colon')
          entries.push({ key: kt.value, value: this.parseOr() })
          while (this.peek().kind === 'eof' && this.pos < this.toks.length - 1) this.pos++
          if (this.peek().kind === 'comma') { this.next(); continue }
          break
        }
      }
      while (this.peek().kind === 'eof' && this.pos < this.toks.length - 1) this.pos++
      this.expect('rbrace')
      if (new Set(entries.map((x) => x.key)).size !== entries.length) throw new MslSyntaxError(`line ${t.line}: a map literal repeats a key`)
      return { t: 'map', entries }
    }
    if (t.kind === 'lbracket') {
      const items: Expr[] = []
      if (this.peek().kind !== 'rbracket') {
        items.push(this.parseOr())
        while (this.peek().kind === 'comma') {
          this.next()
          items.push(this.parseOr())
        }
      }
      this.expect('rbracket')
      return { t: 'array', items }
    }
    if (t.kind === 'ident') {
      if (t.value === 'true') return { t: 'bool', v: true }
      if (t.value === 'false') return { t: 'bool', v: false }
      if (t.value === 'none') return { t: 'dir', v: 'none' }
      // Any identifier immediately followed by "(" is a function call -
      // the core arithmetic funcs (avg/sum/min/max/count/abs) and any
      // signal function a caller's resolver understands (candle/bar/ha/
      // renko/pf/indicator/...) are syntactically identical; which bucket
      // a name falls into is decided at EVAL time (evalExpr's 'call'
      // case), not at parse time - a new signal vocabulary never needs a
      // parser/grammar change, only a new resolver entry.
      if (this.peek().kind === 'lparen') {
        this.next()
        const args: Expr[] = []
        if (this.peek().kind !== 'rparen') {
          args.push(this.parseOr())
          while (this.peek().kind === 'comma') {
            this.next()
            args.push(this.parseOr())
          }
        }
        this.expect('rparen')
        const seq = t.value === 'since' || t.value === 'streak' ? this.stateSeq++ : undefined
        return { t: 'call', fn: t.value, args, ...(seq !== undefined ? { seq } : {}) }
      }
      return { t: 'ident', name: t.value }
    }
    if (t.kind === 'call_kw') return { t: 'dir', v: 'call' }
    if (t.kind === 'put_kw') return { t: 'dir', v: 'put' }
    throw new MslSyntaxError(`line ${t.line}: unexpected token "${t.value}"`)
  }
}

export function parseStrategyScript(src: string): { ok: true; ast: MslAst } | { ok: false; error: string } {
  try {
    const toks = tokenize(src)
    const ast = new Parser(toks).parseProgram()
    const all = flattenStmts(ast.stmts)
    if (!all.some((s) => s.kind === 'call') && !all.some((s) => s.kind === 'put') && !all.some((s) => s.kind === 'expr')) {
      return { ok: false, error: 'a strategy script needs at least one "call when ..." or "put when ..." statement (or a draw.* call for an overlay-only script)' }
    }
    return { ok: true, ast }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** the editable inputs a script declares (for the trader forms). Does NOT need a call/put: it only reads the `input` lines. */
export function listScriptInputs(src: string): { ok: true; inputs: MslInputDecl[] } | { ok: false; error: string } {
  try {
    const ast = new Parser(tokenize(src)).parseProgram()
    return { ok: true, inputs: flattenStmts(ast.stmts).filter((s): s is Extract<Stmt, { kind: 'input' }> => s.kind === 'input').map((s) => s.decl) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------- evaluator ----------

class MslRuntimeError extends Error {}

/** Human-readable name for an error message - "a series (ind.rsi(...) result)",
 * "a bar (ohlc(...) result)", etc - instead of the raw tagged object. */
function compositeKind(v: unknown): string {
  if (isReadValue(v)) return 'a source/signal value'
  if (isSeriesValue(v)) return 'a series (ind.* result)'
  if (isBarValue(v)) return 'a bar (ohlc() result)'
  if (isBundleValue(v)) return 'an indicator bundle (ind.macd/bb/stoch/adx/supertrend result)'
  if (isArrayValue(v)) return 'an array'
  if (isMapValue(v)) return 'a map'
  return 'this value'
}

function truthy(v: MslValue): boolean {
  if (isComposite(v)) throw new MslRuntimeError(`${compositeKind(v)} can't be used directly - access .dir/.conf/.active/.call/.put (read), a field (bar/bundle), or [n]/.method() (series) instead`)
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  return v !== 'none' && v !== ''
}

function asNum(v: MslValue): number {
  if (isComposite(v)) throw new MslRuntimeError(`${compositeKind(v)} can't be used directly - access .conf/.value (read), a field (bar/bundle), or [n] (series) instead`)
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  throw new MslRuntimeError(`expected a number, got "${v}"`)
}

/** Dispatches `.field` by the OBJECT's actual kind - a read's dir/conf/
 * active/call/put/value (unchanged), a bar's OHLCV + shape, or a bundle's
 * named sub-value (ind.macd(...).hist, ind.bb(...).upper, ...). The parser's
 * FIELDS set is a flat early typo-catch across all three; this is where a
 * name that's valid for the WRONG kind (e.g. ".body" on a read) gets its
 * real, specific error. */
function fieldOf(val: MslValue, field: string): MslValue {
  if (isMapValue(val)) {
    if (!(field in val.fields)) throw new MslRuntimeError(`the map has no key "${field}" (keys: ${Object.keys(val.fields).join(', ') || 'none'}) - set it first or test with .has("${field}")`)
    return val.fields[field]
  }
  if (isBundleValue(val)) {
    if (!(field in val.fields)) {
      const names = Object.keys(val.fields)
      const lc = field.toLowerCase()
      const near = names.find((n) => n.toLowerCase() === lc) ?? names.find((n) => n.toLowerCase().startsWith(lc) || lc.startsWith(n.toLowerCase()))
      throw new MslRuntimeError(`this bundle has no field ".${field}"${near ? ` - did you mean ".${near}"?` : ''} (fields: ${names.map((n) => '.' + n).join(', ')})`)
    }
    return val.fields[field]
  }
  if (isBarValue(val)) {
    switch (field) {
      case 'o':
      case 'open':
        return val.o
      case 'h':
      case 'high':
        return val.h
      case 'l':
      case 'low':
        return val.l
      case 'c':
      case 'close':
        return val.c
      case 'v':
      case 'volume':
        return val.v
      case 'body':
        return val.body
      case 'range':
        return val.range
      case 'upper_wick':
        return val.upperWick
      case 'lower_wick':
        return val.lowerWick
      default:
        throw new MslRuntimeError(`a bar has no field ".${field}" - use o/open, h/high, l/low, c/close, v/volume, body, range, upper_wick, lower_wick`)
    }
  }
  if (isSeriesValue(val)) throw new MslRuntimeError(`a series has no ".${field}" field - index it with "[n]" or call a method like ".crossed(...)"/".slope(n)"`)
  if (!isReadValue(val)) throw new MslRuntimeError(`".${field}" needs a source, signal, bar or indicator-bundle value, not "${val}"`)
  switch (field) {
    case 'dir':
    case 'direction':
      return val.direction
    case 'conf':
    case 'confidence':
      return val.confidence
    case 'active':
      return val.direction !== 'none'
    case 'call':
      return val.direction === 'call'
    case 'put':
      return val.direction === 'put'
    case 'value':
      // the source's own headline number in its native scale; a source
      // without one honestly reads 0 (documented per source in the reads
      // map builder - never a fabricated default)
      return val.value !== undefined && Number.isFinite(val.value) ? val.value : 0
    default:
      throw new MslRuntimeError(`unknown field ".${field}"`)
  }
}

/** `ser[-1]` = the latest value, `ser[-2]` = one bar back, etc - same
 * "-1 = latest" convention as the grammar proposal. `values` is stored
 * chronological ascending (last element = latest), so offset `k` (expected
 * <= 0) maps to `values.length - 1 + (k + 1)` = `values.length + k`. Throws
 * (fail-closed, same convention as every other "no data here" case in this
 * language) rather than returning NaN, both for a genuinely out-of-range
 * offset and for a value that's still NaN (indicator warmup window). */
function indexSeries(s: MslSeriesValue, offset: number): number {
  const i = s.values.length + Math.trunc(offset)
  if (i < 0 || i >= s.values.length) throw new MslRuntimeError(`series index [${offset}] out of range - only ${s.values.length} bar(s) of history available`)
  const v = s.values[i]
  if (!Number.isFinite(v)) throw new MslRuntimeError(`series value at [${offset}] isn't available yet (indicator warmup / thin history)`)
  return v
}

/** Last `n` FINITE values off the tail of a series (dropping NaN warmup
 * entries) - the window `.max/.min/.mean/.stddev(n)` compute over. Throws
 * if nothing finite is in that window at all (fail-closed). */
function lastFiniteWindow(values: number[], n: number): number[] {
  const window = Math.max(1, Math.trunc(n))
  const tail = values.slice(Math.max(0, values.length - window))
  const finite = tail.filter((v) => Number.isFinite(v))
  if (!finite.length) throw new MslRuntimeError(`not enough history for a ${window}-bar window yet`)
  return finite
}

/** Simple least-squares slope over a window of values, index-as-x (0..n-1) -
 * same idea strategies/custom.ts's own 'slope' indicator (linreg slope/ATR)
 * uses, exposed raw here so a script can scale/compare it itself. */
function linRegSlope(values: number[]): number {
  const n = values.length
  if (n < 2) return 0
  const mx = (n - 1) / 2
  const my = values.reduce((a, b) => a + b, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    const dx = i - mx
    num += dx * (values[i] - my)
    den += dx * dx
  }
  return den === 0 ? 0 : num / den
}

/** `ser.crossed(...)` / `.slope(n)` / `.max/min/mean/stddev(n)` - the series
 * method vocabulary. `args` are already-evaluated MslValue (a `.crossed`
 * comparison level may itself be another series, e.g.
 * `ind.ema(9).crossed(ind.ema(21))`). */
function seriesMethod(name: string, args: MslValue[], s: MslSeriesValue, ctx?: EvalEnv): MslValue {
  const at = (v: MslValue, offset: number): number => (isSeriesValue(v) ? indexSeries(v, offset) : asNum(v))
  switch (name) {
    case 'toArray': {
      const n = Math.max(1, Math.min(MSL_MAX_ARRAY, Math.trunc(args.length ? asNum(args[0]) : 20)))
      return mkArr(ctx, s.values.slice(Math.max(0, s.values.length - n)))
    }
    case 'sum': {
      const n = Math.max(1, Math.trunc(args.length ? asNum(args[0]) : 10))
      return s.values.slice(Math.max(0, s.values.length - n)).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)
    }
    case 'len':
      return s.values.length
    case 'last': {
      // .last() / .last(n): the raw value n bars back (0 = newest) - NaN stays NaN instead of failing the way [-1] does while an indicator warms up; plot.line() draws NaN as a gap
      const k = Math.max(0, Math.trunc(args.length ? asNum(args[0]) : 0))
      return s.values[s.values.length - 1 - k] ?? NaN
    }
    case 'slope':
      return linRegSlope(lastFiniteWindow(s.values, args.length ? asNum(args[0]) : 10))
    case 'max':
      return Math.max(...lastFiniteWindow(s.values, args.length ? asNum(args[0]) : 10))
    case 'min':
      return Math.min(...lastFiniteWindow(s.values, args.length ? asNum(args[0]) : 10))
    case 'mean': {
      const w = lastFiniteWindow(s.values, args.length ? asNum(args[0]) : 10)
      return w.reduce((a, b) => a + b, 0) / w.length
    }
    case 'stddev': {
      const w = lastFiniteWindow(s.values, args.length ? asNum(args[0]) : 10)
      const m = w.reduce((a, b) => a + b, 0) / w.length
      return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / w.length)
    }
    case 'crossed': {
      // 1 arg: crossed another series/level, EITHER direction.
      // 2 args: crossed "up"/"down" through a level/series, that direction only.
      if (args.length === 1) {
        const other = args[0]
        const prevSign = Math.sign(at(s, -2) - at(other, -2))
        const curSign = Math.sign(at(s, -1) - at(other, -1))
        return prevSign !== 0 && curSign !== 0 && prevSign !== curSign
      }
      if (args.length === 2) {
        const dir = String(args[0])
        if (dir !== 'up' && dir !== 'down') throw new MslRuntimeError(`".crossed(dir, level)" dir must be "up" or "down" (got "${dir}") - or pass one argument to cross either direction`)
        const level = args[1]
        const prevA = at(s, -2)
        const curA = at(s, -1)
        const prevB = at(level, -2)
        const curB = at(level, -1)
        return dir === 'up' ? prevA <= prevB && curA > curB : prevA >= prevB && curA < curB
      }
      throw new MslRuntimeError('".crossed(...)" takes either (otherSeriesOrLevel) or ("up"|"down", level)')
    }
    default:
      throw new MslRuntimeError(`unknown series method ".${name}(...)" - use crossed/slope/max/min/mean/stddev/sum/toArray/len`)
  }
}

/** `ohlc(-n)` - one historical bar's OHLCV + derived shape (body/range/
 * wicks), `-1` = the latest CLOSED bar, same offset convention as series
 * indexing. Needs the caller's raw candle history (`EvalEnv.series`) -
 * absent in a context that only built the panel-source `reads` map (fails
 * closed with a clear error, same as every other "not available here"
 * case). */
function ohlcAt(series: MslSeriesCtx | undefined, offset: number): MslBarValue {
  if (!series) throw new MslRuntimeError('ohlc() needs raw candle history, which is not available in this evaluation context')
  const n = series.close.length
  const i = n + Math.trunc(offset)
  if (i < 0 || i >= n) throw new MslRuntimeError(`ohlc(${offset}) out of range - only ${n} bar(s) of history available`)
  const o = series.open[i]
  const h = series.high[i]
  const l = series.low[i]
  const c = series.close[i]
  const v = series.volume[i]
  if (![o, h, l, c].every(Number.isFinite)) throw new MslRuntimeError(`ohlc(${offset}) isn't available yet (thin history)`)
  return {
    __mslBar: true,
    o,
    h,
    l,
    c,
    v: Number.isFinite(v) ? v : 0,
    body: Math.abs(c - o),
    range: h - l,
    upperWick: h - Math.max(o, c),
    lowerWick: Math.min(o, c) - l,
  }
}

/** Builds the same MslBarValue shape ohlcAt() returns, from an arbitrary
 * O/H/L/C/V - used by renko.ohlc()/ha.ohlc()/rangebars.ohlc()/
 * volumebars.ohlc() to expose a synthetic bar's full OHLC through the
 * IDENTICAL .o/.h/.l/.c/.v/.body/.range/.upper_wick/.lower_wick field
 * contract a real ohlc(offset) bar already has - a script written against
 * one works unmodified against the other. */
function barValueFromOHLC(o: number, h: number, l: number, c: number, v = 0): MslBarValue {
  return {
    __mslBar: true,
    o,
    h,
    l,
    c,
    v,
    body: Math.abs(c - o),
    range: h - l,
    upperWick: h - Math.max(o, c),
    lowerWick: Math.min(o, c) - l,
  }
}

/** Shared offset-into-an-array resolver for the brick/column/HA/synthetic-
 * bar `.ohlc(offset)` methods below - same convention as ohlc(offset)
 * itself: -1 = the latest, out-of-range fails closed with a clear error
 * naming how much history actually exists (never a silent wrap/clamp). */
function offsetInto<T>(arr: T[], offset: number, label: string): T {
  const n = arr.length
  const i = n + Math.trunc(offset)
  if (i < 0 || i >= n) throw new MslRuntimeError(`${label}(${offset}) out of range - only ${n} bar(s) of history available`)
  return arr[i]
}

/** `cross(a, b)` - the function-call alias of `a.crossed(b)` (either
 * direction), for when neither side reads more naturally as the "owner" of
 * the method - at least one side must be a series (crossing needs history;
 * two plain numbers never "cross"). */
function crossAny(a: MslValue, b: MslValue): boolean {
  if (!isSeriesValue(a) && !isSeriesValue(b)) throw new MslRuntimeError('cross(a, b) needs at least one series (e.g. ind.ema(9), ind.ema(21)) - two plain numbers can\'t cross')
  const at = (v: MslValue, offset: number): number => (isSeriesValue(v) ? indexSeries(v, offset) : asNum(v))
  const prevSign = Math.sign(at(a, -2) - at(b, -2))
  const curSign = Math.sign(at(a, -1) - at(b, -1))
  return prevSign !== 0 && curSign !== 0 && prevSign !== curSign
}

/** `ind.*` namespace - raw indicator primitives over the caller's series
 * context, reusing analytics/indicators.ts's EXISTING array-returning
 * implementations verbatim (nothing here recomputes any indicator math -
 * this is purely a script-callable wrapper). Single-series indicators
 * return an MslSeriesValue directly; indicators that naturally produce more
 * than one line (macd/bb/stoch/adx/supertrend) return an MslBundleValue
 * whose named fields are each themselves a series (`.hist`, `.upper`,
 * `.k`, `.plusDI`, `.line`, ...). */
/** `ind.*` needs the raw per-bar series context; some evaluation contexts
 * (no candle history threaded in) don't have one. Fails with a clear
 * message instead of a confusing downstream "undefined" error. */
/** Resolves which MslSeriesCtx a `ind.*`/`ohlc()` call should read from: the
 * caller's own-timeframe `series` by default, or a different timeframe's
 * series when `tf` (MSL's optional trailing TF argument, e.g.
 * `ind.rsi(14, "5m")`) names one - via `ctx.seriesFor`, which a caller with
 * no cross-timeframe support simply leaves undefined. Fails closed with a
 * message that distinguishes "no history at all here" from "no <TF>
 * support wired up" from "that tf has no data yet", rather than one
 * generic error for all three. */
/** `tick.*` namespace - raw live tick-window stats, for the omni-trader's
 * sub-bar reactivity (see EvalEnv.liveTicks's doc comment). Every method
 * takes an optional trailing window in SECONDS (default 5) and looks only
 * at ticks within that many seconds of the LAST tick in the buffer (not
 * wall-clock "now" - the buffer's own latest print IS "now" for a replay/
 * backtest context). Deliberately returns RAW numbers, not z-scored
 * thresholds like the otcv* indicator family - a script combines/compares
 * these itself (e.g. "velocity dropped near zero then burst" is naturally
 * "small window count, then a larger one, compared arithmetically"),
 * exactly the same raw-vs-thresholded split `ind.*` already drew for the
 * mainstream indicators. */
// ticks are chronological ascending - walk back from the end instead of
// filtering the whole buffer every call (the buffer can hold up to 60k
// prints per asset). A buffer whose last print is already OLDER than
// floorTs (a genuine stall) correctly yields an EMPTY window here, not the
// stale ticks from before the stall started. Shared by tickMethod()'s
// scalar reads and tickBucketedSeries()'s per-bucket reads below.
function sliceTickWindow<T extends { ts: number }>(ticks: readonly T[], endTs: number, windowSec: number): readonly T[] {
  const floorTs = endTs - windowSec * 1000
  let i = ticks.length
  while (i > 0 && ticks[i - 1].ts >= floorTs) i--
  return ticks.slice(i).filter((t) => t.ts <= endTs)
}

// The scalar math for count/delta/velocity/ratio, factored out of
// tickMethod() so tickBucketedSeries() below can run it once per historical
// bucket instead of only ever on "now"'s trailing window.
function tickWindowMetric(name: 'count' | 'delta' | 'velocity' | 'ratio', windowTicks: readonly { ts: number; price: number }[]): number {
  switch (name) {
    case 'count':
      return windowTicks.length
    case 'delta': {
      // signed: up-ticks minus down-ticks (consecutive-equal prints never
      // enter the buffer at all - see otcfootprint.ts's record()).
      let up = 0
      let dn = 0
      for (let j = 1; j < windowTicks.length; j++) {
        if (windowTicks[j].price > windowTicks[j - 1].price) up++
        else if (windowTicks[j].price < windowTicks[j - 1].price) dn++
      }
      return up - dn
    }
    case 'velocity': {
      // ticks per second over however much of the window is actually
      // covered (not the requested window, in case the buffer itself
      // doesn't go back that far) - "velocity dropped to zero" reads
      // honestly as "0" rather than being diluted by an unfilled window.
      if (windowTicks.length < 2) return 0
      const spanSec = Math.max((windowTicks[windowTicks.length - 1].ts - windowTicks[0].ts) / 1000, 1e-3)
      return windowTicks.length / spanSec
    }
    case 'ratio': {
      // same log2(dnAvgMs/upAvgMs) shape as the otcvratio indicator/
      // velocitySeriesFor(), just over a live trailing window instead of a
      // candle bucket.
      let up = 0
      let dn = 0
      let upMs = 0
      let dnMs = 0
      for (let j = 1; j < windowTicks.length; j++) {
        const gap = Math.max(0, windowTicks[j].ts - windowTicks[j - 1].ts)
        if (windowTicks[j].price > windowTicks[j - 1].price) {
          up++
          upMs += gap
        } else if (windowTicks[j].price < windowTicks[j - 1].price) {
          dn++
          dnMs += gap
        }
      }
      const upAvg = up ? upMs / up : 0
      const dnAvg = dn ? dnMs / dn : 0
      const ratio = upAvg > 0 ? dnAvg / upAvg : dnAvg > 0 ? 8 : 1
      return Math.log2(Math.max(ratio, 1 / 8))
    }
  }
}

// Clamp bucket count the same way everywhere a script asks for a bucketed
// history (tick.*Series/foot.*Series) - at least 2 (a 1-bucket "series"
// isn't one), capped at 50 (each bucket is its own buffer walk/
// buildFootprint() call - 50 is already generous for a .slope()/.mean(n)
// read, which rarely wants more than a handful of recent buckets).
function seriesBucketCount(raw: number | undefined, dflt: number): number {
  const n = raw !== undefined && Number.isFinite(raw) ? raw : dflt
  return Math.max(2, Math.min(50, Math.round(n)))
}

/** `tick.<x>Series(windowSec?, buckets?)` - a SERIES of the last `buckets`
 * non-overlapping `windowSec`-wide tick-window readings of the same metric
 * `tick.<x>()` already returns as a scalar-now snapshot, chronological,
 * `[-1]` = the most recent (still-forming-ish, but same "now" window
 * tick.<x>() itself reads) bucket - giving a script `.slope()`/`.mean(n)`/
 * `.crossed()` rate-of-change over the tape, not just an instantaneous
 * read. Buckets are consecutive and END-aligned to `nowTs` (bucket 0 is the
 * OLDEST, ending `buckets * windowSec` seconds before now; the last bucket
 * ends exactly at `nowTs`, identical to what tick.<x>(windowSec) itself
 * would read right now) - no gaps, no overlap, same windowing semantics as
 * the scalar method reusing sliceTickWindow()/tickWindowMetric() per
 * bucket. */
function tickBucketedSeries(name: 'count' | 'delta' | 'velocity' | 'ratio', args: MslValue[], ticks: readonly { ts: number; price: number }[], nowTs: number): MslValue {
  const windowSec = args.length > 0 ? asNum(args[0]) : 5
  if (!Number.isFinite(windowSec) || windowSec <= 0) throw new MslRuntimeError(`tick.${name}Series(windowSec, buckets?) - windowSec must be a positive number`)
  const buckets = seriesBucketCount(args.length > 1 ? asNum(args[1]) : undefined, 10)
  const out: number[] = new Array(buckets)
  for (let b = 0; b < buckets; b++) {
    const endTs = nowTs - (buckets - 1 - b) * windowSec * 1000
    out[b] = ticks.length ? tickWindowMetric(name, sliceTickWindow(ticks, endTs, windowSec)) : 0
  }
  return seriesValue(out)
}

function tickMethod(name: string, args: MslValue[], ticks: readonly { ts: number; price: number; bid?: number; ask?: number }[], nowTs: number): MslValue {
  if (FLOW_METHODS.has(name)) {
    // who moved the price (analytics/quotes.ts): tick.bought/sold/offersPulled/bidsPulled/chase/boughtPoc/soldPoc/vah/val/high/low/move/price (windowSec = 10);
    // tick.boughtAbove/offersPulledAbove/soldBelow/bidsPulledBelow (windowSec, price) count only the ticks at or beyond that price
    const windowSec = args.length ? asNum(args[0]) : 10
    if (!Number.isFinite(windowSec) || windowSec <= 0) throw new MslRuntimeError(`tick.${name}(windowSec) - windowSec must be a positive number`)
    const byLevel = name.endsWith('Above') || name.endsWith('Below')
    if (byLevel && args.length < 2) throw new MslRuntimeError(`tick.${name}(windowSec, price) needs the price level as its second argument`)
    return flowMetric(name, sliceTickWindow(ticks, nowTs, windowSec) as readonly QuoteTick[], byLevel ? asNum(args[1]) : NaN)
  }
  if (QUOTE_METHODS.has(name)) {
    // tick.bid() tick.ask() tick.mid() tick.spread() tick.spreadPct() take no window; tick.pos/askPrints/bidPrints/midPrints/aggression/spreadAvg/spreadRatio/blink... take (windowSec = 10 [, zone = 0.25])
    const noWindow = name === 'bid' || name === 'ask' || name === 'mid' || name === 'spread' || name === 'spreadPct'
    const windowSec = noWindow ? 10 : args.length ? asNum(args[0]) : 10
    if (!Number.isFinite(windowSec) || windowSec <= 0) throw new MslRuntimeError(`tick.${name}(windowSec) - windowSec must be a positive number`)
    const zone = args.length > 1 ? asNum(args[1]) : 0.25
    if (!Number.isFinite(zone) || zone <= 0 || zone >= 0.5) throw new MslRuntimeError(`tick.${name}(windowSec, zone) - zone is the share of the spread that counts as 'at the ask' / 'at the bid' (0.01-0.49, default 0.25)`)
    return quoteMetric(name, ticks, noWindow ? [] : sliceTickWindow(ticks, nowTs, windowSec) as readonly QuoteTick[], zone)
  }
  if (name === 'countSeries') return tickBucketedSeries('count', args, ticks, nowTs)
  if (name === 'deltaSeries') return tickBucketedSeries('delta', args, ticks, nowTs)
  if (name === 'velocitySeries') return tickBucketedSeries('velocity', args, ticks, nowTs)
  if (name === 'ratioSeries') return tickBucketedSeries('ratio', args, ticks, nowTs)
  if (name === 'acceleration') {
    // tick.acceleration(windowSec?) - the 2nd-derivative primitive §M/§P
    // flagged as missing ("velocity acceleration... would need slope-of-
    // slope, not directly expressible"): this bucket's velocity minus the
    // PREVIOUS same-width bucket's velocity, i.e. a 2-point finite
    // difference of tick.velocity() itself (no new engine - reuses
    // sliceTickWindow()/tickWindowMetric() twice). Positive = the tape is
    // speeding up, negative = slowing down, 0 on too-thin history.
    const windowSec = args.length ? asNum(args[0]) : 5
    if (!Number.isFinite(windowSec) || windowSec <= 0) throw new MslRuntimeError('tick.acceleration(windowSec) - windowSec must be a positive number')
    if (!ticks.length) return 0
    const now = tickWindowMetric('velocity', sliceTickWindow(ticks, nowTs, windowSec))
    const prev = tickWindowMetric('velocity', sliceTickWindow(ticks, nowTs - windowSec * 1000, windowSec))
    return now - prev
  }
  if (name !== 'count' && name !== 'delta' && name !== 'velocity' && name !== 'ratio')
    throw new MslRuntimeError(`unknown tick method "tick.${name}(...)" - use delta/velocity/ratio/count/acceleration, or deltaSeries/velocitySeries/ratioSeries/countSeries for a historical series, or the bid/ask reads: quotesOk/bid/ask/mid/spread/spreadPct/spreadAvg/spreadRatio/pos/askPrints/bidPrints/midPrints/aggression/buyerBlinks/sellerBlinks/blink, or who moved the price: bought/sold/offersPulled/bidsPulled/chase/boughtAbove/offersPulledAbove/soldBelow/bidsPulledBelow/boughtPoc/soldPoc/vah/val/high/low/move/price`)
  const windowSec = args.length ? asNum(args[0]) : 5
  if (!Number.isFinite(windowSec) || windowSec <= 0) throw new MslRuntimeError(`tick.${name}(windowSec) - windowSec must be a positive number`)
  if (!ticks.length) return 0
  const windowTicks = sliceTickWindow(ticks, nowTs, windowSec)
  return tickWindowMetric(name, windowTicks)
}

/** `tick.*` needs the raw live tick buffer; fails closed with a message
 * that distinguishes "no live tick feed wired in" from the equivalent
 * `requireSeries()` messages for `ind.*`/`ohlc()`. */
function requireTicks(ctx: EvalEnv): readonly { ts: number; price: number; bid?: number; ask?: number }[] {
  if (!ctx.liveTicks) throw new MslRuntimeError('tick.*() needs live ticks for this pair, and none are buffered yet: live traders and panels read the tick collector, which only keeps ~16 pairs warm (the charted pair, trader watchlists, pairs pinned by a tick strategy) - chart the pair or add it to a trader watchlist and give it a minute. Backtests and replays have no tick feed')
  return ctx.liveTicks
}

/** `pulse.*` - Pulse-Vector bars (analytics/pulsebars.ts): packages the
 * already-existing tick.count()/tick.velocity()/tick.acceleration()
 * primitives into one bundled bar per FIXED micro-interval, plus a new
 * `exhaustionScore` (how far a bar's velocity has fallen from its own
 * same-direction run's peak - the "thick base thinning out at the top"
 * signature). LIVE-ONLY, same contract as tick.* and foot.* (requireTicks()
 * fails closed outside the omni-trader). `offsetInto`'s own -1-is-latest
 * convention applies to every offset-indexed accessor below. */
const pulseMemo = new WeakMap<object, { key: string; n: number; r: ReturnType<typeof computePulseBars> }>()
function pulseMethod(name: string, args: MslValue[], ctx: EvalEnv, ticks: readonly { ts: number; price: number }[]): MslValue {
  const iv = cfgNumLang(ctx, 'pulse.interval', undefined)
  const sf = cfgNumLang(ctx, 'pulse.sparseFloor', undefined)
  // one script calls pulse.* several times on the same tape: compute the bars once per (tape, length, settings)
  const mk = `${iv}|${sf}`
  let r: ReturnType<typeof computePulseBars>
  const hit = pulseMemo.get(ticks as object)
  if (hit && hit.key === mk && hit.n === ticks.length) r = hit.r
  else { r = computePulseBars(ticks, { intervalSec: iv, sparseFloor: sf }); pulseMemo.set(ticks as object, { key: mk, n: ticks.length, r }) }
  if (name === 'bars') return seriesValue(r.bars.map((b) => Math.sign(b.displacement)).slice(-seriesLookback(args, 50)))
  // ok / surge / side never throw (a panel scans pairs that have no ticks): the Kagi Overlay's own tick-velocity glow, as reads.
  //   pulse.ok()        true when at least one pulse bar has formed
  //   pulse.surge([n])  newest bar's |velocity| / the mean |velocity| of the n bars before it (default 5; the chart glows at >= 1.3); 0 when there is not enough tape
  //   pulse.side()      +1 / -1 = the newest bar moved up / down, 0 = flat or no bars
  if (name === 'ok') return r.bars.length > 0
  if (name === 'side') return r.bars.length ? Math.sign(r.bars[r.bars.length - 1].displacement) : 0
  if (name === 'surge') {
    const n = args.length ? Math.max(2, Math.min(30, Math.round(asNum(args[0])))) : 5
    if (r.bars.length < n + 1) return 0
    const last = Math.abs(r.bars[r.bars.length - 1].velocity)
    const trail = r.bars.slice(-n - 1, -1)
    const avg = trail.reduce((s, b) => s + Math.abs(b.velocity), 0) / trail.length
    return avg > 1e-9 && Number.isFinite(last) ? last / avg : 0
  }
  if (!r.bars.length) throw new MslRuntimeError('pulse.*(offset) - no pulse bars have formed yet (needs at least one real tick per micro-interval)')
  if (!args.length) throw new MslRuntimeError(`pulse.${name}(offset) needs an offset argument, e.g. pulse.${name}(-1)`)
  const b = offsetInto(r.bars, asNum(args[0]), `pulse.${name}`)
  switch (name) {
    case 'ohlc':
      return barValueFromOHLC(b.open, b.high, b.low, b.close, b.tickCount)
    case 'displacement':
      return b.displacement
    case 'tickCount':
      return b.tickCount
    case 'velocity':
      return b.velocity
    case 'acceleration':
      return Number.isFinite(b.acceleration) ? b.acceleration : 0
    case 'exhaustion':
      return Number.isFinite(b.exhaustionScore) ? b.exhaustionScore : 0
    case 'color':
      return b.color
    case 'sparse':
      return b.sparse
    default:
      throw new MslRuntimeError(
        `unknown pulse method "pulse.${name}(...)" - use ok()/surge(n?)/side()/bars(n?)/ohlc(offset)/displacement(offset)/tickCount(offset)/velocity(offset)/acceleration(offset)/exhaustion(offset)/color(offset)/sparse(offset)`
      )
  }
}

/** `spring.*` - Liquidity Spring (analytics/liquidityspring.ts): price
 * stretched away from a fast EMA "core," `tension()` a z-score of that
 * stretch against its own trailing stdev, `snap()` true only when a high
 * stretch ALSO coincides with falling participation (`decelerating()`) -
 * the "rubber band at max stretch, about to snap back" signature. Fully
 * candle-derived, SAFE_BACKTEST_SOURCES tier. */
function springMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const r = computeLiquiditySpring(candles, {
    emaPeriod: cfgNumLang(ctx, 'spring.emaPeriod', undefined),
    lookback: cfgNumLang(ctx, 'spring.lookback', undefined),
    snapTensionFloor: cfgNumLang(ctx, 'spring.snapFloor', undefined),
  })
  if (name === 'points') return seriesValue(r.points.map((p) => Math.sign(p.deviation)).slice(-seriesLookback(args, 50)))
  if (!r.points.length) throw new MslRuntimeError('spring.*(offset) - not enough history yet')
  if (!args.length) throw new MslRuntimeError(`spring.${name}(offset) needs an offset argument, e.g. spring.${name}(-1)`)
  const p = offsetInto(r.points, asNum(args[0]), `spring.${name}`)
  switch (name) {
    case 'baseline':
      return p.baseline
    case 'deviation':
      return p.deviation
    case 'tension':
      return Number.isFinite(p.tensionScore) ? p.tensionScore : 0
    case 'decelerating':
      return p.decelerating
    case 'snap':
      return p.snap
    default:
      throw new MslRuntimeError(`unknown spring method "spring.${name}(...)" - use points(n?)/baseline(offset)/deviation(offset)/tension(offset)/decelerating(offset)/snap(offset)`)
  }
}

/** `echo.*` - Volatility Echo (analytics/volatilityecho.ts): a statistical
 * band (SMA +/- bandMult x trailing stdev) over closes, `squeeze()` when
 * the band has pinched tighter than its own trailing average width
 * ("coiling"), `pierced()` ('up'/'down'/null) when a close breaks outside
 * the band on that bar ("clean directional burst"). SAFE_BACKTEST_SOURCES tier. */
function echoMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const r = computeVolatilityEcho(candles, {
    window: cfgNumLang(ctx, 'echo.window', undefined),
    bandMult: cfgNumLang(ctx, 'echo.bandMult', undefined),
    squeezeFloor: cfgNumLang(ctx, 'echo.squeezeFloor', undefined),
  })
  if (name === 'points') return seriesValue(r.points.map((p) => (p.pierced === 'up' ? 1 : p.pierced === 'down' ? -1 : 0)).slice(-seriesLookback(args, 50)))
  if (!r.points.length) throw new MslRuntimeError('echo.*(offset) - not enough history yet (needs at least window+1 candles)')
  if (!args.length) throw new MslRuntimeError(`echo.${name}(offset) needs an offset argument, e.g. echo.${name}(-1)`)
  const p = offsetInto(r.points, asNum(args[0]), `echo.${name}`)
  switch (name) {
    case 'baseline':
      return p.baseline
    case 'upperBand':
      return p.upperBand
    case 'lowerBand':
      return p.lowerBand
    case 'width':
      return Number.isFinite(p.ribbonWidth) ? p.ribbonWidth : 0
    case 'squeeze':
      return p.squeeze
    case 'pierced':
      return p.pierced ?? 'none'
    default:
      throw new MslRuntimeError(`unknown echo method "echo.${name}(...)" - use points(n?)/baseline(offset)/upperBand(offset)/lowerBand(offset)/width(offset)/squeeze(offset)/pierced(offset)`)
  }
}

/** One footprint snapshot (per-price-level up/dn ticks, POC, stagnation,
 * speed ratio, delta) over the trailing `windowSec` of the live tick
 * buffer, measured back from wall-clock `nowMs` - same semantics as
 * `tick.*`'s windowing, built by asking `buildFootprint()` (analytics/
 * otcfootprint.ts - the SAME math the live Signal Panel's footprint chart
 * uses, nothing re-derived) for one bucket exactly `windowSec` wide and
 * taking its only/latest bucket. Returns undefined on no coverage (too few
 * prints in the window) rather than a zeroed-out fake bucket. */
function footSnapshot(ticks: readonly { ts: number; price: number }[], nowMs: number, windowSec: number): FootprintBucket | undefined {
  if (!ticks.length || !Number.isFinite(windowSec) || windowSec <= 0) return undefined
  const bucketSec = Math.max(5, Math.round(windowSec))
  const minutes = Math.max(1, Math.ceil(bucketSec / 60))
  const result = buildFootprint([...ticks], { bucketSec, minutes, nowMs })
  const bucket = result.buckets[result.buckets.length - 1]
  return bucket && bucket.nTicks >= 3 ? bucket : undefined
}

/** Like footSnapshot(), but for a SPECIFIC past bucket rather than only the
 * latest one - foot.row()/foot.rowCount()'s own fetch (see their doc
 * comments for the gap this closes). `bucketsAgo` 0 = the latest bucket,
 * same "0 = most recent" convention foot.*Series's own buckets argument
 * already uses elsewhere, just picking ONE bucket out of the array instead
 * of mapping a field across all of them. Builds enough minutes of history
 * to cover bucketsAgo+1 buckets (same sizing foot.*Series already does for
 * its own `buckets` count), so asking further back pulls more raw ticks,
 * not a different bucketing rule. */
function footBucketAt(
  ticks: readonly { ts: number; price: number }[],
  nowMs: number,
  windowSec: number,
  bucketsAgo: number,
): FootprintBucket | undefined {
  if (!ticks.length || !Number.isFinite(windowSec) || windowSec <= 0) return undefined
  const ago = Number.isFinite(bucketsAgo) ? Math.max(0, Math.round(bucketsAgo)) : 0
  const bucketSec = Math.max(5, Math.round(windowSec))
  const minutes = Math.max(1, Math.ceil((bucketSec * (ago + 1)) / 60))
  const result = buildFootprint([...ticks], { bucketSec, minutes, nowMs })
  const idx = result.buckets.length - 1 - ago
  const bucket = idx >= 0 ? result.buckets[idx] : undefined
  return bucket && bucket.nTicks >= 3 ? bucket : undefined
}

/** `foot.<x>Series(bucketSec?, buckets?)` - a SERIES of the last `buckets`
 * footprint-bucket readings of one aggregate field (poc/pocTicks/
 * stagnation/delta(velDelta)/speedRatio), chronological, `[-1]` = most
 * recent - the per-price-NODE sibling of `tick.<x>Series()`. Unlike
 * tick.*Series (which has to hand-roll bucketing via sliceTickWindow()
 * because tick.* has no natural multi-bucket engine), buildFootprint()
 * ALREADY produces a chronological array of buckets in one call - so this
 * reuses `result.buckets` directly instead of calling buildFootprint()
 * once per bucket (one pass over the tick buffer total, not `buckets`
 * passes). A bucket with too few prints (< 3 ticks, same thin-coverage
 * floor footSnapshot() itself uses) reads back as NaN rather than a
 * misleading zero - `.slope()`/`.mean(n)` on a series with real gaps is a
 * script-visible "thin data" signal, not a silent flat line. */
function footBucketedSeries(field: 'poc' | 'pocTicks' | 'stagnation' | 'delta' | 'speedRatio', args: MslValue[], ticks: readonly { ts: number; price: number }[], nowMs: number): MslValue {
  const bucketSec = Math.max(5, Math.round(args.length > 0 ? asNum(args[0]) : 10))
  if (!Number.isFinite(bucketSec) || bucketSec <= 0) throw new MslRuntimeError(`foot.${field}Series(bucketSec, buckets?) - bucketSec must be a positive number`)
  const buckets = seriesBucketCount(args.length > 1 ? asNum(args[1]) : undefined, 10)
  if (!ticks.length) return seriesValue(new Array(buckets).fill(NaN))
  const minutes = Math.max(1, Math.ceil((bucketSec * buckets) / 60))
  const result = buildFootprint([...ticks], { bucketSec, minutes, nowMs })
  const pick = (b: FootprintBucket | undefined): number => {
    if (!b || b.nTicks < 3) return NaN
    switch (field) {
      case 'poc':
        return b.pocPrice
      case 'pocTicks':
        return b.pocTicks
      case 'stagnation':
        return b.stagnation
      case 'delta':
        return b.velDelta
      case 'speedRatio':
        return b.speedRatio
    }
  }
  const tail = result.buckets.slice(-buckets)
  const out = tail.map(pick)
  while (out.length < buckets) out.unshift(NaN) // pad the front if buildFootprint() couldn't form `buckets` full windows yet (thin history)
  return seriesValue(out)
}

/** `foot.*` namespace - raw per-price-NODE footprint primitives, the piece
 * `tick.*` deliberately left out (tick.* is aggregate-over-the-whole-
 * window only, no per-price-level breakdown). Reuses buildFootprint()
 * verbatim; nothing here recomputes footprint math. */
function footMethod(name: string, args: MslValue[], ticks: readonly { ts: number; price: number }[], nowMs: number): MslValue {
  const defaultWindowSec = 10 // wider than tick.*'s 5s default - a footprint needs enough prints to actually form rows across price levels
  if (name === 'pocSeries') return footBucketedSeries('poc', args, ticks, nowMs)
  if (name === 'pocTicksSeries') return footBucketedSeries('pocTicks', args, ticks, nowMs)
  if (name === 'stagnationSeries') return footBucketedSeries('stagnation', args, ticks, nowMs)
  if (name === 'deltaSeries') return footBucketedSeries('delta', args, ticks, nowMs)
  if (name === 'speedRatioSeries') return footBucketedSeries('speedRatio', args, ticks, nowMs)
  switch (name) {
    case 'poc': {
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      return b ? b.pocPrice : 0
    }
    case 'pocTicks': {
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      return b ? b.pocTicks : 0
    }
    case 'stagnation': {
      // pocTicks / median(row totals) - ~1 = ordinary, >= 3 = a genuine
      // cluster (the "massive volume, no price movement" node).
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      return b ? b.stagnation : 0
    }
    case 'delta': {
      // up-ticks minus down-ticks across the WHOLE window (bucket-level,
      // not per-row) - the raw sibling of tick.delta(), footprint-shaped.
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      return b ? b.velDelta : 0
    }
    case 'speedRatio': {
      // dnAvgMs/upAvgMs, RAW (not log2-signed like tick.ratio()/otcvratio)
      // - >1 means price is moving UP through these levels faster, <1 the
      // mirror, 1 = symmetric.
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      return b ? b.speedRatio : 1
    }
    case 'imbalance': {
      // foot.imbalance("buy"|"sell", ratio, windowSec?) - true if the
      // BUSIEST price node (the POC - the level price is stalling at)
      // shows a diagonal up/dn imbalance of at least `ratio`x in that
      // direction. This is the literal "footprint prints extreme Delta
      // cluster... massive buying delta at the top of a candle" primitive
      // ("massive buying" = up-ticks; "buy"-side imbalance checks up/dn).
      if (args.length < 2) throw new MslRuntimeError(`foot.imbalance(side, ratio, windowSec?) takes at least 2 arguments, got ${args.length}`)
      const side = String(args[0])
      if (side !== 'buy' && side !== 'sell') throw new MslRuntimeError(`foot.imbalance(side, ...) - side must be "buy" or "sell" (got "${side}")`)
      const ratio = asNum(args[1])
      const b = footSnapshot(ticks, nowMs, args.length >= 3 ? asNum(args[2]) : defaultWindowSec)
      if (!b) return false
      let pocRow: FootprintBucket['rows'][number] | undefined
      for (const row of b.rows) if (!pocRow || row.total > pocRow.total) pocRow = row
      if (!pocRow) return false
      return side === 'buy' ? (pocRow.dn > 0 ? pocRow.up / pocRow.dn >= ratio : pocRow.up > 0) : pocRow.up > 0 ? pocRow.dn / pocRow.up >= ratio : pocRow.dn > 0
    }
    case 'consecutiveDense': {
      // foot.consecutiveDense(n, factor, windowSec?) - true if there is a
      // run of at least `n` PRICE-ADJACENT nodes (rows are already sorted
      // high price -> low, so array adjacency IS price adjacency) each
      // printing at least `factor` x the window's median row density. The
      // literal "3 to 5 consecutive price nodes printing maximum volume
      // density" primitive.
      if (args.length < 2) throw new MslRuntimeError(`foot.consecutiveDense(n, factor, windowSec?) takes at least 2 arguments, got ${args.length}`)
      const n = Math.max(1, Math.round(asNum(args[0])))
      const factor = asNum(args[1])
      const b = footSnapshot(ticks, nowMs, args.length >= 3 ? asNum(args[2]) : defaultWindowSec)
      if (!b || b.rows.length < n) return false
      const totals = b.rows.map((r) => r.total).sort((x, y) => x - y)
      const mid = totals.length >> 1
      const med = totals.length % 2 ? totals[mid] : (totals[mid - 1] + totals[mid]) / 2
      if (med <= 0) return false
      let run = 0
      for (const row of b.rows) {
        if (row.total >= factor * med) {
          run++
          if (run >= n) return true
        } else {
          run = 0
        }
      }
      return false
    }
    case 'divergence': {
      // foot.divergence(windowSec?) - buildFootprint() ALREADY computes this
      // per bucket (FootprintBucket.divergence) and it was simply never
      // surfaced to MSL before (see claude/msl-capability-matrix.md section
      // L's "delta divergence" row) - the Metric-B divergence trap: heavy
      // positive delta closing at the window's LOW ('put-trap' - the
      // generator is capping a ceiling) or heavy negative delta closing at
      // the HIGH ('call-trap' - flooring). Returns the string itself
      // ('put-trap'|'call-trap'|'none'), never coerced to a boolean, so
      // "which kind" is never lost.
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      return b ? b.divergence ?? 'none' : 'none'
    }
    case 'exhaustion': {
      // foot.exhaustion(windowSec?) - same story: FootprintBucket.exhaustion
      // (speed-ratio exhaustion - one side ticking >= ratioAt times faster
      // while the OTHER side still has prints, a genuine one-sided thrust
      // rather than a one-way gap with no opposing flow at all) already
      // existed and was never exposed. Returns 'up'|'down'|'none'.
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      return b ? b.exhaustion ?? 'none' : 'none'
    }
    case 'cumulativeDelta': {
      // foot.cumulativeDelta(bucketSec?, buckets?) - RAW running sum of
      // per-bucket delta (velDelta) across the trailing `buckets` window,
      // the raw sibling of the existing `ofcumdelta` indicator (which is
      // candle-approximated AND z-scored - this is real-tick-derived and
      // unscaled, matching the "RAW, not z-scored/thresholded" convention
      // every other foot.*/tick.* primitive already follows). A bucket with
      // too few prints contributes 0, not NaN, to the SUM (unlike the
      // *Series siblings, which deliberately keep NaN gaps visible for
      // .slope()/.mean() - a running total should not go NaN just because
      // one thin bucket interrupted it).
      const bucketSec = Math.max(5, Math.round(args.length > 0 ? asNum(args[0]) : defaultWindowSec))
      const buckets = seriesBucketCount(args.length > 1 ? asNum(args[1]) : undefined, 10)
      if (!ticks.length) return 0
      const minutes = Math.max(1, Math.ceil((bucketSec * buckets) / 60))
      const result = buildFootprint([...ticks], { bucketSec, minutes, nowMs })
      const recent = result.buckets.slice(-buckets)
      let sum = 0
      for (const b of recent) if (b.nTicks >= 3) sum += b.velDelta
      return sum
    }
    case 'consecutiveImbalance': {
      // foot.consecutiveImbalance(side, ratio, n, bucketSec?) - the
      // "stacked imbalance" read (roadmap section 5): true iff the last `n`
      // CONSECUTIVE footprint buckets each show their own POC-row diagonal
      // imbalance of at least `ratio`x in `side`'s direction - same
      // per-bucket imbalance test foot.imbalance() already runs on a single
      // window, generalized across several consecutive buckets so a script
      // can tell "one lucky window" from "this side has been in control for
      // N buckets running" without re-deriving the loop itself.
      if (args.length < 3) throw new MslRuntimeError('foot.consecutiveImbalance(side, ratio, n, bucketSec?) takes at least 3 arguments')
      const side = String(args[0])
      if (side !== 'buy' && side !== 'sell') throw new MslRuntimeError(`foot.consecutiveImbalance(side, ...) - side must be "buy" or "sell" (got "${side}")`)
      const ratio = asNum(args[1])
      const n = Math.max(1, Math.round(asNum(args[2])))
      const bucketSec = Math.max(5, Math.round(args.length > 3 ? asNum(args[3]) : defaultWindowSec))
      if (!ticks.length) return false
      const minutes = Math.max(1, Math.ceil((bucketSec * n) / 60))
      const result = buildFootprint([...ticks], { bucketSec, minutes, nowMs })
      const recent = result.buckets.slice(-n)
      if (recent.length < n) return false
      return recent.every((b) => {
        if (b.nTicks < 3) return false
        let pocRow: FootprintBucket['rows'][number] | undefined
        for (const row of b.rows) if (!pocRow || row.total > pocRow.total) pocRow = row
        if (!pocRow) return false
        return side === 'buy' ? (pocRow.dn > 0 ? pocRow.up / pocRow.dn >= ratio : pocRow.up > 0) : pocRow.up > 0 ? pocRow.dn / pocRow.up >= ratio : pocRow.dn > 0
      })
    }
    case 'vah': {
      // foot.vah(windowSec?, pct?) - footprint's OWN value area (real tick
      // counts, not candle-overlap-estimated volume) - distinct from BOTH
      // tpo.vah() (time-based) and vp.vah() (candle-overlap volume-
      // estimated). Closes §L's longest-standing flagged gap.
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      if (!b) return NaN
      const va = footprintValueArea(b, args.length >= 2 ? asNum(args[1]) : 0.7)
      return va ? va.vah : NaN
    }
    case 'val': {
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      if (!b) return NaN
      const va = footprintValueArea(b, args.length >= 2 ? asNum(args[1]) : 0.7)
      return va ? va.val : NaN
    }
    case 'deltaPct': {
      // foot.deltaPct(windowSec?) - velDelta / total prints, as a signed
      // percentage (-100..100) - the named accessor §L flagged as missing
      // ("Delta %... derivable, no named accessor").
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      if (!b) return 0
      const total = b.upTicks + b.dnTicks
      return total > 0 ? (b.velDelta / total) * 100 : 0
    }
    case 'deltaVelocity': {
      // foot.deltaVelocity(bucketSec?, buckets?) - rate of change of delta
      // across consecutive buckets (this bucket's velDelta minus the
      // previous bucket's) - the named "delta velocity" accessor §L flagged
      // as missing. Returns 0 (not NaN) on too-thin history, same
      // cumulativeDelta() convention right above this case.
      const bucketSec = Math.max(5, Math.round(args.length > 0 ? asNum(args[0]) : defaultWindowSec))
      const buckets = seriesBucketCount(args.length > 1 ? asNum(args[1]) : undefined, 10)
      if (!ticks.length) return 0
      const minutes = Math.max(1, Math.ceil((bucketSec * buckets) / 60))
      const result = buildFootprint([...ticks], { bucketSec, minutes, nowMs })
      const recent = result.buckets.filter((b) => b.nTicks >= 3).slice(-2)
      if (recent.length < 2) return 0
      return recent[1].velDelta - recent[0].velDelta
    }
    case 'diagonalImbalance': {
      // foot.diagonalImbalance(side, ratio, windowSec?) - the classic
      // footprint "diagonal" read: this level's buy-side prints vs the
      // level BELOW's sell-side prints (not foot.imbalance()'s same-level
      // check) - §L's flagged "diagonal imbalance... different check than
      // same-level imbalance" gap.
      if (args.length < 2) throw new MslRuntimeError('foot.diagonalImbalance(side, ratio, windowSec?) takes at least 2 arguments')
      const side = String(args[0])
      if (side !== 'buy' && side !== 'sell') throw new MslRuntimeError(`foot.diagonalImbalance(side, ...) - side must be "buy" or "sell" (got "${side}")`)
      const ratio = asNum(args[1])
      const b = footSnapshot(ticks, nowMs, args.length >= 3 ? asNum(args[2]) : defaultWindowSec)
      if (!b) return false
      return diagonalImbalance(b, side, ratio).length > 0
    }
    case 'absorption': {
      // foot.absorption(windowSec?) - §L's flagged "absorption detection"
      // gap: heavy print density packed into few price rows, with closePos
      // staying mid-range despite a real directional delta - the side whose
      // aggression got absorbed, stated as an explicit documented heuristic
      // (see otcfootprint.ts's own header comment on this function - no
      // universal textbook formula exists, this is a design decision).
      // Returns 'buy'|'sell'|'none', never a forced guess.
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      if (!b) return 'none'
      return footprintAbsorption(b).side ?? 'none'
    }
    case 'unfinishedAuction': {
      // foot.unfinishedAuction(windowSec?) - §L's flagged gap: true when the
      // bucket's busiest price node (POC) sits AT the bucket's own high or
      // low, meaning the auction never rotated away from the edge it
      // printed the most volume at. Returns 'high'|'low'|'none'.
      const b = footSnapshot(ticks, nowMs, args.length ? asNum(args[0]) : defaultWindowSec)
      if (!b) return 'none'
      return unfinishedAuction(b).side ?? 'none'
    }
    case 'rowCount': {
      // foot.rowCount(bucketsAgo?, bucketSec?) - FOOTPRINT-COMPLETION SWEEP:
      // closes the one remaining item in §L's "Historical per-price-level
      // data" row - FootprintBucket[] already stores a full per-row ladder
      // for every bucket server-side, but until now nothing beyond the
      // AGGREGATE *Series rollups (pocSeries/deltaSeries/...) could reach
      // any bucket OTHER than the very latest one, and even that one only
      // ever gave back scalars (poc/pocTicks/...), never the per-row ladder
      // itself. foot.rowCount() tells a script how many rows a given past
      // bucket actually has, so foot.row(levelIndex, bucketsAgo?) below can
      // be called with a valid levelIndex instead of guessing - MSL has no
      // loops, so a script walks a ladder via explicit foot.row(0, ...),
      // foot.row(1, ...), etc., exactly the same "no iteration, only named
      // offset access" convention every other historical primitive in this
      // language already uses (ohlc(offset), swing.high(offset), ...).
      const b = footBucketAt(ticks, nowMs, args.length >= 2 ? asNum(args[1]) : defaultWindowSec, args.length ? asNum(args[0]) : 0)
      return b ? b.rows.length : 0
    }
    case 'row': {
      // foot.row(levelIndex, bucketsAgo?, bucketSec?) - one row of the raw
      // per-price-level ladder, from the bucket `bucketsAgo` buckets back
      // (0 = latest, same "how far back" convention as every *Series
      // accessor's `buckets` argument, just picking ONE bucket instead of a
      // whole series of one field). Rows are sorted high price -> low
      // (buildFootprint()'s own order, unchanged) - levelIndex 0 is always
      // the HIGHEST price row in that bucket, not the POC. Returns a bundle
      // {price, up, dn, total, delta, imbalance} - imbalance is up/dn (or
      // dn/up, whichever side is busier) so a script doesn't have to divide
      // by a possibly-zero count itself; 0 when either side is empty rather
      // than Infinity/NaN leaking into a script's own arithmetic.
      if (!args.length) throw new MslRuntimeError('foot.row(levelIndex, bucketsAgo?, bucketSec?) needs a levelIndex argument, e.g. foot.row(0)')
      const b = footBucketAt(ticks, nowMs, args.length >= 3 ? asNum(args[2]) : defaultWindowSec, args.length >= 2 ? asNum(args[1]) : 0)
      if (!b) throw new MslRuntimeError('foot.row(...) - no bucket available yet (thin tick history)')
      const idx = Math.trunc(asNum(args[0]))
      const row = idx >= 0 && idx < b.rows.length ? b.rows[idx] : undefined
      if (!row) throw new MslRuntimeError(`foot.row(${idx}, ...) out of range - this bucket has ${b.rows.length} row(s)`)
      const delta = row.up - row.dn
      const imbalance = row.dn > 0 && row.up > 0 ? Math.max(row.up / row.dn, row.dn / row.up) : 0
      return bundleValue({ price: row.price, up: row.up, dn: row.dn, total: row.total, delta, imbalance })
    }
    default:
      throw new MslRuntimeError(
        `unknown foot method "foot.${name}(...)" - use poc/pocTicks/stagnation/delta/speedRatio/imbalance/consecutiveDense/divergence/exhaustion/cumulativeDelta/consecutiveImbalance/vah/val/deltaPct/deltaVelocity/diagonalImbalance/absorption/unfinishedAuction/row/rowCount, or pocSeries/pocTicksSeries/stagnationSeries/deltaSeries/speedRatioSeries for a historical series`,
      )
  }
}

/** `tickfp.*` - the 'tickfootprint' chart type's own engine
 * (tickdesk.ts#computeTickFootprint: MEASURED prints bucketed into both a
 * time axis AND price rows per bucket, bucketSec default 60s) - previously
 * only reachable through the bare `tickFootprint` verdict-source identifier
 * (a single aggregate read), never as a dotted namespace a script could
 * drill into per-bucket. Distinct from `foot.*` above: that namespace
 * wraps otcfootprint.ts#buildFootprint (the OTC-footprint/footprint chart
 * types' engine) - a different computation, bucketed differently, with its
 * own row shape. Reads the LAST closed bucket; omni-trader-only (needs the
 * live tick buffer), same fail-closed contract every other tick-backed
 * namespace here already has. */
function tickfpMethod(name: string, args: MslValue[], ticks: readonly { ts: number; price: number }[]): MslValue {
  const bucketSec = args.length ? Math.max(1, Math.min(3600, Math.round(asNum(args[0])))) : 60
  if (!ticks.length) {
    if (name === 'imbalance') return 'none'
    return name === 'ticks' || name === 'upTicks' || name === 'dnTicks' || name === 'netImbalance' ? 0 : NaN
  }
  const r = computeTickFootprint([...ticks] as { ts: number; price: number }[], { bucketSec })
  const last = r.candles[r.candles.length - 1]
  if (!last) {
    if (name === 'imbalance') return 'none'
    return name === 'ticks' || name === 'upTicks' || name === 'dnTicks' || name === 'netImbalance' ? 0 : NaN
  }
  switch (name) {
    case 'poc':
      return last.poc === null ? NaN : last.poc
    case 'delta':
      return last.delta
    case 'ticks':
      return last.ticks
    case 'upTicks':
      return last.upTicks
    case 'dnTicks':
      return last.dnTicks
    case 'imbalance': {
      // tickfp.imbalance(bucketSec?) - the last bucket's DOMINANT per-row
      // imbalance side, by count of rows (TickFootprintRow.imbalance is
      // already computed per row - this just reads which side has more of
      // them). 'none' on a tie or when no row shows an imbalance.
      let buy = 0
      let sell = 0
      for (const row of last.rows) {
        if (row.imbalance === 'buy') buy++
        else if (row.imbalance === 'sell') sell++
      }
      return buy === sell ? 'none' : buy > sell ? 'buy' : 'sell'
    }
    case 'netImbalance': {
      // signed (buy rows - sell rows) in the last bucket - the magnitude
      // tickfp.imbalance()'s side-only read deliberately drops.
      let buy = 0
      let sell = 0
      for (const row of last.rows) {
        if (row.imbalance === 'buy') buy++
        else if (row.imbalance === 'sell') sell++
      }
      return buy - sell
    }
    case 'rowCount':
      return last.rows.length
    default:
      throw new MslRuntimeError(`unknown tickfp method "tickfp.${name}(...)" - use poc/delta/ticks/upTicks/dnTicks/imbalance/netImbalance/rowCount`)
  }
}

/** `outcomeMemory.*` - a dotted-method view of the SAME k-NN read the bare
 * `outcomeMemory.value`/`outcomeMemory.conf` verdict-source identifiers
 * already expose (analytics/outcomememory.ts#computeOutcomeMemory), now
 * reachable as a script-callable namespace so a condition can drill into
 * the comparable pool's own shape (poolSize/matchCount/up-down-flat split)
 * instead of only the one aggregate pUp/confidence pair.
 * SIMPLIFICATION, stated honestly: the bare verdict-source reads get the
 * REAL asset (metastrategy.ts passes it to computeOutcomeMemory for
 * OTC/weekend-aware session classification - see session.ts#classifySession).
 * This namespace-method path has no asset in EvalEnv to pass (nothing else
 * in strategylang.ts carries one either), so it calls with an empty asset -
 * classifySession() degrades to its time-of-day-only session bucket in
 * that case (still a real, honest session read, just not OTC-weekend-aware)
 * rather than fabricating or guessing an asset string. */
function outcomeMemoryMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const om = computeOutcomeMemory(candles, '', {
    ...(cfgNumLang(ctx, 'memory.expiry', undefined) !== undefined ? { expiryBars: cfgNumLang(ctx, 'memory.expiry', undefined) } : {}),
    ...(cfgNumLang(ctx, 'memory.k', undefined) !== undefined ? { k: cfgNumLang(ctx, 'memory.k', undefined) } : {}),
    ...(cfgNumLang(ctx, 'memory.lookback', undefined) !== undefined ? { lookback: cfgNumLang(ctx, 'memory.lookback', undefined) } : {}),
    ...(cfgNumLang(ctx, 'memory.minPool', undefined) !== undefined ? { minPoolSize: cfgNumLang(ctx, 'memory.minPool', undefined) } : {}),
  })
  switch (name) {
    case 'pUp':
      return om.ok ? om.pUp : NaN
    case 'poolSize':
      return om.ok ? om.poolSize : 0
    case 'matchCount':
      return om.ok ? om.matches.length : 0
    case 'upCount':
      return om.ok ? om.upCount : 0
    case 'downCount':
      return om.ok ? om.downCount : 0
    case 'flatCount':
      return om.ok ? om.flatCount : 0
    case 'avgReturn':
      return om.ok ? om.avgReturn : NaN
    case 'medianReturn':
      return om.ok ? om.medianReturn : NaN
    case 'k':
      return om.k
    case 'ok':
      return om.ok
    default:
      throw new MslRuntimeError(`unknown outcomeMemory method "outcomeMemory.${name}(...)" - use pUp/poolSize/matchCount/upCount/downCount/flatCount/avgReturn/medianReturn/k/ok`)
  }
}

/** `signal.*` - the Signal clock (analytics/signalcore.ts) as MSL primitives.
 * Same pure function the Signal tab calls, run on this evaluation's own closed
 * candles (last 240 bars), so a live script, the tab and a backtest agree
 * bar for bar. Candle-derived only - works in meta_strategy_eval, Meta Trader,
 * Omni Trader AND meta_strategy_backtest.
 *
 *   action()            "buy" | "sell" | "wait"        buy()/sell()/wait()  booleans
 *   needle()            -100..+100 (held inside +/-30 while the call is WAIT)
 *   raw()               the unclamped consensus score  strength()  |needle|, 0-100
 *   regime()            "trend-up" | "trend-down" | "ranging" | "noise" | "unreadable"
 *   trending()/ranging()/noise()  booleans   regimeScore()  rank score 0-100 (0 if unreadable)
 *   er()/adx()/tStat()/position()  regime metrics (position: 0 = box bottom, 1 = top)
 *   hold()/holdMin()    suggested expiry in bars / minutes (0 when the call is WAIT; named `hold`
 *                       because `expiry` is a reserved script keyword)
 *   calls()/puts()/flats()/unreadable()   how the six readers split
 *   smcLean()/candleLean()/mrcLean()/swingLean()/technicalLean()/effortLean()   +1 / -1 / 0
 *   smcStrength()... the reader's own 0-100 strength (0 when none)   smcOk()... readable?
 *   ok()                enough closed bars (60+) to read at all
 * Every method except ok() fails the script closed on too little history. */
const signalCoreCache = new WeakMap<MslSeriesCtx, SignalCore | null>()
const SIGNAL_READERS = ['smc', 'candle', 'mrc', 'swing', 'technical', 'effort']
function signalMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  let core = signalCoreCache.get(s)
  if (core === undefined) {
    if (!s.time || s.time.length !== s.close.length) {
      throw new MslRuntimeError('signal.*() needs candle timestamps, which this evaluation context does not carry')
    }
    const n = s.close.length
    const candles: Candle[] = new Array(n)
    for (let i = 0; i < n; i++) candles[i] = { time: s.time[i], open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i], volume: s.volume[i] }
    core = readSignalCore(candles)
    signalCoreCache.set(s, core)
  }
  if (name === 'ok') return core !== null
  if (!core) throw new MslRuntimeError(`signal.${name}() needs at least ${SIGNAL_MIN_BARS} closed bars with real timestamps - history is too thin to read`)
  const sig = core.signal
  const rg = core.regime
  const rd = /^(smc|candle|mrc|swing|technical|effort)(Lean|Strength|Ok)$/.exec(name)
  if (rd) {
    const e = sig.evidence.find((x) => x.id === rd[1])
    if (!e) return rd[2] === 'Ok' ? false : 0
    if (rd[2] === 'Ok') return e.ok
    if (rd[2] === 'Strength') return e.ok && e.strength !== null ? e.strength : 0
    return e.ok ? (e.lean === 'call' ? 1 : e.lean === 'put' ? -1 : 0) : 0
  }
  switch (name) {
    case 'action':
      return sig.action
    case 'buy':
      return sig.action === 'buy'
    case 'sell':
      return sig.action === 'sell'
    case 'wait':
      return sig.action === 'wait'
    case 'needle':
      return sig.needle
    case 'raw':
      return sig.rawNeedle
    case 'strength':
      return sig.strength
    case 'regime':
      return sig.regime
    case 'trending':
      return sig.regime === 'trend-up' || sig.regime === 'trend-down'
    case 'ranging':
      return sig.regime === 'ranging'
    case 'noise':
      return sig.regime === 'noise'
    case 'regimeScore':
      return rg ? rg.score : 0
    case 'er':
      return rg ? rg.er : 0
    case 'adx':
      return rg ? rg.adx : 0
    case 'tStat':
      return rg ? rg.tStat : 0
    case 'position':
      return rg ? rg.position : 0.5
    case 'hold':
      return sig.expiry ? sig.expiry.bars : 0
    case 'holdMin':
      return sig.expiry ? sig.expiry.minutes : 0
    case 'calls':
      return sig.readers.call
    case 'puts':
      return sig.readers.put
    case 'flats':
      return sig.readers.flat
    case 'unreadable':
      return sig.readers.unreadable
    default:
      throw new MslRuntimeError(
        `unknown signal method "signal.${name}(...)" - use ok/action/buy/sell/wait/needle/raw/strength/regime/trending/ranging/noise/regimeScore/er/adx/tStat/position/hold/holdMin/calls/puts/flats/unreadable, or <reader>Lean/<reader>Strength/<reader>Ok for reader in ${SIGNAL_READERS.join('/')}`,
      )
  }
}

/** `tech.*` - the Technical Summary panel's PER-INDICATOR votes as MSL
 * primitives. The very same `oscillatorVotes()` / `maVotes()` the panel runs
 * (11 oscillators + the moving-average block), on this evaluation's own closed
 * candles (last 260 bars, as the panel uses), so a script, the panel and a
 * backtest agree bar for bar. Candle-derived only: works in meta_strategy_eval,
 * Meta Trader, Omni Trader AND meta_strategy_backtest. Needs no timestamps.
 * An indicator whose warm-up doesn't fit the history (SMA/EMA 200 on a short
 * window) is EXCLUDED from the counts, never counted as neutral.
 *
 *   ok()                          40+ closed bars (every other method fails the script closed otherwise)
 *   buys()/sells()/neutrals()/counted()      all votes (oscillators + MAs)
 *   oscBuys()/oscSells()/oscNeutrals()/oscCounted()      oscillators only
 *   maBuys()/maSells()/maNeutrals()/maCounted()          moving averages only
 *   buyShare()/sellShare()        buys (or sells) / counted, 0..1 (0 when nothing counted)
 *   oscBuyShare()/oscSellShare()/maBuyShare()/maSellShare()   same per block
 *   score()                       (buys - sells) / counted, -1..+1 (the panel's own score)
 *   allBuy()/allSell()            EVERY counted vote agrees (rare: one neutral breaks it)
 *   oscAllBuy()/oscAllSell()/maAllBuy()/maAllSell()      same per block
 *   <indicator>()                 that one indicator's vote: +1 buy / -1 sell / 0 neutral or n/a
 *   <indicator>Ok()               did it have enough history to vote
 *     indicators: rsi stoch cci adx ao momentum macd stochRsi williams bbp uo
 *                 sma10 sma20 sma30 sma50 sma100 sma200 ema10 ema20 ema30 ema50 ema100 ema200 hma vwma ichimoku
 * (per-indicator methods rather than vote("rsi"): a trailing string arg is parsed as a timeframe.) */
const techCache = new WeakMap<MslSeriesCtx, Map<number, { osc: Record<string, TechVote>; ma: Record<string, TechVote>; oscList: TechVote[]; maList: TechVote[] } | null>>()
function techKey(name: string): string {
  if (/^Stoch RSI/.test(name)) return 'stochRsi'
  if (/^Stoch %K/.test(name)) return 'stoch'
  if (/^RSI/.test(name)) return 'rsi'
  if (/^CCI/.test(name)) return 'cci'
  if (/^ADX/.test(name)) return 'adx'
  if (/^Awesome/.test(name)) return 'ao'
  if (/^Momentum/.test(name)) return 'momentum'
  if (/^MACD/.test(name)) return 'macd'
  if (/^Williams/.test(name)) return 'williams'
  if (/^Bull Bear/.test(name)) return 'bbp'
  if (/^Ultimate/.test(name)) return 'uo'
  const m = /^(SMA|EMA)\((\d+)\)$/.exec(name)
  if (m) return m[1].toLowerCase() + m[2]
  if (/^Hull/.test(name)) return 'hma'
  if (/^VWMA/.test(name)) return 'vwma'
  if (/^Ichimoku/.test(name)) return 'ichimoku'
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}
function techMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  // optional first numeric arg = bars back (0 = latest closed bar, 1 = the bar before it, max 20)
  const back = typeof args[0] === 'number' && Number.isFinite(args[0]) ? Math.max(0, Math.min(20, Math.round(args[0]))) : 0
  const s = requireSeries(ctx, tf)
  let tm = techCache.get(s)
  if (!tm) { tm = new Map(); techCache.set(s, tm) }
  let t = tm.get(back)
  if (t === undefined) {
    if (s.close.length - back < TECH_MIN_BARS) t = null
    else {
      const full = seriesToCandles(s)
      const all = back ? full.slice(0, full.length - back) : full
      const bars = all.length > TECH_BARS_PER_RUNG ? all.slice(all.length - TECH_BARS_PER_RUNG) : all
      const oscList = oscillatorVotes(bars)
      const maList = maVotes(bars)
      const osc: Record<string, TechVote> = {}
      const ma: Record<string, TechVote> = {}
      for (const v of oscList) osc[techKey(v.name)] = v
      for (const v of maList) ma[techKey(v.name)] = v
      t = { osc, ma, oscList, maList }
    }
    tm.set(back, t)
  }
  if (name === 'ok') return t !== null
  if (!t) throw new MslRuntimeError(`tech.${name}() needs at least ${TECH_MIN_BARS} closed bars - history is too thin to read`)
  const cnt = (list: TechVote[]) => {
    const buys = list.filter((v) => v.read === 'buy').length
    const sells = list.filter((v) => v.read === 'sell').length
    const neutrals = list.filter((v) => v.read === 'neutral').length
    return { buys, sells, neutrals, counted: buys + sells + neutrals }
  }
  const blocks: Record<string, TechVote[]> = { '': [...t.oscList, ...t.maList], osc: t.oscList, ma: t.maList }
  const g = /^(osc|ma)?(Buys|Sells|Neutrals|Counted|BuyShare|SellShare|AllBuy|AllSell)$/i.exec(name)
  const gName = /^(osc|ma)?([a-z]+)$/i.exec(name)
  if (g && gName) {
    const blk = (g[1] ?? '').toLowerCase()
    const what = g[2].toLowerCase()
    const c = cnt(blocks[blk])
    switch (what) {
      case 'buys': return c.buys
      case 'sells': return c.sells
      case 'neutrals': return c.neutrals
      case 'counted': return c.counted
      case 'buyshare': return c.counted ? c.buys / c.counted : 0
      case 'sellshare': return c.counted ? c.sells / c.counted : 0
      case 'allbuy': return c.counted > 0 && c.buys === c.counted
      case 'allsell': return c.counted > 0 && c.sells === c.counted
    }
  }
  if (name === 'score') {
    const c = cnt(blocks[''])
    return c.counted ? (c.buys - c.sells) / c.counted : 0
  }
  const ok = /^(.+)Ok$/.exec(name)
  const key = ok ? ok[1] : name
  const v = t.osc[key] ?? t.ma[key]
  if (!v) {
    throw new MslRuntimeError(
      `unknown tech method "tech.${name}(...)" - use ok/buys/sells/neutrals/counted/buyShare/sellShare/score/allBuy/allSell (prefix osc/ma for a block, e.g. oscBuys, maAllBuy), or an indicator: ${[...Object.keys(t.osc), ...Object.keys(t.ma)].join('/')} (+Ok suffix for "had enough history")`,
    )
  }
  if (ok) return v.read !== 'na'
  return v.read === 'buy' ? 1 : v.read === 'sell' ? -1 : 0
}

/** Shared "plain numeric args" reader for the model namespaces below. */
function numArg(args: MslValue[], i: number): number | undefined {
  return args[i] === undefined ? undefined : asNum(args[i])
}

/** `ou.*` - the Kalman / Ornstein-Uhlenbeck mean-reversion model (analytics/kalman.ts) as MSL primitives.
 * Fits the OU process (AR(1) on price) over a rolling window and runs the OU-drift Kalman filter - the same
 * numbers the Quant panel / `kalman-ou` chart overlay show. Candle-derived: works in meta_strategy_eval,
 * Meta Trader, Omni Trader AND meta_strategy_backtest. An optional first numeric arg = fit window (30-240, default 240).
 *   z()           stretch of price from the equilibrium in stationary sigmas (clamped +/-12)
 *   theta()       OU equilibrium (long-run mean)      fair()    Kalman fair-value estimate of the latent level
 *   upper(w?,k?)/lower(w?,k?)  theta +/- k*sigmaEq (k default 2)     sigma()   stationary std (price units)
 *   halfLife()    reversion half-life in BARS (9999 = no reversion)   kappa()/phi()   speed / per-bar persistence
 *   tStat()       significance of the reversion (1-phi)/se; ~2+ is "real"   r2()   AR(1) fit quality
 *   reverting()   the model's own verdict that the pair is significantly mean-reverting right now
 *   dfSignificant()  tStat >= 2.86 - the 5% Dickey-Fuller critical value for an AR(1) fit with a constant. USE THIS for "is the
 *                 reversion statistically real": the app's own reverting() flag uses the looser t >= 1.5 (+ half-life <= 250) and
 *                 passes roughly half of pure random walks, so it is a screen, not a test
 *   stretchedAbove()/stretchedBelow()   |z| >= 1.5 from the equilibrium - z ONLY, it does NOT check reverting (combine it yourself)
 *   signal()      "call" | "put" | "none": a stretch that ALSO passes reverting() (the app's own fade signal; loose gate, see above)
 *   score()       the model's own 0-100 strength for that signal
 *   innovation()  last standardized Kalman innovation (a surprise measure)   ok()   60+ closed bars */
const ouCache = new WeakMap<MslSeriesCtx, Map<number, OUModel | null>>()
function ouMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  const win = name === 'upper' || name === 'lower' ? numArg(args, 0) : numArg(args, 0)
  const w = win === undefined ? 240 : Math.max(30, Math.min(240, Math.round(win)))
  let byWin = ouCache.get(s)
  if (!byWin) ouCache.set(s, (byWin = new Map()))
  let m = byWin.get(w)
  if (m === undefined) {
    m = readOU(seriesToCandles(s), w)
    byWin.set(w, m)
  }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`ou.${name}() needs at least ${MODEL_MIN_BARS} closed bars - history is too thin to fit`)
  switch (name) {
    case 'z': return m.z
    case 'theta': return m.theta
    case 'fair': return m.fair
    case 'sigma': return m.sigmaEq
    case 'upper':
    case 'lower': {
      const k = numArg(args, 1)
      const kk = k !== undefined && k > 0 ? k : 2
      return name === 'upper' ? m.theta + kk * m.sigmaEq : m.theta - kk * m.sigmaEq
    }
    case 'halfLife': return m.halfLife
    case 'kappa': return m.kappa
    case 'phi': return m.phi
    case 'tStat': return m.tStat
    case 'r2': return m.r2
    case 'reverting': return m.meanReverting
    case 'dfSignificant': return m.tStat >= 2.86
    case 'stretchedAbove': return m.state === 'stretched-above'
    case 'stretchedBelow': return m.state === 'stretched-below'
    case 'signal': return m.signal
    case 'score': return m.score
    case 'innovation': return m.innovation
    default:
      throw new MslRuntimeError(`unknown ou method "ou.${name}(...)" - use ok/z/theta/fair/sigma/upper/lower/halfLife/kappa/phi/tStat/r2/reverting/dfSignificant/stretchedAbove/stretchedBelow/signal/score/innovation`)
  }
}

/** `markov.*` - the first-order Markov chain over vol-scaled return states (analytics/quant.ts markovChain).
 * Five states, -2 big_down, -1 down, 0 flat, +1 up, +2 big_up, thresholds = multiples of the pair's own return sigma
 * (so it reads the same on forex and crypto); Laplace-smoothed transition matrix. Candle-derived, backtestable.
 * An optional first numeric arg = lookback in bars (60-1000, default 500).
 *   probUp()/probDown()/probFlat()   next-bar probability of an up / down / flat state given the current state
 *   expectedReturn()   probability-weighted next-bar log return        state()   the current state, -2..+2
 *   next(s)            next-bar probability of state s (-2..+2) from the current state
 *   p(from, to)        transition probability between two states (-2..+2)    stationary(s)   long-run share of state s
 *   trendiness()       0..1 persistence of up/down runs      entropy()   0..1 (1 = next state fully unpredictable)
 *   regime()           "bull" | "bear" | "range" | "chop"     samples()   how many return states the chain was fit on     ok() 60+ bars */
const markovCache = new WeakMap<MslSeriesCtx, Map<number, MarkovModel | null>>()
function markovMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  const takesState = name === 'next' || name === 'stationary' || name === 'p'
  const lbArg = takesState ? undefined : numArg(args, 0)
  const lb = lbArg === undefined ? 500 : Math.max(60, Math.min(1000, Math.round(lbArg)))
  let byLb = markovCache.get(s)
  if (!byLb) markovCache.set(s, (byLb = new Map()))
  let m = byLb.get(lb)
  if (m === undefined) {
    m = readMarkov(seriesToCandles(s), lb)
    byLb.set(lb, m)
  }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`markov.${name}() needs at least ${MODEL_MIN_BARS} closed bars - history is too thin to fit`)
  const st = (i: number): number => {
    const v = asNum(args[i] as MslValue)
    const r = Math.round(v)
    if (!Number.isFinite(r) || r < -2 || r > 2) throw new MslRuntimeError(`markov.${name}(): a state is -2 (big down) .. +2 (big up), got ${v}`)
    return r + 2
  }
  switch (name) {
    case 'probUp': return m.probUp
    case 'probDown': return m.probDown
    case 'probFlat': return m.probFlat
    case 'expectedReturn': return m.expectedReturn
    case 'state': return m.state
    case 'next':
      if (args.length < 1) throw new MslRuntimeError('markov.next(state) needs a state, -2..+2')
      return m.next[st(0)]
    case 'stationary':
      if (args.length < 1) throw new MslRuntimeError('markov.stationary(state) needs a state, -2..+2')
      return m.stationary[st(0)]
    case 'p':
      if (args.length < 2) throw new MslRuntimeError('markov.p(from, to) needs two states, -2..+2')
      return m.matrix[st(0)][st(1)]
    case 'trendiness': return m.trendiness
    case 'entropy': return m.entropy
    case 'regime': return m.regime
    case 'samples': return m.samples
    default:
      throw new MslRuntimeError(`unknown markov method "markov.${name}(...)" - use ok/probUp/probDown/probFlat/expectedReturn/state/next/p/stationary/trendiness/entropy/regime/samples`)
  }
}

/** `stat.*` - return-distribution and mean-reversion statistics (analytics/quant.ts) on closed candles. Backtestable.
 *   hurst()               rescaled-range Hurst exponent 0..1 (<0.5 mean-reverting, ~0.5 random walk, >0.5 trending); needs 101+ bars
 *   autocorr(lag?, n?)    autocorrelation of the last n log returns at lag 1-20 (defaults 1, 120); negative = reverting
 *   varianceRatio(q?, n?) Lo-MacKinlay variance ratio of q-bar vs 1-bar returns (defaults q 4, n 200): <1 reverting, >1 trending
 *   vrZ(q?, n?)           its z-statistic (|z| > 2 is "statistically not a random walk")
 *   regSlope(n?) regR2(n?) regMid(n?) regUpper(n?, k?) regLower(n?, k?)   linear-regression channel over n bars (default 100, k = 2 sigma)
 *   regZ(n?)              price's distance from the regression line in residual sigmas
 *   ewmaVol(n?, lambda?)  EWMA volatility of log returns     garchVol(n?)   GARCH(1,1) volatility (per-bar log-return std)
 *   retMean(n?) retStd(n?) skew(n?) kurt(n?)   moments of the last n log returns (default 120)
 *   ok()                  60+ closed bars (a method needing more fails the script closed with its own message) */
function statMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= MODEL_MIN_BARS
  if (!STAT_NAMES.includes(name)) {
    throw new MslRuntimeError(`unknown stat method "stat.${name}(...)" - use ok/${STAT_NAMES.join('/')}`)
  }
  if (s.close.length < MODEL_MIN_BARS) throw new MslRuntimeError(`stat.${name}() needs at least ${MODEL_MIN_BARS} closed bars - history is too thin`)
  const a: { n?: number; lag?: number; q?: number; k?: number; lambda?: number } = {}
  switch (name) {
    case 'autocorr': a.lag = numArg(args, 0); a.n = numArg(args, 1); break
    case 'varianceRatio':
    case 'vrZ': a.q = numArg(args, 0); a.n = numArg(args, 1); break
    case 'regUpper':
    case 'regLower': a.n = numArg(args, 0); a.k = numArg(args, 1); break
    case 'ewmaVol': a.n = numArg(args, 0); a.lambda = numArg(args, 1); break
    default: a.n = numArg(args, 0)
  }
  const v = statValue(name, s.close, a)
  if (v === null) {
    throw new MslRuntimeError(
      name === 'hurst' ? `stat.hurst() needs at least ${HURST_MIN_BARS} closed bars` : `stat.${name}() has too little history for the requested window - widen the history or shrink the window`,
    )
  }
  return v
}

/** `cm.*` - Candle Math (analytics/candlemath.ts): blend consecutive candles into one master candle and read it.
 * Blend rule: open of the first bar, highest high, lowest low, close of the last bar, summed volume. Candle-derived, backtestable.
 *   blend(n, end?)        the blended bar of the n closed bars ending at `end` (-1 = latest, the default) - a bar value, so
 *                         cm.blend(3).body / .range / .upperWick / .lowerWick / .o .h .l .c .v all work like ohlc()
 *   has(name, n)          does the blended n-bar candle form this pattern (any name from the 74-pattern catalog, case-insensitive)
 *   revealed(name, n)     ...AND the raw, unblended bars inside the group did NOT show it (the blend revealed it)
 *   count(n) / newCount(n)   patterns on the blended candle / how many of them were revealed by blending
 *   bullish(n) / bearish(n)  how many of the blended candle's patterns are bullish / bearish
 *   dir(n)                +1 / -1 / 0: reliability-weighted bullish-vs-bearish net of the blended candle's patterns
 *   smart() / smartDir()  size (2-4) / direction of the pattern-confirmed blend group ending on the latest bar (0 when none)
 *   ok()                  30+ closed bars
 * (n is required where shown: a lone trailing string would be read as a timeframe.) Pattern reads use the 20 bars before
 * the group as context, like the Candle Math panel. */
function cmMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= CM_MIN_BARS
  if (s.close.length < CM_MIN_BARS) throw new MslRuntimeError(`cm.${name}() needs at least ${CM_MIN_BARS} closed bars - history is too thin`)
  const candles = seriesToCandles(s)
  const needN = (i: number): number => {
    if (args[i] === undefined) throw new MslRuntimeError(`cm.${name}() needs the group size n (number of bars to blend, 1-50)`)
    return asNum(args[i])
  }
  const read = (n: number, endArg?: number) => {
    const end = endArg === undefined ? candles.length - 1 : candles.length + Math.trunc(endArg)
    const r = cmRead(candles, n, end)
    if (!r) throw new MslRuntimeError(`cm.${name}(): blending ${n} bar(s) ending at ${endArg ?? -1} runs past the available ${candles.length}-bar history`)
    return r
  }
  switch (name) {
    case 'blend': {
      const n = needN(0)
      const r = read(n, numArg(args, 1))
      const b = r.blended
      const hi = Math.max(b.open, b.close)
      const lo = Math.min(b.open, b.close)
      return { __mslBar: true, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume ?? 0, body: Math.abs(b.close - b.open), range: b.high - b.low, upperWick: b.high - hi, lowerWick: lo - b.low } as MslBarValue
    }
    case 'has':
    case 'revealed': {
      if (typeof args[0] !== 'string') throw new MslRuntimeError(`cm.${name}("pattern name", n) - first argument is the pattern name in quotes`)
      const r = read(needN(1))
      return name === 'has' ? cmHas(r, args[0]) : cmRevealedHas(r, args[0])
    }
    case 'count': return read(needN(0)).hits.length
    case 'newCount': return read(needN(0)).revealed.length
    case 'bullish': return read(needN(0)).hits.filter((h) => h.direction === 'bullish').length
    case 'bearish': return read(needN(0)).hits.filter((h) => h.direction === 'bearish').length
    case 'dir': return cmDir(read(needN(0)))
    case 'smart': return cmSmart(candles)?.size ?? 0
    case 'smartDir': return cmSmart(candles)?.dir ?? 0
    default:
      throw new MslRuntimeError(`unknown cm method "cm.${name}(...)" - use ok/blend/has/revealed/count/newCount/bullish/bearish/dir/smart/smartDir`)
  }
}

/** `pp.*` - Bull/Bear Power + footprint-proxy NEXT-CANDLE PROBABILITY (analytics/powerprob.ts). The latest closed bar is put in a bucket (Elder
 * Ray net power in 5 levels x a candle-volume footprint proxy in 3 levels) and the probability is the up-rate of EARLIER bars in the same bucket
 * whose next candle already closed, over the last 1500 bars (no look-ahead), shrunk as (ups+1)/(n+2). "Up" = the next close above this close.
 * Candle-derived, so it works in meta_strategy_eval, the traders AND meta_strategy_backtest. The footprint is a PROXY (volume x where the bar closed
 * in its range), not real order flow; with flat/zero volume (OTC) it is unavailable and the read falls back to power alone - gate on pp.volumeOk().
 *   ok() 80+ bars   volumeOk() footprint proxy usable   n() earlier bars in the same bucket (check it: a probability on n < 30 means little)
 *   pUp() / pDown() probability the next candle closes up / down   lowUp() / lowDown() Wilson 95% lower bound of each   base() unconditional up-rate
 *   side() "call" | "put" | "none"   net() / bull() / bear() Bull/Bear Power in ATR units   delta() footprint-proxy delta (NaN without volume)   bucket() "power/foot"
 * A past frequency, not a forecast; 70% on a 1-bar binary is rare - expect few fires. */
const ppCache = new WeakMap<MslSeriesCtx, PowerProbRead>()
/** `ai.*` - the AI desk (analytics/mslai.ts): a language-model OPINION on a numeric snapshot, riding on the kernel's Copilot LLM config. LIVE-ONLY and
 * non-blocking: the first call of a bar starts the request, every method fails closed ("pending") until the verdict is cached; never available in backtests. */
function aiMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  if (inMslBacktest()) throw new MslRuntimeError(`ai.${name}() is live-only: a model reply is not replayable, so it never runs in a backtest`)
  const s = requireSeries(ctx, tf)
  if (s.close.length < 60) throw new MslRuntimeError(`ai.${name}() needs at least 60 closed bars`)
  const st = aiReadingFor(candlesWithTime(s))
  if (name === 'ready') return st.state === 'ready'
  if (st.state === 'off') throw new MslRuntimeError(`ai.${name}() - ${st.error}`)
  if (st.state === 'pending') throw new MslRuntimeError(`ai.${name}() - AI verdict pending (requested, not back yet)`)
  if (st.state === 'error' || !st.reading) throw new MslRuntimeError(`ai.${name}() - AI request failed: ${st.error ?? 'unknown'}`)
  const rd = st.reading
  switch (name) {
    case 'side': return rd.side
    case 'conf': return rd.confidence
    case 'risk': return rd.risk
    case 'regime': return rd.regime
    case 'reason': return rd.reason
    case 'veto': return rd.side === 'none' || rd.risk === 'high'
    default: throw new MslRuntimeError(`unknown ai method "ai.${name}(...)" - use ready/side/conf/risk/regime/reason/veto`)
  }
}

const msnrCache = new WeakMap<MslSeriesCtx, MsnrRead>()
/** `msnr.*` - Malaysian SNR levels read off the CLOSING-price line (analytics/msnr.ts): A-levels (close peaks = resistance), V-levels (close valleys = support), FRESH until a later bar closes beyond them,
 * and the rejection of a fresh level by the latest closed bar. Candle-derived, backtestable. */
function msnrMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= MSNR_MIN_BARS
  if (s.close.length < MSNR_MIN_BARS) throw new MslRuntimeError(`msnr.${name}() needs at least ${MSNR_MIN_BARS} closed bars - history is too thin`)
  let r = msnrCache.get(s)
  if (!r) msnrCache.set(s, (r = readMsnr(candlesWithTime(s))))
  if (!r.ok) throw new MslRuntimeError(`msnr.${name}() - not enough usable bars (flat ATR)`)
  switch (name) {
    case 'resistance': return r.resistance
    case 'support': return r.support
    case 'resDist': return Number.isFinite(r.resDist) ? r.resDist : 99
    case 'supDist': return Number.isFinite(r.supDist) ? r.supDist : 99
    case 'rejected': return r.rejected
    case 'rejLevel': return r.rejLevel
    case 'rejAge': return r.rejAge
    case 'rejTests': return r.rejTests
    case 'virgin': return r.rejected !== 0 && r.rejTests === 0
    case 'levels': return r.levels.length
    default: throw new MslRuntimeError(`unknown msnr method "msnr.${name}(...)" - use ok/resistance/support/resDist/supDist/rejected/rejLevel/rejAge/rejTests/virgin/levels`)
  }
}

/** `crt.*` - Candle Range Theory (analytics/msnr.ts readCrt): candle 1 (or the last n bars, optional first numeric argument 1-10) sets a range, the latest closed bar swept one side and closed back inside. */
function crtMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= 25
  if (s.close.length < 25) throw new MslRuntimeError(`crt.${name}() needs at least 25 closed bars - history is too thin`)
  const r = readCrt(candlesWithTime(s), args.length ? asNum(args[0]) : 1)
  if (!r.ok) throw new MslRuntimeError(`crt.${name}() - not enough usable bars (flat ATR)`)
  switch (name) {
    case 'dir': return r.dir
    case 'bullish': return r.dir === 1
    case 'bearish': return r.dir === -1
    case 'rangeHigh': return r.rangeHigh
    case 'rangeLow': return r.rangeLow
    case 'mid': return r.mid
    case 'target': return r.target
    case 'depth': return r.depth
    case 'strong': return r.strong
    default: throw new MslRuntimeError(`unknown crt method "crt.${name}(...)" - use ok/dir/bullish/bearish/rangeHigh/rangeLow/mid/target/depth/strong (optional range size n first)`)
  }
}

const snrCache = new WeakMap<MslSeriesCtx, Map<string, ReturnType<typeof readSnr>>>()
const fibsCache = new WeakMap<MslSeriesCtx, Map<string, ReturnType<typeof readFibs>>>()
function fastBase(ctx: EvalEnv, fastTf: string | undefined, who: string): { base: MslSeriesCtx; fast: MslSeriesCtx; key: string } {
  const key = fastTf ?? '5s'
  const base = requireSeries(ctx, undefined)
  const fast = requireSeries(ctx, key)
  if (fast.close.length < FASTLEVELS_MIN_FAST) throw new MslRuntimeError(`${who} needs at least ${FASTLEVELS_MIN_FAST} closed ${key} bars - the fast chart is too thin`)
  if (base.close.length < 30) throw new MslRuntimeError(`${who} needs at least 30 closed bars on the trading chart`)
  return { base, fast, key }
}
/** `snr.*` - MANY support/resistance levels mapped on a fast chart (default "5s", override with a trailing string) and read against the TRADING chart's latest closed bar. Distances are in trading-chart ATR. */
function snrMethod(name: string, args: MslValue[], ctx: EvalEnv, fastTf: string | undefined): MslValue {
  if (name === 'ok') { try { fastBase(ctx, fastTf, 'snr.ok()'); return true } catch { return false } }
  const { base, fast, key } = fastBase(ctx, fastTf, `snr.${name}()`)
  let m = snrCache.get(base); if (!m) snrCache.set(base, (m = new Map()))
  let r = m.get(key)
  if (!r) m.set(key, (r = readSnr(candlesWithTime(fast), candlesWithTime(base))))
  if (!r.ok) throw new MslRuntimeError(`snr.${name}() - not enough usable bars (flat ATR)`)
  const L = r.map.levels, a = r.map.atr1m, px = r.map.price
  const nth = (side: 'support' | 'resistance', k: number) => L.filter((l) => l.side === side).sort((x, y) => Math.abs(x.price - px) - Math.abs(y.price - px))[Math.max(0, Math.floor(k) - 1)]
  const k = args.length ? asNum(args[0]) : 1
  switch (name) {
    case 'count': return L.length
    case 'supports': return L.filter((l) => l.side === 'support').length
    case 'resistances': return L.filter((l) => l.side === 'resistance').length
    case 'support': return nth('support', k)?.price ?? 0
    case 'resistance': return nth('resistance', k)?.price ?? 0
    case 'supDist': { const l = nth('support', k); return l ? (px - l.price) / a : 99 }
    case 'resDist': { const l = nth('resistance', k); return l ? (l.price - px) / a : 99 }
    case 'supTouches': return nth('support', k)?.touches ?? 0
    case 'resTouches': return nth('resistance', k)?.touches ?? 0
    case 'atLevel': return r.atLevel !== null
    case 'atTouches': return r.atLevel?.touches ?? 0
    case 'atStrength': return r.atLevel?.strength ?? 0
    case 'rejected': return r.rejected
    case 'rejLevel': return r.rejLevel
    case 'rejTouches': return r.rejTouches
    case 'within': { const d = args.length ? asNum(args[0]) : 0.5; return L.filter((l) => Math.abs(l.price - px) <= d * a).length }
    default: throw new MslRuntimeError(`unknown snr method "snr.${name}(...)" - use ok/count/supports/resistances/support(n)/resistance(n)/supDist(n)/resDist(n)/supTouches(n)/resTouches(n)/atLevel/atTouches/atStrength/rejected/rejLevel/rejTouches/within(atr)`)
  }
}
/** `fibs.*` - Fibonacci retracements from the last 8 INTACT zig-zag legs of the fast chart, stacked into confluence, read against the trading chart. */
function fibsMethod(name: string, args: MslValue[], ctx: EvalEnv, fastTf: string | undefined): MslValue {
  if (name === 'ok') { try { fastBase(ctx, fastTf, 'fibs.ok()'); return true } catch { return false } }
  const { base, fast, key } = fastBase(ctx, fastTf, `fibs.${name}()`)
  let m = fibsCache.get(base); if (!m) fibsCache.set(base, (m = new Map()))
  let r = m.get(key)
  if (!r) m.set(key, (r = readFibs(candlesWithTime(fast), candlesWithTime(base))))
  if (!r.ok) throw new MslRuntimeError(`fibs.${name}() - not enough usable bars (flat ATR)`)
  const L = r.map.levels, a = r.map.atr1m, px = r.map.price
  switch (name) {
    case 'legs': return r.map.legs.length
    case 'count': return L.length
    case 'confluence': return L.reduce((mx, l) => (Math.abs(l.price - px) <= (args.length ? asNum(args[0]) : 0.3) * a ? Math.max(mx, l.confluence) : mx), 0)
    case 'at': return r.atCount
    case 'supportAt': return r.supportAt
    case 'resistAt': return r.resistAt
    case 'rejected': return r.rejected
    case 'rejRatio': return r.rejRatio
    case 'nearest': { let b = 99; for (const l of L) b = Math.min(b, Math.abs(l.price - px) / a); return b }
    default: throw new MslRuntimeError(`unknown fibs method "fibs.${name}(...)" - use ok/legs/count/confluence(atr)/at/supportAt/resistAt/rejected/rejRatio/nearest`)
  }
}

const zoneCache = new WeakMap<MslSeriesCtx, Map<string, ReturnType<typeof readZones>>>()
/** `zone.*` - SUPPLY / DEMAND zones (base + impulse) found on a fast chart (default "5s", trailing string overrides) and read against the trading chart (1m or above). */
function zoneMethod(name: string, args: MslValue[], ctx: EvalEnv, fastTf: string | undefined): MslValue {
  if (name === 'ok') { try { fastBase(ctx, fastTf, 'zone.ok()'); return true } catch { return false } }
  const { base, fast, key } = fastBase(ctx, fastTf, `zone.${name}()`)
  let m = zoneCache.get(base); if (!m) zoneCache.set(base, (m = new Map()))
  let r = m.get(key)
  if (!r) m.set(key, (r = readZones(candlesWithTime(fast), candlesWithTime(base))))
  if (!r.ok) throw new MslRuntimeError(`zone.${name}() - not enough usable bars (flat ATR)`)
  const Z = r.map.zones, a = r.map.atr1m, px = r.map.price
  const nth = (kind: 'demand' | 'supply', k: number) => Z.filter((z) => z.kind === kind).sort((x, y) => Math.abs((x.top + x.bottom) / 2 - px) - Math.abs((y.top + y.bottom) / 2 - px))[Math.max(0, Math.floor(k) - 1)]
  const k = args.length ? asNum(args[0]) : 1
  switch (name) {
    case 'count': return Z.length
    case 'demandCount': return Z.filter((z) => z.kind === 'demand').length
    case 'supplyCount': return Z.filter((z) => z.kind === 'supply').length
    case 'demandTop': return nth('demand', k)?.top ?? 0
    case 'demandBottom': return nth('demand', k)?.bottom ?? 0
    case 'supplyTop': return nth('supply', k)?.top ?? 0
    case 'supplyBottom': return nth('supply', k)?.bottom ?? 0
    case 'demandDist': { const z = nth('demand', k); return z ? Math.max(0, px - z.top) / a : 99 }
    case 'supplyDist': { const z = nth('supply', k); return z ? Math.max(0, z.bottom - px) / a : 99 }
    case 'inDemand': return r.inDemand
    case 'inSupply': return r.inSupply
    case 'rejected': return r.rejected
    case 'fresh': return r.zone ? r.zone.tests === 0 : false
    case 'tests': return r.zone?.tests ?? 0
    case 'strength': return r.zone?.strength ?? 0
    case 'age': return r.zone?.age ?? 0
    case 'top': return r.zone?.top ?? 0
    case 'bottom': return r.zone?.bottom ?? 0
    default: throw new MslRuntimeError(`unknown zone method "zone.${name}(...)" - use ok/count/demandCount/supplyCount/demandTop(n)/demandBottom(n)/supplyTop(n)/supplyBottom(n)/demandDist(n)/supplyDist(n)/inDemand/inSupply/rejected/fresh/tests/strength/age/top/bottom`)
  }
}

const trendCache = new WeakMap<MslSeriesCtx, Map<string, ReturnType<typeof readTrend>>>()
/** `trend.*` - TRENDLINES fitted through fast-chart pivots (default "5s", trailing string overrides) and read on the trading chart: one support line (through pivot lows, never closed under) and one resistance line (pivot highs). */
function trendMethod(name: string, args: MslValue[], ctx: EvalEnv, fastTf: string | undefined): MslValue {
  void args
  if (name === 'ok') { try { fastBase(ctx, fastTf, 'trend.ok()'); return true } catch { return false } }
  const { base, fast, key } = fastBase(ctx, fastTf, `trend.${name}()`)
  let m = trendCache.get(base); if (!m) trendCache.set(base, (m = new Map()))
  let r = m.get(key)
  if (!r) m.set(key, (r = readTrend(candlesWithTime(fast), candlesWithTime(base))))
  if (!r.ok) throw new MslRuntimeError(`trend.${name}() - not enough usable bars (flat ATR)`)
  const a = r.map.atr1m, px = r.map.price, S = r.map.support, R = r.map.resistance
  const per = (l: typeof S) => (l ? (l.slope * r.map.baseSec) / a : 0)
  switch (name) {
    case 'hasSupport': return S !== null
    case 'hasResistance': return R !== null
    case 'support': return S ? r.supVal : 0
    case 'resistance': return R ? r.resVal : 0
    case 'supDist': return S ? (px - r.supVal) / a : 99
    case 'resDist': return R ? (r.resVal - px) / a : 99
    case 'supSlope': return per(S)
    case 'resSlope': return per(R)
    case 'supTouches': return S?.touches ?? 0
    case 'resTouches': return R?.touches ?? 0
    case 'rising': return S !== null && S.slope > 0 && (R === null || R.slope > 0)
    case 'falling': return R !== null && R.slope < 0 && (S === null || S.slope < 0)
    case 'channel': return S !== null && R !== null && px >= r.supVal && px <= r.resVal
    case 'rejected': return r.rejected
    case 'broken': return r.broken
    default: throw new MslRuntimeError(`unknown trend method "trend.${name}(...)" - use ok/hasSupport/hasResistance/support/resistance/supDist/resDist/supSlope/resSlope/supTouches/resTouches/rising/falling/channel/rejected/broken`)
  }
}

const pbCache = new WeakMap<MslSeriesCtx, PullbackRead>()
/** `pb.*` - pullback detector of ANY kind (analytics/pullback.ts): the latest swing leg against the previous impulse, its depth, kind (shallow/normal/deep/failed), and whether it landed on the EMA20/50, the 38.2-78.6 fib band, a retest of the broken level, or is a quiet flag; plus whether the trend has resumed. Candle-derived, backtestable; trailing string = higher timeframe. */
function pbMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= PB_MIN_BARS
  if (s.close.length < PB_MIN_BARS) throw new MslRuntimeError(`pb.${name}() needs at least ${PB_MIN_BARS} closed bars - history is too thin`)
  let r = pbCache.get(s)
  if (!r) pbCache.set(s, (r = readPullback(candlesWithTime(s))))
  if (!r.ok) throw new MslRuntimeError(`pb.${name}() - not enough usable bars (flat ATR)`)
  switch (name) {
    case 'active': return r.state === 'pullback'
    case 'impulsing': return r.state === 'impulse'
    case 'side': return r.state === 'pullback' ? r.side : 0
    case 'trend': return r.side
    case 'depth': return r.depth
    case 'legAtr': return r.legAtr
    case 'bars': return r.bars
    case 'counter': return r.counter
    case 'kind': return r.kind
    case 'shallow': return r.kind === 'shallow'
    case 'normal': return r.kind === 'normal'
    case 'deep': return r.kind === 'deep'
    case 'failed': return r.kind === 'failed'
    case 'ema': return r.ema
    case 'fib': return r.fib
    case 'retest': return r.retest
    case 'flag': return r.flag
    case 'resumed': return r.resumed
    case 'ready': return r.ready
    case 'aligned': return r.aligned
    case 'types': return r.types
    default: throw new MslRuntimeError(`unknown pb method "pb.${name}(...)" - use ok/active/impulsing/side/trend/depth/legAtr/bars/counter/kind/shallow/normal/deep/failed/ema/fib/retest/flag/resumed/ready/aligned/types`)
  }
}

/** `timing.*` - MSL's sense of time (analytics/timing.ts): `timing.hold(name, cond, dir, seconds, minAtr, abortAtr)` is a confirmation window (arm on cond, watch price for N seconds, fire once if it moved with dir, abort if it went against it / went nowhere / the analysis disappeared); `state/waited/left/move/why(name)` read it; `barAge/barLeft/second/minute/hour/dow()` are clock reads. hold is LIVE-ONLY, the clock reads replay in a backtest. */
function evalNowMs(ctx: EvalEnv): number {
  return ctx.liveNowMs ?? (inMslBacktest() && ctx.series?.time?.length ? (ctx.series.time[ctx.series.time.length - 1] + barSpacingSec(ctx.series)) * 1000 : brokerNowMs())
}
function timingMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const nowMs = evalNowMs(ctx)
  const nameArg = (): string => { if (typeof args[0] !== 'string') throw new MslRuntimeError(`timing.${name}() needs the timer's name as a quoted string first`); return args[0] }
  // schedule hooks for sage / limit: the LAST argument names a timing.schedule(...) defined on an earlier line
  const schedHooks = (idx: number, who: string): { gate?: () => string; onFire?: () => void } => {
    const nm = args[idx]
    if (nm === undefined || nm === '' || nm === 0) return {}
    if (typeof nm !== 'string') throw new MslRuntimeError(`timing.${who}(): the schedule argument must be the quoted name of a timing.schedule(...)`)
    const sk = lookupSchedule(ctx.stateKeyPrefix as string, nm)
    if (!sk) throw new MslRuntimeError(`timing.${who}(): schedule "${nm}" is not defined - put let ok = timing.schedule("${nm}", "13:00-16:00", 1, 8, 2) on a line BEFORE it`)
    return { gate: () => scheduleBlock(sk, nowMs), onFire: () => recordScheduleTrade(sk, nowMs) }
  }
  const schedKeyOf = (): string | undefined => (ctx.stateKeyPrefix === undefined ? undefined : lookupSchedule(ctx.stateKeyPrefix, nameArg()))
  const key = () => {
    if (ctx.stateKeyPrefix === undefined) throw new MslRuntimeError(`timing.${name}() needs a script scope to keep its timer in (not available in this evaluation context)`)
    return holdKey(ctx.stateKeyPrefix, nameArg())
  }
  switch (name) {
    case 'hold': {
      if (inMslBacktest() && !inReplay()) throw new MslRuntimeError('timing.hold() is live-only in the candle backtester (1m bars cannot say what price did in the seconds after the signal) - use the replay tester (/msl_replay) on 5s data')
      if (args.length < 4) throw new MslRuntimeError('timing.hold(name, cond, dir, seconds [, minAtr [, abortAtr]]) needs at least 4 arguments')
      const d = typeof args[2] === 'string' ? (args[2] === 'call' ? 1 : args[2] === 'put' ? -1 : 0) : Math.sign(asNum(args[2]))
      if (d === 0) throw new MslRuntimeError('timing.hold(): dir must be +1/-1 (or "call"/"put")')
      const seconds = asNum(args[3])
      if (!(seconds > 0 && seconds <= 3600)) throw new MslRuntimeError('timing.hold(): seconds must be between 0 and 3600')
      if (replayBypassOn()) return stepBypass(key(), truthy(args[1])) ? 1 : 0
      const s = requireSeries(ctx, undefined)
      const a14 = atrInd(s.high, s.low, s.close, 14)
      const atrv = a14[a14.length - 1]
      if (!Number.isFinite(atrv) || atrv <= 0) throw new MslRuntimeError('timing.hold(): ATR unavailable (history too thin or flat)')
      const lp = livePrice(ctx, s, nowMs)
      const price = lp.price
      const r = stepHold({ key: key(), cond: truthy(args[1]), dir: d, seconds, minAtr: args[4] !== undefined ? asNum(args[4]) : 0.05, abortAtr: args[5] !== undefined ? asNum(args[5]) : 0.3, nowMs, price, atr: atrv })
      // say what the timer is doing in the evaluation trace (the card's last-signal line) - a silent hold was impossible to diagnose
      if (ctx.trace && (r.rec.state !== 'idle' || truthy(args[1]))) ctx.trace.push(`hold "${nameArg()}": ${r.rec.state}${r.rec.why ? ' - ' + r.rec.why : ''} (price ${Number.isFinite(price) ? price : 'n/a'} from ${lp.src}${lp.src === 'bar' || lp.src === 'tick-old' ? ' - NOT a live price, the hold cannot confirm on it' : ''})`)
      return r.fire ? 1 : 0
    }
    case 'sage': {
      if (inMslBacktest() && !inReplay()) throw new MslRuntimeError('timing.sage() is live-only in the candle backtester (1m bars cannot show the path after the signal) - use the replay tester (/msl_replay) on 5s data')
      if (args.length < 4) throw new MslRuntimeError('timing.sage(name, cond, dir, seconds [, dipAtr [, abortAtr [, valid [, straight [, horizonSec [, goAtr [, recoverFrac [, retouch [, retouchAtr [, schedule]]]]]]]]]]) needs at least 4 arguments')
      const d = typeof args[2] === 'string' ? (args[2] === 'call' ? 1 : args[2] === 'put' ? -1 : 0) : Math.sign(asNum(args[2]))
      if (d === 0) throw new MslRuntimeError('timing.sage(): dir must be +1/-1 (or "call"/"put")')
      const seconds = asNum(args[3])
      if (!(seconds > 0 && seconds <= 3600)) throw new MslRuntimeError('timing.sage(): seconds must be between 0 and 3600')
      if (replayBypassOn()) return stepBypass(key(), truthy(args[1])) ? 1 : 0
      const s = requireSeries(ctx, undefined)
      const a14 = atrInd(s.high, s.low, s.close, 14)
      const atrv = a14[a14.length - 1]
      if (!Number.isFinite(atrv) || atrv <= 0) throw new MslRuntimeError('timing.sage(): ATR unavailable (history too thin or flat)')
      const lp = livePrice(ctx, s, nowMs)
      const num = (v: MslValue | undefined, def: number): number => (v === undefined ? def : asNum(v))
      const r = stepSage({ key: sageKey(ctx.stateKeyPrefix as string, nameArg()), cond: truthy(args[1]), valid: args[6] === undefined ? true : truthy(args[6]), dir: d, seconds,
        dipAtr: num(args[4], 0.15), abortAtr: num(args[5], 0.5), straightTake: args[7] === undefined || args[7] !== 'skip', horizonSec: num(args[8], 60), goAtr: num(args[9], 0.1), recoverFrac: num(args[10], 0.4), retouch: args[11] === undefined ? true : truthy(args[11]), retouchAtr: num(args[12], 0.02), ...schedHooks(13, 'sage'),
        nowMs, price: lp.price, atr: atrv })
      if (ctx.trace && (r.rec.state !== 'idle' || truthy(args[1]))) ctx.trace.push(`sage "${nameArg()}": ${r.rec.state}${r.rec.why ? ' - ' + r.rec.why : ''} (move ${r.rec.move.toFixed(2)} ATR, worst ${(-r.rec.mae).toFixed(2)})`)
      return r.fire ? 1 : 0
    }
    case 'schedule': {
      // timing.schedule(name, window [, tz [, perDay [, perHour [, minGapMin [, days [, scope]]]]]]) - see analytics/schedule.ts. Returns 1 while a NEW trade is allowed (window open and budget left).
      if (ctx.stateKeyPrefix === undefined) throw new MslRuntimeError('timing.schedule() needs a running strategy (it keeps the trade count) - it has no state in this context')
      if (args.length < 2) throw new MslRuntimeError('timing.schedule(name, window [, tz [, perDay [, perHour [, minGapMin [, days [, scope]]]]]]) needs at least a name and a window')
      const nn = (v: MslValue | undefined): number | undefined => (v === undefined || v === '' ? undefined : asNum(v))
      let cfg
      try { cfg = schedBuild({ window: args[1], tz: args[2], perDay: nn(args[3]), perHour: nn(args[4]), minGapMin: nn(args[5]), days: args[6] }) } catch (e) { throw new MslRuntimeError((e as Error).message) }
      const sk = schedKey(ctx.stateKeyPrefix, nameArg(), args[7] === 'pair' ? 'pair' : 'script')
      setSchedule(sk, cfg); registerSchedule(ctx.stateKeyPrefix, nameArg(), sk)
      return scheduleBlock(sk, nowMs) === ''
    }
    case 'scheduleOpen': { const k = schedKeyOf(); return k ? scheduleBlock(k, nowMs) === '' : true }
    case 'scheduleWhy': { const k = schedKeyOf(); return k ? scheduleBlock(k, nowMs).replace('schedule: ', '') : '' }
    case 'scheduleText': { const k = schedKeyOf(); return k ? scheduleText(k, nowMs) : 'schedule not defined yet' }
    case 'scheduleToday': { const k = schedKeyOf(); return k ? scheduleTradesToday(k, nowMs) : 0 }
    case 'scheduleHour': { const k = schedKeyOf(); return k ? scheduleTradesThisHour(k, nowMs) : 0 }
    case 'limit': {
      // timing.limit(name, cond, dir, seconds [, where = "auto" [, mode = "reject" [, maxAtr = 1.5 [, breakAtr = 0.25 [, reactAtr = 0.1 [, runAtr = 0.8 [, horizonSec = 60 [, valid = true]]]]]]]])
      // A LIMIT ORDER for options (which have none): rests at a smart level (SMC zone / supply-demand / SR / MSNR, or an explicit price) and returns 1 on the ONE evaluation to ENTER.
      if (inMslBacktest() && !inReplay()) throw new MslRuntimeError('timing.limit() is live-only in the candle backtester (1m bars cannot show the path to the level) - use the replay tester (/msl_replay) on 5s data')
      if (args.length < 4) throw new MslRuntimeError('timing.limit(name, cond, dir, seconds [, where [, mode [, maxAtr [, breakAtr [, reactAtr [, runAtr [, horizonSec [, valid]]]]]]]]) needs at least 4 arguments')
      const d = typeof args[2] === 'string' ? (args[2] === 'call' ? 1 : args[2] === 'put' ? -1 : 0) : Math.sign(asNum(args[2]))
      if (d === 0) throw new MslRuntimeError('timing.limit(): dir must be +1/-1 (or "call"/"put")')
      const seconds = asNum(args[3])
      if (!(seconds > 0 && seconds <= 3600)) throw new MslRuntimeError('timing.limit(): seconds must be between 0 and 3600')
      if (replayBypassOn()) return stepBypass(key(), truthy(args[1])) ? 1 : 0
      const s = requireSeries(ctx, undefined)
      const a14 = atrInd(s.high, s.low, s.close, 14)
      const atrv = a14[a14.length - 1]
      if (!Number.isFinite(atrv) || atrv <= 0) throw new MslRuntimeError('timing.limit(): ATR unavailable (history too thin or flat)')
      const lp = livePrice(ctx, s, nowMs)
      const num = (v: MslValue | undefined, def: number): number => (v === undefined ? def : asNum(v))
      const whereArg = args[4] === undefined ? 'auto' : typeof args[4] === 'string' ? String(args[4]) : asNum(args[4])
      const modeArg: LimitMode = args[5] === 'touch' ? 'touch' : 'reject'
      const lr = stepLimit({ key: limitKey(ctx.stateKeyPrefix as string, nameArg()), cond: truthy(args[1]), valid: args[11] === undefined ? true : truthy(args[11]), dir: d, seconds, mode: modeArg, where: whereArg,
        maxAtr: num(args[6], 1.5), breakAtr: num(args[7], 0.25), reactAtr: num(args[8], 0.1), runAtr: num(args[9], 0.8), horizonSec: num(args[10], 60), ...schedHooks(12, 'limit'), nowMs, price: lp.price, atr: atrv,
        book: () => { const n0 = s.close.length, from = Math.max(0, n0 - 300); const cs = []; for (let q = from; q < n0; q++) cs.push({ time: s.time?.[q] ?? q * 60, open: s.open[q], high: s.high[q], low: s.low[q], close: s.close[q], volume: s.volume[q] ?? 0 }); return buildLevelBook(cs, d, lp.price, atrv) } })
      if (ctx.trace && (lr.rec.state !== 'idle' || truthy(args[1]))) ctx.trace.push(`limit "${nameArg()}": ${lr.rec.state}${lr.rec.why ? ' - ' + lr.rec.why : ''}${lr.rec.level ? ` [${lr.rec.level.kind} ${lr.rec.level.edge.toFixed(5)}]` : ''}`)
      return lr.fire ? 1 : 0
    }
    case 'limitState': { if (ctx.stateKeyPrefix === undefined) return 'idle'; return limitRec(limitKey(ctx.stateKeyPrefix, nameArg()))?.state ?? 'idle' }
    case 'limitWhy': { if (ctx.stateKeyPrefix === undefined) return ''; return limitRec(limitKey(ctx.stateKeyPrefix, nameArg()))?.why ?? '' }
    case 'limitKind': { if (ctx.stateKeyPrefix === undefined) return ''; return limitRec(limitKey(ctx.stateKeyPrefix, nameArg()))?.level?.kind ?? '' }
    case 'limitLevel': { if (ctx.stateKeyPrefix === undefined) return NaN; return limitRec(limitKey(ctx.stateKeyPrefix, nameArg()))?.level?.edge ?? NaN }
    case 'limitClass': { if (ctx.stateKeyPrefix === undefined) return ''; return limitRec(limitKey(ctx.stateKeyPrefix, nameArg()))?.cls ?? '' }
    case 'limitText': { if (ctx.stateKeyPrefix === undefined) return ''; return limitText(limitKey(ctx.stateKeyPrefix, nameArg())) }
    case 'sageState': { if (ctx.stateKeyPrefix === undefined) return 'idle'; return sageRec(sageKey(ctx.stateKeyPrefix, nameArg()))?.state ?? 'idle' }
    case 'sageWhy': { if (ctx.stateKeyPrefix === undefined) return ''; return sageRec(sageKey(ctx.stateKeyPrefix, nameArg()))?.why ?? '' }
    case 'sageClass': { if (ctx.stateKeyPrefix === undefined) return ''; return sageRec(sageKey(ctx.stateKeyPrefix, nameArg()))?.cls ?? '' }
    case 'sageDip': { if (ctx.stateKeyPrefix === undefined) return 0; return sageRec(sageKey(ctx.stateKeyPrefix, nameArg()))?.mae ?? 0 }
    case 'sageText': { if (ctx.stateKeyPrefix === undefined) return ''; return sageText(sageKey(ctx.stateKeyPrefix, nameArg())) }
    case 'state': return holdRec(key())?.state ?? 'idle'
    case 'why': return holdRec(key())?.why ?? ''
    case 'waited': { const r = holdRec(key()); return r && r.state === 'waiting' ? (nowMs - r.armedMs) / 1000 : 0 }
    case 'left': { const r = holdRec(key()); return r && r.state === 'waiting' ? Math.max(0, r.seconds - (nowMs - r.armedMs) / 1000) : 0 }
    case 'move': return holdRec(key())?.move ?? 0
    case 'lag': {
      // UNCAPPED seconds past the moment the newest closed bar's successor should have opened: 0 while the feed is on time, > 0 when the series has stopped advancing (stale feed / closed market). In a backtest it is always 0.
      const s = requireSeries(ctx, undefined)
      if (!s.time || s.time.length < 2) throw new MslRuntimeError('timing.lag() needs candle times, which are not available here')
      const sp = barSpacingSec(s)
      return Math.max(0, (nowMs - (s.time[s.time.length - 1] + sp) * 1000) / 1000 - sp)
    }
    case 'barAge': case 'barLeft': {
      const s = requireSeries(ctx, undefined)
      if (!s.time || s.time.length < 2) throw new MslRuntimeError(`timing.${name}() needs candle times, which are not available here`)
      const sp = barSpacingSec(s)
      const open = (s.time[s.time.length - 1] + sp) * 1000
      const age = Math.max(0, (nowMs - open) / 1000)
      return name === 'barAge' ? Math.min(age, sp) : Math.max(0, sp - age)
    }
    case 'second': return new Date(nowMs).getUTCSeconds()
    // ---- the BROKER's clock and what an order would really run (analytics/entrytiming.ts). Live these read IQ's clock (offset-corrected), in a backtest the evaluated bar's close time. ----
    case 'runs': { // timing.runs([minutes = 1]) seconds a turbo/binary order of that nominal length would REALLY run if it landed now (the 1 min that becomes 1:29 shows up here)
      const m = args.length > 0 ? Number(args[0]) : 1
      if (!Number.isFinite(m) || m < 1 || m > 5) throw new MslRuntimeError('timing.runs(minutes) needs 1-5')
      return predictNominal(nowMs + (inMslBacktest() ? 0 : orderLeadMs()), Math.round(m)).remainingSec
    }
    case 'toBoundary': return (60000 - (nowMs % 60000)) / 1000 // seconds to the next :00 on the broker clock
    case 'entryIn': case 'entryOk': { // timing.entryIn(wantSec [, tolSec = 2]) seconds until an order lands where it runs wantSec (0 = now is fine); timing.entryOk(...) = 1 when entering now is within tolerance
      const want = Number(args[0]), tol = args.length > 1 ? Number(args[1]) : 2
      if (!Number.isFinite(want) || want <= 0 || !Number.isFinite(tol) || tol < 0) throw new MslRuntimeError(`timing.${name}(wantSec [, tolSec]) needs a positive length in seconds`)
      const plan = planEntry(nowMs, normalizeEntryTiming({ mode: 'wait', wantSec: want, tolSec: tol }, DEFAULT_ENTRY_TIMING), 1, inMslBacktest() ? 0 : orderLeadMs())
      if (!plan.ok) return name === 'entryOk' ? 0 : 999
      return name === 'entryOk' ? (plan.waitMs <= 60 ? 1 : 0) : Math.round(plan.waitMs) / 1000
    }
    case 'iqClock': { // the platform's DISPLAYED time as "HH:MM:SS" in the zone set with /broker_clock?tz= (default UTC+1) - the same instant as UTC, only written in IQ's zone
      const d = new Date(nowMs + iqZoneHours() * 3600000)
      return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`
    }
    case 'iqHour': return new Date(nowMs + iqZoneHours() * 3600000).getUTCHours()
    case 'minute': return new Date(nowMs).getUTCMinutes()
    case 'hour': return new Date(nowMs).getUTCHours()
    case 'dow': return new Date(nowMs).getUTCDay()
    default: throw new MslRuntimeError(`unknown timing method "timing.${name}(...)" - use hold/sage/sageState/sageWhy/sageClass/sageDip/sageText/limit/limitState/limitWhy/limitKind/limitLevel/limitClass/limitText/state/why/waited/left/move/barAge/barLeft/lag/second/minute/hour/dow/runs/toBoundary/entryIn/entryOk/iqClock/iqHour`)
  }
}
/** `clock.*` - REAL-MARKET TIME SCHEDULE (measured, research-backed): deterministic off the evaluated
 * bar's UTC time, so it works in live evaluations AND candle backtests (unlike `otc.*`, which is live only).
 *   clock.utc() "HH:MM" UTC      clock.minuteOfDay() 0-1439     clock.hour() 0-23     clock.dow() 0=Sun..6
 *   clock.weekend() BOOLEAN - inside the weekly closure (measured: exactly 49.2h dark, Fri ~21:55 UTC -> Sun ~22:00 UTC; DST shifts it)
 *   clock.maintenance() BOOLEAN - inside the daily FX maintenance break (measured: the feed goes dark ~10 min before the daily close, 21:00 UTC EDT / 22:00 UTC EST; the OTC blackout's real-market cousin)
 *   clock.minsToMaintenance() minutes until the next daily break (0 = inside it)      clock.minsToWeekend() minutes until the weekly closure
 *   clock.safe(mins) BOOLEAN - no maintenance and no weekend in the next `mins` minutes (the real-market version of otc.safe())
 *   clock.session() "asia"|"london"|"newyork"|"dead" - from the measured hour-of-day vol curve (london 06-12 UTC and newyork 12-17 UTC run ~1.5-2.9x robust sigma; 17-23 UTC decays to ~0.5x)
 *   clock.usData() BOOLEAN - inside the fixed 8:30 ET US data bar (13:30 UTC winter / 12:30 UTC summer; measured: recurring fixed-minute bursts, up to ~9.7x sigma). The minute is mechanical; whether a release actually lands on a given day follows the calendar.
 * All reads are pure time math: no reader, no fail-closed conditions. */
function clockMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  // anchored to the EVALUATED BAR's time (deterministic in backtests; live this is the forming bar), wall clock only as a fallback. All maths lives in marketclock.ts.
  const nowMs = evalNowMs(ctx)
  const d = new Date(nowMs)
  const mod = d.getUTCHours() * 60 + d.getUTCMinutes()
  const nArg = (): number => { const n = args[0]; if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new MslRuntimeError(`clock.${name}(mins) needs a non-negative number of minutes`); return n }
  switch (name) {
    case 'utc': return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
    case 'minuteOfDay': return mod
    case 'hour': return d.getUTCHours()
    case 'dow': return d.getUTCDay()
    case 'weekend': return isWeekend(nowMs)
    case 'maintenance': return isMaintenance(nowMs)
    case 'minsToMaintenance': return minsToMaintenance(nowMs)
    case 'minsToWeekend': return minsToWeekend(nowMs)
    case 'safe': return isClockSafe(nowMs, nArg())
    case 'session': return clockSession(nowMs)
    case 'hot': return isHot(nowMs)
    case 'dst': return isUsDst(nowMs)
    case 'usData': return isUsDataWindow(nowMs)
    default: throw new MslRuntimeError(`unknown clock method "clock.${name}(...)" - use utc/minuteOfDay/hour/dow/weekend/maintenance/minsToMaintenance/minsToWeekend/safe(mins)/session/hot/dst/usData`)
  }
}
function barSpacingSec(s: MslSeriesCtx): number {
  let sp = Infinity
  const t = s.time ?? []
  for (let i = Math.max(1, t.length - 30); i < t.length; i++) { const g = t[i] - t[i - 1]; if (g > 0 && g < sp) sp = g }
  return Number.isFinite(sp) ? sp : 60
}
/** the price a hold watches: a FRESH tick (<= 15 s old), else the feed's spot price, else a stale tick, else the newest closed 5s bar, else the last closed bar (a constant within the bar, so a hold on it can never confirm) */
function livePrice(ctx: EvalEnv, s: MslSeriesCtx, nowMs: number): { price: number; src: string } {
  const t = ctx.liveTicks
  const last = t && t.length ? t[t.length - 1] : undefined
  if (last && Number.isFinite(last.price) && nowMs - last.ts <= 15_000) return { price: last.price, src: 'tick' }
  if (ctx.spotPrice !== undefined && Number.isFinite(ctx.spotPrice) && ctx.spotPrice > 0) return { price: ctx.spotPrice, src: 'spot' }
  if (last && Number.isFinite(last.price)) return { price: last.price, src: 'tick-old' }
  try { const f = ctx.seriesFor?.('5s'); if (f && f.close.length) return { price: f.close[f.close.length - 1], src: '5s' } } catch { /* no fast chart */ }
  return { price: s.close[s.close.length - 1], src: 'bar' }
}

/** `risk.*` - this system's own recent results (analytics/mslrisk.ts): streaks, today's P&L in stakes, drawdown, time since the last trade. Live = closed Meta Trader positions since kernel start; replay tester = the script's own settled trades; the candle backtester throws. */
let riskSource: (() => readonly RiskOutcome[]) | null = null
export function setRiskSource(f: (() => readonly RiskOutcome[]) | null): void { riskSource = f }
function riskMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  if (inMslBacktest() && !inReplay()) throw new MslRuntimeError(`risk.${name}() needs a trade history, which the candle backtester has no clock for - use the replay tester (/msl_replay)`)
  const out = riskSource ? riskSource() : liveRiskOutcomes()
  const st = riskStats(out, evalNowMs(ctx))
  const n = args.length ? asNum(args[0]) : 10
  switch (name) {
    case 'ok': return true
    case 'trades': return st.trades
    case 'todayPnl': return st.todayPnl
    case 'drawdown': return st.drawdown
    case 'losses': return st.losses
    case 'wins': return st.wins
    case 'sinceMin': return st.sinceMin
    case 'last': return st.last(n).wins
    case 'lastLosses': { const l = st.last(n); return l.n - l.wins }
    case 'lastN': return st.last(n).n
    case 'tradesWeek': return st.tradesWeek
    case 'drawdownAll': return st.drawdownAll
    case 'pnlAll': return st.pnlAll
    case 'lossDays': return st.lossDays
    default: throw new MslRuntimeError(`unknown risk method "risk.${name}(...)" - use ok/trades/tradesWeek/todayPnl/pnlAll/drawdown/drawdownAll/lossDays/losses/wins/sinceMin/last(n)/lastLosses(n)/lastN(n)`)
  }
}
/** `session.*` - clock-only market sessions in fixed UTC (analytics/mslrisk.ts); replays in a candle backtest on the bar's own time. */
function sessionMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const now = evalNowMs(ctx)
  const se = sessionAt(now)
  const w = (): string => { if (typeof args[0] !== 'string') throw new MslRuntimeError(`session.${name}("asia"|"london"|"ny") needs the session name as a quoted string`); return args[0] }
  switch (name) {
    case 'name': return se.name
    case 'asia': return se.asia
    case 'london': return se.london
    case 'ny': return se.ny
    case 'overlap': return se.overlap
    case 'dead': return se.name === 'dead'
    case 'weekend': return weekendAt(now)
    case 'minsIn': return minsIn(now, w())
    case 'minsLeft': return minsLeft(now, w())
    case 'inWindow': {
      if (typeof args[0] !== 'string' || typeof args[1] !== 'string') throw new MslRuntimeError('session.inWindow("HH:MM", "HH:MM") needs two quoted UTC times')
      try { return inWindow(now, args[0], args[1]) } catch (e) { throw new MslRuntimeError(e instanceof Error ? e.message : String(e)) }
    }
    case 'inDates': {
      if (typeof args[0] !== 'string' || typeof args[1] !== 'string') throw new MslRuntimeError('session.inDates("YYYY-MM-DD[ HH:MM]", "YYYY-MM-DD[ HH:MM]") needs two quoted UTC date(-time)s')
      try { return inDates(now, args[0], args[1]) } catch (e) { throw new MslRuntimeError(e instanceof Error ? e.message : String(e)) }
    }
    default: throw new MslRuntimeError(`unknown session method "session.${name}(...)" - use name/asia/london/ny/overlap/dead/weekend/minsIn(s)/minsLeft(s)/inWindow(from,to)/inDates(from,to)`)
  }
}

const cpCache = new WeakMap<MslSeriesCtx, CpHit[]>()
const atrdCache = new WeakMap<MslSeriesCtx, AutoTrend>()
const ewCache = new WeakMap<MslSeriesCtx, EwRead>()
/** `cp.*` - CHART PATTERNS (analytics/patternengine.ts): ascending/descending/symmetrical triangle, rising/falling wedge, rectangle, bull/bear flag, bullish/bearish pennant, head and shoulders (+ inverse), cup and handle (+ inverted). ATR-based geometry on the last 160 closed bars;
 * a pattern is "forming" (barsAgo 0) while price is inside its boundary, "broken" when a close went beyond by 0.1 ATR (direction = the break). Candle-derived, backtestable; the trailing string after the name (or alone) = higher timeframe. */
function cpMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= CP_MIN_BARS
  if (s.close.length < CP_MIN_BARS) throw new MslRuntimeError(`cp.${name}() needs at least ${CP_MIN_BARS} closed bars - history is too thin`)
  let hits = cpCache.get(s)
  if (!hits) cpCache.set(s, (hits = detectChartPatterns2(candlesWithTime(s))))
  const want = (): CpHit | undefined => {
    if (typeof args[0] !== 'string') throw new MslRuntimeError(`cp.${name}("pattern name") needs the pattern name as a quoted string, e.g. cp.${name}("Falling Wedge")`)
    const k = args[0].toLowerCase()
    return hits!.find((h) => h.name.toLowerCase() === k)
  }
  const sgn = (h: CpHit | undefined): number => (!h ? 0 : h.direction === 'bullish' ? 1 : h.direction === 'bearish' ? -1 : 0)
  const rank = (h: CpHit): number => h.reliability * 10 - h.barsAgo
  const bestHit = (): CpHit | undefined => [...hits!].sort((a, b) => rank(b) - rank(a))[0]
  switch (name) {
    case 'has': return want() !== undefined
    case 'dir': return sgn(want())
    case 'broken': return want()?.broken ?? false
    case 'age': return want()?.barsAgo ?? 99
    case 'target': return want()?.target ?? 0
    case 'upper': return want()?.upper ?? 0
    case 'lower': return want()?.lower ?? 0
    case 'count': return hits.length
    case 'bull': return hits.filter((h) => h.direction === 'bullish').length
    case 'bear': return hits.filter((h) => h.direction === 'bearish').length
    case 'net': return hits.reduce((a, h) => a + (h.direction === 'bullish' ? h.reliability : h.direction === 'bearish' ? -h.reliability : 0), 0)
    case 'best': return bestHit()?.name ?? ''
    case 'bestDir': return sgn(bestHit())
    case 'bestRel': return bestHit()?.reliability ?? 0
    default: throw new MslRuntimeError(`unknown cp method "cp.${name}(...)" - use ok/has(name)/dir(name)/broken(name)/age(name)/target(name)/upper(name)/lower(name)/count/bull/bear/net/best/bestDir/bestRel`)
  }
}

const CHART_PATTERN_NAMES_SET = new Set(CHART_PATTERN_NAMES.filter((n) => !n.startsWith('Elliott') && !n.startsWith('Auto Trend') && !n.includes('Trendline')))
const patCache = new WeakMap<MslSeriesCtx, Map<number, PatternHit[]>>()
const haPatCache = new WeakMap<MslSeriesCtx, Map<number, PatternHit[]>>()
const patKind = (n: string): number => ((n.startsWith('Elliott') || n.startsWith('Auto Trend') || n.includes('Trendline')) ? 3 : (CHART_PATTERN_NAMES_SET.has(n) ? 2 : 1))
/** `pat.*` - the app's PATTERNS LIST as a script reads it (analytics/patterns.ts detectPatterns): all 74 candlestick patterns + chart patterns + Elliott + trendline reads, each with direction, reliability 1-3, bars ago and the note the Patterns panel shows. Candle-derived and backtestable; needs 60+ closed bars.
 * hit(i [, maxAge [, kind]]) is the i-th hit (newest first, then most reliable) as a bundle {ok, name, dir, rel, age, note, kind}; kind 0 all, 1 candle, 2 chart pattern, 3 Elliott/trend. has/dir/age/rel/note take the pattern name first and an optional lookback (default 8, max 30). */
function patMethod(name0: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name0 === 'ok') return s.close.length >= 60
  if (s.close.length < 60) throw new MslRuntimeError(`pat.${name0}() needs at least 60 closed bars - history is too thin`)
  // haHit / haCount / haBull / haBear / haNet: the SAME reads run on the HEIKIN ASHI transform of the series (the Pair Signal header's HA pattern strip) - e.g. pat.haHit(0, 7).rel == 3
  const useHa = /^ha(Hit|Count|Bull|Bear|Net)$/.test(name0)
  const name = useHa ? name0.charAt(2).toLowerCase() + name0.slice(3) : name0
  const takesName = !useHa && ['has', 'dir', 'age', 'rel', 'note'].includes(name)
  const numArg = (k: number, d: number, lo: number, hi: number): number => { const v = args[k]; return typeof v === 'number' && isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d }
  const lookback = takesName ? numArg(1, 8, 1, 30) : 30
  const cacheMap = useHa ? haPatCache : patCache
  let m = cacheMap.get(s)
  if (!m) cacheMap.set(s, (m = new Map()))
  let hits = m.get(lookback)
  if (!hits) m.set(lookback, (hits = detectPatterns(useHa ? heikinAshiSeries(candlesWithTime(s)) : candlesWithTime(s), lookback)))
  const sgn = (h: PatternHit | undefined): number => (!h ? 0 : h.direction === 'bullish' ? 1 : h.direction === 'bearish' ? -1 : 0)
  if (takesName) {
    if (typeof args[0] !== 'string') throw new MslRuntimeError(`pat.${name}("pattern name") needs the pattern name as a quoted string, e.g. pat.${name}("Bullish Engulfing")`)
    const k = args[0].toLowerCase()
    const h = hits.find((x) => x.name.toLowerCase() === k)
    switch (name) {
      case 'has': return h !== undefined
      case 'dir': return sgn(h)
      case 'age': return h ? h.barsAgo : 99
      case 'rel': return h ? h.reliability : 0
      default: return h ? h.note ?? '' : ''
    }
  }
  const maxAge = name === 'hit' ? numArg(1, 30, 0, 30) : numArg(0, 30, 0, 30)
  const kind = name === 'hit' ? numArg(2, 0, 0, 3) : numArg(1, 0, 0, 3)
  const list = hits.filter((h) => h.barsAgo <= maxAge && (kind === 0 || patKind(h.name) === kind))
  switch (name) {
    case 'count': return list.length
    case 'bull': return list.filter((h) => h.direction === 'bullish').length
    case 'bear': return list.filter((h) => h.direction === 'bearish').length
    case 'net': return list.reduce((a, h) => a + sgn(h) * h.reliability, 0)
    case 'hit': {
      const i = typeof args[0] === 'number' ? Math.max(0, Math.round(args[0])) : 0
      const h = list[i]
      return bundleValue({ ok: h !== undefined, name: h ? h.name : '', dir: sgn(h), rel: h ? h.reliability : 0, age: h ? h.barsAgo : 99, note: h ? h.note ?? '' : '', kind: h ? patKind(h.name) : 0 })
    }
    default: throw new MslRuntimeError(`unknown pat method "pat.${name0}(...)" - use ok/has(name)/dir(name)/age(name)/rel(name)/note(name)/count/bull/bear/net/hit(i, maxAge, kind) and the Heikin Ashi reads haHit/haCount/haBull/haBear/haNet`)
  }
}

const srCache = new WeakMap<MslSeriesCtx, Map<string, SrRead | null>>()
/** `sr.*` - SUPPORT / RESISTANCE levels (analytics/mslsr.ts): clusters of confirmed fractal swing highs and lows (w bars each side, so no look-ahead), tol x ATR14 wide, with touches, age, rejections and breaks over the last 6 closed bars.
 * Candle-derived and backtestable; 60+ closed bars. A level is support below the close and resistance above it (a broken level changes side). Optional trailing numbers in order: minTouches (default 2), tol (ATR, default 0.25), w (swing width, default 3).
 * Level getters take n first (1 = nearest): support(n) resistance(n) supDist(n) resDist(n) (ATR) supTouches(n) resTouches(n) supAge(n) resAge(n) (bars since the level's last swing).
 * ok() count() above() below() near() (ATR to the nearest level either side); rejDir() +1 bounce off support / -1 rejection at resistance (0 none), rejAge() rejLevel() rejTouches(); brokeDir() +1 closed up through a level / -1 down, brokeAge() brokeLevel() brokeTouches().
 * A rejection: the bar wicked into the level (within tol ATR) and closed back on its side with a candle in that direction. A break: closed 0.3 ATR beyond it after the previous close was on the other side. */
function srMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= SR_MIN_BARS
  if (s.close.length < SR_MIN_BARS) throw new MslRuntimeError(`sr.${name}() needs at least ${SR_MIN_BARS} closed bars - history is too thin`)
  const getters = ['support', 'resistance', 'supDist', 'resDist', 'supTouches', 'resTouches', 'supAge', 'resAge']
  const own = getters.includes(name) ? 1 : 0
  const tn = (i: number, d: number, lo: number): number => { const v = args[own + i]; if (v === undefined) return d; if (typeof v !== 'number' || !isFinite(v) || v < lo) throw new MslRuntimeError(`sr.${name}(): tuning argument ${i + 1} must be a number >= ${lo}`); return v }
  const mt = tn(0, 2, 1), tol = tn(1, 0.25, 0.05), w = tn(2, 3, 1)
  const key = `${mt}|${tol}|${w}`
  let m = srCache.get(s)
  if (!m) srCache.set(s, (m = new Map()))
  let r = m.get(key)
  if (r === undefined) { r = readSr(candlesWithTime(s), mt, tol, w); m.set(key, r) }
  if (!r) throw new MslRuntimeError(`sr.${name}() - flat prices, no levels to read`)
  const nth = (): number => { const v = args[0]; if (v === undefined) return 1; if (typeof v !== 'number' || !(v >= 1)) throw new MslRuntimeError(`sr.${name}(n): n must be 1 or more (1 = nearest)`); return Math.round(v) }
  const lv = (side: 'below' | 'above') => r![side][nth() - 1]
  const ev = (kind: 'reject' | 'break') => r!.events.find((e) => e.kind === kind)
  const nBars = (idx: number): number => Math.max(0, (s.close.length - 1) - (idx + Math.max(0, s.close.length - Math.max(SR_MIN_BARS, 300))))
  switch (name) {
    case 'count': return r.levels.length
    case 'above': return r.above.length
    case 'below': return r.below.length
    case 'near': { const d = [...r.below.slice(0, 1), ...r.above.slice(0, 1)].map((l) => Math.abs(l.price - r!.last) / r!.atr); return d.length ? Math.min(...d) : 99 }
    case 'support': return lv('below')?.price ?? 0
    case 'resistance': return lv('above')?.price ?? 0
    case 'supDist': { const l = lv('below'); return l ? (r.last - l.price) / r.atr : 99 }
    case 'resDist': { const l = lv('above'); return l ? (l.price - r.last) / r.atr : 99 }
    case 'supTouches': return lv('below')?.touches ?? 0
    case 'resTouches': return lv('above')?.touches ?? 0
    case 'supAge': { const l = lv('below'); return l ? nBars(l.lastIdx) : 99 }
    case 'resAge': { const l = lv('above'); return l ? nBars(l.lastIdx) : 99 }
    case 'rejDir': return ev('reject')?.dir ?? 0
    case 'rejAge': return ev('reject')?.age ?? 99
    case 'rejLevel': return ev('reject')?.level ?? 0
    case 'rejTouches': return ev('reject')?.touches ?? 0
    case 'brokeDir': return ev('break')?.dir ?? 0
    case 'brokeAge': return ev('break')?.age ?? 99
    case 'brokeLevel': return ev('break')?.level ?? 0
    case 'brokeTouches': return ev('break')?.touches ?? 0
    default: throw new MslRuntimeError(`unknown sr method "sr.${name}(...)" - use ok/count/above/below/near/support(n)/resistance(n)/supDist(n)/resDist(n)/supTouches(n)/resTouches(n)/supAge(n)/resAge(n)/rejDir/rejAge/rejLevel/rejTouches/brokeDir/brokeAge/brokeLevel/brokeTouches`)
  }
}
/** `autotrend.*` - AUTO TREND DETECTOR: regression of the last 50 closes (slope in ATR per bar, R2) plus the pivot trendline (lows in an up-trend, highs in a down-trend). */
function autotrendMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= CP_MIN_BARS
  if (s.close.length < CP_MIN_BARS) throw new MslRuntimeError(`autotrend.${name}() needs at least ${CP_MIN_BARS} closed bars - history is too thin`)
  let t = atrdCache.get(s)
  if (!t) atrdCache.set(s, (t = readAutoTrend(candlesWithTime(s))))
  if (!t.ok) throw new MslRuntimeError(`autotrend.${name}() - not enough usable bars (flat ATR)`)
  switch (name) {
    case 'dir': return t.dir
    case 'up': return t.dir === 1
    case 'down': return t.dir === -1
    case 'flat': return t.dir === 0
    case 'slope': return t.slope
    case 'r2': return t.r2
    case 'strength': return t.strength
    case 'touches': return t.touches
    case 'line': return t.line
    case 'dist': { const a14 = atrInd(s.high, s.low, s.close, 14); const a = a14[a14.length - 1]; return t.line && a > 0 ? (s.close[s.close.length - 1] - t.line) / a : 0 }
    case 'broken': return t.broken
    case 'brokenAge': return t.broken ? t.brokenAge : 99
    default: throw new MslRuntimeError(`unknown autotrend method "autotrend.${name}(...)" - use ok/dir/up/down/flat/slope/r2/strength/touches/line/dist/broken/brokenAge`)
  }
}
/** `ew.*` - ELLIOTT WAVE (analytics/patternengine.ts readElliott): one strict mechanical count - wave 3 in progress, wave 5, five waves done, or a completed A-B-C - with the expected direction, a Fibonacci target and the invalidation level. */
function ewMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= CP_MIN_BARS
  if (s.close.length < CP_MIN_BARS) throw new MslRuntimeError(`ew.${name}() needs at least ${CP_MIN_BARS} closed bars - history is too thin`)
  let r = ewCache.get(s)
  if (!r) ewCache.set(s, (r = readElliott(candlesWithTime(s))))
  if (!r.ok) throw new MslRuntimeError(`ew.${name}() - not enough usable bars (flat ATR)`)
  switch (name) {
    case 'active': return r.state !== 'none'
    case 'state': return r.state
    case 'wave': return r.wave
    case 'wave3': return r.state === 'wave3'
    case 'wave5': return r.state === 'wave5'
    case 'done': return r.state === 'wave5done'
    case 'abc': return r.state === 'abcdone'
    case 'dir': return r.dir
    case 'trend': return r.trend
    case 'retrace': return r.retrace
    case 'target': return r.target
    case 'invalid': return r.invalid
    case 'conf': return r.conf
    default: throw new MslRuntimeError(`unknown ew method "ew.${name}(...)" - use ok/active/state/wave/wave3/wave5/done/abc/dir/trend/retrace/target/invalid/conf`)
  }
}

/** `em.*` - EXPECTED MOVE (analytics/expectedmove.ts): the range REALIZED volatility implies (TradingView's options-implied Expected Move needs an options chain IQ Option does not have). sd = zero-drift stdev of the last 100 close changes, 1-sigma over `bars` bars = sd*sqrt(bars). Candle-derived and backtestable; NOT a forecast. */
function emMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= EM_MIN_BARS
  if (s.close.length < EM_MIN_BARS) throw new MslRuntimeError(`em.${name}() needs at least ${EM_MIN_BARS} closed bars - history is too thin`)
  const num = (i: number, d: number, allowZero = false): number => { const v = args[i]; if (v === undefined) return d; if (typeof v !== 'number' || !isFinite(v) || v < 0 || (v === 0 && !allowZero)) throw new MslRuntimeError(`em.${name}(): argument ${i + 1} must be a ${allowZero ? 'non-negative' : 'positive'} number`); return v }
  // trailing OPTIONAL tuning arguments, always in this order after the method's own: window (bars of history, default 100; EWMA = span), hurst (growth exponent, default 0.5 = sqrt-time), mode (0 rms, 1 std, 2 ewma, 3 parkinson)
  const tune = (at: number) => emParams({ window: num(at, 100), hurst: num(at + 1, 0.5), mode: emModeFromCode(num(at + 2, 0, true)) })
  const x = { close: s.close, high: s.high, low: s.low }
  switch (name) {
    case 'sigma': case 'sigmaAtr': {
      const p = tune(0), sd = emSigmaAt(x, s.close.length - 1, p)
      if (!(sd > 0)) throw new MslRuntimeError(`em.${name}() - flat prices, no volatility to measure`)
      if (name === 'sigma') return sd
      const r = readEm(x, p); return r.atr > 0 ? sd / r.atr : 0
    }
    case 'upper': case 'lower': case 'width': {
      const bars = num(0, 1), k = num(1, 1), r = readEm(x, tune(2))
      if (!r.ok) throw new MslRuntimeError(`em.${name}() - flat prices, no volatility to measure`)
      return name === 'upper' ? emUpper(r, bars, k) : name === 'lower' ? emLower(r, bars, k) : (emUpper(r, bars, k) - emLower(r, bars, k)) / r.atr
    }
    case 'z': return emZ(x, num(0, 1), tune(1))
    case 'outside': { const z = emZ(x, num(0, 1), tune(2)); const k = num(1, 1); return z > k ? 1 : z < -k ? -1 : 0 }
    default: throw new MslRuntimeError(`unknown em method "em.${name}(...)" - use ok/sigma/sigmaAtr/upper(bars,k)/lower(bars,k)/width(bars,k)/z(bars)/outside(bars,k), each with optional trailing window, hurst, mode`)
  }
}

const swCache = new WeakMap<MslSeriesCtx, Map<string, Swings>>()
function swingsOf(s: MslSeriesCtx, k: number, mode: number): Swings {
  let m = swCache.get(s); if (!m) swCache.set(s, (m = new Map()))
  const key = `${k},${mode}`
  let r = m.get(key); if (!r) m.set(key, (r = computeSwings(s, k, mode)))
  return r
}
/** `px` / `px("5m")` - the RAW price series as a bundle (open high low close volume hl2 hlc3 ohlc4 range chg tr), so `px.high.max(20)`, `px.low.min(10)`, `px.close[-3]`, `px.close.crossed(...)` work without a loop. */
// one bundle per series per evaluation: a script that reads px.volume[-i] in a loop used to rebuild all the derived series (hl2, hlc3, tr, ...) on EVERY access
const pxBundleCache = new WeakMap<MslSeriesCtx, MslValue>()
function pxBundle(s: MslSeriesCtx): MslValue {
  const hit = pxBundleCache.get(s)
  if (hit !== undefined) return hit
  const v = pxBundleBuild(s)
  pxBundleCache.set(s, v)
  return v
}
function pxBundleBuild(s: MslSeriesCtx): MslValue {
  const n = s.close.length
  const mk = (g: (i: number) => number): MslValue => seriesValue(Array.from({ length: n }, (_, i) => g(i)))
  return bundleValue({
    open: seriesValue(s.open), high: seriesValue(s.high), low: seriesValue(s.low), close: seriesValue(s.close), volume: seriesValue(s.volume),
    hl2: mk((i) => (s.high[i] + s.low[i]) / 2), hlc3: mk((i) => (s.high[i] + s.low[i] + s.close[i]) / 3), ohlc4: mk((i) => (s.open[i] + s.high[i] + s.low[i] + s.close[i]) / 4),
    range: mk((i) => s.high[i] - s.low[i]), chg: mk((i) => s.close[i] - s.open[i]),
    tr: mk((i) => (i ? Math.max(s.high[i] - s.low[i], Math.abs(s.high[i] - s.close[i - 1]), Math.abs(s.low[i] - s.close[i - 1])) : s.high[i] - s.low[i])),
  })
}
const SW_ARITY: Record<string, number> = { high: 1, low: 1, highAge: 1, lowAge: 1, pivot: 1, pivotAge: 1, pivotType: 1, leg: 1, legPrice: 1, legBars: 1 }
/** `sw.*` - the confirmed SWING highs/lows (analytics/swingengine.ts). n = 1 is the most recent. Every method takes optional trailing tuning args AFTER its own: k (zigzag reversal in ATR14, default 2; for mode 1 the bars each side), mode (0 zigzag, 1 fractal); then an optional timeframe string.
 * Missing data (not enough swings) returns NaN, so every comparison is false and a script simply does not fire. */
function swMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= SW_MIN_BARS && swingsOf(s, 2, 0).pivots.length >= 3
  if (s.close.length < SW_MIN_BARS) throw new MslRuntimeError(`sw.${name}() needs at least ${SW_MIN_BARS} closed bars - history is too thin`)
  const own = SW_ARITY[name] ?? 0
  const tn = (i: number, d: number): number => { const v = args[own + i]; if (v === undefined) return d; if (typeof v !== 'number' || !isFinite(v) || v <= 0) throw new MslRuntimeError(`sw.${name}(): tuning argument ${i + 1} must be a positive number`); return v }
  const sw = swingsOf(s, tn(0, 2), Math.round(args[own + 1] === undefined ? 0 : asNum(args[own + 1])))
  const nArg = (): number => { const v = args[0]; if (typeof v !== 'number' || !(v >= 1)) throw new MslRuntimeError(`sw.${name}(n): n must be 1 or more (1 = the most recent)`); return Math.round(v) }
  const age = (p: { idx: number } | undefined): number => (p ? sw.last - p.idx : NaN)
  const lp = swNth(sw, 1)
  switch (name) {
    case 'count': return sw.pivots.length
    case 'high': return swNth(sw, nArg(), 1)?.price ?? NaN
    case 'low': return swNth(sw, nArg(), -1)?.price ?? NaN
    case 'highAge': return age(swNth(sw, nArg(), 1))
    case 'lowAge': return age(swNth(sw, nArg(), -1))
    case 'pivot': return swNth(sw, nArg())?.price ?? NaN
    case 'pivotAge': return age(swNth(sw, nArg()))
    case 'pivotType': return swNth(sw, nArg())?.type ?? NaN
    case 'dir': return lp ? (lp.type === -1 ? 1 : -1) : 0           // +1: the developing leg goes UP (last swing was a low)
    case 'cur': return sw.cur?.price ?? NaN                         // running extreme of the developing leg
    case 'curAge': return age(sw.cur ?? undefined)
    case 'curLeg': return sw.cur && lp && sw.atr > 0 ? (sw.cur.price - lp.price) / sw.atr : NaN
    case 'leg': { const v = swLegPrice(sw, nArg()); return sw.atr > 0 ? v / sw.atr : NaN }
    case 'legPrice': return swLegPrice(sw, nArg())
    case 'legBars': return swLegBars(sw, nArg())
    case 'retr': return retraceOfLast(sw)
    case 'since': return age(lp)
    case 'atr': return sw.atr
    default: throw new MslRuntimeError(`unknown sw method "sw.${name}(...)" - use ok/count/high(n)/low(n)/highAge(n)/lowAge(n)/pivot(n)/pivotAge(n)/pivotType(n)/dir/cur/curAge/curLeg/leg(n)/legPrice(n)/legBars(n)/retr/since/atr, each with optional trailing k, mode`)
  }
}
const EW2_ARITY: Record<string, number> = { pt: 1, ptAge: 1, len: 1, ratio: 1, rule: 1, proj: 2 }
/** `ew2.*` - a FULL Elliott wave counter on the swing engine: impulse points 0-5 and corrective A-B-C as points 6-8, with the three hard rules (wave 2 < 100% of 1, wave 3 not the shortest, wave 4 no overlap with 1), Fibonacci ratios, projections, invalidation and
 * "wave N in progress". Same trailing tuning (k, mode) and optional timeframe as sw.*. The swing degree is k: run it twice with different k for two degrees of count. */
function ew2Method(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') { if (s.close.length < SW_MIN_BARS) return false; try { return readEw2(swingsOf(s, 2, 0)).ok } catch { return false } }
  if (s.close.length < SW_MIN_BARS) throw new MslRuntimeError(`ew2.${name}() needs at least ${SW_MIN_BARS} closed bars - history is too thin`)
  const own = EW2_ARITY[name] ?? 0
  const tn = (i: number, d: number): number => { const v = args[own + i]; if (v === undefined) return d; if (typeof v !== 'number' || !isFinite(v) || v <= 0) throw new MslRuntimeError(`ew2.${name}(): tuning argument ${i + 1} must be a positive number`); return v }
  const sw = swingsOf(s, tn(0, 2), Math.round(args[own + 1] === undefined ? 0 : asNum(args[own + 1])))
  const e = readEw2(sw)
  const iArg = (lo: number, hi: number): number => { const v = args[0]; if (typeof v !== 'number' || !(v >= lo && v <= hi)) throw new MslRuntimeError(`ew2.${name}(i): i must be a number from ${lo} to ${hi}`); return Math.round(v) }
  const atr = sw.atr
  switch (name) {
    case 'k': return e.k
    case 'wave': return e.ok ? e.k + 1 : 0
    case 'stage': return e.ok ? EW_STAGES[Math.min(e.k + 1, 8)] ?? 'done' : 'none'
    case 'dir': return e.ok ? e.dir : 0
    case 'pt': return e.pts[iArg(0, 8)]?.price ?? NaN
    case 'ptAge': return e.pts[iArg(0, 8)] ? sw.last - e.pts[iArg(0, 8)].idx : NaN
    case 'len': { const v = ewLen(e, iArg(1, 8)); return atr > 0 ? v / atr : NaN }
    case 'ratio': return ewRatio(e, iArg(2, 8))
    case 'rule': return e.ok ? (e.rules[iArg(2, 5)] ?? true) : false
    case 'trunc': return e.trunc
    case 'proj': { const w = iArg(2, 8); const r = args[1]; if (typeof r !== 'number') throw new MslRuntimeError('ew2.proj(wave, ratio) needs a numeric ratio, e.g. ew2.proj(3, 1.618)'); return e.ok ? ewProj(e, w, r) : NaN }
    case 'inv': return e.ok ? ewInvalid(e) : NaN
    case 'cur': return e.cur?.price ?? NaN
    case 'confirmed': return e.ok ? ewConfirmed(e) : false
    case 'since': return e.ok ? sw.last - e.pts[e.k].idx : NaN
    case 'type': return e.type
    case 'inImpulse': return e.ok && e.k < 5
    case 'inCorrection': return e.ok && e.k >= 5 && e.k < 8
    default: throw new MslRuntimeError(`unknown ew2 method "ew2.${name}(...)" - use ok/k/wave/stage/dir/pt(i)/ptAge(i)/len(i)/ratio(i)/rule(i)/trunc/proj(wave,ratio)/inv/cur/confirmed/since/type/inImpulse/inCorrection`)
  }
}

const polarCache = new WeakMap<MslSeriesCtx, PolarRead>()
/** `polar.*` - the Polarity Switch (analytics/polarity.ts): keeps four plain base signals (follow/ctl/rev/trend), measures walk-forward how each has done on THIS pair in the SAME mkt regime,
 * and KEEPs one that is reliably right, FLIPs one that is reliably wrong (z <= -2, n >= 30), SKIPs the rest. `polar.<m>()` reads the best base (largest |z|); `polar.<m>("ctl")` reads a named one. Candle-derived, backtestable. */
function polarMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const s = requireSeries(ctx, undefined)
  if (name === 'ok') return s.close.length >= POLAR_MIN_BARS
  if (s.close.length < POLAR_MIN_BARS) throw new MslRuntimeError(`polar.${name}() needs at least ${POLAR_MIN_BARS} closed bars - history is too thin`)
  let r = polarCache.get(s)
  if (!r) polarCache.set(s, (r = readPolarity(candlesWithTime(s))))
  if (!r.ok) throw new MslRuntimeError(`polar.${name}() - not enough usable bars (regime warmup)`)
  if (name === 'regime') return r.regime
  let b: PolarBaseRead | null
  if (args.length && typeof args[0] === 'string') {
    const key = String(args[0]).toLowerCase()
    if (!(POLAR_BASES as readonly string[]).includes(key)) throw new MslRuntimeError(`polar base "${key}" unknown - use ${POLAR_BASES.join('/')}`)
    b = r.bases.find((x) => x.base === key) ?? null
  } else b = r.best
  switch (name) {
    case 'side': return b ? b.side : 'none'
    case 'mode': return b ? b.mode : 'skip'
    case 'base': return b ? b.base : 'none'
    case 'baseSide': return b ? b.baseSide : 'none'
    case 'p': return b ? b.p : 0.5
    case 'n': return b ? b.n : 0
    case 'z': return b ? b.z : 0
    case 'hit': return b ? b.hit : 0.5
    case 'flipped': return b ? b.mode === 'flip' : false
    default: throw new MslRuntimeError(`unknown polar method "polar.${name}(...)" - use ok/regime/side/mode/base/baseSide/p/n/z/hit/flipped (optional base name "follow"|"ctl"|"rev"|"trend")`)
  }
}

const revCache = new WeakMap<MslSeriesCtx, RevRead>()
/** `rev.*` - reversal detection (analytics/reversal.ts): six visible pieces of exhaustion evidence scored per side 0..100, plus an EMPIRICAL walk-forward
 * probability that the next candle moved in the reversal direction after earlier bars with the same side and score bucket. Candle-derived, backtestable. */
function revMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= REVMSL_MIN_BARS
  if (s.close.length < REVMSL_MIN_BARS) throw new MslRuntimeError(`rev.${name}() needs at least ${REVMSL_MIN_BARS} closed bars - history is too thin`)
  let r = revCache.get(s)
  if (!r) revCache.set(s, (r = readReversal(candlesWithTime(s))))
  if (!r.ok) throw new MslRuntimeError(`rev.${name}() - not enough usable bars (indicator warmup / flat ATR)`)
  switch (name) {
    case 'side': return r.side
    case 'score': return r.score
    case 'callScore': return r.callScore
    case 'putScore': return r.putScore
    case 'p': return r.p
    case 'n': return r.n
    case 'low': return r.low
    case 'streak': return r.streak
    case 'stretch': return r.stretch
    case 'rsi': return r.rsi
    case 'wick': return r.wick
    case 'sweep': return r.sweep
    case 'shrink': return r.shrink
    case 'confirmed': return r.confirmed
    case 'state': return r.state
    case 'dir': return r.dir
    case 'net': return r.net
    case 'reasons': return r.reasons
    case 'has': { const key = String(args[0] ?? '').toLowerCase(); return r.detectors.some((d) => d.toLowerCase().includes(key)) }
    case 'osSide': return r.state === 'reversing' || r.state === 'confirmed' ? (r.dir === 'up' ? 'call' : r.dir === 'down' ? 'put' : 'none') : 'none'
    default: throw new MslRuntimeError(`unknown rev method "rev.${name}(...)" - use ok/side/score/callScore/putScore/p/n/low/streak/stretch/rsi/wick/sweep/shrink/confirmed/state/dir/net/reasons/has("detector")/osSide`)
  }
}

const ctlCache = new WeakMap<MslSeriesCtx, Map<number, ControlSnap>>()
/** `ctl.*` - who is in control (analytics/control.ts): a -100..+100 score from five visible components over the last N bars (default 10). Candle-derived, backtestable.
 * The optional first argument is the window in bars (5..60); a trailing string is the timeframe like every other namespace. */
function ctlMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= CONTROL_MIN_BARS
  if (s.close.length < CONTROL_MIN_BARS) throw new MslRuntimeError(`ctl.${name}() needs at least ${CONTROL_MIN_BARS} closed bars - history is too thin`)
  const win = args.length ? Math.max(5, Math.min(60, Math.round(asNum(args[0])))) : 10
  let m = ctlCache.get(s)
  if (!m) ctlCache.set(s, (m = new Map()))
  let r = m.get(win)
  if (!r) m.set(win, (r = readControl(candlesWithTime(s), win)))
  if (!r.ok) throw new MslRuntimeError(`ctl.${name}() - not enough usable bars (indicator warmup / flat ATR)`)
  switch (name) {
    case 'score': return r.score
    case 'who': return r.who
    case 'strength': return r.strength
    case 'isBuyers': return r.who === 'buyers'
    case 'isSellers': return r.who === 'sellers'
    case 'contested': return r.who === 'contested'
    case 'body': return r.body
    case 'clv': return r.clv
    case 'struct': return r.struct
    case 'ema': return r.ema
    case 'flow': return Number.isFinite(r.flow) ? r.flow : 0
    case 'volumeOk': return r.volumeOk
    case 'full': return r.full
    case 'fullSide': return r.fullSide
    case 'run': return r.runBars
    case 'shifted': return r.shifted
    default: throw new MslRuntimeError(`unknown ctl method "ctl.${name}(...)" - use ok/score/who/strength/isBuyers/isSellers/contested/body/clv/struct/ema/flow/volumeOk/full/fullSide/run/shifted (optional window 5-60 first)`)
  }
}

const ncCache = new WeakMap<MslSeriesCtx, NextCandlePrediction | null>()
/** `nc.*` - the Next-Candle Oracle (analytics/nextcandle.ts predictNextCandle: Markov + Monte Carlo + Kalman/OU + confluence + chart engines + candle
 * patterns + bar physics + Renko + footprint + SMC, fused by log-odds with regime weighting) as a candle-derived, backtestable MSL namespace. It is the RAW
 * oracle: the live service additionally discounts by its own honesty-loop calibration and learned driver weights, which a replay has no history of, so
 * nc.conf() here equals the panel's raw confidence, not the discounted one. */
function ncMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= ORACLE_MIN_CANDLES
  if (s.close.length < ORACLE_MIN_CANDLES) throw new MslRuntimeError(`nc.${name}() needs at least ${ORACLE_MIN_CANDLES} closed bars - history is too thin`)
  let p = ncCache.get(s)
  if (p === undefined) {
    const all = candlesWithTime(s)
    p = predictNextCandle(all.slice(-ORACLE_EVAL_WINDOW), { asset: 'MSL', tf: tf ?? 'msl', mode: 'sim', seed: (Math.floor(all[all.length - 1].time) * 31 + all.length) % 2147483647 })
    ncCache.set(s, p)
  }
  if (!p) throw new MslRuntimeError(`nc.${name}() - the oracle could not form a read on this series`)
  const lean = p.direction === 'call' ? 1 : p.direction === 'put' ? -1 : 0
  switch (name) {
    case 'pUp': return p.pUp
    case 'pDown': return 1 - p.pUp
    case 'side': return p.direction
    case 'conf': return p.rawConfidence
    case 'regime': return p.regime
    case 'move': return p.expectedMove
    case 'moveAtr': return p.atr > 0 ? p.expectedMove / p.atr : 0
    case 'rangeLow': return p.range.low
    case 'rangeHigh': return p.range.high
    case 'bodyRatio': return p.bodyRatio
    case 'closePos': return p.closePos
    case 'type': return p.expectedCandleType
    case 'active': return p.driversActive
    case 'agree': {
      if (!lean) return 0
      const d = p.drivers.filter((x) => x.pUp !== 0.5)
      return d.length ? d.filter((x) => (x.pUp > 0.5 ? 1 : -1) === lean).length / d.length : 0
    }
    case 'driver': {
      const key = String(args[0] ?? '').toLowerCase()
      const d = p.drivers.find((x) => x.name.toLowerCase().includes(key))
      return d ? d.pUp : 0.5
    }
    default: throw new MslRuntimeError(`unknown nc method "nc.${name}(...)" - use ok/pUp/pDown/side/conf/regime/move/moveAtr/rangeLow/rangeHigh/bodyRatio/closePos/type/active/agree/driver("name")`)
  }
}

const learnCache = new WeakMap<MslSeriesCtx, LearnRead>()
/** `learn.*` - pattern DISCOVERY with a held-out validation slice (analytics/discover.ts). Candle-derived, backtestable. */
function learnMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= DISCOVER_MIN_BARS
  if (s.close.length < DISCOVER_MIN_BARS) throw new MslRuntimeError(`learn.${name}() needs at least ${DISCOVER_MIN_BARS} closed bars - history is too thin`)
  let r = learnCache.get(s)
  if (!r) {
    r = readLearn(seriesToCandles(s))
    learnCache.set(s, r)
  }
  if (!r.ok) throw new MslRuntimeError(`learn.${name}() - not enough usable bars`)
  switch (name) {
    case 'found': return r.found
    case 'tested': return r.tested
    case 'match': return r.match
    case 'side': return r.side
    case 'pattern': return r.pattern
    case 'p': return r.p
    case 'low': return r.low
    case 'n': return r.n
    case 'valP': return r.valP
    case 'valN': return r.valN
    case 'conflict': return r.conflict
    default: throw new MslRuntimeError(`unknown learn method "learn.${name}(...)" - use ok/found/tested/match/side/pattern/p/low/n/valP/valN/conflict`)
  }
}

const mktCache = new WeakMap<MslSeriesCtx, MarketRead>()
const adaptCache = new WeakMap<MslSeriesCtx, AdaptRead>()
/** `mkt.*` (understand the market) and `adapt.*` (pick the rule that has worked in this regime) - analytics/marketmind.ts. Candle-derived, backtestable. */
function mktMethod(ns: 'mkt' | 'adapt', name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= MARKETMIND_MIN_BARS
  if (s.close.length < MARKETMIND_MIN_BARS) throw new MslRuntimeError(`${ns}.${name}() needs at least ${MARKETMIND_MIN_BARS} closed bars - history is too thin`)
  let r: AdaptRead | MarketRead | undefined = (ns === 'mkt' ? mktCache : adaptCache).get(s)
  if (!r) {
    r = ns === 'mkt' ? readMarket(seriesToCandles(s)) : readAdapt(seriesToCandles(s))
    ;(ns === 'mkt' ? mktCache : adaptCache).set(s, r as never)
  }
  if (!r.ok) throw new MslRuntimeError(`${ns}.${name}() - not enough usable bars (indicator warmup)`)
  switch (name) {
    case 'regime': return r.regime
    case 'trend': return r.trend
    case 'isTrending': return r.regime === 'trend_up' || r.regime === 'trend_down'
    case 'isReverting': return r.regime === 'revert'
    case 'isChop': return r.regime === 'chop'
    case 'strength': return r.strength
    case 'vr': return r.vr
    case 'ac': return r.ac
    case 'vol': return r.vol
    case 'volRatio': return r.volRatio
    case 'conf': return r.confidence
  }
  if (ns === 'adapt') {
    const a = r as AdaptRead
    switch (name) {
      case 'mode': return a.mode
      case 'side': return a.side
      case 'p': return a.p
      case 'low': return a.low
      case 'n': return a.n
      case 'pFollow': return a.pFollow
      case 'pFade': return a.pFade
      case 'pTrend': return a.pTrend
    }
  }
  throw new MslRuntimeError(`unknown ${ns} method "${ns}.${name}(...)" - use ok/regime/trend/isTrending/isReverting/isChop/strength/vr/ac/vol/volRatio/conf${ns === 'adapt' ? '/mode/side/p/low/n/pFollow/pFade/pTrend' : ''}`)
}

const ppoCache = new WeakMap<MslSeriesCtx, PowerProbRead>()
function ppMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined, otc = false): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= POWERPROB_MIN_BARS
  if (otc && name !== 'ok') requireTicks(ctx)
  if (s.close.length < POWERPROB_MIN_BARS) throw new MslRuntimeError(`pp.${name}() needs at least ${POWERPROB_MIN_BARS} closed bars - history is too thin`)
  const cache = otc ? ppoCache : ppCache
  let r = cache.get(s)
  if (!r) {
    if (otc) {
      const cs = candlesWithTime(s)
      r = readPowerProb(cs, { footDelta: velSeriesPP(cs, requireTicks(ctx) as never).vdelta })
    } else r = readPowerProb(seriesToCandles(s))
    cache.set(s, r)
  }
  if (!r.ok) throw new MslRuntimeError(`pp.${name}() - not enough usable bars (indicator warmup / flat ATR)`)
  switch (name) {
    case 'volumeOk': return r.volumeOk
    case 'n': return r.n
    case 'pUp': return r.pUp
    case 'pDown': return r.pDown
    case 'lowUp': return r.lowUp
    case 'lowDown': return r.lowDown
    case 'base': return r.base
    case 'side': return r.side
    case 'net': return r.net
    case 'bull': return r.bull
    case 'bear': return r.bear
    case 'delta': return Number.isFinite(r.delta) ? r.delta : 0
    case 'bucket': return r.bucket
    default:
      throw new MslRuntimeError(`unknown pp method "pp.${name}(...)" - use ok/volumeOk/n/pUp/pDown/lowUp/lowDown/base/side/net/bull/bear/delta/bucket`)
  }
}

/** candles for the structural namespaces: REAL timestamps when the context carries them (so session pivots can anchor on the
 * previous UTC day), else synthetic sequential times (pivots then use their rolling-window fallback). */
function candlesWithTime(s: MslSeriesCtx): Candle[] {
  if (s.time && s.time.length === s.close.length) {
    const n = s.close.length
    const out: Candle[] = new Array(n)
    for (let i = 0; i < n; i++) out[i] = { time: s.time[i], open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i], volume: s.volume[i] }
    return out
  }
  return seriesToCandles(s)
}

/** `fib.*` - Fibonacci retracement / extension / arcs / time zones of the Auto Fibonacci overlay's swing
 * (analytics/structural.ts computeFibSeries logic; helpers in analytics/mslfib.ts). The leg = the trailing-window high and low,
 * whichever formed LATER is the leg's END (high later = up leg). The window ends on the last CLOSED bar (no look-ahead); like the
 * overlay the grid re-anchors the moment a new extreme forms. Candle-derived: works in meta_strategy_eval, Meta Trader, Omni Trader
 * AND meta_strategy_backtest. Every method takes an optional trailing swing lookback in bars (20-600, default 150).
 *   Levels   level(r, lb?)   retracement price: r 0 = leg end, 0.382/0.5/0.618/0.786, 1 = leg start, >1 beyond
 *            ext(e, lb?)     extension: e 1 = leg end, 1.272 / 1.618 = projected beyond it
 *            pos(lb?)        where price sits as a retracement ratio (0 at the end extreme, 1 at the start; <0 / >1 beyond)
 *            nearest(lb?)    the standard ratio (0,.236,.382,.5,.618,.786,1) closest to price     nearestDist(lb?)  its signed distance in ATR(14)
 *            at(r, tolAtr?, lb?)  price within tolAtr x ATR (default 0.25) of level r        goldenPocket(lb?)  price between the 0.382 and 0.618 levels
 *   Leg      dir(lb?) +1 up leg / -1 down leg    high(lb?) low(lb?)    legBars(lb?) legAtr(lb?) leg size in bars / in ATR    age(lb?) bars since the leg's end extreme
 *   Arcs     arc(r, lb?)     price of the ratio-r arc at the last bar (centred on the leg end, radius r x leg length; the plane is normalised so
 *                            the leg is a 45-degree line - a chart drawing uses screen scale, so it can differ)    arcDist(r, lb?) close - arc    arcLive(r, lb?) arc still defined (age < radius)
 *   Time     tz(unit?, lb?)  index in the Fibonacci sequence (0,1,2,3,5,8,13,21,...) of the latest time-zone line passed, measured from the leg START in units of `unit` bars (default 1)
 *            tzMult(unit?, lb?) that sequence number    tzNext(unit?, lb?) bars until the next zone line    tzOn(unit?, tol?, lb?) the last bar sits on a zone line (+/- tol bars, default 0)    tzUnit(lb?) the leg length in bars (TradingView-style unit)
 *   ok()    40+ closed bars. Fails the script closed on thin history or a degenerate (flat) swing. */
const fibCache = new WeakMap<MslSeriesCtx, Map<number, FibSwing | null>>()
const FIB_PARAMS: Record<string, string[]> = {
  level: ['r', 'lb'], ext: ['e', 'lb'], pos: ['lb'], nearest: ['lb'], nearestDist: ['lb'], at: ['r', 'tol', 'lb'], goldenPocket: ['lb'],
  dir: ['lb'], high: ['lb'], low: ['lb'], legBars: ['lb'], legAtr: ['lb'], age: ['lb'],
  arc: ['r', 'lb'], arcDist: ['r', 'lb'], arcLive: ['r', 'lb'],
  tz: ['unit', 'lb'], tzMult: ['unit', 'lb'], tzNext: ['unit', 'lb'], tzOn: ['unit', 'tol', 'lb'], tzUnit: ['lb'],
}
function fibMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= FIB_MIN_BARS
  const spec = FIB_PARAMS[name]
  if (!spec) throw new MslRuntimeError(`unknown fib method "fib.${name}(...)" - use ok/${Object.keys(FIB_PARAMS).join('/')}`)
  const p: Record<string, number | undefined> = {}
  spec.forEach((k, i) => (p[k] = numArg(args, i)))
  if (args.length > spec.length) throw new MslRuntimeError(`fib.${name}(${spec.join(', ')}) takes at most ${spec.length} argument(s), got ${args.length}`)
  const needs = (k: string): number => {
    const v = p[k]
    if (v === undefined) throw new MslRuntimeError(`fib.${name}() needs ${k}`)
    return v
  }
  const lb = p.lb === undefined ? 150 : Math.max(20, Math.min(600, Math.round(p.lb)))
  let byLb = fibCache.get(s)
  if (!byLb) fibCache.set(s, (byLb = new Map()))
  let sw = byLb.get(lb)
  if (sw === undefined) {
    sw = fibSwing(candlesWithTime(s), lb)
    byLb.set(lb, sw)
  }
  if (!sw) throw new MslRuntimeError(`fib.${name}() needs at least ${FIB_MIN_BARS} closed bars - history is too thin`)
  if (sw.diff <= 1e-9) throw new MslRuntimeError(`fib.${name}(): the swing is flat (no range) - nothing to measure`)
  switch (name) {
    case 'level': return fibRetr(sw, needs('r'))
    case 'ext': {
      const e = needs('e')
      if (e < 1) throw new MslRuntimeError('fib.ext(e): an extension ratio is >= 1 (1 = the leg end, 1.272, 1.618, ...); use level(r) for retracements')
      return fibExt(sw, e)
    }
    case 'pos': return fibPos(sw)
    case 'nearest':
    case 'nearestDist': {
      const pos = fibPos(sw)
      let best = FIB_RATIOS[0]
      for (const r of FIB_RATIOS) if (Math.abs(r - pos) < Math.abs(best - pos)) best = r
      if (name === 'nearest') return best
      return sw.atr > 1e-12 ? (sw.last - fibRetr(sw, best)) / sw.atr : 0
    }
    case 'at': {
      const tol = p.tol === undefined ? 0.25 : p.tol
      if (sw.atr <= 1e-12) return false
      return Math.abs(sw.last - fibRetr(sw, needs('r'))) <= tol * sw.atr
    }
    case 'goldenPocket': {
      const pos = fibPos(sw)
      return pos >= 0.382 && pos <= 0.618
    }
    case 'dir': return sw.up ? 1 : -1
    case 'high': return sw.hi
    case 'low': return sw.lo
    case 'legBars': return sw.legBars
    case 'legAtr': return sw.atr > 1e-12 ? sw.diff / sw.atr : 0
    case 'age': return sw.age
    case 'arc':
    case 'arcDist':
    case 'arcLive': {
      const r = needs('r')
      if (!(r > 0)) throw new MslRuntimeError(`fib.${name}(r): the arc ratio must be > 0 (0.382 / 0.5 / 0.618 are the usual ones)`)
      const a = fibArc(sw, r)
      if (name === 'arcLive') return a.live
      if (!a.live) throw new MslRuntimeError(`fib.${name}(${r}): the arc is not defined here (leg shorter than 3 bars, or the last bar is outside its radius) - gate on fib.arcLive(${r})`)
      return name === 'arc' ? a.price : sw.last - a.price
    }
    case 'tzUnit': return Math.max(1, sw.legBars)
    default: {
      const tz = fibTimeZone(sw, p.unit === undefined ? 1 : p.unit)
      if (name === 'tz') return tz.index
      if (name === 'tzMult') return tz.mult
      if (name === 'tzNext') return tz.toNext
      return tz.onZone(p.tol === undefined ? 0 : Math.max(0, p.tol))
    }
  }
}

/** `pivot.*` - floor pivot points (analytics/structural.ts computePivotSeries). With real candle timestamps spanning 2+ UTC days the
 * levels are the PREVIOUS day's (fixed for the whole day, no look-ahead); otherwise a rolling `period`-bar window ending on the previous
 * bar anchors them. Candle-derived, backtestable. Optional first arg = variant 0 classic | 1 fibonacci | 2 camarilla | 3 woodie (default 0);
 * optional second = rolling period (10-500, default 60).
 *   pp() r1() r2() r3() s1() s2() s3()   the levels        above()   how many of the seven levels price is above (0-7)
 *   nearest()   price of the closest level      nearestDist()   signed distance close - nearest, in ATR(14)      mode()   "session" | "rolling"      ok() */
const pivotCache = new WeakMap<MslSeriesCtx, Map<string, ReturnType<typeof readPivots>>>()
function pivotMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  const variant = numArg(args, 0) ?? 0
  const period = numArg(args, 1) ?? 60
  const key = `${variant}|${period}`
  let byKey = pivotCache.get(s)
  if (!byKey) pivotCache.set(s, (byKey = new Map()))
  let m = byKey.get(key)
  if (m === undefined) {
    m = readPivots(candlesWithTime(s), variant, period)
    byKey.set(key, m)
  }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`pivot.${name}() has no levels yet (needs 12+ bars and, in rolling mode, a full window - or a prior UTC day in session mode)`)
  const levels = [m.s3, m.s2, m.s1, m.pp, m.r1, m.r2, m.r3]
  const last = s.close[s.close.length - 1]
  switch (name) {
    case 'pp': return m.pp
    case 'r1': return m.r1
    case 'r2': return m.r2
    case 'r3': return m.r3
    case 's1': return m.s1
    case 's2': return m.s2
    case 's3': return m.s3
    case 'above': return levels.filter((l) => last > l).length
    case 'nearest':
    case 'nearestDist': {
      let best = levels[0]
      for (const l of levels) if (Math.abs(l - last) < Math.abs(best - last)) best = l
      if (name === 'nearest') return best
      return m.atr > 1e-12 ? (last - best) / m.atr : 0
    }
    case 'mode': return m.mode
    default:
      throw new MslRuntimeError(`unknown pivot method "pivot.${name}(...)" - use ok/pp/r1/r2/r3/s1/s2/s3/above/nearest/nearestDist/mode`)
  }
}

/** `vol.*` - ATR volatility state, to trade MODERATE volatility and skip dead or frantic markets. Everything is relative to the pair's OWN
 * recent ATR history (percentile rank), so "low"/"high" mean the same on forex, crypto and OTC. Candle-derived, backtestable.
 * Optional first arg = ATR period (2-100, default 14) on methods that read the ATR; `lb` = history window for the rank (30-1000, default 200).
 *   atr(period?)         the ATR in price units      atrPct(period?)   ATR as % of price
 *   rank(period?, lb?)   percentile rank 0..1 of the current ATR inside the last lb ATR values (0.5 = typical)
 *   low(lo?, period?, lb?) / high(hi?, ...) / moderate(lo?, hi?, period?, lb?)   rank < lo (default 0.25) / rank > hi (default 0.75) / lo <= rank <= hi
 *   ratio(fast?, slow?)  ATR(fast)/ATR(slow) (defaults 5, 30): > 1 volatility expanding, < 1 contracting
 *   barRatio(offset?)    that closed bar's range / ATR(14) (offset -1 = latest, default): how oversized the bar is
 *   ok()                 60+ closed bars (history for the rank needs 30+ valid ATR values)
 * The 25 / 75 percentile bands are conventions, not tuned values: check them in a backtest on YOUR pair and expiry. */
const volCache = new WeakMap<MslSeriesCtx, Map<string, ReturnType<typeof readVol>>>()
function volMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  if (name === 'ok') return s.close.length >= VOL_MIN_BARS && readVolCached(s, 14, 200, 5, 30) !== null
  if (s.close.length < VOL_MIN_BARS) throw new MslRuntimeError(`vol.${name}() needs at least ${VOL_MIN_BARS} closed bars - history is too thin`)
  switch (name) {
    case 'atr':
    case 'atrPct': {
      const m = readVolCached(s, numArg(args, 0) ?? 14, 200, 5, 30)
      if (!m) throw new MslRuntimeError(`vol.${name}(): ATR not available yet`)
      return name === 'atr' ? m.atr : m.atrPct
    }
    case 'rank': {
      const m = readVolCached(s, numArg(args, 0) ?? 14, numArg(args, 1) ?? 200, 5, 30)
      if (!m) throw new MslRuntimeError('vol.rank(): not enough ATR history yet (needs 30+ valid ATR values in the window)')
      return m.rank
    }
    case 'low':
    case 'high':
    case 'moderate': {
      const lo = name === 'high' ? 0.25 : numArg(args, 0) ?? 0.25
      const hi = name === 'high' ? numArg(args, 0) ?? 0.75 : name === 'moderate' ? numArg(args, 1) ?? 0.75 : 0.75
      const pi = name === 'moderate' ? 2 : 1
      const m = readVolCached(s, numArg(args, pi) ?? 14, numArg(args, pi + 1) ?? 200, 5, 30)
      if (!m) throw new MslRuntimeError(`vol.${name}(): not enough ATR history yet (needs 30+ valid ATR values in the window)`)
      if (name === 'low') return m.rank < lo
      if (name === 'high') return m.rank > hi
      if (!(lo >= 0 && hi <= 1 && lo < hi)) throw new MslRuntimeError('vol.moderate(lo, hi): need 0 <= lo < hi <= 1')
      return m.rank >= lo && m.rank <= hi
    }
    case 'ratio': {
      const m = readVolCached(s, 14, 200, numArg(args, 0) ?? 5, numArg(args, 1) ?? 30)
      if (!m) throw new MslRuntimeError('vol.ratio(): ATR not available yet')
      return m.ratio
    }
    case 'barRatio': {
      const m = readVolCached(s, 14, 200, 5, 30)
      if (!m || m.atr <= 1e-12) throw new MslRuntimeError('vol.barRatio(): ATR not available yet')
      const off = Math.trunc(numArg(args, 0) ?? -1)
      const i = s.close.length + off
      if (i < 0 || i >= s.close.length) throw new MslRuntimeError(`vol.barRatio(${off}) out of range`)
      return (s.high[i] - s.low[i]) / m.atr
    }
    default:
      throw new MslRuntimeError(`unknown vol method "vol.${name}(...)" - use ok/atr/atrPct/rank/low/high/moderate/ratio/barRatio`)
  }
}
function readVolCached(s: MslSeriesCtx, period: number, lookback: number, fast: number, slow: number) {
  const key = `${period}|${lookback}|${fast}|${slow}`
  let byKey = volCache.get(s)
  if (!byKey) volCache.set(s, (byKey = new Map()))
  let m = byKey.get(key)
  if (m === undefined) {
    m = readVol(seriesToCandles(s), period, lookback, fast, slow)
    byKey.set(key, m)
  }
  return m
}

/** `amd.*` - ACCUMULATION / MANIPULATION / DISTRIBUTION (ICT "Power of 3") phase detector (analytics/mslamd.ts), a causal state machine on
 * CLOSED candles: a tight consolidation box (accumulation) -> a poke beyond one side that is reclaimed within 4 bars (manipulation, the false
 * break / liquidity grab) -> a close beyond the OPPOSITE edge (distribution, the real move, opposite the sweep). Candle-derived: works in
 * meta_strategy_eval, Meta Trader, Omni Trader AND meta_strategy_backtest. Needs 120+ closed bars. An optional first numeric arg picks the box source:
 *   0 (default) "structure": the most recent qualifying consolidation anywhere in the trailing window - works on any asset incl. OTC
 *   1 "session": the UTC-day ASIA range (00:00-08:00) is the box; only bars from 08:00 UTC on can sweep it (London) and distribute (New York).
 *     Needs real candle timestamps and the whole Asia session inside the history; meaningful for real FX/crypto sessions, NOT OTC instruments.
 *   phase()  STRING "none" | "accumulation" | "manipulation" | "distribution"      stage()   0 none / 1 accumulation / 2 manipulation / 3 distribution
 *   accumulating()  manipulating()  distributing()   booleans
 *   dir()    +1 bullish / -1 bearish: the expected (manipulation) or realised (distribution) real-move direction, opposite the sweep; 0 before any sweep
 *   sweepSide()  +1 the box high was swept / -1 the box low / 0      returned()  manipulation only: price has closed back inside the box (reclaim done)
 *   breakout()   +1 / -1 a breach that was NOT reclaimed in time (a genuine breakout; phase is "none") / 0
 *   age()        bars since the current phase began      sweepDepth()  how far past the box the sweep went, in ATR
 *   moveAtr()    distribution: how far the close is beyond the opposite box edge, in ATR (positive = with dir)
 *   boxHigh() boxLow() boxBars()   the box      ok()  120+ bars (and, in session mode, real timestamps + the full Asia session in history)
 * The cycle is dropped when it stalls (no distribution within 15 bars of the reclaim), fails (price re-breaches the sweep side, or closes back
 * through the sweep extreme after distributing) or ages out (30 bars after distribution began). Fixed thresholds (box compression <= 0.65 of the
 * prior 40 bars' true range, box range <= 2.5 prior ATR, sweep > 0.1 ATR beyond the box) - they are conventions, not tuned values. */
const amdCache = new WeakMap<MslSeriesCtx, Map<number, AmdRead | null>>()
function amdMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  const modeArg = numArg(args, 0)
  const mode = modeArg === 1 ? 1 : 0
  if (modeArg !== undefined && modeArg !== 0 && modeArg !== 1) throw new MslRuntimeError(`amd.${name}(mode): mode is 0 (structure) or 1 (session), got ${modeArg}`)
  const hasTime = !!s.time && s.time.length === s.close.length
  let byMode = amdCache.get(s)
  if (!byMode) amdCache.set(s, (byMode = new Map()))
  let m = byMode.get(mode)
  if (m === undefined) {
    m = mode === 1 && !hasTime ? null : readAmd(candlesWithTime(s), mode)
    byMode.set(mode, m)
  }
  if (name === 'ok') return m !== null
  if (!m) {
    throw new MslRuntimeError(
      mode === 1 && !hasTime
        ? `amd.${name}(1): session mode needs candle timestamps, which this evaluation context does not carry`
        : `amd.${name}() needs at least ${AMD_MIN_BARS} closed bars - history is too thin`,
    )
  }
  switch (name) {
    case 'phase': return m.phase
    case 'stage': return m.phase === 'accumulation' ? 1 : m.phase === 'manipulation' ? 2 : m.phase === 'distribution' ? 3 : 0
    case 'accumulating': return m.phase === 'accumulation'
    case 'manipulating': return m.phase === 'manipulation'
    case 'distributing': return m.phase === 'distribution'
    case 'dir': return m.dir
    case 'sweepSide': return m.sweepSide
    case 'returned': return m.returned
    case 'breakout': return m.breakout
    case 'age': return m.age
    case 'sweepDepth': return m.sweepDepth
    case 'moveAtr': return m.moveAtr
    case 'boxHigh': return m.boxHigh
    case 'boxLow': return m.boxLow
    case 'boxBars': return m.boxBars
    default:
      throw new MslRuntimeError(`unknown amd method "amd.${name}(...)" - use ok/phase/stage/accumulating/manipulating/distributing/dir/sweepSide/returned/breakout/age/sweepDepth/moveAtr/boxHigh/boxLow/boxBars`)
  }
}

/** `ww.*` - WEIS WAVE (analytics/weiswave.ts): price cut into up/down waves, volume summed per wave, read as effort vs result. Args: (mode, thr, tf) all optional;
 * mode "atr" (default; reversal = thr x ATR14, default 1) or "close" (close-to-close direction). e.g. ww.weak("close") ww.dir(1.5, "15m") ww.dir("atr", 0.8, "5m").
 *   ok() dir() "call"/"put"/"none" strength() 0..100 reason() text   weak() strong() absorption() shortening() hot() newExtreme() volumeOk() booleans
 *   waveDir() +1/-1 waveVol() waveBars() waveMove() (ATR) volRatio() effortRatio() prevVol() prevMove() count() */
const wwCache = new WeakMap<MslSeriesCtx, Map<string, WwRead | null>>()
function wwMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  let mode: 'atr' | 'close' = 'atr', thr: number | undefined
  for (const a of args) { if (a === 'close' || a === 'atr') mode = a; else if (typeof a === 'number') thr = a }
  let per = wwCache.get(s)
  if (!per) { per = new Map(); wwCache.set(s, per) }
  const key = `${mode}|${thr ?? ''}`
  let m = per.get(key)
  if (m === undefined) { m = readWeisWave(candlesWithTime(s), { mode, thr }); per.set(key, m) }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`ww.${name}() needs at least ${WW_MIN_BARS} closed bars and a few waves - history is too thin (check ww.ok() first)`)
  const num = (x: number) => (Number.isFinite(x) ? x : 0)
  switch (name) {
    case 'dir': return m.direction
    case 'strength': return m.strength
    case 'reason': return m.reason
    case 'weak': return m.weak
    case 'strong': return m.strong
    case 'absorption': return m.absorption
    case 'shortening': return m.shortening
    case 'hot': return m.hot
    case 'newExtreme': return m.newExtreme
    case 'volumeOk': return m.volumeOk
    case 'waveDir': return m.cur.dir
    case 'waveVol': return m.cur.volume
    case 'waveBars': return m.cur.bars
    case 'waveMove': return m.cur.moveAtr
    case 'volRatio': return num(m.volRatio)
    case 'effortRatio': return num(m.effortRatio)
    case 'prevVol': return m.prevSame ? m.prevSame.volume : 0
    case 'prevMove': return m.prevSame ? m.prevSame.moveAtr : 0
    case 'count': return m.count
    default:
      throw new MslRuntimeError(`unknown ww method "ww.${name}(...)" - use ok/dir/strength/reason/weak/strong/absorption/shortening/hot/newExtreme/volumeOk/waveDir/waveVol/waveBars/waveMove/volRatio/effortRatio/prevVol/prevMove/count`)
  }
}

/** `wyckoff.*` - WYCKOFF accumulation / distribution SCHEMATIC reader (analytics/mslwyckoff.ts): a clear prior trend -> a climax bar -> a sideways
 * range -> spring (accumulation) / upthrust (distribution) -> SOS / SOW -> LPS / LPSY -> markup / markdown, with phases A-E. Candle-derived (volume
 * is used only when it varies; `volumeOk()` says whether it did). Needs 150+ closed bars. Detects the SHAPE only - no edge is claimed.
 *   schematic() STRING "none"|"accumulation"|"distribution"   phase() STRING "none"|"A".."E"   stage() 0 none / 1..5 = A..E
 *   accumulation() distribution()   booleans      dir() +1 / -1 / 0
 *   support() resistance() rangeBars() priorTrend() (ATR, signed)   sinceRange() bars since the range ended
 *   climax() spring() upthrust() sos() sow() lps() lpsy()   booleans      volumeOk()   ok()   150+ bars */
const wyckoffCache = new WeakMap<MslSeriesCtx, WyckoffRead | null>()
function wyckoffMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  let m = wyckoffCache.get(s)
  if (m === undefined) {
    m = readWyckoff(candlesWithTime(s))
    wyckoffCache.set(s, m)
  }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`wyckoff.${name}() needs at least ${WYCKOFF_MIN_BARS} closed bars - history is too thin`)
  switch (name) {
    case 'schematic': return m.schematic
    case 'phase': return m.phase
    case 'stage': return m.phase === 'none' ? 0 : m.phase.charCodeAt(0) - 64
    case 'accumulation': return m.schematic === 'accumulation'
    case 'distribution': return m.schematic === 'distribution'
    case 'dir': return m.dir
    case 'support': return m.support
    case 'resistance': return m.resistance
    case 'rangeBars': return m.rangeBars
    case 'priorTrend': return m.priorTrendAtr
    case 'sinceRange': return m.sinceRange
    case 'climax': return m.climax
    case 'spring': return m.spring
    case 'upthrust': return m.upthrust
    case 'sos': return m.sos
    case 'sow': return m.sow
    case 'lps': return m.lps
    case 'lpsy': return m.lpsy
    case 'volumeOk': return m.volumeOk
    default:
      throw new MslRuntimeError(`unknown wyckoff method "wyckoff.${name}(...)" - use ok/schematic/phase/stage/accumulation/distribution/dir/support/resistance/rangeBars/priorTrend/sinceRange/climax/spring/upthrust/sos/sow/lps/lpsy/volumeOk`)
  }
}

/** `pv.*` - PRICE / VOLUME relationship readers (analytics/mslpv.ts) over the last n closed bars (n = first arg, default 30, 10-120). Candle-derived:
 * works in meta_strategy_eval, the traders AND meta_strategy_backtest. Gate every script on `pv.volumeOk()` - OTC and some feeds carry flat or
 * missing volume, and then every reader returns 0 instead of inventing a relationship. Describes the CURRENT window; no predictive edge is claimed.
 *   ok() 40+ bars   volumeOk() volume varies (not flat / mostly zero)
 *   corrRet(n?) corr(signed bar change, volume)   corrAbs(n?) corr(|bar change|, volume)   corrLevel(n?) corr(close level, volume) (trend-dominated)
 *   relVol(n?) last 3 bars' volume / mean of the n before   tilt(n?) up-bar volume share minus down-bar volume share, -1..+1
 *   effort() last bar's relative volume / relative range (> 1 absorption, < 1 easy movement) */
const pvCache = new WeakMap<MslSeriesCtx, Map<number, PvRead | null>>()
function pvMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  const n = args.length ? Math.max(10, Math.min(120, Math.round(asNum(args[0])))) : 30
  let byN = pvCache.get(s)
  if (!byN) { byN = new Map(); pvCache.set(s, byN) }
  let m = byN.get(n)
  if (m === undefined) {
    m = readPv({ close: s.close, high: s.high, low: s.low, volume: s.volume }, n)
    byN.set(n, m)
  }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`pv.${name}() needs at least ${PV_MIN_BARS} closed bars - history is too thin`)
  switch (name) {
    case 'volumeOk': return m.volumeOk
    case 'corrRet': return m.corrRet
    case 'corrAbs': return m.corrAbs
    case 'corrLevel': return m.corrLevel
    case 'relVol': return m.relVol
    case 'tilt': return m.tilt
    case 'effort': return m.effort
    default:
      throw new MslRuntimeError(`unknown pv method "pv.${name}(...)" - use ok/volumeOk/corrRet/corrAbs/corrLevel/relVol/tilt/effort`)
  }
}

/** `cnn.*` - a small 1-D CONVOLUTIONAL NETWORK trained on closed candles (analytics/mslcnn.ts: pure TypeScript, no framework, numpy-style conv/relu/maxpool/dense + Adam).
 * It reads the last `window` bars as shape channels and learns P(close[t+horizon] > close[t]). CAUSAL + HONEST: trains only on settled samples, holds the newest 20% (by time) out,
 * re-fits from fixed seeds every `refit` bars and reuses the weights in between. Candle-derived: works live, in panels, the traders AND the backtester (needs candle times).
 * EVERY method takes the same optional numbers first: (horizon 1-10 = 1, window 16-64 = 32, epochs 3-40 = 10, refit 5-100 bars = 25, mode 0-2 = 0).
 * MODE 0 basic = this pair's last ~240 bars, 4 channels, one net.   MODE 1 deep = this pair's stored history (up to 1200 bars), 8 channels (+ volume, hour, trend), an ensemble of 3 nets.
 * MODE 2 pooled = deep + up to 7 peer pairs of the same class on the same timeframe, ONE shared model per timeframe (a panel fits once for the whole universe).
 *   ok()   enough history        prob(...) P(up), 0..1       dir(...) +1 if prob >= 0.55, -1 if <= 0.45, else 0       conf(...) 40..90 from |prob - 0.5|
 *   valAcc(...) held-out accuracy at the last fit   valN(...) held-out count   pValue(...) chance of that accuracy on a coin flip (one-sided)   ece(...) held-out calibration error (0 = "60% up" means 60%)
 *   trainN(...) training samples   loss(...) final training loss   age(...) bars since the last fit
 *   honest(...) true when valN >= 30 AND pValue <= 0.05 - the net beat a coin on bars it never trained on, by more than luck usually allows   calibrated(...) true when ece <= 0.10
 * A small net is a high-variance PATTERN FITTER: the honest gate still passes ~5% of the time on pure noise (and more when you scan many pairs), so confirm in Walk-Forward. Modes 1-2 give
 * a far larger held-out set (hundreds of bars), which is what makes the gate meaningful. */
function cnnMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  const num = (i: number, d: number, lo: number, hi: number): number => { const v = args[i]; return typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d }
  const cfg: CnnConfig = { horizon: num(0, CNN_DEFAULTS.horizon, 1, 10), window: num(1, CNN_DEFAULTS.window, 16, 64), epochs: num(2, CNN_DEFAULTS.epochs, 3, 40), refit: num(3, CNN_DEFAULTS.refit, 5, 100), mode: num(4, 0, 0, 2) }
  const n = s.close.length
  if (name === 'ok') return n >= cnnMinBars(cfg) && !!s.time && s.time.length === n
  if (!s.time || s.time.length !== n) throw new MslRuntimeError(`cnn.${name}() needs candle times, which are not available here`)
  if (n < cnnMinBars(cfg)) throw new MslRuntimeError(`cnn.${name}() needs at least ${cnnMinBars(cfg)} closed bars for window ${cfg.window}, horizon ${cfg.horizon}, mode ${cfg.mode} - history is too thin`)
  const r: CnnRead | null = readCnn(s.asset ?? '', { time: s.time, open: s.open, high: s.high, low: s.low, close: s.close, volume: s.volume }, cfg)
  if (!r) throw new MslRuntimeError(`cnn.${name}() could not train - fewer than 50 usable samples (flat prices?)`)
  switch (name) {
    case 'prob': return r.prob
    case 'dir': return r.prob >= 0.55 ? 1 : r.prob <= 0.45 ? -1 : 0
    case 'conf': return Math.max(40, Math.min(90, Math.round(50 + Math.abs(r.prob - 0.5) * 100)))
    case 'valAcc': return r.fit.valAcc
    case 'valN': return r.fit.valN
    case 'pValue': return r.fit.pValue
    case 'ece': return r.fit.ece
    case 'trainN': return r.fit.trainN
    case 'loss': return r.fit.loss
    case 'age': return r.age
    case 'honest': return r.fit.valN >= HONEST_MIN_N && r.fit.pValue <= HONEST_P
    case 'calibrated': return r.fit.ece <= 0.1
    default: throw new MslRuntimeError(`unknown cnn method "cnn.${name}(...)" - use ok/prob/dir/conf/valAcc/valN/pValue/ece/trainN/loss/age/honest/calibrated`)
  }
}

/** `sig.*` - HOW MANY BARS AGO did this script's own signal fire? The script is re-run on the series with its newest j bars removed (the same replay the backtester does), so
 * a panel or strategy can demand a FRESH signal instead of acting on a pattern that is already several bars old.
 *   started(k?) how long the CURRENT uninterrupted same-side signal has been on: 0 = it began on this bar, 3 = began 3 bars ago, -1 = no signal now (capped at k) - for patterns that keep firing several bars
 *   age(k?)  bars since `call when` / `put when` last fired: 0 = on the newest closed bar, 99 = none within the last k bars (k 1-30, default 10)
 *   callAge(k?) / putAge(k?)  the same for one side         dir(j?) the signal j bars ago: 1 call, -1 put, 0 none (j 0-30, default 0)
 *   fresh(maxAge?, k?)  true when the signal fired within the last maxAge bars (default 1 = this bar or the one before)       count(k?)  how many of the last k+1 bars fired
 * Inside the replay itself `sig.*` reads neutral (age 0, fresh true), so a script can gate on it - `call when raw and sig.age() <= 2` - and `sig.age()` then measures how old `raw` is.
 * Works for CANDLE-DERIVED scripts (ind.*, ohlc, pat.*, smcx.*, cnn.* ...). Verdict sources, other timeframes, partner pairs, ticks and since()/streak() are not replayed - a script that
 * uses them makes sig.* fail with the replay's own error rather than guess. Cost: k + 1 extra runs of the script, shared by every sig.* call in the same evaluation. */
function sigMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const num = (i: number, d: number, lo: number, hi: number): number => { const v = args[i]; return typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d }
  if (ctx.inReplay) {
    switch (name) { case 'won': return true; case 'winRate': return 100; case 'fresh': return true; case 'dir': case 'started': case 'age': case 'callAge': case 'putAge': case 'count': return 0; default: throw new MslRuntimeError(`unknown sig method "sig.${name}(...)" - use age/callAge/putAge/dir/started/fresh/count`) }
  }
  if (name === 'won' || name === 'winRate') {
    if (!ctx.selfReplay) throw new MslRuntimeError(`sig.${name}() needs the evaluated series with candle times, which this context does not carry`)
    const n = num(0, 2, 1, 20), lookback = num(1, 300, 5, 600)
    const key = `${name}:${n}:${lookback}`
    const hit = ctx.sigOut?.get(key)
    if (hit !== undefined) return name === 'won' ? hit === 1 : hit
    const cl = ctx.series?.close
    if (!cl) throw new MslRuntimeError(`sig.${name}() needs the evaluated series`)
    const L = cl.length
    let settled = 0, wins = 0, errs = 0, tried = 0, firstErr = ''
    for (let j = 1; j <= lookback && settled < n && L - 1 - j >= 60; j++) {
      const r = ctx.selfReplay(j); tried++
      if (r.error) { errs++; if (!firstErr) firstErr = r.error; continue }
      if (r.direction === 'none') continue
      const h = Math.max(1, Math.round(((r.expiryMin ?? 1) * 60) / (r.barSec || 60)))
      if (j < h) continue // not yet settled
      const entry = cl[L - 1 - j], exit = cl[L - 1 - (j - h)]
      settled++
      if ((r.direction === 'call' && exit > entry) || (r.direction === 'put' && exit < entry)) wins++
    }
    if (tried > 0 && errs === tried) throw new MslRuntimeError(`sig.${name}() cannot replay this script (it uses something that is not candle-derived, or the history is too thin): ${firstErr}`)
    // fewer than n settled signals in the lookback = no proof yet -> gate stays shut
    const out = name === 'won' ? (settled >= n && wins === settled ? 1 : 0) : (settled ? Math.round((wins / settled) * 100) : 0)
    ;(ctx.sigOut ??= new Map()).set(key, out)
    return name === 'won' ? out === 1 : out
  }
  if (!['age', 'callAge', 'putAge', 'dir', 'started', 'fresh', 'count'].includes(name)) throw new MslRuntimeError(`unknown sig method "sig.${name}(...)" - use age/callAge/putAge/dir/started/fresh/count`)
  if (!ctx.selfReplay) throw new MslRuntimeError(`sig.${name}() needs the evaluated series with candle times, which this context does not carry`)
  const k = name === 'dir' ? num(0, 0, 0, 30) : name === 'fresh' ? Math.max(num(1, 10, 1, 30), num(0, 1, 0, 30)) : num(0, 10, 1, 30)
  const kk = k
  let scan = ctx.sigScan?.get(kk)
  if (!scan) {
    const dirs: number[] = []; let errors = 0; let firstError = ''
    const maxJ = Math.min(kk, (ctx.series?.close.length ?? 0) - 60)
    for (let j = 0; j <= Math.max(0, maxJ); j++) {
      const r = ctx.selfReplay(j)
      if (r.error) { errors++; if (!firstError) firstError = r.error; dirs.push(0) } else dirs.push(r.direction === 'call' ? 1 : r.direction === 'put' ? -1 : 0)
    }
    scan = { dirs, errors, firstError }
    ;(ctx.sigScan ??= new Map()).set(kk, scan)
  }
  if (scan.errors === scan.dirs.length) throw new MslRuntimeError(`sig.${name}() cannot replay this script (it uses something that is not candle-derived, or the history is too thin): ${scan.firstError}`)
  const first = (want: number): number => { for (let j = 0; j < scan!.dirs.length && j <= k; j++) { if (want === 0 ? scan!.dirs[j] !== 0 : scan!.dirs[j] === want) return j } return 99 }
  switch (name) {
    case 'age': return first(0)
    case 'callAge': return first(1)
    case 'putAge': return first(-1)
    case 'dir': return scan.dirs[Math.min(k, scan.dirs.length - 1)] ?? 0
    case 'started': { const d0 = scan.dirs[0]; if (!d0) return -1; let r = 0; while (r + 1 < scan.dirs.length && r + 1 <= k && scan.dirs[r + 1] === d0) r++; return r }
    case 'fresh': return first(0) <= num(0, 1, 0, 30)
    default: return scan.dirs.slice(0, k + 1).filter((d) => d !== 0).length
  }
}

/** `smcx.*` - the three SMC CONTEXT concepts as candle-derived primitives (analytics/mslsmcx.ts): equal highs/lows pools, rejection blocks,
 * inducement. Works in meta_strategy_eval, the traders AND meta_strategy_backtest (unlike the bare `smc:<KIND>` verdict sources, which read
 * none in a backtest). Needs 60+ closed bars with real timestamps.
 *   ok()
 *   eqhNear(k?) / eqlNear(k?)   an unswept equal-highs pool above / equal-lows pool below within k ATR of price (default 1)
 *   eqhDist() / eqlDist()       ATR distance to that pool (99 when none)      eqhTouches() / eqlTouches()  swing touches in the pool (0 when none)
 *   rejBull() / rejBear()       a still-valid bullish / bearish rejection block exists (not closed through)
 *   rejBullIn() / rejBearIn()   price is currently inside that block's wick zone       rejAgo(dir?)  bars since the newest block of dir ("bull"|"bear"), 99 when none
 *   idmBull(n?) / idmBear(n?)   an inducement take in that direction within the last n bars (default 3, max 10)
 *   idmAgo(dir)                 bars since the newest take of dir ("bull"|"bear"), 99 when none
 *   pdOk() / pdPos() / pdSpanAtr()   the dealing range between the latest confirmed swing high and low (>= 1.5 ATR wide): pdPos 0 = range low (deep
 *                               discount), 0.5 = equilibrium, 1 = range high (deep premium), not clamped; premium(k?) = pdPos > k, discount(k?) = pdPos < k (k default 0.5)
 *   mitBull()/mitBear()  a still-valid MITIGATION block: after a lower low (higher high), a swing low (high) FAILS to undercut (exceed) it and a close breaks
 *                               the intervening swing high (low) within 30 bars; the block = the last opposing candle before the break (its full range)
 *   propBull()/propBear()       a PROPULSION block: a >= 0.7 ATR candle that taps an unviolated same-direction order block and closes beyond it (zone = its body)
 *   mitBullIn()/mitBearIn()/propBullIn()/propBearIn()  price inside that zone      mitAgo(dir)/propAgo(dir)  bars since it completed (99 = none)
 *   viBull(minAtr?)/viBear(minAtr?)  an unfilled VOLUME IMBALANCE (bodies do not touch, wicks overlap) of >= minAtr ATR (default 0.05) within 40 bars;
 *                               viBullIn/viBearIn(minAtr?), viAgo(dir, minAtr?), viSizeAtr(dir, minAtr?)
 *   judasBull(session?, k?)/judasBear(session?, k?)  JUDAS SWING at the session open (0 day open 00:00 UTC, 1 London 07:00 (default), 2 New York 12:00): a fake
 *                               move >= 0.75 ATR one way inside 3 hours, then a close back through the open; bull = fake down then up; true within k bars (default 6)
 *                               of the reclaim; judasAgo(session?) bars since (99 = none). Needs timestamps.
 *   soupBull(period?, k?)/soupBear(period?, k?)  TURTLE SOUP: a bar takes out the lowest low (highest high) of the prior period bars (default 20, extreme >= 4 bars
 *                               old) and closes back inside, within the last k bars (default 1); soupAgo(dir, period?) bars since (99 = none) */
const smcxCache = new WeakMap<MslSeriesCtx, SmcxRead | null>()
const smcxCandlesCache = new WeakMap<MslSeriesCtx, Candle[]>()
const smcxBlocksCache = new WeakMap<MslSeriesCtx, Map<number, BlockRead | null>>()
const smcxMiscCache = new WeakMap<MslSeriesCtx, Map<string, unknown>>()
function smcxCandles(s: MslSeriesCtx): Candle[] {
  let c = smcxCandlesCache.get(s)
  if (!c) {
    const n = s.close.length
    const hasTime = !!s.time && s.time.length === n
    c = new Array(n)
    for (let i = 0; i < n; i++) c[i] = { time: hasTime ? s.time![i] : i, open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i], volume: s.volume[i] }
    smcxCandlesCache.set(s, c)
  }
  return c
}
function smcxMemo<T>(s: MslSeriesCtx, key: string, f: () => T): T {
  let m = smcxMiscCache.get(s)
  if (!m) { m = new Map(); smcxMiscCache.set(s, m) }
  if (!m.has(key)) m.set(key, f())
  return m.get(key) as T
}
function smcxMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  let m = smcxCache.get(s)
  if (m === undefined) {
    const n = s.close.length
    const hasTime = !!s.time && s.time.length === n
    const candles: Candle[] = new Array(n)
    for (let i = 0; i < n; i++) candles[i] = { time: hasTime ? s.time![i] : i, open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i], volume: s.volume[i] }
    m = readSmcx(candles)
    smcxCache.set(s, m)
  }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`smcx.${name}() needs at least ${SMCX_MIN_BARS} closed bars - history is too thin`)
  const dirArg = (): 'bull' | 'bear' => {
    const d = args.length ? String(args[0]).toLowerCase() : ''
    if (d === 'bull' || d === 'bear') return d
    throw new MslRuntimeError(`smcx.${name}() needs "bull" or "bear"`)
  }
  const win = (): number => (args.length ? Math.max(0, Math.min(10, Math.round(asNum(args[0])))) : 3)
  switch (name) {
    case 'eqhNear': return !!m.eqh && m.eqh.distAtr <= (args.length ? asNum(args[0]) : 1)
    case 'eqlNear': return !!m.eql && m.eql.distAtr <= (args.length ? asNum(args[0]) : 1)
    case 'eqhDist': return m.eqh ? m.eqh.distAtr : 99
    case 'eqlDist': return m.eql ? m.eql.distAtr : 99
    case 'eqhTouches': return m.eqh ? m.eqh.touches : 0
    case 'eqlTouches': return m.eql ? m.eql.touches : 0
    case 'rejBull': return m.rejBull !== null
    case 'rejBear': return m.rejBear !== null
    case 'rejBullIn': return !!m.rejBull && m.rejBull.inZone
    case 'rejBearIn': return !!m.rejBear && m.rejBear.inZone
    case 'rejAgo': { const d = dirArg(); const r = d === 'bull' ? m.rejBull : m.rejBear; return r ? r.barsAgo : 99 }
    case 'idmBull': return m.idmBull !== null && m.idmBull <= win()
    case 'idmBear': return m.idmBear !== null && m.idmBear <= win()
    case 'mitBull': case 'mitBear': case 'mitBullIn': case 'mitBearIn': case 'mitAgo':
    case 'propBull': case 'propBear': case 'propBullIn': case 'propBearIn': case 'propAgo':
    case 'viBull': case 'viBear': case 'viBullIn': case 'viBearIn': case 'viAgo': case 'viSizeAtr': {
      const isVi = name.startsWith('vi')
      const dirMeth = name.endsWith('Ago') || name === 'viSizeAtr'
      const minAtr = isVi ? (dirMeth ? (args.length > 1 ? asNum(args[1]) : 0.05) : args.length ? asNum(args[0]) : 0.05) : 0.05
      let byMin = smcxBlocksCache.get(s)
      if (!byMin) { byMin = new Map(); smcxBlocksCache.set(s, byMin) }
      let b = byMin.get(minAtr)
      if (b === undefined) { b = readBlocks(smcxCandles(s), minAtr); byMin.set(minAtr, b) }
      if (!b) throw new MslRuntimeError(`smcx.${name}() needs at least 60 closed bars`)
      const fam = name.slice(0, name.search(/[A-Z]/)) as 'mit' | 'prop' | 'vi'
      const pick = (d: 'bull' | 'bear') => (b![`${fam}${d === 'bull' ? 'Bull' : 'Bear'}` as 'mitBull'] as { barsAgo: number; inZone: boolean; sizeAtr?: number } | null)
      if (name === 'mitAgo' || name === 'propAgo' || name === 'viAgo') { const z = pick(dirArg()); return z ? z.barsAgo : 99 }
      if (name === 'viSizeAtr') { const z = pick(dirArg()); return z && z.sizeAtr !== undefined ? z.sizeAtr : 0 }
      const bull = name.includes('Bull')
      const z = pick(bull ? 'bull' : 'bear')
      return name.endsWith('In') ? !!z && z.inZone : z !== null
    }
    case 'judasBull': case 'judasBear': case 'judasAgo': {
      const sess = args.length ? Math.round(asNum(args[0])) : 1
      if (sess !== 0 && sess !== 1 && sess !== 2) throw new MslRuntimeError(`smcx.${name}(session) - session must be 0 (day open 00:00 UTC), 1 (London 07:00) or 2 (New York 12:00)`)
      if (!s.time || s.time.length !== s.close.length) throw new MslRuntimeError(`smcx.${name}() needs candle timestamps, which this evaluation context does not carry`)
      const j = smcxMemo<JudasRead | null>(s, `judas${sess}`, () => readJudas(smcxCandles(s), sess as 0 | 1 | 2))
      if (!j) throw new MslRuntimeError(`smcx.${name}() needs at least 60 closed bars`)
      const k = args.length > 1 ? Math.max(0, Math.round(asNum(args[1]))) : 6
      if (name === 'judasAgo') return j.ago
      return name === 'judasBull' ? j.dir === 1 && j.ago <= k : j.dir === -1 && j.ago <= k
    }
    case 'soupBull': case 'soupBear': case 'soupAgo': {
      const dirKey: 'bull' | 'bear' = name === 'soupAgo' ? dirArg() : name === 'soupBull' ? 'bull' : 'bear'
      const pIdx = name === 'soupAgo' ? 1 : 0
      const period = args.length > pIdx ? Math.max(5, Math.min(100, Math.round(asNum(args[pIdx])))) : 20
      const ago = smcxMemo<number | null>(s, `soup${dirKey}${period}`, () => readSoup(smcxCandles(s), dirKey, period))
      if (ago === null) throw new MslRuntimeError(`smcx.${name}() needs at least ${period + 6} closed bars`)
      if (name === 'soupAgo') return ago
      const k = args.length > pIdx + 1 ? Math.max(1, Math.round(asNum(args[pIdx + 1]))) : 1
      return ago < k
    }
    case 'pdOk': return m.pd !== null
    case 'pdPos': if (!m.pd) throw new MslRuntimeError('smcx.pdPos() needs a dealing range: a confirmed swing high AND low at least 1.5 ATR apart (gate on smcx.pdOk())'); return m.pd.pos
    case 'pdSpanAtr': return m.pd ? m.pd.spanAtr : 0
    case 'premium': return !!m.pd && m.pd.pos > (args.length ? asNum(args[0]) : 0.5)
    case 'discount': return !!m.pd && m.pd.pos < (args.length ? asNum(args[0]) : 0.5)
    case 'idmAgo': { const d = dirArg(); const v = d === 'bull' ? m.idmBull : m.idmBear; return v === null ? 99 : v }
    default:
      throw new MslRuntimeError(`unknown smcx method "smcx.${name}(...)" - use ok/eqhNear/eqlNear/eqhDist/eqlDist/eqhTouches/eqlTouches/rejBull/rejBear/rejBullIn/rejBearIn/rejAgo/idmBull/idmBear/idmAgo/pdOk/pdPos/pdSpanAtr/premium/discount/mitBull/mitBear/mitBullIn/mitBearIn/mitAgo/propBull/propBear/propBullIn/propBearIn/propAgo/viBull/viBear/viBullIn/viBearIn/viAgo/viSizeAtr/judasBull/judasBear/judasAgo/soupBull/soupBear/soupAgo`)
  }
}

/** `smt.*` - SMT divergence between THIS pair and a PARTNER pair (analytics/smt.ts). The partner is the FIRST argument, a quoted ticker:
 *   smt.bearish("GBPUSD")  / smt.bullish("GBPUSD")   BOOLEAN - one of the two made a new high (low) in the last `recent` bars and the other did not
 *   smt.dir("GBPUSD")      STRING "bullish" | "bearish" | "none"      smt.ok("GBPUSD")  BOOLEAN - enough aligned bars AND co-moving (corr >= 0.5)
 *   smt.corr("GBPUSD")     the pair's return correlation before the window
 *   smt.leads("GBPUSD")    +1 when THIS pair took the extreme (the partner failed), -1 when the PARTNER took it, 0 when no divergence
 *   optional trailing args: inverse (true for an inversely related pair such as USDCHF), lookback (12-120, default 24), recent (3-60, default 8)
 * Live and in a single-asset backtest (the backtester is given the partner's candles); NOT in walk-forward / cross-asset runs. Fails closed when
 * the partner has no data. Gate scripts on smt.ok(partner): a divergence on a pair that is not co-moving is meaningless (the readers return false). */
function smtMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const s = requireSeries(ctx, undefined)
  if (!args.length || typeof args[0] !== 'string') throw new MslRuntimeError(`smt.${name}() needs the partner pair as its first argument, e.g. smt.${name}("GBPUSD")`)
  const partner = String(args[0]).trim()
  if (!s.partner) throw new MslRuntimeError('smt.*() needs partner-pair candles, which this evaluation context does not carry')
  const ps = s.partner(partner)
  if (!ps) throw new MslRuntimeError(`smt.${name}("${partner}") - no candle data for the partner pair "${partner}" (check the ticker, or the pair is not open)`)
  const toCandles = (x: MslSeriesCtx): Candle[] => {
    const n = x.close.length
    const out: Candle[] = new Array(n)
    for (let i = 0; i < n; i++) out[i] = { time: x.time ? x.time[i] : i, open: x.open[i], high: x.high[i], low: x.low[i], close: x.close[i], volume: x.volume[i] }
    return out
  }
  if (!s.time || !ps.time) throw new MslRuntimeError('smt.*() needs candle timestamps on both pairs to align them')
  const inverse = args.length > 1 && (args[1] === true || args[1] === 1)
  const lookback = args.length > 2 ? asNum(args[2]) : undefined
  const recent = args.length > 3 ? asNum(args[3]) : undefined
  const r = smtDivergence(toCandles(s), toCandles(ps), { inverse, lookback, recent })
  switch (name) {
    case 'ok': return r.ok
    case 'corr': return r.corr
    case 'bearish': return r.ok && r.direction === 'bearish'
    case 'bullish': return r.ok && r.direction === 'bullish'
    case 'dir': return r.ok ? r.direction : 'none'
    case 'leads': return !r.ok || r.leader === null ? 0 : r.leader === 'a' ? 1 : -1
    default:
      throw new MslRuntimeError(`unknown smt method "smt.${name}(...)" - use ok/corr/bearish/bullish/dir/leads`)
  }
}

/** `pair.*` - CROSS-PAIR READS at the same minute (analytics/pairlink.ts). `bar` counts this pair's own closed bars, -1 = the latest (the default).
 *   pair.close("EURUSD", -1)   also open / high / low / volume: the named pair's candle at the time of that bar
 *   pair.fair(-1)       what this cross should cost from its two dollar pairs (EURGBP = EURUSD / GBPUSD)       pair.gap(-1)  close minus fair, in 1/100 of a percent (+ = this pair is dear)
 *   pair.baseMove(15)   how far the FIRST currency moved against the average of eight over 15 bars, in 1/100 of a percent; pair.quoteMove(15) the SECOND. Optional last argument: the bar it ends on
 *   pair.ok("EURUSD") / pair.ok()   BOOLEAN - that pair / the fair price is readable at the latest bar. All other reads fail the script closed when a pair has no candle for that minute. */
const pairMemo = new WeakMap<MslSeriesCtx, Map<string, MslSeriesCtx | undefined>>()
function pairMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const s = requireSeries(ctx, undefined)
  const t = s.time
  if (!t || (!s.partner && !s.partnerAt)) throw new MslRuntimeError('pair.*() needs the other pairs\' candles, which this evaluation context does not carry')
  let memo = pairMemo.get(s)
  if (!memo) pairMemo.set(s, (memo = new Map()))
  const barAt: BarAt = s.partnerAt ?? ((asset, time) => {
    if (!memo.has(asset)) memo.set(asset, s.partner!(asset))
    const p = memo.get(asset), pt = p?.time
    if (!p || !pt) return undefined
    const i = lastAtOrBefore(pt.length, (k) => pt[k], time)
    return i < 0 ? undefined : { open: p.open[i], high: p.high[i], low: p.low[i], close: p.close[i], volume: p.volume[i], time: pt[i] }
  })
  const n = t.length
  const barSec = n > 2 ? Math.min(t[n - 1] - t[n - 2], t[n - 2] - t[n - 3]) : 60
  const index = (v: MslValue | undefined): number => {
    const k = v === undefined ? -1 : Math.round(asNum(v))
    if (!(k <= -1) || n + k < 0) throw new MslRuntimeError(`pair.${name}(): bar ${k} is not one of the ${n} closed bars (-1 = the latest)`)
    return n + k
  }
  const at = (i: number) => (pair: string) => fresh(barAt(pair, t[i]), t[i], barSec, i === n - 1)
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined) throw new MslRuntimeError(`pair.${name}() - ${what}`)
    return v
  }
  switch (name) {
    case 'open': case 'high': case 'low': case 'close': case 'volume': {
      if (typeof args[0] !== 'string') throw new MslRuntimeError(`pair.${name}() needs the other pair first, e.g. pair.${name}("EURUSD", -1)`)
      const other = args[0].trim()
      return need(at(index(args[1]))(other), `no candle of "${other}" for that minute`)[name]
    }
    case 'ok': return typeof args[0] === 'string' ? at(n - 1)(args[0].trim()) !== undefined : fairPrice(s.asset, at(n - 1)) !== undefined
    case 'fair': case 'gap': {
      const i = index(args[0])
      const f = need(fairPrice(s.asset, at(i)), `${s.asset ?? 'this pair'} has no fair price here: it works on crosses of EUR GBP AUD NZD JPY CHF CAD whose dollar pairs have a candle for that minute`)
      return name === 'fair' ? f : (s.close[i] / f - 1) * 10_000
    }
    case 'baseMove': case 'quoteMove': {
      const sp = need(splitPair(s.asset) ?? undefined, `${s.asset ?? 'this pair'} is not a pair of the eight main currencies`)
      const back = Math.max(1, Math.round(args.length ? asNum(args[0]) : 15)), i = index(args[1])
      if (i - back < 0) throw new MslRuntimeError(`pair.${name}(): only ${n} closed bars, ${back} back is too far`)
      return need(currencyMove(name === 'baseMove' ? sp.base : sp.quote, at(i - back), at(i)), 'a dollar pair has no candle for that minute')
    }
    default:
      throw new MslRuntimeError(`unknown pair method "pair.${name}(...)" - use open/high/low/close/volume/ok/fair/gap/baseMove/quoteMove`)
  }
}

/** `xp.*` - PAIR LEAD / LAG against ONE named partner pair on timestamp-aligned closed bars (analytics/pairlead.ts). Partner = FIRST argument, a quoted ticker.
 *   xp.leader("EURUSD")   STRING "partner" | "self" | "none" - whose past returns predict the other's next ones (|z| >= 3.5 and 1.5x the other direction)
 *   xp.lag("EURUSD")      bars (1-6) of the partner's best lead       xp.rho("EURUSD")   correlation at that lag      xp.rho0("EURUSD") same-bar correlation
 *   xp.z("EURUSD")        the lead link's significance (|rho|*sqrt(n))   xp.stable("EURUSD")  BOOLEAN - partner is the leader AND same sign, >=2 se in both halves
 *   xp.trig("EURUSD")     the partner's closed-bar return, in sigma, `lag` bars before this pair's next bar
 *   xp.expected("EURUSD") rho*trig - this pair's expected next-bar move in ITS sigma
 *   xp.dir("EURUSD" [,minTrig=1 [,minExp=0.3 [,needStable=true]]])  +1 / -1 / 0 - the implied direction for this pair's next bar
 *   xp.hit("EURUSD", thr, h)   % of past partner moves >= thr sigma after which this pair went the implied way over the next h bars; xp.hitn(...) = sample size; xp.hitlow(...) Wilson lower bound
 * In-sample over the window this evaluation sees (as the series loaded for the script); it describes the recent past. Fails closed with no partner data. */
const xpCache = new Map<string, ReturnType<typeof pairLead>>()
function xpMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const s = requireSeries(ctx, undefined)
  if (!args.length || typeof args[0] !== 'string') throw new MslRuntimeError(`xp.${name}() needs the partner pair as its first argument, e.g. xp.${name}("EURUSD")`)
  const partner = String(args[0]).trim()
  if (!s.partner) throw new MslRuntimeError('xp.*() needs partner-pair candles, which this evaluation context does not carry')
  const ps = s.partner(partner)
  if (!ps) throw new MslRuntimeError(`xp.${name}("${partner}") - no candle data for the partner pair "${partner}" (check the ticker, or the pair is not open)`)
  if (!s.time || !ps.time) throw new MslRuntimeError('xp.*() needs candle timestamps on both pairs to align them')
  const toCandles = (x: MslSeriesCtx): Candle[] => {
    const n = x.close.length
    const out: Candle[] = new Array(n)
    for (let i = 0; i < n; i++) out[i] = { time: x.time ? x.time[i] : i, open: x.open[i], high: x.high[i], low: x.low[i], close: x.close[i], volume: x.volume[i] }
    return out
  }
  // ONE pairLead per (pair, partner, newest bar) however many xp.* readers a script calls: a panel reads ~12 per bar and a backtest evaluates every bar
  const XP_MAX = 1000 // same window the live panels load (seriesBars), so a backtest sees what the live panel sees
  const sn = s.close.length, pn = ps.close.length
  const cacheKey = `${partner}|${sn}|${s.time[sn - 1]}|${s.close[sn - 1]}|${pn}|${ps.time[pn - 1]}|${ps.close[pn - 1]}`
  let pl = xpCache.get(cacheKey)
  if (pl === undefined) {
    const sl = (x: MslSeriesCtx): Candle[] => { const c = toCandles(x); return c.length > XP_MAX ? c.slice(c.length - XP_MAX) : c }
    pl = pairLead(sl(s), sl(ps))
    if (xpCache.size > 64) xpCache.delete(xpCache.keys().next().value as string)
    xpCache.set(cacheKey, pl)
  }
  const numArg = (i: number, d: number) => (args.length > i && typeof args[i] === 'number' ? (args[i] as number) : d)
  if (!pl) {
    if (name === 'leader') return 'none'
    if (name === 'stable') return false
    return 0
  }
  switch (name) {
    case 'leader': return pl.leader
    case 'lag': return pl.partnerLead.lag
    case 'rho': return pl.partnerLead.rho
    case 'rho0': return pl.rho0
    case 'z': return pl.partnerLead.z
    case 'stable': return pl.stable && pl.leader === 'partner'
    case 'trig': return pairSignal(pl, { needStable: false, minTrig: 0, minExp: 0 }).trigZ
    case 'expected': return pairSignal(pl, { needStable: false, minTrig: 0, minExp: 0 }).expected
    case 'dir': return pairSignal(pl, { minTrig: numArg(1, 1), minExp: numArg(2, 0.3), needStable: !(args.length > 3 && (args[3] === false || args[3] === 0)) }).dir
    case 'hit': case 'hitn': case 'hitlow': {
      const c = conditionalEdge(pl, pl.partnerLead.lag, numArg(1, 1.5), numArg(2, 1))
      return name === 'hit' ? c.hitRate : name === 'hitn' ? c.trades : c.wilsonLow
    }
    default:
      throw new MslRuntimeError(`unknown xp method "xp.${name}(...)" - use leader/lag/rho/rho0/z/stable/trig/expected/dir/hit/hitn/hitlow`)
  }
}

const mmxmCache = new WeakMap<MslSeriesCtx, MmxmRead | null>()
function mmxmMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  void args
  const s = requireSeries(ctx, tf)
  let m = mmxmCache.get(s)
  if (m === undefined) {
    const n = s.close.length
    const candles: Candle[] = new Array(n)
    for (let i = 0; i < n; i++) candles[i] = { time: s.time && s.time.length === n ? s.time[i] : i, open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i], volume: s.volume[i] }
    m = readMmxm(candles)
    mmxmCache.set(s, m)
  }
  if (name === 'ok') return m !== null
  if (!m) throw new MslRuntimeError(`mmxm.${name}() needs at least ${MMXM_MIN_BARS} closed bars - history is too thin`)
  switch (name) {
    case 'model': return m.model
    case 'phase': return m.phase
    case 'buy': return m.model === 'buy' && (m.phase === 3 || m.phase === 4)
    case 'sell': return m.model === 'sell' && (m.phase === 3 || m.phase === 4)
    case 'progress': return m.progress
    case 'target': return m.target
    case 'invalidation': return m.invalidation
    case 'mss': return m.mss
    case 'consolHigh': return m.consolHigh
    case 'consolLow': return m.consolLow
    case 'sinceMss': return m.sinceMss
    case 'sinceExtreme': return m.sinceExtreme
    case 'swept': return m.swept
    default:
      throw new MslRuntimeError(`unknown mmxm method "mmxm.${name}(...)" - use ok/model/phase/buy/sell/progress/target/invalidation/mss/consolHigh/consolLow/sinceMss/sinceExtreme/swept`)
  }
}

/** `renko.*`/`pf.*`/`ha.*`'s shared conversion - renkoBricks()/pointFigure()/
 * heikinAshiSeries() all want a real Candle[] (they only use .time to STAMP
 * their output, never to decide the math - brick/box/HA logic is pure
 * sequence + OHLCV), so a synthetic sequential time (0,1,2,...) is exactly
 * as correct as a real one here and lets these namespaces reuse
 * EvalEnv.series/seriesFor (the plain OHLCV arrays ind.* / ohlc() already
 * read) instead of needing a whole second raw-candle channel threaded in. */
function seriesToCandles(s: MslSeriesCtx): Candle[] {
  const n = s.close.length
  const out: Candle[] = new Array(n)
  for (let i = 0; i < n; i++) out[i] = { time: i, open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i], volume: s.volume[i] }
  return out
}

/** Clamp + round a series lookback argument the same way everywhere
 * (renko.bricks(n)/pf.boxes(n)/ha.bars(n)) - at least 1, capped at 200 (an
 * indicator-scale window; deeper history all tells the same "long-run
 * structure" story and costs a full brick/box/HA rebuild per extra bar). */
function seriesLookback(args: MslValue[], dflt: number): number {
  const n = args.length ? asNum(args[0]) : dflt
  return Math.max(1, Math.min(200, Math.round(n)))
}

/** `renko.*` - BRICK-level primitives, closing the gap the plain 'renko'
 * verdict read (.dir/.conf/.value - value is already the signed streak, so
 * renko.value covers "how long has it been running") leaves open: a script
 * can trade the aggregate trend, but couldn't ask a pattern question about
 * the bricks THEMSELVES ("first green brick after exactly 3 red bricks
 * where this brick is oversized") until now. `renko.bricks(n?)` is a
 * SERIES of the last n bricks' signed directions (+1/-1, chronological,
 * [-1] = the latest brick - same convention every other MSL series uses),
 * indexable and usable with every series method (.slope/.max/.min/.mean/
 * .stddev/.crossed). `renko.brickSize()` is the current ATR-derived (or
 * explicit, if configured) brick size in price units, for "is this brick
 * bigger than usual" checks (renko.brickSize() vs ohlc(-1).range, say).
 * Same optional trailing TF-string contract as ind.* / ohlc(). */
function renkoMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap, see EvalEnv.configs' doc comment):
  // renko.brick/renko.atrPeriod/renko.atrMult (the EXACT keys
  // plugins/metastrategy.ts's MSL_READ_CONFIGS whitelist already uses for
  // this engine) now actually reach it when a script sets them, instead of
  // always using the hardcoded defaults no matter what `configure` said.
  const r = renkoBricks(candles, {
    brickSize: cfgNumLang(ctx, 'renko.brick', undefined),
    atrPeriod: cfgNumLang(ctx, 'renko.atrPeriod', undefined),
    atrMult: cfgNumLang(ctx, 'renko.atrMult', undefined),
  })
  switch (name) {
    case 'bricks':
      return seriesValue(r.bricks.map((b) => b.dir).slice(-seriesLookback(args, 50)))
    case 'brickSize':
      return r.brickSize
    case 'ohlc': {
      // renko.ohlc(offset) - a brick's own full OHLC (renko.bricks(n) only
      // ever gave signed DIRECTION; the brick's actual open/high/low/close
      // was already computed by renkoBricks() and simply never exposed -
      // see claude/msl-capability-matrix.md section H). Same -1=latest
      // offset convention as ohlc(offset) itself. Volume has no meaning for
      // a synthetic brick (it spans a variable number of source candles),
      // so v is always 0 here - never fabricate a number for it.
      if (!args.length) throw new MslRuntimeError('renko.ohlc(offset) needs an offset argument, e.g. renko.ohlc(-1)')
      const b = offsetInto(r.bricks, asNum(args[0]), 'renko.ohlc')
      return barValueFromOHLC(b.open, b.high, b.low, b.close, 0)
    }
    default:
      throw new MslRuntimeError(`unknown renko method "renko.${name}(...)" - use bricks(n?)/brickSize()/ohlc(offset) (or renko.dir/.conf/.value for the plain verdict read)`)
  }
}

/** `pf.*` - BOX-level primitives, same reasoning as renko.* above: the
 * plain 'pointFigure' verdict read only gives the aggregate column vote.
 * `pf.boxes(n?)` is a series of the last n columns' SIGNED box counts
 * (positive = X column, negative = O column, chronological, [-1] = the
 * current/most recent column) - lets a script ask "how many boxes has each
 * recent column painted," not just which way the current one leans.
 * `pf.boxSize()` is the current box size in price units. */
function pfMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - pf.boxSize/pf.atrPeriod/pf.atrMult/
  // pf.reversalBoxes now reach the engine from a script's own `configure`.
  const r = pointFigure(candles, {
    boxSize: cfgNumLang(ctx, 'pf.boxSize', undefined),
    atrPeriod: cfgNumLang(ctx, 'pf.atrPeriod', undefined),
    atrMult: cfgNumLang(ctx, 'pf.atrMult', undefined),
    reversalBoxes: cfgNumLang(ctx, 'pf.reversalBoxes', undefined),
  })
  switch (name) {
    case 'boxes':
      return seriesValue(r.columns.map((c) => (c.dir === 'X' ? c.boxes : -c.boxes)).slice(-seriesLookback(args, 50)))
    case 'boxSize':
      return r.boxSize
    case 'column': {
      // pf.column(offset) - a column's own top/bottom price boundary and
      // unsigned box count (PFColumn{top,bottom,boxes} - computed by
      // pointFigure() and, like renko's bricks, never exposed before). Dir
      // is deliberately NOT a field here (it's a string 'X'|'O' in the
      // underlying engine, which would be a confusing third "direction"
      // representation alongside the call/put/none literals and
      // pf.boxes(n)'s own +X/-O signed convention) - read pf.boxes(n)[-1]'s
      // sign for the same information.
      if (!args.length) throw new MslRuntimeError('pf.column(offset) needs an offset argument, e.g. pf.column(-1)')
      const col = offsetInto(r.columns, asNum(args[0]), 'pf.column')
      return bundleValue({ top: col.top, bottom: col.bottom, boxes: col.boxes })
    }
    // Double/triple top-bottom breakout detection (claude/msl-capability-
    // matrix.md section I, flagged "missing" since Phase 2) - the engine
    // (pointFigure()) was ALREADY computing this internally the whole
    // time (`buySignal`/`sellSignal`/`pattern` - the "most recent of
    // either side" reduction) and simply never exposing it to MSL, the
    // same shape of gap foot.divergence()/foot.exhaustion() turned out to
    // be back in Phase 4. `pf.breakout()`/.breakoutName()/.breakoutAt()
    // read the MOST RECENT pattern of either side (r.pattern); honest
    // "none" (never a forced guess) when no breakout has occurred yet in
    // the window, same convention swing.structure() already uses.
    case 'breakout':
      return r.pattern?.direction ?? 'none'
    case 'breakoutName':
      return r.pattern?.name ?? 'none'
    case 'breakoutAt':
      return r.pattern?.at ?? 0
    default:
      throw new MslRuntimeError(`unknown pf method "pf.${name}(...)" - use boxes(n?)/boxSize()/column(offset)/breakout()/breakoutName()/breakoutAt() (or pointFigure.dir/.conf/.value for the plain verdict read)`)
  }
}

/** `ha.*` - Heikin Ashi candle-level primitives (a BRAND NEW namespace, not
 * the existing 'heikinAshi' verdict-read identifier - no collision, since
 * that one is only ever used as a field access, never a method call).
 * `ha.bars(n?)` is a series of the last n HA candles' signed body
 * directions (close>=open -> +1, else -1), same chronological/[-1]-latest
 * convention as renko.bricks()/pf.boxes() - lets a script pattern-match
 * across several HA candles. `ha.streak()` is the CURRENT signed run length
 * (positive = n consecutive green HA candles, negative = n red) - same
 * "+up/-down" convention renko's own .value field already uses.
 * `ha.flip()` is true the instant the latest HA candle's color differs from
 * the one before it (a fresh reversal, not a held trend). `ha.bodyAtr()` is
 * the latest HA candle's body size scaled by the SAME candle-based ATR
 * renko's own adaptive brick sizing uses (renkoAtr()) - "is this HA candle
 * unusually strong" without a script re-deriving its own ATR. */
function haMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const ha = heikinAshiSeries(candles)
  const dirs = ha.map((c) => (c.close >= c.open ? 1 : -1))
  switch (name) {
    case 'bars':
      return seriesValue(dirs.slice(-seriesLookback(args, 50)))
    case 'streak': {
      if (!dirs.length) return 0
      const last = dirs[dirs.length - 1]
      let streak = 0
      for (let i = dirs.length - 1; i >= 0 && dirs[i] === last; i--) streak++
      return last * streak
    }
    case 'flip':
      return dirs.length >= 2 && dirs[dirs.length - 1] !== dirs[dirs.length - 2]
    case 'bodyAtr': {
      if (!ha.length) return 0
      const lastBar = ha[ha.length - 1]
      const body = Math.abs(lastBar.close - lastBar.open)
      const atr = renkoAtr(candles)
      return Number.isFinite(atr) && atr > 0 ? body / atr : 0
    }
    case 'ohlc': {
      // ha.ohlc(offset) - the HA candle's own full OHLC (ha.bars(n) only
      // ever gave signed body direction - see claude/msl-capability-matrix.md
      // section C, the single biggest named gap there). Volume is the
      // UNDERLYING real candle's own volume at the same index (HA smoothing
      // only touches O/H/L/C, never volume) - carried through honestly
      // rather than fabricated as 0.
      if (!args.length) throw new MslRuntimeError('ha.ohlc(offset) needs an offset argument, e.g. ha.ohlc(-1)')
      const idx = candles.length + Math.trunc(asNum(args[0]))
      if (idx < 0 || idx >= ha.length) throw new MslRuntimeError(`ha.ohlc(${asNum(args[0])}) out of range - only ${ha.length} bar(s) of history available`)
      const bar = ha[idx]
      const v = candles[idx]?.volume
      return barValueFromOHLC(bar.open, bar.high, bar.low, bar.close, Number.isFinite(v) ? (v as number) : 0)
    }
    default:
      throw new MslRuntimeError(`unknown ha method "ha.${name}(...)" - use bars(n?)/streak()/flip()/bodyAtr()/ohlc(offset) (or heikinAshi.dir/.conf for the plain verdict read)`)
  }
}

/** `rangebars.*` - Range Bars had NO MSL namespace at all before this (see
 * claude/msl-capability-matrix.md section J) - only the aggregate
 * `rangeBars` verdict source existed. `rangebars.bars(n?)` is a series of
 * the last n bars' signed direction (+1 = closed at open+range, -1 =
 * open-range, same convention renko.bricks()/pf.boxes() already use).
 * `rangebars.ohlc(offset)` is a bar's full OHLC (range bars are wickless by
 * construction - high=max(open,close), low=min(open,close) - so this is
 * honest, not an approximation). `rangebars.range()` is the current range
 * threshold in price units. `rangebars.streak()` is the engine's own
 * consecutive-same-direction count (RangeBarsResult.streak), not
 * re-derived. Volume has no meaning for a range bar (wickless, time-
 * independent span) - rangebars.ohlc()'s v is always 0, same honesty rule
 * as renko.ohlc(). */
function rangebarsMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - range.range/range.atrPeriod/
  // range.atrMult (the existing whitelist's key names for this engine,
  // confusingly prefixed 'range.' rather than 'rangebars.' - matched
  // exactly rather than introducing a second, inconsistent naming).
  const r = rangeBars(candles, {
    range: cfgNumLang(ctx, 'range.range', undefined),
    atrPeriod: cfgNumLang(ctx, 'range.atrPeriod', undefined),
    atrMult: cfgNumLang(ctx, 'range.atrMult', undefined),
  })
  switch (name) {
    case 'bars':
      return seriesValue(r.bars.map((b) => b.dir).slice(-seriesLookback(args, 50)))
    case 'ohlc': {
      if (!args.length) throw new MslRuntimeError('rangebars.ohlc(offset) needs an offset argument, e.g. rangebars.ohlc(-1)')
      const b = offsetInto(r.bars, asNum(args[0]), 'rangebars.ohlc')
      return barValueFromOHLC(b.open, b.high, b.low, b.close, 0)
    }
    case 'range':
      return r.range
    case 'streak':
      return r.streak
    default:
      throw new MslRuntimeError(`unknown rangebars method "rangebars.${name}(...)" - use bars(n?)/ohlc(offset)/range()/streak() (or rangeBars.dir/.conf/.value for the plain verdict read)`)
  }
}

/** `volumebars.*` - Volume Bars also had NO MSL namespace at all before
 * this (same gap as Range Bars). `volumebars.bars(n?)` is a series of the
 * last n bars' signed direction - DERIVED here (close>=open -> +1, else
 * -1), since VolumeBar itself carries no `dir` field yet; deriving it at
 * the call site rather than editing volumebars.ts's shipped interface
 * keeps this change additive-only. `volumebars.ohlc(offset)` is a bar's
 * full OHLC WITH its real accumulated volume (unlike renko/range/pf, a
 * volume bar's volume is exactly the thing that closed it, so v is always
 * populated, honestly labeled via volumeSource below). `volumebars.
 * threshold()` is the current volume-per-bar threshold. `volumebars.
 * volumeSource()` surfaces the engine's own 'feed'|'none' honesty flag (a
 * script can gate on real-volume-vs-none exactly like the route already
 * does) - returned as the string itself, not coerced to a boolean, so a
 * future third state doesn't silently collapse into one side. */
function volumebarsMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - volbar.per (the existing whitelist's
  // key name for this engine).
  const r = volumeBars(candles, { per: cfgNumLang(ctx, 'volbar.per', undefined) })
  switch (name) {
    case 'bars':
      // BUG FIX (capability-matrix section K): VolumeBar.dir is now a
      // STORED field (volumebars.ts) - read it directly instead of
      // re-deriving close>=open at every call site.
      return seriesValue(r.bars.map((b) => b.dir).slice(-seriesLookback(args, 50)))
    case 'ohlc': {
      if (!args.length) throw new MslRuntimeError('volumebars.ohlc(offset) needs an offset argument, e.g. volumebars.ohlc(-1)')
      const b = offsetInto(r.bars, asNum(args[0]), 'volumebars.ohlc')
      return barValueFromOHLC(b.open, b.high, b.low, b.close, b.volume)
    }
    case 'threshold':
      return r.per
    case 'volumeSource':
      return r.volumeSource
    default:
      throw new MslRuntimeError(`unknown volumebars method "volumebars.${name}(...)" - use bars(n?)/ohlc(offset)/threshold()/volumeSource() (or volumeBars.dir/.conf/.value for the plain verdict read)`)
  }
}

/** `tpo.*` - TPO/Market Profile also had NO MSL namespace at all before
 * this (same gap as Range/Volume Bars) - POC/VAH/VAL/Initial-Balance were
 * all already computed server-side (computeTpo()) and only reachable
 * through the aggregate `tpo` verdict source. Every accessor here is a
 * plain scalar (TPO has no natural "series of n" shape the way bricks/
 * boxes/HA bars do - a TPO profile is one value per PERIOD, and periods
 * default to 30 minutes, not per-candle) - returns NaN when the engine
 * itself returns null (empty window), never a misleading 0. Reminder (see
 * claude/msl-capability-matrix.md section O): this POC is TIME-based (TPO
 * letter counts), never confuse it with a VOLUME-based POC - that concept
 * doesn't exist anywhere yet (Volume Profile is a separate, not-yet-built
 * engine). */
function tpoMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  let candles = seriesToCandles(requireSeries(ctx, tf))
  // poc/vah/val/ibHigh/ibLow take two OPTIONAL numbers: window (profile built from the last `window` candles, default all of them) and periodSec (TPO bracket, default the engine's 30 min)
  let tpoOpts: { periodSec?: number } | undefined
  if (['poc', 'vah', 'val', 'ibHigh', 'ibLow'].includes(name)) {
    // explicit window / bracket: the profile is bucketed by the REAL bar times (the bare tpo.poc() form keeps its historical bar-index clock)
    if (typeof args[0] === 'number' || typeof args[1] === 'number') candles = candlesWithTime(requireSeries(ctx, tf))
    if (typeof args[0] === 'number' && Number.isFinite(args[0])) candles = candles.slice(-Math.max(10, Math.min(5000, Math.round(args[0]))))
    if (typeof args[1] === 'number' && Number.isFinite(args[1]) && args[1] > 0) tpoOpts = { periodSec: Math.max(60, Math.round(args[1])) }
  }
  const r = computeTpo(candles, tpoOpts)
  const num = (v: number | null): number => (v === null ? NaN : v)
  switch (name) {
    case 'poc':
      return num(r.poc)
    case 'vah':
      return num(r.valueAreaHigh)
    case 'val':
      return num(r.valueAreaLow)
    case 'ibHigh':
      return num(r.ibHigh)
    case 'ibLow':
      return num(r.ibLow)
    // DEVELOPING POC/VAH/VAL (capability-matrix section O) - series of n,
    // one value PER PERIOD (not per-candle - see tpo.ts's own doc comment
    // on developingPoc/developingVah/developingVal for why), [-1] = the
    // most recently closed period's running value. NaN entries only on an
    // empty window (never in practice once period 0 has printed).
    case 'developingPoc':
      return seriesValue(r.developingPoc.slice(-seriesLookback(args, 50)).map(num))
    case 'developingVah':
      return seriesValue(r.developingVah.slice(-seriesLookback(args, 50)).map(num))
    case 'developingVal':
      return seriesValue(r.developingVal.slice(-seriesLookback(args, 50)).map(num))
    // SINGLE PRINTS (capability-matrix section O) - count() is the number
    // of thin (one-period) bins in the window; price(offset) reads the
    // offset-th single-print bin's mid price, chronological-by-PRICE order
    // (same -1-is-latest/highest convention as vp.hvn/.lvn above). Fails
    // closed with a clear "none yet" error rather than a confusing
    // out-of-range message, same pattern swing.high()/.low() use.
    case 'singlePrintCount':
      return r.singlePrintBins.length
    case 'singlePrintPrice': {
      if (!args.length) throw new MslRuntimeError('tpo.singlePrintPrice(offset) needs an offset argument, e.g. tpo.singlePrintPrice(-1)')
      if (!r.singlePrintBins.length) throw new MslRuntimeError('tpo.singlePrintPrice(offset) - no single-print bins in this window yet')
      const idx = offsetInto(r.singlePrintBins, asNum(args[0]), 'tpo.singlePrintPrice')
      return r.bins[idx].mid
    }
    // POOR HIGH/LOW vs EXCESS HIGH/LOW (capability-matrix section O) - see
    // tpo.ts's own doc comment on these fields for the exact shape-read
    // definition; poorHigh===!excessHigh and poorLow===!excessLow by
    // construction (both false together only on an empty window).
    case 'excessHigh':
      return r.excessHigh
    case 'excessLow':
      return r.excessLow
    case 'poorHigh':
      return r.poorHigh
    case 'poorLow':
      return r.poorLow
    default:
      throw new MslRuntimeError(`unknown tpo method "tpo.${name}(...)" - use poc()/vah()/val()/ibHigh()/ibLow()/developingPoc(n?)/developingVah(n?)/developingVal(n?)/singlePrintCount()/singlePrintPrice(offset)/excessHigh()/excessLow()/poorHigh()/poorLow() (or tpo.dir/.conf/.value for the plain verdict read)`)
  }
}

/** `vp.*` - Volume Profile (Phase 5 of the chart-engine expansion roadmap -
 * a genuinely NEW engine, not an exposure of something that already
 * existed server-side, unlike most of the Phase 2-4 additions above).
 * vp.poc()/vah()/val() are VOLUME-based (analytics/volumeprofile.ts) -
 * never confuse these with tpo.poc()/vah()/val() above, which are
 * TIME-based. vp.hvn(n?)/vp.lvn(n?) return a SERIES of up to n High/Low
 * Volume Node prices (chronological by PRICE, ascending - there is no
 * natural time order for a price-level list, so "series" here just means
 * "indexable list", [-1] = the highest-priced node, [0] = the lowest).
 * Quality is 'estimated' (range-overlap volume-spread proxy, same as
 * footprint.ts) - never 'measured'. */
function vpMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - vp.binCount (already whitelisted in
  // plugins/metastrategy.ts's MSL_READ_CONFIGS for the verdict-source path;
  // this closes the same gap for a script's own direct vp.* calls).
  const r = computeVolumeProfile(candles, { binCount: cfgNumLang(ctx, 'vp.binCount', undefined) })
  const num = (v: number | null): number => (v === null ? NaN : v)
  switch (name) {
    case 'poc':
      return num(r.poc)
    case 'vah':
      return num(r.valueAreaHigh)
    case 'val':
      return num(r.valueAreaLow)
    case 'totalVolume':
      return r.totalVolume
    case 'hvn':
      return seriesValue(r.hvn.slice(-seriesLookback(args, 10)))
    case 'lvn':
      return seriesValue(r.lvn.slice(-seriesLookback(args, 10)))
    default:
      throw new MslRuntimeError(`unknown vp method "vp.${name}(...)" - use poc()/vah()/val()/totalVolume()/hvn(n?)/lvn(n?)`)
  }
}

/** `dp.*` - Delta Profile (the 5th new chart type, deferred since the
 * roadmap's Phase 6, built in the post-roadmap follow-up session). Same
 * range-overlap/CLV-proxy approach as vp.*, just splitting each candle's
 * volume into buy/sell shares via close-location-value before binning (see
 * analytics/deltaprofile.ts's own header). Quality 'estimated', never
 * 'measured' - same disclosure convention as every other volume-shaped
 * surface in this codebase. */
function dpMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - dp.binCount.
  const r = computeDeltaProfile(candles, { binCount: cfgNumLang(ctx, 'dp.binCount', undefined) })
  const num = (v: number | null): number => (v === null ? NaN : v)
  switch (name) {
    case 'positiveDeltaPoc':
      return num(r.positiveDeltaPoc)
    case 'negativeDeltaPoc':
      return num(r.negativeDeltaPoc)
    case 'totalDelta':
      return r.totalDelta
    case 'totalVolume':
      return r.totalVolume
    case 'deltaSkew':
      return r.deltaSkew
    case 'deltaAt': {
      // dp.deltaAt(price) - the net delta of whichever bin a given price
      // falls into, 0 if the price is outside the profiled window.
      if (!args.length) throw new MslRuntimeError('dp.deltaAt(price) needs a price argument')
      const price = asNum(args[0])
      const row = r.rows.find((row) => price >= row.priceLow && price < row.priceHigh)
      return row ? row.delta : 0
    }
    default:
      throw new MslRuntimeError(`unknown dp method "dp.${name}(...)" - use positiveDeltaPoc()/negativeDeltaPoc()/totalDelta()/totalVolume()/deltaSkew()/deltaAt(price)`)
  }
}

/** `linebreak.*` - Three-Line-Break (Phase 6). linebreak.bars(n?) is a
 * SERIES of the last n lines' signed direction, same chronological/[-1]
 * convention as renko.bricks()/rangebars.bars(). linebreak.ohlc(offset) is
 * a line's own open/close (CLOSE-based engine - see linebreak.ts's header -
 * so high=max(open,close)/low=min(open,close)/v=0, same honesty convention
 * as renko.ohlc()/rangebars.ohlc()). linebreak.lineCount() is the
 * configured N (3 by default - "three-line break"). linebreak.streak() is
 * the engine's own consecutive-same-direction line count. */
function linebreakMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - linebreak.lines (already whitelisted
  // for the verdict-source path; now also honored by a script's own direct
  // linebreak.* calls).
  const r = lineBreak(candles, { lines: cfgNumLang(ctx, 'linebreak.lines', undefined) })
  switch (name) {
    case 'bars':
      return seriesValue(r.bars.map((b) => b.dir).slice(-seriesLookback(args, 50)))
    case 'ohlc': {
      if (!args.length) throw new MslRuntimeError('linebreak.ohlc(offset) needs an offset argument, e.g. linebreak.ohlc(-1)')
      const b = offsetInto(r.bars, asNum(args[0]), 'linebreak.ohlc')
      return barValueFromOHLC(b.open, Math.max(b.open, b.close), Math.min(b.open, b.close), b.close, 0)
    }
    case 'lineCount':
      return r.lineCount
    case 'streak':
      return r.streak
    default:
      throw new MslRuntimeError(`unknown linebreak method "linebreak.${name}(...)" - use bars(n?)/ohlc(offset)/lineCount()/streak()`)
  }
}

/** `kagi.*` - Kagi (Phase 6). kagi.direction() is the current trend's
 * signed direction. kagi.thick() is the CURRENT line segment's thickness
 * (true = thick/yang, false = thin/yin - see kagi.ts's header for the exact
 * shoulder/waist-break rule). kagi.reversal() is the current ATR-derived
 * reversal amount in price units. kagi.shoulder()/kagi.waist() are the most
 * recent shoulder/waist price levels (NaN until the first down/up
 * reversal has occurred, never a misleading 0). kagi.regime() is
 * "trending"/"ranging"/"choppy"/"none" (see kagi.ts's own classifyRegime
 * doc comment for the exact hh-hl/lh-ll-over-reversal-points rule and the
 * density floor that forces "choppy"). kagi.structure() is the raw
 * "hh-hl"/"lh-ll"/"none" read regime() is partly built from. kagi.legs() is
 * how many reversal lines were confirmed inside the regime lookback
 * window - the density/whipsaw count. */
function kagiMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - kagi.reversal/.atrPeriod/
  // .reversalAtrMult (all three already whitelisted for the verdict-source
  // path; now also honored by a script's own direct kagi.* calls).
  const r = kagi(candles, {
    reversal: cfgNumLang(ctx, 'kagi.reversal', undefined),
    atrPeriod: cfgNumLang(ctx, 'kagi.atrPeriod', undefined),
    reversalAtrMult: cfgNumLang(ctx, 'kagi.reversalAtrMult', undefined),
  })
  const num = (v: number | null): number => (v === null ? NaN : v)
  if (name === 'line' || name === 'lineDir' || name === 'lineFlip' || name === 'lineSince' || name === 'lineDist' || name === 'lineLead') {
    // the Kagi Overlay ribbon (green/red line on the 'kagiOverlay' chart)
    const o = kagiOverlay(candles, {
      reversal: cfgNumLang(ctx, 'kagi.reversal', undefined),
      atrPeriod: cfgNumLang(ctx, 'kagi.atrPeriod', undefined),
      reversalAtrMult: cfgNumLang(ctx, 'kagi.reversalAtrMult', undefined),
    })
    if (name === 'line') return o.price
    if (name === 'lineDir') return o.dir
    if (name === 'lineFlip') return o.flipped
    if (name === 'lineSince') return o.since
    if (name === 'lineLead') return o.dir === 1 ? 'green' : o.dir === -1 ? 'red' : 'none' // which colour is in front (its leg is the current one)
    return Number.isFinite(o.price) && candles.length ? (candles[candles.length - 1].close - o.price) / o.reversal : NaN // signed distance of price from the ribbon, in reversal units
  }
  switch (name) {
    case 'direction':
      return r.direction
    case 'thick':
      return r.thick
    case 'reversal':
      return r.reversal
    case 'shoulder':
      return num(r.shoulder)
    case 'waist':
      return num(r.waist)
    case 'regime':
      return r.regime
    case 'structure':
      return r.structure
    case 'legs':
      return r.legsInWindow
    default:
      throw new MslRuntimeError(`unknown kagi method "kagi.${name}(...)" - use direction()/thick()/reversal()/shoulder()/waist()/regime()/structure()/legs() or the overlay ribbon: line()/lineDir()/lineLead()/lineFlip()/lineSince()/lineDist()`)
  }
}

/** `swing.*` - swing-structure (Phase 6). swing.structure() is
 * 'hh-hl'|'lh-ll'|'none' (see swing.ts's header - compares only the last TWO
 * confirmed highs and lows, 'none' is the honest "no clean structure yet"
 * read, not a forced guess). swing.direction() is the signed direction of
 * the most recent confirmed leg. swing.high(offset)/swing.low(offset) index
 * into the confirmed swing-high/swing-low price list (same -1=latest
 * convention as everywhere else), fails closed on an out-of-range offset -
 * remember a swing needs `lookback` bars AFTER it to confirm, so the most
 * recent bars never have one yet (not a bug). swing.length() is the bar
 * distance between the last two confirmed swings of EITHER kind (their
 * `index` difference) - a duration, not a price. */
function swingMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  // BUG FIX (configure-override gap) - swing.lookback (already whitelisted
  // for the verdict-source path; now also honored by a script's own direct
  // swing.* calls).
  const r = computeSwing(candles, { lookback: cfgNumLang(ctx, 'swing.lookback', undefined) })
  const highs = r.swings.filter((s) => s.kind === 'high')
  const lows = r.swings.filter((s) => s.kind === 'low')
  switch (name) {
    case 'structure':
      return r.structure
    case 'direction':
      return r.direction
    case 'high': {
      if (!args.length) throw new MslRuntimeError('swing.high(offset) needs an offset argument, e.g. swing.high(-1)')
      if (!highs.length) throw new MslRuntimeError('swing.high(offset) - no confirmed swing highs yet (too little history, or none met the lookback window)')
      return offsetInto(highs, asNum(args[0]), 'swing.high').price
    }
    case 'low': {
      if (!args.length) throw new MslRuntimeError('swing.low(offset) needs an offset argument, e.g. swing.low(-1)')
      if (!lows.length) throw new MslRuntimeError('swing.low(offset) - no confirmed swing lows yet (too little history, or none met the lookback window)')
      return offsetInto(lows, asNum(args[0]), 'swing.low').price
    }
    case 'length': {
      if (r.swings.length < 2) return 0
      const a = r.swings[r.swings.length - 2]
      const b = r.swings[r.swings.length - 1]
      return Math.abs(b.index - a.index)
    }
    default:
      throw new MslRuntimeError(`unknown swing method "swing.${name}(...)" - use structure()/direction()/high(offset)/low(offset)/length()`)
  }
}

/** `effort.*` - Effort Bricks (analytics/effortbricks.ts), a Renko variant
 * that also requires real participation (candle volume) behind a brick's
 * move before calling it confirmed - see that module's own header for the
 * full reasoning. `effort.bricks(n?)` is a series of signed brick
 * directions, same convention as `renko.bricks(n?)`. `effort.confirmed
 * (offset)`/`effort.effort(offset)`/`effort.ratio(offset)` read one
 * brick's own participation verdict/raw effort/effort-ratio (same -1=latest
 * offset convention as renko.ohlc/pf.column/swing.high). `effort.regime()`
 * is 'trending'/'ranging'/'choppy'/'none' (the one read none of Renko/P&F/
 * Range/Line-Break/Kagi can give - see effortbricks.ts's own header).
 * `effort.confirmedRatio()` and `effort.source()` ('volume'|'none') expose
 * the regime read's own inputs directly, for a script that wants to build
 * its own threshold rather than trust the built-in regime classification. */
function effortMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const r = effortBricks(candles, {
    brickSize: cfgNumLang(ctx, 'effort.brick', undefined),
    atrPeriod: cfgNumLang(ctx, 'effort.atrPeriod', undefined),
    atrMult: cfgNumLang(ctx, 'effort.atrMult', undefined),
    effortMult: cfgNumLang(ctx, 'effort.mult', undefined),
    lookback: cfgNumLang(ctx, 'effort.lookback', undefined),
  })
  switch (name) {
    case 'bricks':
      return seriesValue(r.bricks.map((b) => b.dir).slice(-seriesLookback(args, 50)))
    case 'brickSize':
      return r.brickSize
    case 'ohlc': {
      if (!args.length) throw new MslRuntimeError('effort.ohlc(offset) needs an offset argument, e.g. effort.ohlc(-1)')
      const b = offsetInto(r.bricks, asNum(args[0]), 'effort.ohlc')
      return barValueFromOHLC(b.open, b.high, b.low, b.close, 0)
    }
    case 'confirmed': {
      if (!args.length) throw new MslRuntimeError('effort.confirmed(offset) needs an offset argument, e.g. effort.confirmed(-1)')
      const b = offsetInto(r.bricks, asNum(args[0]), 'effort.confirmed')
      return b.confirmed
    }
    case 'effort': {
      if (!args.length) throw new MslRuntimeError('effort.effort(offset) needs an offset argument, e.g. effort.effort(-1)')
      const b = offsetInto(r.bricks, asNum(args[0]), 'effort.effort')
      return b.effort
    }
    case 'ratio': {
      if (!args.length) throw new MslRuntimeError('effort.ratio(offset) needs an offset argument, e.g. effort.ratio(-1)')
      const b = offsetInto(r.bricks, asNum(args[0]), 'effort.ratio')
      return Number.isFinite(b.effortRatio) ? b.effortRatio : 0
    }
    case 'regime':
      return r.regime
    case 'confirmedRatio':
      return r.confirmedRatio
    case 'source':
      return r.effortSource
    default:
      throw new MslRuntimeError(
        `unknown effort method "effort.${name}(...)" - use bricks(n?)/brickSize()/ohlc(offset)/confirmed(offset)/effort(offset)/ratio(offset)/regime()/confirmedRatio()/source() (or effort.dir/.conf/.value for the plain verdict read)`
      )
  }
}

/** `mrc.*` - Market Response Chart (analytics/mrc.ts), the adaptive-event-
 * clock engine: a bar closes on a price event, an activity event, OR a
 * time safeguard, carrying how much displacement a bar's activity actually
 * bought it (`responseEfficiency`/`responseRatio` - "effort without result"
 * vs "clean, low-resistance move"). HONEST FIDELITY, same contract
 * tickbar.* already established: uses REAL ticks (`mrc.fidelity() ==
 * 'tick'`) when this evaluation context has a live tick feed wired in
 * (`ctx.liveTicks`), otherwise falls back to this tf's own closed-candle
 * closes as pseudo-observations (`'candle'`) - NEVER fabricates a real
 * tick-level path where none exists, so `pathEfficiency`/`reversalCount`
 * read NaN in candle fidelity rather than a guessed number (see mrc.ts's
 * own module header). Every offset-indexed accessor uses the SAME
 * -1-is-latest convention as every other primitive in this file. Reads the
 * LATEST bar only when it fails closed with "no bars yet" - unlike most
 * other engines this one can genuinely produce zero bars on a very short
 * window (its triggers need at least 2 observations to ever fire). */
function mrcMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const r = computeMrc(candles, ctx.liveTicks as { ts: number; price: number }[] | undefined, {
    priceMult: cfgNumLang(ctx, 'mrc.priceMult', undefined),
    activityMult: cfgNumLang(ctx, 'mrc.activityMult', undefined),
    maxDurationSec: cfgNumLang(ctx, 'mrc.maxDuration', undefined),
    maxGapMultiple: cfgNumLang(ctx, 'mrc.maxGapMult', undefined),
    lookback: cfgNumLang(ctx, 'mrc.lookback', undefined),
  })
  if (name === 'fidelity') return r.fidelity
  if (name === 'bars') return seriesValue(r.bars.map((b) => Math.sign(b.directionalDelta)).slice(-seriesLookback(args, 50)))
  if (!r.bars.length) throw new MslRuntimeError('mrc.*(offset) - no bars have formed yet in this window (needs at least 2 observations for a trigger to fire)')
  if (!args.length) throw new MslRuntimeError(`mrc.${name}(offset) needs an offset argument, e.g. mrc.${name}(-1)`)
  const b = offsetInto(r.bars, asNum(args[0]), `mrc.${name}`)
  switch (name) {
    case 'ohlc':
      return barValueFromOHLC(b.open, b.high, b.low, b.close, 0)
    case 'duration':
      return b.duration
    case 'displacement':
      return b.displacement
    case 'range':
      return b.range
    case 'activity':
      return b.activityCount
    case 'velocity':
      return Number.isFinite(b.velocity) ? b.velocity : 0
    case 'directionalDelta':
      return b.directionalDelta
    case 'directionalRatio':
      return Number.isFinite(b.directionalRatio) ? b.directionalRatio : 0
    case 'pathEfficiency':
      return Number.isFinite(b.pathEfficiency) ? b.pathEfficiency : 0
    case 'reversalCount':
      return Number.isFinite(b.reversalCount) ? b.reversalCount : 0
    case 'priceConcentration':
      return Number.isFinite(b.priceConcentration) ? b.priceConcentration : 0
    case 'responseEfficiency':
      return Number.isFinite(b.responseEfficiency) ? b.responseEfficiency : 0
    case 'responseRatio':
      return Number.isFinite(b.responseRatio) ? b.responseRatio : 0
    case 'gap':
      return b.dataGap
    case 'confirmed':
      return b.confirmed
    default:
      throw new MslRuntimeError(
        `unknown mrc method "mrc.${name}(...)" - use bars(n?)/fidelity()/ohlc(offset)/duration(offset)/displacement(offset)/range(offset)/activity(offset)/velocity(offset)/directionalDelta(offset)/directionalRatio(offset)/pathEfficiency(offset)/reversalCount(offset)/priceConcentration(offset)/responseEfficiency(offset)/responseRatio(offset)/gap(offset)/confirmed(offset)`
      )
  }
}

/** `gap.*` - candlestick gap detection (claude/msl-capability-matrix.md
 * section A, flagged "missing" since the Phase 0 audit - see
 * analytics/gap.ts for the full honest-scope note: near-meaningless on
 * OTC synthetic pairs, which trade continuously and essentially never
 * gap; built for forex/real-market session opens). `gap.count()` is the
 * number of gaps found in the current series window; the offset-indexed
 * accessors below read the gap at that offset in CHRONOLOGICAL order,
 * same -1-is-latest convention as every other offset-indexed primitive
 * in this file (renko.ohlc/pf.column/swing.high/...). Fails closed with a
 * clear "no gaps yet" error rather than a confusing out-of-range message
 * when the window has none - same pattern swing.high()/.low() use. */
function gapMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const r = detectGaps(candles)
  if (name === 'count') return r.gaps.length
  if (!args.length) throw new MslRuntimeError(`gap.${name}(offset) needs an offset argument, e.g. gap.${name}(-1)`)
  if (!r.gaps.length) throw new MslRuntimeError('gap.*(offset) - no gaps in this window yet (most candles never gap; OTC synthetic pairs essentially never do)')
  const g = offsetInto(r.gaps, asNum(args[0]), `gap.${name}`)
  switch (name) {
    case 'direction':
      return g.dir
    case 'size':
      return g.size
    case 'filled':
      return g.filled
    case 'filledAt':
      return g.filledAt ?? 0
    default:
      throw new MslRuntimeError(`unknown gap method "gap.${name}(...)" - use count()/direction(offset)/size(offset)/filled(offset)/filledAt(offset)`)
  }
}

/** `tickbar.*` - the Tick Chart engine (analytics/tickbars.ts) previously
 * had NO MSL namespace at all (claude/msl-capability-matrix.md section P) -
 * the only access was via /tick_patterns's own pattern detection, never
 * arbitrary script use. HONEST SOURCE, same contract tickbars.ts itself
 * already documents: uses REAL ticks (dataSource 'tick') when this
 * evaluation context has a live tick feed wired in (the omni-trader via
 * ctx.liveTicks), otherwise falls back to this tf's own closed-candle
 * closes as pseudo-ticks (dataSource 'candle') - NEVER silently fabricates
 * real ticks where none exist. `tickbar.dataSource()` always tells a script
 * (or a person reading its trace) which mode is live right now. Every
 * accessor takes an optional trailing `per` argument (ticks per bar,
 * default 10, clamped 2-200 same as the engine's own default) - this is a
 * plain numeric argument, not a `configure` key, which is actually a
 * strictly BETTER fit here (every call can pick its own `per`, not just one
 * script-wide value) - so, unlike renko/pf/rangebars/volumebars/vp/dp/
 * linebreak/kagi/swing (which only ever had one fixed hardcoded default
 * until the configure-override fix - see EvalEnv.configs' doc comment),
 * tickbar.* was never missing this capability and doesn't need a
 * `tickbar.per` configure key added alongside its existing argument. */
function tickbarPoints(ctx: EvalEnv, tf: string | undefined): { points: TickPoint[]; dataSource: 'tick' | 'candle' } {
  if (ctx.liveTicks && ctx.liveTicks.length) {
    return { points: ctx.liveTicks.map((t) => ({ time: t.ts / 1000, price: t.price })), dataSource: 'tick' }
  }
  const s = requireSeries(ctx, tf)
  return { points: s.close.map((c, i) => ({ time: i, price: c })), dataSource: 'candle' }
}

function tickbarMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  if (name === 'dataSource') return tickbarPoints(ctx, tf).dataSource
  switch (name) {
    case 'bars': {
      const per = args.length >= 2 ? asNum(args[1]) : undefined
      const { points, dataSource } = tickbarPoints(ctx, tf)
      const r = tickBars(points, { per, dataSource })
      return seriesValue(r.bars.map((b) => (b.close >= b.open ? 1 : -1)).slice(-seriesLookback(args.length ? [args[0]] : [], 50)))
    }
    case 'ohlc': {
      if (!args.length) throw new MslRuntimeError('tickbar.ohlc(offset, per?) needs an offset argument, e.g. tickbar.ohlc(-1)')
      const per = args.length >= 2 ? asNum(args[1]) : undefined
      const { points, dataSource } = tickbarPoints(ctx, tf)
      const r = tickBars(points, { per, dataSource })
      const b = offsetInto(r.bars, asNum(args[0]), 'tickbar.ohlc')
      return barValueFromOHLC(b.open, b.high, b.low, b.close, b.ticks)
    }
    case 'direction': {
      const per = args.length >= 1 ? asNum(args[0]) : undefined
      const { points, dataSource } = tickbarPoints(ctx, tf)
      const r = tickBars(points, { per, dataSource })
      const last = r.bars[r.bars.length - 1]
      return last ? (last.close >= last.open ? 1 : -1) : 0
    }
    case 'duration': {
      // seconds the latest bar took to form (endTime - time) - 0 for the
      // candle-fallback mode's own integer pseudo-time, which is NOT wall-
      // clock seconds (see tickbarPoints()); dataSource() tells a script
      // which reading applies, same honesty contract the engine itself uses.
      const per = args.length >= 1 ? asNum(args[0]) : undefined
      const { points, dataSource } = tickbarPoints(ctx, tf)
      const r = tickBars(points, { per, dataSource })
      const last = r.bars[r.bars.length - 1]
      return last ? last.endTime - last.time : 0
    }
    // BUG FIX (capability-matrix section P: "avg time between ticks...
    // already computed [tickdesk.ts#medianTickGapMs], just not wired to
    // the tick-chart engine itself") - tickBars() now computes this
    // directly (reusing medianTickGapMs, not reimplementing it); this is
    // the MSL-reachability half of closing that gap. NaN (never 0 - the
    // honest "no measurable gap yet" value) with fewer than 2 points.
    case 'avgGapMs': {
      const per = args.length >= 1 ? asNum(args[0]) : undefined
      const { points, dataSource } = tickbarPoints(ctx, tf)
      const r = tickBars(points, { per, dataSource })
      return r.avgGapMs ?? NaN
    }
    default:
      throw new MslRuntimeError(`unknown tickbar method "tickbar.${name}(...)" - use bars(n?, per?)/ohlc(offset, per?)/direction(per?)/duration(per?)/dataSource()/avgGapMs(per?)`)
  }
}

/** `anchor.*` - the Anchor-Difference chart (analytics/anchordiff.ts): candles
 * measured from the close of the last completed 1h/4h/1d... period instead of
 * from zero. The anchor period is the FIRST string argument (default "4h"; use
 * `input anchor = "4h" options "15m","30m","1h","4h","1d","1w"` and pass it,
 * `anchor.z(anchor)`), an optional SECOND string is the candle timeframe.
 * Scalar reads take an optional offset like every other namespace (-1 = the latest bar, the default; -2 = the one before). */
/** a script reads the newest bars only; computing dwell/next stats for the whole history on every evaluation would make backtests quadratic */
const ANCHOR_STATS_TAIL = 40
const ANCHOR_SIGNED_FIELDS = new Set(['adx', 'plusDI', 'minusDI', 'diCross', 'trend', 'swingHigh', 'swingLow', 'swingHighDist', 'swingLowDist', 'bos', 'choch', 'sweep', 'engulf', 'pin', 'soldiers', 'star', 'marubozu', 'exhaust', 'reject', 'trap', 'climax', 'streak', 'er', 'harami', 'tweezer', 'threeInside', 'piercing', 'hammer', 'invHammer', 'beltHold', 'threeStrike', 'kicker', 'fvg', 'fvgTap', 'inFvg', 'fvgBullTop', 'fvgBullBottom', 'fvgBearTop', 'fvgBearBottom', 'obTap', 'inOb', 'obBullTop', 'obBullBottom', 'obBearTop', 'obBearBottom', 'pdPos', 'pdZone', 'rangeHigh', 'rangeLow', 'rangeBreak', 'retest', 'double', 'hs', 'tlSupport', 'tlResist', 'tlBreak', 'wedge', 'channel', 'capitulation', 'fomo', 'gapFill', 'stopHunt', 'volRatio', 'expansion', 'hour', 'session', 'regime', 'kagiDir', 'kagiThick', 'kagiShoulder', 'kagiWaist', 'kagiShoulderZ', 'kagiWaistZ', 'kagiFlip', 'kagiRev', 'kagiLines', 'kagiSince', 'kagiState', 'kagiMixed', 'spShockZ', 'spDriftZ', 'spEff', 'spPressure', 'spShock', 'spSignal', 'sspSignal'])
const ANCHOR_FLAG_FIELDS = new Set(['eqHigh', 'eqLow', 'inside', 'outside', 'doji', 'anchorTouch', 'ote', 'inRange', 'gapFilled', 'squeeze'])
const ANCHOR_STATS_METHODS = new Set(['poc', 'vah', 'val', 'pocZ', 'vahZ', 'valZ', 'pocDist', 'inValue', 'share', 'dwellRank', 'visits', 'ready', 'nextUp', 'nextBull', 'nextMove', 'alikeVisits', 'alikeReady', 'alikeUp', 'alikeMove', 'support', 'resistance', 'supportDist', 'resistanceDist', 'supportZ', 'resistanceZ', 'supportTouches', 'resistanceTouches', 'hasSupport', 'hasResistance', 'demandTop', 'demandBottom', 'demandFresh', 'demandTests', 'demandAge', 'demandStrength', 'demandDist', 'inDemand', 'tapDemand', 'hasDemand', 'supplyTop', 'supplyBottom', 'supplyFresh', 'supplyTests', 'supplyAge', 'supplyStrength', 'supplyDist', 'inSupply', 'tapSupply', 'hasSupply'])
type AnchorGroups = { profile?: boolean; levels?: boolean; extra?: boolean; dwell?: boolean }
const ANCHOR_ALL: AnchorGroups = { profile: true, levels: true, extra: true, dwell: true }
const ANCHOR_CORE_NAMES = new Set(['ok', 'anchor', 'open', 'high', 'low', 'close', 'diff', 'ohlc', 'z', 'tr', 'atr', 'atrNorm', 'roc', 'rocAtr', 'cci', 'mfi', 'rsi', 'rsiBars', 'cross', 'rolled', 'above', 'sinceCross', 'sinceRoll', 'dir', 'body', 'upWick', 'dnWick', 'closePos', 'band', 'dwell', 'approach', 'diffSeries', 'zSeries', 'rocSeries', 'rocAtrSeries',
  'adx', 'plusDI', 'minusDI', 'diCross', 'trend', 'swingHigh', 'swingLow', 'swingHighDist', 'swingLowDist', 'bos', 'choch', 'sweep', 'engulf', 'pin', 'soldiers', 'star', 'marubozu', 'exhaust', 'reject', 'climax', 'streak', 'er', 'eqHigh', 'eqLow', 'inside', 'outside', 'doji', 'anchorTouch',
  'kagiDir', 'kagiThick', 'kagiShoulder', 'kagiWaist', 'kagiShoulderZ', 'kagiWaistZ', 'kagiFlip', 'kagiRev', 'kagiLines', 'kagiSince', 'kagiState', 'kagiMixed', 'spShockZ', 'spDriftZ', 'spEff', 'spPressure', 'spShock', 'spSignal', 'sspSignal'])
const ANCHOR_EXTRA_NAMES = new Set(['harami', 'tweezer', 'threeInside', 'piercing', 'hammer', 'invHammer', 'beltHold', 'threeStrike', 'kicker', 'fvg', 'fvgTap', 'inFvg', 'fvgBullTop', 'fvgBullBottom', 'fvgBearTop', 'fvgBearBottom', 'obTap', 'inOb', 'obBullTop', 'obBullBottom', 'obBearTop', 'obBearBottom', 'pdPos', 'pdZone', 'ote', 'inRange', 'rangeHigh', 'rangeLow', 'rangeBreak', 'retest', 'double', 'hs', 'tlSupport', 'tlResist', 'tlBreak', 'wedge', 'channel', 'capitulation', 'fomo', 'gapFill', 'gapFilled', 'stopHunt', 'volRatio', 'squeeze', 'expansion', 'hour', 'session', 'regime'])
const ANCHOR_LEVEL_NAMES = new Set(['support', 'resistance', 'supportDist', 'resistanceDist', 'supportZ', 'resistanceZ', 'supportTouches', 'resistanceTouches', 'hasSupport', 'hasResistance', 'pHigh', 'pLow', 'prevHigh', 'prevLow', 'pHighZ', 'pLowZ', 'prevHighZ', 'prevLowZ', 'trap',
  'demandTop', 'demandBottom', 'demandFresh', 'demandTests', 'demandAge', 'demandStrength', 'demandDist', 'inDemand', 'tapDemand', 'hasDemand', 'demandCount', 'supplyTop', 'supplyBottom', 'supplyFresh', 'supplyTests', 'supplyAge', 'supplyStrength', 'supplyDist', 'inSupply', 'tapSupply', 'hasSupply', 'supplyCount'])
/** which engine passes a read needs. Anything not listed here gets EVERY pass, so a new read can never silently see neutral values. Skipping passes is what keeps a backtest (one evaluation per bar) fast. */
function anchorGroups(name: string): AnchorGroups {
  if (ANCHOR_CORE_NAMES.has(name)) return {}
  if (ANCHOR_EXTRA_NAMES.has(name)) return { extra: true }
  if (ANCHOR_LEVEL_NAMES.has(name)) return { levels: true }
  return ANCHOR_ALL
}
/** passes a script has asked for before, per anchor + config: after the first bar's evaluation discovered what it reads, every later bar computes it in one go */
const ANCHOR_GROUP_MEMORY = new Map<string, AnchorGroups>()
const ANCHOR_RESULT_CACHE: { key: string; n: number; t: number; c: number; g: AnchorGroups; r: ReturnType<typeof computeAnchorDiff> }[] = []

function anchorCompute(name: string, ctx: EvalEnv, period: string | undefined, tf: string | undefined, tail: number, spOver?: AnchorSpParams, groupsOver?: AnchorGroups) {
  if (period !== undefined && parseAnchorSpec(period) === null)
    throw new MslRuntimeError(`anchor.${name}(): "${period}" is not an anchor period - use a period (\"15m\" \"30m\" \"1h\" \"4h\" \"1d\" \"1w\" or any <n>m / <n>h / <n>d, at least 1m), optionally with a reference (\"4h:open\" \"4h:high\" \"4h:low\" \"4h:vwap\"), a session (\"asia\" \"london\" \"ny\") or \"round\"`)
  const s = requireSeries(ctx, tf)
  if (!s.time) throw new MslRuntimeError('anchor.*() needs candle times, which this evaluation context does not provide')
  const rocPeriod = cfgNumLang(ctx, 'anchor.rocPeriod', undefined)
  const atrPeriod = cfgNumLang(ctx, 'anchor.atrPeriod', undefined)
  const tms = s.time
  const cands = seriesToCandles(s).map((c, i) => ({ ...c, time: tms[i] }))
  const baseOpts = { anchor: period, rocPeriod, atrPeriod, bandWidth: cfgNumLang(ctx, 'anchor.bandWidth', undefined), window: cfgNumLang(ctx, 'anchor.window', undefined), pivotLen: cfgNumLang(ctx, 'anchor.pivotLen', undefined), sp: { shockZ: cfgNumLang(ctx, 'anchor.spShockZ', undefined), pressureZ: cfgNumLang(ctx, 'anchor.spPressureZ', undefined), eff: cfgNumLang(ctx, 'anchor.spEff', undefined), burst: cfgNumLang(ctx, 'anchor.spBurst', undefined), stretchZ: cfgNumLang(ctx, 'anchor.spStretchZ', undefined), minBars: cfgNumLang(ctx, 'anchor.spMinBars', undefined), ...spOver }, roundStep: cfgNumLang(ctx, 'anchor.roundStep', undefined), kagiMult: cfgNumLang(ctx, 'anchor.kagiMult', undefined), adxPeriod: cfgNumLang(ctx, 'anchor.adxPeriod', undefined), impulseAtr: cfgNumLang(ctx, 'anchor.impulseAtr', undefined), statsTail: tail }
  const gkey = JSON.stringify([period ?? '', tf ?? '', tail, baseOpts])
  const want = groupsOver ?? anchorGroups(name)
  const mem = ANCHOR_GROUP_MEMORY.get(gkey) ?? {}
  const g = { profile: !!(mem.profile || want.profile), levels: !!(mem.levels || want.levels), extra: !!(mem.extra || want.extra), dwell: !!(mem.dwell || want.dwell) }
  ANCHOR_GROUP_MEMORY.set(gkey, g)
  if (ANCHOR_GROUP_MEMORY.size > 64) ANCHOR_GROUP_MEMORY.delete(ANCHOR_GROUP_MEMORY.keys().next().value as string)
  const nC = cands.length, tLast = cands[nC - 1].time, cLast = cands[nC - 1].close
  let r: ReturnType<typeof computeAnchorDiff> | undefined
  const hit = ANCHOR_RESULT_CACHE.find((e) => e.key === gkey && e.n === nC && e.t === tLast && e.c === cLast && (!g.profile || e.g.profile) && (!g.levels || e.g.levels) && (!g.extra || e.g.extra) && (!g.dwell || e.g.dwell))
  if (hit) r = hit.r
  else {
    r = computeAnchorDiff(cands, { ...baseOpts, groups: g })
    ANCHOR_RESULT_CACHE.unshift({ key: gkey, n: nC, t: tLast, c: cLast, g, r })
    if (ANCHOR_RESULT_CACHE.length > 12) ANCHOR_RESULT_CACHE.pop()
  }
  if (!r) throw new MslRuntimeError(`anchor.${name}(): bad anchor period "${period}"`)
  if (!r.bars.length)
    throw new MslRuntimeError(`anchor.${name}(): no bar has a completed ${period} anchor before it in this window - the candle history is shorter than one ${period} period (use a smaller anchor, or a longer history)`)
  return r
}
const ANCHOR_COND_METHODS = new Set(['now', 'whenUp', 'whenBull', 'whenMove', 'whenVisits', 'whenReady'])
const ANCHOR_MULTI_METHODS = new Set(['align', 'alignZ', 'stretch', 'diverge', 'breadth'])
const ANCHOR_COND_TAIL = 400
/** anchor.now("sweep=1 & kagiState=2 & z@1d<0") - and whenUp / whenBull / whenMove / whenVisits / whenReady ("cond", h): what happened h bars after earlier bars where ALL clauses held */
function anchorCondMethod(name: string, args: MslValue[], strs: string[], ctx: EvalEnv): MslValue {
  const rest = strs.slice()
  const cond = typeof args[0] === 'string' ? (args.shift() as string) : rest.shift()
  if (cond === undefined) throw new MslRuntimeError(`anchor.${name}("condition"...): a condition string is required, e.g. "sweep=1 & kagiState=2 & adx>25"`)
  const period = rest[0], tf = rest[1]
  const clauses = parseCondition(cond)
  if (typeof clauses === 'string') throw new MslRuntimeError(`anchor.${name}(): ${clauses}`)
  const r = anchorCompute(name, ctx, period, tf, ANCHOR_COND_TAIL, undefined, ANCHOR_ALL)
  const fields = condFieldNames(r.bars[0])
  const others = new Map<string, Map<number, (typeof r.bars)[number]>>()
  for (const c of clauses) {
    if (!fields.has(c.field)) throw new MslRuntimeError(`anchor.${name}(): unknown field "${c.field}" in "${cond}" - fields are the numeric / boolean anchor reads (z, roc, rsi, adx, kagiState, sweep, inDemand, fvg, ...)`)
    if (c.spec !== undefined && !others.has(c.spec)) {
      if (parseAnchorSpec(c.spec) === null) throw new MslRuntimeError(`anchor.${name}(): "@${c.spec}" is not an anchor`)
      const ro = anchorCompute(name, ctx, c.spec, tf, ANCHOR_COND_TAIL, undefined, ANCHOR_ALL)
      others.set(c.spec, new Map(ro.bars.map((b) => [b.time, b])))
    }
  }
  const holdAt = (j: number): boolean => clauses.every((c) => evalClause(c.spec === undefined ? r.bars[j] : others.get(c.spec)!.get(r.bars[j].time), c))
  const m = r.bars.length
  if (name === 'now') {
    const o = args.length ? asNum(args[0]) : -1
    const bi = m + o
    if (bi < 0 || bi >= m || o >= 0) throw new MslRuntimeError(`anchor.now(): offset ${o} out of range (-1 = latest bar)`)
    return holdAt(bi)
  }
  const h = args.length ? asNum(args[0]) : Number.NaN
  if (![1, 3, 5].includes(h)) throw new MslRuntimeError(`anchor.${name}("condition", h): h must be 1, 3 or 5 (bars ahead)`)
  const o = args.length > 1 ? asNum(args[1]) : -1
  if (-o >= ANCHOR_COND_TAIL) throw new MslRuntimeError(`anchor.${name}(): offset ${o} is too far back for condition statistics`)
  const bi = m + o
  if (bi < 0 || bi >= m || o >= 0) throw new MslRuntimeError(`anchor.${name}(): offset ${o} out of range (-1 = latest bar)`)
  const from = m - ANCHOR_COND_TAIL
  const active = holdAt(bi)
  const st = active ? conditionStats(r.bars, holdAt, bi, h as 1 | 3 | 5, from) : { n: 0, ready: false, up: 0.5, bull: 0.5, move: 0 }
  switch (name) {
    case 'whenVisits': return st.n
    case 'whenReady': return st.ready
    case 'whenUp': return st.up
    case 'whenBull': return st.bull
    default: return st.move
  }
}

/** several anchors at once: align("4h","1d") +1 all gaps above / -1 all below / 0, alignZ(...) weakest |z| with sign when aligned, stretch(zmin, ...) +1 all z >= zmin / -1 all <= -zmin,
 *  diverge("4h","1d") +1 first above and second below / -1 the reverse, breadth(...) anchors above minus anchors below */
function anchorMultiMethod(name: string, args: MslValue[], strs: string[], ctx: EvalEnv): MslValue {
  if (strs.length < 1 || (name === 'diverge' && strs.length !== 2)) throw new MslRuntimeError(`anchor.${name}(): ${name === 'diverge' ? 'needs exactly two anchors, e.g. anchor.diverge("4h", "1d")' : 'needs at least one anchor string, e.g. anchor.' + name + '("4h", "1d")'}`)
  if (strs.length > 6) throw new MslRuntimeError(`anchor.${name}(): at most 6 anchors`)
  const gaps = strs.map((sp) => {
    const r = anchorCompute(name, ctx, sp, undefined, 1, undefined, {})
    const b = r.bars[r.bars.length - 1]
    const s = requireSeries(ctx, undefined)
    const lastT = s.time ? s.time[s.time.length - 1] : b.time
    return b.time === lastT && Number.isFinite(b.z) ? b : null // an anchor with no bar on the newest candle (session closed) counts as "no read"
  })
  if (gaps.some((g) => g === null)) return name === 'breadth' || name === 'alignZ' ? 0 : name === 'stretch' || name === 'align' || name === 'diverge' ? 0 : 0
  const g = gaps as NonNullable<(typeof gaps)[number]>[]
  switch (name) {
    case 'align': return g.every((b) => b.close > 0) ? 1 : g.every((b) => b.close < 0) ? -1 : 0
    case 'alignZ': return g.every((b) => b.close > 0) ? Math.min(...g.map((b) => b.z)) : g.every((b) => b.close < 0) ? -Math.min(...g.map((b) => -b.z)) : 0
    case 'stretch': {
      const zmin = args.length ? asNum(args[0]) : 2
      return g.every((b) => b.z >= zmin) ? 1 : g.every((b) => b.z <= -zmin) ? -1 : 0
    }
    case 'diverge': return g[0].close > 0 && g[1].close < 0 ? 1 : g[0].close < 0 && g[1].close > 0 ? -1 : 0
    default: return g.reduce((a, b) => a + (b.close > 0 ? 1 : b.close < 0 ? -1 : 0), 0)
  }
}

const ANCHOR_SP_METHODS = new Set(['sp', 'ssp', 'spText', 'sspText'])
/** `anchor.sp("4h", ...)` / `anchor.ssp("4h", ...)` (+ spText / sspText): the anchor's OWN shock & pressure (not story.sp - own measures, own parameters), read on the gap path of the forming anchor period, in ATR units.
 * PRESSURE = the drift from the anchor up to the start of the burst: |drift| >= pressureZ ATR and steady (efficiency |net| / path >= eff), with at least minBars bars of path. SHOCK = the gap move over the last `burst` candles >= shockZ ATR.
 * sp: pressure and shock in the SAME direction while the gap is already stretched (|z| >= stretchZ): mode=fade (default) trades against it (up -> put, down -> call), mode=follow trades with it.
 * ssp: steady pressure and NO shock, traded WITH the trend: trend=side (default: above / below the anchor) | kagi (yang up, yin down) | ema (EMA20 vs EMA50 of the chart).
 * Parameters are option strings: "shockZ=1.2" "pressureZ=0.8" "eff=0.6" "burst=3" "stretchZ=1" "minBars=6" "mode=follow" "trend=kagi"; defaults can be set with the configs anchor.spShockZ / spPressureZ / spEff / spBurst / spStretchZ / spMinBars.
 * Per-bar fields spShockZ spDriftZ spEff spPressure spShock spSignal sspSignal exist too (anchor.spSignal("4h") is +1 call / -1 put, usable in anchor.now / whenUp conditions). Candle resolution only, so it backtests. Thresholds are first guesses, not fitted. */
function anchorSp(name: string, optStrs: string[], period: string | undefined, tf: string | undefined, ctx: EvalEnv): MslValue {
  const isSsp = name === 'ssp' || name === 'sspText'
  const sp: AnchorSpParams = {}
  const NUMS = ['shockZ', 'pressureZ', 'eff', 'burst', 'stretchZ', 'minBars'] as const
  for (const o of optStrs) {
    const eq = o.indexOf('='), k = o.slice(0, eq), v = o.slice(eq + 1)
    const bad = () => new MslRuntimeError(`anchor.${name}(): unknown option "${o}" - use shockZ= pressureZ= eff= burst= stretchZ= minBars= (numbers), mode=fade|follow, trend=side|kagi|ema`)
    if ((NUMS as readonly string[]).includes(k)) { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw bad(); (sp as Record<string, number>)[k] = n }
    else if (k === 'mode') { if (v !== 'fade' && v !== 'follow') throw bad(); sp.mode = v }
    else if (k === 'trend') { if (v !== 'side' && v !== 'kagi' && v !== 'ema') throw bad(); sp.trend = v }
    else throw bad()
  }
  const r = anchorCompute(name, ctx, period, tf, 1, sp, {})
  const s = requireSeries(ctx, tf)
  const last = r.bars[r.bars.length - 1]
  const fail = (msg: string): MslValue => (name === 'spText' || name === 'sspText' ? msg : bundleValue({ ok: false, error: msg, direction: 'none', case: 0, pressure: false, shock: false, text: msg }))
  if (!s.time || last.time !== s.time[s.time.length - 1]) return fail('the anchor has no bar on the newest candle (session closed?)')
  let st = r.bars.length - 1
  while (st > 0 && !r.bars[st].rolled) st--
  const bars = r.bars.length - st
  const sig = isSsp ? last.sspSignal : last.spSignal
  const direction = sig > 0 ? 'call' : sig < 0 ? 'put' : 'none'
  const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a')
  const text = !Number.isFinite(last.spDriftZ)
    ? `No setup: too little path since the anchor (${bars} bars; pressure needs more than ${sp.minBars ?? SP_DEFAULTS.minBars} before a burst).`
    : isSsp
      ? sig !== 0 ? `SSP: steady drift ${last.spPressure > 0 ? 'up' : 'down'} ${f(Math.abs(last.spDriftZ))} ATR (efficiency ${f(last.spEff)}), no burst, trend ${sig > 0 ? 'up' : 'down'} -> ${direction.toUpperCase()}.`
        : `No setup: ${last.spPressure === 0 ? `no steady drift (${f(Math.abs(last.spDriftZ))} ATR, efficiency ${f(last.spEff)})` : last.spShock !== 0 ? 'a burst is present (that is sp)' : 'steady drift but no clear trend'}.`
      : sig !== 0 ? `SP: drift ${last.spPressure > 0 ? 'up' : 'down'} ${f(Math.abs(last.spDriftZ))} ATR (efficiency ${f(last.spEff)}) + burst ${last.spShock > 0 ? 'up' : 'down'} ${f(Math.abs(last.spShockZ))} ATR, gap ${f(last.z)} ATR -> ${direction.toUpperCase()}.`
        : `No setup: ${last.spPressure === 0 ? `no steady drift (${f(Math.abs(last.spDriftZ))} ATR, efficiency ${f(last.spEff)})` : last.spShock === 0 ? 'steady drift but no burst (that is ssp)' : last.spShock !== last.spPressure ? 'the burst runs against the drift' : 'the gap is not stretched enough'}.`
  if (name === 'spText' || name === 'sspText') return text
  return bundleValue({ ok: true, error: '', direction, case: isSsp ? (sig !== 0 ? 5 : 0) : sig > 0 ? 2 : sig < 0 ? 1 : 0, pressure: last.spPressure !== 0, shock: last.spShock !== 0, pressureDir: last.spPressure, shockDir: last.spShock,
    shockVal: Number.isFinite(last.spShockZ) ? last.spShockZ : 0, pressureVal: Number.isFinite(last.spDriftZ) ? last.spDriftZ : 0, pressureEff: Number.isFinite(last.spEff) ? last.spEff : 0, stretch: Number.isFinite(last.z) ? last.z : 0, bars, text })
}

function anchorMethod(name: string, args: MslValue[], ctx: EvalEnv, period: string | undefined, tf: string | undefined): MslValue {
  const r = anchorCompute(name, ctx, period, tf, ANCHOR_STATS_TAIL)
  const HZ = new Set([1, 3, 5])
  // h-methods take the horizon first, then an optional offset: anchor.nextUp(3), anchor.nextUp(3, -2)
  const hz = (): 1 | 3 | 5 => {
    if (!args.length || !HZ.has(asNum(args[0]))) throw new MslRuntimeError(`anchor.${name}(h): h must be 1, 3 or 5 (bars ahead)`)
    return asNum(args[0]) as 1 | 3 | 5
  }
  const hOff = (): number => {
    const o = args.length > 1 ? asNum(args[1]) : -1
    if (-o > ANCHOR_STATS_TAIL) throw new MslRuntimeError(`anchor.${name}(): dwell and next-candle statistics are only kept for the newest ${ANCHOR_STATS_TAIL} bars (offset ${o} is further back)`)
    return o
  }
  const off = (): number => (args.length ? asNum(args[0]) : -1)
  const bar = () => {
    if (ANCHOR_STATS_METHODS.has(name) && -off() > ANCHOR_STATS_TAIL) throw new MslRuntimeError(`anchor.${name}(): dwell and next-candle statistics are only kept for the newest ${ANCHOR_STATS_TAIL} bars (offset ${off()} is further back)`)
    return offsetInto(r.bars, off(), `anchor.${name}`)
  }
  const num = (v: number): number => (Number.isFinite(v) ? v : 0)
  const lastN = (g: (b: (typeof r.bars)[number]) => number): MslValue => seriesValue(r.bars.slice(-seriesLookback(args, 50)).map((b) => num(g(b))))
  if (ANCHOR_SIGNED_FIELDS.has(name)) {
    const v = (bar() as unknown as Record<string, number>)[name]
    return name === 'swingHighDist' || name === 'swingLowDist' ? (Number.isFinite(v) ? v : 99) : num(v)
  }
  if (ANCHOR_FLAG_FIELDS.has(name)) return (bar() as unknown as Record<string, number>)[name] === 1
  if (name === 'afterUp' || name === 'afterBull' || name === 'afterMove' || name === 'afterVisits' || name === 'afterReady') {
    // anchor.afterUp("bos", 3) / ("bos", 3, offset): what happened h bars after earlier bars carrying the SAME value of that signal
    const sig = args[0], h = args.length > 1 ? asNum(args[1]) : Number.NaN
    if (typeof sig !== 'string' || !(ANCHOR_SIGNALS as readonly string[]).includes(sig)) throw new MslRuntimeError(`anchor.${name}("signal", h): signal must be one of ${ANCHOR_SIGNALS.join(', ')}`)
    if (!HZ.has(h)) throw new MslRuntimeError(`anchor.${name}("signal", h): h must be 1, 3 or 5 (bars ahead)`)
    const o = args.length > 2 ? asNum(args[2]) : -1
    if (-o > ANCHOR_STATS_TAIL) throw new MslRuntimeError(`anchor.${name}(): signal statistics are only kept for the newest ${ANCHOR_STATS_TAIL} bars (offset ${o} is further back)`)
    const st = offsetInto(r.bars, o, `anchor.${name}`).sigNext[sig]?.[h as 1 | 3 | 5]
    if (name === 'afterVisits') return st ? st.n : 0
    if (name === 'afterReady') return st ? st.ready : false
    if (!st) return name === 'afterMove' ? 0 : 0.5 // signal not active on that bar: neutral
    return name === 'afterUp' ? st.up : name === 'afterBull' ? st.bull : st.move
  }
  switch (name) {
    case 'ok':
      return r.bars.length >= 2
    case 'anchor':
      return bar().anchor
    case 'open':
      return bar().open
    case 'high':
      return bar().high
    case 'low':
      return bar().low
    case 'close':
    case 'diff':
      return bar().close
    case 'ohlc': {
      const b = bar()
      return barValueFromOHLC(b.open, b.high, b.low, b.close, b.volume)
    }
    case 'z':
      return num(bar().z)
    case 'tr':
      return bar().tr
    case 'atr':
      return num(bar().atrP) // this anchor period's own ATR (starts at the roll); the plain ATR used as the z / roc unit is atrNorm()
    case 'atrNorm':
      return num(bar().atr)
    case 'rsiBars':
      return bar().rsiBars
    case 'roc':
      return num(bar().roc)
    case 'rocAtr':
      return num(bar().rocAtr)
    case 'cci':
      return num(bar().cci)
    case 'mfi':
      return num(bar().mfi)
    case 'rsi':
      return num(bar().rsi)
    case 'cross':
      return bar().crossed
    case 'rolled':
      return bar().rolled
    case 'above':
      return bar().close > 0
    case 'sinceCross': {
      let k = 0
      for (let i = r.bars.length - 1; i >= 0; i--, k++) if (r.bars[i].crossed !== 0) return k
      return r.bars.length
    }
    case 'sinceRoll': {
      let k = 0
      for (let i = r.bars.length - 1; i >= 0; i--, k++) if (r.bars[i].rolled) return k
      return r.bars.length
    }
    case 'dir':
      return bar().dir
    case 'body':
      return num(bar().body)
    case 'upWick':
      return num(bar().upWick)
    case 'dnWick':
      return num(bar().dnWick)
    case 'closePos':
      return bar().closePos
    case 'band':
      return num(bar().band)
    case 'dwell':
      return bar().dwell
    case 'share':
      return bar().share
    case 'dwellRank':
      return bar().dwellRank
    case 'approach':
      return bar().approach
    case 'visits': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.visits').next[h].n
    }
    case 'ready': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.ready').next[h].ready
    }
    case 'nextUp': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.nextUp').next[h].up
    }
    case 'nextBull': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.nextBull').next[h].bull
    }
    case 'nextMove': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.nextMove').next[h].move
    }
    case 'alikeVisits': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.alikeVisits').alike[h].n
    }
    case 'alikeReady': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.alikeReady').alike[h].ready
    }
    case 'alikeUp': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.alikeUp').alike[h].up
    }
    case 'alikeMove': {
      const h = hz()
      return offsetInto(r.bars, hOff(), 'anchor.alikeMove').alike[h].move
    }
    case 'poc':
      return num(bar().poc)
    case 'vah':
      return num(bar().vah)
    case 'val':
      return num(bar().val)
    case 'pocZ':
      return num(bar().pocZ)
    case 'vahZ':
      return num(bar().vahZ)
    case 'valZ':
      return num(bar().valZ)
    case 'pocDist':
      return num(bar().pocDist)
    case 'inValue':
      return bar().inValue
    case 'periodVol':
      return bar().periodVol
    case 'periodBars':
      return bar().periodBars
    case 'volReal':
      return bar().volSource === 'volume'
    case 'delta':
      return bar().delta
    case 'cumDelta':
      return bar().cumDelta
    case 'cumDeltaPct':
      return bar().cumDeltaPct
    case 'deltaDiv':
      return bar().deltaDiv
    case 'tickCount':
    case 'tickDelta':
    case 'tickDeltaPct':
    case 'tickPoc':
    case 'tickVah':
    case 'tickVal':
    case 'tickPocZ':
    case 'tickSpanSec': {
      // REAL tick reads over the current anchor period (live tick buffer only: omni-trader / the kernel's tick feed). Everything else on anchor.* is candle-derived.
      if (!ctx.liveTicks) throw new MslRuntimeError(`anchor.${name}() needs live ticks, which this evaluation context does not have (only the omni-trader / live tick feed provides them); the other anchor.* reads are candle-derived and work everywhere`)
      const ticks = ctx.liveTicks
      const lastB = r.bars[r.bars.length - 1]
      const P = parseAnchorSpec(period)?.sec ?? 14400
      const startMs = Math.floor(lastB.time / P) * P * 1000
      const inP = ticks.filter((t) => t.ts >= startMs && Number.isFinite(t.price))
      if (inP.length < 2) throw new MslRuntimeError(`anchor.${name}(): fewer than 2 live ticks since the start of the current ${period ?? '4h'} anchor period - the tick buffer holds only the most recent stretch (and only for pairs the feed keeps warm)`)
      if (name === 'tickCount') return inP.length
      if (name === 'tickSpanSec') return (inP[inP.length - 1].ts - inP[0].ts) / 1000
      let up = 0, dn = 0, dir = 0
      const prof = new Map<number, number>()
      const binSize = lastB.atr > 0 ? (r.bandWidth * lastB.atr) : Number.NaN
      for (let i = 1; i < inP.length; i++) {
        const dp = inP[i].price - inP[i - 1].price
        if (dp > 0) dir = 1
        else if (dp < 0) dir = -1
        if (dir > 0) up++
        else if (dir < 0) dn++
        if (binSize > 0) { const k = Math.floor((inP[i].price - lastB.anchor) / binSize); prof.set(k, (prof.get(k) ?? 0) + 1) }
      }
      if (name === 'tickDelta') return up - dn
      if (name === 'tickDeltaPct') return up + dn > 0 ? (up - dn) / (up + dn) : 0
      const va = valueArea(prof)
      if (!va || !(binSize > 0)) return 0
      const poc = (va.poc + 0.5) * binSize
      if (name === 'tickPoc') return poc + lastB.anchor
      if (name === 'tickPocZ') return poc / lastB.atr
      if (name === 'tickVah') return (va.hi + 1) * binSize + lastB.anchor
      return va.lo * binSize + lastB.anchor
    }
    case 'support': return num(bar().support)
    case 'resistance': return num(bar().resistance)
    case 'supportDist': { const v = bar().supportDist; return Number.isFinite(v) ? v : 99 }
    case 'resistanceDist': { const v = bar().resistanceDist; return Number.isFinite(v) ? v : 99 }
    case 'supportZ': return num(bar().supportZ)
    case 'resistanceZ': return num(bar().resistanceZ)
    case 'supportTouches': return bar().supportTouches
    case 'resistanceTouches': return bar().resistanceTouches
    case 'hasSupport': return Number.isFinite(bar().support)
    case 'hasResistance': return Number.isFinite(bar().resistance)
    case 'pHigh': return num(bar().pHigh)
    case 'pLow': return num(bar().pLow)
    case 'prevHigh': return num(bar().prevHigh)
    case 'prevLow': return num(bar().prevLow)
    case 'pHighZ': return num(bar().pHighZ)
    case 'pLowZ': return num(bar().pLowZ)
    case 'prevHighZ': return num(bar().prevHighZ)
    case 'prevLowZ': return num(bar().prevLowZ)
    case 'demandTop': return num(bar().demandTop)
    case 'demandBottom': return num(bar().demandBottom)
    case 'demandFresh': return bar().demandFresh
    case 'demandTests': return bar().demandTests
    case 'demandAge': return bar().demandAge
    case 'demandStrength': return bar().demandStrength
    case 'demandDist': { const v = bar().demandDist; return Number.isFinite(v) ? v : 99 }
    case 'inDemand': return bar().inDemand
    case 'tapDemand': return bar().tapDemand
    case 'hasDemand': return Number.isFinite(bar().demandTop)
    case 'demandCount': return bar().demandCount
    case 'supplyTop': return num(bar().supplyTop)
    case 'supplyBottom': return num(bar().supplyBottom)
    case 'supplyFresh': return bar().supplyFresh
    case 'supplyTests': return bar().supplyTests
    case 'supplyAge': return bar().supplyAge
    case 'supplyStrength': return bar().supplyStrength
    case 'supplyDist': { const v = bar().supplyDist; return Number.isFinite(v) ? v : 99 }
    case 'inSupply': return bar().inSupply
    case 'tapSupply': return bar().tapSupply
    case 'hasSupply': return Number.isFinite(bar().supplyTop)
    case 'supplyCount': return bar().supplyCount
    case 'diffSeries':
      return lastN((b) => b.close)
    case 'zSeries':
      return lastN((b) => b.z)
    case 'rocSeries':
      return lastN((b) => b.roc)
    case 'rocAtrSeries':
      return lastN((b) => b.rocAtr)
    default:
      throw new MslRuntimeError(
        `unknown anchor method "anchor.${name}(...)" - kagi on the gap path (yin / yang, reset each roll): kagiDir()/kagiThick()/kagiState()/kagiFlip()/kagiRev()/kagiMixed()/kagiLines()/kagiSince()/kagiShoulder()/kagiWaist()/kagiShoulderZ()/kagiWaistZ(); period-reset rsi()/cci()/mfi()/atr() (start at each roll, measured on the gap path) with rsiBars() sample size and atrNorm() the plain ATR unit; trend strength adx()/plusDI()/minusDI()/diCross(); structure trend()/swingHigh()/swingLow()/swingHighDist()/swingLowDist()/bos()/choch()/sweep()/eqHigh()/eqLow(); candle patterns engulf()/pin()/inside()/outside()/doji()/soldiers()/star()/marubozu(); psychology exhaust()/reject()/anchorTouch()/trap()/climax()/streak()/er(); after-signal stats afterUp/afterBull/afterMove/afterVisits/afterReady(signal name string, h) with signal one of ${ANCHOR_SIGNALS.join('/')}; extended patterns harami()/tweezer()/threeInside()/piercing()/hammer()/invHammer()/beltHold()/threeStrike()/kicker(); FVG fvg()/fvgTap()/inFvg()/fvgBullTop()/fvgBullBottom()/fvgBearTop()/fvgBearBottom(); order blocks obTap()/inOb()/obBullTop()/obBullBottom()/obBearTop()/obBearBottom(); pdPos()/pdZone()/ote(); inRange()/rangeHigh()/rangeLow()/rangeBreak()/retest(); double()/hs()/tlSupport()/tlResist()/tlBreak()/wedge()/channel(); capitulation()/fomo()/gapFill()/gapFilled()/stopHunt(); volRatio()/squeeze()/expansion()/hour()/session()/regime(); levels (candle-derived, pivots + ATR units): support()/resistance()/supportDist()/resistanceDist()/supportZ()/resistanceZ()/supportTouches()/resistanceTouches()/hasSupport()/hasResistance(), pHigh()/pLow()/prevHigh()/prevLow() (+Z), zones: demandTop()/demandBottom()/demandFresh()/demandTests()/demandAge()/demandStrength()/demandDist()/inDemand()/tapDemand()/hasDemand()/demandCount() and the same for supply; use ok()/anchor()/open()/high()/low()/close()|diff()/ohlc()/z()/tr()/atr()/roc()/rocAtr()/cci()/mfi()/rsi()/cross()/rolled()/above()/sinceCross()/sinceRoll()/diffSeries(n?)/zSeries(n?)/rocSeries(n?)/rocAtrSeries(n?), dwell: dir()/body()/upWick()/dnWick()/closePos()/band()/dwell()/share()/dwellRank()/approach(), volume profile of the current anchor period (candle-derived): poc()/vah()/val() price, pocZ()/vahZ()/valZ() in ATR from the anchor, pocDist(), inValue(), periodVol(), periodBars(), volReal(), delta()/cumDelta()/cumDeltaPct()/deltaDiv(); REAL ticks, live only: tickCount()/tickDelta()/tickDeltaPct()/tickPoc()/tickVah()/tickVal()/tickPocZ()/tickSpanSec(); what happened next: visits(h)/ready(h)/nextUp(h)/nextBull(h)/nextMove(h) and alikeVisits(h)/alikeReady(h)/alikeUp(h)/alikeMove(h) with h = 1, 3 or 5 (last strings: anchor period, then candle timeframe)`,
      )
  }
}

/** `baseline.*` - the Baseline chart previously had NO backing analytics
 * module at all (claude/msl-capability-matrix.md section G) - see
 * analytics/baseline.ts for the definition (first close in the window). */
function baselineMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  const r = computeBaseline(candles)
  if (!r) throw new MslRuntimeError('baseline.*() needs at least 1 bar of history')
  switch (name) {
    case 'value':
      return r.baseline
    case 'deviation':
      return r.deviation
    case 'deviationPct':
      return r.deviationPct
    case 'above':
      return r.aboveBaseline
    case 'cross':
      return r.crossDirection
    case 'deviationSeries':
      return seriesValue(r.deviationSeries.slice(-seriesLookback(args, 50)))
    default:
      throw new MslRuntimeError(`unknown baseline method "baseline.${name}(...)" - use value()/deviation()/deviationPct()/above()/cross()/deviationSeries(n?) (or the plain baseline.dir/.conf verdict read)`)
  }
}

/** `ivhv.*` - realized/historical volatility, purely candle-derived
 * (analytics/ivhv.ts hvSeries/realizedUpProb). Kept lowercase `ivhv`
 * (matching the file name) to avoid any casing confusion with the separate
 * `ivHv` verdict source.
 *
 * ivNow()/ratio() (capability-matrix section Q, flagged "NOT YET BUILT
 * [both source series exist; the ratio/change/percentile derivations do
 * not]") - the raw IV accessor that was PREVIOUSLY deliberately left out:
 * breakeven()/ev()/gate() already cover the practical "is this payout
 * worth taking" arithmetic from `payout.value` directly, so a second,
 * narrower accessor felt redundant. Added now because the IV/HV RATIO
 * specifically needs a scalar IV number to divide by HV, and the plain
 * payout fraction isn't that number - ivNow() reads `ctx.reads.payout`
 * (the SAME live source `payout.value` already exposes; see
 * plugins/metastrategy.ts's own reads.payout for where that's populated -
 * no historical replay path, exactly as ivFromPayout()'s own module
 * header discloses) and runs it through ivFromPayout() to get the
 * payout-implied BREAKEVEN PROBABILITY, the closest honest IV-analog this
 * OS can compute (never "implied volatility" unqualified - see ivhv.ts's
 * header for the full ATM-digital-inversion-has-no-solution reasoning).
 * NaN (never a misleading 0) when no `payout` source was wired into this
 * evaluation (the normal case for a pure historical/backtest run) or the
 * account reports no payout. ratio() = ivNow()/hvNow() - NaN whenever
 * either side is NaN or hvNow() is 0 (never a divide-by-zero Infinity). */
function ivhvMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  switch (name) {
    case 'ivNow': {
      const payout = ctx.reads.payout?.value
      if (payout === undefined || !Number.isFinite(payout) || payout <= 0) return NaN
      const r = ivFromPayout(payout)
      return Number.isFinite(r.breakevenPct) ? r.breakevenPct : NaN
    }
    case 'ratio': {
      const payout = ctx.reads.payout?.value
      if (payout === undefined || !Number.isFinite(payout) || payout <= 0) return NaN
      const iv = ivFromPayout(payout).breakevenPct
      const window = args.length ? asNum(args[0]) : undefined
      const hv = hvSeries(candles, window !== undefined ? { window } : undefined).hvNow
      if (!Number.isFinite(iv) || !Number.isFinite(hv) || hv === 0) return NaN
      return iv / hv
    }
    case 'hvNow': {
      const window = args.length ? asNum(args[0]) : undefined
      const r = hvSeries(candles, window !== undefined ? { window } : undefined)
      return Number.isFinite(r.hvNow) ? r.hvNow : 0
    }
    case 'hvSeries': {
      const r = hvSeries(candles)
      return seriesValue(r.series.map((p) => p.hv).slice(-seriesLookback(args, 50)))
    }
    case 'realizedUpProb': {
      const window = args.length ? asNum(args[0]) : 100
      return realizedUpProb(candles, window)
    }
    case 'change': {
      const lookback = args.length ? Math.max(1, Math.round(asNum(args[0]))) : 1
      const r = hvSeries(candles)
      const series = r.series.map((p) => p.hv)
      if (!series.length) return 0
      const now = series[series.length - 1]
      const idx = series.length - 1 - lookback
      const then = idx >= 0 ? series[idx] : series[0]
      return now - then
    }
    case 'percentile': {
      const lookback = args.length ? Math.max(1, Math.round(asNum(args[0]))) : 100
      const r = hvSeries(candles)
      const series = r.series.map((p) => p.hv)
      if (!series.length) return 0
      const now = series[series.length - 1]
      const window = series.slice(-lookback)
      const below = window.filter((v) => v <= now).length
      return (below / window.length) * 100
    }
    default:
      throw new MslRuntimeError(`unknown ivhv method "ivhv.${name}(...)" - use hvNow(window?)/hvSeries(n?)/realizedUpProb(window?)/change(lookback?)/percentile(lookback?)/ivNow()/ratio(window?)`)
  }
}

/** `nearExpiry.*` - Section 9 of the original checklist (binary-options-
 * specific intelligence): expiry-aligned momentum/displacement/expected-
 * move/reversal-risk/stagnation-exhaustion, all PURE candle functions
 * (analytics/expiryintel.ts) so they replay in meta_strategy_backtest.
 * Named `nearExpiry`, not `expiry` - `expiry` is already a hard statement
 * keyword (the script-level `expiry = <numExpr>` line) and can't double as
 * an identifier. completionProb()/completionDir() are the one genuinely new
 * idea here and are an explicit documented heuristic (see expiryintel.ts's
 * own header) - never present as a measured probability. */
function nearExpiryMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const candles = seriesToCandles(requireSeries(ctx, tf))
  switch (name) {
    case 'momentum':
      return expiryMomentum(candles, args.length ? Math.max(1, Math.round(asNum(args[0]))) : 5)
    case 'displacement':
      return priceDisplacement(candles, args.length ? Math.max(1, Math.round(asNum(args[0]))) : 5).price
    case 'displacementAtr':
      return priceDisplacement(candles, args.length ? Math.max(1, Math.round(asNum(args[0]))) : 5).atrMultiple
    case 'expectedMove':
      return volAdjustedExpectedMove(candles, args.length ? Math.max(1, Math.round(asNum(args[0]))) : 5)
    case 'reversalRisk':
      return reversalRisk(candles, args.length ? Math.max(1, Math.round(asNum(args[0]))) : 5)
    case 'stagnation':
      return expiryStagnationExhaustion(candles, args.length ? Math.max(1, Math.round(asNum(args[0]))) : 5).stagnation
    case 'exhaustion':
      return expiryStagnationExhaustion(candles, args.length ? Math.max(1, Math.round(asNum(args[0]))) : 5).exhaustion
    case 'completionProb':
    case 'completionDir': {
      // completionProb(remainingFraction)/completionDir(remainingFraction) -
      // remainingFraction (0..1) is the caller's own read of how much of
      // the current expiry/bar is left (this module takes no stance on
      // where that number comes from - a script already knows its own
      // expiry countdown). openToNow reads the CURRENTLY FORMING bar via
      // live() when available (omni-trader), else honestly falls back to
      // the last CLOSED bar's own open-to-close move (documented fallback,
      // not a forming-bar read) so this stays callable everywhere ohlc()
      // is, same as every other candle-derived namespace.
      if (!args.length) throw new MslRuntimeError(`expiry.${name}(remainingFraction) needs a remainingFraction argument (0..1)`)
      const remainingFraction = asNum(args[0])
      const openToNow = ctx.liveBar ? ctx.liveBar.c - ctx.liveBar.o : candles.length ? candles[candles.length - 1].close - candles[candles.length - 1].open : 0
      const histForAtr = ctx.liveBar ? candles : candles.slice(0, -1)
      const r = candleCompletionProbability(histForAtr, openToNow, remainingFraction)
      return name === 'completionProb' ? r.probability : r.direction
    }
    default:
      throw new MslRuntimeError(
        `unknown nearExpiry method "nearExpiry.${name}(...)" - use momentum(lookback?)/displacement(window?)/displacementAtr(window?)/expectedMove(window?)/reversalRisk(lookback?)/stagnation(window?)/exhaustion(window?)/completionProb(remainingFraction)/completionDir(remainingFraction)`,
      )
  }
}

// ---------------- binance.* : real volume, delta and footprint from Binance (BTCUSD / ETHUSD only) ----------------
// binance.volume() / buyVolume() / sellVolume() / delta() / deltaPct() / trades() / quoteVolume() / poc() / pocPos() / footShare() /
// real() / complete(), each (offset?, tf?)  -  offset -1 (default) = the last closed bar, -2 the one before.
// binance.cumDelta(n?, tf?) = delta summed over the last n bars (default 10).  binance.ok(offset?, tf?) = that bar has Binance data.
// LIVE-ONLY reads of the bar still forming: binance.live() (fresh data), age() seconds into the bar, nowVolume/nowBuy/nowSell/nowDelta/nowDeltaPct/nowTrades/nowPoc/nowOpen/nowHigh/nowLow. Every number is still moving; they error in a backtest.
// The numbers are BINANCE's market merged by the minute onto the chart candle: they say how the exchange traded, not what IQ Option's own quote did.
// delta is the true aggressor split when footShare() is 1 (the feed saw every trade of the bar), otherwise the kline taker split.
export interface BinanceReader { asset: string; at: (timeSec: number, tfSec: number) => import('./binancedata').BinanceAgg | undefined; /** the bar still forming (LIVE ONLY: absent in a replay/backtest) */ now?: (tfSec: number) => import('./binancedata').BinanceNow | undefined; /** Binance-vs-IQ lead/lag view (LIVE ONLY) */ lead?: () => { leader: 'binance' | 'iq' | 'none'; lagMs: number; corr: number; stable: number; gapBps: number; fresh: boolean; ok: boolean } | undefined }

/** `regime.*` - the REGIME TAB's classifier (analytics/regimescan.ts classifyRegimeRow, the exact function the tab runs: trend-up / trend-down / ranging / noise from the last 40 closed bars) for ANY timeframe, plus how long it has held.
 * A trailing "<tf>" string argument reads another timeframe ("15m trending while this 1m pulls back"); without it the script's own chart is read. Candle-derived, so it works in a backtest too.
 *   ok([tf])                        enough closed bars (60+) to classify
 *   kind([tf])                      "trend-up" | "trend-down" | "ranging" | "noise" | "unreadable"
 *   up()/down()/trending()/ranging()/noise()   booleans
 *   score()/er()/adx()/plusDI()/minusDI()/tStat()/r2()/position()/rangeAtr()/crossings()/flipRate()   the tab's metrics (position: 0 = box bottom, 1 = box top)
 *   age([maxScan], [tf])            CLOSED BARS the current label has held (1 = it just appeared on the last bar). Counted by re-classifying earlier bars, capped at maxScan (default 30, max 60) - a value equal to the cap means "at least that long"
 *   from([maxScan], [tf])           the label it replaced ("trend-up" | ... | "unknown" when history ran out first)
 *   flipped([bars], [tf])           true when the label changed within the last `bars` bars (default 3)
 *   reason([tf])                    the tab's plain-language reason string
 * Every method except ok() fails the script closed on too little history. */
const REGIME_MAX_SCAN = 60
const regimeCache = new WeakMap<MslSeriesCtx, { row: RegimeRow | null; ages: Map<number, { age: number; from: string }> }>()
function regimeCandles(s: MslSeriesCtx, upto: number): Candle[] {
  const n = s.close.length
  const from = Math.max(0, upto - (REGIME_WINDOW + 100))
  const out: Candle[] = []
  for (let i = from; i < upto; i++) out.push({ time: s.time?.[i] ?? i, open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i], volume: s.volume[i] })
  void n
  return out
}
function regimeMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  let c = regimeCache.get(s)
  if (!c) { c = { row: classifyRegimeRow(regimeCandles(s, s.close.length)), ages: new Map() }; regimeCache.set(s, c) }
  if (name === 'ok') return c.row !== null
  const row = c.row
  if (!row) {
    if (name === 'kind') return 'unreadable'
    throw new MslRuntimeError(`regime.${name}() needs at least ${MIN_BARS} closed bars - history is too thin to classify`)
  }
  const ageOf = (scan: number) => {
    const cap = Math.max(1, Math.min(REGIME_MAX_SCAN, Math.round(scan)))
    let hit = c!.ages.get(cap)
    if (!hit) {
      let age = 1
      let from = 'unknown'
      const n = s.close.length
      for (let k = 1; k <= cap; k++) {
        const r = n - k >= MIN_BARS ? classifyRegimeRow(regimeCandles(s, n - k)) : null
        if (!r) break
        if (r.regime !== row.regime) { from = r.regime; break }
        age++
      }
      hit = { age, from }
      c!.ages.set(cap, hit)
    }
    return hit
  }
  const scan = args[0] !== undefined && typeof args[0] === 'number' ? (args[0] as number) : 30
  switch (name) {
    case 'kind': return row.regime
    case 'up': return row.regime === 'trend-up'
    case 'down': return row.regime === 'trend-down'
    case 'trending': return row.regime === 'trend-up' || row.regime === 'trend-down'
    case 'ranging': return row.regime === 'ranging'
    case 'noise': return row.regime === 'noise'
    case 'score': return row.score
    case 'er': return row.er
    case 'adx': return row.adx
    case 'plusDI': return row.plusDI
    case 'minusDI': return row.minusDI
    case 'tStat': return row.tStat
    case 'r2': return row.r2
    case 'position': return row.position
    case 'rangeAtr': return row.rangeAtr
    case 'crossings': return row.crossings
    case 'flipRate': return row.flipRate
    case 'reason': return row.reason
    case 'age': return ageOf(scan).age
    case 'from': return ageOf(scan).from
    case 'flipped': { const bars = args[0] !== undefined && typeof args[0] === 'number' ? Math.max(1, Math.round(args[0] as number)) : 3; return ageOf(Math.max(bars + 1, 4)).age <= bars }
    default: throw new MslRuntimeError(`unknown regime method "regime.${name}(...)" - use ok/kind/up/down/trending/ranging/noise/score/er/adx/plusDI/minusDI/tStat/r2/position/rangeAtr/crossings/flipRate/reason/age/from/flipped`)
  }
}

/** `regimeboard.*` - the REGIME TAB's WHOLE-UNIVERSE BOARD as reads (plugins/regimescan.ts RegimeScanService.global, the same lists the tab renders): where THIS pair stands among every open pair on one timeframe. LIVE ONLY (a live cross-pair scan: fails closed in a backtest / replay).
 * An optional trailing "<tf>" string picks the timeframe (default: the strategy's own timeframe).
 *   ok([tf])           the board has scanned this pair
 *   kind([tf])         the list this pair sits on: "trend-up" | "trend-down" | "ranging" | "noise" | "unlisted"
 *   rank([tf])         1-based place within that list (1 = the tab's top row of the list; 0 = unlisted)
 *   size([tf])         how many pairs are on that same list
 *   score()/position() the tab's rank score / where price sits in its box (0 bottom .. 1 top)
 *   inTop(n,[tf])      true when this pair is within the top n of its list
 *   up()/down()/trending()/ranging()/noise()   booleans for the list kind
 *   count("trend-up"|"trend-down"|"ranging"|"noise", [tf])   how many pairs are on a list    universe([tf])   pairs classified */
export interface RegimeBoardLookup { tf: string; universe: number; classified: number; counts: Record<string, number>; kind: string; rank: number; size: number; score: number; position: number }
export interface RegimeBoardReader { asset: string; tf: string; lookup: (tf: string) => RegimeBoardLookup | null }
let regimeBoardReader: RegimeBoardReader | null = null
export function setRegimeBoardReader(r: RegimeBoardReader | null): void { regimeBoardReader = r }
function regimeBoardMethod(name: string, args: MslValue[], tfArg: string | undefined): MslValue {
  const r = regimeBoardReader
  if (!r) throw new MslRuntimeError('regimeboard.*() reads the live Regime tab board (a whole-universe scan), which is not available here (live only: not in a backtest or replay)')
  const known = ['ok', 'kind', 'rank', 'size', 'score', 'position', 'inTop', 'up', 'down', 'trending', 'ranging', 'noise', 'count', 'universe']
  if (!known.includes(name)) throw new MslRuntimeError(`unknown regimeboard method "regimeboard.${name}(...)" - use ${known.join('/')}`)
  const b = r.lookup(tfArg ?? r.tf)
  if (name === 'ok') return b !== null
  if (!b) throw new MslRuntimeError(`regimeboard.${name}() - the Regime board has no read for ${r.asset} on ${tfArg ?? r.tf} (not scanned yet, or too little history)`)
  switch (name) {
    case 'kind': return b.kind
    case 'rank': return b.rank
    case 'size': return b.size
    case 'score': return b.score
    case 'position': return b.position
    case 'inTop': { const n = Math.max(1, Math.round(Number(args[0] ?? 3))); return b.rank >= 1 && b.rank <= n }
    case 'up': return b.kind === 'trend-up'
    case 'down': return b.kind === 'trend-down'
    case 'trending': return b.kind === 'trend-up' || b.kind === 'trend-down'
    case 'ranging': return b.kind === 'ranging'
    case 'noise': return b.kind === 'noise'
    case 'universe': return b.classified
    case 'count': {
      const k = String(args[0] ?? '')
      if (!(k in b.counts)) throw new MslRuntimeError(`regimeboard.count("${k}") - use "trend-up", "trend-down", "ranging" or "noise"`)
      return b.counts[k]
    }
    default: return false
  }
}


/** `llboard.*` - the LEAD / LAG BOARD for THIS pair (plugins/leadlagboard.ts, analytics/leadlagboard.ts). LIVE ONLY (a whole-universe scan: fails closed in a backtest or replay).
 * Every open, ACTIVE asset (stalled, frozen, flat-feed or closed ones are excluded - see active()/why()) is cross-correlated with every other on one timeframe at lags 1-5 bars, so links nobody listed (US2000 vs EURUSD) are discovered.
 * Leaders are the assets whose past returns predict THIS pair's next bar (sorted strongest first); i is 1-based. Trailing "<tf>" string picks the timeframe (default = the strategy's own).
 *   ok() active() why() universe() activeCount()
 *   corrCount() corrAsset(i) corrRho(i)        assets moving WITH (+) or AGAINST (-) this pair right now (lag 0, |rho|*sqrt(n) >= 4.5 and |rho| >= 0.3)
 *   leaderCount() leader(i) lag(i) rho(i) rho0(i) z(i) stable(i) trigZ(i) expected(i) dir(i) pWin(i) hits(i) trials(i) hitRate(i)
 *        lag = bars this pair trails the leader, rho = corr(leader[t-lag], this[t]), z = |rho|*sqrt(n) standard errors, stable = same sign and >= 2 se in both halves of the window,
 *        trigZ = the leader's z-scored return that lands on this pair's NEXT bar, expected = rho*trigZ in this pair's sigma units, dir = +1/-1/0, pWin = model-implied chance the next bar goes that way (in-sample, optimistic),
 *        hits/trials/hitRate = what actually happened live for this edge (memory only, NaN below 10 trials)
 *   followerCount() follower(i) followerLag(i) followerRho(i) followerZ(i)     pairs THIS pair leads
 *   signal(minTrig?, minExpected?, needStable?) +1/-1/0: net direction of the leaders that pass the gates (defaults 1, 0.3, 1); 0 when none pass or they conflict
 *   signalExp(...) signalCount(...) signalLeader(...) conflict(...)             the same gates: summed expected move, how many leaders pass, the strongest one's ticker, whether passing leaders disagree
 * HONESTY: relationships are measured in-sample on the last 240 bars and drift; a lead found at 1m bar resolution is not a tick-speed edge; trade only what the live hits/trials back up. */
export interface LlEdgeV { leader: string; follower: string; lag: number; rho: number; rho0: number; n: number; z: number; stable: boolean; trigZ: number; trigRet: number; expected: number; dir: number; pWin: number; fresh: boolean; hits: number; trials: number }
export interface LlBoardLookup { tf: string; asset: string; active: boolean; why: string; universe: number; activeCount: number; correlated: { asset: string; rho: number; n: number }[]; leaders: LlEdgeV[]; followers: LlEdgeV[] }
export interface LlBoardReader { asset: string; tf: string; lookup: (tf: string) => LlBoardLookup | null }
let llBoardReader: LlBoardReader | null = null
export function setLlBoardReader(r: LlBoardReader | null): void { llBoardReader = r }
function llboardMethod(name: string, args: MslValue[], tfArg: string | undefined): MslValue {
  const r = llBoardReader
  if (!r) throw new MslRuntimeError('llboard.*() reads the live lead/lag board (a whole-universe scan), which is not available here (live only: not in a backtest or replay)')
  const known = ['ok', 'active', 'why', 'universe', 'activeCount', 'corrCount', 'corrAsset', 'corrRho', 'leaderCount', 'leader', 'lag', 'rho', 'rho0', 'z', 'stable', 'trigZ', 'expected', 'dir', 'pWin', 'hits', 'trials', 'hitRate', 'followerCount', 'follower', 'followerLag', 'followerRho', 'followerZ', 'signal', 'signalExp', 'signalCount', 'signalLeader', 'conflict']
  if (!known.includes(name)) throw new MslRuntimeError(`unknown llboard method "llboard.${name}(...)" - use ${known.join('/')}`)
  const b = r.lookup(tfArg ?? r.tf)
  if (name === 'ok') return b !== null
  if (!b) throw new MslRuntimeError(`llboard.${name}() - the lead/lag board has no read for ${r.asset} on ${tfArg ?? r.tf} (not scanned yet, or the asset is not open)`)
  const idx = (): number => { const v = args[0]; const i = typeof v === 'number' ? Math.round(v) : 1; if (!(i >= 1)) throw new MslRuntimeError(`llboard.${name}(i): i must be 1 or more (1 = strongest)`); return i - 1 }
  const gates = (): { tz: number; ex: number; st: boolean } => ({ tz: typeof args[0] === 'number' ? args[0] : 1, ex: typeof args[1] === 'number' ? args[1] : 0.3, st: args[2] === undefined ? true : !!args[2] })
  const passing = (): LlEdgeV[] => { const g = gates(); return b.leaders.filter((e) => e.fresh && e.dir !== 0 && Math.abs(e.trigZ) >= g.tz && Math.abs(e.expected) >= g.ex && (!g.st || e.stable)) }
  const L = (): LlEdgeV | undefined => b.leaders[idx()]
  const F = (): LlEdgeV | undefined => b.followers[idx()]
  switch (name) {
    case 'active': return b.active
    case 'why': return b.why
    case 'universe': return b.universe
    case 'activeCount': return b.activeCount
    case 'corrCount': return b.correlated.length
    case 'corrAsset': return b.correlated[idx()]?.asset ?? ''
    case 'corrRho': return b.correlated[idx()]?.rho ?? NaN
    case 'leaderCount': return b.leaders.length
    case 'leader': return L()?.leader ?? ''
    case 'lag': return L()?.lag ?? NaN
    case 'rho': return L()?.rho ?? NaN
    case 'rho0': return L()?.rho0 ?? NaN
    case 'z': return L()?.z ?? NaN
    case 'stable': return L()?.stable ?? false
    case 'trigZ': return L()?.trigZ ?? NaN
    case 'expected': return L()?.expected ?? NaN
    case 'dir': return L()?.dir ?? 0
    case 'pWin': return L()?.pWin ?? NaN
    case 'hits': return L()?.hits ?? 0
    case 'trials': return L()?.trials ?? 0
    case 'hitRate': { const e = L(); return e && e.trials >= 10 ? e.hits / e.trials : NaN }
    case 'followerCount': return b.followers.length
    case 'follower': return F()?.follower ?? ''
    case 'followerLag': return F()?.lag ?? NaN
    case 'followerRho': return F()?.rho ?? NaN
    case 'followerZ': return F()?.z ?? NaN
    case 'signalCount': return passing().length
    case 'signalExp': return passing().reduce((a, e) => a + e.expected, 0)
    case 'signalLeader': { const p = passing().sort((x, y) => Math.abs(y.expected) - Math.abs(x.expected)); return p[0]?.leader ?? '' }
    case 'conflict': { const p = passing(); return p.some((e) => e.dir > 0) && p.some((e) => e.dir < 0) }
    case 'signal': { const p = passing(); if (!p.length) return 0; const up = p.some((e) => e.dir > 0), dn = p.some((e) => e.dir < 0); return up && dn ? 0 : up ? 1 : -1 }
    default: return false
  }
}
/** `panels.*` - read what a SAVED Panel Builder panel shows for THIS pair (live only; the panel's script is evaluated for the pair, cached for its refresh window).
 *   panels.ok("Panel")              1 when the panel exists and evaluates for this pair
 *   panels.col("Panel", "Column")   the panel's table column value for this pair (a spark column returns its last point)
 *   panels.card("Panel", "Label")   a stat tile / card this pair's run declared     panels.agg("Panel", "Label")   a cross-pair stat tile (over the panel's scanned pairs)
 *   panels.shown("Panel")           0 when the panel's script hid this pair (panel.hide())    panels.group("Panel")   the table group this pair fell into
 *   panels.sort("Panel")  panels.heat("Panel")  the sort / heat value     panels.call("Panel")  "call"|"put"|"none" and panels.conf("Panel") its call/put/confidence verdict
 * A trailing tf string reads the panel at another timeframe (default = the panel's saved timeframe). A panel script cannot read panels (no nesting). */
export interface PanelReadResult { ok: boolean; error?: string; hidden: boolean; cols: Record<string, number | string | number[]>; cards: Record<string, number | string>; aggs: Record<string, number>; group?: string; sort?: number; heat?: number; direction?: string; confidence?: number }
export interface PanelReader { asset: string; tf: string; read: (panel: string, tf?: string) => PanelReadResult | null; nested?: boolean }
let panelReader: PanelReader | null = null
export function getPanelReader(): PanelReader | null { return panelReader }
export function setPanelReader(r: PanelReader | null): void { panelReader = r }
function panelsMethod(name: string, args: MslValue[], tfArg: string | undefined): MslValue {
  const r = panelReader
  if (!r) throw new MslRuntimeError('panels.*() reads a saved Panel Builder panel, which is not available here (live only: not in a backtest or replay)')
  const known = ['ok', 'col', 'card', 'agg', 'shown', 'group', 'sort', 'heat', 'call', 'conf']
  if (!known.includes(name)) throw new MslRuntimeError(`unknown panels method "panels.${name}(...)" - use ${known.join('/')}`)
  const pn = String(args[0] ?? '')
  if (!pn) throw new MslRuntimeError(`panels.${name}(): the first argument is the saved panel's name`)
  let res: PanelReadResult | null
  try { res = r.read(pn, tfArg) } catch (e) { if (name === 'ok') return false; throw e }
  if (name === 'ok') return !!res && res.ok
  if (!res || !res.ok) throw new MslRuntimeError(`panels.${name}("${pn}"): ${res?.error ?? 'no such saved panel'}`)
  const pick = <T,>(m: Record<string, T>, what: string): T => {
    const l = String(args[1] ?? '')
    if (!(l in m)) throw new MslRuntimeError(`panels.${name}("${pn}", "${l}"): no ${what} with that label${Object.keys(m).length ? ` - this panel has: ${Object.keys(m).slice(0, 12).join(', ')}` : ' (the panel declares none for this pair)'}`)
    return m[l]
  }
  switch (name) {
    case 'col': { const v = pick(res.cols, 'column'); return Array.isArray(v) ? (v.length ? v[v.length - 1] : NaN) : v }
    case 'card': return pick(res.cards, 'card')
    case 'agg': return pick(res.aggs, 'cross-pair tile')
    case 'shown': return !res.hidden
    case 'group': return res.group ?? ''
    case 'sort': return res.sort ?? NaN
    case 'heat': return res.heat ?? NaN
    case 'call': return res.direction ?? 'none'
    case 'conf': return res.confidence ?? 0
    default: return 0
  }
}

/** `otcfp.*` - the OTC VELOCITY FOOTPRINT panel (analytics/otcfootprint.ts buildFootprint, the same function the panel's /otc_footprint route runs) as MSL reads. LIVE ONLY: it reads the OTC tick buffer the footprint collector records
 * (sidecar 100ms prints), so it works on OTC pairs the collector has ticks for and fails closed in a backtest / replay. `minutes` = the window (the panel's selector, default 30), `bucketSec` = the bar length (default 60).
 *   otcfp.summary([minutes], [bucketSec])  the panel's header: ok, signal ("call"|"put"|"none"), score (0-100, the "CALL 67"), netDelta (up-ticks minus down-ticks), ratio (avg speed ratio, >1 = up faster), poc (dominant point of control), up, dn, buckets, cadenceMs, source, note
 *   otcfp.bucket([back], [minutes], [bucketSec])  one bar's card: back 0 = the newest (still forming) bar, 1 = the last COMPLETE bar (default), 2 = the one before ... Fields: ok, barTime, open, high, low, close, delta (up - dn ticks), ratio (dn avg ms / up avg ms, >1 = pushing up faster), stagnation (POC density vs the median row, >= 3 = the script is looping there), closePos (0 low .. 1 high),
 *     poc, pocTicks, closeOnPoc (the bar closed exactly on its POC), divergence ("put-trap" heavy up-delta closing at the low | "call-trap" heavy down-delta closing at the high | "none"), exhaustion ("up"|"down"|"none": one side ticking >= 3x faster), up, dn (tick counts), upMs, dnMs (avg ms between prints), forming (true for back 0)
 * Descriptive reads of the tick generator's behaviour, not volume. Run your own check before trading them. */
export interface OtcFpReader { asset: string; build: (minutes: number, bucketSec: number) => import('./otcfootprint').FootprintResult | null }
let otcfpReader: OtcFpReader | null = null
export function setOtcFpReader(r: OtcFpReader | null): void { otcfpReader = r }
function otcfpMethod(name: string, args: MslValue[]): MslValue {
  if (name !== 'summary' && name !== 'bucket') throw new MslRuntimeError(`unknown otcfp method "otcfp.${name}(...)" - use summary([minutes],[bucketSec]) or bucket([back],[minutes],[bucketSec])`)
  const r = otcfpReader
  if (!r) throw new MslRuntimeError('otcfp.*() reads the live OTC tick buffer, which is not available here (live only: not in a backtest or replay)')
  const nums = args.filter((a): a is number => typeof a === 'number')
  const clampN = (v: number | undefined, d: number, lo: number, hi: number) => (v !== undefined && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d)
  if (name === 'summary') {
    const fp = r.build(clampN(nums[0], 30, 1, 240), clampN(nums[1], 60, 5, 3600))
    if (!fp || !fp.buckets.length) return bundleValue({ ok: false, signal: 'none', score: 0, netDelta: 0, ratio: 1, poc: 0, up: 0, dn: 0, buckets: 0, cadenceMs: 0, source: 'none', note: 'tick buffer cold' })
    const s = fp.summary
    return bundleValue({ ok: true, signal: s.signal, score: s.score, netDelta: s.netDelta, ratio: s.avgSpeedRatio, poc: s.dominantPoc, up: s.totalUp, dn: s.totalDn, buckets: fp.buckets.length, cadenceMs: fp.cadenceMs ?? 0, source: fp.dataSource, note: s.note })
  }
  const back = clampN(nums[0], 1, 0, 60)
  const fp = r.build(clampN(nums[1], 30, 1, 240), clampN(nums[2], 60, 5, 3600))
  const b = fp && fp.buckets.length > back ? fp.buckets[fp.buckets.length - 1 - back] : null
  if (!b) return bundleValue({ ok: false, barTime: 0, open: 0, high: 0, low: 0, close: 0, delta: 0, ratio: 1, stagnation: 0, closePos: 0.5, poc: 0, pocTicks: 0, closeOnPoc: false, divergence: 'none', exhaustion: 'none', up: 0, dn: 0, upMs: 0, dnMs: 0, forming: back === 0 })
  return bundleValue({ ok: true, barTime: b.time, open: b.open, high: b.high, low: b.low, close: b.close, delta: b.velDelta, ratio: b.speedRatio, stagnation: b.stagnation, closePos: b.closePos, poc: b.pocPrice, pocTicks: b.pocTicks, closeOnPoc: Math.abs(b.close - b.pocPrice) < 1e-12,
    divergence: b.divergence ?? 'none', exhaustion: b.exhaustion ?? 'none', up: b.upTicks, dn: b.dnTicks, upMs: b.upAvgMs, dnMs: b.dnAvgMs, forming: back === 0 })
}
/** `otc.*` - the OTC ANCHOR CLOCK (plugins/otcwatch.ts) as MSL reads. The research (work reports Dec 2026, 24+ days of harvested candles, 275 anchor
 * events on 11 exotic pairs + probes of the 10 iqOS OTC pairs) says an OTC feed is a quantized geometric random walk with constant per-pair vol,
 * Gaussian steps, no autocorrelation / vol clustering / mean reversion - interrupted ONCE A DAY by a scheduled re-anchor jump at a FIXED wall-clock
 * minute per pair (100% of events on the pair's minute; feed goes dark ~300s before the jump bar; the jump direction is a coin flip and the path
 * gives zero warning). The clock is therefore perfectly predictable in TIME and in NOTHING else: use it to keep expiries clear of the pair's anchor,
 * never to pick direction. The reader supplies the per-pair fingerprint + the LEARNED jump slots (otcfinger.ts jumpSchedule, >= minDays recurrence)
 * and optionally a MEASURED prior minute (research table) used only while no learned slot exists. */
export interface OtcReaderRow {
  ok: boolean
  reason?: string
  jumpCount: number
  spanDays: number
  fingerprint: { verdict: string; generatorScore: number; kurtosis: number; acf1: number; absAcf1: number; vr4: number; vr8: number; vr16: number; annVolPct: number; gapPct: number; flatPct: number } | null
  slots: { minuteOfDay: number; days: number; hits: number; meanPct: number; meanAbsPct: number; upShare: number; lastTs: number }[]
  /** measured prior (research table): jump-bar OPEN minute-of-day UTC. Used ONLY when no learned slot exists yet; `state()`/`noTrade()` stay honest
   * about the difference through `anchorSource()`. */
  priorMinute?: number
}
export type OtcReader = (asset?: string) => OtcReaderRow | null
let otcReader: OtcReader | null = null
export function setOtcReader(r: OtcReader | null): void { otcReader = r }
/** the jump lands inside the bar that OPENS at minuteOfDay - a 5m feed makes the exposed bar [M, M+5); the measured feed blackout is the ~300s BEFORE it. */
const OTC_JUMP_BAR_MIN = 5
const OTC_ANCHOR_WINDOW_MIN = 15
const OTC_FP_METHODS = new Set(['verdict', 'score', 'kurt', 'gaps', 'volPct'])
const pad2 = (n: number): string => String(Math.floor(n)).padStart(2, '0')
const otcHhmm = (minuteOfDay: number): string => `${pad2((minuteOfDay % 1440) / 60)}:${pad2(minuteOfDay % 60)}`
function otcMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const USE = 'use ok/verdict/score/kurt/vr(n)/gaps/volPct/jumps/slots/slotTime(n)/slotDays(n)/slotUp(n)/slotPct(n)/anchorMinute/anchorSource/minsToJump/minsToAnchor/minsSinceJump/safe(mins)/state/noTrade'
  if (!(OTC_FP_METHODS.has(name) || name === 'ok' || name === 'vr' || name === 'jumps' || name === 'slots' || name === 'slotTime' || name === 'slotDays' || name === 'slotUp' || name === 'slotPct' || name === 'anchorMinute' || name === 'anchorSource' || name === 'minsToJump' || name === 'minsToAnchor' || name === 'minsSinceJump' || name === 'safe' || name === 'state' || name === 'noTrade')) throw new MslRuntimeError(`unknown otc method "otc.${name}(...)" - ${USE}`)
  const asset = ctx.series?.asset
  if (!asset) throw new MslRuntimeError(`otc.${name}() needs the evaluated pair (the reader is per-asset) - the caller built no series asset for this evaluation`)
  // live: the OTC watch service row. Elsewhere (backtests, no service): the measured anchor PRIOR still answers every TIME-based method; fingerprint/learned-slot methods need the service.
  let row = otcReader ? otcReader(asset) : null
  if (!row) {
    const pm = anchorPrior(asset)
    const timeOnly = name === 'anchorMinute' || name === 'anchorSource' || name === 'minsToJump' || name === 'minsToAnchor' || name === 'minsSinceJump' || name === 'safe' || name === 'state' || name === 'noTrade'
    if (pm === undefined || !timeOnly) throw new MslRuntimeError(otcReader ? `otc.${name}() could not read the OTC watch row for ${asset} (no candle history yet?)` : `otc.${name}() reads the live OTC watch service (fingerprint / learned slots), not available here (backtest); only the time-based methods (anchorMinute/anchorSource/minsToAnchor/minsSinceJump/safe/state/noTrade) work from the measured prior, and only for pairs that have one`)
    row = { ok: false, reason: 'no live OTC watch service - measured anchor prior only', fingerprint: null, slots: [], jumpCount: 0, priorMinute: pm } as unknown as NonNullable<ReturnType<NonNullable<typeof otcReader>>>
  }
  const fp = row.fingerprint
  if (OTC_FP_METHODS.has(name) && (!row.ok || !fp)) throw new MslRuntimeError(`otc.${name}() needs a fingerprint for ${asset} - ${row.reason ?? 'not enough closed 5m bars yet'} - guard the call with otc.ok()`)
  const rawSlots = row.slots ?? []
  const slots = rawSlots.length ? rawSlots : (row.priorMinute !== undefined ? [{ minuteOfDay: row.priorMinute, days: 0, hits: 0, meanPct: 0, meanAbsPct: NaN, upShare: NaN, lastTs: 0 }] : [])
  const idx = (): number => { const n = args[0]; if (typeof n !== 'number' || !Number.isFinite(n)) throw new MslRuntimeError(`otc.${name}(n) needs the 1-indexed slot number`); const i = Math.round(n) - 1; if (i < 0 || i >= rawSlots.length) throw new MslRuntimeError(`otc.${name}(${n}) - ${asset} has ${rawSlots.length} learned slot(s)`); return i }
  switch (name) {
    case 'ok': return row.ok
    case 'verdict': return fp!.verdict
    case 'score': return fp!.generatorScore
    case 'kurt': return fp!.kurtosis
    case 'vr': { const n = args[0]; if (n !== 4 && n !== 8 && n !== 16) throw new MslRuntimeError('otc.vr(n) needs n = 4, 8 or 16 (variance ratios at those horizons)'); return n === 4 ? fp!.vr4 : n === 8 ? fp!.vr8 : fp!.vr16 }
    case 'gaps': return fp!.gapPct
    case 'volPct': return fp!.annVolPct
    case 'jumps': return row.jumpCount
    case 'slots': return rawSlots.length
    case 'slotTime': return otcHhmm(slots[idx()].minuteOfDay)
    case 'slotDays': return slots[idx()].days
    case 'slotUp': return slots[idx()].upShare
    case 'slotPct': return slots[idx()].meanAbsPct
    case 'anchorMinute': { const i = args.length && typeof args[0] === 'number' && Number.isFinite(args[0]) ? idx() : 0; return slots.length ? otcHhmm(slots[Math.min(i, slots.length - 1)].minuteOfDay) : (row.priorMinute !== undefined ? otcHhmm(row.priorMinute) : '') }
    case 'anchorSource': return rawSlots.length ? 'learned' : (row.priorMinute !== undefined ? 'prior' : 'none')
    case 'minsToJump': case 'minsToAnchor': {
      if (!slots.length) return -1
      const mod = Math.floor(evalNowMs(ctx) / 60000) % 1440
      return Math.min(...slots.map((s) => (s.minuteOfDay - mod + 1440) % 1440))
    }
    case 'minsSinceJump': {
      if (!slots.length) return -1
      const mod = Math.floor(evalNowMs(ctx) / 60000) % 1440
      return Math.min(...slots.map((s) => (mod - s.minuteOfDay + 1440) % 1440))
    }
    case 'safe': {
      const mins = args[0]
      if (typeof mins !== 'number' || !Number.isFinite(mins) || mins < 0) throw new MslRuntimeError(`otc.safe(mins) needs the trade's expiry in minutes as a number`)
      if (!slots.length) return true
      const mod = Math.floor(evalNowMs(ctx) / 60000) % 1440
      return !slots.some((s) => {
        const inJumpBar = (mod - s.minuteOfDay + 1440) % 1440 < OTC_JUMP_BAR_MIN // the jump bar is happening NOW
        const to = (s.minuteOfDay - mod + 1440) % 1440
        return inJumpBar || (to > 0 && to <= Math.round(mins)) // an expiry at now+mins lands on/inside the jump minute
      })
    }
    case 'state': {
      if (!slots.length) return 'unknown'
      const mod = Math.floor(evalNowMs(ctx) / 60000) % 1440
      const since = Math.min(...slots.map((s) => (mod - s.minuteOfDay + 1440) % 1440))
      const to = Math.min(...slots.map((s) => (s.minuteOfDay - mod + 1440) % 1440))
      if (since < OTC_JUMP_BAR_MIN) return 'jump' // inside the re-anchor bar itself: direction is a coin flip
      if (to <= OTC_JUMP_BAR_MIN) return 'blackout' // [M-5, M): the measured ~300s feed silence before the jump bar
      if (to <= OTC_ANCHOR_WINDOW_MIN) return 'pre' // [M-15, M-5): last clean window - keep expiries shorter than minsToAnchor - 5
      return 'open'
    }
    case 'noTrade': return otcMethod('state', args, ctx) === 'jump' || otcMethod('state', args, ctx) === 'blackout' || otcMethod('state', args, ctx) === 'pre'
    default: throw new MslRuntimeError(`unknown otc method "otc.${name}(...)" - ${USE}`)
  }
}

// ---------------- ff.* : what Forex Factory's public "Trades" feed traders just OPENED (LIVE ONLY) ----------------
// ff.dir(mins [, minTraders [, minShare [, "SYM"]]]) = +1 / -1 / 0: which way the distinct traders who OPENED in the last `mins` minutes lean (needs minTraders openers, default 2, and the winning side
// to hold minShare of them, default 0.7). ff.longs(mins [, "SYM"]) / shorts / opens / net (longs - shorts) / traders / closedLong / closedShort count DISTINCT TRADERS, never lots: the feed has no size.
// ONE-TRADER SIGNAL: ff.signal(mins [, "SYM"]) = +1 / -1 / 0, the direction of the NEWEST open on the pair in the last `mins` minutes (one trader is enough); ff.signalPrice(mins) = the price that trader got in
// (0 = none); ff.signalAge(mins) = seconds since it; ff.claim(holdMins) = spend it: every Forex Factory event on the pair up to now + holdMins is ignored, so nothing re-triggers while the trade runs (only a saved strategy running for real claims).
// FOLLOW ONE TRADER: ff.traderSignal(mins, "name" [, "SYM"]) / traderPrice / traderAge = the newest unspent open BY THAT TRADER (name is the Forex Factory username, any case) in the last mins. RANK WHO TO FOLLOW from the closed trades the poller
// saw (kept 14 days): ff.traderTrades("name" [, hours]) / traderWinRate (%) / traderScore (the Wilson 80% lower bound of the win rate, %, the ranking score) / traderAvgReturn (% per closed trade), all on the evaluated pair, hours default 168.
// ff.pick("name", rank, minTrades [, hours]) = the trader to follow: the name when one is given, else the rank-th best (1 = best) with at least minTrades closed trades on this pair ("" = nobody qualifies yet, so traderSignal reads 0).
// ff.ok() = the feed was fetched in the last 3 minutes. ff.age() = seconds since that fetch. ff.since(["SYM"]) = seconds since the newest event on the pair (999999 = none seen).
// The pair defaults to the evaluated asset (any broker spelling of gold, "XAUUSD", "Gold/USD", "Xauusdc", is ONE symbol). A stale or blocked feed makes every count 0 and dir 0, so a script never trades on old data.
// Live only: a backtest / replay has no recorded feed, so it errors instead of inventing a number. OTC pairs are synthetic and have no Forex Factory feed.
export interface FfReader { ok: () => boolean; ageSec: () => number; summary: (sym: string, windowSec: number) => FfSummary; sinceSec: (sym: string) => number; /** newest unclaimed open on the pair (one trader is enough) */ signal: (sym: string, windowSec: number, who?: string) => { dir: 1 | -1; price: number | null; ts: number; nowSec: number } | null; /** ranked trader records on the pair (see TraderBook) */ ranking?: (sym: string, hours: number, minTrades: number) => TraderStat[]; statOf?: (who: string, sym: string, hours: number) => TraderStat | null; /** ignore every Forex Factory event on the pair up to now + holdSec (the signal is spent and nothing new counts while the trade runs) */ claim: (sym: string, holdSec: number) => void }
let ffReader: FfReader | null = null
export function setFfReader(r: FfReader | null): void { ffReader = r }
const FF_COUNTS = new Set(['longs', 'shorts', 'opens', 'net', 'traders', 'closedLong', 'closedShort'])
const FF_SIGNAL = new Set(['signal', 'signalPrice', 'signalAge', 'claim'])
// TRADER reads: follow ONE named Forex Factory trader, and rank who is worth following
const FF_TRADER = new Set(['traderSignal', 'traderPrice', 'traderAge', 'traderTrades', 'traderWinRate', 'traderScore', 'traderAvgReturn', 'pick'])
function ffTraderMethod(name: string, args: MslValue[], ctx: EvalEnv, r: FfReader): MslValue {
  const strs = args.filter((a) => typeof a === 'string') as string[]
  const nums = args.filter((a) => typeof a === 'number') as number[]
  const who = (strs[0] ?? '').trim()
  const asset = strs.length > 1 ? strs[strs.length - 1] : ctx.series?.asset
  if (!asset) throw new MslRuntimeError(`ff.${name}() needs the evaluated pair, or pass it as the last string`)
  if (isOtcTicker(asset)) throw new MslRuntimeError(`ff.${name}() has no feed for ${asset}: OTC pairs are synthetic, Forex Factory only shows real markets`)
  const sym = ffCanonical(asset)
  if (name === 'traderSignal' || name === 'traderPrice' || name === 'traderAge') {
    const mins = nums.length ? nums[0] : 3
    if (!Number.isFinite(mins) || mins <= 0 || mins > 180) throw new MslRuntimeError(`ff.${name}(mins, "trader"): mins must be between 0 and 180`)
    const sg = who && r.ok() ? r.signal(sym, Math.round(mins * 60), who) : null
    if (name === 'traderSignal') return sg ? sg.dir : 0
    if (name === 'traderPrice') return sg && sg.price ? sg.price : 0
    return sg ? Math.max(0, sg.nowSec - sg.ts) : 999999
  }
  // record reads: hours of history to look back over (default 168 = 7 days; the book keeps 14)
  if (name === 'pick') {
    // ff.pick("name", rank, minTrades [, hours] [, "SYM"]): the trader to follow. A name given wins; an empty name means the rank-th best trader (1 = best) with at least minTrades closed trades on this pair.
    if (who) return who
    if (!r.ranking) return ''
    const rank = Math.max(1, Math.round(nums.length ? nums[0] : 1))
    const minTrades = Math.max(1, Math.round(nums.length > 1 ? nums[1] : 5))
    const hours = nums.length > 2 ? nums[2] : 168
    const list = r.ranking(sym, hours, minTrades)
    return list[rank - 1]?.trader ?? ''
  }
  const hours = nums.length ? nums[0] : 168
  const st = who && r.statOf ? r.statOf(who, sym, hours) : null
  if (!st) return 0
  switch (name) {
    case 'traderTrades': return st.trades
    case 'traderWinRate': return st.winRate
    case 'traderScore': return st.score
    default: return st.avgReturn
  }
}
function ffMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const USE = 'use ok/age/since/dir/longs/shorts/opens/net/traders/closedLong/closedShort/signal/signalPrice/signalAge/claim/pick/traderSignal/traderPrice/traderAge/traderTrades/traderWinRate/traderScore/traderAvgReturn'
  if (!(FF_COUNTS.has(name) || FF_SIGNAL.has(name) || FF_TRADER.has(name) || name === 'dir' || name === 'ok' || name === 'age' || name === 'since')) throw new MslRuntimeError(`unknown ff method "ff.${name}(...)" - ${USE}`)
  if (inMslBacktest()) throw new MslRuntimeError(`ff.${name}() is live-only: the Forex Factory feed is not recorded for replay, so it never runs in a backtest (the signal log at /ff_eval measures it forward instead)`)
  const r = ffReader
  if (!r) throw new MslRuntimeError('ff.*() has no Forex Factory feed here: the feed service is off or has not started')
  if (name === 'ok') return r.ok()
  if (name === 'age') return r.ageSec()
  if (FF_TRADER.has(name)) return ffTraderMethod(name, args, ctx, r)
  const strs = args.filter((a) => typeof a === 'string') as string[]
  const nums = args.filter((a) => typeof a === 'number') as number[]
  const asset = strs.length ? strs[strs.length - 1] : ctx.series?.asset
  if (name === 'since') {
    if (!asset) return 999999
    return r.ok() ? r.sinceSec(ffCanonical(asset)) : 999999
  }
  if (!asset) throw new MslRuntimeError(`ff.${name}() needs the evaluated pair, or pass it: ff.${name}(3, "XAUUSD")`)
  if (isOtcTicker(asset)) throw new MslRuntimeError(`ff.${name}() has no feed for ${asset}: OTC pairs are synthetic, Forex Factory only shows real markets`)
  const mins = nums.length ? nums[0] : 3
  if (!Number.isFinite(mins) || mins <= 0 || mins > 180) throw new MslRuntimeError(`ff.${name}(mins): mins must be between 0 and 180`)
  const sym = ffCanonical(asset)
  if (FF_SIGNAL.has(name)) {
    if (name === 'claim') {
      // spends the current signal and mutes the pair's Forex Factory events until now + mins. Only a SAVED strategy running for real may do it - a Test-button preview must not eat a live signal.
      if (!String(ctx.stateKeyPrefix ?? '').startsWith('meta:')) return false
      r.claim(sym, Math.round(mins * 60))
      return true
    }
    const sg = r.ok() ? r.signal(sym, Math.round(mins * 60)) : null
    if (name === 'signal') return sg ? sg.dir : 0
    if (name === 'signalPrice') return sg && sg.price ? sg.price : 0
    return sg ? Math.max(0, sg.nowSec - sg.ts) : 999999
  }
  const sm = r.ok() ? r.summary(sym, Math.round(mins * 60)) : { sym, windowSec: Math.round(mins * 60), opens: 0, longs: 0, shorts: 0, net: 0, traders: 0, closedLong: 0, closedShort: 0, lastTs: 0 }
  if (name === 'dir') return r.ok() ? ffDirection(sm, nums.length > 1 ? nums[1] : 2, nums.length > 2 ? nums[2] : 0.7) : 0
  return sm[name as 'longs' | 'shorts' | 'opens' | 'net' | 'traders' | 'closedLong' | 'closedShort']
}

// ---------------- mfb.* : Myfxbook "Community Outlook" - how the verified-account community is positioned (LIVE ONLY) ----------------
// mfb.long(["SYM"]) / mfb.short() = % of the community's positions on that side (0-100). mfb.skew() = long% - short% (-100..100). mfb.dir(minPct = 60) = +1 when the LONG share is >= minPct, -1 when the SHORT share is, else 0
// (the crowd's side - a script decides whether to follow or fade it). mfb.longLots() / shortLots() / longPos() / shortPos() / pos() (total open positions: use it to ignore thin symbols). mfb.popularity() (0-100), mfb.traders() (% of
// traders trading the symbol). mfb.avgLong() / avgShort() = the average entry price of each side, mfb.price() = the price on the page, mfb.longPips() / shortPips() = pips the AVERAGE long / short is in profit (negative = underwater).
// mfb.longChange(mins) = change of the long share in percentage points over the last mins; mfb.netLotsChange(mins) = change of (long lots - short lots); both 0 until that much history has been collected (in-memory, lost on restart).
// HEAT MAP (the same site's forex heat map): mfb.heat(mins) = % price change over the window, mins snaps to the nearest of 1, 5, 15, 30, 60, 240, 1440 (daily), 10080 (weekly), 43200 (monthly); mfb.heatOpen(mins) = that window's opening price; mfb.heatOk() = the heat map was fetched in the last 5 minutes (it has its own feed: ok() is the outlook's).
// mfb.has() = the symbol is on the page. mfb.ok() = fetched in the last 5 minutes; mfb.age() = seconds since. The pair defaults to the evaluated asset (XAUUSD-op = XAUUSD); a stale feed makes every read 0.
// Live only: Myfxbook is not recorded for replay, so a backtest errors instead of inventing a number. OTC pairs are synthetic and have no community data.
export interface MfbReaderRow { shortPct: number; longPct: number; shortLots: number; longLots: number; shortPos: number; longPos: number; popularity: number; tradersPct: number; avgShort: number; avgLong: number; shortPips: number; longPips: number; price: number }
export interface MfbHeatReaderRow { price: number; frames: Record<number, { pct: number; open: number }> }
export interface MfbReader { ok: () => boolean; ageSec: () => number; row: (sym: string) => MfbReaderRow | undefined; change: (sym: string, mins: number) => { longPct: number; netLots: number } | null; heatOk?: () => boolean; heat?: (sym: string) => MfbHeatReaderRow | undefined }
let mfbReader: MfbReader | null = null
export function setMfbReader(r: MfbReader | null): void { mfbReader = r }
const MFB_ROW: Record<string, (r: MfbReaderRow) => number> = {
  long: (r) => r.longPct, short: (r) => r.shortPct, skew: (r) => r.longPct - r.shortPct,
  longLots: (r) => r.longLots, shortLots: (r) => r.shortLots, longPos: (r) => r.longPos, shortPos: (r) => r.shortPos, pos: (r) => r.longPos + r.shortPos,
  popularity: (r) => r.popularity, traders: (r) => r.tradersPct, avgLong: (r) => r.avgLong, avgShort: (r) => r.avgShort, price: (r) => r.price, longPips: (r) => r.longPips, shortPips: (r) => r.shortPips,
}
function mfbMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const USE = 'use ok/age/has/long/short/skew/dir/longLots/shortLots/longPos/shortPos/pos/popularity/traders/avgLong/avgShort/price/longPips/shortPips/longChange/netLotsChange/heat/heatOpen/heatOk'
  const known = name in MFB_ROW || ['ok', 'age', 'has', 'dir', 'longChange', 'netLotsChange', 'heat', 'heatOpen', 'heatOk'].includes(name)
  if (!known) throw new MslRuntimeError(`unknown mfb method "mfb.${name}(...)" - ${USE}`)
  if (inMslBacktest()) throw new MslRuntimeError(`mfb.${name}() is live-only: the Myfxbook community data is not recorded for replay, so it never runs in a backtest`)
  const r = mfbReader
  if (!r) throw new MslRuntimeError('mfb.*() has no Myfxbook data here: the feed service is off or has not started')
  if (name === 'ok') return r.ok()
  if (name === 'age') return r.ageSec()
  if (name === 'heatOk') return !!(r.heatOk && r.heatOk())
  const strs = args.filter((a) => typeof a === 'string') as string[]
  const nums = args.filter((a) => typeof a === 'number') as number[]
  const asset = strs.length ? strs[strs.length - 1] : ctx.series?.asset
  if (!asset) throw new MslRuntimeError(`mfb.${name}() needs the evaluated pair, or pass it: mfb.${name}("EURUSD")`)
  if (isOtcTicker(asset)) throw new MslRuntimeError(`mfb.${name}() has no data for ${asset}: OTC pairs are synthetic, Myfxbook only covers real markets`)
  const sym = mfbCanonical(asset)
  if (name === 'heat' || name === 'heatOpen') {
    const hm = r.heatOk && r.heatOk() && r.heat ? r.heat(sym) : undefined
    const mins = nums.length ? nums[0] : 15
    if (!Number.isFinite(mins) || mins <= 0) throw new MslRuntimeError(`mfb.${name}(mins): mins must be a positive number of minutes (1, 5, 15, 30, 60, 240, 1440, 10080 or 43200)`)
    const f = hm ? hm.frames[mfbHeatFrame(mins)] : undefined
    return f ? (name === 'heat' ? f.pct : f.open) : 0
  }
  const row = r.ok() ? r.row(sym) : undefined
  if (name === 'has') return !!row
  if (name === 'dir') return row ? mfbDirection(row as MfbRow, nums.length ? nums[0] : 60) : 0
  if (name === 'longChange' || name === 'netLotsChange') {
    const mins = nums.length ? nums[0] : 15
    if (!Number.isFinite(mins) || mins <= 0 || mins > 360) throw new MslRuntimeError(`mfb.${name}(mins): mins must be between 0 and 360`)
    const c = row ? r.change(sym, mins) : null
    return c ? (name === 'longChange' ? c.longPct : c.netLots) : 0
  }
  return row ? MFB_ROW[name](row) : 0
}

let binanceReader: BinanceReader | null = null
export function setBinanceReader(r: BinanceReader | null): void { binanceReader = r }
const BINANCE_LEAD_METHODS = new Set(['gap', 'leadMs', 'leadCorr', 'leadStable', 'leadOk'])
const BINANCE_NOW_METHODS = new Set(['live', 'age', 'nowVolume', 'nowBuy', 'nowSell', 'nowDelta', 'nowDeltaPct', 'nowTrades', 'nowPoc', 'nowOpen', 'nowHigh', 'nowLow'])
const BINANCE_METHODS = new Set(['ok', 'volume', 'buyVolume', 'sellVolume', 'delta', 'deltaPct', 'trades', 'quoteVolume', 'poc', 'pocPos', 'footShare', 'real', 'complete', 'cumDelta'])
function binanceMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  if (!BINANCE_METHODS.has(name) && !BINANCE_NOW_METHODS.has(name) && !BINANCE_LEAD_METHODS.has(name)) throw new MslRuntimeError(`unknown binance method "binance.${name}(...)" - use ${[...BINANCE_METHODS, ...BINANCE_NOW_METHODS, ...BINANCE_LEAD_METHODS].join('/')}`)
  const r = binanceReader
  if (!r) throw new MslRuntimeError('binance.*() has no Binance data here: it works on BTCUSD and ETHUSD while the Binance feed is on')
  if (BINANCE_LEAD_METHODS.has(name)) {
    // Binance vs IQ lead/lag: only exists live (it compares the two LIVE price streams), so a backtest/replay fails loudly instead of inventing a number
    if (!r.lead) throw new MslRuntimeError(`binance.${name}() compares the live Binance and IQ price streams, which only exist live - it cannot run in a backtest or replay (the Binance tab's lead/lag analyzer tests it on recorded ticks)`)
    const v = r.lead()
    switch (name) {
      case 'gap': return v && v.fresh ? v.gapBps : 0
      case 'leadMs': return v ? v.lagMs : 0
      case 'leadCorr': return v ? v.corr : 0
      case 'leadStable': return v ? v.stable : 0
      case 'leadOk': return !!(v && v.ok)
    }
    return 0
  }
  const s = requireSeries(ctx, tf)
  const times = s.time
  if (!times || !times.length) throw new MslRuntimeError('binance.*() needs candle times, which are not available here')
  const sp = barSpacingSec(s)
  if (BINANCE_NOW_METHODS.has(name)) {
    // the bar that is still FORMING: live only. In a backtest/replay there is no such bar, so fail loudly instead of returning a number that could never have existed.
    if (!r.now) throw new MslRuntimeError(`binance.${name}() reads the bar that is still forming, which only exists live - it cannot run in a backtest or replay (use the closed-bar reads binance.volume()/delta() there)`)
    const nb = r.now(sp)
    switch (name) {
      case 'live': return !!nb
      case 'age': return nb ? nb.ageSec : 0
      case 'nowVolume': return nb ? nb.volume : 0
      case 'nowBuy': return nb ? nb.buyVolume : 0
      case 'nowSell': return nb ? nb.sellVolume : 0
      case 'nowDelta': return nb ? nb.delta : 0
      case 'nowDeltaPct': return nb ? nb.deltaPct : 0
      case 'nowTrades': return nb ? nb.trades : 0
      case 'nowPoc': return nb && nb.poc !== undefined ? nb.poc : 0
      case 'nowOpen': return nb ? nb.open : 0
      case 'nowHigh': return nb ? nb.high : 0
      case 'nowLow': return nb ? nb.low : 0
    }
    return 0
  }
  const at = (off: number) => {
    const idx = times.length + (off < 0 ? off : -1)
    return idx >= 0 && idx < times.length ? r.at(times[idx], sp) : undefined
  }
  if (name === 'cumDelta') {
    const n = Math.max(1, Math.trunc(args.length ? asNum(args[0]) : 10))
    let sum = 0
    for (let i = 1; i <= n; i++) { const a = at(-i); if (!a || !a.complete) return 0; sum += a.delta }
    return sum
  }
  const off = args.length ? asNum(args[0]) : -1
  const a = at(off)
  switch (name) {
    case 'ok': return !!a && a.complete
    case 'complete': return !!a && a.complete
    case 'real': return !!a && a.complete && a.footShare >= 0.999
    case 'volume': return a && a.complete ? a.volume : 0
    case 'buyVolume': return a && a.complete ? a.buyVolume : 0
    case 'sellVolume': return a && a.complete ? a.sellVolume : 0
    case 'delta': return a && a.complete ? a.delta : 0
    case 'deltaPct': return a && a.complete ? a.deltaPct : 0
    case 'trades': return a && a.complete ? a.trades : 0
    case 'quoteVolume': return a && a.complete ? a.quoteVolume : 0
    case 'footShare': return a ? a.footShare : 0
    case 'poc': return a && a.poc !== undefined ? a.poc : 0
    case 'pocPos': {
      if (!a || a.poc === undefined || !(a.high > a.low)) return 0.5
      return Math.min(1, Math.max(0, (a.poc - a.low) / (a.high - a.low)))
    }
  }
  return 0
}

function requireSeries(ctx: EvalEnv, tf?: string): MslSeriesCtx {
  if (tf === undefined) {
    if (!ctx.series) throw new MslRuntimeError('ind.*() needs raw candle history, which is not available in this evaluation context')
    return ctx.series
  }
  if (!ctx.seriesFor) throw new MslRuntimeError(`a <tf> argument ("${tf}") was given, but this evaluation context has no cross-timeframe support`)
  const s = ctx.seriesFor(tf)
  if (!s) throw new MslRuntimeError(`no candle history available for timeframe "${tf}" (unknown timeframe, or too thin to use yet)`)
  return s
}

/** `ind.builtin("rsi", 14)` - ANY indicator of the Indicator Library by id, params in the library's order; returns a bundle with one series per output line (field = the line key, non-word characters -> _),
 * `value` = the first line, `hist` when it has a histogram. The maths of the engine-backed built-ins stays in TypeScript; Indicator Studio shows this call as their source so a script can start from it. The resolver is
 * installed by the kernel (plugins/mslcustom.ts) - registry.ts must not be imported here (it imports the engines this file already imports). */
/** the MSL field name of an engine line key: + / - spelled out (so vi+ and vi- stay apart), other non-word characters -> _, never starting with a digit */
export function bridgeField(key: string): string { return key.replace(/\+/g, 'plus').replace(/-/g, 'minus').replace(/\W+/g, '_').replace(/^(\d)/, '_$1') }
export type BuiltinIndicatorResolver = (id: string, params: number[], s: MslSeriesCtx) => { lines: { key: string; values: number[] }[]; hist?: number[]; markUp?: number[]; markDown?: number[] } | undefined
let builtinResolver: BuiltinIndicatorResolver | undefined
export function setBuiltinIndicatorResolver(fn: BuiltinIndicatorResolver | undefined): void { builtinResolver = fn }
/** `ind.mood(["ASSET"])`: IQ Option traders sentiment (share of traders on CALL / PUT), recorded by the kernel; per-bar series so backtests read what the crowd was doing then */
export type MoodResolver = (asset: string | undefined, s: MslSeriesCtx) => { call: number[]; put: number[]; ageSec: number; samples: number } | undefined
let moodResolver: MoodResolver | undefined
export function setMoodResolver(fn: MoodResolver | undefined): void { moodResolver = fn }
/** `ind.moodFx(["ASSET"])`: the forex / CFD / crypto BUY-SELL bar (IQ's marginal-forex crowd, a 2-hour window) - a different crowd from the binary HIGHER/LOWER one that ind.mood() reads. Same fields: .buy .sell .bias, plus .call / .put as aliases of buy / sell so a crowd script can swap one for the other. */
let moodFxResolver: MoodResolver | undefined
export function setMoodFxResolver(fn: MoodResolver | undefined): void { moodFxResolver = fn }
function moodFxCall(args: MslValue[], s: MslSeriesCtx): MslValue {
  if (args.length && typeof args[0] !== 'string') throw new MslRuntimeError('ind.moodFx("ASSET") takes an optional quoted asset name; leave it out for the pair the script runs on')
  if (!moodFxResolver) throw new MslRuntimeError('ind.moodFx() is not available in this context (the sentiment feed is not loaded)')
  const r = moodFxResolver(args[0] as string | undefined, s)
  if (!r) throw new MslRuntimeError('ind.moodFx(): no forex BUY/SELL sentiment recorded for this pair yet (IQ publishes it for its forex / CFD pairs; the sidecar must be live, give it ~10 seconds)')
  const bias = r.call.map((c, i) => c - r.put[i])
  return bundleValue({ buy: seriesValue(r.call), sell: seriesValue(r.put), call: seriesValue(r.call), put: seriesValue(r.put), bias: seriesValue(bias), age: r.ageSec, n: r.samples })
}
function moodCall(args: MslValue[], s: MslSeriesCtx): MslValue {
  if (args.length && typeof args[0] !== 'string') throw new MslRuntimeError('ind.mood("ASSET") takes an optional quoted asset name; leave it out for the pair the script runs on')
  if (!moodResolver) throw new MslRuntimeError('ind.mood() is not available in this context (the sentiment feed is not loaded)')
  const r = moodResolver(args[0] as string | undefined, s)
  if (!r) throw new MslRuntimeError('ind.mood(): no sentiment recorded for this pair yet (IQ Option publishes it for its own pairs; the sidecar must be live, give it ~10 seconds)')
  const bias = r.call.map((c, i) => c - r.put[i])
  return bundleValue({ call: seriesValue(r.call), put: seriesValue(r.put), bias: seriesValue(bias), age: r.ageSec, n: r.samples })
}

/** `ind.chart("name"[, params])`: the OHLC of a saved custom chart type (Renko-style types skip bars: the last built bar is carried forward) */
export type ChartTypeResolver = (id: string, params: number[], s: MslSeriesCtx) => { open: number[]; high: number[]; low: number[]; close: number[] } | undefined
let chartResolver: ChartTypeResolver | undefined
export function setChartTypeResolver(fn: ChartTypeResolver | undefined): void { chartResolver = fn }
function chartCall(args: MslValue[], s: MslSeriesCtx): MslValue {
  if (typeof args[0] !== 'string') throw new MslRuntimeError('ind.chart("name", param1 ...) needs the saved chart type name as a quoted string, e.g. ind.chart("renko")')
  if (!chartResolver) throw new MslRuntimeError('ind.chart() is not available in this context')
  const r = chartResolver(args[0], args.slice(1).map((a) => asNum(a)), s)
  if (!r) throw new MslRuntimeError(`ind.chart("${args[0]}"): unknown chart type (use the name it was saved with)`)
  return bundleValue({ open: seriesValue(r.open), high: seriesValue(r.high), low: seriesValue(r.low), close: seriesValue(r.close) })
}

/** `ind.drawing("tool", t1, p1, t2, p2 ...)` runs a drawing tool (built-in or saved) over explicit anchors; `ind.drawn("tool")` uses the latest drawing of that tool you placed on this pair */
export type DrawingResolver = (id: string, anchors: { t: number; p: number }[] | undefined, s: MslSeriesCtx) => MslShape[] | undefined
let drawingResolver: DrawingResolver | undefined
export function setDrawingResolver(fn: DrawingResolver | undefined): void { drawingResolver = fn }
function drawingCall(name: string, args: MslValue[], s: MslSeriesCtx): MslValue {
  if (typeof args[0] !== 'string') throw new MslRuntimeError(`ind.${name}("tool"${name === 'drawing' ? ', t1, p1, t2, p2 ...' : ''}) needs the drawing tool name as a quoted string, e.g. ind.drawn("fib")`)
  if (!drawingResolver) throw new MslRuntimeError(`ind.${name}() is not available in this context`)
  let anchors: { t: number; p: number }[] | undefined
  if (name === 'drawing') {
    const nums = args.slice(1).map((a) => asNum(a))
    if (nums.length < 2 || nums.length % 2) throw new MslRuntimeError('ind.drawing("tool", t1, p1, t2, p2 ...) needs time/price pairs')
    anchors = []
    for (let i = 0; i < nums.length; i += 2) anchors.push({ t: nums[i], p: nums[i + 1] })
  }
  const shapes = drawingResolver(args[0], anchors, s)
  if (!shapes) {
    if (name === 'drawn') return bundleValue({ found: 0, n: 0, hi: NaN, lo: NaN, nearest: NaN, dist: NaN })
    throw new MslRuntimeError(`ind.drawing("${args[0]}"): unknown drawing tool (use the name it was saved with, or a built-in id such as "fib")`)
  }
  const lv: number[] = []
  let hi = -Infinity, lo = Infinity
  for (const sh of shapes as unknown as Record<string, unknown>[]) {
    for (const k of ['p1', 'p2', 'p']) { const v = sh[k]; if (typeof v === 'number' && Number.isFinite(v)) { hi = Math.max(hi, v); lo = Math.min(lo, v) } }
    const k = sh.k
    if (k === 'hline' && typeof sh.p === 'number') lv.push(sh.p)
    else if (k === 'line' && typeof sh.p1 === 'number' && sh.p1 === sh.p2) lv.push(sh.p1)
  }
  const last = s.close[s.close.length - 1]
  let nearest = NaN
  for (const v of lv) if (!Number.isFinite(nearest) || Math.abs(v - last) < Math.abs(nearest - last)) nearest = v
  const f: Record<string, MslValue> = { found: 1, n: shapes.length, hi: Number.isFinite(hi) ? hi : NaN, lo: Number.isFinite(lo) ? lo : NaN, levels: lv.length, nearest, dist: last - nearest }
  lv.slice(0, 24).forEach((v, i) => { f['l' + (i + 1)] = v })
  return bundleValue(f)
}

function builtinCall(args: MslValue[], s: MslSeriesCtx): MslValue {
  if (typeof args[0] !== 'string') throw new MslRuntimeError('ind.builtin("id", param1, param2 ...) needs the library id as a quoted string, e.g. ind.builtin("rsi", 14)')
  if (!builtinResolver) throw new MslRuntimeError('ind.builtin() is not available in this context (the indicator library is not loaded)')
  const params = args.slice(1).map((a) => asNum(a))
  const r = builtinResolver(args[0], params, s)
  if (!r) throw new MslRuntimeError(`ind.builtin("${args[0]}"): unknown indicator id`)
  const fields: Record<string, MslValue> = {}
  r.lines.forEach((ln, i) => { const k = bridgeField(ln.key); fields[k] = seriesValue(ln.values); if (i === 0) fields.value = fields[k] })
  if (r.hist) fields.hist = seriesValue(r.hist)
  // arrow markers of the indicator as 1/0 series (markUp = a call arrow on that bar, markDown = a put arrow): lets a script read indicators that only draw arrows
  if (r.markUp) fields.markUp = seriesValue(r.markUp)
  if (r.markDown) fields.markDown = seriesValue(r.markDown)
  return bundleValue(fields)
}

const luxCache = new WeakMap<MslSeriesCtx, Map<string, ReturnType<typeof luxSmc>>>()
function indicatorCall(name: string, args: MslValue[], s: MslSeriesCtx): MslValue {
  const n = (i: number, fallback: number): number => (args[i] !== undefined ? asNum(args[i]) : fallback)
  const { open, high, low, close, volume } = s
  switch (name) {
    case 'builtin':
      return builtinCall(args, s)
    case 'chart':
      return chartCall(args, s)
    case 'mood':
      return moodCall(args, s)
    case 'moodFx':
      return moodFxCall(args, s)
    case 'drawing':
    case 'drawn':
      return drawingCall(name, args, s)
    case 'rsi':
      return seriesValue(rsiInd(close, n(0, 14)))
    case 'ema':
      return seriesValue(emaInd(close, n(0, 9)))
    case 'sma':
      return seriesValue(smaInd(close, n(0, 20)))
    case 'wma':
      return seriesValue(wmaInd(close, n(0, 20)))
    case 'hma':
      return seriesValue(hmaInd(close, n(0, 20)))
    case 'kama':
      return seriesValue(kamaInd(close, n(0, 10)))
    case 'vwma':
      return seriesValue(vwmaInd(close, volume, n(0, 20)))
    case 'dema':
      return seriesValue(dema(close, n(0, 21)))
    case 't3':
      return seriesValue(t3(close, n(0, 21), n(1, 0.7)))
    case 'hema':
      return seriesValue(hema(open, high, low, close, n(0, 21)))
    case 'vwap':
      if (!s.time) throw new MslRuntimeError('ind.vwap() needs bar times, which this evaluation context does not provide')
      return seriesValue(vwapDaily(high, low, close, volume, s.time))
    case 'hull': {
      // ind.hull(mode="hma", len=55, src="close") - Hull Suite: mode "hma" | "ehma" | "thma"; src hl2/hlc3/ohlc4/close/open/high/low. Compare h[-1] with h[-3] (the script's HULL[0] vs HULL[2]).
      if (args[0] !== undefined && typeof args[0] !== 'string') throw new MslRuntimeError('ind.hull("hma"|"ehma"|"thma", length, "close") needs the variation as a quoted string')
      if (args[2] !== undefined && typeof args[2] !== 'string') throw new MslRuntimeError('ind.hull(): the third argument is the source, a quoted string like "close" or "hl2"')
      try { return seriesValue(hullSeries(String(args[0] ?? 'hma'), pmaxSource(String(args[2] ?? 'close'), s), n(1, 55))) } catch (e) { throw new MslRuntimeError(e instanceof Error ? e.message : String(e)) }
    }
    case 'lux': {
      // ind.lux(swingLen=50, internalLen=5, eqLen=3, eqThr=0.1, obRange=0, obClose=0, confluence=0, fvgAuto=1) -> LuxAlgo Smart Money Concepts as per-bar series (analytics/luxsmc.ts)
      const key = [n(0, 50), n(1, 5), n(2, 3), n(3, 0.1), n(4, 0), n(5, 0), n(6, 0), n(7, 1)].join(',')
      let m = luxCache.get(s); if (!m) luxCache.set(s, (m = new Map()))
      let r = m.get(key)
      if (!r) { r = luxSmc(s, { swingLen: n(0, 50), internalLen: n(1, 5), eqLen: n(2, 3), eqThr: n(3, 0.1), obRange: n(4, 0) !== 0, obClose: n(5, 0) !== 0, confluence: n(6, 0) !== 0, fvgAuto: n(7, 1) !== 0 }); m.set(key, r) }
      const fields: Record<string, MslValue> = {}
      for (const f of LUX_FIELDS) fields[f] = seriesValue(r[f])
      return bundleValue(fields)
    }
    case 'pmax': {
      // ind.pmax(maType="ema", maLen=10, atrLen=10, mult=3, src="hl2", wilderAtr=1) -> {line, ma, dir, atr, trend, tsl}   (KivancOzbilgic's PMax)
      const sa = (i: number, d: string): string => { const v = args[i]; if (v === undefined) return d; if (typeof v !== 'string') throw new MslRuntimeError(`ind.pmax(): argument ${i + 1} must be a quoted string`); return v }
      try {
        const r = pmax(s, { ma: sa(0, 'ema'), maLen: n(1, 10), atrLen: n(2, 10), mult: n(3, 3), src: sa(4, 'hl2'), wilderAtr: n(5, 1) !== 0 })
        return bundleValue({ line: seriesValue(r.line), ma: seriesValue(r.ma), dir: seriesValue(r.dir), atr: seriesValue(r.atr), trend: seriesValue(r.trend), tsl: seriesValue(r.tsl) })
      } catch (e) { throw new MslRuntimeError(e instanceof Error ? e.message : String(e)) }
    }
    case 'ma': {
      // ind.ma("sma"|"ema"|"wma"|"lwma"|"smma"|"rma"|"dema"|"tema"|"hma"|"hema"|"zlema"|"tma"|"trima"|"t3"|"jma"|"kama"|"ama"|"frama"|"vidya"|"var"|"vwma"|"vwap"|"lsma"|"tsf"|"alma"|"swma"|"wwma"|"sinwma", length [, t3 volume factor]) - one selector for every moving-average type
      if (typeof args[0] !== 'string') throw new MslRuntimeError('ind.ma("type", length) needs the type as a quoted string, e.g. ind.ma("hema", 21)')
      try { return seriesValue(['kama', 'ama'].includes(args[0].toLowerCase()) ? kamaInd(close, n(1, 10)) : maSeries(args[0], s, n(1, 21), n(2, 0.7))) } catch (e) { throw new MslRuntimeError(e instanceof Error ? e.message : String(e)) }
    }
    case 'atr':
      return seriesValue(atrInd(high, low, close, n(0, 14)))
    case 'roc':
      return seriesValue(rocInd(close, n(0, 12)))
    case 'momentum':
      return seriesValue(momInd(close, n(0, 10)))
    case 'zscore':
      return seriesValue(zscoreInd(close, n(0, 20)))
    case 'obv':
      return seriesValue(obvInd(close, volume))
    case 'cmf':
      return seriesValue(cmfInd(high, low, close, volume, n(0, 20)))
    case 'forceindex':
      return seriesValue(forceIndexInd(close, volume, n(0, 13)))
    case 'psar':
      return seriesValue(parabolicSarInd(high, low, n(0, 0.02), n(1, 0.2)))
    case 'macd': {
      const r = macdInd(close, n(0, 12), n(1, 26), n(2, 9))
      return bundleValue({ macd: seriesValue(r.macd), signal: seriesValue(r.signal), hist: seriesValue(r.hist) })
    }
    case 'maon': {
      // ind.maon("type", length, "open"|"high"|"low"|"close"|"hl2"|"hlc3"|"ohlc4" [, t3 volume factor]) - any ind.ma type computed on another price series (BBMA: LWMA 5/10 of the HIGH and of the LOW)
      if (typeof args[0] !== 'string' || typeof args[2] !== 'string') throw new MslRuntimeError('ind.maon("type", length, "high") needs the type and the price source as quoted strings, e.g. ind.maon("lwma", 5, "high")')
      const srcName = args[2].toLowerCase()
      const src = srcName === 'open' ? open : srcName === 'high' ? high : srcName === 'low' ? low : srcName === 'close' ? close
        : srcName === 'hl2' ? high.map((h, i) => (h + low[i]) / 2) : srcName === 'hlc3' ? high.map((h, i) => (h + low[i] + close[i]) / 3) : srcName === 'ohlc4' ? high.map((h, i) => (open[i] + h + low[i] + close[i]) / 4) : null
      if (!src) throw new MslRuntimeError(`ind.maon: unknown price source "${args[2]}" - use open/high/low/close/hl2/hlc3/ohlc4`)
      try { return seriesValue(['kama', 'ama'].includes(args[0].toLowerCase()) ? kamaInd(src, n(1, 10)) : maSeries(args[0], Object.assign({}, s, { close: src }), n(1, 21), n(3, 0.7))) } catch (e) { throw new MslRuntimeError(e instanceof Error ? e.message : String(e)) }
    }
    case 'bb': {
      const r = bollingerInd(close, n(0, 20), n(1, 2))
      return bundleValue({ upper: seriesValue(r.upper), mid: seriesValue(r.mid), lower: seriesValue(r.lower), width: seriesValue(r.width), percentB: seriesValue(r.percentB) })
    }
    case 'stochrsi': {
      // ind.stochrsi(rsiLen=14, stochLen=14, kSmooth=3, dSmooth=3) -> {k, d}: the stochastic of the RSI (0..100)
      const r = stochRsiInd(close, n(0, 14), n(1, 14), n(2, 3), n(3, 3))
      return bundleValue({ k: seriesValue(r.k), d: seriesValue(r.d) })
    }
    case 'smi': {
      // ind.smi(len=10, smooth1=3, smooth2=3, signal=3) -> {smi, signal}: Stochastic Momentum Index, -100..+100 (+-40 = classic overbought / oversold)
      const r = smiInd(high, low, close, n(0, 10), n(1, 3), n(2, 3), n(3, 3))
      return bundleValue({ smi: seriesValue(r.smi), signal: seriesValue(r.signal) })
    }
    case 'stoch': {
      const r = stochasticInd(high, low, close, n(0, 14), n(1, 3), n(2, 3))
      return bundleValue({ k: seriesValue(r.k), d: seriesValue(r.d) })
    }
    case 'adx': {
      const r = adxInd(high, low, close, n(0, 14))
      return bundleValue({ adx: seriesValue(r.adx), plusDI: seriesValue(r.plusDI), minusDI: seriesValue(r.minusDI) })
    }
    case 'supertrend': {
      // proposal's arg order is (mult, len); the underlying function takes
      // (period, mult) - mapped explicitly rather than reordering the
      // shared indicators.ts signature other callers already depend on.
      const r = supertrendInd(high, low, close, n(1, 10), n(0, 3))
      return bundleValue({ line: seriesValue(r.line), dir: seriesValue(r.dir) })
    }
    default:
      throw new MslRuntimeError(`unknown indicator "ind.${name}(...)" - rsi/ema/sma/wma/hma/dema/t3/hema/vwap/ma(type,len)/pmax/lux/hull/kama/vwma/atr/roc/momentum/zscore/obv/cmf/forceindex/psar/macd/bb/stoch/stochrsi/smi/adx/supertrend`)
  }
}

function evalExpr(e: Expr, env: Record<string, MslValue>, ctx: EvalEnv): MslValue {
  switch (e.t) {
    case 'num':
      return e.v
    case 'str':
      return e.v
    case 'bool':
      return e.v
    case 'dir':
      return e.v
    case 'ident': {
      // let-bindings take priority (a script can shadow a source name with
      // its own intermediate value); a name that isn't bound falls back to
      // the static `reads` map the caller supplied, wrapped into the SAME
      // read shape a signal-function call produces, so e.g. `oracle.dir`
      // and `let o = oracle; o.dir` behave identically.
      if (e.name in env) return env[e.name]
      if (e.name === 'px' && !(e.name in ctx.reads)) return pxBundle(requireSeries(ctx, undefined))
      if (e.name in ctx.reads) return readValue(ctx.reads[e.name])
      throw new MslRuntimeError(`unknown identifier "${e.name}" - not a let-binding, and not a known source (did you mean to add ".dir" or ".conf"?)`)
    }
    case 'field': {
      const val = evalExpr(e.obj, env, ctx)
      return fieldOf(val, e.field)
    }
    case 'map': {
      const f: Record<string, MslValue> = Object.create(null)
      for (const en of e.entries) f[en.key] = evalExpr(en.value, env, ctx)
      return mapValue(f)
    }
    case 'array': {
      if (e.items.length > MSL_MAX_ARRAY) throw new MslRuntimeError(`array literal longer than ${MSL_MAX_ARRAY} items`)
      return mkArr(ctx, e.items.map((x) => evalExpr(x, env, ctx)))
    }
    case 'index': {
      const obj = evalExpr(e.obj, env, ctx)
      if (isMapValue(obj)) {
        const k = evalExpr(e.idx, env, ctx)
        if (typeof k !== 'string') throw new MslRuntimeError('a map is indexed with text, e.g. m["key"]')
        if (!(k in obj.fields)) throw new MslRuntimeError(`the map has no key "${k}" (keys: ${Object.keys(obj.fields).join(', ') || 'none'})`)
        return obj.fields[k]
      }
      const idx = asNum(evalExpr(e.idx, env, ctx))
      if (isArrayValue(obj)) {
        const i = Math.trunc(idx) < 0 ? obj.items.length + Math.trunc(idx) : Math.trunc(idx)
        if (!(i >= 0 && i < obj.items.length)) throw new MslRuntimeError(`array index [${idx}] out of range - the array has ${obj.items.length} item(s) (0-based, negative counts from the end)`)
        return obj.items[i]
      }
      if (!isSeriesValue(obj)) throw new MslRuntimeError(`"[...]" indexing needs a series or an array, not "${compositeKind(obj)}"`)
      return indexSeries(obj, idx)
    }
    case 'method': {
      // `ind.rsi(14)` etc - "ind" is a namespace marker, not a real value,
      // so it's special-cased here rather than evaluated as an ident (which
      // would otherwise throw "unknown identifier ind").
      if (e.obj.t === 'ident' && e.obj.name === 'ind' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        // MSL: an optional trailing TF string ("5m", "1h", ...) reads
        // this indicator against a DIFFERENT timeframe's own candle history
        // instead of this pair's native one - e.g. ind.rsi(14, "5m") while
        // trading the 1m. Every ind.* param is otherwise numeric, so a
        // trailing string argument is unambiguous.
        // ind.ma("type", len[, v][, "tf"]): the FIRST string is the MA type, so only a string in position 3+ is a timeframe
        const tf = args.length && typeof args[args.length - 1] === 'string' && (e.name === 'pmax' || e.name === 'lux' || e.name === 'hull' || e.name === 'builtin' || e.name === 'chart' || e.name === 'mood' || e.name === 'moodFx' || e.name === 'drawing' || e.name === 'drawn' || e.name === 'maon' ? /^\d+[smhd]$/.test(String(args[args.length - 1])) : e.name !== 'ma' || args.length >= 3) ? (args.pop() as string) : undefined
        return indicatorCall(e.name, args, requireSeries(ctx, tf))
      }
      // `tick.delta(5)` etc - same namespace-marker special case as "ind",
      // omni-trader only (requireTicks() fails closed everywhere else).
      if (e.obj.t === 'ident' && e.obj.name === 'tick' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return tickMethod(e.name, args, requireTicks(ctx), ctx.liveNowMs ?? Date.now())
      }
      // `foot.imbalance(...)` etc - same namespace-marker special case,
      // same omni-trader-only contract (requireTicks() fails closed).
      if (e.obj.t === 'ident' && e.obj.name === 'foot' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return footMethod(e.name, args, requireTicks(ctx), ctx.liveNowMs ?? Date.now())
      }
      // `regime.kind("15m")` / `regime.age()` - the Regime tab's classifier on any timeframe (see regimeMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'regime' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return regimeMethod(e.name, args, ctx, tf)
      }
      // `regimeboard.rank()` / `regimeboard.kind("15m")` - the Regime tab's whole-universe lists (live only, see regimeBoardMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'regimeboard' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' && !['trend-up', 'trend-down', 'ranging', 'noise'].includes(args[args.length - 1] as string) ? (args.pop() as string) : undefined
        return regimeBoardMethod(e.name, args, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'llboard' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return llboardMethod(e.name, args, tf)
      }
      // `panels.col("Regime tab", "Score")` - read a saved Panel Builder panel for this pair (live only, see panelsMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'panels' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const minArgs = e.name === 'col' || e.name === 'card' || e.name === 'agg' ? 2 : 1
        const tf = args.length > minArgs && typeof args[args.length - 1] === 'string' && /^\d{1,3}[smhd]$/.test(args[args.length - 1] as string) ? (args.pop() as string) : undefined
        return panelsMethod(e.name, args, tf)
      }
      // `otcfp.summary()` / `otcfp.bucket(back)` - the OTC Velocity Footprint panel as reads (live only, see otcfpMethod).
      if (e.obj.t === 'ident' && e.obj.name === 'otcfp' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return otcfpMethod(e.name, args)
      }
      // `otc.state()` etc - the OTC anchor clock (plugins/otcwatch.ts reader): per-pair generator fingerprint + the daily re-anchor schedule
      // (learned slots, or the measured research prior while none is learned yet) - so a script can trade AROUND the pair's anchor. See otcMethod.
      if (e.obj.t === 'ident' && e.obj.name === 'otc' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return otcMethod(e.name, args, ctx)
      }
      // `tickfp.poc(...)` etc - the 'tickfootprint' chart type's own engine
      // (tickdesk.ts#computeTickFootprint), same omni-trader-only contract
      // (requireTicks() fails closed) as tick.*/foot.* above.
      if (e.obj.t === 'ident' && e.obj.name === 'tickfp' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return tickfpMethod(e.name, args, requireTicks(ctx))
      }
      // `outcomeMemory.poolSize(...)` etc - dotted-method view of the SAME
      // k-NN read the bare `outcomeMemory.value`/`.conf` verdict-source
      // reads already expose; needs the closed-candle series like
      // renko.*/kagi.*/swing.* above, not the live tick buffer.
      if (e.obj.t === 'ident' && e.obj.name === 'outcomeMemory' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return outcomeMemoryMethod(e.name, args, ctx, tf)
      }
      // `signal.needle()` etc - the Signal clock (see signalMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'signal' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return signalMethod(e.name, args, ctx, tf)
      }
      // `amd.phase()` / `amd.distributing()` - accumulation / manipulation / distribution (see amdMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'amd' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return amdMethod(e.name, args, ctx, tf)
      }
      // `pv.corrRet()` / `pv.tilt()` / `pv.volumeOk()` - price / volume relationship (see pvMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'pv' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return pvMethod(e.name, args, ctx, tf)
      }
      // `cnn.prob()` / `cnn.dir()` / `cnn.honest()` - the in-language 1-D convolutional network (see cnnMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'cnn' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return cnnMethod(e.name, args, ctx, tf)
      }
      // `sig.age()` / `sig.fresh(2)` - how many bars ago this script's own signal fired (see sigMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'sig' && !(e.obj.name in env)) {
        return sigMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      // `smt.bearish("GBPUSD")` - SMT divergence against a partner pair (see smtMethod above). The partner string is a plain argument, never a timeframe.
      if (e.obj.t === 'ident' && e.obj.name === 'otc' && !(e.obj.name in env)) {
        return otcMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      // `clock.session()` / `clock.safe(mins)` etc - the REAL-market time schedule (maintenance break, weekend closure,
      // sessions, the 8:30 ET US data minute). Pure time math off the evaluated bar: works in backtests too. See clockMethod.
      if (e.obj.t === 'ident' && e.obj.name === 'clock' && !(e.obj.name in env)) {
        return clockMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'pair' && !(e.obj.name in env)) {
        return pairMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'xp' && !(e.obj.name in env)) {
        return xpMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'smt' && !(e.obj.name in env)) {
        return smtMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      // `mmxm.buy()` / `mmxm.phase()` - market maker model lifecycle (see mmxmMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'mmxm' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return mmxmMethod(e.name, args, ctx, tf)
      }
      // `smcx.eqhNear()` / `smcx.rejBull()` / `smcx.idmBull()` - equal highs/lows, rejection blocks, inducement (see smcxMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'smcx' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' && !/^(bull|bear)$/i.test(String(args[args.length - 1])) ? (args.pop() as string) : undefined
        return smcxMethod(e.name, args, ctx, tf)
      }
      // `ww.dir()` / `ww.weak("close")` - Weis wave (see wwMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'ww' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' && args[args.length - 1] !== 'atr' && args[args.length - 1] !== 'close' ? (args.pop() as string) : undefined
        return wwMethod(e.name, args, ctx, tf)
      }
      // `wyckoff.phase()` / `wyckoff.spring()` - Wyckoff accumulation / distribution schematic (see wyckoffMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'wyckoff' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return wyckoffMethod(e.name, args, ctx, tf)
      }
      // `fib.level(0.618)` / `pivot.pp()` / `vol.moderate()` - structural + volatility namespaces (see fibMethod..volMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'fib' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return fibMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'pivot' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return pivotMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'vol' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return volMethod(e.name, args, ctx, tf)
      }
      // `ou.z()` / `markov.probUp()` / `stat.hurst()` / `cm.blend(3)` - model namespaces (see ouMethod..cmMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'ou' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return ouMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'markov' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return markovMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'stat' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return statMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'pp' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return ppMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && (e.obj.name === 'msnr' || e.obj.name === 'crt') && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return e.obj.name === 'msnr' ? msnrMethod(e.name, args, ctx, tf) : crtMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && (e.obj.name === 'snr' || e.obj.name === 'fibs' || e.obj.name === 'zone' || e.obj.name === 'trend') && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const ftf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return e.obj.name === 'snr' ? snrMethod(e.name, args, ctx, ftf) : e.obj.name === 'zone' ? zoneMethod(e.name, args, ctx, ftf) : e.obj.name === 'trend' ? trendMethod(e.name, args, ctx, ftf) : fibsMethod(e.name, args, ctx, ftf)
      }
      if (e.obj.t === 'ident' && (e.obj.name === 'sw' || e.obj.name === 'ew2') && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return e.obj.name === 'sw' ? swMethod(e.name, args, ctx, tf) : ew2Method(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'panel' && !(e.obj.name in env)) {
        return panelMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && (e.obj.name === 'shape' || e.obj.name === 'tool' || e.obj.name === 'anchor') && !(e.obj.name in env)) {
        return shapeMethod(e.obj.name, e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'plot' && !(e.obj.name in env)) {
        return plotMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'draw' && !(e.obj.name in env)) {
        return drawMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'em' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return emMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'sr' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return srMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'pat' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const takesName = ['has', 'dir', 'age', 'rel', 'note'].includes(e.name)
        const tf = args.length && typeof args[args.length - 1] === 'string' && (!takesName || args.length >= 2) ? (args.pop() as string) : undefined
        return patMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && (e.obj.name === 'cp' || e.obj.name === 'autotrend' || e.obj.name === 'ew') && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        // cp.<m>("pattern name") takes the pattern name as its first string; a SECOND string (or a lone string on a method that takes no name) is the timeframe
        const takesName = e.obj.name === 'cp' && ['has', 'dir', 'broken', 'age', 'target', 'upper', 'lower'].includes(e.name)
        const tf = args.length && typeof args[args.length - 1] === 'string' && (!takesName || args.length >= 2) ? (args.pop() as string) : undefined
        return e.obj.name === 'cp' ? cpMethod(e.name, args, ctx, tf) : e.obj.name === 'autotrend' ? autotrendMethod(e.name, args, ctx, tf) : ewMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && (e.obj.name === 'risk' || e.obj.name === 'session') && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return e.obj.name === 'risk' ? riskMethod(e.name, args, ctx) : sessionMethod(e.name, args, ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'story' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        if (e.name === 'of' || e.name === 'ofText') return storyOf(e.name, args, ctx)
        if (e.name === 'mtf') return storyMtf(args, ctx)
        if (e.name === 'pm' || e.name === 'pmText' || e.name === 'otcpm' || e.name === 'otcpmText') return storyPm(e.name, args, ctx)
        if (e.name === 'pmm' || e.name === 'pmmText' || e.name === 'otcpmm') return storyPmm(e.name, args, ctx)
        if (e.name === 'sp' || e.name === 'spText' || e.name === 'ssp' || e.name === 'sspText') return storySp(e.name, args, ctx)
        if (e.name === 'weather' || e.name === 'weatherText' || e.name === 'editor' || e.name === 'editorText') return storyEditor(e.name, args, ctx)
        if (e.name === 'nm' || e.name === 'nmText' || e.name === 'otcnm') return storyNm(e.name, args, ctx)
        if (e.name === 'cfd' || e.name === 'cfdText' || e.name === 'otccfd') return storyCfd(e.name, args, ctx)
        if (e.name === 'ha' || e.name === 'haText' || e.name === 'haFilter') return storyHa(e.name, args, ctx)
        const tf = args.length && typeof args[args.length - 1] === 'string' && e.name !== 'is' ? (args.pop() as string) : undefined
        return storyMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'timing' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return timingMethod(e.name, args, ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'pb' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return pbMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'trading' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return tradingMethod(e.name, args, ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'chess' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return chessMethod(e.name, args, ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'dao' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return daoMethod(e.name, args, ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'polar' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return polarMethod(e.name, args, ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'rev' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = e.name !== 'has' && args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return revMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'ctl' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return ctlMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'nc' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = e.name !== 'driver' && args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return ncMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'ai' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return aiMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'learn' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return learnMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && (e.obj.name === 'mkt' || e.obj.name === 'adapt') && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return mktMethod(e.obj.name as 'mkt' | 'adapt', e.name, args, ctx, tf)
      }
      // ppo.* - same model as pp.* but the footprint level is the OTC micro-tick delta per candle (LIVE-ONLY, needs ticks)
      if (e.obj.t === 'ident' && e.obj.name === 'ppo' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return ppMethod(e.name, args, ctx, tf, true)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'cm' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return cmMethod(e.name, args, ctx, tf)
      }
      // `tech.buys()` / `tech.rsi()` etc - the Technical panel's per-indicator votes (see techMethod above).
      if (e.obj.t === 'ident' && e.obj.name === 'tech' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return techMethod(e.name, args, ctx, tf)
      }
      // `pulse.tickCount(-1)` etc - same namespace-marker special case,
      // same omni-trader-only contract (requireTicks() fails closed).
      if (e.obj.t === 'ident' && e.obj.name === 'pulse' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        return pulseMethod(e.name, args, ctx, e.name === 'ok' || e.name === 'surge' || e.name === 'side' ? (ctx.liveTicks ?? []) : requireTicks(ctx))
      }
      // `renko.bricks(...)`/`pf.boxes(...)`/`ha.bars(...)` etc - brick/box/
      // HA-candle-level primitives, same optional trailing TF-string
      // contract as ind.*/ohlc(). 'renko' is ALSO a real reads-map identifier
      // (the plain verdict read, e.g. `renko.dir`) but that's a DIFFERENT
      // AST node (a 'field' access, no parens) - this only intercepts the
      // METHOD-call form, so `renko.dir`/`renko.value` are completely
      // unaffected. 'pf'/'ha' are brand new namespace markers (the verdict
      // reads use the different identifiers 'pointFigure'/'heikinAshi'), so
      // there's no collision to guard against for those two at all.
      if (e.obj.t === 'ident' && e.obj.name === 'renko' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return renkoMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'pf' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return pfMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'ha' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return haMethod(e.name, args, ctx, tf)
      }
      // `rangebars.*`/`volumebars.*`/`tpo.*` - same namespace-marker pattern
      // as renko/pf/ha above. 'rangeBars'/'volumeBars'/'tpo' are ALSO real
      // reads-map identifiers (the plain verdict reads, e.g. `tpo.dir`) but
      // that's the DIFFERENT 'field' AST node (no parens) - this only
      // intercepts the METHOD-call form, exactly the same non-collision as
      // renko.dir vs renko.bricks(...) above. Note the lowercase namespace
      // names here (rangebars/volumebars) vs the camelCase verdict-read
      // identifiers (rangeBars/volumeBars) - deliberately distinct spellings
      // so a script can never typo one into silently meaning the other.
      if (e.obj.t === 'ident' && e.obj.name === 'rangebars' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return rangebarsMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'volumebars' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return volumebarsMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'tpo' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return tpoMethod(e.name, args, ctx, tf)
      }
      // `vp.*`/`linebreak.*`/`kagi.*`/`swing.*` - Phase 5/6 namespaces, same
      // namespace-marker pattern as everything above. None of these four
      // collide with an existing verdict-read identifier ('vp'/'linebreak'/
      // 'kagi'/'swing' are brand new names, unlike renko/pf/ha/tpo/
      // rangebars/volumebars which already existed as field-access verdict
      // reads before gaining a method-call namespace).
      if (e.obj.t === 'ident' && e.obj.name === 'vp' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return vpMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'dp' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return dpMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'linebreak' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return linebreakMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'kagi' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return kagiMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'swing' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return swingMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'gap' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return gapMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'effort' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return effortMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'mrc' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return mrcMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'spring' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return springMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'echo' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return echoMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'tickbar' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return tickbarMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'mfb' && !(e.obj.name in env)) {
        return mfbMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'ff' && !(e.obj.name in env)) {
        return ffMethod(e.name, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'binance' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return binanceMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'anchor' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const strs: string[] = []
        while (args.length && typeof args[args.length - 1] === 'string') strs.unshift(args.pop() as string)
        if (ANCHOR_SP_METHODS.has(e.name)) {
          const optStrs = strs.filter((x) => /^[\w.]+=/.test(x)), plain = strs.filter((x) => !/^[\w.]+=/.test(x))
          return anchorSp(e.name, optStrs, plain[0], plain[1], ctx)
        }
        if (ANCHOR_COND_METHODS.has(e.name)) return anchorCondMethod(e.name, args, strs, ctx)
        if (ANCHOR_MULTI_METHODS.has(e.name)) return anchorMultiMethod(e.name, args, strs, ctx)
        return anchorMethod(e.name, args, ctx, strs[0], strs[1])
      }
      if (e.obj.t === 'ident' && e.obj.name === 'baseline' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return baselineMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'ivhv' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return ivhvMethod(e.name, args, ctx, tf)
      }
      if (e.obj.t === 'ident' && e.obj.name === 'nearExpiry' && !(e.obj.name in env)) {
        const args = e.args.map((a) => evalExpr(a, env, ctx))
        const tf = args.length && typeof args[args.length - 1] === 'string' ? (args.pop() as string) : undefined
        return nearExpiryMethod(e.name, args, ctx, tf)
      }
      const obj = evalExpr(e.obj, env, ctx)
      const args = e.args.map((a) => evalExpr(a, env, ctx))
      if (isMapValue(obj)) return mapMethod(e.name, args, obj, ctx)
      if (isArrayValue(obj)) return arrayMethod(e.name, args, obj, ctx)
      if (isSeriesValue(obj)) return seriesMethod(e.name, args, obj, ctx)
      throw new MslRuntimeError(`".${e.name}(...)" needs a series or an array, not "${compositeKind(obj)}"`)
    }
    case 'unary': {
      const v = evalExpr(e.e, env, ctx)
      if (e.op === 'not') return !truthy(v)
      return -asNum(v)
    }
    case 'bin': {
      if (e.op === 'and') return truthy(evalExpr(e.l, env, ctx)) && truthy(evalExpr(e.r, env, ctx))
      if (e.op === 'or') return truthy(evalExpr(e.l, env, ctx)) || truthy(evalExpr(e.r, env, ctx))
      const l = evalExpr(e.l, env, ctx)
      const r = evalExpr(e.r, env, ctx)
      if ((e.op === '==' || e.op === '!=') && (isComposite(l) || isComposite(r))) {
        throw new MslRuntimeError(`${compositeKind(isComposite(l) ? l : r)} can't be compared directly - access .dir/.conf/.active/.call/.put (read), a field (bar/bundle), or [n]/.method() (series) instead`)
      }
      switch (e.op) {
        case '==':
          return l === r
        case '!=':
          return l !== r
        case '>=':
          return asNum(l) >= asNum(r)
        case '<=':
          return asNum(l) <= asNum(r)
        case '>':
          return asNum(l) > asNum(r)
        case '<':
          return asNum(l) < asNum(r)
        case '+':
          return asNum(l) + asNum(r)
        case '-':
          return asNum(l) - asNum(r)
        case '*':
          return asNum(l) * asNum(r)
        case '/':
          return asNum(r) === 0 ? 0 : asNum(l) / asNum(r)
        case '%':
          return asNum(r) === 0 ? 0 : asNum(l) % asNum(r)
      }
      break
    }
    case 'call': {
      // 'if' is LAZY - only the taken branch is evaluated (so a branch that
      // would throw on this bar's data, e.g. reading a warming source, is
      // never touched when the condition picks the other one).
      if (e.fn === 'if') {
        if (e.args.length !== 3) throw new MslRuntimeError(`if(cond, then, else) takes exactly 3 arguments, got ${e.args.length}`)
        return truthy(evalExpr(e.args[0], env, ctx)) ? evalExpr(e.args[1], env, ctx) : evalExpr(e.args[2], env, ctx)
      }
      const ufn = ctx.fns?.[e.fn]
      if (ufn) return callUserFn(ufn, e.args.map((a) => evalExpr(a, env, ctx)), ctx)
      const args = e.args.map((a) => evalExpr(a, env, ctx))
      switch (e.fn) {
        case 'len': {
          const a0 = args[0]
          if (isArrayValue(a0)) return a0.items.length
          if (isSeriesValue(a0)) return a0.values.length
          if (isMapValue(a0)) return Object.keys(a0.fields).length
          throw new MslRuntimeError('len(x) needs an array, a map or a series')
        }
        case 'join': {
          // join("held ", regime.age(), " bars") - builds a string for panel.text / panel.card sub text and string compares. Numbers print to at most 2 decimals, booleans as yes/no, series as their last value.
          let out = ''
          for (const a of args) {
            let v: unknown = a
            if (isSeriesValue(a)) v = a.values.length ? a.values[a.values.length - 1] : NaN
            if (typeof v === 'number') out += Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '-'
            else if (typeof v === 'boolean') out += v ? 'yes' : 'no'
            else if (typeof v === 'string') out += v
            else throw new MslRuntimeError('join() takes numbers, strings, booleans or series (read one field of a composite value)')
          }
          return out.slice(0, 200)
        }
        case 'array': {
          const n = args.length ? Math.trunc(asNum(args[0])) : 0
          if (!(n >= 0 && n <= MSL_MAX_ARRAY)) throw new MslRuntimeError(`array(n, fill): n must be 0..${MSL_MAX_ARRAY}`)
          const fill = args.length > 1 ? args[1] : 0
          return mkArr(ctx, Array.from({ length: n }, () => deepCopy(fill, ctx)))
        }
        case 'avg':
          return args.length ? args.reduce((s: number, a) => s + asNum(a), 0) / args.length : 0
        case 'sum':
          return args.reduce((s: number, a) => s + asNum(a), 0)
        case 'min':
          return args.length ? Math.min(...args.map(asNum)) : 0
        case 'max':
          return args.length ? Math.max(...args.map(asNum)) : 0
        case 'count':
          return args.filter(truthy).length
        case 'abs':
          return Math.abs(asNum(args[0] ?? 0))
        case 'clamp': {
          if (args.length !== 3) throw new MslRuntimeError(`clamp(x, lo, hi) takes exactly 3 arguments, got ${args.length}`)
          const [x, lo, hi] = args.map(asNum)
          return Math.max(lo, Math.min(hi, x))
        }
        case 'round':
          return Math.round(asNum(args[0] ?? 0))
        case 'floor':
          return Math.floor(asNum(args[0] ?? 0))
        case 'ceil':
          return Math.ceil(asNum(args[0] ?? 0))
        case 'sign':
          return Math.sign(asNum(args[0] ?? 0))
        case 'log':
        case 'ln': {
          const v = asNum(args[0] ?? 0)
          if (!(v > 0)) throw new MslRuntimeError(`${e.fn}() of a non-positive number - would produce NaN/-Infinity`)
          return Math.log(v)
        }
        case 'exp': {
          const v = Math.exp(asNum(args[0] ?? 0))
          if (!Number.isFinite(v)) throw new MslRuntimeError('exp() overflowed - argument too large')
          return v
        }
        case 'sqrt': {
          const v = asNum(args[0] ?? 0)
          if (v < 0) throw new MslRuntimeError('sqrt() of a negative number - would produce NaN confidence')
          return Math.sqrt(v)
        }
        case 'pow': {
          if (args.length !== 2) throw new MslRuntimeError(`pow(base, exp) takes exactly 2 arguments, got ${args.length}`)
          return Math.pow(asNum(args[0]), asNum(args[1]))
        }
        case 'mod': {
          if (args.length !== 2) throw new MslRuntimeError(`mod(a, b) takes exactly 2 arguments, got ${args.length}`)
          const b = asNum(args[1])
          if (b === 0) throw new MslRuntimeError('mod(a, 0) - divide by zero')
          return asNum(args[0]) % b
        }
        case 'ohlc': {
          // ohlc(offset) or ohlc(offset, "5m") - the optional 2nd arg is the
          // same cross-timeframe TF string ind.*() takes.
          if (args.length !== 1 && args.length !== 2) throw new MslRuntimeError(`ohlc(offset) or ohlc(offset, tf) takes 1 or 2 arguments, got ${args.length}`)
          const tf = args.length === 2 ? String(args[1]) : undefined
          return ohlcAt(requireSeries(ctx, tf), asNum(args[0]))
        }
        case 'px': return pxBundle(requireSeries(ctx, args.length ? String(args[0]) : undefined))
        // ---- geometry / Fibonacci helpers (plain arithmetic, named so a script reads like the idea) ----
        case 'fibRet': { if (args.length !== 3) throw new MslRuntimeError('fibRet(a, b, ratio): the price that retraces `ratio` of the move a -> b, i.e. b - (b - a) * ratio'); const [a, b, r] = args.map(asNum); return b - (b - a) * r }
        case 'fibExt': { if (args.length !== 4) throw new MslRuntimeError('fibExt(a, b, c, ratio): project `ratio` x the move a -> b from c, i.e. c + (b - a) * ratio'); const [a, b, c, r] = args.map(asNum); return c + (b - a) * r }
        case 'retr': { if (args.length !== 3) throw new MslRuntimeError('retr(a, b, x): how much of the move a -> b has been given back at price x (0 = none, 1 = all), i.e. (b - x) / (b - a)'); const [a, b, x] = args.map(asNum); return b === a ? 0 : (b - x) / (b - a) }
        case 'lineAt': { if (args.length !== 5) throw new MslRuntimeError('lineAt(price1, barsAgo1, price2, barsAgo2, atBarsAgo): the price at `atBarsAgo` of the straight line through two points (barsAgo 0 = latest bar) - trendlines and channels from swings'); const [p1, a1, p2, a2, at] = args.map(asNum); return a1 === a2 ? p1 : p1 + ((p2 - p1) * (at - a1)) / (a2 - a1) }
        case 'distAtr': { if (args.length !== 2) throw new MslRuntimeError('distAtr(a, b): |a - b| in ATR14 of the trading chart'); const sr = requireSeries(ctx, undefined); const at = atrInd(sr.high, sr.low, sr.close, 14); const v = at[at.length - 1]; return v > 0 ? Math.abs(asNum(args[0]) - asNum(args[1])) / v : NaN }
        case 'near': { if (args.length !== 3) throw new MslRuntimeError('near(a, b, k): |a - b| is within k x ATR14'); const sr = requireSeries(ctx, undefined); const at = atrInd(sr.high, sr.low, sr.close, 14); const v = at[at.length - 1]; return v > 0 && Math.abs(asNum(args[0]) - asNum(args[1])) <= asNum(args[2]) * v }
        case 'cross': {
          if (args.length !== 2) throw new MslRuntimeError(`cross(a, b) takes exactly 2 arguments, got ${args.length}`)
          return crossAny(args[0], args[1])
        }
        case 'between': {
          if (args.length !== 3) throw new MslRuntimeError(`between(x, lo, hi) takes exactly 3 arguments, got ${args.length}`)
          const [x, lo, hi] = args.map(asNum)
          return x >= lo && x <= hi
        }
        case 'breakeven': {
          // breakeven(payout) - the breakeven win-rate (0..1) for a given
          // payout fraction: 1/(1+payout). Section 9's payout-aware gate
          // item - previously a script had to spell this arithmetic out by
          // hand every time (see the payout source's own doc comment); now
          // a named 1-liner, no new concept, same formula.
          if (args.length !== 1) throw new MslRuntimeError(`breakeven(payout) takes exactly 1 argument, got ${args.length}`)
          const payout = asNum(args[0])
          return payout > -1 ? 1 / (1 + payout) : 1
        }
        case 'ev': {
          // ev(winProb, payout) - expected value per $1 staked at a
          // hypothetical win probability: winProb*payout - (1-winProb).
          if (args.length !== 2) throw new MslRuntimeError(`ev(winProb, payout) takes exactly 2 arguments, got ${args.length}`)
          const [winProb, payout] = args.map(asNum)
          return winProb * payout - (1 - winProb)
        }
        case 'gate': {
          // gate(winProb, payout, minEdge?) - Section 9's explicitly-flagged
          // missing primitive: "an actual payout-aware minimum-confidence-
          // threshold GATE mechanism, not just the raw payout value".
          // Returns true iff the expected value at winProb clears minEdge
          // (default 0 - plain non-negative-EV gate). A script combines this
          // with `payout.value` directly: `call when ... and gate(0.65,
          // payout.value, 0.02)` replaces hand-rolled EV arithmetic with one
          // named boolean check.
          if (args.length < 2 || args.length > 3) throw new MslRuntimeError(`gate(winProb, payout, minEdge?) takes 2 or 3 arguments, got ${args.length}`)
          const winProb = asNum(args[0])
          const payout = asNum(args[1])
          const minEdge = args.length === 3 ? asNum(args[2]) : 0
          return winProb * payout - (1 - winProb) >= minEdge
        }
        case 'live': {
          // live() - the currently FORMING (unclosed) bar, omni-trader only.
          if (args.length !== 0) throw new MslRuntimeError(`live() takes no arguments, got ${args.length}`)
          if (!ctx.liveBar) throw new MslRuntimeError('live() needs the currently-forming bar, which is not available in this evaluation context (only the omni-trader wires one in)')
          return ctx.liveBar
        }
        case 'since': {
          if (args.length !== 1) throw new MslRuntimeError(`since(cond) takes exactly 1 argument, got ${args.length}`)
          return requireMslState(ctx, 'since', e.seq, truthy(args[0])).sinceBars
        }
        case 'streak': {
          if (args.length !== 1) throw new MslRuntimeError(`streak(cond) takes exactly 1 argument, got ${args.length}`)
          return requireMslState(ctx, 'streak', e.seq, truthy(args[0])).streakBars
        }
        default: {
          // Not a core arithmetic func - ask the caller's resolver (AI
          // Lab's signal vocabulary plugs in exactly here, see
          // strategies/signalscript.ts). Args to a signal function are
          // always plain config values (names/numbers/flags), never
          // another source/signal - asPlainArg enforces that so a
          // resolver never has to guard against receiving a read object.
          if (!ctx.resolve) throw new MslRuntimeError(`unknown function "${e.fn}"`)
          const plainArgs = args.map((a) => {
            if (isComposite(a)) throw new MslRuntimeError(`"${e.fn}(...)" got ${compositeKind(a)} as an argument - pass plain values (numbers, 'call'/'put', strings) instead`)
            return a
          })
          return readValue(ctx.resolve(e.fn, plainArgs))
        }
      }
    }
  }
  throw new MslRuntimeError('unreachable expression node')
}

/** Syntax-only rendering of an identifier/field-access chain (e.g.
 * "technical:30s.conf") - no evaluation, just the dotted name a `call
 * when`/`put when` clause actually wrote. Falls back to a generic
 * placeholder for a sub-expression that isn't a plain name (a nested
 * bin/unary/call as the object of a field access, e.g. "renko(2).dir" -
 * rare in practice since clauses almost always name a source directly). */
function prettyExpr(e: Expr): string {
  switch (e.t) {
    case 'ident':
      return e.name
    case 'field':
      return `${prettyExpr(e.obj)}.${e.field}`
    case 'num':
      return String(e.v)
    case 'str':
      return JSON.stringify(e.v)
    case 'bool':
      return String(e.v)
    case 'dir':
      return e.v
    default:
      return '<expr>'
  }
}

/** One decimal place for a clause-trace number - plenty of precision for
 * "was this confidence over the gate", without trailing float noise. */
function fmtExplainVal(v: MslValue): string {
  if (isReadValue(v)) {
    const parts = [`${v.direction}/${v.confidence}`]
    if (v.value !== undefined) parts.push(`val ${Math.round(v.value * 100) / 100}`)
    return parts.join(', ')
  }
  if (isSeriesValue(v)) {
    const last = v.values.length ? v.values[v.values.length - 1] : NaN
    return `series(...,${Number.isFinite(last) ? Math.round(last * 100) / 100 : 'NaN'})`
  }
  if (isBarValue(v)) return `bar(o${v.o} h${v.h} l${v.l} c${v.c})`
  if (isBundleValue(v)) return `bundle(${Object.keys(v.fields).join('/')})`
  if (isArrayValue(v)) return `array(${v.items.length})`
  if (isMapValue(v)) return `map(${Object.keys(v.fields).join('/')})`
  if (typeof v === 'number') return String(Math.round(v * 100) / 100)
  return String(v)
}

/** Clause-level trace for ONE `call when`/`put when` expression - the
 * per-source .dir/.conf (or let-bound intermediate) values that actually
 * decided the true/false, instead of a bare "call when ... -> false" that
 * names no cause. Mirrors evalExpr's exact laziness (and/or short-circuit,
 * if()'s untaken branch) so it never forces a branch evalExpr itself would
 * have skipped - a warming source in the untaken half of an if(), or past
 * the short-circuit point of an "and"/"or", must stay unevaluated here too,
 * or this would throw on data evalExpr never needed to touch. Every value
 * is still produced by evalExpr itself (never reimplemented), so the trace
 * can never disagree with the actual verdict - this only adds narration
 * around calls evalExpr already made. */
function explainExpr(e: Expr, env: Record<string, MslValue>, ctx: EvalEnv): { text: string; value: MslValue } {
  switch (e.t) {
    case 'num':
    case 'str':
    case 'bool':
    case 'dir': {
      const value = evalExpr(e, env, ctx)
      return { text: fmtExplainVal(value), value }
    }
    case 'ident':
    case 'field': {
      const value = evalExpr(e, env, ctx)
      return { text: `${prettyExpr(e)}=${fmtExplainVal(value)}`, value }
    }
    case 'map':
    case 'array': {
      const value = evalExpr(e, env, ctx)
      return { text: fmtExplainVal(value), value }
    }
    case 'unary': {
      const inner = explainExpr(e.e, env, ctx)
      const value = e.op === 'not' ? !truthy(inner.value) : -asNum(inner.value)
      return { text: `${e.op === 'not' ? 'not' : '-'}(${inner.text})=${fmtExplainVal(value)}`, value }
    }
    case 'bin': {
      if (e.op === 'and') {
        const left = explainExpr(e.l, env, ctx)
        if (!truthy(left.value)) return { text: `${left.text} and <short-circuited, not evaluated>`, value: false }
        const right = explainExpr(e.r, env, ctx)
        return { text: `${left.text} and ${right.text}`, value: truthy(right.value) }
      }
      if (e.op === 'or') {
        const left = explainExpr(e.l, env, ctx)
        if (truthy(left.value)) return { text: `${left.text} or <short-circuited, not evaluated>`, value: true }
        const right = explainExpr(e.r, env, ctx)
        return { text: `${left.text} or ${right.text}`, value: truthy(right.value) }
      }
      // every other binary op is non-lazy (evalExpr always touches both
      // sides) - safe to explain both, then let evalExpr itself compute the
      // real result rather than re-deriving comparison/arithmetic semantics
      // here a second time.
      const left = explainExpr(e.l, env, ctx)
      const right = explainExpr(e.r, env, ctx)
      const value = evalExpr(e, env, ctx)
      return { text: `${left.text} ${e.op} ${right.text}=${fmtExplainVal(value)}`, value }
    }
    case 'call': {
      if (e.fn === 'if') {
        const cond = explainExpr(e.args[0], env, ctx)
        const takeThen = truthy(cond.value)
        const branch = explainExpr(takeThen ? e.args[1] : e.args[2], env, ctx)
        return { text: `if(${cond.text}) ${takeThen ? 'then' : 'else'} ${branch.text}`, value: branch.value }
      }
      const value = evalExpr(e, env, ctx)
      const argTexts = e.args.map((a) => explainExpr(a, env, ctx).text)
      return { text: `${e.fn}(${argTexts.join(', ')})=${fmtExplainVal(value)}`, value }
    }
    case 'index': {
      const value = evalExpr(e, env, ctx)
      return { text: `${prettyExpr(e.obj)}[${explainExpr(e.idx, env, ctx).text}]=${fmtExplainVal(value)}`, value }
    }
    case 'method': {
      // Not lazy and doesn't need its own per-arg narration (ind.*/series
      // methods are leaf numeric computations, not boolean gates) - just
      // evaluate once and format, same as a plain 'call'.
      const value = evalExpr(e, env, ctx)
      const argTexts = e.args.map((a) => explainExpr(a, env, ctx).text)
      return { text: `${prettyExpr(e.obj)}.${e.name}(${argTexts.join(', ')})=${fmtExplainVal(value)}`, value }
    }
  }
}


// ---------- interpreter: arrays, user fns, loops, draw ----------
const MSL_MAX_ARRAY = 5000
const MSL_MAX_OPS = 200_000
const MSL_MAX_DRAWS = 300
const MSL_MAX_FN_DEPTH = 24

function mkArr(ctx: EvalEnv | undefined, items: MslValue[]): MslArrayValue {
  const a = arrayValue(items)
  if (ctx?.fnDepth && ctx.arrFrame) ctx.arrFrame.add(a)
  return a
}
function canEffect(ctx: EvalEnv): boolean {
  return !ctx.fnDepth || !!ctx.effFrame
}
function mutable(ctx: EvalEnv, a: MslArrayValue | MslMapValue, what: string): void {
  if (ctx.fnDepth && !ctx.effFrame && !(ctx.arrFrame && ctx.arrFrame.has(a))) throw new MslRuntimeError(`${what}: used inside an expression, a fn cannot change an array/map it did not create - copy it first with .copy(), or call the fn as a statement on its own line`)
}
function plainItem(v: MslValue, _what: string): MslValue {
  return v
}
/** deep copy of arrays/maps (series, bars, bundles are immutable and shared) */
function deepCopy(v: MslValue, ctx?: EvalEnv): MslValue {
  if (isArrayValue(v)) return mkArr(ctx, v.items.map((x) => deepCopy(x, ctx)))
  if (isMapValue(v)) { const m = mapValue(Object.assign(Object.create(null), Object.fromEntries(Object.entries(v.fields).map(([k, x]) => [k, deepCopy(x, ctx)])))); if (ctx?.fnDepth && ctx.arrFrame) ctx.arrFrame.add(m); return m }
  return v
}
function mapMethod(name: string, args: MslValue[], m: MslMapValue, ctx: EvalEnv): MslValue {
  const key = (): string => { const k = args[0]; if (typeof k !== 'string') throw new MslRuntimeError(`map.${name}(key): the key must be text`); return k }
  switch (name) {
    case 'len': return Object.keys(m.fields).length
    case 'keys': return mkArr(ctx, Object.keys(m.fields))
    case 'values': return mkArr(ctx, Object.values(m.fields))
    case 'has': return key() in m.fields
    case 'get': { const k = key(); if (k in m.fields) return m.fields[k]; if (args.length > 1) return args[1]; throw new MslRuntimeError(`the map has no key "${k}" - pass a default: m.get("${k}", 0)`) }
    case 'set': {
      mutable(ctx, m, 'map.set()'); const k = key()
      if (!(k in m.fields) && Object.keys(m.fields).length >= MSL_MAX_KEYS) throw new MslRuntimeError(`maps are limited to ${MSL_MAX_KEYS} keys`)
      if (args.length < 2) throw new MslRuntimeError('map.set(key, value) needs a value')
      m.fields[k] = args[1]; return Object.keys(m.fields).length
    }
    case 'delete': { mutable(ctx, m, 'map.delete()'); const k = key(); const had = k in m.fields; delete m.fields[k]; return had }
    case 'clear': mutable(ctx, m, 'map.clear()'); for (const k of Object.keys(m.fields)) delete m.fields[k]; return 0
    case 'copy': return deepCopy(m, ctx)
    default: throw new MslRuntimeError(`unknown map method ".${name}(...)" - use len/keys/values/has/get/set/delete/clear/copy`)
  }
}
function nums(a: MslArrayValue, what: string): number[] {
  return a.items.map((x) => { if (typeof x !== 'number') throw new MslRuntimeError(`${what}: needs an array of numbers`); return x })
}
function arrayMethod(name: string, args: MslValue[], a: MslArrayValue, ctx: EvalEnv): MslValue {
  const need = (n: number) => { if (args.length < n) throw new MslRuntimeError(`array.${name}() needs ${n} argument(s)`) }
  const at = (v: MslValue): number => { const i = Math.trunc(asNum(v)); const k = i < 0 ? a.items.length + i : i; if (!(k >= 0 && k < a.items.length)) throw new MslRuntimeError(`array.${name}(${i}): out of range - the array has ${a.items.length} item(s)`); return k }
  switch (name) {
    case 'len': return a.items.length
    case 'get': need(1); return a.items[at(args[0])]
    case 'first': if (!a.items.length) throw new MslRuntimeError('array.first(): the array is empty'); return a.items[0]
    case 'last': if (!a.items.length) throw new MslRuntimeError('array.last(): the array is empty'); return a.items[a.items.length - 1]
    case 'push': {
      need(1); mutable(ctx, a, 'array.push()')
      if (a.items.length >= MSL_MAX_ARRAY) throw new MslRuntimeError(`array.push(): arrays are limited to ${MSL_MAX_ARRAY} items`)
      a.items.push(plainItem(args[0], 'array.push()')); return a.items.length
    }
    case 'pop': { mutable(ctx, a, 'array.pop()'); if (!a.items.length) throw new MslRuntimeError('array.pop(): the array is empty'); return a.items.pop() as MslValue }
    case 'shift': { mutable(ctx, a, 'array.shift()'); if (!a.items.length) throw new MslRuntimeError('array.shift(): the array is empty'); return a.items.shift() as MslValue }
    case 'set': { need(2); mutable(ctx, a, 'array.set()'); a.items[at(args[0])] = plainItem(args[1], 'array.set()'); return a.items.length }
    case 'clear': mutable(ctx, a, 'array.clear()'); a.items.length = 0; return 0
    case 'copy': return deepCopy(a, ctx)
    case 'has': need(1); return a.items.some((x) => x === args[0])
    case 'indexOf': need(1); return a.items.findIndex((x) => x === args[0])
    case 'sum': return nums(a, 'array.sum()').reduce((x, y) => x + y, 0)
    case 'mean': { const n = nums(a, 'array.mean()'); return n.length ? n.reduce((x, y) => x + y, 0) / n.length : NaN }
    case 'max': { const n = nums(a, 'array.max()'); return n.length ? Math.max(...n) : NaN }
    case 'min': { const n = nums(a, 'array.min()'); return n.length ? Math.min(...n) : NaN }
    case 'stddev': { const n = nums(a, 'array.stddev()'); if (!n.length) return NaN; const m = n.reduce((x, y) => x + y, 0) / n.length; return Math.sqrt(n.reduce((x, y) => x + (y - m) ** 2, 0) / n.length) }
    case 'sort': { const n = nums(a, 'array.sort()').slice().sort((x, y) => x - y); if (args.length && String(args[0]) === 'desc') n.reverse(); return mkArr(ctx, n) }
    case 'slice': { need(1); const from = Math.trunc(asNum(args[0])); const to = args.length > 1 ? Math.trunc(asNum(args[1])) : a.items.length; return mkArr(ctx, a.items.slice(from, to)) }
    case 'reverse': return mkArr(ctx, a.items.slice().reverse())
    default: throw new MslRuntimeError(`unknown array method ".${name}(...)" - use len/get/set/push/pop/shift/first/last/clear/copy/has/indexOf/sum/mean/max/min/stddev/sort/slice/reverse`)
  }
}

const DRAW_COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20})$/
/** `panel.*` - build a DOCK PANEL from a script. Nothing here trades: a panel script declares what to show, and the Panel tab renders it for every pair the panel scans (tables, heatmap, cross-pair stats) plus the focus pair (tiles, charts, ladders, candles, buttons).
 * Colors: "green" "red" "amber" "blue" "muted" or any #hex. Formats (fmt): "num" "int" "pct" (0.25 -> 25%) "signed" "text" "badge" (colored pill) "bar" (0..100 gauge bar) "dir" ("call"/"put"/"none" arrow) "spark" (a tiny line from a series/array, columns only).
 * PER-PAIR (the script runs once per scanned pair - declare the same labels for every pair):
 *   panel.col("RSI", value [, fmt [, color]])         a table column        panel.sort(value [, "desc"|"asc"])   row order        panel.hide()   leave this pair out
 *   panel.group("Trending up" [, color [, "sub"]])     put THIS pair's row in a named LIST (one table per group, like the Regime tab's four lists)
 *   panel.rowbtn("text", action [, a [, b [, color]]])   a button in this pair's row (see actions)         panel.detail("line")   a line shown when the row is expanded (max 8)
 *   panel.heat(value [, "text" [, color]])             this pair's cell in a HEATMAP grid (colored by value; panel.heatscale(lo, hi) sets the range, default = the data)
 *   panel.agg("Trending", value [, fn [, fmt [, color]]])   this pair's contribution to a CROSS-PAIR stat tile: fn = count (how many are non-zero/true) | sum | avg | min | max | pct (share that are true, as a fraction). The tile also keeps a short history sparkline
 * PANEL-WIDE (taken from the focus pair = the pair on the user's chart; call them in every run, they are cheap):
 *   panel.title("text")   panel.layout("stack"|"columns"|"tabs" [, n])   how groups lay out (columns: n side by side)   panel.limit(n)   keep the top n rows of every group   panel.refresh(sec)   re-run every `sec` seconds (1-600) whatever the panel's saved refresh says
 *   panel.controls("tf","source","filter","otc")   show live controls: timeframe chips, pair-source switch, a name filter box, an OTC toggle      panel.tfs("1m","5m","15m")   the timeframe chips offered
 *   (every `input` line in the script is ALSO a live control: sliders, dropdown chips, toggles; the viewer's choice is remembered)
 * FOCUS WIDGETS (stacked in the order declared; panel.section("Title" [, "closed"]) starts a collapsible section, panel.tab("Name") starts an inner tab; panel.section("") / panel.tab("") end them):
 *   panel.card("Label", value [, fmt [, color [, "sub"]]])   panel.text("line" [, color [, "h"|"p"|"small"]])   panel.gauge("Label", value, min, max [, color [, "sub"]])
 *   panel.spark / panel.bars / panel.line("Label", series [, color])   mini charts (series or array, last 120)
 *   panel.ladder("Label", labels, values [, color [, values2 [, color2]]])   horizontal bar LADDER from two arrays (footprint / profile / depth look); values2 draws a second side back-to-back
 *   panel.candles("Label" [, n [, "tf" [, overlay1 [, overlay2 [, overlay3]]]]])   a candlestick chart of the last n bars (default 60) of this chart or another timeframe, with up to 3 overlay line series;  panel.level(price [, color [, "text"]])   a horizontal level on the latest candles chart
 *   panel.button("Label", action [, a [, b [, color]]])   a button
 * ACTIONS (safe only - they never trade or touch configuration): "load" (a = pair, default the row's pair; b = timeframe) loads a pair on the main chart, "tab" (a = tab name) opens a dock tab, "copy" (a = text) copies to the clipboard, "refresh" re-runs the panel, "set" (a = input name, b = value) sets one of the script's inputs.
 * A value can be a number, string, boolean, `ind.*` series (its last value) or a read like `smc.value`. Caps: 24 columns, 60 widgets, 12 stat tiles, 40 ladder rows, 120 candles, 8 detail lines, 12 groups per scan. */
const PANEL_COLOR = /^(#[0-9a-fA-F]{3,8}|green|red|amber|blue|muted)$/
const PANEL_FMT = ['num', 'int', 'pct', 'signed', 'text', 'badge', 'bar', 'dir', 'spark']
const PANEL_ACTIONS = ['load', 'tab', 'copy', 'refresh', 'set']
const PANEL_CONTROLS = ['tf', 'source', 'filter', 'otc']
const PANEL_AGG = ['count', 'sum', 'avg', 'min', 'max', 'pct']
function panelMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const p = ctx.panel
  if (!p) return 0
  const label = (i: number): string => { const v = args[i]; if (v === undefined) throw new MslRuntimeError(`panel.${name}(): a label is required`); return String(v).slice(0, 40) }
  const scalar = (i: number): number | string => {
    let v: MslValue | undefined = args[i]
    if (v === undefined) throw new MslRuntimeError(`panel.${name}(): a value is required`)
    if (isSeriesValue(v)) { const a = v.values; v = a.length ? a[a.length - 1] : NaN }
    if (typeof v === 'boolean') return v ? 'yes' : 'no'
    if (typeof v === 'number') return Number.isFinite(v) ? v : '-'
    if (typeof v === 'string') return v.slice(0, 60)
    throw new MslRuntimeError(`panel.${name}(): the value must be a number, string, boolean or series (got a composite - read one field, e.g. x.value)`)
  }
  const num = (i: number, what = 'a number'): number => {
    let v: MslValue | undefined = args[i]
    if (isSeriesValue(v)) { const a = v.values; v = a.length ? a[a.length - 1] : NaN }
    if (typeof v === 'boolean') return v ? 1 : 0
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new MslRuntimeError(`panel.${name}(): argument ${i + 1} must be ${what}`)
    return v
  }
  const fmt = (i: number, d: MslPanelFmt, allowed: string[] = PANEL_FMT): MslPanelFmt => { const f = args[i]; if (f === undefined) return d; if (typeof f !== 'string' || !allowed.includes(f)) throw new MslRuntimeError(`panel.${name}(): fmt must be one of ${allowed.join(', ')}`); return f as MslPanelFmt }
  const color = (i: number): string | undefined => { const c = args[i]; if (c === undefined || c === '') return undefined; if (typeof c !== 'string' || !PANEL_COLOR.test(c)) throw new MslRuntimeError(`panel.${name}(): color must be green/red/amber/blue/muted or a #hex`); return c }
  const nums = (i: number, cap = 120): number[] => {
    const v = args[i]
    let a: unknown[]
    if (isSeriesValue(v)) a = v.values
    else if (v && typeof v === 'object' && Array.isArray((v as MslArrayValue).items)) a = (v as MslArrayValue).items as unknown[]
    else throw new MslRuntimeError(`panel.${name}(): argument ${i + 1} must be an ind.* series or an array of numbers`)
    return a.slice(-cap).map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : NaN))
  }
  const strs = (i: number, cap: number): string[] => {
    const v = args[i]
    let a: unknown[]
    if (v && typeof v === 'object' && Array.isArray((v as MslArrayValue).items)) a = (v as MslArrayValue).items as unknown[]
    else if (isSeriesValue(v)) a = v.values
    else throw new MslRuntimeError(`panel.${name}(): argument ${i + 1} must be an array of labels`)
    return a.slice(0, cap).map((x) => (typeof x === 'number' ? String(Math.round(x * 1e5) / 1e5) : String(x).slice(0, 24)))
  }
  const action = (i: number): MslPanelAction => {
    const d = args[i]
    if (typeof d !== 'string' || !PANEL_ACTIONS.includes(d)) throw new MslRuntimeError(`panel.${name}(): action must be one of ${PANEL_ACTIONS.join(', ')}`)
    const a = args[i + 1]
    const b = args[i + 2]
    const act: MslPanelAction = { do: d as MslPanelAction['do'] }
    if (a !== undefined && typeof a !== 'object') act.a = String(a).slice(0, 120)
    if (b !== undefined && typeof b !== 'object') act.b = typeof b === 'number' ? b : String(b).slice(0, 60)
    if (d === 'set' && !act.a) throw new MslRuntimeError(`panel.${name}(): "set" needs the input name (a) and a value (b)`)
    return act
  }
  const room = (n: number, what: string, cap: number) => { if (n >= cap) throw new MslRuntimeError(`a panel script may have at most ${cap} ${what}`) }
  const place = (): MslPanelPlace => ({ ...(p.cur.sec ? { sec: p.cur.sec } : {}), ...(p.cur.tab ? { tab: p.cur.tab } : {}) })
  const push = (it: MslPanelItem) => { room(p.items.length, 'widgets', 60); p.items.push(it) }
  switch (name) {
    case 'title': p.title = String(args[0] ?? '').slice(0, 60); return 1
    case 'col': {
      room(p.cols.length, 'columns per pair', 24)
      const f = fmt(2, 'num')
      if (f === 'spark') { p.cols.push({ label: label(0), value: nums(1, 30), fmt: 'spark', color: color(3) }); return 1 }
      const v = scalar(1)
      p.cols.push({ label: label(0), value: v, fmt: args[2] === undefined && typeof v === 'string' ? 'text' : f, color: color(3) }); return 1
    }
    case 'sort': { const v = scalar(0); const dir = args[1] === 'asc' ? 'asc' : 'desc'; if (typeof v === 'number') p.sort = { value: v, dir }; return 1 }
    case 'hide': p.hide = true; return 1
    case 'group': p.group = { name: label(0), color: color(1), sub: args[2] === undefined ? undefined : String(args[2]).slice(0, 80) }; return 1
    case 'detail': { room(p.detail.length, 'detail lines per pair', 8); p.detail.push(String(args[0] ?? '').slice(0, 120)); return 1 }
    case 'heat': { const v = num(0); p.heat = { value: v, text: args[1] === undefined ? undefined : String(args[1]).slice(0, 16), color: color(2) }; return 1 }
    case 'heatscale': { const lo = num(0); const hi = num(1); if (hi > lo) p.heatScale = { lo, hi }; return 1 }
    case 'agg': {
      room(p.aggs.length, 'stat tiles', 12)
      const fn = args[2] === undefined ? 'count' : args[2]
      if (typeof fn !== 'string' || !PANEL_AGG.includes(fn)) throw new MslRuntimeError(`panel.agg(): fn must be one of ${PANEL_AGG.join(', ')}`)
      p.aggs.push({ label: label(0), value: num(1), fn: fn as MslPanelAggFn, fmt: fmt(3, fn === 'pct' ? 'pct' : fn === 'count' ? 'int' : 'num', ['num', 'int', 'pct', 'signed']), color: color(4) }); return 1
    }
    case 'rowbtn': {
      room(p.cols.length, 'columns per pair', 24)
      const text = String(args[0] ?? '').slice(0, 24)
      if (!text) throw new MslRuntimeError('panel.rowbtn(): button text is required')
      const b: MslPanelBtn = { text, act: action(1), color: color(4) }
      const ex = p.cols.find((c) => c.fmt === 'button')
      if (ex) { if ((ex.btns?.length ?? 0) >= 4) throw new MslRuntimeError('at most 4 buttons per row'); ex.btns!.push(b) } else p.cols.push({ label: 'Actions', value: '', fmt: 'button', btns: [b] })
      return 1
    }
    case 'layout': {
      const m = args[0]
      if (m !== 'stack' && m !== 'columns' && m !== 'tabs') throw new MslRuntimeError('panel.layout(): mode must be "stack", "columns" or "tabs"')
      p.layout = { mode: m, ...(m === 'columns' ? { n: Math.max(2, Math.min(6, Math.round(num(1, 'a column count 2-6')))) } : {}) }; return 1
    }
    case 'limit': p.limit = Math.max(1, Math.min(200, Math.round(num(0, 'a row count')))); return 1
    case 'refresh': p.refresh = Math.max(1, Math.min(600, Math.round(num(0, 'seconds')))); return 1
    case 'controls': {
      const out: string[] = []
      for (const a of args) { if (typeof a !== 'string' || !PANEL_CONTROLS.includes(a)) throw new MslRuntimeError(`panel.controls(): use ${PANEL_CONTROLS.join(', ')}`); if (!out.includes(a)) out.push(a) }
      p.controls = out; return 1
    }
    case 'tfs': {
      const out: string[] = []
      for (const a of args) { if (typeof a !== 'string' || !/^\d{1,3}[smhd]$/.test(a)) throw new MslRuntimeError('panel.tfs(): timeframes like "1m", "5m", "1h"'); if (!out.includes(a)) out.push(a) }
      p.tfs = out.slice(0, 12); return 1
    }
    case 'section': {
      const t = String(args[0] ?? '').slice(0, 40)
      if (t) { room(p.secs.length, 'sections', 20); if (!p.secs.some((x) => x.name === t)) p.secs.push({ name: t, closed: args[1] === 'closed' }); p.cur.sec = t } else delete p.cur.sec
      return 1
    }
    case 'tab': { const t = String(args[0] ?? '').slice(0, 24); if (t) p.cur.tab = t; else delete p.cur.tab; delete p.cur.sec; return 1 }
    case 'card': push({ k: 'card', ...place(), label: label(0), value: scalar(1), fmt: fmt(2, typeof scalar(1) === 'string' ? 'text' : 'num', PANEL_FMT.filter((x) => x !== 'spark')), color: color(3), sub: args[4] === undefined ? undefined : String(args[4]).slice(0, 80) }); return 1
    case 'text': { const st = args[2]; push({ k: 'text', ...place(), text: String(args[0] ?? '').slice(0, 200), color: color(1), style: st === 'h' || st === 'small' ? st : 'p' }); return 1 }
    case 'spark': case 'bars': case 'line': push({ k: 'series', ...place(), label: label(0), kind: name, values: nums(1), color: color(2) }); return 1
    case 'dial': push({ k: 'dial', ...place(), label: label(0), value: Math.max(-100, Math.min(100, num(1))), text: String(args[2] ?? '').slice(0, 12), sub: args[3] === undefined ? undefined : String(args[3]).slice(0, 80) }); return 1
    case 'gauge': push({ k: 'gauge', ...place(), label: label(0), value: num(1), min: num(2), max: num(3), color: color(4), sub: args[5] === undefined ? undefined : String(args[5]).slice(0, 80) }); return 1
    case 'ladder': {
      const labels = strs(1, 40); const values = nums(2, 40)
      const n = Math.min(labels.length, values.length)
      const v2 = args[4] !== undefined ? nums(4, 40).slice(0, n) : undefined
      push({ k: 'ladder', ...place(), label: label(0), labels: labels.slice(0, n), values: values.slice(0, n), ...(v2 ? { values2: v2 } : {}), color: color(3), color2: color(5) }); return 1
    }
    case 'candles': {
      const n = Math.max(5, Math.min(120, Math.round(args[1] === undefined ? 60 : num(1, 'a bar count'))))
      const tfa = args[2]
      const s = typeof tfa === 'string' && tfa ? ctx.seriesFor?.(tfa) : ctx.series
      if (!s || !s.close.length) throw new MslRuntimeError(`panel.candles(): no candle history${typeof tfa === 'string' && tfa ? ` for "${tfa}"` : ''}`)
      const len = s.close.length; const from = Math.max(0, len - n)
      const cut = (a: ArrayLike<number>) => Array.from({ length: len - from }, (_, i) => a[from + i])
      const overlays: { values: number[]; color?: string }[] = []
      const ovColors = ['#fbbf24', '#38bdf8', '#c084fc']
      for (let i = 3; i < 6 && args[i] !== undefined; i++) {
        const v = nums(i, n)
        const pad = Array.from({ length: Math.max(0, len - from - v.length) }, () => NaN)
        overlays.push({ values: [...pad, ...v], color: ovColors[overlays.length] })
      }
      push({ k: 'candles', ...place(), label: label(0), o: cut(s.open), h: cut(s.high), l: cut(s.low), c: cut(s.close), overlays, levels: [] }); return 1
    }
    case 'level': {
      const c = [...p.items].reverse().find((x) => x.k === 'candles')
      if (!c || c.k !== 'candles') throw new MslRuntimeError('panel.level(): declare a panel.candles(...) chart first')
      if (c.levels.length >= 12) throw new MslRuntimeError('at most 12 levels per candles chart')
      c.levels.push({ price: num(0), color: color(1), text: args[2] === undefined ? undefined : String(args[2]).slice(0, 20) }); return 1
    }
    case 'button': push({ k: 'button', ...place(), label: label(0), act: action(1), color: color(4) }); return 1
    default: throw new MslRuntimeError(`unknown panel method "panel.${name}(...)" - use title/col/sort/hide/group/detail/heat/heatscale/agg/rowbtn/layout/limit/refresh/controls/tfs/section/tab/card/text/spark/bars/line/gauge/ladder/candles/level/button/dial`)
  }
}

function panelUsed(p: MslPanelOut): boolean { return !!(p.title || p.cols.length || p.items.length || p.hide || p.sort || p.group || p.heat || p.aggs.length || p.detail.length || p.layout || p.controls || p.tfs || p.limit || p.refresh) }
/** `plot.*` - turn a script into a CHART INDICATOR. The script runs once per bar (like a backtest) and every plot.* call adds that bar's value; analytics/mslindicator.ts stitches the bars into series, and a saved indicator shows up in the Indicator Library.
 * Nothing here trades; `call when` / `put when` are not needed (a script with only plot.* calls is valid). `input` lines become the indicator's parameters.
 *   plot.title("My RSI")   plot.pane("overlay"|"sub")   plot.category("momentum")   plot.desc("one line")      (put these as plain string literals: the library reads them without running the script)
 *   plot.line("name", value [, color [, "solid"|"dashed"|"dotted"|"dots" [, width 1|2]]])   a line (max 8; a non-number leaves a gap)     plot.hist(value [, color | "updown"])   one histogram
 *   plot.level(30)   horizontal reference line (max 8)      plot.band(0, 100)   fixed scale for a sub-pane      plot.fill("lineA", "lineB")   shade between two named lines
 *   plot.marker(cond, "up"|"down" [, "text" [, color]])   an arrow on THIS bar when cond is true (up = below the bar, down = above)      plot.zone(cond [, color])   shade the chart background on THIS bar when cond is true */
const PLOT_COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|rgba?\([0-9 .,%]+\))$/
const PLOT_MAX_LINES = 16
const SHAPE_MAX = 500
function shapeMethod(ns: string, name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const out = ctx.shapes
  const W = `${ns}.${name}()`
  if (!out) throw new MslRuntimeError(`${W} is only available in a drawing-tool script`)
  const num = (i: number, dflt?: number): number => { const v = args[i]; if (v === undefined && dflt !== undefined) return dflt; if (typeof v === 'boolean') return v ? 1 : 0; if (typeof v === 'number') return v; if (isSeriesValue(v)) return indexSeries(v, -1); throw new MslRuntimeError(`${W}: argument ${i + 1} must be a number`) }
  const str = (i: number): string | undefined => (args[i] === undefined ? undefined : String(args[i]))
  const col = (i: number): string | undefined => { const c = str(i); return c && PLOT_COLOR.test(c) ? c : undefined }
  const sty = (i: number): string | undefined => { const c = str(i); return c === 'dashed' || c === 'dotted' || c === 'solid' ? c : undefined }
  const fin = (...v: number[]): boolean => v.every((x) => Number.isFinite(x))
  const add = (sh: MslShape): MslValue => { if (out.shapes.length >= SHAPE_MAX) throw new MslRuntimeError(`a drawing tool may draw at most ${SHAPE_MAX} shapes`); out.shapes.push(sh); return 1 }
  if (ns === 'tool') {
    switch (name) {
      case 'title': out.title = (str(0) ?? '').slice(0, 40); return 1
      case 'desc': out.desc = (str(0) ?? '').slice(0, 200); return 1
      case 'category': out.category = (str(0) ?? '').slice(0, 20); return 1
      case 'replaces': out.replaces = (str(0) ?? '').slice(0, 40); return 1
      case 'anchors': { const n = Math.round(num(0)); if (n < 1 || n > 12) throw new MslRuntimeError('tool.anchors(n): 1..12 click points'); out.anchors = n; return 1 }
      case 'freehand': out.freehand = true; out.anchors = 2; return 1 // a brush: the user drags, every sampled point becomes an anchor (up to 400)
      default: throw new MslRuntimeError(`unknown tool method "tool.${name}(...)" - use title/desc/category/anchors/replaces`)
    }
  }
  if (ns === 'anchor') {
    const A = ctx.anchorsIn ?? []
    const s = ctx.series
    const T = s?.time ?? []
    const at = (i: number): { t: number; p: number } => { const k = Math.round(num(i)) - 1; if (k < 0 || k >= A.length) throw new MslRuntimeError(`${W}: anchor ${k + 1} does not exist (this tool has ${A.length} anchor(s) - declare tool.anchors(n))`); return A[k] }
    const bsec = T.length > 1 ? T[T.length - 1] - T[T.length - 2] : 60
    const idxOf = (t: number): number => { let lo = 0, hi = T.length; while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m + 1; else hi = m } return Math.max(0, Math.min(T.length - 1, lo - 1)) }
    const span = (): [number, number] => { const a = idxOf(at(0).t), b = idxOf(at(1).t); return a <= b ? [a, b] : [b, a] }
    const need = (): MslSeriesCtx => { if (!s || !T.length) throw new MslRuntimeError(`${W} needs chart bars`); return s }
    switch (name) {
      case 'n': return A.length
      case 't': return at(0).t
      case 'p': return at(0).p
      case 'barSec': return bsec
      case 'shift': return at(0).t + num(1) * bsec
      case 'lastT': return T.length ? T[T.length - 1] : 0
      case 'idx': need(); return idxOf(at(0).t)
      case 'bars': { need(); const [a, b] = span(); return b - a }
      case 'hi': { const c = need(); const [a, b] = span(); let m = -Infinity; for (let i = a; i <= b; i++) m = Math.max(m, c.high[i]); return m }
      case 'lo': { const c = need(); const [a, b] = span(); let m = Infinity; for (let i = a; i <= b; i++) m = Math.min(m, c.low[i]); return m }
      case 'hiT': { const c = need(); const [a, b] = span(); let m = -Infinity, k = a; for (let i = a; i <= b; i++) if (c.high[i] > m) { m = c.high[i]; k = i } return T[k] }
      case 'loT': { const c = need(); const [a, b] = span(); let m = Infinity, k = a; for (let i = a; i <= b; i++) if (c.low[i] < m) { m = c.low[i]; k = i } return T[k] }
      case 'avg': { const c = need(); const [a, b] = span(); let sm = 0; for (let i = a; i <= b; i++) sm += c.close[i]; return sm / (b - a + 1) }
      case 'slope': case 'reg': case 'dev': {
        // least-squares line through the CLOSES between anchors 1 and 2: slope = price per bar, reg = its value at anchor 2's bar, dev = residual standard deviation
        const c = need(); const [a, b] = span(); const n = b - a + 1
        if (n < 2) return name === 'reg' ? c.close[b] : 0
        let sx = 0, sy = 0, sxy = 0, sxx = 0
        for (let i = a; i <= b; i++) { const x = i - a; const y = c.close[i]; sx += x; sy += y; sxy += x * y; sxx += x * x }
        const den = n * sxx - sx * sx; const sl = den === 0 ? 0 : (n * sxy - sx * sy) / den; const ic = (sy - sl * sx) / n
        if (name === 'slope') return sl
        if (name === 'reg') return ic + sl * (n - 1)
        let ss = 0; for (let i = a; i <= b; i++) { const r = c.close[i] - (ic + sl * (i - a)); ss += r * r } return Math.sqrt(ss / n)
      }
      default: throw new MslRuntimeError(`unknown anchor method "anchor.${name}(...)" - use n/t/p/shift/idx/bars/hi/lo/hiT/loT/avg/slope/reg/dev/barSec/lastT`)
    }
  }
  switch (name) {
    case 'line': { if (args.length < 4) throw new MslRuntimeError('shape.line(t1, p1, t2, p2 [, color [, width [, "solid"|"dashed"|"dotted" [, "none"|"right"|"both"]]]])'); const [t1, p1, t2, p2] = [num(0), num(1), num(2), num(3)]; if (!fin(t1, p1, t2, p2)) return 0; const e = str(7); return add({ k: 'line', t1, p1, t2, p2, color: col(4), width: args.length > 5 ? num(5) : undefined, style: sty(6), ext: e === 'right' || e === 'both' ? e : 'none' }) }
    case 'hline': { if (args.length < 1) throw new MslRuntimeError('shape.hline(price [, color [, width [, style [, text]]]])'); const p = num(0); if (!fin(p)) return 0; return add({ k: 'hline', p, color: col(1), width: args.length > 2 ? num(2) : undefined, style: sty(3), text: str(4)?.slice(0, 30) }) }
    case 'vline': { if (args.length < 1) throw new MslRuntimeError('shape.vline(time [, color [, width [, style]]])'); const t = num(0); if (!fin(t)) return 0; return add({ k: 'vline', t, color: col(1), width: args.length > 2 ? num(2) : undefined, style: sty(3) }) }
    case 'box': case 'ellipse': { if (args.length < 4) throw new MslRuntimeError(`shape.${name}(t1, p1, t2, p2 [, color [, fillAlpha 0..1 [, width [, "right"]]]])`); const [t1, p1, t2, p2] = [num(0), num(1), num(2), num(3)]; if (!fin(t1, p1, t2, p2)) return 0; return add({ k: name, t1, p1, t2, p2, color: col(4), fill: args.length > 5 ? Math.max(0, Math.min(1, num(5))) : undefined, width: args.length > 6 ? num(6) : undefined, ext: str(7) === 'right' ? 'right' : 'none' }) }
    case 'arrow': { if (args.length < 4) throw new MslRuntimeError('shape.arrow(t1, p1, t2, p2 [, color [, width]])'); const [t1, p1, t2, p2] = [num(0), num(1), num(2), num(3)]; if (!fin(t1, p1, t2, p2)) return 0; return add({ k: 'arrow', t1, p1, t2, p2, color: col(4), width: args.length > 5 ? num(5) : undefined }) }
    case 'text': case 'label': { if (args.length < 3) throw new MslRuntimeError('shape.text(time, price, "text with {} slots" [, color [, size [, value1, value2 ...]]])'); const t = num(0), p = num(1); if (!fin(t, p)) return 0; let vi = 5; const fmtN = (v: number): string => (!Number.isFinite(v) ? '-' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Math.abs(v) >= 1 ? v.toFixed(4) : v.toFixed(5)); const txt = String(args[2]).replace(/\{\}/g, () => (vi < args.length ? fmtN(num(vi++)) : '')); return add({ k: 'text', t, p, text: txt.slice(0, 60), color: col(3), size: args.length > 4 ? Math.max(8, Math.min(32, num(4))) : undefined }) }
    case 'path': { // freehand: a polyline through EVERY anchor (shape.path(color, width [, fillAlpha, closed]))
      const A = ctx.anchorsIn ?? []; if (A.length < 2) return 0
      return add({ k: 'poly', pts: A.map((a) => ({ t: a.t, p: a.p })), color: col(0), width: args.length > 1 ? num(1) : undefined, fill: args.length > 2 ? Math.max(0, Math.min(1, num(2))) : undefined, closed: args[3] === true || args[3] === 1 })
    }
    case 'circle': { if (args.length < 4) throw new MslRuntimeError('shape.circle(t1, p1, t2, p2 [, scale [, color [, fillAlpha [, width]]]]) - centre = point 1, radius = pixel distance to point 2 x scale'); const [t1, p1, t2, p2] = [num(0), num(1), num(2), num(3)]; if (!fin(t1, p1, t2, p2)) return 0; return add({ k: 'circle', t1, p1, t2, p2, scale: args.length > 4 ? num(4) : undefined, color: col(5), fill: args.length > 6 ? Math.max(0, Math.min(1, num(6))) : undefined, width: args.length > 7 ? num(7) : undefined }) }
    case 'spiral': { if (args.length < 4) throw new MslRuntimeError('shape.spiral(t1, p1, t2, p2 [, color [, width]]) - golden spiral from point 1 through point 2'); const [t1, p1, t2, p2] = [num(0), num(1), num(2), num(3)]; if (!fin(t1, p1, t2, p2)) return 0; return add({ k: 'spiral', t1, p1, t2, p2, color: col(4), width: args.length > 5 ? num(5) : undefined }) }
    case 'poly': {
      if (args.length < 7) throw new MslRuntimeError('shape.poly(color, fillAlpha, closed, t1, p1, t2, p2, ...) needs at least two points')
      const pts: { t: number; p: number }[] = []
      for (let i = 3; i + 1 < args.length; i += 2) { const t = num(i), p = num(i + 1); if (!fin(t, p)) return 0; pts.push({ t, p }) }
      if (pts.length > 60) throw new MslRuntimeError('shape.poly: at most 60 points')
      return add({ k: 'poly', pts, color: col(0), fill: Math.max(0, Math.min(1, num(1, 0))), closed: args[2] === true || args[2] === 1 })
    }
    default: throw new MslRuntimeError(`unknown shape method "shape.${name}(...)" - use line/hline/vline/box/ellipse/circle/spiral/arrow/text/poly/path`)
  }
}

function plotMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const out = ctx.plots
  if (!out) return 0
  const num = (i: number): number => { const v = args[i]; if (typeof v === 'boolean') return v ? 1 : 0; if (typeof v === 'number') return v; if (isSeriesValue(v)) return indexSeries(v, -1); throw new MslRuntimeError(`plot.${name}(): argument ${i + 1} must be a number`) }
  const str = (i: number): string | undefined => (args[i] === undefined ? undefined : String(args[i]))
  const col = (i: number): string | undefined => { const c = str(i); return c && PLOT_COLOR.test(c) ? c : undefined }
  const truthy = (i: number): boolean => { const v = args[i]; if (typeof v === 'boolean') return v; if (typeof v === 'number') return v !== 0 && Number.isFinite(v); if (isSeriesValue(v)) return indexSeries(v, -1) !== 0; return false }
  switch (name) {
    case 'title': out.title = (str(0) ?? '').slice(0, 40); return 1
    case 'desc': out.desc = (str(0) ?? '').slice(0, 200); return 1
    case 'category': out.category = (str(0) ?? '').slice(0, 20); return 1
    case 'replaces': { out.replaces = (str(0) ?? '').slice(0, 40); return 1 }
    case 'mode': { const v = str(0); if (v !== 'bars' && v !== 'live') throw new MslRuntimeError('plot.mode("bars"|"live") - "live" samples the script on the live feed (payout, ticks, order flow ...) and records one value per bar'); out.mode = v; return 1 }
    case 'pane': { const v = str(0); if (v !== 'overlay' && v !== 'sub') throw new MslRuntimeError('plot.pane("overlay"|"sub")'); out.pane = v; return 1 }
    case 'line': {
      if (args.length < 2) throw new MslRuntimeError('plot.line("name", value [, color [, style [, width]]])')
      const nm = (str(0) ?? '').slice(0, 24)
      if (!nm) throw new MslRuntimeError('plot.line(): the line needs a name')
      if (!out.lines.some((l) => l.name === nm)) { if (out.lines.length >= PLOT_MAX_LINES) throw new MslRuntimeError(`an indicator may plot at most ${PLOT_MAX_LINES} lines`) }
      const v = num(1)
      const style = str(3)
      const w = args.length > 4 ? Math.round(num(4)) : undefined
      const ln: MslPlotLine = { name: nm, value: Number.isFinite(v) ? v : NaN, color: col(2), style: style === 'solid' || style === 'dashed' || style === 'dotted' || style === 'dots' ? style : undefined, width: w === 1 || w === 2 ? w : undefined }
      const at = out.lines.findIndex((l) => l.name === nm)
      if (at >= 0) out.lines[at] = ln; else out.lines.push(ln)
      return 1
    }
    case 'hist': { if (args.length < 1) throw new MslRuntimeError('plot.hist(value [, color | "updown"])'); const v = num(0); out.hist = { value: Number.isFinite(v) ? v : NaN, color: str(1) === 'updown' ? 'updown' : col(1) }; return 1 }
    case 'level': { if (args.length < 1) throw new MslRuntimeError('plot.level(value)'); const v = num(0); if (Number.isFinite(v) && !out.levels.includes(v) && out.levels.length < 16) out.levels.push(v); return 1 }
    case 'band': { if (args.length < 2) throw new MslRuntimeError('plot.band(low, high)'); const lo = num(0), hi = num(1); if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) out.band = [lo, hi]; return 1 }
    case 'fill': { if (args.length < 2) throw new MslRuntimeError('plot.fill("lineA", "lineB")'); const a = str(0) ?? '', b = str(1) ?? ''; if (!out.fills.some((f) => f[0] === a && f[1] === b) && out.fills.length < 4) out.fills.push([a, b]); return 1 }
    case 'marker': {
      if (args.length < 2) throw new MslRuntimeError('plot.marker(cond, "up"|"down" [, "text" [, color [, barsAgo]]])')
      const d = String(args[1]); if (d !== 'up' && d !== 'down') throw new MslRuntimeError('plot.marker(): direction must be "up" or "down"')
      const ago = args.length > 4 ? Math.max(0, Math.min(200, Math.round(num(4)))) : 0
      if (truthy(0) && out.markers.length < 8) out.markers.push({ dir: d, text: str(2)?.slice(0, 12), color: col(3), ...(ago ? { ago } : {}) })
      return 1
    }
    case 'candle': {
      if (args.length < 4) throw new MslRuntimeError('plot.candle(open, high, low, close [, upColor [, downColor]])')
      const o = num(0), h = num(1), l = num(2), c = num(3)
      if ([o, h, l, c].every(Number.isFinite)) out.bar = { o, h: Math.max(h, o, c, l), l: Math.min(l, o, c, h), c, up: col(4), down: col(5) }
      return 1
    }
    case 'zone': { if (args.length < 1) throw new MslRuntimeError('plot.zone(cond [, color])'); if (truthy(0) && out.zones.length < 6) out.zones.push({ color: col(1) }); return 1 }
    default: throw new MslRuntimeError(`unknown plot method "plot.${name}(...)" - use title/desc/category/mode/replaces/pane/line/hist/level/band/fill/marker/zone/candle`)
  }
}

function drawMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  if (!ctx.draws) return 0
  const n = (i: number): number => { const v = args[i]; if (typeof v === 'boolean') return v ? 1 : 0; if (typeof v !== 'number') throw new MslRuntimeError(`draw.${name}(): argument ${i + 1} must be a number`); return v }
  const str = (i: number): string | undefined => (args[i] === undefined ? undefined : String(args[i]))
  const col = (i: number): string | undefined => { const c = str(i); return c && DRAW_COLOR.test(c) ? c : undefined }
  const s = ctx.series
  const timeAt = (b: number): number | undefined => { if (!s?.time || !isFinite(b)) return undefined; const i = s.time.length - 1 - Math.trunc(b); return s.time[i] }
  let d: MslDraw | undefined
  switch (name) {
    case 'line': { if (args.length < 4) throw new MslRuntimeError('draw.line(p1, barsAgo1, p2, barsAgo2 [, color [, text [, "right"]]])'); const [p1, b1, p2, b2] = [n(0), n(1), n(2), n(3)]; if (![p1, b1, p2, b2].every(isFinite)) return 0; d = { kind: 'line', p1, b1, p2, b2, t1: timeAt(b1), t2: timeAt(b2), color: col(4), text: str(5), style: str(6) === 'right' ? 'right' : undefined }; break }
    case 'hline': { if (args.length < 1) throw new MslRuntimeError('draw.hline(price [, color [, text]])'); const p = n(0); if (!isFinite(p)) return 0; d = { kind: 'hline', p1: p, color: col(1), text: str(2) }; break }
    case 'zone': { if (args.length < 3) throw new MslRuntimeError('draw.zone(top, bottom, barsAgoFrom [, barsAgoTo [, color [, text]]])'); const top = n(0), bottom = n(1), b1 = n(2), b2 = args.length > 3 ? n(3) : 0; if (![top, bottom, b1, b2].every(isFinite)) return 0; d = { kind: 'zone', top: Math.max(top, bottom), bottom: Math.min(top, bottom), b1, b2, t1: timeAt(b1), t2: timeAt(b2), color: col(4), text: str(5) }; break }
    case 'column': { if (args.length < 3) throw new MslRuntimeError('draw.column(top, bottom, barsAgo [, color [, text]])'); const top = n(0), bottom = n(1), b = n(2); if (![top, bottom, b].every(isFinite)) return 0; d = { kind: 'column', top: Math.max(top, bottom), bottom: Math.min(top, bottom), b1: b, t1: timeAt(b), color: col(3), text: str(4)?.slice(0, 20) }; break }
    case 'label': { if (args.length < 3) throw new MslRuntimeError('draw.label(price, barsAgo, text [, color])'); const p = n(0), b = n(1); if (!isFinite(p) || !isFinite(b)) return 0; d = { kind: 'label', p1: p, b1: b, t1: timeAt(b), text: String(args[2]).slice(0, 40), color: col(3) }; break }
    case 'marker': {
      if (args.length < 2) throw new MslRuntimeError('draw.marker(barsAgo, "up"|"down" [, color [, text]])')
      const b = n(0); const dir = String(args[1]); if (dir !== 'up' && dir !== 'down') throw new MslRuntimeError('draw.marker(): direction must be "up" or "down"')
      if (!s || !isFinite(b)) return 0
      const i = s.close.length - 1 - Math.trunc(b); if (i < 0 || i >= s.close.length) return 0
      d = { kind: 'marker', p1: dir === 'up' ? s.low[i] : s.high[i], b1: b, t1: timeAt(b), style: dir, color: col(2), text: str(3)?.slice(0, 20) }; break
    }
    default: throw new MslRuntimeError(`unknown draw method "draw.${name}(...)" - use line/hline/zone/column/label/marker`)
  }
  const key = JSON.stringify(d)
  if (ctx.drawKeys!.has(key)) return 1
  if (ctx.draws.length >= MSL_MAX_DRAWS) throw new MslRuntimeError(`a script may draw at most ${MSL_MAX_DRAWS} objects per evaluation`)
  ctx.drawKeys!.add(key); ctx.draws.push(d)
  return 1
}

type Flow = undefined | { k: 'break' } | { k: 'continue' } | { k: 'return'; v: MslValue }
interface RunState {
  callFired: boolean
  putFired: boolean
  confidenceExpr: Expr | null
  expiryExpr: Expr | null
  trace: string[]
  posSets: { key: string; expr: Expr; env: Record<string, MslValue> }[]
}
const POS_DIRECTIVES = ['stop', 'target', 'trail', 'breakeven', 'size']

function posBundle(p: MslPosView, close: number, atr: number): MslValue {
  const pnl = p.dir * (close - p.entry)
  const risk = Number.isFinite(p.initStop) ? Math.abs(p.entry - p.initStop) : NaN
  return bundleValue({ dir: p.dir, entry: p.entry, bars: p.bars, best: p.best, worst: p.worst, left: p.left, stop: p.stop, target: p.target, trail: p.trail, size: p.size, pnl, pnlAtr: atr > 0 ? pnl / atr : NaN, risk, initStop: p.initStop })
}
/** `story.*` - the story of the last CLOSED candle (analytics/candlestory.ts) + rate of change. Candle-derived and backtestable; the 5s-path fields need a 5s series (NaN / false without). */
function storyMethod(name: string, args: MslValue[], ctx: EvalEnv, tf: string | undefined): MslValue {
  const s = requireSeries(ctx, tf)
  let five: typeof s | undefined
  if (tf === undefined) { try { five = ctx.seriesFor?.('5s') } catch { five = undefined } }
  const num = (k: number) => (args.length > k ? asNum(args[k]) : NaN)
  if (name === 'roc' || name === 'rocAtr' || name === 'accel') {
    const n = args.length ? num(0) : 1
    const r = readRoc(cutBars(s, args.length > 1 ? num(1) : 0), n)
    return name === 'roc' ? r.roc : name === 'rocAtr' ? r.rocAtr : r.accel
  }
  if (name === 'rocBody') return readRoc(cutBars(s, args.length ? num(0) : 0), 1).rocOfBody
  if (name === 'at') {
    // the full story of ANY past candle: story.at(0) is the last closed bar, story.at(5) the one five bars before it
    const k = args.length ? Math.max(0, Math.round(num(0))) : 0
    const st = readStory(cutBars(s, k), k === 0 ? five : undefined)
    return bundleValue({ ok: st.ok, kind: st.kind, text: st.text, dir: st.dir, body: st.body, range: st.range, upperWick: st.upperWick, lowerWick: st.lowerWick, closePos: st.closePos, size: st.sizeAtr, bodyAtr: st.bodyAtr, sweep: st.sweep, breakout: st.breakout, engulf: st.engulf, inside: st.inside, gap: st.gap, has5s: st.has5s, pathEff: st.pathEff, retrace: st.retrace, extremeEarly: st.extremeEarly, upShare: st.upShare, burst: st.burst, sigma: st.sigma, moveSigma: st.moveSigma, rangeSigma: st.rangeSigma, expUp1: st.expUp1, expDn1: st.expDn1, expUp2: st.expUp2, expDn2: st.expDn2 })
  }
  if (name === 'now') {
    // the candle that is STILL FORMING, so far - needs the live bar (only the omni-trader wires one in); fails closed everywhere else
    const lb = ctx.liveBar
    if (!lb) throw new MslRuntimeError('story.now() reads the candle that is still forming, which needs the live bar - only the omni-trader provides one (use story.at(0) for the last CLOSED candle)')
    const tm = s.time, span = tm && tm.length >= 2 ? tm[tm.length - 1] - tm[tm.length - 2] : NaN
    const open = tm && Number.isFinite(span) ? tm[tm.length - 1] + span : undefined
    const progress = open !== undefined && span > 0 ? (evalNowMs(ctx) / 1000 - open) / span : NaN
    const st = readFormingStory(s, lb, open, progress, five)
    return bundleValue({ ok: st.ok, partial: true, progress: st.progress, kind: st.kind, text: st.text, dir: st.dir, body: st.body, range: st.range, upperWick: st.upperWick, lowerWick: st.lowerWick, closePos: st.closePos, size: st.sizeAtr, bodyAtr: st.bodyAtr, sweep: st.sweep, breakout: st.breakout, engulf: st.engulf, inside: st.inside, gap: st.gap, has5s: st.has5s, pathEff: st.pathEff, retrace: st.retrace, extremeEarly: st.extremeEarly, upShare: st.upShare, burst: st.burst, sigma: st.sigma, moveSigma: st.moveSigma, rangeSigma: st.rangeSigma, expUp1: st.expUp1, expDn1: st.expDn1, expUp2: st.expUp2, expDn2: st.expDn2 })
  }
  if (name === 'structure' || name === 'structureText') {
    if (!args.length) throw new MslRuntimeError(`story.${name}(n [, ago [, strength]]) needs the number of bars, e.g. story.${name}(21)`)
    const st = readStructure(s, num(0), args.length > 1 ? num(1) : 0, args.length > 2 ? num(2) : 2)
    if (name === 'structureText') return st.text
    return bundleValue({
      ok: st.ok, n: st.n, strength: st.strength, high: st.high, highAge: st.highAge, low: st.low, lowAge: st.lowAge,
      hh: st.hh, lh: st.lh, hl: st.hl, ll: st.ll, eh: st.eh, el: st.el, lastHigh: st.lastHigh, lastLow: st.lastLow, sequence: st.sequence, structure: st.structure, brokeHigh: st.brokeHigh, brokeLow: st.brokeLow,
      highCount: st.highs.length, lowCount: st.lows.length,
      highPrices: mkArr(ctx, st.highs.map((p) => p.price)), highAges: mkArr(ctx, st.highs.map((p) => p.age)), highLabels: mkArr(ctx, st.highs.map((p) => p.label)),
      lowPrices: mkArr(ctx, st.lows.map((p) => p.price)), lowAges: mkArr(ctx, st.lows.map((p) => p.age)), lowLabels: mkArr(ctx, st.lows.map((p) => p.label)),
      rocs: mkArr(ctx, st.rocs), rocAvg: st.rocAvg, rocMax: st.rocMax, rocMaxAge: st.rocMaxAge, rocMin: st.rocMin, rocMinAge: st.rocMinAge, rocFirst: st.rocFirst, rocSecond: st.rocSecond, rocAccel: st.rocAccel, rocUpShare: st.rocUpShare,
      kinds: mkArr(ctx, st.kinds), dirs: mkArr(ctx, st.dirs), text: st.text,
    })
  }
  if (name === 'windowSigma') return readWindowStory(cutBars(s, args.length > 1 ? num(1) : 0), num(0)).netSigma
  if (name === 'window' || name === 'windowText' || name === 'windowKind') {
    if (!args.length) throw new MslRuntimeError(`story.${name}(n) needs the number of bars, e.g. story.${name}(14)`)
    const w = readWindowStory(cutBars(s, args.length > 1 ? num(1) : 0), num(0))
    if (name === 'windowText') return w.text
    if (name === 'windowKind') return w.kind
    return bundleValue({ ok: w.ok, n: w.n, kind: w.kind, text: w.text, dir: w.dir, net: w.net, roc: w.roc, eff: w.eff, upShare: w.upShare, hhhl: w.hhhl, lhll: w.lhll, rangeAtr: w.rangeAtr, pos: w.pos, expansion: w.expansion, bodyShare: w.bodyShare, tail: w.tail, firstHalf: w.firstHalf, secondHalf: w.secondHalf, biggestAtr: w.biggestAtr, biggestAge: w.biggestAge, netSigma: w.netSigma, expUp1: w.expUp1, expDn1: w.expDn1, expUp2: w.expUp2, expDn2: w.expDn2 })
  }
  const st = readStory(s, five)
  switch (name) {
    case 'ok': return st.ok
    case 'text': return st.text
    case 'kind': return st.kind
    case 'is': return typeof args[0] === 'string' && st.kind === args[0]
    case 'dir': return st.dir
    case 'closePos': return st.closePos
    case 'body': return st.body
    case 'upperWick': return st.upperWick
    case 'lowerWick': return st.lowerWick
    case 'size': return st.sizeAtr
    case 'bodyAtr': return st.bodyAtr
    case 'sweep': return st.sweep
    case 'breakout': return st.breakout
    case 'engulf': return st.engulf
    case 'inside': return st.inside
    case 'gap': return st.gap
    case 'has5s': return st.has5s
    case 'pathEff': return st.pathEff
    case 'retrace': return st.retrace
    case 'extremeEarly': return st.extremeEarly
    case 'upShare': return st.upShare
    case 'burst': return st.burst
    case 'sigma': return st.sigma
    case 'moveSigma': return st.moveSigma
    case 'rangeSigma': return st.rangeSigma
    case 'expUp': return args.length && num(0) >= 2 ? st.expUp2 : st.expUp1
    case 'expDn': return args.length && num(0) >= 2 ? st.expDn2 : st.expDn1
    default: throw new MslRuntimeError(`story.${name}() is not a thing - try kind, text, dir, closePos, body, upperWick, lowerWick, size, bodyAtr, sweep, breakout, engulf, inside, gap, has5s, pathEff, retrace, extremeEarly, upShare, burst, is("kind"), roc(n), rocAtr(n), accel(n), rocBody(), window(n) (a bundle: kind text dir net roc eff ...), windowText(n), windowKind(n), at(k), now() (the forming candle, omni only), moveSigma(), rangeSigma(), sigma(), expUp(1|2), expDn(1|2), windowSigma(n, ago), structure(n, ago, strength), structureText(n, ago, strength), of("renko"|"kagi"|"effort"|"ha"|"tickbars"|"ticks"|"baseline"|"footprint"), ofText(type), mtf("4h", "15m", ...)`)
  }
}

/** `story.of("renko" | "kagi" | "effort" | "ha" | "tickbars" | "ticks" | "baseline" | "footprint" [, number...] [, "5m"])` - the story of that CHART TYPE (analytics/charttypestory.ts) as a bundle: ok, kind, dir, text, and every fact by name (renko: run prevRun flips progress toReversal ...; kagi: thick structure regime legUnits ...; effort: effortRatio confirmedRatio regime ...; ha: run flatTailRun bodyShrink ...; tickbars: run speed rangeRatio ...; ticks: rate5 accel upShare60 net60 ...; baseline: deviationAtr aboveShare crossings ...; footprint: delta deltaShare pocPos cumDelta divergence ...). Optional numbers: ha window | tickbars per | baseline n then "first"/"mid" | footprint n. `story.ofText(...)` is the sentence alone. */
function storyOf(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const type = args[0]
  if (typeof type !== 'string' || !(CHART_STORY_TYPES as readonly string[]).includes(type)) throw new MslRuntimeError(`story.${name}(type): type must be one of ${CHART_STORY_TYPES.map((t) => '"' + t + '"').join(', ')}`)
  const rest = args.slice(1)
  const strs = rest.filter((a): a is string => typeof a === 'string'), nums = rest.filter((a): a is number => typeof a === 'number')
  const mode = strs.includes('mid') ? 'mid' : 'first', tf = strs.find((x) => x !== 'mid' && x !== 'first')
  let st: ChartStory
  if (type === 'ticks') {
    const t = ctx.liveTicks
    if (!t || !t.length) throw new MslRuntimeError('story.of("ticks") reads the live tick feed, which only the omni-trader wires in (use "tickbars", which falls back to candle closes)')
    const a = lastAtr(ctx)
    st = storyTicks(t, evalNowMs(ctx), a)
  } else if (type === 'tickbars') {
    const { points, dataSource } = tickbarPoints(ctx, tf)
    st = storyTickBars(points, dataSource, nums.length ? Math.round(nums[0]) : 10)
  } else {
    const cs = seriesToCandles(requireSeries(ctx, tf))
    st = type === 'renko' ? storyRenko(cs, { brickSize: cfgNumLang(ctx, 'renko.brick', undefined), atrPeriod: cfgNumLang(ctx, 'renko.atrPeriod', undefined), atrMult: cfgNumLang(ctx, 'renko.atrMult', undefined) })
      : type === 'kagi' ? storyKagi(cs)
      : type === 'effort' ? storyEffort(cs)
      : type === 'ha' ? storyHeikin(cs, { window: nums.length ? nums[0] : undefined })
      : type === 'baseline' ? storyBaseline(cs, nums.length ? nums[0] : 30, mode)
      : storyFootprint(cs, nums.length ? nums[0] : 10)
  }
  if (name === 'ofText') return st.text
  const facts: Record<string, MslValue> = {}
  for (const [k, v] of Object.entries(st.facts)) facts[k] = v
  return bundleValue({ ok: st.ok, type: st.type, kind: st.kind, dir: st.dir, text: st.text, ...facts })
}

/** `story.mtf("4h", "15m", ...)` - the multi-timeframe story (analytics/mtfstory.ts): each named HIGHER timeframe (biggest first) is read through its candle, 14-bar window, swing structure, Renko, Kagi, Baseline and Heikin Ashi equivalents, the script's own timeframe is the trigger. Returns a bundle: ok, error, direction ("call"/"put"/"none" - context and trigger agree), lean (what the bigger picture leans to), alignment ("aligned" | "wait-for-trigger" | "pullback-against-context" | "no-context"), strength (0-100 alignment strength, NOT a win probability - named strength because `.confidence` is reserved), contextScore and triggerScore (-1..1), score<tf> per frame (e.g. score4h, score15m), warnings (count), text. */
function storyMtf(args: MslValue[], ctx: EvalEnv): MslValue {
  const tfs = args.filter((a): a is string => typeof a === 'string')
  if (!tfs.length) throw new MslRuntimeError('story.mtf("4h", "15m", ...) needs at least one higher timeframe, biggest first')
  const trig = requireSeries(ctx, undefined)
  const higher = tfs.map((tf) => { const sr = ctx.seriesFor?.(tf); return { tf, candles: sr ? seriesToCandles(sr) : [] } })
  const triggerTf = trig.time && trig.time.length > 2 ? `${Math.round((trig.time[trig.time.length - 1] - trig.time[trig.time.length - 2]) / 60)}m` : 'trigger'
  const m = readMtf(triggerTf, seriesToCandles(trig), higher)
  const out: Record<string, MslValue> = { ok: m.ok, error: m.error ?? '', direction: m.direction, lean: m.lean, alignment: m.alignment, strength: m.confidence, contextScore: m.contextScore, triggerScore: m.triggerScore, warnings: m.warnings.length, text: m.text }
  for (const f of m.frames) out[`score${f.tf}`] = f.ok ? f.score : NaN
  return bundleValue(out)
}

/** `story.pm([htf])` - the CAUSE -> EFFECT predicted move (analytics/causeeffect.ts) of THIS chart, blended with the same model on a HIGHER timeframe (default "5m"; story.pm("15m") picks another, story.pm("none") turns it off).
 * Agreement strengthens the call, opposite frames give no call, the higher frame alone = wait-for-trigger. story.pmText() is the sentence. Flat bundle: ok error direction ("call"/"put"/"none", the COMBINED call) prob strength (0-100)
 * alignment (aligned | conflict | wait-for-trigger | trigger-only | no-htf | no-call) lean triggerWithHtf (the last candle moves with the higher-frame prediction) htfOk htfDir htfProb htfStrength htfValidated htfCause
 * trigDirection trigProb, then the trigger's own: moveAtr validated causeDir causeMag causeLabel volRatio fpDelta tickImb mfi adSlope ticksUsed effectDir sizeAtr psychology upperWick lowerWick roc cci coherence bucketN bucketUp trackN
 * trackHit support resistance supDist resDist atSupport atResistance retest text. */
function storyPm(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string')
  const otc = name === 'otcpm' || name === 'otcpmText' || strs.includes('otc')
  const htfTf = strs.find((a) => a !== 'otc') ?? '5m'
  if (name === 'otcpmText') name = 'pmText'
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const trig = readCauseEffect(mk(requireSeries(ctx, undefined)), ctx.liveTicks, { otc })
  let htf: ReturnType<typeof readCauseEffect> | null = null
  if (htfTf !== 'none') { try { const hs = ctx.seriesFor?.(htfTf); if (hs) htf = readCauseEffect(mk(hs), undefined, { otc }) } catch { htf = null } }
  const m = combineCeMtf(trig, htf, htfTf)
  if (name === 'pmText') return m.text
  const r = trig
  return bundleValue({ ok: m.ok, error: r.ok ? '' : (r.error ?? ''), direction: m.dir, prob: m.prob, strength: m.strength, alignment: m.alignment, lean: m.lean, triggerWithHtf: m.triggerWithHtf,
    htfOk: m.htfOk, htfDir: htf?.pm.dir ?? 'none', htfProb: htf?.pm.prob ?? 0.5, htfStrength: htf?.pm.confidence ?? 0, htfValidated: htf?.validation.validated ?? false, htfCause: htf?.cause.label ?? '',
    otc, pathEff: r.cause.pathEff ?? NaN, run: r.cause.run ?? 0, tickSpeed: r.cause.speed ?? 1, expand: r.cause.expand ?? 0, trigDirection: r.pm.dir, trigProb: r.pm.prob, moveAtr: r.pm.moveAtr, validated: r.validation.validated,
    causeDir: r.cause.dir, causeMag: r.cause.mag, causeLabel: r.cause.label, volRatio: r.cause.volRatio, fpDelta: r.cause.fpDelta, tickImb: r.cause.tickImb, mfi: r.cause.mfi, adSlope: r.cause.adSlope, ticksUsed: r.cause.ticksUsed,
    effectDir: r.effect.dir, sizeAtr: r.effect.sizeAtr, psychology: r.effect.psychology, upperWick: r.effect.upperWick, lowerWick: r.effect.lowerWick, roc: r.effect.roc, cci: r.effect.cci,
    coherence: r.validation.coherence, bucketN: r.validation.bucketN, bucketUp: r.validation.bucketUpProb, trackN: r.validation.trackN, trackHit: r.validation.trackHit,
    support: r.sr.support, resistance: r.sr.resistance, supDist: r.sr.supDist, resDist: r.sr.resDist, atSupport: r.sr.atSupport, atResistance: r.sr.atResistance, retest: r.sr.retest, text: m.text })
}

/** `story.pmm([htf])` / `story.otcpmm()` - the pm WITH MARKET STRUCTURE (analytics/pmm.ts): the same predicted move, then the swing map (HH/HL/LH/LL labels, uptrend/downtrend/expanding/contracting/mixed, BOS/CHoCH, the swings standing in price's way)
 * decides whether the structure ALLOWS it. Flat bundle: ok error direction (the pm call AFTER the structure gate, "none" when blocked) pmDirection (pm's own call) pass blocks (count) blocksText boostsText prob strength (structure-adjusted) pmProb pmStrength alignment validated
 * structure (uptrend|downtrend|expanding|contracting|mixed|unclear) sequence lastHigh lastLow (HH|LH|EH / HL|LL|EL) bos choch (up|down|none) breakAge rangePos (0 bottom..1 top of the last swing range) wallAbove wallAboveDist wallAboveLabel wallAboveTouches wallBelow wallBelowDist wallBelowLabel wallBelowTouches
 * room (ATR to the next swing in the call's direction) withStructure againstStructure atSupport atResistance text. story.pmmText() is the sentence. Weights are judgement - run /pmm_report on the pair first. */
function storyPmm(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string')
  const otc = name === 'otcpmm' || strs.includes('otc')
  const htfTf = strs.find((a) => a !== 'otc') ?? '5m'
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const candles = mk(requireSeries(ctx, undefined))
  const trig = readCauseEffect(candles, ctx.liveTicks, { otc })
  let htf: ReturnType<typeof readCauseEffect> | null = null
  if (htfTf !== 'none') { try { const hs = ctx.seriesFor?.(htfTf); if (hs) htf = readCauseEffect(mk(hs), undefined, { otc }) } catch { htf = null } }
  const m = combineCeMtf(trig, htf, htfTf)
  const r = readPmm(candles, { ok: m.ok, dir: m.dir, prob: m.prob, strength: m.strength, alignment: m.alignment })
  if (name === 'pmmText') return r.text
  const w = (x: { price: number; dist: number; label: string; touches: number } | null) => x ?? { price: NaN, dist: NaN, label: '', touches: 0 }
  const up = w(r.wallAbove), dn = w(r.wallBelow)
  return bundleValue({ ok: r.ok, error: r.ok ? '' : (r.error ?? ''), direction: r.dir, pmDirection: r.pmDir, pass: r.pass, blocks: r.blocks.length, blocksText: r.blocks.join('; '), boostsText: r.boosts.join('; '), prob: r.prob, strength: r.strength, pmProb: r.pmProb, pmStrength: r.pmStrength,
    alignment: m.alignment, validated: trig.validation.validated, structure: r.structure, sequence: r.sequence, lastHigh: r.lastHigh, lastLow: r.lastLow, bos: r.bos, choch: r.choch, breakAge: r.breakAge, rangePos: r.rangePos,
    wallAbove: up.price, wallAboveDist: up.dist, wallAboveLabel: up.label, wallAboveTouches: up.touches, wallBelow: dn.price, wallBelowDist: dn.dist, wallBelowLabel: dn.label, wallBelowTouches: dn.touches,
    room: r.room, withStructure: r.withStructure, againstStructure: r.againstStructure, atSupport: trig.sr.atSupport, atResistance: trig.sr.atResistance, text: r.text })
}

/** `story.sp([trendTf], [shockAtr], [pressureAtr], [burstSec], [atrPeriod])` - SHOCK & PRESSURE of the candle that is STILL FORMING (analytics/sp.ts). PRESSURE = the body moving slowly (a steady drift), SHOCK = the body moving suddenly (a fast
 * burst), each with its own direction. The two cases: 1 pressure up + shock up -> put | 2 pressure down + shock down -> call. A shock against the pressure, or no shock, is no call (steady pressure without a shock is story.ssp()).
 * Flat bundle: ok error direction (call|put|none) case (0|1|2) pressure shock (booleans) pressureDir shockDir (+1/-1/0) pressureAtr shockAtr (signed, in ATR of period atrPeriod, default 14) pressureEff shockAge bodyAtr progress (0..1 of the candle) trendDir points text.
 * trendTf (e.g. story.sp("5m")) is only used by story.ssp(). Reads the candle path from live ticks (omni-trader) else the 5s chart; fails closed without either. story.spText() the sentence.
 * HOW IT IS MEASURED is selectable with option strings: "shock=atr" (default, burst / ATR, thr 0.30) | "shock=z" (burst as a z-score of the pair's realised vol, thr 3) | "shock=roc" (burst as % of the open, thr 0.03); "pressure=atr" (default, slow move / ATR plus efficiency, thr 0.12) | "pressure=er" (Kaufman efficiency ratio, thr 0.5) | "pressure=reg" (R2 of a straight-line fit, thr 0.7) | "pressure=roc" (slow move as % of the open plus efficiency, thr 0.02). The numeric arguments are thresholds IN THE UNIT OF THE CHOSEN MEASURE, e.g. story.sp("shock=z", "pressure=er", 3.5, 0.6). Extra bundle fields: shockVal pressureVal (signed, in that unit) shockMode pressureMode.
 * SEVERAL measures at once: join them with + ("shock=atr+roc", "pressure=atr+reg"), ALL must pass; a measure's own threshold is an extra option string ("shock.roc=0.05", "pressure.reg=0.8"); the positional numbers apply to the FIRST measure listed.
 * HONESTY: thresholds are judgement (shock >= 0.30 ATR inside 10 s and fresh; pressure >= 0.12 ATR and steady) - replay it before trading it. */
/** `story.ssp([trendTf], [pressureAtr], [burstSec], [atrPeriod])` - SSP, the old case 5 of story.sp as its OWN model: steady pressure on the forming candle with NO shock, traded WITH THE TREND (EMA20 vs EMA50 of the chart or of trendTf). Same bundle as story.sp (case is 5 when it fires, 0 otherwise). atrPeriod (whole number 1..200, default 14) sets the ATR the thresholds are measured in; numbers are positional, so pass the earlier ones to reach it, e.g. story.ssp("5m", 0.12, 10, 5). story.sspText() the sentence. Takes the same option strings as story.sp (shock=, pressure=; only the pressure one matters for SSP, a shock cancels it). Needs the same live ticks / 5s chart as story.sp. */
/** `story.ssp([trendTf], [pressureAtr], [burstSec], [atrPeriod])` - SSP, the old case 5 of story.sp as its OWN model: steady pressure on the forming candle with NO shock, traded WITH THE TREND (EMA20 vs EMA50 of the chart or of trendTf). Same bundle as story.sp (case is 5 when it fires, 0 otherwise). atrPeriod (whole number 1..200, default 14) sets the ATR the thresholds are measured in; numbers are positional, so pass the earlier ones to reach it, e.g. story.ssp("5m", 0.12, 10, 5). story.sspText() the sentence. Needs the same live ticks / 5s chart as story.sp. */
function storySp(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const allStrs = args.filter((a): a is string => typeof a === 'string')
  // option strings "shock=atr|z|roc" and "pressure=atr|er|reg|roc" pick how the shock / the pressure is MEASURED; every other string is the trend timeframe
  const optStrs = allStrs.filter((a) => /^[\w.]+=/.test(a))
  const strs = allStrs.filter((a) => !/^[\w.]+=/.test(a))
  // "shock=atr+roc" / "pressure=atr+reg" use SEVERAL measures at once (ALL must pass); "shock.roc=0.05" / "pressure.reg=0.8" set one measure's own threshold
  let shockModes: ShockMode[] = ['atr'], pressureModes: PressureMode[] = ['atr']
  const shockThrs: Partial<Record<ShockMode, number>> = {}, pressureThrs: Partial<Record<PressureMode, number>> = {}
  const SHOCK_OK = ['atr', 'z', 'roc'], PRESS_OK = ['atr', 'er', 'reg', 'roc']
  for (const o of optStrs) {
    const eq = o.indexOf('='), k = o.slice(0, eq), v = o.slice(eq + 1)
    const bad = () => new MslRuntimeError(`story.sp()/ssp(): unknown option "${o}" - use shock=atr|z|roc and pressure=atr|er|reg|roc (join several with +, e.g. shock=atr+roc), and shock.<measure>=<number> / pressure.<measure>=<number> for one measure's threshold`)
    const dot = k.indexOf('.')
    if (dot > 0) {
      const side = k.slice(0, dot), m = k.slice(dot + 1), num = Number(v)
      if (!Number.isFinite(num) || num < 0) throw bad()
      if (side === 'shock' && SHOCK_OK.includes(m)) shockThrs[m as ShockMode] = num
      else if (side === 'pressure' && PRESS_OK.includes(m)) pressureThrs[m as PressureMode] = num
      else throw bad()
    } else if (k === 'shock' || k === 'pressure') {
      const list = v.split('+').map((x) => x.trim()).filter(Boolean)
      if (!list.length || list.some((x) => !(k === 'shock' ? SHOCK_OK : PRESS_OK).includes(x))) throw bad()
      if (k === 'shock') shockModes = list as ShockMode[]; else pressureModes = list as PressureMode[]
    } else throw bad()
  }
  const shockMode: ShockMode = shockModes[0], pressureMode: PressureMode = pressureModes[0]
  const nums = args.filter((a): a is number => typeof a === 'number')
  const s = requireSeries(ctx, undefined)
  const span = barSpacingSec(s)
  const nowSec = evalNowMs(ctx) / 1000
  const openSec = Math.floor(nowSec / span) * span
  const isSsp = name === 'ssp' || name === 'sspText'
  // optional trailing ATR period: story.sp([trendTf], [shockAtr], [pressureAtr], [burstSec], [atrPeriod]) / story.ssp([trendTf], [pressureAtr], [burstSec], [atrPeriod]); default 14
  const periodArg = nums[isSsp ? 2 : 3]
  const atrPeriod = periodArg === undefined ? 14 : Math.round(periodArg)
  if (!Number.isFinite(atrPeriod) || atrPeriod < 1 || atrPeriod > 200) throw new MslRuntimeError(`story.${isSsp ? 'ssp' : 'sp'}() ATR period must be a whole number from 1 to 200 (default 14)`)
  const a14 = atrInd(s.high, s.low, s.close, atrPeriod)
  const atrv = a14[a14.length - 1]
  // realised volatility per second from the closed bars (stdev of close-to-close change over the last max(20, atrPeriod) bars), for shock=z
  let sigmaSec = NaN
  {
    const n = Math.min(s.close.length - 1, Math.max(20, atrPeriod))
    if (n >= 5) {
      const d: number[] = []
      for (let k = s.close.length - n; k < s.close.length; k++) d.push(s.close[k] - s.close[k - 1])
      const m = d.reduce((a, b) => a + b, 0) / d.length
      sigmaSec = Math.sqrt(d.reduce((a, b) => a + (b - m) * (b - m), 0) / (d.length - 1)) / Math.sqrt(span)
    }
  }
  const pts: SpPoint[] = []
  let open = NaN
  const ticks = ctx.liveTicks
  if (ticks && ticks.length) {
    for (const t of ticks) { const ts = t.ts / 1000; if (ts >= openSec && ts <= nowSec + 1) pts.push({ t: ts, p: t.price }) }
    if (pts.length >= 4) open = ctx.liveBar && Number.isFinite(ctx.liveBar.o) ? ctx.liveBar.o : pts[0].p
  }
  if (!Number.isFinite(open)) {
    pts.length = 0
    let five: MslSeriesCtx | undefined
    try { five = ctx.seriesFor?.('5s') } catch { five = undefined }
    if (!five || !five.time || !five.time.length) throw new MslRuntimeError('story.sp() reads the path of the forming candle, which needs live ticks (omni-trader) or a 5s chart - neither is available here')
    for (let i = 0; i < five.time.length; i++) { if (five.time[i] >= openSec - 1e-6 && five.time[i] <= nowSec + 1e-6) { if (!Number.isFinite(open)) open = five.open[i]; pts.push({ t: five.time[i] + 5, p: five.close[i] }) } }
  }
  const trendSeries = strs[0] ? requireSeries(ctx, strs[0]) : s
  const e20 = emaInd(trendSeries.close, 20), e50 = emaInd(trendSeries.close, 50)
  const tc = trendSeries.close[trendSeries.close.length - 1], a = e20[e20.length - 1], b = e50[e50.length - 1]
  const trend = Number.isFinite(a) && Number.isFinite(b) ? (a > b && tc > b ? 1 : a < b && tc < b ? -1 : 0) : 0
  const optsIn = isSsp
    ? { open, openSec, nowSec, tfSec: span, atr: atrv, trend, shockMode, pressureMode, shockModes, pressureModes, shockThrs, pressureThrs, sigmaSec, ...(nums[0] !== undefined ? { pressureThr: nums[0] } : {}), ...(nums[1] !== undefined ? { burstSec: nums[1] } : {}) }
    : { open, openSec, nowSec, tfSec: span, atr: atrv, trend, shockMode, pressureMode, shockModes, pressureModes, shockThrs, pressureThrs, sigmaSec, ...(nums[0] !== undefined ? { shockThr: nums[0] } : {}), ...(nums[1] !== undefined ? { pressureThr: nums[1] } : {}), ...(nums[2] !== undefined ? { burstSec: nums[2] } : {}) }
  const r = (isSsp ? readSsp : readSp)(pts, optsIn)
  if (name === 'spText' || name === 'sspText') return r.text
  return bundleValue({ ok: r.ok, error: r.ok ? '' : (r.error ?? ''), direction: r.direction, case: r.caseNo, pressure: r.pressure, shock: r.shock, shockVal: r.shockVal, pressureVal: r.pressureVal, shockMode: r.shockMode, pressureMode: r.pressureMode, shockModes: r.shockModes ?? r.shockMode, pressureModes: r.pressureModes ?? r.pressureMode, pressureDir: r.pressureDir, shockDir: r.shockDir, pressureAtr: r.pressureAtr, shockAtr: r.shockAtr,
    pressureEff: r.pressureEff, shockAge: Number.isFinite(r.shockAge) ? r.shockAge : -1, bodyAtr: r.bodyAtr, progress: Math.min(1, r.progress), trendDir: r.trendDir, points: r.points, text: r.text })
}

/** `story.ha(["color"|"predict"|"both"], ["otc"])` - the HEIKIN ASHI PREDICTOR (analytics/hapredict.ts), built to FILTER the pm. Flat bundle: ok error color ("bull"/"bear") sign streak strength (strong|normal|weak) bodyRatio flipped state
 * predDirection ("call"/"put"/"none") pUp edge keepProb relation (continuation|reversal) n validated trackN trackHit allowCall allowPut (for the chosen mode, default "color": HA agrees and is not a doji; "predict": the learned odds lean that way;
 * "both") text. `story.haFilter(dir, [mode], [otc])` -> pass stance (with|against|neutral) reason for ONE direction, so `let p = story.pm()` then `call when p.direction == "call" and story.haFilter("call").pass`.
 * story.haText() the sentence. HA lags and reads the same candles as pm: run /ha_filter_report to see whether it separates pm's good calls from bad on THIS pair before relying on it. */
function storyHa(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string')
  const modeArg = strs.find((a) => a === 'color' || a === 'predict' || a === 'both') as 'color' | 'predict' | 'both' | undefined
  const dirArg = strs.find((a) => a === 'call' || a === 'put')
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const r = readHa(mk(requireSeries(ctx, undefined)), { otc: strs.includes('otc') })
  if (name === 'haText') return r.text
  const mode = modeArg ?? 'color'
  if (name === 'haFilter') { const f = haFilter(r, dirArg ?? '', mode); return bundleValue({ ok: r.ok, pass: f.pass, stance: f.stance, reason: f.reason }) }
  if (!r.ok) return bundleValue({ ok: false, error: r.error ?? 'ha unavailable', predDirection: 'none', allowCall: false, allowPut: false })
  return bundleValue({ ok: true, color: r.ha.color, sign: r.ha.sign, streak: r.ha.streak, strength: r.ha.strength, bodyRatio: r.ha.bodyRatio, flipped: r.ha.flipped, state: r.ha.state,
    predDirection: r.pred.dir, pUp: r.pred.pUp, edge: r.pred.edge, keepProb: r.pred.keepProb, relation: r.pred.relation, n: r.pred.n, validated: r.pred.validated, trackN: r.pred.trackN, trackHit: Number.isFinite(r.pred.trackHit) ? r.pred.trackHit : 0,
    allowCall: r.allow[mode].call, allowPut: r.allow[mode].put, text: r.text })
}

/** `story.cfd([htf], [minRR])` - the pm model as a CFD trade PLAN (analytics/cfdplan.ts): direction plus entry, stop, target, rr, ev, probability. Flat bundle: ok error direction entry stop target
 * riskDist rewardDist riskAtr rewardAtr rr prob strength ev atr stopKind targetKind alignment. Use: `call when c.direction == "call" and c.rr >= 1.5` then `pos.stop = c.stop` `pos.target = c.target`. story.cfdText() is the sentence. */
function storyCfd(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string')
  const otc = name === 'otccfd' || strs.includes('otc')
  const htfTf = strs.find((a) => a !== 'otc') ?? '5m'
  const nums = args.filter((a): a is number => typeof a === 'number')
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  let htfC: ReturnType<typeof mk> | null = null
  if (htfTf !== 'none') { try { const hs = ctx.seriesFor?.(htfTf); if (hs) htfC = mk(hs) } catch { htfC = null } }
  const p = readCfdPlan(mk(requireSeries(ctx, undefined)), ctx.liveTicks, htfC, { htfTf, otc, ...(nums[0] !== undefined ? { minRR: nums[0] } : {}) })
  if (name === 'cfdText') return p.text
  return bundleValue({ ok: p.ok, error: p.ok ? '' : (p.error ?? ''), direction: p.direction, entry: p.entry, stop: p.stop, target: p.target, riskDist: p.riskDist, rewardDist: p.rewardDist, riskAtr: p.riskAtr, rewardAtr: p.rewardAtr, rr: p.rr, prob: p.prob, strength: p.strength, ev: p.ev, atr: p.atr, stopKind: p.stopKind, targetKind: p.targetKind, alignment: p.alignment })
}

/** `story.nm([horizon], ["otc"])` - NEXT MOVE (analytics/nextmove.ts): price's own map (yesterday/today levels, gap, range position, session + last session), the causes (zones, linear regression, bull/bear structure,
 * exhaustion), a ledger of how those levels were treated before, and the outcome of the closest historical fingerprints: next candle, next `horizon` candles (default 5) and the chance of reaching the level above
 * before the level below. Flat bundle: ok error direction prob(P up next candle) horizonProb moveAtr strength validated trackN trackHit neighbors pool pUpFirst pDownFirst pNeither upLevel upDist downLevel downDist
 * structure bias regSlope regR2 regZ exhaustion lastLegAtr atSupport atResistance rangePos gapAtr session sessionMove lastSession lastSessionMove lastSessionEnd prevHigh prevLow prevClose dayOpen dayHigh dayLow
 * dayHighHold dayHighN dayLowHold dayLowN supHold supN resHold resN, plus pmAlignment/combDirection/combProb/combStrength (nm blended with story.pm's cause->effect read). story.nmText() the sentence.
 * story.otcnm() = OTC mode (stricter validation). */
function storyNm(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string')
  const otc = name === 'otcnm' || strs.includes('otc')
  const hz = args.find((a): a is number => typeof a === 'number')
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const cs = mk(requireSeries(ctx, undefined))
  const r = readNextMove(cs, { otc, ...(hz !== undefined ? { horizon: hz } : {}) })
  if (name === 'nmText') return r.text
  let pm: ReturnType<typeof readCauseEffect> | null = null
  try { pm = readCauseEffect(cs, ctx.liveTicks, { otc }) } catch { pm = null }
  const cb = combineNmPm(r, pm && pm.ok ? pm : null)
  return bundleValue({ ok: r.ok, error: r.ok ? '' : (r.error ?? ''), direction: r.nm.dir, blocksText: r.nm.blocks.join('; '), fireable: r.nm.dir !== 'none' && r.nm.validated && r.nm.confidence >= 30, prob: r.nm.prob, horizonProb: r.nm.horizonProb, moveAtr: r.nm.moveAtr, strength: r.nm.confidence, validated: r.nm.validated,
    trackN: r.validation.trackN, trackHit: r.validation.trackHit, neighbors: r.validation.neighbors, pool: r.validation.pool, pUpFirst: r.reach.pUpFirst, pDownFirst: r.reach.pDownFirst, pNeither: r.reach.pNeither,
    upLevel: r.reach.upLevel, upDist: r.reach.upDist, downLevel: r.reach.downLevel, downDist: r.reach.downDist, structure: r.causes.structure, bias: r.causes.bias, regSlope: r.causes.regSlope, regR2: r.causes.regR2,
    regZ: r.causes.regZ, exhaustion: r.causes.exhaustion, lastLegAtr: r.causes.lastLegAtr, atSupport: r.causes.atSupport, atResistance: r.causes.atResistance, rangePos: r.map.rangePos, gapAtr: r.map.gapAtr,
    session: r.map.session, sessionMove: r.map.sessionMoveAtr, lastSession: r.map.lastSession, lastSessionMove: r.map.lastSessionMoveAtr, lastSessionEnd: r.map.lastSessionEndAtr, prevHigh: r.map.prevHigh, prevLow: r.map.prevLow,
    prevClose: r.map.prevClose, dayOpen: r.map.dayOpen, dayHigh: r.map.dayHigh, dayLow: r.map.dayLow, dayHighHold: r.ledger.dayHighHold, dayHighN: r.ledger.dayHighN, dayLowHold: r.ledger.dayLowHold, dayLowN: r.ledger.dayLowN,
    supHold: r.ledger.supHold, supN: r.ledger.supN, resHold: r.ledger.resHold, resN: r.ledger.resN, pmAlignment: cb.alignment, combDirection: cb.dir, combProb: cb.prob, combStrength: cb.strength })
}

/** `story.weather()` - the market's character from price alone (analytics/weather.ts): regime (dead|squeeze|expansion|trend-up|trend-down|range|mixed), er (efficiency 0..1), chop, volRank, bwRank, atrRatio,
 * favours ("follow"|"fade"|"neither" - what has paid in this regime on THIS pair), momentumHit, momentumN, tradeable. story.weatherText() the sentence.
 * `story.editor([htf], ["otc"])` - ONE verdict (analytics/editor.ts) from pm + nm + the weather: direction prob strength agreement (aligned|conflict|nm-only|pm-only|no-call) regime tradeNow
 * invalidation (price that proves the call wrong) invalidationProb, plus pmDir/pmStrength/nmDir/nmStrength/nmValidated/pmValidated. story.editorText() the sentence. */
function storyEditor(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string')
  const otc = strs.includes('otc')
  const htfTf = strs.find((a) => a !== 'otc') ?? '5m'
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const cs = mk(requireSeries(ctx, undefined))
  if (name === 'weather' || name === 'weatherText') {
    const w = readWeather(cs)
    if (name === 'weatherText') return w.text
    return bundleValue({ ok: w.ok, error: w.ok ? '' : (w.error ?? ''), regime: w.regime, er: w.er, chop: w.chop, volRank: w.volRank, bwRank: w.bwRank, atrRatio: w.atrRatio, favours: w.favours, momentumHit: w.momentumHit, momentumN: w.momentumN, tradeable: w.tradeable })
  }
  let htfC: ReturnType<typeof mk> | null = null
  if (htfTf !== 'none') { try { const hs = ctx.seriesFor?.(htfTf); if (hs) htfC = mk(hs) } catch { htfC = null } }
  const e = readEditor(cs, ctx.liveTicks, htfC, { htfTf, otc })
  if (name === 'editorText') return e.text
  return bundleValue({ ok: e.ok, error: e.ok ? '' : (e.error ?? ''), direction: e.dir, prob: e.prob, strength: e.strength, agreement: e.agreement, regime: e.regime, tradeNow: e.tradeNow, invalidation: e.invalidation, invalidationProb: e.invalidationProb,
    pmDir: e.pm.dir, pmStrength: e.pm.strength, pmValidated: e.pm.trigger.validation.validated, nmDir: e.nm.nm.dir, nmStrength: e.nm.nm.confidence, nmValidated: e.nm.nm.validated, favours: e.wx.favours, tradeable: e.wx.tradeable })
}

/** `dao.<lens>([horizon], ["otc"])` - the market read as a way that unfolds (analytics/dao.ts), nine lenses, 150+ bars, candle-derived: yinyang (yang/yin activity, push, dominance, transfer), cause (pm + breakout odds),
 * life (stage birth|growth|mature|correcting|dying|dead, age, maturity, vitality, retrace), time (z5 z15 z45 z135 alignment scaleDir hourBias hourVol cyclePos), space (zone discount|equilibrium|premium, levels),
 * momentum (state surging|steady|stalling|fading|idle, genuine, accel, persistence, progress), wuwei (act, dir, favour, waitCount, waitText), fate (cone, touchUpRW/touchUpEmp, vr5, vr10, character, drift),
 * phase (phase stillness|movement|expansion|excess|transformation, next, stretch), lean (dir, vote). dao.text() = the nine sentences; dao.all() = a flat bundle of the headline of every lens
 * (act, dir, favour, phase, stage, momentum, zone, character, ...). Wu wei is the point: `call when d.act and d.dir == "call"` - most bars should say WAIT. Walk-forward untested: run /dao_research first. */
function daoMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string'), hz = args.find((a): a is number => typeof a === 'number')
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const r = readDao(mk(requireSeries(ctx, undefined)), ctx.liveTicks, { otc: strs.includes('otc'), ...(hz !== undefined ? { horizon: hz } : {}) })
  if (name === 'text') return r.text
  if (!r.ok) return bundleValue({ ok: false, error: r.error ?? 'dao unavailable', act: false, dir: 'none' })
  const flat = (o: object, pre = ''): Record<string, MslValue> => { const out: Record<string, MslValue> = {}; for (const [k, v] of Object.entries(o)) if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out[pre ? pre + k[0].toUpperCase() + k.slice(1) : k] = v as MslValue; return out }
  switch (name) {
    case 'yinyang': return bundleValue({ ok: true, ...flat(r.yinyang) })
    case 'cause': return bundleValue({ ok: true, ...flat(r.cause) })
    case 'life': return bundleValue({ ok: true, ...flat(r.life) })
    case 'time': return bundleValue({ ok: true, ...flat(r.time) })
    case 'space': return bundleValue({ ok: true, ...flat(r.space) })
    case 'momentum': return bundleValue({ ok: true, ...flat(r.momentum) })
    case 'fate': return bundleValue({ ok: true, ...flat(r.fate) })
    case 'phase': return bundleValue({ ok: true, ...flat(r.phase) })
    case 'lean': return bundleValue({ ok: true, ...flat(r.lean) })
    case 'wuwei': return bundleValue({ ok: true, act: r.wuwei.act, dir: r.wuwei.dir, favour: r.wuwei.favour, waitCount: r.wuwei.wait.length, waitText: r.wuwei.wait.join('; '), whyText: r.wuwei.why.join('; ') })
    case 'all': return bundleValue({ ok: true, act: r.wuwei.act, dir: r.wuwei.dir, favour: r.wuwei.favour, waitCount: r.wuwei.wait.length, waitText: r.wuwei.wait.join('; '), leanDir: r.lean.dir, leanVote: r.lean.vote, phase: r.phase.phase, nextPhase: r.phase.next, stretch: r.phase.stretch,
      stage: r.life.stage, maturity: r.life.maturity, vitality: r.life.vitality, momentum: r.momentum.state, genuine: r.momentum.genuine, zone: r.space.zone, rangePos: r.space.rangePos, yang: r.yinyang.yang, push: r.yinyang.push, dominance: r.yinyang.dominance, transfer: r.yinyang.transfer,
      alignment: r.time.alignment, scaleDir: r.time.scaleDir, compressed: r.cause.compressed, breakoutP: r.cause.breakoutP, character: r.fate.character, vr5: r.fate.vr5, drift: r.fate.drift, driftT: r.fate.driftT })
    default: throw new MslRuntimeError(`unknown dao lens "dao.${name}(...)" - use yinyang/cause/life/time/space/momentum/wuwei/fate/phase/lean/all/text`)
  }
}

/** `trading.plan(["otc"])` - the TRADING PLAN (analytics/tradingplan.ts). NOT a strategy: it builds the conditions a strategy trades in, so the strategy only adds its trigger. Finds a trend that has NOT gone too far, maps
 * every support / resistance, marks where a trade of each side should be avoided, and says when the conditions are favourable: `let tp = trading.plan()` then `call when tp.allowCall and <your trigger>` (pm, a Heikin Ashi
 * filter, a pattern ...), `pos.stop = tp.stop`, `pos.target = tp.target`. Needs 220+ closed bars. Flat bundle: ok error side (call|put|none = the side whose conditions are favourable) ready quality (0-100) allowCall allowPut
 * stop target rr entryLow entryHigh atEntry blocks reasons trend (up|down|none) trendStrength stage (early|developing|mature|extended|pullback|broken) fresh tooFar age moveAtr maturity (percentile vs this pair's past trends)
 * retrace stretch structure support1..3 / resistance1..3 (+Strength +Dist in ATR) nearSupport nearResistance supDist resDist avoidNow avoidReason avoidCallNow avoidPutNow avoidCount text.
 * `trading.setup()` just the setup fields, `trading.levels()` the level ladder, `trading.avoid()` the avoid flags, `trading.hours()` the clock (hour, minute, secsToNextHour - the hour verticals are drawn on the chart), `trading.text()` the sentences.
 * No news calendar: a scheduled release is NOT an avoid zone. The setup scan (/plan_scan, Omni / Meta pool mode "setups") runs this over every open pair. Run /plan_research on the pair before trusting it. */
function tradingMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string')
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const candles = mk(requireSeries(ctx, undefined))
  if (name === 'hours') { const tm = candles.length ? candles[candles.length - 1].time : 0; return bundleValue({ ok: candles.length > 0, hour: Math.floor((tm % 86400) / 3600), minute: Math.floor((tm % 3600) / 60), secsToNextHour: 3600 - (tm % 3600) }) }
  const r = readPlan(candles, { otc: strs.includes('otc') })
  if (name === 'text') return r.text
  if (!r.ok) return bundleValue({ ok: false, error: r.error ?? 'plan unavailable', side: 'none', ready: false, quality: 0, trend: 'none', allowCall: false, allowPut: false, avoidNow: false })
  const sup = r.levels.filter((l) => l.side === 'support').sort((x, y) => y.price - x.price), res = r.levels.filter((l) => l.side === 'resistance').sort((x, y) => x.price - y.price)
  const lv: Record<string, MslValue> = {}
  for (let i = 0; i < 3; i++) { const a = sup[i], b = res[i]; lv[`support${i + 1}`] = a?.price ?? NaN; lv[`support${i + 1}Strength`] = a?.strength ?? 0; lv[`support${i + 1}Dist`] = a?.distAtr ?? NaN; lv[`resistance${i + 1}`] = b?.price ?? NaN; lv[`resistance${i + 1}Strength`] = b?.strength ?? 0; lv[`resistance${i + 1}Dist`] = b?.distAtr ?? NaN }
  const act = r.avoid.filter((z) => z.active), v = r.setup, tr = r.trend
  const avoidFlags = { avoidNow: act.length > 0, avoidReason: act.map((z) => z.reason).join('; '), avoidCount: r.avoid.length, avoidCallNow: act.some((z) => z.side === 'call' || z.side === 'both'), avoidPutNow: act.some((z) => z.side === 'put' || z.side === 'both') }
  const setupFlags = { side: v.side, ready: v.ready, quality: v.quality, allowCall: v.allowCall, allowPut: v.allowPut, stop: v.stop, target: v.target, rr: v.rr, entryLow: v.entryLow, entryHigh: v.entryHigh, atEntry: v.atEntry, blocks: v.blocks.join('; '), reasons: v.reasons.join('; ') }
  if (name === 'levels') return bundleValue({ ok: true, ...lv, supports: sup.length, resistances: res.length })
  if (name === 'avoid') return bundleValue({ ok: true, ...avoidFlags, text: act.map((z) => z.reason).join('; ') })
  if (name === 'setup') return bundleValue({ ok: true, ...setupFlags })
  if (name !== 'plan') throw new MslRuntimeError(`unknown trading part "trading.${name}(...)" - use plan/setup/levels/avoid/hours/text`)
  return bundleValue({ ok: true, ...setupFlags, trend: tr.dir, trendStrength: tr.strength, stage: tr.stage, fresh: tr.fresh, tooFar: tr.tooFar, age: tr.age, moveAtr: tr.moveAtr, maturity: tr.maturity, retrace: tr.retrace, stretch: tr.stretch, structure: tr.structure, ...lv,
    nearSupport: sup[0]?.price ?? NaN, nearResistance: res[0]?.price ?? NaN, supDist: sup[0]?.distAtr ?? NaN, resDist: res[0]?.distAtr ?? NaN, ...avoidFlags, text: r.text })
}

/** `chess.<part>([horizon], ["otc"])` - the market as a chessboard (analytics/chess.ts), 150+ bars: pieces (queen, pawnPush, knight, bishop, rook, kingLong, kingShort), position (eval -1..+1, control, mobBuy, mobSell, rank, tempo),
 * tactic (count, first tactic name/dir/stage/level, hitRate, hitN, baseRate, text), mate (mated, stage, mate), think (best call|put|wait, bestEv in R, callEv, putEv, evidence, line), best (the verdict: dir, strength, act),
 * all (flat headline), text (the sentences). A "mate" is a statistically favourable setup, never a guarantee. Run /chess_research first. */
function chessMethod(name: string, args: MslValue[], ctx: EvalEnv): MslValue {
  const strs = args.filter((a): a is string => typeof a === 'string'), hz = args.find((a): a is number => typeof a === 'number')
  const mk = (s: MslSeriesCtx) => { const t = s.time ?? []; return seriesToCandles(s).map((c, i) => ({ ...c, time: t[i] ?? i })) }
  const r = readChess(mk(requireSeries(ctx, undefined)), { otc: strs.includes('otc'), ...(hz !== undefined ? { horizon: hz } : {}) })
  if (name === 'text') return r.text
  if (!r.ok) return bundleValue({ ok: false, error: r.error ?? 'chess unavailable', act: false, dir: 'none', best: 'wait' })
  const t0 = r.tactics[0]
  switch (name) {
    case 'pieces': return bundleValue({ ok: true, ...r.pieces })
    case 'position': return bundleValue({ ok: true, ...r.position })
    case 'tactic': return bundleValue({ ok: true, count: r.tactics.length, name: t0?.name ?? 'none', dir: t0?.dir ?? 'none', stage: t0?.stage ?? 'none', level: t0?.level ?? 0, hitRate: t0 && Number.isFinite(t0.hitRate) ? t0.hitRate : 0, hitN: t0?.hitN ?? 0, baseRate: t0?.baseRate ?? 0.5, text: r.tactics.map((x) => x.note).join('; ') })
    case 'mate': return bundleValue({ ok: true, ...r.mate })
    case 'think': return bundleValue({ ok: true, ...r.think })
    case 'best': return bundleValue({ ok: true, dir: r.verdict.dir, strength: r.verdict.strength, act: r.verdict.dir !== 'none', reasons: r.verdict.reasons.join('; '), blocks: r.verdict.blocks.join('; ') })
    case 'all': return bundleValue({ ok: true, act: r.verdict.dir !== 'none', dir: r.verdict.dir, strength: r.verdict.strength, queen: r.pieces.queen, eval: r.position.eval, control: r.position.control, mobBuy: r.position.mobBuy, mobSell: r.position.mobSell,
      tactics: r.tactics.length, tactic: t0?.name ?? 'none', tacticDir: t0?.dir ?? 'none', tacticStage: t0?.stage ?? 'none', mated: r.mate.mated, mate: r.mate.mate, best: r.think.best, bestEv: r.think.bestEv, callEv: r.think.callEv, putEv: r.think.putEv, evidence: r.think.evidence, blocks: r.verdict.blocks.join('; ') })
    default: throw new MslRuntimeError(`unknown chess part "chess.${name}(...)" - use pieces/position/tactic/mate/think/best/all/text`)
  }
}

function lastAtr(ctx: EvalEnv): number {
  const sr = ctx.series
  if (!sr || sr.close.length < 20) return NaN
  const a = atrInd(sr.high, sr.low, sr.close, 14)
  return a[a.length - 1]
}

function callUserFn(fn: MslFn, args: MslValue[], ctx: EvalEnv, rs: RunState | null = null): MslValue {
  if (args.length !== fn.params.length) throw new MslRuntimeError(`${fn.name}(${fn.params.join(', ')}) takes ${fn.params.length} argument(s), got ${args.length}`)
  if ((ctx.fnDepth ?? 0) >= MSL_MAX_FN_DEPTH) throw new MslRuntimeError(`fn calls nested more than ${MSL_MAX_FN_DEPTH} deep (runaway recursion in "${fn.name}"?)`)
  const outerFrame = ctx.arrFrame, outerEff = ctx.effFrame
  const frame = new WeakSet<object>()
  const local: Record<string, MslValue> = Object.create(ctx.globalEnv ?? null)
  ctx.fnDepth = (ctx.fnDepth ?? 0) + 1
  ctx.arrFrame = frame
  ctx.effFrame = rs !== null
  try {
    fn.params.forEach((pn, i) => {
      const v = args[i]
      if (isArrayValue(v) || isMapValue(v)) {
        // called as a statement: arrays/maps are passed BY REFERENCE (the fn may change them); in an expression they are copied
        if (rs) { frame.add(v); local[pn] = v } else { const c = deepCopy(v, ctx); local[pn] = c }
      } else local[pn] = v
    })
    const flow = execBlock(fn.body, local, ctx, rs)
    return flow && flow.k === 'return' ? flow.v : 0
  } finally {
    ctx.fnDepth = (ctx.fnDepth ?? 1) - 1
    ctx.arrFrame = outerFrame
    ctx.effFrame = outerEff
  }
}

function tick(ctx: EvalEnv): void {
  const o = ctx.ops
  if (o && ++o.n > MSL_MAX_OPS) throw new MslRuntimeError(`script exceeded ${MSL_MAX_OPS} steps - check for a loop that never ends`)
}

function execBlock(stmts: Stmt[], env: Record<string, MslValue>, ctx: EvalEnv, rs: RunState | null): Flow {
  const need = (what: string): RunState => { if (!rs) throw new MslRuntimeError(`${what} inside an fn only works when the fn is called as a statement on its own line (e.g. check(x)), not inside an expression`); return rs }
  for (const stmt of stmts) {
    tick(ctx)
    try {
    switch (stmt.kind) {
      case 'if': {
        let matched = false
        for (const b of stmt.branches) {
          const v = truthy(evalExpr(b.cond, env, ctx))
          if (rs) rs.trace.push(`if ${explainExpr(b.cond, env, ctx).text} -> ${v}`)
          if (v) {
            matched = true
            const f = execBlock(b.body, env, ctx, rs)
            if (f) return f
            break
          }
        }
        if (!matched && stmt.elseBody) {
          if (rs) rs.trace.push('else')
          const f = execBlock(stmt.elseBody, env, ctx, rs)
          if (f) return f
        }
        break
      }
      case 'let':
        env[stmt.name] = evalExpr(stmt.expr, env, ctx)
        break
      case 'input': {
        const d = stmt.decl
        const ov = ctx.inputs && Object.prototype.hasOwnProperty.call(ctx.inputs, d.name) ? sanitizeInputOverrides([d], { [d.name]: ctx.inputs[d.name] }) : null
        const edited = ov && d.name in ov.values
        env[d.name] = edited ? ov!.values[d.name] : d.def
        if (rs) rs.trace.push(edited ? `input ${d.name} = ${String(ov!.values[d.name])} (edited, script default ${String(d.def)})` : ov && ov.dropped.length ? `input ${d.name} = ${String(d.def)} (override ignored: ${ov.dropped[0]})` : `input ${d.name} = ${String(d.def)}`)
        break
      }
      case 'var': {
        if (ctx.fnDepth && !canEffect(ctx)) throw new MslRuntimeError(`"var ${stmt.name}" inside an fn only works when the fn is called as a statement on its own line`)
        const home = ctx.fnDepth ? ctx.globalEnv! : env
        const prev = ctx.varRec?.committed.get(stmt.name)
        home[stmt.name] = prev !== undefined ? fromPV(clonePV(prev)) : evalExpr(stmt.expr, env, ctx)
        if (prev === undefined) toPV(home[stmt.name], stmt.name) // validate the initial value is persistable
        ctx.persist!.add(stmt.name)
        break
      }
      case 'assign': {
        let target = env
        if (!Object.prototype.hasOwnProperty.call(env, stmt.name)) {
          if (ctx.fnDepth && canEffect(ctx) && ctx.globalEnv && Object.prototype.hasOwnProperty.call(ctx.globalEnv, stmt.name)) target = ctx.globalEnv
          else throw new MslRuntimeError(`"${stmt.name}" is not declared here - declare it first with "let ${stmt.name} = ..." or "var ${stmt.name} = ..."${ctx.fnDepth ? ' (inside an fn used in an expression only its own variables can change; call the fn as a statement to change outer ones)' : ''}`)
        }
        const v = evalExpr(stmt.expr, env, ctx)
        if (ctx.persist?.has(stmt.name)) toPV(v, stmt.name)
        target[stmt.name] = v
        break
      }
      case 'setfield': {
        const m = env[stmt.name]
        if (!isMapValue(m)) throw new MslRuntimeError(`"${stmt.name}.${stmt.field} = ..." needs "${stmt.name}" to be a map (declare it with let ${stmt.name} = { ${stmt.field}: 0 })`)
        mutable(ctx, m, `${stmt.name}.${stmt.field} =`)
        if (!(stmt.field in m.fields) && Object.keys(m.fields).length >= MSL_MAX_KEYS) throw new MslRuntimeError(`maps are limited to ${MSL_MAX_KEYS} keys`)
        m.fields[stmt.field] = evalExpr(stmt.expr, env, ctx)
        break
      }
      case 'setidx': {
        const a = env[stmt.name]
        if (isMapValue(a)) {
          mutable(ctx, a, `${stmt.name}[...] =`)
          const k = evalExpr(stmt.idx, env, ctx)
          if (typeof k !== 'string') throw new MslRuntimeError('a map is indexed with text, e.g. m["key"] = 1')
          a.fields[k] = evalExpr(stmt.expr, env, ctx)
          break
        }
        if (!isArrayValue(a)) throw new MslRuntimeError(`"${stmt.name}[...] = ..." needs "${stmt.name}" to be an array or a map`)
        mutable(ctx, a, `${stmt.name}[...] =`)
        const i0 = Math.trunc(asNum(evalExpr(stmt.idx, env, ctx)))
        const i = i0 < 0 ? a.items.length + i0 : i0
        if (!(i >= 0 && i < a.items.length)) throw new MslRuntimeError(`${stmt.name}[${i0}] = ...: out of range - the array has ${a.items.length} item(s); use .push() to add one`)
        a.items[i] = plainItem(evalExpr(stmt.expr, env, ctx), `${stmt.name}[...] =`)
        break
      }
      case 'for': {
        const from = asNum(evalExpr(stmt.from, env, ctx))
        const to = asNum(evalExpr(stmt.to, env, ctx))
        const step = stmt.step ? asNum(evalExpr(stmt.step, env, ctx)) : 1
        if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(step) || step === 0) throw new MslRuntimeError(`for ${stmt.name}: from/to/step must be finite numbers and step cannot be 0 (line ${stmt.line})`)
        let guard = 0
        for (let i = from; step > 0 ? i <= to : i >= to; i += step) {
          if (++guard > 10_000) throw new MslRuntimeError(`for ${stmt.name}: more than 10000 iterations (line ${stmt.line})`)
          tick(ctx)
          env[stmt.name] = i
          const f = execBlock(stmt.body, env, ctx, rs)
          if (f) { if (f.k === 'break') break; if (f.k === 'continue') continue; return f }
        }
        break
      }
      case 'while': {
        let guard = 0
        while (truthy(evalExpr(stmt.cond, env, ctx))) {
          if (++guard > 10_000) throw new MslRuntimeError(`while: more than 10000 iterations (line ${stmt.line})`)
          tick(ctx)
          const f = execBlock(stmt.body, env, ctx, rs)
          if (f) { if (f.k === 'break') break; if (f.k === 'continue') continue; return f }
        }
        break
      }
      case 'break': return { k: 'break' }
      case 'continue': return { k: 'continue' }
      case 'return': return { k: 'return', v: stmt.expr ? evalExpr(stmt.expr, env, ctx) : 0 }
      case 'expr': {
        const ex = stmt.expr
        const uf = ex.t === 'call' ? ctx.fns?.[ex.fn] : undefined
        // a user fn called as a statement may fire signals, set pos.*, use var and change outer variables / arrays
        if (ex.t === 'call' && uf) callUserFn(uf, ex.args.map((a) => evalExpr(a, env, ctx)), ctx, rs)
        else evalExpr(ex, env, ctx)
        break
      }
      case 'call': {
        const r = need('"call when"')
        const v = truthy(evalExpr(stmt.expr, env, ctx))
        if (v) r.callFired = true
        r.trace.push(`call when ${explainExpr(stmt.expr, env, ctx).text} -> ${v}`)
        break
      }
      case 'put': {
        const r = need('"put when"')
        const v = truthy(evalExpr(stmt.expr, env, ctx))
        if (v) r.putFired = true
        r.trace.push(`put when ${explainExpr(stmt.expr, env, ctx).text} -> ${v}`)
        break
      }
      case 'confidence': need('"confidence ="').confidenceExpr = stmt.expr; break
      case 'expiry': need('"expiry ="').expiryExpr = stmt.expr; break
      case 'configure': {
        const r = need('"configure"')
        const v = evalExpr(stmt.expr, env, ctx)
        if (isReadValue(v)) throw new MslRuntimeError(`"configure ${stmt.path}" got a source/signal value - the value must be a plain number/boolean/string`)
        ctx.configs![stmt.path] = v as number | boolean | string
        r.trace.push(`configure ${stmt.path} = ${String(v)}`)
        break
      }
      case 'posset': {
        const r = need('"pos.' + stmt.key + ' ="')
        r.posSets.push({ key: stmt.key, expr: stmt.expr, env })
        // existing positions: re-evaluate now so a script can trail/tighten its own levels each bar
        if (ctx.positions && POS_DIRECTIVES.includes(stmt.key)) {
          const close = ctx.series?.close[ctx.series.close.length - 1] ?? NaN
          const atr = lastAtr(ctx)
          for (const p of ctx.positions) {
            const env2: Record<string, MslValue> = Object.create(env)
            env2.pos = posBundle(p, close, atr)
            const v = evalExpr(stmt.expr, env2, ctx)
            if (typeof v === 'number' && Number.isFinite(v)) {
              let m = ctx.posUpdates!.get(p.id)
              if (!m) ctx.posUpdates!.set(p.id, (m = {}))
              m[stmt.key] = v
            }
          }
        }
        break
      }
      case 'exit': {
        need('"exit when"')
        if (!ctx.positions) break
        const close = ctx.series?.close[ctx.series.close.length - 1] ?? NaN
        const atr = lastAtr(ctx)
        for (const p of ctx.positions) {
          const env2: Record<string, MslValue> = Object.create(env)
          env2.pos = posBundle(p, close, atr)
          if (truthy(evalExpr(stmt.cond, env2, ctx))) {
            const f = stmt.frac ? Math.max(0, Math.min(1, asNum(evalExpr(stmt.frac, env2, ctx)))) : 1
            if (f > 0) ctx.exits!.push({ id: p.id, frac: f })
          }
        }
        break
      }
    }
      } catch (err) {
      if (err instanceof MslRuntimeError && !(err as MslRuntimeError & { lined?: boolean }).lined) {
        const ln = (stmt as { line?: number }).line
        const m = new MslRuntimeError(ln ? `line ${ln}: ${err.message}` : err.message) as MslRuntimeError & { lined?: boolean }
        m.lined = true
        throw m
      }
      throw err
    }
  }
  return undefined
}

/** Run a parsed script against one asset+tf's current source reads.
 * Fail-closed, same convention every other strategy evaluator in this
 * codebase uses: a runtime error (unknown source, a thin-history source
 * that never got a slot in `reads`) resolves to 'none' with the error
 * message attached, never a thrown exception into the trading loop. */
export function evaluateStrategyScript(
  ast: MslAst,
  reads: Record<string, MslSourceRead>,
  resolve?: MslSignalResolver,
  series?: MslSeriesCtx,
  seriesFor?: (tf: string) => MslSeriesCtx | undefined,
  live?: { bar?: MslBarValue; ticks?: readonly { ts: number; price: number }[]; nowMs?: number },
  state?: { keyPrefix: string; barTimeSec?: number; spot?: number },
  managed?: { positions: MslPosView[] },
  inputs?: Record<string, MslInputValue>,
  replay?: boolean,
  drawing?: { anchors: { t: number; p: number }[] },
): MslEvalResult {
  // configs is declared before ctx so ctx.configs can point at the SAME
  // object the 'configure' statement branch below mutates - a namespace
  // method called by a LATER statement in this script then sees every
  // override collected so far, live, without a second pass (see
  // EvalEnv.configs' doc comment for the bug this fixes).
  const configs: Record<string, number | boolean | string> = {}
  const ctx: EvalEnv = {
    reads,
    resolve,
    series,
    seriesFor,
    liveBar: live?.bar,
    liveTicks: live?.ticks,
    liveNowMs: live?.nowMs,
    stateKeyPrefix: state?.keyPrefix,
    barTimeSec: state?.barTimeSec,
    configs,
    inputs,
  }
  if (replay) ctx.inReplay = true
  else if (series && series.time && series.time.length === series.close.length) {
    // `sig.*`: re-run this very script j bars back. Only the candle-derived primitives replay faithfully: verdict `reads`, other timeframes, partner pairs, ticks and persisted state are NOT replayed (they would leak the present into the past), so a script that needs them errors in the replay and `sig.*` says so.
    ctx.selfReplay = (j: number) => {
      const keep = series.close.length - j
      const cut = (a: number[]) => a.slice(0, keep)
      const sub: MslSeriesCtx = { open: cut(series.open), high: cut(series.high), low: cut(series.low), close: cut(series.close), volume: cut(series.volume), time: cut(series.time!), asset: series.asset }
      const sp = sub.time!.length > 1 ? sub.time![sub.time!.length - 1] - sub.time![sub.time!.length - 2] : 60
      const r = evaluateStrategyScript(ast, {}, undefined, sub, undefined, { nowMs: (sub.time![sub.time!.length - 1] + sp) * 1000 }, undefined, undefined, inputs, true)
      return { direction: r.direction, expiryMin: r.expiryMin, barSec: sp, ...(r.error ? { error: r.error } : {}) }
    }
  }
  const env: Record<string, MslValue> = {}
  const trace: string[] = []
  ctx.fns = ast.fns
  ctx.spotPrice = state?.spot
  ctx.trace = trace
  ctx.globalEnv = env
  ctx.ops = { n: 0 }
  ctx.fnDepth = 0
  ctx.persist = new Set()
  ctx.draws = []
  ctx.drawKeys = new Set()
  ctx.panel = emptyPanelOut()
  ctx.plots = emptyPlotOut()
  if (drawing) { ctx.shapes = emptyShapeOut(); ctx.anchorsIn = drawing.anchors }
  ctx.posUpdates = new Map()
  ctx.exits = []
  if (managed) ctx.positions = managed.positions
  if (state?.keyPrefix !== undefined && state.barTimeSec !== undefined) ctx.varRec = mslVarStore.begin(state.keyPrefix, state.barTimeSec)
  const rs: RunState = { callFired: false, putFired: false, confidenceExpr: null, expiryExpr: null, trace, posSets: [] }
  try {
    execBlock(ast.stmts, env, ctx, rs)
  } catch (err) {
    return { direction: 'none', confidence: 0, trace, error: err instanceof Error ? err.message : String(err) }
  }
  // commit persistent variables (only on a clean run; a repeated evaluation of the SAME bar starts again from the bar-open state)
  if (ctx.varRec) {
    const next = new Map(ctx.varRec.committed)
    for (const nm of ctx.persist!) next.set(nm, toPV(env[nm], nm))
    ctx.varRec.pending = next
  }
  const callFired = rs.callFired
  const putFired = rs.putFired
  const confidenceExpr = rs.confidenceExpr
  const expiryExpr = rs.expiryExpr
  const extras = (): Partial<MslEvalResult> => ({
    ...(ctx.draws!.length ? { draws: ctx.draws } : {}),
    ...(panelUsed(ctx.panel!) ? { panel: ctx.panel } : {}),
    ...(plotUsed(ctx.plots!) ? { plots: ctx.plots } : {}),
    ...(ctx.shapes && shapeUsed(ctx.shapes) ? { shapes: ctx.shapes } : {}),
    ...(ctx.posUpdates!.size ? { posUpdates: [...ctx.posUpdates!].map(([id, m]) => ({ id, ...m })) } : {}),
    ...(ctx.exits!.length ? { exits: ctx.exits } : {}),
  })

  if (callFired && putFired) {
    trace.push('both "call when" and "put when" fired - conflicting, reads as none')
    return { direction: 'none', confidence: 0, trace, ...extras() }
  }
  if (!callFired && !putFired) {
    return { direction: 'none', confidence: 0, trace, ...extras() }
  }
  const direction: 'call' | 'put' = callFired ? 'call' : 'put'
  let confidence = 65 // same "lone signal, no honesty-loop number to lean on" flat default smcNowRead() uses
  if (confidenceExpr) {
    try {
      const raw = asNum(evalExpr(confidenceExpr, env, ctx))
      // AUDIT: Math.max/Math.min/round all pass NaN straight through, so an
      // expression that reached +/-Infinity (huge-literal overflow) and then
      // Infinity - Infinity in a let-binding used to exit here as a NaN
      // confidence on a live direction. Fail closed instead: a non-finite
      // confidence is an error, and an error resolves to none/0 (below).
      if (!Number.isFinite(raw)) throw new MslRuntimeError('confidence expression produced a non-finite value (check for divide-by-zero-style arithmetic on huge literals)')
      confidence = Math.max(0, Math.min(100, Math.round(raw)))
    } catch (err) {
      return { direction: 'none', confidence: 0, trace, error: `confidence expression failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  } else {
    trace.push('no "confidence = ..." statement - defaulted to 65 (set one explicitly for a real number)')
  }
  // expiry statement: whole minutes 1-60, evaluated ONLY when a side fired
  // (same laziness contract as confidence) - a non-finite result fails the
  // whole script closed, same as a bad confidence.
  let expiryMin: number | undefined
  if (expiryExpr) {
    try {
      const raw = asNum(evalExpr(expiryExpr, env, ctx))
      if (!Number.isFinite(raw)) throw new MslRuntimeError('expiry expression produced a non-finite value')
      expiryMin = Math.max(1, Math.min(60, Math.round(raw)))
      if (expiryMin !== raw) trace.push(`expiry = ${raw} clamped/rounded to ${expiryMin} (whole minutes 1-60)`)
    } catch (err) {
      return { direction: 'none', confidence: 0, trace, error: `expiry expression failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  // managed-trade directives (pos.stop/target/trail/breakeven/size/max): evaluated ONLY now that a side fired, against a preview of the new position
  let entry: MslEvalResult['entry']
  if (rs.posSets.length && ctx.series && ctx.series.close.length) {
    const close = ctx.series.close[ctx.series.close.length - 1]
    const dir: 1 | -1 = direction === 'call' ? 1 : -1
    const preview: MslPosView = { id: -1, dir, entry: close, bars: 0, best: close, worst: close, left: 1, stop: NaN, target: NaN, trail: NaN, size: 1, initStop: NaN }
    const atr = lastAtr(ctx)
    entry = {}
    try {
      for (const ps of rs.posSets) {
        const env2: Record<string, MslValue> = Object.create(ps.env)
        env2.pos = posBundle(preview, close, atr)
        const v = evalExpr(ps.expr, env2, ctx)
        if (typeof v === 'number' && Number.isFinite(v)) (entry as Record<string, number>)[ps.key] = v
      }
    } catch (err) {
      return { direction: 'none', confidence: 0, trace, error: `pos.* setting failed: ${err instanceof Error ? err.message : String(err)}`, ...extras() }
    }
  }
  return { direction, confidence, trace, ...(expiryMin !== undefined ? { expiryMin } : {}), ...(Object.keys(configs).length ? { configs } : {}), ...(entry && Object.keys(entry).length ? { entry } : {}), ...extras() }
}
