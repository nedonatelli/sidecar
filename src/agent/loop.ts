import type { ChatMessage, ToolDefinition, TokenUsage } from '../ollama/types.js';
import { collapseRepeatedCommandResults } from './loop/commandDedup.js';
import { changedFiles } from './tools/toolOutcome.js';
import { shellRoot, workingTreeSignature } from './loop/treeSignature.js';
import { SideCarClient } from '../ollama/client.js';
import { recordToolSuccess, recordToolFailure } from '../ollama/ollamaBackend.js';
import type { InlineEditFn } from './executor.js';
import type { ClarifyFn } from './tools.js';
import type { ToolRuntime } from './tools/runtime.js';
// getConfig removed — config is now captured once at initLoopState via options.config ?? getConfig()
import { firstTokenTimeoutMsFor } from './loop/firstTokenTimeout.js';
import { type ApprovalMode, type ConfirmFn, type DiffPreviewFn, type StreamingDiffPreviewFn } from './executor.js';
import type { AgentLogger } from './logger.js';
import type { ChangeLog } from './changelog.js';
import type { MCPManager } from './mcpManager.js';
import {
  applyBudgetCompression,
  maybeCompressPostTool,
  clearCompressionCache,
  projectedPromptTokens,
} from './loop/compression.js';
import { initLoopState } from './loop/state.js';
import { streamOneTurn, resolveTurnContent } from './loop/streamTurn.js';
import { isDegenerateText } from './loop/textParsing.js';
import { MAX_PLAN_STEPS, isPlanOnlyTurn } from './plans/externalPlan.js';
import { applyAgentLoopRouting, applyArchitectEditorSplit } from './loop/routing.js';
import { exceedsBurstCap, detectCycleAndBail, stopForSpentBudget } from './loop/cycleDetection.js';
import { maybeInjectSyntaxGate } from './loop/completionGates/syntaxGate.js';
import {
  excludeBlockedCircularRewrites,
  resetVerifyCountersForVerifications,
  recordSuccessfulEdits,
  shouldDeferBailForBlockedWrite,
  clearTrackingForDeletedFiles,
  captureLastFailureOutput,
  maybeEscalateBlockedRewrite,
  maybeSteerEditToWrite,
  maybeReleaseEnforceLock,
} from './loop/circularRewrite.js';
import {
  pushAssistantMessage,
  pushToolResultsMessage,
  accountToolTokens,
  capToolResults,
  guardToolResults,
} from './loop/messageBuild.js';
import { HookBus, PolicyEnforcementError, type PolicyHook, type HookContext } from './loop/policyHook.js';
import { defaultPolicyHooks } from './loop/builtInHooks.js';
import { buildRegressionGuardHooks } from './guards/regressionGuardHook.js';
import { getSdkHooks } from '../sdk/registry.js';
import { dispatchPendingToolUses } from './loop/dispatchToolUses.js';
import { repairMalformedToolUses } from './loop/toolCallRepair.js';
import { withholdUnfinishedToolCalls } from './loop/withheldToolCalls.js';
import { applyFenceWrite } from './loop/fenceWrite.js';
import { notifyIterationStart, maybeEmitProgressSummary, shouldStopAtCheckpoint } from './loop/notifications.js';
import { finalize, recordRunToolResults } from './loop/finalize.js';
import { withRunStatusNote } from './loop/runStatus.js';
import { maybeForceFinalAnswer } from './loop/forceFinalAnswer.js';
import {
  captureRatchetOriginals,
  captureScaffoldBoundary,
  evaluateRatchetAtTermination,
  makeWorkspaceRatchetIo,
} from './loop/keepBestRatchetWiring.js';
import {
  captureScratchBaseline,
  cleanupScratchAtTermination,
  noteScratchToolCalls,
  shouldCleanScratchAtTermination,
} from './loop/scratchCleanup.js';
import { drainSteerQueueAtBoundary } from './loop/steerDrain.js';
import type { SteerQueue } from './steerQueue.js';
import type { PendingEditStore } from './pendingEdits.js';
import type { EditTimelineStore } from './editTimeline.js';
import { resolveModelCapability } from '../ollama/modelCapability.js';
import { resolveScaffoldingProfile } from './scaffoldingProfile.js';
import { injectNudge, recordNudge, type NudgeTarget } from './loop/nudge.js';

/** Returns a signal that fires when either `a` or `b` fires. */
function combineSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  return AbortSignal.any([a, b]);
}

/** Max times a turn's model request is re-issued after a TRANSIENT network
 *  failure (mid-stream drop, connection reset) before giving up. Guards against
 *  a flaky remote endpoint zeroing a whole run over one dropped connection. */
const MAX_TURN_STREAM_RETRIES = 3;

/**
 * True for a transient network failure worth retrying the turn on — a dropped or
 * reset connection to the backend (including Node fetch's opaque "fetch failed",
 * whose real cause hides in `err.cause`). NOT an abort (user stop) and NOT an
 * HTTP/application error (those surface as StreamEvents, not throws).
 */
function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name === 'AbortError') return false;
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  const hay = `${err.message} ${cause?.code ?? ''} ${cause?.message ?? ''}`.toLowerCase();
  // Specific transient-connection signatures only — NOT loose words like
  // "network"/"terminated", which also appear in ordinary backend error text
  // that must propagate. undici's mid-stream drop surfaces as "fetch failed"
  // and/or a cause of "other side closed".
  return /fetch failed|econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|und_err|other side closed/.test(
    hay,
  );
}

/** Max times a turn is re-asked after the backend rejected a tool call the
 *  model wrote (unparseable, or a tool the request did not offer). Each retry
 *  tells the model what was wrong, so a model at temperature 0 does not just
 *  write the same call again. */
const MAX_TOOL_CALL_PARSE_RETRIES = 2;

/**
 * The parser's message when the backend rejected a tool call the MODEL wrote
 * -- invalid JSON in its arguments, such as a `\(` escape -- or null for any
 * other error. Ollama parses native tool calls server-side and, when that
 * fails, ends the stream with an error (or answers 500 "error parsing tool
 * call"); that ended the whole run over one malformed call, the failure the
 * text-call repair path exists to prevent.
 */
export function toolCallParseErrorDetail(err: unknown): string | null {
  if (!(err instanceof Error) || err.name === 'AbortError') return null;
  if (!/^Ollama (?:error|request failed)\b/.test(err.message)) return null;
  const m =
    /error parsing tool call[^\n]*|invalid character [^\n]*|unexpected end of JSON input|XML syntax error[^\n]*|expected element type <[^>\n]+> but have <[^>\n]+>|EOF: the output stopped partway through a tool call[^\n]*/i.exec(
      err.message,
    );
  return m ? m[0].slice(0, 300) : null;
}

/**
 * True when a parse detail came from Ollama's XML tool-call parser, the format
 * qwen3-coder's and nemotron-3.5-lightning's templates use
 * (`<function=…><parameter=…>…</parameter></function>`). Those messages ended
 * 7 Lite-300 runs before #501, because only the JSON forms were re-asked.
 */
export function isXmlToolCallParseError(detail: string): boolean {
  return /XML syntax error|expected element type </i.test(detail);
}

/** The longest tool name a message quotes back; prose in the name slot is cut here. */
const MAX_QUOTED_TOOL_NAME = 80;

/** `name`, cut to MAX_QUOTED_TOOL_NAME characters with an ellipsis. */
export function quotedToolName(name: string): string {
  return name.length > MAX_QUOTED_TOOL_NAME ? `${name.slice(0, MAX_QUOTED_TOOL_NAME)}…` : name;
}

/**
 * The tool name when the backend rejected a call to a tool the request did not
 * offer, or null. Ollama checks tool names for some models (ministral-3's
 * parser) and ends the stream with "tool 'web_search' not found"; that ended 3
 * of 50 ministral-3 SWE runs (#486). The HTTP 500 form is handled in
 * ollamaBackend.ts before streaming starts.
 *
 * The "name" can be prose the model wrote where the name goes, apostrophes and
 * all ("tool 'Let's look at the template files…[TOOL_CALLS]read_file' not
 * found", #501), so this matches up to the LAST `' not found`, at any length.
 * Callers quote it through `quotedToolName`.
 */
export function unofferedToolName(err: unknown): string | null {
  if (!(err instanceof Error) || err.name === 'AbortError') return null;
  if (!/^Ollama (?:error|request failed)\b/.test(err.message)) return null;
  const m = /tool '([\s\S]+)' not found/.exec(err.message);
  return m && m[1].trim() ? m[1] : null;
}

