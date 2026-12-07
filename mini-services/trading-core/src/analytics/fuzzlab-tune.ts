// IQAIR//OS - Fuzz Lab: turn a winning SETTING of the user's own MSL script into a better, ready-to-run script.
//
// What the generated script is:
//  * the user's script, line for line, with the tuned values written into its `input` defaults (the old value kept in a comment) and the expiry set to the one that was measured;
//  * an optional, fully INPUTABLE time filter: up to 3 UTC hour windows and one weekday to skip, chosen ONLY from the training slice (the part the search ranked on), then judged on the unseen
//    holdout by actually running the generated script - so the report can say whether skipping those hours really helped on data it never saw, instead of just fitting the same trades again;
//  * a header that states what was tuned, what was measured, and the caveats.
// The filter is OFF by default when it did not help the holdout (it is still in the script, one input flip away).
import type { MslInputDecl, MslInputValue } from './strategylang'

export interface HourWindow { from: number; to: number; trades: number; winRate: number }
export interface SkipPlan {
  /** UTC hour windows [from, to) the filter skips, worst first (max 3) */
  windows: HourWindow[]
  /** the weekday (0 = Sunday .. 6 = Saturday, UTC) to skip, or null */
  dow: { day: number; label: string; trades: number; winRate: number } | null
  basis: string
}
export interface TradeAt { time: number; win: boolean }

const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const two = (n: number) => String(n).padStart(2, '0')

/** pick the hours / weekday that LOST money in the training trades. `trades` hold each trade's ENTRY time (close of the signal bar), the same instant `clock.hour()` reads in a backtest. */
export function chooseSkips(train: TradeAt[], breakeven: number): SkipPlan {
  const n = train.length
  const overall = n ? train.filter((t) => t.win).length / n : 0
  const none: SkipPlan = { windows: [], dow: null, basis: `${n} training trades` }
  if (n < 20) return { ...none, basis: `only ${n} training trades - too few to say which hours are worse` }
  const blk = Array.from({ length: 12 }, () => ({ t: 0, w: 0 }))
  const dw = Array.from({ length: 7 }, () => ({ t: 0, w: 0 }))
  for (const x of train) {
    const d = new Date(x.time * 1000), h = d.getUTCHours(), k = Math.floor(h / 2)
    blk[k].t++; if (x.win) blk[k].w++
    dw[d.getUTCDay()].t++; if (x.win) dw[d.getUTCDay()].w++
  }
  const minBlk = Math.max(5, Math.ceil(n * 0.06))
  const bad = blk.map((b, i) => ({ i, ...b, wr: b.t ? b.w / b.t : 1 })).map((b) => ({ ...b, bad: b.t >= minBlk && b.wr < breakeven && b.wr <= overall - 0.08 }))
  const windows: HourWindow[] = []
  for (let i = 0; i < 12; i++) {
    if (!bad[i].bad) continue
    let j = i, t = 0, w = 0
    while (j < 12 && bad[j].bad) { t += bad[j].t; w += bad[j].w; j++ }
    windows.push({ from: i * 2, to: j * 2, trades: t, winRate: t ? w / t : 0 })
    i = j - 1
  }
  windows.sort((a, b) => (breakeven - b.winRate) * b.trades - (breakeven - a.winRate) * a.trades)
  const minDay = Math.max(8, Math.ceil(n * 0.12))
  const days = dw.map((b, i) => ({ i, ...b, wr: b.t ? b.w / b.t : 1 })).filter((b) => b.t >= minDay && b.wr < breakeven && b.wr <= overall - 0.1).sort((a, b) => a.wr - b.wr)
  const d0 = days[0]
  return {
    windows: windows.slice(0, 3),
    dow: d0 ? { day: d0.i, label: DAY[d0.i], trades: d0.t, winRate: d0.wr } : null,
    basis: `${n} training trades, overall ${(overall * 100).toFixed(1)}%, breakeven ${(breakeven * 100).toFixed(1)}%; a 2-hour block needs >= ${minBlk} trades and a win rate under breakeven AND 8 points under the overall to be skipped`,
  }
}

/** split a line into code and a trailing `# comment` (a # inside a quoted string is not a comment) */
function splitComment(line: string): [string, string] {
  let q = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) { if (c === q) q = ''; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '#') return [line.slice(0, i), line.slice(i)]
  }
  return [line, '']
}
const fmt = (v: MslInputValue): string => (typeof v === 'string' ? JSON.stringify(v) : String(v))
const same = (a: MslInputValue, b: MslInputValue) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-9)

export interface TuneIn {
  script: string
  decls: MslInputDecl[]
  inputs: Record<string, MslInputValue>
  expiryMin: number
  plan: SkipPlan
  /** whether the filter should ship switched ON (it helped on the unseen holdout) */
  filterOn: boolean
  header: string[]
}
export interface TuneOut { script: string; signalLines: number; changed: { name: string; was: MslInputValue; now: MslInputValue }[] }

export const FILTER_INPUT_NAMES = ['useHourFilter', 'skipFrom1', 'skipTo1', 'skipFrom2', 'skipTo2', 'skipFrom3', 'skipTo3', 'skipDow'] as const

