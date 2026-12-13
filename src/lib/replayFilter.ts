// IQAIR//OS - Replay Lab trade filters (pure): the win-streak gate, one-at-a-time thinning and a cap on trades open at once across pairs.
export interface FTrade { time: number; win: boolean; exitTime?: number; expiryBars: number }

const exitOf = <T extends FTrade>(t: T, bs: number) => t.exitTime ?? t.time + bs + t.expiryBars * bs

/** keep a signal only when the last `n` signals of the SAME stream that had already settled by its entry all won */
export function gateTrades<T extends FTrade>(raw: T[], bs: number, n: number): T[] {
  const need = Math.max(1, n)
  return raw.filter((t) => {
    const entryTs = t.time + bs
    const settled = raw.filter((u) => u !== t && u.time < t.time && exitOf(u, bs) <= entryTs)
    const last = settled.slice(-need)
    return last.length >= need && last.every((u) => u.win)
  })
}

/** skip a signal while a trade is still open */
export function thinOneAtATime<T extends FTrade>(all: T[], bs: number): T[] {
  const out: T[] = []
  let busyUntil = -1
  for (const t of all) { const e = t.time + bs; if (e < busyUntil) continue; out.push(t); busyUntil = exitOf(t, bs) }
  return out
}

/** merged trades of several pairs (sorted by entry): at most `maxOpen` open at once, first come first served (0 = no cap) */
export function capOpen<T extends FTrade>(sorted: T[], bs: number, maxOpen: number): T[] {
  if (!(maxOpen > 0)) return sorted
  const out: T[] = []
  let open: number[] = []
  for (const t of sorted) {
    const e = t.time + bs
    open = open.filter((x) => x > e)
    if (open.length >= maxOpen) continue
    out.push(t); open.push(exitOf(t, bs))
  }
  return out
}
