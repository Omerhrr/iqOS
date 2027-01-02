// A finished option of EVERY kind must be asked about at the broker and booked from its answer (blitz used to stay open for good).
import { expect, test } from 'bun:test'
import * as X from '../src/plugins/execution'

const Svc = Object.values(X).find((v: any) => typeof v === 'function' && v.prototype?.settleLiveExpiry) as any
const NOW = 1_798_533_500
const run = async (kind: string, answer: any, settlesAt = NOW - 60) => {
  const pos: any = { id: `lv-${kind}`, kind, mode: 'live', status: 'open', asset: '^XDE', side: 'call', amount: 1, payout: 0.83, entryPrice: 112.234885, liveOrderId: '14582933262', tsOpen: NOW - 960, settlesAt }
  const asked: any[] = [], settled: any[] = []
  const s = Object.create(Svc.prototype)
  Object.assign(s, { closingLive: new Set(), closingCfdLive: new Set(), cfdCheckedAt: new Map(), settlingLive: new Set(), expiryAttempts: new Map(), lookupFailStreak: new Map(), accountSource: 'iq', now: () => NOW,
    store: { listPositions: () => [pos], getPosition: () => pos }, market: { mode: 'live' }, ctx: { log: () => {}, bus: { emit: () => {} } },
    postLive: async (path: string, body: any) => { asked.push([path, body.mode]); return answer }, settle: (...a: any[]) => settled.push(a) })
  Object.defineProperty(s, 'liveReady', { value: true })
  s.settleDue()
  await new Promise((r) => setTimeout(r, 5))
  return { asked, settled }
}
const won = { ok: true, found: true, status: 'closed', pnl: 0.83, close_price: 112.266535 }

test('each option kind is looked up when it is over, and booked from the broker answer', async () => {
  for (const kind of ['binary', 'turbo', 'blitz', 'digital']) {
    const r = await run(kind, won)
    expect(r.asked).toEqual([['/order_result', kind]])
    expect(r.settled[0].slice(0, 4)).toEqual([`lv-${kind}`, 112.266535, 'won', 0.83])
  }
})
test('a running blitz is left alone, a CFD is checked for a stop-out; no answer books nothing', async () => {
  expect((await run('blitz', won, NOW + 60)).asked).toEqual([])
  expect((await run('cfd', won)).asked).toEqual([['/order_result', 'cfd']]) // asked once a minute: IQ may have stopped it out
  expect((await run('blitz', { ok: true, found: false })).settled).toEqual([])
})
