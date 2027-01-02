import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  OllamaBackend,
  probeModelToolSupport,
  modelSupportsTools,
  recordToolFailure,
  recordToolSuccess,
  __resetNumCtxProbesForTests,
  ollamaStopReason,
} from './ollamaBackend.js';
import type { ChatMessage, ToolDefinition, StreamEvent } from './types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function ndjsonBody(chunks: object[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const lines = chunks.map((c) => JSON.stringify(c) + '\n');
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < lines.length) {
        controller.enqueue(encoder.encode(lines[idx++]));
      } else {
        controller.close();
      }
    },
  });
}

describe('OllamaBackend', () => {
  let backend: OllamaBackend;

  beforeEach(() => {
    backend = new OllamaBackend('http://localhost:11434');
    mockFetch.mockReset();
  });

  describe('prompt pruning', () => {
    // This backend was the ONLY one that never called prunePrompt: Anthropic,
    // Bedrock and OpenAI all did. So the local path -- SideCar's default -- ran
    // with no tool-result cap and no dedup, and nothing in the suite noticed.
    // These tests exist so that gap cannot silently reopen.
    //
    // The model-probe cache is process-wide, so reset it on both sides: without
    // the leading reset each drain() would skip its probe and read the probe's
    // mock as the chat response; without the trailing one the tests that follow
    // would find 'test' already probed.
    beforeEach(__resetNumCtxProbesForTests);
    afterEach(__resetNumCtxProbesForTests);

    function sentBody(): { messages: { role: string; content: string }[] } {
      return JSON.parse(String(mockFetch.mock.calls.at(-1)?.[1]?.body));
    }

    async function drain(messages: ChatMessage[], tools?: ToolDefinition[]) {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });
      for await (const _e of backend.streamChat('test', 'sys', messages, undefined, tools)) void _e;
    }

    it('caps an oversized tool result instead of sending it whole', async () => {
      const huge = 'x'.repeat(200_000); // ~50K tokens, far over the 4,000 cap
      await drain([
        { role: 'user', content: 'go' },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: huge }],
        } as unknown as ChatMessage,
      ]);
      const sent = JSON.stringify(sentBody());
      expect(sent).not.toContain(huge);
      expect(sent.length).toBeLessThan(huge.length / 2);
    });

    it('replaces an identical repeated read_file result with a back-reference', async () => {
      // Over 200 chars: below that the pruner leaves a result alone, since the
      // back-reference marker would not be smaller than the content.
      const body = 'export const answer = 42; ' + 'padding to clear the dedup floor. '.repeat(8);
      await drain([
        {
          role: 'user',
          content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } }],
        } as unknown as ChatMessage,
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: body }],
        } as unknown as ChatMessage,
        {
          role: 'user',
          content: [{ type: 'tool_use', id: 't2', name: 'read_file', input: { path: 'a.ts' } }],
        } as unknown as ChatMessage,
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't2', content: body }],
        } as unknown as ChatMessage,
      ]);
      const sent = JSON.stringify(sentBody());
      // First copy survives, the repeat becomes a marker.
      expect(sent.split(body).length - 1).toBe(1);
    });

    it('leaves a nondeterministic tool exempt from dedup', async () => {
      // run_command output must never be deduped by the pruner: the same
      // command legitimately returns something new after an edit. That case is
      // handled in the loop, which can see whether a write happened.
      const out = 'Ran 12 tests OK. ' + 'stdout line to clear the dedup floor. '.repeat(8);
      const tools = [
        {
          name: 'run_command',
          description: 'run a shell command',
          input_schema: { type: 'object', properties: {}, required: [] },
          nondeterministicOutput: true,
        },
      ] as unknown as ToolDefinition[];
      await drain(
        [
          {
            role: 'user',
            content: [{ type: 'tool_use', id: 't1', name: 'run_command', input: { command: 'pytest' } }],
          } as unknown as ChatMessage,
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: out }],
          } as unknown as ChatMessage,
          {
            role: 'user',
            content: [{ type: 'tool_use', id: 't2', name: 'run_command', input: { command: 'pytest' } }],
          } as unknown as ChatMessage,
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't2', content: out }],
          } as unknown as ChatMessage,
        ],
        tools,
      );
      const sent = JSON.stringify(sentBody());
      expect(sent.split(out).length - 1).toBe(2);
    });
  });

  describe('streamChat', () => {
    it('yields text events from NDJSON stream', async () => {
      // A model this suite has not seen yet is probed once for its context
      // window before the chat request (see the num_ctx cold-path tests below).
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'Hello' }, done: false },
          { model: 'test', message: { role: 'assistant', content: ' world' }, done: false },
          { model: 'test', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'Hello' });
      expect(events).toContainEqual({ type: 'text', text: ' world' });
      expect(events).toContainEqual({ type: 'stop', stopReason: 'end_turn' });
    });

    it('emits a usage event with Ollama token counts on the done chunk', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: false },
          {
            model: 'test',
            message: { role: 'assistant', content: '' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 1234,
            eval_count: 56,
          },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      const usage = events.find((e) => e.type === 'usage');
      expect(usage, 'ollama done chunk should surface prompt_eval_count/eval_count').toBeDefined();
      if (usage?.type === 'usage') {
        expect(usage.usage.inputTokens).toBe(1234);
        expect(usage.usage.outputTokens).toBe(56);
      }
      // Usage must precede stop so the loop records real input tokens for this turn.
      expect(events.findIndex((e) => e.type === 'usage')).toBeLessThan(events.findIndex((e) => e.type === 'stop'));
    });

    it('yields tool_use events from native tool calls', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          {
            model: 'test',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ function: { name: 'read_file', arguments: { path: 'index.ts' } } }],
            },
            done: false,
          },
          { model: 'test', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'read index.ts' }])) {
        events.push(event);
      }

      const toolEvent = events.find((e) => e.type === 'tool_use');
      expect(toolEvent).toBeDefined();
      if (toolEvent?.type === 'tool_use') {
        expect(toolEvent.toolUse.name).toBe('read_file');
        expect(toolEvent.toolUse.input).toEqual({ path: 'index.ts' });
        expect(toolEvent.toolUse.id).toMatch(/^ollama_tc_/);
      }
    });

    it('sends system prompt as system message', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', 'Be helpful', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.messages[0]).toEqual({ role: 'system', content: 'Be helpful' });
    });

    it('keeps the model warm with a BOUNDED keep_alive — never a permanent pin', async () => {
      // keep_alive: -1 pinned every model a session touched forever
      // (expires_at year 2318); switching models accumulated pinned GBs
      // until the host machine choked. Each request refreshes the TTL, so
      // a bounded value costs nothing during active use.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([{ message: { content: 'hi' }, done: true }]),
      });
      for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        /* drain */
      }
      const body = JSON.parse(mockFetch.mock.calls.at(-1)![1].body);
      expect(body.keep_alive).toBe('30m');
      expect(body.keep_alive).not.toBe(-1);
    });

    it('caps num_ctx per model: llama3.2 gets 64K even when it advertises 131K', async () => {
      // llama3.2 attends globally on every layer — at the 131K default a
      // "2GB" model allocated a 17.4GB llama-server (observed live). Seed the
      // probe cache with the advertised 131K, then verify the per-model cap
      // clamps the request to 64K (and gemma keeps the full window).
      const probeShow = (_model: string) =>
        mockFetch.mockResolvedValueOnce({
          ok: true,
          json: async () => ({ capabilities: ['tools'], model_info: { 'llama.context_length': 131_072 } }),
        });
      const respond = () =>
        mockFetch.mockResolvedValueOnce({
          ok: true,
          body: ndjsonBody([{ message: { content: 'hi' }, done: true }]),
        });

      probeShow('llama3.2:latest');
      await probeModelToolSupport('http://localhost:11434', 'llama3.2:latest');
      respond();
      for await (const _ of backend.streamChat('llama3.2:latest', '', [{ role: 'user', content: 'hi' }])) {
        /* drain */
      }
      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_ctx).toBe(65_536);

      probeShow('gemma4:e4b');
      await probeModelToolSupport('http://localhost:11434', 'gemma4:e4b');
      respond();
      for await (const _ of backend.streamChat('gemma4:e4b', '', [{ role: 'user', content: 'hi' }])) {
        /* drain */
      }
      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_ctx).toBe(131_072);
    });

    // -----------------------------------------------------------------------
    // The context window a headless run gets must match the one the extension
    // gets. It did not: `numCtx` reads `numCtxCache`, which is only ever filled
    // by `probeModelToolSupport`, and every caller of that lives in
    // `src/webview/`. Benchmarks, evals and the SWE harness never call it, so
    // `probedNumCtx` was null and `Math.max(0, 32_768)` turned the FLOOR into
    // the ceiling. Confirmed live: `ollama ps` reported CONTEXT 32768 for
    // gemma4:e4b driven by the eval harness, against a 131 072 native window.
    //
    // Every SWE number was therefore measured at a quarter of the window real
    // users get, and the edit-failure-vs-context curve was measured against a
    // wall that should not have been there. The test above this one encodes the
    // old assumption — it probes by hand first, which is exactly what no
    // headless caller does.
    // -----------------------------------------------------------------------
    it('probes the real window on first use instead of falling back to the 32K floor', async () => {
      __resetNumCtxProbesForTests();
      // No manual probeModelToolSupport call: this is the headless path.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ capabilities: ['tools'], model_info: { 'gemma4.context_length': 131_072 } }),
      });
      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });

      for await (const _ of backend.streamChat('gemma4:e4b', '', [{ role: 'user', content: 'hi' }])) void _;

      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_ctx).toBe(131_072);
    });

    it('probes once per model, not on every request', async () => {
      __resetNumCtxProbesForTests();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ capabilities: ['tools'], model_info: { 'gemma4.context_length': 131_072 } }),
      });
      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
      for await (const _ of backend.streamChat('gemma4:e4b', '', [{ role: 'user', content: 'hi' }])) void _;
      const afterFirst = mockFetch.mock.calls.length;

      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
      for await (const _ of backend.streamChat('gemma4:e4b', '', [{ role: 'user', content: 'hi' }])) void _;

      // Exactly one more call: the chat itself, no second /api/show.
      expect(mockFetch.mock.calls.length).toBe(afterFirst + 1);
      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_ctx).toBe(131_072);
    });

    it('honours SIDECAR_OLLAMA_NUM_CTX so a headless run can pin the window', async () => {
      // `sidecar.ollama.numCtx` is a VS Code setting with no env fallback, so a
      // benchmark had no way to set the window at all. Mirrors SIDECAR_AGENT_SEED.
      __resetNumCtxProbesForTests();
      process.env.SIDECAR_OLLAMA_NUM_CTX = '65536';
      try {
        mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
        for await (const _ of backend.streamChat('gemma4:e4b', '', [{ role: 'user', content: 'hi' }])) void _;
        // Explicit override wins outright — and no probe was needed to know it.
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_ctx).toBe(65_536);
      } finally {
        delete process.env.SIDECAR_OLLAMA_NUM_CTX;
      }
    });

    it('sends SIDECAR_OLLAMA_NUM_GPU as num_gpu on chat and complete, and nothing when unset', async () => {
      __resetNumCtxProbesForTests();
      process.env.SIDECAR_OLLAMA_NUM_CTX = '131072';
      try {
        mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
        for await (const _ of backend.streamChat('gemma4:31b', '', [{ role: 'user', content: 'hi' }])) void _;
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_gpu).toBeUndefined();

        process.env.SIDECAR_OLLAMA_NUM_GPU = '57';
        mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
        for await (const _ of backend.streamChat('gemma4:31b', '', [{ role: 'user', content: 'hi' }])) void _;
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_gpu).toBe(57);

        // complete() must send the same value, or Ollama reloads the model between calls.
        mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ message: { content: 'ok' } }) });
        await backend.complete('gemma4:31b', '', [{ role: 'user', content: 'hi' }]);
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options).toEqual({
          num_ctx: 131_072,
          num_gpu: 57,
        });

        process.env.SIDECAR_OLLAMA_NUM_GPU = 'lots';
        mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
        for await (const _ of backend.streamChat('gemma4:31b', '', [{ role: 'user', content: 'hi' }])) void _;
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_gpu).toBeUndefined();
      } finally {
        delete process.env.SIDECAR_OLLAMA_NUM_CTX;
        delete process.env.SIDECAR_OLLAMA_NUM_GPU;
      }
    });

    it('still streams at the 32K floor when the probe fails', async () => {
      __resetNumCtxProbesForTests();
      mockFetch.mockRejectedValueOnce(new Error('connection refused'));
      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });

      for await (const _ of backend.streamChat('unreachable:7b', '', [{ role: 'user', content: 'hi' }])) void _;

      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_ctx).toBe(32_768);
    });

    // -----------------------------------------------------------------------
    // Generation length in the agent loop was unbounded: the chat request sent
    // temperature/num_ctx/penalties and no `num_predict`. `num_predict` appeared
    // exactly once in this file — in the FIM path. gemma4:e4b never exposed it
    // (median 436 tokens per turn), but gemma4:12b emitted 3,400+ token single
    // turns at 14 t/s, so one turn ran for minutes and nothing stopped it.
    //
    // `sidecar.agentMaxTokens` is NOT this knob: it is a conversation budget
    // ("message history only") defaulting to 200000, which as a per-response cap
    // is no cap at all. This is a separate per-turn output ceiling.
    // -----------------------------------------------------------------------
    it('bounds per-turn generation with num_predict', async () => {
      __resetNumCtxProbesForTests();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });

      for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) void _;

      // The 32K default (reasoning counts against num_predict), fitted to the
      // room the prompt leaves in num_ctx -- here nearly all of it.
      const { options } = JSON.parse(mockFetch.mock.calls.at(-1)![1].body);
      expect(options.num_predict).toBeGreaterThan(32_000);
      expect(options.num_predict).toBeLessThanOrEqual(Math.min(32_768, options.num_ctx));
    });

    // Generating past num_ctx makes Ollama shift out the OLDEST context -- the
    // system prompt -- so a long prompt shrinks the output budget, never below 4096.
    it('fits num_predict into the context the prompt leaves', async () => {
      __resetNumCtxProbesForTests();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
      const longPrompt = 'x'.repeat(20_000 * 4); // ~20K tokens
      for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: longPrompt }])) void _;
      const { options } = JSON.parse(mockFetch.mock.calls.at(-1)![1].body);
      expect(options.num_predict).toBeLessThan(32_768 - 15_000);
      expect(options.num_predict).toBeGreaterThanOrEqual(4_096);

      __resetNumCtxProbesForTests();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
      const fullPrompt = 'x'.repeat(32_000 * 4); // the window is nearly full
      for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: fullPrompt }])) void _;
      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_predict).toBe(4_096);
    });

    it('counts the tool catalog as part of the prompt (#558)', async () => {
      const budgetWith = async (tools?: ToolDefinition[]) => {
        __resetNumCtxProbesForTests();
        mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
        mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
        const prompt = 'x'.repeat(16_000 * 4);
        for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: prompt }], undefined, tools))
          void _;
        return JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_predict as number;
      };
      const tool: ToolDefinition = {
        name: 'big',
        description: 'd'.repeat(4_000 * 4),
        input_schema: { type: 'object', properties: {}, required: [] },
      };
      expect((await budgetWith()) - (await budgetWith([tool]))).toBeGreaterThanOrEqual(4_000);
    });

    it("reports Ollama's done_reason 'length' as max_tokens, so the loop sees a cut-off turn", async () => {
      __resetNumCtxProbesForTests();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([{ message: { content: 'partial' }, done: true, done_reason: 'length' }]),
      });
      const events = [];
      for await (const e of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) events.push(e);
      expect(events.find((e) => e.type === 'stop')).toEqual({ type: 'stop', stopReason: 'max_tokens' });
    });

    it('honours SIDECAR_NUM_PREDICT so a benchmark can vary the ceiling', async () => {
      __resetNumCtxProbesForTests();
      process.env.SIDECAR_NUM_PREDICT = '512';
      try {
        mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
        mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
        for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) void _;
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.num_predict).toBe(512);
      } finally {
        delete process.env.SIDECAR_NUM_PREDICT;
      }
    });

    it('sets options.seed from SIDECAR_AGENT_SEED for reproducible runs, absent otherwise', async () => {
      const respond = () =>
        mockFetch.mockResolvedValueOnce({
          ok: true,
          body: ndjsonBody([
            { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
          ]),
        });

      // Self-contained: reset so this test owns the cold-path probe rather than
      // depending on whether an earlier test happened to warm this model.
      __resetNumCtxProbesForTests();
      // Unseeded by default — no seed key in options.
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      respond();
      for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) void _;
      expect('seed' in JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options).toBe(false);

      // With the env override, the seed is threaded into options.
      process.env.SIDECAR_AGENT_SEED = '1234';
      try {
        respond();
        for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) void _;
        expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options.seed).toBe(1234);
      } finally {
        delete process.env.SIDECAR_AGENT_SEED;
      }
    });

    it('neutralizes presence/frequency penalties so aggressive Modelfile defaults cannot break tool-call XML', async () => {
      // qwen3.5's Modelfile ships presence_penalty 1.5, which pushes the model
      // off the repeated-token tool-call XML format → malformed XML → Ollama 500.
      // We must always send 0 to override it. Regression guard for that fix.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });
      for await (const _ of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) void _;
      const options = JSON.parse(mockFetch.mock.calls.at(-1)![1].body).options;
      expect(options.presence_penalty).toBe(0);
      expect(options.frequency_penalty).toBe(0);
    });

    it('converts tools to Ollama format', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });

      const tools: ToolDefinition[] = [
        {
          name: 'read_file',
          description: 'Read a file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ];

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }], undefined, tools)) {
        events.push(event);
      }

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.tools).toHaveLength(1);
      expect(body.tools[0].type).toBe('function');
      expect(body.tools[0].function.name).toBe('read_file');
    });
  });

  // #111: errors Ollama reports inside a 200 stream were dropped, and
  // complete() sent no num_ctx.
  describe('in-stream errors and complete() context window', () => {
    // A pinned window means no /api/show probe consumes the mocked responses.
    beforeEach(() => {
      process.env.SIDECAR_OLLAMA_NUM_CTX = '65536';
    });
    afterEach(() => {
      delete process.env.SIDECAR_OLLAMA_NUM_CTX;
    });

    it('throws on an {"error": …} line instead of ending the turn as a success', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { message: { content: 'par' }, done: false },
          { error: 'model runner has unexpectedly stopped' },
        ]),
      });
      const drain = async () => {
        for await (const _ of backend.streamChat('m', '', [{ role: 'user', content: 'hi' }])) void _;
      };
      await expect(drain()).rejects.toThrow('Ollama error: model runner has unexpectedly stopped');
    });

    it('throws on an error in unterminated trailing data too', async () => {
      const enc = new TextEncoder();
      let sent = false;
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: new ReadableStream<Uint8Array>({
          pull(c) {
            if (sent) return c.close();
            sent = true;
            c.enqueue(enc.encode('{"error":"out of memory"}')); // no trailing newline
          },
        }),
      });
      const drain = async () => {
        for await (const _ of backend.streamChat('m', '', [{ role: 'user', content: 'hi' }])) void _;
      };
      await expect(drain()).rejects.toThrow('Ollama error: out of memory');
    });

    it('sends the chat context window with complete() once it is known', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ message: { content: 'ok' } }) });
      await backend.complete('m', 'sys', [{ role: 'user', content: 'hi' }], 256);
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).options).toEqual({ num_ctx: 65_536 });
    });
  });

  describe('complete — structured output (V3)', () => {
    function mockCompleteResponse(content: string) {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ message: { content } }) });
    }

    it('sets body.format to a JSON schema when responseFormat is given', async () => {
      mockCompleteResponse('{"findings":[]}');
      const schema = { type: 'object', properties: { findings: { type: 'array' } } };
      await backend.complete('m', 'sys', [{ role: 'user', content: 'hi' }], 1024, undefined, schema);
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.format).toEqual(schema);
    });

    it("sets body.format to 'json' for the json sentinel", async () => {
      mockCompleteResponse('{}');
      await backend.complete('m', 'sys', [{ role: 'user', content: 'hi' }], 1024, undefined, 'json');
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).format).toBe('json');
    });

    it('omits format entirely when no responseFormat is given (unchanged behavior)', async () => {
      mockCompleteResponse('plain text');
      await backend.complete('m', 'sys', [{ role: 'user', content: 'hi' }], 1024);
      expect('format' in JSON.parse(mockFetch.mock.calls[0][1].body)).toBe(false);
    });

    it('emits warning and does not send tools for unsupported models', async () => {
      // First call: probe returns no tool support
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ capabilities: ['completion'] }),
      });

      // Probe the model so the cache knows it lacks tools
      await probeModelToolSupport('http://localhost:11434', 'notool-model');

      // Second call: the actual chat request
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          {
            model: 'notool-model',
            message: { role: 'assistant', content: 'response' },
            done: true,
            done_reason: 'stop',
          },
        ]),
      });

      const tools: ToolDefinition[] = [
        {
          name: 'read_file',
          description: 'Read a file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ];

      const events = [];
      for await (const event of backend.streamChat(
        'notool-model',
        '',
        [{ role: 'user', content: 'hi' }],
        undefined,
        tools,
      )) {
        events.push(event);
      }

      // Check that warning was emitted
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          message: expect.stringContaining('does not support tools'),
        }),
      );

      // Check that tools were not sent to the API (second fetch call is the chat)
      const body = JSON.parse(mockFetch.mock.calls[1][1].body);
      expect(body.tools).toBeUndefined();
    });

    it('posts to /api/chat endpoint', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:11434/api/chat');
    });

    it('does not send Anthropic headers', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      const headers = mockFetch.mock.calls[0][1].headers;
      expect(headers['x-api-key']).toBeUndefined();
      expect(headers['anthropic-version']).toBeUndefined();
    });

    it('throws on non-ok response', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        headers: new Headers(),
        text: async () => 'model not found',
      });

      await expect(async () => {
        for await (const _event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
          // consume
        }
      }).rejects.toThrow('Ollama request failed: 400');
    });

    // #314: the probe no longer loses to the text heuristic, but Ollama's own
    // explicit refusal still disables tools, even over an earlier probed `tools`.
    it('disables tools on Ollama 400 "does not support tools", even after a probe said tools', async () => {
      const model = 'refused-tools-model';
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools'] }) });
      expect(await probeModelToolSupport('http://localhost:11434', model)).toBe(true);
      mockFetch.mockResolvedValue({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        headers: new Headers(),
        text: async () => '{"error":"registry.ollama.ai/library/x does not support tools"}',
      });
      const tools: ToolDefinition[] = [
        { name: 'read_file', description: 'Read a file', input_schema: { type: 'object', properties: {} } },
      ];
      await expect(async () => {
        for await (const _event of backend.streamChat(model, '', [{ role: 'user', content: 'hi' }], undefined, tools)) {
          // consume
        }
      }).rejects.toThrow('Ollama request failed: 400');
      expect(modelSupportsTools(model)).toBe(false);
    });

    // #111: deterministic 500s were retried three times, delaying the error.
    it('does not retry a 500 that will recur', async () => {
      process.env.SIDECAR_OLLAMA_NUM_CTX = '65536';
      try {
        const body = '{"error":"model requires more system memory (20 GiB) than is available"}';
        const res = {
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          headers: new Headers(),
          text: async () => body,
        };
        mockFetch.mockResolvedValue({ ...res, clone: () => res });
        const drain = async () => {
          for await (const _ of backend.streamChat('m', '', [{ role: 'user', content: 'hi' }])) void _;
        };
        await expect(drain()).rejects.toThrow('requires more system memory');
        expect(mockFetch).toHaveBeenCalledTimes(1);
      } finally {
        delete process.env.SIDECAR_OLLAMA_NUM_CTX;
      }
    });

    it('yields a warning text event when Ollama 500s with tool-not-found', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        headers: new Headers(),
        text: async () => '{"error":"tool \'run_command\' not found"}',
      });

      const events: StreamEvent[] = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('text');
      expect((events[0] as { type: 'text'; text: string }).text).toContain("'run_command'");
      expect((events[0] as { type: 'text'; text: string }).text).toContain('not available');
    });

    // #501: prose in the name slot carries apostrophes and runs long.
    it('handles a tool-not-found 500 whose name is prose with an apostrophe, quoting it cut short', async () => {
      const prose =
        "Let's look at the template files to understand how the `app_list` context is used:[TOOL_CALLS]read_file";
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        headers: new Headers(),
        text: async () => JSON.stringify({ error: `tool '${prose}' not found` }),
      });

      const events: StreamEvent[] = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      const text = (events[0] as { type: 'text'; text: string }).text;
      expect(text).toContain(`'${prose.slice(0, 80)}…'`);
      expect(text).toContain('not available');
    });

    it('converts tool_result messages to role:tool', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });

      const messages: ChatMessage[] = [
        { role: 'user', content: 'read a file' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'a.ts' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'file contents here' }],
        },
      ];

      const events = [];
      for await (const event of backend.streamChat('test', '', messages)) {
        events.push(event);
      }

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      const toolMsg = body.messages.find((m: { role: string }) => m.role === 'tool');
      expect(toolMsg).toBeDefined();
      expect(toolMsg.content).toBe('file contents here');
    });

    it('names the tool and the call on each tool message, and the call keeps its id', async () => {
      // Muse Glimmer 1.5's template in Ollama 0.40.25 answers 500 "tool message
      // has no name or call ID" to a tool message carrying neither.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });

      const messages: ChatMessage[] = [
        { role: 'user', content: 'read two files' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'tc2', name: 'grep', input: { pattern: 'x' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tc1', content: 'a' },
            { type: 'tool_result', tool_use_id: 'tc2', content: 'b' },
          ],
        },
      ];

      for await (const _event of backend.streamChat('test', '', messages)) {
        // drain
      }

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      const assistant = body.messages.find((m: { role: string }) => m.role === 'assistant');
      expect(assistant.tool_calls.map((c: { id: string }) => c.id)).toEqual(['tc1', 'tc2']);
      const toolMsgs = body.messages.filter((m: { role: string }) => m.role === 'tool');
      expect(toolMsgs).toEqual([
        { role: 'tool', content: 'a', tool_call_id: 'tc1', tool_name: 'read_file' },
        { role: 'tool', content: 'b', tool_call_id: 'tc2', tool_name: 'grep' },
      ]);
    });

    it('sends a result whose call is no longer in the history as text, not as a tool message (#642)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });

      const messages: ChatMessage[] = [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gone', content: 'x' }] },
      ];
      for await (const _event of backend.streamChat('test', '', messages)) {
        // drain
      }

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.messages).toEqual([{ role: 'user', content: '[earlier tool result]\nx' }]);
    });

    it('sends the exact messages for a tool exchange: call, result, then the next request (#642)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'done' }, done: true, done_reason: 'stop' },
        ]),
      });
      const messages: ChatMessage[] = [
        { role: 'user', content: 'fix the bug' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Reading both.' },
            { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'tc2', name: 'grep', input: { pattern: 'x' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tc1', content: 'const a = 1;' },
            { type: 'tool_result', tool_use_id: 'tc2', content: 'No matches', is_error: true },
          ],
        },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tc3', name: 'edit_file', input: { path: 'a.ts' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc3', content: 'Edited a.ts' }] },
      ];
      for await (const _event of backend.streamChat('test', 'SYS', messages)) {
        // drain
      }
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.messages).toEqual([
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'fix the bug' },
        {
          role: 'assistant',
          content: 'Reading both.',
          tool_calls: [
            { id: 'tc1', function: { name: 'read_file', arguments: { path: 'a.ts' } } },
            { id: 'tc2', function: { name: 'grep', arguments: { pattern: 'x' } } },
          ],
        },
        { role: 'tool', content: 'const a = 1;', tool_call_id: 'tc1', tool_name: 'read_file' },
        { role: 'tool', content: 'No matches', tool_call_id: 'tc2', tool_name: 'grep' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc3', function: { name: 'edit_file', arguments: { path: 'a.ts' } } }],
        },
        { role: 'tool', content: 'Edited a.ts', tool_call_id: 'tc3', tool_name: 'edit_file' },
      ]);
    });

    it('answers a tool call that has no result before the next message (#642)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' },
        ]),
      });
      const messages: ChatMessage[] = [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tc1', name: 'run_command', input: { command: 'ls' } }],
        },
        { role: 'user', content: 'never mind, stop' },
      ];
      for await (const _event of backend.streamChat('test', '', messages)) {
        // drain
      }
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
      expect(body.messages[2]).toEqual({
        role: 'tool',
        content: '[result unavailable — the call was interrupted before completing]',
        tool_call_id: 'tc1',
        tool_name: 'run_command',
      });
    });

    it('handles malformed JSON lines gracefully (skips them)', async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('not valid json\n'));
          controller.enqueue(
            encoder.encode(
              JSON.stringify({
                model: 'test',
                message: { role: 'assistant', content: 'ok' },
                done: true,
                done_reason: 'stop',
              }) + '\n',
            ),
          );
          controller.close();
        },
      });

      mockFetch.mockResolvedValueOnce({ ok: true, body });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'text', text: 'ok' });
      expect(events).toContainEqual({ type: 'stop', stopReason: 'end_turn' });
    });

    it('handles partial chunks that split across reads', async () => {
      const encoder = new TextEncoder();
      const fullLine =
        JSON.stringify({ model: 'test', message: { role: 'assistant', content: 'hello' }, done: false }) + '\n';
      const doneLine =
        JSON.stringify({
          model: 'test',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
        }) + '\n';
      // Split the first line in the middle
      const mid = Math.floor(fullLine.length / 2);

      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(fullLine.slice(0, mid)));
          controller.enqueue(encoder.encode(fullLine.slice(mid)));
          controller.enqueue(encoder.encode(doneLine));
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
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: '<think>reasoning' }, done: false },
          { model: 'test', message: { role: 'assistant', content: ' more</think>answer' }, done: false },
          { model: 'test', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'think' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'thinking', thinking: 'reasoning' });
      expect(events).toContainEqual({ type: 'thinking', thinking: ' more' });
      expect(events).toContainEqual({ type: 'text', text: 'answer' });
    });

    it('handles empty response body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: null,
      });

      await expect(async () => {
        for await (const _event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
          // consume
        }
      }).rejects.toThrow('empty response body');
    });

    it('handles stream that ends mid-think tag', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: '<think>reasoning without close' }, done: false },
          { model: 'test', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'think' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'thinking', thinking: 'reasoning without close' });
      // Should emit end-of-reasoning marker
      expect(events).toContainEqual({ type: 'thinking', thinking: '\n(end of reasoning)' });
    });

    it('emits thinking events from native message.thinking field (GLM-style)', async () => {
      // GLM-4 and similar models put their chain-of-thought in message.thinking
      // with message.content="" during reasoning, then switch to message.content
      // for the final answer. Our parser must emit thinking events so the
      // per-event stall timer stays alive while the model reasons.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: ndjsonBody([
          { model: 'test', message: { role: 'assistant', content: '', thinking: 'The user' }, done: false },
          { model: 'test', message: { role: 'assistant', content: '', thinking: ' wants a greeting' }, done: false },
          { model: 'test', message: { role: 'assistant', content: 'Hello!', thinking: '' }, done: false },
          { model: 'test', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
      });

      const events = [];
      for await (const event of backend.streamChat('test', '', [{ role: 'user', content: 'hi' }])) {
        events.push(event);
      }

      expect(events).toContainEqual({ type: 'thinking', thinking: 'The user' });
      expect(events).toContainEqual({ type: 'thinking', thinking: ' wants a greeting' });
      expect(events).toContainEqual({ type: 'text', text: 'Hello!' });
    });
  });

  describe('complete', () => {
    it('returns text from non-streaming response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test',
          message: { role: 'assistant', content: 'The answer is 42.' },
          done: true,
        }),
      });

      const result = await backend.complete('test', '', [{ role: 'user', content: 'what?' }], 256);
      expect(result).toBe('The answer is 42.');
    });

    it('uses /api/chat with stream:false', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'test',
          message: { role: 'assistant', content: 'ok' },
          done: true,
        }),
      });

      await backend.complete('test', '', [{ role: 'user', content: 'hi' }], 256);

      expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:11434/api/chat');
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.stream).toBe(false);
    });
  });
});

