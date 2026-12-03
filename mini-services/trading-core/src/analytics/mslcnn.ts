// IQAIR//OS - a small 1-D convolutional network for the MSL `cnn.*` namespace. Pure TypeScript on Float64Array: NO framework, written the way
// a numpy-only CNN is (explicit conv1d / relu / maxpool / dense / sigmoid with hand-derived backprop and Adam), then wired into MSL.
//
// WHAT IT DOES: reads the last `window` closed bars as channels and learns P(close[t + horizon] > close[t]).
//   basic channels (4):  0 log return (z-scored in the window)   1 bar range / window mean range   2 body / range (-1..+1)   3 close position in the bar (-1 low .. +1 high)
//   extra channels (+4): 4 volume / window mean volume - 1 (0 on a flat feed)   5-6 hour of day as sin / cos   7 trend: close vs its own 20-bar mean, in window-sigma units
// Every channel is normalised INSIDE its own window, so the network sees shape, not price level.
// Architecture: conv1d(ch -> F, k5) relu - maxpool(2) - conv1d(F -> F, k3) relu - [global mean | global max | last position] (3F) - dense(1) - sigmoid.
//
// MODES (the 5th number every cnn.* method takes):
//   0  basic    this pair's series only (the last ~240 bars), 4 channels, one net
//   1  deep     this pair's DEEP history from the kernel (up to 1200 bars), 8 channels, an ensemble of 3 nets with different seeds (probabilities averaged)
//   2  pooled   deep + up to 7 peer pairs of the same class (real / OTC) on the same timeframe: ONE shared model per timeframe, so a panel fits once for the whole universe
//
// CAUSAL AND HONEST BY CONSTRUCTION:
//  - it trains only on samples whose label (the close `horizon` bars later) is already known at the evaluated bar, and bars after that bar are cut from every source;
//  - the newest 20% of the samples (by TIME, across all sources) are HELD OUT: `valAcc` is the accuracy on bars the weights never saw, and `pValue` is the one-sided
//    binomial chance of doing that well by luck on a coin flip; `honest` = pValue <= 0.05 on >= 30 held-out bars (not a bare accuracy cut-off: on ~50 bars 55% happens by luck about a third of the time);
//  - `ece` = expected calibration error of the held-out probabilities (does "60% up" really mean ~60%?);
//  - weights are re-fit from fixed seeds every `refit` bars (not warm-started), so a held-out number is never contaminated by older fits;
//  - between refits the same weights are reused (cheap, still causal: they were fit on strictly earlier data).
// A small net is a PATTERN FITTER with high variance. Judge it by pValue + valN + ece, and confirm any edge in Walk-Forward before trusting it. No I/O.

export const CNN_FILTERS = 8
const K1 = 5
const K2 = 3

export interface CnnConfig { horizon: number; window: number; epochs: number; refit: number; mode: number }
export const CNN_DEFAULTS: CnnConfig = { horizon: 1, window: 32, epochs: 10, refit: 25, mode: 0 }
const chOf = (c: CnnConfig): number => (c.mode >= 1 ? 8 : 4)
const lookbackOf = (c: CnnConfig): number => c.window + (c.mode >= 1 ? 20 : 0)
export function cnnMinBars(c: CnnConfig): number { return lookbackOf(c) + c.horizon + 60 }

export interface CnnBars { time: number[]; open: number[]; high: number[]; low: number[]; close: number[]; volume?: number[] }

/** what the kernel supplies for the deep / pooled modes (set by plugins/metastrategy.ts); absent = those modes fall back to the evaluated series */
export interface CnnHistory {
  /** the last `limit` CLOSED bars of `asset` on that spacing with time <= untilSec (so a replay of an older bar asks for the past, not the latest) */
  candles(asset: string, spacingSec: number, limit: number, untilSec: number): CnnBars | null
  /** up to n OPEN pairs of the same class (real / OTC) as `asset`, a stable order that does not depend on `asset` itself, so every pair of a class shares one pool */
  peers(asset: string, spacingSec: number, n: number): string[]
}
let history: CnnHistory | null = null
export function setCnnHistory(h: CnnHistory | null): void { history = h }

