'use client'

// IQAIR//OS - Panels (script panel manager)
// Write an MSL script that uses `panel.*`, choose which pairs it scans, preview it, save it - a saved panel with "show as a tab" on becomes its own bottom-dock tab.
// Backed by /script_panels, /script_panel_save, /script_panel_delete and /script_panel_run (kernel plugins/scriptpanel.ts).

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { PanelControls, PanelRun, PanelSource, ScriptPanelSpec, Timeframe } from '@/lib/os/client'
import { deleteScriptPanel, getScriptPanels, previewScriptPanel, saveScriptPanel } from '@/lib/os/client'
import { PanelViewer, emptyControls } from './ScriptPanelView'
import CodeAssistBar from './CodeAssistBar'
import { PANEL_TEMPLATES } from './scriptPanelTemplates'

const TFS: Timeframe[] = ['30s', '1m', '2m', '5m', '15m', '30m', '1h']
const SOURCES: { id: PanelSource; label: string; hint: string }[] = [
  { id: 'current', label: 'Current pair', hint: 'only the pair on your chart (tiles, notes, charts)' },
  { id: 'open', label: 'All open pairs', hint: 'every open pair (capped by the limit), one table row each' },
  { id: 'best', label: 'Best pairs board', hint: "the Signal tab's Best pairs shortlist" },
  { id: 'list', label: 'Custom list', hint: 'the tickers you type below' },
]

type Draft = Omit<ScriptPanelSpec, 'id' | 'updatedAt'> & { id?: string }

const blank = (): Draft => {
  const t = PANEL_TEMPLATES[0]
  return { name: 'New panel', script: t.script, tf: t.tf, source: t.source, category: 'all', limit: 30, pairs: [], includeOtc: true, inputs: {}, refreshSec: 10, tab: true }
}

const field = 'rounded border border-[#2a3750] bg-[#05080f] px-1.5 py-1 font-mono text-[10px] text-[#dbe4f0] outline-none focus:border-cyan-500/60'
const label = 'font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]'