describe('probeModelToolSupport', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('returns true when capabilities include tools', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ capabilities: ['completion', 'tools'] }),
    });

    const result = await probeModelToolSupport('http://localhost:11434', 'probe-test-tools');
    expect(result).toBe(true);
  });

  it('returns false when capabilities lack tools', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ capabilities: ['completion'] }),
    });

    const result = await probeModelToolSupport('http://localhost:11434', 'probe-test-notools');
    expect(result).toBe(false);
  });

  it('returns true on network error (optimistic)', async () => {
    mockFetch.mockRejectedValueOnce(new Error('connection refused'));

    const result = await probeModelToolSupport('http://localhost:11434', 'probe-test-error');
    expect(result).toBe(true);
  });

  it('returns true when model not found (not installed)', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });

    const result = await probeModelToolSupport('http://localhost:11434', 'probe-test-404');
    expect(result).toBe(true);
  });

  it('caches results so subsequent calls skip fetch', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ capabilities: ['completion', 'tools'] }),
    });

    await probeModelToolSupport('http://localhost:11434', 'probe-test-cache');
    await probeModelToolSupport('http://localhost:11434', 'probe-test-cache');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('modelSupportsTools reflects probed result', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ capabilities: ['completion'] }),
    });

    await probeModelToolSupport('http://localhost:11434', 'probe-test-sync');
    expect(modelSupportsTools('probe-test-sync')).toBe(false);
  });
});

