import type { ToolUseContentBlock, ToolResultContentBlock } from '../../ollama/types.js';
import type { SideCarClient } from '../../ollama/client.js';
import type { ToolExecutorContext } from '../tools.js';
import type { AgentCallbacks, AgentOptions } from '../loop.js';
import { executeTool, resolveToolPermission } from '../executor.js';
import { FENCE_WRITE_ID_PREFIX } from './textParsing.js';
import { advancePlanPastWrite } from '../plans/externalPlan.js';
import { spawnSubAgent } from '../subagent.js';
import { runLocalWorker } from '../localWorker.js';
import type { LoopState } from './state.js';
import { budgetKey, checkToolBudget, recordToolUse, releaseToolUse, reserveToolUse } from './toolBudget.js';
import { changedFiles } from '../tools/toolOutcome.js';
import { resolveIterationTools } from './streamTurn.js';
import { parseMangledToolName } from './textParsing.js';
import { resolveToolNameAlias } from '../executor/toolNameAlias.js';

// ---------------------------------------------------------------------------
// Parallel tool execution for runAgentLoop.
//
// Dispatches each tool_use block to one of three code paths:
//
//   1. `spawn_agent` — recursive sub-agent. Runs another full
//      runAgentLoop via spawnSubAgent with approval/mode inherited
//      from the caller. Sub-agent token usage is charged against the
//      parent's char budget (state.totalChars) because both run on
//      the same paid backend.
//
//   2. `delegate_task` — local Ollama worker. Runs a scoped
//      read-only agent via runLocalWorker. Worker token usage is
//      NOT charged against state.totalChars because the worker runs
//      on the free local backend. This is the entire point of the
//      delegate_task tool — offload heavy I/O to a free model.
//
//   3. Everything else — normal `executeTool` call with the full
//      executor context (approval mode, confirm fn, tool runtime,
//      streaming diff preview, pending-edit shadow store). After
//      execution, records the tool call in agent memory (pattern on
//      success, failure cause on error) and in the tool-chain
//      recorder, then fires `onToolResult` for observers.
//
// All three paths run in parallel via `Promise.allSettled` so one
// slow or failing tool doesn't block the others. Rejected promises
// are promoted to synthetic error tool_result blocks so the caller
// always sees a complete result-per-use array in the same order as
// the input.
// ---------------------------------------------------------------------------

/**
 * Parameters shared across every branch of the execution dispatch.
 * Bundled together so the branches can pull exactly what they need
 * without a 12-parameter helper signature.
 */
interface ExecutionContext {
  state: LoopState;
  client: SideCarClient;
  options: AgentOptions;
  callbacks: AgentCallbacks;
  signal: AbortSignal;
  filesReadThisTurn: Set<string>;
  editedSinceRead: Set<string>;
  appliedEdits: Map<string, Array<{ search: string; replace: string }>>;
  /** Tools refused for their budget in this batch: one turn is one refusal (#425). */
  refusedThisBatch?: Set<string>;
}

/**
 * Execute every tool_use block in parallel. Returns a result array
 * aligned 1:1 with `pendingToolUses` — even rejected promises are
 * turned into synthetic error tool_result blocks so the caller can
 * always index `toolResults[i]` for the corresponding `pendingToolUses[i]`.
 *
 * Side effects inside:
 *   - state.totalChars is bumped for spawn_agent sub-agents (parent
 *     pays for sub-agent tokens).
 *   - callbacks.onMemory / onToolChainRecord / onToolResult fire
 *     per tool call so downstream observers see every result.
 *   - state.logger records each tool_result at info level.
 */
