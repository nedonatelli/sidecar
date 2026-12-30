import { spawnSync } from 'child_process';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspace, Uri } from 'vscode';
import {
  realWorkspaceRelative,
  realPathRefusal,
  validateFilePath,
  isProtectedWritePath,
  isSensitiveFile,
  workspaceRelativeFromAbsolute,
  isWorkspaceRootPath,
} from './shared.js';
import { readFile, writeFile } from './fs.js';
import { checkGrepPath } from './search.js';
import { detectIrrecoverable } from '../executor/irrecoverableDetector.js';
import { resolveAtReferences } from '../../config/workspace.js';

// Path checks used to judge the name a path was GIVEN. A link inside the
// workspace that leads out of it, or another name for a credential or
// protected file, passed every check and was read or written.

let base: string;
let root: string;
let outside: string;

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'realpath-'));
  root = path.join(base, 'ws');
  outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'aws-credentials'), 'aws_secret_access_key=SECRET\n');
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, '.env'), 'TOKEN=SECRET\n');
  // A junction needs no privileges on Windows; elsewhere it is a symlink.
  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const ctx = () => ({ cwd: root }) as never;
const realFsRead = async (uri: { fsPath: string }) => fs.readFileSync(uri.fsPath);

describe('realWorkspaceRelative', () => {
  it('follows a link out of the workspace', () => {
    expect(realWorkspaceRelative(root, 'linked/aws-credentials')).toBeNull();
    expect(realWorkspaceRelative(root, 'linked')).toBeNull();
  });

  it('keeps an ordinary path, and a not-yet-existing one, inside', () => {
    expect(realWorkspaceRelative(root, 'src/a.ts')).toBe('src/a.ts');
    expect(realWorkspaceRelative(root, 'src/new/b.ts')).toBe('src/new/b.ts');
  });

  it('judges a link whose target is missing by that target', () => {
    fs.symlinkSync(path.join(outside, 'missing'), path.join(root, 'broken-out'), 'junction');
    fs.symlinkSync(path.join(root, 'src', 'missing'), path.join(root, 'broken-in'), 'junction');
    expect(realWorkspaceRelative(root, 'broken-out')).toBeNull();
    expect(realWorkspaceRelative(root, 'broken-out/x.txt')).toBeNull();
    expect(realWorkspaceRelative(root, 'broken-in/x.txt')).toBe('src/missing/x.txt');
  });

  // Writing through a file symlink creates its target. Creating one needs a
  // privilege on Windows, so the test runs where the link can be made.
  it('refuses a write through a file link to a missing file outside', (ctx) => {
    try {
      fs.symlinkSync(path.join(outside, 'planted.txt'), path.join(root, 'notes.txt'), 'file');
      fs.symlinkSync('loop', path.join(root, 'loop'), 'file');
    } catch {
      ctx.skip();
    }
    expect(realPathRefusal(root, 'notes.txt', 'write')).toMatch(/outside the workspace/);
    expect(realWorkspaceRelative(root, 'loop')).toBeNull();
  });
});

describe('approval-free reads judge the real target', () => {
  it('read_file refuses a file reached through a link out of the workspace', async () => {
    vi.spyOn(workspace.fs, 'readFile').mockImplementation(realFsRead as never);
    await expect(readFile({ path: 'linked/aws-credentials' }, ctx())).rejects.toThrow(/outside the workspace/);
  });

  it('grep refuses a path that leads out of the workspace', () => {
    expect(checkGrepPath('linked', root)).toMatch(/outside the workspace/);
    expect(checkGrepPath('src', root)).toBeNull();
  });

  it('@file: refuses credential files and links out of the workspace', async () => {
    const saved = workspace.workspaceFolders;
    (workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: Uri.file(root), name: 'ws', index: 0 }];
    vi.spyOn(workspace.fs, 'readFile').mockImplementation(realFsRead as never);
    try {
      const out = await resolveAtReferences('see @file:.env and @file:linked/aws-credentials and @file:src/a.ts');
      expect(out).not.toContain('SECRET');
      expect(out).toContain('export const a = 1;');
    } finally {
      (workspace as { workspaceFolders: unknown }).workspaceFolders = saved;
    }
  });
});

describe('writes judge the real target', () => {
  it('write_file refuses a path through a link out of the workspace', async () => {
    await expect(writeFile({ path: 'linked/planted.txt', content: 'x' }, ctx())).rejects.toThrow(
      /outside the workspace/,
    );
    expect(fs.existsSync(path.join(outside, 'planted.txt'))).toBe(false);
  });

  it('refuses NTFS stream names', () => {
    expect(validateFilePath('.env::$DATA')).toMatch(/":" is not allowed/);
    expect(validateFilePath('src/a.ts:hidden')).toMatch(/":" is not allowed/);
  });
});

