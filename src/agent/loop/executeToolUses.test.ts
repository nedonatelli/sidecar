import { describe, it, expect, vi, beforeEach } from 'vitest';
import { stubLoopState } from './testHelpers.js';
import type { LoopState } from './state.js';
import type { ToolDefinition } from '../tools/shared.js';

// ---------------------------------------------------------------------------
// Tests for executeToolUses.ts (loop helper hardening).
//
// `executeToolUses` dispatches each tool_use to one of three paths
// based on tool name:
//   - 'spawn_agent'    → spawnSubAgent (recursive, charges parent budget)
//   - 'delegate_task'  → runLocalWorker (free local model, doesn't charge)
//   - anything else    → executeTool (normal dispatch)
//
// Plus pre-dispatch budget check (checkToolBudget) and post-execution
// memory/recorder/onToolResult callbacks. Tests mock each downstream
// collaborator and drive through the routing + result-shape behavior.
// Rejected promises must become synthetic error results so the
// toolResults array stays aligned with pendingToolUses.
// ---------------------------------------------------------------------------

vi.mock('../executor.js', () => ({
  executeTool: vi.fn(),
  resolveToolPermission: vi.fn(async () => ({ explicitPermission: undefined, denied: null })),
}));
vi.mock('../subagent.js', () => ({
  spawnSubAgent: vi.fn(),
}));
vi.mock('../localWorker.js', () => ({
  runLocalWorker: vi.fn(),
}));
vi.mock('./toolBudget.js', async (importOriginal) => ({
  // The real budgetKey: which budget a call spends is what #311 tests here.
  budgetKey: (await importOriginal<typeof import('./toolBudget.js')>()).budgetKey,
  checkToolBudget: vi.fn(() => null),
  recordToolUse: vi.fn(),
}));

import { executeToolUses } from './executeToolUses.js';
import { executeTool, resolveToolPermission } from '../executor.js';
import { spawnSubAgent } from '../subagent.js';
import { runLocalWorker } from '../localWorker.js';
import { checkToolBudget, recordToolUse } from './toolBudget.js';
import type { SideCarClient } from '../../ollama/client.js';
import type { AgentCallbacks, AgentOptions } from '../loop.js';
import type { ToolUseContentBlock } from '../../ollama/types.js';

function stubCallbacks() {
  // Avoid a typed return annotation — vi.fn() is too wide to unify
  // with AgentCallbacks' strict method signatures, and the tests only
  // need the observable vi.fn surface (.mock.calls, .toHaveBeenCalledWith).
  const cb = {
    onText: vi.fn(),
    onToolCall: vi.fn(),
    onToolResult: vi.fn(),
    onDone: vi.fn(),
    onMemory: vi.fn(),
    onToolChainRecord: vi.fn(),
  };
  return cb as typeof cb & AgentCallbacks;
}

// Every dispatch test runs against a CATALOG. The loop gates execution on the
// tools offered this iteration (a tool the model was never shown does not run),
// so a state with `tools: []` would block everything below.
const CATALOG_NAMES = ['read_file', 'edit_file', 'update_plan', 'spawn_agent', 'delegate_task', 'a', 'b'];
const catalog = (names: string[]): ToolDefinition[] =>
  names.map((name) => ({ name, description: name, input_schema: { type: 'object', properties: {} } }));
function catalogState(overrides: Partial<LoopState> = {}): LoopState {
  return stubLoopState({ tools: catalog(CATALOG_NAMES), ...overrides });
}

function use(name: string, input: Record<string, unknown> = {}): ToolUseContentBlock {
  return { type: 'tool_use', id: `tu-${name}`, name, input };
}

beforeEach(() => {
  vi.mocked(executeTool).mockReset();
  vi.mocked(spawnSubAgent).mockReset();
  vi.mocked(runLocalWorker).mockReset();
  vi.mocked(checkToolBudget).mockReset().mockReturnValue(null);
});

