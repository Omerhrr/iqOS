// IQAIR//OS - PAIR LEAD / LAG (`xp.*` in MSL): how ONE named partner pair leads or lags THIS pair, on timestamp-aligned closed bars.
// Built to answer "can I trade US2000 off EURUSD (or the reverse)?" with numbers a script can read and a backtest can replay:
//   * the lagged cross-correlation profile  corr(rP[t-k], rA[t])  for k = -maxLag..+maxLag   (k > 0: the PARTNER leads this pair by k bars; k < 0: this pair leads the partner)
//   * the best partner->self and self->partner link, which direction clearly dominates, and whether the sign and strength hold in BOTH halves of the window
//   * the partner's latest return as a z-score and what it implies for this pair's NEXT bar (expected = rho * trigZ, in this pair's sigma units)
//   * a conditional table: "when the partner's bar moved >= thr sigma, how often did this pair move the implied way `lag` bars later, over the next h bars?" with a Wilson bound.
// Causal by construction (only closed bars; the trigger for this pair's next bar is a partner bar that is already closed). Everything is IN-SAMPLE over the window it is
// given - a description of the recent past, not a forecast; the conditional hit rates are the thing to judge it by, and only with their sample size.
import type { Candle } from '../types'

export const PAIR_MIN_RETURNS = 120
export interface LagStat { lag: number; rho: number; z: number }
export interface PairLead {
  n: number
  sigSelf: number
  sigPartner: number
  rho0: number
  lags: LagStat[]
  /** partner -> self: best lag in 1..maxLag by |z| */
  partnerLead: LagStat
  /** self -> partner: best lag in 1..maxLag by |z| */
  selfLead: LagStat
  leader: 'partner' | 'self' | 'none'
  /** the chosen leader's best link: same sign and >= 2 standard errors in BOTH halves of the window */
  stable: boolean
  /** partner's closed-bar returns / sigma, newest last (aligned to `selfRet`) */
  partnerZ: number[]
  selfZ: number[]
}

/** timestamp-aligned close arrays of two candle lists (only bars present in both) */
export function alignCloses(a: Candle[], p: Candle[]): { times: number[]; a: number[]; p: number[] } {
  const pm = new Map<number, number>()
  for (const c of p) pm.set(c.time, c.close)
  const times: number[] = [], av: number[] = [], pv: number[] = []
  for (const c of a) {
    const q = pm.get(c.time)
    if (q !== undefined && c.close > 0 && q > 0) { times.push(c.time); av.push(c.close); pv.push(q) }
  }
  return { times, a: av, p: pv }
}

function rets(x: number[]): number[] {
  const r: number[] = []
  for (let i = 1; i < x.length; i++) r.push(Math.log(x[i] / x[i - 1]))
  return r
}
function meanStd(x: number[]): { m: number; s: number } {
  let m = 0
  for (const v of x) m += v
  m /= x.length || 1
  let q = 0
  for (const v of x) q += (v - m) * (v - m)
  return { m, s: Math.sqrt(q / Math.max(1, x.length - 1)) }
}
/** Pearson correlation of x[i-shift] vs y[i] over the common range (shift >= 0), returns rho and the pair count */
function lagCorr(x: number[], y: number[], shift: number, from = 0, to = y.length): { rho: number; n: number } {
  const lo = Math.max(from, shift), hi = to
  const n = hi - lo
  if (n < 20) return { rho: 0, n: Math.max(0, n) }
  let sx = 0, sy = 0
  for (let i = lo; i < hi; i++) { sx += x[i - shift]; sy += y[i] }
  const mx = sx / n, my = sy / n
  let sxx = 0, syy = 0, sxy = 0
  for (let i = lo; i < hi; i++) { const dx = x[i - shift] - mx, dy = y[i] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy }
  return { rho: sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0, n }
}

export function pairLead(a: Candle[], p: Candle[], opts: { maxLag?: number; zCut?: number; dominance?: number } = {}): PairLead | null {
  const al = alignCloses(a, p)
  const ra = rets(al.a), rp = rets(al.p)
  const N = ra.length
  if (N < PAIR_MIN_RETURNS) return null
  const maxLag = Math.max(1, Math.min(12, Math.round(opts.maxLag ?? 6)))
  const zCut = opts.zCut ?? 3.5 // 2 directions x maxLag lags are tested for ONE pair; ~3.5 se keeps a chance link rare without needing the 4.5 the whole-universe board uses
  const dom = opts.dominance ?? 1.5
  const A = meanStd(ra), P = meanStd(rp)
  if (!(A.s > 0) || !(P.s > 0)) return null
  const lags: LagStat[] = []
  for (let k = -maxLag; k <= maxLag; k++) {
    const c = k >= 0 ? lagCorr(rp, ra, k) : lagCorr(ra, rp, -k)
    lags.push({ lag: k, rho: c.rho, z: c.rho * Math.sqrt(Math.max(0, c.n)) })
  }
  const best = (sign: 1 | -1): LagStat => {
    let b: LagStat = { lag: sign, rho: 0, z: 0 }
    for (const l of lags) if (Math.sign(l.lag) === sign && Math.abs(l.z) > Math.abs(b.z)) b = l
    return { ...b, lag: Math.abs(b.lag) }
  }
  const partnerLead = best(1), selfLead = best(-1)
  const zp = Math.abs(partnerLead.z), zs = Math.abs(selfLead.z)
  let leader: PairLead['leader'] = 'none'
  if (zp >= zCut && zp >= dom * zs) leader = 'partner'
  else if (zs >= zCut && zs >= dom * zp) leader = 'self'
  let stable = false
  if (leader !== 'none') {
    const lk = leader === 'partner' ? partnerLead : selfLead
    const mid = Math.floor(N / 2)
    const f = (from: number, to: number) => (leader === 'partner' ? lagCorr(rp, ra, lk.lag, from, to) : lagCorr(ra, rp, lk.lag, from, to))
    const h1 = f(0, mid), h2 = f(mid, N)
    const ok = (h: { rho: number; n: number }) => Math.sign(h.rho) === Math.sign(lk.rho) && Math.abs(h.rho) * Math.sqrt(h.n) >= 2
    stable = ok(h1) && ok(h2)
  }
  return {
    n: N, sigSelf: A.s, sigPartner: P.s, rho0: lagCorr(rp, ra, 0).rho, lags,
    partnerLead, selfLead, leader, stable,
    partnerZ: rp.map((v) => (v - P.m) / P.s), selfZ: ra.map((v) => (v - A.m) / A.s),
  }
}

