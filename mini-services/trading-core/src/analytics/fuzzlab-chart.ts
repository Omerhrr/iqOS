// Fuzz Lab - CHART-TYPE strategies. A chart type (Heikin Ashi, Renko, Range bars, Line Break, Kagi, Point & Figure) turns the candles into a different series
// (bricks / lines / columns); a setup here is "trade when that chart changes its mind".
//   state  = direction of the chart's latest item (brick / line / column / HA candle) as known at the CLOSE of bar i
//   cond   = the last N items all point the same way (N = 1 is a plain "the chart turned up / down")
//   signal = the FIRST bar where cond becomes true (an edge, never a level), +1 call / -1 put
// Sizes (brick / range / reversal / box) are EXPLICIT numbers = multiple x the pair's average true range, so the native search and the MSL replica
// (`configure renko.brick = ...`) build the very same chart. The engines are the platform's real ones (renko.ts, rangebars.ts, linebreak.ts, kagi.ts, pointfigure.ts,
// heikinAshiSeries); each item is stamped with the bar that COMPLETED it, so the state at bar i never sees a later bar.
import type { Candle } from '../types'
import { renkoBricks } from './renko'
import { rangeBars } from './rangebars'
import { lineBreak } from './linebreak'
import { kagi } from './kagi'
import { pointFigure } from './pointfigure'
import { heikinAshiSeries } from './chartsignals'

export type ChartKind = 'ha' | 'renko' | 'range' | 'linebreak' | 'kagi' | 'pf'
export const CHART_KINDS: { id: ChartKind; label: string; desc: string }[] = [
  { id: 'ha', label: 'Heikin Ashi', desc: 'the HA candle colour flips / N HA candles in a row the same colour' },
  { id: 'renko', label: 'Renko', desc: 'brick direction turns / N bricks in a row, brick = k x average true range' },
  { id: 'range', label: 'Range bars', desc: 'range-bar direction turns / N bars in a row, bar = k x average true range' },
  { id: 'linebreak', label: 'Line Break', desc: 'Three-Line-Break style: a new line against the trend / N lines in a row (2-5 line memory)' },
  { id: 'kagi', label: 'Kagi', desc: 'the Kagi line reverses (reversal = k x average true range)' },
  { id: 'pf', label: 'Point & Figure', desc: 'the column flips X to O or O to X (box = k x ATR, 1-3 box reversal)' },
]

/** the pair's average true range over the whole history = a scale constant for brick / box sizes (it carries no information about direction) */
export function trUnit(c: Candle[]): number {
  let s = 0, k = 0
  for (let i = 1; i < c.length; i++) { s += Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close)); k++ }
  return k ? s / k : NaN
}
export const sig6 = (x: number): number => Number(x.toPrecision(6))

interface State { state: Int8Array; run: Int32Array; cnt: Int32Array }
const cache = new WeakMap<Candle[], Map<string, State>>()

interface Item { idx: number; dir: 1 | -1 }
function build(n: number, items: Item[]): State {
  const state = new Int8Array(n), run = new Int32Array(n), cnt = new Int32Array(n)
  items.sort((a, b) => a.idx - b.idx)
  let p = 0, last = 0, r = 0, c = 0
  for (let i = 0; i < n; i++) {
    while (p < items.length && items[p].idx <= i) {
      const d = items[p].dir
      r = d === last ? r + 1 : 1
      last = d; c++; p++
    }
    state[i] = last; run[i] = r; cnt[i] = c
  }
  return { state, run, cnt }
}