export default function ScriptPanelTab({ asset, onChanged, onPick, editId, onOpenTab }: { asset: string; onOpenTab?: (name: string) => void; onChanged?: () => void; onPick?: (a: string, t: Timeframe) => void; editId?: string | null }) {
  const [panels, setPanels] = useState<ScriptPanelSpec[]>([])
  const [draft, setDraft] = useState<Draft>(blank)
  const [preview, setPreview] = useState<PanelRun | null>(null)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [ctl, setCtl] = useState<PanelControls>(emptyControls)
  const [showRef, setShowRef] = useState(false)

  const reload = useCallback(async () => {
    try {
      const r = await getScriptPanels()
      setPanels(r.panels)
      return r.panels
    } catch (e) {
      setMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) })
      return []
    }
  }, [])
  useEffect(() => { void reload() }, [reload])
  useEffect(() => {
    if (!editId) return
    const p = panels.find((x) => x.id === editId)
    if (p) { setDraft(p); setPreview(null); setCtl(emptyControls()) }
  }, [editId, panels])

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }))
  const pairsText = useMemo(() => draft.pairs.join(', '), [draft.pairs])
  // raw text while typing: re-joining the parsed list on every keystroke ate the comma / space the moment it was typed
  const [pairsRaw, setPairsRaw] = useState<string | null>(null)

  const doPreview = async (c: PanelControls = ctl) => {
    setBusy(true); setMsg(null)
    try {
      const spec = { ...draft, tf: (c.tf ?? draft.tf) as Timeframe, source: c.source ?? draft.source, includeOtc: c.otc ?? draft.includeOtc, inputs: { ...draft.inputs, ...c.inputs } }
      const r = await previewScriptPanel(spec, asset)
      if (r.ok) setPreview(r)
      else { setPreview(null); setMsg({ kind: 'err', text: r.error }) }
    } catch (e) { setMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) }) } finally { setBusy(false) }
  }
  const doSave = async () => {
    setBusy(true); setMsg(null)
    try {
      // the panel's live controls (timeframe chip, input values) may have changed since this editor loaded it: keep them unless the user edited the timeframe here
      let toSave: Draft = draft
      if (draft.id) {
        const fresh = await getScriptPanels().catch(() => null)
        const latest = fresh?.panels.find((x) => x.id === draft.id)
        const loaded = panels.find((x) => x.id === draft.id)
        if (latest) toSave = { ...draft, inputs: latest.inputs, tf: loaded && draft.tf === loaded.tf ? latest.tf : draft.tf }
      }
      const r = await saveScriptPanel(toSave)
      if (r.ok && r.panel) {
        setDraft(r.panel); await reload(); onChanged?.()
        setMsg({ kind: 'ok', text: `Saved "${r.panel.name}"${r.panel.tab ? ' - it is now a tab in this dock' : ''}` })
      } else setMsg({ kind: 'err', text: r.error ?? 'save failed' })
    } catch (e) { setMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) }) } finally { setBusy(false) }
  }
  const doDelete = async () => {
    if (!draft.id) return
    if (!window.confirm(`Delete the panel "${draft.name}"?`)) return
    setBusy(true)
    try { await deleteScriptPanel(draft.id); await reload(); onChanged?.(); setDraft(blank()); setPreview(null); setMsg({ kind: 'ok', text: 'Deleted' }) } catch (e) { setMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) }) } finally { setBusy(false) }
  }

  return (
    <div className="flex h-full min-h-0 gap-2 overflow-hidden p-2">
      <div className="flex w-44 shrink-0 flex-col gap-1 overflow-y-auto">
        <button type="button" onClick={() => { setDraft(blank()); setPreview(null); setMsg(null) }} className="rounded border border-cyan-500/40 px-2 py-1 font-mono text-[9.5px] font-bold uppercase text-cyan-300 hover:bg-cyan-500/10">+ new panel</button>
        {panels.map((p) => (
          <button key={p.id} type="button" onClick={() => { setDraft(p); setPreview(null); setCtl(emptyControls()); setMsg(null) }} className={`rounded border px-2 py-1 text-left font-mono text-[10px] ${draft.id === p.id ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-200' : 'border-[#1c2739] text-[#aab6cc] hover:border-[#3d4d66]'}`}>
            <div className="truncate font-bold">{p.name}</div>
            <div className="text-[8px] text-[#4b5a72]">{p.source} · {p.tf}{p.tab ? ' · tab' : ''}</div>
          </button>
        ))}
        {!panels.length && <div className="font-mono text-[9px] text-[#4b5a72]">No saved panels yet. Pick a starter script, preview it, save it.</div>}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-2 overflow-y-auto">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5"><span className={label}>Name</span><input className={`${field} w-44`} value={draft.name} maxLength={40} onChange={(e) => set('name', e.target.value)} /></label>
          <label className="flex flex-col gap-0.5"><span className={label}>Timeframe</span>
            <select className={field} value={draft.tf} onChange={(e) => set('tf', e.target.value as Timeframe)}>{TFS.map((t) => <option key={t}>{t}</option>)}</select></label>
          <label className="flex flex-col gap-0.5"><span className={label}>Pairs</span>
            <select className={field} value={draft.source} onChange={(e) => set('source', e.target.value as PanelSource)}>{SOURCES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
          {draft.source !== 'current' && <label className="flex flex-col gap-0.5"><span className={label}>Max pairs</span><input type="number" min={1} max={250} className={`${field} w-16`} value={draft.limit} onChange={(e) => set('limit', Number(e.target.value))} /></label>}
          {draft.source === 'open' && <label className="flex flex-col gap-0.5"><span className={label}>Category</span><input className={`${field} w-24`} value={draft.category} onChange={(e) => set('category', e.target.value || 'all')} placeholder="all" /></label>}
          {draft.source !== 'current' && <label className="flex items-center gap-1 pb-1 font-mono text-[9.5px] text-[#aab6cc]"><input type="checkbox" checked={draft.includeOtc} onChange={(e) => set('includeOtc', e.target.checked)} />include OTC</label>}
          <label className="flex flex-col gap-0.5"><span className={label}>Refresh (s)</span><input type="number" min={3} max={600} className={`${field} w-16`} value={draft.refreshSec} onChange={(e) => set('refreshSec', Number(e.target.value))} /></label>
          <label className="flex items-center gap-1 pb-1 font-mono text-[9.5px] text-[#aab6cc]"><input type="checkbox" checked={draft.tab} onChange={(e) => set('tab', e.target.checked)} />show as a tab</label>
        </div>
        <div className="font-mono text-[8.5px] text-[#4b5a72]">{SOURCES.find((s) => s.id === draft.source)?.hint}</div>
        {draft.source === 'list' && (
          <label className="flex flex-col gap-0.5"><span className={label}>Tickers (comma separated)</span>
            <input className={field} value={pairsRaw ?? pairsText} onChange={(e) => { setPairsRaw(e.target.value); set('pairs', e.target.value.split(/[,\s]+/).filter(Boolean)) }} onBlur={() => setPairsRaw(null)} placeholder="EURUSD, GBPUSD-OTC, BTCUSD" /></label>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <span className={label}>Starter</span>
          <select className={field} value="" onChange={(e) => { const t = PANEL_TEMPLATES.find((x) => x.id === e.target.value); if (t) setDraft((d) => ({ ...d, script: t.script, tf: t.tf, source: t.source, name: d.id ? d.name : t.label.split(' (')[0], ...(t.limit ? { limit: t.limit } : {}) })) }}>
            <option value="">load a template...</option>
            {PANEL_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
          <button type="button" onClick={() => setShowRef((v) => !v)} className="font-mono text-[9px] uppercase text-cyan-400 hover:underline">{showRef ? 'hide' : 'show'} panel.* reference</button>
        </div>
        {showRef && (
          <pre className="whitespace-pre-wrap rounded border border-[#1c2739] bg-[#080d16] p-2 font-mono text-[9.5px] leading-relaxed text-[#aab6cc]">{`panel.title("text")                                  heading
panel.col("Label", value [, fmt [, color]])          a table column for THIS pair (same labels for every pair)
panel.sort(value [, "desc"|"asc"])                   row order     panel.hide()   leave this pair out
panel.card("Label", value [, fmt [, color [, "sub"]]])   a stat tile (focus pair = the pair on your chart)
panel.text("line" [, color [, "h"|"p"|"small"]])     a notes / heading line
panel.spark / panel.bars / panel.line("Label", series [, color])   mini charts from an ind.* series or an array
join("held ", regime.age(), " bars")                 build text from numbers
fmt: num int pct signed text badge bar dir      color: green red amber blue muted #hex
Any MSL read works inside: regime.* regimeboard.* signal.* ind.* smc.* story.* trading.* ... plus call/put/confidence (shown as the Call column).`}</pre>
        )}
        <CodeAssistBar
          kind="panel_msl"
          currentCode={draft.script}
          onApply={(code) => set('script', code)}
          lastError={msg?.kind === 'err' ? msg.text : null}
          context={{ asset, tf: draft.tf, source: draft.source }}
        />
        <textarea spellCheck={false} className={`${field} min-h-[260px] flex-1 resize-y whitespace-pre leading-relaxed`} value={draft.script} onChange={(e) => set('script', e.target.value)} />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} onClick={() => void doPreview()} className="rounded border border-cyan-500/50 bg-cyan-500/10 px-3 py-1 font-mono text-[10px] font-bold uppercase text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-40">{busy ? 'working...' : 'preview'}</button>
          <button type="button" disabled={busy} onClick={() => void doSave()} className="rounded border border-emerald-500/50 bg-emerald-500/10 px-3 py-1 font-mono text-[10px] font-bold uppercase text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-40">{draft.id ? 'save changes' : 'save panel'}</button>
          {draft.id && <button type="button" disabled={busy} onClick={() => void doDelete()} className="rounded border border-rose-500/40 px-3 py-1 font-mono text-[10px] uppercase text-rose-300 hover:bg-rose-500/10 disabled:opacity-40">delete</button>}
          <span className="font-mono text-[8.5px] text-[#4b5a72]">preview focus: {asset}</span>
        </div>
        {msg && <div className={`rounded border p-2 font-mono text-[10px] ${msg.kind === 'ok' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' : 'border-rose-500/30 bg-rose-500/10 text-rose-300'}`}>{msg.text}</div>}
        {preview && (
          <div className="rounded border border-[#1c2739]">
            <div className="border-b border-[#141d2e] px-2 py-1 font-mono text-[10px] font-bold uppercase tracking-wider text-cyan-300">{preview.title} <span className="text-[#4b5a72]">preview</span></div>
            <PanelViewer run={preview} ctl={ctl} onCtl={(c) => { setCtl(c); void doPreview(c) }} onPick={onPick} onOpenTab={onOpenTab} onRefresh={() => void doPreview()} />
          </div>
        )}
      </div>
    </div>
  )
}
