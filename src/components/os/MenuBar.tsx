'use client'

// IQAIR//OS - Menu bar: brand, selectors, account status, kill switch, settings
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { AccountState, AssetRow, ChartType, OsMode, RiskConfig, Timeframe } from '@/lib/os/client'
import { CHART_TYPES, TIMEFRAMES, fmtClock, fmtMoney, fmtPct, osGet, osPost } from '@/lib/os/client'
import ChartTypePicker from './ChartTypePicker'
import type { PatternDetail } from './PairSignalPanel'

interface Props {
  assets: AssetRow[]
  asset: string
  tf: Timeframe
  chartType: ChartType
  registrySize: number
  account: AccountState | null
  risk: RiskConfig | null
  mode: OsMode
  onSelectAsset: (a: string) => void
  onSelectTf: (t: Timeframe) => void
  onChartTypeChange: (t: ChartType) => void
  onOpenPicker: () => void
  onOpenDrawingPicker?: () => void
  onModeChanged: (m: OsMode) => void
  onRiskChanged: (r: RiskConfig) => void
  onAccountChanged: (a: AccountState) => void
  onSourceChanged: (fresh: AccountState, kernelActiveAsset?: string) => void
  onError: (m: string) => void
  /** Same detail the Pair Signal panel's top candle/HA pattern chip shows
   * on hover (patternHitDetail) - mirrored here so it's visible without
   * hovering, and it updates live as the panel's own data refreshes. */
  candleDetail?: PatternDetail | null
  haDetail?: PatternDetail | null
  /** Where price sits vs the TPO POC (analytics/tpo.ts) - same treatment,
   * a third "something interesting" read alongside the candle/HA ones. */
  pocDetail?: PatternDetail | null
  /** Second detail row, below the candle/HA/POC one: Kalman/OU stretch
   * z-score, the standalone ADX/DI trend read and the latest candle's
   * buy-sell delta - same PatternDetail shape/treatment, just a different
   * trio of "what's happening right now" reads. */
  ouDetail?: PatternDetail | null
  adxDetail?: PatternDetail | null
  deltaDetail?: PatternDetail | null
  /** Third detail row, below OU/ADX/delta: the Smart Money Concepts panel's
   * own net lean (analytics/smc.ts - FVG/OB/BOS/CHoCH/sweep/OTE/breaker/
   * S&D/S&R/breakout/CRT/Power of 3/Silver Bullet/KRM), same
   * PatternDetail shape/treatment as every other read on this strip. */
  smcDetail?: PatternDetail | null
  /** What specifically hit on the CURRENT (still-forming) candle - the
   * kind(s) and direction of any SMC signal whose barsAgo is 0, e.g. "FVG▲,
   * BOS▼" - separate from smcDetail above, which is the panel's overall
   * net lean across every active signal, not just this candle's. null
   * when nothing has hit on this candle yet. */
  smcNowDetail?: PatternDetail | null
}

function detailColor(d: PatternDetail): string {
  return d.direction === 'bullish' ? 'text-emerald-400' : d.direction === 'bearish' ? 'text-rose-400' : 'text-[#5a6a85]'
}

/** One pattern readout for the full-width strip under the header - a single
 * truncated line (hover for the untruncated text) so it never grows taller
 * than the bar and pushes the header's own row around. */
/** `grow=false` (the POC read) keeps to a capped width on the left instead
 * of sharing flex-1 equally with the candle/HA pattern lines - those two
 * carry longer, more important pattern notes and were getting squeezed. */
function DetailLine({ d, grow = true }: { d: PatternDetail; grow?: boolean }) {
  const arrow = d.reliability >= 3 && d.direction !== 'neutral' ? (d.direction === 'bullish' ? '▲ ' : '▼ ') : ''
  return (
    <div
      className={`truncate font-mono text-[9px] ${detailColor(d)} ${grow ? 'min-w-0 flex-1' : 'max-w-[170px] shrink-0'}`}
      title={d.text}
    >
      {arrow}
      {d.text}
    </div>
  )
}

