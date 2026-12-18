/**
 * Model-specific agent behavior overrides derived from eval harness results.
 *
 * Cold-start models: some models (e.g. gemma4:e4b) switch from tool-use mode to
 * chat-response mode when given prior conversation context (setupMessages, history
 * injections). For these models the agent loop must be started fresh — no setupMessages,
 * no prepended conversation history — so the first message the model sees is the raw
 * task prompt. Counter-intuitively, skipping the warm-up context improves tool-use
 * pass rates for these models.
 */

/**
 * @public The documented default recommendation; read by nothing in the code.
 * The recommended default local model, the same as OLLAMA_DEFAULT_MODEL.
 *
 * qwen3.5:9b — 6.6 GB download, about 9.3 GB of GPU memory at its 64K window
 * (LOCAL_MODEL_CONTEXT_CAPS). SWE-bench Lite, 2026-11: 34.2% resolved at 128K,
 * about 31% projected at 64K, against 14.3% for gemma4:e4b, the previous default.
 *
 * Alternatives:
 *   gemma4:e4b         — about 7 GB of GPU memory at 128K: the pick for 8 GB cards
 *   ministral-3:latest — 18.8% on SWE-bench Lite; the eval harness's default
 */
export const RECOMMENDED_LOCAL_MODEL = 'qwen3.5:9b';

/**
 * Models (or model prefixes) that perform worse when given prior conversation context.
 * The agent harness should skip setupMessages and history injection for these models.
 */
export const MODELS_NEEDING_COLD_START: readonly string[] = ['gemma4:e4b'] as const;

/**
 * Returns true if the given model should be cold-started (no prior context injected).
 * Matches exact model IDs and the gemma4 variant prefix pattern.
 */
export function needsColdStart(model: string): boolean {
  if (MODELS_NEEDING_COLD_START.includes(model)) {
    return true;
  }
  // Match any gemma4 variant (e.g. gemma4:27b, gemma4:12b, gemma4:e4b, gemma4-it:latest)
  if (/^gemma4[:/]/.test(model)) {
    return true;
  }
  return false;
}
