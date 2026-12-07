import { test, expect } from 'bun:test'
import { createJob, finishJob, getJob, jobSnapshot, enterJob, currentJob, JOB_MAX_RUNNING, JOB_PATHS } from '../src/lib/jobs'
test('job lifecycle: running -> done with the stored status code and body', () => {
  const j = createJob('/backtest')!
  expect(jobSnapshot(j).status).toBe('running'); expect(jobSnapshot(j).data).toBeUndefined()
  finishJob(j, 408, { ok: false, budget: true, error: 'x' })
  const s = jobSnapshot(getJob(j.id)!); expect(s.status).toBe('done'); expect(s.code).toBe(408); expect(s.data).toEqual({ ok: false, budget: true, error: 'x' })
  finishJob(j, 200, { ok: true }); expect(jobSnapshot(j).code).toBe(408) // a second answer is ignored
})
test('the number of running jobs is capped, finishing frees a slot', () => {
  const ids = []; for (let i = 0; i < 40; i++) { const j = createJob('/optimize'); if (!j) break; ids.push(j) }
  expect(ids.length).toBeLessThanOrEqual(JOB_MAX_RUNNING); expect(createJob('/optimize')).toBeNull()
  ids.forEach((j) => finishJob(j, 200, {})); expect(createJob('/optimize')).not.toBeNull()
})
test('enterJob makes the job visible to everything the handler awaits afterwards', async () => {
  const j = createJob('/walkforward')!
  await (async () => { enterJob(j); await new Promise((r) => setTimeout(r, 5)); expect(currentJob()?.id).toBe(j.id) })()
  finishJob(j, 200, {})
})
test('the heavy routes are covered', () => { for (const p of ['/backtest', '/optimize', '/walkforward', '/asset_sweep']) expect(JOB_PATHS.has(p)).toBe(true) })
