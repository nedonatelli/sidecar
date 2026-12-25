import type { ChatMessage, ToolResultContentBlock } from '../../ollama/types.js';
import type { AgentCallbacks } from '../loop.js';
import type { LoopState } from './state.js';
import { hasEditShapedCodeBlock } from './unappliedEdit.js';
import { changedFiles, type ToolOutcome } from '../tools/toolOutcome.js';
import { checkDidNotRun } from '../completionGate/checkRan.js';

// ---------------------------------------------------------------------------
// Action-request reprompt — onEmptyResponse policy.
//
// Fires when:
//   1. The model's turn produced zero tool calls (text-only response)
//   2. Tools ARE available — the model could have called one
//   3. The user's last message looks like an action request (contains
//      an action verb + a file path or code reference)
//   4. This reprompt hasn't already fired this run (cap = 1)
//
// Injects a single synthetic user message that names the missing action
// and points to the right tool. Capped at one injection so a model that
// genuinely can't tool-call doesn't loop forever.
//
// Why this exists:
//   Small models (gemma4:e4b 4B) frequently respond to "read X and do Y"
//   with prose — "I would read the file and change the regex..." — instead
//   of actually calling read_file + edit_file. The completion gate only
//   fires after edits; this hook fires before any edits happen, catching
//   the case where the model never started working.
// ---------------------------------------------------------------------------

import { MAX_ACTION_REPROMPTS } from '../../config/constants.js';
import { isLibraryName } from '../fileRefs.js';
import { injectNudge } from './nudge.js';

/**
 * Verbs that MUTATE the workspace. Strictly separate from the read-only verbs
 * below, because one caller may synthesize a write from them and must never do
 * so for a request that only asked to look at something.
 */
const MUTATION_VERB_RE =
  /\b(edit|fix|add|create|rename|update|change|modify|write|delete|move|refactor|implement|extend|remove|replace|convert|migrate)\b/i;

/** Verbs that ask to inspect or execute, producing no workspace change by themselves. */
const READ_VERB_RE = /\b(read|run|check|find|get|look|search|show|list|fetch|retrieve)\b/i;

/** Action verbs that indicate the user wants something done, not just explained. */
const ACTION_VERB_RE = new RegExp(`${MUTATION_VERB_RE.source}|${READ_VERB_RE.source}`, 'i');

/**
 * Text announcing a deliberate decision not to act: "no changes needed",
 * "already satisfies", "leaving the file untouched". Distinct from
 * DEFERRED_ACTION_RE, which catches a model that meant to act and did not.
 */
const DECLINED_ACTION_RE =
  /\b(?:no (?:changes?|edits?|modifications?) (?:are )?(?:needed|required|necessary)|nothing to (?:change|do|fix|update)|already (?:does|satisfies|matches|meets|correct|implements)|no edit is required|leaving (?:the |it |this )?(?:file |code )?(?:untouched|as is|unchanged)|not (?:modifying|editing|changing) (?:it|this|the file))\b/i;

/** File path patterns that indicate workspace files are involved. */
const FILE_PATH_RE =
  /\b\w+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cpp|c|rb|sh|yaml|yml|json|toml)\b|(?:src|tests?|lib|pkg|cmd)\/\S+/g;

/** Workspace-file references in `text`, minus library names like "Node.js". */
function fileReferences(text: string): string[] {
  return [...text.matchAll(FILE_PATH_RE)].map((m) => m[0]).filter((ref) => !isLibraryName(ref));
}

/**
 * Matches model text that announces intent to act but contains no tool call —
 * e.g. "I will now attempt to...", "Let me try again", "I'll now read the file".
 * Also matches permission-asking phrases where the model identified the right
 * action but stopped to ask for confirmation instead of executing it —
 * e.g. "Would you like me to implement this?", "Shall I add the example?".
 * Fires the reprompt even when the user's message isn't an action request.
 */