describe('runtime tool failure tracking', () => {
  it('disables tools after threshold failures', () => {
    const model = 'failure-test-model';
    expect(modelSupportsTools(model)).toBe(true);
    recordToolFailure(model);
    recordToolFailure(model);
    expect(modelSupportsTools(model)).toBe(true);
    recordToolFailure(model);
    expect(modelSupportsTools(model)).toBe(false);
  });

  it('resets on success', () => {
    const model = 'success-test-model';
    recordToolFailure(model);
    recordToolFailure(model);
    recordToolSuccess(model);
    expect(modelSupportsTools(model)).toBe(true);
  });

  // #314: three text-only turns that LOOK like tool calls (loop.ts) disabled
  // tools even for a model Ollama reports as tool-capable, and a native-tool
  // model then could never make the call that resets the count.
  it('never disables tools for a model whose probe reported tools', async () => {
    const model = 'probed-tools-model';
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['completion', 'tools'] }) });
    expect(await probeModelToolSupport('http://localhost:11434', model)).toBe(true);
    for (let i = 0; i < 10; i++) recordToolFailure(model);
    expect(modelSupportsTools(model)).toBe(true);
  });

  it('still disables tools when the probe reported none', async () => {
    const model = 'probed-no-tools-model';
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['completion'] }) });
    expect(await probeModelToolSupport('http://localhost:11434', model)).toBe(false);
    expect(modelSupportsTools(model)).toBe(false);
  });

  it('a failed probe leaves the capability unknown, so the runtime count still applies', async () => {
    const model = 'probe-failed-model';
    mockFetch.mockRejectedValueOnce(new Error('timeout'));
    expect(await probeModelToolSupport('http://localhost:11434', model)).toBe(true);
    for (let i = 0; i < 3; i++) recordToolFailure(model);
    expect(modelSupportsTools(model)).toBe(false);
  });
});

