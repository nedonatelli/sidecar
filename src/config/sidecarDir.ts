import { workspace, Uri } from 'vscode';
import * as path from 'path';

/**
 * Manages the `.sidecar/` project directory.
 *
 * The directory lives at the workspace root and provides persistent storage
 * for workspace index cache, agent reasoning logs, session history, plans,
 * memory, and scratchpad files.
 *
 * Committed to git:  SIDECAR.md, settings.json, specs/, plans/, memory/
 * Gitignored:        cache/, sessions/, logs/, scratchpad/, plans/active.json,
 *                    history.db, memory/durable-instructions.json
 */
function isNotFound(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === 'FileNotFound' || e?.code === 'ENOENT' || String(e?.message).includes('ENOENT');
}

export class SidecarDir {
  private root: string | null = null;
  private initialized = false;
  /** Per-subpath tail of in-flight appendJsonl operations, to serialize the
   *  read-modify-write so overlapping appends don't drop each other's lines. */
  private appendChains = new Map<string, Promise<void>>();

  /** Subdirectories created on first access (lazy). */
  private static readonly SUBDIRS = [
    'specs',
    'plans',
    'memory',
    'cache',
    'sessions',
    'logs',
    'scratchpad',
    'audit-buffer',
    'literature',
    'research',
  ] as const;

  /** Subdirectories excluded from git. */
  private static readonly GITIGNORED = [
    'cache',
    'sessions',
    'logs',
    'scratchpad',
    'audit-buffer',
    'literature',
  ] as const;

  private static readonly GITIGNORE_CONTENT = [
    '# Ephemeral / machine-specific — do not commit',
    'cache/',
    'sessions/',
    'logs/',
    'scratchpad/',
    'audit-buffer/',
    'literature/',
    'screenshots/',
    'thinking/',
    'pids.json',
    'memory/durable-instructions.json',
    'plans/active.json',
    'history.db',
    'shadows/',
    'scheduled-patches/',
    '',
  ].join('\n');

  /**
   * Initialize the `.sidecar/` directory.
   * Creates the top-level directory and `.gitignore` if they don't exist.
   * Subdirectories are created lazily on first write.
   */
  async initialize(): Promise<boolean> {
    const rootUri = workspace.workspaceFolders?.[0]?.uri;
    if (!rootUri) return false;

    this.root = path.join(rootUri.fsPath, '.sidecar');
    const dirUri = Uri.file(this.root);

    try {
      await workspace.fs.createDirectory(dirUri);
    } catch {
      // Already exists
    }

    // Write .gitignore if missing
    const gitignoreUri = Uri.joinPath(dirUri, '.gitignore');
    try {
      await workspace.fs.stat(gitignoreUri);
      // An existing .gitignore from an older version can lack a per-user file
      // that must not be committed (ALWAYS_IGNORED). Add each missing line once,
      // unless the file already ignores it: one that ignores all of memory/ was
      // rewritten on every activation anyway, leaving a tracked .gitignore
      // modified in every such workspace.
      const current = Buffer.from(await workspace.fs.readFile(gitignoreUri)).toString('utf-8');
      const missing = ALWAYS_IGNORED.filter((file) => !ignoresFile(current, file));
      if (missing.length > 0) {
        const sep = current.endsWith('\n') || current === '' ? '' : '\n';
        await workspace.fs.writeFile(gitignoreUri, Buffer.from(`${current}${sep}${missing.join('\n')}\n`, 'utf-8'));
      }
    } catch {
      await workspace.fs.writeFile(gitignoreUri, Buffer.from(SidecarDir.GITIGNORE_CONTENT, 'utf-8'));
    }

    this.initialized = true;
    return true;
  }

  /** Whether the directory has been successfully initialized. */
  isReady(): boolean {
    return this.initialized && this.root !== null;
  }

  /** Absolute path to a file or subdirectory within `.sidecar/`. */
  getPath(...segments: string[]): string {
    if (!this.root) throw new Error('.sidecar directory not initialized');
    return path.join(this.root, ...segments);
  }

  /** Ensure the first path segment of `subpath` exists as a subdirectory. No-op for root-level paths. */
  private async ensureParentSubdir(subpath: string): Promise<void> {
    const first = subpath.split('/')[0];
    if (first && first !== subpath) {
      await this.ensureSubdir(first as (typeof SidecarDir.SUBDIRS)[number]);
    }
  }

  /** URI for a file or subdirectory within `.sidecar/`. */
  getUri(...segments: string[]): Uri {
    return Uri.file(this.getPath(...segments));
  }

