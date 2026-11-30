// IQAIR//OS - LEAD / LAG BOARD over the WHOLE open universe (analytics/leadlagboard.ts, pure).
// The older scanner (plugins/leadlagscan.ts) only fits a hand-written roster (EURUSD -> GBPUSD ...). This one DISCOVERS the relationships: every pair of
// ACTIVE assets is cross-correlated on one timeframe at lags -L..+L, so an unlisted link (US2000 vs EURUSD, say) shows up on its own.
//  * correlated      = contemporaneous correlation (lag 0) strong enough to be real: |rho| >= minCorr and |rho|*sqrt(n) >= zCut (sign kept: negative = moves opposite)
//  * leads (A -> B)  = corr(r_A[t-k], r_B[t]) at k = 1..L, |rho|*sqrt(n) >= zCut, and clearly stronger than the same test the other way round (B leading A),
//                      with the SAME sign and enough strength in BOTH halves of the window (stable). The best k is the edge's lag in bars.
//  * signal for B    = the leader's return k-1 bars before the latest closed bar is ALREADY KNOWN when B's next bar opens, so no look-ahead:
//                      expected = rho * zLeader (in B's own sigma units); direction = sign(expected). pWin = Phi(|expected| / sqrt(1 - rho^2)) is the bivariate-normal
//                      implication - in-sample and optimistic (fat tails, drifting relationships); a live forward tracker in the service reports what actually happened.
//  * ACTIVE / not stalled = the asset is open, has most of the window, its last bar is not older than staleBars bars (vs the universe's median last bar), the last 5 returns are
//                      not all exactly zero (frozen quote) and no more than maxZeroShare of the last 60 returns are exactly zero (flat OTC feeds). Stalled assets are listed with the reason and never used.
// Closed bars only. Descriptive statistics, not a forecast.

export interface LbSeries { asset: string; times: number[]; closes: number[]; open: boolean }
export interface LbOptions { tfSec: number; nowSec: number; window?: number; maxLag?: number; zCut?: number; minCorr?: number; staleBars?: number; maxZeroShare?: number; minBars?: number; dominance?: number }
export interface LbCorr { asset: string; rho: number; n: number }
export interface LbEdge {
  leader: string; follower: string
  /** bars the follower trails the leader */
  lag: number
  /** corr(leader[t-lag], follower[t]) */
  rho: number
  /** contemporaneous corr of the two */
  rho0: number
  n: number
  /** |rho| * sqrt(n): how many standard errors from zero */
  z: number
  /** same sign and >= 2 standard errors in both halves of the window */
  stable: boolean
  /** best the OTHER way round (follower leading leader), same units */
  reverseZ: number
  /** the leader's z-scored return that is landing on the follower next */
  trigZ: number
  trigRet: number
  /** predicted follower move in its own sigma units (signed) */
  expected: number
  dir: 1 | -1 | 0
  pWin: number
  /** the leader's trigger bar is the leader's latest closed bar (k = 1) or earlier but the leader feed is current */
  fresh: boolean
}
export interface LbAsset { asset: string; active: boolean; why: string; lastTime: number; bars: number; zeroShare: number; sigma: number }
export interface LbBoard {
  ok: boolean
  error?: string
  tfSec: number
  window: number
  maxLag: number
  zCut: number
  gridEnd: number
  universe: number
  active: number
  assets: Map<string, LbAsset>
  correlated: Map<string, LbCorr[]>
  leaders: Map<string, LbEdge[]>
  followers: Map<string, LbEdge[]>
  edges: LbEdge[]
}

const finite = (x: number) => x === x && x !== Infinity && x !== -Infinity

function pearson(a: Float64Array, b: Float64Array, k: number, from: number, to: number): { rho: number; n: number } {
  // corr(a[g-k], b[g]) for g in [from, to), pairwise complete
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0
  for (let g = Math.max(from, k); g < to; g++) {
    const x = a[g - k], y = b[g]
    if (x !== x || y !== y) continue
    n++; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y
  }
  if (n < 20) return { rho: 0, n }
  const cov = sab - (sa * sb) / n, va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n
  const d = Math.sqrt(va * vb)
  return { rho: d > 1e-18 ? Math.max(-1, Math.min(1, cov / d)) : 0, n }
}
function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp((-x * x) / 2)
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return x > 0 ? 1 - p : p
}

