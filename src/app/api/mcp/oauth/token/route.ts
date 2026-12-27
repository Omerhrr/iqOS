import { exchange, mcpEnabled } from '@/lib/mcp/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  if (!mcpEnabled()) return Response.json({ error: 'not_found' }, { status: 404 })
  const t = await req.text()
  if (t.length > 20_000) return Response.json({ error: 'invalid_request' }, { status: 400 })
  const r = exchange(new URLSearchParams(t))
  return Response.json(r, { status: 'error' in r ? (r.error === 'invalid_client' ? 401 : 400) : 200, headers: { 'cache-control': 'no-store', pragma: 'no-cache' } })
}
