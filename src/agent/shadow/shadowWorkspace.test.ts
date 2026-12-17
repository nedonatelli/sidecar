import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';

import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { ShadowWorkspace } from './shadowWorkspace.js';
import { workspace } from 'vscode';
import { runAgentLoopInSandbox, shadowReviewEntries } from './sandbox.js';

// These tests exercise real git operations against a real tmp repo.
// No way to mock git worktree semantics faithfully — the subtle
// behaviors (shared object DB, HEAD detachment, untracked-file diffs)
// only behave right with the real binary. The tmp-repo setup is cheap:
// `git init` + one commit takes ~50ms.
//
// Each test gets its own tmp repo + cleans up after itself so tests
// can run in parallel without stepping on each other's worktrees.

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function makeTmpRepo(): string {
  // realpathSync.native resolves the 8.3 short name Windows hands back from
  // os.tmpdir() when the user name is over eight characters -- a GitHub runner
  // gets C:/Users/RUNNER~1/... while `git worktree list` prints the long form
  // C:/Users/runneradmin/..., and the two never compare equal. It also collapses
  // the macOS /var -> /private/var symlink, which is the same bug wearing a hat.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-shadow-test-')));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  // Disable gpg signing in case the host has commit.gpgsign=true globally —
  // would otherwise hang or fail depending on the signing config.
  git(dir, ['config', 'commit.gpgsign', 'false']);
  // One initial commit so HEAD resolves.
  fs.writeFileSync(path.join(dir, 'README.md'), 'initial\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'initial']);
  return dir;
}

function rmTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort — a pending worktree lockfile might hold us up briefly.
  }
}

// `git worktree list` prints forward slashes even on Windows, while these
// fixture paths come from mkdtemp/path.join and carry backslashes. Compare
// both in git's form rather than asserting one against the other.
const gitPath = (p: string): string => p.replace(/\\/g, '/');

