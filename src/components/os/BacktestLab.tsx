'use client'

// IQAIR//OS - Research Lab: single backtest / grid optimizer / walk-forward / asset sweep
// + one-click promote of a researched config into an autopilot bot.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type {
  AssetRow,
  BacktestResult,
  BacktestTimeFilter,
  GridSearchResult,
  HeatmapData,
  OptRow,
  StrategyInfo,
  SweepResult,
  SweepSpec,
  TimeStats,
  Timeframe,
  WalkForwardResult,
} from '@/lib/os/client'
import { fmtMoney, fmtPct, osPost } from '@/lib/os/client'
import { FullscreenBackdrop, FullscreenButton } from './FullscreenButton'
import { StrategyMslButton } from './StrategyMslButton'
import { useResumableJob } from './useResumableJob'
import RegimeSliceBar, { type RegimeSliceWant } from './RegimeSliceBar'

type LabTab = 'single' | 'optimizer' | 'walkforward' | 'sweep'

const TABS: { id: LabTab; label: string }[] = [
  { id: 'single', label: 'Single Run' },
  { id: 'optimizer', label: 'Optimizer' },
  { id: 'walkforward', label: 'Walk-Forward' },
  { id: 'sweep', label: 'Asset Sweep' },
]

const TFS: Timeframe[] = ['5s', '15s', '30s', '1m', '2m', '5m', '15m']

interface Props {
  asset: string
  strategies: StrategyInfo[]
  onSelectSetup: (asset: string, tf: Timeframe) => void
}

export default function BacktestLab({ asset, strategies, onSelectSetup }: Props) {
  const [tab, setTab] = useState<LabTab>('single')
  const [full, setFull] = useState(false)
  return (
    <>
      {full && <FullscreenBackdrop onClose={() => setFull(false)} />}
      <div
        className={
          full
            ? 'fixed inset-4 z-50 space-y-3 overflow-auto rounded-lg border border-[#1c2739] bg-[#05080f] p-4 shadow-2xl'
            : 'space-y-3'
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1 rounded-lg border border-[#1c2739] bg-[#0b111c] p-1">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`rounded px-3 py-1 text-[11px] font-semibold transition-colors ${
                  tab === t.id ? 'bg-cyan-600/20 text-cyan-300 shadow-[inset_0_0_0_1px_rgba(6,182,212,0.4)]' : 'text-[#7c8aa5] hover:text-[#dbe4f0]'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <span className="font-mono text-[10px] text-[#4b5a72]">
            research a config here, then promote it to an autopilot bot
          </span>
          <div className="ml-auto">
            <FullscreenButton active={full} onToggle={() => setFull((f) => !f)} />
          </div>
        </div>

        {tab === 'single' && <SingleTab asset={asset} strategies={strategies} />}
        {tab === 'optimizer' && <OptimizerTab asset={asset} strategies={strategies} />}
        {tab === 'walkforward' && <WalkForwardTab asset={asset} strategies={strategies} />}
        {tab === 'sweep' && <SweepTab asset={asset} strategies={strategies} onSelectSetup={onSelectSetup} />}
      </div>
    </>
  )
}

// ---------------------------------------------------------------- shared bits

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">{label}</div>
      {children}
    </div>
  )
}

const selCls = 'h-8 rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-[#dbe4f0] outline-none'
const inCls = 'h-8 border-[#1c2739] bg-[#101828] text-right font-mono text-[11px] text-[#dbe4f0]'

