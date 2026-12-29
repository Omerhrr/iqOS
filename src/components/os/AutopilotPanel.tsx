'use client'

// IQAIR//OS - Autopilot: fleet manager for autonomous strategy bots.
// Bots evaluate a registered strategy on every closed candle of their
// watchlist and execute through the broker; the global risk manager
// (kill switch, daily loss, max stake) always outranks them.

import { useEffect, useMemo, useRef, useState } from 'react'
import StrategyInputs from './StrategyInputs'
import JournalTab from './JournalTab'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { AssetRow, AutoTraderConfig, BotConfig, BotRow, MetaStakePlan, MetaStrategySpec, MetaTraderConfig, MetaTraderSource, MetaTraderStatus, OmniTraderConfig, OmniTraderStatus, OsModeStatus, OtcConfig, OtcPolicy, StrategyInfo, SweepDiag, Timeframe, TradeKind, ValidationRow } from '@/lib/os/client'
import { BLITZ_EXPIRY_SECONDS, fmtBlitz, KIND_LABEL, META_TRADER_SOURCE_LABELS, TIMEFRAMES, fmtMoney, fmtTime, getMetaInputs, getMetaStrategies, getOtcConfig, osGet, osPost, setMetaInputs, setOtcConfig } from '@/lib/os/client'

const GATE_MAX_AGE_SEC = 14 * 24 * 60 * 60

// Seconds per candle, by timeframe - used only to convert "expiry in
// minutes" into the bar count binary/turbo bots actually store (expiryBars).
// Mirrors the kernel's own TIMEFRAME_SECONDS table.
const TF_SECONDS: Record<Timeframe, number> = {
  '5s': 5,
  '15s': 15,
  '30s': 30,
  '1m': 60,
  '2m': 120,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
}

/** Same check the kernel's autopilot.researchGate() runs before arming - re-run
 * here client-side (against the same /validation table) purely to SHOW the
 * user why a bot might be blocked, before they even try to start it. */
function gateStatus(bot: BotConfig, validations: Map<string, ValidationRow>): { ready: boolean; missing: string[] } {
  const missing: string[] = []
  // universe-sweep bots have no fixed watchlist - the kernel's gate for them
  // is "one recent robust walk-forward of this strategy on ANY pair at this
  // tf", so mirror that: ready when any validation for (tf, strategy) passes
  if (bot.universeSweep) {
    for (const [key, v] of validations) {
      const [, tf, strategyId] = key.split('|')
      if (tf !== bot.tf || strategyId !== bot.strategyId || v.verdict !== 'robust') continue
      if (Math.floor(Date.now() / 1000) - v.ts <= GATE_MAX_AGE_SEC) return { ready: true, missing: [] }
    }
    return { ready: false, missing: [`any pair @ ${bot.tf} (${bot.strategyId})`] }
  }
  for (const asset of bot.watchlist) {
    const v = validations.get(`${asset}|${bot.tf}|${bot.strategyId}`)
    const stale = v ? Math.floor(Date.now() / 1000) - v.ts > GATE_MAX_AGE_SEC : false
    if (!v || v.verdict !== 'robust' || stale) missing.push(asset)
  }
  return { ready: missing.length === 0, missing }
}

interface AutopilotPanelProps {
  bots: BotRow[]
  assets: AssetRow[]
  strategies: StrategyInfo[]
  modeStatus: OsModeStatus | null
  metaTraderStatus: MetaTraderStatus | null
  omniTraderStatus: OmniTraderStatus | null
  refreshMode: () => void
  refreshMetaTrader: () => void
  refreshOmniTrader: () => void
  onChanged: () => void
  onError: (m: string) => void
}

const emptyDraft = (): BotConfig => ({
  id: '',
  name: '',
  enabled: false,
  watchlist: [],
  strategyId: 'confluence-core',
  tf: '1m',
  kind: 'binary',
  stake: 10,
  expiryBars: 1,
  minScore: 55,
  direction: 'both',
  regime: 'all',
  maxOpen: 3,
  cooldownSec: 60,
  dailyProfitTarget: 0,
  dailyLossLimit: 0,
})

