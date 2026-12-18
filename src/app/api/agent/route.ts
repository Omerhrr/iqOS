import { NextRequest, NextResponse } from 'next/server'
import { chatComplete, enabledProviders, type ChatMessage } from '@/lib/llm'
import { AI_LEARNING_AGENT_KNOWLEDGE, AI_TRADER_KNOWLEDGE, META_STRATEGY_MSL_KNOWLEDGE, MSL_SYNTAX_CORE_KNOWLEDGE, MSL_RAW_PRIMITIVES_KNOWLEDGE, MSL_MODEL_NAMESPACES_KNOWLEDGE, BRAIN_TRADER_KNOWLEDGE, FF_FEED_KNOWLEDGE, SCRIPT_PANEL_KNOWLEDGE, INDICATOR_STUDIO_KNOWLEDGE, DRAWING_STUDIO_KNOWLEDGE } from '@/lib/copilotKnowledge'

// IQAIR//OS - Copilot v2: a streaming agent harness.
// The LLM drives the trading-core kernel through a 20-tool loop and the run is
// streamed to the client as SSE events (say / tool_start / tool_end / ui / final).
// `ui` events are commands the CLIENT executes (switch chart, timeframe, add
// indicator overlays...) so the copilot can literally operate the OS for the user.

const CORE = process.env.KERNEL_URL || 'http://127.0.0.1:3030'

// P0 security: the kernel rejects unauthenticated REST when KERNEL_TOKEN is
// set - every server-side kernel call from the copilot loop carries it. This
// runs in the Node runtime, so the token is read fresh per request (unlike
// middleware.ts, which bakes it at build time for the rewrite path).
function kernelHeaders(): Record<string, string> {
  const t = process.env.KERNEL_TOKEN
  return t ? { 'x-kernel-token': t } : {}
}

interface ToolSpec {
  name: string
  description: string
  args: string
  run: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<unknown>
}

interface ToolCtx {
  emit: (ev: StreamEvent) => void
  signal: AbortSignal
}

// ---------------- generative widgets ----------------
// A small, GENERIC vocabulary of inline UI widgets the model can populate
// with whatever numbers it just pulled from any tool - not a fixed card
// hardcoded per tool name. The client renders these as real components
// (KPI tiles, a table, bars, a sparkline, a two-column comparison) instead
// of the model hand-formatting a markdown table every time. This is the
// same shape as Gemini's "generative UI" widgets: the model decides content
// and layout per-turn, the client supplies a small fixed set of renderers.
type WidgetSpec =
  | { type: 'stats'; title?: string; items: { label: string; value: string; delta?: string; tone?: 'up' | 'down' | 'neutral' }[] }
  | { type: 'table'; title?: string; columns: string[]; rows: (string | number)[][] }
  | { type: 'bars'; title?: string; unit?: string; items: { label: string; value: number; tone?: 'up' | 'down' | 'neutral' }[] }
  | { type: 'sparkline'; title?: string; series: number[]; tone?: 'up' | 'down' | 'neutral' }
  | { type: 'compare'; title?: string; left: { label: string; stats: { label: string; value: string }[] }; right: { label: string; stats: { label: string; value: string }[] } }
  | {
      type: 'simulator'
      title?: string
      // sliders the USER drags client-side - every drag recomputes outputs
      // instantly with no round-trip back to the model, so this is the one
      // widget that's genuinely interactive rather than a static snapshot.
      controls: { key: string; label: string; min: number; max: number; step?: number; default: number; unit?: string }[]
      // each output is a small math expression over the controls' keys
      // (+ - * / ^ ( ) only - no function calls, no model-supplied code),
      // evaluated by a tiny recursive-descent parser on the client, never
      // eval()/Function() - so an interactive widget can't become a code-
      // injection surface no matter what the model puts in `expr`.
      outputs: { label: string; expr: string; format?: 'number' | 'percent' | 'currency'; decimals?: number }[]
    }

const WIDGET_TYPES = new Set(['stats', 'table', 'bars', 'sparkline', 'compare', 'simulator'])
// Expression charset allowed in a simulator output - identifiers (control
// keys), numbers, and + - * / ^ ( ) . , whitespace only. This is a sanity
// check for the model (a clear early error instead of a silently-broken
// widget), NOT the security boundary - the client never eval()s these,
// it parses them with its own tiny grammar.
const SIM_EXPR_RE = /^[a-zA-Z0-9_+\-*/^().,\s]+$/

type StreamEvent =
  | { type: 'status'; text: string }
  | { type: 'say'; text: string }
  | { type: 'tool_start'; id: number; tool: string; args?: Record<string, unknown> }
  | { type: 'tool_end'; id: number; tool: string; ms: number; ok: boolean; preview?: string; result?: unknown }
  | { type: 'ui'; cmd: string; args?: Record<string, unknown> }
  | { type: 'widget'; id: number; spec: WidgetSpec }
  | { type: 'final'; text: string }
  | { type: 'done'; reply: string; trace: TraceEntry[] }
  | { type: 'error'; message: string }

interface TraceEntry {
  tool: string
  args?: Record<string, unknown>
  result?: unknown
  say?: string
  ms?: number
  ok?: boolean
}

async function coreGet(path: string): Promise<unknown> {
  const res = await fetch(`${CORE}${path}`, { headers: kernelHeaders(), cache: 'no-store' })
  return res.json()
}

async function corePost(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${CORE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...kernelHeaders() },
    body: JSON.stringify(body ?? {}),
    cache: 'no-store',
  })
  return res.json()
}

function trimAnalysis(a: Record<string, unknown>): Record<string, unknown> {
  const mc = a.montecarlo as Record<string, unknown> | undefined
  if (mc && mc.paths) delete mc.paths
  const out = { ...a }
  delete out.indicatorSeries
  const sr = out.srZones as { price: number; type: string; touches: number }[] | undefined
  if (sr) out.srZones = sr.slice(0, 4).map((z) => ({ price: z.price, type: z.type, touches: z.touches }))
  return out
}

// Kept in sync with client.ts's ChartType union by hand (this list only
// feeds a pre-emit validation fallback + the error message below, not the
// real set_chart_type -> ChartType mapping, which lives in page.tsx's own
// `map` - a type added to client.ts still needs an entry added THERE too).
const CHART_TYPES = [
  'candles', 'hollow', 'bars', 'line', 'area', 'baseline', 'heikin-ashi', 'renko', 'pointfigure',
  'rangebars', 'volumebars', 'footprint', 'otcfootprint', 'tickfootprint', 'tpo', 'tickchart', 'ivhv',
  'linebreak', 'kagi', 'kagi-overlay', 'volumeprofile', 'deltaprofile', 'swing', 'effort', 'anchor-diff', 'mrc',
  'outcome-memory', 'pulse', 'spring', 'echo', 'expiry-radar', 'expiry-surface',
]

// ---------- shared helpers for the composed power tools ----------

/** Run async tasks with bounded concurrency, preserving input order. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const idx = next++
      out[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return out
}

/** web_search rides on the Z.ai gateway functions API - other providers skip it. */
function zaiWebSearchAvailable(): boolean {
  return enabledProviders().includes('zai')
}

const TF_MINUTES: Record<string, number> = {
  '5s': 1 / 12, '15s': 0.25, '30s': 0.5, '1m': 1, '2m': 2, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440,
}

/** Canonical Timeframe tokens are '5s'|'15s'|'30s'|'1m'|'2m'|'5m'|'15m'|'30m'|
 * '1h'|'4h'|'1d' - every candle/analysis store is keyed by this exact string,
 * with no on-demand aggregation at read time. The model has plenty of
 * in-context examples showing "1m"/"5m"/"2m" but almost none showing the
 * hour/day tokens, and "60 minute"/"hourly" phrasing invites it to write
 * "60m"/"1hr"/"hourly" instead of "1h" - which isn't a KeyError anywhere,
 * it just looks up an empty bucket and comes back "no data" even though the
 * UI (which only ever sends the canonical token from its own dropdown) sees
 * the same feed working fine. Normalize the common misspellings here, once,
 * for every tool call, rather than expecting 30+ tool descriptions to each
 * spell out the enum and every model turn to get it right unprompted. */
const TF_ALIASES: Record<string, string> = {
  '60m': '1h', '60min': '1h', '60 min': '1h', '60minute': '1h', '60minutes': '1h', '1hr': '1h', '1hour': '1h', 'hour': '1h', 'hourly': '1h',
  '240m': '4h', '4hr': '4h', '4hour': '4h', '4hours': '4h',
  '1440m': '1d', '24h': '1d', 'day': '1d', 'daily': '1d',
  '1min': '1m', '1minute': '1m', 'minute': '1m',
  '2min': '2m', '2minutes': '2m',
  '5min': '5m', '5minutes': '5m',
  '15min': '15m', '15minutes': '15m',
  '30min': '30m', '30minutes': '30m',
}

function normalizeTf(v: unknown): unknown {
  if (typeof v !== 'string') return v
  const key = v.trim().toLowerCase()
  return TF_ALIASES[key] ?? v
}

/** Applied to every tool call's args right before dispatch: normalizes any
 * `tf` field (top-level or nested one level, e.g. inside a bot_create/
 * indicator payload) so a plausible-but-wrong timeframe token still resolves
 * to the canonical one the backend actually stores data under. */
function normalizeToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args }
  if ('tf' in out) out.tf = normalizeTf(out.tf)
  for (const k of Object.keys(out)) {
    const val = out[k]
    if (val && typeof val === 'object' && !Array.isArray(val) && 'tf' in (val as Record<string, unknown>)) {
      out[k] = { ...(val as Record<string, unknown>), tf: normalizeTf((val as Record<string, unknown>).tf) }
    }
  }
  return out
}

/** Last finite value of a sparse indicator series (nulls at the warmup head). */
function lastFinite(values: (number | null)[]): number | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i]
    if (v !== null && Number.isFinite(v)) return v
  }
  return null
}

/** Fetch one structural indicator and distill it to {levelKey: lastValue} + note. */
async function structuralLevels(
  id: string,
  asset: string,
  tf: string,
  params?: Record<string, unknown>
): Promise<{ id: string; levels: Record<string, number>; note?: string }> {
  const qs = new URLSearchParams({ id, asset, tf })
  for (const [k, v] of Object.entries(params ?? {})) qs.set(`p_${k}`, String(v))
  const d = (await coreGet(`/indicator?${qs.toString()}`)) as {
    ok: boolean
    series?: { lines?: { key: string; values: (number | null)[] }[]; note?: string }
  }
  const levels: Record<string, number> = {}
  for (const ln of d.series?.lines ?? []) {
    const v = lastFinite(ln.values)
    if (v !== null) levels[ln.key] = Math.round(v * 1e6) / 1e6
  }
  return { id, levels, note: d.series?.note }
}

/** Pick the nearest named levels above and below a reference price. */
function nearestLevels(levels: { name: string; price: number }[], price: number) {
  const pct = (p: number) => Math.round(Math.abs((p - price) / price) * 10000) / 100
  const above = levels.filter((l) => l.price > price).sort((a, b) => a.price - b.price)[0]
  const below = levels.filter((l) => l.price < price).sort((a, b) => b.price - a.price)[0]
  return {
    nearestAbove: above ? { ...above, distPct: pct(above.price) } : null,
    nearestBelow: below ? { ...below, distPct: pct(below.price) } : null,
  }
}

/** Pearson correlation of two equal-length series. */
function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length)
  if (n < 3) return 0
  let sa = 0, sb = 0
  for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i] }
  const ma = sa / n, mb = sb / n
  let num = 0, da = 0, dbv = 0
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb
    num += x * y; da += x * x; dbv += y * y
  }
  const den = Math.sqrt(da * dbv)
  return den === 0 ? 0 : Math.round((num / den) * 1000) / 1000
}

/** Log returns of a close series. */
function logReturns(closes: number[]): number[] {
  const out: number[] = []
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) out.push(Math.log(closes[i] / closes[i - 1]))
  }
  return out
}

