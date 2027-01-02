import { workspace, Uri } from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { ToolDefinition } from '../../ollama/types.js';
import type { SideCarConfig } from '../../config/settings.js';
// `import type` only — the actual runtime.ts module imports getRoot from
// here, so a value-level import would create a true cycle. Type-only
// imports are erased at compile time and are the canonical way to break
// cycles in TypeScript.
import type { ToolRuntime } from './runtime.js';
import type { SideCarClient } from '../../ollama/client.js';
import type { EditTimelineStore } from '../editTimeline.js';
import type { MCPManager } from '../mcpManager.js';
import type { SidecarTestController } from '../../testing/testController.js';

// Re-exported so sibling tool modules can import ToolDefinition from a
// single shared entrypoint if they prefer.
export type { ToolDefinition };

// Cross-cutting types, path helpers, and validation/guard primitives shared
// by every tool category. No dependencies on runtime state — keeping this
// file side-effect-free means every tool module can import it without
// pulling in ShellSession, the symbol graph, or the default ToolRuntime.

/** Optional context passed to tool executors for streaming and cancellation. */
export type ClarifyFn = (question: string, options: string[], allowCustom?: boolean) => Promise<string | undefined>;

/** One `edit_file` change, kept so a later full rewrite can be checked against it (#692). */
export interface RecordedEdit {
  search: string;
  replace: string;
}

