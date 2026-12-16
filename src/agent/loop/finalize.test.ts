import { describe, it, expect, vi } from 'vitest';
import { stubLoopState, stubCallbacks } from './testHelpers.js';
import { finalize, buildRunFailureSignals, recordRunToolResults, newRunToolStats } from './finalize.js';
import { classifyFailureBucket } from '../failureTaxonomy.js';
import { createGateState } from '../completionGate.js';
import type { LoopState } from './state.js';
import type { ToolUseContentBlock, ToolResultContentBlock } from '../../ollama/types.js';

// ---------------------------------------------------------------------------
// Tests for finalize.ts (loop helper hardening).
//
// `finalize` does three things at loop teardown:
//   1. onToolChainFlush (optional — fires when defined)
//   2. onSuggestNextSteps (only when iteration > 1 AND suggestions > 0)
//   3. logDone + onDone (always)
//
// The private `generateNextStepSuggestions` isn't exported but it's
// exercised through finalize() by observing the onSuggestNextSteps
// callback payload.
// ---------------------------------------------------------------------------

function use(name: string, input: Record<string, unknown> = {}): ToolUseContentBlock {
  return { type: 'tool_use', id: `tu-${name}`, name, input };
}

function result(id: string, isError = false, content = 'ok'): ToolResultContentBlock {
  return { type: 'tool_result', tool_use_id: id, content, is_error: isError };
}

describe('finalize — plumbing', () => {
  it('always fires onDone and returns state.messages', () => {
    const onDone = vi.fn();
    const state = stubLoopState({ iteration: 2, messages: [{ role: 'user', content: 'hi' }] });
    const result = finalize(state, stubCallbacks({ onDone }));
    expect(onDone).toHaveBeenCalledOnce();
    expect(result).toBe(state.messages);
  });

  it('calls onToolChainFlush when the callback is defined', () => {
    const onToolChainFlush = vi.fn();
    finalize(stubLoopState({ iteration: 2 }), stubCallbacks({ onToolChainFlush }));
    expect(onToolChainFlush).toHaveBeenCalledOnce();
  });

  it('no-ops silently when onToolChainFlush is undefined', () => {
    expect(() => finalize(stubLoopState({ iteration: 2 }), stubCallbacks())).not.toThrow();
  });

  it('logs done with the iteration count via state.logger.logDone', () => {
    const logDone = vi.fn();
    const state = stubLoopState({
      iteration: 7,
      logger: { logDone, warn: vi.fn(), info: vi.fn() } as unknown as LoopState['logger'],
    });
    finalize(state, stubCallbacks());
    expect(logDone).toHaveBeenCalledWith(7);
  });
});

describe('finalize — next-step suggestions gating', () => {
  it('skips suggestions entirely when iteration <= 1 (single Q&A turn)', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 1,
      messages: [{ role: 'assistant', content: [use('write_file', { path: 'a.ts' })] }],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    expect(onSuggestNextSteps).not.toHaveBeenCalled();
  });

  it('skips suggestions when onSuggestNextSteps callback is undefined', () => {
    const state = stubLoopState({
      iteration: 3,
      messages: [{ role: 'assistant', content: [use('write_file', { path: 'a.ts' })] }],
    });
    expect(() => finalize(state, stubCallbacks())).not.toThrow();
  });

  it('skips the emit when the analysis produces zero suggestions', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      // Assistant turns with no tool_use — nothing to suggest.
      messages: [{ role: 'assistant', content: 'Just text, no tool calls.' }],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    expect(onSuggestNextSteps).not.toHaveBeenCalled();
  });
});

