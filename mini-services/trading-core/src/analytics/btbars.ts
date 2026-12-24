// IQAIR//OS - the candles of the backtest that is running right now, so an expensive read can be computed once over the whole run instead of once per bar (see installBuiltinResolver in plugins/mslcustom.ts,
// which first PROVES that the indicator does not look ahead). Backtests are synchronous, so one module-level value is enough; each worker thread has its own copy.
import type { Candle } from '../types'

let bars: Candle[] | undefined
export function setBacktestBars(c: Candle[] | undefined): void { bars = c }
export function backtestBars(): Candle[] | undefined { return bars }
