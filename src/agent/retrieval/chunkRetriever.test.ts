import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChunkRetriever, CHUNK_RESYNC_INTERVAL_MS } from './chunkRetriever.js';

vi.mock('vscode', async () => {
  const mock = await import('../../__mocks__/vscode.js');
  return mock;
});

import { workspace } from 'vscode';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeEmbeddingIndex(opts: { ready?: boolean; vec?: Float32Array } = {}) {
  const vec = opts.vec ?? new Float32Array(384).fill(0.1);
  return {
    isReady: vi.fn().mockReturnValue(opts.ready ?? true),
    embed: vi.fn().mockResolvedValue(vec),
  };
}

function fakeUri(fsPath: string) {
  return { fsPath, toString: () => fsPath } as import('vscode').Uri;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ChunkRetriever', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('a slow corpus sync cannot block retrieve() past the budget (157s stall regression)', async () => {
    // The in-memory store dies on reload, and retrieve() previously awaited a
    // FULL corpus re-embed inline — 158s measured on this repo. Corpus embeds
    // that never resolve must not hang the query past the sync budget.
    vi.useFakeTimers();
    try {
      const ei = {
        isReady: vi.fn().mockReturnValue(true),
        // Corpus embed hangs forever — simulates thousands of pending chunks.
        embed: vi.fn().mockImplementation(() => new Promise<never>(() => undefined)),
      };
      vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/README.md')] as never);
      vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('# Title\n\nprose body') as never);

      const retriever = new ChunkRetriever(ei as never);
      const result = retriever.retrieve('query', 5);
      // Budget elapses → retrieve resolves with what's available (nothing).
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(result).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('name is "chunks"', () => {
    expect(new ChunkRetriever(null).name).toBe('chunks');
  });

  it('isReady returns false when embeddingIndex is null', () => {
    expect(new ChunkRetriever(null).isReady()).toBe(false);
  });

  it('isReady returns false when embeddingIndex is not ready', () => {
    const ei = makeEmbeddingIndex({ ready: false });
    expect(new ChunkRetriever(ei as never).isReady()).toBe(false);
  });

  it('isReady returns true when embeddingIndex is ready', () => {
    const ei = makeEmbeddingIndex({ ready: true });
    expect(new ChunkRetriever(ei as never).isReady()).toBe(true);
  });

  it('returns empty array when not ready', async () => {
    const r = new ChunkRetriever(null);
    await expect(r.retrieve('hello', 5)).resolves.toEqual([]);
  });

  it('returns empty array when no files are found', async () => {
    const ei = makeEmbeddingIndex();
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([]);
    const hits = await new ChunkRetriever(ei as never).retrieve('hello', 5);
    expect(hits).toEqual([]);
  });

  it('calls embed for discovered file content', async () => {
    const ei = makeEmbeddingIndex();
    const content = '## Getting Started\n\nRun npm install to set up the project.';

    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/README.md')]);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(content) as never);

    const retriever = new ChunkRetriever(ei as never);
    await retriever.retrieve('npm install', 5);

    // embed called at least once for the chunk content
    expect(ei.embed).toHaveBeenCalled();
  });

  it('hit ids are prefixed with "chunks:"', async () => {
    const ei = makeEmbeddingIndex();
    // Use vectors with high cosine similarity between query and chunk.
    const sharedVec = new Float32Array(384).fill(0.5);
    ei.embed.mockResolvedValue(sharedVec);

    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/NOTES.txt')]);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(
      Buffer.from('Useful prose documentation for testing retrieval.') as never,
    );

    const retriever = new ChunkRetriever(ei as never);
    // First call indexes the file.
    await retriever.retrieve('useful prose', 5);
    // Second call searches with the same vector (high similarity).
    const hits = await retriever.retrieve('useful prose', 5);
    for (const h of hits) {
      expect(h.id).toMatch(/^chunks:/);
    }
    // At least one hit should have been returned.
    expect(hits.length).toBeGreaterThan(0);
  });

  it('does not re-embed unchanged files on second retrieve', async () => {
    const ei = makeEmbeddingIndex();
    const content = 'Stable content that does not change between calls.';

    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/stable.md')]);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(content) as never);

    const retriever = new ChunkRetriever(ei as never);
    await retriever.retrieve('stable', 5);
    const callsAfterFirst = ei.embed.mock.calls.length;

    // Second call — content unchanged — only the query embed fires.
    await retriever.retrieve('stable', 5);
    const additionalCalls = ei.embed.mock.calls.length - callsAfterFirst;
    expect(additionalCalls).toBe(1); // only query embed
  });

  it('re-embeds a file when content changes', async () => {
    const ei = makeEmbeddingIndex();

    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/changing.md')]);
    // .sidecarignore is read through the same API; only the document changes.
    let docReads = 0;
    vi.spyOn(workspace.fs, 'readFile').mockImplementation((async (uri: { fsPath: string }) => {
      if (uri.fsPath.endsWith('.sidecarignore')) throw new Error('ENOENT');
      return Buffer.from(docReads++ === 0 ? 'Original content here.' : 'Updated content — now different, new hash.');
    }) as never);

    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const retriever = new ChunkRetriever(ei as never);
    await retriever.retrieve('content', 5);
    const callsAfterFirst = ei.embed.mock.calls.length;

    // Second retrieve after the re-sync interval: different content → re-embed
    // (query + at least 1 chunk embed).
    now += CHUNK_RESYNC_INTERVAL_MS;
    await retriever.retrieve('content', 5);
    const additionalCalls = ei.embed.mock.calls.length - callsAfterFirst;
    expect(additionalCalls).toBeGreaterThan(1);
    clock.mockRestore();
  });

  // #559: every turn built a new retriever and re-synced, re-reading and
  // re-embedding the whole prose corpus.
  it('does not re-read the corpus on a query inside the re-sync interval', async () => {
    const ei = makeEmbeddingIndex();
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/doc.md')]);
    const read = vi.spyOn(workspace.fs, 'readFile').mockImplementation((async (uri: { fsPath: string }) => {
      if (uri.fsPath.endsWith('.sidecarignore')) throw new Error('ENOENT');
      return Buffer.from('Some prose content.');
    }) as never);
    const retriever = ChunkRetriever.for(ei as never);
    await retriever.retrieve('prose', 5);
    const reads = read.mock.calls.length;
    await ChunkRetriever.for(ei as never).retrieve('prose', 5);
    expect(read.mock.calls.length).toBe(reads);
    expect(ChunkRetriever.for(ei as never)).toBe(retriever);
  });

  it('skips a prose file over 100 KB without reading it', async () => {
    const ei = makeEmbeddingIndex();
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/logs/run.txt')]);
    vi.spyOn(workspace.fs, 'stat').mockResolvedValue({ size: 200 * 1024 * 1024 } as never);
    const read = vi.spyOn(workspace.fs, 'readFile').mockImplementation((async (uri: { fsPath: string }) => {
      if (uri.fsPath.endsWith('.sidecarignore')) throw new Error('ENOENT');
      return Buffer.from('huge');
    }) as never);
    await new ChunkRetriever(ei as never).retrieve('anything', 5);
    expect(read.mock.calls.some(([u]) => (u as { fsPath: string }).fsPath.endsWith('run.txt'))).toBe(false);
  });

  it('skips unreadable files gracefully', async () => {
    const ei = makeEmbeddingIndex();
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/bad.md')]);
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(new Error('EACCES'));

    const retriever = new ChunkRetriever(ei as never);
    await expect(retriever.retrieve('anything', 5)).resolves.toEqual([]);
  });

  it('deduplicates the same URI returned by multiple patterns', async () => {
    const ei = makeEmbeddingIndex();
    // findFiles always returns the same URI regardless of pattern.
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/README.md')]);
    const readFileSpy = vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('Content.') as never);

    const retriever = new ChunkRetriever(ei as never);
    await retriever.retrieve('content', 5);

    // README.md is read exactly once despite 4 patterns returning the same URI
    // (.sidecarignore is read through the same API, once).
    const docReads = readFileSpy.mock.calls.filter(
      (c) => !String((c[0] as { fsPath: string }).fsPath).endsWith('.sidecarignore'),
    );
    expect(docReads).toHaveLength(1);
  });

  it('returns empty array when embed returns null for query', async () => {
    const ei = makeEmbeddingIndex();
    const sharedVec = new Float32Array(384).fill(0.5);
    // Chunk embeds succeed, query embed returns null.
    ei.embed.mockResolvedValueOnce(sharedVec); // chunk embed
    ei.embed.mockResolvedValueOnce(null); // query embed

    vi.spyOn(workspace, 'findFiles').mockResolvedValue([fakeUri('/mock-workspace/guide.md')]);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(
      Buffer.from('Guide text content here for retrieval testing.') as never,
    );

    const retriever = new ChunkRetriever(ei as never);
    await retriever.retrieve('guide', 5); // indexes file
    // Second call: query embed returns null.
    ei.embed.mockResolvedValue(null);
    const hits = await retriever.retrieve('guide', 5);
    expect(hits).toEqual([]);
  });

  // .sidecarignore and the credential-file rule used to apply only to the
  // workspace index; this retriever read every matching file regardless.
  it("skips .sidecarignore'd and credential files", async () => {
    const ei = makeEmbeddingIndex();
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([
      fakeUri('/mock-workspace/private/notes.md'),
      fakeUri('/mock-workspace/token.json'),
      fakeUri('/mock-workspace/guide.md'),
    ]);
    const readFileSpy = vi
      .spyOn(workspace.fs, 'readFile')
      .mockImplementation((async (uri: { fsPath: string }) =>
        Buffer.from(uri.fsPath.endsWith('.sidecarignore') ? 'private/' : 'Some text.')) as never);

    await new ChunkRetriever(ei as never).retrieve('text', 5);

    const read = readFileSpy.mock.calls
      .map((c) => String((c[0] as { fsPath: string }).fsPath).replace(/\\/g, '/'))
      .filter((p) => !p.endsWith('.sidecarignore'));
    expect(read).toEqual(['/mock-workspace/guide.md']);
  });
});
