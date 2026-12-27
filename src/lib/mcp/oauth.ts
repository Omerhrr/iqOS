// IQAIR//OS - sign-in for the MCP connector: a small OAuth 2.1 server for ONE owner (authorization code + PKCE, public clients, rotating refresh tokens).
// Nothing is stored: client ids, codes and tokens are signed with a key derived from MCP_KEY. Changing MCP_KEY and restarting the web container signs every connected app out at once.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const ACCESS_SEC = 3600
export const REFRESH_SEC = 30 * 86_400
const CODE_SEC = 120
/** where a finished sign-in may be sent: Claude's own callback, or an app on the owner's own computer. More with MCP_REDIRECTS (comma separated, exact addresses). */
const CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback']

export const mcpKey = (): string => (process.env.MCP_KEY ?? '').trim()
export const mcpEnabled = (): boolean => mcpKey().length >= 24
export const issuer = (): string => (process.env.MCP_PUBLIC_URL ?? 'http://localhost:3000').trim().replace(/\/+$/, '')
export const resource = (): string => `${issuer()}/api/mcp`

const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64url')
const mac = (s: string): string => createHmac('sha256', createHash('sha256').update(`iqos-mcp-sign:${mcpKey()}`).digest()).update(s).digest('base64url')
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}
type Claims = Record<string, unknown> & { t: string; exp: number }
export function sign(t: string, claims: Record<string, unknown>, ttlSec: number): string {
  const p = b64(JSON.stringify({ ...claims, t, exp: Math.floor(Date.now() / 1000) + ttlSec }))
  return `${p}.${mac(p)}`
}
export function verify(token: string, t: string): Claims | null {
  if (!mcpEnabled() || token.length > 6000) return null
  const [p, s, extra] = token.split('.')
  if (!p || !s || extra !== undefined || !safeEqual(s, mac(p))) return null
  try {
    const c = JSON.parse(Buffer.from(p, 'base64url').toString()) as Claims
    return c.t === t && c.exp > Date.now() / 1000 ? c : null
  } catch { return null }
}

export function redirectAllowed(uri: string): boolean {
  if (CALLBACKS.includes(uri) || (process.env.MCP_REDIRECTS ?? '').split(',').map((s) => s.trim()).filter(Boolean).includes(uri)) return true
  try { const u = new URL(uri); return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && !u.username && !u.hash } catch { return false }
}
/** a loopback app may come back on another port; everything else must match exactly */
function redirectMatches(registered: string[], uri: string): boolean {
  if (!redirectAllowed(uri)) return false
  if (registered.includes(uri)) return true
  const strip = (s: string) => { try { const u = new URL(s); return u.protocol === 'http:' ? `${u.hostname}${u.pathname}` : null } catch { return null } }
  const k = strip(uri)
  return k !== null && registered.some((r) => strip(r) === k)
}

export interface OAuthError { error: string; error_description: string }
const err = (error: string, error_description: string): OAuthError => ({ error, error_description })

export function registerClient(body: Record<string, unknown>): { client: Record<string, unknown> } | OAuthError {
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : []
  if (!uris.length || uris.length > 5) return err('invalid_redirect_uri', 'redirect_uris is required')
  const bad = uris.find((u) => !redirectAllowed(u))
  if (bad) return err('invalid_redirect_uri', `this server does not send sign-ins to ${bad.slice(0, 120)} (the owner can allow it with MCP_REDIRECTS)`)
  const name = String(body.client_name ?? 'MCP client').replace(/[^\w .()/-]/g, '').slice(0, 60) || 'MCP client'
  const client_id = sign('client', { r: uris, n: name }, 10 * 365 * 86_400)
  return { client: { client_id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] } }
}

export interface AuthRequest { clientId: string; clientName: string; redirectUri: string; state: string; challenge: string; resource: string }
export function readAuthRequest(q: URLSearchParams): AuthRequest | OAuthError {
  const c = verify(q.get('client_id') ?? '', 'client')
  if (!c) return err('invalid_client', 'unknown app - remove the connector and add it again')
  const redirectUri = q.get('redirect_uri') ?? ''
  if (!redirectMatches((c.r as string[]) ?? [], redirectUri)) return err('invalid_request', 'the return address does not belong to this app')
  if (q.get('response_type') !== 'code') return err('unsupported_response_type', 'response_type must be code')
  const challenge = q.get('code_challenge') ?? ''
  if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) return err('invalid_request', 'PKCE (S256) is required')
  const res = (q.get('resource') ?? resource()).replace(/\/+$/, '')
  if (res !== resource()) return err('invalid_target', `this sign-in is only for ${resource()}`)
  return { clientId: q.get('client_id') as string, clientName: String(c.n ?? 'MCP client'), redirectUri, state: (q.get('state') ?? '').slice(0, 2000), challenge, resource: res }
}

