import * as fs from 'fs';
import * as path from 'path';
import { workspace } from 'vscode';

export type ThinkingMode = 'single' | 'self-debate' | 'tree-of-thought' | 'red-team';

/**
 * Persistent store for thinking blocks from agent loops, written to
 * `.sidecar/thinking/<taskId>.md`. It used to keep an in-memory ring buffer
 * too, with get()/clear(); nothing read it (#569).
 *
 * Each thinking block is appended as a timestamped entry. The first write
 * includes a frontmatter header with the mode selection.
 */
export class ThinkingStore {
  /** Per-task write queue: appends run in order, never concurrently. A task's entry is dropped once its queue drains. */
  private writes = new Map<string, Promise<void>>();
  private thinkingDir: string | undefined;

  constructor() {
    // Initialize the thinking directory path lazily from the workspace root
    const workspaceRoot = workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (workspaceRoot) {
      this.thinkingDir = path.join(workspaceRoot, '.sidecar', 'thinking');
    }
  }

  /**
   * Append a thinking block to the store.
   * Writes to disk after the task's earlier appends.
   * @param taskId Unique identifier for the task/session
   * @param content The thinking content (markdown text)
   * @param mode The thinking mode (single, self-debate, tree-of-thought, red-team)
   */
  async append(taskId: string, content: string, mode: ThinkingMode): Promise<void> {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}]\n${content}`;

    // Append just this entry, after the task's earlier appends.
    if (this.thinkingDir) {
      const queued = (this.writes.get(taskId) ?? Promise.resolve())
        .then(() => this.appendToDisk(taskId, entry, mode))
        .catch(() => {
          // Silently ignore write errors
        });
      this.writes.set(taskId, queued);
      await queued;
      // One store serves every run: forget a task whose writes have all landed.
      if (this.writes.get(taskId) === queued) this.writes.delete(taskId);
    }
  }

  /**
   * Append one entry to the task's file, writing the frontmatter first when
   * the file does not exist yet (#116). This used to read the file and write
   * back the WHOLE buffer on every append -- and append runs per streamed
   * thinking delta -- so the file repeated itself and grew quadratically, and
   * the fire-and-forget writes raced each other.
   */
  private async appendToDisk(taskId: string, entry: string, mode: ThinkingMode): Promise<void> {
    if (!this.thinkingDir) return;
    const thinkingPath = path.join(this.thinkingDir, `${taskId}.md`);
    await fs.promises.mkdir(this.thinkingDir, { recursive: true });
    let head = '';
    try {
      await fs.promises.access(thinkingPath);
    } catch {
      head = `---\nmode: ${mode}\ntaskId: ${taskId}\ncreatedAt: ${new Date().toISOString()}\n---\n\n`;
    }
    await fs.promises.appendFile(thinkingPath, `${head}${entry}\n\n`, 'utf-8');
  }
}
