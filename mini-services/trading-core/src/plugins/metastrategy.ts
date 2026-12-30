// IQAIR//OS - Meta-strategy library + live source reads
// Owns the saved meta-strategy specs (analytics/metastrategy.ts's pure
// combinator) and knows how to fetch each condition source's CURRENT
// verdict for a given asset+tf from the already-running engines - the
// Next-Candle Oracle, its two secondary panel reads, Accute, Renko, and
// the SMC scanner. Nothing here recomputes a signal from scratch; it only
// reads what those services already computed for their own panels, same
// data the user is looking at.
//
// Persistence: a flat JSON library (data/meta_strategies.json), same shape
// as every other small *.json store in this codebase (smc_outcomes.json,
// leadlag_outcomes.json, ...) - this is a short, hand-curated list of
// specs, not a growing time series, so it doesn't need the Store/DB
// machinery lab.ts's much bigger learned-strategy library uses.
import { hasWaitingHold } from '../analytics/timing'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelContext, Plugin } from '../kernel'
import type { Timeframe, Candle, BacktestResult, BacktestTrade } from '../types'
import type { MarketDataService } from './market-data'
import { fitAdxPatternBias, PATTERN_BIAS_LOOKBACK, higherTimeframe } from '../analytics/adxpatternbias'
import type { NextCandleService } from './nextcandle'
import type { AccuteService } from './accute'
import type { SignalService } from './signal'
import type { Screener2Service } from './screener2'
import type { RegimeScanService } from './regimescan'
import type { SmcScanService } from './smcscan'
import type { NextExpiryService } from './nextexpiry'
import type { OtcFootprintService } from './otcfootprint'
import type { TechnicalService } from './technical'
import type { ReversalService } from './reversal'
import type { TempoService } from './tempo'
import type { ScreenerService } from './screener'
import type { VolArbScanService } from './volarbscan'
import type { CointegrationScanService } from './cointegrationscan'
import type { ChartSignalsService } from './chartsignals'
import type { LeadLagScanService } from './leadlagscan'
import type { YesterdayService } from './yesterday'
import type { TickPoint } from '../analytics/otcfootprint'
import { ORACLE_BUCKETS_SEC, computeTickFootprint, computeTickOracle, computeTickSmc, computeTickTechnical, medianTickGapMs, type TickTechnicalResult } from '../analytics/tickdesk'
import { renkoBricks, renkoAtr } from '../analytics/renko'
import { rangeBars } from '../analytics/rangebars'
import { pointFigure } from '../analytics/pointfigure'
import { volumeBars } from '../analytics/volumebars'
import { computeTpo } from '../analytics/tpo'
import { computeVolumeProfile } from '../analytics/volumeprofile'
import { computeDeltaProfile } from '../analytics/deltaprofile'
import { lineBreak } from '../analytics/linebreak'
import { kagi } from '../analytics/kagi'
import { computeSwing } from '../analytics/swing'
import { effortBricks } from '../analytics/effortbricks'
import { computeMrc } from '../analytics/mrc'
import { computeOutcomeMemory } from '../analytics/outcomememory'
import { computePulseBars } from '../analytics/pulsebars'
import { computeLiquiditySpring } from '../analytics/liquidityspring'
import { computeVolatilityEcho } from '../analytics/volatilityecho'
import { computeBaseline } from '../analytics/baseline'
import { realizedUpProb } from '../analytics/ivhv'
import { EXPIRIES_MIN } from '../analytics/nextexpiry'
import { TECH_LADDER } from '../analytics/technicals'
import { engineVoteSingle, tickVote, otcFootprintVote, type ChartEngineVote } from '../analytics/chartsignals'
import { setMetaDefResolver } from '../strategies/backtest'
import { checkBudget } from '../lib/budget'
import { ALL_TIMEFRAMES, TIMEFRAME_SECONDS, type StrategyDef, type StrategyEval, type StrategyParam } from '../types'
import { smcNowRead, smcAnyAgrees, ALL_SMC_KINDS, scanSmc, type SmcScanResult } from '../analytics/smc'
import { buildFootprint, footprintAbsorption, unfinishedAuction } from '../analytics/otcfootprint'
import { ICT_KINDS, voteForKindSet } from '../analytics/chartindicators'
import { buildCtx } from '../strategies/custom'
import { makeSignalResolver } from '../strategies/signalscript'
import {
  evaluateMetaStrategy,
  META_CONDITION_SOURCES,
  type MetaConditionSource,
  type MetaEvalResult,
  type MetaSourceRead,
  type MetaStrategySpec,
} from '../analytics/metastrategy'
import { BUILTIN_TV_SPECS } from './builtinTvSpecs'
import { binanceDataBlock, binanceLiveSeries, binanceReaderScope } from './binancefeed'
import { setCnnHistory } from '../analytics/mslcnn'
import { parseStrategyScript, evaluateStrategyScript, clearMslState, flattenStmts, listScriptInputs, sanitizeInputOverrides, type MslInputDecl, type MslInputValue, type MslEvalResult, type MslSourceRead, type MslSeriesCtx, type MslBarValue, type MslAst, setOtcFpReader, setRegimeBoardReader, setLlBoardReader, setPanelReader, getPanelReader, type RegimeBoardLookup, type MslPanelOut, type MslPlotOut } from '../analytics/strategylang'
import type { LeadLagBoardService } from './leadlagboard'
import { getStrategy } from '../strategies/builtin'
import { passesTimeFilter, timeFilterActive, timeStats, type TimeFilter } from '../strategies/timeslice'
import { directionBreakdown, compoundStakeFor, compoundSettle, type CompoundCycle, type BacktestOptions } from '../strategies/backtest'
import { sharpeRatio } from '../analytics/quant'
import { regimeMask, regimeSliceActive, regimeSliceReport, type RegimeSliceFilter } from '../strategies/regimeslice'

// ---------- backtest support (safe, pure-candle subset only) ----------
//
// Most MetaConditionSource values read some OTHER plugin's LIVE-only state -
// a wall-clock-TTL-cached whole-universe scan (screener/volArb/cointegration/
// leadLag/chartSignals), a one-shot claim/license tracker (accute/tempo), or
// a raw tick buffer that is never archived (tick/footprint/otcFootprint and
// their tick-desk siblings). None of those have an honest historical replay:
// there is no archived record of "what the screener board said three weeks
// ago", and re-running those services' live scan methods during a backtest
// would not just read wrong data, it would WRITE wrong data - several of
// them (smcScan's outcome tracker, accute's claim map, nextexpiry's pending
// dedupe ledger) record every call into real accuracy/outcome stats that a
// flood of simulated historical calls would quietly corrupt.
//
// The sources below are the ones that reduce to a PURE function of this
// pair's own archived candle history, with NOTHING else live in the loop:
//  - the direct-candle cases (renko, pointFigure, rangeBars, candle/bar,
//    heikinAshi, line/area, baseline, volumeBars, tpo, ivHv, volumeProfile,
//    lineBreak, kagi, swing, deltaProfile) call market.getCandlesDeep()
//    straight through readSource() with no other plugin involved at all.
//  - technical/reversal go through TechnicalService/ReversalService, which
//    are themselves stateless (see technical.ts's stop(): "nothing to
//    flush") candle-ladder reads - their only non-candle input is a live
//    tick buffer feeding the 1s/2s/3s rungs, which backtestMeta() forces to
//    read "not ok" during replay (ladderdata.ts's gatherTicks) rather than
//    fake it, and their wall-clock TTL cache is bypassed with
//    `{ refresh: true }` via the `inReplay` flag below.
// Once market.setReplayAsof() truncates getCandlesDeep() to a historical
// cutoff (see market-data.ts), every one of these becomes correct for free.
const SAFE_BACKTEST_SOURCES = new Set<MetaConditionSource>([
  'renko', 'pointFigure', 'rangeBars', 'candle', 'bar', 'heikinAshi', 'line', 'area',
  'baseline', 'volumeBars', 'tpo', 'ivHv', 'volumeProfile', 'lineBreak', 'kagi', 'swing',
  'deltaProfile', 'technical', 'reversal', 'effort', 'mrc', 'outcomeMemory', 'spring', 'echo',
  // SMC family: analytics/smc.ts scanSmc() is pure on candles, so a replay scans the replayed candles directly (smcResult below) instead of the live scan cache
  'smc', 'smcNow', 'ict',
])

/** Every OTHER MetaConditionSource - named explicitly (rather than derived
 * as "whatever's not in SAFE_BACKTEST_SOURCES") so a script that references
 * one gets told WHICH source blocked it and why, instead of a generic
 * refusal. Kept in sync with META_CONDITION_SOURCES by the dev-time
 * assertion right below. */
const UNSAFE_BACKTEST_SOURCES = new Set<MetaConditionSource>([
  'oracle', 'hmaRocBullBear', 'momentumScore', 'accute', 'adxPatternBias', 'bestPairs', 'bestPairsRank', 'regimeBoard', 'regimeBoardRank', 'confluenceSignal', 'confluenceSignalAge',
  'renkoSmc', 'renkoSmcMajority', 'tick', 'footprint', 'otcFootprint', 'tickSmc',
  'tickOracle', 'tickTechnical', 'tickFootprint', 'tempo', 'confluence', 'volArb',
  'cointegration', 'screenerRank', 'chartSignals', 'leadLag', 'yesterday', 'pulse',
  'nextExpiry', 'nextExpiryBest', 'footDivergence', 'footStackedImbalance',
  'footAbsorption', 'footUnfinishedAuction',
])
for (const s of META_CONDITION_SOURCES) {
  if (!SAFE_BACKTEST_SOURCES.has(s) && !UNSAFE_BACKTEST_SOURCES.has(s)) {
    // A new MetaConditionSource was added without deciding whether it's
    // backtestable - fail loudly at module load (dev/test time) rather
    // than silently treating it as either safe or unsafe by omission.
    throw new Error(`metastrategy.ts: condition source '${s}' is not classified in SAFE_BACKTEST_SOURCES or UNSAFE_BACKTEST_SOURCES`)
  }
}

/** Walks a parsed MSL script collecting every bare identifier used as the
 * object of a `.field` access (e.g. the `renko` in `renko.dir`) - exactly
 * the syntax the reads-map vocabulary (buildScriptReads' flat object) is
 * read through. Deliberately untyped/structural (MslAst's Expr/Stmt node
 * types aren't exported) rather than re-declaring the AST shape here - this
 * only needs to recognize the `{ t: 'field', obj: { t: 'ident', name } }`
 * shape and otherwise walk every object/array property it finds, so it
 * stays correct if the AST grows new statement/expression kinds.
 * `obj.method(args)` - the SEPARATE namespaced signal-function vocabulary
 * (ind./tick./foot./renko./pf./ha./... - see buildSignalResolver's own doc
 * comment) - is a `{ t: 'method' }` node, a different tag, so it is never
 * collected here: that vocabulary is always candle-pure (scriptResolver()/
 * scriptSeries() below read straight off market.getCandlesDeep with no
 * other plugin involved), so it needs no safety check at all. */
function collectFieldSources(ast: MslAst): Set<string> {
  const names = new Set<string>()
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const n = node as Record<string, unknown>
    if (n.t === 'field') {
      const obj = n.obj as Record<string, unknown> | undefined
      if (obj && obj.t === 'ident' && typeof obj.name === 'string') names.add(obj.name)
    }
    // `tick.*(...)`/`foot.*(...)` - the two namespaced signal-function
    // vocabularies that are NOT candle-pure (unlike ind./renko./pf./ha./
    // rangebars./volumebars./tpo./vp./dp./linebreak./kagi./swing./gap./
    // tickbar./baseline./ivhv./nearExpiry., which all read straight off
    // market.getCandlesDeep via scriptResolver/scriptSeries and need no
    // check at all). strategylang.ts's own evaluator dispatches these via
    // requireTicks(ctx), which fails closed with a runtime error outside a
    // live `ticks` context - harmless, but it would make backtestMeta()
    // silently return an EMPTY result (every bar's eval throws, caught,
    // treated as 'none') instead of a clear upfront rejection naming the
    // actual blocker, so they're caught here too. Mapped onto the SAME
    // names UNSAFE_BACKTEST_SOURCES already carries ('tick' / 'footprint')
    // so one classification set and one error message cover both the
    // bare-reads-map form (`tick.dir`) and this namespaced-call form
    // (`tick.delta(5)`).
    if (n.t === 'method') {
      const obj = n.obj as Record<string, unknown> | undefined
      if (obj && obj.t === 'ident' && obj.name === 'tick') names.add('tick')
      if (obj && obj.t === 'ident' && obj.name === 'foot') names.add('footprint')
      // `pulse.*(...)` - Pulse-Vector bars (analytics/pulsebars.ts), built
      // directly on the live tick buffer same as tick.*/foot.* above -
      // same reasoning, mapped onto a new 'pulse' UNSAFE_BACKTEST_SOURCES
      // entry rather than reusing 'tick' (a script that only used pulse.*
      // deserves an error naming the actual namespace that blocked it).
      if (obj && obj.t === 'ident' && obj.name === 'pulse') names.add('pulse')
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(visit)
      else if (v && typeof v === 'object') visit(v)
    }
  }
  for (const s of ast.stmts) visit(s)
  for (const f of Object.values(ast.fns ?? {})) visit(f)
  return names
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'strategy'
  )
}

// ---------- MSL configure whitelist ("configure them all from msl") ----------
//
// A script's "configure <key> = <value>" statements are per-script overrides
// for HOW the sources this script reads get COMPUTED (chart-engine knobs,
// the tick engines' bucket length, IV/HV window, builtin strategy params
// via strategy.<id>.<param>). They NEVER mutate live plugin state - every
// override is applied inside THIS script's own read-building, so two specs
// reading the same panel with different configure lines get different,
// both-honest reads, and the panels themselves keep their own configs.
//
// Unknown keys / out-of-range values / unknown strategy ids are a script
// ERROR (fail closed: none/0 + the reason in the trace), never silently
// ignored - a typo'd knob must not quietly read as "no override".
interface MslConfigSpec {
  min: number
  max: number
  integer?: boolean
  /** human description for the save/eval error message */
  desc: string
}
export const MSL_READ_CONFIGS: Record<string, MslConfigSpec> = {
  'renko.brick': { min: 1e-9, max: 1e9, desc: 'explicit renko brick size in price units' },
  'renko.atrPeriod': { min: 2, max: 200, integer: true, desc: 'renko ATR brick period' },
  'renko.atrMult': { min: 0.05, max: 20, desc: 'renko ATR brick multiplier' },
  'range.range': { min: 1e-9, max: 1e9, desc: 'explicit range-bar size in price units' },
  'range.atrPeriod': { min: 2, max: 200, integer: true, desc: 'range-bar ATR period' },
  'range.atrMult': { min: 0.05, max: 20, desc: 'range-bar ATR multiplier' },
  'pf.boxSize': { min: 1e-9, max: 1e9, desc: 'explicit P&F box size in price units' },
  'pf.atrPeriod': { min: 2, max: 200, integer: true, desc: 'P&F ATR box period' },
  'pf.atrMult': { min: 0.05, max: 20, desc: 'P&F ATR box multiplier' },
  'pf.reversalBoxes': { min: 1, max: 10, integer: true, desc: 'P&F reversal boxes' },
  'volbar.per': { min: 1e-9, max: 1e12, desc: 'volume per constant-volume bar' },
  'tpo.periodSec': { min: 60, max: 86400, integer: true, desc: 'TPO profile period (seconds)' },
  'tpo.binCount': { min: 5, max: 200, integer: true, desc: 'TPO profile bin count' },
  'ivhv.window': { min: 10, max: 500, integer: true, desc: 'IV/HV realized up-close window (bars)' },
  'tickSmc.bucketSec': { min: 1, max: 3600, integer: true, desc: 'tick SMC bucket length (seconds)' },
  'tickOracle.bucketSec': { min: 1, max: 3600, integer: true, desc: 'tick oracle bucket length (seconds)' },
  'tickTechnical.bucketSec': { min: 1, max: 3600, integer: true, desc: 'tick technical bucket length (seconds)' },
  'tickFootprint.bucketSec': { min: 1, max: 3600, integer: true, desc: 'tick footprint bucket length (seconds)' },
  // Section 10 audit fix: these were added alongside their readSource()
  // cases in Phases 5-7 but never added to this whitelist - a script's own
  // "configure vp.binCount = 30" would have failed closed with "unknown
  // key" at save AND eval time despite the underlying engine already
  // honoring the override via cfgNum(). Closing that gap here.
  'vp.binCount': { min: 5, max: 200, integer: true, desc: 'Volume Profile bin count' },
  'linebreak.lines': { min: 2, max: 10, integer: true, desc: 'Three-Line-Break reversal line count' },
  'kagi.reversal': { min: 1e-9, max: 1e9, desc: 'explicit Kagi reversal size in price units' },
  'kagi.atrPeriod': { min: 2, max: 200, integer: true, desc: 'Kagi ATR reversal period' },
  'kagi.reversalAtrMult': { min: 0.05, max: 20, desc: 'Kagi ATR reversal multiplier' },
  'swing.lookback': { min: 1, max: 20, integer: true, desc: 'swing fractal-pivot lookback (bars each side)' },
  'footstack.n': { min: 1, max: 20, integer: true, desc: 'footStackedImbalance consecutive-bucket count' },
  'footstack.ratio': { min: 1.01, max: 50, desc: 'footStackedImbalance diagonal-imbalance ratio threshold' },
  'footstack.bucketSec': { min: 5, max: 3600, integer: true, desc: 'footStackedImbalance bucket length (seconds)' },
  // Footprint-completion sweep: closes the configure-override gap this
  // tracker flagged for every candle-derived namespace's own internal
  // sizing (renko/pf/range/volbar/vp/linebreak/kagi/swing already had
  // whitelist entries above - they just weren't wired into strategylang.ts's
  // own raw namespace calls until now; see EvalEnv.configs' doc comment
  // there). dp.binCount is the one genuinely NEW key - Delta Profile didn't
  // exist before this sweep.
  'dp.binCount': { min: 5, max: 200, integer: true, desc: 'Delta Profile bin count' },
  // Effort Bricks (analytics/effortbricks.ts) - same renko.*-style knobs for
  // brick sizing, plus the two knobs unique to this engine: how strict the
  // participation-confirmation gate is (effort.mult) and how many trailing
  // bricks its regime/trailing-average reads look back over (effort.lookback).
  'effort.brick': { min: 1e-9, max: 1e9, desc: 'explicit effort-brick size in price units' },
  'effort.atrPeriod': { min: 2, max: 200, integer: true, desc: 'effort-brick ATR period' },
  'effort.atrMult': { min: 0.05, max: 20, desc: 'effort-brick ATR multiplier' },
  'effort.mult': { min: 0.1, max: 20, desc: 'effort-brick participation multiplier threshold (a brick confirms when its effortRatio clears this)' },
  'effort.lookback': { min: 2, max: 100, integer: true, desc: 'effort-brick trailing average / regime lookback (bricks)' },
  // Anchor Difference chart (analytics/anchordiff.ts): the ROC lookback of the gap, the ATR period, the dwell band width (in ATR) and the rolling window of closes.
  'anchor.rocPeriod': { min: 1, max: 200, integer: true, desc: 'anchor-difference ROC lookback (bars)' },
  'anchor.atrPeriod': { min: 2, max: 200, integer: true, desc: 'anchor-difference ATR period' },
  'anchor.bandWidth': { min: 0.05, max: 5, desc: 'anchor-difference dwell band width, in ATR units' },
  'anchor.pivotLen': { min: 1, max: 10, integer: true, desc: 'anchor swing-pivot bars each side for support / resistance' },
  'anchor.impulseAtr': { min: 0.5, max: 5, desc: 'anchor impulse size (ATR) that turns a base into a supply / demand zone' },
  'anchor.adxPeriod': { min: 2, max: 50, integer: true, desc: 'anchor ADX / DI period' },
  'anchor.kagiMult': { min: 0.1, max: 5, desc: 'anchor Kagi reversal size in ATR (yin / yang)' },
  'anchor.roundStep': { min: 0.0000001, max: 1000000, desc: 'anchor round-number reference: price step between round levels (default automatic)' },
  'anchor.spShockZ': { min: 0.1, max: 10, desc: 'anchor SP: burst size (ATR) that counts as a shock' },
  'anchor.spPressureZ': { min: 0.1, max: 20, desc: 'anchor SP: steady drift (ATR) needed for pressure' },
  'anchor.spEff': { min: 0.1, max: 1, desc: 'anchor SP: minimum efficiency of the drift' },
  'anchor.spBurst': { min: 1, max: 20, integer: true, desc: 'anchor SP: burst window in candles' },
  'anchor.spStretchZ': { min: 0, max: 10, desc: 'anchor SP: gap must already be this stretched (ATR)' },
  'anchor.spMinBars': { min: 2, max: 100, integer: true, desc: 'anchor SP: bars of path before pressure can exist' },
  'anchor.window': { min: 20, max: 2000, integer: true, desc: 'anchor-difference rolling window of closes for dwell and next-candle stats' },
  // Market Response Chart (analytics/mrc.ts) - the three event-trigger knobs
  // plus the trailing-average lookback its response/activity reads use.
  'mrc.priceMult': { min: 0.5, max: 200, desc: 'MRC price-event threshold, as a multiple of the trailing average single-step move' },
  'mrc.activityMult': { min: 0.1, max: 1e6, desc: 'MRC activity-event bootstrap threshold, before enough bars exist for a trailing average' },
  'mrc.maxDuration': { min: 1, max: 86400, desc: 'MRC time-safeguard: force-close a bar after this many seconds with no price/activity trigger' },
  'mrc.maxGapMult': { min: 1.5, max: 1000, desc: 'MRC dead-time guard: a recording gap bigger than this multiple of the base sampling interval force-closes the current bar as dataGap' },
  'mrc.lookback': { min: 2, max: 100, integer: true, desc: 'MRC trailing response_efficiency/activity-threshold lookback (bars)' },
  // Historical Outcome Memory (analytics/outcomememory.ts) - the k-NN search
  // knobs. 'memory.expiry' is in BARS of the condition's own tf (not
  // minutes - this engine has no minute-native requirement the way the
  // Next-Expiry Oracle does), matching how every other bar-offset-based
  // engine in this file already counts.
  'memory.expiry': { min: 1, max: 500, integer: true, desc: 'Outcome Memory: settlement horizon in bars of the condition tf' },
  'memory.k': { min: 3, max: 200, integer: true, desc: 'Outcome Memory: number of nearest historical matches to draw' },
  'memory.lookback': { min: 100, max: 10000, integer: true, desc: 'Outcome Memory: how many trailing bars to search for candidates' },
  'memory.minPool': { min: 3, max: 500, integer: true, desc: 'Outcome Memory: minimum comparable (same-session) pool size before trusting a read' },
  // Liquidity Spring (analytics/liquidityspring.ts) - the EMA "core" period,
  // the trailing stdev/activity lookback, and the tension floor a stretch
  // must clear (combined with falling participation) to count as a snap.
  'spring.emaPeriod': { min: 2, max: 200, integer: true, desc: 'Liquidity Spring EMA "core" period' },
  'spring.lookback': { min: 5, max: 300, integer: true, desc: 'Liquidity Spring trailing stdev/activity lookback (bars)' },
  'spring.snapFloor': { min: 0.5, max: 10, desc: 'Liquidity Spring tension z-score a stretch must clear (with deceleration) to count as a snap' },
  // Volatility Echo (analytics/volatilityecho.ts) - the band window/width,
  // and how tight the band must pinch (relative to its own trailing
  // average width) to count as a squeeze.
  'echo.window': { min: 3, max: 200, integer: true, desc: 'Volatility Echo band window (candles)' },
  'echo.bandMult': { min: 0.5, max: 10, desc: 'Volatility Echo band width, in stdevs' },
  'echo.squeezeFloor': { min: 0.05, max: 1, desc: 'Volatility Echo squeeze threshold - ribbonWidthRatio below this counts as coiled' },
  // Pulse-Vector bars (analytics/pulsebars.ts) - fixed micro-interval width
  // and the sparse-bar floor.
  'pulse.interval': { min: 1, max: 300, integer: true, desc: 'Pulse-Vector bar width in seconds (fixed micro-interval, not adaptive)' },
  'pulse.sparseFloor': { min: 1, max: 100, integer: true, desc: 'Pulse-Vector: a bar built from fewer than this many ticks is flagged sparse' },
}

/** Validates a collected configure map against the whitelist. Throws with a
 * human message on the FIRST bad key (fail closed - the whole script errors,
 * same as a syntax error). `strategy.<id>.<param>` keys are validated
 * structurally + by strategy existence; the param NAME itself is whatever
 * the strategy's own evaluate() understands (custom.ts clamps values). */
export function validateMslConfigs(configs: Record<string, number | boolean | string>): void {
  for (const [k, v] of Object.entries(configs)) {
    if (k.startsWith('strategy.')) {
      const rest = k.slice('strategy.'.length)
      const dot = rest.indexOf('.')
      if (dot <= 0 || dot === rest.length - 1 || rest.slice(dot + 1).includes('.')) {
        throw new Error(`configure ${k}: expected strategy.<id>.<param> (e.g. strategy.ema-cross.fast = 5)`)
      }
      const id = rest.slice(0, dot)
      if (!getStrategy(id)) throw new Error(`configure ${k}: unknown builtin strategy "${id}"`)
      if (typeof v === 'boolean') throw new Error(`configure ${k}: strategy params are numbers or strings, not booleans`)
      continue
    }
    const spec = MSL_READ_CONFIGS[k]
    if (!spec) throw new Error(`configure ${k}: unknown key - valid keys: ${Object.keys(MSL_READ_CONFIGS).join(', ')} (or strategy.<id>.<param> for a builtin strategy's params)`)
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`configure ${k}: ${spec.desc} must be a finite number, got "${String(v)}"`)
    const val = spec.integer ? Math.round(v) : v
    if (val < spec.min || val > spec.max) throw new Error(`configure ${k}: ${spec.desc} must be ${spec.min}..${spec.max}${spec.integer ? ' (whole)' : ''}, got ${v}`)
  }
}

/** Numeric getter for an applied config map - returns undefined when the key
 * is absent; callers pass the value straight into the engine opts. */
