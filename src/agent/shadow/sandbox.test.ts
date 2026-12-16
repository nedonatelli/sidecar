import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { window } from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PendingEditStore } from '../pendingEdits.js';

// Mock the ShadowWorkspace module at load-time because vi.spyOn can't
// replace a class constructor after the fact. Each test reconfigures
// the mock via `mockImplementation` on the default-exported constructor.
const shadowMockCtor = vi.fn();
vi.mock('./shadowWorkspace.js', () => ({
  ShadowWorkspace: function (this: unknown, ...args: unknown[]) {
    return shadowMockCtor(...args);
  },
}));

import * as settings from '../../config/settings.js';
import * as shared from '../tools/shared.js';
import * as loopModule from '../loop.js';
import { runAgentLoopInSandbox } from './sandbox.js';

// Tests cover the dispatch logic in sandbox.ts — when to shadow, when to
// go direct, and the accept/reject path at run's end. We mock
// `runAgentLoop` and `ShadowWorkspace` so we exercise the wrapper's
// branching without actually spawning git worktrees here (those are
// covered in shadowWorkspace.test.ts against real tmp repos).

type Callbacks = Parameters<typeof runAgentLoopInSandbox>[2];

describe('runAgentLoopInSandbox', () => {
  let textMessages: string[];
  let callbacks: Callbacks;

  beforeEach(() => {
    textMessages = [];
    callbacks = {
      onText: (t: string) => textMessages.push(t),
      onToolCall: () => {},
      onToolResult: () => {},
      onDone: () => {},
    } as unknown as Callbacks;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    shadowMockCtor.mockReset();
  });

  describe('mode = off', () => {
    it('delegates straight to runAgentLoop without creating a shadow', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({ shadowWorkspaceMode: 'off' } as never);
      const loopSpy = vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(loopSpy).toHaveBeenCalledOnce();
      expect(shadowMockCtor).not.toHaveBeenCalled();
      expect(result.mode).toBe('direct');
      expect(result.applied).toBe(true);
      expect(result.messages).toEqual([]);
    });
  });

  describe('mode = opt-in without forceShadow', () => {
    it('delegates straight to runAgentLoop without creating a shadow', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({ shadowWorkspaceMode: 'opt-in' } as never);
      const loopSpy = vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(loopSpy).toHaveBeenCalledOnce();
      expect(shadowMockCtor).not.toHaveBeenCalled();
      expect(result.mode).toBe('direct');
    });
  });

  // /sandbox is an explicit per-task request — it must shadow regardless of
  // mode, including 'off'. Only `suppressShadow` (nested-shadow guard) wins.
  describe.each(['off', 'opt-in'] as const)('mode = %s with forceShadow', (mode) => {
    it('creates a shadow, and the run inside it skips scratch cleanup (#541)', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({ shadowWorkspaceMode: mode } as never);
      const loopSpy = vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
      const createMock = vi.fn().mockResolvedValue(undefined);
      shadowMockCtor.mockReturnValue({
        id: 'task-force123',
        path: '/tmp/shadows/task-force123',
        mainRoot: '/mock-workspace',
        create: createMock,
        diff: vi.fn().mockResolvedValue(''),
        applyToMain: vi.fn(),
        dispose: vi.fn().mockResolvedValue(undefined),
        isActive: true,
      });

      const result = await runAgentLoopInSandbox(
        {} as never,
        [],
        callbacks,
        new AbortController().signal,
        {},
        { forceShadow: true },
      );

      expect(shadowMockCtor).toHaveBeenCalledOnce();
      expect(createMock).toHaveBeenCalledOnce();
      expect(result.mode).toBe('shadow');
      // A file moved into the shadow's scratchpad would leave the diff and be deleted with the worktree.
      expect(loopSpy.mock.calls[0][4]).toMatchObject({
        skipScratchCleanup: true,
        cwdOverride: '/tmp/shadows/task-force123',
      });
    });

    it('suppressShadow still wins over forceShadow', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({ shadowWorkspaceMode: mode } as never);
      const loopSpy = vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);

      const result = await runAgentLoopInSandbox(
        {} as never,
        [],
        callbacks,
        new AbortController().signal,
        {},
        { forceShadow: true, suppressShadow: true },
      );

      expect(loopSpy).toHaveBeenCalledOnce();
      expect(shadowMockCtor).not.toHaveBeenCalled();
      expect(result.mode).toBe('direct');
    });
  });

  describe('mode = always', () => {
    function stubShadow(overrides: Partial<{ diff: string; applyThrows: boolean }>) {
      const createMock = vi.fn().mockResolvedValue(undefined);
      const diffMock = vi.fn().mockResolvedValue(overrides.diff ?? '');
      const applyMock = overrides.applyThrows
        ? vi.fn().mockRejectedValue(new Error('conflict'))
        : vi.fn().mockResolvedValue('applied');
      const disposeMock = vi.fn().mockResolvedValue(undefined);
      const fakeShadow = {
        id: 'task-abcd1234',
        path: '/tmp/shadows/task-abcd1234',
        mainRoot: '/mock-workspace',
        create: createMock,
        diff: diffMock,
        applyToMain: applyMock,
        dispose: disposeMock,
        isActive: true,
      };
      shadowMockCtor.mockReturnValue(fakeShadow);
      return { createMock, diffMock, applyMock, disposeMock, fakeShadow };
    }

    it('falls through to direct when no workspace folder is open', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({ shadowWorkspaceMode: 'always' } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('');
      const loopSpy = vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(loopSpy).toHaveBeenCalledOnce();
      expect(result.mode).toBe('direct');
      expect(textMessages.join('')).toContain('shadow mode skipped');
    });

    it('creates a shadow, passes cwdOverride to runAgentLoop, and returns empty-diff when nothing changed', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { fakeShadow, disposeMock } = stubShadow({ diff: '' });
      const loopSpy = vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
      // QuickPick should NOT fire when diff is empty.
      const quickPickSpy = vi.spyOn(window, 'showQuickPick');

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      // Shadow created, loop called with cwdOverride pointing at shadow.path.
      expect(loopSpy).toHaveBeenCalledOnce();
      const optionsArg = loopSpy.mock.calls[0][4];
      expect(optionsArg?.cwdOverride).toBe(fakeShadow.path);

      expect(result.mode).toBe('shadow');
      expect(result.applied).toBe(false);
      expect(result.reason).toBe('empty-diff');
      expect(result.shadowId).toBe(fakeShadow.id);
      expect(quickPickSpy).not.toHaveBeenCalled();
      expect(disposeMock).toHaveBeenCalledOnce();
    });

    it("returns the loop's final history so the caller can keep the run in its transcript", async () => {
      // The loop works on a copy of the messages it is given; a caller that
      // read its own array back lost every turn of a sandboxed run.
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      stubShadow({ diff: '' });
      const history = [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a' },
      ];
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue(history as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(result.mode).toBe('shadow');
      expect(result.messages).toBe(history);
    });

    it('prompts the user on non-empty diff and applies on accept', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { applyMock, disposeMock } = stubShadow({ diff: 'diff --git a/foo b/foo\n+new line\n' });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
      vi.spyOn(window, 'showQuickPick').mockResolvedValue({ value: 'accept' } as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(applyMock).toHaveBeenCalledOnce();
      expect(disposeMock).toHaveBeenCalledOnce();
      expect(result.applied).toBe(true);
      expect(result.mode).toBe('shadow');
    });

    it('does NOT apply on reject and returns the rejected diff', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { applyMock, disposeMock } = stubShadow({ diff: 'diff --git a/foo b/foo\n+nope\n' });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
      vi.spyOn(window, 'showQuickPick').mockResolvedValue({ value: 'reject' } as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(applyMock).not.toHaveBeenCalled();
      expect(disposeMock).toHaveBeenCalledOnce();
      expect(result.applied).toBe(false);
      expect(result.reason).toBe('rejected');
      expect(result.rejectedDiff).toContain('+nope');
    });

    // #540: Escape or a click away used to fall through to Reject, and autoCleanup removed the work.
    it('keeps the shadow when the review is dismissed, and says where it is', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { applyMock, disposeMock, fakeShadow } = stubShadow({ diff: 'diff --git a/foo b/foo\n+kept\n' });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
      vi.spyOn(window, 'showQuickPick').mockResolvedValue(undefined as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(applyMock).not.toHaveBeenCalled();
      expect(disposeMock).not.toHaveBeenCalled();
      expect(result.reason).toBe('dismissed');
      expect(textMessages.join('')).toContain(fakeShadow.path);
    });

    it('with reviewInPanel, puts each changed file in Pending Agent Changes instead of prompting', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-sandbox-review-'));
      const mainRoot = path.join(tmp, 'main');
      const shadowPath = path.join(tmp, 'shadow');
      fs.mkdirSync(mainRoot);
      fs.mkdirSync(shadowPath);
      fs.writeFileSync(path.join(mainRoot, 'a.py'), 'old\n');
      fs.writeFileSync(path.join(shadowPath, 'a.py'), 'new\n');
      fs.writeFileSync(path.join(shadowPath, 'test_a.py'), 'def test_a(): ...\n');
      try {
        vi.spyOn(shared, 'getRoot').mockReturnValue(mainRoot);
        const { applyMock, disposeMock, fakeShadow } = stubShadow({ diff: 'diff --git a/a.py b/a.py\n+new\n' });
        Object.assign(fakeShadow, {
          path: shadowPath,
          mainRoot,
          changedFiles: vi.fn().mockResolvedValue([
            { path: 'a.py', status: 'M' },
            { path: 'test_a.py', status: 'A' },
          ]),
        });
        vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
        const pick = vi.spyOn(window, 'showQuickPick');
        const pendingEdits = new PendingEditStore();

        const result = await runAgentLoopInSandbox(
          {} as never,
          [],
          callbacks,
          new AbortController().signal,
          { pendingEdits },
          { reviewInPanel: true },
        );

        expect(pick).not.toHaveBeenCalled();
        expect(applyMock).not.toHaveBeenCalled();
        expect(result.reason).toBe('pending-review');
        expect(pendingEdits.get(path.resolve(mainRoot, 'a.py'))).toMatchObject({
          originalContent: 'old\n',
          newContent: 'new\n',
        });
        expect(pendingEdits.get(path.resolve(mainRoot, 'test_a.py'))).toMatchObject({
          originalContent: null,
          newContent: 'def test_a(): ...\n',
        });
        // The store holds the content, so the worktree can go.
        expect(disposeMock).toHaveBeenCalledOnce();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('reports apply-failed when applyToMain throws (conflict) and preserves the diff', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      stubShadow({ diff: 'diff --git a/x b/x\n+x\n', applyThrows: true });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
      vi.spyOn(window, 'showQuickPick').mockResolvedValue({ value: 'accept' } as never);

      const result = await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(result.applied).toBe(false);
      expect(result.reason).toBe('apply-failed');
      expect(result.rejectedDiff).toContain('+x');
    });

    it('preserves the shadow when autoCleanup is false', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: false,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { disposeMock } = stubShadow({ diff: '' });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);

      await runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {});

      expect(disposeMock).not.toHaveBeenCalled();
      expect(textMessages.join('')).toContain('shadow preserved');
    });

    it('still runs cleanup when the agent loop throws', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { disposeMock } = stubShadow({ diff: '' });
      vi.spyOn(loopModule, 'runAgentLoop').mockRejectedValue(new Error('agent crashed'));

      await expect(runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {})).rejects.toThrow(
        'agent crashed',
      );

      expect(disposeMock).toHaveBeenCalledOnce();
    });

    it('keeps the shadow when the agent loop throws after making changes (#423)', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { disposeMock, fakeShadow } = stubShadow({ diff: 'diff --git a/x b/x\n+x\n' });
      vi.spyOn(loopModule, 'runAgentLoop').mockRejectedValue(new Error('agent crashed'));

      await expect(runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {})).rejects.toThrow(
        'agent crashed',
      );

      expect(disposeMock).not.toHaveBeenCalled();
      expect(textMessages.join('')).toContain(`changes are preserved in the shadow at ${fakeShadow.path}`);
    });

    // #566: fork, facet and Auto Mode runs pass silent callbacks, so only the
    // error can tell anyone where the kept worktree is.
    it('names the kept shadow in the error, for callers whose stream nobody reads', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const { fakeShadow } = stubShadow({ diff: ['diff --git a/x b/x', '+x', ''].join('\n') });
      vi.spyOn(loopModule, 'runAgentLoop').mockRejectedValue(new Error('agent crashed'));

      await expect(runAgentLoopInSandbox({} as never, [], callbacks, new AbortController().signal, {})).rejects.toThrow(
        `preserved in the shadow at ${fakeShadow.path}`,
      );
    });
  });

  describe('deferPrompt', () => {
    it('captures the diff as pendingDiff and skips the quickpick when set', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const createMock = vi.fn().mockResolvedValue(undefined);
      const diffMock = vi.fn().mockResolvedValue('diff --git a/x b/x\n+deferred\n');
      const applyMock = vi.fn().mockResolvedValue('applied');
      const disposeMock = vi.fn().mockResolvedValue(undefined);
      shadowMockCtor.mockReturnValue({
        id: 'task-deferred',
        path: '/tmp/shadows/task-deferred',
        create: createMock,
        diff: diffMock,
        applyToMain: applyMock,
        dispose: disposeMock,
        isActive: true,
      });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);
      const quickPickSpy = vi.spyOn(window, 'showQuickPick');

      const result = await runAgentLoopInSandbox(
        {} as never,
        [],
        callbacks,
        new AbortController().signal,
        {},
        { deferPrompt: true },
      );

      expect(quickPickSpy).not.toHaveBeenCalled();
      expect(applyMock).not.toHaveBeenCalled();
      expect(disposeMock).toHaveBeenCalledOnce();
      expect(result.applied).toBe(false);
      expect(result.reason).toBe('deferred');
      expect(result.pendingDiff).toContain('+deferred');
      expect(result.shadowId).toBe('task-deferred');
    });

    it('still returns empty-diff without a pendingDiff when the facet made no writes', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'always',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const createMock = vi.fn().mockResolvedValue(undefined);
      const diffMock = vi.fn().mockResolvedValue('');
      const disposeMock = vi.fn().mockResolvedValue(undefined);
      shadowMockCtor.mockReturnValue({
        id: 'task-empty',
        path: '/tmp/shadows/task-empty',
        create: createMock,
        diff: diffMock,
        dispose: disposeMock,
        isActive: true,
      });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);

      const result = await runAgentLoopInSandbox(
        {} as never,
        [],
        callbacks,
        new AbortController().signal,
        {},
        { deferPrompt: true },
      );

      expect(result.reason).toBe('empty-diff');
      expect(result.pendingDiff).toBeUndefined();
    });
  });

  describe('forceShadow in opt-in mode', () => {
    it('wraps when sandboxOptions.forceShadow is true', async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({
        shadowWorkspaceMode: 'opt-in',
        shadowWorkspaceAutoCleanup: true,
      } as never);
      vi.spyOn(shared, 'getRoot').mockReturnValue('/mock-workspace');
      const createMock = vi.fn().mockResolvedValue(undefined);
      const diffMock = vi.fn().mockResolvedValue('');
      const disposeMock = vi.fn().mockResolvedValue(undefined);
      shadowMockCtor.mockReturnValue({
        id: 'task-forced',
        path: '/tmp/shadows/task-forced',
        create: createMock,
        diff: diffMock,
        dispose: disposeMock,
        isActive: true,
      });
      vi.spyOn(loopModule, 'runAgentLoop').mockResolvedValue([] as never);

      const result = await runAgentLoopInSandbox(
        {} as never,
        [],
        callbacks,
        new AbortController().signal,
        {},
        { forceShadow: true },
      );

      expect(createMock).toHaveBeenCalledOnce();
      expect(result.mode).toBe('shadow');
    });
  });
});
