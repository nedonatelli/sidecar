import type { ChatMessage, ToolResultContentBlock, ToolUseContentBlock } from '../../ollama/types.js';
import type { AgentCallbacks } from '../loop.js';
import type { LoopState } from './state.js';
import { classifyFailureBucket, type RunFailureSignals } from '../failureTaxonomy.js';

/** Gate injection cap mirrored from gate.ts — used to detect an exhausted gate. */
import { MAX_GATE_INJECTIONS } from '../../config/constants.js';

// ---------------------------------------------------------------------------
// Post-loop teardown for runAgentLoop.
//
// Runs after the main iteration loop exits (whether via break or
// natural termination). Handles three things:
//
//   1. Flush the tool-chain recorder buffer so any partial chain is
//      persisted.
//   2. Generate next-step suggestions from the tools used in the
//      run and emit them via `onSuggestNextSteps` (only when the
//      agent actually ran more than one iteration — for a single
//      Q&A turn we don't want to suggest follow-ups).
//   3. Log the done banner and fire `onDone` so observers know the
//      run has completed.
//
// `generateNextStepSuggestions` was an unnamed helper at the bottom
// of loop.ts; moving it here keeps the suggestion logic alongside
// the single caller that uses it.
// ---------------------------------------------------------------------------

/**
 * Run the post-loop teardown: flush the tool-chain buffer, emit
 * next-step suggestions (when meaningful), and fire onDone. Takes
 * `state` and `callbacks` so the function can log via state.logger
 * and observe `callbacks.onDone` in a single call.
 */
export function finalize(state: LoopState, callbacks: AgentCallbacks): ChatMessage[] {
  // Guard each callback independently so a throw in one cannot prevent
  // onDone() from firing and leaving the UI in a permanent spinner state.
  try {
    callbacks.onToolChainFlush?.();
  } catch (e) {
    state.logger?.error(`onToolChainFlush error: ${e}`);
  }

  if (callbacks.onSuggestNextSteps && state.iteration > 1) {
    try {
      const suggestions = generateNextStepSuggestions(runToolStatsOf(state));
      if (suggestions.length > 0) callbacks.onSuggestNextSteps(suggestions);
    } catch (e) {
      state.logger?.error(`onSuggestNextSteps error: ${e}`);
    }
  }

  // F1 — classify the run into a failure bucket (or null for success) from
  // the signals the loop accumulated, and report it before onDone so the
  // metrics collector can stamp the in-progress run.
  try {
    const signals = buildRunFailureSignals(state);
    callbacks.onOutcome?.(classifyFailureBucket(signals), {
      aborted: signals.aborted,
      scaffoldInterventions: countScaffoldInterventions(state),
      ...scaffoldInterventionBreakdown(state),
      termination: state.termination,
      ...(state.endedOnPromotedThinking ? { endedOnPromotedThinking: true } : {}),
    });
  } catch (e) {
    state.logger?.error(`onOutcome error: ${e}`);
  }

  state.logger?.logDone(state.iteration);
  callbacks.onDone();
  return state.messages;
}

/**
 * Derive the F1 classification signals from a completed run's LoopState.
 *
 * `termination` is the explicit exit reason the loop recorded; when it's
 * undefined the while-loop condition fell through, which means the iteration
 * cap was reached. Tool-call counts are this run's own (`state.runToolStats`),
 * not the copied chat history, which holds earlier runs' calls (#567). Gate
 * exhaustion is inferred from the gate having spent its full injection budget
 * while edited files were still outstanding.
 */
export function buildRunFailureSignals(state: LoopState): RunFailureSignals {
  const { calls: toolCalls, errors: toolErrors } = runToolStatsOf(state);

  const maxGateInjections = state.scaffoldingProfile?.maxGateInjections ?? MAX_GATE_INJECTIONS;
  const gateInjections = state.gateState?.gateInjections ?? 0;
  const editedFiles = state.gateState?.editedFiles?.size ?? 0;
  const gateExhausted = gateInjections >= maxGateInjections && editedFiles > 0;

  return {
    completedNaturally: state.termination === 'natural',
    aborted: state.termination === 'aborted',
    // Both the iteration cap and resource exhaustion (token budget / request
    // timeout) are "ran out of room before finishing" → the timeout bucket.
    hitMaxIterations: state.termination === 'max-iterations' || state.termination === 'out-of-resources',
    unrepairedMalformedCalls: state.unrepairedMalformedCalls,
    toolCalls,
    toolErrors,
    gateExhausted,
    loopStopped: state.termination === 'stuck',
    runError: state.termination === 'error' ? (state.terminationError ?? '') : undefined,
  };
}

