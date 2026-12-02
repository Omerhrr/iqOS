// IQAIR//OS - worker thread that runs the pure research engines off the kernel's main thread (see heavy.ts).
import { gridSearch, walkForward, sweepAssets } from '../strategies/optimize'
import { backtestMslScript } from '../analytics/mslbacktest'
import { setBudget, clearBudget, BudgetError } from './budget'

const ctx = self as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage: (m: unknown) => void }

ctx.onmessage = (e: MessageEvent) => {
  const { id, fn, args, budgetMs } = e.data as { id: number; fn: string; args: any[]; budgetMs: number }
  try {
    setBudget(budgetMs)
    let result: unknown
    if (fn === 'gridSearch') result = (gridSearch as any)(...args)
    else if (fn === 'walkForward') result = (walkForward as any)(...args)
    else if (fn === 'mslBacktest') result = (backtestMslScript as any)(...args)
    else if (fn === 'sweepAssets') {
      // callbacks can not cross the thread boundary: the main thread sends the candles / provenance already looked up
      const [pool, candlesBy, tf, opts, provBy] = args
      result = sweepAssets(pool, (a: string) => { const c = candlesBy[a]; if (!c) throw new Error('no candles for ' + a); return c }, tf, { ...opts, provenance: provBy ? (t: string) => provBy[t] ?? null : undefined })
    } else throw new Error('unknown worker job ' + fn)
    ctx.postMessage({ id, ok: true, result })
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err), budget: err instanceof BudgetError })
  } finally {
    clearBudget()
  }
}
