// IQAIR//OS - Meta Trader plugin
//
// Per direct instruction: "it will be like auto trader, but without its
// frictions". The auto-trader (plugins/os-mode.ts) earns its caution the
// hard way - OTC defense gate, a payout floor, a vol-spike gate, pacing,
// per-asset cooldowns, daily profit/loss limits, a memory-gate rule check,
// smart staking/compounding, streak-breaker benching - a decade of "why
// didn't it trade" and "why did it trade THAT" lessons, each bolted on for
// a reason. Meta Trader deliberately skips ALL of that: one flat stake, no
// cooldown beyond "don't open a second position on a pair that already has
// one open", no pacing, no payout/vol/OTC gating, no streak memory. It is
// NOT a replacement for the auto-trader - it is a faster, dumber executor
// for signal sources that don't need that machinery to be trustworthy,
// built on top of reads that are already fused/calibrated/honesty-tracked
// upstream (the Oracle, Accute, a saved meta-strategy spec) or that are
// simple enough that the "now" moment itself is the whole signal (one SMC
// concept firing on this exact candle).
//
// What it will NEVER skip: the kernel's own account-level protections.
// ExecutionService.placeOrder() enforces the kill switch, the base risk
// manager, market-open checks, balance checks - those live one layer below
// every caller (auto-trader, bots, manual /trade, this) and apply no
// matter who is asking. "Without its frictions" means Meta Trader's OWN
// self-imposed caution, never the floor under all of them. It is also still
// gated by the global OS mode (plugins/os-mode.ts) exactly like the
// auto-trader and autopilot bots: flipping to HUMAN stands this down too -
// one switch, no exceptions.
//
// Signal sources (MetaTraderSource below), per direct instruction:
//   - 'meta-strategy' - a saved panel-combinator spec (plugins/
//                       metastrategy.ts), market-wide, same shape the
//                       auto-trader's own 'meta-strategy' source uses.
//   - 'oracle'        - the Next-Candle Oracle's fused read (plugins/
//                       nextcandle.ts predict()) - already honesty-tracked.
//   - 'next-expiry'   - the Next-Expiry Oracle's fused best pick across the
//                       1/2/3/5/15-minute ladder (plugins/nextexpiry.ts
//                       predict()) - minute-native (the configured tf is
//                       deliberately ignored, the ladder has no tf axis),
//                       already honesty-tracked per (asset, expiry) window
//                       with its own calibration + driver-weight loop.
//   - 'accute'        - the Accute fused read (plugins/accute.ts signal())
//                       - already a weighted multi-driver fusion.
//   - 'smc'           - the SMC scanner's AGGREGATE "now" read: every
//                       concept that fired on the CURRENT candle (barsAgo
//                       === 0) across all 15 kinds, majority direction -
//                       deliberately NOT the panel's blended summary (which
//                       mixes in older hits too; "taking the now" per
//                       direct instruction means only this instant counts).
//   - 'smc-<kind>'    - each of the 15 SMC concepts (FVG, IFVG, Order
//                       Block, Breaker Block, Liquidity Sweep, BOS, CHoCH,
//                       OTE, KRM, Supply & Demand, Support & Resistance,
//                       Breakout, CRT, Power of 3, Silver Bullet) as its
//                       OWN separate signal source, same "now" (barsAgo
//                       === 0) requirement - per direct instruction to
//                       "build all the smc strats separately and make them
//                       each a signal source".
//
// This is the backend/signal-source layer only ("let's build this out
// first") - no UI panel yet. REST surface mirrors the auto-trader's own
// shape: GET /meta_trader_status, POST /meta_trader_config.

import { recordRiskOutcome } from '../analytics/mslrisk'
import type { Plugin, KernelContext } from '../kernel'
import type { Store } from '../store'
import type { AssetCategory, Timeframe, TradeKind } from '../types'
import { BLITZ_MAX_SEC, ALL_TIMEFRAMES, TIMEFRAME_SECONDS } from '../types'
import type { MarketDataService } from './market-data'
import type { NextCandleService } from './nextcandle'
import type { NextExpiryService } from './nextexpiry'
import type { AccuteService } from './accute'
import type { MetaStrategyService } from './metastrategy'
import type { MetaEvalResult } from '../analytics/metastrategy'
import type { SmcScanService } from './smcscan'
import type { SmcKind, SmcScanResult } from '../analytics/smc'
import { smcNowRead, smcAnyAgrees } from '../analytics/smc'
import type { OsMode } from './os-mode'
import type { Candle } from '../types'
import { renkoBricks } from '../analytics/renko'
import { SweepEdgeMemory } from '../analytics/edge'
import { correlatedWith, ScanRotation } from '../analytics/correlation'
import { AMBIGUOUS_LOCK_SEC, finiteOr, isAmbiguousOrder, staleFeedReason } from '../analytics/traderguard'
import { scanSetups, excludeHeld, SetupCache } from '../analytics/setupscan'
import type { SignalService } from './signal'
import { inMarketScope } from '../lib/otc'
import { regimeAllows, cleanRegimeWants, cleanRegimeTf, type RegimeFilterConfig, type RegimeReader } from '../lib/regimeFilter'

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const finGte = (v: number, floor: number): boolean => Number.isFinite(v) && v >= floor

/** Same liquid-first candidate ordering the auto-trader's pickers use
 * (os-mode.ts's own LIQUID_CANDIDATES) - duplicated rather than imported,
 * same dependency-isolation reasoning every small constant copy in this
 * codebase uses (see e.g. analytics/momentumscore.ts's module header). */
const LIQUID_CANDIDATES = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'XAUUSD', 'BTCUSD']
/** Bound on how many candidates one tick evaluates - a universe spike
 * shouldn't turn one 10s tick into a multi-second stall. */
const SUB_MINUTE_CAP = 6 // pairs a sub-minute script (story.sp/ssp, tick.*, timing.*) scans: it needs each pair's live 5s/tick path, and only live-polled pairs have one
const MAX_TICK_CANDIDATES = 50 // default scan window (`scanBatch`, 10-300): the pool is shuffled and visited in windows of this size so every open pair is looked at over successive ticks
/** Up to this many ranked candidates get a REAL placeOrder attempt per
 * tick before giving up - a transient broker rejection on the top pick
 * shouldn't waste the whole cycle when the next-best candidate would have
 * placed fine. */
const MAX_PLACE_ATTEMPTS_PER_TICK = 5
/** Same hard-stop contract the auto-trader's HARD_STOP_RE uses: these
 * rejection reasons are account/risk-level, not "try a different pair" -
 * retrying another candidate would just hit the identical wall. */
const HARD_STOP_RE =
  /kill switch engaged|market closed for|amount must be positive|exceeds max stake|insufficient balance|live balance unknown|live broker not connected|unknown asset |no price feed|execution service unavailable/i

/** AUDIT: minimum CLOSED candles the renko confluence sources require
 * before they'll qualify a pair. renkoBricks() itself is thin-history-safe
 * (no bricks -> trend 'none'), but a 2-3 candle series yields a 1-2 brick
 * "trend" whose `40 + streak*12` confidence proxy can blend over the SMC
 * agreement into a passing score - a boot-warmup artifact, not a read.
 * Every other source here fails closed on thin history because its engine
 * throws or returns no lean; this gives the renko paths the same floor. */
const MIN_CANDLES_FOR_RENKO = 50

/** P1 AUDIT FIX - fresh-edge discipline for the LEVEL-shaped signal sources.
 * meta-strategy/oracle/accute/renko-smc/renko-smc-majority read conditions
 * that can stay true for many consecutive ticks ("oracle says call, 72%",
 * "renko is 4 bricks up") - without edge memory, the FIRST tick after
 * enable (or after a restart, or after a position closes) happily trades
 * the STALE MIDDLE of a condition that has been true for an hour, exactly
 * what the auto-trader's SweepEdgeMemory exists to prevent. Gated sources
 * now run the same contract: first sweep after an arm/restart/source
 * switch is COLD (every qualifier is backfilled and skipped - arming can
 * never trade an already-true read), a qualifier the memory has never seen
 * is a fresh edge (trades), a key stamped on execution stays held until
 * its read observably lapses (evaluated-but-no-longer-qualifying) or flips
 * (opposite key = unseen = fresh). 'next-expiry' is in this set too: its
 * best pick is window-anchored (re-issued per 1m bar, so it can hold for
 * many consecutive 10s ticks inside one window exactly like the candle
 * oracle's read can). The SMC sources are deliberately NOT in
 * this set: barsAgo===0 is inherently "just fired on THIS candle" (per
 * direct instruction "taking the now" means only this instant counts), so
 * each new candle's firing is by construction a fresh event, not a held
 * level - gating those would change their designed behavior. */
const EDGE_GATED_SOURCES: ReadonlySet<string> = new Set(['meta-strategy', 'oracle', 'next-expiry', 'accute', 'renko-smc', 'renko-smc-majority'])

/** AUDIT FIX - same bug os-mode.ts's own BROKER_UNAVAILABLE_RE/
 * assetRejectedUntil was built to fix for the auto-trader, ported here
 * because Meta Trader never had an equivalent: a broker rejection like
 * "order rejected: Cannot purchase an option (the asset is not available
 * at the moment)" does NOT match HARD_STOP_RE, so the tick loop above just
 * tries the next-ranked candidate THIS tick and moves on - but nothing
 * persisted that rejection anywhere. If the rejected asset is still the
 * top-ranked candidate (e.g. tied at 100% confidence, as a "now" SMC read
 * commonly is), the VERY NEXT tick (10s later) picks the exact same
 * already-known-untradable asset again, gets the exact same rejection
 * again, forever - which is exactly what "standing down: order rejected:
 * Cannot purchase an option..." repeating on the same pair every tick is.
 * This is almost always our own open/closed cache lagging IQ's real
 * schedule (OTC closures, mid-session suspensions, a stale active_id), not
 * a misconfiguration - so the fix is the same as os-mode.ts's: take the
 * asset off the table for a while (not forever) rather than retrying it
 * every single tick. */
const BROKER_UNAVAILABLE_RE =
  /not available at the moment|is not a (?:turbo\/binary\/digital|digital\/turbo\/binary) instrument|active\b[^.]*not found|is suspended|active is suspended|suspended\b/i
const BROKER_UNAVAILABLE_COOLDOWN_SEC = 600

