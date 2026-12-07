import { describe, it, expect } from 'bun:test'
import { runHeavy, BusyError } from '../src/lib/heavy'
import { createJob, enterJob, finishJob } from '../src/lib/jobs'

const call = () => runHeavy({ label: 't', fn: 'x', args: [], offload: false, inline: () => 1 })
describe('queue behaviour', () => {
  it('a plain request is turned away when the queue is full', async () => {
    const res = await Promise.allSettled(Array.from({ length: 8 }, call))
    expect(res.some((r) => r.status === 'rejected' && r.reason instanceof BusyError)).toBe(true)
  })
  it('a background job waits however long the queue is', async () => {
    const job = createJob('/backtest')!
    await new Promise<void>((resolve, reject) => {
      // run inside the job context
      void (async () => {
        enterJob(job)
        try {
          const res = await Promise.allSettled(Array.from({ length: 8 }, call))
          expect(res.every((r) => r.status === 'fulfilled')).toBe(true)
          resolve()
        } catch (e) { reject(e) }
      })()
    })
    finishJob(job, 200, {})
  })
})
