import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAIBackend, ModelListError, apiFailureMessage, outputCapFor } from './openaiBackend.js';
import { __resetEffortRefusedForTests } from './thinkingEffort.js';
import { invalidateConfigCache } from '../config/settings.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function sseBody(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const data = events.map((e) => `data: ${e}\n\n`).join('');
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        controller.enqueue(encoder.encode(data));
        sent = true;
      } else {
        controller.close();
      }
    },
  });
}

function chunk(content: string, done = false): string {
  return JSON.stringify({
    choices: [
      {
        delta: { content, role: 'assistant' },
        finish_reason: done ? 'stop' : null,
      },
    ],
  });
}

describe('OpenAIBackend', () => {
  let backend: OpenAIBackend;

  beforeEach(() => {
    backend = new OpenAIBackend('http://localhost:1234', 'test-key');
    mockFetch.mockReset();
  });

  describe('streamChat', () => {
    it('yields text events from SSE stream', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([chunk('Hello'), chunk(' world'), chunk('', true), '[DONE]']),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'Hello' });
      expect(events).toContainEqual({ type: 'text', text: ' world' });
    });

    it('handles malformed JSON in SSE events gracefully', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody(['not valid json', chunk('ok'), '[DONE]']),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'ok' });
    });

    it('handles partial SSE chunks that split across reads', async () => {
      const encoder = new TextEncoder();
      const line1 = `data: ${chunk('hello')}\n\n`;
      const line2 = `data: [DONE]\n\n`;
      const mid = Math.floor(line1.length / 2);

      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(line1.slice(0, mid)));
          controller.enqueue(encoder.encode(line1.slice(mid) + line2));
          controller.close();
        },
      });

      mockFetch.mockResolvedValueOnce({ ok: true, body });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'hello' });
    });

    it('parses <think> tags across multiple chunks', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([chunk('<think>reasoning'), chunk(' more</think>answer'), '[DONE]']),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'think' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'thinking', thinking: 'reasoning' });
      expect(events).toContainEqual({ type: 'thinking', thinking: ' more' });
      expect(events).toContainEqual({ type: 'text', text: 'answer' });
    });

    it('throws on non-ok response', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: new Headers(),
        text: async () => 'Invalid API key',
      });

      await expect(async () => {
        for await (const _event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
          // consume
        }
      }).rejects.toThrow('OpenAI API request failed: 401');
    });

    it('handles empty response body', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, body: null });

      await expect(async () => {
        for await (const _event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
          // consume
        }
      }).rejects.toThrow('empty response body');
    });

    it('accumulates incremental tool call arguments', async () => {
      const toolCallChunk = (index: number, id?: string, name?: string, args?: string) =>
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index,
                    ...(id ? { id } : {}),
                    ...(name || args
                      ? { function: { ...(name ? { name } : {}), ...(args ? { arguments: args } : {}) } }
                      : {}),
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([
          toolCallChunk(0, 'tc_1', 'read_file', ''),
          toolCallChunk(0, undefined, undefined, '{"path"'),
          toolCallChunk(0, undefined, undefined, ':"index.ts"}'),
          JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          }),
          '[DONE]',
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'read' }])) {
        events.push(event);
      }

      const toolEvent = events.find((e) => e.type === 'tool_use');
      expect(toolEvent).toBeDefined();
      if (toolEvent?.type === 'tool_use') {
        expect(toolEvent.toolUse.name).toBe('read_file');
        expect(toolEvent.toolUse.input).toEqual({ path: 'index.ts' });
      }
    });

    it('handles tool calls with malformed JSON arguments', async () => {
      const toolCallChunk = JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'tc_1', function: { name: 'read_file', arguments: '{bad json' } }],
            },
            finish_reason: null,
          },
        ],
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([
          toolCallChunk,
          JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
          '[DONE]',
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'read' }])) {
        events.push(event);
      }

      // Should still emit the tool_use with empty input rather than crashing
      const toolEvent = events.find((e) => e.type === 'tool_use');
      expect(toolEvent).toBeDefined();
      if (toolEvent?.type === 'tool_use') {
        expect(toolEvent.toolUse.name).toBe('read_file');
        expect(toolEvent.toolUse.input).toEqual({});
      }
    });

    it('flushes pending tool calls on [DONE] when no finish_reason', async () => {
      const toolCallChunk = JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'tc_1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
            },
            finish_reason: null,
          },
        ],
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([toolCallChunk, '[DONE]']),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'read' }])) {
        events.push(event);
      }

      const toolEvent = events.find((e) => e.type === 'tool_use');
      expect(toolEvent).toBeDefined();
      if (toolEvent?.type === 'tool_use') {
        expect(toolEvent.toolUse.name).toBe('read_file');
        expect(toolEvent.toolUse.input).toEqual({ path: 'a.ts' });
      }
    });

    it('handles finish_reason "length" as max_tokens stop', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([
          chunk('truncated'),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }),
          '[DONE]',
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'truncated' });
      expect(events).toContainEqual({ type: 'stop', stopReason: 'max_tokens' });
    });

    it('handles stream ending abruptly without [DONE]', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([chunk('partial')]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'partial' });
      // Not a clean finish: the loop must not read the cut-off text as an answer (#564).
      expect(events.filter((e) => e.type === 'stop')).toEqual([{ type: 'stop', stopReason: 'error' }]);
      expect(events.some((e) => e.type === 'warning')).toBe(true);
    });

    it('handles SSE lines without data prefix', async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(': comment line\n'));
          controller.enqueue(encoder.encode('event: ping\n'));
          controller.enqueue(encoder.encode(`data: ${chunk('hello')}\n\n`));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });

      mockFetch.mockResolvedValueOnce({ ok: true, body });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'hello' });
    });

    it('handles chunks with no choices array', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([
          JSON.stringify({ choices: [] }), // empty choices
          JSON.stringify({}), // no choices at all
          chunk('ok'),
          '[DONE]',
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'ok' });
    });
  });

  describe('complete', () => {
    it('returns text from non-streaming response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'The answer is 42.' } }],
        }),
      });

      const result = await backend.complete('test', '', [{ role: 'user', content: 'what?' }], 256);
      expect(result).toBe('The answer is 42.');
    });

    it('returns empty string when no choices', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ choices: [] }),
      });

      const result = await backend.complete('test', '', [{ role: 'user', content: 'hi' }], 256);
      expect(result).toBe('');
    });

    it('throws on non-ok response', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Headers(),
        text: async () => 'Rate limited',
      });

      await expect(backend.complete('test', '', [{ role: 'user', content: 'hi' }], 256)).rejects.toThrow(
        'OpenAI API request failed: 429',
      );
    });
  });

  describe('streamChat request body', () => {
    it('includes max_tokens so OpenAI does not reserve the model default against TPM', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([chunk('ok', true), '[DONE]']),
      });

      for await (const _e of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        // consume
      }

      const call = mockFetch.mock.calls[0];
      const sentBody = JSON.parse(call[1].body);
      // The 32K default: reasoning counts against it, and 4096 cut reasoning
      // models off mid-thought.
      expect(sentBody.max_tokens).toBe(32_768);
    });

    // On the official API, a cap above the model's own output limit is a 400.
    it('clamps to the model output limit on api.openai.com', async () => {
      const official = new OpenAIBackend('https://api.openai.com', 'k');
      for (const [model, key, expected] of [
        ['gpt-4o', 'max_tokens', 16_384],
        ['o3-mini', 'max_completion_tokens', 32_768],
        ['gpt-5', 'max_completion_tokens', 32_768],
        ['gpt-4-turbo', 'max_tokens', 4_096],
      ] as const) {
        mockFetch.mockResolvedValueOnce({ ok: true, body: sseBody([chunk('ok', true), '[DONE]']) });
        for await (const _e of official.streamChat(model, '', [{ role: 'user', content: 'hi' }])) {
          // consume
        }
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body)[key], model).toBe(expected);
      }
    });

    // vLLM and friends reject prompt + max_tokens past their context: one retry
    // without the cap lets the server use the room it has.
    it('retries once without a cap when a compatible server rejects it as too large', async () => {
      mockFetch.mockClear();
      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          text: async () =>
            "This model's maximum context length is 32768 tokens. However, you requested 41000 tokens (8232 in the messages, 32768 in the completion).",
        })
        .mockResolvedValueOnce({ ok: true, body: sseBody([chunk('ok', true), '[DONE]']) });
      const events = [];
      for await (const e of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) events.push(e);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).max_tokens).toBe(32_768);
      expect(JSON.parse(mockFetch.mock.calls[1][1].body)).not.toHaveProperty('max_tokens');
      expect(events.some((e) => e.type === 'text')).toBe(true);
    });

    it('sets stream_options.include_usage so the final chunk carries usage totals', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([chunk('ok', true), '[DONE]']),
      });

      for await (const _e of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        // consume
      }

      const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(sentBody.stream_options).toEqual({ include_usage: true });
    });

    it('emits a usage event when OpenAI reports one on the final chunk', async () => {
      const usageChunk = JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290 },
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([chunk('hi', true), usageChunk, '[DONE]']),
      });

      const events = [];
      for await (const event of backend.streamChat('gpt-4o', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      const usageEvent = events.find((e) => e.type === 'usage');
      expect(usageEvent).toBeDefined();
      if (usageEvent?.type === 'usage') {
        expect(usageEvent.usage.inputTokens).toBe(1234);
        expect(usageEvent.usage.outputTokens).toBe(56);
        expect(usageEvent.model).toBe('gpt-4o');
      }
    });
  });

  describe('listModels', () => {
    it('returns models from /v1/models when response is ok', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: 'gpt-4o' }, { id: 'gpt-3.5-turbo' }] }),
      });
      const models = await backend.listModels();
      expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'gpt-3.5-turbo']);
    });

    // An empty list on failure left the model picker blank with no reason.
    it('throws an auth error naming the URL when the server refuses the key', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401, statusText: 'Unauthorized' });
      const err = await backend.listModels().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ModelListError);
      expect(err).toMatchObject({
        kind: 'auth',
        message: 'http://localhost:1234/v1/models answered 401 Unauthorized. Check the API key.',
      });
    });

    it('treats 403 as an auth error too', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 403, statusText: 'Forbidden' });
      await expect(backend.listModels()).rejects.toMatchObject({ kind: 'auth' });
    });

    it('throws a connection error for any other failed status', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' });
      await expect(backend.listModels()).rejects.toMatchObject({
        kind: 'connection',
        message: 'http://localhost:1234/v1/models answered 404 Not Found.',
      });
    });

    it("reports the cause Node's fetch hides, such as an untrusted certificate", async () => {
      const cause = Object.assign(new Error('self-signed certificate in certificate chain'), {
        code: 'SELF_SIGNED_CERT_IN_CHAIN',
      });
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));
      await expect(backend.listModels()).rejects.toMatchObject({
        kind: 'connection',
        message:
          'Could not connect to http://localhost:1234/v1/models: ' +
          'self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN).',
      });
    });

    it('falls back to the error message when fetch gives no cause', async () => {
      mockFetch.mockRejectedValueOnce(new Error('network error'));
      await expect(backend.listModels()).rejects.toMatchObject({
        kind: 'connection',
        message: 'Could not connect to http://localhost:1234/v1/models: network error.',
      });
    });
  });

  // OpenAIBackend advertises an `oaiCompatFallback`
  // capability whose `matches()` returns true ONLY when (a) the
  // error looks like an OAI-compat-layer glitch (502/503/504/
  // malformed) AND (b) the host probe hasn't already ruled out
  // Ollama. `fallbackStreamChat` / `fallbackComplete` then delegate
  // to a lazy OllamaBackend constructed on the same baseUrl.
  describe('nativeCapabilities — oaiCompatFallback', () => {
    it('advertises oaiCompatFallback on every OpenAIBackend instance', () => {
      const caps = backend.nativeCapabilities();
      expect(caps.oaiCompatFallback).toBeDefined();
      expect(typeof caps.oaiCompatFallback!.matches).toBe('function');
      expect(typeof caps.oaiCompatFallback!.fallbackStreamChat).toBe('function');
      expect(typeof caps.oaiCompatFallback!.fallbackComplete).toBe('function');
    });

    it('matches() returns TRUE for 502/503/504 and malformed-response errors', () => {
      const caps = backend.nativeCapabilities();
      const { matches } = caps.oaiCompatFallback!;
      expect(matches(new Error('OpenAI API request failed: 502 Bad Gateway — upstream'))).toBe(true);
      expect(matches(new Error('OpenAI API request failed: 503 Service Unavailable'))).toBe(true);
      expect(matches(new Error('OpenAI API request failed: 504 Gateway Timeout'))).toBe(true);
      expect(matches(new Error('malformed JSON in stream response'))).toBe(true);
      expect(matches(new Error('empty response body'))).toBe(true);
    });

    it('matches() returns FALSE for auth errors and user aborts', () => {
      const caps = backend.nativeCapabilities();
      const { matches } = caps.oaiCompatFallback!;
      // Auth errors: user fault, not a retry-worthy glitch.
      expect(matches(new Error('OpenAI API request failed: 401 Unauthorized'))).toBe(false);
      expect(matches(new Error('OpenAI API request failed: 403 Forbidden'))).toBe(false);
      // AbortError name is always preserved so the user's cancel
      // cancels immediately.
      const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
      expect(matches(abortErr)).toBe(false);
    });

    it('matches() returns FALSE permanently after a failed /api/tags probe', async () => {
      const caps = backend.nativeCapabilities();
      const { matches } = caps.oaiCompatFallback!;

      // First matches() call fires the probe in the background.
      // Mock /api/tags to return 404 (non-Ollama host).
      mockFetch.mockImplementationOnce(async () => ({ ok: false, status: 404 }));
      // Optimistic TRUE on the first failure (probe result not yet
      // known).
      expect(matches(new Error('502 Bad Gateway'))).toBe(true);
      // Give the probe microtask a chance to settle.
      await new Promise((r) => setImmediate(r));
      // Now the probe result is cached as false — subsequent matches
      // stay false even for matching error shapes.
      expect(matches(new Error('502 Bad Gateway'))).toBe(false);
    });

    it('fallbackStreamChat declines when the probe says the host is not Ollama', async () => {
      const caps = backend.nativeCapabilities();
      // Force the probe to report non-Ollama.
      mockFetch.mockImplementationOnce(async () => ({ ok: false, status: 404 }));

      const gen = caps.oaiCompatFallback!.fallbackStreamChat('m', '', [{ role: 'user', content: 'hi' }]);
      let error: Error | null = null;
      try {
        for await (const _ of gen) void _;
      } catch (err) {
        error = err as Error;
      }
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/Native Ollama fallback declined/);
    });

    it('fallbackComplete throws when host is not Ollama', async () => {
      const caps = backend.nativeCapabilities();
      // Probe: not Ollama
      mockFetch.mockImplementationOnce(async () => ({ ok: false }));

      await expect(caps.oaiCompatFallback!.fallbackComplete!('model', '', [], 100)).rejects.toThrow(
        /Native Ollama fallback declined/,
      );
    });

    it('fallbackComplete delegates to OllamaBackend when probe confirms Ollama', async () => {
      const caps = backend.nativeCapabilities();
      // Probe: Ollama confirmed
      mockFetch.mockImplementationOnce(async () => ({
        ok: true,
        json: async () => ({ models: [] }),
      }));
      // Ollama /api/chat response (complete() uses /api/chat)
      mockFetch.mockImplementationOnce(async () => ({
        ok: true,
        json: async () => ({ message: { role: 'assistant', content: 'done text' }, done: true }),
      }));

      const result = await caps.oaiCompatFallback!.fallbackComplete!(
        'qwen3',
        '',
        [{ role: 'user', content: 'hi' }],
        50,
      );
      expect(result).toBe('done text');
    });

    it('fallbackStreamChat delegates to OllamaBackend when the probe confirms Ollama', async () => {
      const caps = backend.nativeCapabilities();
      // Probe returns 200 with an Ollama-shaped body.
      mockFetch.mockImplementationOnce(async () => ({
        ok: true,
        json: async () => ({ models: [{ name: 'qwen3-coder:30b' }] }),
      }));
      // The delegated OllamaBackend probes /api/show once for the model's
      // context window before issuing the chat request.
      mockFetch.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ capabilities: ['tools'] }) }));
      // Then the actual /api/chat request returns a minimal Ollama
      // NDJSON stream (one line + done).
      const ndjson = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          const chunk = JSON.stringify({
            model: 'qwen3-coder:30b',
            message: { role: 'assistant', content: 'hello' },
            done: true,
          });
          controller.enqueue(encoder.encode(chunk + '\n'));
          controller.close();
        },
      });
      mockFetch.mockImplementationOnce(async () => ({ ok: true, body: ndjson }));

      const events: Array<{ type: string; text?: string }> = [];
      for await (const ev of caps.oaiCompatFallback!.fallbackStreamChat('qwen3-coder:30b', '', [
        { role: 'user', content: 'hi' },
      ])) {
        events.push(ev as { type: string; text?: string });
      }

      // The chat request went to /api/chat (not /v1/chat/completions), after
      // the Ollama-shape probe and the cold-model context probe.
      expect(mockFetch.mock.calls.length).toBe(3);
      expect(mockFetch.mock.calls[1][0] as string).toContain('/api/show');
      expect(mockFetch.mock.calls[2][0] as string).toContain('/api/chat');
      // And we got the text event back.
      const text = events.find((e) => e.type === 'text');
      expect(text?.text).toBe('hello');
    });
  });

  // ---------------------------------------------------------------------------
  // temperature parameter — reasoning models (o1/o3/o4) reject it; GPT models require it
  // ---------------------------------------------------------------------------
  describe('temperature parameter', () => {
    const toolDef = {
      name: 'read_file',
      description: 'Read a file',
      input_schema: { type: 'object' as const, properties: { path: { type: 'string' } }, required: ['path'] },
    };

    function setupFetch() {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: sseBody([chunk('ok', true), '[DONE]']),
      });
    }

    async function captureRequestBody(model: string) {
      setupFetch();
      for await (const _e of backend.streamChat(model, '', [{ role: 'user', content: 'hi' }], undefined, [toolDef])) {
        // consume
      }
      return JSON.parse(mockFetch.mock.calls[0][1].body);
    }

    it('omits temperature for o1 (reasoning model)', async () => {
      const body = await captureRequestBody('o1');
      expect(body).not.toHaveProperty('temperature');
    });

    it('omits temperature for o1-mini', async () => {
      const body = await captureRequestBody('o1-mini');
      expect(body).not.toHaveProperty('temperature');
    });

    it('omits temperature for o3', async () => {
      const body = await captureRequestBody('o3');
      expect(body).not.toHaveProperty('temperature');
    });

    it('omits temperature for o3-mini', async () => {
      const body = await captureRequestBody('o3-mini');
      expect(body).not.toHaveProperty('temperature');
    });

    it('omits temperature for o4-mini', async () => {
      const body = await captureRequestBody('o4-mini');
      expect(body).not.toHaveProperty('temperature');
    });

    it('includes temperature for gpt-4o (standard model)', async () => {
      const body = await captureRequestBody('gpt-4o');
      expect(body).toHaveProperty('temperature');
    });

    it('includes temperature for gpt-4o-mini', async () => {
      const body = await captureRequestBody('gpt-4o-mini');
      expect(body).toHaveProperty('temperature');
    });

    it('includes temperature for gpt-3.5-turbo', async () => {
      const body = await captureRequestBody('gpt-3.5-turbo');
      expect(body).toHaveProperty('temperature');
    });
  });
});