/** Tell the model its last tool call was not run, and why, before re-asking. */
function pushToolCallParseNudge(state: NudgeTarget, detail: string): void {
  const text = /^EOF: the output stopped partway/.test(detail)
    ? '[Tool call not parsed] Your last response stopped partway through what the backend took for a tool call, ' +
      'so nothing was run. If you meant to call a tool, send one complete call. If you were writing tool-call ' +
      'markup as an example, put it inside a file you write or a command you run, not in your reply.'
    : isXmlToolCallParseError(detail)
      ? `[Tool call not parsed] Your last tool call could not be parsed (${detail}), so it was NOT run. ` +
        'Send it again as one complete call: close each <parameter> before you close its <function>, and do not ' +
        'stop partway through the call.'
      : `[Tool call not parsed] Your last tool call could not be parsed as JSON (${detail}), so it was NOT run. ` +
        'Send it again with valid JSON arguments. Inside a JSON string a backslash must be written as \\\\; the only ' +
        'valid escapes are \\", \\\\, \\/, \\b, \\f, \\n, \\r, \\t and \\uXXXX.';
  if (appendToLastUserMessage(state, text)) recordNudge(state, 'tool-call-parse', text);
  else injectNudge(state, 'tool-call-parse', [{ type: 'text' as const, text }]);
}

function pushUnofferedToolNudge(state: NudgeTarget, toolName: string): void {
  const quoted = quotedToolName(toolName);
  // A real tool name has no spaces; prose in the name slot means the model
  // started explaining inside the call. Saying "not offered" would send it
  // looking for a tool that never existed.
  const text = /\s/.test(toolName.trim())
    ? `[Tool call not parsed] Your last response put text where a tool name belongs (\`${quoted}\`), so ` +
      'nothing was run. Write any explanation as ordinary text, outside the call, and give the tool by its exact name.'
    : `[Tool not available] Your last response called \`${quoted}\`, which is not one of the tools offered in ` +
      'this session, so nothing was run. Use only the tools you were given.';
  if (appendToLastUserMessage(state, text)) recordNudge(state, 'tool-not-offered', text);
  else injectNudge(state, 'tool-not-offered', [{ type: 'text' as const, text }]);
}

/**
 * Two user messages in a row are rejected by some chat templates: append to
 * the last message when it is the user's. False when there is none to extend.
 */
function appendToLastUserMessage(state: NudgeTarget, text: string): boolean {
  const last = state.messages[state.messages.length - 1];
  if (!last || last.role !== 'user') return false;
  const blocks = typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : last.content;
  last.content = [...blocks, { type: 'text' as const, text }];
  return true;
}

export interface AgentCallbacks {
  onText: (text: string) => void;
  onThinking?: (thinking: string) => void;
  onToolCall: (name: string, input: Record<string, unknown>, id: string) => void;
  onToolResult: (name: string, result: string, isError: boolean, id: string) => void;
  /** Streaming output from long-running tools (e.g., shell commands). */
  onToolOutput?: (name: string, chunk: string, id?: string) => void;
  onPlanGenerated?: (plan: string) => void;
  /** Record a learned pattern or decision to agent memory. */
  onMemory?: (type: 'pattern' | 'decision' | 'convention' | 'failure', context: string, content: string) => void;
  /** Record a tool use for chain tracking. */
  onToolChainRecord?: (toolName: string, succeeded: boolean) => void;
  /** Flush the tool chain buffer (call at end of loop). */
  onToolChainFlush?: () => void;
  onIterationStart?: (info: {
    iteration: number;
    maxIterations: number;
    elapsedMs: number;
    estimatedTokens: number;
    messageCount: number;
    messagesRemaining: number;
    atCapacity: boolean;
  }) => void;
  /** Suggest next steps after the agent loop completes. */
  onSuggestNextSteps?: (suggestions: string[]) => void;
  /** Full assembled text response for the iteration (fires after tool calls are known). */
  onAssistantText?: (text: string, iteration: number) => void;
  /**
   * Multi-file edit plan produced by the Edit Plan pass (v0.65 chunk
   * 4.3). Fires once per eligible turn, before the plan executes, so
   * the UI can render the "Planned edits" card (chunk 4.4). Receives
   * the normalized + validated plan ready for layered dispatch.
   */
  onEditPlan?: (plan: import('./editPlan.js').EditPlan) => void;
  /**
   * Per-file progress updates as the DAG executor walks the plan
   * . Each edit transitions:
   *   `pending` (initial, set by dispatchToolUses right after
   *     onEditPlan fires)
   *   → `writing` (when its layer dispatches)
   *   → `done` / `failed` / `aborted` (on completion)
   * The UI maps these to status glyphs on each Planned Edits card
   * row so the user can see which writes are in flight, finished,
   * or blocked — without needing a separate N-stream diff panel.
   * `errorMessage` populates on `failed` transitions.
   */
  onEditPlanProgress?: (update: {
    path: string;
    status: 'pending' | 'writing' | 'done' | 'failed' | 'aborted';
    errorMessage?: string;
  }) => void;
  /**
   * Called once per planned edit just before its layer dispatches, with
   * an abort function that cancels only that file's write. The UI uses
   * this to wire per-file cancel buttons on the Planned Edits card.
   * Aborting an individual edit leaves the rest of the DAG running.
   */
  onRegisterEditCancel?: (path: string, cancel: () => void) => void;
  /** Emit a progress summary during multi-step loops. */
  onProgressSummary?: (summary: string) => void;
  /** Checkpoint: ask user whether to continue a long-running task. Returns true to continue. */
  onCheckpoint?: (summary: string, iterationsUsed: number, iterationsRemaining: number) => Promise<boolean>;
  /** Called when characters are consumed against the budget (for parent token tracking). */
  onCharsConsumed?: (chars: number) => void;
  /** Fired once per turn with actual token counts from the provider's usage event. */
  onUsage?: (usage: TokenUsage) => void;
  /**
   * Fired when a stream fails mid-turn with a recoverable (non-abort)
   * error after at least some text had already been received. `partial`
   * is the concatenated text accumulated before the throw — caller
   * stashes it so a later `/resume` command can re-issue the turn with
   * the partial as a continuation hint. Fires before the error
   * propagates, so listeners shouldn't throw from this handler.
   */
  onStreamFailure?: (partial: string, error: Error) => void;
  /**
   * F2 — fired after the constrained-decoding repair pass on a turn's tool
   * calls: how many arrived malformed and how many repair recovered. Feeds the
   * schema-validity + repair-rate diagnostics.
   */
  onMalformedToolCalls?: (malformed: number, repaired: number) => void;
  /**
   * F1 — fired once when the run terminates, with the classified failure
   * bucket (or `null` for a clean success). Feeds the per-model failure
   * distribution that steers where scaffolding effort goes.
   */
  /**
   * The run's outcome, plus the context the capability learner needs.
   *
   * The bucket alone is not enough to learn from. `aborted` scores as `null`
   * (not a model failure) but is not evidence of success either, so it must be
   * discardable. And `scaffoldInterventions` is what makes promotion honest: a
   * model's success rate is measured WITH the scaffolding running, so promoting
   * on success alone would strip the guards that produced the success. Counting
   * how often the scaffolding actually had to fire tells us whether it was
   * needed at all. See modelPerformance.ts.
   */
  onOutcome?: (
    bucket: import('./failureTaxonomy.js').FailureBucket | null,
    meta?: {
      aborted: boolean;
      scaffoldInterventions: number;
      /** The part of scaffoldInterventions from configurable verification gates. */
      verificationGates?: number;
      /** The part from loop controls that run in every configuration. */
      loopControls?: number;
      /**
       * Why the loop stopped (#475). Unset when it stopped on an error it
       * caught, such as a failing policy hook. A sub-agent's caller reads it:
       * the loop returns normally from a timeout or the iteration cap too, so
       * returning is not finishing.
       */
      termination?: import('./loop/state.js').LoopState['termination'];
      /** The run ended naturally on promoted thinking, not a written answer (#666). */
      endedOnPromotedThinking?: boolean;
    },
  ) => void;
  /** Fired when update_plan changed the externalized plan (S1) — checkpointing hook. */
  onPlanUpdate?: (plan: import('./plans/externalPlan.js').ExternalPlan) => void;
  onDone: () => void;
}

