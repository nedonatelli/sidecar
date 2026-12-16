import { describe, it, expect } from 'vitest';
import { assertOverridesReachBackend } from './agentHarness.js';
import { ALL_AGENT_CASES } from './allCases.js';

// The backends read the seed, temperature, thinking switch, context size and
// output cap from the global config at request time, never from the run's
// `config`. The ablation and arms runs set `agentSeed` per case to pair their
// arms; it was recorded in every trajectory and never sent, so no pair shared a
// seed. An override the backend cannot see now fails before the case runs.

describe('per-case overrides the backend never reads', () => {
  it('refuses agentSeed and names the env variable to use', () => {
    expect(() => assertOverridesReachBackend({ completionGateEnabled: true, agentSeed: 1000 }, 'case x')).toThrow(
      /agentSeed \(set SIDECAR_AGENT_SEED\)/,
    );
  });

  it('refuses each setting the backend reads globally', () => {
    for (const key of ['ollamaNumCtx', 'ollamaDisableThinking', 'agentTemperature', 'maxOutputTokens']) {
      expect(() => assertOverridesReachBackend({ [key]: 1 }, 'case x')).toThrow(key);
    }
  });

  it('accepts loop settings, which do reach the run', () => {
    expect(() =>
      assertOverridesReachBackend({ completionGateEnabled: false, autoFixOnFailure: true }, 'x'),
    ).not.toThrow();
    expect(() => assertOverridesReachBackend(undefined, 'x')).not.toThrow();
    expect(() => assertOverridesReachBackend(null, 'x')).not.toThrow();
  });

  it('no committed case sets one', () => {
    for (const c of ALL_AGENT_CASES) {
      expect(() => assertOverridesReachBackend(c.configOverrides, c.id)).not.toThrow();
    }
  });
});
