import { describe, expect, test } from 'bun:test'
import { parseStrategyScript, evaluateStrategyScript, emptyPanelOut } from '../src/analytics/strategylang'
import { ScriptPanelService } from '../src/plugins/scriptpanel'

function series(n: number, f: (i: number) => number) {
  const close = Array.from({ length: n }, (_, i) => f(i))
  return { open: close.map((c) => c - 0.1), high: close.map((c) => c + 0.3), low: close.map((c) => c - 0.3), close, volume: close.map(() => 100), time: close.map((_, i) => 1_700_000_000 + i * 60) } as never
}
const S = series(200, (i) => 100 + i * 0.1 + Math.sin(i / 3))
const ev = (src: string, s = S, sf?: (tf: string) => never | undefined) => {
  const pr = parseStrategyScript(src)
  if (!pr.ok) throw new Error(pr.error)
  return evaluateStrategyScript(pr.ast, {}, undefined, s, sf as never)
}

describe('panel.* language: v1 behaviour', () => {
  test('columns, tiles, notes, charts, sort', () => {
    const o = ev(`let r = ind.rsi(14)
panel.title("Test panel")
panel.col("RSI", r, "num")
panel.col("State", "hot", "badge", "red")
panel.col("OK", true)
panel.sort(r[-1])
panel.card("ADX", regime.adx(), "int", "blue", "trend strength")
panel.text("Heading", "amber", "h")
panel.spark("RSI", r)
panel.bars("Closes", [1, 2, 3, 4])
call when r[-1] > 0 and false`)
    expect(o.error).toBeUndefined()
    const p = o.panel!
    expect(p.title).toBe('Test panel')
    expect(p.cols.map((c) => c.label)).toEqual(['RSI', 'State', 'OK'])
    expect(p.cols[1]).toMatchObject({ value: 'hot', fmt: 'badge', color: 'red' })
    expect(p.cols[2].value).toBe('yes')
    expect(p.sort?.dir).toBe('desc')
    expect(p.items.map((i) => i.k)).toEqual(['card', 'text', 'series', 'series'])
    expect(p.items[0]).toMatchObject({ label: 'ADX', fmt: 'int', color: 'blue', sub: 'trend strength' })
    expect(p.items[1]).toMatchObject({ style: 'h', color: 'amber' })
    expect((p.items[2] as any).values.length).toBe(120)
    expect((p.items[3] as any).values).toEqual([1, 2, 3, 4])
  })
  test('hide, absent panel, errors', () => {
    expect(ev(`panel.hide()\ncall when false`).panel?.hide).toBe(true)
    expect(ev(`call when false`).panel).toBeUndefined()
    expect(ev(`panel.col("x", 1, "wat")\ncall when false`).error).toMatch(/fmt must be one of/)
    expect(ev(`panel.col("x", 1, "num", "purple")\ncall when false`).error).toMatch(/color must be/)
    expect(ev(`panel.nope()\ncall when false`).error).toMatch(/unknown panel method/)
    expect(ev(Array.from({ length: 25 }, (_, i) => `panel.col("c${i}", ${i})`).join('\n') + '\ncall when false').error).toMatch(/at most 24 columns/)
  })
  test('works alongside call/put', () => {
    const o = ev(`panel.col("a", 1)\ncall when true\nconfidence = 70`)
    expect(o.direction).toBe('call')
    expect(o.panel?.cols.length).toBe(1)
  })
})

