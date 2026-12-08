// IQAIR//OS - Fuzz Lab: fuzz ANY indicator of the Indicator Lab (built-in registry + custom MSL indicators).
//
// The 13 hand-written families know each indicator's call/put rule. A registry indicator only exposes lines / histogram / markers, so
// the rule is DERIVED from its output shape (zero cross, line-vs-line cross, price-vs-line cross, turn, extreme re-entry, marker arrows).
//
// Safety: an indicator that repaints (its past values change when later bars arrive - pivots, swing structure, zig-zag ...) would give
// look-ahead wins, so every indicator is first recomputed on a truncated history and compared; any difference excludes it.
// Signals sit on the close of bar i using the indicator's value at i (no shift), exactly like the native families.
import type { Candle, IndicatorOutput } from '../types'
import { getIndicatorDef } from './registry'
import { bridgeField } from './strategylang'

export interface LabRule { rule: string; label: string; params: Record<string, number | string> }
export interface LabPrep { id: string; name: string; ok: boolean; why?: string; variants: Record<string, number>[]; rules: LabRule[] }

export type LabCache = Map<string, IndicatorOutput | null>
const fin = Number.isFinite
/** the name MSL's ind.builtin() gives a series of the indicator (a line's key made identifier-safe, or `hist`) */
const fieldOf = (name: string): string => (name === 'hist' ? 'hist' : bridgeField(name))

function variantsOf(id: string): Record<string, number>[] {
  const def = getIndicatorDef(id)
  if (!def) return []
  const base: Record<string, number> = {}
  for (const p of def.params) base[p.key] = p.default
  const out: Record<string, number>[] = [base]
  if (!def.params.length) return out
  for (const f of [0.6, 1.6]) {
    const v: Record<string, number> = {}
    for (const p of def.params) {
      let x = p.default * f
      const integer = Number.isInteger(p.default) && Number.isInteger(p.step ?? 1)
      if (integer) x = Math.round(x)
      x = Math.min(p.max, Math.max(p.min, x))
      v[p.key] = Number(x.toFixed(6))
    }
    if (!out.some((o) => JSON.stringify(o) === JSON.stringify(v))) out.push(v)
  }
  return out
}
export const labKey = (id: string, params: Record<string, number>) => `${id}|${JSON.stringify(params)}`

export function labCompute(candles: Candle[], id: string, params: Record<string, number>, cache: LabCache): IndicatorOutput | null {
  const k = labKey(id, params)
  if (cache.has(k)) return cache.get(k) ?? null
  let out: IndicatorOutput | null = null
  try { out = getIndicatorDef(id)?.compute(candles, params) ?? null } catch { out = null }
  cache.set(k, out)
  return out
}

/** the numeric series an output offers: every line, then the histogram */
function seriesOf(o: IndicatorOutput, n: number): { name: string; v: number[] }[] {
  const s: { name: string; v: number[] }[] = []
  for (const l of o.lines ?? []) if (l.values?.length === n) s.push({ name: l.key, v: l.values })
  if (o.hist?.values?.length === n) s.push({ name: 'hist', v: o.hist.values })
  return s.filter((x) => x.v.filter(fin).length > n * 0.3)
}

function markerDir(o: IndicatorOutput, candles: Candle[]): Int8Array {
  const n = candles.length, d = new Int8Array(n)
  if (!o.markers?.length) return d
  const at = new Map<number, number>()
  candles.forEach((c, i) => at.set(c.time, i))
  for (const m of o.markers) {
    const i = at.get(m.time)
    if (i === undefined) continue
    if (m.shape === 'arrowUp' || (m.position === 'belowBar' && m.shape !== 'arrowDown')) d[i] = 1
    else if (m.shape === 'arrowDown' || m.position === 'aboveBar') d[i] = -1
  }
  return d
}

