import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { __resetNumCtxProbesForTests, getOllamaVisionSupport } from '../../ollama/ollamaBackend.js';
import { getEnabledBuiltInTools } from '../tools.js';

// Model-free smoke tests for #669: vision support comes from what Ollama
// reports, and analyze_screenshot reads an image by absolute workspace path and
// builds the image request. No network (fetch is stubbed with recorded
// `/api/show` capability lists) and no model (the client is stubbed).

// `capabilities` exactly as Ollama 0.40.25 reported them on 2026-12-28.
const RECORDED_CAPABILITIES: Record<string, string[]> = {
  'qwen3.8:27b': ['completion', 'vision', 'tools', 'thinking'],
  'qwen3.5:9b': ['completion', 'vision', 'tools', 'thinking'],
  'gemma4:e4b': ['completion', 'vision', 'audio', 'tools', 'thinking'],
  'devstral-small-2:24b': ['completion', 'vision', 'tools'],
  'qwen3-coder:30b': ['completion', 'tools'],
};

let root = '';
vi.mock('./shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shared.js')>();
  return { ...actual, getRoot: () => root };
});

import { modelSupportsVision, visionTools, imageTools, resetVisionRateLimits } from './vision.js';

const OLLAMA = { baseUrl: 'http://localhost:11434', provider: 'ollama' as const };
const fetchMock = vi.fn();

function stubShow(payloadFor: (model: string) => Record<string, unknown> | null): void {
  fetchMock.mockImplementation(async (url: string, init?: { body?: string }) => {
    if (!String(url).endsWith('/api/show')) throw new Error(`unexpected fetch ${url}`);
    const { model } = JSON.parse(init?.body ?? '{}') as { model: string };
    const payload = payloadFor(model);
    return payload ? { ok: true, json: async () => payload } : { ok: false, status: 404, json: async () => ({}) };
  });
}

beforeEach(() => {
  __resetNumCtxProbesForTests();
  resetVisionRateLimits();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  stubShow((m) => (RECORDED_CAPABILITIES[m] ? { capabilities: RECORDED_CAPABILITIES[m] } : null));
});
afterEach(() => vi.unstubAllGlobals());

