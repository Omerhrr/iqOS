// Fuzz Lab -> ONE script that trades each regime with the setup that is best in it.
// Takes the regime-gated replica scripts (fuzzlab-regime.composeRegimeScript) of the regimes the user picked and merges them: every script keeps its own inputs / lets / vars
// under a unique prefix (up_ dn_ rg_ nz_), its `call when` / `put when` lines become named `let`s, the final signal is the OR of them, and `expiry` picks the measured
// expiry of whichever regime the market is in. A regime that is not part of the merge has no section, so no signal can fire in it.
import { type RegimeId, REGIME_IDS, REGIME_TITLE, REGIME_KIND, type RegTrade } from './fuzzlab-regime'
import { wilsonLowZ } from './fuzzlab'

const PREFIX: Record<RegimeId, string> = { up: 'up_', down: 'dn_', range: 'rg_', noise: 'nz_' }

/** apply fn to the code parts of a line (outside "strings" and the # comment) */
function mapCode(line: string, fn: (code: string) => string): string {
  let out = '', buf = '', q = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) { out += c; if (c === q) q = ''; continue }
    if (c === '"' || c === "'") { out += fn(buf); buf = ''; q = c; out += c; continue }
    if (c === '#') { out += fn(buf); buf = ''; out += line.slice(i); return out }
    buf += c
  }
  return out + fn(buf)
}
function codeOf(line: string): string { let code = ''; mapCode(line, (c) => { code += c; return c }); return code }

export interface PrefixOut { inputs: string[]; body: string[]; calls: string[]; puts: string[]; expiry: string | null; confidence: string | null; regimeOnly: string; error?: string }

/** one regime script -> renamed pieces */
export function prefixScript(script: string, p: string): PrefixOut {
  const lines = script.replace(/\r\n/g, '\n').split('\n')
  const names = new Set<string>()
  for (const l of lines) {
    const code = codeOf(l)
    const m = /^\s*(?:input|let|var)\s+([A-Za-z_]\w*)/.exec(code) ?? /^\s*for\s+([A-Za-z_]\w*)\s*=/.exec(code)
    if (m) names.add(m[1])
  }
  const ren = (code: string) => code.replace(/(?<![\w.])([A-Za-z_]\w*)/g, (w) => (names.has(w) ? p + w : w))
  const out: PrefixOut = { inputs: [], body: [], calls: [], puts: [], expiry: null, confidence: null, regimeOnly: `${p}regimeOnly` }
  let n = 0
  for (const raw of lines) {
    const line = mapCode(raw, ren)
    const code = codeOf(line)
    const sig = /^(\s*)(call|put)\s+when\s+(.+)$/.exec(code)
    if (sig) {
      if (sig[1].length) { out.error = 'a `call when` / `put when` line sits inside a block, so the scripts cannot be merged'; return out }
      n++
      const name = `${p}sig${n}`
      out.body.push(`let ${name} = (${sig[3].trim()})`)
      ;(sig[2] === 'call' ? out.calls : out.puts).push(name)
      continue
    }
    const ex = /^\s*expiry\s*=\s*(.+)$/.exec(code)
    if (ex) { out.expiry ??= ex[1].trim(); continue }
    const cf = /^\s*confidence\s*=\s*(.+)$/.exec(code)
    if (cf) { out.confidence ??= cf[1].trim(); continue }
    if (/^\s*input\s/.test(code)) { out.inputs.push(line); continue }
    out.body.push(line)
  }
  return out
}