// Reasoning is shown and counted, but never sent back: DeepSeek's API rejects a
// request whose assistant messages carry `reasoning_content`, and no
// OpenAI-compatible server expects prior reasoning as input.
describe('toOpenAIMessages: thinking is never sent back', () => {
  it('drops thinking blocks from assistant history', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        { role: 'user', content: 'sum 2+2' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'The user wants a sum.' },
            { type: 'text', text: '4' },
          ],
        },
      ] as never,
      '',
    );
    const assistant = out.find((m) => m.role === 'assistant') as unknown as Record<string, unknown>;
    expect(assistant.content).toBe('4');
    expect(JSON.stringify(out)).not.toContain('The user wants a sum.');
    expect(assistant).not.toHaveProperty('reasoning_content');
  });

  // #685: a turn that held only the reasoning SideCar keeps, or nothing once
  // that was pruned, has nothing to send here.
  it('leaves out a turn whose only block is its reasoning, or that is empty', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        { role: 'user', content: 'fix it' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan: edit line 3.' }] },
        { role: 'assistant', content: [] },
        { role: 'user', content: '[No action taken] act now' },
      ] as never,
      '',
    );
    expect(out.map((m) => m.role)).toEqual(['user', 'user']);
    expect(JSON.stringify(out)).not.toContain('Plan: edit line 3.');
  });
});

