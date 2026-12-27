import { issueCode, issuer, keyAttempt, mcpEnabled, readAuthRequest, type AuthRequest } from '@/lib/mcp/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
function page(status: number, body: string, formTo = ''): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to iqOS</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#d6deeb;font:15px/1.5 system-ui,sans-serif}main{width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:24px;background:#121826;border:1px solid #243047;border-radius:12px}
h1{font-size:19px;margin:0 0 8px}ul{margin:8px 0 16px;padding-left:20px}label{display:block;margin:16px 0 6px}input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #34425e;background:#0b0f17;color:inherit;font:inherit}
button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:8px;background:#22a06b;color:#fff;font:inherit;font-weight:600;cursor:pointer}.e{color:#ff8f8f}.m{color:#8fa0bd;font-size:13px}:focus-visible{outline:2px solid #7cc4ff;outline-offset:2px}</style></head><body><main>${body}</main></body></html>`
  return new Response(html, { status, headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${formTo}`.trim(),
  } })
}
const problem = (text: string) => page(400, `<h1>This sign-in can't continue</h1><p>${esc(text)}</p><p class="m">Nothing was connected. Go back to the app and start again.</p>`)
function form(a: AuthRequest, q: URLSearchParams, error = ''): Response {
  const host = new URL(a.redirectUri).host
  const hidden = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'resource', 'state'].filter((k) => q.get(k) !== null).map((k) => `<input type="hidden" name="${k}" value="${esc(q.get(k) as string)}">`).join('')
  return page(error ? 401 : 200, `<h1>Connect ${esc(a.clientName)} to iqOS?</h1><p class="m">You will be sent back to <b>${esc(host)}</b>. Only continue if you started this yourself.</p>
<p>It will be able to:</p><ul><li>read the market, your positions, trade history and balance</li><li>write, test and save its own strategies</li><li>start, stop and change bots and traders on a <b>practice</b> account</li></ul>
<p>It can't place trades itself or use real money.</p>
<form method="post" action="/api/mcp/oauth/authorize">${hidden}<label for="k">Your iqOS connector key (MCP_KEY)</label><input id="k" name="key" type="password" autocomplete="off" required autofocus>${error ? `<p class="e" role="alert">${esc(error)}</p>` : ''}<button>Allow</button></form>`, new URL(a.redirectUri).origin)
}

export async function GET(req: Request) {
  if (!mcpEnabled()) return problem('The connector is switched off on this iqOS.')
  const q = new URL(req.url).searchParams
  const a = readAuthRequest(q)
  return 'error' in a ? problem(a.error_description) : form(a, q)
}
export async function POST(req: Request) {
  if (!mcpEnabled()) return problem('The connector is switched off on this iqOS.')
  const t = await req.text()
  if (t.length > 20_000) return problem('The request is too large.')
  const q = new URLSearchParams(t)
  const a = readAuthRequest(q)
  if ('error' in a) return problem(a.error_description)
  const k = keyAttempt(q.get('key') ?? '')
  if (k !== 'ok') return form(a, q, k === 'wait' ? 'Too many wrong keys. Wait 10 minutes and try again.' : 'That key is not right.')
  const to = new URL(a.redirectUri)
  to.searchParams.set('code', issueCode(a))
  if (a.state) to.searchParams.set('state', a.state)
  to.searchParams.set('iss', issuer())
  return new Response(null, { status: 303, headers: { location: to.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
}
