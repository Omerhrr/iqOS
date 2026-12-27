import { describe, it, expect, beforeEach } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.chdir(mkdtempSync(join(tmpdir(), 'ag-'))) // locks are written under ./data
const { agentRequest, ownerRequest, isAgentLocked, agentLocks, unlockSource, sourceOfNote } = await import('../src/lib/agentguard')
const { ExecutionService } = await import('../src/plugins/execution')
const { CopyTradeService } = await import('../src/plugins/copytrade') as any

const deps = (o: Partial<Record<string, any>> = {}) => ({ practice: () => true, metaExists: () => false, labExists: () => false, indicatorExists: () => false, inUse: () => false, ...o })
const post = (p: string, b: Record<string, unknown> = {}, o = {}) => agentRequest('POST', p, b, deps(o)) as any
beforeEach(() => { for (const l of agentLocks()) unlockSource(l) })

describe('what the connector may do', () => {
  it('research works on any account, real included', () => {
    for (const p of ['/replay_run', '/backtest', '/meta_strategy_test_script', '/optimize']) expect(post(p, {}, { practice: () => false }).ok).toBe(true)
    expect((agentRequest('GET', '/analysis', {}, deps()) as any).ok).toBe(true)
  })
  it('trades, account switches, risk limits, logins and private reads are refused, even on practice', () => {
    for (const p of ['/trade', '/close', '/panic', '/account_source', '/live/connect', '/sentinel_config', '/research_gate_toggle', '/copytrade_add', '/mode_set', '/meta_source_save', '/cfd_trader_config', '/reset_account', '/anything_new']) expect(post(p).ok).toBe(false)
    for (const p of ['/copytrade', '/chat', '/notes', '/live/status']) expect((agentRequest('GET', p, {}, deps()) as any).ok).toBe(false)
  })
  it('bots and traders only on practice', () => {
    for (const p of ['/bot_save', '/meta_trader_config', '/autotrader_config', '/omni_trader_config', '/brain_trader_config', '/ai_trader_config', '/ai_trader_run_now']) {
      expect(post(p, { enabled: true }, { practice: () => false }).error).toContain('REAL')
      expect(post(p, { enabled: true }).ok).toBe(true)
    }
    expect(post('/bot_toggle', { id: 'bot-x', enabled: true }, { practice: () => false }).ok).toBe(false)
  })
  it('saves always land on its own ids', () => {
    expect(post('/meta_strategy_save', { name: 'My EMA! idea' }).body.id).toBe('meta:ai-my-ema-idea')
    expect(post('/meta_strategy_save', { name: 'X' }, { metaExists: (i: string) => i === 'meta:ai-x' }).body.id).toBe('meta:ai-x-2')
    expect(post('/meta_strategy_save', { id: 'meta:owner-one', name: 'x' }).ok).toBe(false)
    expect(post('/meta_strategy_save', { id: 'meta:ai-x', name: 'x' }, { metaExists: () => true }).ok).toBe(true)
    expect(post('/meta_strategy_save', { id: 'meta:ai-x', name: 'x' }, { metaExists: () => true, inUse: () => true }).ok).toBe(false)
    expect(post('/lab_save', { spec: { name: 'Fade' } }).body.id).toBe('custom:ai-fade')
    expect(post('/msl_indicator_save', { script: 'plot.title("EMA gap")' }).body.id).toBe('msl_ai_ema_gap')
    expect(post('/msl_indicator_save', { script: 'plot.title("a")\nplot.replaces("rsi")' }).ok).toBe(false)
    expect(post('/script_panel_save', { id: 'panel:abc' }).ok).toBe(false)
  })
  it('deletes only its own things, and not while they are in use', () => {
    expect(post('/meta_strategy_delete', { id: 'meta:owner' }).ok).toBe(false)
    expect(post('/meta_strategy_delete', { id: 'meta:ai-x' }).ok).toBe(true)
    expect(post('/meta_strategy_delete', { id: 'meta:ai-x' }, { inUse: () => true }).ok).toBe(false)
    expect(post('/bot_delete', { id: 'bot-abc' }).ok).toBe(false)
    expect(post('/bot_delete', { id: 'bot-ai-abc' }).ok).toBe(true)
  })
  it('cannot redirect the AI Trader to another server', () => { expect(post('/ai_trader_config', { appUrl: 'http://evil', stake: 1 }).body).toEqual({ stake: 1 }) })
})

