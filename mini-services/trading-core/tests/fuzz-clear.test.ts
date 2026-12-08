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
