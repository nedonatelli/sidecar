import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  runAutoMode,
  AutoModeStatusBar,
  shouldOfferAutoModePr,
  type AutoModeOptions,
  type AutoModeCallbacks,
} from './dispatcher.js';
import { workspace } from 'vscode';
import type { SideCarClient } from '../../ollama/client.js';
import type { AgentCallbacks } from '../loop.js';

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

// `readFile` is stubbed so a test can supply backlog content inline, but the
// WRITE goes to a real temp file: the dispatcher now persists atomically
// (temp + rename), and a mock that only knows `writeFile` both breaks and —
// worse — would keep asserting a call shape while proving nothing about the
// bytes that reach the user's backlog.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, readFile: vi.fn() };
});

vi.mock('../shadow/sandbox.js', () => ({
  runAgentLoopInSandbox: vi.fn().mockResolvedValue({ mode: 'direct', applied: true }),
}));

import * as fsMod from 'fs/promises';
import * as sandboxMod from '../shadow/sandbox.js';
import * as realFs from 'fs';
import * as nodeOs from 'os';
import * as nodePath from 'path';

const readFile = vi.mocked(fsMod.readFile);
const runAgentLoopInSandbox = vi.mocked(sandboxMod.runAgentLoopInSandbox);

function makeClient(): SideCarClient & { setTurnOverride: ReturnType<typeof vi.fn> } {
  return { setTurnOverride: vi.fn() } as unknown as SideCarClient & {
    setTurnOverride: ReturnType<typeof vi.fn>;
  };
}

function makeCallbacks(): AutoModeCallbacks {
  return {
    onTaskStart: vi.fn(),
    onTaskDone: vi.fn(),
    onTaskError: vi.fn(),
    onSessionEnd: vi.fn(),
  };
}

function makeAgentCallbacks(): AgentCallbacks {
  return {
    onText: vi.fn(),
    onToolCall: vi.fn(),
    onToolResult: vi.fn(),
    onDone: vi.fn(),
  };
}

// A real path, because the write is now real. Set per-test in beforeEach.
let backlogPath = '';
const BASE_OPTS: AutoModeOptions = {
  get backlogPath() {
    return backlogPath;
  },
  maxTasksPerSession: 10,
  maxRuntimeMs: 60_000,
  haltOnFailure: false,
  interTaskCooldownMs: 0,
};

const BACKLOG_ONE = '- [ ] Write unit tests\n';
const BACKLOG_TWO = '- [ ] Write unit tests\n- [ ] Fix lint errors\n';
const BACKLOG_DONE = '- [x] Already done\n';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let tmpDir = '';
beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = realFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'sidecar-automode-'));
  backlogPath = nodePath.join(tmpDir, 'backlog.md');
});
afterEach(() => {
  realFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('shouldOfferAutoModePr', () => {
  const done = (tasksSucceeded: number) => ({
    tasksAttempted: 2,
    tasksSucceeded,
    tasksFailed: 2 - tasksSucceeded,
    stoppedReason: 'completed' as const,
  });
  it('offers a PR only when the session completed, the setting is on, and a task succeeded', () => {
    expect(shouldOfferAutoModePr(done(1), true)).toBe(true);
    // A missing backlog or an all-failed run still ends 'completed'; nothing to propose.
    expect(shouldOfferAutoModePr(done(0), true)).toBe(false);
    expect(shouldOfferAutoModePr(done(1), false)).toBe(false);
    expect(shouldOfferAutoModePr({ ...done(1), stoppedReason: 'cancelled' }, true)).toBe(false);
  });
});

describe('runAutoMode — happy path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: file reads return a one-item backlog, then the updated (done) version
    readFile
      .mockResolvedValueOnce(BACKLOG_ONE as never) // first read for item
      .mockResolvedValueOnce(BACKLOG_ONE as never); // re-read before markItemDone
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('runs one task, marks it done, and reports completed', async () => {
    // After marking done the second read in the loop returns empty backlog
    readFile
      .mockReset()
      .mockResolvedValueOnce(BACKLOG_ONE as never) // initial read
      .mockResolvedValueOnce(BACKLOG_ONE as never) // re-read for markItemDone
      .mockResolvedValueOnce('- [x] Write unit tests\n' as never); // third read → all done

    const cbs = makeCallbacks();
    const result = await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), cbs);

    expect(runAgentLoopInSandbox).toHaveBeenCalledOnce();
    // Assert the bytes the user's backlog actually received, not that a
    // function was called with them.
    expect(realFs.readFileSync(backlogPath, 'utf8')).toBe('- [x] Write unit tests\n');
    expect(realFs.readdirSync(tmpDir)).toEqual(['backlog.md']); // no .tmp left behind
    expect(cbs.onTaskStart).toHaveBeenCalledOnce();
    expect(cbs.onTaskDone).toHaveBeenCalledOnce();
    expect(result.tasksSucceeded).toBe(1);
    expect(result.stoppedReason).toBe('completed');
  });

  it('fires onSessionEnd with the final result', async () => {
    readFile
      .mockReset()
      .mockResolvedValueOnce(BACKLOG_ONE as never)
      .mockResolvedValueOnce(BACKLOG_ONE as never)
      .mockResolvedValueOnce(BACKLOG_DONE as never);

    const cbs = makeCallbacks();
    await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), cbs);
    expect(cbs.onSessionEnd).toHaveBeenCalledOnce();
    const [result] = vi.mocked(cbs.onSessionEnd).mock.calls[0];
    expect(result.stoppedReason).toBe('completed');
  });
});

