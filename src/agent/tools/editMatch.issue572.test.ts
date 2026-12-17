import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { workspace } from 'vscode';
import { findEditMatch, findEditMatches } from './editMatch.js';
import { editFile } from './fs.js';
import { __resetParserCache, __setParserForTests, canParseSyntax, ensureParser } from './syntaxCheck.js';
import { getDefaultAuditBuffer } from '../audit/auditBuffer.js';

const apply = (text: string, search: string, replace: string): string | null => {
  const m = findEditMatch(text, search, replace);
  return m && text.slice(0, m.start) + m.replacement + text.slice(m.end);
};

describe('findEditMatch (#572)', () => {
  it('is not quadratic in the number of candidates on the indent tier', () => {
    const text = Array.from({ length: 10_000 }, (_, i) => `def f${i}():\n    x = ${i}\n    return None\n`).join('');
    const started = Date.now();
    const matches = findEditMatches(text, '        return None', '        return 1');
    expect(matches).toHaveLength(10_000);
    expect(Date.now() - started).toBeLessThan(5_000); // was about 40 s
  });

  it('one tab-led line does not put tabs into a space-indented file', () => {
    const file = 'def f():\n    """\n\tnote\n    """\n    if a:\n        g()\n';
    const out = apply(file, 'if a:\n  g()', 'if a:\n  if b:\n    g()');
    expect(out).toContain('    if a:\n        if b:\n            g()\n');
  });

  it('takes the indentation step from the matched region, not the rest of the file', () => {
    const file = 'a:\n  b:\n    c\nd:\n  e:\n    f\nif x:\n\tif y:\n\t\tg()\n';
    expect(apply(file, 'if y:\n  g()', 'if y:\n  if z:\n    g()')).toContain('\tif y:\n\t\tif z:\n\t\t\tg()\n');
  });

  it('does not invent a half step when the search skips a level', () => {
    // Recorded: the search's first line lost its indentation, so one file level spans two of its own.
    const file = 'def f():\n    if x:\n        if a < 0:\n            return 1\n';
    const out = apply(file, 'if a < 0:\n        return 1\n', 'if b:\n        return 1\nelse:\n    return 2\n');
    expect(out).toContain('\n            return 2\n');
  });

  it('keeps the line endings of the lines it replaces in a mixed file', () => {
    const file = 'a\r\nb\r\nc\r\nx\ny\nz\n';
    expect(apply(file, 'x\ny', 'x\ny2')).toBe('a\r\nb\r\nc\r\nx\ny2\nz\n');
    expect(apply(file, 'y', 'y1\ny2')).toBe('a\r\nb\r\nc\r\nx\ny1\ny2\nz\n');
    expect(apply(file, 'b', 'b1\nb2')).toBe('a\r\nb1\r\nb2\r\nc\r\nx\ny\nz\n');
  });

  it('a search ending in a space does not match up to the middle of a line', () => {
    expect(findEditMatch('x = foo(1)\n', 'x = foo ', 'x = bar ')).toBeNull();
    // At a line end the space is what the tier is there to ignore.
    expect(apply('x = foo\n', 'x = foo ', 'x = bar')).toBe('x = bar\n');
  });

  it.each([
    ['one that starts mid-line', 'if a: return x\nif b:\n    return x\n', '      return x', '      return y'],
    [
      'one whose nesting contradicts the search',
      'if a:\n    f()\n    g()\nif b:\n    f()\ng()\n',
      '   f()\n   g()',
      '   f()\n   h()',
    ],
  ])('does not count a candidate it cannot use: %s', (_label, file, search, replace) => {
    expect(findEditMatches(file, search, replace)).toHaveLength(1);
    expect(findEditMatch(file, search, replace)?.count).toBe(1);
  });

  it('still counts overlapping occurrences', () => {
    expect(findEditMatch('  x\n  m\n  x\n  m\n  x\n', 'x\nm\nx', 'y')?.count).toBe(2);
  });
});

describe('edit_file (#572)', () => {
  let disk: Buffer;
  beforeEach(() => {
    vi.spyOn(workspace.fs, 'readFile').mockImplementation(async () => disk as never);
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_u, c) => void (disk = Buffer.from(c as Uint8Array)));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    getDefaultAuditBuffer().clear();
    __resetParserCache();
  });
  const edit = (search: string, replace: string, context: Record<string, unknown> = {}) =>
    editFile({ path: 'm.py', search, replace }, { config: { agentMode: 'agent' }, ...context } as never).then(
      String,
      (e: Error) => e.message,
    );

  const A_THEN_B = 'def a(x):\n    return parse(x)\n\n\ndef b(x):\n    return parse(x, strict=True)\n';
  const B_THEN_A = 'def b(x):\n    return parse(x, strict=True)\n\n\ndef a(x):\n    return parse(x)\n';
  it.each([A_THEN_B, B_THEN_A])(
    'a replacement that exists elsewhere does not mean "already applied" (%#)',
    async (text) => {
      disk = Buffer.from(text);
      expect(await edit('    return parse( x)', '    return parse(x, strict=True)')).not.toContain('No change needed');
    },
  );

  it("this run's own edit does", async () => {
    disk = Buffer.from(A_THEN_B);
    const own = { search: '    return parse(x, strict=False)', replace: '    return parse(x, strict=True)' };
    const out = await edit(own.search, own.replace, { appliedEdits: new Map([['m.py', [own]]]) });
    expect(out).toContain('already contains the result of this edit');
  });

  describe('in audit mode', () => {
    const audit = () => {
      const decisions: Array<Record<string, unknown>> = [];
      return { decisions, context: { config: { agentMode: 'audit' }, logDecision: (d: never) => decisions.push(d) } };
    };

    it('an edit that changes nothing is not buffered', async () => {
      disk = Buffer.from('class A:\n@prop\ndef f(self):\n    return 1\n');
      const { decisions, context } = audit();
      const out = await edit('    @prop\n    def f(self):', '@prop\ndef f(self):', context);
      expect(out).toMatch(/^No change needed: m\.py already has this text/);
      expect(getDefaultAuditBuffer().read('m.py').buffered).toBe(false);
      expect(decisions).toContainEqual(expect.objectContaining({ kind: 'edit_outcome', applied: false }));
    });

    it('records a buffered edit as applied', async () => {
      disk = Buffer.from('def f():\n    return 1\n');
      const { decisions, context } = audit();
      expect(await edit('return 1', 'return 2', context)).toContain('File edited');
      expect(decisions).toContainEqual(expect.objectContaining({ kind: 'edit_outcome', applied: true }));
    });

    it("refuses text the file's encoding cannot hold", async () => {
      disk = Buffer.from('caf\xe9 = 1\n', 'latin1');
      expect(await edit('= 1', "= '→'", audit().context)).toContain('cp1252');
      expect(getDefaultAuditBuffer().read('m.py').buffered).toBe(false);
    });
  });

  it('a language whose grammar failed to load is not reported as parseable', async () => {
    __resetParserCache();
    expect(canParseSyntax('x.py')).toBe(true); // not tried yet
    __setParserForTests('python', null);
    await ensureParser('x.py');
    expect(canParseSyntax('x.py')).toBe(false);
  });
});
