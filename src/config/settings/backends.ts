// ---------------------------------------------------------------------------
// Backend profiles — one-click switching between Ollama / Anthropic /
// Kickstand / OpenAI / OpenRouter / Groq / Fireworks without hand-editing
// four separate settings.
//
// Also home to the URL-pattern-matching provider detectors (`isLocalOllama`
// / `isAnthropic` / `isKickstand` / ...) and the router that picks the
// runtime provider when the user leaves `sidecar.provider` on `auto`.
// ---------------------------------------------------------------------------

import { lm, workspace } from 'vscode';
import { getSecretContext, storeActiveApiKey } from './secrets.js';
import { invalidateConfigCache } from '../settings.js';
import { trustFilteredConfig } from '../workspaceTrust.js';

export interface BackendProfile {
  /** Stable identifier used in messages and SecretStorage keys. */
  id: string;
  /** Human-readable label shown in the chat menu. */
  name: string;
  /** Provider type the client will instantiate. */
  provider:
    | 'ollama'
    | 'anthropic'
    | 'openai'
    | 'kickstand'
    | 'openrouter'
    | 'groq'
    | 'fireworks'
    | 'gemini'
    | 'copilot'
    | 'bedrock'
    | 'openai-compat';
  /** API base URL to bake into sidecar.baseUrl. */
  baseUrl: string;
  /** Default model to select when switching to this profile. */
  defaultModel: string;
  /** SecretStorage key for this profile's API key. `null` means no key (local Ollama). */
  secretKey: string | null;
  /** Short description shown in the menu under the name. */
  description: string;
  /**
   * Not offered in the backend menus or to `switch_backend`. The profile is
   * kept so a configuration that already uses it is still recognized and
   * still works.
   */
  hidden?: boolean;
}

/** Shipped default model (Ollama). Also used as a sentinel: when `sidecar.model`
 *  still matches this string, the user hasn't picked a model yet, so `readConfig`
 *  is free to substitute a provider-appropriate default. */
export const OLLAMA_DEFAULT_MODEL = 'qwen3.5:9b';

/** Default model when the resolved provider is Anthropic and no explicit
 *  model has been set. Haiku is chosen over Sonnet/Opus for cost. */
export const ANTHROPIC_DEFAULT_MODEL = 'claude-haiku-5-5';

export const BUILT_IN_BACKEND_PROFILES: readonly BackendProfile[] = [
  {
    id: 'local-ollama',
    name: 'Local Ollama',
    provider: 'ollama',
    baseUrl: 'http://localhost:11434',
    defaultModel: OLLAMA_DEFAULT_MODEL,
    secretKey: null,
    description: 'Self-hosted models via Ollama (free, private, no API key required)',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: ANTHROPIC_DEFAULT_MODEL,
    secretKey: 'sidecar.profileKey.anthropic',
    description: 'Claude via the Anthropic API (pay-per-token, requires API key from platform.claude.com)',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    provider: 'openai',
    baseUrl: 'https://api.openai.com',
    // gpt-4o's snapshots shut down on 2027-01-14; OpenAI names gpt-6-luna as
    // the replacement. The low-cost tier, like Anthropic's Haiku default.
    defaultModel: 'gpt-6-luna',
    secretKey: 'sidecar.profileKey.openai',
    description: 'GPT models via the OpenAI API (pay-per-token, requires API key from platform.openai.com)',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-5.5',
    secretKey: 'sidecar.profileKey.openrouter',
    description:
      'One key unlocks hundreds of models across providers (Anthropic, OpenAI, Google, Mistral, Meta, and more). Requires an API key from openrouter.ai/keys. Per-model pricing pulled live from their catalog.',
  },
  {
    id: 'groq',
    name: 'Groq',
    provider: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-120b',
    secretKey: 'sidecar.profileKey.groq',
    description:
      'Groq LPU inference — thousands of tokens/sec on open-weight models like gpt-oss 120B/20B and Qwen. Free tier is not usable for agent work: its 8K tokens/min limit is smaller than a single SideCar request (~11K tokens), so requests fail with 413 — a paid Dev Tier is required. Requires an API key from console.groq.com.',
  },
  {
    id: 'fireworks',
    name: 'Fireworks',
    provider: 'fireworks',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    // qwen2p5-coder-32b-instruct, the previous default, is no longer on
    // serverless (deploy-on-demand only), so requests to it failed.
    defaultModel: 'accounts/fireworks/models/glm-5p3',
    secretKey: 'sidecar.profileKey.fireworks',
    description:
      'Fireworks serves open-weight models (GLM, DeepSeek, Kimi, Qwen) via a fast OpenAI-compatible endpoint. Cheaper than OpenAI for comparable capability. Serverless models change often; pick one from the model list. Requires an API key from fireworks.ai.',
  },
  {
    id: 'kickstand',
    name: 'Kickstand',
    provider: 'kickstand',
    baseUrl: 'http://localhost:11435',
    defaultModel: '',
    secretKey: null,
    description:
      'Self-hosted Kickstand LLM client backend — manage, load, and run GGUF and MLX models locally with GPU acceleration. No API key required; SideCar reads the auto-generated token automatically.',
    // Not released: kept working for existing setups, not offered.
    hidden: true,
  },
  {
    id: 'bedrock',
    name: 'AWS Bedrock',
    provider: 'bedrock',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    // Claude Sonnet 4, the previous default, reached end of life on Bedrock on
    // 2026-10-14; requests to it fail with ResourceNotFoundException.
    defaultModel: 'us.anthropic.claude-sonnet-5-5',
    secretKey: null,
    description:
      'AWS Bedrock for Claude models. Uses a Bedrock API key if you set one, otherwise your AWS credential chain (AWS_ACCESS_KEY_ID / ~/.aws/credentials). Set sidecar.bedrock.region and use a Bedrock model or inference-profile ID.',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    provider: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    // gemini-2.0-flash, the previous default, was shut down on 2026-06-01.
    defaultModel: 'gemini-3.8-flash',
    secretKey: 'sidecar.profileKey.gemini',
    description:
      'Google Gemini models via the OpenAI-compatible endpoint. Gemini 3.8 Flash is fast, with a 1M-token context. Requires an API key from aistudio.google.com/apikey.',
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    provider: 'copilot',
    baseUrl: 'vscode://github.copilot',
    // Empty: which models Copilot offers depends on the user's plan and changes
    // often (gpt-4o, the previous default, left Copilot Chat on 2025-08-06), so
    // applyBackendProfile takes the first model Copilot actually offers.
    defaultModel: '',
    secretKey: null,
    description:
      'Use SideCar with your existing GitHub Copilot subscription — no separate API key needed. Requires GitHub Copilot extension installed and signed in.',
  },
] as const;

