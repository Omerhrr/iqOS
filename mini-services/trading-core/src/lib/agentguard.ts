// IQAIR//OS - what an OUTSIDE AI (the MCP connector) may do. Requests from the connector carry `x-iqos-agent`; everything else is the owner (the browser, the Copilot).
//
//   1. RESEARCH is always allowed: reading the market, testing, replaying, and saving its OWN strategies / indicators (ids that start with "ai-").
//      It can never change or delete something the owner made, and it cannot rewrite one of its own strategies while a running bot or trader uses it.
//   2. BOTS AND TRADERS only on a PRACTICE (or paper) account.
//   3. DEMO LOCK: every bot / trader the connector touched is remembered. If the account is later switched to REAL, orders from that source are refused in execution.ts (and not copied to real follower
//      accounts) until the owner presses Start on it himself. The lock survives restarts.
//   4. Everything else (placing trades, account switching, risk limits, copy trading, IQ login ...) is refused.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const FILE = join(process.cwd(), 'data', 'agent_locks.json')
let locks: Set<string> | null = null
function load(): Set<string> {
  if (locks) return locks
  try { locks = new Set((JSON.parse(readFileSync(FILE, 'utf8')) as unknown[]).map(String)) } catch { locks = new Set() }
  return locks
}
function save(): void {
  try { mkdirSync(join(process.cwd(), 'data'), { recursive: true }); writeFileSync(FILE, JSON.stringify([...load()])) } catch (err) { console.error('[agent-guard] could not save the demo locks:', err) }
}

/** the source key of an order, from the note every bot / trader puts on it */
export function sourceOfNote(note: string | undefined): string | null {
  const n = String(note ?? '')
  const bot = /^bot:([\w.-]+)/.exec(n)
  if (bot) return `bot:${bot[1]}`
  if (n.startsWith('auto:os-trader')) return 'autotrader'
  if (n.startsWith('meta:trader')) return 'metatrader'
  if (n.startsWith('omni:trader')) return 'omnitrader'
  if (n.startsWith('brain:trader')) return 'braintrader'
  if (n.startsWith('ai-trader')) return 'aitrader'
  return null
}
export function isAgentLocked(note: string | undefined): boolean { const s = sourceOfNote(note); return s !== null && load().has(s) }
export function agentLocks(): string[] { return [...load()] }
export function lockSource(src: string): void { if (!load().has(src)) { load().add(src); save() } }
export function unlockSource(src: string): void { if (load().delete(src)) save() }
export const DEMO_LOCK_MSG = 'demo lock: this bot / trader was started or changed by an outside AI, so it may only trade a practice account. Check it, then press Start on it yourself to allow real money.'

const TRADER_PATHS: Record<string, string> = {
  '/autotrader_config': 'autotrader', '/autotrader_restart': 'autotrader',
  '/meta_trader_config': 'metatrader', '/meta_trader_restart': 'metatrader',
  '/omni_trader_config': 'omnitrader',
  '/brain_trader_config': 'braintrader', '/brain_trader_restart': 'braintrader',
  '/ai_trader_config': 'aitrader', '/ai_trader_run_now': 'aitrader',
}
const BOT_PATHS = new Set(['/bot_save', '/bot_toggle', '/bot_restart', '/bot_delete'])
const RESEARCH_POST = new Set([
  '/run_strategy', '/backtest', '/optimize', '/walkforward', '/asset_sweep', '/vsk_montecarlo', '/tsk_montecarlo', '/range_map_start', '/history_fill', '/cfd_backtest', '/lab_learn', '/lab_backtest',
  '/meta_strategy_test_script', '/meta_strategy_backtest', '/meta_strategy_backtest_walkforward', '/meta_strategy_backtest_crossasset', '/replay_run', '/replay_rules', '/msl_indicator_test', '/script_panel_run', '/job_cancel',
])
/** reads that show the owner's private things (accounts of other people, chats, login state) */
const PRIVATE_GET = /^\/(copytrade|chat|notes|live|audit|export|socket)/

export interface AgentDeps {
  /** true on the paper ledger or an IQ PRACTICE balance */
  practice: () => boolean
  metaExists: (id: string) => boolean
  labExists: (id: string) => boolean
  indicatorExists: (id: string) => boolean
  /** a running bot / trader (or, for an indicator, any saved script) refers to this id */
  inUse: (id: string) => boolean
}
export type AgentVerdict = { ok: true; body: Record<string, unknown> } | { ok: false; error: string }
const slug = (s: unknown): string => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'strategy'