export interface ToolExecutorContext {
  onOutput?: (chunk: string) => void;
  /**
   * Structured outcome sink. Tools report what they DID as data here, in
   * addition to the human-readable string they return. Absent outside the
   * agent loop (direct unit calls), so every emit site must be optional.
   */
  logDecision?: (decision: import('../decisions.js').AgentDecision) => void;
  /**
   * Where a file tool reports what it did to the workspace (ADR-008). Every
   * exit of write_file / edit_file / delete_file that returns calls it; the
   * executor installs it per call and turns a throw into `failed`. A nested
   * call (edit_file delegating to write_file, or to itself for an inferred
   * edit) reports through the same sink, and the last report wins.
   */
  recordOutcome?: (outcome: import('./toolOutcome.js').ToolOutcome) => void;
  signal?: AbortSignal;
  /**
   * Config snapshot injected from the agent loop's `state.config`. When
   * set, tool executors use this instead of calling the global `getConfig()`
   * — enabling unit tests to control tool behavior without stubbing the
   * module-level singleton. Falls back to `getConfig()` when absent so
   * tool executors invoked outside the loop (e.g. direct test calls) still
   * work without any wiring.
   */
  config?: SideCarConfig;
  clarifyFn?: ClarifyFn;
  /** Per-tool permission overrides from the active custom mode. Merged with global toolPermissions (mode wins). */
  modeToolPermissions?: Record<string, 'allow' | 'deny' | 'ask'>;
  /**
   * Per-call ToolRuntime. When set, tools that need a persistent shell
   * session (run_command, run_tests) or workspace-scoped state (symbol
   * graph) resolve them from this runtime rather than the process-wide
   * `defaultRuntime` singleton. Used by BackgroundAgentManager so parallel
   * background agents don't trample each other's shell cwd/env/alias
   * state. Callers that don't pass a runtime fall through to the default.
   */
  toolRuntime?: ToolRuntime;
  /**
   * The active SideCarClient for this agent turn. When present, tools that
   * generate git trailers (git_commit) can call `client.buildModelTrailers()`
   * to embed which models contributed to the session.
   */
  client?: SideCarClient;
  /**
   * Working-directory override. When set, path-resolving tool calls resolve
   * relative paths against this directory instead of `workspace.workspaceFolders[0]`.
   * Used by ShadowWorkspace (and fork / facet dispatch) to route file and shell
   * operations into the shadow worktree at `.sidecar/shadows/<task-id>/` so the
   * main working tree stays pristine until the user accepts the task's diff.
   *
   * Honored by:
   *   - the fs tools (`read_file`, `write_file`, `edit_file`, `list_directory`)
   *     via `resolveRoot(context)` / `resolveRootUri(context)`
   *   - the git tools (`git_*`) via `new GitCLI(context.cwd)`
   *   - `grep` via `resolveRoot(context)`
   *   - `run_command` / `run_tests` / `profile_code` via the per-run
   *     `context.toolRuntime` (whose ShellSession is rooted at cwd); the shared
   *     VS Code terminal is bypassed while a cwd override is active because it
   *     can't be re-rooted per run.
   *
   * NOT honored (inherent VS Code-API limitations, so these still reflect the
   * main workspace): `search_files` (`workspace.findFiles` is workspace-scoped)
   * and `get_diagnostics` (`languages.getDiagnostics` reports on analyzed open
   * documents, not arbitrary shadow paths).
   *
   * Must be an absolute path.
   */
  cwd?: string;
  /**
   * Session-scoped edit timeline. When set, `write_file` and `edit_file`
   * record each real-disk write so the sidebar timeline view can show
   * what the agent changed and offer per-file revert. Omitted for
   * shadow-workspace and audit-mode writes (those have their own
   * accept/reject flows), and for background-agent runs that the user
   * didn't explicitly opt into tracking.
   */
  editTimeline?: EditTimelineStore;
  /**
   * Active MCPManager for this agent run. Passed so tools like
   * `delegate_to_mcp` can call specific MCP servers by name without
   * going through the global TOOL_REGISTRY lookup path.
   */
  mcpManager?: MCPManager;
  /**
   * VS Code TestController integration. When set, `run_tests` reports
   * its output here after execution so results appear in the native
   * Test Explorer panel without the user re-running manually.
   */
  testController?: SidecarTestController;
  /**
   * Files read via `read_file` during this agent iteration. Populated by
   * the readFile executor so editFile can detect when the model is editing
   * a file it hasn't seen yet and proactively inject the relevant section.
   * Reset at the start of each loop iteration via the LoopState wiring in
   * executeToolUses.ts. When absent (e.g. unit tests), the check is skipped.
   */
  filesReadThisTurn?: Set<string>;
  /**
   * Files the agent has written or edited since it last read them. A path is
   * added on every successful write_file/edit_file and removed by read_file.
   * edit_file consults it when a search string is not found: 27% of such
   * misses in a 300-run SWE-bench matrix were on a file the model had itself
   * changed after its last read -- it was editing from a memory the file no
   * longer matched, and "search string not found" did not say so. Threaded
   * from `LoopState.editedSinceRead`; absent in unit tests.
   */
  editedSinceRead?: Set<string>;
  /**
   * The edit_file calls that changed each file this run, oldest first, as the
   * model sent them. A later miss whose search is text one of them replaced
   * names that edit: a re-read clears `editedSinceRead`, but the model still
   * searched for its own replaced text in 24-29% of failed edits on e4b.
   * Threaded from `LoopState.appliedEdits`; absent in unit tests.
   */
  appliedEdits?: Map<string, Array<{ search: string; replace: string }>>;
  /**
   * Workspace index for the current session. When set, `write_file` and
   * `edit_file` call `invalidateFile` after each successful disk write so
   * the next `loadFileContent` call gets fresh content rather than the
   * stale pre-write cache entry.
   */
  workspaceIndex?: import('../../config/workspaceIndex.js').WorkspaceIndex;
  /**
   * Per-path set of content hashes written this run. When set, `write_file`
   * records each distinct write and soft-blocks a byte-identical re-write — a
   * no-op on disk and the signature of a model thrashing in a circle (write A →
   * write B → write A …). Threaded from `LoopState.writeHistoryByFile` so the
   * history persists across iterations. Absent in unit tests / non-loop calls,
   * where the check is simply skipped.
   */
  writeHistoryByFile?: Map<string, Set<string>>;
  /**
   * Per-path count of consecutive `write_file` calls with no intervening
   * verification of that file. `write_file` increments it and soft-blocks once
   * it exceeds the threshold (forcing the model to run/diagnose before rewriting
   * yet again); the loop resets a file's count when a verification exercises it.
   * Threaded from `LoopState.writesSinceVerifyByFile`; absent in unit tests /
   * non-loop calls, where the guard is skipped.
   */
  writesSinceVerifyByFile?: Map<string, number>;
  /**
   * Files the agent has successfully edited via `edit_file` this run. When set
   * and a path is present, `write_file` soft-blocks a full rewrite of that file
   * and tells the model to keep using `edit_file` — a regeneration would clobber
   * the targeted fixes. Threaded from `LoopState.filesEditedViaEditTool`; absent
   * in non-loop calls, where the guard is skipped.
   */
  filesEditedViaEditTool?: Set<string>;
  /**
   * The `search` / `replace` text of each `edit_file` call that changed a file
   * since its last full write, keyed by path (#692). With it, the guard above
   * refuses only a rewrite that undoes one of those edits, and lets a rewrite
   * that undoes none (a redesign) through. Threaded from
   * `LoopState.editsByFile`; without it, every rewrite of an edited file is
   * refused as before.
   */
  editsByFile?: Map<string, RecordedEdit[]>;
  /**
   * Per-path signature of the most recent `edit_file` call that failed with
   * "search and replace text are identical" or "search string not found" —
   * both are unrecoverable-without-more-info failures where the tool can only
   * show a hint, not safely auto-apply a guess. A small/weak model frequently
   * resubmits the EXACT same failing call rather than adapting to the hint
   * (observed: gemma4:e4b repeating an identical search===replace call twice
   * before cycle detection bailed the run with zero edits ever landing).
   * `edit_file` checks this before erroring: if the incoming call's signature
   * matches what's stored for this path, the model is stuck in a loop, so the
   * error escalates to a blunt, explicit instruction instead of repeating the
   * same hint verbatim. Cleared on a successful edit to that path. Threaded
   * from `LoopState.editFailureSignatures`; absent in unit tests / non-loop
   * calls, where the escalation is simply skipped (every failure looks "first
   * time").
   */
  editFailureSignatures?: Map<string, string>;
  /**
   * Content-search patterns already proven absent from the repo this run,
   * from `LoopState.zeroHitPatterns`; absent in unit tests / non-loop calls.
   */
  zeroHitPatterns?: Map<string, number>;
  /**
   * Consecutive dispatch-bounce counts per (tool, kind) — schema errors,
   * malformed JSON, example replays, unknown tools. The executor escalates
   * its bounce message on repeats and clears a tool's counts when it
   * executes successfully. Threaded from `LoopState.bounceCounts`; absent
   * in unit tests / non-loop calls, where escalation is skipped.
   */
  bounceCounts?: Map<string, number>;
  /**
   * Whether the chat view is currently visible. Approval prompts escalate to
   * a native blocking modal only when it is NOT — an inline card the user
   * cannot see is no gate at all, but a modal per command when the chat is
   * open is pop-up spam. Absent (non-chat hosts) reads as "not visible", so
   * approvals keep their pre-v0.119 modal behavior there.
   */
  isChatVisible?: () => boolean;
  /**
   * Shared handle on the externalized plan (S1). The loop owns the ref and
   * re-injects `<plan_state>` each turn; `update_plan` mutates `ref.plan`.
   * Absent when `sidecar.plan.externalized` is off (the tool errors politely).
   */
  planRef?: { plan: import('../plans/externalPlan.js').ExternalPlan | null };
  /**
   * The call was not made by the model: the loop synthesized it from a code
   * fence the model printed (fence-write coercion). write_file then refuses
   * content that would delete definitions the file already has.
   */
  synthesizedFromFence?: boolean;
  /**
   * What the user asked for in this run (`LoopState.userRequestText`, or the
   * parent run's for a sub-agent). The executor asks before a project-config
   * change the request does not name (#169). Absent outside the loop, where
   * every such change asks.
   */
  userRequestText?: string;
}