/** per-bar chart state for one engine setting (cached per candle array) */
export function chartState(candles: Candle[], kind: ChartKind, p: Record<string, number | string>): State {
  let m = cache.get(candles)
  if (!m) { m = new Map(); cache.set(candles, m) }
  const key = `${kind}|${JSON.stringify(p)}`
  const hit = m.get(key)
  if (hit) return hit
  const n = candles.length
  // stamp every candle with time = index * 1000: an item's time then says exactly which bar completed it (the engines add < 1000 s of stagger for several items in one bar)
  const sc: Candle[] = candles.map((c, i) => ({ ...c, time: i * 1000 }))
  const at = (t: number) => Math.min(n - 1, Math.max(0, Math.floor(t / 1000)))
  let items: Item[] = []
  if (kind === 'ha') {
    const ha = heikinAshiSeries(sc)
    items = ha.map((c, i) => ({ idx: i, dir: (c.close >= c.open ? 1 : -1) as 1 | -1 }))
  } else if (kind === 'renko') {
    items = renkoBricks(sc, { brickSize: Number(p.size) }).bricks.map((b) => ({ idx: at(b.time), dir: b.dir }))
  } else if (kind === 'range') {
    items = rangeBars(sc, { range: Number(p.size) }).bars.map((b) => ({ idx: at(b.time), dir: b.dir }))
  } else if (kind === 'linebreak') {
    items = lineBreak(sc, { lines: Number(p.lines) }).bars.map((b) => ({ idx: at(b.time), dir: b.dir }))
  } else if (kind === 'kagi') {
    const r = kagi(sc, { reversal: Number(p.size) })
    items = [{ idx: 0, dir: 1 }, ...r.events.filter((e) => e.type === 'reversal').map((e) => ({ idx: e.index, dir: e.dir }))]
  } else if (kind === 'pf') {
    const r = pointFigure(sc, { boxSize: Number(p.size), reversalBoxes: Number(p.rev) })
    items = r.columns.map((c) => ({ idx: at(c.startTime), dir: (c.dir === 'X' ? 1 : -1) as 1 | -1 }))
  }
  const st = build(n, items)
  m.set(key, st)
  return st
}

/** +1 / -1 / 0 per bar: the first bar the "last N items agree" condition becomes true (N clipped to the items that exist so far, like MSL's series window) */
export function chartDirs(candles: Candle[], kind: ChartKind, p: Record<string, number | string>, warm = 0): Int8Array {
  const { state, run, cnt } = chartState(candles, kind, p)
  const N = Math.max(1, Math.round(Number(p.n) || 1))
  const n = candles.length
  const out = new Int8Array(n)
  const cond = (i: number, d: number) => i >= 0 && state[i] === d && cnt[i] > 0 && run[i] >= Math.min(N, cnt[i])
  for (let i = 0; i < n; i++) {
    // `streak()` memory in the replica only starts at the first evaluated bar (the warm-up bar), so a condition already standing there reads as "just became true" - the native search mirrors that
    const prevUp = i - 1 >= 0 && i !== warm && cond(i - 1, 1), prevDn = i - 1 >= 0 && i !== warm && cond(i - 1, -1)
    if (cond(i, 1) && !prevUp) out[i] = 1
    else if (cond(i, -1) && !prevDn) out[i] = -1
  }
  return out
}

