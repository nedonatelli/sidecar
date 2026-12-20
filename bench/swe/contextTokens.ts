import { LOCAL_CONTEXT_CAP, contextCapForModel } from '../../src/config/constants.js';

/** SIDECAR_SWE_CONTEXT_TOKENS, or null when unset. A typo fails the run before its first task. */
export function parseContextTokens(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 4096) {
    throw new Error(`SIDECAR_SWE_CONTEXT_TOKENS must be a whole number of at least 4096, got '${value}'`);
  }
  return n;
}

/**
 * The window a SWE run budgets its history for: SIDECAR_SWE_CONTEXT_TOKENS, else,
 * on Ollama, a per-model cap below 128 K. Without the cap, Ollama loaded 64 K for
 * qwen3.5:9b while the loop planned for 128 K, and the front of the prompt was cut.
 * Null otherwise, so other models keep the budget their recorded runs had.
 */
export function contextTokensFor(value: string | undefined, provider: string, model: string): number | null {
  const explicit = parseContextTokens(value);
  if (explicit !== null) return explicit;
  const cap = contextCapForModel(model);
  return provider === 'ollama' && cap < LOCAL_CONTEXT_CAP ? cap : null;
}
