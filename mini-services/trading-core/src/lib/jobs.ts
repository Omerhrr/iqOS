// IQAIR//OS - async job layer: the permanent fix for HTTP 524 / 504 on long routes.
//
// WHY: the kernel sits behind Cloudflare (hard limit: ~100 s without a response byte -> 524), a reverse proxy and the web container. A backtest / optimiser / walk-forward / asset
// sweep / fuzz run that is queued behind other work or simply big can exceed that, and the browser then shows an opaque "524" even though the kernel is fine and still working.
//
// HOW: a heavy POST sent with `?job=1` is answered AT ONCE with 202 {ok:true, async:true, jobId}; the same handler keeps running in the background and its would-be response (status code +
// JSON body) is stored here. The client polls GET /job?id=<jobId> (each poll is milliseconds long) until it is done and gets exactly what the route would have returned. No HTTP request ever
// waits longer than a poll, whatever the proxy chain, the queue or the job length. Heavy jobs started this way also get the long worker budget (see heavy.ts) instead of the 85 s HTTP-safe one.
//
// Memory only: jobs vanish on a kernel restart (the poll then says so), finished ones are dropped after JOB_TTL_MS. The number of RUNNING jobs is capped so a stuck client cannot pile them up.
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, unlinkSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export const JOB_TTL_MS = 30 * 60_000
export const JOB_MAX_RUNNING = 6
export const JOB_MAX_KEPT = 80

export interface JobRecord {
  id: string
  path: string
  status: 'running' | 'done'
  startedAt: number
  finishedAt: number | null
  /** the HTTP status the route would have answered with */
  code: number | null
  /** the JSON body the route would have answered with */
  data: unknown
  progress: { label: string; at: number } | null
  /** set by cancelJob(): the work is being torn down and its answer is already stored */
  cancelled?: boolean
}

// ---- disk copy: a job's record (and its answer) is written to data/jobs so a kernel restart does not lose a finished result, and a poll for a job that was RUNNING at restart says so instead of 404
// under `bun test` (NODE_ENV=test) the copy goes to the OS temp folder: a test run must never touch the kernel's real data/ folder
export const JOBS_DIR = process.env.JOBS_DIR || (process.env.NODE_ENV === 'test' ? join(tmpdir(), 'iqos-test-jobs') : join(process.cwd(), 'data', 'jobs'))
const DISK_TTL_MS = 6 * 3600_000
const DISK_MAX_BYTES = 40 * 1024 * 1024
let dirOk = false
function persist(rec: JobRecord): void {
  try {
    if (!dirOk) { mkdirSync(JOBS_DIR, { recursive: true }); dirOk = true }
    const txt = JSON.stringify(rec)
    const body = txt.length > DISK_MAX_BYTES ? JSON.stringify({ ...rec, data: { ok: false, error: 'the result was too large to keep on disk' } }) : txt
    const f = join(JOBS_DIR, `${rec.id}.json`)
    writeFileSync(`${f}.tmp`, body); renameSync(`${f}.tmp`, f)
  } catch { /* best effort: the in-memory job still works */ }
}
function loadFromDisk(id: string): JobRecord | undefined {
  if (!/^[a-z0-9]+$/i.test(id)) return undefined
  try {
    const rec = JSON.parse(readFileSync(join(JOBS_DIR, `${id}.json`), 'utf8')) as JobRecord
    if (rec.status === 'running') { // it was running when the kernel stopped: it can never finish now
      rec.status = 'done'; rec.finishedAt = Date.now(); rec.code = 500
      rec.data = { ok: false, interrupted: true, error: 'the kernel was restarted while this job was running, so it was lost. Run it again.' }
      persist(rec)
    }
    return rec
  } catch { return undefined }
}
function sweepDisk(): void {
  try {
    const now = Date.now()
    for (const f of readdirSync(JOBS_DIR)) { const fp = join(JOBS_DIR, f); try { if (now - statSync(fp).mtimeMs > DISK_TTL_MS) unlinkSync(fp) } catch { /* gone */ } }
  } catch { /* no dir yet */ }
}
sweepDisk()

const cancelHooks = new WeakMap<JobRecord, Set<() => void>>()
/** heavy.ts registers what has to be torn down (a worker thread) if this job is cancelled; returns the un-register function */
export function onJobCancel(rec: JobRecord, fn: () => void): () => void {
  let set = cancelHooks.get(rec); if (!set) { set = new Set(); cancelHooks.set(rec, set) }
  set.add(fn)
  return () => { set!.delete(fn) }
}