describe('modelSupportsVision (#669)', () => {
  it.each(['qwen3.8:27b', 'qwen3.5:9b', 'gemma4:e4b', 'devstral-small-2:24b'])(
    'is true for %s, which Ollama reports as vision-capable (the name list missed it)',
    async (model) => {
      expect(await modelSupportsVision(model, OLLAMA)).toBe(true);
    },
  );

  it('is false for an Ollama model that reports no vision', async () => {
    expect(await modelSupportsVision('qwen3-coder:30b', OLLAMA)).toBe(false);
  });

  it("trusts Ollama's answer over the name list", async () => {
    stubShow(() => ({ capabilities: ['completion', 'tools'] }));
    expect(await modelSupportsVision('llava:7b', OLLAMA)).toBe(false);
  });

  it('falls back to the name list when Ollama reports no capabilities', async () => {
    stubShow(() => ({ parameters: '' }));
    expect(await modelSupportsVision('llava:7b', OLLAMA)).toBe(true);
    expect(await modelSupportsVision('qwen3.8:27b', OLLAMA)).toBe(false);
  });

  it('falls back to the name list when Ollama is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('fetch failed'));
    expect(await modelSupportsVision('llava:7b', OLLAMA)).toBe(true);
  });

  it('does not ask Ollama about a non-Ollama backend', async () => {
    expect(
      await modelSupportsVision('claude-sonnet-4-6', { baseUrl: 'https://api.anthropic.com', provider: 'anthropic' }),
    ).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// A real 128x96 RGBA PNG of noise: it must clear cheapScreenshotChecks, which
// rejects files under 2 KB as blank.
function makePng(width: number, height: number): Buffer {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride);
  let seed = 12345;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width * 4; x++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      raw[y * stride + 1 + x] = seed >>> 24;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, i) => {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (b: Buffer) => {
    let c = 0xffffffff;
    for (const byte of b) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('analyze_screenshot by absolute workspace path (#669)', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-vision-'));
  const png = makePng(128, 96);
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'schematic.png'), png);
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const analyze = visionTools.find((t) => t.definition.name === 'analyze_screenshot')!.executor;
  const config = { ...OLLAMA, model: 'qwen3.8:27b', visualVerifyVlm: '', visualVerifyCheapChecksOnly: false };

  it('sends the image to the vision model as a base64 PNG block', async () => {
    const completeWithOverrides = vi.fn(async () => '{"pass": true, "confidence": 0.9, "issues": []}');
    const out = await analyze(
      { image_path: path.join(root, 'data', 'schematic.png'), criteria: 'The drawing shows a bracket.' },
      { config, client: { completeWithOverrides } } as never,
    );
    expect(out, String(out)).not.toMatch(/pre-filter|Error/);
    expect(completeWithOverrides).toHaveBeenCalledTimes(1);
    const [, messages] = completeWithOverrides.mock.calls[0] as unknown as [
      string,
      Array<{ content: Array<{ type: string; source?: { media_type: string; data: string }; text?: string }> }>,
    ];
    const image = messages[0].content.find((b) => b.type === 'image')!;
    expect(image.source!.media_type).toBe('image/png');
    expect(Buffer.from(image.source!.data, 'base64').equals(png)).toBe(true);
    expect(messages[0].content.find((b) => b.type === 'text')!.text).toContain('The drawing shows a bracket.');
  });

  it('accepts the same image by workspace-relative path', async () => {
    const completeWithOverrides = vi.fn(async () => '{"pass": true, "confidence": 0.9, "issues": []}');
    await analyze({ image_path: 'data/schematic.png', criteria: 'x' }, {
      config,
      client: { completeWithOverrides },
    } as never);
    expect(completeWithOverrides).toHaveBeenCalledTimes(1);
  });

  it('throws on an absolute path outside the workspace', async () => {
    const outside = path.join(os.tmpdir(), 'not-in-workspace.png');
    await expect(
      analyze({ image_path: outside, criteria: 'x' }, { config, client: { completeWithOverrides: vi.fn() } } as never),
    ).rejects.toThrow(/outside the workspace/);
  });
});

describe('view_image (#669)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-view-image-'));
  const png = makePng(128, 96);
  fs.writeFileSync(path.join(dir, 'schematic.png'), png);
  fs.writeFileSync(path.join(dir, 'drawing.pdf'), '%PDF-1.4');
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    root = dir;
  });

  const view = imageTools.find((t) => t.definition.name === 'view_image')!.executor;
  const config = { ...OLLAMA, model: 'qwen3.8:27b', visualVerifyVlm: '' };

  it("returns the vision model's answer to the question about the image", async () => {
    const completeWithOverrides = vi.fn(async () => '  The bracket is 40 mm wide and 12 mm thick.\n');
    const out = await view(
      { path: path.join(dir, 'schematic.png'), question: 'List every dimension with its units.' },
      { config, client: { completeWithOverrides } } as never,
    );
    expect(out).toBe('The bracket is 40 mm wide and 12 mm thick.');
    const [system, messages, model] = completeWithOverrides.mock.calls[0] as unknown as [
      string,
      Array<{ content: Array<{ type: string; source?: { media_type: string; data: string }; text?: string }> }>,
      string | undefined,
    ];
    expect(system).toMatch(/exactly as shown/);
    expect(model).toBeUndefined(); // the active model, no override
    const image = messages[0].content.find((b) => b.type === 'image')!;
    expect(image.source!.media_type).toBe('image/png');
    expect(Buffer.from(image.source!.data, 'base64').equals(png)).toBe(true);
    expect(messages[0].content.find((b) => b.type === 'text')!.text).toBe('List every dimension with its units.');
  });

  it('sends the image to sidecar.visualVerify.vlm when set', async () => {
    const completeWithOverrides = vi.fn(async () => 'ok');
    await view({ path: 'schematic.png', question: 'What is shown?' }, {
      config: { ...config, model: 'qwen3-coder:30b', visualVerifyVlm: 'qwen3.5:9b' },
      client: { completeWithOverrides },
    } as never);
    expect((completeWithOverrides.mock.calls[0] as unknown[])[2]).toBe('qwen3.5:9b');
  });

  it('throws for a model that does not accept images', async () => {
    await expect(
      view({ path: 'schematic.png', question: 'What is shown?' }, {
        config: { ...config, model: 'qwen3-coder:30b' },
        client: { completeWithOverrides: vi.fn() },
      } as never),
    ).rejects.toThrow(/does not accept images/);
  });

  it('points a PDF at read_pdf', async () => {
    await expect(
      view({ path: 'drawing.pdf', question: 'What is shown?' }, {
        config,
        client: { completeWithOverrides: vi.fn() },
      } as never),
    ).rejects.toThrow(/use read_pdf/);
  });

  it('throws on an empty answer instead of returning nothing as a success', async () => {
    await expect(
      view({ path: 'schematic.png', question: 'What is shown?' }, {
        config,
        client: { completeWithOverrides: vi.fn(async () => '  ') },
      } as never),
    ).rejects.toThrow(/empty answer/);
  });
});

describe('the tool catalog offers view_image to vision models (#669)', () => {
  const names = (model: string, extra: Record<string, unknown> = {}) =>
    getEnabledBuiltInTools({ ...OLLAMA, model, visualVerifyEnabled: false, ...extra } as never).map(
      (t) => t.definition.name,
    );

  it('offers view_image, and only view_image, once Ollama has said the model accepts images', async () => {
    await getOllamaVisionSupport(OLLAMA.baseUrl, 'qwen3.8:27b'); // the model list's probe
    const offered = names('qwen3.8:27b');
    expect(offered).toContain('view_image');
    expect(offered).not.toContain('analyze_screenshot');
    expect(offered).not.toContain('screenshot_page');
  });

  it('does not offer it to a model Ollama reports without vision', async () => {
    await getOllamaVisionSupport(OLLAMA.baseUrl, 'qwen3-coder:30b');
    expect(names('qwen3-coder:30b')).not.toContain('view_image');
  });

  it('offers it with sidecar.visualVerify.enabled whatever the model', () => {
    expect(names('qwen3-coder:30b', { visualVerifyEnabled: true })).toContain('view_image');
  });
});