// ---- numpy-style helpers ----------------------------------------------------------------------------------------------------------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
function randn(rng: () => number): number { const u = Math.max(rng(), 1e-12), v = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) }

/** conv1d, valid padding. inp [cin][L] flat, w [cout][cin][k] flat, out [cout][L-k+1] flat */
function conv1d(inp: Float64Array, cin: number, L: number, w: Float64Array, b: Float64Array, cout: number, k: number): Float64Array {
  const Lo = L - k + 1
  const out = new Float64Array(cout * Lo)
  for (let o = 0; o < cout; o++) {
    for (let t = 0; t < Lo; t++) {
      let s = b[o]
      for (let i = 0; i < cin; i++) {
        const wb = (o * cin + i) * k, ib = i * L + t
        for (let j = 0; j < k; j++) s += w[wb + j] * inp[ib + j]
      }
      out[o * Lo + t] = s
    }
  }
  return out
}

export interface CnnModel {
  W1: Float64Array; b1: Float64Array; W2: Float64Array; b2: Float64Array; Wd: Float64Array; bd: Float64Array
  win: number; ch: number
}

export function initModel(win: number, seed: number, ch = 4): CnnModel {
  const rng = mulberry32(seed)
  const he = (n: number, fanIn: number) => { const a = new Float64Array(n); const sd = Math.sqrt(2 / fanIn); for (let i = 0; i < n; i++) a[i] = randn(rng) * sd; return a }
  return {
    win, ch,
    W1: he(CNN_FILTERS * ch * K1, ch * K1), b1: new Float64Array(CNN_FILTERS),
    W2: he(CNN_FILTERS * CNN_FILTERS * K2, CNN_FILTERS * K2), b2: new Float64Array(CNN_FILTERS),
    Wd: he(3 * CNN_FILTERS, 3 * CNN_FILTERS), bd: new Float64Array(1),
  }
}

interface Cache { x: Float64Array; z1: Float64Array; p1: Float64Array; i1: Int32Array; z2: Float64Array; feat: Float64Array; am: Int32Array; L1: number; L1p: number; L2: number; p: number }

export function forward(m: CnnModel, x: Float64Array): Cache {
  const L = m.win, F = CNN_FILTERS
  const z1 = conv1d(x, m.ch, L, m.W1, m.b1, F, K1)
  const L1 = L - K1 + 1
  const a1 = new Float64Array(z1.length)
  for (let i = 0; i < z1.length; i++) a1[i] = z1[i] > 0 ? z1[i] : 0
  const L1p = Math.floor(L1 / 2)
  const p1 = new Float64Array(F * L1p), i1 = new Int32Array(F * L1p)
  for (let c = 0; c < F; c++) for (let t = 0; t < L1p; t++) {
    const u = a1[c * L1 + 2 * t], v = a1[c * L1 + 2 * t + 1]
    if (v > u) { p1[c * L1p + t] = v; i1[c * L1p + t] = 2 * t + 1 } else { p1[c * L1p + t] = u; i1[c * L1p + t] = 2 * t }
  }
  const z2 = conv1d(p1, F, L1p, m.W2, m.b2, F, K2)
  const L2 = L1p - K2 + 1
  const feat = new Float64Array(3 * F), am = new Int32Array(F)
  for (let f = 0; f < F; f++) {
    let s = 0, mx = -Infinity, mi = 0
    for (let t = 0; t < L2; t++) { const v = z2[f * L2 + t] > 0 ? z2[f * L2 + t] : 0; s += v; if (v > mx) { mx = v; mi = t } }
    feat[f] = s / L2; feat[F + f] = mx; am[f] = mi
    feat[2 * F + f] = z2[f * L2 + L2 - 1] > 0 ? z2[f * L2 + L2 - 1] : 0 // the newest position keeps the 'what just happened' signal pooling would erase
  }
  let z = m.bd[0]
  for (let i = 0; i < 3 * F; i++) z += m.Wd[i] * feat[i]
  return { x, z1, p1, i1, z2, feat, am, L1, L1p, L2, p: 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z)))) }
}

