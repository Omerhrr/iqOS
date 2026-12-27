// IQAIR//OS - Replay Lab balance simulation (pure, so it is unit-tested): what stake each trade gets and whether the account is wiped out.
// Cash is taken at entry and paid back (stake + profit) at settlement; a trade the cash can no longer cover is skipped; once nothing is left (and nothing is still open) the account is wiped out.
export interface SimTrade { time: number; win: boolean; entry?: number; exit?: number; exitTime?: number; expiryBars: number }
export interface SimOpts { useBal: boolean; startBal: number; compound: boolean; stakePct: number; stake: number; payoutPct: number; barSec: number }
export interface SimResult<T> { info: Map<T, { stake: number; skipped: boolean }>; wipedAt: number | null }

/** the price ended exactly where it started: the broker gives the stake back */
export const isTie = (t: { win: boolean; entry?: number; exit?: number }): boolean => !t.win && t.entry !== undefined && t.entry === t.exit

export function simulateBalance<T extends SimTrade>(trades: T[], o: SimOpts): SimResult<T> {
  const exOf = (t: T) => t.exitTime ?? t.time + o.barSec + t.expiryBars * o.barSec
  const info = new Map<T, { stake: number; skipped: boolean }>()
  if (!o.useBal) { for (const t of trades) info.set(t, { stake: o.stake, skipped: false }); return { info, wipedAt: null } }
  let cash = o.startBal
  let wipedAt: number | null = null
  let pending: { ex: number; back: number }[] = []
  for (const t of trades) {
    const et = t.time + o.barSec
    const due = pending.filter((x) => x.ex <= et)
    if (due.length) { cash += due.reduce((a, x) => a + x.back, 0); pending = pending.filter((x) => x.ex > et) }
    if (wipedAt !== null) { info.set(t, { stake: 0, skipped: true }); continue }
    let st = o.compound ? Math.max(1, (cash * o.stakePct) / 100) : o.stake
    st = Math.floor(Math.min(st, cash) * 100) / 100
    if (st < 1) { if (pending.length === 0) wipedAt = et; info.set(t, { stake: 0, skipped: true }); continue }
    cash -= st
    pending.push({ ex: exOf(t), back: t.win ? st * (1 + o.payoutPct / 100) : isTie(t) ? st : 0 })
    info.set(t, { stake: st, skipped: false })
  }
  // the last trades may be the ones that wipe the account: nothing left to pay back and no cash
  if (wipedAt === null && pending.length) {
    const back = pending.reduce((a, x) => a + x.back, 0)
    if (cash + back < 1) wipedAt = pending.reduce((m, x) => Math.max(m, x.ex), 0)
  }
  return { info, wipedAt }
}
