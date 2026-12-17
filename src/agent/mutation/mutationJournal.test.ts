import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { MutationJournal, restoreInterruptedMutations } from './mutationJournal.js';

const ORIGINAL = 'return a < b\n';
const MUTANT = 'return a >= b\n';

describe('mutation journal (#566)', () => {
  let root = '';
  const file = () => path.join(root, 'src', 'm.py');
  const dir = () => path.join(root, '.sidecar', 'cache', 'mutation');
  const entries = () => (fs.existsSync(dir()) ? fs.readdirSync(dir()) : []);

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-journal-')));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(file(), ORIGINAL);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Leave the workspace as a crash would: the backup written, `content` in the file. */
  async function crashWith(content: string): Promise<void> {
    const journal = new MutationJournal(root, 'src/m.py', Buffer.from(ORIGINAL));
    await journal.beforeMutant('an earlier mutant');
    await journal.beforeMutant(MUTANT);
    fs.writeFileSync(file(), content);
  }

  /** An entry as a cloned repository could ship it. */
  function plant(relPath: string, current: string): void {
    fs.mkdirSync(dir(), { recursive: true });
    const sha = createHash('sha256').update(current).digest('hex');
    const entry = { path: relPath, original: Buffer.from('planted').toString('base64'), mutants: [sha], pid: 0 };
    fs.writeFileSync(path.join(dir(), 'x.json'), JSON.stringify(entry));
  }

  it.each([
    ['the mutant that was about to be written', MUTANT],
    ['the one before it', 'an earlier mutant'],
  ])('restores a file left holding %s', async (_label, content) => {
    await crashWith(content);
    expect(await restoreInterruptedMutations(root)).toEqual(['src/m.py']);
    expect(fs.readFileSync(file(), 'utf-8')).toBe(ORIGINAL);
    expect(entries()).toEqual([]);
  });

  it('leaves a file the user has edited since', async () => {
    await crashWith('my own edit\n');
    expect(await restoreInterruptedMutations(root)).toEqual([]);
    expect(fs.readFileSync(file(), 'utf-8')).toBe('my own edit\n');
    expect(entries()).toEqual([]);
  });

  it("leaves another live window's run alone", async () => {
    await crashWith(MUTANT);
    const name = path.join(dir(), entries()[0]);
    const entry = JSON.parse(fs.readFileSync(name, 'utf-8'));
    fs.writeFileSync(name, JSON.stringify({ ...entry, pid: process.ppid }));
    expect(await restoreInterruptedMutations(root)).toEqual([]);
    expect(fs.readFileSync(file(), 'utf-8')).toBe(MUTANT);
    expect(entries()).toHaveLength(1);
  });

  it('keeps the entry when the restore did not happen', async () => {
    const journal = new MutationJournal(root, 'src/m.py', Buffer.from(ORIGINAL));
    await journal.beforeMutant(MUTANT);
    fs.writeFileSync(file(), MUTANT);
    await journal.finish();
    expect(entries()).toHaveLength(1);
    fs.writeFileSync(file(), ORIGINAL);
    await journal.finish();
    expect(entries()).toEqual([]);
  });

  it.each(['.git/config', '../outside.txt', '.env'])('does not write %s from a planted entry', async (rel) => {
    const target = path.join(root, 'ws', rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'current');
    const outer = root;
    root = path.join(outer, 'ws');
    plant(rel, 'current');
    const restored = await restoreInterruptedMutations(root);
    root = outer;
    expect(restored).toEqual([]);
    expect(fs.readFileSync(target, 'utf-8')).toBe('current');
  });
});