/** own-item save: forces an "ai-" id, never lands on the owner's item, never rewrites one that is in use */
function ownId(kind: string, prefix: string, body: Record<string, unknown>, fallbackName: unknown, exists: (id: string) => boolean, inUse: (id: string) => boolean, sep = '-'): { ok: true; id: string } | { ok: false; error: string } {
  const norm = (s: string) => (sep === '_' ? s.replace(/-/g, '_') : s)
  if (body.id !== undefined && body.id !== null && String(body.id).trim()) {
    const id = String(body.id).trim()
    if (!new RegExp(`^${prefix}[a-z0-9_-]{1,60}$`).test(id)) return { ok: false, error: `${kind} "${id}" belongs to the owner. Leave the id out to save your own copy instead (its id will start with "${prefix}").` }
    if (exists(id) && inUse(id)) return { ok: false, error: `${kind} "${id}" is in use right now, so it can not be rewritten under a running bot. Save it under a new name.` }
    return { ok: true, id }
  }
  const base = prefix + norm(slug(fallbackName))
  let id = base
  for (let k = 2; exists(id); k++) id = `${base}${sep}${k}`
  return { ok: true, id }
}

/** decides one connector request. The returned body replaces the request body (forced ids, dropped fields). */
export function agentRequest(method: string, path: string, body: Record<string, unknown>, d: AgentDeps): AgentVerdict {
  if (method === 'GET') return PRIVATE_GET.test(path) ? { ok: false, error: `${path} is private to the owner` } : { ok: true, body }
  if (method !== 'POST') return { ok: false, error: `${method} is not allowed` }
  if (RESEARCH_POST.has(path)) return { ok: true, body }

  if (path === '/meta_strategy_save') {
    const r = ownId('strategy', 'meta:ai-', body, body.name, d.metaExists, d.inUse)
    return r.ok ? { ok: true, body: { ...body, id: r.id } } : r
  }
  if (path === '/lab_save') {
    const r = ownId('lab strategy', 'custom:ai-', body, body.name ?? (body.spec as { name?: unknown } | undefined)?.name, d.labExists, d.inUse)
    return r.ok ? { ok: true, body: { ...body, id: r.id } } : r
  }
  if (path === '/msl_indicator_save') {
    if (/\bplot\s*\.\s*replaces\b/.test(String(body.script ?? ''))) return { ok: false, error: 'replacing a built-in indicator changes every chart and strategy that uses it - only the owner can do that' }
    const title = /plot\s*\.\s*title\s*\(\s*["']([^"']+)/.exec(String(body.script ?? ''))?.[1]
    const r = ownId('indicator', 'msl_ai_', body, body.name ?? title ?? 'indicator', d.indicatorExists, d.inUse, '_')
    // the library keeps ids to 40 characters after "msl_"
    return r.ok ? { ok: true, body: { ...body, id: r.id.slice(0, 44) } } : r
  }
  if (path === '/script_panel_save') return body.id ? { ok: false, error: 'an existing panel can only be changed by the owner. Leave the id out to add a new one.' } : { ok: true, body }
  const del: Record<string, string> = { '/meta_strategy_delete': 'meta:ai-', '/lab_delete': 'custom:ai-', '/msl_indicator_delete': 'msl_ai_', '/bot_delete': 'bot-ai-' }
  if (path in del) {
    const id = String(body.id ?? '')
    if (!id.startsWith(del[path])) return { ok: false, error: `"${id}" belongs to the owner - only items you made yourself (ids starting with "${del[path]}") can be deleted` }
    if (path !== '/bot_delete' && d.inUse(id)) return { ok: false, error: `"${id}" is in use right now - it can not be deleted` }
    if (path !== '/bot_delete') return { ok: true, body }
  }

  const trader = TRADER_PATHS[path]
  if (trader || BOT_PATHS.has(path)) {
    if (!d.practice()) return { ok: false, error: 'the IQ account is on REAL money. Bots and traders can only be changed from here on a practice account - ask the owner to do this in iqOS, or to switch to practice.' }
    if (trader) {
      const b = { ...body }
      if (trader === 'aitrader') { delete b.appUrl; delete b.provider } // where the trader sends its model calls is the owner's setting
      lockSource(trader)
      return { ok: true, body: b }
    }
    const id = String(body.id ?? '').trim()
    if (path === '/bot_save' && !id) {
      const nid = `bot-ai-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
      lockSource(`bot:${nid}`)
      return { ok: true, body: { ...body, id: nid } }
    }
    if (!/^[\w.-]{1,60}$/.test(id)) return { ok: false, error: 'a valid bot id is required' }
    lockSource(`bot:${id}`)
    return { ok: true, body }
  }
  return { ok: false, error: `${path} is not available to the connector` }
}

/** the OWNER pressed Start (or saved it armed): from now on it is his, and the demo lock comes off */
export function ownerRequest(method: string, path: string, body: Record<string, unknown>): void {
  if (method !== 'POST' || body.enabled !== true) return
  const trader = TRADER_PATHS[path]
  if (trader) unlockSource(trader)
  else if ((path === '/bot_save' || path === '/bot_toggle') && body.id) unlockSource(`bot:${String(body.id)}`)
}