describe('runAutoMode — empty / all-done backlog', () => {
  it('stops immediately with completed when backlog file is missing', async () => {
    readFile.mockReset().mockRejectedValueOnce(new Error('ENOENT') as never);

    const cbs = makeCallbacks();
    const result = await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), cbs);

    expect(runAgentLoopInSandbox).not.toHaveBeenCalled();
    expect(result.stoppedReason).toBe('completed');
    expect(result.tasksAttempted).toBe(0);
  });

  it('stops immediately when all items are already done', async () => {
    readFile.mockReset().mockResolvedValue(BACKLOG_DONE as never);

    const cbs = makeCallbacks();
    const result = await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), cbs);

    expect(runAgentLoopInSandbox).not.toHaveBeenCalled();
    expect(result.stoppedReason).toBe('completed');
  });
});

describe('runAutoMode — task cap', () => {
  it('stops after maxTasksPerSession tasks', async () => {
    // Always return a two-item pending backlog so the loop would run forever
    readFile.mockReset().mockResolvedValue(BACKLOG_TWO as never);

    const cbs = makeCallbacks();
    const opts: AutoModeOptions = { ...BASE_OPTS, maxTasksPerSession: 1 };
    const result = await runAutoMode(makeClient(), opts, makeAgentCallbacks(), cbs);

    expect(runAgentLoopInSandbox).toHaveBeenCalledOnce();
    expect(result.stoppedReason).toBe('task-cap');
  });
});

describe('runAutoMode — cancellation', () => {
  it('stops immediately when signal is already aborted', async () => {
    readFile.mockReset().mockResolvedValue(BACKLOG_ONE as never);

    const controller = new AbortController();
    controller.abort();

    const cbs = makeCallbacks();
    const result = await runAutoMode(
      makeClient(),
      { ...BASE_OPTS, abortSignal: controller.signal },
      makeAgentCallbacks(),
      cbs,
    );

    expect(runAgentLoopInSandbox).not.toHaveBeenCalled();
    expect(result.stoppedReason).toBe('cancelled');
  });
});

describe('runAutoMode — error handling', () => {
  it('calls onTaskError and continues when haltOnFailure is false', async () => {
    // Iteration 1: read backlog, task fails; iteration 2: re-read, same task, succeeds.
    // maxTasksPerSession:2 stops the loop after the retry so we don't bleed into a third run.
    readFile
      .mockReset()
      .mockResolvedValueOnce(BACKLOG_TWO as never) // iteration 1: pick item
      .mockResolvedValueOnce(BACKLOG_TWO as never) // iteration 2: pick item (retry)
      .mockResolvedValueOnce(BACKLOG_TWO as never); // iteration 2: re-read for markItemDone

    runAgentLoopInSandbox
      .mockReset()
      .mockRejectedValueOnce(new Error('Agent failed') as never)
      .mockResolvedValueOnce({ mode: 'direct', applied: true } as never);

    const cbs = makeCallbacks();
    const result = await runAutoMode(
      makeClient(),
      { ...BASE_OPTS, haltOnFailure: false, maxTasksPerSession: 2 },
      makeAgentCallbacks(),
      cbs,
    );

    expect(cbs.onTaskError).toHaveBeenCalledOnce();
    expect(result.tasksFailed).toBe(1);
    expect(result.tasksSucceeded).toBe(1);
  });

  it('halts after first failure when haltOnFailure is true', async () => {
    readFile.mockReset().mockResolvedValue(BACKLOG_TWO as never);

    runAgentLoopInSandbox.mockReset().mockRejectedValue(new Error('boom') as never);

    const cbs = makeCallbacks();
    const result = await runAutoMode(makeClient(), { ...BASE_OPTS, haltOnFailure: true }, makeAgentCallbacks(), cbs);

    expect(runAgentLoopInSandbox).toHaveBeenCalledOnce();
    expect(result.stoppedReason).toBe('halted-on-failure');
    expect(result.tasksFailed).toBe(1);
    expect(result.tasksSucceeded).toBe(0);
  });
});

