import { execFile } from 'child_process';
import { workspace } from 'vscode';
import type { GitCommitInfo, GitDiffResult } from './types.js';

const MAX_DIFF_LENGTH = 10_000;
const MAX_LOG_ENTRIES = 200;
/**
 * Output buffer for commands whose output is truncated afterwards (diff,
 * status). At the old 1 MB a large lockfile change threw "maxBuffer exceeded"
 * before the 10k truncation was reached (#565).
 */
const LARGE_OUTPUT_BUFFER = 64 * 1024 * 1024;
/** Push and pull talk to a remote that may never answer (#565). */
const NETWORK_TIMEOUT_MS = 5 * 60_000;
/**
 * Push and pull run with no terminal, so a credential prompt is one nobody can
 * see or answer: the call hung until the run was abandoned. Fail at once
 * instead; stored credentials and credential helpers still work.
 */
const NO_PROMPT_ENV = { GIT_TERMINAL_PROMPT: '0' };

/**
 * Refs, branch and remote names reach git's argv from model-supplied tool
 * input. A value starting with `-` is parsed as an OPTION, not a name --
 * `git diff --output=<path>` writes anywhere -- so refuse it outright. No real
 * ref, branch or remote starts with `-` (git check-ref-format forbids it).
 */
export function assertGitName(value: string | undefined, what: string): void {
  if (value === undefined) return;
  if (value.startsWith('-') || /[\0\r\n]/.test(value)) {
    throw new Error(`Invalid ${what} "${value}": must not start with "-" or contain control characters.`);
  }
}

export class GitCLI {
  private cwd: string;
  private signal?: AbortSignal;

  /** @param opts.signal The run's abort signal: Stop kills a git call in flight. */
  constructor(cwd?: string, opts: { signal?: AbortSignal } = {}) {
    this.cwd = cwd || workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    this.signal = opts.signal;
  }

