import { describe, expect, test } from 'bun:test'
import { ExecutionService } from '../src/plugins/execution'

// boot restore must not drop a healthy IQ session just because the sidecar is slow, and must never persist PAPER by itself
function fake(adoptOk: () => boolean) {
  const svc = Object.create(ExecutionService.prototype) as any
  const store = { src: 'iq', getSource() { return this.src }, setSource(s: string) { this.src = s } }
  svc.store = store
  svc.ctx = { log() {}, bus: { emit() {} } }
  svc.now = () => 0
  svc.account = () => ({})
  svc.accountSource = 'iq'
  svc.adoptLive = async () => (adoptOk() ? { ok: true } : { ok: false, error: 'no' })
  return { svc, store }
}
describe('restoreSource', () => {
  test('adopts on the first answer', async () => {
    const { svc, store } = fake(() => true)
    await svc.restoreSource()
    expect(svc.pendingIqRestore).toBe(false)
    expect(store.src).toBe('iq')
  })
  test('operator action cancels the pending restore', async () => {
    let calls = 0
    const { svc } = fake(() => { calls++; svc.pendingIqRestore = false; return false })
    await svc.restoreSource()
    expect(calls).toBe(1)
  })
})
