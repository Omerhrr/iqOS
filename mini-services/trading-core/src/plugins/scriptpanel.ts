// IQAIR//OS - Script panels
//
// A saved Script Panel is an MSL script that uses `panel.*` (analytics/strategylang.ts panelMethod) to declare what a dock tab shows: a table row per pair, plus
// stat tiles, notes and mini charts for the focus pair. This service stores the saved panels (data/script_panels.json, a short hand-made list like meta_strategies.json)
// and RUNS one: pick the pairs (current / all open / Best pairs board / custom list), evaluate the script on each through MetaStrategyService.testScript (so every
// namespace and source a trading script can read, a panel can read), cache each result for the panel's refresh interval, and return rows, tiles, notes and charts.
// Nothing here trades. Closed candles + live reads only, same contract as a script's dry run.

import type { PanelReadResult } from '../analytics/strategylang'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelContext, Plugin } from '../kernel'
import type { Timeframe } from '../types'
import { ALL_TIMEFRAMES } from '../types'
import type { MarketDataService } from './market-data'
import type { MetaStrategyService } from './metastrategy'
import type { SignalService } from './signal'
import { listScriptInputs, sanitizeInputOverrides, type MslPanelCell, type MslPanelFmt, type MslPanelItem, type MslInputValue, type MslInputDecl } from '../analytics/strategylang'
import { assetIsOtc, isOtcTicker } from '../lib/otc'

export type PanelSource = 'current' | 'open' | 'best' | 'list'

export interface ScriptPanelSpec {
  id: string
  name: string
  script: string
  tf: Timeframe
  source: PanelSource
  /** source 'open': a category filter ('all' = every category) */
  category: string
  /** source 'open' / 'list': most pairs scanned per run */
  limit: number
  /** source 'list': the tickers */
  pairs: string[]
  includeOtc: boolean
  /** edited `input` values (script defaults fill the rest) */
  inputs: Record<string, MslInputValue>
  /** cache + auto-refresh seconds */
  refreshSec: number
  /** show as its own bottom-dock tab */
  tab: boolean
  updatedAt: number
}

export interface PanelRunRow {
  asset: string
  name: string
  dir: 'call' | 'put' | 'none'
  conf: number
  cells: Record<string, MslPanelCell>
  detail: string[]
  sort: number | null
}

export interface PanelRunGroup {
  name: string
  color?: string
  sub?: string
  columns: { label: string; fmt: MslPanelFmt }[]
  rows: PanelRunRow[]
  /** rows cut by panel.limit() */
  trimmed: number
}

export interface PanelRunAgg { label: string; value: number; fmt: MslPanelFmt; color?: string; history: number[] }

export interface PanelRunInput { decl: MslInputDecl; value: MslInputValue }

/** what the viewer may override per run without editing the saved panel (the live controls) */
export interface PanelOverrides { tf?: string; source?: string; includeOtc?: boolean; inputs?: Record<string, unknown> }

export interface PanelRunResult {
  ok: true
  /** how often the panel is re-run (the script's panel.refresh(), else the saved refresh) */
  refreshSec?: number
  id: string | null
  title: string
  tf: Timeframe
  source: PanelSource
  includeOtc: boolean
  focus: string
  groups: PanelRunGroup[]
  heat: { cells: { asset: string; value: number; text?: string; color?: string }[]; lo: number; hi: number } | null
  aggs: PanelRunAgg[]
  items: MslPanelItem[]
  secs: { name: string; closed: boolean }[]
  layout: { mode: 'stack' | 'columns' | 'tabs'; n?: number }
  /** built-in live controls the script asked for (tf, source, filter, otc) and the timeframe chips on offer */
  controls: string[]
  tfs: string[]
  /** every `input` line of the script with the value this run used */
  inputs: PanelRunInput[]
  rowCount: number
  scanned: number
  evaluated: number
  cached: number
  hidden: number
  failed: number
  errors: { asset: string; error: string }[]
  truncated: boolean
  ms: number
  ts: number
}

