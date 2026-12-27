import { mcpEnabled, registerClient } from '@/lib/mcp/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  if (!mcpEnabled()) return Response.json({ error: 'not_found' }, { status: 404 })
  let body: Record<string, unknown>
  try { const t = await req.text(); if (t.length > 20_000) throw new Error('too large'); body = JSON.parse(t) as Record<string, unknown> } catch { return Response.json({ error: 'invalid_client_metadata' }, { status: 400 }) }
  const r = registerClient(body ?? {})
  return 'error' in r ? Response.json(r, { status: 400 }) : Response.json(r.client, { status: 201, headers: { 'cache-control': 'no-store' } })
}
