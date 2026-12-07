// Fuzz Lab -> "base strategy + extra indicator filter" search.
// After the input / parameter search has ranked the strategy's own settings, the best few ("bases") are taken as they are and the lab asks one more question:
// does keeping a base signal ONLY when some other indicator agrees (fired the same direction within the last N bars) make the holdout better?
// Same honesty rules as everything else in the lab: ranked on the training slice, carried to the unseen holdout with a Wilson bound widened for the number carried,
// folds must both clear breakeven, and a filter that does not beat its own base on the holdout can never be "survives".
// Each kept combination can get a replica script: the base script (inputs baked) + the filter written as `input`s + `fxCall / fxPut` gating every signal line.
import type { Candle } from '../types'
import type { MslInputDecl, MslInputValue } from './strategylang'
import { computeDir, mkCtx, generateComponents, ALL_FAMILIES, wilsonLowZ, normInv, jaccard, pct, type Component } from './fuzzlab'
import { part } from './fuzzlab-msl'
import { bakeLines } from './fuzzlab-tune'

export interface ComboTrade { index: number; win: boolean; dir: 'call' | 'put' }
interface Stat { trades: number; wins: number }
const WINDOWS = [1, 3, 6]

export interface ComboReport {
  rank: number
  /** rank of the base setting (in `top`) this filter extends */
  baseRank: number
  filter: { label: string; family: string; params: Record<string, number | string>; mode: string; window: number }
  verdict: 'survives' | 'borderline' | 'does-not-survive'
  verdictWhy: string
  train: { trades: number; winRate: number | null; low95: number | null }
  holdout: { trades: number; winRate: number | null; low95: number | null; lowDeflated: number | null; folds: (number | null)[] }
  all: { trades: number; wins: number; winRate: number | null }
  /** the base setting alone, on the same holdout */
  base: { holdoutTrades: number; holdoutWinRate: number | null }
  /** holdout win rate of the combination minus the base's */
  lift: number | null
  /** share of the base's holdout trades the filter keeps */
  keptShare: number | null
  candidates: number
  script?: { script: string; verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null; signalLines: number; error?: string }
}

export interface ComboBase { rank: number; e: number; raw: ComboTrade[] }
export interface ComboOpts {
  payout: number; keep: number; minTrainTrades: number; minHoldoutTrades: number
  /** how many filters to report per base */
  perBase?: number
  budgetMs: number
  thin?: number
}
export interface SearchOut { combos: ComboReport[]; tried: number; stoppedEarly: boolean; componentsTried: number; keptByBase: Map<number, { comp: Component; window: number; trades: ComboTrade[] }[]> }

const oneAtATime = (a: ComboTrade[], e: number): ComboTrade[] => { const out: ComboTrade[] = []; let busy = -1; for (const x of a) { if (x.index <= busy) continue; out.push(x); busy = x.index + e - 1 } return out }
const st = (a: ComboTrade[], a0: number, a1: number): Stat => { let t = 0, w = 0; for (const x of a) if (x.index >= a0 && x.index < a1) { t++; if (x.win) w++ } return { trades: t, wins: w } }

/** the base's signals that survive "component fired the same direction within `window` bars up to and including the signal bar" (same semantics as the multi-part search) */
function keepSignals(raw: ComboTrade[], lastUp: Int32Array, lastDn: Int32Array, window: number): ComboTrade[] {
  const out: ComboTrade[] = []
  for (const t of raw) {
    const last = t.dir === 'call' ? lastUp[t.index] : lastDn[t.index]
    if (last >= 0 && t.index - last <= window - 1) out.push(t)
  }
  return out
}

