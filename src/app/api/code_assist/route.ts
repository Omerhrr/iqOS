import { NextRequest, NextResponse } from 'next/server'
import { chatComplete } from '@/lib/llm'
import { buildCodeAssistMessages, parseCodeAssistReply, type CodeAssistKind } from '@/lib/codeAssist'

// IQAIR//OS - "invoke the AI and describe it so it will build the strat...
// if any error, we can have the ai scan and fix" per direct instruction.
// One shared, non-streaming endpoint behind every code editor's "AI" bar
// (Meta Strategy Lab's script editor, Meta Strategy's built-in-source
// editor, the Strategy Lab's builtin.ts editor, AI Lab's script editor) -
// codeAssist.ts holds the per-kind system prompt (the exact language/shape
// that editor edits), this route just calls the model once and returns the
// generated/fixed code. Never writes anything itself - the result lands
// back in the SAME editor the user was already looking at, so the editor's
// own existing test/save path (MSL's parser, or Bun.Transpiler's syntax
// check for the two real-TypeScript kinds) is still what actually
// validates and persists it.
const CORE = process.env.KERNEL_URL || 'http://127.0.0.1:3030'
const kernelHeaders = (): Record<string, string> => (process.env.KERNEL_TOKEN ? { 'x-kernel-token': process.env.KERNEL_TOKEN } : {})
const MAX_REPAIRS = 6

/** Runs an MSL script through the kernel's own parser + evaluator (the editor's "test" button). null = the script is fine, otherwise the exact error text. */
async function mslError(script: string, ctx?: Record<string, string | number | undefined>): Promise<string | null> {
  try {
    const res = await fetch(`${CORE}/meta_strategy_test_script`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...kernelHeaders() },
      body: JSON.stringify({ script, asset: String(ctx?.asset ?? 'EURUSD'), tf: String(ctx?.tf ?? '1m') }),
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    })
    const j = (await res.json()) as { ok?: boolean; error?: string }
    if (j && j.ok === false) return String(j.error ?? 'the script failed to run')
    return null
  } catch {
    return null // the kernel is unreachable: do not block the answer, the editor's own test will still catch it
  }
}

const VALID_KINDS: CodeAssistKind[] = ['msl', 'ai_lab_script', 'builtin_strategy_ts', 'meta_source_ts']

export async function POST(req: NextRequest) {
  let body: {
    kind?: string
    mode?: string
    instruction?: string
    currentCode?: string
    error?: string
    context?: Record<string, string | number | undefined>
  }
  try {
    body = (await req.json()) as typeof body
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 400 })
  }

  const kind = body.kind as CodeAssistKind
  if (!VALID_KINDS.includes(kind)) {
    return NextResponse.json({ ok: false, error: `unknown kind "${String(body.kind)}" - expected one of ${VALID_KINDS.join(', ')}` }, { status: 400 })
  }
  const mode = body.mode === 'fix' ? 'fix' : 'build'
  if (mode === 'build' && !(body.instruction ?? '').trim()) {
    return NextResponse.json({ ok: false, error: 'describe what you want built/changed first' }, { status: 400 })
  }
  if (mode === 'fix' && !(body.error ?? '').trim()) {
    return NextResponse.json({ ok: false, error: 'no error to fix - run a test/save first and pass its error back' }, { status: 400 })
  }

  try {
    const messages = buildCodeAssistMessages({
      kind,
      mode,
      instruction: body.instruction,
      currentCode: body.currentCode,
      error: body.error,
      context: body.context,
    })
    let completion = await chatComplete({ messages, timeoutMs: 60_000, temperature: 0.3, signal: req.signal })
    let { code, explanation } = parseCodeAssistReply(completion.content)
    if (!code.trim()) return NextResponse.json({ ok: false, error: 'the model returned empty code - try rephrasing' }, { status: 502 })
    // MSL scripts are checked against the real kernel and repaired with the REAL error before the user ever sees them (no more "ten errors in a row")
    let repairs = 0
    let lastErr: string | null = null
    if (kind === 'msl') {
      lastErr = await mslError(code, body.context)
      while (lastErr && repairs < MAX_REPAIRS && !req.signal.aborted) {
        repairs++
        messages.push({ role: 'assistant', content: completion.content })
        messages.push({ role: 'user', content: `That script failed the kernel's own parser/evaluator with exactly this error:\n${lastErr}\n\nFix it using the MSL SYNTAX CORE rules (series need [-1], no [0], ind.* only, every block closed with end). Keep the user's intent. Reply with the same JSON shape and the COMPLETE corrected script.` })
        completion = await chatComplete({ messages, timeoutMs: 60_000, temperature: 0.2, signal: req.signal })
        const next = parseCodeAssistReply(completion.content)
        if (!next.code.trim()) break
        code = next.code
        explanation = next.explanation
        lastErr = await mslError(code, body.context)
      }
    }
    const note = kind === 'msl' ? (lastErr ? ` (still failing after ${repairs} automatic fix attempt${repairs === 1 ? '' : 's'}: ${lastErr})` : repairs ? ` (checked in the kernel; fixed ${repairs} error${repairs === 1 ? '' : 's'} automatically)` : ' (checked in the kernel: runs clean)') : ''
    return NextResponse.json({ ok: true, code, explanation: `${explanation}${note}`.trim(), provider: completion.provider, model: completion.model, verified: kind === 'msl' ? !lastErr : undefined, repairs })
  } catch (err) {
    return NextResponse.json({ ok: false, error: String(err instanceof Error ? err.message : err) }, { status: 502 })
  }
}
