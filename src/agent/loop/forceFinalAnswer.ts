import type { SideCarClient } from '../../ollama/client.js';
import type { ChatMessage } from '../../ollama/types.js';
import type { AgentCallbacks } from '../loop.js';
import type { LoopState } from './state.js';
import { withSafetyRules } from '../safetyRules.js';
import { firstTokenTimeoutMsFor } from './firstTokenTimeout.js';
import { projectedPromptTokens } from './compression.js';
import { recordNudge } from './nudge.js';
import { raceWithAbort } from './streamTurn.js';

// Answer-forcing on non-voluntary termination.
//
// A weak local model often never emits a plain-text final answer — every turn
// is a tool call — so when the loop ends by hitting the iteration cap or by
// cycle/burst detection (NOT by the model voluntarily stopping), the user is
// left with no answer even when the needed data was already gathered. Observed
// live: `error-recovery-to-correct-file` read the right file on its very last
// iteration, then terminated on the cap before it could state the result.
//
// This runs ONE final turn with tools disabled, instructing the model to answer
// from what it already has. It fires only on `max-iterations` / `stuck` — never
// on `natural` (the model already answered), `aborted` (the user stopped
// deliberately), or `out-of-resources` (no budget left to spend on another call).

const FORCE_ON: ReadonlySet<NonNullable<LoopState['termination']>> = new Set(['max-iterations', 'stuck']);

const FINAL_ANSWER_PROMPT =
  "You've reached the step limit for this task. Stop calling tools. " +
  'Using ONLY the information already gathered in the conversation above, write your final answer ' +
  'to my original request now, in plain prose (no tool-call JSON, no code fences unless quoting a file). ' +
  'If you could not fully complete the task, state clearly what you found and what remains unresolved.';

/**
 * Fire a tools-disabled synthesis turn when the loop terminated without the
 * model voluntarily answering. Appends the produced answer to `state.messages`
 * and streams it via `callbacks.onText`. No-op on voluntary/aborted/exhausted
 * termination, on an aborted signal, or when the model returns nothing.
 */
export async function maybeForceFinalAnswer(
  state: LoopState,
  client: SideCarClient,
  callbacks: AgentCallbacks,
  signal: AbortSignal,
): Promise<void> {
  if (!state.termination || !FORCE_ON.has(state.termination)) return;
  if (signal.aborted) return;
  if (state.messages.length === 0) return;

  const synthMessages: ChatMessage[] = [...state.messages, { role: 'user', content: FINAL_ANSWER_PROMPT }];
  // Only the copy carries the prompt, so record it here (#390).
  recordNudge(state, 'final-answer', FINAL_ANSWER_PROMPT);

  // The same waits as an ordinary turn: a silent backend ends this turn instead
  // of holding the finished run open (#564). Any event renews the wait, so a
  // slow answer that keeps arriving is not cut off.
  const requestTimeoutMs = state.config.requestTimeout * 1000;
  const firstTokenMs = firstTokenTimeoutMsFor(state.config.firstTokenTimeout * 1000, projectedPromptTokens(state));
  const stalled = new AbortController();
  const combinedSignal = AbortSignal.any([signal, stalled.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armTimeout = (ms: number) => {
    clearTimeout(timer);
    if (ms > 0) timer = setTimeout(() => stalled.abort(), ms);
  };

  let answer = '';
  try {
    // Empty tools array disables tool calling for this turn, so the model can't
    // re-enter the loop it just terminated from. The prompt is the run's own:
    // a sub-agent or facet shares the client, whose prompt is the chat's.
    const stream = client.streamChat(
      synthMessages,
      combinedSignal,
      [],
      withSafetyRules(state.systemPromptOverride ?? client.getSystemPrompt()),
      state.modelOverride,
    );
    armTimeout(firstTokenMs > 0 ? firstTokenMs : requestTimeoutMs);
    for (;;) {
      const next = await raceWithAbort(stream.next(), combinedSignal);
      if (next.done) break;
      armTimeout(requestTimeoutMs);
      if (next.value.type === 'text') {
        answer += next.value.text;
        callbacks.onText(next.value.text);
      }
    }
  } catch (err) {
    if (signal.aborted) return;
    // A failed synthesis must never mask the real termination — swallow and
    // leave the run as it was. After a stall, keep what did arrive: the user
    // has already seen it.
    if (!stalled.signal.aborted) {
      if (err instanceof Error && err.name === 'AbortError') return;
      state.logger?.warn(`force-final-answer turn failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    state.logger?.warn('force-final-answer turn timed out waiting for the backend');
  } finally {
    clearTimeout(timer);
  }

  if (answer.trim()) {
    state.messages.push({ role: 'assistant', content: answer });
  }
}
