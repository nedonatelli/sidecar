import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspace, FileType } from 'vscode';
import type { RegisteredTool } from '../../src/agent/tools/shared.js';
import { readFile, writeFile, listDirectory } from '../../src/agent/tools/fs.js';
import { pathMappedTools, type PathMap } from './pathMap.js';

// Model-free: SideCar's real file tools, wrapped as the Terminal-Bench runner
// wraps them, given the container paths a model writes. Before, `/app/x` was
// turned into the host's absolute path and every file tool refused it
// ("absolute paths are not allowed"), seen live in freecad-spring-clip.

let host: string;
let tools: Map<string, RegisteredTool>;

beforeAll(() => {
  host = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-pathmap-'));
  fs.mkdirSync(path.join(host, 'src'));
  fs.writeFileSync(path.join(host, 'src', 'a.py'), 'print("a")\n');
  vi.spyOn(workspace.fs, 'readFile').mockImplementation((async (uri: { fsPath: string }) =>
    fs.readFileSync(uri.fsPath)) as never);
  vi.spyOn(workspace.fs, 'writeFile').mockImplementation((async (uri: { fsPath: string }, data: Uint8Array) => {
    fs.mkdirSync(path.dirname(uri.fsPath), { recursive: true });
    fs.writeFileSync(uri.fsPath, data);
  }) as never);
  vi.spyOn(workspace.fs, 'stat').mockImplementation((async (uri: { fsPath: string }) => {
    const st = fs.statSync(uri.fsPath);
    return { type: st.isDirectory() ? FileType.Directory : FileType.File, size: st.size, ctime: 0, mtime: 0 };
  }) as never);
  vi.spyOn(workspace.fs, 'readDirectory').mockImplementation((async (uri: { fsPath: string }) =>
    fs
      .readdirSync(uri.fsPath, { withFileTypes: true })
      .map((d) => [d.name, d.isDirectory() ? FileType.Directory : FileType.File])) as never);
  vi.spyOn(workspace.fs, 'createDirectory').mockImplementation((async (uri: { fsPath: string }) => {
    fs.mkdirSync(uri.fsPath, { recursive: true });
  }) as never);

  const map: PathMap = { hostRoot: host, taskRoot: '/app' };
  const registry = new Map<string, RegisteredTool>(
    (
      [
        ['read_file', readFile],
        ['write_file', writeFile],
        ['list_directory', listDirectory],
      ] as const
    ).map(([name, executor]) => [
      name,
      {
        definition: { name, description: name, input_schema: { type: 'object', properties: {} } },
        executor,
        requiresApproval: false,
      } as RegisteredTool,
    ]),
  );
  tools = new Map(
    pathMappedTools([], [...registry.keys()], (n) => registry.get(n), map).map((t) => [t.definition.name, t]),
  );
});

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(host, { recursive: true, force: true });
});

const run = (name: string, input: Record<string, unknown>) =>
  tools.get(name)!.executor(input, { cwd: host } as never) as Promise<string>;

describe('the real file tools behind the runner mapping', () => {
  it('writes /app/x to x at the workspace root', async () => {
    await run('write_file', { path: '/app/answer.py', content: 'print(42)\n' });
    expect(fs.readFileSync(path.join(host, 'answer.py'), 'utf8')).toBe('print(42)\n');
    expect(fs.existsSync(path.join(host, 'app'))).toBe(false);
  });

  it('reads /app/src/a.py', async () => {
    expect(await run('read_file', { path: '/app/src/a.py' })).toContain('print("a")');
  });

  it('lists /app as the workspace root', async () => {
    const out = await run('list_directory', { path: '/app' });
    expect(out).toContain('src');
    expect(out).not.toMatch(/absolute paths are not allowed/);
  });

  it('never shows the host folder in what the tools return', async () => {
    const out = await run('read_file', { path: '/app/src/a.py' });
    expect(out).not.toContain(host);
  });
});
