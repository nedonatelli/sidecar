import { window, workspace, commands, Uri } from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { GitCLI } from '../../github/git.js';
import type { AgentCallbacks } from '../loop.js';

// ---------------------------------------------------------------------------
// Shared diff-review primitives used by both the Fork (single-winner) and
// Facets (multi-select) batch-review flows. These two flows have genuinely
// different review *semantics*, but the mechanics of applying a diff to the
// main tree, extracting touched files, staging temp diff files, and the base
// VS Code UI adapter are identical — consolidated here so the
// security-sensitive "apply patch to main" path has a single source of truth.
// ---------------------------------------------------------------------------

/**
 * A path as git writes it in a diff: bare, or C-quoted ("…") when it holds a
 * quote, a backslash, a control character or non-ASCII bytes (octal escapes of
 * the UTF-8 bytes).
 */
function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, a: 7, v: 11, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf-8'));
      continue;
    }
    const next = body[i + 1];
    if (/[0-7]/.test(next ?? '')) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (next !== undefined && next in simple) {
      bytes.push(simple[next]);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString('utf-8');
}

/** The path on a `---`/`+++` line, quoted or bare; a trailing tab and timestamp are dropped. */
function markerPath(rest: string): string | null {
  const raw = rest.startsWith('"') ? rest.slice(0, rest.indexOf('"', rest.lastIndexOf('"')) + 1) : rest.split('\t')[0];
  const path = unquoteGitPath(raw.trimEnd());
  if (path === '/dev/null') return null;
  return path.replace(/^[ab]\//, '');
}

/**
 * The two names in `diff --git a/<p> b/<q>`. Paths may contain spaces, so the
 * line can only be split unambiguously when both halves are quoted or both
 * names are the same (no rename); a rename spells its names out on the
 * `rename from` / `rename to` lines, which are read separately.
 */
function gitHeaderPaths(rest: string): string[] {
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|\S.*)$/.exec(rest);
    if (m) return [m[1], m[2]].map((q) => unquoteGitPath(q).replace(/^[ab]\//, ''));
  }
  if (rest.startsWith('a/') && (rest.length - 5) % 2 === 0) {
    const name = rest.slice(2, 2 + (rest.length - 5) / 2);
    if (rest === `a/${name} b/${name}`) return [name];
  }
  const simple = /^a\/(\S+) b\/(\S+)$/.exec(rest);
  return simple ? [simple[1], simple[2]] : [];
}

/**
 * Files touched by a unified diff, repo-relative with `a/` / `b/` stripped and
 * deduped. A git diff is read from its `diff --git` headers, `---`/`+++`
 * lines and `rename`/`copy` lines, so renames surface both names and paths
 * with spaces or git's quoting survive: an `\S+` header pattern dropped them,
 * so Fork/Facets file lists and overlap warnings missed those files (#580).
 * A non-git patch falls back to its `+++` lines.
 */
export function filesTouchedByDiff(diff: string): string[] {
  const touched = new Set<string>();
  const lines = diff.split(/\r?\n/);
  const isGit = lines.some((l) => l.startsWith('diff --git '));
  for (const line of lines) {
    if (isGit && line.startsWith('diff --git ')) {
      for (const p of gitHeaderPaths(line.slice('diff --git '.length))) touched.add(p);
    } else if (isGit && /^(rename|copy) (from|to) /.test(line)) {
      touched.add(unquoteGitPath(line.replace(/^(rename|copy) (from|to) /, '')));
    } else if (line.startsWith('+++ ') || (isGit && line.startsWith('--- '))) {
      const p = markerPath(line.slice(4));
      if (p) touched.add(p);
    }
  }
  return [...touched];
}

/**
 * Apply a unified diff to the main working tree, staged. Checks the patch
 * applies cleanly first (throws if not), then applies + stages it.
 */
export async function applyDiffToMain(mainRoot: string, diff: string): Promise<string> {
  const git = new GitCLI(mainRoot);
  await git.applyPatch(diff, { check: true, stage: true });
  return git.applyPatch(diff, { stage: true });
}

/**
 * Write `content` to a uniquely-named temp `.diff` file and return its Uri.
 * `infix` distinguishes the calling subsystem (e.g. `fork` / `facet`);
 * `label` is sanitized into the filename.
 */
export async function writeTempDiffFile(infix: string, label: string, content: string): Promise<Uri> {
  const safe = label.replace(/[^a-zA-Z0-9_-]/g, '_');
  const file = path.join(os.tmpdir(), `sidecar-${infix}-${safe}-${Date.now()}.diff`);
  await fs.promises.writeFile(file, content, 'utf-8');
  return Uri.file(file);
}

/**
 * Resolve the workspace root used as the `git apply` target. Returns undefined
 * when no workspace is open — callers should skip review (nowhere to apply to).
 */
export function getWorkspaceMainRoot(): string | undefined {
  return workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** The VS Code UI methods shared by every batch-review adapter. */
export interface BaseReviewUi {
  showQuickPick<T extends { label: string }>(items: T[], placeholder: string): Promise<T | undefined>;
  showInfo(message: string): void;
  showError(message: string): void;
  /** Open VS Code's diff editor — compares `left` vs `right` at `title`. */
  openDiff(left: Uri, right: Uri, title: string): Promise<void>;
}

/** Production adapter for the {@link BaseReviewUi} methods, backed by `window`/`commands`. */
export function createBaseReviewUi(): BaseReviewUi {
  return {
    async showQuickPick(items, placeholder) {
      return window.showQuickPick(items, { placeHolder: placeholder });
    },
    showInfo(message) {
      void window.showInformationMessage(message);
    },
    showError(message) {
      void window.showErrorMessage(message);
    },
    async openDiff(left, right, title) {
      await commands.executeCommand('vscode.diff', left, right, title, { preview: true });
    },
  };
}

/**
 * No-op agent callbacks for batch dispatch (Fork / Facets / Arena), where each
 * run's streaming output is captured per-lane rather than surfaced live in chat.
 */
export function silentCallbacks(): AgentCallbacks {
  return {
    onText: () => undefined,
    onToolCall: () => undefined,
    onToolResult: () => undefined,
    onDone: () => undefined,
  };
}
