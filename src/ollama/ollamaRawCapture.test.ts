import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OllamaBackend, __resetNumCtxProbesForTests } from './ollamaBackend.js';
import type { StreamEvent } from './types.js';

// #672: the raw-output capture for thinking-only turns, driven through the real
// backend with a recorded Ollama stream. No network, no model.

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function ndjsonBody(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < lines.length) controller.enqueue(encoder.encode(lines[idx++] + '\n'));
      else controller.close();
    },
  });
}

/** A thinking-only turn as qwen3.8 sends it: thinking chunks, then done with nothing else. */
const THINKING_ONLY = [
  JSON.stringify({
    model: 'qwen3.8:27b',
    message: { role: 'assistant', content: '', thinking: 'I need to write ' },
    done: false,
  }),
  JSON.stringify({
    model: 'qwen3.8:27b',
    message: { role: 'assistant', content: '', thinking: 'answer.py next.' },
    done: false,
  }),
  JSON.stringify({
    model: 'qwen3.8:27b',
    message: { role: 'assistant', content: '' },
    done: true,
    done_reason: 'stop',
    prompt_eval_count: 14854,
    eval_count: 21757,
  }),
];

const WITH_REPLY = [
  JSON.stringify({ model: 'qwen3.8:27b', message: { role: 'assistant', content: '', thinking: 'Plan.' }, done: false }),
  JSON.stringify({ model: 'qwen3.8:27b', message: { role: 'assistant', content: 'Done.' }, done: false }),
  JSON.stringify({
    model: 'qwen3.8:27b',
    message: { role: 'assistant', content: '' },
    done: true,
    done_reason: 'stop',
  }),
];

async function runTurn(lines: string[], signal?: AbortSignal): Promise<StreamEvent[]> {
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools', 'thinking'] }) });
  mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody(lines) });
  const backend = new OllamaBackend('http://localhost:11434');
  const events: StreamEvent[] = [];
  for await (const e of backend.streamChat('qwen3.8:27b', 'sys', [{ role: 'user', content: 'go' }], signal)) {
    events.push(e);
  }
  return events;
}

describe('Ollama raw capture (#672)', () => {
  let base: string;
  let dir: string;
  const saved = process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR;

  beforeEach(() => {
    mockFetch.mockReset();
    __resetNumCtxProbesForTests();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-rawcap-'));
    dir = path.join(base, 'capture');
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR;
    else process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR = saved;
    fs.rmSync(base, { recursive: true, force: true });
    __resetNumCtxProbesForTests();
  });

  it("reports Ollama's done_reason on the stop event", async () => {
    delete process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR;
    const events = await runTurn(THINKING_ONLY);
    expect(events.find((e) => e.type === 'stop')).toEqual({
      type: 'stop',
      stopReason: 'end_turn',
      providerStopReason: 'stop',
    });
  });

  it('saves the raw lines, counts and request of a thinking-only turn', async () => {
    process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR = dir;
    await runTurn(THINKING_ONLY);
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
    expect(saved.chunks).toEqual(THINKING_ONLY);
    expect(saved).toMatchObject({
      model: 'qwen3.8:27b',
      url: 'http://localhost:11434/api/chat',
      stopReason: 'end_turn',
      doneReason: 'stop',
      promptEvalCount: 14854,
      evalCount: 21757,
    });
    expect(saved.request.model).toBe('qwen3.8:27b');
    expect(saved.request.messages.at(-1)).toMatchObject({ role: 'user', content: 'go' });
  });

  it('saves a turn whose only content is a <think> block', async () => {
    process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR = dir;
    const lines = [
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: '<think>maybe a tool' }, done: false }),
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: ' call</think>\n' }, done: false }),
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' }),
    ];
    await runTurn(lines);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it('writes nothing for a turn with a reply', async () => {
    process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR = dir;
    await runTurn(WITH_REPLY);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('writes nothing for a turn with a tool call', async () => {
    process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR = dir;
    const lines = [
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: '', thinking: 'read it' }, done: false }),
      JSON.stringify({
        model: 'm',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a' } } }],
        },
        done: false,
      }),
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true }),
    ];
    await runTurn(lines);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('writes nothing when the capture is off', async () => {
    delete process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR;
    const events = await runTurn(THINKING_ONLY);
    expect(events.some((e) => e.type === 'thinking')).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readdirSync(base)).toEqual([]);
  });

  it('writes nothing for an aborted turn', async () => {
    process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR = dir;
    const ac = new AbortController();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ capabilities: ['tools', 'thinking'] }) });
    mockFetch.mockResolvedValueOnce({ ok: true, body: ndjsonBody(THINKING_ONLY) });
    const backend = new OllamaBackend('http://localhost:11434');
    for await (const e of backend.streamChat('qwen3.8:27b', 'sys', [{ role: 'user', content: 'go' }], ac.signal)) {
      if (e.type === 'thinking') {
        ac.abort();
        break;
      }
    }
    expect(fs.existsSync(dir)).toBe(false);
  });
});
