import type { ChatMessage, ToolDefinition } from '../../ollama/types.js';
import type { CommandRunRecord } from './commandDedup.js';
import type { ToolOutcome } from '../tools/toolOutcome.js';
import type { RecordedEdit } from '../tools/shared.js';
import { LOCAL_CONTEXT_CAP, DEFAULT_MAX_ITERATIONS } from '../../config/constants.js';
import { getContentLength } from '../../ollama/types.js';
import type { ApprovalMode } from '../executor.js';
import type { AgentLogger } from '../logger.js';
import type { ChangeLog } from '../changelog.js';
import type { MCPManager } from '../mcpManager.js';
import { createGateState, lastUserText } from '../completionGate.js';
import { initRatchetRunState } from './keepBestRatchetWiring.js';
import { initScratchRunState } from './scratchCleanup.js';
import { lastUserMessageText } from './actionReprompt.js';
import { getToolDefinitionsForTier } from '../tools.js';
import type { AgentOptions } from '../loop.js';
import type { EditPlan } from '../editPlan.js';
import { type SideCarConfig, getConfig } from '../../config/settings.js';
import { EpisodicMemoryStore } from '../episodicMemory.js';
import { toolUseIdsIn } from './toolUseIds.js';

// ---------------------------------------------------------------------------
// Shared mutable + immutable state for runAgentLoop.
//
// Before this extraction, runAgentLoop held about 15 variables in a
// single 770-line closure — message array, iteration counter, char
// total, cycle-detection ring buffer, per-file retry maps, gate
// state, and so on. Every helper we now factor out needs access to
// some subset. Passing 15 params everywhere is painful and fragile;
// passing one `LoopState` by reference is clean and makes the
// dependency graph obvious.
//
// Contract:
//
//   - **Readonly fields** are set once by `initLoopState` and must
//     not be mutated after. Marked `readonly` for documentation and
//     to catch accidental reassignment at compile time.
//
//   - **Mutable fields** are deliberately shared. Helpers may push
//     to `messages`, increment `iteration`, decrement `totalChars`,
//     etc. The convention is: helpers own their subset of fields
//     and don't touch others. For example, `compression.ts` is the
//     only thing that decrements `totalChars` from summarization,
//     and `executeToolUses.ts` is the only thing that bumps it
//     from tool calls.
//
//   - **Sub-state objects** (`gateState`, the retry maps) live on
//     `LoopState` so they flow through helpers without needing
//     separate parameters.
// ---------------------------------------------------------------------------

// The iteration ceiling's default lives in config/constants.ts so the scaffolding
// profile can use it without importing this module; re-exported for callers.
export { DEFAULT_MAX_ITERATIONS };

/** One entry in the normalized-call ring buffer. */
export interface NormalizedEntry {
  /** `tool:primaryResource` — the part that identifies "same operation on same target". */
  sig: string;
  /** Fingerprint of all args except the primary resource. All-unique secondary hashes
   * within a streak means the agent is trying different approaches; a repeat means stuck. */
  secondaryHash: string;
}

export interface LoopState {
  // --- Immutable inputs captured at init ---
  readonly startTime: number;
  readonly runId: string;
  /**
   * The run's working tree when it is not the workspace (Shadow Workspace,
   * fork), from `options.cwdOverride`. Checks that read files from disk must
   * use it: the main tree does not have the run's edits.
   */
  readonly cwdOverride?: string;
  /**
   * What the user asked for in this run: the last real user message the run
   * started with, plus any steers they sent during it. Request-shape checks
   * (action reprompt, fence-write coercion, routing) read this instead of
   * scanning history. Scanning took the loop's own reprompts ("STOP calling
   * write_file…", "You mentioned X but did not read it") for the user's
   * request, and routing took the conversation's FIRST message, which may be
   * an old, unrelated task. Optional so hand-built test states still work;
   * readers fall back to scanning.
   */
  userRequestText?: string;
  /** `options.fileReferenceText`: where file references are read from, when not the request. */
  readonly fileReferenceText?: string;
  /**
   * Config snapshot captured at loop entry from `options.config ?? getConfig()`.
   * Stored here so every submodule reads the same values for the duration of
   * a run and tests can inject a mock config via AgentOptions without stubbing
   * the global.
   */
  readonly config: SideCarConfig;
  /**
   * The iteration ceiling. Set by initLoopState from the caller's value, then,
   * when the caller passed none, replaced ONCE at loop start by the scaffolding
   * tier's default (#237). Not changed after that.
   */
  maxIterations: number;
  readonly maxTokens: number;
  readonly approvalMode: ApprovalMode;
  readonly tools: ToolDefinition[];
  readonly logger: AgentLogger | undefined;
  readonly changelog: ChangeLog | undefined;
  readonly mcpManager: MCPManager | undefined;
  readonly durableMemoryStore: import('../memory/durableMemory.js').DurableMemoryStore | undefined;