describe('executeToolUses — dispatch routing', () => {
  it('routes non-special tool names to executeTool', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'tu-read_file',
      content: 'file content',
      is_error: false,
    });
    const state = catalogState();
    const cb = stubCallbacks();
    const results = await executeToolUses(
      state,
      [use('read_file', { path: 'a.ts' })],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(executeTool).toHaveBeenCalledOnce();
    expect(spawnSubAgent).not.toHaveBeenCalled();
    expect(runLocalWorker).not.toHaveBeenCalled();
    expect(results[0].content).toBe('file content');
  });

  it('routes spawn_agent to spawnSubAgent and credits charsConsumed to state.totalChars', async () => {
    vi.mocked(spawnSubAgent).mockResolvedValueOnce({
      id: 'sub-1',
      task: 'research FFT',
      output: 'sub-agent result',
      success: true,
      charsConsumed: 5000,
    });
    const state = catalogState({ totalChars: 1000 });
    const cb = stubCallbacks();
    const results = await executeToolUses(
      state,
      [use('spawn_agent', { task: 'research FFT' })],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(spawnSubAgent).toHaveBeenCalledOnce();
    expect(state.totalChars).toBe(6000); // 1000 + 5000
    expect(results[0].content).toBe('sub-agent result');
    expect(results[0].is_error).toBe(false);
  });

  // A sub-agent must work under the SAME rules as its parent: in the shadow
  // workspace, through review mode's pending edits, under the mode's deny list
  // and tool restrictions, and asking the user through the same confirmFn.
  it('passes the parent policy to the sub-agent, but not its per-run state', async () => {
    vi.mocked(spawnSubAgent).mockResolvedValueOnce({
      id: 's',
      task: 't',
      output: 'ok',
      success: true,
      charsConsumed: 0,
    });
    const parent = {
      cwdOverride: '/shadow/abc',
      skipScratchCleanup: true,
      scratchCleanupOnAbort: true,
      pendingEdits: { marker: 'review-queue' },
      modeToolPermissions: { run_command: 'deny' },
      toolOverride: catalog(['read_file']),
      confirmFn: vi.fn(),
      clarifyFn: vi.fn(),
      toolRuntime: { marker: 'runtime' },
      steerQueue: { marker: 'parent-steer' },
      systemPromptOverride: 'parent prompt',
      initialPlan: 'parent plan',
    } as unknown as AgentOptions;
    await executeToolUses(
      catalogState(),
      [use('spawn_agent', { task: 'sub' })],
      {} as SideCarClient,
      parent,
      stubCallbacks(),
      new AbortController().signal,
    );
    const passed = vi.mocked(spawnSubAgent).mock.calls[0][5] as AgentOptions;
    for (const key of [
      'cwdOverride',
      // #561: a shadow sub-agent must not move its scratch out of the shadow,
      // and a harness-timed sub-agent must clean up like its parent.
      'skipScratchCleanup',
      'scratchCleanupOnAbort',
      'pendingEdits',
      'modeToolPermissions',
      'toolOverride',
      'confirmFn',
      'clarifyFn',
      'toolRuntime',
    ] as const) {
      expect(passed[key], key).toBe((parent as Record<string, unknown>)[key]);
    }
    expect(passed.steerQueue).toBeUndefined();
    expect(passed.systemPromptOverride).toBeUndefined();
    expect(passed.initialPlan).toBeUndefined();
  });

  it('returns an error tool_result when spawn_agent succeeds:false', async () => {
    vi.mocked(spawnSubAgent).mockResolvedValueOnce({
      id: 'sub-2',
      task: 'x',
      output: 'hit an error',
      success: false,
      charsConsumed: 100,
    });
    const results = await executeToolUses(
      catalogState(),
      [use('spawn_agent', { task: 'x' })],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    expect(results[0].is_error).toBe(true);
  });

  it('routes delegate_task to runLocalWorker and does NOT charge state.totalChars', async () => {
    vi.mocked(runLocalWorker).mockResolvedValueOnce({
      output: 'worker did the thing',
      success: true,
      charsConsumed: 800,
      model: 'ollama/qwen2.5:7b',
    });
    const state = catalogState({ totalChars: 1000 });
    const cb = stubCallbacks();
    await executeToolUses(
      state,
      [use('delegate_task', { task: 'read big file' })],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(runLocalWorker).toHaveBeenCalledOnce();
    expect(state.totalChars).toBe(1000); // UNCHARGED
  });

  // Both are dispatched here, not through executeTool, and used to skip every
  // permission rule: a user's or policy 'deny', an 'ask', manual mode.
  it.each(['delegate_task', 'spawn_agent'])('a denied %s is refused, not dispatched', async (name) => {
    vi.mocked(resolveToolPermission).mockResolvedValueOnce({
      explicitPermission: 'deny',
      denied: { type: 'tool_result', tool_use_id: 'x', content: `Tool "${name}" is denied by policy.`, is_error: true },
    });
    const results = await executeToolUses(
      catalogState(),
      [use(name, { task: 'read big file' })],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    expect(runLocalWorker).not.toHaveBeenCalled();
    expect(spawnSubAgent).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
  });

  it('manual mode asks before delegating, and a Deny stops it', async () => {
    const confirmFn = vi.fn().mockResolvedValue('Deny');
    const results = await executeToolUses(
      catalogState({ approvalMode: 'manual' }),
      [use('delegate_task', { task: 'read big file' })],
      {} as SideCarClient,
      { confirmFn } as unknown as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    expect(confirmFn).toHaveBeenCalledOnce();
    expect(String(confirmFn.mock.calls[0][0])).toContain('read big file');
    expect(runLocalWorker).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
  });

  it("passes the parent's mode rules, confirm and workspace to the worker", async () => {
    vi.mocked(runLocalWorker).mockResolvedValueOnce({ output: 'ok', success: true, charsConsumed: 0, model: 'm' });
    const confirmFn = vi.fn();
    await executeToolUses(
      catalogState(),
      [use('delegate_task', { task: 't' })],
      {} as SideCarClient,
      { confirmFn, modeToolPermissions: { grep: 'deny' }, cwdOverride: '/shadow' } as unknown as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    expect(vi.mocked(runLocalWorker).mock.calls[0][4]).toMatchObject({
      confirmFn,
      modeToolPermissions: { grep: 'deny' },
      cwdOverride: '/shadow',
    });
  });
});

describe('executeToolUses — budget check short-circuit', () => {
  it('skips execution entirely and returns an error result when checkToolBudget returns a message', async () => {
    vi.mocked(checkToolBudget).mockReturnValueOnce('read_file exceeded per-turn limit (3/3)');
    const cb = stubCallbacks();
    const results = await executeToolUses(
      catalogState(),
      [use('read_file')],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(executeTool).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
    expect(results[0].content).toContain('exceeded');
    expect(cb.onToolResult).toHaveBeenCalledWith(
      'read_file',
      expect.stringContaining('exceeded'),
      true,
      'tu-read_file',
    );
  });

  it('tells the budget check whether anyone can answer ask_user', async () => {
    const run = (options: AgentOptions) =>
      executeToolUses(
        catalogState(),
        [use('read_file')],
        {} as SideCarClient,
        options,
        stubCallbacks(),
        new AbortController().signal,
      );
    vi.mocked(executeTool).mockResolvedValue({ type: 'tool_result', tool_use_id: 'tu-read_file', content: 'ok' });
    await run({} as AgentOptions);
    expect(checkToolBudget).toHaveBeenLastCalledWith(
      expect.anything(),
      'read_file',
      expect.objectContaining({ canAskUser: false }),
    );
    await run({ clarifyFn: async () => 'yes' } as AgentOptions);
    expect(checkToolBudget).toHaveBeenLastCalledWith(
      expect.anything(),
      'read_file',
      expect.objectContaining({ canAskUser: true }),
    );
  });

  // #268: a repeat refusal names only tools the model is offered, and points a
  // test command at run_tests, so the check gets the catalog and the input.
  it('tells the budget check what is offered and what the call asked for', async () => {
    vi.mocked(executeTool).mockResolvedValue({ type: 'tool_result', tool_use_id: 'tu-read_file', content: 'ok' });
    await executeToolUses(
      catalogState(),
      [use('read_file', { path: 'a.py' })],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    const opts = vi.mocked(checkToolBudget).mock.lastCall![2]!;
    expect(opts.input).toEqual({ path: 'a.py' });
    expect(opts.isOffered!('edit_file')).toBe(true);
    expect(opts.isOffered!('run_tests')).toBe(false);
  });

  // #268: a failed edit_file call must not spend edit_file's budget, so the
  // executor tells recordToolUse whether the call failed.
  it('tells recordToolUse whether the call failed', async () => {
    const run = () =>
      executeToolUses(
        catalogState(),
        [use('edit_file')],
        {} as SideCarClient,
        {} as AgentOptions,
        stubCallbacks(),
        new AbortController().signal,
      );
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'tu-edit_file',
      content: "Error: 'search' and 'replace' are identical",
      is_error: true,
    });
    await run();
    expect(recordToolUse).toHaveBeenLastCalledWith(expect.anything(), 'edit_file', { failed: true });
    vi.mocked(executeTool).mockResolvedValueOnce({ type: 'tool_result', tool_use_id: 'tu-edit_file', content: 'ok' });
    await run();
    expect(recordToolUse).toHaveBeenLastCalledWith(expect.anything(), 'edit_file', { failed: false });
  });

  // #311: a run_command that only searches spends grep's budget, so test runs
  // keep run_command's; its refusal says which budget it hit.
  it("checks and spends a shell search against grep's budget, and a test run against run_command's", async () => {
    const run = (command: string) =>
      executeToolUses(
        stubLoopState({ tools: catalog([...CATALOG_NAMES, 'run_command', 'grep']) }),
        [use('run_command', { command })],
        {} as SideCarClient,
        {} as AgentOptions,
        stubCallbacks(),
        new AbortController().signal,
      );
    vi.mocked(executeTool).mockResolvedValue({ type: 'tool_result', tool_use_id: 'tu-run_command', content: 'ok' });
    await run('grep -rn "def refine" sympy/assumptions');
    expect(vi.mocked(checkToolBudget).mock.lastCall![1]).toBe('grep');
    expect(recordToolUse).toHaveBeenLastCalledWith(expect.anything(), 'grep', { failed: false });
    await run('bin/test -C --verbose sympy/assumptions/tests/test_refine.py');
    expect(vi.mocked(checkToolBudget).mock.lastCall![1]).toBe('run_command');
    expect(recordToolUse).toHaveBeenLastCalledWith(expect.anything(), 'run_command', { failed: false });

    vi.mocked(checkToolBudget).mockReturnValueOnce('Tool "grep" has been called 15 times this session (budget: 15).');
    const [refused] = await run('find . -name shell.py');
    expect(refused.is_error).toBe(true);
    expect(refused.content).toMatch(
      /^This run_command call only searches, so it counts against grep's budget\. Tool "grep"/,
    );
  });
});

describe('executeToolUses — parallel execution + error promotion', () => {
  it('runs every tool_use in parallel (Promise.allSettled)', async () => {
    let resolveFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => (resolveFirst = resolve));
    vi.mocked(executeTool)
      .mockImplementationOnce(async () => {
        resolveFirst!();
        // Hold first until second has clearly started.
        await new Promise((r) => setTimeout(r, 10));
        return { type: 'tool_result', tool_use_id: 'tu-a', content: 'a', is_error: false };
      })
      .mockImplementationOnce(async () => {
        await firstStarted; // verifies parallel — second starts while first is mid-flight
        return { type: 'tool_result', tool_use_id: 'tu-b', content: 'b', is_error: false };
      });

    const results = await executeToolUses(
      catalogState(),
      [use('a'), use('b')],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    expect(results).toHaveLength(2);
    expect(results[0].content).toBe('a');
    expect(results[1].content).toBe('b');
  });

  it('promotes a rejected promise into a synthetic error tool_result (array alignment preserved)', async () => {
    vi.mocked(executeTool)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce({ type: 'tool_result', tool_use_id: 'tu-b', content: 'b', is_error: false });

    const state = catalogState();
    const cb = stubCallbacks();
    const results = await executeToolUses(
      state,
      [use('a'), use('b')],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(results).toHaveLength(2);
    expect(results[0].is_error).toBe(true);
    expect(results[0].content).toContain('disk full');
    expect(results[0].tool_use_id).toBe('tu-a');
    expect(results[1].content).toBe('b');
    // onToolResult fired for the synthetic error
    expect(cb.onToolResult).toHaveBeenCalledWith('a', expect.stringContaining('disk full'), true, 'tu-a');
  });

  it('aborts batchSignal when one tool throws — sibling executorContext.signal is aborted', async () => {
    // Tool A rejects immediately, which fires batchAbort.abort() inside executeToolUses.
    // Tool B captures the signal reference from its executorContext; since batchSignal is
    // shared by reference, it must read as aborted by the time tool B inspects it.
    let capturedSignal: AbortSignal | undefined;

    vi.mocked(executeTool)
      .mockImplementationOnce(() => Promise.reject(new Error('tool A failed')))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .mockImplementationOnce((_toolUse: unknown, opts: any) => {
        capturedSignal = opts.executorContext.signal as AbortSignal;
        // Resolve after a tick so batchAbort.abort() has fired first.
        return new Promise((resolve) =>
          setTimeout(() => resolve({ type: 'tool_result', tool_use_id: 'tu-b', content: 'ok', is_error: false }), 10),
        );
      });

    await executeToolUses(
      catalogState(),
      [use('a'), use('b')],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(true);
  });
});

// #107: write_file applies its snippet guard only to writes the loop
// synthesized, so the executor context must say which those are.
describe('executeToolUses — fence-write flag', () => {
  it('marks only fence-write tool uses as synthesized', async () => {
    const flags: unknown[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(executeTool).mockImplementation(async (toolUse: any, opts: any) => {
      flags.push(opts.executorContext.synthesizedFromFence);
      return { type: 'tool_result', tool_use_id: toolUse.id, content: 'ok', is_error: false };
    });
    const input = { path: 'a.py', content: 'x = 1\n' };
    await executeToolUses(
      catalogState({ tools: catalog([...CATALOG_NAMES, 'write_file']) }),
      [
        { type: 'tool_use', id: 'fence_write_1', name: 'write_file', input },
        { type: 'tool_use', id: 'tu-model', name: 'write_file', input },
      ],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    expect(flags).toEqual([true, false]);
    vi.mocked(executeTool).mockReset();
  });
});

// #169: the executor asks before a config change the USER's request did not
// name. A sub-agent's task is the parent model's words, so it carries the
// parent run's request instead of standing in for it.
describe("executeToolUses — the user's request reaches the executor", () => {
  it('passes the run request, or the origin request a sub-agent inherited', async () => {
    const seen: unknown[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(executeTool).mockImplementation(async (toolUse: any, opts: any) => {
      seen.push(opts.executorContext.userRequestText);
      return { type: 'tool_result', tool_use_id: toolUse.id, content: 'ok', is_error: false };
    });
    const run = (options: AgentOptions) =>
      executeToolUses(
        catalogState({ userRequestText: 'Add JSDoc to src/math.ts' }),
        [use('read_file', { path: 'a.ts' })],
        {} as SideCarClient,
        options,
        stubCallbacks(),
        new AbortController().signal,
      );
    await run({} as AgentOptions);
    await run({ originRequestText: 'Enable strict mode' } as AgentOptions);
    expect(seen).toEqual(['Add JSDoc to src/math.ts', 'Enable strict mode']);
    vi.mocked(executeTool).mockReset();
  });

  it('hands a spawned sub-agent the user request, not the task the model wrote', async () => {
    vi.mocked(spawnSubAgent).mockResolvedValueOnce({
      id: 's',
      task: 't',
      output: 'ok',
      success: true,
      charsConsumed: 0,
    });
    await executeToolUses(
      catalogState({ userRequestText: 'Add JSDoc to src/math.ts' }),
      [use('spawn_agent', { task: 'Fix tsconfig.json so tsc runs' })],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    const subOptions = vi.mocked(spawnSubAgent).mock.calls[0][5] as AgentOptions;
    expect(subOptions.originRequestText).toBe('Add JSDoc to src/math.ts');
  });
});

describe('executeToolUses — memory + chain recording', () => {
  it('records a "pattern" memory on successful tool execution', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'tu-read_file',
      content: 'ok',
      is_error: false,
    });
    const cb = stubCallbacks();
    await executeToolUses(
      catalogState(),
      [use('read_file', { path: 'a.ts' })],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(cb.onMemory).toHaveBeenCalledWith('pattern', 'tool:read_file', expect.stringContaining('works well'));
    expect(cb.onToolChainRecord).toHaveBeenCalledWith('read_file', true);
  });

  it('records a "failure" memory when the tool fails', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'tu-edit_file',
      content: 'permission denied',
      is_error: true,
    });
    const cb = stubCallbacks();
    await executeToolUses(
      catalogState(),
      [use('edit_file', { path: 'a.ts' })],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(cb.onMemory).toHaveBeenCalledWith('failure', 'tool:edit_file', expect.stringContaining('can fail'));
    expect(cb.onToolChainRecord).toHaveBeenCalledWith('edit_file', false);
  });
});

describe('onPlanUpdate checkpointing hook (S1)', () => {
  it('fires once post-dispatch when update_plan changed the plan', async () => {
    vi.mocked(executeTool).mockImplementationOnce(async (toolUse, _opts) => {
      // Simulate the update_plan executor mutating the shared ref.
      state.planRef.plan = { steps: ['a', 'b'], current: 1 };
      return { type: 'tool_result', tool_use_id: toolUse.id, content: 'Plan updated', is_error: false };
    });
    const state = catalogState();
    const onPlanUpdate = vi.fn();
    const cb = { ...stubCallbacks(), onPlanUpdate };
    await executeToolUses(
      state,
      [use('update_plan', { steps: ['a', 'b'] })],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(onPlanUpdate).toHaveBeenCalledTimes(1);
    expect(onPlanUpdate).toHaveBeenCalledWith({ steps: ['a', 'b'], current: 1 });
  });

  it('does not fire when no tool touched the plan', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'tu-read_file',
      content: 'x',
      is_error: false,
    });
    const state = catalogState();
    const onPlanUpdate = vi.fn();
    const cb = { ...stubCallbacks(), onPlanUpdate };
    await executeToolUses(
      state,
      [use('read_file', { path: 'a.ts' })],
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );
    expect(onPlanUpdate).not.toHaveBeenCalled();
  });
});

describe('executeToolUses — catalog gate', () => {
  // The SWE harness hides run_tests from the catalog (django's runner is
  // `npm test`, whose eslint pretest fails); the model called it from memory
  // anyway, it EXECUTED, and its non-zero exit was recorded as a demonstrated
  // bug. What the model can call and what can execute must be one set.
  const run = (state: LoopState, u: ToolUseContentBlock, opts: Partial<AgentOptions> = {}) =>
    executeToolUses(
      state,
      [u],
      {} as SideCarClient,
      opts as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );

  it('refuses a tool that was not in the catalog offered this turn, without executing it', async () => {
    const results = await run(catalogState(), use('run_tests'));
    expect(executeTool).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
    expect(results[0].content).toMatch(/"run_tests" is not available/);
  });

  it('runs a tool that is in the catalog', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'x',
      content: 'ok',
      is_error: false,
    });
    const results = await run(catalogState(), use('read_file'));
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(results[0].is_error).toBeFalsy();
  });

  it('honours run-scoped extraTools that are deliberately absent from the visible catalog', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'x',
      content: 'ok',
      is_error: false,
    });
    const extra = [
      { definition: catalog(['rpc.peer.ping'])[0], executor: async () => 'pong', requiresApproval: false },
    ];
    await run(catalogState(), use('rpc.peer.ping'), { extraTools: extra as never });
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  // #107: the gate rejected aliases before the executor could map them.
  it('judges a foreign alias by the tool it maps to', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'x',
      content: 'ok',
      is_error: false,
    });
    await run(catalogState(), use('cat', { path: 'a.py' })); // cat -> read_file, offered
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it('still refuses an alias whose target was not offered', async () => {
    const results = await run(catalogState(), use('bash', { command: 'ls' })); // bash -> run_command, hidden
    expect(executeTool).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
  });

  it('judges a mangled call-expression name by its salvaged base name', async () => {
    // `read_file(path="x")` as the tool NAME is what some runtimes emit; the
    // executor salvages it, so the gate must not reject it first.
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'x',
      content: 'ok',
      is_error: false,
    });
    await run(catalogState(), use('read_file(path="a.py")'));
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  // #657: Ollama's qwen3.5 parser leaves `\n</parameter` on the name.
  it('judges a mangled name with a trailing </parameter tag by its salvaged base name', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({
      type: 'tool_result',
      tool_use_id: 'x',
      content: 'ok',
      is_error: false,
    });
    await run(catalogState(), use('read_file(path="a.py")\n</parameter'));
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it('refuses a call whose arguments cannot be read from the name, saying how to call the tool', async () => {
    const results = await run(catalogState(), use('edit_file(path="a.py", search="x'));
    expect(executeTool).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
    expect(results[0].content).toMatch(/call to `edit_file` was written into the tool name/);
    expect(results[0].content).toMatch(/arguments object/);
  });

  it('refuses a shell command used as the name, pointing at run_command when it is offered', async () => {
    const state = catalogState({ tools: catalog([...CATALOG_NAMES, 'run_command']) });
    const results = await run(state, use('grep -rn "field13" .\n</parameter'));
    expect(executeTool).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
    expect(results[0].content).toMatch(/"grep -rn "field13" \." is a shell command/);
    expect(results[0].content).toMatch(/call `run_command` with `command`/);
  });

  it('keeps the generic error for a shell command when run_command is not offered', async () => {
    const results = await run(catalogState(), use('grep -rn "field13" .'));
    expect(executeTool).not.toHaveBeenCalled();
    expect(results[0].content).toMatch(/is not available in this session/);
  });

  it('follows the per-iteration catalog, so the read tier blocks write tools', async () => {
    const results = await run(catalogState({ tools: catalog(['read_file', 'grep']) }), use('edit_file'));
    expect(executeTool).not.toHaveBeenCalled();
    expect(results[0].is_error).toBe(true);
  });
});

