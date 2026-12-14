import { describe, it, expect, vi } from 'vitest';
import { runStatusNote, withRunStatusNote, type RunStatusThreshold } from './runStatus.js';
import type { ToolResultContentBlock } from '../../ollama/types.js';

// #631: the model was never told how much of its run was left. Notes fire once
// per threshold: a quarter of the iterations left, 10 left; with a deadline, a
// quarter of the time left, 5 minutes left.

const T0 = 1_000_000;
const st = (iteration: number, maxIterations = 150, fired?: Set<RunStatusThreshold>) => ({
  iteration,
  maxIterations,
  startTime: T0,
  ...(fired ? { runStatusFired: fired } : {}),
});

describe('runStatusNote', () => {
  it('says nothing while more than a quarter of the iterations are left', () => {
    expect(runStatusNote(st(1))).toBeNull();
    expect(runStatusNote(st(111))).toBeNull(); // 39 left; a quarter of 150 rounds up to 38
  });

  it('fires at a quarter left, once, then at 10 left, once', () => {
    const fired = new Set<RunStatusThreshold>();
    const s = st(112, 150, fired); // 38 left
    expect(runStatusNote(s)).toBe(
      '[Run status: iteration 112 of 150, 38 left. If you have not made your change yet, make it now and leave time to check it.]',
    );
    s.iteration = 113;
    expect(runStatusNote(s)).toBeNull();
    s.iteration = 139;
    expect(runStatusNote(s)).toBeNull(); // 11 left
    s.iteration = 140;
    expect(runStatusNote(s)).toContain('iteration 140 of 150, 10 left');
    s.iteration = 145;
    expect(runStatusNote(s)).toBeNull();
  });

  it('reports only the final note when a short run starts inside both thresholds', () => {
    const fired = new Set<RunStatusThreshold>();
    expect(runStatusNote(st(1, 8, fired))).toContain('iteration 1 of 8, 7 left');
    expect(runStatusNote(st(2, 8, fired))).toBeNull();
  });

  it('says nothing on the last iteration, when no turn is left to use it', () => {
    expect(runStatusNote(st(150))).toBeNull();
  });

  it('adds the time left when the run has a deadline, at a quarter and at 5 minutes', () => {
    const fired = new Set<RunStatusThreshold>();
    const deadline = T0 + 40 * 60_000; // 40-minute task
    expect(runStatusNote(st(5, 150, fired), deadline, T0 + 20 * 60_000)).toBeNull();
    expect(runStatusNote(st(6, 150, fired), deadline, T0 + 30 * 60_000)).toBe(
      '[Run status: iteration 6 of 150, 144 left; about 10 min left. If you have not made your change yet, make it now and leave time to check it.]',
    );
    expect(runStatusNote(st(7, 150, fired), deadline, T0 + 31 * 60_000)).toBeNull();
    expect(runStatusNote(st(8, 150, fired), deadline, T0 + 35.5 * 60_000)).toContain('about 5 min left');
    expect(runStatusNote(st(9, 150, fired), deadline, T0 + 38 * 60_000)).toBeNull();
  });

  it('shares one note when an iteration and a time threshold cross on the same turn', () => {
    const fired = new Set<RunStatusThreshold>();
    const note = runStatusNote(st(140, 150, fired), T0 + 40 * 60_000, T0 + 36 * 60_000);
    expect(note).toContain('iteration 140 of 150, 10 left; about 4 min left');
    expect([...fired].sort()).toEqual(['iter-final', 'iter-quarter', 'time-final', 'time-quarter']);
  });

  it('ignores a deadline already past', () => {
    expect(runStatusNote(st(5), T0 + 60_000, T0 + 120_000)).toBeNull();
  });
});

describe('withRunStatusNote', () => {
  const results: ToolResultContentBlock[] = [
    { type: 'tool_result', tool_use_id: 'a', content: 'first' },
    { type: 'tool_result', tool_use_id: 'b', content: 'second' },
  ];

  it('appends the note to the last tool result and records the nudge', () => {
    const logDecision = vi.fn();
    const out = withRunStatusNote({ ...st(140), logger: { logDecision } as never }, results);
    expect(out[0]).toBe(results[0]);
    expect(out[1].content).toMatch(/^second\n\n\[Run status: iteration 140 of 150, 10 left\./);
    expect(results[1].content).toBe('second');
    expect(logDecision).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'reprompt', source: 'run-status', iteration: 140 }),
    );
  });

  it('returns the results unchanged when no note is due', () => {
    expect(withRunStatusNote(st(3), results)).toBe(results);
  });
});