describe('finalize — suggestion contents', () => {
  it('suggests "Run tests" when files were written but no tests ran', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      messages: [{ role: 'assistant', content: [use('write_file', { path: 'a.ts' })] }],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    const suggestions = onSuggestNextSteps.mock.calls[0][0] as string[];
    expect(suggestions.some((s) => s.includes('Run tests'))).toBe(true);
  });

  it('does NOT suggest tests when run_tests already ran', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      messages: [{ role: 'assistant', content: [use('write_file', { path: 'a.ts' }), use('run_tests')] }],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    const suggestions = onSuggestNextSteps.mock.calls[0][0] as string[];
    expect(suggestions.some((s) => s.includes('Run tests'))).toBe(false);
  });

  it('suggests "Review errors" when any tool_result had is_error: true', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      messages: [
        { role: 'assistant', content: [use('write_file', { path: 'a.ts' })] },
        { role: 'user', content: [result('tu-write_file', true, 'permission denied')] },
      ],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    const suggestions = onSuggestNextSteps.mock.calls[0][0] as string[];
    expect(suggestions.some((s) => s.includes('Review errors'))).toBe(true);
  });

  it('suggests "Review the diff" when files were written', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      messages: [{ role: 'assistant', content: [use('edit_file', { path: 'a.ts' })] }],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    const suggestions = onSuggestNextSteps.mock.calls[0][0] as string[];
    expect(suggestions.some((s) => s.includes('Review the diff'))).toBe(true);
  });

  it('suggests "Apply the findings" when search_files ran but nothing was written', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      messages: [{ role: 'assistant', content: [use('search_files', { query: 'x' })] }],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    const suggestions = onSuggestNextSteps.mock.calls[0][0] as string[];
    expect(suggestions.some((s) => s.includes('Apply the findings'))).toBe(true);
  });

  it('caps suggestions at 3 even when every trigger fires', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      messages: [
        {
          role: 'assistant',
          content: [use('write_file', { path: 'a.ts' }), use('search_files', { query: 'x' })],
        },
        { role: 'user', content: [result('tu-write_file', true)] },
      ],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    const suggestions = onSuggestNextSteps.mock.calls[0][0] as string[];
    expect(suggestions.length).toBeLessThanOrEqual(3);
  });

  it('ignores string-content messages when scanning for tool_use (only array content has blocks)', () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({
      iteration: 3,
      messages: [{ role: 'assistant', content: 'This is just text with no tool calls.' }],
    });
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    expect(onSuggestNextSteps).not.toHaveBeenCalled(); // no tools scanned → no suggestions
  });
});