export async function executeToolUses(
  state: LoopState,
  pendingToolUses: ToolUseContentBlock[],
  client: SideCarClient,
  options: AgentOptions,
  callbacks: AgentCallbacks,
  signal: AbortSignal,
): Promise<ToolResultContentBlock[]> {
  // Use the run-scoped set from LoopState so files read in a previous
  // iteration are still "known" when the model edits them later.
  // Per-batch abort: if any tool throws, cancel the remaining siblings so
  // the iteration resolves quickly instead of waiting for slow tools that
  // are no longer useful (the batch result will include the error anyway).
  const batchAbort = new AbortController();
  const batchSignal = AbortSignal.any([signal, batchAbort.signal]);

  const ctx: ExecutionContext = {
    state,
    client,
    options,
    callbacks,
    signal: batchSignal,
    filesReadThisTurn: state.filesReadThisRun,
    editedSinceRead: state.editedSinceRead,
    appliedEdits: state.appliedEdits,
    refusedThisBatch: new Set<string>(),
  };

  // Snapshot the plan object identity so a successful update_plan in this
  // batch can fire the checkpointing hook exactly once, post-dispatch.
  const planBefore = state.planRef.plan;

  // A byte-identical call (same tool, same input) repeated within one response
  // runs once; each repeat is answered without running. One ministral-3
  // response held 1,167 copies of the same read_file and returned 1.06M chars
  // of results, and cycle detection, which compares turns, cannot see it (#487).
  // Only calls the model issued: a write synthesized from a code fence runs
  // with its own flag even when the model also sent the same write.
  const firstIndexByCall = new Map<string, number>();
  const duplicateOf = pendingToolUses.map((toolUse, idx) => {
    if (toolUse.id.startsWith(FENCE_WRITE_ID_PREFIX)) return undefined;
    const key = `${toolUse.name}\u0000${JSON.stringify(toolUse.input)}`;
    const first = firstIndexByCall.get(key);
    if (first === undefined) firstIndexByCall.set(key, idx);
    return first;
  });

  const executionPromises = pendingToolUses.map((toolUse, idx) => {
    const first = duplicateOf[idx];
    if (first !== undefined) return Promise.resolve(duplicateCallResult(ctx, toolUse, first));
    return executeOne(ctx, toolUse).catch((err: unknown) => {
      batchAbort.abort();
      return Promise.reject(err);
    });
  });

  const settled = await Promise.allSettled(executionPromises);

  // Evidence-driven plan advance: a successful write of a path a plan step
  // names IS that step completing — advance the pointer without waiting for
  // model bookkeeping. Root cause (granite 4/4): the model worked without
  // calling update_plan, the injected plan went stale at current=1..2, and
  // the model then REPLAYED finished steps from the stale pointer. Runs
  // before the identity check below so an auto-advance also fires the
  // checkpointing hook.
  if (state.planRef.plan) {
    for (let idx = 0; idx < settled.length; idx++) {
      const s = settled[idx];
      if (s.status !== 'fulfilled' || s.value.is_error) continue;
      const use = pendingToolUses[idx];
      if (use.name !== 'write_file' && use.name !== 'edit_file') continue;
      const p = (use.input as { path?: unknown }).path;
      if (typeof p !== 'string' || !state.planRef.plan) continue;
      state.planRef.plan = advancePlanPastWrite(state.planRef.plan, p);
    }
  }

  if (state.planRef.plan && state.planRef.plan !== planBefore) {
    callbacks.onPlanUpdate?.(state.planRef.plan);
  }
  const toolResults: ToolResultContentBlock[] = [];
  for (let idx = 0; idx < settled.length; idx++) {
    const outcome = settled[idx];
    if (outcome.status === 'fulfilled') {
      toolResults.push(outcome.value);
    } else {
      // Rejected promise → synthetic error result so the result array
      // stays aligned with pendingToolUses and downstream consumers
      // (gate recording, token accounting, post-turn policies) can
      // still walk the two in lockstep.
      const rawMsg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      // Strip absolute paths and truncate before exposing to the model context.
      const errMsg = rawMsg.replace(/\/[^\s]+/g, '<path>').slice(0, 200);
      const pending = pendingToolUses[idx];
      toolResults.push({
        type: 'tool_result',
        tool_use_id: pending.id,
        content: `Internal error executing ${pending.name}: ${errMsg}`,
        is_error: true,
      });
      state.logger?.warn(`Tool ${pending.name} threw: ${rawMsg}`);
      callbacks.onToolResult(pending.name, `Internal error executing ${pending.name}: ${errMsg}`, true, pending.id);
    }
  }
  return toolResults;
}

