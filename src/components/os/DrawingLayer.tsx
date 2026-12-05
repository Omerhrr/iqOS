'use client'

// DR - drawing tools for the main chart (TradingView style): trendline, ray, arrow, parallel channel, horizontal line, vertical line, rectangle (box), fib retracement, text.
// Every drawing is stored as (time, price) points, so it stays glued to the market when you scroll, zoom or rescale; it can be selected, dragged whole, reshaped by its handles, recoloured,
// restyled and deleted, with undo / redo and an optional magnet that snaps to candle open/high/low/close. Trendlines, channels and fibs can extend to the right so they keep following
// price after the chart has moved past them. Drawings are kept per asset in this browser (localStorage). The layer is a canvas on top of the chart; it only intercepts the mouse when a tool
// is active or the pointer is on a drawing, so normal chart panning is untouched.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { IChartApi, Logical } from 'lightweight-charts'
import { osGet, osPost } from '@/lib/os/client'

// a tool id: 'cursor', one of the hand-coded NATIVE tools below, or the id of an MSL drawing tool (built-in 'fibext' ..., or a saved 'mslt_...' one) whose script the kernel runs
type Tool = string
/** one shape an MSL drawing tool emitted (times in epoch seconds, absolute prices) - see kernel analytics/strategylang.ts MslShape */
type MslShape =
  | { k: 'line'; t1: number; p1: number; t2: number; p2: number; color?: string; width?: number; style?: string; ext?: 'none' | 'right' | 'both' }
  | { k: 'hline'; p: number; color?: string; width?: number; style?: string; text?: string }
  | { k: 'vline'; t: number; color?: string; width?: number; style?: string }
  | { k: 'box' | 'ellipse'; t1: number; p1: number; t2: number; p2: number; color?: string; fill?: number; width?: number; ext?: 'none' | 'right' }
  | { k: 'arrow'; t1: number; p1: number; t2: number; p2: number; color?: string; width?: number }
  | { k: 'text'; t: number; p: number; text: string; color?: string; size?: number }
  | { k: 'poly'; pts: { t: number; p: number }[]; color?: string; fill?: number; width?: number; closed?: boolean }
  | { k: 'circle'; t1: number; p1: number; t2: number; p2: number; scale?: number; color?: string; fill?: number; width?: number }
  | { k: 'spiral'; t1: number; p1: number; t2: number; p2: number; color?: string; width?: number }
interface MslToolInfo { id: string; name: string; anchors: number; native?: boolean; freehand?: boolean; params?: { key: string; label: string; default: number; min: number; max: number }[] }
interface Pt { t: number; p: number }
interface Drawing { id: string; /** in-progress freehand stroke */ free?: boolean; type: string; /** type 'msl': the drawing-tool id */ tool?: string; /** type 'msl': anchors needed */ n?: number; inputs?: Record<string, number | string | boolean>; pts: Pt[]; color: string; width: number; dash: boolean; fill: number; ext: boolean; text?: string }
interface Bar { time: number; open: number; high: number; low: number; close: number }

const NEED: Record<string, number> = { trend: 2, ray: 2, arrow: 2, channel: 3, hline: 1, vline: 1, rect: 2, fib: 2, text: 1 }
const TOOLS: { id: Tool; label: string; title: string }[] = [
  { id: 'cursor', label: 'SEL', title: 'Select / move drawings (Esc)' },
  { id: 'trend', label: 'TL', title: 'Trendline - drag, or click two points' },
  { id: 'ray', label: 'RAY', title: 'Ray - a line that runs on to the right' },
  { id: 'arrow', label: 'ARW', title: 'Arrow' },
  { id: 'channel', label: 'CHN', title: 'Parallel channel - drag or click the first line, then click where the parallel goes' },
  { id: 'hline', label: 'H', title: 'Horizontal line - click once' },
  { id: 'vline', label: 'V', title: 'Vertical line - click once' },
  { id: 'rect', label: 'BOX', title: 'Rectangle / box - drag, or click two corners' },
  { id: 'fib', label: 'FIB', title: 'Fibonacci retracement - drag from the swing start to the swing end' },
  { id: 'text', label: 'T', title: 'Text note - click once' },
]
const SWATCHES = ['#38bdf8', '#10b981', '#f43f5e', '#f59e0b', '#a78bfa', '#e2e8f0', '#fb923c', '#facc15']
const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]
const HIT = 7
const SNAP_PX = 16

interface Props {
  open: boolean
  chartRef: React.MutableRefObject<IChartApi | null>
  seriesRef: React.MutableRefObject<unknown>
  host: HTMLDivElement | null
  bars: Bar[]
  asset: string
  tfSeconds: number
  /** a drawing tool picked in the Drawing Tool Library (or the Copilot): arms it; nonce re-arms the same tool */
  armTool?: { id: string; nonce: number }
}

const TF_NAME: Record<number, string> = { 5: '5s', 15: '15s', 30: '30s', 60: '1m', 120: '2m', 300: '5m', 900: '15m', 1800: '30m', 3600: '1h', 14400: '4h', 86400: '1d' }
const needOf = (d: { type: string; n?: number }) => (d.type === 'msl' ? d.n ?? 2 : NEED[d.type] ?? 2)

const uid = () => Math.random().toString(36).slice(2, 10)
const fmtP = (p: number) => (!Number.isFinite(p) ? '-' : Math.abs(p) >= 1000 ? p.toFixed(2) : Math.abs(p) >= 10 ? p.toFixed(3) : p.toFixed(5))
const hexA = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex); if (!m) return hex
  const n = parseInt(m[1], 16); return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}
const distSeg = (px: number, py: number, ax: number, ay: number, bx: number, by: number, ray = false) => {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0
  t = ray ? Math.max(0, t) : Math.max(0, Math.min(1, t))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}
/** push the end of a segment out to x = reach (a ray) */
const reachX = (a: { x: number; y: number }, b: { x: number; y: number }, reach: number) => {
  const dx = b.x - a.x
  if (dx <= 0) return { x: b.x, y: b.y }
  const k = (reach - a.x) / dx
  return k > 1 ? { x: reach, y: a.y + (b.y - a.y) * k } : { x: b.x, y: b.y }
}