const SMC_KIND_SOURCE: Record<SmcKind, string> = {
  FVG: 'smc-fvg',
  IFVG: 'smc-ifvg',
  ORDER_BLOCK: 'smc-order-block',
  BREAKER_BLOCK: 'smc-breaker-block',
  LIQUIDITY_SWEEP: 'smc-liquidity-sweep',
  BOS: 'smc-bos',
  CHOCH: 'smc-choch',
  OTE: 'smc-ote',
  KRM: 'smc-krm',
  SUPPLY_DEMAND: 'smc-supply-demand',
  SUPPORT_RESISTANCE: 'smc-support-resistance',
  BREAKOUT: 'smc-breakout',
  CRT: 'smc-crt',
  POWER_OF_3: 'smc-power-of-3',
  SILVER_BULLET: 'smc-silver-bullet',
  EQH_EQL: 'smc-eqh-eql',
  REJECTION_BLOCK: 'smc-rejection-block',
  INDUCEMENT: 'smc-inducement',
}
/** Reverse lookup: signalSource string -> the one SmcKind it trades. */
const SOURCE_SMC_KIND: Record<string, SmcKind> = Object.fromEntries(
  Object.entries(SMC_KIND_SOURCE).map(([k, v]) => [v, k as SmcKind]),
) as Record<string, SmcKind>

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
  | 'smc-eqh-eql'
  | 'smc-rejection-block'
  | 'smc-inducement'
  | 'renko-smc'
  | 'renko-smc-majority'

export const META_TRADER_SOURCES: readonly MetaTraderSource[] = [
  'meta-strategy',
  'oracle',
  'next-expiry',
  'accute',
  'smc',
  ...(Object.values(SMC_KIND_SOURCE) as MetaTraderSource[]),
  'renko-smc',
  'renko-smc-majority',
]

/** Deliberately simpler than the auto-trader's full StakePlan (client.ts) -
 * no periods/derisk/reseed-limit machinery, just the core compounding loop:
 * win folds a share of the payout into the pot, loss burns the stake back
 * out (and, by default, halts the cycle until restart() - same "a loss
 * ends the compound run" convention the auto-trader uses). */
export interface MetaStakePlan {
  kind: 'compound'
  base: number
  /** % of the WON amount folded into the pot each win. Default 100. */
  rollPct?: number
  /** caps the fold to this % of the stake risked, even at a higher real
   * payout. Default 70. */
  payoutCap?: number
  /** false = keep rolling through a loss (burn the pot, don't halt).
   * Default true. */
  stopOnLoss?: boolean
}

export interface MetaTraderConfig {
  enabled: boolean
  signalSource: MetaTraderSource
  /** only meaningful when signalSource === 'meta-strategy' - which saved
   * combinator spec (plugins/metastrategy.ts) to trade. */
  metaStrategyId?: string
  tf: Timeframe
  direction: 'call' | 'put' | 'both'
  /** 0-100 - the one quality gate this engine always keeps (deliberately:
   * "no frictions" means no SELF-IMPOSED pacing/payout/vol gating by
   * default, not "trade literally anything"). */
  minConfidence: number
  stake: number
  /** max concurrently open meta-trader positions, across all assets. */
  maxOpen: number
  kind: TradeKind
  /** The trade's own expiry, as a timeframe - SEPARATE from `tf` (the
   * timeframe signals are read from). Undefined = track `tf` 1:1 (exactly
   * 1 bar), same convention as the auto-trader's own expiryTf. Only
   * meaningful for binary/turbo - blitz/digital settle on expirySec
   * instead. Converted to whole bars-of-`tf` at placement time. */
  expiryTf?: Timeframe
  /** Exact binary/turbo expiry in WHOLE MINUTES (1,2,3,4,5,15,30,45,60 - what IQ accepts). Overrides expiryTf's bar rounding, so 3m/4m work on any signal tf. Undefined = use expiryTf. */
  expiryMin?: number
  /** Explicit wall-clock expiry in seconds - only read for kind 'blitz'
   * (1-60s) or 'digital' (60-86400s). Undefined = kind default (15s
   * blitz, 300s digital), same convention as the auto-trader's own. */
  expirySec?: number
  marketScope: 'all' | 'real' | 'otc'
  /** REGIME FILTER: only pairs currently in one of these regimes (up / down / range) are fed to the strategy; empty = off */
  regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]
  /** timeframe the regime is read on; empty = this trader's own timeframe */
  regimeTf?: string
  /** per-asset re-entry cooldown in seconds - 0 (default) = off. Added per
   * direct instruction; UNLIKE the auto-trader's cooldownSec, there is no
   * hard floor here - 0 really does mean no cooldown at all. */
  cooldownSec: number
  /** GLOBAL cooldown in seconds: no new trade on ANY pair for this long after the last trade this trader placed. 0 (default) = off. Independent of the per-asset `cooldownSec`. */
  globalCooldownSec: number
  /** pairs scanned per tick (10-300); the pool rotates in shuffled windows of this size */
  scanBatch?: number
  /** don't open a trade that duplicates the exposure of one Meta Trader already has open (analytics/correlation.ts). Default on. */
  correlationGuard?: boolean
  /** 'all' = every open pair (shuffled windows); 'setups' = only pairs the TRADING PLAN scan says are in a favourable setup (rescanned every setupScanSec and right after a trade, without the pair just traded or anything duplicating it) */
  poolMode?: 'all' | 'setups' | 'best'
  setupScanSec?: number
  setupMinQuality?: number
  /** when true, an order uses the expiry the STRATEGY asked for (`expiry = <minutes>` in its script) instead of the fixed expiry below; a signal whose script set none falls back to the fixed one. Off by default. */
  useScriptExpiry: boolean
  /** false (default) = trade only a FRESH edge (a signal that just turned on); true = trade whenever the strategy signals (level trigger), still limited by cooldowns, maxOpen and the duplicate-exposure guard - for strategies whose signal STAYS on */
  levelTrigger: boolean
  /** optional compounding plan - undefined (default) = fixed `stake` every trade. */
  stakePlan?: MetaStakePlan
  /** Explicit watchlist override - undefined/empty (default) = the same
   * liquid-first default pool (LIQUID_CANDIDATES first, then every other
   * open ticker), market-wide, exactly like before this field existed.
   * When set, candidatePool() scans ONLY these tickers (still filtered by
   * marketScope/open/cooldown/rejected, same as the default pool) - same
   * override contract Omni Trader's own `assets` field already uses
   * (plugins/omnitrader.ts), ported here per direct instruction. */
  assets?: string[]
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
  /** compounding state - only meaningful when config.stakePlan is set. */
  pot: number
  rollN: number
  halted: boolean
}

interface MetaTraderRow {
  asset: string
  name: string
  category: AssetCategory
  otc: boolean
  price: number
  direction: 'call' | 'put'
  confidence: number
  note: string
  /** the strategy script's own `expiry = <minutes>` for this signal, when it set one (meta-strategy source only) */
  expiryMin?: number
}

const DEFAULT_META_TRADER: MetaTraderConfig = {
  enabled: false,
  signalSource: 'meta-strategy',
  tf: '1m',
  direction: 'both',
  minConfidence: 60,
  stake: 1,
  maxOpen: 3,
  kind: 'binary',
  marketScope: 'all',
  cooldownSec: 0,
  globalCooldownSec: 0,
  scanBatch: MAX_TICK_CANDIDATES,
  correlationGuard: true,
  poolMode: 'all',
  setupScanSec: 30,
  setupMinQuality: 0,
  useScriptExpiry: false,
  levelTrigger: false,
}

/** The fixed note prefix every Meta Trader position is tagged with -
 * exactly the same "note starts with X" identity contract the auto-trader
 * uses ('auto:os-trader'), so open-position counting/closing never
 * confuses the two engines' positions with each other. */
const META_TRADER_NOTE = 'meta:trader'

// smcNowRead() moved to analytics/smc.ts (shared with plugins/metastrategy.ts
// and the strategy-language evaluator's `smc:<KIND>` reads, and reused below
// by 'renko-smc') - see that module for the full doc comment. Same function,
// same barsAgo===0/no-vote-required/agreement-ratio-confidence behavior, just
// no longer duplicated here.

