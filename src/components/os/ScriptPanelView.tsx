'use client'

// IQAIR//OS - Script panel renderer (v2)
// Draws what an MSL `panel.*` script declared (kernel plugins/scriptpanel.ts): live controls, cross-pair stat tiles, focus widgets (tiles, notes, charts, gauges, ladders,
// candles, buttons, in sections / inner tabs), a heatmap, and one ranked table per group (stacked, side by side or as tabs) with expandable rows and safe row buttons.
// <ScriptPanelRunner> polls one saved panel; <PanelViewer> only renders a result (also used by the builder's Preview).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PanelAction, PanelAgg, PanelCell, PanelControls, PanelFmt, PanelGroup, PanelItem, PanelRun, PanelSource, ScriptPanelSpec, Timeframe } from '@/lib/os/client'
import { osPost, runScriptPanel, saveScriptPanelLive } from '@/lib/os/client'
import { ScanPanel, usePlanTime } from './BacktestLab'

type PanelCard = { label: string; value: number | string; fmt: PanelFmt; color?: string; sub?: string }
const NAMED: Record<string, string> = { green: 'text-emerald-300', red: 'text-rose-300', amber: 'text-amber-300', blue: 'text-sky-300', muted: 'text-[#7c8aa5]' }
const HEX: Record<string, string> = { green: '#6ee7b7', red: '#fda4af', amber: '#fcd34d', blue: '#7dd3fc', muted: '#7c8aa5' }
const UP = '#34d399'
const DN = '#fb7185'

function colorProps(color?: string): { className: string; style?: React.CSSProperties } {
  if (!color) return { className: 'text-[#dbe4f0]' }
  if (NAMED[color]) return { className: NAMED[color] }
  return { className: '', style: { color } }
}
const strokeOf = (color?: string, fallback = '#22d3ee'): string => (color ? HEX[color] ?? color : fallback)

export function fmtCell(value: number | string | number[], fmt: PanelFmt): string {
  if (Array.isArray(value)) return ''
  if (typeof value === 'string') return value
  if (!Number.isFinite(value)) return '-'
  switch (fmt) {
    case 'int': return String(Math.round(value))
    case 'pct': return `${(value * 100).toFixed(1)}%`
    case 'signed': return `${value >= 0 ? '+' : ''}${Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(2)}`
    case 'bar': return String(Math.round(value))
    default: return Math.abs(value) >= 1000 ? value.toFixed(0) : Math.abs(value) >= 10 ? value.toFixed(1) : value.toFixed(2)
  }
}

// ---------- tiny SVG charts ----------

function Spark({ values, color, w = 72, h = 18 }: { values: number[]; color?: string; w?: number; h?: number }) {
  const fin = values.filter((v) => Number.isFinite(v))
  if (fin.length < 2) return <span className="text-[#33415a]">-</span>
  const lo = Math.min(...fin), hi = Math.max(...fin), span = hi - lo || 1
  let d = '', pen = false
  values.forEach((v, i) => {
    if (!Number.isFinite(v)) { pen = false; return }
    d += `${pen ? 'L' : 'M'}${((i / (values.length - 1)) * (w - 2) + 1).toFixed(1)},${(h - 2 - ((v - lo) / span) * (h - 4)).toFixed(1)} `
    pen = true
  })
  const up = fin[fin.length - 1] >= fin[0]
  return <svg width={w} height={h} className="inline-block align-middle"><path d={d} fill="none" stroke={color ? strokeOf(color) : up ? UP : DN} strokeWidth={1.3} /></svg>
}