// Base URLs that already end in /v1 (the Groq, Fireworks and OpenRouter
// profiles, a vLLM or LM Studio URL) became /v1/v1/models, which 404s; the
// empty list made the backend switch clear the model. (#143)
describe('listModels uses the same API root as chat', () => {
  it.each([
    ['https://api.groq.com/openai/v1', 'https://api.groq.com/openai/v1/models'],
    ['http://localhost:8000/v1/', 'http://localhost:8000/v1/models'],
    ['https://api.openai.com', 'https://api.openai.com/v1/models'],
  ])('%s lists from %s', async (baseUrl, expected) => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) });
    await new OpenAIBackend(baseUrl, 'k').listModels();
    expect(mockFetch.mock.calls.at(-1)?.[0]).toBe(expected);
  });
});

// Gemini 3 attaches a thought_signature to each tool call and rejects the
// next request (400) if it is not sent back with that call. (#143)
describe("toOpenAIMessages returns a tool call's extra_content", () => {
  it('sends extraContent back as extra_content', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const extra = { google: { thought_signature: 'sig-abc' } };
    const out = toOpenAIMessages(
      [
        { role: 'user', content: 'fix a.ts' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.ts' }, extraContent: extra }],
        },
      ],
      '',
    );
    const call = out.find((m) => m.role === 'assistant')?.tool_calls?.[0] as { extra_content?: unknown };
    expect(call.extra_content).toEqual(extra);
  });
});

