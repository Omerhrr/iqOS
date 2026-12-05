// MSL drawing tools: an MSL script that calls shape.* is a DRAWING TOOL. The user clicks N anchor points (tool.anchors(n)); the kernel runs the script ONCE
// with those anchors (anchor.t(i) / anchor.p(i) / anchor.hi(i,j) ...) against the chart's candles and returns the shapes to draw. Nothing here trades.
import { parseStrategyScript, evaluateStrategyScript, listScriptInputs, sanitizeInputOverrides, type MslInputValue, type MslShapeOut, type MslSeriesCtx } from './strategylang'
import type { Candle, IndicatorParamDef } from '../types'

export interface DrawingAnchor { t: number; p: number }
export interface MslDrawingMeta { title: string; desc: string; category: string; anchors: number; freehand?: boolean; replaces?: string; params: IndicatorParamDef[] }

const MAX_BARS = 3000
const toSeries = (cs: Candle[], asset?: string): MslSeriesCtx => ({ asset, open: cs.map((x) => x.open), high: cs.map((x) => x.high), low: cs.map((x) => x.low), close: cs.map((x) => x.close), volume: cs.map((x) => x.volume ?? 0), time: cs.map((x) => x.time) })

/** Run a drawing-tool script for the given anchors. Missing anchors (a tool still being placed) are padded with the last one so the preview shows while clicking. */
export function evalDrawingTool(script: string, anchors: DrawingAnchor[], inputs: Record<string, number | string | boolean> | undefined, candles: Candle[], asset?: string): { ok: true; out: MslShapeOut; params: IndicatorParamDef[] } | { ok: false; error: string } {
  const parsed = parseStrategyScript(script)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const li = listScriptInputs(script)
  if (!li.ok) return { ok: false, error: li.error }
  const { values } = sanitizeInputOverrides(li.inputs, inputs ?? {})
  const cs = candles.slice(-MAX_BARS)
  const want = /tool\.anchors\s*\(\s*(\d+)/.exec(script)
  const free = /tool\.freehand\s*\(/.test(script)
  const n = free ? Math.max(2, Math.min(400, anchors.length)) : want ? Math.max(1, Math.min(12, Number(want[1]))) : Math.max(1, anchors.length)
  const A = anchors.filter((a) => Number.isFinite(a.t) && Number.isFinite(a.p))
  if (!A.length) return { ok: false, error: 'a drawing needs at least one anchor point' }
  while (A.length < n) A.push(A[A.length - 1])
  const r = evaluateStrategyScript(parsed.ast, {}, undefined, toSeries(cs, asset), undefined, undefined, { keyPrefix: `mslshape|${asset ?? ''}`, barTimeSec: cs.length ? cs[cs.length - 1].time : 0 }, undefined, values as Record<string, MslInputValue>, true, { anchors: A.slice(0, free ? 400 : Math.max(n, 1)) })
  if (r.error) return { ok: false, error: r.error }
  if (!r.shapes || !r.shapes.shapes.length) return { ok: false, error: 'the script drew nothing - call shape.line / shape.box / shape.text ... (a drawing tool must draw at least one shape)' }
  const params: IndicatorParamDef[] = li.inputs.map((i) => ({ key: i.name, label: i.label ?? i.name, default: typeof i.def === "number" ? i.def : 0, min: i.min ?? 0, max: i.max ?? 1000, step: 1 } as unknown as IndicatorParamDef))
  return { ok: true, out: r.shapes, params }
}

/** title / description / category / anchor count / params, read by running the script on a synthetic pair of anchors */
export function readDrawingMeta(script: string, candles: Candle[]): { ok: true; meta: MslDrawingMeta } | { ok: false; error: string } {
  const lit = (k: string): string | undefined => new RegExp(`tool\\.${k}\\s*\\(\\s*"([^"]*)"`).exec(script)?.[1]
  const cs = candles.length >= 10 ? candles : synthetic()
  const a = cs[Math.floor(cs.length * 0.4)], b = cs[Math.floor(cs.length * 0.8)]
  const r = evalDrawingTool(script, [{ t: a.time, p: a.close }, { t: b.time, p: b.close }], undefined, cs)
  if (!r.ok) return { ok: false, error: r.error }
  const n = r.out.anchors
  if (!n) return { ok: false, error: 'a drawing tool must declare how many clicks it needs: tool.anchors(2)' }
  return { ok: true, meta: { title: (lit('title') ?? r.out.title ?? 'Custom tool').slice(0, 40), desc: lit('desc') ?? r.out.desc ?? '', category: lit('category') ?? r.out.category ?? 'custom', anchors: n, ...(r.out.freehand ? { freehand: true } : {}), replaces: lit('replaces') ?? r.out.replaces, params: r.params } }
}
function synthetic(): Candle[] { return Array.from({ length: 60 }, (_, i) => ({ time: 1700000000 + i * 60, open: 100 + i * 0.1, high: 101 + i * 0.1, low: 99 + i * 0.1, close: 100.5 + i * 0.1, volume: 1 }) as Candle) }
