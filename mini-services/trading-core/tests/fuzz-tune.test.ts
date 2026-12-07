import { test, expect } from 'bun:test'
import { chooseSkips, buildTunedScript } from '../src/analytics/fuzzlab-tune'
import { listScriptInputs } from '../src/analytics/strategylang'
import { backtestMslScript } from '../src/analytics/mslbacktest'
import { runMslFuzz } from '../src/analytics/fuzzlab'

const SCRIPT = `# my RSI fade
input len = 10 min 4 max 30 "RSI length"
input lvl = 30 min 15 max 40 "Oversold level"
input mode = "fade" options "fade", "follow" "Mode"
let r = ind.rsi(len)[-1]
call when r < lvl
put when r > 100 - lvl  # sell the top
confidence = 60
expiry = 3
`
let s = 7; const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
function candles(n: number) { const out: any[] = []; let p = 100; const t0 = Math.floor(Date.UTC(2026, 10, 2, 0, 0) / 1000); for (let i = 0; i < n; i++) { const o = p; p += (rnd() - 0.5) * 0.4; out.push({ time: t0 + i * 60, open: o, close: p, high: Math.max(o, p) + 0.04, low: Math.min(o, p) - 0.04, volume: 1 }) } return out }

test('chooseSkips finds a planted losing window and ignores an unremarkable one', () => {
  const tr: { time: number; win: boolean }[] = []
  const day0 = Math.floor(Date.UTC(2026, 10, 2) / 1000)
  for (let d = 0; d < 6; d++) for (let h = 0; h < 24; h++) for (let k = 0; k < 3; k++) tr.push({ time: day0 + d * 86400 + h * 3600 + 600 + k * 60, win: h >= 14 && h < 16 ? k === 0 && d % 3 === 0 : (h * 7 + k + d) % 10 < 7 })
  const p = chooseSkips(tr, 0.54)
  expect(p.windows.length).toBeGreaterThan(0); expect(p.windows[0].from).toBe(14); expect(p.windows[0].to).toBe(16)
  const flat = tr.map((t, i) => ({ time: t.time, win: i % 10 < 6 }))
  expect(chooseSkips(flat, 0.54).windows.length).toBe(0)
  expect(chooseSkips(tr.slice(0, 10), 0.54).windows.length).toBe(0)
})

test('buildTunedScript: inputs tuned, expiry set, filter inputable and gating every signal, still parses', () => {
  const li = listScriptInputs(SCRIPT); if (!li.ok) throw new Error(li.error)
  const out = buildTunedScript({ script: SCRIPT, decls: li.inputs, inputs: { len: 7, lvl: 25, mode: 'fade' }, expiryMin: 5, plan: { windows: [{ from: 14, to: 16, trades: 20, winRate: 0.3 }], dow: null, basis: 'x' }, filterOn: true, header: ['hello'] })
  console.log(out.script)
  expect(out.script).toContain('input len = 7'); expect(out.script).toContain('was 10'); expect(out.script).toContain('input lvl = 25')
  expect(out.script).toContain('expiry = 5'); expect(out.script).toContain('useHourFilter = true'); expect(out.script).toContain('skipFrom1 = 14')
  expect(out.script).toMatch(/call when \(r < lvl\) and fzHourOk/); expect(out.script).toMatch(/put when \(r > 100 - lvl\) and fzHourOk\s+# sell the top/)
  expect(out.signalLines).toBe(2)
  const li2 = listScriptInputs(out.script); expect(li2.ok).toBe(true)
  const C = candles(4000)
  const on = backtestMslScript(C, out.script, { expiryBars: 5, warmupBars: 130 })
  expect(on.ok).toBe(true); expect(on.trades.length).toBeGreaterThan(20)
  for (const t of on.trades) { const h = new Date((C[t.index].time + 60) * 1000).getUTCHours(); expect(h >= 14 && h < 16).toBe(false) }
  const offInputs = backtestMslScript(C, out.script, { expiryBars: 5, warmupBars: 130, inputs: { useHourFilter: false } })
  const orig = backtestMslScript(C, SCRIPT, { expiryBars: 5, warmupBars: 130, inputs: { len: 7, lvl: 25, mode: 'fade' } })
  expect(offInputs.trades.length).toBe(orig.trades.length); expect(offInputs.wins).toBe(orig.wins)
  expect(offInputs.trades.length).toBeGreaterThan(on.trades.length)
  // the wrap-around window and the weekday input also work
  const wrap = backtestMslScript(C, out.script, { expiryBars: 5, warmupBars: 130, inputs: { skipFrom1: 22, skipTo1: 3, skipFrom2: 0, skipTo2: 0, skipDow: 2 } })
  for (const t of wrap.trades) { const d = new Date((C[t.index].time + 60) * 1000); const h = d.getUTCHours(); expect(h >= 22 || h < 3).toBe(false); expect(d.getUTCDay()).not.toBe(2) }
})

test('runMslFuzz attaches a verified tuned script to each report', async () => {
  const r = await runMslFuzz(candles(2600), { script: SCRIPT, trials: 25, expiryBars: [3], minTrainTrades: 10, minHoldoutTrades: 5, keep: 10, top: 3 })
  expect(r.ok).toBe(true)
  for (const t of r.top) {
    expect(t.tuned).toBeDefined(); expect(t.tuned!.script).toContain('fzHourOk')
    expect(t.tuned!.verified?.match).toBe(true)
    console.log('#' + t.rank, 'filter on:', t.tuned!.filter.on, '|', t.tuned!.filter.why.slice(0, 140))
  }
}, 120000)
