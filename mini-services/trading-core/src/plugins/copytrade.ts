// IQAIR//OS - Copy trading
//
// Every LIVE order the master account places is repeated on each activated follower account.
//
// How: one sidecar process holds exactly one IQ session, so every follower account runs in its OWN sidecar process, started and
// supervised by the master sidecar (live/iqair_sidecar.py: /follower_spawn, /follower_stop, /follower_forget). The kernel logs a
// follower in once (POST <follower>/connect) and from then on the sidecar keeps only its saved ssid - the follower's PASSWORD is
// never written to disk by the kernel, never logged and not kept in memory after the login call.
//
// When the master's /trade succeeds, execution.ts calls mirror() with the exact order body; this file sends the same order to every
// activated follower in parallel (amount scaled by that follower's stake rule) and records the outcome. A failed copy is logged and shown in
// the panel, never retried: a late retry would enter at a different price than the master.
import type { KernelContext, Plugin } from '../kernel'
import { mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ExecutionService } from './execution'

const storePath = (): string => process.env.COPYTRADE_PATH || (process.env.NODE_ENV === 'test' ? join(tmpdir(), 'iqos-test-copytrade.json') : join(process.cwd(), 'data', 'copytrade.json'))
const MAX_LOG = 300
const MAX_FOLLOWERS = 12
const MIN_STAKE = 1

export type StakeRule = { kind: 'same' | 'mult' | 'fixed'; value: number }
export interface Follower {
  id: string
  label: string
  email: string
  /** the balance this follower account trades on */
  balanceMode: 'PRACTICE' | 'REAL'
  stake: StakeRule
  /** upper limit for one copied stake (0 = none) */
  maxStake: number
  /** true = receives copies */
  enabled: boolean
  createdAt: number
}
export interface CopyLogRow {
  ts: number
  masterOrderId: string
  asset: string
  direction: string
  followerId: string
  label: string
  ok: boolean
  amount: number
  orderId?: string | number
  error?: string
  ms: number
}
interface Stored { master: boolean; followers: Follower[] }

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'acct'

export function stakeFor(rule: StakeRule, masterAmount: number, maxStake: number): number {
  let a = rule.kind === 'fixed' ? rule.value : rule.kind === 'mult' ? masterAmount * rule.value : masterAmount
  if (!Number.isFinite(a)) a = masterAmount
  if (maxStake > 0) a = Math.min(a, maxStake)
  return Math.round(a * 100) / 100
}

export class CopyTradeService {
  private ctx!: KernelContext
  private master = false
  private followers: Follower[] = []
  private log: CopyLogRow[] = []
  private statusCache = new Map<string, { at: number; v: FollowerStatus }>()
  /** what happened to the most recent live order of the master: copied to N accounts, or why it was not */
  private lastOrder: LastOrder | null = null

  start(ctx: KernelContext): void {
    this.ctx = ctx
    try {
      const j = JSON.parse(readFileSync(storePath(), 'utf8')) as Partial<Stored>
      this.master = j.master === true
      this.followers = Array.isArray(j.followers) ? j.followers.filter((f) => f && typeof f.id === 'string') : []
    } catch { /* first run */ }
  }

  private save(): void {
    try {
      const STORE = storePath()
      mkdirSync(join(STORE, '..'), { recursive: true })
      const t = `${STORE}.tmp`
      writeFileSync(t, JSON.stringify({ master: this.master, followers: this.followers } satisfies Stored), { mode: 0o600 })
      renameSync(t, STORE)
    } catch (e) { this.ctx?.log('copytrade', `could not save: ${(e as Error).message}`) }
  }

  private masterUrl(): string {
    const ex = this.ctx.use<ExecutionService>('execution')
    return ex.liveUrl()
  }
  /** follower sidecars live on the same host as the master sidecar, one port each */
  private followerUrl(port: number): string {
    const u = new URL(this.masterUrl())
    u.port = String(port)
    return u.origin
  }

