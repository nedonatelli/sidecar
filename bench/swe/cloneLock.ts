import * as fs from 'fs';

/**
 * An exclusive claim on a repo's clone folder for one SWE run.
 *
 * Every run on a repo uses the same clone folder (clonePath.ts: a stable name,
 * so turn-0 prompts match across runs) and the same `<repo>@<version>` venv.
 * Cell runners export SIDECAR_ALLOW_CONCURRENT_VITEST=1 so two models can run
 * at once, and nothing stopped two cells on the same repo from running
 * `reset --hard` / `clean -fdx` on each other's tree mid-task (#573). The
 * second run now stops before touching the folder.
 *
 * The lock is a sibling file, `<dir>.lock`, holding the owner's pid: inside the
 * clone, `clean -fdx` would delete it. A lock whose owner is no longer running
 * (a killed cell) is taken over.
 */
export function acquireCloneLock(
  dir: string,
  pid: number = process.pid,
  isAlive: (pid: number) => boolean = processAlive,
): () => void {
  const lockPath = `${dir}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, String(pid), { flag: 'wx' });
      return () => {
        try {
          if (fs.readFileSync(lockPath, 'utf-8').trim() === String(pid)) fs.unlinkSync(lockPath);
        } catch {
          /* already gone */
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const owner = Number(fs.readFileSync(lockPath, 'utf-8').trim());
      if (owner === pid) return () => {};
      if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) {
        throw new Error(`clone folder ${dir} is in use by another SWE run (pid ${owner}); refusing to share it`);
      }
      fs.rmSync(lockPath, { force: true }); // stale: its owner is gone
    }
  }
  throw new Error(`could not take the clone lock ${lockPath}`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
