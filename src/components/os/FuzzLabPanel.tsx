'use client'

// IQAIR//OS - Fuzz Lab tab
// Searches a large space of indicator setups (MA types / periods / crosses, RSI, Stochastic, Bollinger, MACD, fractals, combinations of them,
// and the `input`s of your own MSL strategy) on archived candles and shows the top setups. Setups are RANKED on a training slice and then
// SCORED on unseen data with a lower bound widened for the number of candidates tried - a setup is only marked "survives" if it still beats
// breakeven there. Backed by /fuzz_start, /fuzz, /fuzz_cancel (plugins/fuzzlab.ts, analytics/fuzzlab.ts). Archived history only; nothing here
// places an order, and a survivor is a candidate to shadow-trade, not a promise.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FuzzMslSetup, FuzzPairResult, FuzzSetup, FuzzState, FuzzVerdict, MetaStrategySpec } from '@/lib/os/client'
import { cancelFuzz, getFuzz, getMetaStrategies, saveMetaStrategy, startFuzz } from '@/lib/os/client'

interface FuzzLabPanelProps {
  /** the pair currently on the chart, used as the default */
  asset?: string
  onError?: (msg: string) => void
}

const TFS = ['30s', '1m', '2m', '5m', '15m']
const EXPIRIES = [1, 2, 3, 5, 10]
const FAMILIES: [string, string][] = [
  ['macross', 'MA cross'], ['pricema', 'Price x MA'], ['rsi', 'RSI'], ['stoch', 'Stochastic'], ['bb', 'Bollinger'], ['macd', 'MACD'], ['fractal', 'Fractal'],
]
const STORAGE_KEY = 'iqos.fuzzlab.v1'
const POLL_MS = 1500