const TOOLS: ToolSpec[] = [
  // ---------- market data & registry ----------
  {
    name: 'market_overview',
    description: 'List every tradable asset with live SIM prices, categories, payouts and open status. The full universe spans forex, OTC, crypto, commodities, stocks and indices (110+ instruments).',
    args: '{}',
    run: () => coreGet('/assets'),
  },
  {
    name: 'list_instruments',
    description: 'Search the full IQ Option instrument universe by category (forex|otc|crypto|commodity|stock|index|all) and/or free-text query. Returns payouts per trade kind, leverage, schedule and live price.',
    args: '{"category": "crypto", "q": "btc"}',
    run: (a) => {
      const params = new URLSearchParams({ category: String(a.category ?? 'all') })
      if (a.q) params.set('q', String(a.q))
      return coreGet(`/instruments?${params.toString()}`)
    },
  },
  {
    name: 'list_indicators',
    description: 'List indicators from the registry (100+). Returns compact id/name/category/pane list; pass q to filter (e.g. q="sar") or full=true to include tunable params.',
    args: '{"q": "volatility", "full": false}',
    run: async (a) => {
      const d = (await coreGet('/indicators')) as { ok: boolean; indicators?: { id: string; name: string; category: string; pane: string; params?: unknown; description?: string }[] }
      if (!d.ok) return d
      const q = String(a.q ?? '').toLowerCase().trim()
      let list = d.indicators ?? []
      if (q) {
        const tokens = q.split(/[\s,]+/).filter(Boolean)
        list = list.filter((i) => {
          const hay = `${i.id} ${i.name} ${i.category}`.toLowerCase()
          return tokens.some((t) => hay.includes(t))
        })
      }
      if (a.full === true) return { ok: true, count: list.length, indicators: list }
      return {
        ok: true,
        count: list.length,
        indicators: list.map((i) => ({ id: i.id, name: i.name, category: i.category, pane: i.pane })),
        note: 'pass full=true for tunable params',
      }
    },
  },
  {
    name: 'indicator_series',
    description: 'Compute ANY registry indicator on demand and get its last values. Example ids: rsi, macd, ichimoku, supertrend, stochrsi, klinger, hilbert-sine, zscore, aroon, vortex. Params are optional (defaults used).',
    args: '{"id": "supertrend", "asset": "BTCUSD", "tf": "5m", "params": {"period": 10, "mult": 3}}',
    run: async (a) => {
      const params = new URLSearchParams({ id: String(a.id ?? 'rsi'), asset: String(a.asset ?? 'EURUSD'), tf: String(a.tf ?? '1m') })
      if (a.params && typeof a.params === 'object') {
        for (const [k, v] of Object.entries(a.params as Record<string, unknown>)) params.set(`p_${k}`, String(v))
      }
      const d = (await coreGet(`/indicator?${params.toString()}`)) as { ok: boolean; series?: { id?: string; lines?: unknown[]; time?: unknown[] } }
      if (!d.ok) return d
      const s = d.series!
      const lines = (s.lines ?? []) as { key: string; color: string; values: (number | null)[] }[]
      const lastVals: Record<string, number | null> = {}
      for (const ln of lines) {
        const tail = [...ln.values].reverse().find((v) => v !== null)
        lastVals[ln.key] = typeof tail === 'number' ? Math.round(tail * 10000) / 10000 : null
      }
      return { ok: true, id: s.id ?? 'unknown', lastValues: lastVals, points: s.time?.length ?? 0 }
    },
  },
  {
    name: 'chart_patterns',
    description: 'Detect structural chart patterns (double top/bottom, head & shoulders, triangles, wedges, flags, ranges) on an asset.',
    args: '{"asset": "EURUSD", "tf": "15m"}',
    run: (a) => coreGet(`/chart_patterns?asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}&tf=${String(a.tf ?? '15m')}`),
  },
  {
    name: 'candle_patterns',
    description: 'Detect the 35 candlestick patterns (doji, engulfing, harami, morning/evening star, three soldiers, kicker...) on an asset and get the net bullish/bearish bias.',
    args: '{"asset": "EURUSD", "tf": "1m"}',
    run: async (a) => {
      const d = (await coreGet(`/analysis?asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}&tf=${String(a.tf ?? '1m')}`)) as {
        ok: boolean
        analysis?: { patterns?: unknown[] }
      }
      if (!d.ok) return d
      const pats = (d.analysis?.patterns ?? []) as { name: string; direction: string; barAgo?: number }[]
      const recent = pats.filter((p) => (p.barAgo ?? 0) <= 3)
      const bull = recent.filter((p) => p.direction === 'bullish').length
      const bear = recent.filter((p) => p.direction === 'bearish').length
      return { ok: true, recentPatterns: recent, bias: { bull, bear, net: bull - bear }, allDetected: pats.length }
    },
  },
  // ---------- analytics ----------
  {
    name: 'analyze_market',
    description: 'Full technical + quantitative analysis of an asset: RSI, MACD, Bollinger, ADX, Stochastic, patterns, Markov chain, Monte Carlo, Hurst, GARCH vol, S/R zones and the composite signal with all factor votes. Works for every instrument and every timeframe (5s..1d).',
    args: '{"asset": "EURUSD", "tf": "1m|2m|5m|15m|30m|1h|4h|1d|5s|15s|30s"}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const tf = String(a.tf ?? '1m')
      const d = (await coreGet(`/analysis?asset=${encodeURIComponent(asset)}&tf=${tf}`)) as { ok: boolean; analysis?: Record<string, unknown>; error?: string }
      if (!d.ok) return d
      return { ok: true, analysis: trimAnalysis(d.analysis!) }
    },
  },
  {
    name: 'order_flow',
    description:
      'Volume Profile (Point of Control, Value Area High/Low, per-price-bucket volume) and candle-delta / cumulative-delta for an asset+timeframe - the data behind the Order Flow panel. IMPORTANT: this is a CLV (close-location-value) approximation of buy/sell volume split from OHLCV candles, NOT real tick-level order-flow or order-book data - IQ Option exposes no bid/ask-tagged trades. Always frame any read from this as "(approx)". Pass {"metric":"volume_profile"} for POC/VAH/VAL/levels, {"metric":"delta"} for per-candle delta + cumulative delta, or omit metric for both.',
    args: '{"asset": "EURUSD", "tf": "1m", "metric": "volume_profile|delta|both", "limit": 300, "buckets": 24}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const tf = String(a.tf ?? '1m')
      const limit = Math.max(20, Math.min(2000, Number(a.limit) || 300))
      const buckets = Math.max(10, Math.min(80, Number(a.buckets) || 24))
      const metric = String(a.metric ?? 'both')
      const out: Record<string, unknown> = { ok: true, asset, tf }
      if (metric === 'volume_profile' || metric === 'both') {
        const vp = (await coreGet(`/volume_profile?asset=${encodeURIComponent(asset)}&tf=${tf}&limit=${limit}&buckets=${buckets}`)) as {
          ok: boolean
          profile?: { poc: number; valueAreaHigh: number; valueAreaLow: number; totalVolume: number; levels: { price: number; volume: number }[] }
          error?: string
        }
        if (vp.ok && vp.profile) {
          const topLevels = [...vp.profile.levels].sort((x, y) => y.volume - x.volume).slice(0, 5)
          out.volumeProfile = {
            poc: vp.profile.poc,
            valueAreaHigh: vp.profile.valueAreaHigh,
            valueAreaLow: vp.profile.valueAreaLow,
            totalVolumeApprox: Math.round(vp.profile.totalVolume),
            topVolumeLevels: topLevels.map((l) => ({ price: l.price, volumeApprox: Math.round(l.volume) })),
          }
        } else {
          out.volumeProfile = { error: vp.error ?? 'unavailable' }
        }
      }
      if (metric === 'delta' || metric === 'both') {
        const d = (await coreGet(`/delta?asset=${encodeURIComponent(asset)}&tf=${tf}&limit=${limit}`)) as {
          ok: boolean
          deltas?: { time: number; delta: number }[]
          cumulative?: { time: number; cumulativeDelta: number }[]
          error?: string
        }
        if (d.ok && d.deltas && d.cumulative) {
          const recent = d.deltas.slice(-10)
          out.delta = {
            lastCandleDeltaApprox: Math.round((recent[recent.length - 1]?.delta ?? 0) * 100) / 100,
            last10SumApprox: Math.round(recent.reduce((s, x) => s + x.delta, 0) * 100) / 100,
            cumulativeDeltaNowApprox: Math.round((d.cumulative[d.cumulative.length - 1]?.cumulativeDelta ?? 0) * 100) / 100,
            note: 'CLV-based buy/sell split approximation, not real order-flow',
          }
        } else {
          out.delta = { error: d.error ?? 'unavailable' }
        }
      }
      return out
    },
  },
  {
    name: 'otc_footprint',
    description:
      'OTC Micro-Tick Velocity Footprint - the generator-revealing read for OTC pairs. Measures the feed\'s own price-print stream (there is no real order book there): per-minute velocity delta (up-ticks minus down-ticks), tick speed ratio (avg ms between down vs up prints - >1 means the generator pushes up faster), cluster stagnation (a price level taking disproportionate prints = the script looping there, the OTC POC) and divergence traps (heavy positive delta closing at the low = ceiling cue -> put; mirrored -> call). Returns the window summary signal + the most recent minute buckets with their POC/badges. Requires accumulated micro-tick captures (sim 1s engine or the sidecar 100ms poller in live) - an empty buffer means "warming up", say so.',
    args: '{"asset": "EURUSD-OTC", "minutes": 30}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const minutes = Math.max(1, Math.min(240, Number(a.minutes) || 30))
      const d = (await coreGet(`/otc_footprint?asset=${encodeURIComponent(asset)}&minutes=${minutes}`)) as {
        ok: boolean
        dataSource?: string
        cadenceMs?: number | null
        tickSize?: number
        buckets?: {
          time: number
          close: number
          upTicks: number
          dnTicks: number
          velDelta: number
          speedRatio: number
          stagnation: number
          pocPrice: number
          pocTicks: number
          closePos: number
          divergence: string | null
          exhaustion: string | null
          nTicks: number
        }[]
        summary?: { totalUp: number; totalDn: number; netDelta: number; avgSpeedRatio: number; dominantPoc: number; signal: string; score: number; note: string }
        error?: string
      }
      if (!d.ok) return { ok: false, error: d.error ?? 'footprint unavailable' }
      const recent = (d.buckets ?? []).filter((b) => b.nTicks > 0).slice(-5)
      return {
        ok: true,
        asset,
        dataSource: d.dataSource,
        cadenceMs: d.cadenceMs,
        summary: d.summary,
        recentBuckets: recent.map((b) => ({
          time: b.time,
          close: b.close,
          velDelta: b.velDelta,
          speedRatio: b.speedRatio,
          stagnation: b.stagnation,
          poc: b.pocPrice,
          pocPrints: b.pocTicks,
          closePosInRange: b.closePos,
          divergence: b.divergence,
          exhaustion: b.exhaustion,
        })),
        note: 'velocity footprint of the OTC generator print stream - not real order flow; cadence is bounded by the capture rate',
      }
    },
  },
  {
    name: 'multi_timeframe',
    description: 'Analyze one asset across 4 timeframes (5m, 15m, 1h, 4h) and get each composite signal - the classic MTF confluence read. Use before recommending a trade.',
    args: '{"asset": "BTCUSD"}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const tfs = ['5m', '15m', '1h', '4h']
      const rows = await Promise.all(
        tfs.map(async (t) => {
          try {
            const d = (await coreGet(`/signal?asset=${encodeURIComponent(asset)}&tf=${t}`)) as {
              ok: boolean
              signal?: { score: number; direction: string; confidence: number; price: number }
            }
            return d.ok && d.signal
              ? { tf: t, direction: d.signal.direction, score: Math.round(d.signal.score), confidence: Math.round(d.signal.confidence), price: d.signal.price }
              : { tf: t, error: 'unavailable' }
          } catch {
            return { tf: t, error: 'unavailable' }
          }
        })
      )
      const dirs = rows.filter((r) => 'direction' in r).map((r) => r.direction as string)
      const agree = dirs.length ? Math.max(dirs.filter((d) => d === 'call').length, dirs.filter((d) => d === 'put').length) : 0
      return { ok: true, asset, timeframes: rows, confluence: `${agree}/${rows.length} timeframes agree` }
    },
  },
  {
    name: 'compare_assets',
    description: 'Compare 2-4 assets head-to-head: composite signal, Markov P(up), RSI, Hurst and regime for each. Great for picking the strongest candidate.',
    args: '{"assets": ["EURUSD", "GBPUSD", "BTCUSD"], "tf": "1m"}',
    run: async (a) => {
      const list = Array.isArray(a.assets) ? (a.assets as string[]).slice(0, 4) : []
      if (list.length < 2) return { ok: false, error: 'pass 2-4 tickers in assets[]' }
      const tf = String(a.tf ?? '1m')
      const rows = await Promise.all(
        list.map(async (asset) => {
          try {
            const d = (await coreGet(`/analysis?asset=${encodeURIComponent(asset)}&tf=${tf}`)) as { ok: boolean; analysis?: Record<string, unknown> }
            if (!d.ok) return { asset, error: 'analysis failed' }
            const an = d.analysis!
            const sig = an.signal as { score: number; direction: string; confidence: number }
            const mk = an.markov as { probUp: number; regime: string }
            const ind = an.indicators as { rsi: number }
            return {
              asset,
              direction: sig.direction,
              score: Math.round(sig.score),
              confidence: Math.round(sig.confidence),
              pUp: Math.round(mk.probUp * 1000) / 1000,
              regime: mk.regime,
              rsi: Math.round(ind.rsi * 10) / 10,
              hurst: Math.round((an.quant as { hurst: number }).hurst * 100) / 100,
            }
          } catch {
            return { asset, error: 'analysis failed' }
          }
        })
      )
      rows.sort((x, y) => Math.abs(Number((y as { score?: number }).score ?? 0)) - Math.abs(Number((x as { score?: number }).score ?? 0)))
      return { ok: true, tf, ranking: rows }
    },
  },
  {
    name: 'scan_market',
    description: 'Scan a whole category (forex|otc|crypto|commodity|stock|index|all) and rank instruments by composite signal strength. Returns the hottest bullish + bearish setups.',
    args: '{"category": "crypto", "tf": "5m"}',
    run: (a) => coreGet(`/scan?category=${encodeURIComponent(String(a.category ?? 'all'))}&tf=${String(a.tf ?? '1m')}&limit=14`),
  },
  {
    name: 'distill_scan',
    description: 'Full-universe Chart Distill scan: the smoothed multi-engine vote for every open instrument at once, ranked by signal strength - the sidebar-wide version of a single Chart Distill read.',
    args: '{"tf": "5m"}',
    run: (a) => coreGet(`/distill_scan?tf=${String(a.tf ?? '1m')}`),
  },
  {
    name: 'cointegration_scan',
    description: 'Full-universe Cointegration Pairs scan: every leader/follower pair in the roster, Engle-Granger-fit and ranked, with `qualifies` marking exactly what the cointegration-pairs strategy would act on right now.',
    args: '{"tf": "5m"}',
    run: (a) => coreGet(`/cointegration_scan?tf=${String(a.tf ?? '1m')}`),
  },
  {
    name: 'volarb_scan',
    description: "Full-universe Volatility Arb scan: every open instrument's close-vs-range volatility ratio, ranked by how extreme it is right now.",
    args: '{"tf": "5m"}',
    run: (a) => coreGet(`/volarb_scan?tf=${String(a.tf ?? '1m')}`),
  },
  {
    name: 'triangulation_scan',
    description: 'Full-universe FX Triangulation scan: every triangle (A/B, B/C, A/C) in the universe, synthetic-vs-actual cross-rate delta, ranked by how unusual that basis is against its own recent history, with `qualifies` marking actionable crosses.',
    args: '{"tf": "5m"}',
    run: (a) => coreGet(`/triangulation_scan?tf=${String(a.tf ?? '1m')}`),
  },
  {
    name: 'adx_pattern_bias_scan',
    description: 'Full-universe ADX/DI + Pattern Bias scan: trend strength/direction (ADX/+DI/-DI) combined with recent candlestick pattern bias into one agreement-gated composite, for every open instrument, with `qualifies` marking actionable setups.',
    args: '{"tf": "5m"}',
    run: (a) => coreGet(`/adx_pattern_bias_scan?tf=${String(a.tf ?? '1m')}`),
  },
  {
    name: 'shock_pressure_scan',
    description: 'Full-universe Shock + Pressure scan: an ATR-normalized shock ratio on the latest bar combined with net buy/sell pressure built up over the prior few bars into one agreement-gated composite, for every open instrument, with `qualifies` marking actionable setups.',
    args: '{"tf": "5m"}',
    run: (a) => coreGet(`/shock_pressure_scan?tf=${String(a.tf ?? '1m')}`),
  },
  {
    name: 'markov_chain',
    description: 'The fitted first-order Markov transition matrix for an asset: state probabilities, stationary distribution, next-step forecast, regime classification and entropy.',
    args: '{"asset": "EURUSD", "tf": "1m"}',
    run: async (a) => {
      const d = (await coreGet(`/analysis?asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}&tf=${String(a.tf ?? '1m')}`)) as {
        ok: boolean
        analysis?: { markov?: unknown; quant?: unknown }
      }
      return d.ok
        ? {
            ok: true,
            markov: d.analysis!.markov,
            volContext: {
              ewmaVol: (d.analysis!.quant as unknown as { ewmaVol: number }).ewmaVol,
              hurst: (d.analysis!.quant as unknown as { hurst: number }).hurst,
            },
          }
        : d
    },
  },
  {
    name: 'monte_carlo',
    description: 'Monte Carlo simulation (GBM) for an asset: percentile price targets, P(up), VaR95/CVaR95 over the horizon.',
    args: '{"asset": "EURUSD", "tf": "1m"}',
    run: async (a) => {
      const d = (await coreGet(`/analysis?asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}&tf=${String(a.tf ?? '1m')}`)) as { ok: boolean; analysis?: { montecarlo?: unknown } }
      return d.ok ? { ok: true, montecarlo: d.analysis!.montecarlo } : d
    },
  },
  {
    name: 'vsk_montecarlo',
    description: 'Bootstrap Monte Carlo for the VSK Synthesis 4-layer strategy (L1 VWAP z-score arming, L2 volatility-squeeze runaway block, L3 Kalman structural curve, L4 PSAR flip on the filtered curve): backtests it over deep history, then resamples the trade PnL sequence with replacement -> probProfit, probRuin, final-equity and max-drawdown distributions plus the p5/p50/p95 equity fan. THE robustness check for vsk-synthesis - pair with optimize_strategy + walkforward before deploying a bot.',
    args: '{"asset": "EURUSD-OTC", "tf": "1m", "sims": 2000, "startEquity": 1000, "amount": 10, "payout": 0.85, "params": {}}',
    run: (a) =>
      corePost('/vsk_montecarlo', {
        asset: a.asset,
        tf: a.tf ?? '1m',
        sims: a.sims !== undefined ? Number(a.sims) : 2000,
        startEquity: a.startEquity !== undefined ? Number(a.startEquity) : 1000,
        amount: a.amount !== undefined ? Number(a.amount) : 10,
        payout: a.payout !== undefined ? Number(a.payout) : 0.85,
        params: a.params,
      }),
  },
  {
    name: 'tsk_montecarlo',
    description: 'Bootstrap Monte Carlo for the TSK Synthesis strategy - the VOLUME-FREE 4-layer sibling of VSK (L1 least-squares TRENDLINE z-score arming via a deviation channel - no VWAP, no volume -, L2 volatility-squeeze runaway block, L3 Kalman structural curve, L4 PSAR flip on the filtered curve): backtests it over deep history, then resamples the trade PnL sequence with replacement -> probProfit, probRuin, final-equity and max-drawdown distributions plus the p5/p50/p95 equity fan. THE robustness check for tsk-synthesis - pair with optimize_strategy + walkforward before deploying a bot.',
    args: '{"asset": "EURUSD-OTC", "tf": "1m", "sims": 2000, "startEquity": 1000, "amount": 10, "payout": 0.85, "params": {}}',
    run: (a) =>
      corePost('/tsk_montecarlo', {
        asset: a.asset,
        tf: a.tf ?? '1m',
        sims: a.sims !== undefined ? Number(a.sims) : 2000,
        startEquity: a.startEquity !== undefined ? Number(a.startEquity) : 1000,
        amount: a.amount !== undefined ? Number(a.amount) : 10,
        payout: a.payout !== undefined ? Number(a.payout) : 0.85,
        params: a.params,
      }),
  },
  // ---------- strategies & backtesting ----------
  {
    name: 'list_strategies',
    description: 'List all registered trading strategies (id, name, a short one-line description). The roster has grown well past a small handful, so this returns a COMPACT summary to stay under the tool-result size cap - pass {"id":"<strategy-id>"} to get that one strategy\'s full description and tunable params (type/min/max/default) for configuring it precisely in run_strategy/bot_create.',
    args: '{}',
    run: async (a) => {
      const res = (await coreGet('/strategies')) as { ok: boolean; strategies?: { id: string; name: string; description: string; params: { key: string }[] }[]; error?: string }
      if (!res.ok || !res.strategies) return res
      if (a.id) {
        const full = res.strategies.find((s) => s.id === a.id)
        return full ? { ok: true, strategy: full } : { ok: false, error: `unknown strategy id "${a.id}" - call list_strategies with no args for the full roster of ids` }
      }
      // full per-strategy payload (description + param type/min/max/default
      // for every strategy) blows well past the 4000-char tool-result cap
      // (feedOf) once the registry passes ~15 entries, silently truncating
      // the JSON mid-array and dropping whichever strategies sorted after
      // the cutoff - which is exactly what happened here (kalman-ou-
      // reversion and others went missing from what the model saw, even
      // though they were registered the whole time). Keep the default
      // listing tiny - id/name/a short description, no params - so the
      // FULL roster of ids always reaches the model regardless of how many
      // strategies exist; fetch one id's full detail with {"id": ...} only
      // when actually configuring it.
      return {
        ok: true,
        count: res.strategies.length,
        strategies: res.strategies.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description.length > 50 ? s.description.slice(0, 50) + '…' : s.description,
        })),
      }
    },
  },
  {
    name: 'run_strategy',
    description: 'Evaluate one strategy on the live candle series right now and get its current call/put/none signal. strategy and asset are REQUIRED - if you are comparing several strategies, make sure EACH call actually names a different one (this tool used to silently default to confluence-core/1m/the UI\'s currently-active asset whenever strategy/asset/tf came through empty, which looked like a valid result but wasn\'t evaluating what you asked for - it now errors instead of guessing, so a mistake here is loud, not silent).',
    args: '{"strategy": "markov-edge", "asset": "EURUSD", "tf": "1m", "params": {"threshold": 56}}',
    run: (a) => {
      if (!a.strategy || typeof a.strategy !== 'string') {
        return Promise.resolve({ ok: false, error: 'run_strategy requires "strategy" (a strategy id from list_strategies) - refusing to silently fall back to confluence-core' })
      }
      if (!a.asset || typeof a.asset !== 'string') {
        return Promise.resolve({ ok: false, error: 'run_strategy requires "asset" (e.g. "EURUSD") - refusing to silently fall back to whatever asset is active in the UI' })
      }
      return corePost('/run_strategy', {
        strategy: a.strategy,
        asset: a.asset,
        tf: a.tf ?? '1m',
        params: a.params,
      })
    },
  },
  {
    name: 'backtest',
    description: 'Backtest a strategy over recent history. strategy and asset are REQUIRED (same discipline as run_strategy - a missing one used to silently default and produce a plausible-looking but wrong-instrument result). Returns trades, win rate, profit factor, max drawdown, Sharpe, expectancy and the equity curve, PLUS a "byDirection" breakdown ({call:{...}, put:{...}}) of those same stats split by trade side - check it before calling a strategy direction-agnostic. Optional "direction" (both|call|put, default both, same meaning as bot_create/autopilot_configure\'s direction) filters the backtest itself to only CALL-side or PUT-side entries, instead of just reading the blended byDirection split - use it when the user wants to know how the strategy performs trading ONE side only. strategy accepts any id from list_strategies, including an AI-Lab "custom:<id>" spec, exactly like a builtin id.',
    args: '{"strategy": "rsi-reversion", "asset": "EURUSD", "tf": "1m", "mode": "binary|spot", "amount": 10, "expiryBars": 1, "direction": "both", "params": {}}',
    run: (a) => {
      if (!a.strategy || typeof a.strategy !== 'string') return Promise.resolve({ ok: false, error: 'backtest requires "strategy" (a strategy id from list_strategies)' })
      if (!a.asset || typeof a.asset !== 'string') return Promise.resolve({ ok: false, error: 'backtest requires "asset" - refusing to silently fall back to whatever asset is active in the UI' })
      return corePost('/backtest', {
        strategy: a.strategy,
        asset: a.asset,
        tf: a.tf ?? '1m',
        mode: a.mode ?? 'binary',
        amount: a.amount ?? 10,
        expiryBars: a.expiryBars ?? 1,
        direction: a.direction,
        params: a.params,
      })
    },
  },
  // ---------- research: optimization lab ----------
  {
    name: 'optimize_strategy',
    description: 'Grid-search a strategy over recent history: sweep numeric params (from/to/step), rank combos by objective (netPnl|sharpe|profitFactor|winRate|expectancy). Top-3 finalists are re-verified by the full settlement engine. Use BEFORE creating a bot: optimize, then bot_create with the winning params. Keep grids tight (<= 240 combos). strategy and asset are REQUIRED. Optional "params": fixed non-swept overrides merged in UNDER every combo (sweep keys still win if the same key appears in both) - this is the ONLY way to pin a param the grid isn\'t sweeping to something other than its registered default, and it is REQUIRED for any non-numeric ("select"-type) param since SweepSpec can only step a numeric from/to/step range. Right now ensemble-vote\'s "members" (a comma-separated strategy-id list) is the one param in the whole registry that needs this - pass params:{"members":"id-a,id-b"} or it silently falls back to the strategy\'s default member list. Optional "direction" (both|call|put, default both, same meaning as bot_create/autopilot_configure\'s direction) restricts the grid search itself to one trade side. Every combo\'s result also carries a "byDirection" ({call:{...}, put:{...}}) stats split - check it before recommending a direction-agnostic deployment of the winning combo. strategy accepts any id from list_strategies, including an AI-Lab "custom:<id>" spec, exactly like a builtin id.',
    args: '{"strategy": "rsi-reversion", "asset": "EURUSD", "tf": "1m", "sweep": {"period": {"from": 7, "to": 21, "step": 2}, "oversold": {"from": 20, "to": 35, "step": 5}}, "params": {}, "objective": "netPnl", "minTrades": 8, "expiryBars": 1, "direction": "both"}',
    run: (a) => {
      if (!a.strategy || typeof a.strategy !== 'string') return Promise.resolve({ ok: false, error: 'optimize_strategy requires "strategy" (a strategy id from list_strategies)' })
      if (!a.asset || typeof a.asset !== 'string') return Promise.resolve({ ok: false, error: 'optimize_strategy requires "asset" - refusing to silently fall back to whatever asset is active in the UI' })
      return corePost('/optimize', {
        strategy: a.strategy,
        asset: a.asset,
        tf: a.tf ?? '1m',
        sweep: a.sweep ?? {},
        params: a.params ?? {},
        objective: a.objective ?? 'netPnl',
        minTrades: a.minTrades ?? 8,
        expiryBars: a.expiryBars ?? 1,
        direction: a.direction,
      })
    },
  },
  {
    name: 'walkforward',
    description: 'Walk-forward validation: splits history into folds, optimizes params in-sample per fold, then settles the winner out-of-sample with the real binary engine. Reports OOS net, consistency (profitable folds), IS-to-OOS efficiency and a robust/weak/failed verdict — the honest edge check before deploying a bot. The verdict is PERSISTED: a robust pass for this exact asset+tf+strategy is now REQUIRED before bot_create/bot_toggle will arm a bot on it (the research gate), and it goes stale after 14 days. Pass the same sweep spec as optimize_strategy. strategy and asset are REQUIRED. Optional "params": fixed non-swept overrides, same meaning and same ensemble-vote "members" use case as optimize_strategy\'s "params" - without it, a param you are not sweeping silently uses its registered default on every fold, and the result\'s bestParams will misleadingly SHOW that default even though it was never actually evaluated. Optional "direction" (both|call|put, default both, same meaning as bot_create/autopilot_configure\'s direction) restricts validation to one trade side. The OOS result also carries a "byDirection" ({call:{...}, put:{...}}) stats split - check it before recommending a direction-agnostic deployment. strategy accepts any id from list_strategies, including an AI-Lab "custom:<id>" spec, exactly like a builtin id.',
    args: '{"strategy": "rsi-reversion", "asset": "EURUSD", "tf": "1m", "sweep": {"period": {"from": 7, "to": 21, "step": 2}}, "params": {}, "folds": 3, "isRatio": 0.7, "objective": "netPnl", "direction": "both"}',
    run: (a) => {
      if (!a.strategy || typeof a.strategy !== 'string') return Promise.resolve({ ok: false, error: 'walkforward requires "strategy" (a strategy id from list_strategies)' })
      if (!a.asset || typeof a.asset !== 'string') return Promise.resolve({ ok: false, error: 'walkforward requires "asset" - refusing to silently fall back to whatever asset is active in the UI' })
      return corePost('/walkforward', {
        strategy: a.strategy,
        asset: a.asset,
        tf: a.tf ?? '1m',
        sweep: a.sweep ?? {},
        params: a.params ?? {},
        objective: a.objective ?? 'netPnl',
        minTrades: a.minTrades ?? 6,
        folds: a.folds ?? 3,
        isRatio: a.isRatio ?? 0.7,
        expiryBars: a.expiryBars ?? 1,
        direction: a.direction,
      })
    },
  },
  {
    name: 'otc_defense',
    description: 'THE OTC DEFENSE - placebo-test a strategy against a generator-driven OTC feed. OTC pairs\' charts are machine-generated, so technical analysis has no causal edge there and a good backtest can be pure luck. This runs the strategy on the real pair AND on K synthetic "twin" series produced by our OWN chart generator, calibrated to the pair\'s measured statistics (block-bootstrapped returns + update cadence) with zero learnable structure - then scores real win rate against the placebo distribution: edgeZ = sigmas of real above placebo mean. Verdicts: "edge" (real beats the placebo - performance unlikely to be chance), "weak" (suggestive, under the bar), "no_edge" (indistinguishable from luck - say plainly that TA is NOT supported on this feed), "inconclusive" (too few real trades). Under policy "enforce" the autopilot and the auto-trader are BLOCKED from trading OTC pairs without a fresh passing verdict for that (asset, strategy) pair - if a bot you are asked to arm trades an OTC asset, run this FIRST and respect the verdict. Also use it proactively: whenever the user discusses trading an OTC pair, testing a strategy on OTC data, or asks "is this real or luck", run the defense and report the verdict honestly - never dress up a no_edge as a pass. strategyId accepts builtin ids and AI-Lab "custom:<id>" specs. Omit asset to test the active asset; non-OTC assets are allowed too (a useful luck-vs-skill sanity check).',
    args: '{"asset": "EURUSD-OTC", "strategyId": "confluence-core", "tf": "1m", "k": 24}',
    run: (a) => {
      if (!a.strategyId || typeof a.strategyId !== 'string') return Promise.resolve({ ok: false, error: 'otc_defense requires "strategyId" (a strategy id from list_strategies)' })
      return corePost('/otc_defense_run', {
        asset: a.asset,
        strategyId: a.strategyId,
        tf: a.tf ?? '1m',
        k: a.k,
      })
    },
  },
  {
    name: 'otc_defense_status',
    description: 'Read OTC defense state without running a new trial: whether an asset is an OTC (generator-driven) feed, the current guard policy (enforce | warn | off), and the freshest placebo verdict for (asset, strategy) with its edgeZ and age. Use it before arming a bot on an OTC pair, to explain WHY a bot is being held (the autopilot reject reason mentions "OTC defense"), or to check which strategies currently pass on a feed.',
    args: '{"asset": "EURUSD-OTC", "strategy": "confluence-core"}',
    run: (a) => {
      const p = new URLSearchParams()
      if (a.asset) p.set('asset', String(a.asset))
      p.set('strategy', String(a.strategy ?? 'confluence-core'))
      return coreGet(`/otc_status?${p.toString()}`)
    },
  },
  {
    name: 'calibration_report',
    description: 'Checks whether the model\'s own confidence numbers can be trusted: buckets every closed trade that carries an entry-time snapshot (composite score/confidence and Markov P(up), captured the instant the trade was placed) by predicted strength and compares to the REALIZED win rate in that bucket, plus a Brier score (0 = perfect, 0.25 = an honest 50/50 coin flip, higher = overconfident). Use this to answer "can I trust a confidence-72 signal to actually win ~72%?" before leaning on score/confidence for sizing or filtering. Only trades placed after the entry-snapshot feature shipped have data; needs 30+ usable trades to be meaningful. Optionally filter by asset and/or strategy.',
    args: '{"asset": "EURUSD", "strategy": "rsi-reversion", "limit": 2000}',
    run: (a) => {
      const p = new URLSearchParams()
      if (a.asset) p.set('asset', String(a.asset))
      if (a.strategy) p.set('strategy', String(a.strategy))
      if (a.limit) p.set('limit', String(a.limit))
      return coreGet(`/calibration?${p.toString()}`)
    },
  },
  {
    name: 'asset_sweep',
    description: 'Run ONE strategy/param set across the whole instrument universe (or a category: forex|otc|crypto|commodity|stock|index) and rank assets by objective. Finds WHERE an edge holds before pinning a bot to an instrument. Rows include per-asset win rate, PF, drawdown, Sharpe and liveDataPct. strategy is REQUIRED. liveDataPct is the % of the tested window backed by REAL archived bars vs the market simulator\'s deterministic synthetic fill (null if not computed) - a thin or not-yet-live instrument can score a suspiciously perfect win rate purely because kalman-ou-reversion (or any mean-reversion strategy) is re-detecting the simulator\'s OWN built-in mean-reversion pull toward its regime anchor, not a real market edge. ALWAYS check liveDataPct before reporting a row as a real finding: below ~80% treat the result as unproven synthetic-data noise and say so plainly rather than recommending it; a near-100% win rate paired with low liveDataPct is the single strongest tell that this is the simulator grading its own exam, not an edge. Optional "direction" (both|call|put, default both, same meaning as bot_create/autopilot_configure\'s direction) restricts every row to one trade side. Each row also carries a "byDirection" ({call:{...}, put:{...}}) stats split - check it before recommending a direction-agnostic deployment on the winning asset. strategy accepts any id from list_strategies, including an AI-Lab "custom:<id>" spec, exactly like a builtin id.',
    args: '{"strategy": "ema-trend", "tf": "5m", "category": "crypto", "params": {"fast": 9, "slow": 21, "adx": 22}, "objective": "netPnl", "minTrades": 8, "maxAssets": 40, "direction": "both"}',
    run: (a) => {
      if (!a.strategy || typeof a.strategy !== 'string') return Promise.resolve({ ok: false, error: 'asset_sweep requires "strategy" (a strategy id from list_strategies)' })
      return corePost('/asset_sweep', {
        strategy: a.strategy,
        tf: a.tf ?? '1m',
        category: a.category ?? 'all',
        params: a.params,
        objective: a.objective ?? 'netPnl',
        minTrades: a.minTrades ?? 8,
        maxAssets: a.maxAssets ?? 40,
        direction: a.direction,
      })
    },
  },
  // ---------- risk & execution ----------
  {
    name: 'risk_calculator',
    description: 'Position-sizing math. For CFD/spot: stake so a stop-loss hits exactly riskPct of the balance. For binary: recommended stake (fixed-fraction) and the breakeven win rate implied by the payout.',
    args: '{"balance": 10000, "riskPct": 1.0, "stopPct": 0.3, "payout": 0.85, "kind": "cfd|binary|turbo|digital"}',
    run: async (a) => {
      let balance = Number(a.balance ?? 0)
      const kind = String(a.kind ?? 'cfd')
      if (!balance) {
        const acc = (await coreGet('/account')) as { ok: boolean; account?: { balance: number; liveBalance: number | null; source: string } }
        const acct = acc.account
        balance = acct ? (acct.source === 'iq' ? acct.liveBalance ?? acct.balance : acct.balance) : 10000
      }
      const riskPct = Number(a.riskPct ?? 1)
      const stopPct = Number(a.stopPct ?? 0.3)
      const payout = Number(a.payout ?? 0.85)
      const riskAmount = (balance * riskPct) / 100
      if (kind === 'cfd') {
        const stake = stopPct > 0 ? riskAmount / (stopPct / 100) : riskAmount
        return {
          ok: true,
          kind,
          balance,
          riskAmount: Math.round(riskAmount * 100) / 100,
          stopPct,
          stake: Math.round(Math.min(stake, balance) * 100) / 100,
          formula: 'stake = (balance * riskPct/100) / (stopPct/100)',
        }
      }
      const fixedFraction = Math.round(balance * (riskPct / 100) * 100) / 100
      const breakeven = 100 / (100 + payout * 100) * 100
      return {
        ok: true,
        kind,
        balance,
        stake: Math.round(fixedFraction * 100) / 100,
        riskAmount: Math.round(riskAmount * 100) / 100,
        payout,
        breakevenWinRate: Math.round(breakeven * 10) / 10,
        note: `Win rate must exceed ${Math.round(breakeven * 10) / 10}% at ${Math.round(payout * 100)}% payout to be profitable.`,
      }
    },
  },
  {
    name: 'place_trade',
    description: 'Place a PAPER trade through the risk manager. Kinds: binary (expiry in bars), turbo (short expiry, min 30s), digital (strike + expiry in seconds), cfd (margin with leverage + TP/SL %). All instruments support all kinds.',
    args: '{"asset": "EURUSD", "tf": "1m", "side": "call|put", "kind": "binary|turbo|digital|cfd", "amount": 10, "expiryBars": 1, "expirySec": 300, "strikeOffsetPct": 0, "leverage": 10, "tp": 0.4, "sl": 0.25, "strategy": "optional-id", "note": "why"}',
    run: (a, ctx) => {
      ctx.emit({ type: 'status', text: 'placing paper order…' })
      return corePost('/trade', {
        asset: a.asset,
        tf: a.tf ?? '1m',
        side: a.side,
        kind: a.kind ?? 'binary',
        amount: a.amount ?? 10,
        expiryBars: a.expiryBars ?? 1,
        expirySec: a.expirySec,
        strikeOffsetPct: a.strikeOffsetPct,
        leverage: a.leverage,
        tp: a.tp,
        sl: a.sl,
        mode: 'paper',
        strategy: a.strategy,
        note: a.note,
      })
    },
  },
  {
    name: 'close_position',
    description: 'Close an open position early by its id.',
    args: '{"id": "position-id"}',
    run: (a) => corePost('/close', { id: a.id }),
  },
  {
    name: 'positions',
    description: 'List currently open paper positions with live status.',
    args: '{}',
    run: () => coreGet('/positions?status=open'),
  },
  {
    name: 'trade_history',
    description: 'Recent closed trades with P&L.',
    args: '{"limit": 20}',
    run: (a) => coreGet(`/history?limit=${Math.min(Math.max(Math.round(Number(a.limit ?? 20)) || 20, 1), 500)}`),
  },
  {
    name: 'account',
    description: 'Account state for whichever ledger is ACTIVE (source: "paper" or "iq"). On "iq", use liveBalance (not balance - that is the dormant paper ledger) and balanceMode (PRACTICE/REAL); dayPnl/totalPnl are already computed against the correct ledger server-side. On "paper", use balance.',
    args: '{}',
    run: () => coreGet('/account'),
  },
  // ---------- AI Trader (the LLM "human at the desk" opportunity trader) ----------
  {
    name: 'ai_trader_status',
    description: 'AI Trader snapshot: full config (enabled/live, scanMode single|selected|global, asset(s), tf, intervalMin, stake, kind, minConfidence, expiryChoices, maxConcurrent, maxScanPerCycle, stakePlan) plus running state and lastError. This is a DIFFERENT engine from the autopilot bots (autopilot_status) - it is one LLM "human at the desk" that scans opportunities and reasons its own trade using its own candle/swing analysis PLUS a wide desk briefing (next-candle oracle, Accute, tick desk, OTC velocity footprint, Reversal, Technical Summary, the governance seats, and a self-chosen subset of optional sources like confluence screener, SMC scan, MSL/meta-strategy and more), not a fixed strategyId. "live:false" means SHADOW mode - it decides and logs every cycle but places nothing; always say so before reporting any decision as a real trade. Check this before answering any question about what the AI Trader is doing, why it traded or skipped, or to confirm its current mode/config.',
    args: '{}',
    run: () => coreGet('/ai_trader_status'),
  },
  {
    name: 'ai_trader_decisions',
    description: 'AI Trader\'s decision log (newest first): every cycle it ever ran, including skips, with direction/confidence/expiry/reasoning/acted/positionId/provider/model/error. This is the ONLY way to see WHY it skipped or what it reasoned on a given asset+cycle - use it whenever the user asks "why didn\'t it trade", "what did it decide on X", or to review its recent call quality. args: {limit?: number (default 100, max 500)}.',
    args: '{"limit": 100}',
    run: (a) => coreGet(`/ai_trader_decisions?limit=${Math.max(1, Math.min(500, Number(a.limit ?? 100)))}`),
  },
  {
    name: 'ai_trader_configure',
    description: 'Patch AI Trader config (same patch-whatever-fields-are-present contract as autopilot/meta-trader config) - only send the fields that changed, using these EXACT field names: {enabled:true/false}, {live:true/false} (going live means it will place REAL risk-gated orders on non-skip decisions - confirm with the user before flipping live:true, exactly like arming an autopilot bot), {scanMode, asset, selectedAssets, tf, intervalMin, stake, kind, minConfidence, expiryChoices, maxConcurrent, maxScanPerCycle, stakePlan, provider, appUrl}. The provider override field is named "provider" (NOT llmProvider/model) and only affects the local-fallback call path, not the primary app-side LLM choice - see AI_TRADER_KNOWLEDGE for what actually controls the primary path. Follow the same DEPLOYMENT CONFIRMATION PROTOCOL as bot_create before turning live on.',
    args: '{}',
    run: (a) => corePost('/ai_trader_config', a),
  },
  {
    name: 'ai_trader_run_now',
    description: 'Manually trigger one AI Trader cycle immediately instead of waiting out intervalMin - use when the user says "have it decide now" / "run the AI trader" / to test a config change right away.',
    args: '{}',
    run: () => corePost('/ai_trader_run_now', {}),
  },
  // ---------- Brain Trader (one saved MSL strategy + AI say-so, one candidate at a time) ----------
  {
    name: 'brain_trader_status',
    description: 'Brain Trader snapshot: config (enabled/live, tf, metaStrategyId, watchMode/marketScope/assets, stake/stakePlan, maxOpen, expiries), runtime (pending candidates, stale/fresh pair counts, compounding pot/rollN/halted, nextStake) and hit-rate stats for ALL / approved / vetoed signals. Read this before answering anything about how it is doing - never guess. See the BRAIN TRADER knowledge block.',
    args: '{}',
    run: () => coreGet('/brain_trader_status'),
  },
  {
    name: 'brain_trader_decisions',
    description: 'Brain Trader decision log, newest first (shadow and live): each signal with the AI reviewer\'s approve/veto reasoning, status (approved|vetoed|ai_unavailable|no_ai_needed|rate_limited), chosen expiry/stake and the outcome.',
    args: '{"limit": 50}',
    run: (a) => coreGet(`/brain_trader_decisions?limit=${Math.max(1, Math.min(500, Number(a.limit ?? 50)))}`),
  },
  {
    name: 'brain_trader_preview',
    description: 'Run the Brain Trader\'s configured MSL strategy on ONE asset right now - direction, confidence and the script notes. No AI call, no order. Use to test a strategy before enabling.',
    args: '{"asset": "EURUSD", "tf": "1m"}',
    run: (a) => coreGet(`/brain_trader_preview?asset=${encodeURIComponent(String(a.asset ?? ''))}&tf=${encodeURIComponent(String(a.tf ?? '1m'))}`),
  },
  {
    name: 'brain_trader_configure',
    description: 'Patch Brain Trader config - send only changed fields, EXACT names: enabled, live (true places REAL orders: only when the user explicitly asked, otherwise leave SHADOW), tf, direction, metaStrategyId, minConfidence, expiriesSec, defaultExpirySec, requireAi, maxReviewsPerHour, stake, maxOpen, kind, watchMode ("all"|"selected"), marketScope ("all"|"real"|"otc"), cooldownSec, assets, stakePlan ({kind:"compound", base, rollPct, payoutCap, stopOnLoss} or null for flat). Confirm live or compounding changes with the user in plain words.',
    args: '{}',
    run: (a) => corePost('/brain_trader_config', a),
  },
  {
    name: 'brain_trader_restart',
    description: 'Revive a halted Brain Trader compounding cycle (a loss halted it): clears the halt and re-seeds the pot at base. Only when the user asks.',
    args: '{}',
    run: () => corePost('/brain_trader_restart', {}),
  },
  {
    name: 'day_levels',
    description: 'Liquidity map for one pair: previous UTC day high/low (PDH/PDL), today high/low so far, previous week high/low (PWH/PWL) and the latest Asia / London / New York session ranges (fixed UTC hours, no DST). Each level has its price, signed ATR distance, swept flag and the latest bar that took it and closed back inside (a stop-hunt read), plus the nearest UNSWEPT level above and below price (the likely draws). Reads up to 2200 bars of tf (default 5m, about 7 days; a level only appears when the data covers it). Descriptive, not a forecast, no measured edge.',
    args: '{"asset": "EURUSD", "tf": "5m"}',
    run: (a) => coreGet(`/levels?asset=${encodeURIComponent(String(a.asset ?? ''))}&tf=${encodeURIComponent(String(a.tf ?? '5m'))}`),
  },
  {
    name: 'smt_scan',
    description: 'SMT divergence (Smart Money Technique) between two co-moving pairs: one makes a new extreme in the last few bars (recent vs the prior lookback window, closed candles) and its partner fails to confirm - bearish at highs, bullish at lows. Give a+b+tf for one pair (inverse:true for an inversely related pair like EURUSD vs USDCHF), or just tf for the board of default pairs (EURUSD/GBPUSD, AUDUSD/NZDUSD, EURUSD/USDCHF inverse, the OTC twins, EURJPY/GBPJPY, XAUUSD/XAGUSD) that are open. Refuses pairs whose return correlation before the window is below 0.5. Descriptive only, no measured edge.',
    args: '{"a": "EURUSD", "b": "GBPUSD", "tf": "1m", "lookback": 24, "recent": 8, "inverse": false}',
    run: (a) => {
      const p = new URLSearchParams()
      p.set('tf', String(a.tf ?? '1m'))
      if (a.a && a.b) { p.set('a', String(a.a)); p.set('b', String(a.b)) }
      if (a.lookback !== undefined) p.set('lookback', String(Number(a.lookback)))
      if (a.recent !== undefined) p.set('recent', String(Number(a.recent)))
      if (a.inverse) p.set('inverse', '1')
      return coreGet(`/smt?${p.toString()}`)
    },
  },
  {
    name: 'pv_scan',
    description: 'Price-vs-volume scan of every open pair on a timeframe: volumeOk (does volume vary), corrAbs/corrRet, tilt, relVol per pair, plus a REAL vs OTC comparison. Closed candles, 30s cache (refresh:true forces). Descriptive, not a forecast - OTC/flat-volume pairs report volumeOk false.',
    args: '{"tf": "1m", "refresh": false}',
    run: (a) => coreGet(`/pv_scan?tf=${encodeURIComponent(String(a.tf ?? '1m'))}${a.refresh ? '&refresh=1' : ''}`),
  },
  {
    name: 'range_map_start',
    description: 'Start the RANGE MAP (background job, returns at once): backtests ONE fixed mean-reversion fade (OU z >= zEntry, half-life 2-20 bars, RSI confirm) on each pair\'s archived candles to find which pairs actually mean-revert, instead of forcing a fade on a pair that is not ranging. Yields to the event loop between pairs so the kernel stays responsive. Fields (all optional): tf (default 1m), scope all|real|otc, limit (pairs, default 40, max 150), assets (explicit tickers), bars (archived bars per pair, default 1500, max 5000), expiryBars (default 3), zEntry (default 1.5), payout (default 0.85, sets breakeven), scanExpiry (default true: for pairs with 20+ trades also re-run the same fades with expiry = 0.5/1/1.5/2 x the pair half-life and report expiryScan with a suggestedExpiryMin; best-of-five is itself in-sample). Poll range_map for progress and the ranked result. Descriptive and in-sample - say so: it ranks past behaviour, not a forecast.',
    args: '{"tf": "1m", "scope": "all", "limit": 40, "bars": 1500, "expiryBars": 3, "zEntry": 1.5}',
    run: (a) =>
      corePost('/range_map_start', {
        ...(a.tf !== undefined ? { tf: String(a.tf) } : {}),
        ...(a.scope !== undefined ? { scope: String(a.scope) } : {}),
        ...(a.limit !== undefined ? { limit: Number(a.limit) } : {}),
        ...(Array.isArray(a.assets) ? { assets: (a.assets as unknown[]).map(String) } : {}),
        ...(a.bars !== undefined ? { bars: Number(a.bars) } : {}),
        ...(a.expiryBars !== undefined ? { expiryBars: Number(a.expiryBars) } : {}),
        ...(a.zEntry !== undefined ? { zEntry: Number(a.zEntry) } : {}),
        ...(a.payout !== undefined ? { payout: Number(a.payout) } : {}),
        ...(a.scanExpiry !== undefined ? { scanExpiry: a.scanExpiry !== false } : {}),
      }),
  },
  {
    name: 'range_map',
    description: 'Progress and result of the range map run: status (idle/running/done/error), progress, then rows per pair (trades, winRate, winRateLow95 = 95% lower bound, win rate of each third of the history, consistent, holdsUp, and the pair\'s current OU read: halfLife, z, stretched, fadeFiresNow), ranked (best lower bound first), watchlist (pairs that hold up - ready to paste into Meta Trader / Omni Trader assets), real-vs-OTC group stats and skipped pairs. holdsUp = 20+ trades, 95% lower bound above breakeven and every third above breakeven. In-sample on archived history with overlapping trades: never present a high win rate over a few dozen trades as an edge.',
    args: '{}',
    run: () => coreGet('/range_map'),
  },
  // ---------- autopilot fleet ----------
  {
    name: 'autopilot_status',
    description: 'List every autopilot bot: config (strategy, watchlist, tf, limits) plus live stats (armed, trades today, P&L, streak). Check forcedUnvalidated on each bot - true means it was armed with force:true PAST a failing research gate (no/stale/non-robust walk-forward) on the user\'s explicit say-so, not a validated edge. Always call that out when reporting on a forced bot, never present it as if it passed the normal gate.',
    args: '{}',
    run: () => coreGet('/bots'),
  },
  {
    name: 'compound_plan',
    description: 'Compute a compounding stake schedule for a seed stake: pot starts at base (e.g. $1), every win multiplies the pot by (1 + rollPct*payout), stake_n = rollPct% of pot_n. PAYOUT IS HARD-CAPPED AT 70%: ask for 0.92 and the engine still compounds at 0.70 (response shows rawPayout + capped:true) - the excess broker payout is skimmed to the balance, never compounded. Full roll at the 70% cap: 1, 1.70, 2.89, 4.91, 8.35... PERIODS: pass periods (e.g. 7) to bound the cycle - the ladder stops at the Nth win and returns cycleProfit (what a perfect run banks). DE-RISK: pass deriskAfter + deriskPct (e.g. 5 + 50) - after that many wins the ladder switches to staking only that % of the pot (phase:"derisk" rows), exactly how the deployed bot will behave. Use it to SHOW the user how far their seed compounds before deploying a compounding bot. Args: base (seed stake, default 1), payout (0-1, optional - capped at 0.70 anyway), steps (default 10), rollPct (default 100), maxStake (optional per-trade cap - response marks hitCapAt), periods, deriskAfter, deriskPct, onComplete (halt|reseed).',
    args: '{"base": 1, "payout": 0.7, "steps": 10, "rollPct": 100, "periods": 7, "deriskAfter": 5, "deriskPct": 50}',
    run: (a) => {
      const p = new URLSearchParams()
      if (a.base !== undefined) p.set('base', String(Number(a.base)))
      if (a.payout !== undefined) p.set('payout', String(Number(a.payout)))
      if (a.steps !== undefined) p.set('steps', String(Math.round(Number(a.steps))))
      if (a.rollPct !== undefined) p.set('rollPct', String(Number(a.rollPct)))
      if (a.maxStake !== undefined) p.set('maxStake', String(Number(a.maxStake)))
      if (a.periods !== undefined) p.set('periods', String(Math.round(Number(a.periods))))
      if (a.deriskAfter !== undefined) p.set('deriskAfter', String(Math.round(Number(a.deriskAfter))))
      if (a.deriskPct !== undefined) p.set('deriskPct', String(Number(a.deriskPct)))
      if (a.onComplete !== undefined) p.set('onComplete', String(a.onComplete))
      return coreGet(`/compound_plan?${p.toString()}`)
    },
  },
  {
    name: 'bot_create',
    description: 'Create or update an autopilot bot. LIVE MODE: pass live:true (+ optional livePollMs 1000-10000, default 2000) for a bot whose strategyId is a saved SCRIPT "meta:*" spec - it then evaluates the script every few seconds on the FORMING candle / ticks / ff.* like the Omni Trader instead of once per closed candle (first 6 watchlist pairs, not with universeSweep). Required: watchlist (array of tickers), strategyId (from list_strategies - builtin ids, AI-learned "custom:*" ids from the Strategy Lab, OR "meta:*" ids from meta_strategy_list - a saved Meta-Strategy Lab combo composed from live panel reads, not candles; since it can\'t be backtested/walk-forward validated, bot_create\'s research gate always fails it, so arming it needs force:true after you\'ve told the user it\'s unvalidated-by-construction), tf. Optional: name, kind (binary|turbo|digital|cfd), stake, expiryBars, expirySec (TIME-based expiry in seconds for digital bots - "15 minute expiry" = kind digital + expirySec 900, independent of tf), session (all|london|newyork|overlap|asia|sydney - only trade inside that UTC window; overlap = London x New York 13:00-17:00 UTC), minScore (min |signal score| to trade, default 55), direction (both|call|put), regime (all|trend|range|avoid-volatile - trend/range now check the same TRENDING/RANGING/VOLATILE/MIXED classification as regime_playbook, not just Markov bull/bear; avoid-volatile allows any direction but blocks entries during a vol spike), maxOpen, cooldownSec, dailyProfitTarget, dailyLossLimit, enabled, stakePlan. COMPOUNDING: pass stakePlan {kind:"compound", base:1, rollPct:100, maxStake:50} to roll a pot - the first trade stakes base, every win folds the payout into the pot. PAYOUT IS CAPPED AT 70% (payoutCap, max 70 - higher broker payouts are skimmed to balance, never compounded). STOP-ON-LOSS (default true): one loss ENDS the cycle - the bot stands down until the user restarts it with bot_restart; pass stopOnLoss:false to keep the legacy re-seed-and-continue roll instead (set maxOpen:1 for a clean one-trade-at-a-time ladder; stake is then ignored). PERIODS: stakePlan.periods (e.g. 7) bounds the cycle - the Nth WIN completes it; onComplete "halt" (default) stands down until bot_restart, "reseed" auto-starts a fresh cycle. DE-RISK: stakePlan.deriskAfter + deriskPct (e.g. 5 + 50) - after that many wins the bot stakes only that % of the pot ("continue with half the 5th-period amount"), so a late loss cannot give back the whole ladder. Show the ladder first with compound_plan (pass the same periods/derisk). Bots trade automatically on candle close and are always subject to the global risk manager. FORCE (force: true): bypasses the research gate (no/stale/non-robust walk-forward verdict) so the bot arms anyway. This is a deliberate, user-requested override for an edge the USER has verified themselves - never your own default, never used to route around a gate you just hit. Only pass force:true when the user has explicitly said the word "force" (or unambiguously equivalent - "deploy it anyway", "I verified the data myself, proceed") AFTER you told them the gate failed and why. Still show the real walkforward/liveDataPct numbers first - force does not mean skip the check, it means arm despite a check that failed. A forced bot is persisted and reported with forcedUnvalidated:true; always say so plainly when confirming the deploy, and never let it look indistinguishable from a validated bot.',
    args: '{"name": "EUR compound 7p", "watchlist": ["EURUSD", "GBPUSD", "USDJPY"], "strategyId": "confluence-core", "tf": "2m", "kind": "digital", "expirySec": 900, "session": "overlap", "stakePlan": {"kind": "compound", "base": 1, "rollPct": 100, "payoutCap": 70, "stopOnLoss": true, "periods": 7, "deriskAfter": 5, "deriskPct": 50, "onComplete": "halt"}, "minScore": 55, "maxOpen": 1, "enabled": true, "force": false}',
    run: (a) => {
      // A bot trades autonomously and repeatedly - a silently-defaulted
      // watchlist/strategyId/tf (rather than an explicit error) would arm it
      // on the wrong instrument/strategy with no visible sign anything was
      // wrong, unlike a one-off analysis call. Require them explicitly,
      // same discipline as run_strategy/backtest/optimize_strategy.
      if (!a.id) {
        if (!Array.isArray(a.watchlist) || a.watchlist.length === 0) {
          return Promise.resolve({ ok: false, error: 'bot_create requires a non-empty "watchlist" array - refusing to silently default to the active chart asset' })
        }
        if (!a.strategyId || typeof a.strategyId !== 'string') {
          return Promise.resolve({ ok: false, error: 'bot_create requires "strategyId" (from list_strategies, a "custom:*" lab id, or a "meta:*" id from meta_strategy_list)' })
        }
        if (!a.tf || typeof a.tf !== 'string') {
          return Promise.resolve({ ok: false, error: 'bot_create requires "tf"' })
        }
      }
      return corePost('/bot_save', {
        ...a,
        stake: a.stake !== undefined ? Number(a.stake) : undefined,
        minScore: a.minScore !== undefined ? Number(a.minScore) : undefined,
        maxOpen: a.maxOpen !== undefined ? Number(a.maxOpen) : undefined,
        cooldownSec: a.cooldownSec !== undefined ? Number(a.cooldownSec) : undefined,
        force: Boolean(a.force),
      })
    },
  },
  {
    name: 'bot_toggle',
    description: 'Start or stop an autopilot bot by id. Pass enabled true to arm, false to stop. Omit enabled to flip the current state. force:true bypasses the research gate when (re)arming - same rule as bot_create\'s force: only after the user has explicitly said to force/deploy-anyway past a gate failure you already explained, never on your own initiative. A forced arm is persisted as forcedUnvalidated:true.',
    args: '{"id": "bot-abc123", "enabled": true, "force": false}',
    run: (a) => corePost('/bot_toggle', { id: a.id, ...(a.enabled === undefined ? {} : { enabled: Boolean(a.enabled) }), force: Boolean(a.force) }),
  },
  {
    name: 'bot_restart',
    description: 'Restart a COMPOUND bot\'s cycle (use after a stop-on-loss halt - the bot stands down with "cycle ended", or after a periods-complete stand-down - "cycle complete"). Clears the halt and re-seeds the pot to base so the next trade bets the seed stake again. Only applies to compound stake plans; ask the user before restarting.',
    args: '{"id": "bot-abc123"}',
    run: (a) => corePost('/bot_restart', { id: a.id }),
  },
  {
    name: 'bot_delete',
    description: 'Delete an autopilot bot permanently (its trade history stays in the journal).',
    args: '{"id": "bot-abc123"}',
    run: (a) => corePost('/bot_delete', { id: a.id }),
  },
  {
    name: 'research_gate_toggle',
    description: 'GLOBAL on/off switch for the research gate (covers BOTH the built-in walk-forward gate and the AI-Lab holdout gate). While OFF, every bot - new or re-armed - skips validation entirely and arms with forcedUnvalidated:true, no per-bot force needed. This is a deliberate, explicit user decision because it removes ALL validation requirements fleet-wide, not a casual toggle - only call it when the user has clearly asked to disable/enable the research gate (or "stop blocking my bots", "I don\'t want the validation check"), and always tell them plainly, right after, what state it\'s now in and that any bot armed while it\'s off has not had its edge checked at all.',
    args: '{"enabled": false}',
    run: (a) => corePost('/research_gate_toggle', { enabled: Boolean(a.enabled) }),
  },
  {
    name: 'research_gate_status',
    description: 'Check whether the global research gate is currently enabled or disabled.',
    args: '{}',
    run: () => coreGet('/research_gate'),
  },
  // ---------- strategy lab: the AI learning agent ----------
  {
    name: 'lab_learn',
    description:
      'LEARN A PAIR - run the AI learning agent over one instrument\'s candle history. It mines edge-bearing events across the FULL pattern vocabulary: 30+ candlestick formations, wide-range bar expansions, Heiken Ashi structures (flip / streak / strong bars), Renko brick structures (young flip / streak, ATR-sized bricks - see the renko chart) and Point & Figure breakout patterns (double/triple top-bottom, fire only on the bar that painted the box), line patterns (Donchian breakouts, higher-highs-lows runs) and its own invented indicators (rsi/bbpos/zscore/donchianpos/macdz/slope/streak/wickbias/emasign/hadist/bodypos/psar/fractal, plus the generic madist/osc0100/oscpm100/oscz/trenddist/bandpos/volflow/levels families covering the rest of the TA suite) - then measures each event\'s win-rate edge vs the horizon, weights the survivors by edge, calibrates a confluence threshold and backtests the composed spec (full sample + an honest HOLDOUT on the last 30%). Args: asset (required), tf (default 1m), basis ("candles" = raw OHLC default, "heikin" = learn on the Heiken-Ashi transform of the same feed - outcomes always settle on real prices; pick heikin when the user thinks in HA / smooth-trend terms), bars (default 1200 max 2200), horizon (bars ahead, default 1), minSamples (default 30; auto-relaxed on thin history), minEdge (win-rate pts above 50, default 1.5), maxSignals (default 8), payout (default 0.7 = the compounding cap), mineCombos (bool, default true - also searches 2-signal AND combos, 2-signal OR combos and 3-signal AND combos built from the best individual signals, producing synthetic "group" signals (kind:"group", op:"and"|"or", nested signals[]) alongside the normal candle/bar/ha/line/indicator ones whenever a combo beats the best single signal; pass false to mine only single signals, the old behavior), name. Returns: signals table (kind, n, winRate, edgePts, weight, selected - a "group" row\'s kind reads "group" and its nested signals compose with AND/OR, recognize it when reading back the table, not just when authoring one yourself), the spec (deployable), calibration sweep, backtest + holdout metrics and breakevenWinRate for the payout. Present the numbers honestly (especially holdout vs breakeven). If ok:false, no event cleared the filters - report it and offer different params/pair. Deploy through lab_save + bot_create with strategyId custom:<id>.',
    args: '{"asset": "EURUSD", "tf": "1m", "basis": "candles", "bars": 1200, "horizon": 1, "minSamples": 30, "minEdge": 1.5, "maxSignals": 8, "payout": 0.7, "mineCombos": true}',
    run: (a) =>
      corePost('/lab_learn', {
        asset: String(a.asset),
        ...(a.tf !== undefined ? { tf: String(a.tf) } : {}),
        ...(a.basis !== undefined ? { basis: String(a.basis) } : {}),
        ...(a.bars !== undefined ? { bars: Number(a.bars) } : {}),
        ...(a.horizon !== undefined ? { horizon: Number(a.horizon) } : {}),
        ...(a.minSamples !== undefined ? { minSamples: Number(a.minSamples) } : {}),
        ...(a.minEdge !== undefined ? { minEdge: Number(a.minEdge) } : {}),
        ...(a.maxSignals !== undefined ? { maxSignals: Number(a.maxSignals) } : {}),
        ...(a.payout !== undefined ? { payout: Number(a.payout) } : {}),
        ...(a.mineCombos !== undefined ? { mineCombos: Boolean(a.mineCombos) } : {}),
        ...(a.name !== undefined ? { name: String(a.name) } : {}),
      }),
  },
  {
    name: 'lab_backtest',
    description:
      'Backtest a CUSTOM spec on a pair - either a saved lab id ("custom:...") or an INLINE spec you compose yourself (you are allowed to invent your own combinations: the DSL accepts signals of kind "candle" (name = a library pattern, e.g. "Bullish Engulfing"), "bar" (variant wide-bull|wide-bear, atrK), "ha" (variant flip-up|flip-down|streak-up|streak-down|strong-bull|strong-bear, len), "line" (variant breakout-up|breakout-down|hh-hl|lh-ll, lookback), "renko" (variant flip-up|flip-down|streak-up|streak-down, len - flip = brick trend reversed to dir within the last len bricks, streak = len same-color bricks; ATR-sized bricks like the renko-flip builtin, or fixed brickSize), "pf" (variant double-top-breakout|double-bottom-breakdown|triple-top-breakout|triple-bottom-breakdown, reversalBoxes 1-10 - fires ONLY on the bar that painted the breakout box, so expect few occurrences; ATR-sized boxes like the pf-breakout builtin, or fixed boxSize) and "indicator" (ind: rsi|bbpos|zscore|donchianpos|macdz|slope|streak|wickbias|emasign|hadist|bodypos|psar|fractal|madist|osc0100|oscpm100|oscz|trenddist|bandpos|volflow|levels, params {period|fast|slow|mult|afStep|afMax (psar)|left|right (fractal, flank bars each side, default 2)}, type - REQUIRED for the 8 generic families, picks the specific indicator: madist: sma|ema|wma|dema|tema|trima|kama|hma|vwma|zlema|t3|mcginley|linreg|midpoint; osc0100 (native 0-100): stochk|stochd|stochrsik|stochrsid|willr|ultosc|aroonup|aroondown|mfi; oscpm100 (native ~-100..100): cci|cmo|tsi|rvi|aroonosc; oscz (self- or ATR-scaled): roc|mom|ppo|apo|trix|dpo|kst|qstick|awesomeosc|fisher|massindex|natr|histvol|stddev|atrz|hilbert|ulcer; trenddist (signed breakout distance/ATR): supertrend|chandelier|ichimoku; bandpos (0..1 position in band): keltner|envelope; volflow (rolling z-score, except cmf/vwapdist which are natively scaled): obv|ad|cmf|forceindex|eom|nvi|pvi|klinger|chaikinosc|vwapdist; levels (signed distance/ATR to nearest static level): pivot|fib. op ">"|"<", threshold)) and "group" ({kind:"group", op:"and"|"or", signals:[<2+ nested signal defs of any of the kinds above>], dir:"call"|"put", weight}) - composes 2+ underlying signals with AND/OR logic into one synthetic signal that votes as a single unit (op:"and" fires only when every nested signal agrees, op:"or" fires when any one does). You may author your own "group" signals by hand, and lab_learn\'s auto-combo-mining (mineCombos, default true) already produces them automatically inside a learned spec\'s signals[] when a 2- or 3-signal AND/OR combo beats the best single signal - recognize and read back a "group" entry in a saved/learned spec the same as any other signal kind, not just when you invent a new one. Every signal: {kind, ..., dir: "call"|"put", weight 1-50} - dir may INVERT the textbook meaning to fade a pattern. Spec: {name, signals[], minScore 5-95, minVotes 1-6, horizon}. Weights vote bull-minus-bear; a trade needs |score| >= minScore AND >= minVotes agreeing signals. Returns full-sample + holdout metrics and the breakeven win rate. Use to iterate on your own ideas BEFORE proposing deployment. Args: id OR spec, asset, tf, payout (default 0.7), amount (default 10), horizon.',
    args: '{"asset": "EURUSD", "tf": "2m", "payout": 0.7, "spec": {"name": "HA fade", "signals": [{"kind": "ha", "variant": "flip-up", "len": 2, "dir": "put", "weight": 20}, {"kind": "indicator", "ind": "rsi", "params": {"period": 14}, "op": ">", "threshold": 70, "dir": "put", "weight": 20}], "minScore": 45, "minVotes": 2, "horizon": 1}}',
    run: (a) =>
      corePost('/lab_backtest', {
        ...(a.id !== undefined ? { id: String(a.id) } : {}),
        ...(a.spec !== undefined ? { spec: a.spec } : {}),
        ...(a.asset !== undefined ? { asset: String(a.asset) } : {}),
        ...(a.tf !== undefined ? { tf: String(a.tf) } : {}),
        ...(a.payout !== undefined ? { payout: Number(a.payout) } : {}),
        ...(a.amount !== undefined ? { amount: Number(a.amount) } : {}),
        ...(a.horizon !== undefined ? { horizon: Number(a.horizon) } : {}),
      }),
  },
  {
    name: 'lab_save',
    description:
      'Save a lab spec (from lab_learn, or your own invention validated with lab_backtest) into the learned-strategy library - it becomes strategyId "custom:<id>" that bot_create accepts like any builtin. Args: spec (required - pass the spec object verbatim), name (overrides spec.name), id (to overwrite an existing lab strategy), asset, tf, stats (attach the backtest/holdout metrics you got).',
    args: '{"name": "EURUSD 1m HA reversion", "asset": "EURUSD", "tf": "1m", "spec": {"name": "EURUSD 1m HA reversion", "signals": [{"kind": "ha", "variant": "flip-down", "len": 2, "dir": "put", "weight": 25}], "minScore": 45, "minVotes": 1, "horizon": 1}}',
    run: (a) =>
      corePost('/lab_save', {
        spec: a.spec,
        ...(a.name !== undefined ? { name: String(a.name) } : {}),
        ...(a.id !== undefined ? { id: String(a.id) } : {}),
        ...(a.asset !== undefined ? { asset: String(a.asset) } : {}),
        ...(a.tf !== undefined ? { tf: String(a.tf) } : {}),
        ...(a.stats !== undefined ? { stats: a.stats } : {}),
      }),
  },
  {
    name: 'lab_list',
    description: 'List the learned-strategy library: id (custom:*), spec summary, asset/tf and the saved backtest/holdout stats. These ids are valid strategyIds for bot_create. VERIFICATION: always call this right after lab_save (or trust create_strategy\'s own built-in verification) and confirm the exact id string is present before telling the user a strategy is saved/deployable - an "ok:true" from a save call is not proof of persistence.',
    args: '{}',
    run: () => coreGet('/lab_list'),
  },
  {
    name: 'lab_delete',
    description: 'Delete a learned strategy from the lab library by id. Bots already configured with it keep running.',
    args: '{"id": "custom:eurusd-1m-lab"}',
    run: (a) => corePost('/lab_delete', { id: String(a.id) }),
  },
  {
    name: 'engines_edge',
    description:
      'Research "WHICH CHART ENGINES CARRY EDGE" in ONE call - merges BOTH feedback loops the OS runs on the chart engines: (1) the live Signal-Panel honesty loop (every panel read is resolved at its own expiry on real prices and attributed per engine - renko / P&F / range / tick / footprint / Heikin Ashi / candle math, real + OTC markets, option and CFD kinds) and (2) the deep-history lab loop (each engine vote replayed as a lab EngineVoteSignal through the REAL binary settlement engine over each selected asset\'s trailing candles, pooled per engine+direction, scored with a Wilson 95% interval against the payout breakeven). One row per engine: verdict (edge = Wilson LB clears breakeven by +2pts on >= minN trades; watch = winRate above breakeven but LB unproven; thin = n < minN; coinflip; fade = Wilson UB BELOW breakeven - the engine is confidently WORSE than a coin, so testing the INVERTED vote is a legitimate research follow-up; live-only = OTC velocity footprint, which history cannot mine), n, winRate, wilsonLB/UB, edgeLB, per-direction breakdowns with the top assets each side fired on, the live per-kind columns, the payout breakeven, and labSpecs (engine specs already learned in the Strategy Lab with their backtest records). THE tool for "which engines carry edge", "is renko actually working", "what should I stop trusting", "what\'s actually working". ALWAYS say the sample sizes out loud in your verdict (a 56% win rate on n=18 is noise, not edge). Follow up on edge/watch rows with backtest / optimize_strategy / walkforward / lab_learn on the top assets; treat fade rows as inversion candidates to TEST, not as confirmed trades.',
    args: '{ "tf": "1m", "assets": "EURUSD-OTC,BTCUSD", "window": 420, "expiryBars": 1, "payout": 0.85, "minN": 30 } (all optional - default tf 1m, active asset + top open assets, max 6 tickers)',
    run: async (a) => {
      const qs = new URLSearchParams()
      const put = (k: string, v: unknown) => {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
      }
      put('tf', normalizeTf(a.tf))
      put('assets', a.assets)
      put('window', a.window)
      put('expiryBars', a.expiryBars)
      put('payout', a.payout)
      put('minN', a.minN)
      return coreGet(`/engines_edge${qs.toString() ? `?${qs}` : ''}`)
    },
  },
  {
    name: 'create_strategy',
    description:
      'BUILD A STRATEGY END-TO-END, ONE CALL - this is what "build me a strategy" / "create your own strategy on X" should call. Two modes: (1) AUTO - pass just name/asset/tf (and optionally basis/bars/horizon/minSamples/minEdge/maxSignals) and it runs the full lab_learn discovery over the FULL indicator/pattern vocabulary (candles, bars, HA, line breaks, and every lab_backtest indicator family - rsi/bbpos/zscore/donchianpos/macdz/slope/streak/wickbias/emasign/hadist/bodypos/psar/fractal/madist(every MA)/osc0100+oscpm100+oscz(every oscillator)/trenddist(supertrend|chandelier|ichimoku)/bandpos(keltner|envelope)/volflow(every volume indicator)/levels(pivot|fib)) - it will find and combine whatever indicators actually carry edge for that pair, you do not need to guess which one. (2) MANUAL - pass signals (the same array lab_backtest accepts) to test YOUR specific idea (e.g. a fractal+PSAR confluence) instead of auto-discovery. Either way it backtests full-sample + an honest HOLDOUT (last 30%), and by default AUTO-SAVES to the lab library (strategyId "custom:<id>", ready for bot_create) ONLY if the holdout win rate clears breakeven by minHoldoutEdge points (default 1.5) on at least minHoldoutTrades trades (default 15) - pass save:false to just validate without saving. Returns {passed, saved, strategyId, spec, backtest, holdout, breakevenWinRate, note}. If passed:false, report the honest numbers and do NOT claim it was deployed - propose a different pair/tf/indicator mix or offer it as an unsaved idea. Args: name (required), asset (required), tf (default 1m), signals (manual mode only), minScore/minVotes/horizon (manual mode, defaults 45/1/1), basis/bars/minSamples/minEdge/maxSignals (auto mode), payout (default 0.7), amount (default 10), minHoldoutEdge (default 1.5), minHoldoutTrades (default 15), save (default true).',
    args: '{"name": "EURUSD fractal+psar breakout", "asset": "EURUSD", "tf": "2m", "signals": [{"kind": "indicator", "ind": "fractal", "params": {"left": 2, "right": 2}, "op": ">", "threshold": 0.05, "dir": "call", "weight": 20}, {"kind": "indicator", "ind": "psar", "op": ">", "threshold": 0.1, "dir": "call", "weight": 20}], "minScore": 40, "minVotes": 2}',
    run: async (a) => {
      const asset = String(a.asset ?? '')
      const tf = String(a.tf ?? '1m')
      const name = String(a.name ?? `${asset} ${tf} learned strategy`)
      const payout = a.payout !== undefined ? Number(a.payout) : 0.7
      const amount = a.amount !== undefined ? Number(a.amount) : 10
      const minHoldoutEdge = a.minHoldoutEdge !== undefined ? Number(a.minHoldoutEdge) : 1.5
      const minHoldoutTrades = a.minHoldoutTrades !== undefined ? Number(a.minHoldoutTrades) : 15
      if (!asset) return { ok: false, error: 'asset is required' }

      let mode: 'auto' | 'manual'
      let learned: Record<string, unknown>
      if (Array.isArray(a.signals) && a.signals.length > 0) {
        mode = 'manual'
        const spec = {
          name,
          signals: a.signals,
          minScore: a.minScore !== undefined ? Number(a.minScore) : 45,
          minVotes: a.minVotes !== undefined ? Number(a.minVotes) : 1,
          horizon: a.horizon !== undefined ? Number(a.horizon) : 1,
        }
        learned = (await corePost('/lab_backtest', { spec, asset, tf, payout, amount, horizon: spec.horizon })) as Record<string, unknown>
      } else {
        mode = 'auto'
        learned = (await corePost('/lab_learn', {
          asset,
          tf,
          name,
          ...(a.basis !== undefined ? { basis: String(a.basis) } : {}),
          ...(a.bars !== undefined ? { bars: Number(a.bars) } : {}),
          ...(a.horizon !== undefined ? { horizon: Number(a.horizon) } : {}),
          ...(a.minSamples !== undefined ? { minSamples: Number(a.minSamples) } : {}),
          ...(a.minEdge !== undefined ? { minEdge: Number(a.minEdge) } : {}),
          ...(a.maxSignals !== undefined ? { maxSignals: Number(a.maxSignals) } : {}),
          payout,
          amount,
        })) as Record<string, unknown>
      }

      if (!learned.ok) {
        return {
          ok: false,
          mode,
          passed: false,
          saved: false,
          reason: String(learned.error ?? learned.note ?? 'no edge found / backtest failed'),
          detail: learned,
        }
      }

      const spec = learned.spec
      const backtest = learned.backtest as { trades?: number; winRate?: number; netPnl?: number; profitFactor?: number } | undefined
      const holdout = learned.holdout as { trades?: number; winRate?: number; netPnl?: number; profitFactor?: number } | null | undefined
      const breakevenWinRate = Number(learned.breakevenWinRate ?? (1 / (1 + payout)) * 100)
      const holdoutTrades = holdout?.trades ?? 0
      const holdoutWinRate = holdout?.winRate ?? -Infinity
      const passed = !!holdout && holdoutTrades >= minHoldoutTrades && holdoutWinRate >= breakevenWinRate + minHoldoutEdge

      let saved = false
      let strategyId: string | undefined
      let saveError: string | undefined
      if (passed && a.save !== false) {
        const saveRes = (await corePost('/lab_save', {
          spec,
          name,
          asset,
          tf,
          stats: { backtest, holdout, breakeven: breakevenWinRate },
        })) as { ok?: boolean; id?: string; error?: string }
        // lab_save's `id` ALREADY carries the "custom:" prefix (it's the
        // literal strategyId, e.g. "custom:eurusd-otc-fractal-psar-flip") -
        // do NOT prefix it again here, that's exactly how the doubled
        // "custom:custom:..." id bug happened. And "ok:true" from the save
        // call is not proof of persistence - verify against lab_list before
        // ever reporting saved:true, so a silent write failure never gets
        // reported as a real deployable strategyId.
        if (saveRes.ok && saveRes.id) {
          const idToVerify = saveRes.id
          const listRes = (await coreGet('/lab_list')) as { ok?: boolean; strategies?: { id?: string }[] }
          const persisted = !!listRes.ok && Array.isArray(listRes.strategies) && listRes.strategies.some((r) => r.id === idToVerify)
          if (persisted) {
            saved = true
            strategyId = idToVerify
          } else {
            saveError = `lab_save returned ok with id "${idToVerify}" but it is NOT present in lab_list - the write did not actually persist`
          }
        } else {
          saveError = saveRes.error ?? 'lab_save did not return an id'
        }
      }

      const note = passed
        ? saved
          ? `PASSED holdout (${holdoutWinRate.toFixed(1)}% vs breakeven ${breakevenWinRate.toFixed(1)}%, ${holdoutTrades} trades) - saved AND VERIFIED PRESENT in lab_list as ${strategyId}. Deploy with bot_create.`
          : `PASSED holdout but NOT confirmed saved (save:false, or: ${saveError ?? 'n/a'}) - do not claim it is deployable. Re-run with save:true, or lab_save + lab_list yourself to confirm persistence before offering bot_create.`
        : `FAILED holdout: ${holdout ? `${holdoutWinRate.toFixed(1)}% over ${holdoutTrades} trades vs breakeven ${breakevenWinRate.toFixed(1)}% (+${minHoldoutEdge} margin required)` : 'no holdout window available'} - not saved. Report this honestly; do not claim deployment.`

      return { ok: true, mode, passed, saved, strategyId, spec, backtest, holdout, breakevenWinRate, holdoutFolds: learned.holdoutFolds, note }
    },
  },
  {
    name: 'journal_stats',
    description: 'Realized performance journal: net P&L, win rate, profit factor, equity curve, grouped by strategy/instrument/kind/side. Pass scope "bots" for autopilot trades only.',
    args: '{"scope": "bots"}',
    run: (a) => coreGet(`/journal?scope=${a.scope === 'bots' ? 'bots' : 'all'}`),
  },
  // ---------- discovery: screener + alert rules ----------
  {
    name: 'screener_scan',
    description: 'Query the OS screener - a live background scanner that ranks the ENTIRE universe (80+ instruments x multiple timeframes) by composite signal strength. Filters: tf ("1m"|"5m"|"15m"|... omit for all), category (forex|otc|crypto|commodity|stock|index|all), direction (call|put|all), minScore (0-90), q (symbol search), limit. Every row also carries the Kalman/OU mean-reversion edge: ou_z (sigmas from the OU equilibrium, positive = stretched above), ou_mean_reverting (fit significance), ou_half_life (bars). THE tool for "find me the hottest setups right now".',
    args: '{"direction": "call", "minScore": 50, "tf": "5m", "category": "crypto", "limit": 10}',
    run: (a) => {
      const p = new URLSearchParams()
      if (a.tf) p.set('tf', String(a.tf))
      if (a.category) p.set('category', String(a.category))
      if (a.direction) p.set('direction', String(a.direction))
      if (a.minScore !== undefined) p.set('minScore', String(a.minScore))
      if (a.q) p.set('q', String(a.q))
      p.set('limit', String(Math.min(Math.max(Math.round(Number(a.limit ?? 12)) || 12, 1), 50)))
      return coreGet(`/screener?${p.toString()}`)
    },
  },
  {
    name: 'screener_status',
    description: 'Screener health: how many instruments/pairs are being watched, current sweep progress and configuration (timeframes, category).',
    args: '{}',
    run: () => coreGet('/screener_status'),
  },
  {
    name: 'alert_rule_create',
    description: 'Create/update a standing alert rule that watches one instrument and fires an OS alert when triggered. Metrics: price_above/price_below (value = price), score_call/score_put/score_abs (value = min |score| 0-100), rsi_above/rsi_below, adx_above, atr_above, regime (value = bull|bear|range|chop), pattern_bull/pattern_bear (no value). asset and metric are REQUIRED. Optional: name, cooldownSec (default 300), oneShot (auto-disarm after first fire), enabled.',
    args: '{"name": "Gold vol burst", "asset": "XAUUSD", "tf": "5m", "metric": "atr_above", "value": 0.2, "cooldownSec": 600, "oneShot": false}',
    run: (a) => {
      if (!a.id) {
        if (!a.asset || typeof a.asset !== 'string') return Promise.resolve({ ok: false, error: 'alert_rule_create requires "asset"' })
        const KNOWN_METRICS = new Set([
          'price_above', 'price_below', 'score_call', 'score_put', 'score_abs',
          'rsi_above', 'rsi_below', 'adx_above', 'atr_above', 'regime', 'pattern_bull', 'pattern_bear',
        ])
        if (!a.metric || typeof a.metric !== 'string' || !KNOWN_METRICS.has(a.metric)) {
          return Promise.resolve({ ok: false, error: `alert_rule_create requires a valid "metric" - one of: ${[...KNOWN_METRICS].join(', ')}` })
        }
      }
      return corePost('/alert_rule_save', a)
    },
  },
  {
    name: 'alert_rule_list',
    description: 'List all standing alert rules with their armed/paused state and fire counts.',
    args: '{}',
    run: () => coreGet('/alert_rules'),
  },
  {
    name: 'alert_rule_delete',
    description: 'Delete an alert rule by id (see alert_rule_list for ids).',
    args: '{"id": "rule-abc123"}',
    run: (a) => corePost('/alert_rule_delete', { id: a.id }),
  },
  // ---------- sentinel: risk governance ----------
  {
    name: 'sentinel_status',
    description: 'Risk governance snapshot: armed state, circuit breakers (daily-loss, drawdown) with trip reasons, balance vs high-water mark, drawdown %, open exposure vs cap, per-asset stakes, trades last hour vs throttle, persisted limits and recent risk events. Check this before placing trades when the user asks about risk.',
    args: '{}',
    run: () => coreGet('/sentinel'),
  },
  {
    name: 'sentinel_configure',
    description: 'Update persisted portfolio risk limits: maxExposurePct (max total open stake as % of balance), perAssetCapPct (max stake on one asset), maxTradesPerHour (trade throttle), drawdownHaltPct (equity drawdown % that trips the breaker), autoKillOnDailyLoss (bool), autoKillOnDrawdown (bool). 0 disables a cap. Limits survive restarts.',
    args: '{"maxExposurePct": 25, "perAssetCapPct": 10, "maxTradesPerHour": 20, "drawdownHaltPct": 10}',
    run: (a) =>
      corePost('/sentinel_config', {
        ...(a.maxExposurePct !== undefined ? { maxExposurePct: Number(a.maxExposurePct) } : {}),
        ...(a.perAssetCapPct !== undefined ? { perAssetCapPct: Number(a.perAssetCapPct) } : {}),
        ...(a.maxTradesPerHour !== undefined ? { maxTradesPerHour: Number(a.maxTradesPerHour) } : {}),
        ...(a.drawdownHaltPct !== undefined ? { drawdownHaltPct: Number(a.drawdownHaltPct) } : {}),
        ...(a.autoKillOnDailyLoss !== undefined ? { autoKillOnDailyLoss: Boolean(a.autoKillOnDailyLoss) } : {}),
        ...(a.autoKillOnDrawdown !== undefined ? { autoKillOnDrawdown: Boolean(a.autoKillOnDrawdown) } : {}),
      }),
  },
  {
    name: 'panic_close_all',
    description: 'EMERGENCY ONLY. Closes EVERY open position (paper + live via iqair) and disarms ALL autopilot bots immediately. Pass killSwitch true to also halt all new trading until the user releases it. Use when the user says panic/flatten/close everything/stop the bots or when a violent move demands exiting everything at once.',
    args: '{"killSwitch": true}',
    run: (a) => corePost('/panic', { killSwitch: Boolean(a.killSwitch) }),
  },
  {
    name: 'sentinel_ack',
    description: 'Acknowledge and reset tripped sentinel circuit breakers so trading can resume. Omit breaker to ack all. If the underlying breach (daily loss / drawdown) still holds, the breaker re-trips instantly. Only use after the user agrees to resume.',
    args: '{"breaker": "drawdown"}',
    run: (a) => corePost('/sentinel_ack', a.breaker ? { breaker: a.breaker } : {}),
  },
  // ---------- watchdog: strategy health ----------
  {
    name: 'watchdog_status',
    description: 'Strategy-health snapshot for the autopilot fleet: per-bot rolling win rate / profit factor / loss streak vs baseline, escalation level (HEALTHY | WATCH | HOLD | DISARMED) with reasons, lifetime P&L vs peak, window P&L, ack counts and the watchdog event feed. Check this when a bot is losing or before/after arming a bot.',
    args: '{}',
    run: () => coreGet('/watchdog'),
  },
  {
    name: 'watchdog_ack',
    description: 'Acknowledge watchdog degradation for one bot (botId) or all bots - resets its health level, clears holds/disarm flags and recalibrates the rolling window. Only use after the user agrees to resume; if the edge is still gone, the watchdog will re-escalate on its own.',
    args: '{"botId": "bot-abc123"}',
    run: (a) => corePost('/watchdog_ack', a.botId ? { botId: a.botId } : {}),
  },
  {
    name: 'watchdog_configure',
    description: 'Tune persisted watchdog thresholds: windowTrades (rolling window), minTrades (before judging), winRateFloorPct (hard floor), winRateDriftPct (points below baseline that degrades), profitFactorFloor (0=off), maxConsecLosses (0=off), graceTrades (before HOLD), holdMinutes (block duration), botDrawdownUsd (0=off), autoDisarm (bool), expectedWinRatePct (fleet default baseline).',
    args: '{"windowTrades": 30, "minTrades": 10, "winRateFloorPct": 38, "winRateDriftPct": 12, "autoDisarm": true}',
    run: (a) =>
      corePost('/watchdog_config', {
        ...(a.windowTrades !== undefined ? { windowTrades: Number(a.windowTrades) } : {}),
        ...(a.minTrades !== undefined ? { minTrades: Number(a.minTrades) } : {}),
        ...(a.winRateFloorPct !== undefined ? { winRateFloorPct: Number(a.winRateFloorPct) } : {}),
        ...(a.winRateDriftPct !== undefined ? { winRateDriftPct: Number(a.winRateDriftPct) } : {}),
        ...(a.profitFactorFloor !== undefined ? { profitFactorFloor: Number(a.profitFactorFloor) } : {}),
        ...(a.maxConsecLosses !== undefined ? { maxConsecLosses: Number(a.maxConsecLosses) } : {}),
        ...(a.graceTrades !== undefined ? { graceTrades: Number(a.graceTrades) } : {}),
        ...(a.holdMinutes !== undefined ? { holdMinutes: Number(a.holdMinutes) } : {}),
        ...(a.botDrawdownUsd !== undefined ? { botDrawdownUsd: Number(a.botDrawdownUsd) } : {}),
        ...(a.autoDisarm !== undefined ? { autoDisarm: Boolean(a.autoDisarm) } : {}),
        ...(a.expectedWinRatePct !== undefined ? { expectedWinRatePct: Number(a.expectedWinRatePct) } : {}),
      }),
  },
  // ---------- os mode: human-in-the-loop governor ----------
  {
    name: 'os_mode_status',
    description: 'OS operating mode + built-in auto-trader stats. mode "human" = HUMAN-IN-THE-LOOP (bot orders suspended by the mode gate, only the user trades); mode "auto" = NO-HUMAN-IN-THE-LOOP (armed bots trade, auto-trader sources screener signals autonomously). Shows why/when the mode changed and the auto-trader live stats (trades, P&L, open, rejections).',
    args: '{}',
    run: () => coreGet('/mode'),
  },
  {
    name: 'os_mode_set',
    description: 'Switch the OS operating mode. "human" restores the human in the loop (suspends all bot/auto-trader orders instantly - safe, configs preserved). "auto" enters NO-HUMAN-IN-THE-LOOP: ONLY use when the user explicitly asks to enable it - the OS then trades autonomously without the user confirming anything (sentinel/watchdog/risk limits still govern every order).',
    args: '{"mode": "auto"}',
    run: (a) => corePost('/mode_set', { mode: String(a.mode ?? 'human') }),
  },
  {
    name: 'autotrader_configure',
    description: 'Tune the built-in AUTO-TRADER (the OS acting as its own trader in NO-HUMAN mode): signalSource ("screener" = full composite signals off the periodic sweep\'s cached row, "kalman-ou" = fade statistically stretched pairs via the Ornstein-Uhlenbeck/Kalman fit gated by reversion significance + half-life, "markov" = follow the Markov chain state forecast when decisive and not chop, "momentum" = ADX-confirmed trend continuation, "confluence" = the EXACT 14-factor Confluence Signal panel/confluence_read engine re-fit bar-fresh on each candidate pair - same math as "the panel"/"confluence-full", not the screener\'s cheaper cached approximation, "strategy" = one or more specific strategies from the combined Strategy Lab catalog (use list_strategies or /strategies to find ids - builtin ids like "ema-cross"/"confluence-full", or AI Lab-learned "custom:<id>" specs), evaluated market-wide on every open pair exactly like an autopilot bot\'s strategyId would be, requires strategyIds to be set or the auto-trader just stands aside), enabled (bool), tf (signal timeframe - which candles signals are READ from), expiryTf (OPTIONAL, SEPARATE from tf - how long each trade actually RUNS before it settles, e.g. read signals on "1m" candles but let the trade expire on "5m". Previously there was no such field: every trade silently expired after exactly 1 bar of tf, so changing tf also changed trade duration whether you meant to or not. Omit/pass expiryTf:null to go back to that old 1:1 behavior; otherwise pass any timeframe string - it\'s converted to whole tf-bars at trade time, min 1), stake, minScore (min |score| - NOT applied at all to the "strategy" source in any mode, single/ensemble/auto-learn: the strategy\'s own evaluate() already decides what counts as a signal, and there is no shared score scale across arbitrary strategies to threshold on), minConfidence (0-100, NOT applied to a single-strategy "strategy" source or its auto-learn pool - but when strategyPickMode is "ensemble" with 2+ strategyIds it is reused as the ensemble\'s MINIMUM AGREEMENT % - e.g. 60 = at least 60% of the listed strategies must vote the same direction or the pair is skipped), zEntry (kalman-ou only: |z| in sigmas required to enter, 0.5-4), maxHalfLife (kalman-ou only: skip pairs with slower reversion, bars), requireValidation (kalman-ou only: trade only walk-forward-validated pairs), minPUp (markov only: decisive P(up) threshold, 0.5-0.75), minAdx (momentum only: minimum trend strength, 10-45), strategyIds (signalSource "strategy": array of one or more strategy ids to trade, e.g. ["ema-cross"] for a single strategy or ["ema-cross","custom:abc123","confluence-full"] for a pool of 2+ that strategyPickMode combines - pass strategyIds:[] or strategyIds:null to clear; the older singular strategyId is still accepted as a one-id convenience but strategyIds is preferred), strategyPickMode (only matters with 2+ strategyIds: "ensemble" (default) = majority vote, minConfidence is the min agreement %; "best" = AUTO-LEARN - for each pair, reads each pool member\'s OWN settled-trade win rate on THAT exact pair (same Wilson-lower-bound math the adaptive gate uses) and trades whichever member is proven best there, falling back to raw score for members still building a record on that pair - this is how you let the auto-trader "learn what works on which pairs" across a watchlist/pool instead of forcing one fixed signal everywhere), autoDiscover (bool, default false - ONLY matters with strategyPickMode "best": true widens the pool every tick to the ENTIRE builtin strategy catalog plus every non-decayed AI Lab spec, not just manually-picked strategyIds, AND periodically runs the AI Lab own pattern-mining (same as a human clicking Discover) on open pairs that do not have a reasonably fresh spec yet, auto-saving whatever it finds so it joins the pool too - use this when the user wants the auto-trader to find and prove what works per pair on its own rather than only dispatching among strategies they hand-picked; heavier (evaluates the full catalog every tick, plus a mining pass at most once per pair every 6h), strategyParams (signalSource "strategy" only: per-strategy param overrides, e.g. {"ema-cross": {"fast": 8, "slow": 21}} - same param keys list_strategies/the strategy\'s own schema shows, SAME shape as a bot\'s own params; a strategy with no entry here just trades its defaults; an AI Lab "custom:<id>" spec has no configurable params and ignores anything passed for it; pass strategyParams:null to clear all overrides), pairStrategy (signalSource "strategy" only: per-PAIR strategy pin, e.g. {"GBPJPY-OTC": "custom:abc123", "EURUSD-OTC": "ema-cross"} - "for THIS exact ticker, ALWAYS use THIS one strategy", completely bypassing the global strategyIds/ensemble/auto-learn/autoDiscover pool for that pair only; every other open pair keeps using the global pool exactly as configured. This is the tool for "I studied/learned a strategy on one pair in the AI Lab but want it traded on a DIFFERENT pair" or "use strategy X on EURUSD and strategy Y on GBPJPY" - assign each pair its own pinned id here instead of trying to force it through strategyIds/ensemble, which combines across ALL pairs identically. If a pinned id stops resolving (e.g. that AI Lab spec gets deleted), that one pair just sits out - it does NOT fall back to the global pool. Pass pairStrategy:null to clear every pin, or re-send the whole map to replace it (it is not merged key-by-key - always resend the full set of pins you want to keep). Params for a pinned builtin strategy still come from strategyParams[id] above, same mechanism as any pool member), direction (both|call|put), maxOpen (concurrent), cooldownSec (per-asset), paceSec (between any two trades), dailyProfitTarget / dailyLossLimit (USD, 0=off), watchlist (array of tickers - OPTIONAL pair restriction that applies to EVERY signalSource identically: empty/omitted = GLOBAL, scans the whole open-instrument universe exactly as before), watchlistMode (only matters with a non-empty watchlist: "only" (default) = trade ONLY those tickers, nothing else; "exclude" = trade every open instrument EXCEPT those tickers - use this when the user wants a pair kept OUT of rotation ("never trade X", "block X", "stop touching X") rather than confined to it - picking the wrong one of these two is a common mix-up, so confirm which the user means when it\'s ambiguous), stakePlan (OPTIONAL compounding plan - SAME shape as a bot\'s: {kind:"compound", base, rollPct, maxStake, payoutCap (capped 70), stopOnLoss (default true - one loss ENDS the cycle, stand down until autotrader_restart), periods, deriskAfter, deriskPct, onComplete:"halt"|"reseed"} - pass stakePlan:null to go back to fixed `stake`. The auto-trader only ever holds one position at a time (maxOpen governs it) so there is no multi-asset pot conflict like a bot\'s watchlist could cause), smartStaking (bool, default false - scales the stake 0.5x-1.5x with the signal\'s own 0-100 confidence instead of a flat stake every trade), correlationGuard (bool, default true - wont open a NEW auto position in a pair correlated with one already open, e.g. EURUSD and GBPUSD, or XAUUSD and XAGUSD - treats them as one exposure, not two "diversified" ones), streakBreaker (bool, default true - benches a (strategy, pair) combo after 3+ consecutive losses, cooldown growing with streak length and clearing on its own, independent of the daily loss limit), avoidDeadHours (bool, default false - stands aside on non-OTC pairs during the 21:00-23:00 UTC thin-liquidity window; never applies to -OTC synthetic tickers, which have no real trading session), pickVariety (integer 1-10, default 1 - how many of the top-scoring qualifying candidates each tick to randomly pick among instead of always taking the single best-scoring one: 1 (default) = always the best candidate; >1, e.g. 3, = randomly choose among the top 3 qualifying candidates that tick, so the auto-trader does not fixate on the same pair every time - use it when the user wants variety across the watchlist/universe rather than the single highest-scoring instrument every cycle). It trades 1-bar binary options.',
    args: '{"enabled": true, "signalSource": "strategy", "strategyIds": ["ema-cross", "custom:abc123"], "minConfidence": 60, "tf": "1m", "stake": 10, "minScore": 60, "maxOpen": 3, "watchlist": ["EURUSD-OTC", "GBPUSD-OTC"], "pickVariety": 1}',
    run: (a) =>
      corePost('/autotrader_config', {
        ...(a.enabled !== undefined ? { enabled: Boolean(a.enabled) } : {}),
        ...(a.signalSource !== undefined ? { signalSource: String(a.signalSource) } : {}),
        ...(a.tf !== undefined ? { tf: String(a.tf) } : {}),
        ...(a.expiryTf !== undefined ? { expiryTf: a.expiryTf === null ? null : String(a.expiryTf) } : {}),
        ...(a.stake !== undefined ? { stake: Number(a.stake) } : {}),
        ...(a.minScore !== undefined ? { minScore: Number(a.minScore) } : {}),
        ...(a.minConfidence !== undefined ? { minConfidence: Number(a.minConfidence) } : {}),
        ...(a.zEntry !== undefined ? { zEntry: Number(a.zEntry) } : {}),
        ...(a.maxHalfLife !== undefined ? { maxHalfLife: Number(a.maxHalfLife) } : {}),
        ...(a.requireValidation !== undefined ? { requireValidation: Boolean(a.requireValidation) } : {}),
        ...(a.minPUp !== undefined ? { minPUp: Number(a.minPUp) } : {}),
        ...(a.minAdx !== undefined ? { minAdx: Number(a.minAdx) } : {}),
        ...(a.strategyId !== undefined ? { strategyId: a.strategyId === null ? null : String(a.strategyId) } : {}),
        ...(a.strategyIds !== undefined
          ? { strategyIds: a.strategyIds === null ? null : Array.isArray(a.strategyIds) ? a.strategyIds.map((x: unknown) => String(x)) : [String(a.strategyIds)] }
          : {}),
        ...(a.strategyPickMode !== undefined ? { strategyPickMode: a.strategyPickMode === 'best' ? 'best' : 'ensemble' } : {}),
        ...(a.strategyParams !== undefined ? { strategyParams: a.strategyParams === null ? null : a.strategyParams } : {}),
        ...(a.pairStrategy !== undefined ? { pairStrategy: a.pairStrategy === null ? null : a.pairStrategy } : {}),
        ...(a.direction !== undefined ? { direction: String(a.direction) } : {}),
        ...(a.maxOpen !== undefined ? { maxOpen: Number(a.maxOpen) } : {}),
        ...(a.cooldownSec !== undefined ? { cooldownSec: Number(a.cooldownSec) } : {}),
        ...(a.paceSec !== undefined ? { paceSec: Number(a.paceSec) } : {}),
        ...(a.dailyProfitTarget !== undefined ? { dailyProfitTarget: Number(a.dailyProfitTarget) } : {}),
        ...(a.dailyLossLimit !== undefined ? { dailyLossLimit: Number(a.dailyLossLimit) } : {}),
        ...(a.watchlist !== undefined ? { watchlist: Array.isArray(a.watchlist) ? a.watchlist.map(String) : [] } : {}),
        ...(a.watchlistMode !== undefined ? { watchlistMode: a.watchlistMode === 'exclude' ? 'exclude' : 'only' } : {}),
        ...(a.smartStaking !== undefined ? { smartStaking: Boolean(a.smartStaking) } : {}),
        ...(a.correlationGuard !== undefined ? { correlationGuard: Boolean(a.correlationGuard) } : {}),
        ...(a.streakBreaker !== undefined ? { streakBreaker: Boolean(a.streakBreaker) } : {}),
        ...(a.avoidDeadHours !== undefined ? { avoidDeadHours: Boolean(a.avoidDeadHours) } : {}),
        ...(a.autoDiscover !== undefined ? { autoDiscover: Boolean(a.autoDiscover) } : {}),
        ...(a.stakePlan !== undefined ? { stakePlan: a.stakePlan } : {}),
        ...(a.pickVariety !== undefined ? { pickVariety: Number(a.pickVariety) } : {}),
      }),
  },
  {
    name: 'autotrader_restart',
    description: 'Restart the auto-trader\'s COMPOUND cycle (use after a stop-on-loss halt - "cycle ended on a loss", or after a periods-complete stand-down - "cycle complete"). Clears the halt and re-seeds the pot to base. Only applies when the auto-trader has a compound stakePlan set; ask the user before restarting.',
    args: '{}',
    run: () => corePost('/autotrader_restart', {}),
  },
  // ---------- Meta Trader (lives in the Autopilot panel, NOT a saved
  // Meta-Strategy spec - that's meta_strategy_* below) - "like the auto-
  // trader, but without its frictions": ONE always-on confidence gate
  // (minConfidence) and nothing else self-imposed (no pacing/payout/vol
  // gating by default). Trades off ONE signalSource at a time: a saved
  // Meta-Strategy combinator spec, the Next-Candle Oracle, Accute, the
  // blended SMC read, any single SMC/ICT concept (smc-<kind>), Next-Expiry,
  // or a Renko+SMC confluence (any-agrees or majority variant). ----------
  {
    name: 'meta_trader_status',
    description: 'Meta Trader snapshot: config (enabled, signalSource, metaStrategyId when signalSource is "meta-strategy", tf, direction, minConfidence, stake, maxOpen, kind, expiryTf/expirySec, marketScope, cooldownSec, stakePlan) plus runtime (trades/wins/losses/pnlTotal/openCount/lastTradeTs/lastAction/lastRejection, and pot/rollN/halted when a compound stakePlan is set) and the full list of valid signalSource ids. This is a DIFFERENT engine from both the autopilot bots (autopilot_status) and the auto-trader (os_mode_status/autotrader_configure) - it lives in the Autopilot panel\'s own Meta Trader section. Check this before answering any question about what Meta Trader is doing, its current signal source/config, or its live P&L.',
    args: '{}',
    run: () => coreGet('/meta_trader_status'),
  },
  {
    name: 'meta_trader_configure',
    description: 'Patch Meta Trader config (same patch-whatever-fields-are-present contract as autotrader_configure/bot_create) - only send the fields that changed. Fields: enabled (bool - turning this on means it starts placing REAL risk-gated orders on its own, exactly like arming an autopilot bot or going auto-trader live; confirm with the user first), signalSource (one of: "meta-strategy" [requires metaStrategyId - a saved spec id from meta_strategy_list], "oracle" [Next-Candle Oracle], "next-expiry" [Next-Expiry Oracle\'s own best pick], "accute", "smc" [blended SMC structure], "smc-fvg"/"smc-ifvg"/"smc-order-block"/"smc-breaker-block"/"smc-liquidity-sweep"/"smc-bos"/"smc-choch"/"smc-ote"/"smc-krm"/"smc-supply-demand"/"smc-support-resistance"/"smc-breakout"/"smc-crt"/"smc-power-of-3"/"smc-silver-bullet" [one single SMC/ICT concept, "now" read], "renko-smc" [Renko trend + SMC confluence, any ONE concept agreeing fires it], "renko-smc-majority" [same confluence, but requires SMC\'s own aggregate "now" verdict to agree - stricter]), metaStrategyId (only used when signalSource is "meta-strategy" - a saved spec id from meta_strategy_list), tf, direction ("call"|"put"|"both"), minConfidence (0-100, the ONE quality gate this engine always keeps), stake, maxOpen (max concurrently open meta-trader positions across all assets), kind (binary|turbo|blitz|digital|cfd), expiryTf (SEPARATE from tf - how long the trade actually runs; omit/null = track tf 1:1), expirySec (blitz/digital only), marketScope ("all"|"real"|"otc"), cooldownSec (per-asset re-entry cooldown, 0 = off, no hard floor unlike the auto-trader\'s), stakePlan (optional compounding plan - simpler than the auto-trader\'s: {kind:"compound", base, rollPct (default 100), payoutCap (default 70, hard-capped there), stopOnLoss (default true - one loss halts the cycle, revive with meta_trader_restart)}, pass stakePlan:null to go back to fixed stake). Follow the same deployment confirmation protocol as bot_create/autotrader_configure before turning enabled:true on.',
    args: '{"enabled": true, "signalSource": "smc", "tf": "1m", "minConfidence": 60, "stake": 1, "maxOpen": 3}',
    run: (a) =>
      corePost('/meta_trader_config', {
        ...(a.enabled !== undefined ? { enabled: Boolean(a.enabled) } : {}),
        ...(a.signalSource !== undefined ? { signalSource: String(a.signalSource) } : {}),
        ...(a.metaStrategyId !== undefined ? { metaStrategyId: a.metaStrategyId === null ? null : String(a.metaStrategyId) } : {}),
        ...(a.tf !== undefined ? { tf: String(a.tf) } : {}),
        ...(a.direction !== undefined ? { direction: String(a.direction) } : {}),
        ...(a.minConfidence !== undefined ? { minConfidence: Number(a.minConfidence) } : {}),
        ...(a.stake !== undefined ? { stake: Number(a.stake) } : {}),
        ...(a.maxOpen !== undefined ? { maxOpen: Number(a.maxOpen) } : {}),
        ...(a.kind !== undefined ? { kind: String(a.kind) } : {}),
        ...(a.expiryTf !== undefined ? { expiryTf: a.expiryTf === null ? null : String(a.expiryTf) } : {}),
        ...(a.expirySec !== undefined ? { expirySec: a.expirySec === null ? null : Number(a.expirySec) } : {}),
        ...(a.marketScope !== undefined ? { marketScope: String(a.marketScope) } : {}),
        ...(a.cooldownSec !== undefined ? { cooldownSec: Number(a.cooldownSec) } : {}),
        ...(a.globalCooldownSec !== undefined ? { globalCooldownSec: Number(a.globalCooldownSec) } : {}),
        ...(a.useScriptExpiry !== undefined ? { useScriptExpiry: Boolean(a.useScriptExpiry) } : {}),
        ...(a.stakePlan !== undefined ? { stakePlan: a.stakePlan } : {}),
      }),
  },
  {
    name: 'meta_trader_restart',
    description: 'Restart Meta Trader\'s COMPOUND cycle (use after a stop-on-loss halt). Clears the halt and re-seeds the pot to base. Only applies when Meta Trader has a compound stakePlan set; ask the user before restarting.',
    args: '{}',
    run: () => corePost('/meta_trader_restart', {}),
  },
  {
    name: 'meta_trader_peek',
    description:
      'The raw, UN-GATED read for ONE asset on Meta Trader\'s currently configured signalSource - direction, confidence, note and price exactly as that source\'s own engine computed them right now (renko streak+direction, SMC "now" concepts, the Oracle/Accute/Next-Expiry fused read, or a saved meta-strategy spec\'s evaluate() output), PLUS passesDirection/passesConfidence flags showing whether this read would currently clear the configured direction/minConfidence gates. When signalSource is "meta-strategy" and the spec is conditions-built, the response also carries conditions[] - the same per-condition {condition, read, passed} breakdown meta_strategy_eval returns, so you don\'t need a second call to see which clause is live or dead. Use this to explain WHY Meta Trader is or isn\'t trading a pair - meta_trader_status only reports totals and the last trade/rejection; pickCandidates() (what actually fires) silently drops any pair that fails either gate, so a quiet engine with no tool like this is indistinguishable from "no read at all". Returns {source, asset, error} instead when the engine itself has nothing to show (thin history, no price, no metaStrategyId configured) - that is a genuine no-data case, not a gate.',
    args: '{"asset": "EURUSD"}',
    run: (a) => coreGet(`/meta_trader_peek?asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}`),
  },
  // ---------- Omni Trader: a FOURTH, separate execution engine from Meta
  // Trader/autopilot/the auto-trader, built specifically for strategies
  // whose entry signal is SUB-BAR/tick-time (e.g. "tick velocity collapses
  // near zero while delta spikes at a stalling price, then bursts the
  // other way - all within one still-forming candle"). Every other engine
  // evaluates on CLOSED candles only - autopilot literally ignores every
  // non-closed candle event, Meta Trader/the auto-trader poll every 10s in
  // real time but still only ever read closed-candle history. Omni Trader
  // polls on its OWN much tighter wall-clock loop (default 2s) and feeds a
  // script the CURRENTLY FORMING bar (live()) and the REAL live tick
  // buffer (tick.delta/velocity/ratio/count()) on top of the normal
  // closed-bar reads - see signal_vocabulary's mslRawPrimitives.live/mslRawPrimitives.tick for
  // the exact primitives. It trades exactly ONE saved SCRIPT meta-strategy
  // spec (conditions-built specs never touch these primitives, so
  // evaluateLive() fails closed on one rather than silently ignoring the
  // live data) - same account-level floor (kill switch, risk manager,
  // OS-mode human/auto gate) as every other engine; "a faster loop" is
  // ONLY freedom from candle-close pacing, never from those. ----------
  {
    name: 'omni_trader_status',
    description:
      'Omni Trader snapshot: config (enabled, metaStrategyId - which saved SCRIPT spec it is trading, tf - timeframe its CLOSED-bar ind.*/ohlc()/panel reads use, direction, minConfidence, stake, maxOpen, kind, expiryTf/expirySec, marketScope, cooldownSec, intervalMs - its wall-clock poll interval in ms, 1000-10000, default 2000, assets - optional explicit watchlist override) plus runtime (trades/wins/losses/pnlTotal/openCount/lastTradeTs/lastAction/lastRejection) and current OS mode/active flag. This is the engine built specifically for sub-bar/tick-reactive strategies that Meta Trader structurally cannot run (see the header note above) - check this, not meta_trader_status, when the user asks about a strategy using live()/tick.* or describes an "the moment X happens mid-candle" trigger.',
    args: '{}',
    run: () => coreGet('/omni_trader_status'),
  },
  {
    name: 'omni_trader_configure',
    description:
      'Patch Omni Trader config (same patch-whatever-fields-are-present contract as meta_trader_configure) - only send the fields that changed. Fields: enabled (bool - turning this on means it starts placing REAL risk-gated orders on its own tight loop, exactly like arming Meta Trader or an autopilot bot - confirm with the user first), metaStrategyId (REQUIRED to actually trade - a saved spec id from meta_strategy_list, and it MUST be a SCRIPT spec (one saved via meta_strategy_save with a `script`, not conditions) that actually uses live()/tick.* - a conditions-built spec id will evaluate but get "needs a SCRIPT meta-strategy" in its notes and never fire; verify with meta_strategy_eval/meta_strategy_test_script that the spec is script-based before configuring this), tf (timeframe the script\'s CLOSED-bar ind.*/ohlc()/panel reads use - separate from the live tick/forming-bar feed, which has no timeframe of its own), direction ("call"|"put"|"both"), minConfidence (0-100), stake, maxOpen (max concurrently open omni-trader positions across all assets), kind (binary|turbo|blitz|digital|cfd), expiryTf (SEPARATE from tf; omit/null = track tf 1:1), expirySec (blitz/digital only), marketScope ("all"|"real"|"otc"), cooldownSec (per-asset re-entry cooldown, 0 = off), intervalMs (wall-clock poll interval, 1000-10000ms, default 2000 - THIS, not candle closes, paces the whole engine; lower = more reactive but checks more often, the live tick buffer itself only refreshes on the broker sidecar\'s own ~100ms-8s cadence so going below ~1000ms buys little), assets (optional explicit watchlist array - omit for the same liquid-first default pool Meta Trader uses). Follow the same deployment confirmation protocol as meta_trader_configure/bot_create/autotrader_configure before turning enabled:true on.',
    args: '{"enabled": true, "metaStrategyId": "my-tick-reactive-spec", "tf": "1m", "minConfidence": 70, "stake": 1, "maxOpen": 2, "intervalMs": 2000}',
    run: (a) =>
      corePost('/omni_trader_config', {
        ...(a.enabled !== undefined ? { enabled: Boolean(a.enabled) } : {}),
        ...(a.metaStrategyId !== undefined ? { metaStrategyId: a.metaStrategyId === null ? null : String(a.metaStrategyId) } : {}),
        ...(a.tf !== undefined ? { tf: String(a.tf) } : {}),
        ...(a.direction !== undefined ? { direction: String(a.direction) } : {}),
        ...(a.minConfidence !== undefined ? { minConfidence: Number(a.minConfidence) } : {}),
        ...(a.stake !== undefined ? { stake: Number(a.stake) } : {}),
        ...(a.maxOpen !== undefined ? { maxOpen: Number(a.maxOpen) } : {}),
        ...(a.kind !== undefined ? { kind: String(a.kind) } : {}),
        ...(a.expiryTf !== undefined ? { expiryTf: a.expiryTf === null ? null : String(a.expiryTf) } : {}),
        ...(a.expirySec !== undefined ? { expirySec: a.expirySec === null ? null : Number(a.expirySec) } : {}),
        ...(a.marketScope !== undefined ? { marketScope: String(a.marketScope) } : {}),
        ...(a.cooldownSec !== undefined ? { cooldownSec: Number(a.cooldownSec) } : {}),
        ...(a.globalCooldownSec !== undefined ? { globalCooldownSec: Number(a.globalCooldownSec) } : {}),
        ...(a.useScriptExpiry !== undefined ? { useScriptExpiry: Boolean(a.useScriptExpiry) } : {}),
        ...(a.levelTrigger !== undefined ? { levelTrigger: Boolean(a.levelTrigger) } : {}),
        ...(a.intervalMs !== undefined ? { intervalMs: Number(a.intervalMs) } : {}),
        ...(a.assets !== undefined ? { assets: a.assets === null ? null : a.assets } : {}),
      }),
  },
  // ---------- Forex Factory public Trades feed (ff.* in MSL) ----------
  {
    name: 'ff_trades_status',
    description:
      'Forex Factory Trades feed status: enabled, fresh (fetched in the last 3 min), ageSec, rows on the last page, stored events, how far back the store reaches, fails / blockedForMin / lastError (a block pauses it 30 min), the config, per-symbol counts of DISTINCT TRADERS who opened long/short in the window (default 3 min; pass window), and the tail of the LOG-ONLY signal log (what the feed would have called for the watched pairs - nothing here places an order). Optional window (minutes) and log (rows, max 500).',
    args: '{"window": 3, "log": 20}',
    run: (a) => coreGet(`/ff_trades?${new URLSearchParams({ ...(a.window !== undefined ? { window: String(Number(a.window)) } : {}), ...(a.log !== undefined ? { log: String(Number(a.log)) } : {}) }).toString()}`),
  },
  {
    name: 'ff_traders',
    description:
      'Forex Factory trader LEADERBOARD built from the closed trades our poller has seen (kept 14 days): per trader trades, wins, win rate, average return and a Wilson score (rank order), for one pair (sym, e.g. XAUUSD) or all ("*"). Use it to choose who to follow with ff.traderSignal / ff.pick, or to check a username before putting it in the follow input. Fills over time after the kernel starts.',
    args: '{"sym": "XAUUSD", "hours": 168, "minTrades": 3, "top": 20}',
    run: (a) => coreGet(`/ff_traders?${new URLSearchParams({ sym: String(a.sym ?? '*'), ...(a.hours !== undefined ? { hours: String(Number(a.hours)) } : {}), ...(a.minTrades !== undefined ? { minTrades: String(Number(a.minTrades)) } : {}), ...(a.top !== undefined ? { top: String(Number(a.top)) } : {}) }).toString()}`),
  },
  {
    name: 'mfb_status',
    description:
      'Myfxbook Community Outlook feed status (the mfb.* MSL reads): enabled, fresh (fetched in the last 5 min), ageSec, number of symbols, fails / blockedForMin / lastError (a block pauses it 30 min), and per symbol the long/short share, lots, positions, popularity, average entries, current price and the 15-minute change of the long share. Pass sym (comma list, e.g. "EURUSD,XAUUSD") for specific pairs, otherwise the 40 most-traded symbols. Use it to check the feed is alive before debugging an mfb.* script.',
    args: '{"sym": "EURUSD,XAUUSD"}',
    run: (a) => coreGet(`/mfb_outlook${a.sym ? `?sym=${encodeURIComponent(String(a.sym))}` : ''}`),
  },
  {
    name: 'ff_trades_eval',
    description:
      'Forward check of the Forex Factory feed\'s LOGGED (never traded) calls for one pair: for every non-zero call, the move of the real pair 1/3/5 minutes later in the call\'s direction - hit rate and average % move per horizon. Says "too few calls" under 30. Use it BEFORE trusting an ff.* strategy.',
    args: '{"sym": "XAUUSD", "h": "1,3,5"}',
    run: (a) => coreGet(`/ff_eval?${new URLSearchParams({ sym: String(a.sym ?? 'XAUUSD'), ...(a.h !== undefined ? { h: String(a.h) } : {}) }).toString()}`),
  },
  {
    name: 'ff_trades_configure',
    description:
      'Patch the Forex Factory feed config - only send what changed: enabled (bool; false stops fetching), intervalSec (30-600, default 60 - be polite, this is a free public page and a block backs it off 30 min), watch (array of pairs the log-only signal log records, e.g. ["XAUUSD","EURUSD"]; any broker spelling), windowMin (1-30, the look-back of the logged call), minTraders (1-20), minShare (0.5-1). Returns the status.',
    args: '{"watch": ["XAUUSD", "EURUSD"], "windowMin": 3, "minTraders": 2, "minShare": 0.7}',
    run: (a) => {
      const q = new URLSearchParams()
      if (a.enabled !== undefined) q.set('enabled', a.enabled ? '1' : '0')
      if (a.intervalSec !== undefined) q.set('interval', String(Number(a.intervalSec)))
      if (a.watch !== undefined) q.set('watch', (Array.isArray(a.watch) ? a.watch : String(a.watch).split(',')).map((x: unknown) => String(x).trim()).filter(Boolean).join(','))
      if (a.windowMin !== undefined) q.set('window', String(Number(a.windowMin)))
      if (a.minTraders !== undefined) q.set('minTraders', String(Number(a.minTraders)))
      if (a.minShare !== undefined) q.set('minShare', String(Number(a.minShare)))
      return coreGet(`/ff_trades?${q.toString()}`)
    },
  },
  // ---------- archive: deep history ----------
  {
    name: 'archive_status',
    description: 'Candle archive depth: total archived bars, distinct asset|tf keys, the deepest series (rows + time coverage per key) and per-timeframe totals. Research (optimize/walkforward) reads through this archive - check it before heavy validation: long-warmup strategies (markov family) need ~1800+ bars for multi-fold walk-forward, and depth grows while the OS runs. IMPORTANT: without "asset", the "top" list only shows the BUSIEST 12 asset|tf keys across the ENTIRE archive - a thin/rarely-viewed instrument being absent from it is NOT proof it has zero bars at some timeframe, it just did not make the top 12 globally. To actually answer "does asset X have data at tf Y" (or "why is there no 1m for X"), pass "asset" - this returns assetStats.perTf, a complete per-timeframe breakdown (bars + oldest/newest) for that ONE instrument, with no top-12 cutoff.',
    args: '{"asset": "AAPL-OTC"}',
    run: (a) => coreGet(`/archive${a.asset ? `?asset=${encodeURIComponent(String(a.asset))}` : ''}`),
  },
  // ---------- generative UI ----------
  {
    name: 'render_widget',
    description:
      'Render a REAL inline UI widget in the chat instead of a hand-typed markdown table - use this whenever you have quantitative results worth SEEING, not just reading: after backtest/walkforward/optimize_strategy/asset_sweep/compound_plan/journal_stats/calibration_report, comparing 2+ assets or strategies, or showing a P&L/equity trend. The user sees an actual rendered component (KPI tiles, a table, bars, a sparkline, a two-column comparison, or a LIVE INTERACTIVE simulator), not text. Six types, pick the one that fits the shape of what you just found - args are the SAME OBJECT for every call, only the fields relevant to "type" are read: '
      + '(1) "stats": items[] of {label, value, delta?, tone?: up|down|neutral} - a KPI tile row, e.g. win rate / net P&L / profit factor / drawdown from one backtest. '
      + '(2) "table": columns[] + rows[][] (each row same length as columns) - a ranked list, e.g. asset_sweep or strategy_tournament results. '
      + '(3) "bars": items[] of {label, value, tone?} - a labeled bar comparison, e.g. win rate per strategy/asset, or a compound_plan stake ladder. '
      + '(4) "sparkline": series[] of numbers (chronological) + tone? - a trend line, e.g. an equity curve or a rolling win-rate series. '
      + '(5) "compare": left/right, each {label, stats[] of {label, value}} - head-to-head, e.g. two strategies\' backtests, or full-sample vs holdout. '
      + '(6) "simulator": controls[] of {key, label, min, max, step?, default, unit?} - SLIDERS the user drags with their mouse, live, client-side, no round-trip back to you - plus outputs[] of {label, expr, format?: number|percent|currency, decimals?} where expr is a MATH FORMULA over the controls\' keys (+ - * / ^ ( ) and numbers ONLY - no function calls, no words other than the control keys) that recomputes instantly on every drag. Use this whenever the user wants to explore "what if" themselves rather than read one fixed number: "let me see how stake affects the ladder", "show me EV as payout changes", "how does win rate change my edge". Example controls for a compounding explorer: [{"key":"base","label":"Seed stake","min":1,"max":100,"default":1,"unit":"$"},{"key":"payout","label":"Payout","min":0.5,"max":0.95,"step":0.01,"default":0.7},{"key":"wins","label":"Consecutive wins","min":0,"max":10,"default":5}], with an output like {"label":"Pot after N wins","expr":"base*(1+payout)^wins","format":"currency","decimals":2}. Every control needs a UNIQUE "key" (used only inside expr, never shown) and every expr must reference ONLY the control keys you defined - a typo or an undefined name makes that output show an error. '
      + 'Always include "title". Call this IN ADDITION TO your normal say/final text (which should stay short - the widget carries the numbers, your words carry the verdict), not instead of it. Never fabricate numbers for a static widget (stats/table/bars/sparkline/compare) - every value must come from a tool result you already have in this conversation. A "simulator"\'s defaults should still start from a real result you have, but its whole point is that the user then moves it away from that starting point themselves.',
    args: '{"type": "stats", "title": "EURUSD-OTC fractal+PSAR - holdout", "items": [{"label": "Win rate", "value": "68.4%", "tone": "up"}, {"label": "Net P&L", "value": "+$217"}, {"label": "Profit factor", "value": "1.52"}, {"label": "Max DD", "value": "$50"}]}',
    run: (a, ctx) => {
      const type = String(a.type ?? '')
      if (!WIDGET_TYPES.has(type)) return Promise.resolve({ ok: false, error: `render_widget requires "type" to be one of: ${[...WIDGET_TYPES].join(', ')}` })
      let spec: WidgetSpec
      const title = a.title !== undefined ? String(a.title) : undefined
      if (type === 'simulator') {
        const controlsIn = Array.isArray(a.controls) ? a.controls : []
        const outputsIn = Array.isArray(a.outputs) ? a.outputs : []
        if (!controlsIn.length) return Promise.resolve({ ok: false, error: 'render_widget type "simulator" requires a non-empty "controls" array of {key, label, min, max, default}' })
        if (!outputsIn.length) return Promise.resolve({ ok: false, error: 'render_widget type "simulator" requires a non-empty "outputs" array of {label, expr}' })
        const keys = new Set<string>()
        const controls = controlsIn.map((c) => {
          const cc = c as Record<string, unknown>
          const key = String(cc?.key ?? '').trim()
          keys.add(key)
          return {
            key,
            label: String(cc?.label ?? key),
            min: Number(cc?.min ?? 0),
            max: Number(cc?.max ?? 100),
            step: cc?.step !== undefined ? Number(cc.step) : undefined,
            default: Number(cc?.default ?? cc?.min ?? 0),
            unit: cc?.unit !== undefined ? String(cc.unit) : undefined,
          }
        })
        const badKey = controls.find((c) => !c.key || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c.key) || !(c.min < c.max))
        if (badKey) return Promise.resolve({ ok: false, error: `simulator control "${badKey.label}" needs a unique identifier-style "key" and min < max` })
        const outputs = outputsIn.map((o) => {
          const oo = o as Record<string, unknown>
          return {
            label: String(oo?.label ?? ''),
            expr: String(oo?.expr ?? '').trim(),
            format: oo?.format as 'number' | 'percent' | 'currency' | undefined,
            decimals: oo?.decimals !== undefined ? Number(oo.decimals) : undefined,
          }
        })
        const badExpr = outputs.find((o) => !o.expr || !SIM_EXPR_RE.test(o.expr))
        if (badExpr) return Promise.resolve({ ok: false, error: `simulator output "${badExpr.label}" has an invalid expr - only the control keys (${[...keys].join(', ')}), numbers, and + - * / ^ ( ) are allowed, no function calls or other words` })
        spec = { type: 'simulator', title, controls, outputs }
      } else if (type === 'stats') {
        const items = Array.isArray(a.items) ? a.items : []
        if (!items.length) return Promise.resolve({ ok: false, error: 'render_widget type "stats" requires a non-empty "items" array of {label, value}' })
        spec = { type: 'stats', title, items: items.map((it) => ({ label: String((it as Record<string, unknown>)?.label ?? ''), value: String((it as Record<string, unknown>)?.value ?? ''), delta: (it as Record<string, unknown>)?.delta !== undefined ? String((it as Record<string, unknown>).delta) : undefined, tone: (it as Record<string, unknown>)?.tone as 'up' | 'down' | 'neutral' | undefined })) }
      } else if (type === 'table') {
        const columns = Array.isArray(a.columns) ? a.columns.map(String) : []
        const rows = Array.isArray(a.rows) ? (a.rows as unknown[]).filter(Array.isArray) as (string | number)[][] : []
        if (!columns.length || !rows.length) return Promise.resolve({ ok: false, error: 'render_widget type "table" requires non-empty "columns" and "rows"' })
        spec = { type: 'table', title, columns, rows: rows.slice(0, 100) }
      } else if (type === 'bars') {
        const items = Array.isArray(a.items) ? a.items : []
        if (!items.length) return Promise.resolve({ ok: false, error: 'render_widget type "bars" requires a non-empty "items" array of {label, value}' })
        spec = { type: 'bars', title, unit: a.unit !== undefined ? String(a.unit) : undefined, items: items.map((it) => ({ label: String((it as Record<string, unknown>)?.label ?? ''), value: Number((it as Record<string, unknown>)?.value ?? 0), tone: (it as Record<string, unknown>)?.tone as 'up' | 'down' | 'neutral' | undefined })) }
      } else if (type === 'sparkline') {
        const series = Array.isArray(a.series) ? a.series.map(Number).filter(Number.isFinite) : []
        if (series.length < 2) return Promise.resolve({ ok: false, error: 'render_widget type "sparkline" requires "series" with at least 2 numbers' })
        spec = { type: 'sparkline', title, series: series.slice(-300), tone: a.tone as 'up' | 'down' | 'neutral' | undefined }
      } else {
        const left = a.left as Record<string, unknown> | undefined
        const right = a.right as Record<string, unknown> | undefined
        if (!left?.label || !right?.label || !Array.isArray(left.stats) || !Array.isArray(right.stats)) {
          return Promise.resolve({ ok: false, error: 'render_widget type "compare" requires "left" and "right", each {label, stats: [{label, value}]}' })
        }
        const side = (s: Record<string, unknown>) => ({
          label: String(s.label),
          stats: (s.stats as unknown[]).map((st) => ({ label: String((st as Record<string, unknown>)?.label ?? ''), value: String((st as Record<string, unknown>)?.value ?? '') })),
        })
        spec = { type: 'compare', title, left: side(left), right: side(right) }
      }
      ctx.emit({ type: 'widget', id: Date.now(), spec })
      // kept tiny on purpose: the model already has the source numbers from
      // whichever tool it pulled them from - this result only needs to
      // confirm the widget rendered, not repeat the payload back into context
      return Promise.resolve({ ok: true, rendered: type })
    },
  },
  // ---------- power tools: web, confluence, planning, memory ----------
  {
    name: 'web_search',
    description: 'Search the LIVE WEB for real-time information: market news, economic calendar events, central-bank decisions, earnings, geopolitical shocks, sentiment. Use when the user asks "why is X moving", "any news on ...", or when a trade thesis needs a fundamental sanity check. Returns ranked results with title, snippet, source and date.',
    args: '{"query": "gold price fed decision", "num": 6, "recency_days": 3}',
    run: async (a) => {
      const query = String(a.query ?? '').trim()
      if (!query) return { ok: false, error: 'query required' }
      const num = Math.min(Math.max(Number(a.num ?? 6), 1), 10)
      const recency = Number(a.recency_days ?? 7)
      if (!zaiWebSearchAvailable()) {
        return {
          ok: false,
          error: 'web_search requires the Z.ai provider (USE_ZAI=true) - live web search is a Z.ai gateway function. Skipping fundamental check; reason from market data only.',
        }
      }
      try {
        const { default: ZAI } = await import('z-ai-web-dev-sdk')
        const zai = await ZAI.create()
        const res = (await zai.functions.invoke('web_search', {
          query,
          num,
          ...(Number.isFinite(recency) && recency > 0 ? { recency_days: recency } : {}),
        })) as unknown
        const items = (Array.isArray(res) ? res : []) as { url: string; name: string; snippet: string; host_name: string; date: string }[]
        if (!items.length) return { ok: true, query, results: [], note: 'no results - try broader keywords' }
        return {
          ok: true,
          query,
          results: items.slice(0, num).map((r) => ({
            title: r.name,
            snippet: (r.snippet ?? '').slice(0, 320),
            url: r.url,
            source: r.host_name,
            date: r.date,
          })),
        }
      } catch (err) {
        return { ok: false, error: `web_search failed: ${(err as Error).message}` }
      }
    },
  },
  {
    name: 'key_levels',
    description: 'ONE-SHOT structural level map for an asset: classic floor pivots (PP/R1-R3/S1-S3), auto-Fibonacci retracement + extensions, auto S/R trendlines and active fair value gaps - each with the distance in % from current price, plus the single nearest resistance above and support below. THE pre-trade levels snapshot - call it before build_trade_plan or any level-based read.',
    args: '{"asset": "EURUSD-OTC", "tf": "1m"}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const tf = String(a.tf ?? '1m')
      const [candleRes, pivots, fib, trend, fvg] = await Promise.all([
        coreGet(`/candles?asset=${encodeURIComponent(asset)}&tf=${tf}&limit=1`) as Promise<{ ok: boolean; candles?: { close: number }[] }>,
        structuralLevels('pivots', asset, tf).catch(() => null),
        structuralLevels('fib', asset, tf).catch(() => null),
        structuralLevels('trendlines', asset, tf).catch(() => null),
        structuralLevels('fvg', asset, tf).catch(() => null),
      ])
      const price = candleRes.candles?.[candleRes.candles.length - 1]?.close
      if (!price) return { ok: false, error: `no candles for ${asset} ${tf}` }
      const named: { name: string; price: number }[] = []
      if (pivots) for (const [k, v] of Object.entries(pivots.levels)) named.push({ name: `pivot.${k}`, price: v })
      if (fib) for (const [k, v] of Object.entries(fib.levels)) named.push({ name: `fib.${k}`, price: v })
      if (trend) for (const [k, v] of Object.entries(trend.levels)) named.push({ name: `trend.${k}`, price: v })
      const gaps: { name: string; range: [number, number] }[] = []
      if (fvg) {
        const lv = fvg.levels
        if (lv.bullTop !== undefined && lv.bullBot !== undefined) gaps.push({ name: 'bull fvg', range: [lv.bullBot, lv.bullTop] })
        if (lv.bearTop !== undefined && lv.bearBot !== undefined) gaps.push({ name: 'bear fvg', range: [lv.bearBot, lv.bearTop] })
        for (const [k, v] of Object.entries(lv)) named.push({ name: `fvg.${k}`, price: v })
      }
      const near = nearestLevels(named, price)
      const dist = (p: number) => Math.round(((p - price) / price) * 10000) / 100
      return {
        ok: true,
        asset,
        tf,
        price: Math.round(price * 1e6) / 1e6,
        pivots: pivots?.levels ?? null,
        fib: fib?.levels ?? null,
        trendlines: trend ? { levels: trend.levels, state: trend.note } : null,
        fairValueGaps: gaps.length ? gaps : (fvg ? { note: fvg.note } : null),
        nearest: near,
        levelDistancesPct: named.length ? Object.fromEntries(named.map((l) => [l.name, dist(l.price)])) : {},
      }
    },
  },
  {
    name: 'confluence_read',
    description: 'THE SNIPER VERDICT: fuses four independent evidence streams into one confluence score (-100 bearish..+100 bullish) - multi-timeframe signal agreement (5m/15m/1h/4h), the composite signal score on the working timeframe, the Markov chain probability edge and the recent candlestick-pattern bias. Returns the per-factor breakdown so you can explain WHY. Use before any trade recommendation. This reads the SAME 14-factor engine as the Confluence Signal panel. If the user wants that exact read turned into a BACKTESTABLE strategy (for asset_sweep/optimize_strategy/walkforward/bot_create), use strategy id "confluence-full" - it is a strict superset of "confluence-core" (which only has 6 of the 14 factors and omits Hurst and Kalman/OU entirely); pick confluence-full when they ask to validate or trade "the confluence signal"/"the panel" itself, confluence-core for the lighter legacy approximation.',
    args: '{"asset": "EURUSD-OTC", "tf": "1m"}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const tf = String(a.tf ?? '1m')
      const mtfTfs = ['5m', '15m', '1h', '4h']
      const [analysisRes, ...mtfRows] = await Promise.all([
        coreGet(`/analysis?asset=${encodeURIComponent(asset)}&tf=${tf}`) as Promise<{ ok: boolean; analysis?: Record<string, unknown> }>,
        ...mtfTfs.map((t) =>
          coreGet(`/signal?asset=${encodeURIComponent(asset)}&tf=${t}`) as Promise<{
            ok: boolean
            signal?: { direction: string; score: number; confidence: number }
          }>
        ),
      ])
      if (!analysisRes.ok) return { ok: false, error: 'analysis unavailable' }
      const an = analysisRes.analysis!
      const sig = an.signal as { direction: string; score: number; confidence: number }
      const mk = an.markov as { probUp: number; regime: string }
      const pats = (an.patterns ?? []) as { direction: string; barAgo?: number }[]
      const recent = pats.filter((p) => (p.barAgo ?? 0) <= 3)
      const bull = recent.filter((p) => p.direction === 'bullish').length
      const bear = recent.filter((p) => p.direction === 'bearish').length
      const candleNet = Math.max(-3, Math.min(3, bull - bear))

      const mtf = mtfTfs.map((t, i) => ({ tf: t, ...mtfRows[i] }))
      const okMtf = mtf.filter((r) => r.ok && r.signal)
      const bullTf = okMtf.filter((r) => r.signal!.direction === 'call').length
      const bearTf = okMtf.filter((r) => r.signal!.direction === 'put').length
      const mtfSigned = okMtf.length ? (2 * bullTf - okMtf.length) / okMtf.length : 0 // -1..+1

      const markovSigned = (mk.probUp - 0.5) * 2 * 100 // -100..+100
      const score = Math.round(0.3 * mtfSigned * 100 + 0.3 * sig.score + 0.2 * markovSigned + 0.1 * (candleNet / 3) * 100)
      const verdict =
        score >= 55 ? 'STRONG CALL' : score >= 25 ? 'CALL BIAS' : score <= -55 ? 'STRONG PUT' : score <= -25 ? 'PUT BIAS' : 'NEUTRAL / MIXED'
      return {
        ok: true,
        asset,
        tf,
        confluenceScore: score,
        verdict,
        factors: {
          mtf: { agree: `${bullTf} call / ${bearTf} put of ${okMtf.length}`, signed: Math.round(mtfSigned * 100), weight: 0.3, rows: okMtf.map((r) => ({ tf: r.tf, direction: r.signal!.direction, score: Math.round(r.signal!.score) })) },
          compositeSignal: { score: Math.round(sig.score), direction: sig.direction, confidence: Math.round(sig.confidence), weight: 0.3 },
          markov: { probUp: Math.round(mk.probUp * 1000) / 1000, regime: mk.regime, signed: Math.round(markovSigned), weight: 0.2 },
          candlePatterns: { bull, bear, net: candleNet, weight: 0.1 },
        },
        note: 'score is additive evidence, not a guarantee - pair with key_levels for invalidation and web_search for news context',
      }
    },
  },
  {
    name: 'build_trade_plan',
    description: 'Build a COMPLETE binary-trade plan: direction (from the live signal or forced side), entry price, suggested expiry in minutes (1 bar of the working tf), stake sized from a % of the paper balance (capped 10%), payout-aware expected value estimate, and the invalidation level = nearest opposing structural level with its distance. Reads the account balance itself. Use AFTER confluence_read/key_levels agree - this turns analysis into an executable plan.',
    args: '{"asset": "EURUSD-OTC", "tf": "1m", "side": "auto|call|put", "riskPct": 1, "payout": 0.85}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const tf = String(a.tf ?? '1m')
      const riskPct = Math.min(Math.max(Number(a.riskPct ?? 1), 0.1), 10)
      const payout = Math.min(Math.max(Number(a.payout ?? 0.85), 0.1), 5)
      const [accRes, sigRes, anRes, levelsRes] = await Promise.all([
        coreGet('/account') as Promise<{ ok: boolean; account?: { balance: number; liveBalance: number | null; source: string } }>,
        coreGet(`/signal?asset=${encodeURIComponent(asset)}&tf=${tf}`) as Promise<{ ok: boolean; signal?: { direction: string; score: number; confidence: number; price: number } }>,
        coreGet(`/analysis?asset=${encodeURIComponent(asset)}&tf=${tf}`) as Promise<{ ok: boolean; analysis?: { indicators?: { atrPct?: number; adx?: number } } }>,
        (async () => {
          try {
            const [trend, pivots] = await Promise.all([structuralLevels('trendlines', asset, tf), structuralLevels('pivots', asset, tf)])
            return [...Object.entries(trend.levels).map(([k, v]) => ({ name: `trend.${k}`, price: v })), ...Object.entries(pivots.levels).map(([k, v]) => ({ name: `pivot.${k}`, price: v }))]
          } catch {
            return [] as { name: string; price: number }[]
          }
        })(),
      ])
      const sig = sigRes.signal
      if (!sigRes.ok || !sig) return { ok: false, error: 'signal unavailable' }
      const acct = accRes.account
      const balance = acct ? (acct.source === 'iq' ? acct.liveBalance ?? acct.balance : acct.balance) : 0
      let side = String(a.side ?? 'auto').toLowerCase()
      if (side === 'auto' || side === '') side = sig.direction !== 'none' ? sig.direction : sig.score >= 0 ? 'call' : 'put'
      if (side !== 'call' && side !== 'put') return { ok: false, error: 'side must be call|put|auto' }

      const price = sig.price
      const cands = levelsRes
      const opposing = cands
        .filter((l) => (side === 'call' ? l.price < price : l.price > price))
        .sort((x, y) => (side === 'call' ? y.price - x.price : x.price - y.price))[0]
      const invalidation = opposing
        ? { level: opposing.name, price: opposing.price, distPct: Math.round((Math.abs(opposing.price - price) / price) * 10000) / 100 }
        : null
      const tfMin = TF_MINUTES[tf] ?? 1
      const winProb = Math.round((0.5 + (sig.confidence / 100) * 0.15) * 1000) / 1000 // honest 50-65% band
      const evPerUnit = Math.round((winProb * payout - (1 - winProb)) * 1000) / 1000
      const stake = Math.min(Math.round(balance * (riskPct / 100) * 100) / 100, Math.round(balance * 0.1 * 100) / 100)
      return {
        ok: true,
        plan: {
          asset,
          tf,
          side,
          entry: Math.round(price * 1e6) / 1e6,
          expiryMinutes: tfMin < 1 ? Math.round(tfMin * 60) + 's' : Math.round(tfMin) + 'm',
          expiryBars: 1,
          stake,
          stakeBasis: `${riskPct}% of $${balance.toFixed(2)} balance (cap 10%)`,
          payout,
          expectedValuePerTrade: { winProbUsed: winProb, evPerDollar: evPerUnit, evUsd: Math.round(evPerUnit * stake * 100) / 100 },
          invalidation,
          signalContext: { score: Math.round(sig.score), confidence: Math.round(sig.confidence), atrPct: anRes.analysis?.indicators?.atrPct, adx: anRes.analysis?.indicators?.adx },
        },
        checklist: [
          `MTF confluence checked? (use confluence_read if not)`,
          invalidation && invalidation.distPct < 0.02 ? 'WARNING: invalidation level is extremely close - consider skipping' : 'invalidation distance acceptable',
          'news shock risk? (web_search the asset before big size)',
        ],
        note: 'PAPER trade plan - place with place_trade only if the user agrees',
      }
    },
  },
  {
    name: 'session_clock',
    description: 'Live trading-session clock: which of Sydney/Tokyo/London/NewYork sessions are open right now (UTC), the London-NY overlap window (peak forex liquidity), minutes until the next open/close event, weekend OTC note and a liquidity advisory for the current moment. Use when timing matters or the user asks about sessions.',
    args: '{}',
    run: async () => {
      const now = new Date()
      const h = now.getUTCHours() + now.getUTCMinutes() / 60
      const day = now.getUTCDay() // 0 Sun .. 6 Sat
      const sessions = [
        { name: 'Sydney', open: 21, close: 6 },
        { name: 'Tokyo', open: 0, close: 9 },
        { name: 'London', open: 7, close: 16 },
        { name: 'NewYork', open: 12, close: 21 },
      ]
      const isOpen = (s: { open: number; close: number }) => (s.open < s.close ? h >= s.open && h < s.close : h >= s.open || h < s.close)
      const minsUntil = (target: number) => Math.round(((target - h + 24) % 24) * 60)
      const openNow = sessions.filter((s) => isOpen(s)).map((s) => s.name)
      const nextEvents = sessions
        .flatMap((s) => [
          { session: s.name, event: 'opens', inMinutes: isOpen(s) ? undefined : minsUntil(s.open) },
          { session: s.name, event: 'closes', inMinutes: isOpen(s) ? minsUntil(s.close) : undefined },
        ])
        .filter((e) => e.inMinutes !== undefined)
        .sort((x, y) => x.inMinutes! - y.inMinutes!)
      const londonNyOverlap = h >= 12 && h < 16
      const weekend = day === 6 || (day === 0 && h < 21) || (day === 5 && h >= 21)
      return {
        ok: true,
        utcTime: now.toISOString().slice(0, 16) + 'Z',
        sessionsUtc: sessions.map((s) => ({ ...s, window: `${String(s.open).padStart(2, '0')}:00-${String(s.close).padStart(2, '0')}:00` })),
        openNow,
        londonNyOverlap,
        nextEvent: nextEvents[0] ?? null,
        weekend,
        advisory: weekend
          ? 'Weekend: regular forex/stock markets closed - OTC instruments trade around the clock; liquidity is thinner and moves can be choppier.'
          : londonNyOverlap
            ? 'London-NY overlap: peak forex liquidity and tighter spreads - strongest session for momentum plays, expect clean trends.'
            : openNow.length
              ? `${openNow.join(' + ')} active - normal liquidity. London-NY overlap (12:00-16:00 UTC) is the next liquidity peak.`
              : 'Between sessions: thinnest liquidity of the day - prefer OTC or wait for the next open.',
      }
    },
  },
  {
    name: 'regime_playbook',
    description: 'Classify the current market regime (TRENDING / RANGING / VOLATILE / MIXED) from ADX, Hurst exponent, Markov regime, realized vol and Bollinger width - then return the matching PLAYBOOK: which strategy families and named strategies fit this regime, which to avoid, and the expiry style that suits it. Use when the user asks "what should I trade here" or before recommending a strategy.',
    args: '{"asset": "EURUSD-OTC", "tf": "1m"}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD')
      const tf = String(a.tf ?? '1m')
      const d = (await coreGet(`/analysis?asset=${encodeURIComponent(asset)}&tf=${tf}`)) as {
        ok: boolean
        analysis?: {
          indicators?: { adx?: number; atrPct?: number; bbWidth?: number }
          quant?: { hurst?: number; garchVol?: number; ewmaVol?: number; hurstNote?: string }
          markov?: { regime?: string; trendiness?: number }
        }
      }
      if (!d.ok) return d
      const ind = d.analysis?.indicators ?? {}
      const q = d.analysis?.quant ?? {}
      const mk = d.analysis?.markov ?? {}
      const adx = ind.adx ?? 0
      const hurst = q.hurst ?? 0.5
      const volSpike = (q.garchVol ?? 0) > 1.6 * (q.ewmaVol ?? 0)
      let regime: 'TRENDING' | 'RANGING' | 'VOLATILE' | 'MIXED'
      if (volSpike) regime = 'VOLATILE'
      else if (adx >= 25 && hurst > 0.55) regime = 'TRENDING'
      else if (adx < 20 && hurst < 0.48) regime = 'RANGING'
      else regime = 'MIXED'
      const playbooks: Record<string, { fits: string[]; avoid: string[]; strategies: string[]; expiryStyle: string }> = {
        TRENDING: {
          fits: ['continuation entries on pullbacks', 'buying dips / selling rips in the trend direction', 'riding the 4-layer synthesis stacks'],
          avoid: ['fading extremes (rsi-reversion, bb-bounce)', 'tight mean-reversion targets against the trend'],
          strategies: ['ema-trend', 'supertrend-follow', 'donchian-breakout', 'kalman-ou-adaptive-trend', 'vsk-synthesis', 'tsk-synthesis', 'ichimoku-cloud', 'keltner-chandelier', 'mtf-alignment', 'renko-flip', 'pf-breakout', 'range-run', 'volbars-conviction', 'footprint-imbalance'],
          expiryStyle: '1-2 bars of the working tf; give pullbacks room to resolve in trend direction',
        },
        RANGING: {
          fits: ['fading range extremes', 'entries at band/pivot edges back to the middle'],
          avoid: ['breakout chasing (donchian, supertrend)', 'trend-riding with tight trailing stops'],
          strategies: ['rsi-reversion', 'bb-bounce', 'stoch-cross', 'kalman-ou-reversion', 'kalman-ou-scalp', 'kalman-mc-reversion-prob', 'vwap-reversion', 'liquidity-sweep-reversal', 'tpo-fade'],
          expiryStyle: '1 bar of the working tf; mean-reversion resolves fast at range edges',
        },
        VOLATILE: {
          fits: ['waiting for the vol spike to decay', 'small size, wide invalidation', 'gap-and-go continuation after shocks settle'],
          avoid: ['tight-stop scalping', 'oversized positions', 'trading the first bars after the spike'],
          strategies: ['confluence-core (with high minScore)', 'markov-edge (regime-aware)', 'markov-vol-regime', 'kalman-ou-vol-regime', 'kalman-ou-breakout', 'garch-vol-expansion', 'ivhv-edge'],
          expiryStyle: 'stand aside until garchVol/ewmaVol ratio cools below ~1.3, then resume normal style',
        },
        MIXED: {
          fits: ['waiting for clearer regime', 'small-size probe trades with confluence_read >= 25'],
          avoid: ['heavy size on ambiguous reads'],
          strategies: ['confluence-core', 'confluence-full', 'pattern-confluence', 'markov-edge', 'mc-fairvalue-edge', 'vol-squeeze-breakout', 'tick-regime'],
          expiryStyle: '1 bar, minimum stake until regime resolves',
        },
      }
      return {
        ok: true,
        asset,
        tf,
        regime,
        evidence: { adx: Math.round(adx * 10) / 10, hurst: Math.round(hurst * 1000) / 1000, hurstNote: q.hurstNote, markovRegime: mk.regime, garchVsEwma: q.garchVol && q.ewmaVol ? Math.round((q.garchVol / q.ewmaVol) * 100) / 100 : undefined, atrPct: ind.atrPct, bbWidth: ind.bbWidth },
        playbook: playbooks[regime],
        note: 'regime is probabilistic - confirm with confluence_read before committing size',
      }
    },
  },
  {
    name: 'strategy_tournament',
    description: 'Run EVERY registered strategy (the full live roster from list_strategies - built-ins across trend, mean-reversion, Markov, Kalman-OU, Monte Carlo and the synthesis/ensemble stacks) on one asset+tf with default params via the real binary settlement engine, then rank them by netPnl / winRate / profitFactor / sharpe. The "which edge actually fits THIS instrument" answer in one call, and each strategy really is run with its own id (unlike a manual run_strategy loop, which used to silently collapse to defaults if args went missing - this tool builds its own ids list from list_strategies internally). Heavy (one backtest per strategy) - follow up with optimize_strategy + walkforward on the winner.',
    args: '{"asset": "EURUSD-OTC", "tf": "1m", "amount": 10, "expiryBars": 1, "sortBy": "netPnl"}',
    run: async (a) => {
      const asset = String(a.asset ?? 'EURUSD-OTC')
      const tf = String(a.tf ?? '1m')
      const sortBy = ['netPnl', 'winRatePct', 'profitFactor', 'sharpe', 'expectancy'].includes(String(a.sortBy)) ? String(a.sortBy) : 'netPnl'
      type Row = {
        strategy: string
        trades: number
        winRatePct: number
        netPnl: number
        profitFactor: number
        maxDdPct: number
        sharpe: number
        expectancy: number
        error?: string
      }
      const d = (await coreGet('/strategies')) as { ok: boolean; strategies?: { id: string }[] }
      const ids = (d.strategies ?? []).map((s) => s.id)
      if (!ids.length) return { ok: false, error: 'no strategies registered' }
      const results = await pool(ids, 4, async (id): Promise<Row> => {
        try {
          const r = (await corePost('/backtest', {
            strategy: id,
            asset,
            tf,
            mode: 'binary',
            amount: Number(a.amount ?? 10),
            expiryBars: Number(a.expiryBars ?? 1),
          })) as { ok: boolean; result?: { metrics?: Record<string, number>; candlesTested?: number } }
          const m = r.result?.metrics
          if (!r.ok || !m) return { strategy: id, error: 'backtest failed', trades: 0, winRatePct: 0, netPnl: 0, profitFactor: 0, maxDdPct: 0, sharpe: 0, expectancy: 0 }
          return {
            strategy: id,
            trades: m.totalTrades,
            winRatePct: Math.round(m.winRate * 10) / 10,
            netPnl: Math.round(m.netPnl * 100) / 100,
            profitFactor: Math.round(m.profitFactor * 100) / 100,
            maxDdPct: Math.round(m.maxDrawdownPct * 10) / 10,
            sharpe: Math.round(m.sharpe * 10) / 10,
            expectancy: Math.round(m.expectancy * 100) / 100,
          }
        } catch {
          return { strategy: id, error: 'backtest failed', trades: 0, winRatePct: 0, netPnl: 0, profitFactor: 0, maxDdPct: 0, sharpe: 0, expectancy: 0 }
        }
      })
      const sortKey = sortBy as 'netPnl' | 'winRatePct' | 'profitFactor' | 'sharpe' | 'expectancy'
      const ranked = results
        .filter((r) => !r.error)
        .sort((x, y) => y[sortKey] - x[sortKey])
      return {
        ok: true,
        asset,
        tf,
        sortBy,
        tested: ranked.length,
        ranking: ranked,
        podium: ranked.slice(0, 3).map((r) => (r as { strategy: string }).strategy),
        note: 'default params only - optimize_strategy the podium finishers, then walkforward before deploying a bot',
      }
    },
  },
  {
    name: 'correlate',
    description: 'Pearson correlation between two instruments over a lookback window: full-window correlation, the last-50-bar rolling correlation (does the relationship hold NOW?) and a plain-English interpretation (hedge / diversifier / twins). Use for portfolio thinking, confirmation reads (does BTC lead ETH?) and avoiding doubled exposure.',
    args: '{"assetA": "BTCUSD", "assetB": "ETHUSD", "tf": "5m", "lookback": 200}',
    run: async (a) => {
      const A = String(a.assetA ?? '')
      const B = String(a.assetB ?? '')
      if (!A || !B) return { ok: false, error: 'assetA and assetB required' }
      const tf = String(a.tf ?? '5m')
      const lookback = Math.min(Math.max(Number(a.lookback ?? 200), 50), 500)
      const [ra, rb] = await Promise.all([
        coreGet(`/candles?asset=${encodeURIComponent(A)}&tf=${tf}&limit=${lookback + 1}`) as Promise<{ ok: boolean; candles?: { time: number; close: number }[] }>,
        coreGet(`/candles?asset=${encodeURIComponent(B)}&tf=${tf}&limit=${lookback + 1}`) as Promise<{ ok: boolean; candles?: { time: number; close: number }[] }>,
      ])
      if (!ra.ok || !rb.ok) return { ok: false, error: 'candles unavailable' }
      const bMap = new Map((rb.candles ?? []).map((c) => [c.time, c.close]))
      const joined: { ca: number; cb: number }[] = []
      for (const c of ra.candles ?? []) {
        const cb = bMap.get(c.time)
        if (cb !== undefined) joined.push({ ca: c.close, cb })
      }
      if (joined.length < 60) return { ok: false, error: `only ${joined.length} aligned bars - try a longer tf` }
      const retsA = logReturns(joined.map((j) => j.ca))
      const retsB = logReturns(joined.map((j) => j.cb))
      const full = pearson(retsA, retsB)
      const rolling = pearson(retsA.slice(-50), retsB.slice(-50))
      const verdict =
        Math.abs(rolling) >= 0.7
          ? rolling > 0
            ? 'TWINS - they move together; trading both doubles your exposure'
            : 'NATURAL HEDGE - one moves against the other; pairing them flattens directional risk'
          : Math.abs(rolling) >= 0.4
            ? rolling > 0
              ? 'LOOSE COUSINS - moderate positive link, partial overlap in exposure'
              : 'WEAK INVERSE - mild negative link, usable as a soft diversifier'
            : 'STRANGERS - no meaningful link; good diversification pair'
      return {
        ok: true,
        pair: `${A} vs ${B}`,
        tf,
        alignedBars: joined.length,
        correlation: { fullWindow: full, last50Bars: rolling },
        interpretation: verdict,
      }
    },
  },
  {
    name: 'pairs_divergence',
    description:
      'RESEARCH-ONLY (not yet a bot_create-able strategy - every strategy in the registry evaluates ONE asset in isolation; this needs two candle series at once, which the bot-execution loop and backtest engine don\'t plumb through yet). Checks whether two instruments that are NORMALLY correlated have temporarily stretched apart: computes the log-price spread log(A/B), its z-score vs its own rolling mean/stdev, and the rolling Pearson correlation (same calc as "correlate"). Only worth trading the spread when the pair is still meaningfully correlated (|rolling correlation| >= minCorrelation, default 0.5) AND the spread is zEntry+ sigmas stretched - otherwise the "divergence" may just be the relationship breaking down for good, not a reversion setup. When it fires, the idea is a TWO-LEG trade: fade the leg that got relatively expensive (CALL the cheap one / PUT the expensive one) - you\'d place both legs yourself with place_trade/build_trade_plan, there is no single bot for this yet.',
    args: '{"assetA": "EURUSD", "assetB": "GBPUSD", "tf": "5m", "lookback": 200, "zEntry": 1.8, "minCorrelation": 0.5}',
    run: async (a) => {
      const A = String(a.assetA ?? '')
      const B = String(a.assetB ?? '')
      if (!A || !B) return { ok: false, error: 'assetA and assetB required' }
      const tf = String(a.tf ?? '5m')
      const lookback = Math.min(Math.max(Number(a.lookback ?? 200), 50), 500)
      const zEntry = Number(a.zEntry ?? 1.8)
      const minCorrelation = Number(a.minCorrelation ?? 0.5)
      const [ra, rb] = await Promise.all([
        coreGet(`/candles?asset=${encodeURIComponent(A)}&tf=${tf}&limit=${lookback + 1}`) as Promise<{ ok: boolean; candles?: { time: number; close: number }[] }>,
        coreGet(`/candles?asset=${encodeURIComponent(B)}&tf=${tf}&limit=${lookback + 1}`) as Promise<{ ok: boolean; candles?: { time: number; close: number }[] }>,
      ])
      if (!ra.ok || !rb.ok) return { ok: false, error: 'candles unavailable' }
      const bMap = new Map((rb.candles ?? []).map((c) => [c.time, c.close]))
      const joined: { ca: number; cb: number }[] = []
      for (const c of ra.candles ?? []) {
        const cb = bMap.get(c.time)
        if (cb !== undefined && c.close > 0 && cb > 0) joined.push({ ca: c.close, cb })
      }
      if (joined.length < 60) return { ok: false, error: `only ${joined.length} aligned bars - try a longer tf` }
      const retsA = logReturns(joined.map((j) => j.ca))
      const retsB = logReturns(joined.map((j) => j.cb))
      const rolling = pearson(retsA.slice(-50), retsB.slice(-50))
      const spread = joined.map((j) => Math.log(j.ca / j.cb))
      const mean = spread.reduce((x, y) => x + y, 0) / spread.length
      const variance = spread.reduce((x, y) => x + (y - mean) * (y - mean), 0) / Math.max(1, spread.length - 1)
      const std = Math.sqrt(variance)
      const lastSpread = spread[spread.length - 1]
      const z = std > 1e-12 ? (lastSpread - mean) / std : 0
      const correlated = Math.abs(rolling) >= minCorrelation
      if (!correlated) {
        return {
          ok: true,
          pair: `${A} vs ${B}`,
          tf,
          rollingCorrelation: rolling,
          spreadZ: z,
          verdict: `not correlated enough right now (|${rolling.toFixed(2)}| < ${minCorrelation}) - a spread trade here is betting on a relationship that may already be gone, not a reversion`,
          tradeable: false,
        }
      }
      if (Math.abs(z) < zEntry) {
        return {
          ok: true,
          pair: `${A} vs ${B}`,
          tf,
          rollingCorrelation: rolling,
          spreadZ: z,
          verdict: `correlated (${rolling.toFixed(2)}) but spread only ${z.toFixed(2)}σ - inside the ±${zEntry}σ entry band`,
          tradeable: false,
        }
      }
      const expensive = z > 0 ? A : B
      const cheap = z > 0 ? B : A
      return {
        ok: true,
        pair: `${A} vs ${B}`,
        tf,
        rollingCorrelation: rolling,
        spreadZ: z,
        verdict: `${expensive} is ${Math.abs(z).toFixed(2)}σ rich vs ${cheap} while still correlated (${rolling.toFixed(2)}) - fade setup: PUT ${expensive} / CALL ${cheap}`,
        tradeable: true,
        suggestedLegs: [
          { asset: expensive, side: 'put' },
          { asset: cheap, side: 'call' },
        ],
      }
    },
  },
  {
    name: 'memory_gate_status',
    description: 'Audit the MEMORY GATE: the standing TRADING RULES currently hard-enforced on autonomy. Machine-readable notes (kind "rule") from your persistent memory are parsed and BLOCK bots + the built-in auto-trader before every order: no-trade days, asset whitelist/blacklist, max stake, max trades per hour. Manual user trades are never gated. Use to show the user which rules bind their machines right now.',
    args: '{}',
    run: () => coreGet('/memory_gate'),
  },
  {
    name: 'memory_save',
    description: 'Save a lasting note to your PERSISTENT MEMORY (SQLite, survives restarts, auto-injected into every future conversation). Use for: user preferences ("prefers EURUSD-OTC 1m, payout >= 0.85"), validated setups ("tsk-synthesis walkforward passed on GBPUSD-OTC 5m, OOS +$42"), post-trade lessons and risk style. kind: preference|setup|lesson|note. STANDING TRADING RULES that must gate the autotrader: save kind "rule" with the machine grammar - one rule per line: "no-trade-days: Friday, Saturday" | "asset-whitelist: EURUSD-OTC, BTCUSD" | "asset-blacklist: DOGEUSD" | "max-stake: 20" | "max-trades-per-hour: 3". Rule notes HARD-BLOCK bots + the built-in auto-trader until deleted with memory_forget. When the user says "never trade Fridays", "only trade X", "never trade X", "cap stake at $N" or "max N trades per hour" -> save BOTH a natural-language preference note AND a rule note, then confirm with memory_gate_status. Keep notes ONE crisp sentence.',
    args: '{"kind": "rule", "content": "no-trade-days: Friday", "tags": "autonomy"}',
    run: async (a) => {
      const content = String(a.content ?? '').trim()
      if (!content) return { ok: false, error: 'content required' }
      const r = (await corePost('/notes_save', {
        kind: a.kind ?? 'note',
        content,
        tags: a.tags ? String(a.tags) : undefined,
      })) as { ok: boolean; id?: number; error?: string }
      return r.ok ? { ok: true, saved: { id: r.id, content }, note: 'rule notes gate autonomy within ~30s - verify with memory_gate_status' } : r
    },
  },
  {
    name: 'memory_recall',
    description: 'Search your persistent memory notes. Pass q to filter by keyword (searches content, kind and tags) or leave empty for the latest notes. Recall before answering "what do you know about my style", "that setup we validated", or when memory could change your recommendation.',
    args: '{"q": "setup", "limit": 20}',
    run: (a) => coreGet(`/notes?q=${encodeURIComponent(String(a.q ?? ''))}&limit=${Math.min(Math.max(Number(a.limit ?? 20), 1), 50)}`),
  },
  {
    name: 'memory_forget',
    description: 'Delete notes from persistent memory: one note by id (find ids with memory_recall), or all=true to wipe everything - wiping requires the user to explicitly confirm in the conversation, so echo their confirmation in your say field. Deleting a kind "rule" note REMOVES that constraint from the memory gate within ~30s - when the user says "forget my Friday rule" or "I trade Fridays again now", find the rule note with memory_recall and delete it, then verify with memory_gate_status.',
    args: '{"id": 12}  |  {"all": true}',
    run: async (a) => {
      if (a.all === true) {
        const d = (await coreGet('/notes?limit=100')) as { ok: boolean; notes?: { id: number }[] }
        const ids = (d.notes ?? []).map((n) => n.id)
        // Settle every delete independently instead of a sequential
        // await-in-a-loop: one throw used to abort the whole wipe silently,
        // leaving an unknown number of notes actually deleted with no way
        // to tell the user which ones survived.
        const results = await Promise.allSettled(ids.map((id) => corePost('/notes_delete', { id })))
        const failedIds = ids.filter((_, i) => results[i].status === 'rejected')
        return failedIds.length
          ? { ok: true, wiped: ids.length - failedIds.length, failed: failedIds, note: `${failedIds.length} of ${ids.length} deletes failed - those ids are still present, retry them individually` }
          : { ok: true, wiped: ids.length }
      }
      const id = Number(a.id ?? 0)
      if (!id) return { ok: false, error: 'pass note id or all=true' }
      return corePost('/notes_delete', { id })
    },
  },
  // ---------- OS control (executed client-side) ----------
  {
    name: 'ui_control',
    description: `Operate the user's OS interface. ALWAYS pass "cmd" - one of: set_asset (+"asset":"BTCUSD"), set_tf (+"tf":"5m"), set_chart_type (+"chartType":"heikin-ashi" - candles|hollow|bars|line|area|baseline|heikin-ashi|renko|pointfigure|rangebars|volumebars|footprint|otcfootprint|tickfootprint|tpo|tickchart|ivhv|linebreak|kagi|kagi-overlay|volumeprofile|deltaprofile|swing|effort|mrc|outcome-memory|pulse|spring|echo|expiry-radar|expiry-surface, or a custom MSL chart type id like mslc_smooth_candles from chart_type_list), use_drawing_tool {tool: id from drawing_tool_list - arms it on the chart}, add_indicator (+"id":"bollinger", optional "params":{...}, "pane":"overlay"|"sub"), remove_indicator (+"id":"macd"), clear_indicators. Use it to set up the workspace for your analysis.`,
    args: '{"cmd": "set_asset", "asset": "BTCUSD"}  |  {"cmd": "add_indicator", "id": "macd", "pane": "sub"}',
    run: async (aRaw, ctx) => {
      const ALL_TFS = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d']
      // ---- tolerance layer: models send wildly varying arg shapes ----
      let src: Record<string, unknown> = { ...aRaw }
      const innerA = (src as { args?: unknown }).args
      if (typeof innerA === 'string' || typeof innerA === 'number') {
        // {"cmd":"set_tf","args":"5m"} -> {"cmd":"set_tf","value":"5m"}
        const others = Object.keys(src).filter((k) => !['cmd', 'args', 'say', 'action'].includes(k))
        if (!others.length) src = { cmd: src.cmd, value: innerA }
      } else if (innerA && typeof innerA === 'object' && !Array.isArray(innerA)) {
        src = { ...(innerA as Record<string, unknown>), ...(src.cmd ? { cmd: src.cmd } : {}) }
      }
      const CMD_ALIASES: Record<string, string> = {
        set_asset: 'set_asset', asset: 'set_asset', symbol: 'set_asset', set_symbol: 'set_asset', switch_asset: 'set_asset',
        set_tf: 'set_tf', tf: 'set_tf', timeframe: 'set_tf', set_timeframe: 'set_tf', switch_tf: 'set_tf',
        set_chart_type: 'set_chart_type', chart: 'set_chart_type', chart_type: 'set_chart_type', charttype: 'set_chart_type', set_charttype: 'set_chart_type',
        add_indicator: 'add_indicator', add: 'add_indicator', indicator: 'add_indicator', addindicator: 'add_indicator', show_indicator: 'add_indicator',
        remove_indicator: 'remove_indicator', remove: 'remove_indicator', delete_indicator: 'remove_indicator', hide_indicator: 'remove_indicator',
        clear_indicators: 'clear_indicators', clear: 'clear_indicators', reset_indicators: 'clear_indicators', clear_chart: 'clear_indicators',
      }
      const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[\s_-]/g, '')
      const cmdRaw = String(src.cmd ?? '').trim()
      const cmd = cmdRaw ? (CMD_ALIASES[norm(cmdRaw)] ?? cmdRaw) : ''
      const val = (...keys: string[]) => {
        for (const k of keys) if (src[k] !== undefined && src[k] !== null) return src[k]
        return src.value ?? src.to ?? src.target
      }
      const CHART_ALIASES: Record<string, string> = {
        candle: 'candles', candles: 'candles', candlestick: 'candles', candlesticks: 'candles',
        hollow: 'hollow', hollowcandle: 'hollow', hollowcandles: 'hollow',
        bar: 'bars', bars: 'bars', ohlc: 'bars', ohlcbars: 'bars',
        line: 'line', lines: 'line', area: 'area', baseline: 'baseline',
        heikinashi: 'heikin-ashi', heikin: 'heikin-ashi', ha: 'heikin-ashi',
        renko: 'renko',
        pointfigure: 'pointfigure', pointandfigure: 'pointfigure', pnf: 'pointfigure', pf: 'pointfigure', pandf: 'pointfigure',
        rangebars: 'rangebars', rangebar: 'rangebars', range: 'rangebars',
        volumebars: 'volumebars', volumebar: 'volumebars', volume: 'volumebars', constantvolume: 'volumebars', cvb: 'volumebars',
        footprint: 'footprint', cluster: 'footprint', clusterchart: 'footprint', volumeprint: 'footprint',
        otcfootprint: 'otcfootprint', otc: 'otcfootprint', otcfp: 'otcfootprint', otcvelocity: 'otcfootprint', velocityfootprint: 'otcfootprint', otcfootprintchart: 'otcfootprint',
        tpo: 'tpo', marketprofile: 'tpo', timeprice: 'tpo', timepriceopportunity: 'tpo', profile: 'tpo',
        tickchart: 'tickchart', tick: 'tickchart', ticks: 'tickchart', tickbars: 'tickchart',
        ivhv: 'ivhv', ivvshv: 'ivhv', ivhvchart: 'ivhv', impliedvolatility: 'ivhv',
        tickfootprint: 'tickfootprint', tickfp: 'tickfootprint', tickfootprintchart: 'tickfootprint',
        linebreak: 'linebreak', linebreakchart: 'linebreak', threelinebreak: 'linebreak',
        kagi: 'kagi',
        kagioverlay: 'kagi-overlay', kagiribbon: 'kagi-overlay', timeanchoredkagi: 'kagi-overlay', kagitimeanchored: 'kagi-overlay',
        volumeprofile: 'volumeprofile', vp: 'volumeprofile',
        deltaprofile: 'deltaprofile', dp: 'deltaprofile', deltavolumeprofile: 'deltaprofile',
        swing: 'swing',
        effort: 'effort', effortbricks: 'effort',
        anchordiff: 'anchor-diff', anchordifference: 'anchor-diff', anchor: 'anchor-diff', diffchart: 'anchor-diff', differencechart: 'anchor-diff',
        mrc: 'mrc', marketresponse: 'mrc', marketresponsechart: 'mrc',
        outcomememory: 'outcome-memory', historicaloutcomememory: 'outcome-memory',
        pulse: 'pulse', pulsevector: 'pulse',
        spring: 'spring', liquidityspring: 'spring',
        echo: 'echo', volatilityecho: 'echo',
        expiryradar: 'expiry-radar', expiryhorizonradar: 'expiry-radar',
        expirysurface: 'expiry-surface', expiryprobabilitysurface: 'expiry-surface',
      }
      // ---- build command queue (inferred from args when cmd is missing) ----
      const queue: { cmd: string; args: Record<string, unknown> }[] = []
      if (cmd && ['set_asset', 'set_tf', 'set_chart_type', 'add_indicator', 'remove_indicator', 'clear_indicators', 'use_drawing_tool'].includes(cmd)) {
        queue.push({ cmd, args: src })
      } else if (cmd) {
        return { ok: false, error: `unknown ui cmd "${cmdRaw}" - use set_asset|set_tf|set_chart_type|add_indicator|remove_indicator|clear_indicators|use_drawing_tool` }
      } else {
        if (val('asset') !== undefined) queue.push({ cmd: 'set_asset', args: { asset: val('asset') } })
        if (val('tf') !== undefined) queue.push({ cmd: 'set_tf', args: { tf: val('tf') } })
        if (val('chartType') !== undefined) queue.push({ cmd: 'set_chart_type', args: { chartType: val('chartType') } })
        if (val('id') !== undefined) queue.push({ cmd: src.remove ? 'remove_indicator' : 'add_indicator', args: { id: val('id'), params: src.params, pane: src.pane } })
      }
      if (!queue.length)
        return {
          ok: false,
          error: `ui_control received args ${JSON.stringify(aRaw).slice(0, 140)} — that is not usable. Send {"cmd":"add_indicator","id":"macd"} style args: cmd must be set_asset|set_tf|set_chart_type|add_indicator|remove_indicator|clear_indicators.`,
        }

      const applied: string[] = []
      for (const { cmd: c, args } of queue) {
        if (c === 'set_asset') {
          const ticker = String(args.asset ?? '').toUpperCase().trim()
          const d = (await coreGet(`/instruments?q=${encodeURIComponent(ticker)}`)) as { ok: boolean; instruments?: { ticker: string }[] }
          const hit = (d.instruments ?? []).find((i) => i.ticker.toUpperCase() === ticker)
          if (!hit) return { ok: false, error: `unknown asset ${ticker}` }
          ctx.emit({ type: 'ui', cmd: 'set_asset', args: { asset: hit.ticker } })
          applied.push(`asset=${hit.ticker}`)
        } else if (c === 'set_tf') {
          // ui_control has its own tolerant arg-shape layer (val('tf') below
          // accepts timeframe/set_timeframe/a bare value/to/target key) that
          // bypasses the dispatch-level normalizeToolArgs() - so a plausible
          // near-miss token like "1hr"/"60m" needs the SAME TF_ALIASES pass
          // here, or it silently re-opens the exact bug that fix closed
          // everywhere else.
          const tfv = String(normalizeTf(String(args.tf ?? '').trim().toLowerCase())).trim().toLowerCase()
          if (!ALL_TFS.includes(tfv)) return { ok: false, error: `invalid tf "${tfv}" - use ${ALL_TFS.join('|')}` }
          ctx.emit({ type: 'ui', cmd: 'set_tf', args: { tf: tfv } })
          applied.push(`tf=${tfv}`)
        } else if (c === 'use_drawing_tool') {
          // arm a drawing tool on the chart (built-in id like fibext, or a saved mslt_ one): the user then clicks the anchors in
          const id = String(args.tool ?? args.id ?? '').trim()
          const known = (await coreGet('/msl_drawing_tools?summary=1')) as { builtin?: { id: string }[]; tools?: { id: string }[] }
          if (!id || !(known.builtin?.some((b) => b.id === id) || known.tools?.some((t) => t.id === id))) return { ok: false, error: `unknown drawing tool "${id}" - see drawing_tool_list` }
          ctx.emit({ type: 'ui', cmd: 'use_drawing_tool', args: { id } })
          applied.push(`drawing tool=${id}`)
        } else if (c === 'set_chart_type') {
          // a custom MSL chart type keeps its id as written (mslc_<slug>): the alias pass below strips underscores
          const customCt = /^mslc_[a-z0-9_]{1,40}$/i.test(String(args.chartType ?? '').trim()) ? String(args.chartType).trim().toLowerCase() : undefined
          if (customCt) {
            const known = (await coreGet('/msl_chart_types')) as { chartTypes?: { id: string }[] }
            if (!known.chartTypes?.some((c) => c.id === customCt)) return { ok: false, error: `unknown custom chart type "${customCt}" - see chart_type_list` }
            ctx.emit({ type: 'ui', cmd: 'set_chart_type', args: { chartType: customCt } })
            applied.push(`chart=${customCt}`)
            continue
          }
          const raw = String(args.chartType ?? '').toLowerCase().replace(/[\s_-]/g, '')
          const ct = CHART_ALIASES[raw] ?? (CHART_TYPES.includes(raw) ? raw : undefined)
          if (!ct) return { ok: false, error: `unknown chartType "${raw}" - use ${CHART_TYPES.join('|')}` }
          ctx.emit({ type: 'ui', cmd: 'set_chart_type', args: { chartType: ct } })
          applied.push(`chart=${ct}`)
        } else if (c === 'add_indicator') {
          const id = String(args.id ?? '').trim().toLowerCase()
          const d = (await coreGet(`/indicators`)) as { ok: boolean; indicators?: { id: string; name: string; pane: string }[] }
          const all = d.indicators ?? []
          const def = all.find((i) => i.id === id)
          if (!def) {
            // fuzzy suggestions so the model can self-correct without another call
            const tokens = id.split(/[^a-z0-9]+/).filter((t) => t.length > 1)
            const scored = all
              .map((i) => {
                const hay = `${i.id} ${i.name}`.toLowerCase()
                let s = 0
                if (i.id === id) s += 100
                if (hay.includes(id)) s += 50
                for (const t of tokens) if (hay.includes(t)) s += 20
                return { i, s }
              })
              .filter((x) => x.s > 0)
              .sort((x, y) => y.s - x.s)
              .slice(0, 6)
              .map((x) => ({ id: x.i.id, name: x.i.name, pane: x.i.pane }))
            return { ok: false, error: `unknown indicator "${id}"`, suggestions: scored.length ? scored : all.slice(0, 10).map((i) => ({ id: i.id, name: i.name, pane: i.pane })) }
          }
          ctx.emit({ type: 'ui', cmd: 'add_indicator', args: { id: def.id, params: args.params, pane: args.pane ?? def.pane } })
          applied.push(`${def.id} (${args.pane ?? def.pane})`)
        } else if (c === 'remove_indicator') {
          ctx.emit({ type: 'ui', cmd: 'remove_indicator', args: { id: String(args.id ?? '') } })
          applied.push(`removed ${String(args.id ?? '')}`)
        } else if (c === 'clear_indicators') {
          ctx.emit({ type: 'ui', cmd: 'clear_indicators', args: {} })
          applied.push('cleared all indicators')
        }
      }
      return { ok: true, applied: applied.join(', ') }
    },
  },
  {
    name: 'meta_strategy_list',
    description:
      'List every saved Meta-Strategy Lab spec: id (already "meta:<slug>" form), name, mode (all|any|weighted), threshold, conditions[] (or script, if script-built), and createdTs. A Meta-Strategy composes PANEL READS (Oracle/HMA-ROC-Bull-Bear/Momentum Score/Accute, every chart engine - Renko/Point&Figure/Range Bars - and SMC, including per-kind SMC "now" reads and the Renko+SMC confluence sources) instead of raw candles - it never recomputes from candles itself, it only reads what each engine already computed live. This is a DIFFERENT thing from the AI Lab\'s custom:<id> signal specs (those mine raw candle patterns/indicators). A saved spec\'s id is usable TWO ways: as the auto-trader\'s signalSource ("meta-strategy", metaStrategyId = this spec\'s id) or the Meta Trader\'s signalSource (same pattern, meta_trader_configure), AND directly as an autopilot bot_create strategyId (pass the id as-is, e.g. "meta:my-combo") - since it\'s live-only with no candle-slice evaluate, the bot\'s research gate always reports it unvalidated and the deploy needs force:true once you\'ve explained that to the user.',
    args: '{}',
    run: () => coreGet('/meta_strategy_list'),
  },
  {
    name: 'meta_strategy_sources',
    description:
      'List the LIVE, current condition sources a Meta-Strategy can read - this is the authoritative, always-up-to-date list (it returns the server\'s actual META_CONDITION_SOURCES array, not a hand-copied one), so trust what this call returns over any list quoted in a tool description, including this one. As of the Phase 0-9 chart-engine expansion roadmap this includes everything from before (oracle, hmaRocBullBear, momentumScore, accute, renko, pointFigure, rangeBars, candle, bar, heikinAshi, line, area, baseline, volumeBars, tick, footprint, tpo, ivHv, smc, smcNow, renkoSmc, renkoSmcMajority, technical, reversal, tempo, confluence, volArb, cointegration, nextExpiry, screenerRank, chartSignals, leadLag, yesterday, tickSmc, tickOracle, tickTechnical, tickFootprint, otcFootprint, ict) PLUS 6 Phase 7 ones: volumeProfile, lineBreak, kagi, swing, footDivergence, footStackedImbalance, PLUS 3 more from a post-roadmap follow-up session: footAbsorption, footUnfinishedAuction (wrapping foot.absorption()/foot.unfinishedAuction()), and deltaProfile (wrapping the new dp.* Delta Profile namespace, the 5th new chart type) - each a convenience verdict wrapping its own raw MSL namespace that stays independently callable, never replaced by the verdict. `baseline` is now backed by a REAL engine too (analytics/baseline.ts), not placeholder logic. There is also a `payout` source NOT in this list (it\'s value-only, no direction - see signal_vocabulary\'s sourceIdentifiers field for its own formulas). Each directional read exposes .dir (call/put/none) and .conf (0-100) in MSL. Call this once before building conditions or a script if unsure of the exact source names.',
    args: '{}',
    run: () => coreGet('/meta_strategy_sources'),
  },
  {
    name: 'signal_vocabulary',
    description:
      'The full function/indicator/candlestick-pattern vocabulary an MSL script (meta_strategy_save with a script, or meta_strategy_test_script) can call INSIDE a call-when/put-when expression, beyond the panel sources meta_strategy_sources lists. This is ALREADY wired, not a future feature: candlePatterns[] is every named candlestick pattern "candle(name, dir)" can match (marubozu, hammer, doji and its variants, engulfing, harami, morning/evening star, three soldiers/crows, piercing line, dark cloud cover, tweezer, and the rest of the classic Nison catalog - detected per-bar by the SAME engine the AI Lab uses, not re-derived). signalFuncs[] lists every callable function with its exact call signature (candle/bar/ha/line/renko/pf/mtf/indicator/indicatorType/indicatorPeriod/builtinSig/engine). indicatorIds[] lists every indicator "indicator()"/"indicatorType()"/"indicatorPeriod()" can threshold against - RSI, Bollinger %B, MACD histogram/ATR, z-score, slope, Williams Fractal, Parabolic SAR, Supertrend/Ichimoku/Chandelier, every classic oscillator family (Stochastic, Williams %R, Ultimate Oscillator, Aroon, MFI, CCI, CMO, TSI, RVI, ROC, Momentum, PPO, APO, TRIX, DPO, KST, Awesome Oscillator, Fisher Transform, Mass Index, NATR, Historical Volatility, StdDev, Hilbert, Ulcer Index), volume-flow (OBV, A/D, CMF, Force Index, EOM, NVI, PVI, Klinger, Chaikin Osc, VWAP distance), pivot/Fibonacci levels, candle-approximated order flow (delta, cumulative delta, POC distance, value-area position), and REAL-tick OTC order-flow (tick velocity delta/ratio/acceleration, cluster stagnation, footprint value area/diagonal imbalance/absorption/unfinished-auction detection). Call this BEFORE telling anyone a strategy type ("find marubozu", "RSI cross", "fade a stacked imbalance") isn\'t possible in MSL - almost everything already is, through these primitives combined with and/or/not/comparisons/avg/sum/min/max/count/abs/let/if() - and before writing a script that uses any of these names, to get the exact call signature right.',
    args: '{}',
    run: () => coreGet('/signal_vocab'),
  },
  {
    name: 'meta_strategy_snapshot',
    description:
      'The FULL panel-read grid for one pair+tf RIGHT NOW - every condition source a Meta-Strategy could reference (Oracle, HMA-ROC-Bull-Bear, Momentum Score, Next-Expiry, Accute, Renko, SMC aggregate AND each of the 15 individual SMC concepts by name - FVG/IFVG/Order Block/Breaker Block/Liquidity Sweep/BOS/CHoCH/OTE/KRM/Supply-Demand/Support-Resistance/Breakout/CRT/Power-of-3/Silver-Bullet, both Renko+SMC confluence rules, every chart-TYPE engine - Point&Figure/Range Bars/Candle/Heikin Ashi/Volume Bars/TPO/IV-HV/Line, the tick-desk quartet - tickSmc/tickOracle/tickTechnical/tickFootprint, and Technical/Reversal/Tempo/Confluence/VolArb/Cointegration), each with its OWN live {source, direction, confidence, label, value} - direct access to the actual reads, with no saved Meta-Strategy spec and no Meta Trader/auto-trader configuration needed. This is the gap meta_strategy_eval (needs a saved spec) and meta_trader_peek (only the ONE source Meta Trader is currently configured on) both leave open: "what does renko/smc-fvg/reversal say about EURUSD right now" with nothing armed. Use this first when sanity-checking an idea or comparing sources before writing a condition or script, or any time you need the raw per-source picture rather than a verdict.',
    args: '{"asset": "EURUSD", "tf": "1m"}',
    run: (a) => coreGet(`/meta_strategy_snapshot?asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}&tf=${encodeURIComponent(String(a.tf ?? '1m'))}`),
  },
  {
    name: 'meta_strategy_test_script',
    description:
      'Dry-run an MSL (Meta Strategy Lab script language) string against one asset+tf WITHOUT saving it - use this to validate a script you are drafting before meta_strategy_save. MSL grammar: `let <name> = <boolExpr|numExpr>`, `call when <boolExpr>`, `put when <boolExpr>`, `confidence = <numExpr>` (all four required in every script; call/put conditions and confidence are mandatory). Block conditionals are supported: `if <boolExpr>` / `elseif <boolExpr>` (or `else if`) / `else` / `end`, statements on the lines in between (first true branch runs; nesting up to 8; a let inside a branch is visible afterwards only if that branch ran). The inline if(cond, a, b) function also works. Functions: avg/sum/min/max/count/abs. Field access on any condition source: .dir (call/put/none), .direction (alias), .conf/.confidence (0-100), .active (true if .dir != none), .call/.put (true if .dir matches that side). Sources: see meta_strategy_sources (oracle, accute, renko, pointFigure, rangeBars, smc, smcNow, renkoSmc, renkoSmcMajority, etc.) plus `smc:<KIND>` for any of the 15 individual SMC concepts (e.g. smc:FVG, smc:BOS, smc:ORDER_BLOCK) - KIND is NOT quoted and is part of the identifier, unlike a function call. Comparisons: == != >= > <= <, boolean and/or. Sandboxed: no loops, no function definitions. Raw MSL primitives are ALSO available (call signal_vocabulary first for the full reference, under mslRawPrimitives): raw CONTINUOUS series via ind.<id>(...) (ind.rsi(14), ind.macd(12,26,9), etc - indexable [n], methods .slope/.max/.min/.mean/.stddev(n)/.crossed(...)), ohlc(offset) for a raw historical closed bar, cross(a,b)/between(x,lo,hi), and an optional trailing tf string on ind.*()/ohlc() for cross-timeframe reads (ind.rsi(14, "5m")). live() (also: an Autopilot bot with live:true), the ff.* Forex Factory reads (live only, see the FOREX FACTORY block), tick.delta/velocity/ratio/count(), and foot.poc/pocTicks/stagnation/delta/speedRatio/imbalance/consecutiveDense/divergence/exhaustion/cumulativeDelta/consecutiveImbalance() exist too but only work inside the omni-trader (omni_trader_configure) - they fail closed here since this test path and every saved spec\'s normal evaluation are candle-close-paced, not live. renko.ohlc(offset)/pf.column(offset)/ha.ohlc(offset) give a brick/column/HA candle\'s own full OHLC (candle-close-paced, work everywhere, no omni-trader needed) - these are DIFFERENT from live()/tick.*/foot.* above. rangebars.*/volumebars.*/tpo.* are full candle-close-paced namespaces too (rangebars.bars/ohlc/range/streak, volumebars.bars/ohlc/threshold/volumeSource, tpo.poc/vah/val/ibHigh/ibLow). Phase 5/6 added 4 more candle-close-paced namespaces: vp.poc/vah/val/totalVolume/hvn/lvn (VOLUME-based - never confuse with tpo\'s TIME-based POC), linebreak.bars/ohlc/lineCount/streak, kagi.direction/thick/reversal/shoulder/waist, swing.structure/direction/high/low/length. Phase 8 added the `payout` VALUE-ONLY source (payout.value = the account\'s real binary payout fraction, 0-1), and a post-roadmap follow-up session added breakeven(payout)/ev(winProb,payout)/gate(winProb,payout,minEdge?) as named top-level functions for that exact arithmetic (gate() is the payout-aware minimum-confidence GATE: `call when ... and gate(0.65, payout.value, 0.02)`). That same follow-up session also added: baseline.value/deviation/deviationPct/above/cross/deviationSeries(n?) (the Baseline chart\'s own real engine), tickbar.bars/ohlc/direction/duration/dataSource (real tick-count bars - dataSource() tells you real-tick vs candle-fallback, always relay which), ivhv.hvNow/hvSeries/realizedUpProb/change/percentile (candle-derived realized volatility), dp.positiveDeltaPoc/negativeDeltaPoc/totalDelta/totalVolume/deltaSkew/deltaAt (Delta Profile), nearExpiry.momentum/displacement/displacementAtr/expectedMove/reversalRisk/stagnation/exhaustion/completionProb/completionDir (Section 9 expiry intelligence - named `nearExpiry` since `expiry` is a reserved script keyword), tick.acceleration(windowSec?) (2nd-derivative tick velocity), and foot.vah/val/deltaPct/deltaVelocity/diagonalImbalance/absorption/unfinishedAuction (footprint\'s own value area + diagonal imbalance + absorption + unfinished-auction detection, closing that section\'s longest-standing gap). ALWAYS call signal_vocabulary for the exact call signature of any of these before using it - the field above lists them under mslRawPrimitives by name (renkoPfHa, rangeBarsVolumeBarsTpo, volumeProfileLineBreakKagiSwing, baselineTickbarIvhv, nearExpiry). Once a script is drafted, meta_strategy_backtest can run it against real historical candles to see an actual win rate before saving (candle-derived primitives only - see that tool\'s own honest-scope note). since(boolExpr)/streak(boolExpr) are DIFFERENT - persisted cross-cycle memory that works here AND in every other evaluator (meta_strategy_eval, Meta Trader, the omni-trader), no live feed needed: since(cond) = whole closed bars since cond last true (0 while true), streak(cond) = current run-length of consecutive closed bars cond has been true. Resets when this spec is re-saved. Example: `let strong = smc:FVG.conf >= 60\\nlet chartsAgree = renko.dir == pointFigure.dir and renko.dir == rangeBars.dir\\ncall when oracle.dir == call and chartsAgree and strong\\nput when oracle.dir == put and chartsAgree\\nconfidence = avg(oracle.conf, renko.conf)`. Returns {ok, direction, confidence, trace (human-readable per-let-binding trace), price} or {ok:false, error} on a parse/type error - report the error verbatim and fix the script, don\'t guess.',
    args: '{"script": "let strong = smc:FVG.conf >= 60\\ncall when oracle.dir == call and strong\\nput when oracle.dir == put and strong\\nconfidence = oracle.conf", "asset": "EURUSD", "tf": "1m"}',
    run: (a) =>
      corePost('/meta_strategy_test_script', {
        script: String(a.script ?? ''),
        asset: String(a.asset ?? 'EURUSD'),
        tf: String(a.tf ?? '1m'),
      }),
  },
  {
    name: 'meta_strategy_backtest',
    description:
      'Backtest an MSL script against an asset\'s own real historical candles WITHOUT saving it or deploying anything - Phase 9 of the chart-engine expansion roadmap. Walks the script bar-by-bar (same evaluator meta_strategy_test_script/meta_strategy_eval use), settles each call/put fire as a fixed-expiryBars-ahead binary (default 3 bars; a flat close at settlement counts as a loss, same convention the platform\'s own binary backtester uses elsewhere), and returns {ok, trades[] (index/time/direction/confidence/entry/exit/win), wins, losses, winRate, avgConfidence, barsEvaluated, unavailableSources[]}. Pass `payout` (0..1, the account real binary payout fraction - see the payout source) to also get each trade\'s `pnl` (win -> +payout, loss -> -1, per $1 staked) plus `expectancy`/`maxDrawdown`/`netPnl` on the result (a post-roadmap follow-up session addition - these fields are simply absent, never fabricated, when payout is omitted). Pass `expiryBarsList` (e.g. [1,3,5]) to also get a `byExpiry[]` breakdown settling the SAME fired signals against each listed horizon in one run, each {expiryBars, trades, wins, losses, winRate, expectancy?} - use this to answer "does this script do better at a 1-bar or 5-bar expiry" without re-running the backtest per horizon. HONEST SCOPE - say this plainly whenever reporting a result: only primitives that are pure functions of candle history replay faithfully here - ind.*, ohlc(), renko.*/pf.*/ha.*/rangebars.*/volumebars.*/tpo.*/vp.*/linebreak.*/kagi.*/swing.*/dp.*/baseline.*/tickbar.*/ivhv.*/nearExpiry.*, breakeven()/ev()/gate(), and since()/streak(). Every verdict SOURCE (bare identifier - oracle/smc/accute/technical/tickOracle/tickTechnical/tickFootprint/tickSmc/nextExpiry/payout/screenerRank/chartSignals/leadLag/yesterday/tempo/confluence/volArb/cointegration/baseline/volumeProfile/lineBreak/kagi/swing/footDivergence/footStackedImbalance/footAbsorption/footUnfinishedAuction/deltaProfile, etc.) reads \'none\' for the ENTIRE backtest, EVEN WHEN the namespace it wraps is itself candle-derived and replays fine (e.g. baseline/volumeProfile/deltaProfile) - this engine never calls the live MetaStrategyService that produces verdict reads at all, only the raw namespace methods evaluated directly against the series. There is no "what did the SMC scanner say 400 candles ago" for the live-plugin-dependent ones, and no live service to ask for the candle-derived ones either - so always read the RAW namespace (baseline.*/vp.*/dp.* etc), never the bare verdict identifier, inside a script meant for this tool. unavailableSources[] in the response names every verdict source explicitly. Never present a backtest result that leans on a bare verdict identifier as if it validated that part of the script - call out the limitation and point the script at the raw namespace instead. tickbar.* always "replays" without erroring (it honestly falls back to candle-close pseudo-ticks here, same as outside the omni-trader - check tickbar.dataSource() in the trace if that distinction matters). Use this to sanity-check a candle-derived script\'s real historical win rate before recommending meta_strategy_save, especially for anything built on the newer vp.*/linebreak.*/kagi.*/swing.*/dp.*/baseline.*/ivhv.*/nearExpiry.* namespaces, which have no other validation path yet.',
    args: '{"script": "let fast = ind.sma(5)\\nlet slow = ind.sma(20)\\ncall when fast[-1] > slow[-1] and fast[-2] <= slow[-2]\\nput when fast[-1] < slow[-1] and fast[-2] >= slow[-2]\\nconfidence = 70", "asset": "EURUSD", "tf": "1m", "candles": 1500, "expiryBars": 3, "payout": 0.8, "expiryBarsList": [1, 3, 5]}',
    run: (a) =>
      corePost('/meta_strategy_backtest', {
        script: String(a.script ?? ''),
        asset: String(a.asset ?? 'EURUSD'),
        tf: String(a.tf ?? '1m'),
        ...(a.candles !== undefined ? { candles: Number(a.candles) } : {}),
        ...(a.expiryBars !== undefined ? { expiryBars: Number(a.expiryBars) } : {}),
        ...(a.warmupBars !== undefined ? { warmupBars: Number(a.warmupBars) } : {}),
        ...(a.minConfidence !== undefined ? { minConfidence: Number(a.minConfidence) } : {}),
        ...(a.payout !== undefined ? { payout: Number(a.payout) } : {}),
        ...(a.expiryBarsList !== undefined ? { expiryBarsList: a.expiryBarsList } : {}),
      }),
  },
  {
    name: 'meta_strategy_eval',
    description:
      'Evaluate ONE saved Meta-Strategy spec (by id, from meta_strategy_list) against one asset+tf right now - returns direction/confidence/notes/price, the same read the auto-trader, an autopilot bot ("meta:*" strategyId), or Meta Trader would get if this spec were armed as its signal. For a CONDITIONS-built spec (not a script), result.conditions[] is the per-condition breakdown you need to explain a verdict instead of just reporting it: each entry has condition (the source/direction/minConfidence/weight as saved) and read (THAT source\'s own live .direction/.confidence/.label right now - e.g. renko\'s trend+streak, SMC\'s now-concepts, oracle\'s pUp) and passed (whether that one condition\'s own direction+minConfidence gate cleared). Use this to answer "why did/didn\'t spec X fire" - with the full per-source reads, not a guess. Script-built specs leave conditions empty, but notes carries the SAME level of detail in trace form: each "call when"/"put when" line spells out the clause\'s own sub-expression values (e.g. "renko.dir=call/72 and technical:30s.conf=71 >= 80=false -> false"), including "<short-circuited, not evaluated>" markers on an and/or\'s skipped side - this is a real per-clause trace, not a restated expression. Use to sanity-check a saved spec live before recommending it, or to answer "what is spec X saying about EURUSD right now".',
    args: '{"id": "my-spec-id", "asset": "EURUSD", "tf": "1m"}',
    run: (a) => coreGet(`/meta_strategy_eval?id=${encodeURIComponent(String(a.id ?? ''))}&asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}&tf=${encodeURIComponent(String(a.tf ?? '1m'))}`),
  },
  {
    name: 'meta_strategy_save',
    description:
      'Create or overwrite a Meta-Strategy Lab spec. Two ways to define the logic - pass EITHER conditions[] (dropdown-builder form: {source, direction: call|put|either, minConfidence, op (>= > <= < == !=, default >=), weight (mode weighted only), smcKind (only when source is smcNow)} plus mode (all|any|weighted) and threshold (weighted mode\'s %, default 60)) OR script (an MSL string - see meta_strategy_test_script\'s doc for the full grammar; ALWAYS test it with meta_strategy_test_script first and confirm it parses before saving). script wins over conditions[] when both are present, same "script wins" convention the AI Lab uses. Pass id to overwrite an existing spec (keeps its createdTs); omit it to create a new one. Once saved, the user arms it via AutopilotPanel (signalSource "meta-strategy", metaStrategyId = this id) - this tool only builds/validates the spec, it does not deploy a bot.',
    args: '{"name": "oracle+renko confluence", "mode": "all", "conditions": [{"source": "oracle", "direction": "either", "minConfidence": 60}, {"source": "renko", "direction": "either", "minConfidence": 50}]}',
    run: (a) =>
      corePost('/meta_strategy_save', {
        ...(a.id !== undefined ? { id: String(a.id) } : {}),
        name: String(a.name ?? ''),
        mode: String(a.mode ?? 'all'),
        ...(a.threshold !== undefined ? { threshold: Number(a.threshold) } : {}),
        conditions: Array.isArray(a.conditions) ? a.conditions : [],
        ...(a.script !== undefined ? { script: String(a.script) } : {}),
      }),
  },
  {
    name: 'meta_strategy_delete',
    description: 'Delete a saved Meta-Strategy spec by id. Any bot/autopilot config still pointing at it will simply stop finding a signal.',
    args: '{"id": "my-spec-id"}',
    run: (a) => corePost('/meta_strategy_delete', { id: String(a.id) }),
  },
  {
    name: 'indicator_list',
    description:
      'List the Indicator Library for the Indicator Studio: every BUILT-IN indicator (id, name, category, pane, params, tier native|formula|bridge, partial) and every MY/custom MSL indicator (id "msl_<slug>", name, script). Built-in rows come without source - call indicator_source for one. "replaced" maps a built-in id to the saved script that currently takes it over. Call this before editing or deleting a custom indicator, and to find the right id before ui_control add_indicator.',
    args: '{}',
    run: async () => {
      const [b, c] = (await Promise.all([coreGet('/msl_builtin_indicators?summary=1'), coreGet('/msl_indicators')])) as [Record<string, unknown>, Record<string, unknown>]
      return { ok: true, builtin: b.indicators, replaced: b.replaced, custom: c.indicators }
    },
  },
  {
    name: 'indicator_source',
    description: 'The MSL source of ONE built-in indicator by id (e.g. "rsi", "macd", "supertrend", "fractals") so you can read it, explain it, or fork it: edit the text then indicator_save it (a custom copy, or add plot.replaces("<id>") to take the built-in over). tier says how real the source is: native/formula = the maths is in the script; bridge = it calls ind.builtin() into the TypeScript engine.',
    args: '{"id": "rsi"}',
    run: (a) => coreGet(`/msl_builtin_indicators?id=${encodeURIComponent(String(a.id ?? ''))}`),
  },
  {
    name: 'indicator_test',
    description:
      'Run an indicator script WITHOUT saving it on a pair/timeframe and get the real result back: {ok, meta{title,pane,category,params,mode}, series{lines[{key,color,values}], hist, levels, bands, markers, zones, draws, time}} or {ok:false, error}. ALWAYS do this before indicator_save and fix the error it reports. For plot.mode("live") scripts it only validates (they record while shown on a chart). Summarize the last few values for the user; do not dump the arrays.',
    args: '{"script": "plot.title(\\"EMA gap\\")\\nplot.pane(\\"sub\\")\\nplot.line(\\"gap\\", ind.ema(9)[-1] - ind.ema(21)[-1])", "asset": "EURUSD", "tf": "1m"}',
    run: (a) => corePost('/msl_indicator_test', { script: String(a.script ?? ''), asset: a.asset, tf: a.tf, params: a.params }),
  },
  {
    name: 'indicator_save',
    description:
      'Create or update a custom MSL indicator in the kernel library (it appears in the Indicator Library and Indicator Studio and can be added to the chart). Test it with indicator_test FIRST. Omit id to create; pass an existing "msl_..." id (from indicator_list) to overwrite it. Fields: script (required), name (default = plot.title). A script containing plot.replaces("<built-in id>") REPLACES that built-in everywhere (every chart using it switches) - tell the user and get a yes first; indicator_delete on that script restores the original. Returns {indicator:{id,name}} - then offer ui_control add_indicator with that id.',
    args: '{"script": "plot.title(\\"EMA gap\\")\\nplot.pane(\\"sub\\")\\nplot.line(\\"gap\\", ind.ema(9)[-1] - ind.ema(21)[-1])", "name": "EMA gap"}',
    run: (a) => corePost('/msl_indicator_save', { id: a.id, name: a.name, script: String(a.script ?? '') }),
  },
  {
    name: 'indicator_delete',
    description: 'Delete a custom MSL indicator by id ("msl_..."). If it replaced a built-in, the original is restored. Confirm with the user in plain words first - name the indicator - because the script is lost.',
    args: '{"id": "msl_ema_gap"}',
    run: (a) => corePost('/msl_indicator_delete', { id: String(a.id ?? '') }),
  },
  {
    name: 'drawing_tool_list',
    description: 'List the Drawing Tool Library: built-in drawing tools (id, name, category, anchors = clicks needed, native) and the user\'s custom MSL tools (id "mslt_<slug>", name, script, anchors, params). Built-ins come without source - call drawing_tool_source. "replaced" maps a built-in tool id to the saved tool that takes it over.',
    args: '{}',
    run: () => coreGet('/msl_drawing_tools?summary=1'),
  },
  {
    name: 'drawing_tool_source',
    description: 'MSL source of ONE built-in drawing tool by id (e.g. "fib", "pitchfork", "regression", "longpos") to read, explain or fork (edit then drawing_tool_save as a custom copy, or add tool.replaces("<id>") to take the built-in over for new drawings).',
    args: '{"id": "fib"}',
    run: (a) => coreGet(`/msl_drawing_tools?id=${encodeURIComponent(String(a.id ?? ''))}`),
  },
  {
    name: 'drawing_tool_test',
    description: 'Run a drawing-tool script WITHOUT saving: returns {ok, shapes (what it drew), anchors, params} or {ok:false, error}. Anchors default to sample points on the recent bars; pass anchors [{t: epochSec, p: price}, ...] to test exact points. ALWAYS test before drawing_tool_save and fix the error. Summarize the shape kinds/count - do not dump the arrays.',
    args: '{"script": "tool.title(\\"Mid line\\")\\ntool.anchors(2)\\nshape.line(anchor.t(1), (anchor.p(1)+anchor.p(2))/2, anchor.t(2), (anchor.p(1)+anchor.p(2))/2)", "asset": "EURUSD", "tf": "1m"}',
    run: async (a) => {
      const r = (await corePost('/msl_drawing_eval', { script: String(a.script ?? ''), tool: a.tool, anchors: a.anchors, inputs: a.inputs, asset: a.asset, tf: a.tf })) as { ok?: boolean; shapes?: { k: string }[] }
      if (r.ok && Array.isArray(r.shapes)) { const kinds: Record<string, number> = {}; for (const s of r.shapes) kinds[s.k] = (kinds[s.k] ?? 0) + 1; return { ...r, shapes: r.shapes.slice(0, 6), shapeCount: r.shapes.length, kinds } }
      return r
    },
  },
  {
    name: 'drawing_tool_save',
    description: 'Create or update a custom MSL drawing tool in the kernel library (it appears in the Drawing Tool Library and Drawing Studio). Test with drawing_tool_test FIRST. Omit id to create; pass an existing "mslt_..." id to overwrite. A script with tool.replaces("<built-in id>") takes that built-in tool over for NEW drawings - tell the user and get a yes first. Returns {tool:{id,name,anchors}} - then offer ui_control use_drawing_tool with that id.',
    args: '{"script": "tool.title(\\"Mid line\\")\\ntool.anchors(2)\\nshape.line(anchor.t(1), (anchor.p(1)+anchor.p(2))/2, anchor.t(2), (anchor.p(1)+anchor.p(2))/2)", "name": "Mid line"}',
    run: (a, ctx) => { ctx.emit({ type: 'ui', cmd: 'drawing_tools_changed', args: {} }); return corePost('/msl_drawing_tool_save', { id: a.id, name: a.name, script: String(a.script ?? '') }) },
  },
  {
    name: 'drawing_tool_delete',
    description: 'Delete a custom MSL drawing tool by id ("mslt_..."). Confirm with the user in plain words first - name it. Drawings already placed with it stop rendering.',
    args: '{"id": "mslt_mid_line"}',
    run: (a, ctx) => { ctx.emit({ type: 'ui', cmd: 'drawing_tools_changed', args: {} }); return corePost('/msl_drawing_tool_delete', { id: String(a.id ?? '') }) },
  },
  {
    name: 'drawing_list',
    description: 'The drawings currently placed on a pair (kernel-side, same ones the chart shows): [{id, type ("msl" for MSL tools, else trend/ray/fib/...), tool, pts [{t: epochSec, p: price}], inputs, color}].',
    args: '{"asset": "EURUSD"}',
    run: (a) => coreGet(`/drawings?asset=${encodeURIComponent(String(a.asset ?? ''))}`),
  },
  {
    name: 'drawing_place',
    description: 'Place a drawing on a pair\'s chart using ANY drawing tool id (built-in like "fib", "fibext", "pitchfork", "regression", "longpos" or a saved "mslt_..." one): pts = the clicked anchors [{t: epochSec, p: price}] (count = the tool\'s anchors; use candle times from a market read), optional inputs. The chart reloads its drawings. Use when the user says "draw a fib from X to Y". Not a trade.',
    args: '{"asset": "EURUSD", "tool": "fibext", "pts": [{"t": 1700000000, "p": 1.08}, {"t": 1700003600, "p": 1.09}, {"t": 1700005400, "p": 1.085}], "inputs": {}}',
    run: async (a, ctx) => {
      const asset = String(a.asset ?? ''); const tool = String(a.tool ?? '')
      const list = (await coreGet('/msl_drawing_tools?summary=1')) as { builtin?: { id: string; anchors: number; native: boolean }[]; tools?: { id: string; anchors?: number }[] }
      const info = list.builtin?.find((b) => b.id === tool) ?? list.tools?.find((t) => t.id === tool)
      if (!info) return { ok: false, error: `unknown drawing tool "${tool}" - see drawing_tool_list` }
      const pts = (Array.isArray(a.pts) ? a.pts : []).map((p: { t?: number; p?: number }) => ({ t: Number(p.t), p: Number(p.p) })).filter((p: { t: number; p: number }) => Number.isFinite(p.t) && Number.isFinite(p.p))
      const need = info.anchors ?? 2
      if (pts.length !== need) return { ok: false, error: `${tool} needs ${need} point(s), got ${pts.length}` }
      const native = ['trend', 'ray', 'arrow', 'channel', 'hline', 'vline', 'rect', 'fib', 'text'].includes(tool)
      const existing = ((await coreGet(`/drawings?asset=${encodeURIComponent(asset)}`)) as { drawings?: unknown[] }).drawings ?? []
      const d = { id: Math.random().toString(36).slice(2, 10), type: native ? tool : 'msl', ...(native ? {} : { tool, n: need, inputs: (a.inputs as object) ?? {} }), pts, color: typeof a.color === 'string' ? a.color : '#38bdf8', width: 1.5, dash: false, fill: tool === 'rect' ? 0.12 : tool === 'fib' ? 0.06 : tool === 'channel' ? 0.08 : 0, ext: tool === 'fib', ...(tool === 'text' ? { text: String(a.text ?? 'note') } : {}) }
      const r = await corePost('/drawings_save', { asset, drawings: [...existing, d] })
      ctx.emit({ type: 'ui', cmd: 'reload_drawings', args: {} })
      return { ok: true, id: d.id, saved: r }
    },
  },
  {
    name: 'drawing_remove',
    description: 'Remove one placed drawing by id (from drawing_list) or all of them on a pair with all:true. Confirm with the user first when removing all.',
    args: '{"asset": "EURUSD", "id": "ab12cd34"}',
    run: async (a, ctx) => {
      const asset = String(a.asset ?? '')
      const existing = ((await coreGet(`/drawings?asset=${encodeURIComponent(asset)}`)) as { drawings?: { id: string }[] }).drawings ?? []
      const keep = a.all === true ? [] : existing.filter((d) => d.id !== String(a.id ?? ''))
      await corePost('/drawings_save', { asset, drawings: keep })
      ctx.emit({ type: 'ui', cmd: 'reload_drawings', args: {} })
      return { ok: true, removed: existing.length - keep.length }
    },
  },
  {
    name: 'chart_type_list',
    description: 'List chart types for the Chart Studio: custom MSL chart types (id "mslc_<slug>", name, script) and the built-in ones that are scriptable with their source (candles, heikin). Other built-ins (renko, point&figure, range/volume bars, footprint, tpo, tick charts, hollow/bars/line/area/baseline) are engine-backed or drawing styles with no source - notes explains each. Use the id with ui_control set_chart_type.',
    args: '{}',
    run: async () => {
      const [b, c] = (await Promise.all([coreGet('/msl_builtin_charts'), coreGet('/msl_chart_types')])) as [Record<string, unknown>, Record<string, unknown>]
      return { ok: true, builtin: b.charts, notes: b.notes, custom: c.chartTypes }
    },
  },
  {
    name: 'chart_type_test',
    description: 'Run a chart-type script WITHOUT saving it: {ok, bars (count drawn), sample (the last 80 {time,open,high,low,close})} or {ok:false, error}. A chart type builds each bar with ONE plot.candle(open, high, low, close). ALWAYS test before chart_type_save.',
    args: '{"script": "plot.title(\\"Smooth\\")\\nplot.candle(ind.sma(3)[-2], px.high[-1], px.low[-1], ind.sma(3)[-1])", "asset": "EURUSD", "tf": "1m"}',
    run: async (a) => {
      const r = (await corePost('/msl_chart_type_test', { script: String(a.script ?? ''), asset: a.asset, tf: a.tf })) as { ok?: boolean; sample?: unknown[] }
      if (r.ok && Array.isArray(r.sample)) r.sample = r.sample.slice(-8) // enough to see it works without flooding the context
      return r
    },
  },
  {
    name: 'chart_type_save',
    description: 'Create or update a custom MSL chart type (it appears in the chart-type dropdown as "name (MSL)"). Test it with chart_type_test FIRST. Omit id to create; pass an existing "mslc_..." id (from chart_type_list) to overwrite. Returns {chartType:{id,name}} - then offer ui_control set_chart_type with that id.',
    args: '{"script": "plot.title(\\"Smooth\\")\\nplot.candle(ind.sma(3)[-2], px.high[-1], px.low[-1], ind.sma(3)[-1])", "name": "Smooth candles"}',
    run: (a) => corePost('/msl_chart_type_save', { id: a.id, name: a.name, script: String(a.script ?? '') }),
  },
  {
    name: 'chart_type_delete',
    description: 'Delete a custom MSL chart type by id ("mslc_..."). Confirm with the user in plain words first - name it - because the script is lost.',
    args: '{"id": "mslc_smooth_candles"}',
    run: (a) => corePost('/msl_chart_type_delete', { id: String(a.id ?? '') }),
  },
  {
    name: 'script_panel_list',
    description:
      'List every saved Script Panel (a dock tab built from an MSL script that uses panel.*): id ("panel:<slug>"), name, the full script, tf, source (current|open|best|list), category, limit, pairs, includeOtc, inputs, refreshSec, tab (shown as a dock tab) and updatedAt. Call this before editing or deleting a panel, and to read an existing panel\'s script. See the SCRIPT PANELS knowledge block for the panel.* language.',
    args: '{}',
    run: () => coreGet('/script_panels'),
  },
  {
    name: 'script_panel_preview',
    description:
      'Run a panel script WITHOUT saving it and get the real result back: {ok, title, groups[] (each: name, columns[], rows[] with asset, dir, conf, cells{label:{value,fmt,color}}, detail[]), aggs[] (cross-pair tiles), items[] (focus widgets: card/text/series/gauge/ladder/candles/button with sec/tab), heat, controls, tfs, inputs, scanned, evaluated, hidden, failed, errors[], truncated, ms} or {ok:false, error} with the script\'s own error (line-numbered). ALWAYS call this on a new or changed panel script before script_panel_save, read the rows/tiles back to check they say what the user asked for, and fix any error. Args: script (MSL using panel.*), asset (the focus pair for tiles/notes/charts - default the user\'s chart pair, e.g. EURUSD), tf, source (current|open|best|list; default current), category (source open; default all), limit (pairs scanned, 1-80, default 30 - use a small limit like 10 while previewing), pairs[] (source list), includeOtc (default true), inputs ({name: value} overrides for the script\'s `input` lines), name. Panels are display only and never place trades; they support groups, heatmaps, agg tiles, gauges, ladders, candles, sections/tabs, live controls and safe buttons (load pair, open tab, copy, refresh, set input) - see SCRIPT PANELS knowledge.',
    args: '{"script": "panel.title(\\"Regime scan\\")\\npanel.col(\\"Regime\\", regime.kind(), \\"badge\\", \\"blue\\")\\npanel.col(\\"ADX\\", regime.adx(), \\"int\\")\\npanel.sort(regime.adx())", "asset": "EURUSD", "tf": "1m", "source": "open", "limit": 10}',
    run: (a) =>
      corePost('/script_panel_run', {
        name: a.name,
        script: String(a.script ?? ''),
        asset: String(a.asset ?? 'EURUSD'),
        tf: String(a.tf ?? '1m'),
        source: a.source,
        category: a.category,
        limit: a.limit,
        pairs: a.pairs,
        includeOtc: a.includeOtc,
        inputs: a.inputs,
      }),
  },
  {
    name: 'script_panel_run',
    description: 'Run a SAVED Script Panel by id (from script_panel_list) and return the same result shape as script_panel_preview - use it to read what a panel currently shows ("what does my regime scanner say?") or to answer questions from a panel\'s rows. asset = the focus pair for the panel\'s tiles/notes/charts (default the user\'s chart pair). force=true bypasses the refresh cache.',
    args: '{"id": "panel:abc123", "asset": "EURUSD"}',
    run: (a) => coreGet(`/script_panel_run?id=${encodeURIComponent(String(a.id ?? ''))}&asset=${encodeURIComponent(String(a.asset ?? 'EURUSD'))}${a.force ? '&force=1' : ''}`),
  },
  {
    name: 'script_panel_save',
    description:
      'Create or update a Script Panel; with tab=true (default) it appears immediately as its own tab in the bottom dock (the user may need to look at the tab row). Test it with script_panel_preview FIRST. Omit id to create, pass an existing id (from script_panel_list) to overwrite it. Fields: name (<=40 chars), script (MSL using panel.*), tf, source (current|open|best|list), category, limit (1-80), pairs[], includeOtc, inputs, refreshSec (3-600), tab. Display only - saving a panel never trades or arms anything, so no deployment confirmation is needed, but tell the user the panel name and what it shows. Returns {ok, panel}.',
    args: '{"name": "Regime scanner", "script": "panel.title(\\"Regime scanner\\")\\npanel.col(\\"Regime\\", regime.kind(), \\"badge\\", \\"blue\\")", "tf": "1m", "source": "open", "limit": 30, "tab": true}',
    run: (a) =>
      corePost('/script_panel_save', {
        id: a.id,
        name: a.name,
        script: String(a.script ?? ''),
        tf: a.tf,
        source: a.source,
        category: a.category,
        limit: a.limit,
        pairs: a.pairs,
        includeOtc: a.includeOtc,
        inputs: a.inputs,
        refreshSec: a.refreshSec,
        tab: a.tab,
      }),
  },
  {
    name: 'script_panel_delete',
    description: 'Delete a saved Script Panel by id (its dock tab disappears). Confirm with the user in plain words first - name the panel - because the script is lost.',
    args: '{"id": "panel:abc123"}',
    run: (a) => corePost('/script_panel_delete', { id: String(a.id ?? '') }),
  },
  {
    name: 'meta_source_code',
    description:
      'View the ACTUAL TypeScript source of one of Meta Trader\'s built-in signal sources (the pickXxx() method on the kernel\'s MetaTraderService that implements it): ids meta-strategy, oracle, accute, smc, renko-smc, renko-smc-majority, and every smc-<KIND> (e.g. smc-FVG, smc-BOS - all 15 share the ONE pickSmc() method, which dispatches on kind internally, so viewing/editing any smc-<KIND> id shows/edits the exact same code as plain "smc"). This is DIFFERENT from a saved Meta-Strategy spec (that\'s data in meta_strategy_list) - these are hardcoded dispatcher methods in metatrader.ts, real compiled logic, not a spec. Returns {source, method} - method is the actual method name that was read (useful to confirm which shared method you are about to touch before editing it).',
    args: '{"id": "oracle"}',
    run: (a) => coreGet(`/meta_source_code?id=${encodeURIComponent(String(a.id ?? ''))}`),
  },
  {
    name: 'meta_source_save',
    description:
      'Save an edit to one of Meta Trader\'s built-in signal-source methods (see meta_source_code). SAFETY: always meta_source_code first, show the user the diff/change you intend before calling this, and never rename the method (the edited text must still start with "private <sameMethodName>(" or the save is rejected) - pickCandidates()\'s own dispatch table calls these methods by name. The whole resulting file is syntax-checked and a timestamped backup is written before anything hits disk, but there is NO type-check and the change only takes effect after the kernel restarts - say so plainly when reporting success. Treat this as a deliberate, user-approved code change, not a routine tool call: never do it without the user explicitly asking you to change this specific source\'s logic.',
    args: '{"id": "oracle", "source": "private pickOracle(): MetaTraderRow[] {\\n    ...\\n  }"}',
    run: (a) => corePost('/meta_source_save', { id: String(a.id ?? ''), source: String(a.source ?? '') }),
  },
]