describe('runAutoMode — per-item sentinels', () => {
  it('calls setTurnOverride with model before task and restores null after', async () => {
    const backlogWithModel = '- [ ] Refactor auth @model:claude-opus-4-7\n';
    readFile
      .mockReset()
      .mockResolvedValueOnce(backlogWithModel as never) // pick item
      .mockResolvedValueOnce(backlogWithModel as never) // re-read for markItemDone
      .mockResolvedValueOnce('- [x] Refactor auth @model:claude-opus-4-7\n' as never); // all done

    const client = makeClient();
    await runAutoMode(client, BASE_OPTS, makeAgentCallbacks(), makeCallbacks());

    expect(client.setTurnOverride).toHaveBeenCalledWith('claude-opus-4-7');
    expect(client.setTurnOverride).toHaveBeenLastCalledWith(null);
  });

  it('passes forceShadow:true when @shadowMode:always', async () => {
    const backlog = '- [ ] Task @shadowMode:always\n';
    readFile
      .mockReset()
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce('- [x] Task @shadowMode:always\n' as never);
    runAgentLoopInSandbox.mockReset().mockResolvedValue({ mode: 'direct', applied: true } as never);

    await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), makeCallbacks());

    expect(runAgentLoopInSandbox).toHaveBeenCalledOnce();
    const [, , , , , sandboxOpts] = vi.mocked(runAgentLoopInSandbox).mock.calls[0];
    expect(sandboxOpts).toMatchObject({ forceShadow: true, suppressShadow: false });
  });

  it('passes suppressShadow:true when @shadowMode:off', async () => {
    const backlog = '- [ ] Task @shadowMode:off\n';
    readFile
      .mockReset()
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce('- [x] Task @shadowMode:off\n' as never);
    runAgentLoopInSandbox.mockReset().mockResolvedValue({ mode: 'direct', applied: true } as never);

    await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), makeCallbacks());

    const [, , , , , sandboxOpts] = vi.mocked(runAgentLoopInSandbox).mock.calls[0];
    expect(sandboxOpts).toMatchObject({ forceShadow: false, suppressShadow: true });
  });

  it('strips sentinels from the task prompt', async () => {
    const backlog = '- [ ] Write tests @model:qwen3:14b\n';
    readFile
      .mockReset()
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce('- [x] Write tests @model:qwen3:14b\n' as never);

    await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), makeCallbacks());

    const [, messages] = vi.mocked(runAgentLoopInSandbox).mock.calls[0];
    expect(messages[0].content).toContain('Write tests');
    expect(messages[0].content).not.toContain('@model:');
  });
});

describe('runAutoMode — runtime cap', () => {
  it('stops with runtime-cap when maxRuntimeMs is already exceeded', async () => {
    // Freeze time so Date.now() returns a fixed value
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 999_999);

    const backlog = '- [ ] Some task\n';
    readFile.mockResolvedValue(backlog as never);

    const callbacks = makeCallbacks();
    const result = await runAutoMode(makeClient(), { ...BASE_OPTS, maxRuntimeMs: 0 }, makeAgentCallbacks(), callbacks);

    expect(result.stoppedReason).toBe('runtime-cap');
    vi.restoreAllMocks();
  });
});

describe('runAutoMode — interTaskCooldown', () => {
  it('still completes when interTaskCooldownMs > 0 with a fast timeout', async () => {
    const backlog = '- [ ] Task one\n';
    readFile
      .mockReset()
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce(backlog as never)
      .mockResolvedValueOnce('- [x] Task one\n' as never);

    const result = await runAutoMode(
      makeClient(),
      { ...BASE_OPTS, interTaskCooldownMs: 1 },
      makeAgentCallbacks(),
      makeCallbacks(),
    );

    expect(result.tasksSucceeded).toBe(1);
  });
});