interface Grad { W1: Float64Array; b1: Float64Array; W2: Float64Array; b2: Float64Array; Wd: Float64Array; bd: Float64Array }
export const newGrad = (m: CnnModel): Grad => ({ W1: new Float64Array(m.W1.length), b1: new Float64Array(m.b1.length), W2: new Float64Array(m.W2.length), b2: new Float64Array(m.b2.length), Wd: new Float64Array(m.Wd.length), bd: new Float64Array(1) })

/** accumulate d(BCE)/d(params) for one sample into g (dz = p - y at the sigmoid) */
export function backward(m: CnnModel, c: Cache, y: number, g: Grad): void {
  const F = CNN_FILTERS, { L1, L1p, L2 } = c
  const dz = c.p - y
  const dfeat = new Float64Array(3 * F)
  for (let i = 0; i < 3 * F; i++) { g.Wd[i] += dz * c.feat[i]; dfeat[i] = dz * m.Wd[i] }
  g.bd[0] += dz
  const dz2 = new Float64Array(F * L2)
  for (let f = 0; f < F; f++) for (let t = 0; t < L2; t++) {
    if (c.z2[f * L2 + t] <= 0) continue
    dz2[f * L2 + t] = dfeat[f] / L2 + (t === c.am[f] ? dfeat[F + f] : 0) + (t === L2 - 1 ? dfeat[2 * F + f] : 0)
  }
  const dp1 = new Float64Array(F * L1p)
  for (let o = 0; o < F; o++) for (let t = 0; t < L2; t++) {
    const d = dz2[o * L2 + t]
    if (d === 0) continue
    g.b2[o] += d
    for (let i = 0; i < F; i++) {
      const wb = (o * F + i) * K2, ib = i * L1p + t
      for (let j = 0; j < K2; j++) { g.W2[wb + j] += d * c.p1[ib + j]; dp1[ib + j] += d * m.W2[wb + j] }
    }
  }
  const dz1 = new Float64Array(F * L1)
  for (let ch = 0; ch < F; ch++) for (let t = 0; t < L1p; t++) {
    const idx = c.i1[ch * L1p + t]
    if (c.z1[ch * L1 + idx] > 0) dz1[ch * L1 + idx] += dp1[ch * L1p + t]
  }
  const L = m.win
  for (let o = 0; o < F; o++) for (let t = 0; t < L1; t++) {
    const d = dz1[o * L1 + t]
    if (d === 0) continue
    g.b1[o] += d
    for (let i = 0; i < m.ch; i++) {
      const wb = (o * m.ch + i) * K1, ib = i * L + t
      for (let j = 0; j < K1; j++) g.W1[wb + j] += d * c.x[ib + j]
    }
  }
}

class Adam {
  private mo: Float64Array[]; private ve: Float64Array[]; private t = 0
  constructor(private params: Float64Array[], private lr = 0.01, private decay = 1e-3) { this.mo = params.map((p) => new Float64Array(p.length)); this.ve = params.map((p) => new Float64Array(p.length)) }
  step(grads: Float64Array[], scale: number): void {
    this.t++
    const b1 = 0.9, b2 = 0.999, c1 = 1 - Math.pow(b1, this.t), c2 = 1 - Math.pow(b2, this.t)
    for (let k = 0; k < this.params.length; k++) {
      const p = this.params[k], g = grads[k], m = this.mo[k], v = this.ve[k]
      for (let i = 0; i < p.length; i++) {
        const gi = g[i] * scale + this.decay * p[i]
        m[i] = b1 * m[i] + (1 - b1) * gi; v[i] = b2 * v[i] + (1 - b2) * gi * gi
        p[i] -= this.lr * (m[i] / c1) / (Math.sqrt(v[i] / c2) + 1e-8)
      }
    }
  }
}

