// Starter scripts for the Script Panel editor (MSL `panel.*`, see analytics/strategylang.ts panelMethod).
import type { PanelSource, Timeframe } from '@/lib/os/client'

export interface PanelTemplate { id: string; label: string; tf: Timeframe; source: PanelSource; script: string; limit?: number }

export const PANEL_TEMPLATES: PanelTemplate[] = [
  {
    id: 'kagi-leader-velocity',
    label: 'Kagi leader + velocity (green / red, tick surge)',
    tf: '1m',
    source: 'open',
    script: `# Which Kagi Overlay colour is IN FRONT on each pair, and where the tick-velocity glow is on.
# Leader = the colour of the ribbon's current leg (green = up-leg, red = down-leg). Velocity = the newest 5s Pulse-Vector bar is running at
# least "surgeMin" times faster than its own trailing 5-bar average (the same rule the chart's "velocity" glow uses). The side of the velocity
# is the way that bar moved: it is WITH the leader when both point the same way, AGAINST it when the other colour is the one surging.
# Velocity needs live ticks (the collector keeps ~16 pairs warm: the charted pair, trader watchlists, recently opened pairs); a pair with
# no tape simply shows no velocity, it is never guessed. Descriptive read, not a signal.
input surgeMin = 1.3 min 1 max 5 "Velocity: newest 5s bar vs its trailing average (chart glows at 1.3)"
input onlyVel = false "Only pairs where velocity is on"
panel.title("Kagi leader + velocity")
panel.controls("tf", "otc", "filter")
panel.tfs("30s", "1m", "2m", "5m", "15m")
panel.layout("columns", 2)
panel.limit(15)
let dirv = kagi.lineDir()
let surge = pulse.surge()
let side = pulse.side()
let vel = pulse.ok() and surge >= surgeMin
if dirv == 0
  panel.hide()
end
if onlyVel and not vel
  panel.hide()
end
let lead = kagi.lineLead()
let c = "green"
if dirv == -1
  c = "red"
end
let vside = "none"
let vc = "muted"
if vel and side == 1
  vside = "green"
  vc = "green"
elseif vel and side == -1
  vside = "red"
  vc = "red"
end
let grp = join(lead, " leading")
if vel and side == dirv
  grp = join(lead, " leading + velocity with it")
elseif vel and side != 0
  grp = join(lead, " leading, velocity against")
end
panel.group(grp, c)
panel.col("Leader", lead, "badge", c)
panel.col("Velocity on", vside, "badge", vc)
panel.col("Surge x", surge, "num", vc)
panel.col("Leg age", kagi.lineSince(), "int")
panel.col("Flipped now", kagi.lineFlip(), "badge", "amber")
panel.col("Price vs ribbon", kagi.lineDist(), "signed")
panel.col("Ribbon", ind.sma(1), "spark", c)
panel.detail(join("Leader ", lead, " for ", kagi.lineSince(), " bars; velocity ", vside, " at ", surge, "x its trailing average"))
panel.rowbtn("Chart", "load")
panel.sort(surge)
panel.agg("Green leading", dirv == 1, "count", "int", "green")
panel.agg("Red leading", dirv == -1, "count", "int", "red")
panel.agg("Velocity on", vel, "count", "int", "amber")
panel.agg("Green + velocity with it", vel and side == 1 and dirv == 1, "count", "int", "green")
panel.agg("Red + velocity with it", vel and side == -1 and dirv == -1, "count", "int", "red")
`,
  },
  {
    id: 'regime-scanner',
    label: 'Regime scanner (table of pairs)',
    tf: '1m',
    source: 'open',
    script: `# One row per pair: the Regime tab's classifier, ranked by its score. Click a row to load the pair.
panel.title("Regime scanner")
let k = regime.kind()
let c = "muted"
if k == "trend-up"
  c = "green"
elseif k == "trend-down"
  c = "red"
elseif k == "ranging"
  c = "blue"
end
if k == "noise" or k == "unreadable"
  panel.hide()
end
panel.col("Regime", k, "badge", c)
panel.col("Score", regime.score(), "bar", c)
panel.col("ADX", regime.adx(), "int")
panel.col("In box", regime.position(), "pct")
panel.col("Held (bars)", regime.age(), "int")
panel.col("15m", regime.kind("15m"), "text", "muted")
panel.sort(regime.score())
`,
  },
  {
    id: 'pair-dashboard',
    label: 'Pair dashboard (tiles, notes, charts)',
    tf: '1m',
    source: 'current',
    script: `# The pair on your chart: stat tiles, a note, and mini charts.
panel.title("Pair dashboard")
let r = ind.rsi(14)
let k = regime.kind()
let kc = "muted"
if k == "trend-up"
  kc = "green"
elseif k == "trend-down"
  kc = "red"
end
panel.card("Regime", k, "badge", kc, join("held ", regime.age(), " bars"))
panel.card("15m regime", regime.kind("15m"), "badge", "blue")
panel.card("RSI 14", r, "num", "amber")
panel.card("ADX", regime.adx(), "int", "blue", "trend strength")
panel.card("Signal", signal.action(), "badge", "muted", join("needle ", signal.needle()))
panel.text("Notes", "blue", "h")
panel.text(regime.reason())
panel.line("RSI 14", r, "amber")
panel.spark("Close", ind.sma(1), "blue")
`,
  },
  {
    id: 'best-pairs-regime',
    label: 'Best pairs + regime (Signal board)',
    tf: '1m',
    source: 'best',
    script: `# The Signal tab's Best pairs board, with the Regime read beside each pair's call.
panel.title("Best pairs + regime")
let k = regime.kind()
panel.col("Regime", k, "badge", "blue")
panel.col("Held", regime.age(), "int")
panel.col("ADX", regime.adx(), "int")
panel.col("Needle", signal.needle(), "signed")
panel.col("Strength", signal.strength(), "bar", "amber")
panel.sort(signal.strength())
call when signal.buy()
put when signal.sell()
confidence = signal.strength()
`,
  },
  {
    id: 'regime-board-v2',
    label: 'Regime board (groups, tf chips, heatmap, stats)',
    tf: '1m',
    source: 'open',
    script: `# Regime-tab clone: pairs grouped by regime, live timeframe chips, filter box, heatmap and cross-pair tiles.
panel.title("Regime board")
panel.controls("tf", "otc", "filter")
panel.tfs("1m", "5m", "15m")
panel.layout("columns", 2)
panel.limit(12)
let k = regime.kind()
let c = "muted"
if k == "trend-up"
  c = "green"
elseif k == "trend-down"
  c = "red"
elseif k == "ranging"
  c = "blue"
end
if k == "noise" or k == "unreadable"
  panel.hide()
end
panel.group(k, c)
panel.col("Score", regime.score(), "bar", c)
panel.col("ADX", regime.adx(), "int")
panel.col("In box", regime.position(), "pct")
panel.col("Held", regime.age(), "int")
panel.col("Trend", ind.sma(5), "spark", c)
panel.detail(regime.reason())
panel.rowbtn("Chart", "load")
panel.sort(regime.score())
let hv = regime.score()
if regime.down()
  hv = 0 - hv
end
panel.heat(hv, join(regime.score()))
panel.agg("Pairs", 1, "count")
panel.agg("Trending", regime.up() or regime.down(), "pct", "pct", "green")
panel.agg("Avg ADX", regime.adx(), "avg", "num", "blue")
`,
  },
  {
    id: 'candles-dashboard',
    label: 'Candles dashboard (gauge, ladder, candles, buttons)',
    tf: '5m',
    source: 'current',
    script: `# One pair in depth: tabs, sections, gauge, candles with overlays and levels, buttons.
input rsiLen = 14 min 2 max 50 "RSI length"
panel.title("Candles dashboard")
panel.controls("tf")
panel.tfs("1m", "5m", "15m")
panel.tab("Overview")
panel.section("Now")
let r = ind.rsi(rsiLen)
panel.gauge("RSI", r[-1], 0, 100, "amber", "overbought > 70")
panel.card("Regime", regime.kind(), "badge", "blue", join("held ", regime.age(), " bars"))
panel.card("ADX", regime.adx(), "int", "blue")
panel.section("Chart")
panel.candles("Price", 50, "", ind.sma(20), ind.ema(50))
panel.level(ind.sma(20)[-1], "blue", "SMA20")
panel.level(ind.ema(50)[-1], "amber", "EMA50")
panel.tab("Detail")
panel.line("RSI", r, "amber")
panel.bars("ATR", ind.atr(14), "blue")
panel.ladder("Regime metrics", ["Score", "ADX", "In box %"], [regime.score(), regime.adx(), regime.position() * 100], "blue")
panel.text(regime.reason())
panel.button("Open Regime tab", "tab", "regime")
panel.button("Refresh", "refresh")
`,
  },
  {
    id: 'regime-tab-clone',
    label: 'Regime tab clone (4 ranked lists, 7 tf chips)',
    tf: '1m',
    source: 'open',
    limit: 250,
    script: `# Regime tab clone: four ranked lists by regime, tf chips, filter box, OTC toggle, row = price + score + regime-specific stats.
panel.title("Regime")
panel.controls("tf", "otc", "filter")
panel.tfs("30s", "1m", "2m", "5m", "15m", "30m", "1h")
panel.layout("columns", 4)
panel.limit(60)
let k = regime.kind()
let c = "muted"
let nm = "Noise"
let sb = "no direction and no box"
if k == "trend-up"
  c = "green"
  nm = "Trending up"
  sb = "steady climb, ADX and slope agree"
elseif k == "trend-down"
  c = "red"
  nm = "Trending down"
  sb = "steady fall, ADX and slope agree"
elseif k == "ranging"
  c = "blue"
  nm = "Ranging"
  sb = "swinging inside a tested box"
end
if k == "unreadable"
  panel.hide()
end
panel.group(nm, c, sb)
let bar = ohlc(-1)
panel.col("Price", bar.close, "num")
panel.col("Score", regime.score(), "bar", c)
panel.col("Eff", regime.er(), "pct")
panel.col("ADX", regime.adx(), "int")
if k == "ranging"
  panel.col("Crossed", regime.crossings(), "int")
  panel.col("Box ATR", regime.rangeAtr(), "num")
  panel.col("In box", regime.position(), "pct")
elseif k == "noise"
  panel.col("Flip", regime.flipRate(), "pct")
else
  panel.col("t", regime.tStat(), "num")
  panel.col("R2", regime.r2(), "pct")
end
panel.detail(regime.reason())
panel.sort(regime.score())
`,
  },
  {
    id: 'signal-tab-clone',
    label: 'Signal tab clone (dial, readers, best pairs)',
    tf: '1m',
    source: 'best',
    script: `# Signal tab clone: the clock, the call, expiry, the six readers, and a ranked board of pairs (Best pairs source).
panel.title("Signal")
panel.controls("tf", "source", "filter")
panel.tfs("30s", "1m", "2m", "5m", "15m", "30m", "1h")
panel.layout("stack")
panel.limit(30)
let act = signal.action()
let ac = "amber"
let al = "WAIT"
if signal.buy()
  ac = "green"
  al = "BUY"
elseif signal.sell()
  ac = "red"
  al = "SELL"
end
let hold = "none (wait)"
if signal.hold() > 0
  hold = join(signal.hold(), " bars / ", signal.holdMin(), " min")
end
panel.section("Clock")
panel.dial("Signal", signal.needle(), al, join("regime ", signal.regime(), " (", signal.regimeScore(), ")"))
panel.card("Call", al, "badge", ac, join("strength ", signal.strength()))
panel.card("Suggested expiry", hold, "text", "blue")
panel.card("Readers", join(signal.calls(), " call / ", signal.puts(), " put / ", signal.flats(), " flat"), "text", "muted")
panel.section("Analysis")
panel.ladder("Reader lean x strength", ["SMC", "Candle", "MRC", "Swing", "Technical", "Effort"], [signal.smcLean() * signal.smcStrength(), signal.candleLean() * signal.candleStrength(), signal.mrcLean() * signal.mrcStrength(), signal.swingLean() * signal.swingStrength(), signal.technicalLean() * signal.technicalStrength(), signal.effortLean() * signal.effortStrength()], "green")
panel.text(join("Regime: ", signal.regime(), "  ADX ", signal.adx(), "  t ", signal.tStat(), "  in box ", signal.position()), "muted", "small")
panel.button("Copy call", "copy", join(al, " ", signal.hold(), " bars"))
panel.section("Best pairs")
panel.group("Pairs", "blue", "ranked by signal strength")
panel.col("Call", al, "badge", ac)
panel.col("Needle", signal.needle(), "signed")
panel.col("Strength", signal.strength(), "bar", ac)
panel.col("Regime", signal.regime(), "text", "muted")
panel.col("Hold", signal.hold(), "int")
panel.rowbtn("Chart", "load")
panel.sort(signal.strength())
`,
  },
]
