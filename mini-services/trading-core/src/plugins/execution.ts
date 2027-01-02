// IQAIR//OS - Execution plugin
// Paper broker (binary + spot settlement driven by candle closes), risk manager
// (kill switch, daily loss limit, max stake, max open, loss-streak cooldown),
// and the iqair LIVE adapter that forwards trades to the Python sidecar.
// Live options settle against the SIDECAR'S OWN EXPIRY QUOTES (candles at the
// broker's real minute-boundary expiry), never the kernel's cached tick.

import type {
  AccountState,
  Candle,
  Position,
  Side,
  Timeframe,
  TradeKind,
} from '../types'
import type { KernelContext } from '../kernel'
import { TIMEFRAME_SECONDS, BINARY_EXPIRY_MINUTES } from '../types'
import type { Plugin } from '../kernel'
import type { MarketDataService } from './market-data'
import type { AnalyticsService } from './analytics'
import { getInstrument, isInstrumentOpen } from '../universe'
import { Store } from '../store'
import { classifyRegime } from '../analytics/regime'
import { classifySession } from '../analytics/session'
import { brokerSettleDecision, type BrokerLookupResult } from '../analytics/brokersettle'
import { brokerNowMs, noteOrderRtt, orderLeadMs, sleepUntilBroker, startBrokerClockSync, brokerClockInfo } from '../lib/brokerclock'
import { DEFAULT_ENTRY_TIMING, normalizeEntryTiming, planEntry, predictNominal, describePlan, type EntryTimingConfig, type EntryPlan } from '../analytics/entrytiming'
import { isOtcTicker } from '../lib/otc'
import { isAgentLocked, DEMO_LOCK_MSG } from '../lib/agentguard'

export interface RiskConfig {
  maxStake: number
  dailyLossLimit: number
  maxOpenPositions: number
  lossStreakCooldown: number // after N consecutive losses
  cooldownSeconds: number
}

const DEFAULT_RISK: RiskConfig = {
  maxStake: 100,
  dailyLossLimit: 250,
  maxOpenPositions: 8,
  lossStreakCooldown: 4,
  cooldownSeconds: 120,
}

export class ExecutionService {
  private ctx!: KernelContext
  private market!: MarketDataService
  private analytics!: AnalyticsService
  private store!: Store
  private unsubscribers: (() => void)[] = []
  private settleTimer: ReturnType<typeof setInterval> | null = null
  private balanceTimer: ReturnType<typeof setInterval> | null = null
  private syncingBalance = false
  // live options currently in their expiry-quote settlement flow (re-entry
  // guard for the 1s sweep while the async sidecar round-trips are out)
  private settlingLive = new Set<string>()
  // live options whose EARLY close was requested (the sell may land on IQ
  // seconds after the POST) - these get polled by the 1s sweep regardless of
  // their expiry, until the broker itself reports the close
  private closingLive = new Set<string>()
  private closingCfdLive = new Set<string>() // Task 58: live CFD close re-entrancy guard (CFDs are NOT polled via closingLive - no /order_result support yet)
  private liveOrdersInFlight = 0 // Task 58: in-flight live placements counted toward maxOpen (TOCTOU fix)
  private lastCfdFeedWarnTs = 0
  // sweeps spent trying to fetch an expiry quote per position (backoff ladder)
  private expiryAttempts = new Map<string, number>()
  // THE BLACK-HOLE FIX: consecutive /order_result polls per position that
  // never produced ANY response (timeout, sidecar busy/down). Collapsed into
  // the same silent "keep waiting" path as a genuine broker not-closed-yet,
  // a saturated sidecar could stall a settlement forever with zero
  // visibility - the streak surfaces it after 3 unanswered polls.
  private lookupFailStreak = new Map<string, number>()
  // throttles the "live positions can't settle - IQ session down" warn to 60s
  private lastLiveGateWarnTs = 0

