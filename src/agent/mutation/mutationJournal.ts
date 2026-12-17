import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { isProtectedWritePath, isSensitiveFile, realPathRefusal, validateFilePath } from '../tools/shared.js';

// ---------------------------------------------------------------------------
// Mutation testing writes each mutant into the user's real file. The original
// was held only in memory, so a crash or window reload mid-run left a mutant in
// the source (#566). The journal keeps the original on disk for that time.
//
// It lives in `.sidecar/cache/` (gitignored), which a cloned repository could
// still ship with a planted entry. So a restore applies write_file's own path
// checks, and only replaces a file that holds exactly a recorded mutant.
// ---------------------------------------------------------------------------

interface JournalEntry {
  /** Workspace-relative path of the mutated file. */
  path: string;
  /** The original bytes, base64. */
  original: string;
  /** Hashes of the mutant on disk and of the one about to replace it. */
  mutants: string[];
  /** The process running the test; while it lives, the entry is its own. */
  pid: number;
}

const journalDir = (root: string): string => path.join(root, '.sidecar', 'cache', 'mutation');
const sha = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

export class MutationJournal {
  private readonly file: string;
  private mutants: string[] = [];

  constructor(
    private readonly root: string,
    private readonly relPath: string,
    private readonly original: Uint8Array,
  ) {
    this.file = path.join(journalDir(root), `${sha(relPath).slice(0, 16)}.json`);
  }

  /** Call before writing `mutant`. Both it and the previous one are recorded: a crash can leave either. */
  async beforeMutant(mutant: string): Promise<void> {
    this.mutants = [...this.mutants.slice(-1), sha(mutant)];
    const entry: JournalEntry = {
      path: this.relPath,
      original: Buffer.from(this.original).toString('base64'),
      mutants: this.mutants,
      pid: process.pid,
    };
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    // Rename over the old entry: a crash mid-write must not lose the original.
    await fs.promises.writeFile(`${this.file}.tmp`, JSON.stringify(entry), 'utf-8');
    await fs.promises.rename(`${this.file}.tmp`, this.file);
  }

  /** Drop the entry, unless the file still holds a mutant (the restore failed). */
  async finish(): Promise<void> {
    if (this.mutants.length === 0) return;
    const current = await fs.promises.readFile(path.join(this.root, this.relPath)).catch(() => null);
    if (current && this.mutants.includes(sha(current))) return;
    await fs.promises.rm(this.file, { force: true });
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Put back every file an interrupted mutation test left mutated. Returns the restored paths. */
export async function restoreInterruptedMutations(root: string): Promise<string[]> {
  const restored: string[] = [];
  const names = await fs.promises.readdir(journalDir(root)).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const file = path.join(journalDir(root), name);
    let entry: JournalEntry;
    try {
      entry = JSON.parse(await fs.promises.readFile(file, 'utf-8')) as JournalEntry;
      if (typeof entry.path !== 'string' || typeof entry.original !== 'string' || !Array.isArray(entry.mutants)) {
        throw new Error('malformed');
      }
    } catch {
      await fs.promises.rm(file, { force: true });
      continue;
    }
    // Another window on this folder is in the middle of it.
    if (Number.isInteger(entry.pid) && entry.pid > 0 && entry.pid !== process.pid && isRunning(entry.pid)) continue;
    const refused =
      path.isAbsolute(entry.path) ||
      validateFilePath(entry.path) !== null ||
      isProtectedWritePath(entry.path) !== null ||
      isSensitiveFile(entry.path) ||
      realPathRefusal(root, entry.path, 'write') !== null;
    if (!refused) {
      const target = path.join(root, entry.path);
      const current = await fs.promises.readFile(target).catch(() => null);
      // Anything but the recorded mutant is the user's own later edit.
      if (current && entry.mutants.includes(sha(current))) {
        await fs.promises.writeFile(target, Buffer.from(entry.original, 'base64'));
        restored.push(entry.path);
      }
    }
    await fs.promises.rm(file, { force: true });
  }
  return restored;
}