export interface ToolExecutor {
  (input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string>;
}

export interface RegisteredTool {
  definition: ToolDefinition;
  executor: ToolExecutor;
  requiresApproval: boolean;
  /**
   * When true, approval is required on every call regardless of approval
   * mode or per-tool `toolPermissions` overrides. Reserved for tools that
   * change SideCar's own runtime state (backend profile, user settings) —
   * the user's durable configuration must not change without an explicit
   * click, even if the agent is running in autonomous mode or the user
   * previously auto-allowed the tool.
   */
  alwaysRequireApproval?: boolean;
}

export function getRoot(): string {
  return workspace.workspaceFolders?.[0]?.uri.fsPath || '';
}

export function getRootUri(): Uri {
  const folder = workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error('No workspace folder open. Open a folder or workspace first.');
  }
  return folder.uri;
}

/**
 * Resolve the effective working-directory path for a tool call. When the
 * caller passes a `context.cwd` override (ShadowWorkspace uses this to
 * pin writes into the shadow worktree), use it; otherwise fall back to
 * the first workspace folder. All tools that read or write files should
 * use this helper instead of calling `getRoot()` / `getRootUri()` directly
 * so the shadow override is transparent to their existing logic.
 *
 * Returns an empty string when neither is available — consistent with
 * `getRoot()`'s existing behavior.
 */