describe('apiFailureMessage', () => {
  const tpmBody =
    '{"error":{"message":"Request too large for model `openai/gpt-oss-20b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 11620, please reduce your message size and try again.","type":"tokens","code":"rate_limit_exceeded"}}';

  it('explains a request larger than the per-minute budget and keeps the raw reply', () => {
    const msg = apiFailureMessage(413, 'Payload Too Large', tpmBody);
    expect(msg).toContain('needs 11,620 tokens but the tier allows 8,000 tokens per minute');
    expect(msg).toContain('OpenAI API request failed: 413 Payload Too Large — ');
  });

  it('leaves an ordinary per-minute rate limit alone, since waiting fixes it', () => {
    const body = tpmBody.replace('Requested 11620', 'Requested 900');
    expect(apiFailureMessage(429, 'Too Many Requests', body)).toBe(
      `OpenAI API request failed: 429 Too Many Requests — ${body}`,
    );
  });

  it('explains model_not_found, which is what Groq returns for a shut-down model', () => {
    const msg = apiFailureMessage(
      400,
      'Bad Request',
      '{"error":{"message":"The model `llama-3.3-70b-versatile` does not exist or you do not have access to it.","type":"invalid_request_error","code":"model_not_found"}}',
    );
    expect(msg).toMatch(/^The provider doesn't offer this model to this key/);
  });
});

// #229: GPT-6 request bodies, per OpenAI's model pages and reasoning guide
// (checked 2026-10-21).
describe('OpenAIBackend GPT-6 request bodies (#229)', () => {
  const toolDef = {
    name: 'read_file',
    description: 'Read a file',
    input_schema: { type: 'object' as const, properties: { path: { type: 'string' } }, required: ['path'] },
  };

  beforeEach(() => mockFetch.mockReset());

  async function bodyFor(model: string, opts: { tools?: boolean; baseUrl?: string } = {}) {
    const backend = new OpenAIBackend(opts.baseUrl ?? 'https://api.openai.com', 'k');
    mockFetch.mockResolvedValueOnce({ ok: true, body: sseBody([chunk('ok', true), '[DONE]']) });
    for await (const _e of backend.streamChat(
      model,
      '',
      [{ role: 'user', content: 'hi' }],
      undefined,
      opts.tools ? [toolDef] : undefined,
    )) {
      // consume
    }
    return JSON.parse(mockFetch.mock.calls.at(-1)![1].body);
  }

  it.each(['gpt-6-sol', 'gpt-6-luna', 'gpt-6-luna-2026-09-01'])(
    '%s: max_completion_tokens, no temperature, and reasoning_effort none with tools',
    async (model) => {
      const body = await bodyFor(model, { tools: true });
      expect(body.max_completion_tokens).toBe(32_768);
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('temperature');
      // Without it these models reject function calls on Chat Completions.
      expect(body.reasoning_effort).toBe('none');
    },
  );

  it('sends no reasoning_effort without tools, leaving the model its default', async () => {
    expect(await bodyFor('gpt-6-sol')).not.toHaveProperty('reasoning_effort');
  });

  it('never sends reasoning_effort to a model outside sol/luna', async () => {
    for (const model of ['gpt-5', 'gpt-4o', 'o3-mini']) {
      expect(await bodyFor(model, { tools: true }), model).not.toHaveProperty('reasoning_effort');
    }
  });

  // #655: the thinking level, as reasoning_effort.
  describe('thinking level (#655)', () => {
    // getConfig caches; the env fallback is read when the cache is rebuilt.
    const setLevel = (level: string) => {
      process.env.SIDECAR_THINKING_EFFORT = level;
      invalidateConfigCache();
    };
    beforeEach(() => __resetEffortRefusedForTests());
    afterEach(() => {
      delete process.env.SIDECAR_THINKING_EFFORT;
      invalidateConfigCache();
    });

    it('sends the level as reasoning_effort, and off as none', async () => {
      setLevel('high');
      expect((await bodyFor('gpt-5', { tools: true })).reasoning_effort).toBe('high');
      setLevel('off');
      expect((await bodyFor('gpt-5')).reasoning_effort).toBe('none');
    });

    it('keeps the forced none for gpt-6-sol/luna with tools, whatever the level', async () => {
      setLevel('xhigh');
      expect((await bodyFor('gpt-6-sol', { tools: true })).reasoning_effort).toBe('none');
      expect((await bodyFor('gpt-6-sol')).reasoning_effort).toBe('xhigh');
    });

    it('a server that refuses it gets the request again without it, and never again for that model', async () => {
      setLevel('low');
      const backend = new OpenAIBackend('https://groq.example/openai', 'k');
      const run = async () => {
        for await (const _e of backend.streamChat('llama-x', '', [{ role: 'user', content: 'hi' }])) {
          // consume
        }
      };
      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          text: async () => '{"error":{"message":"reasoning_effort is not supported with this model"}}',
        })
        .mockResolvedValueOnce({ ok: true, body: sseBody([chunk('ok', true), '[DONE]']) });
      await run();
      const sent = mockFetch.mock.calls.map((c) => JSON.parse(c[1].body));
      expect(sent).toHaveLength(2);
      expect(sent[0].reasoning_effort).toBe('low');
      expect(sent[1]).not.toHaveProperty('reasoning_effort');

      mockFetch.mockResolvedValueOnce({ ok: true, body: sseBody([chunk('ok', true), '[DONE]']) });
      await run();
      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body)).not.toHaveProperty('reasoning_effort');
    });
  });

  it('caps gpt-6 output at its 128K limit on the official API', () => {
    expect(outputCapFor('gpt-6-luna', 'https://api.openai.com', 200_000)).toBe(128_000);
  });

  it.each(['gpt-6.1-sol', 'gpt-6-astra'])(
    '%s with tools fails with an explanation before any request is sent',
    async (model) => {
      await expect(bodyFor(model, { tools: true })).rejects.toThrow(
        /can't call tools through OpenAI's Chat Completions/,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('the same models without tools, or on another host, are still sent', async () => {
    expect((await bodyFor('gpt-6-astra')).model).toBe('gpt-6-astra');
    expect((await bodyFor('gpt-6-astra', { tools: true, baseUrl: 'http://localhost:1234' })).model).toBe('gpt-6-astra');
  });
});

// #421: image blocks were dropped, so a pasted screenshot never reached an
// OpenAI-compatible model and visual_verify could pass one it never saw.
describe('toOpenAIMessages sends image blocks (#421)', () => {
  it('sends text and images as content parts, in block order', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            { type: 'text', text: 'Does this match?' },
          ],
        },
      ],
      'sys',
    );
    expect(out[1]).toEqual({
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'text', text: 'Does this match?' },
      ],
    });
  });

  it('keeps tool results as tool messages beside an image', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'screenshot_page', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'c1', content: 'done' },
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
          ],
        },
      ],
      '',
    );
    expect(out.slice(1)).toEqual([
      { role: 'tool', content: 'done', tool_call_id: 'c1' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } }] },
    ]);
  });

  it('still sends text-only messages as a plain string', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
        },
      ],
      '',
    );
    expect(out).toEqual([{ role: 'user', content: 'a\nb' }]);
  });
});