/** The answer to a call that repeats an earlier call of the same response. */
function duplicateCallResult(
  ctx: ExecutionContext,
  toolUse: ToolUseContentBlock,
  firstIdx: number,
): ToolResultContentBlock {
  const content =
    `Not run: this ${toolUse.name} call is identical to call ${firstIdx + 1} of this response ` +
    '(same tool, same arguments), which ran once. Its result is the one to use.';
  ctx.state.logger?.info(`Tool ${toolUse.name} duplicate of call ${firstIdx + 1} in the same response; not run`);
  ctx.callbacks.onToolResult(toolUse.name, content, false, toolUse.id);
  return { type: 'tool_result', tool_use_id: toolUse.id, content, is_error: false };
}

/**
 * Dispatch one tool_use block to its execution path. Exported so the
 * multi-file edit executor can reuse the same
 * dispatch logic when walking an `EditPlan` DAG. Callers must build
 * the `ExecutionContext` themselves.
 */
export async function executeOneToolUse(
  ctx: ExecutionContext,
  toolUse: ToolUseContentBlock,
): Promise<ToolResultContentBlock> {
  return executeOne(ctx, toolUse);
}

export type { ExecutionContext };

async function executeOne(ctx: ExecutionContext, toolUse: ToolUseContentBlock): Promise<ToolResultContentBlock> {
  const { state, options, callbacks } = ctx;

  // A call withheld from an unfinished turn never runs (#164 ML-15). Checked
  // first: spawn_agent and delegate_task below never reach executeTool's own
  // check, and a call that does not run should not spend tool budget.
  if (toolUse._withheldReason !== undefined) {
    callbacks.onToolResult(toolUse.name, toolUse._withheldReason, true, toolUse.id);
    return { type: 'tool_result', tool_use_id: toolUse.id, content: toolUse._withheldReason, is_error: true };
  }

  // The per-iteration catalog -- the same list streamTurn sends. Read by the
  // budget check (a repeat refusal names only offered tools, #268) and by the
  // catalog gate below.
  const offered = resolveIterationTools(state);
  const isOffered = (n: string): boolean =>
    offered.some((t) => t.name === n) || (options.extraTools?.some((t) => t.definition.name === n) ?? false);

  // Per-tool rate limiting: check budget before executing (a refusal is
  // recorded as a tool_budget decision there). ask_user is only suggested when
  // a clarification UI can answer it. A run_command that only searches spends
  // grep's budget (#311), and its refusal says so.
  // Keyed by the tool an alias runs as (#425).
  const budget = budgetKey(toolUse.name, toolUse.input);
  const refusal = checkToolBudget(state, budget, {
    canAskUser: options.clarifyFn !== undefined,
    isOffered,
    input: toolUse.input,
    refusedThisBatch: ctx.refusedThisBatch,
  });
  const budgetError =
    refusal && budget !== (resolveToolNameAlias(toolUse.name) ?? toolUse.name)
      ? `This ${toolUse.name} call only searches, so it counts against ${budget}'s budget. ${refusal}`
      : refusal;
  if (budgetError) {
    callbacks.onToolResult(toolUse.name, budgetError, true, toolUse.id);
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content: budgetError,
      is_error: true,
    };
  }

  // Hold the budget slot until the call finishes (#425). Every call of a batch
  // reaches the check above before any of them reaches an await, so without
  // the hold each saw the same count and a batch overshot the budget.
  reserveToolUse(state, budget);
  try {
    return await executeWithinBudget(ctx, toolUse, budget, isOffered);
  } finally {
    releaseToolUse(state, budget);
  }
}