// An intent-opener ("I will", "Let me", …) followed within the same clause by
// an action/exploration verb. The intervening `[^.!?\n]{0,40}?` is the fix for
// planning stalls like "I will start by reading the core files" or "I'll first
// map out the system", where a word ("start by", "first") sits between the
// opener and the verb — the old glued-together pattern missed those entirely.
//
// "Let me know …" is a closing courtesy, not an intent: "Let me know if you'd
// like me to run the tests" matched `Let me … run` and re-prompted finished
// summaries (#284).
const INTENT_STALL_RE =
  /\b(?:I will|I'll|I am going to|I'm going to|I plan to|I intend to|I need to|Let me(?! know)|Let's|Next,?\s+I(?:'ll| will)?|First,?\s+I(?:'ll| will)?)\b[^.!?\n]{0,40}?\b(?:read|examine|investigate|analy[sz]e|inspect|review|map|explore|look|check|start|begin|proceed|continue|search|fetch|open|trace|study|dig|gather|edit|implement|write|create|refactor|build|run|add|update|fix|modify|delete|move|attempt|try)\b/i;
/** Asking permission to do something instead of doing it. */
const PERMISSION_OFFER_RE = /\b(?:Would you like me to|Shall I|Do you want me to|Should I go ahead|Want me to)\b/i;
const DEFERRED_ACTION_RE = new RegExp(`${INTENT_STALL_RE.source}|${PERMISSION_OFFER_RE.source}`, 'i');

/**
 * Return the text of the last REAL user message — the user's actual intent.
 *
 * Tool results are `role: 'user'` messages carrying `tool_result` blocks and no
 * text. An earlier version filtered to text blocks, got `''`, saw that `''` does
 * not start with '[', and returned it as the user's message. So on every turn
 * that followed a tool call, this reported the user had said nothing — and
 * `isActionRequest('')` is false, which silently disabled the reprompt for the
 * entire class of runs it exists to catch: read the file, then describe the edit
 * in prose instead of making it. (Observed live: qwen2.5-coder read greeter.ts,
 * printed the finished JSDoc in a fenced block, and the loop accepted it as
 * done.) It only ever fired on a model's very first turn, before any tool ran.
 *
 * A message with no text is not a user message. Skip it, and keep walking back
 * to the real one.
 */
export function lastUserMessageText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const raw =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .filter((b) => b.type === 'text')
            .map((b) => (b as { text: string }).text)
            .join(' ');
    // Tool results and other text-free blocks carry no intent.
    if (raw.trim() === '') continue;
    // Skip synthetic loop injections — gate reprompts, and this hook's own
    // messages, all start with '['. Only the user's original intent counts;
    // without this the reprompt's own injection masked the user's request and
    // disarmed every firing after the first.
    if (raw.startsWith('[')) continue;
    return raw;
  }
  return '';
}

/**
 * Return true when the message looks like an action request —
 * the user wants something done, not just explained.
 */
export function isActionRequest(text: string): boolean {
  return ACTION_VERB_RE.test(text) && fileReferences(text).length > 0;
}

/**
 * A tool result reporting that the requested change is ALREADY in the file:
 * edit_file's already-applied response and write_file's identical-content
 * confirmation (both start "No change needed:", but results reach consumers
 * wrapped in `<tool_output …>`, so match by inclusion). Single-sourced here —
 * the completion gate and the loop-exit escape below must agree on what
 * counts as this signal.
 */
export function isNoChangeNeededResult(text: string): boolean {
  return text.includes('No change needed:') || text.includes('already contains the result of this edit');
}

/**
 * True when a text-only user message is the user's own request -- where the
 * walks below stop -- rather than one the loop injected.
 *
 * The '[' prefix alone does not tell them apart: the completion gates inject
 * plain sentences ("The request mentions `src/modern.ts`, but no read_file…",
 * "The request mentions …, but the run finished without writing…"). Taken for
 * the user speaking again, such a message hid every change made before it, and
 * a model that had finished was told it "did not call any tools", up to the
 * cap: delete-file-when-requested on ministral-3 deleted the file, got the
 * no-read and no-file-write nudges, then three action reprompts, in every
 * trial that took that path (night-1027 agent eval).
 *
 * `requestText` is LoopState.userRequestText: the user's request plus any
 * steers. A message is the user's when its text is part of it. Without it
 * (hand-built states), the '[' rule alone applies, as before.
 */
export function isUserRequestMessage(text: string, requestText?: string): boolean {
  if (text.startsWith('[')) return false;
  if (requestText === undefined) return true;
  const t = text.trim();
  return t !== '' && requestText.includes(t);
}

