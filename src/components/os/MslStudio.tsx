'use client'

// IQAIR//OS - Indicator Studio + Chart Studio
// The same idea as Meta-Strategy (strategies) and Panel Builder (panels), for the chart: every indicator of the library and every chart type that can be written as a bar transform is shown as MSL source you can read,
// edit and test. Built-ins are forked ("save as custom") or taken over ("replace built-in" - plot.replaces); your own scripts live in the kernel (data/msl_custom.json) and show up in the Indicator Library / chart-type list.
// Backed by /msl_builtin_indicators, /msl_builtin_charts, /msl_indicators, /msl_chart_types and the save / delete / test routes (kernel plugins/mslcustom.ts).

import { useCallback, useEffect, useMemo, useState } from 'react'
import { CHART_TYPES, osGet, osPost } from '@/lib/os/client'

interface BuiltinInd { id: string; name: string; category: string; pane: 'overlay' | 'sub'; tier: 'native' | 'formula' | 'bridge'; partial: boolean; source: string; params: { key: string; label: string; default: number }[] }
interface Custom { id: string; name: string; script: string; updatedAt: number }
interface Series { time: number[]; lines: { key: string; color: string; values: (number | null)[] }[]; hist?: { values: (number | null)[] }; levels?: number[] }
interface Bar { time: number; open: number; high: number; low: number; close: number }

const field = 'rounded border border-[#2a3750] bg-[#05080f] px-1.5 py-1 font-mono text-[10px] text-[#dbe4f0] outline-none focus:border-cyan-500/60'
const btn = 'rounded border px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider transition-colors disabled:opacity-40'
const TIER_STYLE: Record<string, string> = { native: 'bg-emerald-500/15 text-emerald-300', formula: 'bg-cyan-500/15 text-cyan-300', bridge: 'bg-amber-500/15 text-amber-300', custom: 'bg-violet-500/15 text-violet-300', engine: 'bg-[#1c2739] text-[#7c8aa5]' }
const TIER_HINT: Record<string, string> = {
  native: 'one native ind.* call does the maths - real, editable source',
  formula: 'the maths is written out in MSL',
  bridge: 'engine-backed: the maths runs in TypeScript, reached with ind.builtin(). Replace that call to take it over.',
}

const IND_TEMPLATE = `plot.title("My indicator")
plot.pane("sub")
plot.category("momentum")
plot.desc("what it shows")
input len = 14 min 2 max 100 "Length"
plot.line("rsi", ind.rsi(len)[-1], "#38bdf8")
plot.level(30)
plot.level(70)
plot.band(0, 100)
plot.zone(ind.rsi(len)[-1] > 70, "rgba(244,63,94,0.12)")
plot.marker(ind.rsi(len)[-1] < 30, "up", "OS")
`
const CHART_TEMPLATE = `plot.title("Smooth candles")
input n = 3 min 1 max 20 "Smoothing"
# open = previous smoothed close, close = SMA(n); wicks stay real
plot.candle(ind.sma(n)[-2], px.high[-1], px.low[-1], ind.sma(n)[-1])
`