export function computeLeadLagBoard(series: LbSeries[], o: LbOptions): LbBoard {
  const window = Math.max(60, Math.round(o.window ?? 240)), L = Math.max(1, Math.round(o.maxLag ?? 5)), zCut = o.zCut ?? 4, minCorr = o.minCorr ?? 0.3
  const staleBars = o.staleBars ?? 3, maxZero = o.maxZeroShare ?? 0.25, minBars = o.minBars ?? Math.round(window * 0.6), dom = o.dominance ?? 1.5
  const empty: LbBoard = { ok: false, tfSec: o.tfSec, window, maxLag: L, zCut, gridEnd: 0, universe: series.length, active: 0, assets: new Map(), correlated: new Map(), leaders: new Map(), followers: new Map(), edges: [] }
  const lasts = series.filter((s) => s.open && s.times.length).map((s) => s.times[s.times.length - 1]).sort((a, b) => a - b)
  if (lasts.length < 2) return { ...empty, error: 'fewer than two open assets with candles' }
  const gridEnd = lasts[Math.floor(lasts.length / 2)]
  const N = window + 1
  const gridStart = gridEnd - (N - 1) * o.tfSec
  const R = new Map<string, Float64Array>()
  const info = new Map<string, LbAsset>()
  for (const s of series) {
    const base: LbAsset = { asset: s.asset, active: false, why: '', lastTime: s.times.length ? s.times[s.times.length - 1] : 0, bars: 0, zeroShare: 0, sigma: 0 }
    info.set(s.asset, base)
    if (!s.open) { base.why = 'market closed'; continue }
    if (!s.times.length) { base.why = 'no candles'; continue }
    if (base.lastTime < gridEnd - staleBars * o.tfSec) { base.why = `last bar ${Math.round((gridEnd - base.lastTime) / o.tfSec)} bars behind the market - stalled feed`; continue }
    const px = new Float64Array(N).fill(NaN)
    for (let i = 0; i < s.times.length; i++) { const g = Math.round((s.times[i] - gridStart) / o.tfSec); if (g >= 0 && g < N && s.closes[i] > 0) px[g] = s.closes[i] }
    const r = new Float64Array(N).fill(NaN)
    let cnt = 0
    for (let g = 1; g < N; g++) if (finite(px[g]) && finite(px[g - 1])) { r[g] = Math.log(px[g] / px[g - 1]); cnt++ }
    base.bars = cnt
    if (cnt < minBars) { base.why = `only ${cnt} of ${window} bars - too little history`; continue }
    let zeros = 0, tot = 0
    for (let g = Math.max(1, N - 60); g < N; g++) if (finite(r[g])) { tot++; if (Math.abs(r[g]) < 1e-14) zeros++ }
    base.zeroShare = tot ? zeros / tot : 1
    let frozen = true
    for (let g = N - 5; g < N; g++) if (!(finite(r[g]) && Math.abs(r[g]) < 1e-14)) frozen = false
    if (frozen) { base.why = 'quote frozen (last 5 bars unchanged)'; continue }
    if (base.zeroShare > maxZero) { base.why = `flat feed (${Math.round(base.zeroShare * 100)}% of the last 60 bars unchanged)`; continue }
    let m = 0, c = 0
    for (let g = 1; g < N; g++) if (finite(r[g])) { m += r[g]; c++ }
    m /= c
    let v = 0
    for (let g = 1; g < N; g++) if (finite(r[g])) v += (r[g] - m) * (r[g] - m)
    const sd = Math.sqrt(v / Math.max(1, c - 1))
    if (!(sd > 0)) { base.why = 'no variation'; continue }
    base.sigma = sd
    base.active = true
    base.why = 'active'
    R.set(s.asset, r)
  }
  const act = [...R.keys()]
  const board: LbBoard = { ...empty, ok: true, gridEnd, active: act.length, assets: info, correlated: new Map(), leaders: new Map(), followers: new Map(), edges: [] }
  for (const a of act) { board.correlated.set(a, []); board.leaders.set(a, []); board.followers.set(a, []) }
  const half = Math.floor(N / 2)
  const mu = (r: Float64Array): number => { let m = 0, c = 0; for (let g = 1; g < N; g++) if (finite(r[g])) { m += r[g]; c++ } return c ? m / c : 0 }
  const mus = new Map(act.map((a) => [a, mu(R.get(a)!)]))
  const leaderTrig = (a: string, k: number): { ret: number; z: number } | null => {
    // the leader's return k-1 bars before the latest grid bar: the one that lands on the follower's NEXT bar
    const r = R.get(a)!, g = N - 1 - (k - 1)
    const x = r[g]
    if (!finite(x)) return null
    const sd = info.get(a)!.sigma
    return { ret: x, z: (x - mus.get(a)!) / sd }
  }
  for (let i = 0; i < act.length; i++) {
    for (let j = i + 1; j < act.length; j++) {
      const A = act[i], B = act[j], ra = R.get(A)!, rb = R.get(B)!
      const c0 = pearson(ra, rb, 0, 1, N)
      if (c0.n >= 20 && Math.abs(c0.rho) >= minCorr && Math.abs(c0.rho) * Math.sqrt(c0.n) >= zCut) {
        board.correlated.get(A)!.push({ asset: B, rho: c0.rho, n: c0.n })
        board.correlated.get(B)!.push({ asset: A, rho: c0.rho, n: c0.n })
      }
      // directional lead tests: A leads B (a[g-k] vs b[g]) and B leads A
      const best = (x: Float64Array, y: Float64Array): { k: number; rho: number; n: number; z: number } => {
        let b = { k: 0, rho: 0, n: 0, z: 0 }
        for (let k = 1; k <= L; k++) { const c = pearson(x, y, k, 1, N); const z = Math.abs(c.rho) * Math.sqrt(c.n); if (z > b.z) b = { k, rho: c.rho, n: c.n, z } }
        return b
      }
      const ab = best(ra, rb), ba = best(rb, ra)
      for (const [lead, fol, e, rev, rl, rf] of [[A, B, ab, ba, ra, rb], [B, A, ba, ab, rb, ra]] as [string, string, typeof ab, typeof ba, Float64Array, Float64Array][]) {
        if (e.k === 0 || e.z < zCut || e.z < dom * rev.z) continue
        const h1 = pearson(rl, rf, e.k, 1, half), h2 = pearson(rl, rf, e.k, half, N)
        const stable = Math.sign(h1.rho) === Math.sign(e.rho) && Math.sign(h2.rho) === Math.sign(e.rho) && Math.abs(h1.rho) * Math.sqrt(h1.n) >= 2 && Math.abs(h2.rho) * Math.sqrt(h2.n) >= 2
        const trig = leaderTrig(lead, e.k)
        const expected = trig ? e.rho * trig.z : 0
        const denom = Math.sqrt(Math.max(1e-9, 1 - e.rho * e.rho))
        const edge: LbEdge = {
          leader: lead, follower: fol, lag: e.k, rho: e.rho, rho0: pearson(rl, rf, 0, 1, N).rho, n: e.n, z: e.z, stable, reverseZ: rev.z,
          trigZ: trig ? trig.z : 0, trigRet: trig ? trig.ret : 0, expected, dir: expected > 0 ? 1 : expected < 0 ? -1 : 0, pWin: trig ? normCdf(Math.abs(expected) / denom) : 0.5, fresh: !!trig,
        }
        board.edges.push(edge)
        board.leaders.get(fol)!.push(edge)
        board.followers.get(lead)!.push(edge)
      }
    }
  }
  const byStr = (a: LbEdge, b: LbEdge) => b.z - a.z
  for (const a of act) {
    board.correlated.get(a)!.sort((x, y) => Math.abs(y.rho) - Math.abs(x.rho))
    board.leaders.get(a)!.sort(byStr)
    board.followers.get(a)!.sort(byStr)
  }
  board.edges.sort(byStr)
  return board
}
