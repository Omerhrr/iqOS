import { mcpEnabled, resourceMetadata } from '@/lib/mcp/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  return mcpEnabled() ? Response.json(resourceMetadata(), { headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*' } }) : Response.json({ error: 'not_found' }, { status: 404 })
}