// #421: a reasoning model could spend a 256-512 token cap on reasoning and
// return '' as if that were the answer.
describe('complete() on reasoning models (#421)', () => {
  beforeEach(() => mockFetch.mockReset());

  async function completeWith(model: string, baseUrl: string, choice: unknown, maxTokens = 256) {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [choice] }) });
    const result = new OpenAIBackend(baseUrl, 'k').complete(model, '', [{ role: 'user', content: 'hi' }], maxTokens);
    return {
      result,
      body: async () => {
        await result.catch(() => {});
        return JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string) as Record<string, unknown>;
      },
    };
  }

  it('gives a reasoning model room beyond the caller cap, clamped to the model limit', async () => {
    const { body } = await completeWith('o3', 'https://api.openai.com', { message: { content: 'ok' } });
    const sent = (await body()).max_completion_tokens as number;
    expect(sent).toBeGreaterThan(256);
    expect(sent).toBeLessThanOrEqual(100_000);
  });

  it("keeps the caller's cap for a non-reasoning model", async () => {
    const { body } = await completeWith('gpt-4o', 'https://api.openai.com', { message: { content: 'ok' } });
    expect((await body()).max_tokens).toBe(256);
  });

  it('throws instead of returning an empty answer cut off at the limit', async () => {
    const { result } = await completeWith('gpt-5-mini', 'https://api.openai.com', {
      message: { content: '' },
      finish_reason: 'length',
    });
    await expect(result).rejects.toThrow(/reached its output limit .* before writing an answer/);
  });

  it('still returns an empty answer that finished normally', async () => {
    const { result } = await completeWith('gpt-4o', 'https://api.openai.com', {
      message: { content: '' },
      finish_reason: 'stop',
    });
    await expect(result).resolves.toBe('');
  });
});

