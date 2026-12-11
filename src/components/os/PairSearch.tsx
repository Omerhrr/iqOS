'use client'
// IQAIR//OS - the chart's searchable pair dropdown (replaces the plain <select> in the menu bar): type to filter by ticker or name, grouped by market, arrows + Enter to pick.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AssetRow } from '@/lib/os/client'

const GROUPS = ['forex', 'otc', 'crypto', 'commodity', 'stock', 'index'] as const

export default function PairSearch({ assets, value, onChange }: { assets: AssetRow[]; value: string; onChange: (t: string) => void }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    setQ(''); setHi(0)
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])
  const flat = useMemo(() => {
    const t = q.trim().toLowerCase().replace(/[\s/_-]+/g, '')
    const norm = (x: string) => x.toLowerCase().replace(/[\s/_-]+/g, '')
    const rows = assets.filter((a) => !t || norm(a.ticker).includes(t) || norm(a.name ?? '').includes(t))
    const out: { group: string; a: AssetRow }[] = []
    for (const g of GROUPS) for (const a of rows) if ((g === 'otc' ? a.otc : !a.otc && a.category === g)) out.push({ group: g, a })
    for (const a of rows) if (!out.some((o) => o.a.ticker === a.ticker)) out.push({ group: 'other', a })
    return out
  }, [assets, q])
  const pick = (t: string) => { onChange(t); setOpen(false) }
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex h-8 max-w-56 items-center gap-2 rounded border border-[#1c2739] bg-[#0d1420] px-2 font-mono text-[12px] font-semibold text-cyan-300 outline-none" title="click, then type to search pairs">
        <span className="truncate">{value}</span><span className="text-[8px] text-[#4b5a72]">▾</span>
      </button>
      {open && (
        <div className="absolute left-0 top-full z-50 mt-1 w-72 max-w-[90vw] rounded border border-[#2a3750] bg-[#0a101b] shadow-xl">
          <input
            autoFocus value={q} placeholder="search pair or name…  (eur, btc, gold, otc)"
            onChange={(e) => { setQ(e.target.value); setHi(0) }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, flat.length - 1)) }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)) }
              else if (e.key === 'Enter') { e.preventDefault(); if (flat[hi]) pick(flat[hi].a.ticker) }
              else if (e.key === 'Escape') setOpen(false)
            }}
            className="w-full border-b border-[#1c2739] bg-[#101828] px-2 py-1.5 font-mono text-[11px] text-[#dbe4f0] outline-none"
          />
          <div className="max-h-80 overflow-auto py-0.5">
            {flat.length === 0 && <div className="px-2 py-2 font-mono text-[10px] text-[#4b5a72]">nothing matches</div>}
            {flat.map(({ group, a }, i) => (
              <div key={a.ticker + group}>
                {(i === 0 || flat[i - 1].group !== group) && <div className="px-2 pt-1 font-mono text-[8.5px] uppercase tracking-wider text-[#4b5a72]">{group}</div>}
                <div onMouseEnter={() => setHi(i)} onClick={() => pick(a.ticker)} className={`flex cursor-pointer items-center justify-between gap-2 px-2 py-1 font-mono text-[11px] ${i === hi ? 'bg-[#1c2739] text-[#dbe4f0]' : 'text-[#9aa8bd]'} ${a.ticker === value ? 'border-l-2 border-cyan-400' : ''}`}>
                  <span className="truncate">{a.ticker}{a.name && a.name !== a.ticker ? <span className="ml-1.5 text-[9.5px] text-[#4b5a72]">{a.name}</span> : null}</span>
                  {a.payout ? <span className="shrink-0 text-[9.5px] text-[#4b5a72]">{Math.round(a.payout * 100)}%</span> : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