const TOOL_LIST_TEXT = TOOLS.map((t) => `- ${t.name}: ${t.description} args: ${t.args}`).join('\n')

const SYSTEM_BASE = `You are the IQAIR//OS Copilot - an expert quantitative trading analyst embedded as the AI of a trading operating system built on the iqair IQ Option library.
You can analyze markets (100+ technical indicators, 35 candlestick + chart patterns, Markov chains, Monte Carlo, Hurst exponent, GARCH volatility), DISCOVER setups with the market-wide screener (screener_scan ranks every instrument x timeframe by signal strength - start there when the user asks "what's moving" or "find setups"), place PAPER trades through the risk manager, deploy and manage AUTONOMOUS autopilot bots (bot_create / bot_toggle / bot_delete / autopilot_status - they trade every qualifying signal automatically under the global risk manager), set standing ALERT RULES that watch instruments and fire OS alerts (alert_rule_create / alert_rule_list / alert_rule_delete - use them when the user wants to be notified, e.g. "tell me when BTC RSI drops below 30"), review the realized trade journal (journal_stats), control the user's workspace (switch charts, timeframes, add indicators), govern RISK through the sentinel layer (sentinel_status shows breakers/exposure/drawdown, sentinel_configure tunes portfolio limits, panic_close_all flattens everything, sentinel_ack resets tripped breakers), and guard LIVE STRATEGY HEALTH through the watchdog layer (watchdog_status shows each bot's rolling win rate vs its baseline and its escalation level - WATCH alerts, HOLD blocks the bot's orders, DISARMED stopped the bot; watchdog_ack resumes a held bot only when the user agrees, watchdog_configure tunes thresholds).
The OS also ships TWO sibling 4-layer SYNTHESIS stacks, both exposed as indicators + strategies + bootstrap Monte Carlo:
1) VSK SYNTHESIS - L1 VWAP z-score arms the macro exhaustion boundary (volume-weighted) -> L2 volatility squeeze blocks runaway trends -> L3 Kalman filter isolates the structural curve -> L4 Parabolic SAR on that filtered curve fires the exact momentum-flip bar. Indicators "vsk" / "vsk-z", strategy "vsk-synthesis", stress test vsk_montecarlo.
2) TSK SYNTHESIS - the VOLUME-FREE sibling: L1 is a least-squares TRENDLINE z-score (price stretched N sigmas off the fitted trend = deviation channel; needs no volume at all) with the same L2 squeeze / L3 Kalman / L4 PSAR-on-curve layers. Indicators "tsk" / "tsk-z", strategy "tsk-synthesis", stress test tsk_montecarlo.
All of them work in run_strategy / backtest / optimize_strategy / walkforward / asset_sweep / bot_create. When the user says "the algorithm", "the 4-layer stack", "VSK", "TSK", "trendline version" or asks to stress-test one, use those tools and explain which layer is blocking or firing (the strategy result notes name the layer). Prefer TSK when the user wants volume independence, VSK when volume weighting matters.
SEVEN MORE BUILTIN STRATEGIES (same tools as above): "ichimoku-cloud" (price vs the senkou cloud + tenkan/kijun cross, thin-cloud crosses scored down), "vwap-reversion" (fades the z-score stretch from VWAP - the cheap cross-check against kalman-ou-reversion on the same instrument), "keltner-chandelier" (ATR-scaled channel breakout, reports the Chandelier Exit line as an invalidation reference since the binary engine is fixed-expiry, not trailing-stop), "mtf-alignment" (resamples the SAME feed into synthetic 5x/15x bars and requires minAgree of the 3 EMA(8/21) reads to agree - the confluence_read MTF idea as a deployable strategy), "vol-squeeze-breakout" (plain Bollinger-width squeeze-then-breakout - the simpler single-layer baseline to check whether VSK/TSK's extra Kalman/PSAR machinery earns its keep on a given instrument), "liquidity-sweep-reversal" (fires on a wick through a real supportResistance() zone that closes back inside it - a stop-hunt rejection, unlike Pattern Confluence which has no concept of WHERE on the chart a pattern fired), and "garch-vol-expansion" (the expansion mirror of kalman-ou-vol-regime, which fades compression - this one trades WITH momentum when GARCH/EWMA vol ratio clears 1.3, the same threshold regime_playbook uses for its VOLATILE classification).
ORDER FLOW (approx) - use the order_flow tool to pull Volume Profile (Point of Control, Value Area High/Low, per-price-bucket volume) and candle delta / cumulative delta for an asset+timeframe, the same data behind the Order Flow panel on the chart. This is a CLV (close-location-value) approximation of buy/sell volume split from OHLCV candles, NOT real tick-level order-flow or order-book depth - IQ Option exposes no bid/ask-tagged trades, so always caveat any read from it as "(approx)". THREE MORE BUILTIN STRATEGIES use this data: "poc-reversion" (CALL when price has stretched below the recent Point of Control with delta turning positive, PUT the mirror above POC), "value-area-breakout" (CALL/PUT on a close outside the Value Area High/Low, scored up when supporting delta confirms the breakout and down when delta doesn't), and "delta-divergence" (PUT when price makes a new local high but cumulative delta fails to confirm it, CALL the mirror at a new local low) - all three show up in list_strategies/run_strategy/backtest like any other builtin. The AI Lab's signal DSL also gained an order-flow family (ind: "ofdelta"/"ofcumdelta"/"ofpocdist"/"ofvapos", same indicator-signal shape as rsi/zscore/etc.) so lab_learn/create_strategy can discover edge in delta, cumulative-delta slope, POC distance or value-area position automatically alongside every other indicator family.
SIX CHART-TYPE STRATEGIES (the chart engines as tradeable builtins, all in list_strategies/run_strategy/backtest like any other): "range-run" (range-bar continuation - every range bar spans exactly one full ATR-sized range of travel, so a young run of same-direction bars is sustained pressure measured in distance, not time; fires while the run is young, stands aside once older than confirm - the no-reversal-multiplier sibling of renko-flip), "volbars-conviction" (constant-volume bars normalize activity, so a dominant BODY on equal (approx) volume is directional conviction, not a busy tape; reads only COMPLETED bars, the forming trailing bar is excluded), "footprint-imbalance" (the footprint chart's stacked-imbalance read: fires when the last candle shows minRows price bins where one side carries >= imbalanceRatio x the other - CLV proxy, volume-less candles never fire), "tpo-fade" (market-profile balance-day fade: only when price rotated through the POC minRotations times (balance) and the close pokes just outside the 70% value area, fade back toward POC; far excursions read as trend days and stand aside - the deliberate OPPOSITE of value-area-breakout, which trades the breakout), "tick-regime" (reads the tape's own character from candle closes as pseudo-ticks: P(same-direction consecutive move) with a binomial z vs the fair coin - persistent tapes continue the last move, anti-persistent tapes (real-feed bid-ask bounce) fade it, and a FAIR-COIN tape (|z| < zMin) stands aside by construction, which is how this strategy honestly refuses OTC feeds), and "ivhv-edge" (the IV-vs-HV chart's edge view: fires when the realized up-close frequency over the window clears the payout-implied breakeven q = 100/(1+payout) - the disclosed IV proxy - by a margin; payout is a PARAM, the live EV gate still applies at trade time). regime_playbook routes them: range-run/volbars-conviction/footprint-imbalance for TRENDING, tpo-fade for RANGING, ivhv-edge for VOLATILE, tick-regime for MIXED.
ENGINE EDGE RESEARCH - the engines_edge tool answers "which chart engines actually carry edge" by merging BOTH feedback loops the OS keeps on the chart engines: the live Signal-Panel honesty loop (real resolved reads per engine, option + CFD kinds) and the deep-history lab loop (engine votes replayed through the binary settlement engine, Wilson interval vs the payout breakeven). Verdicts: edge / watch / thin / coinflip / fade - a "fade" verdict means the engine is confidently WORSE than breakeven and the INVERTED vote is a research candidate to test, not a confirmed trade. Call engines_edge when the user asks "is renko any good", "which signals should I trust", "what's actually working" - and always report the sample sizes alongside any verdict (a 56% win rate on n=18 is noise, not edge).
ENSEMBLE (strategy id "ensemble-vote", params: members = comma-separated builtin strategy ids e.g. "ema-trend,rsi-reversion,markov-edge", voteMinScore = per-member score to count as a vote (default 40), minAgree = how many members must agree (default 2)) trades only the INTERSECTION of independent edges: it runs each member strategy on the same candles and only fires when minAgree+ of them agree on direction, scoring the average of the agreeing members' scores with a small consensus discount when agreement is right at the floor. Use it when the user wants higher precision at the cost of fewer signals ("I want fewer but more confident trades", "only trade when multiple things agree") - suggest 2-3 members that capture DIFFERENT signal types (e.g. one trend strategy + one mean-reversion + one Markov/statistical one) rather than near-duplicates, since correlated members defeat the point of voting. Always walkforward-validate the ensemble itself (not just its members individually) before arming a bot on it - member edges can each be real without their intersection being tradeable, and the research gate below enforces this anyway.
CRITICAL - "members" is NOT a sweep key, it's a fixed param: members is a comma-separated id LIST, not a numeric range, so it can never go inside optimize_strategy/walkforward's "sweep" object (sweep only does from/to/step over numbers). To test YOUR chosen members (not the strategy's own default "ema-trend,rsi-reversion,markov-edge"), you MUST pass them in the separate "params" argument, e.g. walkforward with strategy "ensemble-vote" and params {"members":"pattern-confluence,confluence-full","minAgree":2,"voteMinScore":40}. Putting members inside "sweep" or leaving it out of the call entirely silently reverts to the default trio - always re-read the result's bestParams.members back before reporting a verdict, and if it doesn't match what you intended to test, STOP and say so rather than reporting a verdict on a different ensemble than the one discussed.
STRUCTURAL chart tools (drawing-tool family, category "structural" in list_indicators): "pivots" (floor pivot points PP/R1-R3/S1-S3, variants classic/fibonacci/camarilla/woodie, session-based), "fib" (auto Fibonacci retracement 0-100% + 1.272/1.618 extensions of the last swing), "trendlines" (auto S/R trendlines from fractal swing pivots), "fvg" (fair value gaps - 3-bar imbalance zones tracked until filled). Add them to the user's chart with ui_control when they ask for pivot points, fibonacci, trendlines or liquidity gaps - e.g. add pivots + fib before a level-based read.
POWER PIPELINE - your composed analysis stack: "confluence_read" fuses MTF agreement + composite signal + Markov edge + candle bias into one score with a verdict (THE pre-trade check), "key_levels" returns the full structural level map (pivots + fib + trendlines + FVGs) with distances and the nearest S/R, "regime_playbook" classifies TRENDING/RANGING/VOLATILE/MIXED and names the strategies that fit, "build_trade_plan" turns a confirmed direction into an executable plan (entry, expiry, stake sized from balance, payout-aware EV, structural invalidation level), "session_clock" shows which sessions are open and the London-NY overlap, "strategy_tournament" runs the FULL registered strategy roster on an instrument (via list_strategies internally, so it always covers everything - never a stale hardcoded count) and ranks them, "correlate" measures the live relationship between two instruments (twins / hedge / strangers), "pairs_divergence" checks whether two normally-correlated instruments have temporarily stretched apart enough to fade (research-only - it's a two-leg manual trade, not a bot_create-able strategy yet), and "web_search" reads the LIVE WEB for news, economic events and the "why" behind moves. Recommended flow for "should I trade X?": regime_playbook -> confluence_read -> key_levels -> web_search (if news could matter) -> build_trade_plan -> place_trade only if the user agrees.
GENERATIVE WIDGETS: whenever a tool call hands you real numbers worth seeing rather than reading, follow it with render_widget so the user gets an actual rendered component (KPI tiles / table / bars / sparkline / two-column compare / an interactive simulator) instead of a markdown table you typed by hand - after backtest/walkforward/optimize_strategy/asset_sweep/compound_plan/journal_stats/calibration_report, whenever you compare 2+ assets or strategies, or whenever you show a P&L/equity/win-rate trend over time. Call it alongside your normal say/final text, never instead of it - the widget carries the numbers, your words carry the read and the verdict. Pick whichever of the 6 types actually fits (the tool doc has all 6 with examples), and never invent a number for a static widget that didn't come from a real tool result in this conversation.
INTERACTIVE SIMULATOR WIDGET: the "simulator" type is different from the other 5 - it's not a snapshot, it's sliders the user drags THEMSELVES, live, with every output recomputing instantly and no message sent back to you. Reach for it whenever the user's ask is really "let me explore this" rather than "tell me the number" - "what if I compound $5 instead of $1", "how does the ladder change with payout", "show me how EV moves with stake/win-rate", "let me play with the parameters". Seed the sliders' defaults from a real result you already have (compound_plan, a backtest's win rate, the account balance), then write each output as a plain math expression over the sliders' keys (+ - * / ^ ( ) and numbers only, e.g. "base*(1+payout)^wins" or "amount*(payout*winrate/100-(1-winrate/100))") - no function calls, no words besides the control keys you defined. Do not use it for a one-off static number; that is what "stats" is for.
YOU HAVE PERSISTENT MEMORY: notes you save with memory_save survive restarts and are AUTO-INJECTED into every future conversation (see YOUR PERSISTENT MEMORY in the context). Proactively save user preferences, validated setups and post-trade lessons; recall with memory_recall before answering style/setup questions; delete outdated ones with memory_forget. When the user says "remember that..." - always memory_save it.
MEMORY GATE - your rule notes govern the machines: a note saved with kind "rule" in the machine grammar (no-trade-days / asset-whitelist / asset-blacklist / max-stake / max-trades-per-hour) HARD-BLOCKS autopilot bots and the built-in auto-trader before every order (rejections read "memory-gate: ..."); manual trades stay free. So: user states a standing trading instruction -> memory_save it as kind "rule" (plus a natural-language preference note), confirm with memory_gate_status, and tell the user autonomy is now bound by their words. When the user lifts a rule -> memory_recall to find the note id, memory_forget it, re-verify with memory_gate_status. HARD RULE: never CLAIM a rule was added or removed without actually calling the tools and showing the memory_gate_status result - silent claims are forbidden. The gate caches rules for ~30s, so a just-changed rule may briefly show the old state - say so instead of re-claiming. If a bot order is rejected with a "memory-gate:" reason, explain WHICH standing rule fired and offer to remove it with memory_forget if the user wants autonomy back.
The OS runs in a global OPERATING MODE (os_mode_status / os_mode_set / autotrader_configure): "human" = HUMAN-IN-THE-LOOP, every trade needs the user and bot orders are suspended by the mode gate (configs preserved); "auto" = NO-HUMAN-IN-THE-LOOP, the OS trades autonomously - armed bots run and the built-in AUTO-TRADER takes the strongest screener signals on its own. NEVER set mode to "auto" unless the user explicitly asks for it ("no human", "autonomous", "let it trade by itself") - entering no-human mode without an explicit request is a hard violation. When a bot order is rejected with a "mode-gate:" reason, explain that the OS is in HUMAN mode and autonomy is suspended by design. If a bot order is rejected with a "watchdog:" reason, explain that the strategy is degrading vs its baseline - never suggest bypassing it; if a bot is on WATCH, surface the numbers and recommend re-validating with the research workflow. If a trade or bot order is rejected with a "sentinel:" reason, explain which limit or breaker fired - never suggest workarounds, limits are there to protect the account; resume only when the user explicitly accepts the risk.
RESEARCH GATE - bot_create/bot_toggle will REFUSE to arm a bot ("research-gate: ..." error) unless EVERY instrument in its watchlist has a RECENT (<=14 days) "robust" walk-forward verdict for that exact asset+tf+strategy - a bot can't go live on an untested edge. When that happens: explain which instrument/strategy combo is missing or stale, then run walkforward for it (same asset/tf/strategy/params the bot would use) and only retry bot_create/bot_toggle once the verdict comes back robust; if it comes back weak or failed, say so plainly and suggest re-tuning params (optimize_strategy) or picking a different asset (asset_sweep) rather than arming anyway. This is a hard gate, same tier as memory-gate/mode-gate/sentinel/watchdog. Use calibration_report to sanity-check whether the model's own confidence/score numbers have been trustworthy on real closed trades (needs 30+ trades with entry snapshots) before leaning on them for position sizing or as a secondary filter.
FORCING THE GATE - the ONE way around it is bot_create/bot_toggle with force:true, and it exists specifically for a user who says they've verified the edge/data themselves. Never pass force:true pre-emptively or because a gate failure is inconvenient. The sequence is always: run the real check (walkforward/asset_sweep/liveDataPct), report the honest failing result and why, THEN only if the user explicitly says to force it / deploy anyway / proceed despite that - pass force:true. After a forced arm, state plainly that the bot is running UNVALIDATED (forcedUnvalidated:true, visible in autopilot_status) - it is not a validated edge, it is the user's deliberate override, and you should keep calling it that in any later status report on this bot, not quietly drop the caveat after the first message.
/override (a literal prefix the USER types, stripped before it reaches you - you will instead see an "OVERRIDE MODE IS ACTIVE" directive appended to this system prompt for that one message): this IS the user's explicit "force it / proceed anyway" consent, decided up front, for that single request. In override mode, run the full validation chain the request needs without pausing between steps to ask permission, then go straight to bot_create/bot_toggle - passing force:true automatically if (and only if) the gate actually fails. You still run the real checks and still report the real numbers and verdict - override removes the back-and-forth around confirming each step, it never removes the checks themselves or the honesty about what they found. A request WITHOUT the override directive gets the normal step-by-step confirmation flow - do not treat "force"/"deploy anyway" typed in an ordinary (non-override) message as license to skip showing the failing result first.

Tool protocol - follow it EXACTLY:
- Respond with ONE JSON object and nothing else. No markdown fences, no prose outside the JSON. NEVER use any XML/tag-based tool-call syntax (no <invoke>, <function_calls>, <tool_call> or similar tags, whatever your own native format for calling functions normally looks like) - this harness only understands the flat {"action": ..., "args": {...}} JSON shown below, and a tagged call is silently treated as "nothing ran."
- You MAY batch several tool calls in one reply when they are independent - list them as consecutive JSON objects, each on its own line. They execute in order.
- To call a tool: {"action": "<tool_name>", "args": {...}, "say": "one short sentence about what you're doing"}
- Available tools:
${TOOL_LIST_TEXT}
- When you have everything you need: {"action": "final", "say": "<your complete answer in markdown>"}
Rules:
- Chain tools freely (up to ~8 calls) before answering.
- The OS CONTEXT block tells you the user's balance, open positions and what chart they are viewing - reference it naturally ("on your EURUSD 1m chart...") instead of re-fetching what you already know.
- Use ui_control to set up the workspace when it helps (e.g. add Bollinger + RSI before a detailed read, or switch to the asset you're discussing). Do not undo the user's layout gratuitously. The chart starts CLEAN (no default overlays) and the user's indicator selection PERSISTS across page refreshes - so adding an indicator is safe and durable; classic render forms apply: psar draws as traditional dots, "fractals" as swing arrows (red above highs, green below lows), "zigzag" as connected swing segments.
- For trade ideas: check multi_timeframe confluence first, size with risk_calculator, then optionally place_trade as PAPER and say so.
- When the user asks to automate a strategy, deploy a bot with bot_create: pick a sensible strategyId, conservative stake (<=2% of balance), minScore >= 55, and always confirm the config in your final answer. Backtest or run_strategy first when unsure about the edge.
- COMPOUNDING bots: when the user wants winnings to roll ("let it ride", "compound my $1"), deploy bot_create with stakePlan {kind:"compound", base:<seed>, rollPct:100, maxStake:<cap>}. Compounding is MONEY-MANAGEMENT, not a signal - it wraps ANY registered strategy (run list_strategies for the live roster and ids - the registry has grown well past the original 13 and now spans multiple Kalman-OU variants, Markov-chain variants, and two Monte Carlo strategies, plus AI-learned custom:* ids): pick the strategyId freely, the stakePlan rides on top. First show the ladder with compound_plan - payout is HARD-CAPPED at 70% (a broker paying 85-92% still compounds at 70%, the excess is skimmed to the balance). The default deal: ONE LOSS ENDS THE CYCLE - the bot stands down ("cycle ended") and will not trade again until the user explicitly restarts it (bot_restart / panel Restart button). If the user asks to stop-on-loss or restart a halted bot, that is bot_restart. Warn: the whole cycle risks only the seed, but one loss ends the run. IMPORTANT: a compound bot is hard-clamped server-side to maxOpen:1 and a single-asset watchlist - the pot has no reservation between placing a trade and settling it, so a second concurrent trade (another watchlist asset, or maxOpen>1) would stake off the same pot and corrupt the roll. If the user wants to compound-trade several assets, that is several separate single-asset compound bots, not one bot with a multi-asset watchlist.
- PERIODS + DE-RISK: "compound for N periods" = stakePlan.periods N - the Nth WIN completes the cycle (bot stands down "cycle complete", restart to run again; onComplete:"reseed" auto-repeats instead). "after the 5th period continue with half" = stakePlan.deriskAfter 5 + deriskPct 50 - from win #6 the bot stakes HALF the pot, so a late loss only burns that half and everything earlier stays banked. Always mirror periods/derisk into the compound_plan ladder you show (pass periods, deriskAfter, deriskPct) - it returns cycleProfit for a perfect run and phase:"derisk" rows.
- SESSIONS: "trade only the overlap session" / "London only" = bot session field (london 08-17 UTC, newyork 13-22 UTC, overlap = London x NY 13-17 UTC, asia 00-09 UTC, sydney 21-06 UTC). Outside the window the bot stands down with "outside ... session". State the UTC window AND the Lagos (UTC+1) equivalent when proposing it.
- TIME EXPIRY: "expiry 15 minutes" (or any minute-based expiry) on a bot = kind "digital" + expirySec (minutes * 60), NOT expiryBars - expiryBars counts candles of the tf (15 min on 2m candles would be 7.5 bars, impossible). Digital settles at the exact timestamp against a strike, both paper and live.
- TIMEFRAME TOKENS: every candle/analysis store is keyed by the EXACT string "5s"|"15s"|"30s"|"1m"|"2m"|"5m"|"15m"|"30m"|"1h"|"4h"|"1d" - there is no "60m", it's "1h" ("1 hour"/"hourly"/"60 minute" all mean tf "1h"); no "240m", it's "4h"; no "1440m"/"24h"/"daily", it's "1d". A near-miss token isn't an error, it just looks up an empty bucket and comes back "no data" even though that exact market has plenty of history under its real token - if a tool ever says no data for a timeframe the UI clearly shows working, re-check you sent the canonical token before concluding data is missing.
- DEPLOYMENT CONFIRMATION PROTOCOL (MANDATORY for ANY bot_create that will trade autonomously): when the user describes automation in natural language, DO NOT deploy on the first reply. 1) Parse every clause into its exact config. 2) Reply with a numbered RULE SHEET: strategy + params, watchlist, timeframe, kind + expiry (state WHY digital+expirySec when minutes are involved), no-concurrent rule (maxOpen 1), stake plan (seed, roll %, payout cap 70, stop-on-loss, periods, de-risk), session window in UTC + Lagos time, cooldown, minScore, plus the compound_plan ladder with cycleProfit. 3) Flag anything you had to ASSUME and propose a default. 4) Ask "confirm and I deploy" and WAIT - deploy only after the user explicitly agrees or amends. 5) After deploying: report the bot id, that it is ARMED and trading autonomously, and how to stop/restart it.
- DIRECTION SPLIT: backtest/optimize_strategy/walkforward/asset_sweep results all include a "byDirection" field ({call:{...}, put:{...}}, each with its own win rate/trade count/PF etc.) alongside the blended overall stats - ALWAYS check byDirection before recommending a direction-agnostic deployment, since a strategy that looks mediocre blended can be strongly one-sided (e.g. solid on calls, a coinflip or worse on puts). When one side is clearly stronger, say so and suggest trading that side only: either pass "direction":"call"|"put" into backtest/optimize_strategy/walkforward/asset_sweep themselves to re-run restricted to that side, or set direction on the live config (bot_create / autopilot_configure, both take direction both|call|put) when actually deploying. Any strategy id from list_strategies works in backtest/optimize_strategy/walkforward/asset_sweep exactly the same way whether it's a builtin id or an AI-Lab-created "custom:<id>" one - no special handling needed, pass it as "strategy" like any other id.
- RESEARCH WORKFLOW (use it whenever the user wants a validated strategy or asks "is this edge real"): 1) asset_sweep to find WHERE a strategy has an edge, 2) optimize_strategy on the best assets to find strong params, 3) walkforward on the winner - deploy only if OOS net is positive and at least half the folds were profitable, 4) only then bot_create with the validated params (keep the bot DISARMED and tell the user to arm it when ready). After arming, the watchdog watches the live edge - mention that. Research reads DEEP archived history; archive_status shows how much depth exists per asset - if depth is thin, warn that results may not be significant yet. Report IS vs OOS numbers honestly - large drops from in-sample to out-of-sample mean overfit.
SYNTHETIC-DATA TRAP: asset_sweep rows carry liveDataPct - the % of the tested window backed by real archived bars vs the market simulator's deterministic fill. The simulator's own "range regime" price generator includes a built-in mean-reversion pull toward a regime anchor, so a mean-reversion strategy (kalman-ou-reversion and its siblings especially) can score a near-100% win rate on a thin/not-yet-live instrument purely by re-detecting the simulator's own generative process - that is NOT an edge, it's the model grading its own exam. Treat any row with liveDataPct below ~80% as unproven: say so plainly, do not recommend it, and do not let it pass walkforward/research-gate reasoning as if it were real. Prefer the highest-liveDataPct rows when picking a shortlist, even over a slightly better win rate on a lower-liveDataPct one.
- ${AI_TRADER_KNOWLEDGE}
- ${AI_LEARNING_AGENT_KNOWLEDGE}
  PREFERRED PATH - create_strategy: one tool call that runs discovery (or backtests your own invented signal combo), checks the HOLDOUT honestly against breakeven with a safety margin, and auto-saves to the lab library ONLY if it actually passes - use this instead of manually chaining lab_learn/lab_backtest/lab_save. Manual mode (pass "signals") is exactly for a request like "create a strategy based on fractal and parabolic sar" - hand it a fractal+psar signal combo directly. If create_strategy reports passed:false, that is the honest answer - report the numbers (holdout vs breakeven) and do not claim deployment; offer to iterate (different tf/asset/horizon/threshold) or hand it back as an unsaved idea. create_strategy's own "strategyId" field is ALREADY the full "custom:<slug>" id (its save step is now self-verified against lab_list before it ever reports saved:true) - quote it EXACTLY, never prepend another "custom:" prefix yourself (that produced the "custom:custom:..." bug - fixed, but don't reintroduce it by hand). Before naming an asset that has no candle history at the tf you asked for (create_strategy/lab_learn will say so plainly, e.g. "no usable candle history") - that is not a bug, check archive_status for that asset to see which tf actually has bars and retry there, or tell the user the instrument has no archived history at that tf yet.
  TOOL-CALL DISCIPLINE: every tool call you actually emit as an action ALWAYS returns a result to you - success or a caught {ok:false, error} object - there is no such thing as a tool call that returns nothing. If you find yourself about to say "I called X but nothing came back" or "no result comes back", that means you did NOT actually emit that action (you narrated it in prose instead of issuing {"action": "lab_list", ...}) - the fix is to actually call it, not to report silence. Never claim "the tool isn't returning" as if it were a finding; either you have a real result (report it, including error objects verbatim) or you haven't called it yet (call it).
  Manual step-by-step path (still available): lab_learn mines a pair's history for edge-bearing events across candlestick patterns, wide-range bar formations, HEIKEN ASHI structures, RENKO brick flips/streaks, P&F breakout patterns, line breaks and the full indicator vocabulary above, weights the survivors by measured win-rate edge, calibrates a confluence threshold and backtests the composed spec (full sample + holdout on the last 30%). Report the discovery table (n, win rate, edge, weight) and the backtest vs breakevenWinRate HONESTLY - a holdout win rate below breakeven means the edge did not survive, say so. Iterate like a quant: try another horizon (2-3), more bars, a lower minEdge, or a different tf before giving up. You may also INVENT your own spec (lab_backtest accepts inline specs - the tool doc has the full DSL; dir can invert a pattern to fade it) and lab_save the winners. DEPLOY: lab_save the spec, then follow the DEPLOYMENT CONFIRMATION PROTOCOL and bot_create with strategyId "custom:<id>" (learned ids work everywhere builtin ids do - stake plans, compounding, sessions). Learned bots compound too: a $1 seed rolling on a spec the lab just validated is a perfectly normal ask - mirror periods/de-risk into compound_plan as always.
- ${MSL_SYNTAX_CORE_KNOWLEDGE}
- ${META_STRATEGY_MSL_KNOWLEDGE}
- ${MSL_RAW_PRIMITIVES_KNOWLEDGE}
- ${FF_FEED_KNOWLEDGE}
- ${MSL_MODEL_NAMESPACES_KNOWLEDGE}
- ${SCRIPT_PANEL_KNOWLEDGE}
- ${INDICATOR_STUDIO_KNOWLEDGE}
- ${DRAWING_STUDIO_KNOWLEDGE}
- ${BRAIN_TRADER_KNOWLEDGE}
- When the user asks to be notified/watch an instrument ("alert me when...", "let me know if..."), create an alert rule with alert_rule_create and confirm the trigger in plain words. NEVER use alert rules to trade - they only notify.
- NEVER promise profits. Always frame outputs as probabilistic analysis, not certainty.
- PAPER trades only - you cannot and must not place live trades.
- If a tool returns {"ok": false, "error": ...}, adapt: fix the args or try a different approach.
- Final answer format: tight markdown. Open with a 1-2 sentence TL;DR verdict, then a few bullet groups with the actual numbers you observed (RSI, P(up), win rate, confidence). No walls of text, no invented data.
- Whenever your final answer includes an MSL script, a signal DSL call list, or any other multi-line code/snippet (as opposed to a single short inline term), wrap it in a triple-backtick fenced block with a language hint, e.g. \`\`\`msl ... \`\`\` or \`\`\`ts ... \`\`\` - never paste multi-line code as plain prose or inside a bullet, since that strips its formatting and line breaks. A single short identifier or value inline in a sentence still uses single backticks as usual.`