/**
 * Count how many times the scaffolding had to intervene to keep this run on the
 * rails: action reprompts, completion-gate injections, unrepaired malformed
 * calls, degenerate-output retries, stub-fix retries, unapplied-edit nudges.
 *
 * This is the signal that makes tier PROMOTION honest. A model's success rate is
 * measured with the scaffolding running, so "it succeeded" is not evidence it
 * can succeed without help — promote on that and you strip the guards that
 * produced the success, then watch it fail, then add them back. (qwen2.5-coder
 * scores 5/5 on the dogfood suite, but only passes the add-jsdoc case *because*
 * the action reprompt drags it back to work after it narrates the edit instead
 * of making it.)
 *
 * Zero interventions across a run means the model never actually reached for the
 * safety net. That, and only that, is grounds for taking one away.
 */
export function countScaffoldInterventions(state: LoopState): number {
  const { verificationGates, loopControls } = scaffoldInterventionBreakdown(state);
  return verificationGates + loopControls;
}

/**
 * countScaffoldInterventions, split by what turns each part off. Verification
 * gates are the completion-gate injections, which the configurable gates
 * control. Loop controls -- action reprompts, unrepaired malformed calls,
 * degenerate turns, stub-fix retries, the unapplied-edit nudge -- have no
 * switch and run in every configuration. The total alone made a benchmark's
 * scaffold-off arm look like scaffolding leaked into it (#196).
 */
export function scaffoldInterventionBreakdown(state: LoopState): { verificationGates: number; loopControls: number } {
  return {
    verificationGates: state.gateState?.gateInjections ?? 0,
    loopControls:
      state.actionRepromptCount +
      state.unrepairedMalformedCalls +
      state.degenerateTurns +
      state.stubFixRetries +
      (state.unappliedEditNudged ? 1 : 0),
  };
}

/**
 * Analyze the completed agent conversation to suggest relevant
 * follow-up actions. Scans tool usage to infer what the agent did
 * and what a natural next step would be — e.g. if it wrote files
 * but didn't run tests, suggest running tests. Capped at 3
 * suggestions so the UI stays tidy.
 */
function generateNextStepSuggestions(stats: RunToolStats): string[] {
  const suggestions: string[] = [];
  const toolsUsed = stats.names;
  const hadErrors = stats.errors > 0;
  const wroteFiles = toolsUsed.has('write_file') || toolsUsed.has('edit_file');
  const ranTests = toolsUsed.has('run_tests');

  if (wroteFiles && !ranTests) {
    suggestions.push('Run tests to verify the changes');
  }
  if (hadErrors) {
    suggestions.push('Review errors and retry the failed steps');
  }
  if (wroteFiles) {
    suggestions.push('Review the diff before committing');
  }
  if (toolsUsed.has('search_files') && !wroteFiles) {
    suggestions.push('Apply the findings — edit the relevant files');
  }

  return suggestions.slice(0, 3);
}

/** This run's own tool calls: what the failure bucket and the suggestions count (#567). */
export interface RunToolStats {
  calls: number;
  errors: number;
  names: Set<string>;
}

export function newRunToolStats(): RunToolStats {
  return { calls: 0, errors: 0, names: new Set() };
}

/**
 * Count one dispatched batch into the run's stats. Called where the loop
 * handles tool results, so the count survives compression, which splices
 * messages out of the history, and never includes an earlier run's calls.
 */
export function recordRunToolResults(
  state: Pick<LoopState, 'runToolStats'>,
  toolUses: readonly ToolUseContentBlock[],
  results: readonly (ToolResultContentBlock | undefined)[],
): void {
  const stats = (state.runToolStats ??= newRunToolStats());
  for (const tu of toolUses) {
    stats.calls++;
    stats.names.add(tu.name);
  }
  for (const r of results) if (r?.is_error) stats.errors++;
}

/**
 * The run's stats. A hand-built state without them (tests) falls back to
 * scanning its messages, which is right only when they hold this run alone.
 */
function runToolStatsOf(state: Pick<LoopState, 'runToolStats' | 'messages'>): RunToolStats {
  if (state.runToolStats) return state.runToolStats;
  const stats = newRunToolStats();
  for (const msg of state.messages) {
    if (typeof msg.content === 'string' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'tool_use') {
        stats.calls++;
        stats.names.add(block.name);
      }
      if (block.type === 'tool_result' && block.is_error) stats.errors++;
    }
  }
  return stats;
}
