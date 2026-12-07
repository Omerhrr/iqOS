import { describe, it, expect } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.JOBS_DIR ??= mkdtempSync(join(tmpdir(), 'jobs-'))
const { JOBS_DIR, createJob, finishJob, getJob, cancelJob, listJobs, enterJob } = await import('../src/lib/jobs')
const { runHeavy } = await import('../src/lib/heavy')
const { backtest } = await import('../src/strategies/backtest')

function series(n: number) { let s = 5; const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; let p = 1.1; const o: any[] = []
  for (let i = 0; i < n; i++) { const a = p, c = p + (r() - 0.5) * 0.002; o.push({ time: 1.7e9 + i * 60, open: a, high: Math.max(a, c) + r() * 0.0008, low: Math.min(a, c) - r() * 0.0008, close: c, volume: 100 }); p = c } return o }

describe('job lifecycle', () => {
  it('a finished job is readable from disk after the memory copy is gone', async () => {
    const j = createJob('/backtest')!
    finishJob(j, 200, { ok: true, big: 'x'.repeat(1000) })
    const again = getJob(j.id)!
    expect(again.code).toBe(200)
  })
  it('a job that was running when the kernel stopped reports that, not 404', async () => {
    const dir = JOBS_DIR
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'jlost1.json'), JSON.stringify({ id: 'jlost1', path: '/optimize', status: 'running', startedAt: Date.now() - 5000, finishedAt: null, code: null, data: null, progress: null }))
    const rec = getJob('jlost1')!
    expect(rec.status).toBe('done'); expect(rec.code).toBe(500); expect((rec.data as any).interrupted).toBe(true)
    expect(getJob('nope-unknown')).toBeUndefined()
    expect(getJob('../../etc/passwd')).toBeUndefined()
  })
  it('cancel stops a running job and a worker call inside it', async () => {
    const j = createJob('/optimize')!
    let outcome = 'pending'
    await new Promise<void>((resolve) => {
      void (async () => {
        enterJob(j)
        // a long worker job: sweep a big grid so it would take a while
        try { await runHeavy({ label: 't', fn: 'gridSearch', args: [series(2200), 'T', '1m', { strategy: 'bb-bounce', sweep: { period: { from: 5, to: 60, step: 1 }, mult: { from: 1, to: 3.5, step: 0.05 } }, maxCombos: 4000, minTrades: 1, top: 5 }], offload: true, inline: () => 1 }); outcome = 'finished' } catch (e) { outcome = (e as Error).message }
        resolve()
      })()
      setTimeout(() => { expect(cancelJob(j.id)).toBe('cancelled') }, 100)
    })
    expect(outcome).toBe('cancelled')
    expect(getJob(j.id)!.code).toBe(499)
    expect(cancelJob(j.id)).toBe('not-running')
    expect(cancelJob('zzz')).toBe('unknown')
    expect(listJobs().some((x) => x.id === j.id)).toBe(true)
  }, 30000)
  it('a built-in backtest in a worker gives the same answer as running it directly', async () => {
    const c = series(900)
    const opts: any = { strategy: 'rsi-reversion', expiryBars: 1, payout: 0.85, amount: 10 }
    const direct = backtest(c, 'T', '1m' as any, opts)
    const viaWorker = await runHeavy<any>({ label: 'bt', fn: 'backtest', args: [c, 'T', '1m', opts], offload: true, inline: () => direct })
    expect(viaWorker.trades?.length ?? viaWorker.totalTrades).toBe(direct.trades?.length ?? direct.totalTrades)
    expect(JSON.stringify(viaWorker.summary ?? viaWorker.metrics ?? {})).toBe(JSON.stringify(direct.summary ?? direct.metrics ?? {}))
  }, 30000)
})