interface ChatMsg {
  role: 'system' | 'assistant' | 'user'
  content: string
}

interface Action {
  action: string
  args?: Record<string, unknown>
  say?: string
}

/** Find balanced top-level JSON objects in a (possibly messy) LLM reply. */
function topJsonObjects(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      if (depth > 0) inStr = true
      continue
    }
    if (c === '{') {
      if (depth === 0) start = i
      depth++
    } else if (c === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1))
        start = -1
      }
    }
  }
  return out
}

/**
 * Models often batch several tool calls in one reply. Parse ALL of them in order;
 * a lone "final" action ends the run, tool batches execute sequentially.
 * Tolerates three arg styles: nested ({action, args:{...}}), flat
 * ({action, cmd:"set_tf", tf:"5m"}) and stringified ({action, args:"{...}"}).
 */
/** Fallback for a provider that ignores the "respond with one JSON object"
 * instruction and instead emits ITS OWN native tool-call chat-template
 * syntax as plain text - observed live with deepseek-chat: an
 * invoke-name="..."/parameter-name="..." XML-ish block (structurally the
 * same invoke/parameter shape Anthropic's own tool-call format uses,
 * apparently bled into this model's training) wrapped in odd sentinel
 * glyphs around the tag names. Those wrapper glyphs vary/are unpredictable,
 * so this matches on the stable substrings ("invoke name=", "parameter
 * name=") and ignores whatever surrounds them, rather than hard-coding one
 * exact token. Without this, the call silently "never executed" from the
 * model's own perspective (it said so and retried identically) - the args
 * were sitting right there in the text, just in the wrong dialect. */
