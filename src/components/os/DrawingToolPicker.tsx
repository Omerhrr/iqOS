'use client'

// IQAIR//OS - Drawing Tool Library: every drawing tool (built-in set written in MSL + your own), searchable. Picking one arms it on the chart (DR layer); the Drawing Studio edits / creates them.
import { useEffect, useMemo, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { osGet } from '@/lib/os/client'

interface Tool { id: string; name: string; category: string; anchors: number; native?: boolean; desc?: string; custom?: boolean }

export default function DrawingToolPicker({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [tools, setTools] = useState<Tool[]>([])
  const [q, setQ] = useState('')
  const [cat, setCat] = useState('all')
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open) return
    osGet<{ ok: boolean; tools: (Tool & { desc?: string })[]; builtin: Tool[] }>('/msl_drawing_tools', { summary: 1 })
      .then((d) => { if (d.ok) { setTools([...d.tools.filter((t) => t.anchors).map((t) => ({ ...t, custom: true })), ...d.builtin]); setErr('') } })
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)))
  }, [open])

  const cats = useMemo(() => ['all', ...Array.from(new Set(tools.map((t) => (t.custom ? 'custom' : t.category))))], [tools])
  const shown = tools.filter((t) => (cat === 'all' || (cat === 'custom' ? t.custom : !t.custom && t.category === cat)) && (!q || `${t.name} ${t.category} ${t.desc ?? ''}`.toLowerCase().includes(q.toLowerCase())))
  const use = (id: string) => { window.dispatchEvent(new CustomEvent('msl-use-drawing-tool', { detail: { id } })); onOpenChange(false) }
  const studio = () => { window.dispatchEvent(new CustomEvent('msl-open-tab', { detail: { name: 'drawing-studio' } })); onOpenChange(false) }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] max-w-2xl overflow-hidden border-[#1c2739] bg-[#0b111c] text-[#d6e2f5]">
        <DialogHeader><DialogTitle className="font-mono text-sm uppercase tracking-wider text-violet-300">Drawing Tool Library ({tools.length})</DialogTitle></DialogHeader>
        <div className="flex flex-wrap items-center gap-1.5">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="search fib, pitchfork, position ..." className="w-56 rounded border border-[#2a3750] bg-[#05080f] px-2 py-1 font-mono text-[11px] outline-none focus:border-violet-500/60" />
          {cats.map((c) => <button key={c} onClick={() => setCat(c)} className={`rounded px-1.5 py-0.5 font-mono text-[9px] uppercase ${cat === c ? 'bg-violet-500/25 text-violet-200' : 'text-[#7c8aa5] hover:bg-[#101828]'}`}>{c}</button>)}
          <button onClick={studio} className="ml-auto rounded border border-amber-500/40 px-2 py-1 font-mono text-[9px] font-bold uppercase text-amber-300 hover:bg-amber-500/10">Drawing Studio</button>
        </div>
        {err && <div className="font-mono text-[10px] text-rose-400">{err}</div>}
        <div className="grid max-h-[55vh] grid-cols-1 gap-1 overflow-y-auto pr-1 sm:grid-cols-2">
          {shown.map((t) => (
            <button key={t.id} onClick={() => use(t.id)} title={t.desc} className="flex items-center justify-between rounded border border-[#1c2739] bg-[#0d1420] px-2 py-1.5 text-left hover:border-violet-500/50">
              <span className="min-w-0"><span className="block truncate text-[11px] text-[#dbe4f0]">{t.name}</span><span className="block truncate font-mono text-[8.5px] text-[#4b5a72]">{t.custom ? 'custom' : t.category} · {t.anchors} click{t.anchors > 1 ? 's' : ''}</span></span>
              <span className={`ml-2 shrink-0 rounded px-1 font-mono text-[8px] ${t.custom ? 'bg-violet-500/15 text-violet-300' : t.native ? 'bg-emerald-500/15 text-emerald-300' : 'bg-cyan-500/15 text-cyan-300'}`}>{t.custom ? 'MINE' : t.native ? 'NATIVE+MSL' : 'MSL'}</span>
            </button>
          ))}
          {!shown.length && <div className="col-span-2 py-6 text-center font-mono text-[10px] text-[#4b5a72]">no tool matches</div>}
        </div>
      </DialogContent>
    </Dialog>
  )
}
