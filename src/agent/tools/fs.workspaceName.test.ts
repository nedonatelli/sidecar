import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { workspace } from 'vscode';
import { readFile, writeFile, editFile, deleteFile } from './fs.js';
import { workspaceNamePrefix } from './shared.js';

// #670: in a workspace whose folder is named `app`, the model writes
// `app/answer.py` meaning the file at the root; from the root that lands at
// app/app/answer.py, and the write used to report success. Model-free: the
// real tool executors on a real temp workspace named `app` (the existence
// checks use the real disk), with workspace.fs spied to record what is read
// and written.

let base = '';
let root = '';
const ctx = (extra: Record<string, unknown> = {}) =>
  ({ config: { agentMode: 'agent' }, cwd: root, filesReadThisTurn: new Set<string>(), ...extra }) as never;
const fsPathOf = (uri: unknown) => path.resolve((uri as { fsPath: string }).fsPath);

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-670-'));
  root = path.join(base, 'app');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'answer.py'), 'print(42)\n');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

function spyDisk() {
  const reads = vi.spyOn(workspace.fs, 'readFile').mockImplementation(async (uri: unknown) => {
    const p = fsPathOf(uri);
    if (!fs.existsSync(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'FileNotFound' });
    return fs.readFileSync(p) as never;
  });
  const writes = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
  return { reads, writes };
}

describe('workspaceNamePrefix (#670)', () => {
  it('matches a path that starts with the workspace folder name when no such folder exists', () => {
    expect(workspaceNamePrefix('app/answer.py', ctx())).toEqual({ stripped: 'answer.py', name: 'app' });
    expect(workspaceNamePrefix('app/src/main.py', ctx())).toEqual({ stripped: 'src/main.py', name: 'app' });
  });

  it('leaves alone a real folder of that name, a ./ prefix, a bare name and other paths', () => {
    expect(workspaceNamePrefix('./app/answer.py', ctx())).toBeNull();
    expect(workspaceNamePrefix('app', ctx())).toBeNull();
    expect(workspaceNamePrefix('src/app/answer.py', ctx())).toBeNull();
    fs.mkdirSync(path.join(root, 'app'));
    expect(workspaceNamePrefix('app/answer.py', ctx())).toBeNull();
  });

  it('uses toolRuntime.workspaceName when the model sees the root under another name (Terminal-Bench)', () => {
    const renamed = path.join(base, 'root');
    fs.renameSync(root, renamed);
    root = renamed;
    expect(workspaceNamePrefix('app/answer.py', ctx())).toBeNull();
    expect(workspaceNamePrefix('app/answer.py', ctx({ toolRuntime: { workspaceName: 'app' } }))).toEqual({
      stripped: 'answer.py',
      name: 'app',
    });
  });
});

describe('write_file, edit_file and delete_file refuse app/x with no app/ folder (#670)', () => {
  it('write_file app/answer.py is refused, naming the root path and the ./ escape, and writes nothing', async () => {
    const { writes } = spyDisk();
    const err = await writeFile({ path: 'app/answer.py', content: 'print(1)\n' }, ctx()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/starts with "app\/", the workspace folder's own name/);
    expect((err as Error).message).toContain('use "answer.py"');
    expect((err as Error).message).toContain('use "./app/answer.py"');
    expect(writes).not.toHaveBeenCalled();
  });

  it('edit_file and delete_file are refused the same way', async () => {
    spyDisk();
    await expect(editFile({ path: 'app/answer.py', search: 'print(42)', replace: 'print(1)' }, ctx())).rejects.toThrow(
      /the workspace folder's own name/,
    );
    await expect(deleteFile({ path: 'app/answer.py' }, ctx())).rejects.toThrow(/the workspace folder's own name/);
  });

  it('./app/answer.py is not refused: it asks for a new app/ folder on purpose', async () => {
    const { writes } = spyDisk();
    await writeFile({ path: './app/answer.py', content: 'print(1)\n' }, ctx()).catch(() => undefined);
    expect(writes.mock.calls.map((c) => fsPathOf(c[0]))).toContain(path.join(root, 'app', 'answer.py'));
  });

  it('with a real app/ folder, write_file app/answer.py writes inside it, as before', async () => {
    fs.mkdirSync(path.join(root, 'app'));
    const { writes } = spyDisk();
    await writeFile({ path: 'app/answer.py', content: 'print(1)\n' }, ctx());
    expect(writes.mock.calls.map((c) => fsPathOf(c[0]))).toContain(path.join(root, 'app', 'answer.py'));
  });
});

describe('read_file app/x reads the root file when there is no app/ folder (#670)', () => {
  it('reads answer.py at the root and says so', async () => {
    const { reads } = spyDisk();
    const out = await readFile({ path: 'app/answer.py' }, ctx());
    expect(out).toMatch(/^Note: read "answer\.py"\./);
    expect(out).toContain('print(42)');
    expect(reads.mock.calls.map((c) => fsPathOf(c[0]))).toContain(path.join(root, 'answer.py'));
  });

  it('with a real app/ folder, reads inside it with no note, as before', async () => {
    fs.mkdirSync(path.join(root, 'app'));
    fs.writeFileSync(path.join(root, 'app', 'answer.py'), 'print(7)\n');
    spyDisk();
    const out = await readFile({ path: 'app/answer.py' }, ctx());
    expect(out).not.toMatch(/^Note:/);
    expect(out).toContain('print(7)');
  });

  it('when the root file does not exist either, fails as a missing file', async () => {
    fs.rmSync(path.join(root, 'answer.py'));
    spyDisk();
    await expect(readFile({ path: 'app/answer.py' }, ctx())).rejects.toThrow(/not found/i);
  });
});
