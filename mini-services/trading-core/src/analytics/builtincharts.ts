// MSL source for the built-in chart types that ARE a bar transform (one output bar per input bar). The others (renko, point & figure, range / volume bars, footprint, tpo ...) change the time axis or draw
// from tick data, so they stay engine-backed: Chart Studio lists them with an explanation instead of source.
export interface BuiltinChartSource { id: string; tier: 'formula'; source: string }

export const BUILTIN_CHART_SOURCES: BuiltinChartSource[] = [
  { id: 'candles', tier: 'formula', source: [
    '# Candles - every bar drawn as it traded. The simplest chart type: copy it and change one of the four numbers.',
    'plot.title("Candles")',
    'plot.candle(px.open[-1], px.high[-1], px.low[-1], px.close[-1])',
    ''].join('\n') },
  { id: 'heikin', tier: 'formula', source: [
    '# Heikin Ashi - open = midpoint of the previous HA bar, close = average of the real open/high/low/close, wicks stretch to the real extremes.',
    '# `var` keeps the previous HA bar between bars.',
    'plot.title("Heikin Ashi")',
    'var started = 0',
    'var prevO = 0',
    'var prevC = 0',
    'let haC = (px.open[-1] + px.high[-1] + px.low[-1] + px.close[-1]) / 4',
    'let haO = (px.open[-1] + px.close[-1]) / 2',
    'if started == 1',
    '  haO = (prevO + prevC) / 2',
    'end',
    'let haH = max(px.high[-1], haO, haC)',
    'let haL = min(px.low[-1], haO, haC)',
    'prevO = haO',
    'prevC = haC',
    'started = 1',
    'plot.candle(haO, haH, haL, haC)',
    ''].join('\n') },
]

/** why a built-in chart type has no source */
export const ENGINE_CHART_NOTE: Record<string, string> = {
  hollow: 'Hollow candles are the same bars as Candles with a different fill - a drawing style, not a bar transform.',
  bars: 'OHLC bars are the same bars as Candles drawn as ticks - a drawing style, not a bar transform.',
  line: 'A line chart draws the close only - a drawing style. A custom chart type draws candles.',
  area: 'An area chart draws the close only - a drawing style. A custom chart type draws candles.',
  baseline: 'A baseline chart draws the close against a base value - a drawing style.',
  columns: 'A column chart draws one bar per candle from the low of the loaded range up to the close (green = close above the previous close) - a drawing style. For your own columns use draw.column(top, bottom, barsAgo) or plot.hist.',
}