describe('demo lock', () => {
  it('touching a bot or trader locks it; only the owner pressing Start releases it', () => {
    const id = post('/bot_save', { name: 'b' }).body.id
    post('/meta_trader_config', { stake: 1 })
    expect(isAgentLocked(`bot:${id}`)).toBe(true); expect(isAgentLocked('meta:trader')).toBe(true)
    expect(isAgentLocked('bot:mine')).toBe(false); expect(isAgentLocked(undefined)).toBe(false)
    ownerRequest('POST', '/meta_trader_config', { stake: 2 }); expect(isAgentLocked('meta:trader')).toBe(true)
    ownerRequest('POST', '/meta_trader_config', { enabled: true }); expect(isAgentLocked('meta:trader')).toBe(false)
    ownerRequest('POST', '/bot_toggle', { id, enabled: true }); expect(isAgentLocked(`bot:${id}`)).toBe(false)
  })
  it('every trader note maps to a source', () => {
    expect(['bot:bot-1', 'auto:os-trader', 'meta:trader', 'omni:trader', 'brain:trader d1', 'ai-trader', 'manual'].map(sourceOfNote)).toEqual(['bot:bot-1', 'autotrader', 'metatrader', 'omnitrader', 'braintrader', 'aitrader', null])
  })
  const exec = (mode: string) => {
    const e: any = Object.create(ExecutionService.prototype)
    e.ctx = { use: () => { throw new Error('none') }, log() {} }
    e.store = { getAccount: () => ({ balanceMode: mode }) }
    let sent = 0
    e.riskCheck = () => ({ ok: true }); e.placeLiveOrder = async () => { sent++; return { ok: true } }
    return { go: async (note: string) => { const r = await e.placeOrder({ asset: 'EURUSD', tf: '1m', side: 'call', kind: 'turbo', amount: 1, mode: 'live', note }); return { r, sent } } }
  }
  it('a locked source trades practice but is refused real money; the owner\'s own bots are untouched', async () => {
    post('/bot_toggle', { id: 'bot-1', enabled: true })
    expect((await exec('PRACTICE').go('bot:bot-1')).sent).toBe(1)
    for (const m of ['REAL', '', 'TOURNAMENT']) { const x = await exec(m).go('bot:bot-1'); expect(x.sent).toBe(0); expect(x.r.error).toContain('demo lock') }
    expect((await exec('REAL').go('bot:mine')).sent).toBe(1)
    ownerRequest('POST', '/bot_toggle', { id: 'bot-1', enabled: true })
    expect((await exec('REAL').go('bot:bot-1')).sent).toBe(1)
  })
  it('its orders are never copied to a follower on real money', () => {
    const c: any = Object.create(CopyTradeService.prototype), got: string[] = []
    c.ctx = { log() {} }; c.master = true
    c.followers = [{ label: 'real', enabled: true, balanceMode: 'REAL' }, { label: 'demo', enabled: true, balanceMode: 'PRACTICE' }]
    c.copyTo = async (f: any) => { got.push(f.label) }
    c.mirror({ body: { amount: 1 }, masterOrderId: '1', asset: 'X', practiceOnly: true }); expect(got).toEqual(['demo'])
    c.mirror({ body: { amount: 1 }, masterOrderId: '2', asset: 'X' }); expect(got).toEqual(['demo', 'real', 'demo'])
  })
})