const jobs = new Map<string, JobRecord>()
const als = new AsyncLocalStorage<JobRecord>()
let seq = 0

/** routes that may run long. A request to one of these with ?job=1 is run as a job. Everything else ignores the flag. */
export const JOB_PATHS = new Set<string>([
  '/backtest', '/optimize', '/walkforward', '/asset_sweep', '/cfd_backtest', '/lab_backtest',
  '/meta_strategy_backtest', '/meta_strategy_backtest_walkforward', '/meta_strategy_backtest_crossasset', '/meta_strategy_test_script',
  '/msl_replay', '/replay_run', '/research_gate', '/vsk_montecarlo', '/tsk_montecarlo', '/binance/replay', '/binance/lead_report',
  // scans / research / AI routes that loop over many pairs or call a model: same job treatment, so none of them can 524
  '/msl_scan', '/lab_test_script', '/lab_learn', '/lab_relearn', '/story_study', '/chess_research', '/dao_research', '/plan_research', '/pv_scan', '/regime_scan', '/smc_scan', '/ai_vet',
])

function sweep(now = Date.now()): void {
  for (const [id, j] of jobs) if (j.status === 'done' && j.finishedAt !== null && now - j.finishedAt > JOB_TTL_MS) jobs.delete(id)
  if (jobs.size > JOB_MAX_KEPT) {
    const done = [...jobs.values()].filter((j) => j.status === 'done').sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
    for (const j of done) { if (jobs.size <= JOB_MAX_KEPT) break; jobs.delete(j.id) }
  }
}

export function runningJobs(): number { let n = 0; for (const j of jobs.values()) if (j.status === 'running') n++; return n }

/** register a job. Returns null when too many are already running (the caller answers 429 instead of queueing invisibly). */
export function createJob(path: string): JobRecord | null {
  sweep()
  if (runningJobs() >= JOB_MAX_RUNNING) return null
  const id = `j${Date.now().toString(36)}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const rec: JobRecord = { id, path, status: 'running', startedAt: Date.now(), finishedAt: null, code: null, data: null, progress: null }
  jobs.set(id, rec)
  persist(rec)
  return rec
}
export function finishJob(rec: JobRecord, code: number, data: unknown): void {
  if (rec.status === 'done') return
  rec.status = 'done'; rec.finishedAt = Date.now(); rec.code = code; rec.data = data
  persist(rec)
}
/** stop a running job: its answer becomes a 499 at once and whatever it holds (a worker thread) is torn down. A job running synchronously on the main thread cannot be interrupted mid-step; it is dropped when that step ends. */
export function cancelJob(id: string): 'cancelled' | 'not-running' | 'unknown' {
  const rec = jobs.get(id)
  if (!rec) return loadFromDisk(id) ? 'not-running' : 'unknown'
  if (rec.status !== 'running') return 'not-running'
  rec.cancelled = true
  finishJob(rec, 499, { ok: false, cancelled: true, error: 'cancelled' })
  for (const fn of cancelHooks.get(rec) ?? []) { try { fn() } catch { /* already gone */ } }
  return 'cancelled'
}
/** every job the kernel knows (memory), newest first - for a "running jobs" list */
export function listJobs() {
  sweep()
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).map((j) => ({ id: j.id, path: j.path, status: j.status, startedAt: j.startedAt, elapsedMs: (j.finishedAt ?? Date.now()) - j.startedAt, code: j.code, cancelled: Boolean(j.cancelled) }))
}
export function getJob(id: string): JobRecord | undefined {
  sweep()
  const m = jobs.get(id)
  if (m) return m
  const d = loadFromDisk(id)
  if (d) { jobs.set(d.id, d); return d }
  return undefined
}
/** run `fn` with `rec` as the current job (heavy.ts reads it to grant the long budget) */
export function withJob<T>(rec: JobRecord, fn: () => T): T { return als.run(rec, fn) }
export function currentJob(): JobRecord | undefined { return als.getStore() }
export function jobSnapshot(rec: JobRecord) {
  return { ok: true, id: rec.id, path: rec.path, status: rec.status, elapsedMs: (rec.finishedAt ?? Date.now()) - rec.startedAt, code: rec.code, data: rec.status === 'done' ? rec.data : undefined, progress: rec.progress }
}
/** make `rec` the current job for the REST of this async execution (an HTTP handler that already answered 202 and keeps working) */
export function enterJob(rec: JobRecord): void { als.enterWith(rec) }
