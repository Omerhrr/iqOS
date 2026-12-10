// Fuzz Lab -> a HIGH-LEVEL, CONFIGURABLE MSL script for an indicator / combination setup.
// The flat export (exportMsl in fuzzlab.ts) hardcodes every period and level inside the `call when` line. This one writes the script the way a person would:
// every period / level / MA type / window is an `input` (with a sensible min-max so the Fuzz Lab or the Optimizer can re-sweep it), every indicator is one named `let`,
// every part has its own call / put trigger, follower parts are "fired within N bars", fade/follow is an input, expiry is an input. The caller adds the time filter
// (fuzzlab-tune.buildTunedScript) and checks the script against the native search (same trades, same wins).
import type { Component, SetupDef } from './fuzzlab'
import { MA_FUZZ_TYPES } from './fuzzlab'
import { chartMsl, type ChartKind } from './fuzzlab-chart'
import { labMslCore, fmtN } from './fuzzlab-lab'

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const TAGS = ['a', 'b', 'c', 'd']

/** [min, max] an `input` is declared with, around the value the search found */
function rangeFor(key: string, v: number): [number, number] {
  const fixed: Record<string, [number, number]> = { os: [5, 45], level: [10, 50], z: [0.5, 3.5], zone: [10, 90], step: [0.005, 0.2], max: [0.05, 0.6], mult: [0.5, 5] }
  if (fixed[key]) { const [lo, hi] = fixed[key]; return [Math.min(lo, v), Math.max(hi, v)] }
  if (Number.isInteger(v)) return [Math.max(1, Math.round(v * 0.4)), Math.max(v + 3, Math.round(v * 2.5))]
  return [Math.round(v * 0.4 * 1000) / 1000, Math.round(v * 2.5 * 1000) / 1000]
}

interface PartOut { inputs: string[]; lets: string[]; call: string; put: string; configs?: string[] }

