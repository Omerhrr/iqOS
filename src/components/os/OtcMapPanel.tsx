'use client'

// IQAIR//OS - OTC Map tab
// Every pair the broker lists, with a Real / OTC switch. What you mark here is what ALL traders (Auto, Meta, Omni, Brain, AI, CFD), the order guard and the OTC services
// treat as real or OTC - it beats the name rule ("-OTC" in the name) and the instrument's own flag. "Auto" clears your mark and goes back to the name rule.
// Backed by /otc_map (lib/otc.ts, data/otc_marks.json on the kernel).

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { OtcMapRow } from '@/lib/os/client'
import { getOtcMap } from '@/lib/os/client'

type View = 'all' | 'otc' | 'real' | 'marked' | 'suspect'

export default function OtcMapPanel({ onError }: { onError?: (m: string) => void }) {
  const [rows, setRows] = useState<OtcMapRow[]>([])
  const [q, setQ] = useState('')
  const [view, setView] = useState<View>('all')
  const [openOnly, setOpenOnly] = useState(true)
  const [cat, setCat] = useState('all')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (set?: string[], value?: 'otc' | 'real' | 'auto') => {
    setBusy(true)
    try {
      const out = await getOtcMap(set, value)
      if (out.ok) setRows(out.rows)
    } catch (e) {
      onError?.(String((e as Error).message ?? e))
    } finally {
      setBusy(false)
    }
  }, [onError])

  useEffect(() => { void load() }, [load])

  const cats = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of rows) m.set(r.category, (m.get(r.category) ?? 0) + 1)
    return [...m].sort((a, b) => b[1] - a[1])
  }, [rows])

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return rows
      .filter((r) => (openOnly ? r.open : true))
      .filter((r) => cat === 'all' || r.category === cat)
      .filter((r) => !needle || r.ticker.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle))
      .filter((r) => view === 'all' || (view === 'otc' && r.otc) || (view === 'real' && !r.otc) || (view === 'marked' && r.mark !== null)
        // suspects: the name says real but the pair is not a plain forex / stock / index / commodity name, i.e. the ones most likely to be OTC without saying so
        || (view === 'suspect' && r.mark === null && !r.otc && /BDT|NGN|DOP|PKR|EGP|LKR|ARS|HBAR|[A-Z]{3,}USD$/.test(r.ticker) && r.category !== 'stock'))
      .sort((a, b) => Number(b.otc) - Number(a.otc) || a.ticker.localeCompare(b.ticker))
  }, [rows, q, view, openOnly, cat])

  const counts = useMemo(() => ({ otc: rows.filter((r) => r.otc).length, real: rows.filter((r) => !r.otc).length, marked: rows.filter((r) => r.mark !== null).length }), [rows])

  const bulk = async (value: 'otc' | 'real' | 'auto') => {
    if (!shown.length) return
    if (!window.confirm(`Mark the ${shown.length} pairs currently shown as ${value === 'auto' ? 'AUTO (name rule)' : value.toUpperCase()}?`)) return
    for (let i = 0; i < shown.length; i += 150) await load(shown.slice(i, i + 150).map((r) => r.ticker), value)
  }

  const seg = (on: boolean) => `rounded px-2 py-1 text-[10px] font-bold uppercase tracking-wider ${on ? 'bg-cyan-500/15 text-cyan-300' : 'bg-[#101828] text-[#7c8aa5] hover:text-[#dbe4f0]'}`

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-2 text-[#c7d2e3]">
      <div className="flex flex-wrap items-center gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="search pair…" className="h-7 w-44 rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-[#e2e8f0]" />
        {(['all', 'otc', 'real', 'marked', 'suspect'] as View[]).map((v) => (
          <button key={v} type="button" onClick={() => setView(v)} className={seg(view === v)}>{v === 'suspect' ? 'suspects' : v}</button>
        ))}
        <label className="flex items-center gap-1 text-[10px] text-[#7c8aa5]"><input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} /> open only</label>
        <span className="ml-auto font-mono text-[10px] text-[#4b5a72]">{counts.otc} OTC · {counts.real} real · {counts.marked} marked by you{busy ? ' · …' : ''}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" onClick={() => setCat('all')} className={seg(cat === 'all')}>all types</button>
        {cats.map(([c, n]) => (
          <button key={c} type="button" onClick={() => setCat(c)} className={seg(cat === c)}>{c} <span className="font-mono font-normal opacity-60">{n}</span></button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[10px] text-[#7c8aa5]">
        <span>{shown.length} shown →</span>
        <button type="button" disabled={busy} onClick={() => void bulk('otc')} className={seg(false)}>mark shown OTC</button>
        <button type="button" disabled={busy} onClick={() => void bulk('real')} className={seg(false)}>mark shown real</button>
        <button type="button" disabled={busy} onClick={() => void bulk('auto')} className={seg(false)}>reset shown to auto</button>
        <button type="button" disabled={busy} onClick={() => void load()} className={seg(false)}>refresh</button>
      </div>
      <p className="text-[9px] leading-relaxed text-[#3d4c66]">Your mark decides what every trader treats as OTC or real. Auto = the name rule (OTC / _otc / (OTC) in the name). &quot;suspects&quot; = pairs that look real by name but are the usual OTC-only kinds (exotic currencies, crypto).</p>
      <div className="min-h-0 flex-1 overflow-y-auto rounded border border-[#1c2739]">
        <table className="w-full text-left text-[11px]">
          <thead className="sticky top-0 bg-[#0b111c] text-[9px] uppercase tracking-wider text-[#4b5a72]">
            <tr><th className="px-2 py-1">Pair</th><th className="px-2 py-1">Category</th><th className="px-2 py-1">Name says</th><th className="px-2 py-1">Treated as</th><th className="px-2 py-1">Set</th></tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.ticker} className="border-t border-[#142033] hover:bg-[#0e1626]">
                <td className="px-2 py-1 font-mono text-[#e2e8f0]">{r.ticker}{!r.open && <span className="ml-1 text-[9px] text-[#4b5a72]">closed</span>}</td>
                <td className="px-2 py-1 text-[#7c8aa5]">{r.category}</td>
                <td className="px-2 py-1 text-[#7c8aa5]">{r.auto}</td>
                <td className={`px-2 py-1 font-bold ${r.otc ? 'text-violet-300' : 'text-emerald-300'}`}>{r.otc ? 'OTC' : 'REAL'}{r.mark !== null && <span className="ml-1 text-[9px] font-normal text-[#7c8aa5]">(your mark)</span>}</td>
                <td className="px-2 py-1">
                  <div className="flex gap-1">
                    <button type="button" disabled={busy} onClick={() => void load([r.ticker], 'real')} className={seg(r.mark === 'real')}>Real</button>
                    <button type="button" disabled={busy} onClick={() => void load([r.ticker], 'otc')} className={seg(r.mark === 'otc')}>OTC</button>
                    <button type="button" disabled={busy || r.mark === null} onClick={() => void load([r.ticker], 'auto')} className={seg(false)}>Auto</button>
                  </div>
                </td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={5} className="px-2 py-4 text-center text-[#4b5a72]">no pairs match</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