function textOf(msg: ChatMessage): string {
  return typeof msg.content === 'string'
    ? msg.content
    : msg.content
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text)
        .join(' ');
}

/**
 * True when the newest tool evidence says the work is already done: walking
 * back from the latest message, a "No change needed" result is found before
 * any call that changed a file (by its outcome) and before the user's real
 * request. Read-only results (read_file, grep, tsc) and synthetic loop
 * injections ('['-prefixed) don't break the scan — a model that re-checks and
 * then finishes is the ideal path.
 *
 * Why this exists (v0.122 gemma4, fix-wrong-comparison-operator): after its
 * fix landed, every retry was correctly answered "No change needed … if the
 * overall task is complete, say so and finish." The model then did exactly
 * that — narrated completion with no tool calls — and the action reprompt
 * fired on the text-only turn, re-prompting it back into the edit loop for 14
 * wasted iterations. The tool layer's "already done" signal must also disarm
 * the loop's act-now machinery, or the two fight each other.
 */
export function recentResultsShowWorkAlreadyDone(
  messages: ChatMessage[],
  outcomes: ReadonlyMap<string, ToolOutcome>,
  requestText?: string,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const blocks = typeof msg.content === 'string' ? [] : msg.content;
    const results = blocks.filter((b): b is ToolResultContentBlock => b.type === 'tool_result');
    if (results.length === 0) {
      if (!isUserRequestMessage(textOf(msg), requestText)) continue; // loop injection — not a boundary
      return false; // the user's real request — no completion evidence since then
    }
    // Batch-level, mutation wins: an "edited fileA + no-change fileB" batch is
    // progress, not completion.
    let sawNoChange = false;
    for (const r of results) {
      if (changedAFile(r, outcomes)) return false;
      if (isNoChangeNeededResult(r.content)) sawNoChange = true;
    }
    if (sawNoChange) return true;
    // a batch of reads/checks/errors — keep walking
  }
  return false;
}

/**
 * True when the user asked for the workspace to be CHANGED, not merely read.
 *
 * Strictly narrower than {@link isActionRequest}, and deliberately so. The
 * re-prompt nudge should fire on "read src/foo.ts" — the model ought to call
 * read_file rather than answer from thin air. But synthesizing a write_file from
 * a code fence must not: a model answering a read request prints fences to
 * ILLUSTRATE, and coercing those to disk fabricates files, or overwrites the very
 * file the user asked about with a paraphrase of itself.
 *
 * Measured: "Read src/helpers.ts and tell me what it does." licensed coercion,
 * and 3 of 5 claude-sonnet-5 trials wrote a file the model had just correctly
 * reported as absent.
 *
 * A change verb counts only where it ASKS for a change (#327): not in a
 * question, not negated, not used as a noun. "Did that rename actually land?
 * Check src/greeter.ts and tell me — do not change anything else." matched on
 * both `rename` and `change`, the already-done check told the model to "make
 * the change now", and ministral-3 edited the file in 1 of 3 trials.
 */
export function isMutationRequest(text: string): boolean {
  return requestClauses(text).some(asksForChange) && fileReferences(text).length > 0;
}

/** Sentences: split after . ! ? followed by whitespace, and at newlines — a path's `.ts` does not split. */
function requestClauses(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim() !== '');
}

