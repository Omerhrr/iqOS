'use client'
// IQAIR//OS - dock tab manager: switch tabs on/off and drag them into the order you want. The layout is remembered in this browser.
import { useEffect, useMemo, useRef, useState } from 'react'

export interface TabLayout { order: string[]; hidden: string[] }
const KEY = 'iqos.dock.tabs.v1'

export function loadTabLayout(): TabLayout {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (j && Array.isArray(j.order) && Array.isArray(j.hidden)) return { order: j.order.map(String), hidden: j.hidden.map(String) }
  } catch { /* ignore */ }
  return { order: [], hidden: [] }
}
export function saveTabLayout(l: TabLayout) { try { localStorage.setItem(KEY, JSON.stringify(l)) } catch { /* ignore */ } }

/** apply a saved layout to the natural tab list: saved order first, tabs the layout has never seen keep their natural spot after it */
export function arrangeTabs(all: [string, string][], layout: TabLayout): [string, string][] {
  const pos = new Map(layout.order.map((v, i) => [v, i]))
  const known = all.filter(([v]) => pos.has(v)).sort((a, b) => pos.get(a[0])! - pos.get(b[0])!)
  const fresh = all.filter(([v]) => !pos.has(v))
  return [...known, ...fresh]
}

export default function TabManager({ tabs, layout, onChange, active }: { tabs: [string, string][]; layout: TabLayout; onChange: (l: TabLayout) => void; active: string }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [drag, setDrag] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])
  const ordered = useMemo(() => arrangeTabs(tabs, layout), [tabs, layout])
  const hidden: Set<string> = useMemo(() => new Set<string>(layout.hidden), [layout.hidden])
  const shown = ordered.filter(([v, l]) => !q.trim() || l.toLowerCase().includes(q.trim().toLowerCase()))
  const commit = (order: string[], h: Set<string>) => onChange({ order, hidden: [...h] })
  const ids = ordered.map(([v]) => v)
  const toggle = (v: string) => { const h = new Set<string>(hidden); if (h.has(v)) h.delete(v); else h.add(v); commit(ids, h) }
  const move = (v: string, d: number) => { const i = ids.indexOf(v), j = i + d; if (i < 0 || j < 0 || j >= ids.length) return; const o = [...ids]; [o[i], o[j]] = [o[j], o[i]]; commit(o, hidden) }
  const drop = (target: string) => {
    if (!drag || drag === target) return
    const o = ids.filter((x) => x !== drag)
    o.splice(o.indexOf(target), 0, drag)
    commit(o, hidden)
  }
  const visibleCount = ids.filter((v) => !hidden.has(v)).length
  return (
    <div ref={ref} className="relative shrink-0">
      <button type="button" onClick={() => setOpen((o) => !o)} title="Choose which dock tabs show, and in what order" className="h-8 rounded px-2 font-mono text-[10px] uppercase tracking-wider text-[#7c8aa5] hover:text-cyan-300">⚙ Tabs ({visibleCount}/{ids.length})</button>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 w-80 max-w-[90vw] rounded border border-[#2a3750] bg-[#0a101b] p-2 shadow-xl">
          <div className="mb-1.5 flex items-center gap-1">
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="search tabs…" className="min-w-0 flex-1 rounded border border-[#2a3750] bg-[#080d16] px-1.5 py-0.5 font-mono text-[10px] text-[#dbe4f0] outline-none focus:border-cyan-500/50" />
            <button type="button" onClick={() => commit(ids, new Set<string>())} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#7c8aa5] hover:text-cyan-300">all on</button>
            <button type="button" onClick={() => commit(ids, new Set(ids.filter((v) => v !== active)))} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#7c8aa5] hover:text-amber-300" title="turn everything off except the tab you are on">all off</button>
            <button type="button" onClick={() => onChange({ order: [], hidden: [] })} className="rounded border border-[#2a3750] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#7c8aa5] hover:text-rose-300" title="back to the default order, everything on">reset</button>
          </div>
          <div className="mb-1 font-mono text-[9px] text-[#4b5a72]">tick = shown in the dock. Drag a row (or use the arrows) to reorder. Hidden tabs are still reachable with Ctrl/Cmd+K.</div>
          <div className="max-h-80 overflow-auto">
            {shown.map(([v, label]) => (
              <div
                key={v}
                draggable
                onDragStart={() => setDrag(v)}
                onDragOver={(e) => { e.preventDefault(); setOver(v) }}
                onDragLeave={() => setOver((o) => (o === v ? null : o))}
                onDrop={() => { drop(v); setDrag(null); setOver(null) }}
                onDragEnd={() => { setDrag(null); setOver(null) }}
                className={`flex items-center gap-1.5 rounded px-1 py-0.5 font-mono text-[10.5px] ${over === v && drag !== v ? 'border-t border-cyan-400' : 'border-t border-transparent'} ${hidden.has(v) ? 'text-[#4b5a72]' : 'text-[#dbe4f0]'} hover:bg-[#101a2b]`}
              >
                <span className="cursor-grab text-[#4b5a72]" title="drag to reorder">⠿</span>
                <input type="checkbox" checked={!hidden.has(v)} onChange={() => toggle(v)} />
                <span className="min-w-0 flex-1 truncate">{label.replace(/ \(\d+\)$/, '')}{v === active ? <span className="ml-1 text-cyan-400">·open</span> : null}</span>
                <button type="button" onClick={() => move(v, -1)} className="px-1 text-[#7c8aa5] hover:text-cyan-300" title="move up">▲</button>
                <button type="button" onClick={() => move(v, 1)} className="px-1 text-[#7c8aa5] hover:text-cyan-300" title="move down">▼</button>
              </div>
            ))}
            {shown.length === 0 && <div className="px-2 py-2 font-mono text-[10px] text-[#4b5a72]">nothing matches</div>}
          </div>
        </div>
      )}
    </div>
  )
}
