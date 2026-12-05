// MSL source for every built-in indicator of the Indicator Library, so Indicator Studio can show it, fork it and edit it.
//
// Three tiers (tests/builtinmsl.test.ts checks every entry against the TypeScript engine on the same bars):
//   native  - one MSL `ind.*` call does the maths (ind.rsi, ind.macd, ind.bb ...): real, editable source
//   formula - the maths written out in MSL (series methods, var recurrences)
//   bridge  - the maths lives in a TypeScript engine; the source calls it with ind.builtin("id", params) and is real for everything else (lines, colours, levels, scale).
//             Replace the ind.builtin() call with your own formulas to take it over.
import type { IndicatorDef, IndicatorOutput } from '../types'
import { bridgeField } from './strategylang'

export type BuiltinTier = 'native' | 'formula' | 'bridge'
export interface BuiltinSource { id: string; name: string; category: string; pane: 'overlay' | 'sub'; params: IndicatorDef['params']; tier: BuiltinTier; /** the bridge cannot carry markers / fill-between: those are dropped */ partial: boolean; source: string }

interface Spec { tier: 'native' | 'formula'; lines: string[]; hist?: string; pre?: string; /** a whole script (marker indicators) instead of per-line expressions */ script?: string[] }

/** per registry id: the MSL expression of each output line (same order as the engine's lines). `.last()` is added to a series expression; a leading `=` means the expression is already a number and is used as written */
const SPECS: Record<string, Spec> = {
  fractals: { tier: 'formula', lines: [], script: ['let k = 1 + wing', 'let isH = 1', 'let isL = 1', 'for j = 1 to wing', '  if px.high[-k] < px.high[-k - j] or px.high[-k] < px.high[-k + j]', '    isH = 0', '  end', '  if px.low[-k] > px.low[-k - j] or px.low[-k] > px.low[-k + j]', '    isL = 0', '  end', 'end', '# a fractal is confirmed `wing` bars after it forms: the arrow is drawn on the pivot bar itself (barsAgo = wing)', 'plot.marker(isH == 1, "down", "", "#f43f5e", wing)', 'plot.marker(isL == 1, "up", "", "#10b981", wing)'] },
  sma: { tier: 'native', lines: ['ind.sma(period)'] }, ema: { tier: 'native', lines: ['ind.ema(period)'] }, wma: { tier: 'native', lines: ['ind.wma(period)'] },
  hma: { tier: 'native', lines: ['ind.hma(period)'] }, dema: { tier: 'native', lines: ['ind.dema(period)'] }, vwma: { tier: 'native', lines: ['ind.vwma(period)'] },
  kama: { tier: 'native', lines: ['ind.kama(period)'] }, t3: { tier: 'native', lines: ['ind.t3(period, vf)'] },
  'ema-9': { tier: 'native', lines: ['ind.ema(9)'] }, 'ema-21': { tier: 'native', lines: ['ind.ema(21)'] }, 'ema-50': { tier: 'native', lines: ['ind.ema(50)'] },
  'ema-100': { tier: 'native', lines: ['ind.ema(100)'] }, 'ema-200': { tier: 'native', lines: ['ind.ema(200)'] },
  'sma-50': { tier: 'native', lines: ['ind.sma(50)'] }, 'sma-100': { tier: 'native', lines: ['ind.sma(100)'] }, 'sma-200': { tier: 'native', lines: ['ind.sma(200)'] },
  'ma-ribbon': { tier: 'native', lines: ['ind.ema(10)', 'ind.ema(20)', 'ind.ema(30)', 'ind.ema(40)', 'ind.ema(50)', 'ind.ema(60)'] },
  rsi: { tier: 'native', lines: ['ind.rsi(period)'] }, 'rsi-2': { tier: 'native', lines: ['ind.rsi(2)'] },
  atr: { tier: 'native', lines: ['ind.atr(period)'] }, roc: { tier: 'native', lines: ['ind.roc(period)'] }, momentum: { tier: 'native', lines: ['ind.momentum(period)'] },
  zscore: { tier: 'native', lines: ['ind.zscore(period)'] }, obv: { tier: 'native', lines: ['ind.obv()'] }, 'force-index': { tier: 'native', lines: ['ind.forceindex(period)'] },
  psar: { tier: 'native', lines: ['ind.psar(step, max)'] },
  macd: { tier: 'native', lines: ['ind.macd(fast, slow, signal).macd', 'ind.macd(fast, slow, signal).signal'], hist: 'ind.macd(fast, slow, signal).hist' },
  bollinger: { tier: 'native', lines: ['ind.bb(period, mult).upper', 'ind.bb(period, mult).mid', 'ind.bb(period, mult).lower'] },
  'bb-percent-b': { tier: 'native', lines: ['ind.bb(period, mult).percentB'] }, 'bb-width': { tier: 'native', lines: ['ind.bb(period, mult).width'] },
  stochastic: { tier: 'native', lines: ['ind.stoch(k, d, smooth).k', 'ind.stoch(k, d, smooth).d'] },
  stochrsi: { tier: 'native', lines: ['ind.stochrsi(rsi, stoch, k, d).k', 'ind.stochrsi(rsi, stoch, k, d).d'] },
  adx: { tier: 'native', lines: ['ind.adx(period).adx', 'ind.adx(period).plusDI', 'ind.adx(period).minusDI'] },
  'di-plus': { tier: 'native', lines: ['ind.adx(period).plusDI'] }, 'di-minus': { tier: 'native', lines: ['ind.adx(period).minusDI'] },
  // ---- formula tier: the maths written out
  donchian: { tier: 'formula', lines: ['=px.high.max(period)', '=(px.high.max(period) + px.low.min(period)) / 2', '=px.low.min(period)'] },
  keltner: { tier: 'formula', lines: ['=ind.ema(period).last() + mult * ind.atr(period).last()', 'ind.ema(period)', '=ind.ema(period).last() - mult * ind.atr(period).last()'] },
  envelope: { tier: 'formula', lines: ['=ind.sma(period).last() * (1 + pct / 100)', 'ind.sma(period)', '=ind.sma(period).last() * (1 - pct / 100)'] },
  'williams-r': { tier: 'formula', lines: ['=-100 * (px.high.max(period) - px.close[-1]) / (px.high.max(period) - px.low.min(period))'] },
  trange: { tier: 'formula', lines: ['px.tr'] },
  natr: { tier: 'formula', lines: ['=100 * ind.atr(period).last() / px.close[-1]'] },
  apo: { tier: 'formula', lines: ['=ind.ema(fast).last() - ind.ema(slow).last()'] },
  stddev: { tier: 'formula', lines: ['=px.close.stddev(period)'] },
  midpoint: { tier: 'formula', lines: ['=(px.close.max(period) + px.close.min(period)) / 2'] },
  'rel-volume': { tier: 'formula', lines: ['=px.volume[-1] / px.volume.mean(period)'] },
  qstick: { tier: 'formula', lines: ['=px.chg.mean(period)'] },
}

