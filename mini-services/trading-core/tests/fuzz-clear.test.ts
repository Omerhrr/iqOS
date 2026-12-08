import { describe, it, expect } from 'bun:test'
import { FuzzLabService } from '../src/plugins/fuzzlab'

describe('Fuzz Lab clear + chart kinds', () => {
  it('catalog lists chart kinds; clear resets state', () => {
    const s = new FuzzLabService()
    expect(s.catalog().chartKinds.map((k) => k.id)).toContain('renko')
    expect(s.clear()).toBe(false)
    expect(s.status().results.length).toBe(0)
    expect(s.status().status).toBe('idle')
  })
})

describe('chart-only run', () => {
  it('empty families + chartKinds does not fall back to every indicator', async () => {
    const s: any = new FuzzLabService()
    s.market = { listAssets: () => [{ ticker: 'EURUSD', open: true }] }
    s.run = async () => {}
    const r = s.begin({ families: [], chartKinds: ['kagi'], assets: ['EURUSD'] })
    expect(r.ok).toBe(true)
    expect(s.state.opts.families).toEqual(['chart'])
    expect(s.state.opts.chartKinds).toEqual(['kagi'])
    s.clear()
  })
})
