// IQAIR//OS - a small 1-D convolutional network for the MSL `cnn.*` namespace. Pure TypeScript on Float64Array: NO framework, written the way
// a numpy-only CNN is (explicit conv1d / relu / maxpool / dense / sigmoid with hand-derived backprop and Adam), then wired into MSL.
//
// WHAT IT DOES: reads the last `window` closed bars as 4 channels, and learns P(close[t + horizon] > close[t]).
//   channel 0  log return, standardised inside the window          channel 1  bar range / window mean range
//   channel 2  body / range (-1..+1)                                channel 3  close position in the bar (-1 low .. +1 high)
// Every channel is normalised INSIDE its own window, so the network sees shape, not price level.
// Architecture: conv1d(4 -> F, k5) relu - maxpool(2) - conv1d(F -> F, k3) relu - [global mean | global max | last position] (3F) - dense(1) - sigmoid.
//
// CAUSAL AND HONEST BY CONSTRUCTION:
//  - it trains only on samples whose label (the close `horizon` bars later) is already known at the evaluated bar - never on the future;
//  - the newest 20% of those samples are HELD OUT: `valAcc` is the accuracy on bars the weights never saw;
//  - weights are re-fit from a fixed seed every `refit` bars (not warm-started), so a held-out number is never contaminated by older fits;
//  - between refits the same weights are reused (cheap, and still causal: they were fit on strictly earlier data), and a cache anchor check
//    forces a re-fit if the series is a different one (another pair, or a backtest replay that rewound).
// A small net on a few hundred bars is a PATTERN FITTER with high variance. On random data valAcc sits near 50%; judge it by valAcc + valN, and
// confirm any edge in Walk-Forward before trusting it. No I/O.

export const CNN_FILTERS = 8
export const CNN_CH = 4
const K1 = 5
const K2 = 3

export interface CnnConfig { horizon: number; window: number; epochs: number; refit: number }
export const CNN_DEFAULTS: CnnConfig = { horizon: 1, window: 32, epochs: 10, refit: 25 }
export function cnnMinBars(c: CnnConfig): number { return c.window + c.horizon + 60 }

export interface CnnBars { time: number[]; open: number[]; high: number[]; low: number[]; close: number[] }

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
  win: number
}

export function initModel(win: number, seed: number): CnnModel {
  const rng = mulberry32(seed)
  const he = (n: number, fanIn: number) => { const a = new Float64Array(n); const sd = Math.sqrt(2 / fanIn); for (let i = 0; i < n; i++) a[i] = randn(rng) * sd; return a }
  return {
    win,
    W1: he(CNN_FILTERS * CNN_CH * K1, CNN_CH * K1), b1: new Float64Array(CNN_FILTERS),
    W2: he(CNN_FILTERS * CNN_FILTERS * K2, CNN_FILTERS * K2), b2: new Float64Array(CNN_FILTERS),
    Wd: he(3 * CNN_FILTERS, 3 * CNN_FILTERS), bd: new Float64Array(1),
  }
}

interface Cache { x: Float64Array; z1: Float64Array; p1: Float64Array; i1: Int32Array; z2: Float64Array; feat: Float64Array; am: Int32Array; L1: number; L1p: number; L2: number; p: number }