/** does the indicator give the same past values when later bars are removed? (no repaint) */
function repaintCheck(candles: Candle[], id: string, params: Record<string, number>, full: IndicatorOutput): string | null {
  const n = candles.length
  for (const frac of [0.55, 0.72, 0.9]) {
    const m = Math.floor(n * frac)
    if (m < 200) continue
    let part: IndicatorOutput | null = null
    try { part = getIndicatorDef(id)!.compute(candles.slice(0, m), params) } catch { return 'errors on a shorter history' }
    const A = seriesOf(full, n), B = seriesOf(part, m)
    const byName = new Map(B.map((x) => [x.name, x.v]))
    for (const a of A) {
      const b = byName.get(a.name)
      if (!b) continue
      for (let i = m - 80; i < m; i++) {
        const x = a.v[i], y = b[i]
        if (fin(x) !== fin(y) || (fin(x) && Math.abs(x - y) > 1e-7 * (1 + Math.abs(x)))) return `repaints (${a.name} at bar ${i} changes when later bars arrive)`
      }
    }
    const t0 = candles[m - 80].time, t1 = candles[m - 1].time
    const mk = (o: IndicatorOutput) => (o.markers ?? []).filter((x) => x.time >= t0 && x.time <= t1).map((x) => `${x.time}${x.shape}`).sort().join(',')
    if (mk(full) !== mk(part)) return 'repaints (markers appear on past bars only once later bars arrive)'
  }
  return null
}

const q = (v: number[], p: number, upto: number): number => {
  const a = v.slice(0, upto).filter(fin).sort((x, y) => x - y)
  return a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : NaN
}

/** decide which rules an indicator supports, from its default output; excludes repainters and indicators with no usable output */
export function labPrepare(candles: Candle[], id: string, cache: LabCache, budgetMs = 2500): LabPrep {
  const def = getIndicatorDef(id)
  const base: LabPrep = { id, name: def?.name ?? id, ok: false, variants: [], rules: [] }
  if (!def) return { ...base, why: 'unknown indicator' }
  const n = candles.length
  const variants = variantsOf(id)
  const t0 = Date.now()
  const o = labCompute(candles, id, variants[0], cache)
  if (!o) return { ...base, why: 'could not compute' }
  if (Date.now() - t0 > budgetMs) return { ...base, why: `too slow (${Date.now() - t0} ms for one run)` }
  const rep = repaintCheck(candles, id, variants[0], o)
  if (rep) return { ...base, why: rep }
  const S = seriesOf(o, n)
  const rules: LabRule[] = []
  const hasMarkers = !!o.markers?.some((m) => m.shape === 'arrowUp' || m.shape === 'arrowDown')
  if (hasMarkers) rules.push({ rule: 'marker', label: 'arrow markers', params: {} })
  const split = Math.floor(n * 0.6)
  S.slice(0, 4).forEach((s, si) => {
    const fv = s.v.filter(fin)
    if (fv.length < 50) return
    const hasNeg = fv.some((x) => x < 0), hasPos = fv.some((x) => x > 0)
    if (def.pane === 'sub' && hasNeg && hasPos) rules.push({ rule: 'cross0', label: `${s.name} crosses 0`, params: { s: si, sn: fieldOf(s.name) } })
    if (def.pane === 'overlay' || (def.pane === 'sub' && si === 0)) rules.push({ rule: 'turn', label: `${s.name} turns`, params: { s: si, sn: fieldOf(s.name) } })
    if (def.pane === 'overlay' && s.name !== 'hist') rules.push({ rule: 'price', label: `price crosses ${s.name}`, params: { s: si, sn: fieldOf(s.name) } })
    if (def.pane === 'sub' && si === 0) {
      for (const pc of [0.1, 0.2]) {
        const lo = q(s.v, pc, split), hi = q(s.v, 1 - pc, split)
        if (fin(lo) && fin(hi) && hi > lo) rules.push({ rule: 'zone', label: `${s.name} re-enters from its ${Math.round(pc * 100)}% extremes`, params: { s: si, sn: fieldOf(s.name), lo, hi } })
      }
    }
  })
  for (let a = 0; a < Math.min(S.length, 3); a++) for (let b = a + 1; b < Math.min(S.length, 3); b++) {
    if (S[a].name === 'hist' || S[b].name === 'hist') continue
    rules.push({ rule: 'sig', label: `${S[a].name} crosses ${S[b].name}`, params: { a, b, an: fieldOf(S[a].name), bn: fieldOf(S[b].name) } })
  }
  if (!rules.length) return { ...base, why: 'output has no line/marker pattern the lab can turn into call/put' }
  return { id, name: def.name, ok: true, variants, rules }
}

