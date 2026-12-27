// IQAIR//OS - server-side calls to the trading kernel, shared by the Copilot tools and the MCP connector.
import { AsyncLocalStorage } from 'node:async_hooks'

export const CORE = process.env.KERNEL_URL || 'http://127.0.0.1:3030'

// P0 security: the kernel rejects unauthenticated REST when KERNEL_TOKEN is
// set - every server-side kernel call from the copilot loop carries it. This
// runs in the Node runtime, so the token is read fresh per request (unlike
// middleware.ts, which bakes it at build time for the rewrite path).
export function kernelHeaders(): Record<string, string> {
  const t = process.env.KERNEL_TOKEN
  return t ? { 'x-kernel-token': t } : {}
}

/** Set while the MCP connector runs a tool: every kernel call then carries `x-iqos-agent`, so the kernel applies the connector's limits (trading-core/src/lib/agentguard.ts), and long runs are done as
 * background jobs so an answer always comes back before the proxy cuts the request. Unset for the Copilot (the owner's own assistant). */
export const agentScope = new AsyncLocalStorage<{ agent: string; deadline: number }>()
export const LONG_ROUTES = new Set(['/backtest', '/optimize', '/walkforward', '/asset_sweep', '/lab_backtest', '/lab_learn', '/meta_strategy_backtest', '/replay_run', '/vsk_montecarlo', '/tsk_montecarlo'])
/** a long run that was still working when the time for one answer was up; its result is collected with job_result */
export class PendingJob extends Error {
  constructor(public jobId: string, public route: string) { super(`still running (job ${jobId})`); this.name = 'PendingJob' }
}
function callHeaders(): Record<string, string> {
  const s = agentScope.getStore()
  return s ? { ...kernelHeaders(), 'x-iqos-agent': s.agent } : kernelHeaders()
}

export async function coreGet(path: string): Promise<unknown> {
  const res = await fetch(`${CORE}${path}`, { headers: callHeaders(), cache: 'no-store' })
  return res.json()
}

/** one look at a background job; null while it is still running */
export async function jobPeek(id: string): Promise<{ done: true; data: unknown } | null> {
  const j = (await coreGet(`/job?id=${encodeURIComponent(id)}`)) as { status?: string; data?: unknown; error?: string; gone?: boolean }
  if (j.gone) throw new Error(j.error ?? 'unknown job')
  return j.status === 'done' ? { done: true, data: j.data } : null
}

export async function corePost(path: string, body: unknown): Promise<unknown> {
  const s = agentScope.getStore()
  const asJob = s !== undefined && LONG_ROUTES.has(path)
  const res = await fetch(`${CORE}${path}${asJob ? '?job=1' : ''}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...callHeaders() },
    body: JSON.stringify(body ?? {}),
    cache: 'no-store',
  })
  const data = (await res.json()) as { jobId?: string }
  if (!asJob || res.status !== 202 || !data.jobId) return data
  for (let wait = 250; ; wait = Math.min(2000, wait * 1.5)) {
    const r = await jobPeek(data.jobId)
    if (r) return r.data
    if (Date.now() + wait > s.deadline) throw new PendingJob(data.jobId, path)
    await new Promise((ok) => setTimeout(ok, wait))
  }
}
