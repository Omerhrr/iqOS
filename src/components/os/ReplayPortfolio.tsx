'use client'
// IQAIR//OS - Replay Lab: the same strategy run on several pairs at once. Every pair keeps its OWN conditions (its own signals, its own win-streak gate); the trades are then
// merged on one clock and played through ONE account (shared balance, optional cap on trades open at once).
import { useMemo } from 'react'
import type { ReplayRunResult, ReplayTrade } from '@/lib/os/client'
import { isTie, simulateBalance } from '@/lib/replayBalance'
import { gateTrades, thinOneAtATime, capOpen } from '@/lib/replayFilter'

export interface PortfolioOpts { gateOn: boolean; gateN: number; oneAtATime: boolean; maxOpen: number; useBal: boolean; startBal: number; compound: boolean; stakePct: number; stake: number; payout: number }
type PT = ReplayTrade & { pair: string }

export default function ReplayPortfolio({ results, failed, opts, onOpenPair }: { results: Record<string, ReplayRunResult>; failed: Record<string, string>; opts: PortfolioOpts; onOpenPair: (pair: string) => void }) {
  const pairs = Object.keys(results)
  const calc = useMemo(() => {
    const any = results[pairs[0]]
    const bs = any?.barSeconds ?? 60
    const exOf = (t: ReplayTrade) => t.exitTime ?? t.time + bs + t.expiryBars * bs
    const perPair: PT[][] = pairs.map((p) => {
      let tr = results[p].trades ?? []
      if (opts.gateOn) tr = gateTrades(tr, bs, opts.gateN)
      if (opts.oneAtATime) tr = thinOneAtATime(tr, bs)
      return tr.map((t) => ({ ...t, pair: p }))
    })
    const merged = perPair.flat().sort((a, b) => a.time - b.time || a.pair.localeCompare(b.pair))
    const taken = capOpen(merged, bs, opts.maxOpen)
    const sim = simulateBalance(taken, { useBal: opts.useBal, startBal: opts.startBal, compound: opts.compound, stakePct: opts.stakePct, stake: opts.stake, payoutPct: opts.payout, barSec: bs })
    const placed = taken.filter((t) => !sim.info.get(t)?.skipped).sort((a, b) => exOf(a) - exOf(b))
    const base = opts.useBal ? opts.startBal : 0
    let eq = base, peak = base, dd = 0, w = 0
    const curve: number[] = [base]
    const by: Record<string, { n: number; w: number; pnl: number; raw: number }> = {}
    for (const p of pairs) by[p] = { n: 0, w: 0, pnl: 0, raw: results[p].trades?.length ?? 0 }
    for (const t of placed) {
      const st = sim.info.get(t)?.stake ?? opts.stake
      const pnl = t.win ? st * (opts.payout / 100) : isTie(t) ? 0 : -st
      eq += pnl; if (t.win) w++
      peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); curve.push(eq)
      const b = by[t.pair]; if (!isTie(t)) b.n++; if (t.win) b.w++; b.pnl += pnl
    }
    let maxConc = 0
    { const ev: [number, number][] = []; for (const t of placed) { ev.push([t.time + bs, 1], [exOf(t), -1]) } ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]); let c = 0; for (const [, d] of ev) { c += d; maxConc = Math.max(maxConc, c) } }
    return { placed, skipped: taken.length - placed.length, dropped: merged.length - taken.length, wins: w, ties: placed.filter(isTie).length, pnl: eq - base, balance: eq, dd, curve, by, maxConc, wiped: opts.useBal && sim.wipedAt !== null, be: 100 / (1 + opts.payout / 100) / 100 * 100 }
  }, [results, opts, pairs.join('|')])  // eslint-disable-line react-hooks/exhaustive-deps

  if (!pairs.length && !Object.keys(failed).length) return null
  const n = calc.placed.length
  const decided = n - calc.ties
  const wr = decided ? (calc.wins / decided) * 100 : null
  const cur = calc.curve
  const lo = Math.min(...cur), hi = Math.max(...cur), span = hi - lo || 1
  const W = 600, H = 70
  const path = cur.map((v, i) => `${i ? 'L' : 'M'}${((i / Math.max(1, cur.length - 1)) * W).toFixed(1)},${(H - ((v - lo) / span) * (H - 4) - 2).toFixed(1)}`).join(' ')
  const money = (v: number) => `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(2)}`
  const th = 'px-1.5 py-0.5 text-left font-mono text-[8.5px] uppercase text-[#4b5a72]'
  const td = 'px-1.5 py-0.5 font-mono text-[10px] text-[#aab6cc]'
  return (
    <div className="flex flex-col gap-1.5 rounded border border-[#1c2739] bg-[#0a101b] p-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[10px]">
        <span className="font-bold uppercase tracking-wide text-[#aab6cc]">portfolio · {pairs.length} pair{pairs.length === 1 ? '' : 's'}</span>
        <span className="text-[#dbe4f0]">{n} trades{calc.ties ? ` (${calc.ties} ties refunded)` : ''}</span>
        <span className="text-[#dbe4f0]">win rate {wr === null ? 'n/a' : `${wr.toFixed(1)}%`}</span>
        <span className={calc.pnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}>P/L {money(calc.pnl)}</span>
        {opts.useBal && <span className={calc.wiped ? 'font-bold text-rose-300' : 'text-[#dbe4f0]'}>{calc.wiped ? 'ACCOUNT WIPED OUT' : `balance ${calc.balance.toFixed(2)}`}</span>}
        <span className="text-[#7c8aa5]">max drawdown {calc.dd.toFixed(2)} · most open at once {calc.maxConc}</span>
        {calc.dropped > 0 && <span className="text-amber-300">{calc.dropped} signals skipped (max open cap)</span>}
        {calc.skipped > 0 && <span className="text-amber-300">{calc.skipped} skipped (balance too low)</span>}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[70px] w-full rounded border border-[#141d2e] bg-[#06090f]" preserveAspectRatio="none"><path d={path} fill="none" stroke={calc.pnl >= 0 ? '#34d399' : '#fb7185'} strokeWidth="1.5" vectorEffect="non-scaling-stroke" /></svg>
      <table className="w-full border-collapse">
        <thead><tr><th className={th}>pair</th><th className={th}>signals</th><th className={th}>taken</th><th className={th}>wins</th><th className={th}>win rate</th><th className={th}>P/L</th><th className={th} /></tr></thead>
        <tbody>
          {pairs.map((p) => { const b = calc.by[p]; return (
            <tr key={p} className="border-t border-[#141d2e]">
              <td className={`${td} font-bold text-[#dbe4f0]`}>{p}</td><td className={td}>{b.raw}</td><td className={td}>{b.n}</td><td className={td}>{b.w}</td>
              <td className={td}>{b.n ? `${((b.w / b.n) * 100).toFixed(1)}%` : '-'}</td>
              <td className={`${td} ${b.pnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>{b.n ? money(b.pnl) : '-'}</td>
              <td className={td}><button type="button" onClick={() => onOpenPair(p)} className="rounded border border-[#2a3750] px-1.5 text-[9px] uppercase text-[#aab6cc] hover:border-cyan-500/50 hover:text-cyan-300">replay this pair</button></td>
            </tr>) })}
          {Object.entries(failed).map(([p, e]) => (<tr key={p} className="border-t border-[#141d2e]"><td className={`${td} font-bold`}>{p}</td><td className={`${td} text-amber-300`} colSpan={6}>{e}</td></tr>))}
        </tbody>
      </table>
      <div className="font-mono text-[8.5px] leading-snug text-[#4b5a72]">Each pair is judged on its OWN signals (its own win-streak gate and one-at-a-time rule); the taken trades share one account. Only trades of pairs that actually fired count, so a pair with no signals simply contributes nothing.</div>
    </div>
  )
}
