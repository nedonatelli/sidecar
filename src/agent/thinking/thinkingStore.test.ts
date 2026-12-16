import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspace } from 'vscode';
import { ThinkingStore } from './thinkingStore.js';

// The disk format is covered in issue116.test.ts. This checks the store keeps
// nothing per task once that task's writes have landed: one store serves every
// run in the session.
describe('ThinkingStore', () => {
  let root: string;
  let folders: unknown;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-think-'));
    folders = workspace.workspaceFolders;
    (workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: root } }];
  });
  afterEach(() => {
    (workspace as { workspaceFolders: unknown }).workspaceFolders = folders;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes each task in order and forgets it once its writes land', async () => {
    const store = new ThinkingStore();
    await Promise.all([store.append('a', 'one', 'single'), store.append('a', 'two', 'single')]);
    await store.append('b', 'other', 'single');
    const text = fs.readFileSync(path.join(root, '.sidecar', 'thinking', 'a.md'), 'utf-8');
    expect(text.indexOf('one')).toBeLessThan(text.indexOf('two'));
    expect((store as unknown as { writes: Map<string, unknown> }).writes.size).toBe(0);
  });
});
