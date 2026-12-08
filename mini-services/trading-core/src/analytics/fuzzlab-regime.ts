// Fuzz Lab -> "best setup for each market regime": uptrend, downtrend, ranging, noise.
// Every bar is labelled with the Regime tab's own classifier (analytics/regimescan.ts classifyRegimeRow) using ONLY bars up to and including that bar (140 closed bars,
// exactly what MSL's `regime.kind()` reads), so the label is known at the moment the signal candle closes - no look-ahead. A setup's signal counts for a regime only
// when the signal bar was in that regime. The same candidates the normal search tried are re-ranked per regime: train slice -> best K carried to the unseen holdout with the
// Wilson bound widened for K -> both holdout halves must clear breakeven -> verdict. Fewer trades fall inside one regime, so the minimum trade counts are scaled down (and
// say so); a regime where nothing clears them honestly reports "no setup".
import type { Candle } from '../types'
import type { MslInputDecl, MslInputValue } from './strategylang'
import { classifyRegimeRow, MIN_BARS } from './regimescan'
import { wilsonLowZ, normInv, jaccard, pct } from './fuzzlab'
import { bakeLines } from './fuzzlab-tune'

export const REGIME_IDS = ['up', 'down', 'range', 'noise'] as const
export type RegimeId = (typeof REGIME_IDS)[number]
export const REGIME_KIND: Record<RegimeId, string> = { up: 'trend-up', down: 'trend-down', range: 'ranging', noise: 'noise' }
export const REGIME_TITLE: Record<RegimeId, string> = { up: 'Uptrend', down: 'Downtrend', range: 'Ranging', noise: 'Noise' }
const KIND_TO_ID: Record<string, number> = { 'trend-up': 0, 'trend-down': 1, ranging: 2, noise: 3 }
/** candles the classifier sees at each bar (same count MSL's `regime.*` reads: REGIME_WINDOW + 100) */
export const REGIME_LOOKBACK = 140

export interface RegTrade { index: number; win: boolean; dir: 'call' | 'put' }
interface Stat { trades: number; wins: number }

/** per-bar regime code: 0 up, 1 down, 2 range, 3 noise, -1 unreadable (too little history). Bar i uses candles[..i] only. */
export function regimeSeriesSync(candles: Candle[], from = 0, to = candles.length, out?: Int8Array): Int8Array {
  const r = out ?? new Int8Array(candles.length).fill(-1)
  for (let i = from; i < to; i++) {
    if (i + 1 < MIN_BARS) { r[i] = -1; continue }
    const row = classifyRegimeRow(candles.slice(Math.max(0, i + 1 - REGIME_LOOKBACK), i + 1))
    r[i] = row ? KIND_TO_ID[row.regime] ?? -1 : -1
  }
  return r
}
export async function regimeSeries(candles: Candle[], yieldNow?: () => Promise<void>, cancelled?: () => boolean): Promise<Int8Array> {
  const out = new Int8Array(candles.length).fill(-1)
  const step = 1500
  for (let a = 0; a < candles.length; a += step) {
    if (cancelled?.()) break
    regimeSeriesSync(candles, a, Math.min(candles.length, a + step), out)
    if (yieldNow) await yieldNow()
  }
  return out
}

export interface RegimeCand { key: string; label: () => string; e: number; raw: () => RegTrade[] }
export interface RegimeOpts { payout: number; keep: number; minTrainTrades: number; minHoldoutTrades: number; perRegime?: number; budgetMs: number }

