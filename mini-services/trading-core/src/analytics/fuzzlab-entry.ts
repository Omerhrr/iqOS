// Fuzz Lab -> "entry rules" search: the two entry rules the MSL now has, tried on top of the best settings.
//   confirm k : after a signal wait k bars; every one of them must close in the signal's direction, beyond the signal bar's close; the trade is taken at the close of bar i+k.
//   gate g    : take a signal only when the last g signals (settled by then, same expiry) ALL won - the `sig.won(g)` rule, counted on this pair's own signal stream.
// Same honesty rules as the extra-filter search: ranked on the training slice, carried to the unseen holdout with a Wilson bound widened for the number tried,
// both halves must clear breakeven, and a rule that does not beat the base alone on the holdout can never be "survives".
import type { Candle } from '../types'
import { wilsonLowZ, normInv, pct } from './fuzzlab'
import type { ComboBase, ComboTrade } from './fuzzlab-combo'

export interface EntryModReport {
  rank: number
  baseRank: number
  confirm: number
  gate: number
  verdict: 'survives' | 'borderline' | 'does-not-survive'
  verdictWhy: string
  train: { trades: number; winRate: number | null; low95: number | null }
  holdout: { trades: number; winRate: number | null; low95: number | null; lowDeflated: number | null; folds: (number | null)[] }
  all: { trades: number; wins: number; winRate: number | null }
  base: { holdoutTrades: number; holdoutWinRate: number | null }
  lift: number | null
  keptShare: number | null
  candidates: number
  script?: { script: string; verified: { match: boolean; searchTrades: number; scriptTrades: number; searchWins: number; scriptWins: number } | null; signalLines: number; error?: string }
}

const CONFIRMS = [0, 1, 2, 3], GATES = [0, 1, 2, 3]
interface Stat { trades: number; wins: number }
const st = (a: ComboTrade[], a0: number, a1: number): Stat => { let t = 0, w = 0; for (const x of a) if (x.index >= a0 && x.index < a1) { t++; if (x.win) w++ } return { trades: t, wins: w } }
const oneAtATime = (a: ComboTrade[], e: number): ComboTrade[] => { const out: ComboTrade[] = []; let busy = -1; for (const x of a) { if (x.index <= busy) continue; out.push(x); busy = x.index + e - 1 } return out }

/** the signal stream after the entry rules, BEFORE one-at-a-time thinning (that is the stream sig.won() judges), then thinned */
export function applyEntryRules(candles: Candle[], raw: ComboTrade[], e: number, confirm: number, gate: number): { stream: ComboTrade[]; trades: ComboTrade[] } {
  const n = candles.length
  const stream: ComboTrade[] = []
  for (const t of raw) {
    const d = t.dir === 'call' ? 1 : -1, c0 = candles[t.index].close
    let ok = true
    for (let j = 1; j <= confirm && ok; j++) { const c = candles[t.index + j]; if (!c || (c.close - c0) * d <= 0) ok = false }
    if (!ok) continue
    const idx = t.index + confirm
    if (idx + e > n - 1) continue
    stream.push({ index: idx, dir: t.dir, win: (candles[idx + e].close - candles[idx].close) * d > 0 })
  }
  stream.sort((a, b) => a.index - b.index)
  if (gate <= 0) return { stream, trades: oneAtATime(stream, e) }
  const kept: ComboTrade[] = []
  let settledTo = 0 // stream[0..settledTo) are settled by the current entry
  const hist: boolean[] = []
  for (let k = 0; k < stream.length; k++) {
    const s = stream[k]
    while (settledTo < k && stream[settledTo].index + e <= s.index) { hist.push(stream[settledTo].win); settledTo++ }
    // `hist` is in stream order; settlement is monotone because expiry is fixed
    if (hist.length >= gate && hist.slice(-gate).every(Boolean)) kept.push(s)
  }
  return { stream, trades: oneAtATime(kept, e) }
}

