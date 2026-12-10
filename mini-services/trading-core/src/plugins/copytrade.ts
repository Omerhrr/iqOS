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
  private async portOf(id: string): Promise<number | null> {
    try {
      const res = await fetch(`${this.masterUrl()}/followers`, { signal: AbortSignal.timeout(5000) })
      const j = (await res.json()) as { followers?: { id: string; port: number }[] }
      const list = j.followers ?? []
      return list.find((f) => f.id === id)?.port ?? null
    } catch { return null }
  }
  private async followerCall(f: Follower, path: string, body?: unknown, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const port = await this.portOf(f.id)
    if (!port) return { ok: false, error: 'follower process is not running (the master sidecar restarts it automatically; give it a few seconds)' }
    const res = await fetch(`${this.followerUrl(port)}${path}`, body === undefined
      ? { signal: AbortSignal.timeout(timeoutMs) }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    return (await res.json().catch(() => ({ ok: false, error: `follower answered HTTP ${res.status}` }))) as Record<string, unknown>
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
    return { ok: true }
  }

  /** log the follower in again (its saved session expired) - the password is used for this one call only */
  async reconnect(id: string, password: string): Promise<{ ok: boolean; error?: string }> {
    const f = this.followers.find((x) => x.id === id)
    if (!f) return { ok: false, error: 'unknown follower' }
    if (!password) return { ok: false, error: 'enter the password' }
    try {
      await this.masterPost('/follower_spawn', { id })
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
  async status(): Promise<{ master: boolean; followers: (Follower & { status: FollowerStatus })[]; log: CopyLogRow[]; stats: Record<string, { ok: number; failed: number }> }> {
    const rows = await Promise.all(this.followers.map(async (f) => ({ ...f, status: await this.statusOf(f) })))
    const stats: Record<string, { ok: number; failed: number }> = {}
    for (const r of this.log) { const s = (stats[r.followerId] ??= { ok: 0, failed: 0 }); if (r.ok) s.ok++; else s.failed++ }
    return { master: this.master, followers: rows, log: this.log.slice(-100).reverse(), stats }
  }

  private async statusOf(f: Follower): Promise<FollowerStatus> {
    const hit = this.statusCache.get(f.id)
    if (hit && Date.now() - hit.at < 8000) return hit.v
    let v: FollowerStatus = { running: false, connected: false }
    try {
      const h = (await this.followerCall(f, '/health', undefined, 4000)) as { ok?: boolean; connected?: boolean }
      if (h && h.ok !== false) {
        v = { running: true, connected: h.connected === true }
        if (v.connected) {
          const b = (await this.followerCall(f, '/balance', undefined, 5000).catch(() => ({}))) as { amount?: number; mode?: string }
          if (typeof b.amount === 'number') { v.balance = b.amount; v.mode = b.mode }
        }
      }
    } catch { /* unreachable */ }
    this.statusCache.set(f.id, { at: Date.now(), v })
    return v
  }

  // ---------- the copy itself ----------
  /** called by execution.ts right after the master order was accepted; never throws, never blocks the master */
  mirror(order: { body: Record<string, unknown>; masterOrderId: string; asset: string }): void {
    if (!this.master) return
    const targets = this.followers.filter((f) => f.enabled)
    if (!targets.length) return
    const masterAmount = Number(order.body.amount)
    for (const f of targets) void this.copyTo(f, order, masterAmount)
  }

  private async copyTo(f: Follower, order: { body: Record<string, unknown>; masterOrderId: string; asset: string }, masterAmount: number): Promise<void> {
    const t0 = Date.now()
    const amount = stakeFor(f.stake, masterAmount, f.maxStake)
    const row: CopyLogRow = { ts: Math.floor(t0 / 1000), masterOrderId: order.masterOrderId, asset: order.asset, direction: String(order.body.direction ?? ''), followerId: f.id, label: f.label, ok: false, amount, ms: 0 }
    try {
      if (!(amount >= MIN_STAKE)) { row.error = `stake ${amount} is below the broker minimum ${MIN_STAKE}`; return }
      const r = (await this.followerCall(f, '/trade', { ...order.body, amount }, 45_000)) as { ok?: boolean; order_id?: number | string; error?: string }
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

export interface FollowerStatus { running: boolean; connected: boolean; balance?: number; mode?: string }

export const copyTradePlugin: Plugin = {
  name: 'copytrade',
  start: (ctx) => {
    const svc = new CopyTradeService()
    svc.start(ctx)
    ctx.provide('copytrade', svc)
  },
}