type PxFn = (pt: Pt) => { x: number; y: number } | null
const dashOf = (st?: string) => (st === 'dashed' ? [6, 4] : st === 'dotted' ? [2, 3] : [])
/** a line as two pixel points, extended to the plot edges when ext says so */
const lineEnds = (a: { x: number; y: number }, b: { x: number; y: number }, ext: string | undefined, W: number) => {
  if (ext !== 'right' && ext !== 'both') return [a, b] as const
  const dx = b.x - a.x
  if (Math.abs(dx) < 1e-6) return [a, b] as const
  const at = (x: number) => ({ x, y: a.y + ((b.y - a.y) * (x - a.x)) / dx })
  const right = dx > 0 ? at(W + 400) : at(-400), left = dx > 0 ? at(-400) : at(W + 400)
  return ext === 'both' ? ([left, right] as const) : ([a, right] as const)
}
function paintShapes(g: CanvasRenderingContext2D, shapes: MslShape[], px: PxFn, pl: { w: number; h: number }, base: string, sel: boolean) {
  for (const sh of shapes) {
    const col = ('color' in sh && sh.color) || base
    g.strokeStyle = col; g.fillStyle = col; g.lineWidth = (('width' in sh && sh.width) || 1.5) + (sel ? 0.5 : 0); g.setLineDash('style' in sh ? dashOf(sh.style) : [])
    if (sh.k === 'line') {
      const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (!a || !b) continue
      const [u, v] = lineEnds(a, b, sh.ext, pl.w); g.beginPath(); g.moveTo(u.x, u.y); g.lineTo(v.x, v.y); g.stroke()
    } else if (sh.k === 'hline') {
      const a = px({ t: 0, p: sh.p }); if (!a) continue
      g.beginPath(); g.moveTo(0, a.y); g.lineTo(pl.w, a.y); g.stroke()
      g.setLineDash([]); g.fillStyle = col; g.font = '10px ui-monospace, monospace'; g.fillText(sh.text ? sh.text : fmtP(sh.p), pl.w - 70, a.y - 3)
    } else if (sh.k === 'vline') {
      const a = px({ t: sh.t, p: 0 }) ?? null; if (!a) continue
      g.beginPath(); g.moveTo(a.x, 0); g.lineTo(a.x, pl.h); g.stroke()
    } else if (sh.k === 'box' || sh.k === 'ellipse') {
      const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (!a || !b) continue
      const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y), w = (sh.ext === 'right' ? pl.w + 400 - x0 : Math.abs(b.x - a.x)), h = Math.abs(b.y - a.y)
      g.beginPath()
      if (sh.k === 'box') g.rect(x0, y0, w, h); else g.ellipse(x0 + w / 2, y0 + h / 2, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2)
      if (sh.fill && sh.fill > 0) { g.save(); g.globalAlpha = sh.fill; g.fill(); g.restore() }
      g.stroke()
    } else if (sh.k === 'arrow') {
      const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (!a || !b) continue
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); g.setLineDash([])
      const ang = Math.atan2(b.y - a.y, b.x - a.x), sz = 10 + (sh.width ?? 1.5) * 2
      g.beginPath(); g.moveTo(b.x, b.y); g.lineTo(b.x - sz * Math.cos(ang - 0.4), b.y - sz * Math.sin(ang - 0.4)); g.lineTo(b.x - sz * Math.cos(ang + 0.4), b.y - sz * Math.sin(ang + 0.4)); g.closePath(); g.fill()
    } else if (sh.k === 'text') {
      const a = px({ t: sh.t, p: sh.p }); if (!a) continue
      g.setLineDash([]); g.font = `${sh.size ?? 11}px ui-sans-serif, system-ui, sans-serif`; g.fillText(sh.text, a.x + 3, a.y - 3)
    } else if (sh.k === 'circle' || sh.k === 'spiral') {
      const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (!a || !b) continue
      const r0 = Math.hypot(b.x - a.x, b.y - a.y)
      g.beginPath()
      if (sh.k === 'circle') { g.arc(a.x, a.y, Math.max(1, r0 * (sh.scale ?? 1)), 0, Math.PI * 2); if (sh.fill && sh.fill > 0) { g.save(); g.globalAlpha = sh.fill; g.fill(); g.restore() } }
      else { // golden spiral: radius grows by phi every quarter turn, passing through point 2
        const a0 = Math.atan2(b.y - a.y, b.x - a.x), phi = 1.618034, k = Math.log(phi) / (Math.PI / 2)
        for (let th = -Math.PI * 2; th <= Math.PI * 3; th += 0.05) { const r = r0 * Math.exp(k * th); if (r > 6000) break; const X = a.x + r * Math.cos(a0 + th), Y = a.y + r * Math.sin(a0 + th); if (th <= -Math.PI * 2 + 1e-9) g.moveTo(X, Y); else g.lineTo(X, Y) }
      }
      g.stroke()
    } else if (sh.k === 'poly') {
      const q = sh.pts.map(px); if (q.some((v) => !v) || q.length < 2) continue
      g.beginPath(); g.moveTo(q[0]!.x, q[0]!.y); for (let i = 1; i < q.length; i++) g.lineTo(q[i]!.x, q[i]!.y)
      if (sh.closed) g.closePath()
      if (sh.fill && sh.fill > 0 && sh.closed) { g.save(); g.globalAlpha = sh.fill; g.fill(); g.restore() }
      g.stroke()
    }
  }
  g.setLineDash([])
}
function shapesHit(shapes: MslShape[], px: PxFn, x: number, y: number, pl: { w: number; h: number }): boolean {
  for (const sh of shapes) {
    if (sh.k === 'line') { const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (a && b) { const [u, v] = lineEnds(a, b, sh.ext, pl.w); if (distSeg(x, y, u.x, u.y, v.x, v.y) <= HIT) return true } }
    else if (sh.k === 'arrow') { const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (a && b && distSeg(x, y, a.x, a.y, b.x, b.y) <= HIT) return true }
    else if (sh.k === 'hline') { const a = px({ t: 0, p: sh.p }); if (a && Math.abs(y - a.y) <= HIT) return true }
    else if (sh.k === 'vline') { const a = px({ t: sh.t, p: 0 }); if (a && Math.abs(x - a.x) <= HIT) return true }
    else if (sh.k === 'box' || sh.k === 'ellipse') {
      const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (!a || !b) continue
      const x0 = Math.min(a.x, b.x), x1 = sh.k === 'box' && sh.ext === 'right' ? pl.w + 400 : Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y)
      if (x >= x0 - HIT && x <= x1 + HIT && y >= y0 - HIT && y <= y1 + HIT) return true
    } else if (sh.k === 'circle' || sh.k === 'spiral') {
      const a = px({ t: sh.t1, p: sh.p1 }), b = px({ t: sh.t2, p: sh.p2 }); if (!a || !b) continue
      const r0 = Math.hypot(b.x - a.x, b.y - a.y), d = Math.hypot(x - a.x, y - a.y)
      if (sh.k === 'circle' ? Math.abs(d - r0 * (sh.scale ?? 1)) <= HIT : d <= r0 * 3) return true
    } else if (sh.k === 'text') { const a = px({ t: sh.t, p: sh.p }); if (a && x >= a.x - 4 && x <= a.x + 7 * sh.text.length && Math.abs(y - a.y) <= 10) return true }
    else if (sh.k === 'poly') {
      const q = sh.pts.map(px); if (q.some((v) => !v)) continue
      for (let i = 1; i < q.length; i++) if (distSeg(x, y, q[i - 1]!.x, q[i - 1]!.y, q[i]!.x, q[i]!.y) <= HIT) return true
      if (sh.closed && q.length > 2 && distSeg(x, y, q[q.length - 1]!.x, q[q.length - 1]!.y, q[0]!.x, q[0]!.y) <= HIT) return true
    }
  }
  return false
}

