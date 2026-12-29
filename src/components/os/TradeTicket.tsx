'use client'

// IQAIR//OS - Trade ticket: Binary / Turbo / Digital / CFD (paper + LIVE via iqair)
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { AccountState, AssetRow, Position, Timeframe, TradeKind } from '@/lib/os/client'
import { BINARY_EXPIRY_MINUTES, BLITZ_EXPIRY_SECONDS, fmtBlitz, KIND_LABEL, TIMEFRAME_SECONDS, fmtExpiryMinutes, fmtMoney, fmtPrice, osGet, osPost } from '@/lib/os/client'

// IQ Option's real broker only ever accepts these durations for binary/turbo
// options - anything else is rejected with its own misleading "asset is not
// available" message. Used to clamp both the UI's own chip picker and any
// signal-prefilled expiry (which arrives as "N bars of the chart's tf" and
// needs converting to a real minute count before it can be clamped).
function clampOptionExpiryMin(kind: TradeKind, minutes: number): number {
  if (kind === 'binary') {
    return BINARY_EXPIRY_MINUTES.reduce((best, v) => (Math.abs(v - minutes) < Math.abs(best - minutes) ? v : best))
  }
  if (kind === 'turbo') return Math.max(1, Math.min(5, Math.round(minutes)))
  return minutes
}

// Task 64-b: a chart-signal can load the ticket - kind, expiry and CFD
// levels arrive pre-filled, the voted side is highlighted. The money action
// stays deliberate: nothing is ever placed without the operator's click.
export interface TicketPrefill {
  nonce: number
  kind: TradeKind
  side: 'call' | 'put'
  expiryBars?: number
  digitalExpirySec?: number
  tpPct?: number
  slPct?: number
  source: string
}

interface Props {
  asset: AssetRow | undefined
  tf: Timeframe
  price: number
  account: AccountState | null
  prefill?: TicketPrefill | null
  /** restrict the kind selector (e.g. the Finder's option / cfd tabs); the first one is the starting kind */
  kinds?: TradeKind[]
  onPlaced: (p: Position) => void
  onError: (msg: string) => void
}

const DIGITAL_EXPIRIES = [
  { sec: 300, label: '5m' },
  { sec: 900, label: '15m' },
  { sec: 1800, label: '30m' },
]