function cfgNum(cfg: Record<string, number | boolean | string> | undefined, key: string): number | undefined {
  const v = cfg?.[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** Defensive, same reasoning as lab.ts's save(): collapse a repeated
 * "meta:meta:..." prefix so an id that already looks saved doesn't go
 * undeployable. */
function normalizeMetaId(id: string): string {
  return id.toLowerCase().replace(/^(?:meta:)+/, 'meta:')
}

/** The 15 verified MSL example scripts from examples/msl-examples.md,
 * copied verbatim (final/corrected text - #13 is the corrected version,
 * the original broken one is kept in that file only as a do-not-reuse
 * record). seedBuiltinExamples() below turns each of these into a real
 * persisted MetaStrategySpec on service start, idempotently. */
const BUILTIN_EXAMPLE_SPECS: { id: string; name: string; script: string; /** earlier builtin texts of this id - a stored spec still carrying one of these verbatim is upgraded in place (a user-edited one never matches, so it is never touched) */ supersedes?: string[] }[] = [
  {
    id: 'meta:builtin-renko-vp-poc',
    name: 'Builtin: Renko trend + VP POC distance',
    script: `
let renkoUp = renko.bricks(1)[-1] > 0
let distFromPoc = ohlc(-1).c - vp.poc()
call when renkoUp and distFromPoc > 0 and gate(0.6, payout.value, 0.0)
put when (not renkoUp) and distFromPoc < 0 and gate(0.6, payout.value, 0.0)
confidence = 65
`,
  },
  {
    id: 'meta:builtin-delta-profile-vah-val',
    name: 'Builtin: Delta Profile VAH/VAL breakout',
    script: `
let aboveVah = ohlc(-1).c > vp.vah()
let bullSkew = dp.deltaSkew() > 0.1
call when aboveVah and bullSkew
let belowVal = ohlc(-1).c < vp.val()
let bearSkew = dp.deltaSkew() < -0.1
put when belowVal and bearSkew
confidence = 60
`,
  },
  {
    id: 'meta:builtin-expiry-momentum-stagnation',
    name: 'Builtin: Expiry-aligned momentum, stagnation-gated',
    script: `
let mom = nearExpiry.momentum(5)
let stagOk = not nearExpiry.stagnation(5)
call when mom > 0.1 and stagOk
put when mom < -0.1 and stagOk
confidence = 55
`,
  },
  {
    id: 'meta:builtin-otc-weekend-baseline-fade',
    name: 'Builtin: OTC weekend baseline deviation fade',
    script: `
let weekendOtc = otc.value == 1 and session.value == 1
let dev = baseline.deviationPct()
call when weekendOtc and dev < -1.5
put when weekendOtc and dev > 1.5
confidence = 50
`,
  },
  {
    id: 'meta:builtin-footprint-absorption-kagi',
    name: 'Builtin: Footprint absorption fade, Kagi-filtered',
    script: `
let absorbedBuy = foot.absorption() == "buy"
let kagiDown = kagi.direction() < 0
put when absorbedBuy and kagiDown
let absorbedSell = foot.absorption() == "sell"
let kagiUp = kagi.direction() > 0
call when absorbedSell and kagiUp
confidence = 55
`,
  },
  {
    id: 'meta:builtin-candle-completion-prob',
    name: 'Builtin: Candle-completion probability, EV-gated',
    script: `
let prob = nearExpiry.completionProb(0.5)
let dir = nearExpiry.completionDir(0.5)
call when dir == "call" and gate(prob, payout.value, 0.01)
put when dir == "put" and gate(prob, payout.value, 0.01)
confidence = prob * 100
`,
  },
  {
    id: 'meta:builtin-mrc-response-fade',
    name: 'Builtin: MRC response-efficiency fade (Phase 3)',
    script: `
let d = mrc.directionalDelta(-1)
let rr = mrc.responseRatio(-1)
let isGap = mrc.gap(-1)
call when (not isGap) and rr < 0.6 and d < 0 and gate(0.55, payout.value, 0.0)
put when (not isGap) and rr < 0.6 and d > 0 and gate(0.55, payout.value, 0.0)
confidence = 55
expiry = 1
`,
  },
  {
    id: 'meta:builtin-mrc-effort-continuation',
    name: 'Builtin: MRC clean-move continuation + Effort Bricks',
    script: `
let mrcUp = mrc.directionalDelta(-1) > 0
let mrcStrong = mrc.responseRatio(-1) >= 1.0
let ebBar = effort.ohlc(-1)
let ebConfirmed = effort.ratio(-1) >= 1.0
call when mrcUp and mrcStrong and ebConfirmed and (ebBar.c - ebBar.o) > 0 and gate(0.6, payout.value, 0.0)
put when (not mrcUp) and mrcStrong and ebConfirmed and (ebBar.c - ebBar.o) < 0 and gate(0.6, payout.value, 0.0)
confidence = 65
expiry = 1
`,
  },
  {
    id: 'meta:builtin-outcome-memory',
    name: 'Builtin: Historical Outcome Memory, payout-gated',
    // STRATEGY VET - two real bugs in the first version (kept below in
    // `supersedes` so an already-seeded copy of it is upgraded in place):
    //  1. it never checked the read's DIRECTION. When Outcome Memory has no
    //     read (thin pool, or pUp inside its coin-flip deadband) `.value`
    //     is 0, so `outcomeMemory.value < 0.5` was TRUE and
    //     `gate(1 - 0, ...)` passed at "100% win probability" - the script
    //     called PUT, at confidence 0, on every bar Memory was unsure.
    //  2. it traded a 1-bar expiry off Memory's default 5-bar settlement
    //     horizon (and `configure memory.expiry` could not even be written
    //     until the parser fix in strategylang.ts).
    script: `
configure memory.expiry = 1
let p = outcomeMemory.value
call when outcomeMemory.dir == call and gate(p, payout.value, 0.02)
put when outcomeMemory.dir == put and gate(1 - p, payout.value, 0.02)
confidence = outcomeMemory.conf
expiry = 1
`,
    supersedes: [
      `
call when outcomeMemory.value > 0.5 and gate(outcomeMemory.value, payout.value, 0.02)
put when outcomeMemory.value < 0.5 and gate(1 - outcomeMemory.value, payout.value, 0.02)
confidence = outcomeMemory.conf
expiry = 1
`,
    ],
  },
  {
    id: 'meta:builtin-pulse-vector-exhaustion',
    name: 'Builtin: Pulse-Vector exhaustion fade',
    script: `
let dir = pulse.displacement(-1)
let ex = pulse.exhaustion(-1)
let sparse = pulse.sparse(-1)
call when (not sparse) and dir < 0 and ex >= 0.6 and gate(0.55, payout.value, 0.0)
put when (not sparse) and dir > 0 and ex >= 0.6 and gate(0.55, payout.value, 0.0)
confidence = 55
expiry = 1
`,
  },
  {
    id: 'meta:builtin-liquidity-spring',
    name: 'Builtin: Liquidity Spring reversion, payout-gated',
    script: `
let snap = spring.snap(-1)
let stretchedUp = spring.deviation(-1) > 0
call when snap and (not stretchedUp) and gate(0.55, payout.value, 0.0)
put when snap and stretchedUp and gate(0.55, payout.value, 0.0)
confidence = 55
expiry = 1
`,
  },
  {
    id: 'meta:builtin-volatility-echo-coil',
    name: 'Builtin: Volatility Echo coil-then-break continuation',
    script: `
let pierced = echo.pierced(-1)
let wasSqueezed = echo.squeeze(-2)
call when pierced == "up" and wasSqueezed and gate(0.55, payout.value, 0.0)
put when pierced == "down" and wasSqueezed and gate(0.55, payout.value, 0.0)
confidence = 58
expiry = 1
`,
  },
  {
    id: 'meta:builtin-mrc-response-continuation-corrected',
    name: 'Builtin: MRC response-efficiency continuation (corrected #13)',
    script: `
let d = mrc.directionalDelta(-1)
let rr = mrc.responseRatio(-1)
let isGap = mrc.gap(-1)
let regime = kagi.regime()
let choppy = regime == "choppy"
let ebBar = effort.ohlc(-1)
let ebDir = ebBar.c - ebBar.o
let ebConfirmed = effort.confirmed(-1) and effort.ratio(-1) >= 1.0
let ebBacksSameWay = ebConfirmed and ((d > 0 and ebDir > 0) or (d < 0 and ebDir < 0))
let cleanMove = rr >= 1.0
call when (not isGap) and (not choppy) and cleanMove and d > 0 and ebBacksSameWay and gate(0.6, payout.value, 0.0)
put when (not isGap) and (not choppy) and cleanMove and d < 0 and ebBacksSameWay and gate(0.6, payout.value, 0.0)
confidence = 62
expiry = 1
`,
  },
  {
    id: 'meta:builtin-next-expiry-oracle-5m',
    name: 'Builtin: Next-Expiry Oracle 5m, structure + participation confirmed',
    script: `
let oracleDir = nextExpiry:5.direction
let oracleConf = nextExpiry:5.conf
let pWin = nextExpiry:5.value
let regime = kagi.regime()
let notChoppy = regime != "choppy"
let ebBar = effort.ohlc(-1)
let ebDir = ebBar.c - ebBar.o
let ebConfirmed = effort.confirmed(-1) and effort.ratio(-1) >= 1.0
let ebAgrees = ebConfirmed and ((oracleDir == call and ebDir > 0) or (oracleDir == put and ebDir < 0))
call when oracleDir == call and notChoppy and ebAgrees and gate(pWin, payout.value, 0.02)
put when oracleDir == put and notChoppy and ebAgrees and gate(pWin, payout.value, 0.02)
confidence = oracleConf
expiry = 5
`,
  },
  {
    id: 'meta:builtin-trend-pullback-confluence',
    name: 'Builtin: Trend + pullback, SMC/MRC/candle/2m-expiry confluence',
    script: `
let regime = kagi.regime()
let trending = regime == "trending"
let trendDir = kagi.direction()

let d = mrc.directionalDelta(-1)
let rr = mrc.responseRatio(-1)

let pullbackDown = trendDir == 1 and d < 0
let pullbackUp = trendDir == -1 and d > 0

# --- BOS confirmation, filtered against the three common false-BOS causes ---
let bosUp = smc:BOS.dir == call
let bosDown = smc:BOS.dir == put
let bosDisplaced = ohlc(-1).range >= ind.atr(14)[-1] * 1.0        # real displacement, not a wick clip
let bosParticipation = effort.confirmed(-1) and effort.ratio(-1) >= 1.0  # real volume behind the break
let ebBar = effort.ohlc(-1)
let ebDir = ebBar.c - ebBar.o
let bosConfirmedUp = bosUp and bosDisplaced and bosParticipation and ebDir > 0
let bosConfirmedDown = bosDown and bosDisplaced and bosParticipation and ebDir < 0
let bosHeldUp = since(smc:BOS.dir == call) >= 1    # held at least one closed bar, not an instant rejection
let bosHeldDown = since(smc:BOS.dir == put) >= 1

# --- CHoCH veto, unless a liquidity sweep explains it (stop-hunt, not a real flip) ---
let chochAgainstUp = smc:CHOCH.active and smc:CHOCH.dir == put
let chochAgainstDown = smc:CHOCH.active and smc:CHOCH.dir == call
let sweepAgainstUp = smc:LIQUIDITY_SWEEP.active and smc:LIQUIDITY_SWEEP.dir == put
let sweepAgainstDown = smc:LIQUIDITY_SWEEP.active and smc:LIQUIDITY_SWEEP.dir == call
let chochVetoUp = chochAgainstUp and not sweepAgainstUp
let chochVetoDown = chochAgainstDown and not sweepAgainstDown

let smcUp = smc.dir == call
let smcDown = smc.dir == put

let bullPattern = candle('Hammer', call).active or candle('Bullish Engulfing', call).active
let bearPattern = candle('Shooting Star', put).active or candle('Bearish Engulfing', put).active

let exp2Up = nextExpiry:2.direction == call and nextExpiry:2.value > 0.5
let exp2Down = nextExpiry:2.direction == put and nextExpiry:2.value > 0.5

let respOk = rr >= 1.0

call when trending and trendDir == 1 and pullbackDown and smcUp and bosConfirmedUp and bosHeldUp and not chochVetoUp and respOk and bullPattern and exp2Up and gate(0.55, payout.value, 0.0)
put when trending and trendDir == -1 and pullbackUp and smcDown and bosConfirmedDown and bosHeldDown and not chochVetoDown and respOk and bearPattern and exp2Down and gate(0.55, payout.value, 0.0)

confidence = 62
expiry = 2
`,
  },
  {
    // #16 - the strategy vet's own answer to "the ultimate strategy". A thin
    // MSL wrapper over the 'calibrated-edge' builtin (analytics/
    // calibratededge.ts - read its header for the measured rationale), so
    // Meta Trader and Omni Trader - which only ever trade a meta: spec - can
    // run it too. Two things only the wrapper can do: feed the pair's REAL
    // live payout into the breakeven gate (the builtin's own payoutPct is a
    // fixed param), and state the series-depth limit honestly: a live MSL
    // script sees the last 240 closed bars (scriptResolver), so the window
    // is set to 230 here - the Bots / Auto-Trader path runs the builtin
    // directly on 1500 bars with its full 600-bar window and is the
    // stronger way to run it.
    id: 'meta:builtin-calibrated-edge',
    name: 'Builtin: Calibrated Regime Edge (payout-proven, self-calibrating)',
    script: `
configure strategy.calibrated-edge.payoutPct = if(payout.value > 0, payout.value * 100, 85)
configure strategy.calibrated-edge.window = 230
configure strategy.calibrated-edge.zConf = 2
configure strategy.calibrated-edge.horizon = 1
call when builtinSig('calibrated-edge', call).active
put when builtinSig('calibrated-edge', put).active
confidence = 70
expiry = 1
`,
  },
  {
    id: 'meta:builtin-brain-fib-adaptive',
    name: 'Brain 1: adaptive Fibonacci levels + SMC / candle confirmation',
    script: `
# BRAIN STRATEGY 1 - adaptive Fibonacci levels with SMC + candlestick confirmation.
# It adapts to the market: the regime picks the playbook, Fibonacci finds the level, SMC and candles must confirm it.
#   trending  -> buy / sell the PULLBACK into the 38.2 / 50 / 61.8 retracement of the leg Fibonacci is drawn on
#   ranging   -> fade the range EDGE (price at the extreme of the leg that defines the range)
#   noise / unreadable / frantic volatility -> no trade
let ready = fib.ok() and signal.ok() and vol.ok() and stat.ok()
# regime: a clean linear trend over the last 100 bars (regression R-squared) with its slope, else the Signal clock's ranging read
let trendStrong = stat.regR2(100) >= 0.5
let trendUp = trendStrong and stat.regSlope(100) > 0
let trendDown = trendStrong and stat.regSlope(100) < 0
let ranging = signal.ranging() and not trendStrong
# not frantic: ATR(5)/ATR(30) is not blowing out
let calm = vol.ratio() < 2

# the leg Fibonacci is drawn on must be worth trading and still fresh
let legOk = fib.legAtr() >= 2.5 and fib.age() <= 40
let legUp = fib.dir() == 1
let legDown = fib.dir() == -1

# the level: price inside the 38.2 - 61.8 retracement zone of that leg (with ~5% tolerance), or sitting at the leg's end for the range fade
let onKey = fib.pos() >= 0.33 and fib.pos() <= 0.68
let atLegEnd = fib.pos() <= 0.15

# confirmation 1 - SMC structure leans the same way
let smcUp = signal.smcLean() == 1
let smcDown = signal.smcLean() == -1

# confirmation 2 - the candlestick reader (the shared pattern library: hammer, engulfing, stars, piercing, dark cloud ...) agrees
let bullCandle = signal.candleLean() == 1
let bearCandle = signal.candleLean() == -1

# trending playbook: with the trend, at a key level, confirmed
let trendCall = trendUp and legUp and onKey and smcUp and bullCandle
let trendPut = trendDown and legDown and onKey and smcDown and bearCandle

# ranging playbook: against the edge, confirmed. leg up + price at its end = range top (fade it), leg down + at its end = range bottom
let rangeCall = ranging and legDown and atLegEnd and smcUp and bullCandle
let rangePut = ranging and legUp and atLegEnd and smcDown and bearCandle

call when ready and legOk and calm and (trendCall or rangeCall)
put when ready and legOk and calm and (trendPut or rangePut)
confidence = 60
`,
  },
  {
    id: 'meta:builtin-kalman-ou-reversion',
    name: 'Kalman-OU mean reversion (fade a significant stretch)',
    script: `
# Kalman-OU mean reversion: fade a statistically significant stretch, only when the market is demonstrably mean-reverting
let ready = ou.ok() and stat.ok()
let z = ou.z()
# regime gate: a REAL reversion test (Dickey-Fuller t >= 2.86), a half-life short enough to pay inside an expiry,
# a variance ratio under 1 (steps partly undo each other) and no clean one-way trend
let reverts = ou.dfSignificant()
let fastEnough = ou.halfLife() >= 2 and ou.halfLife() <= 20
let vrOk = stat.varianceRatio() < 0.95
let notTrending = stat.regR2(100) < 0.5
let gate = ready and reverts and fastEnough and vrOk and notTrending
# trigger: price far from the Kalman fair value
let stretchedDown = z <= -2
let stretchedUp = z >= 2
# do not catch a falling knife: the last closed bar must already be turning back toward fair value
let last = ohlc(-1)
let turnUp = last.c > last.o
let turnDown = last.c < last.o
call when gate and stretchedDown and turnUp
put when gate and stretchedUp and turnDown
confidence = clamp(55 + 8 * (abs(z) - 2) + 4 * (0.95 - stat.varianceRatio()) * 10, 55, 80)
`,
  },
  {
    id: 'meta:builtin-pv-confirm-absorb',
    name: 'PV 1: volume-confirmed moves / absorption fade',
    script: `
# PV 1: trade what volume CONFIRMS, fade what it does not. Silent on any feed without real volume (OTC / flat).
let ready = pv.ok() and pv.volumeOk()
let atr = ind.atr(14)[-1]
let moveAtr = (ohlc(-1).c - ohlc(-6).c) / atr
# is volume in this window tied to the SIZE of moves, and is it heavier now than just before?
let tracksMoves = pv.corrAbs(30) >= 0.2
let loud = pv.relVol(30) >= 1.1
let tilt = pv.tilt(10)
# playbook 1 - confirmed move: price moved >= 0.8 ATR over 5 bars, the volume leaned the same way and is rising -> follow it
let followUp = moveAtr >= 0.8 and tilt >= 0.35
let followDown = moveAtr <= -0.8 and tilt <= -0.35
# playbook 2 - absorption: an extended move (>= 1.2 ATR) whose volume is NOT behind it and whose last bar shows heavy effort for little result -> fade it
let absorbed = pv.effort() >= 1.8 and abs(tilt) < 0.15
let fadeUp = moveAtr >= 1.2 and absorbed
let fadeDown = moveAtr <= -1.2 and absorbed
call when ready and ((tracksMoves and loud and followUp) or fadeDown)
put when ready and ((tracksMoves and loud and followDown) or fadeUp)
confidence = clamp(52 + 10 * abs(tilt) + 6 * (pv.corrAbs(30) - 0.2), 52, 70)
`,
  },
  {
    id: 'meta:builtin-alchemist',
    name: 'Alchemist: MSNR rejection + CRT sweep + SMC / Fibonacci OTE',
    script: `
# THE ALCHEMIST - Malaysian S&R (MSNR) + Candle Range Theory (CRT) + Smart Money Concepts + Fibonacci.
#   MSNR  : the latest bar wicked into a FRESH closing-price level (A = resistance, V = support) and closed back on the original side
#   CRT   : the same bar swept one side of candle 1's range and closed back inside it (manipulation), the reversal is the other way
#   SMC   : the Signal clock's SMC reader leans the same way
#   FIB   : price sits in the 62 - 79% OTE retracement zone of the leg Fibonacci is drawn on, in the same direction
# Core (MSNR + CRT) is required; SMC and OTE raise the confidence (72 with one of them, 85 with both).
# HONESTY: no edge has been shown on real data (US2000 1m, 84 trades: 54.8% at 1 bar, 95% lower bound 44%, break-even 54.1%).
let ready = msnr.ok() and crt.ok() and signal.ok() and fib.ok(30)
let oteUp = fib.dir(30) == 1 and fib.pos(30) >= 0.62 and fib.pos(30) <= 0.79
let oteDown = fib.dir(30) == -1 and fib.pos(30) >= 0.62 and fib.pos(30) <= 0.79
let bull = ready and msnr.rejected() == 1 and crt.dir() == 1
let bear = ready and msnr.rejected() == -1 and crt.dir() == -1
let bullBoth = bull and signal.smcLean() == 1 and oteUp
let bearBoth = bear and signal.smcLean() == -1 and oteDown
let bullOne = bull and (signal.smcLean() == 1 or oteUp)
let bearOne = bear and (signal.smcLean() == -1 or oteDown)
call when bullOne
put when bearOne
confidence = 72 + 13 * (bullBoth or bearBoth)
`,
  },
  {
    id: 'meta:builtin-alchemist-htf',
    name: 'Alchemist HTF: 5m CRT bias + MSNR rejection on the chart timeframe',
    script: `
# ALCHEMIST, higher-timeframe variant: the 5m candle range gives the bias (it swept one side and closed back inside), the chart timeframe gives the
# entry (a rejection of a fresh MSNR closing-price level in the same direction). Needs the chart timeframe to divide 5m (30s, 1m, 5m is chart itself -> use 1m or lower).
# HONESTY: no edge shown on US2000 1m (117 trades: 51.3% at 1 bar, 95% lower bound 42%, break-even 54.1%).
let ready = msnr.ok() and crt.ok("5m")
call when ready and crt.dir("5m") == 1 and msnr.rejected() == 1
put when ready and crt.dir("5m") == -1 and msnr.rejected() == -1
confidence = 65
`,
  },
  {
    id: 'meta:builtin-ff-gold-follow',
    name: 'Builtin: Forex Factory signal -> close past its price (live only)',
    script: `
# Forex Factory SIGNAL -> wait for a candle to CLOSE in its favour -> trade. One trader is enough.
#   1. SIGNAL  : ONLY the newest trade OPENED on Forex Factory's public feed for this pair, and only if it is no older than 'maxWaitMin' minutes (default 3). Older ones are never used. Its direction (buy / sell) and the PRICE it was opened at are noted.
#   2. CONFIRM : we do not copy it. We wait for our own candle to CLOSE past that price: a BUY signal needs a closed candle ABOVE the signal price, a SELL signal a closed candle BELOW it
#                ('marginPct' can ask for a little more distance, as a percent of the price, so one setting fits every pair). No close in its favour inside the wait window = the signal simply expires.
#   3. TRADE   : the trade is called on that close, and the signal is SPENT (ff.claim): every Forex Factory event on this pair is ignored until the trade's expiry is over, so nothing
#                re-triggers or flips us while it runs. The bot's own cooldown / max-open (keep max open = 1) then decide when we can go again.
# Works on closed candles: run it in an Autopilot bot (live mode not needed) or the Meta Trader. Live only: ff.* has no history, so a backtest errors on purpose.
# CAUTION: the signal price is the trader's BROKER price. IQ Option's quote can differ slightly (a few cents on gold), so a close that is only just past the price is a noisy test: use 'marginPct' (0.01 = 0.01% of the price, about 36 cents on gold at 3600).
# A signal that a gate blocks (cooldown / payout floor) is still spent. A manual Evaluate of the saved strategy spends it too; the Test button does not.

input maxWaitMin = 3 min 1 max 30 "Newest signal only: ignored once it is older than this many minutes"
input marginPct = 0 min 0 max 2 "Close must be past the signal price by this many percent of the price"
input expiryMin = 3 min 1 max 15 "Expiry (minutes); also how long new signals are ignored after a trade"

let sig = ff.signal(maxWaitMin)
let sp = ff.signalPrice(maxWaitMin)
let c = px.close[-1]
let buyNow = ff.ok() and sig == 1 and sp > 0 and c > sp * (1 + marginPct / 100)
let sellNow = ff.ok() and sig == -1 and sp > 0 and c < sp * (1 - marginPct / 100)

call when buyNow
put when sellNow
if buyNow or sellNow
  ff.claim(expiryMin)
end
confidence = 70
expiry = expiryMin
`,
  },
  {
    id: 'meta:builtin-ff-eurusd-follow',
    name: 'Builtin: Forex Factory signal -> close past its price, EURUSD sizing (live only)',
    script: `
# EURUSD version of ff-gold-follow (same logic, margin default sized for forex). Forex Factory SIGNAL -> wait for a candle to CLOSE in its favour -> trade. One trader is enough.
#   1. SIGNAL  : ONLY the newest trade OPENED on Forex Factory's public feed for this pair, and only if it is no older than 'maxWaitMin' minutes (default 3). Older ones are never used. Its direction (buy / sell) and the PRICE it was opened at are noted.
#   2. CONFIRM : we do not copy it. We wait for our own candle to CLOSE past that price: a BUY signal needs a closed candle ABOVE the signal price, a SELL signal a closed candle BELOW it
#                ('marginPct' can ask for a little more distance, as a percent of the price, so one setting fits every pair). No close in its favour inside the wait window = the signal simply expires.
#   3. TRADE   : the trade is called on that close, and the signal is SPENT (ff.claim): every Forex Factory event on this pair is ignored until the trade's expiry is over, so nothing
#                re-triggers or flips us while it runs. The bot's own cooldown / max-open (keep max open = 1) then decide when we can go again.
# Works on closed candles: run it in an Autopilot bot (live mode not needed) or the Meta Trader. Live only: ff.* has no history, so a backtest errors on purpose.
# CAUTION: the signal price is the trader's BROKER price. IQ Option's quote can differ slightly (a fraction of a pip on EURUSD), so a close that is only just past the price is a noisy test: use 'marginPct' (0.004 = 0.004% of the price, about 0.5 pip on EURUSD at 1.17).
# A signal that a gate blocks (cooldown / payout floor) is still spent. A manual Evaluate of the saved strategy spends it too; the Test button does not.

input maxWaitMin = 3 min 1 max 30 "Newest signal only: ignored once it is older than this many minutes"
input marginPct = 0.004 min 0 max 2 "Close must be past the signal price by this many percent of the price"
input expiryMin = 3 min 1 max 15 "Expiry (minutes); also how long new signals are ignored after a trade"

let sig = ff.signal(maxWaitMin)
let sp = ff.signalPrice(maxWaitMin)
let c = px.close[-1]
let buyNow = ff.ok() and sig == 1 and sp > 0 and c > sp * (1 + marginPct / 100)
let sellNow = ff.ok() and sig == -1 and sp > 0 and c < sp * (1 - marginPct / 100)

call when buyNow
put when sellNow
if buyNow or sellNow
  ff.claim(expiryMin)
end
confidence = 70
expiry = expiryMin
`,
  },
  {
    id: 'meta:builtin-mfb-crowd-heat',
    name: 'Builtin: Myfxbook crowd + heat map + candle (fade or follow, live only)',
    script: `
# Myfxbook CROWD + HEAT MAP + our own candle. Live only (mfb.* has no history), on closed candles: run it in an Autopilot bot (live mode not needed) or the Meta Trader.
#   1. CROWD   : the verified-account community must lean hard one way: at least 'extremePct' percent of the open positions on one side, with at least 'minPos' positions so a thin symbol cannot fake it.
#   2. HEAT    : the Myfxbook heat map must show price already MOVING in the trade's direction over 'heatMins' minutes by at least 'heatMinPct' percent (of the price).
#   3. CANDLE  : our last CLOSED candle must agree (a green one for a call, a red one for a put).
#   FADE (fadeCrowd = 1, the default): trade AGAINST the crowd. Crowd long and price already falling = the crowd is being hurt, so PUT. Crowd short and price already rising = CALL. Retail crowds are often on the wrong side of a move that has started.
#   FOLLOW (fadeCrowd = 0): trade WITH the crowd when price is already moving that way (crowd long, price rising = CALL).
# Pairs: the 30 on Myfxbook's widgets (majors, crosses, XAUUSD, XAGUSD); any other pair reads 0 and never trades. Several pairs in one bot is fine (keep max open = 1).
# A stale feed makes every read 0, so the script stands aside instead of trading on old data. The crowd shares are whole numbers (21% + 78%), the heat map's 5/15/30 minute windows are coarse snapshots.
# This is an idea to MEASURE, not a proven edge: run it on a demo account first.

input extremePct = 70 min 55 max 95 "Crowd share (%) on one side before it counts as lopsided"
input minPos = 1000 min 10 max 100000 "Minimum open community positions on the pair (thin symbols are ignored)"
input fadeCrowd = 1 min 0 max 1 "1 = trade against the crowd, 0 = trade with it"
input heatMins = 15 min 1 max 1440 "Heat-map window (minutes: 1, 5, 15, 30, 60, 240, 1440)"
input heatMinPct = 0.02 min 0 max 2 "Price must have moved at least this many percent over that window, in the trade's direction"
input expiryMin = 5 min 1 max 30 "Expiry (minutes)"

let feedOk = mfb.ok() and mfb.heatOk() and mfb.has()
let crowdLong = mfb.long() >= extremePct
let crowdShort = mfb.short() >= extremePct
let thick = mfb.pos() >= minPos
let moved = mfb.heat(heatMins)
let up = moved >= heatMinPct and px.close[-1] > px.open[-1]
let down = moved <= 0 - heatMinPct and px.close[-1] < px.open[-1]

let fadeCall = fadeCrowd == 1 and crowdShort and up
let fadePut = fadeCrowd == 1 and crowdLong and down
let followCall = fadeCrowd == 0 and crowdLong and up
let followPut = fadeCrowd == 0 and crowdShort and down

call when feedOk and thick and (fadeCall or followCall)
put when feedOk and thick and (fadePut or followPut)
let share = max(mfb.long(), mfb.short())
confidence = 60 + min(20, share - extremePct)
expiry = expiryMin
`,
  },
  {
    id: 'meta:builtin-ff-gold-follow-plus',
    name: 'Builtin: Forex Factory signal + candle + Parabolic SAR + Myfxbook heat (live only)',
    script: `
# Forex Factory SIGNAL -> candle closes past its price -> PARABOLIC SAR agrees -> trade.   (the upgraded ff-gold-follow; works on any pair, gold is just the default sizing)
#   1. SIGNAL  : the newest trade OPENED on Forex Factory's public feed for this pair, no older than 'maxWaitMin' minutes. Its direction and the PRICE it got are noted. 'minTraders' above 1 also asks that many
#                distinct traders to lean the same way ('sharePct' of them), instead of letting one trader decide.
#   2. CANDLE  : our last CLOSED candle must be past that price by a margin: the bigger of 'marginPct' (percent of the price) and 'marginAtr' x ATR(14), so the margin follows how fast the market is moving.
#                With 'freshCandle' on, that candle must also have OPENED after the trader's entry (so a candle that closed before the trade existed can never confirm it): set 'candleMin' to your bot's timeframe in minutes.
#   3. TREND   : Parabolic SAR must be on the trade's side of price: SAR BELOW the last close for a call, ABOVE it for a put ('psarStep' / 'psarMax' are the usual 0.02 / 0.2).
#   4. SECOND OPINION ('useMfb' = 1): the Myfxbook heat map must show price already moving the trade's way over 'heatMins' minutes by at least 'heatMinPct' percent. A crowd that is lopsided AGAINST the trade
#                (retail on the wrong side) adds to the confidence. Needs the Myfxbook feed: with 'useMfb' = 1 a pair Myfxbook does not cover never trades. Set it to 0 to ignore Myfxbook.
#   5. TRADE   : called on that close and the signal is SPENT (ff.claim): Forex Factory events on the pair are ignored until the expiry is over. Confidence runs 60 to 90 with the confirming candle's strength
#                (its body in ATRs), the number of traders on the signal and the crowd bonus, so the bot's minimum-score gate can tell a clean setup from a marginal one.
# Closed candles: run it in an Autopilot bot (live mode not needed) or the Meta Trader, keep max open = 1. Live only: ff.* and mfb.* have no history, so a backtest errors on purpose.
# A signal that a gate blocks (cooldown / payout floor / a suspended instrument) is still spent. A manual Evaluate of the saved strategy spends it too; the Test button does not.

input maxWaitMin = 3 min 1 max 30 "Newest signal only: ignored once it is older than this many minutes"
input minTraders = 1 min 1 max 10 "Distinct Forex Factory traders that must lean the same way (1 = the newest trader alone)"
input sharePct = 70 min 50 max 100 "...and the share of them (%) on the same side, when minTraders is above 1"
input marginPct = 0 min 0 max 2 "Close must be past the signal price by this percent of the price..."
input marginAtr = 0.1 min 0 max 2 "...or by this many ATRs, whichever is bigger"
input freshCandle = 1 min 0 max 1 "1 = the confirming candle must have opened AFTER the trader's entry"
input candleMin = 1 min 1 max 60 "Your bot's timeframe in minutes (used by freshCandle)"
input psarStep = 0.02 min 0.001 max 0.2 "Parabolic SAR step"
input psarMax = 0.2 min 0.02 max 1 "Parabolic SAR maximum"
input useMfb = 1 min 0 max 1 "1 = also require the Myfxbook heat map to agree (needs the Myfxbook feed)"
input heatMins = 15 min 1 max 1440 "Heat-map window in minutes (1, 5, 15, 30, 60, 240, 1440)"
input heatMinPct = 0.01 min 0 max 2 "Price must have moved at least this percent over that window, in the trade's direction"
input crowdPct = 70 min 55 max 95 "A crowd share (%) this lopsided AGAINST the trade adds confidence"
input expiryMin = 3 min 1 max 15 "Expiry (minutes); also how long new signals are ignored after a trade"

let sig = ff.signal(maxWaitMin)
let sp = ff.signalPrice(maxWaitMin)
let age = ff.signalAge(maxWaitMin)
let c = px.close[-1]
let o = px.open[-1]
let atr = ind.atr(14)[-1]
let sar = ind.psar(psarStep, psarMax)[-1]

let need = max(sp * marginPct / 100, marginAtr * atr)
let fresh = freshCandle == 0 or age >= candleMin * 60
let agree = minTraders <= 1 or ff.dir(maxWaitMin, minTraders, sharePct / 100) == sig
let heat = if(useMfb == 1, mfb.heat(heatMins), 0)
let mfbOk = useMfb == 0 or mfb.heatOk()
let heatUp = useMfb == 0 or heat >= heatMinPct
let heatDn = useMfb == 0 or heat <= 0 - heatMinPct

let buyNow = ff.ok() and sig == 1 and sp > 0 and c > sp + need and sar < c and fresh and agree and mfbOk and heatUp
let sellNow = ff.ok() and sig == -1 and sp > 0 and c < sp - need and sar > c and fresh and agree and mfbOk and heatDn

let strength = if(atr > 0, min(abs(c - o) / atr, 1), 0)
let crowdAgainst = useMfb == 1 and ((sig == 1 and mfb.short() >= crowdPct) or (sig == -1 and mfb.long() >= crowdPct))

call when buyNow
put when sellNow
if buyNow or sellNow
  ff.claim(expiryMin)
end
confidence = clamp(60 + 15 * strength + 5 * min(ff.traders(maxWaitMin) - 1, 2) + if(crowdAgainst, 5, 0), 0, 90)
expiry = expiryMin
`,
  },
  {
    id: 'meta:builtin-ff-trader-follow',
    name: 'Builtin: Follow one Forex Factory trader (named or auto-picked best) + SAR (live only)',
    script: `
# FOLLOW ONE FOREX FACTORY TRADER -> candle closes past THEIR price -> Parabolic SAR agrees -> trade.
#   WHO     : set 'follow' to a Forex Factory username (any case) to follow that trader. Leave it empty and the script PICKS: the 'pickRank'-th best trader (1 = best) on this pair, ranked by the closed trades our poller
#             has seen (kept 14 days; see GET /ff_traders for the leaderboard). The ranking score is the Wilson lower bound of the win rate, so a lucky 5-for-5 does not outrank a steady 60-for-80. A trader needs
#             'minTrades' closed trades on this pair in the last 'statsHours' hours to qualify, and 'minWinRate' percent winners.
#   SIGNAL  : ONLY that trader's newest OPEN on the pair, no older than 'maxWaitMin' minutes; their direction and the PRICE they got are noted. Everyone else on the feed is ignored.
#   CONFIRM : the last CLOSED candle must be past their price by the bigger of 'marginPct' (percent of price) and 'marginAtr' x ATR(14) (a BUY needs a close above, a SELL below), must have OPENED after their entry
#             ('freshCandle'; set 'candleMin' to your bot's timeframe in minutes), and Parabolic SAR must be on the trade's side of price ('useSar').
#   TRADE   : called on that close and the signal is SPENT (ff.claim): the pair's Forex Factory events are ignored until the expiry is over. Confidence 55-90 grows with the trader's record and the candle's strength.
# Closed candles: run it in an Autopilot bot (live mode not needed) or the Meta Trader, keep max open = 1. Live only (ff.* has no history, a backtest errors on purpose).
# The record is only what we SAW them close, not their whole history: check traderTrades before trusting a score. A trader with no qualifying record yet simply produces no signal.
# A signal that a gate blocks (cooldown / payout floor / a suspended instrument) is still spent. A manual Evaluate of the saved strategy spends it too; the Test button does not.

input follow = "" "Forex Factory username to follow (empty = pick the best ranked trader on this pair)"
input pickRank = 1 min 1 max 20 "When picking: 1 = the best ranked trader, 2 = the second best, ..."
input minTrades = 5 min 1 max 200 "A trader needs this many closed trades seen on this pair to qualify"
input statsHours = 168 min 1 max 336 "Look-back for the record (hours; 168 = 7 days)"
input minWinRate = 55 min 0 max 100 "Win rate (%) a picked trader must have"
input maxWaitMin = 3 min 1 max 30 "Their newest open is ignored once it is older than this many minutes"
input marginPct = 0 min 0 max 2 "Close must be past their price by this percent of the price..."
input marginAtr = 0.1 min 0 max 2 "...or by this many ATRs, whichever is bigger"
input freshCandle = 1 min 0 max 1 "1 = the confirming candle must have opened AFTER their entry"
input candleMin = 1 min 1 max 60 "Your bot's timeframe in minutes (used by freshCandle)"
input useSar = 1 min 0 max 1 "1 = Parabolic SAR must agree with the direction"
input psarStep = 0.02 min 0.001 max 0.2 "Parabolic SAR step"
input psarMax = 0.2 min 0.02 max 1 "Parabolic SAR maximum"
input expiryMin = 3 min 1 max 15 "Expiry (minutes); also how long new signals are ignored after a trade"

let who = ff.pick(follow, pickRank, minTrades, statsHours)
let trades = ff.traderTrades(who, statsHours)
let winRate = ff.traderWinRate(who, statsHours)
let score = ff.traderScore(who, statsHours)
let qualified = follow != "" or (trades >= minTrades and winRate >= minWinRate)

let sig = if(qualified, ff.traderSignal(maxWaitMin, who), 0)
let sp = ff.traderPrice(maxWaitMin, who)
let age = ff.traderAge(maxWaitMin, who)
let c = px.close[-1]
let o = px.open[-1]
let atr = ind.atr(14)[-1]
let sar = ind.psar(psarStep, psarMax)[-1]

let need = max(sp * marginPct / 100, marginAtr * atr)
let fresh = freshCandle == 0 or age >= candleMin * 60
let sarUp = useSar == 0 or sar < c
let sarDn = useSar == 0 or sar > c

let buyNow = ff.ok() and sig == 1 and sp > 0 and c > sp + need and fresh and sarUp
let sellNow = ff.ok() and sig == -1 and sp > 0 and c < sp - need and fresh and sarDn

let strength = if(atr > 0, min(abs(c - o) / atr, 1), 0)
let record = if(trades > 0, clamp((score - 30) / 3, 0, 15), 0)

call when buyNow
put when sellNow
if buyNow or sellNow
  ff.claim(expiryMin)
end
confidence = clamp(55 + record + 15 * strength, 0, 90)
expiry = expiryMin
`,
  },
  {
    id: 'meta:builtin-ff-gold-live',
    name: 'Builtin: Forex Factory flow + live candle (Omni / live bot)',
    script: `
# Forex Factory flow + LIVE candle confirmation (built for gold, works on any REAL pair Forex Factory shows).
#   1. FLOW    : ff.dir() reads what the distinct traders who OPENED trades on Forex Factory's public Trades feed lean toward over the last 'ffMin' minutes
#                (+1 buy / -1 sell / 0 unclear). The feed is fetched about once a minute and keeps a rolling history, so every look is at most a minute old.
#   2. WATCH   : while the flow says buy (or sell) the script keeps watching the candle that is FORMING right now (live()).
#   3. CONFIRM : it only calls the trade once that live candle has actually moved with the flow - body >= 'bodyAtr' x ATR in that direction, and (optional) the last
#                'tickSec' seconds of real ticks net buying (selling). No follow-through, no trade.
# LIVE ONLY: ff.*, live() and tick.* exist only live, so run it from the Omni Trader (it polls every ~2 s); a backtest / replay errors on purpose.
# Forex Factory is retail flow with no size, so treat this as a filter to MEASURE, not as proof of an edge. The feed service logs what it would have said (GET /ff_eval).

input ffMin = 5 min 1 max 30 "Forex Factory look-back (minutes)"
input minTraders = 2 min 1 max 10 "Traders that must have opened a trade"
input sharePct = 70 min 50 max 100 "% of those openers on one side"
input bodyAtr = 0.35 min 0.05 max 3 "Live candle body must reach this many ATRs"
input useTicks = 1 min 0 max 1 "1 = also require the last seconds of ticks to agree"
input tickSec = 8 min 3 max 30 "Tick window (seconds)"
input expiryMin = 3 min 1 max 15 "Expiry (minutes)"

let flow = ff.dir(ffMin, minTraders, sharePct / 100)
let atr = ind.atr(14)[-1]
let bar = live()
let body = bar.c - bar.o
let tickUp = useTicks == 0 or tick.delta(tickSec) > 0
let tickDn = useTicks == 0 or tick.delta(tickSec) < 0

let buyNow = ff.ok() and flow == 1 and body >= bodyAtr * atr and tickUp
let sellNow = ff.ok() and flow == -1 and (0 - body) >= bodyAtr * atr and tickDn

call when buyNow
put when sellNow
confidence = clamp(60 + 5 * ff.opens(ffMin) + 10 * min(abs(body) / atr, 1), 0, 90)
expiry = expiryMin
`,
  },
]

/** Per direct follow-up ("SMC: FVG, SMC: CRT and so on are not on the
 * other auto bots"): Meta Trader has these 15 individual SMC concepts as
 * dedicated, no-script-needed signalSource entries (SMC_KIND_SOURCE in
 * plugins/metatrader.ts), but Omni Trader, the OS Auto Trader and Bots
 * have no equivalent native source list for them at all - they only ever
 * trade a saved `meta:` spec (Omni), a fixed AutoTraderSource union with
 * no smc entry at all (os-mode.ts), or a strategyId (Bots/autopilot.ts).
 * Rather than bolt a parallel SMC_KIND_SOURCE-style union onto three more
 * engines (three separate surgeries, three separate ways to drift out of
 * sync with this one), this gives each of the 15 concepts the SAME
 * one-line meta-strategy spec Meta Trader's own dedicated source is doing
 * under the hood (`smcNowRead(kind)` -> .dir/.conf, read here via the
 * `smc:<KIND>` bare identifier strategylang.ts already documents) - trade
 * that ONE concept's current-candle read, nothing else - so picking
 * "Builtin: SMC CRT only" as a `meta:` strategyId/metaStrategyId gives
 * Bots, the OS Auto Trader (signalSource: 'meta-strategy') and Omni Trader
 * the exact same single-concept read Meta Trader's "SMC: CRT" dropdown
 * entry already gives it, through the one consumption path all four
 * engines already share - same reasoning as BUILTIN_EXAMPLE_SPECS above,
 * just one concept per spec instead of a combined script. Id convention:
 * meta:builtin-smc-<kind-slug>, matching Meta Trader's own
 * SMC_KIND_SOURCE slugs 1:1 (smc-fvg, smc-crt, ...) so the names line up
 * across both engines. */
const BUILTIN_SMC_CONCEPT_SPECS: { id: string; name: string; script: string }[] = [
  { id: 'meta:builtin-smc-fvg', name: 'Builtin: SMC FVG only', kind: 'FVG' },
  { id: 'meta:builtin-smc-ifvg', name: 'Builtin: SMC IFVG only', kind: 'IFVG' },
  { id: 'meta:builtin-smc-order-block', name: 'Builtin: SMC Order Block only', kind: 'ORDER_BLOCK' },
  { id: 'meta:builtin-smc-breaker-block', name: 'Builtin: SMC Breaker Block only', kind: 'BREAKER_BLOCK' },
  { id: 'meta:builtin-smc-liquidity-sweep', name: 'Builtin: SMC Liquidity Sweep only', kind: 'LIQUIDITY_SWEEP' },
  { id: 'meta:builtin-smc-bos', name: 'Builtin: SMC BOS only', kind: 'BOS' },
  { id: 'meta:builtin-smc-choch', name: 'Builtin: SMC CHoCH only', kind: 'CHOCH' },
  { id: 'meta:builtin-smc-ote', name: 'Builtin: SMC OTE only', kind: 'OTE' },
  { id: 'meta:builtin-smc-krm', name: 'Builtin: SMC KRM only', kind: 'KRM' },
  { id: 'meta:builtin-smc-supply-demand', name: 'Builtin: SMC Supply & Demand only', kind: 'SUPPLY_DEMAND' },
  { id: 'meta:builtin-smc-support-resistance', name: 'Builtin: SMC Support & Resistance only', kind: 'SUPPORT_RESISTANCE' },
  { id: 'meta:builtin-smc-breakout', name: 'Builtin: SMC Breakout only', kind: 'BREAKOUT' },
  { id: 'meta:builtin-smc-crt', name: 'Builtin: SMC CRT only', kind: 'CRT' },
  { id: 'meta:builtin-smc-power-of-3', name: 'Builtin: SMC Power of 3 only', kind: 'POWER_OF_3' },
  { id: 'meta:builtin-smc-silver-bullet', name: 'Builtin: SMC Silver Bullet only', kind: 'SILVER_BULLET' },
].map(({ id, name, kind }) => ({
  id,
  name,
  script: `
call when smc:${kind}.dir == call
put when smc:${kind}.dir == put
confidence = smc:${kind}.conf
`,
}))

export class MetaStrategyService {
  private ctx!: KernelContext
  private market!: MarketDataService
  private specs = new Map<string, MetaStrategySpec>()
  private libPath = join(process.cwd(), 'data', 'meta_strategies.json')
  /** EDITED `input` values per (trader slot, spec): key `${slot}|${specId}`. Only values that differ from the script default are kept, so a changed script default flows through to every slot that never edited it. Survives removing the strategy from a slot and adding it back. */
  private slotInputs = new Map<string, Record<string, MslInputValue>>()
  private inputsPath = join(process.cwd(), 'data', 'meta_inputs.json')
  // Set only for the duration of backtestMeta()'s own replay loop - lets
  // the 'technical'/'reversal' cases below bypass TechnicalService's and
  // ReversalService's wall-clock TTL cache (`{ refresh: true }`), which
  // would otherwise serve the SAME cached row for every simulated bar a
  // real backtest moves through in a few milliseconds of actual wall time.
  private inReplay = false

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use<MarketDataService>('market')
    this.load()
    this.loadInputs()
    setMetaDefResolver((id) => this.asStrategyDef(id))
    // `cnn.*` deep / pooled modes: the kernel's stored candles (up to `until`, so a replay of an older bar asks for the past) and a class-wide pool of peer pairs
    setCnnHistory({
      candles: (asset, sp, limit, until) => {
        const tf = (ALL_TIMEFRAMES as readonly string[]).find((t) => TIMEFRAME_SECONDS[t as Timeframe] === sp) as Timeframe | undefined
        if (!tf) return null
        try {
          const c = this.market.getCandlesDeep(asset, tf, 2200, true).filter((k) => k.time <= until).slice(-limit)
          if (!c.length) return null
          return { time: c.map((k) => k.time), open: c.map((k) => k.open), high: c.map((k) => k.high), low: c.map((k) => k.low), close: c.map((k) => k.close), volume: c.map((k) => k.volume ?? 0) }
        } catch { return null }
      },
      peers: (asset, _sp, n) => {
        const all = this.market.listAssets()
        const me = all.find((a) => a.ticker === asset)
        const otc = !!me?.otc
        return all.filter((a) => a.open && !!a.otc === otc && (!me || a.category === me.category)).map((a) => a.ticker).sort().slice(0, n)
      },
    })
    const seeded = this.seedBuiltinExamples()
    ctx.log('meta-strategy', `meta-strategy library online (${this.specs.size} saved, +${seeded} builtin examples seeded this start, sources: ${META_CONDITION_SOURCES.join('/')})`)
  }

  /** Makes the 15 verified MSL example scripts (examples/msl-examples.md,
   * each one previously only readable as markdown reference text) actually
   * selectable in Bots and the OS Auto Trader, which both already consume
   * `meta:`-prefixed ids from THIS library the moment one exists here - the
   * gap was never on the consumption side, only that nothing had ever
   * called save() for them (per direct instruction: "our builtin meta
   * strategy are not available in bots and in auto trader").
   *
   * Idempotent by id (`meta:builtin-<slug>`) and skip-if-present - never
   * overwrites a spec a user may have since edited under one of these ids,
   * and safe to call on every start() without growing or re-touching
   * updatedTs on specs that are already there. Bodies here are copied
   * verbatim from msl-examples.md's FINAL/corrected text (example #13 is
   * the corrected version, not the original broken one the file itself
   * keeps on record as a do-not-reuse warning). #14/#15 read bare verdict-
   * source identifiers (nextExpiry:5, nextExpiry:2, smc:BOS/CHOCH/
   * LIQUIDITY_SWEEP) - live-only, same as in the examples file, never
   * walked by meta_strategy_backtest. */
  private seedBuiltinExamples(): number {
    let seeded = 0
    for (const ex of [...BUILTIN_EXAMPLE_SPECS, ...BUILTIN_SMC_CONCEPT_SPECS, ...BUILTIN_TV_SPECS] as { id: string; name: string; script: string; supersedes?: string[] }[]) {
      const existing = this.specs.get(normalizeMetaId(ex.id))
      // Skip-if-present, with ONE exception: a stored spec whose script is
      // still, verbatim, an EARLIER builtin text of the same id (listed in
      // `supersedes`) is a known-buggy seed nobody edited - upgrade it in
      // place. Anything the user changed no longer matches and is left alone.
      if (existing && !(ex.supersedes ?? []).some((old) => old.trim() === (existing.script ?? '').trim())) continue
      try {
        this.save({ id: ex.id, name: ex.name, mode: 'all', conditions: [], script: ex.script })
        seeded++
      } catch (err) {
        // a seed script failing to parse is a bug in THIS file, not a
        // reason to crash the service - log it loudly and keep going so
        // the rest still seed.
        this.ctx.log('meta-strategy', `builtin example seed FAILED for ${ex.id}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (seeded) this.persist()
    return seeded
  }

  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.libPath, 'utf8')) as { specs?: MetaStrategySpec[] }
      for (const spec of raw.specs ?? []) this.specs.set(spec.id, spec)
    } catch {
      /* no file yet - start clean */
    }
  }

  private persist(): void {
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      writeFileSync(this.libPath, JSON.stringify({ savedAt: Date.now(), specs: [...this.specs.values()] }))
    } catch {
      /* persistence is best-effort - the in-memory library still works this run */
    }
  }

  // ---------- editable script inputs, per trader slot ----------

  private loadInputs(): void {
    try {
      const raw = JSON.parse(readFileSync(this.inputsPath, 'utf8')) as { slots?: Record<string, Record<string, MslInputValue>> }
      for (const [k, v] of Object.entries(raw.slots ?? {})) if (v && typeof v === 'object') this.slotInputs.set(k, v)
    } catch {
      /* no file yet */
    }
  }

  private persistInputs(): void {
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      writeFileSync(this.inputsPath, JSON.stringify({ savedAt: Date.now(), slots: Object.fromEntries(this.slotInputs) }))
    } catch {
      /* best-effort - the in-memory overrides still work this run */
    }
  }

  /** the `input` lines a saved spec's script declares ([] for a conditions-built spec or a script without inputs) */
  /** True when the saved script reads the forming candle's SUB-MINUTE path (story.sp/ssp, tick.*, timing.*, foot.*): those need live 5s bars / ticks, which only live-polled pairs have, so the
   * engines scan a small pinned set for such a script instead of the whole rotating universe. */
  needsSubMinute(specId: string): boolean {
    const src = this.get(specId)?.script
    // binance.live()/age()/now*() read the Binance bar that is still forming, so a script using them is polled inside the bar like the other sub-minute scripts
    return !!src && /\bstory\.(?:sp|ssp|spText|sspText)\s*\(|\btick\.|\btiming\.|\bfoot\.|\blive\s*\(\s*\)|\bbinance\.(?:live|age|gap|lead[A-Z]\w*|now[A-Z]\w*)\s*\(/.test(src)
  }

  /** true when this saved script (as this slot runs it) reads Binance data: dataSource volume/binance, or any binance.* read. Engines use it to wait for the Binance minute of a just-closed bar. */
  usesBinanceData(specId: string, slot?: string): boolean {
    const spec = this.get(specId)
    if (!spec?.script) return false
    return this.dataSourceFor(spec.script, this.inputsFor(slot, spec.id, spec.script)) !== 'iq' || /\bbinance\.|["']BINANCE:/.test(spec.script)
  }

  /** the script's NUMBER inputs as sweepable strategy params (Optimizer / Walk-Forward ranges). A declared min/max is the range; without one the range is a sensible band around the default. */
  inputParams(specId: string): StrategyParam[] {
    const out: StrategyParam[] = []
    for (const d of this.inputDecls(specId)) {
      if (d.type !== 'number' || typeof d.def !== 'number' || !Number.isFinite(d.def)) continue
      const def = d.def
      const isInt = Number.isInteger(def) && (d.min === undefined || Number.isInteger(d.min)) && (d.max === undefined || Number.isInteger(d.max))
      let min = d.min ?? (def > 0 ? def * 0.25 : def < 0 ? def * 3 : -1)
      let max = d.max ?? (def > 0 ? def * 3 : def < 0 ? def * 0.25 : 1)
      if (isInt) { min = Math.round(min); max = Math.round(max) }
      if (!(max > min)) max = min + 1
      const raw = (max - min) / 20
      const mag = Math.pow(10, Math.floor(Math.log10(raw)))
      const step = isInt ? Math.max(1, Math.round(raw)) : Math.max(mag * Math.round(raw / mag), Number.EPSILON)
      out.push({ key: d.name, label: d.label ?? d.name, type: 'number', min, max, step: Number(step.toPrecision(3)), default: def } as StrategyParam)
    }
    return out
  }

  inputDecls(specId: string): MslInputDecl[] {
    const spec = this.get(specId)
    if (!spec?.script) return []
    const r = listScriptInputs(spec.script)
    return r.ok ? r.inputs : []
  }

  /** what the form shows for one slot + spec: the declared inputs, the values a run will use (script defaults overlaid with this slot's valid edits), the edited ones, and any stale override that was dropped */
  getInputs(slot: string, specId: string): { specId: string; slot: string; declared: MslInputDecl[]; values: Record<string, MslInputValue>; edited: Record<string, MslInputValue>; dropped: string[] } {
    const declared = this.inputDecls(specId)
    const stored = this.slotInputs.get(`${slot}|${normalizeMetaId(specId)}`) ?? {}
    const { values: edited, dropped } = sanitizeInputOverrides(declared, stored)
    const values: Record<string, MslInputValue> = {}
    for (const d of declared) values[d.name] = d.name in edited ? edited[d.name] : d.def
    return { specId: normalizeMetaId(specId), slot, declared, values, edited, dropped }
  }

  /** save edits for one slot + spec. `patch` maps input name -> new value, or null to put one back to the script default. Invalid entries are rejected with a reason (nothing partial is stored for them). */
  setInputs(slot: string, specId: string, patch: Record<string, unknown>): ReturnType<MetaStrategyService['getInputs']> & { rejected: string[] } {
    const declared = this.inputDecls(specId)
    const key = `${slot}|${normalizeMetaId(specId)}`
    const next: Record<string, MslInputValue> = { ...sanitizeInputOverrides(declared, this.slotInputs.get(key) ?? {}).values }
    const rejected: string[] = []
    const toCheck: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (v === null) delete next[k]
      else toCheck[k] = v
    }
    const ok = sanitizeInputOverrides(declared, toCheck)
    rejected.push(...ok.dropped)
    for (const d of declared) {
      if (!(d.name in ok.values)) continue
      if (ok.values[d.name] === d.def) delete next[d.name] // same as the script default: nothing to remember
      else next[d.name] = ok.values[d.name]
    }
    if (Object.keys(next).length) this.slotInputs.set(key, next)
    else this.slotInputs.delete(key)
    this.persistInputs()
    return { ...this.getInputs(slot, specId), rejected }
  }

  /** put every input of one slot + spec back to the script defaults */
  resetInputs(slot: string, specId: string): ReturnType<MetaStrategyService['getInputs']> {
    this.slotInputs.delete(`${slot}|${normalizeMetaId(specId)}`)
    this.persistInputs()
    return this.getInputs(slot, specId)
  }

  /** forget everything a slot stored (a deleted bot) */
  clearSlotInputs(slot: string): void {
    let any = false
    for (const k of [...this.slotInputs.keys()]) if (k.startsWith(`${slot}|`)) { this.slotInputs.delete(k); any = true }
    if (any) this.persistInputs()
  }

  /** the valid edits a run for this slot should apply (undefined when there are none) */
  private inputsFor(slot: string | undefined, specId: string, script: string): Record<string, MslInputValue> | undefined {
    if (!slot) return undefined
    const stored = this.slotInputs.get(`${slot}|${normalizeMetaId(specId)}`)
    if (!stored) return undefined
    const decl = listScriptInputs(script)
    if (!decl.ok) return undefined
    const { values } = sanitizeInputOverrides(decl.inputs, stored)
    return Object.keys(values).length ? values : undefined
  }

  list(): MetaStrategySpec[] {
    return [...this.specs.values()].sort((a, b) => (b.updatedTs ?? 0) - (a.updatedTs ?? 0))
  }

  get(id: string): MetaStrategySpec | null {
    return this.specs.get(normalizeMetaId(id)) ?? null
  }

  /** true while a timing.hold of this spec is armed and counting (optionally for one asset+tf) - traders that poll slowly use it to re-check every ~2 s only then */
  hasWaitingHold(specId: string, asset?: string, tf?: string): boolean {
    return hasWaitingHold(asset && tf ? `${specId}|${asset}|${tf}` : specId)
  }

  isValidStrategyId(id: string): boolean {
    return id.startsWith('meta:') && this.specs.has(normalizeMetaId(id))
  }

  /** Public snapshot of the most decision-relevant panel reads for one pair -
   * exposes the same readSource() this service already uses to build Meta-
   * Strategy conditions and MSL script reads, so any OTHER consumer that
   * wants "what do our panels currently say about this pair" (the AI Trader's
   * market-analysis prompt, say) gets the identical reads a human flipping
   * through the panels would see, instead of a second reimplementation that
   * could drift from this one.
   *
   * Includes EACH of the 15 individual SMC concepts on its own (FVG, Order
   * Block, Breaker Block, Liquidity Sweep, BOS, CHoCH, OTE, KRM, Supply/
   * Demand, Support/Resistance, Breakout, CRT, Power of 3, Silver Bullet),
   * not just the aggregate smc/smcNow "did anything agree" reads above - per
   * direct instruction ("what about all the smcs?"). The aggregate reads can
   * hide a concept that's firing a cleaner read than whichever one happened
   * to win the aggregate vote, so the AI Trader's desk gets to see each one
   * by name, the same way Meta Trader's SMC_KIND_SOURCE can target one
   * specific concept instead of only the "any" read.
   *
   * ALSO includes every chart-TYPE source (candle, heikin ashi, volume bars,
   * tpo, iv-hv, line, and the four tick-desk engines) - per direct
   * instruction the AI Trader must see the FULL chart surface ("full tick
   * chart analysis, footprint, OTC footprint, renko, range, line, p&f,
   * heiken ashi, IVHV, volume and so on"), so the desk grid now reads every
   * chart type this OS renders, not just the headline predictors. Only
   * area/baseline stay out - they are the SAME math as 'line' (one close-only
   * reduction, three names) and would just triple one voice in the desk
   * tally; the MSL script map below still exposes them by name. */
  snapshotSources(asset: string, tf: Timeframe): MetaSourceRead[] {
    const sources: MetaConditionSource[] = [
      'oracle', 'hmaRocBullBear', 'momentumScore', 'nextExpiry', 'accute', 'adxPatternBias', 'renko',
      'smc', 'smcNow', 'renkoSmc', 'renkoSmcMajority', 'pointFigure', 'rangeBars',
      'candle', 'heikinAshi', 'volumeBars', 'tick', 'footprint', 'tpo', 'ivHv', 'line',
      'tickSmc', 'tickOracle', 'tickTechnical', 'tickFootprint',
      'technical', 'reversal', 'tempo', 'confluence', 'volArb', 'cointegration', 'effort', 'mrc', 'outcomeMemory', 'pulse', 'spring', 'echo',
    ]
    const base = sources.map((s) => this.readSource(s, asset, tf))
    const perSmcConcept = ALL_SMC_KINDS.map((kind) => this.readSource('smcNow', asset, tf, kind))
    return [...base, ...perSmcConcept]
  }

  /** Save (or overwrite) a spec. Two ways to build one, per direct
   * instruction ("let's create our own strategy language, that we can use
   * to achieve almost everything" instead of hand-written JSON):
   *   - conditions-built (the default, simple path): validates every
   *     condition's source is one META_CONDITION_SOURCES actually
   *     supports, and requires at least one condition - a meta-strategy
   *     with zero conditions can never fire, which is almost certainly a
   *     mistake, not an intentional "always off" spec (use the
   *     auto-trader's own enabled toggle for that).
   *   - script-built: a Meta Strategy Lab script (analytics/
   *     strategylang.ts). Parsed HERE, at save time, not deferred to the
   *     trading loop - a script with a syntax error (or missing the
   *     required "call when"/"put when") is rejected on save so it can
   *     never silently sit there doing nothing once wired into Meta
   *     Trader or the auto-trader.
   * A spec needs exactly one of the two - script, when provided (even as
   * an empty-ish string that still parses), takes priority and conditions
   * become inert history (see evaluate()'s branch below). */
  save(input: {
    id?: string
    name: string
    mode: 'all' | 'any' | 'weighted'
    threshold?: number
    conditions: MetaStrategySpec['conditions']
    script?: string
  }): { ok: boolean; id: string; spec: MetaStrategySpec } {
    const name = String(input.name ?? 'Meta Strategy').slice(0, 60)
    const script = typeof input.script === 'string' && input.script.trim() ? input.script : undefined
    if (script) {
      const parsed = parseStrategyScript(script)
      if (!parsed.ok) throw new Error(`strategy script error: ${parsed.error}`)
      // configure statements: validate the PATHS statically here (values may
      // be dynamic expressions - their ranges are re-checked at every eval,
      // see evaluateScript's two-pass flow). A typo'd knob or unknown
      // strategy id is rejected on save, so it can never sit in the library
      // failing silently every cycle.
      for (const stmt of flattenStmts(parsed.ast.stmts)) {
        if (stmt.kind !== 'configure') continue
        if (stmt.path.startsWith('strategy.')) {
          const rest = stmt.path.slice('strategy.'.length)
          const dot = rest.indexOf('.')
          if (dot <= 0 || dot === rest.length - 1 || rest.slice(dot + 1).includes('.')) throw new Error(`strategy script error: configure ${stmt.path}: expected strategy.<id>.<param> (e.g. strategy.ema-cross.fast = 5)`)
          if (!getStrategy(rest.slice(0, dot))) throw new Error(`strategy script error: configure ${stmt.path}: unknown builtin strategy "${rest.slice(0, dot)}"`)
        } else if (!MSL_READ_CONFIGS[stmt.path]) {
          throw new Error(`strategy script error: configure ${stmt.path}: unknown key - valid: ${Object.keys(MSL_READ_CONFIGS).join(', ')} (or strategy.<id>.<param> for a builtin strategy's params)`)
        }
      }
    } else {
      if (!Array.isArray(input.conditions) || !input.conditions.length) throw new Error('a meta-strategy needs at least one condition (or a strategy script)')
      for (const c of input.conditions) {
        if (!META_CONDITION_SOURCES.includes(c.source as MetaConditionSource)) throw new Error(`unknown condition source "${c.source}" - must be one of ${META_CONDITION_SOURCES.join(', ')}`)
        if (c.direction !== 'call' && c.direction !== 'put' && c.direction !== 'either') throw new Error(`condition direction must be 'call'/'put'/'either', got "${c.direction}"`)
        if (c.source === 'smcNow' && c.smcKind !== undefined && !(ALL_SMC_KINDS as readonly string[]).includes(c.smcKind))
          throw new Error(`unknown smcKind "${c.smcKind}" - must be one of ${ALL_SMC_KINDS.join(', ')}`)
        if (c.source === 'nextExpiry' && c.expiryMin !== undefined && !(EXPIRIES_MIN as readonly number[]).includes(c.expiryMin))
          throw new Error(`nextExpiry expiryMin must be one of ${EXPIRIES_MIN.join('/')} (minutes), got "${c.expiryMin}"`)
        if (c.tickBucketSec !== undefined) {
          if (!['tickSmc', 'tickOracle', 'tickTechnical', 'tickFootprint'].includes(c.source))
            throw new Error(`tickBucketSec is only meaningful on the tick-desk sources (tickSmc/tickOracle/tickTechnical/tickFootprint), not "${c.source}"`)
          const b = Math.round(Number(c.tickBucketSec))
          if (!Number.isFinite(b) || b < 1 || b > 3600) throw new Error(`tickBucketSec must be a whole number of seconds 1..3600, got "${c.tickBucketSec}"`)
          c.tickBucketSec = b
        }
        if (c.op !== undefined && !(['>=', '>', '<=', '<', '==', '!='] as const).includes(c.op))
          throw new Error(`condition op must be one of >=, >, <=, <, ==, !=, got "${c.op}"`)
      }
    }
    const mode = input.mode === 'any' || input.mode === 'weighted' ? input.mode : 'all'
    const id = normalizeMetaId(input.id?.trim() || `meta:${slugify(name)}`)
    const existing = this.specs.get(id)
    const spec: MetaStrategySpec = {
      id,
      name,
      mode,
      threshold: mode === 'weighted' ? Math.max(0, Math.min(100, input.threshold ?? 60)) : undefined,
      conditions: Array.isArray(input.conditions)
        ? input.conditions.map((c) => ({ source: c.source, direction: c.direction, minConfidence: c.minConfidence, weight: c.weight, smcKind: c.smcKind, op: c.op, expiryMin: c.expiryMin, tickBucketSec: c.tickBucketSec }))
        : [],
      script,
      createdTs: existing?.createdTs ?? Date.now(),
      updatedTs: Date.now(),
    }
    this.specs.set(id, spec)
    // `since()`/`streak()` memory is scoped by this spec's OWN id (see
    // evaluateScript's `state.keyPrefix` below) - a re-save (even just
    // editing other statements, not the counters themselves) means the
    // script's logic may have changed underneath those counters, so clear
    // them rather than let an edited script silently resume counting from
    // its previous version's history.
    if (script) clearMslState(id)
    this.persist()
    this.ctx.bus.emit('alert', {
      level: 'success',
      message: `[meta-strategy] "${name}" saved as ${id} (${script ? 'script' : `${mode}, ${spec.conditions.length} condition(s)`})`,
      ts: Math.floor(Date.now() / 1000),
    })
    return { ok: true, id, spec }
  }

  remove(id: string): { ok: boolean; error?: string } {
    const ok = this.specs.delete(normalizeMetaId(id))
    if (ok) this.persist()
    return ok ? { ok } : { ok, error: 'meta-strategy not found' }
  }

  /** Current verdict for ONE condition source on one asset+tf - this is
   * the only place that reaches into the live engines. Returns a 'none'
   * read (never throws) when the underlying service isn't loaded or the
   * pair has too little history - a meta-strategy should fail OPEN into
   * "this condition didn't pass" the same way every other source here
   * does on thin history, not crash the whole evaluation. */
  /** Current Renko trend as a call/put/none read, shared by the 'renko'
   * condition source and the 'renkoSmc' confluence read below - kept as
   * one small helper so both read the exact same bricks the same way. */
  private renkoDirectionRead(asset: string, tf: Timeframe, cfg?: Record<string, number | boolean | string>): { direction: 'call' | 'put' | 'none'; confidence: number; streak: number; trend: 'up' | 'down' | 'none' } {
    const candles = this.market.getCandlesDeep(asset, tf, 300, true)
    const r = renkoBricks(candles, {
      ...(cfgNum(cfg, 'renko.brick') !== undefined ? { brickSize: cfgNum(cfg, 'renko.brick') } : {}),
      ...(cfgNum(cfg, 'renko.atrPeriod') !== undefined ? { atrPeriod: cfgNum(cfg, 'renko.atrPeriod') } : {}),
      ...(cfgNum(cfg, 'renko.atrMult') !== undefined ? { atrMult: cfgNum(cfg, 'renko.atrMult') } : {}),
    })
    if (r.trend === 'none') return { direction: 'none', confidence: 0, streak: 0, trend: 'none' }
    const direction = r.trend === 'up' ? 'call' : 'put'
    const confidence = Math.min(100, 40 + r.streak * 12)
    return { direction, confidence, streak: r.streak, trend: r.trend }
  }

  /** The SMC scan for one asset+tf. LIVE = the shared scan cache (what the SMC panel and Meta Trader read). REPLAY = scanSmc() run directly on the candles visible at the replayed bar (setReplayAsof
   * already hides everything later), 300 bars like the live scan, no cache and no outcome recording - so a backtest sees exactly what the scan would have said then. */
  private smcResult(asset: string, tf: Timeframe): SmcScanResult | null {
    if (this.inReplay) {
      try { return scanSmc(this.market.getCandlesDeep(asset, tf, 300, true)) } catch { return null }
    }
    return this.ctx.use<SmcScanService>('smcScan').scan(asset, tf).result ?? null
  }

  /** The raw micro-tick buffer for one asset (the otc-footprint collector's
   * own per-asset store - sim = the kernel engine's ~1s prints, live = the
   * sidecar's 100ms price-change captures), the SAME buffer every Tick Desk
   * panel reads. Returns null when the collector isn't loaded; every tick-
   * desk source read then reports its honest warming note instead of
   * guessing off candles. */
  private tickBuffer(asset: string): TickPoint[] | null {
    try {
      const ofp = this.ctx.use<OtcFootprintService>('otcFootprint')
      return ofp.ticksFor(asset)
    } catch {
      return null
    }
  }

  /** 'tickTechnical' reduction: pick the pinned bucket's ladder row (or, when
   * unpinned, the best-rated ok bucket - strongest |net| wins, ties favor the
   * FASTER bucket because a newer read is worth more) and turn its
   * strong-buy..strong-sell summary into a call/put/none read with the same
   * 40+net*100 confidence convention the other streak sources use. */
  private tickTechnicalRead(asset: string, bucketSec?: number): { direction: 'call' | 'put' | 'none'; confidence: number; label: string } {
    const ticks = this.tickBuffer(asset)
    if (!ticks) return { direction: 'none', confidence: 0, label: 'tick technical: no tick collector loaded yet' }
    const opts = bucketSec !== undefined ? { bucketsSec: [bucketSec], detailBucketSec: bucketSec } : {}
    const res = computeTickTechnical(ticks, opts)
    const ok = res.buckets.filter((b) => b.ok)
    if (!ok.length) return { direction: 'none', confidence: 0, label: `tick technical: ${res.note ?? 'warming up'}` }
    const netOf = (b: TickTechnicalResult['buckets'][number]) => {
      const total = b.summary.buy + b.summary.sell
      return total > 0 ? (b.summary.buy - b.summary.sell) / total : 0
    }
    const pick = bucketSec !== undefined
      ? ok.find((b) => b.bucketSec === bucketSec)
      : ok.reduce((best, b) => (Math.abs(netOf(b)) > Math.abs(netOf(best)) ? b : best), ok[0])
    if (!pick) return { direction: 'none', confidence: 0, label: `tick technical: ${bucketSec}s bucket still warming up` }
    const net = netOf(pick)
    const rating = pick.summary.rating
    const direction = net >= 0.2 ? 'call' : net <= -0.2 ? 'put' : 'none'
    const cadence = medianTickGapMs(ticks)
    const label = direction === 'none'
      ? `tick technical ${pick.label}: ${rating} (osc ${pick.osc.buy}/${pick.osc.sell}/${pick.osc.neutral}, ma ${pick.mas.buy}/${pick.mas.sell}/${pick.mas.neutral} - neutral band)`
      : `tick technical ${pick.label}: ${rating} (osc ${pick.osc.buy}/${pick.osc.sell}/${pick.osc.neutral}, ma ${pick.mas.buy}/${pick.mas.sell}/${pick.mas.neutral}, net ${(net * 100).toFixed(0)}%${cadence != null ? `, ${cadence}ms cadence` : ''})`
    return { direction, confidence: Math.min(100, Math.round(40 + Math.abs(net) * 100)), label }
  }

  private readSource(source: MetaConditionSource, asset: string, tf: Timeframe, smcKind?: string, expiryMin?: number, tickBucketSec?: number, cfg?: Record<string, number | boolean | string>): MetaSourceRead {
    const none = (label: string): MetaSourceRead => ({ source, direction: 'none', confidence: 0, label })
    try {
      switch (source) {
        case 'oracle': {
          const oracle = this.ctx.use<NextCandleService>('nextcandle')
          const pred = oracle.predict(asset, tf)
          if (!pred || pred.direction === 'none') return none('Oracle: no lean')
          return { source, direction: pred.direction, confidence: pred.confidence, label: `Oracle ${pred.direction.toUpperCase()} ${pred.confidence.toFixed(0)}%` }
        }
        case 'hmaRocBullBear': {
          const oracle = this.ctx.use<NextCandleService>('nextcandle')
          const alt = oracle.predict(asset, tf)?.altPrediction
          if (!alt || alt.direction === 'none') return none('HMA/ROC/Bull-Bear: no lean')
          return { source, direction: alt.direction, confidence: alt.strength, label: `HMA/ROC/Bull-Bear ${alt.direction.toUpperCase()} ${alt.strength.toFixed(0)}%` }
        }
        case 'momentumScore': {
          const oracle = this.ctx.use<NextCandleService>('nextcandle')
          const mom = oracle.predict(asset, tf)?.momentumPrediction
          if (!mom || mom.direction === 'none') return none('Momentum Score: no lean')
          return { source, direction: mom.direction, confidence: mom.strength, label: `Momentum Score ${mom.direction.toUpperCase()} ${mom.strength.toFixed(0)}%` }
        }
        case 'nextExpiry': {
          // The Next-Expiry Oracle's own fused read (plugins/nextexpiry.ts),
          // same data its panel renders. Minute-native by design - the ladder
          // is 1/2/3/5/15 minutes over the 1m base - so this read
          // deliberately ignores the condition's tf exactly the way its own
          // panel and global board do. Two shapes:
          //   - expiryMin set -> that specific rung's LIVE read; a rung still
          //     warming up (ok:false) or sitting in its deadband (direction
          //     'none') reads as none - a warming rung makes no claim, so a
          //     meta condition pinned to it cannot pass, never guesses.
          //   - expiryMin unset -> the oracle's single best pick, which the
          //     ENGINE already gated (pWin >= 0.56 AND confidence >= 25, else
          //     honest null = "wait" -> none). No second gate here on
          //     purpose: duplicating floors would just drift from the panel.
          const expiryOracle = this.ctx.use<NextExpiryService>('nextexpiry')
          const pred = expiryOracle.predict(asset)
          if (!pred) return none('Expiry oracle: no read (thin 1m history)')
          if (expiryMin !== undefined) {
            const rung = pred.rows.find((r) => r.expiry === expiryMin)
            if (!rung || !rung.ok) return none(`Expiry oracle ${expiryMin}m: warming up`)
            if (rung.direction === 'none') return none(`Expiry oracle ${expiryMin}m: ${rung.note}`)
            return { source, direction: rung.direction, confidence: rung.confidence, value: rung.pWin, label: `Expiry ${expiryMin}m ${rung.direction.toUpperCase()} ${rung.confidence.toFixed(0)}% (pWin ${(rung.pWin * 100).toFixed(0)}%)` }
          }
          if (!pred.best) return none(`Expiry oracle: wait - ${pred.note}`)
          return { source, direction: pred.best.direction, confidence: pred.best.confidence, value: pred.best.pWin, label: `Expiry oracle ${pred.best.expiry}m ${pred.best.direction.toUpperCase()} ${pred.best.confidence.toFixed(0)}% (pWin ${(pred.best.pWin * 100).toFixed(0)}%)` }
        }
        case 'nextExpiryBest': {
          // VALUE-ONLY companion to 'nextExpiry' above - same fused best
          // pick, but .value is WHICH rung (minutes) was picked, not pWin.
          // See MetaConditionSource's own doc comment for why this gets its
          // own source rather than overloading nextExpiry's .value field.
          const expiryOracle = this.ctx.use<NextExpiryService>('nextexpiry')
          const pred = expiryOracle.predict(asset)
          if (!pred?.best) return none(pred ? `Expiry oracle: wait - ${pred.note}` : 'Expiry oracle: no read (thin 1m history)')
          return {
            source,
            direction: pred.best.direction,
            confidence: pred.best.confidence,
            value: pred.best.expiry,
            label: `Expiry oracle's best pick is the ${pred.best.expiry}m rung (${pred.best.direction.toUpperCase()} ${pred.best.confidence.toFixed(0)}%)`,
          }
        }
        case 'adxPatternBias': {
          // The ADX/DI + Pattern Bias panel's own read: same fitAdxPatternBias
          // call (400 candles, period 14, one-rung-up HTF veto) index.ts's
          // scanAdxPatternBias makes, same row rule - a direction only when
          // the panel's `qualifies` bar clears.
          const market = this.ctx.use<MarketDataService>('market')
          const candles = market.getCandlesDeep(asset, tf as never, 400, true)
          if (candles.length < 60) return none('ADX/Pattern: warming up, not enough bars')
          const htf = higherTimeframe(tf as Timeframe)
          let higherCandles: Candle[] | undefined
          if (htf) {
            try { higherCandles = market.getCandlesDeep(asset, htf as never, 120, true) } catch { higherCandles = undefined }
          }
          const fit = fitAdxPatternBias(candles, 14, PATTERN_BIAS_LOOKBACK, higherCandles)
          if (!fit) return none('ADX/Pattern: thin history')
          const dir: 'call' | 'put' | null = fit.qualifies ? (fit.direction === 'bullish' ? 'call' : fit.direction === 'bearish' ? 'put' : null) : null
          if (!dir) return { source, direction: 'none', confidence: 0, value: fit.composite, label: `ADX/Pattern not qualifying (ADX ${fit.adx.toFixed(0)}, composite ${fit.composite.toFixed(1)})` }
          return { source, direction: dir, confidence: Math.min(100, Math.round(50 + Math.abs(fit.composite) * 5)), value: fit.composite, label: `ADX/Pattern ${dir.toUpperCase()} (ADX ${fit.adx.toFixed(0)}, +DI ${fit.plusDI.toFixed(0)}/-DI ${fit.minusDI.toFixed(0)}, composite ${fit.composite.toFixed(1)}${fit.topPattern ? `, ${fit.topPattern}` : ''})` }
        }
        case 'regimeBoard':
        case 'regimeBoardRank': {
          // The Regime tab's whole-universe board: which list THIS pair is on and its rank there (same lists the panel renders).
          const lk = this.regimeBoardLookup(asset, tf)
          if (!lk) return none('Regime board: no read for this pair yet')
          const dir: 'call' | 'put' | 'none' = lk.kind === 'trend-up' ? 'call' : lk.kind === 'trend-down' ? 'put' : 'none'
          return { source, direction: dir, confidence: dir === 'none' ? 0 : Math.round(lk.score), value: lk.rank, label: lk.rank ? `Regime board: ${lk.kind} #${lk.rank} of ${lk.size} (score ${lk.score.toFixed(0)}, ${lk.classified} pairs classified)` : `Regime board: ${asset} is unlisted on ${tf}` }
        }
        case 'bestPairs':
        case 'bestPairsRank': {
          // The Signal tab's Best pairs board: this pair's row on SignalService.best()'s leaderboard (same list the panel renders, top 12 of the Regime shortlist run through the Signal clock).
          const board = this.ctx.use<SignalService>('signal').best(tf)
          if (!board.ok) return none(`Best pairs: ${board.error}`)
          const idx = board.leaderboard.findIndex((r) => r.asset === asset)
          if (idx < 0) return { source, direction: 'none', confidence: 0, value: 0, label: `Best pairs: ${asset} is not on the board (${board.leaderboard.length} listed)` }
          const row = board.leaderboard[idx]
          const dir: 'call' | 'put' | 'none' = row.action === 'buy' ? 'call' : row.action === 'sell' ? 'put' : 'none'
          const rank = idx + 1
          return { source, direction: dir, confidence: dir === 'none' ? 0 : Math.round(row.strength), value: source === 'bestPairsRank' ? rank : row.needle, label: `Best pairs #${rank}: ${row.action.toUpperCase()} (needle ${row.needle.toFixed(0)}, strength ${row.strength.toFixed(0)}, ${row.regime}, ${row.setup})` }
        }
        case 'accute': {
          const accute = this.ctx.use<AccuteService>('accute')
          const sig = accute.signal(asset, tf)
          if (!sig.ok || sig.direction === 'none') return none('Accute: no lean')
          return { source, direction: sig.direction, confidence: sig.confidence, label: `Accute ${sig.direction.toUpperCase()} ${sig.confidence.toFixed(0)}%` }
        }
        case 'renko': {
          // Renko has no native 0-100 confidence - streak length is the
          // honest proxy (a 1-brick flip is barely a lean, a long streak
          // reads as conviction), same scaling AccuteRenkoRead's own label
          // implies without putting a number on it. Capped at 10 bricks:
          // deeper streaks all read the same "committed trend" story.
          // `.value` = the SIGNED streak (+up/-down) so an MSL script can
          // threshold raw commitment (renko.value >= 3) without re-parsing
          // the label.
          const r = this.renkoDirectionRead(asset, tf, cfg)
          if (r.direction === 'none') return none('Renko: no bricks painted yet')
          const signedStreak = r.direction === 'call' ? r.streak : -r.streak
          return { source, direction: r.direction, confidence: r.confidence, value: signedStreak, label: `Renko ${r.streak} ${r.trend.toUpperCase()} brick(s)${cfg ? ' [configured]' : ''}` }
        }
        case 'smc': {
          const summary = this.smcResult(asset, tf)?.summary
          if (!summary || summary.direction === 'none') return none('SMC: no lean')
          return { source, direction: summary.direction, confidence: summary.confidence, label: `SMC ${summary.direction.toUpperCase()} ${summary.confidence.toFixed(0)}%` }
        }
        case 'smcNow': {
          // "any of the smcs" per direct instruction - the aggregate "now"
          // read (every concept except Support & Resistance, barsAgo===0
          // only - same read Meta Trader's plain 'smc' source trades) by
          // default, or ONE concept via this condition's smcKind field,
          // same smcNowRead() both share (analytics/smc.ts).
          const scanned = this.smcResult(asset, tf)
          if (!scanned) return none('SMC now: no scan result yet')
          const kind = smcKind && (ALL_SMC_KINDS as readonly string[]).includes(smcKind) ? (smcKind as (typeof ALL_SMC_KINDS)[number]) : undefined
          const read = smcNowRead(scanned, kind)
          if (read.direction === 'none') return none(`SMC now${kind ? ` (${kind})` : ''}: ${read.note}`)
          return { source, direction: read.direction, confidence: read.confidence, label: `SMC now${kind ? ` ${kind}` : ''} ${read.direction.toUpperCase()} - ${read.note}` }
        }
        case 'ict': {
          // Splits the SAME scan 'smc'/'smcNow' above already read into just
          // the ICT-originated concepts (analytics/chartindicators.ts's
          // ICT_KINDS, reused here rather than redefined) - never re-scans.
          const scannedI = this.smcResult(asset, tf)
          if (!scannedI) return none('ICT: no scan result yet')
          const row = voteForKindSet(scannedI, ICT_KINDS, 'ict', 'ICT')
          if (row.direction === 'none') return none(`ICT: ${row.note}`)
          return { source, direction: row.direction, confidence: row.confidence, label: `ICT ${row.direction.toUpperCase()} - ${row.note}` }
        }
        case 'pointFigure': {
          // "not just renko, p&f, range and all others as we see fit" per
          // direct instruction - Point & Figure has no native streak the
          // way Renko/range bars do (a column grows by boxes, not bars),
          // so the confidence proxy is the current column's own box count,
          // same `40 + n*12` capped-100 scaling convention as Renko -
          // more boxes painted in the live column reads as more committed
          // than a column that just flipped.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const pf = pointFigure(candles, {
            ...(cfgNum(cfg, 'pf.boxSize') !== undefined ? { boxSize: cfgNum(cfg, 'pf.boxSize') } : {}),
            ...(cfgNum(cfg, 'pf.atrPeriod') !== undefined ? { atrPeriod: cfgNum(cfg, 'pf.atrPeriod') } : {}),
            ...(cfgNum(cfg, 'pf.atrMult') !== undefined ? { atrMult: cfgNum(cfg, 'pf.atrMult') } : {}),
            ...(cfgNum(cfg, 'pf.reversalBoxes') !== undefined ? { reversalBoxes: cfgNum(cfg, 'pf.reversalBoxes') } : {}),
          })
          if (!pf.lastDir) return none('Point & Figure: no column painted yet')
          const direction = pf.lastDir === 'X' ? 'call' : 'put'
          const liveBoxes = pf.columns.length ? pf.columns[pf.columns.length - 1].boxes : 0
          const confidence = Math.min(100, 40 + liveBoxes * 12)
          const breakout = pf.pattern && pf.pattern.direction === direction ? ` - ${pf.pattern.name}` : ''
          return { source, direction, confidence, value: direction === 'call' ? liveBoxes : -liveBoxes, label: `P&F ${pf.lastDir} column, ${liveBoxes} box(es)${breakout}` }
        }
        case 'rangeBars': {
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const rb = rangeBars(candles, {
            ...(cfgNum(cfg, 'range.range') !== undefined ? { range: cfgNum(cfg, 'range.range') } : {}),
            ...(cfgNum(cfg, 'range.atrPeriod') !== undefined ? { atrPeriod: cfgNum(cfg, 'range.atrPeriod') } : {}),
            ...(cfgNum(cfg, 'range.atrMult') !== undefined ? { atrMult: cfgNum(cfg, 'range.atrMult') } : {}),
          })
          if (rb.trend === 'none') return none('Range bars: no bars painted yet')
          const direction = rb.trend === 'up' ? 'call' : 'put'
          const confidence = Math.min(100, 40 + rb.streak * 12)
          return { source, direction, confidence, value: direction === 'call' ? rb.streak : -rb.streak, label: `Range bars ${rb.streak} ${rb.trend.toUpperCase()} bar(s)` }
        }
        case 'candle':
        case 'bar': {
          // "support all charts" per direct instruction - 'bar' is the SAME
          // OHLC data as 'candle' (just rendered differently, no distinct
          // math), so both share the chart-engine committee's own
          // candleVote via engineVoteSingle('candle', ...) - the identical
          // math the Signal Panel/Oracle "chart engines" driver already
          // uses, not a reimplementation.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const vote = engineVoteSingle('candle', candles)
          if (vote.dir === 0) return none(`${source === 'bar' ? 'Bar' : 'Candle'}: no lean - ${vote.note}`)
          const direction = vote.dir === 1 ? 'call' : 'put'
          const confidence = Math.round(Math.min(1, Math.max(0, vote.weight)) * 100)
          return { source, direction, confidence, label: `${source === 'bar' ? 'Bar' : 'Candle'} ${direction.toUpperCase()} - ${vote.note}` }
        }
        case 'heikinAshi': {
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const vote = engineVoteSingle('heikin', candles)
          if (vote.dir === 0) return none(`Heikin Ashi: no lean - ${vote.note}`)
          const direction = vote.dir === 1 ? 'call' : 'put'
          const confidence = Math.round(Math.min(1, Math.max(0, vote.weight)) * 100)
          return { source, direction, confidence, label: `Heikin Ashi ${direction.toUpperCase()} - ${vote.note}` }
        }
        case 'tick': {
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          // PRECISION FIX: this used to always pass realTicks:null (the
          // close-price proxy fallback, see the type's own doc comment in
          // analytics/metastrategy.ts) - now reuses the SAME tick buffer
          // the tick-desk sources already read, so a warm buffer gets the
          // real transaction-built vote; tickVote's own contract still
          // degrades honestly to the close-proxy when the buffer is cold.
          let realTicks: { time: number; price: number }[] | null = null
          try {
            const ofp = this.ctx.use<OtcFootprintService>('otcFootprint')
            const raw = ofp.ticksFor(asset)
            if (raw.length) realTicks = raw.map((t) => ({ time: Math.floor(t.ts / 1000), price: t.price }))
          } catch {
            realTicks = null // collector not loaded - proxy fallback, unchanged behavior
          }
          const vote = tickVote(candles, realTicks)
          if (vote.dir === 0) return none(`Tick: no lean - ${vote.note}`)
          const direction = vote.dir === 1 ? 'call' : 'put'
          const confidence = Math.round(Math.min(1, Math.max(0, vote.weight)) * 100)
          return { source, direction, confidence, label: `Tick ${direction.toUpperCase()} - ${vote.note}` }
        }
        case 'pulse': {
          // Pulse-Vector bars - see analytics/pulsebars.ts's own header and
          // claude/pulse-vector-chart-build.md for the full design
          // rationale. Reuses the SAME real tick buffer 'tick' above pulls
          // from (otcFootprint.ticksFor) - no separate sample, no proxy
          // fallback (unlike 'tick', this engine has no close-price
          // fallback mode at all - it IS a tick engine, so with no real
          // buffer it just reads none honestly rather than faking ticks
          // from candle closes).
          let ticks: { ts: number; price: number }[] = []
          try {
            ticks = this.ctx.use<OtcFootprintService>('otcFootprint').ticksFor(asset) as { ts: number; price: number }[]
          } catch {
            ticks = []
          }
          if (!ticks.length) return none('Pulse: no live tick buffer available')
          const pulse = computePulseBars(ticks, {
            ...(cfgNum(cfg, 'pulse.interval') !== undefined ? { intervalSec: cfgNum(cfg, 'pulse.interval') } : {}),
            ...(cfgNum(cfg, 'pulse.sparseFloor') !== undefined ? { sparseFloor: cfgNum(cfg, 'pulse.sparseFloor') } : {}),
          })
          if (!pulse.bars.length) return none('Pulse: no pulse bars formed yet (too few ticks per micro-interval)')
          const last = pulse.bars[pulse.bars.length - 1]
          if (last.color === 'flat') return none('Pulse: last bar was flat (zero net displacement)')
          const direction = last.displacement > 0 ? 'call' : 'put'
          const accelerating = last.color === 'accel-up' || last.color === 'accel-down'
          const highExhaustion = Number.isFinite(last.exhaustionScore) && last.exhaustionScore >= 0.6
          const confidence = accelerating && !highExhaustion ? 70 : highExhaustion ? 35 : 50
          return {
            source,
            direction,
            confidence,
            value: pulse.trend === 'up' ? pulse.streak : -pulse.streak,
            label: `Pulse ${direction.toUpperCase()} - ${last.color}${last.sparse ? ' (sparse)' : ''}, exhaustion ${Number.isFinite(last.exhaustionScore) ? (last.exhaustionScore * 100).toFixed(0) + '%' : 'n/a'}, ${last.tickCount} ticks/${pulse.intervalSec}s`,
          }
        }
        case 'footprint': {
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const vote = engineVoteSingle('footprint', candles)
          if (vote.dir === 0) return none(`Footprint: no lean - ${vote.note}`)
          const direction = vote.dir === 1 ? 'call' : 'put'
          const confidence = Math.round(Math.min(1, Math.max(0, vote.weight)) * 100)
          return { source, direction, confidence, label: `Footprint ${direction.toUpperCase()} - ${vote.note}` }
        }
        case 'otcFootprint': {
          // REAL print-speed/velocity footprint (analytics/otcfootprint.ts's
          // buildFootprint - the exact pure function plugins/otcfootprint.ts's
          // async footprint() wraps) - called directly here, sync, off
          // whatever ticks are ALREADY buffered, so a condition read never
          // triggers a fresh live pull itself (that stays the async service's
          // job on its own poll cadence; this is best-effort off the
          // existing buffer, same "never block a sync read" rule every
          // other source here already follows).
          const ofp = this.ctx.use<OtcFootprintService>('otcFootprint')
          const ticks = ofp.ticksFor(asset)
          if (!ticks.length) return none('OTC footprint: tick buffer cold')
          const fp = buildFootprint(ticks, { minutes: 30, bucketSec: 60, asset, dataSourceLabel: this.market.mode === 'live' ? 'sidecar-tick-100ms' : 'sim-tick-1s' })
          // reuse otcFootprintVote's own weight scaling (chartsignals.ts) -
          // the SAME function the Chart Signal committee and
          // chartindicators.ts's board use for this exact OtcFpRead shape,
          // rather than re-deriving a confidence formula here.
          const vote = otcFootprintVote({ signal: fp.summary.signal, score: fp.summary.score, netDelta: fp.summary.netDelta, avgSpeedRatio: fp.summary.avgSpeedRatio, buckets: fp.buckets.length })
          if (vote.dir === 0) return none(`OTC footprint: ${vote.note}`)
          return {
            source,
            direction: vote.dir === 1 ? 'call' : 'put',
            confidence: Math.round(Math.min(1, Math.max(0, vote.weight)) * 100),
            value: fp.summary.netDelta,
            label: `OTC footprint ${vote.dir === 1 ? 'CALL' : 'PUT'} - ${vote.note}`,
          }
        }
        case 'baseline': {
          // Real baseline-deviation reduction (analytics/baseline.ts,
          // Section 3/G closeout) - direction = crossing direction when the
          // baseline was JUST crossed this bar (the cleanest, freshest
          // signal), otherwise the plain above/below state; confidence
          // scaled by |deviationPct| (bigger displacement from the
          // baseline = more committed), capped the same 40-100 range every
          // other candle-derived source in this switch already uses.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const bl = computeBaseline(candles)
          if (!bl) return none('baseline: no candles yet')
          if (bl.crossDirection === 0 && bl.deviation === 0) return none('baseline: price sitting right on the baseline, no lean')
          const direction: 'call' | 'put' = bl.crossDirection !== 0 ? (bl.crossDirection === 1 ? 'call' : 'put') : bl.aboveBaseline ? 'call' : 'put'
          const magnitude = Math.min(2, Math.abs(bl.deviationPct) / 0.5) // 0.5% displacement already reads as "fully committed"
          const confidence = Math.min(100, 40 + Math.round(magnitude * 30) + (bl.crossDirection !== 0 ? 10 : 0))
          return { source, direction, confidence, value: bl.deviationPct, label: `Baseline ${direction.toUpperCase()}${bl.crossDirection !== 0 ? ' (just crossed)' : ''} - ${bl.deviation >= 0 ? '+' : ''}${bl.deviation.toFixed(5)} (${bl.deviationPct.toFixed(2)}%) vs baseline ${bl.baseline.toFixed(5)}` }
        }
        case 'line':
        case 'area': {
          // Line/area are the SAME close-only price series, just rendered
          // two ways - no distinct math, so both share one close-trend
          // reduction (baseline now has its own real deviation-based
          // reduction above, see analytics/baseline.ts): closed-candle-count of consecutive
          // closes moving the same direction as the latest close-vs-close
          // delta, scaled by that delta relative to ATR (renkoAtr) so a
          // big move reads as more committed than a one-tick drift, same
          // 40+n*12-capped-100 confidence convention as renko/range/P&F.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          if (candles.length < 3) return none(`${source}: not enough closes yet`)
          let streak = 0
          const lastDelta = candles[candles.length - 1].close - candles[candles.length - 2].close
          if (lastDelta === 0) return none(`${source}: flat close, no lean`)
          const wantUp = lastDelta > 0
          for (let i = candles.length - 1; i > 0; i--) {
            const d = candles[i].close - candles[i - 1].close
            if (d === 0) break
            if (wantUp !== d > 0) break
            streak++
          }
          const atr = renkoAtr(candles)
          const magnitude = Number.isFinite(atr) && atr > 0 ? Math.min(2, Math.abs(lastDelta) / atr) : 0
          const direction = wantUp ? 'call' : 'put'
          const confidence = Math.min(100, 40 + streak * 12 + Math.round(magnitude * 10))
          const label = source === 'line' ? 'Line' : 'Area'
          return { source, direction, confidence, label: `${label} ${streak} closed ${direction.toUpperCase()} bar(s), delta ${lastDelta.toFixed(5)} vs ATR ${Number.isFinite(atr) ? atr.toFixed(5) : 'n/a'}` }
        }
        case 'volumeBars': {
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const vb = volumeBars(candles, cfgNum(cfg, 'volbar.per') !== undefined ? { per: cfgNum(cfg, 'volbar.per') } : {})
          if (vb.degenerate || vb.bars.length < 2) return none('Volume bars: no bars painted yet (or all-zero volume window)')
          let streak = 0
          const bars = vb.bars
          const lastUp = bars[bars.length - 1].close > bars[bars.length - 1].open
          for (let i = bars.length - 1; i >= 0; i--) {
            const up = bars[i].close > bars[i].open
            if (up !== lastUp) break
            streak++
          }
          const direction = lastUp ? 'call' : 'put'
          const confidence = Math.min(100, 40 + streak * 12)
          return { source, direction, confidence, value: direction === 'call' ? streak : -streak, label: `Volume bars ${streak} ${direction.toUpperCase()} bar(s) (${vb.volumeSource})` }
        }
        case 'tpo': {
          // POC-distance reduction: last close ABOVE the Point-of-Control
          // reads as bullish conviction (price trading above fair value),
          // below reads bearish - scaled by distance relative to the value
          // area's own width so a close just outside POC reads weaker than
          // one well outside the whole value area.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const tpo = computeTpo(candles, {
            ...(cfgNum(cfg, 'tpo.periodSec') !== undefined ? { periodSec: cfgNum(cfg, 'tpo.periodSec') } : {}),
            ...(cfgNum(cfg, 'tpo.binCount') !== undefined ? { binCount: cfgNum(cfg, 'tpo.binCount') } : {}),
          })
          if (tpo.poc === null) return none('TPO: no profile built yet (window too thin)')
          const lastClose = candles[candles.length - 1].close
          const delta = lastClose - tpo.poc
          if (delta === 0) return none('TPO: close sitting right on POC, no lean')
          const vaWidth = tpo.valueAreaHigh !== null && tpo.valueAreaLow !== null ? Math.max(tpo.valueAreaHigh - tpo.valueAreaLow, 1e-9) : NaN
          const ratio = Number.isFinite(vaWidth) ? Math.min(2, Math.abs(delta) / vaWidth) : 0
          const direction = delta > 0 ? 'call' : 'put'
          const confidence = Math.min(100, 45 + Math.round(ratio * 35))
          return { source, direction, confidence, value: Number.isFinite(vaWidth) ? delta / vaWidth : undefined, label: `TPO close ${direction.toUpperCase()} of POC (poc ${tpo.poc.toFixed(5)}, close ${lastClose.toFixed(5)})` }
        }
        case 'ivHv': {
          // Deviation-from-50% reduction on realizedUpProb() - NOT a
          // volatility forecast ("vol has no direction" - see ivhv.ts's own
          // doc comment); this reads the realized up-closing frequency
          // itself as a directional lean, same honest framing the IV/HV
          // panel uses for its "realized WR vs breakeven" line.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          if (candles.length < 10) return none('IV-HV: not enough closes yet')
          const upProb = realizedUpProb(candles, cfgNum(cfg, 'ivhv.window') ?? 100)
          const delta = upProb - 50
          if (Math.abs(delta) < 1e-9) return none('IV-HV: exactly 50/50 up-closes, no lean')
          const direction = delta > 0 ? 'call' : 'put'
          const confidence = Math.min(100, 50 + Math.round(Math.abs(delta) * 2.5))
          return { source, direction, confidence, value: delta, label: `IV-HV realized up-close ${upProb.toFixed(1)}% (${direction.toUpperCase()} lean)` }
        }
        case 'renkoSmc': {
          // Same confluence rule Meta Trader's 'renko-smc' source trades -
          // AUDIT FIX: "smc now says up" means ANY SMC concept agreeing
          // with Renko's direction right now, not smcNowRead()'s own
          // majority/tie-broken winner (that would reject a case where a
          // minority concept DID agree, just because other concepts
          // outvoted it - see pickRenkoSmc()'s doc comment in
          // plugins/metatrader.ts for the full story). Renko decides the
          // direction; smcAnyAgrees() (analytics/smc.ts) only checks
          // whether at least one now-signal points the same way.
          const r = this.renkoDirectionRead(asset, tf)
          if (r.direction === 'none') return none('Renko+SMC: no bricks painted yet')
          const smc = this.ctx.use<SmcScanService>('smcScan')
          const resp = smc.scan(asset, tf)
          if (!resp.result) return none('Renko+SMC: no scan result yet')
          const agreement = smcAnyAgrees(resp.result, r.direction)
          if (!agreement.agrees) return none(`Renko+SMC: no confluence (renko ${r.direction}, ${agreement.note})`)
          const confidence = Math.round((agreement.confidence + r.confidence) / 2)
          return { source, direction: r.direction, confidence, label: `Renko+SMC ${r.direction.toUpperCase()} - ${r.streak} ${r.trend.toUpperCase()} brick(s) & ${agreement.note}` }
        }
        case 'renkoSmcMajority': {
          // The OTHER confluence rule, kept alongside 'renkoSmc' above per
          // direct instruction ("we can have the confluence version also
          // tho, lets have both"): requires SMC's own AGGREGATE "now"
          // verdict (smcNowRead() - majority of now-concepts, same read
          // the plain 'smc' source trades) to match Renko's direction,
          // not just any one concept agreeing. Stricter - a pair with 3
          // bearish concepts and 1 bullish now will NOT qualify here even
          // if Renko is up, where 'renkoSmc' still would.
          const r2 = this.renkoDirectionRead(asset, tf)
          if (r2.direction === 'none') return none('Renko+SMC (majority): no bricks painted yet')
          const smc2 = this.ctx.use<SmcScanService>('smcScan')
          const resp2 = smc2.scan(asset, tf)
          if (!resp2.result) return none('Renko+SMC (majority): no scan result yet')
          const smcRead = smcNowRead(resp2.result)
          if (smcRead.direction === 'none' || smcRead.direction !== r2.direction) {
            return none(`Renko+SMC (majority): no confluence (renko ${r2.direction}, smc now ${smcRead.direction})`)
          }
          const confidence2 = Math.round((smcRead.confidence + r2.confidence) / 2)
          return { source, direction: r2.direction, confidence: confidence2, label: `Renko+SMC (majority) ${r2.direction.toUpperCase()} - ${r2.streak} ${r2.trend.toUpperCase()} brick(s) & ${smcRead.note}` }
        }
        case 'tickSmc': {
          // The Tick Desk's own SMC engine on the RAW print stream - same
          // computeTickSmc call the /tick_smc route serves, so a condition
          // reads exactly what the panel shows (swing structure, BOS/CHoCH,
          // order blocks, FVGs, sweeps, premium/discount). Warming/degenerate
          // buckets come back ok:false with the engine's own note - a 'none'
          // read, never a guess.
          const ticks = this.tickBuffer(asset)
          if (!ticks?.length) return none('Tick SMC: no tick buffer yet (collector warming up)')
          const r = computeTickSmc(ticks, { bucketSec: tickBucketSec ?? 15 })
          if (!r.ok || r.direction === 'none') return none(`Tick SMC: ${r.note ?? 'no lean'}`)
          const zones = `${r.fvgs.length} FVG(s), ${r.bullOrderBlock || r.bearOrderBlock ? 'OB present' : 'no OB'}${r.sweeps.length ? `, ${r.sweeps.length} sweep(s)` : ''}`
          return { source, direction: r.direction, confidence: r.confidence, label: `Tick SMC ${r.trend.toUpperCase()} ${r.direction.toUpperCase()} ${r.confidence.toFixed(0)}% - ${zones} (${r.medTicksPerCandle.toFixed(1)} prints/bucket @${r.bucketSec}s)` }
        }
        case 'tickOracle': {
          // The Tick Desk's next-candle oracle. Unpinned = the engine's own
          // best bucket (same pick the tick oracle panel highlights); pinned
          // tickBucketSec = exactly that rung's read, same fail-closed shape
          // as the nextExpiry rungs above (warming/deadband -> 'none'). The
          // engine's walk-forward hit rate (when resolved) is disclosed in
          // the label, so a meta condition can be judged by its own record.
          const ticks = this.tickBuffer(asset)
          if (!ticks?.length) return none('Tick oracle: no tick buffer yet (collector warming up)')
          const res = computeTickOracle(ticks, tickBucketSec !== undefined ? { bucketsSec: [tickBucketSec] } : {})
          const row = tickBucketSec !== undefined ? res.rows[0] : res.best
          if (!row) return none(`Tick oracle: ${res.note ?? 'no read'}`)
          if (!row.ok) return none(`Tick oracle ${row.label}: ${row.note ?? 'warming up'}`)
          if (row.direction === 'none') return none(`Tick oracle ${row.label}: ${row.note ?? 'two-sided tape'}`)
          const wf = row.wf && row.wf.hitRatePct != null ? `, own walk-forward ${row.wf.hitRatePct}% over ${row.wf.n}` : ''
          return { source, direction: row.direction, confidence: row.confidence, value: row.score, label: `Tick oracle ${row.label} ${row.direction.toUpperCase()} ${row.confidence.toFixed(0)}% (score ${row.score >= 0 ? '+' : ''}${row.score}${wf})` }
        }
        case 'tickTechnical':
          return { source, ...this.tickTechnicalRead(asset, tickBucketSec ?? cfgNum(cfg, 'tickTechnical.bucketSec')) }
        case 'tickFootprint': {
          // The REAL measured-print footprint (not the CLV proxy 'footprint'
          // above): direction from the window's net delta (up prints minus
          // down prints), confidence from the delta's SHARE of total prints
          // so a 3-print window can't read as conviction. Gated on >= 8
          // measured prints - below that the ladder is trivia, not evidence.
          // `.value` = the signed one-sided share (-1..1).
          const ticks = this.tickBuffer(asset)
          if (!ticks?.length) return none('Tick footprint: no tick buffer yet (collector warming up)')
          const fp = computeTickFootprint(ticks, { bucketSec: tickBucketSec ?? cfgNum(cfg, 'tickFootprint.bucketSec') ?? 60 })
          if (!fp.ok) return none(`Tick footprint: ${fp.note ?? 'no closed buckets yet'}`)
          const s = fp.summary
          const total = s.totalUp + s.totalDn
          if (total < 8) return none(`Tick footprint: only ${total} measured print(s) in ${s.buckets} bucket(s) - too thin to lean on`)
          if (s.netDelta === 0) return none('Tick footprint: perfectly balanced tape, no lean')
          const direction = s.netDelta > 0 ? 'call' : 'put'
          const share = Math.abs(s.netDelta) / total
          return { source, direction, confidence: Math.min(100, Math.round(40 + share * 100)), value: direction === 'call' ? share : -share, label: `Tick footprint ${direction.toUpperCase()} - net delta ${s.netDelta >= 0 ? '+' : ''}${s.netDelta} (${s.totalUp}u/${s.totalDn}d, ${Math.round(share * 100)}% one-sided, POC ${s.dominantPoc != null ? s.dominantPoc.toFixed(5) : 'n/a'}, ${s.buckets}x${fp.bucketSec}s)` }
        }
        case 'technical': {
          // The Technical Summary panel's own ladder-consensus verdict (the
          // exact row the per-asset panel and the whole-universe board
          // render): direction straight off the board's call/put/none,
          // confidence scaled by the overall (buys-sells)/counted vote
          // score (-1..1), `.value` = that raw score.
          const tech = this.ctx.use<TechnicalService>('technical')
          let priceHint = 0
          try {
            priceHint = this.market.getPrice(asset)
          } catch {
            /* rowFor handles a 0 hint */
          }
          const row = tech.rowFor(asset, priceHint, { refresh: this.inReplay })
          if (!row.ok) return none(`Technical: ${row.note}`)
          if (row.direction === 'none') return none(`Technical: ladder consensus neutral (${row.overall.label})`)
          const score = row.overall.score
          return { source, direction: row.direction, confidence: Math.min(100, Math.round(40 + Math.abs(score) * 80)), value: score, label: `Technical ladder ${row.direction.toUpperCase()} - ${row.overall.label} (score ${(score * 100).toFixed(0)}%, ${row.overall.buys}buy/${row.overall.sells}sell/${row.overall.neutrals}n over ${row.overall.counted})` }
        }
        case 'reversal': {
          // The Reversal Radar's most urgent live read - but a read only
          // CLAIMS direction in the two tradeable states: 'reversing NOW'
          // and 'confirmed'. calm/forming honestly read none (a forming
          // reversal is a watch, not a trade).
          const rev = this.ctx.use<ReversalService>('reversal')
          let priceHint = 0
          try {
            priceHint = this.market.getPrice(asset)
          } catch {
            /* rowFor handles a 0 hint */
          }
          const row = rev.rowFor(asset, priceHint, { refresh: this.inReplay })
          if (!row.ok) return none(`Reversal: ${row.note}`)
          if (row.state !== 'reversing' && row.state !== 'confirmed') return none(`Reversal: ${row.state} (no tradeable claim yet)`)
          if (row.direction === 'none') return none('Reversal: no direction resolved')
          const rdir: 'call' | 'put' = row.direction === 'up' ? 'call' : 'put'
          return { source, direction: rdir, confidence: Math.min(100, Math.round(35 + Math.abs(row.score) * 15)), value: row.score, label: `Reversal ${row.state.toUpperCase()} ${rdir.toUpperCase()} (net vote ${row.score.toFixed(1)} @ ${row.best?.tf ?? '?'})` }
        }
        case 'tempo': {
          // The Tempo shot-license scanner's read for THIS pair+tf: the
          // direction only counts on decision 'fire' (an unclaimed license
          // this window) - wait/skip/done are honest 'none's, exactly what
          // the Tempo panel itself would tell a human.
          const tempo = this.ctx.use<TempoService>('tempo')
          const row = tempo.rowFor(asset, tf)
          if (!row.ok) return none(`Tempo: ${row.note}`)
          if (row.decision !== 'fire') return none(`Tempo: ${row.decision.toUpperCase()} - ${row.decisionReason}`)
          if (row.direction === 'none') return none(`Tempo: fire without a direction - ${row.decisionReason}`)
          return { source, direction: row.direction, confidence: Math.min(100, Math.round(row.conviction)), value: row.conviction, label: `Tempo FIRE ${row.direction.toUpperCase()} (conviction ${row.conviction.toFixed(0)} vs ${row.threshold.toFixed(0)}, ${row.barsRemaining} bar(s) left)` }
        }
        case 'confluenceSignal':
        case 'confluenceSignalAge': {
          // The Confluence Signal tab's read for THIS pair+tf (plugins/screener2.ts, the 14-factor engine) - distinct from 'confluence' below, which reads the cheaper Screener tab.
          // The direction counts only while the signal is FRESH (standing at most the sweep's freshBars closed bars, row not lagging the newest candle): a CALL that has been up for an hour is a stale signal, not a trigger.
          const scr2 = this.ctx.use<Screener2Service>('screener2')
          if (!scr2.hasRow(asset, tf)) return none('Confluence Signal: not scored yet (sweep warming up)')
          const row = scr2.evaluate(asset, tf)
          const ageBars = row.age + row.behind
          if (source === 'confluenceSignalAge') return { source, direction: row.fresh ? row.direction : 'none', confidence: row.fresh ? row.confidence : 0, value: row.direction === 'none' ? -1 : ageBars, label: row.direction === 'none' ? 'Confluence Signal: no signal' : `Confluence Signal ${row.direction.toUpperCase()} has been standing ${ageBars} bar(s)${row.fresh ? ' (fresh)' : ' (stale)'}` }
          if (row.direction === 'none') return { source, direction: 'none', confidence: 0, value: row.score, label: `Confluence Signal: no lean (score ${row.score.toFixed(0)})` }
          if (!row.fresh) return { source, direction: 'none', confidence: 0, value: row.score, label: `Confluence Signal ${row.direction.toUpperCase()} is STALE (standing ${ageBars} bars, score ${row.score.toFixed(0)}) - not a fresh signal` }
          const agree = row.factors.filter((f) => f.vote * (row.direction === 'call' ? 1 : -1) > 0).length
          return { source, direction: row.direction, confidence: row.confidence, value: row.score, label: `Confluence Signal ${row.direction.toUpperCase()} ${row.confidence.toFixed(0)}% (score ${row.score.toFixed(0)}, ${agree}/${row.factors.length} factors agree, ${ageBars} bar(s) old)` }
        }
        case 'confluence': {
          // The Confluence Screener's composite read for THIS pair+tf (the
          // same ScreenRow its own panel and the auto-trader's 'screener'
          // source trade): direction + confidence straight off the row,
          // `.value` = its signed score (-100..100).
          const screener = this.ctx.use<ScreenerService>('screener')
          if (!screener.hasRow(asset, tf)) return none('Confluence: screener has not scored this pair yet (sweep warming up)')
          const row = screener.evaluate(asset, tf)
          if (row.direction === 'none') return none(`Confluence: no lean (score ${row.score.toFixed(0)}, regime ${row.regime})`)
          return { source, direction: row.direction, confidence: row.confidence, value: row.score, label: `Confluence ${row.direction.toUpperCase()} ${row.confidence.toFixed(0)}% (score ${row.score.toFixed(0)}, regime ${row.regime}, pUp ${(row.pUp * 100).toFixed(0)}%)` }
        }
        case 'volArb': {
          // The Volatility-Arb scanner's per-pair read: direction only when
          // the scanner's own ratio regime produces one (balanced/no-lean =
          // honest none); `.value` = the signed IV/HV ratio distance from 1.
          const va = this.ctx.use<VolArbScanService>('volArbScan')
          const res = va.scan(tf)
          const row = res.rows.find((r) => r.asset === asset)
          if (!row || !row.open) return none('Vol-arb: no scan row for this pair (warming up or closed)')
          if (!row.direction) return none(`Vol-arb: ${row.regime} regime, no lean (ratio ${row.ratio.toFixed(2)})`)
          const confidence = Math.min(100, Math.round(40 + Math.abs(row.ratio - 1) * 40 + Math.abs(row.momentum) * 10))
          return { source, direction: row.direction, confidence, value: row.ratio - 1, label: `Vol-arb ${row.direction.toUpperCase()} (IV/HV ratio ${row.ratio.toFixed(2)}, ${row.regime}, momentum ${row.momentum >= 0 ? '+' : ''}${row.momentum.toFixed(2)})` }
        }
        case 'cointegration': {
          // The Cointegration scanner's spread-reversion read vs this pair's
          // statistical leader: direction = the scanner's own suggested
          // trade (already gated on beta/R2/half-life fit quality inside the
          // scan), `.value` = the raw spread z (sigmas).
          const ci = this.ctx.use<CointegrationScanService>('cointegrationScan')
          const res = ci.scan(tf)
          const row = res.rows.find((r) => r.asset === asset)
          if (!row) return none('Cointegration: no fitted leader for this pair (warming up or no cointegrated partner)')
          if (!row.direction) return none(`Cointegration: fit ok (z ${row.z >= 0 ? '+' : ''}${row.z.toFixed(2)}) but no trade suggestion`) 
          const confidence = Math.min(100, Math.round(40 + Math.abs(row.z) * 12))
          return { source, direction: row.direction, confidence, value: row.z, label: `Cointegration ${row.direction.toUpperCase()} - spread z ${row.z >= 0 ? '+' : ''}${row.z.toFixed(2)} vs ${row.leader} (beta ${row.beta.toFixed(2)}, R2 ${row.r2.toFixed(2)})` }
        }
        case 'screenerRank': {
          // The market-wide Screener board's own row for this pair+tf -
          // same ScreenRow 'confluence' reads above, under its own name
          // per direct instruction to give every panel full MSL coverage.
          const scr = this.ctx.use<ScreenerService>('screener')
          if (!scr.hasRow(asset, tf)) return none('Screener: has not scored this pair yet (sweep warming up)')
          const row = scr.evaluate(asset, tf)
          if (row.direction === 'none') return none(`Screener: no lean (score ${row.score.toFixed(0)}, regime ${row.regime})`)
          return { source, direction: row.direction, confidence: row.confidence, value: row.score, label: `Screener rank ${row.direction.toUpperCase()} ${row.confidence.toFixed(0)}% (score ${row.score.toFixed(0)}, regime ${row.regime}, pUp ${(row.pUp * 100).toFixed(0)}%)` }
        }
        case 'chartSignals': {
          // The chart-signal pattern committee's row for this pair - the
          // SUGGESTED (already fade-adjusted) trade direction, strength
          // 0..100 as confidence, signed -100..100 score as .value.
          const cs = this.ctx.use<ChartSignalsService>('chartSignals')
          const res = cs.peek('option', tf)
          if (!res?.ok) return none('Chart signals: committee scan warming up')
          const row = res.signals.find((s) => s.asset === asset)
          if (!row) return none('Chart signals: no qualifying committee read for this pair this cycle')
          const faded = row.rawDirection !== row.direction ? ` (FADE of the committee's own ${row.rawDirection.toUpperCase()} ${row.agree}/${row.total} read)` : ''
          return { source, direction: row.direction, confidence: Math.round(row.strength), value: row.score, label: `Chart-signal committee ${row.direction.toUpperCase()} strength ${row.strength.toFixed(0)}${faded}` }
        }
        case 'leadLag': {
          // Is a correlated LEADER already moving first - direction = the
          // scanner's own suggested follow trade; confidence from fit
          // quality (|correlation|) and how sharp the leader's trigger move
          // was (|triggerZ|), same "40 + magnitude" shape as volArb/
          // cointegration above. `.value` = the leader's triggerZ.
          const ll = this.ctx.use<LeadLagScanService>('leadLagScan')
          const res = ll.scan(tf)
          const row = res.rows.find((r) => r.asset === asset && r.direction != null)
          if (!row) return none('Lead-lag: no qualifying leader/lag fit for this pair this cycle')
          const confidence = Math.min(100, Math.round(40 + Math.abs(row.correlation) * 30 + Math.min(20, Math.abs(row.triggerZ) * 5)))
          return { source, direction: row.direction as 'call' | 'put', confidence, value: row.triggerZ, label: `Lead-lag ${row.direction!.toUpperCase()} - leader ${row.leader} by ${row.lag} bar(s) (corr ${row.correlation.toFixed(2)}, trigger ${row.triggerZ >= 0 ? '+' : ''}${row.triggerZ.toFixed(1)}σ, n=${row.n})` }
        }
        case 'yesterday': {
          // T-24h replay echo - a WEAK PRIOR by design ("markets rhyme,
          // they do not repeat"): direction only claimed when today's
          // lead-in actually agrees with yesterday's at this wall-clock
          // hour (echo.dirAgree === 'same') and the window wasn't quiet/
          // trivial; confidence capped low-to-moderate (30-80) on purpose -
          // this should never out-rank a real structural/momentum read.
          // Synchronous cache peek (YesterdayService.peekCached) rather
          // than the async scan() every other caller uses - MSL's reads
          // map must stay a plain sync build, so a cold cache honestly
          // reads 'none' and warms for the NEXT evaluation instead of this
          // one call going async.
          const yd = this.ctx.use<YesterdayService>('yesterday')
          const res = yd.peekCached(tf, 60, 1)
          const row = res?.rows.find((r) => r.asset === asset)
          if (!row) return none('Yesterday echo: no cached T-24h read yet for this pair+tf (warming up - poll the panel once to prime it)')
          if (!row.echo || row.echo.quiet || row.echo.dirAgree !== 'same' || row.dir === 'none') {
            return none(`Yesterday echo: ${!row.echo ? 'no echo window' : row.echo.quiet ? 'both lead-ins flat (trivial)' : `dirAgree ${row.echo.dirAgree}`} - no directional claim`)
          }
          const confidence = Math.min(80, Math.round(30 + row.echo.rhyme * 0.5))
          return { source, direction: row.dir === 'up' ? 'call' : 'put', confidence, value: row.echo.rhyme, label: `Yesterday echo ${row.dir.toUpperCase()} - rhyme ${row.echo.rhyme.toFixed(0)}/100, same-hour move ${row.movePct >= 0 ? '+' : ''}${row.movePct.toFixed(3)}% (weak prior, not a signal)` }
        }
        case 'volumeProfile': {
          // VOLUME-based POC-distance reduction - the exact same shape as
          // 'tpo' above, mirrored onto analytics/volumeprofile.ts's
          // range-overlap-proxy volume POC/value-area instead of TPO's
          // time-based ones. Never confuse the two (see volumeprofile.ts's
          // own module header) - this case exists precisely so a script can
          // trade "price vs volume-weighted fair value" as a DISTINCT read
          // from "price vs time-weighted fair value".
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const vp = computeVolumeProfile(candles, {
            ...(cfgNum(cfg, 'vp.binCount') !== undefined ? { binCount: cfgNum(cfg, 'vp.binCount') } : {}),
          })
          if (vp.poc === null) return none('Volume Profile: no profile built yet (window too thin)')
          const lastClose = candles[candles.length - 1].close
          const delta = lastClose - vp.poc
          if (delta === 0) return none('Volume Profile: close sitting right on POC, no lean')
          const vaWidth = vp.valueAreaHigh !== null && vp.valueAreaLow !== null ? Math.max(vp.valueAreaHigh - vp.valueAreaLow, 1e-9) : NaN
          const ratio = Number.isFinite(vaWidth) ? Math.min(2, Math.abs(delta) / vaWidth) : 0
          const direction = delta > 0 ? 'call' : 'put'
          const confidence = Math.min(100, 45 + Math.round(ratio * 35))
          return { source, direction, confidence, value: Number.isFinite(vaWidth) ? delta / vaWidth : undefined, label: `Volume Profile close ${direction.toUpperCase()} of POC (poc ${vp.poc.toFixed(5)}, close ${lastClose.toFixed(5)}, vol ${vp.method})` }
        }
        case 'lineBreak': {
          // direction = the current line's own direction; confidence scaled
          // by the consecutive-same-direction streak, same 40+n*12-capped
          // shape renko/range/P&F/volumeBars above already use.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const lb = lineBreak(candles, {
            ...(cfgNum(cfg, 'linebreak.lines') !== undefined ? { lines: cfgNum(cfg, 'linebreak.lines') } : {}),
          })
          if (lb.direction === 0 || lb.bars.length < 2) return none('Line Break: no lines painted yet')
          const direction = lb.direction === 1 ? 'call' : 'put'
          const confidence = Math.min(100, 40 + lb.streak * 12)
          return { source, direction, confidence, value: lb.direction === 1 ? lb.streak : -lb.streak, label: `Line Break ${lb.streak} ${direction.toUpperCase()} line(s) (of ${lb.lineCount})` }
        }
        case 'kagi': {
          // direction = the current trend direction; confidence boosted
          // when the line is currently thick (yang - price has broken its
          // last shoulder) vs thin (yin) - thickness is Kagi's own
          // conviction signal, independent of the last reversal itself.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const kg = kagi(candles, {
            ...(cfgNum(cfg, 'kagi.reversal') !== undefined ? { reversal: cfgNum(cfg, 'kagi.reversal') } : {}),
            ...(cfgNum(cfg, 'kagi.atrPeriod') !== undefined ? { atrPeriod: cfgNum(cfg, 'kagi.atrPeriod') } : {}),
            ...(cfgNum(cfg, 'kagi.reversalAtrMult') !== undefined ? { reversalAtrMult: cfgNum(cfg, 'kagi.reversalAtrMult') } : {}),
          })
          if (kg.direction === 0 || !kg.lines.length) return none('Kagi: no lines painted yet')
          const direction = kg.direction === 1 ? 'call' : 'put'
          const confidence = kg.thick ? 70 : 45
          return { source, direction, confidence, label: `Kagi ${direction.toUpperCase()} - line is ${kg.thick ? 'thick (yang)' : 'thin (yin)'} (reversal ${kg.reversal.toFixed(5)})` }
        }
        case 'swing': {
          // direction from the confirmed hh-hl/lh-ll structure read only -
          // 'none' structure (including a high/low moving in different
          // directions) reads as a 'none' verdict, never a forced guess,
          // same honest-no-read contract swing.ts's own structure() field
          // documents.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const sw = computeSwing(candles, {
            ...(cfgNum(cfg, 'swing.lookback') !== undefined ? { lookback: cfgNum(cfg, 'swing.lookback') } : {}),
          })
          if (sw.structure === 'none') return none(`Swing: no clean hh-hl/lh-ll structure yet (${sw.swings.length} confirmed swing(s))`)
          const direction = sw.structure === 'hh-hl' ? 'call' : 'put'
          const confidence = 60
          return { source, direction, confidence, label: `Swing structure ${sw.structure.toUpperCase()} (${sw.swings.length} confirmed swing(s), lookback ${sw.lookback})` }
        }
        case 'effort': {
          // direction = the last brick's trend (same as 'renko' above);
          // confidence boosted when that LAST brick is itself confirmed
          // (its own participation cleared effortMult) vs not - mirrors
          // 'kagi' above using its own thickness as the conviction boost.
          // 'none' both when no bricks have painted yet AND (same honest
          // no-guess contract every source here follows) there isn't
          // enough history to say anything.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const eb = effortBricks(candles, {
            ...(cfgNum(cfg, 'effort.brick') !== undefined ? { brickSize: cfgNum(cfg, 'effort.brick') } : {}),
            ...(cfgNum(cfg, 'effort.atrPeriod') !== undefined ? { atrPeriod: cfgNum(cfg, 'effort.atrPeriod') } : {}),
            ...(cfgNum(cfg, 'effort.atrMult') !== undefined ? { atrMult: cfgNum(cfg, 'effort.atrMult') } : {}),
            ...(cfgNum(cfg, 'effort.mult') !== undefined ? { effortMult: cfgNum(cfg, 'effort.mult') } : {}),
            ...(cfgNum(cfg, 'effort.lookback') !== undefined ? { lookback: cfgNum(cfg, 'effort.lookback') } : {}),
          })
          if (eb.trend === 'none' || !eb.bricks.length) return none('Effort Bricks: no bricks painted yet')
          const last = eb.bricks[eb.bricks.length - 1]
          const direction = eb.trend === 'up' ? 'call' : 'put'
          const confidence = last.confirmed ? 70 : 40
          return {
            source,
            direction,
            confidence,
            value: eb.trend === 'up' ? eb.streak : -eb.streak,
            label: `Effort Bricks ${direction.toUpperCase()} - last brick ${last.confirmed ? 'CONFIRMED' : 'unconfirmed'} (regime ${eb.regime}, confirmed ${(eb.confirmedRatio * 100).toFixed(0)}% of last ${eb.lookback}, effortSource ${eb.effortSource})`,
          }
        }
        case 'mrc': {
          // CANDLE-FALLBACK ONLY, deliberately - no live tick feed is
          // passed in here (unlike the raw mrc.* namespace in
          // strategylang.ts, which opportunistically upgrades via
          // ctx.liveTicks) so this verdict stays SAFE_BACKTEST_SOURCES
          // tier, same reasoning 'effort' above follows. Direction = the
          // last CONFIRMED (not still-forming, not gap-forced) bar's
          // directional lean; confidence boosted when that bar's own
          // responseRatio clears its trailing average (a "clean,
          // low-resistance move" read, mirroring 'effort'/'kagi' above
          // using their own engine's conviction signal as the boost).
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const mrc = computeMrc(candles, undefined, {
            ...(cfgNum(cfg, 'mrc.priceMult') !== undefined ? { priceMult: cfgNum(cfg, 'mrc.priceMult') } : {}),
            ...(cfgNum(cfg, 'mrc.activityMult') !== undefined ? { activityMult: cfgNum(cfg, 'mrc.activityMult') } : {}),
            ...(cfgNum(cfg, 'mrc.maxDuration') !== undefined ? { maxDurationSec: cfgNum(cfg, 'mrc.maxDuration') } : {}),
            ...(cfgNum(cfg, 'mrc.maxGapMult') !== undefined ? { maxGapMultiple: cfgNum(cfg, 'mrc.maxGapMult') } : {}),
            ...(cfgNum(cfg, 'mrc.lookback') !== undefined ? { lookback: cfgNum(cfg, 'mrc.lookback') } : {}),
          })
          const confirmedBars = mrc.bars.filter((b) => b.confirmed && !b.dataGap)
          if (!confirmedBars.length) return none('MRC: no confirmed bars yet')
          const last = confirmedBars[confirmedBars.length - 1]
          if (last.directionalDelta === 0) return none('MRC: last confirmed bar had no net directional lean')
          const direction = last.directionalDelta > 0 ? 'call' : 'put'
          const strong = Number.isFinite(last.responseRatio) && last.responseRatio >= 1
          const confidence = strong ? 70 : 40
          return {
            source,
            direction,
            confidence,
            value: mrc.trend === 'up' ? mrc.streak : -mrc.streak,
            label: `MRC ${direction.toUpperCase()} - last confirmed bar ${strong ? 'ABOVE' : 'below'} trailing response_efficiency (ratio ${Number.isFinite(last.responseRatio) ? last.responseRatio.toFixed(2) : 'n/a'}x, trigger ${last.trigger}, fidelity ${mrc.fidelity})`,
          }
        }
        case 'spring': {
          // direction = the deviation sign on the most recent snap seen in
          // this window; confidence scales with that snap's own tension
          // (how far it had stretched) - a snap just past the floor is a
          // softer read than one deep into the tail.
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const sp = computeLiquiditySpring(candles, {
            ...(cfgNum(cfg, 'spring.emaPeriod') !== undefined ? { emaPeriod: cfgNum(cfg, 'spring.emaPeriod') } : {}),
            ...(cfgNum(cfg, 'spring.lookback') !== undefined ? { lookback: cfgNum(cfg, 'spring.lookback') } : {}),
            ...(cfgNum(cfg, 'spring.snapFloor') !== undefined ? { snapTensionFloor: cfgNum(cfg, 'spring.snapFloor') } : {}),
          })
          if (sp.trend === 'none' || !Number.isFinite(sp.barsSinceSnap)) return none('Liquidity Spring: no snap has fired yet in this window')
          // a snap several bars stale is a weaker read than one that just fired - only trust the last few bars
          if (sp.barsSinceSnap > 3) return none(`Liquidity Spring: last snap was ${sp.barsSinceSnap} bars ago - too stale to trade`)
          const direction = sp.trend === 'stretched-up' ? 'put' : 'call' // stretched UP from the core -> expect reversion DOWN, and vice versa
          const snapPoint = sp.points[sp.points.length - 1 - sp.barsSinceSnap]
          const tension = Number.isFinite(snapPoint?.tensionScore) ? snapPoint.tensionScore : sp.snapTensionFloor
          const confidence = Math.round(Math.min(75, 45 + 10 * (tension - sp.snapTensionFloor)))
          return {
            source,
            direction,
            confidence,
            value: sp.trend === 'stretched-up' ? -sp.barsSinceSnap : sp.barsSinceSnap,
            label: `Liquidity Spring ${direction.toUpperCase()} - snapped ${sp.barsSinceSnap} bar(s) ago at tension ${tension.toFixed(2)}x (deceleration confirmed)`,
          }
        }
        case 'echo': {
          // direction = the pierce side on the LAST bar only (a stale
          // pierce is just noise - 'none' the instant it's no longer the
          // current bar); confidence boosted when that pierce followed a
          // recent squeeze (the doc's own "coil then break" signature).
          const candles = this.market.getCandlesDeep(asset, tf, 300, true)
          const ve = computeVolatilityEcho(candles, {
            ...(cfgNum(cfg, 'echo.window') !== undefined ? { window: cfgNum(cfg, 'echo.window') } : {}),
            ...(cfgNum(cfg, 'echo.bandMult') !== undefined ? { bandMult: cfgNum(cfg, 'echo.bandMult') } : {}),
            ...(cfgNum(cfg, 'echo.squeezeFloor') !== undefined ? { squeezeFloor: cfgNum(cfg, 'echo.squeezeFloor') } : {}),
          })
          if (ve.trend !== 'burst-up' && ve.trend !== 'burst-down') return none(`Volatility Echo: no pierce on the current bar (${ve.trend})`)
          const direction = ve.trend === 'burst-up' ? 'call' : 'put'
          const priorSqueeze = ve.points.length >= 4 && ve.points.slice(-4, -1).some((p) => p.squeeze)
          const confidence = priorSqueeze ? 68 : 52
          const last = ve.points[ve.points.length - 1]
          return {
            source,
            direction,
            confidence,
            value: Number.isFinite(last.ribbonWidthRatio) ? last.ribbonWidthRatio : 1,
            label: `Volatility Echo ${direction.toUpperCase()} - pierced the band${priorSqueeze ? ' after a recent squeeze (coil-then-break)' : ''}`,
          }
        }
        case 'outcomeMemory': {
          // k-NN over past same-session market states - see
          // analytics/outcomememory.ts's own header and
          // claude/market-response-chart-mrc.md for the full design
          // rationale (built in response to a "Binary Outcome Chart"
          // proposal - this is the one genuinely new piece that proposal
          // surfaced, not already covered by the Next-Expiry Oracle).
          // DEADBAND + POOL-SIZE-SCALED CONFIDENCE: a pUp of 0.52 drawn from
          // 20 matches says almost nothing - confidence here scales with
          // BOTH how far pUp sits from a coin flip AND how large the
          // comparable pool actually was, so a thin-pool read never
          // outranks a thick-pool one at the same pUp.
          const candles = this.market.getCandlesDeep(asset, tf, Math.max(2000, cfgNum(cfg, 'memory.lookback') ?? 1500), true)
          const om = computeOutcomeMemory(candles, asset, {
            ...(cfgNum(cfg, 'memory.expiry') !== undefined ? { expiryBars: cfgNum(cfg, 'memory.expiry') } : {}),
            ...(cfgNum(cfg, 'memory.k') !== undefined ? { k: cfgNum(cfg, 'memory.k') } : {}),
            ...(cfgNum(cfg, 'memory.lookback') !== undefined ? { lookback: cfgNum(cfg, 'memory.lookback') } : {}),
            ...(cfgNum(cfg, 'memory.minPool') !== undefined ? { minPoolSize: cfgNum(cfg, 'memory.minPool') } : {}),
          })
          if (!om.ok) return none(`Outcome Memory: ${om.note}`)
          const DEADBAND = 0.08
          if (!Number.isFinite(om.pUp) || Math.abs(om.pUp - 0.5) < DEADBAND) return none(`Outcome Memory: pUp ${Number.isFinite(om.pUp) ? (om.pUp * 100).toFixed(0) + '%' : 'n/a'} too close to a coin flip (${om.k} matches, pool ${om.poolSize})`)
          const direction = om.pUp > 0.5 ? 'call' : 'put'
          const edgeStrength = Math.min(1, Math.abs(om.pUp - 0.5) / 0.3) // |pUp-0.5| of 0.3+ (i.e. 80%+/20%-) maxes this out
          const poolStrength = Math.min(1, om.poolSize / 200) // a 200+ match pool maxes this out
          const confidence = Math.round(35 + 40 * edgeStrength + 15 * poolStrength)
          return {
            source,
            direction,
            confidence,
            value: om.pUp,
            label: `Outcome Memory ${direction.toUpperCase()} - pUp ${(om.pUp * 100).toFixed(0)}% over ${om.k} comparable ${om.session} state(s) (pool ${om.poolSize}), avg forward return ${om.avgReturn.toFixed(4)}%`,
          }
        }
        case 'footDivergence': {
          // The Metric-B divergence trap off the REAL tick buffer - same
          // sync-off-existing-buffer rule 'otcFootprint' above follows (never
          // triggers a fresh live pull itself). 'put-trap' = heavy buy delta
          // trapped at the window low -> reads PUT; 'call-trap' -> CALL.
          const ofpD = this.ctx.use<OtcFootprintService>('otcFootprint')
          const ticksD = ofpD.ticksFor(asset)
          if (!ticksD.length) return none('Footprint divergence: tick buffer cold')
          const fpD = buildFootprint(ticksD, { minutes: 30, bucketSec: 60, asset, dataSourceLabel: this.market.mode === 'live' ? 'sidecar-tick-100ms' : 'sim-tick-1s' })
          const div = [...fpD.buckets].reverse().find((b) => b.divergence)
          if (!div || !div.divergence) return none('Footprint divergence: no divergence trap in the recent buckets')
          const direction = div.divergence === 'put-trap' ? 'put' : 'call'
          return { source, direction, confidence: 65, value: div.velDelta, label: `Footprint divergence ${direction.toUpperCase()} trap - ${div.divergence} (vel delta ${div.velDelta >= 0 ? '+' : ''}${div.velDelta})` }
        }
        case 'footStackedImbalance': {
          // Consecutive same-direction diagonal imbalance across several
          // footprint buckets - checks BOTH sides and returns whichever (if
          // either) currently qualifies; 'none' if neither side has a
          // qualifying stack right now. Same tick-buffer-required,
          // never-block-a-sync-read contract as 'footDivergence' above.
          const ofpS = this.ctx.use<OtcFootprintService>('otcFootprint')
          const ticksS = ofpS.ticksFor(asset)
          if (!ticksS.length) return none('Stacked imbalance: tick buffer cold')
          const n = Math.max(1, Math.round(cfgNum(cfg, 'footstack.n') ?? 3))
          const ratio = cfgNum(cfg, 'footstack.ratio') ?? 1.5
          const bucketSec = Math.max(5, Math.round(cfgNum(cfg, 'footstack.bucketSec') ?? 60))
          const minutes = Math.max(1, Math.ceil((bucketSec * n) / 60))
          const fpS = buildFootprint(ticksS, { bucketSec, minutes, asset, dataSourceLabel: this.market.mode === 'live' ? 'sidecar-tick-100ms' : 'sim-tick-1s' })
          const recent = fpS.buckets.slice(-n)
          const qualifies = (side: 'buy' | 'sell'): boolean => {
            if (recent.length < n) return false
            return recent.every((b) => {
              if (b.nTicks < 3) return false
              let pocRow: (typeof b.rows)[number] | undefined
              for (const row of b.rows) if (!pocRow || row.total > pocRow.total) pocRow = row
              if (!pocRow) return false
              return side === 'buy' ? (pocRow.dn > 0 ? pocRow.up / pocRow.dn >= ratio : pocRow.up > 0) : pocRow.up > 0 ? pocRow.dn / pocRow.up >= ratio : pocRow.dn > 0
            })
          }
          const buyStacked = qualifies('buy')
          const sellStacked = qualifies('sell')
          if (!buyStacked && !sellStacked) return none(`Stacked imbalance: no ${n}-bucket diagonal stack on either side right now`)
          const direction = buyStacked ? 'call' : 'put'
          return { source, direction, confidence: 60, label: `Stacked imbalance ${direction.toUpperCase()} - ${n} consecutive bucket(s) at >=${ratio}x diagonal imbalance` }
        }
        case 'footAbsorption': {
          // Heavy print density packed into few price rows with closePos
          // staying mid-range despite a real delta - direction = the side
          // whose aggression got absorbed (a documented heuristic, see
          // otcfootprint.ts#footprintAbsorption's own header). Same
          // tick-buffer-required contract as 'footDivergence' above.
          const ofpA = this.ctx.use<OtcFootprintService>('otcFootprint')
          const ticksA = ofpA.ticksFor(asset)
          if (!ticksA.length) return none('Footprint absorption: tick buffer cold')
          const fpA = buildFootprint(ticksA, { minutes: 30, bucketSec: 60, asset, dataSourceLabel: this.market.mode === 'live' ? 'sidecar-tick-100ms' : 'sim-tick-1s' })
          const latestA = fpA.buckets[fpA.buckets.length - 1]
          if (!latestA || latestA.nTicks < 3) return none('Footprint absorption: thin bucket')
          const absA = footprintAbsorption(latestA)
          if (!absA.side) return none('Footprint absorption: no absorption read in the latest bucket')
          const direction = absA.side === 'buy' ? 'put' : 'call' // the absorbed side's aggression failed - contrarian tell
          return { source, direction, confidence: 55, value: absA.density, label: `Footprint absorption - ${absA.side} aggression absorbed (density ${absA.density}x, closePos ${(absA.closePos * 100).toFixed(0)}%)` }
        }
        case 'footUnfinishedAuction': {
          // POC sitting at the bucket's own high or low - reads toward the
          // stuck edge, low confidence since this names an unresolved state,
          // not a directional edge on its own. Same tick-buffer-required
          // contract as 'footDivergence' above.
          const ofpU = this.ctx.use<OtcFootprintService>('otcFootprint')
          const ticksU = ofpU.ticksFor(asset)
          if (!ticksU.length) return none('Unfinished auction: tick buffer cold')
          const fpU = buildFootprint(ticksU, { minutes: 30, bucketSec: 60, asset, dataSourceLabel: this.market.mode === 'live' ? 'sidecar-tick-100ms' : 'sim-tick-1s' })
          const latestU = fpU.buckets[fpU.buckets.length - 1]
          if (!latestU || latestU.nTicks < 3) return none('Unfinished auction: thin bucket')
          const uaU = unfinishedAuction(latestU)
          if (!uaU.side) return none('Unfinished auction: POC is not at either edge of the bucket')
          const direction = uaU.side === 'high' ? 'call' : 'put'
          return { source, direction, confidence: 45, label: `Unfinished auction - POC stuck at the bucket's ${uaU.side} (${latestU.pocPrice.toPrecision(6)})` }
        }
        case 'deltaProfile': {
          // Delta Profile - the 5th new chart type, deferred since Phase 6.
          // Direction from the window's own net deltaSkew; confidence
          // scaled by |deltaSkew|, same shape as the volumeProfile case.
          const candlesDp = this.market.getCandlesDeep(asset, tf, 300, true)
          const dp = computeDeltaProfile(candlesDp, { binCount: cfgNum(cfg, 'dp.binCount') })
          if (dp.totalVolume <= 0 || dp.deltaSkew === 0) return none('Delta Profile: no net delta lean in the window')
          const direction = dp.deltaSkew > 0 ? 'call' : 'put'
          const confidence = Math.min(100, 45 + Math.round(Math.abs(dp.deltaSkew) * 45))
          return { source, direction, confidence, value: dp.deltaSkew, label: `Delta Profile ${direction.toUpperCase()} - net delta skew ${(dp.deltaSkew * 100).toFixed(1)}% (${dp.method})` }
        }
      }
    } catch {
      return none(`${source}: not available (plugin not loaded or thin history)`)
    }
  }

  /** Full read map for the strategy-language evaluator (analytics/
   * strategylang.ts) - every source a script is allowed to reference, by
   * name, including a slot for each of the 15 SMC concepts' OWN "now"
   * read ('smc:<KIND>') so a script can combine "any of the smcs" freely
   * without the caller having to know in advance which ones it uses. Only
   * computed when a spec actually has a script (see evaluate() below) -
   * scanning all 15 SMC kinds plus Renko plus every Oracle driver on
   * every candidate would be wasted work for a conditions-built spec.
   *
   * `cfg` carries the script's own validated "configure <key> = <v>"
   * overrides (chart-engine knobs, tick bucket lengths, IV/HV window) -
   * applied ONLY here, per script evaluation, never to live plugin state.
   * Sources whose read carries a natural headline number also populate
   * `.value` (renko's signed streak, the expiry rungs' pWin, the tick
   * oracle's score, the tick technical net share, the tick footprint's
   * signed one-sided share) so scripts can threshold RAW metrics. */
  private buildScriptReads(asset: string, tf: Timeframe, cfg?: Record<string, number | boolean | string>, script?: string): Record<string, MslSourceRead> {
    // PERFORMANCE: with a script given, only the sources it NAMES are computed. Before this, every evaluation
    // (every pair, every Omni tick, every Brain Trader bar) computed ~55 panel verdicts - oracle, accute, renko,
    // smc, mrc, effort, volArb, ... - even for a one-line RSI script (60-180 ms each), which pinned the kernel's
    // single thread. A name that appears anywhere in the script text (comments included) counts as used, so this
    // only ever over-includes; with no script (snapshots, dumps) everything is computed as before.
    const used = script === undefined ? null : new Set(script.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [])
    const want = (...names: string[]): boolean => used === null || names.some((n) => used.has(n))
    const toMsl = (r: MetaSourceRead): MslSourceRead => ({ direction: r.direction, confidence: r.confidence, ...(r.value !== undefined ? { value: r.value } : {}) })
    const defs: Record<string, () => MetaSourceRead> = {
      oracle: () => this.readSource('oracle', asset, tf),
      hmaRocBullBear: () => this.readSource('hmaRocBullBear', asset, tf),
      momentumScore: () => this.readSource('momentumScore', asset, tf),
      adxPatternBias: () => this.readSource('adxPatternBias', asset, tf),
      bestPairs: () => this.readSource('bestPairs', asset, tf),
      bestPairsRank: () => this.readSource('bestPairsRank', asset, tf),
      regimeBoard: () => this.readSource('regimeBoard', asset, tf),
      regimeBoardRank: () => this.readSource('regimeBoardRank', asset, tf),
      accute: () => this.readSource('accute', asset, tf),
      renko: () => this.readSource('renko', asset, tf, undefined, undefined, undefined, cfg),
      smc: () => this.readSource('smc', asset, tf),
      smcNow: () => this.readSource('smcNow', asset, tf),
      ict: () => this.readSource('ict', asset, tf),
      renkoSmc: () => this.readSource('renkoSmc', asset, tf, undefined, undefined, undefined, cfg),
      renkoSmcMajority: () => this.readSource('renkoSmcMajority', asset, tf, undefined, undefined, undefined, cfg),
      pointFigure: () => this.readSource('pointFigure', asset, tf, undefined, undefined, undefined, cfg),
      rangeBars: () => this.readSource('rangeBars', asset, tf, undefined, undefined, undefined, cfg),
      candle: () => this.readSource('candle', asset, tf),
      bar: () => this.readSource('bar', asset, tf),
      heikinAshi: () => this.readSource('heikinAshi', asset, tf),
      line: () => this.readSource('line', asset, tf),
      area: () => this.readSource('area', asset, tf),
      baseline: () => this.readSource('baseline', asset, tf),
      volumeBars: () => this.readSource('volumeBars', asset, tf, undefined, undefined, undefined, cfg),
      tick: () => this.readSource('tick', asset, tf),
      footprint: () => this.readSource('footprint', asset, tf),
      otcFootprint: () => this.readSource('otcFootprint', asset, tf),
      tpo: () => this.readSource('tpo', asset, tf, undefined, undefined, undefined, cfg),
      ivHv: () => this.readSource('ivHv', asset, tf, undefined, undefined, undefined, cfg),
      tickSmc: () => this.readSource('tickSmc', asset, tf, undefined, undefined, undefined, cfg),
      tickOracle: () => this.readSource('tickOracle', asset, tf, undefined, undefined, undefined, cfg),
      tickTechnical: () => this.readSource('tickTechnical', asset, tf, undefined, undefined, undefined, cfg),
      tickFootprint: () => this.readSource('tickFootprint', asset, tf, undefined, undefined, undefined, cfg),
      technical: () => this.readSource('technical', asset, tf),
      reversal: () => this.readSource('reversal', asset, tf),
      tempo: () => this.readSource('tempo', asset, tf),
      confluence: () => this.readSource('confluence', asset, tf),
      confluenceSignal: () => this.readSource('confluenceSignal', asset, tf),
      confluenceSignalAge: () => this.readSource('confluenceSignalAge', asset, tf),
      volArb: () => this.readSource('volArb', asset, tf),
      cointegration: () => this.readSource('cointegration', asset, tf),
      screenerRank: () => this.readSource('screenerRank', asset, tf),
      chartSignals: () => this.readSource('chartSignals', asset, tf),
      leadLag: () => this.readSource('leadLag', asset, tf),
      yesterday: () => this.readSource('yesterday', asset, tf),
      volumeProfile: () => this.readSource('volumeProfile', asset, tf, undefined, undefined, undefined, cfg),
      lineBreak: () => this.readSource('lineBreak', asset, tf, undefined, undefined, undefined, cfg),
      kagi: () => this.readSource('kagi', asset, tf, undefined, undefined, undefined, cfg),
      swing: () => this.readSource('swing', asset, tf, undefined, undefined, undefined, cfg),
      effort: () => this.readSource('effort', asset, tf, undefined, undefined, undefined, cfg),
      mrc: () => this.readSource('mrc', asset, tf, undefined, undefined, undefined, cfg),
      outcomeMemory: () => this.readSource('outcomeMemory', asset, tf, undefined, undefined, undefined, cfg),
      pulse: () => this.readSource('pulse', asset, tf, undefined, undefined, undefined, cfg),
      spring: () => this.readSource('spring', asset, tf, undefined, undefined, undefined, cfg),
      echo: () => this.readSource('echo', asset, tf, undefined, undefined, undefined, cfg),
      footDivergence: () => this.readSource('footDivergence', asset, tf),
      footStackedImbalance: () => this.readSource('footStackedImbalance', asset, tf, undefined, undefined, undefined, cfg),
      footAbsorption: () => this.readSource('footAbsorption', asset, tf),
      footUnfinishedAuction: () => this.readSource('footUnfinishedAuction', asset, tf),
      deltaProfile: () => this.readSource('deltaProfile', asset, tf),
    }
    const reads: Record<string, MslSourceRead> = {}
    for (const key of Object.keys(defs)) if (want(key)) reads[key] = toMsl(defs[key]())
    // Tick-desk reads for scripts: bare keys = each engine's own default read
    // (SMC 15s, oracle best bucket, technical best-rated bucket, footprint
    // 60s) plus 'tickOracle:<SEC>' and 'tickTechnical:<SEC>' pinned-bucket
    // keys (same 'source:<KIND>' convention as smc:<KIND> and
    // nextExpiry:<E> - the part after the colon is part of the identifier).
    // ONE computeTickOracle/computeTickTechnical call feeds all their keys.
    if (want('tickOracle', 'tickTechnical')) {
      try {
        const ticks = this.tickBuffer(asset)
        if (ticks?.length) {
          const oracle = computeTickOracle(ticks, cfgNum(cfg, 'tickOracle.bucketSec') !== undefined ? { bucketsSec: [cfgNum(cfg, 'tickOracle.bucketSec') as number] } : {})
          for (const sec of ORACLE_BUCKETS_SEC) {
            const row = oracle.rows.find((r) => r.bucketSec === sec)
            reads[`tickOracle:${sec}`] = row && row.ok && row.direction !== 'none' ? { direction: row.direction, confidence: row.confidence, value: row.score } : { direction: 'none', confidence: 0 }
          }
          const tech = computeTickTechnical(ticks)
          for (const b of tech.buckets) {
            const total = b.summary.buy + b.summary.sell
            const net = total > 0 ? (b.summary.buy - b.summary.sell) / total : 0
            reads[`tickTechnical:${b.bucketSec}`] = b.ok && Math.abs(net) >= 0.2 ? { direction: net > 0 ? 'call' : 'put', confidence: Math.min(100, Math.round(40 + Math.abs(net) * 100)), value: net } : { direction: 'none', confidence: 0 }
          }
        } else {
          for (const sec of ORACLE_BUCKETS_SEC) reads[`tickOracle:${sec}`] = { direction: 'none', confidence: 0 }
        }
      } catch {
        for (const sec of ORACLE_BUCKETS_SEC) reads[`tickOracle:${sec}`] = { direction: 'none', confidence: 0 }
      }
    }
    // Next-Expiry Oracle reads for scripts: bare 'nextExpiry' = the best
    // pick (engine honesty floors already applied, null best = none) and
    // 'nextExpiry:<E>' for each ladder rung (1/2/3/5/15) - same smc:<KIND>
    // convention, so a script can pin a horizon without a new language
    // keyword. ONE predict() call feeds all six keys; the plugin's pending
    // dedupe makes the extra poll idempotent on the honesty ledger anyway.
    if (want('nextExpiry', 'nextExpiryBest')) {
      try {
        const expiryOracle = this.ctx.use<NextExpiryService>('nextexpiry')
        const pred = expiryOracle.predict(asset)
        reads.nextExpiry = pred?.best ? { direction: pred.best.direction, confidence: pred.best.confidence, value: pred.best.pWin } : { direction: 'none', confidence: 0 }
        for (const E of EXPIRIES_MIN) {
          const rung = pred?.rows.find((r) => r.expiry === E)
          reads[`nextExpiry:${E}`] = rung && rung.ok && rung.direction !== 'none' ? { direction: rung.direction, confidence: rung.confidence, value: rung.pWin } : { direction: 'none', confidence: 0 }
        }
        // Footprint-completion follow-up (closes a gap flagged in the
        // capability matrix since Phase 8): until now, a script using the
        // bare `nextExpiry` source could see WHAT the oracle's fused best
        // pick thinks (direction/confidence/pWin, via .value) but never
        // WHICH expiry rung (1/2/3/5/15m) that pick actually was -
        // pred.best.expiry existed on the engine's own predict() result the
        // whole time, it just never got its own read. 'nextExpiryBest' is
        // this missing field, exposed the same shape every other MSL source
        // uses (direction mirrors the bare nextExpiry pick so a script can
        // still gate on it the normal way; .value is the chosen expiry in
        // MINUTES, not a probability - documented here and in /signal_vocab
        // precisely because every other nextExpiry* source's .value is a
        // 0-1 probability, so a script reading the wrong one by habit would
        // otherwise silently misinterpret a "5" as "500% win probability").
        reads.nextExpiryBest = pred?.best
          ? { direction: pred.best.direction, confidence: pred.best.confidence, value: pred.best.expiry }
          : { direction: 'none', confidence: 0 }
      } catch {
        reads.nextExpiry = { direction: 'none', confidence: 0 }
        for (const E of EXPIRIES_MIN) reads[`nextExpiry:${E}`] = { direction: 'none', confidence: 0 }
        reads.nextExpiryBest = { direction: 'none', confidence: 0 }
      }
    }
    // Phase 8 of the chart-engine expansion roadmap (binary-options-specific
    // intelligence): the account's REAL current binary payout fraction
    // (0-1) for this asset, as a plain VALUE-only read (no direction - a
    // payout rate has no up/down lean of its own, so it is deliberately
    // NOT forced into a call/put verdict, same honest-no-guess rule
    // 'baseline'/IV-ratio/etc already follow for non-directional data).
    // This is the first place MSL can see payout at all - every expected-
    // value/breakeven calc a script wants (breakeven win-rate needed =
    // 1/(1+payout), EV per $1 staked = winProb*payout - (1-winProb)) is
    // now directly expressible from `payout.value` with plain arithmetic,
    // no new primitive needed for the derived math itself. 0 (not a
    // misleading default like 0.8) when the account reports no payout for
    // this instrument (e.g. a CFD-only asset with no binary/turbo option).
    try {
      const payoutRate = this.market.payoutFor(asset, 'binary')
      reads.payout = { direction: 'none', confidence: 0, value: Number.isFinite(payoutRate) && payoutRate > 0 ? payoutRate : 0 }
    } catch {
      reads.payout = { direction: 'none', confidence: 0, value: 0 }
    }
    // Footprint-completion sweep: closes the "OTC/weekend-session
    // awareness" gap flagged since Phase 8 - no asset.otc()/session flag
    // existed in MSL at all, so a script had no way to tell a genuinely
    // generator-driven OTC/synthetic-weekend instrument apart from a real
    // market one, even though AssetInfo.otc already carries exactly that
    // flag server-side (types.ts) and the auto-trader's own "OTC defense
    // gate" (os-mode.ts) already treats the two very differently. Both are
    // VALUE-ONLY reads, same honest-no-guess shape as 'payout' immediately
    // above - neither an OTC flag nor a weekday number has a directional
    // lean of its own, so neither is ever forced into a call/put verdict.
    // 'otc': 1 when this asset is the OTC/synthetic-generator variant
    // (AssetInfo.otc), 0 for a real-market instrument or if asset lookup
    // fails (the honest "don't know, assume real market" default - never
    // silently treat an unknown asset as OTC, which would suppress trust
    // in a real feed for no reason).
    try {
      const info = this.market.listAssets().find((a) => a.ticker === asset)
      reads.otc = { direction: 'none', confidence: 0, value: info?.otc ? 1 : 0 }
    } catch {
      reads.otc = { direction: 'none', confidence: 0, value: 0 }
    }
    // 'session': wall-clock weekend flag (1 = Sat/Sun UTC, when every real-
    // market instrument is closed and only OTC/synthetic pairs trade at
    // all - 0 otherwise). Deliberately UTC, not the user's local day - IQ
    // Option's own market calendar runs on UTC weekends, and a local-time
    // read would disagree with the broker's actual open/closed state for
    // roughly half the world. Combine with `otc` above for the literal
    // "weekend AND this asset is the synthetic generator" check a script
    // would actually want, e.g. `call when otc.value == 1 and session.value == 1 and ...`.
    {
      const day = new Date().getUTCDay() // 0=Sun, 6=Sat
      reads.session = { direction: 'none', confidence: 0, value: day === 0 || day === 6 ? 1 : 0 }
    }
    if (want('smc')) {
      try {
        const smc = this.ctx.use<SmcScanService>('smcScan')
        const resp = smc.scan(asset, tf)
        for (const kind of ALL_SMC_KINDS) {
          const read = resp.result ? smcNowRead(resp.result, kind) : { direction: 'none' as const, confidence: 0 }
          reads[`smc:${kind}`] = { direction: read.direction, confidence: read.confidence }
        }
      } catch {
        for (const kind of ALL_SMC_KINDS) reads[`smc:${kind}`] = { direction: 'none', confidence: 0 }
      }
    }
    // Technical Summary + Reversal reads PER RUNG - the bare 'technical'/
    // 'reversal' keys above only ever give the whole-ladder consensus or
    // the single most-urgent rung; per direct request ("the technical
    // indicator panel at 1 sec, 2 sec, 3 sec... says strong buy... and
    // reversal panel at 1 sec, 2sec... is not reversing") a script needs
    // to test EACH rung independently, same 'source:<KIND>' colon
    // convention as smc:<KIND>/nextExpiry:<E>/tickOracle:<SEC> above - the
    // part after the colon is one of TECH_LADDER's own tf tokens (1s/2s/
    // 3s/5s/15s/30s/1m/2m/3m/5m/...), identical rungs both panels share.
    // ONE rowFor() call per engine feeds every rung key, same one-call-
    // feeds-every-key shape as the tick-desk block above.
    // Technical: direction/confidence mirror the bare 'technical' case's
    // own formula exactly (score -1..1, confidence 40+|score|*80, clamped
    // 100) - a STRONG BUY/STRONG SELL rung (|score|>=0.5) always reads
    // >=80 confidence, a plain BUY/SELL (|score|>=0.15) reads 52-79, so
    // "says strong buy" is simply `.dir == call and .conf >= 80` (or
    // `.value >= 0.5`) while "says buy" (strong or not) is `.dir == call`.
    if (want('technical')) {
      try {
        const tech = this.ctx.use<TechnicalService>('technical')
        let priceHint = 0
        try {
          priceHint = this.market.getPrice(asset)
        } catch {
          /* rowFor handles a 0 hint */
        }
        const row = tech.rowFor(asset, priceHint)
        for (const rung of TECH_LADDER) {
          const cell = row.cells.find((c) => c.tf === rung.tf)
          if (!cell || !cell.ok || cell.label === 'NEUTRAL') {
            reads[`technical:${rung.tf}`] = { direction: 'none', confidence: 0 }
            continue
          }
          const dir: 'call' | 'put' = cell.score >= 0 ? 'call' : 'put'
          reads[`technical:${rung.tf}`] = { direction: dir, confidence: Math.min(100, Math.round(40 + Math.abs(cell.score) * 80)), value: cell.score }
        }
      } catch {
        for (const rung of TECH_LADDER) reads[`technical:${rung.tf}`] = { direction: 'none', confidence: 0 }
      }
    }
    // Reversal: same honesty rule as the bare 'reversal' case - a rung only
    // claims a direction in its two TRADEABLE states ('reversing' now or
    // 'confirmed'); 'calm'/'forming' honestly reads none, so "is NOT
    // reversing" at a rung is simply `.dir == none` (or `not reversal:1s.active`).
    if (want('reversal')) {
      try {
        const rev = this.ctx.use<ReversalService>('reversal')
        let priceHint = 0
        try {
          priceHint = this.market.getPrice(asset)
        } catch {
          /* rowFor handles a 0 hint */
        }
        const row = rev.rowFor(asset, priceHint)
        for (const rung of TECH_LADDER) {
          const cell = row.cells.find((c) => c.tf === rung.tf)
          if (!cell || !cell.ok || (cell.state !== 'reversing' && cell.state !== 'confirmed') || cell.direction === 'none') {
            reads[`reversal:${rung.tf}`] = { direction: 'none', confidence: 0 }
            continue
          }
          const dir: 'call' | 'put' = cell.direction === 'up' ? 'call' : 'put'
          reads[`reversal:${rung.tf}`] = { direction: dir, confidence: Math.min(100, Math.round(35 + Math.abs(cell.score) * 15)), value: cell.score }
        }
      } catch {
        for (const rung of TECH_LADDER) reads[`reversal:${rung.tf}`] = { direction: 'none', confidence: 0 }
      }
    }
    return reads
  }

  /** Evaluate a saved meta-strategy for one asset+tf right now. Script,
   * when the spec has one, always wins over conditions (see
   * MetaStrategySpec.script's doc comment) - this is the one place that
   * decision is made, so Meta Trader's 'meta-strategy' source and the
   * /meta_strategy_eval REST route both get it for free. */
  evaluate(id: string, asset: string, tf: Timeframe, opts?: { slot?: string }): { spec: MetaStrategySpec; result: MetaEvalResult; price: number } {
    const spec = this.get(id)
    if (!spec) throw new Error(`unknown meta-strategy ${id}`)
    const result = spec.script ? this.evaluateScript(spec.id, spec.script, asset, tf, undefined, this.inputsFor(opts?.slot, spec.id, spec.script)) : this.evaluateConditions(spec, asset, tf)
    let price = 0
    try {
      price = this.market.getPrice(asset)
    } catch {
      /* price stays 0 - caller treats that as "not tradeable right now" */
    }
    return { spec, result, price }
  }

  /** Same contract as evaluate(), but ALSO threads live sub-bar data
   * (the forming bar + raw tick buffer) into the script - the omni-
   * trader's own read path, for a spec that wants `live()`/`tick.*`
   * reactivity instead of waiting for `evaluate()`'s candle-close-only
   * view. Only meaningful for a SCRIPT spec (conditions-built specs never
   * touch strategylang.ts's evaluator at all, so there's nothing to feed
   * live data into) - a conditions-only spec id fails closed here rather
   * than silently falling back to the non-live path, so the caller always
   * knows whether it actually got live reactivity. */
  evaluateLive(
    id: string,
    asset: string,
    tf: Timeframe,
    live: { bar?: MslBarValue; ticks?: readonly { ts: number; price: number }[]; nowMs?: number },
    opts?: { slot?: string },
  ): { spec: MetaStrategySpec; result: MetaEvalResult; price: number } {
    const spec = this.get(id)
    if (!spec) throw new Error(`unknown meta-strategy ${id}`)
    if (!spec.script) {
      return {
        spec,
        result: { direction: 'none', score: 0, confidence: 0, conditions: [], notes: 'omni-trader needs a SCRIPT meta-strategy (live()/tick.* reactivity) - this spec is conditions-built' },
        price: 0,
      }
    }
    const result = this.evaluateScript(spec.id, spec.script, asset, tf, live, this.inputsFor(opts?.slot, spec.id, spec.script))
    let price = 0
    try {
      price = this.market.getPrice(asset)
    } catch {
      /* price stays 0 - caller treats that as "not tradeable right now" */
    }
    return { spec, result, price }
  }

  private evaluateConditions(spec: MetaStrategySpec, asset: string, tf: Timeframe): MetaEvalResult {
    const reads = spec.conditions.map((c) => this.readSource(c.source, asset, tf, c.smcKind, c.expiryMin, c.tickBucketSec))
    return evaluateMetaStrategy(spec, reads)
  }

  /** Build the AI-Lab signal resolver for a meta script - the SAME signal
   * vocabulary the AI Lab's own code editor uses (candle/bar/ha/line/renko/
   * pf/mtf/indicator/indicatorType/indicatorPeriod/builtinSig/engine),
   * evaluated by custom.ts's own signalActive() on this pair's deep candles.
   * Per direct instruction ("let msl have access to all our indicators and
   * strategies") a Meta-Strategy script can now call any of them, not just
   * read the named panel sources. Returns undefined on a thin history (<40
   * closed candles - the chart engines' own floor) - the script then runs
   * reads-only and a signal call fails the script closed, same as before.
   * `cfg` threads the script's validated strategy.<id>.<param> overrides
   * into builtinSig() calls. */
  private scriptResolver(asset: string, tf: Timeframe, cfg?: Record<string, number | boolean | string>): ReturnType<typeof makeSignalResolver> | undefined {
    try {
      const candles = this.market.getCandlesDeep(asset, tf, 240, true)
      if (candles.length < 40) return undefined
      return makeSignalResolver(buildCtx(candles, asset), candles.length - 1, cfg)
    } catch {
      return undefined
    }
  }

  /** MSL's `ind.*`/`ohlc()` primitives need the raw per-bar OHLCV arrays
   * directly (not the resolver-wrapped signal vocabulary) - built from the
   * SAME candle fetch buildCtx() already uses for scriptResolver(), so a
   * script gets both without a duplicate history read. Returns undefined on
   * the same thin-history floor as scriptResolver() (ind.* / ohlc() calls
   * then fail the script closed, same fail-closed convention as every other
   * runtime error here). */
  /** closed bars a script's series carries: 240 normally, 520 when the script reads `nc.*` (the next-candle oracle needs 320+ and reads the last 520 - with 240 `nc.ok()` was ALWAYS false live, so any script gated on it never traded) */
  private seriesBars = 240
  private setSeriesBarsFor(script: string): void {
    // `xp.*` (pair lead/lag) needs a long aligned window: at 240 bars the hit table had n~30 and the lag tests were too noisy to separate a real lead from chance
    this.seriesBars = /\bxp\./.test(script) ? 1000 : /\bnc\./.test(script) ? 520 : 240
  }
  private scriptSeries(asset: string, tf: Timeframe): MslSeriesCtx | undefined {
    try {
      const candles = this.market.getCandlesDeep(asset, tf, this.seriesBars, true)
      if (candles.length < 40) return undefined
      return {
        open: candles.map((k) => k.open),
        high: candles.map((k) => k.high),
        low: candles.map((k) => k.low),
        close: candles.map((k) => k.close),
        volume: candles.map((k) => k.volume ?? 0),
        time: candles.map((k) => k.time),
        asset,
        // `smt.*`: another pair's closed candles on the SAME timeframe, built on demand (and only for the one pair that was named)
        partner: (other: string) => (!other ? undefined : /^BINANCE:/i.test(other) ? binanceLiveSeries(other, tf, this.seriesBars) : this.scriptSeries(other, tf)), // the evaluated pair itself is allowed (xp.* panels compare each row with a fixed list that may include it)
      }
    } catch {
      return undefined
    }
  }

  /** `since()`/`streak()`'s dedup key - the native tf's latest CLOSED
   * bar's own open time (epoch seconds), same convention Candle.time
   * already uses. Cheap (2-candle fetch): called once per evaluateScript()
   * call, not per since()/streak() call site. Returns undefined on a
   * fetch failure - since()/streak() then fail the script closed via
   * EvalEnv.barTimeSec being absent, same convention as every other MSL
   * primitive here. */
  private scriptBarTimeSec(asset: string, tf: Timeframe): number | undefined {
    try {
      const candles = this.market.getCandlesDeep(asset, tf, 2, true)
      return candles.length ? candles[candles.length - 1].time : undefined
    } catch {
      return undefined
    }
  }

  /** MSL's cross-timeframe `ind.rsi(14, "5m")` / `ohlc(-1, "5m")` -
   * builds a memoized `(tf) => MslSeriesCtx | undefined` resolver so a
   * script referencing the SAME other-timeframe tf more than once (e.g.
   * `ind.ema(8, "5m")` and `ind.ema(21, "5m")` in the same script) only
   * fetches that tf's candle history once per evaluateScript()/testScript()
   * call, not once per call site. An unrecognized string (not a real
   * Timeframe) or a too-thin history both resolve to undefined - the
   * evaluator's own requireSeries() turns that into the script's "no data
   * for that tf" error, same fail-closed convention as every other MSL
   * runtime error. */
  private scriptSeriesFor(asset: string): (tf: string) => MslSeriesCtx | undefined {
    const cache = new Map<string, MslSeriesCtx | undefined>()
    return (tf: string) => {
      if (cache.has(tf)) return cache.get(tf)
      const known: readonly string[] = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']
      const result = known.includes(tf) ? this.scriptSeries(asset, tf as Timeframe) : undefined
      cache.set(tf, result)
      return result
    }
  }

  /** Run a strategy-language script against one asset+tf's current
   * source reads, shaped as a MetaEvalResult so it's a drop-in for
   * evaluateMetaStrategy's conditions-built result - every caller
   * (Meta Trader, the REST eval route, this service's own evaluate())
   * gets the same {direction, score, confidence, notes} shape either
   * way, never needing to know which path a given spec took.
   *
   * TWO-PASS because a script's "configure" lines must be known before the
   * reads they affect can be built: pass 1 evaluates on default reads and
   * collects the configure statements; if there are none, pass 1 IS the
   * result. Otherwise the configs are whitelist-validated (unknown key /
   * bad range / unknown strategy id = script error, fail closed), the reads
   * are rebuilt with them applied and the resolver re-threaded, and pass 2's
   * result wins. A script's own configure lines therefore change how ITS
   * sources are computed while never touching live plugin state. */
  /** which data a script wants: an input NAMED dataSource ("iq" | "volume" | "binance"); the slot override wins over the declared default */
  private dataSourceFor(script: string, inputs?: Record<string, MslInputValue>): 'iq' | 'volume' | 'binance' {
    let v: unknown = inputs?.dataSource
    if (v === undefined) {
      try {
        const d = listScriptInputs(script)
        if (d.ok) v = d.inputs.find((i) => i.name === 'dataSource')?.def
      } catch { /* no inputs */ }
    }
    const t = String(v ?? 'iq').toLowerCase()
    return t === 'binance' ? 'binance' : t === 'volume' ? 'volume' : 'iq'
  }

  private evaluateScript(
    specId: string,
    script: string,
    asset: string,
    tf: Timeframe,
    live?: { bar?: MslBarValue; ticks?: readonly { ts: number; price: number }[]; nowMs?: number },
    inputs?: Record<string, MslInputValue>,
  ): MetaEvalResult {
    const mode = this.dataSourceFor(script, inputs)
    if (mode === 'iq') return /\bbinance\./.test(script) ? binanceReaderScope(asset, () => this.otcfpScope(asset, script, () => this.evaluateScriptInner(specId, script, asset, tf, live, inputs), tf)) : this.otcfpScope(asset, script, () => this.evaluateScriptInner(specId, script, asset, tf, live, inputs), tf)
    const block = binanceDataBlock(asset)
    if (block) return { direction: 'none', score: 0, confidence: 0, conditions: [], notes: `no trade: ${block}` }
    return this.market.withDataSource(mode, () => binanceReaderScope(asset, () => this.otcfpScope(asset, script, () => this.evaluateScriptInner(specId, script, asset, tf, live, inputs), tf)))
  }

  /** Regime-board lookup for one pair/tf, with a 5s per-tf memo of the whole board so a universe scan does not rebuild it per pair. */
  private regimeBoardMemo = new Map<string, { ts: number; board: ReturnType<RegimeScanService['global']> }>()
  private regimeBoardLookup(asset: string, tf: string): RegimeBoardLookup | null {
    const now = Date.now()
    let m = this.regimeBoardMemo.get(tf)
    if (!m || now - m.ts > 5_000) {
      m = { ts: now, board: this.ctx.use<RegimeScanService>('regimescan').global({ tf }) }
      this.regimeBoardMemo.set(tf, m)
    }
    const b = m.board
    if (!b.ok) return null
    const lists: [string, typeof b.up][] = [['trend-up', b.up], ['trend-down', b.down], ['ranging', b.ranging], ['noise', b.noise]]
    for (const [kind, rows] of lists) {
      const i = rows.findIndex((r) => r.asset === asset)
      if (i >= 0) return { tf, universe: b.universe, classified: b.classified, counts: b.counts as unknown as Record<string, number>, kind, rank: i + 1, size: rows.length, score: rows[i].score, position: rows[i].position }
    }
    return { tf, universe: b.universe, classified: b.classified, counts: b.counts as unknown as Record<string, number>, kind: 'unlisted', rank: 0, size: 0, score: 0, position: 0.5 }
  }

  /** `regimeboard.*` scope: while a script that mentions regimeboard runs, the Regime tab's board is readable for THIS pair (live only). */
  private regimeBoardScope<T>(asset: string, tf: string, script: string, fn: () => T): T {
    if (!/\bregimeboard\./.test(script)) return fn()
    setRegimeBoardReader({ asset, tf, lookup: (t) => this.regimeBoardLookup(asset, t) })
    try { return fn() } finally { setRegimeBoardReader(null) }
  }

  /** `llboard.*` scope: while a script that mentions llboard runs, the lead/lag board is readable for THIS pair (live only). */
  private llBoardScope<T>(asset: string, tf: string, script: string, fn: () => T): T {
    if (!/\bllboard\./.test(script)) return fn()
    setLlBoardReader({ asset, tf, lookup: (t) => this.ctx.use<LeadLagBoardService>('leadLagBoard').lookup(asset, t) })
    try { return fn() } finally { setLlBoardReader(null) }
  }

  /** `panels.*` scope: while a script that mentions panels. runs, a saved Panel Builder panel is readable for THIS pair (live only). Saves/restores the previous reader so a nested panel evaluation cannot clear the outer one. */
  private panelsScope<T>(asset: string, tf: string, script: string, fn: () => T): T {
    if (!/\bpanels\./.test(script)) return fn()
    const prev = getPanelReader()
    setPanelReader({ asset, tf, read: (name, t) => this.ctx.use<import('./scriptpanel').ScriptPanelService>('scriptpanel').readFor(name, asset, t) })
    try { return fn() } finally { setPanelReader(prev) }
  }

  /** `otcfp.*` scope: while a script that mentions otcfp runs, the OTC footprint collector's tick buffer for THIS pair is readable through buildFootprint (same function as the panel). Memoised per call. */
  private otcfpScope<T>(asset: string, script: string, fn: () => T, tf = '1m'): T {
    fn = ((inner) => () => this.panelsScope(asset, tf, script, () => this.regimeBoardScope(asset, tf, script, () => this.llBoardScope(asset, tf, script, inner))))(fn)
    if (!/\botcfp\./.test(script)) return fn()
    let ticks: ReturnType<OtcFootprintService['ticksFor']> = []
    try { ticks = this.ctx.use<OtcFootprintService>('otcFootprint').ticksFor(asset) } catch { ticks = [] }
    const memo = new Map<string, ReturnType<typeof buildFootprint> | null>()
    const label = this.market.mode === 'live' ? 'sidecar-tick-100ms' : 'sim-tick-1s'
    setOtcFpReader({
      asset,
      build: (minutes, bucketSec) => {
        if (!ticks.length) return null
        const k = `${minutes}|${bucketSec}`
        if (!memo.has(k)) memo.set(k, buildFootprint(ticks, { minutes, bucketSec, asset, dataSourceLabel: label }))
        return memo.get(k) ?? null
      },
    })
    try { return fn() } finally { setOtcFpReader(null) }
  }

  private evaluateScriptInner(
    specId: string,
    script: string,
    asset: string,
    tf: Timeframe,
    live?: { bar?: MslBarValue; ticks?: readonly { ts: number; price: number }[]; nowMs?: number },
    inputs?: Record<string, MslInputValue>,
  ): MetaEvalResult {
    const parsed = parseStrategyScript(script)
    if (!parsed.ok) return { direction: 'none', score: 0, confidence: 0, conditions: [], notes: `script error: ${parsed.error}` }
    // TICKS EVERYWHERE: evaluate() (Meta Trader, Auto Trader bots, Brain) never carries a live context, so tick.* / story.of("ticks") / story.pm() ticks used to fail closed there. Fall back
    // to the same per-asset tick buffer the Omni Trader reads. Replays/backtests never reach this method (they have their own evaluator), so this cannot leak the future into one.
    if (!live || !live.ticks) {
      const tb = this.tickBuffer(asset)
      if (tb && tb.length) live = { ...(live ?? {}), ticks: tb as readonly { ts: number; price: number }[], nowMs: live?.nowMs ?? Date.now() }
    }
    this.setSeriesBarsFor(script)
    const reads = this.buildScriptReads(asset, tf, undefined, script)
    const series = this.scriptSeries(asset, tf)
    const seriesFor = this.scriptSeriesFor(asset)
    // `since()`/`streak()` scope - keyed by THIS spec's id (so two specs
    // reading an identically-worded condition never share memory) plus
    // asset+tf (so the same spec watching two pairs, or the same pair on
    // two timeframes, tracks each independently); barTimeSec is what lets
    // MslStateStore tell "still the same closed bar" from "a new one just
    // closed" apart across repeat polls.
    let spot: number | undefined
    try {
      const px = this.market.getPrice(asset)
      if (Number.isFinite(px) && px > 0) spot = px
    } catch {
      /* no spot - timing.hold falls back to ticks / 5s / bar */
    }
    const state = { keyPrefix: `${specId}|${asset}|${tf}`, barTimeSec: this.scriptBarTimeSec(asset, tf), spot }
    const out = evaluateStrategyScript(parsed.ast, reads, this.scriptResolver(asset, tf), series, seriesFor, live, state, undefined, inputs)
    if (!out.error && out.configs) {
      try {
        validateMslConfigs(out.configs)
      } catch (err) {
        return { direction: 'none', score: 0, confidence: 0, conditions: [], notes: `script error: ${err instanceof Error ? err.message : String(err)}` }
      }
      const reads2 = this.buildScriptReads(asset, tf, out.configs, script)
      const out2 = evaluateStrategyScript(parsed.ast, reads2, this.scriptResolver(asset, tf, out.configs), series, seriesFor, live, state, undefined, inputs)
      return this.explainNoData(this.scriptMetaResult(out2), asset)
    }
    return this.explainNoData(this.scriptMetaResult(out), asset)
  }

  /** the sp/ssp "no live ticks / 5s chart" failure used to read like a generic script bug and was skipped silently; say which pair and why */
  private explainNoData(r: MetaEvalResult, asset: string): MetaEvalResult {
    if (!r.notes.includes('needs live ticks (omni-trader) or a 5s chart')) return r
    return { ...r, notes: `script error: no sub-minute data for ${asset} - the live feed only keeps ~16 pairs warm (charted pair, bot/auto watchlists, and the pinned pairs of a sub-minute strategy in any engine). Chart it, add it to a watchlist, or put it in the engine's watchlist override.` }
  }

  private scriptMetaResult(out: MslEvalResult): MetaEvalResult {
    const score = out.confidence * (out.direction === 'call' ? 1 : out.direction === 'put' ? -1 : 0)
    const notes = out.error ? `script error: ${out.error}` : out.trace.join(' · ') || `script: ${out.direction} ${out.confidence}%`
    return {
      direction: out.direction,
      score,
      confidence: out.confidence,
      conditions: [],
      notes,
      ...(out.expiryMin !== undefined ? { expiryMin: out.expiryMin } : {}),
      ...(out.entry ? { entry: out.entry } : {}),
    }
  }

  /** Dry-run a strategy-script string against one asset+tf WITHOUT saving
   * it - the Meta Strategy Lab's "test" button in its code editor, so a
   * script can be iterated on before committing it (save() still
   * re-validates the syntax on its own, this is purely for live preview).
   * Same two-pass configure contract as evaluateScript; surfaces the
   * script's preferred expiryMin when it set one. */
  testScript(script: string, asset: string, tf: Timeframe, inputs?: Record<string, MslInputValue>, statePrefix?: string): ReturnType<MetaStrategyService['testScriptInner']> {
    const mode = this.dataSourceFor(script, inputs)
    if (mode === 'iq') return /\bbinance\./.test(script) ? binanceReaderScope(asset, () => this.otcfpScope(asset, script, () => this.testScriptInner(script, asset, tf, inputs, statePrefix), tf)) : this.otcfpScope(asset, script, () => this.testScriptInner(script, asset, tf, inputs, statePrefix), tf)
    const block = binanceDataBlock(asset)
    if (block) return { ok: false, error: `dataSource "${mode}": ${block}` }
    return this.market.withDataSource(mode, () => binanceReaderScope(asset, () => this.otcfpScope(asset, script, () => this.testScriptInner(script, asset, tf, inputs, statePrefix), tf)))
  }

  private testScriptInner(script: string, asset: string, tf: Timeframe, inputs?: Record<string, MslInputValue>, statePrefix?: string): { ok: boolean; direction?: 'call' | 'put' | 'none'; confidence?: number; expiryMin?: number; trace?: string[]; price?: number; panel?: MslPanelOut; plots?: MslPlotOut; error?: string } {
    const parsed = parseStrategyScript(script)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    this.setSeriesBarsFor(script)
    const reads = this.buildScriptReads(asset, tf, undefined, script)
    const series = this.scriptSeries(asset, tf)
    const seriesFor = this.scriptSeriesFor(asset)
    // Test-button preview: not a saved spec, so there's no real spec id to
    // scope since()/streak() under - 'test' + asset + tf is stable enough
    // across repeated clicks on the SAME script/pair for a human to see the
    // counters move sensibly, and never collides with a real `meta:...` id.
    const state = { keyPrefix: `${statePrefix ?? 'test'}|${asset}|${tf}`, barTimeSec: this.scriptBarTimeSec(asset, tf) }
    // Studio/test previews of a tick.* script read the real broker tick buffer (same one the omni-trader uses)
    let liveTk: { ticks: readonly { ts: number; price: number }[]; nowMs: number } | undefined
    if (/\b(tick|pulse|foot)\./.test(script)) { try { liveTk = { ticks: (/\btick\./.test(script) ? this.ctx.use<OtcFootprintService>('otcFootprint').ticksFor(asset) : this.ctx.use<OtcFootprintService>('otcFootprint').warmTicksFor(asset)), nowMs: Date.now() } } catch { /* tick.* then reports its own clear error */ } }
    const out = evaluateStrategyScript(parsed.ast, reads, this.scriptResolver(asset, tf), series, seriesFor, liveTk, state, undefined, inputs)
    if (out.error) return { ok: false, error: out.error }
    let final = out
    if (out.configs) {
      try {
        validateMslConfigs(out.configs)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      const reads2 = this.buildScriptReads(asset, tf, out.configs, script)
      final = evaluateStrategyScript(parsed.ast, reads2, this.scriptResolver(asset, tf, out.configs), series, seriesFor, liveTk, state, undefined, inputs)
      if (final.error) return { ok: false, error: final.error }
    }
    let price = 0
    try {
      price = this.market.getPrice(asset)
    } catch {
      /* price stays 0 */
    }
    return { ok: true, direction: final.direction, confidence: final.confidence, ...(final.expiryMin !== undefined ? { expiryMin: final.expiryMin } : {}), trace: final.trace, price, ...(final.panel ? { panel: final.panel } : {}), ...(final.plots ? { plots: final.plots } : {}) }
  }

  /** Same shape as buildScriptReads(), but computes ONLY the sources in
   * SAFE_BACKTEST_SOURCES directly via readSource() - every other key
   * defaults to an inert `{direction:'none',confidence:0}` WITHOUT ever
   * calling the plugin that owns it. This is deliberately a separate,
   * narrower function rather than a flag on buildScriptReads(): that
   * function's whole contract is "compute the full map, unconditionally,
   * every call" (see its own doc comment), which is exactly what must NOT
   * happen during a backtest replay (see SAFE_BACKTEST_SOURCES' doc
   * comment on why calling smcScan/accute/nextexpiry/etc. during replay
   * would corrupt their real accuracy-tracking state, not just read stale
   * data) - backtestMeta() only ever reaches here after confirming (via
   * collectFieldSources) the script doesn't reference any of those keys
   * anyway, so leaving them 'none' here changes nothing the script reads. */
  private buildReplaySafeReads(asset: string, tf: Timeframe, cfg?: Record<string, number | boolean | string>, needed?: ReadonlySet<string> | null): Record<string, MslSourceRead> {
    const toMsl = (r: MetaSourceRead): MslSourceRead => ({ direction: r.direction, confidence: r.confidence, ...(r.value !== undefined ? { value: r.value } : {}) })
    const none: MslSourceRead = { direction: 'none', confidence: 0 }
    const reads: Record<string, MslSourceRead> = {}
    for (const s of META_CONDITION_SOURCES) reads[s] = none
    for (const s of SAFE_BACKTEST_SOURCES) {
      // SPEED: a script only ever reads the sources it names (collectFieldSources), so the rest stay 'none' instead of running every chart engine on every replayed bar
      if (needed && !needed.has(s)) continue
      reads[s] =
        s === 'candle' || s === 'bar' || s === 'heikinAshi' || s === 'line' || s === 'area' || s === 'baseline' || s === 'deltaProfile' || s === 'technical' || s === 'reversal'
          ? toMsl(this.readSource(s, asset, tf))
          : toMsl(this.readSource(s, asset, tf, undefined, undefined, undefined, cfg))
    }
    // `smc:<KIND>` keys: one replay-time scan feeds every kind (only when the script references the smc family)
    if (!needed || needed.has('smc')) {
      const sc = this.smcResult(asset, tf)
      for (const kind of ALL_SMC_KINDS) { const rd = sc ? smcNowRead(sc, kind) : { direction: 'none' as const, confidence: 0 }; reads[`smc:${kind}`] = { direction: rd.direction, confidence: rd.confidence } }
    }
    // The three value-only reads (payout/otc/session) are cheap, side-
    // effect-free, and not plugin-scan-dependent - same blocks buildScriptReads
    // uses, duplicated here rather than factored out so this function stays
    // self-contained and obviously safe to audit on its own.
    try {
      const payoutRate = this.market.payoutFor(asset, 'binary')
      reads.payout = { direction: 'none', confidence: 0, value: Number.isFinite(payoutRate) && payoutRate > 0 ? payoutRate : 0 }
    } catch {
      reads.payout = { direction: 'none', confidence: 0, value: 0 }
    }
    try {
      const info = this.market.listAssets().find((a) => a.ticker === asset)
      reads.otc = { direction: 'none', confidence: 0, value: info?.otc ? 1 : 0 }
    } catch {
      reads.otc = { direction: 'none', confidence: 0, value: 0 }
    }
    return reads
  }

  /** Wrap a saved meta spec as a StrategyDef for the Optimizer / Walk-Forward / Asset Sweep engines. evaluate(candles) replays the script as of the LAST candle's time (setReplayAsof hides
   * everything later, exactly like backtestMeta), so there is no look-ahead. Results are memoised per (asset, tf, bar) because those engines revisit the same bars across folds and passes.
   * A source with no history (oracle, tick buffers, ...) is rejected up front with the same clear message the Single Run gives. */
  asStrategyDef(id: string): StrategyDef | undefined {
    const spec = this.get(id)
    if (!spec) return undefined
    let ast: MslAst | null = null
    if (spec.script) {
      const parsed = parseStrategyScript(spec.script)
      if (!parsed.ok) throw new Error(`${spec.id}: script error - ${parsed.error}`)
      ast = parsed.ast
      for (const name of collectFieldSources(ast)) {
        const base = name.includes(':') ? name.slice(0, name.indexOf(':')) : name
        if (UNSAFE_BACKTEST_SOURCES.has(base as MetaConditionSource)) throw new Error(`${spec.id} uses '${name}' - that source reads another plugin's LIVE-only scan cache or tick buffer with no historical record, so it can't be honestly replayed. Remove it (it can stay in a separate live-only spec) to backtest the rest of this script.`)
      }
    } else {
      if (!spec.conditions.length) throw new Error(`${spec.id} has no conditions and no script - nothing to backtest`)
      for (const c of spec.conditions) if (!SAFE_BACKTEST_SOURCES.has(c.source)) throw new Error(`${spec.id} uses condition source '${c.source}' - that source has no historical record, so it can't be honestly replayed.`)
    }
    const needed: Set<string> = ast ? new Set([...collectFieldSources(ast)].map((n) => (n.includes(':') ? n.slice(0, n.indexOf(':')) : n))) : new Set(spec.conditions.map((c) => c.source as string))
    const cache = new Map<string, StrategyEval>()
    const defParams = this.inputParams(spec.id)
    const secToTf = (sec: number): Timeframe | undefined => (ALL_TIMEFRAMES as readonly string[]).find((t) => TIMEFRAME_SECONDS[t as Timeframe] === sec) as Timeframe | undefined
    return {
      id: spec.id,
      name: spec.name,
      description: 'Meta-Strategy Lab spec replayed bar by bar',
      params: this.inputParams(spec.id),
      evaluate: (candles, params, hints) => {
        const none = (notes: string): StrategyEval => ({ direction: 'none', score: 0, notes })
        const n = candles.length
        const asset = hints?.asset
        if (!asset || n < 2) return none('meta replay needs the asset')
        const tf = (hints?.tf as Timeframe | undefined) ?? secToTf(candles[n - 1].time - candles[n - 2].time)
        if (!tf) return none('meta replay could not tell the timeframe')
        const t = candles[n - 1].time
        // the swept `input` values for THIS run (numbers only; anything absent keeps the script's own default)
        const overrides: Record<string, MslInputValue> = {}
        for (const pr of defParams) { const v = Number((params as Record<string, unknown> | undefined)?.[pr.key]); if (Number.isFinite(v) && v !== pr.default) overrides[pr.key] = v }
        const ovSig = Object.keys(overrides).length ? JSON.stringify(overrides) : ''
        const key = `${asset}|${tf}|${t}|${ovSig}`
        const hit = cache.get(key)
        if (hit) return hit
        const wasReplay = this.inReplay
        this.inReplay = true
        let out: StrategyEval
        try {
          this.market.setReplayAsof(t)
          let result: MetaEvalResult
          try {
            let rsv: ReturnType<typeof makeSignalResolver> | undefined, rsvDone = false
            const lazy = ((fn: string, args: unknown) => { if (!rsvDone) { rsv = this.scriptResolver(asset, tf); rsvDone = true } if (!rsv) throw new Error(`unknown function "${fn}"`); return (rsv as (f: string, a: unknown) => MslSourceRead)(fn, args) }) as never
            result = spec.script
              ? this.scriptMetaResult(evaluateStrategyScript(ast!, this.buildReplaySafeReads(asset, tf, undefined, needed), lazy, this.scriptSeries(asset, tf), this.scriptSeriesFor(asset), undefined, { keyPrefix: `opt:${spec.id}|${asset}|${tf}|${ovSig}`, barTimeSec: t }, undefined, ovSig ? overrides : undefined))
              : this.evaluateConditions(spec, asset, tf)
          } catch (err) {
            result = { direction: 'none', score: 0, confidence: 0, conditions: [], notes: `replay error: ${err instanceof Error ? err.message : String(err)}` }
          }
          out = { direction: result.direction, score: result.score, notes: result.notes ?? '' }
        } finally {
          this.inReplay = wasReplay
          this.market.setReplayAsof(null)
        }
        if (cache.size > 20000) cache.clear()
        cache.set(key, out)
        return out
      },
    }
  }

  /**
   * Backtest a saved Meta-Strategy spec (conditions-built OR script-built)
   * over its own asset's REAL archived candle history.
   *
   * Mechanism: this is a bar-by-bar replay, same shape as strategies/
   * backtest.ts's binary-mode loop, except each step calls market's
   * setReplayAsof(candle.time) FIRST so every candle-derived read anywhere
   * under evaluate() - renko, technical/reversal's whole ladder, the MSL
   * `ind.*`/`renko.*`/etc. signal-function vocabulary - transparently sees
   * ONLY bars up to that point, not the live feed (see market-data.ts's
   * replayAsof). `inReplay` additionally bypasses Technical/Reversal's TTL
   * cache (wall-clock-keyed, meaningless against a simulated asof clock)
   * and ladderdata.ts's gatherTicks() honestly degrades the 1s/2s/3s rungs
   * to "not ok" (no archived tick history exists to replay).
   *
   * Safety gate (see SAFE_BACKTEST_SOURCES/UNSAFE_BACKTEST_SOURCES): a spec
   * that references ANY source reading another plugin's live-only scan
   * cache or tick buffer is rejected up front, naming the exact source,
   * rather than silently running a replay that would either read garbage
   * or corrupt that plugin's own real-time stats. A script spec additionally
   * NEVER goes through evaluateScript()/buildScriptReads() during replay -
   * buildReplaySafeReads() above computes only the safe subset directly, so
   * there is no path by which replay can reach an unsafe plugin even
   * transiently.
   */
  backtestMeta(
    id: string,
    asset: string,
    tf: Timeframe,
    opts: {
      amount?: number; payout?: number; expiryBars?: number; warmupBars?: number; startEquity?: number
      stakePlan?: BacktestOptions['stakePlan']; direction?: 'call' | 'put' | 'both'; edgeTrigger?: boolean
      spreadPct?: number; slippagePct?: number; commissionPct?: number; timeFilter?: TimeFilter; regimeFilter?: RegimeSliceFilter
      /** edited values for the script's number `input`s (the Backtest Lab's parameter boxes) */
      params?: Record<string, number | string>
    } = {},
  ): BacktestResult {
    const spec = this.get(id)
    if (!spec) throw new Error(`unknown meta-strategy ${id}`)
    const inputOverrides: Record<string, MslInputValue> = {}
    for (const pr of this.inputParams(id)) { const v = Number(opts.params?.[pr.key]); if (Number.isFinite(v) && v !== pr.default) inputOverrides[pr.key] = v }
    const ovSig = Object.keys(inputOverrides).length ? JSON.stringify(inputOverrides) : ''
    let ast: MslAst | null = null
    if (spec.script) {
      const parsed = parseStrategyScript(spec.script)
      if (!parsed.ok) throw new Error(`${spec.id}: script error - ${parsed.error}`)
      ast = parsed.ast
      for (const name of collectFieldSources(ast)) {
        // AUDIT FIX: a colonized source (smc:CHOCH, tickOracle:60,
        // tickTechnical:300, nextExpiry:5, ...) was never literally a member
        // of UNSAFE_BACKTEST_SOURCES (only the bare 'smc'/'smcNow'/
        // 'tickOracle'/'tickTechnical'/'nextExpiry' names are), so a script
        // reading e.g. `smc:CHOCH.dir` sailed straight past this gate and
        // into a replay where that exact key was never populated at all
        // (buildReplaySafeReads() only fills SAFE_BACKTEST_SOURCES keys) -
        // not even 'none', just missing, which is a confusing per-bar
        // runtime error instead of the clear upfront rejection every other
        // unsafe source gets. 'technical:<TF>'/'reversal:<TF>' are NOT
        // affected (their bare names are already in SAFE_BACKTEST_SOURCES),
        // so stripping to the base name before checking is safe for those
        // too - it only ever makes the unsafe check MORE inclusive, never
        // rejects a safe colonized source by mistake.
        const base = name.includes(':') ? name.slice(0, name.indexOf(':')) : name
        if (UNSAFE_BACKTEST_SOURCES.has(base as MetaConditionSource)) {
          throw new Error(
            `${spec.id} uses '${name}' - that source reads another plugin's LIVE-only scan cache or tick buffer with no historical record, so it can't be honestly replayed. Remove it (it can stay in a separate live-only spec) to backtest the rest of this script.`
          )
        }
      }
    } else {
      if (!spec.conditions.length) throw new Error(`${spec.id} has no conditions and no script - nothing to backtest`)
      for (const c of spec.conditions) {
        if (!SAFE_BACKTEST_SOURCES.has(c.source)) {
          throw new Error(
            `${spec.id} uses condition source '${c.source}' - that source reads another plugin's LIVE-only scan cache or tick buffer with no historical record, so it can't be honestly replayed.`
          )
        }
      }
    }

    const candles: Candle[] = this.market.getCandlesDeep(asset, tf, 2200, true)
    if (candles.length < 300) throw new Error(`not enough candle history for a meaningful backtest (${candles.length} bars)`)

    const payout = opts.payout ?? 0.85
    const amount = Math.max(0.01, opts.amount ?? 10)
    const expiryBars = Math.max(1, opts.expiryBars ?? 1)
    const warmup = Math.max(40, Math.min(candles.length - 20, opts.warmupBars ?? 300)) // SAFE_BACKTEST_SOURCES engines want >=300 bars of their own warmup
    let equity = opts.startEquity ?? 1000
    const startEquity = equity
    const trades: BacktestTrade[] = []
    const equityCurve: { time: number; value: number }[] = []
    const rets: number[] = []
    let peak = equity
    let maxDD = 0
    // same Backtest Lab options strategies/backtest.ts honours (compounding ladder, side filter, edge trigger, costs) - previously ignored here
    const wantDir = opts.direction ?? 'both'
    const costPct = Math.max(0, opts.spreadPct ?? 0) + Math.max(0, opts.slippagePct ?? 0)
    const commissionPct = Math.max(0, opts.commissionPct ?? 0)
    const compoundPlan = opts.stakePlan?.kind === 'compound' ? opts.stakePlan : null
    const cycle: CompoundCycle = { pot: 0, rollN: 0, halted: false }
    let compoundCycles = 0
    let timeSkipped = 0
    const regimeOk = regimeSliceActive(opts.regimeFilter) ? regimeMask(candles, opts.regimeFilter) : null
    let regimeSkipped = 0
    let prevEvalDir: 'call' | 'put' | 'none' = 'none'

    // a script's reads are computed only for the sources it references; a conditions-built spec needs its own conditions' sources
    const needed: Set<string> | null = ast ? new Set([...collectFieldSources(ast)].map((n) => (n.includes(':') ? n.slice(0, n.indexOf(':')) : n))) : new Set(spec.conditions.map((c) => c.source as string))
    this.inReplay = true
    try {
      const deadline = Date.now() + 90_000
      for (let i = warmup; i < candles.length - expiryBars; i++) {
        if ((i & 7) === 0) checkBudget('meta-strategy backtest')
        // never hang silently: the replay is synchronous, so say plainly when it is too heavy instead of leaving the lab on "Running..."
        if ((i - warmup) % 25 === 0 && Date.now() > deadline) throw new Error(`replay too slow: ${i - warmup} of ${candles.length - expiryBars - warmup} bars in 90 s - this strategy reads heavy chart-engine sources every bar; try a shorter history, a larger timeframe, or remove the heavy sources`)
        this.market.setReplayAsof(candles[i].time)
        let result: MetaEvalResult
        // the signal resolver (a full chart-engine context over 240 bars) is built only if the script actually calls a signal function on this bar
        let rsv: ReturnType<typeof makeSignalResolver> | undefined, rsvDone = false
        const lazyResolver = (): NonNullable<Parameters<typeof evaluateStrategyScript>[2]> => ((fn: string, args: unknown) => { if (!rsvDone) { rsv = this.scriptResolver(asset, tf); rsvDone = true } if (!rsv) throw new Error(`unknown function "${fn}"`); return (rsv as (f: string, a: unknown) => MslSourceRead)(fn, args) }) as never
        try {
          result = spec.script
            ? this.scriptMetaResult(
                evaluateStrategyScript(ast!, this.buildReplaySafeReads(asset, tf, undefined, needed), lazyResolver(), this.scriptSeries(asset, tf), this.scriptSeriesFor(asset), undefined, {
                  keyPrefix: `backtest:${spec.id}|${asset}|${tf}|${ovSig}`,
                  barTimeSec: candles[i].time,
                }, undefined, ovSig ? inputOverrides : undefined)
              )
            : this.evaluateConditions(spec, asset, tf)
        } catch (err) {
          result = { direction: 'none', score: 0, confidence: 0, conditions: [], notes: `replay error: ${err instanceof Error ? err.message : String(err)}` }
        }
        if (compoundPlan && cycle.halted) { cycle.pot = 0; cycle.rollN = 0; cycle.halted = false; compoundCycles++ } // stopOnLoss / periods ended a cycle: reseed at base like strategies/backtest.ts
        if (wantDir !== 'both' && result.direction !== 'none' && result.direction !== wantDir) result = { ...result, direction: 'none' }
        if (opts.edgeTrigger) {
          const suppress = result.direction !== 'none' && result.direction === prevEvalDir
          prevEvalDir = result.direction
          if (suppress) continue
        }
        if (result.direction === 'none') continue
        const entryTs = candles[i].time + TIMEFRAME_SECONDS[tf]
        if (regimeOk && !regimeOk[i]) { regimeSkipped++; continue }
        if (timeFilterActive(opts.timeFilter) && !passesTimeFilter(entryTs, opts.timeFilter)) { timeSkipped++; continue }
        const rawEntry = candles[i].close
        const entry = result.direction === 'call' ? rawEntry * (1 + costPct / 100) : rawEntry * (1 - costPct / 100)
        const exitCandle = candles[i + expiryBars]
        const stake = Math.min(compoundPlan ? compoundStakeFor(compoundPlan, cycle) : amount, equity)
        if (stake <= 0) break
        const commission = stake * (commissionPct / 100)
        const won = result.direction === 'call' ? exitCandle.close > entry : exitCandle.close < entry
        const draw = exitCandle.close === entry
        const pnl = (draw ? 0 : won ? stake * payout : -stake) - commission
        equity += pnl
        rets.push(pnl / Math.max(stake, 0.01))
        if (compoundPlan && !draw) compoundSettle(compoundPlan, cycle, won, stake, payout)
        trades.push({
          ts: exitCandle.time,
          entryTs,
          side: result.direction,
          entry,
          exit: exitCandle.close,
          amount: stake,
          pnl,
          status: draw ? 'push' : won ? 'won' : 'lost',
        })
        if (equity > peak) peak = equity
        const dd = peak - equity
        if (dd > maxDD) maxDD = dd
        equityCurve.push({ time: exitCandle.time, value: equity })
      }
    } finally {
      this.inReplay = false
      this.market.setReplayAsof(null)
    }

    const wins = trades.filter((t) => t.status === 'won').length
    const losses = trades.filter((t) => t.status === 'lost').length
    const grossWin = trades.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0)
    const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((a, t) => a + t.pnl, 0))
    const tsSorted = trades.map((t) => t.ts).sort((a, b) => a - b)
    let meanGapSec = 0
    if (tsSorted.length > 1) {
      let gaps = 0
      for (let i = 1; i < tsSorted.length; i++) gaps += tsSorted[i] - tsSorted[i - 1]
      meanGapSec = gaps / (tsSorted.length - 1)
    }
    const periodsPerYear = meanGapSec > 0 ? (365 * 24 * 3600) / meanGapSec : 252
    const byDirection = directionBreakdown(trades)

    return {
      strategy: spec.id,
      asset,
      tf,
      mode: 'binary',
      params: {},
      candlesTested: Math.max(0, candles.length - warmup),
      trades,
      equityCurve,
      metrics: {
        totalTrades: trades.length,
        wins,
        losses,
        winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
        netPnl: equity - startEquity,
        profitFactor: grossLoss === 0 ? (grossWin > 0 ? 99 : 0) : grossWin / grossLoss,
        maxDrawdown: maxDD,
        maxDrawdownPct: startEquity > 0 ? (maxDD / startEquity) * 100 : 0,
        sharpe: sharpeRatio(rets, periodsPerYear),
        expectancy: trades.length ? (equity - startEquity) / trades.length : 0,
        finalEquity: equity,
        startEquity,
        byDirection,
      },
      ...(compoundPlan ? { compoundCycles } : {}),
      timeStats: timeStats(trades, expiryBars * TIMEFRAME_SECONDS[tf], opts.timeFilter?.utcOffsetHours ?? 0),
      ...(timeFilterActive(opts.timeFilter) ? { timeFilter: { ...opts.timeFilter, skipped: timeSkipped } } : {}),
      ...(regimeOk && opts.regimeFilter ? { regimeFilter: regimeSliceReport(opts.regimeFilter, regimeSkipped) } : {}),
    }
  }
}

export const metaStrategyPlugin: Plugin = {
  name: 'meta-strategy',
  start: async (ctx) => {
    const svc = new MetaStrategyService()
    ctx.provide('metaStrategy', svc)
    await svc.start(ctx)
  },
}
