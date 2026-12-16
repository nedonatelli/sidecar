import { Uri } from 'vscode';
import { filesTouchedByDiff, getWorkspaceMainRoot, createBaseReviewUi } from '../diffReview/shared.js';
import type { FacetDispatchBatchResult, FacetDispatchResult } from './facetDispatcher.js';

export { filesTouchedByDiff, getWorkspaceMainRoot };

// ---------------------------------------------------------------------------
// Facet batch review.
//
// After `dispatchFacets` completes with `deferPrompt: true`, every
// facet carries a `pendingDiff` in its `sandbox` field instead of
// having prompted the user mid-run. This module turns that batch into
// a single review surface:
//
//   1. Build an apply plan: parse per-facet diffs for the files they
//      touch; detect cross-facet overlap (two facets editing the same
//      file is a conflict — the second one sees a dirty tree).
//   2. Drive a quickpick UI that lets the user Accept / Reject / Diff
//      one facet at a time. Accepted facets are queued for apply in
//      the order they were chosen.
//   3. After the review loop exits, apply queued diffs to main in
//      order using `git apply`. Conflicts during apply surface as
//      per-facet errors and stop subsequent applies to that same
//      path — the rest of the queue continues.
//
// The pure planner + per-step handlers live here; `extension.ts` and
// `facetCommands.ts` thread in the real VS Code surface. Tests inject
// a `FacetReviewUi` shim so they don't need `window.*`.
// ---------------------------------------------------------------------------

export interface FacetApplyPlanEntry {
  readonly facetId: string;
  readonly displayName: string;
  readonly pendingDiff: string;
  readonly files: readonly string[];
  /**
   * Other facetIds in the batch that also touch at least one file in
   * `files`. Surfaced to the user so they understand the apply-order
   * risk. Does NOT prevent apply; the planner is advisory.
   */
  readonly overlapsWith: readonly string[];
}

export interface FacetReviewPlan {
  readonly entries: readonly FacetApplyPlanEntry[];
  /** Facets that returned no pendingDiff (empty-diff, failed run, direct mode). */
  readonly skipped: readonly { facetId: string; reason: string }[];
}

/**
 * Build a review plan from a batch result. Facets without a
 * `pendingDiff` (failed / empty-diff / non-shadow mode) are collected
 * into `skipped` with a reason string; the user sees them in the
 * picker header so nothing is silently dropped.
 */
export function planFacetReview(batch: FacetDispatchBatchResult): FacetReviewPlan {
  const reviewable: Array<{ result: FacetDispatchResult; files: string[] }> = [];
  const skipped: Array<{ facetId: string; reason: string }> = [];

  for (const r of batch.results) {
    const diff = r.sandbox.pendingDiff;
    if (diff && diff.length > 0) {
      reviewable.push({ result: r, files: filesTouchedByDiff(diff) });
    } else if (!r.success) {
      skipped.push({ facetId: r.facetId, reason: r.errorMessage ?? 'failed' });
    } else {
      skipped.push({ facetId: r.facetId, reason: r.sandbox.reason ?? 'no-diff' });
    }
  }

  const entries: FacetApplyPlanEntry[] = reviewable.map(({ result, files }) => {
    const overlapsWith = reviewable
      .filter((other) => other.result.facetId !== result.facetId)
      .filter((other) => other.files.some((f) => files.includes(f)))
      .map((other) => other.result.facetId);
    return {
      facetId: result.facetId,
      displayName: result.facetId,
      pendingDiff: result.sandbox.pendingDiff ?? '',
      files,
      overlapsWith,
    };
  });

  return { entries, skipped };
}

// ---------------------------------------------------------------------------
// Review UI
// ---------------------------------------------------------------------------

export interface FacetReviewUi {
  showQuickPick<T extends { label: string }>(items: T[], placeholder: string): Promise<T | undefined>;
  showInfo(message: string): void;
  showError(message: string): void;
  /** Open VS Code's diff editor — compares `left` vs `right` at `title`. */
  openDiff(left: Uri, right: Uri, title: string): Promise<void>;
}

export interface FacetReviewDeps {
  readonly ui: FacetReviewUi;
  /** Absolute path of the main working tree for `git apply`. */
  readonly mainRoot: string;
  /**
   * Overrideable applier. Production wiring calls `GitCLI.applyPatch`;
   * tests inject a spy. Returns the `git apply` stdout on success,
   * throws on conflict.
   */
  readonly applyDiff?: (mainRoot: string, diff: string) => Promise<string>;
  /**
   * Hook for writing temp scratch files for the diff viewer. Tests
   * inject a no-op; production writes to `os.tmpdir()`.
   */
  readonly writeTempFile?: (prefix: string, content: string) => Promise<Uri>;
}

export interface FacetReviewOutcome {
  readonly applied: readonly string[];
  readonly rejected: readonly string[];
  readonly failed: readonly { facetId: string; error: string }[];
  readonly cancelledRemaining: readonly string[];
}

export function createDefaultFacetReviewUi(): FacetReviewUi {
  return createBaseReviewUi();
}