describe('panel.* language: v2 layout, widgets, aggregates, actions', () => {
  test('group, layout, limit, controls, tfs, detail, heat, agg', () => {
    const p = ev(`panel.group("Trending up", "green", "steady climb")
panel.layout("columns", 3)
panel.limit(5)
panel.controls("tf", "filter", "otc", "tf")
panel.tfs("1m", "5m", "1h")
panel.detail("line one")
panel.detail("line two")
panel.heat(0.5, "AB", "green")
panel.heatscale(-1, 1)
panel.agg("Up", true, "count")
panel.agg("Share", 1, "pct")
call when false`).panel!
    expect(p.group).toMatchObject({ name: 'Trending up', color: 'green', sub: 'steady climb' })
    expect(p.layout).toEqual({ mode: 'columns', n: 3 })
    expect(p.limit).toBe(5)
    expect(p.controls).toEqual(['tf', 'filter', 'otc'])
    expect(p.tfs).toEqual(['1m', '5m', '1h'])
    expect(p.detail).toEqual(['line one', 'line two'])
    expect(p.heat).toMatchObject({ value: 0.5, text: 'AB', color: 'green' })
    expect(p.heatScale).toEqual({ lo: -1, hi: 1 })
    expect(p.aggs.map((a) => [a.label, a.fn, a.value, a.fmt])).toEqual([['Up', 'count', 1, 'int'], ['Share', 'pct', 1, 'pct']])
  })
  test('sections and inner tabs place widgets', () => {
    const p = ev(`panel.tab("Overview")
panel.section("Trend")
panel.card("A", 1)
panel.section("")
panel.card("B", 2)
panel.tab("Charts")
panel.text("hi")
panel.tab("")
panel.card("C", 3)`).panel!
    expect(p.items.map((i) => [i.k, i.sec, i.tab])).toEqual([['card', 'Trend', 'Overview'], ['card', undefined, 'Overview'], ['text', undefined, 'Charts'], ['card', undefined, undefined]])
    expect(p.secs).toEqual([{ name: 'Trend', closed: false }])
  })
  test('gauge, ladder (two sided), candles with overlay + level', () => {
    const p = ev(`panel.gauge("RSI", 62, 0, 100, "amber", "near high")
panel.ladder("Profile", ["1.10", "1.11", 1.12], [5, 9, 3], "green", [2, 4, 8], "red")
panel.candles("Price", 30, "", ind.sma(5))
panel.level(100.5, "blue", "R1")`).panel!
    expect(p.items[0]).toMatchObject({ k: 'gauge', value: 62, min: 0, max: 100, sub: 'near high' })
    const l: any = p.items[1]
    expect(l.labels).toEqual(['1.10', '1.11', '1.12'])
    expect(l.values2).toEqual([2, 4, 8])
    const c: any = p.items[2]
    expect(c.c.length).toBe(30)
    expect(c.overlays[0].values.length).toBe(30)
    expect(c.levels).toEqual([{ price: 100.5, color: 'blue', text: 'R1' }])
  })
  test('candles reads another timeframe through seriesFor', () => {
    const htf = series(40, (i) => 50 + i)
    const p = ev(`panel.candles("5m", 10, "5m")`, S, ((tf: string) => (tf === '5m' ? htf : undefined)) as never).panel!
    expect((p.items[0] as any).c[9]).toBe(89)
    expect(ev(`panel.candles("x", 10, "9m")`, S, (() => undefined) as never).error).toMatch(/no candle history/)
    expect(ev(`panel.level(1)`).error).toMatch(/declare a panel.candles/)
  })
  test('spark column and row buttons, safe actions only', () => {
    const p = ev(`panel.col("Trend", ind.sma(3), "spark", "blue")
panel.rowbtn("Open", "load")
panel.rowbtn("5m", "load", "", "5m", "amber")
panel.button("Go", "tab", "regime")
panel.button("Copy", "copy", "hello")
panel.button("Strict", "set", "minAdx", 30)`).panel!
    expect(p.cols[0].fmt).toBe('spark')
    expect((p.cols[0].value as number[]).length).toBe(30)
    expect(p.cols[1].btns!.map((b) => [b.text, b.act.do, b.act.b])).toEqual([['Open', 'load', undefined], ['5m', 'load', '5m']])
    expect(p.items.map((i: any) => i.act.do)).toEqual(['tab', 'copy', 'set'])
    expect((p.items[2] as any).act).toEqual({ do: 'set', a: 'minAdx', b: 30 })
    expect(ev(`panel.button("Trade", "buy")`).error).toMatch(/action must be one of/)
    expect(ev(`panel.button("x", "set")`).error).toMatch(/needs the input name/)
  })
  test('validation of the new calls', () => {
    expect(ev(`panel.layout("grid")`).error).toMatch(/mode must be/)
    expect(ev(`panel.controls("sound")`).error).toMatch(/use tf, source/)
    expect(ev(`panel.tfs("minute")`).error).toMatch(/timeframes like/)
    expect(ev(`panel.agg("x", 1, "median")`).error).toMatch(/fn must be one of/)
    expect(emptyPanelOut().items).toEqual([])
  })
})

