// IQAIR//OS - MSL custom indicators (and, stage 2, chart types)
//
// A saved custom indicator is an MSL script that calls plot.* (analytics/strategylang.ts plotMethod). It is kept in data/msl_custom.json (survives browser clears) and
// registered into the shared indicator REGISTRY, so it appears in the Indicator Library, takes its `input` lines as parameters, and is served by /indicator like any built-in.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelContext, Plugin } from '../kernel'
import type { IndicatorDef } from '../types'
import { registerCustomIndicator, unregisterCustomIndicator } from '../analytics/registry'
import { computeMslIndicator, readMslIndicatorMeta } from '../analytics/mslindicator'
import { parseStrategyScript } from '../analytics/strategylang'

export interface CustomIndicatorSpec { id: string; name: string; script: string; updatedAt: number }
/** an MSL chart type: a script that builds each bar with plot.candle(o,h,l,c) (id 'mslc_...') */
export type CustomChartTypeSpec = CustomIndicatorSpec

const MAX_SCRIPT = 20000
const MAX_SAVED = 60

export class MslCustomService {
  private ctx!: KernelContext
  private items = new Map<string, CustomIndicatorSpec>()
  private charts = new Map<string, CustomChartTypeSpec>()
  private path = join(process.cwd(), 'data', 'msl_custom.json')

  async start(ctx: KernelContext): Promise<void> {
    this.ctx = ctx
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { indicators?: CustomIndicatorSpec[]; chartTypes?: CustomChartTypeSpec[] }
      for (const s of raw.chartTypes ?? []) if (s && typeof s.id === 'string' && typeof s.script === 'string') this.charts.set(s.id, s)
      for (const s of raw.indicators ?? []) {
        if (!s || typeof s.id !== 'string' || typeof s.script !== 'string') continue
        try { this.items.set(s.id, s); this.register(s) } catch { /* a script that no longer parses is kept but not offered */ }
      }
    } catch { /* first run */ }
    ctx.log('mslcustom', `MSL custom indicators online (${this.items.size} saved)`)
  }

  stop(): void {}

  private persist(): void {
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true })
      writeFileSync(this.path, JSON.stringify({ indicators: [...this.items.values()], chartTypes: [...this.charts.values()] }, null, 2))
    } catch { /* never break the kernel */ }
  }

  private register(s: CustomIndicatorSpec): void {
    const m = readMslIndicatorMeta(s.script)
    if (!m.ok) throw new Error(m.error)
    const script = s.script
    const def: IndicatorDef = {
      id: s.id,
      name: s.name || m.meta.title,
      category: m.meta.category,
      pane: m.meta.pane,
      params: m.meta.params,
      description: `${m.meta.description} (MSL custom)`,
      compute: (candles, params) => computeMslIndicator(candles, script, params, `mslind:${s.id}`),
    }
    registerCustomIndicator(def)
  }

  list(): CustomIndicatorSpec[] { return [...this.items.values()].sort((a, b) => b.updatedAt - a.updatedAt) }

  save(input: { id?: string; name?: string; script?: string }): CustomIndicatorSpec {
    const script = String(input.script ?? '')
    if (!script.trim()) throw new Error('script is empty')
    if (script.length > MAX_SCRIPT) throw new Error(`script is too long (max ${MAX_SCRIPT} chars)`)
    const m = readMslIndicatorMeta(script)
    if (!m.ok) throw new Error(m.error)
    const name = (input.name ?? m.meta.title).trim().slice(0, 40) || 'Custom indicator'
    let id = input.id && /^msl_[a-z0-9_]{1,40}$/.test(input.id) ? input.id : ''
    if (!id) {
      const base = 'msl_' + (name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'indicator')
      id = base
      for (let k = 2; this.items.has(id); k++) id = `${base}_${k}`
    }
    if (!this.items.has(id) && this.items.size >= MAX_SAVED) throw new Error(`at most ${MAX_SAVED} custom indicators`)
    const spec: CustomIndicatorSpec = { id, name, script, updatedAt: Date.now() }
    this.register(spec)
    this.items.set(id, spec)
    this.persist()
    return spec
  }

  listCharts(): CustomChartTypeSpec[] { return [...this.charts.values()].sort((a, b) => b.updatedAt - a.updatedAt) }
  getChart(id: string): CustomChartTypeSpec | undefined { return this.charts.get(id) }

  saveChart(input: { id?: string; name?: string; script?: string }): CustomChartTypeSpec {
    const script = String(input.script ?? '')
    if (!script.trim()) throw new Error('script is empty')
    if (script.length > MAX_SCRIPT) throw new Error(`script is too long (max ${MAX_SCRIPT} chars)`)
    const p = parseStrategyScript(script)
    if (!p.ok) throw new Error(p.error)
    if (!/plot\.candle\s*\(/.test(script)) throw new Error('a chart type must call plot.candle(open, high, low, close)')
    const name = (input.name ?? /plot\.title\s*\(\s*"([^"]*)"/.exec(script)?.[1] ?? 'Custom chart').trim().slice(0, 30) || 'Custom chart'
    let id = input.id && /^mslc_[a-z0-9_]{1,40}$/.test(input.id) ? input.id : ''
    if (!id) {
      const base = 'mslc_' + (name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'chart')
      id = base
      for (let k = 2; this.charts.has(id); k++) id = `${base}_${k}`
    }
    if (!this.charts.has(id) && this.charts.size >= 30) throw new Error('at most 30 custom chart types')
    const spec: CustomChartTypeSpec = { id, name, script, updatedAt: Date.now() }
    this.charts.set(id, spec)
    this.persist()
    return spec
  }

  removeChart(id: string): boolean {
    const had = this.charts.delete(id)
    if (had) this.persist()
    return had
  }

  remove(id: string): boolean {
    const had = this.items.delete(id)
    if (had) { unregisterCustomIndicator(id); this.persist() }
    return had
  }
}

export const mslCustomPlugin: Plugin = {
  name: 'mslcustom',
  start: async (ctx) => {
    const svc = new MslCustomService()
    ctx.provide('mslcustom', svc)
    await svc.start(ctx)
  },
}