// #642: the exact messages an OpenAI-compatible request carries for a tool
// exchange. OpenAI, Groq, Fireworks, OpenRouter and Gemini all build their
// messages here.
describe('toOpenAIMessages: tool exchanges (#642)', () => {
  it('sends a two-turn exchange with parallel calls exactly', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        { role: 'user', content: 'fix the bug' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Reading both.' },
            { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'c2', name: 'grep', input: { pattern: 'x' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'c1', content: 'const a = 1;' },
            { type: 'tool_result', tool_use_id: 'c2', content: 'No matches', is_error: true },
          ],
        },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c3', name: 'edit_file', input: { path: 'a.ts' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c3', content: 'Edited a.ts' }] },
      ],
      'SYS',
    );
    expect(out).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'fix the bug' },
      {
        role: 'assistant',
        content: 'Reading both.',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
          { id: 'c2', type: 'function', function: { name: 'grep', arguments: '{"pattern":"x"}' } },
        ],
      },
      { role: 'tool', content: 'const a = 1;', tool_call_id: 'c1' },
      { role: 'tool', content: 'No matches', tool_call_id: 'c2' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c3', type: 'function', function: { name: 'edit_file', arguments: '{"path":"a.ts"}' } }],
      },
      { role: 'tool', content: 'Edited a.ts', tool_call_id: 'c3' },
    ]);
  });

  it('answers a call that has no result, so the API does not refuse the request', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'run_command', input: { command: 'ls' } }] },
        { role: 'user', content: 'never mind' },
      ],
      '',
    );
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(out[2]).toEqual({
      role: 'tool',
      content: '[result unavailable — the call was interrupted before completing]',
      tool_call_id: 'c1',
    });
  });

  it('sends a result whose call is gone as user text, not as a tool message', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gone', content: 'x' }] }],
      '',
    );
    expect(out).toEqual([{ role: 'user', content: '[earlier tool result]\nx' }]);
  });

  it('leaves out a turn whose only block is reasoning, as before the loop kept it (#685)', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] },
        { role: 'user', content: 'well?' },
      ] as never,
      '',
    );
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'user', content: 'well?' },
    ]);
  });

  it('sends an empty string, not null, for a reasoning turn whose text is empty', async () => {
    const { toOpenAIMessages } = await import('./openaiBackend.js');
    const out = toOpenAIMessages(
      [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: '' },
          ],
        },
        { role: 'user', content: 'well?' },
      ] as never,
      '',
    );
    expect(out[1]).toEqual({ role: 'assistant', content: '' });
  });
});
