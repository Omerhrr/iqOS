'use client'

// IQAIR//OS - Indicator registry picker: browse 100+ indicators, add overlays & sub-panes
import { useEffect, useMemo, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import type { RegistryEntry } from '@/lib/os/client'
import { osGet, osPost } from '@/lib/os/client'

interface Props {
  open: boolean
  onOpenChange: (v: boolean) => void
  registry: RegistryEntry[]
  activeOverlays: string[]
  activeSubs: string[]
  onAddOverlay: (id: string, params?: Record<string, number>) => void
  onAddSub: (id: string, params?: Record<string, number>) => void
  onRemoveOverlay: (id: string) => void
  onRemoveSub: (id: string) => void
  /** re-fetch the registry after a custom (MSL) indicator was saved or deleted */
  onReload?: () => void
}

interface CustomSpec { id: string; name: string; script: string }
const CHART_TEMPLATE = `plot.title("Smooth candles")\ninput n = 3 min 1 max 20 "Smoothing"\n// each bar: open = previous smoothed close, close = SMA(n); wicks stay real\nplot.candle(ind.sma(n)[-2], px.high[-1], px.low[-1], ind.sma(n)[-1])\n`
const TEMPLATE = `plot.title("My RSI")\nplot.pane("sub")\nplot.category("momentum")\nplot.desc("RSI with overbought/oversold shading")\ninput len = 14 min 2 max 50 "Length"\nplot.line("rsi", ind.rsi(len)[-1], "#38bdf8")\nplot.level(30)\nplot.level(70)\nplot.band(0, 100)\nplot.zone(ind.rsi(len)[-1] > 70, "rgba(244,63,94,0.12)")\nplot.zone(ind.rsi(len)[-1] < 30, "rgba(16,185,129,0.12)")\nplot.marker(ind.rsi(len)[-1] < 30, "up", "OS")\n`

const CATS = ['all', 'overlap', 'momentum', 'trend', 'volatility', 'volume', 'cycle', 'statistic', 'structural'] as const
const CAT_COLOR: Record<string, string> = {
  overlap: '#38bdf8',
  momentum: '#f59e0b',
  trend: '#10b981',
  volatility: '#a78bfa',
  volume: '#e879f9',
  cycle: '#2dd4bf',
  statistic: '#facc15',
  patterns: '#f43f5e',
}

export default function IndicatorPicker({
  open,
  onOpenChange,
  registry,
  activeOverlays,
  activeSubs,
  onAddOverlay,
  onAddSub,
  onRemoveOverlay,
  onRemoveSub,
  onReload,
}: Props) {
  const [cat, setCat] = useState<(typeof CATS)[number]>('all')
  const [q, setQ] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [mode, setMode] = useState<'indicator' | 'chart'>('indicator')
  const [custom, setCustom] = useState<CustomSpec[]>([])
  const [edId, setEdId] = useState<string | undefined>()
  const [edName, setEdName] = useState('')
  const [edScript, setEdScript] = useState(TEMPLATE)
  const [edMsg, setEdMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const loadCustom = () => {
    if (mode === 'chart') void osGet<{ ok: boolean; chartTypes: CustomSpec[] }>('/msl_chart_types').then((d) => { if (d.ok) setCustom(d.chartTypes) }).catch(() => {})
    else void osGet<{ ok: boolean; indicators: CustomSpec[] }>('/msl_indicators').then((d) => { if (d.ok) setCustom(d.indicators) }).catch(() => {})
  }
  const changed = () => { loadCustom(); if (mode === 'chart') window.dispatchEvent(new Event('msl-chart-types-changed')); else onReload?.() }
  const switchMode = (m: 'indicator' | 'chart') => { setMode(m); setCustom([]); setEdId(undefined); setEdName(''); setEdScript(m === 'chart' ? CHART_TEMPLATE : TEMPLATE); setEdMsg(null) }
  useEffect(() => { if (open && editing) loadCustom() }, [open, editing, mode])
  const testIt = async () => {
    setBusy(true); setEdMsg(null)
    try {
      if (mode === 'chart') {
        const c = await osPost<{ ok: boolean; error?: string; bars?: number }>('/msl_chart_type_test', { script: edScript })
        setEdMsg(c.ok ? { ok: true, text: `OK - ${c.bars} bar(s) drawn` } : { ok: false, text: c.error ?? 'failed' })
        setBusy(false)
        return
      }
      const d = await osPost<{ ok: boolean; error?: string; live?: boolean; note?: string; series?: { lines: unknown[]; markers?: unknown[]; zones?: unknown[]; hist?: unknown } }>('/msl_indicator_test', { script: edScript })
      if (d.ok && d.live) { setEdMsg({ ok: true, text: d.note ?? 'live indicator' }); setBusy(false); return }
      setEdMsg(d.ok && d.series ? { ok: true, text: `OK - ${d.series.lines.length} line(s)${d.series.hist ? ', histogram' : ''}${d.series.markers?.length ? `, ${d.series.markers.length} marker(s)` : ''}${d.series.zones?.length ? `, ${d.series.zones.length} zone set(s)` : ''}` } : { ok: false, text: d.error ?? 'failed' })
    } catch (e) { setEdMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
    setBusy(false)
  }
  const saveIt = async () => {
    setBusy(true); setEdMsg(null)
    try {
      if (mode === 'chart') {
        const c = await osPost<{ ok: boolean; error?: string; chartType?: CustomSpec }>('/msl_chart_type_save', { id: edId, name: edName || undefined, script: edScript })
        if (c.ok && c.chartType) { setEdId(c.chartType.id); setEdMsg({ ok: true, text: `Saved - pick "${c.chartType.name} (MSL)" in the chart-type dropdown` }); changed() }
        else setEdMsg({ ok: false, text: c.error ?? 'save failed' })
        setBusy(false)
        return
      }
      const d = await osPost<{ ok: boolean; error?: string; indicator?: CustomSpec }>('/msl_indicator_save', { id: edId, name: edName || undefined, script: edScript })
      if (d.ok && d.indicator) { setEdId(d.indicator.id); setEdMsg({ ok: true, text: `Saved as "${d.indicator.name}" - find it in the list below (search "${d.indicator.name}")` }); changed() }
      else setEdMsg({ ok: false, text: d.error ?? 'save failed' })
    } catch (e) { setEdMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
    setBusy(false)
  }
  const deleteIt = async (id: string) => {
    await osPost(mode === 'chart' ? '/msl_chart_type_delete' : '/msl_indicator_delete', { id }).catch(() => {})
    if (edId === id) { setEdId(undefined); setEdName('') }
    changed()
  }
  const [paramVals, setParamVals] = useState<Record<string, Record<string, number>>>({})

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return registry.filter((r) => {
      if (cat !== 'all' && r.category !== cat) return false
      if (needle && !r.name.toLowerCase().includes(needle) && !r.id.includes(needle)) return false
      return true
    })
  }, [registry, cat, q])

  const handleAdd = (r: RegistryEntry) => {
    const params = paramVals[r.id]
    if (r.pane === 'overlay') {
      if (activeOverlays.includes(r.id)) onRemoveOverlay(r.id)
      else onAddOverlay(r.id, params)
    } else {
      if (activeSubs.includes(r.id)) onRemoveSub(r.id)
      else onAddSub(r.id, params)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl border-[#1c2739] bg-[#0b111c] p-0 text-[#dbe4f0]">
        <DialogHeader className="border-b border-[#1c2739] px-4 py-3">
          <DialogTitle className="flex items-center justify-between text-[13px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">
            <span>Indicator Library</span>
            <span className="font-mono text-[10px] text-cyan-400">{registry.length} loaded</span>
          </DialogTitle>
        </DialogHeader>

        <div className="flex items-center justify-between px-4 pt-2">
          <span className="font-mono text-[9px] text-[#4b5a72]">custom indicators are MSL scripts using plot.*</span>
          <Button size="sm" variant="outline" onClick={() => setEditing((v) => !v)} className="h-6 border-amber-500/40 px-2 text-[10px] font-bold uppercase text-amber-300 hover:bg-amber-500/10">
            {editing ? 'Hide MSL editor' : '+ MSL indicator'}
          </Button>
        </div>
        {editing && (
          <div className="mx-4 mt-2 rounded border border-amber-500/30 bg-[#0d1420] p-2">
            <div className="mb-2 flex gap-1">
              {(['indicator', 'chart'] as const).map((m) => (
                <button key={m} onClick={() => switchMode(m)} className={`rounded px-2 py-0.5 font-mono text-[9px] font-bold uppercase ${mode === m ? 'bg-amber-500/20 text-amber-200' : 'bg-[#101828] text-[#4b5a72]'}`}>{m === 'chart' ? 'chart type' : 'indicator'}</button>
              ))}
            </div>
            <div className="flex gap-2">
              <input value={edName} onChange={(e) => setEdName(e.target.value)} placeholder="name (default: plot.title)" className="w-48 rounded border border-[#1c2739] bg-[#101828] px-2 py-1 font-mono text-[10px] text-[#e2e8f0] outline-none" />
              <div className="flex flex-1 flex-wrap items-center gap-1">
                {custom.map((c) => (
                  <span key={c.id} className={`flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[9px] ${edId === c.id ? 'bg-amber-500/20 text-amber-200' : 'bg-[#101828] text-[#7c8aa5]'}`}>
                    <button onClick={() => { setEdId(c.id); setEdName(c.name); setEdScript(c.script); setEdMsg(null) }}>{c.name}</button>
                    <button onClick={() => void deleteIt(c.id)} className="text-rose-400" title="delete">x</button>
                  </span>
                ))}
                <button onClick={() => { setEdId(undefined); setEdName(''); setEdScript(mode === 'chart' ? CHART_TEMPLATE : TEMPLATE); setEdMsg(null) }} className="rounded bg-[#101828] px-1.5 py-0.5 font-mono text-[9px] text-cyan-300">new</button>
              </div>
            </div>
            <textarea value={edScript} onChange={(e) => setEdScript(e.target.value)} spellCheck={false} rows={10} className="mt-2 w-full resize-y rounded border border-[#1c2739] bg-[#080d16] p-2 font-mono text-[10px] leading-4 text-[#cbd5e1] outline-none focus:border-amber-500/50" />
            <div className="mt-1 flex items-center gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void testIt()} className="h-6 px-2 text-[10px] font-bold uppercase">Test</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void saveIt()} className="h-6 border-emerald-500/40 px-2 text-[10px] font-bold uppercase text-emerald-300">{edId ? 'Update' : 'Save'}</Button>
              {edMsg && <span className={`min-w-0 truncate font-mono text-[9px] ${edMsg.ok ? 'text-emerald-400' : 'text-rose-400'}`} title={edMsg.text}>{edMsg.text}</span>}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-1 px-4 pt-3">
          {CATS.map((c) => (
            <button
              key={c}
              onClick={() => setCat(c)}
              className={`rounded px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wider transition-colors ${
                cat === c ? 'bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-500/40' : 'bg-[#101828] text-[#4b5a72] hover:text-[#aab6cc]'
              }`}
            >
              {c}
            </button>
          ))}
        </div>

        <div className="px-4 pt-2">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search indicators…"
            className="w-full rounded border border-[#1c2739] bg-[#101828] px-2 py-1.5 font-mono text-[11px] text-[#e2e8f0] placeholder-[#3d4d66] outline-none focus:border-cyan-500/50"
          />
        </div>

        <div className="max-h-[46vh] overflow-y-auto px-2 py-2">
          {filtered.map((r) => {
            const isActive = r.pane === 'overlay' ? activeOverlays.includes(r.id) : activeSubs.includes(r.id)
            const isExp = expanded === r.id
            return (
              <div key={r.id} className={`mb-1 rounded border px-2.5 py-2 transition-colors ${isActive ? 'border-cyan-500/40 bg-cyan-500/5' : 'border-[#1c2739] bg-[#0d1420]'}`}>
                <div className="flex items-center justify-between gap-2">
                  <button className="min-w-0 flex-1 text-left" onClick={() => setExpanded(isExp ? null : r.id)}>
                    <div className="flex items-center gap-2">
                      <span className="text-[12px] font-semibold text-[#dbe4f0]">{r.name}</span>
                      {r.id.startsWith('msl_') && <span className="rounded bg-amber-500/15 px-1 text-[8px] font-mono uppercase text-amber-300">MSL</span>}
                      <span className="rounded px-1 text-[8px] font-mono uppercase" style={{ color: CAT_COLOR[r.category], background: `${CAT_COLOR[r.category]}14` }}>
                        {r.category}
                      </span>
                      <span className={`rounded px-1 text-[8px] font-mono uppercase ${r.pane === 'overlay' ? 'bg-emerald-500/10 text-emerald-400' : 'bg-violet-500/10 text-violet-400'}`}>
                        {r.pane === 'overlay' ? 'on chart' : 'sub-pane'}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[#4b5a72]">{r.description}</div>
                  </button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleAdd(r)}
                    className={`h-7 shrink-0 px-2 text-[10px] font-bold uppercase ${
                      isActive ? 'border-rose-500/40 text-rose-400 hover:bg-rose-500/10' : 'border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/10'
                    }`}
                  >
                    {isActive ? 'Remove' : 'Add'}
                  </Button>
                </div>
                {isExp && r.params.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-2 border-t border-[#1c2739] pt-2">
                    {r.params.map((pp) => {
                      const cur = paramVals[r.id]?.[pp.key] ?? pp.default
                      return (
                        <label key={pp.key} className="flex items-center gap-1 font-mono text-[9px] text-[#7c8aa5]">
                          {pp.label}
                          <input
                            type="number"
                            value={cur}
                            min={pp.min}
                            max={pp.max}
                            step={pp.step ?? 1}
                            onChange={(e) =>
                              setParamVals((prev) => ({
                                ...prev,
                                [r.id]: { ...prev[r.id], [pp.key]: Number(e.target.value) },
                              }))
                            }
                            className="w-16 rounded border border-[#1c2739] bg-[#101828] px-1 py-0.5 text-right text-[10px] text-[#e2e8f0]"
                          />
                        </label>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        <div className="flex items-center justify-between border-t border-[#1c2739] px-4 py-2 font-mono text-[9px] text-[#4b5a72]">
          <span>
            active overlays: {activeOverlays.length ? activeOverlays.join(', ') : 'none'} · sub-panes:{' '}
            {activeSubs.length ? activeSubs.join(', ') : 'none'}
          </span>
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)} className="h-6 text-[10px] text-[#7c8aa5]">
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