export function searchEntryRules(candles: Candle[], bases: ComboBase[], win: { lo: number; split: number; hi: number }, opt: { payout: number; keep: number; minTrainTrades: number; minHoldoutTrades: number; perBase?: number }): { reports: EntryModReport[]; kept: Map<string, ComboTrade[]>; tried: number } {
  const { lo, split, hi } = win
  const mid = split + Math.floor((hi - split) / 2)
  const be = 1 / (1 + opt.payout)
  const out: EntryModReport[] = []
  const kept = new Map<string, ComboTrade[]>()
  let tried = 0
  for (const b of bases) {
    const baseTr = oneAtATime(b.raw, b.e)
    const baseHold = st(baseTr, split, hi)
    const baseWr = baseHold.trades ? baseHold.wins / baseHold.trades : null
    const cand: { c: number; g: number; trades: ComboTrade[]; train: Stat; hold: Stat; folds: (number | null)[]; low: number }[] = []
    for (const c of CONFIRMS) for (const g of GATES) {
      if (c === 0 && g === 0) continue
      tried++
      const { trades } = applyEntryRules(candles, b.raw, b.e, c, g)
      const train = st(trades, lo, split)
      if (train.trades < opt.minTrainTrades) continue
      const f1 = st(trades, split, mid), f2 = st(trades, mid, hi), fr = (q: Stat) => (q.trades >= 5 ? q.wins / q.trades : null)
      cand.push({ c, g, trades, train, hold: st(trades, split, hi), folds: [fr(f1), fr(f2)], low: wilsonLowZ(train.wins, train.trades, 1.96) ?? -1 })
    }
    if (!cand.length) continue
    cand.sort((a, d) => d.low - a.low)
    const K = cand.length
    const zDef = normInv(1 - 0.05 / Math.max(1, K))
    const scored = cand.map((x) => ({ x, score: x.hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(x.hold.wins, x.hold.trades, zDef) ?? -1 : -1 }))
    scored.sort((a, d) => d.score - a.score || (d.x.hold.wins / Math.max(1, d.x.hold.trades)) - (a.x.hold.wins / Math.max(1, a.x.hold.trades)))
    for (const { x } of scored.slice(0, opt.perBase ?? 3)) {
      const hw = x.hold.trades ? x.hold.wins / x.hold.trades : null
      const low95 = wilsonLowZ(x.hold.wins, x.hold.trades, 1.96)
      const lowDef = x.hold.trades >= opt.minHoldoutTrades ? wilsonLowZ(x.hold.wins, x.hold.trades, zDef) : null
      const foldsOk = x.folds.every((f) => f === null || f >= be), foldsSeen = x.folds.some((f) => f !== null)
      const beats = hw !== null && baseWr !== null && hw > baseWr
      let verdict: EntryModReport['verdict'] = 'does-not-survive', why: string
      if (x.hold.trades < opt.minHoldoutTrades) why = `only ${x.hold.trades} holdout trades once the rule is applied (need ${opt.minHoldoutTrades})`
      else if (lowDef !== null && lowDef > be && foldsOk && foldsSeen && beats) { verdict = 'survives'; why = `holdout lower bound ${pct(lowDef)} (widened for ${K} rule combinations) clears breakeven ${pct(be)}, both halves hold, and it beats the base alone (${pct(hw)} vs ${pct(baseWr)})` }
      else if (low95 !== null && low95 > be && beats) { verdict = 'borderline'; why = `clears breakeven at plain 95% (${pct(low95)}) but not once ${K} rule combinations were tried and both halves are accounted for` }
      else if (!beats) why = `does not beat the base setting alone on the holdout (${pct(hw)} vs ${pct(baseWr)}) - the rule only removes trades`
      else why = `holdout win rate ${pct(hw)} on ${x.hold.trades} trades; lower bound ${pct(low95)} does not clear breakeven ${pct(be)}`
      const wins = x.trades.filter((t) => t.win).length
      out.push({
        rank: out.length + 1, baseRank: b.rank, confirm: x.c, gate: x.g, verdict, verdictWhy: why,
        train: { trades: x.train.trades, winRate: x.train.trades ? x.train.wins / x.train.trades : null, low95: wilsonLowZ(x.train.wins, x.train.trades, 1.96) },
        holdout: { trades: x.hold.trades, winRate: hw, low95, lowDeflated: lowDef, folds: x.folds },
        all: { trades: x.trades.length, wins, winRate: x.trades.length ? wins / x.trades.length : null },
        base: { holdoutTrades: baseHold.trades, holdoutWinRate: baseWr },
        lift: hw !== null && baseWr !== null ? hw - baseWr : null,
        keptShare: baseHold.trades ? x.hold.trades / baseHold.trades : null,
        candidates: K,
      })
      kept.set(`${b.rank}:${x.c}:${x.g}`, x.trades)
    }
  }
  return { reports: out, kept, tried }
}

/** gate-only replica: every `call when` / `put when` line gets `and sig.won(g, lookback)` (confirm waits cannot be bolted onto an arbitrary script, so those have no replica) */
export function gateScript(script: string, gate: number, header: string[]): { script: string; signalLines: number } {
  const lines = script.split('\n')
  let signalLines = 0
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(call|put)\s+when\s+(.+)$/.exec(lines[i])
    if (!m) continue
    const k = m[3].indexOf('#')
    const code = k >= 0 ? m[3].slice(0, k) : m[3], comment = k >= 0 ? m[3].slice(k) : ''
    lines[i] = `${m[1]}${m[2]} when (${code.trim()}) and sig.won(${gate}, 600)${comment ? `  ${comment}` : ''}`
    signalLines++
  }
  return { script: [...header.map((l) => (l ? `# ${l}` : '#')), '', ...lines].join('\n'), signalLines }
}
