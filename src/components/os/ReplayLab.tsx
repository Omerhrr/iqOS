'use client'
// IQAIR//OS - Replay Lab: backtest any strategy / indicator rule / candle pattern / copilot-described idea and WATCH it trade as if live.
// The kernel runs ONE MSL script through the normal backtester (same as the live traders); this panel replays the candles + trades:
// the forming candle moves along a simulated O -> H/L -> C path inside its real OHLC, the strategy decides on bar close (entry at the signal bar's
// close), each trade settles at the close `expiryBars` later, and the stats / equity / trade log grow as it plays.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CandlestickSeries, ColorType, createChart, createSeriesMarkers, type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesMarker, type Time, type UTCTimestamp } from 'lightweight-charts'
import CodeAssistBar from './CodeAssistBar'
import { isTie, simulateBalance } from '@/lib/replayBalance'
import { gateTrades, thinOneAtATime } from '@/lib/replayFilter'
import ReplayPortfolio from './ReplayPortfolio'
import { SearchSelect, type Opt } from './FuzzLabPanel'
import { getFuzzCatalog, getMetaStrategies, replayRules, replayRun, ALL_SMC_KINDS, type AssetRow, type FuzzCatalog, type MetaStrategySpec, type ReplayRunResult, type ReplaySourceInput, type ReplayTrade } from '@/lib/os/client'
import RegimeSliceBar, { type RegimeSliceWant } from './RegimeSliceBar'

const UP = '#26a69a'
const DOWN = '#ef5350'
const HANDOFF_KEY = 'iqos.replay.handoff'
const PREF_KEY = 'iqos.replay.prefs'
const TF_SEC: Record<string, number> = { '1m': 60, '2m': 120, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600 }
const fmtMin = (m: number) => (m >= 60 && m % 60 === 0 ? `${m / 60} h` : `${Math.round(m * 100) / 100} min`)
const TFS = ['1m', '2m', '5m', '15m', '30m', '1h']
const SPEEDS = [1, 3, 10, 30, 100, 300, 1000]
const STARTER = `// describe it to the copilot above, or type MSL here
// example: first 15 minutes of every hour - green start = call, red start = put
let m = clock.minuteOfDay() % 60
call when m == 15 and ohlc(-1).c > ohlc(-15).o
put when m == 15 and ohlc(-1).c < ohlc(-15).o
expiry = 45
`
type SrcKind = 'script' | 'saved' | 'strategy' | 'indicator' | 'candle' | 'smc'
export interface ReplayHandoff { script: string; label?: string; asset?: string; tf?: string; expiryBars?: number; expiryMin?: number }

/** hand a script to the Replay Lab from anywhere (Fuzz Lab card, ...) and open its tab */
export function openInReplayLab(h: ReplayHandoff) {
  try { localStorage.setItem(HANDOFF_KEY, JSON.stringify(h)) } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent('replay-handoff', { detail: h }))
  window.dispatchEvent(new CustomEvent('msl-open-tab', { detail: { name: 'replay' } }))
}

/** deterministic 0..1 from a number, so a bar always animates the same way */
const hash01 = (n: number) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x) }
/** simulated price path of one bar: open -> (high|low) -> (low|high) -> close, by progress p in 0..1; returns the forming candle so far */
function forming(b: [number, number, number, number, number], p: number) {
  const [t, o, h, l, c] = b
  const hiFirst = hash01(t) > 0.5
  const pts = hiFirst ? [o, h, l, c] : [o, l, h, c]
  const seg = Math.min(2.9999, p * 3)
  const k = Math.floor(seg)
  const f = seg - k
  const cur = pts[k] + (pts[k + 1] - pts[k]) * f
  let hh = o, ll = o
  for (let i = 0; i <= k; i++) { hh = Math.max(hh, pts[i]); ll = Math.min(ll, pts[i]) }
  hh = Math.max(hh, cur); ll = Math.min(ll, cur)
  return { time: t as UTCTimestamp, open: o, high: Math.min(h, hh), low: Math.max(l, ll), close: p >= 1 ? c : cur }
}

/** the replay clock (unix seconds) at position p: the close time of the last closed bar plus the forming bar's progress */
function timeAtPos(cs: [number, number, number, number, number][], barSec: number, p: number): number {
  const c = Math.floor(p)
  if (c >= cs.length) return cs.length ? cs[cs.length - 1][0] + barSec : 0
  return cs[c][0] + (p - c) * barSec
}
/** index of the last bar that opens before ts (the bar a settlement at ts happens inside / at the end of) */
function barBefore(cs: [number, number, number, number, number][], ts: number): number {
  let lo = 0, hi = cs.length - 1, r = -1
  while (lo <= hi) { const m = (lo + hi) >> 1; if (cs[m][0] < ts) { r = m; lo = m + 1 } else hi = m - 1 }
  return r
}
const fmtLeft = (sec: number) => (sec >= 90 ? `${Math.round(sec / 60)} min` : `${Math.max(0, Math.round(sec))} s`)
const fmtT = (t: number) => new Date(t * 1000).toISOString().replace('T', ' ').slice(5, 16)