/** write the chosen input values into the `input name = default` lines and the measured expiry into the `expiry =` line (shared by the time-filter and the extra-filter builders) */
export function bakeLines(script: string, decls: MslInputDecl[], inputs: Record<string, MslInputValue>, expiryMin: number): { lines: string[]; changed: TuneOut['changed']; hadExpiry: boolean } {
  const lines = script.replace(/\r\n/g, '\n').split('\n')
  const changed: TuneOut['changed'] = []
  for (const d of decls) {
    const now = inputs[d.name]
    if (now === undefined || same(now, d.def)) continue
    const idx = d.line - 1
    const re = new RegExp(`^(\\s*input\\s+${d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*)("[^"]*"|'[^']*'|\\S+)`)
    if (idx < 0 || idx >= lines.length || !re.test(lines[idx])) continue
    const [code, comment] = splitComment(lines[idx])
    lines[idx] = `${code.replace(re, `$1${fmt(now)}`).trimEnd()}  # fuzz lab: was ${fmt(d.def)}${comment ? ` | ${comment.replace(/^#\s*/, '')}` : ''}`
    changed.push({ name: d.name, was: d.def, now })
  }
  // expiry: the measured one
  let hadExpiry = false
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*expiry\s*=/.test(lines[i])) {
      hadExpiry = true
      const [code, comment] = splitComment(lines[i])
      lines[i] = `expiry = ${expiryMin}  # fuzz lab: measured at this expiry | was: ${code.replace(/^\s*expiry\s*=\s*/, '').trim()}${comment ? ` ${comment}` : ''}`
    }
  }
  return { lines, changed, hadExpiry }
}

export function buildTunedScript(o: TuneIn): TuneOut {
  const { lines, changed, hadExpiry } = bakeLines(o.script, o.decls, o.inputs, o.expiryMin)
  // the time filter block, placed after the last `input` line
  let lastInput = -1
  lines.forEach((l, i) => { if (/^\s*input\s/.test(l)) lastInput = i })
  const w = [0, 1, 2].map((i) => o.plan.windows[i] ?? { from: 0, to: 0 })
  const filter = [
    '',
    '# ---- time filter (added by the Fuzz Lab; every value is an input you can change) ----',
    `# Hours are UTC, read at the instant the signal candle closes (the entry moment). A window is [from, to): 14 to 16 skips 14:00-15:59. from == to switches a window off.`,
    `# A window that wraps midnight is allowed (from 22 to 2). Weekday: 0 = Sunday .. 6 = Saturday, 7 = none.`,
    `input useHourFilter = ${o.filterOn} "Skip the hours / weekday that lost money in the Fuzz Lab training data"`,
    `input skipFrom1 = ${w[0].from} min 0 max 24 "Skip window 1: from (UTC hour)"`,
    `input skipTo1 = ${w[0].to} min 0 max 24 "Skip window 1: to (UTC hour, exclusive)"`,
    `input skipFrom2 = ${w[1].from} min 0 max 24 "Skip window 2: from (UTC hour)"`,
    `input skipTo2 = ${w[1].to} min 0 max 24 "Skip window 2: to (UTC hour, exclusive)"`,
    `input skipFrom3 = ${w[2].from} min 0 max 24 "Skip window 3: from (UTC hour)"`,
    `input skipTo3 = ${w[2].to} min 0 max 24 "Skip window 3: to (UTC hour, exclusive)"`,
    `input skipDow = ${o.plan.dow ? o.plan.dow.day : 7} min 0 max 7 "Skip this weekday (0 = Sun .. 6 = Sat, 7 = none)"`,
    'let fzHour = clock.hour()',
    'let fzIn1 = skipFrom1 != skipTo1 and if(skipFrom1 < skipTo1, fzHour >= skipFrom1 and fzHour < skipTo1, fzHour >= skipFrom1 or fzHour < skipTo1)',
    'let fzIn2 = skipFrom2 != skipTo2 and if(skipFrom2 < skipTo2, fzHour >= skipFrom2 and fzHour < skipTo2, fzHour >= skipFrom2 or fzHour < skipTo2)',
    'let fzIn3 = skipFrom3 != skipTo3 and if(skipFrom3 < skipTo3, fzHour >= skipFrom3 and fzHour < skipTo3, fzHour >= skipFrom3 or fzHour < skipTo3)',
    'let fzHourOk = (not useHourFilter) or not (fzIn1 or fzIn2 or fzIn3 or clock.dow() == skipDow)',
    '',
  ]
  const at = lastInput >= 0 ? lastInput + 1 : (() => { let k = 0; while (k < lines.length && (/^\s*#/.test(lines[k]) || !lines[k].trim())) k++; return k })()
  lines.splice(at, 0, ...filter)
  // gate every signal line
  let signalLines = 0
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(call|put)\s+when\s+(.+)$/.exec(lines[i])
    if (!m) continue
    const [code, comment] = splitComment(m[3])
    lines[i] = `${m[1]}${m[2]} when (${code.trim()}) and fzHourOk${comment ? `  ${comment}` : ''}`
    signalLines++
  }
  if (!hadExpiry) lines.push('', `expiry = ${o.expiryMin}  # fuzz lab: the expiry this setting was measured at`)
  const head = o.header.map((l) => (l ? `# ${l}` : '#'))
  return { script: [...head, '', ...lines].join('\n').replace(/\n{4,}/g, '\n\n\n') + '\n', signalLines, changed }
}
