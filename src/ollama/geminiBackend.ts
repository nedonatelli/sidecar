import { OpenAIBackend } from './openaiBackend.js';
import { RateLimitStore } from './rateLimitState.js';
import { sidecarFetch } from './sidecarFetch.js';

/**
 * Google Gemini backend via the OpenAI-compatible endpoint.
 *
 * Gemini exposes a drop-in /chat/completions surface at
 * generativelanguage.googleapis.com/v1beta/openai — same wire format as OpenAI,
 * same Bearer-token auth. No custom headers or body fields required.
 * A thin subclass is enough; all stream parsing reuses OpenAIBackend.
 *
 * Configure the profile with:
 *   baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai'
 *   apiKey:  your Google AI Studio key
 *   model:   'gemini-3.8-flash' | ...
 */

/**
 * The OpenAI-compatible root for a Gemini base URL. SideCar's own Gemini
 * profile shipped as `https://generativelanguage.googleapis.com/openai`,
 * missing the `/v1beta` segment, so every request from it went to a path
 * that does not exist. Saved settings still hold that URL, so the bare host
 * and the old `/openai` form are mapped to `/v1beta/openai`; any other path
 * (a proxy, a future version) is used as given.
 */
/** True when `baseUrl` is Google's own Gemini host, not a gateway in front of it. */
function isGoogleGemini(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

export function geminiApiRoot(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return /^https?:\/\/generativelanguage\.googleapis\.com(?:\/openai)?$/i.test(trimmed)
    ? 'https://generativelanguage.googleapis.com/v1beta/openai'
    : trimmed;
}

export class GeminiBackend extends OpenAIBackend {
  constructor(baseUrl: string, apiKey: string, rateLimits: RateLimitStore = new RateLimitStore()) {
    super(geminiApiRoot(baseUrl), apiKey, rateLimits);
  }

  // Google's OpenAI-compatible endpoint lives at /v1beta/openai/chat/completions,
  // not /v1beta/openai/v1/chat/completions — override to drop the extra /v1.
  protected override get chatUrl(): string {
    return `${this.baseUrl}/chat/completions`;
  }

  protected override get modelsUrl(): string {
    return `${this.baseUrl}/models`;
  }

  /** Google's OpenAI-compatible `/models` reports no context window, so there is nothing to ask (#558). */
  override async contextWindowFromModels(): Promise<number | null> {
    return null;
  }

  /**
   * List models available for the current API key. Google's own endpoint is
   * used only when the base URL is Google's: behind a gateway (LiteLLM, a
   * company proxy) the configured key is the gateway's, so the list comes from
   * the gateway's OpenAI-style `/models` and the key never goes to Google. The
   * key travels in a header, not the URL, where proxies and logs keep it.
   */
  async listModels(): Promise<{ id: string; owned_by?: string }[]> {
    if (!isGoogleGemini(this.baseUrl)) {
      try {
        return await super.listModels();
      } catch {
        return GEMINI_DEFAULT_MODELS.map((id) => ({ id, owned_by: 'google' }));
      }
    }
    try {
      const resp = await sidecarFetch('https://generativelanguage.googleapis.com/v1beta/models', {
        method: 'GET',
        headers: { 'x-goog-api-key': this.apiKey },
      });
      if (!resp.ok) return GEMINI_DEFAULT_MODELS.map((id) => ({ id, owned_by: 'google' }));
      const json = (await resp.json()) as { models?: Array<{ name: string; supportedGenerationMethods?: string[] }> };
      if (!json.models) return GEMINI_DEFAULT_MODELS.map((id) => ({ id, owned_by: 'google' }));
      return json.models
        .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
        .map((m) => ({ id: m.name.replace('models/', ''), owned_by: 'google' }))
        .filter((m) => m.id.startsWith('gemini'));
    } catch {
      return GEMINI_DEFAULT_MODELS.map((id) => ({ id, owned_by: 'google' }));
    }
  }
}

/**
 * Fallback model list when the API key isn't available at startup. Every
 * entry here used to be shut down or preview-only: Google shut down
 * gemini-2.0-flash on 2026-06-01 and recommends gemini-3.8-flash (GA,
 * 1,048,576-token context, function calling), so a model picked from this
 * list couldn't answer. List only models Google currently serves.
 */
export const GEMINI_DEFAULT_MODELS = ['gemini-3.8-flash'];