// ---- features ---------------------------------------------------------------------------------------------------------------------------
/** the [ch][window] input ending at bar t (inclusive); needs t >= window (+20 for the 8-channel set: the trend channel looks 20 bars before the window) */
export function features(b: CnnBars, t: number, win: number, ch = 4): Float64Array {
  const x = new Float64Array(ch * win)
  const rets = new Float64Array(win), rng = new Float64Array(win)
  let mr = 0, sr = 0
  for (let k = 0; k < win; k++) {
    const i = t - win + 1 + k
    rets[k] = Math.log(Math.max(b.close[i], 1e-12) / Math.max(b.close[i - 1], 1e-12))
    rng[k] = Math.max(b.high[i] - b.low[i], 0)
    mr += rets[k]; sr += rng[k]
  }
  mr /= win; sr = Math.max(sr / win, 1e-12)
  let v = 0
  for (let k = 0; k < win; k++) v += (rets[k] - mr) * (rets[k] - mr)
  const sd = Math.max(Math.sqrt(v / win), 1e-12)
  for (let k = 0; k < win; k++) {
    const i = t - win + 1 + k
    const r = Math.max(b.high[i] - b.low[i], 1e-12)
    x[k] = (rets[k] - mr) / sd
    x[win + k] = rng[k] / sr - 1
    x[2 * win + k] = (b.close[i] - b.open[i]) / r
    x[3 * win + k] = ((b.close[i] - b.low[i]) / r) * 2 - 1
  }
  if (ch >= 8) {
    let mv = 0
    const vol = b.volume
    if (vol) for (let k = 0; k < win; k++) mv += vol[t - win + 1 + k] || 0
    mv /= win
    for (let k = 0; k < win; k++) {
      const i = t - win + 1 + k
      x[4 * win + k] = vol && mv > 1e-12 ? Math.max(-3, Math.min(3, (vol[i] || 0) / mv - 1)) : 0
      const hr = ((b.time[i] % 86400) / 86400) * 2 * Math.PI
      x[5 * win + k] = Math.sin(hr); x[6 * win + k] = Math.cos(hr)
      let m20 = 0
      for (let q = 0; q < 20; q++) m20 += b.close[i - q]
      m20 /= 20
      x[7 * win + k] = Math.max(-6, Math.min(6, Math.log(Math.max(b.close[i], 1e-12) / Math.max(m20, 1e-12)) / (sd * Math.sqrt(20))))
    }
  }
  return x
}

// ---- statistics ---------------------------------------------------------------------------------------------------------------------------
function erfc(x: number): number {
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z)
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))))
  return x >= 0 ? r : 2 - r
}
/** one-sided chance of >= `hits` right out of `n` on a fair coin (normal approximation with continuity correction) */
export function binomP(hits: number, n: number): number {
  if (n <= 0) return 1
  const z = (hits - 0.5 - n / 2) / (Math.sqrt(n) / 2)
  return Math.max(0, Math.min(1, 0.5 * erfc(z / Math.SQRT2)))
}
export const HONEST_P = 0.05
export const HONEST_MIN_N = 30

export interface CnnFit {
  models: CnnModel[]; ch: number; win: number
  valAcc: number; valN: number; trainN: number; loss: number; pValue: number; ece: number
  fitTime: number
}

interface Sample { time: number; x: Float64Array; y: number }

function gather(src: CnnBars, cfg: CnnConfig, cap: number, out: Sample[]): void {
  const n = src.close.length, W = cfg.window, H = cfg.horizon, ch = chOf(cfg)
  const hi = n - 1 - H
  const lo = Math.max(lookbackOf(cfg), hi - cap + 1)
  for (let t = lo; t <= hi; t++) {
    const d = src.close[t + H] - src.close[t]
    if (d === 0) continue
    out.push({ time: src.time[t], x: features(src, t, W, ch), y: d > 0 ? 1 : 0 })
  }
}