export interface AgentOptions {
  /** Cross-session durable-instruction store (memory.persistInstructions). Compaction persists latched instructions here when present. */
  durableMemoryStore?: import('./memory/durableMemory.js').DurableMemoryStore;
  maxIterations?: number;
  maxTokens?: number;
  /** Seed the externalized plan (S1) — used by crash-resume to restore step state. */
  initialPlan?: import('./plans/externalPlan.js').ExternalPlan;
  approvalMode?: ApprovalMode;
  logger?: AgentLogger;
  changelog?: ChangeLog;
  mcpManager?: MCPManager;
  confirmFn?: ConfirmFn;
  diffPreviewFn?: DiffPreviewFn;
  inlineEditFn?: InlineEditFn;
  streamingDiffPreviewFn?: StreamingDiffPreviewFn;
  clarifyFn?: ClarifyFn;
  /**
   * Whether the chat view is visible. Approval prompts escalate to a native
   * blocking modal only when it is not — see NATIVE_MODAL_APPROVAL_TOOLS.
   */
  isChatVisible?: () => boolean;
  /** Current sub-agent nesting depth (0 = top-level). Used to enforce MAX_AGENT_DEPTH. */
  depth?: number;
  /**
   * For a sub-agent: the user's request the parent run started from. The
   * sub-agent's own first message is a task the parent MODEL wrote, so it
   * cannot stand in for what the user asked when deciding whether a config
   * change was requested (#169).
   */
  originRequestText?: string;
  /** Per-tool permission overrides from the active custom mode. */
  modeToolPermissions?: Record<string, 'allow' | 'deny' | 'ask'>;
  /**
   * Shadow store for review-mode edits. When set and approvalMode is
   * 'review', the executor captures write_file / edit_file calls here
   * instead of touching disk. Forwarded from extension activation.
   */
  pendingEdits?: PendingEditStore;
  /**
   * Session-scoped edit timeline. When set, every real-disk write_file
   * and edit_file call records the file path, original content, and new
   * content so the sidebar timeline can offer per-file revert.
   */
  editTimeline?: EditTimelineStore;
  /**
   * Workspace index instance. When set, `write_file` and `edit_file`
   * invalidate the per-file content cache immediately after each
   * successful write so subsequent turns read fresh content rather
   * than the stale pre-write entry.
   */
  workspaceIndex?: import('./tools/shared.js').ToolExecutorContext['workspaceIndex'];
  /**
   * Override the tool list sent to the model. Used by the local
   * delegate-task worker to hand the model a read-only subset so it
   * can't attempt writes or recursively re-delegate. When unset, the
   * loop calls `getToolDefinitions()` for the full catalog.
   */
  toolOverride?: ToolDefinition[];
  /**
   * Restrict the active tool set to the read-only tier for pure information
   * queries (explain, search, inspect) where write/shell tools add no value
   * and only inflate the prompt. 'read' keeps observation tools only;
   * 'full' (default) sends the complete catalog. Ignored when toolOverride
   * is set — the explicit override always wins.
   */
  toolTier?: 'read' | 'full';
  /**
   * Pre-existing episodic memory store to use for this run. When supplied
   * (from ChatState.episodicMemoryStore), the loop shares one persistent
   * store across all agent runs in the VS Code session — summaries from
   * previous sessions are retrieved by `streamTurn.ts` before each LLM call.
   * When absent, the loop creates a fresh in-memory-only store.
   */
  episodicMemory?: import('./episodicMemory.js').EpisodicMemoryStore;
  /**
   * Ephemeral `RegisteredTool[]` scoped to this run .
   * Threaded into the executor so the tool dispatch path can resolve
   * them BEFORE consulting the global `TOOL_REGISTRY`. Used by the
   * Facet dispatcher to install per-facet `rpc.<peerId>.<method>`
   * tools without mutating the global registry. The loop does NOT
   * include these in `toolOverride` automatically — callers that
   * want the model to SEE these tools must also add their definitions
   * to `toolOverride`.
   */
  extraTools?: readonly import('./tools/shared.js').RegisteredTool[];
  /**
   * Per-run ToolRuntime. When set, tools that need a persistent shell
   * session (run_command, run_tests) resolve it from this runtime
   * rather than the process-wide default — the whole point being
   * that parallel background agents can each cd/export/alias without
   * stomping on each other. The loop threads this into the executor
   * context on every tool call. Caller owns disposal.
   */
  toolRuntime?: ToolRuntime;
  /**
   * Extra policy hooks registered after the built-in ones
   * (auto-fix, stub validator, action reprompt, completion gate). Runs in
   * registration order inside the same HookBus as the built-ins;
   * later hooks see the mutations earlier hooks made to state.messages.
   *
   * Intended for plugin / skill / CLAUDE.md-driven policy extension.
   * Leave unset for the default behavior — the built-ins run the same
   * way they did before v0.54.
   */
  extraPolicyHooks?: PolicyHook[];
  /**
   * Working-directory override for all tool calls this loop dispatches.
   * When set, every `ToolExecutorContext` built by the loop carries
   * `cwd = cwdOverride`, so fs-tool operations (`read_file`,
   * `write_file`, `edit_file`, `list_directory`) resolve relative paths
   * against this directory instead of the first workspace folder.
   *
   * Used by ShadowWorkspace to route agent writes into an
   * ephemeral worktree at `.sidecar/shadows/<task-id>/` so the user's
   * main tree stays pristine until the shadow's diff is accepted. The
   * helper in `agent/shadow/sandbox.ts` wraps `runAgentLoop` with this
   * option set.
   */
  cwdOverride?: string;
  /**
   * Run scratch cleanup even when the run is aborted (#511). A user's Stop
   * skips it, so their files stay as they were. A harness whose only abort is
   * its own per-task timer sets this, so a timed-out run's diff doesn't carry
   * every reproduction script it wrote.
   */
  scratchCleanupOnAbort?: boolean;
  /**
   * Epoch-ms deadline after which the caller aborts the run (a harness's
   * per-task timer). When set, run-status notes include the time left (#631).
   */
  deadlineAt?: number;
  /**
   * Skip scratch cleanup for this run (#541). Set by the shadow sandbox: a file
   * moved into the shadow's `.sidecar/scratchpad/` leaves its diff and is deleted
   * with the worktree, and the shadow's review is where the user drops files.
   */
  skipScratchCleanup?: boolean;
  /**
   * The text the loop reads the user's file references from: the files the
   * no-read and no-file-write gates expect touched, and the write target the
   * code-as-text reprompt names. Defaults to the user's request. A harness whose
   * user message wraps its own instructions around the request passes the
   * request alone, so a path in those instructions is not taken for one the
   * user asked about (#391: the SWE prompt's example test file was).
   */
  fileReferenceText?: string;
  /**
   * Human-in-the-Loop steer queue. When provided,
   * the loop drains queued steers into a single synthetic user turn
   * at each iteration boundary and aborts the in-flight stream when
   * an `interrupt`-urgency steer is enqueued mid-turn.
   *
   * Leave unset to preserve legacy single-shot behavior — no drain,
   * no interrupt wiring, no change.
   */
  steerQueue?: SteerQueue;
  /**
   * Optional config snapshot to use for this run. When set, the loop
   * captures this once at entry and uses it for every iteration instead
   * of calling the global `getConfig()`. Primarily for unit tests —
   * pass a partial `SideCarConfig` to control agent behavior without
   * stubbing the module-level singleton.
   *
   * In production, leave unset and the loop reads live config at loop
   * entry (the default `getConfig()` call in `initLoopState`).
   */
  config?: import('../config/settings.js').SideCarConfig;
  /**
   * Per-run system prompt override. When set, `streamChat` uses this
   * string INSTEAD of the shared `client.systemPrompt` for every turn
   * in this run. This avoids mutating the client's shared system-prompt
   * field in concurrent dispatch scenarios (Facets, sub-agents) where
   * two runs racing on `client.updateSystemPrompt()` / restore corrupt
   * each other's prompts.
   */
  systemPromptOverride?: string;
  /**
   * Per-run model override. When set, every `streamChat` call for this
   * run uses this model name instead of `client.model`. Avoids mutating
   * the shared `client.model` field via `setTurnOverride`/restore in
   * concurrent dispatch scenarios (Facets, fork) where two runs racing
   * on that field corrupt each other's model selection.
   */
  modelOverride?: string;
  /**
   * VS Code TestController for surfacing `run_tests` results in the
   * native Test Explorer panel. When set, the executor calls
   * `testController.reportRun(command, output)` after each test run.
   */
  testController?: import('../testing/testController.js').SidecarTestController;
}