/** the component's CALL / PUT event on the bar `off` bars before the latest closed bar. `off` is 0 (the trigger) or the loop variable name (a follower looking back). */
export function part(comp: Component, tag: string, off: 0 | string): PartOut {
  const p = comp.params
  const name = (k: string) => `${tag}${cap(k)}`
  const inputs: string[] = []
  const num = (k: string, label: string) => {
    const v = Number(p[k]); const [lo, hi] = rangeFor(k, v)
    inputs.push(`input ${name(k)} = ${v} min ${lo} max ${hi} "${label}"`)
    return name(k)
  }
  const maType = () => { inputs.push(`input ${name('type')} = "${p.type}" options ${[...MA_FUZZ_TYPES, 'vwap'].map((t) => `"${t}"`).join(', ')} "Moving-average type"`); return name('type') }
  // index of the bar `n` bars back from the signal bar (n = 1 is the last closed bar) shifted by the look-back offset
  const ix = (n: number) => (off === 0 ? `-${n}` : `-(${n} + ${off})`)
  const S = (v: string, n: number) => `${v}[${ix(n)}]`
  const C = (n: number) => `ohlc(${ix(n)}).c`
  const lets: string[] = []
  let call = 'false', put = 'false'
  switch (comp.family) {
    case 'macross': {
      const t = maType(), f = num('fast', 'Fast length'), s = num('slow', 'Slow length')
      lets.push(`let ${tag}_F = ind.ma(${t}, ${f})`, `let ${tag}_S = ind.ma(${t}, ${s})`)
      call = `${S(`${tag}_F`, 1)} > ${S(`${tag}_S`, 1)} and ${S(`${tag}_F`, 2)} <= ${S(`${tag}_S`, 2)}`
      put = `${S(`${tag}_F`, 1)} < ${S(`${tag}_S`, 1)} and ${S(`${tag}_F`, 2)} >= ${S(`${tag}_S`, 2)}`
      break
    }
    case 'pricema': {
      const t = maType(), l = num('len', 'MA length')
      lets.push(`let ${tag}_M = ind.ma(${t}, ${l})`)
      call = `${C(1)} > ${S(`${tag}_M`, 1)} and ${C(2)} <= ${S(`${tag}_M`, 2)}`
      put = `${C(1)} < ${S(`${tag}_M`, 1)} and ${C(2)} >= ${S(`${tag}_M`, 2)}`
      break
    }
    case 'rsi': {
      const per = num('period', 'RSI length'), os = num('os', 'Oversold level (overbought = 100 - this)')
      lets.push(`let ${tag}_R = ind.rsi(${per})`)
      const ob = `(100 - ${os})`, r0 = S(`${tag}_R`, 1), r1 = S(`${tag}_R`, 2)
      if (p.how === 'reentry') { call = `${r0} > ${os} and ${r1} <= ${os}`; put = `${r0} < ${ob} and ${r1} >= ${ob}` }
      else if (p.how === 'touch') { call = `${r0} < ${os} and ${r1} >= ${os}`; put = `${r0} > ${ob} and ${r1} <= ${ob}` }
      else { call = `${r0} > 50 and ${r1} <= 50`; put = `${r0} < 50 and ${r1} >= 50` }
      break
    }
    case 'stoch': {
      const k = num('k', '%K length'), os = num('os', 'Oversold level (overbought = 100 - this)')
      lets.push(`let ${tag}_St = ind.stoch(${k}, 3, 3)`, `let ${tag}_K = ${tag}_St.k`, `let ${tag}_D = ${tag}_St.d`)
      call = `${S(`${tag}_K`, 1)} > ${S(`${tag}_D`, 1)} and ${S(`${tag}_K`, 2)} <= ${S(`${tag}_D`, 2)} and ${S(`${tag}_K`, 1)} < ${os} + 20`
      put = `${S(`${tag}_K`, 1)} < ${S(`${tag}_D`, 1)} and ${S(`${tag}_K`, 2)} >= ${S(`${tag}_D`, 2)} and ${S(`${tag}_K`, 1)} > (100 - ${os}) - 20`
      break
    }
    case 'bb': {
      const per = num('period', 'Bollinger length'), m = num('mult', 'Deviation')
      lets.push(`let ${tag}_B = ind.bb(${per}, ${m})`, `let ${tag}_Up = ${tag}_B.upper`, `let ${tag}_Lo = ${tag}_B.lower`)
      if (p.how === 'reentry') { call = `${C(1)} > ${S(`${tag}_Lo`, 1)} and ${C(2)} <= ${S(`${tag}_Lo`, 2)}`; put = `${C(1)} < ${S(`${tag}_Up`, 1)} and ${C(2)} >= ${S(`${tag}_Up`, 2)}` }
      else { call = `${C(1)} > ${S(`${tag}_Up`, 1)} and ${C(2)} <= ${S(`${tag}_Up`, 2)}`; put = `${C(1)} < ${S(`${tag}_Lo`, 1)} and ${C(2)} >= ${S(`${tag}_Lo`, 2)}` }
      break
    }
    case 'macd': {
      const f = num('fast', 'Fast EMA'), s = num('slow', 'Slow EMA'), g = num('signal', 'Signal EMA')
      lets.push(`let ${tag}_Md = ind.macd(${f}, ${s}, ${g})`, `let ${tag}_L = ${tag}_Md.macd`, `let ${tag}_G = ${tag}_Md.signal`)
      call = `${S(`${tag}_L`, 1)} > ${S(`${tag}_G`, 1)} and ${S(`${tag}_L`, 2)} <= ${S(`${tag}_G`, 2)}`
      put = `${S(`${tag}_L`, 1)} < ${S(`${tag}_G`, 1)} and ${S(`${tag}_L`, 2)} >= ${S(`${tag}_G`, 2)}`
      break
    }
    case 'roc': {
      const per = num('period', 'ROC length')
      lets.push(`let ${tag}_Ro = ind.roc(${per})`)
      call = `${S(`${tag}_Ro`, 1)} > 0 and ${S(`${tag}_Ro`, 2)} <= 0`
      put = `${S(`${tag}_Ro`, 1)} < 0 and ${S(`${tag}_Ro`, 2)} >= 0`
      break
    }
    case 'zscore': {
      const per = num('period', 'Z-score length'), z = num('z', 'Z threshold')
      lets.push(`let ${tag}_Z = ind.zscore(${per})`)
      call = `${S(`${tag}_Z`, 1)} > -${z} and ${S(`${tag}_Z`, 2)} <= -${z}`
      put = `${S(`${tag}_Z`, 1)} < ${z} and ${S(`${tag}_Z`, 2)} >= ${z}`
      break
    }
    case 'adx': {
      const per = num('period', 'ADX length'), lv = num('level', 'Minimum ADX strength')
      lets.push(`let ${tag}_Ax = ind.adx(${per})`, `let ${tag}_Pl = ${tag}_Ax.plusDI`, `let ${tag}_Mi = ${tag}_Ax.minusDI`, `let ${tag}_Ad = ${tag}_Ax.adx`)
      call = `${S(`${tag}_Pl`, 1)} > ${S(`${tag}_Mi`, 1)} and ${S(`${tag}_Pl`, 2)} <= ${S(`${tag}_Mi`, 2)} and ${S(`${tag}_Ad`, 1)} > ${lv}`
      put = `${S(`${tag}_Pl`, 1)} < ${S(`${tag}_Mi`, 1)} and ${S(`${tag}_Pl`, 2)} >= ${S(`${tag}_Mi`, 2)} and ${S(`${tag}_Ad`, 1)} > ${lv}`
      break
    }
    case 'supertrend': {
      const per = num('period', 'ATR length'), m = num('mult', 'ATR multiplier')
      lets.push(`let ${tag}_Sp = ind.supertrend(${m}, ${per})`, `let ${tag}_Dr = ${tag}_Sp.dir`) // MSL takes (multiplier, length)
      call = `${S(`${tag}_Dr`, 1)} > 0 and ${S(`${tag}_Dr`, 2)} <= 0`
      put = `${S(`${tag}_Dr`, 1)} < 0 and ${S(`${tag}_Dr`, 2)} >= 0`
      break
    }
    case 'psar': {
      const st = num('step', 'SAR step'), mx = num('max', 'SAR maximum')
      lets.push(`let ${tag}_Sr = ind.psar(${st}, ${mx})`)
      call = `${C(1)} > ${S(`${tag}_Sr`, 1)} and ${C(2)} <= ${S(`${tag}_Sr`, 2)}`
      put = `${C(1)} < ${S(`${tag}_Sr`, 1)} and ${C(2)} >= ${S(`${tag}_Sr`, 2)}`
      break
    }
    case 'stochrsi': {
      const rl = num('rsiLen', 'RSI length'), sl = num('stochLen', 'Stochastic length'), os = num('os', 'Oversold level (overbought = 100 - this)')
      lets.push(`let ${tag}_Sx = ind.stochrsi(${rl}, ${sl}, 3, 3)`, `let ${tag}_K = ${tag}_Sx.k`, `let ${tag}_D = ${tag}_Sx.d`)
      call = `${S(`${tag}_K`, 1)} > ${S(`${tag}_D`, 1)} and ${S(`${tag}_K`, 2)} <= ${S(`${tag}_D`, 2)} and ${S(`${tag}_K`, 1)} < ${os} + 20`
      put = `${S(`${tag}_K`, 1)} < ${S(`${tag}_D`, 1)} and ${S(`${tag}_K`, 2)} >= ${S(`${tag}_D`, 2)} and ${S(`${tag}_K`, 1)} > (100 - ${os}) - 20`
      break
    }
    case 'smi': {
      const len = num('len', 'SMI length'), zn = num('zone', 'Zone (+-)')
      lets.push(`let ${tag}_Sm = ind.smi(${len}, 3, 3, 3)`, `let ${tag}_Si = ${tag}_Sm.smi`, `let ${tag}_Sg = ${tag}_Sm.signal`)
      call = `${S(`${tag}_Si`, 1)} > ${S(`${tag}_Sg`, 1)} and ${S(`${tag}_Si`, 2)} <= ${S(`${tag}_Sg`, 2)} and ${S(`${tag}_Si`, 1)} < -${zn}`
      put = `${S(`${tag}_Si`, 1)} < ${S(`${tag}_Sg`, 1)} and ${S(`${tag}_Si`, 2)} >= ${S(`${tag}_Sg`, 2)} and ${S(`${tag}_Si`, 1)} > ${zn}`
      break
    }
    case 'chart': {
      if (off !== 0) break // a chart-type signal is only ever the trigger
      const fmt = (x: number) => (Number.isInteger(x) ? x : Number(x.toPrecision(6)))
      const m = chartMsl(comp.params.kind as ChartKind, p, tag, false, (key, v, lo, hi, label) => {
        inputs.push(`input ${name(key)} = ${fmt(v)} min ${fmt(lo)} max ${fmt(hi)} "${label}"`)
        return name(key)
      })
      return { inputs, lets: m.lets, call: m.call, put: m.put, configs: m.configs }
    }
    case 'candle': {
      const L = off === 0 ? '1' : `${off} + 1`, o = off === 0 ? '0' : String(off)
      return { inputs, lets: [], call: `pat.age("${p.name}", ${L}) == ${o} and pat.dir("${p.name}", ${L}) == 1`, put: `pat.age("${p.name}", ${L}) == ${o} and pat.dir("${p.name}", ${L}) == -1` }
    }
    case 'lab': {
      // generic Indicator Lab indicator: ind.builtin("<id>", <its params as inputs>) + the rule derived from its output shape
      const fmt = fmtN
      const m = labMslCore(p, tag, ix, C, (key, v, lo, hi, label) => {
        inputs.push(`input ${name(key)} = ${fmt(v)} min ${fmt(lo)} max ${fmt(hi)} "${label}"`)
        return name(key)
      })
      if (m) return { inputs, lets: m.lets, call: m.call, put: m.put }
      break
    }
    case 'fractal': {
      // the fractal rule is expanded bar by bar, so its length is part of the script's structure (fixed at the tuned value)
      const L = Number(p.len)
      const low = (n: number) => `ohlc(${ix(n)}).l`, high = (n: number) => `ohlc(${ix(n)}).h`
      const pv = 1 + L
      const lows: string[] = [], highs: string[] = []
      for (let k = 1; k <= L; k++) {
        lows.push(`${low(pv)} < ${low(pv + k)} and ${low(pv)} < ${low(pv - k)}`)
        highs.push(`${high(pv)} > ${high(pv + k)} and ${high(pv)} > ${high(pv - k)}`)
      }
      if (p.how === 'reversal') { call = `(${lows.join(' and ')}) and not (${highs.join(' and ')})`; put = `(${highs.join(' and ')}) and not (${lows.join(' and ')})` }
      break
    }
    default: break
  }
  return { inputs, lets, call, put }
}
export interface StructuredMsl { script: string; inputNames: string[] }