export function resolveRoot(context?: ToolExecutorContext): string {
  return context?.cwd ?? getRoot();
}

/**
 * URI equivalent of `resolveRoot` for the `workspace.fs` APIs. Throws the
 * same way `getRootUri` does when no workspace folder is open and no
 * `context.cwd` was supplied.
 */
export function resolveRootUri(context?: ToolExecutorContext): Uri {
  if (context?.cwd) return Uri.file(context.cwd);
  return getRootUri();
}

/**
 * A relative path whose first segment is the workspace folder's own name,
 * when no folder of that name exists in the workspace (#670). The model knows
 * a file belongs at `/app/answer.py`, drops the leading slash, and writes
 * `app/answer.py`, which from the root `/app` lands at `/app/app/answer.py`.
 * Returns the path without that segment (`answer.py`) and the name, or null.
 * A real folder of that name, a `./` prefix, or a single-segment path is
 * left alone. The name is `context.toolRuntime.workspaceName` when set (the
 * folder as the model sees it), else the root's own folder name.
 */
export function workspaceNamePrefix(
  filePath: string,
  context?: ToolExecutorContext,
): { stripped: string; name: string } | null {
  if (typeof filePath !== 'string') return null;
  const root = resolveRoot(context);
  if (!root) return null;
  const name = context?.toolRuntime?.workspaceName || path.basename(path.resolve(root));
  const segments = filePath.split(/[\\/]/);
  if (segments.length < 2 || !name) return null;
  const same = process.platform === 'win32' ? segments[0].toLowerCase() === name.toLowerCase() : segments[0] === name;
  if (!same) return null;
  const stripped = segments.slice(1).join('/');
  if (!stripped) return null;
  if (fs.existsSync(path.join(root, segments[0]))) return null;
  return { stripped, name };
}

/**
 * The refusal for a write, edit or delete whose path starts with the
 * workspace's own name (see workspaceNamePrefix), or null. Refused rather
 * than redirected: `mylib/__init__.py` in a workspace named `mylib` is how a
 * new Python package starts, so the model is told both readings and how to
 * ask for the other one.
 */