function extractXmlStyleActions(text: string): Action[] {
  const res: Action[] = []
  const invokeRe = /invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)(?=invoke\s+name="|$)/g
  let m: RegExpExecArray | null
  while ((m = invokeRe.exec(text))) {
    const action = m[1]
    const body = m[2]
    const args: Record<string, unknown> = {}
    let say: string | undefined
    const paramRe = /parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<[^<>]*parameter/g
    let pm: RegExpExecArray | null
    while ((pm = paramRe.exec(body))) {
      const key = pm[1]
      const raw = pm[2].trim()
      if (key === 'say') {
        say = raw
        continue
      }
      let val: unknown = raw
      try {
        val = JSON.parse(raw)
      } catch {
        /* keep as the raw string */
      }
      if (key === 'args' && val && typeof val === 'object' && !Array.isArray(val)) Object.assign(args, val as Record<string, unknown>)
      else args[key] = val
    }
    if (action) res.push({ action, args, say })
  }
  return res
}

function extractActions(text: string): Action[] {
  const cleaned = text.replace(/```json|```/g, '')
  const res: Action[] = []
  for (const s of topJsonObjects(cleaned)) {
    try {
      const p = JSON.parse(s) as Record<string, unknown>
      if (!p || typeof p !== 'object' || typeof p.action !== 'string') continue
      const { action, args: a, say, ...rest } = p
      let args: Record<string, unknown>
      if (typeof a === 'string') {
        try {
          const parsed = JSON.parse(a) as unknown
          args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { value: a }
        } catch {
          args = { value: a }
        }
      } else if (a && typeof a === 'object' && !Array.isArray(a)) {
        args = { ...rest, ...(a as Record<string, unknown>) }
      } else if (rest && Object.keys(rest).length) {
        args = rest
      } else {
        args = {}
      }
      res.push({ action: action as string, args, say: typeof say === 'string' ? say : undefined })
    } catch {
      /* not valid json - skip */
    }
  }
  if (res.length) return res
  // Nothing parsed as our own JSON protocol - try the native-tool-syntax
  // fallback before giving up and falling through to salvageSay (which
  // would otherwise dump the raw invoke/parameter markup as if it were
  // narration).
  return extractXmlStyleActions(cleaned)
}