  /**
   * Ensure a subdirectory exists, creating it if needed.
   * Use this before writing files to a subdirectory.
   */
  async ensureSubdir(name: (typeof SidecarDir.SUBDIRS)[number]): Promise<string> {
    const dirPath = this.getPath(name);
    try {
      await workspace.fs.createDirectory(Uri.file(dirPath));
    } catch {
      // Already exists
    }
    return dirPath;
  }

  /** Read a JSON file from `.sidecar/`. Returns null if the file doesn't exist or is invalid. */
  async readJson<T = unknown>(subpath: string): Promise<T | null> {
    try {
      const bytes = await workspace.fs.readFile(this.getUri(subpath));
      return JSON.parse(Buffer.from(bytes).toString('utf-8')) as T;
    } catch {
      return null;
    }
  }

  /** Write a JSON file to `.sidecar/`, creating parent directories as needed. */
  async writeJson(subpath: string, data: unknown): Promise<void> {
    await this.ensureParentSubdir(subpath);
    await workspace.fs.writeFile(this.getUri(subpath), Buffer.from(JSON.stringify(data, null, 2), 'utf-8'));
  }

  /** Append a line to a JSONL file (for logs). */
  async appendJsonl(subpath: string, data: unknown): Promise<void> {
    const run = async (): Promise<void> => {
      await this.ensureParentSubdir(subpath);
      const uri = this.getUri(subpath);
      const line = JSON.stringify(data) + '\n';
      let existing: Uint8Array;
      try {
        existing = await workspace.fs.readFile(uri);
      } catch (err) {
        // Only a missing file starts a new one. Any other failure to read (a
        // file held open on Windows reports EBUSY) used to fall through to here
        // too, and the write replaced the whole log with this one line.
        if (!isNotFound(err)) throw err;
        existing = new Uint8Array();
      }
      await workspace.fs.writeFile(uri, Buffer.concat([existing, Buffer.from(line, 'utf-8')]));
    };
    // Serialize appends to the same file: this is a read-modify-write, so two
    // overlapping calls would both read the same base and the second write would
    // clobber the first's line. Chaining on the previous append (which is stored
    // as a never-rejecting tail so one failure can't poison the queue) keeps them
    // ordered. Concurrent tool batches and Arena's N-lane fan-out hit this path.
    const prev = this.appendChains.get(subpath) ?? Promise.resolve();
    const mine = prev.then(run);
    this.appendChains.set(
      subpath,
      mine.catch(() => undefined),
    );
    return mine;
  }

  /** Write a text file (for plans, specs, markdown). */
  async writeText(subpath: string, content: string): Promise<void> {
    await this.ensureParentSubdir(subpath);
    await workspace.fs.writeFile(this.getUri(subpath), Buffer.from(content, 'utf-8'));
  }

  /** Read a text file from `.sidecar/`. Returns null if not found. */
  async readText(subpath: string): Promise<string | null> {
    try {
      const bytes = await workspace.fs.readFile(this.getUri(subpath));
      return Buffer.from(bytes).toString('utf-8');
    } catch {
      return null;
    }
  }

  /** List files in a subdirectory. Returns relative paths within the subdir. */
  async listFiles(subdir: string): Promise<string[]> {
    try {
      const entries = await workspace.fs.readDirectory(this.getUri(subdir));
      return entries.filter(([, type]) => type === 1).map(([name]) => name);
    } catch {
      return [];
    }
  }
}

/**
 * Per-user files under `.sidecar/` that must never be committed, even in a
 * workspace whose `.gitignore` predates them:
 * - `memory/durable-instructions.json`: the user's own sentences.
 * - `plans/active.json`: the crash-resume checkpoint. While a task runs it
 *   holds the whole conversation, tool output included, and `plans/` itself
 *   is committed.
 * - `history.db`: the local run history.
 */
/**
 * Lines every .sidecar/.gitignore must have, added to one written by an older
 * version. A trailing `/` marks a directory: shadow worktrees and patches a
 * scheduled run left unapplied are working copies, not project files.
 */
const ALWAYS_IGNORED = [
  'memory/durable-instructions.json',
  'plans/active.json',
  'history.db',
  'shadows/',
  'scheduled-patches/',
] as const;

/** Whether a line of a .sidecar/.gitignore ignores `file` itself or a directory containing it. A trailing `/` names a directory. */
function ignoresFile(gitignore: string, file: string): boolean {
  const lines = new Set(gitignore.split(/\r?\n/).map((line) => line.trim()));
  const isDir = file.endsWith('/');
  const parts = file.replace(/\/$/, '').split('/');
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join('/');
    const forms = i === parts.length && !isDir ? [p] : [p, `${p}/`, `${p}/*`, `${p}/**`];
    if (forms.some((f) => lines.has(f) || lines.has(`/${f}`))) return true;
  }
  return false;
}