/** per-bar direction (+1 call, -1 put, 0 none) of one rule on one parameter set, FOLLOW mode */
export function labDir(candles: Candle[], id: string, params: Record<string, number>, rule: string, rp: Record<string, number | string>, cache: LabCache): Int8Array {
  const n = candles.length, dir = new Int8Array(n)
  const o = labCompute(candles, id, params, cache)
  if (!o) return dir
  if (rule === 'marker') return markerDir(o, candles)
  const S = seriesOf(o, n)
  const closeAt = (i: number) => candles[i].close
  if (rule === 'cross0') {
    const v = S[Number(rp.s)]?.v; if (!v) return dir
    for (let i = 1; i < n; i++) { if (!fin(v[i]) || !fin(v[i - 1])) continue; if (v[i] > 0 && v[i - 1] <= 0) dir[i] = 1; else if (v[i] < 0 && v[i - 1] >= 0) dir[i] = -1 }
  } else if (rule === 'sig') {
    const a = S[Number(rp.a)]?.v, b = S[Number(rp.b)]?.v; if (!a || !b) return dir
    for (let i = 1; i < n; i++) { if (![a[i], b[i], a[i - 1], b[i - 1]].every(fin)) continue; if (a[i] > b[i] && a[i - 1] <= b[i - 1]) dir[i] = 1; else if (a[i] < b[i] && a[i - 1] >= b[i - 1]) dir[i] = -1 }
  } else if (rule === 'price') {
    const v = S[Number(rp.s)]?.v; if (!v) return dir
    for (let i = 1; i < n; i++) { if (!fin(v[i]) || !fin(v[i - 1])) continue; if (closeAt(i) > v[i] && closeAt(i - 1) <= v[i - 1]) dir[i] = 1; else if (closeAt(i) < v[i] && closeAt(i - 1) >= v[i - 1]) dir[i] = -1 }
  } else if (rule === 'turn') {
    const v = S[Number(rp.s)]?.v; if (!v) return dir
    for (let i = 2; i < n; i++) { if (![v[i], v[i - 1], v[i - 2]].every(fin)) continue; if (v[i] > v[i - 1] && v[i - 1] <= v[i - 2]) dir[i] = 1; else if (v[i] < v[i - 1] && v[i - 1] >= v[i - 2]) dir[i] = -1 }
  } else if (rule === 'zone') {
    const v = S[Number(rp.s)]?.v; if (!v) return dir
    const lo = Number(rp.lo), hi = Number(rp.hi)
    for (let i = 1; i < n; i++) { if (!fin(v[i]) || !fin(v[i - 1])) continue; if (v[i - 1] < lo && v[i] >= lo) dir[i] = 1; else if (v[i - 1] > hi && v[i] <= hi) dir[i] = -1 }
  }
  return dir
}

/** exact decimal text of a number for MSL source: never exponent notation (1e-7 does not parse), never rounded (levels must match the native run) */
export const fmtN = (x: number): string => {
  if (Number.isInteger(x)) return String(x)
  const t = String(x)
  if (!/e/i.test(t)) return t
  return x.toFixed(20).replace(/0+$/, '').replace(/\.$/, '')
}