/** fit an ensemble on samples drawn from every source; the newest 20% (by time) are held out */
export function fitCnn(sources: CnnBars | CnnBars[], cfg: CnnConfig, seed: number, cap = 240, members = 1): CnnFit | null {
  const srcs = Array.isArray(sources) ? sources : [sources]
  const W = cfg.window, ch = chOf(cfg)
  const all: Sample[] = []
  for (const s of srcs) gather(s, cfg, cap, all)
  if (all.length < 50) return null
  all.sort((a, b) => a.time - b.time)
  const nVal = Math.max(10, Math.floor(all.length * 0.2)), nTr = all.length - nVal
  // keep the whole job near a fixed cost: ~24k sample-passes in total across the ensemble
  const epochs = Math.max(3, Math.min(cfg.epochs, Math.floor(24000 / (nTr * members))))
  const BATCH = 16
  const models: CnnModel[] = []
  let loss = 0
  for (let mi = 0; mi < members; mi++) {
    const sd = (seed + mi * 7919) >>> 0
    const model = initModel(W, sd, ch)
    const adam = new Adam([model.W1, model.b1, model.W2, model.b2, model.Wd, model.bd])
    const rng = mulberry32(sd ^ 0x9e3779b9)
    const order = Array.from({ length: nTr }, (_, i) => i)
    for (let ep = 0; ep < epochs; ep++) {
      for (let i = nTr - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const tmp = order[i]; order[i] = order[j]; order[j] = tmp }
      loss = 0
      for (let s = 0; s < nTr; s += BATCH) {
        const g = newGrad(model)
        const end = Math.min(nTr, s + BATCH)
        for (let q = s; q < end; q++) {
          const idx = order[q], c = forward(model, all[idx].x), y = all[idx].y
          loss += -(y * Math.log(Math.max(c.p, 1e-9)) + (1 - y) * Math.log(Math.max(1 - c.p, 1e-9)))
          backward(model, c, y, g)
        }
        adam.step([g.W1, g.b1, g.W2, g.b2, g.Wd, g.bd], 1 / (end - s))
      }
      loss /= nTr
    }
    models.push(model)
  }
  // held-out evaluation of the ENSEMBLE (mean probability) + calibration
  let hit = 0
  const bins = Array.from({ length: 5 }, () => ({ n: 0, p: 0, y: 0 }))
  for (let q = nTr; q < all.length; q++) {
    let p = 0
    for (const m of models) p += forward(m, all[q].x).p
    p /= models.length
    if ((p >= 0.5 ? 1 : 0) === all[q].y) hit++
    const bi = Math.min(4, Math.floor(p * 5)); bins[bi].n++; bins[bi].p += p; bins[bi].y += all[q].y
  }
  let ece = 0
  for (const b of bins) if (b.n) ece += (b.n / nVal) * Math.abs(b.y / b.n - b.p / b.n)
  const lastTime = Math.max(...srcs.map((s) => s.time[s.time.length - 1]))
  return { models, ch, win: W, valAcc: hit / nVal, valN: nVal, trainN: nTr, loss, pValue: binomP(hit, nVal), ece, fitTime: lastTime }
}

export function predictCnn(fit: CnnFit, b: CnnBars): number {
  const n = b.close.length
  const x = features(b, n - 1, fit.win, fit.ch)
  let p = 0
  for (const m of fit.models) p += forward(m, x).p
  return p / fit.models.length
}

// ---- reading (cache, deep / pooled data) ----------------------------------------------------------------------------------------------
function cutAt(b: CnnBars, cutoff: number): CnnBars {
  let lo = 0, hi = b.time.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (b.time[mid] <= cutoff) lo = mid + 1; else hi = mid }
  if (lo === b.time.length) return b
  const cut = <T,>(a: T[]) => a.slice(0, lo)
  return { time: cut(b.time), open: cut(b.open), high: cut(b.high), low: cut(b.low), close: cut(b.close), ...(b.volume ? { volume: cut(b.volume) } : {}) }
}