// #487: one ministral-3 response held 1,167 copies of the same read_file, and
// another 596 copies of the same test command; every copy ran.
describe('executeToolUses — identical calls in one response', () => {
  it('runs a repeated call once and answers each repeat without running it', async () => {
    vi.mocked(executeTool).mockImplementation(async (tu) => ({
      type: 'tool_result',
      tool_use_id: tu.id,
      content: `read ${(tu.input as { path: string }).path}`,
      is_error: false,
    }));
    const cb = stubCallbacks();
    const uses = [
      { ...use('read_file', { path: 'a.ts', start_line: 1 }), id: 'tu-1' },
      { ...use('read_file', { path: 'a.ts', start_line: 1 }), id: 'tu-2' },
      { ...use('read_file', { path: 'b.ts' }), id: 'tu-3' },
      { ...use('read_file', { path: 'a.ts', start_line: 1 }), id: 'tu-4' },
    ];
    const results = await executeToolUses(
      catalogState(),
      uses,
      {} as SideCarClient,
      {} as AgentOptions,
      cb,
      new AbortController().signal,
    );

    expect(executeTool).toHaveBeenCalledTimes(2); // a.ts once, b.ts once
    expect(results.map((r) => r.tool_use_id)).toEqual(['tu-1', 'tu-2', 'tu-3', 'tu-4']);
    expect(results[0].content).toBe('read a.ts');
    expect(results[2].content).toBe('read b.ts');
    for (const r of [results[1], results[3]]) {
      expect(r.content).toContain('identical to call 1 of this response');
      expect(r.is_error).toBe(false);
    }
    // Every id is answered to observers too, so the transcript pairs up.
    expect(cb.onToolResult.mock.calls.map((c) => c[3])).toEqual(expect.arrayContaining(['tu-2', 'tu-4']));
  });

  it('runs calls that differ in any argument', async () => {
    vi.mocked(executeTool).mockResolvedValue({ type: 'tool_result', tool_use_id: 'x', content: 'ok', is_error: false });
    await executeToolUses(
      catalogState(),
      [
        { ...use('read_file', { path: 'a.ts', start_line: 1 }), id: 'tu-1' },
        { ...use('read_file', { path: 'a.ts', start_line: 2 }), id: 'tu-2' },
        { ...use('edit_file', { path: 'a.ts', start_line: 1 }), id: 'tu-3' },
      ],
      {} as SideCarClient,
      {} as AgentOptions,
      stubCallbacks(),
      new AbortController().signal,
    );
    expect(executeTool).toHaveBeenCalledTimes(3);
  });
});