  // --- Mutable state across iterations ---
  messages: ChatMessage[];
  iteration: number;
  totalChars: number;

  // F1 failure taxonomy. `termination` is set at each loop-exit point so
  // finalize() can classify the run into a failure bucket. `undefined` means
  // the loop exited via a thrown exception (finalize is called from the catch
  // path before rethrow). `unrepairedMalformedCalls` accumulates tool calls
  // whose arguments never parsed even after constrained-decoding repair.
  // finalize.ts reads both.
  //
  //   natural          — model declared done (or plan presented)
  //   aborted          — user Stop / checkpoint decline
  //   out-of-resources — token budget or request timeout
  //   max-iterations   — the iteration cap was reached
  //   stuck            — burst cap / repeated-action cycle bail
  //   error            — the loop threw (a backend error, mostly); the
  //                      message is in `terminationError` (#271)
  termination?: 'natural' | 'aborted' | 'out-of-resources' | 'max-iterations' | 'stuck' | 'error';
  /** The thrown error's message when `termination` is 'error'. finalize.ts buckets on it. */
  terminationError?: string;
  unrepairedMalformedCalls: number;
  /** Turns whose text was discarded as degenerate (token salad). Bounded retry: 1 retry, then bail. */
  degenerateTurns: number;
  /** update_plan-only turns refunded to the iteration budget (bookkeeping the harness demanded). Capped at MAX_PLAN_STEPS. */
  freePlanTurns: number;
  /**
   * Actual input+output token count from the most recent API usage event.
   * When present, compression checks prefer this over the char-based estimate
   * because it reflects the provider's real tokenization. Reset to undefined
   * after compression fires (since we've modified the message history and the
   * cached count no longer applies to the new context).
   */
  /**
   * Monotonic count of successful file mutations this run. Lets the loop tell
   * whether an identical shell command could possibly produce new output — a
   * question `nondeterministicOutput` cannot answer, since it is a property of
   * the tool rather than of the invocation.
   */
  fileMutations: number;
  /**
   * #222: a read-only loop before the first successful edit gets one nudge
   * instead of a stop. True once that nudge has been spent this run.
   */
  readOnlyCycleNudged?: boolean;
  /**
   * The normalized signature that earned the nudge. Its earlier repeats stay
   * in the window, so the frequency pass would stop the very next turn
   * whatever the model did; it now counts them only when the turn repeats it.
   */
  cycleNudgedSig?: string;
  /** The nudge cycle detection asked the loop to inject this turn, if any. */
  pendingCycleNudge?: string;
  /** Last run of each shell command, for collapsing exact repeats. */
  commandRuns: Map<string, CommandRunRecord>;
  lastActualInputTokens?: number;
  /**
   * `totalChars` at the moment `lastActualInputTokens` was measured.
   *
   * Lets the loop estimate only what has CHANGED since a real measurement
   * instead of re-deriving the whole prompt from characters. The char
   * estimator carries a large, sign-flipping error — measured against
   * gemma4:e4b's own prompt_eval_count: +51% on prose, -15% on TypeScript,
   * -42% on JSON, -36% on log lines — so applying it to the full history
   * throws away a number we already know exactly.
   */
  charsAtLastMeasurement?: number;