export default function TradeTicket({ asset, tf, price, account, prefill, kinds, onPlaced, onError }: Props) {
  const [kind, setKind] = useState<TradeKind>(kinds?.[0] ?? 'binary')
  const [side, setSide] = useState<'call' | 'put' | null>(null)
  const [amount, setAmount] = useState('1')
  // BUG FIX (round 2): round 1 replaced "N bars of the chart's CURRENT tf"
  // (which silently changed duration whenever you switched the chart's
  // timeframe) with an independent expiryTf - but that still let you pick
  // ANY resulting duration, and IQ Option's real broker only ever accepts
  // 1 or 5 MINUTE expiries for binary options (1-5 minutes for turbo) -
  // anything else gets rejected with the broker's own misleading "asset is
  // not available" message, even though the asset is genuinely open. So
  // binary/turbo now pick a duration DIRECTLY, in minutes, from exactly the
  // set IQ Option supports - no tf/bars math involved at all, same as how
  // digital already worked below.
  const [optionExpiryMin, setOptionExpiryMin] = useState(1)
  // blitz is sub-minute (5-60s) - a direct seconds picker, same idea as
  // optionExpiryMin above but never multiplied by 60. Reverse-engineered
  // from a single captured trade - see BLITZ_EXPIRY_SECONDS in client.ts.
  const [blitzExpirySec, setBlitzExpirySec] = useState(60)
  const [digitalExpiry, setDigitalExpiry] = useState(300)
  const [strikeOffset, setStrikeOffset] = useState('0')
  const [leverage, setLeverage] = useState(String(asset?.leverage ?? 10))
  const [tp, setTp] = useState('0.4')
  const [sl, setSl] = useState('0.25')
  const [busy, setBusy] = useState(false)
  const [fromSignal, setFromSignal] = useState<{ label: string; side: 'call' | 'put' } | null>(null)

  // signal -> ticket: re-applies on every nonce bump (re-taking the same
  // signal re-fires it), keeps the source strip up until dismissed
  useEffect(() => {
    if (!prefill) return
    setKind(prefill.kind)
    // prefill.expiryBars arrives as "N bars of the chart's tf" from whatever
    // signal suggested it - convert to minutes and clamp to what IQ Option's
    // broker actually supports for that kind before applying it.
    if (prefill.expiryBars !== undefined && (prefill.kind === 'binary' || prefill.kind === 'turbo')) {
      const minutes = (prefill.expiryBars * (TIMEFRAME_SECONDS[tf] ?? 60)) / 60
      setOptionExpiryMin(clampOptionExpiryMin(prefill.kind, minutes))
    }
    if (prefill.digitalExpirySec !== undefined) setDigitalExpiry(prefill.digitalExpirySec)
    if (prefill.tpPct !== undefined) setTp(String(prefill.tpPct))
    if (prefill.slPct !== undefined) setSl(String(prefill.slPct))
    setFromSignal({ label: prefill.source, side: prefill.side })
  }, [prefill?.nonce])

  // kind switch (e.g. turbo's 3m -> binary, which doesn't support 3m):
  // snap to the nearest duration the NEW kind actually supports instead of
  // silently carrying over an invalid one.
  useEffect(() => {
    setOptionExpiryMin((m) => clampOptionExpiryMin(kind, m))
  }, [kind])

  const amt = Math.max(0, Number(amount) || 0)
  const payout =
    kind === 'turbo' || kind === 'blitz'
      ? asset?.turboPayout ?? (asset?.payout ?? 0.85) - 0.02
      : kind === 'digital'
        ? asset?.digitalPayout ?? (asset?.payout ?? 0.85) + 0.05
        : asset?.payout ?? 0.85
  const lev = Math.max(1, Number(leverage) || 1)
  const notional = kind === 'cfd' ? amt * lev : 0
  const win = kind === 'cfd' ? notional * (Number(tp) / 100) : kind === 'binary' || kind === 'turbo' || kind === 'blitz' || kind === 'digital' ? amt * payout : amt * (Number(tp) / 100)
  const riskAmt = kind === 'cfd' ? Math.min(amt, notional * (Number(sl) / 100)) : amt

  const placing = useRef(false) // sync lock: state-based busy lags a fast double-click
  const place = async (s: 'call' | 'put') => {
    if (placing.current) return
    if (!asset?.ticker) return onError('no asset selected')
    if (!(amt > 0) || !Number.isFinite(amt)) return onError('enter a stake above 0')
    placing.current = true
    setSide(s)
    setBusy(true)
    try {
      const res = await osPost<{ ok: boolean; position?: Position; error?: string }>('/trade', {
        asset: asset?.ticker,
        tf,
        side: s,
        kind,
        amount: amt,
        // exact duration in seconds, picked directly from IQ's own
        // supported set (see optionExpiryMin above) - no tf/bars
        // conversion for the backend to get wrong or round badly.
        ...(kind === 'binary' || kind === 'turbo' ? { expirySec: optionExpiryMin * 60 } : {}),
        ...(kind === 'blitz' ? { expirySec: blitzExpirySec } : {}),
        ...(kind === 'digital' ? { expirySec: digitalExpiry, strikeOffsetPct: Number(strikeOffset) || 0 } : {}),
        ...(kind === 'cfd' ? { leverage: lev, tp: Number(tp), sl: Number(sl) } : {}),
        // Task 58 (P2): the hardcoded mode:'paper' is GONE - the kernel routes
        // by the ACCOUNT SOURCE (body.mode is deliberately ignored), so sending
        // a paper mode on a live session was misleading dead weight.
      })
      if (res.ok && res.position) onPlaced(res.position)
      else onError(res.error ?? 'order rejected')
    } catch (err) {
      onError((err as Error).message)
    } finally {
      placing.current = false
      setBusy(false)
      setTimeout(() => setSide(null), 700)
    }
  }

  const chips = [1, 5, 10, 25, 50, 100]

  // Task 58 (P2): the badge used to be a static PAPER chip while /trade
  // routes by the actual account source - on an IQ session the ticket claimed
  // paper while placing REAL trades. Read the live source.
  const [ledger, setLedger] = useState<'paper' | 'iq'>('paper')
  useEffect(() => {
    let alive = true
    const read = () =>
      osGet<AccountState & { source?: 'paper' | 'iq' }>('/account')
        .then((a) => {
          if (alive) setLedger(a.source ?? 'paper')
        })
        .catch(() => {})
    void read()
    const t = setInterval(read, 10_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-[#1c2739] bg-[#0b111c] p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">Trade Ticket</h3>
        <div className="flex items-center gap-1">
          <span
            className={
              ledger === 'iq'
                ? 'rounded border border-rose-500/40 bg-rose-500/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-rose-300'
                : 'rounded border border-cyan-500/40 bg-cyan-500/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-cyan-300'
            }
          >
            {ledger === 'iq' ? 'LIVE · IQ' : 'PAPER'}
          </span>
          {asset && (
            <span className="font-mono text-[9px] text-[#4b5a72]">{asset.open ? 'open' : 'closed'}</span>
          )}
        </div>
      </div>

      {/* kind selector */}
      <div className="grid gap-1 rounded-md bg-[#101828] p-1" style={{ gridTemplateColumns: `repeat(${(kinds ?? ['binary', 'turbo', 'blitz', 'digital', 'cfd']).length}, minmax(0, 1fr))` }}>
        {(kinds ?? (['binary', 'turbo', 'blitz', 'digital', 'cfd'] as TradeKind[])).map((k) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            className={`rounded py-1 text-[10px] font-bold uppercase tracking-wider transition-colors ${
              kind === k ? 'bg-[#1c2739] text-cyan-300' : 'text-[#4b5a72] hover:text-[#aab6cc]'
            }`}
          >
            {KIND_LABEL[k]}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
        <div>
          <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">
            {kind === 'cfd' ? 'Margin $' : 'Stake $'}
          </div>
          <Input
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
            className="h-8 border-[#1c2739] bg-[#101828] text-right text-[12px] text-[#e2e8f0]"
          />
        </div>

        {kind === 'binary' && (
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]" title="IQ Option's binary options only ever settle at one of these exact durations - not a chart-timeframe multiple">
              Expiry
            </div>
            <div className="grid grid-cols-5 gap-1">
              {BINARY_EXPIRY_MINUTES.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setOptionExpiryMin(m)}
                  className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                    optionExpiryMin === m ? 'border-violet-500/50 bg-violet-500/10 text-violet-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                  }`}
                >
                  {fmtExpiryMinutes(m)}
                </button>
              ))}
            </div>
          </div>
        )}

        {kind === 'turbo' && (
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]" title="IQ Option's turbo options settle anywhere from 1 to 5 minutes - not a chart-timeframe multiple">
              Expiry
            </div>
            <div className="grid grid-cols-5 gap-1">
              {[1, 2, 3, 4, 5].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setOptionExpiryMin(m)}
                  className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                    optionExpiryMin === m ? 'border-violet-500/50 bg-violet-500/10 text-violet-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                  }`}
                >
                  {m}m
                </button>
              ))}
            </div>
          </div>
        )}

        {kind === 'blitz' && (
          <div>
            <div
              className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]"
              title="Experimental: reverse-engineered from a single captured trade, not documented by IQ Option - start with the smallest stake"
            >
              Expiry
            </div>
            <div className="grid grid-cols-3 gap-1">
              {BLITZ_EXPIRY_SECONDS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setBlitzExpirySec(s)}
                  className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                    blitzExpirySec === s ? 'border-violet-500/50 bg-violet-500/10 text-violet-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                  }`}
                >
                  {fmtBlitz(s)}
                </button>
              ))}
            </div>
          </div>
        )}

        {kind === 'digital' && (
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">Expiry</div>
            <div className="grid grid-cols-3 gap-1">
              {DIGITAL_EXPIRIES.map((d) => (
                <button
                  key={d.sec}
                  onClick={() => setDigitalExpiry(d.sec)}
                  className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                    digitalExpiry === d.sec ? 'border-violet-500/50 bg-violet-500/10 text-violet-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>
            {/* a signal can load an off-chip digital expiry (kernel accepts any
                sec >= 60) - show it as a live custom chip instead of silently
                snapping the plan back to the nearest preset */}
            {!DIGITAL_EXPIRIES.some((d) => d.sec === digitalExpiry) && (
              <div className="mt-1 flex items-center gap-1">
                <span className="rounded border border-violet-500/50 bg-violet-500/10 px-2 py-0.5 font-mono text-[10px] text-violet-300">
                  {digitalExpiry % 60 === 0 ? `${digitalExpiry / 60}m` : `${digitalExpiry}s`} · from signal
                </span>
                <button
                  type="button"
                  onClick={() => setDigitalExpiry(300)}
                  className="font-mono text-[8px] uppercase text-[#4b5a72] hover:text-rose-300"
                  title="drop the signal expiry, back to 5m"
                >
                  reset
                </button>
              </div>
            )}
          </div>
        )}

        {kind === 'cfd' && (
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">
              Leverage (max 1:{asset?.leverage ?? 30})
            </div>
            <Input
              value={leverage}
              onChange={(e) => setLeverage(e.target.value.replace(/[^0-9]/g, ''))}
              className="h-8 border-[#1c2739] bg-[#101828] text-right text-[12px] text-[#e2e8f0]"
            />
          </div>
        )}
      </div>

      {kind === 'digital' && (
        <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">Strike offset % (0 = ATM)</div>
            <Input
              value={strikeOffset}
              onChange={(e) => setStrikeOffset(e.target.value.replace(/[^0-9.]/g, ''))}
              className="h-8 border-[#1c2739] bg-[#101828] text-right text-[12px] text-[#e2e8f0]"
            />
          </div>
          <div className="flex items-end">
            <div className="w-full rounded bg-[#101828] px-2 py-1.5 text-[10px]">
              <span className="text-[#4b5a72]">strike </span>
              <span className="text-violet-300">
                {fmtPrice(
                  asset ? (side === 'put' ? price * (1 - (Number(strikeOffset) || 0) / 100) : price * (1 + (Number(strikeOffset) || 0) / 100)) : price,
                  asset?.ticker
                )}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* TP/SL are CFD-only mechanics. Binary/turbo/digital options are
          fixed-payout, fixed-expiry contracts: the stake is the risk and the
          payout is the win - there is nothing to take-profit or stop-out. */}
      {kind === 'cfd' && (
        <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">TP %</div>
            <Input
              value={tp}
              onChange={(e) => setTp(e.target.value.replace(/[^0-9.]/g, ''))}
              className="h-8 border-[#1c2739] bg-[#101828] px-1 text-right text-[12px] text-emerald-400"
            />
          </div>
          <div>
            <div className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">SL %</div>
            <Input
              value={sl}
              onChange={(e) => setSl(e.target.value.replace(/[^0-9.]/g, ''))}
              className="h-8 border-[#1c2739] bg-[#101828] px-1 text-right text-[12px] text-rose-400"
            />
          </div>
        </div>
      )}

      <div className="flex gap-1">
        {chips.map((c) => (
          <button
            key={c}
            onClick={() => setAmount(String(c))}
            className="flex-1 rounded border border-[#1c2739] bg-[#0d1420] py-1 text-[10px] font-mono text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
          >
            {c}
          </button>
        ))}
      </div>

      <div className="flex justify-between rounded-md bg-[#101828] px-2.5 py-1.5 font-mono text-[10px]">
        <span className="text-[#4b5a72]">
          entry <span className="text-[#aab6cc]">{fmtPrice(price, asset?.ticker)}</span>
        </span>
        {kind === 'cfd' ? (
          <span className="text-[#4b5a72]">
            notional <span className="text-emerald-400">{fmtMoney(notional)}</span>
          </span>
        ) : (
          <span className="text-emerald-400">payout {(payout * 100).toFixed(0)}%</span>
        )}
        <span className="text-emerald-400">win +{fmtMoney(win)}</span>
        <span className="text-rose-400">risk -{fmtMoney(riskAmt)}</span>
      </div>

      {fromSignal && (
        <div className="flex items-center gap-1.5 rounded border border-cyan-500/30 bg-cyan-500/5 px-2 py-1">
          <span className="font-mono text-[8px] font-bold uppercase tracking-wider text-cyan-300">signal → ticket</span>
          <span className="truncate font-mono text-[9px] text-[#aab6cc]" title={fromSignal.label}>
            {fromSignal.label}
          </span>
          <button
            type="button"
            onClick={() => setFromSignal(null)}
            className="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-[10px] text-[#4b5a72] hover:text-rose-300"
            title="dismiss the signal source note (fields stay as loaded)"
          >
            ×
          </button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <Button
          disabled={busy || account?.killSwitch || asset?.open === false}
          onClick={() => place('call')}
          className={`h-11 bg-emerald-600 font-bold tracking-wider text-white hover:bg-emerald-500 disabled:opacity-40 ${
            fromSignal?.side === 'call' ? 'ring-2 ring-emerald-400/70' : ''
          }`}
          title={fromSignal?.side === 'call' ? 'the chart engines vote this side - press to place' : undefined}
        >
          {side === 'call' ? '…' : kind === 'cfd' ? '▲ BUY' : '▲ HIGHER'}
        </Button>
        <Button
          disabled={busy || account?.killSwitch || asset?.open === false}
          onClick={() => place('put')}
          className={`h-11 bg-rose-600 font-bold tracking-wider text-white hover:bg-rose-500 disabled:opacity-40 ${
            fromSignal?.side === 'put' ? 'ring-2 ring-rose-400/70' : ''
          }`}
          title={fromSignal?.side === 'put' ? 'the chart engines vote this side - press to place' : undefined}
        >
          {side === 'put' ? '…' : kind === 'cfd' ? '▼ SELL' : '▼ LOWER'}
        </Button>
      </div>
      {account?.killSwitch && (
        <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1.5 text-center text-[10px] font-bold uppercase tracking-wider text-rose-400">
          Kill switch engaged - trading halted
        </div>
      )}
      {!account?.killSwitch && asset?.open === false && (
        <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-center text-[10px] font-bold uppercase tracking-wider text-amber-400">
          Market closed for {asset.ticker} - trading disabled
        </div>
      )}
      {kind === 'digital' && (
        <div className="text-center font-mono text-[9px] text-[#4b5a72]">
          digital: price must finish beyond the strike at expiry - ATM pays full rate
        </div>
      )}
    </div>
  )
}