export interface CondStat { trades: number; hits: number; hitRate: number; wilsonLow: number; meanSigma: number; recentTrades: number; recentHitRate: number }
function wilsonLow(w: number, n: number): number {
  if (n <= 0) return 0
  const z = 1.96, ph = w / n
  return (ph + (z * z) / (2 * n) - z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)
}
/**
 * Conditional edge of "partner moved >= thr sigma -> this pair moves the implied way": for every partner bar s with |zP[s]| >= thr, the implied direction is
 * sign(zP[s]) * sign(rho at `lag`) and this pair's response is its summed return over bars s+lag .. s+lag+h-1 (its first bar AFTER the partner's bar when lag = 1).
 * hitRate excludes exact-zero responses; meanSigma is the average response in this pair's sigma, signed with the implied direction (> 0 = followed through).
 * `recent*` = the same over the most recent 40% of the events, to see whether the effect is fading.
 */
export function conditionalEdge(pl: PairLead, lag: number, thr: number, h: number): CondStat {
  const L = Math.max(1, Math.round(lag)), H = Math.max(1, Math.round(h))
  const rhoLag = pl.lags.find((l) => l.lag === L)?.rho ?? 0
  const sgn = rhoLag >= 0 ? 1 : -1
  const ev: Array<{ hit: 0 | 1 | -1; move: number }> = []
  const N = pl.partnerZ.length
  for (let s = 0; s + L + H - 1 < N; s++) {
    const z = pl.partnerZ[s]
    if (Math.abs(z) < thr) continue
    let resp = 0
    for (let j = 0; j < H; j++) resp += pl.selfZ[s + L + j] // summed z of A's returns: sign + size are what matter
    const dir = Math.sign(z) * sgn
    ev.push({ hit: resp === 0 ? 0 : Math.sign(resp) === dir ? 1 : -1, move: (resp / Math.sqrt(H)) * dir })
  }
  const stat = (e: typeof ev) => {
    const w = e.filter((x) => x.hit === 1).length, l = e.filter((x) => x.hit === -1).length
    return { n: w + l, w, rate: w + l ? (w / (w + l)) * 100 : 0, mean: e.length ? e.reduce((a, x) => a + x.move, 0) / e.length : 0 }
  }
  const all = stat(ev)
  const rec = stat(ev.slice(Math.floor(ev.length * 0.6)))
  return { trades: all.n, hits: all.w, hitRate: all.rate, wilsonLow: wilsonLow(all.w, all.n) * 100, meanSigma: all.mean, recentTrades: rec.n, recentHitRate: rec.rate }
}

export interface PairSignal { lag: number; rho: number; trigZ: number; expected: number; dir: 0 | 1 | -1; ok: boolean }
/**
 * What the partner's latest closed bars say about THIS pair's next bar, using the chosen lag: the partner bar `lag` bars before the next bar is already closed.
 * expected = rho_lag * trigZ (this pair's sigma units); dir is 0 unless |trigZ| >= minTrig and |expected| >= minExp (and, with needStable, the partner is the stable leader).
 */
export function pairSignal(pl: PairLead, opts: { lag?: number; minTrig?: number; minExp?: number; needStable?: boolean } = {}): PairSignal {
  const lag = Math.max(1, Math.round(opts.lag ?? pl.partnerLead.lag))
  const rho = pl.lags.find((l) => l.lag === lag)?.rho ?? 0
  const idx = pl.partnerZ.length - lag // partner bar closed `lag` bars before this pair's next bar
  const trigZ = idx >= 0 ? pl.partnerZ[idx] : 0
  const expected = rho * trigZ
  const gate = (opts.needStable ?? true) ? pl.leader === 'partner' && pl.stable : true
  const ok = gate && Math.abs(trigZ) >= (opts.minTrig ?? 1) && Math.abs(expected) >= (opts.minExp ?? 0.3)
  return { lag, rho, trigZ, expected, dir: ok ? (expected > 0 ? 1 : -1) : 0, ok }
}
