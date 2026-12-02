/**
 * Run `fn` with SIDECAR_AGENT_SEED moved `offset` past the run's seed, then
 * restore it. The npm scripts pin SIDECAR_AGENT_SEED=42, so an extra trial or
 * a retry with the same seed and the same input mostly replayed the first run:
 * a chance failure was "confirmed" as a regression, and three trials mostly
 * recorded 3/3 or 0/3. Unseeded runs are left unseeded.
 */
export async function withSeedOffset<T>(offset: number, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.SIDECAR_AGENT_SEED;
  const base = prev !== undefined && prev !== '' ? Number(prev) : NaN;
  if (!Number.isFinite(base)) return fn();
  process.env.SIDECAR_AGENT_SEED = String(base + offset);
  try {
    return await fn();
  } finally {
    process.env.SIDECAR_AGENT_SEED = prev;
  }
}
