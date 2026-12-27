import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
process.env.MCP_KEY = 'k'.repeat(32); process.env.MCP_PUBLIC_URL = 'https://iqos.example'; process.env.KERNEL_URL = 'http://kernel'
const O = await import('../src/lib/mcp/oauth')
const S = await import('../src/lib/mcp/server')
const { TOOLS } = await import('../src/lib/agentTools')
const { agentScope, corePost, coreGet, PendingJob } = await import('../src/lib/kernelCalls')
const { hourTable, judge, oneAtATime } = await import('../src/lib/strategyTools')
const { isTie, simulateBalance } = await import('../src/lib/replayBalance')
const real = globalThis.fetch
afterAll(() => { globalThis.fetch = real })
let calls: { url: string; h: Record<string, string> }[] = []
const kernel = (f: (url: string) => { status?: number; body: unknown }) => { calls = []; (globalThis as any).fetch = async (url: string, o: any = {}) => { calls.push({ url, h: o.headers ?? {} }); const r = f(url); return new Response(JSON.stringify(r.body), { status: r.status ?? 200 }) } }

describe('tool lists', () => {
  it('every name exists once and nothing dangerous is listed', () => {
    const names = TOOLS.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    for (const n of [...S.exposed.READ, ...S.exposed.CHANGE, ...Object.keys(S.exposed.DIRECT)]) expect(names).toContain(n)
    for (const n of ['place_trade', 'close_position', 'panic_close_all', 'sentinel_configure', 'watchdog_configure', 'research_gate_toggle', 'os_mode_set', 'meta_source_save', 'memory_recall', 'memory_save', 'ff_trades_configure']) { expect(S.exposed.READ.has(n)).toBe(false); expect(S.exposed.CHANGE.has(n)).toBe(false) }
    for (const n of S.exposed.READ) expect(S.exposed.CHANGE.has(n)).toBe(false)
  })
  it('argument examples become schemas', () => {
    expect(S.schemaFromExample('{"asset": "EURUSD", "n": 3, "l": ["a"], "tf": "1m|5m"} (all optional)')).toEqual({ type: 'object', properties: { asset: { type: 'string', description: 'e.g. EURUSD' }, n: { type: 'number', description: 'e.g. 3' }, l: { type: 'array', items: { type: 'string', description: 'e.g. a' } }, tf: { type: 'string', description: 'one of 1m|5m' } } })
    const save = S.listTools().find((t) => t.name === 'meta_strategy_save') as any
    expect(save.inputSchema.properties.script.type).toBe('string'); expect(save.inputSchema.properties.name.type).toBe('string')
    for (const t of S.listTools()) expect((t.inputSchema as any).type).toBe('object')
  })
})
describe('kernel calls', () => {
  it('carry the agent mark only inside a connector call', async () => {
    kernel(() => ({ body: { ok: true } }))
    await coreGet('/x'); await agentScope.run({ agent: 'mcp', deadline: 0 }, () => coreGet('/y'))
    expect(calls[0].h['x-iqos-agent']).toBeUndefined(); expect(calls[1].h['x-iqos-agent']).toBe('mcp')
  })
  it('a long run becomes a job: finished in time -> its answer, otherwise a job id that job_result collects', async () => {
    let polls = 0
    kernel((u) => u.includes('?job=1') ? { status: 202, body: { ok: true, jobId: 'j1' } } : { body: ++polls < 2 ? { status: 'running' } : { status: 'done', data: { ok: true, x: 1 } } })
    expect(await agentScope.run({ agent: 'mcp', deadline: Date.now() + 5000 }, () => corePost('/replay_run', {}))).toEqual({ ok: true, x: 1 })
    kernel((u) => u.includes('?job=1') ? { status: 202, body: { jobId: 'j2' } } : { body: { status: 'running' } })
    expect(agentScope.run({ agent: 'mcp', deadline: Date.now() + 100 }, () => corePost('/replay_run', {}))).rejects.toBeInstanceOf(PendingJob)
    kernel(() => ({ body: { status: 'done', data: { ok: true, scriptExpiry: true, asset: 'EURUSD', candles: [[1, 1, 1, 1, 1]], trades: [], payout: 0.85 } } }))
    const r: any = await S.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'job_result', arguments: { jobId: 'j2' } } }, new AbortController().signal)
    expect(JSON.parse(r.result.content[0].text)).toMatchObject({ ok: true, trades: 0, verdict: 'TOO FEW TRADES to say anything' })
  })
  it('a kernel refusal reaches the AI as an error', async () => {
    kernel(() => ({ status: 403, body: { ok: false, refused: true, error: 'REAL money' } }))
    const r: any = await S.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bot_toggle', arguments: { id: 'b', enabled: true } } }, new AbortController().signal)
    expect(r.result.isError).toBe(true); expect(r.result.content[0].text).toContain('REAL money')
  })
})
describe('sign-in', () => {
  beforeEach(() => O.resetAttempts())
  it('is off without a proper key', () => { const k = process.env.MCP_KEY; process.env.MCP_KEY = 'short'; expect(O.mcpEnabled()).toBe(false); expect(O.authorised('Bearer short')).toBe(false); process.env.MCP_KEY = k })
  it('return addresses', () => {
    for (const u of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:9999/callback', 'http://127.0.0.1/callback']) expect(O.redirectAllowed(u)).toBe(true)
    for (const u of ['https://claude.ai.evil.com/api/mcp/auth_callback', 'https://claude.ai/other', 'http://localhost.evil.com/', 'http://user@localhost/', 'javascript:alert(1)', 'https://localhost/cb']) expect(O.redirectAllowed(u)).toBe(false)
  })
  it('tokens: right type, right server, not altered, not after a key change', () => {
    const t = O.sign('access', { a: O.resource() }, 60)
    expect(O.authorised(`Bearer ${t}`)).toBe(true)
    expect(O.authorised(`Bearer ${t.slice(0, -2)}xx`)).toBe(false)
    expect(O.authorised(`Bearer ${O.sign('refresh', { a: O.resource() }, 60)}`)).toBe(false)
    expect(O.authorised(`Bearer ${O.sign('access', { a: 'https://other/api/mcp' }, 60)}`)).toBe(false)
    expect(O.authorised(`Bearer ${O.sign('access', { a: O.resource() }, -1)}`)).toBe(false)
    const k = process.env.MCP_KEY; process.env.MCP_KEY = 'z'.repeat(32); expect(O.authorised(`Bearer ${t}`)).toBe(false); process.env.MCP_KEY = k
  })
  it('five wrong keys, then even the right one waits', () => { for (let i = 0; i < 5; i++) expect(O.keyAttempt('no')).toBe('wrong'); expect(O.keyAttempt('k'.repeat(32))).toBe('wait') })
})
describe('judging a replay', () => {
  const mk = (n: number, winEvery: number, gap: number) => Array.from({ length: n }, (_, i) => ({ time: i * gap, expirySec: 180, direction: 'call' as const, win: i % winEvery === 0 }))
  it('overlapping trades count once', () => { expect(oneAtATime(mk(300, 1, 60)).length).toBe(100); expect((judge(mk(60, 1, 60), 0.85) as any).verdict).toContain('TOO FEW') })
  it('a tie is refunded: not a trade won or lost', () => {
    const t = [...mk(100, 2, 200), ...mk(20, 1, 200).map((x) => ({ ...x, time: x.time + 1e6, win: false, entry: 1, exit: 1 }))]
    expect(judge(t, 0.85)).toMatchObject({ trades: 100, wins: 50, losses: 50, tiesRefunded: 20, winRatePct: 50, netPerDollarStake: -7.5 })
    expect(isTie({ win: false, entry: 1, exit: 1 })).toBe(true); expect(isTie({ win: false })).toBe(false)
    const s = simulateBalance([{ time: 0, win: false, entry: 1, exit: 1, expiryBars: 1 }, { time: 600, win: false, entry: 1, exit: 2, expiryBars: 1 }], { useBal: true, startBal: 15, compound: false, stakePct: 0, stake: 10, payoutPct: 80, barSec: 60 })
    expect([...s.info.values()].map((x) => x.stake)).toEqual([10, 10])
  })
  it('hour table: UTC hour of entry, early 60% against late 40%', () => {
    const t = Array.from({ length: 48 }, (_, i) => ({ time: i * 3600 - 60, expirySec: 60, direction: 'call' as const, win: i % 24 === 3, entry: 1, exit: 2 }))
    const h = hourTable(t, 0, 48 * 3600, 60)
    expect(h.early[3]).toEqual([2, 2]); expect(h.late[3]).toEqual([0, 0]); expect(h.late[10]).toEqual([1, 0]); expect(h.early.concat(h.late).reduce((a, x) => a + x[0], 0)).toBe(48)
  })
  it('verdicts', () => { expect((judge(mk(400, 1, 200), 0.85) as any).verdict).toContain('ABOVE'); expect((judge(mk(400, 3, 200), 0.85) as any).verdict).toContain('LOSING'); expect((judge(mk(60, 2, 200), 0.85) as any).verdict).toContain('NOT PROVEN') })
})