export interface RegimePick {
  rank: number
  key: string
  title: string
  expiryBars: number
  verdict: 'survives' | 'borderline' | 'does-not-survive'
  verdictWhy: string
  train: { trades: number; winRate: number | null; low95: number | null }
  holdout: { trades: number; winRate: number | null; low95: number | null; lowDeflated: number | null; folds: (number | null)[] }
  all: { trades: number; wins: number; winRate: number | null }
  /** the SAME setup with no regime filter, on the same holdout */
  overall: { holdoutTrades: number; holdoutWinRate: number | null }
  /** a replica script gated to this regime (`input regimeOnly`) - only the best pick of each regime gets one */
  script?: { script: string; verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null; error?: string }
  /** the mode-specific extras (inputs of an MSL / strategy setting, or the parts of an indicator setup) */
  extra?: Record<string, unknown>
}
export interface RegimeReport {
  regime: RegimeId
  title: string
  /** share of bars in this regime on the training and holdout slices */
  share: { train: number; holdout: number }
  qualified: number
  picks: RegimePick[]
  note: string
}
export interface RegimeProfile {
  title: string
  rank: number
  byRegime: { regime: RegimeId; all: { trades: number; winRate: number | null }; holdout: { trades: number; winRate: number | null } }[]
}
export interface RegimeCombine {
  /** the regimes whose best setup has a script (the only ones that can be merged) */
  available: RegimeId[]
  /** native numbers for every combination of the regimes that have a best setup (one-trade-at-a-time across them) */
  subsets: import('./fuzzlab-regime-combine').SubsetStat[]
  /** the merge of every available regime's script, re-run and compared with the native signals of those setups */
  verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null
  note: string
}
export interface RegimeSection { reports: RegimeReport[]; profiles: RegimeProfile[]; note: string; stoppedEarly: boolean; combine?: RegimeCombine }

/** per-regime one-at-a-time thinning: a signal is dropped when a trade of the SAME regime is still open */
function thinInRegime(raw: RegTrade[], reg: Int8Array, r: number, e: number): RegTrade[] {
  const out: RegTrade[] = []
  let busy = -1
  for (const t of raw) { if (reg[t.index] !== r || t.index <= busy) continue; out.push(t); busy = t.index + e - 1 }
  return out
}
const thinAll = (raw: RegTrade[], e: number): RegTrade[] => { const out: RegTrade[] = []; let busy = -1; for (const t of raw) { if (t.index <= busy) continue; out.push(t); busy = t.index + e - 1 } return out }
const st = (a: RegTrade[], a0: number, a1: number): Stat => { let t = 0, w = 0; for (const x of a) if (x.index >= a0 && x.index < a1) { t++; if (x.win) w++ } return { trades: t, wins: w } }

export function profileOf(reg: Int8Array, raw: RegTrade[], e: number, win: { lo: number; split: number; hi: number }, title: string, rank: number): RegimeProfile {
  const inRange = raw.filter((t) => t.index >= win.lo && t.index < win.hi)
  return {
    title, rank,
    byRegime: REGIME_IDS.map((id, r) => {
      const tr = thinInRegime(inRange, reg, r, e)
      const a = st(tr, win.lo, win.hi), h = st(tr, win.split, win.hi)
      return { regime: id, all: { trades: a.trades, winRate: a.trades ? a.wins / a.trades : null }, holdout: { trades: h.trades, winRate: h.trades ? h.wins / h.trades : null } }
    }),
  }
}

