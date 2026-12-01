'use client'

// IQAIR//OS - Ctrl+K / Cmd+K command palette: one search box over every dock tab, saved script panel, pair, strategy and bot.
import { useEffect, useMemo, useRef, useState } from 'react'

export interface PaletteItem {
  id: string
  /** group heading and the small tag on the right */
  kind: 'Tab' | 'Panel' | 'Pair' | 'Strategy' | 'Bot' | 'Action'
  label: string
  /** extra searchable text (ticker long name, description, ...) */
  hint?: string
  run: () => void
}

/** subsequence fuzzy score: 0 = no match, higher = better (prefix > word start > contiguous > scattered) */
function score(q: string, text: string): number {
  if (!q) return 1
  const t = text.toLowerCase()
  const at = t.indexOf(q)
  if (at === 0) return 1000 - t.length
  if (at > 0) return (t[at - 1] === ' ' || t[at - 1] === '-' || t[at - 1] === '/' ? 800 : 600) - at
  let i = 0, run = 0, best = 0, s = 0
  for (const ch of t) {
    if (ch === q[i]) { i++; run++; best = Math.max(best, run); s += 1 } else run = 0
    if (i === q.length) return 100 + best * 10 + s - t.length / 10
  }
  return 0
}

const KIND_ORDER: PaletteItem['kind'][] = ['Action', 'Tab', 'Panel', 'Pair', 'Strategy', 'Bot']
const KIND_CLS: Record<PaletteItem['kind'], string> = {
  Action: 'text-amber-300 border-amber-700/60',
  Tab: 'text-cyan-300 border-cyan-700/60',
  Panel: 'text-violet-300 border-violet-700/60',
  Pair: 'text-emerald-300 border-emerald-700/60',
  Strategy: 'text-sky-300 border-sky-700/60',
  Bot: 'text-rose-300 border-rose-700/60',
}

export default function CommandPalette({ items }: { items: PaletteItem[] }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((o) => !o)
        setQ('')
        setSel(0)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => { if (open) setTimeout(() => inputRef.current?.focus(), 0) }, [open])

  const results = useMemo(() => {
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const scored: { it: PaletteItem; s: number }[] = []
    for (const it of items) {
      let total = 0
      for (const term of terms) {
        const s = Math.max(score(term, it.label), score(term, `${it.label} ${it.hint ?? ''}`) * 0.5, score(term, it.kind.toLowerCase()) * 0.3)
        if (s <= 0) { total = 0; break }
        total += s
      }
      if (terms.length === 0) total = 1
      if (total > 0) scored.push({ it, s: total })
    }
    scored.sort((a, b) => (terms.length ? b.s - a.s : KIND_ORDER.indexOf(a.it.kind) - KIND_ORDER.indexOf(b.it.kind)))
    // empty box: don't dump 350 pairs - show actions, tabs, panels, strategies and bots only
    return (terms.length ? scored : scored.filter((x) => x.it.kind !== 'Pair')).slice(0, 60).map((x) => x.it)
  }, [items, q])

  useEffect(() => { setSel(0) }, [q])
  useEffect(() => { listRef.current?.querySelector<HTMLElement>(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' }) }, [sel])

  if (!open) return null
  const choose = (it?: PaletteItem) => { if (!it) return; setOpen(false); setQ(''); it.run() }
  return (
    <div className="fixed inset-0 z-[100] flex items-start justify-center bg-black/60 pt-[12vh]" onMouseDown={() => setOpen(false)}>
      <div className="w-[min(640px,92vw)] overflow-hidden rounded-xl border border-[#2a3750] bg-[#080d17] shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(results.length - 1, s + 1)) }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)) }
            else if (e.key === 'Enter') { e.preventDefault(); choose(results[sel]) }
            else if (e.key === 'Escape') { e.preventDefault(); setOpen(false) }
          }}
          placeholder="Search tabs, panels, pairs, strategies, bots..."
          className="w-full border-b border-[#1c2739] bg-transparent px-4 py-3 font-mono text-[13px] text-[#e6edf7] outline-none placeholder:text-[#4b5a72]"
        />
        <div ref={listRef} className="max-h-[52vh] overflow-y-auto py-1">
          {results.length === 0 && <div className="px-4 py-6 text-center font-mono text-[11px] text-[#4b5a72]">nothing matches &quot;{q}&quot;</div>}
          {results.map((it, i) => (
            <button
              key={it.id}
              type="button"
              data-i={i}
              onMouseMove={() => setSel(i)}
              onClick={() => choose(it)}
              className={`flex w-full items-center gap-3 px-4 py-1.5 text-left ${i === sel ? 'bg-cyan-950/50' : ''}`}
            >
              <span className={`w-[64px] shrink-0 rounded border px-1 text-center font-mono text-[8.5px] uppercase tracking-wider ${KIND_CLS[it.kind]}`}>{it.kind}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[#e6edf7]">{it.label}</span>
              {it.hint && <span className="max-w-[45%] truncate font-mono text-[10px] text-[#4b5a72]">{it.hint}</span>}
            </button>
          ))}
        </div>
        <div className="flex gap-3 border-t border-[#1c2739] px-4 py-1.5 font-mono text-[9px] text-[#4b5a72]">
          <span>↑↓ move</span><span>Enter open</span><span>Esc close</span><span className="ml-auto">Ctrl/Cmd+K</span>
        </div>
      </div>
    </div>
  )
}