/** true when the setup can be written as a structured script (generic Indicator Lab parts and fractal "break" have no closed MSL form) */
export function canStructure(def: SetupDef): boolean {
  return def.parts.every((c) => !(c.family === 'fractal' && c.params.how === 'break'))
}

export function buildStructuredMsl(def: SetupDef, title: string, barMinutes: number): StructuredMsl {
  const expiryMin = Math.max(1, Math.round(def.expiryBars * barMinutes))
  const head: string[] = [
    `# Fuzz Lab setup: ${title}`,
    '# Written as a configurable strategy: every period, level, MA type, the look-back window and the expiry are inputs (the values below are the ones the search found).',
    '# Re-sweep them in the Fuzz Lab (it reads each input\'s min/max) or the Optimizer. Fade = trade AGAINST the indicator\'s own direction.',
    '',
  ]
  const inputs: string[] = []
  const body: string[] = []
  const outs = def.parts.map((c, i) => part(c, TAGS[i], i === 0 ? 0 : 'b'))
  def.parts.forEach((c, i) => {
    const t = TAGS[i]
    inputs.push(`input ${t}Mode = "${c.mode}" options "follow", "fade" "${i === 0 ? 'Trigger' : `Part ${t.toUpperCase()}`}: follow the indicator or fade it"`)
    inputs.push(...outs[i].inputs)
  })
  if (def.parts.length > 1) inputs.push(`input within = ${def.window} min 1 max 10 "A follower part must have fired within this many bars (counting the signal bar)"`)
  inputs.push(`input expiryMin = ${expiryMin} min 1 max 60 "Expiry (minutes)"`)

  def.parts.forEach((c, i) => {
    const t = TAGS[i], o = outs[i]
    body.push(`# ---- ${i === 0 ? 'TRIGGER' : `FOLLOWER ${t.toUpperCase()} (must have fired within \`within\` bars)`}: ${c.label.replace(' (fade)', '')}`)
    body.push(...(o.configs ?? []), ...o.lets)
    if (i === 0) {
      body.push(`let ${t}RawCall = ${o.call}`, `let ${t}RawPut = ${o.put}`)
    } else {
      body.push(
        `var ${t}RawCall = false`, `var ${t}RawPut = false`, `${t}RawCall = false`, `${t}RawPut = false`,
        'for b = 0 to within - 1',
        `  if ${o.call}`, `    ${t}RawCall = true`, '  end',
        `  if ${o.put}`, `    ${t}RawPut = true`, '  end',
        'end',
      )
    }
    body.push(`let ${t}Call = (${t}Mode == "fade" and ${t}RawPut) or (${t}Mode != "fade" and ${t}RawCall)`, `let ${t}Put = (${t}Mode == "fade" and ${t}RawCall) or (${t}Mode != "fade" and ${t}RawPut)`, '')
  })
  if (def.gate) {
    inputs.push(`input gateFrom = ${def.gate.from} min 0 max 24 "Only trade from this UTC hour (${def.gate.label})"`, `input gateTo = ${def.gate.to} min 0 max 24 "... until this UTC hour (exclusive; from > to wraps midnight)"`)
    body.push('let gateHour = clock.hour()', 'let gateOk = (gateFrom <= gateTo and gateHour >= gateFrom and gateHour < gateTo) or (gateFrom > gateTo and (gateHour >= gateFrom or gateHour < gateTo))', '')
  }
  const gateAnd = def.gate ? ' and gateOk' : ''
  const callAll = def.parts.map((_, i) => `${TAGS[i]}Call`).join(' and ') + gateAnd
  const putAll = def.parts.map((_, i) => `${TAGS[i]}Put`).join(' and ') + gateAnd
  const script = [...head, ...inputs, '', ...body, `call when ${callAll}`, `put when ${putAll}`, 'confidence = 60', 'expiry = expiryMin', ''].join('\n')
  const inputNames = inputs.map((l) => /^input\s+(\w+)/.exec(l)![1])
  return { script, inputNames }
}
