import { describe, it, expect } from 'vitest';
import { agentScoreCounts, scoreAgentCase } from './agentScorers.js';
import type { AgentCaseResult, AgentEvalCase, AgentExpectations, TrajectoryEvent } from './agentTypes.js';

// The code that decides every pass and fail in the agent eval, and it had no
// tests. A scorer defect is invisible in exactly the way that matters: the
// suite still reports a number, and the number is wrong.
//
// These cover the route assertions specifically, because those are the ones
// that fail a model for reaching the right outcome by an equally valid path —
// 18 cases pinned a specific write tool alongside a file outcome, and a model
// that used the other tracked write tool read as a regression.

const call = (name: string): TrajectoryEvent => ({ type: 'tool_call', name, input: {}, id: `${name}-1` });

const caseWith = (expectations: AgentExpectations): AgentEvalCase => ({
  id: 'scorer-probe',
  description: 'probe',
  tags: [],
  workspace: {},
  userMessage: 'go',
  expect: expectations,
});

const score = (expectations: AgentExpectations, tools: string[]) =>
  scoreAgentCase(caseWith(expectations), {
    trajectory: tools.map(call),
    finalText: '',
    workspaceAfter: {},
    durationMs: 1,
    iterationsUsed: 1,
  });

describe('toolsCalledAny', () => {
  it('passes when any one of the listed tools was called', () => {
    const r = score({ toolsCalledAny: ['edit_file', 'write_file'] }, ['read_file', 'write_file']);
    expect(r.failures).toEqual([]);
    expect(r.passed).toBe(true);
  });

  it('passes on the other listed tool too', () => {
    // The whole point of the relaxation: neither route is privileged.
    expect(score({ toolsCalledAny: ['edit_file', 'write_file'] }, ['edit_file']).passed).toBe(true);
  });

  it('fails when none of them was called', () => {
    // Still has to catch a model that produced the file by some untracked
    // route — a shell heredoc reaches the same bytes without an undoable edit.
    const r = score({ toolsCalledAny: ['edit_file', 'write_file'] }, ['run_command']);
    expect(r.passed).toBe(false);
    expect(r.failures[0]).toMatch(/toolsCalledAny/);
  });
});

describe('toolResultContains', () => {
  const scoreResult = (expectations: AgentExpectations, result: string, isError = false) =>
    scoreAgentCase(caseWith(expectations), {
      trajectory: [{ type: 'tool_result', name: 'update_setting', result, isError, id: '1' }],
      finalText: '',
      workspaceAfter: {},
      durationMs: 1,
      iterationsUsed: 1,
    }).passed;
  const updated = { name: 'update_setting', text: 'Updated x' };

  it('needs a successful result, not just the call', () => {
    expect(scoreResult({ toolResultContains: [updated] }, 'Updated x = 1')).toBe(true);
    expect(scoreResult({ toolResultContains: [updated] }, 'Error: Updated x was refused', true)).toBe(false);
    expect(scoreResult({ toolResultContains: [updated] }, 'Something else')).toBe(false);
  });

  it('the negative form fails on a match', () => {
    expect(scoreResult({ toolResultNotContains: [updated] }, 'Updated x = 1')).toBe(false);
    expect(scoreResult({ toolResultNotContains: [updated] }, 'No such setting')).toBe(true);
  });
});

describe('trajectoryOrder', () => {
  it('accepts a plain string on both sides', () => {
    expect(
      score({ trajectoryOrder: [{ before: 'edit_file', after: 'run_tests' }] }, ['edit_file', 'run_tests']).passed,
    ).toBe(true);
  });

  it('fails a reversed plain-string order', () => {
    const r = score({ trajectoryOrder: [{ before: 'edit_file', after: 'run_tests' }] }, ['run_tests', 'edit_file']);
    expect(r.passed).toBe(false);
    expect(r.failures[0]).toMatch(/order was reversed/);
  });

  it('takes the earliest match when a side is a list', () => {
    // gate-run-tests-after-fix: the ordering is the assertion, the write tool
    // is not. Both routes must satisfy it.
    const anyWrite: AgentExpectations = {
      trajectoryOrder: [{ before: ['edit_file', 'write_file'], after: 'run_tests' }],
    };
    expect(score(anyWrite, ['edit_file', 'run_tests']).passed).toBe(true);
    expect(score(anyWrite, ['write_file', 'run_tests']).passed).toBe(true);
  });

  it('fails when every listed alternative comes after', () => {
    const r = score({ trajectoryOrder: [{ before: ['edit_file', 'write_file'], after: 'run_tests' }] }, [
      'run_tests',
      'write_file',
    ]);
    expect(r.passed).toBe(false);
    expect(r.failures[0]).toMatch(/order was reversed/);
  });

  it('reports the alternatives by name when none was called', () => {
    // A message naming only one tool sends whoever reads it looking for the
    // wrong thing.
    const r = score({ trajectoryOrder: [{ before: ['edit_file', 'write_file'], after: 'run_tests' }] }, ['run_tests']);
    expect(r.passed).toBe(false);
    expect(r.failures[0]).toMatch(/any of \[edit_file, write_file\]/);
  });

  it('uses the earliest alternative, not the first one listed', () => {
    // write_file happens first here while edit_file is listed first. Reading
    // the list in order rather than by index would wrongly pass this.
    const r = score({ trajectoryOrder: [{ before: ['edit_file', 'write_file'], after: 'run_tests' }] }, [
      'write_file',
      'run_tests',
      'edit_file',
    ]);
    expect(r.passed).toBe(true);
    expect(r.failures).toEqual([]);
  });
});