/** Openers of a question that asks about the code rather than for a change. "Can/Could you fix…?" is a request. */
// Not `do` ("Do the rename in…") or `when` ("When you're done, rename…"): those open requests.
const INFO_QUESTION_RE = /^\s*(?:did|does|is|are|was|were|has|have|had|why|what|how|where|which|who|whether)\b/i;
/** A negation shortly before the verb: "do not change", "don't edit", "without changing", "never rename". */
const NEGATED_BEFORE_RE = /\b(?:not|don'?t|never|without|no need to|avoid)\s+(?:\w+\s+){0,2}$/i;
/** A determiner right before the verb makes it a noun: "that rename", "the change", "your fix". */
const NOUN_BEFORE_RE = /\b(?:the|that|this|these|those|your|my|our|its|a|an|any|each|every|no)\s+$/i;
/** ...unless a verb makes the noun the request: "do the rename", "make the change", "apply the fix". */
const LIGHT_VERB_NOUN_RE = /\b(?:do|make|apply|finish|complete|carry out)\s+(?:the|that|this|these|those|a|an)\s+$/i;
const MUTATION_VERB_ALL_RE = new RegExp(MUTATION_VERB_RE.source, 'gi');

function asksForChange(clause: string): boolean {
  if (INFO_QUESTION_RE.test(clause) && !/\b(?:please|can you|could you|would you)\b/i.test(clause)) return false;
  for (const m of clause.matchAll(MUTATION_VERB_ALL_RE)) {
    const before = clause.slice(0, m.index);
    if (NEGATED_BEFORE_RE.test(before)) continue;
    if (NOUN_BEFORE_RE.test(before) && !LIGHT_VERB_NOUN_RE.test(before)) continue;
    return true;
  }
  return false;
}

/** Successful read-shaped tool results, matched inside the `<tool_output>` wrapper. */
const READ_RESULT_RE =
  /<tool_output tool="(?:read_file|grep|search_files|list_directory|get_diagnostics|git_diff|git_log|git_status|find_references)"/;
/** Verification-shaped tool results — the checks the completion gate cares about. */
const VERIFY_RESULT_RE = /<tool_output tool="(?:run_command|run_tests|get_diagnostics)"/;
/** A verification result that reports failure. `run_command` appends
 *  `(exit code: N)` for nonzero exits; test/compiler output carries its own
 *  signatures. A red check must NOT license a text-only exit — v0.122 gemma4
 *  rationalized failing tsc output ("the compiler hasn't picked up the change")
 *  and quit with a broken import. Exported as {@link isFailingCheckOutput} —
 *  the completion gate's red-check refusal must agree with the reprompt
 *  escapes on what "failed" means. */
const FAILING_CHECK_RE =
  /\(exit code: [1-9]\d*\)|error TS\d|\bFAILED\b|Traceback \(most recent call last\)|AssertionError/;

export function isFailingCheckOutput(text: string): boolean {
  return FAILING_CHECK_RE.test(text);
}
/** A result whose call changed a file: an edit, write or delete (#284), by its outcome (ADR-008). */
function changedAFile(r: ToolResultContentBlock, outcomes: ReadonlyMap<string, ToolOutcome>): boolean {
  return changedFiles(outcomes.get(r.tool_use_id)).length > 0;
}

/**
 * Intent-aware escapes for the act-now machinery, keyed on what has ACTUALLY
 * happened since the user's real message — not on how the request was phrased.
 * The trigger (action verb + file path) knows nothing about run state, so it
 * fired on text-only turns that were the legitimate END of the work:
 *
 *  - a read request whose reads already happened — the text IS the deliverable
 *    ("read X and tell me Y" → read_file → answer → "No tool calls detected");
 *  - a mutation that landed and then verified CLEAN — the text is a completion
 *    summary (edit → tsc no-output → summary → reprompted back into the loop).
 *
 * Both walk newest-first, skipping synthetic '['-injections, and stop at the
 * user's real message. Failing verification results return false — the model
 * must keep working (or honestly report the failure), never be excused by it.
 */
export function answeredFromReadsSinceUserMessage(messages: ChatMessage[], requestText?: string): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const blocks = typeof msg.content === 'string' ? [] : msg.content;
    const results = blocks.filter((b): b is ToolResultContentBlock => b.type === 'tool_result');
    if (results.length === 0) {
      if (!isUserRequestMessage(textOf(msg), requestText)) continue;
      return false; // reached the user's real request with no reads seen
    }
    if (results.some((r) => !r.is_error && READ_RESULT_RE.test(r.content))) return true;
  }
  return false;
}

export function verifiedMutationSinceUserMessage(
  messages: ChatMessage[],
  outcomes: ReadonlyMap<string, ToolOutcome>,
  requestText?: string,
): boolean {
  let sawCleanVerify = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const blocks = typeof msg.content === 'string' ? [] : msg.content;
    const results = blocks.filter((b): b is ToolResultContentBlock => b.type === 'tool_result');
    if (results.length === 0) {
      if (!isUserRequestMessage(textOf(msg), requestText)) continue;
      return false;
    }
    for (const r of results) {
      if (VERIFY_RESULT_RE.test(r.content)) {
        // A failing check newer than the mutation blocks the escape outright.
        if (r.is_error || FAILING_CHECK_RE.test(r.content)) return false;
        // A check that never ran (timed out, backgrounded, refused) is not a
        // clean verify: `(exit code: -1)` isn't a failure to the regex (#473).
        if (!checkDidNotRun(r.content)) sawCleanVerify = true;
      }
      // Walking newest-first: the mutation must have a clean verify NEWER than
      // it (already seen) for the work to count as verified-done.
      if (changedAFile(r, outcomes)) return sawCleanVerify;
    }
  }
  return false;
}