export default function MenuBar(props: Props) {
  const [now, setNow] = useState(0)
  // MSL custom chart types (saved in the kernel) join the chart-type list; the indicator-library editor fires 'msl-chart-types-changed' after a save/delete
  const [mslCharts, setMslCharts] = useState<{ id: ChartType; label: string }[]>([])
  const [drawCount, setDrawCount] = useState(0)
  useEffect(() => {
    const load = () => { void osGet<{ ok: boolean; tools: unknown[]; builtin: unknown[] }>('/msl_drawing_tools', { summary: 1 }).then((d) => { if (d.ok) setDrawCount(d.tools.length + d.builtin.length) }).catch(() => {}) }
    load()
    window.addEventListener('msl-drawing-tools-changed', load)
    return () => window.removeEventListener('msl-drawing-tools-changed', load)
  }, [])
  useEffect(() => {
    const load = () => { void osGet<{ ok: boolean; chartTypes: { id: string; name: string }[] }>('/msl_chart_types').then((d) => { if (d.ok) setMslCharts(d.chartTypes.map((c) => ({ id: c.id as ChartType, label: `${c.name} (MSL)` }))) }).catch(() => {}) }
    load()
    window.addEventListener('msl-chart-types-changed', load)
    return () => window.removeEventListener('msl-chart-types-changed', load)
  }, [])
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000))
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000)
    return () => clearInterval(t)
  }, [])

  const account = props.account
  const kill = account?.killSwitch ?? false

  const toggleKill = async () => {
    try {
      const res = await osPost<{ ok: boolean; account: AccountState }>('/kill_switch', { on: !kill })
      if (res.ok) props.onAccountChanged(res.account)
    } catch (err) {
      props.onError((err as Error).message)
    }
  }

  const resetAccount = async () => {
    try {
      const res = await osPost<{ ok: boolean; account: AccountState }>('/reset')
      if (res.ok) props.onAccountChanged(res.account)
    } catch (err) {
      props.onError((err as Error).message)
    }
  }

  return (
    <div className="flex flex-col border-b border-[#1c2739] bg-[#080d16]">
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
      {/* brand */}
      <div className="flex items-center gap-2">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-cyan-500/50 bg-cyan-500/10 font-mono text-[11px] font-bold text-cyan-300">
          iQ
        </div>
        <div className="shrink-0 leading-none">
          <div className="text-[13px] font-bold tracking-[0.22em] text-[#e2e8f0]">
            IQAIR<span className="text-cyan-400">{"//"}</span>OS
          </div>
          <div className="mt-0.5 text-[8px] uppercase tracking-[0.3em] text-[#4b5a72]">trading operating system</div>
        </div>
      </div>

      {/* selectors */}
      <div className="flex items-center gap-1.5">
        <select
          value={props.asset}
          onChange={(e) => props.onSelectAsset(e.target.value)}
          className="h-8 max-w-56 rounded border border-[#1c2739] bg-[#0d1420] px-2 font-mono text-[12px] font-semibold text-cyan-300 outline-none"
        >
          {(['forex', 'otc', 'crypto', 'commodity', 'stock', 'index'] as const).map((grp) => {
            const items = props.assets.filter((a) => (grp === 'otc' ? a.otc : !a.otc && a.category === grp))
            if (!items.length) return null
            return (
              <optgroup key={grp} label={grp.toUpperCase()} className="bg-[#0d1420]">
                {items.map((a) => (
                  <option key={a.ticker} value={a.ticker}>
                    {a.ticker}
                  </option>
                ))}
              </optgroup>
            )
          })}
        </select>
        <div className="flex max-w-[360px] overflow-x-auto rounded border border-[#1c2739] scrollbar-none">
          {TIMEFRAMES.map((t) => (
            <button
              key={t}
              onClick={() => props.onSelectTf(t)}
              className={`shrink-0 px-2 py-1 font-mono text-[10px] transition-colors ${
                props.tf === t ? 'bg-cyan-500/15 text-cyan-300' : 'bg-[#0d1420] text-[#4b5a72] hover:text-[#aab6cc]'
              }`}
            >
              {t}
            </button>
          ))}
        </div>

        {/* chart type + indicator registry (moved off the chart canvas) -
            searchable combobox, not a plain <select>: CHART_TYPES has grown
            past 30 entries, long enough that filter-as-you-type (same
            widget AssetPicker.tsx already uses for the pair dropdown)
            beats scrolling an alphabetical-by-insertion list. */}
        <ChartTypePicker types={[...CHART_TYPES, ...mslCharts]} value={props.chartType} onChange={props.onChartTypeChange} />
        <button
          onClick={props.onOpenPicker}
          title="Browse the full indicator registry"
          className="h-8 rounded bg-violet-500/15 px-2.5 text-[10px] font-bold uppercase tracking-wider text-violet-300 ring-1 ring-violet-500/40 transition-colors hover:bg-violet-500/25"
        >
          + Indicator ({props.registrySize})
        </button>
        <button
          onClick={props.onOpenDrawingPicker}
          title="Browse the drawing tool library (fib, pitchfork, regression, positions ... all written in MSL - build your own in the Drawing Studio)"
          className="h-8 rounded bg-violet-500/15 px-2.5 text-[10px] font-bold uppercase tracking-wider text-violet-300 ring-1 ring-violet-500/40 transition-colors hover:bg-violet-500/25"
        >
          + Drawing ({drawCount})
        </button>
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1">
        {/* account */}
        {account && (
          <>
            <AccountSwitch account={account} onAccountChanged={props.onAccountChanged} onSourceChanged={props.onSourceChanged} onError={props.onError} />
            <Metric
              label={account.source === 'iq' ? `Balance · IQ ${account.balanceMode}` : 'Balance · Paper'}
              value={fmtMoney(account.source === 'iq' ? account.liveBalance ?? account.balance : account.balance)}
              cls={account.source === 'iq' ? 'text-emerald-300' : 'text-[#e2e8f0]'}
            />
            <Metric
              label={account.source === 'iq' ? 'IQ Day P/L' : 'Day P/L'}
              value={fmtMoney(account.dayPnl)}
              cls={account.dayPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}
            />
            <Metric
              label="Total P/L"
              value={`${fmtMoney(account.totalPnl)} (${fmtPct((account.totalPnl / account.startBalance) * 100)})`}
              cls={account.totalPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}
            />
            <Metric label="Open" value={String(account.openPositions)} cls="text-[#aab6cc]" />
          </>
        )}

        {/* operating mode: HUMAN <-> NO-HUMAN-IN-THE-LOOP */}
        <ModeToggle mode={props.mode} onModeChanged={props.onModeChanged} onError={props.onError} />

        {/* kill switch */}
        <Button
          onClick={() => void toggleKill()}
          className={`h-8 px-3 text-[10px] font-bold uppercase tracking-wider text-white ${
            kill ? 'animate-pulse bg-rose-600 hover:bg-rose-500' : 'bg-[#1c2739] text-rose-300 hover:bg-rose-900/50'
          }`}
        >
          {kill ? '■ KILL ENGAGED' : '◉ KILL SWITCH'}
        </Button>

        {/* settings */}
        <SettingsDialog {...props} onReset={resetAccount} />

        <span className="font-mono text-[11px] text-[#4b5a72]">{now > 0 ? fmtClock(now) : '--:--:-- UTC'}</span>
      </div>
    </header>
    {(props.candleDetail || props.haDetail || props.pocDetail) && (
      <div className="flex items-center gap-4 border-t border-[#131c2b] px-3 py-1">
        {props.pocDetail && <DetailLine d={props.pocDetail} grow={false} />}
        {props.candleDetail && <DetailLine d={props.candleDetail} />}
        {props.haDetail && <DetailLine d={props.haDetail} />}
      </div>
    )}
    {(props.ouDetail || props.adxDetail || props.deltaDetail) && (
      <div className="flex items-center gap-4 border-t border-[#131c2b] px-3 py-1">
        {props.ouDetail && <DetailLine d={props.ouDetail} grow={false} />}
        {props.adxDetail && <DetailLine d={props.adxDetail} />}
        {props.deltaDetail && <DetailLine d={props.deltaDetail} grow={false} />}
      </div>
    )}
    {(props.smcDetail || props.smcNowDetail) && (
      <div className="flex items-center gap-4 border-t border-[#131c2b] px-3 py-1">
        {props.smcDetail && <DetailLine d={props.smcDetail} grow={false} />}
        {props.smcNowDetail && <DetailLine d={props.smcNowDetail} />}
      </div>
    )}
    </div>
  )
}

