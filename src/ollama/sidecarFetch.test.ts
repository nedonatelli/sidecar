import { describe, it, expect } from 'vitest';
import { sidecarFetch } from './sidecarFetch.js';
import { RateLimitStore } from './rateLimitState.js';
import { useMockFetch } from '../__tests__/helpers/mockFetch.js';

describe('sidecarFetch', () => {
  // `useMockFetch` registers its own beforeEach/afterEach to stub
  // globalThis.fetch and reset call history per test. `fetchMock.fn` is the underlying vi.fn so
  // existing `mockResolvedValueOnce` / `mockRejectedValueOnce` calls
  // work unchanged.
  const fetchMock = useMockFetch();
  const mockFetch = fetchMock.fn;

  it('returns the response when no options are supplied', async () => {
    mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const res = await sidecarFetch('http://test/endpoint');
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('passes retry options through to fetchWithRetry', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('err', { status: 503 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const res = await sidecarFetch('http://test/endpoint', {}, { retry: { maxAttempts: 2, baseDelayMs: 1 } });
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  describe('rate-limit integration', () => {
    it('updates the store from response headers when a parser is provided', async () => {
      const store = new RateLimitStore();
      mockFetch.mockResolvedValueOnce(
        new Response('ok', {
          status: 200,
          headers: { 'x-ratelimit-limit-tokens': '100000', 'x-ratelimit-remaining-tokens': '95000' },
        }),
      );
      await sidecarFetch(
        'http://test/endpoint',
        {},
        {
          rateLimits: store,
          estimatedTokens: 500,
          parseRateLimitHeaders: (h) => ({
            tokensLimit: Number(h.get('x-ratelimit-limit-tokens')),
            tokensRemaining: Number(h.get('x-ratelimit-remaining-tokens')),
          }),
        },
      );
      const snap = store.getSnapshot();
      expect(snap?.tokensLimit).toBe(100000);
      expect(snap?.tokensRemaining).toBe(95000);
    });

    it('does not update the store when no parser is provided', async () => {
      const store = new RateLimitStore();
      mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }));
      await sidecarFetch('http://test/endpoint', {}, { rateLimits: store, estimatedTokens: 100 });
      expect(store.getSnapshot()).toBeNull();
    });

    it('waits when the store reports exhausted budget and unblocks after reset', async () => {
      const store = new RateLimitStore();
      store.update({ tokensLimit: 1000, tokensRemaining: 10, tokensResetSec: 0 });
      mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const res = await sidecarFetch(
        'http://test/endpoint',
        {},
        { rateLimits: store, estimatedTokens: 500, maxRateLimitWaitMs: 5_000 },
      );
      expect(res.status).toBe(200);
    });
  });
});