export default function DrawingLayer({ open, chartRef, seriesRef, host, bars, asset, tfSeconds, armTool }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [tool, setTool] = useState<Tool>('cursor')
  const [drawings, setDrawings] = useState<Drawing[]>([])
  const [selId, setSelId] = useState<string | null>(null)
  const [hidden, setHidden] = useState(false)
  const [magnet, setMagnet] = useState(false)
  const [version, setVersion] = useState(0)
  const barsRef = useRef<Bar[]>(bars); barsRef.current = bars
  const spRef = useRef(tfSeconds); spRef.current = tfSeconds
  const dRef = useRef<Drawing[]>(drawings); dRef.current = drawings
  const selRef = useRef<string | null>(selId); selRef.current = selId
  const toolRef = useRef<Tool>(tool); toolRef.current = tool
  const recentRef = useRef<string[]>([])
  const openRef = useRef(open); openRef.current = open
  const hiddenRef = useRef(hidden); hiddenRef.current = hidden
  const magnetRef = useRef(magnet); magnetRef.current = magnet
  const draftRef = useRef<Drawing | null>(null)
  const placedRef = useRef(0)
  const dragRef = useRef<null | { kind: 'draw' | 'move' | 'handle'; id: string; sx: number; sy: number; orig: Pt[]; idx: number; moved: boolean }>(null)
  const undoRef = useRef<Drawing[][]>([])
  const redoRef = useRef<Drawing[][]>([])
  const lastPatchPush = useRef(0)

  // ---- MSL drawing tools: library info + shapes computed by the kernel ----
  const [mslInfo, setMslInfo] = useState<Record<string, MslToolInfo>>({})
  const [replaced, setReplaced] = useState<Record<string, string>>({})
  const infoRef = useRef(mslInfo); infoRef.current = mslInfo
  const replacedRef = useRef(replaced); replacedRef.current = replaced
  const [recent, setRecent] = useState<string[]>([])
  recentRef.current = recent
  const reloadTools = useCallback(() => {
    osGet<{ ok: boolean; tools: (MslToolInfo & { anchors?: number })[]; builtin: (MslToolInfo & { native: boolean })[]; replaced: Record<string, string> }>('/msl_drawing_tools', { summary: 1 }).then((d) => {
      if (!d.ok) return
      const m: Record<string, MslToolInfo> = {}
      for (const b of d.builtin) m[b.id] = { id: b.id, name: b.name, anchors: b.anchors, native: b.native, freehand: (b as { freehand?: boolean }).freehand }
      for (const t of d.tools) if (t.anchors) m[t.id] = { id: t.id, name: t.name, anchors: t.anchors, freehand: (t as { freehand?: boolean }).freehand, params: t.params as MslToolInfo['params'] }
      setMslInfo(m); setReplaced(d.replaced ?? {})
    }).catch(() => { /* kernel offline: native tools still work */ })
  }, [])
  useEffect(() => { reloadTools(); window.addEventListener('msl-drawing-tools-changed', reloadTools); return () => window.removeEventListener('msl-drawing-tools-changed', reloadTools) }, [reloadTools])
  useEffect(() => { try { setRecent(JSON.parse(localStorage.getItem('iqos:drawings:recent') ?? '[]')) } catch { /* none */ } }, [])
  useEffect(() => { if (armTool?.id) { draftRef.current = null; placedRef.current = 0; setTool(armTool.id) } }, [armTool])
  const shapeCache = useRef(new Map<string, MslShape[]>())
  const lastShapes = useRef(new Map<string, MslShape[]>())
  const inflight = useRef(new Set<string>())
  const wanted = useRef(new Map<string, { d: Drawing; k: string }>())
  /** a native drawing whose tool a saved script took over (tool.replaces) is drawn by that script - existing drawings follow edits too */
  const eff = (d: Drawing): Drawing => {
    if (d.type === 'msl') return d
    const rid = replacedRef.current[d.type]
    if (!rid || infoRef.current[rid]?.anchors !== d.pts.length) return d
    return { ...d, type: 'msl', tool: rid, inputs: { ...(d.type === 'text' ? { note: d.text ?? 'note' } : {}), ...(d.ext ? { ext: 1 } : {}) } }
  }
  const keyOf = (d: Drawing) => `${d.tool}|${JSON.stringify(d.pts)}|${JSON.stringify(d.inputs ?? {})}|${asset}|${tfSeconds}|${barsRef.current.length ? barsRef.current[barsRef.current.length - 1].time : 0}`
  const requestShapes = useCallback((d: Drawing, k: string) => {
    if (inflight.current.has(d.id)) { wanted.current.set(d.id, { d, k }); return }
    inflight.current.add(d.id)
    osPost<{ ok: boolean; shapes?: MslShape[] }>('/msl_drawing_eval', { tool: d.tool, anchors: d.pts, inputs: d.inputs, asset, tf: TF_NAME[spRef.current] ?? '1m' })
      .then((r) => { const sh = r.ok && r.shapes ? r.shapes : []; shapeCache.current.set(k, sh); lastShapes.current.set(d.id, sh); if (shapeCache.current.size > 400) shapeCache.current.delete(shapeCache.current.keys().next().value as string) })
      .catch(() => { shapeCache.current.set(k, lastShapes.current.get(d.id) ?? []) })
      .finally(() => {
        inflight.current.delete(d.id)
        const w = wanted.current.get(d.id); wanted.current.delete(d.id)
        if (w && w.k !== k && !shapeCache.current.has(w.k)) requestShapes(w.d, w.k)
        setVersion((v) => v + 1)
      })
  }, [asset])
  const shapesFor = (d: Drawing): MslShape[] => {
    const k = keyOf(d)
    const hit = shapeCache.current.get(k)
    if (hit) return hit
    requestShapes(d, k)
    return lastShapes.current.get(d.id) ?? []
  }

  // ---- undo / redo ----
  const pushUndo = useCallback(() => {
    undoRef.current.push(JSON.parse(JSON.stringify(dRef.current)) as Drawing[])
    if (undoRef.current.length > 100) undoRef.current.shift()
    redoRef.current = []
  }, [])
  const undo = useCallback(() => {
    const prev = undoRef.current.pop(); if (!prev) return
    redoRef.current.push(JSON.parse(JSON.stringify(dRef.current)) as Drawing[])
    setDrawings(prev); setSelId(null); draftRef.current = null; setVersion((v) => v + 1)
  }, [])
  const redo = useCallback(() => {
    const nxt = redoRef.current.pop(); if (!nxt) return
    undoRef.current.push(JSON.parse(JSON.stringify(dRef.current)) as Drawing[])
    setDrawings(nxt); setSelId(null); setVersion((v) => v + 1)
  }, [])

  // ---- persistence (per asset) ----
  // Drawings live in the KERNEL (data/msl_drawings.json: same ones on every browser/device, and the Copilot can see them); this browser keeps a mirror so they show instantly and survive a kernel outage.
  const key = `iqos:drawings:v1:${asset}`
  const loadedKey = useRef('')
  const clean = (raw: unknown): Drawing[] => (Array.isArray(raw) ? (raw as Drawing[]).filter((d) => d && (d.type in NEED || d.type === 'msl') && Array.isArray(d.pts)).map((d) => ({ ...d, ext: d.ext ?? d.type === 'fib' })) : [])
  const [reloadTick, setReloadTick] = useState(0)
  useEffect(() => { const h = () => setReloadTick((n) => n + 1); window.addEventListener('msl-drawings-changed', h); return () => window.removeEventListener('msl-drawings-changed', h) }, [])
  useEffect(() => {
    let alive = true
    loadedKey.current = ''
    let local: Drawing[] = []
    try { local = clean(JSON.parse(localStorage.getItem(key) ?? '[]')) } catch { /* none */ }
    setDrawings(local); setSelId(null); undoRef.current = []; redoRef.current = []
    osGet<{ ok: boolean; drawings: unknown[] }>('/drawings', { asset }).then((d) => {
      if (!alive) return
      const remote = d.ok ? clean(d.drawings) : []
      // first run after this update: the kernel has nothing yet, this browser has drawings -> they move to the kernel
      if (remote.length || !local.length) setDrawings(remote)
      loadedKey.current = key
      if (!remote.length && local.length) void osPost('/drawings_save', { asset, drawings: local }).catch(() => {})
    }).catch(() => { if (alive) loadedKey.current = key })
    return () => { alive = false }
  }, [key, asset, reloadTick])
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(drawings)) } catch { /* storage unavailable - drawings stay in memory */ }
    if (loadedKey.current !== key) return // still loading: never overwrite the kernel copy with an empty list
    const t = setTimeout(() => { void osPost('/drawings_save', { asset, drawings }).catch(() => {}) }, 800)
    return () => clearTimeout(t)
  }, [drawings, key, asset])
  useEffect(() => { try { setMagnet(localStorage.getItem('iqos:drawings:magnet') === '1') } catch { /* default off */ } }, [])
  useEffect(() => { try { localStorage.setItem('iqos:drawings:magnet', magnet ? '1' : '0') } catch { /* ignore */ } }, [magnet])

  // ---- time <-> x, price <-> y ----
  const logicalOf = useCallback((t: number): number => {
    const ts = barsRef.current, n = ts.length, sp = spRef.current || 60
    if (!n) return 0
    if (t <= ts[0].time) return (t - ts[0].time) / sp
    if (t >= ts[n - 1].time) return n - 1 + (t - ts[n - 1].time) / sp
    let lo = 0, hi = n - 1
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m].time <= t) lo = m; else hi = m }
    return lo + (t - ts[lo].time) / Math.max(1, ts[hi].time - ts[lo].time)
  }, [])
  const timeOf = useCallback((l: number): number => {
    const ts = barsRef.current, n = ts.length, sp = spRef.current || 60
    if (!n) return 0
    if (l <= 0) return ts[0].time + l * sp
    if (l >= n - 1) return ts[n - 1].time + (l - (n - 1)) * sp
    const i = Math.floor(l)
    return ts[i].time + (l - i) * (ts[i + 1].time - ts[i].time)
  }, [])
  const toPx = useCallback((pt: Pt): { x: number; y: number } | null => {
    const chart = chartRef.current, s = seriesRef.current as { priceToCoordinate: (p: number) => number | null } | null
    if (!chart || !s) return null
    const x = chart.timeScale().logicalToCoordinate(logicalOf(pt.t) as Logical), y = s.priceToCoordinate(pt.p)
    if (x === null || y === null) return null
    return { x, y }
  }, [chartRef, seriesRef, logicalOf])
  const fromPx = useCallback((x: number, y: number, snap = false): Pt | null => {
    const chart = chartRef.current, s = seriesRef.current as { coordinateToPrice: (y: number) => number | null; priceToCoordinate: (p: number) => number | null } | null
    if (!chart || !s) return null
    const l = chart.timeScale().coordinateToLogical(x), p = s.coordinateToPrice(y)
    if (l === null || p === null) return null
    let pt: Pt = { t: timeOf(l as number), p }
    if (snap && magnetRef.current) {
      const bar = barsRef.current[Math.round(l as number)]
      if (bar) {
        let best: number | null = null, bd = SNAP_PX + 1
        for (const v of [bar.open, bar.high, bar.low, bar.close]) { const py = s.priceToCoordinate(v); if (py !== null && Math.abs(py - y) < bd) { bd = Math.abs(py - y); best = v } }
        if (best !== null) pt = { t: bar.time, p: best }
      }
    }
    return pt
  }, [chartRef, seriesRef, timeOf])

  // plot area (excludes the price scale on the right and the time axis at the bottom)
  const plot = useCallback(() => {
    const chart = chartRef.current
    const w = host?.clientWidth ?? 0, h = host?.clientHeight ?? 0
    let pw = 64, th = 28
    try { pw = chart?.priceScale('right').width() ?? 64; th = chart?.timeScale().height() ?? 28 } catch { /* defaults */ }
    return { w: Math.max(0, w - pw), h: Math.max(0, h - th) }
  }, [chartRef, host])

  /** pixel geometry of a parallel channel: the base line and the parallel one through the third point */
  const chanPx = useCallback((d: Drawing) => {
    if (d.pts.length < 3) return null
    const [A, B, C] = d.pts
    const dt = B.t - A.t
    const onBase = A.p + (dt === 0 ? 0 : ((B.p - A.p) * (C.t - A.t)) / dt)
    const off = C.p - onBase
    const a = toPx(A), b = toPx(B), a2 = toPx({ t: A.t, p: A.p + off }), b2 = toPx({ t: B.t, p: B.p + off })
    return a && b && a2 && b2 ? { a, b, a2, b2 } : null
  }, [toPx])

  // ---- hit testing ----
  const hitTest = useCallback((x: number, y: number): { id: string; handle: number } | null => {
    const list = dRef.current
    const sel = list.find((d) => d.id === selRef.current)
    if (sel) {
      for (let i = 0; i < sel.pts.length; i++) { const q = toPx(sel.pts[i]); if (q && Math.hypot(q.x - x, q.y - y) <= HIT + 2) return { id: sel.id, handle: i } }
    }
    const pl = plot()
    for (let k = list.length - 1; k >= 0; k--) {
      const d = eff(list[k]), q = d.pts.map(toPx)
      if (q.some((v) => !v)) continue
      const a = q[0]!, b = q[1]
      let hit = false
      if (d.type === 'msl') hit = shapesHit(shapesFor(d), toPx, x, y, pl)
      else if (d.type === 'trend' || d.type === 'arrow') { if (b) { const e = d.ext && d.type === 'trend' ? reachX(a, b, pl.w + 200) : b; hit = distSeg(x, y, a.x, a.y, e.x, e.y) <= HIT } }
      else if (d.type === 'ray') hit = !!b && distSeg(x, y, a.x, a.y, b.x, b.y, true) <= HIT
      else if (d.type === 'channel') {
        const c = chanPx(d)
        if (c) { const e1 = d.ext ? reachX(c.a, c.b, pl.w + 200) : c.b, e2 = d.ext ? reachX(c.a2, c.b2, pl.w + 200) : c.b2; hit = distSeg(x, y, c.a.x, c.a.y, e1.x, e1.y) <= HIT || distSeg(x, y, c.a2.x, c.a2.y, e2.x, e2.y) <= HIT }
      } else if (d.type === 'hline') hit = Math.abs(y - a.y) <= HIT
      else if (d.type === 'vline') hit = Math.abs(x - a.x) <= HIT
      else if (d.type === 'rect' && b) { const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y); hit = x >= x0 - HIT && x <= x1 + HIT && y >= y0 - HIT && y <= y1 + HIT }
      else if (d.type === 'fib' && b) {
        const x0 = Math.min(a.x, b.x), x1 = d.ext ? pl.w : Math.max(a.x, b.x)
        if (x >= x0 - HIT && x <= x1 + HIT) hit = FIB_LEVELS.some((lv) => Math.abs(y - (a.y + (b.y - a.y) * lv)) <= HIT)
      } else if (d.type === 'text') hit = Math.abs(x - a.x) <= 60 && Math.abs(y - a.y) <= 12
      if (hit) return { id: d.id, handle: -1 }
    }
    return null
  }, [toPx, plot, chanPx, asset, tfSeconds])

  // ---- drawing ----
  const paint = useCallback(() => {
    const cv = canvasRef.current
    if (!cv || !host) return
    const dpr = window.devicePixelRatio || 1
    const W = host.clientWidth, H = host.clientHeight
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr) }
    cv.style.width = `${W}px`; cv.style.height = `${H}px`
    const g = cv.getContext('2d'); if (!g) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, W, H)
    if (hiddenRef.current) return
    const pl = plot()
    g.save(); g.beginPath(); g.rect(0, 0, pl.w, pl.h); g.clip()
    g.font = '10px ui-monospace, monospace'
    const draft = draftRef.current
    const all = draft ? [...dRef.current, draft] : dRef.current
    for (const d0 of all) {
      const d = eff(d0)
      const q = d.pts.map(toPx)
      if (q.some((v) => !v)) continue
      const a = q[0]!, b = q[1]
      const sel = d.id === selRef.current
      g.strokeStyle = d.color; g.fillStyle = d.color; g.lineWidth = d.width + (sel ? 0.5 : 0)
      g.setLineDash(d.dash ? [6, 4] : [])
      if (d.type === 'msl') {
        paintShapes(g, shapesFor(d), toPx, pl, d.color, sel)
      } else if (d.type === 'trend' || d.type === 'ray' || d.type === 'arrow') {
        if (!b) continue
        const e = d.type === 'ray' ? reachX(a, b, pl.w + 200) : d.type === 'trend' && d.ext ? reachX(a, b, pl.w + 200) : b
        g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(e.x, e.y); g.stroke()
        if (d.type === 'arrow') { g.setLineDash([]); const ang = Math.atan2(b.y - a.y, b.x - a.x), s = 10 + d.width * 2; g.beginPath(); g.moveTo(b.x, b.y); g.lineTo(b.x - s * Math.cos(ang - 0.4), b.y - s * Math.sin(ang - 0.4)); g.lineTo(b.x - s * Math.cos(ang + 0.4), b.y - s * Math.sin(ang + 0.4)); g.closePath(); g.fill() }
      } else if (d.type === 'channel') {
        if (d.pts.length < 3) { if (b) { g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke() } }
        const c = chanPx(d)
        if (c) {
          const e1 = d.ext ? reachX(c.a, c.b, pl.w + 200) : c.b, e2 = d.ext ? reachX(c.a2, c.b2, pl.w + 200) : c.b2
          if (d.fill > 0) { g.fillStyle = hexA(d.color, d.fill); g.beginPath(); g.moveTo(c.a.x, c.a.y); g.lineTo(e1.x, e1.y); g.lineTo(e2.x, e2.y); g.lineTo(c.a2.x, c.a2.y); g.closePath(); g.fill() }
          g.beginPath(); g.moveTo(c.a.x, c.a.y); g.lineTo(e1.x, e1.y); g.stroke()
          g.beginPath(); g.moveTo(c.a2.x, c.a2.y); g.lineTo(e2.x, e2.y); g.stroke()
          g.setLineDash([3, 4]); g.strokeStyle = hexA(d.color, 0.55)
          g.beginPath(); g.moveTo((c.a.x + c.a2.x) / 2, (c.a.y + c.a2.y) / 2); g.lineTo((e1.x + e2.x) / 2, (e1.y + e2.y) / 2); g.stroke()
        }
      } else if (d.type === 'hline') {
        g.beginPath(); g.moveTo(0, a.y); g.lineTo(pl.w, a.y); g.stroke()
        g.setLineDash([]); const label = fmtP(d.pts[0].p), tw = g.measureText(label).width + 8
        g.fillStyle = hexA(d.color, 0.9); g.fillRect(pl.w - tw - 2, a.y - 8, tw, 16); g.fillStyle = '#0b111c'; g.fillText(label, pl.w - tw + 2, a.y + 3)
      } else if (d.type === 'vline') {
        g.beginPath(); g.moveTo(a.x, 0); g.lineTo(a.x, pl.h); g.stroke()
      } else if (d.type === 'rect') {
        if (!b) continue
        const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y), w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y)
        if (d.fill > 0) { g.fillStyle = hexA(d.color, d.fill); g.fillRect(x0, y0, w, h) }
        g.strokeRect(x0, y0, w, h)
      } else if (d.type === 'fib') {
        if (!b) continue
        const x0 = Math.min(a.x, b.x), x1 = d.ext ? Math.max(pl.w, Math.max(a.x, b.x)) : Math.max(a.x, b.x)
        const lx = Math.max(x0, 0) + 4 // labels stay readable when the swing start has scrolled off the left edge
        g.setLineDash([])
        FIB_LEVELS.forEach((lv, i) => {
          const y = a.y + (b.y - a.y) * lv, price = d.pts[0].p + (d.pts[1].p - d.pts[0].p) * lv
          if (d.fill > 0 && i < FIB_LEVELS.length - 1) { const yn = a.y + (b.y - a.y) * FIB_LEVELS[i + 1]; g.fillStyle = hexA(d.color, d.fill * (i % 2 ? 0.5 : 1)); g.fillRect(x0, Math.min(y, yn), x1 - x0, Math.abs(yn - y)) }
          g.strokeStyle = d.color; g.setLineDash(lv === 0 || lv === 1 ? [] : [4, 3]); g.beginPath(); g.moveTo(x0, y); g.lineTo(x1, y); g.stroke()
          g.setLineDash([]); g.fillStyle = d.color; g.fillText(`${lv} (${fmtP(price)})`, lx, y - 3)
        })
        g.setLineDash([3, 3]); g.strokeStyle = hexA(d.color, 0.6); g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke()
      } else if (d.type === 'text') {
        g.setLineDash([]); g.font = `${10 + d.width * 2}px ui-sans-serif, system-ui, sans-serif`; g.fillStyle = d.color; g.fillText(d.text || 'text', a.x, a.y)
      }
      if (sel) {
        g.setLineDash([]); g.lineWidth = 1.5
        for (const p of q) { g.fillStyle = '#0b111c'; g.strokeStyle = d.color; g.beginPath(); g.arc(p!.x, p!.y, 4.5, 0, Math.PI * 2); g.fill(); g.stroke() }
      }
    }
    g.restore()
  }, [host, plot, toPx, chanPx, asset, tfSeconds])

  // repaint whenever the chart moves: a light rAF loop that only redraws when the view signature changes (covers scroll, zoom, price rescale, resize, new bars)
  useEffect(() => {
    let raf = 0, last = ''
    const loop = () => {
      const chart = chartRef.current, s = seriesRef.current as { priceToCoordinate: (p: number) => number | null } | null
      if (chart && s && host) {
        let sig = `${host.clientWidth}x${host.clientHeight}|${version}|${dRef.current.length}|${selRef.current}|${hiddenRef.current}|${draftRef.current ? 'd' + placedRef.current : ''}`
        try { sig += `|${chart.timeScale().logicalToCoordinate(0 as Logical)}|${chart.timeScale().logicalToCoordinate(100 as Logical)}|${s.priceToCoordinate(1)}|${s.priceToCoordinate(1.01)}|${s.priceToCoordinate(1000)}` } catch { /* chart rebuilding */ }
        if (sig !== last) { last = sig; paint() }
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [chartRef, seriesRef, host, paint, version])

  // ---- mouse handling: capture on the chart host, only when drawing or on a drawing ----
  useEffect(() => {
    if (!host) return
    let intercept = false
    const rel = (e: PointerEvent | MouseEvent) => { const r = host.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top } }
    const inPlot = (x: number, y: number) => { const pl = plot(); return x >= 0 && y >= 0 && x <= pl.w && y <= pl.h }
    const finish = (d: Drawing) => { pushUndo(); setDrawings((prev) => [...prev, d]); setSelId(d.id); draftRef.current = null; placedRef.current = 0; setTool('cursor'); setVersion((v) => v + 1) }
    const follow = (draft: Drawing, pt: Pt) => { for (let i = placedRef.current; i < draft.pts.length; i++) draft.pts[i] = pt; setVersion((v) => v + 1) }
    const down = (e: PointerEvent) => {
      intercept = false
      if (!openRef.current || e.button !== 0) return
      const { x, y } = rel(e)
      if (!inPlot(x, y)) return
      const tl = toolRef.current
      if (tl !== 'cursor') {
        const pt = fromPx(x, y, true); if (!pt) return
        intercept = true
        const draft = draftRef.current
        if (draft) { // a later click of a click-click draw
          draft.pts[placedRef.current] = pt; placedRef.current++
          if (placedRef.current >= needOf(draft)) finish({ ...draft, pts: draft.pts.map((p) => ({ ...p })) }); else follow(draft, pt)
          return
        }
        // an MSL tool (or a native one a saved script took over with tool.replaces) is drawn by the kernel from its script
        const mslId = replacedRef.current[tl] ?? (tl in NEED ? undefined : tl)
        const info = mslId ? infoRef.current[mslId] : undefined
        if (mslId && !info) return
        const n = info ? info.anchors : NEED[tl]
        const base: Drawing = { id: uid(), type: info ? 'msl' : tl, ...(info ? { tool: mslId, n: info.anchors, inputs: {} } : {}), pts: Array.from({ length: n }, () => pt), color: SWATCHES[0], width: tl === 'text' ? 2 : 1.5, dash: false, fill: tl === 'rect' ? 0.12 : tl === 'fib' ? 0.06 : tl === 'channel' ? 0.08 : 0, ext: tl === 'fib' }
        if (info) { try { const r = [tl, ...recentRef.current.filter((x) => x !== tl)].slice(0, 4); localStorage.setItem('iqos:drawings:recent', JSON.stringify(r)); setRecent(r) } catch { /* ignore */ } }
        if (tl === 'fib') base.color = '#f59e0b'
        if (tl === 'text') { base.text = 'note'; finish(base); return }
        if (n === 1) { finish(base); return }
        if (info?.freehand) { base.pts = [pt]; base.free = true; base.width = 2 }
        draftRef.current = base; placedRef.current = 1
        dragRef.current = { kind: 'draw', id: base.id, sx: x, sy: y, orig: [], idx: 1, moved: false }
        return
      }
      const h = hitTest(x, y)
      if (h) {
        intercept = true
        setSelId(h.id)
        const d = dRef.current.find((q) => q.id === h.id)!
        dragRef.current = { kind: h.handle >= 0 ? 'handle' : 'move', id: h.id, sx: x, sy: y, orig: d.pts.map((p) => ({ ...p })), idx: h.handle, moved: false }
      } else if (selRef.current) setSelId(null)
    }
    const stopIf = (e: Event) => { if (intercept) { e.stopPropagation(); e.preventDefault() } }
    const move = (e: PointerEvent) => {
      const { x, y } = rel(e)
      const dr = dragRef.current
      if (!dr) {
        if (openRef.current) host.style.cursor = toolRef.current !== 'cursor' ? 'crosshair' : hitTest(x, y) ? 'move' : ''
        else host.style.cursor = ''
        const draft = draftRef.current
        if (draft && !draft.free && toolRef.current !== 'cursor') { const pt = fromPx(x, y, true); if (pt) follow(draft, pt) }
        return
      }
      if (!dr.moved && Math.hypot(x - dr.sx, y - dr.sy) > 3) { dr.moved = true; if (dr.kind !== 'draw') pushUndo() }
      if (dr.kind === 'draw') {
        const draft = draftRef.current
        if (draft?.free) { // freehand: sample the pointer (every ~3 px, at most 400 points)
          const last = toPx(draft.pts[draft.pts.length - 1]), pt = fromPx(x, y, false)
          if (pt && last && draft.pts.length < 400 && Math.hypot(last.x - x, last.y - y) >= 3) { draft.pts.push(pt); setVersion((v) => v + 1) }
          return
        }
        const pt = fromPx(x, y, true)
        if (pt && draft) follow(draft, pt)
        return
      }
      if (!dr.moved) return
      const dx = x - dr.sx, dy = y - dr.sy
      setDrawings((prev) => prev.map((d) => {
        if (d.id !== dr.id) return d
        const pts = d.pts.map((p, i) => {
          if (dr.kind === 'handle' && i !== dr.idx) return p
          const o = toPx(dr.orig[i]); if (!o) return p
          return fromPx(o.x + dx, o.y + dy, dr.kind === 'handle') ?? p
        })
        return { ...d, pts }
      }))
    }
    const up = () => {
      const dr = dragRef.current
      if (!dr) return
      if (dr.kind === 'draw') {
        const draft = draftRef.current
        if (draft?.free) { dragRef.current = null; intercept = false; if (draft.pts.length >= 2) finish({ ...draft, free: false, pts: draft.pts.map((p) => ({ ...p })) }); else { draftRef.current = null; placedRef.current = 0; setVersion((v) => v + 1) } return }
        if (draft && dr.moved) { // drag-to-draw: the second point is where the drag ended
          placedRef.current = 2
          if (needOf(draft) <= 2) finish({ ...draft, pts: draft.pts.map((p) => ({ ...p })) }); else follow(draft, draft.pts[1])
        }
        // a plain click keeps the draft alive; the NEXT click places the next point
      }
      dragRef.current = null
      intercept = false
    }
    host.addEventListener('pointerdown', down, true)
    host.addEventListener('mousedown', stopIf, true)
    host.addEventListener('touchstart', stopIf, { capture: true, passive: false })
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      host.removeEventListener('pointerdown', down, true)
      host.removeEventListener('mousedown', stopIf, true)
      host.removeEventListener('touchstart', stopIf, true)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      host.style.cursor = ''
    }
  }, [host, plot, fromPx, toPx, hitTest, pushUndo])

  // ---- keyboard ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      if (!openRef.current) return
      if (e.key === 'Escape') { draftRef.current = null; placedRef.current = 0; dragRef.current = null; setTool('cursor'); setSelId(null); setVersion((v) => v + 1) }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo() }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo() }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && selRef.current) { const id = selRef.current; pushUndo(); setDrawings((p) => p.filter((d) => d.id !== id)); setSelId(null) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo, pushUndo])

  useEffect(() => { if (!open) { draftRef.current = null; placedRef.current = 0; setTool('cursor') } }, [open])

  const sel = drawings.find((d) => d.id === selId) ?? null
  const patch = (p: Partial<Drawing>) => {
    if (Date.now() - lastPatchPush.current > 700) { pushUndo(); lastPatchPush.current = Date.now() }
    setDrawings((prev) => prev.map((d) => (d.id === selId ? { ...d, ...p } : d)))
  }
  const top = host?.offsetTop ?? 0, left = host?.offsetLeft ?? 0
  const btn = 'h-6 w-8 rounded border text-[8px] font-bold leading-none'

  return (
    <>
      <canvas ref={canvasRef} className="pointer-events-none absolute z-[4]" style={{ position: 'absolute', top, left, zIndex: 4, pointerEvents: 'none' }} />
      {open && (
        <div className="absolute z-20 flex flex-col gap-0.5 rounded border border-[#1c2739] bg-[#0b111c]/95 p-0.5 font-mono" style={{ top: top + 6, left: left + 6 }}>
          {TOOLS.map((t) => (
            <button key={t.id} title={t.title} onClick={() => { draftRef.current = null; placedRef.current = 0; setTool(t.id) }}
              className={`${btn} ${tool === t.id ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300' : 'border-transparent text-[#9fb0cc] hover:border-cyan-500/40'}`}>{t.label}</button>
          ))}
          <div className="my-0.5 h-px bg-[#1c2739]" />
          {recent.filter((id) => mslInfo[id]).map((id) => (
            <button key={id} title={`${mslInfo[id].name} (MSL tool) - click to place`} onClick={() => { draftRef.current = null; placedRef.current = 0; setTool(id) }}
              className={`${btn} overflow-hidden ${tool === id ? 'border-violet-500/60 bg-violet-500/15 text-violet-300' : 'border-transparent text-violet-300/80 hover:border-violet-500/40'}`}>{mslInfo[id].name.replace(/[^A-Za-z0-9 ]/g, '').split(' ').map((w) => w[0]).join('').slice(0, 3).toUpperCase() || 'MSL'}</button>
          ))}
          <button title="Drawing Tool Library - every built-in and custom MSL drawing tool (fib extension, pitchfork, regression, long/short position ...)" onClick={() => window.dispatchEvent(new Event('msl-open-drawing-library'))} className={`${btn} border-violet-500/40 text-violet-300 hover:bg-violet-500/10`}>LIB</button>
          <div className="my-0.5 h-px bg-[#1c2739]" />
          <button title="Magnet: snap new points and handles to a candle's open / high / low / close when close to one" onClick={() => setMagnet((v) => !v)} className={`${btn} ${magnet ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300' : 'border-transparent text-[#9fb0cc] hover:border-cyan-500/40'}`}>MAG</button>
          <button title="Undo (Ctrl+Z)" onClick={undo} className={`${btn} border-transparent text-[#9fb0cc] hover:border-cyan-500/40`}>UND</button>
          <button title="Redo (Ctrl+Shift+Z / Ctrl+Y)" onClick={redo} className={`${btn} border-transparent text-[#9fb0cc] hover:border-cyan-500/40`}>RED</button>
          <button title={hidden ? 'Show drawings' : 'Hide drawings'} onClick={() => setHidden((v) => !v)} className={`${btn} ${hidden ? 'border-amber-500/60 text-amber-300' : 'border-transparent text-[#9fb0cc] hover:border-cyan-500/40'}`}>{hidden ? 'SHOW' : 'HIDE'}</button>
          <button title="Delete every drawing on this asset (undo brings them back)" onClick={() => { if (drawings.length && window.confirm(`Delete all ${drawings.length} drawings on ${asset}?`)) { pushUndo(); setDrawings([]); setSelId(null) } }} className={`${btn} border-transparent text-rose-300 hover:border-rose-500/40`}>CLR</button>
        </div>
      )}
      {open && sel && (
        <div className="absolute z-20 w-44 space-y-1.5 rounded border border-[#1c2739] bg-[#0b111c]/95 p-2 font-mono text-[9px] text-[#9fb0cc]" style={{ top: top + 6, left: left + 52 }}>
          <div className="flex items-center justify-between text-cyan-300"><span>{sel.type === 'msl' ? (mslInfo[sel.tool ?? '']?.name ?? sel.tool) : TOOLS.find((t) => t.id === sel.type)?.title.split(' - ')[0]}</span>
            <button onClick={() => { pushUndo(); setDrawings((p) => p.filter((d) => d.id !== sel.id)); setSelId(null) }} className="rounded border border-rose-500/40 px-1 text-rose-300 hover:bg-rose-500/10" title="Delete (Del)">delete</button></div>
          {sel.type === 'msl' && (mslInfo[sel.tool ?? '']?.params ?? []).map((pr) => (
            <label key={pr.key} className="flex items-center justify-between gap-1" title={pr.label}>{pr.label.slice(0, 14)}
              <input type="number" min={pr.min} max={pr.max} step="any" value={Number(sel.inputs?.[pr.key] ?? pr.default)} onChange={(e) => patch({ inputs: { ...(sel.inputs ?? {}), [pr.key]: Number(e.target.value) } })} className="w-16 rounded border border-[#1c2739] bg-[#0d1420] px-1 py-0.5 text-[#d6e2f5]" /></label>
          ))}
          {sel.type === 'msl' && <div className="text-[8px] leading-3 text-[#4b5a72]">drawn by an MSL script - edit it in the Drawing Studio. Drag the dots to move the anchors.</div>}
          {sel.type !== 'msl' && <div className="flex flex-wrap items-center gap-1">
            {SWATCHES.map((c) => <button key={c} onClick={() => patch({ color: c })} title={c} className={`h-4 w-4 rounded-sm border ${sel.color === c ? 'border-white' : 'border-[#1c2739]'}`} style={{ background: c }} />)}
            <input type="color" value={/^#[0-9a-f]{6}$/i.test(sel.color) ? sel.color : '#38bdf8'} onChange={(e) => patch({ color: e.target.value })} className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0" title="Any colour" />
          </div>}
          {sel.type !== 'msl' && <label className="flex items-center justify-between">{sel.type === 'text' ? 'size' : 'width'}
            <input type="range" min={1} max={5} step={0.5} value={sel.width} onChange={(e) => patch({ width: Number(e.target.value) })} className="w-20" /></label>}
          {sel.type !== 'text' && sel.type !== 'arrow' && sel.type !== 'msl' && (
            <label className="flex items-center justify-between">dashed<input type="checkbox" checked={sel.dash} onChange={(e) => patch({ dash: e.target.checked })} /></label>
          )}
          {(sel.type === 'trend' || sel.type === 'channel' || sel.type === 'fib') && (
            <label className="flex items-center justify-between" title="Keep the lines going to the right edge so they still follow price after the chart has moved past them">extend right<input type="checkbox" checked={sel.ext} onChange={(e) => patch({ ext: e.target.checked })} /></label>
          )}
          {(sel.type === 'rect' || sel.type === 'fib' || sel.type === 'channel') && (
            <label className="flex items-center justify-between">fill
              <input type="range" min={0} max={0.5} step={0.02} value={sel.fill} onChange={(e) => patch({ fill: Number(e.target.value) })} className="w-20" /></label>
          )}
          {sel.type === 'text' && (
            <input type="text" value={sel.text ?? ''} onChange={(e) => patch({ text: e.target.value.slice(0, 80) })} className="w-full rounded border border-[#1c2739] bg-[#0d1420] px-1 py-0.5 text-[#d6e2f5]" placeholder="note..." />
          )}
          <button onClick={() => { pushUndo(); const c = { ...sel, id: uid(), pts: sel.pts.map((p) => ({ t: p.t + spRef.current * 3, p: p.p })) }; setDrawings((p) => [...p, c]); setSelId(c.id) }} className="w-full rounded border border-[#1c2739] py-0.5 hover:border-cyan-500/40">duplicate</button>
        </div>
      )}
      {open && tool !== 'cursor' && (
        <div className="pointer-events-none absolute z-20 rounded border border-cyan-500/40 bg-[#0b111c]/90 px-1.5 py-0.5 font-mono text-[9px] text-cyan-300" style={{ top: top + 6, left: left + (sel ? 232 : 52) }}>
          {TOOLS.find((t) => t.id === tool)?.title ?? `${mslInfo[replaced[tool] ?? tool]?.name ?? tool} (MSL tool) - click ${mslInfo[replaced[tool] ?? tool]?.anchors ?? 2} point(s)`} · Esc cancels
        </div>
      )}
    </>
  )
}
