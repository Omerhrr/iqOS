'use client'

// IQAIR//OS - main shell
// Single-page operating system: menu bar, market watch, chart workspace,
// analytics dock, trade ticket, copilot and the bottom workspace tabs.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { toast } from 'sonner'
import MenuBar from '@/components/os/MenuBar'
import MarketWatch from '@/components/os/MarketWatch'
import ChartPanel from '@/components/os/ChartPanel'
import IndicatorPicker from '@/components/os/IndicatorPicker'
import DrawingToolPicker from '@/components/os/DrawingToolPicker'
import SubPane from '@/components/os/SubPane'
import SignalPanel from '@/components/os/SignalPanel'
import SignalSidePanel from '@/components/os/SignalSidePanel'
import RegimePanel from '@/components/os/RegimePanel'
import { WeisPmPanel, WeisPmGlobalPanel } from '@/components/os/WeisPmPanel'
import ChartSignalsPanel from '@/components/os/ChartSignalsPanel'
import YesterdayPanel from '@/components/os/YesterdayPanel'
import LeadLagPanel from '@/components/os/LeadLagPanel'
import ChartSignalsDistillPanel from '@/components/os/ChartSignalsDistillPanel'
import CointegrationPanel from '@/components/os/CointegrationPanel'
import VolatilityArbPanel from '@/components/os/VolatilityArbPanel'
import TriangulationPanel from '@/components/os/TriangulationPanel'
import AdxPatternBiasPanel from '@/components/os/AdxPatternBiasPanel'
import ShockPressurePanel from '@/components/os/ShockPressurePanel'
import NextCandlePanel from '@/components/os/NextCandlePanel'
import NextExpiryPanel from '@/components/os/NextExpiryPanel'
import NextExpiryGlobalPanel from '@/components/os/NextExpiryGlobalPanel'
import TechnicalPanel from '@/components/os/TechnicalPanel'
import TechnicalGlobalPanel from '@/components/os/TechnicalGlobalPanel'
import ReversalPanel from '@/components/os/ReversalPanel'
import MrcPredictPanel from '@/components/os/MrcPredictPanel'
import { PmPanel, PmGlobalPanel } from '@/components/os/PmPanel'
import RenkoReversalPanel from '@/components/os/RenkoReversalPanel'
import KagiReversalPanel from '@/components/os/KagiReversalPanel'
import ReversalGlobalPanel from '@/components/os/ReversalGlobalPanel'
import SmcRecentPanel from '@/components/os/SmcRecentPanel'
import SmcGlobalPanel from '@/components/os/SmcGlobalPanel'
import SignalGlobalPanel from '@/components/os/SignalGlobalPanel'
import GlobalDomPanel from '@/components/os/GlobalDomPanel'
import NextGlobalPanel from '@/components/os/NextGlobalPanel'
import TempoGlobalPanel from '@/components/os/TempoGlobalPanel'
import TempoPanel from '@/components/os/TempoPanel'
import AccuteGlobalPanel from '@/components/os/AccuteGlobalPanel'
import AccutePanel from '@/components/os/AccutePanel'
import RenkoFootprintPanel from '@/components/os/RenkoFootprintPanel'
import VolumeFootprintPanel from '@/components/os/VolumeFootprintPanel'
import TickVolumePanel from '@/components/os/TickVolumePanel'
import TickSmcPanel from '@/components/os/TickSmcPanel'
import TickOraclePanel from '@/components/os/TickOraclePanel'
import TickTechnicalPanel from '@/components/os/TickTechnicalPanel'
import TickFootprintPanel from '@/components/os/TickFootprintPanel'
import TickPatternsPanel from '@/components/os/TickPatternsPanel'
import PairComparePanel from '@/components/os/PairComparePanel'
import PairSignalPanel, { type PatternDetail } from '@/components/os/PairSignalPanel'
import MarkovPanel from '@/components/os/MarkovPanel'
import { DeltaFootprintView } from '@/components/os/OrderFlowPanel'
import CandleMathView from '@/components/os/CandleMathView'
import { FullscreenBackdrop, FullscreenButton } from '@/components/os/FullscreenButton'
import QuantPanel from '@/components/os/QuantPanel'
import TradeTicket, { type TicketPrefill } from '@/components/os/TradeTicket'
import Copilot from '@/components/os/Copilot'
import BottomTabs from '@/components/os/BottomTabs'
import type {
  AccountState,
  AlertRow,
  AnalysisResult,
  AssetRow,
  BotRow,
  Candle,
  ChartType,
  IndicatorSeries,
  MetaTraderStatus,
  OmniTraderStatus,
  OsMode,
  OsModeStatus,
  Position,
  RegistryEntry,
  RiskConfig,
  StrategyInfo,
  Timeframe,
} from '@/lib/os/client'
import { CHART_TYPES, getCandles, osGet, osPost, TIMEFRAME_SECONDS, useOSFeed } from '@/lib/os/client'
import type { ChartSignal } from '@/lib/os/client'

const BOOT_MSGS = [
  'mounting kernel plugins…',
  'universe: 115 instruments online (forex · otc · crypto · commodities · stocks · indices)',
  'registry: 103 indicators · 35 candlestick + chart patterns armed',
  'analytics: markov + montecarlo engines fitted',
  'execution: binary · turbo · digital · cfd broker + risk manager ready',
  'sentinel: circuit breakers armed · exposure caps · trade throttle',
  'watchdog: strategy drift guardian watching the bot fleet',
  'IQAIR//OS ready',
]

interface ActiveIndicator {
  id: string
  params?: Record<string, number>
}

// indicator selection persistence - the chart starts CLEAN (no default
// overlays) and whatever the operator adds survives a page refresh
const INDICATOR_STORAGE_KEY = 'iqos.activeIndicators.v1'

// left-dock panel visibility: lets the operator hide a panel (e.g. "Yesterday
// @ Now", "Cointegration") out of the open strip entirely instead of just
// closing it each time - it stays hidden across reloads until re-checked in
// the Panels settings menu. Nothing is deleted, this only gates rendering.
type PanelId = 'signals' | 'yday' | 'leadlag' | 'distill' | 'cointegration' | 'volarb' | 'triangulation' | 'adxPatternBias' | 'shockPressure' | 'renkoFootprint' | 'renkoFootprintOtc' | 'volumeFootprint' | 'tickVolume' | 'tickSmc' | 'tickOracle' | 'tickTechnical' | 'tickFootprint' | 'tickPatterns' | 'pairCompare' | 'pairSignal' | 'oracle' | 'nextExpiry' | 'nextExpiryGlobal' | 'technical' | 'technicalGlobal' | 'reversal' | 'reversalGlobal' | 'nextGlobal' | 'tempo' | 'tempoGlobal' | 'accute' | 'accuteGlobal' | 'smcRecent' | 'smcGlobal' | 'globalDom' | 'mrcPredict' | 'pm' | 'pmGlobal' | 'renkoReversal' | 'kagiReversal' | 'signalPanel' | 'signalGlobal' | 'regimePanel' | 'weisWave' | 'weisWaveGlobal'
const PANEL_META: { id: PanelId; label: string }[] = [
  { id: 'signals', label: 'Chart Signals' },
  { id: 'yday', label: 'Yesterday @ Now' },
  { id: 'leadlag', label: 'Lead-Lag' },
  { id: 'distill', label: 'Chart Distill' },
  { id: 'cointegration', label: 'Cointegration' },
  { id: 'volarb', label: 'Vol Arb' },
  { id: 'triangulation', label: 'Triangulation' },
  { id: 'adxPatternBias', label: 'ADX/DI + Pattern' },
  { id: 'shockPressure', label: 'Shock + Pressure' },
  { id: 'renkoFootprint', label: 'Renko + Footprint' },
  { id: 'renkoFootprintOtc', label: 'Renko + OTC Footprint' },
  { id: 'volumeFootprint', label: 'Volume + Footprint' },
  { id: 'tickVolume', label: 'Ticks + Volume' },
  { id: 'tickSmc', label: 'Tick SMC' },
  { id: 'tickOracle', label: 'Tick Oracle' },
  { id: 'tickTechnical', label: 'Tick Technical' },
  { id: 'tickFootprint', label: 'Tick Footprint' },
  { id: 'tickPatterns', label: 'Tick Patterns' },
  { id: 'pairCompare', label: 'Pair Compare' },
  { id: 'pairSignal', label: 'Pair Signal' },
  { id: 'oracle', label: 'Next-Candle Oracle' },
  { id: 'nextExpiry', label: 'Next-Expiry Oracle' },
  { id: 'nextExpiryGlobal', label: 'Next-Expiry Global' },
  { id: 'technical', label: 'Technical' },
  { id: 'technicalGlobal', label: 'Technical Global' },
  { id: 'reversal', label: 'Reversal' },
  { id: 'reversalGlobal', label: 'Reversal Global' },
  { id: 'nextGlobal', label: 'Next Global' },
  { id: 'tempo', label: 'Tempo' },
  { id: 'tempoGlobal', label: 'Tempo Global' },
  { id: 'accute', label: 'Accute' },
  { id: 'accuteGlobal', label: 'Accute Global' },
  { id: 'smcRecent', label: 'SMC Recent' },
  { id: 'smcGlobal', label: 'SMC Global' },
  { id: 'globalDom', label: 'Global Dom' },
  { id: 'mrcPredict', label: 'MRC Predict' },
  { id: 'renkoReversal', label: 'Renko Reversal' },
  { id: 'kagiReversal', label: 'Kagi Reversal' },
  { id: 'signalPanel', label: 'Signal' },
  { id: 'signalGlobal', label: 'Signal Global' },
  { id: 'regimePanel', label: 'Regime' },
  { id: 'weisWave', label: 'Weis PM' },
  { id: 'weisWaveGlobal', label: 'Weis PM Global' },
]
const DEFAULT_PANEL_VISIBILITY: Record<PanelId, boolean> = {
  signals: true,
  yday: true,
  leadlag: true,
  distill: true,
  cointegration: true,
  volarb: true,
  triangulation: true,
  adxPatternBias: true,
  shockPressure: true,
  renkoFootprint: true,
  renkoFootprintOtc: true,
  volumeFootprint: true,
  tickVolume: true,
  tickSmc: true,
  tickOracle: true,
  tickTechnical: true,
  tickFootprint: true,
  tickPatterns: true,
  pairCompare: true,
  pairSignal: true,
  oracle: true,
  nextExpiry: true,
  nextExpiryGlobal: true,
  technical: true,
  technicalGlobal: true,
  reversal: true,
  reversalGlobal: true,
  nextGlobal: true,
  tempo: true,
  tempoGlobal: true,
  accute: true,
  accuteGlobal: true,
  smcRecent: true,
  smcGlobal: true,
  globalDom: true,
  mrcPredict: true,
  pm: true,
  pmGlobal: true,
  renkoReversal: true,
  kagiReversal: true,
  signalPanel: true,
  signalGlobal: true,
  regimePanel: true,
  weisWave: true,
  weisWaveGlobal: true,
}
const PANEL_VISIBILITY_STORAGE_KEY = 'iqos.panelVisibility.v1'