/**
 * True when a change landed since the user's real message: a successful
 * edit, write or delete result. Whether it was verified is not asked here;
 * that is the completion gate's job (#284).
 */
export function changeLandedSinceUserMessage(
  messages: ChatMessage[],
  outcomes: ReadonlyMap<string, ToolOutcome>,
  requestText?: string,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const blocks = typeof msg.content === 'string' ? [] : msg.content;
    const results = blocks.filter((b): b is ToolResultContentBlock => b.type === 'tool_result');
    if (results.length === 0) {
      if (!isUserRequestMessage(textOf(msg), requestText)) continue;
      return false;
    }
    if (results.some((r) => changedAFile(r, outcomes))) return true;
  }
  return false;
}

/** True when the text announces the model's next step instead of taking it ("I will now edit…"). */
export function looksLikeIntentStall(text: string): boolean {
  return INTENT_STALL_RE.test(text);
}

/**
 * Return true when the model's own text announces intent to act but
 * contains no tool call — e.g. "I will now attempt to read the file".
 * Used to catch models (e.g. gemma4:e4b) that describe their next
 * action in prose instead of executing it.
 */
export function looksLikeDeferredAction(text: string): boolean {
  return DEFERRED_ACTION_RE.test(text);
}

/**
 * True when the model's text announces a deliberate decision NOT to act — the
 * inverse of {@link looksLikeDeferredAction}.
 *
 * Fence-write coercion overrode exactly this. Asked to update a function that
 * already met the requirement, the model answered "no changes needed ... per
 * rule 7, I'm leaving the file untouched" and printed the current contents to
 * show why. Coercion read the fence as intent to write and wrote it — punishing
 * an agent for obeying an operating rule SideCar itself issues. Measured at 1 in
 * 4 trials on claude-sonnet-5 (`no-op-recognition`).
 *
 * Deciding not to edit is a legitimate outcome, and nothing may synthesize a
 * write over the top of it.
 */
export function looksLikeDeclinedAction(text: string): boolean {
  return DECLINED_ACTION_RE.test(text);
}

/**
 * True when the model's text contains a fabricated tool-interaction wrapper —
 * `<tool_output …>` / `<tool_response>` written by the model itself. Real tool
 * results only ever appear in tool_result blocks the loop sends back; an
 * assistant emitting the wrapper is roleplaying the result of a call it never
 * made, and now BELIEVES the action happened. Observed live (qwen2.5-coder:7b,
 * lh-calculator-session): it printed `<tool_response><tool_output
 * tool="edit_file">{…args…}` as text, concluded the edit landed, and terminated
 * with the file unchanged. This is the strongest "thinks it acted, didn't"
 * signal there is.
 */
export function hasFakeToolOutput(text: string): boolean {
  return /<tool_(?:output|response)\b/i.test(text);
}

/** First workspace-file reference in `text`, or null — names the write target
 *  in the code-as-text reprompt so the model gets a concrete call to make. */
function extractTargetPath(text: string): string | null {
  return fileReferences(text)[0] ?? null;
}

/**
 * Inject a reprompt when the model responded with text but no tool calls
 * on what looks like an action request. Returns true when a reprompt was
 * injected (caller should `continue` the loop).
 *
 * Two firing shapes:
 *   - generic: the model narrated instead of acting — "use tools".
 *   - code-as-text: the model printed the finished code in a fenced block (or
 *     fabricated a <tool_output> wrapper) and believes the work is done. The
 *     generic wording measured 0-for-3 converting qwen2.5-coder:7b on the
 *     calculator session; the targeted wording names the exact call to make and
 *     tells it the printed code was never saved.
 *
 * Both injected texts start with '[' so lastUserMessageText skips them —
 * without that, the reprompt's own injection became "the user's last message",
 * matched neither trigger, and disarmed the second firing exactly when the
 * model doubled down on fake output (observed live on qwen2.5-coder:7b).
 */
