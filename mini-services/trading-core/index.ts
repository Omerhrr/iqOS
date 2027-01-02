// IQAIR//OS - trading-core service
// Boots the kernel (store -> market-data -> analytics -> execution), then serves
// REST for every OS operation and socket.io for the real-time event feed.
// Port 3030. Path '/' is fixed for the Caddy gateway.

import './src/timerprobe'
import { emCone, emParams, emModeFromCode } from './src/analytics/expectedmove'
import { createServer, type IncomingMessage } from 'http'
import { createHash, timingSafeEqual } from 'crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Server } from 'socket.io'
import { loadSharedEnv } from './src/lib/envfile'
import { brokerClockInfo, setIqZoneHours } from './src/lib/brokerclock'

// Load the repo-root .env (the SAME file the Next.js app / Copilot reads)
// before anything below touches process.env - trading-core is a separate
// process with its own cwd, so Bun's automatic .env loading never saw this
// file on its own. Must run before the KERNEL_PORT/KERNEL_TOKEN reads below,
// and before any plugin that reads an LLM provider env var at call time.
loadSharedEnv()

import { Kernel } from './src/kernel'
import { storePlugin } from './src/plugins/store'
import { osModePlugin, ModeService, type OsMode } from './src/plugins/os-mode'
import { memoryGatePlugin } from './src/plugins/memory-gate'
import { marketDataPlugin, MarketDataService } from './src/plugins/market-data'
import { binanceFeedPlugin, getBinanceFeed, loadRecorded } from './src/plugins/binancefeed'
import { binanceHistory, parseBinanceName } from './src/plugins/binancehistory'
import { gexHistory, parseGexName } from './src/plugins/gexhistory'
import { binanceLeadPlugin, getLeadMonitor, leadReport } from './src/plugins/binancelead'
import { buildIqBars, IQ_TF_SEC } from './src/analytics/iqticks'
import { runBoard } from './src/plugins/binancereplayboard'
import { aggAt, binanceSymbolFor, TF_SEC } from './src/analytics/binancedata'
import { analyticsPlugin, AnalyticsService } from './src/plugins/analytics'
import { executionPlugin, ExecutionService, type RiskConfig } from './src/plugins/execution'
import { autopilotPlugin, AutopilotService, type BotConfig } from './src/plugins/autopilot'
import { labPlugin, StrategyLabService } from './src/plugins/lab'
import { screenerPlugin, ScreenerService } from './src/plugins/screener'
import { screener2Plugin, Screener2Service } from './src/plugins/screener2'
import { alertRulesPlugin, AlertRulesService, ALERT_METRICS } from './src/plugins/alert-rules'
import { sentinelPlugin, SentinelService, type SentinelConfig } from './src/plugins/sentinel'
import { watchdogPlugin, WatchdogService, type WatchdogConfig } from './src/plugins/watchdog'
import { adaptivePlugin, AdaptiveService, type AdaptiveConfig } from './src/plugins/adaptive'
import { otcGuardPlugin, OtcGuardService, type OtcDefenseReport } from './src/plugins/otcguard'
import { otcFootprintPlugin, OtcFootprintService } from './src/plugins/otcfootprint'
import { otcWatchPlugin, OtcWatchService } from './src/plugins/otcwatch'
import { ffTradesPlugin, FfTradesService } from './src/plugins/fftrades'
import { mfbSentimentPlugin, MfbSentimentService } from './src/plugins/mfbsentiment'
import { chartSignalsPlugin, ChartSignalsService } from './src/plugins/chartsignals'
import { leadLagScanPlugin, LeadLagScanService } from './src/plugins/leadlagscan'
import { leadLagBoardPlugin, LeadLagBoardService } from './src/plugins/leadlagboard'
import { cointegrationScanPlugin, CointegrationScanService } from './src/plugins/cointegrationscan'
import { volArbScanPlugin, VolArbScanService } from './src/plugins/volarbscan'
import { smcScanPlugin, SmcScanService } from './src/plugins/smcscan'
import { metaStrategyPlugin, MetaStrategyService } from './src/plugins/metastrategy'
import { aiTraderPlugin, AiTraderService } from './src/plugins/aitrader'
import { metaTraderPlugin, MetaTraderService } from './src/plugins/metatrader'
import { backtestNoiseArea } from './src/analytics/noisearea'
import { cfdTraderPlugin, CfdTraderService } from './src/plugins/cfdtrader'
import { BUILTIN_TV_SPECS } from './src/plugins/builtinTvSpecs'
import { readNextMove, combineNmPm } from './src/analytics/nextmove'
import { readEditor, reportEditor } from './src/analytics/editor'
import { readWeather } from './src/analytics/weather'
import { readDao, reportDao } from './src/analytics/dao'
import { readChess, reportChess } from './src/analytics/chess'
import { readHa, reportHaFilter } from './src/analytics/hapredict'
import { readPlan, reportPlan } from './src/analytics/tradingplan'
import { scanSetups, withConfirmation, excludeHeld } from './src/analytics/setupscan'
import { omniTraderPlugin, OmniTraderService } from './src/plugins/omnitrader'
import { brainTraderPlugin, BrainTraderService } from './src/plugins/braintrader'
import { META_CONDITION_SOURCES } from './src/analytics/metastrategy'
import { yesterdayPlugin, YesterdayService } from './src/plugins/yesterday'
import { nextCandlePlugin, NextCandleService } from './src/plugins/nextcandle'
import { adxHonestyPlugin, AdxHonestyService } from './src/plugins/adxhonesty'
import { tempoPlugin, TempoService } from './src/plugins/tempo'
import { accutePlugin, AccuteService } from './src/plugins/accute'
import { nextExpiryPlugin, NextExpiryService } from './src/plugins/nextexpiry'
import { reversalPlugin, ReversalService } from './src/plugins/reversal'
import { technicalPlugin, TechnicalService } from './src/plugins/technical'
import { weisWavePlugin, WeisWaveService, WW_TFS } from './src/plugins/weiswave'
import { mrcPredictPlugin, MrcPredictService } from './src/plugins/mrcpredict'
import { reversalEventsPlugin, ReversalEventsService } from './src/plugins/reversalevents'
import { explainerPlugin, ExplainerService } from './src/plugins/explainer'
import { regimeScanPlugin, RegimeScanService } from './src/plugins/regimescan'
import { scriptPanelPlugin, ScriptPanelService } from './src/plugins/scriptpanel'
import { mslCustomPlugin, MslCustomService, builtinIndicatorSources } from './src/plugins/mslcustom'
import { moodPlugin, MoodService } from './src/plugins/mood'
import { BUILTIN_CHART_SOURCES, ENGINE_CHART_NOTE } from './src/analytics/builtincharts'
import { computeMslIndicator, computeMslChartType, readMslIndicatorMeta } from './src/analytics/mslindicator'
import { pvScanPlugin, PvScanService } from './src/plugins/pvscan'
import { rangeMapPlugin, RangeMapService } from './src/plugins/rangemap'
import { fuzzLabPlugin, FuzzLabService } from './src/plugins/fuzzlab'
import { copyTradePlugin, CopyTradeService } from './src/plugins/copytrade'
import { combineRegimeScripts } from './src/analytics/fuzzlab-regime-combine'
import { strategyToMsl } from './src/strategies/tomsl'
import { pairsNeeded } from './src/analytics/pairlink'
import { insideHours, tradingHours } from './src/analytics/tradinghours'
import { resolveReplaySource, runNativeReplay, settleExact, type ReplaySource } from './src/analytics/replaysource'
import { labPrepare } from './src/analytics/fuzzlab-lab'
import { smtScanPlugin, SmtScanService } from './src/plugins/smtscan'
import { otcWatchPlugin, OtcWatchService } from './src/plugins/otcwatch'
import { dayLevels } from './src/analytics/daylevels'
import { buildSnrMap, buildFibMap, buildZoneMap, buildTrendMap, lineAt } from './src/analytics/fastlevels'
import { signalPlugin, SignalService } from './src/plugins/signal'
import {
  computeTickSmc, computeTickOracle, computeTickTechnical, computeTickFootprint, medianTickGapMs,
} from './src/analytics/tickdesk'
import { gridSearch, walkForward, sweepAssets, type Objective } from './src/strategies/optimize'
import { runHeavy, BusyError, heavyStats } from './src/lib/heavy'
import { BudgetError } from './src/lib/budget'
import { backtest } from './src/strategies/backtest'
import { readBuiltinStrategySource, saveBuiltinStrategySource } from './src/strategies/sourceedit'
import { readBuiltinMetaSourceCode, saveBuiltinMetaSourceCode } from './src/strategies/metasourceedit'
import type { BacktestOptions } from './src/strategies/backtest'
import { leadersFor, LEADLAG_GROUPS, fitLeadLag, projectLeadLagSignal, LEADLAG_MIN_ABS_CORRELATION, LEADLAG_MIN_TRIGGER_Z, type LeadLagFit, type LeadLagSignal } from './src/analytics/leadlag'
import { distillChartSignals, DISTILL_DEFAULT_WINDOW } from './src/analytics/chartsignalsdistill'
import { fitCointegration, COINTEGRATION_WINDOW, COINTEGRATION_MIN_R2, COINTEGRATION_MIN_TSTAT, COINTEGRATION_MAX_HALFLIFE } from './src/analytics/cointegration'
import { computeVolArb, VOLARB_DEFAULT_WINDOW } from './src/analytics/volarb'
import { findTriangles, fitTriangulation, legsForCross, orientCandles, TRIANGULATION_WINDOW, TRIANGULATION_Z_ENTRY, type TriangleCandidate } from './src/analytics/triangulation'
import { fitAdxPatternBias, PATTERN_BIAS_LOOKBACK, higherTimeframe } from './src/analytics/adxpatternbias'
import { fitShockPressure } from './src/analytics/shockpressure'
import { normalizeSpec, type CustomSpec } from './src/strategies/custom'
import { CANDLE_PATTERN_NAMES } from './src/analytics/patterns'
import { SIGNAL_FUNCS } from './src/strategies/signalscript'
import { MINABLE_ENGINES, ENGINE_LABEL, type ChartEngineId, engineVoteSingle, otcFootprintVote, tickVote, type OtcFpRead } from './src/analytics/chartsignals'
import { combineRenkoFootprint, type RenkoFootprintFit } from './src/analytics/renkofootprint'
import { volumeVote, combineVolumeFootprint } from './src/analytics/volumefootprint'
import { combineTickVolume } from './src/analytics/tickvolume'
import { vskMonteCarlo } from './src/analytics/vsk'
import { tskMonteCarlo } from './src/analytics/tsk'
import { ALL_TIMEFRAMES, TIMEFRAME_SECONDS, type Candle, type Timeframe, type Position } from './src/types'
import { readStory, readRoc, readWindowStory, readStructure, readFormingStory } from './src/analytics/candlestory'
import { storyRenko, storyKagi, storyEffort, storyHeikin, storyTickBars, storyTicks, storyBaseline, storyFootprint, CHART_STORY_TYPES } from './src/analytics/charttypestory'
import { studyStories } from './src/analytics/storystudy'
import { readMtf } from './src/analytics/mtfstory'
import { readCauseEffect, combineCeMtf } from './src/analytics/causeeffect'
import { readPmm, reportPmm } from './src/analytics/pmm'
import { readFinderAsset, type FinderResult, type FinderFrame } from './src/analytics/finder'
const pmGlobalCache = new Map<string, { ts: number; data: { rows: Array<Record<string, unknown>> } & Record<string, unknown> }>()
import { searchInstruments, universeStats, getInstrument } from './src/universe'
import { listRegistry, computeIndicator, registrySize, getIndicatorDef, listBuiltinDefs } from './src/analytics/registry'
import { detectChartPatterns } from './src/analytics/chart-patterns'
import { computeVolumeProfile, computeCandleDelta, computeCumulativeDelta } from './src/analytics/orderflow'
import { findSmartBlends } from './src/analytics/candlemath'
import { renkoBricks } from './src/analytics/renko'
import { pointFigure } from './src/analytics/pointfigure'
import { rangeBars } from './src/analytics/rangebars'
import { volumeBars } from './src/analytics/volumebars'
import { computeFootprint } from './src/analytics/footprint'
import { computeTpo } from './src/analytics/tpo'
import { tickBars } from './src/analytics/tickbars'
import { detectTickPatterns } from './src/analytics/tickpatterns'
import { chartPropertyRegistryForVocab } from './src/analytics/chartpropertyregistry'
import { setMslAiChat, setMslAiEnabled, aiAnalyze, aiVet, mslAiAvailable } from './src/analytics/mslai'
import { chatComplete, providerStatus as llmProviderStatus } from './src/lib/llm'
import { wilsonLowerBound as aiWilson } from './src/analytics/mslai-stats'
import { setBacktestTickFeed, setBacktestFastFeed, getBacktestTickCoverage, backtestMslScript, backtestMslScriptWalkForward, backtestMslScriptCrossAsset, replayMslScript, backtestMslManaged, type MslTick } from './src/analytics/mslbacktest'
import { cleanTimeFilter } from './src/strategies/timeslice'
import { cleanRegimeSlice, regimeMask } from './src/strategies/regimeslice'
import { hvSeries, ivFromPayout, realizedUpProb } from './src/analytics/ivhv'
import { buildCalibrationReport, type CalibrationStoreSlice } from './src/analytics/calibration'
import { computeStepStats, computeIntervalStats } from './src/analytics/randomness'
import { loadOtcHarvest } from './src/analytics/otcHarvest'
import { estimateTwinParams, generateOtcTwin } from './src/analytics/otcTwin'
import { tfSeconds } from './src/analytics/synthfeed'
import { computeOutcomeMemory } from './src/analytics/outcomememory'
import { computePulseBars } from './src/analytics/pulsebars'
import { agentRequest, agentLocks, ownerRequest } from './src/lib/agentguard'
import { ARCHIVE_CAPS } from './src/plugins/market-data'
import { JOB_PATHS, createJob, finishJob, getJob, jobSnapshot, enterJob, runningJobs, cancelJob, listJobs, type JobRecord } from './src/lib/jobs'
import { computeExpirySurface } from './src/analytics/expirysurface'
import { EXPIRY_ORACLE_MIN_CANDLES } from './src/analytics/nextexpiry'
import { listExtraOtc, setExtraOtc, setOtcMarks, getOtcMark, nameLooksOtc, assetIsOtc } from './src/lib/otc'

// LAB FEEDS: scripts that read ticks (tick.* / story.pm / story.of("ticks")) get the asset's archived ticks; scripts that read the fast chart (snr./fibs./zone./trend.) get its 5s candles. Both are
// shown to each evaluated bar only up to that bar's close (analytics/mslbacktest.ts). Always reset first so a feed can never leak from one request into the next.
const LAB_TICK_RE = /\btick\s*\.|story\s*\.\s*pm|story\s*\.\s*of\s*\(\s*["']ticks["']/
// the bid / ask reads (analytics/quotes.ts): only recorded quotes can answer them
const LAB_QUOTE_RE = /\btick\s*\.\s*(?:quotesOk|bid|ask|mid|spread\w*|pos|askPrints|bidPrints|midPrints|aggression|buyerBlinks|sellerBlinks|blink|bought\w*|sold\w*|offersPulled\w*|bidsPulled\w*|chase)\s*\(/
const LAB_FAST_RE = /\b(snr|fibs|zone|trend)\s*\./
// reads that need things only the main thread has (the indicator-library resolver, chart-type / drawing resolvers): never offload these to the worker
const LAB_MAIN_THREAD_RE = /\bind\s*\.\s*(?:builtin|mood|moodFx|chart|drawing|drawn)\b|\bchart\s*\.\s*[a-z]|\bdraw\s*\.\s*[a-z]|\bshape\s*\./
const LIB_IDS = new Set(listBuiltinDefs().map((d) => d.id))
/** true when the script needs the main thread; ind.builtin("<id>") of the built-in library does not (the worker has the library), a saved Studio indicator does */
const labNeedsMain = (script: string): boolean => LAB_MAIN_THREAD_RE.test(script.replace(/\bind\s*\.\s*builtin\s*\(\s*["']([\w+.-]+)["']/g, (m, id: string) => (LIB_IDS.has(id) ? '(' : m)))
const labCache = new Map<string, { at: number; ticks: { ts: number; price: number }[]; fast: Candle[] }>()
function labFeedsFor(asset: string, script: string): { ticks?: { ts: number; price: number }[]; fast?: Record<string, Candle[]> } {
  const wantT = LAB_TICK_RE.test(script), wantF = LAB_FAST_RE.test(script)
  if (!wantT && !wantF) return {}
  const k = `${asset}|${wantT}|${wantF}`, hit = labCache.get(k)
  if (hit && Date.now() - hit.at < 60_000) return { ...(wantT ? { ticks: hit.ticks } : {}), ...(wantF ? { fast: { '5s': hit.fast } } : {}) }
  let ticks: { ts: number; price: number }[] = [], fast: Candle[] = []
  if (wantT) { try { ticks = kernel.context().use<{ getTicksArchive: (a: string, l: number) => { ts: number; price: number }[] }>('storeRaw').getTicksArchive(asset, 200_000) } catch { ticks = [] } }
  if (wantF) { try { fast = (kernel.context().use<MarketDataService>('market').getCandlesDeep(asset, '5s' as Timeframe, 20_000, true) ?? []).filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v))) } catch { fast = [] } }
  labCache.set(k, { at: Date.now(), ticks, fast })
  if (labCache.size > 24) labCache.delete(labCache.keys().next().value as string)
  return { ...(wantT ? { ticks } : {}), ...(wantF ? { fast: { '5s': fast } } : {}) }
}
function setLabFeeds(asset: string, script: string): boolean {
  setBacktestTickFeed(null); setBacktestFastFeed(null)
  const f = labFeedsFor(asset, script)
  if (f.ticks) setBacktestTickFeed(f.ticks)
  if (f.fast && f.fast['5s'].length) setBacktestFastFeed(f.fast)
  // every backtester is synchronous, so clearing on the next macrotask releases the feed right after the call and nothing can leak into another request
  setTimeout(clearLabFeeds, 0)
  return !!f.ticks
}
function clearLabFeeds(): void { setBacktestTickFeed(null); setBacktestFastFeed(null) }

setMslAiChat(async (messages, o) => (await chatComplete({ messages, maxTokens: o?.maxTokens, temperature: o?.temperature, timeoutMs: o?.timeoutMs })).content)
setMslAiEnabled(true)

// Defaults to 3030 for local/Windows dev; the Docker deployment overrides
// this to an unusual, hard-to-collide-with port via the KERNEL_PORT env var.
const PORT = Number(process.env.KERNEL_PORT ?? 3030)

// ---------- P0 security baseline (token auth + rate limit + audit) ----------
// KERNEL_TOKEN: when set, every REST route (except /health liveness and the
// /socket.io feed transport) requires the token via the x-kernel-token
// header, an "Authorization: Bearer <token>" header, or a ?token= query
// param. Comparison is timing-safe (sha256 digests). Unset = open, which is
// the local/dev posture; the Docker deployment sets the token on BOTH the
// kernel and web containers (web injects it server-side - the browser never
// sees it). The remaining P0 tail (web auth / Telegram / backups) is tracked
// in deploy/README.md.
// ---- event-loop lag monitor -------------------------------------------------
// The kernel is a single thread: any long synchronous job (a market-wide scan, a big
// backtest, a JSON dump) freezes socket.io, /health and every HTTP route for its
// duration, which the browser shows as "kernel reconnecting...". This samples the
// loop every 250ms, keeps the worst stall of the last 60s for /health, and logs a
// warning (at most one per 30s) when a stall passes 750ms so the cause can be matched
// to whatever else the log shows at that moment.
const LAG_SAMPLE_MS = 250
// a plain request that has not answered after this long gets a clean 504 (below Cloudflare's ~100 s 524); heavy routes use ?job=1 instead
const HTTP_WATCHDOG_MS = Math.max(20_000, Number(process.env.HTTP_WATCHDOG_MS) || 85_000)
const lagWindow: { at: number; lag: number }[] = []
let lagLastWarn = 0
let lagPrev = Date.now()
// requests currently being served: when the loop stalls, the log names them, so a 4-minute freeze is attributable to a route instead of a mystery
const inflightReqs = new Map<number, { path: string; start: number }>()
let reqSeq = 0
setInterval(() => {
  const now = Date.now()
  const lag = Math.max(0, now - lagPrev - LAG_SAMPLE_MS)
  lagPrev = now
  ;(globalThis as { __kernelLagMs?: number }).__kernelLagMs = lag
  lagWindow.push({ at: now, lag })
  while (lagWindow.length && now - lagWindow[0].at > 60_000) lagWindow.shift()
  if (lag > 750 && now - lagLastWarn > 30_000) {
    lagLastWarn = now
    const running = [...inflightReqs.values()].map((r) => `${r.path} (${now - r.start}ms)`).slice(0, 6).join(', ')
    console.warn(`[lag] event loop stalled ${lag}ms - something ran synchronously for that long (busy scan/backtest?)${running ? ` | requests in flight: ${running}` : ' | no request in flight (a background scan or timer)'}`)
  }
}, LAG_SAMPLE_MS).unref?.()
function lagStats(): { maxMs: number; p95Ms: number; samples: number } {
  const v = lagWindow.map((x) => x.lag).sort((a, b) => a - b)
  return { maxMs: v.length ? v[v.length - 1] : 0, p95Ms: v.length ? v[Math.floor(v.length * 0.95)] : 0, samples: v.length }
}

const KERNEL_TOKEN = (process.env.KERNEL_TOKEN ?? '').trim()
// the whole web UI reaches the kernel from ONE address (the web container), so every open panel's polling shares this bucket; override with RATE_CAPACITY / RATE_REFILL_PER_SEC
const RATE_CAPACITY = Math.max(60, Number(process.env.RATE_CAPACITY) || 600) // burst bucket per client IP
const RATE_REFILL_PER_SEC = Math.max(1, Number(process.env.RATE_REFILL_PER_SEC) || 10) // sustained ~600 req/min per IP
const RATE_MAX_IPS = 1000 // bound the bucket map under address churn
const buckets = new Map<string, { tokens: number; ts: number }>()

function rateLimit(ip: string): { ok: boolean; retryAfter: number } {
  const now = Date.now()
  const b = buckets.get(ip) ?? { tokens: RATE_CAPACITY, ts: now }
  b.tokens = Math.min(RATE_CAPACITY, b.tokens + ((now - b.ts) / 1000) * RATE_REFILL_PER_SEC)
  b.ts = now
  if (b.tokens < 1) {
    buckets.set(ip, b)
    return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - b.tokens) / RATE_REFILL_PER_SEC)) }
  }
  b.tokens -= 1
  buckets.set(ip, b)
  if (buckets.size > RATE_MAX_IPS) {
    for (const [k, v] of buckets) if (v.ts < now - 600_000) buckets.delete(k)
    while (buckets.size > RATE_MAX_IPS) {
      const oldest = [...buckets.entries()].sort((a, c) => a[1].ts - c[1].ts)[0]
      buckets.delete(oldest[0])
    }
  }
  return { ok: true, retryAfter: 0 }
}

function tokenOk(req: IncomingMessage, url: URL): boolean {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))
  const given =
    String(req.headers['x-kernel-token'] ?? '').trim() ||
    (bearer ? bearer[1].trim() : '') ||
    (url.searchParams.get('token') ?? '').trim()
  if (!given) return false
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(KERNEL_TOKEN).digest()
  return timingSafeEqual(a, b)
}

// Append-only audit trail: every state-changing (POST) call plus every 401 /
// 429 rejection lands in data/audit.jsonl. Query strings are stripped (the
// ?token= fallback must never be logged) and bodies are NEVER written (the
// live-mode login route's body carries broker credentials).
const AUDIT_PATH = join(process.cwd(), 'data', 'audit.jsonl')
function auditLine(row: Record<string, unknown>): void {
  try {
    mkdirSync(join(process.cwd(), 'data'), { recursive: true })
    appendFileSync(AUDIT_PATH, JSON.stringify(row) + '\n')
  } catch {
    /* audit is best-effort - it must never break the request path */
  }
}

/** Wilson 95% score interval on a proportion, in percent. Same math the lab
 * uses for its SignalStat CI, kept local so the research route doesn't reach
 * into the lab plugin's internals. */
function wilsonPct(wins: number, total: number, z = 1.96): [number, number] {
  if (total <= 0) return [0, 100]
  const p = wins / total
  const denom = 1 + (z * z) / total
  const center = p + (z * z) / (2 * total)
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))
  return [Math.max(0, ((center - margin) / denom) * 100), Math.min(100, ((center + margin) / denom) * 100)]
}

// Process-level safety net. There are ~12 background setInterval callbacks
// across the plugins (market-data tick/poll, execution settle/balance-sync,
// autopilot, lab, screener/screener2, leadlagscan, chartsignals, os-mode's
// autotrader tick, otcfootprint) that run OUTSIDE any HTTP request's try/
// catch. Before this handler existed, a single throw inside any one of
// them (a bad candle, a divide-by-zero, a null asset lookup - anything) was
// an UNCAUGHT EXCEPTION with no process.on handler anywhere in the
// codebase, which is a hard crash for the whole Bun process under Node/Bun
// default behavior. docker-compose's `restart: unless-stopped` + healthcheck
// then silently resurrects the container a few seconds later - which from
// the client's side looks exactly like "intermittent 500s" (really
// connection-refused/502 during the restart window), not a clean error.
// This handler converts that into "log it and keep serving" instead of
// "take the whole server down every time one background tick misbehaves."
process.on('uncaughtException', (err) => {
  console.error('[trading-core] uncaughtException (process kept alive):', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[trading-core] unhandledRejection (process kept alive):', reason)
})

const kernel = new Kernel()
kernel.register(storePlugin)
kernel.register(osModePlugin)
kernel.register(memoryGatePlugin)
kernel.register(marketDataPlugin)
kernel.register(binanceFeedPlugin)
kernel.register(binanceLeadPlugin)
kernel.register(analyticsPlugin)
kernel.register(executionPlugin)
kernel.register(labPlugin)
kernel.register(autopilotPlugin)
kernel.register(screenerPlugin)
kernel.register(screener2Plugin)
kernel.register(alertRulesPlugin)
kernel.register(sentinelPlugin)
kernel.register(watchdogPlugin)
kernel.register(adaptivePlugin)
kernel.register(otcGuardPlugin)
kernel.register(otcFootprintPlugin)
// OTC anchor clock: the plugin existed but was never registered (the otc.* MSL readers and the execution jump gate were silently dead). Registering it lights up:
// the per-pair generator fingerprint, the learned daily re-anchor schedule (+ the measured research prior), `otc.*` in MSL, and execution.ts's jump gate.
kernel.register(otcWatchPlugin)
// Forex Factory public Trades feed (1 request/min, log-only watch): ff.* in MSL, GET /ff_trades, GET /ff_eval. Off with FF_TRADES=off.
kernel.register(ffTradesPlugin)
// Myfxbook Community Outlook (public page, ~1 request / 75 s): mfb.* in MSL, GET /mfb_outlook. Off with MFB_OUTLOOK=off.
kernel.register(mfbSentimentPlugin)
kernel.register(chartSignalsPlugin)
kernel.register(leadLagScanPlugin)
kernel.register(leadLagBoardPlugin)
kernel.register(cointegrationScanPlugin)
kernel.register(volArbScanPlugin)
kernel.register(smcScanPlugin)
kernel.register(metaStrategyPlugin)
kernel.register(aiTraderPlugin)
kernel.register(yesterdayPlugin)
kernel.register(nextCandlePlugin)
kernel.register(tempoPlugin)
kernel.register(adxHonestyPlugin)
kernel.register(accutePlugin)
kernel.register(metaTraderPlugin)
kernel.register(cfdTraderPlugin)
kernel.register(omniTraderPlugin)
kernel.register(brainTraderPlugin)
// PRECISION FIX: these three plugins (and the panels/client.ts wrappers
// that call them) existed in the repo but were never registered with the
// kernel, so every one of /next_expiry, /reversal, /technical (and their
// Global siblings) 404'd and the frontend panels built against exports
// that didn't exist yet either - caught when a production `bun run build`
// finally exercised that half-wired code path. Wiring both ends now.
kernel.register(nextExpiryPlugin)
kernel.register(reversalPlugin)
kernel.register(technicalPlugin)
kernel.register(weisWavePlugin)
kernel.register(mrcPredictPlugin)
kernel.register(reversalEventsPlugin)
kernel.register(explainerPlugin)
kernel.register(regimeScanPlugin)
kernel.register(scriptPanelPlugin)
kernel.register(mslCustomPlugin)
kernel.register(moodPlugin) // IQ Option traders mood recorder + ind.mood() in MSL
kernel.register(pvScanPlugin)
kernel.register(rangeMapPlugin)
kernel.register(fuzzLabPlugin)
kernel.register(copyTradePlugin) // copy trading: repeat every live order on the activated follower accounts
kernel.register(smtScanPlugin)
kernel.register(otcWatchPlugin)
kernel.register(signalPlugin)

// ---------- Full-universe scanners for Distill / Cointegration / Vol Arb ----------
// These three started as single-asset-only panels (read whatever's on the
// chart right now). That's fine for "what does this read say about THIS
// pair" but it's not what Chart Signals or Lead-Lag do - those scan the
// WHOLE tracked universe every poll so the panel is a list of candidates,
// not a single number. Lighter-weight than leadlagscan.ts/chartsignals.ts
// on purpose: no outcome tracking, no bar-close-triggered rescans, no
// persistence - just a plain per-tf cache so a panel polling every ~10-15s
// doesn't force a full rescan on every request. If these earn an honesty
// loop later, promote them into real plugins the way lead-lag was.
const SCAN_CACHE_MS = 15_000

interface DistillScanRow {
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
const distillScanCache = new Map<Timeframe, { ts: number; rows: DistillScanRow[] }>()

function scanDistill(market: MarketDataService, tfv: Timeframe): DistillScanRow[] {
  const cached = distillScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  const rows: DistillScanRow[] = []
  for (const a of market.assets) {
    if (!a.open) continue
    try {
      const candles = market.getCandlesDeep(a.ticker, tfv, 1500, true)
      if (candles.length < DISTILL_DEFAULT_WINDOW + 10) continue
      const out = distillChartSignals(candles, { otc: !!a.otc })
      if (!out) continue
      rows.push({
        asset: a.ticker,
        name: a.name,
        category: a.category,
        otc: !!a.otc,
        open: a.open,
        price: candles[candles.length - 1]?.close ?? 0,
        filtered: out.filtered,
        z: out.z,
        rawScore: out.rawScore,
        tStat: out.tStat,
        direction: Math.abs(out.filtered) >= 1e-9 ? (out.filtered > 0 ? 'call' : 'put') : null,
      })
    } catch {
      /* one bad asset never breaks the scan */
    }
  }
  rows.sort((x, y) => Math.abs(y.filtered) - Math.abs(x.filtered))
  distillScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

// scanCointegration/scanVolArb (bare cached module functions) replaced by
// CointegrationScanService/VolArbScanService (src/plugins/cointegrationscan.ts,
// src/plugins/volarbscan.ts) - same fit logic, now with real outcome
// tracking (data/cointegration_outcomes.json, data/volarb_outcomes.json)
// and a self-driving background rescan, same honesty-loop treatment
// chart-signals/lead-lag already had (task: next-candle-oracle real-edge
// audit, 2026-11-02). See /cointegration_scan, /volarb_scan,
// /cointegration_stats, /volarb_stats below.

interface TriangulationScanRow {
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
  /** |z| clears TRIANGULATION_Z_ENTRY - this is the basis divergence actually
   * being unusual against its own recent history, not just nonzero (the
   * basis is essentially never exactly 0 bar-to-bar). */
  qualifies: boolean
  /** How many consecutive closed bars (counting this one) the SAME direction
   * has qualified, walked backward by re-fitting on shrinking windows - same
   * idea as analytics/edge.ts's evalWithEdge ageBars, computed locally here
   * since this scan isn't bar-by-bar strategy evaluation. 1 = this bar is
   * the fresh cross; 0 when not currently qualifying. Capped at
   * TRIANGULATION_MAX_AGE_BARS+1 ("held 20+ bars" tells the same story as
   * "held 40 bars" and every extra step costs a full re-fit. Lets the panel
   * tell a just-crossed divergence apart from one that's been sitting there
   * a while (a real, persistent basis drift on this mirrored feed, not a
   * stuck reading). */
  ageBars: number
}
const triangulationScanCache = new Map<Timeframe, { ts: number; rows: TriangulationScanRow[] }>()
// triangle roster only depends on which FX tickers exist, not on price - safe
// to compute once and reuse across every scan/tf
let triangleCandidates: TriangleCandidate[] | null = null
const TRIANGULATION_MAX_AGE_BARS = 20

function scanTriangulation(market: MarketDataService, tfv: Timeframe): TriangulationScanRow[] {
  const cached = triangulationScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  if (!triangleCandidates) {
    triangleCandidates = findTriangles(market.assets.filter((a) => a.category === 'forex').map((a) => a.ticker))
  }
  const byTicker = new Map(market.assets.map((a) => [a.ticker, a]))
  const closeCache = new Map<string, number[] | null>()
  const getCloses = (ticker: string): number[] | null => {
    let c = closeCache.get(ticker)
    if (c === undefined) {
      const inst = byTicker.get(ticker)
      try {
        c = inst?.open ? market.getCandlesDeep(ticker, tfv, Math.max(300, TRIANGULATION_WINDOW + 50), true).map((cd) => cd.close) : null
      } catch {
        c = null
      }
      closeCache.set(ticker, c)
    }
    return c
  }
  const rows: TriangulationScanRow[] = []
  for (const tri of triangleCandidates) {
    const abCloses = getCloses(tri.legAB.ticker)
    const bcCloses = getCloses(tri.legBC.ticker)
    const acCloses = getCloses(tri.cross.ticker)
    if (!abCloses || !bcCloses || !acCloses) continue
    try {
      const fit = fitTriangulation(abCloses, bcCloses, acCloses, tri.legAB.invert, tri.legBC.invert, tri.cross.invert, TRIANGULATION_WINDOW)
      if (!fit) continue
      const crossInfo = byTicker.get(tri.cross.ticker)
      const qualifies = Math.abs(fit.z) >= TRIANGULATION_Z_ENTRY
      const direction: 'call' | 'put' | null = fit.z >= TRIANGULATION_Z_ENTRY ? 'put' : fit.z <= -TRIANGULATION_Z_ENTRY ? 'call' : null
      // ageBars: walk backward, re-fitting on progressively shorter slices,
      // counting consecutive bars the SAME direction has qualified. Stops at
      // the first bar that lapses, flips, or runs out of window - exactly
      // evalWithEdge's backward walk, just against fitTriangulation instead
      // of a strategy evaluate.
      let ageBars = 0
      if (qualifies && direction) {
        ageBars = 1
        for (let k = 1; k <= TRIANGULATION_MAX_AGE_BARS; k++) {
          const trimmed = abCloses.length - k
          if (trimmed < TRIANGULATION_WINDOW) break
          const prior = fitTriangulation(
            abCloses.slice(0, trimmed),
            bcCloses.slice(0, trimmed),
            acCloses.slice(0, trimmed),
            tri.legAB.invert,
            tri.legBC.invert,
            tri.cross.invert,
            TRIANGULATION_WINDOW,
          )
          if (!prior) break
          const priorDir: 'call' | 'put' | null = prior.z >= TRIANGULATION_Z_ENTRY ? 'put' : prior.z <= -TRIANGULATION_Z_ENTRY ? 'call' : null
          if (priorDir !== direction) break
          ageBars++
        }
      }
      rows.push({
        currencies: tri.currencies.join('/'),
        legAB: tri.legAB.ticker,
        legBC: tri.legBC.ticker,
        cross: tri.cross.ticker,
        price: fit.actual,
        synthetic: fit.synthetic,
        deltaPct: fit.deltaPct,
        z: fit.z,
        n: fit.n,
        otc: !!crossInfo?.otc,
        open: !!crossInfo?.open,
        direction,
        qualifies,
        ageBars,
      })
    } catch {
      /* one bad triangle never breaks the scan */
    }
  }
  // fresh crosses first (ageBars 1), then by how unusual the basis is -
  // a triangle that's been qualifying for 40 bars is real information (a
  // persistent drift on this mirrored feed) but isn't the thing to react to
  // right now the way a just-crossed one is.
  rows.sort((x, y) => Number(y.qualifies) - Number(x.qualifies) || x.ageBars - y.ageBars || Math.abs(y.z) - Math.abs(x.z))
  triangulationScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

interface AdxPatternBiasScanRow {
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
  haDisagrees: boolean
  htfDirection: 'bullish' | 'bearish' | 'neutral'
  htfPatternDirection: 'bullish' | 'bearish' | 'neutral'
  htfDisagrees: boolean
  regime: string
  volumeConfirms: boolean | null
  qualifies: boolean
}
const adxPatternBiasScanCache = new Map<Timeframe, { ts: number; rows: AdxPatternBiasScanRow[] }>()

function scanAdxPatternBias(market: MarketDataService, tfv: Timeframe): AdxPatternBiasScanRow[] {
  const cached = adxPatternBiasScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  const rows: AdxPatternBiasScanRow[] = []
  const htf = higherTimeframe(tfv)
  for (const a of market.assets) {
    if (!a.open) continue
    try {
      const candles = market.getCandlesDeep(a.ticker, tfv, 400, true)
      // optional multi-timeframe confirmation: one rung up's ADX/DI read -
      // best-effort only, a miss here just leaves the htf veto untriggered
      let higherCandles: Candle[] | undefined
      if (htf) {
        try {
          higherCandles = market.getCandlesDeep(a.ticker, htf, 120, true)
        } catch {
          higherCandles = undefined
        }
      }
      const fit = fitAdxPatternBias(candles, 14, PATTERN_BIAS_LOOKBACK, higherCandles)
      if (!fit) continue
      // honesty loop: report every qualifying fit computed from REAL market
      // candles so plugins/adxhonesty.ts can resolve it and learn - never
      // blocks the scan if the plugin isn't loaded or a call throws.
      try {
        kernel.context().use<AdxHonestyService>('adxhonesty').track(a.ticker, tfv, fit, candles)
      } catch {
        // honesty tracking optional - never breaks the scan
      }
      const direction: 'call' | 'put' | null = fit.qualifies ? (fit.direction === 'bullish' ? 'call' : fit.direction === 'bearish' ? 'put' : null) : null
      rows.push({
        asset: a.ticker,
        name: a.name,
        category: a.category,
        otc: !!a.otc,
        open: a.open,
        price: candles[candles.length - 1]?.close ?? 0,
        adx: fit.adx,
        plusDI: fit.plusDI,
        minusDI: fit.minusDI,
        trending: fit.trending,
        patternBias: fit.patternBias,
        topPattern: fit.topPattern,
        topPatternBarsAgo: fit.topPatternBarsAgo,
        agree: fit.agree,
        composite: fit.composite,
        direction,
        haDisagrees: fit.haDisagrees,
        htfDirection: fit.htfDirection,
        htfPatternDirection: fit.htfPatternDirection,
        htfDisagrees: fit.htfDisagrees,
        regime: fit.regime,
        volumeConfirms: fit.volumeConfirms,
        qualifies: fit.qualifies,
      })
    } catch {
      /* one bad asset never breaks the scan */
    }
  }
  rows.sort((x, y) => Number(y.qualifies) - Number(x.qualifies) || Math.abs(y.composite) - Math.abs(x.composite))
  adxPatternBiasScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

interface ShockPressureScanRow {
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
const shockPressureScanCache = new Map<Timeframe, { ts: number; rows: ShockPressureScanRow[] }>()

function scanShockPressure(market: MarketDataService, tfv: Timeframe): ShockPressureScanRow[] {
  const cached = shockPressureScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  const rows: ShockPressureScanRow[] = []
  for (const a of market.assets) {
    if (!a.open) continue
    try {
      const candles = market.getCandlesDeep(a.ticker, tfv, 400, true)
      const fit = fitShockPressure(candles)
      if (!fit) continue
      const direction: 'call' | 'put' | null = fit.qualifies ? (fit.direction === 'bullish' ? 'call' : fit.direction === 'bearish' ? 'put' : null) : null
      rows.push({
        asset: a.ticker,
        name: a.name,
        category: a.category,
        otc: !!a.otc,
        open: a.open,
        price: candles[candles.length - 1]?.close ?? 0,
        atr: fit.atr,
        barReturn: fit.barReturn,
        shockRatio: fit.shockRatio,
        shock: fit.shock,
        shockDirection: fit.shockDirection,
        netDelta: fit.netDelta,
        netVolume: fit.netVolume,
        volumeDegraded: fit.volumeDegraded,
        pressureRatio: fit.pressureRatio,
        pressureDirection: fit.pressureDirection,
        agree: fit.agree,
        composite: fit.composite,
        direction,
        qualifies: fit.qualifies,
      })
    } catch {
      /* one bad asset never breaks the scan */
    }
  }
  rows.sort((x, y) => Number(y.qualifies) - Number(x.qualifies) || Math.abs(y.composite) - Math.abs(x.composite))
  shockPressureScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

// Renko + Footprint (real market) / Renko + OTC Footprint (OTC market): the
// renko brick-trend read paired with the volume-footprint delta read (real
// instruments) or the micro-tick velocity footprint read (OTC instruments,
// no order book there) into one agreement-gated composite - same shape as
// Shock+Pressure, just a different pair of independent reads. See
// analytics/renkofootprint.ts; the votes themselves are the exact
// renko/footprint/otcfootprint engine votes the Chart Signals scanner
// already renders (analytics/chartsignals.ts).
interface RenkoFootprintScanRow {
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

function renkoFootprintRow(a: { ticker: string; name: string; category: string; otc?: boolean; open: boolean }, price: number, fit: RenkoFootprintFit): RenkoFootprintScanRow {
  return {
    asset: a.ticker,
    name: a.name,
    category: a.category,
    otc: !!a.otc,
    open: a.open,
    price,
    ...fit,
  }
}

const renkoFootprintScanCache = new Map<Timeframe, { ts: number; rows: RenkoFootprintScanRow[] }>()

/** Real-market only (OTC instruments have no real order book to footprint). */
function scanRenkoFootprint(market: MarketDataService, tfv: Timeframe): RenkoFootprintScanRow[] {
  const cached = renkoFootprintScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  const rows: RenkoFootprintScanRow[] = []
  for (const a of market.assets) {
    if (!a.open || a.otc) continue
    try {
      const candles = market.getCandlesDeep(a.ticker, tfv, 240, true)
      if (candles.length < 40) continue
      const renko = engineVoteSingle('renko', candles)
      const fp = engineVoteSingle('footprint', candles)
      const fit = combineRenkoFootprint(renko, fp)
      rows.push(renkoFootprintRow(a, candles[candles.length - 1]?.close ?? 0, fit))
    } catch {
      /* one bad asset never breaks the scan */
    }
  }
  rows.sort((x, y) => Number(y.qualifies) - Number(x.qualifies) || Math.abs(y.composite) - Math.abs(x.composite))
  renkoFootprintScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

const renkoOtcFootprintScanCache = new Map<Timeframe, { ts: number; rows: RenkoFootprintScanRow[] }>()

/** OTC only. Async: the micro-tick velocity footprint read awaits a fresh
 * live-tick merge the same way the Chart Signals scanner's own OTC branch
 * does (plugins/chartsignals.ts's otcReadAsync). Chunked concurrency keeps a
 * full-universe scan from firing dozens of footprint() calls at once. */
async function scanRenkoOtcFootprint(market: MarketDataService, fpSvc: OtcFootprintService, tfv: Timeframe): Promise<RenkoFootprintScanRow[]> {
  const cached = renkoOtcFootprintScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  const rows: RenkoFootprintScanRow[] = []
  const assets = market.assets.filter((a) => a.open && a.otc)
  const CHUNK = 4
  for (let i = 0; i < assets.length; i += CHUNK) {
    await Promise.all(
      assets.slice(i, i + CHUNK).map(async (a) => {
        try {
          const candles = market.getCandlesDeep(a.ticker, tfv, 240, true)
          if (candles.length < 40) return
          const renko = engineVoteSingle('renko', candles)
          const res = await fpSvc.footprint(a.ticker, { minutes: 30, bucketSec: 60 })
          const live = res.buckets.filter((b) => b.nTicks > 0)
          const otcRead: OtcFpRead | null = live.length
            ? { signal: res.summary.signal, score: res.summary.score, netDelta: res.summary.netDelta, avgSpeedRatio: res.summary.avgSpeedRatio, buckets: live.length }
            : null
          const fp = otcFootprintVote(otcRead)
          const fit = combineRenkoFootprint(renko, fp)
          rows.push(renkoFootprintRow(a, candles[candles.length - 1]?.close ?? 0, fit))
        } catch {
          /* one bad asset never breaks the scan */
        }
      })
    )
  }
  rows.sort((x, y) => Number(y.qualifies) - Number(x.qualifies) || Math.abs(y.composite) - Math.abs(x.composite))
  renkoOtcFootprintScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

// Volume + Footprint (real market only - see analytics/volumefootprint.ts's
// honesty header on why OTC isn't covered): a relative-volume surge read
// (this window's volume vs its own recent baseline, direction from the
// CLV-proxy buy/sell delta) paired with the volume-footprint delta read,
// agreement-gated. Same shape as Shock+Pressure / Renko+Footprint.
interface VolumeFootprintScanRow {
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

const volumeFootprintScanCache = new Map<Timeframe, { ts: number; rows: VolumeFootprintScanRow[] }>()

function scanVolumeFootprint(market: MarketDataService, tfv: Timeframe): VolumeFootprintScanRow[] {
  const cached = volumeFootprintScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  const rows: VolumeFootprintScanRow[] = []
  for (const a of market.assets) {
    if (!a.open || a.otc) continue
    try {
      const candles = market.getCandlesDeep(a.ticker, tfv, 240, true)
      if (candles.length < 40) continue
      const vol = volumeVote(candles)
      const fp = engineVoteSingle('footprint', candles)
      const fit = combineVolumeFootprint(vol, fp)
      rows.push({
        asset: a.ticker,
        name: a.name,
        category: a.category,
        otc: false,
        open: a.open,
        price: candles[candles.length - 1]?.close ?? 0,
        ...fit,
      })
    } catch {
      /* one bad asset never breaks the scan */
    }
  }
  rows.sort((x, y) => Number(y.qualifies) - Number(x.qualifies) || Math.abs(y.composite) - Math.abs(x.composite))
  volumeFootprintScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

// Ticks + Volume (real market only - see analytics/tickvolume.ts's honesty
// header): the tick-bar trend read (real sub-candle ticks when the ring
// buffer has them, else the 1m-close pseudo-tick fallback the vote's own
// note discloses) paired with the relative-volume surge read, agreement-
// gated. Same shape as the other scanners.
interface TickVolumeScanRow {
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

const tickVolumeScanCache = new Map<Timeframe, { ts: number; rows: TickVolumeScanRow[] }>()

function scanTickVolume(market: MarketDataService, tfv: Timeframe): TickVolumeScanRow[] {
  const cached = tickVolumeScanCache.get(tfv)
  if (cached && Date.now() - cached.ts < SCAN_CACHE_MS) return cached.rows
  const rows: TickVolumeScanRow[] = []
  for (const a of market.assets) {
    if (!a.open || a.otc) continue
    try {
      const candles = market.getCandlesDeep(a.ticker, tfv, 240, true)
      if (candles.length < 40) continue
      const realTicks = market.recentTicks(a.ticker, 400).map((t) => ({ time: t.ts / 1000, price: t.price }))
      const tick = tickVote(candles, realTicks)
      const vol = volumeVote(candles)
      const fit = combineTickVolume(tick, vol)
      rows.push({
        asset: a.ticker,
        name: a.name,
        category: a.category,
        otc: false,
        open: a.open,
        price: candles[candles.length - 1]?.close ?? 0,
        ...fit,
      })
    } catch {
      /* one bad asset never breaks the scan */
    }
  }
  rows.sort((x, y) => Number(y.qualifies) - Number(x.qualifies) || Math.abs(y.composite) - Math.abs(x.composite))
  tickVolumeScanCache.set(tfv, { ts: Date.now(), rows })
  return rows
}

const httpServer = createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS')
  res.setHeader('access-control-allow-headers', 'content-type')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
  const path = url.pathname
  const q = url.searchParams
  {
    const id = ++reqSeq, startedAt = Date.now()
    inflightReqs.set(id, { path, start: startedAt })
    res.on('close', () => { inflightReqs.delete(id); const d = Date.now() - startedAt; if (d > 3000) console.warn(`[slow] ${req.method} ${path} took ${d}ms`) })
  }

  // ---- P0 security gate: rate limit -> token auth, BEFORE any body read ----
  const t0 = Date.now()
  const xff = String(req.headers['x-forwarded-for'] ?? '')
  const ip = xff.split(',')[0].trim() || req.socket.remoteAddress || 'unknown'
  // audit watcher: POSTs are state-changing, 401/429 are the security
  // rejections - everything else is a read and stays out of the trail
  let status = 0
  res.on('finish', () => {
    if (req.method !== 'POST' && status !== 401 && status !== 429) return
    auditLine({ ts: new Date().toISOString(), ip, m: req.method, path, status, ms: Date.now() - t0 })
  })
  const limited = rateLimit(ip)
  if (!limited.ok) {
    status = 429
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(limited.retryAfter) })
    res.end(JSON.stringify({ ok: false, error: 'rate limited', retryAfter: limited.retryAfter }))
    return
  }
  if (KERNEL_TOKEN && path !== '/health' && !path.startsWith('/socket.io') && !tokenOk(req, url)) {
    status = 401
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      ok: false,
      error: 'unauthorized - missing or invalid kernel token (x-kernel-token header, Bearer auth, or ?token=)',
    }))
    return
  }

  let body: Record<string, unknown> = {}
  if (req.method === 'POST') {
    const chunks: Uint8Array[] = []
    for await (const chunk of req) chunks.push(chunk as Uint8Array)
    try {
      body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>
    } catch {
      body = {}
    }
  }

  // ---- outside AI (the MCP connector, src/lib/agentguard.ts): research always, bots only on a practice account, everything else refused ----
  if (req.headers['x-iqos-agent']) {
    let verdict: ReturnType<typeof agentRequest>
    try {
      const kc = kernel.context()
      const ex = kc.use<ExecutionService>('execution')
      const names = (x: unknown, id: string): boolean => new RegExp(id.replace(/[^\w:-]/g, '') + '(?![\\w-])').test(JSON.stringify(x ?? null))
      const running = (): unknown[] => {
        const out: unknown[] = kc.use<{ listBots(): { bot: { enabled: boolean } }[] }>('storeRaw').listBots().filter((b) => b.bot.enabled).map((b) => b.bot)
        const auto = kc.use<ModeService>('mode').config
        if (auto.enabled) out.push(auto)
        for (const n of ['metaTrader', 'omniTrader', 'brainTrader']) { const c = kc.use<{ status(): { config: { enabled?: boolean } } }>(n).status().config; if (c.enabled) out.push(c) }
        return out
      }
      verdict = agentRequest(String(req.method), path, body, {
        practice: () => ex.onPractice(),
        metaExists: (id) => kc.use<MetaStrategyService>('metaStrategy').get(id) !== null,
        labExists: (id) => kc.use<StrategyLabService>('lab').get(id) !== null,
        indicatorExists: (id) => kc.use<MslCustomService>('mslcustom').list().some((x) => x.id === id),
        inUse: (id) => id.startsWith('msl_')
          ? kc.use<MetaStrategyService>('metaStrategy').list().some((s) => names(s, id)) || kc.use<StrategyLabService>('lab').list().some((s) => names(s, id))
          : running().some((c) => names(c, id)),
      })
    } catch (err) {
      verdict = { ok: false, error: `the connector guard failed, so the request was refused: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (!verdict.ok) {
      status = 403
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, refused: true, error: verdict.error }))
      return
    }
    body = verdict.body
  } else ownerRequest(String(req.method), path, body)

  // ---- long-route safety: never let one HTTP request outlive the proxy chain (Cloudflare answers 524 after ~100 s) - see src/lib/jobs.ts ----
  //  * a heavy POST with ?job=1 is answered at once with {jobId}; this same handler keeps running and its response is stored for GET /job?id=
  //  * every other route gets a watchdog: if it has not answered after HTTP_WATCHDOG_MS it answers 504 with a plain message (instead of Cloudflare's opaque 524 page)
  let job: JobRecord | null = null
  if (req.method === 'POST' && JOB_PATHS.has(path) && url.searchParams.get('job') === '1') {
    job = createJob(path)
    if (!job) {
      status = 429
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '10' })
      res.end(JSON.stringify({ ok: false, busy: true, error: `${runningJobs()} long jobs are already running - wait for one to finish (they are listed by GET /job)` }))
      return
    }
    status = 202
    res.writeHead(202, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, async: true, jobId: job.id }))
    enterJob(job) // from here on this request's work runs as the job (long worker budget); its json() answer is stored, not written
  }
  let watchdog: ReturnType<typeof setTimeout> | null = null
  if (!job && path !== '/health' && !path.startsWith('/socket.io')) {
    watchdog = setTimeout(() => {
      watchdog = null
      if (res.headersSent || res.writableEnded) return
      status = 504
      res.writeHead(504, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, timeout: true, error: `${path} was still working after ${Math.round(HTTP_WATCHDOG_MS / 1000)} s, which is longer than the proxy in front of the kernel allows, so the answer was cut here instead of a 524. It may still be running on the server. Use fewer bars / pairs / combinations, or run it again as a background job.` }))
    }, HTTP_WATCHDOG_MS)
    res.on('close', () => { if (watchdog) { clearTimeout(watchdog); watchdog = null } })
  }
  const json = (code: number, data: unknown) => {
    if (job) { finishJob(job, code, data); return }
    if (res.headersSent || res.writableEnded) return // the watchdog already answered
    if (watchdog) { clearTimeout(watchdog); watchdog = null }
    status = code
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(data))
  }
  const manualTradeGuard = new Map<string, number>() // /trade duplicate-click guard
  const tf = (name: string | null): Timeframe => {
    const v = (name ?? '1m') as Timeframe
    return (ALL_TIMEFRAMES as string[]).includes(v) ? v : '1m'
  }
  // Task 59 (P3): the lenient tf() silently coerced ANY garbage tf to '1m' -
  // a typo'd query param returned wrong-timeframe data with HTTP 200. The
  // strict variant returns null for garbage; read/decision routes 400 on it.
  const tfStrict = (name: string | null): Timeframe | null => {
    const v = name ?? '1m'
    return (ALL_TIMEFRAMES as string[]).includes(v) ? (v as Timeframe) : null
  }
  const tfErr = (name: string | null) =>
    `invalid tf "${name ?? ''}" - expected one of ${ALL_TIMEFRAMES.join(', ')}`
  // Resolves a "custom:<slug>" AI Lab strategy id to its CustomSpec, the
  // same lab.get()->normalizeSpec() path StrategyLabService.runStrategy
  // uses, so the Backtest Lab's Single-Run/Optimizer/Walk-Forward/Asset-
  // Sweep engines can evaluate a Lab strategy exactly like the live
  // autopilot does. Returns undefined for a builtin id (nothing to
  // resolve); throws when a custom: id doesn't resolve, so the caller's
  // try/catch can turn that into a clean 400 instead of a 500.
  const resolveCustomSpec = (id: string): CustomSpec | undefined => {
    if (!id.startsWith('custom:')) return undefined
    const row = kernel.context().use<StrategyLabService>('lab').get(id)
    if (!row) throw new Error(`unknown lab strategy ${id}`)
    const spec = normalizeSpec(row.spec, id)
    if (!spec) throw new Error(`lab strategy ${id} has no usable signals`)
    return spec
  }
  const directionOf = (b: Record<string, unknown>): 'call' | 'put' | 'both' | undefined =>
    b.direction === 'call' || b.direction === 'put' || b.direction === 'both' ? b.direction : undefined
  // compounding ladder + weekday/session/hour filter for the Optimizer / Walk-Forward / Asset Sweep requests (same shape /backtest takes)
  // a heavy-job failure: busy queue -> 429, server time budget -> 408 (both carry a plain message the UI shows), anything else -> 400 like before
  const heavyErr = (err: unknown) => {
    if (err instanceof BusyError) return json(429, { ok: false, busy: true, error: err.message })
    if (err instanceof BudgetError) return json(408, { ok: false, budget: true, error: err.message })
    return json(400, { ok: false, error: (err as Error).message })
  }
  const planAndTime = (b: Record<string, unknown>) => ({
    stakePlan: b.stakePlan && (b.stakePlan as { kind?: string }).kind === 'compound' ? (b.stakePlan as BacktestOptions['stakePlan']) : undefined,
    timeFilter: cleanTimeFilter(b.timeFilter),
    regimeFilter: cleanRegimeSlice(b.regimeFilter),
  })

  try {
    const market = kernel.context().use<MarketDataService>('market')
    const analytics = kernel.context().use<AnalyticsService>('analytics')
    const exec = kernel.context().use<ExecutionService>('execution')

    if (req.method === 'GET') {
      // async job poll: GET /job?id=<jobId> -> {status:'running'|'done', code, data}; `data` is exactly what the route would have answered (see src/lib/jobs.ts)
      // GET /jobs -> every long job the kernel knows (running first-class: id, route, elapsed, status)
      if (path === '/jobs') return json(200, { ok: true, jobs: listJobs() })
      if (path === '/job') {
        const rec = getJob(String(url.searchParams.get('id') ?? ''))
        if (!rec) return json(404, { ok: false, gone: true, error: 'unknown job - the kernel was restarted since it started, or the result was already collected and expired. Run it again.' })
        return json(200, jobSnapshot(rec))
      }
      // Binance public market data (volume / delta / footprint for BTCUSD + ETHUSD): feed health, the latest bars, a recorder switch
      if (path === '/binance/health') {
        const f = getBinanceFeed()
        return json(200, f ? { ok: true, ...f.health() } : { ok: false, error: 'binance feed is not running' })
      }
      // IQ Option tab: tick activity / up-down tick delta / price ladder built from IQ's own quote changes, for ANY pair (IQ sends no traded volume)
      if (path === '/iq/health' || path === '/iq/bars' || path === '/iq/now') {
        const asset = String(url.searchParams.get('asset') ?? market.activeAsset).toUpperCase()
        const info = market.listAssets().find((a) => a.ticker === asset)
        if (!info) return json(400, { ok: false, error: `unknown pair ${asset}` })
        const tfName = url.searchParams.get('tf') ?? '1m'
        const tfSec = IQ_TF_SEC[tfName]
        if (!tfSec) return json(400, { ok: false, error: `tf must be one of ${Object.keys(IQ_TF_SEC).join(', ')}` })
        const fp = kernel.context().use<OtcFootprintService>('otcFootprint')
        const ticks = await fp.ensure(asset)
        const cov = fp.coverage(asset)
        const nowMs = Date.now()
        const live = market.mode === 'live'
        const source = live ? 'IQ quote changes, sampled every 100 ms by the sidecar' : 'SIMULATED 1 s ticks (not IQ): connect the live IQ session for real quotes'
        if (path === '/iq/health') {
          const last = ticks.length ? ticks[ticks.length - 1].ts : null
          const recent = ticks.filter((t) => t.ts >= nowMs - 300_000).length
          return json(200, { ok: true, asset, name: info.name, mode: market.mode, live, source, otc: !!info.otc, ticksHeld: ticks.length, coverFromAgoSec: ticks.length ? Math.round((nowMs - cov.from) / 1000) : null, lastTickAgoSec: last ? Math.round((nowMs - last) / 1000) : null, ticksPerMin: Math.round(recent / 5), lostWindows: cov.losses.length, price: info.price, iqCandleVolume: market.getCandles(asset, '1m', 5, true).some((c) => c.volume > 0) })
        }
        const n = Math.min(200, Math.max(1, Number(url.searchParams.get('n') ?? 30)))
        const built = buildIqBars(ticks, tfSec, cov, nowMs, n)
        if (path === '/iq/now') return json(200, { ok: true, asset, tf: tfName, live, source, step: built.step, fresh: ticks.length > 0 && nowMs - ticks[ticks.length - 1].ts < (live ? 120_000 : 10_000), bar: built.forming })
        const candles = new Map(market.getCandles(asset, tfName as Timeframe, 400, true).map((c) => [c.time, c]))
        const bars = built.bars.map((b, i, arr) => ({ ...b, ladder: i === arr.length - 1 ? b.ladder : undefined, iq: candles.get(b.time) ?? null }))
        return json(200, { ok: true, asset, tf: tfName, live, source, step: built.step, bars })
      }
      // live Binance-vs-IQ lead/lag: who moves first, by how many ms, the current gap in bps
      if (path === '/binance/lead') {
        const m = getLeadMonitor()
        return json(200, m ? { ok: true, ...m.status() } : { ok: false, error: 'the lead/lag monitor is not running (binance feed off?)' })
      }
      if (path === '/binance/bars') {
        const f = getBinanceFeed()
        const pair = (url.searchParams.get('pair') ?? 'BTCUSD').toUpperCase()
        const sym = binanceSymbolFor(pair)
        if (!f || !sym) return json(400, { ok: false, error: `no Binance market for ${pair} (only BTCUSD and ETHUSD)` })
        const tfName = url.searchParams.get('tf') ?? '1m'
        const sec = TF_SEC[tfName]
        if (!sec) return json(400, { ok: false, error: `tf must be one of ${Object.keys(TF_SEC).join(', ')}` })
        const n = Math.min(200, Math.max(1, Number(url.searchParams.get('n') ?? 30)))
        const last = f.lastClosed(sym)
        const out: unknown[] = []
        if (last) {
          const newest = Math.floor((last + 60) / sec) * sec - sec
          for (let t = newest; out.length < n && t > newest - sec * 400; t -= sec) {
            const a = aggAt(f, sym, t, sec)
            if (a && a.complete) out.push({ ...a, ladder: tfName === '1m' ? (f.range(sym, t, t + 60)[0]?.foot ?? null) : undefined })
          }
        }
        return json(200, { ok: true, pair, symbol: sym, tf: tfName, bars: out.reverse() })
      }
      // the bar still forming (live only): running volume / delta / footprint, refreshed by the Binance tab every second
      if (path === '/binance/now') {
        const f = getBinanceFeed()
        const pair = (url.searchParams.get('pair') ?? 'BTCUSD').toUpperCase()
        const sym = binanceSymbolFor(pair)
        if (!f || !sym) return json(400, { ok: false, error: `no Binance market for ${pair} (only BTCUSD and ETHUSD)` })
        const tfName = url.searchParams.get('tf') ?? '1m'
        const sec = TF_SEC[tfName]
        if (!sec) return json(400, { ok: false, error: `tf must be one of ${Object.keys(TF_SEC).join(', ')}` })
        const nb = f.now(sym, sec)
        return json(200, { ok: true, pair, symbol: sym, tf: tfName, fresh: f.isFresh(sym), bar: nb ?? null })
      }
      // what has been recorded so far (days, minutes, how many have a complete trade ladder and IQ's candle)
      if (path === '/binance/replay_data') {
        const f = getBinanceFeed()
        if (!f) return json(400, { ok: false, error: 'binance feed is not running' })
        const d = loadRecorded(f.recordedDir())
        return json(200, { ok: true, files: d.files, coverage: d.coverage })
      }
      if (path === '/health') return json(200, { ok: true, service: 'trading-core', uptime: process.uptime(), loopLag60s: lagStats() })

      if (path === '/mode') {
        const mode = kernel.context().use<ModeService>('mode')
        return json(200, { ok: true, ...mode.status() })
      }

      // ---------- CFD TRADER (plugins/cfdtrader.ts) ----------
      // GET /cfd_trader_status | /cfd_trader_decisions?limit= | /cfd_plan?asset= ; POST /cfd_trader_config /cfd_trader_scan /cfd_trader_close_all /cfd_backtest
      if (path === '/cfd_trader_status') {
        try { return json(200, { ok: true, ...kernel.context().use<CfdTraderService>('cfdTrader').status() }) } catch (err) { return json(500, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/cfd_trader_decisions') {
        const limit = Number(url.searchParams.get('limit'))
        return json(200, { ok: true, decisions: kernel.context().use<CfdTraderService>('cfdTrader').decisions(Number.isFinite(limit) && limit > 0 ? limit : 50) })
      }
      if (path === '/cfd_plan') {
        try {
          const svc = kernel.context().use<CfdTraderService>('cfdTrader')
          const asset = String(url.searchParams.get('asset') ?? market.activeAsset)
          const p = svc.plan(asset)
          const { mtf, ...plan } = p.plan
          return json(200, { ok: true, asset, source: p.source, plan, mtfText: mtf?.text ?? '' })
        } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      // GET /meta_trader_status -> Meta Trader's own status, same shape
      // family as /mode's auto-trader block (config + runtime + which
      // signal sources exist) - "like the auto-trader, but without its
      // frictions" (see plugins/metatrader.ts's own header for what that
      // means and what it never skips).
      if (path === '/meta_trader_status') {
        try {
          const metaTrader = kernel.context().use<MetaTraderService>('metaTrader')
          return json(200, { ok: true, ...metaTrader.status() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /meta_trader_peek?asset=EURUSD -> the raw, UN-GATED read for one
      // asset on Meta Trader's currently configured signalSource (direction/
      // confidence/note/price), plus whether it would currently pass the
      // configured minConfidence/direction filters - the diagnostic
      // pickCandidates() itself never surfaces, since a row that fails
      // either gate is simply dropped rather than returned with a reason.
      if (path === '/meta_trader_peek') {
        try {
          const metaTrader = kernel.context().use<MetaTraderService>('metaTrader')
          const asset = String(q.get('asset') ?? market.activeAsset)
          return json(200, { ok: true, ...metaTrader.peek(asset) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /omni_trader_status -> Omni Trader's own status (config +
      // runtime) - same shape family as /meta_trader_status. See
      // plugins/omnitrader.ts's header for what this engine is for and how
      // it differs from Meta Trader (sub-bar live()/tick.* reactivity on a
      // tight wall-clock loop, instead of candle-close-paced evaluation).
      if (path === '/omni_trader_status') {
        try {
          const omniTrader = kernel.context().use<OmniTraderService>('omniTrader')
          return json(200, { ok: true, ...omniTrader.status() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /brain_trader_status -> Brain Trader config + runtime + per-group hit rates (proposed / approved / vetoed).
      // GET /brain_trader_decisions?limit=50 -> newest-first decision log (shadow and live) with the reviewer's reasoning and outcomes.
      if (path === '/brain_trader_status') {
        try {
          return json(200, { ok: true, ...kernel.context().use<BrainTraderService>('brainTrader').status() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET /brain_trader_preview?asset=EURUSD&tf=1m -> run the Brain Trader's configured MSL strategy on one asset right now (direction, confidence, the script's notes). No AI call, no order.
      if (path === '/brain_trader_preview') {
        try {
          const asset = String(url.searchParams.get('asset') ?? '')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tf = url.searchParams.get('tf') ?? undefined
          return json(200, { ok: true, ...kernel.context().use<BrainTraderService>('brainTrader').preview(asset, tf as never) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/brain_trader_decisions') {
        try {
          const limit = Number(url.searchParams.get('limit') ?? 50)
          return json(200, { ok: true, decisions: kernel.context().use<BrainTraderService>('brainTrader').decisions(Number.isFinite(limit) ? limit : 50) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/assets') {
        // IQ mode serves the IQ ACCOUNT'S OWN asset list from the authenticated
        // session metadata - the sim universe must never leak into it. The
        // metadata fetch can take IQ ~90s - kick it in the background and
        // serve the cached rows (the UI re-polls until the table lands).
        if (exec.accountSource === 'iq') {
          void market.ensureSidecarAssets()
          return json(200, { ok: true, source: 'iq', assets: market.iqAssetRows(), mode: market.mode, activeAsset: market.activeAsset })
        }
        return json(200, { ok: true, source: 'paper', assets: market.listAssets(), mode: market.mode, activeAsset: market.activeAsset })
      }

      // what the MCP connector sees first: which account is active, and which bots / traders are under its demo lock
      if (path === '/agent_status') {
        const a = exec.account()
        return json(200, { ok: true, account: exec.accountSource === 'iq' ? (exec.onPractice() ? 'IQ practice' : 'IQ REAL MONEY') : 'paper', botsAllowed: exec.onPractice(), marketFeed: market.mode, balance: exec.accountSource === 'iq' ? (a.liveBalance ?? null) : a.balance, demoLocked: agentLocks() })
      }

      if (path === '/live/status') {
        const account = exec.account()
        const onIQ = exec.accountSource === 'iq'
        return json(200, {
          ok: true,
          mode: market.mode,
          liveUrl: market.liveUrl,
          liveReady: exec.liveReady,
          source: exec.accountSource,
          // the balance shown must match the ACTIVE source - paper shows the
          // paper ledger even when a warm IQ session exists alongside it
          balance: onIQ ? (account.liveBalance ?? account.balance) : account.balance,
          balanceMode: onIQ ? account.balanceMode : 'PAPER',
          simBalance: account.balance,
        })
      }

      if (path === '/instruments') {
        const cat = (q.get('category') ?? 'all') as 'all' | 'otc' | 'forex' | 'crypto' | 'commodity' | 'stock' | 'index'
        const search = (q.get('q') ?? '').toLowerCase()
        // IQ-mode search normalizes IQ ticker shapes: dashes, colons, spaces
        // and underscores are ignored, the -OTC suffix is optional, and a
        // subsequence match catches partial typing ("eurjp" -> EURJPY-OTC).
        const norm = (s: string) => s.toLowerCase().replace(/[-_:\s.]/g, '')
        const subseq = (needle: string, hay: string) => {
          let i = 0
          for (const ch of hay) if (ch === needle[i]) i++
          return i === needle.length
        }
        const matchIQ = (a: { ticker: string; name: string; otc: boolean }, raw: string) => {
          const q = norm(raw)
          if (!q) return true
          const wantsOtc = /\botc\b/.test(raw)
          const base = norm(a.ticker.replace(/-OTC$/, ''))
          const full = norm(a.ticker)
          const nameN = norm(a.name)
          const qBase = norm(raw.replace(/\botc\b/g, ''))
          if (wantsOtc && !a.otc) return false
          if (qBase && !(base.startsWith(qBase) || full.startsWith(qBase) || nameN.startsWith(qBase) || base.includes(qBase) || nameN.includes(qBase) || subseq(qBase, base) || subseq(qBase, nameN))) return false
          return true
        }
        // IQ mode: the connected account's own instruments ONLY (its own
        // tickers, incl. weekend OTC) - not a filtered sim universe.
        if (exec.accountSource === 'iq' || q.get('iq') === '1') {
          void market.ensureSidecarAssets()
          let rows = market.iqAssetRows()
          if (cat !== 'all') rows = rows.filter((a) => (cat === 'otc' ? a.otc : a.category === cat))
          if (search) rows = rows.filter((a) => matchIQ(a, search))
          return json(200, { ok: true, instruments: rows, stats: universeStats() })
        }
        market.refreshSchedules()
        const found = searchInstruments(search, cat)
        return json(200, {
          ok: true,
          instruments: found.map((a) => ({ ...a, price: market.getPrice(a.ticker) || a.basePrice, iq: market.isIQAvailable(a.ticker) })),
          stats: universeStats(),
        })
      }

      // Indicator / Chart Studio catalogs: the MSL source of every built-in (read-only until forked), and which built-ins a saved script currently replaces
      if (path === '/msl_builtin_indicators') {
        // ?id=rsi -> just that one (with source); ?summary=1 -> the whole list without source text (the Copilot reads it this way)
        const want = q.get('id')
        let list = builtinIndicatorSources()
        if (want) list = list.filter((b) => b.id === want)
        if (q.get('summary') === '1') return json(200, { ok: true, indicators: list.map(({ source: _s, ...rest }) => rest), replaced: kernel.context().use<MslCustomService>('mslcustom').replacements() })
        return json(200, { ok: true, indicators: list, replaced: kernel.context().use<MslCustomService>('mslcustom').replacements() })
      }
      if (path === '/msl_builtin_charts') {
        return json(200, { ok: true, charts: BUILTIN_CHART_SOURCES, notes: ENGINE_CHART_NOTE })
      }
      // ---- MSL drawing tools ----
      if (path === '/msl_drawing_tools') {
        const svc = kernel.context().use<MslCustomService>('mslcustom')
        const want = q.get('id')
        const sum = (b: { source: string }) => { const { source: _s, ...rest } = b as { source: string } & Record<string, unknown>; return rest }
        let builtin = svc.builtinTools() as { id: string; source: string }[]
        if (want) builtin = builtin.filter((b) => b.id === want)
        return json(200, { ok: true, tools: want ? svc.listTools().filter((t) => t.id === want) : svc.listTools(), builtin: q.get('summary') === '1' ? builtin.map(sum) : builtin, replaced: svc.toolReplacements() })
      }
      if (path === '/drawings') {
        return json(200, { ok: true, drawings: kernel.context().use<MslCustomService>('mslcustom').drawingsFor(q.get('asset') ?? market.activeAsset) })
      }
      if (path === '/msl_chart_types') {
        return json(200, { ok: true, chartTypes: kernel.context().use<MslCustomService>('mslcustom').listCharts() })
      }
      // bars of a saved MSL chart type (id) on an asset/timeframe - the chart draws them as candles
      if (path === '/msl_chart_type') {
        try {
          const spec = kernel.context().use<MslCustomService>('mslcustom').getChart(String(q.get('id') ?? ''))
          if (!spec) return json(404, { ok: false, error: 'unknown MSL chart type' })
          const candles = market.getCandles(q.get('asset') ?? market.activeAsset, tf(q.get('tf')), 1500)
          const asset = q.get('asset') ?? market.activeAsset
          const timeframe = tf(q.get('tf'))
          return json(200, { ok: true, id: spec.id, name: spec.name, bars: computeMslChartType(candles, spec.script, {}, `mslchart:${spec.id}`, { asset, candlesFor: (t) => market.getCandles(asset, tf(t), 1500), partnerCandles: (a) => market.getCandles(a, timeframe, 1500) }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/msl_indicators') {
        return json(200, { ok: true, indicators: kernel.context().use<MslCustomService>('mslcustom').list() })
      }

      if (path === '/indicators') {
        return json(200, { ok: true, indicators: listRegistry(), stats: { total: registrySize() } })
      }

      if (path === '/indicator') {
        const id = q.get('id') ?? 'rsi'
        const def = getIndicatorDef(id)
        if (!def) return json(404, { ok: false, error: `unknown indicator ${id}` })
        const asset = q.get('asset') ?? market.activeAsset
        const timeframe = tf(q.get('tf'))
        const params: Record<string, number> = {}
        for (const [k, v] of q.entries()) if (k.startsWith('p_')) params[k.slice(2)] = Number(v)
        const isMsl = id.startsWith('msl_') || !!kernel.context().use<MslCustomService>('mslcustom').specIdFor(id)
        const candles = market.getCandles(asset, timeframe, isMsl ? 1500 : 400)
        let res: ReturnType<typeof computeIndicator>
        try {
          if (isMsl) {
            const cust = kernel.context().use<MslCustomService>('mslcustom')
            if (cust.isLive(id)) res = { def, output: cust.liveSeries(id, asset, timeframe, params, candles) }
            else res = cust.withCtx({ asset, candlesFor: (t) => market.getCandles(asset, tf(t), 1500), partnerCandles: (a) => market.getCandles(a, timeframe, 1500) }, () => computeIndicator(id, candles, params))
          } else res = computeIndicator(id, candles, params)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
        if (!res) return json(404, { ok: false, error: 'compute failed' })
        const time = candles.map((c) => c.time)
        const nz = (v: number) => (Number.isFinite(v) ? v : null)
        return json(200, {
          ok: true,
          series: {
            id: def.id,
            name: def.name,
            category: def.category,
            pane: def.pane,
            params: Object.fromEntries(def.params.map((pp) => [pp.key, params[pp.key] ?? pp.default])),
            time,
            lines: res.output.lines.map((ln) => ({ key: ln.key, color: ln.color, style: ln.style, width: ln.width, values: ln.values.map(nz) })),
            markers: res.output.markers?.map((m) => ({ time: m.time, position: m.position, shape: m.shape, color: m.color, text: m.text, size: m.size })),
            hist: res.output.hist ? { values: res.output.hist.values.map(nz), color: res.output.hist.color } : undefined,
            levels: res.output.levels,
            bands: res.output.bands,
            fillBetween: res.output.fillBetween,
            zones: res.output.zones,
            draws: res.output.draws,
            barSec: TIMEFRAME_SECONDS[timeframe],
            note: res.output.note,
          },
        })
      }

      if (path === '/chart_patterns') {
        const asset = q.get('asset') ?? market.activeAsset
        const timeframe = tf(q.get('tf'))
        const candles = market.getCandles(asset, timeframe, 400)
        return json(200, { ok: true, patterns: detectChartPatterns(candles) })
      }

      if (path === '/candles') {
        const asset = q.get('asset') ?? market.activeAsset
        const timeframe = tf(q.get('tf'))
        // deep=1: the kernel's accumulated archive + live tail (getCandlesDeep)
        // instead of the live series alone - the Yesterday panel's echo
        // click-through asks for a day + the replay window of bars so the
        // T-24h story actually has remembered history behind it on the chart.
        // Plain reads keep the 1000 clamp; deep reads may reach the archive's
        // own 4000-bar depth. Bars the feed never remembered are absent - the
        // chart shows a gap there, never synthetic filler.
        const deep = q.get('deep') === '1'
        const limit = Math.min(Number(q.get('limit') ?? 400), deep ? 4000 : 1000)
        const candles = deep ? market.getCandlesDeep(asset, timeframe, limit) : market.getCandles(asset, timeframe, limit)
        return json(200, { ok: true, asset, tf: timeframe, candles, price: market.getPrice(asset), ...(deep ? { deep: true } : {}) })
      }

      // Order flow approximation (no real bid/ask-tagged trades are available
      // from IQ Option - see analytics/orderflow.ts header for the method).
      if (path === '/volume_profile') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        const bucketCount = q.get('buckets') ? Number(q.get('buckets')) : undefined
        // Task 59 (P3): closedOnly - the forming bar made the POC/value-area
        // repaint on every tick.
        const candles = market.getCandles(asset, t, limit, true)
        return json(200, { ok: true, asset, tf: t, approx: true, profile: computeVolumeProfile(candles, { bucketCount }) })
      }

      if (path === '/delta') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        // Task 59 (P3): closedOnly - the last delta bar used to include the
        // forming candle and repaint continuously, unmarked.
        const candles = market.getCandles(asset, t, limit, true)
        const deltas = computeCandleDelta(candles)
        const cumulative = computeCumulativeDelta(deltas)
        return json(200, { ok: true, asset, tf: t, approx: true, closedOnly: true, deltas, cumulative })
      }

      // Candle Math (candle blending / candlestick algebra) - see
      // analytics/candlemath.ts header for the exact blend rule and the
      // pattern-confirmed "smart grouping" heuristic.
      if (path === '/candle_math') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 200), 1000)
        const maxGroup = q.get('maxGroup') ? Math.max(2, Math.min(6, Number(q.get('maxGroup')))) : undefined
        // Task 59 (P3): closedOnly - blends anchored on the forming bar repaint.
        const candles = market.getCandles(asset, t, limit, true)
        const blends = findSmartBlends(candles, { maxGroup })
        return json(200, { ok: true, asset, tf: t, closedOnly: true, raw: candles, blends })
      }

      // Renko brick engine (analytics/renko.ts): close-based bricks, ATR-sized
      // by default, 2-brick reversal, honest completion-candle times. Read-only
      // research surface for strategies ('renko-flip'), agent tools and the
      // chart's own client-side render.
      if (path === '/renko') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        const candles = market.getCandles(asset, t, limit, true)
        const brickSizeRaw = Number(q.get('brickSize'))
        const r = renkoBricks(candles, {
          brickSize: Number.isFinite(brickSizeRaw) && brickSizeRaw > 0 ? brickSizeRaw : undefined,
          atrPeriod: Math.round(Number(q.get('atrPeriod') ?? 14)) || 14,
          atrMult: Number(q.get('atrMult') ?? 0.3) || 0.3,
        })
        return json(200, {
          ok: true,
          asset,
          tf: t,
          feed: market.mode,
          closedOnly: true,
          brickSize: r.brickSize,
          brickRule: r.brickRule,
          timeRule: r.timeRule,
          trend: r.trend,
          streak: r.streak,
          flips: r.flips,
          count: r.bricks.length,
          bricks: r.bricks.slice(-160),
        })
      }

      // Point & Figure engine (analytics/pointfigure.ts): high/low box counts,
      // classic 3-box reversal, double/triple top-bottom breakout detection
      // with real completion-bar timestamps. Feeds 'pf-breakout' + research.
      if (path === '/pointfigure') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        const candles = market.getCandles(asset, t, limit, true)
        const boxSizeRaw = Number(q.get('boxSize'))
        const pf = pointFigure(candles, {
          boxSize: Number.isFinite(boxSizeRaw) && boxSizeRaw > 0 ? boxSizeRaw : undefined,
          atrPeriod: Math.round(Number(q.get('atrPeriod') ?? 14)) || 14,
          atrMult: Number(q.get('atrMult') ?? 0.5) || 0.5,
          reversalBoxes: Math.round(Number(q.get('reversal') ?? 3)) || 3,
        })
        return json(200, {
          ok: true,
          asset,
          tf: t,
          feed: market.mode,
          closedOnly: true,
          boxSize: pf.boxSize,
          boxRule: pf.boxRule,
          reversalBoxes: pf.reversalBoxes,
          lastDir: pf.lastDir,
          pattern: pf.pattern,
          buySignal: pf.buySignal,
          sellSignal: pf.sellSignal,
          count: pf.columns.length,
          columns: pf.columns.slice(-40),
        })
      }

      // ---------- Task 63 chart-type engines ----------
      // Range bars: every bar spans EXACTLY `range` of price (open -> close);
      // no time axis, no reversal multiplier. Engine of record:
      // analytics/rangebars.ts. Read-only research surface + chart data.
      if (path === '/rangebars') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        const candles = market.getCandles(asset, t, limit, true)
        const rangeRaw = Number(q.get('range'))
        const r = rangeBars(candles, {
          range: Number.isFinite(rangeRaw) && rangeRaw > 0 ? rangeRaw : undefined,
          atrPeriod: Math.round(Number(q.get('atrPeriod') ?? 14)) || 14,
          atrMult: Number(q.get('atrMult') ?? 0.5) || 0.5,
        })
        return json(200, {
          ok: true,
          asset,
          tf: t,
          feed: market.mode,
          closedOnly: true,
          range: r.range,
          rangeRule: r.rangeRule,
          timeRule: r.timeRule,
          trend: r.trend,
          streak: r.streak,
          flips: r.flips,
          count: r.bars.length,
          bars: r.bars.slice(-200),
        })
      }

      // Constant (equi) volume bars: a bar closes when cumulative volume
      // first reaches `per`. All-zero-volume windows 400 honestly (post-
      // restart archives can carry volume 0 - Task 59 finding).
      if (path === '/volumebars') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        const candles = market.getCandles(asset, t, limit, true)
        const perRaw = Number(q.get('per'))
        const r = volumeBars(candles, { per: Number.isFinite(perRaw) && perRaw > 0 ? perRaw : undefined })
        if (r.degenerate) {
          return json(400, { ok: false, error: 'all-zero volume window - constant volume bars are undefined (feed carries no volume; post-restart archives can file volume 0)', volumeSource: r.volumeSource })
        }
        return json(200, {
          ok: true,
          asset,
          tf: t,
          feed: market.mode,
          closedOnly: true,
          per: r.per,
          perRule: r.perRule,
          timeRule: r.timeRule,
          volumeSource: r.volumeSource,
          volumeNote: 'volume (approx) - IQ OTC volume is commonly a tick/sample count, not traded size',
          count: r.bars.length,
          bars: r.bars.slice(-160),
        })
      }

      // Volume footprint / cluster chart: per-candle price-bin ladder with
      // CLV buy/sell split - an approximation (no bid/ask feed), every
      // response says so via `method`.
      if (path === '/footprint') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 120), 300)
        const candles = market.getCandles(asset, t, limit, true)
        const fp = computeFootprint(candles, {
          binsPerCandle: Math.round(Number(q.get('bins') ?? 8)) || 8,
          imbalanceRatio: Number(q.get('imbalance') ?? 3) || 3,
        })
        return json(200, {
          ok: true,
          asset,
          tf: t,
          feed: market.mode,
          closedOnly: true,
          binsPerCandle: fp.binsPerCandle,
          imbalanceRatio: fp.imbalanceRatio,
          method: fp.method,
          count: fp.candles.length,
          candles: fp.candles.slice(-50),
        })
      }

      // Market Profile / TPO: single-print-per-period profile over the
      // window, POC + 70% value area + initial balance.
      if (path === '/tpo') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        const candles = market.getCandles(asset, t, limit, true)
        const prof = computeTpo(candles, {
          periodSec: Math.round(Number(q.get('periodSec') ?? 1800)) || 1800,
          binCount: Math.round(Number(q.get('bins') ?? 60)) || 60,
        })
        return json(200, {
          ok: true,
          asset,
          tf: t,
          feed: market.mode,
          closedOnly: true,
          periodSec: prof.periodSec,
          periodRule: prof.periodRule,
          countRule: prof.countRule,
          poc: prof.poc,
          valueAreaHigh: prof.valueAreaHigh,
          valueAreaLow: prof.valueAreaLow,
          ibHigh: prof.ibHigh,
          ibLow: prof.ibLow,
          totalTpos: prof.totalTpos,
          bins: prof.bins,
          periods: prof.periods.slice(-40),
        })
      }

      // Tick chart: N price observations per bar. Real sub-candle ticks from
      // the sidecar's 100ms capture buffer when LIVE and filled enough,
      // otherwise 5s candle closes as pseudo-ticks - getTickSeries' honest
      // dataSource contract, surfaced verbatim.
      if (path === '/mood') {
        // IQ Option traders sentiment (share on CALL / PUT) for a pair: latest + recorded history; &hist=0 leaves the history out
        const asset = (q.get('asset') ?? market.activeAsset).toUpperCase()
        const mood = kernel.context().use<MoodService>('mood')
        mood.ensure(asset)
        const got = await mood.pull(asset)
        const h = mood.history(asset)
        const last = h[h.length - 1]
        if (!got && !last) return json(200, { ok: false, asset, error: market.mode === 'live' ? 'no sentiment yet for this pair - the sidecar subscribes on first request, retry in ~10 seconds' : 'trader sentiment needs the live IQ Option session (SIM has none)' })
        const call = got?.call ?? last!.call
        return json(200, { ok: true, asset, call, put: 100 - call, ts: got?.ts ?? last!.t, samples: h.length, ...(q.get('hist') === '0' ? {} : { history: h.slice(-600).map((x) => [x.t, x.call]) }) })
      }
      if (path === '/tick_collect') {
        // pairs whose ticks are collected + archived around the clock (every pair you open joins; 16 max, 14 days after last use). ?asset=X&on=0 drops one.
        const fp = kernel.context().use<OtcFootprintService>('otcFootprint')
        const a = q.get('asset')
        if (a) { if (q.get('on') === '0') fp.dropCollect(a); else fp.noteCollect(a) }
        return json(200, { ok: true, collecting: fp.collectList() })
      }
      if (path === '/ticks') {
        const asset = q.get('asset') ?? market.activeAsset
        const perRaw = Number(q.get('per'))
        // HISTORY: the footprint collector merges the sqlite tick archive (survives restarts) with everything captured since, up to 60k ticks - the same way candles show what already happened.
        // The sidecar's own buffer only holds the last few thousand, so it stays the fallback for pairs with no collected history yet.
        let { points, dataSource } = await market.getTickSeries(asset)
        try {
          const hist = (await kernel.context().use<OtcFootprintService>('otcFootprint').ensure(asset, true)).map((x) => ({ time: x.ts / 1000, price: x.price }))
          if (hist.length >= 20 && (hist.length > points.length || dataSource !== 'tick')) { points = hist; dataSource = 'tick' }
        } catch { /* collector not loaded - sidecar buffer only */ }
        const r = tickBars(points, { per: Number.isFinite(perRaw) && perRaw >= 2 ? perRaw : undefined, dataSource })
        return json(200, {
          ok: true,
          asset,
          feed: market.mode,
          dataSource: r.dataSource,
          per: r.per,
          perRule: r.perRule,
          timeRule: r.timeRule,
          points: points.length,
          count: r.bars.length,
          bars: r.bars.slice(-(Number(q.get('bars')) > 0 ? Math.min(5000, Number(q.get('bars'))) : 2000)),
          note: r.dataSource === 'candle' ? 'pseudo-ticks = 5s candle closes (no raw tick buffer available) - NOT raw tick data' : 'real broker price changes from the 100ms capture buffer (coalescing bounded by poll rate)',
        })
      }

      // Candlestick pattern detection on the TICK chart - per direct
      // instruction ("lets build a panel for detecting candle pattern on
      // tick chart"). Same tick-bar construction /ticks itself uses
      // (tickBars() over market.getTickSeries()'s honest tick/candle-
      // fallback feed), then detectTickPatterns() (analytics/
      // tickpatterns.ts) runs the SAME detectPatterns() library every other
      // pattern surface in this OS uses - just against tick-bars instead of
      // time-candles, so a formation that only resolves inside one time-
      // candle (invisible to every candle-timeframe pattern scan) still
      // gets caught here.
      if (path === '/tick_patterns') {
        const asset = q.get('asset') ?? market.activeAsset
        const perRaw = Number(q.get('per'))
        const lookbackRaw = Number(q.get('lookback'))
        const { points, dataSource } = await market.getTickSeries(asset)
        const r = tickBars(points, { per: Number.isFinite(perRaw) && perRaw >= 2 ? perRaw : undefined, dataSource })
        const lookback = Number.isFinite(lookbackRaw) && lookbackRaw >= 1 ? Math.min(Math.round(lookbackRaw), 40) : 8
        const hits = detectTickPatterns(r.bars, lookback)
        return json(200, {
          ok: true,
          asset,
          feed: market.mode,
          dataSource: r.dataSource,
          per: r.per,
          perRule: r.perRule,
          barCount: r.bars.length,
          lookback,
          hits,
          note:
            r.dataSource === 'candle'
              ? 'pseudo-ticks = 5s candle closes (no raw tick buffer available) - patterns here reflect THAT resolution, not raw ticks'
              : 'scanned over real broker tick bars - a hit can complete and resolve faster than any time-candle (1m, 5m, ...) would ever show it',
        })
      }

      // IV vs HV: annualized rolling realized vol (real math) against the
      // payout-implied breakeven probability (the honest IV-ANALOG here - a
      // true option-market IV is not recoverable from a single ATM payout;
      // see analytics/ivhv.ts for why the classic inversion has no solution).
      if (path === '/iv_hv') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const limit = Math.min(Number(q.get('limit') ?? 400), 1000)
        const candles = market.getCandles(asset, t, limit, true)
        const hv = hvSeries(candles, { window: Math.round(Number(q.get('window') ?? 20)) || 20 })
        // observed payout samples (accrues live, resets on restart)
        const hist = market.getPayoutHistory(asset).slice(-500)
        const payoutNow = market.payoutFor(asset, 'binary')
        let ivSeries = hist.map((s) => ({ time: s.t, payout: s.payout, breakevenPct: ivFromPayout(s.payout).breakevenPct }))
        let ivSource: 'observed' | 'current' | 'none' = 'observed'
        if (ivSeries.length === 0) {
          if (Number.isFinite(payoutNow) && payoutNow > 0) {
            ivSeries = [{ time: Date.now() / 1000, payout: payoutNow, breakevenPct: ivFromPayout(payoutNow).breakevenPct }]
            ivSource = 'current'
          } else {
            ivSource = 'none'
          }
        } else {
          // fold the current quote in when it moved past the last sample
          const lastP = ivSeries[ivSeries.length - 1].payout
          if (Number.isFinite(payoutNow) && payoutNow > 0 && Math.abs(payoutNow - lastP) > 1e-9) {
            ivSeries.push({ time: Date.now() / 1000, payout: payoutNow, breakevenPct: ivFromPayout(payoutNow).breakevenPct })
          }
        }
        return json(200, {
          ok: true,
          asset,
          tf: t,
          feed: market.mode,
          closedOnly: true,
          hv: hv.series,
          hvNow: hv.hvNow,
          annualization: hv.annualization,
          iv: ivSeries,
          ivSource,
          ivRule: ivFromPayout(payoutNow).rule,
          realizedUpProbPct: realizedUpProb(candles, 100),
        })
      }

      // Randomness audit: descriptive statistics on the raw price feed
      // itself (step size, return volatility/skew/kurtosis, update cadence)
      // - a feed-behavior characterization, not a prediction tool. Uses
      // real sub-candle ticks when the sidecar's buffer has enough samples,
      // otherwise falls back to the finest candle resolution ('5s') and
      // says so via dataSource.
      if (path === '/randomness_audit') {
        const asset = q.get('asset') ?? market.activeAsset
        const { points, dataSource } = await market.getTickSeries(asset)
        const stepStats = computeStepStats(points)
        const intervalStats = computeIntervalStats(points)
        return json(200, { ok: true, asset, dataSource, stepStats, intervalStats })
      }

      // ---------- OTC defense: GET reads (run is POST-only) ----------
      if (path === '/otc_status') {
        const guard = kernel.context().use<OtcGuardService>('otcGuard')
        const asset = q.get('asset') ?? market.activeAsset
        const strategyKey = q.get('strategy') ?? 'confluence-core'
        return json(200, { ok: true, ...guard.statusFor(asset, strategyKey) })
      }

      // ---------- OTC anchor clock: per-pair fingerprint + daily re-anchor schedule + live window state ----------
      // The research (Dec 2026): every OTC pair re-anchors ONCE A DAY at a fixed UTC minute (jump-bar open; feed dark the ~300s before it). The
      // clock is perfectly predictable in TIME and nothing else - the jump direction is a coin flip - so trade AROUND the anchor, never through it.
      //   /otc_clock?asset=EURUSD-OTC  one pair's full row (fingerprint, learned slots + measured prior, state, minsToAnchor)
      //   /otc_clock                   every open OTC pair's clock, compact
      if (path === '/otc_clock') {
        const watch = kernel.context().use<OtcWatchService>('otcwatch')
        const asset = q.get('asset')
        if (asset) return json(200, { ok: true, ...watch.read(asset, q.get('force') === '1') })
        const rows = watch.board().map((r) => ({ asset: r.asset, ok: r.ok, verdict: r.fingerprint?.verdict ?? null, score: r.fingerprint?.generatorScore ?? null,
          annVolPct: r.fingerprint?.annVolPct ?? null, anchorMinute: r.anchorMinute ?? null, anchorSource: r.anchorSource ?? 'none',
          slotDays: r.slots[0]?.days ?? 0, slotAbsPct: r.slots[0]?.meanAbsPct ?? null, state: r.state ?? 'unknown', minsToAnchor: r.minsToAnchor ?? -1 }))
        return json(200, { ok: true, pairs: rows, note: 'state = open | pre (M-15..M-5) | blackout (M-5..M, feed dark) | jump (M..M+5, coin flip) | unknown - M = jump-bar open minute UTC; Lagos = UTC+1' })
      }

      if (path === '/otc_verdicts') {
        const guard = kernel.context().use<OtcGuardService>('otcGuard')
        return json(200, { ok: true, verdicts: guard.listVerdicts(Math.min(Number(q.get('limit') ?? 50), 200)) })
      }

      if (path === '/otc_config') {
        const guard = kernel.context().use<OtcGuardService>('otcGuard')
        return json(200, { ok: true, config: guard.getConfig() })
      }

      // ---------- soak report: a supervised paper-trading run health summary ----------
      // Built entirely from data the app ALREADY persists (positions, alerts,
      // otc_verdicts) - no separate event-capture plumbing. Alerts are the
      // one place that already carries structured-enough text for standdown
      // reasons, settlement-stall warnings and the chartsignals family
      // agree/total detail (see os-mode.ts's standDown()/emit() and
      // execution.ts's lastLiveError) - rather than add a second logging path,
      // this just parses those known message shapes. Anything genuinely not
      // tracked anywhere (e.g. total otcGuard.check() CONSULTS, as opposed to
      // the ones that blocked and therefore stood down - a logged event) is
      // reported with dataAvailable:false instead of a fabricated zero.
      if (path === '/soak_report') {
        const store = kernel.context().use<{
          listPositionsSince: (sinceTs: number, limit?: number) => Position[]
          listAlertsSince: (sinceTs: number, limit?: number) => { ts: number; level: string; message: string }[]
          listOtcVerdictsSince: (sinceTs: number, limit?: number) => { asset: string; strategyKey: string; verdict: string; ts: number }[]
        }>('storeRaw')
        const guard = kernel.context().use<OtcGuardService>('otcGuard')

        const sinceMs = Math.max(0, Number(q.get('sinceMs') ?? 24 * 60 * 60 * 1000))
        const nowMs = Date.now()
        const sinceTs = Math.floor((nowMs - sinceMs) / 1000)
        const nowTs = Math.floor(nowMs / 1000)

        const positions = store.listPositionsSince(sinceTs)
        const alerts = store.listAlertsSince(sinceTs)
        const otcVerdicts = store.listOtcVerdictsSince(sinceTs)

        // ---- trade counts ----
        const AUTOTRADER_NOTE = 'auto:os-trader'
        const autoPositions = positions.filter((p) => p.note === AUTOTRADER_NOTE)
        const byMode = { paper: 0, live: 0 }
        const byOutcome = { won: 0, lost: 0, push: 0, open: 0, closed: 0 }
        const bySource: Record<string, number> = {}
        for (const p of autoPositions) {
          if (p.mode === 'live') byMode.live++
          else byMode.paper++
          const st = p.status as 'open' | 'won' | 'lost' | 'push' | 'closed'
          if (byOutcome[st] !== undefined) byOutcome[st]++
          const key = p.strategy || 'unknown'
          bySource[key] = (bySource[key] ?? 0) + 1
        }

        // ---- settlement health ----
        const stillAwaiting = alerts.filter((a) => a.message.includes('still awaiting IQ confirmation'))
        const noOrderIdSettled = alerts.filter((a) => a.message.includes('NO broker order id'))
        const sessionLost = alerts.filter((a) => a.message.includes('IQ session lost'))
        const brokerLookupFailing = alerts.filter((a) => a.message.includes('broker lookup failing'))
        const errorAlerts = alerts.filter((a) => a.level === 'warn' || a.level === 'danger')
        // positions still open well past their expected settlesAt right now
        // (a "stuck" symptom worth flagging even if no alert fired yet this tick)
        const STALE_OPEN_SEC = 180
        const stuckOpen = positions.filter(
          (p) => p.status === 'open' && p.settlesAt !== undefined && nowTs - p.settlesAt > STALE_OPEN_SEC,
        )

        // ---- OTC guard activity ----
        const otcBlocked = alerts.filter((a) => a.message.includes('OTC defense:'))
        const verdictsByResult = { robust: 0, weak: 0, failed: 0 }
        for (const v of otcVerdicts) {
          if (v.verdict === 'robust' || v.verdict === 'weak' || v.verdict === 'failed') verdictsByResult[v.verdict]++
        }

        // ---- chartsignals activity ----
        const chartTrades = autoPositions.filter((p) => p.strategy === 'chartsignals-vote')
        const familyMatches: { agree: number; total: number }[] = []
        const familyRe = /(\d+)\/(\d+) independent chart methodologies agree/g
        for (const a of alerts) {
          let m: RegExpExecArray | null
          familyRe.lastIndex = 0
          while ((m = familyRe.exec(a.message))) familyMatches.push({ agree: Number(m[1]), total: Number(m[2]) })
        }
        const chartsignals =
          familyMatches.length > 0
            ? {
                dataAvailable: true,
                tradeCount: chartTrades.length,
                samples: familyMatches.length,
                avgAgree: Math.round((familyMatches.reduce((s, f) => s + f.agree, 0) / familyMatches.length) * 10) / 10,
                avgTotal: Math.round((familyMatches.reduce((s, f) => s + f.total, 0) / familyMatches.length) * 10) / 10,
                avgAgreePct:
                  Math.round(
                    (familyMatches.reduce((s, f) => s + f.agree / f.total, 0) / familyMatches.length) * 1000,
                  ) / 10,
              }
            : { dataAvailable: false, tradeCount: chartTrades.length, note: 'no chartsignals-sourced trades fired in this window yet' }

        // ---- standdown reason frequency ----
        const standDownRe = /\[AUTO-TRADER\] standing down: (.+)$/
        const standDownCounts = new Map<string, number>()
        for (const a of alerts) {
          const m = standDownRe.exec(a.message)
          if (!m) continue
          const reason = m[1].trim()
          standDownCounts.set(reason, (standDownCounts.get(reason) ?? 0) + 1)
        }
        const standdowns = [...standDownCounts.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count)

        return json(200, {
          ok: true,
          sinceMs,
          sinceTs,
          generatedAt: nowMs,
          alertsInWindow: alerts.length,
          trades: {
            dataAvailable: true,
            total: autoPositions.length,
            nonAutoTraderPositions: positions.length - autoPositions.length,
            byMode,
            byOutcome,
            bySource,
          },
          settlement: {
            dataAvailable: true,
            stillAwaitingIqConfirmationCount: stillAwaiting.length,
            recentStillAwaiting: stillAwaiting.slice(-10).reverse(),
            stuckOpenPositions: stuckOpen.map((p) => ({ id: p.id, asset: p.asset, settlesAt: p.settlesAt, secondsPastExpiry: nowTs - (p.settlesAt ?? nowTs) })),
            noBrokerOrderIdSettledCount: noOrderIdSettled.length,
            iqSessionLostCount: sessionLost.length,
            brokerLookupFailingCount: brokerLookupFailing.length,
            errorAlertCount: errorAlerts.length,
          },
          otcGuard: {
            dataAvailable: true,
            policy: guard.getConfig().policy,
            blockedCount: otcBlocked.length,
            consultedCount: null,
            consultedCountAvailable: false,
            consultedCountNote: 'otcGuard.check() does not currently persist every consult - only its blocks (which stand the auto-trader down, logged above) and full walk-forward verdict runs are recorded',
            verdictRunsInWindow: otcVerdicts.length,
            verdictsByResult,
          },
          chartsignals,
          standdowns,
        })
      }

      // OTC FEED FORENSICS - the fair-coin drift probe. The placebo trial
      // (above) can never see a persistent drift: its synthetic twins
      // inherit the pair's own return pool, so drift is calibrated away by
      // construction. This route asks the complementary question directly:
      // does the candle direction deviate from 50/50, and is that deviation
      // PERSISTENT (hour after hour)? A drifting OTC feed is the one place
      // where "predict the next move" has an honest yes answer - and the
      // drift-follower rule that exploits it needs THIS test + a
      // drift-neutral placebo run, not TA.
      if (path === '/otc_forensics') {
        const asset = q.get('asset') ?? market.activeAsset
        const tfv = (q.get('tf') ?? '1m') as Timeframe
        const limit = Math.max(300, Math.min(5000, Number(q.get('limit') ?? 2000)))
        // FORENSICS MUST READ THE BROKER'S OWN FEED: kernel memory can hold
        // sim-seeded history for never-watched assets (fresh boot = sim feed
        // until adoption), which would poison the probe. Honest chain:
        // live sidecar pull > passive harvest archive (recorded REAL live
        // feed, minutes fresh via the harvester's live thread) > memory.
        let dataSource: 'sidecar' | 'harvest' | 'active-feed'
        let candles = await market.fetchSidecarCandles(asset, tfv, limit)
        dataSource = 'sidecar'
        if (candles.length < 300) {
          candles = loadOtcHarvest(asset, limit)
          dataSource = 'harvest'
        }
        if (candles.length < 300) {
          candles = market.getCandles(asset, tfv, limit)
          dataSource = 'active-feed'
        }
        if (candles.length < 300) {
          return json(400, { ok: false, error: `thin history on ${asset} ${tfv} (${candles.length} candles) - warm the feed first (open the chart, log into IQ, or run the otc harvester)` })
        }
        const n = candles.length
        // TRANSITION CENSUS - flat-aware by design. An all-transitions up-rate
        // confounds the FLAT-CANDLE MASS with drift: a feed where 17.8% of
        // closes don't move (BONKUSD-OTC's 5e-6 grid) and decided moves are a
        // perfect 50/50 coin still reads "up-rate 41%, z -7" vs the naive
        // 50% bar. That false drift then flows into the tradeable backtest as
        // flat=push (EV 0), not a win - the majority side wins only ~41% and
        // LOSES at 0.82 payout. Directional drift must therefore be measured
        // on DECIDED transitions only (up vs down among non-flats).
        let upT = 0
        let downT = 0
        let flatT = 0
        for (let i = 1; i < n; i++) {
          const d = candles[i].close - candles[i - 1].close
          if (d > 0) upT++
          else if (d < 0) downT++
          else flatT++
        }
        const T = n - 1
        const upCC = upT / T
        const flatRate = flatT / T
        const dec = upT + downT
        const decUp = upT / Math.max(1, dec)
        const upOC = candles.filter((c) => c.close > c.open).length / n
        const z = (r: number, m: number) => (r - 0.5) / Math.sqrt(0.25 / m)
        const zCC = z(upCC, T) // all-transitions z - KEPT FOR CONTINUITY ONLY, flat-confounded
        const zDec = z(decUp, dec) // THE honest directional test
        const zOC = z(upOC, n)
        // rolling regime: last 500 candles, decided-only
        const roll = candles.slice(-500)
        let rollUp = 0
        let rollDown = 0
        for (let i = 1; i < roll.length; i++) {
          const d = roll[i].close - roll[i - 1].close
          if (d > 0) rollUp++
          else if (d < 0) rollDown++
        }
        const rollDec = rollUp + rollDown
        const upRoll = rollUp / Math.max(1, rollDec)
        const zRoll = z(upRoll, Math.max(1, rollDec))
        // hourly persistence: per-hour DECIDED-side z's, sign consistency
        const byHour = new Map<number, { up: number; down: number }>()
        for (let i = 1; i < n; i++) {
          const d = candles[i].close - candles[i - 1].close
          if (d === 0) continue
          const h = Math.floor(candles[i].time / 3600)
          const b = byHour.get(h) ?? { up: 0, down: 0 }
          if (d > 0) b.up++
          else b.down++
          byHour.set(h, b)
        }
        const hours = [...byHour.entries()].filter(([, b]) => b.up + b.down >= 30)
        const hz = hours.map(([, b]) => z(b.up / (b.up + b.down), b.up + b.down))
        // 60-candle hours only give a true 0.41-drift hourly z ~ -1.4, so an
        // 'extreme hour' bar of 2.0 would never fire - judge persistence by
        // SIGN CONSISTENCY across hours, not per-hour extremity
        const negFrac = hz.filter((v) => v < 0).length / Math.max(1, hz.length)
        const posFrac = 1 - negFrac
        const consistent = hz.length >= 8 && (negFrac >= 0.6 || posFrac >= 0.6)
        // dominant price grid: the COARSEST candidate covering >=95% of
        // closes (finest-first would always match a dust-level grid)
        let grid = 0
        let gridCov = 0
        for (const g of [1e-3, 5e-4, 2e-4, 1e-4, 5e-5, 2e-5, 1e-5, 5e-6, 2e-6, 1e-6]) {
          const cov = candles.filter((c) => Math.abs(Math.round(c.close / g) * g - c.close) < 1e-9).length / n
          if (cov >= 0.95) {
            grid = g
            gridCov = cov
            break
          }
        }
        // FEED AUTHENTICITY - vol-memory fingerprint (Task 53 contrast).
        // Real markets carry volatility clustering (|r| autocorr ~0.25,
        // Ljung-Box p ~ 0) and session rhythm; the OTC generator emits IID
        // steps (|r| acf ~ 0.003-0.007, LB p > 0.3, flat hourly profile).
        // This detector FIRED on real EURUSD/GBPUSD (LB p~0, runs-z +3.3)
        // and stayed silent on OTC - a VALIDATED synthetic-feed tell. It is
        // a descriptive diagnostic, NOT a trade gate (edge verdicts gate);
        // it tells you what kind of feed you are on, and would instantly
        // flag a generator upgrade (vol memory appearing where there was
        // none). Math: LB Q = N(N+2) * sum(rho_k^2/(N-k)), chi2(10) p-value
        // via Wilson-Hilferty normal approx + Abramowitz-Stegun erf.
        const absSteps: number[] = []
        for (let i = 1; i < n; i++) absSteps.push(Math.abs(candles[i].close - candles[i - 1].close))
        const NA = absSteps.length
        const mA = absSteps.reduce((s, v) => s + v, 0) / Math.max(1, NA)
        const dev = absSteps.map((v) => v - mA)
        const c0 = dev.reduce((s, v) => s + v * v, 0)
        const rho = (k: number) =>
          c0 > 0 ? dev.slice(k).reduce((s, v, i) => s + v * dev[i], 0) / c0 : 0
        const acf1 = rho(1)
        let Q = 0
        for (let k = 1; k <= 10; k++) {
          const rk = rho(k)
          Q += (rk * rk) / (NA - k)
        }
        Q = NA * (NA + 2) * Q
        const whZ = (Qv: number, k: number) =>
          (Math.cbrt(Qv / k) - (1 - 2 / (9 * k))) / Math.sqrt(2 / (9 * k))
        const phi = (x: number) => {
          const t = 1 / (1 + 0.2316419 * Math.abs(x))
          const poly =
            t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))))
          const cdf = 1 - poly * Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI)
          return x >= 0 ? cdf : 1 - cdf
        }
        const lbP = Math.max(0, Math.min(1, 1 - phi(whZ(Q, 10))))
        // hourly |step| profile spread (session rhythm proxy, context only)
        const byHourVol = new Map<number, { s: number; c: number }>()
        for (let i = 1; i < n; i++) {
          const h = Math.floor(candles[i].time / 3600)
          const b = byHourVol.get(h) ?? { s: 0, c: 0 }
          b.s += Math.abs(candles[i].close - candles[i - 1].close)
          b.c++
          byHourVol.set(h, b)
        }
        const hourVols = [...byHourVol.values()].filter((b) => b.c >= 30).map((b) => b.s / b.c)
        let hourSpread = 0
        if (hourVols.length >= 8) {
          const sorted = [...hourVols].sort((a, b) => a - b)
          const p01 = sorted[Math.floor(sorted.length * 0.01)]
          const p99 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99))]
          hourSpread = p01 > 0 ? p99 / p01 : 0
        }
        // Verdict rule (calibrated on the Task 53 contrast, n=31k): real
        // feeds read |r| acf1 0.24+ (10-sigma above zero), OTC pairs read
        // 0.004-0.028 - inside the +-0.045 noise floor at the kernel's
        // n~2000 window. LB p is REPORTED but does not gate: the joint
        // 10-lag test is fragile at n~2000 (marginal 0.02-0.05 pops are
        // expected noise); the lag-1 acf against the 0.05 floor is the
        // robust separator at this scale.
        const authenticity =
          acf1 >= 0.1 && lbP <= 0.01
            ? 'real-like'
            : Math.abs(acf1) <= 0.05
              ? 'synthetic-like'
              : 'inconclusive'
        // Drift verdict: DECIDED-side z (flat-aware), rolling agreement +
        // hourly sign consistency. The all-transitions zCC is reported for
        // transparency but deliberately NOT used for the verdict.
        const drift =
          Math.abs(zDec) >= 4 && Math.sign(zRoll) === Math.sign(zDec) && consistent
            ? zDec < 0 ? 'drift_down' : 'drift_up'
            : Math.abs(zDec) >= 2.5 ? 'suggestive' : 'none'
        const breakeven = 100 / 1.82 // worst-case payout 0.82 -> win rate needed
        return json(200, {
          ok: true,
          asset, tf: tfv, n, dataSource,
          upRateClose: +upCC.toFixed(4), zClose: +zCC.toFixed(2),
          flatRate: +flatRate.toFixed(4),
          decided: { share: +(dec / T).toFixed(4), upRate: +decUp.toFixed(4), z: +zDec.toFixed(2) },
          upRateOpen: +upOC.toFixed(4), zOpen: +zOC.toFixed(2),
          rolling500: { upRate: +upRoll.toFixed(4), z: +zRoll.toFixed(2) },
          persistence: { hours: hours.length, negFrac: +negFrac.toFixed(2), posFrac: +posFrac.toFixed(2), consistent },
          lattice: { grid, gridCov: +gridCov.toFixed(4) },
          authenticity: {
            absAcf1: +acf1.toFixed(4),
            ljungBoxP: +lbP.toFixed(4),
            nAbs: NA,
            hourSpread: +hourSpread.toFixed(2),
            verdict: authenticity,
          },
          drift,
          summary:
            drift === 'drift_down' || drift === 'drift_up'
              ? `PERSISTENT ${drift === 'drift_down' ? 'DOWN' : 'UP'} drift on DECIDED moves: ${(decUp * 100).toFixed(1)}% of non-flat transitions settle ${drift === 'drift_down' ? 'down' : 'up'} (z ${zDec.toFixed(1)} over ${dec} decided), rolling-500 agrees, hourly signs ${Math.max(negFrac, posFrac) * 100 | 0}% consistent. Flat mass here is ${(flatRate * 100).toFixed(1)}% - all-transitions up-rate ${(upCC * 100).toFixed(1)}% OVERSTATES the lean. A drift-following rule bets the majority side of DECIDED moves; re-probe each session - generator regimes can end without notice.`
              : drift === 'suggestive'
                ? `Mild decided-side ${zDec < 0 ? 'down' : 'up'} lean (z ${zDec.toFixed(1)} over ${dec} decided moves) - not persistent enough to trade; keep monitoring. Flat rate ${(flatRate * 100).toFixed(1)}%; all-transitions up-rate ${(upCC * 100).toFixed(1)}% (z ${zCC.toFixed(1)}) is flat-confounded, do not trade on it alone.`
                : `No flat-aware directional drift: decided moves split ${(decUp * 100).toFixed(1)}/${((1 - decUp) * 100).toFixed(1)} (z ${zDec.toFixed(1)} over ${dec} decided) - the ${breakeven.toFixed(1)}% breakeven at 0.82 payout is out of reach. Flat rate ${(flatRate * 100).toFixed(1)}% explains the raw up-rate ${(upCC * 100).toFixed(1)}%: flats make a fair coin read as drift. ${Math.abs(zCC) >= 2.5 && Math.abs(zDec) < 2.5 ? 'The naive all-transitions test WOULD have flagged this pair - that flag was the flat-mass artifact.' : ''}`,
          testedAt: Math.floor(Date.now() / 1000),
        })
      }

      // ---------- OTC TWIN (Task 54): the recovered broker generator, ours ----------
      // Tasks 52+53 reverse-engineered the OTC engine's statistical spec:
      // iid near-Gaussian steps, fair-coin signs, per-pair sigma, decimal
      // lattice, CSPRNG-class ordering, NO vol clustering / session rhythm /
      // bid-ask bounce. This endpoint IMPLEMENTS that spec, calibrated to the
      // pair's own feed - the honest "works like them": a stream that is the
      // same statistical animal as the broker's. Any strategy showing "edge"
      // on the twin is by definition an artifact; edge on the real feed that
      // cannot beat this twin's placebo distribution is the same thing. The
      // twin MUST self-test synthetic-like - if the REAL feed ever stops
      // reading that way, the broker changed generators and the prediction
      // case re-opens with new evidence. Full story: src/analytics/otcTwin.ts.
      if (path === '/otc_twin') {
        const asset = q.get('asset') ?? market.activeAsset
        const tfv = (q.get('tf') ?? '1m') as Timeframe
        const nTwin = Math.max(50, Math.min(5000, Number(q.get('n') ?? 500)))
        const payout = Math.max(0.1, Math.min(1.5, Number(q.get('payout') ?? 0.82)))
        // calibrate from the pair's own OTC feed via the SAME honest chain as
        // forensics (sidecar live > harvest archive > kernel memory)
        let dataSource: 'sidecar' | 'harvest' | 'active-feed'
        let src = await market.fetchSidecarCandles(asset, tfv, 2000)
        dataSource = 'sidecar'
        if (src.length < 300) {
          src = loadOtcHarvest(asset, 2000)
          dataSource = 'harvest'
        }
        if (src.length < 300) {
          src = market.getCandles(asset, tfv, 2000)
          dataSource = 'active-feed'
        }
        if (src.length < 300) {
          return json(400, { ok: false, error: `thin history on ${asset} ${tfv} (${src.length} candles) - warm the feed first` })
        }
        const params = estimateTwinParams(src)
        if (!params) {
          return json(400, { ok: false, error: 'could not calibrate twin (degenerate steps or lattice on this pair)' })
        }
        // seed=<int> switches to mulberry32 for an AUDITABLE (reproducible)
        // run; default is CSPRNG-class, matching the broker's security class
        const seedRaw = q.get('seed')
        const seed = seedRaw !== null && seedRaw !== '' ? Math.abs(Math.floor(Number(seedRaw))) || 1 : undefined
        const twin = generateOtcTwin(params, nTwin, tfSeconds(tfv), { seed })
        // THE payout math that owns this market (no signal can):
        // breakeven win rate = 1/(1+payout); a fair coin's EV = (payout-1)/2
        const breakeven = 1 / (1 + payout)
        const fairEv = (payout - 1) / 2
        return json(200, {
          ok: true,
          asset, tf: tfv,
          spec: 'iid near-Gaussian steps; fair-coin signs; per-pair sigma; decimal lattice; CSPRNG-class ordering; NO vol clustering / session structure / bid-ask bounce (recovered in Tasks 52+53)',
          calibration: {
            dataSource,
            sourceN: params.sourceN,
            p0: params.p0,
            sigmaPerStep: +params.sigmaPerStep.toPrecision(6),
            lattice: params.lattice,
            sourceFlatRate: +params.flatRate.toFixed(4),
            stallProb: +params.stallProb.toFixed(4),
            meanAbsStep: +params.meanAbsStep.toPrecision(6),
          },
          rngMode: twin.rngMode,
          seed: twin.seed,
          selfTest: twin.selfTest,
          twin: twin.candles,
          evMath: {
            payout,
            breakevenWinRate: +breakeven.toFixed(4),
            fairCoinEvPerUnitStake: +fairEv.toFixed(4),
            note: `A fair coin wins 50% < ${(breakeven * 100).toFixed(1)}% breakeven at ${payout} payout -> EV ${(fairEv * 100).toFixed(1)}%/trade. On an iid feed no signal exists; the only reliable winner is the payout spread itself (the house).`,
          },
        })
      }

      // Volume / quote probe: what IQ's candle `volume` actually is, and whether the live quotes carry a usable bid/ask. Per 1m candle it sets the candle volume against the number of quote
      // changes our tick buffer holds for that minute (correlation + ratio), against the candle's range, and reports bid/ask coverage, the mean spread and how often price sits at the mid.
      // Run it on a live pair a few minutes after the buffer filled:  GET /vol_probe?asset=EURUSD&minutes=60
      if (path === '/vol_probe') {
        try {
          const fp = kernel.context().use<OtcFootprintService>('otcFootprint')
          const asset = String(q.get('asset') ?? market.activeAsset)
          const minutes = Math.max(10, Math.min(240, Number(q.get('minutes') ?? 60)))
          const candles = market.getCandlesDeep(asset, '1m' as Timeframe, minutes + 2, true).slice(-minutes - 1, -1)
          const ticks = fp.historyFor(asset)
          const rows: { t: number; vol: number; ticks: number; quoted: number; range: number }[] = []
          for (const c of candles) {
            const a = c.time * 1000, e = a + 60_000
            let n = 0, qn = 0
            for (const t of ticks) { if (t.ts >= a && t.ts < e) { n++; if (Number.isFinite((t as { bid?: number }).bid)) qn++ } }
            rows.push({ t: c.time, vol: Number(c.volume ?? 0), ticks: n, quoted: qn, range: c.high - c.low })
          }
          const corr = (xs: number[], ys: number[]): number | null => {
            const n = xs.length; if (n < 5) return null
            const mx = xs.reduce((s, v) => s + v, 0) / n, my = ys.reduce((s, v) => s + v, 0) / n
            let sxy = 0, sxx = 0, syy = 0
            for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2 }
            return sxx > 0 && syy > 0 ? Math.round((sxy / Math.sqrt(sxx * syy)) * 1000) / 1000 : null
          }
          const cov = rows.filter((r) => r.ticks > 0)
          const ratios = cov.filter((r) => r.vol > 0).map((r) => r.vol / r.ticks).sort((a, b) => a - b)
          const recent = ticks.slice(-3000)
          const quoted = recent.filter((t) => Number.isFinite((t as { bid?: number }).bid) && Number.isFinite((t as { ask?: number }).ask)) as { price: number; bid: number; ask: number }[]
          let atMid = 0, atAsk = 0, atBid = 0, spreadSum = 0
          for (const t of quoted) {
            const sp = t.ask - t.bid; spreadSum += sp
            const pos = sp > 0 ? (t.price - t.bid) / sp : 0.5
            if (Math.abs(pos - 0.5) <= 0.05) atMid++
            else if (pos >= 0.75) atAsk++
            else if (pos <= 0.25) atBid++
          }
          // do bid and ask move INDEPENDENTLY? (only the bid changed = a buyer raised it, only the ask changed = a seller lowered it) - the blink reads need this
          let bothMove = 0, bidOnly = 0, askOnly = 0
          for (let i = 1; i < quoted.length; i++) {
            const db = quoted[i].bid !== quoted[i - 1].bid, da = quoted[i].ask !== quoted[i - 1].ask
            if (db && da) bothMove++
            else if (db) bidOnly++
            else if (da) askOnly++
          }
          const moves = bothMove + bidOnly + askOnly
          const verdict = cov.length < 10 ? 'not enough overlapping minutes yet - wait for the tick buffer to fill' : (corr(cov.map((r) => r.vol), cov.map((r) => r.ticks)) ?? 0) >= 0.8 ? 'volume tracks the quote-change count closely: it is most likely a TICK COUNT' : (corr(cov.map((r) => r.vol), cov.map((r) => r.ticks)) ?? 0) >= 0.5 ? 'volume partly follows the quote-change count (our buffer drops same-price quotes, so a tick-count source can look like this)' : 'volume does NOT follow the quote count: it may be a different measure (real size or another feed)'
          return json(200, {
            ok: true, asset, minutes: rows.length, overlapMinutes: cov.length, verdict,
            corrVolumeVsTicks: corr(cov.map((r) => r.vol), cov.map((r) => r.ticks)),
            corrVolumeVsRange: corr(rows.map((r) => r.vol), rows.map((r) => r.range)),
            corrTicksVsRange: corr(rows.map((r) => r.ticks), rows.map((r) => r.range)),
            medianVolPerTick: ratios.length ? Math.round(ratios[Math.floor(ratios.length / 2)] * 100) / 100 : null,
            quotes: { sample: recent.length, withBidAsk: quoted.length, meanSpread: quoted.length ? spreadSum / quoted.length : null, shareAtMid: quoted.length ? Math.round((atMid / quoted.length) * 1000) / 1000 : null, shareAtAsk: quoted.length ? Math.round((atAsk / quoted.length) * 1000) / 1000 : null, shareAtBid: quoted.length ? Math.round((atBid / quoted.length) * 1000) / 1000 : null },
            quoteMoves: { changes: moves, bothMove, bidOnly, askOnly, shareIndependent: moves ? Math.round(((bidOnly + askOnly) / moves) * 1000) / 1000 : null },
            rows: rows.slice(-30),
          })
        } catch (err) {
          return json(500, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // OTC Micro-Tick Velocity Footprint: per-minute price-row matrix of
      // up/down tick speeds, velocity delta, speed ratio, POC cluster
      // stagnation and the divergence/exhaustion reads. GET for the chart,
      // POST for copilot/tools.
      if (path === '/otc_footprint') {
        const fp = kernel.context().use<OtcFootprintService>('otcFootprint')
        const asset = q.get('asset') ?? market.activeAsset
        const minutes = Math.max(1, Math.min(240, Number(q.get('minutes') ?? 30)))
        const bucketSec = Math.max(5, Math.min(3600, Number(q.get('bucketSec') ?? 60)))
        return json(200, { ok: true, ...(await fp.footprint(asset, { minutes, bucketSec })) })
      }

      // Frontend-for-the-4-new-engines sweep: /outcome_memory and
      // /pulse_bars - the 2 new chart engines that can't be rendered from
      // already-fetched candles (Historical Outcome Memory needs a deep
      // candle search; Pulse-Vector needs the live tick buffer), so each
      // needs its own kernel route - same GET-for-the-chart precedent as
      // /otc_footprint above.
      if (path === '/outcome_memory') {
        try {
          const asset = String(q.get('asset') ?? market.activeAsset)
          const tfv = (q.get('tf') ?? '1m') as Timeframe
          const expiryBars = q.get('expiryBars') ? Number(q.get('expiryBars')) : undefined
          const k = q.get('k') ? Number(q.get('k')) : undefined
          const lookback = Math.max(300, Number(q.get('lookback') ?? 1500))
          const candles = market.getCandlesDeep(asset, tfv, lookback, true)
          const om = computeOutcomeMemory(candles, asset, { expiryBars, k })
          return json(200, { asset, ...om })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/pulse_bars') {
        try {
          const fp = kernel.context().use<OtcFootprintService>('otcFootprint')
          const asset = String(q.get('asset') ?? market.activeAsset)
          const intervalSec = Math.max(1, Math.min(60, Number(q.get('intervalSec') ?? 5)))
          const ticks = fp.ticksFor(asset)
          const pb = computePulseBars(ticks, { intervalSec })
          return json(200, { ok: true, asset, dataSource: ticks.length ? 'tick' : 'none', ...pb })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // Expiry Probability Surface: walk-forward replay of the Next-Expiry
      // Oracle's own per-rung prediction (analytics/expirysurface.ts) - one
      // column per historical 1m bar, raw/uncalibrated (see that module's
      // own honesty note). The frontend overlays the REAL calibrated
      // current read from /next_expiry (below) as a distinctly-drawn column.
      if (path === '/expiry_surface') {
        try {
          const asset = String(q.get('asset') ?? market.activeAsset)
          const lookback = Math.max(5, Math.min(300, Number(q.get('lookback') ?? 120)))
          const candles = market.getCandlesDeep(asset, '1m', EXPIRY_ORACLE_MIN_CANDLES + lookback + 2, true)
          const surface = computeExpirySurface(candles, asset, { lookback })
          return json(200, { ok: true, ...surface })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Next-Expiry Oracle (per-expiry fused read + honesty loop) ----------
      // GET /next_expiry?asset=X -> plugins/nextexpiry.ts's predict(), one
      // row per EXPIRIES_MIN rung. GET /next_expiry_stats -> the resolved
      // honesty ledger. GET /next_expiry_global -> whole-universe board,
      // same TTL-cached rows the per-asset read warms.
      if (path === '/next_expiry') {
        try {
          const svc = kernel.context().use<NextExpiryService>('nextexpiry')
          const asset = String(q.get('asset') ?? market.activeAsset)
          const prediction = svc.predict(asset)
          if (!prediction) return json(200, { ok: false, error: 'warming up - not enough closed 1m history yet' })
          return json(200, { ok: true, prediction })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/next_expiry_stats') {
        try {
          const svc = kernel.context().use<NextExpiryService>('nextexpiry')
          return json(200, { ok: true, ...svc.stats() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/next_expiry_global') {
        try {
          const svc = kernel.context().use<NextExpiryService>('nextexpiry')
          const out = svc.globalScan({
            limit: q.get('limit') ? Number(q.get('limit')) : undefined,
            category: q.get('category') ?? 'all',
            refresh: q.get('refresh') === '1',
          })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Reversal Radar (is this turning RIGHT NOW) ----------
      // GET /reversal?asset=X -> plugins/reversal.ts's readFor(), the full
      // per-timeframe calm/forming/reversing/confirmed ladder for one pair.
      // GET /reversal_global -> whole-universe board, same TTL-cached rows.
      if (path === '/reversal') {
        try {
          const svc = kernel.context().use<ReversalService>('reversal')
          const asset = String(q.get('asset') ?? market.activeAsset)
          const summary = svc.readFor(asset)
          if (!summary) return json(200, { ok: false, error: 'not in the tracked universe' })
          return json(200, { ok: true, summary })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/reversal_global') {
        try {
          const svc = kernel.context().use<ReversalService>('reversal')
          const out = svc.globalScan({
            limit: q.get('limit') ? Number(q.get('limit')) : undefined,
            category: q.get('category') ?? 'all',
            refresh: q.get('refresh') === '1',
          })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- MRC Next-Movement Predictor ----------
      // GET /mrc_predict?asset=X&tf=1m -> plugins/mrcpredict.ts's readFor(),
      // a self-calibrating (per-asset, walk-forward) continuation/reversal
      // prediction built on the Market Response Clock's own responseRatio
      // read. GET /mrc_predict_global -> whole-universe board, same
      // TTL-cached rows as reversal_global above.
      if (path === '/mrc_predict') {
        try {
          const svc = kernel.context().use<MrcPredictService>('mrcpredict')
          const asset = String(q.get('asset') ?? market.activeAsset)
          const tf = String(q.get('tf') ?? '1m')
          const result = svc.readFor(asset, tf)
          if (!result) return json(200, { ok: false, error: 'not in the tracked universe' })
          return json(200, { ok: true, result })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/mrc_predict_global') {
        try {
          const svc = kernel.context().use<MrcPredictService>('mrcpredict')
          const out = svc.globalScan({
            tf: q.get('tf') ?? undefined,
            limit: q.get('limit') ? Number(q.get('limit')) : undefined,
            category: q.get('category') ?? 'all',
            refresh: q.get('refresh') === '1',
          })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Renko (Effort Bricks) / Kagi reversal event feeds ----------
      // GET /renko_reversals?asset=X&tf=1m&source=effort|renko&mult=0.3&limit=40&horizon=1&payout=0.85
      // GET /kagi_reversals?asset=X&tf=1m&mult=1&limit=40&horizon=1&payout=0.85
      // -> plugins/reversalevents.ts. Event lists (only the flips, newest
      // first) plus each event kind's own measured follow-through.
      if (path === '/renko_reversals' || path === '/kagi_reversals') {
        try {
          const svc = kernel.context().use<ReversalEventsService>('reversalevents')
          const asset = String(q.get('asset') ?? market.activeAsset)
          const tf = String(q.get('tf') ?? '1m')
          const num = (k: string): number | undefined => {
            const raw = q.get(k)
            if (raw === null || raw === '') return undefined
            const v = Number(raw)
            return Number.isFinite(v) ? v : undefined
          }
          const base = { limit: num('limit'), horizon: num('horizon'), payout: num('payout') }
          const out =
            path === '/renko_reversals'
              ? svc.renko(asset, tf, { ...base, source: q.get('source') === 'renko' ? 'renko' : 'effort', atrMult: num('mult') })
              : svc.kagi(asset, tf, { ...base, reversalAtrMult: num('mult') })
          return json(200, out)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /renko_reversals_global?source=effort|renko&fresh=1&tfs=30s,1m,2m,5m,15m&category=all
      // GET /kagi_reversals_global?fresh=1&tfs=...&category=all
      // -> the whole-universe "who is reversing NOW" boards: every open pair x
      // every scan timeframe (30s..15m), only series whose newest event is at
      // most `fresh` closed candles old. Add &refresh=1 to bypass the 20s cache.
      if (path === '/renko_reversals_global' || path === '/kagi_reversals_global') {
        try {
          const svc = kernel.context().use<ReversalEventsService>('reversalevents')
          const freshRaw = q.get('fresh')
          const opts = {
            fresh: freshRaw !== null && freshRaw !== '' && Number.isFinite(Number(freshRaw)) ? Number(freshRaw) : undefined,
            tfs: q.get('tfs') ? String(q.get('tfs')).split(',').map((t) => t.trim()).filter(Boolean) : undefined,
            category: q.get('category') ?? 'all',
            refresh: q.get('refresh') === '1',
          }
          const board =
            path === '/renko_reversals_global'
              ? svc.globalRenko({ ...opts, source: q.get('source') === 'renko' ? 'renko' : 'effort' })
              : svc.globalKagi(opts)
          return json(200, { ok: true, ...board })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Signal clock ----------
      // GET /signal?asset=X&tf=1m[&refresh=1] -> Explainer + regime -> BUY/SELL/WAIT,
      //   needle, holding period (plugins/signal.ts read()).
      // GET /signal_best?tf=1m[&current=X][&category=all][&refresh=1] -> the strongest
      //   actionable pair out of the regime shortlist, with hysteresis on `current`.
      // GET /signal_global?tf=1m[&scope=all|real|otc&limit=40&refresh=1] -> the Signal clock on every open pair (plugins/signal.ts global()). Backs the Signal Global board.
      if (path === '/signal_global') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const sc = q.get('scope')
          const svc = kernel.context().use<SignalService>('signal')
          return json(200, svc.global(tfv, { limit: Number(q.get('limit') ?? 40), scope: sc === 'real' || sc === 'otc' ? sc : 'all', refresh: q.get('refresh') === '1' }))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/signal' || path === '/signal_best') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const svc = kernel.context().use<SignalService>('signal')
          if (path === '/signal') {
            const asset = String(q.get('asset') ?? market.activeAsset)
            return json(200, svc.read(asset, tfv, { refresh: q.get('refresh') === '1' }))
          }
          return json(200, svc.best(tfv, { current: q.get('current') || undefined, category: q.get('category') ?? 'all', refresh: q.get('refresh') === '1' }))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Regime scan (whole universe, one tf) ----------
      // GET /regime_scan?tf=1m&category=all[&refresh=1] -> every open pair
      // classified as trend-up / trend-down / ranging / noise and ranked inside
      // each bucket (plugins/regimescan.ts). Closed candles only, 15s cache.
      if (path === '/regime_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const svc = kernel.context().use<RegimeScanService>('regimescan')
          return json(200, svc.global({ tf: tfv, category: q.get('category') ?? 'all', refresh: q.get('refresh') === '1' }))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /regime_params[?tf=1m] -> the Regime classifier's thresholds in force + factory defaults + how many open pairs sit in each regime right now (Settings > Regime).
      // POST /regime_params {trendErMin?, ... (null = default), reset?: true} -> edit them; every trader's regime gate and the Regime tab read the new rules immediately.
      if (path === '/regime_params') {
        try {
          const svc = kernel.context().use<RegimeScanService>('regimescan')
          if (req.method === 'POST') svc.setParams(body as Record<string, number | null>, (body as { reset?: unknown }).reset === true)
          const tfv = tfStrict(q.get('tf') ?? '1m')
          return json(200, svc.paramsView(tfv ?? '1m'))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Script panels (plugins/scriptpanel.ts) ----------
      // GET /script_panels -> the saved panels. GET /script_panel_run?id=panel:x&asset=EURUSD[&force=1] runs a saved panel.
      // POST /script_panel_save {id?, name, script, tf, source: current|open|best|list, category?, limit?, pairs?, includeOtc?, inputs?, refreshSec?, tab?},
      // POST /script_panel_delete {id}, POST /script_panel_run {...spec fields, asset} previews an UNSAVED panel (see the POST section).
      if (path === '/script_panels') {
        try {
          return json(200, { ok: true, panels: kernel.context().use<ScriptPanelService>('scriptpanel').list() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/script_panel_run') {
        try {
          const svc = kernel.context().use<ScriptPanelService>('scriptpanel')
          const spec = svc.get(String(q.get('id') ?? ''))
          if (!spec) return json(404, { ok: false, error: 'unknown panel' })
          // the viewer's live controls: tf / source / otc (0|1) / inputs (a JSON object) - applied for this run only, never saved
          let inputsOver: Record<string, unknown> | undefined
          try { const raw = q.get('inputs'); if (raw) { const j = JSON.parse(raw); if (j && typeof j === 'object' && !Array.isArray(j)) inputsOver = j } } catch { /* ignore a malformed override */ }
          const over = { tf: q.get('tf') ?? undefined, source: q.get('source') ?? undefined, includeOtc: q.get('otc') === null ? undefined : q.get('otc') === '1', inputs: inputsOver }
          return json(200, svc.run(spec, String(q.get('asset') ?? market.activeAsset), { force: q.get('force') === '1', over }))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Price/volume scan (whole universe, one tf) ----------
      // GET /pv_scan?tf=1m[&refresh=1] -> every open pair's volume-vs-price relationship (plugins/pvscan.ts): usable-volume flag, corrAbs / corrRet,
      // tilt, relVol; plus a REAL vs OTC comparison. Closed candles only, 30s cache. Descriptive, not a forecast.
      if (path === '/pv_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const svc = kernel.context().use<PvScanService>('pvscan')
          return json(200, svc.global({ tf: tfv, refresh: q.get('refresh') === '1' }))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Range map (which pairs mean-revert) ----------
      // POST /range_map_start {tf?,scope?,limit?,assets?,bars?,expiryBars?,zEntry?,payout?} starts a background run (plugins/rangemap.ts) that
      // backtests ONE fixed OU fade on each pair's archived candles, yielding to the event loop between pairs. GET /range_map returns progress
      // and, when done, the ranked rows + a watchlist of pairs that hold up. POST /range_map_cancel stops it. Descriptive, in-sample, not a forecast.
      if (path === '/range_map') {
        try {
          return json(200, { ok: true, ...kernel.context().use<RangeMapService>('rangemap').status() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Fuzz Lab (search many setups, rank on unseen data) ----------
      // GET /fuzz_catalog -> the indicator families and Strategy Lab strategies the lab can search.
      // POST /fuzz_start {mode:'builtin'|'msl'|'strategy', assets[] or scope+limit, tf, bars, expiryBars[], payout, families[], thin, top, script+trials+budgetSec (msl mode), strategyId+trials+budgetSec (strategy mode), utcOffsetHours}
      // starts a background search on archived candles (plugins/fuzzlab.ts, analytics/fuzzlab.ts). GET /fuzz returns progress and per-pair top setups, each with
      // train/holdout stats, a luck baseline and a ready-to-paste MSL script (builtin) or the input values (msl). POST /fuzz_cancel stops it.
      // ---------- Copy trading (plugins/copytrade.ts) ----------
      // GET /copytrade -> master switch, followers (never their passwords) with live status, last copies, per-follower counts.
      // POST /copytrade_add {label,email,password,balanceMode,stake:{kind:'same'|'mult'|'fixed',value},maxStake} logs the account in once (password is not stored) - it stays INACTIVE until /copytrade_update {id, enabled:true}.
      // POST /copytrade_update {id,label?,stake?,maxStake?,enabled?} | /copytrade_balance {id,mode} | /copytrade_reconnect {id,password} | /copytrade_remove {id} | /copytrade_master {enabled}
      if (path === '/copytrade') {
        try {
          return json(200, { ok: true, ...(await kernel.context().use<CopyTradeService>('copytrade').status()) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/fuzz_catalog') {
        try {
          return json(200, { ok: true, ...kernel.context().use<FuzzLabService>('fuzzlab').catalog() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/fuzz_history') {
        try { return json(200, { ok: true, ...kernel.context().use<FuzzLabService>('fuzzlab').history() }) } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/fuzz') {
        try {
          return json(200, { ok: true, ...kernel.context().use<FuzzLabService>('fuzzlab').status() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /levels?asset=EURUSD[&tf=5m] -> previous day / week highs & lows, today's range and the latest Asia / London / New York session
      // ranges (analytics/daylevels.ts), each with ATR distance, swept flag and the latest reject-bar; plus the nearest unswept level each side.
      // Reads up to 2200 bars of `tf` (default 5m: about 7 days) - coarser tf = deeper reach. Descriptive, not a forecast.
      // GET /fast_levels?asset=US2000&tf=1m[&fast=5s] -> MANY support/resistance levels and Fibonacci legs mapped on the FAST chart (default 5s), measured in the TRADING chart's ATR
      // (analytics/fastlevels.ts). The same map MSL's snr.* / fibs.* read; the chart's MAP toggle draws it. Closed candles only; a map, not a forecast.
      if (path === '/fast_levels') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          const fastv = tfStrict(q.get('fast') ?? '5s')
          if (tfv === null || fastv === null) return json(400, { ok: false, error: tfErr(q.get('tf') ?? q.get('fast')) })
          const mk = kernel.context().use<MarketDataService>('market')
          const base = mk.getCandlesDeep(asset, tfv, 600, true)
          const fast = mk.getCandlesDeep(asset, fastv, 2000, true)
          if (!base || base.length < 30) return json(404, { ok: false, error: `no ${tfv} candles for ${asset}` })
          if (!fast || fast.length < 120) return json(200, { ok: false, asset, tf: tfv, fast: fastv, reason: `only ${fast?.length ?? 0} ${fastv} bars recorded (need 120) - the fast chart is too thin`, snr: [], fib: [] })
          const sm = buildSnrMap(fast, base), fm = buildFibMap(fast, base), zm = buildZoneMap(fast, base), tm = buildTrendMap(fast, base)
          return json(200, { ok: sm.ok, asset, tf: tfv, fast: fastv, price: sm.price, atr: sm.atr1m, fastBars: fast.length, snr: sm.levels, fib: fm.levels, zones: zm.zones, trends: [tm.support, tm.resistance].filter((l) => l).map((l) => ({ kind: l!.kind, touches: l!.touches, t0: l!.t0, p0: l!.p0, t1: fast[fast.length - 1].time, p1: lineAt(l!, fast[fast.length - 1].time) })), legs: fm.legs.length })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /expected_move?asset=US2000&tf=1m[&bars=20][&k=1,2][&window=100][&mode=rms|std|ewma|parkinson][&hurst=0.5] -> the EXPECTED MOVE cone (analytics/expectedmove.ts): the range REALIZED volatility implies over the next `bars` bars
      // (sd*sqrt(h), zero drift). The same numbers MSL's em.* reads; the chart's EM toggle draws it. A description of recent volatility, not a forecast.
      if (path === '/expected_move') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const bars = Math.max(1, Math.min(200, Math.round(Number(q.get('bars') ?? 20)) || 20))
          const ks = (q.get('k') ?? '1,2').split(',').map(Number).filter((x) => isFinite(x) && x > 0).slice(0, 4)
          const pr = emParams({ window: Number(q.get('window') ?? 100), hurst: Number(q.get('hurst') ?? 0.5), mode: (['rms', 'std', 'ewma', 'parkinson'].includes(q.get('mode') ?? '') ? q.get('mode') : 'rms') as 'rms' })
          const candles = kernel.context().use<MarketDataService>('market').getCandlesDeep(asset, tfv, Math.max(300, pr.window + 60), true)
          if (!candles || candles.length < 40) return json(404, { ok: false, error: `no ${tfv} candles for ${asset}` })
          return json(200, { asset, tf: tfv, bars, ...emCone(candles, bars, ks.length ? ks : [1, 2], pr) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /candle_story?asset=&tf=1m -> the story of the last CLOSED candle (analytics/candlestory.ts): kind, wicks, close position, size in ATR, sweep/breakout/engulf, the 5s path when
      // 5s candles exist, rate of change (roc 1/3/5 bars), the EXPECTED-MOVE reading (move in sigmas + next-bar 1/2-sigma range), a plain sentence; plus `forming` = the candle still in progress told as a partial story; plus the same one-liner for the 5 candles before it.
      if (path === '/candle_story') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market')
          const span = TIMEFRAME_SECONDS[tfv]
          const nowSec = Math.floor(Date.now() / 1000)
          let cs = (mk.getCandlesDeep(asset, tfv, 300, true) ?? []).filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v)))
          let formingBar: (typeof cs)[number] | undefined
          if (cs.length && cs[cs.length - 1].time + span > nowSec) { formingBar = cs[cs.length - 1]; cs = cs.slice(0, -1) } // the forming bar is told separately, as a partial story
          if (cs.length < 20) return json(404, { ok: false, error: `only ${cs.length} closed ${tfv} candles for ${asset}` })
          const toBars = (a: typeof cs) => ({ open: a.map((c) => c.open), high: a.map((c) => c.high), low: a.map((c) => c.low), close: a.map((c) => c.close), time: a.map((c) => c.time) })
          let five: ReturnType<typeof toBars> | undefined
          try {
            if (tfv !== '5s') { const f = (mk.getCandlesDeep(asset, '5s', 600, true) ?? []).filter((c) => c && Number.isFinite(c.close)); if (f.length > 10) five = toBars(f) }
          } catch { five = undefined }
          const one = (a: typeof cs) => { const b = toBars(a); const st = readStory(b, five); return { time: a[a.length - 1].time, ...st } }
          const now = one(cs)
          const earlier = [1, 2, 3, 4, 5].map((k) => { const st = one(cs.slice(0, cs.length - k)); return { time: st.time, kind: st.kind, dir: st.dir, text: st.text } })
          const b = toBars(cs)
          // ?windows=14,21,55 -> the story of the last N closed bars for each N (default 14 and 21; 3..200 each, at most 6)
          const ws = String(q.get('windows') ?? '14,21').split(',').map((x) => Math.round(Number(x))).filter((x) => x >= 3 && x <= 200).slice(0, 6)
          const windows = ws.map((n) => readWindowStory(b, n))
          // ?structure=21&ago=0&strength=2 -> every swing high/low in that window labelled HH/HL/LH/LL, the overall high/low and the rate-of-change profile (0 = skip)
          const sn = Math.round(Number(q.get('structure') ?? 21))
          const structure = sn >= 3 && sn <= 300 ? readStructure(b, sn, Math.max(0, Math.round(Number(q.get('ago') ?? 0)) || 0), Number(q.get('strength') ?? 2) || 2) : undefined
          const forming = formingBar ? { time: formingBar.time, ...readFormingStory(b, { o: formingBar.open, h: formingBar.high, l: formingBar.low, c: formingBar.close }, formingBar.time, (nowSec - formingBar.time) / span, five), elapsedSec: Math.max(0, nowSec - formingBar.time), leftSec: Math.max(0, formingBar.time + span - nowSec) } : undefined
          return json(200, { ok: true, asset, tf: tfv, story: now, forming, roc: { r1: readRoc(b, 1), r3: readRoc(b, 3), r5: readRoc(b, 5) }, earlier, windows, structure })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /chart_story?asset=&tf=1m&type=renko|kagi|effort|ha|tickbars|ticks|baseline|footprint[&n=30][&mode=first|mid] -> the story of that CHART TYPE (analytics/charttypestory.ts), built by the very engines the
      // charts use: kind, dir, named facts and one readable paragraph. ticks/tickbars read the live tick buffer (tickbars falls back to candle closes).
      if (path === '/chart_story') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const type = String(q.get('type') ?? 'renko')
          if (!(CHART_STORY_TYPES as readonly string[]).includes(type)) return json(400, { ok: false, error: `type must be one of ${CHART_STORY_TYPES.join(', ')}` })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market')
          const span = TIMEFRAME_SECONDS[tfv], nowSec = Math.floor(Date.now() / 1000)
          let cs = (mk.getCandlesDeep(asset, tfv, 600, true) ?? []).filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v)))
          if (cs.length && cs[cs.length - 1].time + span > nowSec) cs = cs.slice(0, -1)
          const n = Number(q.get('n')) || undefined
          let ticks: { ts: number; price: number }[] = []
          try { ticks = kernel.context().use<OtcFootprintService>('otcFootprint').ticksFor(asset) } catch { ticks = [] }
          const atr = (() => { const t = cs.slice(-15); let a = 0; for (let i = 1; i < t.length; i++) a += Math.max(t[i].high - t[i].low, Math.abs(t[i].high - t[i - 1].close), Math.abs(t[i].low - t[i - 1].close)); return t.length > 1 ? a / (t.length - 1) : NaN })()
          const st = type === 'ticks' ? storyTicks(ticks, Date.now(), atr)
            : type === 'tickbars' ? (ticks.length >= 40 ? storyTickBars(ticks.map((t) => ({ time: t.ts / 1000, price: t.price })), 'tick', n ?? 10) : storyTickBars(cs.map((c, i) => ({ time: i, price: c.close })), 'candle', n ?? 10))
            : cs.length < 30 ? { ok: false, type, kind: '', dir: 0, facts: {}, text: `only ${cs.length} closed ${tfv} candles for ${asset}` }
            : type === 'renko' ? storyRenko(cs) : type === 'kagi' ? storyKagi(cs) : type === 'effort' ? storyEffort(cs) : type === 'ha' ? storyHeikin(cs, { window: n })
            : type === 'baseline' ? storyBaseline(cs, n ?? 30, q.get('mode') === 'mid' ? 'mid' : 'first') : storyFootprint(cs, n ?? 10)
          return json(200, { asset, tf: tfv, ...st })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /mtf_story?asset=&tf=1m&htf=4h,15m -> the MULTI-TIMEFRAME story (analytics/mtfstory.ts): each higher timeframe (biggest first) read through its candle, window, swing structure,
      // Renko, Kagi, Baseline and Heikin Ashi equivalents, blended into a context lean and checked against the trading timeframe's own story: direction / lean / alignment / strength / text.
      if (path === '/mtf_story') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const hs = String(q.get('htf') ?? '4h,15m').split(',').map((x) => x.trim()).filter((x): x is Timeframe => (ALL_TIMEFRAMES as string[]).includes(x) && TIMEFRAME_SECONDS[x as Timeframe] > TIMEFRAME_SECONDS[tfv]).slice(0, 4)
          if (!hs.length) return json(400, { ok: false, error: `htf must list timeframes larger than ${tfv}, e.g. 4h,15m` })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const closed = (tf: Timeframe) => { let c = (mk.getCandlesDeep(asset, tf, 400, true) ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v))); if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tf] > nowSec) c = c.slice(0, -1); return c }
          const r = readMtf(tfv, closed(tfv), hs.map((tf) => ({ tf, candles: closed(tf) })))
          return json(200, { asset, ...r })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /predicted_move?asset=&tf=1m -> the CAUSE -> EFFECT predicted move (analytics/causeeffect.ts): cause (volume, footprint estimate, ticks, MFI, A/D), effect (candle, psychology, ROC, CCI),
      // bars-ago validation, S/R retests and the next-candle prediction. Judgement-weighted, not fitted; see the honesty note in that file.
      // GET /dao?asset=&tf=1m&horizon=5 - the DAO read (analytics/dao.ts): nine lenses + the one-line verdict (wu wei: act or wait). GET /dao_research?asset=&tf=1m&bars=3000 - the five deeper questions measured on the pair's OWN history.
      if (path === '/dao' || path === '/dao_research') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const info = mk.listAssets().find((a) => a.ticker === asset)
          const otc = q.get('otc') !== null ? q.get('otc') === '1' : !!info?.otc
          if (path === '/dao_research') {
            const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
            const bars = Math.max(500, Math.min(6000, Math.round(Number(q.get('bars')) || 3000)))
            const c = store.getCandlesArchive(asset, tfv, bars).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
            return json(200, { asset, tf: tfv, otc, ...reportDao(c) })
          }
          let c = (mk.getCandlesDeep(asset, tfv, 1500, true) ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
          if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfv] > nowSec) c = c.slice(0, -1)
          let ticks: { ts: number; price: number }[] | undefined
          try { ticks = kernel.context().use<{ ticksFor: (a: string) => { ts: number; price: number }[] }>('otcFootprint').ticksFor(asset) } catch { ticks = undefined }
          const horizon = Math.max(2, Math.min(30, Number(q.get('horizon')) || 5))
          return json(200, { asset, tf: tfv, otc, ...readDao(c, ticks, { otc, horizon }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /chess?asset=&tf=1m&horizon=5 - the CHESS read (analytics/chess.ts): pieces, position, tactics (with their own history), mate, look-ahead and verdict. GET /chess_research?asset=&tf=1m&bars=3000 - each tactic measured on the pair's OWN history.
      if (path === '/chess' || path === '/chess_research') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const info = mk.listAssets().find((a) => a.ticker === asset)
          const otc = q.get('otc') !== null ? q.get('otc') === '1' : !!info?.otc
          if (path === '/chess_research') {
            const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
            const bars = Math.max(500, Math.min(6000, Math.round(Number(q.get('bars')) || 3000)))
            const c = store.getCandlesArchive(asset, tfv, bars).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
            return json(200, { asset, tf: tfv, otc, ...reportChess(c) })
          }
          let c = (mk.getCandlesDeep(asset, tfv, 1500, true) ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
          if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfv] > nowSec) c = c.slice(0, -1)
          const horizon = Math.max(2, Math.min(30, Number(q.get('horizon')) || 5))
          return json(200, { asset, tf: tfv, otc, ...readChess(c, { otc, horizon }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /ha?asset=&tf=1m - the HEIKIN ASHI PREDICTOR (analytics/hapredict.ts): HA state, learned next-candle odds, allow flags. GET /ha_filter_report?asset=&tf=1m&bars=1500&step=4 - splits pm's own walk-forward calls by HA agreement: does HA filter pm on THIS pair?
      if (path === '/ha' || path === '/ha_filter_report') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const info = mk.listAssets().find((a) => a.ticker === asset)
          const otc = q.get('otc') !== null ? q.get('otc') === '1' : !!info?.otc
          if (path === '/ha_filter_report') {
            const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
            const bars = Math.max(400, Math.min(3000, Math.round(Number(q.get('bars')) || 1500)))
            const c = store.getCandlesArchive(asset, tfv, bars).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
            return json(200, { asset, tf: tfv, otc, ...reportHaFilter(c, undefined, { otc, step: Math.max(1, Math.min(20, Math.round(Number(q.get('step')) || 4))) }) })
          }
          let c = (mk.getCandlesDeep(asset, tfv, 1500, true) ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
          if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfv] > nowSec) c = c.slice(0, -1)
          return json(200, { asset, tf: tfv, otc, ...readHa(c, { otc }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /plan?asset=&tf=5m - the TRADING PLAN (analytics/tradingplan.ts): the trend (and whether it has gone too far), support/resistance, a vertical mark at each hour, the avoid zones and the favourable-setup flags with stop / target.
      // GET /plan_scan?tf=5m&scope=all|real|otc&limit=30&confirm=1&exclude=EURUSD,GBPUSD - the SETUP SCAN (analytics/setupscan.ts): every open pair in a favourable setup, best first; `exclude` takes the pairs already traded (they and anything duplicating
      // their exposure are dropped, so the next pick is a different market); `confirm=1` adds pm and the Heikin Ashi colour filter to each row (confirmed = pm agrees with the setup side AND HA lets it through).
      // GET /plan_research?asset=&tf=5m&bars=3000 - did being in a plan setup beat ignoring it, on this pair's own history.
      if (path === '/plan' || path === '/plan_scan' || path === '/plan_research') {
        try {
          const tfv = tfStrict(q.get('tf') ?? '5m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const clean = (cs: Candle[], tfx: Timeframe) => { let c = (cs ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v))); if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfx] > nowSec) c = c.slice(0, -1); return c }
          if (path === '/plan_scan') {
            const scope = q.get('scope') ?? 'all', limit = Math.max(1, Math.min(120, Number(q.get('limit')) || 30))
            const assets = mk.listAssets().filter((x) => x.open && (scope === 'all' || (scope === 'otc') === Boolean(x.otc)))
            const get = (t: string) => { try { return clean(mk.getCandlesDeep(t, tfv, 500, true) ?? [], tfv) } catch { return [] } }
            const scan = scanSetups(assets, get)
            const ex = (q.get('exclude') ?? '').split(',').map((x) => x.trim()).filter(Boolean)
            let rows = ex.length ? excludeHeld(scan.rows, ex.map((asset) => ({ asset, side: scan.rows.find((r) => r.asset === asset)?.side ?? 'call' }))) : scan.rows
            rows = rows.slice(0, limit)
            if (q.get('confirm') === '1') rows = withConfirmation(rows, get)
            return json(200, { ok: true, tf: tfv, scanned: scan.scanned, inTrend: scan.withTrend, ready: scan.rows.length, confirmed: rows.filter((r) => r.confirmed).length, rows })
          }
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const info = mk.listAssets().find((a) => a.ticker === asset)
          const otc = q.get('otc') !== null ? q.get('otc') === '1' : !!info?.otc
          if (path === '/plan_research') {
            const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
            const bars = Math.max(600, Math.min(6000, Math.round(Number(q.get('bars')) || 3000)))
            return json(200, { asset, tf: tfv, otc, ...reportPlan(store.getCandlesArchive(asset, tfv, bars).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v))), { step: Math.max(1, Math.min(10, Math.round(Number(q.get('step')) || 3))) }) })
          }
          return json(200, { asset, tf: tfv, otc, ...readPlan(clean(mk.getCandlesDeep(asset, tfv, 1500, true) ?? [], tfv), { otc }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /story_editor?asset=&tf=1m&htf=5m - the EDITOR chapter: pm + nm + weather in one verdict (analytics/editor.ts), with the weather and invalidation.
      // GET /story_editor_report?asset=&tf=1m&bars=1500&step=8 - measures, on the pair's OWN history, whether pm + nm agreeing beat the better single model (analytics/editor.ts reportEditor).
      if (path === '/story_editor' || path === '/story_editor_report') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const clean = (cs: Candle[], tfx: Timeframe) => { let c = (cs ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v))); if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfx] > nowSec) c = c.slice(0, -1); return c }
          const info = mk.listAssets().find((a) => a.ticker === asset)
          const otc = q.get('otc') !== null ? q.get('otc') === '1' : !!info?.otc
          let ticks: { ts: number; price: number }[] | undefined
          try { ticks = kernel.context().use<{ ticksFor: (a: string) => { ts: number; price: number }[] }>('otcFootprint').ticksFor(asset) } catch { ticks = undefined }
          if (path === '/story_editor_report') {
            const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
            const bars = Math.max(400, Math.min(4000, Math.round(Number(q.get('bars')) || 1500)))
            const c = store.getCandlesArchive(asset, tfv, bars).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
            return json(200, { asset, tf: tfv, otc, ...reportEditor(c, ticks, { otc, step: Number(q.get('step')) || 8 }) })
          }
          const c = clean(mk.getCandlesDeep(asset, tfv, 1500, true), tfv)
          const htfq = String(q.get('htf') ?? '5m')
          let hc: Candle[] | null = null
          if (htfq !== 'none' && (ALL_TIMEFRAMES as string[]).includes(htfq) && TIMEFRAME_SECONDS[htfq as Timeframe] > TIMEFRAME_SECONDS[tfv]) hc = clean(mk.getCandlesDeep(asset, htfq as Timeframe, 400, true), htfq as Timeframe)
          const e = readEditor(c, ticks, hc, { htfTf: hc ? htfq : 'none', otc })
          const { bars: _pb, ...pmTrig } = e.pm.trigger
          return json(200, { asset, tf: tfv, otc, ok: e.ok, error: e.error, dir: e.dir, prob: e.prob, strength: e.strength, agreement: e.agreement, regime: e.regime, reasons: e.reasons, invalidation: e.invalidation, invalidationProb: e.invalidationProb, tradeNow: e.tradeNow, text: e.text, wx: e.wx, nm: e.nm, pm: { alignment: e.pm.alignment, dir: e.pm.dir, prob: e.pm.prob, strength: e.pm.strength, text: e.pm.text, validated: pmTrig.validation.validated } })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /next_move?asset=&tf=1m&horizon=5&otc=0|1 - DAO (analytics/dao.ts): the market read as a way that unfolds, nine lenses, candle-derived, 150+ bars: `let d = dao.all()` (act, dir, favour, waitText, phase stillness|movement|expansion|excess|transformation, stage birth|growth|mature|correcting|dying|dead, momentum state, zone discount|equilibrium|premium, character trending|reverting|random, transfer, compressed, breakoutP, ...) or one lens at a time: dao.yinyang() dao.cause() dao.life() dao.time() dao.space() dao.momentum() dao.wuwei() dao.fate() dao.phase() dao.lean(); dao.text() the nine sentences; dao.all(10)/dao.all(\"otc\"). WU WEI is the point: `call when d.act and d.dir == \"call\"` - most bars should say WAIT (blocked by squeeze, chasing an extended move, fighting a strong move, stalling momentum, pm/nm conflict). /dao_research measures the five deeper questions on a pair\'s own history. TRADING PLAN (analytics/tradingplan.ts): NOT a strategy - the CONDITIONS a strategy trades in. `let tp = trading.plan()` -> side (call|put|none) ready quality allowCall allowPut stop target rr entryLow entryHigh atEntry blocks reasons trend (up|down|none) stage (early|developing|mature|extended|pullback|broken) fresh tooFar maturity (percentile vs this pair\'s past trends) support1..3 resistance1..3 (+Strength +Dist) nearSupport nearResistance avoidNow avoidReason avoidCallNow avoidPutNow text; trading.setup() trading.levels() trading.avoid() trading.hours() (hour, minute, secsToNextHour; the hour verticals are drawn on the chart) trading.text(). Add your trigger on top: `call when tp.allowCall and <pm / Heikin Ashi / pattern>` then `pos.stop = tp.stop` `pos.target = tp.target`. Avoid zones: just under resistance for longs / over support for shorts, the chop mid-range, chasing a stretched move, right after a spike. No news calendar. The setup scan (/plan_scan, and poolMode \"setups\" on Omni / Meta Trader) runs it over every open pair and rescans after each trade without the pair just traded. /plan_research measures whether being in a setup beat ignoring it. HEIKIN ASHI PREDICTOR / pm FILTER (analytics/hapredict.ts): `let h = story.ha()` -> color sign streak strength (strong|normal|weak) flipped predDirection pUp edge keepProb relation n validated allowCall allowPut (mode \"color\" default | \"predict\" | \"both\"); `story.haFilter(\"call\", \"both\")` -> pass stance reason. Typical: `let p = story.pm()` then `call when p.direction == \"call\" and story.haFilter(\"call\").pass`. HA lags and reads the same candles as pm: /ha_filter_report measures whether it separates pm\'s good calls from bad on the pair. CHESS (analytics/chess.ts): the market as a chessboard. `let c = chess.all()` -> act dir strength queen eval control mobBuy mobSell tactics tactic tacticDir tacticStage mated mate best bestEv callEv putEv evidence blocks; or chess.pieces() chess.position() chess.tactic() chess.mate() chess.think() chess.best(); chess.text() the sentences; chess.all(10)/chess.all(\"otc\"). Tactics (trap, mating-net, fork, sacrifice) are stage-aware; think is a small look-ahead (which level first, take or hold) in R. A mate is a favourable setup, never a guarantee; /chess_research measures each tactic on the pair\'s own history. WEATHER + EDITOR (analytics/weather.ts, analytics/editor.ts): `let w = story.weather()` -> w.regime (dead|squeeze|expansion|trend-up|trend-down|range|mixed), w.er, w.chop, w.volRank, w.favours (follow|fade|neither - what has paid in this regime on THIS pair), w.tradeable; `let e = story.editor()` / story.editor(\"15m\") / story.editor(\"otc\") -> ONE verdict from pm + nm + weather: e.direction e.prob e.strength e.agreement (aligned|conflict|nm-only|pm-only|no-call) e.regime e.tradeNow e.invalidation (price that proves it wrong) e.invalidationProb e.pmValidated e.nmValidated. story.weatherText() / story.editorText() the sentences. Typical: `call when e.tradeNow and e.direction == \"call\"` then `pos.stop = e.invalidation`. NEXT MOVE (analytics/nextmove.ts): price's own map + causes + level ledger + analog outcomes (next candle, next `horizon` candles, reach-above-before-below), blended with pm.
      if (path === '/next_move') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          let c = (mk.getCandlesDeep(asset, tfv, 1500, true) ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
          if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfv] > nowSec) c = c.slice(0, -1)
          const info = mk.listAssets().find((a) => a.ticker === asset)
          const otc = q.get('otc') !== null ? q.get('otc') === '1' : !!info?.otc
          const horizon = Math.max(2, Math.min(30, Number(q.get('horizon')) || 5))
          const r = readNextMove(c, { horizon, otc })
          let ticks: { ts: number; price: number }[] | undefined
          try { ticks = kernel.context().use<{ ticksFor: (a: string) => { ts: number; price: number }[] }>('otcFootprint').ticksFor(asset) } catch { ticks = undefined }
          const pm = readCauseEffect(c.slice(-400), ticks, { otc })
          const { bars: _b, ...pmRest } = pm
          return json(200, { asset, tf: tfv, horizon, otc, ...r, pm: pmRest, combined: combineNmPm(r, pm.ok ? pm : null) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /pmm?asset=&tf=1m&htf=5m - the pm WITH market structure (analytics/pmm.ts): swing labels, structure, BOS/CHoCH, the swings in price's way, and the structure gate on pm's call.
      // GET /pmm_report?asset=&tf=1m&bars=3000&step=4 - does PMM separate pm's good calls from its bad ones on the pair's own history (z-tests vs pm alone).
      if (path === '/pmm' || path === '/pmm_report') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const clean = (cs: Candle[], tfx: Timeframe) => { let c = (cs ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v))); if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfx] > nowSec) c = c.slice(0, -1); return c }
          const info = mk.listAssets().find((a) => a.ticker === asset)
          const otc = q.get('otc') !== null ? q.get('otc') === '1' : !!info?.otc
          let ticks: { ts: number; price: number }[] | undefined
          try { ticks = kernel.context().use<{ ticksFor: (a: string) => { ts: number; price: number }[] }>('otcFootprint').ticksFor(asset) } catch { ticks = undefined }
          if (path === '/pmm_report') {
            const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
            const bars = Math.max(600, Math.min(6000, Math.round(Number(q.get('bars')) || 3000)))
            const c = store.getCandlesArchive(asset, tfv, bars).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
            return json(200, { asset, tf: tfv, otc, ...reportPmm(c, ticks, { otc, step: Math.max(1, Math.min(30, Number(q.get('step')) || 4)) }) })
          }
          const c = clean(mk.getCandlesDeep(asset, tfv, 500, true) ?? [], tfv)
          const ce = readCauseEffect(c.slice(-400), ticks, { otc })
          const htfq = String(q.get('htf') ?? '5m')
          let h: ReturnType<typeof readCauseEffect> | null = null
          if (htfq !== 'none' && (ALL_TIMEFRAMES as string[]).includes(htfq) && TIMEFRAME_SECONDS[htfq as Timeframe] > TIMEFRAME_SECONDS[tfv]) h = readCauseEffect(clean(mk.getCandlesDeep(asset, htfq as Timeframe, 400, true) ?? [], htfq as Timeframe), undefined, { otc })
          const comb = combineCeMtf(ce, h, htfq)
          return json(200, { asset, tf: tfv, otc, htf: htfq, pm: { dir: comb.dir, prob: comb.prob, strength: comb.strength, alignment: comb.alignment, validated: ce.validation.validated }, ...readPmm(c, { ok: comb.ok, dir: comb.dir, prob: comb.prob, strength: comb.strength, alignment: comb.alignment }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /find_trade?mode=option|cfd&minScore=60&exclude=A,B&scope=all|real|otc - the FINDER (analytics/finder.ts): scans every open pair, tells the story of several timeframes (pm + nm + weather + structure + plan + session)
      // and returns the ONE strongest trade, with an expiry (option, 1-30 min) or entry/stop/target (cfd), or says plainly that nothing is worth taking. Stage 1 is a cheap pm screen over every pair (1m + 5m must agree),
      // stage 2 reads the best dozen across 30s..30m. exclude= skips pairs (the pair just traded).
      if (path === '/find_trade') {
        try {
          const t0 = Date.now()
          const mode: 'option' | 'cfd' = q.get('mode') === 'cfd' ? 'cfd' : 'option'
          const minScore = Math.max(40, Math.min(95, Number(q.get('minScore')) || 60)), scope = q.get('scope') ?? 'all'
          const exclude = new Set((q.get('exclude') ?? '').split(',').map((x) => x.trim()).filter(Boolean))
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const clean = (cs: Candle[], tfx: Timeframe) => { let c = (cs ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v))); if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfx] > nowSec) c = c.slice(0, -1); return c }
          const get = (t: string, tfx: Timeframe, n: number) => { try { return clean(mk.getCandlesDeep(t, tfx, n, true) ?? [], tfx) } catch { return [] } }
          let tk: ((a: string) => { ts: number; price: number }[]) | null = null
          try { const o = kernel.context().use<{ ticksFor: (a: string) => { ts: number; price: number }[] }>('otcFootprint'); tk = (a) => o.ticksFor(a) } catch { tk = null }
          // the WHOLE universe of the chosen scope, in a fixed order; each call searches the next `batch` pairs (default 100) from `offset`, wrapping round, so repeated clicks cover every pair
          const universe = mk.listAssets().filter((x) => x.open && (scope === 'all' || (scope === 'otc') === Boolean(x.otc))).sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0))
          const batchN = Math.max(20, Math.min(150, Math.round(Number(q.get('batch')) || 100)))
          const total = universe.length, off = total ? ((Math.round(Number(q.get('offset')) || 0) % total) + total) % total : 0
          const slice = total ? Array.from({ length: Math.min(batchN, total) }, (_, k) => universe[(off + k) % total]) : []
          const assets = slice.filter((x) => !exclude.has(x.ticker))
          // stage 1: the cheap pm screen over EVERY pair of the batch - a pair goes on when pm has a call on 1m or 5m and the other frame does not oppose it
          const screen: Array<{ asset: string; otc: boolean; q: number }> = []
          let thin = 0
          for (const a of assets) {
            try {
              const c1 = get(a.ticker, '1m', 420), c5 = get(a.ticker, '5m', 420)
              if (c1.length < 260 || c5.length < 260) { thin++; continue }
              const r1 = readCauseEffect(c1.slice(-400), undefined, { otc: !!a.otc }), r5 = readCauseEffect(c5.slice(-400), undefined, { otc: !!a.otc })
              if (!r1.ok || !r5.ok) { thin++; continue }
              const d1 = r1.pm.dir, d5 = r5.pm.dir
              if (d1 === 'none' && d5 === 'none') continue // either frame having a pm call is enough - the two no longer have to agree
              screen.push({ asset: a.ticker, otc: !!a.otc, q: Math.max(d1 !== 'none' ? r1.pm.confidence : 0, d5 !== 'none' ? r5.pm.confidence : 0) + (d1 === d5 ? 15 : 0) })
            } catch { thin++ }
          }
          screen.sort((x, y) => y.q - x.q)
          // stage 2: the full multi-timeframe read of EVERY pair that passed, best first, inside a time budget
          const tfs: Timeframe[] = ['30s', '1m', '2m', '5m', '15m', '30m']
          const results: FinderResult[] = []
          let unread = 0
          for (let si = 0; si < screen.length; si++) {
            const sc = screen[si]
            if (Date.now() - t0 > 24000) { unread = screen.length - si; break }
            const frames: FinderFrame[] = []
            for (const tfx of tfs) { const c = get(sc.asset, tfx, tfx === '30s' ? 500 : 480); if (c.length >= 260) frames.push({ tf: tfx, sec: TIMEFRAME_SECONDS[tfx], candles: c }) }
            if (frames.length < 1) continue
            let ticks: { ts: number; price: number }[] | undefined
            try { ticks = tk && sc.otc ? tk(sc.asset) : undefined } catch { ticks = undefined }
            try { results.push(readFinderAsset(frames, { mode, minScore, asset: sc.asset, otc: sc.otc, nowSec, ticks })) } catch { /* skip pair */ }
          }
          const nextOffset = total ? (off + Math.min(batchN, total)) % total : 0
          const found = results.filter((r) => r.found).sort((x, y) => y.score - x.score)
          const near = results.filter((r) => !r.found && r.side !== 'none').sort((x, y) => y.score - x.score).slice(0, 3).map((r) => ({ asset: r.asset, side: r.side, score: r.score, why: r.rejected.slice(0, 3) }))
          return json(200, { ok: true, mode, minScore, found: found.length > 0, best: found[0] ?? null, runnersUp: found.slice(1, 4), closest: found.length ? [] : near, scanned: assets.length, screened: screen.length, read: results.length, thin, unread, total, from: off, to: total ? off + Math.min(batchN, total) : 0, nextOffset, wrapped: total > 0 && off + Math.min(batchN, total) >= total, ms: Date.now() - t0,
            note: found.length ? '' : `Nothing in this batch cleared the bar of ${minScore} with several timeframes agreeing, no blocks and a validated record. ${total > batchN ? 'Search the next batch to cover the rest of the market.' : 'That was the whole market for this scope.'}` })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /pm_global?tf=1m&htf=5m&scope=all|real|otc&limit=120 -> the cause->effect predicted move (causeeffect.ts) of EVERY open pair, combined with the higher frame, ranked: calls first, validated first, then strength.
      // Cached 8 s per query so several panels / a fast refresh do not recompute the whole board.
      if (path === '/pm_global') {
        try {
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const htfq = String(q.get('htf') ?? '5m'), scope = q.get('scope') ?? 'all', limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 120))
          const ckey = `${tfv}|${htfq}|${scope}`, hit = pmGlobalCache.get(ckey)
          if (hit && Date.now() - hit.ts < 8000) return json(200, { ...hit.data, rows: hit.data.rows.slice(0, limit), cached: true })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          const clean = (cs: Candle[], tfx: Timeframe) => { let c = (cs ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v))); if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfx] > nowSec) c = c.slice(0, -1); return c }
          const useHtf = htfq !== 'none' && (ALL_TIMEFRAMES as string[]).includes(htfq) && TIMEFRAME_SECONDS[htfq as Timeframe] > TIMEFRAME_SECONDS[tfv]
          let tk: ((a: string) => { ts: number; price: number }[]) | null = null
          try { tk = kernel.context().use<{ ticksFor: (a: string) => { ts: number; price: number }[] }>('otcFootprint').ticksFor.bind(kernel.context().use('otcFootprint')) } catch { tk = null }
          const assets = mk.listAssets().filter((x) => x.open && (scope === 'all' || (scope === 'otc') === Boolean(x.otc)))
          const rows: Array<Record<string, unknown>> = []
          let warming = 0
          for (const a of assets) {
            try {
              const c = clean(mk.getCandlesDeep(a.ticker, tfv, 400, true) ?? [], tfv)
              if (c.length < 60) { warming++; continue }
              const otc = !!a.otc
              let ticks: { ts: number; price: number }[] | undefined
              try { ticks = tk ? tk(a.ticker) : undefined } catch { ticks = undefined }
              const r = readCauseEffect(c, ticks, { otc })
              if (!r.ok) { warming++; continue }
              let h: ReturnType<typeof readCauseEffect> | null = null
              if (useHtf) { const hc = clean(mk.getCandlesDeep(a.ticker, htfq as Timeframe, 400, true) ?? [], htfq as Timeframe); if (hc.length >= 60) h = readCauseEffect(hc, undefined, { otc }) }
              const m = combineCeMtf(r, h, htfq)
              rows.push({ asset: a.ticker, otc, dir: m.dir, lean: m.lean, prob: m.prob, strength: m.strength, alignment: m.alignment, validated: r.validation.validated, trackN: r.validation.trackN, trackHit: r.validation.trackHit, bucketN: r.validation.bucketN,
                cause: r.cause.label, psychology: r.effect.psychology, atSupport: r.sr.atSupport, atResistance: r.sr.atResistance, moveAtr: r.pm.moveAtr, price: c[c.length - 1].close })
            } catch { warming++ }
          }
          const rank = (x: Record<string, unknown>) => (x.dir !== 'none' ? 1e6 : 0) + (x.validated ? 1e5 : 0) + Number(x.strength)
          rows.sort((x, y) => rank(y) - rank(x))
          const data = { ok: true, tf: tfv, htf: useHtf ? htfq : 'none', scope, scanned: assets.length, warming, calls: rows.filter((x) => x.dir === 'call').length, puts: rows.filter((x) => x.dir === 'put').length, validatedCalls: rows.filter((x) => x.dir !== 'none' && x.validated).length, ts: Date.now(), rows }
          pmGlobalCache.set(ckey, { ts: Date.now(), data })
          return json(200, { ...data, rows: rows.slice(0, limit) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/predicted_move') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const mk = kernel.context().use<MarketDataService>('market'), nowSec = Math.floor(Date.now() / 1000)
          let c = (mk.getCandlesDeep(asset, tfv, 400, true) ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
          if (c.length && c[c.length - 1].time + TIMEFRAME_SECONDS[tfv] > nowSec) c = c.slice(0, -1)
          let ticks: { ts: number; price: number }[] | undefined
          try { ticks = kernel.context().use<{ ticksFor: (a: string) => { ts: number; price: number }[] }>('otcFootprint').ticksFor(asset) } catch { ticks = undefined }
          const r = readCauseEffect(c, ticks)
          // HIGHER-TIMEFRAME blend (default 5m; htf=none turns it off; must be larger than tf)
          const htfq = String(q.get('htf') ?? '5m')
          let htfRes: ReturnType<typeof readCauseEffect> | null = null
          if (htfq !== 'none' && (ALL_TIMEFRAMES as string[]).includes(htfq) && TIMEFRAME_SECONDS[htfq as Timeframe] > TIMEFRAME_SECONDS[tfv]) {
            let hc = (mk.getCandlesDeep(asset, htfq as Timeframe, 400, true) ?? []).filter((x) => x && [x.time, x.open, x.high, x.low, x.close].every((v) => Number.isFinite(v)))
            if (hc.length && hc[hc.length - 1].time + TIMEFRAME_SECONDS[htfq as Timeframe] > nowSec) hc = hc.slice(0, -1)
            htfRes = readCauseEffect(hc)
          }
          const comb = combineCeMtf(r, htfRes, htfq)
          const { bars, ...rest } = r
          const strip = (x: ReturnType<typeof readCauseEffect> | null) => { if (!x) return null; const { bars: _b, ...y } = x; return y }
          return json(200, { asset, tf: tfv, ...rest, combined: { alignment: comb.alignment, dir: comb.dir, lean: comb.lean, prob: comb.prob, strength: comb.strength, triggerWithHtf: comb.triggerWithHtf, htfTf: htfq, htfOk: comb.htfOk, text: comb.text }, htf: strip(htfRes), recent: bars.slice(-12).map((b) => ({ cause: +b.cause.toFixed(3), effect: +b.effect.toFixed(3), label: b.label, psychology: b.psychology, volRatio: +b.volRatio.toFixed(2) })) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /story_study?asset=&tf=1m&bars=2500&horizon=1&payout=0.85 -> labels every closed candle in the history by its story and measures what the NEXT bar(s) did; the better side is chosen on the first 60%
      // and re-tested on the last 40% (analytics/storystudy.ts). Survivors are hypotheses, not edges - see the honesty note in that file.
      if (path === '/story_study') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '1m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const bars = Math.max(500, Math.min(5000, Math.round(Number(q.get('bars') ?? 2500)) || 2500))
          const candles = kernel.context().use<MarketDataService>('market').getCandlesDeep(asset, tfv, bars, true)?.filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v))) ?? []
          const r = studyStories(candles, { horizon: Number(q.get('horizon') ?? 1) || 1, payout: q.get('payout') ? Number(q.get('payout')) : 0.85 })
          return json(200, { asset, tf: tfv, ...r, rows: r.rows.slice(0, 40) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/levels') {
        try {
          const asset = q.get('asset')
          if (!asset) return json(400, { ok: false, error: 'asset is required' })
          const tfv = tfStrict(q.get('tf') ?? '5m')
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const candles = kernel.context().use<MarketDataService>('market').getCandlesDeep(asset, tfv, 2200, true)
          if (!candles || !candles.length) return json(404, { ok: false, error: `no candles for ${asset}` })
          return json(200, { asset, tf: tfv, ...dayLevels(candles) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /smt?a=EURUSD&b=GBPUSD&tf=1m[&lookback=24&recent=8&inverse=1] -> SMT divergence for ONE pair (analytics/smt.ts). Without a/b: the board of
      // the default co-moving pairs that are open. Closed candles only; descriptive, not a forecast.
      if (path === '/smt') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const svc = kernel.context().use<SmtScanService>('smtscan')
          const opts = {
            lookback: q.get('lookback') ? Number(q.get('lookback')) : undefined,
            recent: q.get('recent') ? Number(q.get('recent')) : undefined,
            inverse: q.get('inverse') === '1',
          }
          const a = q.get('a')
          const b = q.get('b')
          if (a && b) return json(200, svc.one(a, b, tfv, opts))
          return json(200, svc.board(tfv, opts))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /otc_fingerprint[?asset=EURUSD-OTC][&refresh=1][&real=1] -> per OTC pair: generator fingerprint (kurtosis, autocorrelation, vol clustering, variance ratios, gaps) and its recurring daily jump times.
      // GET|POST /otc_gate[?enabled=0|1&margin=5&minDays=3&jumpSigma=6] -> the jump gate config (the gate refuses OTC entries whose expiry spans the pair's recurring jump). Descriptive; not a forecast.
      if (path === '/otc_fingerprint') {
        try {
          const svc = kernel.context().use<OtcWatchService>('otcwatch')
          const a = q.get('asset')
          if (a) return json(200, { ok: true, row: svc.read(a, q.get('refresh') === '1') })
          return json(200, { ok: true, config: svc.config, rows: svc.board({ includeReal: q.get('real') === '1' }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET /broker_clock[?tz=1] -> the broker clock vs this machine (offset, sample quality, order lead) and the zone used for the platform's displayed time. tz only changes `timing.iqHour()/iqClock()`.
      if (path === '/broker_clock') {
        if (q.get('tz') !== null && q.get('tz') !== '') setIqZoneHours(Number(q.get('tz')))
        return json(200, { ok: true, ...brokerClockInfo() })
      }
      // GET /entry_timing[?preview=1&minutes=1&want=33&tol=2] -> the live entry-timing config + (preview) what an order would do now; POST/GET with mode=wait|off, want, tol, maxWait, onTooLong=reject|nominal, minRemain sets it.
      // mode=wait holds a turbo/binary order until it lands where the option runs exactly `want` seconds (see analytics/entrytiming.ts).
      if (path === '/entry_timing') {
        try {
          const exec = kernel.context().use<ExecutionService>('execution')
          const num = (k: string) => (q.get(k) !== null && q.get(k) !== '' ? Number(q.get(k)) : undefined)
          const m = q.get('mode')
          if (m !== null || q.get('want') !== null || q.get('tol') !== null || q.get('maxWait') !== null || q.get('onTooLong') !== null || q.get('minRemain') !== null) {
            exec.setEntryTiming({ mode: m === 'wait' ? 'wait' : m === 'off' ? 'off' : undefined, wantSec: num('want'), tolSec: num('tol'), maxWaitSec: num('maxWait'), onTooLong: q.get('onTooLong') === 'nominal' ? 'nominal' : q.get('onTooLong') === 'reject' ? 'reject' : undefined, minRemainSec: num('minRemain') })
          }
          const minutes = Math.min(5, Math.max(1, Math.round(num('minutes') ?? 1)))
          return json(200, { ok: true, config: exec.entryTiming, ...(q.get('preview') ? { preview: exec.previewEntry(minutes, { wantSec: num('want'), tolSec: num('tol') }) } : {}) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET /ff_trades[?window=3][&enabled=0|1][&interval=60][&watch=XAUUSD,EURUSD][&minTraders=2][&minShare=0.7] -> the Forex Factory Trades feed: status, per-symbol opens in the window (distinct traders), the log-only signal rows.
      if (path === '/ff_trades') {
        try {
          const svc = kernel.context().use<FfTradesService>('fftrades')
          const num = (k: string): number | undefined => { const v = q.get(k); return v === null || v === '' ? undefined : Number(v) }
          const en = q.get('enabled')
          const watch = q.get('watch')
          svc.setConfig({ enabled: en === null ? undefined : en === '1' || en === 'true', intervalSec: num('interval'), windowMin: num('window'), minTraders: num('minTraders'), minShare: num('minShare'), watch: watch ? watch.split(',').map((x) => x.trim()).filter(Boolean) : undefined })
          return json(200, { ok: true, ...svc.status(num('window') ?? svc.config.windowMin), log: svc.readLog(Math.min(500, num('log') ?? 50)) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET /ff_eval?sym=XAUUSD[&h=1,3,5] -> forward check of the logged (never traded) calls: hit rate and average move of the pair after 1/3/5 minutes, in the call's direction.
      if (path === '/ff_eval') {
        try {
          const svc = kernel.context().use<FfTradesService>('fftrades')
          const hs = (q.get('h') ?? '1,3,5').split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0 && n <= 60)
          return json(200, { ok: true, ...svc.evaluate(q.get('sym') ?? 'XAUUSD', hs.length ? hs : [1, 3, 5]) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET /mfb_outlook[?sym=EURUSD,XAUUSD][&enabled=0|1][&interval=75][&heat=0|1] -> the Myfxbook Community Outlook feed: status + each symbol's long/short share, lots, positions, average entries and the 15-minute change (default: the 40 most-traded symbols).
      if (path === '/mfb_outlook') {
        try {
          const svc = kernel.context().use<MfbSentimentService>('mfbsentiment')
          const en = q.get('enabled'); const iv = q.get('interval'); const ht = q.get('heat')
          svc.setConfig({ enabled: en === null ? undefined : en === '1' || en === 'true', intervalSec: iv === null || iv === '' ? undefined : Number(iv), heat: ht === null ? undefined : ht === '1' || ht === 'true' })
          return json(200, { ok: true, ...svc.status(q.get('sym') ?? undefined) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET /ff_traders[?sym=XAUUSD|*][&hours=168][&minTrades=5][&top=20] -> the Forex Factory traders ranked by the closed trades the poller saw (kept 14 days): trades, wins, win rate, the score (Wilson 80% lower bound of the win rate) and average return. sym * = every pair.
      if (path === '/ff_traders') {
        try {
          const svc = kernel.context().use<FfTradesService>('fftrades')
          const num = (k: string, d: number): number => { const v = q.get(k); const n = v === null || v === '' ? d : Number(v); return Number.isFinite(n) ? n : d }
          return json(200, { ok: true, ...svc.traders(q.get('sym') ?? 'XAUUSD', Math.max(1, Math.min(336, num('hours', 168))), Math.max(1, Math.min(500, Math.round(num('minTrades', 5)))), Math.round(num('top', 20))) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET|POST /otc_extra[?add=USDBDT,HBARUSD&remove=X] -> the list of OTC pairs whose name has no "OTC" in it (lib/otc.ts). Persisted in data/otc_extra.json.
      // GET /otc_detect[?apply=1] -> open pairs with NO OTC in their name whose candles look like the generator (otcwatch fingerprint 'generator-like'). apply=1 adds them all to the OTC list. Heavy: fingerprints every open pair (cached 15 min).
      if (path === '/otc_detect') {
        try {
          const found = kernel.context().use<OtcWatchService>('otcwatch').detectUnlabelled()
          const applied = q.get('apply') === '1' && found.length ? setExtraOtc(found.map((f) => f.asset)) : undefined
          return json(200, { ok: true, candidates: found, applied: applied ? true : false, list: listExtraOtc() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // GET /otc_map[?set=T1,T2&value=otc|real|auto] -> every pair with its name-rule guess, the operator's mark and the effective answer. value=auto clears the mark. Marks win everywhere (lib/otc.ts).
      if (path === '/otc_map') {
        try {
          const set = (q.get('set') ?? '').split(',').map((x) => x.trim()).filter(Boolean)
          const val = q.get('value')
          let changed = 0
          if (set.length && (val === 'otc' || val === 'real' || val === 'auto')) changed = setOtcMarks(set, val === 'auto' ? null : val)
          const rows = kernel.context().use<MarketDataService>('market').listAssets().map((a) => ({
            ticker: a.ticker, name: a.name, category: a.category, open: Boolean(a.open),
            auto: nameLooksOtc(a.ticker) || Boolean(a.otc) ? 'otc' : 'real', mark: getOtcMark(a.ticker) ?? null, otc: assetIsOtc(a),
          }))
          return json(200, { ok: true, changed, rows })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/otc_extra') {
        const split = (k: string) => (q.get(k) ?? '').split(',').map((x) => x.trim()).filter(Boolean)
        const add = split('add'), remove = split('remove')
        const tickers = add.length || remove.length ? setExtraOtc(add, remove) : listExtraOtc()
        return json(200, { ok: true, tickers })
      }
      if (path === '/otc_gate') {
        try {
          const svc = kernel.context().use<OtcWatchService>('otcwatch')
          const num = (k: string) => (q.get(k) !== null && q.get(k) !== '' ? Number(q.get(k)) : undefined)
          const en = q.get('enabled')
          if (en !== null || q.get('margin') !== null || q.get('minDays') !== null || q.get('jumpSigma') !== null) svc.setConfig({ gateEnabled: en === null ? undefined : en === '1' || en === 'true', marginSec: num('margin'), minDays: num('minDays'), jumpSigma: num('jumpSigma') })
          return json(200, { ok: true, config: svc.config })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Explainer (one pair + tf, five readers, plain language) ----------
      // GET /explainer?asset=X&tf=1m -> plugins/explainer.ts read(): SMC,
      // candle pattern, MRC, swing and technical verdicts with reasons, the
      // agreement count, and the candles + swing points for the small swing
      // chart. Closed candles only.
      if (path === '/explainer') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const asset = String(q.get('asset') ?? market.activeAsset)
          const svc = kernel.context().use<ExplainerService>('explainer')
          return json(200, svc.read(asset, tfv))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- archive sim-bar cleaner: GET /archive_clean?asset=BTCUSD[&apply=1][&force=1] - dry run unless apply=1. Removes SIMULATED bars that were archived under a real asset name (see analytics/simfilter.ts).
      if (path === '/archive_clean') {
        try {
          const asset = String(q.get('asset') ?? '').trim().toUpperCase()
          if (!asset) return json(400, { ok: false, error: 'asset is required, e.g. /archive_clean?asset=BTCUSD (one asset per call)' })
          return json(200, await market.cleanArchive(asset, q.get('apply') === '1', q.get('force') === '1'))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Weis Wave (plugins/weiswave.ts): GET /weiswave?asset=X&mode=atr|close&thr=1&tfs=30s,1m,5m -> per-timeframe wave reads + the strength-weighted CALL/PUT for one pair;
      // GET /weiswave_global?mode=&thr=&tfs=&category=&refresh=1 -> whole open universe, actionable first. Reads in-memory closed candles only (no archive scan).
      if (path === '/weiswave' || path === '/weiswave_global') {
        try {
          const svc = kernel.context().use<WeisWaveService>('weiswave')
          const mode = q.get('mode') === 'close' ? 'close' : 'atr'
          const thr = q.get('thr') ? Number(q.get('thr')) : undefined
          const live = q.get('live') !== '0'
          const tfs = (q.get('tfs') ?? '').split(',').map((x) => x.trim()).filter((x) => (WW_TFS as string[]).includes(x)) as typeof WW_TFS
          if (path === '/weiswave') {
            const asset = String(q.get('asset') ?? market.activeAsset)
            return json(200, { ok: true, row: svc.read(asset, { mode, thr, tfs, live, refresh: q.get('refresh') === '1' }) })
          }
          return json(200, { ok: true, ...svc.globalScan({ mode, thr, tfs, live, category: q.get('category') ?? 'all', limit: q.get('limit') ? Number(q.get('limit')) : undefined, refresh: q.get('refresh') === '1' }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Technical Summary (investing.com-style oscillator+MA ladder) ----------
      // GET /technical?asset=X -> plugins/technical.ts's summaryFor(), the
      // full per-timeframe vote ladder for one pair. GET /technical_global
      // -> whole-universe board, same TTL-cached rows.
      if (path === '/technical') {
        try {
          const svc = kernel.context().use<TechnicalService>('technical')
          const asset = String(q.get('asset') ?? market.activeAsset)
          const summary = svc.summaryFor(asset)
          if (!summary) return json(200, { ok: false, error: 'not in the tracked universe' })
          return json(200, { ok: true, summary })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/technical_global') {
        try {
          const svc = kernel.context().use<TechnicalService>('technical')
          const out = svc.globalScan({
            limit: q.get('limit') ? Number(q.get('limit')) : undefined,
            category: q.get('category') ?? 'all',
            refresh: q.get('refresh') === '1',
          })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Tick Desk (the four engines read off the raw micro-tick
      // stream, same buffer otc_footprint collects: sim ~1s prints, live
      // sidecar 100ms captures). Pure analytics/tickdesk.ts functions called
      // directly off otcFootprint's ticksFor(asset) - no separate service,
      // same honesty labeling convention OtcFootprintService.footprint()
      // already uses (dataSource + median cadenceMs). ----------
      if (path === '/tick_smc' || path === '/tick_oracle' || path === '/tick_technical' || path === '/tick_footprint') {
        try {
          const fp = kernel.context().use<OtcFootprintService>('otcFootprint')
          const asset = String(q.get('asset') ?? market.activeAsset)
          // the footprint draws history: only the ticks of the window being drawn are handed to the engine (bounded work, whatever the archive holds)
          const winBuckets = Math.max(2, Math.min(240, Math.round(Number(q.get('maxBuckets')) || 30)))
          const winSec = Math.max(1, Math.min(3600, Math.round(Number(q.get('bucketSec')) || 60)))
          const wantFull = path === '/tick_footprint'
          const allTicks = await fp.ensure(asset, wantFull)
          const cut = Date.now() - (winBuckets + 2) * winSec * 1000
          const ticks = wantFull ? allTicks.filter((x) => x.ts >= cut) : allTicks
          const live = market.mode === 'live'
          const dataSource = live ? 'iq-quotes' : ticks.length ? 'sim-tick-1s' : 'no-ticks-yet'
          const cadenceMs = medianTickGapMs(ticks)
          // each compute* function's own `ok` already means "this pair's
          // read is warm, not a request-failure flag" - the panels key off
          // exactly that (data.ok -> warming note), so it's passed through
          // as-is rather than overwritten with a blanket true.
          if (path === '/tick_smc') {
            const bucketSec = q.get('bucketSec') ? Number(q.get('bucketSec')) : undefined
            const result = computeTickSmc(ticks, { bucketSec })
            return json(200, { ...result, dataSource, cadenceMs, ticks: ticks.length })
          }
          if (path === '/tick_oracle') {
            const result = computeTickOracle(ticks, {})
            return json(200, { ...result, dataSource, cadenceMs })
          }
          if (path === '/tick_technical') {
            const bucketSec = q.get('bucketSec') ? Number(q.get('bucketSec')) : undefined
            const result = computeTickTechnical(ticks, bucketSec ? { detailBucketSec: bucketSec } : {})
            return json(200, { ...result, dataSource, cadenceMs })
          }
          // /tick_footprint
          const bucketSec = q.get('bucketSec') ? Number(q.get('bucketSec')) : undefined
          const bins = q.get('bins') ? Number(q.get('bins')) : undefined
          const maxBuckets = q.get('maxBuckets') ? Number(q.get('maxBuckets')) : undefined
          const result = computeTickFootprint(ticks, { bucketSec, bins, maxBuckets })
          return json(200, { ...result, dataSource, cadenceMs })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/analysis') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const result = analytics.analyze(asset, t, q.get('force') === '1')
        return json(200, { ok: true, analysis: result })
      }

      // ---------- Tradeability: the single combined readout ----------
      // Pulls together the three separate "is this worth trading" checks
      // (Quant Lab structure stats, the randomness/tick-stats audit, OTC
      // Guard's placebo verdict) into one plain verdict + score, instead of
      // making the user mentally combine three panels. Entirely read-only:
      // reuses already-cached/cheap-to-recompute results, never triggers a
      // fresh harvester run or a synchronous placebo backtest.
      if (path === '/tradeability') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const strategyKey = q.get('strategy') || null

        const result = analytics.analyze(asset, t) // cached - no forced recompute
        const { points, dataSource: tickDataSource } = await market.getTickSeries(asset)
        const stepStats = computeStepStats(points)

        // --- 1. Structure (Hurst / ACF / Markov) -----------------------
        // Same thresholds engine.ts already uses for hurstNote (>0.58
        // persistent, <0.42 anti-persistent) - "detected" means the series
        // reads as something other than a pure random walk by AT LEAST ONE
        // of the three independent structure tests:
        //   - Hurst outside [0.42, 0.58] (persistent/anti-persistent)
        //   - any ACF lag exceeding its own significance band
        //   - Markov next-state entropy meaningfully below 1.0 (max-entropy
        //     = indistinguishable from a coin flip; <0.9 = detectably skewed)
        const hurstDetected = result.quant.hurst > 0.58 || result.quant.hurst < 0.42
        const acfMaxAbs = result.quant.acf.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
        const acfDetected = acfMaxAbs > result.quant.acfSignificance
        const markovDetected = result.markov.entropy < 0.9
        const structureDetected = hurstDetected || acfDetected || markovDetected
        const structureState: 'detected' | 'none' = structureDetected ? 'detected' : 'none'

        // --- 2. Randomness audit (step/return distribution) ------------
        // excessKurtosis ~0 reads as normal-ish; >1 is the standard
        // "notably fat-tailed" cutoff. Too few ticks to say anything honest
        // -> 'unknown', never silently labeled 'normal'.
        const randomnessState: 'normal' | 'fat_tailed' | 'unknown' =
          stepStats.n < 20 ? 'unknown' : stepStats.excessKurtosis > 1 ? 'fat_tailed' : 'normal'

        // --- 3. OTC Guard verdict (cached/read-only lookup only) --------
        const guard = kernel.context().use<OtcGuardService>('otcGuard')
        const isOtc = guard.isOtc(asset)
        type GuardState = 'edge' | 'weak' | 'no_edge' | 'inconclusive' | 'not_tested' | 'skipped'
        let guardState: GuardState = 'skipped'
        let guardDetail: ReturnType<OtcGuardService['statusFor']> | null = null
        if (strategyKey && isOtc) {
          guardDetail = guard.statusFor(asset, strategyKey)
          guardState = guardDetail.verdict ? (guardDetail.verdict.verdict as GuardState) : 'not_tested'
        } else if (strategyKey && !isOtc) {
          guardState = 'skipped' // real instrument - guard doesn't apply, TA is the intended tool
        }

        // --- Decision table (categorical, no ML blend) ------------------
        // Evaluated top-down, first match wins:
        //   1. guard === 'edge'               -> favorable (verified real edge)
        //   2. guard === 'no_edge'            -> avoid     (indistinguishable from placebo luck)
        //   3. guard === 'weak'                -> caution   (suggestive, unconfirmed)
        //   4. guard has no confirmed read (inconclusive / not_tested / skipped):
        //      4a. randomness === 'unknown'                        -> inconclusive (not enough tick data)
        //      4b. structure=detected  & randomness=normal         -> favorable
        //      4c. structure=detected  & randomness=fat_tailed     -> caution
        //      4d. structure=none      & randomness=fat_tailed     -> caution
        //      4e. structure=none      & randomness=normal         -> avoid (pure noise, nothing to trade)
        let verdict: 'favorable' | 'caution' | 'avoid' | 'inconclusive'
        let score: number
        let reason: string
        if (guardState === 'edge') {
          verdict = 'favorable'; score = 90
          reason = `OTC Guard verified a real edge for ${strategyKey} on ${asset} vs its synthetic placebo twins.`
        } else if (guardState === 'no_edge') {
          verdict = 'avoid'; score = 10
          reason = `OTC Guard found ${strategyKey}'s performance on ${asset} indistinguishable from the synthetic placebo - avoid regardless of structure/randomness readings.`
        } else if (guardState === 'weak') {
          verdict = 'caution'; score = 50
          reason = `OTC Guard shows a suggestive but unconfirmed edge for ${strategyKey} on ${asset} - treat cautiously.`
        } else if (randomnessState === 'unknown') {
          verdict = 'inconclusive'; score = 50
          reason = `Not enough tick data yet to read ${asset}'s return distribution - structure/guard alone can't settle this.`
        } else if (structureState === 'detected' && randomnessState === 'normal') {
          verdict = 'favorable'; score = 75
          reason = `${asset} shows detectable structure (Hurst/ACF/Markov) with a well-behaved return distribution, but no OTC Guard confirmation yet${strategyKey ? ' for ' + strategyKey : ''}.`
        } else if (structureState === 'detected' && randomnessState === 'fat_tailed') {
          verdict = 'caution'; score = 55
          reason = `${asset} shows detectable structure but a fat-tailed return distribution raises execution risk, and there's no OTC Guard confirmation${strategyKey ? ' for ' + strategyKey : ''}.`
        } else if (structureState === 'none' && randomnessState === 'fat_tailed') {
          verdict = 'caution'; score = 40
          reason = `${asset} shows no detectable structure and a fat-tailed/irregular return distribution - likely generator noise; treat cautiously.`
        } else {
          verdict = 'avoid'; score = 15
          reason = `${asset} shows no detectable structure (Hurst/ACF/Markov all read as random-walk) and a normal return distribution - pure noise, nothing to trade here.`
        }

        return json(200, {
          ok: true,
          asset,
          tf: t,
          strategy: strategyKey,
          verdict,
          score,
          reason,
          structure: {
            state: structureState,
            hurst: result.quant.hurst,
            hurstNote: result.quant.hurstNote,
            acfMaxAbs,
            acfSignificance: result.quant.acfSignificance,
            markovRegime: result.markov.regime,
            markovEntropy: result.markov.entropy,
            markovTrendiness: result.markov.trendiness,
          },
          randomness: {
            state: randomnessState,
            excessKurtosis: stepStats.excessKurtosis,
            stdDevReturns: stepStats.stdDevReturns,
            meanAbsStep: stepStats.meanAbsStep,
            n: stepStats.n,
            dataSource: tickDataSource,
          },
          guard: {
            state: guardState,
            isOtc,
            strategy: strategyKey,
            detail: guardDetail,
          },
        })
      }

      // rank a category by composite signal strength - the copilot's market scanner
      if (path === '/scan') {
        const cat = (q.get('category') ?? 'all') as 'all' | 'otc' | 'forex' | 'crypto' | 'commodity' | 'stock' | 'index'
        const timeframe = tf(q.get('tf'))
        const cap = Math.min(Number(q.get('limit') ?? 14), 24)
        const universe = searchInstruments('', cat)
          .filter((i) => i.open)
          .slice(0, cap)
        const rows: Record<string, unknown>[] = []
        const CHUNK = 5
        for (let i = 0; i < universe.length; i += CHUNK) {
          await Promise.all(
            universe.slice(i, i + CHUNK).map(async (inst) => {
              try {
                const a = analytics.analyze(inst.ticker, timeframe)
                rows.push({
                  asset: inst.ticker,
                  name: inst.name,
                  category: inst.category,
                  price: a.signal.price,
                  score: Math.round(a.signal.score * 10) / 10,
                  direction: a.signal.direction,
                  confidence: Math.round(a.signal.confidence),
                  pUp: Math.round(a.markov.probUp * 1000) / 1000,
                  pDown: Math.round(a.markov.probDown * 1000) / 1000,
                  regime: a.markov.regime,
                  rsi: Math.round(a.indicators.rsi * 10) / 10,
                  hurst: Math.round(a.quant.hurst * 100) / 100,
                })
              } catch {
                // insufficient candles - skip
              }
            })
          )
        }
        rows.sort((x, y) => Math.abs(Number(y.score)) - Math.abs(Number(x.score)))
        return json(200, { ok: true, tf: timeframe, scanned: universe.length, results: rows })
      }

      // Chart-signal scanner: the chart-type engines (renko / P&F / range /
      // tick / footprint-or-otcfootprint / Heikin Ashi / candlestick math)
      // vote per open instrument; every qualifying read comes back (the
      // whole open universe is scanned - no cap), each with a TTL so stale
      // reads disappear. `top` is an optional read-time cut for callers that
      // want a short list; default is all. kind=option adds a suggested
      // expiry; kind=cfd adds entry/SL/TP levels.
      if (path === '/signals') {
        const kind = q.get('kind') === 'cfd' ? 'cfd' : 'option'
        const topRaw = Number(q.get('top') ?? 0)
        const top = Number.isFinite(topRaw) ? Math.max(0, Math.min(Math.floor(topRaw), 200)) : 0
        const tfv = tfStrict(q.get('tf'))
        if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        return json(200, await kernel.context().use<ChartSignalsService>('chartSignals').scan(kind, top, tfv))
      }

      // Lead-lag scanner: the panel-facing twin of os-mode.ts's
      // pickLeadLagSignal() - same leader groups (EURUSD/XAUUSD/BTCUSD/oil),
      // same fit (analytics/leadlag.ts), but returns EVERY leader/follower
      // pair (not just ones clearing the auto-trader's gates), each flagged
      // `qualifies` so the panel can show the full correlation picture.
      if (path === '/leadlag_board') {
        // discovered correlations + lead/lag edges across the WHOLE open universe (see analytics/leadlagboard.ts); ?tf=1m&asset=US2000&limit=60
        const tfv = q.get('tf') ?? '1m'
        const a = q.get('asset') ?? undefined
        const lim = Number(q.get('limit') ?? 60)
        return json(200, kernel.context().use<LeadLagBoardService>('leadLagBoard').summary(tfv, { asset: a, limit: Number.isFinite(lim) ? lim : 60 }))
      }
      if (path === '/leadlag') {
        const tfv = tfStrict(q.get('tf'))
        if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        return json(200, kernel.context().use<LeadLagScanService>('leadLagScan').scan(tfv))
      }

      // Lead-lag outcome stats (the honesty loop for the lead-lag scanner):
      // every row that qualified became a pending claim, resolved against
      // the follower's actual price at a horizon set by the fitted lag -
      // this is what tells you whether lead-lag is actually paying off, per
      // leader group, rather than just whether the fit looks plausible.
      if (path === '/leadlag_stats') {
        const tfq = q.get('tf')
        let tfFilter: Timeframe | undefined
        if (tfq !== null) {
          const v = tfStrict(tfq)
          if (v === null) return json(400, { ok: false, error: tfErr(tfq) })
          tfFilter = v
        }
        return json(200, { ok: true, ...kernel.context().use<LeadLagScanService>('leadLagScan').stats(tfFilter), ts: Date.now() })
      }

      // Chart Signals Distill: the Kalman-OU-smoothed read of the combined
      // chart-engine vote for ONE asset/tf (analytics/chartsignalsdistill.ts)
      // - panel-facing, computed on demand (no scan cache/service, unlike the
      // full-universe chart-signals scanner - this only ever evaluates the
      // single currently-viewed asset, so the per-call cost of its own
      // window-sized engineVotes() loop is bounded and cheap enough to just
      // run fresh on every poll).
      if (path === '/distill') {
        try {
          const dAsset = String(q.get('asset') ?? market.activeAsset)
          const dTfv = tfStrict(q.get('tf'))
          if (dTfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const dWindow = q.get('window') !== null ? Number(q.get('window')) : undefined
          const dThreshold = q.get('threshold') !== null ? Number(q.get('threshold')) : undefined
          const dMinAgree = q.get('minAgree') !== null ? Number(q.get('minAgree')) : undefined
          const dCandles = market.getCandlesDeep(dAsset, dTfv, 1500, true)
          const assetInfo = market.assets.find((a) => a.ticker === dAsset)
          const out = distillChartSignals(dCandles, {
            window: dWindow,
            threshold: dThreshold,
            minAgree: dMinAgree,
            otc: !!assetInfo?.otc,
          })
          if (!out) return json(200, { ok: true, asset: dAsset, tf: dTfv, result: null, price: dCandles[dCandles.length - 1]?.close ?? null, ts: Date.now() })
          return json(200, {
            ok: true,
            asset: dAsset,
            tf: dTfv,
            price: dCandles[dCandles.length - 1]?.close ?? null,
            result: out,
            direction: Math.abs(out.filtered) >= 1e-9 ? (out.filtered > 0 ? 'call' : 'put') : null,
            ts: Date.now(),
          })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Distill scan: the full-universe twin of /distill - same Kalman-OU
      // smoothed vote read, but for every open instrument at once (cached
      // SCAN_CACHE_MS), so the sidebar can list candidates the way Chart
      // Signals/Lead-Lag do instead of only reading the active chart's pair.
      if (path === '/distill_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const rows = scanDistill(market, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Cointegration (pairs): panel-facing twin of the cointegration-pairs
      // strategy - fetches this asset's group leader (same leadersFor() lookup
      // as /optimize's leaderCandles injection) and runs the Engle-Granger
      // beta/spread OU fit (analytics/cointegration.ts) for display.
      // Pair Compare: for any two assets (default EURUSD/US2000), each
      // asset's own ADX/DI + pattern bias read side by side, plus the
      // lead-lag relationship BETWEEN them in both directions (does A lead
      // B, or B lead A - fitLeadLag doesn't know which side is the real
      // leader, so this tests both and reports whichever direction's |corr|
      // is stronger). Pure single-pair reuse of analytics/adxpatternbias.ts
      // and analytics/leadlag.ts - no scan/cache machinery, same shape as
      // /cointegration's single-asset route.
      interface PairCompareDelta {
        time: number
        delta: number
        close: number
      }
      if (path === '/pair_compare') {
        try {
          const pa = String(q.get('a') ?? 'EURUSD')
          const pb = String(q.get('b') ?? 'US2000')
          const pTfv = tfStrict(q.get('tf'))
          if (pTfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })

          const infoA = market.assets.find((x) => x.ticker === pa)
          const infoB = market.assets.find((x) => x.ticker === pb)
          const candlesA = market.getCandlesDeep(pa, pTfv, 400, true)
          const candlesB = market.getCandlesDeep(pb, pTfv, 400, true)
          const pHtf = higherTimeframe(pTfv)
          let higherA: Candle[] | undefined
          let higherB: Candle[] | undefined
          if (pHtf) {
            try { higherA = market.getCandlesDeep(pa, pHtf, 120, true) } catch { higherA = undefined }
            try { higherB = market.getCandlesDeep(pb, pHtf, 120, true) } catch { higherB = undefined }
          }
          const fitA = fitAdxPatternBias(candlesA, 14, PATTERN_BIAS_LOOKBACK, higherA)
          const fitB = fitAdxPatternBias(candlesB, 14, PATTERN_BIAS_LOOKBACK, higherB)
          const closesA = candlesA.map((c) => c.close)
          const closesB = candlesB.map((c) => c.close)
          // Per-candle delta strip: computeFootprint's own FootprintCandle.delta
          // IS the per-candle buy-sell split (CLV-proxy, same approximation
          // honesty as the Footprint/Volume+Footprint panels - see
          // footprint.ts's header) summed across that candle's bins, so this
          // is a direct reuse, not new math. Trailing 24 closed candles only -
          // this is a glance strip, not a full footprint chart.
          const deltaA: PairCompareDelta[] = computeFootprint(candlesA.slice(-24)).candles.map((c) => ({ time: c.time, delta: c.delta, close: c.close }))
          const deltaB: PairCompareDelta[] = computeFootprint(candlesB.slice(-24)).candles.map((c) => ({ time: c.time, delta: c.delta, close: c.close }))

          const aLeadsB = fitLeadLag(closesA, closesB, 10)
          const bLeadsA = fitLeadLag(closesB, closesA, 10)
          const sigAB: LeadLagSignal | null = aLeadsB.n >= 10 ? projectLeadLagSignal(aLeadsB, closesA) : null
          const sigBA: LeadLagSignal | null = bLeadsA.n >= 10 ? projectLeadLagSignal(bLeadsA, closesB) : null
          const qualifiesAB = Math.abs(aLeadsB.correlation) >= LEADLAG_MIN_ABS_CORRELATION && !!sigAB && Math.abs(sigAB.triggerZ) >= LEADLAG_MIN_TRIGGER_Z
          const qualifiesBA = Math.abs(bLeadsA.correlation) >= LEADLAG_MIN_ABS_CORRELATION && !!sigBA && Math.abs(sigBA.triggerZ) >= LEADLAG_MIN_TRIGGER_Z
          // whichever direction's fit found the stronger relationship is the
          // more honest read of "who actually leads" - fitLeadLag only fits
          // the best lag for the leader/follower assignment it's GIVEN, it
          // never decides that assignment itself, so this is decided here.
          const strongerDirection: 'aLeadsB' | 'bLeadsA' | 'none' =
            Math.abs(aLeadsB.correlation) === 0 && Math.abs(bLeadsA.correlation) === 0
              ? 'none'
              : Math.abs(aLeadsB.correlation) >= Math.abs(bLeadsA.correlation)
                ? 'aLeadsB'
                : 'bLeadsA'

          const sideA = {
            asset: pa,
            name: infoA?.name ?? pa,
            category: infoA?.category ?? '',
            otc: !!infoA?.otc,
            open: infoA?.open ?? false,
            price: candlesA[candlesA.length - 1]?.close ?? 0,
            fit: fitA,
            direction: fitA?.qualifies ? (fitA.direction === 'bullish' ? 'call' : fitA.direction === 'bearish' ? 'put' : null) : null,
            delta: deltaA,
          }
          const sideB = {
            asset: pb,
            name: infoB?.name ?? pb,
            category: infoB?.category ?? '',
            otc: !!infoB?.otc,
            open: infoB?.open ?? false,
            price: candlesB[candlesB.length - 1]?.close ?? 0,
            fit: fitB,
            direction: fitB?.qualifies ? (fitB.direction === 'bullish' ? 'call' : fitB.direction === 'bearish' ? 'put' : null) : null,
            delta: deltaB,
          }

          return json(200, {
            ok: true,
            tf: pTfv,
            a: sideA,
            b: sideB,
            leadlag: {
              aLeadsB: { ...aLeadsB, signal: sigAB, qualifies: qualifiesAB },
              bLeadsA: { ...bLeadsA, signal: sigBA, qualifies: qualifiesBA },
              strongerDirection,
            },
            ts: Date.now(),
          })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Pair Signal: the single-asset twin of /pair_compare - type any one
      // instrument and get back exactly the same ADX/DI + pattern bias + HA
      // pattern bias + per-candle delta read a Pair Compare side shows, with
      // no second asset and no lead-lag section (there's nothing to lead or
      // lag against). Pure reuse of the same building blocks: fits/renders
      // identically to PairCompareSide, so the frontend can share its
      // SideCard component outright.
      if (path === '/pair_signal') {
        try {
          const psAsset = String(q.get('asset') ?? 'EURUSD').toUpperCase()
          const psTfv = tfStrict(q.get('tf'))
          if (psTfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const psInfo = market.assets.find((x) => x.ticker === psAsset)
          const psCandles = market.getCandlesDeep(psAsset, psTfv, 400, true)
          const psHtf = higherTimeframe(psTfv)
          let psHigher: Candle[] | undefined
          if (psHtf) {
            try { psHigher = market.getCandlesDeep(psAsset, psHtf, 120, true) } catch { psHigher = undefined }
          }
          const psFit = fitAdxPatternBias(psCandles, 14, PATTERN_BIAS_LOOKBACK, psHigher)
          const psDelta: PairCompareDelta[] = computeFootprint(psCandles.slice(-24)).candles.map((c) => ({ time: c.time, delta: c.delta, close: c.close }))
          return json(200, {
            ok: true,
            tf: psTfv,
            side: {
              asset: psAsset,
              name: psInfo?.name ?? psAsset,
              category: psInfo?.category ?? '',
              otc: !!psInfo?.otc,
              open: psInfo?.open ?? false,
              price: psCandles[psCandles.length - 1]?.close ?? 0,
              fit: psFit,
              direction: psFit?.qualifies ? (psFit.direction === 'bullish' ? 'call' : psFit.direction === 'bearish' ? 'put' : null) : null,
              delta: psDelta,
            },
            ts: Date.now(),
          })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      if (path === '/cointegration') {
        try {
          const cAsset = String(q.get('asset') ?? market.activeAsset)
          const cTfv = tfStrict(q.get('tf'))
          if (cTfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const cWindow = q.get('window') !== null ? Number(q.get('window')) : COINTEGRATION_WINDOW
          const cLeaders = leadersFor(cAsset)
          if (cLeaders.length === 0) {
            return json(200, { ok: true, asset: cAsset, tf: cTfv, leader: null, result: null, direction: null, ts: Date.now() })
          }
          const leader = cLeaders[0]
          const cCandles = market.getCandlesDeep(cAsset, cTfv, Math.max(600, cWindow + 50), true)
          const leaderCandles = market.getCandlesDeep(leader, cTfv, Math.max(600, cWindow + 50), true)
          const fit = fitCointegration(leaderCandles.map((c) => c.close), cCandles.map((c) => c.close), cWindow)
          return json(200, {
            ok: true,
            asset: cAsset,
            tf: cTfv,
            leader,
            price: cCandles[cCandles.length - 1]?.close ?? null,
            result: fit,
            direction: fit ? (fit.z <= -1.5 ? 'call' : fit.z >= 1.5 ? 'put' : null) : null,
            ts: Date.now(),
          })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Cointegration scan: the full-universe twin of /cointegration - every
      // leader/follower pair in LEADLAG_GROUPS (same roster lead-lag scans),
      // Engle-Granger-fit and ranked, `qualifies` marking exactly what the
      // cointegration-pairs strategy itself would act on right now.
      // Smart Money Concepts / ICT structure scan (single instrument, the
      // chart's own asset+tf) - FVG/OB/BOS/CHoCH/sweep/OTE/breaker/S&D/S&R/
      // breakout/CRT/Power of 3/Silver Bullet/KRM. Panel-facing, and also
      // what nextcandle.ts's driver #10 fuses from - see /smc_stats below
      // for its honesty-loop numbers.
      if (path === '/smc_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const asset = q.get('asset') ?? market.activeAsset
          return json(200, kernel.context().use<SmcScanService>('smcScan').scan(asset, tfv))
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Global SMC board: the whole-universe twin of /smc_scan - same
      // scan, ranked by summary confidence (directional-first), same board
      // shape /next_global and /accute_global already use. scope=all|real|
      // otc lets the caller ask for OTC pairs specifically (so they're
      // never crowded out of the limit by real-market pairs competing for
      // the same slice - see globalScan's own comment on why OTC used to
      // go missing here).
      if (path === '/smc_global') {
        try {
          const svc = kernel.context().use<SmcScanService>('smcScan')
          const gTf = tfStrict(q.get('tf'))
          if (gTf === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const scopeRaw = q.get('scope')
          const scope: 'all' | 'real' | 'otc' = scopeRaw === 'real' || scopeRaw === 'otc' ? scopeRaw : 'all'
          const out = svc.globalScan(gTf, { limit: Number(q.get('limit') ?? 60), marketScope: scope })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // SMC outcome stats (the honesty loop for the Smart Money Concepts
      // scanner): every scan whose summary cleared the confidence floor
      // became a pending claim, resolved against the asset's own price at
      // a flat bar-count horizon - this is what will tell us whether the
      // Oracle's SMC driver (#10, currently an unvalidated guessed weight)
      // should move, once enough resolved outcomes accrue.
      if (path === '/smc_stats') {
        const tfq = q.get('tf')
        let tfFilter: Timeframe | undefined
        if (tfq !== null) {
          const v = tfStrict(tfq)
          if (v === null) return json(400, { ok: false, error: tfErr(tfq) })
          tfFilter = v
        }
        return json(200, { ok: true, ...kernel.context().use<SmcScanService>('smcScan').stats(tfFilter), ts: Date.now() })
      }

      // ---------- meta-strategy (panel-combinator strategies) ----------
      // Build a strategy OUT OF the panels directly - "Oracle call AND
      // HMA/ROC/Bull-Bear call AND Accute call AND Renko call" - instead of
      // out of raw candles (that's what strategies/custom.ts is for). See
      // analytics/metastrategy.ts's module header for the full design.
      if (path === '/meta_strategy_list') {
        const metaSvc = kernel.context().use<MetaStrategyService>('metaStrategy')
        return json(200, { ok: true, strategies: metaSvc.list().map((s) => ({ ...s, inputs: metaSvc.inputDecls(s.id) })) })
      }

      // GET /meta_inputs?slot=bot:<id>|auto|meta|omni&id=meta:xxx - the editable `input`s a strategy declares, the values this slot will run with
      // (script defaults + this slot's valid edits) and the slot's edits alone. Nothing here changes the script.
      if (path === '/meta_inputs') {
        try {
          const slot = String(q.get('slot') ?? '')
          const id = String(q.get('id') ?? '')
          if (!/^(bot:[\w.-]{1,50}|auto|meta|omni)$/.test(slot)) return json(400, { ok: false, error: 'slot must be bot:<id>, auto, meta or omni' })
          if (!id) return json(400, { ok: false, error: 'missing id' })
          const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
          if (!meta.get(id)) return json(404, { ok: false, error: `unknown meta-strategy ${id}` })
          return json(200, { ok: true, ...meta.getInputs(slot, id) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/meta_strategy_sources') {
        return json(200, { ok: true, sources: META_CONDITION_SOURCES })
      }

      // GET /signal_vocab - the full MSL/AI-Lab signal vocabulary catalog:
      // every candlestick pattern a `candle(name, dir)` call can name
      // (CANDLE_PATTERN_NAMES, the same list detectPatterns()/custom.ts's
      // candle signal already match against - marabozu, hammer, doji
      // variants, engulfing, harami, three soldiers/crows, morning/evening
      // star and the rest of the Nison catalog are ALL already wired, not
      // missing), the full signal-function roster (SIGNAL_FUNCS - candle/
      // bar/ha/line/renko/pf/mtf/indicator/indicatorType/indicatorPeriod/
      // builtinSig/engine) with their call signatures, and the full
      // IndicatorSignal.ind catalog (strategies/custom.ts) - rsi, bbpos,
      // zscore, macdz, slope, streak, wickbias, emasign, hadist, bodypos,
      // psar, fractal, trendpullback, rangezone, plus the generic families
      // selected via a `type` param: madist (12 MA flavors), osc0100
      // (stochk/stochd/willr/ultosc/aroonup/aroondown/mfi), oscpm100 (cci/
      // cmo/tsi/rvi/aroonosc/stochrsik/stochrsid), oscz (roc/mom/ppo/apo/
      // trix/dpo/kst/qstick/awesomeosc/fisher/massindex/natr/histvol/
      // stddev/atrz/hilbert/ulcer), trenddist (supertrend/chandelier/
      // ichimoku), bandpos (keltner/envelope), volflow (obv/ad/cmf/
      // forceindex/eom/nvi/pvi/klinger/chaikinosc/vwapdist), levels (pivot/
      // fib), plus the order-flow/OTC-tick families (ofdelta/ofcumdelta/
      // ofpocdist/ofvapos, otcvdelta/otcvratio/otcstagn). Exists because
      // this entire catalog was already built and already reachable from
      // an MSL script (per direct instruction: "let msl have access to all
      // our indicators and strategies") but had no listing route - a
      // caller with no view of it had no way to know "RSI cross" or
      // "engulfing" were already expressible today, not a gap to build.
      if (path === '/signal_vocab') {
        return json(200, {
          ok: true,
          candlePatterns: CANDLE_PATTERN_NAMES,
          signalFuncs: [
            { fn: 'candle', usage: 'candle(name, dir, conf?, series?)', note: 'any name from candlePatterns[] above, case-insensitive; series "heikin" tests the pattern on Heikin-Ashi bars instead of raw bars' },
            { fn: 'bar', usage: 'bar(variant, dir, conf?, atrK?)', note: 'variant: wide-bull | wide-bear (ATR-relative wide-range bar)' },
            { fn: 'ha', usage: 'ha(variant, dir, conf?, len?)', note: 'variant: flip-up | flip-down | streak-up | streak-down | strong-bull | strong-bear' },
            { fn: 'line', usage: 'line(variant, dir, conf?, lookback?)', note: 'variant: breakout-up | breakout-down | hh-hl | lh-ll' },
            { fn: 'renko', usage: 'renko(variant, dir, conf?)', note: 'brick-trend based' },
            { fn: 'pf', usage: 'pf(variant, dir, conf?)', note: 'Point & Figure column-break based' },
            { fn: 'mtf', usage: 'mtf(factor, dir, conf?)', note: 'resamples to a synthetic higher timeframe (factor x this tf) and checks EMA(8) vs EMA(21) agreement' },
            { fn: 'indicator', usage: 'indicator(ind, op, threshold, dir, conf?, threshold2?)', note: 'op: > | < | between | outside. ind: one of indicatorIds[] below (default params)' },
            { fn: 'indicatorType', usage: 'indicatorType(ind, type, op, threshold, dir, conf?, threshold2?)', note: 'for a generic family (madist/osc0100/oscpm100/oscz/trenddist/bandpos/volflow/levels) - type picks the specific indicator inside it' },
            { fn: 'indicatorPeriod', usage: 'indicatorPeriod(ind, period, op, threshold, dir, conf?, threshold2?)', note: 'same as indicator() but with an explicit period override instead of the default' },
            { fn: 'builtinSig', usage: 'builtinSig(id, dir, conf?)', note: 'id = a builtin strategy id from list_strategies - runs that whole strategy as one signal' },
            { fn: 'engine', usage: 'engine(id, dir, conf?)', note: 'id: renko | pnf | range | tick | footprint | heikin | candle - reconstructs that chart engine\'s vote from candle history, the SAME math the live Signal Panel scanner runs for it. "tick" is a close-price-reconstruction fallback here (no real tick buffer in this path) - for REAL tick data see tick.* in mslRawPrimitives below.' },
          ],
          indicatorIds: [
            { ind: 'rsi', note: 'RSI(period)' },
            { ind: 'bbpos', note: 'Bollinger %B, 0..1' },
            { ind: 'zscore', note: '(close - SMA) / std' },
            { ind: 'donchianpos', note: 'close position inside the N-bar range, 0..1' },
            { ind: 'macdz', note: 'MACD histogram / ATR' },
            { ind: 'slope', note: 'linreg slope / ATR' },
            { ind: 'streak', note: 'signed run of same-colour candles' },
            { ind: 'wickbias', note: '(lowerWick - upperWick) / range' },
            { ind: 'emasign', note: '(emaFast - emaSlow) / ATR' },
            { ind: 'hadist', note: '(haClose - haOpen) / ATR' },
            { ind: 'bodypos', note: '(close - low) / range' },
            { ind: 'psar', note: 'Parabolic SAR trend distance / ATR' },
            { ind: 'fractal', note: 'Williams Fractal breakout distance / ATR' },
            { ind: 'trendpullback', note: 'signed pullback-to-swing inside a confirmed HH/HL or LH/LL structure' },
            { ind: 'rangezone', note: 'signed buy/sell zone near a ranging channel\'s floor/ceiling' },
            { ind: 'madist', note: '(close - MA)/ATR - needs type: sma|ema|wma|dema|tema|trima|kama|hma|vwma|zlema|t3|mcginley|linreg|midpoint' },
            { ind: 'osc0100', note: 'native 0..100 oscillator - needs type: stochk|stochd|willr|ultosc|aroonup|aroondown|mfi' },
            { ind: 'oscpm100', note: 'native -100..100-ish oscillator - needs type: cci|cmo|tsi|rvi|aroonosc|stochrsik|stochrsid' },
            { ind: 'oscz', note: 'z-scored momentum/volatility family - needs type: roc|mom|ppo|apo|trix|dpo|kst|qstick|awesomeosc|fisher|massindex|natr|histvol|stddev|atrz|hilbert|ulcer' },
            { ind: 'trenddist', note: 'signed trend-line breakout distance/ATR - needs type: supertrend|chandelier|ichimoku' },
            { ind: 'bandpos', note: 'position inside a band, 0..1 - needs type: keltner|envelope' },
            { ind: 'volflow', note: 'volume-flow accumulator, rolling z-scored - needs type: obv|ad|cmf|forceindex|eom|nvi|pvi|klinger|chaikinosc|vwapdist' },
            { ind: 'levels', note: 'signed distance to nearest static level/ATR - needs type: pivot|fib' },
            { ind: 'ofdelta', note: 'rolling z-score of per-candle CLV buy/sell delta (candle-approximated order flow)' },
            { ind: 'ofcumdelta', note: 'rolling z-score of cumulative-delta slope' },
            { ind: 'ofpocdist', note: '(close - rolling Volume Profile POC) / ATR' },
            { ind: 'ofvapos', note: 'close position relative to the rolling Value Area (below/inside/above)' },
            { ind: 'otcvdelta', note: 'per-bar REAL tick velocity delta (up-ticks minus down-ticks), OTC tick collector only' },
            { ind: 'otcvratio', note: 'per-bar REAL tick speed ratio (down/up avg ms, log2-signed), OTC tick collector only' },
            { ind: 'otcstagn', note: 'per-bar REAL cluster stagnation (POC print count / median), OTC tick collector only' },
          ],
          mslRawPrimitives: {
            note: 'MSL - raw series/bar/tick primitives, ON TOP of everything above (signal_funcs/indicatorIds are all still boolean/threshold reads; these are CONTINUOUS values a script can pull into a `let` and combine arithmetically with anything else). All already wired and script-callable today in meta_strategy_save/meta_strategy_test_script.',
            seriesType: 'ind.<id>(...) returns a series (chronological, [-1] = latest closed bar) or a bundle (named sub-series, e.g. ind.macd(...).hist). Index with [n] (e.g. s[-1], s[-2]); methods: s.slope(n), s.max/min/mean/stddev(n), s.crossed(otherSeriesOrLevel) [either direction] or s.crossed("up"|"down", level) [one direction - dir must be a quoted string]. Top-level aliases: cross(a, b) (either-direction, same as .crossed with one arg), between(x, lo, hi).',
            indNamespace: 'ind.rsi(period) · ind.ema/sma/wma/hma/kama/vwma/dema/hema(len) · ind.t3(len, v=0.7) · ind.vwap() (UTC-day anchored) · ind.ma("ema"|"hema"|"sma"|"hma"|"wma"|"dema"|"vwma"|"vwap"|"t3"|"kama", len) one selector for every MA type · ind.pmax(maType="ema", maLen=10, atrLen=10, mult=3, src="hl2", wilderAtr=1) PMax (Kivanc Ozbilgic): a SuperTrend-style trailing line built on a moving average (maType sma/ema/wma/tma/var/wwma/zlema/tsf); fields .line (PMax) .ma .dir (+1 up / -1 down) .atr, plus .trend/.tsl (the screener recursion); BUY = pm.ma.crossed("up", pm.line), SELL = crossed("down", ...); a trailing "5m"-style string = timeframe · ind.hull(mode="hma", len=55, src="close") HULL SUITE (InSilico / DashTrader): mode "hma" | "ehma" | "thma", src hl2/hlc3/ohlc4/close/open/high/low; the script trades HULL[0] vs HULL[2], i.e. `h[-1] > h[-3]` (long) / `h[-1] < h[-3]` (short); THMA is evaluated at len/2 like the script; a trailing "5m"-style string = timeframe · ind.lux(swingLen=50, internalLen=5, eqLen=3, eqThr=0.1, obRange=0, obClose=0, confluence=0, fvgAuto=1) LUXALGO SMART MONEY CONCEPTS ported from the TradingView script (analytics/luxsmc.ts), every field a per-bar series so lx.field[-1] is the latest closed bar: STRUCTURE events (1 on the bar they fire, else 0) swing/internal + Bull/Bear + Bos/Choch (e.g. swingBullChoch, internalBearBos), swingTrend/internalTrend +1/-1/0, pivot levels swingHigh/swingLow/internalHigh/internalLow; ORDER BLOCKS swing/internal + ObBull/ObBear (active count), ...In (close inside an active one), ...Top/...Bottom (newest), ...Break (mitigated this bar; obClose 1 = by close, else by high/low; obRange 1 = Cumulative Mean Range volatility filter instead of ATR200); EQUAL highs/lows eqh/eql events + eqhLevel/eqlLevel; FAIR VALUE GAPS fvgBull/fvgBear (formed this bar), fvgBullCount/fvgBearCount, fvgBullIn/fvgBearIn (chart timeframe only); ZONES top/bottom (trailing swing extremes), strongHigh/weakHigh/strongLow/weakLow (price or NaN), pos 0-1 inside that range, premium/equilibrium/discount 1/0; LEVELS pdh/pdl (previous UTC day high/low), pwh/pwl (week, Monday start), pmh/pml (month). A trailing "5m"-style string runs the whole indicator on that timeframe. Needs ~200+ bars for the ATR200-based parts. HONESTY: ported by reading the Pine source and verified on hand-built structures, not against TradingView output; describes structure, no edge measured. Example: `let lx = ind.lux()` / `call when lx.swingBullChoch[-1] == 1 and lx.discount[-1] == 1` · ind.atr(period) · ind.roc(len) · ind.momentum(len) · ind.zscore(len) · ind.obv() · ind.cmf(len) · ind.forceindex(len) · ind.psar() -> series. ind.macd(fast,slow,signal) -> {macd,signal,hist} · ind.bb(len,mult) -> {upper,mid,lower,width,percentB} · ind.stoch(k,d,smooth) -> {k,d} · ind.stochrsi(rsiLen=14, stochLen=14, kSmooth=3, dSmooth=3) -> {k,d} (stochastic of the RSI, 0..100) · ind.adx(len) -> {adx,plusDI,minusDI} · ind.supertrend(mult,len) -> {line,dir} -> bundle. ALL reuse the exact same indicator math analytics/indicators.ts already has (nothing re-derived) - this is the CONTINUOUS-value sibling of indicator()/indicatorType()/indicatorPeriod() above, not a new indicator catalog.',
            crossTimeframe: 'Any ind.*(...) call or ohlc(offset) takes an OPTIONAL trailing timeframe string to read a DIFFERENT timeframe\'s own candle history instead of the signal\'s native tf - e.g. ind.rsi(14, "5m") or ohlc(-1, "1h") while evaluating on the 1m. Valid tf strings: 5s/15s/30s/1m/2m/5m/15m/30m/1h/4h/1d. Fails closed with a clear error if that tf has too little history yet.',
            ohlc: 'ohlc(offset) or ohlc(offset, tf?) - ONE raw historical CLOSED bar as {o,h,l,c,v,body,range,upper_wick,lower_wick} (access fields with .close, .body, etc, no parens). offset -1 = the latest closed bar, -2 = one before that. For custom one-off math no named pattern/indicator covers (e.g. "is the 3rd-to-last candle the widest of the last 10") - use ohlc(-3).range vs a let-bound loop of max()/avg() over several ohlc() calls.',
            live: 'live() - the CURRENTLY FORMING (not yet closed) bar, same {o,h,l,c,v,body,range,upper_wick,lower_wick} shape as ohlc(). Only meaningful in a context that feeds one in - today that is the omni-trader (see omni_trader_status/omni_trader_configure below) and any Autopilot bot with live:true (bot_create); meta_strategy_eval/meta_strategy_test_script/Meta Trader never do (they are candle-close-paced by design), so live() there fails closed with a clear "not available in this evaluation context" error, not a silent zero.',
            mfbFlow: 'mfb.* - LIVE ONLY reads of Myfxbook\'s public Community Outlook (verified real accounts, refreshed ~1/min): mfb.long(["SYM"]) / mfb.short() = % of positions on that side, mfb.skew() = long% - short%, mfb.dir(minPct=60) = +1/-1/0 crowd side (a script decides to follow or fade it), mfb.longLots/shortLots/longPos/shortPos/pos (use pos() to ignore thin symbols), mfb.popularity/traders, mfb.avgLong/avgShort/price, mfb.longPips/shortPips (pips the AVERAGE position is in profit), mfb.longChange(mins) / netLotsChange(mins) = how the crowd moved (0 until history exists, kept in memory), mfb.has/ok/age. HEAT MAP (own feed): mfb.heat(mins) = % price change over the window (mins snaps to 1/5/15/30/60/240/1440/10080/43200), mfb.heatOpen(mins) = that window\'s open, mfb.heatOk(). Pair defaults to the evaluated asset (XAUUSD-op = XAUUSD). A stale feed reads 0; a backtest errors on purpose; OTC pairs have no data. Check the feed with the mfb_status tool.',
            ffFlow: 'ff.* - LIVE ONLY reads of Forex Factory\'s public Trades feed (fetched ~1/min, 6 h kept; counts are DISTINCT TRADERS, the feed has no lot size; any broker spelling of a market is one symbol, e.g. Gold/USD, Gold#, Xauusdc -> XAUUSD; real pairs only). Pair defaults to the evaluated asset, or pass it as the LAST arg: ff.dir(3, "XAUUSD"). ff.ok() · ff.age() · ff.since() · ff.dir(mins, minTraders=2, minShare=0.7) -> +1/-1/0 · ff.longs/shorts/opens/net/traders/closedLong/closedShort(mins) · ff.signal(mins) -> direction of the NEWEST open (one trader is enough) · ff.signalPrice(mins) its price (0 none) · ff.signalAge(mins) seconds · ff.claim(holdMins) spends the signal and mutes the pair until the trade expires (saved strategies only). A stale feed returns 0. Starters: meta:builtin-ff-gold-follow (closed candle past the signal price) and meta:builtin-ff-gold-live (flow + live candle).',
            drawing: 'draw.line(p1, barsAgo1, p2, barsAgo2 [, color [, text [, "right"]]]) · draw.hline(price [, color [, text]]) · draw.zone(top, bottom, barsAgoFrom [, barsAgoTo [, color [, text]]]) · draw.column(top, bottom, barsAgo [, color [, text]]) a floating column between two prices at one bar · draw.label(price, barsAgo, text [, color]) · draw.marker(barsAgo, "up"|"down" [, color [, text]]) - max 300 objects, barsAgo 0 = the latest closed bar. Indicator-pane columns: plot.hist(value [, color | "updown"]).',
            tick: 'tick.delta(windowSec?) / tick.velocity(windowSec?) / tick.ratio(windowSec?) / tick.count(windowSec?) - RAW (not z-scored/thresholded, unlike otcvdelta/otcvratio/otcstagn above) live tick-window stats over the real broker tick buffer, default window 5 seconds, measured back from actual wall-clock now (so a genuine stall - no new ticks for windowSec - correctly reads near-zero, it is not frozen at the last tick\'s own old timestamp). Same real tick data for BOTH OTC and real-market pairs (the "otc" in otcfootprint.ts\'s name is legacy - the sidecar polls the broker\'s actual tick feed either way). Only meaningful where a live tick feed is wired in - same "omni-trader only, fails closed elsewhere" contract as live(). tick.acceleration(windowSec?) -> SCALAR (post-roadmap follow-up session) - the 2nd-derivative primitive previously flagged as missing: this window\'s tick.velocity() minus the PREVIOUS same-width window\'s velocity (a 2-point finite difference, no new engine) - positive = the tape is speeding up, negative = slowing down. Historical SERIES siblings: tick.deltaSeries(windowSec?, buckets?) / tick.velocitySeries(...) / tick.ratioSeries(...) / tick.countSeries(...) - a chronological series of the last `buckets` (default 10, max 50) consecutive non-overlapping `windowSec`-wide (default 5) readings of the same metric, `[-1]` = most recent - usable with every series method (.slope()/.mean(n)/.crossed()/[n]) for rate-of-change on the tape ("velocity rising" = tick.velocitySeries().slope() > 0), not just an instantaneous snapshot.',
            foot: 'foot.poc(windowSec?) / foot.pocTicks(windowSec?) / foot.stagnation(windowSec?) / foot.delta(windowSec?) / foot.speedRatio(windowSec?) - RAW per-price-NODE footprint stats over the real live tick buffer, default window 10s, built on buildFootprint() (analytics/otcfootprint.ts, the SAME engine the footprint chart uses). foot.imbalance("buy"|"sell", ratio, windowSec?) - true if the BUSIEST price node (the level price is currently stalling at) shows a diagonal up/dn tick-count ratio of at least `ratio`x in that direction - the literal "footprint prints an extreme delta cluster, massive volume, no price movement" primitive. foot.consecutiveDense(n, factor, windowSec?) - true if there is a run of at least n PRICE-ADJACENT nodes each printing at least `factor` x the window\'s median row density - the literal "3 to 5 consecutive price nodes printing maximum volume density" primitive. foot.divergence(windowSec?) -> "put-trap"|"call-trap"|"none" - the window\'s Metric-B divergence trap (heavy positive delta closing at the LOW = put-trap, heavy negative delta closing at the HIGH = call-trap); already computed internally by buildFootprint(), newly exposed. foot.exhaustion(windowSec?) -> "up"|"down"|"none" - one side ticking far faster than the other while the OTHER side still has SOME prints (a genuine one-sided thrust, not a one-way gap); also already computed internally, newly exposed. foot.cumulativeDelta(bucketSec?, buckets?) -> SCALAR, RAW running sum of per-bucket delta across the trailing window (the raw, non-z-scored sibling of the ofdelta/ofcumdelta indicator ids). foot.consecutiveImbalance(side, ratio, n, bucketSec?) -> boolean, true iff the last n CONSECUTIVE buckets each show their own POC-row diagonal imbalance of at least `ratio`x in `side`\'s direction - the "stacked imbalance" read, generalizing foot.imbalance() across several consecutive buckets. This is the per-price-level breakdown tick.* deliberately does not have (tick.* is aggregate-over-the-whole-window only). Same "omni-trader only, fails closed elsewhere" contract as live()/tick.*. Historical SERIES siblings: foot.pocSeries(bucketSec?, buckets?) / foot.pocTicksSeries(...) / foot.stagnationSeries(...) / foot.deltaSeries(...) / foot.speedRatioSeries(...) - a chronological series of the last `buckets` (default 10, max 50) footprint-bucket readings of that one field, `[-1]` = most recent, built from ONE buildFootprint() call (reuses its own already-multi-bucket output, nothing re-derived per bucket); a too-thin bucket (<3 ticks) reads back as NaN rather than a misleading zero. POST-ROADMAP FOLLOW-UP SESSION additions, closing §L of claude/msl-capability-matrix.md (the single largest flagged gap in the whole audit): foot.vah(windowSec?, pct?) / foot.val(windowSec?, pct?) -> SCALARs, footprint\'s OWN value area built on real tick-row totals (NOT candle-overlap-estimated volume, distinct from BOTH tpo.vah/val [time-based] and vp.vah/val [candle-overlap-estimated]) - NaN on an empty/too-thin bucket. foot.deltaPct(windowSec?) -> SCALAR, signed delta as a percentage of total prints. foot.deltaVelocity(bucketSec?, buckets?) -> SCALAR, this bucket\'s velDelta minus the previous bucket\'s (rate of change of delta). foot.diagonalImbalance(side, ratio, windowSec?) -> boolean, the classic footprint "diagonal" read: THIS level\'s buy-side prints vs the level BELOW\'s sell-side prints (distinct from foot.imbalance()\'s same-level check). foot.absorption(windowSec?) -> "buy"|"sell"|"none", heavy print density packed into few price rows with closePos staying mid-range despite a real delta - the side whose aggression got absorbed, an explicit documented heuristic (see otcfootprint.ts#footprintAbsorption\'s own header - no universal textbook formula exists for this). foot.unfinishedAuction(windowSec?) -> "high"|"low"|"none", true when the bucket\'s busiest price node (POC) sits AT the bucket\'s own high or low. Two new convenience verdicts also wrap these: footAbsorption, footUnfinishedAuction (see sourceIdentifiers below) - same omni-trader-only, tick-buffer-required fail-closed contract as footDivergence/footStackedImbalance. foot.rowCount(bucketsAgo?, bucketSec?) -> SCALAR, how many price-level rows a given past bucket has (0 = latest, same convention as the *Series accessors\' own `buckets` argument). foot.row(levelIndex, bucketsAgo?, bucketSec?) -> a BUNDLE {price, up, dn, total, delta, imbalance} for ONE row of the raw per-price-level ladder (rows sorted high price -> low; levelIndex 0 is the highest-price row in that bucket, not the POC) - the true historical-ladder-walk this matrix flagged as the one remaining gap in §L\'s "Historical per-price-level data" row: every other primitive above only ever reaches the WHOLE window\'s aggregate (poc/delta/stagnation/...), never a single named row, and only ever the latest bucket, never a past one. MSL has no loops, so a script walks a ladder via explicit foot.row(0, ...), foot.row(1, ...), etc., same named-offset convention as ohlc(offset)/swing.high(offset) - never implicit iteration. Fails closed with a clear "out of range" error on a bad levelIndex, same as every other offset-indexed accessor in this language.',
            renkoPfHa: 'renko.bricks(n?) -> SERIES of the last n Renko bricks\' signed direction (+1/-1, chronological, [-1] = latest brick) · renko.brickSize() -> SCALAR, current ATR-derived brick size in price units · renko.ohlc(offset) -> the brick\'s own full OHLC ({o,h,l,c,v,body,range,upper_wick,lower_wick}, same shape ohlc(offset) returns - v is always 0, a synthetic brick has no meaningful volume), -1 = latest brick. pf.boxes(n?) -> SERIES of the last n Point & Figure columns\' SIGNED box count (+X column/-O column) · pf.boxSize() -> SCALAR · pf.column(offset) -> {top, bottom, boxes} bundle, the column\'s own price boundaries and UNSIGNED box count (read pf.boxes(n)[-1]\'s sign for direction - pf.column() deliberately has no .dir field, to avoid a third, confusing direction representation) · pf.breakout() -> STRING ("call"|"put"|"none")/pf.breakoutName() -> STRING (e.g. "double top", "none")/pf.breakoutAt() -> SCALAR (bar time, 0 if none) - double/triple top-bottom breakout detection (loose-threads sweep): pointFigure() already computed this internally (buySignal/sellSignal/pattern), now exposed; reads the MOST RECENT breakout of either side, honest "none" when none has occurred yet in the window. ha.bars(n?) -> SERIES of the last n Heikin Ashi candles\' signed body direction · ha.streak() -> SCALAR, current signed HA run length (+n green/-n red) · ha.flip() -> SCALAR boolean, true iff the latest HA candle just flipped color · ha.bodyAtr() -> SCALAR, latest HA body size / renko\'s own ATR (how oversized this HA candle is) · ha.ohlc(offset) -> the HA candle\'s own full OHLC, volume carried through from the underlying real candle at the same index (HA smoothing never touches volume). IMPORTANT, a mistake an earlier probe actually hit: .bricks(n)/.boxes(n)/.bars(n) return a SERIES exactly like ind.*(...) does - index it (`renko.bricks(5)[-1] >= 1`), don\'t compare the bare series (`renko.bricks(5) >= 1` fails closed with "a series can\'t be used directly"). renko/pf/ha are METHOD-CALL namespaces - parens are mandatory (`ha.flip()`, not `ha.flip` - the latter is parsed as a FIELD access on a different, older code path and fails closed with "unknown field"). There is no renko.streak()/pf.reversals() - those are NOT the shipped names, despite sounding plausible; the shipped names are exactly bricks/brickSize/ohlc/boxes/boxSize/column/bars/streak/flip/bodyAtr/ohlc as listed above, and there is no bare top-level bricks()/boxes()/brickSize()/boxSize() either - they only exist namespaced (renko.bricks(...), never bricks(...)). All three reuse the EXISTING renkoBricks()/pointFigure()/heikinAshiSeries() engines verbatim (same math the plain renko/pointFigure/heikinAshi verdict reads already call) - this is brick/box/candle-LEVEL pattern access (e.g. "first green HA candle after exactly 3 red ones, oversized") the aggregate verdict reads can\'t express. Same optional trailing tf-string contract as ind.*/ohlc(). No collision with the existing renko/pointFigure/heikinAshi field-access verdict reads.',
            rangeBarsVolumeBarsTpo: 'Three chart engines that previously had NO MSL namespace at all (only reachable through their aggregate rangeBars/volumeBars/tpo verdict sources) - now have one, same method-call pattern as renko/pf/ha. rangebars.bars(n?) -> SERIES of the last n Range Bars\' signed direction (+1 = closed at open+range, -1 = open-range) · rangebars.ohlc(offset) -> a bar\'s full OHLC (range bars are wickless by construction - high=max(open,close), low=min(open,close) - so this is honest, not lossy; v is always 0, a range bar has no meaningful volume) · rangebars.range() -> SCALAR, the current range threshold in price units · rangebars.streak() -> SCALAR, the engine\'s own consecutive-same-direction count. volumebars.bars(n?) -> SERIES of the last n Volume Bars\' signed direction (STORED on VolumeBar.dir as of the loose-threads sweep, read directly rather than re-derived from close>=open) · volumebars.ohlc(offset) -> a bar\'s full OHLC WITH its real accumulated volume in .v · volumebars.threshold() -> SCALAR, the current volume-per-bar threshold · volumebars.volumeSource() -> "feed"|"none", the engine\'s own real-volume-vs-none honesty flag, as a string (never coerced to a boolean). tpo.poc()/vah()/val()/ibHigh()/ibLow() -> SCALARs (NaN when the window is empty, never a misleading 0) - the TPO engine\'s point-of-control/value-area-high/value-area-low/initial-balance-high/initial-balance-low, FINAL whole-window values. tpo.developingPoc(n?)/developingVah(n?)/developingVal(n?) -> SERIES, one value PER PERIOD (not per-candle) recomputed using only periods[0..k] (no look-ahead) - the "where is the profile balancing RIGHT NOW" running read (loose-threads sweep). tpo.singlePrintCount() -> SCALAR, number of thin (one-period) bins in the window · tpo.singlePrintPrice(offset) -> SCALAR, the offset-th single-print bin\'s mid price (throws "no single-print bins yet" when none exist) · tpo.excessHigh()/excessLow() -> BOOLEAN, true when the session\'s highest/lowest touched bin was printed by exactly one period (a clean single-print tail/rejection) · tpo.poorHigh()/poorLow() -> BOOLEAN, true when that extreme bin was printed by 2+ periods (a flat, built-up extreme with no tail) - poorHigh===!excessHigh and poorLow===!excessLow by construction. IMPORTANT: tpo\'s POC is TIME-based (time spent at a price, i.e. TPO letter counts) - there is no VOLUME-based POC anywhere yet (that is a separate, not-yet-built Volume Profile engine); never conflate the two. Lowercase namespace names (rangebars/volumebars) are deliberately distinct from the camelCase verdict-read identifiers (rangeBars/volumeBars) so a typo can never silently swap one for the other. gap.count() -> SCALAR, number of candlestick gaps (open outside the prior bar\'s [low,high]) in the window · gap.direction(offset)/gap.size(offset)/gap.filled(offset)/gap.filledAt(offset) -> the offset-th gap\'s signed direction/|open-prevClose| size/fill status/fill bar-time (throws "no gaps yet" when none exist) - near-meaningless on OTC synthetic pairs (continuous trading, essentially never gap); built for forex/real-market session opens, loose-threads sweep.',
            volumeProfileLineBreakKagiSwing: 'Phase 5/6 of the chart-engine expansion roadmap (see claude/chart-engine-roadmap-progress.md) - 4 brand-new MSL namespaces, each backed by a brand-new pure engine. vp.poc()/vah()/val() -> SCALARs (NaN when the window is empty), the VOLUME-based Point-of-Control/Value-Area-High/Value-Area-Low from analytics/volumeprofile.ts - this is the VOLUME counterpart to tpo\'s TIME-based POC/VAH/VAL; never conflate the two (tpo counts time-at-price via TPO letters, vp spreads each candle\'s volume across the price bins its range overlaps - the same range-overlap proxy footprint.ts already uses and discloses, so vp\'s numbers are `estimated`, never `measured`, same as every other volume-shaped surface in this codebase) · vp.totalVolume() -> SCALAR, the window\'s total approximate volume · vp.hvn(n?)/vp.lvn(n?) -> SERIES of the last n High/Low-Volume-Node price levels. linebreak.bars(n?) -> SERIES of the last n Three-Line-Break lines\' signed direction · linebreak.ohlc(offset) -> a line\'s OHLC (CLOSE-ONLY by construction - high=max(open,close), low=min(open,close), v always 0 - stated honestly in linebreak.ts\'s own header, not a true OHLC-aware line-break) · linebreak.lineCount() -> SCALAR, the configured N-line-break reversal count · linebreak.streak() -> SCALAR, consecutive same-direction lines ending at the last one. kagi.direction() -> SCALAR (1/-1/0), the current Kagi trend · kagi.thick() -> BOOLEAN, true when the line is currently thick ("yang" - price has broken its last shoulder), false when thin ("yin") · kagi.reversal() -> SCALAR, the current ATR-adaptive (or explicit) reversal threshold in price units · kagi.shoulder()/kagi.waist() -> SCALARs (NaN until one has occurred), the high/low set just before the most recent down/up-reversal. swing.structure() -> STRING ("hh-hl"|"lh-ll"|"none"), comparing only the last TWO confirmed swing highs and the last TWO confirmed swing lows - "none" is the honest "no clean structure yet" read, never a forced guess · swing.direction() -> SCALAR (1/-1/0), the signed direction of the most recent confirmed leg · swing.high(offset)/swing.low(offset) -> SCALARs, a confirmed swing high/low\'s price by offset (throws a dedicated "no confirmed swing highs/lows yet" error, not a confusing out-of-range message, when none exist yet) · swing.length() -> SCALAR, the bar-index distance between the last two confirmed swings. HONEST LAG: swing points need `lookback` bars AFTER them to confirm, so the most recent `lookback` closed bars can never have a confirmed swing yet - this is not a bug.',
            useCase: 'tick.*/foot.* (and their *Series siblings) are specifically for strategies whose ENTRY SIGNAL is sub-bar/tick-time (e.g. "tick velocity collapses near zero while delta spikes at a stalling price, then velocity bursts the other way - all within one still-forming candle", or "3-5 consecutive price nodes print extreme density, then velocity reverses"). Every other engine (autopilot, Meta Trader, the OS auto-trader) evaluates on CLOSED candles only - Autopilot literally ignores every non-closed candle event, and Meta Trader/OS-mode poll every 10s in real time but still only ever read closed-candle history. live()/tick.*/foot.* need the omni-trader to have any data to read. renko.*/pf.*/ha.* have no such restriction - they work anywhere ind.*/ohlc() does, same as every other candle-history primitive.',
            state: 'since(boolExpr) / streak(boolExpr) - persisted CROSS-CYCLE memory, unlike everything else above (which only ever sees the CURRENT evaluation). since(cond) = whole closed bars since cond last evaluated true (0 while true, a large sentinel if never true yet). streak(cond) = the current run-length of consecutive closed bars cond has been true (0 once false). Scoped per spec id + asset + tf + the call site\'s own position in the script, so two since()/streak() calls never share memory even with an identical-looking condition. Works everywhere a script runs (meta_strategy_eval, meta_strategy_test_script, Meta Trader, the omni-trader) - unlike live()/tick.*/foot.*, these do NOT need the omni-trader. In-memory (resets on a backend restart) and reset whenever the spec\'s script is re-saved (meta_strategy_save), so edited logic never resumes counting from a stale prior version. Use case: "call when streak(upCandle) >= 3" (3 consecutive up bars), "put when since(bearishEngulf) <= 1 and tick.delta(5) < 0" (fire within 1 bar of a pattern, gated by live tick delta).',
            binanceData: 'binance.* - REAL volume, delta and footprint from Binance public market data, for BTCUSD and ETHUSD only (IQ Option sends no volume for them). binance.volume(off?, tf?) binance.buyVolume() binance.sellVolume() binance.delta() binance.deltaPct() binance.trades() binance.poc() binance.pocPos() binance.footShare() binance.real() binance.complete() binance.ok() binance.cumDelta(n?, tf?). LIVE ONLY lead/lag reads (Binance vs IQ price streams): binance.gap() = how far Binance is above(+)/below(-) IQ in basis points after removing their usual difference, binance.leadMs() = how many ms IQ trails Binance (negative: IQ leads), binance.leadCorr(), binance.leadStable() (share of recent estimates where Binance led, 0..1), binance.leadOk() (fresh streams and Binance clearly leads). Offset -1 (default) = last closed bar. Add an input named dataSource (iq / volume / binance) to a strategy to choose IQ candles, IQ candles with Binance volume, or Binance candles; px.volume then carries Binance volume. This is Binance market activity merged by the minute, not IQ Option own quote; a bar the feed does not hold completely reads as no data (0).',
            anchorDiff: 'anchor.* - the ANCHOR-DIFFERENCE chart: every candle measured from the close of the last COMPLETED period (default "4h"; also "15m" "30m" "1h" "1d" "1w" or any <n>m/<n>h/<n>d). Gap example: yesterday close 1.15, price 1.17 -> gap +0.02. The anchor period is the FIRST string argument, an optional second string is the candle timeframe: anchor.z("4h"), anchor.z("1h", "5m"). Make it switchable with an input: `input per = "4h" options "15m","30m","1h","4h","1d","1w"` then anchor.z(per). Offsets like every namespace: -1 = latest bar (default), -2 = the one before. Reads: anchor.anchor() the anchor price, open()/high()/low()/close()|diff() the difference candle, ohlc(), z() gap in ATR units, atr(), tr(), roc() percent change of the gap over config anchor.rocPeriod (default 5) bars (0 when the earlier gap is under 0.3 ATR or on the other side of the anchor), rocAtr() = gap change in ATR units (always defined), cross() +1/-1/0 close crossed the anchor this bar, above(), rolled() first bar of a new anchor, sinceCross(), sinceRoll(), diffSeries(n?)/zSeries(n?)/rocSeries(n?)/rocAtrSeries(n?), ok(). PERIOD-RESET INDICATORS (the anchor own way, measured on the path of the gap since the anchor close; each anchor period starts from nothing so a roll never fakes a spike; expanding window until the period has enough bars): rsi(), cci(), mfi() (real prices x volume; 50 when no volume), atr() = ATR of this period only, rsiBars() bars of the period so far (small = weak read), atrNorm() = the plain ATR that is the unit for z / roc / zones. For the ordinary price versions use the candle indicators (tech.rsi etc). KAGI YIN / YANG ON THE GAP PATH (restarts at every roll; the line starts at the anchor, reverses when the gap pulls back by anchor.kagiMult x ATR, default 1; the anchor is only a side marker, never a shoulder or waist): kagiDir() +1 up / -1 down, kagiThick() +1 yang (broke above the last shoulder) / -1 yin (broke below the last waist) / 0 until one is broken, kagiState() 1 yang above the anchor (strong), 2 yang below it (recovering), -1 yin below (weak), -2 yin above (fading), 0 unknown, kagiFlip() +1/-1 on the bar thickness flips, kagiRev() +1/-1 up / down reversal, kagiMixed() +1 state just became 2 (reclaim attempt) / -1 just became -2 (fade), kagiLines(), kagiSince() bars since the last flip, kagiShoulder()/kagiWaist() gap values and kagiShoulderZ()/kagiWaistZ() in ATR (0 when none). The afterUp / afterBull / afterMove signal names also take kagiFlip, kagiRev and kagiMixed.OTHER REFERENCES (the anchor string takes a suffix): "4h:open" this period open, "4h:high" / "4h:low" the previous period high / low, "4h:vwap" VWAP anchored at the period start (volume-weighted; time-weighted when candles carry no volume, as on IQ OTC), "asia" / "london" / "ny" the open of that session (UTC hours 0-7, 7-12, 12-21; bars only inside the session), "round" the nearest round number (auto step 10^(floor(log10 price)-2), or config anchor.roundStep). MULTI-ANCHOR READS: anchor.align("4h", "1d") +1 all gaps above / -1 all below / 0, alignZ() the weakest z with sign when aligned, stretch(zmin, "4h", "1d") +1 all z >= zmin / -1 all <= -zmin, diverge("4h", "1d") +1 first above and second below / -1 the reverse, breadth(...) anchors above minus anchors below (up to 6 anchors, latest bar only, 0 when an anchor has no bar now). YOUR OWN CONDITIONS WITH STATS: anchor.now("sweep=1 & kagiState=2 & adx>25 & !squeeze & z@1d<0", -1) is true when every clause holds on that bar (clauses joined by &; field, !field, field op number with > >= < <= = !=; field@1d reads the same field from another anchor at the same candle time), and anchor.whenUp / whenBull / whenMove / whenVisits / whenReady("condition", h, offset?) report what happened h = 1, 3 or 5 bars after EARLIER bars where all clauses held (settled outcomes only, newest 400 bars, neutral 0.5 / 0 until 20 visits and when the condition is not true on that bar). Always put the number h after the condition string. Fields are any numeric / boolean anchor read (z, roc, rsi, adx, kagiState, sweep, fvg, inDemand, ...). ANCHOR OWN SHOCK & PRESSURE (not story.sp: own measures, own parameters; measured on the gap path of the forming anchor period in ATR units): anchor.sp("4h", options) and anchor.ssp("4h", options) (+ spText / sspText) return a bundle (direction, case, pressure, shock, shockVal = burst in ATR, pressureVal = drift in ATR, pressureEff, stretch = gap in ATR, bars, text). PRESSURE = the drift from the anchor up to the start of the burst: |drift| >= pressureZ ATR and steady (efficiency = |net| / path >= eff), after at least minBars bars. SHOCK = the gap move over the last burst candles >= shockZ ATR. sp: pressure and shock in the SAME direction while the gap is already stretched (|z| >= stretchZ): mode=fade (default) trades against it (up -> put, down -> call), mode=follow trades with it. ssp: steady pressure and NO shock, traded WITH the trend: trend=side (default, above / below the anchor), trend=kagi (yang up / yin down), trend=ema (EMA20 vs EMA50 of the chart). Parameter strings: "shockZ=1" "pressureZ=1" "eff=0.5" "burst=3" "stretchZ=1" "minBars=6" "mode=fade" "trend=side", e.g. anchor.sp("shockZ=1.5", "mode=follow", "4h"); defaults can be changed with the configs anchor.spShockZ / spPressureZ / spEff / spBurst / spStretchZ / spMinBars. Per-bar reads spShockZ(), spDriftZ(), spEff(), spPressure(), spShock(), spSignal() (+1 call / -1 put), sspSignal() work in anchor.now / whenUp conditions and afterUp("spSignal", h). Works on every anchor reference, candle resolution only (backtests), defaults are first guesses and not fitted; each anchor period starts from nothing, so the first bars of a period give no signal. BUILT-IN PROFILE + DELTA of the current anchor period (resets at each roll, developing bar by bar, no footprint/tick/vp chart needed): poc()/vah()/val() price, pocZ()/vahZ()/valZ() in ATR from the anchor, pocDist(), inValue(), periodVol(), periodBars(), volReal() (true when candles carry volume; otherwise the profile is time-weighted, TPO-style - IQ OTC candles have no volume), delta() (weight x close-location value), cumDelta(), cumDeltaPct(), deltaDiv() (+1/-1 bullish/bearish divergence between price and cumulative delta). These are candle ESTIMATES of pressure and of where trade happened. REAL ticks (live only, omni-trader / tick feed; fail closed elsewhere): tickCount(), tickDelta() (tick rule), tickDeltaPct(), tickPoc()/tickVah()/tickVal()/tickPocZ(), tickSpanSec() over the ticks since the current anchor period began. BUILT-IN TREND STRENGTH: adx()/plusDI()/minusDI() (Wilder, config anchor.adxPeriod default 14, identical to tech ADX; 0 until warmed up) and diCross() +1/-1. BUILT-IN STRUCTURE (swings confirmed anchor.pivotLen bars later): trend() +1 HH+HL / -1 LH+LL / 0 mixed, swingHigh()/swingLow(), swingHighDist()/swingLowDist() in ATR from the close (99 when none), bos() +1/-1 close broke the last swing WITH the trend, choch() +1/-1 close broke the last swing AGAINST the trend (change of character), sweep() -1 wicked above the swing high and closed back under / +1 the mirror below the swing low, eqHigh()/eqLow() equal highs / lows (booleans). BUILT-IN CANDLE PATTERNS (+1 bullish / -1 bearish / 0): engulf(), pin(), soldiers() (three soldiers / crows), star() (morning / evening), marubozu(); booleans inside(), outside(), doji(). BUILT-IN PSYCHOLOGY: exhaust() direction of the expected reversal when the gap is stretched >= 2 ATR and the bar shows a rejection wick, reject() +1/-1 anchor touched and held (support / resistance), anchorTouch(), trap() -1 failed break of the period high (bull trap) / +1 failed break of the period low, climax() +1/-1 body >= 1.8 ATR, streak() signed run of same-colour candles, er() efficiency ratio 0..1 (conviction vs chop). EXTENDED PATTERNS (+1/-1): harami(), tweezer(), threeInside(), piercing() (piercing line / dark cloud), hammer() (+1 hammer after a fall / -1 hanging man after a rise), invHammer() (+1 inverted hammer / -1 shooting star), beltHold(), threeStrike(), kicker(). FAIR VALUE GAPS: fvg() +1/-1 on the bar a 3-candle gap forms (>= 0.1 ATR), fvgTap() a bull / bear gap was revisited this bar, inFvg() close inside one, nearest open gaps fvgBullTop()/fvgBullBottom() below and fvgBearTop()/fvgBearBottom() above the close (0 when none; a gap dies when a close goes through it). ORDER BLOCKS (last opposite candle before a BOS/CHoCH): obTap(), inOb(), obBullTop()/obBullBottom()/obBearTop()/obBearBottom(). PREMIUM / DISCOUNT of the swing range: pdPos() 0..1, pdZone() -1 premium / +1 discount, ote() boolean (0.62-0.79 retrace). RANGE: inRange() boolean, rangeHigh()/rangeLow() of the prior 20 bars when they span <= 3.5 ATR, rangeBreak() +1/-1, retest() +1/-1 (break level retested within 10 bars). CHART PATTERNS (events on the neckline break, once each): double() -1 double top / +1 double bottom, hs() -1 head & shoulders / +1 inverse; TRENDLINES: tlSupport() / tlResist() price of the line now (rising line through the last two swing lows, falling through the last two swing highs; 0 when none), tlBreak() +1/-1, wedge() -1 rising / +1 falling, channel() +1/-1 parallel slopes. MORE PSYCHOLOGY: capitulation() +1 selling climax / -1 buying climax = expected reversal (needs a >= 2 ATR bar after a run; when candles carry real volume it also needs a 1.8x volume spike), fomo() +1/-1 crowd chasing a stretched move, gapFill() share of the opening gap of the period already closed (1 = fully), gapFilled() boolean, stopHunt() +1/-1 a sweep followed within 3 bars by a close beyond the sweep bar. MARKET STATE: volRatio() ATR vs its 50-bar average, squeeze() boolean (<= 0.75), expansion() +1/-1 big bar out of a squeeze, hour() UTC, session() 1 Asia 2 London 3 New York 0 off, regime() 2 squeeze / 1 trending (ADX >= 25 and er >= 0.4) / -1 chop (ADX < 18) / 0 normal. All afterUp/afterBull/afterMove/afterVisits/afterReady signal names also cover: harami, tweezer, threeInside, piercing, hammer, invHammer, beltHold, threeStrike, kicker, fvg, fvgTap, obTap, rangeBreak, retest, double, hs, tlBreak, capitulation, fomo, stopHunt, expansion. WHAT HAPPENED AFTER A SIGNAL: afterUp(\"bos\", h) / afterBull / afterMove / afterVisits / afterReady (h = 1, 3, 5; optional offset third; signal names: diCross, bos, choch, sweep, engulf, pin, inside, outside, doji, soldiers, star, marubozu, exhaust, reject, trap, climax, eqHigh, eqLow) = outcomes h bars after EARLIER bars with the same signal value, settled only, neutral 0.5 / 0 until 20 visits and when the signal is not active on that bar; newest 40 bars only. Always pass h (a lone string is read as the anchor period). BUILT-IN SUPPORT / RESISTANCE (swing pivots confirmed anchor.pivotLen bars later, default 3; pivots within 0.25 ATR merge into one level): support()/resistance() nearest level at or below / above the close, supportDist()/resistanceDist() in ATR from the close (99 when none), supportZ()/resistanceZ() in ATR from the anchor, supportTouches()/resistanceTouches(), hasSupport()/hasResistance(); PERIOD LEVELS: pHigh()/pLow() this anchor period so far, prevHigh()/prevLow() the last completed period, plus pHighZ()/pLowZ()/prevHighZ()/prevLowZ(). BUILT-IN SUPPLY / DEMAND ZONES (a tight base of candles <= 0.8 ATR followed within 3 bars by a one-direction impulse >= anchor.impulseAtr ATR, default 1.5; zone = the base high-low; killed when a close goes through it): demandTop()/demandBottom()/demandFresh()/demandTests()/demandAge()/demandStrength()/demandDist()/inDemand()/tapDemand()/hasDemand()/demandCount() and the same for supply (supplyTop ... supplyCount); the nearest zone below the close for demand, above for supply. S/R and nearest-zone reads are kept for the newest 40 bars. Candle-derived, no look-ahead, NOT a proven edge. HONEST NOTES: inside one anchor period the difference is the price shifted by a constant, so atr/tr/cci/rsi equal the price versions (computed on price so a roll never fakes a spike); mfi needs real prices; what is new is the gap, z, roc, rocAtr, cross and rolled. The candle window must contain at least one completed anchor period before the bar (4h needs 240+ one-minute bars) - otherwise the script fails closed with a message. Research status: on ~3 days of BTC 1m data, FADING a stretched gap (anchor crossings, gap accelerating away) held 3-5 bars won ~55-62% vs ~50% coin flip - NOT proven (one asset, a few days, many setups tried); backtest across assets before trusting.',
            baselineTickbarIvhv: 'POST-ROADMAP FOLLOW-UP SESSION - 3 more namespaces closing claude/msl-capability-matrix.md gaps that had the exact same shape as the pre-Phase-2 rangeBars/volumeBars/tpo gap (an engine existed, or a chart rendered, with ZERO MSL raw-primitive access). baseline.value()/deviation()/deviationPct()/above()/cross()/deviationSeries(n?) - the Baseline chart previously had NO backing analytics module at all; baseline.value() is the window\'s first close (matching the frontend\'s own existing render rule exactly), deviation/deviationPct measure current price against it, cross() is signed crossing direction on the most recent bar (+1/-1/0). A real `baseline` verdict source now also uses this same engine instead of placeholder logic. tickbar.bars(n?, per?)/ohlc(offset, per?)/direction(per?)/duration(per?)/dataSource() - real tick-count bars (default 10 ticks/bar, wraps analytics/tickbars.ts#tickBars) - dataSource() returns "tick" (real ticks, omni-trader only) or "candle" (honest fallback to candle-close pseudo-ticks everywhere else) - ALWAYS relay which mode is active, never present the fallback as real tick data. tickbar.avgGapMs(per?) -> SCALAR, median inter-observation gap in milliseconds (loose-threads sweep: reuses tickdesk.ts#medianTickGapMs, does not reimplement) - NaN with fewer than 2 points. ivhv.hvNow(window?)/hvSeries(n?)/realizedUpProb(window?)/change(lookback?)/percentile(lookback?) - realized/historical volatility, purely candle-derived (rolling stddev of log returns, annualized). ivhv.ivNow() -> SCALAR (loose-threads sweep, the raw IV accessor previously deliberately left out) - reads the SAME live `payout.value` source payout.* exposes, run through ivFromPayout() for the payout-implied breakeven-probability proxy (the closest honest IV-analog this OS can compute - never "implied volatility" unqualified); NaN when no payout source is wired into this evaluation (no historical replay path) or the account reports none. ivhv.ratio(window?) -> SCALAR, ivNow()/hvNow() - NaN whenever either side is NaN or hvNow() is 0.',
            cnn: 'cnn.* - a small 1-D CONVOLUTIONAL NETWORK trained on closed candles (analytics/mslcnn.ts: pure TypeScript, no framework - conv1d/relu/maxpool/dense + Adam, hand-derived backprop). Reads the last `window` bars as shape channels and learns P(close[t+horizon] > close[t]). CAUSAL: trains only on settled samples, holds the newest 20% (by time) OUT, re-fits from fixed seeds every `refit` bars and reuses the weights in between. Candle-derived (works live, in panels, traders and the backtester; needs candle times). EVERY method takes the same optional numbers first: (horizon 1-10 = 1, window 16-64 = 32, epochs 3-40 = 10, refit 5-100 = 25, mode 0-2 = 0). MODE 0 basic = the pair\'s last ~240 bars, 4 channels, one net; MODE 1 deep = the pair\'s stored history (up to 1200 bars), 8 channels (+ volume, hour of day, trend vs 20-bar mean), an ensemble of 3 nets; MODE 2 pooled = deep + up to 7 peer pairs of the same class (real/OTC) on the same timeframe, ONE shared model per timeframe so a panel fits once for the whole universe. ok() prob() P(up) 0..1, dir() +1 if >= 0.55 / -1 if <= 0.45 / else 0, conf() 40..90, valAcc() held-out accuracy, valN() held-out count, pValue() one-sided chance of that accuracy on a coin flip, ece() held-out calibration error, trainN(), loss(), age() bars since the last fit, honest() = valN >= 30 AND pValue <= 0.05, calibrated() = ece <= 0.10. HONESTY: a small net is a high-variance pattern fitter - the honest gate still passes ~5% of the time on pure noise (more when many pairs are scanned), so Walk-Forward before trusting it; modes 1-2 give hundreds of held-out bars, which is what makes the gate meaningful (synthetic: planted autocorrelation 75% held-out pooled; random walks 53% over 234 gated trades = chance). Use it as a CONFIRMATION filter on other strategies (price_action cnnGate) before trading it alone. Example: `call when cnn.honest(1, 32, 10, 25, 1) and cnn.prob(1, 32, 10, 25, 1) >= 0.57\\nconfidence = 60`.',
            sig: 'sig.* - HOW MANY BARS AGO did THIS script\'s own signal fire (analytics/strategylang.ts sigMethod). WIN-STREAK GATE: sig.won(n?, lookback?) = true when the last n SETTLED signals of this script on this pair (any side, settled by its own `expiry =` minutes, default n 2, lookback 300 bars) all won - false until n signals have settled; sig.winRate(n?, lookback?) = their win % (0 when none). Use `call when raw and sig.won(2)`. The script is re-run on the series with its newest j bars removed (the backtester\'s replay). age(k?) = bars since call/put last fired (0 = newest closed bar, 99 = none within k bars; k 1-30, default 10), callAge(k?), putAge(k?), dir(j?) = the signal j bars ago (1/-1/0), started(k?) = how long the CURRENT uninterrupted same-side signal has been on (0 = began this bar, -1 = no signal now) - use it for patterns that keep firing several bars, fresh(maxAge?, k?) = fired within the last maxAge bars (default 1), count(k?). Inside the replay sig.* reads neutral (age 0, fresh true) so a script can gate on its own raw signal: `call when raw and sig.fresh(1)` (sig.age() then measures how old `raw` is). Works for CANDLE-DERIVED scripts (ind.*, ohlc, pat.*, smcx.*, cnn.*); verdict sources, other timeframes, partner pairs, ticks and since()/streak() are NOT replayed and make sig.* fail with the replay\'s own error instead of guessing. Cost: k+1 extra runs of the script per evaluation (shared by every sig.* call). Use it in panels to hide stale rows: `if sig.age() > 2 then panel.hide() end`.',
            pv: 'PRICE / VOLUME relationship readers (analytics/mslpv.ts) over the last n closed bars (n = first arg, default 30, range 10-120), needs 40+ bars. ALWAYS gate on pv.volumeOk(): OTC and some feeds have flat or missing volume, and then every reader returns 0 (no invented relationship). Methods: ok(); volumeOk() BOOLEAN; corrRet(n?) correlation of signed bar change with volume (>0 = volume heavier on up bars); corrAbs(n?) correlation of |bar change| with volume (the usual big-moves-have-volume link); corrLevel(n?) correlation of close level with volume (what the Price-Volume Corr indicator shows - dominated by trend); relVol(n?) last 3 bars volume / mean of the n before; tilt(n?) up-bar volume share minus down-bar volume share, -1..+1; effort() last bar relative volume / relative range (>1 absorption, <1 easy movement). HONESTY: describes the CURRENT window only; no predictive edge is claimed - backtest first. Example: `call when pv.volumeOk() and pv.corrRet() >= 0.25 and pv.tilt(10) >= 0.35 and pv.relVol() >= 1.1\\nconfidence = 55`.',
            pair: 'CROSS-PAIR READS at the same minute (live, Replay Lab and meta_strategy_backtest; not walk-forward / cross-asset). `bar` counts this pair\'s own closed bars, -1 = latest (default). pair.close("EURUSD", -1) and open/high/low/volume = the named pair\'s candle at that bar\'s time (quoted ticker, at most 6 pairs). pair.fair(-1) = what a cross should cost from its two dollar pairs (EURGBP = EURUSD / GBPUSD); pair.gap(-1) = close minus fair in 1/100 of a percent, + = this pair is dear. pair.baseMove(15) / pair.quoteMove(15) = how far the first / second currency moved against the average of the eight main ones over 15 bars (same unit; second argument = the bar it ends on). pair.ok() / pair.ok("EURUSD") = readable now. A missing candle fails the script closed.',
            smt: 'SMT DIVERGENCE (Smart Money Technique) between THIS pair and a PARTNER pair (analytics/smt.ts). The partner is the FIRST argument, a quoted ticker: smt.bearish(\"GBPUSD\") / smt.bullish(\"GBPUSD\") BOOLEAN - one of the two made a new high (low) over the last `recent` bars versus the prior window and the other did not (bearish at highs, bullish at lows); smt.dir(partner) STRING \"bullish\"|\"bearish\"|\"none\"; smt.ok(partner) BOOLEAN - enough timestamp-aligned bars AND the pair really co-moves (return correlation before the window >= 0.5; every reader returns false/none otherwise); smt.corr(partner) that correlation; smt.leads(partner) +1 when THIS pair took the extreme, -1 when the PARTNER took it, 0 for no divergence. Optional trailing arguments after the partner: inverse (true for an inversely related pair such as USDCHF - the partner is mirrored first), lookback (12-120, default 24), recent (3-60, default 8). Works in meta_strategy_eval, Meta Trader, Omni Trader and in a SINGLE-ASSET meta_strategy_backtest whose script names the partner as a quoted literal (the backtest loads the partner\'s candles and only shows each bar the partner bars already open at its time); NOT in walk-forward / cross-asset backtests (fail closed). Fails closed when the partner has no data. HONESTY: on correlated random walks this fires on roughly 1 window in 5 and trading it settled ~50% (no edge); a divergence is context, not a trigger. Example: `call when smt.ok(\"GBPUSD\") and smt.bullish(\"GBPUSD\") and smt.leads(\"GBPUSD\") == -1 and ind.rsi(14) < 45\\nconfidence = 55`; inverse pair: `put when smt.bearish(\"USDCHF\", true)\\nconfidence = 52`.',
            mmxm: 'MARKET MAKER MODEL (MMXM, buy / sell) lifecycle reader (analytics/mslmmxm.ts), CAUSAL on closed candles, needs 60+ bars: an ORIGINAL CONSOLIDATION (a 14-bar block with efficiency ratio <= 0.3 and width <= 3.5 ATR) -> a SELL-SIDE (buy-side) CURVE that breaks the consolidation low (high) by >= 1.5 ATR, travels >= 4 ATR from its midpoint, starts within 40 bars of the consolidation and is directional (efficiency ratio >= 0.5) to the window extreme (often sweeping a prior low/high, reported as swept()) -> the SMART-MONEY REVERSAL, a CLOSE back through the last lower-high (higher-low) of the curve -> the opposite curve back toward the consolidation, whose far edge is the TARGET. Candle-derived: works in meta_strategy_eval, Meta Trader, Omni Trader AND meta_strategy_backtest. Methods: ok(); model() STRING \'buy\'|\'sell\'|\'none\'; phase() 0 none / 2 curve done awaiting the reversal / 3 reversal just confirmed (<= 5 bars) / 4 reversal curve running / 5 target reached; buy()/sell() BOOLEAN - model is in phase 3 or 4 (the entry window); progress() 0..1.5 from the curve extreme toward the target; target() / invalidation() (the curve extreme - a new extreme beyond it voids the model) / mss() (the reversal trigger level) / consolHigh() / consolLow(); sinceMss() / sinceExtreme() bars; swept() BOOLEAN. HONESTY: one mechanical reading of a discretionary template, fitted to the SHAPE. It is causal (never uses bars after now) but describes structure; on planted cycles it reads the right model and phase in both directions; on pure random walks it labels a model on ~13% of bars (~4% inside the phase-3/4 entry window) and trading buy()/sell() (3-bar expiry, 2,567 trades) settled 49.7% = no edge on a null market; no real-market win rate has been measured - backtest first. The thresholds (14-bar consolidation, 4 ATR curve, reversal within 25 bars, model ages out 30 bars after the reversal) are conventions, not tuned values. Example: `call when mmxm.buy() and mmxm.progress() < 0.6 and mmxm.sinceMss() <= 8\\nput when mmxm.sell() and mmxm.progress() < 0.6 and mmxm.sinceMss() <= 8\\nconfidence = 55`.',
            smcx: 'The three SMC CONTEXT concepts as CANDLE-DERIVED primitives (analytics/mslsmcx.ts over analytics/smc.ts): equal highs/lows liquidity pools, rejection blocks, inducement. Works in meta_strategy_eval, Meta Trader, Omni Trader AND meta_strategy_backtest (the bare smc:<KIND> verdict sources read none in a backtest; these re-read the series every bar). Needs 60+ closed bars with timestamps (reads the last 300). Methods: ok(); eqhNear(k?)/eqlNear(k?) BOOLEAN - an UNSWEPT equal-highs pool above / equal-lows pool below price within k ATR (default 1); eqhDist()/eqlDist() ATR distance to that pool (99 = none); eqhTouches()/eqlTouches() swing touches in the pool (0 = none); rejBull()/rejBear() BOOLEAN - a still-valid rejection block (wick >= 2x body and >= half the range on a 0.8+ ATR swing candle, not closed through); rejBullIn()/rejBearIn() price currently inside that block\'s wick zone; rejAgo(\"bull\"|\"bear\") bars since the newest block (99 = none); idmBull(n?)/idmBear(n?) BOOLEAN - an inducement take (a pullback\'s minor swing wicked through and reclaimed inside a trend) within the last n bars (default 3, max 10); idmAgo(\"bull\"|\"bear\") bars since (99 = none); pdOk()/pdPos()/pdSpanAtr() - the DEALING RANGE between the latest confirmed swing high and low (>= 1.5 ATR wide): pdPos 0 = range low (deep discount), 0.5 = equilibrium, 1 = range high (deep premium), not clamped; premium(k?) = pdPos > k, discount(k?) = pdPos < k (k default 0.5). An equal-highs pool is a liquidity MAGNET above price, not a reversal call - combine it with a trigger (a sweep, a close back inside). HONESTY: these detect SHAPES; no real-market win rate has been measured for any of them - backtest on your pair and expiry first. Example: `call when smcx.rejBullIn() and smcx.rejAgo(\"bull\") <= 20 and ind.rsi(14) < 45\\nconfidence = 55`; liquidity-grab fade: `put when smcx.eqhNear(0.5) and signal.ranging() and ind.rsi(14) > 60\\nconfidence = 52`. BLOCKS/VI/JUDAS/SOUP (analytics/mslpatterns.ts, candle-derived, backtestable): mitBull()/mitBear() BOOLEAN - a mitigation block (lower low then a failed lower low that breaks the intervening swing high; block = last opposing candle, dies on a later close beyond); mitBullIn()/mitBearIn() price inside it; mitAgo(\"bull\"|\"bear\"); propBull()/propBear() propulsion block (a 0.7+ ATR candle tapping an unviolated same-direction order block and closing beyond it), propBullIn()/propBearIn(), propAgo(dir); viBull()/viBear() volume imbalance (candle bodies do not touch but wicks overlap, still unfilled, within 40 bars), viBullIn()/viBearIn(), viAgo(dir), viSizeAtr(dir) - NOTE feeds that open each candle at the prior close have no VI at all; judasBull(session?,k?)/judasBear (session 0 Asia 00:00, 1 London 07:00, 2 New York 12:00 UTC: a 0.75+ ATR fake move within 3h of the open then a close back through the open; needs timestamps), judasAgo(session?); soupBull(period?,k?)/soupBear (turtle soup: an undercut/exceed of the prior period-bar extreme, default 20, extreme at least 4 bars old, closed back inside within k bars default 3), soupAgo(dir, period?). HONESTY: shapes only; on random walks they settle ~50% (mit 50%, prop 50%, vi 50%, soup 51%, judas ~46% on small samples) - no edge measured.',
            ww: 'WEIS WAVE (analytics/weiswave.ts), causal on CLOSED candles, needs 60+ bars: price is cut into up-waves and down-waves, the volume of each wave is summed, and the running wave is read as EFFORT vs RESULT against the previous same-direction wave. Cut by args: ww.x(\\"atr\\", thr) default - a wave turns when the close reverses thr x ATR14 (default 1); ww.x(\\"close\\") - classic close-to-close direction. Trailing string = timeframe. Methods: ok(); dir() STRING call/put/none; strength() 0..100; reason(); weak() new extreme on less volume (divergence); strong() new extreme on more volume; absorption() big effort small result; shortening(); hot(); newExtreme(); waveDir() +1/-1; waveVol() waveBars() waveMove() (ATR); volRatio() effortRatio() prevVol() prevMove() count(); volumeOk() false means the feed has no usable volume and true range stands in. dir() reads a spent wave as the other way (weak/absorption/shortening) and a fuelled new extreme as with-the-wave. HONESTY: describes where volume and price disagree; edge unproven - backtest per pair and expiry. Example: `call when ww.ok() and ww.dir() == \\"call\\" and ww.strength() >= 40\\nexpiry = 3`.',
            wyckoff: 'WYCKOFF accumulation / distribution SCHEMATIC reader (analytics/mslwyckoff.ts), causal on CLOSED candles, needs 150+ bars: a clear PRIOR TREND (>= 3 ATR, efficiency ratio >= 0.35) ends at a high-effort CLIMAX bar, followed by a sideways TRADING RANGE (efficiency ratio <= 0.2, both edges tested, mid-line crossed repeatedly; support/resistance are the 8th/92nd percentile lows/highs so spring wicks do not move them). Accumulation = after a down-trend, distribution = after an up-trend. Phases: A range young after the climax, B building the range, C spring (poke below support reclaimed within 3 bars) / upthrust (mirror), D SOS / SOW (decisive expansion close through the far edge) with its LPS / LPSY pullback, E price 2+ ATR beyond the range. Volume counts toward climax/SOS effort only when the feed\'s volume varies (volumeOk()); on flat-volume feeds (many OTC) true range is the effort measure. Methods: ok(); schematic() -> STRING \'none\'|\'accumulation\'|\'distribution\'; phase() -> STRING \'none\'|\'A\'..\'E\'; stage() 0..5; accumulation()/distribution() BOOLEAN; dir() +1/-1/0; support()/resistance()/rangeBars(); priorTrend() signed ATR; sinceRange(); climax()/spring()/upthrust()/sos()/sow()/lps()/lpsy() BOOLEAN; volumeOk(). A cycle that fails after SOS (price falls back through the broken edge) reads none. HONESTY: this detects the SHAPE. On planted cycles it reads the right schematic and phase in ~97% of runs (both directions) and on random walks ~99.8% of bars read none, but a planted market contains the structure by construction, so that proves the machinery only. Whether real markets follow Wyckoff schematics is NOT established - backtest on your pair and expiry first. Example: `call when wyckoff.accumulation() and wyckoff.phase() == \\"D\\" and wyckoff.sinceRange() <= 6\\nconfidence = 55`; spring entry: `call when wyckoff.spring() and wyckoff.phase() == \\"C\\"\\nconfidence = 50`.',
            amd: 'ACCUMULATION / MANIPULATION / DISTRIBUTION (ICT \'Power of 3\') phase detector (analytics/mslamd.ts) - a causal state machine on CLOSED candles: a tight consolidation box (ACCUMULATION: the box\'s mean true range <= 0.65 of the prior 40 bars\' and its range <= 2.5 prior ATR) -> a poke beyond one side by more than max(0.1 ATR, 0.75 of the box\'s own mean true range) that CLOSES BACK INSIDE within 4 bars (MANIPULATION, the false break / liquidity grab; a poke that is not reclaimed in time is a real breakout, phase \'none\') -> a close beyond the OPPOSITE box edge (DISTRIBUTION, the real move, opposite the sweep). CANDLE-DERIVED ONLY, works in meta_strategy_eval, Meta Trader, Omni Trader AND meta_strategy_backtest. Needs 120+ closed bars. An optional first numeric arg picks the box source: 0 (default) \'structure\' = the most recent qualifying consolidation in the trailing window (any asset incl. OTC; a poke is tested against the box as it stood BEFORE that bar, so a sweep is never absorbed into its own box); 1 \'session\' = the UTC-day ASIA range 00:00-08:00 is the box and only bars from 08:00 UTC on can sweep it (London) and distribute (New York) - needs real candle timestamps and the whole Asia session inside the history (so a 1m series needs 480+ bars), meaningful for real FX/crypto sessions, NOT OTC instruments. Methods: ok(); phase() -> STRING \'none\'|\'accumulation\'|\'manipulation\'|\'distribution\'; stage() 0/1/2/3; accumulating()/manipulating()/distributing() -> BOOLEAN; dir() +1 bullish / -1 bearish = the expected (manipulation) or realised (distribution) real-move direction, OPPOSITE the sweep, 0 before any sweep; sweepSide() +1 box high swept / -1 box low swept; returned() -> BOOLEAN manipulation only: price has closed back inside the box (the reclaim is done - before that the poke is still live); breakout() +1/-1 an unreclaimed breach (phase \'none\') within the last 30 bars; age() bars since the current phase began; sweepDepth() how far past the box the sweep went in ATR; moveAtr() distribution only: how far the close is beyond the opposite edge in ATR; boxHigh()/boxLow()/boxBars(). A cycle is dropped when it stalls (no distribution within 15 bars of the reclaim), fails (price re-breaches the sweep side, or closes back through the sweep extreme after distributing) or ages out (30 bars after distribution began); a NEWER consolidation supersedes an older cycle. The thresholds are conventions, not tuned values. HONESTY: this detects the PATTERN. On planted structure the detector finds ~84% of sweep-and-reclaim cycles with 0 wrong-direction calls, and `distributing + dir + age <= 2` followed 89.9% on a planted-cycle market (159 trades, 3-bar expiry) - but that market contains the structure by construction, so it only proves the machinery; on pure random walks about 13% of bars carry a phase label (5% manipulation, 5% distribution, 3% accumulation) and the same script settled 54.0% over 126 trades (noise). Whether real markets trade this way is NOT established - backtest on your pair and expiry first. Example: `call when amd.distributing() and amd.dir() == 1 and amd.age() <= 3 and vol.moderate()\\nput when amd.distributing() and amd.dir() == -1 and amd.age() <= 3 and vol.moderate()\\nconfidence = 60`; enter on the reclaim: `call when amd.manipulating() and amd.returned() and amd.dir() == 1 and amd.sweepDepth() > 0.5\\nconfidence = 55`; session model: `call when amd.phase(1) == \\"distribution\\" and amd.dir(1) == 1\\nconfidence = 55`.',
            fib: 'FIBONACCI retracement / extension / arcs / time zones of the Auto Fibonacci overlay\'s swing (structural.ts computeFibSeries logic). The leg = the trailing-window high and low, whichever formed LATER is the leg END (high later = up leg). The window ends on the last CLOSED bar (no look-ahead), but like the chart overlay the grid RE-ANCHORS the moment a new extreme forms (no confirmation lag), so a level moves when price makes a new swing extreme. CANDLE-DERIVED ONLY, backtestable. Every method takes an optional trailing swing lookback in bars (20-600, default 150). Levels: level(r, lb?) retracement price (r 0 = leg end, 0.382/0.5/0.618/0.786, 1 = leg start, >1 beyond); ext(e, lb?) extension (e 1 = leg end, 1.272 / 1.618 project beyond it; e must be >= 1); pos(lb?) price as a retracement ratio (0 at the end extreme, 1 at the start); nearest(lb?) the standard ratio (0,.236,.382,.5,.618,.786,1) closest to price; nearestDist(lb?) its signed distance in ATR(14); at(r, tolAtr?, lb?) -> BOOLEAN price within tolAtr x ATR (default 0.25) of level r; goldenPocket(lb?) -> BOOLEAN price between the 0.382 and 0.618 levels. Leg: dir(lb?) +1 up leg / -1 down leg; high(lb?)/low(lb?); legBars(lb?); legAtr(lb?) leg size in ATR (use it to skip tiny legs); age(lb?) bars since the leg end. Arcs: arc(r, lb?) price of the ratio-r arc at the last bar (circle centred on the leg end, radius r x leg length, drawn in a normalised plane where the leg is a 45-degree line - a chart drawing uses screen scale so it can differ); arcDist(r, lb?) close - arc; arcLive(r, lb?) -> BOOLEAN the arc is defined here (leg >= 3 bars and age < radius; arc()/arcDist() fail the script closed otherwise, so gate on arcLive). Time zones: tz(unit?, lb?) index in the Fibonacci sequence (0,1,2,3,5,8,13,21,34,55,...) of the latest zone line passed, measured from the leg START in units of `unit` bars (default 1); tzMult(unit?, lb?) the sequence number itself; tzNext(unit?, lb?) bars until the next zone line (-1 past the sequence); tzOn(unit?, tol?, lb?) -> BOOLEAN the last bar sits on a zone line (+/- tol bars, default 0); tzUnit(lb?) the leg length in bars (TradingView-style unit). ok() 40+ bars; a flat swing or thin history fails the script closed. HONESTY: Fibonacci levels are widely watched but have no demonstrated edge here - pooled null-market backtests (random walks, 3-bar expiry) of fib scripts settled 47-55% (fib.at(0.618)+vol.moderate 47.3% on 93 trades; golden pocket 49.7% on 1582; time-zone 54.9% on only 144 trades - too few to mean anything). Backtest on your pair before trusting any level. Example: `call when fib.dir() == 1 and fib.at(0.618, 0.3) and fib.legAtr() > 3 and vol.moderate()\\nput when fib.dir() == -1 and fib.at(0.618, 0.3) and fib.legAtr() > 3 and vol.moderate()\\nconfidence = 60`; arc touch: `call when fib.arcLive(0.618) and abs(fib.arcDist(0.618)) < 0.3 * ind.atr(14)[-1]\\nconfidence = 55`.',
            pivot: 'FLOOR PIVOT POINTS (structural.ts computePivotSeries). With real candle timestamps spanning 2+ UTC days the levels are the PREVIOUS day\'s (fixed for the whole day, no look-ahead); otherwise a rolling window of the prior `period` bars anchors them. CANDLE-DERIVED ONLY, backtestable. Optional first arg = variant 0 classic | 1 fibonacci | 2 camarilla | 3 woodie (default 0); optional second = rolling period 10-500 (default 60). Methods: ok(); pp() r1() r2() r3() s1() s2() s3() the levels; above() how many of the seven levels price is above (0-7); nearest() price of the closest level; nearestDist() signed distance close - nearest in ATR(14); mode() -> STRING \'session\'|\'rolling\'. Pivots need 12+ bars (and a prior UTC day in session mode, else the rolling window); with no level yet the script fails closed. Example: `call when pivot.nearestDist() < -0.5 and pivot.above() <= 3 and vol.moderate()\\nconfidence = 55`.',
            vol: 'ATR VOLATILITY STATE - to trade MODERATE volatility and skip dead or frantic markets. Everything is relative to the pair\'s OWN recent ATR history (percentile rank), so \'low\' and \'high\' mean the same on forex, crypto and OTC. CANDLE-DERIVED ONLY, backtestable. Methods: ok() 60+ bars; atr(period?) ATR in price units (default period 14); atrPct(period?) ATR as % of price; rank(period?, lb?) percentile rank 0..1 of the current ATR inside the last lb ATR values (default 200; 0.5 = typical); low(lo?, period?, lb?) -> BOOLEAN rank < lo (default 0.25); high(hi?, period?, lb?) -> BOOLEAN rank > hi (default 0.75); moderate(lo?, hi?, period?, lb?) -> BOOLEAN lo <= rank <= hi (defaults 0.25 / 0.75) - low, moderate and high partition every bar; ratio(fast?, slow?) ATR(fast)/ATR(slow) (defaults 5, 30; > 1 volatility expanding, < 1 contracting); barRatio(offset?) that closed bar\'s range / ATR(14) (offset -1 = the latest). The 25/75 percentile bands are conventions, not tuned values - check them in a backtest on YOUR pair and expiry; a volatility filter changes WHEN you trade, it does not create a directional edge. Example: `call when vol.moderate() and vol.ratio() < 1.5 and ind.rsi(14) < 30\\nput when vol.moderate() and vol.ratio() < 1.5 and ind.rsi(14) > 70\\nconfidence = 55`.',
            ou: 'The KALMAN / ORNSTEIN-UHLENBECK mean-reversion model (analytics/kalman.ts - the Quant panel / kalman-ou overlay numbers) as MSL primitives. Fits the OU process (AR(1) on price) over a rolling window and runs the OU-drift Kalman filter. CANDLE-DERIVED ONLY, works in meta_strategy_eval, Meta Trader, Omni Trader AND meta_strategy_backtest. An optional first numeric arg = fit window 30-240 (default 240); an optional trailing tf string reads another timeframe. Methods: ok() -> 60+ closed bars (every other method fails the script closed otherwise); z() -> stretch of price from the equilibrium in stationary sigmas (clamped +/-12); theta() -> OU equilibrium; fair() -> Kalman fair-value estimate; upper(w?, k?)/lower(w?, k?) -> theta +/- k*sigma (k default 2); sigma() -> stationary std in price units; halfLife() -> reversion half-life in BARS (9999 = none); kappa()/phi(); tStat() -> significance of the reversion; r2(); reverting() -> the app\'s own screen (t >= 1.5 and half-life <= 250 - LOOSE, roughly half of pure random walks pass it); dfSignificant() -> BOOLEAN t >= 2.86, the 5% Dickey-Fuller critical value (the honest \'reversion is statistically real\' test; ~5% of random walks pass); stretchedAbove()/stretchedBelow() -> |z| >= 1.5, z ONLY (does not check reverting - combine it); signal() -> STRING \'call\'|\'put\'|\'none\' (a stretch that also passes reverting()); score() -> the model\'s own 0-100; innovation() -> last standardized Kalman innovation. HONESTY: on a synthetic true-OU market (phi 0.85) `call when ou.stretchedBelow() / put when ou.stretchedAbove()` won 77.6% (1078 trades, 2-bar expiry); on pure random walks the same script settled 51.8% (1872 trades) - the model finds reversion only where it exists, and real markets are not known to be OU: backtest before trusting. Example: `call when ou.dfSignificant() and ou.z() < -2 and ou.halfLife() < 20\\nput when ou.dfSignificant() and ou.z() > 2 and ou.halfLife() < 20\\nconfidence = 60`.',
            markov: 'The first-order MARKOV chain over vol-scaled return states (analytics/quant.ts markovChain) as MSL primitives. Five states: -2 big_down, -1 down, 0 flat, +1 up, +2 big_up, thresholds are multiples of the pair\'s own return sigma (so it reads the same on forex and crypto); Laplace-smoothed transition matrix. CANDLE-DERIVED ONLY, backtestable. An optional first numeric arg = lookback bars 60-1000 (default 500). Methods: ok(); probUp()/probDown()/probFlat() -> next-bar probability of an up / down / flat state given the CURRENT state; expectedReturn() -> probability-weighted next-bar log return; state() -> current state -2..+2; next(s) -> next-bar probability of state s; p(from, to) -> transition probability between two states; stationary(s) -> long-run share of state s; trendiness() 0..1; entropy() 0..1 (1 = next state fully unpredictable); regime() -> STRING \'bull\'|\'bear\'|\'range\'|\'chop\'; samples() -> how many return states the chain was fit on (gate on it). HONESTY: probabilities come from the pair\'s own history in-sample - a transition table is not a forecast, and a small samples() makes it noisy. Example: `call when markov.samples() > 300 and markov.probUp() > 0.58 and markov.entropy() < 0.97\\nput when markov.samples() > 300 and markov.probDown() > 0.58 and markov.entropy() < 0.97\\nconfidence = 60`.',
            stat: 'Return-distribution and mean-reversion STATISTICS (analytics/quant.ts) on closed candles. CANDLE-DERIVED ONLY, backtestable. Methods: ok() 60+ bars; hurst() -> rescaled-range Hurst exponent 0..1 (< 0.5 mean-reverting, ~0.5 random walk, > 0.5 trending; needs 101+ bars; R/S is a noisy estimator); autocorr(lag?, n?) -> autocorrelation of the last n log returns at lag 1-20 (defaults 1, 120; negative = reverting); varianceRatio(q?, n?) -> Lo-MacKinlay variance ratio of q-bar vs 1-bar returns (defaults q 4, n 200): < 1 reverting, ~1 random walk, > 1 trending; vrZ(q?, n?) -> its z statistic (|z| > 2 = statistically not a random walk); regSlope(n?)/regR2(n?)/regMid(n?)/regUpper(n?, k?)/regLower(n?, k?) -> linear-regression channel over n bars (default 100, k = 2 residual sigmas); regZ(n?) -> price\'s distance from the regression line in residual sigmas; ewmaVol(n?, lambda?) and garchVol(n?) -> per-bar log-return volatility; retMean(n?)/retStd(n?)/skew(n?)/kurt(n?) -> moments of the last n log returns (default 120). Windows too long for the available history fail the script closed. Example: `call when stat.varianceRatio(4, 200) < 0.85 and stat.regZ(100) < -1.5\\nput when stat.varianceRatio(4, 200) < 0.85 and stat.regZ(100) > 1.5\\nconfidence = 60`.',
            snr: 'MANY SUPPORT/RESISTANCE LEVELS FROM A FAST CHART (analytics/fastlevels.ts). Fractal pivots (2 bars each side) of the 5s highs AND lows are clustered when within 0.25 ATR of the trading chart (ATR14 of the chart your script runs on); a cluster of >=2 pivots is a level, touches = pivots in it, strength = min(1, touches/6) x a recency factor. Above the close = resistance, below = support; within 8 ATR, nearest 40 kept. Default fast chart is "5s" (no 10s exists); a trailing string picks another, e.g. snr.count("15s"). Needs 120 closed fast bars. Methods: ok(); count()/supports()/resistances(); support(n)/resistance(n) price of the nth nearest (default 1, 0 none); supDist(n)/resDist(n) in trading-chart ATR (99 none); supTouches(n)/resTouches(n); atLevel() the latest closed bar touched a level (within 0.25 ATR); atTouches()/atStrength() of the most-tested one it touched; rejected() +1 closed back above a support it wicked / -1 below a resistance, rejLevel(), rejTouches(); within(atr) levels within that many ATR of the close. Example: `call when snr.ok() and snr.rejected() == 1 and snr.rejTouches() >= 4`. Backtest: needs 5s candles supplied (setBacktestFastFeed); without them the script fails closed. Chart: the MAP button draws the same map. HONESTY: a map, not a forecast - more levels also means more accidental touches; demand touches/confluence and test it.',
            fibs: 'FIBONACCI LEVELS FROM MANY LEGS OF A FAST CHART (analytics/fastlevels.ts). A zig-zag of the 5s closes (2 ATR reversal, ATR of the trading chart) gives the last 8 INTACT legs (price has not closed beyond the leg start); 38.2/50/61.8/70.5/78.6 retracements are drawn from each leg end (up-leg = support, down-leg = resistance) and stacked: confluence = how many different legs put a level within 0.25 ATR. Trailing string = fast chart (default "5s"). Methods: ok(); legs(); count(); confluence(atr) highest stack within that many ATR of the close (default 0.3); at() distinct legs with a level under the latest bar; supportAt()/resistAt(); rejected() +1/-1 as snr; rejRatio() the ratio of the level that rejected; nearest() distance to the nearest level in ATR. Example: `call when fibs.ok() and fibs.rejected() == 1 and fibs.confluence() >= 2`. Same backtest/honesty caveats as snr.',
            zone: 'SUPPLY / DEMAND ZONES FROM A FAST CHART (analytics/fastlevels.ts buildZoneMap). A BASE is 1-4 consecutive small fast bars (range <= 0.4 ATR of the trading chart); the zone is the base low..high. DEMAND = price then left the base UP (a high >= zone top + 1 ATR within 4 bars), SUPPLY = the mirror. A later CLOSE through the far side kills the zone; more than 3 re-entries drops it; FRESH = never re-entered. Default fast chart "5s" (trailing string overrides), read on the chart the script runs on (1m or above). Needs 120 closed fast bars. Methods: ok(); count()/demandCount()/supplyCount(); demandTop(n)/demandBottom(n)/supplyTop(n)/supplyBottom(n) nth nearest zone (0 none); demandDist(n)/supplyDist(n) in ATR (99 none); inDemand()/inSupply() latest closed bar touched one; rejected() +1 wicked into demand and closed back above its top, -1 into supply and closed back below its bottom; fresh()/tests()/strength()/age()/top()/bottom() of the zone that rejected. Example: `call when zone.ok() and zone.rejected() == 1 and zone.fresh()`. Backtest needs 5s candles supplied; otherwise fails closed. HONESTY: a map, untested on real 5s data - US2000 has none yet.',
            trend: 'TRENDLINES FROM A FAST CHART (analytics/fastlevels.ts buildTrendMap). Straight lines fitted through fast-chart (default "5s", trailing string overrides) pivots: ONE support line through pivot LOWS and ONE resistance line through pivot HIGHS. Candidates = every pair among the last 14 pivots of that kind; a line is invalid once any bar CLOSED more than 0.3 ATR through it; touches = pivots within 0.2 ATR; best = most touches, then most recent, then nearest price. Lines are in time, slopes in trading-chart ATR per trading-chart bar. Needs 120 closed fast bars. Methods: ok(); hasSupport()/hasResistance(); support()/resistance() the line value at the latest closed bar (0 none); supDist()/resDist() ATR from the close (99 none); supSlope()/resSlope() ATR per bar; supTouches()/resTouches(); rising() both lines slope up; falling() both slope down; channel() close is between the lines; rejected() +1 wicked to the support line and closed back above, -1 the mirror at resistance; broken() +1 closed above the resistance line after the previous bar closed below it, -1 closed below the support line likewise. Example: `call when trend.ok() and trend.rejected() == 1 and trend.rising() and trend.supTouches() >= 3`. Chart: MAP draws the lines. Backtest needs 5s candles supplied; otherwise fails closed. HONESTY: any two points make a line, so only many touches mean anything; untested on real 5s data.',
            pb: 'PULLBACK DETECTOR OF ANY KIND (analytics/pullback.ts), candle-derived and backtestable on any timeframe, 60+ bars (trailing string = higher timeframe, e.g. pb.ready("5m")). A zig-zag of highs/lows (reversal 1.5 ATR14) gives swing points W -> Y -> X: W->Y is the impulse, Y->X the latest leg. A latest leg that is smaller than the impulse (and >= 8% of it) and runs against it is a PULLBACK of depth |X-Y|/|Y-W|; as big or bigger = a new impulse. Kinds (independent, several can be true): shallow <0.382, normal 0.382-0.618, deep 0.618-0.786, failed >0.786 (trend likely broken); ema = the pullback low/high came within 0.3 ATR of the EMA20 or EMA50; fib = depth in 0.382-0.786; retest = it returned to within 0.4 ATR of the swing level the impulse broke; flag = pullback bars quiet (avg range < 70% of the impulse bars). resumed = latest closed bar closed in the trend direction beyond the previous bar extreme with a body that way; ready = resumed and not failed. Methods: ok(); active()/impulsing(); side() +1 dip in an up-trend / -1 rally in a down-trend (0 when not pulling back); trend() direction of the impulse; depth(); legAtr() impulse size in ATR; bars() since the impulse peak; counter() counter-trend candles in the pullback; kind() text; shallow()/normal()/deep()/failed(); ema()/fib()/retest()/flag(); resumed()/ready(); aligned() EMA20 vs EMA50 agrees with the trend; types() how many of ema/fib/retest/flag are true. Example: `call when pb.ok() and pb.active() and pb.side() == 1 and pb.ready() and pb.aligned() and pb.types() >= 2`. Combine with snr/zone/trend for level confluence. HONESTY: describes a pullback; not yet backtested on US2000 - whether buying dips pays is for a backtest to show.',
            story: 'THE STORY OF THE LAST CLOSED CANDLE + RATE OF CHANGE (analytics/candlestory.ts), candle-derived so it BACKTESTS (needs ~17 bars). story.<m>() reads the newest closed bar (a trailing "5m"-style string reads another timeframe). Text: text() one plain sentence, kind() marubozu | rejection-high | rejection-low | doji | spinning-top | drive | normal, is("kind"). Numbers: dir() +1/-1/0, closePos() 0 = closed at the low .. 1 = at the high, body()/upperWick()/lowerWick() as fractions of the range, size() range in ATR14, bodyAtr(), gap() open vs previous close in ATR. Context: sweep() +1 poked below the recent 10-bar low and closed back above it / -1 the mirror at the highs (stop-run), breakout() +1/-1 closed beyond the recent 10-bar high/low, engulf() +1/-1, inside() true if inside the previous bar. 5s path (needs a 5s series, else has5s() false and NaN): pathEff() 1 = one clean push .. 0 = chop, retrace() share of the best move given back by the close, extremeEarly() +1 the extreme came in the first half / -1 second half, upShare() share of 5s bars that closed up, burst() biggest single 5s move as a share of the range. CHART-TYPE STORIES: `let rk = story.of(\"renko\")` (also \"kagi\", \"effort\", \"ha\", \"tickbars\", \"ticks\", \"baseline\", \"footprint\") returns a bundle: ok, kind, dir (+1/-1/0), text and the named facts of that chart, built by the same engines the charts use; story.ofText(type) is the sentence. renko: run prevRun longestRun flips flipShare avgRun brickSize brickAtr progress (brick units into the next brick, negative = pulled back) toReversal (bricks left before a reversal) barsSinceBrick bricksLastCandle; kinds chop | extended-run | trend-run | fresh-reversal | building. kagi: thick structure regime legsInWindow legUnits shoulder waist lastEvent lastEventAgo barsSinceReversal; kinds yang-trend | yin-trend | weak-up | weak-down | fresh-reversal-up/down | choppy. effort: the renko run facts plus effortRatio confirmed confirmedRun confirmedRatio regime effortSource; kinds confirmed-trend | confirmed-range | unconfirmed-chop or the brick kind. ha (optional window): run prevRun flips flatTailRun bodyShare lowerWick upperWick bodyShrink realAgrees; kinds strong-up/down | weakening-up/down | flip-up/down | indecision | chop | up | down. tickbars (optional per, default 10; live ticks else candle closes): run flips speed (>1 = the last bar formed faster than usual) barSeconds rangeRatio; kinds surge-up/down | stalling | the brick kinds. ticks (omni-trader live feed only): rate5 rate15 rate60 accel upShare60 net5 net15 net60 efficiency60 runNow lastTickAge; kinds stalled | accelerating-up/down | steady-up/down | busy-chop | quiet | balanced. baseline (optional n then \"first\" = the window opening close or \"mid\" = the window mid-range like TradingView): deviationAtr (positive = bull side, negative = bear side) aboveShare maxAboveAtr maxBelowAtr crossings barsSinceCross lastCrossDir; kinds fresh-cross-up/down | chop-around-base | hugging-base | above-extended | below-extended | above-base | below-base. footprint (optional n candles; ESTIMATED from candle volume with a close-location buy/sell split, no bid/ask): delta deltaShare pocPos buyImbalances sellImbalances stacked stackedDir cumDelta divergence (+1 bullish: price down while buyers absorbed) volume; kinds bullish/bearish-divergence | stacked-buy/sell-imbalance | delta-confirmed-up/down | up/down-on-weak-delta | balanced. MULTI-TIMEFRAME: `let m = story.mtf(\"4h\", \"15m\")` (higher timeframes biggest first; the script own timeframe is the trigger) reads each higher timeframe through its candle, 14-bar window, 21-bar swing structure, Renko, Kagi, Baseline and Heikin Ashi equivalents (every reading is a -1..+1 vote), blends the frames into a context lean and checks the trigger against it. Bundle: ok, error, direction (\"call\"/\"put\"/\"none\" - context AND trigger agree), lean (what the bigger picture leans to), alignment (aligned | wait-for-trigger | pullback-against-context | no-context), strength (0-100, how strongly everything lines up, NOT a win probability), contextScore, triggerScore, score4h / score15m (one per frame), warnings (count: stretched move, exhausting trend, frames disagreeing), text. Example: `call when m.direction == \"call\" and m.strength >= 60`. HONESTY: the votes and weights are judgement, not fitted - backtest before trusting a threshold. NEXT MOVE (analytics/nextmove.ts): `let n = story.nm()` / story.nm(10) (horizon in candles) / story.otcnm() - price\'s OWN map and path: yesterday/today levels, gap, range position, session + last session (n.session, n.lastSession, n.lastSessionMove, n.lastSessionEnd), the causes (n.structure bull|bear|mixed, n.regZ regression stretch in sigmas, n.regR2, n.exhaustion, n.atSupport/n.atResistance), a LEDGER of how those levels were treated before (n.resHold/n.resN, n.supHold/n.supN, n.dayHighHold/n.dayLowHold), and what the closest historical fingerprints did next: n.prob (P up next candle), n.horizonProb, n.moveAtr, n.pUpFirst / n.pDownFirst (reach the level above before the level below), n.upLevel/n.upDist/n.downLevel/n.downDist; n.direction n.strength n.validated n.trackHit; n.pmAlignment/n.combDirection/n.combStrength blend it with story.pm. story.nmText() the sentence. Typical: `call when n.validated and n.direction == \"call\" and n.pUpFirst > 0.55`. CFD TRADE PLAN (analytics/cfdplan.ts): `let c = story.cfd()` or story.cfd(\"15m\", 2) (higher timeframe, minimum reward:risk) - the pm call PLUS entry, stop (beyond nearest support/resistance, else ATR), target (next level, else minRR x risk), rr, ev (expected R), prob, strength, riskDist, riskAtr, stopKind, targetKind; story.cfdText() the sentence. Typical: `call when c.direction == \"call\" and c.rr >= 1.5` then `pos.stop = c.stop` / `pos.target = c.target`; the CFD Trader (plugins/cfdtrader.ts) sizes and places it. CAUSE -> EFFECT PREDICTED MOVE (analytics/causeeffect.ts): `let m = story.pm()` (story.pmText() the sentence). The same model on a HIGHER timeframe (default "5m", story.pm("15m") to change, story.pm("none") to turn off) is blended in: direction/prob/strength are the COMBINED call, alignment = aligned | conflict | wait-for-trigger | trigger-only | no-htf | no-call, lean, triggerWithHtf (the last candle moves with the higher-frame prediction), htfOk htfDir htfProb htfStrength htfValidated htfCause, trigDirection trigProb. CAUSE = volume vs its 20-bar mean, footprint delta (ESTIMATED, close-location split), tick imbalance (only when ticks exist), Money Flow Index and the Accumulation/Distribution slope; EFFECT = the candle (direction, size in ATR, wick psychology: buyers-in-control / sellers-in-control / dip-bought / rally-sold / indecision), 3-bar ROC and CCI. The model finds what the NEXT candle did after the same kind of cause (direction x strength x whether the candle paid it) in the history, shrinks that toward 50%, tilts it by the live cause and by support/resistance retests, and validates it walk-forward. Bundle: ok error direction (call/put/none) prob moveAtr strength (0-100) validated (walk-forward hit rate > 52% on >= 20 calls) causeDir causeMag causeLabel volRatio fpDelta tickImb mfi adSlope ticksUsed effectDir sizeAtr psychology upperWick lowerWick roc cci coherence (how often cause and candle agreed) bucketN bucketUp trackN trackHit support resistance supDist resDist atSupport atResistance retest text. TICKS now reach Meta Trader, Auto Trader bots, Brain and the backtest lab (archived ticks, shown to each bar only up to its close; the backtest reply carries tickCoverage). HONESTY: weights are judgement, not fitted; footprint is an estimate; a passing track record can be luck. STILL-FORMING CANDLE: story.now() (the bundle of the candle in progress, so far: partial, progress 0..1, then the same fields as at(); only the omni-trader has a live bar, elsewhere it fails closed with a clear message). EXPECTED MOVE inside every story: sigma() the 1-bar sd measured on the bars BEFORE the candle (analytics/expectedmove.ts), moveSigma() the close-vs-previous-close move in sigmas (<1 normal, 1-2 stretched, >2 extreme), rangeSigma(), expUp(1|2) / expDn(1|2) the 1 or 2 sigma range for the NEXT bar centred on that close, windowSigma(n, ago) the net move of n bars in sigmas of what n bars normally cover (sd * n^0.5); at()/now()/window() bundles carry sigma moveSigma rangeSigma expUp1 expDn1 expUp2 expDn2 / netSigma. RATE OF CHANGE: roc(n) % change of the close over n bars (default 1), rocAtr(n) the same move in ATR, accel(n) change of roc(n) vs the bar before (>0 = speeding up), rocBody() the candle own close-vs-open %. FULL STRUCTURE of any candle or series (story.structure(n [, ago [, strength]]) bundle, story.structureText(...), story.at(k) = the full story of the candle k bars ago; roc/window take an optional `ago` too): high/low (overall high and low of the window + highAge/lowAge), hh lh hl ll eh el (counts of higher-high / lower-high / higher-low / lower-low / equal), lastHigh/lastLow (label of the newest swing), sequence (swings in time order e.g. \"HL HH HL HH\"), structure uptrend | downtrend | expanding | contracting | mixed | unclear, brokeHigh/brokeLow, highPrices/highAges/highLabels and lowPrices/lowAges/lowLabels (arrays of EVERY swing, oldest first; strength = bars each side, default 2, so the newest `strength` bars cannot hold a confirmed swing), rocs (per-bar % change array), rocAvg rocMax rocMaxAge rocMin rocMinAge rocFirst rocSecond rocAccel rocUpShare, kinds and dirs (every candle own kind / direction), text. Example: `let w = story.structure(34)` / `call when w.structure == \"uptrend\" and w.brokeHigh`. WINDOW STORY (any N bars, 3-200, needs N+16 bars): story.windowText(n) one sentence, story.windowKind(n) trend-up | trend-down | drift-up | drift-down | range | squeeze | expansion | reversal-up | reversal-down | exhausting-up | exhausting-down, `let w = story.window(n)` a bundle with ok, kind, text, dir, net (close-to-close move in ATR measured on the bars BEFORE the window), roc (%), eff (|net| / path, 1 = straight line), upShare, hhhl / lhll (share of bars with higher-high+higher-low / lower-high+lower-low), rangeAtr, pos (last close inside the window range 0..1), expansion (last-third / first-third bar size), bodyShare, tail (lower-wick minus upper-wick share: >0 dips bought), firstHalf / secondHalf (net per half, ATR), biggestAtr, biggestAge. Example: `let w = story.window(21)` / `call when w.kind == \"reversal-up\" and w.pos > 0.6`. Example: `call when story.sweep() == 1 and story.closePos() > 0.6 and story.accel() > 0` .  PMM (analytics/pmm.ts): `let m = story.pmm()` / story.otcpmm() / story.pmmText() - pm WITH MARKET STRUCTURE: swing highs/lows labelled HH/LH/EH and HL/LL/EL, m.structure (uptrend|downtrend|expanding|contracting|mixed), m.sequence, m.bos / m.choch (up|down|none) + m.breakAge, m.rangePos, the swings in the way of price (m.wallAbove/wallBelow + Dist/Label/Touches, m.room), and a gate: m.direction is the call of pm AFTER the gate (none when blocked), m.pmDirection the own call of pm, m.pass, m.blocksText, m.boostsText, m.prob/m.strength structure-adjusted. Check /pmm_report?asset= first. HONESTY: this DESCRIBES the candle; whether any story predicts the next one is untested - backtest a story before trading it. SHOCK AND PRESSURE of the FORMING candle (analytics/sp.ts): `let s = story.sp()` / story.sp("5m") (trend from that chart) / story.sp(trendTf, shockAtr, pressureAtr, burstSec, atrPeriod) / story.spText() - PRESSURE = the body moving slowly (a steady drift, >= 0.12 ATR and efficient), SHOCK = the body moving suddenly (a burst of >= 0.30 ATR inside 10 s that ended recently), each with its own direction. Cases: 1 pressure up + shock up = put, 2 pressure down + shock down = call (story.sp has only these two; trendTf is ignored). Bundle: ok error direction case pressure shock pressureDir shockDir pressureAtr shockAtr pressureEff shockAge bodyAtr progress trendDir points text. Cases 1 and 2 always go against the pressure. A shock that runs against the pressure (old cases 3 and 4) is no call. HOW IT IS MEASURED is selectable with option strings: "shock=atr" (default, burst / ATR, thr 0.30) | "shock=z" (burst as a z-score of the realised vol of the pair, thr 3) | "shock=roc" (burst as % of the open, thr 0.03); "pressure=atr" (default, slow move / ATR plus efficiency, thr 0.12) | "pressure=er" (Kaufman efficiency ratio, thr 0.5) | "pressure=reg" (R2 of a straight-line fit, thr 0.7) | "pressure=roc" (slow move as % of the open plus efficiency, thr 0.02) SEVERAL measures at once: join them with + (shock=atr+roc, pressure=atr+reg) and ALL of them must pass; a measure own threshold goes in as an extra option string (shock.roc=0.05, pressure.reg=0.8), the positional numbers apply to the FIRST measure listed. The numeric arguments are thresholds IN THE UNIT OF THE CHOSEN MEASURE, e.g. story.sp("shock=z", "pressure=er", 3.5, 0.6). Extra bundle fields: shockVal pressureVal (signed, in that unit) shockMode pressureMode. atrPeriod (whole number 1..200, default 14) sets the ATR every threshold is measured in - a short period (5) reacts faster but jumps after a single big candle; numbers are positional, so pass the earlier ones to reach it, e.g. story.sp(\"5m\", 0.3, 0.12, 10, 5). Needs live ticks (omni-trader) or a 5s chart; live / replay only. Typical: `let s = story.sp()` then `call when s.progress >= 0.5 and s.direction == "call"`. Thresholds are judgement, not fitted. story.ssp([trendTf], [pressureAtr], [burstSec], [atrPeriod]) / story.sspText() = SSP, the old case 5 as its own model: steady pressure with NO shock, traded WITH THE TREND (EMA20 vs EMA50 of the chart or trendTf): call in an uptrend, put in a downtrend. Same bundle as story.sp (case = 5 when it fires). Judgement thresholds, replay it first.',
            timing: 'SENSE OF TIME (analytics/timing.ts). timing.hold(name, cond, dir, seconds [, minAtr = 0.05 [, abortAtr = 0.30]]) is a CONFIRMATION WINDOW: when cond turns true it ARMS (remembers time, price, direction) and does NOT act; for `seconds` it watches price - abort early if price moves AGAINST dir by abortAtr, abort if cond turns false, and when the time is up it returns 1 (once) only if price moved WITH dir by >= minAtr, otherwise aborts ("went nowhere"). After a confirm/abort the name is latched until cond has been false once (no re-arm loop). dir = +1/-1 or "call"/"put"; the name is a quoted string, one name = one timer; moves are in ATR14 of the chart the script runs on; price = newest tick, else newest 5s close, else last closed bar. Evaluate the hold OUTSIDE the if so it keeps seeing cond: `let setup = pb.ok() and pb.side() == 1 and pb.ready()` / `let go = timing.hold("dip", setup, 1, 20, 0.08)` / `if go == 1` / `call when true`. State reads: state(name) idle|waiting|confirmed|aborted, why(name), waited(name), left(name), move(name). Clock reads (also replay in a backtest): barAge() seconds since the current bar opened, barLeft() seconds until it closes, second()/minute()/hour() UTC, dow() 0=Sunday. TIMING RESOLUTION = how often the script is evaluated (Meta Trader polls every 10 s), so a 20 s hold resolves between 20 and 30 s. hold is LIVE-ONLY (throws in a backtest - 1m bars cannot say what price did in the 20 s after a signal); the signal fires at the confirmation moment, mid-bar, so pick an expiry that fits. HONESTY: whether waiting improves the win rate is unmeasured - it needs live forward data (compare a script with and without the hold). TIMING SAGE: timing.sage(name, cond, dir, seconds [, dipAtr = 0.15 [, abortAtr = 0.5 [, valid = true [, straight = "take" [, horizonSec = 60 [, goAtr = 0.1 [, recoverFrac = 0.4]]]]]]]) watches the first move after the signal (cond): a straight move our way is TAKEN (never skips the strong ones), a shallow dip is bought only after price turns back AND `valid` (your re-check: pm same way, lower timeframe agrees) still holds, a deep dip is a reversal and aborts; every taken/skipped case is resolved horizonSec later and, with 15+ resolved dip entries under 50%, dip entries are refused. Reads: timing.sageState/sageWhy/sageClass/sageDip/sageText(name). Live and /msl_replay only. LIMIT ORDER FOR OPTIONS (analytics/sagelimit.ts): `timing.limit(name, cond, dir, seconds [, where = "auto" [, mode = "reject" [, maxAtr = 1.5 [, breakAtr = 0.25 [, reactAtr = 0.1 [, runAtr = 0.8 [, horizonSec = 60 [, valid = true]]]]]]]])` - options have no limit order, so after the signal the sage RESTS at a smart level on the trade side of price and returns 1 on the ONE evaluation to ENTER. where: "auto" (best of all) | "smc" (ob fvg ifvg breaker demand supply sr) | "sd" (supply/demand zones) | "zones" (ob breaker demand supply) | "ob" | "fvg" | "ifvg" | "breaker" | "sr" (SMC S/R bands + fresh MSNR) | "msnr" | or a NUMBER = your own price. A call rests at support-type levels at/under price, a put at resistance-type levels at/over it, within maxAtr. mode "reject" (default): price must reach the zone AND turn back out of it by reactAtr; "touch": enter the moment the near edge of the zone is touched. Cancels when the signal goes, seconds run out, price goes breakAtr through the far edge of the zone, or price runs runAtr our way without touching (not chased). valid = a re-check that must be true at the entry moment. Every taken/cancelled case is resolved horizonSec later per level kind (cancelled ones counterfactually); a kind with 15+ resolved entries under 50% is dropped. timing.limitState(name) idle|resting|touched|fired|cancelled, limitWhy, limitKind, limitLevel (price), limitClass (touch|reject), limitText(name). LIVE / replay only. HONESTY: a level is where price might react, not a promise. TRADE SCHEDULE (analytics/schedule.ts): timing.schedule(name, window [, tz [, perDay [, perHour [, minGapMin [, days [, scope]]]]]]) controls WHEN and HOW OFTEN a sage or limit may enter - window is local time like \"13:00-16:00\" (several: \"09:00-11:00,13:00-16:00\", overnight \"22:00-02:00\" works, blank = all day), tz hours from UTC (1 = GMT+1, a fixed offset: no daylight saving), perDay / perHour max trades per local day / clock hour (0 = no cap), minGapMin minimum minutes between trades, days like \"mon-fri\", scope \"script\" (default, all pairs share one budget) or \"pair\". Returns 1 while a new trade is allowed. Attach it by naming it as the LAST argument of timing.sage(..., \"name\") (argument 14) or timing.limit(..., \"name\") (argument 13): the sage does not arm outside the window or over budget, refuses to enter if the window closed or the budget filled while it waited, and counts a trade only when it fires. Define it on a line BEFORE the sage. Info: timing.scheduleOpen(name), scheduleWhy, scheduleText, scheduleToday, scheduleHour. Example: `let ok = timing.schedule(\"day\", \"13:00-16:00\", 1, 8, 2, 15)\\nlet go = timing.sage(\"s\", sig, \"call\", 20, 0.15, 0.5, true, \"take\", 60, 0.1, 0.4, 1, 0.02, \"day\")` = GMT+1 13:00-16:00, at most 2 an hour with 15 minutes apart. 3 hours x 2 an hour = 6 trades; use 13:00-17:00 for 8. The counts live in kernel memory: a restart resets the daily budget. BROKER CLOCK + REAL EXPIRY: a turbo/binary option expires on a minute boundary more than 30 s after the order lands on the BROKER clock, so a 1 min order runs 31-60 s when it lands at :00-:29 and 61-90 s when it lands at :30-:59. timing.runs([minutes=1]) = how long such an order would really run if it landed now; timing.toBoundary() = seconds to the next :00; timing.entryIn(wantSec [, tolSec=2]) = seconds until an order would land where it runs wantSec (0 = now); timing.entryOk(wantSec [, tolSec]) = 1 when entering now is within tolerance (e.g. timing.entryOk(33) is true only around :27). timing.second()/minute()/hour() read the broker clock live. timing.iqClock() / timing.iqHour() give the platform displayed time (zone set with /broker_clock?tz=1, default UTC+1: the same instant as UTC, written in IQ zone). To make EVERY live turbo/binary order land exactly where it runs the wanted length, set /entry_timing?mode=wait&want=33 (or want=0 to keep the requested expiry but land it on a boundary start): the order is held on the broker clock, then sent with the exact expiry; nothing under 31 s exists.',
            risk: 'OWN RECENT RESULTS (analytics/mslrisk.ts) - stop trading when it is going badly. Reads the outcomes of trades this system took: LIVE = every closed Meta Trader position since this kernel started (in memory, lost on restart, all scripts together); REPLAY tester = the script\'s own already-settled trades (no look-ahead). The candle backtester has no trade clock, so risk.* errors there (use /msl_replay). Units: stake 1, win +payout, loss -1. Methods: ok(); trades() taken today (UTC); todayPnl() in stakes; drawdown() today, from the day peak; losses()/wins() current streak; sinceMin() minutes since the last trade closed (99999 none); last(n) wins in the last n trades; lastLosses(n); lastN(n) how many exist. MORE: tradesWeek() trades since Monday 00:00 UTC; pnlAll() and drawdownAll() over ALL recorded trades (stakes; drawdownAll = deepest peak-to-trough); lossDays() consecutive most-recent trading days that ended net negative (no-trade days skipped). Example: `if risk.losses() < 3 and risk.todayPnl() > -3 and risk.sinceMin() > 5` then your entry. Circuit-breaker set: `risk.losses() < 15 and risk.lossDays() < 3 and risk.drawdownAll() < 10 and risk.trades() < 10 and risk.tradesWeek() < 50`.',
            session: 'MARKET SESSIONS AND WINDOWS (analytics/mslrisk.ts), clock-only, fixed UTC (no daylight saving): Asia 00-08, London 07-16, New York 12-21, overlap = London+NY 12-16, dead = outside all. Replays in a candle backtest on the bar\'s own time. Methods: name() text asia|london|ny|overlap|dead; asia()/london()/ny()/overlap()/dead(); weekend() (Fri 21:00 - Sun 21:00 UTC); minsIn("london") minutes since that session opened (-1 outside); minsLeft("london"); inWindow("HH:MM","HH:MM") UTC, wraps midnight. inDates("YYYY-MM-DD[ HH:MM]", "YYYY-MM-DD[ HH:MM]") true while now is inside that UTC date range (a bare end date includes the whole day) - the backtest/forward-test date filter. Example: `call when session.overlap() and not session.weekend() and session.minsIn("ny") > 30 and <your setup>`.',
            sr: "SUPPORT / RESISTANCE LEVELS (analytics/mslsr.ts), candle-derived and backtestable, 60+ closed bars. Levels are clusters of confirmed fractal swing highs AND lows (w bars each side, so a swing is used only w bars after it formed) within tol x ATR14 of each other; touches = swings in the cluster. A level is support below the close and resistance above it, so a broken level changes side. Optional trailing numbers in order: minTouches (default 2), tol (ATR, default 0.25), w (default 3). Level getters take n first (1 = nearest): support(n)/resistance(n) price (0 none), supDist(n)/resDist(n) ATR (99 none), supTouches(n)/resTouches(n), supAge(n)/resAge(n) bars since the level's last swing. ok(), count(), above(), below(), near() ATR to the nearest level. Events over the last 6 closed bars: rejDir() +1 bounce off support / -1 rejection at resistance (the bar wicked within tol ATR of the level with a tail of at least 40% of its range, after approaching from 0.5 ATR away, and closed back with a candle in that direction), rejAge(), rejLevel(), rejTouches(); brokeDir() +1 closed 0.3 ATR up through a level / -1 down, brokeAge(), brokeLevel(), brokeTouches(). A trailing timeframe string works. Example: `call when sr.rejDir(3) == 1 and sr.rejAge(3) == 0`. HONESTY: describes where price reacted before; on random data a rejection fires on roughly 1 in 7 series, so it is not a signal by itself.",
            llboard: "LEAD / LAG BOARD for THIS pair (plugins/leadlagboard.ts), LIVE ONLY (a whole-universe scan; fails closed in a backtest). Every open ACTIVE asset (stalled, frozen, flat-feed and closed ones are excluded: active()/why()) is cross-correlated with every other on one timeframe at lags 1-5 bars over the last 240 bars, so unlisted links (US2000 vs EURUSD) are discovered. Methods (i is 1-based, strongest first): ok(), active(), why(), universe(), activeCount(); corrCount()/corrAsset(i)/corrRho(i) = assets moving with (+) or against (-) this pair; leaderCount()/leader(i)/lag(i)/rho(i)/rho0(i)/z(i)/stable(i)/trigZ(i)/expected(i)/dir(i)/pWin(i)/hits(i)/trials(i)/hitRate(i) for the assets whose past returns predict THIS pair's next bar; followerCount()/follower(i)/followerLag(i)/followerRho(i)/followerZ(i) for pairs this one leads; signal(minTrig,minExpected,needStable) +1/-1/0 net direction of the leaders passing the gates (defaults 1, 0.3, 1; 0 when none pass or they conflict), signalExp()/signalCount()/signalLeader()/conflict() with the same gates. A trailing timeframe string works. HONESTY: in-sample, drifting relationships measured at bar resolution; pWin is model-implied and optimistic; hits/trials is the live forward record (memory only, NaN hitRate below 10 trials). Route: GET /leadlag_board?tf=1m&asset=US2000. Example: `call when llboard.ok() and llboard.signal() == 1 and llboard.signalCount() >= 2`.",
            pat: "PATTERNS LIST as a script reads it (analytics/patterns.ts detectPatterns): all 74 candlestick patterns + chart patterns + Elliott + trendline reads, the same hits, directions, reliability (1-3), bars ago and notes the Patterns panel shows. Candle-derived and backtestable, 60+ closed bars. Methods: ok(); has(\"name\"), dir(\"name\") +1/-1/0, age(\"name\") bars (99 none), rel(\"name\") 1-3, note(\"name\") text, each with an optional lookback after the name (default 8, max 30); count(maxAge, kind)/bull(maxAge, kind)/bear(maxAge, kind)/net(maxAge, kind) (kind 0 all, 1 candle, 2 chart pattern, 3 Elliott/trendline); hit(i, maxAge, kind) = the i-th hit newest-first then most reliable, a bundle {ok, name, dir, rel, age, note, kind}, so `for i = 0 to 9` walks the list. A trailing timeframe string works. Example: `let h = pat.hit(0, 3, 1)` then `call when h.ok and h.dir > 0 and h.rel >= 2`. HONESTY: describes patterns, not proven edge; on random data single-candle patterns appear on almost every pair, so combine families.",
            cp: 'CHART PATTERNS (analytics/patternengine.ts), candle-derived and backtestable, 60+ closed bars, ATR-normalised geometry over the last 160 bars. Patterns: Ascending/Descending/Symmetrical Triangle, Falling/Rising Wedge, Rectangle (Bullish/Bearish), Bullish/Bearish Pennant, Bull/Bear Flag, Head and Shoulders (+Inverse), Cup and Handle (+Inverted). Forming = price still inside the boundary; broken = a close beyond it by 0.1 ATR (direction = the break). Methods: ok(); has("name"), dir("name") +1/-1/0, broken("name"), age("name") bars (99 none), target("name"), upper("name")/lower("name") boundary prices now; count()/bull()/bear()/net(); best() name, bestDir(), bestRel(). A trailing second string = timeframe. Example: `call when cp.has("Falling Wedge") and cp.broken("Falling Wedge")`. The same names work in candle("Falling Wedge", call).active and in every candle-pattern panel. HONESTY: describes shapes, not proven edge.',
            autotrend: 'AUTO TREND DETECTOR: regression of the last 50 closes plus a pivot trendline. Methods: ok(); dir() +1/-1/0; up()/down()/flat(); slope() ATR per bar; r2(); strength(); touches(); line() trendline price now; dist() close minus line in ATR; broken(); brokenAge(). Optional trailing string = timeframe.',
            ew: 'ELLIOTT WAVE: one strict mechanical count on a 1.5 ATR zig-zag. Methods: ok(); active(); state() "wave3"/"wave5"/"wave5done"/"abcdone"/"none"; wave(); wave3()/wave5()/done()/abc(); dir() expected direction; trend(); retrace(); target() Fib target; invalid() invalidation level; conf(). Optional trailing string = timeframe. HONESTY: Elliott counts are subjective; this is one rule-based reading.',
            lang: 'LANGUAGE CORE: variables, loops, arrays, maps, functions. var x = 0 is a PERSISTENT variable (initialised once, kept bar to bar; a repeated evaluation of the same bar never double counts); let x = ... is per-bar. Assign with x = expr, x += 1 (also -= *= /= %=); arrays a[i] = v; maps m.key = v or m["key"] = v. for i = 1 to 10 [step 2] ... end; while cond ... end; break; continue (a loop is capped at 10000 iterations and a script at 200000 steps). fn name(a, b) ... return expr ... end: define at top level, call from anywhere (hoisted). Used inside an EXPRESSION (let y = f(x), call when f(x)) an fn only computes: arrays/maps passed in are copied and it cannot fire signals or change outside state. Called as a STATEMENT on its own line (check(x)) it may also fire call/put, set confidence/expiry/pos.*, exit, use var, change outer variables and change the arrays/maps passed in (by reference). Arrays: [1, 2, 3], array(n, fill), len(a), a[i] 0-based (negative counts from the end), methods push/pop/shift/set/get/first/last/clear/copy/has/indexOf/sum/mean/max/min/stddev/sort/slice/reverse; they can hold ANY value (numbers, text, series, bars, bundles, arrays, maps). A series becomes an array with px.close.toArray(20); series also has .sum(n) and .len(). Maps / records: { price: 100, touches: 3, tags: [1, 2] } (write a space after the colon), read m.price or m["price"], methods len/keys/values/has/get(key, default)/set/delete/clear/copy; maps can nest and live in arrays: let ls = [{ p: 1 }, { p: 2 }]; ls[1].p. Persistent var values must be numbers, text, booleans, arrays and maps of those (not a series or bundle). Operator % is modulo. i-1 is i minus 1 (a hyphen only joins a source id that contains a colon). Example: `var st = { n: 0 }` / `st.n += 1` / `call when st.n > 3`.',
            draw: 'CHART OVERLAYS drawn by a script (the SCR button on the chart runs the script and draws it; right-click edits). barsAgo 0 = latest closed bar; a NaN coordinate draws nothing (a missing swing never errors); identical objects are deduplicated; max 300. draw.line(p1, barsAgo1, p2, barsAgo2 [, color [, text [, right]]]) with the string right to extend the line forward; draw.hline(price [, color [, text]]); draw.zone(top, bottom, barsAgoFrom [, barsAgoTo [, color [, text]]]); draw.label(price, barsAgo, text [, color]); draw.marker(barsAgo, up or down [, color [, text]]). An overlay-only script needs no call/put statement. Example: `draw.line(sw.low(2), sw.lowAge(2), sw.low(1), sw.lowAge(1), "#22d3ee", "TL", "right")`.',
            pos: 'MANAGED TRADES (stop, target, trail, partial exits, scaling, hold-until). Backtest with POST /msl_managed. These are price-based exits SIMULATED on candles - a fixed-expiry binary option cannot exit early at a price, so they become tradable only on an instrument that allows it (forex/CFD, digital sell). Settings evaluated at entry (and, for stop, re-evaluated every bar): pos.stop = price (a stop only ever TIGHTENS once set - trail it, never loosen); pos.target = price; pos.trail = distance (follows the best price); pos.breakeven = distance (stop moves to entry once that far in profit); pos.size = stake multiplier; pos.max = concurrent positions (scaling in; default 1). Exits: exit when cond (full), exit 0.5 when cond (half of what is left), hold until cond (same as exit when). Inside those and the pos.* lines a bundle pos is readable: pos.dir (1 long, -1 short), entry, bars (held), best, worst, left (fraction still open), stop, target, trail, size, pnl (price, in the trade direction), pnlAtr, risk (|entry - first stop|), initStop. A time stop closes a trade after expiry = minutes (or 120 bars). Fills: candle OHLC; stop checked before target when a bar touches both; a gap through a level fills at the open. Result: per trade reason (stop/target/exit/time/end), R multiple, profit factor, expectancy in R, drawdown in R. Example: `call when ...` / `pos.stop = pos.entry - 2 * ind.atr(14)[-1]` / `pos.target = pos.entry + 4 * ind.atr(14)[-1]` / `exit 0.5 when pos.pnl >= pos.risk and pos.left == 1`.',
            sw: 'SWING ENGINE (analytics/swingengine.ts), the building block for S&R, retracement, pullback, trendline and Elliott strategies. Confirmed swing highs/lows by ATR zig-zag (mode 0, reversal k x ATR14, default k=2) or fractal (mode 1, k bars each side). n=1 is the most recent. Methods: ok(); count(); high(n)/low(n) price of the nth swing high/low; highAge(n)/lowAge(n) bars since; pivot(n)/pivotAge(n)/pivotType(n) (+1 high, -1 low) over all swings; dir() direction of the developing leg; cur()/curAge()/curLeg() developing extreme, its age, size in ATR; leg(n) size in ATR / legPrice(n) / legBars(n) of the nth completed leg; retr() fraction of the last leg given back; since(); atr(). Trailing args AFTER the own ones: k, mode, then timeframe. Missing swings return NaN so the rule simply does not fire.',
            ew2: 'FULL ELLIOTT COUNTER on the swing engine: points 0-5 impulse, 6-8 = A-B-C. Methods: ok(); k(); wave() 1-8 in progress; stage(); dir(); pt(i)/ptAge(i) price/age of point i (0-8); len(i) leg in ATR; ratio(i) 2:w2/w1 3:w3/w1 4:w4/w3 5:w5/w1 7:w7/w6 8:w8/w6; rule(i) for i 2-5 the hard rules hold; trunc(); proj(wave, ratio) Fib projection price; inv() invalidation price; cur(); confirmed(); since(); type(); inImpulse(); inCorrection(). Trailing k, mode, timeframe as sw. HONESTY: one rule-based reading of a subjective theory; backtest before trusting.',
            px: 'RAW PRICE SERIES bundle: px or px(timeframe) gives open high low close volume hl2 hlc3 ohlc4 range chg tr as series, so px.high.max(20), px.low.min(10), px.close[-3] work. Helpers: fibRet(a,b,ratio) retrace price; fibExt(a,b,c,ratio) extension; retr(a,b,x) fraction retraced; lineAt(p1,barsAgo1,p2,barsAgo2,at) trendline price; distAtr(a,b); near(a,b,k) within k ATR.',
            em: 'EXPECTED MOVE (analytics/expectedmove.ts), candle-derived and backtestable, 40+ closed bars. TradingView draws the range OPTIONS imply; IQ Option has no options chain, so this is the range REALIZED volatility implies. EVERYTHING IS TUNABLE: window = bars of history (default 100; for EWMA the span), mode = per-bar sd estimator (0 rms zero-drift [default], 1 std demeaned, 2 ewma recent bars weigh more, 3 parkinson high-low range), hurst = how the move grows with time (default 0.5 = random walk, 1-sigma over N bars = sd*N^hurst; >0.5 = trending so the cone widens faster, <0.5 = mean-reverting). Methods: ok(); sigma(window,mode) per-bar sd in price; sigmaAtr(window,mode) sd in ATR; upper(bars,k,window,hurst,mode)/lower(...) band price k sigma away over `bars` bars (bars/k default 1); width(bars,k,window,hurst,mode) band width in ATR; z(bars,window,hurst,mode) how many sigma the last `bars` bars moved (against the sd known before the move - no look-ahead); outside(bars,k,window,hurst,mode) +1 closed above / -1 below / 0 inside. Every tuning argument is optional and positional, so give them in order. Optional trailing string = timeframe. Examples: `put when em.outside(3, 2, 50, 0.5, 2) == 1` (2 sigma stretch up in 3 bars, EWMA span 50), `call when em.z(5, 200, 0.5, 3) < -1.5` (parkinson, 200 bars). HONESTY: describes recent volatility, not a forecast; there is no best setting in advance - sweep window/mode/hurst on your own data and beware over-fitting them. Real moves have fat tails, so 2 sigma is exceeded more often than the normal 4.6%.',
            msnr: 'MALAYSIAN SNR LEVELS (analytics/msnr.ts), candle-derived and backtestable, 40+ bars. Levels are read off the CLOSING-price line only: an A-level (resistance) is a close higher than the 3 closes before and not lower than the 3 after (an A shape), a V-level (support) the mirror; the level price is that close. FRESH = no later bar has CLOSED beyond it (a wick that poked it is a test, the level stays fresh). A REJECTION = the latest closed bar wicked into a fresh level (within 0.15 ATR14 or through it) and closed back on the original side. Not modelled: gap levels and storyline sequencing. Methods: ok(); resistance()/support() nearest fresh A above / V below the close (0 none); resDist()/supDist() in ATR (99 none); rejected() +1 bullish rejection of a fresh V, -1 bearish rejection of a fresh A, 0 none; rejLevel(); rejAge() bars since the level formed; rejTests() earlier wick tests of it; virgin() rejected with 0 earlier tests; levels() count of fresh levels. Example: `call when msnr.ok() and msnr.rejected() == 1`. HONESTY: describes a setup; on 12 contiguous US2000 1m segments (612 trades) a rejection won 53.9% at 1 bar (95% lower bound 50.0%) and 51.0% at 3 bars, below the 54.1% break-even.',
            crt: 'CANDLE RANGE THEORY (analytics/msnr.ts readCrt), candle-derived and backtestable, 25+ bars. Candle 1 (or the last n bars, optional first numeric argument 1-10) sets a range; the latest closed bar (candle 2) swept ONE side with a wick and CLOSED BACK INSIDE the range; the reversal is the other way and the target is the far side of the range. Both sides swept in one bar = none. Methods: ok(); dir() +1 bullish (low swept) / -1 bearish (high swept) / 0 none; bullish()/bearish(); rangeHigh()/rangeLow()/mid(); target() far side of the range in the reversal direction; depth() sweep depth in ATR; strong() candle 2 closed beyond the range midpoint toward the target. A trailing timeframe string reads a higher-timeframe CRT, e.g. crt.dir("5m"). Example: `call when crt.ok() and crt.bullish() and crt.strong()`. HONESTY: the 3-candle smc:CRT source reads the live SMC scan; this one replays. On US2000 1m (853 trades) a bare CRT won 49.8% at 1 bar - no edge shown alone.',
            polar: 'THE POLARITY SWITCH (analytics/polarity.ts), candle-derived and backtestable, 200+ bars: turns a signal that is reliably WRONG in the current market into a right one. Keeps four plain base signals - follow (the last candle direction), ctl (who is in control when |score| >= 40), rev (reversal-evidence side when score >= 40), trend (close vs EMA20) - and for each measures walk-forward how it did on THIS pair in the SAME mkt regime (trend_up/trend_down/revert/chop), recent bars weighted more (half-life 300 bars). Per base: z = (hits - n/2)/(sqrt(n)/2) on unweighted counts; z >= +2 and n >= 30 -> KEEP (side = base side), z <= -2 and n >= 30 -> FLIP (side = the opposite), else SKIP (none). `polar.<m>()` reads the best base (largest |z|, a selection among four = multiple-testing cost); `polar.<m>("ctl")` reads a named base. Methods: ok(); regime(); side() call|put|none; mode() keep|flip|skip; base(); baseSide(); p() shrunk weighted rate of the chosen polarity; n(); z(); hit() raw hit rate of the base; flipped(). Example: `call when polar.ok() and polar.side() == "call"` (put likewise) or `call when polar.ok() and polar.flipped("follow") and polar.baseSide("follow") == "put" and polar.n("follow") >= 40`. Walk-forward, the latest bar own outcome never used. HONESTY: flipping a loser is only an edge if the loss is structural, not luck; a flip that held can stop when the regime changes. Planted tests flip and keep correctly and skip on noise, but on 7-9 contiguous US2000 1m/30s segments (206-319 trades) it won 44-49% and the flip-only version 41-45% (below the 54.1% break-even) - the in-sample z >= 2 did not persist out of sample.',
            rev: 'REVERSAL DETECTION (analytics/revmsl.ts), candle-derived and backtestable, 80+ bars. Two layers. (1) The OS own Reversal Radar engine (analytics/reversal.ts: RSI hook, Stochastic cross, candle reversal patterns, Bollinger re-entry, RSI divergence, run exhaustion, stretch fade) replayed on the script candles - the bare `reversal` / `reversal:<TF>` sources read the LIVE radar and are blank in a backtest, this does not: state() calm|forming|reversing|confirmed; dir() up|down|none; net() weighted net; has("RSI") a named detector voted; reasons() text; osSide() call|put when state is reversing or confirmed, else none. (2) A score and EMPIRICAL probability: six visible exhaustion pieces per side 0-100 (stretch from EMA20 >= 1.5 ATR .25, RSI14 extreme .20, 3+ same-colour bars .20, rejection wick >= 40% of range .15, sweep of the prior 10-bar extreme with close back inside .15, shrinking bodies .05): side() call|put|none (none under 20); score(); callScore()/putScore(); confirmed() the latest bar already closed in the reversal direction; streak() signed run; stretch(); rsi(); wick(); sweep(); shrink(); p() = share of EARLIER same-side same-score-bucket (<30,30-50,50-70,70+) bars whose next candle moved in the reversal direction, shrunk (w+1)/(n+2), walk-forward; n(); low() Wilson 95% lower bound. Example: `call when rev.ok() and rev.osSide() == "call"` or `call when rev.ok() and rev.side() == "call" and rev.score() >= 50 and rev.confirmed() and rev.n() >= 20 and rev.p() >= 0.58`. HONESTY: describes exhaustion, not a forecast. On 8-10 contiguous US2000 1m/30s segments the OS engine fired 950-1230 times and won 49-52% (below the 54.1% break-even), the score+confirmed version 50-56% on 64-70 trades with lower bounds near 40%, and the empirical-p version fired 19-30 times - no edge shown.',
            ctl: 'WHO IS IN CONTROL (analytics/control.ts), candle-derived and backtestable, 40+ bars. Scores the last N closed bars (default 10; optional first argument 5-60) from -100 (sellers fully in control) to +100 (buyers) out of five visible components, each -1..+1: body = net candle pressure sum(close-open)/sum(high-low); clv = mean close location in the bar range; struct = higher-high/higher-low minus lower-high/lower-low count; ema = (close-EMA20)/(2*ATR14) clamped; flow = volume-weighted close-location buy share (only when volume is real). Weights .25/.20/.20/.20/.15; flow is dropped and the rest renormalised on flat-volume (OTC) feeds. who(): score >= +25 buyers, <= -25 sellers, else contested. Methods: ok(); score(); who() buyers|sellers|contested; strength() |score|; isBuyers()/isSellers()/contested(); body()/clv()/struct()/ema()/flow() the components; volumeOk(); full() oracle-style full control (same side every one of the last 5 bars with the weakest bar volume share >= 70%, needs real volume) and fullSide(); run() consecutive bars the control side has stayed the same; shifted() the side changed within the last 3 bars. Example: `call when ctl.ok() and ctl.isBuyers() and ctl.strength() >= 50 and ctl.run() >= 3` (put with isSellers). HONESTY: it DESCRIBES who has been in control, it is not a forecast. On 12 contiguous US2000 1m segments (227 trades) following control for 1 bar won 54.6% with a 95% lower bound of 48.1%, fading it won 44.1%; the 30s results were similar (56.1% follow, 42.0% fade) - a mild continuation lean that is not significant against the 54.1% break-even, and six variants were tried.',
            nc: 'NEXT-CANDLE ORACLE as an MSL namespace (analytics/nextcandle.ts predictNextCandle: Markov + Monte Carlo + Kalman/OU + confluence + chart engines + candle patterns + bar physics + Renko + footprint + SMC, fused by log-odds with regime weighting). CANDLE-DERIVED and backtestable, 320+ closed bars, reads the last 520. It is the RAW oracle: the live panel additionally discounts confidence by its own honesty-loop calibration and learned driver weights, which a replay has no history of, so nc.conf() equals the panel RAW confidence, not the discounted one. The Monte Carlo seed is derived from the bar, so a backtest is reproducible. Methods: ok(); pUp()/pDown() fused probability the next close is above/below the current close; side() call|put|none; conf() raw 0-100; regime() TRENDING|RANGING|VOLATILE|MIXED; move() expected absolute move; moveAtr() move/ATR14; rangeLow()/rangeHigh() expected range cone; bodyRatio(); closePos(); type() expected candle type; active() usable drivers; agree() share of opinionated drivers on the same side as side(); driver("markov") one driver pUp by name substring (Markov, Monte Carlo, Kalman, Confluence, Chart engines, Candle patterns, Bar physics, Renko, Footprint, Smart Money). Example: `call when nc.ok() and nc.conf() >= 60 and nc.agree() >= 0.7 and nc.side() == "call"` (put likewise). HONESTY: on 4 usable contiguous US2000 segments (1m/30s, 230-380 trades per setting) the raw oracle won 46-49%, below the 54.1% break-even - no edge shown there; check it per pair before trusting it.',
            ai: 'AI DESK (analytics/mslai.ts): a language-model OPINION on a numeric snapshot (last 40 candles + mkt/adapt/learn reads), riding on the kernel own LLM config = the same USE_* provider setup Copilot uses, no extra key. LIVE-ONLY and NON-BLOCKING: the first evaluation of a bar starts the request in the background and every method fails closed (pending) until the verdict is cached (one request per bar, ~3-15 s), so a live trader that re-evaluates reads it a moment later; it never runs in a backtest (not replayable). Methods: ready(); side() call|put|none; conf() 0-100; risk() low|medium|high; regime(); reason(); veto() true when side is none or risk is high. Example: `call when ai.ready() and ai.side() == "call" and ai.conf() >= 65 and not ai.veto()`. Best used as a FILTER on a measured strategy, not as the strategy. HONESTY: an opinion, not a measured edge; latency can make a 1-minute signal late. Offline helpers: POST /ai_vet {script, asset, tf, expiryBars?, payout?} backtests on ARCHIVE candles (win rate vs break-even, halves, Wilson bound) then has the model critique from that evidence only; POST /ai_analyze {asset, tf, question?}; GET /ai_status.',
            learn: 'PATTERN DISCOVERY WITH A HELD-OUT TEST (analytics/discover.ts), candle-derived and backtestable, 400+ bars. Mines this pair own history for candle-shape sequences (1, 2 or 3 closed bars, each = direction x body size vs ATR14 x where it closed in its range), alone or conditioned on the mkt regime. Each candidate next-bar hit-rate is measured on the OLDER 70% of the last 3000 bars; only candidates with z >= 3 there (a Bonferroni-style bar for ~1000 candidates) are re-tested on the NEWER untouched 30% and must agree in direction at one-sided p < 0.05. Survivors are the discovered patterns; the latest bar is matched against them (best Wilson lower bound wins). Methods: ok(); found() validated patterns; tested() candidates with enough samples; match() latest bar fits one; side() call|put|none; pattern() text; p() pooled shrunk hit-rate; low() Wilson 95% lower bound; n(); valP()/valN() validation slice; conflict() matching patterns disagree. Example: `call when learn.ok() and learn.match() and not learn.conflict() and learn.low() >= 0.55 and learn.side() == "call"` (put likewise). HONESTY: most pairs yield NO survivors on a few thousand bars - that is the correct answer; survivors are past frequencies, not forecasts, and can still be luck at about 1 in 15 per run under pure noise.',
            mkt: 'MARKET UNDERSTANDING (analytics/marketmind.ts), candle-derived and backtestable, 150+ bars. Labels the latest closed bar trend_up / trend_down / revert / chop from three measured facts (efficiency ratio over 20 bars, Lo-MacKinlay variance ratio q4 over 100, lag-1 autocorrelation over 100: 2 of 3 must agree) plus a volatility state (ATR14 vs its 100-bar median: low <0.7, high >1.5). Methods: ok(); regime(); trend() +1/-1/0; isTrending()/isReverting()/isChop(); strength() efficiency ratio 0..1; vr(); ac(); vol() low|normal|high; volRatio(); conf() 0..1 share of facts agreeing. Labels are noisy and lag turning points.',
            adapt: 'SELF-ADAPTING RULE CHOICE (analytics/marketmind.ts), candle-derived and backtestable, 150+ bars. Scores three rules (follow the last candle, fade it, follow the EMA20 side) on this pair EARLIER bars that sat in the same mkt regime, recent bars weighted more (half-life 300 bars), walk-forward with no look-ahead. The best shrunk hit-rate becomes mode() follow|fade|trend (none when the best is <= 50% or the bar has no opinion) and side() is what that rule says now. Methods: ok(); mode(); side() call|put|none; p() chosen rule hit-rate; low() Wilson 95% lower bound; n() scored bars; pFollow()/pFade()/pTrend(); plus every mkt method. Example: `call when adapt.ok() and adapt.n() >= 30 and adapt.p() >= 0.60 and adapt.side() == "call"` (put likewise). HONESTY: a selector over past frequencies, not a learner of new patterns; picking the best of 3 rules in-sample can pick luck, so gate on n and forward-test.',
            ppo: 'SAME MODEL AS pp.* BUT THE FOOTPRINT IS THE OTC MICRO-TICK DELTA per candle (velocitySeriesFor: ticks up minus ticks down inside each bar, normalised by the recent mean absolute delta, 3 levels at -0.5/+0.5). Same methods as pp.* (ok/volumeOk/n/pUp/pDown/lowUp/lowDown/base/side/net/bull/bear/delta/bucket). volumeOk() = the latest bar has tick coverage and 30+ bars do. LIVE-ONLY (Omni Trader / Meta Trader with a tick buffer): needs the tick buffer, fails closed without it, NOT backtestable on exported candles; only bars inside the tick buffer (~16h) enter the bucket stats, so n grows slowly - keep n >= 30. Example: `call when ppo.ok() and ppo.volumeOk() and ppo.n() >= 30 and ppo.pUp() >= 0.70`.',
            pp: 'BULL/BEAR POWER + FOOTPRINT-PROXY NEXT-CANDLE PROBABILITY (analytics/powerprob.ts). The latest closed bar is put in a bucket (Elder Ray net power = (high-EMA13 + low-EMA13)/ATR14 in 5 levels x a candle-volume footprint proxy, volume x where the bar closed in its range, in 3 levels) and the probability is the up-rate of EARLIER bars in the same bucket whose next candle already closed, over the last 1500 bars, shrunk as (ups+1)/(n+2); up = next close above this close; no look-ahead. CANDLE-DERIVED, backtestable. The footprint is a PROXY, not real order flow (IQ Option gives no bid/ask or per-price volume); with flat/zero volume (OTC) it is unavailable and the read falls back to power alone - gate on pp.volumeOk(). Methods: ok() 80+ bars; volumeOk(); n() earlier bars in the same bucket (a probability on n < 30 means little); pUp()/pDown() next candle up/down probability; lowUp()/lowDown() Wilson 95% lower bounds; base() unconditional up-rate; side() call|put|none; net()/bull()/bear() power in ATR units; delta() footprint delta; bucket(). Example: `call when pp.ok() and pp.volumeOk() and pp.n() >= 30 and pp.pUp() >= 0.70` (put side with pp.pDown()). HONESTY: a past frequency, not a forecast; 70% on a 1-bar binary is rare, and on 4000 real US2000 bars it fired 6 times on 1m and never on 2m/5m while the 60-65% tiers did not hold up out of sample.',
            cm: 'CANDLE MATH (analytics/candlemath.ts): blend consecutive candles into one master candle and read it. Blend rule: open of the first bar, highest high, lowest low, close of the last bar, summed volume. CANDLE-DERIVED ONLY, backtestable. Methods: ok() 30+ bars; blend(n, end?) -> the blended bar of the n closed bars ending at `end` (-1 = latest, default) as a BAR value, so cm.blend(3).body/.range/.upperWick/.lowerWick/.o/.h/.l/.c/.v work exactly like ohlc(); has(name, n) -> BOOLEAN, does the blended n-bar candle form this pattern (any name from the 74-pattern catalog, case-insensitive); revealed(name, n) -> BOOLEAN, same AND the raw unblended bars inside the group did not show it; count(n)/newCount(n) -> number of patterns on the blended candle / how many blending revealed; bullish(n)/bearish(n) -> counts of bullish / bearish patterns on it; dir(n) -> +1/-1/0 reliability-weighted net direction of its patterns; smart()/smartDir() -> size (2-4) / direction of the pattern-confirmed blend group ending on the latest bar (0 if none). n is REQUIRED where shown (a lone trailing string is read as a timeframe, so write cm.has(\\"Hammer\\", 2)). Pattern reads use the 20 bars before the group as context. HONESTY: blending is a re-sampling of the same bars, so it adds no independent information - a pattern revealed by blending is still a pattern on the same candles; backtest before trusting. Example: `call when cm.revealed(\\"Bullish Engulfing\\", 2) and cm.blend(2).body > 1.5 * ind.atr(14)[-1]\\nconfidence = 60`. Also new: log(x)/ln(x)/exp(x) script math (refuse a non-positive log argument and an overflowing exp).',
            tech: 'The TECHNICAL PANEL\'s PER-INDICATOR votes as MSL primitives - the same oscillatorVotes()/maVotes() the Technical Summary panel runs (11 oscillators: RSI, Stoch, CCI, ADX, Awesome, Momentum, MACD, Stoch RSI, Williams %R, Bull/Bear Power, Ultimate + the moving-average block: SMA/EMA 10/20/30/50/100/200, Hull 9, VWMA 20, Ichimoku base) on this evaluation\'s own closed candles (last 260 bars). CANDLE-DERIVED ONLY, so it works in meta_strategy_eval, Meta Trader, Omni Trader AND meta_strategy_backtest (replays faithfully; needs no timestamps). An indicator without enough history (e.g. SMA/EMA 200 on a short window) is EXCLUDED from the counts, never counted as neutral. Methods, all called as tech.<name>() with no arguments (an optional trailing tf string like "5m" reads another timeframe): ok() -> BOOLEAN, 40+ closed bars (every other method fails the script closed otherwise); buys()/sells()/neutrals()/counted() -> vote counts over all indicators; oscBuys()/oscSells()/oscNeutrals()/oscCounted() and maBuys()/maSells()/maNeutrals()/maCounted() -> the same per block; buyShare()/sellShare() -> buys (or sells) / counted, 0..1 (also oscBuyShare/oscSellShare/maBuyShare/maSellShare); score() -> (buys-sells)/counted, -1..+1, the panel\'s own score; allBuy()/allSell() -> BOOLEAN, EVERY counted indicator agrees (rare - a single neutral breaks it; prefer buyShare() >= 0.8 for "nearly all"), also oscAllBuy/oscAllSell/maAllBuy/maAllSell; a single indicator\'s vote as +1 buy / -1 sell / 0 neutral-or-n/a: rsi() stoch() cci() adx() ao() momentum() macd() stochRsi() williams() bbp() uo() sma10()..sma200() ema10()..ema200() hma() vwma() ichimoku(), each with an <name>Ok() -> BOOLEAN for "had enough history to vote" (per-indicator methods because a trailing string argument is parsed as a timeframe). HONESTY: the indicators are all functions of the same candles, so their agreement is correlated - 11 oscillators agreeing is not 11 independent confirmations and is not a win probability; backtest any strategy built on it (meta_strategy_backtest, walk-forward, cross-asset). Example: `call when tech.buyShare() >= 0.75 and tech.oscSells() == 0\nput when tech.sellShare() >= 0.75 and tech.oscBuys() == 0\nconfidence = 60`; unanimous-oscillator version: `call when tech.oscAllBuy() and tech.ema50() == 1`. BARS BACK: every tech method takes an optional FIRST numeric argument = bars back (0 or none = latest closed bar, 1 = the bar before it, max 20), e.g. tech.buyShare(1), tech.ok(1), tech.rsi(2); a timeframe string stays LAST (tech.buyShare(1, \"1m\")). Checking the current AND previous bar: `call when tech.ok(1) and tech.buyShare() >= 0.8 and tech.buyShare(1) >= 0.8` - adjacent bars share almost all their data, so two-bar agreement adds little independent confirmation.',
            signal: 'The SIGNAL CLOCK as MSL primitives - the same pure function (analytics/signalcore.ts) the Signal tab dials, so a script, the tab and a backtest read identical answers for the same closed candles. It combines the Explainer readers (SMC scan, candle patterns, MRC predictor, swing structure, technical votes), Effort Renko and the pair\'s regime (trend-up / trend-down / ranging / noise) into BUY / SELL / WAIT. CANDLE-DERIVED ONLY and uses the last 240 closed bars, so it works in meta_strategy_eval, Meta Trader, Omni Trader AND meta_strategy_backtest (replays faithfully). Methods, all called as signal.<name>() with no arguments (an optional trailing tf string like "5m" reads another timeframe): action() -> STRING "buy"|"sell"|"wait"; buy()/sell()/wait() -> BOOLEAN; needle() -> -100..+100 consensus score, held inside +/-30 while the call is WAIT (so needle() > 35 is a buy-zone read); raw() -> the unclamped score; strength() -> |needle| 0-100 (a consensus score, NOT a win probability - the readers see the same candles so their agreement is correlated); regime() -> STRING "trend-up"|"trend-down"|"ranging"|"noise"|"unreadable"; trending()/ranging()/noise() -> BOOLEAN; regimeScore() -> 0-100 rank score within the regime (0 if unreadable); er()/adx()/tStat() -> the regime metrics (efficiency ratio 0-1, ADX, slope t-stat); position() -> 0 (bottom of the window range) to 1 (top); hold()/holdMin() -> the suggested expiry in BARS / MINUTES (0 while the call is WAIT; the horizon this pair followed through most often over its own last ~150 bars, in-sample and descriptive - named `hold` because `expiry` is a reserved script keyword); calls()/puts()/flats()/unreadable() -> how the six readers split (unreadable readers are excluded, never neutral); per-reader <reader>Lean() (+1 call / -1 put / 0), <reader>Strength() (the engine\'s own 0-100) and <reader>Ok() (readable?) for reader in smc, candle, mrc, swing, technical, effort; ok() -> BOOLEAN, are there 60+ closed bars with real timestamps (every other method fails the script closed when not). GATES built into action(): noise or an unreadable regime is always WAIT; a trend call needs the needle to point with the trend and reach +/-35 with >=2 readers on that side and <=1 against; a range call is only an edge fade (price in the outer 20% of a box it has tagged on both sides) needing >=25 and <=1 reader against. HONESTY: the regime classifier itself labels ~4% of pure random walks trending and ~22% ranging, and a null-market backtest of signal.buy()/signal.sell() settled ~50% - the signal is a consensus lead, not a measured edge; always backtest a strategy built on it (meta_strategy_backtest, walk-forward, cross-asset) before trusting it. Example: `call when signal.buy() and signal.strength() >= 55 and signal.hold() <= 3\\nput when signal.sell() and signal.strength() >= 55 and signal.hold() <= 3\\nconfidence = signal.strength()`; a regime-gated reversal: `call when signal.ranging() and signal.position() < 0.15 and ind.rsi(14) < 35\\nput when signal.ranging() and signal.position() > 0.85 and ind.rsi(14) > 65\\nconfidence = 60`.',
            nearExpiry: 'POST-ROADMAP FOLLOW-UP SESSION - Section 9 of the original checklist (binary-options-specific intelligence), the least-built section of the whole roadmap. nearExpiry.momentum(lookback?) -> SCALAR, signed % rate-of-change over the lookback (same ROC formula ind.roc() uses, named for the "pressure heading into expiry" use case). nearExpiry.displacement(window?) -> SCALAR, raw price displacement over the window, in price units · nearExpiry.displacementAtr(window?) -> SCALAR, that same displacement as a multiple of the window\'s own ATR (comparable across assets/vol regimes). nearExpiry.expectedMove(window?) -> SCALAR, volatility-adjusted expected move (ATR-per-bar * sqrt(bars), the standard square-root-of-time vol scaling). nearExpiry.reversalRisk(lookback?) -> SCALAR (0+), how many ATRs the recent move has already travelled - a documented overextension heuristic, not a textbook formula (see analytics/expiryintel.ts\'s header), magnitude only, direction comes from nearExpiry.displacement()\'s own sign. nearExpiry.stagnation(window?)/nearExpiry.exhaustion(window?) -> SCALARs (0+), the window\'s own range-vs-ATR (stagnation - went nowhere) and momentum-vs-ATR (exhaustion - a sustained run low on fresh volatility) reads, a script compares against its own threshold (no forced boolean baked in). nearExpiry.completionProb(remainingFraction)/nearExpiry.completionDir(remainingFraction) -> SCALAR (0.5-1)/STRING ("call"|"put"|"none") - candle-completion probability, an EXPLICIT documented heuristic (models the remaining time as a driftless random walk with ATR-estimated volatility, reads the normal-CDF probability the already-realized move survives to the close) - NEVER present this as a measured/historical probability, always relay that it is a stated model. Reads the CURRENTLY FORMING bar via live() when available (omni-trader), else honestly falls back to the last CLOSED bar\'s own open-to-close move. IMPORTANT NAMING NOTE: this namespace is `nearExpiry`, NOT `expiry` - `expiry` is already a hard script-level keyword (the `expiry = <numExpr>` statement line) and cannot double as an identifier; `nearExpiry.momentum(...)` is correct, `expiry.momentum(...)` is a parse error.',
            backtest: 'POST /meta_strategy_backtest {script, asset, tf, candles?, expiryBars?, warmupBars?, minConfidence?, payout?, expiryBarsList?, outOfSampleBars?} - Phase 9 of the chart-engine expansion roadmap (analytics/mslbacktest.ts), extended in a post-roadmap follow-up session (Section 11: payout-aware settlement + win-rate-by-expiry breakdowns) and again in the loose-threads-backtesting sweep (out-of-sample split, walk-forward, cross-asset - the sole item that survived every prior sweep). Walks the script bar-by-bar over this asset real closed-candle history (candles param picks how many, default 1500, capped 5000) and settles each fire as a fixed-expiryBars-ahead binary (default 3 bars; a flat close counts as a loss, same convention strategies/backtest.ts already uses). Returns {trades, wins, losses, winRate, avgConfidence, barsEvaluated, unavailableSources}, PLUS (only when `payout` 0..1 is supplied) each trade gets `pnl` (win -> +payout, loss -> -1, per $1 staked) and the response gets `expectancy` (mean pnl)/`maxDrawdown` (largest peak-to-trough cumulative-pnl drop)/`netPnl` (final cumulative pnl) - these fields are simply ABSENT, never fabricated, when no payout is given. PLUS (only when `expiryBarsList` - an array of bar-counts-ahead - is supplied) a `byExpiry` array: the SAME fired signals re-settled against each requested horizon in the one run (no re-evaluation of the script), each entry {expiryBars, trades, wins, losses, winRate, expectancy?}. PLUS (only when `outOfSampleBars` - a trailing bar count - is supplied) `inSample`/`outOfSample` breakdowns {trades, wins, losses, winRate, avgConfidence, expectancy?, netPnl?} - every fired signal before vs. from that trailing window, so you can see whether the edge still holds on bars nobody looked at while writing the script (this engine fits/tunes nothing, so "out-of-sample" here means exactly that, not a held-out fitting set). HONEST SCOPE: only the pure candle-derived primitives (ind.*/ohlc()/renko.*/pf.*/ha.*/rangebars.*/volumebars.*/tpo.*/vp.*/linebreak.*/kagi.*/swing.*/dp.*/baseline.*/tickbar.*/ivhv.*/nearExpiry.*/gap.*/signal.*, breakeven()/ev()/gate(), since()/streak()) replay faithfully bar-by-bar; every source that depends on a LIVE plugin own internal state (smc/oracle/technical/tickOracle/nextExpiry/payout/accute/etc) reads none for the ENTIRE run, because this engine has no historical snapshot of those services to replay - fabricating one would be exactly the "proxy labeled as measured" mistake this whole roadmap has repeatedly refused to make elsewhere. The response own unavailableSources field names every one of them so a script author knows exactly which conditions never had a chance to fire during the backtest. A script using ONLY the candle-derived group backtests end-to-end for real. WALK-FORWARD: POST /meta_strategy_backtest_walkforward {script, asset, tf, candles?, folds? (default 5), expiryBars?, warmupBars?, minConfidence?, payout?} - the SAME one evaluation pass, partitioned into `folds` contiguous chronological slices, so a script with a real edge should show a broadly similar winRate across folds rather than one lucky stretch carrying an otherwise-flat overall number. Returns {overall, folds: [{foldIndex, fromIndex, toIndex, fromTime, toTime, trades, wins, losses, winRate, avgConfidence, expectancy?, netPnl?}], winRateStdDev (population stddev of each qualifying fold own winRate, null below 2 qualifying folds - a dispersion read, never presented as a significance test), barsEvaluated, unavailableSources}. CROSS-ASSET: POST /meta_strategy_backtest_crossasset {script, assets: string[], tf, candles?, expiryBars?, warmupBars?, minConfidence?, payout?} - runs the SAME script, independently, against each named asset own candle history through the plain backtest engine, then pools every asset own already-settled trades into one combined breakdown - the "does this edge generalize, or is it one pair quirk" check. Returns {perAsset: [{asset, result: <same shape as the plain /meta_strategy_backtest response>}], combined, winRateStdDevAcrossAssets}; an asset with too little history or a bad name still gets its own perAsset entry with result.ok:false/error, never silently dropped.',
          },
          note: 'All of this is ALREADY reachable from a Meta-Strategy Lab script today (plugins/metastrategy.ts\'s scriptResolver -> strategies/signalscript.ts, plus the mslRawPrimitives primitives above), the same vocabulary the AI Lab\'s own code editor uses. If a strategy you want isn\'t expressible with these plus MSL\'s own panel sources (meta_strategy_sources) and operators (and/or/not, comparisons, avg/sum/min/max/count/abs, let, if()), that is a real gap - say which one. No known remaining gaps as of the loose-threads sweep (pf.breakout()/.breakoutName()/.breakoutAt(), VolumeBar.dir stored, gap.* candlestick gap detection, tpo.developingPoc/Vah/Val + singlePrint/poorHigh-Low/excessHigh-Low, ivhv.ivNow()/.ratio(), tickbar.avgGapMs()).',
          // The full MSL grammar + a mistakes list, added after a review of an
          // actual Copilot transcript probing renko/pf/ha with
          // meta_strategy_test_script: every failure in it traced back to a
          // WRONG NAME, WRONG SYNTAX, or a scripting logic error (comparing a
          // boolean to the call/put direction literal) - none were a real
          // engine bug. The fix for "Copilot keeps guessing plausible-
          // sounding but wrong MSL" is to never make it guess: this block is
          // the grammar itself (source of truth: strategylang.ts's own
          // module-header comment, kept in sync by hand whenever that
          // changes), not just a primitive-by-primitive catalog.
          mslLanguageReference: {
            grammar: [
              'let <name> = <expr>          bind an intermediate value for reuse later in the script',
              'call when <boolExpr>         sets the CALL verdict if true (evaluated once; the LAST matching "call when" wins if more than one is written, same for put)',
              'put when <boolExpr>          sets the PUT verdict if true',
              'confidence = <numExpr>       optional, at most once - overrides the default 0-100 confidence (clamped to that range); evaluated only once a side actually fired',
              'expiry = <numExpr>           optional, at most once - the expiry (whole minutes, clamped 1-60) this script PREFERS; evaluated only once a side fired',
              'if <boolExpr>               branching: the statements below run only when it is true; then optionally  elseif <boolExpr>  (or  else if <boolExpr>),  else,  and the block is closed with  end.  Blocks may hold let / call when / put when / confidence / expiry / configure / further if blocks (8 deep). The first true branch wins and later conditions are NOT evaluated. A let inside a branch exists afterwards only if that branch ran - give it a default before the if. since()/streak() inside a branch only count while that branch runs.',
              'input <name> = <default> [min N] [max N] [options "a","b"] ["label"]   a user-editable setting, TOP LEVEL only (not inside if/loops). Defaults may be a number, true/false or "text". Each engine slot (bot, Auto/Meta/Omni Trader) keeps its own edited value; the script is never changed. Use the name like a variable. Prefer input lines for thresholds, windows and expiry.',
              'configure <a.b> = <expr>     optional, repeatable - per-script engine-knob overrides (e.g. "configure renko.atrMult = 0.5"); unknown keys or out-of-range values are a script ERROR, not silently ignored',
              '# comment                    "#" to end-of-line; blank lines are ignored',
            ],
            expressionPrecedence: 'Low to high: or  <  and  <  not  <  comparisons (== != >= <= > <)  <  + -  <  * /  <  unary -  <  atoms. Parenthesize when in doubt - there is no implicit coercion beyond the usual numeric/boolean rules.',
            atoms: 'number literals (1, 0.5, -3), true/false, the direction literals call/put/none (also usable as plain identifiers, e.g. "renko.dir == call"), a quoted string \'...\'/"...", an identifier (either a source key from meta_strategy_sources\' reads map, or an earlier `let` binding), identifier.field (see fieldAccess below), (expr) for grouping, and func(args...) for a top-level function - the ONLY top-level functions are avg, sum, min, max, count, abs, if, clamp, round, floor, ceil, sign, sqrt, pow, mod, cross, between, since, streak, breakeven, ev, gate - there is no bare bricks()/boxes()/brickSize()/boxSize() etc; those exist ONLY namespaced (renko.bricks(...)). breakeven(payout)/ev(winProb, payout)/gate(winProb, payout, minEdge?) (post-roadmap follow-up session, Section 9) are the named payout-aware EV helpers: breakeven(payout) = 1/(1+payout); ev(winProb, payout) = winProb*payout-(1-winProb); gate(winProb, payout, minEdge?) = boolean, true iff that EV clears minEdge (default 0) - replaces hand-rolled EV arithmetic with one named boolean check, e.g. "call when ... and gate(0.65, payout.value, 0.02)".',
            fieldAccess: 'identifier.field (NO parens) reads a FIXED field on a source: dir/direction/conf/confidence/active/call/put/value (every source has these), OR a bar field (o/h/l/c/v/body/range/upper_wick/lower_wick) on ohlc()/live(), OR an indicator-bundle field (macd/signal/hist/upper/mid/lower/width/percentB/k/d/adx/plusDI/minusDI/line) on an ind.*() bundle result. This is a DIFFERENT code path from a method call (see methodCall below) - `ha.flip` (no parens) is a field access, and `flip` is not one of the fixed field names above, so it fails closed with "unknown field", even though `ha.flip()` (WITH parens) is a perfectly valid method call. Always include the parens for renko.*/pf.*/ha.*/ind.*/tick.*/foot.* - none of those are plain fields.',
            methodCall: 'identifier.method(args) (parens required, even with zero args) calls one of the namespaced method families: ind.<id>(...), ohlc(offset, tf?) [note: ohlc is a bare function, not namespaced], live(), tick.<x>(...), foot.<x>(...), renko.<x>(...), pf.<x>(...), ha.<x>(...), since(cond)/streak(cond). Each namespace has a FIXED method list (see mslRawPrimitives above for the exact names) - calling an unlisted method name fails closed with an error that NAMES the valid methods for that namespace (e.g. "unknown renko method ... use bricks(n?)/brickSize()"), so when a call fails, the error message itself is the authoritative list of what IS callable - trust that over a remembered/assumed name.',
            seriesVsScalar: 'A series-returning call (ind.*(...), renko.bricks(n)/pf.boxes(n)/ha.bars(n), tick.*Series(...)/foot.*Series(...)) CANNOT be used directly in arithmetic or a comparison - index it first with [offset] (chronological, [-1] = latest/most-recent, [-2] = one before that, ...), e.g. `renko.bricks(5)[-1] >= 1`, not `renko.bricks(5) >= 1` (the latter fails closed with "a series (ind.* result) can\'t be used directly - access .conf/.value (read), a field (bar/bundle), or [n] (series) instead"). A series also has methods: .slope(n), .max(n)/.min(n)/.mean(n)/.stddev(n), .crossed(otherSeriesOrLevel) or .crossed("up"|"down", level) - these DO return a scalar directly usable in a comparison, no further indexing needed (e.g. `tick.velocitySeries().slope() > 0` is valid as-is).',
            booleanGotcha: 'A method that returns a boolean (ha.flip(), foot.imbalance(...), foot.consecutiveDense(...), a .crossed(...) call) is TRUE/FALSE - compare it directly (`call when ha.flip()`, `call when not ha.flip()`), never against the call/put direction literals (`f == call` is a type mismatch that is ALWAYS false regardless of what f actually is, and will not raise an error - it just silently never fires). The call/put/none literals exist to compare against a SOURCE\'s .dir/.direction field (`renko.dir == call`), not a boolean.',
            sourceIdentifiers: 'Bare identifiers (no call/method syntax) read a panel-source verdict from the reads map meta_strategy_sources lists - oracle, hmaRocBullBear, momentumScore, accute, renko, pointFigure, rangeBars, candle, bar, heikinAshi, line, area, baseline, volumeBars, tick, footprint, tpo, ivHv, smc, smcNow, renkoSmc, renkoSmcMajority, tickSmc, tickOracle, tickTechnical, tickFootprint, nextExpiry (+ nextExpiry:<E> for E in 1/2/3/5/15), tickOracle:<SEC>/tickTechnical:<SEC> (SEC in 1/2/3/5/15/30/60/120/180/300), screenerRank, chartSignals, leadLag, yesterday, technical (+ technical:<TF> for TF in 1s/2s/3s/5s/15s/30s/1m/2m/3m/5m/...), reversal (+ reversal:<TF> same rungs), smc:<KIND> for any of the 18 SMC concepts (the original 15 plus EQH_EQL, REJECTION_BLOCK and INDUCEMENT - those three are CONTEXT kinds: readable per kind, but never counted in the aggregate smc / smcNow lean; in meta_strategy_backtest every bare verdict source reads none), and (Phase 7 of the chart-engine expansion roadmap) volumeProfile, lineBreak, kagi, swing, footDivergence, footStackedImbalance - each of these 6 is a convenience VERDICT wrapping its own raw namespace (vp.*/linebreak.*/kagi.*/swing.*/foot.divergence()/foot.consecutiveImbalance()), never a replacement for it - the raw primitive stays independently callable so a script can build its own condition instead of accepting the predefined verdict, and (post-roadmap follow-up session) footAbsorption, footUnfinishedAuction - two more such convenience verdicts, wrapping foot.absorption()/foot.unfinishedAuction() the same way, same omni-trader-only tick-buffer-required contract, and (footprint-completion sweep) deltaProfile - wraps dp.deltaSkew()\'s sign the same way, and nextExpiryBest - a VALUE-ONLY companion to the bare nextExpiry source: same direction/confidence as nextExpiry\'s fused best pick, but .value is WHICH expiry rung (in MINUTES - 1/2/3/5/15) the oracle actually picked, not a probability like every other nextExpiry* source\'s .value - closes a gap flagged since Phase 8 (pred.best.expiry existed on the engine the whole time, it just never had its own MSL read), and (Phase 8, binary-options-specific intelligence) payout - a VALUE-ONLY read (direction always "none", confidence always 0 - a payout rate has no up/down lean of its own, never forced into a verdict) whose .value is the account real current binary payout fraction (0-1) for this asset, 0 when the account reports none. Lets a script compute its own breakeven win-rate (1 / (1 + payout.value)) or expected value per $1 staked (winProb * payout.value - (1 - winProb)) with plain arithmetic - no separate breakeven()/ev() function needed, and (footprint-completion sweep, closing the "OTC/weekend-session awareness" gap flagged since Phase 8) otc - VALUE-ONLY, 1 when THIS asset is the OTC/synthetic-generator variant (AssetInfo.otc), 0 for a real-market instrument, and session - VALUE-ONLY, 1 on a UTC Saturday/Sunday (when every real-market instrument is closed and only OTC/synthetic pairs trade at all), 0 otherwise; combine both for the literal "weekend AND this is the synthetic generator" check, e.g. `call when otc.value == 1 and session.value == 1 and ...`. These are READ via field access (renko.dir, technical:30s.conf, payout.value, otc.value, session.value) - never called as a function/method.',
            mistakesSeenInThePast: [
              '"renko.streak()" / "pf.reversals()" do not exist - the shipped names are renko.bricks(n?)/brickSize() and pf.boxes(n?)/boxSize(). If unsure of a name, call it anyway and read the error - it names the real options.',
              'Calling a namespaced method bare, without its namespace ("bricks(3)" instead of "renko.bricks(3)") fails with "unknown function" - renko/pf/ha/ind/tick/foot methods are NEVER bare top-level functions.',
              '"ha.flip" (no parens) is parsed as a field access, not the ha.flip() method, and fails with "unknown field" - always include parens on a method call, even with zero arguments.',
              'Comparing a series directly ("renko.bricks(5) >= 1") instead of indexing it first ("renko.bricks(5)[-1] >= 1") fails with "a series can\'t be used directly".',
              'Comparing a boolean method result to the call/put direction literal ("ha.flip() == call") silently always evaluates false (a type mismatch, not an error) - compare booleans directly ("call when ha.flip()"), and only compare .dir/.direction fields against call/put/none.',
              'A script that returns ok:true with a plausible-looking trace is NOT proof the logic being tested actually ran - read the trace\'s own variable values (e.g. "f=false" when a flip was expected to be true) before concluding a feature works; parses-but-always-false is the failure mode to actively hunt, not a pass.',
            ],
          },
          // The Unified Chart & Property Registry (Phase 1 of the chart-
          // engine expansion roadmap, claude/msl-capability-matrix.md is the
          // Phase 0 audit this was built from). ONE canonical, machine-
          // readable description of every chart property this platform
          // knows about - per chart type, its data type/unit/history kind/
          // update frequency/supported timeframes & contexts/data-quality
          // classification (measured vs estimated vs proxy vs unavailable,
          // per the "don't label a proxy as measured data" rule)/missing-
          // data behavior/exposure status (existing/partial/missing)/and
          // the EXACT MSL call that reads it today, or null if none exists
          // yet. Grown incrementally as later phases close gaps - nothing
          // here is fabricated completion, every 'existing' entry is a real,
          // already-shipped primitive and every 'missing' entry is a real,
          // audited gap.
          chartPropertyRegistry: chartPropertyRegistryForVocab(),
        })
      }

      // GET /meta_strategy_eval?id=meta:xxx&asset=EURUSD&tf=1m - live
      // evaluation against one pair right now, same evaluate() path the
      // auto-trader's 'meta-strategy' source calls, for testing a spec
      // before wiring it in.
      if (path === '/meta_strategy_eval') {
        try {
          const id = String(q.get('id') ?? '')
          const tfv = tfStrict(q.get('tf'))
          if (!id) return json(400, { ok: false, error: 'missing id' })
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const asset = q.get('asset') ?? market.activeAsset
          const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
          const evSlot = String(q.get('slot') ?? '')
          return json(200, { ok: true, ...meta.evaluate(id, asset, tfv, /^(bot:[\w.-]{1,50}|auto|meta|omni)$/.test(evSlot) ? { slot: evSlot } : undefined), ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /meta_strategy_snapshot?asset=EURUSD&tf=1m - the FULL panel-read
      // grid for one pair right now (MetaStrategyService.snapshotSources()):
      // every condition source a Meta-Strategy could reference - Oracle,
      // HMA-ROC-Bull-Bear, Momentum Score, Next-Expiry, Accute, Renko, SMC
      // (aggregate + each of the 15 concepts by name), Renko+SMC confluence
      // (both rules), every chart-TYPE engine (Point&Figure, Range Bars,
      // Candle, Heikin Ashi, Volume Bars, TPO, IV-HV, Line), the tick-desk
      // quartet, and Technical/Reversal/Tempo/Confluence/VolArb/Cointegration
      // - each with its own live .direction/.confidence/.value, by name,
      // independent of any saved spec or Meta Trader's single configured
      // source. This is the SAME grid the AI Trader's desk prompt already
      // gets handed as its second opinion (aitrader.ts) - exposed directly
      // so "what does renko/technical:30s/reversal say about this pair right
      // now" never needs a saved spec or a configured engine to answer.
      if (path === '/meta_strategy_snapshot') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const asset = q.get('asset') ?? market.activeAsset
          const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
          return json(200, { ok: true, asset, tf: tfv, reads: meta.snapshotSources(asset, tfv), ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /ai_trader_status - config + running state + last error, for the panel.
      if (path === '/ai_trader_status') {
        const ai = kernel.context().use<AiTraderService>('aiTrader')
        return json(200, { ok: true, ...ai.getStatus(), ts: Date.now() })
      }

      // GET /ai_trader_decisions?limit=100 - the decision log (every skip too).
      if (path === '/ai_trader_decisions') {
        const ai = kernel.context().use<AiTraderService>('aiTrader')
        const limit = Math.max(1, Math.min(500, Number(q.get('limit') ?? 100)))
        return json(200, { ok: true, decisions: ai.listDecisions(limit) })
      }

      if (path === '/cointegration_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          return json(200, kernel.context().use<CointegrationScanService>('cointegrationScan').scan(tfv))
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Cointegration outcome stats (the honesty loop for the cointegration
      // scanner): every row that qualified became a pending claim, resolved
      // against the follower's actual price at a horizon set by the fitted
      // spread half-life - same real-edge check /leadlag_stats gives the
      // lead-lag scanner.
      if (path === '/cointegration_stats') {
        const tfq = q.get('tf')
        let tfFilter: Timeframe | undefined
        if (tfq !== null) {
          const v = tfStrict(tfq)
          if (v === null) return json(400, { ok: false, error: tfErr(tfq) })
          tfFilter = v
        }
        return json(200, { ok: true, ...kernel.context().use<CointegrationScanService>('cointegrationScan').stats(tfFilter), ts: Date.now() })
      }

      // Volatility Arb: panel-facing twin of the volatility-arb strategy -
      // close-to-close EWMA vol vs Parkinson range vol for this asset/tf.
      if (path === '/volarb') {
        try {
          const vAsset = String(q.get('asset') ?? market.activeAsset)
          const vTfv = tfStrict(q.get('tf'))
          if (vTfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const vWindow = q.get('window') !== null ? Number(q.get('window')) : VOLARB_DEFAULT_WINDOW
          const vCandles = market.getCandlesDeep(vAsset, vTfv, Math.max(300, vWindow + 50), true)
          const out = computeVolArb(vCandles, vWindow)
          return json(200, {
            ok: true,
            asset: vAsset,
            tf: vTfv,
            price: vCandles[vCandles.length - 1]?.close ?? null,
            result: out,
            ts: Date.now(),
          })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Volatility Arb scan: the full-universe twin of /volarb - every open
      // instrument's close-vs-range vol ratio, ranked by how extreme it is.
      if (path === '/volarb_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          return json(200, kernel.context().use<VolArbScanService>('volArbScan').scan(tfv))
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Vol-arb outcome stats (the honesty loop for the volatility-arb
      // scanner): every directional (fade/continue) row became a pending
      // claim, resolved against the asset's actual price a fixed number of
      // bars later - same real-edge check /leadlag_stats gives lead-lag.
      if (path === '/volarb_stats') {
        const tfq = q.get('tf')
        let tfFilter: Timeframe | undefined
        if (tfq !== null) {
          const v = tfStrict(tfq)
          if (v === null) return json(400, { ok: false, error: tfErr(tfq) })
          tfFilter = v
        }
        return json(200, { ok: true, ...kernel.context().use<VolArbScanService>('volArbScan').stats(tfFilter), ts: Date.now() })
      }

      // Triangulation Arbitrage scan: every closed FX triangle (A/B, B/C,
      // A/C) in the universe, synthetic-vs-actual cross-rate delta, ranked
      // by how unusual that basis is against its own recent history. See
      // analytics/triangulation.ts.
      if (path === '/triangulation_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const rows = scanTriangulation(market, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, qualifying: rows.filter((r) => r.qualifies).length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // ADX/DI + Pattern Bias scan: every open instrument's trend
      // strength/direction (ADX/+DI/-DI, analytics/indicators.ts) combined
      // with its recent candlestick pattern bias (analytics/patterns.ts)
      // into one agreement-gated composite. See analytics/adxpatternbias.ts.
      if (path === '/adx_pattern_bias_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const rows = scanAdxPatternBias(market, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, qualifying: rows.filter((r) => r.qualifies).length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // GET /adx_pattern_bias_stats -> the ADX/DI+Pattern honesty loop's
      // own resolved track record: lifetime hit rate, the learned leg
      // weights (trend push vs pattern bias), the learned qualify bar, the
      // learned HTF-veto penalty multiplier, and the learned confluence
      // boost - every one of these already silently shapes live scans and
      // auto-trader decisions (plugins/adxhonesty.ts); this is the first
      // API surface that shows what was actually learned.
      if (path === '/adx_pattern_bias_stats') {
        try {
          const svc = kernel.context().use<AdxHonestyService>('adxhonesty')
          return json(200, { ok: true, ...svc.stats() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // Shock + Pressure scan: every open instrument's ATR-normalized "shock
      // ratio" on the latest bar (analytics/indicators.ts's atr()) combined
      // with net buy/sell pressure built up over the prior few bars
      // (analytics/orderflow.ts's CLV-based delta) into one agreement-gated
      // composite. See analytics/shockpressure.ts.
      if (path === '/shock_pressure_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const rows = scanShockPressure(market, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, qualifying: rows.filter((r) => r.qualifies).length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Renko + Footprint scan (real market only - OTC has no real order
      // book): renko brick-trend read paired with the volume-footprint delta
      // read, agreement-gated. See analytics/renkofootprint.ts.
      if (path === '/renko_footprint_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const rows = scanRenkoFootprint(market, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, qualifying: rows.filter((r) => r.qualifies).length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Renko + OTC Footprint scan (OTC only): renko brick-trend read paired
      // with the micro-tick velocity footprint read (no order book exists on
      // OTC instruments - print timing stands in, see analytics/otcfootprint.ts),
      // agreement-gated. See analytics/renkofootprint.ts.
      if (path === '/renko_otc_footprint_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const fpSvc = kernel.context().use<OtcFootprintService>('otcFootprint')
          const rows = await scanRenkoOtcFootprint(market, fpSvc, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, qualifying: rows.filter((r) => r.qualifies).length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Volume + Footprint scan (real market only - see
      // analytics/volumefootprint.ts): relative-volume surge read paired with
      // the volume-footprint delta read, agreement-gated.
      if (path === '/volume_footprint_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const rows = scanVolumeFootprint(market, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, qualifying: rows.filter((r) => r.qualifies).length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Ticks + Volume scan (real market only - see analytics/tickvolume.ts):
      // tick-bar trend read paired with the relative-volume surge read,
      // agreement-gated.
      if (path === '/tick_volume_scan') {
        try {
          const tfv = tfStrict(q.get('tf'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
          const rows = scanTickVolume(market, tfv)
          return json(200, { ok: true, tf: tfv, scanned: rows.length, qualifying: rows.filter((r) => r.qualifies).length, rows, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      // Same-time-yesterday scanner: for every open instrument, what was the
      // market doing EXACTLY 24h ago - and in the window right after? Each
      // row carries the price at that moment, the forward window's net move /
      // range / run-up / drawdown, where price has gone since, the session
      // the market was in, window coverage (bars found vs expected, and how many
      // came from the store) so a thin or synthetic "yesterday" is visible
      // instead of silently mistaken for a remembered one, and the ECHO - the
      // lead-in window ending at the same wall-clock moment, yesterday vs
      // today, scored 0..100 for rhyme. profile=1 adds the SESSION PROFILE:
      // the same adjacent-day lead-in echo scored at every hour of the day,
      // aggregated per session per row ("does the script differ ASIA vs
      // LONDON vs NY?"). tf respects
      // the chart's timeframe (same rule as /signals); the cache is per
      // tf:window:days:profile - the T-24h target crawls, so 60s serves
      // rapid panel polls.
      if (path === '/yesterday') {
        const tfv = tfStrict(q.get('tf'))
        if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const winRaw = Number(q.get('window') ?? 60)
        const windowMin = Number.isFinite(winRaw) ? Math.max(5, Math.min(Math.round(winRaw), 240)) : 60
        const daysRaw = Number(q.get('days') ?? 1)
        const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(7, Math.round(daysRaw))) : 1
        const profile = q.get('profile') === '1'
        const plan = YesterdayService.plan(tfv, windowMin, days)
        if (!plan.ok) {
          return json(400, {
            ok: false,
            error: `tf "${tfv}" at ${days}d depth cannot reach ${days * 24}h + the replay window back within the ${plan.needed}-bar lookback limit (4000-bar archive depth) - coarsen the tf or shallow the depth`,
          })
        }
        return json(200, await kernel.context().use<YesterdayService>('yesterday').scan(tfv, windowMin, days, profile))
      }

      // Outcome stats for the chart signals: every qualifying read is
      // resolved at its own suggested expiry (CFD plans on first sampled
      // TP/SL touch within a 15-min horizon) - win rates per kind, per
      // engine and real-vs-OTC, so the panel shows what the charts
      // actually delivered, not just what they claim.
      if (path === '/signals_stats') {
        // optional tf filter - the panel passes the chart's timeframe so the
        // hit-rate view scores reads computed on THOSE candles; no tf = all
        // timeframes blended (research reads the whole loop)
        const tfq = q.get('tf')
        let tfFilter: Timeframe | undefined
        if (tfq !== null) {
          const v = tfStrict(tfq)
          if (v === null) return json(400, { ok: false, error: tfErr(tfq) })
          tfFilter = v
        }
        return json(200, { ok: true, ...kernel.context().use<ChartSignalsService>('chartSignals').stats(tfFilter), ts: Date.now() })
      }

      // Engine-edge research: "which chart engines actually carry an edge?"
      // merges BOTH feedback loops in one read -
      //   (1) the live honesty loop (64-c): every Signal-Panel read is
      //       resolved at its own expiry and attributed per engine, so the
      //       live column shows what the charts actually delivered;
      //   (2) the lab loop (64-d): every minable engine vote replayed as an
      //       ad-hoc EngineVoteSignal spec through the lab's own binary
      //       settlement engine (backtest()) over each selected asset's
      //       trailing candles, pooled per engine+direction and scored with
      //       a Wilson 95% interval against the payout breakeven.
      // Verdicts: edge (Wilson LB clears breakeven by +2pts on >= minN
      // trades) / watch (winRate above breakeven, LB not there yet) / thin
      // (n < minN) / coinflip / fade (Wilson UB BELOW breakeven - the engine
      // is confidently worse than a coin, so the INVERTED vote is a research
      // candidate). otcfootprint appears live-only: its tick buffer cannot
      // be rebuilt from OHLC history, so the lab loop can never mine it.
      if (path === '/engines_edge') {
        const tfv = tfStrict(q.get('tf'))
        if (tfv === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const win = Math.max(240, Math.min(Number(q.get('window') ?? 420) || 420, 600))
        const expBars = Math.max(1, Math.min(Number(q.get('expiryBars') ?? 1) || 1, 5))
        const payout = Math.max(0.5, Math.min(Number(q.get('payout') ?? 0.85) || 0.85, 0.98))
        const minN = Math.max(10, Math.min(Number(q.get('minN') ?? 30) || 30, 200))
        const breakeven = 100 / (1 + payout)

        // asset selection: requested tickers (capped 6) or active-first open set (3)
        const wanted = (q.get('assets') ?? '')
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
          .slice(0, 6)
        const open = searchInstruments('', 'all').filter((i) => i.open)
        const active = market.activeAsset
        let picks = wanted.map((t) => open.find((i) => i.ticker === t)).filter((i): i is (typeof open)[number] => !!i)
        if (!picks.length) {
          picks = [...open]
            .sort((a, b) => (a.ticker === active ? -1 : b.ticker === active ? 1 : 0))
            .slice(0, 3)
        }

        // (1) live honesty loop - per engine, per kind
        interface LiveEngineStat { votes: number; hits: number; winRate: number | null }
        interface LiveEngineRow { option?: LiveEngineStat; cfd?: LiveEngineStat }
        const liveStats = kernel.context().use<ChartSignalsService>('chartSignals').stats()
        const liveOf = new Map<string, LiveEngineRow>()
        for (const kind of ['option', 'cfd'] as const) {
          for (const e of liveStats[kind].engines) {
            const row = liveOf.get(e.engine) ?? {}
            row[kind] = { votes: e.votes, hits: e.hits, winRate: e.winRate }
            liveOf.set(e.engine, row)
          }
        }

        // (2) lab loop - engine votes through the lab's settlement engine
        interface HistRow { asset: string; n: number; wins: number; winRate: number; netPnl: number; pf: number }
        interface DirAgg { n: number; wins: number; rows: HistRow[] }
        const hist = new Map<ChartEngineId, { call: DirAgg; put: DirAgg }>()
        for (const engine of MINABLE_ENGINES) {
          hist.set(engine, { call: { n: 0, wins: 0, rows: [] }, put: { n: 0, wins: 0, rows: [] } })
        }
        for (const info of picks) {
          let candles: Candle[] = []
          try {
            candles = market.getCandlesDeep(info.ticker, tfv, win, true)
          } catch {
            continue
          }
          if (candles.length < 80) continue // thin history - no honest walk
          for (const engine of MINABLE_ENGINES) {
            for (const dir of ['call', 'put'] as const) {
              const spec: CustomSpec = {
                name: `research:${engine}:${dir}`,
                signals: [{ kind: 'engine', engine, dir, weight: 1 }],
                minScore: 0,
                minVotes: 1,
                horizon: expBars,
              }
              try {
                const r = backtest(candles, info.ticker, tfv, {
                  strategy: 'custom:research-engine-vote',
                  customSpec: spec,
                  mode: 'binary',
                  payout,
                  expiryBars: expBars,
                  amount: 10,
                  warmupBars: 60, // engines self-gate at their own 40-candle floor
                })
                const m = r.metrics
                if (m.totalTrades > 0) {
                  const agg = hist.get(engine)![dir]
                  agg.n += m.totalTrades
                  agg.wins += m.wins
                  agg.rows.push({
                    asset: info.ticker,
                    n: m.totalTrades,
                    wins: m.wins,
                    winRate: Math.round(m.winRate * 10) / 10,
                    netPnl: Math.round(m.netPnl * 100) / 100,
                    pf: Math.round(m.profitFactor * 100) / 100,
                  })
                }
              } catch {
                /* one engine failing never blanks the report */
              }
            }
          }
        }

        interface DirOut {
          dir: 'call' | 'put'
          n: number
          wins: number
          winRate: number | null
          edgeLB: number | null
          assets: HistRow[]
        }
        interface EngineOut {
          engine: ChartEngineId | string
          label: string
          verdict: string
          n: number
          winRate: number | null
          wilsonLB: number | null
          wilsonUB: number | null
          edgeLB: number | null
          live: LiveEngineRow
          byDir: DirOut[]
        }
        const enginesOut: EngineOut[] = [...hist.entries()].map(([engine, agg]) => {
          const decided = agg.call.n + agg.put.n
          const wins = agg.call.wins + agg.put.wins
          const [lb, ub] = wilsonPct(wins, decided)
          const byDir: DirOut[] = (['call', 'put'] as const).map((d) => {
            const a = agg[d]
            const [dlb] = wilsonPct(a.wins, a.n)
            return {
              dir: d,
              n: a.n,
              wins: a.wins,
              winRate: a.n ? Math.round((a.wins / a.n) * 1000) / 10 : null,
              edgeLB: a.n ? Math.round((dlb - breakeven) * 10) / 10 : null,
              assets: [...a.rows].sort((x, y) => y.n - x.n).slice(0, 3),
            }
          })
          let verdict: string
          if (!decided) verdict = 'no-data'
          else if (decided < minN) verdict = 'thin'
          else if (lb >= breakeven + 2) verdict = 'edge'
          else if (ub <= breakeven - 2) verdict = 'fade'
          else if (wins / decided > breakeven / 100) verdict = 'watch'
          else verdict = 'coinflip'
          return {
            engine,
            label: ENGINE_LABEL[engine],
            verdict,
            n: decided,
            winRate: decided ? Math.round((wins / decided) * 1000) / 10 : null,
            wilsonLB: decided ? Math.round(lb * 10) / 10 : null,
            wilsonUB: decided ? Math.round(ub * 10) / 10 : null,
            edgeLB: decided ? Math.round((lb - breakeven) * 10) / 10 : null,
            live: liveOf.get(engine) ?? {},
            byDir,
          }
        })
        // live loop knows the OTC velocity footprint even though OHLC
        // history can never mine it - surface it as a live-only row
        for (const [engine, lv] of liveOf) {
          if (hist.has(engine as ChartEngineId)) continue
          enginesOut.push({
            engine,
            label: ENGINE_LABEL[engine as ChartEngineId] ?? engine,
            verdict: 'live-only',
            n: 0,
            winRate: null,
            wilsonLB: null,
            wilsonUB: null,
            edgeLB: null,
            live: lv,
            byDir: [],
          })
        }
        enginesOut.sort((a, b) => (b.edgeLB ?? -99) - (a.edgeLB ?? -99))

        // deployed knowledge: learned engine specs already in the lab store
        const labSpecs = kernel
          .context()
          .use<StrategyLabService>('lab')
          .list()
          .filter((row) => row.spec?.signals?.some((s) => s.kind === 'engine'))
          .map((row) => ({
            id: row.id,
            name: row.spec.name,
            asset: row.asset,
            tf: row.tf,
            trades: row.stats?.backtest?.trades ?? 0,
            winRate: row.stats?.backtest ? Math.round(row.stats.backtest.winRate * 10) / 10 : null,
            ciLow: row.stats?.backtest ? Math.round(row.stats.backtest.winRateCiLow * 10) / 10 : null,
            decayed: row.stats?.decayed ?? false,
          }))
          .sort((a, b) => b.trades - a.trades)
          .slice(0, 8)

        return json(200, {
          ok: true,
          tf: tfv,
          window: win,
          expiryBars: expBars,
          payout,
          breakevenWinRate: Math.round(breakeven * 100) / 100,
          minN,
          assets: picks.map((p) => p.ticker),
          engines: enginesOut,
          liveKinds: {
            option: {
              resolved: liveStats.option.resolved,
              wins: liveStats.option.wins,
              losses: liveStats.option.losses,
              winRate: liveStats.option.winRate,
              pending: liveStats.option.pending,
            },
            cfd: {
              resolved: liveStats.cfd.resolved,
              wins: liveStats.cfd.wins,
              losses: liveStats.cfd.losses,
              winRate: liveStats.cfd.winRate,
              timeouts: liveStats.cfd.timeouts,
              pending: liveStats.cfd.pending,
            },
          },
          labSpecs,
          note:
            'verdicts: edge = Wilson LB clears the payout breakeven by +2pts on >= minN trades; watch = winRate above breakeven, LB unproven; thin = n < minN; coinflip; fade = Wilson UB BELOW breakeven (inversion candidate). history = engine votes replayed through the lab binary settlement engine over trailing candles per engine x direction; live = the Signal Panel honesty loop',
          ts: Date.now(),
        })
      }

      if (path === '/strategies')
        return json(200, {
          ok: true,
          strategies: [
            ...analytics.listStrategies(),
            // AI-learned specs from the Strategy Lab are first-class strategies
            ...kernel.context().use<StrategyLabService>('lab').list().map((r) => ({
              id: r.id,
              name: `${r.spec.name} (Lab)`,
              description: `${r.spec.description ?? 'AI-learned strategy'} [${r.asset} ${r.tf}]` +
                (r.stats?.backtest ? ` backtest ${r.stats.backtest.trades}t @ ${r.stats.backtest.winRate.toFixed(1)}%` : ''),
              params: [],
              defaults: {},
            })),
            // Saved Meta-Strategy combos (meta:<slug>). Most condition
            // sources read another plugin's LIVE-only scan cache/tick
            // buffer (no historical record), so a bot using one of THOSE
            // still always needs force:true to arm. A spec built only from
            // pure-candle sources (renko, technical, reversal,
            // pointFigure/rangeBars/candle/bar/heikinAshi/line/area/
            // baseline/volumeBars/tpo/ivHv/volumeProfile/deltaProfile/
            // lineBreak/kagi/swing) IS backtestable now - analytics.ts's
            // runBacktest() delegates meta: ids to MetaStrategyService.
            // backtestMeta(), which honestly replays those sources over
            // archived candles and rejects (naming the exact source) any
            // spec that mixes in a live-only one.
            ...kernel.context().use<MetaStrategyService>('metaStrategy').list().map((s) => ({
              id: s.id,
              name: `${s.name} (Meta-Strategy)`,
              description: `panel-combinator strategy - backtestable here IF built only from pure-candle sources (renko/technical/reversal/pointFigure/rangeBars/candle/bar/heikinAshi/line/area/baseline/volumeBars/tpo/ivHv/volumeProfile/deltaProfile/lineBreak/kagi/swing); a spec using any other source (footprint/tempo/screener/smc/etc.) stays live-only and a bot using it needs force:true to arm`,
              params: kernel.context().use<MetaStrategyService>('metaStrategy').inputParams(s.id),
              defaults: Object.fromEntries(kernel.context().use<MetaStrategyService>('metaStrategy').inputParams(s.id).map((p) => [p.key, p.default])),
            })),
          ],
        })

      // GET /strategy_builtin_source?id=<strategyId> - the built-in
      // Strategy Lab catalog's own "view as code" - returns the exact
      // object-literal text for one STRATEGIES entry out of builtin.ts
      // (src/strategies/sourceedit.ts does the brace-matched extraction).
      if (path === '/strategy_builtin_source') {
        const res = readBuiltinStrategySource(String(q.get('id') ?? ''))
        return res.ok ? json(200, { ok: true, source: res.source }) : json(404, res)
      }

      // GET /meta_source_code?id=<MetaTraderSource> - "we should be able to
      // edit and save the builtin meta strategies" per direct instruction:
      // the Meta Trader panel's own built-in signal sources (oracle/accute/
      // smc/renko-smc/renko-smc-majority/meta-strategy and every smc-<KIND>
      // variant) are real pickXxx() methods on MetaTraderService, not a
      // saved spec - view/edit/save-as-code for them, same safety story as
      // /strategy_builtin_source (metasourceedit.ts does the actual work).
      if (path === '/meta_source_code') {
        const res = readBuiltinMetaSourceCode(String(q.get('id') ?? ''))
        return res.ok ? json(200, { ok: true, source: res.source, method: res.method }) : json(404, res)
      }

      if (path === '/lab_list') {
        return json(200, { ok: true, strategies: kernel.context().use<StrategyLabService>('lab').list() })
      }

      // ---------- Next-Candle Oracle ----------
      // GET /next_candle?asset=X&tf=1m -> fused multi-model prediction for the
      // next candle + tracked for the honesty loop. GET /next_candle_stats ->
      // the oracle's own resolved track record (hit rate + Brier per asset:tf).
      if (path === '/next_candle') {
        try {
          const svc = kernel.context().use<NextCandleService>('nextcandle')
          const ncAsset = String(q.get('asset') ?? market.activeAsset)
          const ncTf = tf(String(q.get('tf') ?? '1m') as string)
          const pred = svc.predict(ncAsset, ncTf)
          if (!pred) return json(200, { ok: false, error: `not enough closed history on ${ncAsset} ${ncTf} for the oracle (needs 320+ bars)` })
          return json(200, { ok: true, prediction: pred })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/next_candle_stats') {
        try {
          const svc = kernel.context().use<NextCandleService>('nextcandle')
          return json(200, { ok: true, ...svc.stats() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /next_global?tf=1m&limit=30&category=all&refresh=1
      // -> the Next Global board: one fused next-candle read per instrument
      // (open universe, category-filterable), rows sorted by tradability
      // (confidence x distance from coin-flip). Rows are TTL-cached per
      // pair and every read is tracked by the oracle's honesty loop, so
      // the board and the per-asset oracle panel share one calibration
      // record.
      if (path === '/next_global') {
        try {
          const svc = kernel.context().use<NextCandleService>('nextcandle')
          const gTf = tf(String(q.get('tf') ?? '1m') as string)
          const out = svc.globalScan(gTf, {
            limit: Number(q.get('limit') ?? 30),
            category: q.get('category') ?? 'all',
            refresh: q.get('refresh') === '1',
          })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /dom_global?tf=1m&limit=300&category=all&refresh=1
      // -> Global Dom: the WHOLE open universe (not a slice of it - see
      // domGlobalScan()'s own doc comment for the truncation bug this
      // fixed) filtered to pairs in genuine buy/sell "full control" right
      // now (analytics/orderflow.ts computeControlRead). Shares /next_
      // global's TTL-cached rows (same scanRowFor cache, same honesty-
      // tracked predict() underneath), so this board costs nothing extra
      // to poll alongside Next Global/Accute/Tempo - it's a filter on rows
      // that are already being kept warm, not a second scan. `limit` is a
      // safety ceiling only, defaulted well above the current catalog
      // size - omit it rather than passing something below universe size.
      if (path === '/dom_global') {
        try {
          const svc = kernel.context().use<NextCandleService>('nextcandle')
          const gTf = tf(String(q.get('tf') ?? '1m') as string)
          const out = svc.domGlobalScan(gTf, {
            limit: q.get('limit') ? Number(q.get('limit')) : undefined,
            category: q.get('category') ?? 'all',
            refresh: q.get('refresh') === '1',
          })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /tempo_scan?tf=1m&limit=30
      // -> the Tempo board: the patience engine lifted to the whole
      // universe. One row per open instrument: the shared 10-bar window
      // clock, the pair's per-bar conviction trace of the CURRENT window,
      // the patience bar it must clear, and the decision (fire / wait /
      // skip / done). Pure evaluation - scanning never spends a window
      // license; only the auto-trader's 'tempo' source claims shots via
      // the service's claim(). Fusion reads come from /next_global's
      // engine, so both boards share one TTL cache and one honesty ledger.
      if (path === '/tempo_scan') {
        try {
          const svc = kernel.context().use<TempoService>('tempo')
          const gTf = tf(String(q.get('tf') ?? '1m') as string)
          const out = svc.scan(gTf, { limit: Number(q.get('limit') ?? 30) })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // GET /tempo_stats -> lifetime shot ledger (resolved 1-bar shots)
      if (path === '/tempo_stats') {
        try {
          const svc = kernel.context().use<TempoService>('tempo')
          return json(200, { ok: true, ...svc.stats() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- Accute (multi-model prediction fusion) ----------
      // GET /accute?asset=X&tf=1m -> weighted fusion of ADX/DI+Pattern,
      // Tempo, the Next-Candle Oracle, the support/resistance zone and
      // Renko (analytics/accute.ts's combineAccute()) for one pair -
      // pUp/confidence/direction, same shape the Oracle itself returns,
      // not a unanimous-agreement gate. GET /accute_scan -> the same read
      // lifted to the whole universe. GET /accute_stats -> the resolved
      // honesty ledger for signals that cleared the self-adaptive
      // confidence floor.
      if (path === '/accute') {
        try {
          const svc = kernel.context().use<AccuteService>('accute')
          const acAsset = String(q.get('asset') ?? market.activeAsset)
          const acTf = tf(String(q.get('tf') ?? '1m') as string)
          const row = svc.signal(acAsset, acTf, { minOracleConfidence: q.get('minConfidence') ? Number(q.get('minConfidence')) : undefined })
          return json(200, { ok: true, signal: row })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/accute_scan') {
        try {
          const svc = kernel.context().use<AccuteService>('accute')
          const gTf = tf(String(q.get('tf') ?? '1m') as string)
          const out = svc.globalScan(gTf, { limit: Number(q.get('limit') ?? 40), refresh: q.get('refresh') === '1' })
          return json(200, { ok: true, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/accute_stats') {
        try {
          const svc = kernel.context().use<AccuteService>('accute')
          return json(200, { ok: true, ...svc.stats() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/lab_get') {
        const row = kernel.context().use<StrategyLabService>('lab').get(q.get('id') ?? '')
        return row ? json(200, { ok: true, strategy: row }) : json(404, { ok: false, error: 'lab strategy not found' })
      }

      // ---------- discovery: screener + alert rules ----------

      // ranked opportunity feed across the whole scanned universe
      if (path === '/screener') {
        const scr = kernel.context().use<ScreenerService>('screener')
        const direction = (q.get('direction') ?? 'all') as 'all' | 'call' | 'put'
        const out = scr.top({
          tf: q.get('tf') ? tf(q.get('tf')) : undefined,
          category: q.get('category') ?? 'all',
          direction: ['all', 'call', 'put'].includes(direction) ? direction : 'all',
          minScore: Number(q.get('minScore') ?? 0),
          q: q.get('q') ?? undefined,
          limit: Math.min(Number(q.get('limit') ?? 40), 200),
        })
        return json(200, { ok: true, tf: q.get('tf') ?? 'all', ...out })
      }

      if (path === '/screener_status') {
        const scr = kernel.context().use<ScreenerService>('screener')
        return json(200, { ok: true, status: scr.status(), config: scr.config })
      }

      // same feed, but scored with the full 14-factor confluence engine
      // (confluenceSignalOnly/full Kalman fit) instead of the screener's
      // cheaper ouState approximation - see screener2.ts
      if (path === '/screener2') {
        const scr = kernel.context().use<Screener2Service>('screener2')
        const direction = (q.get('direction') ?? 'all') as 'all' | 'call' | 'put'
        const out = scr.top({
          tf: q.get('tf') ? tf(q.get('tf')) : undefined,
          category: q.get('category') ?? 'all',
          direction: ['all', 'call', 'put'].includes(direction) ? direction : 'all',
          minScore: Number(q.get('minScore') ?? 0),
          q: q.get('q') ?? undefined,
          freshOnly: q.get('fresh') === '1',
          limit: Math.min(Number(q.get('limit') ?? 40), 200),
        })
        return json(200, { ok: true, tf: q.get('tf') ?? 'all', ...out })
      }

      if (path === '/screener2_status') {
        const scr = kernel.context().use<Screener2Service>('screener2')
        return json(200, { ok: true, status: scr.status(), config: scr.config })
      }

      if (path === '/alert_metrics') {
        return json(200, { ok: true, metrics: ALERT_METRICS })
      }

      if (path === '/alert_rules') {
        const rules = kernel.context().use<AlertRulesService>('alertrules')
        return json(200, { ok: true, rules: rules.listRules() })
      }

      // ---------- sentinel: risk governance ----------

      if (path === '/sentinel') {
        const sen = kernel.context().use<SentinelService>('sentinel')
        return json(200, { ok: true, ...sen.status() })
      }

      if (path === '/risk_events') {
        const store = kernel.context().use<{ listRiskEvents: (l?: number) => { ts: number; kind: string; message: string }[] }>('storeRaw')
        return json(200, { ok: true, events: store.listRiskEvents(60) })
      }

      // ---------- watchdog: strategy health ----------

      if (path === '/watchdog') {
        const wd = kernel.context().use<WatchdogService>('watchdog')
        return json(200, { ok: true, ...wd.status() })
      }

      // ---------- adaptive confidence gate ----------

      if (path === '/adaptive') {
        const ad = kernel.context().use<AdaptiveService>('adaptive')
        return json(200, { ok: true, ...ad.status() })
      }

      // Preview a bucket's realized record without placing anything - lets
      // the Autopilot panel show "this bot's setup is proven/unproven/failing"
      // before the operator even arms it.
      if (path === '/adaptive_bucket') {
        const ad = kernel.context().use<AdaptiveService>('adaptive')
        const asset = q.get('asset') ?? market.activeAsset
        const timeframe = String(q.get('tf') ?? '1m')
        const strategy = String(q.get('strategy') ?? 'confluence-core')
        const side = String(q.get('side') ?? 'call')
        const score = Number(q.get('score') ?? 60)
        const regime = q.get('regime') ?? undefined
        return json(200, { ok: true, verdict: ad.check(asset, timeframe, strategy, side, score, regime ?? undefined) })
      }

      // ---------- archive: deep history ----------

      // progress of the 1m history download (POST /history_fill)
      if (path === '/history_fill') return json(200, { ok: true, ...market.historyStatus() })

      if (path === '/archive') {
        const store = kernel.context().use<{ archiveStats: () => unknown; archiveStatsForAsset: (asset: string) => unknown }>('storeRaw')
        const asset = q.get('asset')
        // archiveStats() is four FULL scans of the ~1 GB candle table (COUNT(*), COUNT(DISTINCT asset||tf), two GROUP BYs) run synchronously on the event loop:
        // ~3 s per call, and the Data tab calls this route on every pair switch, so a few clicks froze the kernel until its healthcheck failed.
        // The tab only reads assetStats (cheap: primary-key range for one asset), so the global block is now opt-in (?global=1) and cached for 10 min.
        const g = globalThis as { __archiveStatsCache?: { at: number; v: unknown } }
        let globalStats: unknown
        if (q.get('global') === '1') {
          if (!g.__archiveStatsCache || Date.now() - g.__archiveStatsCache.at > 600_000) g.__archiveStatsCache = { at: Date.now(), v: store.archiveStats() }
          globalStats = g.__archiveStatsCache.v
        }
        return json(200, {
          ok: true,
          ...(globalStats !== undefined ? { stats: globalStats } : {}),
          // targeted per-asset breakdown - the global `stats.top` above only
          // lists the busiest 12 asset|tf keys, so a thin instrument can be
          // entirely absent from it despite having real archived bars at
          // some timeframe. Pass ?asset= to actually answer "does asset X
          // have data at tf Y" instead of guessing from the top-12 list.
          ...(asset ? { assetStats: store.archiveStatsForAsset(asset.toUpperCase()) } : {}),
        })
      }


      // GET /archive_candles?asset=&tf=&limit= - ONLY bars the archive actually stored (oldest first, up to 40000), straight from the
      // sqlite table. Unlike /candles?deep=1 it never adds the synthetic gap-fill / prehistory the in-memory series is padded with, so
      // it is the route to export research data from. Whether an archived bar came from the broker or from a simulated-feed period is
      // not recorded, so a pair that was ever watched while the kernel ran in sim mode can still contain simulated bars.
      if (path === '/archive_candles') {
        const store = kernel.context().use<{ getCandlesArchive: (asset: string, tf: string, limit: number) => { time: number; open: number; high: number; low: number; close: number; volume: number }[] }>('storeRaw')
        const asset = String(q.get('asset') ?? '').trim()
        const t = tfStrict(q.get('tf'))
        if (!asset) return json(400, { ok: false, error: 'asset is required' })
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const limit = Math.max(1, Math.min(Number(q.get('limit') ?? 4000) || 4000, 40000))
        const candles = store
          .getCandlesArchive(asset, t, limit)
          .filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v)))
        return json(200, { ok: true, asset, tf: t, source: 'archive', candles })
      }

      // GET /ai_status - is an LLM provider configured (same config as Copilot)? ai.* in MSL needs one.
      if (path === '/ai_status') {
        let providers: unknown = null
        try { providers = llmProviderStatus() } catch { providers = null }
        return json(200, { ok: true, wired: mslAiAvailable(), providers })
      }

      if (path === '/signal') {
        const t = tfStrict(q.get('tf'))
        if (t === null) return json(400, { ok: false, error: tfErr(q.get('tf')) })
        const asset = q.get('asset') ?? market.activeAsset
        const a = analytics.analyze(asset, t)
        return json(200, { ok: true, signal: a.signal })
      }

      if (path === '/positions') {
        const status = q.get('status') as 'open' | 'closed' | undefined
        return json(200, { ok: true, positions: store_list(status) })
      }

      if (path === '/account') {
        return json(200, { ok: true, account: exec.account(), risk: exec.risk, liveReady: exec.liveReady })
      }

      if (path === '/history') {
        const store = kernel.context().use<{ listPositions: (s?: 'open' | 'closed', l?: number) => unknown[] }>('storeRaw')
        const limit = Math.min(Number(q.get('limit') ?? 100), 500)
        return json(200, { ok: true, positions: store.listPositions('closed', limit) })
      }

      if (path === '/alerts') {
        const store = kernel.context().use<{ listAlerts: (l?: number) => unknown[] }>('storeRaw')
        return json(200, { ok: true, alerts: store.listAlerts(60) })
      }

      if (path === '/stats') {
        const store = kernel.context().use<{ stats: () => unknown }>('storeRaw')
        return json(200, { ok: true, stats: store.stats() })
      }

      if (path === '/chat') {
        const store = kernel.context().use<{ listChat: (s: string, l?: number) => unknown[] }>('storeRaw')
        const session = q.get('session') ?? 'default'
        return json(200, { ok: true, messages: store.listChat(session, 60).reverse() })
      }

      if (path === '/notes') {
        const store = kernel.context().use<{ listNotes: (q: string, l?: number) => unknown[] }>('storeRaw')
        const notes = store.listNotes(q.get('q') ?? '', Number(q.get('limit') ?? 30))
        return json(200, { ok: true, count: notes.length, notes })
      }

      if (path === '/memory_gate') {
        const mg = kernel.context().use<{ status: () => unknown }>('memoryGate')
        return json(200, { ok: true, ...(mg.status() as Record<string, unknown>) })
      }

      // ---------- autopilot fleet ----------

      if (path === '/bots') {
        const bots = kernel.context().use<AutopilotService>('autopilot')
        return json(200, {
          ok: true,
          bots: bots.listBots(),
          running: bots.runningCount(),
        })
      }

      // Compounding stake schedule (pure math, no state): pot_0 = base, each
      // win multiplies the pot by (1 + rollPct*payout), stake_n = rollPct% of
      // pot_n. PAYOUT IS CAPPED AT 70% no matter what the broker pays - the
      // engine folds in at most payoutCap of the stake, the excess is skimmed.
      // Periods bound the cycle (the Nth win completes it); a de-risk phase
      // (deriskAfter/deriskPct) wagers only a fraction of the pot afterwards.
      if (path === '/compound_plan') {
        const PAYOUT_CAP = 0.7
        const base = Math.max(1, Number(q.get('base') ?? 1) || 1)
        const rawPayout = Math.min(1, Math.max(0.01, Number(q.get('payout') ?? PAYOUT_CAP) || PAYOUT_CAP))
        const payout = Math.min(rawPayout, PAYOUT_CAP) // hard cap: compounding never assumes > 70%
        const rollPct = Math.min(100, Math.max(1, Number(q.get('rollPct') ?? 100) || 100))
        const steps = Math.min(30, Math.max(1, Math.round(Number(q.get('steps') ?? 10) || 10)))
        const maxStake = Number(q.get('maxStake') ?? 0) || undefined
        const periods = Math.min(100, Math.max(0, Math.round(Number(q.get('periods') ?? 0) || 0))) || undefined
        const deriskAfter = Math.min(99, Math.max(0, Math.round(Number(q.get('deriskAfter') ?? 0) || 0))) || undefined
        const deriskPctRaw = Number(q.get('deriskPct') ?? 0) || 0
        const deriskPct = deriskPctRaw > 0 ? Math.min(100, Math.max(1, deriskPctRaw)) : undefined
        const onComplete = q.get('onComplete') === 'reseed' ? 'reseed' : 'halt'
        const schedule: { n: number; pot: number; stake: number; phase: string; lossAt: number }[] = []
        let pot = base
        let hitCapAt: number | undefined
        let cycleProfit: number | undefined
        for (let n = 0; n < steps; n++) {
          const derisk = deriskAfter !== undefined && deriskPct !== undefined && n >= deriskAfter
          const pct = derisk ? deriskPct! : rollPct
          const stake = Math.min(maxStake ?? Infinity, (pot * pct) / 100)
          if (maxStake && stake >= maxStake && hitCapAt === undefined) hitCapAt = n
          schedule.push({ n, pot: Math.round(pot * 100) / 100, stake: Math.round(stake * 100) / 100, phase: derisk ? 'derisk' : 'compound', lossAt: 0 })
          if (periods && n + 1 >= periods) {
            // the (n+1)th win completes the cycle - fold it and stop the ladder
            pot += stake * payout
            cycleProfit = Math.round((pot - base) * 100) / 100
            break
          }
          pot += stake * payout
        }
        // lossAt: cumulative capital burned if the cycle dies at step n
        // (every stake 0..n was lost along the way)
        let cum = 0
        for (const s of schedule) {
          cum += s.stake
          s.lossAt = Math.round(cum * 100) / 100
        }
        return json(200, {
          ok: true,
          base,
          payout,
          rawPayout,
          payoutCap: PAYOUT_CAP,
          capped: rawPayout > PAYOUT_CAP,
          rollPct,
          steps: schedule.length,
          periods,
          deriskAfter,
          deriskPct,
          onComplete,
          growth: Math.round((1 + (rollPct * payout) / 100) * 10000) / 10000,
          schedule,
          hitCapAt,
          cycleProfit,
          stopOnLoss: true,
        })
      }

      if (path === '/journal') {
        const store = kernel.context().use<{ journal: (p?: string, l?: number) => unknown[]; stats: () => unknown; listPositions: (s: 'open' | 'closed', l?: number) => { note?: string }[] }>('storeRaw')
        const scope = q.get('scope') ?? 'all' // all | bots | auto | meta | omni | manual
        const recentLimit = Math.max(10, Math.min(500, Math.round(Number(q.get('limit')) || 40)))
        const originOf = (note?: string): string => (note ?? '').startsWith('bot:') ? 'autopilot' : (note ?? '').startsWith('auto:') ? 'auto-trader' : (note ?? '').startsWith('meta:trader') ? 'meta-trader' : (note ?? '').startsWith('omni:trader') ? 'omni-trader' : 'manual'
        let trades: {
          tsOpen: number
          tsClose?: number
          asset: string
          side: string
          kind: string
          strategy?: string
          amount: number
          pnl?: number
          status: string
          note?: string
        }[]
        if (scope === 'bots') trades = store.journal('bot:', 500) as typeof trades
        else if (scope === 'auto') trades = store.journal('auto:', 500) as typeof trades
        else if (scope === 'meta') trades = store.journal('meta:trader', 500) as typeof trades
        else if (scope === 'omni') trades = store.journal('omni:trader', 500) as typeof trades
        else if (scope === 'manual')
          trades = (store.journal(undefined, 800) as typeof trades).filter(
            (t) => originOf(t.note) === 'manual'
          )
        else trades = store.journal(undefined, 500) as typeof trades
        const closed = trades.filter((t) => t.status === 'won' || t.status === 'lost')
        const wins = closed.filter((t) => t.status === 'won')
        const losses = closed.filter((t) => t.status === 'lost')
        const pnls = closed.map((t) => t.pnl ?? 0)
        const netPnl = pnls.reduce((a, b) => a + b, 0)
        const grossWin = pnls.filter((p) => p > 0).reduce((a, b) => a + b, 0)
        const grossLoss = Math.abs(pnls.filter((p) => p < 0).reduce((a, b) => a + b, 0))
        const group = (keyOf: (t: (typeof closed)[number]) => string) => {
          const map = new Map<string, { trades: number; wins: number; pnl: number }>()
          for (const t of closed) {
            const k = keyOf(t) || 'unassigned'
            const g = map.get(k) ?? { trades: 0, wins: 0, pnl: 0 }
            g.trades += 1
            if (t.status === 'won') g.wins += 1
            g.pnl += t.pnl ?? 0
            map.set(k, g)
          }
          return [...map.entries()]
            .map(([key, g]) => ({ key, ...g, winRate: g.trades ? g.wins / g.trades : 0 }))
            .sort((a, b) => b.pnl - a.pnl)
        }
        // chronological equity curve
        let eq = 0
        const curve = closed
          .slice()
          .reverse()
          .map((t) => {
            eq += t.pnl ?? 0
            return { ts: t.tsClose ?? t.tsOpen, equity: Math.round(eq * 100) / 100 }
          })
        return json(200, {
          ok: true,
          scope,
          overall: {
            trades: closed.length,
            wins: wins.length,
            losses: losses.length,
            winRate: closed.length ? wins.length / closed.length : 0,
            netPnl: Math.round(netPnl * 100) / 100,
            profitFactor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : grossWin > 0 ? 99 : 0,
            bestTrade: pnls.length ? Math.round(Math.max(...pnls) * 100) / 100 : 0,
            worstTrade: pnls.length ? Math.round(Math.min(...pnls) * 100) / 100 : 0,
            avgWin: wins.length ? Math.round((grossWin / wins.length) * 100) / 100 : 0,
            avgLoss: losses.length ? Math.round((grossLoss / losses.length) * 100) / 100 : 0,
          },
          curve,
          byStrategy: group((t) => t.strategy ?? ''),
          byOrigin: group((t) => originOf(t.note)),
          byAsset: group((t) => t.asset),
          byKind: group((t) => t.kind),
          bySide: group((t) => t.side),
          recent: trades.slice(-recentLimit).reverse(),
          // trades of this scope that have not settled yet (newest first)
          open: (() => {
            try {
              return store
                .listPositions('open', 500)
                .filter((p) => scope === 'all' || (scope === 'bots' ? originOf(p.note) === 'autopilot' : scope === 'auto' ? originOf(p.note) === 'auto-trader' : scope === 'meta' ? originOf(p.note) === 'meta-trader' : scope === 'omni' ? originOf(p.note) === 'omni-trader' : originOf(p.note) === 'manual'))
                .slice(0, 100)
            } catch {
              return []
            }
          })(),
        })
      }

      if (path === '/calibration') {
        const store = kernel.context().use<CalibrationStoreSlice>('storeRaw')
        const report = buildCalibrationReport(store, {
          asset: q.get('asset') ?? undefined,
          strategyId: q.get('strategy') ?? undefined,
          limit: q.get('limit') ? Number(q.get('limit')) : undefined,
        })
        return json(200, { ok: true, ...report })
      }

      // research gate status: one (asset, tf, strategy) verdict, or every
      // saved verdict when no query params are given (powers the
      // Autopilot panel's per-instrument gate badges).
      if (path === '/validation') {
        const store = kernel.context().use<{
          latestValidation: (asset: string, tf: string, strategyId: string) => unknown
          listLatestValidations: () => unknown[]
        }>('storeRaw')
        const asset = q.get('asset')
        const tfParam = q.get('tf')
        const strategyId = q.get('strategy')
        if (asset && tfParam && strategyId) {
          const v = store.latestValidation(asset, tfParam, strategyId)
          return json(200, { ok: true, validation: v })
        }
        return json(200, { ok: true, validations: store.listLatestValidations() })
      }

      if (path === '/research_gate') {
        const bots = kernel.context().use<AutopilotService>('autopilot')
        return json(200, { ok: true, enabled: bots.getResearchGateEnabled() })
      }
    }

    if (req.method === 'POST') {
      // ---------- Binance: replay tester, lead/lag report, recorder switch (POST) ----------
      // replay many strategies over the recorded Binance data and rank them (honest verdicts: see analytics/binancereplay.ts)
      if (path === '/binance/replay' && req.method === 'POST') {
        const f = getBinanceFeed()
        if (!f) return json(400, { ok: false, error: 'binance feed is not running' })
        const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
        const out = await runBoard(f, (id) => meta.get(id)?.script, {
          pair: typeof body?.pair === 'string' ? body.pair : undefined,
          tf: typeof body?.tf === 'string' ? body.tf : undefined,
          expiry: Array.isArray(body?.expiry) ? body.expiry.map(Number).filter(Number.isFinite) : undefined,
          payout: body?.payout !== undefined ? Number(body.payout) : undefined,
          ids: Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === 'string') : undefined,
          script: typeof body?.script === 'string' ? body.script : undefined,
          from: typeof body?.from === 'string' ? body.from : undefined,
          to: typeof body?.to === 'string' ? body.to : undefined,
          modeOverride: body?.modeOverride === 'volume' || body?.modeOverride === 'binance' ? body.modeOverride : undefined,
          variants: body?.variants === false ? false : true,
        })
        return json(out.ok ? 200 : 400, out)
      }
      // offline lead/lag + gap-edge analysis over the recorded tick files (data/binance/ticks-*.jsonl)
      if (path === '/binance/lead_report' && req.method === 'POST') {
        const f = getBinanceFeed()
        if (!f) return json(400, { ok: false, error: 'binance feed is not running' })
        const num = (x: unknown) => (x !== undefined && Number.isFinite(Number(x)) ? Number(x) : undefined)
        const arr = (x: unknown) => (Array.isArray(x) ? x.map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 8) : undefined)
        const out = leadReport(f.recordedDir(), {
          pair: typeof body?.pair === 'string' ? body.pair : undefined,
          from: typeof body?.from === 'string' ? body.from : undefined,
          to: typeof body?.to === 'string' ? body.to : undefined,
          delayMs: num(body?.delayMs), payout: num(body?.payout), thresholdsBps: arr(body?.thresholdsBps), horizonsSec: arr(body?.horizonsSec),
        })
        return json(out.ok ? 200 : 400, out)
      }
      if (path === '/binance/recorder' && req.method === 'POST') {
        const f = getBinanceFeed()
        if (!f) return json(400, { ok: false, error: 'binance feed is not running' })
        f.setRecorder(body?.on !== false)
        return json(200, { ok: true, ...f.health().recorder })
      }

      // ---------- OTC defense (placebo-test gate for generator-driven markets) ----------
      // OTC charts are machine-generated; TA "edges" there can be pure luck.
      // This runs the strategy against K synthetic twins calibrated to the
      // pair's own measured statistics - if real performance doesn't beat the
      // placebo distribution, there is no edge to defend. See
      // plugins/otcguard.ts for verdict/policy semantics.
      if (path === '/otc_defense_run') {
        try {
          const guard = kernel.context().use<OtcGuardService>('otcGuard')
          const report = await guard.runDefense({
            asset: body.asset !== undefined ? String(body.asset) : market.activeAsset,
            strategyId: body.strategyId !== undefined ? String(body.strategyId) : 'confluence-core',
            tf: body.tf !== undefined ? String(body.tf) : '1m',
            params: body.params as Record<string, number | string> | undefined,
            k: body.k !== undefined ? Number(body.k) : undefined,
            payout: body.payout !== undefined ? Number(body.payout) : undefined,
            expiryBars: body.expiryBars !== undefined ? Number(body.expiryBars) : undefined,
            limit: body.limit !== undefined ? Number(body.limit) : undefined,
            seedBase: body.seedBase !== undefined ? Number(body.seedBase) : undefined,
            driftNeutral: body.driftNeutral === undefined ? undefined : !!body.driftNeutral,
          })
          return json(200, report satisfies OtcDefenseReport)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/otc_config') {
        const guard = kernel.context().use<OtcGuardService>('otcGuard')
        try {
          return json(200, { ok: true, config: guard.setConfig((body ?? {}) as Record<string, never>) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST variant of the velocity footprint read (copilot tools + scripts)
      if (path === '/otc_footprint') {
        try {
          const fp = kernel.context().use<OtcFootprintService>('otcFootprint')
          return json(200, {
            ok: true,
            ...(await fp.footprint(String(body.asset ?? market.activeAsset), {
              minutes: body.minutes !== undefined ? Math.max(1, Math.min(240, Number(body.minutes))) : undefined,
              bucketSec: body.bucketSec !== undefined ? Math.max(5, Math.min(3600, Number(body.bucketSec))) : undefined,
              minDelta: body.minDelta !== undefined ? Number(body.minDelta) : undefined,
              ratioAt: body.ratioAt !== undefined ? Number(body.ratioAt) : undefined,
              stagnationAt: body.stagnationAt !== undefined ? Number(body.stagnationAt) : undefined,
            })),
          })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // Walk-forward validation of the Kalman/OU edge on one instrument.
      // Also primes the auto-trader's requireValidation verdict cache.
      if (path === '/ou_validate') {
        const mode = kernel.context().use<ModeService>('mode')
        const asset = String(body.asset ?? market.activeAsset)
        const tfv = tf(String(body.tf ?? '1m') as string)
        try {
          const verdict = await mode.validateOU(asset, tfv)
          return json(200, { ok: true, verdict })
        } catch (err) {
          return json(400, { ok: false, error: (err as Error).message })
        }
      }

      if (path === '/asset') {
        const asset = String(body.asset ?? '')
        // IQ mode: the switch target must be an IQ-account instrument; the
        // sim universe is irrelevant here. No synthetic seeding - pollLive
        // materializes the real candles on the next tick.
        if (exec.accountSource === 'iq') {
          void market.ensureSidecarAssets()
          // reject only when the IQ instrument table is LOADED and the ticker
          // is not on it - before the first (slow) metadata fetch everything
          // is passable, the sidecar validates trades authoritatively anyway
          if (market.iqAssetCount > 0 && !market.isIQAsset(asset)) return json(400, { ok: false, error: `${asset} is not available on this IQ account` })
          market.activeAsset = asset
          market.refreshActiveLive()
          io.emit('ui', { event: 'asset-changed', asset })
          return json(200, { ok: true, activeAsset: asset })
        }
        if (!market.assets.some((a) => a.ticker === asset)) return json(400, { ok: false, error: `unknown asset ${asset}` })
        market.activeAsset = asset
        market.ensureSeeded(asset)
        market.refreshActiveLive() // live mode: pull real candles for the new asset now
        io.emit('ui', { event: 'asset-changed', asset })
        return json(200, { ok: true, activeAsset: asset })
      }

      // ---------- research: optimizer / walk-forward / asset sweep ----------

      // deep reads: archived bars + live tail (up to 2200) so validation sees
      // the full accumulated history, not just the seeded window
      if (path === '/optimize') {
        try {
          const strategyId = String(body.strategy ?? 'confluence-core')
          const optAsset = String(body.asset ?? market.activeAsset)
          const optTf = tf(String(body.tf ?? '1m') as string)
          const optCandles = market.getCandlesDeep(optAsset, optTf, 2200)
          // Lead-lag-style strategies (leadlag-echo) need the group leader's
          // own candles, index-aligned with optCandles - see
          // analytics/leadlag.ts leadersFor and gridSearch's leaderCandles doc.
          // Triangulation-arb instead needs its two FX triangle legs - see
          // analytics/triangulation.ts legsForCross.
          let optLeaderCandles: Candle[] | undefined
          let optLeaderCandles2: Candle[] | undefined
          if (strategyId === 'triangulation-arb') {
            try {
              const legs = legsForCross(optAsset, market.assets.filter((a) => a.category === 'forex').map((a) => a.ticker))
              if (legs) {
                const abRaw = market.getCandlesDeep(legs.legAB.ticker, optTf, 2200)
                const bcRaw = market.getCandlesDeep(legs.legBC.ticker, optTf, 2200)
                if (abRaw.length === optCandles.length && bcRaw.length === optCandles.length) {
                  optLeaderCandles = orientCandles(abRaw, legs.legAB.invert)
                  optLeaderCandles2 = orientCandles(bcRaw, legs.legBC.invert)
                }
              }
            } catch {
              /* triangle leg history unavailable - triangulation-arb honestly stands aside */
            }
          } else {
            const optLeaders = leadersFor(optAsset)
            if (optLeaders.length > 0) {
              try {
                const lc = market.getCandlesDeep(optLeaders[0], optTf, 2200)
                if (lc.length === optCandles.length) optLeaderCandles = lc
              } catch {
                /* leader history unavailable - leadlag-echo honestly stands aside */
              }
            }
          }
          // A custom:<id> spec's signals can embed a builtin member needing
          // its own aux series one level down - the same lookup
          // plugins/analytics.ts's runBacktest uses for a custom backtest.
          const optAuxByStrategy = strategyId.startsWith('custom:') ? analytics.auxByStrategyMap(optAsset, optTf, 2200, optCandles.length) : undefined
          const optOpts: Parameters<typeof gridSearch>[3] = {
            strategy: strategyId,
            leaderCandles: optLeaderCandles,
            leaderCandles2: optLeaderCandles2,
            auxByStrategy: optAuxByStrategy,
            sweep: (body.sweep as Record<string, { from: number; to: number; step: number }>) ?? {},
            fixedParams: (body.params as Record<string, number | string>) ?? {},
            objective: (body.objective as Objective) ?? 'netPnl',
            // Raised from 8: 8 trades is far too small a sample to trust a
            // ranking decision on (see FastMetrics.winRateCiLow/High - at n=8 the
            // 95% CI on win rate typically spans 40+ points). 20 is a more
            // defensible professional floor; still fully overridable by the caller.
            minTrades: body.minTrades !== undefined ? Number(body.minTrades) : 20,
            maxCombos: body.maxCombos !== undefined ? Number(body.maxCombos) : 240,
            top: body.top !== undefined ? Number(body.top) : 20,
            payout: body.payout !== undefined ? Number(body.payout) : 0.85,
            amount: body.amount !== undefined ? Number(body.amount) : 10,
            expiryBars: body.expiryBars !== undefined ? Number(body.expiryBars) : 1,
            startEquity: body.startEquity !== undefined ? Number(body.startEquity) : 1000,
            // Round-trip cost modeling - all opt-in, 0 by default (unchanged
            // behavior unless the caller explicitly asks for spread/slippage/
            // commission to be simulated).
            spreadPct: body.spreadPct !== undefined ? Number(body.spreadPct) : 0,
            slippagePct: body.slippagePct !== undefined ? Number(body.slippagePct) : 0,
            commissionPct: body.commissionPct !== undefined ? Number(body.commissionPct) : 0,
            customSpec: resolveCustomSpec(strategyId),
            direction: directionOf(body),
            edgeTrigger: Boolean(body.edgeTrigger),
            ...planAndTime(body),
          }
          const out = await runHeavy<ReturnType<typeof gridSearch>>({ label: 'optimize', fn: 'gridSearch', args: [optCandles, optAsset, optTf, optOpts], offload: !strategyId.startsWith('meta:'), inline: () => gridSearch(optCandles, optAsset, optTf, optOpts) })
          return json(200, { ok: true, result: out })
        } catch (err) {
          return heavyErr(err)
        }
      }

      if (path === '/walkforward') {
        try {
        const strategyId = String(body.strategy ?? 'rsi-reversion')
        const wfAsset = String(body.asset ?? market.activeAsset)
        const wfTf = tf(String(body.tf ?? '1m') as string)
        const wfCandles = market.getCandlesDeep(wfAsset, wfTf, 2200)
        // Lead-lag-style strategies (leadlag-echo) need the group leader's own
        // candles, index-aligned with wfCandles - same lookup as /optimize.
        // Triangulation-arb instead needs its two FX triangle legs.
        let wfLeaderCandles: Candle[] | undefined
        let wfLeaderCandles2: Candle[] | undefined
        if (strategyId === 'triangulation-arb') {
          try {
            const legs = legsForCross(wfAsset, market.assets.filter((a) => a.category === 'forex').map((a) => a.ticker))
            if (legs) {
              const abRaw = market.getCandlesDeep(legs.legAB.ticker, wfTf, 2200)
              const bcRaw = market.getCandlesDeep(legs.legBC.ticker, wfTf, 2200)
              if (abRaw.length === wfCandles.length && bcRaw.length === wfCandles.length) {
                wfLeaderCandles = orientCandles(abRaw, legs.legAB.invert)
                wfLeaderCandles2 = orientCandles(bcRaw, legs.legBC.invert)
              }
            }
          } catch {
            /* triangle leg history unavailable - triangulation-arb honestly stands aside */
          }
        } else {
          const wfLeaders = leadersFor(wfAsset)
          if (wfLeaders.length > 0) {
            try {
              const lc = market.getCandlesDeep(wfLeaders[0], wfTf, 2200)
              if (lc.length === wfCandles.length) wfLeaderCandles = lc
            } catch {
              /* leader history unavailable - leadlag-echo honestly stands aside */
            }
          }
        }
        // Same custom-spec aux lookup as /optimize.
        const wfAuxByStrategy = strategyId.startsWith('custom:') ? analytics.auxByStrategyMap(wfAsset, wfTf, 2200, wfCandles.length) : undefined
        const wfOpts: Parameters<typeof walkForward>[3] = {
          strategy: strategyId,
          leaderCandles: wfLeaderCandles,
          leaderCandles2: wfLeaderCandles2,
          auxByStrategy: wfAuxByStrategy,
          sweep: (body.sweep as Record<string, { from: number; to: number; step: number }>) ?? {},
          fixedParams: (body.params as Record<string, number | string>) ?? {},
          objective: (body.objective as Objective) ?? 'netPnl',
          // Raised from 6: each walk-forward fold's OOS sample is inherently
          // small, so 10 is a pragmatic floor between "too few for the fold to
          // ever pass" and "too few to trust" - still overridable.
          minTrades: body.minTrades !== undefined ? Number(body.minTrades) : 10,
          maxCombos: body.maxCombos !== undefined ? Number(body.maxCombos) : 120,
          folds: body.folds !== undefined ? Number(body.folds) : 3,
          isRatio: body.isRatio !== undefined ? Number(body.isRatio) : 0.7,
          payout: body.payout !== undefined ? Number(body.payout) : 0.85,
          amount: body.amount !== undefined ? Number(body.amount) : 10,
          expiryBars: body.expiryBars !== undefined ? Number(body.expiryBars) : 1,
          startEquity: body.startEquity !== undefined ? Number(body.startEquity) : 1000,
          spreadPct: body.spreadPct !== undefined ? Number(body.spreadPct) : 0,
          slippagePct: body.slippagePct !== undefined ? Number(body.slippagePct) : 0,
          commissionPct: body.commissionPct !== undefined ? Number(body.commissionPct) : 0,
          customSpec: resolveCustomSpec(strategyId),
          direction: directionOf(body),
          edgeTrigger: Boolean(body.edgeTrigger),
          ...planAndTime(body),
        }
        const out = await runHeavy<ReturnType<typeof walkForward>>({ label: 'walk-forward', fn: 'walkForward', args: [wfCandles, wfAsset, wfTf, wfOpts], offload: !strategyId.startsWith('meta:'), inline: () => walkForward(wfCandles, wfAsset, wfTf, wfOpts) })
        // Persist the verdict so the research-gate (bot_create/bot_toggle) can
        // require a recent robust pass before arming a bot on this
        // (asset, tf, strategy) - same grading rubric as the kalman-ou
        // auto-trader's requireValidation check in os-mode.ts: robust = OOS
        // net positive, >=2/3 folds profitable, >=25% IS->OOS efficiency and
        // enough OOS trades to trust it; weak = profitable but not
        // convincing; failed = anything else.
        const verdict: 'robust' | 'weak' | 'failed' =
          out.oos.netPnl > 0 && out.foldsProfitable >= Math.ceil(out.folds.length * (2 / 3)) && out.efficiencyPct >= 25 && out.oos.totalTrades >= 10
            ? 'robust'
            : out.oos.netPnl > 0 && out.foldsProfitable >= 1
              ? 'weak'
              : 'failed'
        try {
          const vstore = kernel.context().use<{
            saveValidation: (v: {
              asset: string
              tf: string
              strategyId: string
              params: Record<string, number | string>
              verdict: 'robust' | 'weak' | 'failed'
              oosNet: number
              isNet: number
              winRate: number
              efficiencyPct: number
              folds: number
              foldsProfitable: number
              totalTrades: number
            }) => void
          }>('storeRaw')
          vstore.saveValidation({
            asset: String(body.asset ?? market.activeAsset),
            tf: String(body.tf ?? '1m'),
            strategyId: String(body.strategy ?? 'rsi-reversion'),
            params: out.bestParams,
            verdict,
            oosNet: Math.round(out.oos.netPnl * 100) / 100,
            isNet: Math.round(out.isNet * 100) / 100,
            winRate: Math.round(out.oos.winRate * 10) / 10,
            efficiencyPct: Math.round(out.efficiencyPct * 10) / 10,
            folds: out.folds.length,
            foldsProfitable: out.foldsProfitable,
            totalTrades: out.oos.totalTrades,
          })
        } catch (err) {
          console.error('[research] saveValidation failed:', (err as Error).message)
        }
        return json(200, { ok: true, result: out, verdict })
        } catch (err) {
          return heavyErr(err)
        }
      }

      if (path === '/asset_sweep') {
        try {
        const wanted = Array.isArray(body.assets) ? (body.assets as string[]) : null
        const category = body.category ? String(body.category) : null
        let pool = market.assets
        if (wanted && wanted.length) pool = pool.filter((a) => wanted.includes(a.ticker))
        else if (category && category !== 'all') pool = pool.filter((a) => (category === 'otc' ? a.otc : a.category === category))
        const openOnly = body.openOnly === undefined ? true : Boolean(body.openOnly)
        if (openOnly) pool = pool.filter((a) => a.open)
        const sweepTf = tf(String(body.tf ?? '1m') as string)
        const sweepStrategyId = String(body.strategy ?? 'confluence-core')
        const provStore = kernel.context().use<{ archiveBounds: (asset: string, tf: string) => { oldest: number; newest: number; n: number } | null }>('storeRaw')
        const sweepPool = pool.map((a) => ({ ticker: a.ticker, category: a.category, open: a.open, payout: a.payout }))
        const sweepFetch = (asset: string) => market.getCandlesDeep(asset, sweepTf, 1200)
        const sweepOpts: Parameters<typeof sweepAssets>[3] = {
            // Lets each row report liveDataPct: what share of the candles it
            // was actually tested on are real archived bars vs the market
            // simulator's deterministic synthetic fill (see store.archiveBounds
            // and market-data.ts's buildSeries). A thin/not-yet-live instrument
            // scoring suspiciously perfect is often just the OU/mean-reversion
            // strategy re-detecting the simulator's own mean-reverting price
            // generator rather than a real market edge - this is how that gets
            // caught instead of silently looking like a validated signal.
            provenance: (ticker) => provStore.archiveBounds(ticker, sweepTf),
            strategy: sweepStrategyId,
            params: (body.params as Record<string, number | string>) ?? undefined,
            objective: (body.objective as Objective) ?? 'netPnl',
            minTrades: body.minTrades !== undefined ? Number(body.minTrades) : 20,
            // Leave payout undefined by default so sweepAssets() can fall back to
            // each asset's own real broker payout instead of a flat 0.85 for
            // every instrument. An explicit body.payout still overrides (for an
            // apples-to-apples what-if comparison across assets).
            payout: body.payout !== undefined ? Number(body.payout) : undefined,
            amount: body.amount !== undefined ? Number(body.amount) : 10,
            expiryBars: body.expiryBars !== undefined ? Number(body.expiryBars) : 1,
            startEquity: body.startEquity !== undefined ? Number(body.startEquity) : 1000,
            maxAssets: body.maxAssets !== undefined ? Number(body.maxAssets) : 40,
            spreadPct: body.spreadPct !== undefined ? Number(body.spreadPct) : 0,
            slippagePct: body.slippagePct !== undefined ? Number(body.slippagePct) : 0,
            commissionPct: body.commissionPct !== undefined ? Number(body.commissionPct) : 0,
            // Same-calendar-window comparison across assets by default; pass
            // sharedWindow:false to restore each asset's own most-recent-N-candles.
            sharedWindow: body.sharedWindow === undefined ? true : Boolean(body.sharedWindow),
            customSpec: resolveCustomSpec(sweepStrategyId),
            direction: directionOf(body),
            edgeTrigger: Boolean(body.edgeTrigger),
            ...planAndTime(body),
            // triangulation-arb only: the full FX universe so legsForCross can
            // find a triangle leg pair outside the swept rows themselves.
            // Needed for triangulation-arb itself, AND for a custom:<id>
            // spec whose signals might embed it as a 'builtin' member.
            allForexTickers:
              sweepStrategyId === 'triangulation-arb' || sweepStrategyId.startsWith('custom:')
                ? market.assets.filter((a) => a.category === 'forex').map((a) => a.ticker)
                : undefined,
          }
        // worker offload (built-in strategies only): the worker can not call back into the market, so it gets every candle series it can ask for up front - each picked asset and its lead-lag leader
        const sweepOffload = !sweepStrategyId.startsWith('meta:') && !sweepStrategyId.startsWith('custom:') && sweepStrategyId !== 'triangulation-arb'
        const cap = Math.max(1, Math.min(80, body.maxAssets !== undefined ? Number(body.maxAssets) : 40))
        const sweepArgs: unknown[] = []
        if (sweepOffload) {
          const candlesBy: Record<string, Candle[]> = {}
          const provBy: Record<string, { oldest: number; newest: number; n: number } | null> = {}
          for (const a of sweepPool.slice(0, cap)) {
            try { candlesBy[a.ticker] = sweepFetch(a.ticker) } catch { /* the engine skips an asset with no data */ }
            try { provBy[a.ticker] = provStore.archiveBounds(a.ticker, sweepTf) } catch { provBy[a.ticker] = null }
            for (const l of leadersFor(a.ticker).slice(0, 1)) { if (!candlesBy[l]) { try { candlesBy[l] = sweepFetch(l) } catch { /* leader unavailable: lead-lag stands aside */ } } }
          }
          const { provenance: _p, ...plainOpts } = sweepOpts as unknown as Record<string, unknown>
          sweepArgs.push(sweepPool, candlesBy, sweepTf, plainOpts, provBy)
        }
        const out = await runHeavy<ReturnType<typeof sweepAssets>>({ label: 'asset-sweep', fn: 'sweepAssets', args: sweepArgs, offload: sweepOffload, inline: () => sweepAssets(sweepPool, sweepFetch, sweepTf, sweepOpts) })
        return json(200, { ok: true, result: out })
        } catch (err) {
          return heavyErr(err)
        }
      }

      if (path === '/backtest') {
        try {
        const backtestStrategyId = String(body.strategy ?? 'confluence-core')
        const btAsset = String(body.asset ?? market.activeAsset), btTf = tf(String(body.tf ?? '1m') as string)
        const btOpts: Parameters<typeof analytics.runBacktest>[2] = {
          strategy: backtestStrategyId,
          params: (body.params as Record<string, number | string>) ?? undefined,
          mode: (body.mode as 'binary' | 'spot') ?? 'binary',
          payout: body.payout !== undefined ? Number(body.payout) : 0.85,
          amount: body.amount !== undefined ? Number(body.amount) : 10,
          expiryBars: body.expiryBars !== undefined ? Number(body.expiryBars) : 1,
          startEquity: body.startEquity !== undefined ? Number(body.startEquity) : 1000,
          tpPct: body.tpPct !== undefined ? Number(body.tpPct) : 0.4,
          slPct: body.slPct !== undefined ? Number(body.slPct) : 0.25,
          maxBars: body.maxBars !== undefined ? Number(body.maxBars) : 24,
          spreadPct: body.spreadPct !== undefined ? Number(body.spreadPct) : 0,
          slippagePct: body.slippagePct !== undefined ? Number(body.slippagePct) : 0,
          commissionPct: body.commissionPct !== undefined ? Number(body.commissionPct) : 0,
          edgeTrigger: Boolean(body.edgeTrigger),
          // Compounding replay (binary mode only) - see backtest.ts's
          // compoundStakeFor/compoundSettle, which mirror the live
          // autopilot's stakeFor/onPositionClosed roll math exactly so a
          // Backtest Lab run and a deployed compound bot agree.
          stakePlan:
            body.stakePlan && (body.stakePlan as { kind?: string }).kind === 'compound'
              ? (body.stakePlan as BacktestOptions['stakePlan'])
              : undefined,
          customSpec: resolveCustomSpec(backtestStrategyId),
          direction: directionOf(body),
          timeFilter: cleanTimeFilter(body.timeFilter),
          regimeFilter: cleanRegimeSlice(body.regimeFilter),
        }
        // one at a time and under the server time budget (an MSL strategy replays through live services, so this one stays on the main thread)
        const btPrep = analytics.prepareBacktest(btAsset, btTf, btOpts) // a plain built-in strategy is a pure function of its candles -> a worker thread (long budget as a job, kernel stays responsive); meta:/custom: stay inline
        const result = await runHeavy({ label: 'backtest', fn: 'backtest', args: btPrep ? [btPrep.candles, btAsset, btTf, btPrep.opts] : [], offload: btPrep !== null, inline: () => analytics.runBacktest(btAsset, btTf, btOpts) })
        return json(200, { ok: true, result })
        } catch (err) {
          return heavyErr(err)
        }
      }

      if (path === '/vsk_montecarlo') {
        // Bootstrap Monte Carlo for the VSK Synthesis strategy: backtest the
        // 4-layer algorithm over deep history, then resample its trade PnL
        // sequence with replacement sims times -> distribution of final
        // equity / drawdown / ruin probability + p5/p50/p95 equity fan.
        try {
          const asset = String(body.asset ?? market.activeAsset)
          const tfv = tf(String(body.tf ?? '1m') as string)
          const startEquity = body.startEquity !== undefined ? Number(body.startEquity) : 1000
          const bt = analytics.runBacktest(asset, tfv, {
            strategy: 'vsk-synthesis',
            params: (body.params as Record<string, number | string>) ?? undefined,
            mode: 'binary',
            payout: body.payout !== undefined ? Number(body.payout) : 0.85,
            amount: body.amount !== undefined ? Number(body.amount) : 10,
            expiryBars: body.expiryBars !== undefined ? Number(body.expiryBars) : 1,
            startEquity,
          })
          const mc = vskMonteCarlo(
            bt.trades.map((t) => t.pnl),
            {
              sims: body.sims !== undefined ? Number(body.sims) : 2000,
              startEquity,
              ruinPct: body.ruinPct !== undefined ? Number(body.ruinPct) : 0.6,
              seed: body.seed !== undefined ? Number(body.seed) : undefined,
            }
          )
          return json(200, {
            ok: true,
            asset,
            tf: tfv,
            baseline: {
              candlesTested: bt.candlesTested,
              totalTrades: bt.metrics.totalTrades,
              winRate: bt.metrics.winRate,
              netPnl: bt.metrics.netPnl,
              profitFactor: bt.metrics.profitFactor,
              expectancy: bt.metrics.expectancy,
              maxDrawdownPct: bt.metrics.maxDrawdownPct,
              finalEquity: bt.metrics.finalEquity,
            },
            monteCarlo: mc,
          })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/tsk_montecarlo') {
        // Bootstrap Monte Carlo for the TSK Synthesis strategy (volume-free
        // trendline sibling of VSK): backtest the 4-layer algorithm over deep
        // history, then resample its trade PnL sequence with replacement sims
        // times -> distribution of final equity / drawdown / ruin probability
        // + p5/p50/p95 equity fan.
        try {
          const asset = String(body.asset ?? market.activeAsset)
          const tfv = tf(String(body.tf ?? '1m') as string)
          const startEquity = body.startEquity !== undefined ? Number(body.startEquity) : 1000
          const bt = analytics.runBacktest(asset, tfv, {
            strategy: 'tsk-synthesis',
            params: (body.params as Record<string, number | string>) ?? undefined,
            mode: 'binary',
            payout: body.payout !== undefined ? Number(body.payout) : 0.85,
            amount: body.amount !== undefined ? Number(body.amount) : 10,
            expiryBars: body.expiryBars !== undefined ? Number(body.expiryBars) : 1,
            startEquity,
          })
          const mc = tskMonteCarlo(
            bt.trades.map((t) => t.pnl),
            {
              sims: body.sims !== undefined ? Number(body.sims) : 2000,
              startEquity,
              ruinPct: body.ruinPct !== undefined ? Number(body.ruinPct) : 0.6,
              seed: body.seed !== undefined ? Number(body.seed) : undefined,
            }
          )
          return json(200, {
            ok: true,
            asset,
            tf: tfv,
            baseline: {
              candlesTested: bt.candlesTested,
              totalTrades: bt.metrics.totalTrades,
              winRate: bt.metrics.winRate,
              netPnl: bt.metrics.netPnl,
              profitFactor: bt.metrics.profitFactor,
              expectancy: bt.metrics.expectancy,
              maxDrawdownPct: bt.metrics.maxDrawdownPct,
              finalEquity: bt.metrics.finalEquity,
            },
            monteCarlo: mc,
          })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/run_strategy') {
        const strategyId = String(body.strategy ?? 'confluence-core')
        if (strategyId.startsWith('custom:')) {
          try {
            const lab = kernel.context().use<StrategyLabService>('lab')
            return json(200, { ok: true, eval: lab.runStrategy(String(body.asset ?? market.activeAsset), tf(String(body.tf ?? '1m') as string), strategyId) })
          } catch (err) {
            return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
          }
        }
        const out = analytics.runStrategy(
          String(body.asset ?? market.activeAsset),
          tf(String(body.tf ?? '1m') as string),
          String(body.strategy ?? 'confluence-core'),
          (body.params as Record<string, number | string>) ?? undefined
        )
        return json(200, { ok: true, eval: out })
      }

      if (path === '/trade') {
        const asset = String(body.asset ?? market.activeAsset).slice(0, 40)
        // TRADE-TICKET HARDENING: strict, finite, bounded inputs - garbage used to reach the broker body / paper ledger
        const KINDS = ['binary', 'turbo', 'blitz', 'digital', 'cfd']
        const kind = String(body.kind ?? 'binary') as 'binary' | 'turbo' | 'blitz' | 'digital' | 'cfd'
        if (!KINDS.includes(kind)) return json(400, { ok: false, error: `invalid kind ${String(body.kind).slice(0, 20)}` })
        const sideRaw = String(body.side ?? 'call')
        if (sideRaw !== 'call' && sideRaw !== 'put') return json(400, { ok: false, error: `invalid side ${sideRaw.slice(0, 20)} (call or put)` })
        const num = (v: unknown, name: string, lo: number, hi: number): number | undefined | { err: string } => {
          if (v === undefined || v === null || v === '') return undefined
          const n = typeof v === 'number' ? v : Number(v)
          if (!Number.isFinite(n) || n < lo || n > hi) return { err: `invalid ${name}` }
          return n
        }
        const amtN = num(body.amount ?? 10, 'amount', 0.000001, 1_000_000)
        const nums = {
          expiryBars: num(body.expiryBars, 'expiryBars', 1, 100_000),
          expirySec: num(body.expirySec, 'expirySec', 1, 7 * 86_400),
          strikeOffsetPct: num(body.strikeOffsetPct, 'strikeOffsetPct', -50, 50),
          tp: num(body.tp, 'tp', 0, 100_000),
          sl: num(body.sl, 'sl', 0, 100_000),
          leverage: num(body.leverage, 'leverage', 1, 1000),
        }
        for (const v of [amtN, ...Object.values(nums)]) if (v && typeof v === 'object') return json(400, { ok: false, error: v.err })
        if (typeof body.tf === 'string' && !ALL_TIMEFRAMES.includes(body.tf as never)) return json(400, { ok: false, error: `invalid tf ${body.tf.slice(0, 10)}` })
        if (typeof body.expiryTf === 'string' && !ALL_TIMEFRAMES.includes(body.expiryTf as never)) return json(400, { ok: false, error: `invalid expiryTf ${body.expiryTf.slice(0, 10)}` })
        // DUPLICATE-ORDER GUARD: a double-click / retry-after-timeout used to place two real orders. Same asset+side+kind+amount is refused while one is in flight and for 3 s after it was accepted
        const dupKey = `${asset}|${sideRaw}|${kind}|${amtN}`
        const nowMs = Date.now()
        for (const [k, t] of manualTradeGuard) if (nowMs - t > 30_000) manualTradeGuard.delete(k)
        const lastT = manualTradeGuard.get(dupKey)
        if (lastT !== undefined && (lastT === Infinity || nowMs - lastT < 3000))
          return json(409, { ok: false, error: 'duplicate order ignored - the same trade was just sent (wait a few seconds, or check Positions)' })
        manualTradeGuard.set(dupKey, Infinity)
        const inst = getInstrument(asset)
        // on IQ the account's own instruments are valid even when unknown to
        // the sim universe (exotics, OTC variants) - the sidecar validates
        if (!inst && !(exec.accountSource === 'iq' && market.isIQAsset(asset))) {
          manualTradeGuard.delete(dupKey)
          return json(400, { ok: false, error: `unknown asset ${asset}` })
        }
        let out: Awaited<ReturnType<typeof exec.placeOrder>>
        try {
          out = await exec.placeOrder({
          asset,
          tf: tf(String(body.tf ?? '1m') as string),
          side: sideRaw,
          kind,
          amount: amtN as number,
          expiryBars: nums.expiryBars as number | undefined,
          // BUG FIX: manual trades used to have no independent expiry unit -
          // expiryBars alone meant "bars of body.tf", so changing the chart's
          // tf silently changed a manual trade's real duration without the
          // operator touching the expiry field. expiryTf (from
          // TradeTicket.tsx) is resolved against tf in execution.ts's
          // resolveExpiryBars(), same conversion the autotrader's own
          // expiryTf field already uses in os-mode.ts.
          expiryTf: body.expiryTf !== undefined ? tf(String(body.expiryTf)) : undefined,
          expirySec: nums.expirySec as number | undefined,
          strikeOffsetPct: nums.strikeOffsetPct as number | undefined,
          // account source is the single routing truth: on IQ every order is
          // live, on paper everything stays simulated - ignore body.mode
          mode: exec.accountSource === 'iq' ? 'live' : 'paper',
          tp: nums.tp as number | undefined,
          sl: nums.sl as number | undefined,
          leverage: nums.leverage as number | undefined,
          strategy: body.strategy !== undefined ? String(body.strategy).slice(0, 80) : undefined,
          note: body.note !== undefined ? String(body.note).slice(0, 200) : undefined,
          })
        } catch (e) {
          // never let a thrown placeOrder drop the connection / look like a dead kernel
          manualTradeGuard.delete(dupKey)
          console.error('[trade] placeOrder threw:', e)
          return json(500, { ok: false, error: `trade failed inside the kernel: ${(e as Error).message}` })
        }
        // success keeps the 3 s duplicate window; a rejection frees the key so the operator can fix and resend at once
        if (out.ok) manualTradeGuard.set(dupKey, Date.now())
        else if (/CHECK the IQ|MAY have landed|do NOT resend/i.test(out.error ?? '')) manualTradeGuard.set(dupKey, Date.now() + 27_000) // ambiguous: block resend 30 s
        else manualTradeGuard.delete(dupKey)
        return json(200, out)
      }

      if (path === '/close') {
        const out = exec.closePosition(String(body.id ?? ''))
        return json(200, out)
      }

      // Batch watch-list prices (IQ): the web asks for the rows it displays;
      // the sidecar serves last 1m closes, cached 30s per ticker
      if (path === '/prices') {
        const raw = body.tickers
        const tickers = (Array.isArray(raw) ? raw : []).filter((t) => typeof t === 'string' && t) as string[]
        if (!exec.accountSource || exec.accountSource !== 'iq') return json(200, { ok: true, prices: {} })
        const prices = await exec.watchPrices(tickers)
        return json(200, { ok: true, prices })
      }

      if (path === '/kill_switch') {
        const out = exec.setKillSwitch(Boolean(body.on))
        return json(200, { ok: true, account: out })
      }

      // ---------- os mode control ----------

      if (path === '/mode_set') {
        const mode = kernel.context().use<ModeService>('mode')
        const next = String(body.mode ?? '') as OsMode
        if (next !== 'human' && next !== 'auto') return json(400, { ok: false, error: "mode must be 'human' or 'auto'" })
        const reason = body.reason !== undefined ? String(body.reason) : undefined
        return json(200, mode.setMode(next, reason))
      }

      if (path === '/autotrader_config') {
        const mode = kernel.context().use<ModeService>('mode')
        return json(200, mode.configure(body as Record<string, never>))
      }

      // POST CFD trader routes (see the GET block for the family)
      if (path === '/cfd_trader_config') {
        try { return json(200, { ok: true, config: kernel.context().use<CfdTraderService>('cfdTrader').configure(body as Record<string, never>) }) } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/cfd_trader_scan') {
        try { return json(200, { ok: true, decisions: await kernel.context().use<CfdTraderService>('cfdTrader').scan() }) } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/cfd_trader_close_all') {
        try { return json(200, { ok: true, closed: kernel.context().use<CfdTraderService>('cfdTrader').closeAll() }) } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      // POST /cfd_backtest {asset, tf?, bars?, script? (default: the built-in story.cfd() strategy), riskPct?=1, spreadAtr?=0.05, maxPositions?, startEquity?=10000}
      // Runs the MSL managed-trade simulator (stop before target on a double touch, gaps at the open, spread as ATR slippage on every fill), then converts R-multiples into a
      // risk-sized compounding equity curve. A SIMULATION on archived candles with synthetic spread; no swap/financing, no partial-fill or broker rejection modelling.
      // {strategy: 'noise-area', asset, spreadPct?=0.03, stopPct?=1.5, longOnly?, lookback?=14} tests the noise-area rule on all stored 30m candles instead
      if (path === '/cfd_backtest' && body.strategy === 'noise-area') {
        const asset = String(body.asset ?? 'USNDAQ100:N')
        const n = (v: unknown, d: number, lo: number, hi: number) => { const x = Number(v ?? d); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d }
        const cs = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw').getCandlesArchive(asset, '30m', 40_000)
        const { trades, ...r } = backtestNoiseArea(cs, { spreadPct: n(body.spreadPct, 0.03, 0, 2), stopPct: n(body.stopPct, 1.5, 0, 10), lookback: Math.round(n(body.lookback, 14, 5, 60)), longOnly: body.longOnly === true })
        return json(200, { ok: true, asset, candles: cs.length, ...r, lastTrades: trades.slice(-40), note: r.all.trades < 100 ? 'Under 100 trades: proves nothing yet. Download 30m history first.' : 'Simulation on stored 30m candles, in percent of the price without leverage; fills at the half-hour close; no overnight fee (it never holds overnight).' })
      }
      if (path === '/cfd_backtest') {
        try {
          const tfv = tfStrict(String(body.tf ?? '1m'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const script = String(body.script ?? '').trim() || (BUILTIN_TV_SPECS.find((b) => b.id === 'meta:builtin-cfd-pm')?.script ?? '')
          const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
          const bars = Math.max(200, Math.min(6000, Math.round(Number(body.bars) || 3000)))
          const candles = store.getCandlesArchive(asset, tfv, bars).filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v)))
          if (candles.length < 100) return json(200, { ok: false, asset, error: `only ${candles.length} archived ${tfv} bars for ${asset}` })
          setLabFeeds(asset, script)
          const spreadAtr = Math.max(0, Number(body.spreadAtr ?? 0.05))
          const r = backtestMslManaged(candles, script, { barSeconds: TIMEFRAME_SECONDS[tfv], slipAtr: spreadAtr, ...(body.maxPositions ? { maxPositions: Number(body.maxPositions) } : {}) })
          if (!r.ok) return json(200, { ok: false, asset, error: r.error })
          const riskPct = Math.max(0.05, Math.min(10, Number(body.riskPct ?? 1)))
          const start = Math.max(1, Number(body.startEquity ?? 10000))
          let eq = start, peak = start, maxDd = 0
          const curve: number[] = [start]
          let used = 0
          for (const t of r.trades) {
            if (t.r === undefined) continue
            used++
            eq *= Math.max(0, 1 + (t.r * t.size * riskPct) / 100)
            peak = Math.max(peak, eq); maxDd = Math.max(maxDd, (peak - eq) / peak)
            curve.push(Number(eq.toFixed(2)))
          }
          return json(200, { ok: true, asset, tf: tfv, bars: candles.length, riskPct, spreadAtr, startEquity: start, endEquity: Number(eq.toFixed(2)), returnPct: Number((((eq - start) / start) * 100).toFixed(2)), maxDrawdownPct: Number((maxDd * 100).toFixed(2)), tradesUsed: used,
            winRate: r.winRate, profitFactor: r.profitFactor, expectancyR: r.expectancyR, netR: r.netR, maxDrawdownR: r.maxDrawdownR, byReason: r.byReason, curve: curve.slice(-400), trades: r.trades.slice(-100), scriptErrors: r.scriptErrors,
            note: 'Simulation on archived candles: spread = spreadAtr x ATR per fill, no swap/financing, no broker rejections. Not a measured live edge.' })
        } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }

      // POST /meta_trader_config -> patch Meta Trader's own config (same
      // patch-whatever-fields-are-present contract as /autotrader_config).
      if (path === '/meta_trader_config') {
        try {
          const metaTrader = kernel.context().use<MetaTraderService>('metaTrader')
          const cfg = metaTrader.configure(body as Record<string, never>)
          return json(200, { ok: true, config: cfg })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /omni_trader_config -> patch Omni Trader's own config (same
      // patch-whatever-fields-are-present contract as /meta_trader_config).
      if (path === '/range_map_start') {
        try {
          const out = kernel.context().use<RangeMapService>('rangemap').begin(body as Record<string, never>)
          return json(out.ok ? 200 : 400, out)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // POST /job_cancel {id} -> stops a running long job (a worker thread is terminated; its answer becomes 499 'cancelled')
      if (path === '/job_cancel') {
        const r = cancelJob(String((body as { id?: unknown }).id ?? ''))
        return json(r === 'unknown' ? 404 : 200, { ok: r !== 'unknown', result: r })
      }
      // POST /regime_combine {parts:[{regime:'up'|'down'|'range'|'noise', script}]} -> ONE script that trades each chosen regime with its own best setup (nothing in the regimes left out)
      if (path === '/regime_combine') {
        try {
          const b = body as { parts?: { regime?: string; script?: string }[] }
          const ids = ['up', 'down', 'range', 'noise']
          const parts = (Array.isArray(b.parts) ? b.parts : []).filter((x) => ids.includes(String(x.regime)) && typeof x.script === 'string' && x.script.length < 200_000).map((x) => ({ regime: x.regime as 'up' | 'down' | 'range' | 'noise', script: String(x.script) }))
          const out = combineRegimeScripts(parts)
          return json(out.error ? 422 : 200, { ok: !out.error, ...out })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // POST /strategy_msl {id, params?, expiryBars?} -> a native MSL version of a Strategy Lab strategy (checked bar by bar against the strategy), or an honest "no MSL form" error
      if (path === '/strategy_msl') {
        try {
          const b = body as { id?: string; params?: Record<string, number | string>; expiryBars?: number }
          const out = strategyToMsl(String(b.id ?? ''), b.params ?? {}, Math.max(1, Math.min(60, Math.round(Number(b.expiryBars) || 1))))
          return json(out.ok ? 200 : 422, out)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/fuzz_start') {
        try {
          const out = kernel.context().use<FuzzLabService>('fuzzlab').begin(body as Record<string, never>)
          return json(out.ok ? 200 : 400, out)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/copytrade_add' || path === '/copytrade_update' || path === '/copytrade_balance' || path === '/copytrade_reconnect' || path === '/copytrade_remove' || path === '/copytrade_master') {
        try {
          const ct = kernel.context().use<CopyTradeService>('copytrade')
          if (path === '/copytrade_add') return json(200, await ct.add(body as never))
          if (path === '/copytrade_update') return json(200, ct.update(String(body.id ?? ''), body as never))
          if (path === '/copytrade_balance') return json(200, await ct.setBalanceMode(String(body.id ?? ''), String(body.mode ?? '')))
          if (path === '/copytrade_reconnect') return json(200, await ct.reconnect(String(body.id ?? ''), String(body.password ?? '')))
          if (path === '/copytrade_remove') return json(200, await ct.remove(String(body.id ?? '')))
          ct.setMaster(body.enabled === true)
          return json(200, { ok: true, master: body.enabled === true })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/fuzz_schedule') {
        try {
          const r = kernel.context().use<FuzzLabService>('fuzzlab').setSchedule(body.enabled === true, Number(body.everyHours) || 24)
          return json(r.ok ? 200 : 400, r)
        } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/fuzz_clear') {
        try {
          return json(200, { ok: true, wasRunning: kernel.context().use<FuzzLabService>('fuzzlab').clear() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/fuzz_cancel') {
        try {
          return json(200, { ok: true, cancelled: kernel.context().use<FuzzLabService>('fuzzlab').cancel() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/range_map_cancel') {
        try {
          return json(200, { ok: true, cancelled: kernel.context().use<RangeMapService>('rangemap').cancel() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/omni_trader_config') {
        try {
          const omniTrader = kernel.context().use<OmniTraderService>('omniTrader')
          const cfg = omniTrader.configure(body as Record<string, never>)
          return json(200, { ok: true, config: cfg })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /brain_trader_config -> patch the Brain Trader's config (enabled / live / tf / minAgree / expiriesSec / requireAi ...).
      if (path === '/brain_trader_config') {
        try {
          const cfg = kernel.context().use<BrainTraderService>('brainTrader').configure(body as Record<string, never>)
          return json(200, { ok: true, config: cfg })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // POST /brain_trader_restart -> revive a halted compounding cycle (clears the halt, re-seeds the pot at base).
      if (path === '/brain_trader_restart') {
        try {
          return json(200, kernel.context().use<BrainTraderService>('brainTrader').restartCompound())
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      // POST /brain_trader_reset -> clear the decision log and counters (config untouched).
      if (path === '/brain_trader_reset') {
        try {
          kernel.context().use<BrainTraderService>('brainTrader').resetAllStats()
          return json(200, { ok: true })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/meta_trader_restart') {
        // compound stop-on-loss: revive a halted meta-trader cycle (clears halt, re-seeds pot)
        try {
          const metaTrader = kernel.context().use<MetaTraderService>('metaTrader')
          return json(200, metaTrader.restart())
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/autotrader_restart') {
        // compound stop-on-loss: revive a halted auto-trader cycle (clears halt, re-seeds pot)
        const mode = kernel.context().use<ModeService>('mode')
        return json(200, mode.restart())
      }

      if (path === '/risk') {
        const patch = body as Partial<RiskConfig>
        const out = exec.setRisk(patch)
        return json(200, { ok: true, risk: out })
      }

      if (path === '/reset') {
        return json(200, { ok: true, account: exec.resetAccount() })
      }

      // Full "clear all data, connect a new account" reset: wipes the trade
      // journal, live P/L baselines, risk/watchdog event logs, and rebuilds
      // the bot fleet + OS auto trader + Meta Trader + Omni Trader's own
      // stats from the (now empty) journal - everything that makes the IQ
      // Day P/L / Total P/L, autopilot, Meta Trader and Omni Trader all
      // start counting from zero again (BUG FIX: Meta Trader/Omni Trader
      // used to keep the old account's trade counts/compounding pot - see
      // ExecutionService.resetAllData()'s own doc comment). See that method
      // for exactly what it touches (and what it deliberately leaves
      // alone: bot configs, strategies, alert rules, risk/auto-trader
      // settings).
      if (path === '/reset_all') {
        return json(200, { ok: true, account: exec.resetAllData() })
      }

      if (path === '/live/connect') {
        // default: the sidecar's Docker service address (see docker-compose.yml)
        // - only hit when the caller omits url entirely; the Settings dialog
        // always sends one now, this is just a safety fallback.
        const out = await exec.connectLive(
          String(body.url ?? 'http://iqos-sidecar:47313'),
          String(body.email ?? ''),
          String(body.password ?? ''),
          String(body.balanceMode ?? 'PRACTICE')
        )
        return json(200, out)
      }

      // Account source switch: the single routing truth for ledger, order
      // routing AND the data feed. POST only (GET /account/source is a 404
      // by design - a source switch mutates state).
      if (path === '/account/source') {
        const source = String(body.source ?? 'paper') === 'iq' ? 'iq' : 'paper'
        const balanceMode = String(body.balanceMode ?? 'PRACTICE') === 'REAL' ? 'REAL' : 'PRACTICE'
        const out = await exec.switchSource(source, balanceMode)
        if (!out.ok) return json(400, { ok: false, error: out.error })
        // activeAsset may have moved (current chart asset not tradeable on IQ)
        return json(200, { ok: true, account: out.account, source, activeAsset: market.activeAsset, feedMode: market.mode })
      }

      if (path === '/live/disconnect') {
        exec.disconnectLive()
        return json(200, { ok: true })
      }

      if (path === '/live/adopt') {
        const out = await exec.adoptLive(String(body.url ?? 'http://iqos-sidecar:47313'))
        return json(200, out)
      }

      if (path === '/live/positions') {
        const out = await exec.livePositions()
        return json(200, { ok: true, data: out })
      }

      if (path === '/live/history') {
        const out = await exec.liveHistory(String(body.instrumentType ?? 'turbo-option'), Number(body.limit ?? 20))
        return json(200, { ok: true, data: out })
      }

      if (path === '/chat_save') {
        const store = kernel.context().use<{ saveChat: (s: string, r: string, c: string) => void }>('storeRaw')
        store.saveChat(String(body.session ?? 'default'), String(body.role ?? 'user'), String(body.content ?? ''))
        return json(200, { ok: true })
      }

      if (path === '/chat_clear') {
        const store = kernel.context().use<{ clearChat: (s: string) => number }>('storeRaw')
        const removed = store.clearChat(String(body.session ?? 'default'))
        return json(200, { ok: true, removed })
      }

      if (path === '/notes_save') {
        const store = kernel.context().use<{ saveNote: (k: string, c: string, t?: string) => { id: number; ts: number } }>('storeRaw')
        const content = String(body.content ?? '').trim()
        if (!content) return json(400, { ok: false, error: 'content required' })
        const saved = store.saveNote(String(body.kind ?? 'note').slice(0, 40), content.slice(0, 2000), body.tags ? String(body.tags).slice(0, 200) : undefined)
        return json(200, { ok: true, ...saved })
      }

      if (path === '/notes_delete') {
        const store = kernel.context().use<{ deleteNote: (id: number) => boolean }>('storeRaw')
        const removed = store.deleteNote(Number(body.id ?? 0))
        return json(200, { ok: removed, removed })
      }

      // ---------- autopilot control ----------

      if (path === '/bot_save') {
        const bots = kernel.context().use<AutopilotService>('autopilot')
        // force:true deliberately bypasses the research gate (no/stale/
        // non-robust walk-forward verdict) for a user who has verified the
        // edge/data themselves - never a silent bypass, always logged and
        // persisted on the bot as forcedUnvalidated so it stays visibly
        // marked everywhere the fleet is listed.
        return json(200, bots.saveBot(body as Partial<BotConfig>, { force: Boolean(body.force) }))
      }

      if (path === '/bot_delete') {
        const bots = kernel.context().use<AutopilotService>('autopilot')
        return json(200, bots.deleteBot(String(body.id ?? '')))
      }

      if (path === '/bot_toggle') {
        const bots = kernel.context().use<AutopilotService>('autopilot')
        return json(
          200,
          bots.toggleBot(String(body.id ?? ''), body.enabled === undefined ? undefined : Boolean(body.enabled), { force: Boolean(body.force) })
        )
      }

      if (path === '/bot_restart') {
        // compound stop-on-loss: revive a halted cycle (clears halt, re-seeds pot)
        const bots = kernel.context().use<AutopilotService>('autopilot')
        return json(200, bots.restartBot(String(body.id ?? '')))
      }

      if (path === '/research_gate_toggle') {
        // Global, persisted, reversible off-switch for BOTH gates (built-in
        // walk-forward and AI-Lab holdout) - user-requested. Bypassing this
        // is a deliberate choice, never a default, and every bot armed while
        // it's off is tagged forcedUnvalidated (see saveBot/toggleBot).
        const bots = kernel.context().use<AutopilotService>('autopilot')
        return json(200, bots.setResearchGateEnabled(Boolean(body.enabled)))
      }

      // ---------- strategy lab (AI learning agent) ----------

      // Mine a pair's history for edge-bearing events across the whole pattern
      // vocabulary (candlestick / bar / heiken ashi / line / invented
      // indicators), compose the survivors into a custom spec and backtest it
      // (full sample + holdout). Deploy via /bot_save with strategyId
      // "custom:<id>" after /lab_save.
      if (path === '/lab_learn') {
        try {
          const lab = kernel.context().use<StrategyLabService>('lab')
          const result = lab.learn({
            asset: String(body.asset ?? market.activeAsset),
            tf: tf(String(body.tf ?? '1m') as string),
            bars: body.bars !== undefined ? Number(body.bars) : undefined,
            horizon: body.horizon !== undefined ? Number(body.horizon) : undefined,
            minSamples: body.minSamples !== undefined ? Number(body.minSamples) : undefined,
            minEdge: body.minEdge !== undefined ? Number(body.minEdge) : undefined,
            maxSignals: body.maxSignals !== undefined ? Number(body.maxSignals) : undefined,
            payout: body.payout !== undefined ? Number(body.payout) : undefined,
            amount: body.amount !== undefined ? Number(body.amount) : undefined,
            name: body.name !== undefined ? String(body.name) : undefined,
            basis: body.basis !== undefined ? String(body.basis) as CustomSpec['basis'] : undefined,
            mineCombos: body.mineCombos !== undefined ? Boolean(body.mineCombos) : undefined,
          })
          return json(200, result)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/lab_backtest') {
        try {
          const lab = kernel.context().use<StrategyLabService>('lab')
          const result = lab.backtestSpec({
            spec: body.spec,
            id: body.id !== undefined ? String(body.id) : undefined,
            asset: body.asset !== undefined ? String(body.asset) : undefined,
            tf: body.tf !== undefined ? String(body.tf) : undefined,
            payout: body.payout !== undefined ? Number(body.payout) : undefined,
            amount: body.amount !== undefined ? Number(body.amount) : undefined,
            horizon: body.horizon !== undefined ? Number(body.horizon) : undefined,
          })
          return json(200, result)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /strategy_builtin_save {id, source} - "the strategy lab
      // should not be read only... let it be fully functional" per direct
      // instruction: rewrites that ONE strategy's block in builtin.ts in
      // place (syntax-checked + backed up first - see sourceedit.ts's own
      // header for the full safety story). Takes effect on next kernel
      // restart, same as any other source change.
      if (path === '/strategy_builtin_save') {
        const res = saveBuiltinStrategySource(String(body.id ?? ''), String(body.source ?? ''))
        return res.ok
          ? json(200, { ok: true, message: 'saved - restart the kernel for this change to take effect', backup: res.backup })
          : json(400, res)
      }

      // POST /meta_source_save {id, source} - saves one built-in Meta
      // Trader signal source's pickXxx() method back into metatrader.ts
      // (syntax-checked + backed up first). Editing 'smc' or any smc-<KIND>
      // id edits the SAME shared pickSmc() method - the response's `method`
      // field says which one actually changed.
      if (path === '/meta_source_save') {
        const res = saveBuiltinMetaSourceCode(String(body.id ?? ''), String(body.source ?? ''))
        return res.ok
          ? json(200, { ok: true, message: 'saved - restart the kernel for this change to take effect', backup: res.backup, method: res.method })
          : json(400, res)
      }

      // POST /lab_test_script {script, asset, tf} - dry-run a Meta
      // Strategy Lab script against one pair WITHOUT saving it, for AI
      // Lab's own code editor "test" button - same role
      // /meta_strategy_test_script plays for Meta-Strategy's editor.
      if (path === '/lab_test_script') {
        try {
          const lab = kernel.context().use<StrategyLabService>('lab')
          const tfv = tfStrict(String(body.tf ?? ''))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const labAsset = String(body.asset ?? market.activeAsset)
          return json(200, lab.testScript(String(body.script ?? ''), labAsset, tfv))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/lab_save') {
        try {
          const lab = kernel.context().use<StrategyLabService>('lab')
          return json(200, {
            ...lab.save({
              id: body.id !== undefined ? String(body.id) : undefined,
              name: body.name !== undefined ? String(body.name) : undefined,
              spec: body.spec,
              asset: body.asset !== undefined ? String(body.asset) : undefined,
              tf: body.tf !== undefined ? String(body.tf) : undefined,
              stats: body.stats,
            }),
          })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/meta_strategy_save') {
        try {
          const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
          return json(200, {
            ...meta.save({
              id: body.id !== undefined ? String(body.id) : undefined,
              name: String(body.name ?? 'Meta Strategy'),
              mode: body.mode === 'any' || body.mode === 'weighted' ? body.mode : 'all',
              threshold: body.threshold !== undefined ? Number(body.threshold) : undefined,
              conditions: Array.isArray(body.conditions) ? body.conditions : [],
              script: typeof body.script === 'string' ? body.script : undefined,
            }),
          })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /meta_inputs {slot, id, values:{name:value|null}} - save one slot's edits for a strategy (null = back to the script default); invalid values are
      // rejected with a reason and never stored. POST /meta_inputs_reset {slot, id} - every input of that slot + strategy back to the script defaults.
      if (path === '/meta_inputs' || path === '/meta_inputs_reset') {
        try {
          const slot = String(body.slot ?? '')
          const id = String(body.id ?? '')
          if (!/^(bot:[\w.-]{1,50}|auto|meta|omni)$/.test(slot)) return json(400, { ok: false, error: 'slot must be bot:<id>, auto, meta or omni' })
          const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
          if (!id || !meta.get(id)) return json(404, { ok: false, error: `unknown meta-strategy ${id}` })
          if (path === '/meta_inputs_reset') return json(200, { ok: true, ...meta.resetInputs(slot, id) })
          if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values)) return json(400, { ok: false, error: 'values must be an object {inputName: value | null}' })
          return json(200, { ok: true, ...meta.setInputs(slot, id, body.values as Record<string, unknown>) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // MSL custom indicators (plugins/mslcustom.ts): save / delete / test an unsaved script on the active chart.
      if (path === '/msl_indicator_save') {
        try {
          return json(200, { ok: true, indicator: kernel.context().use<MslCustomService>('mslcustom').save(body as never) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/msl_indicator_delete') {
        return json(200, { ok: kernel.context().use<MslCustomService>('mslcustom').remove(String((body as { id?: unknown }).id ?? '')) })
      }
      if (path === '/msl_drawing_tool_save') {
        try { return json(200, { ok: true, tool: kernel.context().use<MslCustomService>('mslcustom').saveTool(body as never) }) } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/msl_drawing_tool_delete') {
        return json(200, { ok: kernel.context().use<MslCustomService>('mslcustom').removeTool(String((body as { id?: unknown }).id ?? '')) })
      }
      if (path === '/msl_drawing_eval') {
        try {
          const b = body as { tool?: string; script?: string; anchors?: { t: number; p: number }[]; inputs?: Record<string, number | string | boolean>; asset?: string; tf?: string }
          const asset = b.asset || market.activeAsset
          const cands = market.getCandles(asset, tf(b.tf ?? null), 1500)
          let anchors = Array.isArray(b.anchors) ? b.anchors.slice(0, 400) : []
          if (!anchors.length) {
            // Studio test: no clicks - spread anchors over the recent bars (alternating around the close) so the script has something to draw
            const need = Math.max(1, Math.min(12, Number(/tool\.anchors\s*\(\s*(\d+)/.exec(String(b.script ?? kernel.context().use<MslCustomService>('mslcustom').toolScript(String(b.tool ?? '')) ?? ''))?.[1] ?? 2)))
            const n = Math.min(cands.length, 120), base = cands.length - n
            anchors = Array.from({ length: need }, (_, i) => { const c = cands[base + Math.floor((n - 1) * (0.2 + 0.7 * (need === 1 ? 0.5 : i / (need - 1))))]; return { t: c.time, p: i % 2 ? c.low : c.high } })
          }
          const r = kernel.context().use<MslCustomService>('mslcustom').evalTool({ tool: b.tool, script: b.script, anchors, inputs: b.inputs }, cands, asset)
          return r.ok ? json(200, { ok: true, shapes: r.out.shapes, anchors: r.out.anchors, params: r.params, anchorsUsed: anchors }) : json(400, { ok: false, error: r.error })
        } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/drawings_save') {
        try { const b = body as { asset?: string; drawings?: unknown[] }; kernel.context().use<MslCustomService>('mslcustom').setDrawings(String(b.asset ?? ''), b.drawings ?? []); return json(200, { ok: true }) } catch (err) { return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) }) }
      }
      if (path === '/msl_chart_type_save') {
        try {
          return json(200, { ok: true, chartType: kernel.context().use<MslCustomService>('mslcustom').saveChart(body as never) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/msl_chart_type_delete') {
        return json(200, { ok: kernel.context().use<MslCustomService>('mslcustom').removeChart(String((body as { id?: unknown }).id ?? '')) })
      }
      if (path === '/msl_chart_type_test') {
        try {
          const b = body as { script?: string; asset?: string; tf?: string }
          const candles = market.getCandles(b.asset || market.activeAsset, tf(b.tf ?? null), 1500)
          const asset = b.asset || market.activeAsset
          const timeframe = tf(b.tf ?? null)
          const bars = computeMslChartType(candles, String(b.script ?? ''), {}, 'mslchart:test', { asset, candlesFor: (t) => market.getCandles(asset, tf(t), 1500), partnerCandles: (a) => market.getCandles(a, timeframe, 1500) })
          return json(200, { ok: true, bars: bars.length, sample: bars.slice(-80) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/msl_indicator_test') {
        try {
          const b = body as { script?: string; asset?: string; tf?: string; params?: Record<string, number> }
          const script = String(b.script ?? '')
          const meta = readMslIndicatorMeta(script)
          if (!meta.ok) return json(400, { ok: false, error: meta.error })
          const candles = market.getCandles(b.asset || market.activeAsset, tf(b.tf ?? null), 1500)
          if (meta.meta.mode === 'live') return json(200, { ok: true, meta: meta.meta, live: true, series: { id: 'msl_test', name: meta.meta.title, category: meta.meta.category, pane: meta.meta.pane, params: {}, time: [], lines: [{ key: 'live', color: '#38bdf8', values: [] }] }, note: 'live indicator: it records while shown on a chart - save it, add it from the library, and values appear bar by bar' })
          const asset = b.asset || market.activeAsset
          const timeframe = tf(b.tf ?? null)
          const out = computeMslIndicator(candles, script, b.params ?? {}, 'mslind:test', { asset, candlesFor: (t) => market.getCandles(asset, tf(t), 1500), partnerCandles: (a) => market.getCandles(a, timeframe, 1500) })
          const nz = (v: number) => (Number.isFinite(v) ? v : null)
          return json(200, { ok: true, meta: meta.meta, series: { id: 'msl_test', name: meta.meta.title, category: meta.meta.category, pane: meta.meta.pane, params: Object.fromEntries(meta.meta.params.map((pp) => [pp.key, b.params?.[pp.key] ?? pp.default])), time: candles.map((c) => c.time), lines: out.lines.map((ln) => ({ key: ln.key, color: ln.color, style: ln.style, width: ln.width, values: ln.values.map(nz) })), markers: out.markers, hist: out.hist ? { values: out.hist.values.map(nz), color: out.hist.color } : undefined, levels: out.levels, bands: out.bands, fillBetween: out.fillBetween, zones: out.zones, draws: out.draws, barSec: TIMEFRAME_SECONDS[tf(b.tf ?? null)], note: out.note } })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // Script panels (see the GET section): save / delete / preview an unsaved one.
      if (path === '/script_panel_save') {
        try {
          return json(200, { ok: true, panel: kernel.context().use<ScriptPanelService>('scriptpanel').save(body as never) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/script_panel_live') {
        // POST /script_panel_live {id, tf?, inputs?, reset?} - the panel's live controls become its saved settings (so MSL `panels.*` readers follow them).
        try {
          const b = body as { id?: string; tf?: string; inputs?: Record<string, number | boolean | string>; reset?: boolean }
          return json(200, { ok: true, panel: kernel.context().use<ScriptPanelService>('scriptpanel').updateLive(String(b.id ?? ''), { tf: b.tf, inputs: b.inputs, reset: b.reset }) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/script_panel_delete') {
        try {
          return json(200, { ok: kernel.context().use<ScriptPanelService>('scriptpanel').remove(String(body.id ?? '')) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }
      if (path === '/script_panel_run') {
        try {
          const svc = kernel.context().use<ScriptPanelService>('scriptpanel')
          return json(200, svc.run(svc.draft(body), String(body.asset ?? market.activeAsset), { force: true }))
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /meta_strategy_test_script {script, asset, tf} - dry-run a
      // Meta Strategy Lab script against one pair WITHOUT saving it, for
      // the code editor's own "test" button (analytics/strategylang.ts).
      if (path === '/meta_strategy_test_script') {
        try {
          const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
          const tfv = tfStrict(String(body.tf ?? ''))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const testInputs = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? (body.inputs as Record<string, number | boolean | string>) : undefined
          return json(200, { ...meta.testScript(String(body.script ?? ''), asset, tfv, testInputs), ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /meta_strategy_backtest {script, asset, tf, candles?, expiryBars?,
      // warmupBars?, minConfidence?, payout?, expiryBarsList?} - Phase 9 of
      // the chart-engine expansion roadmap, extended in a post-roadmap
      // follow-up session with payout-aware settlement + multi-expiry
      // breakdowns (Section 11). Walks the script over this asset's own
      // recent closed-candle history (or a `candles` count the caller picks,
      // capped at 5000) and returns win/loss counts, win rate, and the
      // per-trade list. Pass `payout` (0..1) to also get per-trade `pnl`
      // plus `expectancy`/`maxDrawdown`/`netPnl` on the result (omit it and
      // those fields simply stay absent - never fabricated). Pass
      // `expiryBarsList` (an array of bar-counts-ahead) to additionally get
      // `byExpiry[]` - the SAME fired signals settled against each
      // requested horizon in one run (no re-evaluation). HONEST SCOPE (see
      // analytics/mslbacktest.ts's own header): only the candle-derived
      // primitives (ind.*/ohlc()/renko.*/pf.*/ha.*/rangebars.*/volumebars.*/
      // tpo.*/vp.*/linebreak.*/kagi.*/swing.*/dp.*/baseline.*/tickbar.*/
      // ivhv.*/nearExpiry.*, breakeven()/ev()/gate(), since()/streak())
      // replay faithfully; every bare verdict-source identifier (smc/
      // oracle/technical/tickOracle/nextExpiry/payout/baseline/
      // volumeProfile/deltaProfile/etc.) reads 'none' for the whole run
      // because this engine never calls the live service that produces a
      // verdict read at all, even for ones whose underlying namespace is
      // itself candle-derived - the response's own `unavailableSources`
      // field lists every one of them by name.
      // ---------- MSL replay + scan ----------
      // POST /msl_replay {script, asset, tf?='1m', fast?='5s', expirySec?=60, stepSec?=10, payout?, compare?} - replays the script over the ARCHIVED fast (5s) + trading-chart bars with a real clock
      // (analytics/mslbacktest.ts replayMslScript): timing.hold and risk.* run for real. compare:true also runs the SAME script with every hold acting at arm time (holdBypass) so the value of the wait is measured.
      if (path === '/msl_replay') {
        try {
          const tfv = tfStrict(String(body.tf ?? '1m'))
          const fastv = tfStrict(String(body.fast ?? '5s'))
          if (tfv === null || fastv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? body.fast ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
          const ok = (c: Candle) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v))
          const baseC = store.getCandlesArchive(asset, tfv, 6000).filter(ok)
          const fastC = store.getCandlesArchive(asset, fastv, 40000).filter(ok)
          if (fastC.length < 200) return json(200, { ok: false, asset, error: `only ${fastC.length} archived ${fastv} bars for ${asset} - need 200+. The kernel has to record fast bars first (export or wait).` })
          const opts = { fastTf: fastv, expirySec: Number(body.expirySec) || 60, stepSec: Number(body.stepSec) || 10, payout: body.payout !== undefined ? Number(body.payout) : 0.85, maxEvals: 20000 }
          const strip = (r: ReturnType<typeof replayMslScript>) => ({ ...r, trades: r.trades.slice(-200) })
          const main = replayMslScript(baseC, fastC, script, opts)
          const out: Record<string, unknown> = { ok: main.ok, asset, tf: tfv, fast: fastv, baseBars: baseC.length, result: strip(main) }
          if (body.compare) out.noWait = strip(replayMslScript(baseC, fastC, script, { ...opts, holdBypass: true }))
          return json(200, out)
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /msl_managed {script, asset, tf?='1m', bars?=3000, payout?, maxBars?, maxPositions?, slipAtr?} - MANAGED-TRADE backtest (analytics/mslbacktest.ts backtestMslManaged): the script's pos.stop / pos.target / pos.trail / pos.breakeven / pos.size / pos.max settings and
      // `exit when` / `hold until` rules are simulated on the candle series (stop before target on a double touch, gaps fill at the open). A SIMULATION - a fixed-expiry binary option cannot exit early at a price.
      if (path === '/msl_managed') {
        try {
          const tfv = tfStrict(String(body.tf ?? '1m'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
          const bars = Math.max(200, Math.min(6000, Math.round(Number(body.bars) || 3000)))
          const candles = store.getCandlesArchive(asset, tfv, bars).filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v)))
          if (candles.length < 100) return json(200, { ok: false, asset, error: `only ${candles.length} archived ${tfv} bars for ${asset}` })
          setLabFeeds(asset, script)
          const r = backtestMslManaged(candles, script, { barSeconds: TIMEFRAME_SECONDS[tfv], payout: body.payout !== undefined ? Number(body.payout) : 0.85, ...(body.maxBars ? { maxBars: Number(body.maxBars) } : {}), ...(body.maxPositions ? { maxPositions: Number(body.maxPositions) } : {}), ...(body.slipAtr ? { slipAtr: Number(body.slipAtr) } : {}) })
          return json(200, { ...r, asset, tf: tfv, bars: candles.length, trades: r.trades.slice(-200) })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /msl_draw {script, asset, tf?='1m', bars?=500} -> the chart overlays (draw.line / hline / zone / label / marker) a script produces at the latest closed bar. The script is run bar by bar over the recent history first,
      // so `var` state (a remembered level, a counter) is what it would be live. The chart's SCRIPT button calls this.
      if (path === '/msl_draw') {
        try {
          const tfv = tfStrict(String(body.tf ?? '1m'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const bars = Math.max(120, Math.min(1500, Math.round(Number(body.bars) || 500)))
          const candles = market.getCandlesDeep(asset, tfv, bars, true)
          if (!candles || candles.length < 80) return json(404, { ok: false, error: `no ${tfv} candles for ${asset}` })
          setLabFeeds(asset, script)
          const r = backtestMslManaged(candles, script, { warmupBars: Math.min(60, Math.floor(candles.length / 3)) })
          return json(200, { ok: r.ok, error: r.ok ? undefined : r.error, asset, tf: tfv, draws: r.draws ?? [], scriptErrors: r.scriptErrors, trades: r.trades.length, lastTime: candles[candles.length - 1].time, barSec: TIMEFRAME_SECONDS[tfv] })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /msl_scan {script, tf?='1m', expiryBars?=1, payout?, bars?=2500, assets?[]} - the SAME candle backtest on every asset's ARCHIVE (contiguous segments only, segments with |lag-1 autocorrelation| > 0.5 dropped as
      // feed artifacts), ranked by the Wilson 95% lower bound of the win rate. Shows WHERE a script works; with N assets some will look good by luck - read the lower bound and the halves, not the best row.
      if (path === '/msl_scan') {
        try {
          const tfv = tfStrict(String(body.tf ?? '1m'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const expiryBars = Math.max(1, Math.round(Number(body.expiryBars) || 1))
          const payout = body.payout !== undefined ? Math.min(0.99, Math.max(0.01, Number(body.payout))) : 0.85
          const be = 1 / (1 + payout)
          const bars = Math.max(300, Math.min(6000, Math.round(Number(body.bars) || 2500)))
          const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
          const wanted: string[] = Array.isArray(body.assets) && body.assets.length ? body.assets.map(String) : market.listAssets().map((a) => a.ticker)
          const list = wanted.slice(0, 60)
          const gap = TIMEFRAME_SECONDS[tfv] * 3
          const rows: { asset: string; bars: number; segments: number; trades: number; wins: number; winRate: number | null; wilsonLow: number; firstHalf: string; secondHalf: string; note?: string }[] = []
          let tw = 0, tn = 0
          let firstErr = ''
          for (const asset of list) {
            await new Promise((res) => setImmediate(res))
            const candles = store.getCandlesArchive(asset, tfv, bars).filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v)))
            if (candles.length < 200) continue
            const segs: Candle[][] = []
            let cur: Candle[] = []
            for (const c of candles) { if (cur.length && c.time - cur[cur.length - 1].time > gap) { segs.push(cur); cur = [] } cur.push(c) }
            segs.push(cur)
            let wins = 0, trades = 0, w1 = 0, n1 = 0, w2 = 0, n2 = 0, used = 0, dropped = 0
            for (const seg of segs) {
              if (seg.length < 150 + expiryBars + 5) continue
              // feed-artifact guard: an alternating (|ac1| > 0.5) segment is a data glitch, not a market
              const rets: number[] = []
              for (let i = 1; i < seg.length; i++) rets.push(seg[i].close - seg[i - 1].close)
              const mean = rets.reduce((a, b) => a + b, 0) / rets.length
              let num = 0, den = 0
              for (let i = 0; i < rets.length; i++) { den += (rets[i] - mean) ** 2; if (i) num += (rets[i] - mean) * (rets[i - 1] - mean) }
              if (den > 0 && Math.abs(num / den) > 0.5) { dropped++; continue }
              setLabFeeds(asset, script)
              const res = backtestMslScript(seg, script, { expiryBars, warmupBars: 150, runId: `scan:${asset}:${Date.now()}` })
              if (!res.ok) { firstErr = firstErr || (res.error ?? ''); continue }
              used++
              const mid = seg[Math.floor(seg.length / 2)].time
              for (const t of res.trades) {
                const tr = t as { win?: boolean; won?: boolean; time?: number; entryTime?: number }
                const won = tr.win ?? tr.won ?? false
                trades++; if (won) wins++
                if ((tr.time ?? tr.entryTime ?? 0) < mid) { n1++; if (won) w1++ } else { n2++; if (won) w2++ }
              }
            }
            const pct = (a: number, b: number): string => (b ? `${(a / b * 100).toFixed(1)}% (${a}/${b})` : '-')
            if (!trades && !used) { if (dropped) rows.push({ asset, bars: candles.length, segments: 0, trades: 0, wins: 0, winRate: null, wilsonLow: 0, firstHalf: '-', secondHalf: '-', note: `${dropped} segment(s) dropped as feed artifacts` }); continue }
            tw += wins; tn += trades
            rows.push({ asset, bars: candles.length, segments: used, trades, wins, winRate: trades ? wins / trades : null, wilsonLow: aiWilson(wins, trades), firstHalf: pct(w1, n1), secondHalf: pct(w2, n2), ...(dropped ? { note: `${dropped} segment(s) dropped as feed artifacts` } : {}) })
          }
          if (!rows.length && firstErr) return json(400, { ok: false, error: firstErr })
          rows.sort((a, b) => b.wilsonLow - a.wilsonLow)
          const trading = rows.filter((r) => r.trades >= 30)
          return json(200, {
            ok: true, tf: tfv, expiryBars, breakEven: be, assetsScanned: list.length, assetsWithData: rows.length,
            combined: { trades: tn, wins: tw, winRate: tn ? tw / tn : null, wilsonLow: aiWilson(tw, tn) },
            aboveBreakEven: trading.filter((r) => r.wilsonLow > be).map((r) => r.asset),
            rows,
            caution: `${trading.length} assets had 30+ trades; at 95% roughly 1 in 20 will clear any bar by luck. A row only matters if its lower bound beats break-even (${(be * 100).toFixed(1)}%) AND both halves agree.`,
            ts: Date.now(),
          })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // ---------- AI desk (analytics/mslai.ts): rides on the kernel's Copilot LLM config, no separate key ----------
      // POST /ai_analyze {asset, tf, question?} - free-form read of the pair's numeric snapshot (candles + mkt/adapt/learn reads).
      // POST /ai_vet {script, asset, tf, expiryBars?, payout?} - runs the script over the pair's ARCHIVE candles (no synthetic gap-fill), measures win rate vs
      // break-even with halves and a Wilson 95% bound, then asks the model to critique the script from that evidence ONLY. The numbers are measured; the critique is opinion.
      if (path === '/ai_analyze' || path === '/ai_vet') {
        try {
          const tfv = tfStrict(String(body.tf ?? '1m'))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
          const candles = store.getCandlesArchive(asset, tfv, 4000).filter((c) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v)))
          if (candles.length < 150) return json(400, { ok: false, error: `only ${candles.length} archived ${tfv} bars for ${asset} - need 150+` })
          if (path === '/ai_analyze') {
            const text = await aiAnalyze(candles, body.question !== undefined ? String(body.question) : undefined, `asset ${asset}`)
            return json(200, { ok: true, asset, tf: tfv, bars: candles.length, analysis: text, ts: Date.now() })
          }
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const expiryBars = Math.max(1, Math.round(Number(body.expiryBars) || 1))
          const payout = body.payout !== undefined ? Math.min(0.99, Math.max(0.01, Number(body.payout))) : 0.85
          const be = 1 / (1 + payout)
          // contiguous segments only: never evaluate across a data gap
          const gap = TIMEFRAME_SECONDS[tfv] * 3
          const segs: Candle[][] = []
          let cur: Candle[] = []
          for (const c of candles) {
            if (cur.length && c.time - cur[cur.length - 1].time > gap) { segs.push(cur); cur = [] }
            cur.push(c)
          }
          segs.push(cur)
          let wins = 0, trades = 0, w1 = 0, n1 = 0, w2 = 0, n2 = 0, err = ''
          const warmup = 150
          for (const seg of segs) {
            if (seg.length < warmup + expiryBars + 5) continue
            setLabFeeds(asset, script)
            const res = backtestMslScript(seg, script, { expiryBars, warmupBars: warmup, runId: `aivet:${Date.now()}` })
            if (!res.ok) { err = res.error ?? err; continue }
            const mid = seg[Math.floor(seg.length / 2)].time
            for (const t of res.trades) {
              const won = (t as { win?: boolean; won?: boolean }).win ?? (t as { won?: boolean }).won ?? false
              trades++; if (won) wins++
              const tt = (t as { time?: number; entryTime?: number }).time ?? (t as { entryTime?: number }).entryTime ?? 0
              if (tt < mid) { n1++; if (won) w1++ } else { n2++; if (won) w2++ }
            }
          }
          if (!trades && err) return json(400, { ok: false, error: err })
          const rate = trades ? wins / trades : null
          const low = aiWilson(wins, trades)
          const pct = (a: number, b: number): string => (b ? `${(a / b * 100).toFixed(1)}% (${a}/${b})` : 'no trades')
          const evidence = [
            `asset ${asset}, tf ${tfv}, expiry ${expiryBars} bar(s), ${candles.length} archived bars in ${segs.length} contiguous segment(s) (archive may include simulated-feed periods)`,
            `trades ${trades}, win rate ${rate === null ? 'n/a' : (rate * 100).toFixed(1) + '%'}, Wilson 95% lower bound ${(low * 100).toFixed(1)}%, break-even at payout ${(payout * 100).toFixed(0)}% = ${(be * 100).toFixed(1)}%`,
            `first half ${pct(w1, n1)}; second half ${pct(w2, n2)}`,
            `no parameters were fitted by the backtest; any thresholds in the script were chosen by its author`,
          ].join('\n')
          const critique = await aiVet(script, evidence)
          return json(200, { ok: true, asset, tf: tfv, trades, wins, winRate: rate, wilsonLow: low, breakEven: be, firstHalf: { n: n1, wins: w1 }, secondHalf: { n: n2, wins: w2 }, evidence, critique, ts: Date.now() })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // smt.* / xp.* / pair.*: the other pairs' candles (same timeframe, same depth), loaded up front; each evaluated bar only sees what had already happened. The evaluated pair may name itself.
      const loadPartners = async (script: string, asset: string, tfv: Timeframe, own: Candle[], count: number): Promise<Record<string, Candle[]> | undefined> => {
        const names = pairsNeeded(script, asset)
        if (!names.length) return undefined
        // "BINANCE:BTCUSD" / "BINANCE:BTCUSD:BUY": Binance's own minutes over the same stretch (see binancehistory.ts)
        const partner = async (p: string): Promise<Candle[]> => { const bn = parseBinanceName(p), gx = parseGexName(p); return p === asset ? own : gx ? await gexHistory().bars(gx, own.map((c) => c.time), TIMEFRAME_SECONDS[tfv]) : bn ? (own.length ? await binanceHistory().between(bn, TIMEFRAME_SECONDS[tfv], own[0].time, own[own.length - 1].time) : []) : market.getCandlesDeep(p, tfv, count, true) }
        const all = Object.fromEntries(await Promise.all(names.map(async (p) => [p, await partner(p)] as const)))
        const empty = names.filter((p) => all[p].length < 40)
        if (empty.length) throw new Error(`this script also reads ${empty.join(', ')}, which has no recorded ${tfv} candles - check the ticker, or download its history first`)
        return all
      }

      // POST /replay_run {source, asset, tf, candles?, expiryBars?|expiryMin?, payout?, warmupBars?} - Replay Lab: resolve ANY source (script / saved strategy / built-in strategy / indicator rule / candle pattern) to
      // one MSL script, backtest it on the last N closed candles and hand back the candles + every trade (signal bar, entry, settle bar) so the browser can replay it candle by candle. Same engine as /meta_strategy_backtest.
      if (path === '/replay_run') {
        try {
          const tfv = tfStrict(String(body.tf ?? ''))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
          const rs = resolveReplaySource(body.source as ReplaySource, { getSaved: (id) => { const sp = meta.get(id); return sp ? { name: sp.name, script: (sp as { script?: string }).script } : null } })
          if (!rs.ok) return json(400, { ok: false, error: rs.error })
          const script = rs.script
          if (/\blive\s*\(\s*\)|\bbinance\s*\.\s*live\b|\bnow(?:Volume|Buy|Sell|Delta|DeltaPct|Trades|Poc|Open|High|Low)\s*\(|\bage\s*\(\s*\)/.test(script)) return json(200, { ok: false, error: `'${rs.label}' reads the bar that is still forming (live() / age() / now*()), which only exists in the live Omni Trader - a replay only has closed candles, so it cannot be replayed. Pick another strategy, or remove those live reads.` })
          const candleCount = Math.max(100, Math.min(40000, Math.round(Number(body.candles) || 1500)))
          const bn = parseBinanceName(asset) // BINANCE:BTCUSD@90 = Binance's candles, the window that ended 90 days ago
          if (bn && TIMEFRAME_SECONDS[tfv] < 60) return json(400, { ok: false, error: 'Binance history starts at 1 minute candles' })
          const candles: Candle[] = bn ? await binanceHistory().window(bn, TIMEFRAME_SECONDS[tfv], candleCount) : market.getCandlesDeep(asset, tfv, candleCount, true)
          const barSec = TIMEFRAME_SECONDS[tfv]
          const warm = body.warmupBars !== undefined ? Math.max(1, Math.round(Number(body.warmupBars))) : 60
          const pay = body.payout !== undefined ? Math.max(0, Number(body.payout)) : 0.85
          const hasScriptExpiry = /^\s*expiry\s*=/m.test(script)
          // EXPIRY IS TIME, never "bars": N minutes settle exactly N minutes after the signal bar's close on any chart timeframe.
          //   expiryMin (explicit)  -> every trade uses it
          //   else the script's own `expiry = <minutes>` (scripts / saved strategies), else fallbackExpiryMin / the source's default
          const explicitMin = body.expiryMin !== undefined && Number.isFinite(Number(body.expiryMin)) ? Math.max(1, Math.min(600, Number(body.expiryMin))) : body.expiryBars !== undefined ? Math.max(1, Math.min(600, (Number(body.expiryBars) * barSec) / 60)) : undefined
          const fallbackMin = body.fallbackExpiryMin !== undefined && Number.isFinite(Number(body.fallbackExpiryMin)) ? Math.max(1, Math.min(600, Number(body.fallbackExpiryMin))) : rs.expiryBars ? Math.max(1, (rs.expiryBars * barSec) / 60) : Math.max(1, (3 * barSec) / 60)
          const useScriptExpiry = explicitMin === undefined && hasScriptExpiry
          // finer prices for exits that fall inside a chart bar (1 minute candles); the chart's own bar closes cover the rest
          const spanSec = candles.length ? candles[candles.length - 1].time + barSec - candles[0].time : 0
          const maxExpMin = explicitMin ?? (useScriptExpiry ? 60 : fallbackMin)
          const fine: Candle[] = barSec > 60 && bn ? await binanceHistory().between(bn, 60, candles[0]?.time ?? 0, (candles[candles.length - 1]?.time ?? 0) + barSec + maxExpMin * 60) : barSec > 60 ? market.getCandlesDeep(asset, '1m' as Timeframe, Math.min(40000, Math.ceil(spanSec / 60) + Math.ceil(maxExpMin) + 5), true) : []
          // REGIME FILTER: keep only signals whose signal bar was in a wanted regime (up / down / range / reverse); the label of a bar uses candles up to that bar only
          const rf = cleanRegimeSlice(body.regimeFilter)
          const rmask = rf ? regimeMask(candles, rf) : null
          const regimeKeep = (t: { index?: number; time?: number }): boolean => {
            if (!rmask) return true
            const ix = typeof t.index === 'number' ? t.index : candles.findIndex((c) => c.time === t.time)
            return ix >= 0 && rmask[ix] === 1
          }
          const done = (r0: { ok: boolean; error?: string; trades: { expirySec?: number }[]; barsEvaluated?: number; unavailableSources?: string[] }, script2: string) => { const r = rmask ? { ...r0, trades: (r0.trades as { index?: number; time?: number; expirySec?: number }[]).filter(regimeKeep) } : r0
            // tradingHours: true = drop the trades IQ would not have sold (outside the instrument's hours, or ending after them)
            const hrs = body.tradingHours === true ? tradingHours(asset) : null
            const all = r.trades as { time?: number; expirySec?: number }[]
            const kept = hrs ? all.filter((t) => t.time === undefined || insideHours(hrs, t.time + barSec, t.time + barSec + (t.expirySec ?? maxExpMin * 60))) : all
            return json(200, {
            ...(hrs ? { hours: { open: hrs.text, dropped: all.length - kept.length } } : {}),
            ...(rf && rmask ? { regimeFilter: { wants: rf.wants, skipped: r0.trades.length - r.trades.length } } : {}),
            ok: r.ok, error: r.error, asset, tf: tfv, label: rs.label, script: script2, barSeconds: barSec,
            expiryMin: explicitMin ?? null, scriptExpiry: useScriptExpiry, fineBars: fine.length, warmupBars: warm, payout: pay,
            unavailableSources: r.unavailableSources ?? [], barsEvaluated: r.barsEvaluated,
            candles: candles.map((c) => [c.time, c.open, c.high, c.low, c.close]),
            trades: kept, ts: Date.now(),
          }) }
          if (rs.native) {
            const nat = runNativeReplay(candles, fine, asset, tfv, rs.native, explicitMin ?? fallbackMin, pay, warm)
            if (!nat.ok) return json(200, { ok: false, error: nat.error })
            return done({ ok: true, trades: nat.trades, barsEvaluated: nat.barsEvaluated }, '# native replay - this source runs on its own engine, not an MSL script')
          }
          // BID / ASK SCRIPTS (tick.bought / sold / chase / spread ...): they decide inside the bar from the broker's quotes, so they are replayed on the RECORDED ticks every 5 s, the way a live trader polls them.
          if (LAB_QUOTE_RE.test(script)) {
            const all = kernel.context().use<{ getTicksArchive: (a: string, l: number, since?: number) => MslTick[] }>('storeRaw').getTicksArchive(asset, 2_000_000, candles.length ? candles[0].time * 1000 : undefined)
            const firstQ = all.findIndex((t) => t.bid != null && t.ask != null)
            const ticks = firstQ < 0 ? [] : all.slice(firstQ)
            const hours = ticks.length ? (ticks[ticks.length - 1].ts - ticks[0].ts) / 3_600_000 : 0
            if (hours < 0.5) return json(200, { ok: false, error: `this script reads bid / ask, which can only be replayed on recorded quotes: ${ticks.length ? `only ${Math.round(hours * 60)} minutes` : 'none'} recorded for ${asset} in this window. Recording runs while the pair is charted or traded - come back once at least half an hour is saved (a useful test needs days).` })
            const expMin = explicitMin ?? fallbackMin
            const ropts = { fastTf: '5s', expirySec: Math.round(expMin * 60), scriptExpiry: useScriptExpiry, stepSec: 5, payout: pay, warmupBars: warm, maxEvals: 80000, ticks, inputs: body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? (body.inputs as Record<string, number | boolean | string>) : undefined }
            // crowd / Binance / library reads live on the main thread only
            const pure = !/\bind\s*\.\s*(?:mood|moodFx|chart|drawing|drawn)\b|\b(?:binance|otc|ai|ff|mfb)\s*\./.test(script) && !labNeedsMain(script)
            const rr = await runHeavy<ReturnType<typeof replayMslScript>>({ label: 'msl-tick-replay', fn: 'mslReplay', args: [candles, [], script, ropts], offload: pure, inline: () => replayMslScript(candles, [], script, ropts) })
            if (!rr.ok) return json(200, { ok: false, error: rr.error ?? 'replay failed' })
            if (!rr.trades.length && rr.scriptError) return json(200, { ok: false, error: `the script raised an error in the replay: ${rr.scriptError}` })
            const idxByTime = new Map<number, number>(); candles.forEach((c, i) => idxByTime.set(c.time, i))
            const trades3 = rr.trades.map((t) => {
              const open = Math.floor(t.time / barSec) * barSec - barSec
              const index = idxByTime.get(open), ex = t.expirySec ?? Math.round(expMin * 60)
              return index === undefined ? null : { index, time: open, direction: t.direction, confidence: t.confidence, entry: t.entry, exit: t.exit, win: t.win, expiryBars: Math.max(1, Math.round(ex / barSec)), expirySec: ex, exitTime: Math.round(t.time + ex) }
            }).filter((t) => t !== null)
            return done({ ok: true, trades: trades3 as never, barsEvaluated: rr.evals }, script)
          }
          // timing.hold / sage / limit watch price in the seconds AFTER a signal - candles cannot say what happened there, so such a script is replayed on the archived 5s bars with a real clock
          // (the same engine as /msl_replay). Entries happen mid-bar, at the moment the wait is confirmed; the trade is drawn on the chart bar it entered in, settled exactly `expiry` later.
          if (/\btiming\s*\.\s*(?:hold|sage|limit)\s*\(/.test(script)) {
            const store = kernel.context().use<{ getCandlesArchive: (a: string, t: string, n: number) => Candle[] }>('storeRaw')
            const okc = (c: Candle) => c && [c.time, c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v))
            const fastC = store.getCandlesArchive(asset, '5s', 40000).filter(okc)
            if (fastC.length < 200) return json(200, { ok: false, error: `this script waits seconds after its signal (timing.hold), which needs the archived 5s bars - only ${fastC.length} exist for ${asset}. The kernel has to record 5s bars first (leave it running on this pair for a while).` })
            const expMin = explicitMin ?? fallbackMin
            const rr = replayMslScript(candles, fastC, script, { fastTf: '5s', expirySec: Math.round(expMin * 60), stepSec: 10, payout: pay, warmupBars: warm, maxEvals: 20000 })
            if (!rr.ok) return json(200, { ok: false, error: rr.error ?? 'replay failed' })
            const idxByTime = new Map<number, number>(); candles.forEach((c, i) => idxByTime.set(c.time, i))
            const trades2 = rr.trades.map((t) => { const open = Math.floor(t.time / barSec) * barSec - barSec; const index = idxByTime.get(open); return index === undefined ? null : { index, time: open, direction: t.direction, confidence: t.confidence, entry: t.entry, exit: t.exit, win: t.win, expiryBars: Math.max(1, Math.round(expMin * 60 / barSec)), expirySec: Math.round(expMin * 60), exitTime: Math.round(t.time + expMin * 60) } }).filter((x): x is NonNullable<typeof x> => x !== null)
            return done({ ok: true, trades: trades2 as never, barsEvaluated: rr.evals }, script)
          }
          const mslOpts: Parameters<typeof backtestMslScript>[2] = {
            asset, expiryBars: 1, barSeconds: barSec, partners: await loadPartners(script, asset, tfv, candles, candleCount),
            scriptExpiry: useScriptExpiry ? { barSeconds: 60, maxBars: 1, rawMinutes: true } : undefined,
            warmupBars: warm, payout: pay,
            inputs: body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? (body.inputs as Record<string, number | boolean | string>) : undefined,
          }
          const feedless = !LAB_TICK_RE.test(script) && !LAB_FAST_RE.test(script) && !/\b(?:binance|otc|ai)\s*\./.test(script) && !labNeedsMain(script)
          const result = await runHeavy<ReturnType<typeof backtestMslScript>>({ label: 'msl-backtest', fn: 'mslBacktest', args: [candles, script, mslOpts], offload: feedless, inline: () => { setLabFeeds(asset, script); try { return backtestMslScript(candles, script, mslOpts) } finally { clearLabFeeds() } } })
          // the backtester only found the SIGNALS (settled 1 bar ahead); settle them at the exact expiry
          const sigs = result.trades.map((t) => ({ index: t.index, direction: t.direction, confidence: t.confidence, expirySec: Math.round((explicitMin ?? (useScriptExpiry && t.expiryBars ? t.expiryBars : fallbackMin)) * 60) }))
          const trades = settleExact(candles, barSec, fine, sigs, false)
          return done({ ok: result.ok, error: result.error, trades, barsEvaluated: result.barsEvaluated, unavailableSources: result.unavailableSources }, script)
        } catch (err) {
          return heavyErr(err)
        }
      }

      // POST /replay_rules {asset, tf, ind, candles?} - the Fuzz Lab scenarios that exist for one Indicator Lab indicator on this pair's candles (cross a level, breakout, re-entry, turn ...), with the default settings
      if (path === '/replay_rules') {
        try {
          const tfv = tfStrict(String(body.tf ?? ''))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const candles = market.getCandlesDeep(asset, tfv, Math.max(300, Math.min(3000, Math.round(Number(body.candles) || 1500))), true)
          const pr = labPrepare(candles, String(body.ind ?? ''), new Map(), 3000, { depth: 2 })
          if (!pr.ok) return json(200, { ok: false, error: pr.why ?? 'this indicator has no usable rule' })
          return json(200, { ok: true, name: pr.name, variants: pr.variants.slice(0, 6), rules: pr.rules.filter((r) => r.rule !== 'state') })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      if (path === '/meta_strategy_backtest') {
        try {
          const tfv = tfStrict(String(body.tf ?? ''))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const candleCount = Math.max(100, Math.min(40000, Math.round(Number(body.candles) || 1500)))
          const candles = market.getCandlesDeep(asset, tfv, candleCount, true)
          const partners = await loadPartners(script, asset, tfv, candles, candleCount)
          const mslOpts: Parameters<typeof backtestMslScript>[2] = { asset,
            partners,
            // scriptExpiry: true -> settle each fire against the script's own `expiry = <minutes>` (converted to bars of this tf); scriptExpiryMaxBars caps the history reserved for it (default 15)
            scriptExpiry: body.scriptExpiry === true ? { barSeconds: TIMEFRAME_SECONDS[tfv], maxBars: body.scriptExpiryMaxBars !== undefined ? Number(body.scriptExpiryMaxBars) : undefined } : undefined,
            expiryBars: body.expiryBars !== undefined ? Math.max(1, Math.round(Number(body.expiryBars))) : undefined,
            warmupBars: body.warmupBars !== undefined ? Math.max(1, Math.round(Number(body.warmupBars))) : undefined,
            minConfidence: body.minConfidence !== undefined ? Math.max(0, Math.min(100, Number(body.minConfidence))) : undefined,
            ...planAndTime(body),
            barSeconds: TIMEFRAME_SECONDS[tfv],
            payout: body.payout !== undefined ? Math.max(0, Number(body.payout)) : undefined,
            expiryBarsList: Array.isArray(body.expiryBarsList) ? body.expiryBarsList.map((n: unknown) => Math.max(1, Math.round(Number(n)))).filter((n: number) => Number.isFinite(n)) : undefined,
            // out-of-sample split (loose-threads-backtesting sweep, closing
            // the sole item left in the entire roadmap-plus-sweeps backlog)
            // - a trailing window's own breakdown, so a caller can see
            // whether the edge holds on bars nobody looked at while writing
            // the script. See analytics/mslbacktest.ts#MslBacktestOpts's own
            // doc comment on outOfSampleBars for exactly what this is.
            outOfSampleBars: body.outOfSampleBars !== undefined ? Math.max(1, Math.round(Number(body.outOfSampleBars))) : undefined,
            // `inputs` = the values for the script's input statements (e.g. a slot's edits), so the backtest runs the SAME settings the slot trades with
            inputs: body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? (body.inputs as Record<string, number | boolean | string>) : undefined,
          }
          // worker thread when the script needs no live feeds (no tick / fast-bar / Binance / OTC reads): the kernel stays responsive; otherwise one at a time under the time budget
          const feedless = !LAB_TICK_RE.test(script) && !LAB_FAST_RE.test(script) && !/\b(?:binance|otc|ai)\s*\./.test(script) && !labNeedsMain(script)
          let wantsTicks = false
          const result = await runHeavy<ReturnType<typeof backtestMslScript>>({ label: 'msl-backtest', fn: 'mslBacktest', args: [candles, script, mslOpts], offload: feedless, inline: () => { wantsTicks = setLabFeeds(asset, script); try { return backtestMslScript(candles, script, mslOpts) } finally { clearLabFeeds() } } })
          return json(200, { ...result, asset, tf: tfv, candlesUsed: candles.length, ...(wantsTicks ? { tickCoverage: getBacktestTickCoverage() ?? null } : {}), ts: Date.now() })
        } catch (err) {
          return heavyErr(err)
        }
      }

      // POST /meta_strategy_backtest_walkforward {script, asset, tf,
      // candles?, folds?, expiryBars?, warmupBars?, minConfidence?,
      // payout?} - loose-threads-backtesting sweep (closing the
      // walk-forward item). Same engine as /meta_strategy_backtest, one
      // evaluation pass, partitioned into `folds` (default 5) contiguous
      // chronological slices so a caller can see whether an edge holds up
      // consistently ACROSS TIME rather than being carried by one lucky
      // stretch. Returns {overall, folds: [{foldIndex, fromIndex, toIndex,
      // fromTime, toTime, trades, wins, losses, winRate, avgConfidence,
      // expectancy?, netPnl?}], winRateStdDev, barsEvaluated,
      // unavailableSources} - same HONEST SCOPE as the plain backtest
      // above (see analytics/mslbacktest.ts's own header).
      if (path === '/meta_strategy_backtest_walkforward') {
        try {
          const tfv = tfStrict(String(body.tf ?? ''))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const asset = String(body.asset ?? market.activeAsset)
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const candleCount = Math.max(100, Math.min(5000, Math.round(Number(body.candles) || 1500)))
          const candles = market.getCandlesDeep(asset, tfv, candleCount, true)
          let wantsTicksW = false
          const wfOptsM: Parameters<typeof backtestMslScriptWalkForward>[2] = {
            folds: body.folds !== undefined ? Math.max(1, Math.round(Number(body.folds))) : undefined,
            scriptExpiry: body.scriptExpiry === true ? { barSeconds: TIMEFRAME_SECONDS[tfv], maxBars: body.scriptExpiryMaxBars !== undefined ? Number(body.scriptExpiryMaxBars) : undefined } : undefined,
            expiryBars: body.expiryBars !== undefined ? Math.max(1, Math.round(Number(body.expiryBars))) : undefined,
            warmupBars: body.warmupBars !== undefined ? Math.max(1, Math.round(Number(body.warmupBars))) : undefined,
            minConfidence: body.minConfidence !== undefined ? Math.max(0, Math.min(100, Number(body.minConfidence))) : undefined,
            payout: body.payout !== undefined ? Math.max(0, Number(body.payout)) : undefined,
          }
          const result = await runHeavy<ReturnType<typeof backtestMslScriptWalkForward>>({ label: 'msl-walkforward', fn: 'mslWalkForward', args: [], offload: false, inline: () => { wantsTicksW = setLabFeeds(asset, script); try { return backtestMslScriptWalkForward(candles, script, wfOptsM) } finally { clearLabFeeds() } } })
          return json(200, { ...result, asset, tf: tfv, candlesUsed: candles.length, ...(wantsTicksW ? { tickCoverage: getBacktestTickCoverage() ?? null } : {}), ts: Date.now() })
        } catch (err) {
          return heavyErr(err)
        }
      }

      // POST /meta_strategy_backtest_crossasset {script, assets: string[],
      // tf, candles?, expiryBars?, warmupBars?, minConfidence?, payout?} -
      // loose-threads-backtesting sweep (closing the cross-asset item).
      // Runs the SAME script, independently, against each named asset's
      // own candle history through the plain backtest engine, then pools
      // every asset's own already-settled trades into `combined` - the
      // "does this edge generalize, or is it one pair's own quirk" check.
      // Returns {perAsset: [{asset, result}], combined,
      // winRateStdDevAcrossAssets}. An asset with too little history or a
      // bad asset name still gets its own `perAsset` entry with
      // result.ok:false/error, never silently dropped from the list.
      if (path === '/meta_strategy_backtest_crossasset') {
        try {
          const tfv = tfStrict(String(body.tf ?? ''))
          if (tfv === null) return json(400, { ok: false, error: tfErr(String(body.tf ?? '')) })
          const script = String(body.script ?? '')
          if (!script.trim()) return json(400, { ok: false, error: 'script is required' })
          const assetsReq = Array.isArray(body.assets) ? body.assets.map((a: unknown) => String(a)).filter((a: string) => a.trim()) : []
          if (!assetsReq.length) return json(400, { ok: false, error: 'assets (non-empty string array) is required' })
          const candleCount = Math.max(100, Math.min(5000, Math.round(Number(body.candles) || 1500)))
          const assetCandles: Record<string, ReturnType<typeof market.getCandlesDeep>> = {}
          for (const a of assetsReq) assetCandles[a] = market.getCandlesDeep(a, tfv, candleCount, true)
          const feeds: Record<string, { ticks?: { ts: number; price: number }[]; fast?: Record<string, Candle[]> }> = {}
          for (const a of assetsReq) { const f = labFeedsFor(a, script); if (f.ticks || f.fast) feeds[a] = f }
          clearLabFeeds()
          const xaOpts: Parameters<typeof backtestMslScriptCrossAsset>[2] = {
            expiryBars: body.expiryBars !== undefined ? Math.max(1, Math.round(Number(body.expiryBars))) : undefined,
            warmupBars: body.warmupBars !== undefined ? Math.max(1, Math.round(Number(body.warmupBars))) : undefined,
            minConfidence: body.minConfidence !== undefined ? Math.max(0, Math.min(100, Number(body.minConfidence))) : undefined,
            payout: body.payout !== undefined ? Math.max(0, Number(body.payout)) : undefined,
          }
          const result = await runHeavy<ReturnType<typeof backtestMslScriptCrossAsset>>({ label: 'msl-crossasset', fn: 'mslCrossAsset', args: [], offload: false, inline: () => { try { return backtestMslScriptCrossAsset(assetCandles, script, xaOpts, feeds) } finally { clearLabFeeds() } } })
          return json(200, { ...result, tf: tfv, ts: Date.now() })
        } catch (err) {
          return heavyErr(err)
        }
      }

      if (path === '/meta_strategy_delete') {
        const meta = kernel.context().use<MetaStrategyService>('metaStrategy')
        return json(200, meta.remove(String(body.id ?? '')))
      }

      // ---------- AI Trader (LLM-reasoned opportunity-scan trader) ----------
      // POST /ai_trader_config - patch-whatever-fields-are-present, same
      // contract as /autotrader_config and /meta_trader_config.
      if (path === '/ai_trader_config') {
        try {
          const ai = kernel.context().use<AiTraderService>('aiTrader')
          const cfg = ai.configure(body as Record<string, never>)
          return json(200, { ok: true, config: cfg })
        } catch (err) {
          return json(400, { ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      }

      // POST /ai_trader_run_now - manual trigger (testing, or "decide now"
      // from the UI) instead of waiting out the real interval.
      if (path === '/ai_trader_run_now') {
        const ai = kernel.context().use<AiTraderService>('aiTrader')
        const out = await ai.runNow()
        return json(out.ok ? 200 : 400, out)
      }

      // POST /ai_trader_clear_decisions - wipes the decision log (the UI's
      // "clear" button on the AI Trader panel's history). Leaves config and
      // running state untouched - mirrors how /ai_trader_run_now only ever
      // touches the log, not the config.
      if (path === '/ai_trader_clear_decisions') {
        const ai = kernel.context().use<AiTraderService>('aiTrader')
        ai.clearDecisions()
        return json(200, { ok: true })
      }

      if (path === '/lab_delete') {
        const lab = kernel.context().use<StrategyLabService>('lab')
        return json(200, lab.remove(String(body.id ?? '')))
      }

      if (path === '/lab_delete_all') {
        const lab = kernel.context().use<StrategyLabService>('lab')
        return json(200, lab.removeAll())
      }

      if (path === '/lab_relearn') {
        const lab = kernel.context().use<StrategyLabService>('lab')
        return json(200, lab.relearnOne(String(body.id ?? '')))
      }

      // ---------- discovery control ----------

      if (path === '/screener2_config') {
        const scr = kernel.context().use<Screener2Service>('screener2')
        return json(200, scr.configure(body as Parameters<typeof scr.configure>[0]))
      }

      if (path === '/screener_config') {
        const scr = kernel.context().use<ScreenerService>('screener')
        return json(200, scr.configure(body as Parameters<typeof scr.configure>[0]))
      }

      if (path === '/alert_rule_save') {
        const rules = kernel.context().use<AlertRulesService>('alertrules')
        return json(200, rules.saveRule(body as Record<string, never>))
      }

      if (path === '/alert_rule_toggle') {
        const rules = kernel.context().use<AlertRulesService>('alertrules')
        return json(200, rules.toggleRule(String(body.id ?? ''), body.enabled === undefined ? undefined : Boolean(body.enabled)))
      }

      if (path === '/alert_rule_delete') {
        const rules = kernel.context().use<AlertRulesService>('alertrules')
        return json(200, rules.deleteRule(String(body.id ?? '')))
      }

      // ---------- sentinel control ----------

      if (path === '/sentinel_config') {
        const sen = kernel.context().use<SentinelService>('sentinel')
        return json(200, { ok: true, config: sen.configure(body as Partial<SentinelConfig>) })
      }

      if (path === '/sentinel_ack') {
        const sen = kernel.context().use<SentinelService>('sentinel')
        const b = body.breaker === 'daily' || body.breaker === 'drawdown' ? body.breaker : undefined
        return json(200, sen.ack(b))
      }

      // Unconditional reset: clears both breakers AND rebaselines the
      // drawdown high-water mark to current equity, so a still-breached
      // condition (the normal "ack did nothing" complaint - see
      // SentinelService.forceReset()'s own doc comment) can't immediately
      // re-trip it. Distinct from /sentinel_ack, which only waives a
      // breach that has already genuinely cleared.
      if (path === '/sentinel_force_reset') {
        const sen = kernel.context().use<SentinelService>('sentinel')
        return json(200, sen.forceReset())
      }

      if (path === '/panic') {
        const sen = kernel.context().use<SentinelService>('sentinel')
        return json(200, sen.panic({ killSwitch: Boolean(body.killSwitch) }))
      }

      // ---------- adaptive gate control ----------

      if (path === '/adaptive_config') {
        const ad = kernel.context().use<AdaptiveService>('adaptive')
        return json(200, { ok: true, config: ad.configure(body as Partial<AdaptiveConfig>) })
      }

      // ---------- watchdog control ----------

      if (path === '/watchdog_config') {
        const wd = kernel.context().use<WatchdogService>('watchdog')
        return json(200, { ok: true, config: wd.configure(body as Partial<WatchdogConfig>) })
      }

      if (path === '/watchdog_ack') {
        const wd = kernel.context().use<WatchdogService>('watchdog')
        return json(200, wd.ack(body.botId ? String(body.botId) : undefined))
      }

      if (path === '/watchdog_baseline') {
        const wd = kernel.context().use<WatchdogService>('watchdog')
        return json(200, wd.setBaseline(String(body.botId ?? ''), Number(body.expectedWinRatePct ?? 0)))
      }

      // ---------- archive control ----------

      if (path === '/archive_prune') {
        const store = kernel.context().use<{ pruneArchive: (cap: number, perTf?: Record<string, number>) => number }>('storeRaw')
        const cap = Math.max(200, Math.min(Number(body.cap ?? 4000), 40000))
        return json(200, { ok: true, cap, removed: store.pruneArchive(cap, body.cap === undefined ? ARCHIVE_CAPS : {}) })
      }

      // POST /history_fill {assets: ["EURUSD"], days?: 30} | {cancel: true} - downloads older 1m candles from IQ into the archive, in the background. GET /history_fill shows progress.
      if (path === '/history_fill') {
        if (body.cancel === true) { market.cancelHistory(); return json(200, { ok: true, ...market.historyStatus() }) }
        const r = market.startHistory(Array.isArray(body.assets) ? body.assets.map(String) : [], Number(body.days ?? 30), String(body.tf ?? '1m'))
        return json(200, r.ok ? { ok: true, ...market.historyStatus() } : r)
      }
    }

    return json(404, { ok: false, error: `no route: ${req.method} ${path}` })
  } catch (err) {
    return json(500, { ok: false, error: (err as Error).message })
  }

  function store_list(status?: 'open' | 'closed'): unknown[] {
    const store = kernel.context().use<{ listPositions: (s?: 'open' | 'closed', l?: number) => unknown[] }>('storeRaw')
    return store.listPositions(status, 200)
  }
})

const io = new Server(httpServer, {
  // engine.io claims the realtime path and plain REST falls through to the
  // handler above. addTrailingSlash:false makes the path check a slash-less
  // prefix match, so BOTH '/socket.io/?EIO=4…' and '/socket.io?EIO=4…' are
  // accepted - proxies that normalize the trailing slash (e.g. Next's
  // trailing-slash 308 in front of :3000) would otherwise 404 the handshake
  // and leave the OS feed stuck on "reconnecting…".
  addTrailingSlash: false,
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingTimeout: 60000,
  pingInterval: 25000,
})

io.on('connection', (socket) => {
  console.log(`[ws] client connected: ${socket.id}`)
  socket.on('subscribe', ({ asset, tf }: { asset?: string; tf?: string }) => {
    for (const room of socket.rooms) {
      if (room.startsWith('feed:')) socket.leave(room)
    }
    socket.join('feed:global')
    if (asset && tf) socket.join(`feed:${asset}:${tf}`)
  })
  socket.on('ping-msg', (data) => socket.emit('pong-msg', data))
  socket.on('disconnect', () => console.log(`[ws] client gone: ${socket.id}`))
})

// forward kernel events: candles room-scoped by asset+tf, everything else global
const ctx = kernel.context()
ctx.bus.on('tick', (p) => io.to('feed:global').emit('tick', p))
ctx.bus.on('candle', (p) => io.to(`feed:${p.asset}:${p.tf}`).emit('candle', p))
ctx.bus.on('positionOpened', (p) => io.to('feed:global').emit('positionOpened', p))
ctx.bus.on('positionClosed', (p) => io.to('feed:global').emit('positionClosed', p))
ctx.bus.on('account', (p) => io.to('feed:global').emit('account', p))
ctx.bus.on('alert', (p) => {
  const store = ctx.use<{ recordAlert: (l: string, m: string, t: number) => void }>('storeRaw')
  store.recordAlert(p.level, p.message, p.ts)
  io.to('feed:global').emit('alert', p)
})

kernel.start().then(() => {
  httpServer.listen(PORT, () => {
    console.log(`[trading-core] IQAIR//OS kernel listening on :${PORT}`)
    console.log(
      `[trading-core] P0 security: token auth ${KERNEL_TOKEN ? 'ON (REST requires the kernel token)' : 'OFF - open REST surface, set KERNEL_TOKEN to lock down'} | rate limit ${RATE_CAPACITY} burst / ${RATE_REFILL_PER_SEC}/s per IP | audit -> data/audit.jsonl`
    )
  })
  // Boot-time source restore: the PERSISTED account source decides what the
  // OS resumes as. Paper stays on the sim feed even when the sidecar holds a
  // warm session (credentials no longer hijack paper); a persisted IQ source
  // re-adopts the session without re-entering credentials.
  setTimeout(() => {
    const exec = kernel.context().use<ExecutionService>('execution')
    void exec.restoreSource().then(() => {
      console.log(`[trading-core] boot source restore done - source=${exec.accountSource} feed=${kernel.context().use<MarketDataService>('market').mode}`)
    })
  }, 2000)
}).catch((err) => {
  console.error('[trading-core] kernel boot failed:', err)
  process.exit(1)
})
