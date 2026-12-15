import { describe, it, expect } from 'bun:test'
import { CopyTradeService, stakeFor } from '../src/plugins/copytrade'

// a fake master sidecar (supervisor) and a fake follower sidecar, both plain HTTP servers
function fakes() {
  const trades: any[] = []
  let connectBody: any = null
  let failTrades = false
  const follower = Bun.serve({ port: 0, fetch: async (req) => {
    const u = new URL(req.url)
    if (u.pathname === '/connect') { connectBody = await req.json(); return Response.json({ ok: true, connected: true }) }
    if (u.pathname === '/health') return Response.json({ ok: true, connected: true })
    if (u.pathname === '/balance') return Response.json({ ok: true, amount: 123.45, mode: 'PRACTICE' })
    if (u.pathname === '/trade') { const b = await req.json(); trades.push(b); return failTrades ? Response.json({ ok: false, error: 'order rejected: Cannot purchase an option (active is suspended)' }) : Response.json({ ok: true, order_id: 9000 + trades.length }) }
    return Response.json({ ok: false, error: 'nope' }, { status: 404 })
  } })
  const spawned: string[] = []
  const master = Bun.serve({ port: 0, fetch: async (req) => {
    const u = new URL(req.url)
    if (u.pathname === '/follower_spawn') { const b: any = await req.json(); spawned.push(b.id); return Response.json({ ok: true, id: b.id, port: follower.port }) }
    if (u.pathname === '/follower_forget') return Response.json({ ok: true })
    if (u.pathname === '/followers') return Response.json({ ok: true, followers: spawned.map((id) => ({ id, port: follower.port, run: true, alive: true })) })
    return Response.json({ ok: false }, { status: 404 })
  } })
  return { trades, spawned, master, follower, getConnect: () => connectBody, setFail: (v: boolean) => { failTrades = v } }
}
// the follower's port differs from the master's, so the service builds followerUrl from the master URL's host: both are 127.0.0.1
const mkCtx = (masterPort: number) => { const alerts: any[] = []; const logs: string[] = []; return { alerts, logs, ctx: {
  bus: { emit: (_: string, a: any) => alerts.push(a) }, services: new Map(), provide: () => {}, log: (_: string, m: string) => logs.push(m),
  use: () => ({ liveUrl: () => `http://127.0.0.1:${masterPort}` }) } as any } }

describe('stake rules', () => {
  it('same / multiplier / fixed / cap', () => {
    expect(stakeFor({ kind: 'same', value: 1 }, 10, 0)).toBe(10)
    expect(stakeFor({ kind: 'mult', value: 0.5 }, 10, 0)).toBe(5)
    expect(stakeFor({ kind: 'fixed', value: 3 }, 10, 0)).toBe(3)
    expect(stakeFor({ kind: 'mult', value: 3 }, 10, 20)).toBe(20)
  })
})

