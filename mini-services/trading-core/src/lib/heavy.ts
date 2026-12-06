// IQAIR//OS - heavy-job runner: keeps a backtest from taking the whole kernel down.
//  * offload:true  -> the job runs in a worker thread (own event loop): the kernel keeps answering websocket pings and every other request while it works. Only for engines that are pure
//                     functions of the data passed in (built-in strategies, MSL script backtests with no live feeds). A hard timeout terminates a runaway worker.
//  * offload:false -> the job needs live kernel services (an MSL `meta:` strategy replays through the Meta-Strategy plugin), so it runs inline BUT one at a time and under a short time budget,
//                     so the freeze is bounded (default 30 s, below socket.io's ping window) and a stack of them can not pile up.
// Both paths queue behind a gate and answer "busy" instead of piling up unboundedly.
import { setBudget, clearBudget, BudgetError } from './budget'

const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d }
export const MAIN_BUDGET_MS = num(process.env.BT_MAIN_BUDGET_MS, 30_000)
export const WORKER_BUDGET_MS = num(process.env.BT_WORKER_BUDGET_MS, 85_000)
const WORKERS = Math.round(num(process.env.BT_WORKERS, 2))

export class BusyError extends Error { constructor(m: string) { super(m); this.name = 'BusyError' } }

class Gate {
  private active = 0
  private queue: (() => void)[] = []
  constructor(private max: number, private maxQueue: number, private name: string) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      if (this.queue.length >= this.maxQueue) throw new BusyError(`the ${this.name} queue is full (${this.active} running, ${this.queue.length} waiting) - wait for the running backtests to finish, or stop the scan / Run all that is flooding it`)
      await new Promise<void>((res) => this.queue.push(res))
    } else this.active++
    try { return await fn() } finally {
      const next = this.queue.shift()
      if (next) next(); else this.active--
    }
  }
  get stats() { return { active: this.active, waiting: this.queue.length } }
}
const mainGate = new Gate(1, 4, 'inline backtest')
const workerGate = new Gate(WORKERS, 8, 'backtest worker')

// ---------------- worker pool
interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
interface Slot { w: Worker; pending: Map<number, Pending>; busy: boolean }
const slots: Slot[] = []
let seq = 0

function spawn(): Slot {
  const w = new Worker(new URL('./btworker.ts', import.meta.url).href)
  const slot: Slot = { w, pending: new Map(), busy: false }
  w.onmessage = (e: MessageEvent) => {
    const m = e.data as { id: number; ok: boolean; result?: unknown; error?: string; budget?: boolean }
    const p = slot.pending.get(m.id)
    if (!p) return
    slot.pending.delete(m.id); clearTimeout(p.timer)
    if (m.ok) p.resolve(m.result); else p.reject(m.budget ? new BudgetError(m.error ?? 'time budget') : new Error(m.error ?? 'worker failed'))
  }
  w.onerror = (e: ErrorEvent) => { retire(slot, new Error(`backtest worker crashed: ${e.message}`)) }
  slots.push(slot)
  return slot
}
function retire(slot: Slot, err: Error): void {
  const i = slots.indexOf(slot); if (i >= 0) slots.splice(i, 1)
  for (const p of slot.pending.values()) { clearTimeout(p.timer); p.reject(err) }
  slot.pending.clear()
  try { slot.w.terminate() } catch { /* already gone */ }
}
function callWorker(fn: string, args: unknown[], budgetMs: number): Promise<unknown> {
  const slot = slots.find((s) => !s.busy) ?? spawn()
  slot.busy = true
  const id = ++seq
  return new Promise((resolve, reject) => {
    // the worker stops itself at the budget; this is the hard stop for a worker that can not (a single run stuck inside one bar)
    const timer = setTimeout(() => retire(slot, new BudgetError(`the backtest ran past the ${Math.round(budgetMs / 1000)} s server budget and was stopped. Use fewer bars, combinations or assets.`)), budgetMs + 8_000)
    slot.pending.set(id, { resolve, reject, timer })
    slot.w.postMessage({ id, fn, args, budgetMs })
  }).finally(() => { slot.busy = false })
}

/** run one heavy job. `fn` names the worker-side function; `args` must be structured-cloneable; `inline` is the same computation run in this thread (used when offload is false). */
export async function runHeavy<T>(o: { label: string; fn: string; args: unknown[]; offload: boolean; inline: () => T }): Promise<T> {
  if (o.offload) return workerGate.run(async () => (await callWorker(o.fn, o.args, WORKER_BUDGET_MS)) as T)
  return mainGate.run(async () => {
    await new Promise<void>((r) => setImmediate(r)) // let pending websocket / HTTP work run before the freeze
    setBudget(MAIN_BUDGET_MS)
    try { return o.inline() } finally { clearBudget() }
  })
}
// ---------------- scan worker: ONE dedicated thread for the screener sweeps (kept apart from the backtest pool so a long optimisation never starves the scans, and a 566-pair sweep never freezes the kernel)
let scanSlot: Slot | null = null
const scanGate = new Gate(1, 2, 'scan worker')
function scanSlotGet(): Slot {
  if (scanSlot) return scanSlot
  const s = spawn()
  slots.splice(slots.indexOf(s), 1) // not part of the backtest pool
  scanSlot = s
  const prevErr = s.w.onerror
  s.w.onerror = (e: ErrorEvent) => { scanSlot = null; try { (prevErr as any)?.call(s.w, e) } catch { /* retired */ } }
  return s
}
/** run a pure scoring job (`scanSnapshots` / `confluenceBatch`) on the scan worker. Rejects BusyError when two batches are already waiting (caller requeues), other errors -> caller scores inline. */
export function runScan<T>(fn: string, args: unknown[], budgetMs = 20_000): Promise<T> {
  return scanGate.run(async () => {
    const slot = scanSlotGet()
    const id = ++seq
    try {
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => { if (scanSlot === slot) scanSlot = null; retire(slot, new BudgetError('scan worker timed out')) }, budgetMs + 8_000)
        slot.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
        slot.w.postMessage({ id, fn, args, budgetMs })
      })
    } catch (err) { if (!slot.w || !slots.includes(slot)) scanSlot = scanSlot === slot ? null : scanSlot; throw err }
  })
}
export function heavyStats() { return { scan: scanGate.stats, inline: mainGate.stats, workers: workerGate.stats, spawned: slots.length, mainBudgetMs: MAIN_BUDGET_MS, workerBudgetMs: WORKER_BUDGET_MS } }