  // Session-scoped episodic memory: summaries of compressed turns are
  // embedded here so semantically relevant prior context can be
  // retrieved and injected into the system prompt on future turns.
  // episodicMemory.ts is the only thing that writes it; streamTurn.ts
  // queries it before each LLM call.
  episodicMemory: EpisodicMemoryStore;

  // Ring buffer of recent tool-call signatures for cycle detection.
  // cycleDetection.ts is the only thing that reads or writes it.
  recentToolCalls: string[];

  // Parallel ring buffer of normalized call entries (tool + primary resource +
  // secondary-args fingerprint). Used by the normalized-cycle check in
  // cycleDetection.ts. Storing the secondary-args hash alongside the sig lets
  // the check distinguish "same tool on same file, different content each time"
  // (legitimate multi-step edits) from "same tool on same file, same content
  // repeated" (stuck loop).
  recentNormalizedCalls: NormalizedEntry[];

  // Per-iteration write-target ring buffer for the third-pass thrash detector.
  // Each element is the list of file paths targeted by mutation tools in that
  // iteration. cycleDetection.ts is the only writer; it fires when the same
  // file appears in more iterations than WRITE_TARGET_THRESHOLD within the window.
  recentWriteTargets: string[][];

  // Ring buffer of exact per-call signatures for MUTATION tools only, one entry
  // per mutation call (not per iteration). Lets cycle detection count identical
  // resubmissions of the same failing edit even when reads interleave — the
  // consecutive-streak check misses those. cycleDetection.ts is the only writer.
  recentMutationCalls: string[];

  // Count of empty-turn reprompts injected (a turn with no text and no tool
  // call). Bounded at 1 in loop.ts — silence twice ends the run. loop.ts is
  // the only writer.
  emptyTurnReprompts: number;
  // Count of "you were cut off at the output limit, continue" reprompts.
  // Bounded at 2 in loop.ts. loop.ts is the only writer.
  truncatedTurnContinues: number;
  // Count of "you reasoned but did not act" reprompts since the last turn that
  // made a tool call: a turn with thinking but no text and no tool call, held
  // back from the reply (#506). Reset by a tool-call turn (#666). Bounded by
  // MAX_THINKING_ONLY_REPROMPTS, which streamTurn.ts reads; loop.ts is the only
  // writer.
  thinkingOnlyReprompts: number;
  // Set when the run ended naturally on a turn whose reply was promoted
  // thinking (#666): reported apart from an answer the model wrote.
  endedOnPromotedThinking?: boolean;

  // Per-file auto-fix retry counter. autoFix.ts is the only writer.
  autoFixRetriesByFile: Map<string, number>;

  // Per-file count of full-file overwrites (write_file) this run, and the
  // number of isolate-rewrite nudges already injected per file. isolateRewrite.ts
  // is the only writer. Used to redirect a stuck model from regenerating whole
  // files toward targeted edit_file changes *before* cycle detection bails it.
  fullRewriteCountByFile: Map<string, number>;
  isolateNudgesByFile: Map<string, number>;

  // Per-path set of content hashes written this run. The write_file executor
  // records every distinct write and soft-blocks a byte-identical re-write (a
  // no-op on disk and the signature of A→B→A circular thrash). cycleDetection
  // reads this to skip blocked circular writes so the run continues — bounded by
  // circularRewriteBlocksByFile so a model that keeps emitting identical writes
  // still bails eventually.
  writeHistoryByFile: Map<string, Set<string>>;
  circularRewriteBlocksByFile: Map<string, number>;

  // Per-path count of consecutive write_file calls with NO intervening
  // verification of that file (get_diagnostics, or a run/test referencing it).
  // The write_file executor increments + soft-blocks once it exceeds the
  // threshold; verifications reset the counter. Forces the feedback step a
  // stuck model skips — dogfooding caught qwen3.5 rewriting a GUI 7× without
  // ever running it, shipping a NameError one execution would have surfaced.
  writesSinceVerifyByFile: Map<string, number>;

