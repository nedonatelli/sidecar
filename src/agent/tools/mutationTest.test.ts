import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspace } from 'vscode';

vi.mock('./shell.js', () => ({ runVerificationCommand: vi.fn() }));
import { runVerificationCommand } from './shell.js';
import { mutationTools } from './mutationTest.js';

const exec = mutationTools[0].executor;
const ORIGINAL = 'def below(a, b):\n    return a < b\n';

let fileContent = ORIGINAL;
let root = '';
const origFolders = workspace.workspaceFolders;

// A real folder: the run's backup of the original is written to disk.
afterEach(() => {
  (workspace as { workspaceFolders: unknown }).workspaceFolders = origFolders;
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-mut-')));
  (workspace as { workspaceFolders: unknown }).workspaceFolders = [
    { uri: { fsPath: root, path: root }, name: 'r', index: 0 },
  ];
  fileContent = ORIGINAL;
  vi.spyOn(workspace.fs, 'readFile').mockImplementation(async () => Buffer.from(fileContent));
  vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_uri: unknown, content: Uint8Array) => {
    fileContent = Buffer.from(content).toString('utf-8');
  });
});

/** Wire runVerificationCommand to a "suite" predicate over the current file. */
function suite(passes: (content: string) => boolean): void {
  (runVerificationCommand as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
    exitCode: passes(fileContent) ? 0 : 1,
    output: 'test output',
    timedOut: false,
  }));
}

describe('mutation_test tool', () => {
  it('requires file and test_command', async () => {
    await expect(exec({ test_command: 'pytest' })).rejects.toThrow(/`file` is required/);
    await expect(exec({ file: 'm.py' })).rejects.toThrow(/`test_command` is required/);
  });

  it('skips when the baseline test does not pass on the original', async () => {
    suite(() => false); // never green
    const out = await exec({ file: 'm.py', test_command: 'pytest' });
    expect(out).toMatch(/baseline test command did not pass/i);
  });

  it('reports 100% when a strong suite kills every mutant', async () => {
    suite((c) => c === ORIGINAL); // fails on any mutation
    const out = await exec({ file: 'm.py', test_command: 'pytest', operators: ['relational'] });
    expect(out).toContain('mutation score 100%');
    expect(out).toMatch(/All \d+ mutants killed/);
    expect(fileContent).toBe(ORIGINAL); // restored
  });

  it('keeps the original on disk while a mutant is in the file, and not after (#566)', async () => {
    const dir = path.join(root, '.sidecar', 'cache', 'mutation');
    const backups: string[] = [];
    suite((c) => {
      if (c !== ORIGINAL) backups.push(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf-8'));
      return c === ORIGINAL;
    });
    await exec({ file: 'm.py', test_command: 'pytest', operators: ['relational'] });
    expect(backups.length).toBeGreaterThan(0);
    for (const b of backups) expect(Buffer.from(JSON.parse(b).original, 'base64').toString()).toBe(ORIGINAL);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('lists surviving mutants when a weak suite catches nothing', async () => {
    suite(() => true); // always green — catches nothing
    const out = await exec({ file: 'm.py', test_command: 'pytest', operators: ['relational'] });
    expect(out).toContain('mutation score 0%');
    expect(out).toMatch(/surviving mutant/i);
    expect(out).toContain('m.py:2'); // the `<` on line 2
    expect(fileContent).toBe(ORIGINAL); // restored
  });

  it('honors the max_mutants cap', async () => {
    const MULTI = 'x = a < b < c < d < e'; // 4 relational mutants
    fileContent = MULTI;
    let runs = 0;
    (runVerificationCommand as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      runs++;
      return { exitCode: fileContent === MULTI ? 0 : 1, output: '', timedOut: false };
    });
    await exec({ file: 'm.py', test_command: 'pytest', operators: ['relational'], max_mutants: 2 });
    // 1 baseline run + at most 2 mutant runs (cap), not all 4.
    expect(runs).toBeLessThanOrEqual(3);
  });

  // In a shadow the mutants are written under context.cwd, so the test runs
  // must get the same context or they run on the main tree. (#427)
  it('runs the test command with the tool context, so a shadow run tests the shadow', async () => {
    suite((c) => c === ORIGINAL);
    const spy = runVerificationCommand as unknown as ReturnType<typeof vi.fn>;
    spy.mockClear();
    const ctx = { cwd: '/tmp/.sidecar/shadows/task-1' };
    await exec({ file: 'm.py', test_command: 'pytest', operators: ['relational'] }, ctx as never);
    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) expect(call[3]).toBe(ctx);
  });
});

// The restore decoded and re-encoded the file as UTF-8, permanently changing
// Latin-1 / cp1252 / UTF-16 source bytes. (#139)
describe('mutation_test tool — file bytes', () => {
  it('refuses a file that is not UTF-8, and leaves its bytes alone', async () => {
    const latin1 = Buffer.from('# caf\xe9\ndef below(a, b):\n    return a < b\n', 'latin1');
    const writeFile = vi.spyOn(workspace.fs, 'writeFile');
    writeFile.mockClear();
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(latin1 as never);
    suite(() => true);
    await expect(exec({ file: 'm.py', test_command: 'pytest' })).rejects.toThrow(/not UTF-8/);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('restores the exact original bytes', async () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ORIGINAL.replace(/\n/g, '\r\n'))]);
    let disk: Buffer = bom;
    vi.spyOn(workspace.fs, 'readFile').mockImplementation(async () => disk);
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_u: unknown, c: Uint8Array) => {
      disk = Buffer.from(c);
    });
    (runVerificationCommand as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      exitCode: 0,
      output: '',
      timedOut: false,
    });
    await exec({ file: 'm.py', test_command: 'pytest', operators: ['relational'] });
    expect(disk.equals(bom)).toBe(true);
  });
});

describe('mutation_test tool — where it may write', () => {
  it.each(['.git/hooks/pre-commit', '../outside.py', '.env', '.sidecar/settings.json'])(
    'refuses %s without writing',
    async (file) => {
      const writeFile = vi.spyOn(workspace.fs, 'writeFile');
      writeFile.mockClear();
      suite(() => true);
      await expect(exec({ file, test_command: 'pytest' })).rejects.toThrow();
      expect(writeFile).not.toHaveBeenCalled();
    },
  );

  it('takes an absolute path inside the workspace relative to it', async () => {
    suite((c) => c === ORIGINAL);
    const out = await exec({ file: path.join(root, 'm.py'), test_command: 'pytest' });
    expect(out).not.toMatch(/^Error: /);
    expect(out).toContain('m.py');
  });
});