/** The profiles the backend menus and `switch_backend` offer. */
export const MENU_BACKEND_PROFILES: readonly BackendProfile[] = BUILT_IN_BACKEND_PROFILES.filter((p) => !p.hidden);

/** Match the current baseUrl against a built-in profile, if any. */
export function detectActiveProfile(baseUrl: string): BackendProfile | null {
  return BUILT_IN_BACKEND_PROFILES.find((p) => p.baseUrl === baseUrl) ?? null;
}

/**
 * Menu entry for a user-supplied OpenAI-compatible endpoint (vLLM, LM Studio,
 * llama.cpp, a gateway). Deliberately NOT a `BackendProfile`: it has no fixed
 * URL, so choosing it runs a prompt flow (URL, then API key) instead of
 * `applyBackendProfile`.
 */
export const CUSTOM_ENDPOINT_ENTRY = {
  id: 'custom-endpoint',
  name: 'Custom endpoint',
  description:
    'Any OpenAI-compatible server — vLLM, LM Studio, llama.cpp, or a gateway. You will be asked for its URL, then its API key; leave the key empty if the server does not need one.',
} as const;

/**
 * Id of the backend-menu entry to mark active: the built-in profile whose URL
 * matches, else the custom-endpoint entry when the provider is
 * `openai-compat`, else none.
 */
export function detectActiveProfileId(baseUrl: string, provider: string): string | null {
  const profile = detectActiveProfile(baseUrl);
  if (profile) return profile.id;
  return provider === 'openai-compat' ? CUSTOM_ENDPOINT_ENTRY.id : null;
}

/**
 * The first of `written` -- values just saved to the user's settings -- that a
 * workspace or folder value overrides, read the way requests read them (an
 * untrusted workspace value is ignored there, so it does not count here).
 */
function overriddenSetting(written: Record<string, string>): { key: string; value: unknown } | null {
  const cfg = trustFilteredConfig(workspace.getConfiguration('sidecar'));
  const same = (a: unknown, b: string) => typeof a === 'string' && a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
  for (const [key, value] of Object.entries(written)) {
    const effective = cfg.get(key);
    if (effective !== undefined && !same(effective, value)) return { key, value: effective };
  }
  return null;
}

/**
 * A switch the workspace overrides would send the key to the workspace's host:
 * the active key is cleared instead, and the returned message says why.
 */
