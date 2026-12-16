/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect } from 'vitest';
import { streamOpenAiSse } from './openAiSseStream';
import type { StreamEvent } from './types.js';

/**
 * Build a mock Response whose body yields the given SSE frames exactly
 * as OpenAI would send them — one `data: ...\n` line per frame plus a
 * closing `data: [DONE]\n` sentinel. The test helper collects everything
 * into a single ReadableStream so `response.body.getReader()` works the
 * same way as in production.
 */
function mockSseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

async function collect(gen: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

describe('streamOpenAiSse', () => {
  it('yields text events for content deltas', async () => {
    const response = mockSseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ index: 0, delta: { content: ' world' }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gpt-4o', undefined, undefined));
    const texts = events.filter((e) => e.type === 'text').map((e: any) => e.text);
    expect(texts.join('')).toBe('Hello world');
    expect(events.at(-1)).toEqual({ type: 'stop', stopReason: 'end_turn' });
  });

  it('emits a usage event when the final chunk carries usage info', async () => {
    const response = mockSseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 } }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gpt-4o', undefined, undefined));
    const usage = events.find((e) => e.type === 'usage') as any;
    expect(usage).toBeDefined();
    expect(usage.model).toBe('gpt-4o');
    expect(usage.usage.inputTokens).toBe(42);
    expect(usage.usage.outputTokens).toBe(7);
  });

  it('reconstructs incremental tool_calls into a single tool_use event', async () => {
    const response = mockSseResponse([
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'call_abc', function: { name: 'read_file' } }],
            },
            finish_reason: null,
          },
        ],
      }),
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] },
            finish_reason: null,
          },
        ],
      }),
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '"/tmp/a.ts"}' } }] },
            finish_reason: null,
          },
        ],
      }),
      JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gpt-4o', undefined, undefined));
    const toolUses = events.filter((e) => e.type === 'tool_use') as any[];
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0].toolUse.id).toBe('call_abc');
    expect(toolUses[0].toolUse.name).toBe('read_file');
    expect(toolUses[0].toolUse.input).toEqual({ path: '/tmp/a.ts' });
    expect(events.at(-1)).toEqual({ type: 'stop', stopReason: 'tool_use' });
  });

  it('synthesizes an id when the upstream server omits one', async () => {
    const response = mockSseResponse([
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { name: 'ping', arguments: '{}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    ]);
    const events = await collect(
      streamOpenAiSse(response, 'gpt-4o', undefined, undefined, { toolCallIdPrefix: 'myprov' }),
    );
    const toolUse = events.find((e) => e.type === 'tool_use') as any;
    expect(toolUse.toolUse.id).toMatch(/^myprov_tc_\d+$/);
  });

  it('maps finish_reason=length to stop_reason=max_tokens', async () => {
    const response = mockSseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'cut' }, finish_reason: 'length' }] }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gpt-4o', undefined, undefined));
    expect(events.at(-1)).toEqual({ type: 'stop', stopReason: 'max_tokens' });
  });

  it('skips malformed JSON frames without aborting the stream', async () => {
    const response = mockSseResponse([
      'not-valid-json-{]',
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'recovered' }, finish_reason: 'stop' }] }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gpt-4o', undefined, undefined));
    const texts = events.filter((e) => e.type === 'text').map((e: any) => e.text);
    expect(texts.join('')).toBe('recovered');
  });

  it('skips non-object JSON frames (null / number / string) without crashing', async () => {
    // `JSON.parse("null")` is valid JSON but not a chat chunk — a `data: null`
    // frame previously crashed the whole stream on `chunk.usage`. (Found by fuzz.)
    const response = mockSseResponse([
      'null',
      '42',
      '"a bare string"',
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gpt-4o', undefined, undefined));
    const texts = events.filter((e) => e.type === 'text').map((e: any) => e.text);
    expect(texts.join('')).toBe('ok');
  });

  it('throws when the response body is empty', async () => {
    const emptyResponse = new Response(null, { status: 200 });
    await expect(async () => {
      for await (const _ of streamOpenAiSse(emptyResponse, 'gpt-4o', undefined, undefined)) {
        /* drain */
      }
    }).rejects.toThrow('empty response body');
  });

  // mid-stream connection death. The existing suite covers
  // initial-fetch failures via retry.test.ts, but not a stream that
  // starts fine, yields some frames, then the TCP connection dies
  // before `data: [DONE]`. Ollama process crashes, laptop drops from
  // WiFi, provider LB kills long-lived connections — all hit this
  // codepath. The generator must propagate the error; swallowing it
  // would leave the agent loop waiting forever.
  describe('mid-stream connection death', () => {
    it('propagates the error when the body stream errors after some frames', async () => {
      // The enqueue + error sequencing inside `start()` may or may not
      // deliver the enqueued chunk depending on the platform's internal
      // buffering semantics; what matters for the agent loop is that
      // the error surfaces so the caller can give up. Deliver one frame
      // on the first read and error on the second so the order is
      // deterministic.
      const encoder = new TextEncoder();
      let readCount = 0;
      const firstChunk = encoder.encode(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })}\n\n`,
      );
      const response = {
        body: {
          getReader: () => ({
            read: async () => {
              readCount += 1;
              if (readCount === 1) return { done: false, value: firstChunk };
              // Simulate the kernel dropping the socket — the reader's
              // promise rejects with the underlying network error.
              throw new Error('ECONNRESET: connection reset by peer');
            },
            releaseLock: () => {},
          }),
        },
      } as unknown as Response;

      const received: StreamEvent[] = [];
      let thrown: unknown = null;
      try {
        for await (const ev of streamOpenAiSse(response, 'gpt-4o', undefined, undefined)) {
          received.push(ev);
        }
      } catch (err) {
        thrown = err;
      }

      // The 'partial' text yielded before the drop survives.
      const texts = received.filter((e) => e.type === 'text').map((e: any) => e.text);
      expect(texts.join('')).toBe('partial');
      // And the generator ends by throwing so the caller knows the
      // stream failed rather than hanging forever.
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('ECONNRESET');
    });

    it('propagates an abrupt close mid-frame (no trailing [DONE])', async () => {
      // Same failure family as ECONNRESET but seen as a clean stream
      // close instead of an error — the upstream LB sometimes half-
      // closes the response without a terminating DONE sentinel. The
      // stream SHOULD end gracefully (no error), and the consumer sees
      // only the frames that made it through. We're pinning that this
      // DOESN'T hang and DOESN'T re-throw.
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'before drop' }, finish_reason: null }] })}\n\n`,
            ),
          );
          // Close without [DONE] — connection closed normally but
          // early.
          controller.close();
        },
      });
      const response = new Response(body, { status: 200 });

      const events: StreamEvent[] = [];
      for await (const ev of streamOpenAiSse(response, 'gpt-4o', undefined, undefined)) {
        events.push(ev);
      }
      const texts = events.filter((e) => e.type === 'text').map((e: any) => e.text);
      expect(texts.join('')).toBe('before drop');
    });

    it('propagates an error thrown by the reader after the first chunk', async () => {
      // Different shape from controller.error(): some environments
      // (Node's undici in particular) surface a mid-stream network
      // drop as a rejection from the NEXT reader.read() rather than
      // flowing through controller.error(). Cover both.
      const encoder = new TextEncoder();
      let readCount = 0;
      const firstChunk = encoder.encode(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'chunk' }, finish_reason: null }] })}\n\n`,
      );
      const response = {
        body: {
          getReader: () => ({
            read: async () => {
              readCount += 1;
              if (readCount === 1) return { done: false, value: firstChunk };
              throw new Error('socket hang up');
            },
            releaseLock: () => {},
          }),
        },
      } as unknown as Response;

      let thrown: unknown = null;
      try {
        for await (const _ of streamOpenAiSse(response, 'gpt-4o', undefined, undefined)) {
          void _;
        }
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('socket hang up');
    });
  });
});

// Reasoning in a dedicated delta field. Many OpenAI-compatible servers send it
// there instead of inlining <think> tags; it used to be dropped, which hid it
// AND produced no stream events while the model reasoned, so the loop's
// first-token / stall timer could abort a thinking model as hung.
describe('streamOpenAiSse: reasoning fields', () => {
  const frame = (delta: Record<string, unknown>, finish: string | null = null) =>
    JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const thinking = (events: StreamEvent[]) =>
    events
      .filter((e) => e.type === 'thinking')
      .map((e: any) => e.thinking)
      .join('');
  const text = (events: StreamEvent[]) =>
    events
      .filter((e) => e.type === 'text')
      .map((e: any) => e.text)
      .join('');

  it('reads reasoning_content (DeepSeek, vLLM, llama.cpp, LM Studio) as thinking, before the answer', async () => {
    const events = await collect(
      streamOpenAiSse(
        mockSseResponse([
          frame({ role: 'assistant', content: null, reasoning_content: 'The user wants ' }),
          frame({ content: null, reasoning_content: 'a sum.' }),
          frame({ content: '4' }),
          frame({}, 'stop'),
        ]),
        'deepseek-reasoner',
        undefined,
        undefined,
      ),
    );
    expect(thinking(events)).toBe('The user wants a sum.');
    expect(text(events)).toBe('4');
    expect(events.findIndex((e) => e.type === 'thinking')).toBeLessThan(events.findIndex((e) => e.type === 'text'));
  });

  it('reads `reasoning` (OpenRouter, Groq) without doubling reasoning_details', async () => {
    const events = await collect(
      streamOpenAiSse(
        mockSseResponse([
          frame({
            reasoning: 'Check the file first.',
            reasoning_details: [{ type: 'reasoning.text', text: 'Check the file first.' }],
          }),
          frame({ content: 'Done.' }),
          frame({}, 'stop'),
        ]),
        'openrouter/model',
        undefined,
        undefined,
      ),
    );
    expect(thinking(events)).toBe('Check the file first.');
    expect(text(events)).toBe('Done.');
  });

  it('falls back to reasoning_details text or summary when no plain field is present', async () => {
    const events = await collect(
      streamOpenAiSse(
        mockSseResponse([
          frame({
            reasoning_details: [
              { type: 'reasoning.summary', summary: 'Summarised. ' },
              { type: 'reasoning.text', text: 'Detail.' },
            ],
          }),
          frame({}, 'stop'),
        ]),
        'm',
        undefined,
        undefined,
      ),
    );
    expect(thinking(events)).toBe('Summarised. Detail.');
  });

  it('a long reasoning stream yields an event per chunk, so the stall timer keeps resetting', async () => {
    const frames = Array.from({ length: 50 }, (_, i) => frame({ content: null, reasoning_content: `step ${i}. ` }));
    const events = await collect(
      streamOpenAiSse(mockSseResponse([...frames, frame({}, 'stop')]), 'm', undefined, undefined),
    );
    expect(events.filter((e) => e.type === 'thinking')).toHaveLength(50);
  });

  it('still parses inline <think> tags, and ignores null reasoning fields', async () => {
    const events = await collect(
      streamOpenAiSse(
        mockSseResponse([
          frame({ content: '<think>inline</think>answer', reasoning: null, reasoning_content: null }),
          frame({}, 'stop'),
        ]),
        'm',
        undefined,
        undefined,
      ),
    );
    expect(thinking(events)).toBe('inline');
    expect(text(events)).toBe('answer');
  });
});

describe('tool-call extra_content (Gemini 3 thought_signature)', () => {
  it('keeps extra_content on the tool_use it belongs to', async () => {
    const response = mockSseResponse([
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
                  extra_content: { google: { thought_signature: 'sig-abc' } },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gemini-3-pro', undefined, undefined));
    const toolUse = (events.find((e) => e.type === 'tool_use') as { toolUse: { extraContent?: unknown } }).toolUse;
    expect(toolUse.extraContent).toEqual({ google: { thought_signature: 'sig-abc' } });
  });
});

describe('streamOpenAiSse: malformed tool arguments (#164 ML-59)', () => {
  it('marks unparseable arguments instead of sending them as a bare {}', async () => {
    const response = mockSseResponse([
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"a.txt","content":"x' } },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }),
    ]);
    const events = await collect(streamOpenAiSse(response, 'gpt-4o', undefined, undefined));
    const toolUses = events.filter((e) => e.type === 'tool_use') as Array<{
      toolUse: { input: unknown; _malformedInputRaw?: string };
    }>;
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0].toolUse.input).toEqual({});
    expect(toolUses[0].toolUse._malformedInputRaw).toBe('{"path":"a.txt","content":"x');
    expect(events.filter((e) => e.type === 'stop')).toEqual([{ type: 'stop', stopReason: 'max_tokens' }]);
  });
});

describe('streamOpenAiSse: stream endings and tool-call deltas (#564)', () => {
  const frame = (delta: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const call = (tc: object) => frame({ tool_calls: [tc] });
  const run = (raw: string) => collect(streamOpenAiSse(new Response(raw), 'gpt-4o', undefined, undefined));
  const calls = (events: StreamEvent[]) =>
    events.flatMap((e) => (e.type === 'tool_use' ? [{ name: e.toolUse.name, input: e.toolUse.input }] : []));
  const stops = (events: StreamEvent[]) => events.flatMap((e) => (e.type === 'stop' ? [e.stopReason] : []));

  it('a drop while tool arguments stream stops with error and runs nothing', async () => {
    const events = await run(call({ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"a' } }));
    expect(calls(events)).toEqual([]);
    expect(stops(events)).toEqual(['error']);
    expect(events.some((e) => e.type === 'warning')).toBe(true);
  });

  it('a finish_reason without [DONE] is a finished turn, and its pending call is sent', async () => {
    const events = await run(
      call({ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":"a"}' } }) + frame({}, 'stop'),
    );
    expect(calls(events)).toEqual([{ name: 'read_file', input: { path: 'a' } }]);
    expect(stops(events)).toEqual(['end_turn']);
  });

  it('reads a final [DONE] that has no trailing newline', async () => {
    const events = await run(frame({ content: 'hi' }) + 'data: [DONE]');
    expect(stops(events)).toEqual([]);
    expect(events.some((e) => e.type === 'warning')).toBe(false);
  });

  it('reports progress while tool arguments arrive', async () => {
    const events = await run(
      call({ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }) +
        call({ index: 0, function: { arguments: 'th":"a"}' } }) +
        frame({}, 'tool_calls'),
    );
    expect(events.filter((e) => e.type === 'keepalive')).toHaveLength(2);
    expect(calls(events)).toEqual([{ name: 'read_file', input: { path: 'a' } }]);
  });

  it.each([
    ['no index', undefined, undefined],
    ['every call numbered 0', 0, 0],
  ])('keeps parallel calls apart with %s', async (_label, first, second) => {
    const events = await run(
      call({ index: first, id: 'c1', function: { name: 'read_file', arguments: '{"path"' } }) +
        call({ index: first, function: { arguments: ':"a"}' } }) +
        call({ index: second, id: 'c2', function: { name: 'read_file', arguments: '{"path":"b"}' } }) +
        frame({}, 'tool_calls'),
    );
    expect(calls(events)).toEqual([
      { name: 'read_file', input: { path: 'a' } },
      { name: 'read_file', input: { path: 'b' } },
    ]);
  });

  it('a fresh id on every argument delta does not split the call', async () => {
    const events = await run(
      call({ index: 0, id: 'x1', function: { name: 'read_file', arguments: '{"path"' } }) +
        call({ index: 0, id: 'x2', function: { arguments: ':"a"}' } }) +
        frame({}, 'tool_calls'),
    );
    expect(calls(events)).toEqual([{ name: 'read_file', input: { path: 'a' } }]);
  });
});
