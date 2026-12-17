import { window } from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { GitCLI } from '../../github/git.js';
import { ShadowWorkspace } from './shadowWorkspace.js';
import type { PendingEdit } from '../pendingEdits.js';
import { runAgentLoop, type AgentCallbacks, type AgentOptions } from '../loop.js';
import type { SideCarClient } from '../../ollama/client.js';
import type { ChatMessage } from '../../ollama/types.js';
import { getConfig } from '../../config/settings.js';
import { getRoot } from '../tools/shared.js';
import { ToolRuntime } from '../tools/runtime.js';

/**
 * Result of a sandboxed agent-loop run. Indicates whether the run
 * happened directly against the main tree (`mode: 'direct'` when shadow
 * mode is off or no workspace is open) or inside a shadow worktree,
 * and — if sandboxed — whether the diff was ultimately applied.
 */
export interface SandboxResult {
  mode: 'direct' | 'shadow';
  /** True iff the run actually modified the user's main working tree. */
  applied: boolean;
  /** Human-readable reason when `applied` is false in shadow mode. */
  reason?: 'empty-diff' | 'rejected' | 'apply-failed' | 'deferred' | 'pending-review' | 'dismissed';
  /** On shadow failure / rejection, the unified diff that was almost-applied. Useful for logging and debug surfaces. */
  rejectedDiff?: string;
  /**
   * When the caller passed `deferPrompt: true`, the
   * sandbox captures the diff here instead of prompting. The shadow
   * worktree itself is still disposed after capture; the caller is
   * expected to `git apply` the saved patch later during an aggregated
   * review flow. Empty diffs surface as `reason: 'empty-diff'` with no
   * `pendingDiff` payload, matching the non-deferred path.
   */
  pendingDiff?: string;
  /** The shadow's task ID when mode is 'shadow'. Lets callers correlate logs with .sidecar/shadows/<id>/. */
  shadowId?: string;
  /**
   * The run's final message history, as `runAgentLoop` returned it. The loop
   * works on a copy, so the caller's `messages` array never sees the run —
   * a caller that keeps a transcript must take it from here.
   */
  messages?: ChatMessage[];
}

/**
 * Run the agent loop inside a Shadow Workspace — an ephemeral git
 * worktree at `.sidecar/shadows/<task-id>/` — so the user's main
 * working tree stays pristine until they accept the resulting diff.
 *
 * Behavior by `sidecar.shadowWorkspace.mode`:
 *   - `off` / `opt-in` → delegates straight to `runAgentLoop` (main
 *                tree) unless the caller passes `forceShadow: true` —
 *                the `/sandbox <task>` chat command does exactly that.
 *                An explicit per-task request wins regardless of mode,
 *                because the user asked for isolation by name.
 *   - `always` → every invocation wraps in a shadow unconditionally.
 *
 * When sandboxed, every tool call carries `context.cwd = shadow.path`
 * via the `cwdOverride` option plumbed through the loop's
 * executor context, so fs-tool writes (`write_file`, `edit_file`, etc.)
 * land in the shadow. At run's end, if the shadow produced any diff,
 * the user reviews it:
 *   - with `reviewInPanel` (the chat panel) and a `pendingEdits` store, each
 *     changed text file goes to Pending Agent Changes, for a per-file diff,
 *     accept and discard there (#540);
 *   - otherwise, or when a change is binary or mode-only, a QuickPick:
 *     Accept → `shadow.applyToMain()` stages the patch onto main; Reject →
 *     the shadow is discarded; dismissing it keeps the shadow and says where.
 *
 * Still open on this feature: per-hunk review UI, conflict-rebase
 * handling, and symlinked build dirs.
 */