export async function searchFilters(
  candles: Candle[], bases: ComboBase[], win: { lo: number; split: number; hi: number }, opt: ComboOpts,
  hooks: { yieldNow?: () => Promise<void>; cancelled?: () => boolean } = {},
): Promise<SearchOut> {
  const n = candles.length
  const { lo, split, hi } = win
  const mid = split + Math.floor((hi - split) / 2)
  const be = 1 / (1 + opt.payout)
  const yieldNow = hooks.yieldNow ?? (async () => {})
  const cancelled = hooks.cancelled ?? (() => false)
  const comps = generateComponents({ families: ALL_FAMILIES, thin: opt.thin ?? 2 }).filter((c) => c.family !== 'lab' && !(c.family === 'fractal' && c.params.how === 'break'))
  const cx = mkCtx(candles)
  const t0 = Date.now()
  interface Cand { ci: number; w: number; low: number; train: Stat }
  const cands: Cand[][] = bases.map(() => [])
  const baseRaw = bases.map((b) => b.raw.filter((t) => t.index >= lo && t.index < hi))
  const lastUp = new Int32Array(n), lastDn = new Int32Array(n)
  let tried = 0, done = 0, stoppedEarly = false
  for (let ci = 0; ci < comps.length; ci++) {
    if (cancelled()) break
    if (Date.now() - t0 > opt.budgetMs) { stoppedEarly = true; break }
    const dir = computeDir(cx, comps[ci])
    let up = -1, dn = -1
    for (let i = 0; i < n; i++) { if (dir[i] === 1) up = i; else if (dir[i] === -1) dn = i; lastUp[i] = up; lastDn[i] = dn }
    for (let bi = 0; bi < bases.length; bi++) {
      for (const w of WINDOWS) {
        const kept = oneAtATime(keepSignals(baseRaw[bi], lastUp, lastDn, w), bases[bi].e)
        tried++
        const train = st(kept, lo, split)
        if (train.trades < opt.minTrainTrades) continue
        const low = wilsonLowZ(train.wins, train.trades, 1.96)
        if (low !== null) cands[bi].push({ ci, w, low, train })
      }
    }
    done++
    if (done % 20 === 0) await yieldNow()
    // free the per-component caches of the cheap-to-recompute indicators when the cache grows large
    if (cx.maCache.size > 200) cx.maCache.clear()
  }
  const out: ComboReport[] = []
  const keptByBase = new Map<number, { comp: Component; window: number; trades: ComboTrade[] }[]>()
  const perBase = opt.perBase ?? 3
  for (let bi = 0; bi < bases.length; bi++) {
    const b = bases[bi]
    const baseTr = oneAtATime(b.raw, b.e)
    const baseHold = st(baseTr, split, hi)
    const baseHoldWr = baseHold.trades ? baseHold.wins / baseHold.trades : null
    const eligible = cands[bi].sort((a, c) => c.low - a.low)
    if (!eligible.length) continue
    const K = Math.min(opt.keep, eligible.length)
    const zDef = normInv(1 - 0.05 / Math.max(1, K))
    const scored: { c: Cand; trades: ComboTrade[]; hold: Stat; folds: (number | null)[]; score: number }[] = []
    for (const c of eligible.slice(0, K)) {
      const dir = computeDir(cx, comps[c.ci])
      let up = -1, dn = -1
      for (let i = 0; i < n; i++) { if (dir[i] === 1) up = i; else if (dir[i] === -1) dn = i; lastUp[i] = up; lastDn[i] = dn }
      const trades = oneAtATime(keepSignals(b.raw, lastUp, lastDn, c.w), b.e)
      const hold = st(trades, split, hi), f1 = st(trades, split, mid), f2 = st(trades, mid, hi)
      const fr = (q: Stat) => (q.trades >= 5 ? q.wins / q.trades : null)
      scored.push({ c, trades, hold, folds: [fr(f1), fr(f2)], score: hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(hold.wins, hold.trades, zDef) ?? -1 : -1 })
    }
    scored.sort((a, c) => c.score - a.score || (c.hold.wins / Math.max(1, c.hold.trades)) - (a.hold.wins / Math.max(1, a.hold.trades)))
    const picked: typeof scored = []
    for (const x of scored) {
      if (picked.length >= perBase) break
      const idx = x.trades.map((t) => t.index)
      if (picked.some((p) => jaccard(p.trades.map((t) => t.index), idx) >= 0.6)) continue
      picked.push(x)
    }
    keptByBase.set(b.rank, picked.map((x) => ({ comp: comps[x.c.ci], window: x.c.w, trades: x.trades })))
    picked.forEach((x, i) => {
      const comp = comps[x.c.ci]
      const hw = x.hold.trades ? x.hold.wins / x.hold.trades : null
      const low95 = wilsonLowZ(x.hold.wins, x.hold.trades, 1.96)
      const lowDef = x.hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(x.hold.wins, x.hold.trades, zDef) : null
      const foldsOk = x.folds.every((f) => f === null || f >= be), foldsSeen = x.folds.some((f) => f !== null)
      const beatsBase = hw !== null && baseHoldWr !== null && hw > baseHoldWr
      let verdict: ComboReport['verdict'] = 'does-not-survive', why: string
      if (x.hold.trades < opt.minHoldoutTrades) why = `only ${x.hold.trades} holdout trades once the filter is applied (need ${opt.minHoldoutTrades})`
      else if (lowDef !== null && lowDef > be && foldsOk && foldsSeen && beatsBase) { verdict = 'survives'; why = `holdout lower bound ${pct(lowDef)} (widened for ${K} filters carried) clears breakeven ${pct(be)}, both holdout halves clear it, and it beats the base setting alone (${pct(hw)} vs ${pct(baseHoldWr)})` }
      else if (low95 !== null && low95 > be && beatsBase) { verdict = 'borderline'; why = `clears breakeven at plain 95% (${pct(low95)}) but not once ${K} filters carried and both halves are accounted for` }
      else if (!beatsBase) why = `does not beat the base setting alone on the holdout (${pct(hw)} vs ${pct(baseHoldWr)}) - the filter only removes trades`
      else why = `holdout win rate ${pct(hw)} on ${x.hold.trades} trades; lower bound ${pct(low95)} does not clear breakeven ${pct(be)}`
      const wins = x.trades.filter((t) => t.win).length
      out.push({
        rank: out.length + 1, baseRank: b.rank,
        filter: { label: comp.label, family: comp.family, params: comp.params, mode: comp.mode, window: x.c.w },
        verdict, verdictWhy: why,
        train: { trades: x.c.train.trades, winRate: x.c.train.trades ? x.c.train.wins / x.c.train.trades : null, low95: wilsonLowZ(x.c.train.wins, x.c.train.trades, 1.96) },
        holdout: { trades: x.hold.trades, winRate: hw, low95, lowDeflated: lowDef, folds: x.folds },
        all: { trades: x.trades.length, wins, winRate: x.trades.length ? wins / x.trades.length : null },
        base: { holdoutTrades: baseHold.trades, holdoutWinRate: baseHoldWr },
        lift: hw !== null && baseHoldWr !== null ? hw - baseHoldWr : null,
        keptShare: baseHold.trades ? x.hold.trades / baseHold.trades : null,
        candidates: eligible.length,
      })
      void i
    })
  }
  return { combos: out, tried, stoppedEarly, componentsTried: done, keptByBase }
}

