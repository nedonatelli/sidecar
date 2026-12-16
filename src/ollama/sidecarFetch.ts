// ---------------------------------------------------------------------------
// sidecarFetch — unified outbound HTTP helper for every backend.
//
// Before v0.64, each backend hand-wired the same four-step dance around
// `fetch`:
//
//     await maybeWaitForRateLimit(store, estTokens, MAX_WAIT, signal);
//     const res = await fetchWithRetry(url, init);
//     store.update(parseXRateLimitHeaders(res.headers));
//     if (!res.ok) throw ...
//
// `sidecarFetch` collapses that into a single call with a consistent
// composition order: rate-limit pre-flight → retry/fetch → rate-limit
// post-flight. Doing the rate-limit update last captures headers even when
// the caller handles a non-OK status upstream.
//
// It has no host allowlist: `sidecar.outboundAllowlist` covers only URLs
// fetched from chat (config/workspace.ts), not backends. An allowlist option
// here that no backend passed was removed (#569).
//
// Circuit breaking intentionally stays at `SideCarClient`-level — it
// is a cross-request concern per provider (carries state across many
// sidecarFetch calls) and rolling it into the per-fetch helper would
// lose that scope.
// ---------------------------------------------------------------------------

import { fetchWithRetry, type RetryOptions } from './retry.js';
import { maybeWaitForRateLimit, RateLimitStore, type RateLimitUpdate } from './rateLimitState.js';

export const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 60_000;

export interface SidecarFetchOptions {
  /** Retry configuration. Defaults documented in retry.ts. */
  retry?: RetryOptions;

  /**
   * RateLimitStore to pre-check against and update from response headers.
   * Omit for backends that don't emit rate-limit headers (local Ollama).
   */
  rateLimits?: RateLimitStore;

  /**
   * Estimated tokens the request will consume. Used to decide whether
   * the current budget can service the request; required when
   * `rateLimits` is set, ignored otherwise.
   */
  estimatedTokens?: number;

  /** Cap on how long the pre-flight will wait. Default 60s. */
  maxRateLimitWaitMs?: number;

  /**
   * Parser that converts a response's headers into a RateLimitUpdate.
   * When set alongside `rateLimits`, the store is updated after every
   * response regardless of status code.
   */
  parseRateLimitHeaders?: (headers: Headers) => RateLimitUpdate;

  /** Short label for errors/telemetry — typically the provider key. */
  label?: string;
}

/**
 * One call that replaces the {rate-limit wait → fetchWithRetry →
 * rate-limit update} pattern every remote backend was open-coding. See
 * the file header for the motivation; callers should prefer this over
 * `fetchWithRetry` + manual `maybeWaitForRateLimit` once migrated.
 */
export async function sidecarFetch(
  url: string,
  init: RequestInit = {},
  options: SidecarFetchOptions = {},
): Promise<Response> {
  // 1. Rate-limit pre-flight.
  if (options.rateLimits && options.estimatedTokens !== undefined) {
    await maybeWaitForRateLimit(
      options.rateLimits,
      options.estimatedTokens,
      options.maxRateLimitWaitMs ?? DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
      init.signal as AbortSignal | undefined,
    );
  }

  // 3. fetch + retry — returns the final response whether OK or not;
  //    caller decides how to surface non-OK statuses.
  const response = await fetchWithRetry(url, init, options.retry);

  // 4. Rate-limit post-flight — parse response headers into the store
  //    so the next pre-flight has fresh budget data.
  if (options.rateLimits && options.parseRateLimitHeaders) {
    options.rateLimits.update(options.parseRateLimitHeaders(response.headers));
  }

  return response;
}