/**
 * The MSL form of one generic Indicator Lab part: `let <tag>_L = ind.builtin("<id>", <params>)`, the series it reads, and the call / put
 * conditions of its rule, written exactly like labDir() computes them (NaN compares false in MSL, which matches labDir skipping a bar whose
 * values are not finite). `ix(n)` is the bar index n bars back from the signal bar (1 = the last closed bar), `closeAt(n)` that bar's close.
 * `asInput` (structured scripts) turns a number into a named script input; without it the numbers are written in.
 */
export function labMslCore(
  params: Record<string, number | string>,
  tag: string,
  ix: (n: number) => string,
  closeAt: (n: number) => string,
  asInput?: (key: string, v: number, lo: number, hi: number, label: string) => string,
): { lets: string[]; call: string; put: string } | null {
  const id = String(params.ind ?? '')
  const def = getIndicatorDef(id)
  if (!def) return null
  let vp: Record<string, number> = {}, rp: Record<string, number | string> = {}
  try { vp = JSON.parse(String(params.vp ?? '{}')); rp = JSON.parse(String(params.rp ?? '{}')) } catch { return null }
  const rule = String(params.rule ?? '')
  const args = def.params.map((pd) => {
    const v = Number(vp[pd.key] ?? pd.default)
    return asInput ? asInput(`p_${pd.key}`, v, pd.min, pd.max, pd.label || pd.key) : fmtN(v)
  })
  const L = `${tag}_L`
  const lets = [`let ${L} = ind.builtin("${id}"${args.length ? ', ' + args.join(', ') : ''})`]
  const have = new Set<string>()
  const ser = (field: string): string => {
    const v = `${tag}_${field}`
    if (!have.has(v)) { have.add(v); lets.push(`let ${v} = ${L}.${field}`) }
    return v
  }
  const at = (v: string, n: number) => `${v}[${ix(n)}]`
  const lvl = (key: string, v: number) => (asInput ? asInput(`${key}`, v, v - Math.abs(v) * 2 - 1, v + Math.abs(v) * 2 + 1, key === 'lo' ? 'Lower level' : 'Upper level') : fmtN(v))
  let call = 'false', put = 'false'
  if (rule === 'marker') {
    const u = ser('markUp'), d = ser('markDown')
    call = `${at(u, 1)} > 0`; put = `${at(d, 1)} > 0`
  } else if (rule === 'cross0') {
    const v = ser(String(rp.sn))
    call = `${at(v, 1)} > 0 and ${at(v, 2)} <= 0`; put = `${at(v, 1)} < 0 and ${at(v, 2)} >= 0`
  } else if (rule === 'sig') {
    const a = ser(String(rp.an)), b = ser(String(rp.bn))
    call = `${at(a, 1)} > ${at(b, 1)} and ${at(a, 2)} <= ${at(b, 2)}`; put = `${at(a, 1)} < ${at(b, 1)} and ${at(a, 2)} >= ${at(b, 2)}`
  } else if (rule === 'price') {
    const v = ser(String(rp.sn))
    call = `${closeAt(1)} > ${at(v, 1)} and ${closeAt(2)} <= ${at(v, 2)}`; put = `${closeAt(1)} < ${at(v, 1)} and ${closeAt(2)} >= ${at(v, 2)}`
  } else if (rule === 'turn') {
    const v = ser(String(rp.sn))
    call = `${at(v, 1)} > ${at(v, 2)} and ${at(v, 2)} <= ${at(v, 3)}`; put = `${at(v, 1)} < ${at(v, 2)} and ${at(v, 2)} >= ${at(v, 3)}`
  } else if (rule === 'zone') {
    const v = ser(String(rp.sn))
    const lo = lvl('lo', Number(rp.lo)), hi = lvl('hi', Number(rp.hi))
    call = `${at(v, 2)} < ${lo} and ${at(v, 1)} >= ${lo}`; put = `${at(v, 2)} > ${hi} and ${at(v, 1)} <= ${hi}`
  } else return null
  return { lets, call, put }
}