export async function regimeChampions(
  reg: Int8Array, cands: RegimeCand[], win: { lo: number; split: number; hi: number }, opt: RegimeOpts,
  hooks: { yieldNow?: () => Promise<void>; cancelled?: () => boolean } = {},
): Promise<{ reports: RegimeReport[]; kept: Map<string, RegTrade[]>; rawIn: Map<string, { e: number; raw: RegTrade[] }>; stoppedEarly: boolean; thresholds: { train: number; holdout: number } }> {
  const { lo, split, hi } = win
  const mid = split + Math.floor((hi - split) / 2)
  const be = 1 / (1 + opt.payout)
  const yieldNow = hooks.yieldNow ?? (async () => {})
  const cancelled = hooks.cancelled ?? (() => false)
  const minTrain = Math.max(12, Math.round(opt.minTrainTrades * 0.5))
  const minHold = Math.max(10, Math.round(opt.minHoldoutTrades * 0.6))
  const t0 = Date.now()
  interface Q { ci: number; low: number; train: Stat }
  const qual: Q[][] = REGIME_IDS.map(() => [])
  let stoppedEarly = false
  for (let ci = 0; ci < cands.length; ci++) {
    if (ci % 100 === 0) {
      if (cancelled()) break
      if (Date.now() - t0 > opt.budgetMs) { stoppedEarly = true; break }
      await yieldNow()
    }
    const c = cands[ci]
    const raw = c.raw()
    const busy = [-1, -1, -1, -1], tt = [0, 0, 0, 0], ww = [0, 0, 0, 0]
    for (const t of raw) {
      if (t.index < lo || t.index >= split) continue
      const r = reg[t.index]
      if (r < 0 || t.index <= busy[r]) continue
      busy[r] = t.index + c.e - 1
      tt[r]++; if (t.win) ww[r]++
    }
    for (let r = 0; r < 4; r++) if (tt[r] >= minTrain) { const low = wilsonLowZ(ww[r], tt[r], 1.96); if (low !== null) qual[r].push({ ci, low, train: { trades: tt[r], wins: ww[r] } }) }
  }
  const kept = new Map<string, RegTrade[]>()
  const rawIn = new Map<string, { e: number; raw: RegTrade[] }>()
  const reports: RegimeReport[] = []
  const perRegime = opt.perRegime ?? 2
  for (let r = 0; r < 4; r++) {
    const id = REGIME_IDS[r]
    let ntr = 0, nho = 0, ctr = 0, cho = 0
    for (let i = lo; i < split; i++) { if (reg[i] >= 0) { ctr++; if (reg[i] === r) ntr++ } }
    for (let i = split; i < hi; i++) { if (reg[i] >= 0) { cho++; if (reg[i] === r) nho++ } }
    const share = { train: ctr ? ntr / ctr : 0, holdout: cho ? nho / cho : 0 }
    const q = qual[r].sort((a, b) => b.low - a.low)
    if (!q.length) { reports.push({ regime: id, title: REGIME_TITLE[id], share, qualified: 0, picks: [], note: `no setup had at least ${minTrain} training trades with the signal bar in the ${REGIME_TITLE[id].toLowerCase()} regime (this regime covers ${pct(share.train)} of the training bars)` }); continue }
    const K = Math.min(opt.keep, q.length)
    const zDef = normInv(1 - 0.05 / Math.max(1, K))
    const scored = q.slice(0, K).map((x) => {
      const c = cands[x.ci]
      const raw = c.raw()
      const tr = thinInRegime(raw.filter((t) => t.index >= lo && t.index < hi), reg, r, c.e)
      const hold = st(tr, split, hi), f1 = st(tr, split, mid), f2 = st(tr, mid, hi)
      const fr = (s: Stat) => (s.trades >= 5 ? s.wins / s.trades : null)
      const allH = st(thinAll(raw.filter((t) => t.index >= lo && t.index < hi), c.e), split, hi)
      return { x, c, raw, tr, hold, folds: [fr(f1), fr(f2)] as (number | null)[], allH, score: hold.trades >= minHold ? wilsonLowZ(hold.wins, hold.trades, zDef) ?? -1 : -1 }
    }).sort((a, b) => b.score - a.score || (b.hold.wins / Math.max(1, b.hold.trades)) - (a.hold.wins / Math.max(1, a.hold.trades)))
    const picked: typeof scored = []
    for (const s of scored) {
      if (picked.length >= perRegime) break
      const idx = s.tr.map((t) => t.index)
      if (picked.some((p) => p.c.e === s.c.e && jaccard(p.tr.map((t) => t.index), idx) >= 0.6)) continue
      picked.push(s)
    }
    const picks: RegimePick[] = picked.map((s, i) => {
      const hw = s.hold.trades ? s.hold.wins / s.hold.trades : null
      const low95 = wilsonLowZ(s.hold.wins, s.hold.trades, 1.96)
      const lowDef = s.hold.trades >= minHold ? wilsonLowZ(s.hold.wins, s.hold.trades, zDef) : null
      const foldsOk = s.folds.every((f) => f === null || f >= be), foldsSeen = s.folds.some((f) => f !== null)
      let verdict: RegimePick['verdict'] = 'does-not-survive', why: string
      if (s.hold.trades < minHold) why = `only ${s.hold.trades} holdout trades inside this regime (need ${minHold})`
      else if (lowDef !== null && lowDef > be && foldsOk && foldsSeen) { verdict = 'survives'; why = `holdout lower bound ${pct(lowDef)} (widened for ${K} candidates) clears breakeven ${pct(be)} and both holdout halves held` }
      else if (low95 !== null && low95 > be) { verdict = 'borderline'; why = `clears breakeven at plain 95% (${pct(low95)}) but not once ${K} candidates are accounted for (${pct(lowDef)})` }
      else why = `holdout win rate ${pct(hw)} on ${s.hold.trades} trades; lower bound ${pct(low95)} does not clear breakeven ${pct(be)}`
      const wins = s.tr.filter((t) => t.win).length
      const key = `${id}:${i + 1}`
      kept.set(key, s.tr)
      rawIn.set(key, { e: s.c.e, raw: s.raw.filter((t) => reg[t.index] === r) })
      return {
        rank: i + 1, key: s.c.key, title: s.c.label(), expiryBars: s.c.e, verdict, verdictWhy: why,
        train: { trades: s.x.train.trades, winRate: s.x.train.trades ? s.x.train.wins / s.x.train.trades : null, low95: wilsonLowZ(s.x.train.wins, s.x.train.trades, 1.96) },
        holdout: { trades: s.hold.trades, winRate: hw, low95, lowDeflated: lowDef, folds: s.folds },
        all: { trades: s.tr.length, wins, winRate: s.tr.length ? wins / s.tr.length : null },
        overall: { holdoutTrades: s.allH.trades, holdoutWinRate: s.allH.trades ? s.allH.wins / s.allH.trades : null },
      }
    })
    reports.push({ regime: id, title: REGIME_TITLE[id], share, qualified: q.length, picks, note: `${q.length} setups had enough training trades in this regime (${pct(share.train)} of training bars, ${pct(share.holdout)} of holdout bars); the best ${K} were carried to the holdout.` })
  }
  return { reports, kept, rawIn, stoppedEarly, thresholds: { train: minTrain, holdout: minHold } }
}