export function StrategyPicker({
  strategies,
  value,
  onChange,
  width = 'w-44',
}: {
  strategies: StrategyInfo[]
  value: string
  onChange: (id: string) => void
  width?: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)

  const selected = strategies.find((s) => s.id === value)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return strategies
    return strategies.filter((s) => s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q))
  }, [strategies, query])

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  useEffect(() => {
    if (open) {
      setQuery('')
      setHighlight(0)
    }
  }, [open])

  const pick = (id: string) => {
    onChange(id)
    setOpen(false)
  }

  return (
    <div ref={rootRef} className={`relative ${width}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`${selCls} flex w-full items-center justify-between text-left`}
      >
        <span className="truncate">{selected?.name ?? value}</span>
        <span className="ml-1 shrink-0 text-[#4b5a72]">▾</span>
      </button>
      {open && (
        <div className="absolute left-0 top-[calc(100%+2px)] z-20 w-64 rounded border border-[#1c2739] bg-[#0b111c] shadow-lg">
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setHighlight(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setHighlight((h) => Math.min(h + 1, filtered.length - 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setHighlight((h) => Math.max(h - 1, 0))
              } else if (e.key === 'Enter') {
                e.preventDefault()
                if (filtered[highlight]) pick(filtered[highlight].id)
              } else if (e.key === 'Escape') {
                setOpen(false)
              }
            }}
            placeholder="Search strategies…"
            className="w-full border-b border-[#1c2739] bg-[#101828] px-2 py-1.5 font-mono text-[11px] text-[#dbe4f0] outline-none"
          />
          <div className="max-h-64 overflow-auto py-1">
            {filtered.length === 0 && (
              <div className="px-2 py-1.5 font-mono text-[11px] text-[#4b5a72]">No matches</div>
            )}
            {filtered.map((s, i) => (
              <div
                key={s.id}
                onMouseEnter={() => setHighlight(i)}
                onClick={() => pick(s.id)}
                className={`cursor-pointer px-2 py-1.5 font-mono text-[11px] ${
                  i === highlight ? 'bg-[#1c2739] text-[#dbe4f0]' : 'text-[#9aa8bd]'
                } ${s.id === value ? 'border-l-2 border-cyan-400' : ''}`}
              >
                {s.name}
                <span className="ml-1.5 text-[9px] text-[#4b5a72]">{s.id}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// A strategy param is "combinable" (type: 'select') when its value is a
// comma-separated list of other strategy ids rather than a number -
// currently only ensemble-vote's `members`. These can never be swept as a
// numeric from/to/step range, so they get their own multi-pick UI instead
// of the plain numeric Input every other param uses.
function MembersPicker({
  strategies,
  excludeId,
  value,
  onChange,
}: {
  strategies: StrategyInfo[]
  excludeId: string
  value: string
  onChange: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  const selected = useMemo(() => new Set(value.split(',').map((s) => s.trim()).filter(Boolean)), [value])
  const options = strategies.filter((s) => s.id !== excludeId)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  const toggle = (id: string) => {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onChange(Array.from(next).join(','))
  }

  const summary = selected.size === 0 ? 'none picked' : selected.size === 1 ? [...selected][0] : `${selected.size} members`

  return (
    <div ref={rootRef} className="relative w-44">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`${selCls} flex w-full items-center justify-between text-left ${selected.size === 0 ? 'text-amber-400' : ''}`}
      >
        <span className="truncate">{summary}</span>
        <span className="ml-1 shrink-0 text-[#4b5a72]">▾</span>
      </button>
      {open && (
        <div className="absolute left-0 top-[calc(100%+2px)] z-20 max-h-64 w-64 overflow-auto rounded border border-[#1c2739] bg-[#0b111c] p-1 shadow-lg">
          {options.map((s) => (
            <label
              key={s.id}
              className="flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 font-mono text-[10px] text-[#9aa8bd] hover:bg-[#1c2739]"
            >
              <input
                type="checkbox"
                checked={selected.has(s.id)}
                onChange={() => toggle(s.id)}
                className="h-3 w-3 shrink-0 accent-cyan-500"
              />
              <span className="truncate">{s.name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

// Renders the right control for a strategy param: the plain numeric Input
// for everything except a 'select' (combinable-id-list) param, which gets
// the MembersPicker above instead of a free-text box a user could easily
// typo into an empty/garbage member list.
function StrategyParamField({
  p,
  strategies,
  strategyId,
  value,
  onChange,
}: {
  p: StrategyInfo['params'][number]
  strategies: StrategyInfo[]
  strategyId: string
  value: string
  onChange: (v: string) => void
}) {
  if (p.type === 'select') {
    return <MembersPicker strategies={strategies} excludeId={strategyId} value={value} onChange={onChange} />
  }
  return <Input value={value} onChange={(e) => onChange(e.target.value)} className={`${inCls} w-16 text-cyan-300`} />
}

// Fixed (non-swept) param controls shown alongside the numeric sweep grid in
// Optimizer/Walk-Forward - currently just ensemble-vote's `members`, but
// written generically over every 'select'-type param the chosen strategy has.
function FixedParamsEditor({
  strategy,
  strategies,
  value,
  onChange,
}: {
  strategy: StrategyInfo | undefined
  strategies: StrategyInfo[]
  value: Record<string, string>
  onChange: (v: Record<string, string>) => void
}) {
  const selectParams = strategy?.params.filter((p) => p.type === 'select') ?? []
  if (!strategy || !selectParams.length) return null
  return (
    <div className="space-y-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] p-2">
      <div className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Fixed params (can&apos;t be swept - applied to every combo)</div>
      {selectParams.map((p) => (
        <div key={p.key} className="flex items-center gap-1.5">
          <span className="w-28 shrink-0 truncate font-mono text-[10px] text-[#7c8aa5]" title={p.label}>
            {p.label}
          </span>
          <MembersPicker
            strategies={strategies}
            excludeId={strategy.id}
            value={value[p.key] ?? String(p.default)}
            onChange={(v) => onChange({ ...value, [p.key]: v })}
          />
        </div>
      ))}
    </div>
  )
}

function niceStep(lo: number, hi: number): number {
  const raw = (hi - lo) / 6
  if (raw <= 0) return 1
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  for (const m of [1, 2, 5, 10]) if (raw <= m * mag) return m * mag
  return 10 * mag
}

const netCls = (v: number) => (v > 0 ? 'text-emerald-400' : v < 0 ? 'text-rose-400' : 'text-[#7c8aa5]')

type DirMetrics = { trades: number; wins: number; losses: number; winRate: number; netPnl: number; expectancy: number }

/** Compact call/put win-rate pair for a table cell - "C 62% · P 41%", dashed
 * out when a side never fired. Used by the Optimizer/Walk-Forward/Sweep
 * ranked tables so a blended win rate doesn't hide a one-sided strategy. */
function DirSplitCell({ byDirection }: { byDirection: { call: DirMetrics; put: DirMetrics } }) {
  const part = (label: string, d: DirMetrics, cls: string) =>
    d.trades === 0 ? (
      <span key={label} className="text-[#3a4458]">{label} —</span>
    ) : (
      <span key={label} className={d.winRate >= 50 ? cls : 'text-rose-400'}>
        {label} {d.winRate.toFixed(0)}%
      </span>
    )
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      {part('C', byDirection.call, 'text-emerald-400')}
      <span className="text-[#2a3448]">·</span>
      {part('P', byDirection.put, 'text-sky-400')}
    </span>
  )
}

/** Full "Call vs Put" headline block, same spirit as the Single-Run tab's,
 * for the one most-prominent result in a tool (Optimizer's best, Walk-
 * Forward's pooled OOS aggregate, Sweep's top-ranked row). */
function DirSplitBlock({ byDirection }: { byDirection: { call: DirMetrics; put: DirMetrics } }) {
  return (
    <div className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
      <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">
        Call vs Put - which side this result is actually trustworthy on
      </h4>
      <div className="grid grid-cols-2 gap-2">
        {([
          ['CALL', byDirection.call, 'text-emerald-400'],
          ['PUT', byDirection.put, 'text-rose-400'],
        ] as const).map(([label, d, labelCls]) => (
          <div key={label} className="rounded border border-[#1c2739] bg-[#101828] p-2">
            <div className={`font-mono text-[10px] font-bold uppercase tracking-wider ${labelCls}`}>{label}</div>
            {d.trades === 0 ? (
              <div className="mt-1 font-mono text-[11px] text-[#4b5a72]">never fired this way</div>
            ) : (
              <>
                <div className={`mt-1 font-mono text-[16px] font-bold ${d.winRate >= 50 ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {d.winRate.toFixed(1)}%
                </div>
                <div className="font-mono text-[9px] text-[#4b5a72]">
                  {d.trades} trade{d.trades === 1 ? '' : 's'} ({d.wins}W/{d.losses}L) · {fmtMoney(d.netPnl)} net · {fmtMoney(d.expectancy)}/trade
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// Manual override for which side(s) a run takes, instead of always taking
// both and reporting a blended average (see backtest.ts/optimize.ts's
// `direction` option). 'both' preserves the original default behavior.
// ---------------------------------------------------------------- when to trade (day / session / hour)

const DOW_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const SESSION_OPTS: { id: 'asia' | 'london' | 'overlap' | 'newyork' | 'late'; label: string }[] = [
  { id: 'asia', label: 'Asia 00-07' },
  { id: 'london', label: 'London 07-12' },
  { id: 'overlap', label: 'London/NY 12-16' },
  { id: 'newyork', label: 'New York 16-21' },
  { id: 'late', label: 'Late 21-24' },
]

interface TimeFilterState { days: number[]; sessions: string[]; hourFrom: string; hourTo: string; offset: string }
const NO_TIME_FILTER: TimeFilterState = { days: [], sessions: [], hourFrom: '', hourTo: '', offset: '0' }

/** the filter object the kernel takes (undefined when nothing is restricted) */
function timeFilterBody(f: TimeFilterState): BacktestTimeFilter | undefined {
  const out: BacktestTimeFilter = {}
  if (f.days.length) out.days = f.days
  if (f.sessions.length) out.sessions = f.sessions as BacktestTimeFilter['sessions']
  if (f.hourFrom !== '' && f.hourTo !== '' && Number.isFinite(Number(f.hourFrom)) && Number.isFinite(Number(f.hourTo))) {
    out.hourFrom = Number(f.hourFrom)
    out.hourTo = Number(f.hourTo)
  }
  const off = Number(f.offset)
  if (Number.isFinite(off) && off !== 0) out.utcOffsetHours = off
  return out.days || out.sessions || out.hourFrom !== undefined ? out : undefined
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded border px-2 py-0.5 font-mono text-[10px] ${on ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5] hover:text-[#9aa8bd]'}`}
    >
      {children}
    </button>
  )
}

function WhenToTradeBar({ value, onChange }: { value: TimeFilterState; onChange: (v: TimeFilterState) => void }) {
  const inCls = 'h-7 border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-[#c8d3e6]'
  const active = !!timeFilterBody(value)
  const toggle = <T,>(arr: T[], x: T) => (arr.includes(x) ? arr.filter((y) => y !== x) : [...arr, x])
  return (
    <div className="flex flex-wrap items-end gap-x-4 gap-y-2 rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
      <div>
        <div className="mb-1 text-[9px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">Days (entry)</div>
        <div className="flex gap-1">
          {DOW_LABELS.map((d, i) => (
            <Chip key={d} on={value.days.includes(i)} onClick={() => onChange({ ...value, days: toggle(value.days, i) })}>
              {d}
            </Chip>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-1 text-[9px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">Session (UTC)</div>
        <div className="flex flex-wrap gap-1">
          {SESSION_OPTS.map((s) => (
            <Chip key={s.id} on={value.sessions.includes(s.id)} onClick={() => onChange({ ...value, sessions: toggle(value.sessions, s.id) })}>
              {s.label}
            </Chip>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-1 text-[9px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">Hours (0-23)</div>
        <div className="flex items-center gap-1 font-mono text-[10px] text-[#4b5a72]">
          <Input value={value.hourFrom} onChange={(e) => onChange({ ...value, hourFrom: e.target.value.replace(/[^0-9]/g, '').slice(0, 2) })} placeholder="from" className={`${inCls} w-14`} />
          to
          <Input value={value.hourTo} onChange={(e) => onChange({ ...value, hourTo: e.target.value.replace(/[^0-9]/g, '').slice(0, 2) })} placeholder="to" className={`${inCls} w-14`} />
        </div>
      </div>
      <div>
        <div className="mb-1 text-[9px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">My clock (UTC+)</div>
        <Input value={value.offset} onChange={(e) => onChange({ ...value, offset: e.target.value.replace(/[^0-9.\-]/g, '').slice(0, 5) })} className={`${inCls} w-16`} />
      </div>
      <div className="flex items-center gap-2 pb-0.5">
        <Button type="button" onClick={() => onChange(NO_TIME_FILTER)} disabled={!active && value.offset === '0'} className="h-7 bg-[#101828] px-3 text-[10px] text-[#9aa8bd] hover:bg-[#1a2538]">
          All times
        </Button>
        <span className="font-mono text-[9px] text-[#4b5a72]">
          {active ? 'only signals inside this window are taken' : 'empty = every day and hour'} · hour window may wrap midnight (22 to 3)
        </span>
      </div>
    </div>
  )
}

const BREAKEVEN_85 = 100 / 1.85
const rateCls = (wr: number, n: number) => (n === 0 ? 'text-[#3d4c66]' : n < 10 ? 'text-amber-400/80' : wr >= BREAKEVEN_85 ? 'text-emerald-400' : 'text-rose-400')

function SliceBars({ title, rows, onPick, cols }: { title: string; rows: TimeStats['byHour']; onPick?: (key: string) => void; cols?: number }) {
  const maxN = Math.max(1, ...rows.map((r) => r.trades))
  return (
    <div className="rounded border border-[#1c2739] bg-[#101828] p-2">
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#7c8aa5]">{title}</div>
      <div className="grid gap-x-3 gap-y-0.5" style={{ gridTemplateColumns: `repeat(${cols ?? 1}, minmax(0, 1fr))` }}>
        {rows.map((r) => (
          <button
            key={r.key}
            type="button"
            onClick={() => onPick?.(r.key)}
            title={r.trades ? `${r.trades} trades (${r.wins}W/${r.losses}L) · ${fmtMoney(r.netPnl)} net` : 'no trades'}
            className="flex items-center gap-1.5 text-left font-mono text-[10px] hover:bg-[#162033]"
          >
            <span className="w-24 shrink-0 truncate text-[#9aa8bd]">{r.label}</span>
            <span className="h-1.5 w-12 shrink-0 overflow-hidden rounded bg-[#0b111c]">
              <span className={`block h-full ${r.trades && r.winRate >= BREAKEVEN_85 ? 'bg-emerald-500/70' : 'bg-rose-500/60'}`} style={{ width: `${(r.trades / maxN) * 100}%` }} />
            </span>
            <span className={`w-12 shrink-0 text-right font-bold ${rateCls(r.winRate, r.trades)}`}>{r.trades ? `${r.winRate.toFixed(0)}%` : '-'}</span>
            <span className="text-[#4b5a72]">{r.trades}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

function TimeSplitBlock({ stats, onPickSession, onPickDay, onPickHour }: { stats: TimeStats; onPickSession: (k: string) => void; onPickDay: (k: string) => void; onPickHour: (k: string) => void }) {
  const MIN = 15
  const best = (rows: TimeStats['byHour']) => {
    const ok = rows.filter((r) => r.trades >= MIN)
    if (!ok.length) return null
    return { hi: ok.reduce((a, b) => (b.winRate > a.winRate ? b : a)), lo: ok.reduce((a, b) => (b.winRate < a.winRate ? b : a)) }
  }
  const bh = best(stats.byHour), bs = best(stats.bySession), bd = best(stats.byWeekday)
  const gridMap = new Map<number, TimeStats['grid'][number]>(stats.grid.map((g) => [g.dow * 24 + g.hour, g]))
  /** CSS colour of one day x hour cell: green above break-even, red below, faint when under 5 trades */
  const shade = (g?: { trades: number; winRate: number }): string => {
    if (!g || g.trades === 0) return '#0b111c'
    const d = (g.winRate - BREAKEVEN_85) / 20 // +-20 points = full colour
    const a = Math.min(0.85, 0.15 + Math.abs(d) * 0.7) * (g.trades < 5 ? 0.45 : 1)
    return d >= 0 ? `rgba(16,185,129,${a.toFixed(2)})` : `rgba(244,63,94,${a.toFixed(2)})`
  }
  return (
    <div className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-3 lg:col-span-2">
      <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">When it works - by entry time ({stats.utcOffsetHours === 0 ? 'UTC' : `UTC${stats.utcOffsetHours > 0 ? '+' : ''}${stats.utcOffsetHours}`})</h4>
      <p className="mb-2 font-mono text-[9px] leading-relaxed text-[#4b5a72]">
        Green = win rate above break-even at 85% payout ({BREAKEVEN_85.toFixed(1)}%), red = below, amber = under 10 trades (noise). Click a row to filter the next run to it.
        {bs && ` Best session (${MIN}+ trades): ${bs.hi.label} ${bs.hi.winRate.toFixed(0)}% · worst: ${bs.lo.label} ${bs.lo.winRate.toFixed(0)}%.`}
        {bd && ` Best day: ${bd.hi.label} ${bd.hi.winRate.toFixed(0)}% · worst: ${bd.lo.label} ${bd.lo.winRate.toFixed(0)}%.`}
        {bh && ` Best hour: ${bh.hi.label} ${bh.hi.winRate.toFixed(0)}% · worst: ${bh.lo.label} ${bh.lo.winRate.toFixed(0)}%.`}
      </p>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <SliceBars title="By session" rows={stats.bySession} onPick={onPickSession} />
        <SliceBars title="By weekday" rows={stats.byWeekday} onPick={onPickDay} />
      </div>
      <div className="mt-2">
        <SliceBars title="By hour" rows={stats.byHour} onPick={onPickHour} cols={2} />
      </div>
      <div className="mt-2 overflow-x-auto rounded border border-[#1c2739] bg-[#101828] p-2">
        <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#7c8aa5]">Day x hour (win rate)</div>
        <div className="inline-grid gap-px font-mono text-[8px]" style={{ gridTemplateColumns: `28px repeat(24, 18px)` }}>
          <span />
          {Array.from({ length: 24 }, (_, h) => (
            <span key={h} className="text-center text-[#4b5a72]">{h}</span>
          ))}
          {DOW_LABELS.map((d, dow) => (
            <div key={d} className="contents">
              <span className="pr-1 text-right text-[#7c8aa5]">{d}</span>
              {Array.from({ length: 24 }, (_, h) => {
                const g = gridMap.get(dow * 24 + h)
                return (
                  <span
                    key={h}
                    title={g ? `${d} ${String(h).padStart(2, '0')}:00 - ${g.trades} trades (${g.wins}W/${g.losses}L) ${g.winRate.toFixed(0)}%` : `${d} ${h}:00 - no trades`}
                    className="h-4 rounded-[2px]"
                    style={{ background: shade(g) }}
                  />
                )
              })}
            </div>
          ))}
        </div>
      </div>
      <p className="mt-2 font-mono text-[9px] leading-relaxed text-amber-400/80">
        Picking the best hours AFTER seeing this table is in-sample: with 24 hours x 7 days some will look good by luck. Treat a filter as a hypothesis and confirm it on a different stretch of history (Walk-Forward) before trading it.
      </p>
    </div>
  )
}

function DirectionPicker({ value, onChange }: { value: 'both' | 'call' | 'put'; onChange: (v: 'both' | 'call' | 'put') => void }) {
  return (
    <div className="flex h-8 overflow-hidden rounded border border-[#1c2739] bg-[#101828]">
      {(['both', 'call', 'put'] as const).map((d) => (
        <button
          key={d}
          type="button"
          onClick={() => onChange(d)}
          className={`px-2 font-mono text-[10px] font-semibold uppercase tracking-wider transition-colors ${
            value === d ? 'bg-cyan-600/30 text-cyan-300' : 'text-[#7c8aa5] hover:text-[#dbe4f0]'
          }`}
        >
          {d}
        </button>
      ))}
    </div>
  )
}

function ParamChips({ params, cls = 'text-cyan-300' }: { params: Record<string, number | string>; cls?: string }) {
  return (
    <div className="flex flex-wrap gap-1">
      {Object.entries(params).map(([k, v]) => (
        <span key={k} className={`rounded bg-[#101828] px-1.5 py-0.5 font-mono text-[9px] ${cls}`}>
          {k}={typeof v === 'number' ? +v.toFixed(4) : v}
        </span>
      ))}
    </div>
  )
}

function SweepGridEditor({
  strategy,
  value,
  onChange,
}: {
  strategy: StrategyInfo | undefined
  value: Record<string, { from: string; to: string; step: string; on: boolean }>
  onChange: (v: Record<string, { from: string; to: string; step: string; on: boolean }>) => void
}) {
  if (!strategy) return null
  const set = (k: string, patch: Partial<{ from: string; to: string; step: string; on: boolean }>) => {
    const cur = value[k] ?? {
      on: false,
      from: String(strategy.defaults[k] ?? 0),
      to: String(strategy.defaults[k] ?? 0),
      step: '1',
    }
    onChange({ ...value, [k]: { ...cur, ...patch } })
  }
  return (
    <div className="space-y-1 rounded-lg border border-[#1c2739] bg-[#0b111c] p-2">
      <div className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Parameter sweep (check a param to optimize it)</div>
      {strategy.params.filter((p) => p.type !== 'select').map((p) => {
        const st = value[p.key]
        const lo = p.min ?? 1
        const hi = p.max ?? 100
        const defSt = {
          on: st?.on ?? false,
          from: st?.from ?? String(Number(p.default)),
          to: st?.to ?? String(Number(p.default)),
          step: st?.step ?? String(niceStep(Math.min(Number(p.default), lo), Math.max(Number(p.default), hi))),
        }
        const cur = st ?? defSt
        return (
          <div key={p.key} className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={cur.on}
              onChange={(e) => set(p.key, { on: e.target.checked, ...(cur.on ? {} : { from: String(lo), to: String(hi), step: String(niceStep(lo, hi)) }) })}
              className="h-3 w-3 accent-cyan-500"
            />
            <span className="w-28 shrink-0 truncate font-mono text-[10px] text-[#7c8aa5]" title={p.label}>
              {p.label}
            </span>
            {(['from', 'to', 'step'] as const).map((f) => (
              <Input
                key={f}
                value={cur[f]}
                onChange={(e) => set(p.key, { [f]: e.target.value })}
                disabled={!cur.on}
                placeholder={f}
                className={`${inCls} w-16 disabled:opacity-40`}
              />
            ))}
          </div>
        )
      })}
    </div>
  )
}

function buildSweep(
  strategy: StrategyInfo | undefined,
  state: Record<string, { from: string; to: string; step: string; on: boolean }>
): { sweep: SweepSpec; count: number; missing: string[] } {
  const sweep: SweepSpec = {}
  let count = 1
  const missing: string[] = []
  if (!strategy) return { sweep, count: 0, missing: ['strategy'] }
  for (const p of strategy.params) {
    const st = state[p.key]
    if (!st?.on) continue
    const from = Number(st.from)
    const to = Number(st.to)
    const step = Number(st.step)
    if (![from, to, step].every(Number.isFinite) || step <= 0 || from > to) {
      missing.push(p.label)
      continue
    }
    const n = Math.floor((to - from) / step + 1e-9) + 1
    sweep[p.key] = { from, to, step }
    count *= n
  }
  return { sweep, count, missing }
}

// ---------------------------------------------------------------- single run

type AllSort = 'expectancy' | 'winRate' | 'winLow' | 'netPnl' | 'profitFactor' | 'drawdown' | 'trades'
interface AllRow { id: string; name: string; msl: boolean; result?: BacktestResult; error?: string }

/** compounding ladder + when-to-trade filter for the Optimizer / Walk-Forward / Asset Sweep tabs: the same two controls and request fields as Single Run.
 * `ui` is the controls, `extra` is spread into the request body (stakePlan / timeFilter). Binary settlement only (these tabs have no spot mode). */
export function usePlanTime(): { ui: React.ReactNode; extra: { stakePlan?: Record<string, unknown>; timeFilter?: BacktestTimeFilter; regimeFilter?: RegimeSliceWant[] } } {
  const [regimeWants, setRegimeWants] = useState<RegimeSliceWant[]>([])
  const [compound, setCompound] = useState(false)
  const [compBase, setCompBase] = useState('1')
  const [compRollPct, setCompRollPct] = useState('100')
  const [compMaxStake, setCompMaxStake] = useState('')
  const [compPayoutCap, setCompPayoutCap] = useState('70')
  const [compStopOnLoss, setCompStopOnLoss] = useState(true)
  const [compPeriods, setCompPeriods] = useState('')
  const [compDeriskAfter, setCompDeriskAfter] = useState('')
  const [compDeriskPct, setCompDeriskPct] = useState('')
  const [compOnComplete, setCompOnComplete] = useState<'halt' | 'reseed'>('halt')
  const [timeFilter, setTimeFilter] = useState<TimeFilterState>(NO_TIME_FILTER)
  const stakePlan = compound
    ? {
        kind: 'compound' as const,
        base: Number(compBase) || 1,
        rollPct: Number(compRollPct) || 100,
        maxStake: compMaxStake ? Number(compMaxStake) : undefined,
        payoutCap: Number(compPayoutCap) || 70,
        stopOnLoss: compStopOnLoss,
        periods: compPeriods ? Number(compPeriods) : undefined,
        deriskAfter: compDeriskAfter ? Number(compDeriskAfter) : undefined,
        deriskPct: compDeriskPct ? Number(compDeriskPct) : undefined,
        onComplete: compOnComplete,
      }
    : undefined
  const ui = (
    <>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] px-3 py-2">
        <label className="flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2">
          <input type="checkbox" checked={compound} onChange={(e) => setCompound(e.target.checked)} className="h-3 w-3 accent-cyan-500" />
          <span className="font-mono text-[10px] text-[#9aa8bd]">Compound {compound ? 'on' : 'off'}</span>
        </label>
        <span className="font-mono text-[9px] text-[#4b5a72]">{compound ? 'the ladder below replaces the flat Amount: every combo / fold / asset is replayed with the same roll math as a compounding bot' : 'flat stake (Amount)'}</span>
      </div>
      <WhenToTradeBar value={timeFilter} onChange={setTimeFilter} />
      <RegimeSliceBar value={regimeWants} onChange={setRegimeWants} />
      {compound && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-cyan-900/50 bg-cyan-950/10 p-3">
          <div className="w-full font-mono text-[9px] uppercase tracking-wider text-cyan-400">Compounding ladder - replays the SAME roll math as bot_create&apos;s stakePlan</div>
          <Field label="Base $"><Input value={compBase} onChange={(e) => setCompBase(e.target.value)} className={`${inCls} w-14`} /></Field>
          <Field label="Roll %"><Input value={compRollPct} onChange={(e) => setCompRollPct(e.target.value)} className={`${inCls} w-14`} /></Field>
          <Field label="Max stake $"><Input value={compMaxStake} onChange={(e) => setCompMaxStake(e.target.value)} placeholder="none" className={`${inCls} w-16`} /></Field>
          <Field label="Payout cap %"><Input value={compPayoutCap} onChange={(e) => setCompPayoutCap(e.target.value)} className={`${inCls} w-14`} /></Field>
          <Field label="Periods"><Input value={compPeriods} onChange={(e) => setCompPeriods(e.target.value)} placeholder="unlimited" className={`${inCls} w-16`} /></Field>
          <Field label="De-risk after"><Input value={compDeriskAfter} onChange={(e) => setCompDeriskAfter(e.target.value)} placeholder="off" className={`${inCls} w-14`} /></Field>
          <Field label="De-risk %"><Input value={compDeriskPct} onChange={(e) => setCompDeriskPct(e.target.value)} placeholder="off" className={`${inCls} w-14`} /></Field>
          <Field label="On complete">
            <select value={compOnComplete} onChange={(e) => setCompOnComplete(e.target.value as 'halt' | 'reseed')} className={selCls}>
              <option value="halt">halt</option>
              <option value="reseed">reseed</option>
            </select>
          </Field>
          <Field label="Stop on loss">
            <label className="flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2">
              <input type="checkbox" checked={compStopOnLoss} onChange={(e) => setCompStopOnLoss(e.target.checked)} className="h-3 w-3 accent-cyan-500" />
              <span className="font-mono text-[10px] text-[#9aa8bd]">{compStopOnLoss ? 'on (reseeds after a loss)' : 'off (legacy re-seed roll)'}</span>
            </label>
          </Field>
        </div>
      )}
    </>
  )
  return { ui, extra: { stakePlan, timeFilter: timeFilterBody(timeFilter), regimeFilter: regimeWants.length ? regimeWants : undefined } }
}

// ---------------------------------------------------------------- timeframe x expiry scan
/** one scanned cell: the headline numbers of a run at one timeframe + expiry. winRate / winLow are percent. */
export interface ScanCell { trades: number; winRate: number; winLow?: number; netPnl?: number; expectancy?: number; note?: string; error?: string }
const SCAN_TF_SEC: Record<string, number> = { '5s': 5, '15s': 15, '30s': 30, '1m': 60, '2m': 120, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400 }
const SCAN_TFS = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h']
const SCAN_EXPIRIES = [1, 2, 3, 5, 10, 15, 30, 60]
type ScanMetric = 'winRate' | 'winLow' | 'expectancy' | 'netPnl'

/**
 * "Scan all timeframes x expiries": runs the tab's own request once per (timeframe, expiry) pair with everything else exactly as set above, then shows a grid (timeframes down, expiries across).
 * Expiries are real MINUTES; a pair whose expiry is not a whole number of bars of that timeframe (1 min on a 5m chart) is skipped, not rounded.
 * HONESTY: the best of N cells is optimistic by construction - the more cells, the luckier the winner. Treat the winner as a candidate and confirm it on held-out data (Walk-Forward / the held-out split).
 */
export function ScanPanel({ label, run, defaultTfs = ['1m', '2m', '5m', '15m'], defaultExpiries = [1, 2, 3, 5, 15], defaultMinTrades = 30 }: {
  label: string
  /** run ONE cell: timeframe + expiry in bars of that timeframe (+ the expiry in minutes for display). Throw to mark the cell failed. */
  run: (tf: Timeframe, expiryBars: number, expiryMin: number) => Promise<ScanCell>
  defaultTfs?: string[]
  defaultExpiries?: number[]
  defaultMinTrades?: number
}) {
  const [tfs, setTfs] = useState<string[]>(defaultTfs)
  const [exps, setExps] = useState<number[]>(defaultExpiries)
  const [minTrades, setMinTrades] = useState(String(defaultMinTrades))
  const [payout, setPayout] = useState('85')
  const [metric, setMetric] = useState<ScanMetric>('winLow')
  const [cells, setCells] = useState<Record<string, ScanCell | 'skip'>>({})
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(0)
  const [total, setTotal] = useState(0)
  const [open, setOpen] = useState(false)
  const stop = useRef(false)
  const key = (t: string, e: number) => `${t}|${e}`
  const toggle = <T,>(arr: T[], v: T, set: (a: T[]) => void) => set(arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v])
  const be = 100 / (1 + (Number(payout) || 85) / 100)
  const minT = Math.max(1, Number(minTrades) || 30)

  const go = async () => {
    stop.current = false
    setBusy(true)
    setCells({})
    const plan: { t: string; e: number; bars: number }[] = []
    const skipped: Record<string, 'skip'> = {}
    for (const t of tfs) for (const e of exps) {
      const bars = (e * 60) / (SCAN_TF_SEC[t] ?? 60)
      if (Number.isInteger(bars) && bars >= 1) plan.push({ t, e, bars })
      else skipped[key(t, e)] = 'skip'
    }
    setCells(skipped)
    setTotal(plan.length)
    setDone(0)
    for (const { t, e, bars } of plan) {
      if (stop.current) break
      let cell: ScanCell
      try { cell = await run(t as Timeframe, bars, e) } catch (err) { cell = { trades: 0, winRate: 0, error: (err as Error).message } }
      setCells((c) => ({ ...c, [key(t, e)]: cell }))
      setDone((d) => d + 1)
    }
    setBusy(false)
  }

  const val = (c: ScanCell): number | null => {
    if (c.error || !c.trades) return null
    if (metric === 'winRate') return c.winRate
    if (metric === 'winLow') return c.winLow ?? null
    if (metric === 'expectancy') return c.expectancy ?? null
    return c.netPnl ?? null
  }
  const fmt = (v: number) => (metric === 'netPnl' ? v.toFixed(0) : metric === 'expectancy' ? v.toFixed(2) : v.toFixed(1))
  const good = (v: number) => (metric === 'netPnl' || metric === 'expectancy' ? v > 0 : v >= be)
  const ranked = useMemo(() => {
    const out: { t: string; e: number; c: ScanCell; v: number }[] = []
    for (const [k, c] of Object.entries(cells)) {
      if (c === 'skip' || c.error || c.trades < minT) continue
      const v = val(c)
      if (v === null) continue
      const [t, e] = k.split('|')
      out.push({ t, e: Number(e), c, v })
    }
    return out.sort((a, b) => b.v - a.v)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cells, metric, minT])
  const shownTfs = SCAN_TFS.filter((t) => tfs.includes(t))
  const shownExps = SCAN_EXPIRIES.filter((e) => exps.includes(e))
  const chip = (on: boolean) => `rounded border px-1.5 py-0.5 font-mono text-[9px] ${on ? 'border-cyan-600 bg-cyan-950/50 text-cyan-300' : 'border-[#1c2739] text-[#4b5a72] hover:text-[#9aa8bd]'}`

  return (
    <div className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setOpen((o) => !o)} className="font-mono text-[10px] font-bold uppercase tracking-wider text-cyan-300">{open ? '▾' : '▸'} Scan all timeframes x expiries</button>
        <span className="font-mono text-[9px] text-[#4b5a72]">{label}</span>
        {busy && <span className="font-mono text-[9px] text-amber-300">{done}/{total}</span>}
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-1">
            <span className="w-16 font-mono text-[9px] uppercase text-[#4b5a72]">timeframes</span>
            {SCAN_TFS.map((t) => <button key={t} type="button" onClick={() => toggle(tfs, t, setTfs)} className={chip(tfs.includes(t))}>{t}</button>)}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <span className="w-16 font-mono text-[9px] uppercase text-[#4b5a72]">expiry min</span>
            {SCAN_EXPIRIES.map((e) => <button key={e} type="button" onClick={() => toggle(exps, e, setExps)} className={chip(exps.includes(e))}>{e}m</button>)}
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono text-[9px] text-[#4b5a72]">
            min trades <input value={minTrades} onChange={(e) => setMinTrades(e.target.value)} className="h-6 w-12 rounded border border-[#1c2739] bg-[#101828] px-1 text-[10px] text-[#aab6cc]" />
            payout % <input value={payout} onChange={(e) => setPayout(e.target.value)} className="h-6 w-12 rounded border border-[#1c2739] bg-[#101828] px-1 text-[10px] text-[#aab6cc]" />
            show
            <select value={metric} onChange={(e) => setMetric(e.target.value as ScanMetric)} className="h-6 rounded border border-[#1c2739] bg-[#101828] px-1 text-[10px] text-[#aab6cc]">
              <option value="winLow">win % lower bound (95%)</option>
              <option value="winRate">win %</option>
              <option value="expectancy">expectancy / $1</option>
              <option value="netPnl">net P&amp;L</option>
            </select>
            <button type="button" disabled={busy || !tfs.length || !exps.length} onClick={() => void go()} className="rounded border border-cyan-700 px-2 py-0.5 uppercase text-cyan-300 hover:bg-cyan-950 disabled:opacity-40">{busy ? 'scanning...' : 'scan'}</button>
            {busy && <button type="button" onClick={() => { stop.current = true }} className="rounded border border-rose-700 px-2 py-0.5 uppercase text-rose-300">stop</button>}
            <span className="ml-auto">break-even {be.toFixed(1)}%</span>
          </div>
          {Object.keys(cells).length > 0 && (
            <>
              <table className="font-mono text-[10.5px]">
                <thead><tr><th className="px-2 py-1 text-left text-[9px] text-[#4b5a72]">tf / expiry</th>{shownExps.map((e) => <th key={e} className="px-2 py-1 text-[9px] text-[#4b5a72]">{e}m</th>)}</tr></thead>
                <tbody>
                  {shownTfs.map((t) => (
                    <tr key={t} className="border-t border-[#1c2739]">
                      <td className="px-2 py-1 text-[#e6edf7]">{t}</td>
                      {shownExps.map((e) => {
                        const c = cells[key(t, e)]
                        if (c === undefined) return <td key={e} className="px-2 py-1 text-center text-[#2a3750]">{busy ? '...' : ''}</td>
                        if (c === 'skip') return <td key={e} className="px-2 py-1 text-center text-[#2a3750]" title="expiry is not a whole number of bars on this timeframe">n/a</td>
                        if (c.error) return <td key={e} className="px-2 py-1 text-center text-rose-400" title={c.error}>err</td>
                        const v = val(c)
                        const low = c.trades < minT
                        const isBest = ranked[0] && ranked[0].t === t && ranked[0].e === e
                        return (
                          <td key={e} title={`${c.trades} trades, win ${c.winRate.toFixed(1)}%${c.winLow !== undefined ? ` (>= ${c.winLow.toFixed(1)}%)` : ''}${c.note ? ` - ${c.note}` : ''}`}
                            className={`px-2 py-1 text-center ${isBest ? 'ring-1 ring-cyan-400' : ''} ${v === null || low ? 'text-[#4b5a72]' : good(v) ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {v === null ? '-' : fmt(v)}<span className="ml-1 text-[8.5px] text-[#4b5a72]">{c.trades}</span>
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              {ranked.length > 0 && (
                <div className="space-y-0.5 font-mono text-[10px] text-[#9aa8bd]">
                  <div className="text-[9px] uppercase text-[#4b5a72]">top cells ({minT}+ trades)</div>
                  {ranked.slice(0, 5).map((r, i) => (
                    <div key={`${r.t}${r.e}`}>#{i + 1} <b className="text-[#e6edf7]">{r.t} / {r.e}m</b> - win {r.c.winRate.toFixed(1)}%{r.c.winLow !== undefined ? ` (>= ${r.c.winLow.toFixed(1)}%)` : ''}, {r.c.trades} trades{r.c.expectancy !== undefined ? `, exp ${r.c.expectancy.toFixed(2)}` : ''}{r.c.note ? ` - ${r.c.note}` : ''}</div>
                  ))}
                </div>
              )}
              <div className="font-mono text-[9px] leading-snug text-amber-400/80">
                {Object.keys(cells).length} cells tried: the best one is the luckiest of them, so it is a candidate, not a result. A cell only counts if its lower bound clears break-even, and confirm it on held-out data (Walk-Forward) before trusting it.
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function SingleTab({ asset, strategies }: { asset: string; strategies: StrategyInfo[] }) {
  const [strategyId, setStrategyId] = useState(strategies[0]?.id ?? 'markov-edge')
  const [tf, setTf] = useState<Timeframe>('1m')
  const [mode, setMode] = useState<'binary' | 'spot'>('binary')
  const [amount, setAmount] = useState('10')
  const [expiryBars, setExpiryBars] = useState('1')
  const [startEquity, setStartEquity] = useState('1000')
  const [spreadPct, setSpreadPct] = useState('0')
  const [slippagePct, setSlippagePct] = useState('0')
  const [commissionPct, setCommissionPct] = useState('0')
  const [edgeTrigger, setEdgeTrigger] = useState(false)
  const [direction, setDirection] = useState<'both' | 'call' | 'put'>('both')
  const [timeFilter, setTimeFilter] = useState<TimeFilterState>(NO_TIME_FILTER)
  const [singleRegime, setSingleRegime] = useState<RegimeSliceWant[]>([])
  const [paramValues, setParamValues] = useState<Record<string, Record<string, string>>>({})
  const [result, setResult] = useState<BacktestResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Compounding ladder - same stakePlan shape bot_create/compound_plan use
  // (see client.ts's StakePlan), replayed against THIS backtest's own real
  // win/loss sequence instead of compound_plan's idealized every-win ladder.
  // Binary mode only, same as the live autopilot.
  const [compound, setCompound] = useState(false)
  const [compBase, setCompBase] = useState('1')
  const [compRollPct, setCompRollPct] = useState('100')
  const [compMaxStake, setCompMaxStake] = useState('')
  const [compPayoutCap, setCompPayoutCap] = useState('70')
  const [compStopOnLoss, setCompStopOnLoss] = useState(true)
  const [compPeriods, setCompPeriods] = useState('')
  const [compDeriskAfter, setCompDeriskAfter] = useState('')
  const [compDeriskPct, setCompDeriskPct] = useState('')
  const [compOnComplete, setCompOnComplete] = useState<'halt' | 'reseed'>('halt')

  const strategy = strategies.find((s) => s.id === strategyId)
  const compoundActive = compound && mode === 'binary'

  /** the exact /backtest request body for one strategy, from the form as it is now (shared by Run Backtest and Run all) */
  const buildBody = (id: string) => {
    const st = strategies.find((s) => s.id === id)
    const params: Record<string, number | string> = {}
    if (st) {
      for (const p of st.params) {
        const raw = paramValues[id]?.[p.key] ?? String(p.default)
        params[p.key] = p.type === 'number' ? Number(raw) : raw
      }
    }
    const stakePlan = compoundActive
      ? {
          kind: 'compound' as const,
          base: Number(compBase) || 1,
          rollPct: Number(compRollPct) || 100,
          maxStake: compMaxStake ? Number(compMaxStake) : undefined,
          payoutCap: Number(compPayoutCap) || 70,
          stopOnLoss: compStopOnLoss,
          periods: compPeriods ? Number(compPeriods) : undefined,
          deriskAfter: compDeriskAfter ? Number(compDeriskAfter) : undefined,
          deriskPct: compDeriskPct ? Number(compDeriskPct) : undefined,
          onComplete: compOnComplete,
        }
      : undefined
    return {
      asset,
      tf,
      strategy: id,
      mode,
      amount: Number(amount),
      expiryBars: Number(expiryBars),
      startEquity: Number(startEquity),
      spreadPct: Number(spreadPct),
      slippagePct: Number(slippagePct),
      commissionPct: Number(commissionPct),
      params,
      stakePlan,
      direction,
      edgeTrigger,
      timeFilter: timeFilterBody(timeFilter),
      regimeFilter: mode === 'binary' && singleRegime.length ? singleRegime : undefined,
    }
  }

  const job = useResumableJob<{ ok: boolean; result?: BacktestResult; error?: string }>('bt:single', (r) => { if (r.ok && r.result) setResult(r.result); else setError(r.error ?? 'backtest failed') }, setError)
  const run = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await osPost<{ ok: boolean; result?: BacktestResult; error?: string }>('/backtest', buildBody(strategyId), job.opts)
      if (res.ok && res.result) setResult(res.result)
      else setError(res.error ?? 'backtest failed')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  // ---- Run all: every built-in + MSL strategy with the settings above, 3 at a time, into one leaderboard
  const [allRows, setAllRows] = useState<AllRow[]>([])
  const [allBusy, setAllBusy] = useState(false)
  const [allDone, setAllDone] = useState(0)
  const [allTotal, setAllTotal] = useState(0)
  const [allSort, setAllSort] = useState<AllSort>('expectancy')
  const [allMin, setAllMin] = useState('30')
  const [allScope, setAllScope] = useState<'all' | 'builtin' | 'msl'>('all')
  const allCancel = useRef(false)
  const runAll = async () => {
    const ids = strategies.filter((s) => !s.id.startsWith('custom:') && (allScope === 'all' || (allScope === 'msl') === s.id.startsWith('meta:'))).map((s) => s.id)
    if (!ids.length) return
    allCancel.current = false
    setAllBusy(true)
    setAllRows([])
    setAllDone(0)
    setAllTotal(ids.length)
    setError('')
    const queue = [...ids]
    const worker = async () => {
      while (queue.length && !allCancel.current) {
        const id = queue.shift() as string
        const st = strategies.find((s) => s.id === id)
        let row: AllRow
        try {
          const res = await osPost<{ ok: boolean; result?: BacktestResult; error?: string }>('/backtest', buildBody(id))
          row = res.ok && res.result ? { id, name: st?.name ?? id, msl: id.startsWith('meta:'), result: res.result } : { id, name: st?.name ?? id, msl: id.startsWith('meta:'), error: res.error ?? 'backtest failed' }
        } catch (err) {
          row = { id, name: st?.name ?? id, msl: id.startsWith('meta:'), error: (err as Error).message }
        }
        setAllRows((r) => [...r, row])
        setAllDone((n) => n + 1)
      }
    }
    await Promise.all([worker(), worker(), worker()])
    setAllBusy(false)
  }
  const allSorted = useMemo(() => {
    const min = Number(allMin) || 0
    const val = (r: AllRow): number => {
      const mm = r.result?.metrics
      if (!mm) return -Infinity
      switch (allSort) {
        case 'winRate': return mm.winRate
        case 'netPnl': return mm.netPnl
        case 'profitFactor': return mm.profitFactor
        case 'trades': return mm.totalTrades
        case 'drawdown': return -mm.maxDrawdownPct
        case 'winLow': return mm.winRateCiLow ?? 0
        default: return mm.expectancy
      }
    }
    const ok = allRows.filter((r) => r.result)
    const enough = ok.filter((r) => (r.result as BacktestResult).metrics.totalTrades >= min).sort((a, b) => val(b) - val(a))
    const thin = ok.filter((r) => (r.result as BacktestResult).metrics.totalTrades < min).sort((a, b) => val(b) - val(a))
    return { enough, thin, failed: allRows.filter((r) => r.error) }
  }, [allRows, allSort, allMin])

  const equity = useMemo(() => {
    if (!result || result.equityCurve.length < 2) return null
    const pts = result.equityCurve
    const W = 560
    const H = 110
    let lo = Math.min(...pts.map((p) => p.value), result.metrics.startEquity)
    let hi = Math.max(...pts.map((p) => p.value), result.metrics.startEquity)
    const pad = (hi - lo) * 0.08 || 1
    lo -= pad
    hi += pad
    const x = (i: number) => (i / (pts.length - 1)) * W
    const y = (v: number) => H - ((v - lo) / (hi - lo)) * H
    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ')
    const y0 = y(result.metrics.startEquity)
    const positive = result.metrics.netPnl >= 0
    const area = `${d} L${W},${H} L0,${H} Z`
    return { W, H, d, y0, area, positive, start: pts[0].time, end: pts[pts.length - 1].time }
  }, [result])

  const m = result?.metrics

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
        <Field label="Strategy">
          <StrategyPicker strategies={strategies} value={strategyId} onChange={setStrategyId} />
        </Field>
        <Field label="Timeframe">
          <select value={tf} onChange={(e) => setTf(e.target.value as Timeframe)} className={selCls}>
            {TFS.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </Field>
        <Field label="Mode">
          <select value={mode} onChange={(e) => setMode(e.target.value as 'binary' | 'spot')} className={selCls}>
            <option value="binary">binary</option>
            <option value="spot">spot</option>
          </select>
        </Field>
        <Field label="Stake $">
          <Input value={amount} onChange={(e) => setAmount(e.target.value)} disabled={compoundActive} className={`${inCls} w-16 ${compoundActive ? 'opacity-40' : ''}`} />
        </Field>
        <Field label="Expiry bars">
          <Input value={expiryBars} onChange={(e) => setExpiryBars(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Start equity $">
          <Input value={startEquity} onChange={(e) => setStartEquity(e.target.value)} className={`${inCls} w-20`} />
        </Field>
        <Field label="Spread %">
          <Input value={spreadPct} onChange={(e) => setSpreadPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Slippage %">
          <Input value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Commission %">
          <Input value={commissionPct} onChange={(e) => setCommissionPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Compound">
          <label className={`flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2 ${mode !== 'binary' ? 'opacity-40' : ''}`}>
            <input
              type="checkbox"
              checked={compound}
              disabled={mode !== 'binary'}
              onChange={(e) => setCompound(e.target.checked)}
              className="h-3 w-3 accent-cyan-500"
            />
            <span className="font-mono text-[10px] text-[#9aa8bd]">{mode !== 'binary' ? 'binary only' : compound ? 'on' : 'off'}</span>
          </label>
        </Field>
        <Field label="Edge-trigger">
          <label className={`flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2`}>
            <input
              type="checkbox"
              checked={edgeTrigger}
              onChange={(e) => setEdgeTrigger(e.target.checked)}
              className="h-3 w-3 accent-cyan-500"
            />
            <span className="font-mono text-[10px] text-[#9aa8bd]">{edgeTrigger ? 'live-like' : 'every bar'}</span>
          </label>
        </Field>
        <Field label="Direction">
          <DirectionPicker value={direction} onChange={setDirection} />
        </Field>

        {strategy?.params.map((p) => (
          <Field key={p.key} label={p.label}>
            <StrategyParamField
              p={p}
              strategies={strategies}
              strategyId={strategyId}
              value={paramValues[strategyId]?.[p.key] ?? String(p.default)}
              onChange={(v) =>
                setParamValues((pv) => ({
                  ...pv,
                  [strategyId]: { ...(pv[strategyId] ?? {}), [p.key]: v },
                }))
              }
            />
          </Field>
        ))}

        <Button onClick={() => void run()} disabled={busy} className="h-8 bg-cyan-600 px-4 text-[11px] font-semibold text-white hover:bg-cyan-500">
          {busy ? 'Running…' : 'Run Backtest'}
        </Button>
        {(busy || job.resuming) && job.jobId && (
          <Button onClick={() => void job.cancel()} className="h-8 border border-rose-700 bg-transparent px-3 text-[11px] font-semibold text-rose-300 hover:bg-rose-950" title="Stop this run on the server">Cancel</Button>
        )}
        {job.resuming && <span className="font-mono text-[10px] text-amber-300">picked up a run that was started before this page was reloaded…</span>}
        <Button
          onClick={() => (allBusy ? (allCancel.current = true) : void runAll())}
          disabled={busy}
          title="Run every built-in and MSL strategy with the settings in this form and rank them"
          className="h-8 border border-cyan-700 bg-transparent px-4 text-[11px] font-semibold text-cyan-300 hover:bg-cyan-950"
        >
          {allBusy ? `Stop (${allDone}/${allTotal})` : 'Run all'}
        </Button>
        {strategy && !strategy.id.startsWith('msl:') && (
          <StrategyMslButton
            strategyId={strategy.id}
            name={strategy.name}
            params={Object.fromEntries(strategy.params.filter((p) => p.type === 'number').map((p) => [p.key, Number(paramValues[strategy.id]?.[p.key] ?? p.default)]))}
            expiryBars={Math.max(1, Math.round(Number(expiryBars) || 1))}
          />
        )}
        <span className="font-mono text-[10px] text-[#4b5a72]">
          on {asset} · live sim history
        </span>
      </div>

      {mode === 'binary' && <WhenToTradeBar value={timeFilter} onChange={setTimeFilter} />}
      {mode === 'binary' && <RegimeSliceBar value={singleRegime} onChange={setSingleRegime} />}

      {compoundActive && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-cyan-900/50 bg-cyan-950/10 p-3">
          <div className="w-full font-mono text-[9px] uppercase tracking-wider text-cyan-400">
            Compounding ladder - replays the SAME roll math as bot_create's stakePlan against this run&apos;s real win/loss sequence
          </div>
          <Field label="Base $">
            <Input value={compBase} onChange={(e) => setCompBase(e.target.value)} className={`${inCls} w-14`} />
          </Field>
          <Field label="Roll %">
            <Input value={compRollPct} onChange={(e) => setCompRollPct(e.target.value)} className={`${inCls} w-14`} />
          </Field>
          <Field label="Max stake $">
            <Input value={compMaxStake} onChange={(e) => setCompMaxStake(e.target.value)} placeholder="none" className={`${inCls} w-16`} />
          </Field>
          <Field label="Payout cap %">
            <Input value={compPayoutCap} onChange={(e) => setCompPayoutCap(e.target.value)} className={`${inCls} w-14`} />
          </Field>
          <Field label="Periods">
            <Input value={compPeriods} onChange={(e) => setCompPeriods(e.target.value)} placeholder="unlimited" className={`${inCls} w-16`} />
          </Field>
          <Field label="De-risk after">
            <Input value={compDeriskAfter} onChange={(e) => setCompDeriskAfter(e.target.value)} placeholder="off" className={`${inCls} w-14`} />
          </Field>
          <Field label="De-risk %">
            <Input value={compDeriskPct} onChange={(e) => setCompDeriskPct(e.target.value)} placeholder="off" className={`${inCls} w-14`} />
          </Field>
          <Field label="On complete">
            <select value={compOnComplete} onChange={(e) => setCompOnComplete(e.target.value as 'halt' | 'reseed')} className={selCls}>
              <option value="halt">halt</option>
              <option value="reseed">reseed</option>
            </select>
          </Field>
          <Field label="Stop on loss">
            <label className="flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2">
              <input
                type="checkbox"
                checked={compStopOnLoss}
                onChange={(e) => setCompStopOnLoss(e.target.checked)}
                className="h-3 w-3 accent-cyan-500"
              />
              <span className="font-mono text-[10px] text-[#9aa8bd]">{compStopOnLoss ? 'on (reseeds the backtest after a loss)' : 'off (legacy re-seed roll)'}</span>
            </label>
          </Field>
        </div>
      )}

      <ScanPanel
        label="this strategy, one run per cell"
        run={async (t, eb) => {
          const res = await osPost<{ ok: boolean; result?: BacktestResult; error?: string }>('/backtest', { ...buildBody(strategyId), tf: t, expiryBars: eb })
          if (!res.ok || !res.result) throw new Error(res.error ?? 'backtest failed')
          const m = res.result.metrics
          return { trades: m.totalTrades, winRate: m.winRate, winLow: m.winRateCiLow, netPnl: m.netPnl, expectancy: m.expectancy }
        }}
      />
      {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-400">{error}</div>}
      {(allBusy || allRows.length > 0) && (
        <div className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h4 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">Run all - leaderboard</h4>
            <span className="font-mono text-[10px] text-[#4b5a72]">{allDone}/{allTotal} done{allBusy ? ' · running' : ''} · {asset} · {tf} · same settings as above</span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <select value={allScope} onChange={(e) => setAllScope(e.target.value as 'all' | 'builtin' | 'msl')} disabled={allBusy} className="h-6 rounded border border-[#1c2739] bg-[#101828] px-1 font-mono text-[10px] text-[#aab6cc]">
                <option value="all">Built-in + MSL</option>
                <option value="builtin">Built-in only</option>
                <option value="msl">MSL only</option>
              </select>
              <span className="font-mono text-[10px] text-[#4b5a72]">min trades</span>
              <input value={allMin} onChange={(e) => setAllMin(e.target.value)} className="h-6 w-12 rounded border border-[#1c2739] bg-[#101828] px-1 font-mono text-[10px] text-[#aab6cc]" />
              <span className="font-mono text-[10px] text-[#4b5a72]">sort</span>
              <select value={allSort} onChange={(e) => setAllSort(e.target.value as AllSort)} className="h-6 rounded border border-[#1c2739] bg-[#101828] px-1 font-mono text-[10px] text-[#aab6cc]">
                <option value="expectancy">Expectancy / trade</option>
                <option value="winLow">Win % lower bound</option>
                <option value="winRate">Win %</option>
                <option value="netPnl">Net P&amp;L</option>
                <option value="profitFactor">Profit factor</option>
                <option value="drawdown">Lowest drawdown</option>
                <option value="trades">Trades</option>
              </select>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full font-mono text-[10.5px]">
              <thead>
                <tr className="text-left text-[9px] uppercase tracking-wider text-[#4b5a72]">
                  {['#', 'strategy', 'trades', 'win %', '95% CI', 'net', 'exp / trade', 'PF', 'DD %', 'Sharpe'].map((h) => (
                    <th key={h} className="px-2 py-1 font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {allSorted.enough.map((r, i) => {
                  const mm = (r.result as BacktestResult).metrics
                  const beat = (mm.winRateCiLow ?? 0) > BREAKEVEN_85
                  return (
                    <tr key={r.id} onClick={() => { setStrategyId(r.id); setResult(r.result as BacktestResult) }} className="cursor-pointer border-t border-[#1c2739] hover:bg-[#101828]">
                      <td className="px-2 py-1 text-[#4b5a72]">{i + 1}</td>
                      <td className="px-2 py-1 text-[#e6edf7]">{r.name}{r.msl && <span className="ml-1 rounded bg-violet-500/20 px-1 text-[8px] text-violet-300">MSL</span>}</td>
                      <td className="px-2 py-1 text-[#aab6cc]">{mm.totalTrades}</td>
                      <td className={`px-2 py-1 font-bold ${mm.winRate >= BREAKEVEN_85 ? 'text-emerald-400' : 'text-rose-400'}`}>{mm.winRate.toFixed(1)}</td>
                      <td className={`px-2 py-1 ${beat ? 'text-emerald-400' : 'text-[#7c8aa5]'}`} title={beat ? 'lower bound clears break-even' : 'lower bound does not clear break-even: not proven'}>{(mm.winRateCiLow ?? 0).toFixed(0)}-{(mm.winRateCiHigh ?? 0).toFixed(0)}</td>
                      <td className={`px-2 py-1 ${mm.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{fmtMoney(mm.netPnl)}</td>
                      <td className={`px-2 py-1 ${mm.expectancy >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{fmtMoney(mm.expectancy)}</td>
                      <td className="px-2 py-1 text-[#aab6cc]">{mm.profitFactor.toFixed(2)}</td>
                      <td className="px-2 py-1 text-amber-400">{mm.maxDrawdownPct.toFixed(1)}</td>
                      <td className="px-2 py-1 text-[#aab6cc]">{mm.sharpe.toFixed(2)}</td>
                    </tr>
                  )
                })}
                {allSorted.thin.map((r) => {
                  const mm = (r.result as BacktestResult).metrics
                  return (
                    <tr key={r.id} onClick={() => { setStrategyId(r.id); setResult(r.result as BacktestResult) }} className="cursor-pointer border-t border-[#1c2739] opacity-60 hover:bg-[#101828]">
                      <td className="px-2 py-1 text-[#4b5a72]">-</td>
                      <td className="px-2 py-1 text-[#aab6cc]">{r.name}{r.msl && <span className="ml-1 rounded bg-violet-500/20 px-1 text-[8px] text-violet-300">MSL</span>}</td>
                      <td className="px-2 py-1 text-amber-400" title="under the minimum trade count: noise">{mm.totalTrades}</td>
                      <td className="px-2 py-1 text-[#7c8aa5]" colSpan={7}>too few trades to judge (win {mm.winRate.toFixed(0)}%, net {fmtMoney(mm.netPnl)})</td>
                    </tr>
                  )
                })}
                {allSorted.failed.map((r) => (
                  <tr key={r.id} className="border-t border-[#1c2739]">
                    <td className="px-2 py-1 text-[#4b5a72]">x</td>
                    <td className="px-2 py-1 text-[#aab6cc]">{r.name}</td>
                    <td className="px-2 py-1 text-rose-400" colSpan={8}>{(r.error ?? '').slice(0, 140)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-2 font-mono text-[9px] text-[#4b5a72]">
            Win % is green above break-even at 85% payout ({BREAKEVEN_85.toFixed(1)}%). Only a green 95% CI means the lower bound clears it. Ranking {allRows.filter((r) => r.result).length} strategies on one asset and one window and keeping the best is itself a selection: the top row is optimistic, so confirm it with Walk-Forward and on other assets before trusting it. Click a row to open its full result.
          </div>
        </div>
      )}

      {m && equity && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1fr_320px]">
          <div className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
            <div className="mb-1 flex items-center justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">Equity Curve</h4>
              <span className={`font-mono text-[12px] font-bold ${equity.positive ? 'text-emerald-400' : 'text-rose-400'}`}>
                {fmtMoney(m.netPnl)} ({fmtPct((m.netPnl / m.startEquity) * 100)})
              </span>
            </div>
            <svg viewBox={`0 0 ${equity.W} ${equity.H}`} className="h-[110px] w-full">
              <line x1="0" x2={equity.W} y1={equity.y0} y2={equity.y0} stroke="#2a3a52" strokeDasharray="4 4" strokeWidth="0.8" />
              <path d={equity.area} fill={equity.positive ? 'rgba(16,185,129,0.12)' : 'rgba(244,63,94,0.12)'} />
              <path d={equity.d} fill="none" stroke={equity.positive ? '#10b981' : '#f43f5e'} strokeWidth="1.5" />
            </svg>
            <div className="mt-1 flex justify-between font-mono text-[9px] text-[#4b5a72]">
              <span>{new Date(equity.start * 1000).toLocaleTimeString('en-US', { hour12: false })}</span>
              <span>
                {result?.candlesTested} candles tested · {m.totalTrades} trades
                {result?.compoundCycles !== undefined && (
                  <span className="text-cyan-400"> · {result.compoundCycles} compound cycle{result.compoundCycles === 1 ? '' : 's'} reseeded</span>
                )}
              </span>
              <span>{new Date(equity.end * 1000).toLocaleTimeString('en-US', { hour12: false })}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {(
              [
                [
                  'Win rate',
                  `${m.winRate.toFixed(1)}%`,
                  m.winRate >= 50 ? 'text-emerald-400' : 'text-rose-400',
                  // Backend fields added alongside iqos-web/iqos-kernel are two
                  // separately-rebuilt services - a response from a
                  // not-yet-rebuilt kernel omits these, so default rather than
                  // crash on undefined.
                  `95% CI ${(m.winRateCiLow ?? 0).toFixed(0)}–${(m.winRateCiHigh ?? 0).toFixed(0)}%${m.lowSample ? ' · low sample' : ''}`,
                ],
                ['Profit factor', m.profitFactor.toFixed(2), m.profitFactor >= 1 ? 'text-emerald-400' : 'text-rose-400'],
                ['Max drawdown', `${m.maxDrawdownPct.toFixed(1)}%`, 'text-amber-400'],
                ['Sharpe', m.sharpe.toFixed(2), 'text-[#aab6cc]'],
                ['Expectancy / trade', fmtMoney(m.expectancy), m.expectancy >= 0 ? 'text-emerald-400' : 'text-rose-400'],
                ['Final equity', fmtMoney(m.finalEquity), 'text-cyan-300'],
              ] as [string, string, string, string?][]
            ).map(([label, value, cls, sub]) => (
              <div key={label} className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-2.5">
                <div className="text-[9px] uppercase tracking-wider text-[#4b5a72]">{label}</div>
                <div className={`font-mono text-[15px] font-bold ${cls}`}>{value}</div>
                {sub && (
                  <div className={`mt-0.5 font-mono text-[9px] ${m.lowSample ? 'text-amber-400' : 'text-[#4b5a72]'}`}>{sub}</div>
                )}
              </div>
            ))}
          </div>

          {m.byDirection && (
            <div className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-3 lg:col-span-2">
              <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">
                Call vs Put - which side this strategy is actually trustworthy on
              </h4>
              <div className="grid grid-cols-2 gap-2">
                {([
                  ['CALL', m.byDirection.call, 'text-emerald-400'],
                  ['PUT', m.byDirection.put, 'text-rose-400'],
                ] as const).map(([label, d, labelCls]) => (
                  <div key={label} className="rounded border border-[#1c2739] bg-[#101828] p-2">
                    <div className={`font-mono text-[10px] font-bold uppercase tracking-wider ${labelCls}`}>{label}</div>
                    {d.trades === 0 ? (
                      <div className="mt-1 font-mono text-[11px] text-[#4b5a72]">never fired this way over the tested window</div>
                    ) : (
                      <>
                        <div className={`mt-1 font-mono text-[16px] font-bold ${d.winRate >= 50 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {d.winRate.toFixed(1)}%
                        </div>
                        <div className="font-mono text-[9px] text-[#4b5a72]">
                          {d.trades} trade{d.trades === 1 ? '' : 's'} ({d.wins}W/{d.losses}L) · {fmtMoney(d.netPnl)} net · {fmtMoney(d.expectancy)}/trade
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {result?.regimeFilter && (
            <div className="rounded-lg border border-cyan-900/50 bg-cyan-950/10 px-3 py-2 font-mono text-[10px] text-cyan-300 lg:col-span-2">
              Regime filter on ({result.regimeFilter.wants.join(' + ')}): {result.regimeFilter.skipped} signal{result.regimeFilter.skipped === 1 ? '' : 's'} outside {result.regimeFilter.wants.length === 1 ? 'that regime' : 'those regimes'} skipped.
            </div>
          )}
          {result?.timeFilter && (
            <div className="rounded-lg border border-cyan-900/50 bg-cyan-950/10 px-3 py-2 font-mono text-[10px] text-cyan-300 lg:col-span-2">
              Time filter on: {result.timeFilter.skipped} signal{result.timeFilter.skipped === 1 ? '' : 's'} outside the window skipped, {m.totalTrades} taken
              {result.timeFilter.days?.length ? ` · days ${result.timeFilter.days.map((d) => DOW_LABELS[d]).join('/')}` : ''}
              {result.timeFilter.sessions?.length ? ` · ${result.timeFilter.sessions.join(' + ')}` : ''}
              {result.timeFilter.hourFrom !== undefined ? ` · ${String(result.timeFilter.hourFrom).padStart(2, '0')}:00-${String(result.timeFilter.hourTo).padStart(2, '0')}:59` : ''}
              . Run with &quot;All times&quot; to see every hour.
            </div>
          )}
          {result?.timeStats && m.totalTrades > 0 && (
            <TimeSplitBlock
              stats={result.timeStats}
              onPickSession={(k) => setTimeFilter((f) => ({ ...f, sessions: f.sessions.includes(k) ? f.sessions.filter((x) => x !== k) : [...f.sessions, k] }))}
              onPickDay={(k) => setTimeFilter((f) => ({ ...f, days: f.days.includes(Number(k)) ? f.days.filter((x) => x !== Number(k)) : [...f.days, Number(k)] }))}
              onPickHour={(k) => setTimeFilter((f) => ({ ...f, hourFrom: k, hourTo: k }))}
            />
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- optimizer

type SweepState = Record<string, { from: string; to: string; step: string; on: boolean }>

function OptimizerTab({ asset, strategies }: { asset: string; strategies: StrategyInfo[] }) {
  const [strategyId, setStrategyId] = useState('rsi-reversion')
  const [tf, setTf] = useState<Timeframe>('1m')
  const [objective, setObjective] = useState<'netPnl' | 'sharpe' | 'profitFactor' | 'winRate' | 'expectancy'>('netPnl')
  const [minTrades, setMinTrades] = useState('8')
  const [maxCombos, setMaxCombos] = useState('240')
  const [amount, setAmount] = useState('10')
  const [expiryBars, setExpiryBars] = useState('1')
  const [startEquity, setStartEquity] = useState('1000')
  const [spreadPct, setSpreadPct] = useState('0')
  const [slippagePct, setSlippagePct] = useState('0')
  const [commissionPct, setCommissionPct] = useState('0')
  const planTime = usePlanTime()
  const [edgeTrigger, setEdgeTrigger] = useState(false)
  const [sweepState, setSweepState] = useState<SweepState>({})
  const [fixedParams, setFixedParams] = useState<Record<string, string>>({})
  const [result, setResult] = useState<GridSearchResult | null>(null)
  const [selected, setSelected] = useState<OptRow | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [promote, setPromote] = useState(false)
  const [rankBy, setRankBy] = useState<'blended' | 'call' | 'put'>('blended')
  const [direction, setDirection] = useState<'both' | 'call' | 'put'>('both')

  const strategy = strategies.find((s) => s.id === strategyId)
  const { sweep, count, missing } = useMemo(() => buildSweep(strategy, sweepState), [strategy, sweepState])
  // Params that can't be swept (type 'select', e.g. ensemble-vote's
  // `members`) still need a way to be pinned to something other than their
  // registered default - see fixedParams below, sent as the kernel's
  // "params" (merged under every combo).
  const selectParams = useMemo(() => strategy?.params.filter((p) => p.type === 'select') ?? [], [strategy])

  // The server ranks combos by the blended objective - re-sorting here by a
  // single side's win rate (byDirection is already on every row, no re-run
  // needed) answers "which combo is actually best for CALLs" / "for PUTs"
  // rather than just showing the split on whichever row happens to be
  // selected. Combos that never fired that side sink to the bottom.
  const rankedRows = useMemo(() => {
    const rows = result?.ranked ?? []
    if (rankBy === 'blended' || !rows.length) return rows
    return [...rows].sort((a, b) => {
      const da = a.metrics.byDirection?.[rankBy]
      const db = b.metrics.byDirection?.[rankBy]
      if (!da || !db) return 0
      if (da.trades === 0 && db.trades === 0) return 0
      if (da.trades === 0) return 1
      if (db.trades === 0) return -1
      return db.winRate - da.winRate || db.netPnl - da.netPnl
    })
  }, [result, rankBy])

  // request body at an optional timeframe / expiry override - the timeframe x expiry scan reuses the tab's own settings
  const bodyFor = (tfo?: Timeframe, ebo?: number) => {
    const params = Object.fromEntries(selectParams.map((p) => [p.key, fixedParams[p.key] ?? String(p.default)]))
    return {
      asset,
      tf: tfo ?? tf,
      strategy: strategyId,
      sweep,
      params,
      objective,
      minTrades: Number(minTrades),
      maxCombos: Number(maxCombos),
      amount: Number(amount),
      expiryBars: ebo ?? Number(expiryBars),
      startEquity: Number(startEquity),
      spreadPct: Number(spreadPct),
      slippagePct: Number(slippagePct),
      commissionPct: Number(commissionPct),
      direction,
      edgeTrigger,
      ...planTime.extra,
    }
  }

  const job = useResumableJob<{ ok: boolean; result?: GridSearchResult; error?: string }>('bt:optimize', (r) => { if (r.ok && r.result) { setResult(r.result); setSelected(r.result.best) } else setError(r.error ?? 'optimize failed') }, setError)
  const run = async () => {
    // A custom AI Lab strategy has no StrategyParam[] to sweep (it's one
    // fixed spec, no params grid) - only require a non-empty sweep for a
    // builtin strategy that actually has params to check.
    if (!Object.keys(sweep).length && strategy && strategy.params.length > 0) {
      setError('check at least one parameter to sweep')
      return
    }
    setBusy(true)
    setError('')
    try {
      const params = Object.fromEntries(selectParams.map((p) => [p.key, fixedParams[p.key] ?? String(p.default)]))
      const res = await osPost<{ ok: boolean; result?: GridSearchResult; error?: string }>('/optimize', {
        asset,
        tf,
        strategy: strategyId,
        sweep,
        params,
        objective,
        minTrades: Number(minTrades),
        maxCombos: Number(maxCombos),
        amount: Number(amount),
        expiryBars: Number(expiryBars),
        startEquity: Number(startEquity),
        spreadPct: Number(spreadPct),
        slippagePct: Number(slippagePct),
        commissionPct: Number(commissionPct),
        direction,
        edgeTrigger,
        ...planTime.extra,
      }, job.opts)
      if (res.ok && res.result) {
        setResult(res.result)
        setSelected(res.result.best)
      } else setError(res.error ?? 'optimize failed')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
        <Field label="Strategy">
          <StrategyPicker
            strategies={strategies}
            value={strategyId}
            onChange={(id) => { setStrategyId(id); setSweepState({}); setFixedParams({}); setResult(null); setSelected(null) }}
          />
        </Field>
        <Field label="Timeframe">
          <select value={tf} onChange={(e) => setTf(e.target.value as Timeframe)} className={selCls}>
            {TFS.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </Field>
        <Field label="Objective">
          <select value={objective} onChange={(e) => setObjective(e.target.value as typeof objective)} className={selCls}>
            <option value="netPnl">net P&L</option>
            <option value="sharpe">Sharpe</option>
            <option value="profitFactor">profit factor</option>
            <option value="winRate">win rate</option>
            <option value="expectancy">expectancy</option>
          </select>
        </Field>
        <Field label="Min trades">
          <Input value={minTrades} onChange={(e) => setMinTrades(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Max combos">
          <Input value={maxCombos} onChange={(e) => setMaxCombos(e.target.value)} className={`${inCls} w-16`} />
        </Field>
        <Field label="Stake $">
          <Input value={amount} onChange={(e) => setAmount(e.target.value)} className={`${inCls} w-16`} />
        </Field>
        <Field label="Expiry bars">
          <Input value={expiryBars} onChange={(e) => setExpiryBars(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Start equity $">
          <Input value={startEquity} onChange={(e) => setStartEquity(e.target.value)} className={`${inCls} w-20`} />
        </Field>
        <Field label="Spread %">
          <Input value={spreadPct} onChange={(e) => setSpreadPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Slippage %">
          <Input value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Commission %">
          <Input value={commissionPct} onChange={(e) => setCommissionPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Edge-trigger">
          <label className={`flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2`}>
            <input
              type="checkbox"
              checked={edgeTrigger}
              onChange={(e) => setEdgeTrigger(e.target.checked)}
              className="h-3 w-3 accent-cyan-500"
            />
            <span className="font-mono text-[10px] text-[#9aa8bd]">{edgeTrigger ? 'live-like' : 'every bar'}</span>
          </label>
        </Field>
        <Field label="Direction">
          <DirectionPicker value={direction} onChange={setDirection} />
        </Field>
        <Button onClick={() => void run()} disabled={busy} className="h-8 bg-cyan-600 px-4 text-[11px] font-semibold text-white hover:bg-cyan-500">
          {busy ? 'Searching…' : 'Run Optimizer'}
        </Button>
        {(busy || job.resuming) && job.jobId && (
          <Button onClick={() => void job.cancel()} className="h-8 border border-rose-700 bg-transparent px-3 text-[11px] font-semibold text-rose-300 hover:bg-rose-950" title="Stop this run on the server">Cancel</Button>
        )}
        {job.resuming && <span className="font-mono text-[10px] text-amber-300">picked up a run that was started before this page was reloaded…</span>}
        <span className="font-mono text-[10px] text-[#4b5a72]">
          {missing.length ? <span className="text-amber-400">bad sweep: {missing.join(', ')}</span> : `${count} combos on ${asset} ${tf}`}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[300px_1fr]">
        <SweepGridEditor strategy={strategy} value={sweepState} onChange={setSweepState} />
        <FixedParamsEditor strategy={strategy} strategies={strategies} value={fixedParams} onChange={setFixedParams} />

        <div className="space-y-3">
          <ScanPanel
            label="best combo per cell (in-sample)"
            run={async (t, eb) => {
              const res = await osPost<{ ok: boolean; result?: GridSearchResult; error?: string }>('/optimize', bodyFor(t, eb))
              if (!res.ok || !res.result) throw new Error(res.error ?? 'run failed')
              const result = res.result
          const m = result.ranked[0]?.metrics
      if (!m) return { trades: 0, winRate: 0 }
      return { trades: m.totalTrades, winRate: m.winRate, winLow: m.winRateCiLow, netPnl: m.netPnl, expectancy: m.expectancy, note: Object.entries(result.ranked[0].params).map(([k, v]) => `${k}=${typeof v === 'number' ? +v.toFixed(3) : v}`).join(' ') }
            }}
          />
          {planTime.ui}
          {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-400">{error}</div>}

          {result && (
            <>
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] px-3 py-2 font-mono text-[10px] text-[#7c8aa5]">
                <span className="text-cyan-300">{result.evaluated}</span> evaluated ·
                <span className="text-amber-400">{result.skipped}</span> below trade guard ·
                <span>{result.totalCombos} grid</span> ·
                <span>{result.elapsedMs} ms</span>
                {result.best && (
                  <span className="ml-auto flex items-center gap-2">
                    best: <ParamChips params={result.best.params} />{' '}
                    <span className={netCls(result.best.metrics.netPnl)}>{fmtMoney(result.best.metrics.netPnl)}</span>
                  </span>
                )}
              </div>

              {result.heatmap && <Heatmap hm={result.heatmap} objective={result.objective} />}

              {selected?.metrics.byDirection && <DirSplitBlock byDirection={selected.metrics.byDirection} />}

              <div className="flex items-center gap-2 font-mono text-[10px] text-[#7c8aa5]">
                <span className="uppercase tracking-wider text-[#4b5a72]">rank by:</span>
                {(['blended', 'call', 'put'] as const).map((k) => (
                  <button
                    key={k}
                    onClick={() => setRankBy(k)}
                    className={`rounded px-2 py-1 transition-colors ${
                      rankBy === k ? 'bg-cyan-600/20 text-cyan-300 shadow-[inset_0_0_0_1px_rgba(6,182,212,0.4)]' : 'bg-[#101828] hover:text-[#dbe4f0]'
                    }`}
                  >
                    {k === 'blended' ? 'blended (objective)' : `${k} win rate`}
                  </button>
                ))}
                {rankBy !== 'blended' && <span className="text-[#4b5a72]">— best {rankBy} combo sorts to the top; never-fired-that-way combos sink</span>}
              </div>

              <div className="overflow-hidden rounded-lg border border-[#1c2739]">
                <table className="w-full font-mono text-[10px]">
                  <thead>
                    <tr className="bg-[#101828] text-left text-[#4b5a72]">
                      {['#', 'params', 'net', 'win%', 'C/P', 'PF', 'trades', 'DD%', 'Sharpe', ''].map((h) => (
                        <th key={h} className="px-2 py-1.5 font-medium uppercase tracking-wider">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rankedRows.map((r) => (
                      <tr
                        key={r.rank}
                        onClick={() => setSelected(r)}
                        className={`cursor-pointer border-t border-[#1c2739]/60 transition-colors ${
                          selected?.rank === r.rank ? 'bg-cyan-600/10' : 'hover:bg-[#101828]/60'
                        }`}
                      >
                        <td className="px-2 py-1.5 text-[#4b5a72]">{r.rank}</td>
                        <td className="max-w-[280px] px-2 py-1.5"><ParamChips params={r.params} /></td>
                        <td className={`px-2 py-1.5 font-bold ${netCls(r.metrics.netPnl)}`}>{fmtMoney(r.metrics.netPnl)}</td>
                        <td
                          className={`px-2 py-1.5 ${r.metrics.winRate >= 50 ? 'text-emerald-400' : 'text-rose-400'}`}
                          title={`95% CI ${(r.metrics.winRateCiLow ?? 0).toFixed(0)}–${(r.metrics.winRateCiHigh ?? 0).toFixed(0)}%`}
                        >
                          {r.metrics.winRate.toFixed(0)}%
                        </td>
                        <td className="px-2 py-1.5">
                          {r.metrics.byDirection ? <DirSplitCell byDirection={r.metrics.byDirection} /> : '—'}
                        </td>
                        <td className="px-2 py-1.5 text-[#aab6cc]">{r.metrics.profitFactor.toFixed(2)}</td>
                        <td className="px-2 py-1.5 text-[#aab6cc]">
                          {r.metrics.totalTrades}
                          {r.metrics.lowSample && (
                            <span className="ml-1 text-amber-400" title="fewer than 30 trades - low statistical confidence">⚠</span>
                          )}
                        </td>
                        <td className="px-2 py-1.5 text-amber-400/80">{r.metrics.maxDrawdownPct.toFixed(1)}</td>
                        <td className="px-2 py-1.5 text-[#aab6cc]">{r.metrics.sharpe.toFixed(2)}</td>
                        <td className="px-2 py-1.5" title={r.verified ? 're-verified with the full settlement engine' : 'fast-mode estimate'}>
                          {r.verified ? <span className="text-emerald-400" title="verified">✓</span> : <span className="text-[#4b5a72]">~</span>}
                        </td>
                      </tr>
                    ))}
                    {!result.ranked.length && (
                      <tr><td colSpan={10} className="px-3 py-4 text-center text-[#4b5a72]">no combo cleared the min-trades guard — widen the sweep or lower the guard</td></tr>
                    )}
                  </tbody>
                </table>
              </div>

              <PromoteBar
                disabled={!selected}
                label={selected ? `Promote rank #${selected.rank} to Autopilot bot` : 'select a ranked row to promote'}
                onClick={() => setPromote(true)}
              />
            </>
          )}
        </div>
      </div>

      {promote && selected && strategy && (
        <PromoteBotDialog
          asset={asset}
          tf={tf}
          strategy={strategies.find((s) => s.id === result?.strategy) ?? strategy}
          params={selected.params}
          stake={amount}
          expiryBars={expiryBars}
          onClose={() => setPromote(false)}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------- walk-forward

function WalkForwardTab({ asset, strategies }: { asset: string; strategies: StrategyInfo[] }) {
  const [strategyId, setStrategyId] = useState('rsi-reversion')
  const [tf, setTf] = useState<Timeframe>('1m')
  const [folds, setFolds] = useState('3')
  const [isRatio, setIsRatio] = useState('0.7')
  const [objective, setObjective] = useState<'netPnl' | 'sharpe' | 'profitFactor' | 'winRate' | 'expectancy'>('netPnl')
  const [minTrades, setMinTrades] = useState('6')
  const [amount, setAmount] = useState('10')
  const [expiryBars, setExpiryBars] = useState('1')
  const [spreadPct, setSpreadPct] = useState('0')
  const [slippagePct, setSlippagePct] = useState('0')
  const [commissionPct, setCommissionPct] = useState('0')
  const planTime = usePlanTime()
  const [edgeTrigger, setEdgeTrigger] = useState(false)
  const [sweepState, setSweepState] = useState<SweepState>({})
  const [fixedParams, setFixedParams] = useState<Record<string, string>>({})
  const [result, setResult] = useState<WalkForwardResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [promote, setPromote] = useState(false)
  const [direction, setDirection] = useState<'both' | 'call' | 'put'>('both')

  const strategy = strategies.find((s) => s.id === strategyId)
  const { sweep, count, missing } = useMemo(() => buildSweep(strategy, sweepState), [strategy, sweepState])
  const selectParams = useMemo(() => strategy?.params.filter((p) => p.type === 'select') ?? [], [strategy])

  // request body at an optional timeframe / expiry override - the timeframe x expiry scan reuses the tab's own settings
  const bodyFor = (tfo?: Timeframe, ebo?: number) => {
    const params = Object.fromEntries(selectParams.map((p) => [p.key, fixedParams[p.key] ?? String(p.default)]))
    return {
      asset,
      tf: tfo ?? tf,
      strategy: strategyId,
      sweep,
      params,
      objective,
      minTrades: Number(minTrades),
      folds: Number(folds),
      isRatio: Number(isRatio),
      amount: Number(amount),
      expiryBars: ebo ?? Number(expiryBars),
      spreadPct: Number(spreadPct),
      slippagePct: Number(slippagePct),
      commissionPct: Number(commissionPct),
      direction,
      edgeTrigger,
      ...planTime.extra,
    }
  }

  const job = useResumableJob<{ ok: boolean; result?: WalkForwardResult; error?: string }>('bt:walkforward', (r) => { if (r.ok && r.result) setResult(r.result); else setError(r.error ?? 'walk-forward failed') }, setError)
  const run = async () => {
    setBusy(true)
    setError('')
    try {
      const params = Object.fromEntries(selectParams.map((p) => [p.key, fixedParams[p.key] ?? String(p.default)]))
      const res = await osPost<{ ok: boolean; result?: WalkForwardResult; error?: string }>('/walkforward', {
        asset,
        tf,
        strategy: strategyId,
        sweep,
        params,
        objective,
        minTrades: Number(minTrades),
        folds: Number(folds),
        isRatio: Number(isRatio),
        amount: Number(amount),
        expiryBars: Number(expiryBars),
        spreadPct: Number(spreadPct),
        slippagePct: Number(slippagePct),
        commissionPct: Number(commissionPct),
        direction,
        edgeTrigger,
        ...planTime.extra,
      }, job.opts)
      if (res.ok && res.result) setResult(res.result)
      else setError(res.error ?? 'walk-forward failed')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const oos = result?.oos

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
        <Field label="Strategy">
          <StrategyPicker
            strategies={strategies}
            value={strategyId}
            onChange={(id) => { setStrategyId(id); setSweepState({}); setFixedParams({}); setResult(null) }}
          />
        </Field>
        <Field label="Timeframe">
          <select value={tf} onChange={(e) => setTf(e.target.value as Timeframe)} className={selCls}>
            {TFS.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </Field>
        <Field label="Folds">
          <select value={folds} onChange={(e) => setFolds(e.target.value)} className={selCls}>
            {['2', '3', '4'].map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        </Field>
        <Field label="IS share">
          <Input value={isRatio} onChange={(e) => setIsRatio(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Objective">
          <select value={objective} onChange={(e) => setObjective(e.target.value as typeof objective)} className={selCls}>
            <option value="netPnl">net P&L</option>
            <option value="sharpe">Sharpe</option>
            <option value="winRate">win rate</option>
          </select>
        </Field>
        <Field label="Min trades/fold">
          <Input value={minTrades} onChange={(e) => setMinTrades(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Stake $">
          <Input value={amount} onChange={(e) => setAmount(e.target.value)} className={`${inCls} w-16`} />
        </Field>
        <Field label="Expiry bars">
          <Input value={expiryBars} onChange={(e) => setExpiryBars(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Spread %">
          <Input value={spreadPct} onChange={(e) => setSpreadPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Slippage %">
          <Input value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Commission %">
          <Input value={commissionPct} onChange={(e) => setCommissionPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Edge-trigger">
          <label className={`flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2`}>
            <input
              type="checkbox"
              checked={edgeTrigger}
              onChange={(e) => setEdgeTrigger(e.target.checked)}
              className="h-3 w-3 accent-cyan-500"
            />
            <span className="font-mono text-[10px] text-[#9aa8bd]">{edgeTrigger ? 'live-like' : 'every bar'}</span>
          </label>
        </Field>
        <Field label="Direction">
          <DirectionPicker value={direction} onChange={setDirection} />
        </Field>
        <Button onClick={() => void run()} disabled={busy} className="h-8 bg-cyan-600 px-4 text-[11px] font-semibold text-white hover:bg-cyan-500">
          {busy ? 'Validating…' : 'Run Walk-Forward'}
        </Button>
        {(busy || job.resuming) && job.jobId && (
          <Button onClick={() => void job.cancel()} className="h-8 border border-rose-700 bg-transparent px-3 text-[11px] font-semibold text-rose-300 hover:bg-rose-950" title="Stop this run on the server">Cancel</Button>
        )}
        {job.resuming && <span className="font-mono text-[10px] text-amber-300">picked up a run that was started before this page was reloaded…</span>}
        <span className="font-mono text-[10px] text-[#4b5a72]">
          {missing.length ? <span className="text-amber-400">bad sweep: {missing.join(', ')}</span> : `${folds} folds × ${count} combos · optimize in-sample, settle out-of-sample`}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[300px_1fr]">
        <SweepGridEditor strategy={strategy} value={sweepState} onChange={setSweepState} />
        <FixedParamsEditor strategy={strategy} strategies={strategies} value={fixedParams} onChange={setFixedParams} />

        <div className="space-y-3">
          <ScanPanel
            label="out-of-sample result per cell"
            run={async (t, eb) => {
              const res = await osPost<{ ok: boolean; result?: WalkForwardResult; error?: string }>('/walkforward', bodyFor(t, eb))
              if (!res.ok || !res.result) throw new Error(res.error ?? 'run failed')
              const result = res.result
          const m = result.oos
      return { trades: m.totalTrades, winRate: m.winRate, winLow: m.winRateCiLow, netPnl: m.netPnl, expectancy: m.expectancy, note: `${result.foldsProfitable}/${result.folds.length} folds profitable` }
            }}
          />
          {planTime.ui}
          {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-400">{error}</div>}

          {result && oos && (
            <>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            {(
              [
                ['OOS net P&L', fmtMoney(result.oosNet), netCls(result.oosNet)],
                [
                  'OOS win rate',
                  `${oos.winRate.toFixed(1)}%`,
                  oos.winRate >= 50 ? 'text-emerald-400' : 'text-rose-400',
                  `95% CI ${(oos.winRateCiLow ?? 0).toFixed(0)}–${(oos.winRateCiHigh ?? 0).toFixed(0)}%${oos.lowSample ? ' · low sample' : ''}`,
                ],
                ['Consistency', `${result.foldsProfitable}/${result.folds.length} folds`, result.foldsProfitable >= result.folds.length / 2 ? 'text-emerald-400' : 'text-amber-400'],
                ['OOS efficiency', `${result.efficiencyPct.toFixed(0)}%`, result.efficiencyPct > 0 ? 'text-emerald-400' : 'text-rose-400'],
                ['OOS trades', String(oos.totalTrades), 'text-[#aab6cc]'],
              ] as [string, string, string, string?][]
            ).map(([label, value, cls, sub]) => (
              <div key={label} className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-2.5">
                <div className="text-[9px] uppercase tracking-wider text-[#4b5a72]">{label}</div>
                <div className={`font-mono text-[15px] font-bold ${cls}`}>{value}</div>
                {sub && <div className={`mt-0.5 font-mono text-[9px] ${oos.lowSample ? 'text-amber-400' : 'text-[#4b5a72]'}`}>{sub}</div>}
              </div>
            ))}
          </div>

          {oos.byDirection && <DirSplitBlock byDirection={oos.byDirection} />}

          <div className="overflow-hidden rounded-lg border border-[#1c2739]">
            <table className="w-full font-mono text-[10px]">
              <thead>
                <tr className="bg-[#101828] text-left text-[#4b5a72]">
                  {['fold', 'IS bars', 'best IS params', 'IS net', 'OOS bars', 'OOS net', 'OOS win%', 'OOS C/P', 'OOS PF', 'OOS trades'].map((h) => (
                    <th key={h} className="px-2 py-1.5 font-medium uppercase tracking-wider">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.folds.map((f) => (
                  <tr key={f.fold} className="border-t border-[#1c2739]/60 hover:bg-[#101828]/60">
                    <td className="px-2 py-1.5 text-[#4b5a72]">{f.fold}</td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">{f.isBars}</td>
                    <td className="max-w-[240px] px-2 py-1.5"><ParamChips params={f.bestParams} /></td>
                    <td className={`px-2 py-1.5 ${netCls(f.is.netPnl)}`}>{fmtMoney(f.is.netPnl)}</td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">{f.oosBars}</td>
                    <td className={`px-2 py-1.5 font-bold ${netCls(f.oos.netPnl)}`}>{fmtMoney(f.oos.netPnl)}</td>
                    <td
                      className={`px-2 py-1.5 ${f.oos.winRate >= 50 ? 'text-emerald-400' : 'text-rose-400'}`}
                      title={`95% CI ${(f.oos.winRateCiLow ?? 0).toFixed(0)}–${(f.oos.winRateCiHigh ?? 0).toFixed(0)}%`}
                    >
                      {f.oos.winRate.toFixed(0)}%
                    </td>
                    <td className="px-2 py-1.5">
                      {f.oos.byDirection ? <DirSplitCell byDirection={f.oos.byDirection} /> : '—'}
                    </td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">{f.oos.profitFactor.toFixed(2)}</td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">
                      {f.oos.totalTrades}
                      {f.oos.lowSample && (
                        <span className="ml-1 text-amber-400" title="fewer than 30 trades - low statistical confidence">⚠</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[#1c2739] bg-[#0b111c] px-3 py-2">
            <span className="font-mono text-[10px] text-[#7c8aa5]">robust params (best OOS fold):</span>
            <ParamChips params={result.bestParams} />
            <span className="ml-auto font-mono text-[9px] text-[#4b5a72]">OOS settled by the real binary engine · {result.elapsedMs} ms</span>
            <PromoteBar
              disabled={result.foldsProfitable === 0}
              label="Promote robust params to Autopilot bot"
              onClick={() => setPromote(true)}
            />
          </div>
            </>
          )}
        </div>
      </div>

      {promote && result && strategy && (
        <PromoteBotDialog
          asset={asset}
          tf={tf}
          strategy={strategy}
          params={result.bestParams}
          stake={amount}
          expiryBars={expiryBars}
          onClose={() => setPromote(false)}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------- asset sweep

const SWEEP_CATS: { id: string; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'forex', label: 'Forex' },
  { id: 'otc', label: 'OTC' },
  { id: 'crypto', label: 'Crypto' },
  { id: 'commodity', label: 'Commodities' },
  { id: 'stock', label: 'Stocks' },
  { id: 'index', label: 'Indices' },
]

function SweepTab({
  strategies,
  onSelectSetup,
}: {
  asset: string
  strategies: StrategyInfo[]
  onSelectSetup: (asset: string, tf: Timeframe) => void
}) {
  const [strategyId, setStrategyId] = useState('confluence-core')
  const [tf, setTf] = useState<Timeframe>('1m')
  const [category, setCategory] = useState('all')
  const [openOnly, setOpenOnly] = useState(true)
  const [maxAssets, setMaxAssets] = useState('40')
  const [objective, setObjective] = useState<'netPnl' | 'sharpe' | 'profitFactor' | 'winRate' | 'expectancy'>('netPnl')
  const [minTrades, setMinTrades] = useState('20')
  const [amount, setAmount] = useState('10')
  const [expiryBars, setExpiryBars] = useState('1')
  const [spreadPct, setSpreadPct] = useState('0')
  const [slippagePct, setSlippagePct] = useState('0')
  const [commissionPct, setCommissionPct] = useState('0')
  const planTime = usePlanTime()
  const [edgeTrigger, setEdgeTrigger] = useState(false)
  const [sharedWindow, setSharedWindow] = useState(true)
  const [paramValues, setParamValues] = useState<Record<string, Record<string, string>>>({})
  const [result, setResult] = useState<SweepResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [rankBy, setRankBy] = useState<'blended' | 'call' | 'put'>('blended')
  const [direction, setDirection] = useState<'both' | 'call' | 'put'>('both')

  const strategy = strategies.find((s) => s.id === strategyId)

  // Same idea as the Optimizer's rank-by toggle: which ASSET is actually
  // best to trade this strategy's calls on vs. its puts, not just the
  // blended objective the server ranked by.
  const rankedRows = useMemo(() => {
    const rows = result?.rows ?? []
    if (rankBy === 'blended' || !rows.length) return rows
    return [...rows].sort((a, b) => {
      const da = a.metrics.byDirection?.[rankBy]
      const db = b.metrics.byDirection?.[rankBy]
      if (!da || !db) return 0
      if (da.trades === 0 && db.trades === 0) return 0
      if (da.trades === 0) return 1
      if (db.trades === 0) return -1
      return db.winRate - da.winRate || db.netPnl - da.netPnl
    })
  }, [result, rankBy])

  // request body at an optional timeframe / expiry override - the timeframe x expiry scan reuses the tab's own settings
  const bodyFor = (tfo?: Timeframe, ebo?: number) => {
    const params: Record<string, number | string> = {}
    if (strategy) {
      for (const p of strategy.params) {
        const raw = paramValues[strategyId]?.[p.key] ?? String(p.default)
        params[p.key] = p.type === 'number' ? Number(raw) : raw
      }
    }
    return {
      tf: tfo ?? tf,
      category,
      openOnly,
      maxAssets: Number(maxAssets),
      strategy: strategyId,
      params,
      objective,
      minTrades: Number(minTrades),
      amount: Number(amount),
      expiryBars: ebo ?? Number(expiryBars),
      spreadPct: Number(spreadPct),
      slippagePct: Number(slippagePct),
      commissionPct: Number(commissionPct),
      sharedWindow,
      direction,
      edgeTrigger,
      ...planTime.extra,
    }
  }

  const job = useResumableJob<{ ok: boolean; result?: SweepResult; error?: string }>('bt:assetsweep', (r) => { if (r.ok && r.result) setResult(r.result); else setError(r.error ?? 'asset sweep failed') }, setError)
  const run = async () => {
    setBusy(true)
    setError('')
    try {
      const params: Record<string, number | string> = {}
      if (strategy) {
        for (const p of strategy.params) {
          const raw = paramValues[strategyId]?.[p.key] ?? String(p.default)
          params[p.key] = p.type === 'number' ? Number(raw) : raw
        }
      }
      const res = await osPost<{ ok: boolean; result?: SweepResult; error?: string }>('/asset_sweep', {
        tf,
        category,
        openOnly,
        maxAssets: Number(maxAssets),
        strategy: strategyId,
        params,
        objective,
        minTrades: Number(minTrades),
        amount: Number(amount),
        expiryBars: Number(expiryBars),
        spreadPct: Number(spreadPct),
        slippagePct: Number(slippagePct),
        commissionPct: Number(commissionPct),
        sharedWindow,
        direction,
        edgeTrigger,
        ...planTime.extra,
      }, job.opts)
      if (res.ok && res.result) setResult(res.result)
      else setError(res.error ?? 'asset sweep failed')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
        <Field label="Strategy">
          <StrategyPicker strategies={strategies} value={strategyId} onChange={setStrategyId} />
        </Field>
        <Field label="Timeframe">
          <select value={tf} onChange={(e) => setTf(e.target.value as Timeframe)} className={selCls}>
            {TFS.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </Field>
        <Field label="Universe">
          <div className="flex gap-1">
            {SWEEP_CATS.map((c) => (
              <button
                key={c.id}
                onClick={() => setCategory(c.id)}
                className={`rounded px-2 py-1 font-mono text-[10px] transition-colors ${
                  category === c.id ? 'bg-cyan-600/20 text-cyan-300 shadow-[inset_0_0_0_1px_rgba(6,182,212,0.4)]' : 'bg-[#101828] text-[#7c8aa5] hover:text-[#dbe4f0]'
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>
        </Field>
        <Field label="Cap">
          <select
            value={maxAssets}
            onChange={(e) => setMaxAssets(e.target.value)}
            className={selCls}
            title="Maximum number of assets from the selected universe to backtest in this run - a higher cap covers more of the universe but takes longer to run"
          >
            {['20', '40', '60', '80'].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </Field>
        <Field label="Objective">
          <select value={objective} onChange={(e) => setObjective(e.target.value as typeof objective)} className={selCls}>
            <option value="netPnl">net P&L</option>
            <option value="sharpe">Sharpe</option>
            <option value="winRate">win rate</option>
          </select>
        </Field>
        <Field label="Min trades">
          <Input value={minTrades} onChange={(e) => setMinTrades(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Stake $">
          <Input value={amount} onChange={(e) => setAmount(e.target.value)} className={`${inCls} w-16`} />
        </Field>
        <Field label="Expiry bars">
          <Input value={expiryBars} onChange={(e) => setExpiryBars(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Spread %">
          <Input value={spreadPct} onChange={(e) => setSpreadPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Slippage %">
          <Input value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Commission %">
          <Input value={commissionPct} onChange={(e) => setCommissionPct(e.target.value)} className={`${inCls} w-14`} />
        </Field>
        <Field label="Edge-trigger">
          <label className={`flex h-8 items-center gap-1.5 rounded border border-[#1c2739] bg-[#101828] px-2`}>
            <input
              type="checkbox"
              checked={edgeTrigger}
              onChange={(e) => setEdgeTrigger(e.target.checked)}
              className="h-3 w-3 accent-cyan-500"
            />
            <span className="font-mono text-[10px] text-[#9aa8bd]">{edgeTrigger ? 'live-like' : 'every bar'}</span>
          </label>
        </Field>
        <Field label="Direction">
          <DirectionPicker value={direction} onChange={setDirection} />
        </Field>
        <label className="flex cursor-pointer items-center gap-1.5 pb-1.5 font-mono text-[10px] text-[#7c8aa5]">
          <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} className="h-3 w-3 accent-cyan-500" />
          open only
        </label>
        <label
          className="flex cursor-pointer items-center gap-1.5 pb-1.5 font-mono text-[10px] text-[#7c8aa5]"
          title="Evaluate every asset over the same overlapping calendar window instead of each asset's own most-recent candles"
        >
          <input type="checkbox" checked={sharedWindow} onChange={(e) => setSharedWindow(e.target.checked)} className="h-3 w-3 accent-cyan-500" />
          shared window
        </label>
        <Button onClick={() => void run()} disabled={busy} className="h-8 bg-cyan-600 px-4 text-[11px] font-semibold text-white hover:bg-cyan-500">
          {busy ? 'Sweeping…' : 'Run Sweep'}
        </Button>
        {(busy || job.resuming) && job.jobId && (
          <Button onClick={() => void job.cancel()} className="h-8 border border-rose-700 bg-transparent px-3 text-[11px] font-semibold text-rose-300 hover:bg-rose-950" title="Stop this run on the server">Cancel</Button>
        )}
        {job.resuming && <span className="font-mono text-[10px] text-amber-300">picked up a run that was started before this page was reloaded…</span>}

        {strategy?.params.map((p) => (
          <Field key={p.key} label={p.label}>
            <StrategyParamField
              p={p}
              strategies={strategies}
              strategyId={strategyId}
              value={paramValues[strategyId]?.[p.key] ?? String(p.default)}
              onChange={(v) =>
                setParamValues((pv) => ({
                  ...pv,
                  [strategyId]: { ...(pv[strategyId] ?? {}), [p.key]: v },
                }))
              }
            />
          </Field>
        ))}
      </div>

      <ScanPanel
        label="all assets pooled per cell"
        run={async (t, eb) => {
          const res = await osPost<{ ok: boolean; result?: SweepResult; error?: string }>('/asset_sweep', bodyFor(t, eb))
          if (!res.ok || !res.result) throw new Error(res.error ?? 'run failed')
          const result = res.result
      const rows = result.rows.filter((r) => r.metrics.totalTrades > 0)
      const n = rows.reduce((a, r) => a + r.metrics.totalTrades, 0)
      if (!n) return { trades: 0, winRate: 0 }
      const wins = rows.reduce((a, r) => a + (r.metrics.winRate / 100) * r.metrics.totalTrades, 0)
      const z = 1.96, p = wins / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), mm = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
      return { trades: n, winRate: p * 100, winLow: ((c - mm) / d) * 100, netPnl: rows.reduce((a, r) => a + r.metrics.netPnl, 0), expectancy: rows.reduce((a, r) => a + r.metrics.expectancy * r.metrics.totalTrades, 0) / n, note: `${rows.length} assets traded` }
        }}
      />
      {planTime.ui}
      {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-400">{error}</div>}

      {result && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] px-3 py-2 font-mono text-[10px] text-[#7c8aa5]">
            <span className="text-cyan-300">{result.tested}</span> assets tested ·
            <span className="text-amber-400">{result.skipped}</span> skipped ·
            <span>{result.elapsedMs} ms</span>
            {result.sharedWindow && (
              <span>
                shared window {new Date(result.sharedWindow.start * 1000).toLocaleDateString('en-US')}
                {' → '}
                {new Date(result.sharedWindow.end * 1000).toLocaleDateString('en-US')}
              </span>
            )}
            <span className="ml-auto text-[#4b5a72]">click a row to load it in the chart</span>
          </div>

          {rankedRows[0]?.metrics.byDirection && <DirSplitBlock byDirection={rankedRows[0].metrics.byDirection} />}

          <div className="flex items-center gap-2 font-mono text-[10px] text-[#7c8aa5]">
            <span className="uppercase tracking-wider text-[#4b5a72]">rank by:</span>
            {(['blended', 'call', 'put'] as const).map((k) => (
              <button
                key={k}
                onClick={() => setRankBy(k)}
                className={`rounded px-2 py-1 transition-colors ${
                  rankBy === k ? 'bg-cyan-600/20 text-cyan-300 shadow-[inset_0_0_0_1px_rgba(6,182,212,0.4)]' : 'bg-[#101828] hover:text-[#dbe4f0]'
                }`}
              >
                {k === 'blended' ? 'blended (objective)' : `${k} win rate`}
              </button>
            ))}
            {rankBy !== 'blended' && <span className="text-[#4b5a72]">— best {rankBy} asset sorts to the top; never-fired-that-way assets sink</span>}
          </div>

          <div className="overflow-hidden rounded-lg border border-[#1c2739]">
            <table className="w-full font-mono text-[10px]">
              <thead>
                <tr className="bg-[#101828] text-left text-[#4b5a72]">
                  {['asset', 'cat', 'payout', 'net', 'win%', 'C/P', 'PF', 'trades', 'DD%', 'Sharpe', 'live'].map((h) => (
                    <th key={h} className="px-2 py-1.5 font-medium uppercase tracking-wider">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rankedRows.slice(0, 30).map((r) => (
                  <tr
                    key={r.asset}
                    onClick={() => onSelectSetup(r.asset, tf)}
                    className="cursor-pointer border-t border-[#1c2739]/60 hover:bg-[#101828]/60"
                  >
                    <td className="px-2 py-1.5 font-bold text-[#dbe4f0]">{r.asset}</td>
                    <td className="px-2 py-1.5 text-[#4b5a72]">{r.category}</td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">{(r.payout * 100).toFixed(0)}%</td>
                    <td className={`px-2 py-1.5 font-bold ${netCls(r.metrics.netPnl)}`}>{fmtMoney(r.metrics.netPnl)}</td>
                    <td
                      className={`px-2 py-1.5 ${r.metrics.winRate >= 50 ? 'text-emerald-400' : 'text-rose-400'}`}
                      title={`95% CI ${(r.metrics.winRateCiLow ?? 0).toFixed(0)}–${(r.metrics.winRateCiHigh ?? 0).toFixed(0)}%`}
                    >
                      {r.metrics.winRate.toFixed(0)}%
                    </td>
                    <td className="px-2 py-1.5">
                      {r.metrics.byDirection ? <DirSplitCell byDirection={r.metrics.byDirection} /> : '—'}
                    </td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">{r.metrics.profitFactor.toFixed(2)}</td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">
                      {r.metrics.totalTrades}
                      {r.metrics.lowSample && (
                        <span className="ml-1 text-amber-400" title="fewer than 30 trades - low statistical confidence">⚠</span>
                      )}
                    </td>
                    <td className="px-2 py-1.5 text-amber-400/80">{r.metrics.maxDrawdownPct.toFixed(1)}</td>
                    <td className="px-2 py-1.5 text-[#aab6cc]">{r.metrics.sharpe.toFixed(2)}</td>
                    <td
                      className={`px-2 py-1.5 font-bold ${
                        r.liveDataPct === null ? 'text-[#4b5a72]' : r.liveDataPct >= 80 ? 'text-emerald-400' : r.liveDataPct >= 30 ? 'text-amber-400' : 'text-rose-400'
                      }`}
                      title={
                        r.liveDataPct === null
                          ? 'data provenance not reported'
                          : r.liveDataPct < 80
                            ? 'most of this window is deterministic synthetic fill, not real traded bars - a near-perfect win rate here can just be the strategy re-detecting the simulator\'s own mean-reversion generator, not a real edge'
                            : 'mostly real archived bars'
                      }
                    >
                      {r.liveDataPct === null ? '—' : `${r.liveDataPct.toFixed(0)}%`}
                    </td>
                  </tr>
                ))}
                {!result.rows.length && (
                  <tr><td colSpan={10} className="px-3 py-4 text-center text-[#4b5a72]">no asset cleared the min-trades guard for this strategy</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- heatmap

function Heatmap({ hm, objective }: { hm: HeatmapData; objective: string }) {
  const vals = hm.cells.map((c) => c.value).filter((v): v is number => v !== null)
  const maxAbs = Math.max(1e-9, ...vals.map((v) => Math.abs(v)))
  const cellW = 44
  const cellH = 20
  const padL = 46
  const padT = 18
  const W = padL + hm.xs.length * cellW + 6
  const H = padT + hm.ys.length * cellH + 4
  const single = hm.yKey === hm.xKey

  const cellColor = (v: number | null) => {
    if (v === null) return '#141d2e'
    const a = Math.min(0.85, 0.12 + (Math.abs(v) / maxAbs) * 0.73)
    return v >= 0 ? `rgba(16,185,129,${a.toFixed(2)})` : `rgba(244,63,94,${a.toFixed(2)})`
  }

  return (
    <div className="rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
      <div className="mb-1.5 flex items-center justify-between">
        <h4 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">
          Robustness map — {hm.xKey}{!single ? ` × ${hm.yKey}` : ''} profile
        </h4>
        <span className="font-mono text-[9px] text-[#4b5a72]">mean {objective} · hover cells for detail</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" style={{ maxHeight: 220 }}>
        {!single &&
          hm.ys.map((y, yi) => (
            <text key={y} x={padL - 4} y={padT + yi * cellH + 14} textAnchor="end" fontSize="8" fill="#4b5a72" fontFamily="monospace">
              {+y.toFixed(4)}
            </text>
          ))}
        {hm.xs.map((x, xi) => (
          <text key={x} x={padL + xi * cellW + cellW / 2} y={padT - 5} textAnchor="middle" fontSize="8" fill="#4b5a72" fontFamily="monospace">
            {+x.toFixed(4)}
          </text>
        ))}
        {hm.cells.map((c) => {
          const xi = hm.xs.indexOf(c.x)
          const yi = single ? 0 : hm.ys.indexOf(c.y)
          if (xi < 0 || yi < 0) return null
          return (
            <g key={`${c.x}|${c.y}`}>
              <rect
                x={padL + xi * cellW}
                y={padT + yi * cellH}
                width={cellW - 2}
                height={cellH - 2}
                rx={2}
                fill={cellColor(c.value)}
              >
                <title>
                  {hm.xKey}={c.x}
                  {single ? '' : ` ${hm.yKey}=${c.y}`} · {c.value === null ? 'no qualified trades' : `${objective} ${c.value.toFixed(2)}`} · {c.trades} trades · win {c.winRate.toFixed(0)}%
                </title>
              </rect>
              {c.value !== null && (
                <text
                  x={padL + xi * cellW + (cellW - 2) / 2}
                  y={padT + yi * cellH + 13}
                  textAnchor="middle"
                  fontSize="7.5"
                  fill={Math.abs(c.value) / maxAbs > 0.45 ? '#04121c' : '#7c8aa5'}
                  fontFamily="monospace"
                >
                  {c.value >= 1000 || c.value <= -1000 ? `${(c.value / 1000).toFixed(1)}k` : c.value.toFixed(1)}
                </text>
              )}
            </g>
          )
        })}
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------- promote

function PromoteBar({ disabled, label, onClick }: { disabled: boolean; label: string; onClick: () => void }) {
  return (
    <Button onClick={onClick} disabled={disabled} className="h-8 bg-emerald-600 px-3 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40">
      🚀 {label}
    </Button>
  )
}

function PromoteBotDialog({
  asset,
  tf,
  strategy,
  params,
  stake,
  expiryBars,
  onClose,
}: {
  asset: string
  tf: Timeframe
  strategy: StrategyInfo
  params: Record<string, number | string>
  stake: string
  expiryBars: string
  onClose: () => void
}) {
  const [name, setName] = useState(`${strategy.name} · ${asset}`)
  const [botStake, setBotStake] = useState(stake)
  const [botExpiry, setBotExpiry] = useState(expiryBars)
  const [minScore, setMinScore] = useState('0')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    setBusy(true)
    setStatus('')
    try {
      const res = await osPost<{ ok: boolean; error?: string }>('/bot_save', {
        name,
        enabled: false,
        watchlist: [asset],
        strategyId: strategy.id,
        tf,
        params,
        kind: 'binary',
        stake: Number(botStake) || 10,
        expiryBars: Number(botExpiry) || 1,
        minScore: Number(minScore) || 0,
        direction: 'both',
        regime: 'all',
        maxOpen: 3,
        cooldownSec: 60,
      })
      if (res.ok) {
        setStatus('bot created (disarmed) — arm it in the Autopilot panel')
        setTimeout(onClose, 1400)
      } else setStatus(res.error ?? 'save failed')
    } catch (err) {
      setStatus((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-md space-y-3 rounded-xl border border-[#1c2739] bg-[#0b111c] p-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-bold text-[#dbe4f0]">Promote to Autopilot bot</h3>
          <button onClick={onClose} className="text-[#4b5a72] hover:text-[#dbe4f0]">✕</button>
        </div>
        <div className="rounded-lg border border-[#1c2739] bg-[#101828] p-2.5">
          <div className="font-mono text-[10px] text-[#7c8aa5]">
            {strategy.id} on <span className="text-cyan-300">{asset}</span> {tf} · binary
          </div>
          <div className="mt-1.5"><ParamChips params={params} /></div>
        </div>
        <Field label="Bot name">
          <Input value={name} onChange={(e) => setName(e.target.value)} className={`w-full ${inCls} text-left`} />
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Stake $">
            <Input value={botStake} onChange={(e) => setBotStake(e.target.value)} className={inCls} />
          </Field>
          <Field label="Expiry bars">
            <Input value={botExpiry} onChange={(e) => setBotExpiry(e.target.value)} className={inCls} />
          </Field>
          <Field label="Min score">
            <Input value={minScore} onChange={(e) => setMinScore(e.target.value)} className={inCls} />
          </Field>
        </div>
        <p className="font-mono text-[9px] leading-relaxed text-[#4b5a72]">
          the bot starts DISARMED so you can review it in Autopilot first. min score 0 takes every signal — exactly what the backtest measured.
        </p>
        {status && <div className="rounded border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1.5 font-mono text-[10px] text-cyan-300">{status}</div>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose} className="h-8 border-[#1c2739] bg-transparent text-[11px] text-[#7c8aa5] hover:bg-[#101828] hover:text-[#dbe4f0]">
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={busy} className="h-8 bg-emerald-600 px-4 text-[11px] font-semibold text-white hover:bg-emerald-500">
            {busy ? 'Creating…' : 'Create bot'}
          </Button>
        </div>
      </div>
    </div>
  )
}