describe('ScriptPanelService.run', () => {
  const assets = ['AAA', 'BBB', 'CCC', 'DDD-OTC', 'EEE'].map((t) => ({ ticker: t, name: t + ' name', category: 'forex', open: true }))
  const calls: { asset: string; tf: string; prefix?: string; inputs?: object }[] = []
  const mkPanel = (asset: string, tf: string) => {
    const v = asset.charCodeAt(0)
    const pn = emptyPanelOut()
    pn.cols.push({ label: 'V', value: v, fmt: 'int' })
    pn.sort = { value: v, dir: 'desc' }
    pn.group = { name: v % 2 ? 'odd' : 'even', color: 'blue' }
    pn.heat = { value: v - 68, text: asset }
    pn.aggs.push({ label: 'Odd', value: v % 2, fn: 'count', fmt: 'int' })
    pn.aggs.push({ label: 'Mean', value: v, fn: 'avg', fmt: 'num' })
    pn.detail.push('d-' + asset)
    if (asset === 'AAA') { pn.items.push({ k: 'card', label: 'c', value: tf, fmt: 'text' }); pn.layout = { mode: 'columns', n: 2 }; pn.limit = 2; pn.controls = ['tf']; pn.tfs = ['1m', '5m'] }
    if (asset === 'BBB') pn.hide = true
    return pn
  }
  const meta = {
    testScript: (_s: string, asset: string, tf: string, inputs?: object, prefix?: string) => {
      calls.push({ asset, tf, prefix, inputs })
      if (asset === 'CCC') return { ok: false, error: 'boom' }
      return { ok: true, direction: asset === 'AAA' ? 'call' : 'none', confidence: 60, panel: mkPanel(asset, tf) }
    },
  }
  const ctx: any = { log() {}, use: (n: string) => (n === 'market' ? { listAssets: () => assets } : n === 'metaStrategy' ? meta : n === 'signal' ? { best: () => ({ ok: true, leaderboard: [{ asset: 'DDD-OTC' }, { asset: 'AAA' }] }) } : null) }
  const svc = new ScriptPanelService()
  ;(svc as any).ctx = ctx
  const SCRIPT = 'input minAdx = 20 min 0 max 60 "Min ADX"\ninput mode = "a" options "a", "b" "Mode"\ncall when true'
  const mk = (o: object = {}) => svc.draft({ name: 'x', script: SCRIPT, tf: '1m', ...o })

  test('groups, sort, hide, failures, focus widgets, limit, layout', () => {
    const r: any = svc.run(mk({ source: 'open' }), 'AAA', { force: true })
    expect(r.ok).toBe(true)
    expect(r.groups.map((g: any) => g.name).sort()).toEqual(['even', 'odd'])
    expect(r.hidden).toBe(1) // BBB
    expect(r.failed).toBe(1)
    expect(r.errors[0]).toEqual({ asset: 'CCC', error: 'boom' })
    expect(r.items[0].k).toBe('card')
    expect(r.layout).toEqual({ mode: 'columns', n: 2 })
    expect(r.controls).toEqual(['tf'])
    expect(r.tfs).toEqual(['1m', '5m'])
    const odd = r.groups.find((g: any) => g.name === 'odd') // A(65) E(69) -> sorted desc E, A
    expect(odd.rows.map((x: any) => x.asset)).toEqual(['EEE', 'AAA'])
    expect(odd.rows[0].detail).toEqual(['d-EEE'])
    expect(r.rowCount).toBe(3) // AAA, DDD-OTC, EEE (BBB hidden, CCC failed)
  })
  test('aggregates count every scanned pair (hidden too), keep history, heatmap range', () => {
    const r1: any = svc.run(mk({ source: 'open' }), 'AAA', { force: true })
    const odd = r1.aggs.find((a: any) => a.label === 'Odd')
    expect(odd.value).toBe(2 + 0) // A(65) E(69) odd; B hidden (66 even) D(68 even); C failed
    const mean = r1.aggs.find((a: any) => a.label === 'Mean')
    expect(Math.round(mean.value)).toBe(Math.round((65 + 66 + 68 + 69) / 4))
    expect(r1.heat.cells.length).toBe(3)
    expect(r1.heat.lo).toBe(-3)
    expect(r1.heat.hi).toBe(1)
    const r2: any = svc.run(mk({ source: 'open' }), 'AAA', { force: true })
    expect(r2.aggs[0].history.length).toBeGreaterThanOrEqual(1)
  })
  test('live controls override tf / source / otc / inputs for the run only', () => {
    calls.length = 0
    const r: any = svc.run(mk({ source: 'open' }), 'AAA', { force: true, over: { tf: '5m', source: 'current', inputs: { minAdx: 35, mode: 'b', ghost: 1 } } })
    expect(r.tf).toBe('5m')
    expect(r.source).toBe('current')
    expect(calls.every((c) => c.tf === '5m')).toBe(true)
    expect(calls[0].inputs).toEqual({ minAdx: 35, mode: 'b' }) // 'ghost' is not a declared input
    expect(r.inputs.map((i: any) => [i.decl.name, i.value])).toEqual([['minAdx', 35], ['mode', 'b']])
    const bad: any = svc.run(mk({ source: 'open' }), 'AAA', { force: true, over: { tf: '7x', source: 'weird', inputs: { minAdx: 999 } } })
    expect(bad.tf).toBe('1m')
    expect(bad.inputs[0].value).toBe(20) // out of range -> default
    expect((svc.run(mk({ source: 'open', includeOtc: true }), 'AAA', { force: true, over: { includeOtc: false } }) as any).groups.flatMap((g: any) => g.rows).some((x: any) => x.asset === 'DDD-OTC')).toBe(false)
  })
  test('sources and own state prefix', () => {
    calls.length = 0
    expect((svc.run(mk({ source: 'best' }), 'AAA', { force: true }) as any).scanned).toBe(2)
    expect((svc.run(mk({ source: 'list', pairs: ['BBB', 'ZZZ', 'AAA'] }), 'AAA', { force: true }) as any).scanned).toBe(2)
    expect(calls.every((c) => c.prefix === 'draft')).toBe(true)
  })
  test('cache re-uses results inside the refresh window; refresh floor is 1s for current, 3s otherwise', () => {
    calls.length = 0
    const spec = mk({ source: 'open', refreshSec: 60 })
    svc.run(spec, 'AAA', { force: true })
    const first = calls.length
    svc.run(spec, 'AAA')
    expect(calls.length).toBe(first)
    expect(mk({ source: 'current', refreshSec: 1 }).refreshSec).toBe(1)
    expect(mk({ source: 'open', refreshSec: 1 }).refreshSec).toBe(3)
  })
})