/** the setup's script gated to ONE regime: `input regimeOnly` ("any" = no gate) + `let fzRegimeOk = regimeOnly == "any" or regime.kind() == regimeOnly`, ANDed onto every signal line.
 * With `decls`, the chosen input values and the measured expiry are written in first (MSL / strategy settings); without them the script is used as it is. */
export function composeRegimeScript(o: { script: string; decls?: MslInputDecl[]; inputs?: Record<string, MslInputValue>; expiryMin?: number; regime: RegimeId; header: string[] }): { script: string; signalLines: number } {
  const baked = o.decls ? bakeLines(o.script, o.decls, o.inputs ?? {}, o.expiryMin ?? 1) : { lines: o.script.replace(/\r\n/g, '\n').split('\n'), hadExpiry: true }
  const lines = baked.lines
  const block = [
    '',
    '# ---- market regime gate (added by the Fuzz Lab) ----',
    '# The regime is the Regime tab\'s classifier read on the last closed bar (trend-up / trend-down / ranging / noise). "any" switches the gate off.',
    `input regimeOnly = "${REGIME_KIND[o.regime]}" options "trend-up", "trend-down", "ranging", "noise", "any" "Only take signals while the market is in this regime"`,
    'let fzRegimeOk = regimeOnly == "any" or regime.kind() == regimeOnly',
    '',
  ]
  let lastInput = -1
  lines.forEach((l, i) => { if (/^\s*input\s/.test(l)) lastInput = i })
  const at = lastInput >= 0 ? lastInput + 1 : (() => { let k = 0; while (k < lines.length && (/^\s*#/.test(lines[k]) || !lines[k].trim())) k++; return k })()
  lines.splice(at, 0, ...block)
  let signalLines = 0
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(call|put)\s+when\s+(.+)$/.exec(lines[i])
    if (!m) continue
    const k = m[3].indexOf('#')
    const code = k >= 0 ? m[3].slice(0, k) : m[3], comment = k >= 0 ? m[3].slice(k) : ''
    lines[i] = `${m[1]}${m[2]} when (${code.trim()}) and fzRegimeOk${comment ? `  ${comment}` : ''}`
    signalLines++
  }
  if (o.decls && !baked.hadExpiry) lines.push('', `expiry = ${o.expiryMin ?? 1}  # fuzz lab: the expiry this setting was measured at`)
  const head = o.header.map((l) => (l ? `# ${l}` : '#'))
  return { script: [...head, '', ...lines].join('\n').replace(/\n{4,}/g, '\n\n\n') + '\n', signalLines }
}