describe('thinking mode', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    __resetNumCtxProbesForTests();
  });
  afterEach(() => vi.restoreAllMocks());

  /**
   * Run one streamChat and return the request body sent to /api/chat. The
   * model's `/api/show` payload (its `thinking.values`) answers any probe.
   */
  async function capturedBody(
    model: string,
    config: Record<string, unknown>,
    show: Record<string, unknown> = { thinking: { values: [false, true], default: true } },
  ): Promise<Record<string, unknown>> {
    const settings = await import('../config/settings.js');
    vi.spyOn(settings, 'getConfig').mockReturnValue({
      agentTemperature: 0,
      agentSeed: null,
      ollamaNumCtx: 0,
      ollamaDisableThinking: false,
      thinkingEffort: 'default',
      ...config,
    } as never);
    mockFetch.mockImplementation(async (url: string) =>
      String(url).endsWith('/api/show')
        ? { ok: true, json: async () => show }
        : {
            ok: true,
            body: ndjsonBody([
              { model, message: { role: 'assistant', content: 'x' }, done: true, done_reason: 'stop' },
            ]),
          },
    );
    const b = new OllamaBackend('http://localhost:11434');
    for await (const _ of b.streamChat(model, '', [{ role: 'user', content: 'hi' }])) {
      // drain
    }
    const chat = mockFetch.mock.calls.filter((c) => String(c[0]).endsWith('/api/chat')).at(-1)!;
    return JSON.parse(chat[1].body as string) as Record<string, unknown>;
  }

  // Includes qwen3:8b and glm-4.7-flash: they were on a per-model suppression
  // list that has been removed, so they follow the setting like any other model.
  const MODELS = ['qwen3.5:latest', 'gemma4:e4b', 'qwen3:8b', 'glm-4.7-flash:latest'];

  it('leaves thinking ON by default: no think field at all, for any model', async () => {
    for (const model of MODELS) {
      const body = await capturedBody(model, { ollamaDisableThinking: false });
      // Unset → Ollama uses the model default (thinking on where supported).
      expect({ model, hasThink: 'think' in body }).toEqual({ model, hasThink: false });
      expect({ model, optThink: 'think' in (body.options as object) }).toEqual({ model, optThink: false });
    }
  });

  it('the default level probes nothing: the request is the one sent before #655', async () => {
    await capturedBody('qwen3.5:latest', {});
    expect(mockFetch.mock.calls.some((c) => String(c[0]).endsWith('/api/show'))).toBe(false);
  });

  it('sends think:false at the TOP LEVEL, never inside options, when the user opts out (#469)', async () => {
    // Ollama reads `think` beside model/messages/options and ignores option
    // keys it doesn't recognise, so `options.think` never turned thinking off.
    for (const model of MODELS) {
      const body = await capturedBody(model, { ollamaDisableThinking: true });
      expect({ model, think: body.think }).toEqual({ model, think: false });
      expect({ model, optThink: 'think' in (body.options as object) }).toEqual({ model, optThink: false });
    }
  });

  it('still sends think:false when Ollama does not report the levels (the behavior before #655)', async () => {
    expect((await capturedBody('old:1b', { ollamaDisableThinking: true }, {})).think).toBe(false);
  });

  // #655: thinking levels, sent only where the model lists them.
  const MUSE15 = { thinking: { values: ['low', 'medium', 'high', 'xhigh'], default: 'xhigh' } };

  it('sends a level the model lists', async () => {
    expect((await capturedBody('muse-glimmer-1.5:30b', { thinkingEffort: 'medium' }, MUSE15)).think).toBe('medium');
  });

  it('sends nothing for a level the model does not list (Ollama would silently run its default)', async () => {
    const body = await capturedBody('muse-glimmer-1.5:30b', { thinkingEffort: 'max' }, MUSE15);
    expect('think' in body).toBe(false);
    const onOff = await capturedBody('qwen3.5:9b', { thinkingEffort: 'high' });
    expect('think' in onOff).toBe(false);
  });

  it('off on a model that cannot stop thinking sends its lowest level, not false', async () => {
    expect((await capturedBody('muse-glimmer-1.5:30b', { thinkingEffort: 'off' }, MUSE15)).think).toBe('low');
    expect((await capturedBody('muse-glimmer-1.5:30b', { ollamaDisableThinking: true }, MUSE15)).think).toBe('low');
  });

  it('a level set in thinking.effort wins over the older on/off setting', async () => {
    const body = await capturedBody(
      'muse-glimmer-1.5:30b',
      { thinkingEffort: 'high', ollamaDisableThinking: true },
      MUSE15,
    );
    expect(body.think).toBe('high');
  });

  it('probes /api/show once per model, then uses what it learned', async () => {
    await capturedBody('muse-glimmer-1.5:30b', { thinkingEffort: 'medium' }, MUSE15);
    // A second request to the same model (the config spy is still in place).
    const b = new OllamaBackend('http://localhost:11434');
    for await (const _ of b.streamChat('muse-glimmer-1.5:30b', '', [{ role: 'user', content: 'hi' }])) void _;
    expect(mockFetch.mock.calls.filter((c) => String(c[0]).endsWith('/api/show'))).toHaveLength(1);
  });
});