  // Per-file count of times the loop deferred a write-thrash cycle bail to give
  // the verify-before-rewrite executor block a chance to push the model to run
  // get_diagnostics / a test first. Bounded so a model that ignores the push
  // still bails. circularRewrite.ts is the only writer.
  forceVerifyBeforeBailByFile: Map<string, number>;

  // Files the agent has successfully modified via edit_file this run. Once a
  // file is here, a full write_file to it is soft-blocked (the executor forces
  // continued targeted edits) — regenerating the whole file clobbers the edits,
  // and dogfooding caught write_file repeatedly re-introducing a syntax bug that
  // edit_file had just fixed. circularRewrite.ts records; fs.ts writeFile reads.
  filesEditedViaEditTool: Set<string>;

  // The search/replace text of each edit_file change per file since the file's
  // last full write (#692). fs.ts writeFile refuses a rewrite of an edited file
  // only when it undoes one of these, and clears the file's entry (and its
  // filesEditedViaEditTool lock) once a rewrite is applied. circularRewrite.ts
  // records.
  editsByFile: Map<string, RecordedEdit[]>;

  // What each file tool call did, keyed by tool_use_id (ADR-008). The executor
  // writes it; every "did this change a file?" check reads it through
  // changedFiles() instead of matching the result's wording. Run-scoped: a
  // result with no entry (a resumed session, an MCP tool) changed nothing.
  toolOutcomes: Map<string, ToolOutcome>;
  // Every tool_use id in the conversation, so each new call gets an unused one
  // before toolOutcomes or the UI sees it (#417). See toolUseIds.ts.
  toolUseIds: Set<string>;

  // Per-path signature of the most recent edit_file call that failed with
  // "search and replace identical" or "search not found" (both are
  // unrecoverable-without-more-info failures — the tool can only show a hint,
  // not safely guess the intended change). A weak model frequently resubmits
  // the EXACT same failing call instead of adapting; fs.ts's editFile reads
  // this to escalate the error message on a verbatim repeat rather than
  // showing the same hint again, and clears the entry on a successful edit.
  editFailureSignatures: Map<string, string>;

  // Patterns a content search has already proven ABSENT from this repository,
  // with how many times they were asked. 44.6% of zero-hit greps in a 300-run
  // SWE-bench matrix re-asked a pattern the same run had already answered
  // (`tzkt_import` six times in one run), and the tool's reply was the same
  // bare "No matches found." every time. search.ts reads this to say that the
  // question is already answered instead of answering it again.
  zeroHitPatterns: Map<string, number>;

  // Consecutive dispatch-bounce counts per (tool, kind): schema validation,
  // malformed JSON, example replay, unknown tool. The executor escalates its
  // bounce message on identical repeats (2nd: "do not resubmit"; 3rd+:
  // "stop retrying, change approach") and clears a tool's entries on any
  // successful execution — same weak-model-loop rationale as
  // editFailureSignatures above.
  bounceCounts: Map<string, number>;
  /** Externalized plan (S1): the loop re-injects <plan_state> each turn; update_plan mutates planRef.plan. */
  planRef: { plan: import('../plans/externalPlan.js').ExternalPlan | null };

  // Most recent failing verification output (test failure / traceback /
  // diagnostics error), ANSI-stripped and truncated. Surfaced inline when the
  // model loops on a blocked rewrite so it sees WHAT to fix. circularRewrite.ts
  // is the only writer.
  lastFailureOutput?: string;

  // Files for which the loop has already injected the escalation reprompt after
  // an enforce-edit-blocked rewrite (bounds the escalation to once per file).
  escalatedRewriteByFile: Set<string>;

  // Signature-AGNOSTIC count of consecutive FAILED edit_file calls per file —
  // distinct from editFailureSignatures (verbatim repeats only). Weak models
  // vary the broken call (both insert fields → no search → repeated anchor)
  // while never producing the delta, so the verbatim counter keeps resetting and
  // never fires. This one counts any edit_file error on a path and resets on a
  // successful edit. circularRewrite.ts (maybeSteerEditToWrite) is the only writer.
  editFailureCountByFile: Map<string, number>;