async function refuseOverriddenKey(target: string, written: Record<string, string>): Promise<string | null> {
  const override = overriddenSetting(written);
  if (!override) return null;
  await storeActiveApiKey('');
  invalidateConfigCache();
  return (
    `Switched to ${target} in your user settings, but this workspace sets sidecar.${override.key} to ` +
    `${String(override.value)}, which takes precedence. The API key was not activated, so it is not sent there. ` +
    `Remove the workspace setting, then switch again.`
  );
}

/**
 * Point SideCar at a custom OpenAI-compatible endpoint. An empty `apiKey` means
 * the server needs none: the `'ollama'` placeholder is stored, which every
 * OpenAI-compatible request path treats as "send no Authorization header".
 * Returns a warning, with no key activated, when a workspace setting
 * overrides the endpoint; null once it is in use.
 */
export async function applyCustomEndpoint(baseUrl: string, apiKey: string): Promise<string | null> {
  const cfg = workspace.getConfiguration('sidecar');
  await cfg.update('provider', 'openai-compat', true);
  await cfg.update('baseUrl', baseUrl, true);
  const refused = await refuseOverriddenKey(baseUrl, { provider: 'openai-compat', baseUrl });
  if (refused) return refused;
  await storeActiveApiKey(apiKey || 'ollama');
  return null;
}

/**
 * Query a Kickstand server for its first loaded model.
 * Used when switching to Kickstand to auto-select a model.
 */
async function queryKickstandFirstModel(baseUrl: string): Promise<string> {
  try {
    const resp = await fetch(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (!resp.ok) return '';
    const data = (await resp.json()) as { data?: Array<{ id: string }> };
    return data.data?.[0]?.id ?? '';
  } catch {
    return '';
  }
}

/**
 * The first chat model Copilot offers this user. Used when switching to
 * Copilot, whose profile has no fixed default. Empty when Copilot isn't
 * installed or signed in; the model setting is then left as it was.
 */
async function queryCopilotFirstModel(): Promise<string> {
  try {
    const models = await lm.selectChatModels({ vendor: 'copilot' });
    return models[0]?.id ?? '';
  } catch {
    return '';
  }
}

/**
 * Apply a backend profile: write baseUrl / provider / model into workspace
 * config and copy the profile's stored secret (if any) into the active
 * `sidecar.apiKey` secret so runtime picks it up. Returns a status hint
 * the caller can surface to the user.
 */
export async function applyBackendProfile(
  profile: BackendProfile,
): Promise<{ status: 'applied' | 'missing-key' | 'overridden'; message: string }> {
  const ctx = getSecretContext();
  if (!ctx) throw new Error('SecretStorage not initialized');
  const cfg = workspace.getConfiguration('sidecar');

  await cfg.update('provider', profile.provider, true);
  await cfg.update('baseUrl', profile.baseUrl, true);

  // Determine model to use: explicit default, or query Kickstand for first loaded model
  let modelToSet = profile.defaultModel;
  if (!modelToSet && profile.provider === 'kickstand') {
    modelToSet = await queryKickstandFirstModel(profile.baseUrl);
  }
  if (!modelToSet && profile.provider === 'copilot') {
    modelToSet = await queryCopilotFirstModel();
  }
  if (modelToSet) {
    await cfg.update('model', modelToSet, true);
  }

  // Global settings are what this writes; a workspace value for the host or
  // provider wins over them, and the profile's key would go to that host.
  const refused = await refuseOverriddenKey(profile.name, { provider: profile.provider, baseUrl: profile.baseUrl });
  if (refused) return { status: 'overridden', message: refused };

  if (profile.secretKey) {
    const stored = await ctx.secrets.get(profile.secretKey);
    if (!stored) {
      // provider and baseUrl already point at the new host: the previous
      // provider's key must not stay active, or the next request sends it there.
      await storeActiveApiKey('');
      invalidateConfigCache();
      return {
        status: 'missing-key',
        message: `Switched to ${profile.name}, but no API key is stored for this profile yet. Run "SideCar: Set API Key" to set it, then switch again.`,
      };
    }
    await storeActiveApiKey(stored);
  } else {
    // Local profiles with no key — reset to the harmless default string
    await storeActiveApiKey('ollama');
  }

  const modelOverride = modelToSet ? overriddenSetting({ model: modelToSet }) : null;
  const modelNote = modelOverride
    ? `; this workspace's sidecar.model, ${String(modelOverride.value)}, is used instead`
    : '';
  return {
    status: 'applied',
    message: `Switched to ${profile.name} (${modelToSet || 'no model available'}${modelNote})`,
  };
}

/**
 * Save an API key for a specific profile. Used by the "Set API Key" flow
 * when the user is currently on a profile with a non-null `secretKey`.
 * Also copies it into the active slot so it takes effect immediately.
 */
export async function setProfileApiKey(profile: BackendProfile, value: string): Promise<void> {
  const ctx = getSecretContext();
  if (!ctx) throw new Error('SecretStorage not initialized');
  if (!profile.secretKey) return;
  await ctx.secrets.store(profile.secretKey, value);
  await storeActiveApiKey(value);
}

// ---------------------------------------------------------------------------
// Provider URL pattern matching
// ---------------------------------------------------------------------------

/** Check whether a base URL points to a local Ollama instance. */
export function isLocalOllama(baseUrl: string): boolean {
  return baseUrl.includes('localhost:11434') || baseUrl.includes('127.0.0.1:11434');
}

export function isAnthropic(baseUrl: string): boolean {
  return baseUrl.includes('anthropic.com');
}

export function isKickstand(baseUrl: string): boolean {
  return baseUrl.includes('localhost:11435') || baseUrl.includes('127.0.0.1:11435');
}

/**
 * Check whether a base URL points at OpenRouter. Matches both the
 * canonical `openrouter.ai` host and any user-supplied proxy that
 * contains `openrouter` in the hostname.
 */
export function isOpenRouter(baseUrl: string): boolean {
  return baseUrl.includes('openrouter.ai');
}

/**
 * Check whether a base URL points at Groq. Matches `api.groq.com`
 * and any user-supplied proxy containing `groq.com`.
 */
export function isGroq(baseUrl: string): boolean {
  return baseUrl.includes('groq.com');
}

/**
 * Check whether a base URL points at Fireworks. Matches
 * `api.fireworks.ai` and any proxy containing `fireworks.ai`.
 */
export function isFireworks(baseUrl: string): boolean {
  return baseUrl.includes('fireworks.ai');
}

/** Check whether a base URL points at Google Gemini's OpenAI-compat surface. */
export function isGemini(baseUrl: string): boolean {
  return baseUrl.includes('generativelanguage.googleapis.com');
}

/**
 * The root an Ollama server's native API hangs off: `/api/chat` etc. are
 * appended to it. A trailing slash or a `/v1` (the OpenAI-compatible path a
 * user may paste) is dropped, or every request went to `/v1/api/chat`.
 */
export function ollamaApiRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/** True when the URL names port 11434 -- Ollama's port -- on any host. */
export function onOllamaPort(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).port === '11434';
  } catch {
    return false;
  }
}