export class MetaTraderService {
  private ctx!: KernelContext
  private market!: MarketDataService
  private store!: Store
  private config: MetaTraderConfig = { ...DEFAULT_META_TRADER }
  private rt: MetaTraderRuntime = { trades: 0, wins: 0, losses: 0, pnlTotal: 0, openCount: 0, lastTradeTs: 0, pot: 0, rollN: 0, halted: false }
  private timer: ReturnType<typeof setInterval> | null = null
  private holdTimer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  private unsub: (() => void) | null = null
  /** per-asset re-entry cooldown (config.cooldownSec) - epoch seconds until
   * each asset is tradeable again. Cleared lazily (checked, not swept). */
  private assetCooldownUntil = new Map<string, number>()
  /** Last successful placement time per asset, used ONLY to break ties
   * between equally-confident candidates (see rankRows()) - tracked
   * regardless of cooldownSec, since with cooldownSec at its default of 0
   * there is nothing else stopping the same top-ranked pair being re-hit
   * the instant its last position closes. */
  private lastTradedAt = new Map<string, number>()
  /** Broker-rejected-this-asset-specifically backoff (BROKER_UNAVAILABLE_RE
   * et al.) - epoch seconds until the asset is worth trying again. Separate
   * from assetCooldownUntil (that one is the user-tunable post-TRADE
   * cooldown, no floor by design) - this one exists regardless of
   * cooldownSec, because a rejected order was never a trade to begin with. */
  private rejectedUntil = new Map<string, number>()
  /** P1 AUDIT FIX (see EDGE_GATED_SOURCES) - cross-tick fresh-edge memory,
   * the SAME class the auto-trader's sweep sources use (analytics/edge.ts). */
  private sweepEdge = new SweepEdgeMemory()
  /** BUG FIX (see gateByFreshEdge's doc comment): every asset this tick's
   * edge-gated pick*() actually READ a verdict for, qualifying or not -
   * populated at the TOP of each pick*() method's per-asset loop, before
   * any `continue`. Cleared at the start of each pickCandidates() call.
   * This is what lets SweepEdgeMemory's lapse path (an asset that WAS held
   * but no longer qualifies gets its held key dropped) actually fire - see
   * the fix note below for why it couldn't before. */
  private attemptedThisTick = new Set<string>()

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use<MarketDataService>('market')
    this.store = ctx.use<Store>('store')
    this.restore()
    this.rebuildOpenCount()
    this.unsub = ctx.bus.on('positionClosed', ({ position }) => this.onPositionClosed(position))
    this.timer = setInterval(() => {
      void this.tick().catch((err) => ctx.log('meta-trader', `tick() rejected, skipping this cycle: ${(err as Error).message}`))
    }, 10_000)
    // a timing.hold that is counting down needs finer looks than the 10 s cycle: while one is armed for the
    // configured strategy, run the same tick every 2 s (tick() is re-entrancy guarded, so cycles never overlap).
    this.holdTimer = setInterval(() => {
      try {
        const id = this.config.metaStrategyId
        if (!this.config.enabled || this.config.signalSource !== 'meta-strategy' || !id) return
        if (!this.ctx.use<MetaStrategyService>('metaStrategy').hasWaitingHold(id)) return
        void this.tick().catch(() => undefined)
      } catch { /* metaStrategy not up yet */ }
    }, 2_000)
    ctx.log('meta-trader', `meta trader online (sources: meta-strategy/oracle/next-expiry/accute/smc + 15 individual SMC concepts + renko-smc (any-agrees) + renko-smc-majority confluence) - ${this.config.enabled ? 'armed' : 'off'} · src ${this.config.signalSource}`)
  }

  stop(): void {
    this.unsub?.()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.holdTimer) clearInterval(this.holdTimer)
    this.holdTimer = null
  }

  private now(): number {
    return Math.floor(Date.now() / 1000)
  }

  private restore(): void {
    try {
      const saved = this.store.getMetaTraderConfig() as Record<string, unknown> | null
      if (!saved) return
      const num = (v: unknown, fb: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb)
      this.config = {
        enabled: typeof saved.enabled === 'boolean' ? saved.enabled : DEFAULT_META_TRADER.enabled,
        signalSource: (META_TRADER_SOURCES as readonly string[]).includes(saved.signalSource as string)
          ? (saved.signalSource as MetaTraderSource)
          : DEFAULT_META_TRADER.signalSource,
        metaStrategyId: typeof saved.metaStrategyId === 'string' && saved.metaStrategyId.trim() ? saved.metaStrategyId.trim() : undefined,
        tf: (typeof saved.tf === 'string' && (ALL_TIMEFRAMES as string[]).includes(saved.tf) ? saved.tf : DEFAULT_META_TRADER.tf) as Timeframe,
        direction: saved.direction === 'call' || saved.direction === 'put' ? saved.direction : 'both',
        minConfidence: clamp(num(saved.minConfidence, DEFAULT_META_TRADER.minConfidence), 0, 100),
        stake: clamp(num(saved.stake, DEFAULT_META_TRADER.stake), 1, 5000),
        maxOpen: clamp(Math.round(num(saved.maxOpen, DEFAULT_META_TRADER.maxOpen)), 1, 20),
        kind: (['binary', 'turbo', 'blitz', 'digital', 'cfd'] as const).includes(saved.kind as TradeKind) ? (saved.kind as TradeKind) : 'binary',
        expiryTf: typeof saved.expiryTf === 'string' && (ALL_TIMEFRAMES as string[]).includes(saved.expiryTf) ? (saved.expiryTf as Timeframe) : undefined,
        expiryMin: (([1, 2, 3, 4, 5, 15, 30, 45, 60]).includes(Number(saved.expiryMin)) ? Number(saved.expiryMin) : undefined),
        expirySec:
          typeof saved.expirySec === 'number' && Number.isFinite(saved.expirySec)
            ? // AUDIT: restore now applies the same kind-specific bounds
              // configure() enforces - a hand-edited config row could
              // otherwise resurrect a 100000s "blitz" expiry.
              Math.round(
                clamp(
                  saved.expirySec,
                  (saved as { kind?: unknown }).kind === 'blitz' ? 1 : 60,
                  (saved as { kind?: unknown }).kind === 'blitz' ? BLITZ_MAX_SEC : 86400,
                ),
              )
            : undefined,
        marketScope: saved.marketScope === 'real' || saved.marketScope === 'otc' ? saved.marketScope : 'all',
        regimeFilter: cleanRegimeWants(saved.regimeFilter),
        regimeTf: cleanRegimeTf(saved.regimeTf),
        cooldownSec: Math.max(0, Math.round(num(saved.cooldownSec, DEFAULT_META_TRADER.cooldownSec))),
        globalCooldownSec: Math.max(0, Math.round(num(saved.globalCooldownSec, DEFAULT_META_TRADER.globalCooldownSec))),
        scanBatch: Math.min(300, Math.max(10, Math.round(num(saved.scanBatch, MAX_TICK_CANDIDATES)))),
        correlationGuard: (saved as { correlationGuard?: unknown }).correlationGuard !== false,
        poolMode: (saved as { poolMode?: unknown }).poolMode === 'setups' ? 'setups' : (saved as { poolMode?: unknown }).poolMode === 'best' ? 'best' : 'all',
        setupScanSec: Math.min(600, Math.max(5, Math.round(num((saved as { setupScanSec?: unknown }).setupScanSec, 30)))),
        setupMinQuality: Math.min(100, Math.max(0, Math.round(num((saved as { setupMinQuality?: unknown }).setupMinQuality, 0)))),
        useScriptExpiry: saved.useScriptExpiry === true,
        levelTrigger: saved.levelTrigger === true,
        stakePlan: MetaTraderService.sanitizeStakePlan(saved.stakePlan),
        assets: Array.isArray(saved.assets)
          ? (saved.assets as unknown[]).map((a) => String(a).trim().toUpperCase()).filter((a) => a.length > 0)
          : undefined,
      }
      if (this.config.assets && this.config.assets.length === 0) this.config.assets = undefined
      const rt = saved.rt as Record<string, unknown> | undefined
      if (rt && typeof rt === 'object') {
        this.rt.pot = Math.max(0, num(rt.pot, 0))
        this.rt.rollN = Math.max(0, Math.round(num(rt.rollN, 0)))
        this.rt.halted = Boolean(rt.halted)
      }
    } catch {
      /* corrupt/missing config - start clean */
    }
  }

  private static sanitizeStakePlan(v: unknown): MetaStakePlan | undefined {
    if (!v || typeof v !== 'object') return undefined
    const o = v as Record<string, unknown>
    if (o.kind !== 'compound') return undefined
    const num = (x: unknown, fb: number) => (typeof x === 'number' && Number.isFinite(x) ? x : fb)
    return {
      kind: 'compound',
      base: clamp(num(o.base, 1), 1, 5000),
      rollPct: o.rollPct !== undefined ? clamp(num(o.rollPct, 100), 1, 100) : undefined,
      payoutCap: o.payoutCap !== undefined ? clamp(num(o.payoutCap, 70), 1, 100) : undefined,
      stopOnLoss: typeof o.stopOnLoss === 'boolean' ? o.stopOnLoss : undefined,
    }
  }

  private persist(): void {
    this.store.saveMetaTraderConfig({ ...this.config, rt: { pot: this.rt.pot, rollN: this.rt.rollN, halted: this.rt.halted } })
  }

  private rebuildOpenCount(): void {
    try {
      this.rt.openCount = this.store.listPositions('open', 500).filter((p) => p.note?.startsWith(META_TRADER_NOTE)).length
    } catch {
      this.rt.openCount = 0
    }
  }

  private hasOpenOn(asset: string): boolean {
    try {
      return this.store.listPositions('open', 500).some((p) => p.note?.startsWith(META_TRADER_NOTE) && p.asset === asset)
    } catch {
      return false
    }
  }

  private onPositionClosed(position: { note?: string; pnl?: number; status: string; asset?: string; amount?: number }): void {
    if (!position.note?.startsWith(META_TRADER_NOTE)) return
    this.rebuildOpenCount()
    const pnl = position.pnl ?? 0
    if (position.status === 'won' || position.status === 'lost') recordRiskOutcome({ ts: Date.now(), win: position.status === 'won', units: position.status === 'won' ? (position.amount ? pnl / position.amount : 0.85) : -1 }) // feeds MSL risk.*
    this.rt.pnlTotal += pnl
    if (position.status === 'won') this.rt.wins += 1
    else if (position.status === 'lost') this.rt.losses += 1

    // compounding roll - same fold-in/burn shape the auto-trader uses
    // (os-mode.ts's onPositionClosed), simplified: no periods/derisk/
    // reseed-limit machinery, just "win folds a share in, loss burns the
    // stake back out and (by default) halts the cycle until restart()".
    const plan = this.config.stakePlan
    if (plan && (position.status === 'won' || position.status === 'lost')) {
      const base = plan.base
      const working = this.rt.pot >= 0.01 ? this.rt.pot : base
      const amount = position.amount ?? base
      if (position.status === 'won') {
        const rollPct = plan.rollPct ?? 100
        const cap = (plan.payoutCap ?? 70) / 100
        const fold = Math.min(pnl, amount * cap) * (rollPct / 100)
        this.rt.pot = Math.round((working + fold) * 100) / 100
        this.rt.rollN += 1
      } else {
        this.rt.pot = Math.round(Math.max(0, working - amount) * 100) / 100
        this.rt.rollN = 0
        if (plan.stopOnLoss !== false) this.rt.halted = true
      }
      this.persist()
    }
  }

  /** Clears a halted compounding cycle and re-seeds the pot at base - same
   * "restart to trade again" contract the auto-trader's compounding uses. */
  restart(): { ok: boolean; error?: string } {
    if (!this.config.stakePlan) return { ok: false, error: 'restart applies to a compounding meta-trader plan only' }
    this.rt.pot = 0
    this.rt.rollN = 0
    this.rt.halted = false
    this.persist()
    this.ctx.log('meta-trader', `compound cycle restarted - next trade seeds $${this.config.stakePlan.base}`)
    return { ok: true }
  }

  /** Full fresh-start for Meta Trader's own numbers - BUG FIX: ExecutionService's
   * "clear all data" action (resetAllData()) only ever reset the AI Trader
   * (autopilot) and OS auto-trader (mode) plugins' stats - Meta Trader (and,
   * see OmniTraderService's own resetAllStats() sibling, Omni Trader) had no
   * such method at all, so "clear all data & start fresh" silently left
   * every Meta Trader number (trades/wins/losses/pnlTotal, the compounding
   * pot/rollN/halted state, per-asset cooldowns, broker-rejection backoffs,
   * the sweepEdge freshness memory) exactly as it was from the old account.
   * Same "clear RESULTS, not setup" contract AutoTraderService.resetStats()
   * already follows: config (signal source, thresholds, stake plan) is
   * untouched. */
  resetAllStats(): void {
    this.rt = { trades: 0, wins: 0, losses: 0, pnlTotal: 0, openCount: 0, lastTradeTs: 0, pot: 0, rollN: 0, halted: false }
    this.assetCooldownUntil.clear()
    this.lastTradedAt.clear()
    this.rejectedUntil.clear()
    this.sweepEdge.rearm()
    this.attemptedThisTick.clear()
    this.persist()
    this.rebuildOpenCount()
    this.ctx.log('meta-trader', 'stats cleared - starting fresh')
  }

  /** what the last sweep actually did (the Meta Trader strip's "sweep ·" line): pool size, pairs evaluated, pairs with a signal, script errors / crashes + the first one */
  private diag: { ts: number; pool: number; evaluated: number; thrown: number; scriptErrors: number; signals: number; firstError: string; note: string; funnel?: string; stale?: number } | null = null

  status(): { enabled: boolean; mode: OsMode; active: boolean; config: MetaTraderConfig; runtime: MetaTraderRuntime; sources: readonly MetaTraderSource[]; diag: { ts: number; pool: number; evaluated: number; thrown: number; scriptErrors: number; signals: number; firstError: string; note: string; funnel?: string; stale?: number } | null } {
    let mode: OsMode = 'human'
    try {
      mode = this.ctx.use<{ status(): { mode: OsMode } }>('mode').status().mode
    } catch {
      /* mode plugin always loaded in practice - fall back to 'human' (safe default) if not */
    }
    return {
      enabled: this.config.enabled,
      mode,
      active: this.config.enabled && mode === 'auto',
      config: this.config,
      runtime: this.rt,
      sources: META_TRADER_SOURCES,
      diag: this.diag,
    }
  }

  /** Raw, UN-GATED read for ONE asset on the currently configured
   * signalSource - "what does renko.dir/.conf say about EURUSD right now",
   * not "did it qualify to trade". pickCandidates()/pick*() above apply
   * this.config.minConfidence + this.config.direction before a row ever
   * surfaces, so a quiet Meta Trader gives no visibility into WHY a pair
   * didn't fire (gated out vs. no read at all vs. thin history). peek()
   * runs the identical per-source engine call pickCandidates() would, but
   * skips both those user-config gates and reports whether they'd currently
   * pass - the missing diagnostic surface raised directly: "I don't have a
   * tool that returns renko.dir/.conf... as data" needed exactly this.
   * Engine-level "no read possible" floors (thin history, no price, no
   * saved meta-strategy id) still return null - those aren't gates, they're
   * "nothing to show". */
  peek(asset: string): {
    source: MetaTraderSource
    asset: string
    direction: 'call' | 'put' | 'none'
    confidence: number
    price: number
    note: string
    passesDirection: boolean
    passesConfidence: boolean
    configuredDirection: 'both' | 'call' | 'put'
    minConfidence: number
    /** only set when signalSource is 'meta-strategy' and the spec is
     * conditions-built (not scripted) - same per-condition {condition,
     * read, passed} breakdown meta_strategy_eval exposes, so a quiet
     * 'meta-strategy' source doesn't need a second call to explain itself. */
    conditions?: MetaEvalResult['conditions']
  } | { source: MetaTraderSource; asset: string; error: string } {
    const src = this.config.signalSource
    const fail = (error: string) => ({ source: src, asset, error })
    try {
      let direction: 'call' | 'put' | 'none' = 'none'
      let confidence = 0
      let price = 0
      let note = ''
      let conditions: MetaEvalResult['conditions'] | undefined

      if (src === 'meta-strategy') {
        const id = this.config.metaStrategyId
        if (!id) return fail('no metaStrategyId configured')
        const meta = this.ctx.use<MetaStrategyService>('metaStrategy')
        if (!meta.isValidStrategyId(id)) return fail(`unknown meta-strategy id "${id}"`)
        const { result, price: p } = meta.evaluate(id, asset, this.config.tf, { slot: 'meta' })
        direction = result.direction
        confidence = result.confidence
        price = p
        note = `meta-strategy "${id}": ${result.notes}`
        conditions = result.conditions
      } else if (src === 'oracle') {
        const oracle = this.ctx.use<NextCandleService>('nextcandle')
        const pred = oracle.predict(asset, this.config.tf)
        if (!pred) return fail('thin history - oracle has no read yet')
        direction = pred.direction
        confidence = pred.confidence
        price = pred.price
        note = `oracle: pUp ${(pred.pUp * 100).toFixed(0)}% · ${pred.driversActive} models · regime ${pred.regime}`
      } else if (src === 'next-expiry') {
        const oracle = this.ctx.use<NextExpiryService>('nextexpiry')
        const pred = oracle.predict(asset)
        if (!pred || !pred.best) return fail('thin 1m history - next-expiry oracle has no read yet')
        direction = pred.best.direction
        confidence = pred.best.confidence
        price = pred.price
        note = `expiry oracle: ${pred.best.expiry}m pick · pWin ${(pred.best.pWin * 100).toFixed(0)}% · regime ${pred.regime} · ${pred.session}`
      } else if (src === 'accute') {
        const accute = this.ctx.use<AccuteService>('accute')
        const sig = accute.signal(asset, this.config.tf)
        if (!sig.ok) return fail('thin history - accute has no read yet')
        direction = sig.direction
        confidence = sig.confidence
        price = sig.price
        note = `accute: ${sig.summary}`
      } else if (src === 'renko-smc' || src === 'renko-smc-majority') {
        const smc = this.ctx.use<SmcScanService>('smcScan')
        const candles: Candle[] = this.market.getCandlesDeep(asset, this.config.tf, 300, true)
        if (candles.length < MIN_CANDLES_FOR_RENKO) return fail(`thin history - need ${MIN_CANDLES_FOR_RENKO}+ closed candles, have ${candles.length}`)
        const renko = renkoBricks(candles)
        const res = smc.scan(asset, this.config.tf)
        if (!res.result) return fail('thin history - smc scan has no read yet')
        price = res.result.price
        if (src === 'renko-smc') {
          if (renko.trend === 'none') {
            note = 'renko+smc: renko has no trend yet'
          } else {
            const renkoDirection: 'call' | 'put' = renko.trend === 'up' ? 'call' : 'put'
            const agreement = smcAnyAgrees(res.result, renkoDirection)
            direction = agreement.agrees ? renkoDirection : 'none'
            const renkoConfidence = Math.min(100, 40 + renko.streak * 12)
            confidence = agreement.agrees ? Math.round((agreement.confidence + renkoConfidence) / 2) : 0
            note = `renko+smc: ${renko.streak} ${renko.trend.toUpperCase()} brick(s) & ${agreement.note}${agreement.agrees ? '' : ' (no SMC confluence)'}`
          }
        } else {
          const smcRead = smcNowRead(res.result)
          if (smcRead.direction === 'none' || renko.trend === 'none') {
            note = `renko+smc (majority): ${smcRead.direction === 'none' ? 'smc now has no verdict' : 'renko has no trend yet'}`
          } else {
            const renkoDirection: 'call' | 'put' = renko.trend === 'up' ? 'call' : 'put'
            direction = smcRead.direction === renkoDirection ? renkoDirection : 'none'
            const renkoConfidence = Math.min(100, 40 + renko.streak * 12)
            confidence = direction !== 'none' ? Math.round((smcRead.confidence + renkoConfidence) / 2) : 0
            note = `renko+smc (majority): ${renko.streak} ${renko.trend.toUpperCase()} brick(s) vs smc now ${smcRead.direction} - ${direction !== 'none' ? 'agree' : 'disagree'}`
          }
        }
      } else {
        // 'smc' (aggregate) or one of the 15 'smc-<kind>' sources
        const kind = SOURCE_SMC_KIND[src]
        const smc = this.ctx.use<SmcScanService>('smcScan')
        const res = smc.scan(asset, this.config.tf)
        if (!res.result) return fail('thin history - smc scan has no read yet')
        const read = smcNowRead(res.result, kind)
        direction = read.direction
        confidence = read.confidence
        price = res.result.price
        note = `smc${kind ? ` (${kind})` : ''}: ${read.note}`
      }

      return {
        source: src,
        asset,
        direction,
        confidence,
        price,
        note,
        passesDirection: direction !== 'none' && (this.config.direction === 'both' || direction === this.config.direction),
        passesConfidence: finGte(confidence, this.config.minConfidence),
        configuredDirection: this.config.direction,
        minConfidence: this.config.minConfidence,
        ...(conditions !== undefined ? { conditions } : {}),
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  }

  /** THE FROZEN-CANDLE BUG, ported from AI Trader's own watchedAssets() fix
   * (plugins/aitrader.ts - see that doc comment for the full history):
   * market-data's live poll only ever kept the CHARTED asset + enabled
   * bots' watchlists + the os-mode auto-trader's watchlist + AI Trader's
   * scanned asset(s) warm with real broker ticks/candles (livePollAssets()
   * in market-data.ts) - Meta Trader was never added to that set, despite
   * being designed from the start to scan the WHOLE tradeable universe
   * (candidatePool() below already lists every open asset, market-wide,
   * exactly like the auto-trader's own pickers - this was never scoped to
   * "the asset whose chart happens to be open"). The visible symptom this
   * caused is exactly "Meta Trader only ever trades the pair I have
   * charted": every asset OTHER than the charted one (or one coincidentally
   * on a bot/auto-trader watchlist) silently re-read the exact same stale
   * candle window forever, so every pick*() method's own real-asset reads
   * (oracle/accute/smc/renko/meta-strategy evaluate(), all genuinely keyed
   * by the `asset` argument, never by anything chart-global) kept producing
   * either a frozen/unchanging verdict that never re-qualified, or a "thin
   * history"/stale-read failure that silently dropped the asset from that
   * tick's candidate list - leaving only the one asset market-data happened
   * to keep fresh (the charted one) as a candidate that could ever
   * actually fire. The scanning/picking logic itself was never pair-scoped
   * - the DATA feeding it was. Exposed here so market-data can pull it in
   * without a circular import, same shape as AI Trader's own fix: disabled
   * Meta Trader returns nothing to add, and a transient candidatePool()
   * failure (store/market not ready yet) falls back to an empty list
   * rather than throwing into market-data's poll loop. */
  /** true when the selected script strategy reads the forming candle's sub-minute path - see MetaStrategyService.needsSubMinute */
  private subMinuteScan(): boolean {
    if (this.config.signalSource !== 'meta-strategy' || !this.config.metaStrategyId) return false
    try { return this.ctx.use<MetaStrategyService>('metaStrategy').needsSubMinute(this.config.metaStrategyId) } catch { return false }
  }

  /** the stable pair set a sub-minute script scans (market-data keeps these live first, right after the charted pair); empty for every other strategy */
  pinnedAssets(): string[] {
    if (!this.config.enabled || !this.subMinuteScan()) return []
    try {
      const open = this.market.listAssets().filter((a) => a.open && inMarketScope(this.config.marketScope, a) && this.feedFresh(a.ticker) && this.regimeOk(a.ticker)).map((a) => a.ticker)
      const configured = this.config.assets?.length ? this.config.assets.filter((a) => open.includes(a)) : undefined
      return (configured ?? [...LIQUID_CANDIDATES.filter((a) => open.includes(a)), ...open.filter((a) => !LIQUID_CANDIDATES.includes(a))]).slice(0, SUB_MINUTE_CAP)
    } catch {
      return []
    }
  }

  /** this trader's scan universe BEFORE the freshness/regime/rotation filters candidatePool() applies: what market-data must keep warm so those pairs can ever pass the fresh-feed check */
  warmAssets(): string[] {
    if (!this.config.enabled) return []
    try {
      const open = this.market.listAssets().filter((a) => a.open && inMarketScope(this.config.marketScope, a)).map((a) => a.ticker)
      const configured = this.config.assets?.length ? this.config.assets.filter((a) => open.includes(a)) : undefined
      // with a regime gate on, warm ONLY the pairs that pass it (judged on the candles we have; once warmed they are re-judged on fresh data), so the gate's pairs are the ones that come alive and get pooled
      const base = configured ?? [...LIQUID_CANDIDATES.filter((a) => open.includes(a)), ...open.filter((a) => !LIQUID_CANDIDATES.includes(a))]
      return (this.config.regimeFilter?.length ? base.filter((a) => this.regimeOk(a)) : base).slice(0, 150)
    } catch {
      return []
    }
  }

  watchedAssets(): string[] {
    if (!this.config.enabled) return []
    try {
      return this.candidatePool()
    } catch {
      return []
    }
  }

  configure(patch: Partial<MetaTraderConfig>): MetaTraderConfig {
    const num = (v: unknown, fb: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb)
    if (patch.enabled !== undefined) {
      const next = Boolean(patch.enabled)
      // P1 AUDIT: arming is an arm event - the next sweep must backfill
      // whatever already qualifies instead of trading the stale middle.
      if (next && !this.config.enabled) this.sweepEdge.rearm()
      this.config.enabled = next
    }
    if (patch.signalSource !== undefined && (META_TRADER_SOURCES as readonly string[]).includes(patch.signalSource)) {
      // a source switch re-colds anyway inside beginSweep(); rearm here too
      // so the change is visible in describe()/state immediately.
      if (patch.signalSource !== this.config.signalSource) this.sweepEdge.rearm()
      this.config.signalSource = patch.signalSource
    }
    if (patch.metaStrategyId !== undefined) {
      const nextId = String(patch.metaStrategyId).trim() || undefined
      // a different spec is a different qualifier universe - the old spec's
      // held/edge verdicts would be meaningless carried over (P1 AUDIT).
      if (nextId !== this.config.metaStrategyId) this.sweepEdge.rearm()
      this.config.metaStrategyId = nextId
    }
    if (patch.tf !== undefined && (ALL_TIMEFRAMES as string[]).includes(patch.tf)) {
      if (patch.tf !== this.config.tf) this.sweepEdge.rearm() // reads on a new tf are a new universe
      this.config.tf = patch.tf
    }
    if (patch.direction !== undefined && (patch.direction === 'call' || patch.direction === 'put' || patch.direction === 'both'))
      this.config.direction = patch.direction
    if (patch.minConfidence !== undefined) this.config.minConfidence = clamp(num(patch.minConfidence, this.config.minConfidence), 0, 100)
    if (patch.stake !== undefined) this.config.stake = clamp(num(patch.stake, this.config.stake), 1, 5000)
    if (patch.maxOpen !== undefined) this.config.maxOpen = clamp(Math.round(num(patch.maxOpen, this.config.maxOpen)), 1, 20)
    if (patch.kind !== undefined && (['binary', 'turbo', 'blitz', 'digital', 'cfd'] as const).includes(patch.kind)) this.config.kind = patch.kind
    // null/empty clears back to "track tf 1:1" - same convention the
    // auto-trader's own expiryTf patch uses (a bare undefined is dropped by
    // JSON.stringify, so null is the only way to clear it from the client).
    if (patch.expiryMin !== undefined) this.config.expiryMin = (([1, 2, 3, 4, 5, 15, 30, 45, 60]).includes(Number(patch.expiryMin)) ? Number(patch.expiryMin) : undefined) // null/0 clears
    if (patch.expiryTf !== undefined)
      this.config.expiryTf = typeof patch.expiryTf === 'string' && (ALL_TIMEFRAMES as string[]).includes(patch.expiryTf) ? patch.expiryTf : undefined
    if (patch.expirySec !== undefined) {
      const bounds: [number, number] = this.config.kind === 'blitz' ? [1, BLITZ_MAX_SEC] : [60, 86400]
      this.config.expirySec =
        patch.expirySec === null
          ? undefined
          : Math.round(clamp(num(patch.expirySec, this.config.expirySec ?? (this.config.kind === 'blitz' ? 15 : 300)), bounds[0], bounds[1]))
    }
    if (patch.marketScope !== undefined && (patch.marketScope === 'all' || patch.marketScope === 'real' || patch.marketScope === 'otc'))
      this.config.marketScope = patch.marketScope
    if (patch.regimeFilter !== undefined) this.config.regimeFilter = cleanRegimeWants(patch.regimeFilter)
    if (patch.regimeTf !== undefined) this.config.regimeTf = cleanRegimeTf(patch.regimeTf)
    if (patch.cooldownSec !== undefined) this.config.cooldownSec = Math.max(0, Math.round(num(patch.cooldownSec, this.config.cooldownSec)))
    if (patch.globalCooldownSec !== undefined) this.config.globalCooldownSec = Math.max(0, Math.round(num(patch.globalCooldownSec, this.config.globalCooldownSec)))
    if (patch.useScriptExpiry !== undefined) this.config.useScriptExpiry = patch.useScriptExpiry === true
    if (patch.levelTrigger !== undefined) this.config.levelTrigger = patch.levelTrigger === true
    if (patch.scanBatch !== undefined) this.config.scanBatch = Math.min(300, Math.max(10, Math.round(num(patch.scanBatch, this.config.scanBatch ?? MAX_TICK_CANDIDATES))))
    if (patch.correlationGuard !== undefined) this.config.correlationGuard = patch.correlationGuard !== false
    if (patch.poolMode !== undefined) { this.config.poolMode = patch.poolMode === 'setups' ? 'setups' : patch.poolMode === 'best' ? 'best' : 'all'; this.setups.invalidate() }
    if (patch.setupScanSec !== undefined) this.config.setupScanSec = Math.min(600, Math.max(5, Math.round(num(patch.setupScanSec, this.config.setupScanSec ?? 30))))
    if (patch.setupMinQuality !== undefined) { this.config.setupMinQuality = Math.min(100, Math.max(0, Math.round(num(patch.setupMinQuality, this.config.setupMinQuality ?? 0)))); this.setups.invalidate() }
    if (patch.stakePlan !== undefined) {
      const next = MetaTraderService.sanitizeStakePlan(patch.stakePlan)
      const changed = JSON.stringify(this.config.stakePlan ?? null) !== JSON.stringify(next ?? null)
      this.config.stakePlan = next
      // switching the plan itself (not just tuning a field on the same
      // plan) starts a fresh roll - an old pot/halt from a different
      // config would be meaningless carried into a newly (re)enabled plan.
      if (changed) {
        this.rt.pot = 0
        this.rt.rollN = 0
        this.rt.halted = false
      }
    }
    // Watchlist override - same contract as Omni Trader's own `assets`
    // field (plugins/omnitrader.ts): a non-empty array scans ONLY those
    // tickers; an empty array or null clears back to the default
    // liquid-first, market-wide pool. A different watchlist is a
    // different candidate universe - rearm for the same reason a
    // different metaStrategyId/tf does above (P1 AUDIT: a held/edge
    // verdict from the OLD universe would be meaningless carried over).
    if (patch.assets !== undefined) {
      const next = Array.isArray(patch.assets)
        ? patch.assets.map((a) => String(a).trim().toUpperCase()).filter((a) => a.length > 0)
        : []
      const changed = JSON.stringify(next) !== JSON.stringify(this.config.assets ?? [])
      this.config.assets = next.length ? next : undefined
      if (changed) this.sweepEdge.rearm()
    }
    this.persist()
    this.ctx.log('meta-trader', `config updated - ${this.config.enabled ? 'armed' : 'off'} · src ${this.config.signalSource} · ${this.config.tf} · stake $${this.config.stake} · maxOpen ${this.config.maxOpen} · watchlist ${this.config.assets?.length ? this.config.assets.join(',') : '(default)'}`)
    return this.config
  }

  // ---------- candidate pool ----------

  /** shuffled, advancing scan window (once per tick) so every open pair is evaluated over successive ticks instead of only the first MAX */
  private rotation = new ScanRotation()
  private scanBatch(): number { return Math.min(300, Math.max(10, Math.round(this.config.scanBatch ?? MAX_TICK_CANDIDATES))) }
  private correlatedOpen(asset: string, side: string): ReturnType<typeof correlatedWith> {
    if (this.config.correlationGuard === false) return null
    try { return correlatedWith(asset, side, this.store.listPositions('open', 500).filter((p) => p.note?.startsWith(META_TRADER_NOTE)).map((p) => ({ asset: p.asset, side: p.side }))) } catch { return null }
  }

  private setups = new SetupCache()
  /** the TRADING PLAN as the pool: pairs in a favourable setup, best first, minus the pair(s) already traded and anything duplicating their exposure */
  private setupPool(ordered: string[]): string[] {
    const rows = this.setups.get(this.now(), this.config.setupScanSec ?? 30, () => scanSetups(
      this.market.listAssets().filter((a) => ordered.includes(a.ticker)),
      (t) => { try { return this.market.getCandlesDeep(t, this.config.tf, 500, true) ?? [] } catch { return [] } },
      { minQuality: this.config.setupMinQuality ?? 0 },
    ))
    let open: Array<{ asset: string; side: string }> = []
    try { open = this.store.listPositions('open', 500).filter((p) => p.note?.startsWith(META_TRADER_NOTE)).map((p) => ({ asset: p.asset, side: p.side })) } catch { open = [] }
    const left = this.config.correlationGuard === false ? rows.filter((r) => !open.some((o) => o.asset === r.asset)) : excludeHeld(rows, open)
    return left.map((r) => r.asset).slice(0, this.scanBatch())
      .filter((a) => !this.hasOpenOn(a))
      .filter((a) => (this.assetCooldownUntil.get(a) ?? 0) <= this.now())
      .filter((a) => (this.rejectedUntil.get(a) ?? 0) <= this.now())
  }

  /** the SIGNAL TAB's BEST PAIRS board as the pool (plugins/signal.ts best(): the Regime scan's best trending / range-edge pairs, each run through the Signal clock, actionable first). The watchlist override is ignored: the board supplies the pairs. */
  private bestPool(): string[] {
    let names: string[] = []
    try {
      const board = this.ctx.use<SignalService>('signal').best(this.config.tf)
      if (board.ok) names = board.leaderboard.map((r) => r.asset)
    } catch { names = [] }
    const open = new Set(this.market.listAssets().filter((a) => a.open && inMarketScope(this.config.marketScope, a) && this.feedFresh(a.ticker) && this.regimeOk(a.ticker)).map((a) => a.ticker))
    return names.filter((a) => open.has(a)).slice(0, this.scanBatch())
      .filter((a) => !this.hasOpenOn(a))
      .filter((a) => (this.assetCooldownUntil.get(a) ?? 0) <= this.now())
      .filter((a) => (this.rejectedUntil.get(a) ?? 0) <= this.now())
  }

  /** regime gate ON for a script strategy: the pool is exactly the pairs that pass the gate; a stale-candle pair stays pooled and waits for the live feed (see pickMetaStrategy) */
  private keepsStale(): boolean { return this.config.signalSource === 'meta-strategy' && Boolean(this.config.regimeFilter?.length) }

  private candidatePool(): string[] {
    const open = this.market.listAssets().filter((a) => a.open && inMarketScope(this.config.marketScope, a) && (this.keepsStale() || this.feedFresh(a.ticker)) && this.regimeOk(a.ticker))
    const tickers = open.map((a) => a.ticker)
    // Watchlist override (same contract as Omni Trader's `assets` field) -
    // when set, scan ONLY these tickers (still market-scope/open filtered
    // above), in the order the operator listed them. Empty/undefined falls
    // through to the same liquid-first, market-wide default as before.
    const configured = this.config.assets?.length ? this.config.assets.filter((a) => tickers.includes(a)) : undefined
    let ordered = configured ?? [...LIQUID_CANDIDATES.filter((a) => tickers.includes(a)), ...tickers.filter((a) => !LIQUID_CANDIDATES.includes(a))]
    // a sub-minute script (story.sp/ssp ...) can only read pairs the live feed keeps warm: scan a small STABLE set (your watchlist override's first pairs, else the liquid majors) instead of
    // rotating through ~100 pairs that have no 5s/tick data - they were skipped silently before
    if (this.subMinuteScan()) ordered = ordered.slice(0, SUB_MINUTE_CAP)
    if (this.config.poolMode === 'setups') return this.setupPool(ordered)
    if (this.config.poolMode === 'best') return this.bestPool()
    return this.rotation
      .current(ordered, this.scanBatch())
      .filter((a) => !this.hasOpenOn(a))
      .filter((a) => (this.assetCooldownUntil.get(a) ?? 0) <= this.now())
      .filter((a) => (this.rejectedUntil.get(a) ?? 0) <= this.now())
  }

  /** regime filter gate (lib/regimeFilter.ts): true when the filter is off or the pair's current regime is one of the wanted ones */
  /** a pair whose newest candle is older than ~3 bars (frozen / paused feed) never enters the pool: any signal on it reads dead data and the order guard would refuse it anyway */
  private feedFresh(asset: string): boolean {
    return staleFeedReason(this.market, asset, this.config.tf, this.now()) === null
  }
  private regimeOk(asset: string): boolean {
    let reader: RegimeReader | undefined
    try { reader = this.ctx.use<RegimeReader>('regimescan') } catch { reader = undefined }
    return regimeAllows(reader, asset, this.config as RegimeFilterConfig, String(this.config.tf))
  }

  private assetInfo(ticker: string) {
    return this.market.listAssets().find((a) => a.ticker === ticker)
  }

  // ---------- tick ----------

  private async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    const tickStart = this.now()
    try {
      await this.metaTraderTick()
      // a tick that stood down before scanning (human mode, halted, limits ...) says why instead of leaving a stale sweep line
      if (this.config.enabled && (!this.diag || this.diag.ts < tickStart)) this.diag = { ts: this.now(), pool: 0, evaluated: 0, thrown: 0, scriptErrors: 0, signals: 0, firstError: '', note: `did not scan: ${this.rt.lastRejection ?? 'not in NO-HUMAN mode'}` }
    } finally {
      this.ticking = false
    }
  }

  private async metaTraderTick(): Promise<void> {
    if (!this.config.enabled) return
    let mode: OsMode = 'human'
    try {
      mode = this.ctx.use<{ status(): { mode: OsMode } }>('mode').status().mode
    } catch {
      /* no mode plugin - treat as human (safe default), nothing trades */
    }
    if (mode !== 'auto') return
    try { const all = this.market.listAssets().filter((a) => a.open && inMarketScope(this.config.marketScope, a) && (this.keepsStale() || this.feedFresh(a.ticker)) && this.regimeOk(a.ticker)).map((a) => a.ticker); this.rotation.advance(this.config.assets?.length ? this.config.assets.filter((a) => all.includes(a)) : [...LIQUID_CANDIDATES.filter((a) => all.includes(a)), ...all.filter((a) => !LIQUID_CANDIDATES.includes(a))], this.scanBatch()) } catch { /* market unavailable - keep the current window */ }
    if (this.config.stakePlan && this.rt.halted) {
      this.rt.lastRejection = 'compound cycle halted on a loss - restart to trade again'
      return
    }
    if (this.config.globalCooldownSec > 0 && this.rt.lastTradeTs > 0 && this.now() - this.rt.lastTradeTs < this.config.globalCooldownSec) {
      this.rt.lastRejection = `global cooldown: ${this.config.globalCooldownSec - (this.now() - this.rt.lastTradeTs)}s left before the next trade on any pair`
      return
    }
    this.rebuildOpenCount() // the store is the truth (missed close event / restart / manual close must never skew maxOpen)
    if (this.rt.openCount >= this.config.maxOpen) {
      this.rt.lastRejection = `max open meta-trader positions (${this.rt.openCount}/${this.config.maxOpen})`
      return
    }

    const rows = this.pickCandidates()
    if (this.config.signalSource !== 'meta-strategy') this.diag = { ts: this.now(), pool: this.attemptedThisTick.size, evaluated: this.attemptedThisTick.size, thrown: 0, scriptErrors: 0, signals: rows.length, firstError: '', note: '' }
    if (!rows.length) {
      this.rt.lastRejection = `no ${this.config.signalSource} signal meets the ${this.config.minConfidence}% confidence floor right now`
      return
    }
    // P1 AUDIT FIX: fresh-edge gate on the level-shaped sources (see
    // EDGE_GATED_SOURCES) - a qualifier that has been sitting there since
    // before the last arm/execution is the stale middle of a read, not a
    // signal. First sweep after an arm/restart/source switch is cold.
    const candidates = this.gateByFreshEdge(rows)
    if (!candidates.length) {
      this.rt.lastRejection = `${rows.length} ${this.config.signalSource} candidate(s) but none is a fresh edge - already held from an earlier tick (arm-time backfill / previously traded, waiting for the read to lapse or flip)`
      return
    }

    let refreshedAssetsThisTick = false
    let attempts = 0
    for (const row of candidates) {
      if (attempts >= MAX_PLACE_ATTEMPTS_PER_TICK) break
      const dup = this.correlatedOpen(row.asset, row.direction)
      if (dup) { this.rt.lastRejection = `${row.direction.toUpperCase()} ${row.asset} duplicates the open ${dup.side.toUpperCase()} ${dup.asset} (${dup.factors.join(', ')}) - skipped to avoid doubling one bet`; this.sweepEdge.backfill(SweepEdgeMemory.key(row.asset, row.direction), this.now()); continue }
      attempts++
      const out = await this.place(row)
      if (out.ok) {
        // P1 AUDIT FIX: the edge is consumed on EXECUTION - this (asset,
        // direction) counts as held from here until its read lapses or
        // flips, so a cooldown expiring can never re-enter the stale middle.
        this.sweepEdge.stamp(SweepEdgeMemory.key(row.asset, row.direction), this.now())
        this.setups.invalidate() // a trade was taken: rescan for the next market, without this one
        this.rt.trades += 1
        this.rt.lastTradeTs = this.now()
        this.rt.openCount += 1
        this.rt.lastRejection = undefined
        this.rt.lastAction = `${row.direction.toUpperCase()} ${row.asset} · ${row.note}`
        return
      }
      const reason = out.error ?? 'order rejected'
      this.rt.lastRejection = reason
      if (isAmbiguousOrder(reason)) {
        // outcome unknown (may be live at the broker): lock the pair 10 min, end the tick, never retry or fall through to another candidate
        this.rejectedUntil.set(row.asset, this.now() + AMBIGUOUS_LOCK_SEC)
        this.assetCooldownUntil.set(row.asset, this.now() + AMBIGUOUS_LOCK_SEC)
        this.ctx.log('meta-trader', `ambiguous order on ${row.asset}: ${reason}`)
        return
      }
      if (HARD_STOP_RE.test(reason)) return // account/risk-level - no point trying the next candidate
      // Per-asset broker rejection (closed/suspended/stale active_id, etc.) -
      // take THIS asset off the table for a while so the next tick doesn't
      // just re-pick it and repeat the identical rejection forever (see
      // BROKER_UNAVAILABLE_RE's doc comment above). Still try the next-
      // ranked candidate right now, within this same tick.
      this.rejectedUntil.set(row.asset, this.now() + BROKER_UNAVAILABLE_COOLDOWN_SEC)
      if (BROKER_UNAVAILABLE_RE.test(reason) && !refreshedAssetsThisTick) {
        refreshedAssetsThisTick = true
        try {
          this.ctx.use<{ forceRefreshSidecarAssets: () => void }>('market').forceRefreshSidecarAssets()
        } catch {
          // market plugin not loaded - cache catches up on its own next cycle
        }
      }
    }
  }

  /** Every qualifying candidate for the configured source, best-confidence
   * first - the tick loop works down this list on a placement rejection. */
  private pickCandidates(): MetaTraderRow[] {
    this.attemptedThisTick.clear()
    const src = this.config.signalSource
    if (src === 'meta-strategy') return this.pickMetaStrategy()
    if (src === 'oracle') return this.pickOracle()
    if (src === 'next-expiry') return this.pickNextExpiry()
    if (src === 'accute') return this.pickAccute()
    if (src === 'smc') return this.pickSmc(undefined)
    if (src === 'renko-smc') return this.pickRenkoSmc()
    if (src === 'renko-smc-majority') return this.pickRenkoSmcMajority()
    const kind = SOURCE_SMC_KIND[src]
    if (kind) return this.pickSmc(kind)
    return []
  }

  /** Confidence-desc, ties broken by least-recently-traded. Root cause of
   * "it keeps trading the same pair": candidatePool() always lists assets
   * in the same fixed LIQUID_CANDIDATES order, and a plain confidence sort
   * is STABLE - so whenever two+ assets tie on confidence (common: SMC's
   * "now" confidence is a coarse winners/totalNow ratio or a flat 65,
   * Accute/Oracle often round to the same whole number too), the earliest
   * one in that fixed order wins every single time. With cooldownSec at
   * its default of 0, nothing else stops that same pair being re-picked
   * the instant its last position closes - so it looks like Meta Trader
   * is stuck on one asset forever. This tie-break never overrides a real
   * confidence edge - it only decides between genuinely equal reads, and
   * favors whichever qualifying asset hasn't traded in the longest time
   * (or never has), rotating fairly across ties instead of always picking
   * the same one. */
  private rankRows(rows: MetaTraderRow[]): MetaTraderRow[] {
    return rows.sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence
      const at = this.lastTradedAt.get(a.asset) ?? 0
      const bt = this.lastTradedAt.get(b.asset) ?? 0
      return at - bt
    })
  }

  /** Recency-only ranking - used for every SMC source instead of rankRows().
   * Per direct instruction: SMC "now"'s confidence is just how many
   * concepts firing on THIS candle happen to agree with each other - it has
   * never been honesty-tracked/resolved against real outcomes the way
   * Oracle's and Accute's confidence have been (smcscan.ts's outcome
   * tracker records the panel's blended-all-ages summary, not this now-
   * only number), so ranking qualifying SMC candidates BY it was ranking by
   * a number with no demonstrated predictive value. Any asset with a
   * direction here already passed the "did at least one concept fire now"
   * bar (see pickSmc's dropped minConfidence check) - ranking is purely
   * about which of several equally-eligible assets to act on first, so
   * least-recently-traded (or never-traded) wins, same tie-break rankRows()
   * uses, just without confidence deciding anything first. */
  private rankByRecency(rows: MetaTraderRow[]): MetaTraderRow[] {
    return rows.sort((a, b) => {
      const at = this.lastTradedAt.get(a.asset) ?? 0
      const bt = this.lastTradedAt.get(b.asset) ?? 0
      return at - bt
    })
  }

  private rowFrom(asset: string, direction: 'call' | 'put', confidence: number, price: number, note: string): MetaTraderRow | null {
    const inst = this.assetInfo(asset)
    if (!inst || !(price > 0)) return null
    return {
      asset,
      name: inst.name ?? asset,
      category: inst.category,
      otc: Boolean(inst.otc),
      price,
      direction,
      confidence,
      note,
    }
  }

  private pickMetaStrategy(): MetaTraderRow[] {
    const id = this.config.metaStrategyId
    if (!id) return []
    let meta: MetaStrategyService
    try {
      meta = this.ctx.use<MetaStrategyService>('metaStrategy')
    } catch {
      return []
    }
    if (!meta.isValidStrategyId(id)) return []
    const out: MetaTraderRow[] = []
    const pool = this.candidatePool()
    const dg = { ts: this.now(), pool: pool.length, evaluated: 0, thrown: 0, scriptErrors: 0, signals: 0, firstError: '', note: '' }
    this.diag = dg
    {
      const open = this.market.listAssets().filter((a) => a.open)
      const a1 = open.filter((a) => inMarketScope(this.config.marketScope, a)), a2 = a1.filter((a) => this.regimeOk(a.ticker)), a3 = a2.filter((a) => this.feedFresh(a.ticker))
      dg.funnel = `${open.length} open -> ${a1.length} in scope (${this.config.marketScope}) -> ${a2.length} pass the regime gate${this.config.regimeFilter?.length ? ` (${this.config.regimeFilter.join('/')} on ${this.config.regimeTf || this.config.tf})` : ' (off)'} -> ${a3.length} with a fresh ${this.config.tf} feed -> ${pool.length} in this sweep (pool mode ${this.config.poolMode}, minus open / cooling-down pairs${this.keepsStale() ? '; stale pairs stay pooled and wait for live candles' : ''})`
      if (!pool.length) dg.note = 'no pairs to scan'
    }
    for (const asset of pool) {
      if (this.keepsStale() && !this.feedFresh(asset)) { dg.stale = (dg.stale ?? 0) + 1; continue } // pooled by the regime gate, candles not live yet: wait, do not read stale bars
      this.attemptedThisTick.add(asset)
      try {
        const { result, price } = meta.evaluate(id, asset, this.config.tf, { slot: 'meta' })
        dg.evaluated++
        if (String(result.notes ?? '').startsWith('script error')) { dg.scriptErrors++; if (!dg.firstError) dg.firstError = `${asset}: ${result.notes}` }
        if (result.direction !== 'none') dg.signals++
        // a script ERROR (no live ticks yet, no sentiment yet, thin history) or a glitched price is NOT an observation that the signal lapsed: leaving the pair "attempted" would erase its held mark and
        // the same still-standing signal would then trade as a "fresh" edge the moment the error clears (a duplicate entry)
        if (!(price > 0) || String(result.notes ?? '').startsWith('script error')) { this.attemptedThisTick.delete(asset); continue }
        if (result.direction === 'none') continue
        if (this.config.direction !== 'both' && result.direction !== this.config.direction) continue
        if (!finGte(result.confidence, this.config.minConfidence)) continue
        const row = this.rowFrom(asset, result.direction, result.confidence, price, `meta-strategy "${id}": ${result.notes}`)
        if (row) out.push(result.expiryMin !== undefined ? { ...row, expiryMin: result.expiryMin } : row)
      } catch (e) {
        this.attemptedThisTick.delete(asset) // an exception is not an observation (see above)
        dg.thrown++
        if (!dg.firstError) dg.firstError = `${asset}: ${(e as Error)?.message ?? e}`
      }
    }
    return this.rankRows(out)
  }

  private pickOracle(): MetaTraderRow[] {
    let oracle: NextCandleService
    try {
      oracle = this.ctx.use<NextCandleService>('nextcandle')
    } catch {
      return []
    }
    const out: MetaTraderRow[] = []
    for (const asset of this.candidatePool()) {
      this.attemptedThisTick.add(asset)
      try {
        const pred = oracle.predict(asset, this.config.tf)
        if (!pred || pred.direction === 'none') continue
        if (this.config.direction !== 'both' && pred.direction !== this.config.direction) continue
        if (!finGte(pred.confidence, this.config.minConfidence)) continue
        const row = this.rowFrom(
          asset,
          pred.direction,
          pred.confidence,
          pred.price,
          `oracle: pUp ${(pred.pUp * 100).toFixed(0)}% · ${pred.driversActive} models · regime ${pred.regime}`,
        )
        if (row) out.push(row)
      } catch {
        /* thin history - try the next */
      }
    }
    return this.rankRows(out)
  }

  /** The Next-Expiry Oracle's fused best pick as a signal source - the same
   * honesty-tracked read the expiry panel and the 'nextExpiry' meta-strategy
   * condition source render. The ENGINE's own floors (pWin >= 0.56 AND
   * confidence >= 25) already gate `best`, so a null best is the oracle's
   * honest "wait" and simply yields no candidate; the only gate applied
   * here is the user's own minConfidence, exactly like every other picker.
   * The expiry ladder is minute-native over the 1m base, so the configured
   * tf is deliberately ignored (same as the panel and the meta condition).
   * Each poll re-issues/refreshes the window entries on the shared pending
   * ledger (deduped per asset+expiry+targetBarTime), so running this source
   * also calibrates the oracle's honesty loop faster. */
  private pickNextExpiry(): MetaTraderRow[] {
    let oracle: NextExpiryService
    try {
      oracle = this.ctx.use<NextExpiryService>('nextexpiry')
    } catch {
      return []
    }
    const out: MetaTraderRow[] = []
    for (const asset of this.candidatePool()) {
      this.attemptedThisTick.add(asset)
      try {
        const pred = oracle.predict(asset)
        if (!pred || !pred.best) continue
        const { direction, confidence, expiry, pWin } = pred.best
        if (this.config.direction !== 'both' && direction !== this.config.direction) continue
        if (!finGte(confidence, this.config.minConfidence)) continue
        const row = this.rowFrom(
          asset,
          direction,
          confidence,
          pred.price,
          `expiry oracle: ${expiry}m pick · pWin ${(pWin * 100).toFixed(0)}% · regime ${pred.regime} · ${pred.session}`,
        )
        if (row) out.push(row)
      } catch {
        /* thin 1m history - try the next */
      }
    }
    return this.rankRows(out)
  }

  private pickAccute(): MetaTraderRow[] {
    let accute: AccuteService
    try {
      accute = this.ctx.use<AccuteService>('accute')
    } catch {
      return []
    }
    const out: MetaTraderRow[] = []
    for (const asset of this.candidatePool()) {
      this.attemptedThisTick.add(asset)
      try {
        const sig = accute.signal(asset, this.config.tf)
        if (!sig.ok || sig.direction === 'none') continue
        if (this.config.direction !== 'both' && sig.direction !== this.config.direction) continue
        if (!finGte(sig.confidence, this.config.minConfidence)) continue
        const row = this.rowFrom(asset, sig.direction, sig.confidence, sig.price, `accute: ${sig.summary}`)
        if (row) out.push(row)
      } catch {
        /* thin history - try the next */
      }
    }
    return this.rankRows(out)
  }

  private pickSmc(onlyKind: SmcKind | undefined): MetaTraderRow[] {
    let smc: SmcScanService
    try {
      smc = this.ctx.use<SmcScanService>('smcScan')
    } catch {
      return []
    }
    // minConfidence is deliberately NOT applied to SMC sources - per direct
    // instruction, its "now" confidence is only a same-candle agreement
    // count with no honesty-loop/resolved-outcome backing (see
    // rankByRecency's doc comment), so gating on it would be filtering on a
    // number that's never been shown to mean anything. Any concept firing
    // now, alone or alongside others, qualifies - exactly the "any signal
    // that can fire should fire here" behavior smcNowRead() itself already
    // implements for direction; this just stops minConfidence from vetoing
    // it a second time on the way out.
    const out: MetaTraderRow[] = []
    for (const asset of this.candidatePool()) {
      try {
        const res = smc.scan(asset, this.config.tf)
        if (!res.result) continue
        const read = smcNowRead(res.result, onlyKind)
        if (read.direction === 'none') continue
        if (this.config.direction !== 'both' && read.direction !== this.config.direction) continue
        const row = this.rowFrom(asset, read.direction, read.confidence, res.result.price, `smc: ${read.note}`)
        if (row) out.push(row)
      } catch {
        /* thin history - try the next */
      }
    }
    return this.rankByRecency(out)
  }

  /** 'renko-smc' - per direct instruction: "if renko is green and smc now
   * says up, trade up, but if renko is red and smc now says down, trade
   * down" - AUDIT FIX: "smc now says up" means "AT THE TIME, if ANY of
   * the SMC concepts agree on the direction", NOT smcNowRead()'s
   * majority/tie-broken winner. The original build compared Renko's
   * trend against smcNowRead()'s single aggregate direction - so if 3
   * concepts fired bearish and only 1 fired bullish "now", the whole scan
   * read 'put' and a genuinely up Renko trend with bullish FVG support
   * (say) would be rejected even though that one concept DID agree with
   * "up". Fixed by checking the raw now-signals directly via
   * smcAnyAgrees() (analytics/smc.ts): Renko decides the candidate
   * direction, and SMC only needs ONE now-concept (barsAgo===0, same S&R
   * exclusion the aggregate uses) pointing the same way to confirm it -
   * no vote, no majority, exactly "any of the smcs agree".
   *
   * Renko's brick trend is the noise filter (bricks only paint after
   * price has actually moved a full ATR-scaled brick size - see
   * analytics/renko.ts's module header and Accute's own renkoRead());
   * requiring at least one SMC concept to agree is the structural
   * confirmation. Neither leg is honesty-tracked on its own.
   *
   * Confidence blends both legs: SMC's agreement ratio (smcAnyAgrees()'s
   * own number - agreeing concepts out of every now-signal, whichever
   * side they're on) and a Renko streak-based proxy (same `40 +
   * streak*12, capped 100` scaling plugins/metastrategy.ts's 'renko'
   * condition source already uses) - simple average of the two. Ranked
   * by recency, not confidence, same reasoning as every other SMC-
   * flavored source (rankByRecency's doc comment). */
  private pickRenkoSmc(): MetaTraderRow[] {
    let smc: SmcScanService
    try {
      smc = this.ctx.use<SmcScanService>('smcScan')
    } catch {
      return []
    }
    const out: MetaTraderRow[] = []
    for (const asset of this.candidatePool()) {
      this.attemptedThisTick.add(asset)
      try {
        const candles: Candle[] = this.market.getCandlesDeep(asset, this.config.tf, 300, true)
        if (candles.length < MIN_CANDLES_FOR_RENKO) continue // thin history - try the next
        const renko = renkoBricks(candles)
        if (renko.trend === 'none') continue
        const renkoDirection: 'call' | 'put' = renko.trend === 'up' ? 'call' : 'put'
        if (this.config.direction !== 'both' && renkoDirection !== this.config.direction) continue

        const res = smc.scan(asset, this.config.tf)
        if (!res.result) continue
        const agreement = smcAnyAgrees(res.result, renkoDirection)
        if (!agreement.agrees) continue // confluence required - renko alone does not qualify

        const renkoConfidence = Math.min(100, 40 + renko.streak * 12)
        const confidence = Math.round((agreement.confidence + renkoConfidence) / 2)
        const note = `renko+smc: ${renko.streak} ${renko.trend.toUpperCase()} brick(s) & ${agreement.note}`
        const row = this.rowFrom(asset, renkoDirection, confidence, res.result.price, note)
        if (row) out.push(row)
      } catch {
        /* thin history - try the next */
      }
    }
    return this.rankByRecency(out)
  }

  /** 'renko-smc-majority' - the OTHER confluence rule, kept alongside
   * 'renko-smc' per direct instruction ("we can have the confluence
   * version also tho, lets have both"): instead of "any ONE SMC concept
   * agrees with Renko's direction" (pickRenkoSmc() above, via
   * smcAnyAgrees()), this requires SMC's own AGGREGATE "now" verdict
   * (smcNowRead() - majority of now-concepts, tie-broken by first-fire,
   * same read the plain 'smc' source trades) to match Renko's direction.
   * Stricter: a pair with 3 bearish concepts and 1 bullish now will NOT
   * qualify here even if Renko is up (that lone bullish concept loses the
   * vote) - pickRenkoSmc() would still take it. Neither is "the right
   * one" - they're two different confluence standards, pick whichever
   * fits the risk appetite. */
  private pickRenkoSmcMajority(): MetaTraderRow[] {
    let smc: SmcScanService
    try {
      smc = this.ctx.use<SmcScanService>('smcScan')
    } catch {
      return []
    }
    const out: MetaTraderRow[] = []
    for (const asset of this.candidatePool()) {
      this.attemptedThisTick.add(asset)
      try {
        const res = smc.scan(asset, this.config.tf)
        if (!res.result) continue
        const smcRead = smcNowRead(res.result)
        if (smcRead.direction === 'none') continue

        const candles: Candle[] = this.market.getCandlesDeep(asset, this.config.tf, 300, true)
        if (candles.length < MIN_CANDLES_FOR_RENKO) continue // thin history - try the next
        const renko = renkoBricks(candles)
        if (renko.trend === 'none') continue
        const renkoDirection: 'call' | 'put' = renko.trend === 'up' ? 'call' : 'put'
        if (renkoDirection !== smcRead.direction) continue // confluence required - renko's trend must match SMC's own majority verdict

        if (this.config.direction !== 'both' && renkoDirection !== this.config.direction) continue
        const renkoConfidence = Math.min(100, 40 + renko.streak * 12)
        const confidence = Math.round((smcRead.confidence + renkoConfidence) / 2)
        const note = `renko+smc (majority): ${renko.streak} ${renko.trend.toUpperCase()} brick(s) & ${smcRead.note}`
        const row = this.rowFrom(asset, renkoDirection, confidence, res.result.price, note)
        if (row) out.push(row)
      } catch {
        /* thin history - try the next */
      }
    }
    return this.rankByRecency(out)
  }

  /** P1 AUDIT FIX - run the fully-qualified candidate rows through the
   * sweep-edge memory for the level-shaped sources (no-op for the SMC
   * "now" sources - see EDGE_GATED_SOURCES). Contract mirrors the
   * auto-trader's edgeSweep(): every candidate row was OBSERVED this tick
   * (its read already succeeded in pickCandidates), fully-qualified keys
   * feed the cold-sweep backfill, and only never-seen keys come back as
   * fresh rows - order preserved (confidence/recency ranking intact).
   *
   * BUG FIX: `evaluated` used to be built from `rows` alone (the asset of
   * every row passed in) - but `rows` is ALREADY the post-filter output of
   * pickCandidates()'s pick*() methods, which `continue` past (never add
   * to `rows`) any asset whose read is thin-history, direction 'none', or
   * below minConfidence. That made `evaluated` always exactly equal to
   * `qualifying`'s asset set, which made SweepEdgeMemory.endSweep()'s
   * lapse-pruning branch (`evaluated.has(asset) && !qualifying.has(key)`)
   * structurally unreachable for a genuine lapse: the moment an asset's
   * condition goes quiet, it simply never appears in `rows` again, so it
   * was never marked "evaluated" either, so its held key was NEVER
   * dropped - only an outright direction FLIP (a different key for an
   * asset that's still qualifying, just the other way) could ever free a
   * held key. A condition that goes quiet and comes back TRUE in the SAME
   * direction (exactly what "waiting for the read to lapse" promises) was
   * silently impossible to recover from without a flip, a source switch,
   * or a restart - this is almost certainly why a correctly-written
   * script can sit "standing down: not a fresh edge" for hours even
   * though its condition visibly toggles on the panel. Fixed by using
   * `attemptedThisTick` (every asset actually read this tick, qualifying
   * or not - populated at the top of each pick*() loop, before any
   * `continue`) as `evaluated` instead, so a real lapse is now observable
   * and gets pruned the very next tick. */
  private gateByFreshEdge(rows: MetaTraderRow[]): MetaTraderRow[] {
    if (this.config.levelTrigger || !EDGE_GATED_SOURCES.has(this.config.signalSource)) return rows
    this.sweepEdge.beginSweep(this.config.signalSource)
    const evaluated = new Set(this.attemptedThisTick)
    const qualifying = new Set<string>()
    const fresh: MetaTraderRow[] = []
    for (const row of rows) {
      const key = SweepEdgeMemory.key(row.asset, row.direction)
      qualifying.add(key)
      if (this.sweepEdge.gate(key) === 'trade') fresh.push(row)
    }
    this.sweepEdge.endSweep(evaluated, qualifying, this.now())
    return fresh
  }

  // ---------- placement ----------

  /** Stake-plan-aware sizing: mirrors the auto-trader's pot-based compounding -
   * fold the running pot (or seed with `base` if the pot hasn't started yet)
   * by rollPct, clamp to the configured payout cap's implied stake, round to
   * cents. Falls back to the flat configured stake with no plan. */
  private stakeForMeta(): number {
    const plan = this.config.stakePlan
    if (!plan) return this.config.stake
    const working = this.rt.pot >= 0.01 ? this.rt.pot : plan.base
    const rollPct = plan.rollPct ?? 100
    const raw = (working * rollPct) / 100
    const out = Math.max(1, Math.round(raw * 100) / 100)
    return Number.isFinite(out) ? out : finiteOr(this.config.stake, 1) // a NaN pot/base must never become a NaN stake
  }

  private async place(row: MetaTraderRow): Promise<{ ok: boolean; error?: string }> {
    const stale = staleFeedReason(this.market, row.asset, this.config.tf, this.now())
    if (stale) return { ok: false, error: stale }
    try {
      const exec = this.ctx.use<{
        accountSource: 'paper' | 'iq'
        placeOrder(req: {
          asset: string
          tf: Timeframe
          side: 'call' | 'put'
          kind: TradeKind
          amount: number
          expiryBars: number
          expirySec?: number
          mode: 'paper' | 'live'
          marketScope?: 'all' | 'real' | 'otc'
          strategy: string
          note: string
        }): Promise<{ ok: boolean; error?: string }>
      }>('execution')
      const kind = this.config.kind
      // useScriptExpiry: the strategy's own `expiry = <minutes>` (whole minutes 1-60) overrides the fixed expiry for this order
      const scriptMin = this.config.useScriptExpiry && row.expiryMin !== undefined ? row.expiryMin : undefined
      const exactMin = (kind === 'binary' || kind === 'turbo') && scriptMin === undefined ? this.config.expiryMin : undefined // exact minutes (3m/4m...) beat the tf bar rounding
      const fixedBars = exactMin !== undefined ? Math.max(1, Math.round((exactMin * 60) / TIMEFRAME_SECONDS[this.config.tf])) : this.config.expiryTf ? Math.max(1, Math.round(TIMEFRAME_SECONDS[this.config.expiryTf] / TIMEFRAME_SECONDS[this.config.tf])) : 1
      const expiryBars = scriptMin !== undefined ? Math.max(1, Math.round((scriptMin * 60) / TIMEFRAME_SECONDS[this.config.tf])) : fixedBars
      const expirySec = exactMin !== undefined ? exactMin * 60 : scriptMin !== undefined && (kind === 'blitz' || kind === 'digital') ? (kind === 'blitz' ? Math.min(BLITZ_MAX_SEC, scriptMin * 60) : scriptMin * 60) : kind === 'blitz' || kind === 'digital' ? this.config.expirySec : undefined
      const out = await exec.placeOrder({
        asset: row.asset,
        tf: this.config.tf,
        side: row.direction,
        kind,
        amount: this.stakeForMeta(),
        // expiryTf unset = track the signal tf 1:1 (exactly 1 bar), same
        // convention as the auto-trader's own expiryTf - only meaningful
        // for binary/turbo; blitz/digital settle on expirySec instead.
        expiryBars,
        expirySec,
        mode: exec.accountSource === 'iq' ? 'live' : 'paper',
        marketScope: this.config.marketScope, // enforced again inside placeOrder: a real-only trader can never put an -OTC pair on the account
        strategy: `meta:${this.config.signalSource}${this.config.signalSource === 'meta-strategy' && this.config.metaStrategyId ? `:${this.config.metaStrategyId}` : ''}`,
        note: META_TRADER_NOTE,
      })
      if (out.ok) {
        this.lastTradedAt.set(row.asset, this.now())
        if (this.config.cooldownSec > 0) {
          this.assetCooldownUntil.set(row.asset, this.now() + this.config.cooldownSec)
        }
      }
      return out
    } catch (err) {
      this.ctx.log('meta-trader', `place(${row.asset}) threw: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: `execution service unavailable: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
}

export const metaTraderPlugin: Plugin = {
  name: 'meta-trader',
  start: async (ctx) => {
    const svc = new MetaTraderService()
    ctx.provide('metaTrader', svc)
    metaTraderInstance = svc
    await svc.start(ctx)
  },
  stop: async () => {
    metaTraderInstance?.stop()
    metaTraderInstance = null
  },
}

let metaTraderInstance: MetaTraderService | null = null