describe('ollamaStopReason (#164 ML-15)', () => {
  it('reports a turn that hit the limit as max_tokens even when it carried a tool call', () => {
    expect(ollamaStopReason('length', true)).toBe('max_tokens');
    expect(ollamaStopReason('length', false)).toBe('max_tokens');
  });

  it('a finished turn with a tool call is tool_use; without one, end_turn', () => {
    expect(ollamaStopReason('stop', true)).toBe('tool_use');
    expect(ollamaStopReason(undefined, true)).toBe('tool_use');
    expect(ollamaStopReason('stop', false)).toBe('end_turn');
    expect(ollamaStopReason(undefined, false)).toBe('end_turn');
  });
});

// #421: complete() and completeFIM() request shapes.
describe('complete() and completeFIM() request options (#421)', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    __resetNumCtxProbesForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SIDECAR_OLLAMA_NUM_CTX;
    delete process.env.SIDECAR_OLLAMA_NUM_GPU;
  });

  async function withConfig(overrides: Record<string, unknown>): Promise<void> {
    const settings = await import('../config/settings.js');
    const real = settings.getConfig();
    vi.spyOn(settings, 'getConfig').mockReturnValue({ ...real, ...overrides } as never);
  }

  async function completeBody(model: string, maxTokens: number): Promise<Record<string, unknown>> {
    // With thinking off, the model's /api/show is read for its levels (#655).
    mockFetch.mockImplementation(async (url: string) =>
      String(url).endsWith('/api/show')
        ? { ok: true, json: async () => ({ thinking: { values: [false, true], default: true } }) }
        : { ok: true, json: async () => ({ message: { content: 'ok' } }) },
    );
    await new OllamaBackend('http://localhost:11434').complete(model, '', [{ role: 'user', content: 'hi' }], maxTokens);
    const chat = mockFetch.mock.calls.filter((c) => String(c[0]).endsWith('/api/chat')).at(-1)!;
    return JSON.parse(chat[1].body as string);
  }

  it('sends no think field while thinking is left on, whatever the model', async () => {
    await withConfig({ ollamaDisableThinking: false });
    expect((await completeBody('qwen3:8b', 256)).think).toBeUndefined();
    expect((await completeBody('qwen3.5:latest', 256)).think).toBeUndefined();
  });

  it('sends think:false when the user turned thinking off', async () => {
    await withConfig({ ollamaDisableThinking: true });
    expect((await completeBody('qwen3.5:latest', 256)).think).toBe(false);
  });

  it('caps the output at maxTokens only when thinking is off (#421)', async () => {
    await withConfig({ ollamaDisableThinking: true });
    expect((await completeBody('qwen3.5:latest', 512)).options).toMatchObject({ num_predict: 512 });
    await withConfig({ ollamaDisableThinking: false });
    const on = await completeBody('qwen3.5:latest', 512);
    expect((on.options as Record<string, unknown> | undefined)?.num_predict).toBeUndefined();
  });

  it('FIM sends the same num_ctx and num_gpu as chat once the window is known', async () => {
    process.env.SIDECAR_OLLAMA_NUM_CTX = '131072';
    process.env.SIDECAR_OLLAMA_NUM_GPU = '57';
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ response: 'x' }) });
    await new OllamaBackend('http://localhost:11434').completeFIM('gemma4:31b', 'a', 'b', 64);
    const body = JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string);
    expect(mockFetch.mock.calls.at(-1)![0]).toBe('http://localhost:11434/api/generate');
    expect(body.options).toEqual({ num_predict: 64, num_ctx: 131_072, num_gpu: 57 });
  });

  it('FIM uses the window the chat probed, without probing itself', async () => {
    const backend = new OllamaBackend('http://localhost:11434');
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ model_info: { 'x.context_length': 131_072 } }) });
    mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
    for await (const _ of backend.streamChat('fim-chat:7b', '', [{ role: 'user', content: 'hi' }])) void _;

    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ response: 'x' }) });
    await backend.completeFIM('fim-chat:7b', 'a', 'b', 64);
    expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string).options.num_ctx).toBe(131_072);

    // A model never probed gets no num_ctx, and no /api/show on the keystroke path.
    const before = mockFetch.mock.calls.length;
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ response: 'x' }) });
    await backend.completeFIM('other-fim:1b', 'a', 'b', 64);
    expect(mockFetch.mock.calls.length).toBe(before + 1);
    expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string).options).toEqual({ num_predict: 64 });
  });
});