describe('finalize — F1 outcome classification', () => {
  it('reports null (success) for a natural completion', () => {
    const onOutcome = vi.fn();
    finalize(stubLoopState({ termination: 'natural' }), stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith(null, expect.objectContaining({ aborted: false }));
  });

  it('reports null for a user abort — and flags it, so the learner can discard it', () => {
    // The bucket cannot distinguish "the model succeeded" from "the user pressed
    // Stop": both are null. For the failure taxonomy that is right — an abort is
    // not the model's fault. For the capability learner it is poison, so the abort
    // travels alongside the bucket and gets thrown out. See modelPerformance.ts.
    const onOutcome = vi.fn();
    finalize(stubLoopState({ termination: 'aborted' }), stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith(null, expect.objectContaining({ aborted: true }));
  });

  it('reports timeout when the iteration cap was reached', () => {
    const onOutcome = vi.fn();
    finalize(stubLoopState({ termination: 'max-iterations' }), stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith('timeout', expect.anything());
  });

  it('reports timeout when resources ran out (token budget / request timeout)', () => {
    const onOutcome = vi.fn();
    finalize(stubLoopState({ termination: 'out-of-resources' }), stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith('timeout', expect.anything());
  });

  it('reports malformed-call when repair could not recover the tool calls', () => {
    const onOutcome = vi.fn();
    finalize(stubLoopState({ termination: 'stuck', unrepairedMalformedCalls: 2 }), stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith('malformed-call', expect.anything());
  });

  // #271: this used to report bad-reasoning, which hid that a loop control ended
  // the run, including runs that had already solved the task.
  it('reports loop-stopped for a stuck (cycle/burst) bail with healthy tool calls', () => {
    const onOutcome = vi.fn();
    const state = stubLoopState({
      termination: 'stuck',
      messages: [{ role: 'assistant', content: [use('read_file', { path: 'a.ts' })] }],
    });
    finalize(state, stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith('loop-stopped', expect.anything());
  });

  it('every loop termination value has an explicit bucket', () => {
    // natural → success; aborted → success (a user Stop); max-iterations and
    // out-of-resources → timeout; stuck → loop-stopped. Healthy tool calls, so no
    // more specific bucket applies.
    const msgs = [{ role: 'assistant' as const, content: [use('read_file', { path: 'a.ts' })] }];
    const bucketFor = (termination: 'natural' | 'aborted' | 'out-of-resources' | 'max-iterations' | 'stuck') => {
      const onOutcome = vi.fn();
      finalize(stubLoopState({ termination, messages: msgs }), stubCallbacks({ onOutcome }));
      return onOutcome.mock.calls[0][0];
    };
    expect(bucketFor('natural')).toBeNull();
    expect(bucketFor('aborted')).toBeNull();
    expect(bucketFor('max-iterations')).toBe('timeout');
    expect(bucketFor('out-of-resources')).toBe('timeout');
    expect(bucketFor('stuck')).toBe('loop-stopped');
  });

  it('counts the scaffolding interventions — the signal that keeps promotion honest', () => {
    // A model's success rate is measured WITH the scaffolding running, so success
    // alone can never justify REMOVING a guard — it may be succeeding because of
    // it. Counting how often the scaffolding actually had to fire is what lets the
    // learner tell "does not need help" from "is being helped". See modelPerformance.ts.
    const onOutcome = vi.fn();
    const state = stubLoopState({
      termination: 'natural',
      actionRepromptCount: 2,
      unrepairedMalformedCalls: 0,
      degenerateTurns: 1,
    });
    finalize(state, stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith(null, expect.objectContaining({ scaffoldInterventions: 3 }));
  });

  // #196: the total mixes gate injections (switched off with the gates) with
  // loop controls that run in every configuration, so a gates-off run reporting
  // a non-zero total read as scaffolding leaking into it.
  it('splits the interventions into verification gates and always-on loop controls', () => {
    const onOutcome = vi.fn();
    const gateState = createGateState();
    gateState.gateInjections = 2;
    const state = stubLoopState({
      termination: 'natural',
      gateState,
      actionRepromptCount: 1,
      unrepairedMalformedCalls: 1,
      degenerateTurns: 1,
      stubFixRetries: 1,
      unappliedEditNudged: true,
    } as Partial<LoopState>);
    finalize(state, stubCallbacks({ onOutcome }));
    expect(onOutcome).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ scaffoldInterventions: 7, verificationGates: 2, loopControls: 5 }),
    );
  });

  it('never lets an onOutcome throw block onDone', () => {
    const onDone = vi.fn();
    const onOutcome = vi.fn(() => {
      throw new Error('boom');
    });
    finalize(stubLoopState({ termination: 'natural' }), stubCallbacks({ onDone, onOutcome }));
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("a run's own tool calls (#567)", () => {
  // A follow-up run copies the chat history, earlier runs' tool calls included.
  const earlierRun = [
    { role: 'assistant' as const, content: [use('write_file', { path: 'a.ts' }), use('grep')] },
    { role: 'user' as const, content: [result('tu-write_file', true), result('tu-grep', true)] },
  ];

  it('counts only what recordRunToolResults recorded, not the copied history', () => {
    const state = stubLoopState({ termination: 'stuck', messages: earlierRun, runToolStats: newRunToolStats() });
    recordRunToolResults(state, [use('read_file')], [result('tu-read_file')]);
    const signals = buildRunFailureSignals(state);
    expect(signals.toolCalls).toBe(1);
    expect(signals.toolErrors).toBe(0);
  });

  it("suggests from this run's calls: an earlier run's write and errors do not count", () => {
    const onSuggestNextSteps = vi.fn();
    const state = stubLoopState({ iteration: 3, messages: earlierRun, runToolStats: newRunToolStats() });
    recordRunToolResults(state, [use('search_files')], [result('tu-search_files')]);
    finalize(state, stubCallbacks({ onSuggestNextSteps }));
    const suggestions = onSuggestNextSteps.mock.calls[0][0] as string[];
    expect(suggestions.some((s) => s.includes('Review errors'))).toBe(false);
    expect(suggestions.some((s) => s.includes('Run tests'))).toBe(false);
    expect(suggestions.some((s) => s.includes('Apply the findings'))).toBe(true);
  });

  it('records calls, errors and names across batches', () => {
    const state = stubLoopState();
    recordRunToolResults(state, [use('edit_file'), use('run_tests')], [result('a', true), result('b')]);
    recordRunToolResults(state, [use('edit_file')], [undefined]);
    expect(state.runToolStats).toMatchObject({ calls: 3, errors: 1 });
    expect([...state.runToolStats!.names].sort()).toEqual(['edit_file', 'run_tests']);
  });
});

describe('buildRunFailureSignals', () => {
  it('counts tool calls + errors from the message history', () => {
    const state = stubLoopState({
      termination: 'stuck',
      messages: [
        { role: 'assistant', content: [use('write_file', { path: 'a.ts' }), use('run_tests')] },
        { role: 'user', content: [result('tu-write_file', true), result('tu-run_tests', false)] },
      ],
    });
    const signals = buildRunFailureSignals(state);
    expect(signals.toolCalls).toBe(2);
    expect(signals.toolErrors).toBe(1);
  });

  it('flags gateExhausted when the gate spent its budget with edits outstanding', () => {
    const gateState = createGateState('do the thing');
    gateState.gateInjections = 2; // MAX_GATE_INJECTIONS
    gateState.editedFiles.add('src/a.ts');
    const state = stubLoopState({ termination: 'natural', gateState });
    expect(buildRunFailureSignals(state).gateExhausted).toBe(true);
  });

  it('does not flag gateExhausted when no files were edited', () => {
    const gateState = createGateState('do the thing');
    gateState.gateInjections = 2;
    const state = stubLoopState({ termination: 'natural', gateState });
    expect(buildRunFailureSignals(state).gateExhausted).toBe(false);
  });
});

// #271: every termination value maps to a bucket on purpose, and one added
// later without a mapping fails here instead of falling through silently.
describe('buildRunFailureSignals — every termination value has a bucket', () => {
  type Termination = NonNullable<LoopState['termination']>;
  const expected: Record<Termination | 'unset', ReturnType<typeof classifyFailureBucket>> = {
    natural: null,
    aborted: null,
    'out-of-resources': 'timeout',
    'max-iterations': 'timeout',
    stuck: 'loop-stopped',
    error: 'infra',
    unset: 'bad-reasoning',
  };

  it.each(Object.entries(expected))('%s -> %s', (termination, bucket) => {
    const state = stubLoopState({
      termination: termination === 'unset' ? undefined : (termination as Termination),
      terminationError: termination === 'error' ? 'OpenAI API request failed: 502 ' : undefined,
      gateState: createGateState(),
    });
    expect(classifyFailureBucket(buildRunFailureSignals(state))).toBe(bucket);
  });

  it('passes the error message through, so model-side errors keep their bucket', () => {
    const state = stubLoopState({
      termination: 'error',
      terminationError: 'Ollama error: XML syntax error on line 11: unexpected EOF',
      gateState: createGateState(),
    });
    expect(buildRunFailureSignals(state).runError).toBe('Ollama error: XML syntax error on line 11: unexpected EOF');
    expect(classifyFailureBucket(buildRunFailureSignals(state))).toBe('malformed-call');
  });

  it('a run that did not end on an error carries no runError', () => {
    expect(
      buildRunFailureSignals(stubLoopState({ termination: 'stuck', gateState: createGateState() })).runError,
    ).toBeUndefined();
  });
});