const kebab = (s: string): string => s.replace(/[^A-Za-z0-9_]/g, '_')
const ascii = (s: string): string => s.replace(/&/g, 'and').replace(/[^\x20-\x7e]/g, '-').replace(/"/g, "'")
const q = (s: string): string => '"' + ascii(s) + '"'
const num = (n: number): string => (Number.isInteger(n) ? String(n) : String(+n.toFixed(6)))

function header(def: IndicatorDef | Omit<IndicatorDef, 'compute'>): string[] {
  const out = [`plot.title(${q(def.name)})`, `plot.pane(${q(def.pane)})`, `plot.category(${q(def.category)})`, `plot.desc(${q(def.description.replace(/\s+/g, ' ').slice(0, 150))})`]
  for (const p of def.params) out.push(`input ${kebab(p.key)} = ${num(p.default)} min ${num(p.min)} max ${num(p.max)} ${q(p.label)}`)
  return out
}

function tail(sample: IndicatorOutput, lineIdx: (i: number) => string, histExpr: string | undefined): string[] {
  const out: string[] = []
  sample.lines.forEach((ln, i) => {
    const extra = [q(ln.color), ln.style || ln.width ? q(ln.style ?? 'solid') : '', ln.width ? String(ln.width) : ''].filter((x, k) => x !== '' || k === 0).join(', ')
    out.push(`plot.line(${q(ln.key)}, ${lineIdx(i)}, ${extra})`)
  })
  if (sample.hist && histExpr) out.push(`plot.hist(${histExpr}, ${sample.hist.color === 'updown' ? '"updown"' : q(sample.hist.color)})`)
  for (const lv of sample.levels ?? []) out.push(`plot.level(${num(lv)})`)
  if (sample.bands) out.push(`plot.band(${num(sample.bands[0])}, ${num(sample.bands[1])})`)
  if (sample.fillBetween) {
    const a = sample.lines[sample.fillBetween[0]]?.key, b = sample.lines[sample.fillBetween[1]]?.key
    if (a && b) out.push(`plot.fill(${q(a)}, ${q(b)})`)
  }
  return out
}

const expr = (e: string): string => (e.startsWith('=') ? e.slice(1) : `${e}.last()`)

/** `sample` = the engine's output on any bars with default params (names, colours, levels, scale come from it) */
export function builtinMslSource(def: IndicatorDef | Omit<IndicatorDef, 'compute'>, sample: IndicatorOutput): BuiltinSource {
  const base = { id: def.id, name: def.name, category: def.category, pane: def.pane, params: def.params }
  const spec = SPECS[def.id]
  const head = header(def)
  if (spec?.script) {
    return { ...base, tier: spec.tier, partial: false, source: [`# ${ascii(def.name)} - the formula is written out in MSL. Edit freely, then Save as custom (or replace the built-in).`, ...head, ...spec.script, ''].join('\n') }
  }
  if (spec && spec.lines.length === sample.lines.length) {
    const body = tail(sample, (i) => expr(spec.lines[i]), spec.hist ? expr(spec.hist) : undefined)
    return { ...base, tier: spec.tier, partial: false, source: [`# ${ascii(def.name)} - ${spec.tier === 'native' ? 'built from the native ind.* call(s) below' : 'the formula is written out in MSL'}. Edit freely, then Save as custom (or replace the built-in).`, ...head, ...body, ''].join('\n') }
  }
  // bridge: the maths stays in the TypeScript engine, everything else is script
  const call = `ind.builtin(${[q(def.id), ...def.params.map((p) => kebab(p.key))].join(', ')})`
  const body = tail(sample, (i) => `r.${bridgeField(sample.lines[i].key)}.last()`, sample.hist ? 'r.hist.last()' : undefined)
  const partial = !!(sample.markers && sample.markers.length)
  const lost = partial ? '\n# NOTE: the engine also draws arrow markers; the bridge cannot carry them (write your own plot.marker conditions).' : ''
  const noteLine = sample.note ? `\n# engine note: ${ascii(sample.note.replace(/\s+/g, ' ').slice(0, 160))}` : ''
  return { ...base, tier: 'bridge', partial, source: [`# ${ascii(def.name)} - engine-backed: the maths runs in TypeScript, reached with ind.builtin(). Replace that call with your own formulas to take it over.${lost}${noteLine}`, ...head, `let r = ${call}`, ...body, ''].join('\n') }
}
