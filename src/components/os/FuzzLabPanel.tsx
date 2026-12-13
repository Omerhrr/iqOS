'use client'

// IQAIR//OS - Fuzz Lab tab
// Searches a large space of indicator setups (MA types / periods / crosses, RSI, Stochastic, Bollinger, MACD, fractals, ROC, Z-score, ADX, PSAR,
// StochRSI, SMI, combinations of them), the `input`s of one of your MSL strategies, or the parameters of a Strategy Lab strategy, on archived
// candles for one or MANY pairs. Setups are RANKED on a training slice and SCORED on unseen data with a lower bound widened for the number of
// candidates tried - a setup is only marked "survives" if it still beats breakeven there. Each result also shows WHEN it works (weekday, session,
// 2-hour block). Backed by /fuzz_catalog, /fuzz_start, /fuzz, /fuzz_cancel (plugins/fuzzlab.ts, analytics/fuzzlab.ts). Archived history only; nothing
// here places an order, and a survivor is a candidate to shadow-trade, not a promise.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AssetRow, FuzzCatalog, FuzzHistory, FuzzMslResult, FuzzMslSetup, FuzzRegimeId, FuzzRegimeSection, FuzzPairResult, FuzzSetup, FuzzState, FuzzVerdict, FuzzWhen, FuzzWhenSlice, MetaStrategySpec } from '@/lib/os/client'
import { openInReplayLab } from './ReplayLab'
import { combineRegimeScripts, cancelFuzz, clearFuzz, getFuzz, getFuzzCatalog, getFuzzHistory, sendSetupToTrader, setFuzzSchedule, getMetaStrategies, saveMetaStrategy, startFuzz } from '@/lib/os/client'

interface FuzzLabPanelProps {
  /** the pair currently on the chart, used as the default */
  asset?: string
  /** every pair the OS knows (for the searchable picker) */
  assets?: AssetRow[]
  onError?: (msg: string) => void
}

type Mode = 'builtin' | 'msl' | 'strategy'
const TFS = ['30s', '1m', '2m', '5m', '15m']
const EXPIRIES = [1, 2, 3, 5, 10, 15, 30, 45, 60]
const STORAGE_KEY = 'iqos.fuzzlab.v2'
const POLL_MS = 1500
const MAX_PAIRS = 20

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

// ------------------------------------------------------------------ searchable dropdowns
export interface Opt { id: string; label: string; sub?: string; group?: string; badge?: string }

function useOutside(onOut: () => void) {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onOut() }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [onOut])
  return ref
}