/** Desktop = the resizable 3-dock workspace; below lg the OS stacks into one scrollable column. */
function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(false)
  useEffect(() => {
    const mql = window.matchMedia('(min-width: 1024px)')
    const onChange = () => setIsDesktop(mql.matches)
    onChange()
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return isDesktop
}

export default function OSPage() {
  const [assets, setAssets] = useState<AssetRow[]>([])
  const [asset, setAsset] = useState('EURUSD')
  const [tf, setTf] = useState<Timeframe>('1m')
  // "latest selection" ref, kept current on every render (not in an effect,
  // so it is already correct by the time any in-flight promise's .then()
  // checks it). loadCandles/loadAnalysis compare against this before
  // committing state, so a slow response for a pair the user has since
  // switched away from (or switched A->B->A fast enough that an old A
  // response lands after B's) gets dropped instead of silently overwriting
  // the currently-selected pair's stats with a stale/wrong pair's data.
  const latestAssetRef = useRef(asset)
  const latestTfRef = useRef(tf)
  latestAssetRef.current = asset
  latestTfRef.current = tf
  // which panel shows in the Markov-Chain slot next to Confluence Signal -
  // additive toggle, defaults to the existing Markov view so nothing changes
  // for users who never touch it
  const [markovSlotView, setMarkovSlotView] = useState<'markov' | 'delta' | 'candlemath'>('markov')
  // the Delta view in that slot is cramped (small grid cell) - lets it zoom
  // into the same fullscreen overlay pattern used by Confluence Signal / Markov Chain
  const [deltaSlotFull, setDeltaSlotFull] = useState(false)
  // same idea for the Candle Math sub-tab - kept as its own boolean (rather
  // than generalizing deltaSlotFull into a shared "which sub-tab is full"
  // flag) so the two fullscreen states stay independent and the existing
  // Delta wiring above is untouched.
  const [candleMathSlotFull, setCandleMathSlotFull] = useState(false)
  // Task 59: bumps on every closed candle for the current pair - the Delta /
  // Candle-Math / Volume-Profile views subscribe to this to re-fetch instead
  // of sitting frozen next to the live chart.
  const [closedTick, setClosedTick] = useState(0)
  // Task 59: last /analysis fetch failed (thin history, kernel restart) - the
  // cards keep showing the previous result, so surface that honestly.
  const [analysisStale, setAnalysisStale] = useState(false)
  const assetRef = useRef(asset)
  const [candles, setCandles] = useState<Candle[]>([])
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null)
  // mirrors the Pair Signal panel's top candle/HA pattern hover-detail into
  // the top-left brand header, so it's visible without hovering (see
  // MenuBar's candleDetail/haDetail props)
  const [pairDetail, setPairDetail] = useState<{
    candle: PatternDetail | null
    ha: PatternDetail | null
    poc: PatternDetail | null
    ou: PatternDetail | null
    adx: PatternDetail | null
    delta: PatternDetail | null
    smc: PatternDetail | null
    smcNow: PatternDetail | null
  }>({ candle: null, ha: null, poc: null, ou: null, adx: null, delta: null, smc: null, smcNow: null })
  const [account, setAccount] = useState<AccountState | null>(null)
  const accountRef = useRef<AccountState | null>(null)
  // mirror state into refs for callbacks that must not re-bind - done in an
  // effect, not during render, since writing to a ref's .current while
  // rendering is unsafe under concurrent rendering/StrictMode (a render can
  // be thrown away or run twice, leaving the ref out of sync with state)
  useEffect(() => {
    assetRef.current = asset
  }, [asset])
  useEffect(() => {
    accountRef.current = account
  }, [account])
  const [risk, setRisk] = useState<RiskConfig | null>(null)
  const [positions, setPositions] = useState<Position[]>([])
  const [history, setHistory] = useState<Position[]>([])
  const [alerts, setAlerts] = useState<AlertRow[]>([])
  const [strategies, setStrategies] = useState<StrategyInfo[]>([])
  const [bots, setBots] = useState<BotRow[]>([])
  const [screenerLive, setScreenerLive] = useState(0)
  const [prices, setPrices] = useState<Record<string, { price: number; dir: number }>>({})
  const [bootLine, setBootLine] = useState(0)
  const [connected, setConnected] = useState(false)
  const [chartType, setChartType] = useState<ChartType>('renko')
  // every pick the user (or Copilot / a Studio button) makes is remembered, so a refresh reopens the chart type they were on
  const pickChartType = (c: ChartType) => { setChartType(c); try { localStorage.setItem('iqos.chartType', c) } catch { /* private mode */ } }
  const [pickerOpen, setPickerOpen] = useState(false)
  const [drawPickerOpen, setDrawPickerOpen] = useState(false)
  useEffect(() => { const o = () => setDrawPickerOpen(true); window.addEventListener('msl-open-drawing-library', o); return () => window.removeEventListener('msl-open-drawing-library', o) }, [])
  const [signalsOpen, setSignalsOpen] = useState(false)
  // left dock has six sidebar modes now: the chart-signals scanner, the
  // same-time-yesterday replay, the lead-lag correlation scanner, the
  // chart-signals distill (Kalman-OU-smoothed vote) panel, cointegration
  // (Engle-Granger pairs), and volatility arb (close-vs-range vol) - one
  // open at a time, the open strip shows all six buttons when none is
  const [ydayOpen, setYdayOpen] = useState(false)
  const [leadlagOpen, setLeadlagOpen] = useState(false)
  const [distillOpen, setDistillOpen] = useState(false)
  const [cointegrationOpen, setCointegrationOpen] = useState(false)
  const [volarbOpen, setVolarbOpen] = useState(false)
  const [triangulationOpen, setTriangulationOpen] = useState(false)
  const [adxPatternBiasOpen, setAdxPatternBiasOpen] = useState(false)
  const [shockPressureOpen, setShockPressureOpen] = useState(false)
  const [oracleOpen, setOracleOpen] = useState(false)
  const [nextExpiryOpen, setNextExpiryOpen] = useState(false)
  const [nextExpiryGlobalOpen, setNextExpiryGlobalOpen] = useState(false)
  const [technicalOpen, setTechnicalOpen] = useState(false)
  const [technicalGlobalOpen, setTechnicalGlobalOpen] = useState(false)
  const [reversalOpen, setReversalOpen] = useState(false)
  const [reversalGlobalOpen, setReversalGlobalOpen] = useState(false)
  const [mrcPredictOpen, setMrcPredictOpen] = useState(false)
  const [pmOpen, setPmOpen] = useState<null | 'pm' | 'global'>(null)
  const [signalPanelOpen, setSignalPanelOpen] = useState(false)
  const [signalGlobalOpen, setSignalGlobalOpen] = useState(false)
  const [regimePanelOpen, setRegimePanelOpen] = useState(false)
  const [weisWaveOpen, setWeisWaveOpen] = useState(false)
  const [weisWaveGlobalOpen, setWeisWaveGlobalOpen] = useState(false)
  const [weisWaveAsset, setWeisWaveAsset] = useState<string | null>(null)
  const [renkoReversalOpen, setRenkoReversalOpen] = useState(false)
  const [kagiReversalOpen, setKagiReversalOpen] = useState(false)
  const [smcRecentOpen, setSmcRecentOpen] = useState(false)
  const [smcGlobalOpen, setSmcGlobalOpen] = useState(false)
  const [globalDomOpen, setGlobalDomOpen] = useState(false)
  const [nextGlobalOpen, setNextGlobalOpen] = useState(false)
  const [tempoOpen, setTempoOpen] = useState(false)
  const [tempoGlobalOpen, setTempoGlobalOpen] = useState(false)
  const [accuteOpen, setAccuteOpen] = useState(false)
  const [accuteGlobalOpen, setAccuteGlobalOpen] = useState(false)
  const [renkoFootprintOpen, setRenkoFootprintOpen] = useState(false)
  const [renkoFootprintOtcOpen, setRenkoFootprintOtcOpen] = useState(false)
  const [volumeFootprintOpen, setVolumeFootprintOpen] = useState(false)
  const [tickVolumeOpen, setTickVolumeOpen] = useState(false)
  const [tickSmcOpen, setTickSmcOpen] = useState(false)
  const [tickOracleOpen, setTickOracleOpen] = useState(false)
  const [tickTechnicalOpen, setTickTechnicalOpen] = useState(false)
  const [tickFootprintOpen, setTickFootprintOpen] = useState(false)
  const [tickPatternsOpen, setTickPatternsOpen] = useState(false)
  const [pairCompareOpen, setPairCompareOpen] = useState(false)
  const [pairSignalOpen, setPairSignalOpen] = useState(false)
  // panel visibility (Panels settings menu) - which of the above are even
  // offered in the open strip at all. Defaults to everything visible so a
  // first-ever load (or corrupt/missing storage) matches today's behavior.
  const [panelVisibility, setPanelVisibility] = useState<Record<PanelId, boolean>>(DEFAULT_PANEL_VISIBILITY)
  const [panelSettingsOpen, setPanelSettingsOpen] = useState(false)
  const [registry, setRegistry] = useState<RegistryEntry[]>([])
  const [activeOverlays, setActiveOverlays] = useState<ActiveIndicator[]>([])
  const [activeSubs, setActiveSubs] = useState<ActiveIndicator[]>([])
  const [overlaySeries, setOverlaySeries] = useState<IndicatorSeries[]>([])
  // Indicator Studio / Chart Studio (components/os/MslStudio.tsx) talk to the chart through window events: add a library indicator, pick a chart type, refresh the library after a save
  useEffect(() => {
    const reloadReg = () => void osGet<{ ok: boolean; indicators: RegistryEntry[] }>('/indicators').then((d) => { if (d.ok) setRegistry(d.indicators) })
    const add = (e: Event) => {
      const d = (e as CustomEvent).detail as { id: string; pane: 'overlay' | 'sub' }
      if (!d?.id) return
      if (d.pane === 'overlay') setActiveOverlays((prev) => [...prev.filter((o) => o.id !== d.id), { id: d.id }])
      else setActiveSubs((prev) => (prev.some((o) => o.id === d.id) ? prev : [...prev, { id: d.id }]))
    }
    const ct = (e: Event) => { const d = (e as CustomEvent).detail as { id: string }; if (d?.id) pickChartType(d.id as ChartType) }
    window.addEventListener('msl-indicators-changed', reloadReg)
    window.addEventListener('msl-add-indicator', add)
    window.addEventListener('msl-set-chart-type', ct)
    return () => { window.removeEventListener('msl-indicators-changed', reloadReg); window.removeEventListener('msl-add-indicator', add); window.removeEventListener('msl-set-chart-type', ct) }
  }, [])
  // localStorage hydration gate: first render matches the server (empty),
  // the saved selection is restored post-mount, then every change is saved
  const [indicatorsHydrated, setIndicatorsHydrated] = useState(false)
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(INDICATOR_STORAGE_KEY)
      if (raw) {
        const d = JSON.parse(raw) as { overlays?: ActiveIndicator[]; subs?: ActiveIndicator[] }
        const valid = (a: unknown): a is ActiveIndicator[] =>
          Array.isArray(a) && a.every((o) => o && typeof o === 'object' && typeof (o as ActiveIndicator).id === 'string')
        // chart overlays (MAs, custom MSL overlays, ...) are restored too unless Settings > Chart > "Remember overlays" is switched off (a forgotten overlay re-appearing after reload was the reason they used to be dropped)
        if (valid(d.subs)) setActiveSubs(d.subs)
        if (window.localStorage.getItem('iqos.rememberOverlays') !== '0' && valid(d.overlays)) setActiveOverlays(d.overlays)
      }
    } catch {
      /* corrupt storage - start clean */
    }
    setIndicatorsHydrated(true)
  }, [])
  useEffect(() => {
    if (!indicatorsHydrated) return
    try {
      window.localStorage.setItem(INDICATOR_STORAGE_KEY, JSON.stringify({ overlays: window.localStorage.getItem('iqos.rememberOverlays') === '0' ? [] : activeOverlays, subs: activeSubs }))
    } catch {
      /* storage unavailable (private mode) - selection just won't persist */
    }
  }, [indicatorsHydrated, activeOverlays, activeSubs])
  // panel visibility persistence - same hydration-gate pattern as indicators
  // above (first render must match the server/default-all-true, or React
  // complains about a hydration mismatch)
  const [panelVisibilityHydrated, setPanelVisibilityHydrated] = useState(false)
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(PANEL_VISIBILITY_STORAGE_KEY)
      if (raw) {
        const d = JSON.parse(raw) as Partial<Record<PanelId, boolean>>
        setPanelVisibility((v) => ({ ...v, ...d }))
      }
    } catch {
      /* corrupt storage - start with everything visible */
    }
    setPanelVisibilityHydrated(true)
  }, [])
  useEffect(() => {
    if (!panelVisibilityHydrated) return
    try {
      window.localStorage.setItem(PANEL_VISIBILITY_STORAGE_KEY, JSON.stringify(panelVisibility))
    } catch {
      /* storage unavailable (private mode) - selection just won't persist */
    }
  }, [panelVisibilityHydrated, panelVisibility])
  // unchecking a panel that's currently open closes it too - otherwise it'd
  // stay open (just no longer reachable from the strip) until manually closed
  const togglePanelVisible = useCallback((id: PanelId) => {
    setPanelVisibility((v) => {
      const next = { ...v, [id]: !v[id] }
      if (!next[id]) {
        if (id === 'signals') setSignalsOpen(false)
        else if (id === 'yday') setYdayOpen(false)
        else if (id === 'leadlag') setLeadlagOpen(false)
        else if (id === 'distill') setDistillOpen(false)
        else if (id === 'cointegration') setCointegrationOpen(false)
        else if (id === 'volarb') setVolarbOpen(false)
        else if (id === 'triangulation') setTriangulationOpen(false)
        else if (id === 'adxPatternBias') setAdxPatternBiasOpen(false)
        else if (id === 'shockPressure') setShockPressureOpen(false)
        else if (id === 'oracle') setOracleOpen(false)
        else if (id === 'nextExpiry') setNextExpiryOpen(false)
        else if (id === 'nextExpiryGlobal') setNextExpiryGlobalOpen(false)
        else if (id === 'technical') setTechnicalOpen(false)
        else if (id === 'technicalGlobal') setTechnicalGlobalOpen(false)
        else if (id === 'reversal') setReversalOpen(false)
        else if (id === 'reversalGlobal') setReversalGlobalOpen(false)
        else if (id === 'mrcPredict') setMrcPredictOpen(false)
        else if (id === 'pm' || id === 'pmGlobal') setPmOpen(null)
        else if (id === 'renkoReversal') setRenkoReversalOpen(false)
        else if (id === 'kagiReversal') setKagiReversalOpen(false)
        else if (id === 'smcRecent') setSmcRecentOpen(false)
        else if (id === 'smcGlobal') setSmcGlobalOpen(false)
        else if (id === 'globalDom') setGlobalDomOpen(false)
        else if (id === 'nextGlobal') setNextGlobalOpen(false)
        else if (id === 'tempo') setTempoOpen(false)
        else if (id === 'tempoGlobal') setTempoGlobalOpen(false)
        else if (id === 'accute') setAccuteOpen(false)
        else if (id === 'accuteGlobal') setAccuteGlobalOpen(false)
        else if (id === 'renkoFootprint') setRenkoFootprintOpen(false)
        else if (id === 'renkoFootprintOtc') setRenkoFootprintOtcOpen(false)
        else if (id === 'volumeFootprint') setVolumeFootprintOpen(false)
        else if (id === 'tickVolume') setTickVolumeOpen(false)
        else if (id === 'tickSmc') setTickSmcOpen(false)
        else if (id === 'tickOracle') setTickOracleOpen(false)
        else if (id === 'tickTechnical') setTickTechnicalOpen(false)
        else if (id === 'tickFootprint') setTickFootprintOpen(false)
        else if (id === 'pairCompare') setPairCompareOpen(false)
        else if (id === 'pairSignal') setPairSignalOpen(false)
        else if (id === 'signalPanel') setSignalPanelOpen(false)
        else if (id === 'signalGlobal') setSignalGlobalOpen(false)
        else if (id === 'regimePanel') setRegimePanelOpen(false)
        else if (id === 'weisWave') setWeisWaveOpen(false)
        else if (id === 'weisWaveGlobal') setWeisWaveGlobalOpen(false)
      }
      return next
    })
  }, [])
  const pricesRef = useRef<Record<string, { price: number; dir: number }>>({})
  const isDesktop = useIsDesktop()

  const pushToast = useCallback((level: AlertRow['level'], message: string) => {
    if (level === 'success') toast.success(message)
    else if (level === 'danger') toast.error(message)
    else if (level === 'warn') toast.warning(message)
    else toast.message(message)
  }, [])

  // kernel keeper: make sure trading-core is alive (spawns it via the server
  // if the port is dark) - called on boot and whenever the feed reconnects
  const ensureKernel = useCallback(async () => {
    try {
      const res = await fetch('/api/kernel', { cache: 'no-store' })
      const d = (await res.json()) as { ok: boolean; kernel?: string }
      if (!d.ok && d.kernel === 'spawn-failed') pushToast('danger', 'Kernel keeper could not start trading-core on :3030')
    } catch {
      /* keeper route unreachable - keep booting anyway */
    }
  }, [pushToast])

  // boot sequence animation
  useEffect(() => {
    if (bootLine >= BOOT_MSGS.length) return
    const t = setTimeout(() => setBootLine((b) => b + 1), 260)
    return () => clearTimeout(t)
  }, [bootLine])

  const loadAssets = useCallback(async () => {
    try {
      const d = await osGet<{ ok: boolean; assets: AssetRow[]; activeAsset: string }>('/assets')
      if (d.ok) {
        // the kernel serves the correct universe per account source:
        // paper = 115-pair sim universe, IQ = the account's OWN instruments
        // (no frontend filtering - never mix the two worlds)
        setAssets(d.assets)
        setPrices((prev) => {
          const next = { ...prev }
          for (const a of d.assets) next[a.ticker] = next[a.ticker] ?? { price: a.price, dir: 0 }
          return next
        })
      }
    } catch {
      pushToast('danger', 'Cannot reach trading-core on :3030 - is the kernel running?')
    }
  }, [pushToast])

  // IQ mode: the account's instrument table takes IQ ~90s to produce on the
  // first pull (sidecar metadata round-trip). The kernel serves cached rows
  // instantly and refreshes in the background - keep re-pulling every 4s
  // until the table lands, then the normal data flow takes over.
  useEffect(() => {
    if (account?.source !== 'iq' || assets.length > 0) return
    const t = setTimeout(() => void loadAssets(), 4000)
    return () => clearTimeout(t)
  }, [account?.source, assets.length, loadAssets])

  // IQ watch-list prices: the kernel only ticks the ACTIVE asset, so the
  // MarketWatch reports the rows it is actually displaying and we batch-fetch
  // just those (sidecar serves last 1m closes, cached 30s per ticker).
  const visibleTickersRef = useRef<string[]>([])
  const watchFetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const fetchWatchPrices = useCallback(async () => {
    const tickers = visibleTickersRef.current
    if (!tickers.length) return
    try {
      const d = await osPost<{ ok: boolean; prices?: Record<string, number> }>('/prices', { tickers })
      if (!d.ok || !d.prices) return
      for (const [t, p] of Object.entries(d.prices)) {
        // the ACTIVE chart asset is ticked by the kernel's 4s live poll -
        // never let this batch (sidecar-cached up to 30s) overwrite it with
        // a staler number, which made the chart/watch price appear frozen
        if (t === assetRef.current) continue
        const price = Number(p)
        if (!Number.isFinite(price) || price <= 0) continue
        const before = pricesRef.current[t]
        pricesRef.current[t] = { price, dir: before ? Math.sign(price - before.price) : 0 }
      }
      setPrices({ ...pricesRef.current })
    } catch {
      // kernel busy / offline - the next poll retries
    }
  }, [])

  const handleVisibleTickers = useCallback(
    (tickers: string[]) => {
      visibleTickersRef.current = tickers
      // snappy first paint of a new window (scroll / tab / search change)
      if (watchFetchTimer.current) clearTimeout(watchFetchTimer.current)
      watchFetchTimer.current = setTimeout(() => void fetchWatchPrices(), 700)
    },
    [fetchWatchPrices]
  )

  useEffect(() => {
    const t = setInterval(() => void fetchWatchPrices(), 8000)
    return () => {
      clearInterval(t)
      if (watchFetchTimer.current) clearTimeout(watchFetchTimer.current)
    }
  }, [fetchWatchPrices])

  // Yesterday-echo click-through focus: the target asset, the epoch-seconds
  // window to scroll onto, and a nonce (one deep load + one scroll per click).
  // focusRef mirrors the state so loadCandles reads it without stale closures,
  // and so the asset switch the jump itself triggers keeps the focus alive.
  type YdayFocus = { asset: string; from: number; to: number; nonce: number }
  const [focus, setFocus] = useState<YdayFocus | null>(null)
  const focusRef = useRef<YdayFocus | null>(null)

  const loadCandles = useCallback(async (a: string, t: Timeframe) => {
    // an active focus for THIS asset asks for the deep read: enough bars to
    // cover the window plus context, so the T-24h story is really on the chart
    const f = focusRef.current
    if (f && f.asset === a) {
      const tfSec = TIMEFRAME_SECONDS[t] ?? 60
      const need = Math.min(4000, Math.max(320, Math.ceil((Date.now() / 1000 - f.from) / tfSec) + 8))
      const d = await getCandles(a, t, { limit: need, deep: true })
      // dropped: the user has since switched to a different pair/timeframe,
      // and this response no longer belongs to the current selection
      if (latestAssetRef.current !== a || latestTfRef.current !== t) return
      if (d.ok) setCandles(d.candles)
      return
    }
    const d = await getCandles(a, t, { limit: 320 })
    if (latestAssetRef.current !== a || latestTfRef.current !== t) return
    if (d.ok) setCandles(d.candles)
  }, [])

  const loadAnalysis = useCallback(async (a: string, t: Timeframe) => {
    try {
      const d = await osGet<{ ok: boolean; analysis: AnalysisResult }>(`/analysis`, { asset: a, tf: t })
      // same stale-response guard as loadCandles above
      if (latestAssetRef.current !== a || latestTfRef.current !== t) return
      if (d.ok) {
        setAnalysis(d.analysis)
        setAnalysisStale(false)
      }
    } catch {
      if (latestAssetRef.current !== a || latestTfRef.current !== t) return
      // analysis needs more candles - keep the last good result on screen
      // (Task 59: but SAY so instead of silently showing stale data)
      setAnalysisStale(true)
    }
  }, [])

  const loadAccount = useCallback(async () => {
    const d = await osGet<{ ok: boolean; account: AccountState; risk: RiskConfig }>('/account')
    if (d.ok) {
      setAccount(d.account)
      setRisk(d.risk)
    }
  }, [])

  const loadPositions = useCallback(async () => {
    const [o, h] = await Promise.all([
      osGet<{ ok: boolean; positions: Position[] }>('/positions', { status: 'open' }),
      osGet<{ ok: boolean; positions: Position[] }>('/positions', { status: 'closed' }),
    ])
    if (o.ok) setPositions(o.positions)
    if (h.ok) setHistory(h.positions.slice(0, 60))
  }, [])

  // positions polling - self-heals the blotter if a positionOpened/
  // positionClosed socket event is ever missed (reconnect gap, dropped
  // packet, a code path that settles/opens a position without emitting),
  // the same defensive cadence sentinel/watchdog/mode already use below
  useEffect(() => {
    const t = setInterval(() => void loadPositions(), 5000)
    return () => clearInterval(t)
  }, [loadPositions])

  const loadBots = useCallback(async () => {
    try {
      const d = await osGet<{ ok: boolean; bots: BotRow[] }>('/bots')
      if (d.ok) setBots(d.bots)
    } catch {
      // autopilot endpoints need a kernel with the bot plugin - ignore until then
    }
  }, [])

  // Strategy catalog - was fetched ONCE on initial load, so a strategy saved
  // or deleted afterwards (a Strategy Lab "save as new AI Lab strategy", a
  // new Meta Strategy Lab combo) never appeared in the Bots/Auto Trader
  // pickers until a full page refresh. Re-fetched on the same cadence as
  // loadBots (both are cheap, in-memory reads on the kernel side) so newly
  // saved custom:/meta: strategies show up live.
  const loadStrategies = useCallback(async () => {
    try {
      const d = await osGet<{ ok: boolean; strategies: StrategyInfo[] }>('/strategies')
      if (d.ok) setStrategies(d.strategies)
    } catch {
      // kernel not up yet
    }
  }, [])

  // sentinel status polling - feeds the governance chip in the status bar
  const [sentinelArmed, setSentinelArmed] = useState(false)
  useEffect(() => {
    const poll = () =>
      void osGet<{ ok: boolean; armed: boolean }>('/sentinel')
        .then((d) => setSentinelArmed(Boolean(d.ok && d.armed)))
        .catch(() => setSentinelArmed(false))
    poll()
    const t = setInterval(poll, 5000)
    return () => clearInterval(t)
  }, [])

  // watchdog status polling - feeds the strategy-health chip in the status bar
  const [watchdogStopped, setWatchdogStopped] = useState(0)
  useEffect(() => {
    const poll = () =>
      void osGet<{ ok: boolean; summary: { hold: number; disarmed: number } }>('/watchdog')
        .then((d) => setWatchdogStopped(d.ok ? d.summary.hold + d.summary.disarmed : 0))
        .catch(() => setWatchdogStopped(0))
    poll()
    const t = setInterval(poll, 10000)
    return () => clearInterval(t)
  }, [])

  // archive depth polling - feeds the deep-history chip in the status bar
  const [archiveBars, setArchiveBars] = useState(0)
  useEffect(() => {
    const poll = () =>
      void osGet<{ ok: boolean; stats: { rows: number } }>('/archive')
        .then((d) => setArchiveBars(d.ok ? d.stats.rows : 0))
        .catch(() => setArchiveBars(0))
    poll()
    const t = setInterval(poll, 30000)
    return () => clearInterval(t)
  }, [])

  // os mode polling - feeds the menu-bar toggle, the autonomy chip in the
  // status bar and the auto-trader strip in the Autopilot panel
  const [modeStatus, setModeStatus] = useState<OsModeStatus | null>(null)
  const loadMode = useCallback(async () => {
    try {
      const d = await osGet<{ ok: boolean } & OsModeStatus>('/mode')
      if (d.ok)
        setModeStatus({ mode: d.mode, ts: d.ts, reason: d.reason, autotrader: d.autotrader })
    } catch {
      /* kernel not up yet */
    }
  }, [])
  useEffect(() => {
    void loadMode()
    const t = setInterval(() => void loadMode(), 5000)
    return () => clearInterval(t)
  }, [loadMode])
  const osMode: OsMode = modeStatus?.mode ?? 'human'

  // meta trader polling - "like the auto-trader, but without its
  // frictions" (plugins/metatrader.ts) - separate status/poll from the OS
  // mode above since it's its own engine with its own config, just gated
  // by the same mode switch.
  const [metaTraderStatus, setMetaTraderStatus] = useState<MetaTraderStatus | null>(null)
  const loadMetaTrader = useCallback(async () => {
    try {
      const d = await osGet<{ ok: boolean } & MetaTraderStatus>('/meta_trader_status')
      if (d.ok) setMetaTraderStatus({ enabled: d.enabled, mode: d.mode, active: d.active, config: d.config, runtime: d.runtime, sources: d.sources })
    } catch {
      /* kernel not up yet */
    }
  }, [])
  useEffect(() => {
    void loadMetaTrader()
    const t = setInterval(() => void loadMetaTrader(), 5000)
    return () => clearInterval(t)
  }, [loadMetaTrader])

  // omni trader polling - the 4th execution engine (plugins/omnitrader.ts),
  // sub-bar/tick-reactive. Same poll/status shape as meta trader above,
  // separate state since it's its own engine with its own config.
  const [omniTraderStatus, setOmniTraderStatus] = useState<OmniTraderStatus | null>(null)
  const loadOmniTrader = useCallback(async () => {
    try {
      const d = await osGet<{ ok: boolean } & OmniTraderStatus>('/omni_trader_status')
      if (d.ok) setOmniTraderStatus({ enabled: d.enabled, mode: d.mode, active: d.active, config: d.config, runtime: d.runtime })
    } catch {
      /* kernel not up yet */
    }
  }, [])
  useEffect(() => {
    void loadOmniTrader()
    const t = setInterval(() => void loadOmniTrader(), 5000)
    return () => clearInterval(t)
  }, [loadOmniTrader])

  // initial load
  useEffect(() => {
    void ensureKernel()
    void loadAssets()
    void loadAccount()
    void loadPositions()
    void loadBots()
    void loadStrategies()
    void osGet<{ ok: boolean; indicators: RegistryEntry[] }>('/indicators').then((d) => {
      if (d.ok) setRegistry(d.indicators)
    })
    void osGet<{ ok: boolean; alerts: AlertRow[] }>('/alerts').then((d) => {
      if (d.ok) setAlerts(d.alerts.slice(0, 40))
    })
  }, [loadAssets, loadAccount, loadPositions, loadBots, loadStrategies, ensureKernel])

  // if the feed stays dark, give the keeper a chance to revive the kernel
  useEffect(() => {
    if (connected) return
    const t = setTimeout(() => void ensureKernel(), 3000)
    return () => clearTimeout(t)
  }, [connected, ensureKernel])

  // bot fleet polling - keeps armed/P&L stats fresh without socket churn
  useEffect(() => {
    const t = setInterval(() => void loadBots(), 6000)
    return () => clearInterval(t)
  }, [loadBots])

  // strategy catalog polling - same cadence, so a strategy saved in another
  // tab (Strategy Lab, AI Lab, Meta Strategy Lab) appears in the Bots/Auto
  // Trader pickers without a page refresh
  useEffect(() => {
    const t = setInterval(() => void loadStrategies(), 6000)
    return () => clearInterval(t)
  }, [loadStrategies])

  // screener status polling - feeds the discovery chip in the status bar
  useEffect(() => {
    const poll = () =>
      void osGet<{ ok: boolean; status: { pairs: number } }>('/screener_status')
        .then((d) => setScreenerLive(d.ok ? d.status.pairs : 0))
        .catch(() => setScreenerLive(0))
    poll()
    const t = setInterval(poll, 10000)
    return () => clearInterval(t)
  }, [])

  // Drop stale overlay data the instant asset/tf changes, BEFORE the refetch
  // below resolves. Without this, ChartPanel briefly renders the OLD asset's
  // overlay values (wrong price magnitude/timestamps) against the NEW
  // asset's candles - since overlay lines share the main price scale with
  // the candlesticks, that stray old-asset data forces the shared scale to
  // stretch to fit it, squeezing the real candles into a thin strip and
  // leaving the stale overlay as a disconnected floating zig-zag (most of
  // its points get filtered out as out-of-range/non-finite). React commits
  // effects in declaration order, so this one clears state before the
  // overlay-refetch effect below kicks off its request.
  useEffect(() => {
    setOverlaySeries([])
  }, [asset, tf])

  // fetch overlay series when overlays/asset/tf change
  const overlayKey = useMemo(
    () => activeOverlays.map((o) => `${o.id}:${JSON.stringify(o.params ?? {})}`).join('|'),
    [activeOverlays]
  )
  useEffect(() => {
    if (!activeOverlays.length) {
      setOverlaySeries([])
      return
    }
    let cancelled = false
    void Promise.all(
      activeOverlays.map(async (o) => {
        const fetchParams: Record<string, string | number> = { id: o.id, asset, tf }
        if (o.params) for (const [k, v] of Object.entries(o.params)) fetchParams[`p_${k}`] = v
        try {
          const d = await osGet<{ ok: boolean; series: IndicatorSeries }>('/indicator', fetchParams)
          return d.ok ? d.series : null
        } catch {
          return null
        }
      })
    ).then((res) => {
      if (!cancelled) setOverlaySeries(res.filter((s): s is IndicatorSeries => s !== null))
    })
    return () => {
      cancelled = true
    }
  }, [overlayKey, asset, tf])

  // Drop stale analysis data the instant asset/tf changes, BEFORE the
  // refetch below resolves - same reasoning as the overlay-clear effect
  // above. Without this, SignalPanel/QuantPanel/IndicatorPanel/MarkovPanel
  // keep rendering the PREVIOUS pair's signal score/factors/indicators/quant
  // stats until the new /analysis response lands, which is exactly the
  // "switch pair but the old signal/stat sticks around" bug. React commits
  // effects in declaration order, so this one clears state before the
  // asset/tf-switch effect below kicks off its request.
  useEffect(() => {
    setAnalysis(null)
    setAnalysisStale(false)
  }, [asset, tf])

  // asset/tf switch
  useEffect(() => {
    if (!asset || !tf) return
    void loadCandles(asset, tf)
    void loadAnalysis(asset, tf)
  }, [asset, tf, loadCandles, loadAnalysis])

  const handleSelectAsset = useCallback((a: string) => {
    // a manual switch away from a yesterday-focus target drops the focus (the
    // deep bars stay until the next reload; re-clicking the chip re-jumps)
    if (focusRef.current && focusRef.current.asset !== a) {
      focusRef.current = null
      setFocus(null)
    }
    setAsset(a)
    // remember the operator's pair across page refreshes (the kernel
    // restores its own state on boot, the UI restores the selection here)
    try {
      localStorage.setItem('iqos.asset', a)
    } catch {
      /* private mode - non-fatal */
    }
    void osPost('/asset', { asset: a })
  }, [])

  // From the Next Global board: open a row's pair directly in the
  // per-asset Next-Candle Oracle panel (not just switch the chart to it) -
  // same asset-switch handleSelectAsset already does, plus swapping which
  // detail panel is showing.
  const handleOpenOracle = useCallback((a: string) => {
    handleSelectAsset(a)
    setNextGlobalOpen(false)
    setAccuteOpen(false)
    setTempoOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setOracleOpen(true)
  }, [handleSelectAsset])

  // From the Tempo Global board (or the Oracle panel's cross-nav button):
  // open a row's pair directly in the per-asset Tempo panel.
  const handleOpenTempo = useCallback((a: string) => {
    handleSelectAsset(a)
    setTempoGlobalOpen(false)
    setOracleOpen(false)
    setTempoOpen(true)
  }, [handleSelectAsset])

  // From the Accute Global board: open a row's pair directly in the
  // per-asset Accute panel.
  const handleOpenAccute = useCallback((a: string) => {
    handleSelectAsset(a)
    setAccuteGlobalOpen(false)
    setOracleOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setAccuteOpen(true)
  }, [handleSelectAsset])

  // From the SMC Global board, or from the Oracle/Accute panels' cross-nav
  // buttons: open a row's/the chart's pair directly in the per-asset SMC
  // Recent panel - same relationship handleOpenOracle/handleOpenAccute have
  // to their own Global boards.
  const handleOpenSmc = useCallback((a: string) => {
    handleSelectAsset(a)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setOracleOpen(false)
    setAccuteOpen(false)
    setSignalPanelOpen(false)
    setSignalGlobalOpen(false)
    setRegimePanelOpen(false)
    setWeisWaveOpen(false)
    setWeisWaveGlobalOpen(false)
    setSmcRecentOpen(true)
  }, [handleSelectAsset])

  // From the Next-Candle Oracle panel's cross-nav button: open the sibling
  // Next-Expiry Oracle on the same pair - the candle read says which way
  // the next bar leans, the expiry read says WHICH expiry to take.
  const handleOpenNextExpiry = useCallback((a: string) => {
    handleSelectAsset(a)
    setOracleOpen(false)
    setNextExpiryGlobalOpen(false)
    setNextExpiryOpen(true)
  }, [handleSelectAsset])

  // From the Next-Expiry panel's cross-nav button (or the strip): open the
  // whole-universe best-expiry board.
  const handleOpenNextExpiryGlobal = useCallback((a: string) => {
    if (a) handleSelectAsset(a)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(true)
  }, [handleSelectAsset])

  // From the Technical panel's cross-nav button (or the strip): the
  // investing.com-style per-timeframe technical summary for the chart's
  // pair (or a Technical Global row's pair).
  const handleOpenTechnical = useCallback((a: string) => {
    handleSelectAsset(a)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setTechnicalOpen(true)
  }, [handleSelectAsset])

  // From the Technical panel's cross-nav button (or the strip): open the
  // whole-universe technical consensus board.
  const handleOpenTechnicalGlobal = useCallback(() => {
    setTechnicalOpen(false)
    setReversalGlobalOpen(false)
    setTechnicalGlobalOpen(true)
  }, [])

  // From the Reversal panel's cross-nav button (or a Reversal Global row):
  // the "is a timeframe turning RIGHT NOW" radar for the chart's pair.
  const handleOpenReversal = useCallback((a: string) => {
    handleSelectAsset(a)
    setReversalGlobalOpen(false)
    setTechnicalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setReversalOpen(true)
  }, [handleSelectAsset])

  // From the Reversal panel's cross-nav button (or the strip): the
  // whole-universe reversal-urgency board.
  const handleOpenReversalGlobal = useCallback(() => {
    setReversalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalGlobalOpen(true)
  }, [])

  // Open the MRC Next-Movement Predictor for the chart's current pair.
  const handleOpenMrcPredict = useCallback((a: string) => {
    handleSelectAsset(a)
    setReversalOpen(false)
    setTechnicalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setMrcPredictOpen(true)
    setPmOpen(null)
  }, [handleSelectAsset])

  // Open the Signal panel (the Signal tab's clock, following the chart's pair) - closes every other left-dock panel.
  const handleOpenSignalPanel = useCallback(() => {
    setSignalsOpen(false)
    setYdayOpen(false)
    setLeadlagOpen(false)
    setDistillOpen(false)
    setCointegrationOpen(false)
    setVolarbOpen(false)
    setTriangulationOpen(false)
    setAdxPatternBiasOpen(false)
    setShockPressureOpen(false)
    setRenkoFootprintOpen(false)
    setRenkoFootprintOtcOpen(false)
    setVolumeFootprintOpen(false)
    setTickVolumeOpen(false)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickPatternsOpen(false)
    setPairCompareOpen(false)
    setPairSignalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setTechnicalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setReversalGlobalOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextGlobalOpen(false)
    setTempoOpen(false)
    setTempoGlobalOpen(false)
    setAccuteOpen(false)
    setAccuteGlobalOpen(false)
    setMrcPredictOpen(false)
    setPmOpen(null)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(false)
    setRegimePanelOpen(false)
    setWeisWaveOpen(false)
    setWeisWaveGlobalOpen(false)
    setSignalGlobalOpen(false)
    setSignalPanelOpen(true)
  }, [])

  // Open the Signal Global board (the Signal clock on every open pair) - closes every other left-dock panel.
  const handleOpenSignalGlobal = useCallback(() => {
    setSignalsOpen(false)
    setYdayOpen(false)
    setLeadlagOpen(false)
    setDistillOpen(false)
    setCointegrationOpen(false)
    setVolarbOpen(false)
    setTriangulationOpen(false)
    setAdxPatternBiasOpen(false)
    setShockPressureOpen(false)
    setRenkoFootprintOpen(false)
    setRenkoFootprintOtcOpen(false)
    setVolumeFootprintOpen(false)
    setTickVolumeOpen(false)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickPatternsOpen(false)
    setPairCompareOpen(false)
    setPairSignalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setTechnicalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setReversalGlobalOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextGlobalOpen(false)
    setTempoOpen(false)
    setTempoGlobalOpen(false)
    setAccuteOpen(false)
    setAccuteGlobalOpen(false)
    setMrcPredictOpen(false)
    setPmOpen(null)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(false)
    setRegimePanelOpen(false)
    setWeisWaveOpen(false)
    setWeisWaveGlobalOpen(false)
    setSignalPanelOpen(false)
    setSignalGlobalOpen(true)
  }, [])

  // Open the Regime panel (the Regime tab's four lists, stacked) - closes every other left-dock panel.
  // PM / PM Global panels (left dock): close every other left-dock panel, then open ours.
  const handleOpenPm = useCallback((a?: string) => {
    if (a) handleSelectAsset(a)
    setSignalPanelOpen(false)
    setSignalGlobalOpen(false)
    setSignalsOpen(false)
    setYdayOpen(false)
    setLeadlagOpen(false)
    setDistillOpen(false)
    setCointegrationOpen(false)
    setVolarbOpen(false)
    setTriangulationOpen(false)
    setAdxPatternBiasOpen(false)
    setShockPressureOpen(false)
    setRenkoFootprintOpen(false)
    setRenkoFootprintOtcOpen(false)
    setVolumeFootprintOpen(false)
    setTickVolumeOpen(false)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickPatternsOpen(false)
    setPairCompareOpen(false)
    setPairSignalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setTechnicalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setReversalGlobalOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextGlobalOpen(false)
    setTempoOpen(false)
    setTempoGlobalOpen(false)
    setAccuteOpen(false)
    setAccuteGlobalOpen(false)
    setMrcPredictOpen(false)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(false)

    setRegimePanelOpen(false)
    setWeisWaveOpen(false)
    setWeisWaveGlobalOpen(false)
    setPmOpen('pm')
  }, [handleSelectAsset])
  const handleOpenPmGlobal = useCallback(() => {
    setSignalPanelOpen(false)
    setSignalGlobalOpen(false)
    setSignalsOpen(false)
    setYdayOpen(false)
    setLeadlagOpen(false)
    setDistillOpen(false)
    setCointegrationOpen(false)
    setVolarbOpen(false)
    setTriangulationOpen(false)
    setAdxPatternBiasOpen(false)
    setShockPressureOpen(false)
    setRenkoFootprintOpen(false)
    setRenkoFootprintOtcOpen(false)
    setVolumeFootprintOpen(false)
    setTickVolumeOpen(false)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickPatternsOpen(false)
    setPairCompareOpen(false)
    setPairSignalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setTechnicalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setReversalGlobalOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextGlobalOpen(false)
    setTempoOpen(false)
    setTempoGlobalOpen(false)
    setAccuteOpen(false)
    setAccuteGlobalOpen(false)
    setMrcPredictOpen(false)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(false)

    setRegimePanelOpen(false)
    setWeisWaveOpen(false)
    setWeisWaveGlobalOpen(false)
    setPmOpen('global')
  }, [])

  const handleOpenRegimePanel = useCallback(() => {
    setSignalPanelOpen(false)
    setSignalGlobalOpen(false)
    setSignalsOpen(false)
    setYdayOpen(false)
    setLeadlagOpen(false)
    setDistillOpen(false)
    setCointegrationOpen(false)
    setVolarbOpen(false)
    setTriangulationOpen(false)
    setAdxPatternBiasOpen(false)
    setShockPressureOpen(false)
    setRenkoFootprintOpen(false)
    setRenkoFootprintOtcOpen(false)
    setVolumeFootprintOpen(false)
    setTickVolumeOpen(false)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickPatternsOpen(false)
    setPairCompareOpen(false)
    setPairSignalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setTechnicalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setReversalGlobalOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextGlobalOpen(false)
    setTempoOpen(false)
    setTempoGlobalOpen(false)
    setAccuteOpen(false)
    setAccuteGlobalOpen(false)
    setMrcPredictOpen(false)
    setPmOpen(null)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(false)
    setRegimePanelOpen(true)
  }, [])

  // Weis Wave: one pair (the chart's pair, or a Weis Wave Global row's pair) / the whole open universe.
  const handleOpenWeisWave = useCallback((a?: string) => {
    setSignalPanelOpen(false)
    setSignalGlobalOpen(false)
    setSignalsOpen(false)
    setYdayOpen(false)
    setLeadlagOpen(false)
    setDistillOpen(false)
    setCointegrationOpen(false)
    setVolarbOpen(false)
    setTriangulationOpen(false)
    setAdxPatternBiasOpen(false)
    setShockPressureOpen(false)
    setRenkoFootprintOpen(false)
    setRenkoFootprintOtcOpen(false)
    setVolumeFootprintOpen(false)
    setTickVolumeOpen(false)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickPatternsOpen(false)
    setPairCompareOpen(false)
    setPairSignalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setTechnicalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setReversalGlobalOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextGlobalOpen(false)
    setTempoOpen(false)
    setTempoGlobalOpen(false)
    setAccuteOpen(false)
    setAccuteGlobalOpen(false)
    setMrcPredictOpen(false)
    setPmOpen(null)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(false)
    setRegimePanelOpen(false)
    setWeisWaveGlobalOpen(false)
    setWeisWaveAsset(a ?? null)
    setWeisWaveOpen(true)
  }, [])
  const handleOpenWeisWaveGlobal = useCallback(() => {
    setSignalPanelOpen(false)
    setSignalGlobalOpen(false)
    setSignalsOpen(false)
    setYdayOpen(false)
    setLeadlagOpen(false)
    setDistillOpen(false)
    setCointegrationOpen(false)
    setVolarbOpen(false)
    setTriangulationOpen(false)
    setAdxPatternBiasOpen(false)
    setShockPressureOpen(false)
    setRenkoFootprintOpen(false)
    setRenkoFootprintOtcOpen(false)
    setVolumeFootprintOpen(false)
    setTickVolumeOpen(false)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickPatternsOpen(false)
    setPairCompareOpen(false)
    setPairSignalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setNextExpiryGlobalOpen(false)
    setTechnicalOpen(false)
    setTechnicalGlobalOpen(false)
    setReversalOpen(false)
    setReversalGlobalOpen(false)
    setSmcRecentOpen(false)
    setSmcGlobalOpen(false)
    setSignalGlobalOpen(false)
    setGlobalDomOpen(false)
    setNextGlobalOpen(false)
    setTempoOpen(false)
    setTempoGlobalOpen(false)
    setAccuteOpen(false)
    setAccuteGlobalOpen(false)
    setMrcPredictOpen(false)
    setPmOpen(null)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(false)
    setRegimePanelOpen(false)
    setWeisWaveOpen(false)
    setWeisWaveGlobalOpen(true)
  }, [])

  // Open the whole-universe Renko (Effort Bricks) reversal board (30s..15m, every pair).
  const handleOpenRenkoReversal = useCallback(() => {
    setReversalOpen(false)
    setTechnicalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setMrcPredictOpen(false)
    setPmOpen(null)
    setKagiReversalOpen(false)
    setRenkoReversalOpen(true)
  }, [])

  // Open the whole-universe Kagi (yin/yang) reversal board (30s..15m, every pair).
  const handleOpenKagiReversal = useCallback(() => {
    setReversalOpen(false)
    setTechnicalOpen(false)
    setOracleOpen(false)
    setNextExpiryOpen(false)
    setMrcPredictOpen(false)
    setPmOpen(null)
    setRenkoReversalOpen(false)
    setKagiReversalOpen(true)
  }, [])

  // Tick desk cross-nav: the four tick-chart panels (SMC structure, next-candle
  // oracle, technical summary, footprint ladder) are siblings - opening one
  // closes the other three, same contract as the candle-desk handlers above.
  const handleOpenTickSmc = useCallback((a: string) => {
    handleSelectAsset(a)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickSmcOpen(true)
  }, [handleSelectAsset])
  const handleOpenTickOracle = useCallback((a: string) => {
    handleSelectAsset(a)
    setTickSmcOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(false)
    setTickOracleOpen(true)
  }, [handleSelectAsset])
  const handleOpenTickTechnical = useCallback((a: string) => {
    handleSelectAsset(a)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickFootprintOpen(false)
    setTickTechnicalOpen(true)
  }, [handleSelectAsset])
  const handleOpenTickFootprint = useCallback((a: string) => {
    handleSelectAsset(a)
    setTickSmcOpen(false)
    setTickOracleOpen(false)
    setTickTechnicalOpen(false)
    setTickFootprintOpen(true)
  }, [handleSelectAsset])

  // Yesterday panel echo chip: deep-load this asset's candles (so the window
  // has remembered bars behind it) and scroll the chart onto yesterday's
  // lead-in plus the forward replay window - the script the rhyme score is
  // about, visible at a glance. focusRef is set BEFORE the asset switch so
  // handleSelectAsset's clear-check sees the new focus as the target.
  const handleFocusYesterday = useCallback(
    (r: { asset: string; thenTs: number }, effWindowMin: number) => {
      const span = Math.max(60, effWindowMin * 60)
      const margin = Math.round(span * 0.1)
      const from = r.thenTs - span - margin
      const to = r.thenTs + span + margin
      const f: YdayFocus = { asset: r.asset, from, to, nonce: Date.now() }
      focusRef.current = f
      setFocus(f)
      if (r.asset !== asset) handleSelectAsset(r.asset)
      else void loadCandles(r.asset, tf)
    },
    [asset, tf, handleSelectAsset, loadCandles],
  )

  // screener row -> load that setup into the chart workspace
  const TF_VALUES = ['5s', '15s', '30s', '1m', '2m', '5m', '15m', '30m', '1h', '4h', '1d'] as const

  // Task 64-b: take a chart signal -> load it into the trade ticket. The
  // asset switches, the ticket kind/expiry (option) or TP/SL move-% (CFD)
  // pre-fill, the voted side gets the ring - placing the order stays a
  // deliberate operator click, never an auto-fire.
  const [ticketPrefill, setTicketPrefill] = useState<TicketPrefill | null>(null)
  const prefillNonce = useRef(0)
  const handleTakeSignal = useCallback(
    (s: ChartSignal, tab: 'option' | 'cfd') => {
      handleSelectAsset(s.asset)
      const tfSec = TIMEFRAME_SECONDS[tf] ?? 60
      let kind: TicketPrefill['kind'] = 'turbo'
      let expiryBars: number | undefined
      let digitalExpirySec: number | undefined
      let tpPct: number | undefined
      let slPct: number | undefined
      let note = ''
      if (tab === 'option') {
        const sec = Math.max(30, Math.round(s.expirySec))
        if (tfSec <= 60) {
          // turbo settles in whole seconds at max(30, bars * tfSec)
          kind = 'turbo'
          expiryBars = Math.max(1, Math.round(sec / tfSec))
          note = `settle ~${Math.max(30, expiryBars * tfSec)}s`
        } else {
          // digital takes any sec >= 60 - keep the exact read, the ticket
          // shows it as a live custom chip when it is off the presets
          kind = 'digital'
          digitalExpirySec = Math.max(60, Math.round(sec / 60) * 60)
          note = `expiry ${Math.round(digitalExpirySec / 60)}m`
        }
      } else if (s.cfd) {
        // ticket TP/SL are direction-adjusted price-move percentages
        // (movePct = (price - entry) / entry * 100 * dir in the kernel)
        kind = 'cfd'
        const risk = Math.abs(s.cfd.entry - s.cfd.sl)
        const reward = Math.abs(s.cfd.tp - s.cfd.entry)
        tpPct = Math.max(0.05, Math.round((reward / s.cfd.entry) * 10000) / 100)
        slPct = Math.max(0.05, Math.round((risk / s.cfd.entry) * 10000) / 100)
        note = `RR ${(reward / Math.max(risk, 1e-9)).toFixed(2)}`
      } else {
        return
      }
      prefillNonce.current += 1
      setTicketPrefill({
        nonce: prefillNonce.current,
        kind,
        side: s.direction,
        expiryBars,
        digitalExpirySec,
        tpPct,
        slPct,
        source: `${s.asset} ${s.direction === 'call' ? '▲' : '▼'} ${s.agree}/${s.total} engines · ${note}`,
      })
    },
    [handleSelectAsset, tf],
  )
  const handleSelectSetup = useCallback(
    (a: string, t: Timeframe) => {
      setAsset(a)
      setTf(t)
      try {
        localStorage.setItem('iqos.asset', a)
        localStorage.setItem('iqos.tf.v2', t)
      } catch {
        /* private mode - non-fatal */
      }
      void osPost('/asset', { asset: a })
    },
    []
  )

  // restore the last selected pair/timeframe after a page refresh - without
  // this every reload snapped back to EURUSD 1m. tf uses a bumped storage
  // key ('.v2') so a one-time migration drops whatever was saved under the
  // old 'iqos.tf' key (a stale 5m that had been sticking across reloads) -
  // this one load falls back to the component's own 1m default, and every
  // pick from here on is remembered under the new key exactly as before.
  useEffect(() => {
    try {
      const savedAsset = localStorage.getItem('iqos.asset')
      const savedTf = localStorage.getItem('iqos.tf.v2') as Timeframe | null
      // Settings > Chart: the chart type to open with (a custom MSL type only if it still exists in the kernel)
      // the last chart type picked wins; Settings > Chart's default is only the very first open
      const dct = localStorage.getItem('iqos.chartType') || localStorage.getItem('iqos.defaultChartType')
      if (dct) {
        if (dct.startsWith('mslc_')) void osGet<{ ok: boolean; chartTypes: { id: string }[] }>('/msl_chart_types').then((d) => { if (d.ok && d.chartTypes.some((c) => c.id === dct)) setChartType(dct as ChartType) }).catch(() => {})
        else if (CHART_TYPES.some((c) => c.id === dct)) setChartType(dct as ChartType)
      }
      if (savedTf && (TF_VALUES as readonly string[]).includes(savedTf)) setTf(savedTf)
      if (savedAsset) {
        setAsset(savedAsset)
        void osPost('/asset', { asset: savedAsset })
      }
    } catch {
      /* private mode - non-fatal */
    }
  }, [])

  // realtime feed
  useOSFeed(asset, tf, {
    onConnectChange: setConnected,
    onTick: (p) => {
      pricesRef.current[p.asset] = {
        price: p.price,
        dir: pricesRef.current[p.asset] ? Math.sign(p.price - pricesRef.current[p.asset].price) : 0,
      }
      setPrices({ ...pricesRef.current })
    },
    onCandle: (p) => {
      if (p.asset !== asset || p.tf !== tf) return
      setCandles((prev) => {
        const lastC = prev[prev.length - 1]
        // ordering guard: the kernel can emit a candle OLDER than what we
        // already chart (source switch / weekend gap between sim and IQ feed).
        // The chart asserts ascending time - drop stale events instead.
        if (lastC && p.candle.time < lastC.time) return prev
        if (lastC && lastC.time === p.candle.time) return [...prev.slice(0, -1), p.candle]
        if (!p.closed) return [...prev.slice(-320), p.candle]
        return [...prev.slice(-319), p.candle]
      })
      if (p.closed) {
        setClosedTick((t) => t + 1)
        void loadAnalysis(p.asset, p.tf)
      }
    },
    onAccount: (p) => setAccount(p.account),
    onPositionOpened: () => {
      // A position (manual OR autopilot/bot-placed) just opened on the
      // backend - refresh immediately so it shows up without waiting for
      // some other position to close first.
      void loadPositions()
    },
    onPositionClosed: (p) => {
      void loadPositions()
      void loadAccount()
      void loadBots()
      pushToast(p.position.pnl && p.position.pnl >= 0 ? 'success' : 'danger', `${p.position.asset} ${p.position.side} settled ${p.position.pnl && p.position.pnl >= 0 ? '+' : ''}$${(p.position.pnl ?? 0).toFixed(2)}`)
    },
    onAlert: (p) => {
      setAlerts((prev) => [p, ...prev].slice(0, 40))
      pushToast(p.level, p.message)
    },
    onUi: (p) => {
      if (p.event === 'asset-changed' && p.asset) setAsset(p.asset)
    },
  })

  const activeAsset = assets.find((a) => a.ticker === asset)
  const patterns = analysis?.patterns ?? []

  const livePrice = prices[asset]?.price ?? activeAsset?.price ?? 0

  // copilot ui commands - the agent can drive the workspace
  const applyUiCommand = useCallback(
    (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'set_asset':
          if (typeof args?.asset === 'string') handleSelectAsset(args.asset)
          break
        case 'set_tf':
          if (typeof args?.tf === 'string') setTf(args.tf as Timeframe)
          break
        case 'use_drawing_tool': { if (typeof args?.id === 'string') window.dispatchEvent(new CustomEvent('msl-use-drawing-tool', { detail: { id: args.id } })); break }
        case 'reload_drawings': { window.dispatchEvent(new Event('msl-drawings-changed')); break }
        case 'drawing_tools_changed': { window.dispatchEvent(new Event('msl-drawing-tools-changed')); break }
        case 'set_chart_type': {
          // normalize + whitelist: the copilot can send aliases ('heikin-ashi',
          // 'p&f', 'point-and-figure'...) and an unknown id would otherwise
          // fall through ChartPanel's branches into the baseline chart
          if (typeof args?.chartType === 'string' && /^mslc_[a-z0-9_]{1,40}$/.test(args.chartType)) { pickChartType(args.chartType as ChartType); break }
          if (typeof args?.chartType === 'string') {
            const raw = args.chartType.toLowerCase().replace(/[^a-z0-9]/g, '')
            const map: Record<string, ChartType> = {
              candles: 'candles', candlestick: 'candles', candlesticks: 'candles',
              hollow: 'hollow', hollowcandle: 'hollow', hollowcandles: 'hollow',
              heikin: 'heikin', heikinashi: 'heikin', ha: 'heikin',
              bars: 'bars', ohlc: 'bars', ohlcbars: 'bars',
              line: 'line', area: 'area', baseline: 'baseline', columns: 'columns', column: 'columns', columnchart: 'columns',
              renko: 'renko',
              pointfigure: 'pointfigure', pointandfigure: 'pointfigure', pnf: 'pointfigure', pf: 'pointfigure',
              // Task 63 chart-type engines
              rangebars: 'rangebars', rangebar: 'rangebars', range: 'rangebars',
              volumebars: 'volumebars', volumebar: 'volumebars', volume: 'volumebars', constantvolume: 'volumebars', cvb: 'volumebars',
              footprint: 'footprint', cluster: 'footprint', clusterchart: 'footprint', volumeprint: 'footprint',
              otcfootprint: 'otcfootprint', otc: 'otcfootprint', otcfp: 'otcfootprint', otcvelocity: 'otcfootprint', velocityfootprint: 'otcfootprint', otcfootprintchart: 'otcfootprint',
              tpo: 'tpo', marketprofile: 'tpo', timeprice: 'tpo', timepriceopportunity: 'tpo', profile: 'tpo',
              tickchart: 'tickchart', tick: 'tickchart', ticks: 'tickchart', tickbars: 'tickchart',
              ivhv: 'ivhv', ivvshv: 'ivhv', ivhvchart: 'ivhv', impliedvolatility: 'ivhv', impliedhistoricalvolatility: 'ivhv',
              // footprint-completion + chart-engine-expansion sweeps - kept in
              // sync with client.ts's ChartType union by hand (ui_control's
              // route.ts layer validates/aliases the raw string BEFORE it gets
              // here, but this map is what actually resolves to a real
              // ChartType; missing an entry here silently falls back to
              // 'candles', same bug class this whole map exists to prevent).
              tickfootprint: 'tickfootprint', tickfp: 'tickfootprint', tickfootprintchart: 'tickfootprint',
              linebreak: 'linebreak', linebreakchart: 'linebreak', threelinebreak: 'linebreak',
              kagi: 'kagi',
              kagioverlay: 'kagiOverlay', kagiribbon: 'kagiOverlay', timeanchoredkagi: 'kagiOverlay', kagitimeanchored: 'kagiOverlay',
              volumeprofile: 'volumeprofile', vp: 'volumeprofile',
              deltaprofile: 'deltaprofile', dp: 'deltaprofile', deltavolumeprofile: 'deltaprofile',
              swing: 'swing',
              effort: 'effort', effortbricks: 'effort',
              anchordiff: 'anchorDiff', anchordifference: 'anchorDiff', anchor: 'anchorDiff', diffchart: 'anchorDiff', differencechart: 'anchorDiff',
              mrc: 'mrc', marketresponse: 'mrc', marketresponsechart: 'mrc',
              outcomememory: 'outcomeMemory', historicaloutcomememory: 'outcomeMemory',
              pulse: 'pulse', pulsevector: 'pulse',
              spring: 'spring', liquidityspring: 'spring',
              echo: 'echo', volatilityecho: 'echo',
              expiryradar: 'expiryRadar', expiryhorizonradar: 'expiryRadar',
              expirysurface: 'expirySurface', expiryprobabilitysurface: 'expirySurface',
            }
            pickChartType(map[raw] ?? 'candles')
          }
          break
        }
        case 'add_indicator': {
          const id = String(args?.id ?? '')
          if (!id) break
          const def = registry.find((r) => r.id === id)
          const pane = (typeof args?.pane === 'string' ? args.pane : def?.pane) ?? 'overlay'
          const params = (args?.params as Record<string, number> | undefined) ?? undefined
          if (pane === 'sub') setActiveSubs((prev) => (prev.some((o) => o.id === id) ? prev : [...prev, { id, params }]))
          else setActiveOverlays((prev) => [...prev.filter((o) => o.id !== id), { id, params }])
          break
        }
        case 'remove_indicator': {
          const id = String(args?.id ?? '')
          if (!id) break
          setActiveOverlays((prev) => prev.filter((o) => o.id !== id))
          setActiveSubs((prev) => prev.filter((o) => o.id !== id))
          break
        }
        case 'clear_indicators':
          setActiveOverlays([])
          setActiveSubs([])
          break
      }
    },
    [handleSelectAsset, registry]
  )

  // slim drag handles: vertical bar for horizontal groups, horizontal bar for vertical groups
  const vHandle = (
    <PanelResizeHandle className="group relative h-full w-2 rounded transition-colors hover:bg-cyan-500/10 data-[resize-handle-state=drag]:bg-cyan-500/20">
      <div className="absolute left-1/2 top-1/2 h-10 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#1c2739] transition-colors group-hover:bg-cyan-400/70 group-data-[resize-handle-state=drag]:bg-cyan-400" />
    </PanelResizeHandle>
  )
  const hHandle = (
    <PanelResizeHandle className="group relative h-2 w-full rounded transition-colors hover:bg-cyan-500/10 data-[resize-handle-state=drag]:bg-cyan-500/20">
      <div className="absolute left-1/2 top-1/2 h-[3px] w-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#1c2739] transition-colors group-hover:bg-cyan-400/70 group-data-[resize-handle-state=drag]:bg-cyan-400" />
    </PanelResizeHandle>
  )

  // drag-reorder for sub-panes - swap two entries in the activeSubs array.
  // Shared by both layouts so a reorder made on mobile sticks on desktop too.
  const reorderSubs = useCallback((from: number, to: number) => {
    setActiveSubs((prev) => {
      if (from < 0 || from >= prev.length || to < 0 || to >= prev.length || from === to) return prev
      const next = [...prev]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next
    })
  }, [])

  // FULLSCREEN for the whole chart stack (main chart + every indicator sub-pane), not just the chart. The wrapper element is always present, so nothing remounts when it grows.
  const stackRef = useRef<HTMLDivElement>(null)
  const [stackFull, setStackFull] = useState(false)
  const toggleStackFull = useCallback(() => {
    setStackFull((prev) => {
      const next = !prev
      try {
        if (next) void stackRef.current?.requestFullscreen?.().catch(() => undefined)
        else if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
      } catch { /* the overlay still works without the Fullscreen API */ }
      return next
    })
  }, [])
  useEffect(() => {
    if (!stackFull) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setStackFull(false) }
    const onFs = () => { if (!document.fullscreenElement) setStackFull(false) }
    window.addEventListener('keydown', onKey); document.addEventListener('fullscreenchange', onFs)
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('fullscreenchange', onFs) }
  }, [stackFull])
  const stackWrap = (inner: React.ReactNode) => (
    <div ref={stackRef} className={stackFull ? 'fixed inset-0 z-[60] flex min-h-0 flex-col bg-[#0b111c] p-1' : 'flex h-full min-h-0 flex-1 flex-col'}>{inner}</div>
  )

  // shared chart workspace (chart + sub-panes) - mounted by whichever layout is active.
  // MOBILE: fixed-height stack (touch resizing is miserable) - main chart flexes,
  // every sub-pane keeps its 130px, but the stacking order is still drag-reorderable.
  const chartWorkspace = stackWrap(
    <>
      <div className="min-h-[280px] flex-1">
        <ChartPanel candles={candles} analysis={analysis} price={livePrice} digitsTicker={asset} chartType={chartType} overlays={overlaySeries} positions={positions} settledPositions={history} tf={tf} focus={focus} full={stackFull} onToggleFull={toggleStackFull} />
      </div>
      {activeSubs.map((s, i) => (
        <SubPane
          key={`${s.id}:${JSON.stringify(s.params ?? {})}`}
          id={s.id}
          asset={asset}
          tf={tf}
          params={s.params}
          dragIndex={activeSubs.length > 1 ? i : undefined}
          onReorder={activeSubs.length > 1 ? reorderSubs : undefined}
          onRemove={() => setActiveSubs((prev) => prev.filter((x) => x.id !== s.id))}
        />
      ))}
    </>
  )
  // DESKTOP: fully resizable stack - the main chart and EVERY sub-pane are
  // panels of one vertical group separated by drag handles. Percentages
  // persist (autoSaveId), so the operator's layout survives reloads and
  // adding a pane just re-splits the space. Panels carry a stable `id` (the
  // indicator key, not array position) so react-resizable-panels keeps each
  // pane's own saved size attached to it across a drag-reorder instead of
  // the size sticking to whichever slot used to be at that index.
  const chartStack = stackWrap(
    <PanelGroup direction="vertical" autoSaveId="iqos:chartstack" className="min-h-0 flex-1">
      <Panel id="chart" defaultSize={58} minSize={20}>
        <div className="h-full min-h-0">
          <ChartPanel candles={candles} analysis={analysis} price={livePrice} digitsTicker={asset} chartType={chartType} overlays={overlaySeries} positions={positions} settledPositions={history} tf={tf} focus={focus} full={stackFull} onToggleFull={toggleStackFull} />
        </div>
      </Panel>
      {activeSubs.map((s, i) => {
        const panelKey = `${s.id}:${JSON.stringify(s.params ?? {})}`
        return (
          <Fragment key={panelKey}>
            {hHandle}
            <Panel id={panelKey} defaultSize={21} minSize={6}>
              <div className="h-full min-h-0">
                <SubPane
                  id={s.id}
                  asset={asset}
                  tf={tf}
                  params={s.params}
                  fill
                  dragIndex={activeSubs.length > 1 ? i : undefined}
                  onReorder={activeSubs.length > 1 ? reorderSubs : undefined}
                  onRemove={() => setActiveSubs((prev) => prev.filter((x) => x.id !== s.id))}
                />
              </div>
            </Panel>
          </Fragment>
        )
      })}
    </PanelGroup>
  )

  const ticket = (
    <TradeTicket
      asset={activeAsset}
      tf={tf}
      price={livePrice}
      account={account}
      prefill={ticketPrefill}
      onPlaced={() => void loadPositions()}
      onError={(m) => pushToast('danger', m)}
    />
  )

  const copilot = (
    <Copilot
      session="default"
      asset={asset}
      tf={tf}
      chartType={chartType}
      overlays={activeOverlays.map((o) => o.id)}
      subs={activeSubs.map((o) => o.id)}
      onUiCommand={applyUiCommand}
    />
  )

  return (
    <div className="flex h-screen min-h-screen flex-col overflow-hidden bg-[#070b12] text-[#dbe4f0]">
      <MenuBar
        assets={assets}
        asset={asset}
        tf={tf}
        chartType={chartType}
        registrySize={registry.length}
        account={account}
        risk={risk}
        mode={osMode}
        onSelectAsset={handleSelectAsset}
        onSelectTf={setTf}
        onChartTypeChange={pickChartType}
        onOpenPicker={() => setPickerOpen(true)}
        onOpenDrawingPicker={() => setDrawPickerOpen(true)}
        onModeChanged={(m) => {
          setModeStatus((s) => (s ? { ...s, mode: m } : s))
          void loadMode()
        }}
        onRiskChanged={setRisk}
        onAccountChanged={setAccount}
        onSourceChanged={(fresh, kernelActiveAsset) => {
          void loadAccount()
          void loadAssets()
          if (kernelActiveAsset && kernelActiveAsset !== asset) {
            // kernel moved the chart (current asset not tradeable on IQ) -
            // the asset-state effect re-pulls candles + analysis on its own
            setAsset(kernelActiveAsset)
          } else {
            // the feed just flipped between sim and IQ - re-pull the chart so
            // the local candle array matches the new source immediately
            void loadCandles(asset, tf)
          }
        }}
        onError={(m) => pushToast('danger', m)}
        candleDetail={pairDetail.candle}
        haDetail={pairDetail.ha}
        pocDetail={pairDetail.poc}
        ouDetail={pairDetail.ou}
        adxDetail={pairDetail.adx}
        deltaDetail={pairDetail.delta}
        smcDetail={pairDetail.smc}
        smcNowDetail={pairDetail.smcNow}
      />

      {bootLine < BOOT_MSGS.length ? (
        <div className="flex flex-1 items-center justify-center">
          <div className="w-72 space-y-1.5 font-mono text-[12px]">
            {BOOT_MSGS.slice(0, bootLine + 1).map((m, i) => (
              <div key={i} className="flex items-center gap-2 text-emerald-400">
                <span className="text-[#4b5a72]">[{String(i).padStart(2, '0')}]</span> {m}
              </div>
            ))}
            <div className="mt-3 h-1 w-full overflow-hidden rounded bg-[#101828]">
              <div className="h-full bg-cyan-500 transition-all duration-300" style={{ width: `${(bootLine / BOOT_MSGS.length) * 100}%` }} />
            </div>
          </div>
        </div>
      ) : !isDesktop ? (
        /* ---------- MOBILE / TABLET: single scrollable column ---------- */
        <main className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
          <div className="flex h-[340px] shrink-0 flex-col">{chartWorkspace}</div>
          <div className="h-[420px] shrink-0">
            <BottomTabs
              asset={asset}
              tf={tf}
              analysis={analysis}
              positions={positions}
              history={history}
              alerts={alerts}
              patterns={patterns}
              assets={assets}
              strategies={strategies}
              bots={bots}
              price={livePrice}
              prices={prices}
              modeStatus={modeStatus}
              metaTraderStatus={metaTraderStatus}
              omniTraderStatus={omniTraderStatus}
              closedTick={closedTick}
              refreshMode={loadMode}
              refreshMetaTrader={loadMetaTrader}
              refreshOmniTrader={loadOmniTrader}
              refreshPositions={loadPositions}
              refreshBots={loadBots}
              refreshAccount={loadAccount}
              onSelectSetup={handleSelectSetup}
              onSelectAsset={handleSelectAsset}
              onError={(m) => pushToast('danger', m)}
            />
          </div>
          {analysis && (
            <>
              <SignalPanel analysis={analysis} />
              <MarkovPanel markov={analysis.markov} asset={asset} tf={tf} />
              <QuantPanel analysis={analysis} strategies={strategies} />
            </>
          )}
          {ticket}
          <div className="h-[420px] shrink-0">{copilot}</div>
        </main>
      ) : (
        /* ---------- DESKTOP: fully resizable 3-dock workspace ---------- */
        <main className="min-h-0 flex-1 p-2">
          <PanelGroup direction="horizontal" autoSaveId="iqos:docks" className="h-full">
            {/* LEFT dock: chart-signals sidebar (toggle) / market watch /
                indicators. Open = the signals panel covers both lower panels;
                closed = the slim open strip sits above the market watch and
                everything is laid out exactly as before. */}
            <Panel defaultSize={17} minSize={11}>
              {pmOpen !== null || weisWaveOpen || weisWaveGlobalOpen || regimePanelOpen || signalPanelOpen || signalGlobalOpen || signalsOpen || ydayOpen || leadlagOpen || distillOpen || cointegrationOpen || volarbOpen || triangulationOpen || adxPatternBiasOpen || shockPressureOpen || renkoFootprintOpen || renkoFootprintOtcOpen || volumeFootprintOpen || tickVolumeOpen || tickSmcOpen || tickOracleOpen || tickTechnicalOpen || tickFootprintOpen || tickPatternsOpen || pairCompareOpen || pairSignalOpen || oracleOpen || nextExpiryOpen || nextExpiryGlobalOpen || technicalOpen || technicalGlobalOpen || reversalOpen || reversalGlobalOpen || smcRecentOpen || smcGlobalOpen || globalDomOpen || nextGlobalOpen || tempoOpen || tempoGlobalOpen || accuteOpen || accuteGlobalOpen || mrcPredictOpen || renkoReversalOpen || kagiReversalOpen ? (
                <div className="mr-0.5 h-full min-h-0">
                  {pmOpen === 'pm' ? (
                    <PmPanel onClose={() => setPmOpen(null)} asset={asset} tf={tf} closedTick={closedTick} onOpenGlobal={handleOpenPmGlobal} />
                  ) : pmOpen === 'global' ? (
                    <PmGlobalPanel onClose={() => setPmOpen(null)} tf={tf} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenPm={handleOpenPm} />
                  ) : ydayOpen ? (
                    <YesterdayPanel onClose={() => setYdayOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} onFocusWindow={handleFocusYesterday} />
                  ) : leadlagOpen ? (
                    <LeadLagPanel onClose={() => setLeadlagOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : distillOpen ? (
                    <ChartSignalsDistillPanel onClose={() => setDistillOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : cointegrationOpen ? (
                    <CointegrationPanel onClose={() => setCointegrationOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : volarbOpen ? (
                    <VolatilityArbPanel onClose={() => setVolarbOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : triangulationOpen ? (
                    <TriangulationPanel onClose={() => setTriangulationOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : adxPatternBiasOpen ? (
                    <AdxPatternBiasPanel onClose={() => setAdxPatternBiasOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : shockPressureOpen ? (
                    <ShockPressurePanel onClose={() => setShockPressureOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : renkoFootprintOpen ? (
                    <RenkoFootprintPanel onClose={() => setRenkoFootprintOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} otc={false} />
                  ) : renkoFootprintOtcOpen ? (
                    <RenkoFootprintPanel onClose={() => setRenkoFootprintOtcOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} otc={true} />
                  ) : volumeFootprintOpen ? (
                    <VolumeFootprintPanel onClose={() => setVolumeFootprintOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : tickVolumeOpen ? (
                    <TickVolumePanel onClose={() => setTickVolumeOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : pairCompareOpen ? (
                    <PairComparePanel onClose={() => setPairCompareOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : weisWaveOpen ? (
                    <WeisPmPanel asset={weisWaveAsset ?? asset} tf={tf} closedTick={closedTick} onClose={() => setWeisWaveOpen(false)} onOpenGlobal={handleOpenWeisWaveGlobal} />
                  ) : weisWaveGlobalOpen ? (
                    <WeisPmGlobalPanel tf={tf} closedTick={closedTick} onClose={() => setWeisWaveGlobalOpen(false)} onPickAsset={handleSelectAsset} onOpenPm={(a) => handleOpenWeisWave(a)} />
                  ) : regimePanelOpen ? (
                    <RegimePanel compact closedTick={closedTick} onPick={handleSelectSetup} onClose={() => setRegimePanelOpen(false)} onOpenSignal={handleOpenSignalPanel} />
                  ) : signalGlobalOpen ? (
                    <SignalGlobalPanel onClose={() => setSignalGlobalOpen(false)} tf={tf} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenSignal={(a) => { handleSelectAsset(a); handleOpenSignalPanel() }} />
                  ) : signalPanelOpen ? (
                    <SignalSidePanel onClose={() => setSignalPanelOpen(false)} asset={asset} tf={tf} closedTick={closedTick} tickers={assets.map((x) => x.ticker)} onSelectAsset={handleSelectAsset} onOpenRegime={handleOpenRegimePanel} onOpenSmc={() => handleOpenSmc(asset)} />
                  ) : pairSignalOpen ? (
                    <PairSignalPanel onClose={() => setPairSignalOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} />
                  ) : oracleOpen ? (
                    <NextCandlePanel onClose={() => setOracleOpen(false)} asset={asset} tf={tf} closedTick={closedTick} onOpenAccute={handleOpenAccute} onOpenTempo={handleOpenTempo} onOpenSmc={handleOpenSmc} onOpenNextExpiry={handleOpenNextExpiry} />
                  ) : nextExpiryOpen ? (
                    <NextExpiryPanel onClose={() => setNextExpiryOpen(false)} asset={asset} closedTick={closedTick} onOpenOracle={handleOpenOracle} onOpenGlobal={() => handleOpenNextExpiryGlobal('')} />
                  ) : nextExpiryGlobalOpen ? (
                    <NextExpiryGlobalPanel onClose={() => setNextExpiryGlobalOpen(false)} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenNextExpiry={handleOpenNextExpiry} />
                  ) : technicalOpen ? (
                    <TechnicalPanel onClose={() => setTechnicalOpen(false)} asset={asset} closedTick={closedTick} onOpenGlobal={handleOpenTechnicalGlobal} onOpenReversal={handleOpenReversal} />
                  ) : technicalGlobalOpen ? (
                    <TechnicalGlobalPanel onClose={() => setTechnicalGlobalOpen(false)} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenTechnical={handleOpenTechnical} />
                  ) : reversalOpen ? (
                    <ReversalPanel onClose={() => setReversalOpen(false)} asset={asset} closedTick={closedTick} onOpenGlobal={handleOpenReversalGlobal} onOpenTechnical={handleOpenTechnical} />
                  ) : reversalGlobalOpen ? (
                    <ReversalGlobalPanel onClose={() => setReversalGlobalOpen(false)} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenReversal={handleOpenReversal} />
                  ) : mrcPredictOpen ? (
                    <MrcPredictPanel onClose={() => setMrcPredictOpen(false)} asset={asset} tf={tf} closedTick={closedTick} />
                  ) : renkoReversalOpen ? (
                    <RenkoReversalPanel onClose={() => setRenkoReversalOpen(false)} closedTick={closedTick} onPickAsset={handleSelectAsset} onPickTf={setTf} />
                  ) : kagiReversalOpen ? (
                    <KagiReversalPanel onClose={() => setKagiReversalOpen(false)} closedTick={closedTick} onPickAsset={handleSelectAsset} onPickTf={setTf} />
                  ) : globalDomOpen ? (
                    <GlobalDomPanel onClose={() => setGlobalDomOpen(false)} tf={tf} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenOracle={handleOpenOracle} onOpenAccute={handleOpenAccute} />
                  ) : smcGlobalOpen ? (
                    <SmcGlobalPanel onClose={() => setSmcGlobalOpen(false)} tf={tf} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenSmc={handleOpenSmc} />
                  ) : smcRecentOpen ? (
                    <SmcRecentPanel onClose={() => setSmcRecentOpen(false)} asset={asset} tf={tf} closedTick={closedTick} onOpenOracle={handleOpenOracle} onOpenAccute={handleOpenAccute} />
                  ) : nextGlobalOpen ? (
                    <NextGlobalPanel onClose={() => setNextGlobalOpen(false)} tf={tf} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenOracle={handleOpenOracle} />
                  ) : tempoGlobalOpen ? (
                    <TempoGlobalPanel onClose={() => setTempoGlobalOpen(false)} tf={tf} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenTempo={handleOpenTempo} />
                  ) : tempoOpen ? (
                    <TempoPanel onClose={() => setTempoOpen(false)} asset={asset} tf={tf} closedTick={closedTick} onOpenOracle={handleOpenOracle} />
                  ) : accuteGlobalOpen ? (
                    <AccuteGlobalPanel onClose={() => setAccuteGlobalOpen(false)} tf={tf} closedTick={closedTick} onPickAsset={handleSelectAsset} onOpenAccute={handleOpenAccute} />
                  ) : accuteOpen ? (
                    <AccutePanel onClose={() => setAccuteOpen(false)} asset={asset} tf={tf} closedTick={closedTick} onOpenOracle={handleOpenOracle} onOpenSmc={handleOpenSmc} />
                  ) : tickSmcOpen ? (
                    <TickSmcPanel asset={asset} onClose={() => setTickSmcOpen(false)} onOpenTickOracle={() => handleOpenTickOracle(asset)} onOpenTickTechnical={() => handleOpenTickTechnical(asset)} onOpenTickFootprint={() => handleOpenTickFootprint(asset)} />
                  ) : tickOracleOpen ? (
                    <TickOraclePanel asset={asset} onClose={() => setTickOracleOpen(false)} onOpenTickSmc={() => handleOpenTickSmc(asset)} onOpenTickTechnical={() => handleOpenTickTechnical(asset)} onOpenTickFootprint={() => handleOpenTickFootprint(asset)} />
                  ) : tickTechnicalOpen ? (
                    <TickTechnicalPanel asset={asset} onClose={() => setTickTechnicalOpen(false)} onOpenTickSmc={() => handleOpenTickSmc(asset)} onOpenTickOracle={() => handleOpenTickOracle(asset)} onOpenTickFootprint={() => handleOpenTickFootprint(asset)} />
                  ) : tickFootprintOpen ? (
                    <TickFootprintPanel asset={asset} onClose={() => setTickFootprintOpen(false)} onOpenTickSmc={() => handleOpenTickSmc(asset)} onOpenTickOracle={() => handleOpenTickOracle(asset)} onOpenTickTechnical={() => handleOpenTickTechnical(asset)} />
                  ) : tickPatternsOpen ? (
                    <TickPatternsPanel asset={asset} onClose={() => setTickPatternsOpen(false)} />
                  ) : (
                    <ChartSignalsPanel onClose={() => setSignalsOpen(false)} tf={tf} onSelectAsset={handleSelectAsset} onTake={handleTakeSignal} />
                  )}
                </div>
              ) : (
                <PanelGroup direction="vertical" autoSaveId="iqos:left" className="h-full">
                  <Panel defaultSize={46} minSize={4}>
                    <div className="mr-0.5 flex h-full min-h-0 flex-col">
                      {/* the open-strip buttons live in their own shrinkable,
                          scrollable sub-container (not "shrink-0" on the
                          whole group) so dragging the hHandle below this
                          panel can squeeze Market Watch all the way down to
                          nothing - and grow it to cover Indicators above -
                          exactly like Indicators resizes against it, instead
                          of the fixed button stack blocking the drag range. */}
                      <div className="min-h-0 shrink overflow-y-auto">
                      <div className="relative mb-0.5">
                        <button
                          type="button"
                          onClick={() => setPanelSettingsOpen((v) => !v)}
                          title="choose which panels show in this list"
                          className={`flex w-full shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider transition-colors ${
                            panelSettingsOpen
                              ? 'border-[#3d4d66] bg-[#101828] text-[#aebccf]'
                              : 'border-[#1c2739] bg-[#0b111c] text-[#7c8aa5] hover:border-[#3d4d66] hover:text-[#aebccf]'
                          }`}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-[#5a6a85]" />
                          Panels
                          <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">{panelSettingsOpen ? 'close' : 'settings'}</span>
                        </button>
                        {panelSettingsOpen && (
                          <div className="absolute left-0 right-0 top-full z-20 mt-0.5 rounded-lg border border-[#1c2739] bg-[#0b111c] p-1.5 shadow-lg">
                            <p className="mb-1 px-0.5 font-mono text-[8px] uppercase tracking-wider text-[#3d4d66]">show in list</p>
                            {PANEL_META.map((p) => (
                              <label
                                key={p.id}
                                className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 font-mono text-[9.5px] text-[#aebccf] hover:bg-[#1c2739]"
                              >
                                <input
                                  type="checkbox"
                                  checked={panelVisibility[p.id]}
                                  onChange={() => togglePanelVisible(p.id)}
                                  className="accent-cyan-500"
                                />
                                {p.label}
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                      {panelVisibility.oracle && (
                      <button
                        type="button"
                        onClick={() => setOracleOpen(true)}
                        title="open the next-candle oracle - every model in the kernel fused into one P(up) read for the next candle, with its own live track record"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-amber-500/40 hover:text-amber-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
                        Next-Candle Oracle
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.nextExpiry && (
                      <button
                        type="button"
                        onClick={() => setNextExpiryOpen(true)}
                        title="open the next-expiry oracle - its own per-expiry model panel fused at EVERY rung of the 1/2/3/5/15-minute ladder, one best-expiry pick per bar, each rung with its own honesty-loop record"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-sky-500/40 hover:text-sky-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-sky-300" />
                        Next-Expiry Oracle
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.nextExpiryGlobal && (
                      <button
                        type="button"
                        onClick={() => handleOpenNextExpiryGlobal('')}
                        title="next-expiry global - the whole universe ranked by expiry edge: one best-expiry pick per pair with its 5-rung strip, each read tracked by the honesty loop"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-teal-500/40 hover:text-teal-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-teal-300" />
                        Next-Expiry Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.technical && (
                      <button
                        type="button"
                        onClick={() => handleOpenTechnical(asset)}
                        title="technical summary - investing.com-style oscillator + moving-average vote panels condensed into STRONG BUY..STRONG SELL at every rung of the 1s/2s/3s/5s/15s/30s/1m/2m/3m/5m ladder"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-lime-500/40 hover:text-lime-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-lime-300" />
                        Technical
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.technicalGlobal && (
                      <button
                        type="button"
                        onClick={handleOpenTechnicalGlobal}
                        title="technical global - the whole universe with one cross-timeframe consensus verdict per pair, ranked by conviction, 10-rung mini strip per row"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-green-500/40 hover:text-green-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-green-300" />
                        Technical Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.reversal && (
                      <button
                        type="button"
                        onClick={() => handleOpenReversal(asset)}
                        title="reversal radar - is a timeframe turning RIGHT NOW: 7 fail-closed detectors vote per rung, state machine answers calm / forming / reversing now / confirmed"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-fuchsia-500/40 hover:text-fuchsia-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-fuchsia-300" />
                        Reversal
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.reversalGlobal && (
                      <button
                        type="button"
                        onClick={handleOpenReversalGlobal}
                        title="reversal global - the whole universe ranked by reversal urgency: reversing now > confirmed > forming > calm, 10-rung state strip per row"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-purple-500/40 hover:text-purple-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-purple-300" />
                        Reversal Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.regimePanel && (
                      <button
                        type="button"
                        onClick={() => handleOpenRegimePanel()}
                        title="Regime board - every open pair on one timeframe sorted into trending up, trending down, ranging and noise (the Regime tab, as a panel); click a pair to load it on the chart"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-sky-500/40 hover:text-sky-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-sky-300" />
                        Regime
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.weisWave && (
                      <button
                        type="button"
                        onClick={() => handleOpenWeisWave()}
                        title="Weis PM - pure pm for the chart pair, backed or spent by its Weis wave volume read"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-teal-500/40 hover:text-teal-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-teal-300" />
                        Weis PM
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.weisWaveGlobal && (
                      <button
                        type="button"
                        onClick={() => handleOpenWeisWaveGlobal()}
                        title="Weis PM Global - every open pair: pm call x Weis wave (backed / spent / silent)"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-teal-500/40 hover:text-teal-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-teal-300" />
                        Weis PM Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.signalPanel && (
                      <button
                        type="button"
                        onClick={() => handleOpenSignalPanel()}
                        title="Signal clock for the chart's pair - BUY / SELL / WAIT from the five Explainer readers, Effort Renko and the regime, with a suggested expiry (the Signal tab, as a panel)"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-300" />
                        Signal
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.signalGlobal && (
                      <button
                        type="button"
                        onClick={() => handleOpenSignalGlobal()}
                        title="signal global - the Signal clock lifted to the whole universe: BUY / SELL / WAIT for every open pair, actionable first then by strength"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-300" />
                        Signal Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.mrcPredict && (
                      <button
                        type="button"
                        onClick={() => handleOpenMrcPredict(asset)}
                        title="MRC next-movement predictor - self-calibrating continuation/reversal read off the Market Response Clock's own responseRatio, recomputed walk-forward from this asset's own trailing history"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-emerald-500/40 hover:text-emerald-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-300" />
                        MRC Predict
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.renkoReversal && (
                      <button
                        type="button"
                        onClick={() => handleOpenRenkoReversal()}
                        title="Renko reversal board - every pair across 30s..15m, only the Effort Bricks (or plain Renko) series that flipped within the last few candles, each tagged confirmed/unconfirmed with its participation regime and its own measured follow-through"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-orange-500/40 hover:text-orange-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-orange-300" />
                        Renko Reversal
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.kagiReversal && (
                      <button
                        type="button"
                        onClick={() => handleOpenKagiReversal()}
                        title="Kagi reversal board - every pair across 30s..15m, only the series with a fresh Kagi event: direction reversals plus yang (broke the last shoulder) and yin (broke the last waist) thickness flips, with each series' own measured follow-through"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-amber-500/40 hover:text-amber-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
                        Kagi Reversal
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tickSmc && (
                      <button
                        type="button"
                        onClick={() => handleOpenTickSmc(asset)}
                        title="tick SMC - Smart Money Concepts (swing structure, BOS/CHoCH, order blocks, FVGs, liquidity sweeps, premium/discount) read off tick-chart buckets built from the raw print stream, not time candles"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-indigo-500/40 hover:text-indigo-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-indigo-300" />
                        Tick SMC
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tickOracle && (
                      <button
                        type="button"
                        onClick={() => handleOpenTickOracle(asset)}
                        title="tick oracle - per-bucket next-candle direction from the tick stream: five no-look-ahead features vote on the 1s..5m tick-bucket ladder, each row with its own on-buffer walk-forward hit rate"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-blue-500/40 hover:text-blue-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-blue-300" />
                        Tick Oracle
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tickTechnical && (
                      <button
                        type="button"
                        onClick={() => handleOpenTickTechnical(asset)}
                        title="tick technical - investing.com-style oscillator + moving-average vote summary computed on tick-derived buckets instead of time candles"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-yellow-500/40 hover:text-yellow-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-yellow-300" />
                        Tick Technical
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tickFootprint && (
                      <button
                        type="button"
                        onClick={() => handleOpenTickFootprint(asset)}
                        title="tick footprint - per-bucket cluster ladder from measured prints: up/down prints per price bin, delta, POC and imbalance tinting, honest about capture cadence"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-orange-500/40 hover:text-orange-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-orange-300" />
                        Tick Footprint
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tickPatterns && (
                      <button
                        type="button"
                        onClick={() => setTickPatternsOpen(true)}
                        title="tick patterns - candlestick pattern detection run against the tick chart's own N-tick bars, not time-candles, so a formation that forms and resolves inside a single 1m/5m candle still gets caught"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-300" />
                        Tick Patterns
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.smcRecent && (
                      <button
                        type="button"
                        onClick={() => setSmcRecentOpen(true)}
                        title="open SMC Recent - just what hit now and 1 bar ago (Support & Resistance excluded, too noisy at this zoom level)"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-300" />
                        SMC Recent
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.smcGlobal && (
                      <button
                        type="button"
                        onClick={() => setSmcGlobalOpen(true)}
                        title="smc global - the structure scanner lifted to the whole universe: one SMC summary read per pair, ranked directional-first then by confidence"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-teal-500/40 hover:text-teal-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-teal-300" />
                        SMC Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.globalDom && (
                      <button
                        type="button"
                        onClick={() => setGlobalDomOpen(true)}
                        title="global dom - whole-universe hunt for Momentum Score 'full domination' (every timeframe one-sided at once) - rare by design, click through to Oracle/Accute to confirm before trading manually"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-amber-500/40 hover:text-amber-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
                        Global Dom
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.nextGlobal && (
                      <button
                        type="button"
                        onClick={() => setNextGlobalOpen(true)}
                        title="next global - the oracle lifted to the whole universe: one fused next-candle read per pair, ranked by tradability, each with its own honesty-loop record"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-sky-500/40 hover:text-sky-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-sky-300" />
                        Next Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tempoGlobal && (
                      <button
                        type="button"
                        onClick={() => setTempoGlobalOpen(true)}
                        title="tempo global - the patience engine on the whole universe: analyze 10 bars, one shot per window on the surest bar, expiry = 1 bar of the timeframe"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-fuchsia-500/40 hover:text-fuchsia-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-fuchsia-300" />
                        Tempo Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tempo && (
                      <button
                        type="button"
                        onClick={() => setTempoOpen(true)}
                        title="tempo - this chart's 10-bar hunting window: per-bar conviction trace, the patience bar, and whether THIS bar is the shot"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-fuchsia-500/40 hover:text-fuchsia-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-fuchsia-400" />
                        Tempo
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.accuteGlobal && (
                      <button
                        type="button"
                        onClick={() => setAccuteGlobalOpen(true)}
                        title="accute global - triple confluence on the whole universe: ADX/DI + Pattern, Tempo (actively firing) and the Next-Candle Oracle all agreeing, per pair"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-violet-500/40 hover:text-violet-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-violet-300" />
                        Accute Global
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.accute && (
                      <button
                        type="button"
                        onClick={() => setAccuteOpen(true)}
                        title="accute - the strictest signal in the catalog: ADX/DI + Pattern Bias, Tempo (actively firing) and the Next-Candle Oracle all agreeing right now, else waiting"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-violet-500/40 hover:text-violet-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
                        Accute
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.signals && (
                      <button
                        type="button"
                        onClick={() => setSignalsOpen(true)}
                        title="open the chart-signals sidebar - covers market watch + indicators while open"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />
                        Chart Signals
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.yday && (
                      <button
                        type="button"
                        onClick={() => setYdayOpen(true)}
                        title="open the same-time-yesterday sidebar - what the market did at this exact time yesterday, per instrument"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-violet-500/40 hover:text-violet-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
                        Yesterday @ Now
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.leadlag && (
                      <button
                        type="button"
                        onClick={() => setLeadlagOpen(true)}
                        title="open the lead-lag sidebar - rolling cross-correlation between EUR/USD, Gold, Bitcoin, WTI/Brent and the pairs they tend to lead"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />
                        Lead-Lag
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.distill && (
                      <button
                        type="button"
                        onClick={() => setDistillOpen(true)}
                        title="open the chart-signals distill panel - Kalman-OU-smoothed read of the combined chart-engine vote for the active instrument"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-amber-500/40 hover:text-amber-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                        Chart Distill
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.cointegration && (
                      <button
                        type="button"
                        onClick={() => setCointegrationOpen(true)}
                        title="open the cointegration panel - Engle-Granger pairs read (hedge ratio, spread z, reversion diagnostics) against the active instrument's lead-lag group leader"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-fuchsia-500/40 hover:text-fuchsia-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-fuchsia-400" />
                        Cointegration
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.volarb && (
                      <button
                        type="button"
                        onClick={() => setVolarbOpen(true)}
                        title="open the volatility arb panel - close-to-close EWMA vs Parkinson range-vol read for the active instrument"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-sky-500/40 hover:text-sky-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                        Vol Arb
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.triangulation && (
                      <button
                        type="button"
                        onClick={() => setTriangulationOpen(true)}
                        title="open the triangulation arbitrage panel - every FX triangle's synthetic-vs-actual cross-rate delta"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-teal-500/40 hover:text-teal-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-teal-400" />
                        Triangulation
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.adxPatternBias && (
                      <button
                        type="button"
                        onClick={() => setAdxPatternBiasOpen(true)}
                        title="open the ADX/DI + pattern bias panel - trend strength/direction combined with recent candlestick pattern bias"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-violet-500/40 hover:text-violet-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
                        ADX/DI + Pattern
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.shockPressure && (
                      <button
                        type="button"
                        onClick={() => setShockPressureOpen(true)}
                        title="open the shock + pressure panel - ATR-normalized shock on the latest bar combined with net buy/sell pressure building over prior bars"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-orange-500/40 hover:text-orange-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-orange-400" />
                        Shock + Pressure
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.renkoFootprint && (
                      <button
                        type="button"
                        onClick={() => setRenkoFootprintOpen(true)}
                        title="open the renko + footprint panel - real-market renko brick trend combined with volume-footprint delta (CLV proxy)"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-emerald-500/40 hover:text-emerald-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                        Renko + Footprint
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.renkoFootprintOtc && (
                      <button
                        type="button"
                        onClick={() => setRenkoFootprintOtcOpen(true)}
                        title="open the renko + OTC footprint panel - OTC renko brick trend combined with micro-tick velocity footprint (no real order book on OTC)"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-amber-500/40 hover:text-amber-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                        Renko + OTC Footprint
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.volumeFootprint && (
                      <button
                        type="button"
                        onClick={() => setVolumeFootprintOpen(true)}
                        title="open the volume + footprint panel - real-market relative-volume surge combined with volume-footprint delta (CLV proxy)"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-sky-500/40 hover:text-sky-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                        Volume + Footprint
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.tickVolume && (
                      <button
                        type="button"
                        onClick={() => setTickVolumeOpen(true)}
                        title="open the ticks + volume panel - real-market tick-bar trend combined with relative-volume surge"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-cyan-500/40 hover:text-cyan-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />
                        Ticks + Volume
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.pairCompare && (
                      <button
                        type="button"
                        onClick={() => setPairCompareOpen(true)}
                        title="open the pair compare panel - two assets' ADX/DI + pattern bias side by side, plus the lead-lag relationship between them in both directions (default EURUSD vs US2000)"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-violet-500/40 hover:text-violet-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
                        Pair Compare
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      {panelVisibility.pairSignal && (
                      <button
                        type="button"
                        onClick={() => setPairSignalOpen(true)}
                        title="open the pair signal panel - type any one instrument and get the same ADX/DI + pattern bias + HA pattern bias + per-candle delta read Pair Compare shows per side"
                        className="mb-0.5 flex w-full shrink-0 items-center gap-1.5 rounded-lg border border-[#1c2739] bg-[#0b111c] px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-[#7c8aa5] transition-colors hover:border-violet-500/40 hover:text-violet-300"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
                        Pair Signal
                        <span className="ml-auto text-[8px] font-normal normal-case text-[#3d4d66]">open</span>
                      </button>
                      )}
                      </div>
                      <div className="min-h-0 flex-1">
                        <MarketWatch assets={assets} active={asset} prices={prices} onSelect={handleSelectAsset} onVisibleTickers={handleVisibleTickers} />
                      </div>
                    </div>
                  </Panel>
                  {hHandle}
                  <Panel defaultSize={54} minSize={4}>
                    <div className="ml-0.5 h-full min-h-0">
                      <PairSignalPanel tf={tf} asset={asset} onSelectAsset={handleSelectAsset} onDetail={setPairDetail} />
                    </div>
                  </Panel>
                </PanelGroup>
              )}
            </Panel>

            {vHandle}

            {/* CENTER dock: chart + analytics + bottom workspace - all three
                bands are real resizable panels now (previously the analytics
                row and BottomTabs were fixed-pixel blocks with no scroll and
                no handle, so on a short window they'd get silently clipped
                off the bottom instead of resizing like the left/right docks). */}
            <Panel defaultSize={56} minSize={32}>
              <div className="h-full min-h-0 px-0.5">
                <PanelGroup direction="vertical" autoSaveId="iqos:center" className="h-full">
                  <Panel defaultSize={64} minSize={25}>
                    <div className="flex h-full min-h-0 flex-col">{chartStack}</div>
                  </Panel>
                  {hHandle}
                  <Panel defaultSize={16} minSize={10}>
                    <div className="grid h-full min-h-0 grid-cols-2 grid-rows-[minmax(0,1fr)] gap-2 overflow-hidden">
                      <SignalPanel analysis={analysis} />
                      <>
                        {(deltaSlotFull || candleMathSlotFull) && (
                          <FullscreenBackdrop
                            onClose={() => {
                              setDeltaSlotFull(false)
                              setCandleMathSlotFull(false)
                            }}
                          />
                        )}
                        <div
                          className={
                            deltaSlotFull || candleMathSlotFull
                              ? 'fixed inset-4 z-50 flex flex-col overflow-hidden rounded-lg border border-[#1c2739] bg-[#0b111c] shadow-2xl'
                              : 'flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-[#1c2739] bg-[#0b111c]'
                          }
                        >
                          <div className="flex items-center gap-1 border-b border-[#1c2739] px-2 py-1">
                            {(
                              [
                                ['markov', 'Markov'],
                                ['delta', 'Delta'],
                                ['candlemath', 'Candle Math'],
                              ] as [typeof markovSlotView, string][]
                            ).map(([v, label]) => (
                              <button
                                key={v}
                                type="button"
                                onClick={() => setMarkovSlotView(v)}
                                className={`rounded px-2 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider transition-colors ${
                                  markovSlotView === v ? 'bg-cyan-500/15 text-cyan-300' : 'text-[#4b5a72] hover:text-[#aab6cc]'
                                }`}
                              >
                                {label}
                              </button>
                            ))}
                            {analysisStale && (
                              <span
                                className="ml-2 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-px font-mono text-[8px] font-bold uppercase tracking-wider text-amber-400"
                                title="The last /analysis fetch failed (thin history or kernel restart) - the cards below still show the previous result."
                              >
                                stale
                              </span>
                            )}
                            {markovSlotView === 'delta' && (
                              <div className="ml-auto">
                                <FullscreenButton active={deltaSlotFull} onToggle={() => setDeltaSlotFull((f) => !f)} />
                              </div>
                            )}
                            {markovSlotView === 'candlemath' && (
                              <div className="ml-auto">
                                <FullscreenButton active={candleMathSlotFull} onToggle={() => setCandleMathSlotFull((f) => !f)} />
                              </div>
                            )}
                          </div>
                          <div className="min-h-0 flex-1 overflow-auto">
                            {markovSlotView === 'markov' ? (
                              <MarkovPanel markov={analysis?.markov ?? null} asset={asset} tf={tf} />
                            ) : markovSlotView === 'delta' ? (
                              <DeltaFootprintView asset={asset} tf={tf} large={deltaSlotFull} closedTick={closedTick} />
                            ) : (
                              <CandleMathView asset={asset} tf={tf} large={candleMathSlotFull} closedTick={closedTick} />
                            )}
                          </div>
                        </div>
                      </>
                    </div>
                  </Panel>
                  {hHandle}
                  <Panel defaultSize={20} minSize={12}>
                    <div className="h-full min-h-0 overflow-hidden">
                      <BottomTabs
                        asset={asset}
                        tf={tf}
                        analysis={analysis}
                        positions={positions}
                        history={history}
                        alerts={alerts}
                        patterns={patterns}
                        assets={assets}
                        strategies={strategies}
                        bots={bots}
                        price={livePrice}
                        prices={prices}
                        modeStatus={modeStatus}
                        metaTraderStatus={metaTraderStatus}
                        omniTraderStatus={omniTraderStatus}
                        closedTick={closedTick}
                        refreshMode={loadMode}
                        refreshMetaTrader={loadMetaTrader}
                        refreshOmniTrader={loadOmniTrader}
                        refreshPositions={loadPositions}
                        refreshBots={loadBots}
                        refreshAccount={loadAccount}
                        onSelectSetup={handleSelectSetup}
                        onSelectAsset={handleSelectAsset}
                        onError={(m) => pushToast('danger', m)}
                      />
                    </div>
                  </Panel>
                </PanelGroup>
              </div>
            </Panel>

            {vHandle}

            {/* RIGHT dock: trade ticket / copilot */}
            <Panel defaultSize={27} minSize={16}>
              <PanelGroup direction="vertical" autoSaveId="iqos:right" className="h-full">
                <Panel defaultSize={54} minSize={22}>
                  <div className="ml-0.5 h-full min-h-0 overflow-y-auto">{ticket}</div>
                </Panel>
                {hHandle}
                <Panel defaultSize={46} minSize={22}>
                  <div className="mt-0.5 h-full min-h-0">{copilot}</div>
                </Panel>
              </PanelGroup>
            </Panel>
          </PanelGroup>
        </main>
      )}

      {/* indicator registry picker */}
      <DrawingToolPicker open={drawPickerOpen} onOpenChange={setDrawPickerOpen} />
      <IndicatorPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        registry={registry}
        activeOverlays={activeOverlays.map((o) => o.id)}
        activeSubs={activeSubs.map((o) => o.id)}
        onAddOverlay={(id, params) => setActiveOverlays((prev) => [...prev.filter((o) => o.id !== id), { id, params }])}
        onAddSub={(id, params) => setActiveSubs((prev) => (prev.some((o) => o.id === id) ? prev : [...prev, { id, params }]))}
        onRemoveOverlay={(id) => setActiveOverlays((prev) => prev.filter((o) => o.id !== id))}
        onRemoveSub={(id) => setActiveSubs((prev) => prev.filter((o) => o.id !== id))}
        onReload={() => void osGet<{ ok: boolean; indicators: RegistryEntry[] }>('/indicators').then((d) => { if (d.ok) setRegistry(d.indicators) })}
      />

      {/* status bar */}
      <footer className="flex items-center justify-between border-t border-[#1c2739] bg-[#080d16] px-3 py-1 font-mono text-[9px] text-[#4b5a72]">
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400' : 'bg-rose-500 animate-pulse'}`} />
            kernel :3030 {connected ? 'streaming' : 'reconnecting…'}
          </span>
          <span>{assets.length} instruments · {registry.length || 103} indicators · binary/turbo/digital/cfd</span>
          <span className="hidden sm:inline">markov · montecarlo · hurst · garch · kalman-ou · 35 patterns · 11 strategies · 11 tfs</span>
          {bots.some((b) => b.bot.enabled) && (
            <span className="flex items-center gap-1 text-emerald-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              autopilot: {bots.filter((b) => b.bot.enabled).length} armed
            </span>
        )}
          {osMode === 'auto' ? (
            <span className="flex items-center gap-1 animate-pulse font-bold text-amber-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
              no-human mode: OS trading autonomously
            </span>
          ) : (
            <span className="flex items-center gap-1 text-cyan-500">
              <span className="h-1.5 w-1.5 rounded-full bg-cyan-600" />
              human-in-the-loop
            </span>
          )}
          {screenerLive > 0 && (
            <span className="flex items-center gap-1 text-cyan-400">
              <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />
              screener: {screenerLive} pairs live
            </span>
          )}
          {sentinelArmed && (
            <span className="flex items-center gap-1 animate-pulse text-rose-400">
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
              sentinel: breaker tripped
            </span>
          )}
          {watchdogStopped > 0 && (
            <span className="flex items-center gap-1 animate-pulse text-amber-400">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
              watchdog: {watchdogStopped} bot{watchdogStopped === 1 ? '' : 's'} held
            </span>
          )}
          {archiveBars > 0 && (
            <span className="flex items-center gap-1 text-violet-400">
              <span className="h-1.5 w-1.5 rounded-full bg-violet-400" />
              archive: {archiveBars > 1_000_000 ? `${(archiveBars / 1_000_000).toFixed(1)}M` : `${Math.round(archiveBars / 1000)}k`} bars
            </span>
          )}
        </div>
        <span className="hidden md:inline">unofficial · practice balance by default · not affiliated with IQ Option</span>
      </footer>
    </div>
  )
}
