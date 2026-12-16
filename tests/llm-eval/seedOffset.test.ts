import { describe, it, expect, afterEach } from 'vitest';
import { withSeedOffset } from './seedOffset.js';

// Baseline retries and extra trials ran on the pinned seed 42, so with the same
// input they mostly replayed the first run.

const original = process.env.SIDECAR_AGENT_SEED;
afterEach(() => {
  if (original === undefined) delete process.env.SIDECAR_AGENT_SEED;
  else process.env.SIDECAR_AGENT_SEED = original;
});

describe('withSeedOffset', () => {
  it('runs on the seed moved by the offset, then restores it', async () => {
    process.env.SIDECAR_AGENT_SEED = '42';
    const seen = await withSeedOffset(2, async () => process.env.SIDECAR_AGENT_SEED);
    expect(seen).toBe('44');
    expect(process.env.SIDECAR_AGENT_SEED).toBe('42');
  });

  it('restores the seed when the run throws', async () => {
    process.env.SIDECAR_AGENT_SEED = '42';
    await expect(
      withSeedOffset(1, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(process.env.SIDECAR_AGENT_SEED).toBe('42');
  });

  it('leaves an unseeded run unseeded', async () => {
    delete process.env.SIDECAR_AGENT_SEED;
    const seen = await withSeedOffset(1, async () => process.env.SIDECAR_AGENT_SEED);
    expect(seen).toBeUndefined();
    expect('SIDECAR_AGENT_SEED' in process.env).toBe(false);
  });
});