/** searchable dropdown; `multi` allows many picks, with select-shown and clear-all */
export function SearchSelect({ options, value, onChange, multi, placeholder, label, max, width = 'w-72' }: {
  options: Opt[]; value: string[]; onChange: (v: string[]) => void; multi?: boolean; placeholder: string; label?: string; max?: number; width?: string
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const close = useCallback(() => setOpen(false), [])
  const ref = useOutside(close)
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase()
    // the name matches anywhere; the group and description only on a word START, so "rsi" does not pull in "reversion"
    const starts = (x: string) => x.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.startsWith(t))
    return t ? options.filter((o) => o.label.toLowerCase().includes(t) || starts(o.group ?? '') || starts(o.sub ?? '')) : options
  }, [options, q])
  const groups = useMemo(() => {
    const m = new Map<string, Opt[]>()
    for (const o of shown) { const g = o.group ?? ''; if (!m.has(g)) m.set(g, []); m.get(g)!.push(o) }
    return [...m.entries()]
  }, [shown])
  const set = new Set(value)
  const toggle = (id: string) => {
    if (!multi) { onChange([id]); setOpen(false); return }
    onChange(set.has(id) ? value.filter((x) => x !== id) : [...value, id])
  }
  const byId = useMemo(() => new Map(options.map((o) => [o.id, o])), [options])
  const summary = value.length === 0 ? placeholder : multi ? `${value.length} selected` : byId.get(value[0])?.label ?? value[0]
  return (
    <div ref={ref} className="relative">
      <div className="flex items-center gap-1">
        {label && <span className="font-mono text-[9px] uppercase text-[#4b5a72]">{label}</span>}
        <button type="button" onClick={() => setOpen((o) => !o)} className={`flex ${width} items-center justify-between gap-2 rounded border border-[#2a3750] bg-[#080d16] px-1.5 py-0.5 text-left font-mono text-[10px] ${value.length ? 'text-[#dbe4f0]' : 'text-[#4b5a72]'} hover:border-cyan-500/50`}>
          <span className="truncate">{summary}</span>
          <span className="text-[8px] text-[#4b5a72]">{open ? '▲' : '▼'}</span>
        </button>
        {multi && value.length > 0 && (
          <button type="button" onClick={() => onChange([])} title="clear all" className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#7c8aa5] hover:border-rose-500/50 hover:text-rose-300">clear</button>
        )}
      </div>
      {open && (
        <div className={`absolute left-0 top-full z-50 mt-1 ${width === 'w-72' ? 'w-80' : 'w-96'} max-w-[90vw] rounded border border-[#2a3750] bg-[#0a101b] shadow-xl`}>
          <div className="border-b border-[#1c2739] p-1.5">
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="search…" className="w-full rounded border border-[#2a3750] bg-[#080d16] px-1.5 py-0.5 font-mono text-[10px] text-[#dbe4f0] outline-none focus:border-cyan-500/50" />
          </div>
          <div className="max-h-72 overflow-auto py-0.5">
            {groups.length === 0 && <div className="px-2 py-2 font-mono text-[10px] text-[#4b5a72]">nothing matches</div>}
            {groups.map(([g, list]) => (
              <div key={g || 'all'}>
                {g && <div className="sticky top-0 bg-[#0a101b] px-2 pt-1 font-mono text-[8px] uppercase tracking-wider text-[#4b5a72]">{g}</div>}
                {list.map((o) => (
                  <button key={o.id} type="button" onClick={() => toggle(o.id)} title={o.sub} className={`flex w-full items-center gap-1.5 px-2 py-0.5 text-left hover:bg-[#141d2e] ${set.has(o.id) ? 'bg-cyan-500/5' : ''}`}>
                    {multi && <span className={`inline-block h-2.5 w-2.5 shrink-0 rounded-sm border ${set.has(o.id) ? 'border-cyan-400 bg-cyan-400/70' : 'border-[#3d4d66]'}`} />}
                    <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[#dbe4f0]">{o.label}</span>
                    {o.sub && <span className="max-w-[9rem] shrink truncate font-mono text-[8.5px] text-[#4b5a72]">{o.sub}</span>}
                    {o.badge && <span className="rounded border border-[#2a3750] px-1 font-mono text-[7.5px] uppercase text-[#7c8aa5]">{o.badge}</span>}
                  </button>
                ))}
              </div>
            ))}
          </div>
          <div className="flex items-center gap-1.5 border-t border-[#1c2739] p-1.5">
            {multi && <button type="button" onClick={() => { const ids = new Set(value); for (const o of shown) { if (max && ids.size >= max) break; ids.add(o.id) } onChange([...ids]) }} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50">select shown{q ? ` (${shown.length})` : ''}</button>}
            {multi && <button type="button" onClick={() => onChange([])} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-rose-500/50 hover:text-rose-300">clear all</button>}
            <button type="button" onClick={() => setOpen(false)} className="ml-auto rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#7c8aa5]">done</button>
          </div>
        </div>
      )}
    </div>
  )
}

/** chips of the current picks, each removable */
function Chips({ ids, labels, onRemove }: { ids: string[]; labels: Map<string, string>; onRemove: (id: string) => void }) {
  if (!ids.length) return null
  return (
    <div className="flex flex-wrap gap-1">
      {ids.map((id) => (
        <button key={id} type="button" onClick={() => onRemove(id)} title="remove" className="flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/5 px-1.5 py-0 font-mono text-[9px] text-cyan-200 hover:border-rose-500/50 hover:text-rose-300">
          {labels.get(id) ?? id}<span className="text-[8px]">×</span>
        </button>
      ))}
    </div>
  )
}

// ------------------------------------------------------------------ result pieces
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

/** one row of vertical win-rate bars (weekday / session / 2-hour block) with the breakeven line */
function SliceBars({ title, slices, be, minSlice, short }: { title: string; slices: FuzzWhenSlice[]; be: number; minSlice: number; short?: (s: FuzzWhenSlice) => string }) {
  return (
    <div>
      <div className="mb-0.5 font-mono text-[8px] uppercase tracking-wider text-[#4b5a72]">{title}</div>
      <div className="flex items-end gap-1">
        {slices.map((s) => {
          const enough = s.trades >= minSlice && s.winRate !== null
          return (
            <div key={s.key} className="flex min-w-0 flex-1 flex-col items-center gap-0.5" title={`${s.label}: ${s.trades} trade${s.trades === 1 ? '' : 's'}${s.winRate !== null ? `, ${pct(s.winRate)} win` : ''}${s.low95 !== null ? `, lower bound ${pct(s.low95)}` : ''}${enough ? '' : ` (needs ${minSlice}+ to be ranked)`}`}>
              <div className="relative h-10 w-full rounded-sm bg-[#141d2e]">
                {enough && <div className={`absolute bottom-0 w-full rounded-sm ${s.winRate! >= be ? 'bg-emerald-500/70' : 'bg-rose-500/60'}`} style={{ height: `${Math.max(3, s.winRate! * 100)}%` }} />}
                <div className="absolute w-full border-t border-amber-300/70" style={{ bottom: `${be * 100}%` }} />
              </div>
              <span className={`font-mono text-[7.5px] ${enough ? 'text-[#aab6cc]' : 'text-[#3d4d66]'}`}>{short ? short(s) : s.label}</span>
              <span className="font-mono text-[7px] text-[#4b5a72]">{s.trades}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function slicePhrase(s: FuzzWhenSlice | null): string { return s ? `${s.label} · ${pct(s.winRate, 0)} (${s.trades} trades)` : 'not enough trades' }

function When({ w, be }: { w: FuzzWhen; be: number }) {
  const sess = (s: FuzzWhenSlice) => ({ asia: 'Asia', london: 'London', overlap: 'Overlap', newyork: 'NY', late: 'Late' } as Record<string, string>)[s.key] ?? s.label
  return (
    <div className="space-y-1.5 rounded border border-[#1c2739] bg-[#080d16] p-1.5">
      <div className="font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5]">when it works (UTC{w.utcOffsetHours >= 0 ? '+' : ''}{w.utcOffsetHours})</div>
      <div className="grid grid-cols-1 gap-x-4 gap-y-0.5 font-mono text-[9px] leading-snug sm:grid-cols-3">
        <div><span className="text-[#4b5a72]">best day </span><span className="text-emerald-300">{slicePhrase(w.best.weekday)}</span></div>
        <div><span className="text-[#4b5a72]">best session </span><span className="text-emerald-300">{slicePhrase(w.best.session)}</span></div>
        <div><span className="text-[#4b5a72]">best time </span><span className="text-emerald-300">{slicePhrase(w.best.block)}</span></div>
        <div><span className="text-[#4b5a72]">worst day </span><span className="text-rose-300">{slicePhrase(w.worst.weekday)}</span></div>
        <div><span className="text-[#4b5a72]">worst session </span><span className="text-rose-300">{slicePhrase(w.worst.session)}</span></div>
        <div><span className="text-[#4b5a72]">worst time </span><span className="text-rose-300">{slicePhrase(w.worst.block)}</span></div>
      </div>
      <SliceBars title="by weekday" slices={[...w.byWeekday.slice(1), w.byWeekday[0]]} be={be} minSlice={w.minSlice} short={(s) => s.label.slice(0, 3)} />
      <SliceBars title="by session" slices={w.bySession} be={be} minSlice={w.minSlice} short={sess} />
      <SliceBars title="by 2-hour block" slices={w.byBlock} be={be} minSlice={w.minSlice} short={(s) => s.label.slice(0, 2)} />
      <div className="font-mono text-[8px] leading-snug text-[#4b5a72]">{w.note}</div>
    </div>
  )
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
      </div>
      <When w={s.when} be={be} />
      {(s.walk || s.stability || s.crossPair || s.lowAllTrials != null) && (
        <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
          {s.walk && <Stat k="time slices held" v={`${s.walk.held} of ${s.walk.of}`} tone={s.walk.consistent ? 'text-emerald-300' : 'text-rose-300'} />}
          {s.stability && <Stat k="nearby settings" v={`${s.stability.held} of ${s.stability.neighbours}`} tone={s.stability.plateau ? 'text-emerald-300' : 'text-rose-300'} />}
          {s.crossPair && <Stat k="other pairs it holds on" v={`${s.crossPair.pairs} of ${s.crossPair.of}`} tone={s.crossPair.pairs >= 2 ? 'text-emerald-300' : undefined} />}
          {s.lowAllTrials != null && <Stat k="low, all trials" v={pct(s.lowAllTrials)} tone={s.lowAllTrials > be ? 'text-emerald-300' : undefined} />}
        </div>
      )}
      {s.risk && (
        <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
          <Stat k="max drawdown" v={`${s.risk.maxDrawdown.toFixed(1)} stakes`} tone={s.risk.maxDrawdown > 10 ? 'text-rose-300' : undefined} />
          <Stat k="profit factor" v={s.risk.profitFactor === null ? 'n/a' : s.risk.profitFactor.toFixed(2)} tone={s.risk.profitFactor !== null && s.risk.profitFactor > 1 ? 'text-emerald-300' : 'text-rose-300'} />
          <Stat k="worst day" v={s.risk.worstDayUnits === null ? 'n/a' : `${s.risk.worstDayUnits.toFixed(1)} stakes`} />
          <Stat k="net, 1 stake each" v={`${s.risk.endingUnits >= 0 ? '+' : ''}${s.risk.endingUnits.toFixed(1)}`} tone={s.risk.endingUnits > 0 ? 'text-emerald-300' : 'text-rose-300'} />
        </div>
      )}
      {s.walk && <div className="font-mono text-[8.5px] text-[#7c8aa5]">win rate by time slice: {s.walk.slices.map((x) => (x.winRate === null ? '-' : `${Math.round(x.winRate * 100)}%`)).join(' · ')}{s.stability ? ` · ${s.stability.note}` : ''}</div>}
      <div className="rounded border border-[#2a3750] bg-[#0b1220] px-1.5 py-1 font-mono text-[8.5px] leading-snug text-[#7c8aa5]">
        <span className="text-amber-300">luck check: </span>{s.luckBaseline.note}. Compare it with the train win rate above.
      </div>
      {children}
    </div>
  )
}

function BuiltinCard({ s, be, tf, onSave, onSend }: { s: FuzzSetup; be: number; tf?: string; onSave: (name: string, script: string) => void; onSend?: (engine: 'omni' | 'meta', name: string, script: string, expiryMin: number) => void }) {
  const [open, setOpen] = useState(s.rank === 1)
  const [view, setView] = useState<'config' | 'flat'>('config')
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
          {s.structured ? (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[9px] uppercase text-[#4b5a72]">script</span>
                <button type="button" onClick={() => setView('config')} className={`rounded border px-1.5 py-0.5 font-mono text-[9px] ${view === 'config' ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300' : 'border-[#2a3750] text-[#7c8aa5]'}`}>configurable (inputs + time filter)</button>
                <button type="button" onClick={() => setView('flat')} className={`rounded border px-1.5 py-0.5 font-mono text-[9px] ${view === 'flat' ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300' : 'border-[#2a3750] text-[#7c8aa5]'}`}>flat one-liner</button>
              </div>
              {view === 'config' && <TunedScript t={s.structured} be={be} name={`Fuzz: ${s.title}`} rank={s.rank} onSave={onSave} />}
            </div>
          ) : null}
          {(!s.structured || view === 'flat') && <pre className="max-h-40 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{s.msl}</pre>}
          {(!s.structured || view === 'flat') && <div className="flex gap-1.5">
            <button type="button" onClick={() => copy(s.msl)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">copy MSL</button>
            <button type="button" onClick={() => onSave(`Fuzz: ${s.title}`.slice(0, 60), s.msl)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-emerald-500/50 hover:text-emerald-300" title="saves it as a Meta-Strategy you can assign to a trader slot">save as strategy</button>
            <button type="button" onClick={() => openInReplayLab({ script: (s.structured?.script ?? s.msl), label: `Fuzz: ${s.title}`.slice(0, 60), expiryMin: s.expiryMin, tf })} className="rounded border border-cyan-500/40 px-2 py-0.5 font-mono text-[9px] uppercase text-cyan-300 hover:bg-cyan-500/10" title="open this setup in the Replay Lab and watch it trade candle by candle">replay it</button>
            {onSend && (['omni', 'meta'] as const).map((eng) => (
              <button key={eng} type="button" onClick={() => { if (window.confirm(`Save this setup as a strategy and make it the signal of the ${eng === 'omni' ? 'Omni' : 'Meta'} Trader (expiry ${s.expiryMin} min)? The trader's on/off switch, stake and pairs are NOT changed.`)) onSend(eng, `Fuzz: ${s.title}`.slice(0, 60), (s.structured?.script ?? s.msl), s.expiryMin) }} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300" title="saves the strategy and points the trader at it; you still switch the trader on yourself">send to {eng === 'omni' ? 'omni' : 'meta'} trader</button>
            ))}
          </div>}
        </Detail>
      )}
    </div>
  )
}

function TunedCard({ s, be, kind, script, name, onSave }: { s: FuzzMslSetup; be: number; kind: 'msl' | 'strategy'; script: string; name: string; onSave: (name: string, script: string) => void }) {
  const [open, setOpen] = useState(s.rank === 1)
  const changed = Object.entries(s.changedFromDefault)
  const text = changed.length ? changed.map(([k, v]) => `${k} = ${v}`).join(', ') : 'the defaults'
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
          {s.tuned ? <TunedScript t={s.tuned} be={be} name={name} rank={s.rank} onSave={onSave} /> : (
          <pre className="max-h-32 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{JSON.stringify(s.inputs, null, 2)}</pre>
          )}
          <div className="flex gap-1.5">
            <button type="button" onClick={() => copy(JSON.stringify(s.inputs))} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">copy {kind === 'msl' ? 'inputs' : 'params'}</button>
            {kind === 'msl' && <button type="button" onClick={() => onSave(`${name} (fuzz tuned)`.slice(0, 60), applyInputs(script, s.inputs))} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-emerald-500/50 hover:text-emerald-300" title="saves a COPY of your script with these values as its defaults">save tuned copy</button>}
          </div>
          {kind === 'strategy' && !s.tuned && <div className="font-mono text-[8.5px] text-[#7c8aa5]">This Strategy Lab strategy has no MSL form, so there is no script to give - enter these values in the Strategy Lab / the bot&apos;s params; the strategy itself is not changed.</div>}
        </Detail>
      )}
    </div>
  )
}

const REGIME_BLURB: Record<string, string> = { up: 'price drifting up', down: 'price drifting down', range: 'two-sided box', noise: 'no direction, no box' }
/** the best setup for each market regime (uptrend / downtrend / ranging / noise) */
function RegimeBoard({ r, be, name, onSave }: { r: FuzzRegimeSection; be: number; name: string; onSave: (name: string, script: string) => void }) {
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [sel, setSel] = useState<FuzzRegimeId[]>([])
  const [merged, setMerged] = useState<{ ok: boolean; script?: string; error?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  if (!r.reports.length) return <div className="font-mono text-[9px] text-amber-300">{r.note}</div>
  return (
    <div className="space-y-1 pt-1">
      <div className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#aab6cc]">Best setup in each market regime</div>
      <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">{r.note}{r.stoppedEarly ? ' (stopped at the time limit)' : ''}</div>
      {r.profiles.length > 0 && (
        <div className="overflow-x-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5">
          <div className="mb-0.5 font-mono text-[8.5px] uppercase text-[#7c8aa5]">How the overall best setups do in each regime (holdout win rate · trades)</div>
          <table className="w-full font-mono text-[9px] text-[#aab6cc]">
            <thead><tr className="text-left text-[#4b5a72]"><th className="pr-2">setup</th>{r.reports.map((x) => <th key={x.regime} className="px-1">{x.title}</th>)}</tr></thead>
            <tbody>
              {r.profiles.map((p) => (
                <tr key={p.rank}>
                  <td className="max-w-[220px] truncate pr-2" title={p.title}>#{p.rank} {p.title}</td>
                  {p.byRegime.map((b) => <td key={b.regime} className={`px-1 ${b.holdout.winRate !== null && b.holdout.winRate > be ? 'text-emerald-300' : ''}`}>{b.holdout.trades ? `${pct(b.holdout.winRate, 0)} · ${b.holdout.trades}` : '-'}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="grid gap-1.5 md:grid-cols-2">
        {r.reports.map((rep) => (
          <div key={rep.regime} className="rounded border border-[#1c2739] bg-[#0a101b] px-2 py-1.5">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-[11px] font-bold text-[#dbe4f0]">{rep.title}</span>
              <span className="font-mono text-[8.5px] text-[#7c8aa5]">{REGIME_BLURB[rep.regime]} · {pct(rep.share.train, 0)} of train bars · {pct(rep.share.holdout, 0)} of holdout bars</span>
              {r.combine?.available.includes(rep.regime) && (
                <label className="ml-auto flex cursor-pointer items-center gap-1 font-mono text-[9px] text-[#aab6cc]" title="Include this regime's best setup in the merged script">
                  <input type="checkbox" checked={sel.includes(rep.regime)} onChange={(e) => { setMerged(null); setSel((c) => (e.target.checked ? [...c, rep.regime] : c.filter((x) => x !== rep.regime))) }} />
                  trade this regime
                </label>
              )}
            </div>
            {!rep.picks.length && <div className="mt-0.5 font-mono text-[9px] text-[#7c8aa5]">{rep.note}</div>}
            {rep.picks.map((p) => {
              const k = `${rep.regime}:${p.rank}`, open = openKey === k, v = p.script?.verified
              return (
                <div key={k} className="mt-1 rounded border border-[#141d2e] px-1.5 py-1">
                  <button type="button" onClick={() => setOpenKey(open ? null : k)} className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 text-left">
                    <span className="font-mono text-[10px] font-bold text-[#4b5a72]">#{p.rank}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[10px] font-bold text-[#dbe4f0]" title={p.title}>{p.title}</span>
                    <Badge v={p.verdict} />
                    <span className="font-mono text-[9px] text-[#aab6cc]">holdout {pct(p.holdout.winRate)} · {p.holdout.trades}t</span>
                    <span className="font-mono text-[9px] text-[#7c8aa5]">any regime {pct(p.overall.holdoutWinRate)} · exp {p.expiryBars}b</span>
                  </button>
                  {open && (
                    <div className="mt-1 space-y-1">
                      <div className="font-mono text-[8.5px] leading-snug text-[#aab6cc]">{p.verdictWhy}</div>
                      <div className="font-mono text-[8.5px] text-[#7c8aa5]">train {pct(p.train.winRate)} on {p.train.trades} trades · all history in this regime {pct(p.all.winRate)} on {p.all.trades} · breakeven {pct(be)}</div>
                      {p.script ? (
                        <>
                          {v ? (v.match
                            ? <div className="font-mono text-[8.5px] text-emerald-300">checked: the gated script fires the same {v.scriptTrades} signals the search counted in this regime.</div>
                            : <div className="font-mono text-[8.5px] text-amber-300">checked: the script fired {v.scriptTrades} ({v.scriptWins} wins) but the search counted {v.searchTrades} ({v.searchWins}) - read it before trusting it.</div>) : null}
                          {p.script.error && <div className="font-mono text-[8.5px] text-amber-300">{p.script.error}</div>}
                          {p.script.script && <>
                            <pre className="max-h-56 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{p.script.script}</pre>
                            <div className="flex gap-1.5">
                              <button type="button" onClick={() => copy(p.script!.script)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">copy MSL</button>
                              <button type="button" onClick={() => onSave(`${name} [${rep.title}]`.slice(0, 60), p.script!.script)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">save as script</button>
                            </div>
                          </>}
                        </>
                      ) : p.rank === 1 ? <div className="font-mono text-[8.5px] text-[#7c8aa5]">No script for this one (this strategy has no MSL form).</div> : <div className="font-mono text-[8.5px] text-[#7c8aa5]">Only the best setup of each regime gets a script.</div>}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ))}
      </div>
      {r.combine && r.combine.available.length > 0 && (() => {
        const order: FuzzRegimeId[] = ['up', 'down', 'range', 'noise']
        const chosen = order.filter((x) => sel.includes(x))
        const sub = r.combine!.subsets.find((x) => x.regimes.length === chosen.length && x.regimes.every((id, i) => id === chosen[i]))
        const left = order.filter((x) => !chosen.includes(x))
        const build = async () => {
          setBusy(true); setMerged(null)
          try {
            const parts = chosen.map((id) => ({ regime: id, script: r.reports.find((x) => x.regime === id)?.picks[0]?.script?.script ?? '' }))
            setMerged(await combineRegimeScripts(parts))
          } catch (e) { setMerged({ ok: false, error: e instanceof Error ? e.message : String(e) }) } finally { setBusy(false) }
        }
        const btn = 'rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300 disabled:opacity-40'
        return (
          <div className="space-y-1 rounded border border-[#1c2739] bg-[#0a101b] px-2 py-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#aab6cc]">One script, each regime its own best setup</span>
              <button type="button" className={btn} onClick={() => { setMerged(null); setSel([...r.combine!.available]) }}>all</button>
              <button type="button" className={btn} onClick={() => { setMerged(null); setSel([]) }}>none</button>
            </div>
            <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">Tick "trade this regime" on the cards above. The merged script trades the ticked regimes with their own setup and does NOT trade {left.length ? left.map((x) => ({ up: 'uptrend', down: 'downtrend', range: 'ranging', noise: 'noise' })[x]).join(', ') : 'nothing is left out'} {left.length ? '(no section for them, so nothing can fire there)' : ''}.</div>
            {chosen.length === 0 ? <div className="font-mono text-[9px] text-[#7c8aa5]">Nothing ticked yet.</div> : sub ? (
              <div className="font-mono text-[9px] text-[#aab6cc]">
                together, on the history: train {pct(sub.train.winRate)} on {sub.train.trades} trades · holdout <span className={sub.holdout.low95 !== null && sub.holdout.low95 > be ? 'text-emerald-300' : ''}>{pct(sub.holdout.winRate)}</span> on {sub.holdout.trades} (lower bound {pct(sub.holdout.low95)}, breakeven {pct(be)}) · all {pct(sub.all.winRate)} on {sub.all.trades}
              </div>
            ) : null}
            <div className="font-mono text-[8.5px] leading-snug text-[#4b5a72]">{r.combine.note}</div>
            {r.combine.verified && <div className={`font-mono text-[8.5px] ${r.combine.verified.match ? 'text-emerald-300' : 'text-amber-300'}`}>{r.combine.verified.match ? `checked: the merge of ALL ${r.combine.available.length} regimes fires the same ${r.combine.verified.scriptTrades} signals as the separate setups.` : `checked: the merge fired ${r.combine.verified.scriptTrades} signals (${r.combine.verified.scriptWins} wins) but the separate setups give ${r.combine.verified.searchTrades} (${r.combine.verified.searchWins}) - read the script before trusting it.`}</div>}
            <div className="flex gap-1.5">
              <button type="button" className={btn} disabled={busy || chosen.length === 0} onClick={() => void build()}>{busy ? 'building...' : 'build merged script'}</button>
            </div>
            {merged && !merged.ok && <div className="font-mono text-[9px] text-amber-300">{merged.error}</div>}
            {merged?.ok && merged.script && (
              <>
                <pre className="max-h-72 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{merged.script}</pre>
                <div className="flex gap-1.5">
                  <button type="button" className={btn} onClick={() => copy(merged.script!)}>copy MSL</button>
                  <button type="button" className={btn} onClick={() => onSave(`${name} [${chosen.join('+')}]`.slice(0, 60), merged.script!)}>save as script</button>
                </div>
              </>
            )}
          </div>
        )
      })()}
    </div>
  )
}

/** one "base setting + extra indicator filter" result */
function ComboCard({ c, be, name, onSave }: { c: NonNullable<FuzzMslResult['combos']>[number]; be: number; name: string; onSave: (name: string, script: string) => void }) {
  const [open, setOpen] = useState(false)
  const v = c.script?.verified
  return (
    <div className="rounded border border-[#1c2739] bg-[#0a101b] px-2 py-1.5">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 text-left">
        <span className="font-mono text-[10px] font-bold text-[#4b5a72]">#{c.baseRank}+</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] font-bold text-[#dbe4f0]" title={c.filter.label}>{c.filter.label}{c.filter.window > 0 ? ` within ${c.filter.window} bar${c.filter.window === 1 ? '' : 's'}` : ''}</span>
        <Badge v={c.verdict} />
        <span className="font-mono text-[9px] text-[#aab6cc]">holdout {pct(c.holdout.winRate)} · {c.holdout.trades}t</span>
        <span className="font-mono text-[9px] text-[#7c8aa5]">base alone {pct(c.base.holdoutWinRate)} · {c.base.holdoutTrades}t</span>
      </button>
      {open && (
        <div className="mt-1 space-y-1">
          <div className="rounded border border-[#141d2e] bg-[#06090f] px-1.5 py-1 font-mono text-[8.5px] leading-snug text-[#aab6cc]">
            <div>{c.verdictWhy}</div>
            <div className="text-[#7c8aa5]">train {pct(c.train.winRate)} on {c.train.trades} trades · keeps {c.keptShare === null ? 'n/a' : pct(c.keptShare, 0)} of the base's holdout trades · {c.candidates} filters qualified on the training slice · breakeven {pct(be)}</div>
            {c.script && (v
              ? v.match
                ? <div className="text-emerald-300">checked: the script fires the same {v.scriptTrades} trades the search measured.</div>
                : <div className="text-amber-300">checked: the script fired {v.scriptTrades} trades ({v.scriptWins} wins) but the search measured {v.searchTrades} ({v.searchWins}) - read it before trusting it.</div>
              : null)}
            {c.script?.error && <div className="text-amber-300">{c.script.error}</div>}
            {!c.script && <div className="text-[#7c8aa5]">No script for this one (only the best few get one, or this strategy has no MSL form).</div>}
          </div>
          {c.script && (
            <>
              <pre className="max-h-64 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{c.script.script}</pre>
              <div className="flex gap-1.5">
                <button type="button" onClick={() => copy(c.script!.script)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">copy MSL</button>
                <button type="button" onClick={() => onSave(`${name} + ${c.filter.label}`.slice(0, 60), c.script!.script)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">save as script</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** the generated script of one MSL setting: tuned inputs, measured expiry, and the inputable time filter */
function TunedScript({ t, be, name, rank, onSave }: { t: NonNullable<FuzzMslSetup['tuned']>; be: number; name: string; rank: number; onSave: (name: string, script: string) => void }) {
  const f = t.filter
  const wins = f.plan.windows.map((w) => `${String(w.from).padStart(2, '0')}:00-${String(w.to).padStart(2, '0')}:00 UTC (${pct(w.winRate, 0)} on ${w.trades})`)
  return (
    <div className="space-y-1">
      <div className="rounded border border-[#141d2e] bg-[#06090f] px-1.5 py-1 font-mono text-[8.5px] leading-snug text-[#aab6cc]">
        <div>
          {t.verified
            ? t.verified.match
              ? <span className="text-emerald-300">checked: with the filter off this script fires the same {t.verified.scriptTrades} trades the search measured.</span>
              : <span className="text-amber-300">checked: the script fired {t.verified.scriptTrades} trades ({t.verified.scriptWins} wins) but the search measured {t.verified.searchTrades} ({t.verified.searchWins}) - read the numbers with care.</span>
            : <span className="text-[#7c8aa5]">the script could not be re-run to double-check it (too slow).</span>}
        </div>
        <div className="mt-0.5">
          <span className="text-[#7c8aa5]">time filter: </span>
          <span className={f.on ? 'text-emerald-300' : 'text-[#aab6cc]'}>{f.on ? 'ON' : 'OFF'}</span>
          <span className="text-[#7c8aa5]"> · {wins.length || f.plan.dow ? `skips ${[...wins, ...(f.plan.dow ? [`${f.plan.dow.label} (${pct(f.plan.dow.winRate, 0)} on ${f.plan.dow.trades})`] : [])].join(', ')}` : 'no hour or weekday lost clearly in training'}</span>
        </div>
        <div className="text-[#7c8aa5]">{f.why}</div>
        {t.error && <div className="text-amber-300">{t.error}</div>}
        <div className="text-[#4b5a72]">breakeven {pct(be)} · the filter hours come from the training slice only and were judged once on the unseen holdout.</div>
      </div>
      <pre className="max-h-64 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{t.script}</pre>
      <div className="flex gap-1.5">
        <button type="button" onClick={() => copy(t.script)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">copy MSL</button>
        <button type="button" onClick={() => onSave(`${name} (fuzz tuned #${rank})`.slice(0, 60), t.script)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-emerald-500/50 hover:text-emerald-300" title="saves the generated script as a new strategy">save as strategy</button>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ the panel
export default function FuzzLabPanel({ asset, assets, onError }: FuzzLabPanelProps) {
  const [mode, setMode] = useState<Mode>('builtin')
  const [pairIds, setPairIds] = useState<string[]>(asset ? [asset] : [])
  const [tf, setTf] = useState('1m')
  const [bars, setBars] = useState(3000)
  const [exp, setExp] = useState<number[]>([1, 2, 3, 5])
  const [payout, setPayout] = useState(85)
  const [utc, setUtc] = useState(0)
  const [famIds, setFamIds] = useState<string[]>([])
  const [famInit, setFamInit] = useState(false)
  const [chartIds, setChartIds] = useState<string[]>([])
  const [searchMode, setSearchMode] = useState<'both' | 'singles' | 'combos'>('both')
  const [trigIds, setTrigIds] = useState<string[]>([])
  const [depth, setDepth] = useState(2)
  const [gates, setGates] = useState(true)
  const [hist, setHist] = useState<FuzzHistory | null>(null)
  const [showHist, setShowHist] = useState(false)
  const [scenIds, setScenIds] = useState<string[]>([])
  const [thin, setThin] = useState(1)
  const [script, setScript] = useState('')
  const [scriptName, setScriptName] = useState('My strategy')
  const [stratId, setStratId] = useState<string[]>([])
  const [scriptIds, setScriptIds] = useState<string[]>([])
  const [trials, setTrials] = useState(200)
  const [budget, setBudget] = useState(120)
  const [saved, setSaved] = useState<MetaStrategySpec[]>([])
  const [catalog, setCatalog] = useState<FuzzCatalog | null>(null)
  const [state, setState] = useState<FuzzState | null>(null)
  const [pairTab, setPairTab] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  // remember the form (per-viewer convenience only)
  useEffect(() => {
    try {
      const j = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
      if (j) {
        if (j.mode) setMode(j.mode); if (j.tf) setTf(j.tf); if (j.bars) setBars(j.bars); if (Array.isArray(j.exp)) setExp(j.exp); if (j.payout) setPayout(j.payout)
        if (Array.isArray(j.pairIds) && j.pairIds.length) setPairIds(j.pairIds); if (Array.isArray(j.famIds) && j.famIds.length) { setFamIds(j.famIds); setFamInit(true) }
        if (Array.isArray(j.chartIds)) setChartIds(j.chartIds)
        if (j.searchMode === 'singles' || j.searchMode === 'combos' || j.searchMode === 'both') setSearchMode(j.searchMode)
        if (Array.isArray(j.trigIds)) setTrigIds(j.trigIds)
        if (typeof j.depth === 'number') setDepth(j.depth); if (Array.isArray(j.scenIds)) setScenIds(j.scenIds)
        if (j.trials) setTrials(j.trials); if (typeof j.utc === 'number') setUtc(j.utc)
      }
    } catch { /* storage blocked */ }
  }, [])
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ mode, tf, bars, exp, payout, pairIds, famIds, chartIds, searchMode, trigIds, trials, utc, depth, scenIds })) } catch { /* storage blocked */ }
  }, [mode, tf, bars, exp, payout, pairIds, famIds, chartIds, searchMode, trigIds, trials, utc, depth, scenIds])
  useEffect(() => { if (asset && !pairIds.length) setPairIds([asset]) }, [asset, pairIds.length])
  useEffect(() => { getMetaStrategies().then((r) => setSaved(r.strategies.filter((s) => s.script))).catch(() => {}) }, [])
  useEffect(() => {
    getFuzzCatalog().then((c) => { setCatalog(c); setFamInit((done) => { if (!done) setFamIds(c.families.map((f) => f.id)); return true }) }).catch((e) => onError?.(e instanceof Error ? e.message : String(e)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
  const keyOf = (r: FuzzPairResult) => (r.label ? `${r.asset} · ${r.label}` : r.asset)
  useEffect(() => { if (results.length && (!pairTab || !results.some((r) => keyOf(r) === pairTab))) setPairTab(keyOf(results[0])) }, [results, pairTab]) // eslint-disable-line react-hooks/exhaustive-deps
  const cur = results.find((r) => keyOf(r) === pairTab) ?? null

  const pairOpts: Opt[] = useMemo(() => (assets ?? []).map((a) => ({ id: a.ticker, label: a.ticker, sub: a.name, badge: `${a.otc ? 'otc ' : ''}${a.payout ? `${Math.round(a.payout * 100)}%` : ''}`.trim() || undefined })), [assets])
  const pairLabels = useMemo(() => new Map(pairOpts.map((o) => [o.id, o.label])), [pairOpts])
  const famOpts: Opt[] = useMemo(() => (catalog?.families ?? []).map((f) => ({ id: f.id, label: f.label, sub: f.desc, group: f.group })), [catalog])
  const chartOpts: Opt[] = useMemo(() => (catalog?.chartKinds ?? []).map((k) => ({ id: k.id, label: k.label, sub: k.desc })), [catalog])
  const chartLabels = useMemo(() => new Map(chartOpts.map((o) => [o.id, o.label])), [chartOpts])
  const famLabels = useMemo(() => new Map(famOpts.map((o) => [o.id, o.label])), [famOpts])
  const stratOpts: Opt[] = useMemo(() => (catalog?.strategies ?? []).filter((x) => x.sweepable).map((x) => ({ id: x.id, label: x.name, sub: `${x.mslConvertible ? 'has an MSL version · ' : ''}${x.description.slice(0, 70)}` })), [catalog])
  const picked = catalog?.strategies.find((x) => x.id === stratId[0])

  const toggle = <T,>(arr: T[], v: T): T[] => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v])

  const start = async () => {
    setMsg(null)
    if (!pairIds.length) { setMsg('Pick at least one pair.'); return }
    if (pairIds.length > MAX_PAIRS) { setMsg(`At most ${MAX_PAIRS} pairs per run - clear some.`); return }
    if (!exp.length) { setMsg('Pick at least one expiry.'); return }
    if (mode === 'msl' && !scriptIds.length && !script.trim()) { setMsg('Load or paste an MSL strategy first.'); return }
    if (mode === 'strategy' && !stratId.length) { setMsg('Pick a Strategy Lab strategy first.'); return }
    if (mode === 'builtin' && !famIds.length && !chartIds.length) { setMsg('Pick at least one indicator.'); return }
    try {
      const r = await startFuzz({
        mode, assets: pairIds, tf, bars, expiryBars: exp, payout: payout / 100, utcOffsetHours: utc,
        ...(mode === 'builtin' ? { families: famIds, chartKinds: chartIds, searchMode, triggerFamilies: searchMode === 'singles' ? [] : trigIds, thin, depth, scenarios: scenIds, sessionGates: gates } : mode === 'msl' ? (scriptIds.length ? { scripts: saved.filter((x) => scriptIds.includes(x.id) && x.script).map((x) => ({ name: x.name, script: x.script as string })), trials, budgetSec: budget } : { script, trials, budgetSec: budget }) : { strategyId: stratId[0], trials, budgetSec: budget }),
      })
      if (!r.ok) { setMsg(r.error ?? 'could not start'); return }
      setPairTab(null)
      await poll()
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)) }
  }
  const clearAll = async () => {
    setMsg(null)
    try { await clearFuzz(); setState(null); setPairTab(null); await poll() } catch (e) { setMsg(e instanceof Error ? e.message : String(e)) }
  }
  const cancel = async () => { try { await cancelFuzz(); await poll() } catch (e) { setMsg(e instanceof Error ? e.message : String(e)) } }
  const save = async (name: string, src: string) => {
    try {
      const r = await saveMetaStrategy({ name, mode: 'all', conditions: [], script: src })
      setMsg(r.ok ? `Saved "${name}" in Meta-Strategy. It is not armed anywhere - assign it to a trader slot yourself.` : r.error ?? 'save failed')
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)) }
  }

  const send = async (engine: 'omni' | 'meta', name: string, script: string, expiryMin: number) => {
    try {
      const r = await sendSetupToTrader(engine, name, script, tf as never, Math.max(1, Math.round(expiryMin)))
      setMsg(r.ok ? `Saved "${name}" and set it as the ${engine === 'omni' ? 'Omni' : 'Meta'} Trader's strategy (${tf}, ${expiryMin} min). The trader's switch is unchanged - turn it on yourself when you are ready.` : r.error ?? 'could not send it to the trader')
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
  const lab = 'flex items-center gap-1 font-mono text-[9px] uppercase text-[#4b5a72]'

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-auto p-2">
      <div className="flex flex-col gap-1.5 rounded border border-[#1c2739] bg-[#0a101b] p-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1">
            <button type="button" className={chip(mode === 'builtin')} onClick={() => setMode('builtin')}>indicators + combos</button>
            <button type="button" className={chip(mode === 'msl')} onClick={() => setMode('msl')}>my MSL strategy</button>
            <button type="button" className={chip(mode === 'strategy')} onClick={() => setMode('strategy')}>Strategy Lab</button>
          </div>
          <SearchSelect multi label="pairs" options={pairOpts} value={pairIds} onChange={setPairIds} placeholder="search and pick pairs…" max={MAX_PAIRS} />
          {asset && !pairIds.includes(asset) && <button type="button" className={chip(false)} onClick={() => setPairIds((a) => [...a, asset])}>+ {asset}</button>}
          {mode === 'builtin' && <SearchSelect multi label="indicators" options={famOpts} value={famIds} onChange={setFamIds} placeholder="search indicators…" width="w-72" />}
          {mode === 'builtin' && (
            <div className="flex items-center gap-1" title="singles = each indicator on its own; combos = a trigger plus followers that agreed within a few bars">
              <span className="font-mono text-[9px] uppercase text-[#7c8aa5]">search</span>
              <button type="button" className={chip(searchMode === 'both')} onClick={() => setSearchMode('both')}>singles + combos</button>
              <button type="button" className={chip(searchMode === 'singles')} onClick={() => setSearchMode('singles')}>singles only</button>
              <button type="button" className={chip(searchMode === 'combos')} onClick={() => setSearchMode('combos')}>combos only</button>
            </div>
          )}
          {mode === 'builtin' && (
            <div className="flex flex-wrap items-center gap-1" title="instances = how many settings of each indicator are tried; scenarios = what a level means (cross, breakout, re-entry, turn, confirmation state). None picked = all scenarios.">
              <span className="font-mono text-[9px] uppercase text-[#7c8aa5]">instances</span>
              {[1, 2, 3].map((d) => <button key={d} type="button" className={chip(depth === d)} onClick={() => setDepth(d)}>{d === 1 ? 'few' : d === 2 ? 'more' : 'most'}</button>)}
              <span className="ml-2 font-mono text-[9px] uppercase text-[#7c8aa5]">scenarios</span>
              {(catalog?.scenarioGroups ?? []).map((g) => <button key={g.id} type="button" title={g.desc} className={chip(scenIds.includes(g.id))} onClick={() => setScenIds((a) => a.includes(g.id) ? a.filter((x) => x !== g.id) : [...a, g.id])}>{g.label}</button>)}
            </div>
          )}
          {mode === 'builtin' && (
            <div className="flex items-center gap-1" title="re-try every strong setup only inside each trading session (Asia, London, New York, overlap) and 4-hour block">
              <button type="button" className={chip(gates)} onClick={() => setGates((v) => !v)}>session filters {gates ? 'on' : 'off'}</button>
              <button type="button" className={chip(showHist)} onClick={() => { setShowHist((v) => !v); void getFuzzHistory().then(setHist).catch(() => {}) }}>history / schedule</button>
            </div>
          )}
          {mode === 'builtin' && searchMode !== 'singles' && <SearchSelect multi label="combo trigger" options={famOpts} value={trigIds} onChange={setTrigIds} placeholder="any indicator can trigger…" width="w-64" />}
          {mode === 'builtin' && chartOpts.length > 0 && <SearchSelect multi label="chart types" options={chartOpts} value={chartIds} onChange={setChartIds} placeholder="pick chart types to fuzz…" width="w-64" />}
          {mode === 'strategy' && <SearchSelect label="strategy" options={stratOpts} value={stratId} onChange={setStratId} placeholder="search Strategy Lab…" width="w-72" />}
          <div className="ml-auto flex items-center gap-1.5">
            {!running && results.length > 0 && <button type="button" onClick={clearAll} title="remove every result of the last run" className="rounded border border-[#2a3750] bg-[#141d2e] px-3 py-0.5 font-mono text-[10px] font-bold uppercase text-[#9fb0cc] hover:text-rose-300">clear results</button>}
            {running ? (
              <button type="button" onClick={cancel} className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-0.5 font-mono text-[10px] font-bold uppercase text-rose-300">cancel</button>
            ) : (
              <button type="button" onClick={start} className="rounded border border-cyan-500/50 bg-cyan-500/10 px-3 py-0.5 font-mono text-[10px] font-bold uppercase text-cyan-300 hover:bg-cyan-500/20">run fuzz</button>
            )}
          </div>
        </div>
        {mode === 'builtin' && showHist && (
          <div className="rounded border border-[#2a3750] bg-[#0b1220] p-2 font-mono text-[9px] text-[#9fb0cc]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="uppercase text-[#7c8aa5]">scheduled re-fuzz</span>
              <button type="button" className={chip(!!hist?.schedule.enabled)} onClick={() => { const on = !hist?.schedule.enabled; void setFuzzSchedule(on, hist?.schedule.everyHours ?? 24).then((r) => { if (!r.ok) setMsg(r.error ?? 'could not change the schedule'); return getFuzzHistory().then(setHist) }).catch(() => {}) }}>{hist?.schedule.enabled ? `on - every ${hist.schedule.everyHours} h` : 'off'}</button>
              <span className="text-[#7c8aa5]">repeats your last search on the kernel; setups that faded show below</span>
            </div>
            {hist && hist.runs.length === 0 && <div className="mt-1 text-[#7c8aa5]">no finished runs saved yet</div>}
            {hist && hist.runs.length > 0 && <div className="mt-1">{hist.runs.slice(-5).reverse().map((r) => <div key={r.at}>{new Date(r.at).toLocaleString()} · {r.tf} · {r.assets.length} pair(s) · {r.survives} survive of {r.setups}</div>)}</div>}
            {hist?.crossTf && hist.crossTf.length > 0 && (
              <div className="mt-1">
                <div className="text-[#7c8aa5]">same setup on more than one timeframe:</div>
                {hist.crossTf.slice(0, 15).map((r, i) => <div key={i} className="text-emerald-300">{r.asset} · {r.title.slice(0, 60)} · {r.tf} {r.winRate === null ? '' : `${(r.winRate * 100).toFixed(0)}%`} + {r.otherTf.map((o) => `${o.tf} ${o.winRate === null ? '' : `${(o.winRate * 100).toFixed(0)}%`}`).join(', ')}</div>)}
              </div>
            )}
            {hist?.compare && (
              <div className="mt-1">
                <div className="text-[#7c8aa5]">earlier survivors vs the latest run ({new Date(hist.compare.prevAt).toLocaleDateString()} to {new Date(hist.compare.latestAt).toLocaleDateString()}):</div>
                {hist.compare.rows.length === 0 && <div>none survived last time</div>}
                {hist.compare.rows.slice(0, 15).map((r, i) => <div key={i} className={r.decayed ? 'text-rose-300' : 'text-emerald-300'}>{r.decayed ? 'faded' : 'holding'} · {r.asset} · {r.title.slice(0, 70)} · {r.prevWinRate === null ? 'n/a' : `${(r.prevWinRate * 100).toFixed(0)}%`} to {r.nowWinRate === null ? r.nowVerdict : `${(r.nowWinRate * 100).toFixed(0)}%`}</div>)}
              </div>
            )}
          </div>
        )}
        {mode === 'builtin' && chartIds.length > 0 && <Chips ids={chartIds} labels={chartLabels} onRemove={(id) => setChartIds((a) => a.filter((x) => x !== id))} />}
        <Chips ids={pairIds} labels={pairLabels} onRemove={(id) => setPairIds((a) => a.filter((x) => x !== id))} />
        {pairIds.length > MAX_PAIRS && <div className="font-mono text-[9px] text-amber-300">{pairIds.length} pairs picked - a run takes at most {MAX_PAIRS}.</div>}
        {mode === 'builtin' && famIds.length > 0 && famIds.length < famOpts.length && <Chips ids={famIds} labels={famLabels} onRemove={(id) => setFamIds((a) => a.filter((x) => x !== id))} />}

        <div className="flex flex-wrap items-center gap-2">
          <label className={lab}>tf
            <select className={input} value={tf} onChange={(e) => setTf(e.target.value)}>{TFS.map((t) => <option key={t}>{t}</option>)}</select>
          </label>
          <label className={lab} title="archived bars per pair (700-5000). More history = stronger conclusions">bars
            <input type="number" className={`${input} w-16`} value={bars} min={700} max={5000} onChange={(e) => setBars(Math.max(700, Math.min(5000, Number(e.target.value) || 3000)))} />
          </label>
          <label className={lab} title="sets the breakeven win rate">payout %
            <input type="number" className={`${input} w-12`} value={payout} min={50} max={100} onChange={(e) => setPayout(Math.max(50, Math.min(100, Number(e.target.value) || 85)))} />
          </label>
          <label className={lab} title="the clock the day / session / time report is shown on. IQ Option shows UTC+1">clock
            <select className={input} value={utc} onChange={(e) => setUtc(Number(e.target.value))}>{[-5, -4, 0, 1, 2, 3].map((h) => <option key={h} value={h}>UTC{h >= 0 ? '+' : ''}{h}</option>)}</select>
          </label>
          <div className="flex items-center gap-1">
            <span className={lab} title="expiry in BARS of the chosen timeframe: on 1m a bar is a minute, so 15 / 30 / 45 / 60 are 15 / 30 / 45 / 60 minutes. Longer expiries hold one trade for many bars, so far fewer trades fit in the history">expiry (bars)</span>
            {EXPIRIES.map((e) => <button key={e} type="button" className={chip(exp.includes(e))} onClick={() => setExp((a) => toggle(a, e))}>{e}</button>)}
          </div>
          {exp.some((e) => e >= 15) && (
            <span className="max-w-[260px] text-[9px] leading-tight text-[#f5b84a]">
              long expiries (15+ bars) hold one trade for the whole window, so a 3,000-bar history fits only about {Math.floor((bars * 0.6) / Math.max(...exp))} training trades at {Math.max(...exp)} bars. Few trades means a thin test: raise bars or expect fewer setups to qualify.
            </span>
          )}
          {mode === 'builtin' ? (
            <label className={lab} title="1 = the full grid, 2 = every second value (faster, coarser)">grid
              <select className={input} value={thin} onChange={(e) => setThin(Number(e.target.value))}><option value={1}>full</option><option value={2}>coarse</option></select>
            </label>
          ) : (
            <>
              <label className={lab} title="random settings to try (the strategy's own defaults are always tried too)">trials
                <input type="number" className={`${input} w-14`} value={trials} min={10} max={1000} onChange={(e) => setTrials(Math.max(10, Math.min(1000, Number(e.target.value) || 200)))} />
              </label>
              <label className={lab} title="stop sampling after this long, per pair">time cap s
                <input type="number" className={`${input} w-14`} value={budget} min={10} max={900} onChange={(e) => setBudget(Math.max(10, Math.min(900, Number(e.target.value) || 120)))} />
              </label>
            </>
          )}
        </div>
      </div>

      {mode === 'msl' && (
        <div className="flex flex-col gap-1 rounded border border-[#1c2739] bg-[#0a101b] p-2">
          <div className="flex flex-wrap items-center gap-2">
            <SearchSelect
              multi max={6} label="saved strategies" width="w-72" placeholder="search your MSL strategies…"
              options={saved.map((s) => ({ id: s.id, label: s.name, sub: `${s.inputs?.length ?? 0} inputs` }))} value={scriptIds}
              onChange={(v) => { setScriptIds(v.slice(0, 6)); const s = saved.find((x) => x.id === v[v.length - 1]); if (s?.script) { setScript(s.script); setScriptName(s.name) } }}
            />
            {scriptIds.length > 0 && <span className="font-mono text-[9px] text-[#aab6cc]">{scriptIds.length} picked (max 6): each runs on every pair{scriptIds.length > 1 ? ', results are labelled per strategy' : ''}. The box below is ignored.</span>}
            <span className="font-mono text-[8.5px] text-[#4b5a72]">Every numeric input is swept - give one a range with <span className="text-[#7c8aa5]">input len = 14 min 5 max 50</span>, otherwise 0.4x - 2.5x of its default is tried.</span>
          </div>
          <textarea className={`${input} h-28 w-full resize-y`} value={script} onChange={(e) => setScript(e.target.value)} spellCheck={false} placeholder="load a saved strategy above, or paste an MSL strategy with swept inputs" />
        </div>
      )}
      {mode === 'strategy' && picked && (
        <div className="rounded border border-[#1c2739] bg-[#0a101b] p-2 font-mono text-[9px] leading-snug text-[#aab6cc]">
          <div className="font-bold text-[#dbe4f0]">{picked.name}</div>
          <div className="text-[#7c8aa5]">{picked.description}</div>
          <div className="mt-1 text-[#4b5a72]">swept: {picked.params.filter((p) => (p.type === 'number' && p.min !== undefined && p.max !== undefined) || p.type === 'select').map((p) => `${p.label}${p.min !== undefined ? ` (${p.min}–${p.max})` : ''}`).join(', ') || 'none'}</div>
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
            const top = r.builtin?.top ?? r.msl?.top ?? []
            const n = top.filter((t) => t.verdict === 'survives').length
            return (
              <button key={keyOf(r)} type="button" className={chip(pairTab === keyOf(r))} onClick={() => setPairTab(keyOf(r))}>
                {r.asset}{r.otc ? ' otc' : ''}{r.label ? ` · ${r.label}` : ''} · {n} survive{n === 1 ? '' : 's'}
              </button>
            )
          })}
        </div>
      )}

      {cur && cur.bars < cur.barsRequested * 0.6 && (
        <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 font-mono text-[9.5px] leading-snug text-amber-200">
          Only {cur.bars.toLocaleString()} of the {cur.barsRequested.toLocaleString()} bars you asked for exist in the archive for {cur.asset} on this timeframe. A short history means a thin unseen-data test, so read these results as weak evidence.
        </div>
      )}

      {cur?.builtin && (
        <div className="space-y-1.5">
          <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">
            {cur.builtin.trialsTrain.toLocaleString()} setup/expiry trials searched ({cur.builtin.components} single ideas, {cur.builtin.combos} combinations) on {cur.builtin.trainBars} train bars; the best {cur.builtin.trialsHoldout} were scored on {cur.builtin.holdoutBars} unseen bars. Breakeven {pct(cur.builtin.breakeven)}. {cur.builtin.note}
          </div>
          {cur.builtin.top.map((s) => <BuiltinCard key={`${cur.asset}-${s.rank}`} s={s} tf={tf} be={cur.builtin!.breakeven} onSave={save} onSend={send} />)}
          {cur.builtin.regime && <RegimeBoard r={cur.builtin.regime} be={cur.builtin.breakeven} name={cur.label ?? 'Fuzz setup'} onSave={save} />}
        </div>
      )}

      {cur?.msl && (
        <div className="space-y-1.5">
          <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">
            {cur.msl.trialsRun} settings tried{cur.msl.stoppedEarly ? ' (stopped at the time cap)' : ''} over {cur.msl.sweepable.join(', ')}, on {cur.msl.trainBars} train bars and {cur.msl.holdoutBars} unseen bars. The defaults: {cur.msl.baseline ? `${cur.msl.baseline.trades} trades, ${pct(cur.msl.baseline.winRate)} overall, ${pct(cur.msl.baseline.holdoutWinRate)} on unseen data` : 'n/a'}. Breakeven {pct(cur.msl.breakeven)}. {cur.msl.note}
          </div>
          {cur.msl.top.map((s) => <TunedCard key={`${cur.asset}-${s.rank}`} s={s} be={cur.msl!.breakeven} kind={cur.msl!.kind} script={cur.script ?? script} name={cur.label ?? scriptName} onSave={save} />)}
          {cur.msl.regime && <RegimeBoard r={cur.msl.regime} be={cur.msl.breakeven} name={cur.label ?? scriptName} onSave={save} />}
          {cur.msl.entryMods && cur.msl.entryMods.length > 0 && (
            <div className="space-y-1 pt-1">
              <div className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#aab6cc]">Best settings + entry rules (wait for confirmation / win-streak gate)</div>
              <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">{cur.msl.entryNote}</div>
              {cur.msl.entryMods.map((m) => <ComboCard key={`${cur.asset}-e${m.rank}`} c={{ ...m, filter: { label: `${m.confirm > 0 ? `wait ${m.confirm} bar${m.confirm === 1 ? '' : 's'} in favour` : 'enter on the signal'}${m.gate > 0 ? ` + only after the last ${m.gate} won` : ''}`, family: 'entry', params: {}, mode: 'follow', window: 0 } }} be={cur.msl!.breakeven} name={cur.label ?? scriptName} onSave={save} />)}
            </div>
          )}
          {cur.msl.combos && cur.msl.combos.length > 0 && (
            <div className="space-y-1 pt-1">
              <div className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#aab6cc]">Best settings + one extra filter</div>
              <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">{cur.msl.comboNote}</div>
              {cur.msl.combos.map((c) => <ComboCard key={`${cur.asset}-c${c.rank}`} c={c} be={cur.msl!.breakeven} name={cur.label ?? scriptName} onSave={save} />)}
            </div>
          )}
        </div>
      )}

      {!state || state.status === 'idle' ? (
        <div className="rounded border border-dashed border-[#2a3750] p-3 font-mono text-[10px] leading-relaxed text-[#7c8aa5]">
          Pick one or more pairs, a timeframe and what to search, then run. The lab tries thousands of setups on archived candles, ranks them on the first 60% of the history and scores the best on the rest it never saw.
          A setup is only marked <span className="text-emerald-300">survives</span> if it still beats breakeven there after accounting for how many setups were tried. Each result also shows the weekday, session and time of day where it did best and worst.
          Even a survivor is a candidate to shadow-trade first, not a promise. Expiry is counted in bars of the chosen timeframe; the broker sets the real expiry from its own clock.
        </div>
      ) : null}
    </div>
  )
}