export function combineRegimeScripts(parts: { regime: RegimeId; script: string }[], header: string[] = []): { script: string; error?: string } {
  if (!parts.length) return { script: '', error: 'pick at least one regime' }
  const seen = new Set<string>()
  const ordered = REGIME_IDS.filter((id) => parts.some((q) => q.regime === id))
  const outs = ordered.map((id) => ({ id, o: prefixScript(parts.find((q) => q.regime === id)!.script, PREFIX[id]) }))
  for (const { id, o } of outs) { if (o.error) return { script: '', error: `${REGIME_TITLE[id]}: ${o.error}` }; if (seen.has(id)) continue; seen.add(id) }
  const calls = outs.flatMap((x) => x.o.calls), puts = outs.flatMap((x) => x.o.puts)
  if (!calls.length && !puts.length) return { script: '', error: 'none of the scripts has a `call when` / `put when` line' }
  const lines: string[] = [
    ...header.map((l) => (l ? `# ${l}` : '#')),
    `# One script, one setup per regime: ${outs.map((x) => `${REGIME_TITLE[x.id]} -> its own best setup`).join('; ')}.`,
    `# Regimes left out (${REGIME_IDS.filter((id) => !ordered.includes(id)).map((id) => REGIME_TITLE[id]).join(', ') || 'none'}) have no section here, so nothing trades in them.`,
    '# Each section keeps its own inputs under a prefix (up_ dn_ rg_ nz_); each section\'s `regimeOnly` input is the regime it trades in.',
    '',
    ...outs.flatMap((x) => x.o.inputs),
    '',
  ]
  for (const { id, o } of outs) {
    lines.push(`# ======== ${REGIME_TITLE[id].toUpperCase()} section (regime.kind() == "${REGIME_KIND[id]}") ========`, ...o.body.filter((l, i, a) => !(l.trim() === '' && a[i - 1]?.trim() === '')), '')
  }
  if (calls.length) lines.push(`call when ${calls.join(' or ')}`)
  if (puts.length) lines.push(`put when ${puts.join(' or ')}`)
  const ex = outs.filter((x) => x.o.expiry)
  if (ex.length) {
    let e = ex[0].o.expiry!
    for (let i = ex.length - 1; i >= 0; i--) e = i === ex.length - 1 ? ex[i].o.expiry! : `if(${ex[i].o.regimeOnly} == regime.kind(), ${ex[i].o.expiry}, ${e})`
    lines.push(`expiry = ${e}  # each regime's own measured expiry`)
  }
  const cf = outs.find((x) => x.o.confidence)?.o.confidence
  if (cf) lines.push(`confidence = ${cf}`)
  return { script: lines.join('\n').replace(/\n{4,}/g, '\n\n\n') + '\n' }
}

// ---------------------------------------------------------------- native numbers for every combination of regimes
export interface SubsetStat {
  regimes: RegimeId[]
  train: { trades: number; winRate: number | null; low95: number | null }
  holdout: { trades: number; winRate: number | null; low95: number | null; folds: (number | null)[] }
  all: { trades: number; winRate: number | null; netPnlPer1: number | null }
}
interface ETrade extends RegTrade { e: number }
const stat = (a: ETrade[], a0: number, a1: number) => { let t = 0, w = 0; for (const x of a) if (x.index >= a0 && x.index < a1) { t++; if (x.win) w++ } return { t, w } }

/** one-trade-at-a-time across the merged signals (each trade blocks until its own expiry) */
export function subsetStats(picks: { regime: RegimeId; e: number; rawIn: RegTrade[] }[], win: { lo: number; split: number; hi: number }, payout: number): SubsetStat[] {
  const { lo, split, hi } = win
  const mid = split + Math.floor((hi - split) / 2)
  const out: SubsetStat[] = []
  const n = picks.length
  for (let mask = 1; mask < 1 << n; mask++) {
    const sel = picks.filter((_, i) => mask & (1 << i))
    const merged: ETrade[] = sel.flatMap((p) => p.rawIn.filter((t) => t.index >= lo && t.index < hi).map((t) => ({ ...t, e: p.e }))).sort((a, b) => a.index - b.index)
    const thin: ETrade[] = []
    let busy = -1
    for (const t of merged) { if (t.index <= busy) continue; thin.push(t); busy = t.index + t.e - 1 }
    const tr = stat(thin, lo, split), ho = stat(thin, split, hi), a = stat(thin, lo, hi), f1 = stat(thin, split, mid), f2 = stat(thin, mid, hi)
    const fr = (q: { t: number; w: number }) => (q.t >= 5 ? q.w / q.t : null)
    out.push({
      regimes: sel.map((p) => p.regime),
      train: { trades: tr.t, winRate: tr.t ? tr.w / tr.t : null, low95: wilsonLowZ(tr.w, tr.t, 1.96) },
      holdout: { trades: ho.t, winRate: ho.t ? ho.w / ho.t : null, low95: wilsonLowZ(ho.w, ho.t, 1.96), folds: [fr(f1), fr(f2)] },
      all: { trades: a.t, winRate: a.t ? a.w / a.t : null, netPnlPer1: a.t ? a.w * payout - (a.t - a.w) : null },
    })
  }
  return out
}