interface Entry { fit: CnnFit; anchors: { t: number; c: number }[] }
const cache = new Map<string, Entry[]>() // newest first, a few per key so `sig.*` replays (older bars) reuse an earlier fit instead of thrashing the live one
const KEEP = 6
function seedOf(s: string): number { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) } return h >>> 0 }

export interface CnnRead { fit: CnnFit; prob: number; age: number; refit: boolean; mode: number; sources: number }

const MEMBERS = 3, DEEP_BARS = 1200, POOL_BARS = 400, POOL_PEERS = 7 // pool = up to 8 pairs x 400 bars

/** the model for this series: reuse a cached fit that is younger than `refit` bars, was fit on strictly earlier data, and still matches - else fit again */
export function readCnn(asset: string, own: CnnBars, cfg: CnnConfig): CnnRead | null {
  const n = own.close.length
  if (n < cnnMinBars(cfg)) return null
  const sp = n > 1 ? own.time[n - 1] - own.time[n - 2] : 60
  const lastT = own.time[n - 1]
  const pooledLive = cfg.mode >= 2 && !!history
  // the pooled model belongs to the timeframe, not to one pair; everything else is per pair
  const peerList = pooledLive ? history!.peers(asset, sp, POOL_PEERS + 1) : [] // the same class-wide list for every pair of a class, so one shared fit serves them all
  const sig = pooledLive
    ? `pool|${sp}|${cfg.horizon}|${cfg.window}|${cfg.epochs}|${[...peerList].sort().join(',')}`
    : `${asset}|${sp}|${cfg.mode}|${cfg.horizon}|${cfg.window}|${cfg.epochs}`
  const list = cache.get(sig) ?? []
  const at = (t: number): number => { for (let i = n - 1; i >= Math.max(0, n - 400); i--) { if (own.time[i] === t) return i; if (own.time[i] < t) break } return -1 }
  let best: { e: Entry; age: number } | null = null
  for (const e of list) {
    if (e.fit.fitTime > lastT) continue // fit on data newer than this bar: a replay going back in time must not use it
    const age = Math.round((lastT - e.fit.fitTime) / sp)
    if (age >= cfg.refit || (best && age >= best.age)) continue
    if (!pooledLive) {
      const idx = at(e.fit.fitTime)
      if (idx < 0) continue
      if (!e.anchors.every((a) => { const j = at(a.t); return j >= 0 && Math.abs(own.close[j] - a.c) < 1e-12 })) continue
    }
    best = { e, age }
  }
  if (best) return { fit: best.e.fit, prob: predictCnn(best.e.fit, own), age: best.age, refit: false, mode: cfg.mode, sources: 1 }
  // fit again, from data cut at this bar
  const srcs: CnnBars[] = []
  let cap = 240
  const members = cfg.mode >= 1 ? MEMBERS : 1
  if (cfg.mode >= 1 && history) {
    cap = pooledLive ? POOL_BARS : DEEP_BARS
    for (const nm of pooledLive ? peerList : [asset]) {
      const b = history.candles(nm, sp, cap + lookbackOf(cfg) + cfg.horizon + 5, lastT)
      if (b && b.close.length >= cnnMinBars(cfg)) srcs.push(cutAt(b, lastT))
    }
  }
  if (!srcs.length) srcs.push(own) // no kernel history (tests, a replay without stored candles): train on the evaluated series itself
  const fit = fitCnn(srcs, cfg, seedOf(sig), cap, members)
  if (!fit) return null
  fit.fitTime = lastT
  const pick = [n - 1, n - 11, n - 31].filter((i) => i >= 0)
  list.unshift({ fit, anchors: pick.map((i) => ({ t: own.time[i], c: own.close[i] })) })
  if (list.length > KEEP) list.length = KEEP
  cache.delete(sig); cache.set(sig, list)
  if (cache.size > 300) { const first = cache.keys().next().value; if (first !== undefined) cache.delete(first) }
  return { fit, prob: predictCnn(fit, own), age: 0, refit: true, mode: cfg.mode, sources: srcs.length }
}

export function clearCnnCache(): void { cache.clear() }