export async function runAgentLoopInSandbox(
  client: SideCarClient,
  messages: ChatMessage[],
  callbacks: AgentCallbacks,
  signal: AbortSignal,
  options: AgentOptions = {},
  sandboxOptions: {
    forceShadow?: boolean;
    deferPrompt?: boolean;
    suppressShadow?: boolean;
    reviewInPanel?: boolean;
  } = {},
): Promise<SandboxResult> {
  const cfg = options.config ?? getConfig();
  const shouldSandbox =
    !sandboxOptions.suppressShadow && (cfg.shadowWorkspaceMode === 'always' || sandboxOptions.forceShadow === true);

  if (!shouldSandbox) {
    const finalMessages = await runAgentLoop(client, messages, callbacks, signal, options);
    return { mode: 'direct', applied: true, messages: finalMessages };
  }

  const mainRoot = getRoot();
  if (!mainRoot) {
    // No workspace folder open — the shadow has nothing to branch off of.
    // Fall through to direct execution and log the reason.
    callbacks.onText?.('\n[shadow mode skipped: no workspace folder is open. Agent writes will land directly.]\n');
    const finalMessages = await runAgentLoop(client, messages, callbacks, signal, options);
    return { mode: 'direct', applied: true, messages: finalMessages };
  }

  // The worktree holds the whole repository, so with a subfolder open the run's
  // `src/app.ts` would be the repository's, not the workspace's. Refused rather
  // than run directly: the user asked for isolation (#566).
  const prefix = await new GitCLI(mainRoot).showPrefix().catch(() => '');
  if (prefix) {
    throw new Error(
      `Shadow mode needs the repository's top folder open in VS Code; this workspace is its "${prefix.replace(/\/$/, '')}" ` +
        `subfolder. Open the top folder, or turn shadow mode off (sidecar.shadowWorkspace.mode) to run here directly.`,
    );
  }

  const shadow = new ShadowWorkspace({ mainRoot });
  // Per-run shell rooted at the shadow worktree so run_command / run_tests /
  // profiling execute against the agent's edits, not the main tree. Graph /
  // embedding lookups on this runtime are null and fall through to the default
  // (main-tree) index, which is correct — the shadow's edits aren't indexed.
  const shadowRuntime = new ToolRuntime(shadow.path);
  let failedWithChanges = false;
  let keepShadow = false;
  try {
    await shadow.create();
    callbacks.onText?.(`\n[shadow workspace ${shadow.id} active at ${shadow.path}]\n`);

    let finalMessages: ChatMessage[];
    try {
      finalMessages = await runAgentLoop(client, messages, callbacks, signal, {
        ...options,
        skipScratchCleanup: true,
        cwdOverride: shadow.path,
        toolRuntime: shadowRuntime,
      });
    } catch (err) {
      // A run that fails partway may still have done work worth keeping, and
      // the worktree is the only copy of it: don't clean that up.
      failedWithChanges = (await shadow.diff().catch(() => '')) !== '';
      // In the error as well as the stream: fork, facet and Auto Mode runs use
      // silent callbacks, so the note below reached nobody and the worktree sat
      // there unmentioned (the sweep keeps registered worktrees) (#566).
      if (failedWithChanges && err instanceof Error) {
        err.message += ` [its changes are preserved in the shadow at ${shadow.path}]`;
      }
      throw err;
    }

    const diff = await shadow.diff();
    if (!diff) {
      callbacks.onText?.('\n[shadow task complete — no changes to apply]\n');
      return { mode: 'shadow', applied: false, reason: 'empty-diff', shadowId: shadow.id, messages: finalMessages };
    }

    // deferred prompts for multi-facet batches. Capture
    // the diff so a later aggregated review flow can apply it via
    // `git apply` onto main; skip the per-run quickpick entirely. The
    // shadow is still disposed in `finally` (the patch string is what
    // we need, not the worktree).
    if (sandboxOptions.deferPrompt === true) {
      callbacks.onText?.(`\n[shadow ${shadow.id} deferred — diff captured for aggregated review]\n`);
      return {
        mode: 'shadow',
        applied: false,
        reason: 'deferred',
        pendingDiff: diff,
        shadowId: shadow.id,
        messages: finalMessages,
      };
    }

    // The chat panel reviews per file in Pending Agent Changes (#540). Binary
    // or mode-only changes, which the store can't hold, fall back to the pick.
    if (sandboxOptions.reviewInPanel === true && options.pendingEdits) {
      const entries = await shadowReviewEntries(shadow).catch(() => null);
      if (entries && entries.length > 0) {
        for (const e of entries) {
          options.pendingEdits.record(
            e.filePath,
            e.originalContent,
            e.newContent,
            e.newContent === null ? 'delete_file' : 'write_file',
          );
        }
        callbacks.onText?.(
          `\n[shadow ${shadow.id}: ${entries.length} change(s) are waiting in Pending Agent Changes — ` +
            `review, accept or discard each file there]\n`,
        );
        return {
          mode: 'shadow',
          applied: false,
          reason: 'pending-review',
          shadowId: shadow.id,
          messages: finalMessages,
        };
      }
    }

    const lineCount = diff.split('\n').length;
    const fileCount = (diff.match(/^diff --git /gm) || []).length || (diff.match(/^--- /gm) || []).length;
    const accept = await window.showQuickPick(
      [
        {
          label: '$(check) Accept shadow changes',
          description: `Apply ${fileCount} file(s), ${lineCount} diff lines to main`,
          value: 'accept' as const,
        },
        {
          label: '$(close) Reject — keep main untouched',
          description: 'Discard the shadow; main tree is unchanged',
          value: 'reject' as const,
        },
      ],
      {
        placeHolder: `Shadow ${shadow.id}: review and choose`,
        title: 'Shadow Workspace Review',
        ignoreFocusOut: true,
      },
    );

    if (accept?.value === 'accept') {
      try {
        await shadow.applyToMain();
        callbacks.onText?.(`\n[shadow ${shadow.id} applied to main (${fileCount} files, ${lineCount} diff lines)]\n`);
        return { mode: 'shadow', applied: true, shadowId: shadow.id, messages: finalMessages };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        callbacks.onText?.(`\n[shadow ${shadow.id} apply failed: ${msg}]\n`);
        return {
          mode: 'shadow',
          applied: false,
          reason: 'apply-failed',
          rejectedDiff: diff,
          shadowId: shadow.id,
          messages: finalMessages,
        };
      }
    }

    if (!accept) {
      // Escape or a click away is not a Reject: keep the run's work (#540).
      keepShadow = true;
      callbacks.onText?.(
        `\n[shadow review dismissed — nothing applied, and the changes are kept in the shadow at ${shadow.path}. ` +
          `Delete that folder to discard them.]\n`,
      );
      return { mode: 'shadow', applied: false, reason: 'dismissed', shadowId: shadow.id, messages: finalMessages };
    }

    callbacks.onText?.(`\n[shadow ${shadow.id} rejected — main tree unchanged]\n`);
    return {
      mode: 'shadow',
      applied: false,
      reason: 'rejected',
      rejectedDiff: diff,
      shadowId: shadow.id,
      messages: finalMessages,
    };
  } finally {
    // Tear down the per-run shell child process before the worktree goes away.
    shadowRuntime.dispose();
    if (failedWithChanges) {
      callbacks.onText?.(`\n[the run failed; its changes are preserved in the shadow at ${shadow.path}]\n`);
    } else if (keepShadow) {
      // The dismissed review's note already says where the shadow is.
    } else if (cfg.shadowWorkspaceAutoCleanup) {
      await shadow.dispose();
    } else {
      // Leave the worktree behind for post-mortem. The user gets a
      // note pointing at the path so they can inspect it, git-diff
      // it, or re-apply it manually.
      callbacks.onText?.(`\n[shadow preserved at ${shadow.path} (autoCleanup=false)]\n`);
    }
  }
}