export function workspaceNamePrefixRefusal(filePath: string, context?: ToolExecutorContext): string | null {
  const hit = workspaceNamePrefix(filePath, context);
  if (!hit) return null;
  return (
    `"${filePath}" starts with "${hit.name}/", the workspace folder's own name, and the workspace has no ` +
    `"${hit.name}" folder inside it. Paths are relative to the workspace root, which already is ${hit.name}/, ` +
    `so this would create ${hit.name}/${hit.name}/${hit.stripped}. If you meant the file at the root, use ` +
    `"${hit.stripped}". To create a new "${hit.name}" folder inside the workspace on purpose, use "./${filePath}".`
  );
}

/** Longest relative path `validateFilePath` accepts. */
export const MAX_FILE_PATH_CHARS = 240;

/** Reject obviously invalid file paths that indicate the model hallucinated. */
export function validateFilePath(filePath: string): string | null {
  if (!filePath || filePath.trim().length === 0) {
    return 'file path is empty.';
  }
  // Reject paths with backticks, control chars, or that look like prose
  if (/[`\x00-\x1f]/.test(filePath)) {
    return `invalid characters in file path: ${filePath.slice(0, 80)}`;
  }
  // Reject paths containing spaces that are clearly not file names
  // (e.g., "... ```) that contain diagram content"). Prose is caught by the
  // 60-char segment rule below; this cap only stops runaway strings. It was
  // 80, which refused real files (#509): a Sphinx test fixture under
  // tests/roots/test-ext-autosummary-imported_members/ is 103 chars, and five
  // Lite-300 models were refused reading it.
  if (filePath.length > MAX_FILE_PATH_CHARS) {
    return `file path too long (${filePath.length} chars): ${filePath.slice(0, 80)}...`;
  }
  // Reject paths that don't have at least one valid-looking segment
  const segments = filePath.split(/[\\/]/);
  for (const seg of segments) {
    if (seg.length > 60) {
      return `path segment too long, likely not a real file name: ${seg.slice(0, 60)}...`;
    }
  }
  // Block path traversal outside workspace. Only a segment that IS a parent
  // reference is refused, so catch-all routes like `app/[...slug]/page.tsx`
  // pass (#562). Windows strips trailing dots and spaces from a segment, so
  // `.. ` and `...` also climb; several callers have no realpath check after
  // this one.
  if (segments.some((seg) => /^\.\.[. ]*$/.test(seg))) {
    return `path traversal ("..") is not allowed: ${filePath}`;
  }
  if (path.isAbsolute(filePath)) {
    return `absolute paths are not allowed. Use a path relative to the workspace root.`;
  }
  // A colon in a relative path names an NTFS alternate data stream:
  // `.env::$DATA` opens `.env` while its name passes every basename check.
  if (filePath.includes(':')) {
    return `":" is not allowed in a file path: ${filePath.slice(0, 80)}`;
  }
  return null; // valid
}

/**
 * The workspace-relative form of an absolute path that points inside `root`,
 * or null (#503). nemotron-3.5-lightning got 288 "absolute paths are not
 * allowed" refusals in Lite-300, 226 of them for files inside the task's own
 * workspace, spelled the way the shell's `pwd` prints it (`/tmp/swe-repo-…`,
 * `/c/Users/…`). On Windows those Git Bash forms are read as the paths they
 * name: `/c/…` is `C:\…`, and `/tmp/…` is the user's temp folder, where Git
 * for Windows mounts it.
 *
 * Only lexical: the result is a relative path the model could have written
 * itself, and it goes through every check a relative path does
 * (validateFilePath, the protected and credential lists, and the real-path
 * containment that refuses a path leaving the root through a link). A path
 * that leads out of the root, or is the root itself, stays absolute and is
 * refused as before.
 */
export function workspaceRelativeFromAbsolute(
  root: string,
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const rel = relativeToWorkspace(root, filePath, platform);
  return rel === null || rel === '' ? null : rel;
}

/**
 * Whether `filePath` is an absolute path naming the workspace root itself,
 * in any of the forms workspaceRelativeFromAbsolute reads (#679). The root
 * is a folder: list_directory reads it as `.`, and the file tools refuse it
 * by name instead of as a bare "absolute paths are not allowed".
 */
export function isWorkspaceRootPath(
  root: string,
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return relativeToWorkspace(root, filePath, platform) === '';
}

/**
 * The forward-slash path relative to `root` that absolute `filePath` names:
 * `''` for the root itself, null for a relative path or anything outside the
 * root. Both `root` and its real path count, so a linked root matches.
 */
function relativeToWorkspace(root: string, filePath: string, platform: NodeJS.Platform): string | null {
  if (!root || typeof filePath !== 'string') return null;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const candidates: string[] = [];
  if (platform === 'win32') {
    const drive = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(filePath);
    const tmp = /^\/tmp(?:\/(.*))?$/.exec(filePath);
    if (drive) candidates.push(`${drive[1].toUpperCase()}:\\${drive[2] ?? ''}`);
    else if (tmp) {
      candidates.push(p.join(os.tmpdir(), tmp[1] ?? ''));
      candidates.push(p.join(realpathOrSelf(os.tmpdir()), tmp[1] ?? ''));
    } else if (/^[a-zA-Z]:[\\/]/.test(filePath)) candidates.push(filePath);
  } else if (filePath.startsWith('/')) {
    candidates.push(filePath);
  }
  if (candidates.length === 0) return null;
  const roots = [...new Set([p.resolve(root), p.resolve(realpathOrSelf(root))])];
  let insideRoot = false;
  for (const candidate of candidates) {
    for (const r of roots) {
      // win32's relative() compares case-insensitively, as the file system does.
      const rel = p.relative(r, p.resolve(candidate));
      // The root itself may come in another spelling: through a link, or with
      // a Windows 8.3 short name (`RUNNER~1`). Its real path settles it. Only
      // the root gets this: paths under it keep the plain comparison.
      if (rel === '' || p.relative(r, realpathOrSelf(candidate)) === '') {
        insideRoot = true;
        continue;
      }
      if (rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) continue;
      return rel.split(p.sep).join('/');
    }
  }
  return insideRoot ? '' : null;
}

/**
 * Where a path under `root` really lands, as a forward-slash path relative to
 * the real root: symbolic links and junctions followed, Windows 8.3 short
 * names (`SIDECA~1`) expanded. A path that does not exist yet is resolved
 * through its deepest existing ancestor. A link whose target does not exist
 * is judged by that target: writing through it creates the target. Null when
 * it lands outside the root.
 */
export function realWorkspaceRelative(root: string, filePath: string): string | null {
  const absRoot = path.resolve(root);
  const realRoot = realpathOrSelf(absRoot);
  let existing = path.resolve(absRoot, filePath);
  const rest: string[] = [];
  let hops = 0;
  for (;;) {
    if (existing === absRoot) {
      existing = realRoot;
      break;
    }
    try {
      existing = fs.realpathSync.native(existing);
      break;
    } catch {
      const target = readlinkOrNull(existing);
      if (target !== null) {
        // A chain this long is a loop; the OS gives up sooner.
        if (++hops > 40) return null;
        existing = path.resolve(path.dirname(existing), target);
        continue;
      }
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const rel = path.relative(realRoot, path.join(existing, ...rest));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function readlinkOrNull(p: string): string | null {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Why an Audit Mode entry for `filePath` may not be applied to disk, or null.
 * The buffer's state file is restored at activation and could have been
 * written by anyone, so the write tools' rules are applied again here.
 */
export function auditPathRefusal(filePath: string): string | null {
  return (
    validateFilePath(filePath) ??
    isProtectedWritePath(filePath) ??
    (isSensitiveFile(filePath) ? `"${filePath}" is a credential file; it is not written from the audit buffer.` : null)
  );
}

/**
 * Files that make another program run commands -- VS Code tasks and settings,
 * MCP server lists, git hook managers, direnv, dev containers, submodules. The
 * agent may still change them, but never without the user confirming the
 * exact write, in any mode (see detectIrrecoverable).
 */
const EXECUTION_CONFIG_PATHS: readonly RegExp[] = [
  /^\.vscode\//,
  /^\.mcp\.json$/,
  /^\.husky\//,
  /^\.githooks\//,
  /^\.pre-commit-config\.ya?ml$/,
  /^\.envrc$/,
  /^\.gitmodules$/,
  /^\.devcontainer\//,
  /^\.devcontainer\.json$/,
];

/** The normalized form both checks below compare: forward slashes, no `./`, lower case. */
function normalizeRel(filePath: string): string {
  return path.posix
    .normalize(filePath.replace(/\\/g, '/'))
    .replace(/^(\.\/)+/, '')
    .toLowerCase();
}

/** True when a workspace-relative path is a file another program runs commands from. */
export function isExecutionConfigPath(filePath: string): boolean {
  const normalized = normalizeRel(filePath);
  return EXECUTION_CONFIG_PATHS.some((p) => p.test(normalized));
}

/**
 * The refusal for a tool reaching `filePath` under `root`, judged on the file
 * it really reaches rather than the name it was given: outside the workspace
 * (through a link), a credential file, or -- for writes -- SideCar's protected
 * state. Null when the access is allowed.
 */
export function realPathRefusal(root: string, filePath: string, access: 'read' | 'write'): string | null {
  const real = realWorkspaceRelative(root, filePath);
  if (real === null) {
    return `"${filePath}" resolves outside the workspace (through a symbolic link or junction); it may not be ${access === 'read' ? 'read' : 'written'}.`;
  }
  if (isSensitiveFile(real)) {
    return `"${filePath}" is a credential file (${real}); the agent may not ${access === 'read' ? 'read' : 'change'} it.`;
  }
  if (access === 'write') {
    // The confirmation for these files is keyed on the path as given; one
    // reached under another name (a link, a short name) would skip it.
    if (isExecutionConfigPath(real) && normalizeRel(real) !== normalizeRel(filePath)) {
      return `"${filePath}" is another name for ${real}; write it by its real path.`;
    }
    return isProtectedWritePath(real);
  }
  return null;
}

export const SENSITIVE_PATTERNS = [
  /^\.env($|\.)/i, // .env, .env.local, .env.production
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /credentials\.json$/i,
  /secrets?\.(json|ya?ml|toml)$/i,
  /\.secret$/i,
  /token\.json$/i,
  /service.account\.json$/i,
];

/**
 * Paths under these prefixes are SideCar's own internal state. Writes
 * to them are rejected so a prompt-injected agent can't erase the
 * audit log, poison persistent memories, or corrupt the cache. Reads
 * are still allowed — the agent can legitimately consult its own
 * memory or audit trail.
 *
 * Human-editable areas (SIDECAR.md, plans/, specs/, scratchpad/) are
 * intentionally NOT listed — those are normal working files.
 */
export const PROTECTED_WRITE_PREFIXES = [
  '.sidecar/logs/', // repudiation: audit log must not be erasable
  '.sidecar/memory/', // poisoning: persistent memories must not be forgeable
  '.sidecar/sessions/', // tampering: session history must not be rewritable
  '.sidecar/cache/', // corruption: cache invariants would break
  '.sidecar/audit-buffer/', // its entries are applied to disk on restore
  '.sidecar/facets/', // facets carry their own instructions and tools
  '.git/', // hooks and config run commands outside any approval
];

/**
 * Credential files known by their place in a repository rather than their
 * name. A repository's git config can hold a token: a clone made as
 * `https://user:token@host/...` keeps it in the remote URL, and CI checkouts
 * store an `http.<url>.extraheader` with one. Submodules keep theirs under
 * `.git/modules/<name>/config`.
 */
const SENSITIVE_REPO_PATHS = [/(^|\/)\.git\/config$/i, /(^|\/)\.git\/modules\/.+\/config$/i];

export function isSensitiveFile(filePath: string): boolean {
  const basename = filePath.split(/[\\/]/).pop() || '';
  if (SENSITIVE_PATTERNS.some((p) => p.test(basename))) return true;
  const slashed = filePath.replace(/\\/g, '/');
  return SENSITIVE_REPO_PATHS.some((p) => p.test(slashed));
}

/**
 * Resolve a path a read-only tool will read and send to the model. Tools that
 * need no approval must not become a way around read_file's rules: the file
 * has to be inside `root`, and must not be a credential file. Returns the
 * absolute path, or throws with what the user can do instead.
 */
export function resolveWorkspaceReadPath(requested: string, root: string): string {
  const resolved = path.resolve(root, requested);
  const rel = path.relative(root, resolved);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `"${requested}" is outside the workspace. This tool reads only workspace files -- ` +
        `copy the file into the project (or attach it to the chat) and try again.`,
    );
  }
  if (isSensitiveFile(resolved)) {
    throw new Error(`"${requested}" appears to contain secrets or credentials; the agent may not read it.`);
  }
  const real = realPathRefusal(root, requested, 'read');
  if (real) throw new Error(real);
  return resolved;
}

/**
 * Check whether a write to the given path should be rejected because
 * it targets SideCar's protected internal state. Returns an error
 * message if blocked, or null if the write is allowed.
 *
 * The path is judged the way the filesystem will resolve it, not as typed:
 * `.sidecar/./memory/x`, `.sidecar//logs/x` and `./.sidecar/settings.json`
 * all land on protected state once joined to the root, and Windows and macOS
 * filesystems are case-insensitive, so `.SIDECAR/memory` is the same folder.
 */
export function isProtectedWritePath(filePath: string): string | null {
  const normalized = path.posix
    .normalize(filePath.replace(/\\/g, '/'))
    .replace(/^(\.\/)+/, '')
    .toLowerCase();
  if (normalized === '.sidecar/policy.json') {
    return `Refusing to write the repository's tool policy (${filePath}). Ask the user to edit it directly.`;
  }
  if (normalized === '.sidecar/settings.json') {
    return `Refusing to write SideCar's own settings file (${filePath}). Ask the user to edit it directly.`;
  }
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    if (normalized.startsWith(prefix) || normalized === prefix.slice(0, -1)) {
      return (
        `Refusing to write under ${prefix} — this path is ` +
        (prefix === '.git/'
          ? `git's own directory, whose hooks and config run commands, `
          : `SideCar's internal state (audit log, memory, sessions, cache, audit buffer or facets), `) +
        `and must not be modified by the agent. If it needs changing, ask the user to do it directly.`
      );
    }
  }
  return null;
}

/**
 * POSIX-shell-safe single-quoting. Any `'` in the input is escaped as
 * `'\''` which ends the current quoted string, emits a literal quote,
 * and opens a new quoted string. Safe even for paths containing
 * metacharacters like `$`, `` ` ``, `;`, `&`, `|`, space, newline.
 *
 * Used by `run_tests`, `latex_compile` and `profile_code` to interpolate a
 * model-supplied path into a shell command, after `hasShellMetachar` has
 * rejected anything dangerous. What survives that check is double-quoted
 * instead: ShellSession falls back to cmd.exe on Windows, which takes `'` as
 * a literal character, so `pdflatex 'main.tex'` looked for a file named
 * `'main.tex'` (#117). Double quotes group the same way in bash, cmd.exe and
 * PowerShell for any value free of the characters each still expands inside
 * them; a value holding one of those keeps the POSIX form.
 */
export function shellQuote(value: string): string {
  if (!/["$`\\%!\n\r]/.test(value)) return `"${value}"`;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Reject paths that contain shell metacharacters — belt-and-suspenders on top of `validateFilePath`. */
export function hasShellMetachar(value: string): boolean {
  return /[\n\r;&|`$<>()!*?[\]{}"'\\]/.test(value);
}

/** Normalize any thrown value into an error message string. */
export function formatToolError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