  // Files for which the loop has already injected the edit→write steer (the mirror
  // of escalatedRewriteByFile): after N failed edit_file calls, redirect the model
  // to rewrite the whole file with write_file. Bounds the steer to once per file.
  escalatedEditToWriteByFile: Set<string>;

  // Per-file count of enforce-edit-blocked write_file calls. After enough blocks
  // (the model was escalated to edit_file and ignored it), the loop RELEASES the
  // enforce-edit lock for that file so a rewrite-oriented model can rewrite
  // instead of being trapped into a bail. circularRewrite.ts is the only writer.
  enforceEditBlocksByFile: Map<string, number>;

  // Stub-validator retry counter. stubCheck.ts is the only writer.
  stubFixRetries: number;

  /**
   * How many times the action-request reprompt has fired this run.
   * Capped at 1 so a model that genuinely can't tool-call doesn't
   * loop forever — after the first reprompt it gets one more chance,
   * then the loop exits naturally.
   */
  actionRepromptCount: number;

  /**
   * How many write_file calls the code-as-text recovery synthesized from a
   * printed code fence this run (synthesizeFenceWrite). Capped at 2 so a
   * model that keeps printing wrong fences can't be driven through endless
   * synthesized writes; the write-side guards bound each one individually.
   */
  fenceWriteCoercions: number;

  /**
   * This turn printed a code block that is already in its target file, so it
   * is showing finished work, not failing to save it (fenceWrite.ts). Set per
   * turn by applyFenceWrite; read by the action reprompt, which must not tell
   * the model "the code you printed was NOT saved" about code that is saved.
   */
  printedCodeAlreadyInFile: boolean;

  /**
   * The "already done?" check has been sent this run (#297): a change request
   * answered by reprinting the file's current code, with nothing changed. It is
   * sent once; after that the model's answer stands.
   */
  alreadyDoneChecked: boolean;

  /**
   * A shell command ran where the working tree could not be compared around it
   * (no git repository), so it may have changed files without being counted in
   * fileMutations (#247 counts only what it can see). Set by loop.ts.
   */
  shellRanUnchecked?: boolean;

  /**
   * Files successfully read via read_file during this loop run.
   * Persists across iterations so that a file read in iteration N is
   * still "known" in iteration N+1 when the model tries to edit it.
   * editFile consults this to inject a "you haven't read this file yet"
   * warning with a relevant file section when the model edits without
   * having read the file at all in this session.
   */
  filesReadThisRun: Set<string>;

  /**
   * Files written/edited since the model last read them (see
   * ToolExecutorContext.editedSinceRead). Maintained by the fs tools.
   */
  editedSinceRead: Set<string>;

  /** See ToolExecutorContext.appliedEdits. Maintained by the fs tools. */
  appliedEdits: Map<string, Array<{ search: string; replace: string }>>;

  // True once the unapplied-edit nudge has fired this run. Bounds the nudge to
  // one injection so a false positive (an explanatory code block) costs at most
  // one extra message. unappliedEditHook is the only writer.
  unappliedEditNudged: boolean;

  // Capability-driven scaffolding intensity (A2). Set at loop start only when
  // `adaptiveScaffolding.enabled` is on; otherwise undefined and the loop reads
  // the historical constants. cycleDetection / actionReprompt / gate read it.
  scaffoldingProfile?: import('../scaffoldingProfile.js').ScaffoldingProfile;

  // Keep-best ratchet state (Pareto-safe scaffolding, §2.1). Present only when
  // `scaffolding.keepBest` is on and not in audit mode; `enabled=false`
  // otherwise. keepBestRatchetWiring.ts is the only reader/writer.
  ratchet?: import('./keepBestRatchetWiring.js').RatchetRunState;

  // Scratch cleanup state (#387). `enabled=false` when `scaffolding.scratchCleanup`
  // is off or in audit mode. scratchCleanup.ts is the only reader/writer.
  scratch?: import('./scratchCleanup.js').ScratchRunState;

