import type { ToolResultContentBlock } from '../../ollama/types.js';
import { recordNudge } from './nudge.js';
import type { LoopState } from './state.js';

/**
 * Run-status notes (#631): tell the model how much of its run is left.
 *
 * The loop knows the iteration cap and, in a harness with a per-task timer, the
 * deadline, but the model saw neither: the progress line goes to the UI only,
 * and the step-limit prompt arrives with tools already off. Recorded SWE runs
 * hit the cap in 358 of 4,596 runs and the wall clock in 52.
 *
 * A note is appended to the last tool result of a turn (not pushed as a user
 * message, so it neither resets the since-user-message window nor puts two user
 * messages in a row) at most once per threshold:
 *   - iterations: when the turns left first fall to a quarter of the cap, and
 *     when they first fall to 10;
 *   - time, when the run has a deadline: when a quarter of it is left, and when
 *     5 minutes are left.
 * Thresholds crossed on the same turn share one note.
 */

/** Turns-left count that triggers the last iteration note. */
export const FINAL_ITERATIONS_LEFT = 10;
/** Time left (ms) that triggers the last time note. */
export const FINAL_TIME_LEFT_MS = 5 * 60_000;

export type RunStatusThreshold = 'iter-quarter' | 'iter-final' | 'time-quarter' | 'time-final';

type RunStatusState = Pick<LoopState, 'iteration' | 'maxIterations' | 'startTime'> & {
  logger?: LoopState['logger'];
  runStatusFired?: Set<RunStatusThreshold>;
};

/**
 * The note to show after this turn's tool results, or null. Marks the thresholds
 * it reports as fired. `deadlineAt` is an epoch-ms deadline (absent outside a
 * harness timer); `now` is injectable for tests.
 */
export function runStatusNote(state: RunStatusState, deadlineAt?: number, now: number = Date.now()): string | null {
  const fired = (state.runStatusFired ??= new Set<RunStatusThreshold>());
  const crossed: RunStatusThreshold[] = [];

  const turnsLeft = state.maxIterations - state.iteration;
  if (turnsLeft > 0) {
    if (turnsLeft <= FINAL_ITERATIONS_LEFT && !fired.has('iter-final')) crossed.push('iter-final');
    else if (turnsLeft <= Math.ceil(state.maxIterations / 4) && !fired.has('iter-quarter'))
      crossed.push('iter-quarter');
  }

  let msLeft: number | undefined;
  if (deadlineAt !== undefined && deadlineAt > state.startTime) {
    msLeft = deadlineAt - now;
    const total = deadlineAt - state.startTime;
    if (msLeft > 0) {
      if (msLeft <= FINAL_TIME_LEFT_MS && !fired.has('time-final')) crossed.push('time-final');
      else if (msLeft <= total / 4 && !fired.has('time-quarter')) crossed.push('time-quarter');
    }
  }
  if (crossed.length === 0) return null;
  // A later threshold implies the earlier one: never report the quarter after the final.
  for (const t of crossed) {
    fired.add(t);
    if (t === 'iter-final') fired.add('iter-quarter');
    if (t === 'time-final') fired.add('time-quarter');
  }

  const parts = [`iteration ${state.iteration} of ${state.maxIterations}, ${Math.max(turnsLeft, 0)} left`];
  if (msLeft !== undefined && msLeft > 0) parts.push(`about ${Math.max(1, Math.round(msLeft / 60_000))} min left`);
  return (
    `[Run status: ${parts.join('; ')}. If you have not made your change yet, make it now ` +
    `and leave time to check it.]`
  );
}

/**
 * Append the run-status note, if one is due, to the last tool result. Returns
 * the results unchanged when none is due or there are no results.
 */
export function withRunStatusNote(
  state: RunStatusState,
  results: ToolResultContentBlock[],
  deadlineAt?: number,
  now?: number,
): ToolResultContentBlock[] {
  if (results.length === 0) return results;
  const note = runStatusNote(state, deadlineAt, now);
  if (!note) return results;
  recordNudge(state, 'run-status', note);
  const last = results[results.length - 1];
  return [...results.slice(0, -1), { ...last, content: `${last.content}\n\n${note}` }];
}