function Metric({ label, value, cls }: { label: string; value: string; cls: string }) {
  return (
    <div className="leading-none">
      <div className="text-[8px] uppercase tracking-[0.18em] text-[#4b5a72]">{label}</div>
      <div className={`mt-0.5 font-mono text-[12px] font-bold ${cls}`}>{value}</div>
    </div>
  )
}

/**
 * Account source switch: PAPER ledger vs the live IQ account (PRACTICE / REAL).
 * The kernel routes every order by this switch - on IQ everything is real.
 * REAL needs a second confirming click (real money).
 */
function AccountSwitch({
  account,
  onAccountChanged,
  onSourceChanged,
  onError,
}: {
  account: AccountState
  onAccountChanged: (a: AccountState) => void
  onSourceChanged: (fresh: AccountState, kernelActiveAsset?: string) => void
  onError: (m: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [realArm, setRealArm] = useState(false)
  const active: 'paper' | 'practice' | 'real' =
    account.source === 'iq' ? (account.balanceMode === 'REAL' ? 'real' : 'practice') : 'paper'

  const switchTo = async (source: 'paper' | 'iq', balanceMode = 'PRACTICE') => {
    setBusy(true)
    try {
      const res = await osPost<{ ok: boolean; account?: AccountState; source?: string; activeAsset?: string; error?: string }>('/account/source', { source, balanceMode })
      if (res.ok && res.account) {
        onAccountChanged(res.account)
        // kernel may have moved the chart asset (current one not tradeable on IQ)
        onSourceChanged(res.account, res.activeAsset)
      } else {
        onError(res.error ?? 'switch failed')
      }
    } catch (err) {
      onError((err as Error).message)
    } finally {
      setBusy(false)
      setRealArm(false)
    }
  }

  const seg = (id: 'paper' | 'practice' | 'real', label: string, onClick: () => void, activeCls: string) => (
    <button
      disabled={busy}
      onClick={onClick}
      title={busy ? 'Switching account source - the IQ session sync can take a few seconds' : undefined}
      className={`shrink-0 px-2 py-1 font-mono text-[10px] font-bold uppercase tracking-wider transition-colors ${
        active === id ? activeCls : 'bg-[#0d1420] text-[#4b5a72] hover:text-[#aab6cc]'
      } ${busy ? 'opacity-60' : ''}`}
    >
      {/* in-flight marker: the practice/real switch syncs the IQ session and
          can take a while - the operator must see the click registered */}
      {busy ? (active === id ? 'Sync' : '·') : label}
    </button>
  )

  return (
    <div className="flex overflow-hidden rounded border border-[#1c2739]" title="Account source: paper simulation vs live IQ Option account">
      {seg('paper', 'Paper', () => void switchTo('paper'), 'bg-cyan-500/15 text-cyan-300')}
      {seg('practice', 'IQ·Prac', () => void switchTo('iq', 'PRACTICE'), 'bg-emerald-500/15 text-emerald-300')}
      {seg(
        'real',
        realArm ? 'Sure?' : 'IQ·Real',
        () => {
          if (!realArm) {
            setRealArm(true)
            setTimeout(() => setRealArm(false), 4000)
            return
          }
          void switchTo('iq', 'REAL')
        },
        'bg-rose-500/20 text-rose-300'
      )}
    </div>
  )
}

/** Global OS operating mode: HUMAN-IN-THE-LOOP vs NO-HUMAN-IN-THE-LOOP. */
function ModeToggle({ mode, onModeChanged, onError }: { mode: OsMode; onModeChanged: (m: OsMode) => void; onError: (m: string) => void }) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const setMode = async (next: OsMode) => {
    setBusy(true)
    try {
      const res = await osPost<{ ok: boolean; mode: OsMode; changed: boolean }>('/mode_set', {
        mode: next,
        reason: next === 'auto' ? 'operator enabled no-human mode from the menu bar' : 'operator restored human mode from the menu bar',
      })
      if (res.ok) onModeChanged(res.mode)
      else onError('Mode change rejected by the kernel')
    } catch (err) {
      onError((err as Error).message)
    } finally {
      setBusy(false)
      setConfirmOpen(false)
    }
  }

  const auto = mode === 'auto'

  return (
    <>
      <div className="leading-none">
        <div className="mb-1 text-center text-[8px] uppercase tracking-[0.18em] text-[#4b5a72]">mode</div>
        <div
          className={`flex h-8 overflow-hidden rounded border font-mono text-[9px] font-bold uppercase tracking-wider ${
            auto ? 'border-amber-500/60' : 'border-cyan-500/40'
          }`}
          title={
            auto
              ? 'NO-HUMAN-IN-THE-LOOP: the OS trades autonomously (bots + auto-trader). Sentinel still governs every order.'
              : 'HUMAN-IN-THE-LOOP: every trade needs you. Bot orders are suspended (configs preserved).'
          }
        >
          <button
            onClick={() => auto && !busy && void setMode('human')}
            disabled={busy}
            className={`px-2.5 transition-colors ${
              !auto ? 'bg-cyan-500/20 text-cyan-200' : 'bg-[#0d1420] text-[#4b5a72] hover:text-[#aab6cc]'
            }`}
          >
            Human
          </button>
          <button
            onClick={() => !auto && !busy && setConfirmOpen(true)}
            disabled={busy}
            className={`px-2.5 transition-colors ${
              auto ? 'animate-pulse bg-amber-500/25 text-amber-200' : 'bg-[#0d1420] text-[#4b5a72] hover:text-amber-300'
            }`}
          >
            No-Human
          </button>
        </div>
      </div>

      {/* entering no-human mode is a deliberate operator action - confirm it */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="max-w-md border-amber-500/40 bg-[#0b111c] text-[#dbe4f0]">
          <DialogHeader>
            <DialogTitle className="text-[14px] tracking-wider text-amber-300">Enter NO-HUMAN-IN-THE-LOOP mode?</DialogTitle>
            <DialogDescription className="text-[11px] leading-relaxed text-[#7c8aa5]">
              The OS will trade autonomously - you confirm nothing:
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-1.5 text-[11px] leading-relaxed text-[#aab6cc]">
            <li>· Armed autopilot bots resume immediately (mode gate lifts).</li>
            <li>· The built-in AUTO-TRADER takes the strongest screener signals on its own (binary, 1-bar expiry, fixed stake).</li>
            <li>· Sentinel breakers, watchdog health holds and risk limits still govern EVERY order - autonomy, not exemption.</li>
            <li>· PANIC or toggling back to HUMAN instantly suspends autonomy. Bot configs are preserved either way.</li>
          </ul>
          <div className="mt-1 flex justify-end gap-2">
            <Button variant="outline" className="h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5]" onClick={() => setConfirmOpen(false)}>
              Stay in HUMAN mode
            </Button>
            <Button
              disabled={busy}
              onClick={() => void setMode('auto')}
              className="h-8 bg-amber-500 px-3 text-[11px] font-bold text-black hover:bg-amber-400"
            >
              {busy ? 'Switching…' : 'Enter NO-HUMAN mode'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

function SettingsDialog(props: Props & { onReset: () => void }) {
  const [risk, setRisk] = useState<RiskConfig>({
    maxStake: props.risk?.maxStake ?? 100,
    dailyLossLimit: props.risk?.dailyLossLimit ?? 250,
    maxOpenPositions: props.risk?.maxOpenPositions ?? 8,
    lossStreakCooldown: props.risk?.lossStreakCooldown ?? 4,
    cooldownSeconds: props.risk?.cooldownSeconds ?? 120,
  })
  // Default to the sidecar's Docker service address (see docker-compose.yml)
  // rather than localhost - the browser talks to iqos-web, which reaches the
  // sidecar over the shared iqos-internal network by service name, not via
  // the operator's own machine. Still editable for anyone running the
  // sidecar bare-metal / on a different host.
  const [url, setUrl] = useState('http://iqos-sidecar:47313')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [real, setReal] = useState(false)
  const [liveMsg, setLiveMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [clearArmed, setClearArmed] = useState(false)
  const [clearBusy, setClearBusy] = useState(false)
  const [clearMsg, setClearMsg] = useState('')
  const [defaultCt, setDefaultCt] = useState('renko')
  const [defaultSaved, setDefaultSaved] = useState(false)
  const [rememberOv, setRememberOv] = useState(true)
  useEffect(() => { try { setRememberOv(localStorage.getItem('iqos.rememberOverlays') !== '0') } catch { /* default on */ } }, [])
  const saveRememberOv = (v: boolean) => { setRememberOv(v); try { localStorage.setItem('iqos.rememberOverlays', v ? '1' : '0') } catch { /* private mode */ } }
  const [mslCharts, setMslCharts] = useState<{ id: ChartType; label: string }[]>([])
  useEffect(() => {
    try { const v = localStorage.getItem('iqos.defaultChartType'); if (v) setDefaultCt(v) } catch { /* private mode */ }
    void osGet<{ ok: boolean; chartTypes: { id: string; name: string }[] }>('/msl_chart_types').then((d) => { if (d.ok) setMslCharts(d.chartTypes.map((c) => ({ id: c.id as ChartType, label: `${c.name} (MSL)` }))) }).catch(() => {})
  }, [])
  const saveDefaultCt = (id: string) => {
    setDefaultCt(id); setDefaultSaved(true)
    try { localStorage.setItem('iqos.defaultChartType', id) } catch { /* private mode - not saved */ }
  }

  const saveRisk = async () => {
    const res = await osPost<{ ok: boolean; risk: RiskConfig }>('/risk', risk)
    if (res.ok) props.onRiskChanged(res.risk)
  }

  const clearAllData = async () => {
    if (!clearArmed) {
      setClearArmed(true)
      return
    }
    setClearBusy(true)
    setClearMsg('')
    try {
      const res = await osPost<{ ok: boolean; account: AccountState }>('/reset_all')
      if (res.ok) {
        props.onAccountChanged(res.account)
        setClearMsg('Cleared - trade journal, P/L baselines, bot + auto-trader + Meta Trader + Omni Trader stats all back to zero. Connect your new account below.')
      }
    } catch (err) {
      setClearMsg(`Failed: ${(err as Error).message}`)
    } finally {
      setClearBusy(false)
      setClearArmed(false)
    }
  }

  const connectLive = async () => {
    setBusy(true)
    setLiveMsg('')
    try {
      const res = await osPost<{ ok: boolean; error?: string }>('/live/connect', {
        url,
        email,
        password,
        balanceMode: real ? 'REAL' : 'PRACTICE',
      })
      setLiveMsg(res.ok ? 'Connected - LIVE mode active, iqair sidecar streaming.' : `Failed: ${res.error}`)
    } catch (err) {
      setLiveMsg(`Failed: ${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" className="h-8 border-[#1c2739] bg-[#0d1420] px-3 text-[10px] font-bold uppercase tracking-wider text-[#7c8aa5] hover:text-cyan-300">
          ⚙ Settings
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col border-[#1c2739] bg-[#0b111c] text-[#dbe4f0]">
        <DialogHeader>
          <DialogTitle className="text-[14px] tracking-wider">OS Settings</DialogTitle>
          <DialogDescription className="text-[11px] text-[#7c8aa5]">
            Risk manager limits apply to every order - manual or copilot.
          </DialogDescription>
        </DialogHeader>

        {/* Split into tabs so the dialog's own height never outgrows the
           screen - a direct report ("the settings page is too long, i
           cant see it fully") since this grows every time a new section
           (fresh-start wipe, live broker) gets bolted on. Each tab's
           panel scrolls independently (max-h-[65vh] overflow-y-auto)
           rather than the whole dialog growing past the viewport. */}
        <Tabs defaultValue="risk" className="min-h-0 flex-1">
          <TabsList className="h-8 w-full justify-start gap-1 rounded-md border border-[#1c2739] bg-[#0d1420] p-1">
            {(
              [
                ['risk', 'Risk'],
                ['chart', 'Chart'],
                ['data', 'Data'],
                ['live', 'Live broker'],
              ] as const
            ).map(([value, label]) => (
              <TabsTrigger
                key={value}
                value={value}
                className="h-6 rounded px-3 text-[10px] font-bold uppercase tracking-wider text-[#7c8aa5] data-[state=active]:bg-cyan-600 data-[state=active]:text-white data-[state=active]:shadow-none"
              >
                {label}
              </TabsTrigger>
            ))}
          </TabsList>

          <TabsContent value="risk" className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
          <section>
            <h4 className="mb-2 text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-400">Risk Manager</h4>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ['maxStake', 'Max stake $'],
                  ['dailyLossLimit', 'Daily loss limit $'],
                  ['maxOpenPositions', 'Max open positions'],
                  ['lossStreakCooldown', 'Loss streak cooldown (n)'],
                  ['cooldownSeconds', 'Cooldown seconds'],
                ] as [keyof RiskConfig, string][]
              ).map(([key, label]) => (
                <label key={key} className="block">
                  <span className="mb-1 block text-[9px] uppercase tracking-wider text-[#4b5a72]">{label}</span>
                  <Input
                    value={String(risk[key])}
                    onChange={(e) => setRisk((r) => ({ ...r, [key]: Number(e.target.value.replace(/[^0-9.]/g, '')) || 0 }))}
                    className="h-8 border-[#1c2739] bg-[#101828] font-mono text-[12px]"
                  />
                </label>
              ))}
            </div>
            <div className="mt-2 flex gap-2">
              <Button onClick={() => void saveRisk()} className="h-8 bg-cyan-600 px-3 text-[11px] text-white hover:bg-cyan-500">
                Save risk config
              </Button>
              <Button onClick={props.onReset} variant="outline" className="h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5] hover:text-rose-400">
                Reset paper account ($10,000)
              </Button>
            </div>
          </section>
          </TabsContent>

          <TabsContent value="chart" className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
            <section>
              <h4 className="mb-2 text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-400">Default chart type</h4>
              <p className="mb-2 text-[10px] leading-4 text-[#7c8aa5]">The chart type the OS opens with (this browser). Your own MSL chart types from the Chart Studio are listed too. Currently showing: <span className="text-cyan-300">{props.chartType}</span></p>
              <div className="flex flex-wrap items-center gap-2">
                <select value={defaultCt} onChange={(e) => saveDefaultCt(e.target.value)} className="h-8 rounded border border-[#2a3750] bg-[#05080f] px-2 text-[11px] text-[#dbe4f0] outline-none focus:border-cyan-500/60">
                  {[...CHART_TYPES, ...mslCharts].map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select>
                <Button size="sm" variant="outline" onClick={() => saveDefaultCt(props.chartType)} className="h-8 border-[#2a3750] text-[10px] uppercase">Use current chart</Button>
                <Button size="sm" variant="outline" onClick={() => props.onChartTypeChange(defaultCt as ChartType)} className="h-8 border-[#2a3750] text-[10px] uppercase">Apply now</Button>
                <Button size="sm" variant="outline" onClick={() => saveDefaultCt('renko')} className="h-8 border-[#2a3750] text-[10px] uppercase">Reset (renko)</Button>
              </div>
              {defaultCt !== 'renko' || defaultSaved ? <p className="mt-1.5 text-[10px] text-emerald-400">{defaultSaved ? 'Saved - the OS will open on this chart type.' : ''}</p> : null}
            </section>
            <section>
              <h4 className="mb-2 text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-400">Indicators</h4>
              <label className="flex items-center gap-2 text-[11px] text-[#dbe4f0]"><input type="checkbox" checked={rememberOv} onChange={(e) => saveRememberOv(e.target.checked)} />Remember chart overlays after a reload (sub-pane indicators are always remembered)</label>
            </section>
          </TabsContent>

          <TabsContent value="data" className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
          <section>
            <h4 className="mb-1 text-[10px] font-bold uppercase tracking-[0.18em] text-rose-400">Fresh start - clear all data</h4>
            <p className="mb-2 text-[10px] leading-relaxed text-[#4b5a72]">
              Wipes the trade journal, IQ Day P/L + Total P/L baselines, and resets the bot fleet + auto-trader + Meta Trader +
              Omni Trader stats (wins/losses, streaks, compounding pots, cooldowns) to zero - for starting fresh with a new
              broker account. Bot configs, saved strategies and risk/auto-trader settings are untouched.
            </p>
            <div className="flex items-center gap-2">
              <Button
                onClick={() => void clearAllData()}
                disabled={clearBusy}
                variant="outline"
                className={
                  clearArmed
                    ? 'h-8 border-rose-500 bg-rose-500/10 px-3 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20'
                    : 'h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5] hover:text-rose-400'
                }
              >
                {clearBusy ? 'Clearing…' : clearArmed ? 'Click again to confirm - this cannot be undone' : 'Clear all data & start fresh'}
              </Button>
              {clearArmed && !clearBusy && (
                <Button onClick={() => setClearArmed(false)} variant="outline" className="h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5]">
                  Cancel
                </Button>
              )}
            </div>
            {clearMsg && <p className="mt-2 text-[10px] leading-relaxed text-[#7c8aa5]">{clearMsg}</p>}
          </section>
          </TabsContent>

          <TabsContent value="live" className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
          <section>
            <h4 className="mb-1 text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-400">LIVE broker - iqair sidecar</h4>
            <p className="mb-2 text-[10px] leading-relaxed text-[#4b5a72]">
              Run your iqair library bridge locally: <code className="text-cyan-500">python live/iqair_sidecar.py</code> (repo file), then
              connect. Sim engine stays active for everything else.
            </p>
            <div className="grid grid-cols-1 gap-2">
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="sidecar url" className="h-8 border-[#1c2739] bg-[#101828] font-mono text-[11px]" />
              <Input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="IQ Option email" type="email" className="h-8 border-[#1c2739] bg-[#101828] text-[12px]" />
              <Input value={password} onChange={(e) => setPassword(e.target.value)} placeholder="IQ Option password" type="password" className="h-8 border-[#1c2739] bg-[#101828] text-[12px]" />
              <div className="flex items-center gap-2 text-[11px] text-[#7c8aa5]">
                <Switch checked={real} onCheckedChange={setReal} />
                Use REAL balance <span className="text-rose-400">(not recommended)</span>
              </div>
              <Button onClick={() => void connectLive()} disabled={busy} className="h-8 bg-emerald-600 px-3 text-[11px] font-semibold text-white hover:bg-emerald-500">
                {busy ? 'Connecting…' : 'Connect LIVE via iqair'}
              </Button>
              {liveMsg && <p className="text-[10px] leading-relaxed text-[#7c8aa5]">{liveMsg}</p>}
            </div>
          </section>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