function Chart({ s }: { s: Extract<PanelItem, { k: 'series' }> }) {
  const W = 220
  const H = s.kind === 'spark' ? 34 : 56
  const pts = s.values
  const fin = pts.filter((v) => Number.isFinite(v))
  if (fin.length < 2) return <div className="font-mono text-[9px] text-[#4b5a72]">{s.label}: no data</div>
  const lo = s.kind === 'bars' ? Math.min(0, ...fin) : Math.min(...fin)
  const hi = Math.max(...fin, s.kind === 'bars' ? 0 : -Infinity)
  const span = hi - lo || 1
  const x = (i: number) => (i / (pts.length - 1)) * (W - 2) + 1
  const y = (v: number) => H - 2 - ((v - lo) / span) * (H - 4)
  const stroke = strokeOf(s.color)
  let path = ''
  if (s.kind !== 'bars') {
    let pen = false
    pts.forEach((v, i) => { if (!Number.isFinite(v)) { pen = false; return } path += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `; pen = true })
  }
  const bw = Math.max(1, (W - 2) / pts.length - 0.6)
  const zero = y(0)
  return (
    <div className="rounded border border-[#1c2739] bg-[#080d16] px-2 py-1">
      <div className="flex items-baseline justify-between font-mono text-[8.5px] text-[#7c8aa5]"><span className="uppercase tracking-wider">{s.label}</span><span className="text-[#dbe4f0]">{fmtCell(fin[fin.length - 1], 'num')}</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-0.5 block h-auto w-full" preserveAspectRatio="none">
        {s.kind === 'bars'
          ? pts.map((v, i) => (Number.isFinite(v) ? <rect key={i} x={x(i) - bw / 2} width={bw} y={Math.min(y(v), zero)} height={Math.max(0.5, Math.abs(y(v) - zero))} fill={v >= 0 ? stroke : DN} opacity={0.85} /> : null))
          : <path d={path} fill="none" stroke={stroke} strokeWidth={1.4} vectorEffect="non-scaling-stroke" />}
        {s.kind === 'line' && <text x={W - 2} y={9} textAnchor="end" fontSize={8} fill="#4b5a72">{fmtCell(hi, 'num')}</text>}
        {s.kind === 'line' && <text x={W - 2} y={H - 2} textAnchor="end" fontSize={8} fill="#4b5a72">{fmtCell(lo, 'num')}</text>}
      </svg>
    </div>
  )
}

function Gauge({ g }: { g: Extract<PanelItem, { k: 'gauge' }> }) {
  const span = g.max - g.min || 1
  const f = Math.max(0, Math.min(1, (g.value - g.min) / span))
  const R = 38, cx = 50, cy = 46
  const pt = (t: number) => `${(cx - R * Math.cos(Math.PI * t)).toFixed(2)},${(cy - R * Math.sin(Math.PI * t)).toFixed(2)}`
  const stroke = strokeOf(g.color, '#22d3ee')
  return (
    <div className="min-w-[120px] flex-1 rounded border border-[#1c2739] bg-[#080d16] px-2.5 py-1.5">
      <div className="font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]">{g.label}</div>
      <svg viewBox="0 0 100 54" className="mx-auto block h-auto w-[110px]">
        <path d={`M${pt(0)} A${R},${R} 0 0 1 ${pt(1)}`} fill="none" stroke="#141d2e" strokeWidth={7} strokeLinecap="round" />
        {f > 0.003 && <path d={`M${pt(0)} A${R},${R} 0 0 1 ${pt(f)}`} fill="none" stroke={stroke} strokeWidth={7} strokeLinecap="round" />}
        <text x={cx} y={cy - 4} textAnchor="middle" fontSize={15} fontWeight="bold" fill="#dbe4f0" fontFamily="monospace">{fmtCell(g.value, 'num')}</text>
        <text x={cx - R} y={cy + 8} textAnchor="middle" fontSize={7} fill="#4b5a72">{g.min}</text>
        <text x={cx + R} y={cy + 8} textAnchor="middle" fontSize={7} fill="#4b5a72">{g.max}</text>
      </svg>
      {g.sub && <div className="text-center font-mono text-[8.5px] text-[#7c8aa5]">{g.sub}</div>}
    </div>
  )
}

function Dial({ d }: { d: Extract<PanelItem, { k: 'dial' }> }) {
  // half-dial like the Signal tab clock: SELL arc left (-100..-30), WAIT arc top (-30..30), BUY arc right (30..100); the needle ticks in steps
  const R = 44, cx = 60, cy = 56
  const ang = (v: number) => Math.PI * (1 - (v + 100) / 200)
  const pt = (v: number, r = R) => `${(cx + r * Math.cos(ang(v))).toFixed(2)},${(cy - r * Math.sin(ang(v))).toFixed(2)}`
  const arc = (a: number, b: number, col: string) => <path d={`M${pt(a)} A${R},${R} 0 0 1 ${pt(b)}`} fill="none" stroke={col} strokeWidth={8} opacity={0.85} />
  const stepped = Math.round(d.value / 5) * 5
  const rot = -90 + ((stepped + 100) / 200) * 180
  const t = d.text.toUpperCase()
  const tone = t === 'BUY' ? 'text-emerald-300' : t === 'SELL' ? 'text-rose-300' : 'text-amber-300'
  return (
    <div className="min-w-[170px] flex-1 rounded border border-[#1c2739] bg-[#080d16] px-2.5 py-1.5">
      <div className="font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]">{d.label}</div>
      <svg viewBox="0 0 120 66" className="mx-auto block h-auto w-[170px]">
        {arc(-100, -31, '#fb7185')}{arc(-29, 29, '#fbbf24')}{arc(31, 100, '#34d399')}
        <g style={{ transform: `rotate(${rot}deg)`, transformOrigin: `${cx}px ${cy}px`, transition: 'transform 0.35s steps(6, end)' }}>
          <line x1={cx} y1={cy} x2={cx} y2={cy - R + 6} stroke="#e8eef8" strokeWidth={2} strokeLinecap="round" />
        </g>
        <circle cx={cx} cy={cy} r={3.5} fill="#e8eef8" />
        <text x={cx - R} y={cy + 8} textAnchor="middle" fontSize={7} fill="#4b5a72">SELL</text>
        <text x={cx} y={cy - R - 6} textAnchor="middle" fontSize={7} fill="#4b5a72">WAIT</text>
        <text x={cx + R} y={cy + 8} textAnchor="middle" fontSize={7} fill="#4b5a72">BUY</text>
      </svg>
      <div className="text-center font-mono"><span className={`text-[15px] font-bold ${tone}`}>{t || '-'}</span><span className="ml-2 text-[11px] text-[#aab6cc]">{d.value > 0 ? '+' : ''}{Math.round(d.value)}</span></div>
      {d.sub && <div className="text-center font-mono text-[8.5px] text-[#7c8aa5]">{d.sub}</div>}
    </div>
  )
}

function Ladder({ l }: { l: Extract<PanelItem, { k: 'ladder' }> }) {
  const two = !!l.values2
  const max = Math.max(1e-9, ...l.values.map((v) => Math.abs(v) || 0), ...(l.values2 ?? []).map((v) => Math.abs(v) || 0))
  const c1 = strokeOf(l.color, UP), c2 = strokeOf(l.color2, DN)
  return (
    <div className="rounded border border-[#1c2739] bg-[#080d16] px-2 py-1.5">
      <div className="mb-1 font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]">{l.label}</div>
      <div className="flex flex-col gap-px">
        {l.labels.map((lab, i) => {
          const a = Math.abs(l.values[i] || 0) / max * 100
          const b = two ? Math.abs(l.values2![i] || 0) / max * 100 : 0
          return (
            <div key={i} className="flex items-center gap-1.5 font-mono text-[9px]">
              {two && <span className="w-9 text-right text-[#7c8aa5]">{fmtCell(l.values[i], 'num')}</span>}
              {two ? (
                <span className="flex h-[9px] flex-1 items-center">
                  <span className="flex h-full w-1/2 justify-end"><span className="h-full" style={{ width: `${a}%`, background: c1 }} /></span>
                  <span className="h-full w-px bg-[#2a3750]" />
                  <span className="flex h-full w-1/2 justify-start"><span className="h-full" style={{ width: `${b}%`, background: c2 }} /></span>
                </span>
              ) : (
                <>
                  <span className="w-16 shrink-0 truncate text-[#aab6cc]">{lab}</span>
                  <span className="h-[9px] flex-1 overflow-hidden rounded-sm bg-[#0d1626]"><span className="block h-full" style={{ width: `${a}%`, background: l.values[i] < 0 ? c2 : c1 }} /></span>
                  <span className="w-10 text-right text-[#7c8aa5]">{fmtCell(l.values[i], 'num')}</span>
                </>
              )}
              {two && <><span className="w-9 text-[#7c8aa5]">{fmtCell(l.values2![i], 'num')}</span><span className="w-14 shrink-0 truncate text-right text-[#aab6cc]">{lab}</span></>}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Candles({ c }: { c: Extract<PanelItem, { k: 'candles' }> }) {
  const n = c.c.length
  if (n < 2) return null
  const W = 440, H = 150, padR = 40
  const all = [...c.h, ...c.l, ...c.levels.map((l) => l.price), ...c.overlays.flatMap((o) => o.values)].filter((v) => Number.isFinite(v))
  const lo = Math.min(...all), hi = Math.max(...all), span = hi - lo || 1
  const y = (v: number) => 4 + (1 - (v - lo) / span) * (H - 8)
  const step = (W - padR) / n
  const bw = Math.max(1.2, step * 0.62)
  return (
    <div className="rounded border border-[#1c2739] bg-[#080d16] px-2 py-1">
      <div className="flex items-baseline justify-between font-mono text-[8.5px] text-[#7c8aa5]"><span className="uppercase tracking-wider">{c.label}</span><span className="text-[#dbe4f0]">{fmtCell(c.c[n - 1], 'num')}</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-0.5 block h-auto w-full">
        {c.o.map((o, i) => {
          const up = c.c[i] >= o
          const col = up ? UP : DN
          const cx = i * step + step / 2
          return (
            <g key={i}>
              <line x1={cx} x2={cx} y1={y(c.h[i])} y2={y(c.l[i])} stroke={col} strokeWidth={1} />
              <rect x={cx - bw / 2} width={bw} y={Math.min(y(o), y(c.c[i]))} height={Math.max(1, Math.abs(y(o) - y(c.c[i])))} fill={col} />
            </g>
          )
        })}
        {c.overlays.map((ov, k) => {
          let d = '', pen = false
          ov.values.forEach((v, i) => { if (!Number.isFinite(v)) { pen = false; return } d += `${pen ? 'L' : 'M'}${(i * step + step / 2).toFixed(1)},${y(v).toFixed(1)} `; pen = true })
          return <path key={k} d={d} fill="none" stroke={ov.color ?? '#fbbf24'} strokeWidth={1.3} />
        })}
        {c.levels.map((lv, k) => (
          <g key={k}>
            <line x1={0} x2={W - padR} y1={y(lv.price)} y2={y(lv.price)} stroke={strokeOf(lv.color, '#94a3b8')} strokeWidth={1} strokeDasharray="4 3" />
            <text x={W - padR + 3} y={y(lv.price) + 3} fontSize={8} fill={strokeOf(lv.color, '#94a3b8')} fontFamily="monospace">{lv.text ?? fmtCell(lv.price, 'num')}</text>
          </g>
        ))}
        <text x={W - 2} y={10} textAnchor="end" fontSize={8} fill="#4b5a72" fontFamily="monospace">{fmtCell(hi, 'num')}</text>
        <text x={W - 2} y={H - 3} textAnchor="end" fontSize={8} fill="#4b5a72" fontFamily="monospace">{fmtCell(lo, 'num')}</text>
      </svg>
    </div>
  )
}

// ---------- cells, tiles, buttons ----------

type Exec = (act: PanelAction, rowAsset?: string) => void

function Btn({ text, act, color, onAct, row }: { text: string; act: PanelAction; color?: string; onAct: Exec; row?: string }) {
  const { className, style } = colorProps(color ?? 'blue')
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); onAct(act, row) }} className={`rounded border border-current/40 px-1.5 py-px font-mono text-[9px] font-bold uppercase hover:bg-white/5 ${className}`} style={style}>{text}</button>
  )
}

function Cell({ c, row, onAct }: { c?: PanelCell; row?: string; onAct: Exec }) {
  if (!c) return <span className="text-[#33415a]">-</span>
  const { className, style } = colorProps(c.color)
  if (c.fmt === 'button') return <span className="flex gap-1">{(c.btns ?? []).map((b, i) => <Btn key={i} text={b.text} act={b.act} color={b.color} onAct={onAct} row={row} />)}</span>
  if (c.fmt === 'spark') return <Spark values={Array.isArray(c.value) ? c.value : []} color={c.color} />
  if (c.fmt === 'badge') return <span className={`rounded border border-current/30 px-1.5 py-px text-[9px] font-bold uppercase ${className}`} style={style}>{fmtCell(c.value, 'text')}</span>
  if (c.fmt === 'dir') {
    const v = String(c.value)
    return <span className={`font-bold ${v === 'call' ? 'text-emerald-300' : v === 'put' ? 'text-rose-300' : 'text-[#4b5a72]'}`}>{v === 'call' ? '▲ CALL' : v === 'put' ? '▼ PUT' : '–'}</span>
  }
  if (c.fmt === 'bar' && typeof c.value === 'number' && Number.isFinite(c.value)) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block h-[5px] w-14 overflow-hidden rounded bg-[#141d2e]"><span className="block h-full" style={{ width: `${Math.max(0, Math.min(100, c.value))}%`, background: strokeOf(c.color) }} /></span>
        <span className={className} style={style}>{Math.round(c.value)}</span>
      </span>
    )
  }
  const auto = c.fmt === 'signed' && typeof c.value === 'number' && !c.color ? (c.value > 0 ? 'text-emerald-300' : c.value < 0 ? 'text-rose-300' : 'text-[#7c8aa5]') : className
  return <span className={auto} style={style}>{fmtCell(c.value, c.fmt)}</span>
}

function Tile({ c, spark }: { c: PanelCard; spark?: number[] }) {
  const { className, style } = colorProps(c.color)
  return (
    <div className="min-w-[110px] flex-1 rounded border border-[#1c2739] bg-[#080d16] px-2.5 py-1.5">
      <div className="font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]">{c.label}</div>
      {c.fmt === 'badge' ? <div className={`mt-0.5 inline-block rounded border border-current/30 px-1.5 text-[11px] font-bold uppercase ${className}`} style={style}>{fmtCell(c.value, 'text')}</div>
        : c.fmt === 'dir' ? <div className="mt-0.5 text-[15px] font-bold"><Cell c={{ label: '', value: c.value, fmt: 'dir', color: c.color }} onAct={() => {}} /></div>
        : <div className={`font-mono text-[17px] font-bold leading-tight ${className}`} style={style}>{fmtCell(c.value, c.fmt)}</div>}
      {spark && spark.length > 1 && <div className="mt-0.5"><Spark values={spark} color={c.color} w={96} h={16} /></div>}
      {c.sub && <div className="mt-0.5 font-mono text-[8.5px] text-[#7c8aa5]">{c.sub}</div>}
    </div>
  )
}

// ---------- heatmap ----------

function heatColor(v: number, lo: number, hi: number, custom?: string): string {
  if (custom) return HEX[custom] ?? custom
  if (lo < 0 && hi > 0) {
    const t = v >= 0 ? Math.min(1, v / hi) : Math.min(1, v / lo)
    return v >= 0 ? `rgba(52,211,153,${0.12 + 0.7 * t})` : `rgba(251,113,133,${0.12 + 0.7 * t})`
  }
  const t = hi > lo ? Math.max(0, Math.min(1, (v - lo) / (hi - lo))) : 0.5
  return `rgba(56,189,248,${0.1 + 0.75 * t})`
}

function Heatmap({ heat, filter, onAct }: { heat: NonNullable<PanelRun['heat']>; filter: string; onAct: Exec }) {
  const cells = heat.cells.filter((c) => !filter || c.asset.toLowerCase().includes(filter))
  return (
    <div className="rounded border border-[#1c2739] bg-[#080d16] p-1.5">
      <div className="mb-1 flex items-center justify-between font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]"><span>Heatmap</span><span>{fmtCell(heat.lo, 'num')} → {fmtCell(heat.hi, 'num')}</span></div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(66px,1fr))] gap-1">
        {cells.map((c) => (
          <button key={c.asset} type="button" onClick={() => onAct({ do: 'load' }, c.asset)} title={`${c.asset}: ${fmtCell(c.value, 'num')}`} className="rounded border border-[#1c2739] px-1 py-1 text-center font-mono hover:border-[#3d4d66]" style={{ background: heatColor(c.value, heat.lo, heat.hi, c.color) }}>
            <div className="text-[9px] font-bold text-[#e8eef8]">{c.asset.replace(/-OTC$/i, '')}</div>
            <div className="text-[9px] text-[#cbd5e1]">{c.text ?? fmtCell(c.value, 'num')}</div>
          </button>
        ))}
      </div>
    </div>
  )
}

// ---------- tables ----------

function GroupTable({ g, run, filter, showDir, onAct, bare }: { g: PanelGroup; run: PanelRun; filter: string; showDir: boolean; onAct: Exec; bare?: boolean }) {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const rows = g.rows.filter((r) => !filter || r.asset.toLowerCase().includes(filter) || r.name.toLowerCase().includes(filter))
  const { className, style } = colorProps(g.color)
  const anyDetail = g.rows.some((r) => r.detail.length)
  return (
    <div className="overflow-x-auto rounded border border-[#1c2739]">
      {(g.name || g.sub) && !bare && (
        <div className="flex items-baseline gap-2 border-b border-[#1c2739] bg-[#0b1220] px-2 py-1">
          <span className={`font-mono text-[10.5px] font-bold uppercase tracking-wider ${className}`} style={style}>{g.name}</span>
          <span className="font-mono text-[8.5px] text-[#4b5a72]">{rows.length}{rows.length !== g.rows.length ? `/${g.rows.length}` : ''}{g.trimmed ? ` (+${g.trimmed} more)` : ''}</span>
          {g.sub && <span className="font-mono text-[8.5px] text-[#4b5a72]">{g.sub}</span>}
        </div>
      )}
      <table className="w-full border-collapse font-mono text-[10px]">
        <thead>
          <tr className="bg-[#0b1220] text-left text-[8.5px] uppercase tracking-wider text-[#4b5a72]">
            {anyDetail && <th className="w-4" />}
            <th className="px-2 py-1">#</th>
            <th className="px-2 py-1">Pair</th>
            {showDir && <th className="px-2 py-1">Call</th>}
            {showDir && <th className="px-2 py-1 text-right">Conf</th>}
            {g.columns.map((c) => <th key={c.label} className="whitespace-nowrap px-2 py-1">{c.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const isOpen = open.has(r.asset)
            return (
              <>
                <tr key={r.asset} onClick={() => onAct({ do: 'load' }, r.asset)} title={r.name} className="cursor-pointer border-t border-[#141d2e] hover:bg-[#0d1626]">
                  {anyDetail && (
                    <td className="pl-1 text-[#4b5a72]" onClick={(e) => { e.stopPropagation(); if (!r.detail.length) return; setOpen((s) => { const n = new Set(s); if (n.has(r.asset)) n.delete(r.asset); else n.add(r.asset); return n }) }}>{r.detail.length ? (isOpen ? '▾' : '▸') : ''}</td>
                  )}
                  <td className="px-2 py-1 text-[#4b5a72]">{i + 1}</td>
                  <td className="whitespace-nowrap px-2 py-1 font-bold text-[#dbe4f0]">{r.asset}</td>
                  {showDir && <td className="px-2 py-1"><Cell c={{ label: '', value: r.dir, fmt: 'dir' }} onAct={onAct} /></td>}
                  {showDir && <td className="px-2 py-1 text-right text-[#aab6cc]">{r.dir === 'none' ? '' : r.conf}</td>}
                  {g.columns.map((c) => <td key={c.label} className="whitespace-nowrap px-2 py-1"><Cell c={r.cells[c.label]} row={r.asset} onAct={onAct} /></td>)}
                </tr>
                {isOpen && (
                  <tr key={r.asset + ':d'} className="bg-[#080d16]">
                    <td colSpan={99} className="px-3 py-1.5"><div className="flex flex-col gap-0.5 font-mono text-[9.5px] text-[#aab6cc]">{r.detail.map((d, k) => <div key={k}>{d}</div>)}</div></td>
                  </tr>
                )}
              </>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ---------- controls ----------

const SOURCE_LABEL: Record<string, string> = { current: 'Current pair', open: 'All open', best: 'Best pairs', list: 'List' }
const chip = (on: boolean) => `rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${on ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-200' : 'border-[#2a3750] text-[#7c8aa5] hover:border-[#3d4d66]'}`

function Controls({ run, ctl, onCtl }: { run: PanelRun; ctl: PanelControls; onCtl: (c: PanelControls) => void }) {
  const has = (k: string) => run.controls.includes(k)
  if (!run.controls.length && !run.inputs.length) return null
  const tf = ctl.tf ?? run.tf
  const src = ctl.source ?? run.source
  const otc = ctl.otc ?? run.includeOtc
  const setIn = (name: string, v: number | boolean | string) => onCtl({ ...ctl, inputs: { ...ctl.inputs, [name]: v } })
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded border border-[#1c2739] bg-[#080d16] px-2 py-1.5">
      {has('tf') && <div className="flex items-center gap-1">{run.tfs.map((t) => <button key={t} type="button" className={chip(t === tf)} onClick={() => onCtl({ ...ctl, tf: t })}>{t}</button>)}</div>}
      {has('source') && <div className="flex items-center gap-1">{(['current', 'open', 'best'] as PanelSource[]).map((s) => <button key={s} type="button" className={chip(s === src)} onClick={() => onCtl({ ...ctl, source: s })}>{SOURCE_LABEL[s]}</button>)}</div>}
      {has('otc') && <label className="flex items-center gap-1 font-mono text-[9.5px] text-[#aab6cc]"><input type="checkbox" checked={otc} onChange={(e) => onCtl({ ...ctl, otc: e.target.checked })} />OTC</label>}
      {has('filter') && <input value={ctl.filter} onChange={(e) => onCtl({ ...ctl, filter: e.target.value })} placeholder="filter pairs..." className="w-28 rounded border border-[#2a3750] bg-[#05080f] px-1.5 py-0.5 font-mono text-[9.5px] text-[#dbe4f0] outline-none focus:border-cyan-500/60" />}
      {run.inputs.map(({ decl: d, value }) => {
        const label = d.label || d.name
        const cur = ctl.inputs[d.name] ?? value
        if (d.type === 'boolean') return <label key={d.name} className="flex items-center gap-1 font-mono text-[9.5px] text-[#aab6cc]"><input type="checkbox" checked={!!cur} onChange={(e) => setIn(d.name, e.target.checked)} />{label}</label>
        if (d.type === 'string' && d.options?.length) return <div key={d.name} className="flex items-center gap-1"><span className="font-mono text-[8.5px] uppercase text-[#4b5a72]">{label}</span>{d.options.map((o) => <button key={o} type="button" className={chip(o === cur)} onClick={() => setIn(d.name, o)}>{o}</button>)}</div>
        if (d.type === 'string') return <label key={d.name} className="flex items-center gap-1 font-mono text-[9.5px] text-[#aab6cc]"><span className="text-[8.5px] uppercase text-[#4b5a72]">{label}</span><input value={String(cur)} onChange={(e) => setIn(d.name, e.target.value)} className="w-24 rounded border border-[#2a3750] bg-[#05080f] px-1.5 py-0.5 text-[#dbe4f0] outline-none focus:border-cyan-500/60" /></label>
        const hasRange = d.min !== undefined && d.max !== undefined
        return (
          <label key={d.name} className="flex items-center gap-1.5 font-mono text-[9.5px] text-[#aab6cc]">
            <span className="text-[8.5px] uppercase text-[#4b5a72]">{label}</span>
            {hasRange && <input type="range" min={d.min} max={d.max} step={(d.max! - d.min!) > 20 ? 1 : (d.max! - d.min!) / 100} value={Number(cur)} onChange={(e) => setIn(d.name, Number(e.target.value))} className="h-1 w-24 accent-cyan-400" />}
            <input type="number" value={Number(cur)} min={d.min} max={d.max} onChange={(e) => setIn(d.name, Number(e.target.value))} className="w-14 rounded border border-[#2a3750] bg-[#05080f] px-1 py-0.5 text-[#dbe4f0] outline-none focus:border-cyan-500/60" />
          </label>
        )
      })}
    </div>
  )
}

// ---------- viewer ----------

export const emptyControls = (): PanelControls => ({ inputs: {}, filter: '' })

export function PanelViewer({ run, ctl, onCtl, onPick, onOpenTab, onRefresh }: { run: PanelRun; ctl: PanelControls; onCtl: (c: PanelControls) => void; onPick?: (asset: string, tf: Timeframe) => void; onOpenTab?: (name: string) => void; onRefresh?: () => void }) {
  const filter = ctl.filter.trim().toLowerCase()
  const tabs = useMemo(() => { const t: string[] = []; for (const it of run.items) if (it.tab && !t.includes(it.tab)) t.push(it.tab); return t }, [run.items])
  const tabbed = tabs.length > 0
  const allTabs = tabbed ? [...tabs, 'Pairs'] : []
  const [tab, setTab] = useState<string>('')
  const curTab = allTabs.includes(tab) ? tab : allTabs[0] ?? ''
  const [gTab, setGTab] = useState<string>('')
  const [closedSecs, setClosedSecs] = useState<Record<string, boolean>>({})
  const showDir = run.groups.some((g) => g.rows.some((r) => r.dir !== 'none'))
  const copied = useRef<number | null>(null)

  const act: Exec = useCallback((a, rowAsset) => {
    switch (a.do) {
      case 'load': onPick?.(a.a || rowAsset || run.focus, ((a.b as string) || run.tf) as Timeframe); break
      case 'tab': if (a.a) onOpenTab?.(a.a); break
      case 'copy': try { void navigator.clipboard?.writeText(a.a ?? ''); copied.current = Date.now() } catch { /* clipboard blocked */ } break
      case 'refresh': onRefresh?.(); break
      case 'set': if (a.a) onCtl({ ...ctl, inputs: { ...ctl.inputs, [a.a]: a.b as number | string } }); break
    }
  }, [onPick, onOpenTab, onRefresh, onCtl, ctl, run.focus, run.tf])

  const shown = tabbed ? run.items.filter((i) => (i.tab ?? tabs[0]) === curTab) : run.items
  // consecutive items of the same kind share a row; a section header opens when `sec` changes
  const blocks: { sec?: string; items: PanelItem[] }[] = []
  for (const it of shown) { const last = blocks[blocks.length - 1]; if (last && last.sec === it.sec) last.items.push(it); else blocks.push({ sec: it.sec, items: [it] }) }
  const secMeta = (name?: string) => run.secs.find((s) => s.name === name)

  const renderItems = (items: PanelItem[]) => {
    const out: React.ReactNode[] = []
    let i = 0
    while (i < items.length) {
      const it = items[i]
      if (it.k === 'card' || it.k === 'gauge' || it.k === 'dial') {
        const row: PanelItem[] = []
        while (i < items.length && (items[i].k === 'card' || items[i].k === 'gauge' || items[i].k === 'dial')) row.push(items[i++])
        out.push(<div key={'t' + i} className="flex flex-wrap gap-1.5">{row.map((r, k) => (r.k === 'card' ? <Tile key={k} c={r} /> : r.k === 'gauge' ? <Gauge key={k} g={r} /> : r.k === 'dial' ? <Dial key={k} d={r} /> : null))}</div>)
      } else if (it.k === 'series') {
        const row: PanelItem[] = []
        while (i < items.length && items[i].k === 'series') row.push(items[i++])
        out.push(<div key={'s' + i} className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-1.5">{row.map((r, k) => r.k === 'series' ? <Chart key={k} s={r} /> : null)}</div>)
      } else if (it.k === 'text') {
        const row: PanelItem[] = []
        while (i < items.length && items[i].k === 'text') row.push(items[i++])
        out.push(
          <div key={'x' + i} className="flex flex-col gap-0.5 rounded border border-[#1c2739] bg-[#080d16] px-2.5 py-1.5">
            {row.map((r, k) => { if (r.k !== 'text') return null; const { className, style } = colorProps(r.color); return <div key={k} className={`${r.style === 'h' ? 'font-mono text-[11px] font-bold uppercase tracking-wider' : r.style === 'small' ? 'font-mono text-[9px]' : 'font-mono text-[10.5px]'} ${r.color ? className : 'text-[#aab6cc]'}`} style={style}>{r.text}</div> })}
          </div>,
        )
      } else if (it.k === 'button') {
        const row: PanelItem[] = []
        while (i < items.length && items[i].k === 'button') row.push(items[i++])
        out.push(<div key={'b' + i} className="flex flex-wrap gap-1.5">{row.map((r, k) => r.k === 'button' ? <Btn key={k} text={r.label} act={r.act} color={r.color} onAct={act} /> : null)}</div>)
      } else if (it.k === 'ladder') { out.push(<Ladder key={'l' + i} l={it} />); i++ }
      else if (it.k === 'candles') { out.push(<Candles key={'c' + i} c={it} />); i++ }
      else i++
    }
    return out
  }

  const showPairs = !tabbed || curTab === 'Pairs'
  const groups = run.groups.filter((g) => g.rows.length)
  const layout = run.layout.mode
  const curG = groups.find((g) => g.name === gTab) ?? groups[0]
  const tables = !showPairs ? null : layout === 'tabs' && groups.length > 1 ? (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap gap-1">{groups.map((g) => <button key={g.name} type="button" className={chip(g === curG)} onClick={() => setGTab(g.name)}>{g.name || 'All'} {g.rows.length}</button>)}</div>
      {curG && <GroupTable g={curG} run={run} filter={filter} showDir={showDir} onAct={act} bare />}
    </div>
  ) : (
    <div className={layout === 'columns' && groups.length > 1 ? 'grid gap-2' : 'flex flex-col gap-2'} style={layout === 'columns' && groups.length > 1 ? { gridTemplateColumns: `repeat(${Math.min(run.layout.n ?? groups.length, groups.length)}, minmax(0, 1fr))` } : undefined}>
      {groups.map((g) => <GroupTable key={g.name} g={g} run={run} filter={filter} showDir={showDir} onAct={act} />)}
    </div>
  )

  return (
    <div className="flex flex-col gap-2 p-2">
      <Controls run={run} ctl={ctl} onCtl={onCtl} />
      {run.aggs.length > 0 && <div className="flex flex-wrap gap-1.5">{run.aggs.map((a: PanelAgg) => <Tile key={a.label} c={{ label: a.label, value: a.value, fmt: a.fmt, color: a.color }} spark={a.history} />)}</div>}
      {tabbed && <div className="flex flex-wrap gap-1">{allTabs.map((t) => <button key={t} type="button" className={chip(t === curTab)} onClick={() => setTab(t)}>{t}</button>)}</div>}
      {blocks.map((b, bi) => {
        const m = secMeta(b.sec)
        const closed = b.sec ? closedSecs[b.sec] ?? m?.closed ?? false : false
        return (
          <div key={bi} className="flex flex-col gap-1.5">
            {b.sec && <button type="button" onClick={() => setClosedSecs((s) => ({ ...s, [b.sec!]: !closed }))} className="flex items-center gap-1 text-left font-mono text-[10px] font-bold uppercase tracking-wider text-cyan-300">{closed ? '▸' : '▾'} {b.sec}</button>}
            {!closed && renderItems(b.items)}
          </div>
        )
      })}
      {showPairs && run.heat && <Heatmap heat={run.heat} filter={filter} onAct={act} />}
      {tables}
      <div className="font-mono text-[8.5px] text-[#4b5a72]">
        {run.source} · {run.tf} · {run.rowCount} rows of {run.scanned} scanned
        {run.hidden ? ` · ${run.hidden} hidden by the script` : ''}
        {run.failed ? ` · ${run.failed} failed (${run.errors[0]?.asset}: ${run.errors[0]?.error})` : ''}
        {run.truncated ? ' · time budget hit - the rest fills in on the next refresh' : ''} · {run.ms}ms
      </div>
    </div>
  )
}

// ---------- runner (one saved panel) ----------

const ctlKey = (id: string) => `iqos.sp.ctl.v2.${id}`
function loadCtl(id: string): PanelControls {
  try { const raw = localStorage.getItem(ctlKey(id)); if (raw) { const j = JSON.parse(raw); return { ...emptyControls(), ...j, inputs: j.inputs ?? {} } } } catch { /* storage blocked */ }
  return emptyControls()
}

// ---------- backtest this panel's own script ----------
// Replays the panel script's call / put rules over the pair's archived candles through the kernel's MSL backtester (POST /meta_strategy_backtest): bar by bar, each bar sees only
// closed data up to itself (and, for xp.* lead/lag scripts, only the partner bars already open then), so the lead is RE-ESTIMATED from the past at every bar, exactly like the live panel.
interface BtRes { compound?: { startPot: number; endPot: number; netUsd: number; taken: number; skippedHalted: number; halted: boolean; maxStake: number; maxDrawdownUsd: number }; skippedByTime?: number; ok: boolean; error?: string; trades?: { direction: 'call' | 'put'; win: boolean; pnl?: number }[]; wins?: number; losses?: number; winRate?: number | null; expectancy?: number; netPnl?: number; maxDrawdown?: number; barsEvaluated?: number; candlesUsed?: number; inSample?: { trades: number; wins: number; winRate: number | null }; outOfSample?: { trades: number; wins: number; winRate: number | null }; scriptErrors?: { count: number; first?: string } }
const wilson = (w: number, n: number): [number, number] => {
  if (n <= 0) return [0, 0]
  const z = 1.96, p = w / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [((c - m) / d) * 100, ((c + m) / d) * 100]
}
function PanelBacktest({ panel, run, ctl }: { panel: ScriptPanelSpec; run: PanelRun | null; ctl: PanelControls }) {
  const rowAssets = useMemo(() => {
    const out: string[] = []
    for (const g of run?.groups ?? []) for (const r of g.rows) if (!out.includes(r.asset)) out.push(r.asset)
    return out
  }, [run])
  const [asset, setAsset] = useState('')
  const [candles, setCandles] = useState('3000')
  const [oosPct, setOosPct] = useState('30')
  const [payout, setPayout] = useState('85')
  const [busy, setBusy] = useState(false)
  const [rows, setRows] = useState<{ asset: string; res: BtRes }[]>([])
  const stop = useRef(false)
  const planTime = usePlanTime()
  const tf = (ctl.tf ?? run?.tf ?? panel.tf) as string
  const inputs = useMemo(() => {
    const o: Record<string, number | boolean | string> = {}
    for (const i of run?.inputs ?? []) o[i.decl.name] = i.value
    return { ...o, ...ctl.inputs }
  }, [run, ctl.inputs])
  const go = async (list: string[]) => {
    if (!list.length) return
    stop.current = false
    setBusy(true)
    setRows([])
    const n = Math.max(200, Math.min(5000, Math.round(Number(candles) || 3000)))
    for (const a of list) {
      if (stop.current) break
      try {
        const res = await osPost<BtRes>('/meta_strategy_backtest', { script: panel.script, asset: a, tf, candles: n, scriptExpiry: true, scriptExpiryMaxBars: 60, ...planTime.extra, payout: (Number(payout) || 85) / 100, outOfSampleBars: Math.round((n * (Number(oosPct) || 30)) / 100), inputs })
        setRows((r) => [...r, { asset: a, res }])
      } catch (e) {
        setRows((r) => [...r, { asset: a, res: { ok: false, error: e instanceof Error ? e.message : String(e) } }])
      }
    }
    setBusy(false)
  }
  const be = (100 / (1 + (Number(payout) || 85) / 100))
  const sel = asset || rowAssets[0] || run?.focus || ''
  const inp = 'h-6 rounded border border-[#1c2739] bg-[#101828] px-1 font-mono text-[10px] text-[#aab6cc]'
  return (
    <div className="m-2 rounded-lg border border-[#1c2739] bg-[#0b111c] p-2">
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-cyan-300">Backtest this panel</span>
        <select value={sel} onChange={(e) => setAsset(e.target.value)} className={inp}>{(rowAssets.length ? rowAssets : [run?.focus ?? '']).map((a) => <option key={a}>{a}</option>)}</select>
        <span className="font-mono text-[9px] text-[#4b5a72]">bars</span>
        <select value={candles} onChange={(e) => setCandles(e.target.value)} className={inp}>{['1500', '3000', '5000'].map((v) => <option key={v}>{v}</option>)}</select>
        <span className="font-mono text-[9px] text-[#4b5a72]">held-out %</span>
        <input value={oosPct} onChange={(e) => setOosPct(e.target.value)} className={`${inp} w-10`} />
        <span className="font-mono text-[9px] text-[#4b5a72]">payout %</span>
        <input value={payout} onChange={(e) => setPayout(e.target.value)} className={`${inp} w-10`} />
        <button type="button" disabled={busy || !sel} onClick={() => void go([sel])} className="rounded border border-cyan-700 px-2 py-0.5 font-mono text-[9px] uppercase text-cyan-300 hover:bg-cyan-950 disabled:opacity-40">{busy ? 'running...' : 'run'}</button>
        {rowAssets.length > 1 && <button type="button" disabled={busy} onClick={() => void go(rowAssets)} className="rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 disabled:opacity-40">run all rows</button>}
        {busy && <button type="button" onClick={() => { stop.current = true }} className="rounded border border-rose-700 px-2 py-0.5 font-mono text-[9px] uppercase text-rose-300">stop</button>}
        <span className="ml-auto font-mono text-[9px] text-[#4b5a72]">{tf} · break-even {be.toFixed(1)}%</span>
      </div>
      <div className="mb-1.5 flex flex-col gap-1.5">{planTime.ui}</div>
      <div className="mb-1.5">
        <ScanPanel
          label="this panel's script at a fixed expiry per cell (the script's own `expiry =` is ignored here)"
          run={async (t, eb) => {
            const n = Math.max(200, Math.min(5000, Math.round(Number(candles) || 3000)))
            const res = await osPost<BtRes>('/meta_strategy_backtest', { script: panel.script, asset: sel, tf: t, candles: n, expiryBars: eb, payout: (Number(payout) || 85) / 100, ...planTime.extra, inputs })
            if (!res.ok) throw new Error(res.error ?? 'failed')
            const tr = res.trades ?? []
            const w = tr.filter((x) => x.win).length
            const [lo] = wilson(w, tr.length)
            return { trades: tr.length, winRate: tr.length ? (w / tr.length) * 100 : 0, winLow: tr.length ? lo : undefined, netPnl: res.compound ? res.compound.netUsd : res.netPnl, expectancy: res.expectancy }
          }}
        />
      </div>
      {rows.length > 0 && (
        <table className="w-full font-mono text-[10.5px]">
          <thead><tr className="text-left text-[9px] uppercase tracking-wider text-[#4b5a72]">{['pair', 'trades', 'win %', '95% CI', 'call / put', 'exp / $1', 'net / $1', 'held-out win %', 'first part'].map((h) => <th key={h} className="px-2 py-1 font-medium">{h}</th>)}</tr></thead>
          <tbody>
            {rows.map(({ asset: a, res }) => {
              if (!res.ok) return <tr key={a} className="border-t border-[#1c2739]"><td className="px-2 py-1 text-[#e6edf7]">{a}</td><td className="px-2 py-1 text-rose-400" colSpan={8}>{(res.error ?? 'failed').slice(0, 160)}</td></tr>
              const t = res.trades ?? []
              const n = t.length, w = t.filter((x) => x.win).length
              const [lo, hi] = wilson(w, n)
              const wr = n ? (w / n) * 100 : 0
              const calls = t.filter((x) => x.direction === 'call').length
              const oos = res.outOfSample, ins = res.inSample
              return (
                <tr key={a} className="border-t border-[#1c2739]">
                  <td className="px-2 py-1 text-[#e6edf7]">{a}</td>
                  <td className={`px-2 py-1 ${n < 30 ? 'text-amber-400' : 'text-[#aab6cc]'}`} title={n < 30 ? 'under 30 trades: noise' : undefined}>{n}</td>
                  <td className={`px-2 py-1 font-bold ${!n ? 'text-[#4b5a72]' : wr >= be ? 'text-emerald-400' : 'text-rose-400'}`}>{n ? wr.toFixed(1) : '-'}</td>
                  <td className={`px-2 py-1 ${n && lo > be ? 'text-emerald-400' : 'text-[#7c8aa5]'}`} title={n && lo > be ? 'lower bound clears break-even' : 'lower bound does not clear break-even: not proven'}>{n ? `${lo.toFixed(0)}-${hi.toFixed(0)}` : '-'}</td>
                  <td className="px-2 py-1 text-[#aab6cc]">{calls} / {n - calls}</td>
                  <td className={`px-2 py-1 ${(res.expectancy ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{res.expectancy === undefined ? '-' : res.expectancy.toFixed(2)}</td>
                  <td className="px-2 py-1 text-[#aab6cc]">{res.netPnl === undefined ? '-' : res.netPnl.toFixed(1)}</td>
                  <td className={`px-2 py-1 ${oos && oos.winRate !== null && oos.winRate * 100 >= be ? 'text-emerald-400' : 'text-[#7c8aa5]'}`}>{oos && oos.trades ? `${((oos.winRate ?? 0) * 100).toFixed(1)} (${oos.trades})` : '-'}</td>
                  <td className="px-2 py-1 text-[#7c8aa5]">{ins && ins.trades ? `${((ins.winRate ?? 0) * 100).toFixed(1)} (${ins.trades})` : '-'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {rows.filter((r) => r.res.ok && (r.res.compound || r.res.skippedByTime)).map(({ asset: a, res }) => (
        <div key={a} className="mt-1 font-mono text-[9.5px] text-[#9aa8bd]">
          {a}: {res.skippedByTime ? `${res.skippedByTime} signals skipped by the time filter` : ''}
          {res.compound ? ` · compounding $${res.compound.startPot} -> $${res.compound.endPot.toFixed(2)} (net ${res.compound.netUsd >= 0 ? '+' : ''}$${res.compound.netUsd.toFixed(2)}, max stake $${res.compound.maxStake.toFixed(2)}, max drawdown $${res.compound.maxDrawdownUsd.toFixed(2)}, ${res.compound.taken} trades taken${res.compound.halted ? `, HALTED - ${res.compound.skippedHalted} later signals not traded` : ''})` : ''}
        </div>
      ))}
      {rows.some((r) => r.res.ok && (r.res.trades ?? []).length === 0) && <div className="mt-1 font-mono text-[9px] text-amber-400">0 trades = the script never fired on these bars (for a lead/lag panel: no stable lead was ever found), which is itself the answer. Try more bars or a different timeframe.</div>}
      {rows.some((r) => r.res.scriptErrors) && <div className="mt-1 font-mono text-[9px] text-rose-400">script errors on some bars: {rows.find((r) => r.res.scriptErrors)?.res.scriptErrors?.first}</div>}
      <div className="mt-1.5 font-mono text-[9px] leading-snug text-[#4b5a72]">
        Replays this script bar by bar over archived candles; every bar sees only data closed up to itself, and a lead/lag script re-estimates its lead from the past at each bar, so a high win rate here means the lead really did predict ahead before, not that it was fitted afterwards. It is still one pair and one window: the held-out column is the last {oosPct}% of bars, and a result is only believable when the 95% CI lower bound clears break-even and the held-out part agrees. Archived bars may include simulated-feed periods.
      </div>
    </div>
  )
}

export function ScriptPanelRunner({ panel, asset, onPick, onEdit, onOpenTab }: { panel: ScriptPanelSpec; asset: string; onPick?: (asset: string, tf: Timeframe) => void; onEdit?: (id: string) => void; onOpenTab?: (name: string) => void }) {
  const [run, setRun] = useState<PanelRun | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [ctl, setCtl] = useState<PanelControls>(() => loadCtl(panel.id))
  const ctlRef = useRef(ctl)
  ctlRef.current = ctl
  const busy = useRef(false)
  const [showBt, setShowBt] = useState(false)
  const load = useCallback(async (force?: boolean) => {
    if (busy.current) return
    busy.current = true
    try {
      const c = ctlRef.current
      const r = await runScriptPanel(panel.id, asset, force, { tf: c.tf, source: c.source, otc: c.otc, inputs: c.inputs })
      if (r.ok) { setRun(r); setErr(null) } else setErr(r.error)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      busy.current = false
    }
  }, [panel.id, asset])
  useEffect(() => { try { localStorage.setItem(ctlKey(panel.id), JSON.stringify({ tf: ctl.tf, source: ctl.source, otc: ctl.otc, inputs: ctl.inputs, filter: ctl.filter })) } catch { /* storage blocked */ } }, [ctl, panel.id])
  // the controls ARE the panel's settings: push the timeframe chip + input values to the kernel (debounced) so strategies / bots reading this panel with MSL panels.* follow them
  useEffect(() => {
    if (!ctl.tf && !Object.keys(ctl.inputs).length) return
    const t = setTimeout(() => { void saveScriptPanelLive(panel.id, { tf: ctl.tf, inputs: ctl.inputs }).catch(() => undefined) }, 700)
    return () => clearTimeout(t)
  }, [ctl.tf, ctl.inputs, panel.id])
  // a control change re-runs right away (the kernel result for the old settings is stale)
  const ctlSig = JSON.stringify([ctl.tf, ctl.source, ctl.otc, ctl.inputs])
  useEffect(() => { void load(true) }, [ctlSig, load])
  useEffect(() => {
    // a script's own panel.refresh(sec) wins over the saved refresh (the kernel reports the effective value)
    const t = setInterval(() => void load(), Math.max(1, (run as { refreshSec?: number } | null)?.refreshSec ?? panel.refreshSec) * 1000)
    return () => clearInterval(t)
  }, [load, panel.refreshSec, panel.updatedAt, run])
  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <div className="flex items-center gap-2 border-b border-[#141d2e] px-2 py-1">
        <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-cyan-300">{run?.title ?? panel.name}</span>
        <span className="font-mono text-[8.5px] text-[#4b5a72]">focus {asset}</span>
        <span className="ml-auto flex gap-1">
          {(ctl.tf || ctl.source || ctl.otc !== undefined || Object.keys(ctl.inputs).length > 0) && <button type="button" onClick={() => { setCtl(emptyControls()); void saveScriptPanelLive(panel.id, { reset: true }).catch(() => undefined) }} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[8.5px] uppercase text-[#aab6cc] hover:border-cyan-500/50">reset controls</button>}
          <button type="button" onClick={() => setShowBt((v) => !v)} className={`rounded border px-1.5 py-0.5 font-mono text-[8.5px] uppercase hover:border-cyan-500/50 ${showBt ? 'border-cyan-500/60 text-cyan-300' : 'border-[#2a3750] text-[#aab6cc]'}`}>backtest</button>
          <button type="button" onClick={() => void load(true)} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[8.5px] uppercase text-[#aab6cc] hover:border-cyan-500/50">refresh</button>
          {onEdit && <button type="button" onClick={() => onEdit(panel.id)} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[8.5px] uppercase text-[#aab6cc] hover:border-cyan-500/50">edit</button>}
        </span>
      </div>
      {showBt && <PanelBacktest panel={panel} run={run} ctl={ctl} />}
      {err && <div className="m-2 rounded border border-rose-500/30 bg-rose-500/10 p-2 font-mono text-[10px] text-rose-300">{err}</div>}
      {run ? <PanelViewer run={run} ctl={ctl} onCtl={setCtl} onPick={onPick} onOpenTab={onOpenTab} onRefresh={() => void load(true)} /> : !err && <div className="p-3 font-mono text-[10px] text-[#4b5a72]">loading...</div>}
    </div>
  )
}
