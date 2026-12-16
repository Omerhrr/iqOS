'use client'

// IQAIR//OS - "trade only in this market regime" picker shared by the Backtest Lab (single / optimize / walk-forward / asset sweep) and the Replay Lab.
// A signal counts only when the regime AT ITS SIGNAL BAR was one of the ticked ones (labels use candles up to that bar only - no look-ahead). Nothing ticked = off.
// Same four regimes as the traders' regime filter: uptrend / downtrend / ranging (the Regime tab's classifier) and reversing (a clean leg that has just turned).

export type RegimeSliceWant = 'up' | 'down' | 'range' | 'reverse'
const OPTS: [RegimeSliceWant, string, string][] = [
  ['up', 'Uptrend', 'price drifting up in a fairly straight line (ADX + slope + efficiency agree)'],
  ['down', 'Downtrend', 'price drifting down in a fairly straight line'],
  ['range', 'Ranging', 'two-sided box: crossed its mean several times and tagged both edges'],
  ['reverse', 'Reversing', 'a clean earlier move whose last 12 bars have turned against it, undoing at least 40% of it'],
]

export default function RegimeSliceBar({ value, onChange }: { value: RegimeSliceWant[]; onChange: (v: RegimeSliceWant[]) => void }) {
  const on = value.length > 0
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] px-3 py-2">
      <div className="text-[9px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">Only trade in regime</div>
      <div className="flex flex-wrap gap-1">
        {OPTS.map(([k, label, tip]) => {
          const sel = value.includes(k)
          return (
            <button key={k} type="button" title={tip} onClick={() => onChange(sel ? value.filter((x) => x !== k) : [...value, k])}
              className={`rounded border px-2 py-0.5 font-mono text-[10px] ${sel ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5] hover:text-[#dbe4f0]'}`}>{label}</button>
          )
        })}
      </div>
      <span className="font-mono text-[9px] text-[#4b5a72]">{on ? 'a signal is taken only when its signal bar was in a ticked regime; choppy / unreadable bars are skipped' : 'off: every signal is taken'}</span>
    </div>
  )
}
