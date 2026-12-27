// IQAIR//OS - main-thread side of the database worker (dbworker.ts). Writes are fire-and-forget; reads return a promise. Every method reports whether the worker took the job, so the caller
// can fall back to the old inline path if the worker could not start or died (the archive must never stop persisting just because a thread did).
export class DbWriter {
  private w: Worker | null = null
  private seq = 0
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private warned = 0
  alive = false
  /** jobs posted and not answered yet (health / backlog gauge) */
  queued = 0
  private onLog: (msg: string) => void

  constructor(private path: string, log: (msg: string) => void = () => {}) {
    this.onLog = log
    try {
      this.w = new Worker(new URL('./dbworker.ts', import.meta.url).href)
      this.w.onmessage = (e: MessageEvent) => {
        const m = e.data as { id?: number; ok: boolean; result?: unknown; error?: string; op?: string }
        if (this.queued > 0) this.queued--
        if (m.id !== undefined) {
          const p = this.pending.get(m.id)
          if (p) { this.pending.delete(m.id); clearTimeout(p.timer); if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error ?? 'database worker failed')) }
        } else if (!m.ok && Date.now() - this.warned > 60_000) { this.warned = Date.now(); this.onLog(`db worker: ${m.op ?? 'job'} failed - ${m.error}`) }
      }
      this.w.onerror = (e: ErrorEvent) => { this.die(`db worker crashed: ${e.message}`) }
      this.alive = true
      void this.call('open', { path }, 10_000).catch((err) => this.die(`db worker could not open ${path}: ${(err as Error).message}`))
    } catch (err) {
      this.die(`db worker unavailable: ${(err as Error).message}`)
    }
  }

  private die(why: string): void {
    if (this.alive || this.w) this.onLog(`${why} - archive writes fall back to the main thread`)
    this.alive = false
    try { this.w?.terminate() } catch { /* gone */ }
    this.w = null
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(why)) }
    this.pending.clear()
  }

  private post(op: string, extra: Record<string, unknown>): boolean {
    if (!this.alive || !this.w) return false
    try { this.queued++; this.w.postMessage({ op, ...extra }); return true } catch { this.queued = Math.max(0, this.queued - 1); return false }
  }

  private call<T>(op: string, extra: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    if (!this.alive || !this.w) return Promise.reject(new Error('db worker is not running'))
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`db worker ${op} timed out`)) }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      try { this.queued++; this.w!.postMessage({ id, op, ...extra }) } catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err as Error) }
    })
  }

  saveCandles(rows: unknown[]): boolean { return this.post('saveCandles', { rows }) }
  saveTicks(rows: unknown[]): boolean { return this.post('saveTicks', { rows }) }
  pruneCandles(cap: number, perTf: Record<string, number> = {}): boolean { return this.post('pruneCandles', { cap, perTf }) }
  pruneTicks(cap: number): boolean { return this.post('pruneTicks', { cap }) }
  /** newest `limit` archived ticks of an asset (ascending); rejects if the worker is down - callers fall back to the store */
  getTicks(asset: string, limit: number, since?: number): Promise<{ ts: number; price: number; bid?: number | null; ask?: number | null; qb?: number | null; qa?: number | null }[]> { return this.call('getTicks', { asset, limit, since }) }
  /** resolves once every job posted before this call has been written (shutdown / tests) */
  drain(timeoutMs = 5000): Promise<void> { return this.call<void>('ping', {}, timeoutMs).then(() => undefined) }
  close(): void { this.die('db worker closed') }
}

const writers = new Map<string, DbWriter | null>()
/** one shared worker per database file; null when disabled (DB_WORKER=0) or it could not start */
export function dbWriterFor(path: string | undefined, log: (msg: string) => void = () => {}): DbWriter | null {
  if (!path || process.env.DB_WORKER === '0') return null
  let w = writers.get(path)
  if (w === undefined || (w && !w.alive)) { w = new DbWriter(path, log); writers.set(path, w) }
  return w && w.alive ? w : null
}
