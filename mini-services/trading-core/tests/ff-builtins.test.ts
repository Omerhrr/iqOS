import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStrategyScript } from '../src/analytics/strategylang'

const meta = readFileSync(join(import.meta.dir, '..', 'src', 'plugins', 'metastrategy.ts'), 'utf8').replace(/\r\n/g, '\n')
const seeded = (id: string): string => {
  const i = meta.indexOf(`id: '${id}'`)
  expect(i).toBeGreaterThan(0)
  const a = meta.indexOf('script: `', i) + 'script: `'.length
  return meta.slice(a, meta.indexOf('`,', a))
}
const example = (f: string) => readFileSync(join(import.meta.dir, '..', 'examples', f), 'utf8').replace(/\r\n/g, '\n').replace(/`/g, "'")

describe('Forex Factory built-in strategies', () => {
  it('are seeded, parse, and match their example files', () => {
    for (const [id, file] of [['meta:builtin-ff-gold-follow', 'ff-gold-follow.msl'], ['meta:builtin-ff-gold-live', 'ff-gold-live.msl'], ['meta:builtin-ff-eurusd-follow', 'ff-eurusd-follow.msl'], ['meta:builtin-mfb-crowd-heat', 'mfb-crowd-heat.msl'], ['meta:builtin-ff-gold-follow-plus', 'ff-gold-follow-plus.msl'], ['meta:builtin-ff-trader-follow', 'ff-trader-follow.msl']]) {
      const s = seeded(id)
      const P: any = parseStrategyScript(s)
      expect(P.ok).toBe(true)
      expect(s.trim()).toBe(example(file).trim())
    }
  })
  it('Copilot knows the ff.* reads, the tools and live bots', () => {
    const k = readFileSync(join(import.meta.dir, '..', '..', '..', 'src', 'lib', 'copilotKnowledge.ts'), 'utf8')
    for (const w of ['ff.signal(mins)', 'ff.claim(holdMins)', 'ff_trades_status', 'ff_trades_eval', 'ff_trades_configure', 'AUTOPILOT LIVE MODE', 'draw.column', 'meta:builtin-ff-gold-follow']) expect(k.includes(w)).toBe(true)
    const r = readFileSync(join(import.meta.dir, '..', '..', '..', 'src', 'app', 'api', 'agent', 'route.ts'), 'utf8')
    for (const w of ["name: 'ff_trades_status'", "name: 'ff_trades_eval'", "name: 'ff_trades_configure'", '${FF_FEED_KNOWLEDGE}', 'LIVE MODE: pass live:true']) expect(r.includes(w)).toBe(true)
  })
})