export default function ReplayLab({ asset, assets, onError }: { asset: string; assets?: AssetRow[]; onError?: (m: string) => void }) {
  const [kind, setKind] = useState<SrcKind>('script')
  const [script, setScript] = useState(STARTER)
  const [pair, setPair] = useState(asset)
  const [tf, setTf] = useState('1m')
  const [count, setCount] = useState(1500)
  const [expiry, setExpiry] = useState(3) // minutes
  const [payout, setPayout] = useState(85)
  const [regimeWants, setRegimeWants] = useState<RegimeSliceWant[]>([])
  const [stake, setStake] = useState(10)
  const [gateOn, setGateOn] = useState(false) // win-streak gate: only trade after the last N signals won
  const [gateN, setGateN] = useState(2)
  const [useBal, setUseBal] = useState(false) // balance mode: a starting balance that can be wiped out
  const [startBal, setStartBal] = useState(1000)
  const [compound, setCompound] = useState(false) // stake = a % of the CURRENT balance
  const [stakePct, setStakePct] = useState(5)
  const [oneAtATime, setOneAtATime] = useState(true)
  const [saved, setSaved] = useState<MetaStrategySpec[]>([])
  const [savedId, setSavedId] = useState('')
  const [cat, setCat] = useState<FuzzCatalog | null>(null)
  const [stratId, setStratId] = useState('') // 'lab:<id>' = Strategy Lab, 'meta:<id>' = built-in script
  const [indId, setIndId] = useState('')
  const [rules, setRules] = useState<{ rule: string; label: string; params: Record<string, number | string> }[]>([])
  const [vp, setVp] = useState<Record<string, number>>({})
  const [ruleIdx, setRuleIdx] = useState(0)
  const [candleId, setCandleId] = useState('')
  const [smcKind, setSmcKind] = useState('')
  const [mode, setMode] = useState<'follow' | 'fade'>('follow')
  const [label, setLabel] = useState('')

  const [multiOn, setMultiOn] = useState(false) // run the same idea on several pairs at once
  const [multiPairs, setMultiPairs] = useState<string[]>([])
  const [maxOpen, setMaxOpen] = useState(0) // portfolio: most trades open at once across pairs (0 = no cap)
  const [mResults, setMResults] = useState<Record<string, ReplayRunResult>>({})
  const [mFailed, setMFailed] = useState<Record<string, string>>({})
  const [mBusy, setMBusy] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [data, setData] = useState<ReplayRunResult | null>(null)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(30)
  const [pos, setPos] = useState(0) // float: integer part = bars fully closed, fraction = progress of the forming bar
  const [showScript, setShowScript] = useState(false)

  const boxRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  const linesRef = useRef<IPriceLine[]>([])
  const drawnRef = useRef(-1) // how many closed bars are in the series
  const posRef = useRef(0)
  const speedRef = useRef(speed)
  speedRef.current = speed

  // ---- restore prefs + handoff
  useEffect(() => {
    try {
      const p = JSON.parse(localStorage.getItem(PREF_KEY) ?? 'null')
      if (p) { if (p.tf) setTf(p.tf); if (p.count) setCount(p.count); if (p.payout) setPayout(p.payout); if (p.stake) setStake(p.stake); if (p.useBal) setUseBal(true); if (p.startBal) setStartBal(p.startBal); if (p.compound) setCompound(true); if (p.stakePct) setStakePct(p.stakePct); if (p.expiryMin) setExpiry(p.expiryMin); if (p.script) setScript(p.script) }
    } catch { /* ignore */ }
    const take = (h: ReplayHandoff | null) => {
      if (!h?.script) return
      setKind('script'); setScript(h.script); if (h.label) setLabel(h.label); if (h.asset) setPair(h.asset); if (h.tf) setTf(h.tf); if (h.expiryMin) setExpiry(h.expiryMin); else if (h.expiryBars) setExpiry(Math.max(1, Math.round((h.expiryBars * (TF_SEC[h.tf ?? '1m'] ?? 60)) / 60)))
      setMsg(`Loaded "${h.label ?? 'script'}" from the Fuzz Lab - press Run replay.`)
    }
    try { const raw = localStorage.getItem(HANDOFF_KEY); if (raw) { take(JSON.parse(raw)); localStorage.removeItem(HANDOFF_KEY) } } catch { /* ignore */ }
    const h = (e: Event) => { take((e as CustomEvent).detail as ReplayHandoff); try { localStorage.removeItem(HANDOFF_KEY) } catch { /* ignore */ } }
    window.addEventListener('replay-handoff', h)
    return () => window.removeEventListener('replay-handoff', h)
  }, [])
  useEffect(() => { try { localStorage.setItem(PREF_KEY, JSON.stringify({ tf, count, payout, stake, useBal, startBal, compound, stakePct, expiryMin: expiry, script })) } catch { /* ignore */ } }, [tf, count, payout, stake, useBal, startBal, compound, stakePct, expiry, script])
  useEffect(() => { if (asset) setPair((p) => p || asset) }, [asset])
  useEffect(() => {
    getMetaStrategies().then((r) => setSaved(r.strategies.filter((s) => s.script && s.script.trim()))).catch(() => {})
    getFuzzCatalog().then(setCat).catch(() => {})
  }, [])

  const indFams = useMemo(() => (cat?.families ?? []).filter((f) => f.id.startsWith('lab:')), [cat])
  const candleFams = useMemo(() => (cat?.families ?? []).filter((f) => f.id.startsWith('candle:')), [cat])
  const mine = useMemo(() => saved.filter((s) => !s.id.startsWith('meta:builtin')), [saved])
  const pairOpts: Opt[] = useMemo(() => (assets ?? []).map((a) => ({ id: a.ticker, label: a.ticker, sub: a.name, badge: `${a.otc ? 'otc ' : ''}${a.payout ? `${Math.round(a.payout * 100)}%` : ''}`.trim() || undefined })), [assets])
  const pairList: Opt[] = useMemo(() => (pairOpts.some((o) => o.id === pair) || !pair ? pairOpts : [{ id: pair, label: pair }, ...pairOpts]), [pairOpts, pair])
  const liveOnly = (sc?: string) => !!sc && /\blive\s*\(\s*\)|\bbinance\s*\.\s*live\b|\bage\s*\(\s*\)/.test(sc)
  const stratOpts: Opt[] = useMemo(() => [
    ...(cat?.strategies ?? []).map((s) => ({ id: `lab:${s.id}`, label: s.name, sub: s.description, group: 'Strategy Lab', badge: s.mslConvertible ? undefined : 'native' })),
    ...saved.filter((s) => s.id.startsWith('meta:builtin')).map((s) => ({ id: s.id, label: s.name.replace(/^Builtin\s*/i, ''), group: 'Built-in scripts', badge: liveOnly(s.script) ? 'live only' : undefined })),
  ], [cat, saved])

  // indicator picked -> load its rules
  useEffect(() => {
    if (kind !== 'indicator' || !indId || !pair) return
    let dead = false
    setRules([]); setRuleIdx(0)
    replayRules({ asset: pair, tf, ind: indId.replace(/^lab:/, '') }).then((r) => {
      if (dead) return
      if (!r.ok) { setMsg(r.error ?? 'no rules for this indicator'); return }
      setRules(r.rules ?? []); setVp(r.variants?.[0] ?? {})
    }).catch((e) => { if (!dead) setMsg(String(e instanceof Error ? e.message : e)) })
    return () => { dead = true }
  }, [kind, indId, pair, tf])

  // ---- chart
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const chart = createChart(el, { autoSize: true, layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#7c8aa5', fontSize: 10 }, grid: { vertLines: { color: '#111a2a' }, horzLines: { color: '#111a2a' } }, timeScale: { timeVisible: true, secondsVisible: false, borderColor: '#1c2739', rightOffset: 6 }, rightPriceScale: { borderColor: '#1c2739' }, crosshair: { mode: 0 } })
    const series = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderUpColor: UP, borderDownColor: DOWN, wickUpColor: UP, wickDownColor: DOWN })
    chartRef.current = chart; seriesRef.current = series; markersRef.current = createSeriesMarkers(series, [])
    return () => { chart.remove(); chartRef.current = null; seriesRef.current = null; markersRef.current = null; linesRef.current = []; drawnRef.current = -1 }
  }, [])

  const candles = data?.candles ?? null
  const baseTrades: ReplayTrade[] = useMemo(() => {
    const bs = data?.barSeconds ?? 60
    let all = data?.trades ?? []
    if (gateOn) all = gateTrades(all, bs, gateN) // win-streak gate (any source): only after the last N settled signals won
    return oneAtATime ? thinOneAtATime(all, bs) : all
  }, [data, oneAtATime, gateOn, gateN])

  /** (re)draw the whole chart for position p; cheap incremental path used while playing */
  const paint = useCallback((p: number, full: boolean) => {
    const series = seriesRef.current
    if (!series || !candles) return
    const closed = Math.min(candles.length, Math.floor(p))
    const frac = p - Math.floor(p)
    if (full || drawnRef.current > closed || drawnRef.current < 0) {
      series.setData(candles.slice(0, closed).map((b) => ({ time: b[0] as UTCTimestamp, open: b[1], high: b[2], low: b[3], close: b[4] })))
      drawnRef.current = closed
    } else {
      for (let i = drawnRef.current; i < closed; i++) { const b = candles[i]; series.update({ time: b[0] as UTCTimestamp, open: b[1], high: b[2], low: b[3], close: b[4] }); }
      drawnRef.current = closed
    }
    if (closed < candles.length && frac > 0) series.update(forming(candles[closed], frac))
    // markers + open-trade lines
    const bs = data?.barSeconds ?? 60
    const nowTs = timeAtPos(candles, bs, p)
    const mk: SeriesMarker<Time>[] = []
    for (const t of baseTrades) {
      if (t.index > closed - 1) continue
      mk.push({ time: candles[t.index][0] as UTCTimestamp, position: t.direction === 'call' ? 'belowBar' : 'aboveBar', color: t.direction === 'call' ? UP : DOWN, shape: t.direction === 'call' ? 'arrowUp' : 'arrowDown', text: t.direction === 'call' ? 'CALL' : 'PUT' })
      const exTs = t.exitTime ?? t.time + bs + t.expiryBars * bs
      const exBar = barBefore(candles, exTs)
      if (exTs <= nowTs && exBar >= 0) mk.push({ time: candles[exBar][0] as UTCTimestamp, position: 'inBar', color: t.win ? '#ffd54f' : '#9e9e9e', shape: 'circle', text: t.win ? 'WIN' : isTie(t) ? 'TIE' : 'LOSS' })
    }
    mk.sort((a, b) => (a.time as number) - (b.time as number))
    markersRef.current?.setMarkers(mk)
    for (const l of linesRef.current) { try { series.removePriceLine(l) } catch { /* ignore */ } }
    linesRef.current = []
    for (const t of baseTrades) {
      const exTs = t.exitTime ?? t.time + bs + t.expiryBars * bs
      if (t.index <= closed - 1 && exTs > nowTs) linesRef.current.push(series.createPriceLine({ price: t.entry, color: t.direction === 'call' ? UP : DOWN, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: `${t.direction.toUpperCase()} ${fmtLeft(exTs - nowTs)} left` }))
    }
  }, [candles, baseTrades, data])

  // ---- playback loop
  useEffect(() => {
    if (!playing || !candles) return
    let raf = 0
    let last = performance.now()
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000); last = now
      const next = Math.min(candles.length, posRef.current + speedRef.current * dt)
      posRef.current = next
      paint(next, false)
      setPos(next)
      if (next >= candles.length) { setPlaying(false); return }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing, candles, paint])

  const seek = useCallback((p: number) => {
    const n = candles?.length ?? 0
    const v = Math.max(0, Math.min(n, p))
    posRef.current = v; setPos(v); paint(v, true)
    chartRef.current?.timeScale().scrollToRealTime()
  }, [candles, paint])

  // ---- run
  const expBars = Math.max(1, Math.ceil((expiry * 60) / (TF_SEC[tf] ?? 60)))
  const buildSource = (): ReplaySourceInput | string => {
    if (kind === 'script') return script.trim() ? { kind, script, name: label || 'Script', mode } : 'write or generate a script first'
    if (kind === 'saved') return savedId ? { kind, id: savedId, mode } : 'pick a saved strategy'
    if (kind === 'strategy') {
      if (!stratId) return 'pick a strategy'
      if (stratId.startsWith('lab:')) {
        return { kind: 'strategy', id: stratId.slice(4), expiryBars: expBars, mode }
      }
      return { kind: 'saved', id: stratId, mode }
    }
    if (kind === 'indicator') { const r = rules[ruleIdx]; return indId && r ? { kind, ind: indId.replace(/^lab:/, ''), vp, rule: r.rule, rp: r.params, mode, expiryBars: expBars } : 'pick an indicator and a rule' }
    if (kind === 'smc') return smcKind ? { kind, smcKind, mode, expiryBars: expBars } : 'pick an SMC concept'
    return candleId ? { kind, pattern: candleId.replace(/^candle:/, ''), mode, expiryBars: expBars } : 'pick a candle pattern'
  }
  const run = async () => {
    const src = buildSource()
    if (typeof src === 'string') { setMsg(src); return }
    setBusy(true); setMsg(null); setPlaying(false)
    try {
      const r = await replayRun({ ...(regimeWants.length ? { regimeFilter: regimeWants } : {}), source: src, asset: pair, tf, candles: count, ...(kind === 'script' || kind === 'saved' ? { fallbackExpiryMin: expiry } : { expiryMin: expiry }), payout: payout / 100 })
      if (!r.ok) { setMsg(r.error ?? 'replay failed'); onError?.(r.error ?? 'replay failed'); return }
      setData(r)
      if (r.regimeFilter) setMsg(`Regime filter (${r.regimeFilter.wants.join(' + ')}): ${r.regimeFilter.skipped} signal${r.regimeFilter.skipped === 1 ? '' : 's'} outside the regime skipped`)
      drawnRef.current = -1
      const start = Math.min(r.warmupBars ?? 0, Math.max(0, (r.candles?.length ?? 0) - 1))
      posRef.current = start; setPos(start)
      setTimeout(() => { setPlaying(true) }, 50)
      setMsg((r.trades?.length ?? 0) === 0 ? 'No trades fired on these candles - try more candles, a different pair or loosen the idea.' : null)
    } catch (e) { const m = e instanceof Error ? e.message : String(e); setMsg(m); onError?.(m) } finally { setBusy(false) }
  }
  // ---- several pairs: the same source on each pair (2 at a time); every pair is judged on its OWN signals
  const runAll = async () => {
    const src = buildSource()
    if (typeof src === 'string') { setMsg(src); return }
    if (!multiPairs.length) { setMsg('pick at least one pair'); return }
    setMsg(null); setMResults({}); setMFailed({})
    const queue = [...multiPairs]; let done = 0
    const worker = async () => {
      for (;;) {
        const p = queue.shift(); if (!p) return
        setMBusy(`${p} (${done + 1}/${multiPairs.length})`)
        try {
          const r = await replayRun({ ...(regimeWants.length ? { regimeFilter: regimeWants } : {}), source: src, asset: p, tf, candles: count, ...(kind === 'script' || kind === 'saved' ? { fallbackExpiryMin: expiry } : { expiryMin: expiry }), payout: payout / 100 })
          if (r.ok) setMResults((m) => ({ ...m, [p]: r })); else setMFailed((m) => ({ ...m, [p]: r.error ?? 'replay failed' }))
        } catch (e) { setMFailed((m) => ({ ...m, [p]: e instanceof Error ? e.message : String(e) })) }
        done++
      }
    }
    await Promise.all([worker(), worker()])
    setMBusy(null)
  }
  const openPair = (p: string) => {
    const r = mResults[p]; if (!r) return
    setPair(p); setData(r); drawnRef.current = -1
    const start = Math.min(r.warmupBars ?? 0, Math.max(0, (r.candles?.length ?? 0) - 1))
    posRef.current = start; setPos(start); setTimeout(() => setPlaying(true), 50)
  }
  // when new data lands, paint its initial frame
  useEffect(() => { if (candles) paint(posRef.current, true) }, [candles, baseTrades, paint])

  // ---- balance simulation: what stake each trade gets (fixed, or a % of the current balance when compounding) and whether the account is wiped out.
  // Cash is taken at entry and paid back (stake + profit) at settlement; a trade the balance can no longer cover is skipped; once nothing is left the account is wiped out.
  const bsx = data?.barSeconds ?? 60
  const exOf = useCallback((t: ReplayTrade) => t.exitTime ?? t.time + bsx + t.expiryBars * bsx, [bsx])
  const sim = useMemo(() => simulateBalance(baseTrades, { useBal, startBal, compound, stakePct, stake, payoutPct: payout, barSec: bsx }), [baseTrades, useBal, startBal, compound, stakePct, stake, payout, bsx])

  // ---- stats (trades settled so far)
  const closedBars = Math.floor(pos)
  const nowKey = candles ? Math.floor(timeAtPos(candles, bsx, pos) / 10) : 0
  const stats = useMemo(() => {
    const nowT = nowKey * 10
    const placed = baseTrades.filter((t) => !sim.info.get(t)?.skipped)
    const settled = placed.filter((t) => exOf(t) <= nowT).sort((a, b) => exOf(a) - exOf(b))
    const open = placed.filter((t) => t.index <= closedBars - 1 && exOf(t) > nowT)
    const base = useBal ? startBal : 0
    let w = 0, ties = 0, eq = base, peak = base, low = base, dd = 0, streak = 0, bestW = 0, worstL = 0
    const curve: number[] = [base]
    for (const t of settled) {
      const st = sim.info.get(t)?.stake ?? stake
      if (isTie(t)) { ties++; curve.push(eq); continue }
      const pnl = t.win ? st * (payout / 100) : -st
      eq += pnl; if (t.win) { w++; streak = streak > 0 ? streak + 1 : 1; bestW = Math.max(bestW, streak) } else { streak = streak < 0 ? streak - 1 : -1; worstL = Math.max(worstL, -streak) }
      peak = Math.max(peak, eq); low = Math.min(low, eq); dd = Math.max(dd, peak - eq); curve.push(eq)
    }
    const reserved = open.reduce((a, t) => a + (sim.info.get(t)?.stake ?? 0), 0)
    const skipped = baseTrades.filter((t) => sim.info.get(t)?.skipped && t.time + bsx <= nowT).length
    const wiped = useBal && sim.wipedAt !== null && nowT >= sim.wipedAt
    return { settled, open, wins: w, ties, losses: settled.length - w - ties, wr: settled.length > ties ? (w / (settled.length - ties)) * 100 : null, pnl: eq - base, balance: eq, reserved, low, peak, dd, bestW, worstL, curve, skipped, wiped, be: (1 / (1 + payout / 100)) * 100 }
  }, [baseTrades, closedBars, nowKey, stake, payout, sim, useBal, startBal, exOf, bsx])

  const total = candles?.length ?? 0
  const input = 'rounded border border-[#2a3750] bg-[#080d16] px-1.5 py-0.5 font-mono text-[10px] text-[#dbe4f0] outline-none focus:border-cyan-500/50'
  const chip = (on: boolean) => `rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${on ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300' : 'border-[#2a3750] text-[#7c8aa5] hover:text-[#aab6cc]'}`
  const lab = 'flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]'
  const needsExpiry = kind === 'strategy' || kind === 'indicator' || kind === 'candle' || kind === 'smc'

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-auto p-2">
      <div className="flex flex-col gap-1.5 rounded border border-[#1c2739] bg-[#0a101b] p-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1">
            {([['script', 'describe / script'], ['saved', 'my strategies'], ['strategy', 'built-in strategy'], ['indicator', 'indicator rule'], ['candle', 'candle pattern'], ['smc', 'SMC concept']] as [SrcKind, string][]).map(([k, l]) => <button key={k} type="button" className={chip(kind === k)} onClick={() => setKind(k)}>{l}</button>)}
          </div>
          {multiOn
            ? <SearchSelect label="pairs" multi max={20} options={pairList} value={multiPairs} onChange={setMultiPairs} placeholder="search & tick pairs…" width="w-56" />
            : <SearchSelect label="pair" options={pairList} value={pair ? [pair] : []} onChange={(v) => setPair(v[0] ?? pair)} placeholder="search pairs…" width="w-40" />}
          <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#7c8aa5]" title="run the SAME idea on several pairs; each pair is judged on its own signals (own win-streak gate), and the trades share one account"><input type="checkbox" checked={multiOn} onChange={(e) => setMultiOn(e.target.checked)} />multi-pair</label>
          {multiOn && <label className={lab} title="most trades open at the same time across all pairs (0 = no cap)">max open <input className={`${input} w-10`} type="number" min={0} max={20} value={maxOpen} onChange={(e) => setMaxOpen(Math.max(0, Math.min(20, Number(e.target.value) || 0)))} /></label>}
          <SearchSelect label="tf" options={TFS.map((t) => ({ id: t, label: t }))} value={[tf]} onChange={(v) => setTf(v[0] ?? tf)} placeholder="tf" width="w-20" />
          <label className={lab}>candles <input className={`${input} w-16`} type="number" min={100} max={40000} step={100} value={count} onChange={(e) => setCount(Math.max(100, Math.min(40000, Number(e.target.value) || 1500)))} /></label>
          {(needsExpiry || kind === 'script') && <label className={lab} title={kind === 'script' ? 'used only when the script has no expiry line' : 'how long the trade stays open, in minutes - exact on any chart timeframe (1 min is 1 min)'}>expiry (min) <input className={`${input} w-14`} type="number" min={1} max={600} value={expiry} onChange={(e) => setExpiry(Math.max(1, Number(e.target.value) || 1))} /></label>}
          <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#7c8aa5]" title="works on ANY source (built-in, native, indicator, candle, SMC, script): a signal is only taken when the last N signals that had already settled by then all won. Until N have settled nothing is taken."><input type="checkbox" checked={gateOn} onChange={(e) => setGateOn(e.target.checked)} />only after last <input className={`${input} w-10`} type="number" min={1} max={10} value={gateN} onChange={(e) => setGateN(Math.max(1, Math.min(10, Number(e.target.value) || 2)))} /> won</label>
          <label className={lab}>payout % <input className={`${input} w-12`} type="number" min={50} max={100} value={payout} onChange={(e) => setPayout(Math.max(50, Math.min(100, Number(e.target.value) || 85)))} /></label>
          <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#7c8aa5]" title="off = every trade risks the same fixed stake and nothing can run out. On = you start with a balance, and the replay shows whether it grows or is wiped out."><input type="checkbox" checked={useBal} onChange={(e) => setUseBal(e.target.checked)} />use starting balance</label>
          {useBal && <label className={lab}>balance <input className={`${input} w-20`} type="number" min={1} value={startBal} onChange={(e) => setStartBal(Math.max(1, Number(e.target.value) || 1000))} /></label>}
          {useBal && <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#7c8aa5]" title="stake = a percentage of the CURRENT balance: it grows after wins and shrinks after losses"><input type="checkbox" checked={compound} onChange={(e) => setCompound(e.target.checked)} />compounding</label>}
          {useBal && compound
            ? <label className={lab}>stake % of balance <input className={`${input} w-14`} type="number" min={0.1} max={100} step={0.5} value={stakePct} onChange={(e) => setStakePct(Math.max(0.1, Math.min(100, Number(e.target.value) || 5)))} /></label>
            : <label className={lab}>stake <input className={`${input} w-14`} type="number" min={1} value={stake} onChange={(e) => setStake(Math.max(1, Number(e.target.value) || 10))} /></label>}
          <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#7c8aa5]" title="skip a signal while a trade is still open, like the live traders do"><input type="checkbox" checked={oneAtATime} onChange={(e) => setOneAtATime(e.target.checked)} />one at a time</label>
        </div>
        <RegimeSliceBar value={regimeWants} onChange={setRegimeWants} />

        {kind === 'script' && (
          <div className="flex flex-col gap-1">
            <CodeAssistBar kind="msl" currentCode={script} onApply={setScript} context={{ asset: pair, tf, replay: 'yes', candles: count }} />
            <textarea className={`${input} h-28 w-full resize-y`} spellCheck={false} value={script} onChange={(e) => setScript(e.target.value)} />
          </div>
        )}
        {kind === 'saved' && (
          <div className="flex items-center gap-2"><SearchSelect label="strategy" options={mine.map((s) => ({ id: s.id, label: s.name, badge: liveOnly(s.script) ? 'live only' : undefined }))} value={savedId ? [savedId] : []} onChange={(v) => setSavedId(v[0] ?? '')} placeholder="search my strategies…" width="w-80" />
            <span className="font-mono text-[9px] text-[#4b5a72]">{mine.length ? `${mine.length} script strategies (includes everything sent from the Fuzz Lab)` : 'no script strategies saved yet'}</span></div>
        )}
        {kind === 'strategy' && (
          <div className="flex items-center gap-2"><SearchSelect label="strategy" options={stratOpts} value={stratId ? [stratId] : []} onChange={(v) => setStratId(v[0] ?? '')} placeholder="search all built-in strategies…" width="w-96" />
            <span className="font-mono text-[9px] text-[#4b5a72]">{stratOpts.length} built-in (Strategy Lab + built-in scripts)</span></div>
        )}
        {kind === 'indicator' && (
          <div className="flex flex-wrap items-center gap-2">
            <SearchSelect label="indicator" options={indFams.map((f) => ({ id: f.id, label: f.label, group: f.group, sub: f.desc }))} value={indId ? [indId] : []} onChange={(v) => setIndId(v[0] ?? '')} placeholder="search indicators…" width="w-64" />
            <SearchSelect label="rule" options={rules.map((r, i) => ({ id: String(i), label: r.label }))} value={rules.length ? [String(ruleIdx)] : []} onChange={(v) => setRuleIdx(Number(v[0] ?? 0))} placeholder={indId ? 'loading…' : 'pick an indicator first'} width="w-96" />
          </div>
        )}
        {kind === 'candle' && (
          <SearchSelect label="pattern" options={candleFams.map((f) => ({ id: f.id, label: f.label, group: f.group, sub: f.desc }))} value={candleId ? [candleId] : []} onChange={(v) => setCandleId(v[0] ?? '')} placeholder="search candle patterns…" width="w-72" />
        )}
        {kind === 'smc' && (
          <SearchSelect label="SMC concept" options={[{ id: 'ALL', label: 'All concepts (aggregate read)', sub: 'every concept that fires on the candle, majority direction' }, ...ALL_SMC_KINDS.map((k) => ({ id: k, label: k.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase()), sub: k }))]} value={smcKind ? [smcKind] : []} onChange={(v) => setSmcKind(v[0] ?? '')} placeholder="search SMC concepts…" width="w-72" />
        )}
        {(
          <div className="flex gap-1"><button type="button" className={chip(mode === 'follow')} onClick={() => setMode('follow')}>follow the signal</button><button type="button" className={chip(mode === 'fade')} onClick={() => setMode('fade')}>fade it (opposite)</button></div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {multiOn && <button type="button" disabled={!!mBusy} onClick={runAll} className="rounded border border-emerald-500/50 bg-emerald-500/10 px-3 py-1 font-mono text-[10px] uppercase text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50">{mBusy ? `running ${mBusy}…` : `run on ${multiPairs.length} pair${multiPairs.length === 1 ? '' : 's'}`}</button>}
          <button type="button" disabled={busy} onClick={run} className="rounded border border-cyan-500/50 bg-cyan-500/10 px-3 py-1 font-mono text-[10px] uppercase text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-50">{busy ? 'running…' : 'run replay'}</button>
          {data?.script && <button type="button" className={chip(showScript)} onClick={() => setShowScript((v) => !v)}>{showScript ? 'hide' : 'show'} the script that ran</button>}
          {data?.ok && <span className="font-mono text-[9.5px] text-[#7c8aa5]">{data.label} · {data.asset} {data.tf} · {total} candles · expiry {data.expiryMin ? fmtMin(data.expiryMin) : data.scriptExpiry ? "script's own (minutes)" : fmtMin(expiry)}{data.scriptExpiry ? ' (from script)' : ''} · {data.trades?.length ?? 0} signals</span>}
        </div>
        {msg && <div className="rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1 font-mono text-[10px] text-amber-300">{msg}</div>}
        {data?.unavailableSources && data.unavailableSources.length > 0 && <div className="font-mono text-[9.5px] text-amber-300/80">not available in this replay: {data.unavailableSources.join(', ')}</div>}
        {showScript && data?.script && <pre className="max-h-40 overflow-auto rounded border border-[#1c2739] bg-[#080d16] p-2 font-mono text-[10px] text-[#aab6cc]">{data.script}</pre>}
      </div>

      {multiOn && (Object.keys(mResults).length > 0 || Object.keys(mFailed).length > 0) && (
        <ReplayPortfolio results={mResults} failed={mFailed} onOpenPair={openPair} opts={{ gateOn, gateN, oneAtATime, maxOpen, useBal, startBal, compound, stakePct, stake, payout }} />
      )}

      <div className="flex min-h-[320px] flex-1 flex-col gap-1 rounded border border-[#1c2739] bg-[#0a101b] p-2">
        <div className="relative min-h-[260px] flex-1"><div ref={boxRef} className="absolute inset-0" />
          {!data && <div className="pointer-events-none absolute inset-0 flex items-center justify-center font-mono text-[11px] text-[#4b5a72]">pick or describe something, then press run replay</div>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={chip(false)} disabled={!total} onClick={() => seek(Math.min(data?.warmupBars ?? 0, total))} title="restart">⏮</button>
          <button type="button" className={chip(playing)} disabled={!total} onClick={() => { if (pos >= total) seek(data?.warmupBars ?? 0); setPlaying((v) => !v) }}>{playing ? '⏸ pause' : '▶ play'}</button>
          <button type="button" className={chip(false)} disabled={!total} onClick={() => { setPlaying(false); seek(Math.floor(pos) + 1) }} title="next candle">step ▸</button>
          <button type="button" className={chip(false)} disabled={!total} onClick={() => { setPlaying(false); const nx = baseTrades.find((t) => t.index + 1 > Math.floor(pos)); if (nx) seek(nx.index + 1) }} title="jump to the next trade">next trade ⏭</button>
          <div className="flex items-center gap-1"><span className="font-mono text-[9px] uppercase text-[#7c8aa5]">speed</span>{SPEEDS.map((s) => <button key={s} type="button" className={chip(speed === s)} onClick={() => setSpeed(s)}>{s}×</button>)}</div>
          <input type="range" className="min-w-[160px] flex-1" min={0} max={Math.max(1, total)} step={1} value={Math.floor(pos)} disabled={!total} onChange={(e) => { setPlaying(false); seek(Number(e.target.value)) }} />
          <span className="font-mono text-[9.5px] text-[#7c8aa5]">{Math.min(total, Math.floor(pos))}/{total}{candles && candles[Math.min(total - 1, Math.floor(pos))] ? ` · ${fmtT(candles[Math.min(total - 1, Math.floor(pos))][0])} UTC` : ''}</span>
        </div>
      </div>

      <div className="grid gap-2 md:grid-cols-[minmax(260px,1fr)_minmax(260px,2fr)]">
        <div className="flex flex-col gap-1 rounded border border-[#1c2739] bg-[#0a101b] p-2 font-mono text-[10px] text-[#aab6cc]">
          {useBal && stats.wiped && <div className="mb-1 rounded border border-rose-500/60 bg-rose-500/15 px-2 py-1 text-center text-[11px] font-bold uppercase tracking-wider text-rose-300">account wiped out{sim.wipedAt ? ` · ${fmtT(sim.wipedAt)} UTC` : ''}{stats.skipped ? ` · ${stats.skipped} later signal${stats.skipped === 1 ? '' : 's'} could not be taken` : ''}</div>}
          {useBal && (
            <div className="mb-1 grid grid-cols-2 gap-x-3 gap-y-0.5 rounded border border-[#1c2739] bg-[#080d16] px-2 py-1">
              <span>balance</span><span className={`text-right font-bold ${stats.balance >= startBal ? 'text-emerald-400' : 'text-rose-400'}`}>{stats.balance.toFixed(2)}{stats.reserved ? <span className="font-normal text-[#4b5a72]"> (+{stats.reserved.toFixed(2)} in open trades)</span> : null}</span>
              <span>started with</span><span className="text-right">{startBal.toFixed(2)}</span>
              <span>return</span><span className={`text-right ${stats.balance >= startBal ? 'text-emerald-400' : 'text-rose-400'}`}>{(((stats.balance - startBal) / startBal) * 100).toFixed(1)}%</span>
              <span>lowest / highest</span><span className="text-right">{stats.low.toFixed(2)} / {stats.peak.toFixed(2)}</span>
              <span>stake</span><span className="text-right text-[#7c8aa5]">{compound ? `${stakePct}% of balance` : `fixed ${stake}`}</span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
            <span>trades</span><span className="text-right">{stats.settled.length}{stats.open.length ? ` (+${stats.open.length} open)` : ''}</span>
            <span>wins / losses</span><span className="text-right"><b className="text-emerald-400">{stats.wins}</b> / <b className="text-rose-400">{stats.losses}</b>{stats.ties ? <span className="text-[#4b5a72]"> (+{stats.ties} ties, refunded)</span> : null}</span>
            <span>win rate</span><span className="text-right">{stats.wr === null ? '-' : `${stats.wr.toFixed(1)}%`} <span className="text-[#4b5a72]">(break-even {stats.be.toFixed(1)}%)</span></span>
            <span>profit / loss</span><span className={`text-right ${stats.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{stats.pnl >= 0 ? '+' : ''}{stats.pnl.toFixed(2)}</span>
            <span>max drawdown</span><span className="text-right">{stats.dd.toFixed(2)}</span>
            <span>best win / loss streak</span><span className="text-right">{stats.bestW} / {stats.worstL}</span>
          </div>
          <svg viewBox="0 0 200 50" className="mt-1 h-14 w-full" preserveAspectRatio="none">
            {stats.curve.length > 1 && (() => {
              const z = useBal ? startBal : 0
              const lo = Math.min(...stats.curve, z), hi = Math.max(...stats.curve, z), sp = hi - lo || 1
              const pts = stats.curve.map((v, i) => `${(i / (stats.curve.length - 1)) * 200},${48 - ((v - lo) / sp) * 46}`).join(' ')
              return <><line x1="0" x2="200" y1={48 - ((z - lo) / sp) * 46} y2={48 - ((z - lo) / sp) * 46} stroke="#2a3750" strokeDasharray="2 2" /><polyline points={pts} fill="none" stroke={stats.pnl >= 0 ? UP : DOWN} strokeWidth="1.2" vectorEffect="non-scaling-stroke" /></>
            })()}
          </svg>
        </div>
        <div className="max-h-56 overflow-auto rounded border border-[#1c2739] bg-[#0a101b] p-2">
          <table className="w-full font-mono text-[9.5px] text-[#aab6cc]">
            <thead className="text-left text-[#4b5a72]"><tr><th>#</th><th>time (UTC)</th><th>side</th><th>expiry</th><th>entry</th><th>exit</th><th>result</th></tr></thead>
            <tbody>
              {[...stats.open.map((t) => ({ t, open: true })), ...[...stats.settled].reverse().map((t) => ({ t, open: false }))].map(({ t, open }) => (
                <tr key={t.index} className="cursor-pointer hover:bg-[#101a2b]" onClick={() => { setPlaying(false); seek(t.index + 1) }}>
                  <td>{baseTrades.indexOf(t) + 1}</td><td>{fmtT(t.time)}</td><td className={t.direction === 'call' ? 'text-emerald-400' : 'text-rose-400'}>{t.direction}</td><td>{fmtMin((t.expirySec ?? t.expiryBars * (data?.barSeconds ?? 60)) / 60)}</td><td>{t.entry}</td><td>{open ? '…' : t.exit}</td>
                  <td className={open ? 'text-amber-300' : t.win ? 'text-emerald-400' : isTie(t) ? 'text-[#7c8aa5]' : 'text-rose-400'}>{open ? `open · ${(sim.info.get(t)?.stake ?? stake).toFixed(2)}` : t.win ? `WIN +${(((sim.info.get(t)?.stake ?? stake) * payout) / 100).toFixed(2)}` : isTie(t) ? 'TIE · refunded' : `LOSS -${(sim.info.get(t)?.stake ?? stake).toFixed(2)}`}</td>
                </tr>
              ))}
              {!baseTrades.length && <tr><td colSpan={7} className="py-2 text-[#4b5a72]">trades appear here as the replay plays</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