describe('AutoModeStatusBar', () => {
  it('creates without throwing', () => {
    expect(() => new AutoModeStatusBar()).not.toThrow();
  });

  it('show, hide, dispose do not throw', () => {
    const bar = new AutoModeStatusBar();
    expect(() => bar.show(1, 5)).not.toThrow();
    expect(() => bar.hide()).not.toThrow();
    expect(() => bar.dispose()).not.toThrow();
  });
});

// #115: an item is "done" only when its run finished and its changes landed,
// and a failing item is not retried until the session caps run out.
describe('runAutoMode — done means done (#115)', () => {
  it('a sandbox whose changes were rejected does not mark the item done', async () => {
    readFile.mockReset().mockResolvedValue(BACKLOG_ONE as never);
    runAgentLoopInSandbox.mockResolvedValue({ mode: 'shadow', applied: false, reason: 'rejected' } as never);
    const cbs = makeCallbacks();
    const result = await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), cbs);
    expect(cbs.onTaskDone).not.toHaveBeenCalled();
    expect(cbs.onTaskError).toHaveBeenCalled();
    expect(realFs.existsSync(backlogPath)).toBe(false); // never rewritten as done
    expect(result.tasksSucceeded).toBe(0);
    runAgentLoopInSandbox.mockResolvedValue({ mode: 'direct', applied: true } as never);
  });

  it('an item that keeps failing is tried twice, not until the task cap', async () => {
    readFile.mockReset().mockResolvedValue(BACKLOG_ONE as never);
    runAgentLoopInSandbox.mockRejectedValue(new Error('boom'));
    const result = await runAutoMode(makeClient(), BASE_OPTS, makeAgentCallbacks(), makeCallbacks());
    expect(runAgentLoopInSandbox).toHaveBeenCalledTimes(2);
    expect(result.tasksFailed).toBe(2);
    expect(result.stoppedReason).toBe('completed');
    runAgentLoopInSandbox.mockReset().mockResolvedValue({ mode: 'direct', applied: true } as never);
  });

  it('a run stopped mid-task is not marked done', async () => {
    readFile.mockReset().mockResolvedValue(BACKLOG_ONE as never);
    const ctrl = new AbortController();
    runAgentLoopInSandbox.mockImplementationOnce(async () => {
      ctrl.abort();
      return { mode: 'direct', applied: true } as never;
    });
    const cbs = makeCallbacks();
    const result = await runAutoMode(
      makeClient(),
      { ...BASE_OPTS, abortSignal: ctrl.signal },
      makeAgentCallbacks(),
      cbs,
    );
    expect(result.stoppedReason).toBe('cancelled');
    expect(cbs.onTaskDone).not.toHaveBeenCalled();
    expect(realFs.existsSync(backlogPath)).toBe(false);
  });
});

describe('runAutoMode — a diff that does not apply (#566)', () => {
  const run = async (reason: 'apply-failed' | 'rejected') => {
    readFile.mockReset().mockResolvedValue(BACKLOG_ONE as never);
    runAgentLoopInSandbox.mockResolvedValue({
      mode: 'shadow',
      applied: false,
      reason,
      rejectedDiff: 'THE DIFF',
    } as never);
    const folders = workspace.workspaceFolders;
    (workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: tmpDir } }];
    const cbs = makeCallbacks();
    try {
      await runAutoMode(makeClient(), { ...BASE_OPTS, backlogPath, haltOnFailure: true }, makeAgentCallbacks(), cbs);
    } finally {
      (workspace as { workspaceFolders: unknown }).workspaceFolders = folders;
      runAgentLoopInSandbox.mockReset().mockResolvedValue({ mode: 'direct', applied: true } as never);
    }
    const dir = nodePath.join(tmpDir, '.sidecar', 'scheduled-patches');
    const patches = realFs.existsSync(dir) ? realFs.readdirSync(dir).map((f) => nodePath.join(dir, f)) : [];
    return { patches, message: String(vi.mocked(cbs.onTaskError).mock.calls[0][1]) };
  };

  it('saves the patch and says where', async () => {
    const { patches, message } = await run('apply-failed');
    expect(patches).toHaveLength(1);
    expect(realFs.readFileSync(patches[0], 'utf-8')).toBe('THE DIFF');
    expect(message).toContain(patches[0]);
  });

  it('does not keep a diff the user rejected', async () => {
    expect((await run('rejected')).patches).toEqual([]);
  });
});
