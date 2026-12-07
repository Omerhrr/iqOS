// Strategy Lab -> MSL. Native, offline-runnable MSL versions of the price-indicator strategies in strategies/builtin.ts.
// Every translation is checked against the strategy's own evaluate() bar by bar (tests/strat-tomsl.test.ts), so the script
// signals on exactly the same bars. Strategies built on models / order flow / other feeds (Markov, Kalman, footprint, GARCH,
// cointegration ...) have no faithful MSL form and return `null`; the caller says so instead of faking one.
import { STRATEGIES } from './builtin'
import type { StrategyDef } from '../types'

type P = Record<string, number | string>
const v = (p: P, k: string, d: number): number => { const x = Number(p[k]); return Number.isFinite(x) ? x : d }
const inp = (name: string, def: number, min: number, max: number, label: string) => `input ${name} = ${def} min ${min} max ${max} "${label}"`

interface Tpl { body: (paramInputs: string) => string; note: string }

const TEMPLATES: Record<string, Tpl> = {
  'rsi-reversion': { note: 'RSI fade: CALL below oversold, PUT above overbought.', body: () => `let r = ind.rsi(period)[-1]
call when r < oversold
put when r > overbought
confidence = clamp(if(r < oversold, (oversold - r) * 4, (r - overbought) * 4), 40, 100)` },
  'macd-cross': { note: 'MACD histogram flips sign.', body: () => `let h = ind.macd(fast, slow, signal).hist
call when h[-2] <= 0 and h[-1] > 0
put when h[-2] >= 0 and h[-1] < 0
confidence = 75` },
  'bb-bounce': { note: 'Close pinned outside the Bollinger bands (%B < 2% / > 98%).', body: () => `let pb = ind.bb(period, mult).percentB[-1]
call when pb < 0.02
put when pb > 0.98
confidence = 70` },
  'ema-trend': { note: 'Fast over slow EMA, only when ADX is strong enough.', body: () => `let f = ind.ema(fast)[-1]
let s = ind.ema(slow)[-1]
let a = ind.adx(14).adx[-1]
call when a >= adx and f > s
put when a >= adx and f <= s
confidence = clamp(40 + a, 40, 95)` },
  'donchian-breakout': { note: 'Close beyond the previous N-bar high / low (the signal bar itself excluded from the channel).', body: () => `var hh = ohlc(-2).h
var ll = ohlc(-2).l
hh = ohlc(-2).h
ll = ohlc(-2).l
for b = 2 to period + 1
  hh = max(hh, ohlc(-b).h)
  ll = min(ll, ohlc(-b).l)
end
let cl = ohlc(-1).c
call when cl > hh
put when cl < ll
confidence = 72` },
  'stoch-cross': { note: '%K crosses %D near the oversold / overbought zone.', body: () => `let st = ind.stoch(kPeriod, 3, 3)
let k = st.k
let d = st.d
call when k[-2] <= d[-2] and k[-1] > d[-1] and k[-1] < oversold + 15
put when k[-2] >= d[-2] and k[-1] < d[-1] and k[-1] > overbought - 15
confidence = 68` },
}

export function strategyToMsl(id: string, params: P = {}, expiryBars = 1): { ok: true; script: string; note: string } | { ok: false; error: string } {
  const def: StrategyDef | undefined = STRATEGIES.find((s) => s.id === id)
  if (!def) return { ok: false, error: `unknown strategy '${id}'` }
  const tpl = TEMPLATES[id]
  if (id === 'supertrend-follow') return { ok: false, error: 'Supertrend is path-dependent (its trend state is carried from the very first bar) and MSL recomputes indicators on a rolling window, so an MSL copy would disagree with the Strategy Lab on long stretches - no faithful MSL version exists' }
  if (!tpl) return { ok: false, error: `'${def.name}' is built on models / order-flow / other feeds that MSL cannot reproduce offline, so no MSL version exists` }
  const lines = [
    `# ${def.name} - generated from the Strategy Lab strategy '${id}'`,
    `# ${tpl.note}`,
    '# Signals on the same bars as the Strategy Lab version (checked bar by bar). Params became inputs so the Fuzz Lab can sweep them.',
    '',
  ]
  for (const pr of def.params) {
    if (pr.type !== 'number') continue
    const cur = v(params, pr.key, Number(pr.default))
    const lo = Math.min(pr.min ?? cur, cur), hi = Math.max(pr.max ?? cur, cur)
    lines.push(inp(pr.key, cur, lo, hi, pr.label))
  }
  lines.push(`input expiryMin = ${Math.max(1, expiryBars)} min 1 max 60 "Expiry (bars of the chart timeframe)"`, '', tpl.body(''), 'expiry = expiryMin')
  return { ok: true, script: lines.join('\n') + '\n', note: tpl.note }
}

export const MSL_CONVERTIBLE: string[] = Object.keys(TEMPLATES)