const MAX_PANELS = 40
const MAX_LIMIT = 250
const RUN_BUDGET_MS = 8_000
const HISTORY_CAP = 120
const ALL_TFS_UI = ['30s', '1m', '2m', '5m', '15m', '30m', '1h']
const CACHE_CAP = 4000
/** a panel nobody has looked at for this long no longer keeps its pairs fresh */
const VIEWED_MS = 180_000
const WARM_CAP = 300
/** a 1m bar at most this old = live prices (used only to put live pairs first) */
const LIVE_BAR_SEC = 300

type Evaluated = { ts: number; res: ReturnType<MetaStrategyService['testScript']> }

function hashStr(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

export class ScriptPanelService {
  private ctx!: KernelContext
  private panels = new Map<string, ScriptPanelSpec>()
  private path = join(process.cwd(), 'data', 'script_panels.json')
  private cache = new Map<string, Evaluated>()
  /** the refresh (seconds) a script declared with panel.refresh(), by script+inputs signature - known before the next run so even the focus pair's cache honours it */
  private declRefresh = new Map<string, number>()
  /** cross-pair stat history: panel|tf|source|label -> samples (memory only, resets on restart) */
  private history = new Map<string, { ts: number; v: number[] }>()

  /** pairs of the panels being looked at (panel|source|otc -> when, which): the live feed rotates through them so a scanner does not read dead candles */
  private viewed = new Map<string, { ts: number; pairs: string[] }>()

  /** read by market-data's rotation */
  warmAssets(): string[] {
    const out = new Set<string>()
    for (const [k, v] of this.viewed) {
      if (Date.now() - v.ts > VIEWED_MS) { this.viewed.delete(k); continue }
      for (const a of v.pairs) if (out.size < WARM_CAP) out.add(a)
    }
    return [...out].sort() // a stable order: the rotation walks it by position
  }

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as ScriptPanelSpec[]
      if (Array.isArray(raw)) for (const p of raw) if (p && typeof p.id === 'string') this.panels.set(p.id, this.normalize(p, p.id))
    } catch {
      /* first run: no file yet */
    }
    ctx.log('scriptpanel', `Script panels online (${this.panels.size} saved)`)
  }

  stop(): void {
    this.cache.clear()
  }

  private persist(): void {
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      writeFileSync(this.path, JSON.stringify([...this.panels.values()], null, 2))
    } catch {
      /* a failed write must never break the live kernel */
    }
  }

  private normalize(p: Partial<ScriptPanelSpec>, id: string): ScriptPanelSpec {
    const tf = (ALL_TIMEFRAMES as string[]).includes(String(p.tf)) ? (p.tf as Timeframe) : '1m'
    const source: PanelSource = p.source === 'open' || p.source === 'best' || p.source === 'list' ? p.source : 'current'
    const inputs: Record<string, MslInputValue> = {}
    if (p.inputs && typeof p.inputs === 'object' && !Array.isArray(p.inputs)) {
      for (const [k, v] of Object.entries(p.inputs)) if (/^[A-Za-z_]\w{0,40}$/.test(k) && (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string')) inputs[k] = v as MslInputValue
    }
    return {
      id,
      name: String(p.name ?? 'Script panel').slice(0, 40) || 'Script panel',
      script: String(p.script ?? '').slice(0, 60_000),
      tf,
      source,
      category: String(p.category ?? 'all').slice(0, 30) || 'all',
      limit: Math.max(1, Math.min(MAX_LIMIT, Math.round(Number(p.limit ?? 30)) || 30)),
      pairs: Array.isArray(p.pairs) ? p.pairs.map((x) => String(x).trim()).filter(Boolean).slice(0, MAX_LIMIT) : [],
      includeOtc: p.includeOtc !== false,
      inputs,
      refreshSec: Math.max(source === 'current' ? 1 : 3, Math.min(600, Math.round(Number(p.refreshSec ?? 10)) || 10)),
      tab: p.tab !== false,
      updatedAt: Date.now(),
    }
  }

  list(): ScriptPanelSpec[] {
    return [...this.panels.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  get(id: string): ScriptPanelSpec | undefined {
    return this.panels.get(id)
  }

  save(p: Partial<ScriptPanelSpec>): ScriptPanelSpec {
    const id = p.id && this.panels.has(p.id) ? p.id : `panel:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
    if (!this.panels.has(id) && this.panels.size >= MAX_PANELS) throw new Error(`at most ${MAX_PANELS} saved panels - delete one first`)
    const spec = this.normalize(p, id)
    if (!spec.script.trim()) throw new Error('a panel needs a script')
    this.panels.set(id, spec)
    this.persist()
    return spec
  }

  /** The viewer's LIVE settings made the panel's own: timeframe chip + input values are written onto the saved spec, so everything that reads the panel (MSL `panels.*` in a strategy / bot) uses exactly what the panel shows now. `reset` clears the input overrides back to the script's defaults. */
  updateLive(id: string, patch: { tf?: string; inputs?: Record<string, MslInputValue>; reset?: boolean }): ScriptPanelSpec {
    const cur = this.panels.get(id)
    if (!cur) throw new Error(`no saved panel "${id}"`)
    const spec: ScriptPanelSpec = { ...cur }
    if (patch.tf && (ALL_TIMEFRAMES as string[]).includes(patch.tf)) spec.tf = patch.tf as Timeframe
    if (patch.reset) spec.inputs = {}
    else if (patch.inputs && typeof patch.inputs === 'object') {
      const decls = listScriptInputs(cur.script)
      if (!decls.ok) throw new Error(decls.error)
      spec.inputs = sanitizeInputOverrides(decls.inputs, { ...cur.inputs, ...patch.inputs }).values
    }
    spec.updatedAt = Date.now()
    this.panels.set(id, spec)
    this.persist()
    return spec
  }

  remove(id: string): boolean {
    const had = this.panels.delete(id)
    if (had) this.persist()
    return had
  }

  /** `panels.*` reads (MSL): what a SAVED panel shows for ONE pair - the panel's script evaluated for that pair at its saved (or a given) timeframe, with the saved inputs, cached for the panel's refresh window. No nesting: a panel script cannot read panels. */
  private readNest = 0
  readFor(nameOrId: string, asset: string, tf?: string): PanelReadResult | null {
    if (this.readNest > 0) throw new Error('panels.*() cannot be used inside a panel script (panels do not read panels)')
    const q = nameOrId.trim().toLowerCase()
    const saved = [...this.panels.values()].find((p) => p.id.toLowerCase() === q || p.name.trim().toLowerCase() === q)
    if (!saved) return { ok: false, error: `no saved panel "${nameOrId}" (saved: ${[...this.panels.values()].map((p) => p.name).slice(0, 10).join(', ') || 'none'})`, hidden: false, cols: {}, cards: {}, aggs: {} }
    const useTf = (tf && (ALL_TIMEFRAMES as string[]).includes(tf) ? tf : saved.tf) as Timeframe
    const declRes = listScriptInputs(saved.script)
    if (!declRes.ok) return { ok: false, error: declRes.error, hidden: false, cols: {}, cards: {}, aggs: {} }
    const inputs = sanitizeInputOverrides(declRes.inputs, { ...saved.inputs }).values
    const sig = hashStr(saved.script + '|' + JSON.stringify(inputs))
    const key = `${sig}|${asset}|${useTf}`
    const ttl = Math.max(5, saved.refreshSec) * 1000
    let hit = this.cache.get(key)
    if (!hit || Date.now() - hit.ts >= ttl) {
      const meta = this.ctx.use<MetaStrategyService>('metaStrategy')
      let res: Evaluated['res']
      this.readNest++
      try { res = meta.testScript(saved.script, asset, useTf, inputs, saved.id.startsWith('panel:') ? saved.id : 'draft') } catch (err) { res = { ok: false, error: err instanceof Error ? err.message : String(err) } } finally { this.readNest-- }
      hit = { ts: Date.now(), res }
      this.cache.set(key, hit)
    }
    const res = hit.res
    if (!res.ok) return { ok: false, error: res.error ?? 'the panel script failed for this pair', hidden: false, cols: {}, cards: {}, aggs: {} }
    const pn = res.panel
    const cols: PanelReadResult['cols'] = {}
    for (const c of pn?.cols ?? []) if (!(c.label in cols)) cols[c.label] = c.value as number | string | number[]
    const cards: PanelReadResult['cards'] = {}
    for (const it of pn?.items ?? []) if (it.k === 'card' && !(it.label in cards)) cards[it.label] = it.value
    const aggs: PanelReadResult['aggs'] = {}
    for (const a of pn?.aggs ?? []) aggs[a.label] = a.value
    return { ok: true, hidden: !!pn?.hide, cols, cards, aggs, group: pn?.group?.name, sort: pn?.sort?.value, heat: pn?.heat?.value, direction: res.direction ?? 'none', confidence: res.confidence ?? 0 }
  }

  /** sold as an option right now. "EURUSD-op" (the digital twin) does not count while plain EURUSD is sold too: the same market twice would cost two feed slots. */
  private optionPair(market: MarketDataService, t: string): boolean {
    if (!market.sellsOption?.(t)) return false
    const base = t.endsWith('-op') ? t.slice(0, -3) : ''
    return !(base && !market.listedOtc?.(base) && market.sellsOption(base))
  }

  /** Resolve the tickers a panel scans (open pairs only). */
  private pairsFor(spec: ScriptPanelSpec, focus: string): { pairs: string[]; names: Map<string, string> } {
    const market = this.ctx.use<MarketDataService>('market')
    const assets = market.listAssets().filter((a) => a.open)
    const names = new Map(assets.map((a) => [a.ticker, a.name]))
    const otcOk = (t: string) => spec.includeOtc || !isOtcTicker(t)
    let pairs: string[] = []
    if (spec.source === 'current') pairs = [focus]
    else if (spec.source === 'open') {
      // real / OTC exactly as the OTC Map tab says (a mark, else the pair's own flag or name). Then the pairs worth a slot first: live prices, then sold as an option - the first
      // `limit` of 1000+ open pairs used to be whatever came first in the list, most of them chart-only stocks with old candles.
      const rank = (t: string) => ((market.barAgeSec?.(t) ?? 0) <= LIVE_BAR_SEC ? 2 : 0) + (this.optionPair(market, t) ? 1 : 0)
      pairs = assets
        .filter((a) => (spec.category === 'all' || a.category === spec.category) && (spec.includeOtc || !assetIsOtc(a)))
        .map((a) => ({ t: a.ticker, r: rank(a.ticker) }))
        .sort((x, y) => y.r - x.r)
        .map((x) => x.t)
    }
    else if (spec.source === 'best') {
      const b = this.ctx.use<SignalService>('signal').best(spec.tf)
      if (b.ok) pairs = b.leaderboard.map((r) => r.asset).filter(otcOk)
    } else pairs = spec.pairs.filter((t) => names.has(t) && otcOk(t))
    return { pairs: pairs.slice(0, spec.limit), names }
  }

  /** Run a panel (saved id, or an unsaved spec for the editor's preview). `focus` is the chart's pair: it supplies the tiles, charts, ladders and buttons. `over` = the viewer's live controls (timeframe / source / OTC / input values), applied on top of the saved spec without saving. */
  run(saved: ScriptPanelSpec, focus: string, opts: { force?: boolean; over?: PanelOverrides } = {}): PanelRunResult | { ok: false; error: string } {
    const t0 = Date.now()
    const meta = this.ctx.use<MetaStrategyService>('metaStrategy')
    const declRes = listScriptInputs(saved.script)
    if (!declRes.ok) return { ok: false, error: declRes.error }
    const decls = declRes.inputs
    // effective spec = saved spec + the viewer's live controls (validated; a bad override is ignored, never trusted)
    const o = opts.over ?? {}
    const spec: ScriptPanelSpec = { ...saved }
    if (o.tf && (ALL_TIMEFRAMES as string[]).includes(o.tf)) spec.tf = o.tf as Timeframe
    if (o.source === 'current' || o.source === 'open' || o.source === 'best' || o.source === 'list') spec.source = o.source
    if (typeof o.includeOtc === 'boolean') spec.includeOtc = o.includeOtc
    const merged = sanitizeInputOverrides(decls, { ...saved.inputs, ...(o.inputs ?? {}) }).values
    spec.inputs = merged
    const sig = hashStr(spec.script + '|' + JSON.stringify(spec.inputs))
    const { pairs, names } = this.pairsFor(spec, focus)
    if (spec.source === 'open' || spec.source === 'list') {
      // pairs sold as options are kept fresh while the panel is open; a hand-picked list is kept as it is
      const mk = this.ctx.use<MarketDataService>('market')
      const warm = spec.source === 'list' ? pairs : pairs.filter((t) => this.optionPair(mk, t))
      this.viewed.set(`${saved.id}|${spec.source}|${spec.includeOtc}`, { ts: t0, pairs: warm })
    }
    if (!pairs.length) return { ok: false, error: spec.source === 'best' ? 'the Best pairs board is empty right now' : "no open pairs match this panel's source" }
    const order = [focus, ...pairs.filter((p) => p !== focus)]
    const minRefresh = spec.source === 'current' ? 1 : 3
    let ttl = Math.min(spec.refreshSec, Math.max(minRefresh, this.declRefresh.get(sig) ?? Infinity)) * 1000
    const prefix = saved.id.startsWith('panel:') ? saved.id : 'draft'
    let evaluated = 0
    let cached = 0
    let truncated = false
    const results = new Map<string, Evaluated['res']>()
    for (const asset of order) {
      const key = `${sig}|${asset}|${spec.tf}`
      const hit = this.cache.get(key)
      if (!opts.force && hit && t0 - hit.ts < ttl) { results.set(asset, hit.res); cached++; if (asset === focus && hit.res.ok && hit.res.panel?.refresh) ttl = Math.min(ttl, Math.max(minRefresh, hit.res.panel.refresh) * 1000); continue }
      if (asset !== focus && Date.now() - t0 > RUN_BUDGET_MS) { truncated = true; if (hit) results.set(asset, hit.res); continue }
      let res: Evaluated['res']
      try { res = meta.testScript(spec.script, asset, spec.tf, spec.inputs, prefix) } catch (err) { res = { ok: false, error: err instanceof Error ? err.message : String(err) } }
      this.cache.set(key, { ts: Date.now(), res })
      results.set(asset, res)
      evaluated++
      if (asset === focus && res.ok && res.panel?.refresh) { this.declRefresh.set(sig, res.panel.refresh); ttl = Math.min(ttl, Math.max(minRefresh, res.panel.refresh) * 1000) }
    }
    if (this.cache.size > CACHE_CAP) for (const k of [...this.cache.keys()].slice(0, 1000)) this.cache.delete(k)

    const errors: { asset: string; error: string }[] = []
    let hidden = 0
    let failed = 0
    let title = saved.name
    let items: MslPanelItem[] = []
    let secs: { name: string; closed: boolean }[] = []
    let layout: PanelRunResult['layout'] = { mode: 'stack' }
    let limit = 0
    let controls: string[] = []
    let tfs: string[] = []
    let heatScale: { lo: number; hi: number } | undefined
    const groups = new Map<string, PanelRunGroup>()
    const heatCells: { asset: string; value: number; text?: string; color?: string }[] = []
    const aggVals = new Map<string, { vals: number[]; fn: string; fmt: MslPanelFmt; color?: string }>()
    // the focus pair first: it owns the panel-wide declarations
    const fr = results.get(focus)
    if (fr && !fr.ok) { failed++; errors.push({ asset: focus, error: fr.error ?? 'failed' }) }
    if (fr?.ok && fr.panel) {
      const pn = fr.panel
      if (pn.title) title = pn.title
      items = pn.items; secs = pn.secs
      if (pn.layout) layout = pn.layout
      if (pn.limit) limit = pn.limit
      if (pn.controls) controls = pn.controls
      if (pn.tfs) tfs = pn.tfs
    }
    for (const asset of pairs) {
      const res = results.get(asset)
      if (!res) continue
      if (!res.ok) {
        if (asset !== focus) failed++
        if (asset !== focus && errors.length < 6) errors.push({ asset, error: res.error ?? 'failed' })
        continue
      }
      const pn = res.panel
      for (const ag of pn?.aggs ?? []) {
        const e = aggVals.get(ag.label) ?? { vals: [], fn: ag.fn, fmt: ag.fmt, color: ag.color }
        e.vals.push(ag.value)
        aggVals.set(ag.label, e)
      }
      if (pn?.heatScale && !heatScale) heatScale = pn.heatScale
      if (pn?.hide) { hidden++; continue }
      if (pn?.heat) heatCells.push({ asset, ...pn.heat })
      const gname = pn?.group?.name ?? ''
      let g = groups.get(gname)
      if (!g) {
        if (groups.size >= 12) { hidden++; continue }
        g = { name: gname, color: pn?.group?.color, sub: pn?.group?.sub, columns: [], rows: [], trimmed: 0 }
        groups.set(gname, g)
      }
      const cells: PanelRunRow['cells'] = {}
      for (const c of pn?.cols ?? []) {
        if (!(c.label in cells)) cells[c.label] = c
        if (!g.columns.some((x) => x.label === c.label)) g.columns.push({ label: c.label, fmt: c.fmt })
      }
      g.rows.push({ asset, name: names.get(asset) ?? asset, dir: res.direction ?? 'none', conf: res.confidence ?? 0, cells, detail: pn?.detail ?? [], sort: pn?.sort ? (pn.sort.dir === 'asc' ? -pn.sort.value : pn.sort.value) : null })
    }
    const grpList = [...groups.values()]
    for (const g of grpList) {
      const anySort = g.rows.some((r) => r.sort !== null)
      g.rows.sort((a, b) => (anySort ? (b.sort ?? -Infinity) - (a.sort ?? -Infinity) : b.conf - a.conf) || a.asset.localeCompare(b.asset))
      if (limit && g.rows.length > limit) { g.trimmed = g.rows.length - limit; g.rows = g.rows.slice(0, limit) }
    }
    const rowCount = grpList.reduce((n, g) => n + g.rows.length, 0)

    // cross-pair stat tiles + their history (sampled at most once per refresh window)
    const aggs: PanelRunAgg[] = []
    for (const [lab, e] of aggVals) {
      const v = e.vals
      const nz = v.filter((x) => x !== 0).length
      const value = e.fn === 'count' ? nz : e.fn === 'sum' ? v.reduce((a, b) => a + b, 0) : e.fn === 'avg' ? v.reduce((a, b) => a + b, 0) / (v.length || 1) : e.fn === 'min' ? Math.min(...v) : e.fn === 'max' ? Math.max(...v) : v.length ? nz / v.length : 0
      const hk = `${prefix}|${spec.tf}|${spec.source}|${lab}`
      const h = this.history.get(hk) ?? { ts: 0, v: [] }
      if (Date.now() - h.ts >= Math.max(5_000, ttl) || !h.v.length) { h.v.push(value); h.ts = Date.now(); if (h.v.length > HISTORY_CAP) h.v.shift() }
      this.history.set(hk, h)
      aggs.push({ label: lab, value, fmt: e.fmt, color: e.color, history: [...h.v] })
    }
    if (this.history.size > 600) for (const k of [...this.history.keys()].slice(0, 100)) this.history.delete(k)

    const heat = heatCells.length
      ? { cells: heatCells, lo: heatScale?.lo ?? Math.min(...heatCells.map((c) => c.value)), hi: heatScale?.hi ?? Math.max(...heatCells.map((c) => c.value)) }
      : null
    if (!rowCount && !items.length && !aggs.length && !heat && failed >= pairs.length) {
      return { ok: false, error: errors[0] ? `${errors[0].asset}: ${errors[0].error}` : 'the script failed on every pair' }
    }
    const inputs: PanelRunInput[] = decls.map((d) => ({ decl: d, value: spec.inputs[d.name] ?? d.def }))
    return {
      ok: true, id: saved.id.startsWith('panel:') ? saved.id : null, title, tf: spec.tf, source: spec.source, includeOtc: spec.includeOtc, focus,
      groups: grpList, heat, aggs, items, secs, layout, controls, tfs: tfs.length ? tfs : ALL_TFS_UI, inputs,
      rowCount, scanned: pairs.length, evaluated, cached, hidden, failed, errors, truncated, ms: Date.now() - t0, ts: Date.now(),
      refreshSec: Math.round(ttl / 1000),
    }
  }

  /** An unsaved spec built from a request body (the editor's Preview). */
  draft(body: Record<string, unknown>): ScriptPanelSpec {
    return this.normalize({ ...(body as Partial<ScriptPanelSpec>) }, 'draft')
  }
}

export const scriptPanelPlugin: Plugin = {
  name: 'scriptpanel',
  start: async (ctx) => {
    const svc = new ScriptPanelService()
    ctx.provide('scriptpanel', svc)
    await svc.start(ctx)
  },
}