// 8.3 short names exist only on NTFS volumes that generate them; the test
// runs where `SIDECA~1` actually resolves.
describe('Windows short names', () => {
  const shortNamesWork = () => {
    if (process.platform !== 'win32') return false;
    fs.mkdirSync(path.join(root, '.sidecar', 'memory'), { recursive: true });
    return fs.existsSync(path.join(root, 'SIDECA~1'));
  };

  it('a short name for protected state or a credential file is judged by its long name', (ctx) => {
    if (!shortNamesWork()) ctx.skip();
    expect(realPathRefusal(root, 'SIDECA~1/memory/agent-memories.json', 'write')).toMatch(/\.sidecar\/memory/);
    expect(realPathRefusal(root, 'ENV~1', 'read')).toMatch(/credential file/);
  });
});

describe('protected and command-running files', () => {
  it.each([
    '.git/hooks/pre-commit',
    '.git/config',
    '.sidecar/audit-buffer/state.json',
    '.sidecar/policy.json',
    '.sidecar/facets/x.md',
  ])('refuses agent writes to %s', (p) => {
    expect(isProtectedWritePath(p)).not.toBeNull();
  });

  it.each([
    '.vscode/tasks.json',
    '.vscode/settings.json',
    '.mcp.json',
    '.husky/pre-commit',
    '.pre-commit-config.yaml',
    '.envrc',
  ])('a write to %s always needs confirmation', (p) => {
    expect(
      detectIrrecoverable({ type: 'tool_use', id: 'x', name: 'write_file', input: { path: p, content: '' } }),
    ).not.toBeNull();
    expect(detectIrrecoverable({ type: 'tool_use', id: 'x', name: 'edit_file', input: { path: p } })).not.toBeNull();
  });

  it('ordinary source files need no extra confirmation', () => {
    expect(
      detectIrrecoverable({ type: 'tool_use', id: 'x', name: 'write_file', input: { path: 'src/a.ts' } }),
    ).toBeNull();
  });

  it('refuses a command-running file reached under another name', () => {
    fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
    fs.symlinkSync(path.join(root, '.vscode'), path.join(root, 'vsc'), 'junction');
    expect(realPathRefusal(root, 'vsc/tasks.json', 'write')).toMatch(/another name/);
    expect(realPathRefusal(root, '.vscode/tasks.json', 'write')).toBeNull();
  });
});

// #503: nemotron-3.5-lightning sent the workspace's own absolute path, as the
// shell's `pwd` printed it, and every file tool refused it. It is now read as
// the relative path, and that relative path still meets every check.
describe('workspaceRelativeFromAbsolute', () => {
  it('reads a path inside the root as the relative path, and the root itself not at all', () => {
    expect(workspaceRelativeFromAbsolute(root, path.join(root, 'src', 'a.ts'))).toBe('src/a.ts');
    expect(workspaceRelativeFromAbsolute(root, path.join(root, 'src', 'new', 'b.ts'))).toBe('src/new/b.ts');
    expect(workspaceRelativeFromAbsolute(root, root)).toBeNull();
  });

  it('leaves a path outside the root, or climbing out of it, to be refused', () => {
    expect(workspaceRelativeFromAbsolute(root, path.join(outside, 'aws-credentials'))).toBeNull();
    expect(workspaceRelativeFromAbsolute(root, path.join(root, '..', 'outside', 'x'))).toBeNull();
    expect(workspaceRelativeFromAbsolute(root, `${root}-sibling${path.sep}a.ts`)).toBeNull();
    expect(workspaceRelativeFromAbsolute(root, 'src/a.ts')).toBeNull();
  });

  it('a path through a link out of the root becomes relative and is still refused', () => {
    const rel = workspaceRelativeFromAbsolute(root, path.join(root, 'linked', 'aws-credentials'));
    expect(rel).toBe('linked/aws-credentials');
    expect(realPathRefusal(root, rel!, 'read')).toMatch(/resolves outside the workspace/);
  });

  it('a credential file inside the root is still refused by name', () => {
    expect(workspaceRelativeFromAbsolute(root, path.join(root, '.env'))).toBe('.env');
    expect(isSensitiveFile('.env')).toBe(true);
  });

  it('a protected path keeps its protection', () => {
    const rel = workspaceRelativeFromAbsolute(root, path.join(root, '.git', 'config'));
    expect(rel).toBe('.git/config');
    expect(isProtectedWritePath(rel!)).not.toBeNull();
  });

  describe('Windows forms', () => {
    const winRoot = 'C:\\Users\\me\\repo';
    const rel = (p: string) => workspaceRelativeFromAbsolute(winRoot, p, 'win32');

    it('reads the Git Bash /c/ form, forward slashes and another letter case as the same path', () => {
      expect(rel('/c/Users/me/repo/django/db/models.py')).toBe('django/db/models.py');
      expect(rel('C:/Users/me/repo/django/db/models.py')).toBe('django/db/models.py');
      expect(rel('c:\\users\\ME\\Repo\\a.py')).toBe('a.py');
    });

    it('refuses other drives, other folders and POSIX paths that name nothing on Windows', () => {
      expect(rel('/d/Users/me/repo/a.py')).toBeNull();
      expect(rel('/c/Users/me/repo2/a.py')).toBeNull();
      expect(rel('/c/Users/me/repo/../other/a.py')).toBeNull();
      expect(rel('/home/user/repo/a.py')).toBeNull();
    });

    it.runIf(process.platform === 'win32')('reads /tmp/ as the temp folder Git for Windows mounts there', () => {
      const tmpRoot = path.join(os.tmpdir(), 'swe-repo-django_django');
      expect(workspaceRelativeFromAbsolute(tmpRoot, '/tmp/swe-repo-django_django/django/forms/widgets.py')).toBe(
        'django/forms/widgets.py',
      );
      expect(workspaceRelativeFromAbsolute(tmpRoot, '/tmp/test_fix.py')).toBeNull();
    });
  });
});