async function executeWithinBudget(
  ctx: ExecutionContext,
  toolUse: ToolUseContentBlock,
  budget: string,
  isOffered: (n: string) => boolean,
): Promise<ToolResultContentBlock> {
  const { state, options, callbacks, signal } = ctx;

  // Plan-mode runtime gate: only ask_user is permitted.
  // Returns an error block so the model sees the rejection and outputs
  // its plan as prose instead of retrying the tool call.
  if (state.approvalMode === 'plan' && toolUse.name !== 'ask_user') {
    const msg =
      'Plan mode is active. Tool calls are blocked — output your plan as plain text without calling any tools. Only `ask_user` is permitted in plan mode.';
    callbacks.onToolResult(toolUse.name, msg, true, toolUse.id);
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content: msg,
      is_error: true,
    };
  }

  // Catalog gate: a tool the model was not OFFERED this turn does not run.
  //
  // Dispatch resolved names against the global registry, so any registered
  // tool executed whether or not it was in the catalog sent to the model.
  // Measured 2026-09-12 in the SWE harness, which hides `run_tests` from the
  // catalog (django's runner is `npm test`, whose eslint pretest fails): the
  // model called run_tests from memory anyway, it ran, and its non-zero exit
  // was recorded as a demonstrated bug. The same hole applies to the read
  // tier (a write tool called during an explain query) and to any caller
  // that narrows `toolOverride` for safety. The gate compares against the
  // per-iteration catalog -- the same list streamTurn sends -- so what the
  // model can call and what can execute are one set. Run-scoped
  // `extraTools` are honoured because their callers may deliberately keep
  // them out of the visible catalog. A mangled call-expression name
  // (`read_file(path="x")`) is judged by its salvaged base name so the
  // executor's recovery still applies, and a foreign alias (`create_file`,
  // `bash`, `cat`) by the tool the executor maps it to — rejecting the alias
  // here meant that mapping never ran. Either way the TARGET must be offered,
  // so neither route reaches a hidden tool.
  const salvagedName = parseMangledToolName(toolUse.name)?.name;
  const aliasTarget = resolveToolNameAlias(toolUse.name);
  if (
    !isOffered(toolUse.name) &&
    !(salvagedName !== undefined && isOffered(salvagedName)) &&
    !(aliasTarget !== null && isOffered(aliasTarget))
  ) {
    const msg =
      `Tool "${toolUse.name}" is not available in this session: it is not in the tool catalog you were given, ` +
      `so it was not run. Use one of the tools listed in your catalog instead.`;
    callbacks.onToolResult(toolUse.name, msg, true, toolUse.id);
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content: msg,
      is_error: true,
    };
  }

  if (toolUse.name === 'spawn_agent' || toolUse.name === 'delegate_task') {
    // Dispatched here rather than through executeTool, so apply its permission
    // rules here: a 'deny' (user, mode or repo policy) refuses, and an 'ask' or
    // manual mode asks first.
    const refused = await authorizeSubAgentTool(ctx, toolUse);
    if (refused) {
      callbacks.onToolResult(toolUse.name, String(refused.content), true, toolUse.id);
      return refused;
    }
  }

  if (toolUse.name === 'spawn_agent') {
    try {
      return await runSpawnAgent(ctx, toolUse);
    } finally {
      recordToolUse(state, toolUse.name);
    }
  }

  if (toolUse.name === 'delegate_task') {
    try {
      return await runDelegateTask(ctx, toolUse);
    } finally {
      recordToolUse(state, toolUse.name);
    }
  }

  const result = await executeTool(toolUse, {
    approvalMode: state.approvalMode,
    changelog: state.changelog,
    mcpManager: state.mcpManager,
    logger: state.logger,
    confirmFn: options.confirmFn,
    diffPreviewFn: options.diffPreviewFn,
    executorContext: {
      onOutput: (chunk) => callbacks.onToolOutput?.(toolUse.name, chunk, toolUse.id),
      signal,
      clarifyFn: options.clarifyFn,
      isChatVisible: options.isChatVisible,
      modeToolPermissions: options.modeToolPermissions,
      toolRuntime: options.toolRuntime,
      client: ctx.client,
      // Shadow workspace cwd pinning: when the caller wraps this loop
      // in a sandbox (runAgentLoopInSandbox), every tool sees
      // context.cwd = shadowPath and writes land in the shadow instead
      // of the main working tree. Transparent to tools that don't
      // consult cwd — they use the workspace-folder fallback.
      cwd: options.cwdOverride,
      // Config injected from the loop's state so tools don't call the
      // global getConfig() singleton — enables unit test injection.
      config: state.config,
      editTimeline: options.editTimeline,
      mcpManager: state.mcpManager,
      testController: options.testController,
      filesReadThisTurn: ctx.filesReadThisTurn,
      editedSinceRead: ctx.editedSinceRead,
      appliedEdits: ctx.appliedEdits,
      workspaceIndex: options.workspaceIndex,
      // Structured tool outcomes land in the same record stream the scaffold
      // decisions use, so an experiment can read what an edit actually did
      // rather than re-deriving it from the result string.
      logDecision: (decision) => state.logger?.logDecision?.(decision),
      writeHistoryByFile: state.writeHistoryByFile,
      writesSinceVerifyByFile: state.writesSinceVerifyByFile,
      filesEditedViaEditTool: state.filesEditedViaEditTool,
      editFailureSignatures: state.editFailureSignatures,
      zeroHitPatterns: state.zeroHitPatterns,
      bounceCounts: state.bounceCounts,
      planRef: state.planRef,
      synthesizedFromFence: toolUse.id.startsWith(FENCE_WRITE_ID_PREFIX),
      // A config change the user's request did not ask for needs approval (#169).
      userRequestText: options.originRequestText ?? state.userRequestText,
    },
    inlineEditFn: options.inlineEditFn,
    streamingDiffPreviewFn: options.streamingDiffPreviewFn,
    pendingEdits: options.pendingEdits,
    extraTools: options.extraTools,
    toolOutcomes: state.toolOutcomes,
  });
  // An edit that changed nothing -- refused, or a no-op such as "No change
  // needed" -- does not spend edit_file's budget (#268, #425). Read from the
  // call's outcome (ADR-008): a no-op is not an error.
  const changedNothing =
    result.is_error === true ||
    (budget === 'edit_file' && changedFiles(state.toolOutcomes.get(toolUse.id)).length === 0);
  recordToolUse(state, budget, { failed: changedNothing });
  state.logger?.logToolResult(toolUse.name, result.content, result.is_error || false);

  // Record tool use in agent memory — both successes and failures
  // are useful signals for the memory system.
  const inputStr = typeof toolUse.input === 'object' ? JSON.stringify(toolUse.input) : String(toolUse.input);
  if (!result.is_error) {
    callbacks.onMemory?.(
      'pattern',
      `tool:${toolUse.name}`,
      `${toolUse.name} works well with args like: ${inputStr.slice(0, 100)}`,
    );
  } else {
    callbacks.onMemory?.(
      'failure',
      `tool:${toolUse.name}`,
      `${toolUse.name} can fail when: ${result.content.slice(0, 120)}`,
    );
  }
  callbacks.onToolChainRecord?.(toolUse.name, !result.is_error);
  callbacks.onToolResult(toolUse.name, result.content, result.is_error || false, toolUse.id);
  return result;
}

