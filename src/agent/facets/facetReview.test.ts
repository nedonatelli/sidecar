import { describe, it, expect, vi } from 'vitest';
import { Uri, window, commands, workspace } from 'vscode';
import {
  filesTouchedByDiff,
  planFacetReview,
  createDefaultFacetReviewUi,
  getWorkspaceMainRoot,
} from './facetReview.js';
import type { FacetDispatchBatchResult, FacetDispatchResult } from './facetDispatcher.js';

// ---------------------------------------------------------------------------
// Tests for facetReview.ts.
//
// The planner is pure and covered directly. The review loop uses an
// injectable UI so we can drive the user-choice sequence without
// touching `window.*` at all.
// ---------------------------------------------------------------------------

const GIT_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-old
+new
`;

const MULTI_FILE_DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-old
+new
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1 +1 @@
-old
+new
`;

function makeResult(
  facetId: string,
  pendingDiff?: string,
  overrides: Partial<FacetDispatchResult> = {},
): FacetDispatchResult {
  return {
    facetId,
    output: '',
    success: true,
    charsConsumed: 0,
    sandbox: pendingDiff
      ? { mode: 'shadow', applied: false, reason: 'deferred', pendingDiff, shadowId: `s-${facetId}` }
      : { mode: 'shadow', applied: false, reason: 'empty-diff', shadowId: `s-${facetId}` },
    durationMs: 1,
    ...overrides,
  };
}

function makeBatch(results: FacetDispatchResult[]): FacetDispatchBatchResult {
  return { results, rpcWireTrace: [] };
}

describe('filesTouchedByDiff', () => {
  it('extracts git-header paths', () => {
    expect(filesTouchedByDiff(GIT_DIFF)).toEqual(['src/a.ts']);
  });

  it('returns multiple files from a multi-file diff', () => {
    expect(filesTouchedByDiff(MULTI_FILE_DIFF).sort()).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('falls back to +++ lines when git headers are absent', () => {
    const patch = `--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n`;
    expect(filesTouchedByDiff(patch)).toEqual(['src/x.ts']);
  });
});

describe('planFacetReview', () => {
  it('routes failed facets to skipped with their error message', () => {
    const batch = makeBatch([makeResult('coder', undefined, { success: false, errorMessage: 'boom' })]);
    const plan = planFacetReview(batch);
    expect(plan.entries).toHaveLength(0);
    expect(plan.skipped).toEqual([{ facetId: 'coder', reason: 'boom' }]);
  });

  it('routes empty-diff facets to skipped with their sandbox reason', () => {
    const batch = makeBatch([makeResult('coder')]);
    const plan = planFacetReview(batch);
    expect(plan.entries).toHaveLength(0);
    expect(plan.skipped[0].reason).toBe('empty-diff');
  });

  it('computes overlaps across facets touching the same file', () => {
    const batch = makeBatch([
      makeResult('a', GIT_DIFF),
      makeResult('b', GIT_DIFF),
      makeResult(
        'c',
        `diff --git a/unrelated.ts b/unrelated.ts\n--- a/unrelated.ts\n+++ b/unrelated.ts\n@@ -1 +1 @@\n-x\n+y\n`,
      ),
    ]);
    const plan = planFacetReview(batch);
    expect(plan.entries).toHaveLength(3);
    const a = plan.entries.find((e) => e.facetId === 'a')!;
    const b = plan.entries.find((e) => e.facetId === 'b')!;
    const c = plan.entries.find((e) => e.facetId === 'c')!;
    expect(a.overlapsWith).toEqual(['b']);
    expect(b.overlapsWith).toEqual(['a']);
    expect(c.overlapsWith).toEqual([]);
  });
});

describe('createDefaultFacetReviewUi', () => {
  it('returns an object with all required methods', () => {
    const ui = createDefaultFacetReviewUi();
    expect(typeof ui.showQuickPick).toBe('function');
    expect(typeof ui.showInfo).toBe('function');
    expect(typeof ui.showError).toBe('function');
    expect(typeof ui.openDiff).toBe('function');
  });

  it('showInfo calls window.showInformationMessage', () => {
    const spy = vi.spyOn(window, 'showInformationMessage').mockReturnValue(undefined as never);
    createDefaultFacetReviewUi().showInfo('facet applied');
    expect(spy).toHaveBeenCalledWith('facet applied');
    vi.restoreAllMocks();
  });

  it('showError calls window.showErrorMessage', () => {
    const spy = vi.spyOn(window, 'showErrorMessage').mockReturnValue(undefined as never);
    createDefaultFacetReviewUi().showError('facet error');
    expect(spy).toHaveBeenCalledWith('facet error');
    vi.restoreAllMocks();
  });

  it('showQuickPick delegates to window.showQuickPick', async () => {
    const spy = vi.spyOn(window, 'showQuickPick').mockResolvedValue(undefined as never);
    await createDefaultFacetReviewUi().showQuickPick([{ label: 'coder' }] as never, 'pick a facet');
    expect(spy).toHaveBeenCalledWith(expect.any(Array), { placeHolder: 'pick a facet' });
    vi.restoreAllMocks();
  });

  it('openDiff executes vscode.diff command', async () => {
    const spy = vi.spyOn(commands, 'executeCommand').mockResolvedValue(undefined);
    const left = Uri.file('/tmp/left.diff');
    const right = Uri.file('/tmp/right.diff');
    await createDefaultFacetReviewUi().openDiff(left, right, 'Facet diff');
    expect(spy).toHaveBeenCalledWith('vscode.diff', left, right, 'Facet diff', { preview: true });
    vi.restoreAllMocks();
  });
});

// ---------------------------------------------------------------------------
// getWorkspaceMainRoot
// ---------------------------------------------------------------------------

describe('getWorkspaceMainRoot', () => {
  it('returns the fsPath of the first workspace folder', () => {
    const root = getWorkspaceMainRoot();
    expect(typeof root).toBe('string');
    expect(root).toBeTruthy();
  });

  it('returns undefined when workspaceFolders is undefined', () => {
    const wsMock = workspace as Record<string, unknown>;
    const original = wsMock.workspaceFolders;
    wsMock.workspaceFolders = undefined;
    expect(getWorkspaceMainRoot()).toBeUndefined();
    wsMock.workspaceFolders = original;
  });
});
