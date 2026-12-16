import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pinRefusal } from './pinnedMemoryView.js';

// A pin's content is saved in .sidecar/pins.json, which is committed with the
// project, and is added to every system prompt. Pinning a credential file, or
// a file outside the workspace such as ~/.aws/credentials, put its contents in
// both places.

describe('pinRefusal', () => {
  let tmp: string;
  let root: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-'));
    root = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'arch.md'), '# Architecture\n');
    fs.writeFileSync(path.join(root, '.env'), 'API_KEY=x\n');
    fs.writeFileSync(path.join(tmp, 'credentials'), '[default]\naws_secret_access_key=x\n');
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('allows a workspace file', () => {
    expect(pinRefusal(root, path.join(root, 'docs', 'arch.md'))).toBeNull();
    expect(pinRefusal(root, 'docs/arch.md')).toBeNull();
  });

  it('refuses a credential file in the workspace', () => {
    expect(pinRefusal(root, path.join(root, '.env'))).toMatch(/credential file/);
  });

  it('refuses a file outside the workspace, by absolute or relative path', () => {
    expect(pinRefusal(root, path.join(tmp, 'credentials'))).toMatch(/outside the workspace/);
    expect(pinRefusal(root, '../credentials')).toMatch(/outside the workspace/);
  });
});