export function issueCode(a: AuthRequest): string {
  return sign('code', { c: digest(a.clientId), u: a.redirectUri, h: a.challenge, a: a.resource, j: randomBytes(12).toString('hex') }, CODE_SEC)
}
const digest = (s: string): string => createHash('sha256').update(s).digest('base64url')

// one-time use of codes and refresh tokens (in memory: after a restart codes have expired anyway, and an old refresh token is only as good as its remaining life)
const used = new Map<string, number>()
function firstUse(id: string, graceMs: number): boolean {
  const now = Date.now()
  if (used.size > 5000) for (const [k, t] of used) if (now - t > REFRESH_SEC * 1000 || used.size > 20_000) used.delete(k)
  const at = used.get(id)
  if (at === undefined) { used.set(id, now); return true }
  return now - at < graceMs
}
function tokens(client: string, aud: string): Record<string, unknown> {
  return {
    access_token: sign('access', { c: client, a: aud }, ACCESS_SEC), token_type: 'Bearer', expires_in: ACCESS_SEC,
    refresh_token: sign('refresh', { c: client, a: aud, j: randomBytes(12).toString('hex') }, REFRESH_SEC), scope: 'iqos',
  }
}
export function exchange(f: URLSearchParams): Record<string, unknown> | OAuthError {
  const grant = f.get('grant_type')
  const clientId = f.get('client_id') ?? ''
  if (!verify(clientId, 'client')) return err('invalid_client', 'unknown app')
  const c = digest(clientId)
  if (grant === 'authorization_code') {
    const k = verify(f.get('code') ?? '', 'code')
    if (!k || k.c !== c || k.u !== f.get('redirect_uri')) return err('invalid_grant', 'the sign-in code is wrong or has expired')
    if (createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== k.h) return err('invalid_grant', 'PKCE check failed')
    if (!firstUse(String(k.j), 0)) return err('invalid_grant', 'the sign-in code was already used')
    return tokens(c, String(k.a))
  }
  if (grant === 'refresh_token') {
    const k = verify(f.get('refresh_token') ?? '', 'refresh')
    // a short grace: two requests of the same app can refresh at the same moment
    if (!k || k.c !== c || !firstUse(String(k.j), 60_000)) return err('invalid_grant', 'sign in again')
    return tokens(c, String(k.a))
  }
  return err('unsupported_grant_type', 'use authorization_code or refresh_token')
}

/** the Authorization header of an MCP call: a signed-in app's token, or the owner's key itself (for command-line apps) */
export function authorised(header: string | null): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '')
  if (!m || !mcpEnabled()) return false
  if (safeEqual(m[1], mcpKey())) return true
  const k = verify(m[1], 'access')
  return k !== null && k.a === resource()
}

// wrong keys on the sign-in page: 5, then a wait
let fails: number[] = []
export function keyAttempt(given: string): 'ok' | 'wrong' | 'wait' {
  const now = Date.now()
  fails = fails.filter((t) => now - t < 10 * 60_000)
  if (fails.length >= 5) return 'wait'
  if (mcpEnabled() && safeEqual(given.trim(), mcpKey())) return 'ok'
  fails.push(now)
  return 'wrong'
}
export function resetAttempts(): void { fails = [] }

export const resourceMetadata = () => ({ resource: resource(), authorization_servers: [issuer()], scopes_supported: ['iqos'], bearer_methods_supported: ['header'], resource_name: 'iqOS' })
export const serverMetadata = () => ({
  issuer: issuer(), authorization_endpoint: `${issuer()}/api/mcp/oauth/authorize`, token_endpoint: `${issuer()}/api/mcp/oauth/token`, registration_endpoint: `${issuer()}/api/mcp/oauth/register`,
  response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], scopes_supported: ['iqos'],
  authorization_response_iss_parameter_supported: true,
})