// #421: the /api/show probe caches.
describe('Ollama probe caches (#421)', () => {
  const show131k = () => ({ ok: true, json: async () => ({ model_info: { 'x.context_length': 131_072 } }) });
  const chatOk = () => ({ ok: true, body: ndjsonBody([{ message: { content: 'hi' }, done: true }]) });
  const sentNumCtx = () => JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string).options.num_ctx;

  beforeEach(() => {
    mockFetch.mockReset();
    __resetNumCtxProbesForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries a failed /api/show after the retry interval instead of keeping the 32K floor', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const backend = new OllamaBackend('http://localhost:11434');

    mockFetch.mockRejectedValueOnce(new Error('timeout'));
    mockFetch.mockResolvedValueOnce(chatOk());
    for await (const _ of backend.streamChat('slow:31b', '', [{ role: 'user', content: 'hi' }])) void _;
    expect(sentNumCtx()).toBe(32_768);

    // Within the interval: no second probe.
    const before = mockFetch.mock.calls.length;
    mockFetch.mockResolvedValueOnce(chatOk());
    for await (const _ of backend.streamChat('slow:31b', '', [{ role: 'user', content: 'hi' }])) void _;
    expect(mockFetch.mock.calls.length).toBe(before + 1);

    now += 61_000;
    mockFetch.mockResolvedValueOnce(show131k());
    mockFetch.mockResolvedValueOnce(chatOk());
    for await (const _ of backend.streamChat('slow:31b', '', [{ role: 'user', content: 'hi' }])) void _;
    expect(sentNumCtx()).toBe(131_072);
  });

  it("keeps each host's context window separate", async () => {
    const local = new OllamaBackend('http://localhost:11434');
    const remote = new OllamaBackend('http://gpu-box:11434');

    mockFetch.mockResolvedValueOnce(show131k());
    mockFetch.mockResolvedValueOnce(chatOk());
    for await (const _ of local.streamChat('same:12b', '', [{ role: 'user', content: 'hi' }])) void _;
    expect(sentNumCtx()).toBe(131_072);

    // The remote host is probed on its own, not served the local answer.
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ parameters: 'num_ctx 65536' }) });
    mockFetch.mockResolvedValueOnce(chatOk());
    for await (const _ of remote.streamChat('same:12b', '', [{ role: 'user', content: 'hi' }])) void _;
    expect(mockFetch.mock.calls.at(-2)![0]).toBe('http://gpu-box:11434/api/show');
    expect(sentNumCtx()).toBe(65_536);
  });

  it("keeps each host's tool support separate", async () => {
    const tools: ToolDefinition[] = [{ name: 't', description: 'd', input_schema: { type: 'object', properties: {} } }];
    // Probed as no-tools on the local host...
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['completion'] }) });
    await probeModelToolSupport('http://localhost:11434', 'hostkey:7b');

    // ...which must not strip the tools from a request to another host.
    process.env.SIDECAR_OLLAMA_NUM_CTX = '32768';
    try {
      mockFetch.mockResolvedValueOnce(chatOk());
      const remote = new OllamaBackend('http://gpu-box:11434');
      for await (const _ of remote.streamChat('hostkey:7b', '', [{ role: 'user', content: 'hi' }], undefined, tools)) {
        void _;
      }
      expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string).tools).toHaveLength(1);
    } finally {
      delete process.env.SIDECAR_OLLAMA_NUM_CTX;
    }
  });
});