/**
 * Handle `spawn_agent`: recursive sub-agent that runs a full
 * runAgentLoop under the current approval mode. Charges sub-agent
 * token usage to the parent's budget since both run on the same
 * paid backend.
 */
/**
 * The parent options a sub-agent must inherit: everything that decides what
 * it may do, where, and who approves it. Without these, a sub-agent's writes
 * escaped the shadow workspace (cwdOverride) and review mode (pendingEdits),
 * ignored custom-mode deny lists and tool restrictions, and -- with no
 * confirmFn -- auto-denied every approval while telling the model the USER
 * had refused. Per-run state (steer queue, initial plan, prompt) stays out.
 */
export function subAgentInheritedOptions(parent: AgentOptions): AgentOptions {
  return {
    confirmFn: parent.confirmFn,
    clarifyFn: parent.clarifyFn,
    diffPreviewFn: parent.diffPreviewFn,
    inlineEditFn: parent.inlineEditFn,
    streamingDiffPreviewFn: parent.streamingDiffPreviewFn,
    isChatVisible: parent.isChatVisible,
    modeToolPermissions: parent.modeToolPermissions,
    pendingEdits: parent.pendingEdits,
    editTimeline: parent.editTimeline,
    toolOverride: parent.toolOverride,
    toolTier: parent.toolTier,
    extraTools: parent.extraTools,
    toolRuntime: parent.toolRuntime,
    extraPolicyHooks: parent.extraPolicyHooks,
    cwdOverride: parent.cwdOverride,
    config: parent.config,
    modelOverride: parent.modelOverride,
    // A shadow run skips scratch cleanup (#541) and a harness cleans up after
    // its own timer's aborts (#511); a sub-agent's run must end the same way,
    // or it moves its scratch out of a shadow, or ships it after a timeout (#561).
    skipScratchCleanup: parent.skipScratchCleanup,
    scratchCleanupOnAbort: parent.scratchCleanupOnAbort,
  };
}