// DEFAULT_MAX_ITERATIONS moved to loop/state.ts along with initLoopState.
export const MAX_AGENT_DEPTH = 3;

export async function runAgentLoop(
  client: SideCarClient,
  messages: ChatMessage[],
  callbacks: AgentCallbacks,
  signal: AbortSignal,
  options: AgentOptions = {},
): Promise<ChatMessage[]> {
  // All run state — immutable inputs (maxIterations, approvalMode,
  // tools) and mutable accumulators (messages, iteration, totalChars,
  // retry maps, gate state, cycle-detection ring) — lives on one
  // object so the extracted helpers can mutate a single reference
  // instead of taking a dozen parameters each. Every mutation site
  // now goes through one of the helpers under src/agent/loop/, so
  // references here are just `state.xxx` — no shadow locals, no
  // sync-around-helper-call dance.
  const state = initLoopState(messages, options);

  // Capability-driven scaffolding intensity (A2). Only applied when the user
  // opts in; otherwise scaffoldingProfile stays undefined and the loop reads
  // the historical constants (behavior-neutral). Resolved once at loop start
  // from the active model's tier.
  if (state.config.adaptiveScaffoldingEnabled) {
    const capability = resolveModelCapability(client.getModel());
    state.scaffoldingProfile = resolveScaffoldingProfile(capability.tier, state.config.scaffoldingOverrides);
    // Log WHY this model got this much scaffolding. When the tier is learned
    // rather than guessed, an unexplained change in the agent's behavior between
    // two runs of the same model is indistinguishable from a bug.
    state.logger?.info(
      `Scaffolding tier '${capability.tier}' for ${capability.model} — ${capability.reasons.join('; ')}`,
    );
    // #237: with no ceiling from the caller (callers pass one only when the user
    // set sidecar.agentMaxIterations, or a skill sets its own), the tier's
    // default applies: 150 for a strong model, 50 otherwise.
    if (!options.maxIterations) state.maxIterations = state.scaffoldingProfile.maxIterations;
  }

  // One line naming the run's model + mode. Every run's iterations, tool
  // calls, and bail warnings were previously anonymous in the log — during
  // dogfood, distinguishing "which model produced this trajectory" required
  // asking the user (llama3.2 vs gemma4 behave nothing alike). Logged after the
  // tier is resolved so maxIterations is the ceiling actually in force.
  state.logger?.info(
    `Agent run ${state.runId}: model=${state.modelOverride ?? client.getModel()} mode=${state.approvalMode} maxIterations=${state.maxIterations}`,
  );

  // Keep-best ratchet IO (§2.1). Built once, rooted at the loop's effective
  // working dir (cwdOverride → Shadow Workspace / mounted root). Null when the
  // ratchet is off, so all ratchet touch points below no-op cheaply.
  const ratchetIo = state.ratchet?.enabled ? makeWorkspaceRatchetIo(options.cwdOverride) : null;

  // Scratch cleanup (#387): which files are untracked before the run touches anything.
  await captureScratchBaseline(state, options.cwdOverride);

  // Start from a clean compression cache. The teardown `finally` also clears
  // it, but clearing here guarantees a fresh slate even if a prior run's
  // teardown was skipped (e.g. a synchronous throw before its finally ran),
  // so a stale cached compression can never leak into this run.
  clearCompressionCache();

  // Steer-queue interrupt wiring. When a steer of
  // urgency `interrupt` is enqueued during an active stream, we need
  // to abort just the current turn — not the whole run — so the next
  // iteration picks up after draining. Strategy: each iteration owns
  // an inner `turnController` whose signal is passed to streamOneTurn.
  // The outer signal (user "Stop" button) is mirrored onto the inner
  // per iteration. A single queue subscription fires for the lifetime
  // of the loop and aborts the currently-active turnController when
  // hasInterrupt() becomes true.
  let currentTurnController: AbortController | null = null;
  const disposeSteerListener =
    options.steerQueue?.onChange(() => {
      if (!options.steerQueue?.hasInterrupt()) return;
      const tc = currentTurnController;
      if (!tc || tc.signal.aborted) return;
      tc.abort();
      state.logger?.info('Steer queue: interrupt-urgency steer aborted in-flight stream');
    }) ?? (() => {});

  // Build the policy hook bus. The built-in hooks ship by default
  // (see defaultPolicyHooks: autoFix → isolateRewrite → unappliedEdit →
  // stubValidator → actionReprompt → completionGate); regression guards defined in `sidecar.regressionGuards`
  // register next if the workspace-trust prompt is accepted; then
  // options.extraPolicyHooks; SDK-registered hooks register last and see
  // every earlier hook's mutations.
  const hookBus = new HookBus();
  hookBus.registerAll(defaultPolicyHooks());
  const regressionGuardHooks = await buildRegressionGuardHooks();
  if (regressionGuardHooks.length > 0) {
    hookBus.registerAll(regressionGuardHooks);
  }
  if (options.extraPolicyHooks) {
    hookBus.registerAll(options.extraPolicyHooks);
  }
  const sdkRegisteredHooks = getSdkHooks();
  if (sdkRegisteredHooks.length > 0) {
    hookBus.registerAll(sdkRegisteredHooks);
  }

  try {
    while (state.iteration < state.maxIterations) {
      state.iteration++;
      if (signal.aborted) {
        state.logger?.logAborted();
        state.termination = 'aborted';
        break;
      }

      // Drain any pending user steers at the iteration boundary (v0.65
      // chunk 3.2). Pushes a single coalesced user message so the
      // upcoming streamOneTurn call sees the new intent. No-op when
      // steerQueue is unset or empty.
      await drainSteerQueueAtBoundary(state, options.steerQueue, signal, callbacks, {
        coalesceWindowMs: state.config.steerQueueCoalesceWindowMs,
      });

      // beforeIteration phase. No built-in hook implements it; this call
      // exists so SDK/extra hooks that do are actually invoked — the phase
      // is part of the documented PolicyHook surface.
      await hookBus.runBefore(state, {
        client,
        config: state.config,
        options,
        signal,
        callbacks,
        runId: state.runId,
      });

      // Pre-turn budget compression. Returns 'exhausted' when
      // compaction couldn't bring us below the hard ceiling.
      const compressionOutcome = await applyBudgetCompression(client, state, callbacks, signal);
      if (signal.aborted) {
        state.termination = 'aborted';
        break;
      }
      if (compressionOutcome === 'exhausted') {
        state.termination = 'out-of-resources';
        const estimatedTokens = projectedPromptTokens(state);
        state.logger?.warn(
          `Token budget exceeded after compaction: ~${estimatedTokens} tokens > ${state.maxTokens} limit`,
        );
        callbacks.onText(`\n\n⚠️ Agent stopped: token budget exceeded (~${estimatedTokens} tokens).`);
        break;
      }

      state.logger?.logIteration(state.iteration, state.maxIterations);

      notifyIterationStart(state, state.config, callbacks);
      maybeEmitProgressSummary(state, callbacks);
      if (await shouldStopAtCheckpoint(state, callbacks)) {
        state.termination = 'aborted';
        break;
      }

      // Architect / Editor model split. No-op when sidecar.editorModel is
      // blank (the default). When set, planning turns use sidecar.model and
      // tool-execution turns use editorModel — reducing cost on long runs.
      // Runs before role-based routing so custom rules can still override.
      applyArchitectEditorSplit(client, state.messages, state.config.model, state.config.editorModel);

      // Role-Based Model Routing. No-op when no router is
      // attached to the client (the default) — preserves legacy
      // static-model dispatch without branching at the call site.
      applyAgentLoopRouting(client, state, {
        modelRoutingVisibleSwaps: state.config.modelRoutingVisibleSwaps,
        modelRoutingDryRun: state.config.modelRoutingDryRun,
      });

      // Per-turn AbortController linked to the outer signal. Lets an
      // `interrupt`-urgency steer abort just the current stream (next
      // iteration drains + resumes) without terminating the whole run.
      // When the outer signal fires (user "Stop" button) we mirror it
      // onto the inner so streamOneTurn sees the abort uniformly.
      const turnController = new AbortController();
      currentTurnController = turnController;
      const mirrorAbort = () => turnController.abort();
      if (signal.aborted) {
        turnController.abort();
      } else {
        signal.addEventListener('abort', mirrorAbort, { once: true });
      }

      // Stream the next turn. streamOneTurn handles the per-event
      // timeout, abort, and the full event-type switch;
      // resolveTurnContent runs post-stream cleanup (strip repeated
      // paragraphs, parse text tool calls).
      const requestTimeoutMs = state.config.requestTimeout * 1000;
      // Context-adaptive first-token timeout: configured value is a floor; large
      // contexts add prefill headroom so a real-repo prefill isn't aborted and
      // mislabeled a capability failure. See firstTokenTimeout.ts.
      const inputTokens = projectedPromptTokens(state);
      const firstTokenTimeoutMs = firstTokenTimeoutMsFor(state.config.firstTokenTimeout * 1000, inputTokens);
      let rawTurn;
      try {
        // Retry the whole turn on a TRANSIENT network failure (mid-stream drop /
        // connection reset). streamOneTurn returns the fully-assembled turn and
        // nothing is committed to loop state until after it succeeds, so
        // re-issuing is safe — a flaky remote endpoint no longer zeroes the run
        // over one dropped connection. Aborts and HTTP errors are not retried.
        let streamAttempt = 0;
        let parseRetries = 0;
        // A failed attempt's streamed text already went into totalChars; the
        // retry streams the turn again, so it must not be counted twice.
        const charsBeforeTurn = state.totalChars;
        for (;;) {
          try {
            rawTurn = await streamOneTurn(
              client,
              state,
              turnController.signal,
              callbacks,
              requestTimeoutMs,
              firstTokenTimeoutMs,
            );
            break;
          } catch (streamErr) {
            const parseDetail = toolCallParseErrorDetail(streamErr);
            const unoffered = parseDetail ? null : unofferedToolName(streamErr);
            if (
              (parseDetail || unoffered) &&
              parseRetries < MAX_TOOL_CALL_PARSE_RETRIES &&
              !signal.aborted &&
              !turnController.signal.aborted
            ) {
              parseRetries++;
              state.totalChars = charsBeforeTurn;
              if (unoffered) {
                state.logger?.warn(
                  `Backend rejected a call to the unoffered tool '${quotedToolName(unoffered)}' — re-asking ${parseRetries}/${MAX_TOOL_CALL_PARSE_RETRIES}`,
                );
                callbacks.onText(
                  `\n\n⚠️ The model called '${quotedToolName(unoffered)}', which this session does not offer — asking it to use ` +
                    `another tool (${parseRetries}/${MAX_TOOL_CALL_PARSE_RETRIES}); any partial response above is discarded...\n`,
                );
                pushUnofferedToolNudge(state, unoffered);
              } else {
                state.logger?.warn(
                  `Backend could not parse the model's tool call (${parseDetail}) — re-asking ${parseRetries}/${MAX_TOOL_CALL_PARSE_RETRIES}`,
                );
                callbacks.onText(
                  `\n\n⚠️ The model wrote a tool call that could not be parsed — asking it to send it again ` +
                    `(${parseRetries}/${MAX_TOOL_CALL_PARSE_RETRIES}); any partial response above is discarded...\n`,
                );
                pushToolCallParseNudge(state, parseDetail!);
              }
              continue;
            }
            if (
              signal.aborted ||
              turnController.signal.aborted ||
              streamAttempt >= MAX_TURN_STREAM_RETRIES ||
              !isTransientNetworkError(streamErr)
            ) {
              throw streamErr;
            }
            streamAttempt++;
            state.totalChars = charsBeforeTurn;
            const detail = streamErr instanceof Error ? streamErr.message : String(streamErr);
            state.logger?.warn(
              `Turn request failed transiently (${detail}) — retry ${streamAttempt}/${MAX_TURN_STREAM_RETRIES}`,
            );
            // Anything the failed attempt already streamed stays on screen and
            // is NOT kept; say so, since the retry streams the turn again.
            callbacks.onText(
              `\n\n⚠️ Network hiccup — retrying request (${streamAttempt}/${MAX_TURN_STREAM_RETRIES}); ` +
                `any partial response above is discarded...\n`,
            );
            // Stop during the backoff ends the run now, not after the wait.
            if (turnController.signal.aborted) throw streamErr;
            await new Promise<void>((resolve) => {
              const timer = setTimeout(done, 1500 * streamAttempt);
              function done() {
                clearTimeout(timer);
                turnController.signal.removeEventListener('abort', done);
                resolve();
              }
              turnController.signal.addEventListener('abort', done, { once: true });
            });
            if (turnController.signal.aborted) throw streamErr;
          }
        }
      } finally {
        signal.removeEventListener('abort', mirrorAbort);
        // Keep currentTurnController alive through dispatch so a steer
        // interrupt fired during tool execution can still abort it.
        // The outer finally (loop exit) handles the final null-out.
      }

      if (rawTurn.terminated === 'timeout') {
        const msg =
          `Request timed out waiting for the model. ` +
          `The model may be loading or the prompt may be too large. ` +
          `You can increase sidecar.firstTokenTimeout (first token) or sidecar.requestTimeout (between tokens) in settings.`;
        state.logger?.warn(msg);
        callbacks.onText(`\n\n⚠️ ${msg}\n`);
        state.termination = 'out-of-resources';
        break;
      }
      if (rawTurn.terminated === 'aborted') {
        // Distinguish a real user-stop (outer signal fired) from a
        // steer-driven interrupt (outer still live, inner was aborted
        // by the queue listener). On interrupt: continue the loop so
        // the next iteration drains the queued steer and re-streams.
        if (signal.aborted) {
          // Surface any tool calls that were queued but never executed so the
          // user knows what the agent was about to do when they stopped it.
          if (rawTurn.pendingToolUses.length > 0) {
            const names = rawTurn.pendingToolUses.map((tu) => `\`${tu.name}\``).join(', ');
            callbacks.onText(`\n⚠️ Stopped — cancelled in-flight: ${names}\n`);
          }
          state.termination = 'aborted';
          break;
        }
        if (options.steerQueue && options.steerQueue.size() > 0) {
          state.logger?.info('Turn aborted by steer interrupt — continuing to next iteration');
          continue;
        }
        state.termination = 'aborted';
        break;
      }

      const resolved = resolveTurnContent(rawTurn, state, callbacks);
      // A code block printed with no tool call becomes write_file only when
      // it is not already in the file (fenceWrite.ts).
      await applyFenceWrite(resolved, state, callbacks, makeWorkspaceRatchetIo(state.cwdOverride).read);
      const { fullText, pendingToolUses } = resolved;

      // A call from a turn that did not finish never runs -- and is never
      // "repaired" into a shorter complete one (#164 ML-15). Judged on the raw
      // stop reason: resolveTurnContent rewrites it to 'tool_use' once it
      // parses a text-form call.
      const withheld = withholdUnfinishedToolCalls(pendingToolUses, rawTurn.stopReason);
      if (withheld > 0) {
        state.logger?.warn(
          `Withheld ${withheld} tool call${withheld === 1 ? '' : 's'} from an unfinished turn (stop: ${rawTurn.stopReason})`,
        );
      }

      // Phase 1: constrained-decoding repair of malformed tool calls — at the
      // action boundary, before dispatch. Heuristic JSON repair first, then a
      // schema-constrained regeneration. Recovers calls that would otherwise
      // error/drop, instead of burning a whole retry turn.
      const malformedCount = pendingToolUses.filter(
        (tu) => tu._malformedInputRaw !== undefined && tu._withheldReason === undefined,
      ).length;
      if (malformedCount > 0) {
        try {
          const fixed = await repairMalformedToolUses(pendingToolUses, {
            client,
            model: state.modelOverride,
            signal,
            schemaFor: (name) =>
              state.tools.find((t) => t.name === name)?.input_schema as Record<string, unknown> | undefined,
            logger: state.logger,
          });
          callbacks.onMalformedToolCalls?.(malformedCount, fixed); // F2 — schema-validity + repair rate
          state.unrepairedMalformedCalls += malformedCount - fixed; // F1 — syntactic-failure signal
          if (fixed > 0) callbacks.onText?.(`\n\n🔧 Repaired ${fixed} malformed tool call${fixed === 1 ? '' : 's'}.\n`);
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') throw err;
          state.unrepairedMalformedCalls += malformedCount; // repair threw — none recovered
        }
      }

      // No tools this turn — handle the empty-response branch. Runs
      // the text-tool-attempt heuristic (to record a tool failure on
      // models that tried and failed to call tools) and then gives
      // the completion gate a chance to inject a verification
      // reprompt. If the gate fires, continue the loop; otherwise
      // this is a natural termination.
      if (pendingToolUses.length === 0) {
        // Degenerate output (token salad) must never stand as a final
        // answer — observed live: a stream of reserved-token literals was
        // accepted as 'done' at iteration 2. Discard the turn (the garbage
        // never enters message history) and retry once with an explicit
        // continue instruction; a second occurrence ends the run labeled
        // 'stuck' instead of returning garbage to the user.
        if (fullText && isDegenerateText(fullText)) {
          state.degenerateTurns += 1;
          if (state.degenerateTurns <= 1) {
            state.logger?.warn('Degenerate model output discarded — retrying');
            callbacks.onText('\n\n⚠️ Discarded corrupted model output — retrying.\n');
            injectNudge(state, 'degenerate-output', [
              {
                type: 'text' as const,
                text: 'Your previous output was corrupted (repeated or invalid tokens) and has been discarded. Continue the task from the previous step.',
              },
            ]);
            continue;
          }
          state.logger?.warn('Degenerate model output recurred — terminating run');
          callbacks.onText('\n\n⚠️ Model output degenerated twice — stopping.\n');
          state.termination = 'stuck';
          break;
        }

        // Reasoning with no reply and no tool call (#506). The thinking was
        // held back from the reply (streamTurn.ts shouldHoldBackThinking), so
        // it never enters the history; tell the model nothing ran and ask it
        // to act. Checked before the output-limit branch: that one asks the
        // model to continue text it can no longer see. Bounded by
        // MAX_THINKING_ONLY_REPROMPTS -- after that the thinking is promoted.
        if (!fullText.trim() && rawTurn.heldBackThinkingChars !== undefined) {
          state.thinkingOnlyReprompts += 1;
          state.logger?.info(
            `Thinking-only turn (${rawTurn.heldBackThinkingChars} chars, no reply, no tool call) — re-prompting to act`,
          );
          callbacks.onText('\n\n⚙️ The model reasoned but took no action — re-prompting...\n');
          injectNudge(state, 'thinking-only', [
            {
              type: 'text' as const,
              text:
                '[No action taken] Your last turn was reasoning only: it ended without a reply or a tool call, ' +
                'so nothing ran and no file changed. If you know the next step, take it now with a tool call ' +
                '(edit_file for a change of a few lines), and keep your reasoning short. If the task is ' +
                'finished, give your final answer as plain text.',
            },
          ]);
          continue;
        }

        // Cut off at the output limit. Every backend reports it (Ollama's
        // `length` is mapped to max_tokens), but nothing acted on it: a
        // reasoning model stopped mid-thought, or an answer stopped mid-
        // sentence, ended the run as if finished. Keep what was written and
        // ask the model to carry on -- at most twice, so a model that cannot
        // fit its answer in the cap is not looped forever. (A tool call cut
        // off mid-JSON does not land here: it is dispatched withheld, and its
        // error result tells the model to re-issue it -- see
        // withheldToolCalls.ts.)
        if (resolved.stopReason === 'max_tokens' && state.truncatedTurnContinues < 2) {
          state.truncatedTurnContinues += 1;
          if (fullText.trim()) pushAssistantMessage(state, fullText, []);
          state.logger?.warn('Turn hit the output limit — asking the model to continue');
          callbacks.onText('\n\n⚙️ Response reached the output limit — asking the model to continue...\n');
          injectNudge(state, 'output-limit', [
            {
              type: 'text' as const,
              text:
                '[Output limit] Your previous response was cut off at the output-token limit before it finished. ' +
                'Continue from exactly where it stopped, without repeating what you already wrote. Keep your ' +
                'reasoning short and act; if you were writing a large file, write it in smaller parts.',
            },
          ]);
          continue;
        }

        // A turn with NO text and NO tool calls is silence, not an answer.
        // Three models ended runs this way in the 2026-08 sweep, always right
        // after a successful read (granite stub-validator-forces-real-impl at
        // 2 iterations and thinking-aliased-mutation at 4, both runs,
        // deterministic; ministral fix-missing-await at 2): the run recorded
        // 'natural' completion with nothing on disk and no reply. One bounded
        // reprompt; recurring silence still ends the run so a model that
        // cannot continue is not looped forever.
        if (!fullText.trim() && state.emptyTurnReprompts < 1) {
          state.emptyTurnReprompts += 1;
          state.logger?.info('Empty turn (no text, no tool calls) — injecting continue reprompt');
          callbacks.onText('\n\n⚙️ Empty model turn — re-prompting to continue...\n');
          injectNudge(state, 'empty-response', [
            {
              type: 'text' as const,
              text:
                '[Empty response] Your last turn contained no answer and no tool call. Continue the task: ' +
                'take the next action with a tool call, or state your final answer as plain text.',
            },
          ]);
          continue;
        }

        // The text is a real answer — record it. Without this a text-only
        // turn (the normal end of every Q&A run) never entered history: the
        // next prompt arrived after an apparently UNANSWERED one, so the
        // model answered the old question again before the new one. It also
        // lets reprompts below ("your last response was text only…") and
        // plan revision refer to text the model can actually see.
        if (fullText.trim()) pushAssistantMessage(state, fullText, []);

        // ask_user is the only tool available in plan mode. A text-only
        // response — on any iteration — means the model has finished
        // asking questions and is presenting its plan.
        if (options.approvalMode === 'plan' && fullText) {
          callbacks.onPlanGenerated?.(fullText);
          state.termination = 'natural';
          break;
        }

        if (state.tools.length > 0 && fullText) {
          const looksLikeToolAttempt =
            fullText.includes('<function=') ||
            fullText.includes('<tool_call>') ||
            (fullText.includes('"name"') && (fullText.includes('"arguments"') || fullText.includes('"parameters"')));
          if (looksLikeToolAttempt) {
            recordToolFailure(client.getModel());
          }
        }

        // Empty-response phase: the model produced no tool calls this
        // turn. Any hook that implements onEmptyResponse gets a chance
        // to inject a reprompt and keep the loop running (the completion
        // gate is the built-in that does this). If nothing mutates, we
        // break out of the loop.
        const emptyCtx: HookContext = {
          client,
          config: state.config,
          options,
          signal,
          callbacks,
          runId: state.runId,
          pendingToolUses: [],
          fullText,
        };
        const emptyMutated = await hookBus.runEmptyResponse(state, emptyCtx);
        // A Stop that lands during a gate's check (the syntax gate's parse can
        // take seconds) is an abort, not a natural finish: a natural finish
        // runs the ratchet, which may revert files a Stop must leave alone (#561).
        if (signal.aborted) {
          state.termination = 'aborted';
          break;
        }
        if (emptyMutated) {
          // A scaffold reprompt fired (completion gate). Arm the keep-best
          // ratchet at this boundary if it hasn't been — everything the model
          // does in response is scaffold-driven and subject to revert.
          // EXCEPT the plan-incomplete reprompt: finishing the remaining plan
          // steps is the user's PRIMARY work, not scaffold tail — arming there
          // put a completed file-creation run's output under revert (observed
          // live: granite finished all 10 steps post-reprompt and the ratchet
          // deleted DONE.md as "unproven growth").
          if (ratchetIo && !state.gateState.lastInjectionWasPrimaryWork) {
            await captureScaffoldBoundary(state, ratchetIo);
          }
          continue;
        }

        // Nothing more to do and no hook kept the loop alive — the model
        // declared itself done. Mark natural completion; the completion gate
        // (a runEmptyResponse hook) would have mutated above if it still had
        // budget, so reaching here means verification is as complete as the
        // gate could make it.
        state.termination = 'natural';
        if (rawTurn.promotedThinkingChars !== undefined) {
          state.endedOnPromotedThinking = true;
          state.logger?.info(
            `Run ended on promoted thinking (${rawTurn.promotedThinkingChars} chars), not a written answer`,
          );
        }
        break;
      }

      // A tool call is action, so the thinking-only re-prompts start over: the
      // limit bounds reasoning in a row, not over the whole run (#666).
      state.thinkingOnlyReprompts = 0;

      // Model used tools successfully — reset any failure tracking.
      recordToolSuccess(client.getModel());

      // Per-iteration burst cap + cycle detection. Each returns
      // `true` when the loop should terminate and is responsible for
      // its own user-visible onText notification.
      //
      // Diagnostic escape hatch (SIDECAR_DISABLE_CYCLE_DETECTION): for
      // cataloging runs we want to observe the model's RAW behavior — the full
      // thrash trajectory — instead of bailing early. The max-iteration cap
      // still bounds the run, so this never loops forever, and budget
      // enforcement (stopForSpentBudget, below) stays on (#510).
      const cycleDetectionOff = process.env.SIDECAR_DISABLE_CYCLE_DETECTION === 'true';
      if (!cycleDetectionOff && exceedsBurstCap(pendingToolUses, state, callbacks)) {
        state.termination = 'stuck';
        break;
      }
      // Remove blocked circular rewrites (content byte-identical to a prior
      // write this run) from what cycle detection counts — the write_file
      // executor soft-blocks them, so they shouldn't bail the whole run.
      // Dispatch still sees the full list so the blocked write returns its
      // soft-block result. Bounded per file; once the budget is spent the
      // circular write is left in and cycle detection bails the stuck loop.
      const forCycleDetection = excludeBlockedCircularRewrites(pendingToolUses, state, callbacks);
      // If a pending write will be soft-blocked by the executor (verify-before-
      // rewrite or enforce-edit), defer the cycle bail this turn so dispatch runs
      // and the block + escalation reach the model instead of the run dying with
      // zero feedback. Bounded per file.
      const deferForBlockedWrite = shouldDeferBailForBlockedWrite(pendingToolUses, state, callbacks);
      // Budget enforcement runs with cycle detection on or off (#510): a spent
      // budget is a hard limit, not a cycle heuristic, and nothing in a turn of
      // refused calls runs. It may ask for the #222 nudge instead, and then the
      // cycle passes are skipped this turn: the nudge replaces the turn.
      const budgetStop = stopForSpentBudget(pendingToolUses, state, callbacks);
      if (
        budgetStop ||
        (!cycleDetectionOff &&
          !state.pendingCycleNudge &&
          !deferForBlockedWrite &&
          forCycleDetection.length > 0 &&
          detectCycleAndBail(forCycleDetection, state, callbacks))
      ) {
        // Last-chance syntax rescue before the bail is final. A stuck loop with
        // a broken EDITED file on disk (e.g. a shell `sed` or a write the
        // edit-time guard couldn't cover) gets the concrete parse error as a
        // directed, cycle-breaking task instead of silently shipping the broken
        // file — the exact gap the completion gate leaves on the non-clean-finish
        // path. Bounded by MAX_SYNTAX_GATE_INJECTIONS, so a model that cannot fix
        // it still terminates. Dropping this turn's (thrashing) tool calls is the
        // same as a normal bail — no assistant message is pushed here, so there
        // is no unmatched tool_use; the injected reprompt replaces them.
        const rescue = await maybeInjectSyntaxGate(state, state.config, signal, callbacks);
        if (rescue === 'injected') continue;
        state.termination = 'stuck';
        break;
      }
      // #222: cycle detection held back a stop for a read-only loop before any
      // edit and asked for one nudge instead. Same shape as the syntax rescue
      // above: this turn's repeated calls are dropped (no assistant message, so
      // no unmatched tool_use) and the nudge replaces them. If the model repeats
      // again, the repeats are still in the window and the next turn stops.
      if (state.pendingCycleNudge) {
        const nudge = state.pendingCycleNudge;
        state.pendingCycleNudge = undefined;
        callbacks.onText('\n\n🔁 Same lookup repeated with the same result — asking the agent to act on it...\n');
        injectNudge(state, 'cycle-nudge', nudge);
        continue;
      }

      // An update_plan-only turn is bookkeeping the harness itself demanded —
      // it must not consume the iteration budget. Measured on granite4.1:3b
      // (a strictly one-tool-call-per-turn model): 6 solo update_plan turns
      // burned a quarter of the 24-iteration budget and the run died one file
      // short at the cap; the "bundle with real work" instruction cannot land
      // on models that never emit multi-call turns. Bounded by MAX_PLAN_STEPS
      // free turns per run so an update_plan spam loop still terminates
      // (cycle detection catches identical repeats well before that).
      if (isPlanOnlyTurn(pendingToolUses) && state.freePlanTurns < MAX_PLAN_STEPS) {
        state.freePlanTurns++;
        state.iteration--;
      }

      // Append the assistant message to history.
      pushAssistantMessage(state, fullText, pendingToolUses);
      if (fullText) callbacks.onAssistantText?.(fullText, state.iteration);

      // Re-check abort between streaming and tool dispatch. The outer
      // loop only checks at iteration start, so a Stop fired during
      // streaming would otherwise still execute all queued tools.
      if (signal.aborted) {
        state.termination = 'aborted';
        break;
      }

      // Dispatch every tool_use. For pure-write turns with fanout
      // ≥ multiFileEditsMinFilesForPlan the dispatcher inserts an
      // Edit Plan pass first and then walks the
      // resulting DAG with bounded parallelism. Otherwise delegates
      // to the legacy executeToolUses. Either way results are
      // aligned 1:1 with pendingToolUses.
      // Combine outer + inner signals: dispatch respects both a full
      // user "Stop" and a steer-interrupt that fired after streaming.
      const dispatchSignal = combineSignals(signal, turnController.signal);

      // Keep-best ratchet: baseline the pre-edit content of every file this
      // turn is about to write, so a scaffold-tail change can be reverted
      // precisely (delete if created this run, restore original otherwise).
      if (ratchetIo) await captureRatchetOriginals(state, pendingToolUses, ratchetIo);

      // A shell command can edit files too (#247). Snapshot the working tree
      // around any batch that runs one; a change counts as a mutation below.
      const treeRoot = shellRoot(state.cwdOverride);
      const runsShell = pendingToolUses.some((t) => t.name === 'run_command');
      const treeBefore = runsShell ? await workingTreeSignature(treeRoot) : null;
      // Outside a git repository the tree can't be compared, so a shell command
      // may have changed files unseen (#297: `sed -i` renames in the eval's
      // non-git fixtures). Nothing may then claim "no file has been changed".
      if (runsShell && treeBefore === null) state.shellRanUnchecked = true;

      const toolResults = await dispatchPendingToolUses(
        state,
        pendingToolUses,
        client,
        options,
        callbacks,
        dispatchSignal,
        state.config,
      );

      // Reset the verify-before-rewrite counter for any file this turn actually
      // verified (get_diagnostics / a run or test referencing it), so a model
      // that checks its work between rewrites is never soft-blocked.
      resetVerifyCountersForVerifications(pendingToolUses, state);

      // Record files successfully edited via edit_file so write_file blocks a
      // full rewrite that would clobber those targeted fixes.
      recordSuccessfulEdits(pendingToolUses, state);
      // Scratch cleanup only considers files this run's own tools wrote or named (#418).
      noteScratchToolCalls(state, pendingToolUses);
      // Any write that changed a file invalidates every cached shell result: a
      // command that was a no-op repeat a moment ago may now produce something
      // new. A no-op edit is not a change (#361).
      for (const tu of pendingToolUses) {
        if (changedFiles(state.toolOutcomes.get(tu.id)).length > 0) state.fileMutations++;
      }
      if (treeBefore !== null) {
        const treeAfter = await workingTreeSignature(treeRoot);
        if (treeAfter !== null && treeAfter !== treeBefore) {
          // One more for the batch, even if a file tool in it already counted:
          // the count means "something changed", and an extra step is harmless.
          state.fileMutations++;
          state.logger?.info('Working tree changed across a shell command; counted as a file mutation (#247)');
        }
      }

      // A deleted file is a clean slate — clear its rewrite-thrash tracking so a
      // delete-then-recreate (the natural "start this file over" move) isn't
      // blocked by the enforce-edit lock left over from before the delete.
      clearTrackingForDeletedFiles(pendingToolUses, state);

      // Capture the latest failing verification output, then — if the model just
      // looped on an enforce-blocked rewrite — escalate with a strong "edit, don't
      // rewrite" reprompt that surfaces that failure inline so it sees what to fix.
      captureLastFailureOutput(pendingToolUses, toolResults, state);
      // The steers below push a user message, but this turn's tool results are
      // not in history yet. Left where they land, the history reads
      // [assistant tool_use] [user steer] [user tool_result]: OpenAI-compatible
      // servers reject that with a 400 (and every later request with it), and
      // Anthropic gets "result unavailable" repairs. They are lifted out here
      // and re-appended after the results, where afterToolResults hooks put theirs.
      const steersFrom = state.messages.length;
      maybeEscalateBlockedRewrite(pendingToolUses, toolResults, state, callbacks);

      // The mirror: if edit_file keeps FAILING on a file (weak model echoing
      // existing content into the insert fields, never producing the delta),
      // steer it to rewrite the whole file with write_file — the shape it can do.
      maybeSteerEditToWrite(pendingToolUses, toolResults, state, callbacks);

      // If the model keeps trying to rewrite an enforce-locked file and ignores
      // the escalation, release the lock after a few blocks so a rewrite-oriented
      // model can rewrite instead of being trapped into a bail.
      maybeReleaseEnforceLock(pendingToolUses, toolResults, state, callbacks);
      const steers = state.messages.splice(steersFrom);

      // This run's own counts for the failure bucket and suggestions (#567).
      recordRunToolResults(state, pendingToolUses, toolResults);

      // Emit structured audit record per tool call.
      if (state.logger) {
        for (let i = 0; i < pendingToolUses.length; i++) {
          const outcome = toolResults[i]?.is_error ? 'error' : 'ok';
          state.logger.logToolAudit(state.runId, pendingToolUses[i].name, outcome);
        }
      }

      // Cap tool results before accounting so totalChars reflects what
      // the model will actually see. Without this a single broad grep
      // (e.g. "grep client") can return hundreds of KB and exhaust
      // the token budget even in a fresh conversation, because the raw
      // size is counted even though the backend truncates it anyway.
      // run_command is exempt from the pruner's dedup (nondeterministicOutput),
      // which is correct per-tool but wrong per-invocation: an identical command
      // with no write since it last ran cannot have new output. Collapse those
      // to a pointer before capping, so the duplicate never reaches totalChars.
      const { results: dedupedResults, collapsed } = collapseRepeatedCommandResults(
        toolResults,
        pendingToolUses,
        state.commandRuns,
        state.fileMutations,
        state.iteration,
      );
      for (const cmd of collapsed) {
        state.logger?.info(`Collapsed repeated command (no writes since): ${cmd.slice(0, 120)}`);
      }

      const cappedResults = state.config.promptPruningEnabled
        ? capToolResults(dedupedResults, pendingToolUses, state.config.promptPruningMaxToolResultTokens)
        : dedupedResults;

      // Prompt-injection guard (§4): fence tool output that carries injection
      // attempts as untrusted data before it reaches the model. Runs after
      // capping so the fence boundary survives truncation.
      const guarded = guardToolResults(cappedResults, pendingToolUses, state.config.injectionGuardEnabled);
      if (guarded.findings.length > 0) {
        for (const f of guarded.findings) {
          state.logger?.warn(`Prompt-injection guard: fenced ${f.tool} output — ${f.categories.join(', ')}`);
        }
        const summary = guarded.findings.map((f) => `${f.tool} (${f.categories.join(', ')})`).join('; ');
        callbacks.onText(`\n\n🛡️ Prompt-injection guard: fenced untrusted content as data — ${summary}\n`);
      }
      // Tell the model how much of the run is left, at a few thresholds (#631).
      const storedResults = state.config.runStatusNotesEnabled
        ? withRunStatusNote(state, guarded.results, options.deadlineAt)
        : guarded.results;

      // Token accounting and history append for the tool results.
      accountToolTokens(state, pendingToolUses, storedResults);
      pushToolResultsMessage(state, storedResults);
      state.messages.push(...steers);

      // Proactive compression after adding tool results so the next
      // iteration doesn't open over budget.
      maybeCompressPostTool(state);

      // afterToolResults phase: the built-ins implementing it fire in
      // registration order (autoFix → isolateRewrite → unappliedEdit →
      // stubValidator → completionGate tool tracking; the reprompt/gate checks
      // fire in onEmptyResponse instead). Any user-supplied extraPolicyHooks and
      // SDK hooks run after the built-ins. Each hook may push a synthetic user message asking
      // the agent to do more work before ending the turn — the return
      // value is currently informational only, because the loop
      // continues iterating regardless (the tool call sequence is what
      // decides termination via the empty-response branch above).
      const afterCtx: HookContext = {
        client,
        config: state.config,
        options,
        signal,
        callbacks,
        runId: state.runId,
        pendingToolUses,
        toolResults,
        fullText,
      };
      await hookBus.runAfter(state, afterCtx);

      // Continue the loop — model will respond to tool results.
    }
    // Fell out of the while via the iteration-cap condition (every break that
    // reached here set its own reason; an unset reason means the counter ran
    // out). F1 classifies this as a `timeout` bucket.
    state.termination ??= 'max-iterations';
  } catch (err) {
    if (err instanceof PolicyEnforcementError) {
      const msg =
        `\n\n⛔ Agent stopped: policy enforcement failure in hook '${err.hookName}' (${err.phase}).\n` +
        `${err.message}\n\nFix or remove the failing hook before continuing.`;
      state.logger?.error(`policy-enforcement-failure: ${err.message}`);
      callbacks.onText(msg);
      // Do not re-throw — finalize() below fires onDone and flushes cleanly.
    } else {
      // Stash completed iterations before rethrowing so the caller can
      // persist whatever the agent produced before the error hit.
      if (err instanceof Error) {
        (err as Error & { partialMessages?: ChatMessage[] }).partialMessages = [...state.messages];
      }
      // Record why the run ended, so finalize's failure bucket says so instead
      // of falling through to bad-reasoning (#271): a 502 is not the model's
      // reasoning. A reason set before the throw (an abort) is kept.
      if (state.termination === undefined) {
        const aborted = err instanceof Error && err.name === 'AbortError';
        state.termination = aborted ? 'aborted' : 'error';
        if (!aborted) state.terminationError = err instanceof Error ? err.message : String(err);
      }
      // A harness timer that fires mid-request (#511), or a backend error such
      // as a 502 (#561), ends the run here, not at the cleanup below, so its
      // scratch files would otherwise ship in the diff.
      if (shouldCleanScratchAtTermination(state, options)) {
        await cleanupScratchAtTermination(state, options.cwdOverride, callbacks);
      }
      // Fire onDone/flush before propagating — without this, the UI
      // spinner stays active forever when the loop throws.
      finalize(state, callbacks);
      throw err;
    }
  } finally {
    // onTermination phase — runs once regardless of break reason, per the
    // documented PolicyHook surface. Never throws (per-hook errors are
    // caught and logged by the bus).
    await hookBus.runTermination(state, {
      client,
      config: state.config,
      options,
      signal,
      callbacks,
      runId: state.runId,
    });
    disposeSteerListener();
    currentTurnController = null;
    clearCompressionCache();
    // Restore the client to the user's configured model so subsequent
    // non-agent requests (chat, completions) aren't left on editorModel.
    if (state.config.editorModel) {
      client.updateModel(state.config.model);
    }
  }

  // Answer-forcing: the loop hit the iteration cap or a stuck-loop bail without
  // the model voluntarily answering. Run one tools-disabled synthesis turn so
  // the user gets an answer from the data already gathered instead of a wall of
  // tool-call JSON. No-op on natural/aborted/out-of-resources termination.
  await maybeForceFinalAnswer(state, client, callbacks, signal);

  // Keep-best ratchet: at natural completion, revert scaffold-driven changes
  // that regressed a test signal or ballooned the patch with no gain. Skipped
  // on user-abort (the user stopped deliberately — don't touch their files) and
  // when the ratchet never armed (scaffolding drove no extra work).
  if (ratchetIo && state.termination !== 'aborted') {
    await evaluateRatchetAtTermination(state, ratchetIo, callbacks);
  }

  // Scratch cleanup (#387): move the reproduction and check scripts the run
  // left behind out of the workspace. After the ratchet, which may already have
  // removed files the scaffold tail created. Skipped on user-abort, like the
  // ratchet, unless the caller's aborts are its own timer (#511).
  if (shouldCleanScratchAtTermination(state, options)) {
    await cleanupScratchAtTermination(state, options.cwdOverride, callbacks);
  }

  return finalize(state, callbacks);
}