// #679: `list_directory /app` was refused in 4 of 6 Terminal-Bench runs, since
// the root's own absolute path had no relative form to be read as.
describe('isWorkspaceRootPath', () => {
  it('matches the root itself, with or without a trailing slash, and nothing else', () => {
    expect(isWorkspaceRootPath(root, root)).toBe(true);
    expect(isWorkspaceRootPath(root, root + path.sep)).toBe(true);
    expect(isWorkspaceRootPath(root, path.join(root, 'src'))).toBe(false);
    expect(isWorkspaceRootPath(root, base)).toBe(false);
    expect(isWorkspaceRootPath(root, outside)).toBe(false);
    expect(isWorkspaceRootPath(root, '.')).toBe(false);
    expect(isWorkspaceRootPath(root, '')).toBe(false);
  });

  it('matches a root reached through a link by either name', () => {
    const linkedRoot = path.join(base, 'ws-link');
    fs.symlinkSync(root, linkedRoot, 'junction');
    expect(isWorkspaceRootPath(linkedRoot, root)).toBe(true);
    expect(isWorkspaceRootPath(linkedRoot, linkedRoot)).toBe(true);
  });

  // A Windows 8.3 short name (`RUNNER~1` on CI runners) spells the same root.
  it.skipIf(process.platform !== 'win32')('matches the root by its 8.3 short name', () => {
    const longRoot = path.join(base, 'long folder name for 8dot3');
    fs.mkdirSync(longRoot, { recursive: true });
    const out = spawnSync('cmd', ['/d', '/s', '/c', `for %I in ("${longRoot}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
    });
    const shortRoot = out.stdout.trim();
    if (!shortRoot || shortRoot.toLowerCase() === longRoot.toLowerCase()) return; // 8.3 names off on this volume
    expect(isWorkspaceRootPath(longRoot, shortRoot)).toBe(true);
    expect(isWorkspaceRootPath(shortRoot, longRoot)).toBe(true);
    expect(isWorkspaceRootPath(longRoot, path.join(shortRoot, 'src'))).toBe(false);
  });

  it('reads the Windows forms of the root', () => {
    const winRoot = 'C:\\Users\\me\\repo';
    expect(isWorkspaceRootPath(winRoot, '/c/Users/me/repo', 'win32')).toBe(true);
    expect(isWorkspaceRootPath(winRoot, 'c:/users/ME/repo/', 'win32')).toBe(true);
    expect(isWorkspaceRootPath(winRoot, 'C:\\Users\\me\\repo2', 'win32')).toBe(false);
    expect(isWorkspaceRootPath(winRoot, '/d/Users/me/repo', 'win32')).toBe(false);
  });

  it('leaves workspaceRelativeFromAbsolute returning null for the root', () => {
    expect(workspaceRelativeFromAbsolute(root, root)).toBeNull();
  });
});
