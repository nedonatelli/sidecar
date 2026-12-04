import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { acquireCloneLock } from './cloneLock.js';

// #573 item 3: two concurrent cells on one repo shared its clone folder and
// venv, and could reset or clean each other's tree mid-task.
describe('acquireCloneLock', () => {
  let root: string;
  let dir: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-lock-'));
    dir = path.join(root, 'swe-repo-django_django');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('refuses a folder a live run holds', () => {
    acquireCloneLock(dir, 111, () => true);
    expect(() => acquireCloneLock(dir, 222, () => true)).toThrow(/in use by another SWE run \(pid 111\)/);
  });

  it('takes over a lock whose owner is gone', () => {
    acquireCloneLock(dir, 111, () => true);
    const release = acquireCloneLock(dir, 222, () => false);
    expect(fs.readFileSync(`${dir}.lock`, 'utf-8')).toBe('222');
    release();
    expect(fs.existsSync(`${dir}.lock`)).toBe(false);
  });

  it('lets the owner take it again, and frees it on release', () => {
    const release = acquireCloneLock(dir, 111, () => true);
    expect(() => acquireCloneLock(dir, 111, () => true)).not.toThrow();
    release();
    expect(() => acquireCloneLock(dir, 222, () => true)).not.toThrow();
  });

  it('does not remove a lock another run took after a stale takeover', () => {
    const release = acquireCloneLock(dir, 111, () => true);
    fs.writeFileSync(`${dir}.lock`, '333');
    release();
    expect(fs.readFileSync(`${dir}.lock`, 'utf-8')).toBe('333');
  });
});