  private async masterPost(path: string, body: unknown, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.masterUrl()}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    return (await res.json().catch(() => ({ ok: false, error: `sidecar answered HTTP ${res.status}` }))) as Record<string, unknown>
  }
  private portCache = new Map<string, number>()
  private portCacheAt = 0
  /** ports of the follower processes. Cached: every status poll and every copy used to ask the master sidecar first, which added a round trip to each copy */
  private async portOf(id: string, fresh = false): Promise<number | null> {
    if (!fresh && this.portCache.has(id) && Date.now() - this.portCacheAt < 60_000) return this.portCache.get(id)!
    try {
      const res = await fetch(`${this.masterUrl()}/followers`, { signal: AbortSignal.timeout(5000) })
      const j = (await res.json()) as { followers?: { id: string; port: number }[] }
      this.portCache = new Map((j.followers ?? []).map((f) => [f.id, f.port] as [string, number]))
      this.portCacheAt = Date.now()
      return this.portCache.get(id) ?? null
    } catch { return null }
  }
  private async followerCall(f: Follower, path: string, body?: unknown, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const call = async (port: number) => {
      const res = await fetch(`${this.followerUrl(port)}${path}`, body === undefined
        ? { signal: AbortSignal.timeout(timeoutMs) }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
      return (await res.json().catch(() => ({ ok: false, error: `follower answered HTTP ${res.status}` }))) as Record<string, unknown>
    }
    const port = await this.portOf(f.id)
    if (!port) return { ok: false, error: 'follower process is not running (the master sidecar restarts it automatically; give it a few seconds)' }
    try { return await call(port) } catch (e) {
      // the process may have been restarted on another port: ask again once (only for calls that never reached it)
      if ((e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError') throw e
      const p2 = await this.portOf(f.id, true)
      if (!p2 || p2 === port) throw e
      return call(p2)
    }
  }

  // ---------- management ----------
  async add(o: { label?: string; email: string; password: string; balanceMode?: string; stake?: Partial<StakeRule>; maxStake?: number }): Promise<{ ok: boolean; follower?: Follower; error?: string }> {
    const email = String(o.email ?? '').trim()
    const password = String(o.password ?? '')
    if (!/^\S+@\S+\.\S+$/.test(email)) return { ok: false, error: 'enter the follower account\'s IQ Option email' }
    if (!password) return { ok: false, error: 'enter the follower account\'s password' }
    if (this.followers.length >= MAX_FOLLOWERS) return { ok: false, error: `at most ${MAX_FOLLOWERS} follower accounts` }
    if (this.followers.some((f) => f.email.toLowerCase() === email.toLowerCase())) return { ok: false, error: 'that account is already a follower' }
    const mode = String(o.balanceMode ?? 'PRACTICE').toUpperCase() === 'REAL' ? 'REAL' : 'PRACTICE'
    const stake = this.cleanStake(o.stake)
    const id = `${slug(o.label || email.split('@')[0])}-${Math.random().toString(36).slice(2, 6)}`
    const f: Follower = { id, label: (o.label || email.split('@')[0]).trim().slice(0, 40), email, balanceMode: mode, stake, maxStake: Math.max(0, Number(o.maxStake) || 0), enabled: false, createdAt: Date.now() }
    try {
      const sp = await this.masterPost('/follower_spawn', { id })
      this.portCacheAt = 0
      if (sp.ok === false) return { ok: false, error: String(sp.error ?? 'the sidecar could not start a follower session') }
      const login = await this.followerCall(f, '/connect', { email, password, balance_mode: mode }, 75_000)
      if (login.ok === false) {
        await this.masterPost('/follower_forget', { id }).catch(() => undefined)
        return { ok: false, error: `login failed: ${String(login.error ?? 'the broker did not accept the login')}` }
      }
    } catch (e) {
      await this.masterPost('/follower_forget', { id }).catch(() => undefined)
      return { ok: false, error: `could not reach the sidecar: ${(e as Error).message}` }
    }
    this.followers.push(f)
    this.save()
    this.ctx.log('copytrade', `follower ${f.label} (${f.email}, ${f.balanceMode}) added - not active until you activate it`)
    return { ok: true, follower: f }
  }

  private cleanStake(s?: Partial<StakeRule>): StakeRule {
    const kind = s?.kind === 'mult' || s?.kind === 'fixed' ? s.kind : 'same'
    let value = Number(s?.value)
    if (!Number.isFinite(value) || value <= 0) value = kind === 'mult' ? 1 : kind === 'fixed' ? MIN_STAKE : 1
    return { kind, value: Math.min(value, kind === 'mult' ? 100 : 100_000) }
  }

  update(id: string, patch: { label?: string; stake?: Partial<StakeRule>; maxStake?: number; enabled?: boolean; balanceMode?: string }): { ok: boolean; follower?: Follower; error?: string } {
    const f = this.followers.find((x) => x.id === id)
    if (!f) return { ok: false, error: 'unknown follower' }
    if (typeof patch.label === 'string' && patch.label.trim()) f.label = patch.label.trim().slice(0, 40)
    if (patch.stake) f.stake = this.cleanStake({ ...f.stake, ...patch.stake })
    if (patch.maxStake !== undefined) f.maxStake = Math.max(0, Number(patch.maxStake) || 0)
    if (typeof patch.enabled === 'boolean') f.enabled = patch.enabled
    this.save()
    this.statusCache.delete(id)
    return { ok: true, follower: f }
  }

  async setBalanceMode(id: string, mode: string): Promise<{ ok: boolean; error?: string }> {
    const f = this.followers.find((x) => x.id === id)
    if (!f) return { ok: false, error: 'unknown follower' }
    const m = String(mode).toUpperCase() === 'REAL' ? 'REAL' : 'PRACTICE'
    const r = await this.followerCall(f, '/balance_mode', { mode: m }, 90_000).catch((e) => ({ ok: false, error: (e as Error).message }))
    if (r.ok === false) return { ok: false, error: String(r.error ?? 'could not switch the balance') }
    f.balanceMode = m
    this.save()
    this.statusCache.delete(id)
    this.balanceCache.delete(id)   // the panel read the OLD mode from this cache for up to 30 s after a switch
    this.reconcileTries.delete(id)
    return { ok: true }
  }

  /** log the follower in again (its saved session expired) - the password is used for this one call only */
  async reconnect(id: string, password: string): Promise<{ ok: boolean; error?: string }> {
    const f = this.followers.find((x) => x.id === id)
    if (!f) return { ok: false, error: 'unknown follower' }
    if (!password) return { ok: false, error: 'enter the password' }
    try {
      await this.masterPost('/follower_spawn', { id })
      this.portCacheAt = 0
      const r = await this.followerCall(f, '/connect', { email: f.email, password, balance_mode: f.balanceMode }, 75_000)
      if (r.ok === false) return { ok: false, error: `login failed: ${String(r.error ?? 'not accepted')}` }
      this.statusCache.delete(id)
      return { ok: true }
    } catch (e) { return { ok: false, error: (e as Error).message } }
  }

  async remove(id: string): Promise<{ ok: boolean; error?: string }> {
    const f = this.followers.find((x) => x.id === id)
    if (!f) return { ok: false, error: 'unknown follower' }
    await this.masterPost('/follower_forget', { id }).catch(() => undefined)
    this.followers = this.followers.filter((x) => x.id !== id)
    this.statusCache.delete(id)
    this.save()
    return { ok: true }
  }

  setMaster(on: boolean): void { this.master = !!on; this.save() }

  // ---------- status ----------
  private statusInflight: Promise<ReturnType<CopyTradeService['buildStatus']> extends Promise<infer R> ? R : never> | null = null
  async status() {
    // several panels / polls at once share one computation (each used to fan out its own health + balance calls)
    if (!this.statusInflight) this.statusInflight = this.buildStatus().finally(() => { this.statusInflight = null })
    return this.statusInflight
  }
  private async buildStatus(): Promise<{ master: boolean; lastOrder: LastOrder | null; followers: (Follower & { status: FollowerStatus })[]; log: CopyLogRow[]; stats: Record<string, { ok: number; failed: number }> }> {
    const rows = await Promise.all(this.followers.map(async (f) => ({ ...f, status: await this.statusOf(f) })))
    const stats: Record<string, { ok: number; failed: number }> = {}
    for (const r of this.log) { const s = (stats[r.followerId] ??= { ok: 0, failed: 0 }); if (r.ok) s.ok++; else s.failed++ }
    return { master: this.master, lastOrder: this.lastOrder, followers: rows, log: this.log.slice(-100).reverse(), stats }
  }

  private balanceCache = new Map<string, { at: number; balance?: number; mode?: string }>()

  /** the follower's own sidecar can come back on another balance than the one set here (respawn, restart, an older saved session):
   *  when it reports a different mode than the setting, switch it back (at most 3 tries, one per minute) instead of showing a lie */
  private reconcileTries = new Map<string, { at: number; n: number }>()
  private reconcile(f: Follower, actual?: string): void {
    const a = String(actual ?? '').toUpperCase()
    if (a !== 'REAL' && a !== 'PRACTICE') return
    if (a === f.balanceMode) { this.reconcileTries.delete(f.id); return }
    const t = this.reconcileTries.get(f.id) ?? { at: 0, n: 0 }
    if (t.n >= 3 || Date.now() - t.at < 60_000) return
    this.reconcileTries.set(f.id, { at: Date.now(), n: t.n + 1 })
    this.ctx.log('copytrade', `${f.label}: account is on ${a} but it is set to ${f.balanceMode} - switching it back (try ${t.n + 1}/3)`)
    void this.followerCall(f, '/balance_mode', { mode: f.balanceMode }, 90_000)
      .then(() => { this.balanceCache.delete(f.id); this.statusCache.delete(f.id) })
      .catch((e) => this.ctx.log('copytrade', `${f.label}: could not switch to ${f.balanceMode}: ${(e as Error).message}`))
  }
  private async statusOf(f: Follower): Promise<FollowerStatus> {
    const hit = this.statusCache.get(f.id)
    if (hit && Date.now() - hit.at < 8000) return hit.v
    let v: FollowerStatus = { running: false, connected: false }
    try {
      const h = (await this.followerCall(f, '/health', undefined, 3000)) as { ok?: boolean; connected?: boolean }
      if (h && h.ok !== false) {
        v = { running: true, connected: h.connected === true }
        if (v.connected) {
          // the balance changes slowly and its sidecar call takes the broker lock: refresh it at most every 30 s
          let bc = this.balanceCache.get(f.id)
          if (!bc || Date.now() - bc.at > 30_000) {
            const b = (await this.followerCall(f, '/balance', undefined, 4000).catch(() => ({}))) as { amount?: number; mode?: string }
            bc = { at: Date.now(), balance: typeof b.amount === 'number' ? b.amount : bc?.balance, mode: b.mode ?? bc?.mode }
            this.balanceCache.set(f.id, bc)
          }
          v.balance = bc.balance; v.mode = bc.mode
          this.reconcile(f, bc.mode)
        }
      }
    } catch { /* unreachable */ }
    this.statusCache.set(f.id, { at: Date.now(), v })
    return v
  }

  // ---------- the copy itself ----------
  /** called by execution.ts right after the master order was accepted; never throws, never blocks the master */
  mirror(order: { body: Record<string, unknown>; masterOrderId: string; asset: string; practiceOnly?: boolean }): void {
    const note = (result: string) => { this.lastOrder = { ts: Math.floor(Date.now() / 1000), asset: order.asset, masterOrderId: order.masterOrderId, direction: String(order.body.direction ?? ''), result }; if (result.startsWith('NOT')) this.ctx.log('copytrade', `${order.asset} ${order.body.direction}: ${result}`) }
    if (!this.followers.length) return note('no follower accounts yet')
    if (!this.master) { note('NOT copied: the copy trading master switch is OFF'); return }
    // an order from a bot / trader an outside AI started (lib/agentguard.ts) is never repeated on a follower's REAL money
    const active = this.followers.filter((f) => f.enabled)
    const targets = order.practiceOnly ? active.filter((f) => f.balanceMode === 'PRACTICE') : active
    if (!targets.length) { note(active.length ? 'NOT copied: started by an outside AI, and the activated followers are on real money' : 'NOT copied: no follower account is activated'); return }
    note(`sent to ${targets.length} account${targets.length === 1 ? '' : 's'}: ${targets.map((f) => f.label).join(', ')}`)
    const masterAmount = Number(order.body.amount)
    for (const f of targets) void this.copyTo(f, order, masterAmount)
  }

  private async copyTo(f: Follower, order: { body: Record<string, unknown>; masterOrderId: string; asset: string }, masterAmount: number): Promise<void> {
    const t0 = Date.now()
    const amount = stakeFor(f.stake, masterAmount, f.maxStake)
    const row: CopyLogRow = { ts: Math.floor(t0 / 1000), masterOrderId: order.masterOrderId, asset: order.asset, direction: String(order.body.direction ?? ''), followerId: f.id, label: f.label, ok: false, amount, ms: 0 }
    try {
      if (!(amount >= MIN_STAKE)) { row.error = `stake ${amount} is below the broker minimum ${MIN_STAKE}`; return }
      const r = (await this.followerCall(f, '/trade', { ...order.body, amount, balance_mode: f.balanceMode }, 45_000)) as { ok?: boolean; order_id?: number | string; error?: string }
      if (r.ok === false || r.order_id === undefined || r.order_id === null) row.error = String(r.error ?? 'the broker did not confirm the order (check the follower account\'s trades before assuming it did not land)')
      else { row.ok = true; row.orderId = r.order_id }
    } catch (e) {
      const nm = (e as Error).name
      row.error = nm === 'TimeoutError' || nm === 'AbortError' ? 'no answer in time - the order may or may not have landed, check the follower account' : (e as Error).message
    } finally {
      row.ms = Date.now() - t0
      this.log.push(row)
      if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG)
      this.statusCache.delete(f.id)
      this.ctx.log('copytrade', `${f.label}: ${row.ok ? `copied ${row.direction} ${row.asset} ${row.amount} (order ${row.orderId}, ${row.ms} ms)` : `NOT copied ${row.asset}: ${row.error}`}`)
      if (!row.ok) this.ctx.bus.emit('alert', { level: 'warn', message: `Copy trading: ${f.label} did not copy ${row.asset}: ${row.error}`, ts: Math.floor(Date.now() / 1000) })
    }
  }
}

export interface LastOrder { ts: number; asset: string; masterOrderId: string; direction: string; result: string }
export interface FollowerStatus { running: boolean; connected: boolean; balance?: number; mode?: string }

export const copyTradePlugin: Plugin = {
  name: 'copytrade',
  start: (ctx) => {
    const svc = new CopyTradeService()
    svc.start(ctx)
    ctx.provide('copytrade', svc)
  },
}