export default function AutopilotPanel({ bots, assets, strategies, modeStatus, metaTraderStatus, omniTraderStatus, refreshMode, refreshMetaTrader, refreshOmniTrader, onChanged, onError }: AutopilotPanelProps) {
  const mode = modeStatus?.mode ?? 'human'
  const [editorOpen, setEditorOpen] = useState(false)
  type EngineTab = 'bots' | 'auto' | 'meta' | 'omni'
  const [tab, setTab] = useState<EngineTab>('bots')
  // per engine tab: the live view (strip + inputs) or that engine's own trade history / journal
  const [view, setView] = useState<Record<string, 'live' | 'history'>>({})
  const [specNames, setSpecNames] = useState<Record<string, string>>({})
  const [atOpen, setAtOpen] = useState(false)
  const [mtOpen, setMtOpen] = useState(false)
  const [otOpen, setOtOpen] = useState(false)
  const [draft, setDraft] = useState<BotConfig>(emptyDraft())
  // set while the editor holds a DUPLICATE: the bot it was copied from, so its edited strategy inputs follow the copy on save
  const [dupFrom, setDupFrom] = useState<{ id: string; strategyId: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState('')
  const [validations, setValidations] = useState<Map<string, ValidationRow>>(new Map())
  // Set only when the last save was rejected specifically by the research
  // gate ("research-gate: ..." from bot_save) - shows a "Force save anyway"
  // button in the editor instead of making the user go ask the copilot to
  // pass force:true on their behalf for a setting they edited by hand here.
  const [gateError, setGateError] = useState('')
  // Global research-gate switch (covers BOTH the built-in walk-forward gate
  // and the AI-Lab holdout gate) - null while unknown on first load.
  const [gateEnabled, setGateEnabled] = useState<boolean | null>(null)
  const [gateBusy, setGateBusy] = useState(false)

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const res = await osGet<{ ok: boolean; validations: ValidationRow[] }>('/validation')
        if (alive && res.ok) {
          setValidations(new Map(res.validations.map((v) => [`${v.asset}|${v.tf}|${v.strategyId}`, v])))
        }
      } catch {
        // research-gate status is informational only - a failed fetch just leaves the last known map
      }
    }
    void load()
    const t = setInterval(() => void load(), 20000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])

  useEffect(() => {
    let alive = true
    osGet<{ ok: boolean; enabled: boolean }>('/research_gate')
      .then((res) => {
        if (alive && res.ok) setGateEnabled(res.enabled)
      })
      .catch(() => {
        // leave it null (unknown) rather than guessing
      })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (tab === 'bots') return
    let alive = true
    getMetaStrategies()
      .then((r) => {
        if (alive) setSpecNames(Object.fromEntries(r.strategies.map((x) => [x.id, x.name])))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [tab])

  const autoMetaIds = useMemo(() => {
    const c = modeStatus?.autotrader.config
    if (!c) return [] as string[]
    const ids = [...(c.signalSource === 'meta-strategy' && c.metaStrategyId ? [c.metaStrategyId] : []), ...(c.strategyIds ?? [])]
    return Array.from(new Set(ids.filter((i) => i.startsWith('meta:'))))
  }, [modeStatus])

  const toggleResearchGate = async () => {
    if (gateEnabled === null || gateBusy) return
    const next = !gateEnabled
    // disabling is the risky direction - make sure this is really what they want
    if (!next && !window.confirm('Disable the research gate for ALL bots (built-in and AI-Lab)? Bots will be able to arm with NO validation requirement until you turn this back on.')) {
      return
    }
    setGateBusy(true)
    try {
      const res = await osPost<{ ok: boolean; enabled: boolean }>('/research_gate_toggle', { enabled: next })
      if (res.ok) setGateEnabled(res.enabled)
    } catch (err) {
      onError((err as Error).message)
    } finally {
      setGateBusy(false)
    }
  }

  const fleet = useMemo(() => {
    const running = bots.filter((b) => b.bot.enabled).length
    const pnlToday = bots.reduce((s, b) => s + b.stats.pnlToday, 0)
    const trades = bots.reduce((s, b) => s + b.stats.trades, 0)
    const wins = bots.reduce((s, b) => s + b.stats.wins, 0)
    const open = bots.reduce((s, b) => s + b.stats.openCount, 0)
    return { running, pnlToday, trades, wins, winRate: trades ? wins / trades : 0, open }
  }, [bots])

  const visible = bots.filter((b) => {
    const q = filter.trim().toLowerCase()
    if (!q) return true
    return (
      b.bot.name.toLowerCase().includes(q) ||
      b.bot.strategyId.includes(q) ||
      b.bot.watchlist.some((w) => w.toLowerCase().includes(q))
    )
  })

  const openNew = () => {
    setDupFrom(null)
    setDraft(emptyDraft())
    setGateError('')
    setEditorOpen(true)
  }

  const openEdit = (row: BotRow) => {
    setDupFrom(null)
    setDraft({ ...row.bot })
    setGateError('')
    setEditorOpen(true)
  }

  /** Duplicate: opens the editor on a copy of the bot (new id, a free "<name> copy" name, NOT armed, compounding roll reset) so it can be tweaked and saved - nothing is created until Save. */
  const openDuplicate = (row: BotRow) => {
    const copy = JSON.parse(JSON.stringify(row.bot)) as BotConfig
    const taken = new Set(bots.map((b) => b.bot.name.toLowerCase()))
    const base = `${row.bot.name.replace(/ copy( \d+)?$/i, '')} copy`.slice(0, 26)
    let name = base
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`
    setDupFrom({ id: row.bot.id, strategyId: row.bot.strategyId })
    setDraft({ ...copy, id: '', name, enabled: false, planState: undefined })
    setGateError('')
    setEditorOpen(true)
  }

  const save = async (force = false) => {
    setBusy(true)
    if (!force) setGateError('')
    try {
      const res = await osPost<{ ok: boolean; error?: string; bot?: { id: string } }>('/bot_save', { ...draft, force })
      if (res.ok) {
        // a duplicate carries over the strategy inputs edited on the original bot (they are stored per bot, not in the config)
        if (dupFrom && res.bot?.id && dupFrom.strategyId === draft.strategyId && draft.strategyId.startsWith('meta:')) {
          try {
            const src = await getMetaInputs(`bot:${dupFrom.id}`, dupFrom.strategyId)
            if (src.ok && Object.keys(src.edited ?? {}).length) await setMetaInputs(`bot:${res.bot.id}`, draft.strategyId, src.edited)
          } catch { /* the copy still runs with the script defaults */ }
        }
        setDupFrom(null)
        setEditorOpen(false)
        setGateError('')
        onChanged()
      } else {
        const err = res.error ?? 'bot rejected'
        if (!force && err.startsWith('research-gate:')) setGateError(err)
        else onError(err)
      }
    } catch (err) {
      onError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (row: BotRow) => {
    try {
      const res = await osPost<{ ok: boolean; error?: string }>('/bot_toggle', { id: row.bot.id, enabled: !row.bot.enabled })
      if (res.ok) onChanged()
      else {
        const err = res.error ?? 'bot rejected'
        // same research-gate rejection the editor's Save hits - this quick
        // list-row toggle has no dialog to show a force button in, so point
        // the user to the one place that has it rather than silently
        // refusing with no way forward.
        onError(err.startsWith('research-gate:') ? `${err} - open the bot's settings and use "Force save anyway" to arm it unvalidated.` : err)
      }
    } catch (err) {
      onError((err as Error).message)
    }
  }

  const remove = async (row: BotRow) => {
    try {
      // Task 58 (P2): 200-ok:false rejections surfaced instead of swallowed
      const res = await osPost<{ ok: boolean; error?: string }>('/bot_delete', { id: row.bot.id })
      if (!res.ok) onError(res.error ?? 'bot delete rejected')
      onChanged()
    } catch (err) {
      onError((err as Error).message)
    }
  }

  const restart = async (row: BotRow) => {
    try {
      const res = await osPost<{ ok: boolean; error?: string }>('/bot_restart', { id: row.bot.id })
      if (!res.ok) onError(res.error ?? 'bot restart rejected')
      onChanged()
    } catch (err) {
      onError((err as Error).message)
    }
  }

  const draftStrategy = strategies.find((s) => s.id === draft.strategyId)
  const patch = (p: Partial<BotConfig>) => setDraft((d) => ({ ...d, ...p }))
  /** Merge-compound-plan helper: keeps every plan field, overrides `over`. */
  const plan = (over: Partial<NonNullable<BotConfig['stakePlan']>>): BotConfig['stakePlan'] =>
    draft.stakePlan?.kind === 'compound'
      ? { ...draft.stakePlan, ...over }
      : { kind: 'compound', base: 1, rollPct: 100, payoutCap: 70, stopOnLoss: true, ...over }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 rounded-lg border border-[#1c2739] bg-[#0b111c] p-2.5">
      {/* mode gate banner - HUMAN mode suspends bot autonomy */}
      {mode === 'human' && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded border border-cyan-500/30 bg-cyan-500/5 px-2.5 py-1.5">
          <p className="text-[10px] leading-snug text-[#7c8aa5]">
            <span className="font-bold uppercase tracking-wider text-cyan-300">Human-in-the-loop:</span> bot orders are
            suspended by the mode gate. Switch the OS to <span className="text-amber-300">NO-HUMAN</span> mode (menu bar) to
            run autonomy.
          </p>
        </div>
      )}
      {/* auto-trader strip - the OS acting as its own trader in NO-HUMAN mode */}
      {tab === 'auto' && (view.auto ?? 'live') === 'live' && modeStatus && (
       <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
        <AutoTraderStrip
          at={modeStatus.autotrader}
          mode={mode}
          onConfigure={() => setAtOpen(true)}
          onToggle={async (next) => {
            try {
              await osPost('/autotrader_config', { enabled: next })
              refreshMode()
            } catch (err) {
              onError((err as Error).message)
            }
          }}
          onRestart={async () => {
            try {
              await osPost('/autotrader_restart', {})
              refreshMode()
            } catch (err) {
              onError((err as Error).message)
            }
          }}
        />
        {autoMetaIds.length === 0 ? (
          <p className="text-[9px] text-[#3d4c66]">
            Strategy inputs appear here when the Auto Trader uses a saved script strategy (signal source &quot;meta-strategy&quot; or a meta: member of its strategy pool).
          </p>
        ) : (
          autoMetaIds.map((id) => (
            <StrategyInputs key={id} slot="auto" strategyId={id} title={`${specNames[id] ?? id} · inputs`} showEmpty />
          ))
        )}
       </div>
      )}

      {/* auto-trader config editor (remounts on open so the draft mirrors the kernel) */}
      <AutoTraderDialog
        key={String(atOpen)}
        open={atOpen}
        onOpenChange={setAtOpen}
        config={modeStatus?.autotrader.config ?? DEFAULT_AUTOTRADER_UI}
        pool={modeStatus?.autotrader.pool}
        assets={assets}
        strategies={strategies}
        onSave={async (cfg) => {
          await osPost<{ ok: boolean }>('/autotrader_config', cfg)
          refreshMode()
        }}
      />

      {/* meta trader strip - "like the auto-trader, but without its
          frictions" (plugins/metatrader.ts) - a separate, faster executor
          alongside the auto-trader above, gated by the same mode switch */}
      {tab === 'meta' && (view.meta ?? 'live') === 'live' && metaTraderStatus && (
       <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
        <MetaTraderStrip
          mt={metaTraderStatus}
          onConfigure={() => setMtOpen(true)}
          onToggle={async (next) => {
            try {
              await osPost('/meta_trader_config', { enabled: next })
              refreshMetaTrader()
            } catch (err) {
              onError((err as Error).message)
            }
          }}
          onRestart={async () => {
            try {
              await osPost('/meta_trader_restart', {})
              refreshMetaTrader()
            } catch (err) {
              onError((err as Error).message)
            }
          }}
        />
        {metaTraderStatus.config.metaStrategyId ? (
          <StrategyInputs
            slot="meta"
            strategyId={metaTraderStatus.config.metaStrategyId}
            title={`${specNames[metaTraderStatus.config.metaStrategyId] ?? metaTraderStatus.config.metaStrategyId} · inputs`}
            showEmpty
          />
        ) : (
          <p className="text-[9px] text-[#3d4c66]">Pick a script strategy in Configure to get its inputs here.</p>
        )}
       </div>
      )}

      {/* meta trader config editor (remounts on open so the draft mirrors the kernel) */}
      <MetaTraderDialog
        key={String(mtOpen)}
        open={mtOpen}
        onOpenChange={setMtOpen}
        config={metaTraderStatus?.config ?? DEFAULT_META_TRADER_UI}
        pool={metaTraderStatus?.pool}
        sources={metaTraderStatus?.sources ?? []}
        onSave={async (cfg) => {
          await osPost<{ ok: boolean }>('/meta_trader_config', cfg)
          refreshMetaTrader()
        }}
      />

      {/* omni trader strip - the 4th execution engine (plugins/omnitrader.ts):
          sub-bar/tick-reactive, trades exactly one saved SCRIPT meta-strategy
          spec on its own tight wall-clock poll loop instead of waiting for a
          candle close. Same mode gate as autopilot/meta trader above. */}
      {tab === 'omni' && (view.omni ?? 'live') === 'live' && omniTraderStatus && (
       <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
        <OmniTraderStrip
          mt={omniTraderStatus}
          onConfigure={() => setOtOpen(true)}
          onToggle={async (next) => {
            try {
              await osPost('/omni_trader_config', { enabled: next })
              refreshOmniTrader()
            } catch (err) {
              onError((err as Error).message)
            }
          }}
        />
        {omniTraderStatus.config.metaStrategyId ? (
          <StrategyInputs
            slot="omni"
            strategyId={omniTraderStatus.config.metaStrategyId}
            title={`${specNames[omniTraderStatus.config.metaStrategyId] ?? omniTraderStatus.config.metaStrategyId} · inputs`}
            showEmpty
          />
        ) : (
          <p className="text-[9px] text-[#3d4c66]">Pick a script strategy in Configure to get its inputs here.</p>
        )}
       </div>
      )}

      {/* omni trader config editor (remounts on open so the draft mirrors the kernel) */}
      <OmniTraderDialog
        key={String(otOpen)}
        open={otOpen}
        onOpenChange={setOtOpen}
        config={omniTraderStatus?.config ?? DEFAULT_OMNI_TRADER_UI}
        pool={omniTraderStatus?.pool}
        onSave={async (cfg) => {
          await osPost<{ ok: boolean }>('/omni_trader_config', cfg)
          refreshOmniTrader()
        }}
      />

      {/* one tab per execution engine */}
      <div className="flex shrink-0 gap-1 border-b border-[#1c2739] pb-1.5">
        {([
          ['bots', `Bots${fleet.running ? ` (${fleet.running})` : ''}`],
          ['auto', `Auto Trader${modeStatus?.autotrader.config.enabled ? ' ●' : ''}`],
          ['meta', `Meta Trader${metaTraderStatus?.config.enabled ? ' ●' : ''}`],
          ['omni', `Omni Trader${omniTraderStatus?.config.enabled ? ' ●' : ''}`],
        ] as [EngineTab, string][]).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`rounded px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider transition-colors ${
              tab === k ? 'bg-cyan-500/15 text-cyan-300' : 'text-[#7c8aa5] hover:bg-[#101828] hover:text-[#dbe4f0]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {(['live', 'history'] as const).map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => setView((m) => ({ ...m, [tab]: v }))}
            className={`rounded px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider ${
              (view[tab] ?? 'live') === v ? 'bg-[#1c2739] text-cyan-300' : 'text-[#4b5a72] hover:text-[#aab6cc]'
            }`}
          >
            {v === 'live' ? 'Overview' : 'History & journal'}
          </button>
        ))}
      </div>

      {(view[tab] ?? 'live') === 'history' && (
        <div className="min-h-0 flex-1">
          <JournalTab
            key={tab}
            fixedScope={tab === 'bots' ? 'bots' : tab}
            title={`${tab === 'bots' ? 'Bots' : tab === 'auto' ? 'Auto Trader' : tab === 'meta' ? 'Meta Trader' : 'Omni Trader'} journal`}
          />
        </div>
      )}

      {tab === 'bots' && (view[tab] ?? 'live') === 'live' && (
       <>
      {/* header */}
      <div className="flex shrink-0 items-center justify-between">
        <h3 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7c8aa5]">
          Autopilot
          <span
            className={`h-1.5 w-1.5 rounded-full ${fleet.running ? 'animate-pulse bg-emerald-400' : 'bg-[#2a3850]'}`}
          />
          <span className="font-mono text-[9px] normal-case tracking-normal text-[#4b5a72]">
            {fleet.running}/{bots.length} armed
          </span>
        </h3>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            disabled={gateEnabled === null || gateBusy}
            onClick={toggleResearchGate}
            title={
              gateEnabled === null
                ? 'loading research-gate status…'
                : gateEnabled
                  ? 'Research gate is ON - bots must clear a validated edge (built-in walk-forward or AI-Lab holdout) before arming. Click to disable globally.'
                  : 'Research gate is OFF - ANY bot can arm with no validation requirement. Every bot armed now is tagged forcedUnvalidated. Click to re-enable.'
            }
            className={`h-6 rounded px-2.5 text-[10px] font-bold uppercase tracking-wider ${
              gateEnabled === false
                ? 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                : 'bg-[#101828] text-[#7c8aa5] hover:bg-[#182334]'
            }`}
          >
            Research gate: {gateEnabled === null ? '…' : gateEnabled ? 'ON' : 'OFF'}
          </Button>
          <Button
            size="sm"
            onClick={openNew}
            className="h-6 rounded bg-cyan-500/15 px-2.5 text-[10px] font-bold uppercase tracking-wider text-cyan-300 hover:bg-cyan-500/25"
          >
            + New Bot
          </Button>
        </div>
      </div>

      {/* fleet summary */}
      <div className="grid shrink-0 grid-cols-4 gap-1.5 font-mono text-[10px]">
        <FleetStat label="bot P&L today" value={fmtMoney(fleet.pnlToday)} tone={fleet.pnlToday >= 0 ? 'up' : 'down'} />
        <FleetStat label="bot trades" value={String(fleet.trades)} tone="neutral" />
        <FleetStat label="win rate" value={`${Math.round(fleet.winRate * 100)}%`} tone={fleet.winRate >= 0.5 ? 'up' : 'neutral'} />
        <FleetStat label="open" value={String(fleet.open)} tone="neutral" />
      </div>

      <Input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="filter bots…"
        className="h-7 shrink-0 border-[#1c2739] bg-[#101828] text-[11px] text-[#e2e8f0] placeholder:text-[#3d4c66]"
      />

      {/* fleet list */}
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5">
        {!bots.length && (
          <div className="flex h-full flex-col items-center justify-center gap-2 py-8 text-center">
            <p className="font-mono text-[11px] text-[#4b5a72]">No bots yet.</p>
            <p className="max-w-[280px] text-[10px] leading-relaxed text-[#3d4c66]">
              Create a bot, give it a strategy, watchlist and limits — it will trade every qualifying signal
              automatically, under the OS risk manager.
            </p>
            <Button
              size="sm"
              onClick={openNew}
              className="mt-1 h-7 rounded border border-cyan-500/40 bg-transparent px-3 text-[10px] font-bold uppercase tracking-wider text-cyan-300 hover:bg-cyan-500/10"
            >
              Deploy first bot
            </Button>
          </div>
        )}
        {visible.map((row) => (
          <BotCard
            key={row.bot.id}
            row={row}
            gate={gateStatus(row.bot, validations)}
            onToggle={() => toggle(row)}
            onEdit={() => openEdit(row)}
            onDuplicate={() => openDuplicate(row)}
            onDelete={() => remove(row)}
            onRestart={() => restart(row)}
          />
        ))}
        {bots.length > 0 && !visible.length && (
          <p className="py-6 text-center font-mono text-[10px] text-[#4b5a72]">no bots match &quot;{filter}&quot;</p>
        )}
      </div>

       </>
      )}

      {/* editor */}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto border-[#1c2739] bg-[#0b111c] font-mono text-[#dbe4f0] sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="text-[13px] uppercase tracking-[0.18em] text-cyan-300">
              {draft.id ? `Edit ${draft.name}` : 'Deploy new bot'}
            </DialogTitle>
            <DialogDescription className="text-[10px] text-[#4b5a72]">
              The bot fires on candle close when its strategy signal passes every filter below. Global risk limits always apply.
            </DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Name</Label>
              <Input
                value={draft.name}
                onChange={(e) => patch({ name: e.target.value.slice(0, 32) })}
                placeholder="e.g. EUR scalp"
                className="h-8 border-[#1c2739] bg-[#101828] text-[12px] text-[#e2e8f0]"
              />
            </div>

            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Strategy</Label>
              <StrategySelect strategies={strategies} value={draft.strategyId} onChange={(id) => patch({ strategyId: id })} />
            </div>

            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Timeframe</Label>
              <select
                value={draft.tf}
                onChange={(e) => patch({ tf: e.target.value as Timeframe })}
                className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 text-[11px] text-[#e2e8f0] outline-none focus:border-cyan-500/50"
              >
                {TIMEFRAMES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>

            <div className="col-span-2">
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">
                Watchlist ({draft.watchlist.length}/{draft.stakePlan?.kind === 'compound' ? 1 : 12})
              </Label>
              {draft.universeSweep ? (
                <div className="rounded border border-violet-500/30 bg-violet-500/10 px-2 py-2 text-[10px] leading-relaxed text-violet-200">
                  UNIVERSE SWEEP is ON - the watchlist is bypassed. Every closed {draft.tf} candle this bot pulls the
                  whole <span className="font-bold">Next Global</span> board (all open pairs, one fused oracle read
                  each, ranked by tradability) and fires on the top reads that clear every gate below. The pair
                  edge-triggers, payout floor and adaptive gate still apply per pair.
                </div>
              ) : (
                <WatchlistPicker
                  assets={assets}
                  selected={draft.watchlist}
                  onChange={(w) => patch({ watchlist: draft.stakePlan?.kind === 'compound' ? w.slice(-1) : w })}
                />
              )}
              {draft.stakePlan?.kind === 'compound' && !draft.universeSweep && (
                <p className="mt-1 text-[9px] leading-relaxed text-[#4b5a72]">
                  Compound bots trade one asset at a time - the pot has no reservation between opening a trade and
                  settling it, so a second concurrent trade would stake off the same pot and corrupt the roll.
                </p>
              )}
            </div>

            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Instrument type</Label>
              <select
                value={draft.kind}
                onChange={(e) => patch({ kind: e.target.value as TradeKind })}
                className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 text-[11px] text-[#e2e8f0] outline-none focus:border-cyan-500/50"
              >
                {(['binary', 'turbo', 'blitz', 'digital', 'cfd'] as TradeKind[]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">
                {draft.stakePlan?.kind === 'compound' ? 'Seed stake $ (ignored)' : 'Stake $'}
              </Label>
              <Input
                value={String(draft.stake)}
                onChange={(e) => patch({ stake: Number(e.target.value.replace(/[^0-9.]/g, '')) || 0 })}
                className="h-8 border-[#1c2739] bg-[#101828] text-right text-[12px] text-[#e2e8f0]"
              />
            </div>

            <Segmented
              label="Stake plan"
              options={[
                { v: 'fixed', label: 'Fixed' },
                { v: 'compound', label: 'Compound' },
              ]}
              value={draft.stakePlan?.kind === 'compound' ? 'compound' : 'fixed'}
              onChange={(v) =>
                patch(
                  v === 'compound'
                    ? { stakePlan: plan({}), maxOpen: 1, watchlist: draft.watchlist.slice(-1) }
                    : { stakePlan: null },
                )
              }
            />

            {draft.stakePlan?.kind === 'compound' && (
              <>
                <NumField
                  label="Seed stake $ (each restart)"
                  value={draft.stakePlan.base}
                  onChange={(v) => patch({ stakePlan: plan({ base: Math.max(1, v) }) })}
                />
                <NumField
                  label="Roll % of pot (100 = all-in)"
                  value={draft.stakePlan.rollPct ?? 100}
                  onChange={(v) => patch({ stakePlan: plan({ rollPct: Math.min(100, Math.max(1, v)) }) })}
                />
                <NumField
                  label="Max stake cap $ (0 = none)"
                  value={draft.stakePlan.maxStake ?? 0}
                  onChange={(v) => patch({ stakePlan: plan({ maxStake: v > 0 ? v : undefined }) })}
                />
                <NumField
                  label="Payout cap % (max 70)"
                  value={draft.stakePlan.payoutCap ?? 70}
                  onChange={(v) => patch({ stakePlan: plan({ payoutCap: Math.min(70, Math.max(1, v)) }) })}
                />
                <NumField
                  label="Periods (0 = compound until loss)"
                  value={draft.stakePlan.periods ?? 0}
                  onChange={(v) =>
                    patch({
                      stakePlan: plan({
                        periods: v > 0 ? Math.round(v) : undefined,
                        ...(v > 0 ? {} : { onComplete: undefined }),
                      }),
                    })
                  }
                />
                <NumField
                  label="De-risk after roll # (0 = never)"
                  value={draft.stakePlan.deriskAfter ?? 0}
                  onChange={(v) =>
                    patch({
                      stakePlan: plan({
                        deriskAfter: v > 0 ? Math.round(v) : undefined,
                        deriskPct: v > 0 ? (draft.stakePlan?.deriskPct ?? 50) : undefined,
                      }),
                    })
                  }
                />
                {(draft.stakePlan.deriskAfter ?? 0) > 0 && (
                  <NumField
                    label="De-risk stake % of pot"
                    value={draft.stakePlan.deriskPct ?? 50}
                    onChange={(v) => patch({ stakePlan: plan({ deriskPct: Math.min(100, Math.max(1, v)) }) })}
                  />
                )}
                {(draft.stakePlan.periods ?? 0) > 0 && (
                  <Segmented
                    label="On complete"
                    options={[
                      { v: 'halt', label: 'Stand down' },
                      { v: 'reseed', label: 'Re-seed' },
                    ]}
                    value={draft.stakePlan.onComplete === 'reseed' ? 'reseed' : 'halt'}
                    onChange={(v) => patch({ stakePlan: plan({ onComplete: v as 'halt' | 'reseed', ...(v !== 'reseed' ? { reseedLimit: undefined } : {}) }) })}
                  />
                )}
                {(draft.stakePlan.periods ?? 0) > 0 && draft.stakePlan.onComplete === 'reseed' && (
                  <NumField
                    label="Reseed count (0 = continuous)"
                    value={draft.stakePlan.reseedLimit ?? 0}
                    onChange={(v) => patch({ stakePlan: plan({ reseedLimit: v > 0 ? Math.round(v) : undefined }) })}
                  />
                )}
                <Segmented
                  label="On loss"
                  options={[
                    { v: 'end', label: 'End cycle' },
                    { v: 'roll', label: 'Re-seed' },
                  ]}
                  value={draft.stakePlan.stopOnLoss === false ? 'roll' : 'end'}
                  onChange={(v) => patch({ stakePlan: plan({ stopOnLoss: v !== 'roll', ...(v !== 'roll' ? { lossReseedLimit: undefined } : {}) }) })}
                />
                {draft.stakePlan.stopOnLoss === false && (
                  <NumField
                    label="Stop after N losses in a row (0 = continuous)"
                    value={draft.stakePlan.lossReseedLimit ?? 0}
                    onChange={(v) => patch({ stakePlan: plan({ lossReseedLimit: v > 0 ? Math.round(v) : undefined }) })}
                  />
                )}
              </>
            )}

            <div className="col-span-2">
              <div className="flex items-center justify-between">
                <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Min signal score</Label>
                <span className="font-mono text-[10px] text-cyan-300">{draft.minScore}</span>
              </div>
              <Slider
                value={[draft.minScore]}
                min={0}
                max={90}
                step={5}
                onValueChange={([v]) => patch({ minScore: v })}
                className="mt-2 [&_[data-slot=slider-range]]:bg-cyan-400 [&_[data-slot=slider-thumb]]:border-cyan-400"
              />
            </div>

            <Segmented
              label="Direction"
              options={[
                { v: 'both', label: 'Both' },
                { v: 'call', label: 'Call only' },
                { v: 'put', label: 'Put only' },
              ]}
              value={draft.direction}
              onChange={(v) => patch({ direction: v as BotConfig['direction'] })}
            />
            <Segmented
              label="Regime filter"
              options={[
                { v: 'all', label: 'All' },
                { v: 'trend', label: 'Trend' },
                { v: 'range', label: 'Range' },
                { v: 'avoid-volatile', label: 'Avoid volatile' },
              ]}
              value={draft.regime}
              onChange={(v) => patch({ regime: v as BotConfig['regime'] })}
            />
            <Segmented
              label="Adaptive confidence gate"
              options={[
                { v: 'on', label: 'On (recommended)' },
                { v: 'off', label: 'Off' },
              ]}
              value={draft.adaptive === false ? 'off' : 'on'}
              onChange={(v) => patch({ adaptive: v !== 'off' })}
            />
            <p className="-mt-1 text-[9px] leading-relaxed text-[#4b5a72]">
              Only fires when THIS asset/tf/strategy/side/score-bucket has its own proven settled record (95%
              confidence floor) - see the Research panel for bucket-by-bucket stats. New setups still trade while
              they build a track record; only setups with enough history AND a weak record get held back.
            </p>

            <NumField
              label="Min payout % (0 = off)"
              value={draft.minPayoutPct ?? 0}
              onChange={(v) => patch({ minPayoutPct: Math.min(98, Math.max(0, v)) })}
            />
            <p className="-mt-1 text-[9px] leading-relaxed text-[#4b5a72]">
              The EV gate: never fires when the pair&apos;s live payout for this bot&apos;s kind is below the floor.
              Breakeven = 100/(1+payout): 54.9% at 82%, 60.6% at 65% - payouts move per pair per hour, and a signal
              worth taking at one payout can be pure house-edge at a lower one. Pairs with unknown payouts still trade.
            </p>

            <Segmented
              label="Streak-breaker (self-bench)"
              options={[
                { v: 'on', label: 'On' },
                { v: 'off', label: 'Off' },
              ]}
              value={draft.streakBreaker ? 'on' : 'off'}
              onChange={(v) => patch({ streakBreaker: v === 'on' })}
            />
            <p className="-mt-1 text-[9px] leading-relaxed text-[#4b5a72]">
              After 3 consecutive losses the bot benches ITSELF for 15 minutes, doubling per extra loss (max 4h).
              Independent of the watchdog (which needs your ack) and the daily $ limits - a losing run ends the
              bench on its own, and any win lifts it immediately.
            </p>

            {draft.strategyId.startsWith('meta:') && !draft.universeSweep && (
              <>
                <Segmented
                  label="Live mode (watch the forming candle)"
                  options={[
                    { v: 'on', label: 'On' },
                    { v: 'off', label: 'Off' },
                  ]}
                  value={draft.live ? 'on' : 'off'}
                  onChange={(v) => patch({ live: v === 'on' })}
                />
                {draft.live && (
                  <NumField
                    label="Live check every (ms, 1000-10000)"
                    value={draft.livePollMs ?? 2000}
                    onChange={(v) => patch({ livePollMs: Math.min(10000, Math.max(1000, Math.round(v))) })}
                  />
                )}
                <p className="-mt-1 text-[9px] leading-relaxed text-[#4b5a72]">
                  Works like the Omni Trader, per bot: the saved SCRIPT is evaluated every few seconds on the candle that is
                  forming right now (live(), tick.*, ff.*) instead of once when a candle closes. Every normal gate still applies
                  (cooldown, max open, fresh-edge, sizing) and a pair trades at most once per candle. First 6 pairs of the watchlist only.
                </p>
              </>
            )}

            <Segmented
              label="Universe sweep (Next Global)"
              options={[
                { v: 'on', label: 'On' },
                { v: 'off', label: 'Off' },
              ]}
              value={draft.universeSweep ? 'on' : 'off'}
              onChange={(v) => patch({ universeSweep: v === 'on', watchlist: v === 'on' ? [] : draft.watchlist })}
            />
            <p className="-mt-1 text-[9px] leading-relaxed text-[#4b5a72]">
              Hunt the WHOLE universe: ignore the watchlist and sweep the Next Global board once per closed
              {draft.tf} candle - the top oracle reads (ranked by confidence x edge) get traded when they clear
              every gate. Arm-time rule: the strategy needs one recent robust walk-forward on any pair at this tf.
              The first sweep after arming only records the standing board - it fires on FRESH edges from the next
              bar on, never the stale middle of a move.
            </p>
            {draft.universeSweep && (
              <NumField
                label="Sweep trades per bar (board top-N)"
                value={draft.sweepMaxTrades ?? 1}
                onChange={(v) => patch({ sweepMaxTrades: Math.min(10, Math.max(1, Math.round(v))) })}
              />
            )}

            {draft.stakePlan?.kind === 'compound' ? (
              <div>
                <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Max open positions (locked)</Label>
                <Input value="1" disabled className="h-8 border-[#1c2739] bg-[#0b1220] text-right text-[12px] text-[#4b5a72]" />
              </div>
            ) : (
              <NumField label="Max open positions" value={draft.maxOpen} onChange={(v) => patch({ maxOpen: v })} />
            )}
            <NumField label="Cooldown between trades (s)" value={draft.cooldownSec} onChange={(v) => patch({ cooldownSec: v })} />
            <NumField
              label="Daily profit target $ (0 = off)"
              value={draft.dailyProfitTarget ?? 0}
              onChange={(v) => patch({ dailyProfitTarget: v })}
            />
            <NumField
              label="Daily loss limit $ (0 = off)"
              value={draft.dailyLossLimit ?? 0}
              onChange={(v) => patch({ dailyLossLimit: v })}
            />

            {draft.kind === 'binary' || draft.kind === 'turbo' ? (
              <div>
                <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">
                  Expiry (seconds, {TF_SECONDS[draft.tf]}s/bar on {draft.tf})
                </Label>
                <Input
                  type="number"
                  min={TF_SECONDS[draft.tf]}
                  step={TF_SECONDS[draft.tf]}
                  // Binary/turbo bots settle on BAR COUNT (expiryBars), not
                  // wall-clock time - there is no seconds field in the stored
                  // config. A minutes-only control here used to round down to
                  // 0 (and show blank) on sub-minute timeframes (5s/15s/30s),
                  // which is exactly what made it look like there was no way
                  // to set expiry manually on those tf's. Seconds is the only
                  // unit that works for every timeframe, so this is the one
                  // field: type a wall-clock duration in seconds and it
                  // converts to the nearest whole bar count for the CURRENT
                  // timeframe, which is what actually gets saved.
                  value={String(draft.expiryBars * TF_SECONDS[draft.tf] || '')}
                  onChange={(e) => {
                    const secs = Math.max(0, Number(e.target.value.replace(/[^0-9.]/g, '')) || 0)
                    const bars = Math.max(1, Math.round(secs / TF_SECONDS[draft.tf]))
                    patch({ expiryBars: bars })
                  }}
                  className="h-8 border-[#1c2739] bg-[#101828] text-right text-[12px] text-[#e2e8f0]"
                />
                <div className="mt-0.5 text-[9px] text-[#4b5a72]">
                  = {draft.expiryBars} bar{draft.expiryBars === 1 ? '' : 's'} ({draft.expiryBars * TF_SECONDS[draft.tf]}s
                  {draft.expiryBars * TF_SECONDS[draft.tf] >= 60 ? ` ≈ ${(draft.expiryBars * TF_SECONDS[draft.tf] / 60).toFixed(1)} min` : ''}) on this
                  timeframe - changing the timeframe keeps the bar count, not the duration, so re-check this after switching tf
                </div>
                <ExpiryMinutes value={draft.expiryMin} onChange={(v) => patch({ expiryMin: v })} />
              </div>
            ) : draft.kind === 'digital' ? (
              <NumField
                label="Expiry (minutes)"
                value={(draft.expirySec ?? 300) / 60}
                onChange={(v) => patch({ expirySec: Math.min(1440, Math.max(1, Math.round(v))) * 60 })}
              />
            ) : draft.kind === 'blitz' ? (
              <div>
                <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]" title="Experimental: reverse-engineered from a single captured trade, not documented by IQ Option">
                  Expiry (seconds)
                </Label>
                <div className="mt-1 grid grid-cols-3 gap-1">
                  {BLITZ_EXPIRY_SECONDS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => patch({ expirySec: s })}
                      className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                        (draft.expirySec ?? 15) === s
                          ? 'border-violet-500/50 bg-violet-500/10 text-violet-300'
                          : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                      }`}
                    >
                      {fmtBlitz(s)}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Trading session (UTC)</Label>
              <select
                value={draft.session ?? 'all'}
                onChange={(e) => patch({ session: e.target.value as BotConfig['session'] })}
                className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 text-[11px] text-[#e2e8f0] outline-none focus:border-cyan-500/50"
              >
                <option value="all">All sessions (24h)</option>
                <option value="overlap">London × NY overlap</option>
                <option value="london">London</option>
                <option value="newyork">New York</option>
                <option value="asia">Asia</option>
                <option value="sydney">Sydney</option>
              </select>
            </div>

            {draftStrategy && draftStrategy.params.length > 0 && (
              <div className="col-span-2 rounded border border-[#1c2739] bg-[#101828] p-2">
                <div className="mb-1.5 text-[9px] uppercase tracking-wider text-[#4b5a72]">
                  {draftStrategy.name} parameters
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {draftStrategy.params.map((p) => (
                    <div key={p.key}>
                      <div className="mb-0.5 truncate text-[9px] text-[#4b5a72]">{p.label}</div>
                      {p.type === 'select' ? (
                        <select
                          value={String(draft.params?.[p.key] ?? p.default)}
                          onChange={(e) => {
                            const next = { ...(draft.params ?? {}) }
                            next[p.key] = e.target.value
                            patch({ params: next })
                          }}
                          className="h-7 w-full rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[11px] text-[#e2e8f0] outline-none"
                        >
                          {(p.options ?? []).map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      ) : p.type === 'text' ? (
                        <Input
                          value={String(draft.params?.[p.key] ?? p.default)}
                          onChange={(e) => {
                            const next = { ...(draft.params ?? {}) }
                            if (e.target.value.trim() === '') delete next[p.key]
                            else next[p.key] = e.target.value
                            patch({ params: next })
                          }}
                          placeholder={String(p.default)}
                          className="h-7 border-[#1c2739] bg-[#0b111c] text-[11px] text-[#e2e8f0]"
                        />
                      ) : (
                        <Input
                          value={String(draft.params?.[p.key] ?? p.default)}
                          onChange={(e) => {
                            const raw = e.target.value.replace(/[^0-9.\-]/g, '')
                            const next = { ...(draft.params ?? {}) }
                            if (raw === '') delete next[p.key]
                            else next[p.key] = Number(raw)
                            patch({ params: next })
                          }}
                          className="h-7 border-[#1c2739] bg-[#0b111c] text-[11px] text-[#e2e8f0]"
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {draft.strategyId.startsWith('meta:') && (
              <div className="col-span-2">
                {draft.id ? (
                  <StrategyInputs slot={`bot:${draft.id}`} strategyId={draft.strategyId} title={`${draftStrategy?.name ?? draft.strategyId} · inputs`} showEmpty />
                ) : (
                  <p className="text-[9px] text-[#3d4c66]">Deploy the bot first - its strategy inputs (from the script&apos;s input lines) then appear here, editable per bot.</p>
                )}
              </div>
            )}

            <div className="col-span-2 flex items-center justify-between rounded border border-[#1c2739] bg-[#101828] px-3 py-2">
              <div>
                <div className="text-[11px] font-bold text-[#e2e8f0]">Arm immediately</div>
                <div className="text-[9px] text-[#4b5a72]">bot starts evaluating on the next candle close</div>
              </div>
              <Switch checked={draft.enabled} onCheckedChange={(v) => patch({ enabled: v })} />
            </div>
          </div>

          {gateError && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[10px] text-amber-300">
              {gateError}
              <div className="mt-1 text-[9px] text-amber-400/80">
                This instrument/tf/strategy combo has not passed a recent robust walk-forward. Forcing arms it UNVALIDATED - it will show a &quot;forced · unvalidated&quot; badge on the fleet list and should be treated as the user&apos;s deliberate override, not a tested edge.
              </div>
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button
              variant="ghost"
              onClick={() => setEditorOpen(false)}
              className="h-8 rounded text-[11px] text-[#7c8aa5] hover:bg-[#101828] hover:text-[#dbe4f0]"
            >
              Cancel
            </Button>
            {gateError ? (
              <Button
                onClick={() => void save(true)}
                disabled={busy}
                className="h-8 rounded bg-amber-500/20 text-[11px] font-bold uppercase tracking-wider text-amber-300 hover:bg-amber-500/30"
              >
                {busy ? 'Saving…' : 'Force save anyway (unvalidated)'}
              </Button>
            ) : (
              <Button
                onClick={() => void save()}
                disabled={busy || (!draft.watchlist.length && !draft.universeSweep)}
                className="h-8 rounded bg-cyan-500/20 text-[11px] font-bold uppercase tracking-wider text-cyan-200 hover:bg-cyan-500/30"
              >
                {busy ? 'Saving…' : draft.id ? 'Save bot' : 'Deploy bot'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

// ---------- pieces ----------

function FleetStat({ label, value, tone }: { label: string; value: string; tone: 'up' | 'down' | 'neutral' }) {
  return (
    <div className="rounded border border-[#1c2739] bg-[#101828] px-2 py-1.5">
      <div className="text-[8px] uppercase tracking-wider text-[#4b5a72]">{label}</div>
      <div
        className={`text-[12px] font-bold ${
          tone === 'up' ? 'text-emerald-400' : tone === 'down' ? 'text-rose-400' : 'text-[#dbe4f0]'
        }`}
      >
        {value}
      </div>
    </div>
  )
}

function BotCard({
  row,
  gate,
  onToggle,
  onEdit,
  onDuplicate,
  onDelete,
  onRestart,
}: {
  row: BotRow
  gate: { ready: boolean; missing: string[] }
  onToggle: () => void
  onEdit: () => void
  onDuplicate: () => void
  onDelete: () => void
  onRestart: () => void
}) {
  const { bot, stats } = row
  const winRate = stats.trades ? stats.wins / stats.trades : null
  const halted = bot.stakePlan?.kind === 'compound' && bot.stakePlan.stopOnLoss !== false && stats.halted
  const complete = halted && stats.complete
  return (
    <div
      className={`rounded-md border p-2 transition-colors ${
        halted
          ? 'border-amber-500/40 bg-[#151109]'
          : bot.enabled
            ? 'border-emerald-500/30 bg-[#0d151f]'
            : 'border-[#1c2739] bg-[#0d121d]'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`h-2 w-2 shrink-0 rounded-full ${halted ? 'bg-amber-400' : bot.enabled ? 'animate-pulse bg-emerald-400' : 'bg-[#2a3850]'}`} />
          <span className="truncate text-[12px] font-bold text-[#e2e8f0]">{bot.name}</span>
          {halted && (
            <span
              className={`shrink-0 rounded px-1 py-px text-[8px] font-bold uppercase ${
                complete ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300'
              }`}
            >
              {complete ? 'cycle complete' : 'cycle ended'}
            </span>
          )}
          {stats.openCount > 0 && (
            <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-[8px] font-bold uppercase text-amber-300">
              {stats.openCount} open
            </span>
          )}
          {bot.live && (
            <span
              className="shrink-0 rounded bg-fuchsia-500/15 px-1 py-px text-[8px] font-bold uppercase text-fuchsia-300"
              title={`LIVE mode: the script is checked every ${Math.round((bot.livePollMs ?? 2000) / 1000)} s on the forming candle and ticks, not once per closed candle.`}
            >
              live
            </span>
          )}
          {bot.forcedUnvalidated && (
            <span
              className="shrink-0 rounded bg-rose-500/15 px-1 py-px text-[8px] font-bold uppercase text-rose-300"
              title="Armed past a FAILING research gate on an explicit force override - this is not a validated edge, it's the user's deliberate choice to run an unproven strategy."
            >
              forced · unvalidated
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {halted && (
            <button
              onClick={onRestart}
              className="rounded bg-amber-500/20 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-amber-200 transition-colors hover:bg-amber-500/30"
            >
              Restart
            </button>
          )}
          <button
            onClick={onToggle}
            className={`rounded px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider transition-colors ${
              bot.enabled
                ? 'bg-rose-500/15 text-rose-300 hover:bg-rose-500/25'
                : 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
            }`}
          >
            {bot.enabled ? 'Stop' : 'Start'}
          </button>
          <button
            onClick={onEdit}
            className="rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] hover:bg-[#1c2739] hover:text-cyan-300"
          >
            Edit
          </button>
          <button
            onClick={onDuplicate}
            title="Duplicate this bot: opens the editor on a copy (not armed) to tweak and save"
            className="rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] hover:bg-[#1c2739] hover:text-cyan-300"
          >
            Copy
          </button>
          <button
            onClick={onDelete}
            className="rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] hover:bg-rose-500/15 hover:text-rose-300"
          >
            Del
          </button>
        </div>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[9px] text-[#4b5a72]">
        <span className="rounded bg-[#101828] px-1 py-px text-cyan-300/80">{bot.strategyId}</span>
        <span className="rounded bg-[#101828] px-1 py-px">{bot.tf}</span>
        <span className="rounded bg-[#101828] px-1 py-px">{KIND_LABEL[bot.kind]}</span>
        <span className="rounded bg-[#101828] px-1 py-px">min {bot.minScore}</span>
        {bot.stakePlan?.kind === 'compound' ? (
          <span className="rounded bg-violet-500/15 px-1 py-px text-violet-300">
            compound ${bot.stakePlan.base}
            {bot.stakePlan.rollPct !== undefined && bot.stakePlan.rollPct !== 100 ? ` · roll ${bot.stakePlan.rollPct}%` : ''}
            {bot.stakePlan.maxStake ? ` · cap $${bot.stakePlan.maxStake}` : ''}
            {` · pay≤${bot.stakePlan.payoutCap ?? 70}%`}
            {bot.stakePlan.periods ? ` · ${bot.stakePlan.periods}p` : ''}
            {bot.stakePlan.deriskAfter ? ` · derisk½@${bot.stakePlan.deriskAfter}` : ''}
            {bot.stakePlan.stopOnLoss === false ? ' · re-seed' : ' · stop on loss'}
            {bot.stakePlan.stopOnLoss === false && bot.stakePlan.lossReseedLimit ? ` (stop@${stats.lossReseedCount}/${bot.stakePlan.lossReseedLimit}L)` : ''}
            {bot.stakePlan.onComplete === 'reseed' && bot.stakePlan.reseedLimit ? ` · reseed ${stats.reseedCount}/${bot.stakePlan.reseedLimit}` : ''}
          </span>
        ) : (
          <span className="rounded bg-[#101828] px-1 py-px">${bot.stake}</span>
        )}
        {bot.universeSweep && (
          <span
            className="rounded bg-violet-500/15 px-1 py-px text-violet-300"
            title="universe sweep: hunts the whole Next Global board once per candle - top oracle reads get traded, no fixed watchlist"
          >
            universe sweep{bot.sweepMaxTrades && bot.sweepMaxTrades > 1 ? ` x${bot.sweepMaxTrades}` : ''}
          </span>
        )}
        {bot.direction !== 'both' && <span className="rounded bg-[#101828] px-1 py-px">{bot.direction} only</span>}
        {bot.regime !== 'all' && <span className="rounded bg-[#101828] px-1 py-px">{bot.regime} regime</span>}
        {bot.adaptive === false ? (
          <span className="rounded bg-[#101828] px-1 py-px" title="adaptive confidence gate turned off for this bot">
            adaptive off
          </span>
        ) : (
          <span className="rounded bg-cyan-500/15 px-1 py-px text-cyan-300" title="only fires setups with a proven settled record for this exact asset/tf/strategy/side/score/regime">
            adaptive
          </span>
        )}
        {bot.session && bot.session !== 'all' && (
          <span className="rounded bg-sky-500/15 px-1 py-px text-sky-300">{bot.session} only</span>
        )}
        {(bot.minPayoutPct ?? 0) > 0 && (
          <span className="rounded bg-emerald-500/15 px-1 py-px text-emerald-300" title="payout floor - never fires below this live payout (EV gate)">
            pay≥{bot.minPayoutPct}%
          </span>
        )}
        {bot.streakBreaker && (
          <span className="rounded bg-amber-500/15 px-1 py-px text-amber-300" title="self-bench after 3+ consecutive losses (15min, doubling, 4h cap)">
            streak-breaker
          </span>
        )}
        {!bot.enabled && (
          <span
            className={`rounded px-1 py-px ${gate.ready ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300'}`}
            title={gate.ready ? 'every watchlist instrument has a robust, recent walk-forward validation' : `missing/stale robust validation: ${gate.missing.join(', ')}`}
          >
            {gate.ready ? 'gate: ready' : `gate: ${gate.missing.length} missing`}
          </span>
        )}
      </div>

      <div className="mt-1 flex items-center justify-between font-mono text-[9px]">
        <span className="truncate text-[#3d4c66]">
          {bot.universeSweep ? 'every open pair · Next Global board' : bot.watchlist.join(' · ')}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <span className={stats.pnlToday >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
            today {stats.pnlToday >= 0 ? '+' : ''}{fmtMoney(stats.pnlToday)}
          </span>
          {winRate !== null && <span className="text-[#7c8aa5]">{Math.round(winRate * 100)}% win</span>}
          {bot.stakePlan?.kind === 'compound' && (
            <span className="text-violet-300/80">
              roll x{stats.rollN}
              {stats.pot > 0 ? ` · pot ${fmtMoney(stats.pot)}` : ' · at seed'}
              {stats.restarts > 0 ? ` · ${stats.restarts} cycles` : ''}
            </span>
          )}
          {stats.streak !== 0 && (
            <span className={stats.streak > 0 ? 'text-emerald-400/70' : 'text-rose-400/70'}>
              {stats.streak > 0 ? `+${stats.streak}` : stats.streak}
            </span>
          )}
          {stats.lastTradeTs > 0 && <span className="text-[#3d4c66]">last {fmtTime(stats.lastTradeTs)}</span>}
        </div>
      </div>
      {stats.lastRejection && (
        <p className="mt-0.5 truncate font-mono text-[8px] text-amber-500/60" title={stats.lastRejection}>
          standing down: {stats.lastRejection}
        </p>
      )}
    </div>
  )
}

/** Searchable multi-select for the Strategy auto-trader source. One pick =
 * trade that single strategy; two or more = an ensemble (every member votes,
 * majority direction wins). In `singleSelect` mode (SINGLE in the dialog's
 * selection-mode control) clicking a strategy REPLACES the pick - the
 * previously selected one is deselected - so a pool can never accumulate by
 * accident; POOL mode keeps the toggle-many behavior. Mirrors WatchlistPicker's
 * search+chip pattern. */
/** Single-strategy searchable combobox - a type-to-filter text input with a
 * dropdown of matches, replacing a plain <select> that forced scrolling
 * through 80+ builtin/Lab/Meta-Strategy ids to find one by eye. Shows the
 * picked strategy's name when closed; typing re-opens the list filtered by
 * name or id, with the (Lab)/(Meta-Strategy, live-only) suffix visible so
 * it's clear which kind is being picked. Click a row, or Escape/blur with no
 * exact match, to close without losing the current selection. */
function StrategySelect({
  strategies,
  value,
  onChange,
}: {
  strategies: StrategyInfo[]
  value: string
  onChange: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const current = strategies.find((s) => s.id === value)

  useEffect(() => {
    if (!open) return
    const onDocMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
        setQ('')
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [open])

  const options = useMemo(() => {
    const query = q.trim().toLowerCase()
    const list = query
      ? strategies.filter((s) => s.name.toLowerCase().includes(query) || s.id.toLowerCase().includes(query))
      : strategies
    return list.slice(0, 80)
  }, [strategies, q])

  const pick = (id: string) => {
    onChange(id)
    setOpen(false)
    setQ('')
  }

  return (
    <div ref={rootRef} className="relative">
      <Input
        value={open ? q : current?.name ?? value}
        onFocus={() => {
          setOpen(true)
          setQ('')
        }}
        onChange={(e) => {
          setOpen(true)
          setQ(e.target.value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false)
            setQ('')
            ;(e.target as HTMLInputElement).blur()
          } else if (e.key === 'Enter' && options.length > 0) {
            pick(options[0].id)
          }
        }}
        placeholder="search strategies…"
        className="h-8 border-[#1c2739] bg-[#101828] text-[11px] text-[#e2e8f0] placeholder:text-[#4b5a72]"
      />
      {open && (
        <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-48 overflow-y-auto rounded border border-[#1c2739] bg-[#0b111c] shadow-lg">
          {options.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => pick(s.id)}
              className={`block w-full truncate px-2 py-1.5 text-left text-[11px] transition-colors ${
                s.id === value ? 'bg-cyan-500/25 text-cyan-200' : 'text-[#dbe4f0] hover:bg-[#1c2739]'
              }`}
              title={s.id}
            >
              {s.name}
            </button>
          ))}
          {options.length === 0 && <div className="px-2 py-1.5 text-[10px] text-[#4b5a72]">no strategies match</div>}
        </div>
      )}
    </div>
  )
}

function StrategyPicker({
  strategies,
  selected,
  onChange,
  singleSelect = false,
}: {
  strategies: StrategyInfo[]
  selected: string[]
  onChange: (ids: string[]) => void
  singleSelect?: boolean
}) {
  const [q, setQ] = useState('')
  const options = useMemo(() => {
    const query = q.trim().toLowerCase()
    const list = query
      ? strategies.filter((s) => s.name.toLowerCase().includes(query) || s.id.toLowerCase().includes(query))
      : strategies
    return list.slice(0, 80)
  }, [strategies, q])

  const toggle = (id: string) => {
    if (singleSelect) {
      // SINGLE: one strategy at a time - picking one deselects the rest
      // (clicking the picked one again clears the selection entirely).
      onChange(selected.includes(id) ? [] : [id])
      return
    }
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id].slice(0, 8))
  }

  return (
    <div>
      {selected.length > 0 && (
        <div className="mb-1 flex flex-wrap gap-1">
          {selected.map((id) => (
            <button
              key={id}
              onClick={() => toggle(id)}
              className="rounded bg-cyan-500/15 px-1.5 py-px text-[9px] text-cyan-300 hover:bg-rose-500/20 hover:text-rose-300"
            >
              {strategies.find((s) => s.id === id)?.name ?? id} ×
            </button>
          ))}
        </div>
      )}
      <Input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={singleSelect ? 'search strategies… (picking one replaces the last)' : 'search strategies…'}
        className="h-7 border-[#1c2739] bg-[#0b111c] text-[11px] text-[#e2e8f0] placeholder:text-[#3d4c66]"
      />
      <div className="mt-1 flex max-h-28 flex-col gap-0.5 overflow-y-auto">
        {options.map((s) => (
          <button
            key={s.id}
            onClick={() => toggle(s.id)}
            className={`rounded px-1.5 py-1 text-left text-[10px] transition-colors ${
              selected.includes(s.id)
                ? 'bg-cyan-500/25 text-cyan-200'
                : 'bg-[#101828] text-[#7c8aa5] hover:bg-[#1c2739] hover:text-[#dbe4f0]'
            }`}
          >
            {s.name}
          </button>
        ))}
        {options.length === 0 && <div className="px-1.5 py-1 text-[9px] text-[#4b5a72]">no strategies match</div>}
      </div>
    </div>
  )
}

/** "For THIS pair always use THIS strategy" - assigns a single strategy id
 * to a single ticker, bypassing the global strategyIds/ensemble/auto-learn
 * pool for that pair only. Built for "I studied strategy X in the AI Lab on
 * EURUSD but want it traded on GBPJPY" - each row here is one pin. Every pin
 * is cross-checked against the rest of the config so a pin that can never
 * actually trade says so right on the row (outside the pair restriction, or
 * pointing at an instrument the connected account can't take options on). */
function PairStrategyPicker({
  assets,
  strategies,
  value,
  onChange,
  watchlist,
  watchlistMode,
  nonOptionTickers,
}: {
  assets: AssetRow[]
  strategies: StrategyInfo[]
  value: Record<string, string> | undefined
  // Always emits a plain object, even when it ends up empty - {} (not null
  // or undefined) is what makes "I removed my last pin" actually reach the
  // server on save: a patch field stays as plain JS undefined until the
  // dialog's Save posts `d` as JSON, and JSON.stringify DROPS undefined
  // keys outright, so a cleared-to-undefined field would never even appear
  // in the saved request body - the backend's own empty-object collapse
  // (sanitizePairStrategy) is what then turns {} into "no pins" there.
  onChange: (next: Record<string, string>) => void
  watchlist: string[]
  watchlistMode: 'only' | 'exclude'
  /** Tickers the connected account cannot trade as options (CFD-only) - a
   * pin on one is dead on arrival since the auto-trader only fires binary
   * options. Empty in sim mode (everything is options-capable there). */
  nonOptionTickers: Set<string>
}) {
  const pins = value ?? {}
  const pinnedAssets = Object.keys(pins)
  const [addAsset, setAddAsset] = useState('')
  const [addStrategy, setAddStrategy] = useState('')

  const addPin = () => {
    if (!addAsset || !addStrategy) return
    onChange({ ...pins, [addAsset]: addStrategy })
    setAddAsset('')
    setAddStrategy('')
  }
  const removePin = (asset: string) => {
    const next = { ...pins }
    delete next[asset]
    onChange(next)
  }

  /** Why this pin can never trade under the CURRENT config, or null. */
  const pinConflict = (asset: string): string | null => {
    if (nonOptionTickers.has(asset)) return 'not options-capable on this account (CFD-only) - the auto-trader only fires binary options, so this pin can never trade'
    if (watchlist.length > 0) {
      const inList = watchlist.includes(asset)
      if (watchlistMode === 'only' && !inList) return 'outside the pair restriction below (Only trade these) - this pin is never evaluated'
      if (watchlistMode === 'exclude' && inList) return 'on the Never-trade list below - this pin is never evaluated'
    }
    return null
  }

  return (
    <div className="mt-2 rounded border border-[#1c2739] bg-[#0b1220] p-2">
      <p className="text-[10px] text-[#c7d2e3]">Per-pair strategy pins</p>
      <p className="mt-0.5 text-[8px] leading-relaxed text-[#3d4c66]">
        Override the pool above for specific pairs - e.g. a strategy you studied on one pair in the AI Lab but want
        traded on a different one. A pinned pair ignores the global strategy/ensemble/auto-learn pick entirely and
        runs ONLY the strategy assigned here; if that strategy is later removed, the pair just sits out instead of
        falling back to the pool. Pinned pairs must also pass the pair restriction below to trade.
      </p>
      {pinnedAssets.length > 0 && (
        <div className="mt-2 space-y-1">
          {pinnedAssets.map((asset) => {
            const strat = strategies.find((s) => s.id === pins[asset])
            const conflict = pinConflict(asset)
            return (
              <div key={asset} className={`rounded border px-2 py-1 ${conflict ? 'border-amber-500/40 bg-amber-500/5' : 'border-[#141d2e] bg-[#0d1420]'}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[10px] text-[#dbe4f0]">
                    {asset} <span className="text-[#4b5a72]">→</span>{' '}
                    <span className="text-cyan-300">{strat?.name ?? pins[asset]}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => removePin(asset)}
                    className="shrink-0 rounded px-1.5 py-0.5 text-[9px] text-[#4b5a72] hover:bg-rose-500/20 hover:text-rose-300"
                  >
                    ×
                  </button>
                </div>
                {conflict && <p className="mt-0.5 text-[8px] leading-snug text-amber-300/80">⚠ {conflict}</p>}
              </div>
            )
          })}
        </div>
      )}
      <div className="mt-2 flex items-center gap-1.5">
        <select
          value={addAsset}
          onChange={(e) => setAddAsset(e.target.value)}
          className="h-7 min-w-0 flex-1 rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[10px] text-[#e2e8f0] outline-none"
        >
          <option value="">pair…</option>
          {assets.map((a) => (
            <option key={a.ticker} value={a.ticker}>
              {a.ticker}
              {nonOptionTickers.has(a.ticker) ? ' (CFD-only)' : ''}
            </option>
          ))}
        </select>
        <select
          value={addStrategy}
          onChange={(e) => setAddStrategy(e.target.value)}
          className="h-7 min-w-0 flex-1 rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[10px] text-[#e2e8f0] outline-none"
        >
          <option value="">strategy…</option>
          {strategies.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <Button
          onClick={addPin}
          disabled={!addAsset || !addStrategy}
          variant="outline"
          className="h-7 shrink-0 border-[#1c2739] px-2 text-[9px] uppercase tracking-wider text-[#7c8aa5] hover:text-cyan-300 disabled:opacity-40"
        >
          pin
        </Button>
      </div>
    </div>
  )
}

/** "For every CALL use THIS strategy, for every PUT use THIS one" - the
 * direction analog of PairStrategyPicker above: two single-strategy slots
 * instead of a per-pair map. Either slot can be left on "pool" (the global
 * strategyIds/ensemble/auto-learn pick keeps deciding that side) or pinned
 * to one specific strategy, independent of the other slot. */
function DirectionStrategyPicker({
  strategies,
  value,
  onChange,
}: {
  strategies: StrategyInfo[]
  value: { call?: string; put?: string } | undefined
  onChange: (next: { call?: string; put?: string }) => void
}) {
  const v = value ?? {}
  const setSlot = (side: 'call' | 'put', id: string) => {
    const next = { ...v }
    if (id) next[side] = id
    else delete next[side]
    onChange(next)
  }
  return (
    <div className="mt-2 rounded border border-[#1c2739] bg-[#0b1220] p-2">
      <p className="text-[10px] text-[#c7d2e3]">Per-direction strategy pins</p>
      <p className="mt-0.5 text-[8px] leading-relaxed text-[#3d4c66]">
        Override the pool above by side - e.g. one strategy you trust for CALLs, a different one for PUTs. A pinned
        side ignores the global strategy/ensemble/auto-learn pick entirely and only trades when THAT strategy&apos;s
        own read agrees with the side it&apos;s assigned to; a per-pair pin above still wins over this for any pair it
        covers. A side left on &quot;pool (default)&quot; keeps using the global pick for it - pinning only CALL still
        lets the pool trade PUTs; clear the pool too if you want calls-only, period.
      </p>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="text-[9px] uppercase tracking-wider text-emerald-400">CALL strategy</span>
          <select
            value={v.call ?? ''}
            onChange={(e) => setSlot('call', e.target.value)}
            className="h-7 rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[10px] text-[#e2e8f0] outline-none"
          >
            <option value="">pool (default)</option>
            {strategies.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[9px] uppercase tracking-wider text-rose-400">PUT strategy</span>
          <select
            value={v.put ?? ''}
            onChange={(e) => setSlot('put', e.target.value)}
            className="h-7 rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[10px] text-[#e2e8f0] outline-none"
          >
            <option value="">pool (default)</option>
            {strategies.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  )
}

function WatchlistPicker({
  assets,
  selected,
  onChange,
  nonOptionTickers,
}: {
  assets: AssetRow[]
  selected: string[]
  onChange: (w: string[]) => void
  /** Tickers that cannot trade binary/turbo options on the connected account
   * (CFD-only: payout metadata reports nothing). Rendered dimmed + tagged,
   * clicks refused - the auto-trader only ever fires binary options, so
   * picking one would only manufacture guaranteed broker rejections. The
   * bot editor omits this (bots have a CFD instrument type of their own). */
  nonOptionTickers?: Set<string>
}) {
  const [q, setQ] = useState('')
  const options = useMemo(() => {
    const query = q.trim().toLowerCase()
    const list = query
      ? assets.filter((a) => a.ticker.toLowerCase().includes(query) || a.name.toLowerCase().includes(query))
      : assets
    return list.slice(0, 60)
  }, [assets, q])

  const toggle = (t: string) => {
    if (nonOptionTickers?.has(t)) return
    onChange(selected.includes(t) ? selected.filter((x) => x !== t) : [...selected, t].slice(0, 12))
  }

  return (
    <div>
      {selected.length > 0 && (
        <div className="mb-1 flex flex-wrap gap-1">
          {selected.map((t) => (
            <button
              key={t}
              onClick={() => toggle(t)}
              title={nonOptionTickers?.has(t) ? 'CFD-only on this account - the auto-trader will skip it' : undefined}
              className={`rounded px-1.5 py-px font-mono text-[9px] ${
                nonOptionTickers?.has(t)
                  ? 'bg-amber-500/10 text-amber-300/80 line-through hover:bg-rose-500/20 hover:text-rose-300'
                  : 'bg-cyan-500/15 text-cyan-300 hover:bg-rose-500/20 hover:text-rose-300'
              }`}
            >
              {t} ×
            </button>
          ))}
        </div>
      )}
      <Input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="search instruments…"
        className="h-7 border-[#1c2739] bg-[#0b111c] text-[11px] text-[#e2e8f0] placeholder:text-[#3d4c66]"
      />
      <div className="mt-1 flex max-h-24 flex-wrap gap-1 overflow-y-auto">
        {options.map((a) => {
          const locked = nonOptionTickers?.has(a.ticker) ?? false
          return (
            <button
              key={a.ticker}
              onClick={() => toggle(a.ticker)}
              title={locked ? 'CFD-only on this account - no binary/turbo options, the auto-trader skips it' : undefined}
              className={`rounded px-1.5 py-px font-mono text-[9px] transition-colors ${
                locked
                  ? 'cursor-not-allowed bg-[#0d1420] text-[#3d4c66]'
                  : selected.includes(a.ticker)
                    ? 'bg-cyan-500/25 text-cyan-200'
                    : 'bg-[#101828] text-[#7c8aa5] hover:bg-[#1c2739] hover:text-[#dbe4f0]'
              }`}
            >
              {a.ticker}
              {locked && <span className="ml-0.5 text-[7px] uppercase tracking-wider text-amber-400/60">cfd</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Exact binary/turbo expiry in whole minutes - the IQ set, including 3m and 4m which no chart timeframe provides, so the timeframe dropdown above can never express them. "Auto" clears it and the dropdown applies again. */
const EXPIRY_MIN_CHOICES = [1, 2, 3, 4, 5, 15, 30, 45, 60]
function ExpiryMinutes({ value, onChange }: { value: number | null | undefined; onChange: (v: number | null) => void }) {
  return (
    <div className="mt-1.5">
      <div className="text-[8px] uppercase tracking-wider text-[#3d4c66]">Exact minutes (overrides the dropdown)</div>
      <div className="mt-1 grid grid-cols-5 gap-1">
        <button type="button" onClick={() => onChange(null)} className={`rounded border py-1 text-[10px] font-mono ${!value ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'}`}>Auto</button>
        {EXPIRY_MIN_CHOICES.map((m) => (
          <button key={m} type="button" onClick={() => onChange(m)} className={`rounded border py-1 text-[10px] font-mono ${value === m ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300' : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'}`}>{m >= 60 ? `${m / 60}h` : `${m}m`}</button>
        ))}
      </div>
    </div>
  )
}

/** Small tab strip used inside the three trader config dialogs so a long form is split by topic instead of one scroll. */
/** HOW THIS TRADER FINDS PAIRS - the same three modes Meta Trader uses: every open pair in rotating windows, only pairs the Trading Plan scan rates favourable, or the Signal tab's Best Pairs board. */
function PairFinding({ d, p, defaultBatch, showGuard, pool }: {
  pool?: { size: number; batch: number; mode: string }
  d: { poolMode?: 'all' | 'setups' | 'best'; scanBatch?: number; setupScanSec?: number; setupMinQuality?: number; correlationGuard?: boolean; regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]; regimeTf?: string }
  p: (patch: { poolMode?: 'all' | 'setups' | 'best'; scanBatch?: number; setupScanSec?: number; setupMinQuality?: number; correlationGuard?: boolean; regimeFilter?: ('up' | 'down' | 'range' | 'reverse')[]; regimeTf?: string }) => void
  defaultBatch: number
  showGuard: boolean
}) {
  const mode = d.poolMode ?? 'all'
  const num = (v: string, lo: number, hi: number, fb: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb }
  return (
    <div className="col-span-2 space-y-2 rounded border border-[#1c2739] bg-[#0a101b] p-2">
      <Segmented
        label="How pairs are found"
        options={[
          { v: 'all', label: 'All open pairs' },
          { v: 'setups', label: 'Plan setups' },
          { v: 'best', label: 'Best pairs' },
        ]}
        value={mode}
        onChange={(v) => p({ poolMode: v as 'all' | 'setups' | 'best' })}
      />
      {pool && (
        <p className="font-mono text-[10px] text-cyan-300" title="from the saved settings: pairs this trader may trade right now, and how many it checks each tick">
          pool: {pool.size} pair{pool.size === 1 ? '' : 's'} · batch {pool.batch} · {pool.size <= pool.batch ? 'the whole pool is checked every tick' : `${Math.ceil(pool.size / pool.batch)} ticks to cover it`}
        </p>
      )}
      <p className="text-[8px] leading-relaxed text-[#3d4c66]">
        {mode === 'all'
          ? 'every open pair (inside the feed family / watchlist), visited in shuffled windows so each one gets looked at over successive ticks.'
          : mode === 'setups'
            ? 'only pairs the Trading Plan scan finds in a favourable setup (trend not overextended, away from avoid zones), best first, minus pairs already held and anything that duplicates their exposure. Rescanned every few seconds and right after a trade.'
            : "the Signal tab's Best Pairs board: the Regime scan's best trending / range-edge pairs, each run through the Signal clock, actionable first. The watchlist is ignored in this mode."}
      </p>
      <div className="grid grid-cols-3 gap-2">
        <div>
          <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]" title="pairs evaluated per tick (10-300)">Scan batch</Label>
          <Input type="number" min={10} max={300} value={d.scanBatch ?? defaultBatch} onChange={(e) => p({ scanBatch: num(e.target.value, 10, 300, defaultBatch) })} className="mt-1 h-8 border-[#1c2739] bg-[#101828] font-mono text-[11px] text-[#e2e8f0]" />
        </div>
        <div>
          <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]" title="how often the Trading Plan scan is redone (5-600 s)">Plan rescan (s)</Label>
          <Input type="number" min={5} max={600} disabled={mode !== 'setups'} value={d.setupScanSec ?? 30} onChange={(e) => p({ setupScanSec: num(e.target.value, 5, 600, 30) })} className="mt-1 h-8 border-[#1c2739] bg-[#101828] font-mono text-[11px] text-[#e2e8f0] disabled:opacity-40" />
        </div>
        <div>
          <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]" title="minimum plan-setup quality, 0-100">Min quality</Label>
          <Input type="number" min={0} max={100} disabled={mode !== 'setups'} value={d.setupMinQuality ?? 0} onChange={(e) => p({ setupMinQuality: num(e.target.value, 0, 100, 0) })} className="mt-1 h-8 border-[#1c2739] bg-[#101828] font-mono text-[11px] text-[#e2e8f0] disabled:opacity-40" />
        </div>
      </div>
      <div className="space-y-1">
        <p className="text-[10px] text-[#c7d2e3]">Regime filter</p>
        <div className="flex flex-wrap items-center gap-1">
          {([['up', 'Uptrend'], ['down', 'Downtrend'], ['range', 'Ranging'], ['reverse', 'Reversing']] as const).map(([k, label]) => {
            const on = (d.regimeFilter ?? []).includes(k)
            return (
              <button key={k} type="button" onClick={() => p({ regimeFilter: on ? (d.regimeFilter ?? []).filter((x) => x !== k) : [...(d.regimeFilter ?? []), k] })}
                className={`rounded px-2 py-1 text-[10px] font-bold uppercase tracking-wider ${on ? 'bg-cyan-500/15 text-cyan-300' : 'bg-[#101828] text-[#7c8aa5] hover:text-[#dbe4f0]'}`}>{label}</button>
            )
          })}
          <select value={d.regimeTf ?? ''} onChange={(e) => p({ regimeTf: e.target.value })} disabled={!(d.regimeFilter ?? []).length}
            className="h-7 rounded border border-[#1c2739] bg-[#101828] px-1 font-mono text-[10px] text-[#e2e8f0] disabled:opacity-40">
            <option value="">own timeframe</option>
            {TIMEFRAMES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <p className="text-[8px] leading-relaxed text-[#3d4c66]">{(d.regimeFilter ?? []).length ? 'only pairs whose current regime (Regime tab classifier, last 40 candles) is one of the ticked ones are fed to the strategy; choppy / unreadable pairs are skipped.' : 'off: every pair in the pool is fed to the strategy.'}</p>
      </div>
      {showGuard && (
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-[10px] text-[#c7d2e3]">Correlation guard</p>
            <p className="text-[8px] leading-relaxed text-[#3d4c66]">won&apos;t open a 2nd position in a pair correlated with one already open</p>
          </div>
          <Switch checked={d.correlationGuard ?? true} onCheckedChange={(v) => p({ correlationGuard: v })} />
        </div>
      )}
    </div>
  )
}

function DialogTabs({ tabs, value, onChange }: { tabs: [string, string][]; value: string; onChange: (k: string) => void }) {
  return (
    <div className="sticky top-0 z-10 col-span-2 -mx-1 flex flex-wrap gap-1 border-b border-[#1c2739] bg-[#0b111c] px-1 pb-1.5 pt-1">
      {tabs.map(([k, label]) => (
        <button
          key={k}
          type="button"
          onClick={() => onChange(k)}
          className={`rounded px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider transition-colors ${
            value === k ? 'bg-cyan-500/15 text-cyan-300' : 'text-[#7c8aa5] hover:bg-[#101828] hover:text-[#dbe4f0]'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

function Segmented({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: { v: string; label: string }[]
  value: string
  onChange: (v: string) => void
}) {
  return (
    <div>
      <Label className="mb-1 text-[9px] uppercase tracking-wider text-[#4b5a72]">{label}</Label>
      <div className="grid grid-cols-3 gap-0.5 rounded bg-[#101828] p-0.5">
        {options.map((o) => (
          <button
            key={o.v}
            onClick={() => onChange(o.v)}
            className={`rounded py-1 text-[9px] font-bold uppercase tracking-wide transition-colors ${
              value === o.v ? 'bg-[#1c2739] text-cyan-300' : 'text-[#4b5a72] hover:text-[#aab6cc]'
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function NumField({ label, value, onChange, step }: { label: string; value: number; onChange: (v: number) => void; step?: number }) {
  return (
    <div>
      <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">{label}</Label>
      <Input
        type="number"
        step={step}
        value={String(value)}
        onChange={(e) => onChange(Number(e.target.value.replace(/[^0-9.]/g, '')) || 0)}
        className="h-8 border-[#1c2739] bg-[#101828] text-right text-[12px] text-[#e2e8f0]"
      />
    </div>
  )
}

// ---------- auto-trader strip + config editor ----------

/** Fallback draft before the first /mode poll lands (mirrors kernel defaults). */
const DEFAULT_AUTOTRADER_UI: AutoTraderConfig = {
  enabled: true,
  signalSource: 'chartsignals',
  tf: '1m',
  stake: 10,
  minScore: 60,
  minConfidence: 55,
  cointegrationZEntry: 1.5,
  cointegrationMaxHalfLife: 80,
  triangulationZEntry: 1.5,
  direction: 'both',
  maxOpen: 3,
  cooldownSec: 180,
  paceSec: 45,
  dailyProfitTarget: 0,
  dailyLossLimit: 0,
  watchlist: [],
  marketScope: 'all',
  minPayoutPct: 70,
  volGate: 'off',
}

function AutoTraderStrip({
  at,
  mode,
  onConfigure,
  onRestart,
  onToggle,
}: {
  at: OsModeStatus['autotrader']
  mode: OsModeStatus['mode']
  onConfigure: () => void
  onRestart: () => void
  onToggle: (next: boolean) => void
}) {
  const state =
    mode === 'auto' && at.config.enabled
      ? { label: 'ARMED · trading', cls: 'border-amber-500/50 bg-amber-500/10 text-amber-300', dot: 'animate-pulse bg-amber-400' }
      : mode === 'auto'
        ? { label: 'off', cls: 'border-[#1c2739] bg-[#101828] text-[#4b5a72]', dot: 'bg-[#2a3850]' }
        : { label: 'standby · human mode', cls: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300', dot: 'bg-cyan-500' }
  const closed = at.trades
  const wins = at.wins
  const wr = closed ? Math.round((wins / closed) * 100) : null
  return (
    <div className="shrink-0 rounded border border-[#1c2739] bg-[#0d1420] px-2.5 py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-[#7c8aa5]">auto-trader</span>
        <span className={`flex items-center gap-1.5 rounded border px-1.5 py-px font-mono text-[8px] font-bold uppercase tracking-wider ${state.cls}`}>
          <span className={`h-1 w-1 rounded-full ${state.dot}`} />
          {state.label}
        </span>
        <span className="font-mono text-[9px] text-[#4b5a72]">
          {at.config.signalSource === 'cointegration'
            ? `COINT·|z|≥${at.config.cointegrationZEntry}·HL≤${at.config.cointegrationMaxHalfLife}b`
            : at.config.signalSource === 'triangulation'
              ? `TRI·|z|≥${at.config.triangulationZEntry}`
              : at.config.signalSource === 'adx-pattern-bias'
                ? `ADX+PAT·composite≥3.5`
                : at.config.signalSource === 'pair-signal'
                  ? `PAIR-SIG·composite≥3.5+HA/Δ`
                  : at.config.signalSource === 'shock-pressure'
                  ? `SHOCK+PRES·composite≥3.5`
                  : at.config.signalSource === 'poc-triple-confirm'
                  ? `POC·3/3+IB`
                  : at.config.signalSource === 'chartsignals'
                    ? `CHART-SIG·agree≥4`
                    : at.config.signalSource === 'leadlag'
                      ? `LEAD-LAG·4 groups·corr≥0.35`
                      : at.config.signalSource === 'oracle-fusion'
                      ? `ORACLE·conf≥${at.config.minConfidence}·edge≥${at.config.minScore}pp`
                      : at.config.signalSource === 'tempo'
                      ? `TEMPO·1shot/10bars·conv${at.config.minConfidence}/${at.config.minScore}`
                      : at.config.signalSource === 'accute'
                      ? `ACCUTE·3-way agree·ADX+TEMPO+ORACLE`
                      : at.config.signalSource === 'strategy'
                      ? (() => {
                          const ids = at.config.strategyIds?.length ? at.config.strategyIds : at.config.strategyId ? [at.config.strategyId] : []
                          return ids.length === 0
                            ? 'STRAT·none picked'
                            : ids.length === 1
                              ? `STRAT·${ids[0]}`
                              : at.config.strategyPickMode === 'best'
                                ? `AUTO-LEARN·${ids.length}`
                                : `ENSEMBLE·${ids.length}≥${at.config.minConfidence}%`
                        })()
                      : at.config.signalSource === 'meta-strategy'
                      ? `META·${at.config.metaStrategyId ?? 'none picked'}`
                      : `score ≥${at.config.minScore}`}
          {' · '}{at.config.tf} ·{' '}
          {at.config.stakePlan ? `compound seed $${at.config.stakePlan.base}` : `$${at.config.stake}`} · max {at.config.maxOpen}
          {at.config.marketScope === 'real' && <span className="text-emerald-400/80"> · REAL only</span>}
          {at.config.marketScope === 'otc' && <span className="text-violet-400/80"> · OTC only</span>}
          {(at.config.minPayoutPct ?? 0) > 0 && <span className="text-emerald-400/80"> · PAY≥{at.config.minPayoutPct}%</span>}
          {at.config.volGate === 'avoid-volatile' && <span className="text-amber-400/80"> · vol-gate</span>}
          {at.config.signalSource === 'strategy' && (() => {
            const ds = at.config.directionStrategy
            const pinCount = Object.keys(at.config.pairStrategy ?? {}).length
            const tags: string[] = []
            if (ds?.call && ds?.put) tags.push(`CALL→${ds.call}/PUT→${ds.put}`)
            else if (ds?.call) tags.push(`CALL→${ds.call}`)
            else if (ds?.put) tags.push(`PUT→${ds.put}`)
            if (pinCount) tags.push(`${pinCount} pair pin${pinCount > 1 ? 's' : ''}`)
            return tags.length ? <span className="text-cyan-400/70"> · {tags.join(' · ')}</span> : null
          })()}
        </span>
        <span className="ml-auto font-mono text-[9px] text-[#4b5a72]">
          {closed}t{wr !== null ? ` · ${wr}% wr` : ''} ·{' '}
          <span className={at.pnlToday >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
            {at.pnlToday >= 0 ? '+' : ''}
            {fmtMoney(at.pnlToday)} today
          </span>
          {at.openCount > 0 && <span className="text-[#aab6cc]"> · {at.openCount} open</span>}
        </span>
        <Button
          size="sm"
          onClick={() => onToggle(!at.config.enabled)}
          title={at.config.enabled ? 'Stop: disarm this trader (open trades finish)' : 'Start: arm this trader'}
          className={`h-5 rounded px-2 text-[9px] font-bold uppercase tracking-wider ${at.config.enabled ? 'bg-rose-500/15 text-rose-300 hover:bg-rose-500/25' : 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'}`}
        >
          {at.config.enabled ? 'Stop' : 'Start'}
        </Button>
        <Button
          size="sm"
          onClick={onConfigure}
          className="h-5 rounded bg-[#1c2739] px-2 text-[9px] font-bold uppercase tracking-wider text-[#aab6cc] hover:bg-[#243352] hover:text-cyan-300"
        >
          Configure
        </Button>
      </div>
      {(at.lastAction || at.lastRejection) && (
        <p className="mt-0.5 truncate font-mono text-[8px] text-[#3d4c66]">
          {/* title carries the full line - the fresh-edge "why now" suffix
              makes it longer than the truncated strip row can show */}
          {at.lastAction && <span title={at.lastAction}>last: {at.lastAction}</span>}
          {at.lastRejection && <span className="text-amber-500/70"> · standing down: {at.lastRejection}</span>}
        </p>
      )}
      {/* edge-memory row: the already-true conditions this source is refusing
          to act on. The operator-facing half of "act on conditions that JUST
          became true" - what is held, since when, and why (armed into it vs
          consumed by an executed trade). */}
      {at.active && at.edges && <EdgeMemoryRow edges={at.edges} nowSec={Date.now() / 1000} />}
      {at.config.stakePlan && at.config.planState?.halted && (
        <div className="mt-1 flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/5 px-1.5 py-1">
          <span className="font-mono text-[8px] text-amber-300">
            compound cycle {at.config.planState.complete ? 'COMPLETE' : 'ended on a loss'} - standing down until restarted
          </span>
          <Button
            size="sm"
            onClick={onRestart}
            className="h-5 shrink-0 rounded bg-amber-500/15 px-2 text-[9px] font-bold uppercase tracking-wider text-amber-300 hover:bg-amber-500/25"
          >
            Restart cycle
          </Button>
        </div>
      )}
    </div>
  )
}

/** "sweep · 8s ago · pool 5 · evaluated 5 · with signal 0": what the trader's last scan of its pairs actually did - the answer to "why is it not trading" */
function SweepLine({ diag: dg, nowSec }: { diag?: SweepDiag | null; nowSec: number }) {
  const warn = dg && (dg.evaluated === 0 || dg.scriptErrors > 0 || dg.thrown > 0 || dg.note)
  return (
    <span className={`mt-0.5 block w-full font-mono text-[8px] ${warn ? 'text-amber-300' : 'text-[#4b5a72]'}`} title="what the last sweep of your strategy actually did">
      sweep · {dg ? `${Math.max(0, Math.round(nowSec - dg.ts))}s ago · pool ${dg.pool} · evaluated ${dg.evaluated} · with signal ${dg.signals}${dg.noLive ? ` · no live candle ${dg.noLive}` : ''}${dg.stale ? ` · waiting for live candles ${dg.stale}` : ''}${dg.scriptErrors ? ` · script errors ${dg.scriptErrors}` : ''}${dg.thrown ? ` · crashed ${dg.thrown}` : ''}${dg.note ? ` · ${dg.note}` : ''}${dg.funnel ? ` · pool: ${dg.funnel}` : ''}${dg.firstError ? ` · first: ${dg.firstError}` : ''}` : 'no sweep has run yet'}
    </span>
  )
}

/** The auto-trader's edge memory, operator-facing: the already-true
 * conditions this source is refusing to trade, since when, and whether the
 * hold came from arming into them (backfill) or from consuming them with an
 * executed trade. 'strategy' keeps no memory - its votes are phase-gated at
 * the eval itself (entered/flip only), so there is nothing to list. */
function EdgeMemoryRow({
  edges,
  nowSec,
}: {
  edges: NonNullable<OsModeStatus['autotrader']['edges']>
  nowSec: number
}) {
  const age = (since: number) => {
    const s = Math.max(0, Math.round(nowSec - since))
    if (s < 90) return `${s}s`
    const m = Math.round(s / 60)
    if (m < 90) return `${m}m`
    return `${Math.round(m / 60)}h`
  }
  if (edges.source === 'strategy') {
    return (
      <p className="mt-0.5 font-mono text-[8px] text-[#3d4c66]">
        <span className="font-bold uppercase tracking-wider text-[#4b5a72]">edges</span> · votes phase-gated at the eval
        (entered/flip only) · no hold memory
      </p>
    )
  }
  const rows = edges.held
  const dg = edges.diag
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[8px]">
      {edges.source === 'meta-strategy' && <SweepLine diag={dg} nowSec={nowSec} />}
      <span className="font-bold uppercase tracking-wider text-[#4b5a72]">edges</span>
      {edges.cold ? (
        <span
          className="rounded border border-amber-500/40 bg-amber-500/10 px-1 py-px text-amber-300"
          title="first sweep after arming hasn't run yet - it records what already qualifies and trades none of it"
        >
          backfilling · first sweep records, never trades
        </span>
      ) : rows.length === 0 ? (
        <span
          className="text-[#4b5a72]"
          title="nothing is held - the next condition to cross this source's gates can trade immediately"
        >
          no held edges · fresh qualifiers can trade
        </span>
      ) : (
        <>
          {rows.slice(0, 6).map((h) => (
            <span
              key={`${h.asset}:${h.dir}`}
              className={`rounded border px-1 py-px ${
                h.origin === 'executed'
                  ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-300/90'
                  : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
              }`}
              title={
                h.origin === 'executed'
                  ? `${h.asset} ${h.dir}: a placed trade consumed this edge - held until the condition lapses (cooldown expiry cannot re-enter it)`
                  : `${h.asset} ${h.dir}: already qualifying when the trader armed - held until it lapses, then it trades as a fresh edge`
              }
            >
              {h.asset} {h.dir === 'call' ? '▲' : '▼'} {h.origin === 'executed' ? 'exec' : 'arm'} {age(h.since)}
            </span>
          ))}
          {rows.length > 6 && (
            <span
              className="text-[#4b5a72]"
              title={rows
                .slice(6)
                .map((h) => `${h.asset} ${h.dir} ${h.origin === 'executed' ? 'exec' : 'arm'} ${age(h.since)}`)
                .join(', ')}
            >
              +{rows.length - 6} more
            </span>
          )}
        </>
      )}
    </div>
  )
}

function AutoTraderDialog({
  open,
  onOpenChange,
  config,
  assets,
  strategies,
  onSave,
  pool,
}: {
  pool?: { size: number; batch: number; mode: string }
  open: boolean
  onOpenChange: (o: boolean) => void
  config: AutoTraderConfig
  assets: AssetRow[]
  strategies: StrategyInfo[]
  onSave: (patch: Partial<AutoTraderConfig>) => Promise<void>
}) {
  const [d, setD] = useState<AutoTraderConfig>(config)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<string>('market')
  const p = (patch: Partial<AutoTraderConfig>) => setD((prev) => ({ ...prev, ...patch }))
  // OTC Guard policy: a separate backend config (plugins/otcguard.ts), not
  // part of AutoTraderConfig - same "fetch on mount, save immediately on
  // change" convention as the panel's research-gate toggle above (an
  // independent global switch, not something batched into "Save config").
  const [otc, setOtc] = useState<OtcConfig | null>(null)
  const [otcBusy, setOtcBusy] = useState(false)
  useEffect(() => {
    let alive = true
    getOtcConfig()
      .then((res) => {
        if (alive && res.ok) setOtc(res.config)
      })
      .catch(() => {
        // OTC guard status is informational only - leave it null (unknown)
      })
    return () => {
      alive = false
    }
  }, [])
  // Meta-strategy library (the "META" source's own saved panel-combinator
  // specs, built/edited in the Meta-Strategy tab) - fetched here the same
  // "load on mount, informational if it fails" way the OTC config above is,
  // since this dialog only needs to let the operator PICK an already-saved
  // spec, not build one.
  const [metaStrategies, setMetaStrategies] = useState<MetaStrategySpec[]>([])
  useEffect(() => {
    let alive = true
    getMetaStrategies()
      .then((res) => {
        if (alive) setMetaStrategies(res.strategies)
      })
      .catch(() => {
        // picker just shows an empty list - the Meta-Strategy tab is the source of truth
      })
    return () => {
      alive = false
    }
  }, [])
  const setOtcPolicy = async (policy: OtcPolicy) => {
    if (!otc || otcBusy || otc.policy === policy) return
    setOtcBusy(true)
    try {
      const res = await setOtcConfig({ policy })
      if (res.ok) setOtc(res.config)
    } catch {
      // leave the last known policy showing rather than guessing
    } finally {
      setOtcBusy(false)
    }
  }
  // SINGLE vs POOL strategy selection. SINGLE = exactly one strategy runs
  // every non-pinned pair (picking one replaces the last - what the picker
  // always should have done; the old toggle-many picker silently turned a
  // second click into an ENSEMBLE vote). POOL = the multi-member ensemble /
  // auto-learn / auto-discover machinery. Derived once at open from the
  // saved config (the dialog remounts on open via key={String(atOpen)}).
  const savedPicks = config.strategyIds?.length ? config.strategyIds : config.strategyId ? [config.strategyId] : []
  const [selMode, setSelMode] = useState<'single' | 'pool'>(savedPicks.length > 1 || config.autoDiscover ? 'pool' : 'single')
  // Tickers the connected account can't trade as options (IQ payout metadata
  // reports no binary/turbo payout = margin CFD-only). Sim-mode rows always
  // carry a payout, so this stays empty on paper accounts.
  const nonOptionTickers = useMemo(() => new Set(assets.filter((a) => a.payout === null).map((a) => a.ticker)), [assets])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-md overflow-y-auto border-[#1c2739] bg-[#0b111c] text-[#dbe4f0]">
        <DialogHeader>
          <DialogTitle className="text-[14px] tracking-wider">AUTO-TRADER</DialogTitle>
          <DialogDescription className="text-[11px] text-[#7c8aa5]">
            The OS acting as its own trader: takes the strongest signal as 1-bar binary options - the chart-type vote
            engine, intermarket lead-lag, pairs cointegration, FX triangulation, ADX/DI + pattern bias, shock +
            pressure, or one
            specific strategy picked from the Strategy Lab / AI Lab catalog. Only ever trades while the
            OS is in NO-HUMAN mode. Sentinel + risk limits still govern every order.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="col-span-2 flex items-center justify-between rounded border border-[#1c2739] bg-[#101828] px-2.5 py-2">
            <div>
              <div className="text-[11px] font-semibold text-[#e2e8f0]">Enabled</div>
              <div className="text-[9px] text-[#4b5a72]">armed for the next NO-HUMAN session</div>
            </div>
            <Switch checked={d.enabled} onCheckedChange={(v) => p({ enabled: v })} />
          </div>

          <DialogTabs tabs={[["market", "Market"], ["signal", "Signal"], ["pairs", "Pairs"], ["trade", "Trade"], ["guards", "Guards"]]} value={tab} onChange={setTab} />
          {tab === 'market' && (
            <>
          {/* ---------- MARKET ---------- */}
          <div className="col-span-2 mt-1 flex items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-cyan-400/80">Market</span>
            <span className="h-px flex-1 bg-[#1c2739]" />
          </div>
          <Segmented
            label="Feed family"
            options={[
              { v: 'all', label: 'All' },
              { v: 'real', label: 'Real only' },
              { v: 'otc', label: 'OTC only' },
            ]}
            value={d.marketScope ?? 'all'}
            onChange={(v) => p({ marketScope: v as AutoTraderConfig['marketScope'] })}
          />
          <div className="self-end text-[8px] leading-relaxed text-[#3d4c66]">
            {d.marketScope === 'real'
              ? 'REAL exchange-traded feeds only - every -OTC ticker is skipped. Signals, validations and pins earned on real charts stay on real charts.'
              : d.marketScope === 'otc'
                ? 'Broker-generated -OTC feeds only - no real pair can fire. The OTC placebo defense still applies on top.'
                : 'No separation: real and -OTC pairs both trade. Split them if a config built for one family should never fire on the other.'}
          </div>
          <p className="col-span-2 rounded border border-[#1c2739] bg-[#0b1220] px-2 py-1.5 text-[8px] leading-relaxed text-[#3d4c66]">
            Binary options only, always: the auto-trader fires 1-bar binary trades, so instruments the connected
            account can&apos;t take options on (margin CFDs - most stocks/indices) are skipped before any evaluation -
            no more &quot;not a turbo/binary/digital instrument&quot; rejection spam. {nonOptionTickers.size > 0 && `${nonOptionTickers.size} instrument(s) on this account are CFD-only.`}
          </p>

          {/* ---------- OTC GUARD ---------- */}
          <div className="col-span-2 mt-1 flex items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-violet-400/80">OTC Guard</span>
            <span className="h-px flex-1 bg-[#1c2739]" />
          </div>
          <div className="col-span-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Policy</Label>
            <div className="flex overflow-hidden rounded border border-[#1c2739]">
              {(
                [
                  ['enforce', 'Enforce'],
                  ['warn', 'Warn'],
                  ['off', 'Off'],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  disabled={!otc || otcBusy}
                  onClick={() => setOtcPolicy(v)}
                  className={`flex-1 px-1.5 py-1.5 font-mono text-[10px] uppercase tracking-wider transition-colors disabled:opacity-50 ${
                    otc?.policy === v ? 'bg-violet-500/20 text-violet-300' : 'text-[#4b5a72] hover:text-[#aab6cc]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              {otc === null
                ? 'loading OTC guard status…'
                : otc.policy === 'enforce'
                  ? 'Enforce blocks trades on OTC pairs the guard can\'t confirm have real edge over a synthetic placebo (run /otc_defense_run, or let the copilot run it) - the strictest, safest setting.'
                  : otc.policy === 'warn'
                    ? 'Warn logs a placebo-test warning on every OTC trade but still lets it through - visibility without the block.'
                    : 'Off disables the OTC placebo check entirely - OTC pairs trade on raw TA signals with no defense against generator-driven noise.'}
            </p>
          </div>

            </>
          )}
          {tab === 'signal' && (
            <>
          {/* ---------- SIGNAL ---------- */}
          <div className="col-span-2 mt-1 flex items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-cyan-400/80">Signal</span>
            <span className="h-px flex-1 bg-[#1c2739]" />
          </div>
          <div className="col-span-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Signal source</Label>
            <div
              className="flex gap-px overflow-x-auto rounded border border-[#1c2739] [scrollbar-color:#2a3850_#0b111c] [scrollbar-width:thin] [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[#2a3850] [&::-webkit-scrollbar-track]:bg-[#0b111c]"
            >
              {(
                [
                  ['chartsignals', 'Chart-signals'],
                  ['leadlag', 'Lead-Lag'],
                  ['cointegration', 'Cointegration'],
                  ['triangulation', 'Triangulation'],
                  ['adx-pattern-bias', 'ADX/DI+Pattern'],
                  ['pair-signal', 'Pair Signal'],
                  ['shock-pressure', 'Shock+Pressure'],
                  ['poc-triple-confirm', 'POC Triple-Confirm'],
                  ['oracle-fusion', 'Oracle Fusion'],
                  ['tempo', 'Tempo 1-Shot'],
                  ['accute', 'Accute'],
                  ['strategy', 'Strategy'],
                  ['meta-strategy', 'Meta-Strategy'],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => p({ signalSource: v })}
                  className={`shrink-0 whitespace-nowrap px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider transition-colors ${
                    d.signalSource === v ? 'bg-cyan-500/20 text-cyan-300' : 'text-[#4b5a72] hover:text-[#aab6cc]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              {d.signalSource === 'chartsignals'
                ? 'the chart-type vote engine (renko/point-and-figure/range/tick/footprint/Heikin-Ashi/candle, grouped into 5 independent families since renko/range/P&F are the same ATR-threshold signal computed 3 ways) that also feeds the Signal Panel - CALL/PUT follows whichever side a qualifying majority of those families agree on, with a stricter agreement floor than the panel\'s own (≥3 of 5 families, not just 2) as extra margin above the correlated-vote safety floor'
                : d.signalSource === 'leadlag'
                  ? 'intermarket, not technical: sweeps 4 liquidity/macro leader groups (EURUSD→major crosses, XAUUSD→silver/platinum/palladium, BTCUSD→crypto alts, oil→CAD pairs), fitting a rolling cross-correlation between each leader\'s returns and its followers\' returns across lags 0-10 bars, then firing only when the winning lag is both strongly correlated (|corr|≥0.35) AND the leader\'s own move there is itself unusual (|z|≥1) - the "shock ripples outward from the group leader" read, with no signal on ordinary chop'
                  : d.signalSource === 'cointegration'
                    ? 'pairs trading on PRICE LEVELS, not returns: Engle-Granger-fits a rolling hedge ratio between each leader/follower pair (same roster lead-lag uses) and fades the implied spread when it is stretched far enough from its own fitted equilibrium - only when that equilibrium is itself statistically real (R²/t-stat gates) and reverts fast enough to be tradeable (half-life cap)'
                    : d.signalSource === 'triangulation'
                      ? 'FX triangular arbitrage: for every closed triangle among open forex pairs, compares the actual cross rate to its synthetic value (the product of the other two legs) and fades the gap when that basis is unusually stretched against its own recent history'
                      : d.signalSource === 'adx-pattern-bias'
                        ? 'combines ADX/DI trend strength+direction with recent candlestick pattern bias into one agreement-gated composite - trades only when both reads agree in direction and the composite clears its qualify bar'
                        : d.signalSource === 'pair-signal'
                          ? 'the Pair Signal panel\'s own read, as an auto-trader source: the same agreement-gated ADX/DI + pattern bias composite as ADX/DI+Pattern, with the identical pattern detectors also run against the Heikin Ashi transform of the series and the trailing per-candle buy/sell delta (footprint.ts CLV-proxy) layered on as score/confidence adjustments and ranking tie-breakers - qualification still gates on the base composite alone'
                          : d.signalSource === 'shock-pressure'
                          ? 'combines a sudden ATR-normalized "shock" on the latest bar with net buy/sell pressure built up over the prior few bars (candle-level CLV approximation, no real order book) into one agreement-gated composite - trades only when a real shock just happened and the pressure already building agrees with its direction'
                          : d.signalSource === 'poc-triple-confirm'
                            ? 'triple-confirmation: top candle pattern reliability 3/3, top Heikin-Ashi pattern reliability 3/3 agreeing in the same direction, AND price pushed outside both the TPO value area and the Initial Balance in that direction (POC-relative) - all three must agree before it qualifies, run standalone with its own fresh-edge gating so it doesn\'t fire repeatedly while the condition holds'
                          : d.signalSource === 'oracle-fusion'
                        ? 'the Next-Candle Oracle\'s multi-model fused next-bar read, swept across the WHOLE open universe (the same board the Next Global panel renders, one fused prediction per pair on the signal tf, shared kernel-side cache). The fusion\'s calibrated confidence - already tightened by the oracle\'s own recent hit rate on that exact pair - must clear Min confidence, AND the fused pUp must lean far enough from the coin flip (|pUp-0.5| in percentage points clears Min |score|) before the fresh edge is acted on; among qualifying pairs it ranks exactly like the Next Global board: confidence × distance-from-coin-flip'
                          : d.signalSource === 'tempo'
                        ? 'the patience engine: every 10-bar window is a hunting license for exactly ONE shot per pair - the bar whose fused oracle conviction is surest. An optimal-stopping rule on the pair\'s OWN window-max rhythm decides when to spend the license (early bars must beat the pair\'s typical window best scaled by the bars still to come; the last bar only needs the absolute floor), so on 1m it trades at most 6 times an hour, on 2m 3 times - expiry is always 1 bar of the signal tf (leave expiryTf unset). Min confidence gates the calibrated fusion confidence, Min |score| gates the pp lean off the coin flip. Scanning the Tempo panels never spends a license - only this trader claims shots, one per window, first claim wins'
                          : d.signalSource === 'accute'
                        ? 'triple-confluence confirmation: fires ONLY when ADX/DI+Pattern Bias qualifies, Tempo is ACTIVELY FIRING this bar (not merely leaning a direction - its one-shot-per-window stopping rule has to actually clear), and the Next-Candle Oracle fusion clears its confidence floor, all three agreeing on direction. Placing a trade atomically claims the same shared Tempo window license the Tempo source itself claims, so the two can never double-spend one pair\'s window. Deliberately the rarest source here - expect very few trades, each backed by three independent engines'
                          : d.signalSource === 'strategy'
                        ? 'one specific strategy picked below, or several combined - as a vote (ENSEMBLE) or an AUTO-LEARN pool that trades whichever member is proven best per pair - the same strategyId an autopilot bot would use (a builtin strategy, or an AI Lab-learned "(Lab)" spec), not pinned to one bot\'s watchlist'
                        : d.signalSource === 'meta-strategy'
                        ? 'trades a saved panel-combinator spec (built in the Meta-Strategy tab) directly off the panels\' own current verdicts - e.g. "Oracle call AND HMA/ROC/Bull-Bear call AND Accute call AND Renko call" - instead of recomputing anything from raw candles. Pick which saved spec to trade below'
                        : ''}
            </p>
          </div>

          {/* source-specific thresholds live with the source that uses them */}
          {d.signalSource === 'cointegration' && (
            <>
              <NumField label="Spread entry |z| (σ)" value={d.cointegrationZEntry} onChange={(v) => p({ cointegrationZEntry: v })} step={0.1} />
              <NumField label="Max half-life (bars)" value={d.cointegrationMaxHalfLife} onChange={(v) => p({ cointegrationMaxHalfLife: v })} />
            </>
          )}
          {d.signalSource === 'triangulation' && <NumField label="Basis entry |z| (σ)" value={d.triangulationZEntry} onChange={(v) => p({ triangulationZEntry: v })} step={0.1} />}
          {d.signalSource !== 'strategy' && <NumField label="Min confidence" value={d.minConfidence} onChange={(v) => p({ minConfidence: v })} />}
          {d.signalSource !== 'strategy' && <NumField label="Min |score|" value={d.minScore} onChange={(v) => p({ minScore: v })} />}

          {d.signalSource === 'strategy' && (() => {
            const picked = d.strategyIds?.length ? d.strategyIds : d.strategyId ? [d.strategyId] : []
            const isPool = picked.length > 1
            const pickMode = d.strategyPickMode ?? 'ensemble'
            const only = picked.length === 1 ? strategies.find((s) => s.id === picked[0]) : undefined
            return (
              <div className="col-span-2">
                <Segmented
                  label="Selection mode"
                  options={[
                    { v: 'single', label: 'Single strategy' },
                    { v: 'pool', label: 'Pool (combine)' },
                  ]}
                  value={selMode}
                  onChange={(v) => {
                    if (v === 'single') {
                      // ONE strategy: truncate any pool to the first pick and
                      // kill auto-discover (it is a pool concept - it would
                      // silently re-widen a "single" pick to the full catalog)
                      setSelMode('single')
                      p({ strategyIds: picked.slice(0, 1), strategyId: picked[0], autoDiscover: false })
                    } else {
                      setSelMode('pool')
                    }
                  }}
                />
                <div className="mt-1.5">
                  <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">
                    {selMode === 'single'
                      ? 'Strategy - picking one deselects the last'
                      : `Strategy pool${picked.length ? ` (${picked.length} picked)` : ' - search to add, pick 2+ to combine'}`}
                  </Label>
                  <StrategyPicker
                    strategies={strategies}
                    selected={picked}
                    singleSelect={selMode === 'single'}
                    onChange={(ids) => p({ strategyIds: ids, strategyId: ids[0] })}
                  />
                </div>
                {picked.length === 0 && !d.autoDiscover && (
                  <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                    {selMode === 'single'
                      ? 'no strategy picked yet - the auto-trader stands aside until you pick one (pair/direction pins below can still trade on their own).'
                      : 'nothing picked yet - the auto-trader stands aside until at least one strategy is selected, or turn on auto-discover below to let it find its own.'}
                  </p>
                )}
                {selMode === 'single' && picked.length === 1 && (
                  <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                    SINGLE: &quot;{strategies.find((s) => s.id === picked[0])?.name ?? picked[0]}&quot; runs every pair the pins below
                    don&apos;t claim. Switch to Pool to combine several strategies instead.
                  </p>
                )}
                {selMode === 'pool' && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded border border-[#1c2739] bg-[#0b1220] p-2">
                  <div>
                    <p className="text-[10px] text-[#c7d2e3]">Auto-discover (full catalog + AI Lab mining)</p>
                    <p className="text-[8px] leading-relaxed text-[#3d4c66]">
                      ranks the ENTIRE builtin strategy catalog and every AI Lab spec per pair, and periodically mines a new AI
                      Lab spec for pairs that do not have one yet - no manual picks needed, though any picked above are
                      included too. Heavier: evaluates the full catalog every tick.
                    </p>
                  </div>
                  <Switch
                    checked={d.autoDiscover ?? false}
                    onCheckedChange={(v) => p(v ? { autoDiscover: true, strategyPickMode: 'best' } : { autoDiscover: false })}
                  />
                </div>
                )}
                <PairStrategyPicker
                  assets={assets}
                  strategies={strategies}
                  value={d.pairStrategy}
                  onChange={(next) => p({ pairStrategy: next })}
                  watchlist={d.watchlist}
                  watchlistMode={d.watchlistMode ?? 'only'}
                  nonOptionTickers={nonOptionTickers}
                />
                <DirectionStrategyPicker strategies={strategies} value={d.directionStrategy} onChange={(next) => p({ directionStrategy: next })} />
                {only && (
                  <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                    {only.description || `trades "${only.name}" on every open pair (respecting the watchlist below, if set)`}
                  </p>
                )}
                {isPool && (
                  <>
                    <Segmented
                      label="Combine as"
                      options={[
                        { v: 'ensemble', label: 'Ensemble (vote)' },
                        { v: 'best', label: 'Auto-learn (best per pair)' },
                      ]}
                      value={pickMode}
                      onChange={(v) => p({ strategyPickMode: v as 'ensemble' | 'best' })}
                    />
                    {pickMode === 'best' ? (
                      <p className="col-span-2 mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                        auto-learn: on every pair, each of the {picked.length} picked strategies fires independently and the
                        auto-trader reads ITS OWN settled-trade record for that exact pair (the same proven-record math the
                        adaptive gate already uses) - whichever member has the strongest proven win rate there gets traded,
                        so over time a pair naturally ends up run by whichever of your picks actually works on it. A member
                        with no record yet on a pair falls back to its raw signal score, so every member keeps getting a
                        turn until it has something to learn from. Every trade is tagged with the specific member that
                        fired, never a combined label, so each one builds its own clean per-pair record.
                      </p>
                    ) : (
                      <p className="col-span-2 mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                        every member strategy votes CALL/PUT/none on each pair; the majority direction wins (a tie skips the pair) -
                        trades only when {d.minConfidence}% or more of the {picked.length} members agree.
                      </p>
                    )}
                    {pickMode === 'ensemble' && (
                      <NumField
                        label="Min agreement % (ensemble)"
                        value={d.minConfidence}
                        onChange={(v) => p({ minConfidence: Math.min(100, Math.max(1, v)) })}
                      />
                    )}
                  </>
                )}
                {picked
                  .map((id) => strategies.find((s) => s.id === id))
                  .filter((s): s is StrategyInfo => Boolean(s) && s!.params.length > 0)
                  .map((s) => (
                    <div key={s.id} className="col-span-2 rounded border border-[#1c2739] bg-[#101828] p-2">
                      <div className="mb-1.5 text-[9px] uppercase tracking-wider text-[#4b5a72]">{s.name} parameters</div>
                      <div className="grid grid-cols-2 gap-2">
                        {s.params.map((prm) => (
                          <div key={prm.key}>
                            <div className="mb-0.5 truncate text-[9px] text-[#4b5a72]">{prm.label}</div>
                            {prm.type === 'select' ? (
                              <select
                                value={String(d.strategyParams?.[s.id]?.[prm.key] ?? prm.default)}
                                onChange={(e) => {
                                  const next = { ...(d.strategyParams ?? {}) }
                                  next[s.id] = { ...(next[s.id] ?? {}), [prm.key]: e.target.value }
                                  p({ strategyParams: next })
                                }}
                                className="h-7 w-full rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[11px] text-[#e2e8f0] outline-none"
                              >
                                {(prm.options ?? []).map((o) => (
                                  <option key={o.value} value={o.value}>
                                    {o.label}
                                  </option>
                                ))}
                              </select>
                            ) : prm.type === 'text' ? (
                              <Input
                                value={String(d.strategyParams?.[s.id]?.[prm.key] ?? prm.default)}
                                onChange={(e) => {
                                  const next = { ...(d.strategyParams ?? {}) }
                                  const forId = { ...(next[s.id] ?? {}) }
                                  if (e.target.value.trim() === '') delete forId[prm.key]
                                  else forId[prm.key] = e.target.value
                                  next[s.id] = forId
                                  p({ strategyParams: next })
                                }}
                                placeholder={String(prm.default)}
                                className="h-7 border-[#1c2739] bg-[#0b111c] text-[11px] text-[#e2e8f0]"
                              />
                            ) : (
                              <Input
                                value={String(d.strategyParams?.[s.id]?.[prm.key] ?? prm.default)}
                                onChange={(e) => {
                                  const raw = e.target.value.replace(/[^0-9.\-]/g, '')
                                  const next = { ...(d.strategyParams ?? {}) }
                                  const forId = { ...(next[s.id] ?? {}) }
                                  if (raw === '') delete forId[prm.key]
                                  else forId[prm.key] = Number(raw)
                                  next[s.id] = forId
                                  p({ strategyParams: next })
                                }}
                                className="h-7 border-[#1c2739] bg-[#0b111c] text-[11px] text-[#e2e8f0]"
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
              </div>
            )
          })()}

          {d.signalSource === 'meta-strategy' && (
            <div className="col-span-2">
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Meta-strategy spec</Label>
              <select
                value={d.metaStrategyId ?? ''}
                onChange={(e) => p({ metaStrategyId: e.target.value || undefined })}
                className="mt-1 h-7 w-full rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[11px] text-[#e2e8f0] outline-none"
              >
                <option value="">— pick a saved spec —</option>
                {metaStrategies.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.mode}, {s.conditions.length} condition{s.conditions.length === 1 ? '' : 's'})
                  </option>
                ))}
              </select>
              {metaStrategies.length === 0 ? (
                <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                  No meta-strategies saved yet - build one in the Meta-Strategy tab (panel-combinator conditions over
                  Oracle/HMA-ROC-Bull-Bear/Momentum Score/Accute/Renko/SMC), then come back here to pick it.
                </p>
              ) : !d.metaStrategyId ? (
                <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">no spec picked yet - the auto-trader stands aside until you pick one.</p>
              ) : null}
            </div>
          )}

            </>
          )}
          {tab === 'pairs' && (
            <>
          {/* ---------- PAIRS ---------- */}
          <div className="col-span-2 mt-1 flex items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-cyan-400/80">Pairs</span>
            <span className="h-px flex-1 bg-[#1c2739]" />
          </div>
          <div className="col-span-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">
              Pair restriction {d.watchlist.length > 0 ? `(${d.watchlist.length} selected)` : '(GLOBAL - every open instrument)'}
            </Label>
            <WatchlistPicker assets={assets} selected={d.watchlist} onChange={(w) => p({ watchlist: w })} nonOptionTickers={nonOptionTickers} />
            {d.watchlist.some((t) => nonOptionTickers.has(t)) && (
              <p className="mt-1 rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1 text-[8px] leading-snug text-amber-300/80">
                ⚠ {d.watchlist.filter((t) => nonOptionTickers.has(t)).length} selected pair(s) are CFD-only on this
                account - they stay listed (struck through) but the auto-trader will never trade them.
              </p>
            )}
            {d.watchlist.length > 0 && (
              <Segmented
                label="Apply as"
                options={[
                  { v: 'only', label: 'Only trade these' },
                  { v: 'exclude', label: 'Never trade these' },
                ]}
                value={d.watchlistMode ?? 'only'}
                onChange={(v) => p({ watchlistMode: v as 'only' | 'exclude' })}
              />
            )}
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              {d.watchlist.length > 0
                ? (d.watchlistMode ?? 'only') === 'exclude'
                  ? `BLOCKED from these ${d.watchlist.length} pair(s) - every other currently-open instrument stays in play for the chosen signal source. Clear the selection to go back to global.`
                  : `restricted to ONLY these ${d.watchlist.length} pair(s), regardless of signal source. If you meant to keep the auto-trader away from a pair rather than confine it to one, switch "Apply as" to "Never trade these" above. Clear the selection to go back to global.`
                : 'no pairs selected = global: scans every currently-open instrument for the chosen signal source, same as always. Select pairs above, then choose whether they\'re the ONLY pairs traded or the ones NEVER traded.'}
            </p>
          </div>

          <PairFinding d={d} p={p} defaultBatch={40} showGuard={false} pool={pool} />
            </>
          )}
          {tab === 'trade' && (
            <>
          {/* ---------- EXECUTION ---------- */}
          <div className="col-span-2 mt-1 flex items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-cyan-400/80">Execution</span>
            <span className="h-px flex-1 bg-[#1c2739]" />
          </div>
          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Signal timeframe</Label>
            <select
              value={d.tf}
              onChange={(e) => p({ tf: e.target.value as Timeframe })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-cyan-300 outline-none"
            >
              {TIMEFRAMES.map((t) => (
                <option key={t} value={t} className="bg-[#0d1420]">
                  {t}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Instrument type</Label>
            <select
              value={d.kind ?? 'binary'}
              onChange={(e) => p({ kind: e.target.value as TradeKind })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-cyan-300 outline-none"
            >
              {(['binary', 'turbo', 'blitz', 'digital', 'cfd'] as TradeKind[]).map((k) => (
                <option key={k} value={k} className="bg-[#0d1420]">
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </div>
          {(d.kind ?? 'binary') === 'binary' || (d.kind ?? 'binary') === 'turbo' ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Expiry</Label>
              <select
                value={d.expiryTf ?? ''}
                onChange={(e) =>
                  // "Track signal timeframe" writes a CONCRETE value (the
                  // current tf) rather than undefined/null - a bare undefined
                  // field is dropped entirely by JSON.stringify when this
                  // draft gets POSTed, so it would silently fail to clear a
                  // previously-set expiry on save (the same bug pairStrategy
                  // had earlier - fixed there by never emitting null/undefined
                  // either). Setting it equal to tf is exactly equivalent
                  // (1 tf-bar expiry), just always a value that survives.
                  p({ expiryTf: e.target.value ? (e.target.value as Timeframe) : d.tf })
                }
                className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-cyan-300 outline-none"
              >
                <option value="" className="bg-[#0d1420]">
                  Track signal timeframe ({d.tf})
                </option>
                {TIMEFRAMES.map((t) => (
                  <option key={t} value={t} className="bg-[#0d1420]">
                    {t}
                  </option>
                ))}
              </select>
              <ExpiryMinutes value={d.expiryMin} onChange={(v) => p({ expiryMin: v })} />
              <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                How long each trade actually runs before it settles - separate from the signal timeframe above. Leave as "Track signal timeframe" for the
                original 1-bar-of-tf behavior.
              </p>
            </div>
          ) : d.kind === 'blitz' ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]" title="Experimental: reverse-engineered from a single captured trade, not documented by IQ Option">
                Expiry (seconds)
              </Label>
              <div className="mt-1 grid grid-cols-3 gap-1">
                {BLITZ_EXPIRY_SECONDS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => p({ expirySec: s })}
                    className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                      (d.expirySec ?? 15) === s
                        ? 'border-violet-500/50 bg-violet-500/10 text-violet-300'
                        : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                    }`}
                  >
                    {fmtBlitz(s)}
                  </button>
                ))}
              </div>
            </div>
          ) : d.kind === 'digital' ? (
            <NumField
              label="Expiry (minutes)"
              value={(d.expirySec ?? 300) / 60}
              onChange={(v) => p({ expirySec: Math.min(1440, Math.max(1, Math.round(v))) * 60 })}
            />
          ) : null}
          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Direction</Label>
            <select
              value={d.direction}
              onChange={(e) => p({ direction: e.target.value as AutoTraderConfig['direction'] })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-cyan-300 outline-none"
            >
              {['both', 'call', 'put'].map((v) => (
                <option key={v} value={v} className="bg-[#0d1420]">
                  {v}
                </option>
              ))}
            </select>
          </div>

          <div className="col-span-2 rounded border border-[#1c2739] bg-[#0b1220] px-2 py-2">
            <NumField
              label="Min payout % - the EV gate (0 = off)"
              value={d.minPayoutPct ?? 70}
              onChange={(v) => p({ minPayoutPct: Math.min(98, Math.max(0, v)) })}
            />
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              Never fires when the pair&apos;s LIVE payout is below this floor. Breakeven = 100/(1+payout): 54.9% at
              82%, 58.8% at 70%, 60.6% at 65% - and payouts move per pair per hour, so a signal worth taking at one
              payout can be pure house-edge at a lower one. Rejected pairs sit out 10 minutes and the trader moves to
              the next candidate; unknown payouts (metadata cold / sim) still trade. Kernel default: 70.
            </p>
          </div>

          {d.stakePlan?.kind === 'compound' ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Stake $ (replaced by compound plan)</Label>
              <Input value={`$${d.stake}`} disabled className="h-8 border-[#1c2739] bg-[#0b1220] text-right text-[12px] text-[#4b5a72]" />
            </div>
          ) : (
            <NumField label="Stake $" value={d.stake} onChange={(v) => p({ stake: v })} />
          )}

          <Segmented
            label="Stake plan"
            options={[
              { v: 'fixed', label: 'Fixed' },
              { v: 'compound', label: 'Compound' },
            ]}
            value={d.stakePlan?.kind === 'compound' ? 'compound' : 'fixed'}
            onChange={(v) =>
              p({
                stakePlan: v === 'compound' ? { kind: 'compound', base: Math.max(1, d.stake), rollPct: 100, payoutCap: 70, stopOnLoss: true } : null,
              })
            }
          />
          {d.stakePlan?.kind === 'compound' && (
            <>
              <p className="col-span-2 -mt-1 text-[9px] leading-relaxed text-[#4b5a72]">
                Same compounding math as a bot&apos;s stake plan - one roll, shared across the whole auto-trader (it only
                ever holds one position at a time via Max open positions, so there is no cross-asset pot conflict).
              </p>
              <NumField
                label="Seed stake $ (each restart)"
                value={d.stakePlan.base}
                onChange={(v) => p({ stakePlan: { ...d.stakePlan!, base: Math.max(1, v) } })}
              />
              <NumField
                label="Roll % of pot (100 = all-in)"
                value={d.stakePlan.rollPct ?? 100}
                onChange={(v) => p({ stakePlan: { ...d.stakePlan!, rollPct: Math.min(100, Math.max(1, v)) } })}
              />
              <NumField
                label="Max stake cap $ (0 = none)"
                value={d.stakePlan.maxStake ?? 0}
                onChange={(v) => p({ stakePlan: { ...d.stakePlan!, maxStake: v > 0 ? v : undefined } })}
              />
              <NumField
                label="Payout cap % (max 70)"
                value={d.stakePlan.payoutCap ?? 70}
                onChange={(v) => p({ stakePlan: { ...d.stakePlan!, payoutCap: Math.min(70, Math.max(1, v)) } })}
              />
              <NumField
                label="Periods (0 = compound until loss)"
                value={d.stakePlan.periods ?? 0}
                onChange={(v) =>
                  p({
                    stakePlan: { ...d.stakePlan!, periods: v > 0 ? Math.round(v) : undefined, ...(v > 0 ? {} : { onComplete: undefined }) },
                  })
                }
              />
              <NumField
                label="De-risk after roll # (0 = never)"
                value={d.stakePlan.deriskAfter ?? 0}
                onChange={(v) =>
                  p({
                    stakePlan: { ...d.stakePlan!, deriskAfter: v > 0 ? Math.round(v) : undefined, deriskPct: v > 0 ? (d.stakePlan?.deriskPct ?? 50) : undefined },
                  })
                }
              />
              {(d.stakePlan.deriskAfter ?? 0) > 0 && (
                <NumField
                  label="De-risk stake % of pot"
                  value={d.stakePlan.deriskPct ?? 50}
                  onChange={(v) => p({ stakePlan: { ...d.stakePlan!, deriskPct: Math.min(100, Math.max(1, v)) } })}
                />
              )}
              {(d.stakePlan.periods ?? 0) > 0 && (
                <Segmented
                  label="On complete"
                  options={[
                    { v: 'halt', label: 'Stand down' },
                    { v: 'reseed', label: 'Re-seed' },
                  ]}
                  value={d.stakePlan.onComplete === 'reseed' ? 'reseed' : 'halt'}
                  onChange={(v) => p({ stakePlan: { ...d.stakePlan!, onComplete: v as 'halt' | 'reseed', ...(v !== 'reseed' ? { reseedLimit: undefined } : {}) } })}
                />
              )}
              {(d.stakePlan.periods ?? 0) > 0 && d.stakePlan.onComplete === 'reseed' && (
                <NumField
                  label="Reseed count (0 = continuous)"
                  value={d.stakePlan.reseedLimit ?? 0}
                  onChange={(v) => p({ stakePlan: { ...d.stakePlan!, reseedLimit: v > 0 ? Math.round(v) : undefined } })}
                />
              )}
              <Segmented
                label="On loss"
                options={[
                  { v: 'end', label: 'End cycle' },
                  { v: 'roll', label: 'Re-seed' },
                ]}
                value={d.stakePlan.stopOnLoss === false ? 'roll' : 'end'}
                onChange={(v) => p({ stakePlan: { ...d.stakePlan!, stopOnLoss: v !== 'roll', ...(v !== 'roll' ? { lossReseedLimit: undefined } : {}) } })}
              />
              {d.stakePlan.stopOnLoss === false && (
                <NumField
                  label="Stop after N losses in a row (0 = continuous)"
                  value={d.stakePlan.lossReseedLimit ?? 0}
                  onChange={(v) => p({ stakePlan: { ...d.stakePlan!, lossReseedLimit: v > 0 ? Math.round(v) : undefined } })}
                />
              )}
            </>
          )}

            </>
          )}
          {tab === 'guards' && (
            <>
          {/* ---------- PROTECTION ---------- */}
          <div className="col-span-2 mt-1 flex items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-cyan-400/80">Protection</span>
            <span className="h-px flex-1 bg-[#1c2739]" />
          </div>
          {d.signalSource === 'strategy' && (
            <div>
              <NumField
                label="Pick variety (top-N, random)"
                value={d.pickVariety ?? 1}
                onChange={(v) => p({ pickVariety: Math.round(Math.max(1, Math.min(10, v))) })}
              />
              <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                1 (default) always takes the single highest-ranked qualifying pair every tick. Raise this to randomly
                pick among the top N qualifying pairs instead - spreads trades across the pool instead of one pair
                (whose score barely moves between 10s ticks) winning almost every slot.
              </p>
            </div>
          )}
          <div className="col-span-2 rounded border border-[#1c2739] bg-[#0b1220] p-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Smarts</Label>
            <div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-[10px] text-[#c7d2e3]">Confidence-weighted stake</p>
                  <p className="text-[8px] leading-relaxed text-[#3d4c66]">size up on strong signals, down on weak ones (0.5x-1.5x) instead of a flat stake</p>
                </div>
                <Switch checked={d.smartStaking ?? false} onCheckedChange={(v) => p({ smartStaking: v })} />
              </div>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-[10px] text-[#c7d2e3]">Correlation guard</p>
                  <p className="text-[8px] leading-relaxed text-[#3d4c66]">won&apos;t open a 2nd position in a pair correlated with one already open</p>
                </div>
                <Switch checked={d.correlationGuard ?? true} onCheckedChange={(v) => p({ correlationGuard: v })} />
              </div>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-[10px] text-[#c7d2e3]">Streak-breaker</p>
                  <p className="text-[8px] leading-relaxed text-[#3d4c66]">benches a strategy on a pair after 3+ losses in a row, cooldown grows with the streak</p>
                </div>
                <Switch checked={d.streakBreaker ?? true} onCheckedChange={(v) => p({ streakBreaker: v })} />
              </div>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-[10px] text-[#c7d2e3]">Avoid dead hours</p>
                  <p className="text-[8px] leading-relaxed text-[#3d4c66]">stands aside on non-OTC pairs 21:00-23:00 UTC, the thinnest FX liquidity window</p>
                </div>
                <Switch checked={d.avoidDeadHours ?? false} onCheckedChange={(v) => p({ avoidDeadHours: v })} />
              </div>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-[10px] text-[#c7d2e3]">Vol-spike gate</p>
                  <p className="text-[8px] leading-relaxed text-[#3d4c66]">no entries while the regime classifier reads VOLATILE (garch &gt; 1.6x ewma) for that pair</p>
                </div>
                <Switch
                  checked={d.volGate === 'avoid-volatile'}
                  onCheckedChange={(v) => p({ volGate: v ? 'avoid-volatile' : 'off' })}
                />
              </div>
            </div>
          </div>
          <NumField label="Max open" value={d.maxOpen} onChange={(v) => p({ maxOpen: v })} />
          <div>
            <NumField
              label="Per-asset cooldown s (1hr floor - never shorter)"
              value={d.cooldownSec}
              onChange={(v) => p({ cooldownSec: v })}
            />
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              every pair the auto-trader just traded sits out at least 1 hour (3600s) before it can be traded again,
              no matter how low this is set - raise it above 3600 for a longer rest, it just can&apos;t go shorter.
            </p>
          </div>
          <NumField label="Pace s (between trades)" value={d.paceSec} onChange={(v) => p({ paceSec: v })} />
          <NumField label="Daily profit target $ (0 off)" value={d.dailyProfitTarget} onChange={(v) => p({ dailyProfitTarget: v })} />
          <NumField label="Daily loss limit $ (0 off)" value={d.dailyLossLimit} onChange={(v) => p({ dailyLossLimit: v })} />
            </>
          )}
        </div>

        <DialogFooter className="mt-1 gap-2">
          <Button variant="outline" className="h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5]" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await onSave(d)
                onOpenChange(false)
              } finally {
                setBusy(false)
              }
            }}
            className="h-8 bg-cyan-600 px-3 text-[11px] font-bold text-white hover:bg-cyan-500"
          >
            {busy ? 'Saving…' : 'Save config'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------- meta trader strip + config editor ----------
// "Like the auto-trader, but without its frictions" (plugins/metatrader.ts's
// own header) - a separate, faster executor, armed by the same mode switch.
// Deliberately simpler than the auto-trader's own section above: one flat
// stake, no pacing/cooldown/payout-floor/vol-gate/watchlist/compounding -
// those are exactly the frictions this engine was built to skip.

const DEFAULT_META_TRADER_UI: MetaTraderConfig = {
  enabled: false,
  signalSource: 'meta-strategy',
  tf: '1m',
  direction: 'both',
  minConfidence: 60,
  stake: 1,
  maxOpen: 3,
  kind: 'binary',
  marketScope: 'all',
  cooldownSec: 0,
  globalCooldownSec: 0,
  useScriptExpiry: false,
  levelTrigger: false,
}

function MetaTraderStrip({
  mt,
  onConfigure,
  onRestart,
  onToggle,
}: {
  mt: MetaTraderStatus
  onConfigure: () => void
  onRestart: () => void
  onToggle: (next: boolean) => void
}) {
  const state =
    mt.mode === 'auto' && mt.config.enabled
      ? { label: 'ARMED · trading', cls: 'border-teal-500/50 bg-teal-500/10 text-teal-300', dot: 'animate-pulse bg-teal-400' }
      : mt.mode === 'auto'
        ? { label: 'off', cls: 'border-[#1c2739] bg-[#101828] text-[#4b5a72]', dot: 'bg-[#2a3850]' }
        : { label: 'standby · human mode', cls: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300', dot: 'bg-cyan-500' }
  const closed = mt.runtime.trades
  const wins = mt.runtime.wins
  const wr = closed ? Math.round((wins / closed) * 100) : null
  return (
    <div className="shrink-0 rounded border border-[#1c2739] bg-[#0d1420] px-2.5 py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-[#7c8aa5]">meta trader</span>
        <span className={`flex items-center gap-1.5 rounded border px-1.5 py-px font-mono text-[8px] font-bold uppercase tracking-wider ${state.cls}`}>
          <span className={`h-1 w-1 rounded-full ${state.dot}`} />
          {state.label}
        </span>
        <span className="font-mono text-[9px] text-[#4b5a72]">
          {META_TRADER_SOURCE_LABELS[mt.config.signalSource]}
          {mt.config.signalSource === 'meta-strategy' && ` · ${mt.config.metaStrategyId ?? 'none picked'}`}
          {' · '}
          {mt.config.signalSource === 'smc' || mt.config.signalSource.startsWith('smc-') ? 'any now-signal' : `conf≥${mt.config.minConfidence}%`}
          {' · '}{mt.config.tf} · ${mt.config.stake} · max {mt.config.maxOpen}
          {mt.config.marketScope === 'real' && <span className="text-emerald-400/80"> · REAL only</span>}
          {mt.config.marketScope === 'otc' && <span className="text-violet-400/80"> · OTC only</span>}
        </span>
        <span className="ml-auto font-mono text-[9px] text-[#4b5a72]">
          {closed}t{wr !== null ? ` · ${wr}% wr` : ''} ·{' '}
          <span className={mt.runtime.pnlTotal >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
            {mt.runtime.pnlTotal >= 0 ? '+' : ''}
            {fmtMoney(mt.runtime.pnlTotal)}
          </span>
          {mt.runtime.openCount > 0 && <span className="text-[#aab6cc]"> · {mt.runtime.openCount} open</span>}
        </span>
        <Button
          size="sm"
          onClick={() => onToggle(!mt.config.enabled)}
          title={mt.config.enabled ? 'Stop: disarm this trader (open trades finish)' : 'Start: arm this trader'}
          className={`h-5 rounded px-2 text-[9px] font-bold uppercase tracking-wider ${mt.config.enabled ? 'bg-rose-500/15 text-rose-300 hover:bg-rose-500/25' : 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'}`}
        >
          {mt.config.enabled ? 'Stop' : 'Start'}
        </Button>
        <Button
          size="sm"
          onClick={onConfigure}
          className="h-5 rounded bg-[#1c2739] px-2 text-[9px] font-bold uppercase tracking-wider text-[#aab6cc] hover:bg-[#243352] hover:text-teal-300"
        >
          Configure
        </Button>
      </div>
      {(mt.runtime.lastAction || mt.runtime.lastRejection) && (
        <p className="mt-0.5 truncate font-mono text-[8px] text-[#3d4c66]">
          {mt.runtime.lastAction && <span title={mt.runtime.lastAction}>last: {mt.runtime.lastAction}</span>}
          {mt.runtime.lastRejection && <span className="text-amber-500/70"> · standing down: {mt.runtime.lastRejection}</span>}
        </p>
      )}
      {mt.active && <SweepLine diag={mt.diag} nowSec={Date.now() / 1000} />}
      {mt.config.stakePlan && mt.runtime.halted && (
        <div className="mt-1 flex items-center justify-between rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1">
          <span className="text-[9px] text-amber-300">compound cycle halted on a loss - standing down until restarted</span>
          <Button
            size="sm"
            onClick={onRestart}
            className="h-5 rounded bg-amber-600/80 px-2 text-[9px] font-bold uppercase tracking-wider text-white hover:bg-amber-500"
          >
            Restart cycle
          </Button>
        </div>
      )}
    </div>
  )
}

function MetaTraderDialog({
  open,
  onOpenChange,
  config,
  sources,
  onSave,
  pool,
}: {
  pool?: { size: number; batch: number; mode: string }
  open: boolean
  onOpenChange: (o: boolean) => void
  config: MetaTraderConfig
  sources: readonly MetaTraderSource[]
  onSave: (patch: Partial<MetaTraderConfig>) => Promise<void>
}) {
  const [d, setD] = useState<MetaTraderConfig>(config)
  const [busy, setBusy] = useState(false)
  // the watchlist box keeps what you type (commas and spaces included); the parsed list goes into the config. Blank sends [] - an undefined key would be dropped from the request and the old list would come back
  const [assetsRaw, setAssetsRaw] = useState<string>((config.assets ?? []).join(', '))
  const [tab, setTab] = useState<string>('signal')
  const p = (patch: Partial<MetaTraderConfig>) => setD((prev) => ({ ...prev, ...patch }))
  /** Merge-compound-plan helper, same convention as the auto-trader dialog's own. */
  const planPatch = (over: Partial<MetaStakePlan>): MetaStakePlan =>
    d.stakePlan?.kind === 'compound' ? { ...d.stakePlan, ...over } : { kind: 'compound', base: Math.max(1, d.stake), rollPct: 100, payoutCap: 70, stopOnLoss: true, ...over }
  // Same "load on mount, picker just shows empty if it fails" convention the
  // auto-trader dialog's own meta-strategy picker uses.
  const [metaStrategies, setMetaStrategies] = useState<MetaStrategySpec[]>([])
  useEffect(() => {
    let alive = true
    getMetaStrategies()
      .then((res) => {
        if (alive) setMetaStrategies(res.strategies)
      })
      .catch(() => {
        // picker just shows an empty list - the Meta-Strategy tab is the source of truth
      })
    return () => {
      alive = false
    }
  }, [])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-md overflow-y-auto border-[#1c2739] bg-[#0b111c] text-[#dbe4f0]">
        <DialogHeader>
          <DialogTitle className="text-[14px] tracking-wider">META TRADER</DialogTitle>
          <DialogDescription className="text-[11px] text-[#7c8aa5]">
            Like the auto-trader, but without its frictions: one flat stake, no pacing/cooldown/payout-floor/vol-gate/
            watchlist/compounding - just a confidence floor. Trades a saved meta-strategy spec, the Oracle, Accute, the
            SMC scanner&apos;s current-candle ("now") read, or any one of its 18 individual concepts (FVG, OTE, KRM, ...)
            as its own standalone source. Only ever trades while the OS is in NO-HUMAN mode. Sentinel + the kill switch +
            risk limits still govern every order - those never get skipped.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="col-span-2 flex items-center justify-between rounded border border-[#1c2739] bg-[#101828] px-2.5 py-2">
            <div>
              <div className="text-[11px] font-semibold text-[#e2e8f0]">Enabled</div>
              <div className="text-[9px] text-[#4b5a72]">armed for the next NO-HUMAN session</div>
            </div>
            <Switch checked={d.enabled} onCheckedChange={(v) => p({ enabled: v })} />
          </div>

          <DialogTabs tabs={[["signal", "Signal"], ["market", "Market"], ["trade", "Trade"], ["limits", "Limits"]]} value={tab} onChange={setTab} />
          {tab === 'signal' && (
            <>
          <div className="col-span-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Signal source</Label>
            <div
              className="flex max-h-28 flex-wrap gap-px overflow-y-auto rounded border border-[#1c2739] p-0.5"
            >
              {sources.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => p({ signalSource: v })}
                  className={`shrink-0 whitespace-nowrap rounded px-2 py-1 font-mono text-[9.5px] uppercase tracking-wider transition-colors ${
                    d.signalSource === v ? 'bg-teal-500/20 text-teal-300' : 'text-[#4b5a72] hover:text-[#aab6cc]'
                  }`}
                >
                  {META_TRADER_SOURCE_LABELS[v]}
                </button>
              ))}
            </div>
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              {d.signalSource === 'meta-strategy'
                ? 'trades a saved panel-combinator spec (built in the Meta-Strategy tab) directly off the panels\' own current verdicts - pick which saved spec below'
                : d.signalSource === 'oracle'
                  ? 'the Next-Candle Oracle\'s fused read, swept across the whole open universe - already honesty-tracked'
                  : d.signalSource === 'accute'
                    ? 'Accute\'s weighted multi-driver fused read, swept across the whole open universe'
                    : d.signalSource === 'smc'
                      ? 'the SMC scanner\'s AGGREGATE "now" read: every concept that fired on the CURRENT candle only (not the panel\'s all-ages blended summary) - fires on ANY now-signal, no majority vote required'
                      : d.signalSource === 'renko-smc'
                        ? 'confluence (any agrees): trades a pair ONLY when Renko\'s brick trend and AT LEAST ONE SMC concept firing "now" agree on direction - no vote, no majority, one agreeing concept is enough. Either leg alone does not qualify'
                        : d.signalSource === 'renko-smc-majority'
                          ? 'confluence (majority): trades a pair ONLY when Renko\'s brick trend matches SMC\'s own AGGREGATE "now" verdict (majority of concepts firing this candle, same read the plain SMC source trades) - stricter than the any-agrees variant above, since a lone agreeing concept can still lose the vote'
                          : `one single SMC concept (${META_TRADER_SOURCE_LABELS[d.signalSource]}), restricted to the CURRENT candle only - fires the instant it hits, alone or alongside others`}
            </p>
            {(d.signalSource === 'smc' || d.signalSource.startsWith('smc-') || d.signalSource === 'renko-smc' || d.signalSource === 'renko-smc-majority') && (
              <p className="mt-1 text-[8px] leading-relaxed text-amber-500/70">
                Min confidence below does NOT apply to SMC-flavored sources (including Renko+SMC confluence) - its "now"
                confidence is only a same-candle agreement count, never honesty-tracked against real outcomes the way
                Oracle/Accute are, so it isn't used as a quality gate here. Ranking among several qualifying pairs this
                tick goes by least-recently-traded instead.
              </p>
            )}
          </div>

          {d.signalSource === 'meta-strategy' && (
            <div className="col-span-2">
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Meta-strategy spec</Label>
              <select
                value={d.metaStrategyId ?? ''}
                onChange={(e) => p({ metaStrategyId: e.target.value || undefined })}
                className="mt-1 h-7 w-full rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[11px] text-[#e2e8f0] outline-none"
              >
                <option value="">— pick a saved spec —</option>
                {metaStrategies.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.mode}, {s.conditions.length} condition{s.conditions.length === 1 ? '' : 's'})
                  </option>
                ))}
              </select>
              {metaStrategies.length === 0 ? (
                <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                  No meta-strategies saved yet - build one in the Meta-Strategy tab, then come back here to pick it.
                </p>
              ) : !d.metaStrategyId ? (
                <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">no spec picked yet - meta trader stands aside until you pick one.</p>
              ) : null}
            </div>
          )}

          {d.signalSource === 'smc' || d.signalSource.startsWith('smc-') ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Min confidence % (unused for SMC)</Label>
              <div className="mt-1 flex h-8 items-center rounded border border-dashed border-[#1c2739] px-2 font-mono text-[11px] text-[#3d4c66]">not applied</div>
            </div>
          ) : (
            <NumField label="Min confidence %" value={d.minConfidence} onChange={(v) => p({ minConfidence: Math.min(100, Math.max(0, v)) })} />
          )}
            </>
          )}
          {tab === 'market' && (
            <>
          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Timeframe</Label>
            <select
              value={d.tf}
              onChange={(e) => p({ tf: e.target.value as Timeframe })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-teal-300 outline-none"
            >
              {TIMEFRAMES.map((t) => (
                <option key={t} value={t} className="bg-[#0d1420]">
                  {t}
                </option>
              ))}
            </select>
          </div>

          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Instrument type</Label>
            <select
              value={d.kind ?? 'binary'}
              onChange={(e) => p({ kind: e.target.value as TradeKind })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-teal-300 outline-none"
            >
              {(['binary', 'turbo', 'blitz', 'digital', 'cfd'] as TradeKind[]).map((k) => (
                <option key={k} value={k} className="bg-[#0d1420]">
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </div>
          <Segmented
            label="Feed family"
            options={[
              { v: 'all', label: 'All' },
              { v: 'real', label: 'Real only' },
              { v: 'otc', label: 'OTC only' },
            ]}
            value={d.marketScope}
            onChange={(v) => p({ marketScope: v as MetaTraderConfig['marketScope'] })}
          />

          <div className="col-span-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Watchlist override (optional)</Label>
            <Input
              value={assetsRaw}
              onChange={(e) => {
                setAssetsRaw(e.target.value)
                p({ assets: e.target.value.split(',').map((a) => a.trim().toUpperCase()).filter(Boolean) })
              }}
              placeholder="EURUSD, GBPUSD, XAUUSD (comma-separated - leave blank for the default liquid pool)"
              className="mt-1 h-8 border-[#1c2739] bg-[#101828] font-mono text-[11px] text-[#e2e8f0]"
            />
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              Leave blank to scan the same liquid-first default pool, market-wide, as before. Set it to scan ONLY
              these tickers instead - same override Omni Trader's own watchlist field already gives you.
            </p>
          </div>
          <PairFinding d={d} p={p} defaultBatch={50} showGuard pool={pool} />
            </>
          )}
          {tab === 'trade' && (
            <>
          <label className="col-span-2 flex items-center gap-2 text-[10px] text-[#8a99b3]"><input type="checkbox" checked={d.useScriptExpiry === true} onChange={(e) => p({ useScriptExpiry: e.target.checked })} />Use the strategy's own expiry (script <span className="font-mono">expiry = N</span> minutes)</label>
          <label className="col-span-2 flex items-center gap-2 text-[10px] text-[#8a99b3]"><input type="checkbox" checked={d.levelTrigger === true} onChange={(e) => p({ levelTrigger: e.target.checked })} />Trade whenever the strategy signals, not only on a fresh signal (for strategies whose signal stays on, e.g. Kagi "lead")</label>
          {(d.kind ?? 'binary') === 'binary' || (d.kind ?? 'binary') === 'turbo' ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Expiry</Label>
              <select
                value={d.expiryTf ?? ''}
                onChange={(e) => p({ expiryTf: e.target.value ? (e.target.value as Timeframe) : d.tf })}
                className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-teal-300 outline-none"
              >
                <option value="" className="bg-[#0d1420]">
                  Track signal timeframe ({d.tf})
                </option>
                {TIMEFRAMES.map((t) => (
                  <option key={t} value={t} className="bg-[#0d1420]">
                    {t}
                  </option>
                ))}
              </select>
              <ExpiryMinutes value={d.expiryMin} onChange={(v) => p({ expiryMin: v })} />
              <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
                How long each trade actually runs before it settles - separate from the signal timeframe above.
              </p>
            </div>
          ) : d.kind === 'blitz' ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Expiry (seconds)</Label>
              <div className="mt-1 grid grid-cols-3 gap-1">
                {BLITZ_EXPIRY_SECONDS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => p({ expirySec: s })}
                    className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                      (d.expirySec ?? 15) === s
                        ? 'border-teal-500/50 bg-teal-500/10 text-teal-300'
                        : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                    }`}
                  >
                    {fmtBlitz(s)}
                  </button>
                ))}
              </div>
            </div>
          ) : d.kind === 'digital' ? (
            <NumField
              label="Expiry (minutes)"
              value={(d.expirySec ?? 300) / 60}
              onChange={(v) => p({ expirySec: Math.min(1440, Math.max(1, Math.round(v))) * 60 })}
            />
          ) : null}

          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Direction</Label>
            <select
              value={d.direction}
              onChange={(e) => p({ direction: e.target.value as MetaTraderConfig['direction'] })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-teal-300 outline-none"
            >
              {['both', 'call', 'put'].map((v) => (
                <option key={v} value={v} className="bg-[#0d1420]">
                  {v}
                </option>
              ))}
            </select>
          </div>
          {d.stakePlan?.kind === 'compound' ? (
            <NumField label="Seed stake $ (ignored)" value={d.stakePlan.base} onChange={() => {}} />
          ) : (
            <NumField label="Stake $" value={d.stake} onChange={(v) => p({ stake: v })} />
          )}
          <Segmented
            label="Stake plan"
            options={[
              { v: 'fixed', label: 'Fixed' },
              { v: 'compound', label: 'Compound' },
            ]}
            value={d.stakePlan?.kind === 'compound' ? 'compound' : 'fixed'}
            onChange={(v) => p({ stakePlan: v === 'compound' ? planPatch({}) : null })}
          />
          {d.stakePlan?.kind === 'compound' && (
            <>
              <NumField label="Base $" value={d.stakePlan.base} onChange={(v) => p({ stakePlan: planPatch({ base: Math.max(1, v) }) })} />
              <NumField
                label="Roll %"
                value={d.stakePlan.rollPct ?? 100}
                onChange={(v) => p({ stakePlan: planPatch({ rollPct: Math.min(100, Math.max(1, v)) }) })}
              />
              <NumField
                label="Payout cap %"
                value={d.stakePlan.payoutCap ?? 70}
                onChange={(v) => p({ stakePlan: planPatch({ payoutCap: Math.min(70, Math.max(1, v)) }) })}
              />
              <Segmented
                label="On a loss"
                options={[
                  { v: 'end', label: 'Stop' },
                  { v: 'roll', label: 'Keep rolling' },
                ]}
                value={d.stakePlan.stopOnLoss === false ? 'roll' : 'end'}
                onChange={(v) => p({ stakePlan: planPatch({ stopOnLoss: v !== 'roll' }) })}
              />
              <p className="col-span-2 text-[8px] leading-relaxed text-[#3d4c66]">
                a win folds its payout (capped at {d.stakePlan.payoutCap ?? 70}% of stake) into the running pot by{' '}
                {d.stakePlan.rollPct ?? 100}%; {d.stakePlan.stopOnLoss === false ? 're-seeds and keeps rolling' : 'halts the cycle'} on a loss.
              </p>
            </>
          )}

            </>
          )}
          {tab === 'limits' && (
            <>
          <NumField label="Max open" value={d.maxOpen} onChange={(v) => p({ maxOpen: Math.max(1, Math.round(v)) })} />
          <NumField label="Cooldown per pair (s)" value={d.cooldownSec} onChange={(v) => p({ cooldownSec: Math.max(0, Math.round(v)) })} />
          <NumField label="Cooldown, any pair (s)" value={d.globalCooldownSec ?? 0} onChange={(v) => p({ globalCooldownSec: Math.max(0, Math.round(v)) })} />
            </>
          )}
        </div>

        <DialogFooter className="mt-1 gap-2">
          <Button variant="outline" className="h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5]" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await onSave(d)
                onOpenChange(false)
              } finally {
                setBusy(false)
              }
            }}
            className="h-8 bg-teal-600 px-3 text-[11px] font-bold text-white hover:bg-teal-500"
          >
            {busy ? 'Saving…' : 'Save config'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const DEFAULT_OMNI_TRADER_UI: OmniTraderConfig = {
  enabled: false,
  tf: '1m',
  direction: 'both',
  minConfidence: 60,
  stake: 1,
  maxOpen: 3,
  kind: 'binary',
  marketScope: 'otc',
  cooldownSec: 0,
  globalCooldownSec: 0,
  useScriptExpiry: false,
  levelTrigger: false,
  intervalMs: 2000,
}

function OmniTraderStrip({ mt, onConfigure, onToggle }: { mt: OmniTraderStatus; onConfigure: () => void; onToggle: (next: boolean) => void }) {
  const state =
    mt.mode === 'auto' && mt.config.enabled
      ? { label: 'ARMED · trading', cls: 'border-fuchsia-500/50 bg-fuchsia-500/10 text-fuchsia-300', dot: 'animate-pulse bg-fuchsia-400' }
      : mt.mode === 'auto'
        ? { label: 'off', cls: 'border-[#1c2739] bg-[#101828] text-[#4b5a72]', dot: 'bg-[#2a3850]' }
        : { label: 'standby · human mode', cls: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300', dot: 'bg-cyan-500' }
  const closed = mt.runtime.trades
  const wins = mt.runtime.wins
  const wr = closed ? Math.round((wins / closed) * 100) : null
  return (
    <div className="shrink-0 rounded border border-[#1c2739] bg-[#0d1420] px-2.5 py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-[#7c8aa5]">omni trader</span>
        <span className={`flex items-center gap-1.5 rounded border px-1.5 py-px font-mono text-[8px] font-bold uppercase tracking-wider ${state.cls}`}>
          <span className={`h-1 w-1 rounded-full ${state.dot}`} />
          {state.label}
        </span>
        <span className="font-mono text-[9px] text-[#4b5a72]">
          {mt.config.metaStrategyId ?? 'none picked'} · conf≥{mt.config.minConfidence}% · {mt.config.tf} · ${mt.config.stake} · max {mt.config.maxOpen}
          {' · '}
          {mt.config.intervalMs}ms poll
          {mt.config.marketScope === 'real' && <span className="text-emerald-400/80"> · REAL only</span>}
          {mt.config.marketScope === 'otc' && <span className="text-violet-400/80"> · OTC only</span>}
        </span>
        <span className="ml-auto font-mono text-[9px] text-[#4b5a72]">
          {closed}t{wr !== null ? ` · ${wr}% wr` : ''} ·{' '}
          <span className={mt.runtime.pnlTotal >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
            {mt.runtime.pnlTotal >= 0 ? '+' : ''}
            {fmtMoney(mt.runtime.pnlTotal)}
          </span>
          {mt.runtime.openCount > 0 && <span className="text-[#aab6cc]"> · {mt.runtime.openCount} open</span>}
        </span>
        <Button
          size="sm"
          onClick={() => onToggle(!mt.config.enabled)}
          title={mt.config.enabled ? 'Stop: disarm this trader (open trades finish)' : 'Start: arm this trader'}
          className={`h-5 rounded px-2 text-[9px] font-bold uppercase tracking-wider ${mt.config.enabled ? 'bg-rose-500/15 text-rose-300 hover:bg-rose-500/25' : 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'}`}
        >
          {mt.config.enabled ? 'Stop' : 'Start'}
        </Button>
        <Button
          size="sm"
          onClick={onConfigure}
          className="h-5 rounded bg-[#1c2739] px-2 text-[9px] font-bold uppercase tracking-wider text-[#aab6cc] hover:bg-[#243352] hover:text-fuchsia-300"
        >
          Configure
        </Button>
      </div>
      {(mt.runtime.lastAction || mt.runtime.lastRejection) && (
        <p className="mt-0.5 truncate font-mono text-[8px] text-[#3d4c66]">
          {mt.runtime.lastAction && <span title={mt.runtime.lastAction}>last: {mt.runtime.lastAction}</span>}
          {mt.runtime.lastRejection && <span className="text-amber-500/70"> · standing down: {mt.runtime.lastRejection}</span>}
        </p>
      )}
      {mt.active && <SweepLine diag={mt.diag} nowSec={Date.now() / 1000} />}
    </div>
  )
}

function OmniTraderDialog({
  open,
  onOpenChange,
  config,
  onSave,
  pool,
}: {
  pool?: { size: number; batch: number; mode: string }
  open: boolean
  onOpenChange: (o: boolean) => void
  config: OmniTraderConfig
  onSave: (patch: Partial<OmniTraderConfig>) => Promise<void>
}) {
  const [d, setD] = useState<OmniTraderConfig>(config)
  const [assetsRaw, setAssetsRaw] = useState<string>((config.assets ?? []).join(', '))
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<string>('signal')
  const p = (patch: Partial<OmniTraderConfig>) => setD((prev) => ({ ...prev, ...patch }))
  // Same "load on mount" convention Meta Trader's own picker uses.
  const [metaStrategies, setMetaStrategies] = useState<MetaStrategySpec[]>([])
  useEffect(() => {
    let alive = true
    getMetaStrategies()
      .then((res) => {
        if (alive) setMetaStrategies(res.strategies)
      })
      .catch(() => {
        // picker just shows an empty list - the Meta-Strategy tab is the source of truth
      })
    return () => {
      alive = false
    }
  }, [])
  // Omni Trader can ONLY trade a SCRIPT spec (evaluateLive() fails closed on
  // a conditions-built one) - filter the picker down to those so there's
  // nothing to pick wrong, rather than showing every spec and explaining
  // the restriction in prose only.
  const scriptSpecs = metaStrategies.filter((s) => !!s.script)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-md overflow-y-auto border-[#1c2739] bg-[#0b111c] text-[#dbe4f0]">
        <DialogHeader>
          <DialogTitle className="text-[14px] tracking-wider">OMNI TRADER</DialogTitle>
          <DialogDescription className="text-[11px] text-[#7c8aa5]">
            The 4th execution engine - for strategies whose entry signal is sub-bar/tick-time (e.g. tick velocity
            collapsing then bursting the other way, all within one still-forming candle). Autopilot/Meta Trader/the
            auto-trader all evaluate on CLOSED candles only, so none of them can express that. Omni Trader polls on
            its own tight wall-clock loop (not candle closes) and feeds the forming bar + raw tick buffer
            (live()/tick.*/foot.* in MSL) into ONE saved SCRIPT meta-strategy spec. Same kill switch/risk manager/OS
            mode gate as everything else - only ever trades in NO-HUMAN mode.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="col-span-2 flex items-center justify-between rounded border border-[#1c2739] bg-[#101828] px-2.5 py-2">
            <div>
              <div className="text-[11px] font-semibold text-[#e2e8f0]">Enabled</div>
              <div className="text-[9px] text-[#4b5a72]">armed for the next NO-HUMAN session</div>
            </div>
            <Switch checked={d.enabled} onCheckedChange={(v) => p({ enabled: v })} />
          </div>

          <DialogTabs tabs={[["signal", "Signal"], ["market", "Market"], ["trade", "Trade"], ["limits", "Limits"]]} value={tab} onChange={setTab} />
          {tab === 'signal' && (
            <>
          <div className="col-span-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Meta-strategy SCRIPT spec</Label>
            <select
              value={d.metaStrategyId ?? ''}
              onChange={(e) => p({ metaStrategyId: e.target.value || undefined })}
              className="mt-1 h-7 w-full rounded border border-[#1c2739] bg-[#0b111c] px-1.5 text-[11px] text-[#e2e8f0] outline-none"
            >
              <option value="">— pick a saved SCRIPT spec —</option>
              {scriptSpecs.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.id})
                </option>
              ))}
            </select>
            {scriptSpecs.length === 0 ? (
              <p className="mt-1 text-[8px] leading-relaxed text-amber-500/70">
                No SCRIPT meta-strategies saved yet - Omni Trader only trades a script-built spec (live()/tick.*/
                foot.* need a script to call them from). Build one with a script in the Meta-Strategy tab, then come
                back here to pick it. A conditions-built spec can't be picked here at all.
              </p>
            ) : !d.metaStrategyId ? (
              <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">no spec picked yet - omni trader stands aside until you pick one.</p>
            ) : null}
          </div>

          <NumField label="Min confidence %" value={d.minConfidence} onChange={(v) => p({ minConfidence: Math.min(100, Math.max(0, v)) })} />
            </>
          )}
          {tab === 'market' && (
            <>
          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Signal timeframe</Label>
            <select
              value={d.tf}
              onChange={(e) => p({ tf: e.target.value as Timeframe })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-fuchsia-300 outline-none"
            >
              {TIMEFRAMES.map((t) => (
                <option key={t} value={t} className="bg-[#0d1420]">
                  {t}
                </option>
              ))}
            </select>
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              For the script's CLOSED-bar ind.*/ohlc()/panel reads only - the live tick/forming-bar feed has no tf of its own.
            </p>
          </div>

          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Poll interval (ms)</Label>
            <Input
              type="number"
              min={1000}
              max={10000}
              step={100}
              value={d.intervalMs}
              onChange={(e) => p({ intervalMs: Math.min(10000, Math.max(1000, Math.round(Number(e.target.value) || 2000))) })}
              className="h-8 border-[#1c2739] bg-[#101828] font-mono text-[11px] text-fuchsia-300"
            />
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              1000-10000ms. THIS, not candle closes, paces the whole engine - lower is more reactive but the live tick
              buffer itself only refreshes on the broker sidecar's own ~100ms-8s cadence, so going much below 1000ms
              buys little.
            </p>
          </div>

          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Instrument type</Label>
            <select
              value={d.kind ?? 'binary'}
              onChange={(e) => p({ kind: e.target.value as TradeKind })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-fuchsia-300 outline-none"
            >
              {(['binary', 'turbo', 'blitz', 'digital', 'cfd'] as TradeKind[]).map((k) => (
                <option key={k} value={k} className="bg-[#0d1420]">
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </div>
          <Segmented
            label="Feed family"
            options={[
              { v: 'all', label: 'All' },
              { v: 'real', label: 'Real only' },
              { v: 'otc', label: 'OTC only' },
            ]}
            value={d.marketScope}
            onChange={(v) => p({ marketScope: v as OmniTraderConfig['marketScope'] })}
          />

          <div className="col-span-2">
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Watchlist override (optional)</Label>
            <Input
              value={assetsRaw}
              onChange={(e) => {
                setAssetsRaw(e.target.value)
                p({ assets: e.target.value.split(',').map((a) => a.trim().toUpperCase()).filter(Boolean) })
              }}
              placeholder="EURUSD, GBPUSD, XAUUSD (comma-separated - leave blank for the default liquid pool)"
              className="mt-1 h-8 border-[#1c2739] bg-[#101828] font-mono text-[11px] text-[#e2e8f0]"
            />
            <p className="mt-1 text-[8px] leading-relaxed text-[#3d4c66]">
              Leave blank for the same liquid-first default pool Meta Trader uses, scanned in windows of the Scan batch
              below (default 24) since this engine's whole point is a tight poll loop.
            </p>
          </div>
          <PairFinding d={d} p={p} defaultBatch={24} showGuard pool={pool} />
            </>
          )}
          {tab === 'trade' && (
            <>
          <label className="col-span-2 flex items-center gap-2 text-[10px] text-[#8a99b3]"><input type="checkbox" checked={d.useScriptExpiry === true} onChange={(e) => p({ useScriptExpiry: e.target.checked })} />Use the strategy's own expiry (script <span className="font-mono">expiry = N</span> minutes)</label>
          <label className="col-span-2 flex items-center gap-2 text-[10px] text-[#8a99b3]"><input type="checkbox" checked={d.levelTrigger === true} onChange={(e) => p({ levelTrigger: e.target.checked })} />Trade whenever the strategy signals, not only on a fresh signal (for strategies whose signal stays on, e.g. Kagi "lead")</label>

          {(d.kind ?? 'binary') === 'binary' || (d.kind ?? 'binary') === 'turbo' ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Expiry</Label>
              <select
                value={d.expiryTf ?? ''}
                onChange={(e) => p({ expiryTf: e.target.value ? (e.target.value as Timeframe) : d.tf })}
                className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-fuchsia-300 outline-none"
              >
                <option value="" className="bg-[#0d1420]">
                  Track signal timeframe ({d.tf})
                </option>
                {TIMEFRAMES.map((t) => (
                  <option key={t} value={t} className="bg-[#0d1420]">
                    {t}
                  </option>
                ))}
              </select>
              <ExpiryMinutes value={d.expiryMin} onChange={(v) => p({ expiryMin: v })} />
            </div>
          ) : d.kind === 'blitz' ? (
            <div>
              <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Expiry (seconds)</Label>
              <div className="mt-1 grid grid-cols-3 gap-1">
                {BLITZ_EXPIRY_SECONDS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => p({ expirySec: s })}
                    className={`rounded border py-1 text-[10px] font-mono transition-colors ${
                      (d.expirySec ?? 15) === s
                        ? 'border-fuchsia-500/50 bg-fuchsia-500/10 text-fuchsia-300'
                        : 'border-[#1c2739] bg-[#101828] text-[#7c8aa5]'
                    }`}
                  >
                    {fmtBlitz(s)}
                  </button>
                ))}
              </div>
            </div>
          ) : d.kind === 'digital' ? (
            <NumField
              label="Expiry (minutes)"
              value={(d.expirySec ?? 300) / 60}
              onChange={(v) => p({ expirySec: Math.min(1440, Math.max(1, Math.round(v))) * 60 })}
            />
          ) : null}

          <div>
            <Label className="text-[9px] uppercase tracking-wider text-[#4b5a72]">Direction</Label>
            <select
              value={d.direction}
              onChange={(e) => p({ direction: e.target.value as OmniTraderConfig['direction'] })}
              className="h-8 w-full rounded border border-[#1c2739] bg-[#101828] px-2 font-mono text-[11px] text-fuchsia-300 outline-none"
            >
              {['both', 'call', 'put'].map((v) => (
                <option key={v} value={v} className="bg-[#0d1420]">
                  {v}
                </option>
              ))}
            </select>
          </div>
          <NumField label="Stake $" value={d.stake} onChange={(v) => p({ stake: v })} />
            </>
          )}
          {tab === 'limits' && (
            <>
          <NumField label="Max open" value={d.maxOpen} onChange={(v) => p({ maxOpen: Math.max(1, Math.round(v)) })} />
          <NumField label="Cooldown per pair (s)" value={d.cooldownSec} onChange={(v) => p({ cooldownSec: Math.max(0, Math.round(v)) })} />
          <NumField label="Cooldown, any pair (s)" value={d.globalCooldownSec ?? 0} onChange={(v) => p({ globalCooldownSec: Math.max(0, Math.round(v)) })} />
            </>
          )}
        </div>

        <DialogFooter className="mt-1 gap-2">
          <Button variant="outline" className="h-8 border-[#1c2739] px-3 text-[11px] text-[#7c8aa5]" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await onSave(d)
                onOpenChange(false)
              } finally {
                setBusy(false)
              }
            }}
            className="h-8 bg-fuchsia-600 px-3 text-[11px] font-bold text-white hover:bg-fuchsia-500"
          >
            {busy ? 'Saving…' : 'Save config'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