async function authorizeSubAgentTool(
  ctx: ExecutionContext,
  toolUse: ToolUseContentBlock,
): Promise<ToolResultContentBlock | null> {
  const { state, options } = ctx;
  const { explicitPermission, denied } = await resolveToolPermission(toolUse, {
    modeToolPermissions: options.modeToolPermissions,
    config: state.config,
  } as ToolExecutorContext);
  if (denied) return denied;
  const ask = explicitPermission === 'ask' || (explicitPermission !== 'allow' && state.approvalMode === 'manual');
  if (!ask) return null;
  const task = typeof toolUse.input.task === 'string' ? toolUse.input.task : '';
  const choice = options.confirmFn
    ? await options.confirmFn(`SideCar wants to use **${toolUse.name}**:\ntask: ${task}`, ['Allow', 'Deny'])
    : 'Deny';
  if (choice === 'Allow') return null;
  return { type: 'tool_result', tool_use_id: toolUse.id, content: 'Tool call denied by user.', is_error: true };
}

async function runSpawnAgent(ctx: ExecutionContext, toolUse: ToolUseContentBlock): Promise<ToolResultContentBlock> {
  if (typeof toolUse.input.task !== 'string' || !toolUse.input.task) {
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content: 'Error: task must be a non-empty string.',
      is_error: true,
    };
  }
  const { state, client, options, callbacks, signal } = ctx;
  const subResult = await spawnSubAgent(
    client,
    toolUse.input.task,
    toolUse.input.context as string | undefined,
    callbacks,
    signal,
    {
      ...subAgentInheritedOptions(options),
      logger: state.logger,
      changelog: state.changelog,
      approvalMode: state.approvalMode,
      maxIterations: Math.min(state.maxIterations, 15),
      depth: options.depth || 0,
      mcpManager: state.mcpManager,
      // The task is the parent model's words; the user's request still decides
      // which config changes were asked for (#169).
      originRequestText: options.originRequestText ?? state.userRequestText,
    },
  );
  state.totalChars += subResult.charsConsumed;
  callbacks.onCharsConsumed?.(subResult.charsConsumed);
  return {
    type: 'tool_result',
    tool_use_id: toolUse.id,
    content: subResult.output || '(no output)',
    is_error: !subResult.success,
  };
}

/**
 * Handle `delegate_task`: offload a focused read-only research
 * subtask to a local Ollama worker. The worker's token consumption
 * does NOT count against state.totalChars — that's the entire
 * point of the tool: shift heavy I/O onto the free backend.
 */
async function runDelegateTask(ctx: ExecutionContext, toolUse: ToolUseContentBlock): Promise<ToolResultContentBlock> {
  if (typeof toolUse.input.task !== 'string' || !toolUse.input.task) {
    return {
      type: 'tool_result',
      tool_use_id: toolUse.id,
      content: 'Error: task must be a non-empty string.',
      is_error: true,
    };
  }
  const { state, options, callbacks, signal } = ctx;
  const workerResult = await runLocalWorker(
    toolUse.input.task,
    toolUse.input.context as string | undefined,
    callbacks,
    signal,
    {
      logger: state.logger,
      changelog: state.changelog,
      mcpManager: state.mcpManager,
      depth: options.depth || 0,
      // The worker's tool calls follow the parent run's rules and workspace.
      modeToolPermissions: options.modeToolPermissions,
      confirmFn: options.confirmFn,
      cwdOverride: options.cwdOverride,
      config: state.config,
    },
  );
  return {
    type: 'tool_result',
    tool_use_id: toolUse.id,
    content: workerResult.output,
    is_error: !workerResult.success,
  };
}
