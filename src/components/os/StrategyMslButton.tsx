'use client'
// "MSL version" of the Strategy Lab strategy currently chosen: a native, offline-runnable MSL script whose params became inputs.
// Checked bar by bar against the strategy on the kernel side. Strategies built on models / order flow have no MSL form and say so.
import { useState } from 'react'
import { osPost, saveMetaStrategy } from '@/lib/os/client'

type Res = { ok: true; script: string; note: string } | { ok: false; error: string }

export function StrategyMslButton({ strategyId, name, params, expiryBars }: { strategyId: string; name: string; params: Record<string, number | string>; expiryBars: number }) {
  const [res, setRes] = useState<Res | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const make = async () => {
    setBusy(true); setMsg('')
    try { setRes(await osPost<Res>('/strategy_msl', { id: strategyId, params, expiryBars })) } catch (e) { setRes({ ok: false, error: e instanceof Error ? e.message : String(e) }) } finally { setBusy(false) }
  }
  const btn = 'rounded border border-[#2a3750] px-2 py-0.5 font-mono text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300'
  return (
    <div className="w-full">
      <button type="button" onClick={() => void make()} disabled={busy} className={btn} title="Turn this strategy, with the params above, into a native MSL script">{busy ? 'building…' : 'get MSL version'}</button>
      {res && !res.ok && <div className="mt-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 font-mono text-[9.5px] leading-snug text-amber-200">{res.error}</div>}
      {res && res.ok && (
        <div className="mt-1 space-y-1 rounded border border-[#1c2739] bg-[#0a101b] p-2">
          <div className="font-mono text-[9px] leading-snug text-[#7c8aa5]">{res.note} It signals on the same bars as the Strategy Lab version (checked bar by bar). Every param is an input, so the Fuzz Lab can sweep it.</div>
          <pre className="max-h-56 overflow-auto rounded border border-[#141d2e] bg-[#06090f] p-1.5 font-mono text-[8.5px] leading-snug text-[#aab6cc]">{res.script}</pre>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className={btn} onClick={() => { void navigator.clipboard?.writeText(res.script); setMsg('copied') }}>copy MSL</button>
            <button type="button" className={btn} onClick={async () => { const r = await saveMetaStrategy({ name: `${name} (MSL)`.slice(0, 60), mode: 'all', conditions: [], script: res.script }); setMsg(r.ok ? 'saved in Meta-Strategy (not armed anywhere)' : r.error ?? 'save failed') }}>save as strategy</button>
            {msg && <span className="font-mono text-[9px] text-emerald-300">{msg}</span>}
          </div>
        </div>
      )}
    </div>
  )
}