  // This run's tool calls, errors and tool names, for the failure bucket and
  // next-step suggestions (#567). finalize.ts's recordRunToolResults is the
  // only writer. Optional so hand-built test states still work.
  runToolStats?: import('./finalize.js').RunToolStats;
  /** Run-status thresholds already reported to the model (#631). */
  runStatusFired?: Set<import('./runStatus.js').RunStatusThreshold>;

  // Per-tool call counts for budget enforcement. toolBudget.ts is
  // the only reader; executeToolUses.ts is the only writer.
  toolCallCounts: Map<string, number>;
  // edit_file calls that failed and changed nothing. Kept apart from
  // toolCallCounts so a failure does not spend edit_file's budget (#268).
  failedEditCalls?: number;
  // How many times each tool has been refused for an exhausted budget this
  // run. A repeat refusal escalates, and cycle detection counts a turn of
  // nothing but refused repeats (#268). toolBudget.ts is the only writer.
  toolBudgetRefusals?: Map<string, number>;
  // Tools taken out of the catalog because their budget is spent and they
  // were refused REFUSALS_BEFORE_WITHDRAW times (#510). resolveIterationTools
  // leaves them out; toolBudget.ts is the only writer.
  withdrawnTools?: Set<string>;

  // Completion-gate state (tracks edited files and verification calls).
  // gate.ts + executeToolUses.ts both touch it.
  gateState: ReturnType<typeof createGateState>;

  // Set to true after the 60%-iteration checkpoint fires so it never
  // re-fires on later iterations.
  checkpointFired: boolean;

  // Active multi-file edit plan, set by dispatchPendingToolUses for
  // the duration of a multi-file write batch .
  // Hooks + review flows (regression guards, audit mode review, shadow
  // workspace accept prompts) can read this to detect "this turn's
  // writes all belong to one plan" and present them as a grouped unit
  // rather than N independent changes. Cleared to null when the turn
  // is a normal non-planned batch.
  currentEditPlan: EditPlan | null;

  // When set, streamOneTurn passes this to client.streamChat() instead of
  // the shared client.systemPrompt. Used by concurrent sub-runs (Facets,
  // sub-agents) to avoid the updateSystemPrompt/restore race on the
  // shared client object.
  readonly systemPromptOverride?: string;
  // When set, every streamChat call for this run uses this model instead
  // of client.model. Used by concurrent Facet/fork runs to avoid the
  // setTurnOverride/restore race on the shared client object.
  readonly modelOverride?: string;
}

/**
 * Construct a fresh LoopState from the user-supplied message history
 * and agent options. Called once at the top of `runAgentLoop`, before
 * the iteration loop starts.
 *
 * The `messages` input is copied — the loop never mutates the caller's
 * array. Initial `totalChars` is computed by summing content length
 * across the copied history so compression thresholds account for the
 * full conversation, not just new output.
 */