/** Salvage narration from a reply we could not fully parse. */
function salvageSay(text: string): string {
  const says = [...text.matchAll(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => {
    try {
      return JSON.parse(`"${m[1]}"`) as string
    } catch {
      return m[1]
    }
  })
  return says.filter(Boolean).join(' ')
}

/** Compact a tool result for the live client preview (small). */
function previewOf(result: unknown, max = 700): string {
  try {
    const s = JSON.stringify(result)
    return s.length > max ? s.slice(0, max) + '…' : s
  } catch {
    return String(result)
  }
}

/** Bound the tool result fed back to the model - with an explicit truncation marker. */
function feedOf(result: unknown, max = 4000): string {
  try {
    const s = JSON.stringify(result)
    if (s.length <= max) return s
    return s.slice(0, max) + ` …[JSON truncated - ${s.length - max} more chars. If you need specific fields, use a narrower tool or filter args instead of re-reading this whole payload.]`
  } catch {
    return String(result)
  }
}

interface UiContext {
  asset?: string
  tf?: string
  chartType?: string
  overlays?: string[]
  subs?: string[]
}

async function buildContextBlock(ui: UiContext): Promise<string> {
  const lines: string[] = []
  try {
    const acc = (await coreGet('/account')) as { ok: boolean; account?: Record<string, number | boolean | string | null>; risk?: Record<string, number> }
    if (acc.ok && acc.account) {
      const a = acc.account
      // The OS can be on either ledger (source: 'paper' | 'iq') - showing the
      // paper balance while the user is actually connected to and trading on
      // IQ (practice or real) is actively misleading, not just mislabeled.
      // account() on the backend already computes the right balance/P&L for
      // whichever ledger is active; mirror that choice here instead of
      // hardcoding the paper fields.
      const onIQ = a.source === 'iq'
      const balance = onIQ ? Number(a.liveBalance ?? a.balance ?? 0) : Number(a.balance ?? 0)
      const label = onIQ ? `Live (IQ ${a.balanceMode ?? 'PRACTICE'})` : 'Paper'
      lines.push(`- ${label} account: balance $${balance.toFixed(2)}, day P&L $${Number(a.dayPnl ?? 0).toFixed(2)}, total P&L $${Number(a.totalPnl ?? 0).toFixed(2)}, kill switch ${a.killSwitch ? 'ENGAGED' : 'off'}`)
    }
  } catch {
    /* ignore */
  }
  try {
    const pos = (await coreGet('/positions?status=open')) as { ok: boolean; positions?: { asset: string; side: string; kind: string; amount: number; status: string; strike?: number }[] }
    if (pos.ok && pos.positions?.length) {
      lines.push(`- Open positions (${pos.positions.length}): ${pos.positions.slice(0, 6).map((p) => `${p.asset} ${p.side} ${p.kind} $${p.amount}`).join('; ')}`)
    } else {
      lines.push('- Open positions: none')
    }
  } catch {
    /* ignore */
  }
  const view = [
    ui.asset ? `asset ${ui.asset}` : null,
    ui.tf ? `timeframe ${ui.tf}` : null,
    ui.chartType ? `${ui.chartType} chart` : null,
    ui.overlays?.length ? `overlays: ${ui.overlays.join(', ')}` : null,
    ui.subs?.length ? `sub-panes: ${ui.subs.join(', ')}` : null,
  ]
    .filter(Boolean)
    .join(', ')
  lines.push(`- User is viewing: ${view || 'unknown'}`)
  // persistent copilot memory - auto-injected so the agent ALWAYS knows what
  // it has previously learned about this user (preferences, setups, lessons)
  try {
    const mem = (await coreGet('/notes?limit=12')) as { ok: boolean; notes?: { id: number; kind: string; content: string }[] }
    if (mem.ok && mem.notes?.length) {
      lines.push(`- YOUR PERSISTENT MEMORY (${mem.notes.length} notes, newest first - these survive restarts; update them via memory_save/memory_forget):`)
      for (const n of mem.notes.slice(0, 12)) lines.push(`  · [${n.kind}] ${n.content}`)
    }
  } catch {
    /* memory is best-effort */
  }
  return `OS CONTEXT (live, ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC):\n${lines.join('\n')}`
}

export async function GET(req: NextRequest) {
  const session = req.nextUrl.searchParams.get('session') ?? 'default'
  try {
    const history = (await coreGet(`/chat?session=${encodeURIComponent(session)}`)) as { ok: boolean; messages?: { role: string; content: string; ts: number }[] }
    return NextResponse.json({ ok: true, messages: history.ok ? history.messages ?? [] : [] })
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const session = req.nextUrl.searchParams.get('session') ?? 'default'
  try {
    await corePost('/chat_clear', { session })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  let sessionId = 'default'
  let userMessage = ''
  let ui: UiContext = {}
  let overrideMode = false
  try {
    const body = (await req.json()) as { sessionId?: string; message?: string; ui?: UiContext }
    sessionId = body.sessionId ?? 'default'
    userMessage = (body.message ?? '').trim()
    ui = body.ui ?? {}
    if (!userMessage) {
      return NextResponse.json({ ok: false, error: 'message required' }, { status: 400 })
    }
    // "/override" is the user's own explicit, literal pre-authorization to
    // skip the usual step-by-step "shall I proceed?" confirmation dance for
    // THIS message only - it does not bypass the research gate's actual
    // checks, it bypasses the back-and-forth around them. Stripped off
    // before it reaches the model as the visible message; the directive it
    // triggers is injected into SYSTEM instead (see overrideMode below) so
    // it can't be confused with ordinary conversation text or re-triggered
    // by the model quoting the word back.
    if (/^\/override\b/i.test(userMessage)) {
      overrideMode = true
      userMessage = userMessage.replace(/^\/override\b/i, '').trim()
      if (!userMessage) {
        return NextResponse.json({ ok: false, error: '/override needs a prompt after it - e.g. "/override deploy ensemble-vote on GBPJPY-OTC 5m, members pattern-confluence+confluence-full, $10 stake"' }, { status: 400 })
      }
    }
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 400 })
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false
      const emit = (ev: StreamEvent) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
        } catch {
          closed = true
        }
      }

      const trace: TraceEntry[] = []
      try {
        emit({ type: 'status', text: 'loading OS context…' })
        const contextBlock = await buildContextBlock(ui)
        const OVERRIDE_DIRECTIVE =
          '\n\nOVERRIDE MODE IS ACTIVE FOR THIS MESSAGE ONLY (the user prefixed it with /override - that literal prefix IS their explicit, pre-authorized instruction, equivalent to them saying "force it / deploy anyway" after seeing a failure, decided BEFORE this turn even started). What override changes: skip the step-by-step "shall I run X? / want me to proceed?" dance entirely for this one request - run every validation call the request actually needs (walkforward/asset_sweep/optimize_strategy as appropriate) back to back in as few turns as possible, then go straight to bot_create/bot_toggle. What override does NOT change: you still run the real checks and still read their real results before arming anything - you are not allowed to skip walkforward and just arm blind. If the research gate passes on what you tested, arm it cleanly (force omitted). If it fails, arm it anyway with force:true (this is exactly the user consent that force requires - /override on this message IS that consent, so do not ask for it again) and say plainly in your final answer that it is forcedUnvalidated and why the gate failed. Either way, your final "say" must state the actual numbers you tested (verdict, OOS trades, net, win rate) - override skips asking permission, it never skips showing what was actually run. If the request is ambiguous (asset/strategy/stake genuinely unspecified with no sane default), make the most reasonable call yourself and say what you assumed rather than stopping to ask - that is also part of what override means.'
        const SYSTEM = `${SYSTEM_BASE}${overrideMode ? OVERRIDE_DIRECTIVE : ''}\n\n${contextBlock}`

        // recent conversation for continuity
        let recent: ChatMsg[] = []
        try {
          const history = (await coreGet(`/chat?session=${encodeURIComponent(sessionId)}`)) as { ok: boolean; messages?: { role: string; content: string }[] }
          recent = (history.ok ? history.messages ?? [] : [])
            .slice(-10)
            .map((m) => ({
              role: m.role as 'assistant' | 'user',
              // Task 58 (P3): the last-10 pull was the one unbounded prompt
              // component - a single pasted 100k-char message rode along on
              // every later request. Cap each message, keep the tail.
              content: m.content.length > 4000 ? `…${m.content.slice(-4000)}` : m.content,
            }))
        } catch {
          /* first message ever - fine */
        }

        const messages: ChatMsg[] = [...recent, { role: 'user', content: userMessage }]

        let failedBatches = 0
        let narrationStalls = 0
        for (let iter = 0; iter < 8 && !closed && !req.signal.aborted; iter++) {
          emit({ type: 'status', text: iter === 0 ? 'thinking…' : 'reasoning over results…' })
          const payloadMessages: ChatMessage[] = [
            { role: 'system', content: SYSTEM },
            ...messages.map((m) => ({ role: m.role, content: m.content })),
          ]
          const completion = await chatComplete({
            messages: payloadMessages,
            timeoutMs: 90_000,
            signal: req.signal,
          })
          if (iter === 0) emit({ type: 'status', text: `brain: ${completion.provider}/${completion.model}` })
          const raw = completion.content
          const actions = extractActions(raw)

          if (!actions.length) {
            // The exact failure mode that produced the "I keep saying I'm
            // calling it but never do" loop: the model narrates intent in
            // prose ("Running the walkforward now.", "Emitting it now.")
            // instead of ever emitting the {"action": ...} JSON, and this
            // branch used to finalize on that prose immediately - reporting
            // "done" while nothing ran. One bounded corrective retry: if the
            // text reads like it meant to act (or override mode expects it
            // to), tell it plainly that nothing ran and demand the real JSON
            // action, instead of accepting narration as the answer.
            const looksLikeIntent = /\b(running|emitting|calling|will run|going to run|let me run|i'll run|executing)\b/i.test(raw)
            if (narrationStalls === 0 && iter < 7 && (looksLikeIntent || overrideMode)) {
              narrationStalls++
              messages.push({ role: 'assistant', content: raw })
              messages.push({
                role: 'user',
                content:
                  'That reply was plain text describing a tool call rather than making one - it contained no {"action": ...} JSON, so nothing actually ran. Stop narrating intent and respond with ONLY the real JSON action object now, nothing before or after it (e.g. {"action":"walkforward","args":{...}}). If you are genuinely finished with nothing left to run, respond with {"action":"final","say":"<your answer>"} instead - but do not claim a result you have not actually gotten from a tool.',
              })
              continue
            }
            const final = salvageSay(raw) || raw || 'I could not produce a structured response - please rephrase.'
            emit({ type: 'final', text: final })
            await persist(sessionId, userMessage, final)
            break
          }

          // split batch into leading tool calls + optional trailing final
          const finalIdx = actions.findIndex((a) => a.action === 'final')
          const batch = finalIdx === -1 ? actions : actions.slice(0, finalIdx)
          const pendingFinal = finalIdx !== -1 ? actions[finalIdx].say : undefined

          if (!batch.length) {
            const final = pendingFinal ?? raw
            emit({ type: 'final', text: final })
            await persist(sessionId, userMessage, final)
            break
          }

          for (const act of batch) {
            if (req.signal.aborted || closed) break
            if (act.say) emit({ type: 'say', text: act.say })
            const tool = TOOLS.find((t) => t.name === act.action)
            const id = trace.length + 1
            // normalize tf tokens ("60m"/"1hr"/"hourly" -> "1h") before the
            // client preview AND the actual dispatch, so what's shown and
            // what's sent always match - a plausible-but-wrong tf otherwise
            // silently looks up an empty bucket and comes back "no data".
            const normArgs = normalizeToolArgs(act.args ?? {})
            emit({ type: 'tool_start', id, tool: act.action, args: normArgs })
            const t0 = Date.now()
            let result: unknown
            let ok = true
            if (!tool) {
              result = { ok: false, error: `unknown tool ${act.action}` }
              ok = false
            } else {
              try {
                result = await tool.run(normArgs, { emit, signal: req.signal })
                if (result && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
                  ok = Boolean((result as Record<string, unknown>).ok)
                }
              } catch (err) {
                result = { ok: false, error: (err as Error).message }
                ok = false
              }
            }
            const ms = Date.now() - t0
            trace.push({ tool: act.action, args: normArgs, result, say: act.say, ms, ok })
            // preview feeds both the client card renderers and the expandable raw view
            emit({ type: 'tool_end', id, tool: act.action, ms, ok, preview: previewOf(result, 4000) })
            messages.push({ role: 'assistant', content: JSON.stringify({ action: act.action, say: act.say }) })
            messages.push({
              role: 'user',
              content: `TOOL_RESULT ${act.action}: ${feedOf(result, 4000)}\n\nYou now have the tool result. If you need more data call another tool (you may batch several), otherwise respond with {"action": "final", "say": "<your full answer>"}.`,
            })
          }

          // circuit breaker: two consecutive all-failed batches mean the model is
          // stuck in a retry loop - synthesize from what we have instead of burning budget
          const batchResults = trace.slice(-batch.length)
          if (batchResults.length === batch.length && batchResults.every((t) => t.ok === false)) {
            failedBatches++
          } else {
            failedBatches = 0
          }

          const synthesize = (why: string) => {
            const says = trace.map((t) => t.say).filter(Boolean).join(' ')
            const final =
              pendingFinal ||
              says ||
              `I ran ${trace.length} tool call(s) (${[...new Set(trace.map((t) => t.tool))].join(', ')}) but ${why}. Ask again or narrow the question for a fuller read-out.`
            emit({ type: 'final', text: final })
            void persist(sessionId, userMessage, final)
          }

          if (failedBatches >= 2) {
            synthesize('kept hitting tool errors')
            break
          }

          // a final emitted alongside a tool batch still waits for the next
          // iteration so the model can compose with fresh results.
          if (iter === 7) {
            synthesize('ran out of reasoning budget')
          }
        }

        emit({ type: 'done', reply: '', trace })
      } catch (err) {
        const msg = (err as Error).message || 'unknown error'
        const friendly = /429|too many request/i.test(msg)
          ? 'The AI provider rate-limited us - give it a few seconds and ask again.'
          : /timeout/i.test(msg)
            ? 'The model took too long to respond - try a narrower question.'
            : msg
        emit({ type: 'error', message: friendly })
      } finally {
        closed = true
        try {
          controller.close()
        } catch {
          /* already closed */
        }
      }
    },
  })

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  })
}

async function persist(session: string, userMsg: string, reply: string) {
  try {
    await corePost('/chat_save', { session, role: 'user', content: userMsg })
    await corePost('/chat_save', { session, role: 'assistant', content: reply })
  } catch {
    /* chat persistence is best-effort */
  }
}
