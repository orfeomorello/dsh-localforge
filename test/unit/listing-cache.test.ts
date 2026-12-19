import { describe, it, expect, vi } from 'vitest'
import { ListingCache } from '../../src/discovery/cache.ts'

describe('ListingCache single-flight', () => {
  it('deduplicates concurrent cache misses into a single fetcher call', async () => {
    let calls = 0
    const fetcher = vi.fn(async () => {
      calls++
      await new Promise(resolve => setTimeout(resolve, 20))
      return [{ id: 'model-a', state: 'loaded' as const }]
    })
    const cache = new ListingCache(fetcher, () => 30_000)

    const results = await Promise.all([cache.get(), cache.get(), cache.get(), cache.get()])

    expect(calls).toBe(1)
    expect(fetcher).toHaveBeenCalledTimes(1)
    for (const r of results) {
      expect(r).toEqual([{ id: 'model-a', state: 'loaded' }])
    }
    expect(cache.stats()).toEqual({ hits: 0, misses: 1, cached: true })
  })
})