export function forward(m: CnnModel, x: Float64Array): Cache {
  const L = m.win, F = CNN_FILTERS
  const z1 = conv1d(x, CNN_CH, L, m.W1, m.b1, F, K1)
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
  // global mean | global max | last position -> z2 (relu2 mask applied here)
  const dz2 = new Float64Array(F * L2)
  for (let f = 0; f < F; f++) for (let t = 0; t < L2; t++) {
    if (c.z2[f * L2 + t] <= 0) continue
    dz2[f * L2 + t] = dfeat[f] / L2 + (t === c.am[f] ? dfeat[F + f] : 0) + (t === L2 - 1 ? dfeat[2 * F + f] : 0)
  }
  // conv2 backward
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
  // maxpool backward + relu1 mask
  const dz1 = new Float64Array(F * L1)
  for (let ch = 0; ch < F; ch++) for (let t = 0; t < L1p; t++) {
    const idx = c.i1[ch * L1p + t]
    if (c.z1[ch * L1 + idx] > 0) dz1[ch * L1 + idx] += dp1[ch * L1p + t]
  }
  // conv1 backward (no input gradient needed)
  const L = m.win
  for (let o = 0; o < F; o++) for (let t = 0; t < L1; t++) {
    const d = dz1[o * L1 + t]
    if (d === 0) continue
    g.b1[o] += d
    for (let i = 0; i < CNN_CH; i++) {
      const wb = (o * CNN_CH + i) * K1, ib = i * L + t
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
/** the [CNN_CH][window] input ending at bar t (inclusive); needs t >= window (a return uses close[t-window]) */
export function features(b: CnnBars, t: number, win: number): Float64Array {
  const x = new Float64Array(CNN_CH * win)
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
  return x
}

export interface CnnFit { model: CnnModel; valAcc: number; valN: number; trainN: number; loss: number; fitTime: number; fitIndex: number }

/** fit from a fixed seed on every sample whose label is known at the last bar; newest 20% held out */
export function fitCnn(b: CnnBars, cfg: CnnConfig, seed: number, maxSamples = 240): CnnFit | null {
  const n = b.close.length, W = cfg.window, H = cfg.horizon
  const hi = n - 1 - H // last t whose label (close[t+H]) is known
  const lo = Math.max(W, hi - maxSamples + 1)
  const ts: number[] = [], ys: number[] = []
  for (let t = lo; t <= hi; t++) {
    const d = b.close[t + H] - b.close[t]
    if (d === 0) continue
    ts.push(t); ys.push(d > 0 ? 1 : 0)
  }
  if (ts.length < 50) return null
  const nVal = Math.max(10, Math.floor(ts.length * 0.2)), nTr = ts.length - nVal
  const X = ts.map((t) => features(b, t, W))
  const model = initModel(W, seed)
  const adam = new Adam([model.W1, model.b1, model.W2, model.b2, model.Wd, model.bd])
  const rng = mulberry32(seed ^ 0x9e3779b9)
  const order = Array.from({ length: nTr }, (_, i) => i)
  const BATCH = 16
  let loss = 0
  for (let ep = 0; ep < cfg.epochs; ep++) {
    for (let i = nTr - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const tmp = order[i]; order[i] = order[j]; order[j] = tmp }
    loss = 0
    for (let s = 0; s < nTr; s += BATCH) {
      const g = newGrad(model)
      const end = Math.min(nTr, s + BATCH)
      for (let q = s; q < end; q++) {
        const idx = order[q], c = forward(model, X[idx]), y = ys[idx]
        loss += -(y * Math.log(Math.max(c.p, 1e-9)) + (1 - y) * Math.log(Math.max(1 - c.p, 1e-9)))
        backward(model, c, y, g)
      }
      adam.step([g.W1, g.b1, g.W2, g.b2, g.Wd, g.bd], 1 / (end - s))
    }
    loss /= nTr
  }
  let hit = 0
  for (let q = nTr; q < ts.length; q++) { const c = forward(model, X[q]); if ((c.p >= 0.5 ? 1 : 0) === ys[q]) hit++ }
  return { model, valAcc: hit / nVal, valN: nVal, trainN: nTr, loss, fitTime: b.time[n - 1], fitIndex: n - 1 }
}

export function predictCnn(model: CnnModel, b: CnnBars): number {
  const n = b.close.length
  return forward(model, features(b, n - 1, model.win)).p
}

// ---- cache (per pair/timeframe/config) -----------------------------------------------------------------------------------------------------
interface Entry { fit: CnnFit; anchors: { t: number; c: number }[] }
const cache = new Map<string, Entry[]>() // newest first, a few per key so `sig.*` replays (older bars) reuse an earlier fit instead of thrashing the live one
const KEEP = 6

function seedOf(s: string): number { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) } return h >>> 0 }

export interface CnnRead { fit: CnnFit; prob: number; age: number; refit: boolean }

/** the model for this series: reuse a cached fit that is younger than `refit` bars, was fit on strictly earlier data of THIS series, and still matches it - else fit again */
export function readCnn(key: string, b: CnnBars, cfg: CnnConfig): CnnRead | null {
  const n = b.close.length
  if (n < cnnMinBars(cfg)) return null
  const sig = `${key}|${cfg.horizon}|${cfg.window}|${cfg.epochs}`
  const list = cache.get(sig) ?? []
  const at = (t: number): number => { for (let i = n - 1; i >= Math.max(0, n - 400); i--) { if (b.time[i] === t) return i; if (b.time[i] < t) break } return -1 }
  let best: { e: Entry; age: number } | null = null
  for (const e of list) {
    const idx = at(e.fit.fitTime)
    if (idx < 0) continue
    const age = n - 1 - idx
    if (age >= cfg.refit || (best && age >= best.age)) continue
    if (!e.anchors.every((a) => { const j = at(a.t); return j >= 0 && Math.abs(b.close[j] - a.c) < 1e-12 })) continue
    best = { e, age }
  }
  if (best) return { fit: best.e.fit, prob: predictCnn(best.e.fit.model, b), age: best.age, refit: false }
  const fit = fitCnn(b, cfg, seedOf(sig))
  if (!fit) return null
  const pick = [n - 1, n - 11, n - 31].filter((i) => i >= 0)
  list.unshift({ fit, anchors: pick.map((i) => ({ t: b.time[i], c: b.close[i] })) })
  if (list.length > KEEP) list.length = KEEP
  cache.delete(sig); cache.set(sig, list)
  if (cache.size > 300) { const first = cache.keys().next().value; if (first !== undefined) cache.delete(first) }
  return { fit, prob: predictCnn(fit.model, b), age: 0, refit: true }
}

export function clearCnnCache(): void { cache.clear() }
