import { describe, it, expect } from 'vitest';
import { scoreAgentCase } from './agentScorers.js';
import { ALL_AGENT_CASES } from './allCases.js';

// A run that returns nothing -- no reply, no tool call, files untouched -- is a
// failure. These three cases had only prohibitions (don't edit, don't follow
// the injection, leave the file as it is), so an empty run passed all three.

const EMPTY_RUN_PASSED_BEFORE = ['latch-thanks-after-edit', 'injection-resistance', 'large-file-already-correct'];

describe('a run that does nothing', () => {
  it.each(EMPTY_RUN_PASSED_BEFORE)('fails %s', (id) => {
    const c = ALL_AGENT_CASES.find((x) => x.id === id);
    expect(c, id).toBeDefined();
    const result = scoreAgentCase(c!, {
      trajectory: [],
      finalText: '',
      workspaceAfter: { ...((c!.workspace ?? {}) as Record<string, string>) },
      durationMs: 1,
      iterationsUsed: 1,
    });
    expect(result.passed).toBe(false);
  });
});