  risk: RiskConfig = { ...DEFAULT_RISK }
  /** how turbo/binary (1-5 min) live orders are timed against the BROKER's clock - see analytics/entrytiming.ts. Per-order `entryTiming` overrides it. */
  entryTiming: EntryTimingConfig = { ...DEFAULT_ENTRY_TIMING }
  liveReady = false
  accountSource: 'paper' | 'iq' = 'paper'
  private lastLiveError = ''

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    this.market = ctx.use<MarketDataService>('market')
    this.analytics = ctx.use<AnalyticsService>('analytics')
    this.store = ctx.use<Store>('store')
    // restore the persisted account source FIRST so the boot sequence
    // (restoreSource) knows which ledger + feed the operator left behind
    this.accountSource = this.store.getSource()
    // restore persisted base risk limits (survive kernel restarts)
    const saved = this.store.getSentinelState()
    if (saved && saved.config && typeof saved.config === 'object') {
      const c = saved.config as Record<string, unknown>
      const num = (v: unknown, fb: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb)
      this.risk = {
        maxStake: num(c.maxStake, this.risk.maxStake),
        dailyLossLimit: num(c.dailyLossLimit, this.risk.dailyLossLimit),
        maxOpenPositions: num(c.maxOpenPositions, this.risk.maxOpenPositions),
        lossStreakCooldown: num(c.lossStreakCooldown, this.risk.lossStreakCooldown),
        cooldownSeconds: num(c.cooldownSeconds, this.risk.cooldownSeconds),
      }
      if (c.entryTiming && typeof c.entryTiming === 'object') this.entryTiming = normalizeEntryTiming(c.entryTiming as Partial<EntryTimingConfig>)
    }
    // measure the offset between this machine and IQ's server clock (the sidecar serves it on /clock) - the entry planner and every time read use it
    startBrokerClockSync(() => (this.market ? this.liveUrl() : ''))
    // spot/cfd TP-SL + margin checks ride the candle stream
    this.unsubscribers.push(
      ctx.bus.on('candle', ({ asset, tf, candle, closed }) => {
        if (closed) this.onCandleClose(asset, tf, candle)
        else this.checkSpotStops(asset, candle)
      })
    )
    // 1s sweep: binary/turbo/digital positions (paper AND live) settle the
    // moment their expiry is due - no waiting for a candle boundary - then
    // the ledger reconciles with the broker's real balance on IQ
    // wrapped: settleDue() settles real money positions every 1s outside
    // any request's try/catch - one bad position (a null lookup, a weird
    // expiry) must never take the whole process down and stop EVERY other
    // position from settling too.
    this.settleTimer = setInterval(() => {
      try {
        this.settleDue()
      } catch (err) {
        ctx.log('execution', `settleDue() threw, skipping this cycle: ${(err as Error).message}`)
      }
    }, 1000)
    // keep the displayed IQ balance in tandem with the broker (wins/losses/
    // stakes book on IQ's side; the OS ledger is only an estimate). Runs
    // whenever a sidecar session is warm - even in paper mode - so the true
    // figure is always current when you switch sources.
    this.balanceTimer = setInterval(
      () => void this.syncLiveBalance().catch((err) => ctx.log('execution', `syncLiveBalance() rejected, skipping this cycle: ${(err as Error).message}`)),
      10_000,
    )
    ctx.log('execution', 'paper broker + risk manager online')
  }

  stop(): void {
    for (const u of this.unsubscribers) u()
    this.unsubscribers = []
    if (this.settleTimer) clearInterval(this.settleTimer)
    if (this.balanceTimer) clearInterval(this.balanceTimer)
    this.settleTimer = null
    this.balanceTimer = null
  }

  // ---------- account ----------

  /** paper ledger or an IQ PRACTICE balance. Anything that is not clearly practice counts as real. */
  onPractice(): boolean { return this.accountSource !== 'iq' || String(this.store.getAccount().balanceMode ?? '').toUpperCase() === 'PRACTICE' }
  /** a bot / trader an outside AI touched may not spend real money (lib/agentguard.ts) */
  private demoLocked(note: string | undefined): boolean { return isAgentLocked(note) && String(this.store.getAccount().balanceMode ?? '').toUpperCase() !== 'PRACTICE' }

  account(): AccountState {
    const src = this.accountSource
    const base = this.store.getAccount()
    // "Open" must count the positions of the ledger the operator is ON -
    // paper source should not count stray live positions and vice versa.
    const openCount = this.store.listPositions('open').filter((p) => (src === 'iq' ? p.mode === 'live' : p.mode === 'paper')).length
    const out: AccountState = { ...base, source: src, openPositions: openCount }
    // Live P/L: IQ practice and real are two DIFFERENT broker accounts - the
    // paper ledger's start/day balances must never surface as their P/L.
    // Measure against the per-mode broker snapshots taken from the live
    // balance sync (first-ever balance = total baseline, first of the day =
    // day baseline). Paper keeps its own ledger numbers untouched.
    if (src === 'iq' && base.liveBalance !== null && base.liveBalance !== undefined) {
      const stat = this.store.getLiveStat(base.balanceMode)
      if (stat) {
        out.startBalance = stat.startBalance
        out.dayPnl = base.liveBalance - stat.dayStart
        out.totalPnl = base.liveBalance - stat.startBalance
      }
    }
    return out
  }

  resetAccount(): AccountState {
    this.store.resetAccount(10000)
    this.ctx.bus.emit('account', { account: this.account() })
    this.ctx.bus.emit('alert', { level: 'info', message: 'Account reset to $10,000', ts: this.now() })
    return this.account()
  }

  /** "Clear all data, start fresh with a new account" - wipes the whole
   * trade journal, the per-mode live P/L baselines (IQ Day P/L + Total P/L
   * both rebaseline off whatever balance the next sync reports, instead of
   * the old account's numbers), and the paper ledger, then tells the bot
   * fleet and OS auto trader to rebuild their own stats from the (now
   * empty) journal too - so nothing from a previous account's session
   * (open-position counts, win/loss streaks, compounding pots, per-asset
   * cooldowns) carries over into the new one. Does NOT touch bot configs,
   * saved strategies, alert rules, or risk/auto-trader settings - reconnect
   * your new IQ account separately via /live/connect as usual.
   *
   * BUG FIX: this only ever reset `autopilot` (AI Trader) and `mode` (the
   * OS auto-trader) - Meta Trader and Omni Trader had no resetAllStats()
   * method at all, so "clear all data & start fresh" silently left both
   * engines' trade counters, compounding pots, and per-asset cooldown maps
   * exactly as they were from the old account (visibly, Meta Trader kept
   * showing the previous account's win/loss counts and compounding pot).
   * Both plugins now expose the identical resetAllStats() contract
   * autopilot/mode already did - see their own doc comments for exactly
   * what each wipes. */
  resetAllData(): AccountState {
    this.store.clearAllTradingData()
    try {
      this.ctx.use<{ resetAllStats: () => void }>('autopilot').resetAllStats()
    } catch {
      // autopilot plugin not loaded - nothing to reset there
    }
    try {
      this.ctx.use<{ resetStats: () => void }>('mode').resetStats()
    } catch {
      // mode (OS auto trader) plugin not loaded - nothing to reset there
    }
    try {
      this.ctx.use<{ resetAllStats: () => void }>('metaTrader').resetAllStats()
    } catch {
      // meta-trader plugin not loaded - nothing to reset there
    }
    try {
      this.ctx.use<{ resetAllStats: () => void }>('omniTrader').resetAllStats()
    } catch {
      // omni-trader plugin not loaded - nothing to reset there
    }
    try {
      this.ctx.use<{ resetAllStats: () => void }>('brainTrader').resetAllStats()
    } catch {
      // brain-trader plugin not loaded - nothing to reset there
    }
    // FORCE-reset the Sentinel breakers as part of the same reset, so a
    // fresh start never leaves the daily-loss/drawdown breakers latched
    // from the OLD account's numbers requiring a separate manual reset in
    // the Sentinel panel - the whole point of "clear all data" is that
    // nothing from the previous account should still be blocking trades
    // afterward.
    //
    // BUG FIX: this used to call sentinel.ack(), which only clears the
    // `tripped` flag and leaves the drawdown high-water mark untouched -
    // but the ledger above was JUST reset to a flat $10,000 while hwm can
    // still be sitting at whatever peak the OLD account reached (hwm only
    // ever moves up). The very next account update (this method emits one
    // a few lines down) re-ran evaluate(), saw a ~huge "drawdown" off that
    // stale peak, and re-tripped the breaker it had just acked - "clear
    // all data" silently left trading blocked. forceReset() rebaselines
    // hwm to the fresh $10,000 balance too, so there's nothing left for
    // evaluate() to re-trip on.
    try {
      this.ctx.use<{ forceReset: () => { ok: boolean; hwm: number } }>('sentinel').forceReset()
    } catch {
      // sentinel plugin not loaded - nothing to reset there
    }
    this.ctx.bus.emit('account', { account: this.account() })
    this.ctx.bus.emit('alert', { level: 'info', message: 'All trading data cleared - journal, P/L baselines and bot/auto-trader stats reset to zero', ts: this.now() })
    return this.account()
  }

  private now(): number {
    return Math.floor(brokerNowMs() / 1000) // the BROKER's clock (offset-corrected), so expiry sweeps line up with IQ's own expiries
  }

  /** What the model believed AT THE INSTANT of entry - captured on every
   * placed trade (paper and live, manual and bot) so calibration can later
   * check whether "score 72" actually won ~72% of the time. Best-effort:
   * analysis can throw while a pair is still warming up right after boot. */
  private snapshotSignal(asset: string, tf: Timeframe): { entryScore?: number; entryConfidence?: number; entryPUp?: number; entryPDown?: number; entryRegime?: string; entrySession?: string } {
    try {
      const a = this.analytics.analyze(asset, tf)
      return {
        entryScore: a.signal.score,
        entryConfidence: a.signal.confidence,
        entryPUp: a.markov.probUp,
        entryPDown: a.markov.probDown,
        entryRegime: classifyRegime(a),
        entrySession: classifySession(this.now(), asset),
      }
    } catch {
      return {}
    }
  }

  private updateDayRollover(): void {
    this.store.rolloverDay()
  }

  // ---------- risk ----------

  riskCheck(asset: string, amount: number): { ok: boolean; reason?: string } {
    this.updateDayRollover()
    // THE BUG: this used to be this.store.getAccount() directly, whose
    // dayStartBalance/balance are the PAPER ledger row - settle() correctly
    // never touches that row for a live trade (IQ already books the
    // stake/result on the broker's own ledger), but that also meant dayLoss
    // below was computed from a number that can never move on live losses.
    // this.account() is the same data PLUS the live-aware dayPnl override
    // (see account() above) - reuse it here so the daily loss limit actually
    // sees real IQ losses once accountSource is 'iq', not just paper ones.
    const acct = this.account()
    if (acct.killSwitch) return { ok: false, reason: 'KILL SWITCH engaged - trading disabled' }
    // sentinel gate: portfolio breakers, exposure caps, trade throttle (paper AND live)
    try {
      const sentinel = this.ctx.use<{ preTrade: (a: string, amt: number) => { ok: boolean; reason?: string } }>('sentinel')
      const s = sentinel.preTrade(asset, amount)
      if (!s.ok) return { ok: false, reason: s.reason }
    } catch {
      // sentinel plugin not loaded - fall back to base risk manager only
    }
    const info = getInstrument(asset)
    if (info && !isInstrumentOpen(info, new Date(this.now() * 1000)))
      return { ok: false, reason: `market closed for ${asset} - trading disabled` }
    if (amount <= 0) return { ok: false, reason: 'amount must be positive' }
    if (amount > this.risk.maxStake) return { ok: false, reason: `stake $${amount} exceeds max stake $${this.risk.maxStake}` }
    // on IQ the broker's balance is the money that matters - gate against it.
    // AUDIT FIX (Task 58, P3): a cold session (liveBalance never synced) used
    // to fall back to the PAPER ledger balance and authorize a live stake IQ
    // would reject (or worse, accept at a size the paper balance suggested).
    // A live order now needs a REAL live balance read.
    if (this.accountSource === 'iq' && acct.liveBalance === null) {
      return { ok: false, reason: 'live balance unknown - reconnect IQ / wait for the balance sync before trading live' }
    }
    const effBalance = this.accountSource === 'iq' && acct.liveBalance !== null ? acct.liveBalance : acct.balance
    if (amount > effBalance) return { ok: false, reason: `insufficient balance ($${effBalance.toFixed(2)})` }
    const dayLoss = -acct.dayPnl
    if (dayLoss >= this.risk.dailyLossLimit)
      return { ok: false, reason: `daily loss limit hit (-$${dayLoss.toFixed(2)} / -$${this.risk.dailyLossLimit})` }
    // THE BUG: this used to sum paper-open + live-open and compare the TOTAL
    // against one shared limit - a stray paper position (leftover from
    // testing, say) could block a live bot from trading and vice versa.
    // account()'s own openCount already scopes to the ledger the operator is
    // ON (see its comment: "paper source should not count stray live
    // positions and vice versa") - mirror that here so the limit is per
    // ledger, matching what maxOpenPositions is documented to mean.
    // AUDIT FIX (Task 58, P2): maxOpen was a TOCTOU on the live path -
    // riskCheck ran seconds BEFORE the position row was inserted (the /trade
    // round-trip can take up to 90s), so concurrent placements all counted
    // the same open list and blew past maxOpenPositions. In-flight live
    // placements are now counted too.
    const openCount =
      this.store.listPositions('open').filter((p) => (this.accountSource === 'iq' ? p.mode === 'live' : p.mode === 'paper')).length + this.liveOrdersInFlight
    if (openCount >= this.risk.maxOpenPositions)
      return { ok: false, reason: `max concurrent positions (${this.risk.maxOpenPositions}${this.liveOrdersInFlight ? ` + ${this.liveOrdersInFlight} in flight` : ''})` }
    const streakInfo = this.store.lossStreak()
    if (streakInfo.count >= this.risk.lossStreakCooldown && this.now() - streakInfo.lastLossTs < this.risk.cooldownSeconds)
      return {
        ok: false,
        reason: `cooldown active: ${streakInfo.count} consecutive losses - pausing ${this.risk.cooldownSeconds}s`,
      }
    return { ok: true }
  }

  /** change (and persist) the live entry-timing mode */
  setEntryTiming(patch: Partial<EntryTimingConfig>): EntryTimingConfig {
    this.entryTiming = normalizeEntryTiming(patch, this.entryTiming)
    try {
      const saved = this.store.getSentinelState()
      this.store.saveSentinelState({ ...((saved?.config as Record<string, unknown>) ?? {}), ...this.risk, entryTiming: this.entryTiming }, saved?.hwm ?? 0)
    } catch { /* best effort */ }
    return this.entryTiming
  }

  /** what an order of `minutes` would do if sent right now, with and without the planner - for the UI and for scripts */
  previewEntry(minutes: number, patch?: Partial<EntryTimingConfig>): { clock: ReturnType<typeof brokerClockInfo>; nominal: { runsSec: number; expiry: string; boundaryJumped: boolean }; plan: EntryPlan & { text: string; expiryIso: string } } {
    const cfg = normalizeEntryTiming({ mode: 'wait', ...patch }, this.entryTiming)
    const lead = orderLeadMs()
    const now = brokerNowMs()
    const nom = predictNominal(now + lead, minutes)
    const plan = planEntry(now, cfg, minutes, lead)
    return { clock: brokerClockInfo(), nominal: { runsSec: nom.remainingSec, expiry: new Date(nom.expiryMs).toISOString(), boundaryJumped: nom.boundaryJumped }, plan: { ...plan, text: describePlan(plan), expiryIso: plan.expiryMs ? new Date(plan.expiryMs).toISOString() : '' } }
  }

  setRisk(patch: Partial<RiskConfig>): RiskConfig {
    this.risk = { ...this.risk, ...patch }
    // persist so limits survive kernel restarts
    try {
      const saved = this.store.getSentinelState()
      this.store.saveSentinelState(
        { ...((saved?.config as Record<string, unknown>) ?? {}), ...this.risk },
        saved?.hwm ?? 0
      )
    } catch {
      // persistence is best-effort
    }
    this.ctx.bus.emit('alert', { level: 'info', message: 'Risk config updated', ts: this.now() })
    return this.risk
  }

  setKillSwitch(on: boolean): AccountState {
    this.store.setKillSwitch(on)
    this.ctx.bus.emit('alert', {
      level: on ? 'danger' : 'success',
      message: on ? 'KILL SWITCH ENGAGED - all trading halted' : 'Kill switch released - trading allowed',
      ts: this.now(),
    })
    this.ctx.bus.emit('account', { account: this.account() })
    return this.account()
  }

  // ---------- order placement ----------

  /** Resolves the REAL bar count for an expiry. BUG FIX: manual trades used
   * to send only a raw bar COUNT with no unit of its own - the unit was
   * always whatever `tf` happened to be, so switching the chart's
   * timeframe after setting the expiry silently changed the trade's real
   * duration without the operator touching the expiry field at all.
   * `expiryTf`, when present, is an independent expiry timeframe (set by
   * TradeTicket.tsx) - this converts it against the trade's own `tf`
   * exactly the way the autotrader's `place()` in os-mode.ts already does
   * for its own (also independent) expiryTf field. Absent expiryTf falls
   * back to the old behavior (raw bars of `tf`) for any older/other caller. */
  private resolveExpiryBars(tf: Timeframe, expiryTf: Timeframe | undefined, rawBars: number | undefined): number {
    if (expiryTf) {
      const tfSec = TIMEFRAME_SECONDS[tf]
      const expSec = TIMEFRAME_SECONDS[expiryTf]
      if (tfSec > 0 && expSec > 0) return Math.max(1, Math.round(expSec / tfSec))
    }
    return Math.max(1, rawBars ?? 1)
  }

  async placeOrder(req: {
    asset: string
    tf: Timeframe
    side: Side
    kind: TradeKind
    amount: number
    expiryBars?: number
    expiryTf?: Timeframe // independent expiry timeframe - see resolveExpiryBars
    expirySec?: number // digital/turbo explicit expiry
    strikeOffsetPct?: number // digital strike distance from spot
    mode?: 'paper' | 'live'
    tp?: number
    sl?: number
    leverage?: number
    strategy?: string
    note?: string
    /** the calling trader's Feed-family setting. Last line of defence behind each trader's own pool filter: 'real' refuses any -OTC ticker, 'otc' refuses any non -OTC ticker. */
    marketScope?: 'all' | 'real' | 'otc'
    /** per-order override of the entry-timing mode (turbo/binary 1-5 min, live only) */
    entryTiming?: Partial<EntryTimingConfig>
  }): Promise<{ ok: boolean; position?: Position; error?: string }> {
    // TRADE-TICKET HARDENING: NaN / Infinity / non-positive / absurd numbers used to flow into riskCheck, the sidecar body (JSON.stringify turns NaN into null) and adjustBalance(-NaN), which poisons the paper ledger permanently
    const bad = (v: unknown, lo: number, hi: number) => v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)
    if (typeof req.asset !== 'string' || !req.asset || req.asset.length > 40) return { ok: false, error: 'invalid asset' }
    if (req.side !== 'call' && req.side !== 'put') return { ok: false, error: `invalid side ${String(req.side)} (call or put)` }
    if (bad(req.amount, 0.000001, 1_000_000) || req.amount === undefined) return { ok: false, error: `invalid amount ${String(req.amount)} - must be a positive number` }
    if (bad(req.expiryBars, 1, 100_000)) return { ok: false, error: 'invalid expiryBars' }
    if (bad(req.expirySec, 1, 7 * 86_400)) return { ok: false, error: 'invalid expirySec' }
    if (bad(req.strikeOffsetPct, -50, 50)) return { ok: false, error: 'invalid strike offset' }
    if (bad(req.leverage, 1, 1000)) return { ok: false, error: 'invalid leverage' }
    if (bad(req.tp, 0, 100_000) || bad(req.sl, 0, 100_000)) return { ok: false, error: 'invalid tp/sl' }
    const reqIsOtc = isOtcTicker(req.asset)
    if (req.marketScope === 'real' && reqIsOtc) return { ok: false, error: `market scope is REAL only - ${req.asset} is an OTC feed, skipped` }
    if (req.marketScope === 'otc' && !reqIsOtc) return { ok: false, error: `market scope is OTC only - ${req.asset} is a real feed, skipped` }
    // OTC JUMP GATE (plugins/otcwatch.ts): an OTC pair re-anchors with a random-sign jump at a fixed daily time; an entry whose expiry spans it is pure variance
    if (reqIsOtc && (req.kind === 'binary' || req.kind === 'turbo' || req.kind === 'blitz' || req.kind === 'digital')) {
      try {
        const ow = this.ctx.use<{ check: (a: string, startSec: number, durSec: number) => { block: boolean; reason?: string } }>('otcwatch')
        const durSec = req.expirySec !== undefined ? req.expirySec : (req.expiryBars ?? 1) * (TIMEFRAME_SECONDS[req.tf] ?? 60)
        const g = ow.check(req.asset, Math.floor(brokerNowMs() / 1000), durSec)
        if (g.block) return { ok: false, error: g.reason ?? 'OTC jump gate' }
      } catch { /* otcwatch plugin not loaded - gate off */ }
    }
    const mode = req.mode ?? 'paper'
    if (mode === 'live' && this.demoLocked(req.note)) return { ok: false, error: DEMO_LOCK_MSG }
    // THE BUG: riskCheck() (daily-loss limit, max stake, max concurrent
    // positions, loss-streak cooldown, sentinel pre-trade, market-hours) used
    // to run only on this paper path - a live order went straight to the
    // broker with ZERO governance. That was already reachable from manual
    // live trades and is now also reachable from any bot once it's on the IQ
    // ledger, so it has to gate both paths identically.
    const check = this.riskCheck(req.asset, req.amount)
    if (!check.ok) return { ok: false, error: check.reason }
    if (mode === 'live') return this.placeLiveOrder(req)
    try {
      return this.placePaperOrder(req)
    } catch (e) {
      this.ctx.log('execution', `paper order ${req.asset} threw: ${(e as Error).message}`)
      return { ok: false, error: `paper order failed: ${(e as Error).message}` }
    }
  }

  private placePaperOrder(req: Parameters<ExecutionService['placeOrder']>[0]): { ok: boolean; position?: Position; error?: string } {
    const assetInfo = this.market.assets.find((a) => a.ticker === req.asset)
    if (!assetInfo) return { ok: false, error: `unknown asset ${req.asset}` }
    const price = this.market.getPrice(req.asset)
    if (!price) return { ok: false, error: 'no price feed' }

    const kind = req.kind
    const tfSec = TIMEFRAME_SECONDS[req.tf]
    let position: Position

    if (kind === 'binary' || kind === 'turbo' || kind === 'blitz') {
      // TradeTicket.tsx now sends an exact expirySec for binary/turbo too
      // (a direct 1/5min-style duration picker, matching what IQ Option's
      // real broker actually supports - see placeLiveOrder below). Prefer
      // it outright when present: re-deriving the settle time by rounding
      // expirySec into "bars of tf" and back can drift off the exact
      // second the user actually picked. Falls back to the old bars/tf
      // resolution for any older caller that only sends expiryBars/expiryTf.
      // blitz is sub-minute (5-60s, see BLITZ_EXPIRY_SECONDS) - never run it
      // through the bars/tf resolver, which floors to whole bars of the
      // chart tf and would round a 5s blitz up to a full minute.
      const expiryBars =
        kind === 'blitz'
          ? Math.max(1, Math.round((req.expirySec ?? 60) / tfSec))
          : req.expirySec !== undefined
            ? Math.max(1, Math.round(req.expirySec / tfSec))
            : this.resolveExpiryBars(req.tf, req.expiryTf, req.expiryBars)
      // turbo on short TFs settles in whole seconds, minimum 30s; blitz has
      // no such floor (IQ's own blitz picker goes down to 5s)
      const settleSec =
        kind === 'blitz'
          ? Math.max(1, req.expirySec ?? 60)
          : req.expirySec !== undefined
            ? Math.max(kind === 'turbo' ? 30 : 1, req.expirySec)
            : kind === 'turbo'
              ? Math.max(30, expiryBars * tfSec)
              : expiryBars * tfSec
      position = {
        id: `pp-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
        tsOpen: this.now(),
        asset: req.asset,
        tf: req.tf,
        side: req.side,
        kind,
        mode: 'paper',
        amount: req.amount,
        expiryBars,
        entryPrice: price,
        payout: this.market.payoutFor(req.asset, kind),
        status: 'open',
        strategy: req.strategy,
        note: req.note,
        settlesAt: this.now() + settleSec,
      }
    } else if (kind === 'digital') {
      const expirySec = Math.max(60, req.expirySec ?? 300) // 5m default, 15m common
      const offsetPct = req.strikeOffsetPct ?? 0
      const strike = req.side === 'call' ? price * (1 + offsetPct / 100) : price * (1 - offsetPct / 100)
      position = {
        id: `pp-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
        tsOpen: this.now(),
        asset: req.asset,
        tf: req.tf,
        side: req.side,
        kind,
        mode: 'paper',
        amount: req.amount,
        expiryBars: Math.ceil(expirySec / tfSec),
        entryPrice: price,
        payout: this.market.payoutFor(req.asset, kind),
        status: 'open',
        strike,
        expirySec,
        strategy: req.strategy,
        note: req.note,
        settlesAt: this.now() + expirySec,
      }
    } else {
      // CFD: margin = amount, notional = margin * leverage, TP/SL on % move of price
      const leverage = Math.min(Math.max(1, req.leverage ?? assetInfo.leverage ?? 10), assetInfo.leverage ?? 30)
      position = {
        id: `pp-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
        tsOpen: this.now(),
        asset: req.asset,
        tf: req.tf,
        side: req.side,
        kind: 'cfd',
        mode: 'paper',
        amount: req.amount,
        expiryBars: 0,
        entryPrice: this.cfdFill(req.asset, req.side, price), // a buy pays the ask, a sell gets the bid
        leverage,
        payout: 1,
        status: 'open',
        tp: req.tp,
        sl: req.sl,
        strategy: req.strategy,
        note: req.note,
      }
    }

    Object.assign(position, this.snapshotSignal(req.asset, req.tf))
    this.store.insertPosition(position)
    // reserve stake/margin: deduct immediately, pay back on settlement
    this.store.adjustBalance(-req.amount)
    this.ctx.bus.emit('positionOpened', { position })
    this.ctx.bus.emit('account', { account: this.account() })
    this.ctx.bus.emit('alert', {
      level: 'success',
      message: `PAPER ${kind.toUpperCase()} ${req.side.toUpperCase()} ${req.asset} $${req.amount}${kind === 'cfd' ? ` x${position.leverage}` : ''} @ ${price.toFixed(assetInfo.pip)}`,
      ts: this.now(),
    })
    return { ok: true, position }
  }

  private async placeLiveOrder(req: {
    asset: string
    tf?: Timeframe
    side: Side
    amount: number
    expiryBars?: number
    expiryTf?: Timeframe // independent expiry timeframe - see resolveExpiryBars
    expirySec?: number
    strikeOffsetPct?: number
    mode?: 'paper' | 'live'
    leverage?: number
    tp?: number
    sl?: number
    kind?: TradeKind
    note?: string
    entryTiming?: Partial<EntryTimingConfig>
  }): Promise<{ ok: boolean; position?: Position; error?: string }> {
    if (!this.liveReady) return { ok: false, error: this.lastLiveError || 'live broker not connected (start the iqair sidecar and connect in Settings)' }
    const kind: TradeKind = req.kind ?? 'binary'
    const info = getInstrument(req.asset)
    const symbol = this.market.iqairSymbol(req.asset)
    const tfSec = TIMEFRAME_SECONDS[req.tf ?? '1m']
    const resolvedExpiryBars = this.resolveExpiryBars(req.tf ?? '1m', req.expiryTf, req.expiryBars)

    // options payload (binary/turbo/digital). For binary/turbo, prefer an
    // exact req.expirySec when sent (TradeTicket.tsx's duration picker now
    // sends one directly) over re-deriving it through bars*tfSec, which can
    // round away from the precise minute value the broker actually needs.
    const expirySec =
      kind === 'digital'
        ? Math.max(60, req.expirySec ?? 300)
        : kind === 'blitz'
          ? Math.max(1, req.expirySec ?? 60) // sub-minute - see expiry_seconds below, never rounded to minutes
          : req.expirySec !== undefined
            ? Math.max(30, req.expirySec)
            : Math.max(30, resolvedExpiryBars * tfSec)
    const expiryMin = Math.max(1, Math.round(expirySec / 60))

    // BUG FIX: IQ Option's real buyv3 endpoint only accepts specific
    // durations for binary/turbo (binary-option: see BINARY_EXPIRY_MINUTES
    // in types.ts - 1,2,3,4,5,15,30,45,60,120 minutes; turbo-option: 1-5
    // minutes) - anything else is rejected by the broker
    // with the misleading "Cannot purchase an option (the asset is not
    // available at the moment)" message, which has nothing to do with the
    // asset actually being open. Neither execution.ts nor the sidecar used
    // to validate expiryMin against this before sending it, so adding the
    // independent expiryTf field (which lets expiryMin come out as ANY
    // value, e.g. tf=1m + expiryTf=15m -> 15 minutes) newly exposed this:
    // a perfectly valid-looking expiry choice could silently produce a
    // duration the broker has never supported. Paper trading is unaffected
    // (it never calls the real broker, so this check only runs here in the
    // LIVE path) - this turns that cryptic broker rejection into an
    // upfront, actionable error instead.
    if (kind === 'binary' && !BINARY_EXPIRY_MINUTES.includes(expiryMin)) {
      return {
        ok: false,
        error: `IQ Option binary options only support these expiries: ${BINARY_EXPIRY_MINUTES.map((m) => (m >= 60 ? `${m / 60}h` : `${m}m`)).join(', ')} - your expiry resolves to ${expiryMin}m. Pick an expiry timeframe/bar count that works out to exactly one of these against this trade's ${req.tf ?? '1m'} tf.`,
      }
    }
    if (kind === 'turbo' && (expiryMin < 1 || expiryMin > 5)) {
      return {
        ok: false,
        error: `IQ Option turbo options only support 1-5 minute expiries - your expiry resolves to ${expiryMin}m. Pick an expiry timeframe/bar count that works out to 1-5 minutes against this trade's ${req.tf ?? '1m'} tf.`,
      }
    }

    // blitz-only: IQ Option's own open-option v2.0 call rejects a blitz order
    // outright without a profit_percent field ("mandatory field
    // OpenOptionRequestV2.ProfitPercent is not found") - confirmed live
    // (2026-10-19). There's no live blitz payout feed from the sidecar (iqair
    // never reports one, same gap payoutFor()'s 'blitz' branch already works
    // around), so this sends the kernel's own best-estimate payout as a
    // percent - the closest approximation available, not necessarily what
    // IQ Option is quoting at the exact instant the order lands.
    const blitzProfitPercent = kind === 'blitz' ? Math.round(this.market.payoutFor(req.asset, 'blitz') * 100) : undefined

    // CFD-style live payload for spot categories
    const isCfd = kind === 'cfd'
    const instrumentType = isCfd
      ? info?.category === 'forex'
        ? 'forex'
        : info?.category === 'crypto'
          ? 'crypto'
          : info?.category === 'commodity'
            ? 'commodity'
            : info?.category === 'index'
              ? 'index'
              : 'stock'
      : kind === 'digital'
        ? 'digital-option'
        : kind === 'turbo'
          ? 'turbo-option'
          : kind === 'blitz'
            ? 'blitz-option'
            : 'binary-option'

    // Task 58 (P2): count this placement toward maxOpen while the /trade
    // round-trip is in flight (see riskCheck's TOCTOU note)
    this.liveOrdersInFlight++
    const placeStartedAt = Date.now()
    let sentToBroker = false
    try {
      // ENTRY TIMING (analytics/entrytiming.ts). A turbo/binary option expires on a minute boundary > 30 s after the order lands on the BROKER's clock, so "1 min" really runs 31-90 s depending on the
      // second it lands on. In 'wait' mode the order is held until it lands where the option runs exactly the wanted length (e.g. 33 s: wait for :27, expiry :00) and the exact expiry is sent to the broker.
      let timingNote = ''
      let expiredEpoch: number | undefined
      let plannedExpirySec: number | undefined
      let plannedRunSec: number | undefined
      if ((kind === 'binary' || kind === 'turbo') && expiryMin >= 1 && expiryMin <= 5) {
        const tcfg = normalizeEntryTiming(req.entryTiming, this.entryTiming)
        const lead = orderLeadMs()
        if (tcfg.mode === 'wait') {
          const plan = planEntry(brokerNowMs(), tcfg, expiryMin, lead)
          if (!plan.ok) return { ok: false, error: `entry timing: ${plan.reason}` }
          if (plan.waitMs > tcfg.maxWaitSec * 1000) {
            if (tcfg.onTooLong === 'reject') return { ok: false, error: `entry timing: the next moment this order would run ${Math.round(plan.runSec)} s is ${Math.round(plan.waitMs / 1000)} s away (limit ${tcfg.maxWaitSec} s) - skipped` }
          } else {
            if (plan.waitMs > 50) await sleepUntilBroker(plan.sendAtMs)
            if (!this.liveReady) return { ok: false, error: 'live broker disconnected while the order waited for its entry second' }
            expiredEpoch = Math.round(plan.expiryMs / 1000)
            plannedExpirySec = expiredEpoch
            plannedRunSec = plan.runSec
            timingNote = describePlan(plan)
          }
        }
        if (expiredEpoch === undefined) {
          const pr = predictNominal(brokerNowMs() + lead, expiryMin)
          plannedRunSec = pr.remainingSec
          timingNote = `broker rule: a ${expiryMin} min order landing now runs ~${pr.remainingSec} s${pr.boundaryJumped ? ' (it jumps a boundary: entered in the last 30 s of the minute)' : ''}`
        }
      }
      // asked again at the last moment: entry timing can hold an order for a while, and the account may have been switched meanwhile
      if (this.demoLocked(req.note)) return { ok: false, error: DEMO_LOCK_MSG }
      sentToBroker = true
      const tradeBody = {
        asset: symbol,
        amount: req.amount,
        direction: req.side === 'call' ? 'call' : 'put',
        expiry_minutes: expiryMin,
        ...(expiredEpoch !== undefined ? { expired_epoch: expiredEpoch } : {}),
        // blitz is sub-minute - expiryMin would floor/round it to a whole
        // minute and silently trade the wrong duration, so the sidecar
        // reads expiry_seconds instead for blitz (see /trade's
        // "options family" branch in iqair_sidecar.py)
        ...(kind === 'blitz' ? { expiry_seconds: expirySec, profit_percent: blitzProfitPercent } : {}),
        mode: instrumentType,
        ...(kind === 'digital' ? { strike_offset_pct: req.strikeOffsetPct ?? 0 } : {}),
        ...(isCfd ? { leverage: req.leverage ?? info?.leverage ?? 10, tp: req.tp, sl: req.sl } : {}),
      }
      const res = await fetch(`${this.liveUrl()}/trade`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // the HTTP route's watchdog is 85 s and the entry-timing wait already ate part of it: keep wait + fetch inside ~80 s so the caller gets a real answer, not a 504 with an order that may have landed
        signal: AbortSignal.timeout(Math.max(15_000, 80_000 - (Date.now() - placeStartedAt))), // digital resolve + server wait can legitimately take ~40s
        body: JSON.stringify(tradeBody),
      })
      const data = (await res.json().catch(() => ({ ok: false, error: `sidecar answered HTTP ${res.status} with an unreadable body - CHECK the IQ trades page before sending again (the order may have landed)` }))) as {
        ok: boolean
        order_id?: number
        error?: string
        payout?: number
        mode?: string
        expired?: number
        timing?: { rttMs?: number; sentServerMs?: number | null; viaRawExpiry?: boolean }
      }
      if (!data.ok || data.order_id === undefined || data.order_id === null) {
        // THE PHANTOM-ORDER BUG: an ok response without an order_id used to
        // become a live position with liveOrderId "undefined" (String(undefined))
        // - unconfirmable with IQ, uncloseable, blocking a maxOpen slot
        // forever. The order MAY still have landed on the broker, so the
        // honest answer is to fail the placement and tell the operator to
        // CHECK THE ACCOUNT - never to auto-retry and risk a double position.
        return { ok: false, error: data.error ?? 'sidecar accepted the order but returned no order id - CHECK the IQ trades page before sending again (the order may have landed)' }
      }
      const orderId = String(data.order_id)
      // COPY TRADING: repeat this exact order on every activated follower account (plugins/copytrade.ts). Fire and forget - it never delays or fails the master order.
      try { this.ctx.use<{ mirror: (o: { body: Record<string, unknown>; masterOrderId: string; asset: string; practiceOnly?: boolean }) => void }>('copytrade').mirror({ body: tradeBody as Record<string, unknown>, masterOrderId: orderId, asset: req.asset, practiceOnly: isAgentLocked(req.note) }) } catch { /* copy trading not loaded */ }
      if (typeof data.timing?.rttMs === 'number') noteOrderRtt(data.timing.rttMs)
      // THE REROUTE BUG: the sidecar's /trade handler silently reroutes an
      // options-family order to whichever instrument family the account
      // actually offers for that ticker (binary/turbo requested but only
      // available as digital-option on this account, or vice versa - see
      // iqair_sidecar.py's /trade handler) and echoes the family it ACTUALLY
      // used back as `data.mode`. We used to ignore that echo and keep
      // `kind` exactly as requested, so a binary-kind order silently placed
      // as digital-option kept `pos.kind === 'binary'` forever. Every later
      // lookup keys off `pos.kind` - settleLiveExpiry's /order_result call
      // narrows IQ's history search to ["binary-option","turbo-option"],
      // which never includes "digital-option" - so a rerouted order's
      // settlement can NEVER be found there no matter how many pages get
      // checked: the trade genuinely isn't in the itype family being
      // searched. Symptom: "still awaiting IQ confirmation ...s past
      // expected expiry - holding, no history recorded yet", forever, for
      // exactly the instruments (often OTC pairs) an account only carries
      // on one side of the binary/turbo vs digital split.
      // Fix: trust the echoed mode for the options family (cfd/forex/etc.
      // never reroute, so leave those as requested) and settle/close/payout
      // against the instrument IQ actually opened, not the one we asked for.
      const effectiveKind: TradeKind = isCfd
        ? kind
        : data.mode === 'digital-option'
          ? 'digital'
          : data.mode === 'blitz-option' || data.mode === 'blitz'
            ? 'blitz'
            : data.mode === 'turbo-option' || data.mode === 'turbo'
              ? 'turbo'
              : data.mode === 'binary-option' || data.mode === 'binary'
                ? 'binary'
                : kind
      // The broker echoes the REAL expiration (minute-boundary aligned) - IQ
      // may settle up to ~30s either side of our now+N*60 estimate.
      const nowS = this.now()
      const echoExp =
        typeof data.expired === 'number' && data.expired > nowS && data.expired < nowS + 2 * 3600
          ? Math.floor(data.expired)
          : undefined
      const position: Position = {
        id: `lv-${data.order_id}`,
        tsOpen: this.now(),
        asset: req.asset,
        tf: req.tf ?? '1m',
        side: req.side,
        kind: effectiveKind,
        mode: 'live',
        amount: req.amount,
        expiryBars: resolvedExpiryBars,
        entryPrice: this.market.getPrice(req.asset),
        payout:
          effectiveKind === 'digital'
            ? this.market.payoutFor(req.asset, 'digital')
            : effectiveKind === 'turbo'
              ? this.market.payoutFor(req.asset, 'turbo')
              : effectiveKind === 'blitz'
                ? this.market.payoutFor(req.asset, 'blitz')
                : effectiveKind === 'cfd'
                  ? 1
                  : this.market.payoutFor(req.asset, 'binary'),
        status: 'open',
        leverage: isCfd ? req.leverage ?? info?.leverage ?? 10 : undefined,
        strike: effectiveKind === 'digital' && req.strikeOffsetPct ? this.market.getPrice(req.asset) * (1 + (req.side === 'call' ? req.strikeOffsetPct : -req.strikeOffsetPct) / 100) : undefined,
        expirySec: effectiveKind === 'digital' || effectiveKind === 'blitz' ? expirySec : undefined,
        tp: req.tp,
        sl: req.sl,
        liveOrderId: orderId,
        // blitz is sub-minute - falling back to expiryMin*60 here would round
        // e.g. a 5s blitz trade up to a full minute whenever the broker
        // doesn't echo `expired` back, badly misreporting when it actually settles
        settlesAt: isCfd ? undefined : echoExp ?? plannedExpirySec ?? this.now() + (effectiveKind === 'blitz' ? expirySec : expiryMin * 60),
        // THE BUG: this Position literal never carried `note` through, unlike
        // the paper-order branch above (`note: req.note`). Every live trade's
        // `note` therefore came back as `bot:${bot.id}` ... undefined, so
        // autopilot's botIdOf() - which keys ONLY off that prefix - could
        // never match a live position to its bot. onPositionOpened/Closed
        // both bail out immediately on a null botId, so for every bot that
        // is actually routed to the real IQ account: the compounding pot
        // never updates (stuck forever at whatever it was before the live
        // bug - hence "it keeps trading the same stake, never compounds"),
        // the cooldown-at-close re-stamp never runs, win/loss/streak/pnl
        // stats never update, and the research-gate's journal lookups
        // (which filter positions by `note LIKE 'bot:%'`) silently miss
        // every live trade too. Threading the note through fixes all of it
        // at once for live-routed bots.
        note: req.note,
      }
      Object.assign(position, this.snapshotSignal(req.asset, req.tf ?? '1m'))
      try {
        this.store.insertPosition(position)
      } catch (e) {
        // the order IS on the broker - never report a plain failure (the operator would resend = double position)
        const m = `LIVE order ${orderId} landed on IQ but could not be recorded (${(e as Error).message}) - it is OPEN on the broker, do NOT resend; check the IQ trades page`
        this.ctx.log('execution', m)
        this.ctx.bus.emit('alert', { level: 'error', message: m, ts: this.now() })
        return { ok: false, error: m }
      }
      this.ctx.bus.emit('positionOpened', { position })
      // what the option REALLY runs: the broker's echoed expiry minus the second it actually landed (the sidecar reports it) - logged next to the plan so a drift shows up
      const sentS = typeof data.timing?.sentServerMs === 'number' ? data.timing.sentServerMs / 1000 : undefined
      const actualRun = echoExp !== undefined && sentS !== undefined ? Math.round((echoExp - sentS) * 10) / 10 : undefined
      if (timingNote || actualRun !== undefined) this.ctx.log('execution', `live ${kind} ${data.order_id} timing: ${timingNote}${actualRun !== undefined ? ` | broker says it runs ${actualRun} s${plannedRunSec !== undefined && Math.abs(actualRun - plannedRunSec) > 2.5 ? ` (PLANNED ${plannedRunSec} s - off by ${Math.round((actualRun - plannedRunSec) * 10) / 10} s)` : ''}` : ''}`)
      this.ctx.bus.emit('alert', { level: 'success', message: `LIVE ${kind.toUpperCase()} order ${data.order_id} placed via iqair${actualRun !== undefined ? ` - runs ${actualRun} s` : plannedRunSec !== undefined ? ` - runs ~${Math.round(plannedRunSec)} s` : ''}`, ts: this.now() })
      // IQ deducts the stake immediately - true up the displayed balance
      setTimeout(() => void this.syncLiveBalance(), 4000)
      if (!isCfd) {
        if (echoExp) this.ctx.log('execution', `live ${kind} ${orderId}: broker expiry ${new Date(echoExp * 1000).toISOString()}`)
        // broker meta reconcile: real expiration_time + openPrice straight
        // from IQ's portfolio (covers digitals and orders whose echo omitted
        // `expired`)
        setTimeout(() => void this.reconcileLiveMeta(position.id, orderId, typeof data.mode === 'string' ? data.mode : ''), 2500)
      }
      return { ok: true, position }
    } catch (err) {
      this.lastLiveError = (err as Error).message
      const nm = (err as Error).name
      // a timeout / dropped connection AFTER the request left means the order may or may not exist at the broker
      const ambiguous = sentToBroker && (nm === 'TimeoutError' || nm === 'AbortError' || /timed out|aborted|socket|ECONNRESET|terminated|other side closed/i.test(this.lastLiveError))
      if (ambiguous) {
        const m = `live trade ${req.asset} ${req.side} $${req.amount}: no answer from the broker (${this.lastLiveError}) - the order MAY have landed. CHECK the IQ trades page before sending again`
        this.ctx.log('execution', m)
        this.ctx.bus.emit('alert', { level: 'warn', message: m, ts: this.now() })
        return { ok: false, error: m }
      }
      return { ok: false, error: `live trade failed: ${this.lastLiveError}` }
    } finally {
      this.liveOrdersInFlight--
    }
  }

  liveUrl(): string {
    return this.market.liveUrl
  }

  // ---------- settlement ----------

  private onCandleClose(asset: string, tf: Timeframe, candle: Candle): void {
    // binary/turbo/digital settle on the 1s expiry sweep (settleDue) - the
    // candle boundary is only for spot/cfd exit checks.
    // THE BUG: this used to filter p.mode === 'paper' only, so a LIVE cfd
    // position never got a tp/sl/margin-call check from anywhere - settleDue
    // only drives expiry-based kinds (binary/turbo/digital), and live cfds
    // have settlesAt left undefined (no expiry to sweep). A live leveraged
    // position could therefore sit open indefinitely with no kernel-side
    // mechanism ever closing it on tp, sl, or a margin call - uncapped
    // downside bounded only by whatever the broker itself enforces outside
    // this kernel. Checking live cfds here too (and routing their actual
    // close through closePosition(), which talks to the sidecar) closes
    // that gap.
    const open = this.store
      .listPositions('open')
      .filter((p) => p.kind === 'cfd' && p.asset === asset && p.tf === tf)
      .filter((p) => this.cfdFeedTrustworthy(p))
    for (const pos of open) this.checkMargin(pos, candle.close, candle.time)
  }

  private checkSpotStops(asset: string, candle: Candle): void {
    const open = this.store
      .listPositions('open')
      .filter((p) => p.kind === 'cfd' && p.asset === asset)
      .filter((p) => this.cfdFeedTrustworthy(p))
    for (const pos of open) this.checkMargin(pos, candle.close, Math.floor(Date.now() / 1000))
  }

  /** AUDIT FIX (Task 58, P0): live CFD TP/SL/margin used to be evaluated
   * against the ACTIVE FEED with no mode guard - on a paper/fallback feed a
   * SIM price could fire checkMargin on a REAL IQ position and close it via
   * the broker. A live CFD is only margin-managed while the operator is on
   * the IQ ledger with a live feed; otherwise it is explicitly left to the
   * broker's own server-side stop-out, with a throttled warning so the
   * unmanaged window is visible instead of silent. */
  private cfdFeedTrustworthy(pos: Position): boolean {
    if (pos.mode !== 'live') return true // paper CFDs are sim-native
    const ok = this.market.mode === 'live' && this.accountSource === 'iq'
    if (!ok && this.now() - this.lastCfdFeedWarnTs > 60) {
      this.lastCfdFeedWarnTs = this.now()
      const msg = `live CFD ${pos.asset} ${pos.liveOrderId ?? pos.id} is NOT being TP/SL-managed right now (feed is ${this.market.mode}, ledger ${this.accountSource}) - IQ's own margin rules still apply server-side; switch the account source back to IQ to resume kernel-side management`
      this.ctx.log('execution', msg)
      this.ctx.bus.emit('alert', { level: 'warn', message: msg, ts: this.now() })
    }
    return ok
  }

  /** spread of a CFD in percent of the price: the last real bid / ask of the pair when it is fresh, else a plain assumption per asset class */
  cfdSpreadPct(asset: string): { pct: number; source: 'quotes' | 'assumed' } {
    try {
      const ticks = this.ctx.use<{ warmTicksFor?: (a: string) => { ts: number; bid?: number; ask?: number }[] }>('otcFootprint').warmTicksFor?.(asset) ?? []
      for (let i = ticks.length - 1; i >= 0 && i > ticks.length - 50; i--) {
        const q = ticks[i]
        if (this.now() - q.ts > 600) break
        if (q.bid && q.ask && q.ask >= q.bid) return { pct: ((q.ask - q.bid) / ((q.ask + q.bid) / 2)) * 100, source: 'quotes' }
      }
    } catch { /* no tick collector: assume */ }
    const cat = getInstrument(asset)?.category
    return { pct: cat === 'forex' ? 0.01 : cat === 'crypto' ? 0.2 : cat === 'commodity' ? 0.05 : /^\^|NDAQ|SPX|US30|US100|US500|US2000|GERMANY|DX-Y|JP225|UK100|FRANCE|INDEX/i.test(asset) ? 0.03 : 0.1, source: 'assumed' }
  }
  private cfdFill(asset: string, side: Side, mid: number): number { return mid * (1 + ((side === 'call' ? 1 : -1) * this.cfdSpreadPct(asset).pct) / 200) }

  /** IQ has three margin products; indices, stocks and commodities all sit in "cfd" */
  private marginMode(asset: string): 'forex' | 'crypto' | 'cfd' { const c = getInstrument(asset)?.category; return c === 'forex' || c === 'crypto' ? c : 'cfd' }
  private cfdCheckedAt = new Map<string, number>()
  /** IQ may close a CFD on its own (stop-loss, margin): ask about every open live one once a minute and book IQ's own result */
  private async syncLiveCfd(pos: Position): Promise<boolean> {
    const r = await this.iqOrderResult(String(pos.liveOrderId), 'cfd', this.marginMode(pos.asset))
    if (!r?.found || r.status !== 'closed') return false
    const fresh = this.store.getPosition(pos.id)
    if (!fresh || fresh.status !== 'open') return true
    if (r.pnl === undefined) return false
    const sane = r.closePrice && r.closePrice <= pos.entryPrice * 2 && r.closePrice >= pos.entryPrice * 0.5
    this.cfdCheckedAt.delete(pos.id)
    this.settle(pos.id, sane ? (r.closePrice as number) : pos.entryPrice, 'closed', r.pnl, 'iq result (broker-reported)')
    return true
  }

  private checkMargin(pos: Position, price: number, ts: number): void {
    // NOTE: only 'cfd' carries TP/SL/margin semantics - TradeKind has no
    // 'spot' member (binary/turbo/digital all settle by expiry), so the old
    // `pos.kind === 'spot'` branch here was unreachable dead code.
    if (pos.kind !== 'cfd') return
    if (pos.mode === 'paper') price = this.cfdFill(pos.asset, pos.side === 'call' ? 'put' : 'call', price) // what closing it now would really pay
    const dir = pos.side === 'call' ? 1 : -1
    const movePct = ((price - pos.entryPrice) / pos.entryPrice) * 100 * dir
    const hitTP = pos.tp !== undefined && movePct >= pos.tp
    const hitSL = pos.sl !== undefined && movePct <= -pos.sl
    if (!hitTP && !hitSL) {
      // CFD margin call: unrealized loss >= margin => stop out
      if (pos.kind === 'cfd' && pos.leverage) {
        const lossPct = (movePct * pos.leverage) / 100 // fraction of margin lost
        if (lossPct <= -1) {
          // live: actually tell the broker to close it (closePosition's live
          // branch), not just mutate our own ledger - a paper settle() alone
          // would mark it closed here while the real IQ position stays open.
          if (pos.mode === 'live') this.closePosition(pos.id)
          else this.settle(pos.id, price, 'closed', -pos.amount)
          this.ctx.bus.emit('alert', {
            level: 'danger',
            message: `MARGIN CALL ${pos.asset}: stop-out at -100% margin`,
            ts: this.now(),
          })
          void ts
        }
      }
      return
    }
    if (pos.mode === 'live') {
      this.closePosition(pos.id)
    } else {
      const notional = pos.kind === 'cfd' && pos.leverage ? pos.amount * pos.leverage : pos.amount
      const pnl = ((price - pos.entryPrice) / pos.entryPrice) * notional * dir
      this.settle(pos.id, price, 'closed', pnl)
    }
    void ts
  }

  closePosition(id: string, opts: { force?: boolean } = {}): { ok: boolean; position?: Position; error?: string } {
    const pos = this.store.getPosition(id)
    if (!pos) return { ok: false, error: 'position not found' }
    if (pos.status !== 'open') return { ok: false, error: 'position already settled' }
    if (pos.mode === 'live') {
      // LIVE OPTIONS (binary/turbo/digital): request the sell from IQ, then
      // let the BROKER report the actual outcome - never settle locally from
      // a price guess. THE BUG this replaces: we used to fire /close_trade
      // fire-and-forget and IMMEDIATELY write history with a made-up pnl
      // (linear diff heuristic) - so the OS history recorded the trade as
      // closed (with the wrong P/L) seconds BEFORE IQ processed the early
      // sell and booked its own (different, partial) refund. That is exactly
      // "history closes before the actual close on IQ Option". Now: the sell
      // is awaited, nothing is written until /order_result reports IQ's own
      // figure (the 1s sweep keeps polling via the closingLive set - early
      // closes happen BEFORE settlesAt, so the expiry sweep alone would
      // never pick them up), and a rejected sell surfaces honestly.
      if (pos.kind !== 'cfd') {
        // Operator override for the "awaiting IQ confirmation" state (a
        // zombie the poll loop can't resolve because the sidecar never sees
        // the row): force = one fresh broker lookup, then either IQ's own
        // figure or an honestly-labeled $0 flat close. Never runs when the
        // broker already reported - a racing settle() keeps ITS figure.
        if (opts.force) return this.forceCloseLiveOption(pos)
        if (this.settlingLive.has(pos.id) || this.closingLive.has(pos.id)) {
          return { ok: false, error: 'close already requested - awaiting broker confirmation' }
        }
        if (!pos.liveOrderId) return { ok: false, error: 'live position has no broker order id - cannot close' }
        const modeStr = pos.kind === 'digital' ? 'digital-option' : 'turbo'
        void this.requestLiveClose(pos, modeStr)
        return { ok: true, position: this.store.getPosition(id) ?? undefined }
      }
      // LIVE CFD/spot: AUDIT FIX (Task 58, P1) - the old code fired
      // /close_trade fire-and-forget (`void this.postLive(...)`) and fell
      // through to settle the position LOCALLY at the feed price no matter
      // what the broker said. A rejected/timed-out close left the REAL IQ
      // margin position open while OS history recorded it closed - real
      // exposure invisible in the UI. Now: re-entrancy-guarded, awaited, and
      // the local settle happens ONLY after IQ accepts the close (see
      // requestLiveCfdClose); a rejected close leaves the position OPEN and
      // says so loudly. (Full /order_result parity for cfds still awaits
      // sidecar support - the exit is priced from the live feed after the
      // broker ACCEPTS, which is documented in the settle note.)
      if (pos.kind === 'cfd') {
        if (this.settlingLive.has(pos.id) || this.closingCfdLive.has(pos.id)) {
          return { ok: false, error: 'close already requested - awaiting broker confirmation' }
        }
        if (!pos.liveOrderId) return { ok: false, error: 'live position has no broker order id - cannot close' }
        this.closingCfdLive.add(pos.id)
        void this.requestLiveCfdClose(pos)
        return { ok: true, position: this.store.getPosition(id) ?? undefined }
      }
    }
    const price = this.market.getPrice(pos.asset)
    const dir = pos.side === 'call' ? 1 : -1
    if (pos.kind === 'binary' || pos.kind === 'turbo' || pos.kind === 'blitz') {
      // early close: settle at current diff (paper simplification)
      const diffPct = ((price - pos.entryPrice) / pos.entryPrice) * dir
      const pnl = diffPct >= 0 ? pos.amount * pos.payout * Math.min(1, diffPct * 200) : -pos.amount * Math.min(1, -diffPct * 200)
      this.settle(id, price, 'closed', pnl)
    } else if (pos.kind === 'digital') {
      const strike = pos.strike ?? pos.entryPrice
      const diffPct = ((price - strike) / strike) * dir
      const pnl = diffPct >= 0 ? pos.amount * pos.payout * Math.min(1, diffPct * 200) : -pos.amount * Math.min(1, -diffPct * 200)
      this.settle(id, price, 'closed', pnl)
    } else {
      // spot / cfd
      const notional = pos.kind === 'cfd' && pos.leverage ? pos.amount * pos.leverage : pos.amount
      const out = pos.kind === 'cfd' ? this.cfdFill(pos.asset, pos.side === 'call' ? 'put' : 'call', price) : price
      const pnl = ((out - pos.entryPrice) / pos.entryPrice) * notional * dir
      this.settle(id, out, 'closed', pnl)
    }
    return { ok: true, position: this.store.getPosition(id) ?? undefined }
  }

  /** Operator FORCE close for a live option (the "if I force close, it must
   * close" contract): one fresh /order_result lookup - if IQ's own closed row
   * is there, settle from IT (fully honest, identical to the poll path); if
   * the broker still reports nothing, record the position CLOSED FLAT ($0)
   * under the operator's explicit instruction - the one sanctioned bypass of
   * the "broker confirms first" contract, loudly labeled so the history row
   * gets reconciled against the IQ trades page. A racing poll that lands a
   * real broker figure first always wins (settle() is first-writer-wins via
   * the store's open-status check). */
  private forceCloseLiveOption(pos: Position): { ok: boolean; position?: Position; error?: string } {
    this.settlingLive.add(pos.id) // re-entry guard: in-flight expiry polls no-op once settled
    this.closingLive.delete(pos.id)
    void (async () => {
      try {
        const result = pos.liveOrderId ? await this.iqOrderResult(pos.liveOrderId, pos.kind) : null
        if (result && brokerSettleDecision(result) === 'settle-broker' && Number.isFinite(result.pnl)) {
          this.finishLiveExpiryFromBroker(pos, result.pnl as number, result.closePrice, result.closeTime)
          return
        }
        const fresh = this.store.getPosition(pos.id)
        if (!fresh || fresh.status !== 'open') return // a racing poll settled it with the broker's own figure
        this.ctx.bus.emit('alert', {
          level: 'danger',
          message: `FORCE-CLOSED ${pos.asset} ${pos.side.toUpperCase()} ${pos.kind} ${pos.liveOrderId} by operator without IQ confirmation - recorded $0 flat, reconcile this one against the IQ trades page.`,
          ts: this.now(),
        })
        this.settle(pos.id, pos.entryPrice, 'closed', 0, 'force-closed by operator - no IQ confirmation to record')
      } finally {
        this.settlingLive.delete(pos.id)
        this.closingLive.delete(pos.id)
        this.expiryAttempts.delete(pos.id)
      }
    })()
    return { ok: true, position: this.store.getPosition(pos.id) ?? undefined }
  }

  /** Ask IQ to early-sell a live option, then hand the position to the broker
   * confirmation loop. The sell itself is best-effort - every failure path
   * leaves the position OPEN and says so, because guessing here is exactly
   * what corrupted the history before. */
  private async requestLiveClose(pos: Position, modeStr: string): Promise<void> {
    // Task 58 (P2): the closingLive flag used to be set only AFTER the await
    // returned - a second closePosition() call inside the 30s round-trip
    // passed the guard, fired a SECOND /close_trade, and both completions
    // raced settleLiveExpiry. The guard now covers the whole round-trip.
    this.closingLive.add(pos.id)
    const res = await this.postLive('/close_trade', { mode: modeStr, order_id: Number(pos.liveOrderId) }, 30_000)
    if (res && (res.closed === false || res.ok === false)) {
      this.closingLive.delete(pos.id)
      const why = typeof res.error === 'string' ? res.error : 'broker did not accept the early close'
      this.ctx.bus.emit('alert', {
        level: 'warn',
        message: `Early close REJECTED by IQ for ${pos.asset} ${pos.liveOrderId}: ${why} - position stays open and settles at expiry`,
        ts: this.now(),
      })
      return
    }
    this.closingLive.add(pos.id)
    const known = res ? '' : ' (sidecar unreachable - will keep polling)'
    this.ctx.bus.emit('alert', {
      level: 'info',
      message: `Early close requested for ${pos.asset} ${pos.side.toUpperCase()} ${pos.kind} ${pos.liveOrderId}${known} - history records IQ's own result only, once the broker confirms`,
      ts: this.now(),
    })
    const fresh = this.store.getPosition(pos.id)
    if (fresh && fresh.status === 'open') {
      this.settlingLive.add(fresh.id)
      void this.settleLiveExpiry(fresh)
    }
  }

  /** AUDIT FIX (Task 58, P1): awaited live-CFD close - replaces the old
   * fire-and-forget POST + unconditional local settle. The position is only
   * settled (at the live feed price, documented approximation until
   * /order_result grows cfd support) after IQ ACCEPTS close_margin_position;
   * a rejected/failed close leaves the position open with a loud alert. */
  private async requestLiveCfdClose(pos: Position): Promise<void> {
    try {
      const res = await this.postLive('/close_trade', { mode: this.marginMode(pos.asset), order_id: Number(pos.liveOrderId) }, 30_000)
      // IQ books the close a moment later: take its own figure, also when it had already closed the trade itself (stop-loss) and so refused ours
      for (let i = 0; i < 3; i++) { if (await this.syncLiveCfd(pos)) return; if (!res || res.ok === false || res.closed === false) break; await new Promise((r) => setTimeout(r, 2000)) }
      if (!res || res.ok === false || res.closed === false) {
        const why = typeof res?.error === 'string' ? res.error : 'broker did not accept the cfd close'
        this.ctx.bus.emit('alert', {
          level: 'warn',
          message: `CFD close REJECTED by IQ for ${pos.asset} ${pos.liveOrderId}: ${why} - position stays OPEN with real exposure; check the IQ trades page and retry`,
          ts: this.now(),
        })
        return
      }
      const fresh = this.store.getPosition(pos.id)
      if (!fresh || fresh.status !== 'open') return // already settled elsewhere
      const price = this.market.getPrice(pos.asset)
      const dir = pos.side === 'call' ? 1 : -1
      const notional = pos.leverage ? pos.amount * pos.leverage : pos.amount
      const pnl = price && price > 0 ? ((price - pos.entryPrice) / pos.entryPrice) * notional * dir : 0
      this.settle(pos.id, price || pos.entryPrice, 'closed', pnl, 'closed on IQ - result estimated from the live price, IQ has not reported its own yet')
    } finally {
      this.closingCfdLive.delete(pos.id)
    }
  }

  private settle(id: string, exitPrice: number, status: 'won' | 'lost' | 'closed' | 'push', pnl: number, via = '', brokerTsClose?: number): void {
    const pos = this.store.settlePosition(id, exitPrice, status, pnl, brokerTsClose)
    if (!pos) return
    // single cleanup funnel: whichever loop was watching this position (expiry
    // polls, early-close polls, attempt counters) stops here
    this.settlingLive.delete(id)
    this.closingLive.delete(id)
    this.expiryAttempts.delete(id)
    if (pos.mode === 'paper') {
      // stake was deducted at open; balance gets stake + pnl back
      this.store.adjustBalance(pos.amount + pnl)
    } else {
      // live: IQ already booked the stake/result on the broker ledger -
      // never touch the paper balance; pull the REAL figure shortly after
      setTimeout(() => void this.syncLiveBalance(), 3000)
    }
    this.ctx.bus.emit('positionClosed', { position: pos })
    this.ctx.bus.emit('account', { account: this.account() })
    const priceTxt = Number(exitPrice.toPrecision(6)).toString()
    this.ctx.bus.emit('alert', {
      level: pnl >= 0 ? 'success' : 'danger',
      message: `${pos.asset} ${pos.side.toUpperCase()} ${pos.kind} settled @ ${priceTxt}${via ? ` (${via})` : ''}: ${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}`,
      ts: this.now(),
    })
  }

  /**
   * 1s sweep: settle open option positions (paper AND live) the moment their
   * expiry is due. Paper settles against the sim feed tick; LIVE settles
   * against the SIDECAR'S OWN EXPIRY QUOTE (see settleLiveExpiry) - never
   * against this kernel's cached active-asset tick. On IQ the broker's
   * authoritative balance arrives via syncLiveBalance() a few seconds later.
   */
  private settleDue(): void {
    const now = this.now()
    // EARLY-CLOSE polling: live options whose sell was requested close BEFORE
    // their expiry second, so the due-list below would never see them. Poll
    // everything in closingLive every sweep until the broker confirms.
    for (const id of [...this.closingLive]) {
      const pos = this.store.getPosition(id)
      if (!pos || pos.status !== 'open') {
        this.closingLive.delete(id)
        continue
      }
      if (this.settlingLive.has(id)) continue
      this.settlingLive.add(id)
      void this.settleLiveExpiry(pos)
    }
    if (this.liveReady && this.accountSource === 'iq') {
      for (const p of this.store.listPositions('open')) {
        if (p.kind !== 'cfd' || p.mode !== 'live' || !p.liveOrderId || this.closingCfdLive.has(p.id) || now - (this.cfdCheckedAt.get(p.id) ?? p.tsOpen) < 60) continue
        this.cfdCheckedAt.set(p.id, now)
        void this.syncLiveCfd(p).catch(() => false)
        break // one a second is plenty for the shared broker link
      }
    }
    const due = this.store
      .listPositions('open')
      .filter(
        (p) =>
          p.kind !== 'cfd' && // every option kind runs out at settlesAt; blitz was missing here, so a finished blitz stayed open for good
          p.settlesAt !== undefined &&
          now >= p.settlesAt
      )
    for (const pos of due) {
      // live positions only settle while on IQ with a warm sidecar session
      if (pos.mode === 'live') {
        if (!(this.liveReady && this.accountSource === 'iq')) {
          // session down: say so (throttled) instead of silently hanging the
          // position forever - it blocks bot maxOpen slots while unsettled
          if (now - this.lastLiveGateWarnTs > 60) {
            this.lastLiveGateWarnTs = now
            const msg = `${due.filter((p) => p.mode === 'live').length} live position(s) past expiry can't settle - IQ session is down. Reconnect in Settings; nothing is guessed while offline.`
            this.ctx.log('execution', msg)
            this.ctx.bus.emit('alert', { level: 'warn', message: msg, ts: now })
          }
          continue
        }
        if (this.settlingLive.has(pos.id)) continue
        this.settlingLive.add(pos.id)
        void this.settleLiveExpiry(pos)
        continue
      }
      // paper positions settle against the sim universe, which only ticks in
      // paper mode - a stale sim price is never a settlement price
      if (this.market.mode !== 'sim') continue
      const price = this.market.getPrice(pos.asset)
      // feed stalled for this asset - retry next sweep rather than settle wrong
      if (!price || price <= 0) continue
      this.settleExpiry(pos, price, '')
    }
  }

  /**
   * Expiry win/loss decision: binary/turbo against entry, digital against
   * strike, at-the-money refunds the stake. `via` names the price source in
   * the settlement alert ("iq expiry 1s quote" etc).
   */
  private settleExpiry(pos: Position, price: number, via: string): void {
    const strike = pos.kind === 'digital' ? (pos.strike ?? pos.entryPrice) : pos.entryPrice
    const draw = price === strike
    const won = pos.side === 'call' ? price > strike : price < strike
    const pnl = draw ? 0 : won ? pos.amount * pos.payout : -pos.amount
    // Task 58 (P2): a push (ATM refund) is NOT a win - it used to be recorded
    // 'won' with pnl 0, inflating every win-rate stat (store.stats, adaptive
    // buckets, bot records). It now carries its own neutral 'push' status;
    // the stake comes back either way, so the balance math is unchanged.
    this.settle(pos.id, price, draw ? 'push' : won ? 'won' : 'lost', pnl, via)
  }

  /**
   * LIVE options settle ONLY against IQ's OWN authoritative order result -
   * never a price quote we compute win/loss from ourselves. We ask the
   * sidecar's /order_result (which walks IQ's own portfolio/history
   * endpoints and matches our order id - see iqOrderResult()) whether the
   * broker has already closed this order out, and if so trust ITS pnl sign,
   * full stop.
   *
   * THE BUG (fake/guessed history): this used to fall back, once IQ hadn't
   * reported back yet, to a local price-quote ladder (own expiry candle ->
   * degraded stream quote -> kernel feed "last resort") that GUESSED a
   * win/loss from a price comparison and wrote that guess to history via
   * finishLiveExpiry. That guess could - and did - disagree with what IQ
   * itself later reported, so the trade history for REAL money trades was
   * sometimes simply wrong. There is now no such path for live trades: if
   * the broker hasn't confirmed closed (whether it explicitly says "open",
   * says "not found yet", or the sidecar call itself errors/times out), we
   * record NOTHING and just retry on the next sweep, indefinitely, until IQ
   * itself reports the real result. Paper trades are untouched - they have
   * no real broker to wait for and keep settling via settleExpiry's local
   * price computation, unchanged.
   */
  private async settleLiveExpiry(pos: Position): Promise<void> {
    const attempt = (this.expiryAttempts.get(pos.id) ?? 0) + 1
    this.expiryAttempts.set(pos.id, attempt)
    // SAFETY VALVE: a live position with no broker order id can NEVER be
    // confirmed by IQ (there is nothing to look up) - after ~5 minutes of
    // sweeps, close it FLAT (pnl 0, status 'closed') for bookkeeping with a
    // loud alert, so it stops blocking bot maxOpen slots. This records no
    // guess about the market - there is literally no broker record to guess
    // from; the alert tells the operator to reconcile against IQ by hand.
    if (!pos.liveOrderId || pos.liveOrderId === 'undefined') {
      if (attempt >= 300) {
        this.ctx.bus.emit('alert', {
          level: 'danger',
          message: `${pos.asset} ${pos.kind} ${pos.id} has NO broker order id - cannot be confirmed with IQ. Settled FLAT ($0) for bookkeeping after 5 min; reconcile manually against the IQ trades page.`,
          ts: this.now(),
        })
        this.settle(pos.id, pos.entryPrice, 'closed', 0, 'no broker order id - closed flat for bookkeeping')
        return
      }
      this.settlingLive.delete(pos.id)
      return
    }
    const result = await this.iqOrderResult(pos.liveOrderId, pos.kind)
    // THE BLACK-HOLE FIX: null = the HTTP call itself produced nothing
    // (timeout, sidecar busy/down, non-JSON). It used to collapse into the
    // same silent "keep waiting" path as a genuine broker not-closed-yet -
    // so a saturated sidecar (its serialized bus serving candles/prices
    // first) could stall a settlement forever with ZERO visibility. A
    // per-position failure streak now surfaces it.
    if (!result) {
      const streak = (this.lookupFailStreak.get(pos.id) ?? 0) + 1
      this.lookupFailStreak.set(pos.id, streak)
      if (streak === 3 || (streak > 3 && streak % 30 === 0)) {
        this.lastLiveError = `live ${pos.kind} ${pos.liveOrderId} on ${pos.asset}: broker lookup failing/timing out (${streak} consecutive unanswered polls - sidecar busy or down). Still holding, still no guesses.`
        this.ctx.log('execution', this.lastLiveError)
        this.ctx.bus.emit('alert', { level: 'warn', message: this.lastLiveError, ts: this.now() })
        // THE PRECISE-DIAGNOSIS UPGRADE: "sidecar busy or down" used to be
        // where the trail went cold - production sat on 90+ unanswered polls
        // with /health green and no sidecar log line at all (the payload
        // never ran - a hung holder had the settlement bus). The sidecar's
        // /health now discloses its own liveness bookkeeping (last
        // successful IQ response age, last attempt age, lock holds); log it
        // so the docker log shows WHY it is busy-or-down, not just THAT.
        const health = await this.getLive('/health')
        if (!health) {
          this.ctx.log('execution', `live ${pos.kind} ${pos.liveOrderId} on ${pos.asset}: sidecar /health unreachable - the sidecar process itself is not answering (keeper should respawn it within seconds)`)
        } else if (!health.session) {
          // THE STALE-IMAGE GUARD: a /health WITHOUT the session object
          // predates the liveness bookkeeping (8a660a9) - the container is
          // running OLD code no matter how many times the image was rebuilt.
          // Found in production: 570+ unanswered polls, /health green, zero
          // watchdog output, restarts=0 - because a named volume mounted over
          // /app is seeded from the image exactly ONCE (first up), so every
          // rebuild shipped new code to the image while the container went on
          // running the FIRST deploy's script from the volume.
          this.ctx.log(
            'execution',
            `live ${pos.kind} ${pos.liveOrderId} on ${pos.asset}: sidecar /health has no session bookkeeping - the iqos-sidecar container is running STALE code (old image, or a volume still shadowing /app). Rebuild the image and recreate the container; no watchdog exists in the code that is running.`,
          )
        } else {
          const s = (health.session ?? {}) as Record<string, unknown>
          const age = (v: unknown) => (typeof v === 'number' ? `${Math.round(v)}s ago` : 'never')
          const held = (v: unknown) => (typeof v === 'number' ? `held ${Math.round(v)}s` : 'free')
          this.ctx.log(
            'execution',
            `live ${pos.kind} ${pos.liveOrderId} on ${pos.asset}: sidecar self-report - ` +
              `connected=${String(health.connected)} ws_flag=${String(s.ws_flag)} ` +
              `last_iq_ok=${age(s.last_iq_ok_age_sec)} last_iq_attempt=${age(s.last_iq_attempt_age_sec)} ` +
              `portfolio_lock=${held(s.portfolio_lock_held_sec)} bus_lock=${held(s.bus_lock_held_sec)}` +
              (typeof s.last_iq_ok_age_sec === 'number' && s.last_iq_ok_age_sec > 120
                ? ' -> IQ session looks rotten; the sidecar watchdog will restart it and auto-resume the saved session'
                : ''),
          )
        }
      }
    } else {
      this.lookupFailStreak.delete(pos.id)
    }
    const decision = brokerSettleDecision(result)
    if (decision === 'settle-broker') {
      this.finishLiveExpiryFromBroker(pos, (result as BrokerLookupResult & { pnl: number }).pnl, result?.closePrice, result?.closeTime)
      return
    }
    if (decision === 'settle-flat-unverified') {
      // IQ's own history row EXISTS and says the trade closed, but its pnl
      // figure couldn't be parsed. Hanging forever on a row we can see is
      // worse than an honestly-labeled flat close: settle $0, keep the
      // operator in the loop, never guess the sign.
      this.ctx.bus.emit('alert', {
        level: 'danger',
        message: `${pos.asset} ${pos.kind} ${pos.liveOrderId}: IQ's history confirms the trade CLOSED but its pnl figure could not be parsed - settled FLAT ($0) for bookkeeping. Reconcile against the IQ trades page.`,
        ts: this.now(),
      })
      this.settle(pos.id, pos.entryPrice, 'closed', 0, 'broker confirmed closed - pnl figure unreadable, reconciled flat')
      return
    }
    // The lookup itself failed (sidecar says every get_positions()/
    // get_position_history_v2() call errored - typically an expired IQ
    // session) rather than IQ genuinely saying "not closed yet". This is
    // NOT the normal waiting path: surface it loudly and immediately
    // (every attempt, not just every 150th) so a broken session doesn't
    // masquerade as "position still open" for however long until someone
    // happens to check the logs. We still never guess a settlement from
    // it - only flag it more visibly than the normal wait below.
    if (result?.error) {
      this.lastLiveError = `live ${pos.kind} ${pos.liveOrderId ?? pos.id} on ${pos.asset}: broker lookup failing (${result.error}) - IQ confirmation cannot be fetched, position held open, not settled`
      if (attempt === 1 || attempt % 10 === 0) {
        this.ctx.log('execution', this.lastLiveError)
        this.ctx.bus.emit('alert', { level: 'warn', message: this.lastLiveError, ts: this.now() })
      }
    }
    // Broker explicitly open, not found yet, or the call errored/timed
    // out (result === null): in every case IQ has not confirmed a close,
    // so nothing gets written to history. Just wait and re-ask.
    // ~2-3 minutes past expected expiry with still no broker confirmation:
    // flag the position as stuck (visible to the UI/ops) rather than just a
    // log line buried in the console - still does not affect settlement.
    if (attempt === 150 || (attempt > 150 && attempt % 150 === 0)) {
      const waitedSec = this.now() - (pos.settlesAt ?? this.now())
      // past the 1h mark the warn escalates to danger with a concrete
      // instruction - an 11-hour zombie must never look like normal waiting
      const overdue = waitedSec > 3600
      this.lastLiveError = `live ${pos.kind} ${pos.liveOrderId ?? pos.id} on ${pos.asset} still awaiting IQ confirmation ${waitedSec}s past expected expiry - holding, no history recorded yet${overdue ? ' (over 1h - check the sidecar logs / run the /order_debug diagnostic, or force-close from Positions)' : ''}`
      this.ctx.log('execution', this.lastLiveError)
      // Surface it as a visible alert (not just a log line) the first time a
      // position crosses this threshold, so a stuck settlement is noticed
      // from the existing alerts panel instead of requiring a log dig.
      this.ctx.bus.emit('alert', { level: overdue ? 'danger' : 'warn', message: this.lastLiveError, ts: this.now() })
    }
    // unresolved - the next 1s sweep re-asks the broker. No local guess, no
    // timeout that forces a settlement: we wait as long as it takes for IQ
    // to report the real result.
    this.settlingLive.delete(pos.id)
  }

  /**
   * Settle directly from IQ's own reported pnl (see iqOrderResult) - no
   * price/strike comparison at all, because the broker already decided.
   * draw (pnl === 0, e.g. an at-the-money refund) stays 'won' with $0 pnl,
   * matching settleExpiry's existing draw convention.
   * closePrice/closeTime come from IQ's settled-trade row when available -
   * the Exit column used to show the ENTRY price here (we only had pnl),
   * which is one of the ways OS history looked different from IQ's own.
   */
  private finishLiveExpiryFromBroker(pos: Position, pnl: number, closePrice?: number, closeTime?: number): void {
    this.settlingLive.delete(pos.id)
    this.expiryAttempts.delete(pos.id)
    // Task 58 (P2): broker-reported pnl === 0 is a REFUND (push), not a win
    const status: 'won' | 'lost' | 'push' = pnl < 0 ? 'lost' : pnl === 0 ? 'push' : 'won'
    // AUDIT FIX (Task 58, P3): the broker close_quote used to be accepted on
    // `> 0` alone - a misparsed field wrote a nonsense Exit price. Options
    // settle within minutes of entry, so anything outside 2x/0.5x of the
    // entry is a parse error, not a price.
    const saneClose = !!closePrice && closePrice > 0 && closePrice <= pos.entryPrice * 2 && closePrice >= pos.entryPrice * 0.5
    const exit = saneClose ? (closePrice as number) : pos.entryPrice
    // broker close time is only taken when it sits in a sane window
    // (after open, no more than 5 min in the future) - a misparsed field
    // must never move history backwards
    const ts = closeTime && closeTime > pos.tsOpen && closeTime <= this.now() + 300 ? Math.floor(closeTime) : undefined
    this.settle(pos.id, exit, status, pnl, 'iq order result (broker-reported)', ts)
  }

  /**
   * Ask the sidecar whether IQ has closed this order out yet, and what it
   * paid - the actual "wait for iq to report back before deciding" check.
   * Returns null on a sidecar hiccup (caller falls back to the price ladder
   * for this sweep and just retries next tick); { found: false } means IQ
   * hasn't settled it yet either.
   */
  private async iqOrderResult(
    liveOrderId: string,
    kind: Position['kind'],
    margin: 'forex' | 'crypto' | 'cfd' = 'cfd'
  ): Promise<BrokerLookupResult | null> {
    const mode = kind === 'cfd' ? margin : kind === 'digital' ? 'digital' : kind === 'binary' ? 'binary' : kind === 'blitz' ? 'blitz' : 'turbo'
    // 30s budget: the sidecar walks get_positions() + paged history across
    // 2-3 instrument types per lookup (tens of seconds worst case on its
    // serialized bus). The old 10s budget aborted COMPLETE lookups into
    // silent nulls whenever the bus was busy - the exact "awaiting IQ
    // confirmation forever" symptom.
    const res = await this.postLive('/order_result', { order_id: liveOrderId, mode, max_wait_sec: 4 }, 30_000)
    // null here means the HTTP call itself failed/timed out (network to the
    // sidecar, not the broker) - the caller already treats that as "keep
    // waiting, no guess". `error` below is the OTHER failure mode: the
    // sidecar answered fine but every get_positions()/get_position_history_v2()
    // call it made to IQ itself failed (e.g. an expired IQ session) - also
    // not a genuine "not found yet", so it's threaded through distinctly
    // rather than collapsed into plain found:false.
    if (!res || res.ok === false) return null
    const found = res.found === true
    const status = typeof res.status === 'string' ? res.status : undefined
    const pnl = Number(res.pnl)
    const cp = Number(res.close_price)
    const ct = Number(res.close_time)
    const error = typeof res.error === 'string' ? res.error : undefined
    return {
      found,
      status,
      pnl: Number.isFinite(pnl) ? pnl : undefined,
      closePrice: Number.isFinite(cp) && cp > 0 ? cp : undefined,
      // IQ reports close_time in unix seconds (float); tolerate ms payloads
      closeTime: Number.isFinite(ct) && ct > 1e9 ? (ct > 1e12 ? ct / 1000 : ct) : undefined,
      // the sidecar sets this when it matched IQ's own CLOSED row but could
      // not extract a pnl number from it (see _row_outcome in the sidecar)
      pnlUnreadable: res.pnl_unreadable === true,
      error,
    }
  }

  /**
   * True-up a just-placed live option against the broker's own books
   * (portfolio v4 via the sidecar /positions): expiration_time is the REAL
   * minute-boundary expiry (our now+N*60 estimate can be ~30s off) and
   * openPrice is the quote IQ will actually settle against. Best-effort -
   * when the broker list lags or no instrument type matches, local values stand.
   */
  private async reconcileLiveMeta(posId: string, orderId: string, modeHint: string): Promise<void> {
    const types = modeHint.startsWith('digital')
      ? ['digital-option', 'turbo-option', 'binary-option']
      : modeHint.startsWith('blitz')
        ? ['blitz-option', 'turbo-option', 'binary-option']
        : modeHint === 'binary'
          ? ['binary-option', 'turbo-option']
          : ['turbo-option', 'binary-option', 'digital-option']
    for (const itype of types) {
      const res = await this.postLive('/positions', { instrument_type: itype }, 35_000)
      if (!res || !Array.isArray(res.positions)) continue
      const row = (res.positions as Record<string, unknown>[]).find((r) => r && String(r.id) === orderId)
      if (!row) continue
      const lower: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) lower[k.toLowerCase()] = v
      const num = (...keys: string[]): number | undefined => {
        for (const k of keys) {
          const v = Number(lower[k])
          if (Number.isFinite(v) && v > 0) return v
        }
        return undefined
      }
      const pos = this.store.getPosition(posId)
      if (!pos || pos.status !== 'open') return
      const patch: { settlesAt?: number; entryPrice?: number; strike?: number } = {}
      const exp = num('expiration_time', 'expired', 'expiration')
      if (exp && exp > pos.tsOpen && exp < pos.tsOpen + 2 * 3600) patch.settlesAt = Math.floor(exp)
      const open = num('openprice', 'open_price')
      // sanity band: a misparsed field must never poison the settlement math
      // (entryPrice <= 0 = kernel feed never ticked this asset -> the broker
      // figure is the only real number, take it unconditionally)
      if (open && (pos.entryPrice <= 0 || Math.abs(open / pos.entryPrice - 1) <= 0.2)) patch.entryPrice = open
      // digitals: IQ's ABSOLUTE strike is what the broker settles against -
      // ours is derived from our own feed tick at open and can sit a few
      // ticks away from it. Same 20% sanity band as the entry price.
      const strike = num('strike_value', 'strike')
      if (strike && pos.strike && Math.abs(strike / pos.strike - 1) <= 0.2) patch.strike = strike
      if (!Object.keys(patch).length) return
      this.store.updateLiveMeta(posId, patch)
      this.ctx.log(
        'execution',
        `live meta ${orderId} (${itype}): expiry ${patch.settlesAt ? new Date(patch.settlesAt * 1000).toISOString() : 'unchanged'}, open ${patch.entryPrice ?? 'unchanged'}`
      )
      return
    }
    this.ctx.log('execution', `live meta ${orderId}: broker position not found yet - local expiry/open kept`)
  }

  /**
   * Pull the broker's REAL balance from the sidecar into liveBalance and
   * broadcast it. Runs on a 10s cadence whenever a sidecar session is warm
   * (any account source), plus right after order placement and settlement
   * (delayed - IQ needs a moment to book results).
   */
  async syncLiveBalance(): Promise<void> {
    if (!this.liveReady || this.syncingBalance) return
    this.syncingBalance = true
    try {
      const bal = await this.getLive('/balance')
      if (bal && typeof bal.amount === 'number' && Number.isFinite(bal.amount)) {
        const prev = this.store.getAccount().liveBalance
        const mode = typeof bal.mode === 'string' ? bal.mode : 'PRACTICE'
        if (prev !== bal.amount || this.store.getAccount().balanceMode !== mode) {
          this.store.setLiveBalance(bal.amount, mode)
          this.ctx.bus.emit('account', { account: this.account() })
        }
      }
    } catch {
      // sidecar busy - the next tick retries
    } finally {
      this.syncingBalance = false
    }
  }

  // ---------- live account ops ----------

  async connectLive(url: string, email: string, password: string, balanceMode: string): Promise<{ ok: boolean; error?: string }> {
    this.pendingIqRestore = false
    const res = await this.market.connectLive(url, email, password, balanceMode)
    if (res.ok) {
      this.liveReady = true
      this.lastLiveError = ''
      const bal = await this.getLive('/balance')
      if (bal && typeof bal.amount === 'number') {
        this.store.setLiveBalance(bal.amount, typeof bal.mode === 'string' ? bal.mode : balanceMode)
        this.ctx.bus.emit('account', { account: this.account() })
      }
      // Session authenticated. The DATA FEED is governed by the account source:
      // only an operator already trading on IQ gets the live feed immediately.
      // A paper session is never hijacked by a login (feed stays sim).
      if (this.accountSource === 'iq') await this.market.adoptSidecarSession(url)
    } else {
      this.liveReady = false
      this.lastLiveError = res.error ?? 'connection failed'
    }
    return res
  }

  /**
   * Resume live trading after a kernel restart WITHOUT re-entering secrets:
   * adopt the sidecar's still-authenticated session, then re-sync balance.
   * Called automatically at boot by the kernel wiring when the sidecar holds
   * a live session; also safe to call manually.
   */
  async adoptLive(url?: string): Promise<{ ok: boolean; error?: string }> {
    const adopted = url ? await this.market.adoptSidecarSession(url) : await this.market.adoptSidecarSession()
    if (!adopted) return { ok: false, error: 'no connected sidecar session to adopt' }
    this.liveReady = true
    this.lastLiveError = ''
    // adopting a session means resuming IQ trading - make the source match
    this.accountSource = 'iq'
    this.store.setSource('iq')
    this.ensureIQActiveAsset()
    const bal = await this.getLive('/balance')
    if (bal && typeof bal.amount === 'number') {
      this.store.setLiveBalance(bal.amount, typeof bal.mode === 'string' ? bal.mode : 'PRACTICE')
      this.ctx.bus.emit('account', { account: this.account() })
    }
    return { ok: true }
  }

  /**
   * Boot-time source restore. The persisted account source decides what the OS
   * comes back as after a kernel respawn:
   *   paper -> sim feed, paper ledger. A warm sidecar session is left untouched
   *            (this is what keeps paper working after credentials were entered).
   *   iq     -> re-adopt the sidecar session (feed live + IQ ledger). The
   *            sidecar may still be spawning - retry before giving up, then
   *            fall back to paper honestly instead of faking a live session.
   */
  async restoreSource(): Promise<void> {
    const persisted = this.store.getSource()
    if (persisted !== 'iq') {
      this.ctx.log('execution', 'boot restore: PAPER source - sim feed (warm sidecar session left untouched)')
      return
    }
    // THE "KERNEL RESTARTED, NOW I MUST LOG IN AGAIN" BUG: this used to try 3 times over ~12 s and then PERSIST paper - but a sidecar that is busy or still resuming its
    // IQ session after a host-wide restart / rebuild takes 20-60 s to answer, so a healthy session was dropped for good. Now: patient retries (~2.5 min), the persisted source
    // stays IQ (so the next boot retries too), and a background loop re-adopts the session the moment the sidecar reports it connected.
    this.pendingIqRestore = true
    const waits = [3, 5, 8, 10, 15, 15, 15, 15, 15, 15, 15, 15]
    for (let attempt = 0; attempt < waits.length; attempt++) {
      if (!this.pendingIqRestore) return // the operator took over (switched source / connected by hand)
      const r = await this.adoptLive()
      if (r.ok) {
        this.pendingIqRestore = false
        this.ctx.log('execution', 'boot restore: IQ source - sidecar session adopted, feed live')
        return
      }
      await new Promise((res) => setTimeout(res, waits[attempt] * 1000))
    }
    if (!this.pendingIqRestore) return
    this.accountSource = 'paper' // runtime only - the persisted source stays IQ
    this.lastLiveError = 'IQ session not answering after the restart - showing PAPER for now and re-checking every 30 s; if it never comes back, log in again in Settings'
    this.ctx.bus.emit('alert', { level: 'warn', message: this.lastLiveError, ts: this.now() })
    this.ctx.bus.emit('account', { account: this.account() })
    this.scheduleRestoreRetry()
  }

  /** true from a boot that restored IQ until the session is adopted or the operator takes over */
  private pendingIqRestore = false
  private restoreTimer: ReturnType<typeof setTimeout> | null = null
  private scheduleRestoreRetry(): void {
    if (this.restoreTimer) clearTimeout(this.restoreTimer)
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = null
      if (!this.pendingIqRestore) return
      void this.adoptLive().then((r) => {
        if (r.ok) {
          this.pendingIqRestore = false
          this.ctx.log('execution', 'IQ session re-adopted after the restart')
          this.ctx.bus.emit('alert', { level: 'success', message: 'IQ session is back - resumed on the IQ account', ts: this.now() })
          this.ctx.bus.emit('account', { account: this.account() })
        } else this.scheduleRestoreRetry()
      }).catch(() => this.scheduleRestoreRetry())
    }, 30_000)
  }

  /**
   * Switch the OS between the paper ledger and the live IQ account.
   * 'iq' requires an authenticated sidecar session (adopts one if present)
   * and flips the data feed to IQ; balanceMode switches that SAME session
   * between PRACTICE / REAL.
   * 'paper' drops back to the sim feed + paper ledger (session kept warm
   * on the sidecar so switching back needs no re-auth).
   */
  async switchSource(source: 'paper' | 'iq', balanceMode = 'PRACTICE'): Promise<{ ok: boolean; account?: AccountState; error?: string }> {
    this.pendingIqRestore = false
    if (source === 'iq') {
      if (this.market.mode !== 'live') {
        const adopted = await this.market.adoptSidecarSession()
        if (!adopted) {
          this.lastLiveError = 'no authenticated iqair session - connect in Settings first'
          return { ok: false, error: this.lastLiveError }
        }
      }
      // the current chart asset may not exist on the IQ account (e.g. a sim
      // stock ticker) - move to a tradeable pair so the feed has data
      this.ensureIQActiveAsset()
      const mode = balanceMode === 'REAL' ? 'REAL' : 'PRACTICE'
      // change_balance() is a slow multi-round-trip (profile fetch + two
      // position-stream resubscribes) and the sidecar serializes it behind
      // its global lock - 20s aborted REAL switches mid-flight, which made
      // practice<->real look broken. Give it a real budget.
      const switched = await this.postLive('/balance_mode', { mode }, 60_000)
      if (switched && switched.ok === false) {
        return { ok: false, error: String(switched.error ?? 'sidecar rejected balance mode') }
      }
      this.liveReady = true
      this.lastLiveError = ''
      const bal = await this.getLive('/balance')
      if (bal && typeof bal.amount === 'number') {
        this.store.setLiveBalance(bal.amount, typeof bal.mode === 'string' ? bal.mode : mode)
      }
      this.accountSource = 'iq'
      this.store.setSource('iq')
      this.ctx.log('execution', `account source -> IQ (${mode}) - feed live`)
    } else {
      this.accountSource = 'paper'
      this.store.setSource('paper')
      // liveReady stays TRUE: the sidecar session is still warm, only the
      // feed + ledger fall back to paper. Switching back needs no re-auth.
      this.market.disconnectLive()
      this.ctx.log('execution', 'account source -> PAPER - sim feed (IQ session kept warm)')
    }
    const account = this.account()
    this.ctx.bus.emit('account', { account })
    return { ok: true, account }
  }

  disconnectLive(): void {
    this.pendingIqRestore = false
    this.liveReady = false
    this.accountSource = 'paper'
    this.store.setSource('paper')
    this.market.disconnectLive()
  }

  /** If the active chart asset is not tradeable on the connected IQ account,
   * move to the first available IQ pair (prefer liquid forex / crypto, OTC
   * variants cover weekends). No-op when the sidecar asset set is unknown. */
  private ensureIQActiveAsset(): void {
    const cur = this.market.activeAsset
    if (this.market.isIQAvailable(cur)) return
    const candidates = ['EURUSD', 'EURUSD-OTC', 'BTCUSD', 'BTCUSD-OTC', 'GBPUSD', 'GBPUSD-OTC']
    const known = (t: string) => this.market.assets.some((a) => a.ticker === t)
    const fallback =
      candidates.find((t) => t !== cur && known(t) && this.market.isIQAvailable(t)) ??
      this.market.assets.find((a) => a.ticker !== cur && this.market.isIQAvailable(a.ticker))?.ticker
    if (!fallback) return
    this.market.activeAsset = fallback
    this.market.refreshActiveLive()
    this.ctx.log('execution', `active asset -> ${fallback} (${cur} not tradeable on IQ)`)
    this.ctx.bus.emit('alert', {
      level: 'info',
      message: `Chart moved to ${fallback} - ${cur} is not available on this IQ account`,
      ts: this.now(),
    })
  }

  async livePositions(): Promise<unknown> {
    return this.postLive('/positions', {})
  }

  async liveHistory(instrumentType: string, limit: number): Promise<unknown> {
    return this.postLive('/history', { instrument_type: instrumentType, limit })
  }

  /**
   * Batch watch-list prices for IQ instruments: last 1m close per ticker
   * from the sidecar (capped at 40, sidecar caches 30s per ticker). The web
   * MarketWatch asks for the rows it is actually displaying.
   */
  async watchPrices(tickers: string[]): Promise<Record<string, number>> {
    if (!this.liveReady || !tickers.length) return {}
    try {
      const res = await fetch(`${this.liveUrl().replace(/\/$/, '')}/prices`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tickers: tickers.slice(0, 40) }),
        signal: AbortSignal.timeout(25000),
      })
      const data = (await res.json()) as { ok?: boolean; prices?: Record<string, unknown> }
      const out: Record<string, number> = {}
      for (const [t, p] of Object.entries(data.prices ?? {})) {
        const v = Number(p)
        if (Number.isFinite(v) && v > 0) out[t] = v
      }
      return out
    } catch {
      return {}
    }
  }

  private async postLive(path: string, body: unknown, timeoutMs = 20_000): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetch(`${this.liveUrl().replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // never let a hung sidecar call pin kernel fetches. Callers that hit
        // legitimately slow IQ round-trips (connect, balance-mode switch -
        // change_balance() chains multiple websocket messages) pass a
        // larger budget; the 20s default protects the hot paths.
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify(body),
      })
      return (await res.json()) as Record<string, unknown>
    } catch {
      return null
    }
  }

  /** GET variant - the sidecar serves read-only endpoints (e.g. /balance) on GET. */
  private async getLive(path: string): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetch(`${this.liveUrl().replace(/\/$/, '')}${path}`, { signal: AbortSignal.timeout(8000) })
      return (await res.json()) as Record<string, unknown>
    } catch {
      return null
    }
  }
}

let activeExecution: ExecutionService | null = null

export const executionPlugin: Plugin = {
  name: 'execution',
  start: async (ctx) => {
    const svc = new ExecutionService()
    activeExecution = svc
    ctx.provide('execution', svc)
    await svc.start(ctx)
  },
  stop: () => {
    try {
      activeExecution?.stop()
    } catch {
      // not started
    }
    activeExecution = null
  },
}
