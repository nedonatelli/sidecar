import { logger } from '../system/logger.js';

/**
 * Thinking levels (#655). `sidecar.thinking.effort` holds one of these; each
 * backend maps it onto its own request field, sending only a value the model
 * or provider accepts:
 *
 * - Ollama: top-level `think`, a boolean or a model-specific level name.
 *   `/api/show` lists the values a model accepts (`thinking.values`), and a
 *   level it doesn't list is silently replaced by its default, so a level is
 *   sent only when the model lists it.
 * - OpenAI-compatible servers (OpenAI, Gemini, Groq, Fireworks, OpenRouter,
 *   Kickstand): `reasoning_effort`. A server that refuses it gets the request
 *   again without it, once, and that model isn't sent it again.
 * - Anthropic and Bedrock: `output_config.effort`, with the same fallback.
 *   Thinking itself is left at the model's own setting: SideCar doesn't replay
 *   thinking blocks, which an explicitly enabled thinking mode needs across a
 *   tool loop.
 *
 * `default` sends nothing, which is what every backend sent before #655.
 */
export const THINKING_EFFORTS = [
  'default',
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'ultra',
  'max',
] as const;
export type ThinkingEffort = (typeof THINKING_EFFORTS)[number];

/** Read a setting or env value as an effort; anything unknown is `default`. */
export function parseThinkingEffort(raw: unknown): ThinkingEffort {
  return typeof raw === 'string' && (THINKING_EFFORTS as readonly string[]).includes(raw)
    ? (raw as ThinkingEffort)
    : 'default';
}

/**
 * The effort in force: the level setting, or `off` when only the older
 * `sidecar.ollama.disableThinking` is set. An explicit level wins.
 */
export function effectiveThinkingEffort(cfg: {
  thinkingEffort?: ThinkingEffort;
  ollamaDisableThinking?: boolean;
}): ThinkingEffort {
  const effort = cfg.thinkingEffort ?? 'default';
  if (effort === 'default' && cfg.ollamaDisableThinking === true) return 'off';
  return effort;
}

const loggedOnce = new Set<string>();
function logOnce(key: string, message: string): void {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  logger.info(`[SideCar] ${message}`);
}

/** Test seam. */
export function __resetThinkingEffortLogForTests(): void {
  loggedOnce.clear();
}

/**
 * A model's accepted `think` values, as Ollama's `/api/show` reports them in
 * `thinking.values`: booleans and level names. Null when the payload has no
 * such field (an older Ollama, or a model that can't think).
 */
export function readOllamaThinkingValues(data: unknown): (string | boolean)[] | null {
  const values = (data as { thinking?: { values?: unknown } } | null)?.thinking?.values;
  if (!Array.isArray(values)) return null;
  const out: (string | boolean)[] = [];
  for (const v of values) {
    if (typeof v === 'boolean') out.push(v);
    else if (typeof v === 'string' && v) {
      // Some builds may report the booleans as strings.
      if (v === 'false') out.push(false);
      else if (v === 'true') out.push(true);
      else out.push(v);
    }
  }
  return out;
}

/**
 * The `think` value to send to Ollama, or undefined to send none.
 *
 * - `default`: nothing.
 * - `off`: `false` when the model lists it (or its values are unknown, the
 *   behavior before #655); else `none` if listed; else the lowest level it
 *   lists, since some models (Muse Glimmer 1.5) cannot stop thinking.
 * - a level: sent when the model lists it; otherwise nothing, logged once.
 */
export function resolveOllamaThink(
  effort: ThinkingEffort,
  values: (string | boolean)[] | null,
  model: string,
): boolean | string | undefined {
  if (effort === 'default') return undefined;
  if (effort === 'off') {
    if (values === null || values.includes(false)) return false;
    if (values.includes('none')) return 'none';
    const levels = values.filter((v): v is string => typeof v === 'string');
    if (levels.length > 0) {
      logOnce(`ollama-off\n${model}`, `${model} can't turn thinking off; using its lowest level, "${levels[0]}"`);
      return levels[0];
    }
    logOnce(`ollama-off-none\n${model}`, `${model} lists no way to turn thinking off; sending nothing`);
    return undefined;
  }
  if (values !== null && values.includes(effort)) return effort;
  logOnce(
    `ollama-level\n${model}\n${effort}`,
    values === null
      ? `${model}: Ollama doesn't report its thinking levels; thinking level "${effort}" not sent`
      : `${model} doesn't accept thinking level "${effort}" (accepts: ${values.map(String).join(', ')}); not sent`,
  );
  return undefined;
}

/**
 * The levels the chat header offers for an Ollama model: `default` first,
 * then `off` if the model can turn thinking off, then its named levels in the
 * order Ollama lists them. Values unknown: `default` and `off`, the choices
 * the on/off switch had.
 */
export function ollamaPickerLevels(values: (string | boolean)[] | null): string[] {
  if (values === null) return ['default', 'off'];
  const out = ['default'];
  if (values.includes(false)) out.push('off');
  for (const v of values) if (typeof v === 'string' && !out.includes(v)) out.push(v);
  return out;
}

/** `reasoning_effort` for an OpenAI-compatible server, or undefined to send none. */
export function resolveReasoningEffort(effort: ThinkingEffort, model: string): string | undefined {
  if (effort === 'default') return undefined;
  if (effort === 'off') return 'none';
  if (effort === 'ultra') {
    logOnce(`openai-ultra\n${model}`, `${model}: "ultra" is an Ollama level; reasoning_effort not sent`);
    return undefined;
  }
  return effort;
}

/** Levels the header offers on an OpenAI-compatible backend. */
export const OPENAI_PICKER_LEVELS = ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * `output_config.effort` for Anthropic or Bedrock, or undefined to send none.
 * Their lowest level is `low`, so `off`, `none` and `minimal` send `low`.
 */
export function resolveAnthropicEffort(effort: ThinkingEffort, model: string): string | undefined {
  if (effort === 'default') return undefined;
  if (effort === 'off' || effort === 'none' || effort === 'minimal') {
    logOnce(`anthropic-low\n${model}\n${effort}`, `${model}: thinking level "${effort}" sent as effort "low"`);
    return 'low';
  }
  if (effort === 'ultra') {
    logOnce(`anthropic-ultra\n${model}`, `${model}: "ultra" is an Ollama level; effort not sent`);
    return undefined;
  }
  return effort;
}

/** Levels the header offers on Anthropic and Bedrock. */
export const ANTHROPIC_PICKER_LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Models whose server refused the effort field once, per backend host. Sent
 * again, each request would fail and be retried; they get none from then on.
 */
const effortRefused = new Set<string>();

export function effortRefusedFor(host: string, model: string): boolean {
  return effortRefused.has(`${host}\n${model}`);
}

export function recordEffortRefused(host: string, model: string, field: string): void {
  const key = `${host}\n${model}`;
  if (effortRefused.has(key)) return;
  effortRefused.add(key);
  logger.info(`[SideCar] ${model}: the server refused ${field}; sending requests to it without one`);
}

/** Test seam. */
export function __resetEffortRefusedForTests(): void {
  effortRefused.clear();
}

/** A 400 body that names the effort field, so retrying without it can help. */
export const EFFORT_REJECTED = /reasoning[_ ]effort|output_config|\beffort\b/i;