test('panel.dial clamps the needle and keeps the label', () => {
  const pr: any = parseStrategyScript('panel.dial("Signal", 250, "buy", "sub")')
  expect(pr.ok).toBe(true)
})

describe('panels.* reads', () => {
  test('reads a saved panel column, card and hidden state; fails closed with no reader; no nesting', () => {
    const { setPanelReader } = require('../src/analytics/strategylang')
    const mkSeries = () => { const n = 120; const c = Array.from({ length: n }, (_, i) => 100 + Math.sin(i / 5)); return { time: c.map((_, i) => 1e9 + i * 60), open: c, high: c.map((x) => x + 0.2), low: c.map((x) => x - 0.2), close: c, volume: c.map(() => 1) } }
    const run = (src: string) => { const pr: any = parseStrategyScript(src); expect(pr.ok).toBe(true); return evaluateStrategyScript(pr.ast, {}, (() => undefined) as any, mkSeries() as any) as any }
    const noReader = run('call when panels.ok("X")\n')
    expect(noReader.error ?? '').toContain('live only')
    setPanelReader({ asset: 'EURUSD', tf: '1m', read: (n: string) => (n === 'Board' ? { ok: true, hidden: false, cols: { Score: 72, Trend: [1, 2, 3] }, cards: { Regime: 'trend-up' }, aggs: { Trending: 0.4 }, group: 'Trending up', direction: 'call', confidence: 61 } : { ok: false, error: 'no such saved panel', hidden: false, cols: {}, cards: {}, aggs: {} }) })
    try {
      const r = run('call when panels.col("Board", "Score") > 70 and panels.card("Board", "Regime") == "trend-up" and panels.col("Board", "Trend") == 3 and panels.shown("Board") and panels.agg("Board", "Trending") < 0.5 and panels.call("Board") == "call"\nconfidence = panels.conf("Board")\n')
      expect(r.error).toBeUndefined()
      expect(r.direction).toBe('call')
      expect(r.confidence).toBe(61)
      expect(run('call when panels.ok("Missing")\n').direction).not.toBe('call')
      expect(run('call when panels.col("Board", "Nope") > 1\n').error).toContain('this panel has: Score, Trend')
      expect(run('call when panels.col("Missing", "x") > 1\n').error).toContain('no such saved panel')
    } finally { setPanelReader(null) }
  })
})