describe('copy trading service', () => {
  it('adds an inactive follower, copies only when master + follower are on, scales the stake, logs failures', async () => {
    process.env.COPYTRADE_PATH = `/tmp/ct-${Date.now()}.json`
    const f = fakes(); const { ctx, alerts } = mkCtx(f.master.port)
    const svc = new CopyTradeService(); svc.start(ctx)
    const added = await svc.add({ label: 'Sis', email: 'sis@example.com', password: 'pw-123', balanceMode: 'REAL', stake: { kind: 'mult', value: 0.5 } })
    expect(added.ok).toBe(true)
    expect(f.getConnect()).toMatchObject({ email: 'sis@example.com', balance_mode: 'REAL' })
    expect(JSON.stringify(added.follower)).not.toContain('pw-123')
    const id = added.follower!.id
    expect(added.follower!.enabled).toBe(false)
    const body = { asset: 'EURUSD', amount: 10, direction: 'call', expiry_minutes: 1, mode: 'binary-option' }

    svc.mirror({ body, masterOrderId: '1', asset: 'EURUSD' }) // master switch off
    await Bun.sleep(150); expect(f.trades.length).toBe(0)
    expect((await svc.status()).lastOrder?.result).toContain('master switch is OFF')
    svc.setMaster(true)
    svc.mirror({ body, masterOrderId: '2', asset: 'EURUSD' }) // follower not activated
    await Bun.sleep(150); expect(f.trades.length).toBe(0)
    expect((await svc.status()).lastOrder?.result).toContain('no follower account is activated')

    expect(svc.update(id, { enabled: true }).ok).toBe(true)
    svc.mirror({ body, masterOrderId: '3', asset: 'EURUSD' })
    await Bun.sleep(300)
    expect(f.trades.length).toBe(1)
    expect(f.trades[0]).toMatchObject({ asset: 'EURUSD', amount: 5, direction: 'call', expiry_minutes: 1, mode: 'binary-option', balance_mode: 'REAL' })

    f.setFail(true)
    svc.mirror({ body, masterOrderId: '4', asset: 'EURUSD' })
    await Bun.sleep(300)
    const st = await svc.status()
    expect(st.master).toBe(true)
    expect(st.followers[0].status).toMatchObject({ running: true, connected: true, balance: 123.45 })
    expect(st.log[0].ok).toBe(false); expect(st.log[0].error).toContain('suspended')
    expect(st.log[1].ok).toBe(true)
    expect(st.stats[id]).toEqual({ ok: 1, failed: 1 })
    expect(alerts.length).toBe(1)

    // a stake under the broker minimum is skipped, not sent
    svc.update(id, { stake: { kind: 'fixed', value: 0.5 } })
    const n = f.trades.length
    svc.mirror({ body, masterOrderId: '5', asset: 'EURUSD' })
    await Bun.sleep(200); expect(f.trades.length).toBe(n)
    expect((await svc.status()).log[0].error).toContain('below the broker minimum')

    expect((await svc.remove(id)).ok).toBe(true)
    expect((await svc.status()).followers.length).toBe(0)
    f.master.stop(true); f.follower.stop(true)
  })
  it('rejects bad input and duplicates', async () => {
    process.env.COPYTRADE_PATH = `/tmp/ct2-${Date.now()}.json`
    const f = fakes(); const { ctx } = mkCtx(f.master.port)
    const svc = new CopyTradeService(); svc.start(ctx)
    expect((await svc.add({ email: 'nope', password: 'x' })).ok).toBe(false)
    expect((await svc.add({ email: 'a@b.co', password: '' })).ok).toBe(false)
    expect((await svc.add({ email: 'a@b.co', password: 'x' })).ok).toBe(true)
    expect((await svc.add({ email: 'A@B.co', password: 'x' })).error).toContain('already')
    f.master.stop(true); f.follower.stop(true)
  })
})

describe('balance reconcile', () => {
  it('switches a follower back to its setting when its sidecar reports the other balance', async () => {
    process.env.COPYTRADE_PATH = `/tmp/ct-rec-${Date.now()}.json`
    let mode = 'PRACTICE'; const switches: string[] = []
    const follower = Bun.serve({ port: 0, fetch: async (req) => {
      const u = new URL(req.url)
      if (u.pathname === '/connect') return Response.json({ ok: true, connected: true })
      if (u.pathname === '/health') return Response.json({ ok: true, connected: true })
      if (u.pathname === '/balance') return Response.json({ ok: true, amount: 50, mode })
      if (u.pathname === '/balance_mode') { const b: any = await req.json(); mode = b.mode; switches.push(b.mode); return Response.json({ ok: true, balance_mode: mode }) }
      return Response.json({ ok: false }, { status: 404 })
    } })
    const spawnedIds: string[] = []
    const master = Bun.serve({ port: 0, fetch: async (req) => {
      const u = new URL(req.url)
      if (u.pathname === '/follower_spawn') { const b: any = await req.json(); spawnedIds.push(b.id); return Response.json({ ok: true, id: b.id, port: follower.port }) }
      if (u.pathname === '/followers') return Response.json({ ok: true, followers: spawnedIds.map((id) => ({ id, port: follower.port, run: true, alive: true })) })
      return Response.json({ ok: true })
    } })
    const { ctx } = mkCtx(master.port)
    const svc = new CopyTradeService(); svc.start(ctx)
    const added = await svc.add({ label: 'R', email: 'r@example.com', password: 'pw-123', balanceMode: 'REAL' })
    expect(added.ok).toBe(true)
    const id = added.follower!.id
    // right after adding, the sidecar reports PRACTICE although the setting is REAL
    ;(svc as any).followers.find((x: any) => x.id === id).balanceMode = 'REAL'
    await svc.status()
    await new Promise((r) => setTimeout(r, 300))
    expect(switches).toEqual(['REAL'])
    expect(mode).toBe('REAL')
    follower.stop(true); master.stop(true)
  })
})
