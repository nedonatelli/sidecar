import { describe, it, expect, vi, beforeEach } from 'vitest';

// Using vi.hoisted to prevent hoisting issues with vi.mock
const { mockFs } = vi.hoisted(() => ({
  mockFs: {
    createDirectory: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn(),
    writeFile: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn(),
    readDirectory: vi.fn(),
  },
}));

vi.mock('vscode', () => ({
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/project' } }],
    fs: mockFs,
  },
  Uri: {
    file: (p: string) => ({ fsPath: p, path: p }),
    joinPath: (base: { fsPath: string }, ...segs: string[]) => {
      const joined = base.fsPath + '/' + segs.join('/');
      return { fsPath: joined, path: joined };
    },
  },
}));

import { SidecarDir } from './sidecarDir.js';

describe('SidecarDir', () => {
  let dir: SidecarDir;

  beforeEach(() => {
    dir = new SidecarDir();
    vi.clearAllMocks();
  });

  it('initializes and creates directory structure', async () => {
    const result = await dir.initialize();
    expect(result).toBe(true);
    expect(dir.isReady()).toBe(true);
    expect(mockFs.createDirectory).toHaveBeenCalled();
  });

  it('getPath returns absolute path', async () => {
    await dir.initialize();
    const p = dir.getPath('cache', 'index.json');
    expect(p).toContain('.sidecar');
    expect(p).toContain('cache');
    expect(p).toContain('index.json');
  });

  it('readJson returns parsed JSON', async () => {
    await dir.initialize();
    mockFs.readFile.mockResolvedValue(Buffer.from('{"key": "value"}'));
    const data = await dir.readJson('cache/test.json');
    expect(data).toEqual({ key: 'value' });
  });

  it('readJson returns null for missing files', async () => {
    await dir.initialize();
    mockFs.readFile.mockRejectedValue(new Error('ENOENT'));
    const data = await dir.readJson('cache/missing.json');
    expect(data).toBeNull();
  });

  it('readJson returns null for invalid JSON', async () => {
    await dir.initialize();
    mockFs.readFile.mockResolvedValue(Buffer.from('not json'));
    const data = await dir.readJson('cache/bad.json');
    expect(data).toBeNull();
  });

  it('writeJson writes formatted JSON', async () => {
    await dir.initialize();
    await dir.writeJson('cache/out.json', { hello: 'world' });
    expect(mockFs.writeFile).toHaveBeenCalled();
    const written = mockFs.writeFile.mock.calls[mockFs.writeFile.mock.calls.length - 1][1];
    const parsed = JSON.parse(written.toString());
    expect(parsed).toEqual({ hello: 'world' });
  });

  it('throws if not initialized', () => {
    expect(() => dir.getPath('foo')).toThrow('not initialized');
  });

  it('isReady returns false before initialization', () => {
    expect(dir.isReady()).toBe(false);
  });

  it('writes .gitignore when stat throws (file missing)', async () => {
    mockFs.stat.mockRejectedValueOnce(new Error('ENOENT'));
    const result = await dir.initialize();
    expect(result).toBe(true);
    expect(mockFs.writeFile).toHaveBeenCalled();
    const calls = mockFs.writeFile.mock.calls;
    const gitignoreCall = calls.find((c: unknown[]) => {
      const uri = c[0] as { fsPath?: string; path?: string };
      return (uri?.path ?? uri?.fsPath ?? '').includes('.gitignore');
    });
    expect(gitignoreCall).toBeDefined();
  });

  it('appendJsonl creates a new file when it does not exist', async () => {
    await dir.initialize();
    mockFs.readFile.mockRejectedValueOnce(new Error('ENOENT'));
    await dir.appendJsonl('logs/api.jsonl', { event: 'test' });
    const calls = mockFs.writeFile.mock.calls;
    const lastCall = calls[calls.length - 1];
    const written = lastCall[1].toString();
    expect(written).toContain('"event":"test"');
    expect(written.endsWith('\n')).toBe(true);
  });

  it('appendJsonl appends to an existing file', async () => {
    await dir.initialize();
    const existing = Buffer.from('{"a":1}\n');
    mockFs.readFile.mockResolvedValueOnce(existing);
    await dir.appendJsonl('logs/api.jsonl', { b: 2 });
    const calls = mockFs.writeFile.mock.calls;
    const lastCall = calls[calls.length - 1];
    const written = lastCall[1].toString();
    expect(written).toContain('"a":1');
    expect(written).toContain('"b":2');
  });

  it('serializes concurrent appends without dropping lines', async () => {
    await dir.initialize();
    // Stateful in-memory file so the read-modify-write is realistic. The
    // `await Promise.resolve()` gaps let overlapping calls interleave, which
    // would make the un-serialized version lose all but the last line.
    let fileContent: Buffer | null = null;
    mockFs.readFile.mockImplementation(async () => {
      await Promise.resolve();
      if (fileContent === null) throw new Error('ENOENT');
      return fileContent;
    });
    mockFs.writeFile.mockImplementation(async (_uri: unknown, buf: Buffer) => {
      await Promise.resolve();
      fileContent = buf;
    });

    await Promise.all(Array.from({ length: 10 }, (_, i) => dir.appendJsonl('logs/api.jsonl', { i })));

    const lines = fileContent!.toString().trim().split('\n');
    expect(lines).toHaveLength(10);
    const ids = lines.map((l) => JSON.parse(l).i).sort((a, b) => a - b);
    expect(ids).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('a failed append does not poison later appends to the same file', async () => {
    await dir.initialize();
    mockFs.readFile.mockRejectedValue(new Error('ENOENT'));
    mockFs.writeFile.mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);

    await expect(dir.appendJsonl('logs/api.jsonl', { a: 1 })).rejects.toThrow('disk full');
    // The next append still runs rather than being stuck behind the rejected tail.
    await expect(dir.appendJsonl('logs/api.jsonl', { b: 2 })).resolves.toBeUndefined();
  });

  it('appendJsonl leaves the file alone when it exists but cannot be read', async () => {
    await dir.initialize();
    mockFs.writeFile.mockClear();
    mockFs.readFile.mockRejectedValueOnce(
      Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }),
    );
    await expect(dir.appendJsonl('logs/audit.jsonl', { a: 1 })).rejects.toThrow('EBUSY');
    expect(mockFs.writeFile).not.toHaveBeenCalled();
  });

  it('appendJsonl starts a file that VS Code reports as not found', async () => {
    await dir.initialize();
    mockFs.readFile.mockRejectedValueOnce(Object.assign(new Error('Unable to read file'), { code: 'FileNotFound' }));
    await dir.appendJsonl('logs/audit.jsonl', { a: 1 });
    const calls = mockFs.writeFile.mock.calls;
    expect(calls[calls.length - 1][1].toString()).toBe('{"a":1}\n');
  });

  it('writeText writes UTF-8 content', async () => {
    await dir.initialize();
    await dir.writeText('plans/foo.md', '# Plan');
    const calls = mockFs.writeFile.mock.calls;
    const lastCall = calls[calls.length - 1];
    expect(lastCall[1].toString()).toBe('# Plan');
  });

  it('readText returns string content', async () => {
    await dir.initialize();
    mockFs.readFile.mockResolvedValueOnce(Buffer.from('hello world'));
    const result = await dir.readText('plans/foo.md');
    expect(result).toBe('hello world');
  });

  it('readText returns null when file is missing', async () => {
    await dir.initialize();
    mockFs.readFile.mockRejectedValueOnce(new Error('ENOENT'));
    const result = await dir.readText('plans/missing.md');
    expect(result).toBeNull();
  });

  it('listFiles returns file names in a subdirectory', async () => {
    await dir.initialize();
    const mockEntries: [string, number][] = [
      ['file1.md', 1],
      ['file2.md', 1],
      ['subdir', 2],
    ];
    mockFs.readDirectory.mockResolvedValueOnce(mockEntries);
    const result = await dir.listFiles('plans');
    expect(result).toEqual(['file1.md', 'file2.md']);
  });

  it('listFiles returns empty array when directory is missing', async () => {
    await dir.initialize();
    mockFs.readDirectory.mockRejectedValueOnce(new Error('ENOENT'));
    const result = await dir.listFiles('plans');
    expect(result).toEqual([]);
  });

  // durable-instructions.json holds the user's own sentences: per-user state
  // that must not be committed. .gitignore files from older versions lack it.
  it('adds the durable-instructions line to an existing .gitignore that lacks it', async () => {
    mockFs.stat.mockResolvedValue({ type: 1 });
    mockFs.readFile.mockResolvedValue(Buffer.from('cache/\nsessions/\n'));
    mockFs.writeFile.mockClear();
    await new SidecarDir().initialize();
    const written = mockFs.writeFile.mock.calls.find((c: unknown[]) =>
      String((c[0] as { fsPath: string }).fsPath).endsWith('.gitignore'),
    );
    expect(String(written?.[1])).toContain('memory/durable-instructions.json');
  });

  // plans/ is committed, but plans/active.json is the crash-resume checkpoint:
  // the whole conversation, tool output included. It and history.db are added
  // to a .gitignore written before they were listed, and only the missing ones.
  it('adds the checkpoint and history lines to an existing .gitignore that lacks them', async () => {
    mockFs.stat.mockResolvedValue({ type: 1 });
    mockFs.readFile.mockResolvedValue(Buffer.from('cache/\nmemory/durable-instructions.json'));
    mockFs.writeFile.mockClear();
    await new SidecarDir().initialize();
    const written = mockFs.writeFile.mock.calls.find((c: unknown[]) =>
      String((c[0] as { fsPath: string }).fsPath).endsWith('.gitignore'),
    );
    expect(String(written?.[1])).toBe(
      'cache/\nmemory/durable-instructions.json\nplans/active.json\nhistory.db\nshadows/\nscheduled-patches/\n',
    );
  });

  it.each(['plans/', '/plans', 'plans/**'])('treats %s as covering the checkpoint', async (line) => {
    mockFs.stat.mockResolvedValue({ type: 1 });
    mockFs.readFile.mockResolvedValue(Buffer.from(`memory/\n${line}\nhistory.db\nshadows/\nscheduled-patches/\n`));
    mockFs.writeFile.mockClear();
    await new SidecarDir().initialize();
    const written = mockFs.writeFile.mock.calls.find((c: unknown[]) =>
      String((c[0] as { fsPath: string }).fsPath).endsWith('.gitignore'),
    );
    expect(written).toBeUndefined();
  });

  it('writes the checkpoint and history lines into a new .gitignore', async () => {
    mockFs.stat.mockRejectedValue(new Error('ENOENT'));
    mockFs.writeFile.mockClear();
    await new SidecarDir().initialize();
    const written = mockFs.writeFile.mock.calls.find((c: unknown[]) =>
      String((c[0] as { fsPath: string }).fsPath).endsWith('.gitignore'),
    );
    expect(String(written?.[1]).split('\n')).toEqual(expect.arrayContaining(['plans/active.json', 'history.db']));
  });

  // A .gitignore that ignores all of memory/ -- like this repo's own -- got the
  // redundant line on every activation, leaving a tracked file modified.
  it.each(['memory/', 'memory', '/memory/*', 'memory/durable-instructions.json'])(
    'leaves an existing .gitignore alone when %s already covers the file',
    async (line) => {
      mockFs.stat.mockResolvedValue({ type: 1 });
      mockFs.readFile.mockResolvedValue(
        Buffer.from(`cache/\n${line}\nplans/active.json\nhistory.db\nsessions/\nshadows/\nscheduled-patches/\n`),
      );
      mockFs.writeFile.mockClear();
      await new SidecarDir().initialize();
      const written = mockFs.writeFile.mock.calls.find((c: unknown[]) =>
        String((c[0] as { fsPath: string }).fsPath).endsWith('.gitignore'),
      );
      expect(written).toBeUndefined();
    },
  );

  // Shadow worktrees and unapplied scheduled patches are working copies.
  it('adds the shadows and scheduled-patches folders to an existing .gitignore', async () => {
    mockFs.stat.mockResolvedValue({ type: 1 });
    mockFs.readFile.mockResolvedValue(Buffer.from('memory/\nplans/active.json\nhistory.db\n'));
    mockFs.writeFile.mockClear();
    await new SidecarDir().initialize();
    const written = mockFs.writeFile.mock.calls.find((c: unknown[]) =>
      String((c[0] as { fsPath: string }).fsPath).endsWith('.gitignore'),
    );
    expect(String(written?.[1])).toBe('memory/\nplans/active.json\nhistory.db\nshadows/\nscheduled-patches/\n');
  });

  it.each(['shadows', '/shadows/', 'shadows/**'])('treats %s as covering the shadows folder', async (line) => {
    mockFs.stat.mockResolvedValue({ type: 1 });
    mockFs.readFile.mockResolvedValue(Buffer.from(`memory/\nplans/\nhistory.db\n${line}\nscheduled-patches/\n`));
    mockFs.writeFile.mockClear();
    await new SidecarDir().initialize();
    const written = mockFs.writeFile.mock.calls.find((c: unknown[]) =>
      String((c[0] as { fsPath: string }).fsPath).endsWith('.gitignore'),
    );
    expect(written).toBeUndefined();
  });
});
