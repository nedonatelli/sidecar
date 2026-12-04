import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildBuiltInGuard } from './builtInGuards.js';

// #580: the no-new-todos guard's command, run for real in a scratch repo.
// `grep "^+"` also matched the `+++ b/<path>` header, so any edit to TODO.md or
// docs/HACKING.md failed the guard on every completion attempt, and a new
// (untracked) file full of TODOs passed because `git diff` doesn't list it.
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;

// Inside a commit hook git exports GIT_INDEX_FILE (and may export GIT_DIR):
// inherited, every git command below would write the scratch repo's files into
// the real repository's index. Every child gets an env without them.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

describe.skipIf(!hasBash)('no-new-todos guard command', () => {
  let repo: string;
  const command = buildBuiltInGuard('no-new-todos', '.')!.command;
  const run = () => spawnSync('bash', ['-c', command], { cwd: repo, env }).status;
  const write = (rel: string, text: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, stdio: 'ignore' });

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-guard-'));
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    git('config', 'core.autocrlf', 'false');
    write('docs/TODO.md', 'a\n');
    write('a.py', 'x = 1\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('passes an edit to a file whose path names TODO', () => {
    write('docs/TODO.md', 'a\nb\n');
    expect(run()).toBe(0);
  });

  it('fails an added TODO line', () => {
    write('a.py', 'x = 1\n# FIXME later\n');
    expect(run()).toBe(1);
  });

  it('fails a new file with a TODO', () => {
    write('b.py', 'y = 2  # TODO\n');
    expect(run()).toBe(1);
  });

  it('ignores a binary file', () => {
    write('blob.bin', Buffer.from([0, 1, 0x54, 0x4f, 0x44, 0x4f]));
    expect(run()).toBe(0);
  });
});