const pct = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(d)}%`)
const VERDICT: Record<FuzzVerdict, { label: string; cls: string; hint: string }> = {
  survives: { label: 'survives', cls: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300', hint: 'still beats breakeven on unseen data after accounting for how many setups were tried' },
  borderline: { label: 'borderline', cls: 'border-amber-500/40 bg-amber-500/10 text-amber-300', hint: 'beats breakeven at a plain 95% bound but not once the number of candidates is accounted for' },
  'does-not-survive': { label: 'no edge shown', cls: 'border-[#2a3750] bg-[#141d2e] text-[#7c8aa5]', hint: 'its unseen-data result does not clear breakeven' },
}

function copy(text: string) { try { void navigator.clipboard.writeText(text) } catch { /* clipboard blocked */ } }

/** put tuned values into a script's `input name = default` lines */
function applyInputs(script: string, values: Record<string, number | boolean | string>): string {
  let out = script
  for (const [k, v] of Object.entries(values)) {
    const lit = typeof v === 'string' ? `"${v}"` : String(v)
    out = out.replace(new RegExp(`^(\\s*input\\s+${k}\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s]+)`, 'm'), `$1${lit}`)
  }
  return out
}

function Stat({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <div className="flex flex-col rounded border border-[#141d2e] bg-[#080d16] px-1.5 py-1">
      <span className="font-mono text-[7.5px] uppercase tracking-wider text-[#4b5a72]">{k}</span>
      <span className={`font-mono text-[10.5px] font-bold ${tone ?? 'text-[#dbe4f0]'}`}>{v}</span>
    </div>
  )
}

function Bar({ label, v, be }: { label: string; v: number | null; be: number }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-14 shrink-0 font-mono text-[8px] uppercase text-[#4b5a72]">{label}</span>
      <div className="relative h-[5px] flex-1 overflow-hidden rounded bg-[#141d2e]">
        <div className={`h-full ${v !== null && v >= be ? 'bg-emerald-500/70' : 'bg-rose-500/60'}`} style={{ width: `${Math.max(0, Math.min(100, (v ?? 0) * 100))}%` }} />
        <div className="absolute top-0 h-full w-px bg-amber-300/80" style={{ left: `${be * 100}%` }} title={`breakeven ${pct(be)}`} />
      </div>
      <span className="w-12 shrink-0 text-right font-mono text-[9px] text-[#aab6cc]">{pct(v)}</span>
    </div>
  )
}

function Badge({ v }: { v: FuzzVerdict }) {
  const m = VERDICT[v]
  return <span title={m.hint} className={`rounded border px-1.5 font-mono text-[8.5px] font-bold uppercase ${m.cls}`}>{m.label}</span>
}

function Detail({ s, be, children }: { s: FuzzSetup | FuzzMslSetup; be: number; children?: React.ReactNode }) {
  return (
    <div className="mt-1 space-y-1.5 border-t border-[#141d2e] pt-1.5">
      <div className="font-mono text-[9px] leading-snug text-[#aab6cc]">{s.verdictWhy}</div>
      <div className="space-y-0.5">
        <Bar label="train" v={s.train.winRate} be={be} />
        <Bar label="holdout" v={s.holdout.winRate} be={be} />
        <Bar label="hold 1/2" v={s.holdout.folds[0]} be={be} />
        <Bar label="hold 2/2" v={s.holdout.folds[1]} be={be} />
      </div>
      <div className="grid grid-cols-3 gap-1">
        <Stat k="train trades" v={String(s.train.trades)} />
        <Stat k="holdout trades" v={String(s.holdout.trades)} />
        <Stat k="all trades" v={String(s.all.trades)} />
        <Stat k="holdout low 95%" v={pct(s.holdout.low95)} tone={s.holdout.low95 !== null && s.holdout.low95 > be ? 'text-emerald-300' : undefined} />
        <Stat k="low, widened" v={pct(s.holdout.lowDeflated)} tone={s.holdout.lowDeflated !== null && s.holdout.lowDeflated > be ? 'text-emerald-300' : undefined} />
        <Stat k="breakeven" v={pct(be)} />
        <Stat k="calls" v={`${s.calls.trades} · ${pct(s.calls.winRate, 0)}`} />
        <Stat k="puts" v={`${s.puts.trades} · ${pct(s.puts.winRate, 0)}`} />
        <Stat k="worst streak" v={`${s.maxLosingStreak} losses`} />
        <Stat k="expectancy / $1" v={s.all.expectancy === null ? 'n/a' : s.all.expectancy.toFixed(3)} tone={s.all.expectancy !== null && s.all.expectancy > 0 ? 'text-emerald-300' : 'text-rose-300'} />
        <Stat k="best hour UTC" v={s.bestHourUtc ? `${s.bestHourUtc.hour}h · ${pct(s.bestHourUtc.winRate, 0)} (${s.bestHourUtc.trades})` : 'n/a'} />
        <Stat k="worst hour UTC" v={s.worstHourUtc ? `${s.worstHourUtc.hour}h · ${pct(s.worstHourUtc.winRate, 0)} (${s.worstHourUtc.trades})` : 'n/a'} />
      </div>
      <div className="rounded border border-[#2a3750] bg-[#0b1220] px-1.5 py-1 font-mono text-[8.5px] leading-snug text-[#7c8aa5]">
        <span className="text-amber-300">luck check: </span>{s.luckBaseline.note}. Compare it with the train win rate above.
      </div>
      {children}
    </div>
  )
}

function BuiltinCard({ s, be, onSave }: { s: FuzzSetup; be: number; onSave: (name: string, script: string) => void }) {
  const [open, setOpen] = useState(s.rank === 1)
  return (
    <div className="rounded border border-[#1c2739] bg-[#0a101b] px-2 py-1.5">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 text-left">
        <span className="font-mono text-[10px] font-bold text-[#4b5a72]">#{s.rank}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] font-bold text-[#dbe4f0]" title={s.title}>{s.title}</span>
        <Badge v={s.verdict} />
        <span className="font-mono text-[9px] text-[#aab6cc]" title="win rate on data the search never saw, and how many trades that is">
          holdout {pct(s.holdout.winRate)} · {s.holdout.trades}t
        </span>
        <span className="font-mono text-[9px] text-[#7c8aa5]">exp {s.expiryBars} bar{s.expiryBars === 1 ? '' : 's'} ({s.expiryMin} min)</span>
      </button>
      {open && (
        <Detail s={s} be={be}>
          <div className="font-mono text-[8.5px] leading-snug text-[#7c8aa5]">{s.entryNote}</div>
          {s.verifiedWithMsl && (
            <div className={`font-mono text-[8.5px] ${s.verifiedWithMsl.match ? 'text-emerald-300/80' : 'text-rose-300'}`}>
              {s.verifiedWithMsl.match ? 'MSL script checked: it fires the same trades as the search measured' : `MSL script does NOT match the search (${s.verifiedWithMsl.mslTrades} vs ${s.verifiedWithMsl.nativeTrades} trades) - do not trust it`}
              {' '}(last 1200 bars)
            </div>
          )}
          <pre className="max-h-40 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{s.msl}</pre>
          <div className="flex gap-1.5">
            <button type="button" onClick={() => copy(s.msl)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">copy MSL</button>
            <button type="button" onClick={() => onSave(`Fuzz: ${s.title}`.slice(0, 60), s.msl)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-emerald-500/50 hover:text-emerald-300" title="saves it as a Meta-Strategy you can assign to a trader slot">save as strategy</button>
          </div>
        </Detail>
      )}
    </div>
  )
}

function MslCard({ s, be, script, name, onSave }: { s: FuzzMslSetup; be: number; script: string; name: string; onSave: (name: string, script: string) => void }) {
  const [open, setOpen] = useState(s.rank === 1)
  const changed = Object.entries(s.changedFromDefault)
  const text = changed.length ? changed.map(([k, v]) => `${k} = ${v}`).join(', ') : 'your defaults'
  return (
    <div className="rounded border border-[#1c2739] bg-[#0a101b] px-2 py-1.5">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 text-left">
        <span className="font-mono text-[10px] font-bold text-[#4b5a72]">#{s.rank}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] font-bold text-[#dbe4f0]" title={text}>{text}</span>
        <Badge v={s.verdict} />
        <span className="font-mono text-[9px] text-[#aab6cc]">holdout {pct(s.holdout.winRate)} · {s.holdout.trades}t</span>
        <span className="font-mono text-[9px] text-[#7c8aa5]">exp {s.expiryBars} bar{s.expiryBars === 1 ? '' : 's'}</span>
      </button>
      {open && (
        <Detail s={s} be={be}>
          <pre className="max-h-32 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{JSON.stringify(s.inputs, null, 2)}</pre>
          <div className="flex gap-1.5">
            <button type="button" onClick={() => copy(JSON.stringify(s.inputs))} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">copy inputs</button>
            <button type="button" onClick={() => onSave(`${name} (fuzz tuned)`.slice(0, 60), applyInputs(script, s.inputs))} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-emerald-500/50 hover:text-emerald-300" title="saves a COPY of your script with these values as its defaults">save tuned copy</button>
          </div>
        </Detail>
      )}
    </div>
  )
}

export default function FuzzLabPanel({ asset, onError }: FuzzLabPanelProps) {
  const [mode, setMode] = useState<'builtin' | 'msl'>('builtin')
  const [pairs, setPairs] = useState(asset ?? 'EURUSD')
  const [tf, setTf] = useState('1m')
  const [bars, setBars] = useState(3000)
  const [exp, setExp] = useState<number[]>([1, 2, 3, 5])
  const [payout, setPayout] = useState(85)
  const [fams, setFams] = useState<string[]>(FAMILIES.map((f) => f[0]))
  const [thin, setThin] = useState(1)
  const [script, setScript] = useState('')
  const [scriptName, setScriptName] = useState('My strategy')
  const [trials, setTrials] = useState(200)
  const [budget, setBudget] = useState(120)
  const [saved, setSaved] = useState<MetaStrategySpec[]>([])
  const [state, setState] = useState<FuzzState | null>(null)
  const [pairTab, setPairTab] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  // remember the form (per-viewer convenience only)
  useEffect(() => {
    try {
      const j = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
      if (j) { if (j.mode) setMode(j.mode); if (j.tf) setTf(j.tf); if (j.bars) setBars(j.bars); if (Array.isArray(j.exp)) setExp(j.exp); if (j.payout) setPayout(j.payout); if (Array.isArray(j.fams)) setFams(j.fams); if (j.trials) setTrials(j.trials) }
    } catch { /* storage blocked */ }
  }, [])
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ mode, tf, bars, exp, payout, fams, trials })) } catch { /* storage blocked */ }
  }, [mode, tf, bars, exp, payout, fams, trials])
  useEffect(() => { if (asset && !pairs.trim()) setPairs(asset) }, [asset, pairs])
  useEffect(() => {
    getMetaStrategies().then((r) => setSaved(r.strategies.filter((s) => s.script))).catch(() => {})
  }, [])

  const poll = useCallback(async () => {
    try { setState(await getFuzz()) } catch (e) { onError?.(e instanceof Error ? e.message : String(e)) }
  }, [onError])
  useEffect(() => { void poll() }, [poll])
  useEffect(() => {
    if (state?.status !== 'running') { if (timer.current) { clearInterval(timer.current); timer.current = null } return }
    if (!timer.current) timer.current = setInterval(() => { void poll() }, POLL_MS)
    return () => { if (timer.current) { clearInterval(timer.current); timer.current = null } }
  }, [state?.status, poll])

  const running = state?.status === 'running'
  const results: FuzzPairResult[] = state?.results ?? []
  useEffect(() => { if (results.length && (!pairTab || !results.some((r) => r.asset === pairTab))) setPairTab(results[0].asset) }, [results, pairTab])
  const cur = results.find((r) => r.asset === pairTab) ?? null

  const toggle = <T,>(arr: T[], v: T): T[] => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v])

  const start = async () => {
    setMsg(null)
    const assets = pairs.split(/[\s,;]+/).map((a) => a.trim().toUpperCase()).filter(Boolean)
    if (!assets.length) { setMsg('Add at least one pair.'); return }
    if (!exp.length) { setMsg('Pick at least one expiry.'); return }
    if (mode === 'msl' && !script.trim()) { setMsg('Paste or pick a strategy script first.'); return }
    if (mode === 'builtin' && !fams.length) { setMsg('Pick at least one indicator family.'); return }
    try {
      const r = await startFuzz({
        mode, assets, tf, bars, expiryBars: exp, payout: payout / 100,
        ...(mode === 'builtin' ? { families: fams, thin } : { script, trials, budgetSec: budget }),
      })
      if (!r.ok) { setMsg(r.error ?? 'could not start'); return }
      setPairTab(null)
      await poll()
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)) }
  }
  const cancel = async () => { try { await cancelFuzz(); await poll() } catch (e) { setMsg(e instanceof Error ? e.message : String(e)) } }
  const save = async (name: string, src: string) => {
    try {
      const r = await saveMetaStrategy({ name, mode: 'all', conditions: [], script: src })
      setMsg(r.ok ? `Saved "${name}" in Meta-Strategy. It is not armed anywhere - assign it to a trader slot yourself.` : r.error ?? 'save failed')
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)) }
  }

  const pct2 = useMemo(() => {
    const p = state?.progress
    if (!p || !p.total) return 0
    const within = p.phaseTotal ? Math.min(1, p.phaseDone / p.phaseTotal) : 0
    return Math.min(100, ((p.done + (running ? within : 0)) / p.total) * 100)
  }, [state, running])

  const input = 'rounded border border-[#2a3750] bg-[#080d16] px-1.5 py-0.5 font-mono text-[10px] text-[#dbe4f0] outline-none focus:border-cyan-500/50'
  const chip = (on: boolean) => `rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${on ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300' : 'border-[#2a3750] text-[#7c8aa5] hover:text-[#aab6cc]'}`

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-auto p-2">
      <div className="flex flex-wrap items-center gap-2 rounded border border-[#1c2739] bg-[#0a101b] p-2">
        <div className="flex gap-1">
          <button type="button" className={chip(mode === 'builtin')} onClick={() => setMode('builtin')}>indicators + combos</button>
          <button type="button" className={chip(mode === 'msl')} onClick={() => setMode('msl')}>my MSL strategy</button>
        </div>
        <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]">pairs
          <input className={`${input} w-48`} value={pairs} onChange={(e) => setPairs(e.target.value)} placeholder="EURUSD, GBPUSD-OTC" />
        </label>
        {asset && <button type="button" className={chip(false)} onClick={() => setPairs(asset)}>use {asset}</button>}
        <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]">tf
          <select className={input} value={tf} onChange={(e) => setTf(e.target.value)}>{TFS.map((t) => <option key={t}>{t}</option>)}</select>
        </label>
        <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]" title="archived bars per pair (700-5000). More history = stronger conclusions">bars
          <input type="number" className={`${input} w-16`} value={bars} min={700} max={5000} onChange={(e) => setBars(Math.max(700, Math.min(5000, Number(e.target.value) || 3000)))} />
        </label>
        <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]" title="sets the breakeven win rate">payout %
          <input type="number" className={`${input} w-12`} value={payout} min={50} max={100} onChange={(e) => setPayout(Math.max(50, Math.min(100, Number(e.target.value) || 85)))} />
        </label>
        <div className="flex items-center gap-1">
          <span className="font-mono text-[9px] uppercase text-[#4b5a72]" title="expiry in BARS of the chosen timeframe">expiry (bars)</span>
          {EXPIRIES.map((e) => <button key={e} type="button" className={chip(exp.includes(e))} onClick={() => setExp((a) => toggle(a, e))}>{e}</button>)}
        </div>
        {mode === 'builtin' ? (
          <>
            <div className="flex flex-wrap items-center gap-1">
              {FAMILIES.map(([id, label]) => <button key={id} type="button" className={chip(fams.includes(id))} onClick={() => setFams((a) => toggle(a, id))}>{label}</button>)}
            </div>
            <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]" title="1 = the full grid, 2 = every second value (faster, coarser)">grid
              <select className={input} value={thin} onChange={(e) => setThin(Number(e.target.value))}><option value={1}>full</option><option value={2}>coarse</option></select>
            </label>
          </>
        ) : (
          <>
            <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]" title="random input sets to try (your own defaults are always tried too)">trials
              <input type="number" className={`${input} w-14`} value={trials} min={10} max={1000} onChange={(e) => setTrials(Math.max(10, Math.min(1000, Number(e.target.value) || 200)))} />
            </label>
            <label className="flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]" title="stop sampling after this long, per pair">time cap s
              <input type="number" className={`${input} w-14`} value={budget} min={10} max={900} onChange={(e) => setBudget(Math.max(10, Math.min(900, Number(e.target.value) || 120)))} />
            </label>
          </>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {running ? (
            <button type="button" onClick={cancel} className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-0.5 font-mono text-[10px] font-bold uppercase text-rose-300">cancel</button>
          ) : (
            <button type="button" onClick={start} className="rounded border border-cyan-500/50 bg-cyan-500/10 px-3 py-0.5 font-mono text-[10px] font-bold uppercase text-cyan-300 hover:bg-cyan-500/20">run fuzz</button>
          )}
        </div>
      </div>

      {mode === 'msl' && (
        <div className="flex flex-col gap-1 rounded border border-[#1c2739] bg-[#0a101b] p-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[9px] uppercase text-[#4b5a72]">script</span>
            <select
              className={`${input} max-w-[18rem]`}
              value=""
              onChange={(e) => { const s = saved.find((x) => x.id === e.target.value); if (s?.script) { setScript(s.script); setScriptName(s.name) } }}
            >
              <option value="">load a saved strategy…</option>
              {saved.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <span className="font-mono text-[8.5px] text-[#4b5a72]">Only inputs with a min and max (or booleans / options) are swept: <span className="text-[#7c8aa5]">input len = 14 min 5 max 50</span></span>
          </div>
          <textarea className={`${input} h-28 w-full resize-y`} value={script} onChange={(e) => setScript(e.target.value)} spellCheck={false} placeholder="paste an MSL strategy with swept inputs" />
        </div>
      )}

      {msg && <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 font-mono text-[9.5px] text-amber-200">{msg}</div>}
      {state?.status === 'error' && <div className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 font-mono text-[9.5px] text-rose-200">{state.error}</div>}

      {state && state.status !== 'idle' && (
        <div className="rounded border border-[#1c2739] bg-[#0a101b] px-2 py-1.5">
          <div className="flex items-center gap-2 font-mono text-[9.5px] text-[#aab6cc]">
            <span className="uppercase text-[#4b5a72]">{running ? 'searching' : state.status}</span>
            <span>{state.progress.current ?? ''}</span>
            <span className="text-[#7c8aa5]">{running ? state.progress.phase : ''}</span>
            <span className="ml-auto text-[#7c8aa5]">{state.progress.done}/{state.progress.total} pairs</span>
          </div>
          <div className="mt-1 h-[4px] overflow-hidden rounded bg-[#141d2e]"><div className="h-full bg-cyan-500/70 transition-all" style={{ width: `${pct2}%` }} /></div>
          {state.skipped.length > 0 && (
            <div className="mt-1 font-mono text-[8.5px] text-[#7c8aa5]">skipped: {state.skipped.map((s) => `${s.asset} (${s.reason})`).join('; ')}</div>
          )}
        </div>
      )}

      {results.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {results.map((r) => {
            const n = r.builtin ? r.builtin.top.filter((t) => t.verdict === 'survives').length : r.msl ? r.msl.top.filter((t) => t.verdict === 'survives').length : 0
            return (
              <button key={r.asset} type="button" className={chip(pairTab === r.asset)} onClick={() => setPairTab(r.asset)}>
                {r.asset}{r.otc ? ' otc' : ''} · {n} survive{n === 1 ? 's' : ''}
              </button>
            )
          })}
        </div>
      )}

      {cur?.builtin && (
        <div className="space-y-1.5">
          <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">
            {cur.builtin.trialsTrain.toLocaleString()} setup/expiry trials searched ({cur.builtin.components} single ideas, {cur.builtin.combos} combinations) on {cur.builtin.trainBars} train bars; the best {cur.builtin.trialsHoldout} were scored on {cur.builtin.holdoutBars} unseen bars. Breakeven {pct(cur.builtin.breakeven)}. {cur.builtin.note}
          </div>
          {cur.builtin.top.map((s) => <BuiltinCard key={`${cur.asset}-${s.rank}`} s={s} be={cur.builtin!.breakeven} onSave={save} />)}
        </div>
      )}

      {cur?.msl && (
        <div className="space-y-1.5">
          <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">
            {cur.msl.trialsRun} input sets tried{cur.msl.stoppedEarly ? ' (stopped at the time cap)' : ''} over {cur.msl.sweepable.join(', ')}. Your defaults: {cur.msl.baseline ? `${cur.msl.baseline.trades} trades, ${pct(cur.msl.baseline.winRate)} overall, ${pct(cur.msl.baseline.holdoutWinRate)} on unseen data` : 'n/a'}. Breakeven {pct(cur.msl.breakeven)}. {cur.msl.note}
          </div>
          {cur.msl.top.map((s) => <MslCard key={`${cur.asset}-${s.rank}`} s={s} be={cur.msl!.breakeven} script={script} name={scriptName} onSave={save} />)}
        </div>
      )}

      {!state || state.status === 'idle' ? (
        <div className="rounded border border-dashed border-[#2a3750] p-3 font-mono text-[10px] leading-relaxed text-[#7c8aa5]">
          Pick pairs, a timeframe and what to search, then run. The lab tries thousands of setups on archived candles, ranks them on the first 60% of the history and scores the best on the rest it never saw.
          A setup is only marked <span className="text-emerald-300">survives</span> if it still beats breakeven there after accounting for how many setups were tried. Even a survivor is a candidate to shadow-trade first, not a promise.
          Expiry is counted in bars of the chosen timeframe; the broker sets the real expiry from its own clock.
        </div>
      ) : null}
    </div>
  )
}