/** the base script (inputs and expiry baked in) + the extra filter as inputs, gating every `call when` / `put when` line */
export function composeComboScript(o: { script: string; decls: MslInputDecl[]; inputs: Record<string, MslInputValue>; expiryMin: number; comp: Component; window: number; header: string[] }): { script: string; signalLines: number } {
  const { lines, hadExpiry } = bakeLines(o.script, o.decls, o.inputs, o.expiryMin)
  const p = part(o.comp, 'fx', 'fz_b')
  const block = [
    '',
    '# ---- extra filter (added by the Fuzz Lab) ----',
    `# ${o.comp.label.replace(' (fade)', '')}: a base signal is kept only when this indicator fired the SAME direction within the last fxWithin bars (the signal bar counts).`,
    'input fxOn = true "Require the extra filter (off = the base strategy alone)"',
    `input fxMode = "${o.comp.mode}" options "follow", "fade" "Filter indicator: follow it or fade it"`,
    ...p.inputs,
    `input fxWithin = ${o.window} min 1 max 10 "The filter must have fired within this many bars (counting the signal bar)"`,
    ...p.lets,
    'var fxRawCall = false', 'var fxRawPut = false', 'fxRawCall = false', 'fxRawPut = false',
    'for fz_b = 0 to fxWithin - 1',
    `  if ${p.call}`, '    fxRawCall = true', '  end',
    `  if ${p.put}`, '    fxRawPut = true', '  end',
    'end',
    'let fxCall = (not fxOn) or (fxMode == "fade" and fxRawPut) or (fxMode != "fade" and fxRawCall)',
    'let fxPut = (not fxOn) or (fxMode == "fade" and fxRawCall) or (fxMode != "fade" and fxRawPut)',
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
    // keep a trailing comment out of the parenthesis
    const k = m[3].indexOf('#')
    const code = k >= 0 ? m[3].slice(0, k) : m[3], comment = k >= 0 ? m[3].slice(k) : ''
    lines[i] = `${m[1]}${m[2]} when (${code.trim()}) and ${m[2] === 'call' ? 'fxCall' : 'fxPut'}${comment ? `  ${comment}` : ''}`
    signalLines++
  }
  if (!hadExpiry) lines.push('', `expiry = ${o.expiryMin}  # fuzz lab: the expiry this setting was measured at`)
  const head = o.header.map((l) => (l ? `# ${l}` : '#'))
  return { script: [...head, '', ...lines].join('\n').replace(/\n{4,}/g, '\n\n\n') + '\n', signalLines }
}