// #685: a turn's reasoning kept in history goes back as the assistant
// message's `thinking` (qwen3.8 renders it on every earlier turn).
describe('history reasoning goes back to Ollama as `thinking`', () => {
  afterEach(() => vi.restoreAllMocks());

  async function sentMessages(history: ChatMessage[]): Promise<Array<Record<string, unknown>>> {
    const settings = await import('../config/settings.js');
    vi.spyOn(settings, 'getConfig').mockReturnValue({
      agentTemperature: 0,
      agentSeed: null,
      ollamaNumCtx: 0,
      ollamaDisableThinking: false,
      thinkingEffort: 'default',
    } as never);
    mockFetch.mockImplementation(async (url: string) =>
      String(url).endsWith('/api/show')
        ? { ok: true, json: async () => ({ thinking: { values: [false, true], default: true } }) }
        : {
            ok: true,
            body: ndjsonBody([
              { model: 'm', message: { role: 'assistant', content: 'x' }, done: true, done_reason: 'stop' },
            ]),
          },
    );
    const b = new OllamaBackend('http://localhost:11434');
    for await (const _ of b.streamChat('qwen3.8:27b', '', history)) {
      // drain
    }
    const chat = mockFetch.mock.calls.filter((c) => String(c[0]).endsWith('/api/chat')).at(-1)!;
    return (JSON.parse(chat[1].body as string) as { messages: Array<Record<string, unknown>> }).messages;
  }

  it('sends the reasoning with the turn it came with, beside its text and tool call', async () => {
    const messages = await sentMessages([
      { role: 'user', content: 'fix it' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'The parser drops the last line.' },
          { type: 'text', text: 'Reading the parser.' },
          { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'p.ts' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'code' }] },
    ]);
    const assistant = messages.find((m) => m.role === 'assistant')!;
    expect(assistant.thinking).toBe('The parser drops the last line.');
    expect(assistant.content).toBe('Reading the parser.');
    expect(assistant.tool_calls).toHaveLength(1);
  });

  it('sends a reasoning-only turn with empty content', async () => {
    const messages = await sentMessages([
      { role: 'user', content: 'fix it' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan: edit line 3.' }] },
      { role: 'user', content: '[No action taken] act now' },
    ]);
    expect(messages.filter((m) => m.role === 'assistant')).toEqual([
      { role: 'assistant', content: '', thinking: 'Plan: edit line 3.' },
    ]);
  });

  it('sends no `thinking` for a turn without reasoning, and skips a turn left empty by pruning', async () => {
    const messages = await sentMessages([
      { role: 'user', content: 'fix it' },
      { role: 'assistant', content: [] },
      { role: 'user', content: 'again' },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ]);
    const assistants = messages.filter((m) => m.role === 'assistant');
    expect(assistants).toEqual([{ role: 'assistant', content: 'Done.' }]);
  });
});