export interface ChartMsl { inputs: string[]; configs: string[]; lets: string[]; call: string; put: string }
/** MSL for one chart setting. `lit` = true writes the numbers inline (flat export); false makes each an `input` named with `tag`. */
export function chartMsl(kind: ChartKind, p: Record<string, number | string>, tag: string, lit: boolean, decl?: (key: string, v: number, lo: number, hi: number, label: string) => string): ChartMsl {
  const N = Math.max(1, Math.round(Number(p.n) || 1))
  const inputs: string[] = [], configs: string[] = [], lets: string[] = []
  const v = (key: string, val: number, lo: number, hi: number, label: string): string => (lit || !decl ? String(val) : decl(key, val, lo, hi, label))
  const nv = v('n', N, 1, Math.max(6, N + 3), 'Items in a row (1 = the chart just turned)')
  let up: string, dn: string
  if (kind === 'ha') { up = `ha.streak() >= ${nv}`; dn = `ha.streak() <= -${nv}` }
  else if (kind === 'renko' || kind === 'range' || kind === 'linebreak') {
    const ns = kind === 'renko' ? 'renko' : kind === 'range' ? 'rangebars' : 'linebreak'
    if (kind === 'renko') configs.push(`configure renko.brick = ${v('size', Number(p.size), Number(p.size) * 0.3, Number(p.size) * 4, 'Brick size (price units)')}`)
    if (kind === 'range') configs.push(`configure range.range = ${v('size', Number(p.size), Number(p.size) * 0.3, Number(p.size) * 4, 'Range-bar size (price units)')}`)
    if (kind === 'linebreak') configs.push(`configure linebreak.lines = ${v('lines', Number(p.lines), 2, 10, 'Line-break memory (lines)')}`)
    const acc = kind === 'renko' ? 'bricks' : 'bars'
    up = `${ns}.${acc}(${nv}).min() > 0`; dn = `${ns}.${acc}(${nv}).max() < 0`
  } else if (kind === 'kagi') {
    configs.push(`configure kagi.reversal = ${v('size', Number(p.size), Number(p.size) * 0.3, Number(p.size) * 4, 'Kagi reversal (price units)')}`)
    up = 'kagi.direction() > 0'; dn = 'kagi.direction() < 0'
  } else {
    configs.push(`configure pf.boxSize = ${v('size', Number(p.size), Number(p.size) * 0.3, Number(p.size) * 4, 'P&F box size (price units)')}`, `configure pf.reversalBoxes = ${v('rev', Number(p.rev), 1, 10, 'P&F reversal boxes')}`)
    up = 'pf.boxes(1)[-1] > 0'; dn = 'pf.boxes(1)[-1] < 0'
  }
  lets.push(`let ${tag}_Up = ${up}`, `let ${tag}_Dn = ${dn}`, `let ${tag}_UpRun = streak(${tag}_Up)`, `let ${tag}_DnRun = streak(${tag}_Dn)`)
  return { inputs, configs, lets, call: `${tag}_Up and ${tag}_UpRun == 1`, put: `${tag}_Dn and ${tag}_DnRun == 1` }
}

/** the search grid (sizes are multiples of the pair's average true range) */
export function chartGrid(unit: number, thin = 1): { kind: ChartKind; label: string; params: Record<string, number | string> }[] {
  const out: { kind: ChartKind; label: string; params: Record<string, number | string> }[] = []
  const pick = <T,>(a: T[]): T[] => (thin === 1 ? a : a.filter((_, i) => i % thin === 0))
  if (!(unit > 0) || !Number.isFinite(unit)) return out
  for (const n of [1, 2, 3, 4]) out.push({ kind: 'ha', label: n === 1 ? 'Heikin Ashi colour flip' : `Heikin Ashi ${n} in a row`, params: { n } })
  for (const k of pick([0.5, 1, 1.5, 2, 3, 4])) for (const n of [1, 2, 3]) out.push({ kind: 'renko', label: `Renko ${k}xATR ${n === 1 ? 'turn' : `${n} bricks`}`, params: { size: sig6(unit * k), mult: k, n } })
  for (const k of pick([0.5, 1, 1.5, 2, 3])) for (const n of [1, 2, 3]) out.push({ kind: 'range', label: `Range bars ${k}xATR ${n === 1 ? 'turn' : `${n} bars`}`, params: { size: sig6(unit * k), mult: k, n } })
  for (const lines of [2, 3, 4, 5]) for (const n of [1, 2, 3]) out.push({ kind: 'linebreak', label: `Line Break ${lines}-line ${n === 1 ? 'turn' : `${n} lines`}`, params: { lines, n } })
  for (const k of pick([0.5, 1, 1.5, 2, 3])) out.push({ kind: 'kagi', label: `Kagi ${k}xATR reversal`, params: { size: sig6(unit * k), mult: k, n: 1 } })
  for (const k of pick([0.5, 1, 1.5, 2])) for (const rev of [1, 2, 3]) out.push({ kind: 'pf', label: `P&F ${k}xATR box, ${rev}-box reversal`, params: { size: sig6(unit * k), mult: k, rev, n: 1 } })
  return out
}
