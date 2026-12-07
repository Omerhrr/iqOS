// IQAIR//OS - ENTRY TIMING: how long an option REALLY runs, and when to send the order so it runs exactly as long as wanted.
// THE BROKER'S RULE (read from the iqair library's expiration.py and confirmed by the 1:30 / 1:40 behaviour): a turbo/binary (1-5 min) option expires on a MINUTE BOUNDARY. A boundary only counts if it
// is MORE than 30 s after the order lands; the broker then offers the next five boundaries and the library takes the one closest to duration x 60 s. So with "1 min" requested:
//   order lands at :00..:29  -> expires at the next :00   -> runs 31..60 s       order lands at :30..:59 -> expires one boundary later -> runs 61..90 s (a "1 min" trade can become 1:29)
// and nothing shorter than ~30 s exists. All of it is a function of the BROKER's second, which is why this file never reads a clock: pass in `arrivalMs` (broker clock) and get the truth.
export const BOUNDARY_MS = 60_000
export const BROKER_MIN_REMAIN_SEC = 30 // the broker needs MORE than this between the order and the boundary

export interface Predicted { expiryMs: number; remainingSec: number; boundaryJumped: boolean }
/** what the broker's own rule gives for a nominal `minutes` order that lands at `arrivalMs` (broker clock) - exactly the iqair library's pick */
export function predictNominal(arrivalMs: number, minutes: number): Predicted {
  const sec = Math.floor(arrivalMs / 1000)
  const floorMin = sec - (sec % 60)
  const first = floorMin + 60 - sec > BROKER_MIN_REMAIN_SEC ? floorMin + 60 : floorMin + 120
  let best = first, bestD = Infinity
  for (let k = 0; k < 5; k++) { const e = first + k * 60; const d = Math.abs(e - sec - 60 * minutes); if (d < bestD) { bestD = d; best = e } }
  return { expiryMs: best * 1000, remainingSec: best - sec, boundaryJumped: first !== floorMin + 60 }
}
/** how long a "1 min" order would run if it landed at `arrivalMs` (seconds) - the number to watch */
export function runsIf(arrivalMs: number, minutes: number): number { return predictNominal(arrivalMs, minutes).remainingSec }

export interface EntryTimingConfig {
  /** 'off' = leave the broker's nominal rule alone (only predict and log); 'wait' = hold the order until it can run exactly `wantSec` */
  mode: 'off' | 'wait'
  /** seconds the trade should REALLY run; 0 = the requested expiry (minutes x 60) */
  wantSec: number
  /** accepted deviation either way, seconds */
  tolSec: number
  /** never hold an order longer than this */
  maxWaitSec: number
  /** what to do when the window is further away than maxWaitSec */
  onTooLong: 'reject' | 'nominal'
  /** the broker floor plus a safety margin: no plan runs shorter than this (the broker silently bumps an order that lands too close to a boundary to the NEXT one) */
  minRemainSec: number
}
export const DEFAULT_ENTRY_TIMING: EntryTimingConfig = { mode: 'off', wantSec: 0, tolSec: 2, maxWaitSec: 75, onTooLong: 'reject', minRemainSec: 31 }
export function normalizeEntryTiming(c: Partial<EntryTimingConfig> | undefined, base: EntryTimingConfig = DEFAULT_ENTRY_TIMING): EntryTimingConfig {
  const n = (v: unknown, d: number, lo: number, hi: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)
  return {
    mode: c?.mode === 'wait' ? 'wait' : c?.mode === 'off' ? 'off' : base.mode,
    wantSec: n(c?.wantSec, base.wantSec, 0, 300),
    tolSec: n(c?.tolSec, base.tolSec, 0, 30),
    maxWaitSec: n(c?.maxWaitSec, base.maxWaitSec, 0, 85),
    onTooLong: c?.onTooLong === 'nominal' ? 'nominal' : c?.onTooLong === 'reject' ? 'reject' : base.onTooLong,
    minRemainSec: n(c?.minRemainSec, base.minRemainSec, 31, 120),
  }
}

export interface EntryPlan {
  ok: boolean
  reason?: string
  /** broker-clock ms at which the order must LEAVE */
  sendAtMs: number
  /** broker-clock ms the order lands (sendAt + lead) */
  arrivalMs: number
  /** the boundary the option will expire on (ms, broker clock) */
  expiryMs: number
  /** how long it will actually run when it lands (s) */
  runSec: number
  waitMs: number
  /** the length that was asked for after the floor was applied */
  wantSec: number
  clamped: boolean
}
/** Plan the order: the earliest moment at/after `nowMs` (broker clock) at which an order sent so it lands `leadMs` later runs `wantSec` +- tolSec. `minutes` is the nominal length requested (used when cfg.wantSec is 0). */
export function planEntry(nowMs: number, cfg: EntryTimingConfig, minutes: number, leadMs: number): EntryPlan {
  const rawWant = cfg.wantSec > 0 ? cfg.wantSec : minutes * 60
  const want = Math.max(rawWant, cfg.minRemainSec + 1)
  const clamped = want !== rawWant
  const fail = (reason: string): EntryPlan => ({ ok: false, reason, sendAtMs: nowMs, arrivalMs: nowMs + leadMs, expiryMs: 0, runSec: 0, waitMs: 0, wantSec: want, clamped })
  if (want + cfg.tolSec > 5 * 60) return fail(`a ${Math.round(want)} s run is beyond the 1-5 minute fast-option range - this timing planner covers 31-300 s`)
  const lo = Math.max(cfg.minRemainSec, want - cfg.tolSec), hi = want + cfg.tolSec
  const arrNow = nowMs + leadMs
  // boundaries (broker clock) ascending, starting at the first one that is still far enough away
  let b = Math.ceil((arrNow + cfg.minRemainSec * 1000) / BOUNDARY_MS) * BOUNDARY_MS
  for (let k = 0; k < 8; k++, b += BOUNDARY_MS) {
    const ideal = b - want * 1000 - leadMs // the order leaves here and lands exactly `want` before the boundary
    const runNow = (b - arrNow) / 1000
    if (runNow >= lo && runNow <= hi) return { ok: true, sendAtMs: nowMs, arrivalMs: arrNow, expiryMs: b, runSec: Math.round(runNow * 10) / 10, waitMs: 0, wantSec: want, clamped }
    if (ideal > nowMs) return { ok: true, sendAtMs: ideal, arrivalMs: ideal + leadMs, expiryMs: b, runSec: want, waitMs: ideal - nowMs, wantSec: want, clamped }
    // this boundary is already too close for the wanted length - try the next one
  }
  return fail('no entry window found')
}
/** seconds until the broker's clock reaches `sendAtMs` (never negative) - helper for the executor and for `timing.entryIn()` */
export const waitSeconds = (p: EntryPlan): number => Math.max(0, p.waitMs / 1000)
export function describePlan(p: EntryPlan): string {
  if (!p.ok) return `no entry plan: ${p.reason}`
  const s = Math.floor(p.arrivalMs / 1000) % 60
  return `${p.waitMs > 50 ? `wait ${(p.waitMs / 1000).toFixed(1)} s, then ` : ''}send so it lands at :${String(s).padStart(2, '0')} and runs ${p.runSec} s${p.clamped ? ` (asked for less than the ${Math.round(p.wantSec - 1)} s floor - raised to ${Math.round(p.wantSec)} s)` : ''}`
}