/**
 * The shadow's changes as review entries (#540): one per changed file, with the
 * main tree's current content as the baseline (what an accept would overwrite;
 * `null` for a file main doesn't have) and the shadow's content as the
 * proposal (`null` for a file the run deleted). Null when a change can't be
 * shown as text — a binary file, a type change, or a mode-only change — so the
 * caller keeps the whole-patch review.
 */
export async function shadowReviewEntries(
  shadow: Pick<ShadowWorkspace, 'changedFiles' | 'path' | 'mainRoot'>,
): Promise<Pick<PendingEdit, 'filePath' | 'originalContent' | 'newContent'>[] | null> {
  const read = async (file: string): Promise<Buffer | null> => {
    try {
      return await fs.promises.readFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  };
  const text = (buf: Buffer | null): string | null | undefined =>
    buf === null ? null : buf.includes(0) ? undefined : buf.toString('utf-8');
  const entries: Pick<PendingEdit, 'filePath' | 'originalContent' | 'newContent'>[] = [];
  for (const { path: rel, status } of await shadow.changedFiles()) {
    if (status.startsWith('T')) return null;
    const filePath = path.resolve(shadow.mainRoot, rel);
    const before = text(await read(filePath));
    const after = status.startsWith('D') ? null : text(await read(path.join(shadow.path, rel)));
    if (before === undefined || after === undefined) return null; // binary
    if (before === after) return null; // a mode-only change
    entries.push({ filePath, originalContent: before, newContent: after });
  }
  return entries;
}
