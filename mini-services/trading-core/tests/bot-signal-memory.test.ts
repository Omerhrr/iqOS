import { expect, test } from 'bun:test'
import { AutopilotService } from '../src/plugins/autopilot'

// a bot on several markets: the "still the same signal" memory belongs to each market, not to the bot
function setup() {
  const svc: any = new AutopilotService()
  const dir: Record<string, string> = {}
  const placed: string[] = []
  svc.ctx = { use: () => { throw new Error('not loaded') } }
  svc.metaStrategyService = () => ({ evaluate: (_id: string, asset: string) => ({ result: { direction: dir[asset] ?? 'none', score: 60, notes: '' }, price: 1 }) })
  svc.payoutFor = () => 0.85
  svc.emit = () => {}
  svc.reject = () => {}
  svc.exec = { accountSource: 'paper', placeOrder: async (o: any) => { placed.push(`${o.asset}:${o.side}`); return { ok: true } } }
  const rt = { dayKey: new Date().toISOString().slice(0, 10), trades: 0, wins: 0, losses: 0, pnlToday: 0, openCount: 0, lastTradeTs: 0, streak: 0, signalDir: new Map() }
  svc.runtime = new Map([['b', rt]])
  const bot: any = { id: 'b', name: 'b', strategyId: 'meta:x', watchlist: ['A', 'B'], tf: '1m', kind: 'binary', stake: 1, expiryBars: 1, minScore: 0, direction: 'both', regime: 'all', maxOpen: 5, cooldownSec: 0 }
  const bar = async (d: Record<string, string>) => { Object.assign(dir, d); for (const a of ['A', 'B']) await svc.tradeForBot(bot, a, '1m') }
  return { placed, bar }
}

test('two markets giving the same signal on the same candle are both traded', async () => {
  const { placed, bar } = setup()
  await bar({ A: 'none', B: 'none' })
  await bar({ A: 'call', B: 'call' })
  expect(placed).toEqual(['A:call', 'B:call'])
})

test('a quiet market does not re-arm the standing signal of another', async () => {
  const { placed, bar } = setup()
  await bar({ A: 'none', B: 'none' })
  await bar({ A: 'put', B: 'none' })
  await bar({ A: 'put', B: 'none' })
  expect(placed).toEqual(['A:put'])
  await bar({ A: 'none' }); await bar({ A: 'put' })
  expect(placed).toEqual(['A:put', 'A:put'])
})

test('a signal already true at start is never traded, per market', async () => {
  const { placed, bar } = setup()
  await bar({ A: 'call', B: 'none' })
  await bar({ B: 'call' })
  expect(placed).toEqual(['B:call'])
})
