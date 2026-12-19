'use client'

// Settings > Regime: the thresholds behind "uptrend / downtrend / ranging / reversing" (the Regime tab classifier and every trader's regime gate).
// The kernel keeps the defaults; leaving a box at its default changes nothing. Saved on the kernel's disk, applied to all traders at once.

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { osGet, osPost } from '@/lib/os/client'

type Params = Record<string, number>
interface View {
  ok: boolean
  params: Params
  defaults: Params
  edited: string[]
  tf: string
  counts: Record<string, number> | null
  classified: number
  universe: number
}

const GROUPS: { title: string; blurb: string; rows: { key: string; label: string; hint: string; step: number }[] }[] = [
  {
    title: 'Uptrend / downtrend',
    blurb: 'ALL four must pass over the last 40 closed candles, and +DI/-DI must agree with the direction. Lower numbers = more pairs count as trending.',
    rows: [
      { key: 'trendErMin', label: 'Straightness (efficiency) at least', hint: '0-1: net move / distance travelled. 1 = a straight line.', step: 0.05 },
      { key: 'trendTMin', label: 'Slope strength (t-stat) at least', hint: 'how statistically real the slope is. 2 is loose, 4 is strict.', step: 0.5 },
      { key: 'trendAdxMin', label: 'ADX at least', hint: 'trend strength. 18-20 loose, 22 default, 30 strict.', step: 1 },
    ],
  },
  {
    title: 'Ranging',
    blurb: 'Going nowhere AND a tested two-sided box: price crossed its mean and tagged both the top and the bottom. Higher caps / lower counts = more pairs count as ranging.',
    rows: [
      { key: 'rangeErMax', label: 'Efficiency at most', hint: '0-1: how little net progress. 0.3 default.', step: 0.05 },
      { key: 'rangeAdxMax', label: 'ADX below', hint: 'above this the market is too directional for a range.', step: 1 },
      { key: 'rangeMinCrossings', label: 'Mean crossings at least', hint: 'times price crossed the window average.', step: 1 },
      { key: 'rangeMinTouches', label: 'Top AND bottom tags at least', hint: 'times each edge of the box was tested.', step: 1 },
      { key: 'zone', label: 'Edge zone (share of range)', hint: '0.05-0.45: how close to the high/low counts as a tag. Bigger = easier.', step: 0.05 },
    ],
  },
  {
    title: 'Reversing',
    blurb: 'A clean leg (bars -40..-12) followed by the last 12 bars moving against it in a fairly straight line and undoing part of it.',
    rows: [
      { key: 'revLegEr', label: 'Earlier leg straightness at least', hint: '0-1. Lower = messier legs still count.', step: 0.05 },
      { key: 'revRecEr', label: 'Last-12-bars straightness at least', hint: '0-1. Lower = a less clean turn still counts.', step: 0.05 },
      { key: 'revRetrace', label: 'Share of the leg undone at least', hint: '0.1-1. 0.4 = 40% retraced.', step: 0.05 },
    ],
  },
]

export default function RegimeSettings() {
  const [view, setView] = useState<View | null>(null)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [tf, setTf] = useState('1m')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (nextTf: string, keepDraft = false) => {
    try {
      const v = await osGet<View>('/regime_params', { tf: nextTf })
      setView(v)
      if (!keepDraft) setDraft(Object.fromEntries(Object.entries(v.params).map(([k, n]) => [k, String(n)])))
    } catch (e) {
      setMsg((e as Error).message)
    }
  }, [])
  useEffect(() => { void load(tf, true) }, [tf, load])
  useEffect(() => { void load('1m') }, [load])

  const save = async (reset = false) => {
    setBusy(true)
    setMsg('')
    try {
      const patch: Record<string, number> = {}
      if (!reset) for (const [k, s] of Object.entries(draft)) { const n = Number(s); if (s.trim() !== '' && Number.isFinite(n)) patch[k] = n }
      const v = await osPost<View>(`/regime_params?tf=${tf}`, reset ? { reset: true } : patch)
      setView(v)
      setDraft(Object.fromEntries(Object.entries(v.params).map(([k, n]) => [k, String(n)])))
      setMsg(reset ? 'Back to the defaults.' : 'Saved - every trader and the Regime tab use these now.')
    } catch (e) {
      setMsg((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const c = view?.counts
  return (
    <div className="space-y-4">
      <p className="text-[10px] leading-4 text-[#7c8aa5]">
        What counts as an uptrend, downtrend, ranging or reversing pair. These are the rules behind the Regime tab and the regime gate of the Auto, Meta and Omni traders. The boxes start at the built-in defaults; change them to loosen or tighten the gate.
      </p>
      <div className="flex flex-wrap items-center gap-2 rounded border border-[#1c2739] bg-[#0d1420] px-2 py-1.5 font-mono text-[10px] text-[#aab6cc]">
        <span className="text-[#4b5a72]">right now on</span>
        <select value={tf} onChange={(e) => setTf(e.target.value)} className="h-6 rounded border border-[#2a3750] bg-[#05080f] px-1 text-[10px] text-[#dbe4f0]">
          {['1m', '5m', '15m', '30m', '1h'].map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        {c ? (
          <span>
            ▲ up <b className="text-emerald-300">{c['trend-up'] ?? 0}</b> · ▼ down <b className="text-rose-300">{c['trend-down'] ?? 0}</b> · ↔ ranging <b className="text-cyan-300">{c.ranging ?? 0}</b> · noise <b>{c.noise ?? 0}</b> · of {view?.classified} classified / {view?.universe} open
          </span>
        ) : <span className="text-[#4b5a72]">no board yet</span>}
        <Button size="sm" variant="outline" onClick={() => void load(tf, true)} className="ml-auto h-6 border-[#2a3750] px-2 text-[9px] uppercase">Refresh</Button>
      </div>
      {GROUPS.map((g) => (
        <section key={g.title}>
          <h4 className="mb-1 text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-400">{g.title}</h4>
          <p className="mb-2 text-[10px] leading-4 text-[#4b5a72]">{g.blurb}</p>
          <div className="grid grid-cols-2 gap-2">
            {g.rows.map((r) => {
              const def = view?.defaults[r.key]
              const isEdited = view?.edited.includes(r.key)
              return (
                <label key={r.key} className="block" title={r.hint}>
                  <span className="mb-1 block text-[9px] uppercase tracking-wider text-[#4b5a72]">
                    {r.label} {isEdited && <span className="text-amber-300">· edited</span>}
                  </span>
                  <Input
                    type="number"
                    step={r.step}
                    value={draft[r.key] ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, [r.key]: e.target.value }))}
                    className="h-8 border-[#1c2739] bg-[#101828] font-mono text-[12px]"
                  />
                  <span className="mt-0.5 block text-[8px] text-[#3d4c66]">default {def} · {r.hint}</span>
                </label>
              )
            })}
          </div>
        </section>
      ))}
      <div className="flex items-center gap-2">
        <Button disabled={busy} onClick={() => void save(false)} className="h-8 bg-cyan-600 px-3 text-[11px] text-white hover:bg-cyan-500">Save</Button>
        <Button disabled={busy} variant="outline" onClick={() => void save(true)} className="h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5] hover:text-amber-300">Reset all to defaults</Button>
        {msg && <span className="text-[10px] text-[#7c8aa5]">{msg}</span>}
      </div>
      <p className="text-[9px] leading-4 text-[#3d4c66]">Save, then press Refresh to see how many pairs each regime holds under the new rules (the board caches for about 15 seconds). Fuzz Lab and backtests label past bars with the same rules, so their regime splits change too.</p>
    </div>
  )
}
