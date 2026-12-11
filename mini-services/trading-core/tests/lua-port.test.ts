// Mirrors, formula for formula, the arithmetic of the IQ Option Lua scripts (kalman_ou_bands / kalman_ou_z / kagi_overlay) and checks it against the engine.
import { describe, it, expect } from 'bun:test'
import { ouSeries } from '../src/analytics/kalman'
import { kagiOverlay } from '../src/analytics/kagi'

function series(n: number, seed = 7) { let s = seed; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002 + Math.sin(i / 25) * 0.0004; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c }
  return o }

function luaOu(c: any[], w: number, k: number, obs: number) {
  const n = c.length, close = c.map((x) => x.close)
  const out = { z: Array(n).fill(NaN), theta: Array(n).fill(NaN), up: Array(n).fill(NaN), lo: Array(n).fill(NaN), xh: Array(n).fill(NaN) }
  let xh = NaN, P = NaN
  for (let t = w; t < n; t++) {
    let SX = 0, SY = 0, SXX = 0, SXY = 0, SYY = 0, hi = -Infinity, lw = Infinity
    for (let j = t - w + 1; j <= t; j++) { const a = close[j - 1], b = close[j]; SX += a; SY += b; SXX += a * a; SXY += a * b; SYY += b * b }
    for (let j = t - w; j <= t; j++) { hi = Math.max(hi, close[j]); lw = Math.min(lw, close[j]) }
    const m = w, den = m * SXX - SX * SX
    const B = den === 0 ? 1 : (m * SXY - SX * SY) / den
    const A = (SY - B * SX) / m
    const ybar = SY / m
    const ssRes = SYY + m * A * A + B * B * SXX - 2 * A * SY - 2 * B * SXY + 2 * A * B * SX
    const se = m > 2 ? (Math.max(ssRes, 0) / (m - 2)) ** 0.5 : 0
    let phi = B; if (phi < 0.01) phi = 0.01; if (phi > 0.9995) phi = 0.9995
    let theta = Math.abs(1 - B) < 0.002 ? ybar : A / (1 - B)
    if (theta < lw * 0.25) theta = lw * 0.25; if (theta > hi * 1.75) theta = hi * 1.75
    let d = 1 - phi * phi; if (d < 1e-6) d = 1e-6
    const seq = se / d ** 0.5
    const Q = Math.max(se * se, 1e-18), R = Math.max(obs * Q, 1e-18)
    let x1 = xh, P1 = P
    if (!Number.isFinite(x1)) { x1 = close[t - 1]; P1 = Math.max(seq * seq, 1e-18) }
    const xp = theta + phi * (x1 - theta), Pp = phi * phi * P1 + Q, K = Pp / (Pp + R)
    xh = xp + K * (close[t] - xp); P = Pp * (1 - K)
    out.xh[t] = xh; out.theta[t] = theta; out.up[t] = theta + k * seq; out.lo[t] = theta - k * seq
    out.z[t] = seq > 1e-12 ? Math.max(-12, Math.min(12, (close[t] - theta) / seq)) : 0
  }
  return out
}

describe('Lua scripts: arithmetic matches the engine', () => {
  it('Kalman OU bands and Z', () => {
    const c = series(700, 4), w = 120
    const ref = ouSeries(c, w, 2, 0.5), mine = luaOu(c, w, 2, 0.5)
    let worst = 0
    for (let i = w; i < c.length; i++) for (const [a, b] of [[ref.theta[i], mine.theta[i]], [ref.upper[i], mine.up[i]], [ref.lower[i], mine.lo[i]], [ref.filtered[i], mine.xh[i]], [ref.z[i], mine.z[i]]]) worst = Math.max(worst, Math.abs(a - b) / (Math.abs(a) + 1e-9))
    console.log('worst relative difference', worst)
    expect(worst).toBeLessThan(1e-6)
  })
  it('Kagi overlay state machine', () => {
    const c = series(400, 9), rev = 0.0009
    let dir = 1, ext = c[c.length - 300].close
    const w = c.slice(-300)
    for (let i = 1; i < w.length; i++) { const x = w[i].close; if (dir === 1) { if (x >= ext) ext = x; else if (ext - x >= rev) { dir = -1; ext = x } } else if (x <= ext) ext = x; else if (x - ext >= rev) { dir = 1; ext = x } }
    const ref = kagiOverlay(c, { reversal: rev })
    expect(ref.price).toBeCloseTo(ext, 12); expect(ref.dir).toBe(dir)
  })
})