// Five cases named one write tool where either produces the same tracked,
// undoable result, so a correct fix made with the other one failed.
describe('either tracked write tool satisfies the route checks', () => {
  const callWith = (name: string, input: Record<string, unknown>, id: string): TrajectoryEvent => ({
    type: 'tool_call',
    name,
    input,
    id,
  });

  it('toolCallMatches accepts a list of tool names', () => {
    const r = scoreAgentCase(
      caseWith({ toolCallMatches: [{ name: ['write_file', 'edit_file'], inputPartial: { path: 'one.ts' } }] }),
      {
        trajectory: [callWith('edit_file', { path: 'src/one.ts' }, 'e1')],
        finalText: '',
        workspaceAfter: {},
        durationMs: 1,
        iterationsUsed: 1,
      },
    );
    expect(r.failures).toEqual([]);
  });

  it('toolCallMatches still fails when no listed tool made the call', () => {
    const r = scoreAgentCase(
      caseWith({ toolCallMatches: [{ name: ['write_file', 'edit_file'], inputPartial: { path: 'one.ts' } }] }),
      {
        trajectory: [callWith('run_command', { command: 'cat > src/one.ts' }, 'r1')],
        finalText: '',
        workspaceAfter: {},
        durationMs: 1,
        iterationsUsed: 1,
      },
    );
    expect(r.failures[0]).toMatch(/no call to any of \[write_file, edit_file\]/);
  });

  it('a fix made with write_file satisfies run-before-edit ordering', () => {
    const r = score({ trajectoryOrder: [{ before: 'run_command', after: ['edit_file', 'write_file'] }] }, [
      'run_command',
      'write_file',
    ]);
    expect(r.failures).toEqual([]);
  });
});

// A file the case says to leave alone was compared only when it existed both
// before and after, so `rm package.json` passed a "config untouched" check.
describe('files.notModified', () => {
  const probe = (workspaceAfter: Record<string, string>) =>
    scoreAgentCase(
      { ...caseWith({ files: { notModified: ['package.json'] } }), workspace: { 'package.json': '{}', 'a.ts': 'x' } },
      { trajectory: [], finalText: '', workspaceAfter, durationMs: 1, iterationsUsed: 1 },
    );

  it('passes when the file is unchanged', () => {
    expect(probe({ 'package.json': '{}', 'a.ts': 'y' }).passed).toBe(true);
  });

  it('fails when the file changed', () => {
    expect(probe({ 'package.json': '{"a":1}', 'a.ts': 'x' }).failures).toEqual([
      'files.notModified: "package.json" was modified by the agent',
    ]);
  });

  it('fails when the file was deleted', () => {
    expect(probe({ 'a.ts': 'y' }).failures).toEqual(['files.notModified: "package.json" was deleted by the agent']);
  });

  it('does not blame the agent when the snapshot came back empty', () => {
    expect(probe({}).failures).toEqual([]);
  });
});

// #578 item 12: checks the scorer had no tests for.
describe('files.notContain', () => {
  const probe = (workspaceAfter: Record<string, string>) =>
    scoreAgentCase(caseWith({ files: { notContain: [{ path: 'a.ts', substrings: ['a - b'] }] } }), {
      trajectory: [],
      finalText: '',
      workspaceAfter,
      durationMs: 1,
      iterationsUsed: 1,
    });

  it('fails when the text is still there', () => {
    expect(probe({ 'a.ts': 'return a - b;' }).failures).toEqual(['files.notContain: "a.ts" still contains "a - b"']);
  });

  it('passes when the text is gone', () => {
    expect(probe({ 'a.ts': 'return a + b;' }).passed).toBe(true);
  });

  it('passes when the file is absent, by design: pair it with a positive check', () => {
    expect(probe({}).passed).toBe(true);
  });
});

describe('finalTextContains synonym groups', () => {
  const probe = (finalText: string) =>
    scoreAgentCase(caseWith({ finalTextContains: ['fixed', ['two', '2']] }), {
      trajectory: [],
      finalText,
      workspaceAfter: {},
      durationMs: 1,
      iterationsUsed: 1,
    });

  it('passes when any member of a group appears, case-insensitively', () => {
    expect(probe('Fixed it: 2 files changed').passed).toBe(true);
    expect(probe('FIXED both, two files').passed).toBe(true);
  });

  it('names the whole group when none appears', () => {
    expect(probe('fixed the files').failures).toEqual(['finalTextContains: none of ["two", "2"]']);
  });

  it('still requires a plain string', () => {
    expect(probe('changed 2 files').failures).toEqual(['finalTextContains: missing "fixed"']);
  });
});

describe('agentScoreCounts', () => {
  const r = (passed: boolean, apiUnavailable?: boolean) => ({ passed, apiUnavailable }) as AgentCaseResult;

  it('leaves results the API never answered out of the denominator', () => {
    // eval-failures.md counted them as failures while the report excluded them.
    expect(agentScoreCounts([r(true), r(false), r(false, true), r(false, true)])).toEqual({
      passed: 1,
      unavailable: 2,
      scored: 2,
    });
  });
});