function Spark({ s }: { s: Series }) {
  const w = 460, h = 90
  const n = s.time.length
  const all: number[] = []
  for (const l of s.lines) for (const v of l.values) if (v !== null && Number.isFinite(v)) all.push(v)
  if (s.hist) for (const v of s.hist.values) if (v !== null && Number.isFinite(v)) all.push(v)
  if (!all.length || n < 2) return <div className="font-mono text-[9px] text-[#4b5a72]">no points to draw</div>
  const lo = Math.min(...all), hi = Math.max(...all), span = hi - lo || 1
  const x = (i: number) => (i / (n - 1)) * w
  const y = (v: number) => h - 4 - ((v - lo) / span) * (h - 8)
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-[90px] w-full rounded border border-[#1c2739] bg-[#05080f]">
      {(s.levels ?? []).filter((v) => v >= lo && v <= hi).map((v) => <line key={v} x1={0} x2={w} y1={y(v)} y2={y(v)} stroke="#334155" strokeDasharray="3 3" />)}
      {s.hist && s.hist.values.map((v, i) => (v !== null && Number.isFinite(v) ? <line key={i} x1={x(i)} x2={x(i)} y1={y(Math.max(lo, Math.min(hi, 0)))} y2={y(v)} stroke={v >= 0 ? '#10b98199' : '#f43f5e99'} strokeWidth={1.5} /> : null))}
      {s.lines.map((l) => {
        let d = '', pen = false
        l.values.forEach((v, i) => { if (v === null || !Number.isFinite(v)) { pen = false; return } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)} `; pen = true })
        return <path key={l.key} d={d} fill="none" stroke={l.color} strokeWidth={1.2} />
      })}
    </svg>
  )
}

function Candles({ bars }: { bars: Bar[] }) {
  const w = 460, h = 110
  if (bars.length < 2) return null
  const lo = Math.min(...bars.map((b) => b.low)), hi = Math.max(...bars.map((b) => b.high)), span = hi - lo || 1
  const y = (v: number) => h - 4 - ((v - lo) / span) * (h - 8)
  const cw = w / bars.length
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-[110px] w-full rounded border border-[#1c2739] bg-[#05080f]">
      {bars.map((b, i) => {
        const up = b.close >= b.open, c = up ? '#10b981' : '#f43f5e', cx = i * cw + cw / 2
        return <g key={b.time}><line x1={cx} x2={cx} y1={y(b.high)} y2={y(b.low)} stroke={c} /><rect x={cx - cw * 0.32} width={cw * 0.64} y={y(Math.max(b.open, b.close))} height={Math.max(1, Math.abs(y(b.open) - y(b.close)))} fill={c} /></g>
      })}
    </svg>
  )
}

type Sel = { kind: 'builtin' | 'custom' | 'new'; id?: string }

export function IndicatorStudio({ asset, tf }: { asset: string; tf: string }) {
  const [builtin, setBuiltin] = useState<BuiltinInd[]>([])
  const [replaced, setReplaced] = useState<Record<string, string>>({})
  const [custom, setCustom] = useState<Custom[]>([])
  const [sel, setSel] = useState<Sel>({ kind: 'new' })
  const [name, setName] = useState('')
  const [src, setSrc] = useState(IND_TEMPLATE)
  const [q, setQ] = useState('')
  const [tier, setTier] = useState<'all' | 'native' | 'formula' | 'bridge'>('all')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [series, setSeries] = useState<Series | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async () => {
    try {
      const [b, c] = await Promise.all([osGet<{ ok: boolean; indicators: BuiltinInd[]; replaced: Record<string, string> }>('/msl_builtin_indicators'), osGet<{ ok: boolean; indicators: Custom[] }>('/msl_indicators')])
      if (b.ok) { setBuiltin(b.indicators); setReplaced(b.replaced) }
      if (c.ok) setCustom(c.indicators)
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
  }, [])
  useEffect(() => { void reload() }, [reload])

  const cur = sel.kind === 'builtin' ? builtin.find((b) => b.id === sel.id) : undefined
  const needle = q.trim().toLowerCase()
  const builtinShown = useMemo(() => builtin.filter((b) => (tier === 'all' || b.tier === tier) && (!needle || b.name.toLowerCase().includes(needle) || b.id.includes(needle))), [builtin, tier, needle])
  const customShown = useMemo(() => custom.filter((c) => !needle || c.name.toLowerCase().includes(needle)), [custom, needle])

  const pick = (s: Sel, text: string, nm: string) => { setSel(s); setSrc(text); setName(nm); setMsg(null); setSeries(null) }
  const changed = async () => { await reload(); window.dispatchEvent(new Event('msl-indicators-changed')) }

  const test = async () => {
    setBusy(true); setMsg(null); setSeries(null)
    try {
      const d = await osPost<{ ok: boolean; error?: string; live?: boolean; note?: string; series?: Series }>('/msl_indicator_test', { script: src, asset, tf })
      if (!d.ok) setMsg({ ok: false, text: d.error ?? 'failed' })
      else if (d.live) setMsg({ ok: true, text: d.note ?? 'live indicator' })
      else { setSeries(d.series ?? null); setMsg({ ok: true, text: `OK - ${d.series?.lines.length ?? 0} line(s) on ${asset} ${tf}` }) }
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
    setBusy(false)
  }
  const save = async (replaceId?: string) => {
    setBusy(true); setMsg(null)
    let script = src
    if (replaceId && !/plot\.replaces\s*\(/.test(script)) script = `plot.replaces("${replaceId}")\n${script}`
    try {
      const d = await osPost<{ ok: boolean; error?: string; indicator?: Custom }>('/msl_indicator_save', { id: sel.kind === 'custom' ? sel.id : undefined, name: name || undefined, script })
      if (d.ok && d.indicator) { setSel({ kind: 'custom', id: d.indicator.id }); setSrc(script); setName(d.indicator.name); setMsg({ ok: true, text: replaceId ? `Saved - it now replaces the built-in "${replaceId}" everywhere in the library` : `Saved "${d.indicator.name}" - it is in the Indicator Library` }); await changed() }
      else setMsg({ ok: false, text: d.error ?? 'save failed' })
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
    setBusy(false)
  }
  const del = async () => {
    if (sel.kind !== 'custom' || !sel.id) return
    setBusy(true)
    await osPost('/msl_indicator_delete', { id: sel.id }).catch(() => {})
    pick({ kind: 'new' }, IND_TEMPLATE, '')
    await changed(); setBusy(false)
    setMsg({ ok: true, text: 'Deleted (a built-in it replaced is restored)' })
  }
  const addToChart = (id: string, pane: 'overlay' | 'sub') => window.dispatchEvent(new CustomEvent('msl-add-indicator', { detail: { id, pane } }))

  const myReplace = sel.kind === 'custom' && sel.id ? Object.entries(replaced).find(([, s]) => s === sel.id)?.[0] : undefined
  const spec = sel.kind === 'custom' ? custom.find((c) => c.id === sel.id) : undefined
  const libId = myReplace ?? (sel.kind === 'custom' ? sel.id : cur?.id)
  const libPane = (): 'overlay' | 'sub' => (cur ? cur.pane : /plot\.pane\s*\(\s*"overlay"/.test(src) ? 'overlay' : 'sub')

  return (
    <div className="flex h-full min-h-0 gap-2 p-2">
      <div className="flex w-[260px] shrink-0 flex-col gap-1 min-h-0">
        <div className="flex gap-1">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search indicators" className={`${field} min-w-0 flex-1`} />
          <button onClick={() => pick({ kind: 'new' }, IND_TEMPLATE, '')} className={`${btn} border-amber-500/40 text-amber-300 hover:bg-amber-500/10`}>+ New</button>
        </div>
        <div className="flex gap-1">
          {(['all', 'native', 'formula', 'bridge'] as const).map((t) => <button key={t} onClick={() => setTier(t)} className={`rounded px-1.5 py-0.5 font-mono text-[8.5px] uppercase ${tier === t ? 'bg-cyan-500/15 text-cyan-300' : 'bg-[#101828] text-[#4b5a72]'}`}>{t}</button>)}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto rounded border border-[#1c2739] bg-[#0b111c] p-1">
          {customShown.length > 0 && <div className="px-1 pb-0.5 pt-1 font-mono text-[8.5px] uppercase tracking-wider text-violet-300">My indicators</div>}
          {customShown.map((c) => (
            <button key={c.id} onClick={() => pick({ kind: 'custom', id: c.id }, c.script, c.name)} className={`mb-0.5 flex w-full items-center justify-between rounded px-1.5 py-1 text-left text-[10.5px] ${sel.id === c.id ? 'bg-violet-500/15 text-violet-100' : 'text-[#aab6cc] hover:bg-[#101828]'}`}>
              <span className="truncate">{c.name}</span>
              {Object.values(replaced).includes(c.id) ? <span className="ml-1 rounded bg-rose-500/15 px-1 font-mono text-[8px] text-rose-300">replaces</span> : <span className={`ml-1 rounded px-1 font-mono text-[8px] ${TIER_STYLE.custom}`}>custom</span>}
            </button>
          ))}
          <div className="px-1 pb-0.5 pt-1.5 font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]">Built-in ({builtinShown.length})</div>
          {builtinShown.map((b) => (
            <button key={b.id} onClick={() => pick({ kind: 'builtin', id: b.id }, b.source, `${b.name} (copy)`)} className={`mb-0.5 flex w-full items-center justify-between rounded px-1.5 py-1 text-left text-[10.5px] ${sel.kind === 'builtin' && sel.id === b.id ? 'bg-cyan-500/15 text-cyan-100' : 'text-[#aab6cc] hover:bg-[#101828]'}`}>
              <span className="truncate">{b.name}</span>
              <span className="ml-1 flex shrink-0 gap-1">
                {replaced[b.id] && <span className="rounded bg-rose-500/15 px-1 font-mono text-[8px] text-rose-300">replaced</span>}
                <span className={`rounded px-1 font-mono text-[8px] ${TIER_STYLE[b.tier]}`}>{b.tier}</span>
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-1.5 min-h-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[#aab6cc]">{sel.kind === 'new' ? 'New indicator' : sel.kind === 'builtin' ? `Built-in: ${cur?.name ?? ''}` : 'My indicator'}</span>
          {cur && <span className={`rounded px-1.5 py-0.5 font-mono text-[8.5px] uppercase ${TIER_STYLE[cur.tier]}`} title={TIER_HINT[cur.tier]}>{cur.tier}</span>}
          {cur?.partial && <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[8.5px] uppercase text-rose-300" title="the engine also draws arrows that the bridge cannot carry">no arrows</span>}
          {cur && <span className="truncate font-mono text-[9px] text-[#4b5a72]">{TIER_HINT[cur.tier]}</span>}
          {spec && <span className="font-mono text-[9px] text-[#4b5a72]">id {spec.id}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="name (default: plot.title)" className={`${field} w-56`} />
          <button disabled={busy} onClick={() => void test()} className={`${btn} border-[#2a3750] text-[#aab6cc] hover:bg-[#101828]`}>Test on {asset} {tf}</button>
          {sel.kind !== 'builtin' && <button disabled={busy} onClick={() => void save()} className={`${btn} border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10`}>{sel.kind === 'custom' ? 'Update' : 'Save'}</button>}
          {sel.kind === 'builtin' && cur && <>
            <button disabled={busy} onClick={() => void save()} className={`${btn} border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10`}>Save as custom copy</button>
            <button disabled={busy} onClick={() => void save(cur.id)} className={`${btn} border-rose-500/40 text-rose-300 hover:bg-rose-500/10`} title={`Saves this script AS the library's "${cur.name}": every chart using it switches to your version. Delete the script to restore the original.`}>Replace built-in</button>
          </>}
          {libId && <button onClick={() => addToChart(libId, libPane())} className={`${btn} border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/10`}>Add to chart</button>}
          {sel.kind === 'custom' && <button disabled={busy} onClick={() => void del()} className={`${btn} border-rose-500/40 text-rose-300 hover:bg-rose-500/10`}>Delete</button>}
        </div>
        {msg && <div className={`truncate font-mono text-[9.5px] ${msg.ok ? 'text-emerald-400' : 'text-rose-400'}`} title={msg.text}>{msg.text}</div>}
        <textarea value={src} onChange={(e) => setSrc(e.target.value)} spellCheck={false} className="min-h-[140px] flex-1 resize-none rounded border border-[#1c2739] bg-[#05080f] p-2 font-mono text-[10.5px] leading-4 text-[#cbd5e1] outline-none focus:border-amber-500/50" />
        {series && <Spark s={series} />}
        <div className="font-mono text-[8.5px] leading-3 text-[#4b5a72]">plot.title / pane / category / desc / mode("live") / replaces · plot.line(name, value, color, style, width) · hist · level · band · fill · marker(cond, dir, text, color, barsAgo) · zone(cond, color) · draw.* · input name = default min a max b &quot;label&quot; · ind.builtin(&quot;id&quot;, params…) reaches any library engine</div>
      </div>
    </div>
  )
}
export function ChartStudio({ asset, tf }: { asset: string; tf: string }) {
  const [builtin, setBuiltin] = useState<{ id: string; source: string }[]>([])
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [custom, setCustom] = useState<Custom[]>([])
  const [sel, setSel] = useState<Sel>({ kind: 'new' })
  const [name, setName] = useState('')
  const [src, setSrc] = useState(CHART_TEMPLATE)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [bars, setBars] = useState<Bar[]>([])
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async () => {
    try {
      const [b, c] = await Promise.all([osGet<{ ok: boolean; charts: { id: string; source: string }[]; notes: Record<string, string> }>('/msl_builtin_charts'), osGet<{ ok: boolean; chartTypes: Custom[] }>('/msl_chart_types')])
      if (b.ok) { setBuiltin(b.charts); setNotes(b.notes) }
      if (c.ok) setCustom(c.chartTypes)
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
  }, [])
  useEffect(() => { void reload() }, [reload])

  const withSource = new Map(builtin.map((b) => [b.id, b.source]))
  const pick = (s: Sel, text: string, nm: string) => { setSel(s); setSrc(text); setName(nm); setMsg(null); setBars([]) }
  const changed = async () => { await reload(); window.dispatchEvent(new Event('msl-chart-types-changed')) }
  const label = (id: string) => CHART_TYPES.find((c) => c.id === id)?.label ?? id

  const test = async () => {
    setBusy(true); setMsg(null); setBars([])
    try {
      const d = await osPost<{ ok: boolean; error?: string; bars?: number; sample?: Bar[] }>('/msl_chart_type_test', { script: src, asset, tf })
      if (d.ok) { setBars(d.sample ?? []); setMsg({ ok: true, text: `OK - ${d.bars} bar(s) drawn on ${asset} ${tf}` }) } else setMsg({ ok: false, text: d.error ?? 'failed' })
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
    setBusy(false)
  }
  const save = async () => {
    setBusy(true); setMsg(null)
    try {
      const d = await osPost<{ ok: boolean; error?: string; chartType?: Custom }>('/msl_chart_type_save', { id: sel.kind === 'custom' ? sel.id : undefined, name: name || undefined, script: src })
      if (d.ok && d.chartType) { setSel({ kind: 'custom', id: d.chartType.id }); setName(d.chartType.name); setMsg({ ok: true, text: `Saved - pick "${d.chartType.name} (MSL)" in the chart-type dropdown` }); await changed() } else setMsg({ ok: false, text: d.error ?? 'save failed' })
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }) }
    setBusy(false)
  }
  const del = async () => {
    if (sel.kind !== 'custom' || !sel.id) return
    setBusy(true); await osPost('/msl_chart_type_delete', { id: sel.id }).catch(() => {}); pick({ kind: 'new' }, CHART_TEMPLATE, ''); await changed(); setBusy(false)
  }
  const use = (id: string) => window.dispatchEvent(new CustomEvent('msl-set-chart-type', { detail: { id } }))
  const readOnlyNote = sel.kind === 'builtin' && sel.id && !withSource.has(sel.id) ? (notes[sel.id] ?? 'Engine-backed chart type: it re-times the bars or draws from tick data (TypeScript / canvas), so it cannot be written as a one-bar-in-one-bar-out script yet.') : null

  return (
    <div className="flex h-full min-h-0 gap-2 p-2">
      <div className="flex w-[240px] shrink-0 flex-col gap-1 min-h-0">
        <button onClick={() => pick({ kind: 'new' }, CHART_TEMPLATE, '')} className={`${btn} border-amber-500/40 text-amber-300 hover:bg-amber-500/10`}>+ New chart type</button>
        <div className="min-h-0 flex-1 overflow-y-auto rounded border border-[#1c2739] bg-[#0b111c] p-1">
          {custom.length > 0 && <div className="px-1 pb-0.5 pt-1 font-mono text-[8.5px] uppercase tracking-wider text-violet-300">My chart types</div>}
          {custom.map((c) => (
            <button key={c.id} onClick={() => pick({ kind: 'custom', id: c.id }, c.script, c.name)} className={`mb-0.5 flex w-full items-center justify-between rounded px-1.5 py-1 text-left text-[10.5px] ${sel.id === c.id ? 'bg-violet-500/15 text-violet-100' : 'text-[#aab6cc] hover:bg-[#101828]'}`}><span className="truncate">{c.name}</span><span className={`rounded px-1 font-mono text-[8px] ${TIER_STYLE.custom}`}>custom</span></button>
          ))}
          <div className="px-1 pb-0.5 pt-1.5 font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]">Built-in</div>
          {CHART_TYPES.map((c) => {
            const has = withSource.has(c.id)
            return (
              <button key={c.id} onClick={() => pick({ kind: 'builtin', id: c.id }, withSource.get(c.id) ?? '', has ? `${c.label} (copy)` : '')} className={`mb-0.5 flex w-full items-center justify-between rounded px-1.5 py-1 text-left text-[10.5px] ${sel.kind === 'builtin' && sel.id === c.id ? 'bg-cyan-500/15 text-cyan-100' : 'text-[#aab6cc] hover:bg-[#101828]'}`}>
                <span className="truncate">{c.label}</span><span className={`rounded px-1 font-mono text-[8px] ${has ? TIER_STYLE.formula : TIER_STYLE.engine}`}>{has ? 'formula' : 'engine'}</span>
              </button>
            )
          })}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 min-h-0">
        <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[#aab6cc]">{sel.kind === 'new' ? 'New chart type' : sel.kind === 'builtin' ? `Built-in: ${label(sel.id ?? '')}` : 'My chart type'}</div>
        {readOnlyNote ? (
          <div className="rounded border border-[#1c2739] bg-[#0b111c] p-3 font-mono text-[10.5px] leading-5 text-[#aab6cc]">
            {readOnlyNote}
            <div className="mt-2 flex gap-2"><button onClick={() => use(sel.id!)} className={`${btn} border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/10`}>Use on chart</button><button onClick={() => pick({ kind: 'new' }, CHART_TEMPLATE, '')} className={`${btn} border-amber-500/40 text-amber-300 hover:bg-amber-500/10`}>Start a custom one</button></div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="name (default: plot.title)" className={`${field} w-56`} />
              <button disabled={busy} onClick={() => void test()} className={`${btn} border-[#2a3750] text-[#aab6cc] hover:bg-[#101828]`}>Test on {asset} {tf}</button>
              <button disabled={busy} onClick={() => void save()} className={`${btn} border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10`}>{sel.kind === 'custom' ? 'Update' : sel.kind === 'builtin' ? 'Save as custom copy' : 'Save'}</button>
              {sel.kind === 'custom' && sel.id && <button onClick={() => use(sel.id!)} className={`${btn} border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/10`}>Use on chart</button>}
              {sel.kind === 'builtin' && sel.id && <button onClick={() => use(sel.id!)} className={`${btn} border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/10`}>Use on chart</button>}
              {sel.kind === 'custom' && <button disabled={busy} onClick={() => void del()} className={`${btn} border-rose-500/40 text-rose-300 hover:bg-rose-500/10`}>Delete</button>}
            </div>
            {msg && <div className={`truncate font-mono text-[9.5px] ${msg.ok ? 'text-emerald-400' : 'text-rose-400'}`} title={msg.text}>{msg.text}</div>}
            <textarea value={src} onChange={(e) => setSrc(e.target.value)} spellCheck={false} className="min-h-[140px] flex-1 resize-none rounded border border-[#1c2739] bg-[#05080f] p-2 font-mono text-[10.5px] leading-4 text-[#cbd5e1] outline-none focus:border-amber-500/50" />
            {bars.length > 0 && <Candles bars={bars} />}
            <div className="font-mono text-[8.5px] leading-3 text-[#4b5a72]">A chart type builds each bar with plot.candle(open, high, low, close) · var keeps state between bars · everything an indicator can read (ind.*, px.*, other timeframes, partner pairs) works here</div>
          </>
        )}
      </div>
    </div>
  )
}
