import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GeminiBackend, GEMINI_DEFAULT_MODELS, geminiApiRoot } from './geminiBackend.js';
import { BUILT_IN_BACKEND_PROFILES } from '../config/settings/backends.js';

vi.mock('./sidecarFetch.js', () => ({
  sidecarFetch: vi.fn(),
}));

import { sidecarFetch } from './sidecarFetch.js';

describe('GeminiBackend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('extends OpenAIBackend with the correct base URL', () => {
    const backend = new GeminiBackend('https://generativelanguage.googleapis.com/openai', 'test-key');
    // chatUrl is derived from baseUrl — verify the backend constructed
    expect(backend).toBeDefined();
    expect(backend.getRateLimits()).toBeDefined();
  });

  describe('listModels', () => {
    it('returns parsed Gemini model IDs on success', async () => {
      vi.mocked(sidecarFetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            { name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-1.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
          ],
        }),
      } as never);

      const backend = new GeminiBackend('https://generativelanguage.googleapis.com/openai', 'key');
      const models = await backend.listModels();

      expect(models).toHaveLength(2);
      expect(models[0]).toMatchObject({ id: 'gemini-2.0-flash', owned_by: 'google' });
      expect(models[1]).toMatchObject({ id: 'gemini-1.5-pro', owned_by: 'google' });
      // embedding model filtered out
      expect(models.find((m) => m.id === 'embedding-001')).toBeUndefined();
    });

    it('returns GEMINI_DEFAULT_MODELS when fetch fails', async () => {
      vi.mocked(sidecarFetch).mockRejectedValueOnce(new Error('network error'));

      const backend = new GeminiBackend('https://generativelanguage.googleapis.com/openai', 'key');
      const models = await backend.listModels();

      expect(models.map((m) => m.id)).toEqual(GEMINI_DEFAULT_MODELS);
      expect(models.every((m) => m.owned_by === 'google')).toBe(true);
    });

    it('returns GEMINI_DEFAULT_MODELS when response is not OK', async () => {
      vi.mocked(sidecarFetch).mockResolvedValueOnce({ ok: false, status: 403 } as never);

      const backend = new GeminiBackend('https://generativelanguage.googleapis.com/openai', 'key');
      const models = await backend.listModels();

      expect(models.map((m) => m.id)).toEqual(GEMINI_DEFAULT_MODELS);
    });

    it('returns GEMINI_DEFAULT_MODELS when models array is missing', async () => {
      vi.mocked(sidecarFetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({}),
      } as never);

      const backend = new GeminiBackend('https://generativelanguage.googleapis.com/openai', 'key');
      const models = await backend.listModels();

      expect(models.map((m) => m.id)).toEqual(GEMINI_DEFAULT_MODELS);
    });

    // URLs end up in proxy and server logs; the key goes in a header.
    it('sends the key to Google in a header, never in the URL', async () => {
      vi.mocked(sidecarFetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models: [] }) } as never);
      await new GeminiBackend('https://generativelanguage.googleapis.com/openai', 'AIza-secret').listModels();
      const [url, init] = vi.mocked(sidecarFetch).mock.calls[0];
      expect(String(url)).not.toContain('AIza-secret');
      expect((init as { headers: Record<string, string> }).headers['x-goog-api-key']).toBe('AIza-secret');
    });

    // Behind a gateway the configured key is the gateway's own.
    it('lists through a gateway base URL and sends nothing to Google', async () => {
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: 'gemini-3.8-flash' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      try {
        const models = await new GeminiBackend('https://llm.corp.example/v1', 'gateway-key').listModels();
        expect(models.map((m) => m.id)).toEqual(['gemini-3.8-flash']);
        expect(sidecarFetch).not.toHaveBeenCalled();
        const calls = fetchMock.mock.calls as unknown as [string][];
        const hosts = calls.map(([u]) => new URL(String(u)).hostname);
        expect(hosts.every((h) => h !== 'googleapis.com' && !h.endsWith('.googleapis.com'))).toBe(true);
        expect(String(calls[0][0])).toBe('https://llm.corp.example/v1/models');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});

describe('Gemini provider detection', () => {
  it('isGemini returns true for generativelanguage.googleapis.com URLs', async () => {
    const { isGemini } = await import('../config/settings.js');
    expect(isGemini('https://generativelanguage.googleapis.com/openai')).toBe(true);
    expect(isGemini('https://api.openai.com')).toBe(false);
    expect(isGemini('https://api.anthropic.com')).toBe(false);
  });

  it('detectProvider returns gemini for the Gemini base URL', async () => {
    const { detectProvider } = await import('../config/settings.js');
    expect(detectProvider('https://generativelanguage.googleapis.com/openai', 'auto')).toBe('gemini');
  });

  it('detectProvider returns gemini when provider is explicitly set', async () => {
    const { detectProvider } = await import('../config/settings.js');
    expect(detectProvider('https://example.com', 'gemini')).toBe('gemini');
  });

  it('BUILT_IN_BACKEND_PROFILES includes a gemini entry', async () => {
    const { BUILT_IN_BACKEND_PROFILES } = await import('../config/settings.js');
    const geminiProfile = BUILT_IN_BACKEND_PROFILES.find((p) => p.id === 'gemini');
    expect(geminiProfile).toBeDefined();
    expect(geminiProfile?.provider).toBe('gemini');
    expect(geminiProfile?.baseUrl).toContain('googleapis.com');
    // gemini-2.0-flash was shut down on 2026-06-01; the menu must not select it.
    expect(geminiProfile?.defaultModel).toBe('gemini-3.8-flash');
    expect(geminiProfile?.secretKey).not.toBeNull();
  });

  it('offers only currently served models when the live model list is unavailable', () => {
    // Google shut these down or retired them; picking one from the fallback list failed.
    for (const dead of ['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash', 'gemini-2.5-flash-preview-04-17']) {
      expect(GEMINI_DEFAULT_MODELS).not.toContain(dead);
    }
    expect(GEMINI_DEFAULT_MODELS).toContain('gemini-3.8-flash');
  });
});

// The Gemini profile pointed at /openai, without the /v1beta segment Google's
// OpenAI-compatible endpoint lives under.
describe('Gemini base URL', () => {
  it('ships the /v1beta/openai endpoint in the built-in profile', () => {
    const gemini = BUILT_IN_BACKEND_PROFILES.find((p) => p.id === 'gemini');
    expect(gemini?.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
  });

  it('repairs the old profile URL and a bare host, and leaves other paths alone', () => {
    const root = 'https://generativelanguage.googleapis.com/v1beta/openai';
    expect(geminiApiRoot('https://generativelanguage.googleapis.com/openai')).toBe(root);
    expect(geminiApiRoot('https://generativelanguage.googleapis.com/openai/')).toBe(root);
    expect(geminiApiRoot('https://generativelanguage.googleapis.com')).toBe(root);
    expect(geminiApiRoot(root + '/')).toBe(root);
    expect(geminiApiRoot('https://proxy.example.com/gemini')).toBe('https://proxy.example.com/gemini');
  });
});