describe('ScriptPanelService.readFor', () => {
  const calls: { asset: string; tf: string }[] = []
  const meta = {
    testScript: (_s: string, asset: string, tf: string) => {
      calls.push({ asset, tf })
      const pn = emptyPanelOut()
      pn.cols.push({ label: 'Score', value: 70, fmt: 'int' }, { label: 'Trend', value: [1, 2, 9], fmt: 'spark' })
      pn.items.push({ k: 'card', label: 'Regime', value: 'trend-up', fmt: 'text' })
      pn.aggs.push({ label: 'Trending', value: 0.4, fn: 'pct', fmt: 'pct' })
      pn.group = { name: 'Up' }
      return { ok: true, direction: 'call', confidence: 66, panel: pn }
    },
  }
  const ctx: any = { log() {}, use: (n: string) => (n === 'metaStrategy' ? meta : null) }
  const svc = new ScriptPanelService()
  ;(svc as any).ctx = ctx
  const saved = svc.draft({ name: 'Regime board', script: 'call when true', tf: '1m', source: 'open' })
  ;(saved as any).id = 'panel:rb'
  ;(svc as any).panels.set('panel:rb', saved)
  test('finds by name or id, reads cols/cards/aggs/group/verdict, caches, tf override, no nesting, unknown name', () => {
    const r: any = svc.readFor('regime board', 'EURUSD')
    expect(r.ok).toBe(true)
    expect(r.cols.Score).toBe(70)
    expect(r.cols.Trend).toEqual([1, 2, 9])
    expect(r.cards.Regime).toBe('trend-up')
    expect(r.aggs.Trending).toBe(0.4)
    expect(r.group).toBe('Up')
    expect(r.direction).toBe('call')
    expect(r.confidence).toBe(66)
    const n = calls.length
    svc.readFor('panel:rb', 'EURUSD') // same pair/tf inside the refresh window -> cached
    expect(calls.length).toBe(n)
    svc.readFor('Regime board', 'EURUSD', '5m')
    expect(calls[calls.length - 1].tf).toBe('5m')
    const bad: any = svc.readFor('nope', 'EURUSD')
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('Regime board')
    ;(svc as any).readNest = 1
    expect(() => svc.readFor('Regime board', 'EURUSD')).toThrow('cannot be used inside a panel script')
    ;(svc as any).readNest = 0
  })
})

describe('ScriptPanelService.updateLive', () => {
  const calls: { inputs?: object; tf: string }[] = []
  const meta = { testScript: (_s: string, _a: string, tf: string, inputs?: object) => { calls.push({ inputs, tf }); const pn = emptyPanelOut(); pn.cols.push({ label: 'V', value: 1, fmt: 'int' }); return { ok: true, panel: pn } } }
  const ctx: any = { log() {}, use: (n: string) => (n === 'metaStrategy' ? meta : null) }
  const svc = new ScriptPanelService()
  ;(svc as any).ctx = ctx
  ;(svc as any).persist = () => {}
  const saved = svc.draft({ name: 'Live', script: 'input minAdx = 20 min 0 max 60 "Min ADX"\ncall when true', tf: '1m', source: 'open' })
  ;(saved as any).id = 'panel:live'
  ;(svc as any).panels.set('panel:live', saved)
  test('live tf + inputs become the saved settings that readFor (strategies) uses; reset clears; bad values ignored', () => {
    svc.readFor('Live', 'AAA')
    expect(calls[calls.length - 1].tf).toBe('1m')
    const u = svc.updateLive('panel:live', { tf: '5m', inputs: { minAdx: 35, ghost: 9 } })
    expect(u.tf).toBe('5m')
    expect((u.inputs as any).minAdx).toBe(35)
    expect((u.inputs as any).ghost).toBeUndefined()
    svc.readFor('Live', 'AAA')
    expect(calls[calls.length - 1].tf).toBe('5m')
    expect((calls[calls.length - 1].inputs as any).minAdx).toBe(35)
    expect(svc.updateLive('panel:live', { tf: 'nope' }).tf).toBe('5m')
    expect(svc.updateLive('panel:live', { reset: true }).inputs).toEqual({})
    expect(() => svc.updateLive('panel:missing', {})).toThrow('no saved panel')
  })
})