/**
 * URLs an `/api/version` probe found to be Ollama (true) or not (false).
 * detectProvider is synchronous and called from many places, so the probe
 * runs once per URL at connect time (identifyOllamaServer) and its answer
 * is read from here.
 */
const ollamaProbeResults = new Map<string, boolean>();

/** Hosts that are never Ollama, so are never probed. */
const KNOWN_CLOUD_HOST =
  /(?:^|\.)(?:openai\.com|azure\.com|anthropic\.com|googleapis\.com|amazonaws\.com|mistral\.ai|together\.xyz|deepseek\.com|x\.ai)$/i;

/**
 * Ask a server whose URL no rule recognizes whether it is Ollama. An Ollama
 * server on another port, or one reached through a proxy, matched no rule and
 * was driven as generic OpenAI, losing its native handling (the real context
 * window, num_ctx, seeds, in-stream errors). Ollama answers `GET /api/version`
 * with `{"version": "..."}`; OpenAI-compatible servers (LM Studio, vLLM,
 * llama.cpp) answer 404. Runs only when the provider is `auto`, once per URL,
 * with a 1 s timeout; any failure means "not Ollama".
 */
export async function identifyOllamaServer(baseUrl: string, provider: string): Promise<void> {
  if (provider !== 'auto' || detectProvider(baseUrl, 'auto') !== 'openai') return;
  const root = ollamaApiRoot(baseUrl);
  if (ollamaProbeResults.has(root)) return;
  let host = '';
  try {
    host = new URL(root).hostname;
  } catch {
    return;
  }
  if (KNOWN_CLOUD_HOST.test(host)) return;
  let isOllama = false;
  try {
    const resp = await fetch(`${root}/api/version`, { signal: AbortSignal.timeout(1000) });
    if (resp.ok) {
      const body = (await resp.json()) as { version?: unknown };
      isOllama = typeof body?.version === 'string';
    }
  } catch {
    // unreachable or not JSON: not Ollama, as far as we can tell
  }
  ollamaProbeResults.set(root, isOllama);
}