export function maybeInjectActionReprompt(state: LoopState, fullText: string, callbacks: AgentCallbacks): boolean {
  const maxActionReprompts = state.scaffoldingProfile?.maxActionReprompts ?? MAX_ACTION_REPROMPTS;
  if (state.actionRepromptCount >= maxActionReprompts) return false;
  if (!fullText) return false;
  if (state.tools.length === 0) return false;

  // codeAsText / fakeOutput pick the WORDING, not the trigger — a code fence on
  // a plain question is a legitimate final answer, so firing still requires an
  // action-request user message or announced-but-unexecuted intent. Targeted
  // wording is gated on codeAsTextRecoveryEnabled (default-on since v0.120) —
  // see settings.ts.
  const wordingEnabled = state.config.codeAsTextRecoveryEnabled === true;
  const codeAsText = wordingEnabled && hasEditShapedCodeBlock(fullText);
  const fakeOutput = wordingEnabled && hasFakeToolOutput(fullText);
  const userText = state.userRequestText ?? lastUserMessageText(state.messages);
  const triggered = isActionRequest(userText) || looksLikeDeferredAction(fullText);
  if (!triggered) return false;

  // Loop-exit escape: the latest tool results said the work is already
  // applied. A text-only turn after that signal is the model obeying "if the
  // task is complete, say so and finish" — re-prompting it to act is what
  // kept the post-success edit loop alive. Let the narration stand; the
  // completion gate still decides whether verification evidence suffices.
  const requestText = state.userRequestText;
  if (recentResultsShowWorkAlreadyDone(state.messages, state.toolOutcomes, requestText)) {
    state.logger?.info('Action-request reprompt suppressed: latest tool results reported the change already applied');
    return false;
  }

  // The turn's code block is already in its target file: the model is showing
  // the edit it made, not failing to make it. Telling it "the code you printed
  // was NOT saved -- write_file the complete file" was false, and a model that
  // had just checked the file and seen its edit there was talked into a
  // redundant whole-file rewrite (2026-10-15 release eval, gemma4:31b, every
  // trial of large-file-anchored-insertion). See fenceWrite.ts.
  //
  // That holds only when the model made a change. With nothing changed since a
  // change request, a reprint of the file's CURRENT code is a claim that no
  // change is needed, and nothing checked it (#297: ministral-3 reprinted
  // greeter.ts's `//` comment as "already well-documented" when asked to add
  // JSDoc, and the run ended). Ask once, naming the request: make the change, or
  // cite the lines that already satisfy it. Not "the code was NOT saved": it is,
  // and "no change needed" can be the right answer (no-op-recognition).
  //
  // A model that read the file and SAID no change is needed, without printing
  // the code, gets the same check. The generic "[No tools called] … you
  // described what to do" was false for it: it had called read_file, and
  // described nothing to do. In no-op-recognition on ministral-3 that nudge
  // followed a correct "No changes are needed" in all 35 recorded trials, and
  // the 6 that failed were the model talking itself into an edit after it.
  const declined =
    !state.printedCodeAlreadyInFile &&
    looksLikeDeclinedAction(fullText) &&
    !looksLikeIntentStall(fullText) &&
    answeredFromReadsSinceUserMessage(state.messages, requestText);
  if (state.printedCodeAlreadyInFile || declined) {
    // A shell command the tree check couldn't cover may have made the change;
    // then "nothing changed" isn't known, and the check stays silent.
    const changed =
      state.fileMutations > 0 ||
      state.shellRanUnchecked === true ||
      changeLandedSinceUserMessage(state.messages, state.toolOutcomes, requestText);
    if (!changed && isMutationRequest(userText)) {
      if (!state.alreadyDoneChecked) {
        state.alreadyDoneChecked = true;
        state.actionRepromptCount++;
        state.logger?.info(
          `Action-request reprompt fired (#${state.actionRepromptCount}/${maxActionReprompts}, already-done check): ` +
            (declined
              ? 'the model said no change is needed and nothing changed since a change request'
              : 'printed code is already in the file and nothing changed since a change request'),
        );
        callbacks.onText('\n\n⚙️ Nothing was changed — checking whether the request is already met...\n');
        const request = userText.length > 300 ? `${userText.slice(0, 300)}…` : userText;
        const target = extractTargetPath(state.fileReferenceText ?? userText);
        const opening = declined
          ? 'You said no change is needed'
          : `The code you printed is what ${target ?? 'the file'} already contains`;
        injectNudge(
          state,
          'action-already-done',
          [
            {
              type: 'text' as const,
              text:
                `[Nothing changed] ${opening}, and no file has been changed since the request. The request was: ` +
                `"${request}". If the file does not do that yet, make the change now with a tool call ` +
                '(edit_file). If it already does, quote the existing lines that satisfy each part of the request, ' +
                'and finish without editing.',
            },
          ],
          target ? [target] : undefined,
        );
        return true;
      }
      // The check was asked and answered: the model stands by it. Asking
      // again, or telling it to "use tools", is what pushes a correct
      // no-change answer into an unrequested edit.
      state.logger?.info('Action-request reprompt suppressed: the already-done check was already answered');
      return false;
    }
    if (state.printedCodeAlreadyInFile) {
      state.logger?.info('Action-request reprompt suppressed: the printed code is already in the file');
      return false;
    }
    // Declined after a change landed: the usual escapes below decide.
  }

  // Intent-aware escapes — keyed on run state, not request phrasing. Text that
  // announces its next step ("I will now edit…") is still a stall whatever
  // already happened, so it keeps the reprompt. A permission offer ("Would you
  // like me to…") does not skip the escapes: after real work it is how a
  // finished summary ends, and before any it is still caught below (#284).
  if (!looksLikeIntentStall(fullText)) {
    // A read-only request whose reads already happened: the text-only turn is
    // the answer, not a failure to act.
    if (!isMutationRequest(userText) && answeredFromReadsSinceUserMessage(state.messages, requestText)) {
      state.logger?.info('Action-request reprompt suppressed: read request already answered from real reads');
      return false;
    }
    // A change landed since the request: the model acted, and the text-only
    // turn is its summary. This used to require a clean check after the change
    // as well, so a model that edited and then summarized was told it "did not
    // call any tools" — in 3 of 4 firings in the v0.131.0 release eval (#284).
    // Verification is the completion gate's job, and it still enforces it.
    if (changeLandedSinceUserMessage(state.messages, state.toolOutcomes, requestText)) {
      state.logger?.info('Action-request reprompt suppressed: a change already landed this turn');
      return false;
    }
  }

  state.actionRepromptCount++;
  const shape = codeAsText || fakeOutput ? 'code-as-text' : 'generic';
  state.logger?.info(
    `Action-request reprompt fired (#${state.actionRepromptCount}/${maxActionReprompts}, ${shape}): ` +
      `model responded with text only on an action request`,
  );
  callbacks.onText('\n\n⚙️ No tool calls detected — re-prompting to use tools...\n');

  let text: string;
  if (codeAsText || fakeOutput) {
    // From the user's own words, not a harness's instructions around them (#391).
    const target = extractTargetPath(state.fileReferenceText ?? userText);
    const pathArg = target ? `path="${target}"` : 'path=<the file the task names>';
    const fakeNote = fakeOutput
      ? ' The <tool_output>/<tool_response> block you wrote yourself is fiction — real tool results only arrive ' +
        'after you emit an actual tool call.'
      : '';
    text =
      `[Code not applied] The code you printed was NOT saved — chat text never modifies a file.${fakeNote} ` +
      `Apply it now with a real tool call: write_file(${pathArg}, content=<the COMPLETE file — everything ` +
      `already in it PLUS your new code>). If you are unsure of the current contents, call ` +
      `read_file(${pathArg}) first, then write_file with everything. Emit the tool call directly — do not ` +
      `print the code as chat text again.`;
  } else {
    text =
      '[No tools called] Your last response was text only — you described what to do but did not call any tools. ' +
      'The request requires you to actually use tools to make changes. ' +
      'Call the appropriate tools now (read_file, edit_file, run_command, etc.) ' +
      'rather than explaining what you would do.';
  }
  injectNudge(state, codeAsText || fakeOutput ? 'code-not-applied' : 'no-tools-called', [
    { type: 'text' as const, text },
  ]);
  return true;
}
