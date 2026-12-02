// IQAIR//OS - time budget for the heavy research engines (backtest / optimizer / walk-forward / sweep).
// The kernel is ONE process: a synchronous backtest that runs for a minute freezes the websocket pings, every plugin timer and every other request, so the UI sees the kernel
// "reconnecting" and Cloudflare cuts the HTTP call at 100 s (524). Every engine loop therefore checks this budget and stops cleanly instead of running away.
// The deadline is a module-level value on purpose: the inline path is serialised by the gate in heavy.ts and runs synchronously, and each worker thread has its own copy.

export class BudgetError extends Error {
  readonly budget = true
  constructor(message: string) { super(message); this.name = 'BudgetError' }
}

let deadline = 0

/** start a budget of `ms` from now (0 / negative = no limit) */
export function setBudget(ms: number): void { deadline = ms > 0 ? Date.now() + ms : 0 }
export function clearBudget(): void { deadline = 0 }
export function overBudget(): boolean { return deadline > 0 && Date.now() > deadline }
/** throws BudgetError when the budget is spent; `what` names the run for the message */
export function checkBudget(what = 'run'): void {
  if (deadline > 0 && Date.now() > deadline) throw new BudgetError(`${what} stopped: it ran into the server time budget (a long run freezes the whole kernel). Use fewer bars, fewer parameter combinations or fewer assets, or a shorter scan.`)
}
