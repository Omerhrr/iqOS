import { expect, test } from 'bun:test'
import { AutopilotService } from '../src/plugins/autopilot'

test('concurrent tradeForBot calls for one bot run one at a time (cooldown/maxOpen see the previous trade)', async () => {
  const svc: any = new AutopilotService()
  let active = 0, maxActive = 0, order: string[] = []
  svc.tradeForBotLocked = async (_b: any, asset: string) => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 10)); order.push(asset); active-- }
  const bot: any = { id: 'b1' }
  await Promise.all(['A', 'B', 'C'].map((a) => svc.tradeForBot(bot, a, '1m')))
  expect(maxActive).toBe(1)
  expect(order).toEqual(['A', 'B', 'C'])
  svc.tradeForBotLocked = async (_b: any, asset: string) => { if (asset === 'X') throw new Error('boom'); order.push(asset) }
  const r = await Promise.allSettled([svc.tradeForBot(bot, 'X', '1m'), svc.tradeForBot(bot, 'Y', '1m')])
  expect(r[0].status).toBe('rejected'); expect(order.at(-1)).toBe('Y')
})