describe('ShadowWorkspace', () => {
  let mainRoot: string;

  beforeEach(() => {
    mainRoot = makeTmpRepo();
  });

  afterEach(() => {
    rmTmp(mainRoot);
  });

  describe('lifecycle', () => {
    it('creates a worktree at .sidecar/shadows/<id>/ and lists in git worktree list', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      await shadow.create();

      expect(fs.existsSync(shadow.path)).toBe(true);
      expect(shadow.path).toContain(path.join('.sidecar', 'shadows'));
      expect(shadow.isActive).toBe(true);

      const worktrees = git(mainRoot, ['worktree', 'list', '--porcelain']);
      expect(gitPath(worktrees)).toContain(gitPath(shadow.path));

      await shadow.dispose();
    });

    it('generates unique IDs for concurrent shadows on the same repo', async () => {
      const a = new ShadowWorkspace({ mainRoot });
      const b = new ShadowWorkspace({ mainRoot });
      expect(a.id).not.toBe(b.id);
      // Don't create both — one test's cleanup runs at a time and we
      // don't need full concurrency here, just ID uniqueness.
    });

    it('disposes cleanly — removes worktree and directory', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      await shadow.create();
      expect(fs.existsSync(shadow.path)).toBe(true);

      await shadow.dispose();
      expect(fs.existsSync(shadow.path)).toBe(false);
      expect(shadow.isActive).toBe(false);
    });

    it('dispose is idempotent', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      await shadow.create();
      await shadow.dispose();
      await expect(shadow.dispose()).resolves.toBeUndefined();
    });

    it('throws when diff() is called before create()', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      await expect(shadow.diff()).rejects.toThrow(/create\(\) before/);
    });

    it('throws when diff() is called after dispose()', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      await shadow.create();
      await shadow.dispose();
      await expect(shadow.diff()).rejects.toThrow(/already disposed/);
    });
  });

  describe('diff', () => {
    it('returns empty string when shadow has no changes', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        const diff = await shadow.diff();
        expect(diff).toBe('');
      } finally {
        await shadow.dispose();
      }
    });

    it('captures tracked-file edits', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'README.md'), 'initial\nedited in shadow\n');
        const diff = await shadow.diff();
        expect(diff).toContain('README.md');
        expect(diff).toContain('+edited in shadow');
      } finally {
        await shadow.dispose();
      }
    });

    it('captures untracked (newly created) files', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'new-file.ts'), 'export const x = 1;\n');
        const diff = await shadow.diff();
        expect(diff).toContain('new-file.ts');
        expect(diff).toContain('+export const x = 1;');
      } finally {
        await shadow.dispose();
      }
    });
  });

  // #540: a chat shadow run's changes go to Pending Agent Changes, one entry per file.
  describe('review entries', () => {
    it('lists an edited, a new and a deleted file with their before and after content', async () => {
      fs.writeFileSync(path.join(mainRoot, 'gone.txt'), 'bye\n');
      git(mainRoot, ['add', '.']);
      git(mainRoot, ['commit', '-q', '-m', 'add gone.txt']);
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'README.md'), 'initial\nedited in shadow\n');
        fs.writeFileSync(path.join(shadow.path, 'test_app.py'), 'def test_x():\n    pass\n');
        fs.rmSync(path.join(shadow.path, 'gone.txt'));

        expect(await shadow.changedFiles()).toEqual(
          expect.arrayContaining([
            { path: 'README.md', status: 'M' },
            { path: 'gone.txt', status: 'D' },
            { path: 'test_app.py', status: 'A' },
          ]),
        );
        const entries = (await shadowReviewEntries(shadow))!;
        const by = (name: string) => entries.find((e) => e.filePath === path.resolve(mainRoot, name));
        expect(entries).toHaveLength(3);
        expect(by('README.md')).toMatchObject({
          originalContent: 'initial\n',
          newContent: 'initial\nedited in shadow\n',
        });
        expect(by('test_app.py')).toMatchObject({ originalContent: null, newContent: 'def test_x():\n    pass\n' });
        expect(by('gone.txt')).toMatchObject({ originalContent: 'bye\n', newContent: null });
      } finally {
        await shadow.dispose();
      }
    });

    it('returns null when a change is binary, so the whole-patch review handles it', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'logo.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
        expect(await shadowReviewEntries(shadow)).toBeNull();
      } finally {
        await shadow.dispose();
      }
    });
  });

  describe('applyToMain', () => {
    it('returns "No changes" when shadow is clean', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        const result = await shadow.applyToMain();
        expect(result).toBe('No changes to apply.');
      } finally {
        await shadow.dispose();
      }
    });

    it('applies shadow edits to main as staged changes', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'README.md'), 'initial\nfrom shadow\n');
        fs.writeFileSync(path.join(shadow.path, 'new.txt'), 'created in shadow\n');

        await shadow.applyToMain();

        // Main tree reflects the changes.
        const mainReadme = fs.readFileSync(path.join(mainRoot, 'README.md'), 'utf-8');
        expect(mainReadme).toContain('from shadow');
        const mainNew = fs.readFileSync(path.join(mainRoot, 'new.txt'), 'utf-8');
        expect(mainNew).toContain('created in shadow');

        // And they're staged (git status --short starts with capital letter
        // for staged changes). "M " for modified-staged, "A " for added-staged.
        const status = git(mainRoot, ['status', '--short']);
        expect(status).toMatch(/M\s+README\.md/);
        expect(status).toMatch(/A\s+new\.txt/);
      } finally {
        await shadow.dispose();
      }
    });

    // The common case: the run edits existing files and creates none. The patch
    // lost its final newline and every accept failed with "corrupt patch"; only
    // a new file's diff, appended last, had restored it.
    it('applies an edit to a tracked file when no new file was created', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'README.md'), 'initial\nedited in shadow\n');
        await shadow.applyToMain();
        expect(fs.readFileSync(path.join(mainRoot, 'README.md'), 'utf-8')).toContain('edited in shadow');
      } finally {
        await shadow.dispose();
      }
    });

    // A commit made inside the shadow moved its HEAD, so the committed work
    // dropped out of a diff against that HEAD and was discarded.
    it('keeps work the agent committed inside the shadow', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'b.txt'), 'committed in shadow\n');
        git(shadow.path, ['add', 'b.txt']);
        git(shadow.path, ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'agent commit']);
        expect(await shadow.diff()).toContain('b.txt');
        await shadow.applyToMain();
        expect(fs.readFileSync(path.join(mainRoot, 'b.txt'), 'utf-8')).toContain('committed in shadow');
      } finally {
        await shadow.dispose();
      }
    });

    it('applies a binary file', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0x00, 0x7f]);
        fs.writeFileSync(path.join(shadow.path, 'icon.png'), bytes);
        await shadow.applyToMain();
        expect(fs.readFileSync(path.join(mainRoot, 'icon.png')).equals(bytes)).toBe(true);
      } finally {
        await shadow.dispose();
      }
    });

    // `ls-files` C-quotes a non-ASCII name unless -z is passed; the quoted
    // form is no path, so the new file was silently left out of the patch (#423).
    it('applies a new file with a non-ASCII name', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'café.md'), 'bonjour\n');
        await shadow.applyToMain();
        expect(fs.readFileSync(path.join(mainRoot, 'café.md'), 'utf-8')).toContain('bonjour');
      } finally {
        await shadow.dispose();
      }
    });

    it('throws when the patch does not apply cleanly against main', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        // Edit the same file in BOTH shadow and main, with conflicting
        // content. Shadow's patch will target the original "initial\n"
        // but main now has different content — apply --check fails.
        fs.writeFileSync(path.join(shadow.path, 'README.md'), 'initial\nfrom shadow\n');
        fs.writeFileSync(path.join(mainRoot, 'README.md'), 'initial\nfrom main\n');

        await expect(shadow.applyToMain()).rejects.toThrow();
      } finally {
        await shadow.dispose();
      }
    });
  });

  describe('isolation', () => {
    it('writes to the shadow do not appear in the main tree', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        fs.writeFileSync(path.join(shadow.path, 'shadow-only.ts'), 'x\n');
        fs.writeFileSync(path.join(shadow.path, 'README.md'), 'shadow edit\n');

        // Main tree is untouched until applyToMain() is called.
        expect(fs.existsSync(path.join(mainRoot, 'shadow-only.ts'))).toBe(false);
        const mainReadme = fs.readFileSync(path.join(mainRoot, 'README.md'), 'utf-8');
        expect(mainReadme).toBe('initial\n');
      } finally {
        await shadow.dispose();
      }
    });

    it('main working-tree edits made while shadow is active stay in main', async () => {
      const shadow = new ShadowWorkspace({ mainRoot });
      try {
        await shadow.create();
        // User continues working in main — this is the realistic concurrent
        // scenario the shadow design is supposed to tolerate for non-
        // overlapping files.
        fs.writeFileSync(path.join(mainRoot, 'user-work.ts'), 'user edit\n');

        // Shadow's diff should NOT include the user's main-tree edit.
        const diff = await shadow.diff();
        expect(diff).not.toContain('user-work.ts');
      } finally {
        await shadow.dispose();
      }
    });
  });
});

describe('shadow mode in a subfolder of the repository (#566)', () => {
  it('is refused with the reason, before any worktree is made', async () => {
    const repo = makeTmpRepo();
    const folders = workspace.workspaceFolders;
    try {
      fs.mkdirSync(path.join(repo, 'web'));
      (workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: path.join(repo, 'web') } }];
      const config = { shadowWorkspaceMode: 'always' } as never;
      await expect(
        runAgentLoopInSandbox({} as never, [], {} as never, new AbortController().signal, { config }),
      ).rejects.toThrow(/its "web" subfolder/);
      expect(git(repo, ['worktree', 'list']).split('\n')).toHaveLength(1);
    } finally {
      (workspace as { workspaceFolders: unknown }).workspaceFolders = folders;
      rmTmp(repo);
    }
  });
});
