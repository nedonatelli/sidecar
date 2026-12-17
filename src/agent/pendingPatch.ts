import * as path from 'path';
import * as fs from 'fs';
import { workspace } from 'vscode';

/**
 * Keep a run's unapplied changes: write the patch under
 * `.sidecar/scheduled-patches/` and return its path, or null when it could not
 * be saved. Used by scheduled tasks and Auto Mode, whose shadow worktree is
 * gone by the time the user hears that nothing was applied.
 */
export async function savePendingPatch(taskName: string, startedAt: number, diff: string): Promise<string | null> {
  const root = workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return null;
  try {
    const dir = path.join(root, '.sidecar', 'scheduled-patches');
    await fs.promises.mkdir(dir, { recursive: true });
    const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
    // A backlog item can be a whole paragraph; the name only has to be recognizable.
    const name = taskName.replace(/[^\w.-]+/g, '_').slice(0, 60);
    const file = path.join(dir, `${name}-${stamp}.patch`);
    await fs.promises.writeFile(file, diff, 'utf-8');
    return file;
  } catch {
    return null;
  }
}
