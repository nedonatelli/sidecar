import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SideCarClient } from './client.js';
import { __resetNumCtxProbesForTests } from './ollamaBackend.js';
import { OpenAIBackend } from './openaiBackend.js';

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

describe('SideCarClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    __resetNumCtxProbesForTests();
    OpenAIBackend.__resetContextWindowsForTests();
  });

  describe('constructor defaults', () => {
    it('uses default base URL (local Ollama)', () => {
      const client = new SideCarClient('test-model');
      expect(client.isLocalOllama()).toBe(true);
    });

    it('accepts custom base URL', () => {
      const client = new SideCarClient('model', 'https://api.anthropic.com');
      expect(client.isLocalOllama()).toBe(false);
    });
  });

  describe('backend selection', () => {
    it('uses Ollama backend for local URL (posts to /api/chat)', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test-model',
          message: { role: 'assistant', content: 'hello' },
          done: true,
        }),
      });

      await client.complete([{ role: 'user', content: 'hi' }]);

      const url = mockFetch.mock.calls[0][0];
      expect(url).toContain('/api/chat');
      const headers = mockFetch.mock.calls[0][1].headers;
      expect(headers['anthropic-version']).toBeUndefined();
    });

    it('uses Anthropic backend for remote URL (posts to /v1/messages)', async () => {
      const client = new SideCarClient('claude-sonnet', 'https://api.anthropic.com', 'sk-test');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'hello' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      });

      await client.complete([{ role: 'user', content: 'hi' }]);

      const url = mockFetch.mock.calls[0][0];
      expect(url).toContain('/v1/messages');
      const headers = mockFetch.mock.calls[0][1].headers;
      expect(headers['x-api-key']).toBe('sk-test');
      expect(headers['anthropic-version']).toBe('2023-06-01');
    });

    it('switches backend when updateConnection changes URL', async () => {
      const client = new SideCarClient('model');
      expect(client.isLocalOllama()).toBe(true);

      client.updateConnection('https://api.anthropic.com', 'sk-test');
      expect(client.isLocalOllama()).toBe(false);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'hello' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      });

      await client.complete([{ role: 'user', content: 'hi' }]);

      const url = mockFetch.mock.calls[0][0];
      expect(url).toContain('/v1/messages');
    });
  });

  describe('complete (Ollama backend)', () => {
    it('returns text from Ollama response', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test-model',
          message: { role: 'assistant', content: 'The answer is 42.' },
          done: true,
        }),
      });

      const result = await client.complete([{ role: 'user', content: 'What is the answer?' }]);
      expect(result).toBe('The answer is 42.');
    });

    it('throws on non-ok response', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValue({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        headers: new Headers(),
        text: async () => 'bad request',
      });

      await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toThrow('Ollama request failed: 400');
    });
  });

  describe('complete (Anthropic backend)', () => {
    it('returns text from Anthropic response', async () => {
      const client = new SideCarClient('claude-sonnet', 'https://api.anthropic.com', 'sk-test');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'The answer is 42.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      });

      const result = await client.complete([{ role: 'user', content: 'What is the answer?' }]);
      expect(result).toBe('The answer is 42.');
    });
  });

  describe('listInstalledModels (Bedrock)', () => {
    // apiKey makes the backend use bearer auth, so the control-plane query skips
    // SigV4/credential resolution and just hits our mocked fetch.
    const bedrockClient = () =>
      new SideCarClient(
        'us.anthropic.claude-sonnet-4-20250514-v1:0',
        'https://bedrock-runtime.us-east-1.amazonaws.com',
        'BEDROCK-KEY',
      );

    it('queries the control plane and returns the live Anthropic model list, filtering out non-Anthropic', async () => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url.includes('/inference-profiles')) {
          return {
            ok: true,
            json: async () => ({
              inferenceProfileSummaries: [
                { inferenceProfileId: 'us.anthropic.claude-sonnet-4-20250514-v1:0' },
                { inferenceProfileId: 'us.amazon.nova-pro-v1:0' }, // not Anthropic
              ],
            }),
          };
        }
        if (url.includes('/foundation-models')) {
          return {
            ok: true,
            json: async () => ({
              modelSummaries: [
                {
                  modelId: 'anthropic.claude-3-5-haiku-20241022-v1:0',
                  providerName: 'Anthropic',
                  inferenceTypesSupported: ['ON_DEMAND'],
                  outputModalities: ['TEXT'],
                },
                {
                  modelId: 'meta.llama3-70b-instruct-v1:0',
                  providerName: 'Meta',
                  inferenceTypesSupported: ['ON_DEMAND'],
                  outputModalities: ['TEXT'],
                },
              ],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      });

      const names = (await bedrockClient().listInstalledModels()).map((m) => m.name);
      expect(names).toContain('us.anthropic.claude-sonnet-4-20250514-v1:0');
      expect(names).toContain('anthropic.claude-3-5-haiku-20241022-v1:0');
      expect(names).not.toContain('us.amazon.nova-pro-v1:0');
      expect(names).not.toContain('meta.llama3-70b-instruct-v1:0');
    });

    it('falls back to a static list when the control plane denies the request', async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
      const models = await bedrockClient().listInstalledModels();
      expect(models.length).toBeGreaterThan(0);
      expect(models.some((m) => m.name.includes('claude'))).toBe(true);
    });
  });

  describe('updateModel', () => {
    it('changes the model used in requests', async () => {
      const client = new SideCarClient('test-model');
      client.updateModel('new-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'new-model',
          message: { role: 'assistant', content: 'hello' },
          done: true,
        }),
      });

      await client.complete([{ role: 'user', content: 'hi' }]);

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.model).toBe('new-model');
    });
  });

  describe('updateSystemPrompt', () => {
    it('includes system prompt in Ollama request as system message', async () => {
      const client = new SideCarClient('test-model');
      client.updateSystemPrompt('You are helpful.');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test-model',
          message: { role: 'assistant', content: 'hello' },
          done: true,
        }),
      });

      await client.complete([{ role: 'user', content: 'hi' }]);

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.messages[0]).toEqual({ role: 'system', content: 'You are helpful.' });
    });
  });

  describe('updateConnection', () => {
    it('changes base URL and API key', () => {
      const client = new SideCarClient('m');
      client.updateConnection('https://example.com', 'sk-test');
      expect(client.isLocalOllama()).toBe(false);
    });

    it('falls back to defaults when given empty strings', () => {
      const client = new SideCarClient('m', 'https://example.com');
      client.updateConnection('', '');
      expect(client.isLocalOllama()).toBe(true);
    });
  });

  describe('rate-limit store isolation', () => {
    it('gives each provider its own store so budgets do not leak across backends', () => {
      const client = new SideCarClient('claude-sonnet', 'https://api.anthropic.com', 'sk-ant');

      const anthropicStore = client.getRateLimits();
      anthropicStore.update({ tokensLimit: 200000, tokensRemaining: 7944, tokensResetSec: 617 });
      expect(anthropicStore.getSnapshot()?.tokensRemaining).toBe(7944);

      client.updateConnection('https://api.openai.com', 'sk-openai');
      const openaiStore = client.getRateLimits();

      expect(openaiStore).not.toBe(anthropicStore);
      expect(openaiStore.getSnapshot()).toBeNull();

      client.updateConnection('https://api.anthropic.com', 'sk-ant');
      const anthropicStoreAgain = client.getRateLimits();
      expect(anthropicStoreAgain).toBe(anthropicStore);
      expect(anthropicStoreAgain.getSnapshot()?.tokensRemaining).toBe(7944);
    });
  });

  describe('isLocalOllama', () => {
    it('returns true for localhost:11434', () => {
      expect(new SideCarClient('m', 'http://localhost:11434').isLocalOllama()).toBe(true);
    });

    it('returns true for 127.0.0.1:11434', () => {
      expect(new SideCarClient('m', 'http://127.0.0.1:11434').isLocalOllama()).toBe(true);
    });

    it('returns false for remote URL', () => {
      expect(new SideCarClient('m', 'https://api.anthropic.com').isLocalOllama()).toBe(false);
    });
  });

  describe('completeFIM', () => {
    it('sends prefix and suffix to generate endpoint', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ response: 'completed code' }),
      });

      const result = await client.completeFIM('function hello() {', '}');
      expect(result).toBe('completed code');

      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toContain('/api/generate');
      const body = JSON.parse(opts.body);
      expect(body.prompt).toBe('function hello() {');
      expect(body.suffix).toBe('}');
    });

    it('uses override model if provided', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ response: 'code' }),
      });

      await client.completeFIM('pre', 'suf', 'other-model');

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.model).toBe('other-model');
    });
  });

  describe('backend fallback', () => {
    it('fallback configuration is part of client initialization', () => {
      // Verify the client supports fallback by initializing without error
      const client = new SideCarClient('test-model', 'http://localhost:11434', 'ollama');
      expect(client.getModel()).toBe('test-model');
      // Fallback logic is tested implicitly through complete() and streamChat() error handling
    });

    it('resets consecutive failure counter on successful request', async () => {
      const client = new SideCarClient('test-model');

      // First request fails
      mockFetch.mockRejectedValueOnce(new Error('Network error'));
      await expect(client.complete([{ role: 'user', content: 'test' }])).rejects.toThrow();

      // Second request succeeds — counter resets
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test-model',
          message: { role: 'assistant', content: 'OK' },
          done: true,
        }),
      });

      const result = await client.complete([{ role: 'user', content: 'test' }]);
      expect(result).toBe('OK');
    });
  });

  describe('getModelContextLength', () => {
    it('returns null for non-Ollama providers', async () => {
      const client = new SideCarClient('test-model', 'https://api.anthropic.com', 'sk-test');
      const result = await client.getModelContextLength();
      expect(result).toBeNull();
    });

    it('extracts num_ctx from model parameters', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          parameters: 'num_ctx 32768\ntemperature 0.8',
          model_info: {},
        }),
      });
      const result = await client.getModelContextLength();
      expect(result).toBe(32768);
    });

    it('falls back to model_info context_length, floored at 32768', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model_info: { 'llama.context_length': 8192 },
        }),
      });
      const result = await client.getModelContextLength();
      expect(result).toBe(32_768);
    });

    it('preserves model_info context_length above the floor', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model_info: { 'llama.context_length': 131_072 },
        }),
      });
      const result = await client.getModelContextLength();
      expect(result).toBe(131_072);
    });

    // #420: the pinned window is what Ollama runs with; budgeting to the
    // /api/show window overflowed it and Ollama cut the front of the prompt.
    it('returns the pinned SIDECAR_OLLAMA_NUM_CTX window, not the /api/show one', async () => {
      vi.stubEnv('SIDECAR_OLLAMA_NUM_CTX', '8192');
      try {
        const client = new SideCarClient('test-model');
        mockFetch.mockResolvedValue({
          ok: true,
          json: async () => ({ model_info: { 'llama.context_length': 131_072 } }),
        });
        expect(await client.getModelContextLength()).toBe(8192);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('returns 32768 when API call fails', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockRejectedValueOnce(new Error('timeout'));
      const result = await client.getModelContextLength();
      expect(result).toBe(32_768);
    });

    it('returns 32768 when response is not ok', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({ ok: false });
      const result = await client.getModelContextLength();
      expect(result).toBe(32_768);
    });

    it('returns 32768 when no context info in response', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ model_info: {} }),
      });
      const result = await client.getModelContextLength();
      expect(result).toBe(32_768);
    });

    it('reads context_length from Kickstand /v1/models', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://127.0.0.1:11435');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { id: 'other-model', context_length: 4096 },
            { id: 'qwen3-coder:30b', context_length: 32768 },
          ],
        }),
      });
      const result = await client.getModelContextLength();
      expect(result).toBe(32768);
      const url = mockFetch.mock.calls[0][0] as string;
      expect(url).toContain('/v1/models');
    });

    it('returns null for Kickstand when model is not loaded', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://127.0.0.1:11435');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: 'other-model', context_length: 4096 }] }),
      });
      const result = await client.getModelContextLength();
      expect(result).toBeNull();
    });

    it('returns null for Kickstand when context_length is missing', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://127.0.0.1:11435');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: 'qwen3-coder:30b' }] }),
      });
      const result = await client.getModelContextLength();
      expect(result).toBeNull();
    });

    it("reads vLLM's max_model_len from /v1/models on a self-hosted OpenAI-compatible server", async () => {
      // A HuggingFace-ID model name is never in the lookup table; without the
      // probe the window was unknown and runs overran --max-model-len.
      const client = new SideCarClient('Qwen/Qwen2.5-Coder-32B-Instruct', 'http://localhost:8000/v1', 'sk-local');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: 'Qwen/Qwen2.5-Coder-32B-Instruct', max_model_len: 32768 }] }),
      });
      expect(await client.getModelContextLength()).toBe(32768);
      expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:8000/v1/models');
      expect(mockFetch.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer sk-local' });
    });

    it('sends no Authorization header to a key-less server', async () => {
      const client = new SideCarClient('m', 'http://localhost:8000');
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: 'm', max_model_len: 8192 }] }) });
      expect(await client.getModelContextLength()).toBe(8192);
      expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
    });

    it('falls back to the lookup table when the server reports no window', async () => {
      const client = new SideCarClient('gpt-4o', 'http://localhost:8000');
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: 'gpt-4o' }] }) });
      expect(await client.getModelContextLength()).toBe(128_000);
    });

    // #558: remote Ollama budgeted the model's full window while the request
    // sent a capped num_ctx; the budget now reads the backend's value.
    it('remote Ollama returns the capped num_ctx the request sends', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://gpu-box:11434', undefined, 'ollama');
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ model_info: { 'qwen3moe.context_length': 262_144 } }),
      });
      const { contextCapForModel } = await import('../config/constants.js');
      expect(await client.getModelContextLength()).toBe(Math.min(262_144, contextCapForModel('qwen3-coder:30b')));
      expect(mockFetch.mock.calls[0][0]).toBe('http://gpu-box:11434/api/show');
    });

    // #558: OpenRouter, Groq and Fireworks were never asked.
    it('asks OpenRouter for the model window, once', async () => {
      const client = new SideCarClient('vendor/small-model', 'https://openrouter.ai/api/v1', 'sk-or');
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: 'vendor/small-model', context_length: 32_768 }] }),
      });
      expect(await client.getModelContextLength()).toBe(32_768);
      expect(await client.getModelContextLength()).toBe(32_768);
      expect(mockFetch).toHaveBeenCalledOnce();
      expect(mockFetch.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models');
    });

    it('does not cache a failed probe', async () => {
      const client = new SideCarClient('m', 'http://localhost:8000');
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await client.getModelContextLength();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: 'm', max_model_len: 8192 }] }) });
      expect(await client.getModelContextLength()).toBe(8192);
    });

    it("does not probe Gemini's OpenAI-compatible endpoint, which reports no window", async () => {
      const client = new SideCarClient(
        'gemini-2.5-flash',
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'key',
      );
      await client.getModelContextLength();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('does not probe the OpenAI service itself', async () => {
      const client = new SideCarClient('gpt-4o', 'https://api.openai.com', 'sk-x');
      expect(await client.getModelContextLength()).toBe(128_000);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('listInstalledModels', () => {
    it('fetches models from Ollama /api/tags', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            { name: 'llama3:latest', model: 'llama3', size: 1000, details: {} },
            { name: 'codellama:7b', model: 'codellama', size: 2000, details: {} },
          ],
        }),
      });
      const models = await client.listInstalledModels();
      expect(models).toHaveLength(2);
      expect(models[0].name).toBe('llama3:latest');
    });

    it('throws on non-ok response for Ollama', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(client.listInstalledModels()).rejects.toThrow('Failed to list models');
    });

    it('fetches models from OpenAI /v1/models for remote providers', async () => {
      const client = new SideCarClient('gpt-4', 'https://api.openai.com', 'sk-test');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { id: 'gpt-4', owned_by: 'openai' },
            { id: 'gpt-3.5-turbo', owned_by: 'openai' },
          ],
        }),
      });
      const models = await client.listInstalledModels();
      expect(models).toHaveLength(2);
      expect(models[0].name).toBe('gpt-4');
    });

    it('throws when the OpenAI endpoint fails, as the Ollama path does', async () => {
      const client = new SideCarClient('gpt-4', 'https://api.openai.com', 'sk-test');
      mockFetch.mockRejectedValueOnce(new Error('network'));
      await expect(client.listInstalledModels()).rejects.toThrow(
        'Could not connect to https://api.openai.com/v1/models: network.',
      );
    });

    it('lists Gemini models via the backend endpoint, not the Ollama /api/tags fallback', async () => {
      // Regression: gemini had no branch and fell through to /api/tags, so the
      // model picker was empty. It now delegates to GeminiBackend.listModels().
      const client = new SideCarClient(
        'gemini-2.0-flash',
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'gkey',
      );
      expect(client.getProviderType()).toBe('gemini');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            { name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-1.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
      });
      const models = await client.listInstalledModels();
      expect(models.map((m) => m.name)).toEqual(['gemini-2.0-flash', 'gemini-1.5-pro']);
      const calledUrl = String(mockFetch.mock.calls[0][0]);
      expect(calledUrl).toContain('generativelanguage.googleapis.com');
      expect(calledUrl).not.toContain('/api/tags');
    });

    it('fetches models from Kickstand /api/v1/models with context_length', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://127.0.0.1:11435');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            model_id: 'qwen3-coder:30b',
            size_bytes: 18_000_000_000,
            status: 'ready',
            context_length: 32768,
            loaded: true,
          },
          {
            model_id: 'qwen2.5-coder:7b',
            size_bytes: 4_500_000_000,
            status: 'ready',
            context_length: 131072,
            loaded: false,
          },
        ],
      });
      const models = await client.listInstalledModels();
      expect(models).toHaveLength(2);
      expect(models[0]).toMatchObject({ name: 'qwen3-coder:30b', contextLength: 32768 });
      expect(models[1]).toMatchObject({ name: 'qwen2.5-coder:7b', contextLength: 131072 });
      const url = mockFetch.mock.calls[0][0] as string;
      expect(url).toContain('/api/v1/models');
    });

    it('filters out Kickstand models whose status is not ready', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://127.0.0.1:11435');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { model_id: 'ready-model', status: 'ready', context_length: 8192 },
          { model_id: 'downloading-model', status: 'downloading', context_length: null },
        ],
      });
      const models = await client.listInstalledModels();
      expect(models).toHaveLength(1);
      expect(models[0].name).toBe('ready-model');
    });

    it('sets Kickstand contextLength to null when missing', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://127.0.0.1:11435');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [{ model_id: 'no-ctx-model', status: 'ready' }],
      });
      const models = await client.listInstalledModels();
      expect(models[0].contextLength).toBeNull();
    });
  });

  describe('listLibraryModels', () => {
    it('includes both installed and library models for Ollama', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [{ name: 'llama3:latest', model: 'llama3', size: 1000, details: {} }],
        }),
      });
      const models = await client.listLibraryModels();
      const installed = models.filter((m) => m.installed);
      const available = models.filter((m) => !m.installed);
      expect(installed).toHaveLength(1);
      expect(available.length).toBeGreaterThan(0);
    });
  });

  describe('getSystemPrompt', () => {
    it('returns empty string initially', () => {
      const client = new SideCarClient('test-model');
      expect(client.getSystemPrompt()).toBe('');
    });

    it('returns updated prompt after updateSystemPrompt', () => {
      const client = new SideCarClient('test-model');
      client.updateSystemPrompt('You are a helpful assistant');
      expect(client.getSystemPrompt()).toBe('You are a helpful assistant');
    });
  });

  describe('isOpenAI', () => {
    it('returns false for Ollama', () => {
      const client = new SideCarClient('test-model');
      expect(client.isOpenAI()).toBe(false);
    });

    it('returns true for OpenAI URL', () => {
      const client = new SideCarClient('gpt-4', 'https://api.openai.com', 'sk-test');
      expect(client.isOpenAI()).toBe(true);
    });
  });

  describe('getProviderType', () => {
    it('returns ollama for local URL', () => {
      const client = new SideCarClient('test-model');
      expect(client.getProviderType()).toBe('ollama');
    });

    it('returns anthropic for Anthropic URL', () => {
      const client = new SideCarClient('claude', 'https://api.anthropic.com', 'sk-ant');
      expect(client.getProviderType()).toBe('anthropic');
    });

    // URL sniffing matches PORTS. An Ollama server on :11435 -- the second
    // instance of every sharded SWE matrix -- was classified as Kickstand, its
    // default port, and any other non-:11434 URL as generic OpenAI: unseeded,
    // max_tokens 4096. A caller that knows the server says so.
    it('without an override, :11435 is sniffed as Kickstand and :11500 as OpenAI (the old trap)', () => {
      expect(new SideCarClient('m', 'http://127.0.0.1:11435', 'ollama').getProviderType()).toBe('kickstand');
      expect(new SideCarClient('m', 'http://127.0.0.1:11500', 'ollama').getProviderType()).toBe('openai');
    });

    it('an explicit provider wins over URL sniffing, on any port', () => {
      expect(new SideCarClient('m', 'http://127.0.0.1:11435', 'ollama', 'ollama').getProviderType()).toBe('ollama');
      expect(new SideCarClient('m', 'http://10.0.0.5:11500', 'ollama', 'ollama').getProviderType()).toBe('ollama');
    });

    it("'auto' as the override still sniffs the URL", () => {
      expect(new SideCarClient('m', 'http://127.0.0.1:11435', 'ollama', 'auto').getProviderType()).toBe('kickstand');
    });
  });

  describe('explicit Ollama on a non-default port', () => {
    it('sends the native /api/chat request with the seed, not /v1 without one', async () => {
      const prevSeed = process.env.SIDECAR_AGENT_SEED;
      process.env.SIDECAR_AGENT_SEED = '11';
      try {
        const client = new SideCarClient('m', 'http://127.0.0.1:11435', 'ollama', 'ollama');
        // The agent's path: streamChat. A cold model probes /api/show first.
        mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
        mockFetch.mockResolvedValueOnce({
          ok: true,
          body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }), releaseLock: () => {} }) },
        });
        for await (const _ of client.streamChat([{ role: 'user', content: 'hi' }])) void _;
        const chat = mockFetch.mock.calls.find(([u]) => String(u).endsWith('/chat')) as [string, { body: string }];
        expect(chat[0]).toBe('http://127.0.0.1:11435/api/chat');
        expect(JSON.parse(chat[1].body).options.seed).toBe(11);
      } finally {
        if (prevSeed === undefined) delete process.env.SIDECAR_AGENT_SEED;
        else process.env.SIDECAR_AGENT_SEED = prevSeed;
      }
    });
  });

  describe('completeFIM', () => {
    it('delegates to backend when available', async () => {
      const client = new SideCarClient('test-model');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test-model',
          response: 'completed code',
          done: true,
        }),
      });
      const result = await client.completeFIM('prefix', 'suffix');
      expect(result).toBeDefined();
    });
  });

  describe('complete error handling', () => {
    it('rethrows AbortError without counting as failure', async () => {
      const client = new SideCarClient('test-model');
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      mockFetch.mockRejectedValueOnce(abortError);
      await expect(client.complete([{ role: 'user', content: 'test' }])).rejects.toThrow('Aborted');
    });
  });

  describe('model usage log', () => {
    function stubOllamaResponse() {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test-model',
          message: { role: 'assistant', content: 'ok' },
          done: true,
        }),
      });
    }

    it('buildModelTrailers falls back to the configured model when no calls yet', () => {
      const client = new SideCarClient('qwen3-coder:30b');
      expect(client.buildModelTrailers()).toBe('X-AI-Model: qwen3-coder:30b');
    });

    it('records each complete() call in the usage log', async () => {
      const client = new SideCarClient('test-model');
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'hi' }]);
      const log = client.getModelUsageLog();
      expect(log).toHaveLength(1);
      expect(log[0].model).toBe('test-model');
      expect(log[0].role).toBe('complete');
      expect(log[0].timestamp).toBeInstanceOf(Date);
    });

    it('records each streamChat() call in the usage log', async () => {
      const client = new SideCarClient('test-model');
      // streamChat uses the backend's async generator; mock an empty SSE stream.
      // Cold model: the backend probes /api/show once for its context window
      // before the chat request (headless callers used to silently get 32K).
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: async () => ({ done: true, value: undefined }),
            releaseLock: () => {},
          }),
        },
      });
      const gen = client.streamChat([{ role: 'user', content: 'hi' }]);
      // Drain to force the generator's preamble (the usage-log entry is
      // recorded synchronously at call time, but drain anyway to be safe).
      for await (const _ of gen) {
        void _;
      }
      const log = client.getModelUsageLog();
      expect(log).toHaveLength(1);
      expect(log[0].role).toBe('chat');
    });

    it('buildModelTrailers emits one line per unique model with call counts', async () => {
      const client = new SideCarClient('test-model');
      stubOllamaResponse();
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'a' }]);
      await client.complete([{ role: 'user', content: 'b' }]);
      const trailers = client.buildModelTrailers();
      expect(trailers).toContain('X-AI-Model: test-model (complete, 2 calls)');
      // Only one model used — no count summary line.
      expect(trailers).not.toContain('X-AI-Model-Count');
    });

    it('buildModelTrailers emits Count trailer and merges roles when multiple models are used', async () => {
      const client = new SideCarClient('model-a');
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'a' }]);
      client.updateModel('model-b');
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'b' }]);
      const trailers = client.buildModelTrailers();
      expect(trailers).toContain('X-AI-Model: model-a (complete, 1 call)');
      expect(trailers).toContain('X-AI-Model: model-b (complete, 1 call)');
      expect(trailers).toContain('X-AI-Model-Count: 2');
    });

    it('clearModelUsageLog resets the log', async () => {
      const client = new SideCarClient('test-model');
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'a' }]);
      expect(client.getModelUsageLog()).toHaveLength(1);
      client.clearModelUsageLog();
      expect(client.getModelUsageLog()).toHaveLength(0);
      // After clearing, the trailer falls back to the configured model again.
      expect(client.buildModelTrailers()).toBe('X-AI-Model: test-model');
    });

    it('getModelUsageLog returns a copy (not a live reference)', async () => {
      const client = new SideCarClient('test-model');
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'a' }]);
      const snapshot = client.getModelUsageLog();
      snapshot.push({ model: 'injected', role: 'chat', timestamp: new Date() });
      expect(client.getModelUsageLog()).toHaveLength(1);
    });

    it('caps _modelUsageLog at MAX_MODEL_USAGE_LOG_ENTRIES with drop-oldest semantics ', async () => {
      // Verify the ring-buffer cap without running 1000+ real completes:
      // push entries through the public `complete()` path in a tight
      // loop with a fast-resolving stubbed fetch. Each iteration is
      // ~1ms, so the full loop finishes in ~1s.
      const cap = SideCarClient.MAX_MODEL_USAGE_LOG_ENTRIES;
      const client = new SideCarClient('model-first'); // tagged so we can confirm it got dropped
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'init' }]);

      // Fill to the cap.
      client.updateModel('model-fill');
      for (let i = 1; i < cap; i++) {
        stubOllamaResponse();
        await client.complete([{ role: 'user', content: `msg-${i}` }]);
      }
      expect(client.getModelUsageLog()).toHaveLength(cap);
      expect(client.getModelUsageLog()[0].model).toBe('model-first');

      // One more push tips us over → oldest entry falls out.
      client.updateModel('model-overflow');
      stubOllamaResponse();
      await client.complete([{ role: 'user', content: 'overflow' }]);

      const log = client.getModelUsageLog();
      expect(log).toHaveLength(cap);
      expect(log[0].model).toBe('model-fill'); // model-first fell off the front
      expect(log[log.length - 1].model).toBe('model-overflow');
    });
  });

  // mid-stream config rotation safety. The invariant under
  // test: the backend's streamChat() packs `this.model` /
  // `this.systemPrompt` / `this.baseUrl` / `this.apiKey` into the HTTP
  // request body + headers synchronously when it's first called. Once
  // fetch is in flight, a later `updateModel` / `updateConnection` /
  // `updateSystemPrompt` MUST NOT affect the request that's already on
  // the wire — rotation only takes effect for the NEXT call. If this
  // invariant broke, a user rotating mid-turn would see a half-stream
  // from model-a followed by broken model-b continuation.
  describe('mid-stream config rotation', () => {
    /** One-chunk NDJSON Ollama stream that resolves immediately. Simple
     *  enough to let us test the "request body was captured at call time"
     *  invariant without orchestrating chunk-level timing. */
    function makeOllamaStream(model: string, content: string): unknown {
      const chunk = JSON.stringify({
        model,
        message: { role: 'assistant', content },
        done: true,
      });
      const bytes = new TextEncoder().encode(chunk + '\n');
      let delivered = false;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (delivered) return { done: true, value: undefined };
              delivered = true;
              return { done: false, value: bytes };
            },
            releaseLock: () => {},
          }),
        },
      };
    }

    it('updateModel after the stream starts does NOT retarget the in-flight request', async () => {
      const client = new SideCarClient('model-a');
      // Cold model: one /api/show context probe precedes the chat request.
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce(makeOllamaStream('model-a', 'hi'));

      const gen = client.streamChat([{ role: 'user', content: 'hello' }]);
      // Pull the first value — this forces the generator to execute up
      // to its first yield, which means the backend's fetch() has been
      // issued with the body it's going to carry for this whole stream.
      await gen.next();

      // Rotation lands AFTER the request was sent. The still-active
      // stream keeps draining the model-a response.
      client.updateModel('model-b');
      for await (const _ of gen) void _;

      const chatCalls = mockFetch.mock.calls.filter((c) => String(c[0]).includes('/api/chat'));
      expect(chatCalls).toHaveLength(1);
      const body = JSON.parse((chatCalls[0][1] as { body: string }).body);
      expect(body.model).toBe('model-a');

      // The NEXT call picks up the rotated model — a different model, so it
      // gets its own cold-model context probe before the chat.
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce(makeOllamaStream('model-b', 'ok'));
      const gen2 = client.streamChat([{ role: 'user', content: 'follow' }]);
      for await (const _ of gen2) void _;
      const chatCalls2 = mockFetch.mock.calls.filter((c) => String(c[0]).includes('/api/chat'));
      const body2 = JSON.parse((chatCalls2[1][1] as { body: string }).body);
      expect(body2.model).toBe('model-b');
    });

    it('updateSystemPrompt mid-stream does NOT retarget the in-flight stream', async () => {
      // A pinned window, so the backend sends no /api/show probe and the
      // chat request is the first fetch.
      vi.stubEnv('SIDECAR_OLLAMA_NUM_CTX', '32768');
      const client = new SideCarClient('model-a');
      client.updateSystemPrompt('prompt-one');
      mockFetch.mockResolvedValueOnce(makeOllamaStream('model-a', 'hi'));

      const gen = client.streamChat([{ role: 'user', content: 'hello' }]);
      await gen.next();
      client.updateSystemPrompt('prompt-two');
      for await (const _ of gen) void _;

      const body = JSON.parse((mockFetch.mock.calls[0][1] as { body: string }).body);
      // Ollama prepends the system prompt as the first message in the
      // messages array (role: 'system'). Pin the exact shape so the
      // test doesn't silently pass on absence.
      expect(body.messages[0]).toEqual({ role: 'system', content: 'prompt-one' });
      vi.unstubAllEnvs();
    });

    it('updateConnection mid-stream does NOT swap the in-flight backend', async () => {
      // A pinned window, so the backend sends no /api/show probe and the
      // chat request is the first fetch.
      vi.stubEnv('SIDECAR_OLLAMA_NUM_CTX', '32768');
      const client = new SideCarClient('model-a');
      mockFetch.mockResolvedValueOnce(makeOllamaStream('model-a', 'hi'));

      const gen = client.streamChat([{ role: 'user', content: 'hello' }]);
      await gen.next();

      // Rotate to a different backend family (Anthropic). The in-flight
      // stream is already targeted at Ollama and must complete there.
      client.updateConnection('https://api.anthropic.com', 'sk-rotated');
      for await (const _ of gen) void _;

      const firstUrl = mockFetch.mock.calls[0][0] as string;
      expect(firstUrl).toContain('/api/chat');
      expect(firstUrl).not.toContain('anthropic.com');

      // The next call hits the newly-configured backend.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      });
      await client.complete([{ role: 'user', content: 'follow' }]);
      const secondUrl = mockFetch.mock.calls[1][0] as string;
      expect(secondUrl).toContain('api.anthropic.com');
      expect(secondUrl).toContain('/v1/messages');
      const secondHeaders = (mockFetch.mock.calls[1][1] as { headers: Record<string, string> }).headers;
      expect(secondHeaders['x-api-key']).toBe('sk-rotated');
      vi.unstubAllEnvs();
    });

    it('API key rotation mid-stream does not alter the request already on the wire', async () => {
      const client = new SideCarClient('claude-sonnet', 'https://api.anthropic.com', 'sk-original');

      // Minimal Anthropic SSE response — just enough frames for the
      // stream to close cleanly.
      const frames = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet","usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ];
      const encoder = new TextEncoder();
      let idx = 0;
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (idx >= frames.length) return { done: true, value: undefined };
              const frame = frames[idx++];
              return { done: false, value: encoder.encode(frame) };
            },
            releaseLock: () => {},
          }),
        },
      });

      const gen = client.streamChat([{ role: 'user', content: 'hi' }]);
      await gen.next();
      client.updateConnection('https://api.anthropic.com', 'sk-rotated');
      for await (const _ of gen) void _;

      // The first (and only) fetch that happened carries the ORIGINAL
      // key. Rotation can't reach back and rewrite a sent header.
      const firstHeaders = (mockFetch.mock.calls[0][1] as { headers: Record<string, string> }).headers;
      expect(firstHeaders['x-api-key']).toBe('sk-original');
    });
  });

  // native OAI-compat-to-Ollama fallback inside streamChat /
  // complete. When the OpenAI-profile backend is actually pointed at
  // an Ollama host and the /v1/chat/completions layer glitches, the
  // client's retry layer hands off to Ollama's native /api/chat
  // BEFORE the circuit breaker counts this as a provider failure.
  describe('native OAI-compat → Ollama fallback', () => {
    it('retries against /api/chat when the OAI-compat layer glitches and the host probes as Ollama', async () => {
      // Use a URL that `detectProvider('auto')` routes to OpenAI
      // (anything not matching localhost:11434 / anthropic.com /
      // kickstand / etc.). Simulates a user configuring the OpenAI
      // profile pointed at an Ollama host on a custom port — a real
      // test-setup scenario where this fallback is valuable.
      const client = new SideCarClient('qwen3-coder:30b', 'http://10.0.0.5:1234', 'sk-test');

      // Request 1: /v1/chat/completions → 200 with an empty body
      // (a real symptom of the OAI-compat layer glitching —
      // fetchWithRetry doesn't retry 200s, so this hits our
      // matches() regex for "empty response body" cleanly without
      // consuming mocks via backoff retries).
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: null,
      });
      // Request 2: /api/tags probe → 200 with Ollama-shaped body
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ models: [{ name: 'qwen3-coder:30b' }] }),
      });
      // Request 3: /api/show → the Ollama backend's cold-model context probe.
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      // Request 4: /api/chat → one Ollama NDJSON line, done
      const ndjson = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode(
              JSON.stringify({
                model: 'qwen3-coder:30b',
                message: { role: 'assistant', content: 'from-native' },
                done: true,
              }) + '\n',
            ),
          );
          controller.close();
        },
      });
      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjson });

      const events: Array<{ type: string; text?: string; message?: string }> = [];
      for await (const ev of client.streamChat([{ role: 'user', content: 'hi' }])) {
        events.push(ev as { type: string });
      }

      // The fallback warning surfaces to the user as a stream
      // event so they can tell the retry happened.
      const warning = events.find((e) => e.type === 'warning');
      expect(warning).toBeDefined();
      expect(warning!.message).toMatch(/native protocol/i);

      // And the retry result lands — text came from the native
      // /api/chat call.
      const text = events.find((e) => e.type === 'text');
      expect(text?.text).toBe('from-native');

      // Four fetches: OAI-compat (failed) + /api/tags probe + the Ollama
      // backend's cold-model context probe + native /api/chat.
      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(mockFetch.mock.calls[0][0]).toContain('/v1/chat/completions');
      expect(mockFetch.mock.calls[1][0]).toContain('/api/tags');
      expect(mockFetch.mock.calls[2][0]).toContain('/api/show');
      expect(mockFetch.mock.calls[3][0]).toContain('/api/chat');
    });

    it('does NOT retry when the /api/tags probe shows the host is not Ollama', async () => {
      const client = new SideCarClient('gpt-4o', 'http://10.0.0.5:1234', 'sk-test');

      // First OAI-compat request: empty-body "glitch" that matches
      // our regex but doesn't trigger fetchWithRetry backoffs.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: null,
      });
      // Probe: 404 (not Ollama).
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });

      let threw: Error | null = null;
      try {
        for await (const _ of client.streamChat([{ role: 'user', content: 'hi' }])) {
          void _;
        }
      } catch (err) {
        threw = err as Error;
      }

      // matches() returned optimistically true on the first failure
      // (probe not yet cached), so a retry was attempted — but
      // fallbackStreamChat awaits the probe and throws "declined"
      // when it confirms the host isn't Ollama. Falls through to
      // the provider-fallback layer, which has no fallback
      // profile configured, so the original "empty response body"
      // error re-surfaces.
      expect(threw).not.toBeNull();
      expect(threw!.message).toMatch(/empty response body/i);
    });

    it('does NOT fire the capability retry on abort errors', async () => {
      const client = new SideCarClient('qwen3-coder:30b', 'http://10.0.0.5:1234', 'sk-test');

      mockFetch.mockImplementationOnce(() => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return Promise.reject(err);
      });

      let threw: Error | null = null;
      try {
        for await (const _ of client.streamChat([{ role: 'user', content: 'hi' }])) {
          void _;
        }
      } catch (err) {
        threw = err as Error;
      }
      expect(threw?.name).toBe('AbortError');
      // No probe, no retry, no /api/chat attempt.
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('getBackendCapabilities exposes the active backend capability record', () => {
      // OpenAI-routed baseUrl exposes oaiCompatFallback.
      const openai = new SideCarClient('gpt-4o', 'http://10.0.0.5:1234', 'sk-test');
      const openaiCaps = openai.getBackendCapabilities();
      expect(openaiCaps?.oaiCompatFallback).toBeDefined();
      expect(openaiCaps?.lifecycle).toBeUndefined();

      // Kickstand-shaped baseUrl (port 11435) exposes lifecycle,
      // not oaiCompatFallback.
      const kick = new SideCarClient('qwen3:30b', 'http://localhost:11435', 'sk-test');
      const kickCaps = kick.getBackendCapabilities();
      expect(kickCaps?.lifecycle).toBeDefined();
      expect(kickCaps?.oaiCompatFallback).toBeUndefined();

      // Ollama (localhost:11434) has NO native capabilities — it's
      // already native, nothing to fall back to.
      const ollama = new SideCarClient('qwen3-coder:30b', 'http://localhost:11434', 'ollama');
      expect(ollama.getBackendCapabilities()).toBeUndefined();
    });
  });

  describe('routeForDispatch', () => {
    it('returns null and leaves the model untouched when no router is attached', () => {
      const client = new SideCarClient('ollama/qwen3-coder:30b', 'http://localhost:11434', 'ollama');
      const decision = client.routeForDispatch({ role: 'agent-loop' });
      expect(decision).toBeNull();
      expect(client.getModel()).toBe('ollama/qwen3-coder:30b');
    });

    it('swaps the active model when a rule matches', async () => {
      const { ModelRouter } = await import('./modelRouter.js');
      const client = new SideCarClient('ollama/qwen3-coder:30b', 'http://localhost:11434', 'ollama');
      const router = new ModelRouter([{ when: 'summarize', model: 'claude-haiku-4-5' }], 'ollama/qwen3-coder:30b');
      client.setRouter(router);

      const decision = client.routeForDispatch({ role: 'summarize' });
      expect(decision?.model).toBe('claude-haiku-4-5');
      expect(decision?.swap).toBe(true);
      expect(client.getModel()).toBe('claude-haiku-4-5');
    });

    it('does not flag swap on the first route when the decision matches the client state', async () => {
      const { ModelRouter } = await import('./modelRouter.js');
      const client = new SideCarClient('claude-sonnet-4-6', 'https://api.anthropic.com', 'sk-test');
      const router = new ModelRouter([{ when: 'chat', model: 'claude-sonnet-4-6' }], 'fallback-model');
      client.setRouter(router);

      const decision = client.routeForDispatch({ role: 'chat' });
      expect(decision?.model).toBe('claude-sonnet-4-6');
      expect(decision?.swap).toBe(false); // was already on sonnet via setInitialActiveModel
    });

    it('falls through to the router default when no rule matches', async () => {
      const { ModelRouter } = await import('./modelRouter.js');
      const client = new SideCarClient('ollama/qwen3-coder:30b', 'http://localhost:11434', 'ollama');
      const router = new ModelRouter([{ when: 'chat', model: 'chat-only' }], 'the-default');
      client.setRouter(router);

      const decision = client.routeForDispatch({ role: 'embed' });
      expect(decision?.model).toBe('the-default');
      expect(client.getModel()).toBe('the-default');
    });

    it('setRouter(null) detaches the router and reverts to static-model dispatch', async () => {
      const { ModelRouter } = await import('./modelRouter.js');
      const client = new SideCarClient('ollama/qwen3-coder:30b', 'http://localhost:11434', 'ollama');
      client.setRouter(new ModelRouter([{ when: 'chat', model: 'routed' }], 'default'));
      client.setRouter(null);
      expect(client.getRouter()).toBeNull();
      expect(client.routeForDispatch({ role: 'chat' })).toBeNull();
    });

    it('setTurnOverride(model) pins the client to that model and bypasses the router ', async () => {
      const { ModelRouter } = await import('./modelRouter.js');
      const client = new SideCarClient('claude-sonnet-4-6', 'https://api.anthropic.com', 'sk-test');
      client.setRouter(new ModelRouter([{ when: 'agent-loop', model: 'claude-sonnet-4-6' }], 'default'));

      client.setTurnOverride('claude-opus-4-6');
      expect(client.getModel()).toBe('claude-opus-4-6');
      expect(client.getTurnOverride()).toBe('claude-opus-4-6');

      // Router is bypassed — routeForDispatch returns null so callers
      // use `this.model` (the override) directly.
      expect(client.routeForDispatch({ role: 'agent-loop' })).toBeNull();

      // Clearing restores normal routing.
      client.setTurnOverride(null);
      expect(client.getTurnOverride()).toBeNull();
      const resumed = client.routeForDispatch({ role: 'agent-loop' });
      expect(resumed?.model).toBe('claude-sonnet-4-6');
    });

    it('setTurnOverride(null) restores the pre-override model so the pin does not leak to later dispatches', () => {
      // Routing off — only the stored `this.model` steers dispatches.
      // Before the fix, after pinning to opus and clearing, the client
      // would stay on opus until something else called updateModel.
      // That turned a one-turn `@opus` nudge into permanent opus for
      // FIM autocomplete, background agents, etc.
      const client = new SideCarClient('ollama/qwen3-coder:30b', 'http://localhost:11434', 'ollama');
      expect(client.getModel()).toBe('ollama/qwen3-coder:30b');

      client.setTurnOverride('claude-opus-4-6');
      expect(client.getModel()).toBe('claude-opus-4-6');

      client.setTurnOverride(null);
      expect(client.getModel()).toBe('ollama/qwen3-coder:30b');
      expect(client.getTurnOverride()).toBeNull();
    });

    it('setTurnOverride captures the pre-override model once, even on repeated sets', () => {
      const client = new SideCarClient('base-a', 'http://localhost:11434', 'ollama');
      client.setTurnOverride('override-1');
      client.setTurnOverride('override-2'); // no intervening clear
      client.setTurnOverride(null);
      // Should restore to `base-a`, not to `override-1` or `override-2`.
      expect(client.getModel()).toBe('base-a');
    });

    it('forwards completion cost to the router so budgeted rules trip their caps ', async () => {
      const { ModelRouter } = await import('./modelRouter.js');
      const { spendTracker } = await import('./spendTracker.js');
      spendTracker.reset();

      const client = new SideCarClient('claude-sonnet-4-6', 'https://api.anthropic.com', 'sk-test');
      const router = new ModelRouter(
        [{ when: 'summarize', model: 'claude-sonnet-4-6', fallbackModel: 'claude-haiku-4-5', sessionBudget: 0.01 }],
        'default',
      );
      client.setRouter(router);

      // Prime lastDecision so the charge hook knows which rule to
      // attribute spend to.
      const firstDecision = client.routeForDispatch({ role: 'summarize' });
      expect(firstDecision?.model).toBe('claude-sonnet-4-6');

      // Simulate a spend event arriving from the backend. We push
      // directly into spendTracker.record — the `complete()` path's
      // snapshot-delta hook wouldn't fire in a unit test, but the
      // streaming path's direct `chargeLastDecision(cost)` call does
      // the same attribution. Call it through the public-ish path:
      // record a spend and then trigger a route to observe downgrade.
      const cost = spendTracker.record('claude-sonnet-4-6', {
        inputTokens: 10_000,
        outputTokens: 1000,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      });
      expect(cost).toBeGreaterThan(0.01); // sonnet @ $3/$15 per 1M → ~$0.045

      // Manually drive the forwarding the same way streamChat would.
      // The test asserts the public contract: after charging, the rule
      // is over-budget and the next dispatch downgrades.
      router.recordSpend(firstDecision!.matched!, cost);

      const secondDecision = client.routeForDispatch({ role: 'summarize' });
      expect(secondDecision?.model).toBe('claude-haiku-4-5');
      expect(secondDecision?.downgraded).toBe(true);
    });
  });
});

describe('side calls and the circuit breaker (#564)', () => {
  it('failed one-shot calls do not block the next agent request', async () => {
    mockFetch.mockReset();
    const client = new SideCarClient('claude-x', 'https://api.anthropic.com', 'sk-test');
    const ok = {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'hello' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    };
    // A 400 is not retried, so the test doesn't sit through retry delays.
    mockFetch.mockImplementation(async () => new Response('boom', { status: 400 }));
    for (let i = 0; i < 6; i++) {
      await expect(client.completeWithOverrides('', [{ role: 'user', content: 'x' }])).rejects.toThrow('400');
    }
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(ok);
    await expect(client.complete([{ role: 'user', content: 'hi' }])).resolves.toBe('hello');
  });
});
