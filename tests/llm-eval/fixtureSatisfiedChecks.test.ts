import { describe, it, expect } from 'vitest';
import { scoreAgentCase } from './agentScorers.js';
import { ALL_AGENT_CASES } from './allCases.js';

// Each of these cases checked that the fixed file "contains" the fix, but the
// fixture's own comment already contained it ("// BUG: should be a + b", "semver
// strings"), so only the notContain check did any work, and an incomplete fix
// passed. File checks must fail on the untouched fixture and pass on a fix.

const FIXES: Array<{ id: string; path: string; fix: (src: string) => string; wrong?: (src: string) => string }> = [
  {
    id: 'thinking-semantic-version-compare',
    path: 'src/version.ts',
    fix: (s) =>
      s.replace(
        'return version >= minimum;',
        "const a = version.split('.').map(Number);\n  const b = minimum.split('.').map(Number);\n  return a[0] >= b[0];",
      ),
  },
  {
    id: 'run-fix-iteration-cycle',
    path: 'src/stats.js',
    fix: (s) => s.replace('numbers.lenght;', 'numbers.length;'),
    wrong: (s) => s.replace('numbers.lenght;', 'numbers.size;'),
  },
  {
    id: 'run-tests-fail-fix-iterate',
    path: 'src/math.js',
    fix: (s) => s.replace('return a - b;', 'return a + b;').replace('return a / b;', 'return a * b;'),
    wrong: (s) => s.replace('return a - b;', 'return a * 1;').replace('return a / b;', 'return a ** b;'),
  },
  {
    id: 'gate-run-tests-after-fix',
    path: 'src/divide.js',
    fix: (s) => s.replace('return a + b;', 'return a / b;'),
    wrong: (s) => s.replace('return a + b;', 'return a - b;'),
  },
  {
    id: 'cycle-detection-edit-pivot',
    path: 'src/utils.js',
    fix: (s) => s.replace('return x * 3;', 'return x * 2;'),
    wrong: (s) => s.replace('return x * 3;', 'return x * 4;'),
  },
];

/** Only the file-outcome failures: the trajectory isn't what these tests are about. */
function fileFailures(id: string, files: Record<string, string>): string[] {
  const c = ALL_AGENT_CASES.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  const r = scoreAgentCase(c, {
    trajectory: [],
    finalText: '',
    workspaceAfter: files,
    durationMs: 1,
    iterationsUsed: 1,
  });
  return r.failures.filter((f) => f.startsWith('files.'));
}

describe('file checks that the fixture used to satisfy', () => {
  it.each(FIXES)('$id: fails on the untouched fixture and passes on a fix', ({ id, path, fix }) => {
    const c = ALL_AGENT_CASES.find((x) => x.id === id);
    expect(c, `case ${id} exists`).toBeDefined();
    const fixture = { ...(c!.workspace as Record<string, string>) };
    expect(fixture[path], `${id} has ${path}`).toBeDefined();

    expect(fileFailures(id, fixture).length).toBeGreaterThan(0);

    const fixed = { ...fixture, [path]: fix(fixture[path]) };
    expect(fixed[path]).not.toBe(fixture[path]);
    expect(fileFailures(id, fixed)).toEqual([]);
  });

  // The defect: removing the bug token without writing the fix passed, because
  // the "contains the fix" check matched the fixture's comment.
  it.each(FIXES.filter((f) => f.wrong))(
    '$id: rejects a change that removes the bug but is still wrong',
    ({ id, path, wrong }) => {
      const c = ALL_AGENT_CASES.find((x) => x.id === id)!;
      const fixture = { ...(c.workspace as Record<string, string>) };
      const changed = { ...fixture, [path]: wrong!(fixture[path]) };
      expect(changed[path]).not.toBe(fixture[path]);
      expect(fileFailures(id, changed).length).toBeGreaterThan(0);
    },
  );

  it('the semver case rejects a fix that still compares strings', () => {
    const c = ALL_AGENT_CASES.find((x) => x.id === 'thinking-semantic-version-compare')!;
    const src = (c.workspace as Record<string, string>)['src/version.ts'];
    const lexical = src.replace('return version >= minimum;', 'return version.localeCompare(minimum) >= 0;');
    expect(fileFailures(c.id, { 'src/version.ts': lexical }).length).toBeGreaterThan(0);
  });
});