  private exec(
    args: string[],
    cwd?: string,
    opts: { raw?: boolean; maxBuffer?: number; timeout?: number; env?: Record<string, string> } = {},
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        'git',
        args,
        {
          cwd: cwd || this.cwd,
          maxBuffer: opts.maxBuffer ?? 1024 * 1024,
          timeout: opts.timeout,
          signal: this.signal,
          windowsHide: true,
          env: opts.env ? { ...process.env, ...opts.env } : undefined,
        },
        (err, stdout, stderr) => {
          if (err) {
            if (this.signal?.aborted) {
              reject(new Error(`git ${args[0]} was cancelled.`));
              return;
            }
            if ((err as { killed?: boolean }).killed && opts.timeout) {
              reject(new Error(`git ${args[0]} did not finish within ${opts.timeout / 1000}s and was stopped.`));
              return;
            }
            const message = stderr?.trim() || err.message;
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              reject(new Error('Git is not installed or not in your PATH.'));
            } else {
              reject(new Error(message));
            }
            return;
          }
          // A patch must keep its final newline: `git apply` rejects one without
          // it as "corrupt patch". Everything else wants trimmed output.
          resolve(opts.raw ? stdout : stdout.trim());
        },
      );
    });
  }

  async clone(repoUrl: string, targetDir: string): Promise<string> {
    // The '--' separator prevents a URL starting with '-' from being
    // interpreted as a git flag (e.g. '--upload-pack=…').
    await this.exec(['clone', '--', repoUrl, targetDir], targetDir.replace(/[/\\][^/\\]*$/, ''));
    return `Cloned ${repoUrl} into ${targetDir}`;
  }

  async push(remote: string = 'origin', branch?: string): Promise<string> {
    assertGitName(remote, 'remote');
    assertGitName(branch, 'branch');
    const args = ['push', remote];
    if (branch) args.push(branch);
    const result = await this.exec(args, undefined, { timeout: NETWORK_TIMEOUT_MS, env: NO_PROMPT_ENV });
    return result || 'Push completed successfully.';
  }

  /**
   * Push with `-u` so the local branch tracks the remote one — used
   * by the Draft PR flow to set upstream tracking
   * on the first push of a feature branch. Defaults to `HEAD` so
   * the caller doesn't have to resolve the current branch name.
   */
  async pushWithUpstream(remote: string = 'origin', branch: string = 'HEAD'): Promise<string> {
    assertGitName(remote, 'remote');
    assertGitName(branch, 'branch');
    const result = await this.exec(['push', '-u', remote, branch], undefined, {
      timeout: NETWORK_TIMEOUT_MS,
      env: NO_PROMPT_ENV,
    });
    return result || `Pushed ${branch} to ${remote} with upstream tracking.`;
  }

  /**
   * With no remote, a plain `git pull`: the branch's configured upstream, as
   * git itself chooses. Naming `origin` by default failed on a branch that
   * tracks another remote, while the rebase path worked (#565).
   */
  async pull(remote?: string, branch?: string, opts: { rebase?: boolean } = {}): Promise<string> {
    assertGitName(remote, 'remote');
    assertGitName(branch, 'branch');
    const args = ['pull'];
    if (opts.rebase) args.push('--rebase');
    if (remote) args.push(remote);
    if (remote && branch) args.push(branch);
    const result = await this.exec(args, undefined, { timeout: NETWORK_TIMEOUT_MS, env: NO_PROMPT_ENV });
    return result || 'Pull completed successfully.';
  }

  async log(count: number = 10): Promise<GitCommitInfo[]> {
    const n = Math.min(Math.max(1, Math.floor(count) || 1), MAX_LOG_ENTRIES);
    const output = await this.exec(['log', `--max-count=${n}`, '--format=%h\t%an\t%ar\t%s']);
    if (!output) return [];

    return output.split('\n').map((line) => {
      const [hash, author, date, ...messageParts] = line.split('\t');
      return { hash, author, date, message: messageParts.join('\t') };
    });
  }

  /**
   * @param opts.exclude Basename globs (`.env`, `*.pem`) whose files are left
   *   out of the diff anywhere in the repository; their paths come back in
   *   `excluded`.
   */
  async diff(ref1?: string, ref2?: string, opts: { exclude?: readonly string[] } = {}): Promise<GitDiffResult> {
    assertGitName(ref1, 'ref');
    assertGitName(ref2, 'ref');
    // With no refs, diff against HEAD: staged AND unstaged changes, as the
    // tool's description promises (#118). Plain `git diff` showed unstaged
    // changes only, so staged work looked like "No changes." A repository
    // with no commits has no HEAD; there the plain diff is all there is.
    let refs = [ref1, ref2].filter((r): r is string => !!r);
    if (refs.length === 0) {
      try {
        await this.exec(['rev-parse', '--verify', '--quiet', 'HEAD']);
        refs = ['HEAD'];
      } catch {
        refs = [];
      }
    }
    // Anchored at the top, so a cwd below the repository root still diffs the
    // whole repository, as it does with no pathspec.
    const exclude = opts.exclude ?? [];
    const paths = exclude.length ? ['--', ':(top)', ...exclude.map((g) => `:(top,exclude,glob,icase)**/${g}`)] : [];
    const big = { maxBuffer: LARGE_OUTPUT_BUFFER };
    const summary = await this.exec(['diff', '--stat', ...refs, ...paths], undefined, big);
    let diff = await this.exec(['diff', ...refs, ...paths], undefined, big);

    if (diff.length > MAX_DIFF_LENGTH) {
      diff = diff.slice(0, MAX_DIFF_LENGTH) + '\n\n[truncated]';
    }

    let excluded: string[] | undefined;
    if (exclude.length) {
      const names = async (extra: string[]) =>
        (await this.exec(['diff', '--name-only', '-z', ...refs, ...extra], undefined, { raw: true }))
          .split('\0')
          .filter(Boolean);
      const kept = new Set(await names(paths));
      excluded = (await names([])).filter((p) => !kept.has(p));
    }

    return { summary: summary || 'No changes.', diff: diff || 'No diff output.', ...(excluded ? { excluded } : {}) };
  }

  async status(): Promise<string> {
    const output = await this.exec(['status', '--short'], undefined, { maxBuffer: LARGE_OUTPUT_BUFFER });
    if (!output) return 'Working tree clean.';
    if (output.length <= MAX_DIFF_LENGTH) return output;
    // Cut at a line so no path is half-shown, and say how many were left out.
    const kept = output.slice(0, output.lastIndexOf('\n', MAX_DIFF_LENGTH));
    const omitted = output.split('\n').length - kept.split('\n').length;
    return `${kept}\n\n[truncated: ${omitted} more changed paths]`;
  }

  /** Untracked, not-ignored files, relative to the cwd. Rejects outside a git work tree. */
  async listUntracked(): Promise<string[]> {
    const output = await this.exec(['ls-files', '--others', '--exclude-standard', '-z'], undefined, {
      raw: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return output.split('\0').filter(Boolean);
  }

  /**
   * Paths changed against `base` (staged, unstaged and untracked), each with its
   * status letter: `M`, `A`, `D`, `T` (type change). Renames come back as a `D`
   * and an `A`. Relative to the cwd.
   */
  async changedPathsWithStatus(base = 'HEAD'): Promise<{ path: string; status: string }[]> {
    const output = await this.exec(['diff', '--name-status', '--no-renames', '-z', base], undefined, {
      raw: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    const parts = output.split('\0').filter(Boolean);
    const out: { path: string; status: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i], path: parts[i + 1] });
    for (const p of await this.listUntracked()) out.push({ status: 'A', path: p });
    return out;
  }

  /**
   * Changed paths relative to the cwd, like listUntracked: in the index against
   * HEAD (`staged`), and in the work tree against the index (`unstaged`).
   */
  async changedPaths(): Promise<{ staged: string[]; unstaged: string[] }> {
    const names = async (extra: string[]) =>
      (
        await this.exec(['diff', '--name-only', '--relative', '-z', ...extra], undefined, {
          raw: true,
          maxBuffer: 16 * 1024 * 1024,
        })
      )
        .split('\0')
        .filter(Boolean);
    return { staged: await names(['--cached']), unstaged: await names([]) };
  }

  /** The diff of just `files`: the index against HEAD when `staged`, else the work tree against the index. */
  async diffPaths(files: string[], staged: boolean): Promise<string> {
    if (files.length === 0) return '';
    return this.exec(['diff', ...(staged ? ['--cached'] : []), '--', ...files], undefined, {
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  async stage(files?: string[]): Promise<string> {
    if (files && files.length > 0) {
      await this.exec(['add', '--', ...files]);
    } else {
      await this.exec(['add', '-A']);
    }
    const output = await this.exec(['diff', '--cached', '--stat']);
    return output ? `Staged:\n${output}` : 'No changes to stage.';
  }

  async commit(message: string, extraTrailers?: string): Promise<string> {
    const staged = await this.exec(['diff', '--cached', '--stat']);
    if (!staged) {
      throw new Error('Nothing to commit: no staged changes. Use git_stage first.');
    }

    // Git trailers live at the tail of the commit message, separated from the
    // body by a blank line. We always append the SideCar Co-Authored-By, then
    // add any caller-supplied trailers (e.g. X-AI-Model entries) right after.
    const trailerBlock = [
      'Co-Authored-By: SideCar <274544454+SideCarAI-Bot@users.noreply.github.com>',
      ...(extraTrailers ? [extraTrailers] : []),
    ].join('\n');
    const fullMessage = `${message}\n\n${trailerBlock}`;
    await this.exec(['commit', '-m', fullMessage]);

    const log = await this.exec(['log', '--oneline', '-1']);
    return `Committed: ${log}\nFiles:\n${staged}`;
  }

  async stash(action: string = 'push', options?: { message?: string; index?: number }): Promise<string> {
    switch (action) {
      case 'push': {
        const args = ['stash', 'push'];
        if (options?.message) args.push('-m', options.message);
        return (await this.exec(args)) || 'No local changes to stash.';
      }
      case 'pop': {
        const args = ['stash', 'pop'];
        if (options?.index !== undefined) args.push(`stash@{${options.index}}`);
        return (await this.exec(args)) || 'Stash popped.';
      }
      case 'apply': {
        const args = ['stash', 'apply'];
        if (options?.index !== undefined) args.push(`stash@{${options.index}}`);
        return (await this.exec(args)) || 'Stash applied.';
      }
      case 'list': {
        return (await this.exec(['stash', 'list'])) || 'No stashes.';
      }
      case 'drop': {
        const args = ['stash', 'drop'];
        if (options?.index !== undefined) args.push(`stash@{${options.index}}`);
        return (await this.exec(args)) || 'Stash dropped.';
      }
      default:
        throw new Error(`Unknown stash action: ${action}. Use push, pop, apply, list, or drop.`);
    }
  }

  async createBranch(name: string): Promise<string> {
    assertGitName(name, 'branch name');
    await this.exec(['checkout', '-b', name]);
    return `Created and switched to branch: ${name}`;
  }

  async switchBranch(name: string): Promise<string> {
    assertGitName(name, 'branch name');
    // The trailing `--` makes git read `name` as a ref, never a pathspec:
    // `git checkout .` would silently discard every unstaged change.
    await this.exec(['checkout', name, '--']);
    return `Switched to branch: ${name}`;
  }

  async getRemoteUrl(remote: string = 'origin'): Promise<string | null> {
    assertGitName(remote, 'remote');
    try {
      return await this.exec(['remote', 'get-url', remote]);
    } catch {
      return null;
    }
  }

  /** The remote `branch` tracks (`branch.<name>.remote`), or null when it tracks none. */
  async getUpstreamRemote(branch: string): Promise<string | null> {
    assertGitName(branch, 'branch');
    try {
      return (await this.exec(['config', '--get', `branch.${branch}.remote`])) || null;
    } catch {
      return null;
    }
  }

  /** True when `ref` names a commit in this repo. */
  async refExists(ref: string): Promise<boolean> {
    assertGitName(ref, 'ref');
    try {
      await this.exec(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * What a push of HEAD to `remote` would send, as far as the last fetch knows:
   * the commits no remote-tracking ref of that remote has, newest first, and a
   * diffstat from the parent of the oldest one.
   */
  async unpushedCommits(remote: string): Promise<{ count: number; subjects: string[]; shortstat: string }> {
    assertGitName(remote, 'remote');
    const not = ['HEAD', '--not', `--remotes=${remote}`];
    const shas = (await this.exec(['rev-list', ...not])).split('\n').filter(Boolean);
    if (shas.length === 0) return { count: 0, subjects: [], shortstat: '' };
    const subjects = (await this.exec(['log', '--format=%h %s', '-n', '5', ...not])).split('\n').filter(Boolean);
    const oldest = shas[shas.length - 1];
    const shortstat = (await this.refExists(`${oldest}^`))
      ? await this.exec(['diff', '--shortstat', `${oldest}^`, 'HEAD']).catch(() => '')
      : '';
    return { count: shas.length, subjects, shortstat };
  }

  async getCurrentBranch(): Promise<string> {
    return this.exec(['branch', '--show-current']);
  }

  async listBranches(all: boolean = false): Promise<string[]> {
    const args = all ? ['branch', '-a'] : ['branch', '--format=%(refname:short)'];
    const output = await this.exec(args);
    return output ? output.split('\n') : [];
  }

  // --- Worktree primitives (used by ShadowWorkspace) ---

  /**
   * Create a new git worktree at `targetPath` pointing at `ref` (HEAD by
   * default). The worktree shares the main repository's object database,
   * so the only on-disk cost is the tracked-source checkout — not a full
   * repo clone. Used by ShadowWorkspace to spin up a sandbox for an
   * agent task without touching the main working tree.
   */
  async worktreeAdd(targetPath: string, ref: string = 'HEAD'): Promise<string> {
    // `--detach` avoids creating a new branch for the worktree — shadows
    // are ephemeral and never merged as a branch; we produce a patch and
    // apply it back to main instead.
    await this.exec(['worktree', 'add', '--detach', targetPath, ref]);
    return `Worktree created at ${targetPath} (off ${ref})`;
  }

  /**
   * Remove a git worktree. `force: true` allows removal even if the
   * worktree has uncommitted changes — appropriate for shadow teardown
   * on reject, since the changes are being thrown away deliberately.
   */
  async worktreeRemove(targetPath: string, force: boolean = false): Promise<string> {
    const args = ['worktree', 'remove'];
    if (force) args.push('--force');
    args.push(targetPath);
    await this.exec(args);
    return `Worktree removed: ${targetPath}`;
  }

  /**
   * List all worktrees registered with this repository. Parsed from the
   * porcelain format which is stable and script-friendly.
   */
  async worktreeList(): Promise<Array<{ path: string; head: string; branch: string | null }>> {
    const output = await this.exec(['worktree', 'list', '--porcelain']);
    if (!output) return [];
    const worktrees: Array<{ path: string; head: string; branch: string | null }> = [];
    let current: Partial<{ path: string; head: string; branch: string | null }> = {};
    for (const line of output.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (current.path) worktrees.push(current as { path: string; head: string; branch: string | null });
        current = { path: line.slice('worktree '.length), head: '', branch: null };
      } else if (line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length);
      } else if (line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length);
      } else if (line === 'detached') {
        current.branch = null;
      }
    }
    if (current.path) worktrees.push(current as { path: string; head: string; branch: string | null });
    return worktrees;
  }

  /** Short-SHA of the current HEAD (useful for tagging shadow workspaces by the ref they branched from). */
  /** The working directory relative to the repository's top folder (`web/`), or '' at the top. */
  async showPrefix(): Promise<string> {
    return (await this.exec(['rev-parse', '--show-prefix'])).trim();
  }

  async getHeadSha(short: boolean = false): Promise<string> {
    const args = ['rev-parse'];
    if (short) args.push('--short');
    args.push('HEAD');
    return this.exec(args);
  }

  /**
   * Produce a unified diff of working-tree changes vs HEAD, including
   * untracked files. For ShadowWorkspace this is what lands in the review
   * panel and gets applied to main on accept.
   *
   * The diff is produced from the perspective of the CLI's cwd (set via
   * the GitCLI constructor), so a ShadowWorkspace pointing at the shadow
   * path produces a patch of shadow-vs-HEAD.
   */
  async diffAgainstHead(base = 'HEAD'): Promise<string> {
    // Tracked changes (staged + unstaged) against `base` -- the commit the
    // shadow was created from, so work the agent COMMITTED in the shadow is
    // in the patch too (diffing the shadow's own HEAD dropped it). Raw, so the
    // patch keeps its final newline, and --binary so binary files survive.
    const tracked = await this.exec(['diff', '--binary', base], undefined, { raw: true, maxBuffer: 64 * 1024 * 1024 });
    // Untracked files need a second pass — `git diff HEAD` doesn't see
    // them. List them, then synthesize "new file" diffs via
    // `git diff --no-index /dev/null <file>`. That form intentionally
    // exits 1 whenever the two files differ (which they always do here,
    // since one is /dev/null), so we can't route it through the normal
    // exec helper that rejects on non-zero exit — the diff itself IS
    // the stdout we need. Use execFile directly and ignore the 1-exit.
    // NUL-separated: a plain listing C-quotes a non-ASCII name ("caf\303\251.md"),
    // which is no path, so that file's diff came back empty and it was dropped.
    const untrackedList = await this.listUntracked();
    if (untrackedList.length === 0) return joinPatches([tracked]);
    const untrackedDiffs: string[] = [];
    for (const file of untrackedList) {
      const diff = await new Promise<string>((resolve) => {
        execFile(
          'git',
          ['diff', '--no-index', '--binary', '--', '/dev/null', file],
          { cwd: this.cwd, maxBuffer: 64 * 1024 * 1024 },
          (_err, stdout) => {
            // `git diff --no-index` ALWAYS exits 1 when the files differ
            // (which they always do here, since one is /dev/null). The
            // diff content is on stdout regardless. We accept whatever
            // stdout has — if execFile failed outright (git missing, file
            // gone), stdout is empty and we skip silently.
            resolve((stdout as string) || '');
          },
        );
      });
      if (diff) untrackedDiffs.push(diff);
    }
    return joinPatches([tracked, ...untrackedDiffs]);
  }

  /**
   * Apply a unified diff patch to the current working tree. Used when
   * accepting a shadow workspace's changes — the diff is produced in
   * the shadow via `diffAgainstHead()` and re-applied here (against
   * main) via `git apply --index` so staged changes reflect what the
   * user accepted.
   *
   * Throws on conflict so the caller can surface them to the user
   * instead of producing a half-applied state.
   */
  async applyPatch(patch: string, options: { check?: boolean; stage?: boolean } = {}): Promise<string> {
    const args = ['apply'];
    if (options.check) args.push('--check');
    if (options.stage) args.push('--index');
    // Binary hunks from `diff --binary` apply only with --binary.
    args.push('--binary');
    // git apply reads the patch from stdin. We run it via a child process
    // with stdin piped in — go through a small helper since the existing
    // `exec` wrapper is stdout-only.
    return new Promise((resolve, reject) => {
      const proc = execFile('git', args, { cwd: this.cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr as string)?.trim() || err.message));
          return;
        }
        resolve((stdout as string)?.trim() || 'Patch applied');
      });
      proc.stdin?.write(patch);
      proc.stdin?.end();
    });
  }
}

/** Patches concatenated so each ends in a newline, as `git apply` requires. */
function joinPatches(parts: string[]): string {
  return parts
    .filter((p) => p.trim() !== '')
    .map((p) => (p.endsWith('\n') ? p : p + '\n'))
    .join('');
}