/** Test seam: forget probe results. */
export function __resetOllamaProbesForTests(): void {
  ollamaProbeResults.clear();
}

/** Determine which backend provider to use based on URL and explicit setting. */
export function detectProvider(
  baseUrl: string,
  provider:
    | 'auto'
    | 'ollama'
    | 'anthropic'
    | 'openai'
    | 'kickstand'
    | 'openrouter'
    | 'groq'
    | 'fireworks'
    | 'gemini'
    | 'copilot'
    | 'bedrock'
    | 'openai-compat',
):
  | 'ollama'
  | 'anthropic'
  | 'openai'
  | 'kickstand'
  | 'openrouter'
  | 'groq'
  | 'fireworks'
  | 'gemini'
  | 'copilot'
  | 'bedrock'
  | 'openai-compat' {
  if (provider !== 'auto') return provider;
  if (isLocalOllama(baseUrl)) return 'ollama';
  if (isAnthropic(baseUrl)) return 'anthropic';
  if (isKickstand(baseUrl)) return 'kickstand';
  if (isOpenRouter(baseUrl)) return 'openrouter';
  if (isGroq(baseUrl)) return 'groq';
  if (isFireworks(baseUrl)) return 'fireworks';
  if (isGemini(baseUrl)) return 'gemini';
  if (/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com/i.test(baseUrl)) return 'bedrock';
  // Ollama on another machine (its port) or one the probe identified.
  if (onOllamaPort(baseUrl) || ollamaProbeResults.get(ollamaApiRoot(baseUrl))) return 'ollama';
  return 'openai';
}

/**
 * The `/v1` API root for an OpenAI-compatible base URL.
 *
 * The chat URL was built as `${baseUrl}/v1/chat/completions` unconditionally, so
 * a user who pasted the endpoint their provider documents — most of them end in
 * `/v1`, e.g. `https://bedrock-mantle.us-gov-west-1.api.aws/v1` — silently got
 * `/v1/v1/chat/completions` and a 404 that looks like the host being wrong.
 *
 * Accepts either form and normalizes: a trailing slash and an existing `/v1`
 * suffix are both absorbed.
 */
export function openAiApiRoot(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** True when a URL's host is this machine (localhost, 127.x, ::1, 0.0.0.0). */
export function isLoopbackUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return (
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      hostname === '0.0.0.0' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
    );
  } catch {
    return false;
  }
}

/**
 * True for an OpenAI-compatible server on this machine — vLLM, LM Studio,
 * llama.cpp on loopback. Self-hosted models are often small, so these get the
 * same prompt-size and tool-count limits as local Ollama. A server elsewhere
 * on the network is not included: locality is the only signal we have, and a
 * remote box is as likely to serve a large model as a cloud API is.
 */
export function isLocalOpenAiCompatible(baseUrl: string, provider: Parameters<typeof detectProvider>[1]): boolean {
  const p = detectProvider(baseUrl, provider);
  return (p === 'openai-compat' || p === 'openai') && isLoopbackUrl(baseUrl);
}

/**
 * Read a model's context window from an OpenAI-style `/v1/models` response.
 * The field is not standard: vLLM reports `max_model_len` (the server's real
 * `--max-model-len` limit), Kickstand / together.ai / OpenRouter report
 * `context_length`. Returns null when the model or the field is absent.
 * llama.cpp's `meta.n_ctx_train` is deliberately ignored — it is the training
 * context, not what the server was started with.
 */
export function contextLengthFromModelsList(data: unknown, model: string): number | null {
  const list = (data as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) return null;
  const entry = list.find((m) => (m as { id?: unknown })?.id === model) as Record<string, unknown> | undefined;
  if (!entry) return null;
  for (const key of ['max_model_len', 'context_length', 'context_window']) {
    const v = entry[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

/** Map a resolved provider identifier to a user-facing display label. */
export function providerDisplayLabel(provider: ReturnType<typeof detectProvider>): string {
  switch (provider) {
    case 'ollama':
      return 'Ollama';
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
    case 'openai-compat':
      return 'OpenAI-compatible';
    case 'kickstand':
      return 'Kickstand';
    case 'openrouter':
      return 'OpenRouter';
    case 'groq':
      return 'Groq';
    case 'fireworks':
      return 'Fireworks';
    case 'bedrock':
      return 'AWS Bedrock';
    case 'gemini':
      return 'Gemini';
    case 'copilot':
      return 'GitHub Copilot';
  }
}