export function initLoopState(messages: ChatMessage[], options: AgentOptions): LoopState {
  const copiedMessages = [...messages];
  let totalChars = 0;
  for (const msg of copiedMessages) {
    totalChars += getContentLength(msg.content);
  }

  return {
    startTime: Date.now(),
    runId: crypto.randomUUID(),
    cwdOverride: options.cwdOverride,
    userRequestText: lastUserMessageText(copiedMessages),
    fileReferenceText: options.fileReferenceText,
    config: options.config ?? getConfig(),
    maxIterations: options.maxIterations || DEFAULT_MAX_ITERATIONS,
    // 128K, matching LOCAL_CONTEXT_CAP and the default local model's native
    // window. Production clamps agentMaxTokens to the probed context length
    // (chatHandlers), but headless callers — benchmarks, llm-eval, the SWE
    // runner — pass nothing and fell through to a hardcoded 100K, budgeting
    // BELOW the window the model actually has. Same shape as the num_ctx bug
    // in 99a0369, where headless runs got a 32K floor as a ceiling.
    fileMutations: 0,
    commandRuns: new Map(),
    maxTokens: options.maxTokens || LOCAL_CONTEXT_CAP,
    approvalMode: options.approvalMode || 'cautious',
    // injectedConfig: the catalog must gate on THIS run's config (facet/eval
    // overrides), not global settings — otherwise a tool enabled per-run is
    // invisible in the catalog while prompts reference it (found live: the
    // update_plan nudge demanded a tool the catalog never carried).
    tools:
      options.toolOverride ?? getToolDefinitionsForTier(options.toolTier ?? 'full', options.mcpManager, options.config),
    logger: options.logger,
    changelog: options.changelog,
    mcpManager: options.mcpManager,
    durableMemoryStore: options.durableMemoryStore,

    messages: copiedMessages,
    iteration: 0,
    totalChars,
    unrepairedMalformedCalls: 0,
    degenerateTurns: 0,
    freePlanTurns: 0,
    systemPromptOverride: options.systemPromptOverride,
    modelOverride: options.modelOverride,

    episodicMemory: options.episodicMemory ?? new EpisodicMemoryStore(),
    recentToolCalls: [],
    recentNormalizedCalls: [],
    recentWriteTargets: [],
    recentMutationCalls: [],
    emptyTurnReprompts: 0,
    truncatedTurnContinues: 0,
    thinkingOnlyReprompts: 0,
    autoFixRetriesByFile: new Map<string, number>(),
    fullRewriteCountByFile: new Map<string, number>(),
    isolateNudgesByFile: new Map<string, number>(),
    writeHistoryByFile: new Map<string, Set<string>>(),
    circularRewriteBlocksByFile: new Map<string, number>(),
    writesSinceVerifyByFile: new Map<string, number>(),
    forceVerifyBeforeBailByFile: new Map<string, number>(),
    filesEditedViaEditTool: new Set<string>(),
    editsByFile: new Map<string, RecordedEdit[]>(),
    toolOutcomes: new Map<string, ToolOutcome>(),
    toolUseIds: toolUseIdsIn(copiedMessages),
    editFailureSignatures: new Map<string, string>(),
    zeroHitPatterns: new Map<string, number>(),
    bounceCounts: new Map<string, number>(),
    planRef: { plan: options.initialPlan ?? null },
    escalatedRewriteByFile: new Set<string>(),
    editFailureCountByFile: new Map<string, number>(),
    escalatedEditToWriteByFile: new Set<string>(),
    enforceEditBlocksByFile: new Map<string, number>(),
    stubFixRetries: 0,
    actionRepromptCount: 0,
    fenceWriteCoercions: 0,
    printedCodeAlreadyInFile: false,
    alreadyDoneChecked: false,
    filesReadThisRun: new Set<string>(),
    editedSinceRead: new Set<string>(),
    appliedEdits: new Map(),
    unappliedEditNudged: false,
    toolCallCounts: new Map<string, number>(),
    runToolStats: { calls: 0, errors: 0, names: new Set<string>() },
    gateState: createGateState(lastUserText(copiedMessages), {
      pythonRedCheck: (options.config ?? getConfig()).redCheckPythonRunnersEnabled,
      fileReferenceText: options.fileReferenceText,
    }),
    currentEditPlan: null,
    checkpointFired: false,
    // Keep-best ratchet: default-on since v0.118; disabled in audit mode (writes are buffered
    // in memory there, so a disk-level revert doesn't apply).
    ratchet: initRatchetRunState(
      (options.config ?? getConfig()).keepBestRatchetEnabled === true &&
        (options.config ?? getConfig()).agentMode !== 'audit',
      (options.config ?? getConfig()).keepBestOverEngineerBytes,
    ),
    // Scratch cleanup (#387): off in audit mode for the same reason, and in a shadow run (#541).
    scratch: initScratchRunState(
      (options.config ?? getConfig()).scratchCleanupEnabled === true &&
        (options.config ?? getConfig()).agentMode !== 'audit' &&
        options.skipScratchCleanup !== true,
      lastUserText(copiedMessages),
    ),
  };
}
