import { describe, it, expect } from 'vitest';
import { parseContextTokens, contextTokensFor } from './contextTokens.js';
import { historyTokenBudget } from '../../src/config/tokenEstimation.js';

describe('SIDECAR_SWE_CONTEXT_TOKENS', () => {
  it('is off when unset, and refuses a typo', () => {
    expect(parseContextTokens(undefined)).toBeNull();
    expect(parseContextTokens('')).toBeNull();
    expect(parseContextTokens('65536')).toBe(65_536);
    for (const bad of ['64k', '65536.5', '64', '-1'])
      expect(() => parseContextTokens(bad), bad).toThrow(/at least 4096/);
  });

  it('the history budget is the window less the system prompt, and at least half the window', () => {
    const budget = historyTokenBudget(65_536, 200_000, 'word '.repeat(5_000)).history;
    expect(budget).toBeLessThan(65_536 - 5_000);
    expect(budget).toBeGreaterThan(65_536 / 2);
    expect(historyTokenBudget(65_536, 200_000, 'x'.repeat(1_000_000)).history).toBe(32_768);
    expect(historyTokenBudget(131_072, 50_000, '').history).toBe(50_000);
    expect(historyTokenBudget(null, 200_000, '').history).toBe(200_000);
  });

  it('without it, a model capped below 128K on Ollama is budgeted for its cap; others are left alone', () => {
    expect(contextTokensFor(undefined, 'ollama', 'qwen3.5:9b')).toBe(65_536);
    expect(contextTokensFor(undefined, 'ollama', 'gemma4:e4b')).toBeNull();
    expect(contextTokensFor(undefined, 'auto', 'qwen3.5:9b')).toBeNull();
    expect(contextTokensFor('131072', 'ollama', 'qwen3.5:9b')).toBe(131_072);
  });
});
