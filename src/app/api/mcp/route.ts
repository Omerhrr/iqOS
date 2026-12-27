import { authorised, issuer, mcpEnabled, resource } from '@/lib/mcp/oauth'
import { handleRpc, versionOk } from '@/lib/mcp/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_BODY = 1_000_000
const plain = (status: number, error: string, headers: Record<string, string> = {}) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store', ...headers } })

/** null when the caller may go on */
function gate(req: Request): Response | null {
  if (!mcpEnabled()) return plain(404, 'the MCP connector is off (set MCP_KEY to turn it on)')
  const origin = req.headers.get('origin')
  if (origin && ![issuer(), 'https://claude.ai', 'https://claude.com'].includes(origin)) return plain(403, 'origin not allowed')
  if (!authorised(req.headers.get('authorization'))) {
    return plain(401, 'sign in first', { 'www-authenticate': `Bearer resource_metadata="${issuer()}/.well-known/oauth-protected-resource${new URL(resource()).pathname}", scope="iqos"` })
  }
  return versionOk(req.headers.get('mcp-protocol-version')) ? null : plain(400, 'unsupported MCP-Protocol-Version')
}

export async function POST(req: Request) {
  const stop = gate(req)
  if (stop) return stop
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return plain(413, 'too large')
  let body: unknown
  try {
    const text = await req.text()
    if (text.length > MAX_BODY) return plain(413, 'too large')
    body = JSON.parse(text)
  } catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not valid JSON' } }, { status: 400 }) }
  const batch = Array.isArray(body)
  const list = (batch ? body : [body]) as Parameters<typeof handleRpc>[0][]
  if (!list.length || list.length > 20) return plain(400, 'invalid batch')
  const out = (await Promise.all(list.map((m) => handleRpc(m, req.signal)))).filter((x) => x !== null)
  if (!out.length) return new Response(null, { status: 202 })
  return Response.json(batch ? out : out[0], { headers: { 'cache-control': 'no-store' } })
}
/** no server-to-client stream and no sessions */
export async function GET(req: Request) { return gate(req) ?? plain(405, 'use POST', { allow: 'POST' }) }
export async function DELETE(req: Request) { return gate(req) ?? plain(405, 'use POST', { allow: 'POST' }) }
