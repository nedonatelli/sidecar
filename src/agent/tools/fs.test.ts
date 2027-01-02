import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  writeFile,
  editFile,
  readFile,
  applyReadView,
  editFileDef,
  fsTools,
  droppedTopLevelDefinitions,
  keptLineShare,
  findIntentTarget,
  containsIgnoringLineEnds,
} from './fs.js';
import { AuditBuffer, __setDefaultAuditBufferForTests } from '../audit/auditBuffer.js';
import * as settings from '../../config/settings.js';
import { workspace } from 'vscode';

/**
 * editFile THROWS on failure (v0.119: returned "Error: …" strings were recorded
 * by the executor as is_error=false, so failed edits looked like successes to
 * bounce escalation, cycle detection, and the completion gate). These tests
 * assert on the message either way, so capture both outcomes uniformly.
 */
const editMsg = async (...args: Parameters<typeof editFile>): Promise<string> =>
  editFile(...args).catch((e: Error) => e.message);
/**
 * write_file THROWS on a refusal (clobber guard, unverified-rewrite guard,
 * sensitive path) — returned "NOT applied" strings were recorded by the
 * executor as is_error=false, so a refused write looked like a success to the
 * loop's error accounting. Capture either outcome for assertions.
 */
const writeMsg = async (...args: Parameters<typeof writeFile>): Promise<string> =>
  writeFile(...args).catch((e: Error) => e.message);

describe('applyReadView — line ranges + mode', () => {
  const file = 'line1\nline2\nline3\nline4\nline5';

  it('returns the full text when no range or mode is given', () => {
    expect(applyReadView(file, undefined)).toBe(file);
  });

  it('returns a 1-based inclusive line range with NO line-number prefixes', () => {
    expect(applyReadView(file, undefined, 2, 4)).toBe('line2\nline3\nline4');
  });

  it('start_line alone reads to end of file', () => {
    expect(applyReadView(file, undefined, 4)).toBe('line4\nline5');
  });

  it('end_line alone reads from line 1', () => {
    expect(applyReadView(file, undefined, undefined, 2)).toBe('line1\nline2');
  });

  it('clamps an end_line past EOF instead of erroring', () => {
    expect(applyReadView(file, undefined, 4, 999)).toBe('line4\nline5');
  });

  it('reports a start_line past EOF rather than returning empty', () => {
    expect(applyReadView(file, undefined, 99, 100)).toContain('past the end');
  });

  it('reports an inverted range', () => {
    expect(applyReadView(file, undefined, 4, 2)).toContain('empty range');
  });

  it('a line range takes precedence over mode (raw lines, not outlined)', () => {
    expect(applyReadView(file, 'outline', 1, 2)).toBe('line1\nline2');
  });
});

describe('writeFile audit mode', () => {
  let buf: AuditBuffer;
  let getConfigSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    buf = new AuditBuffer();
    __setDefaultAuditBufferForTests(buf);
    getConfigSpy = vi.spyOn(settings, 'getConfig');
  });

  afterEach(() => {
    __setDefaultAuditBufferForTests(null);
    getConfigSpy.mockRestore();
  });

  it('buffers write to AuditBuffer when agentMode is audit', async () => {
    getConfigSpy.mockReturnValue({ agentMode: 'audit' } as never);
    const context = { config: { agentMode: 'audit' } as never };
    const result = await writeMsg({ path: 'src/app.ts', content: 'const x = 1;' }, context);
    expect(result).toContain('buffered for audit review');
    expect(buf.read('src/app.ts').buffered).toBe(true);
  });

  it('buffers write with correct content', async () => {
    getConfigSpy.mockReturnValue({ agentMode: 'audit' } as never);
    const context = { config: { agentMode: 'audit' } as never };
    await writeFile({ path: 'src/foo.ts', content: 'hello world' }, context);
    const state = buf.read('src/foo.ts');
    expect(state.buffered).toBe(true);
    expect(state.content).toBe('hello world');
  });

  it('does not buffer when agentMode is not audit', async () => {
    getConfigSpy.mockReturnValue({ agentMode: 'autonomous' } as never);
    const context = { config: { agentMode: 'autonomous' } as never };
    // Will try to do a real write, but we don't care — we just verify the buffer is empty
    await writeFile({ path: 'src/x.ts', content: 'data' }, context).catch(() => {});
    expect(buf.read('src/x.ts').buffered).toBe(false);
  });
});

describe('editFile audit mode', () => {
  let buf: AuditBuffer;
  let getConfigSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    buf = new AuditBuffer();
    __setDefaultAuditBufferForTests(buf);
    getConfigSpy = vi.spyOn(settings, 'getConfig');
  });

  afterEach(() => {
    __setDefaultAuditBufferForTests(null);
    getConfigSpy.mockRestore();
  });

  it('edits buffered content in AuditBuffer when agentMode is audit', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    // First write a file to the buffer
    await buf.write('src/edit.ts', 'const old = 1;\nconst keep = 2;', async () => undefined);
    // Then edit it
    const result = await editMsg(
      { path: 'src/edit.ts', search: 'const old = 1;', replace: 'const new_ = 99;' },
      context,
    );
    expect(result).toContain('buffered for audit review');
    const state = buf.read('src/edit.ts');
    expect(state.content).toContain('const new_ = 99;');
  });

  it('returns error when search text not found in buffered content', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/edit2.ts', 'const keep = 1;', async () => undefined);
    const err = await editMsg({ path: 'src/edit2.ts', search: 'NOT_IN_FILE', replace: 'replacement' }, context).catch(
      (e: Error) => e.message,
    );
    expect(err).toContain('edit_file failed');
  });

  it('empty search gets the directive add-code error, not "appears N times"', async () => {
    // search:"" fell through to the multiple-match branch — an empty string
    // "appears" at every character, so the model was told "appears 69 times,
    // add more surrounding context": unactionable with no string to add
    // context to. qwen2.5-coder's and llama3.2's standard add-code move on
    // the calculator session (search="" + new functions in replace).
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/calc.py', 'def add(a, b):\n    return a + b\n', async () => undefined);
    const err = await editMsg({ path: 'src/calc.py', search: '', replace: 'def multiply(a, b):' }, context).catch(
      (e: Error) => e.message,
    );
    expect(err).toContain("'search' is empty");
    expect(err).toContain('write_file');
    expect(err).not.toContain('appears');
    // The rescue path must not teach a field the schema no longer declares.
    // It did: it told the model to retry with `insert_after`, which is not a
    // synonym for `replace` either, so the payload was dropped and the retry
    // failed the same way. An error message is prompt surface.
    expect(err).not.toContain('insert_after');
    expect(err).not.toContain('insert_before');
    // What it must teach instead: repeat the anchor inside `replace`.
    expect(err).toContain('replace');
    expect(buf.read('src/calc.py').content).toBe('def add(a, b):\n    return a + b\n');
  });

  it('returns error when search string appears multiple times in buffered content', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/multi.ts', 'const x = 1;\nconst x = 1;\n', async () => undefined);
    const err = await editMsg({ path: 'src/multi.ts', search: 'const x = 1;', replace: 'const y = 2;' }, context).catch(
      (e: Error) => e.message,
    );
    expect(err).toContain('appears 2 times');
    expect(err).toContain('NOT modified');
    // File must be unchanged
    expect(buf.read('src/multi.ts').content).toBe('const x = 1;\nconst x = 1;\n');
  });

  it('returns error when search and replace are identical (no-op guard)', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/noop.ts', 'const x = 1;', async () => undefined);
    const err = await editMsg({ path: 'src/noop.ts', search: 'const x = 1;', replace: 'const x = 1;' }, context).catch(
      (e: Error) => e.message,
    );
    expect(err).toContain('identical');
    // File must be unchanged
    const state = buf.read('src/noop.ts');
    expect(state.content).toBe('const x = 1;');
  });

  // search===replace arrives from two opposite mistakes, and the correction for
  // one is wrong for the other. Measured on gemma4:e4b in
  // `rename-function-across-callers`: it sent the file's CURRENT import line in
  // both fields, and the tool answered "COPY THIS INTO YOUR search FIELD"
  // followed by the very text it had just sent — pointing it at the one field
  // it had right. It recovered on iteration 11 of 12 and ran out of budget
  // before finishing the rename.

  it('search===replace with text already in the file: points at replace, not search', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write(
      'src/imp.ts',
      "import { formatDate } from './dateUtils.js';\nconst x = 1;\n",
      async () => undefined,
    );
    const err = await editMsg(
      {
        path: 'src/imp.ts',
        search: "import { formatDate } from './dateUtils.js';",
        replace: "import { formatDate } from './dateUtils.js';",
      },
      context,
    ).catch((e: Error) => e.message);
    expect(err).toContain('search field is CORRECT');
    expect(err).toContain('replace');
    // Must NOT tell the model to fix the field it got right.
    expect(err).not.toContain('COPY THIS INTO YOUR search FIELD');
  });

  it('search===replace with text NOT in the file: still points at search', async () => {
    // The original shape — the model wrote its intended new text in both
    // fields, so `search` is the one to correct. Relaxing this would trade one
    // misdirection for the opposite one.
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/imp2.ts', 'const alpha = 1;\n', async () => undefined);
    const err = await editMsg(
      { path: 'src/imp2.ts', search: 'const bravo = 2;', replace: 'const bravo = 2;' },
      context,
    ).catch((e: Error) => e.message);
    expect(err).toContain('identical');
    expect(err).not.toContain('search field is CORRECT');
  });

  // #328: on a CRLF file an LF search never satisfied includes(), so a correct
  // anchor was diagnosed as NOT in the file and the model was shown its own
  // text as "the text CURRENTLY in the file" (76 of 82 such replayed no-ops).
  it('search===replace on a CRLF file: an LF search that matches is still CORRECT', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write(
      'src/crlf.py',
      'def a():\r\n    x = 1\r\n    return x\r\n\r\ndef b():\r\n    pass\r\n',
      async () => undefined,
    );
    const search = '    x = 1\n    return x';
    const err = await editMsg({ path: 'src/crlf.py', search, replace: search }, context);
    expect(err).toContain('search field is CORRECT');
    expect(err).not.toContain('COPY THIS INTO YOUR search FIELD');
    expect(err).not.toContain('CURRENTLY in the file');
  });

  it('search===replace with trailing whitespace in the file: still CORRECT', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/trail.py', 'x = 1   \ny = 2\n', async () => undefined);
    const err = await editMsg({ path: 'src/trail.py', search: 'x = 1\ny = 2', replace: 'x = 1\ny = 2' }, context);
    expect(err).toContain('search field is CORRECT');
  });

  // #162 ML-21: the dropped-definition guard refused edits that could not apply.
  describe('dropped-definition guard runs only where the edit would write (#162)', () => {
    const ctx = () => ({ config: { agentMode: 'audit' } as never });

    it("the issue's case: an edit that already landed gets 'No change needed', not a dropped-definition refusal", async () => {
      await buf.write(
        'cart.py',
        'class Cart:\n    def total(self):\n        return round(sum(self.items), 2)\n',
        async () => undefined,
      );
      const msg = await editMsg(
        {
          path: 'cart.py',
          search: '    def total(self):\n        return sum(self.items)',
          replace: '        return round(sum(self.items), 2)',
        },
        ctx(),
      );
      expect(msg).toContain('No change needed');
      expect(msg).not.toContain('drops the line');
    });

    it('a search that is not in the file gets the not-found answer', async () => {
      await buf.write('nf.py', 'def other():\n    return 1\n', async () => undefined);
      const msg = await editMsg(
        { path: 'nf.py', search: 'def total(self):\n    return 0', replace: '    return 42' },
        ctx(),
      );
      expect(msg).not.toContain('drops the line');
      expect(msg).toMatch(/not found|does not appear in the file|nearest/i);
    });

    it('a search that matches and drops a definition is still refused, and writes nothing', async () => {
      const original = 'def total(items):\n    return sum(items)\n';
      await buf.write('m.py', original, async () => undefined);
      const msg = await editMsg(
        {
          path: 'm.py',
          search: 'def total(items):\n    return sum(items)',
          replace: '    return round(sum(items), 2)',
        },
        ctx(),
      );
      expect(msg).toContain('drops the line `def total(items):`');
      expect(buf.read('m.py').content).toBe(original);
    });
  });

  // #334: scikit-learn-10949 replaced `import numpy as np` while np stayed in use.
  it('refuses an edit that removes an import the file still uses, and writes nothing', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    const original = 'import warnings\nimport numpy as np\n\ndef f(x):\n    return np.asarray(x)\n';
    await buf.write('pkg/validation.py', original, async () => undefined);
    const err = await editMsg(
      { path: 'pkg/validation.py', search: 'import numpy as np', replace: 'import pandas as pd' },
      context,
    );
    expect(err).toContain('removes `import numpy as np`, but `np` is still used');
    expect(buf.read('pkg/validation.py').content).toBe(original);
    // Adding the new import alongside the old one is fine.
    const ok = await editMsg(
      { path: 'pkg/validation.py', search: 'import numpy as np', replace: 'import numpy as np\nimport pandas as pd' },
      context,
    );
    expect(ok).not.toContain('refused');
    expect(buf.read('pkg/validation.py').content).toContain('import pandas as pd');
  });

  // #336 canary: django-11583 resubmitted a refused edit 8 times, each answered
  // identically, then rewrote the file with write_file around the guard.
  it('says so when the same refused edit is sent again', async () => {
    const context = { config: { agentMode: 'audit' } as never, editFailureSignatures: new Map<string, string>() };
    await buf.write('pkg/auto.py', 'import os\nfrom pathlib import Path\n\np = Path(".")\n', async () => undefined);
    const call = { path: 'pkg/auto.py', search: 'from pathlib import Path', replace: 'import os.path' };
    const first = await editMsg(call, context);
    expect(first).toContain('removes `from pathlib import Path`');
    expect(first).not.toContain('refused 2 times');
    const second = await editMsg(call, context);
    expect(second).toContain('This is the same call refused 2 times in a row');
    expect(second).toContain('keep `from pathlib import Path`, or first remove every use of `Path`');
  });

  it('refuses a write_file rewrite that drops a still-used import (the way around the edit guard)', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    const original = 'from pathlib import Path\n\ndef f(x):\n    return Path(x).resolve()\n';
    await buf.write('pkg/auto2.py', original, async () => undefined);
    const err = await writeMsg(
      { path: 'pkg/auto2.py', content: 'import os.path\n\ndef f(x):\n    return Path(x).resolve()\n' },
      context,
    );
    expect(err).toContain('write_file refused this write to pkg/auto2.py');
    expect(err).toContain('Keep that import in the content');
    expect(buf.read('pkg/auto2.py').content).toBe(original);
    // Rewriting with the import kept, or with every use removed, is allowed.
    const ok = await writeMsg(
      { path: 'pkg/auto2.py', content: 'import os.path\n\ndef f(x):\n    return os.path.realpath(x)\n' },
      context,
    );
    expect(ok).not.toContain('refused');
  });

  it('containsIgnoringLineEnds ignores line endings and trailing whitespace, nothing else', () => {
    expect(containsIgnoringLineEnds('a\r\nb  \r\nc\r\n', 'a\nb\nc')).toBe(true);
    expect(containsIgnoringLineEnds('a\r\nb\r\n', '\nb\n')).toBe(true);
    expect(containsIgnoringLineEnds('    a\n', 'a')).toBe(true); // a substring, as includes() was
    expect(containsIgnoringLineEnds('a\nb\n', 'a\n  b')).toBe(false); // indentation still counts
    expect(containsIgnoringLineEnds('a\n', '\n\n')).toBe(false);
  });

  it('appends partial-replace warning when replace is a short substring of search', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    // Simulate the gemma4 pattern: search = a full line, replace = one word from
    // inside it. Written to a .md file so no grammar applies and the warning —
    // not the syntax guard — is what the test observes.
    const fullLine = 'The answer to the question is forty two.';
    await buf.write('notes/partial.md', `${fullLine}\n`, async () => undefined);
    const result = await editMsg({ path: 'notes/partial.md', search: fullLine, replace: 'answer' }, context);
    expect(result).toContain('File edited');
    expect(result).toContain('Warning');
    expect(result).toContain('substring');
  });

  it('refuses a syntax-breaking edit in the buffer, exactly as on disk', async () => {
    // The audit path used to carry its own weaker matcher: substring hit →
    // buffer write, with no token-boundary or syntax guard. Replacing a whole
    // signature with its return type left `string\n  return 42;\n}` — broken
    // TypeScript — and reported success. Both modes share one core now.
    const context = { config: { agentMode: 'audit' } as never };
    const fullSig = 'export function getAnswer(): string {';
    const original = `${fullSig}\n  return 42;\n}\n`;
    await buf.write('src/partial.ts', original, async () => undefined);
    const result = await editMsg({ path: 'src/partial.ts', search: fullSig, replace: 'string' }, context).catch(
      (e: Error) => e.message,
    );
    // This edit drops the signature `search` carried, so the dropped-definition
    // guard now refuses it before the syntax guard sees it — the more specific
    // diagnosis of the same corruption, and the one that also covers languages
    // where the wreckage still parses. What this test pins is unchanged: the
    // audit path refuses it and leaves the buffer alone.
    expect(result).toMatch(/syntax error|drops the line/);
    expect(result).toContain('NOT modified');
    expect(buf.read('src/partial.ts').content).toBe(original);
  });

  it('carries the outcome-visibility diff into the buffered result when the flag is on', async () => {
    // A buffered edit is still an edit the model has to self-verify — the diff
    // was reaching only the disk path.
    const context = { config: { agentMode: 'audit', editResultDiffChars: 500 } as never };
    await buf.write('notes/diff.md', 'before line\n', async () => undefined);
    const result = await editMsg({ path: 'notes/diff.md', search: 'before line', replace: 'after line' }, context);
    expect(result).toContain('buffered for audit review');
    expect(result).toMatch(/What changed/i);
    expect(result).toContain('after line');
  });

  it('reads from disk via workspace when file is not in buffer', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValueOnce(Buffer.from('disk content here') as never);
    const result = await editMsg(
      { path: 'src/fresh.ts', search: 'disk content', replace: 'replaced content' },
      context,
    );
    expect(result).toContain('buffered for audit review');
    vi.restoreAllMocks();
  });

  it('SUGGESTS the region when search=replace, and never writes (fuzzy match is 30% wrong)', async () => {
    // Was: apply the inferred edit. The matcher picks the WRONG region in 30% of
    // the cases it commits to, measured over 1,700 real edits from 11 repos — and
    // a wrong region that parses is silent corruption the syntax guard cannot see.
    const context = { config: { agentMode: 'audit' } as never };
    const fileContent = [
      '// Direct invocations of eslint / tsc, OR common npm/pnpm/yarn script',
      'if (/\\b(eslint|tsc)\\b/.test(cmd)) {',
      '  state.lintObserved = true;',
      '}',
    ].join('\n');
    await buf.write('src/gate.ts', fileContent, async () => undefined);
    const newText = 'if (/\\b(eslint|tsc|pylint)\\b/.test(cmd)) {';

    const err = await editMsg({ path: 'src/gate.ts', search: newText, replace: newText }, context);

    expect(err).toMatch(/did not apply|identical/i);
    expect(err).toContain('closest matching region');
    expect(err).toContain('eslint'); // the candidate text is handed to the model
    // Critically: the buffer is untouched.
    expect(buf.read('src/gate.ts').content).toBe(fileContent);
  });

  it('hands back a recovery region when search is not found in buffered content', async () => {
    // Audit mode gets the same tiered recovery as disk: the closest region is
    // handed over to copy into `search` (or a grep hint with line numbers when
    // one is available). It used to get a bare "search string not found".
    const context = { config: { agentMode: 'audit' } as never };
    const fileContent = [
      '// Direct invocations of eslint / tsc, OR common npm/pnpm/yarn script',
      '// names that conventionally run lint or type-checking.',
      'if (/\\b(eslint|tsc)\\b/.test(cmd)) {',
      '  state.lintObserved = true;',
      '}',
    ].join('\n');
    await buf.write('src/gate.ts', fileContent, async () => undefined);
    const search = '// Direct invocations of various linters (eslint, tsc, pylint)';
    const replace = '// Direct invocations of various linters (eslint, tsc, pylint, flake8)';
    const result = await editMsg({ path: 'src/gate.ts', search, replace }, context);
    expect(result).toMatch(/does not appear in the file|search string not found/);
    // The model is handed exact line numbers or the region itself, plus a route back
    expect(result).toMatch(/line \d+:|Grep for|read_file|closest matching region/);
    expect(result).toContain('eslint'); // the real line is in the recovery text
  });

  it("says the file CHANGED since the last read when a miss follows the model's own edit", async () => {
    // 27% of search-not-found edits in a 300-run SWE-bench matrix were on a
    // file the model had edited after its last read: it quoted the old text.
    const fileContent = ['def f():', '    return os.path.abspath(str(path))', ''].join('\n');
    await buf.write('django/utils/autoreload.py', fileContent, async () => undefined);
    const context = {
      config: { agentMode: 'audit' } as never,
      filesReadThisTurn: new Set(['django/utils/autoreload.py']),
      editedSinceRead: new Set(['django/utils/autoreload.py']),
    };
    const result = await editMsg(
      {
        path: 'django/utils/autoreload.py',
        search: '    return path.resolve(strict=True).absolute()',
        replace: '    return path.resolve()',
      },
      context,
    );
    expect(result).toMatch(/has CHANGED since you last read it/);
    expect(result).toMatch(/not found|does not appear/);
    expect(result).toContain('abspath'); // recovery text is from the CURRENT file
  });

  it('does not claim a change when the file was not edited since the read', async () => {
    const fileContent = ['def f():', '    return 1', ''].join('\n');
    await buf.write('a.py', fileContent, async () => undefined);
    const context = {
      config: { agentMode: 'audit' } as never,
      filesReadThisTurn: new Set(['a.py']),
      editedSinceRead: new Set<string>(),
    };
    const result = await editMsg({ path: 'a.py', search: '    return 2', replace: '    return 3' }, context);
    expect(result).not.toMatch(/has CHANGED/);
  });

  it('records a successful edit as "edited since read", and a read clears it', async () => {
    await buf.write('b.py', 'x = 1\n', async () => undefined);
    const editedSinceRead = new Set<string>();
    const context = {
      config: { agentMode: 'audit' } as never,
      filesReadThisTurn: new Set(['b.py']),
      editedSinceRead,
    } as never;
    const edit = fsTools.find((t) => t.definition.name === 'edit_file')!;
    const out = await edit.executor({ path: 'b.py', search: 'x = 1', replace: 'x = 2' }, context);
    expect(String(out)).toMatch(/File edited/);
    expect([...editedSinceRead]).toEqual(['b.py']);
    // b.py is in the audit buffer, so the read is served from there — no disk mock needed.
    const read = fsTools.find((t) => t.definition.name === 'read_file')!;
    await read.executor({ path: 'b.py' }, context);
    expect(editedSinceRead.size).toBe(0);
  });

  describe('a search for text your own earlier edit replaced', () => {
    const source = [
      'def settle(account, amount):',
      '    if account.frozen:',
      '        raise AccountFrozen(account.id)',
      '    account.balance = account.balance + amount',
      '    return account.balance',
      '',
    ].join('\n');
    const setup = async (file: string) => {
      await buf.write(file, source, async () => undefined);
      const context = {
        config: { agentMode: 'audit' } as never,
        filesReadThisTurn: new Set([file]),
        editedSinceRead: new Set<string>(),
        appliedEdits: new Map<string, Array<{ search: string; replace: string }>>(),
      };
      const tool = (name: string) => fsTools.find((t) => t.definition.name === name)!;
      const run = (name: string, input: Record<string, unknown>) =>
        tool(name)
          .executor(input, context as never)
          .then(String, (e: Error) => e.message);
      return { context, run };
    };

    it('names that edit and shows what it wrote, even after a re-read', async () => {
      const { run } = await setup('ledger.py');
      expect(
        await run('edit_file', {
          path: 'ledger.py',
          search: '    account.balance = account.balance + amount',
          replace: '    account.balance = round(account.balance + amount, 2)',
        }),
      ).toMatch(/File edited/);
      // The re-read clears the "CHANGED since you last read it" note; this one still fires.
      await run('read_file', { path: 'ledger.py' });
      const out = await run('edit_file', {
        path: 'ledger.py',
        search: '    account.balance = account.balance + amount',
        replace: '    account.balance = account.balance + amount\n    audit(account)',
      });
      expect(out).toMatch(/one of your own earlier edit_file calls already replaced/);
      expect(out).toContain('round(account.balance + amount, 2)');
      expect(out).toMatch(/do not edit again/);
      expect(out).not.toMatch(/has CHANGED/);
    });

    it('says to re-read when what that edit wrote has changed again', async () => {
      const { run } = await setup('ledger2.py');
      await run('edit_file', {
        path: 'ledger2.py',
        search: '    account.balance = account.balance + amount',
        replace: '    account.balance = round(account.balance + amount, 2)',
      });
      await run('edit_file', {
        path: 'ledger2.py',
        search: '    account.balance = round(account.balance + amount, 2)',
        replace: '    account.balance = account.balance.add(amount)',
      });
      const out = await run('edit_file', {
        path: 'ledger2.py',
        // Only the first edit's search contains this; the second searched for `= round(`.
        search: 'balance = account.balance + amount',
        replace: 'balance = account.credit(amount)',
      });
      expect(out).toMatch(/already replaced/);
      expect(out).toMatch(/changed again since then; call read_file/);
      expect(out).not.toContain('round(');
    });

    it('stays quiet for a search no applied edit removed, and forgets edits after write_file', async () => {
      const { context, run } = await setup('ledger3.py');
      await run('edit_file', {
        path: 'ledger3.py',
        search: '    account.balance = account.balance + amount',
        replace: '    account.balance = round(account.balance + amount, 2)',
      });
      expect(
        await run('edit_file', { path: 'ledger3.py', search: '    raise Frozen(account)', replace: '    pass' }),
      ).not.toMatch(/already replaced/);
      expect(context.appliedEdits.get('ledger3.py')).toHaveLength(1);
      await run('write_file', { path: 'ledger3.py', content: source });
      expect(context.appliedEdits.has('ledger3.py')).toBe(false);
    });
  });

  it('records an inferred edit as "edited since read" too (#362)', async () => {
    const source =
      'def compute_total(prices, tax_rate):\n' +
      '    subtotal = sum(prices)\n' +
      '    return subtotal * (1 + tax_rate) + shipping_fee + handling_cost\n' +
      '\n' +
      'def describe_order(order_id, customer_name):\n' +
      "    return f'{order_id}: {customer_name}'\n";
    await buf.write('orders.py', source, async () => undefined);
    const editedSinceRead = new Set<string>();
    const context = {
      config: { agentMode: 'audit' } as never,
      filesReadThisTurn: new Set(['orders.py']),
      editedSinceRead,
    } as never;
    const edit = fsTools.find((t) => t.definition.name === 'edit_file')!;
    const out = await edit.executor(
      {
        path: 'orders.py',
        search: '    return subtotal*(1+tax)', // absent: forces the inference path
        replace: '    return round(subtotal * (1 + tax_rate) + shipping_fee + handling_cost, 2)',
      },
      context,
    );
    expect(String(out)).toMatch(/Applied inferred edit to orders\.py/);
    expect([...editedSinceRead]).toEqual(['orders.py']);
  });

  it('coerces edit_file(path, search) on a nonexistent file into a create (llama3.2 shape 1)', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(new Error('ENOENT'));
    const result = await editMsg({ path: 'out/f1.md', search: 'k4q9-alpha' }, context);
    expect(result).toContain('did not exist');
    expect(result).toContain('write_file(path, content)');
    expect(buf.read('out/f1.md').content).toBe('k4q9-alpha');
  });

  it('coerces edit_file(path, replace) on a nonexistent file into a create (shape 3, replace wins)', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(new Error('ENOENT'));
    const result = await editMsg({ path: 'out/f4.md', replace: 'mm05-delta' }, context);
    expect(result).toContain("'replace' text was written");
    expect(buf.read('out/f4.md').content).toBe('mm05-delta');
  });

  it('missing replace on an EXISTING file stays a hard error pointing at read_file', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/existing.ts', 'const x = 1;', async () => undefined);
    const result = await editMsg({ path: 'src/existing.ts', search: 'const x = 1;' }, context);
    expect(result).toContain("'replace' is missing");
    expect(result).toContain('read_file(path="src/existing.ts")');
    expect(buf.read('src/existing.ts').content).toBe('const x = 1;'); // untouched
  });

  it('errors with a write_file pointer when both search and replace are missing', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    const result = await editMsg({ path: 'out/f9.md' }, context);
    expect(result).toContain("requires 'search'");
    expect(result).toContain('write_file(path="out/f9.md"');
    expect(buf.read('out/f9.md').buffered).toBe(false); // nothing created
  });

  it('points to write_file when the target file does not exist (audit path)', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(new Error('ENOENT'));
    const result = await editMsg({ path: 'src/missing.ts', search: 'something', replace: 'other' }, context);
    expect(result).toContain('src/missing.ts does not exist');
    expect(result).toContain('write_file(path="src/missing.ts"');
    expect(result).not.toContain('/var/folders'); // no leaked absolute paths
    vi.restoreAllMocks();
  });

  it('points to write_file when the target file does not exist (non-audit path)', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(
      new Error("ENOENT: no such file or directory, open '/var/folders/xy/out/f1.md'"),
    );
    await expect(editFile({ path: 'out/f1.md', search: 'k4q9-alpha', replace: '' })).rejects.toThrow(
      /out\/f1\.md does not exist[\s\S]*write_file\(path="out\/f1\.md"/,
    );
    vi.restoreAllMocks();
  });

  it('returns error for deleted buffered file', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    // Write then delete to mark as deleted in buffer
    await buf.write('src/deleted.ts', 'original content', async () => undefined);
    await buf.deleteFile('src/deleted.ts', async () => 'original content');
    const result = await editMsg({ path: 'src/deleted.ts', search: 'anything', replace: 'other' }, context);
    expect(result).toContain('Error');
    expect(result).toContain('deleted');
  });
});

describe('editFile repeated-failure escalation', () => {
  // Root-caused via a local SWE-bench repro: gemma4:e4b submitted an identical
  // search===replace edit_file call twice in a row (same hint both times,
  // no self-correction), then cycle detection bailed the run with zero edits
  // ever landing. search===replace carries NO information about the intended
  // change (both fields are identical), so the only lever there is a blunter
  // message + a more precise (grep, line-numbered) hint on repeat.
  //
  // search-not-found is different: findIntentTarget has real signal (the
  // `replace` text's keyword overlap with a DIFFERENT existing region), just
  // gated behind a confidence threshold. A follow-up repro showed the model
  // re-reading the file after the escalation but still resubmitting the same
  // failing call — re-running the SAME deterministic check at the SAME
  // threshold would reject again for the same reason, so a verbatim 3rd
  // failure retries at a LOOSENED threshold and auto-applies if it now finds
  // a (lower-confidence, clearly disclosed) candidate.
  let buf: AuditBuffer;

  beforeEach(() => {
    buf = new AuditBuffer();
    __setDefaultAuditBufferForTests(buf);
  });

  afterEach(() => {
    __setDefaultAuditBufferForTests(null);
  });

  it('search===replace: first failure is the normal hint, an identical repeat escalates', async () => {
    const context = { config: { agentMode: 'audit' } as never, editFailureSignatures: new Map<string, string>() };
    await buf.write('src/dup.ts', 'const line = 1;\nconst other = 2;\n', async () => undefined);
    const call = { path: 'src/dup.ts', search: 'const line = 1;', replace: 'const line = 1;' };

    const first = await editMsg(call, context);
    expect(first).toContain('identical');
    expect(first).not.toContain('AGAIN');

    const second = await editMsg(call, context);
    expect(second).toContain('AGAIN');
    expect(second).toContain('read_file');
  });

  it('a DIFFERENT search/replace pair after a failure does not escalate', async () => {
    const context = { config: { agentMode: 'audit' } as never, editFailureSignatures: new Map<string, string>() };
    await buf.write('src/dup2.ts', 'const line = 1;\nconst other = 2;\n', async () => undefined);
    await editMsg({ path: 'src/dup2.ts', search: 'const line = 1;', replace: 'const line = 1;' }, context);
    const different = await editMsg(
      { path: 'src/dup2.ts', search: 'const other = 2;', replace: 'const other = 2;' },
      context,
    );
    expect(different).toContain('identical');
    expect(different).not.toContain('AGAIN');
  });

  it('search-not-found: an identical repeat escalates too', async () => {
    const context = { config: { agentMode: 'audit' } as never, editFailureSignatures: new Map<string, string>() };
    await buf.write('src/notfound.ts', 'const keep = 1;\n', async () => undefined);
    const call = { path: 'src/notfound.ts', search: 'totally missing text', replace: 'new text' };

    const first = await editMsg(call, context);
    expect(first).toContain('search string not found');
    expect(first).not.toContain('AGAIN');

    const second = await editMsg(call, context);
    expect(second).toContain('AGAIN');
  });

  it('a successful edit clears the failure signature so a later identical failure does not spuriously escalate', async () => {
    const context = { config: { agentMode: 'audit' } as never, editFailureSignatures: new Map<string, string>() };
    await buf.write('src/clear.ts', 'const a = 1;\nconst b = 2;\n', async () => undefined);
    const badCall = { path: 'src/clear.ts', search: 'const a = 1;', replace: 'const a = 1;' };

    await editMsg(badCall, context); // fails, records the signature
    await editMsg({ path: 'src/clear.ts', search: 'const b = 2;', replace: 'const b = 99;' }, context); // succeeds, clears it

    const repeatBad = await editMsg(badCall, context);
    expect(repeatBad).toContain('identical');
    expect(repeatBad).not.toContain('AGAIN');
  });

  it('never escalates when the tracker is absent (unit tests / non-loop calls)', async () => {
    const context = { config: { agentMode: 'audit' } as never }; // no editFailureSignatures
    await buf.write('src/notracker.ts', 'const line = 1;\n', async () => undefined);
    const call = { path: 'src/notracker.ts', search: 'const line = 1;', replace: 'const line = 1;' };
    const first = await editMsg(call, context);
    const second = await editMsg(call, context);
    expect(first).not.toContain('AGAIN');
    expect(second).not.toContain('AGAIN');
  });

  it('disk mode (non-audit): an identical search-not-found repeat escalates', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('const keep = 1;\n') as never);
    const context = { editFailureSignatures: new Map<string, string>() };
    const call = { path: 'src/disk-notfound.ts', search: 'totally missing text', replace: 'new text' };

    const first = await editMsg(call, context);
    expect(first).toContain('search string not found');
    expect(first).not.toContain('AGAIN');

    const second = await editMsg(call, context);
    expect(second).toContain('AGAIN');
    vi.restoreAllMocks();
  });

  it('search-not-found: a 3rd identical repeat SUGGESTS a region — it never overwrites one', async () => {
    // This test used to assert the opposite: that a 20%-confidence fuzzy match
    // should overwrite `alpha zzzz zzzz zzzz` with `alpha beta gamma delta
    // epsilon`. That is nonsense, and it was the DESIGNED behavior. Measured
    // over 1,700 real edits from 11 repositories, the matcher picks the wrong
    // region 30% of the time it commits — at ANY confidence threshold. It now
    // hands the candidate to the model instead of writing it.
    const context = { config: { agentMode: 'audit' } as never, editFailureSignatures: new Map<string, string>() };
    const fileContent = 'function foo() {\n  alpha zzzz zzzz zzzz zzzz;\n  return 1;\n}\n';
    await buf.write('src/loose.ts', fileContent, async () => undefined);
    const call = { path: 'src/loose.ts', search: 'totally missing text', replace: 'alpha beta gamma delta epsilon' };

    const first = await editMsg(call, context);
    expect(first).toContain('search string not found');

    const second = await editMsg(call, context);
    expect(second).toContain('AGAIN');

    const third = await editMsg(call, context);
    expect(third).toContain('closest matching region'); // the candidate, handed over
    expect(third).not.toContain('Auto-repaired');

    // The file is untouched. That is the whole point.
    expect(buf.read('src/loose.ts').content).toBe(fileContent);
  });

  it('disk mode: a 3rd identical repeat SUGGESTS a region and writes NOTHING', async () => {
    const { workspace } = await import('vscode');
    const fileContent = 'function foo() {\n  alpha zzzz zzzz zzzz zzzz;\n  return 1;\n}\n';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(fileContent) as never);
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear();
    const context = { editFailureSignatures: new Map<string, string>() };
    const call = {
      path: 'src/disk-loose.ts',
      search: 'totally missing text',
      replace: 'alpha beta gamma delta epsilon',
    };

    await editMsg(call, context); // 1st
    await editMsg(call, context); // 2nd (AGAIN)
    const third = await editMsg(call, context); // 3rd — used to auto-repair to disk

    expect(third).toContain('closest matching region');
    expect(writeSpy).not.toHaveBeenCalled(); // NOTHING is written on a guess
    vi.restoreAllMocks();
  });

  it('search===replace: a 2nd+ repeat prefers a precise grep-based hint over the fuzzy nearest-match block', async () => {
    const context = { config: { agentMode: 'audit' } as never, editFailureSignatures: new Map<string, string>() };
    // No leading indentation on the target line — must match `search`
    // verbatim so findIntentTarget's steer attempt finds intentTarget===search
    // (a true no-op) and correctly falls through to escalation, rather than
    // succeeding on a whitespace-shifted "different" string by accident.
    const fileContent = 'function foo() {\nconst distinctiveMarker = 1;\nreturn distinctiveMarker;\n}\n';
    await buf.write('src/grephint.ts', fileContent, async () => undefined);
    const call = {
      path: 'src/grephint.ts',
      search: 'const distinctiveMarker = 1;',
      replace: 'const distinctiveMarker = 1;',
    };

    await editMsg(call, context); // 1st: normal hint
    const second = await editMsg(call, context); // 2nd: escalated, grep-preferred hint
    expect(second).toContain('AGAIN');
    expect(second).toContain('Grep for');
    expect(second).toMatch(/line \d+:/);
  });
});

describe('readFile audit mode', () => {
  let buf: AuditBuffer;
  let getConfigSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    buf = new AuditBuffer();
    __setDefaultAuditBufferForTests(buf);
    getConfigSpy = vi.spyOn(settings, 'getConfig');
  });

  afterEach(() => {
    __setDefaultAuditBufferForTests(null);
    getConfigSpy.mockRestore();
  });

  it('reads buffered content when audit mode is active', async () => {
    const context = { config: { agentMode: 'audit' } as never };
    await buf.write('src/buffered.ts', 'buffered content', async () => undefined);
    const result = await readFile({ path: 'src/buffered.ts' }, context);
    expect(result).toContain('buffered content');
  });
});

// ---------------------------------------------------------------------------
// isSensitiveFile guard — write_file, edit_file, read_file must all block
// sensitive paths before they touch the filesystem or audit buffer.
// ---------------------------------------------------------------------------
describe('isSensitiveFile guard', () => {
  const sensitiveNames = [
    '.env',
    '.env.local',
    '.env.production',
    'credentials.json',
    'secrets.json',
    'secrets.yaml',
    'secrets.yml',
    'secret.toml',
    'token.json',
    'service.account.json',
    'id_rsa',
    'id_rsa.pub',
    'id_ed25519',
    'private.key',
    'cert.pem',
    'client.p12',
    'bundle.pfx',
  ];

  const safeName = 'src/app.ts';

  describe('writeFile rejects sensitive paths', () => {
    for (const name of sensitiveNames) {
      it(`blocks write to ${name}`, async () => {
        await expect(writeFile({ path: name, content: 'data' })).rejects.toThrow(
          /secrets or credentials.*not permitted to write/i,
        );
      });
    }

    it('allows write to a non-sensitive file', async () => {
      const { workspace } = await import('vscode');
      vi.spyOn(workspace.fs, 'writeFile').mockResolvedValueOnce(undefined as never);
      vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValueOnce(undefined as never);
      const result = await writeMsg({ path: safeName, content: 'export {}' });
      expect(result).toContain('File written');
      vi.restoreAllMocks();
    });
  });

  describe('editFile rejects sensitive paths', () => {
    for (const name of sensitiveNames) {
      it(`blocks edit of ${name}`, async () => {
        const result = await editMsg({ path: name, search: 'x', replace: 'y' });
        expect(result).toMatch(/Error.*secrets or credentials.*not permitted to edit/i);
      });
    }
  });

  describe('readFile warns on sensitive paths', () => {
    for (const name of sensitiveNames) {
      it(`warns when reading ${name}`, async () => {
        const result = await readFile({ path: name });
        // read issues a Warning (not an Error) to avoid hard-blocking
        expect(result).toMatch(/Warning.*secrets or credentials/i);
      });
    }

    it('does not read the repository git config', async () => {
      const result = await readFile({ path: '.git/config' });
      expect(result).toMatch(/Warning.*secrets or credentials/i);
    });
  });
});

describe('readFile — file-not-found suggestions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('throws with suggestions when a same-named file exists elsewhere (is_error:true)', async () => {
    // Must throw (not return) so executor.ts sets is_error:true on the
    // tool_result — the eval harness and completion gate both check is_error
    // to detect file-not-found. The helpful message is still visible to the model.
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(
      Object.assign(new Error('ENOENT: no such file or directory'), { code: 'FileNotFound' }),
    );
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([{ fsPath: '/mock-workspace/src/agent/loop.ts' } as never]);

    let err: Error | undefined;
    try {
      await readFile({ path: 'src/agent/loop/runAgentLoop.ts' });
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toContain('File not found');
    expect(err!.message).toContain('Did you mean');
    expect(err!.message).toContain('src/agent/loop.ts');
  });

  it('keeps suggestions repo-relative on Windows path shapes (backslashes, drive prefix)', async () => {
    // The root URI's `.path` is `/C:/...` while findFiles hands back
    // `C:\...`; the old byte-wise prefix test failed on both and fell back to
    // asRelativePath, which returned the absolute backslash path. One SWE
    // matrix carried 218 such suggestions the model could not act on.
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(
      Object.assign(new Error('ENOENT: no such file or directory'), { code: 'FileNotFound' }),
    );
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([
      {
        fsPath: 'C:\\Users\\x\\repo\\django\\utils\\http.py',
        path: 'C:\\Users\\x\\repo\\django\\utils\\http.py',
      } as never,
    ]);
    let err: Error | undefined;
    try {
      await readFile({ path: 'django/http.py' }, { cwd: 'C:\\Users\\x\\repo' } as never);
    } catch (e) {
      err = e as Error;
    }
    expect(err!.message).toContain('- django/utils/http.py');
    expect(err!.message).not.toMatch(/C:\\/);
  });

  it('throws a list_directory hint when no similarly-named file exists', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'FileNotFound' }));
    vi.spyOn(workspace, 'findFiles').mockResolvedValue([]);

    let err: Error | undefined;
    try {
      await readFile({ path: 'src/nonexistent/ghost.ts' });
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toContain('File not found');
    expect(err!.message).toContain('ghost.ts');
    expect(err!.message).toContain('list_directory');
  });

  it('re-throws non-ENOENT errors unchanged', async () => {
    const { workspace } = await import('vscode');
    const permError = Object.assign(new Error('Permission denied'), { code: 'NoPermissions' });
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(permError);

    await expect(readFile({ path: 'src/locked.ts' })).rejects.toThrow('Permission denied');
  });
});

describe('writeFile circular-rewrite block', () => {
  afterEach(() => vi.restoreAllMocks());

  it('records the first write and soft-blocks a byte-identical re-write to the same path', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);

    const writeHistoryByFile = new Map<string, Set<string>>();
    const context = { writeHistoryByFile };
    const content = 'import tkinter as tk\nclass App: ...\n';

    const first = await writeFile({ path: 'gui.py', content }, context);
    expect(first).toBe('File written: gui.py');
    expect(writeHistoryByFile.get('gui.py')?.size).toBe(1);

    const second = await writeFile({ path: 'gui.py', content }, context); // identical
    expect(second).toContain('No change written');
    expect(second).toContain('edit_file');
    expect(workspace.fs.writeFile).toHaveBeenCalledTimes(1); // the no-op never hit disk
  });

  it('allows a write with different content to the same path (real progress)', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);

    const writeHistoryByFile = new Map<string, Set<string>>();
    const context = { writeHistoryByFile };
    await writeFile({ path: 'gui.py', content: 'v1' }, context);
    const second = await writeFile({ path: 'gui.py', content: 'v2' }, context);
    expect(second).toBe('File written: gui.py');
    expect(writeHistoryByFile.get('gui.py')?.size).toBe(2);
  });

  it('blocks a re-write of a non-current prior version (A -> B -> A circular)', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);

    const writeHistoryByFile = new Map<string, Set<string>>();
    const context = { writeHistoryByFile };
    await writeFile({ path: 'gui.py', content: 'A' }, context);
    await writeFile({ path: 'gui.py', content: 'B' }, context);
    const back = await writeFile({ path: 'gui.py', content: 'A' }, context); // circular back to A
    expect(back).toContain('No change written');
  });

  it('does nothing special when no writeHistoryByFile is provided (non-loop calls)', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);
    const a = await writeFile({ path: 'gui.py', content: 'same' }, {});
    const b = await writeFile({ path: 'gui.py', content: 'same' }, {});
    expect(a).toBe('File written: gui.py');
    expect(b).toBe('File written: gui.py');
  });
});

describe('writeFile enforce-edit-over-rewrite block', () => {
  afterEach(() => vi.restoreAllMocks());

  // The write guards THROW now (a refused write must not read as a success to
  // the loop's error accounting). Capture either outcome for assertions.
  async function mockedWrite(input: Record<string, unknown>, context: Record<string, unknown>) {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);
    return writeFile(input, context).catch((e: Error) => e.message);
  }

  it('soft-blocks a full write_file once the file has been edited via edit_file', async () => {
    const filesEditedViaEditTool = new Set<string>(['gui_calculator.py']);
    const r = await mockedWrite({ path: 'gui_calculator.py', content: 'whole new file' }, { filesEditedViaEditTool });
    expect(r).toContain('was NOT applied');
    expect(r).toContain('edit_file');
  });

  it('matches the edited file by basename (relative vs absolute path)', async () => {
    const filesEditedViaEditTool = new Set<string>(['/abs/proj/gui_calculator.py']);
    const r = await mockedWrite({ path: 'gui_calculator.py', content: 'x' }, { filesEditedViaEditTool });
    expect(r).toContain('was NOT applied');
  });

  it('allows write_file to a file that has NOT been edited (e.g. a fresh create)', async () => {
    const filesEditedViaEditTool = new Set<string>(['other.py']);
    const r = await mockedWrite({ path: 'gui_calculator.py', content: 'x' }, { filesEditedViaEditTool });
    expect(r).toBe('File written: gui_calculator.py');
  });

  it('does NOT block a same-basename file in a different dir (suffix match, not basename)', async () => {
    const filesEditedViaEditTool = new Set<string>(['src/util.py']);
    const r = await mockedWrite({ path: 'test/util.py', content: 'x' }, { filesEditedViaEditTool });
    expect(r).toBe('File written: test/util.py'); // src/util.py lock must not trap test/util.py
  });

  it('is skipped entirely when no filesEditedViaEditTool is provided', async () => {
    const r = await mockedWrite({ path: 'gui_calculator.py', content: 'x' }, {});
    expect(r).toBe('File written: gui_calculator.py');
  });

  it('confirms "no change needed" when the write content matches the current file', async () => {
    // v0.122 gemma4: after a landed edit_file fix, the model printed the
    // correct final file, the loop auto-converted it to write_file, and this
    // guard told it the rewrite "keeps re-introducing the bug" — about content
    // identical to the fixed file. The model spiralled into re-fixing a
    // correct file. Identical content clobbers nothing: confirm the state.
    const current = 'export function max(a: number, b: number): number {\n  return a >= b ? a : b;\n}\n';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(current) as never);
    const filesEditedViaEditTool = new Set<string>(['src/minmax.ts']);
    const r = await mockedWrite({ path: 'src/minmax.ts', content: current }, { filesEditedViaEditTool });
    expect(r).toContain('No change needed');
    expect(r).toContain('already matches');
    expect(r).not.toContain('was NOT applied');
  });

  it('treats a trailing-newline / CRLF difference as matching content', async () => {
    const current = 'line one\r\nline two\r\n';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(current) as never);
    const filesEditedViaEditTool = new Set<string>(['notes.txt']);
    const r = await mockedWrite({ path: 'notes.txt', content: 'line one\nline two' }, { filesEditedViaEditTool });
    expect(r).toContain('No change needed');
  });

  it('still blocks when the write content genuinely differs from the current file', async () => {
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('the current content\n') as never);
    const filesEditedViaEditTool = new Set<string>(['src/minmax.ts']);
    const r = await mockedWrite(
      { path: 'src/minmax.ts', content: 'something else entirely\n' },
      { filesEditedViaEditTool },
    );
    expect(r).toContain('was NOT applied');
    expect(r).toContain('edit_file');
  });

  // #692: with a record of the edits, only a rewrite that undoes one is refused.
  // In a Terminal-Bench run the model wrote solve.py, ran it, edited it, then
  // rewrote it with a new route plan; the guard refused the redesign.
  describe('with a record of the edits (#692)', () => {
    const locked = () => ({
      filesEditedViaEditTool: new Set<string>(['app/solve.py']),
      editsByFile: new Map([['app/solve.py', [{ search: 'ROUTE = [1, 2]', replace: 'ROUTE = [1, 3]' }]]]),
    });

    it('applies a rewrite that undoes no edit (a redesign), and clears the lock', async () => {
      const ctx = locked();
      const r = await mockedWrite({ path: 'app/solve.py', content: 'PLAN = "lanes"\nROUTE = [4, 5]\n' }, ctx);
      expect(r).toBe('File written: app/solve.py');
      expect(ctx.filesEditedViaEditTool.size).toBe(0);
      expect(ctx.editsByFile.size).toBe(0);
      // The rewrite is the file's new starting point: another rewrite goes through too.
      expect(await mockedWrite({ path: 'app/solve.py', content: 'PLAN = "grid"\n' }, ctx)).toBe(
        'File written: app/solve.py',
      );
    });

    it('applies a rewrite that keeps the edit and changes other lines', async () => {
      const ctx = locked();
      const r = await mockedWrite({ path: 'solve.py', content: 'import json\nROUTE = [1, 3]\nprint(ROUTE)\n' }, ctx);
      expect(r).toBe('File written: solve.py');
    });

    it('refuses a rewrite that brings back the text an edit replaced, and names the edit', async () => {
      const ctx = locked();
      const r = await mockedWrite({ path: 'app/solve.py', content: 'import json\nROUTE = [1, 2]\n' }, ctx);
      expect(r).toContain('was NOT applied');
      expect(r).toContain('undoes your edit that changed `ROUTE = [1, 2]` to `ROUTE = [1, 3]`');
      expect(ctx.filesEditedViaEditTool.size).toBe(1); // still locked
    });

    it('refuses a rewrite that brings back text an edit deleted', async () => {
      const ctx = {
        filesEditedViaEditTool: new Set<string>(['solve.py']),
        editsByFile: new Map([['solve.py', [{ search: 'debug = True\n', replace: '' }]]]),
      };
      const r = await mockedWrite({ path: 'solve.py', content: 'debug = True\nrun()\n' }, ctx);
      expect(r).toContain('was NOT applied');
      expect(r).toContain('undoes your edit that changed `debug = True`:');
    });

    it('compares across CRLF and LF line endings', async () => {
      const ctx = {
        filesEditedViaEditTool: new Set<string>(['solve.py']),
        editsByFile: new Map([['solve.py', [{ search: 'a = 1\r\nb = 1', replace: 'a = 1\r\nb = 2' }]]]),
      };
      expect(await mockedWrite({ path: 'solve.py', content: 'a = 1\nb = 1\n' }, ctx)).toContain('was NOT applied');
    });

    it('refuses as before when the file has no recorded edits', async () => {
      const ctx = { filesEditedViaEditTool: new Set<string>(['solve.py']), editsByFile: new Map() };
      expect(await mockedWrite({ path: 'solve.py', content: 'x\n' }, ctx)).toContain('was NOT applied');
    });

    it('does not clear the lock when a later guard refuses the write', async () => {
      const ctx = { ...locked(), writesSinceVerifyByFile: new Map([['app/solve.py', 3]]) };
      const r = await mockedWrite({ path: 'app/solve.py', content: 'PLAN = "lanes"\n' }, ctx);
      expect(r).toContain("You've rewritten");
      expect(ctx.filesEditedViaEditTool.size).toBe(1);
    });
  });
});

describe('writeFile verify-before-rewrite block', () => {
  afterEach(() => vi.restoreAllMocks());

  async function mockedWrite(input: Record<string, unknown>, context: Record<string, unknown>) {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);
    // Refusals throw — capture the message so assertions read the same either way.
    return writeFile(input, context).catch((e: Error) => e.message);
  }

  it('allows the create + 2 rewrites, then soft-blocks the 4th unverified rewrite', async () => {
    const writesSinceVerifyByFile = new Map<string, number>();
    const ctx = { writesSinceVerifyByFile };
    for (let i = 0; i < 3; i++) {
      const r = await mockedWrite({ path: 'gui.py', content: `v${i}` }, ctx);
      expect(r).toBe('File written: gui.py');
    }
    const blocked = await mockedWrite({ path: 'gui.py', content: 'v3' }, ctx);
    expect(blocked).toContain('was NOT applied');
    expect(blocked).toContain('get_diagnostics');
  });

  it('keeps blocking further unverified rewrites until the counter is reset', async () => {
    const writesSinceVerifyByFile = new Map<string, number>([['gui.py', 3]]); // already at threshold
    const ctx = { writesSinceVerifyByFile };
    expect(await mockedWrite({ path: 'gui.py', content: 'x' }, ctx)).toContain('was NOT applied');
    expect(await mockedWrite({ path: 'gui.py', content: 'y' }, ctx)).toContain('was NOT applied');
  });

  it('resumes writing after the counter is reset to 0 (verification happened)', async () => {
    const writesSinceVerifyByFile = new Map<string, number>([['gui.py', 5]]);
    const ctx = { writesSinceVerifyByFile };
    writesSinceVerifyByFile.set('gui.py', 0); // simulate a verification reset
    expect(await mockedWrite({ path: 'gui.py', content: 'fixed' }, ctx)).toBe('File written: gui.py');
  });

  it('tracks the counter per file (rewriting A does not block B)', async () => {
    const writesSinceVerifyByFile = new Map<string, number>();
    const ctx = { writesSinceVerifyByFile };
    for (let i = 0; i < 4; i++) await mockedWrite({ path: 'a.py', content: `a${i}` }, ctx);
    // b.py is untouched, so its first write is fine.
    expect(await mockedWrite({ path: 'b.py', content: 'b0' }, ctx)).toBe('File written: b.py');
  });

  it('is skipped when no writesSinceVerifyByFile is provided (non-loop calls)', async () => {
    for (let i = 0; i < 5; i++) {
      expect(await mockedWrite({ path: 'gui.py', content: `v${i}` }, {})).toBe('File written: gui.py');
    }
  });
});

describe('streaming diff via onOutput', () => {
  const DIFF_PREFIX = '\x00diff\x00';

  it('editFile emits a unified diff via onOutput when content changes', async () => {
    const { workspace } = await import('vscode');
    const oldContent = 'const x = 1;\nconst y = 2;\nconst z = 3;\n';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValueOnce(Buffer.from(oldContent) as never);
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValueOnce(undefined as never);

    const chunks: string[] = [];
    const context = { onOutput: (c: string) => chunks.push(c) };
    const result = await editMsg({ path: 'src/foo.ts', search: 'const y = 2;', replace: 'const y = 99;' }, context);

    expect(result).toBe('File edited: src/foo.ts');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatch(/^\x00diff\x00/);
    const patch = chunks[0].slice(DIFF_PREFIX.length);
    expect(patch).toContain('--- a/src/foo.ts');
    expect(patch).toContain('+++ b/src/foo.ts');
    expect(patch).toContain('-const y = 2;');
    expect(patch).toContain('+const y = 99;');
    vi.restoreAllMocks();
  });

  it('editFile emits no diff when search === replace (error path, no write)', async () => {
    const chunks: string[] = [];
    const context = { onOutput: (c: string) => chunks.push(c) };
    const result = await editMsg({ path: 'src/foo.ts', search: 'same', replace: 'same' }, context);
    expect(result).toContain('Error');
    expect(chunks).toHaveLength(0);
  });

  it('writeFile emits diff via onOutput when file already exists', async () => {
    const { workspace } = await import('vscode');
    const original = 'line A\nline B\nline C\n';
    const newContent = 'line A\nline B modified\nline C\n';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValueOnce(Buffer.from(original) as never);
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValueOnce(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValueOnce(undefined as never);

    const chunks: string[] = [];
    const context = { onOutput: (c: string) => chunks.push(c) };
    const result = await writeMsg({ path: 'src/bar.ts', content: newContent }, context);

    expect(result).toBe('File written: src/bar.ts');
    expect(chunks).toHaveLength(1);
    const patch = chunks[0].slice(DIFF_PREFIX.length);
    expect(patch).toContain('-line B');
    expect(patch).toContain('+line B modified');
    vi.restoreAllMocks();
  });

  it('writeFile emits all-additions diff when file is new', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(new Error('ENOENT'));
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValueOnce(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValueOnce(undefined as never);

    const chunks: string[] = [];
    const context = { onOutput: (c: string) => chunks.push(c) };
    await writeFile({ path: 'src/new.ts', content: 'export const x = 1;\n' }, context);

    expect(chunks).toHaveLength(1);
    const patch = chunks[0].slice(DIFF_PREFIX.length);
    expect(patch).toContain('+export const x = 1;');
    vi.restoreAllMocks();
  });

  it('editFile emits no diff output when onOutput is absent', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValueOnce(Buffer.from('old') as never);
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValueOnce(undefined as never);
    // No onOutput in context — should not throw
    const result = await editMsg({ path: 'src/x.ts', search: 'old', replace: 'new' }, {});
    expect(result).toBe('File edited: src/x.ts');
    vi.restoreAllMocks();
  });
});

describe('path-validation rejections throw (never success-shaped strings)', () => {
  // v0.119 dogfood finding: validateFilePath errors were RETURNED as normal
  // tool output, so the executor recorded is_error=false — absolute-path and
  // traversal rejections looked like successful calls to every downstream
  // ledger (bounce-escalation streak resets, cycle detection, the completion
  // gate's read-verification). They must throw so is_error is honest.
  it('readFile rejects an absolute path', async () => {
    await expect(readFile({ path: '/etc/hosts' })).rejects.toThrow('absolute paths are not allowed');
  });

  it('readFile rejects path traversal', async () => {
    await expect(readFile({ path: '../outside.ts' })).rejects.toThrow('path traversal');
  });

  it('writeFile rejects an absolute path', async () => {
    await expect(writeFile({ path: '/tmp/x.ts', content: 'x' })).rejects.toThrow('absolute paths are not allowed');
  });
});

describe('inferred-edit structural guard (no silent file corruption)', () => {
  const original =
    '// Says hello to the given name.\n' +
    'export function greet(name: string): string {\n' +
    '  return `Hello, ${name}!`;\n' +
    '}\n';

  beforeEach(() => {
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
  });

  it('SUGGESTS rather than applies when the search string does not match', async () => {
    // This case used to be gated by a delimiter-balance heuristic and then
    // APPLIED. Both halves were wrong: the heuristic false-refuses 8% of valid
    // TypeScript, and the fuzzy region it was gating is wrong 30% of the time.
    // Nothing is written on a guess now — the candidate region is handed to the
    // model to copy into `search`.
    const { workspace } = await import('vscode');
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear();

    const result = await editMsg({
      path: 'src/greeter.ts',
      search: 'function greet(name): string', // genuinely absent — forces the fuzzy path
      replace: 'function welcome(name: string): string { return `Hello, ${name}!`; }',
    });

    expect(result).toMatch(/closest matching region|search string not found/i);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('still applies a balanced inference (the legitimate fuzzy-match case)', async () => {
    // Whitespace-only mismatch: the replacement is a drop-in for the region
    // (same bracket balance), so the fuzzy path remains available.
    let written = '';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(original) as never);
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_uri, content) => {
      written = Buffer.from(content as Uint8Array).toString('utf-8');
    });

    const result = await editMsg({
      path: 'src/greeter.ts',
      search: '  return `Hello, ${name}!`;', // exact-match path
      replace: '  return `Hi, ${name}!`;',
    });

    expect(result).not.toMatch(/could not safely apply/i);
    expect(written).toContain('Hi, ${name}!');
    // Structure intact: export preserved, braces balanced.
    expect(written).toContain('export function greet');
    const opens = (written.match(/\{/g) || []).length;
    const closes = (written.match(/\}/g) || []).length;
    expect(opens).toBe(closes);
  });
});

describe('exact-match token-boundary guard (no mid-token splicing)', () => {
  afterEach(() => vi.restoreAllMocks());
  const original =
    '// Says hello to the given name.\n' +
    'export function greet(name: string): string {\n' +
    '  return `Hello, ${name}!`;\n' +
    '}\n';

  beforeEach(async () => {
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(original) as never);
  });

  it('refuses a search string that ends mid-identifier (live corruption repro)', async () => {
    // llama3.2 searched `greet(name: string): s` — ending inside `string` — and
    // replaced it with `welcome(name: string)`, producing the corrupted
    // `export function welcome(name: string)tring): string {`. Bracket balance
    // was preserved, so only a lexical guard catches this.
    const { workspace } = await import('vscode');
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear(); // earlier suites spy on writeFile without restoring; drop their history

    await expect(
      editFile({ path: 'src/greeter.ts', search: 'greet(name: string): s', replace: 'welcome(name: string)' }),
    ).rejects.toThrow(/middle of a word/i);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('still applies a clean token-aligned edit', async () => {
    const { workspace } = await import('vscode');
    let written = '';
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_uri, content) => {
      written = Buffer.from(content as Uint8Array).toString('utf-8');
    });

    const result = await editFile({
      path: 'src/greeter.ts',
      search: 'export function greet(name: string): string {',
      replace: 'export function welcome(name: string): string {',
    });

    expect(result).toContain('File edited');
    expect(written).toContain('export function welcome(name: string): string {');
    expect(written).toContain('return `Hello, ${name}!`;');
    expect((written.match(/\{/g) || []).length).toBe((written.match(/\}/g) || []).length);
  });
});

describe('editFile replace_all', () => {
  afterEach(() => vi.restoreAllMocks());
  // The django-11099 shape: the same token repeated, which thrashed both arms
  // (12 edit_file bounces on "appears 2 times") because there was no way to
  // change all occurrences at once.
  const twoOccur = 'export const A = LIMIT;\nexport const B = LIMIT;\n';

  beforeEach(async () => {
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(twoOccur) as never);
  });

  it('an ambiguous search without replace_all errors AND the error offers replace_all', async () => {
    await expect(
      editFile({ path: 'src/x.ts', search: 'LIMIT', replace: 'MAX' }, {
        filesReadThisTurn: new Set(['src/x.ts']),
      } as never),
    ).rejects.toThrow(/appears 2 times[\s\S]*replace_all: true/i);
  });

  it('replace_all: true changes every occurrence in one call', async () => {
    const { workspace } = await import('vscode');
    let written = '';
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_uri, content) => {
      written = Buffer.from(content as Uint8Array).toString('utf-8');
    });
    const result = await editFile({ path: 'src/x.ts', search: 'LIMIT', replace: 'MAX', replace_all: true }, {
      filesReadThisTurn: new Set(['src/x.ts']),
    } as never);
    expect(result).toMatch(/replace_all/);
    expect(written).toBe('export const A = MAX;\nexport const B = MAX;\n');
    expect((written.match(/MAX/g) || []).length).toBe(2);
    expect(written).not.toContain('LIMIT');
  });
});

// #109: replace_all skipped the guards a single edit gets, and on a tolerance
// tier it only replaced occurrences byte-identical to the first.
describe('editFile replace_all guards and tolerance', () => {
  afterEach(() => vi.restoreAllMocks());

  async function run(file: string, input: Record<string, unknown>) {
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(file) as never);
    const written: string[] = [];
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_uri, content) => {
      written.push(Buffer.from(content as Uint8Array).toString('utf-8'));
    });
    const result = editFile({ path: 'src/x.ts', replace_all: true, ...input }, {
      filesReadThisTurn: new Set(['src/x.ts']),
    } as never);
    return { result, written };
  }

  it('leaves occurrences inside longer words alone and says so', async () => {
    const file = 'greet();\nconst greeting = 1;\ngreet();\n';
    const { result, written } = await run(file, { search: 'greet', replace: 'hello' });
    expect(await result).toMatch(/2 occurrences replaced; 1 more inside longer words \(e\.g\. `greeting`\)/);
    expect(written).toEqual(['hello();\nconst greeting = 1;\nhello();\n']);
  });

  it('refuses when every occurrence is inside a longer word', async () => {
    const { result, written } = await run('const greeting = 1;\nconst greeter = 2;\n', {
      search: 'greet',
      replace: 'hello',
    });
    await expect(result).rejects.toThrow(/part of a longer word/);
    expect(written).toEqual([]);
  });

  it('re-indents and replaces every occurrence a tolerance tier matched', async () => {
    const file =
      'function a() {\n  if (x) {\n    run();\n  }\n}\nfunction b() {\n      if (x) {\n        run();\n      }\n}\n';
    const { result, written } = await run(file, {
      search: 'if (x) {\n  run();\n}',
      replace: 'if (x) {\n  go();\n}',
    });
    expect(await result).toMatch(/2 occurrences replaced/);
    expect(written).toEqual([
      'function a() {\n  if (x) {\n    go();\n  }\n}\nfunction b() {\n      if (x) {\n        go();\n      }\n}\n',
    ]);
  });

  it('refuses a replace_all that would shadow a top-level definition', async () => {
    const { result, written } = await run('X = 1\nY = 2\nZ = 2\n', { search: '= 2', replace: '= 2\nX = 3' });
    await expect(result).rejects.toThrow(/define `X` at the top level/);
    expect(written).toEqual([]);
  });
});

describe('editFile shadow-definition guard', () => {
  afterEach(() => vi.restoreAllMocks());
  // The django-10914 failure shape: a setting already exists as `= None`, and the
  // model, told to change it, ADDS a second definition (anchored on the comment)
  // instead of editing the first — leaving a shadowed, no-op "fix" that parses.
  const settingsPy =
    'FILE_UPLOAD_TEMP_DIR = None\n' +
    '\n' +
    '# The numeric mode to set newly-uploaded files to. The value should be a mode\n' +
    "# you'd pass directly to os.chmod.\n" +
    'FILE_UPLOAD_PERMISSIONS = None\n';

  beforeEach(async () => {
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(settingsPy) as never);
  });

  it('refuses an edit that adds a SECOND top-level definition of an existing name', async () => {
    const { workspace } = await import('vscode');
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear();
    await expect(
      editFile(
        {
          path: 'global_settings.py',
          search: "# you'd pass directly to os.chmod.",
          replace: "FILE_UPLOAD_PERMISSIONS = 0o644 # you'd pass directly to os.chmod.",
        },
        { filesReadThisTurn: new Set(['global_settings.py']) } as never,
      ),
    ).rejects.toThrow(/define `FILE_UPLOAD_PERMISSIONS` at the top level 2 times/);
    expect(writeSpy).not.toHaveBeenCalled(); // the shadowed file must NOT be written
  });

  it('allows the correct fix: CHANGING the existing definition in place', async () => {
    const { workspace } = await import('vscode');
    let written = '';
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_uri, content) => {
      written = Buffer.from(content as Uint8Array).toString('utf-8');
    });
    const result = await editFile(
      {
        path: 'global_settings.py',
        search: 'FILE_UPLOAD_PERMISSIONS = None',
        replace: 'FILE_UPLOAD_PERMISSIONS = 0o644',
      },
      { filesReadThisTurn: new Set(['global_settings.py']) } as never,
    );
    expect(result).toContain('File edited');
    expect((written.match(/^FILE_UPLOAD_PERMISSIONS =/gm) || []).length).toBe(1); // still exactly one
    expect(written).toContain('FILE_UPLOAD_PERMISSIONS = 0o644');
    expect(written).not.toContain('FILE_UPLOAD_PERMISSIONS = None');
  });
});

describe('already-applied detection (completion recognition)', () => {
  afterEach(() => vi.restoreAllMocks());

  const renamed =
    '// Says hello to the given name.\n' +
    'export function welcome(name: string): string {\n' +
    '  return `Hello, ${name}!`;\n' +
    '}\n';

  beforeEach(async () => {
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(renamed) as never);
  });

  it('tells the model the change is ALREADY APPLIED instead of "search not found"', async () => {
    // Live v0.119 loop: llama3.2 renamed greet→welcome on iteration 1, verified
    // it, then re-sent the same rename. "search string not found" is true but
    // useless, so it kept editing until cycle detection bailed at iteration 9.
    const { workspace } = await import('vscode');
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear();

    const result = await editMsg({
      path: 'src/greeter.ts',
      search: 'function greet(name: string)',
      replace: 'function welcome(name: string)',
    });

    expect(result).toContain('already contains the result of this edit');
    expect(result).toMatch(/do NOT repeat this edit/i);
    expect(result).not.toContain('search string not found');
    expect(writeSpy).not.toHaveBeenCalled(); // it's a no-op, not a rewrite
  });

  it('does NOT fire on a half-finished rename — the old name is still present', async () => {
    const halfDone = 'export function welcome(n: string) {}\nexport const alias = greet;\n';
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(halfDone) as never);

    const result = await editMsg({
      path: 'src/a.ts',
      search: 'function greet(name: string)',
      replace: 'function welcome(name: string)',
    });

    // `greet` still lives in the file, so there IS work left — this must not be
    // reported as complete. (It falls through to the normal not-found/inference
    // path, whose own guards decide what happens next.)
    expect(result).not.toContain('already contains the result');
    expect(result).not.toMatch(/do NOT repeat this edit/i);
  });

  it('does NOT fire when the edit adds nothing new (pure deletion / no-op search)', async () => {
    const result = await editMsg({
      path: 'src/greeter.ts',
      search: 'totally absent text',
      replace: 'totally absent text',
    });
    expect(result).not.toContain('already contains the result');
  });

  it('fires on an operator-only edit whose result is already in the file', async () => {
    // v0.122 gemma4: fixed `max` (`a < b` → `a >= b`) on iteration 2, then
    // re-sent the same edit. The token heuristic compares identifier sets,
    // which an operator swap leaves identical, so the retry got "search string
    // not found" and the model burned 14 iterations re-fixing a correct file.
    const fixed =
      '// Returns the larger of two numbers.\n' +
      'export function max(a: number, b: number): number {\n' +
      '  return a >= b ? a : b;\n' +
      '}\n';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(fixed) as never);
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear();

    const result = await editMsg({
      path: 'src/minmax.ts',
      search: 'export function max(a: number, b: number): number {\n  return a < b ? a : b;\n}',
      replace: 'export function max(a: number, b: number): number {\n  return a >= b ? a : b;\n}',
    });

    expect(result).toContain('already contains the result of this edit');
    expect(result).not.toContain('search string not found');
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('does NOT fire when the replacement text appears more than once in the file', async () => {
    // A duplicated block means "which one did my edit land on?" is ambiguous —
    // that must stay a normal not-found failure, not a completion claim.
    const doubled = 'return a >= b ? a : b;\n// ---\nreturn a >= b ? a : b;\n';
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(doubled) as never);

    const result = await editMsg({
      path: 'src/dup.ts',
      search: 'return a < b ? a : b;',
      replace: 'return a >= b ? a : b;',
    });

    expect(result).not.toContain('already contains the result');
  });
});

describe('success messages never carry retry guidance', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a successful edit is not prefixed with "you have not read this file" corrective text', async () => {
    // v0.119 dogfood clunk: the rename LANDED on iteration 1, but the success
    // message was prefixed with "[You have not read src/greeter.ts this turn.
    // … use the exact text from above as your search string — it must match
    // byte-for-byte]". That is guidance for a FAILED edit. The model read it as
    // "something is wrong", re-read the file, and re-issued the same edit.
    const original = 'export function greet(name: string): string {\n  return `hi`;\n}\n';
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(original) as never);
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);

    const result = await editMsg(
      {
        path: 'src/greeter.ts',
        search: 'export function greet(name: string): string {',
        replace: 'export function welcome(name: string): string {',
      },
      // filesReadThisTurn present but EMPTY → the file counts as unread.
      { filesReadThisTurn: new Set<string>() } as never,
    );

    expect(result).toContain('File edited');
    expect(result).not.toContain('You have not read');
    expect(result).not.toMatch(/use the exact text|search string/i);
  });
});

describe('missing-search recovery (live v0.119 JSDoc bug)', () => {
  afterEach(() => vi.restoreAllMocks());

  const current = '// Says hello.\nexport function welcome(name: string): string {\n  return `hi`;\n}\n';

  it('missing search: suggests the region and writes nothing unless the match is unambiguous', async () => {
    // Applying a GUESSED region is only safe when it is unambiguous (beats the
    // runner-up by APPLY_MARGIN distinctive words — zero wrong regions across
    // 1,700 real edits at that bar). A small file rarely clears it, so the model
    // gets the exact text to copy instead of a coin-flip rewrite.
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(current) as never);
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear();

    const result = await editMsg({
      path: 'src/greeter.ts',
      replace: '/** Welcomes someone. */\nexport function welcome(name: string): string {',
    });

    expect(result).toMatch(/requires 'search'/);
    expect(result).toContain('Copy this into');
    expect(result).toContain('export function welcome'); // the literal current text
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('when inference is impossible, the error hands the model the exact text to copy', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(current) as never);
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    writeSpy.mockClear();

    // Replacement shares no tokens with the file → nothing to infer from.
    const err = await editMsg({ path: 'src/greeter.ts', replace: 'zzz qqq vvv' });

    expect(err).toMatch(/requires 'search'/);
    expect(err).toContain('Copy this into');
    expect(err).toContain('export function welcome'); // the literal current text
    expect(writeSpy).not.toHaveBeenCalled();
  });
});

describe('write_file syntax guard (edit_file bypass)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses unparseable source that would clobber a clean file (live v0.119 JSDoc bypass)', async () => {
    // The model sidestepped edit_file and called write_file with
    // `@tsdoc \n\nfunction welcome(...)` — dropping `export`, writing a
    // non-comment, and destroying a clean file. Every guard lived in edit_file.
    const clean = 'export function welcome(name: string): string {\n  return `hi`;\n}\n';
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(clean) as never);
    const writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);
    const { __setParserForTests, __resetParserCache } = await import('./syntaxCheck.js');
    const broken = '@tsdoc \n\nfunction welcome(name: string): string {';
    __setParserForTests('typescript', {
      parse: (c: string) => ({
        rootNode:
          c === broken
            ? {
                type: 'program',
                hasError: true,
                startPosition: { row: 0, column: 0 },
                childCount: 1,
                child: () => ({
                  type: 'ERROR',
                  hasError: true,
                  startPosition: { row: 0, column: 0 },
                  childCount: 0,
                  child: () => null,
                }),
              }
            : {
                type: 'program',
                hasError: false,
                startPosition: { row: 0, column: 0 },
                childCount: 0,
                child: () => null,
              },
      }),
    } as never);
    writeSpy.mockClear();

    await expect(writeFile({ path: 'src/greeter.ts', content: broken })).rejects.toThrow(/unparseable|refused/i);
    expect(writeSpy).not.toHaveBeenCalled();
    __resetParserCache();
  });

  it('still writes valid source normally', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(new Error('ENOENT'));
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);

    const result = await writeFile({ path: 'src/new.ts', content: 'export const x = 1;\n' });
    expect(result).toContain('File written');
  });
});

describe('insertion via the single substitution primitive (insert_* removed)', () => {
  afterEach(() => vi.restoreAllMocks());

  const original = 'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n';

  async function editOn(text: string, input: Record<string, unknown>) {
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(text) as never);
    let written = '';
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_u, c) => {
      written = Buffer.from(c as Uint8Array).toString('utf-8');
    });
    const result = await editFile(input, { filesReadThisTurn: new Set([input.path as string]) } as never).catch(
      (e: Error) => e.message,
    );
    return { result, written };
  }

  it('adds code by repeating the anchor inside replace', () => {
    // The documented idiom now that there is one operation: the anchor appears
    // in BOTH search and replace, and the new code rides along.
    return editOn(original, {
      path: 'src/greeter.ts',
      search: 'export function greet(name: string): string {',
      replace: '/** Greets someone. */\nexport function greet(name: string): string {',
    }).then(({ result, written }) => {
      expect(result).toContain('File edited');
      expect(written).toBe('/** Greets someone. */\n' + original);
    });
  });

  it('insert_after / insert_before / new_text are no longer accepted fields', () => {
    // They are not in the schema, so a model still sending them lands in the
    // missing-search/replace path and is told what to send instead — never a
    // silent no-op reported as success, which is what the removed
    // splitFusedAnchor recovery used to do (eight false "File edited" results
    // while duplicating text five times over, measured on gemma4).
    const declared = Object.keys(editFileDef.input_schema.properties ?? {});
    // replace_all is the ONE sanctioned addition beyond the substitution triple —
    // a whole-file multi-occurrence switch, not a new insertion surface. insert_*
    // and new_text must never reappear.
    // `within` is a locator, not a second write surface: it never carries
    // payload and is never written to the file. The pin that matters — no
    // insert_* / new_text resurrection — is directly below.
    expect(declared).toEqual(['path', 'search', 'replace', 'within', 'replace_all']);
    expect(declared).not.toContain('insert_after');
    expect(declared).not.toContain('insert_before');
    expect(declared).not.toContain('new_text');
  });

  it('no model-facing string still teaches a removed field', () => {
    // The schema check above passed while two error messages went on telling
    // the model to retry with `insert_after` — and it is not a synonym for
    // `replace`, so the payload was dropped and the retry failed identically.
    // An error message is prompt surface; checking only the schema misses it.
    const source = readFileSync(resolve(process.cwd(), 'src/agent/tools/fs.ts'), 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const removed of ['insert_after', 'insert_before', 'new_text']) {
      expect(source, `${removed} still appears outside a comment`).not.toContain(removed);
    }
  });

  it('a replace that drops the anchor is refused, not silently applied', () => {
    // The failure insert_* was built to prevent: asked to ADD a comment, a weak
    // model sends only the comment in replace, which MEANS delete the function.
    // The syntax guard is what catches it now.
    return editOn(original, {
      path: 'src/greeter.ts',
      search: 'export function greet(name: string): string {',
      replace: '/** Greets someone. */',
    }).then(({ result, written }) => {
      expect(result).toMatch(/syntax error|NOT modified/i);
      expect(written).toBe('');
    });
  });
});

describe('duplicated-tail repair (over-specified replace)', () => {
  afterEach(() => vi.restoreAllMocks());

  const original =
    '// Says hello to the given name.\n' +
    'export function welcome(name: string): string {\n' +
    '  return `Hello, ${name}!`;\n' +
    '}\n';

  it('trims a replace that restates the block body, applying the edit as an insertion', async () => {
    // Exactly what qwen2.5-coder sent for "add a JSDoc comment": search names
    // the HEADER, replace restates header AND body. Substituting duplicates the
    // body and the file stops parsing — so the whole task failed with the file
    // untouched, three attempts running.
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(original) as never);
    let written = '';
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_u, c) => {
      written = Buffer.from(c as Uint8Array).toString('utf-8');
    });

    const result = await editMsg({
      path: 'src/greeter.ts',
      search: 'export function welcome(name: string): string {',
      replace:
        '/**\n * Says hello.\n * @param name - the person\n */\n' +
        'export function welcome(name: string): string {\n  return `Hello, ${name}!`;\n}',
    });

    expect(result).toContain('File edited');
    expect(result).toMatch(/redundant tail was trimmed/i);

    // The JSDoc landed, the function survives EXACTLY once, and it still parses.
    expect(written).toContain('* @param name');
    expect(written.match(/export function welcome/g)).toHaveLength(1);
    expect(written.match(/return `Hello/g)).toHaveLength(1);
    expect((written.match(/\{/g) || []).length).toBe((written.match(/\}/g) || []).length);
  });

  it('never rewrites an edit that was already valid', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(original) as never);
    let written = '';
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_u, c) => {
      written = Buffer.from(c as Uint8Array).toString('utf-8');
    });

    const result = await editMsg({
      path: 'src/greeter.ts',
      search: 'export function welcome(name: string): string {',
      replace: 'export function greet(name: string): string {',
    });

    expect(result).not.toMatch(/redundant tail/i);
    expect(written).toContain('export function greet(name: string): string {');
  });
});

// ---------------------------------------------------------------------------
// read_file — recovering from a wrong path.
//
// The live failure (T2 smoke, qwen2.5-coder): the model asked for src/helpers.ts,
// which does not exist. Our error told it to "use search_files". It did exactly
// that — search_files("*helpers*") — got "No files found", and gave up. src/utils.ts,
// the file it actually needed, was one directory listing away.
//
// Searching for a filename the model INVENTED is the one query guaranteed to return
// nothing. We know what is in the directory; the error has to say so, and point at
// CONTENT search rather than name search.
// ---------------------------------------------------------------------------

describe('readFile — file-not-found recovery', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lists the real directory contents instead of sending the model to search for a name it invented', async () => {
    const { workspace, Uri } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(new Error('ENOENT'));
    // No exact basename match anywhere (helpers.ts does not exist) …
    const findFiles = vi.spyOn(workspace, 'findFiles') as unknown as ReturnType<typeof vi.fn>;
    findFiles.mockImplementation(async (glob: string) =>
      glob === 'src/*' ? [Uri.file('/ws/src/utils.ts'), Uri.file('/ws/src/index.ts')] : [],
    );
    vi.spyOn(workspace, 'asRelativePath').mockImplementation(((u: { fsPath: string }) =>
      u.fsPath.replace('/ws/', '')) as never);

    const err = await readFile({ path: 'src/helpers.ts' }).catch((e: Error) => e.message);
    expect(err).toContain('No file named "helpers.ts" exists');
    expect(err).toContain('src/utils.ts'); // the file it actually needs
    expect(err).toMatch(/search by CONTENT/i); // and not by the invented filename
  });

  it('still offers an exact basename match from another directory when one exists', async () => {
    const { workspace, Uri } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValueOnce(new Error('ENOENT'));
    const findFiles = vi.spyOn(workspace, 'findFiles') as unknown as ReturnType<typeof vi.fn>;
    findFiles.mockImplementation(async (glob: string) =>
      glob === '**/utils.ts' ? [Uri.file('/ws/src/lib/utils.ts')] : [],
    );
    vi.spyOn(workspace, 'asRelativePath').mockImplementation(((u: { fsPath: string }) =>
      u.fsPath.replace('/ws/', '')) as never);

    const err = await readFile({ path: 'utils.ts' }).catch((e: Error) => e.message);
    expect(err).toContain('Did you mean');
    expect(err).toContain('src/lib/utils.ts');
  });
});

describe('read_file on a directory (2026-08 audit)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('names list_directory instead of leaking a raw EISDIR', async () => {
    // Seen 7x in one llama3.2 run: raw "EISDIR: illegal operation on a
    // directory, read" with an absolute path — never converted the model.
    vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(
      Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'FileIsADirectory' }),
    );
    await expect(readFile({ path: 'src' })).rejects.toThrow(/is a directory.*list_directory\(path="src"\)/s);
  });
});

// ---------------------------------------------------------------------------
// `search` conflates WHERE to edit with WHAT to replace.
//
// The tool tells the model both "add surrounding lines to disambiguate" (grow
// `search`) and "REPEAT that anchor inside `replace`" (mirror everything you
// added). Every line added for uniqueness must be retyped verbatim in
// `replace` or it is silently deleted.
//
// Live repro, gemma4:e4b on a 530-line module with 20 identical bounds checks:
// the first edit failed "appears 20 times", so the model grew `search` to span
// the method header, docstring and None check — then wrote `replace` for only
// the line it wanted changed. The def, its docstring and the None check were
// deleted. Every existing guard passed it: delimiter balance is near-blind on
// Python, the tokens aligned, and the orphaned body re-indents into the
// preceding method, so the file still parses. It was reported as `File edited`
// and the model declared the fix "complete and verified".
//
// This is the failure the <=20-line eval fixtures cannot produce: with a unique
// anchor `search` never has to grow, so the two roles never diverge.
// ---------------------------------------------------------------------------
describe('edit_file — search must not double as the locator', () => {
  const module =
    'class FieldValidator12:\n' +
    '    def is_within_bounds(self, value):\n' +
    '        """Bounds check for field12."""\n' +
    '        if value is None:\n' +
    '            return False\n' +
    '        if value > self.maximum:\n' +
    '            return False\n' +
    '        return True\n' +
    '\n' +
    '\n' +
    'class FieldValidator13:\n' +
    '    def is_within_bounds(self, value):\n' +
    '        """Bounds check for field13."""\n' +
    '        if value is None:\n' +
    '            return False\n' +
    '        if value > self.maximum:\n' +
    '            return False\n' +
    '        return True\n';

  let written: string;
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    written = '';
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(module) as never);
    writeSpy = vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_uri, content) => {
      written = Buffer.from(content as Uint8Array).toString('utf-8');
    });
    writeSpy.mockClear();
  });

  describe('dropped-definition guard', () => {
    it('refuses an edit whose replace drops a def that search contained', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        search:
          '    def is_within_bounds(self, value):\n' +
          '        """Bounds check for field13."""\n' +
          '        if value is None:\n' +
          '            return False\n' +
          '        if value > self.maximum:',
        replace: '        if value >= self.maximum:',
      });

      expect(msg).toMatch(/def is_within_bounds/);
      expect(msg).toMatch(/drop|delete|repeat/i);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it('still allows a rename, which replaces a definition rather than dropping it', async () => {
      // The guard keys on the COUNT of definitions, not their text — a rename
      // changes the def line and must stay legal.
      const msg = await editMsg({
        path: 'src/validators.py',
        search: '    def is_within_bounds(self, value):\n        """Bounds check for field12."""',
        replace: '    def in_range(self, value):\n        """Bounds check for field12."""',
      });

      expect(msg).toContain('File edited');
      expect(written).toContain('def in_range(self, value):');
    });

    it('leaves edits that contain no definitions untouched by the guard', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        search: '        """Bounds check for field13."""\n        if value is None:',
        replace: '        """Bounds check for field13."""\n        if value is not None and False:',
      });

      expect(msg).toContain('File edited');
    });
  });

  describe('`within` locator', () => {
    it('resolves an otherwise-ambiguous search without growing it', async () => {
      // The whole point: search stays one line, so there is nothing to mirror.
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field13."""',
        search: '        if value > self.maximum:',
        replace: '        if value >= self.maximum:',
      });

      expect(msg).toContain('File edited');
      // Only field13's check changed; field12's is untouched.
      expect(written).toBe(module.replace(/(field13[\s\S]*?if value )>( self\.maximum)/, '$1>=$2'));
      expect(written).toContain(
        '"""Bounds check for field12."""\n        if value is None:\n            return False\n        if value > self.maximum:',
      );
    });

    it('errors when the locator is not in the file', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field99."""',
        search: '        if value > self.maximum:',
        replace: '        if value >= self.maximum:',
      });

      expect(msg).toMatch(/within/i);
      expect(msg).toMatch(/not found|does not appear/i);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it('errors when the locator is itself ambiguous', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '    def is_within_bounds(self, value):',
        search: '        if value > self.maximum:',
        replace: '        if value >= self.maximum:',
      });

      expect(msg).toMatch(/within/i);
      expect(msg).toMatch(/2 times|appears/i);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it('ignores a redundant locator when the search is unique in the file', async () => {
      // The locator sits BELOW the search text, so scoping to "after the
      // anchor" hid a line plainly present in the file and reported "search
      // string not found". Measured on three 50-task SWE-bench runs, 13 of 42
      // multi-line not-found failures were this, every one of them with a
      // single whole-file occurrence. One occurrence means the locator has
      // nothing to disambiguate, so it must not be able to veto the edit.
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field13."""',
        search: '        """Bounds check for field12."""',
        replace: '        """Bounds check for field12 (revised)."""',
      });

      expect(msg).toContain('File edited');
      expect(written).toContain('Bounds check for field12 (revised).');
      // and it is told why, so it stops paying for locators it does not need
      expect(msg).toMatch(/locator was not needed|was ignored/i);
    });

    it('still refuses when the search is ambiguous and the locator excludes it', async () => {
      // Both `def is_within_bounds` lines sit above this locator, so the scoped
      // search finds nothing and the whole-file fallback sees TWO occurrences.
      // That is exactly the case `within` exists for, so falling back would be
      // guessing. Refuse instead of writing to a region we cannot identify.
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field13."""',
        search: '    def is_within_bounds(self, value):',
        replace: '    def is_within_bounds(self, value):  # checked',
      });

      // Not "search string not found": the search is fine, the locator is
      // below it (#161 ML-74).
      expect(msg).toMatch(/occurs 2 times .* all above your 'within' locator/);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    // An UNRESOLVABLE locator used to be fatal on the spot: `resolveWithin`
    // threw several hundred lines before the whole-file fallback that exists to
    // rescue exactly this. The two cases below are what that cost. Measured
    // over 15,152 recorded edit_file calls, a non-unique locator failed 343
    // times and an absent one 265, against 47 for the distance guard — the only
    // locator failure that ever reached the fallback. Pairing the same
    // (file, search) tried both with and without a locator inside one run, 96
    // succeeded only WITHOUT it against 63 only WITH it (McNemar p=0.011), and
    // 59% of those 96 died here.
    //
    // Note the search below is UNIQUE, which is the whole difference from the
    // two locator-error tests above: those use a search that appears twice, so
    // the locator is load-bearing and its error still stands.
    it('applies the edit when the locator is ABSENT but the search is unique', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field99."""',
        search: '        """Bounds check for field12."""',
        replace: '        """Bounds check for field12 (revised)."""',
      });

      expect(msg).toContain('File edited');
      expect(written).toContain('Bounds check for field12 (revised).');
      // and it is told the locator was unusable, not merely unnecessary
      expect(msg).toMatch(/could not be used/i);
      expect(msg).toMatch(/not found|does not appear/i);
    });

    it('applies the edit when the locator is AMBIGUOUS but the search is unique', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '    def is_within_bounds(self, value):',
        search: '        """Bounds check for field12."""',
        replace: '        """Bounds check for field12 (revised)."""',
      });

      expect(msg).toContain('File edited');
      expect(written).toContain('Bounds check for field12 (revised).');
      expect(msg).toMatch(/could not be used/i);
      expect(msg).toMatch(/2 times|appears/i);
    });

    it('still raises the locator error when the search is AMBIGUOUS', async () => {
      // The locator is load-bearing here, so its failure is the thing to fix
      // and must not be swallowed by the fallback.
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field99."""',
        search: '        if value > self.maximum:',
        replace: '        if value >= self.maximum:',
      });

      expect(msg).toMatch(/within/i);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it('reports the SEARCH problem, not the locator, when neither resolves', async () => {
      // A bad locator and a search that is nowhere in the file are two faults,
      // and the not-found path carries the recovery text quoting the real file.
      // Complaining about the locator would point at the lesser one.
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field99."""',
        search: '        raise NotImplementedError("absent")',
        replace: '        raise NotImplementedError("still absent")',
      });

      // Discriminating on purpose: the OLD locator error also contained the
      // words "not found in", so matching that alone passed either way and
      // pinned nothing. What must be true is that the message is about the
      // SEARCH and never mentions the locator.
      expect(msg).toMatch(/search string not found/i);
      expect(msg).not.toMatch(/'within'/);
      expect(msg).not.toMatch(/locator/i);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    // Adversarial cases for the deferred-locator branch. Making a locator error
    // non-fatal widens the set of edits that reach the writer, so each of these
    // asks whether some OTHER guard got bypassed on the way.
    describe('an unresolvable locator must not bypass the other guards', () => {
      it('still rejects replace_all, which is checked before the locator', async () => {
        const msg = await editMsg({
          path: 'src/validators.py',
          within: '"""Bounds check for field99."""',
          search: '        """Bounds check for field12."""',
          replace: '        """Bounds check for field12 (revised)."""',
          replace_all: true,
        });

        expect(msg).toMatch(/replace_all/);
        expect(writeSpy).not.toHaveBeenCalled();
      });

      it('still reports a no-op edit rather than claiming success', async () => {
        const same = '        """Bounds check for field12."""';
        const msg = await editMsg({
          path: 'src/validators.py',
          within: '"""Bounds check for field99."""',
          search: same,
          replace: same,
        });

        expect(msg).not.toContain('File edited');
        expect(writeSpy).not.toHaveBeenCalled();
      });

      it('still refuses a replace that drops a definition the search contained', async () => {
        const msg = await editMsg({
          path: 'src/validators.py',
          within: '    def is_within_bounds(self, value):', // ambiguous locator
          search:
            '    def is_within_bounds(self, value):\n' +
            '        """Bounds check for field13."""\n' +
            '        if value is None:\n' +
            '            return False\n' +
            '        if value > self.maximum:',
          replace: '        if value >= self.maximum:',
        });

        expect(msg).toMatch(/drop|delete|repeat/i);
        expect(writeSpy).not.toHaveBeenCalled();
      });
    });

    describe('an unresolvable locator writes the RIGHT region', () => {
      // "File edited" is not enough: a locator branch that picks the wrong span
      // is the outcome worth preventing, so assert the bytes.
      it('edits the one occurrence and leaves its sibling untouched', async () => {
        const msg = await editMsg({
          path: 'src/validators.py',
          within: 'NOT IN THIS FILE AT ALL',
          search: '        """Bounds check for field13."""',
          replace: '        """Bounds check for field13 (revised)."""',
        });

        expect(msg).toContain('File edited');
        expect(written).toBe(module.replace('field13."""', 'field13 (revised)."""'));
        // the sibling block is byte-identical
        expect(written).toContain('"""Bounds check for field12."""');
      });

      it('handles a locator that appears many times, not merely twice', async () => {
        const msg = await editMsg({
          path: 'src/validators.py',
          within: 'return False', // appears 4x
          search: '        """Bounds check for field12."""',
          replace: '        """Bounds check for field12 (revised)."""',
        });

        expect(msg).toContain('File edited');
        expect(written).toBe(module.replace('field12."""', 'field12 (revised)."""'));
      });

      it('handles a multi-line locator that is absent', async () => {
        const msg = await editMsg({
          path: 'src/validators.py',
          within: 'class FieldValidator99:\n    def missing(self):',
          search: '        """Bounds check for field12."""',
          replace: '        """Bounds check for field12 (revised)."""',
        });

        expect(msg).toContain('File edited');
        expect(written).toContain('field12 (revised).');
      });

      it('applies the same tolerance tiers as the redundant-locator fallback', async () => {
        // Indentation differs from the file, so this resolves on a tolerance
        // tier rather than exactly. The branch uses the same findEditMatch and
        // the same count check as fallBackToWholeFile, so it must behave alike.
        const msg = await editMsg({
          path: 'src/validators.py',
          within: 'NOT IN THIS FILE AT ALL',
          search: '"""Bounds check for field12."""', // no leading indent
          replace: '"""Bounds check for field12 (revised)."""',
        });

        expect(msg).toContain('File edited');
        expect(written).toContain('field12 (revised).');
      });
    });

    it('explains an unusable locator without doubling the error prefix', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field99."""',
        search: '        """Bounds check for field12."""',
        replace: '        """Bounds check for field12 (revised)."""',
      });

      expect(msg).toContain('File edited');
      // the note quotes the locator problem, but the result is NOT an error
      expect(msg).not.toMatch(/Error: edit_file/);
      expect(msg).not.toMatch(/The file was NOT modified/);
      expect(msg).toMatch(/could not be used/i);
    });

    it('rejects `within` together with replace_all as contradictory', async () => {
      const msg = await editMsg({
        path: 'src/validators.py',
        within: '"""Bounds check for field13."""',
        search: '        if value > self.maximum:',
        replace: '        if value >= self.maximum:',
        replace_all: true,
      });

      expect(msg).toMatch(/within/i);
      expect(msg).toMatch(/replace_all/);
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it('refuses to splice a match that is nowhere near the locator', async () => {
      // A wrong locator must fail loudly rather than quietly editing a distant
      // region — the silent-wrong-region write is the outcome worth preventing.
      const far = `${'# padding\n'.repeat(80)}${module}`;
      const { workspace } = await import('vscode');
      vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(far) as never);

      const msg = await editMsg({
        path: 'src/validators.py',
        within: '# padding',
        search: '        if value > self.maximum:',
        replace: '        if value >= self.maximum:',
      });

      expect(msg).toMatch(/within/i);
      expect(writeSpy).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // The ambiguity error is prompt surface, and it was steering models into
  // silent mass-corruption.
  //
  // Live, granite4.1:3b on the 20-identical-anchors fixture:
  //   #1 search='if value > self.maximum:'        -> "appears 20 times"
  //   #2 same + replace_all, search==replace      -> "identical"
  //   #3 same + replace_all, correct replace      -> OK, "20 occurrences replaced"
  // Call #3 SUCCEEDED and rewrote all twenty validators when the task named
  // one. The error offered `replace_all` as a coequal escape from ambiguity —
  // and it is the cheaper of the two, since "add more surrounding context" is
  // exactly what a small model cannot do.
  //
  // `within` was absent from this message entirely: the schema description
  // advertised it, the failure path never did. granite used `within` once in
  // nine trials; gemma4 (which had read the schema) used it four times. The
  // error a model reads at the moment of failure outweighs the description it
  // read at the start.
  // -------------------------------------------------------------------------
  describe('ambiguous-match error', () => {
    const twice =
      'class A:\n    def check(self, v):\n        if v > self.max:\n            return False\n' +
      'class B:\n    def check(self, v):\n        if v > self.max:\n            return False\n';

    beforeEach(async () => {
      vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
      const { workspace } = await import('vscode');
      vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(twice) as never);
    });

    it('offers `within` as the way to disambiguate', async () => {
      const msg = await editMsg({
        path: 'src/m.py',
        search: '        if v > self.max:',
        replace: '        if v >= self.max:',
      });
      expect(msg).toContain('appears 2 times');
      expect(msg, 'the fix must reach the failure path, not just the schema').toMatch(/within/);
    });

    it('presents replace_all as destructive, not as a coequal shortcut', async () => {
      const msg = await editMsg({
        path: 'src/m.py',
        search: '        if v > self.max:',
        replace: '        if v >= self.max:',
      });
      // It must still be reachable — replace_all is correct when the caller
      // really does mean every occurrence — but it must not read as the easy
      // way out of an ambiguous match.
      expect(msg).toMatch(/replace_all/);
      expect(msg).toMatch(/EVERY|all 2\b|every occurrence/i);
      const withinAt = msg.search(/within/);
      const replaceAllAt = msg.search(/replace_all/);
      // Guard the ordering assertion: String.search returns -1 when absent, so
      // without this the test passes precisely when `within` is missing.
      expect(withinAt).toBeGreaterThanOrEqual(0);
      expect(replaceAllAt).toBeGreaterThanOrEqual(0);
      expect(withinAt, 'within must be offered before replace_all').toBeLessThan(replaceAllAt);
    });
  });

  it('advertises `within` in the tool schema', () => {
    const props = editFileDef.input_schema.properties as Record<string, { description?: string }>;
    expect(props.within).toBeDefined();
    expect(props.within.description).toMatch(/uniqu/i);
    // The schema must stop telling models to grow `search` as the only way out
    // of an ambiguous match — that instruction is what opens the trap.
    expect(editFileDef.description).toMatch(/within/);
  });
});

describe('edit_file — structured outcome flags', () => {
  // One boolean was doing three jobs. `File edited: <path>` is returned both
  // when bytes changed and when nothing was written, and "the parse gate did
  // not refuse" covers "parses cleanly", "no grammar for this language" and
  // "still broken, but no worse". Measured over 3,510 recorded runs: 704 of
  // 5,689 successes (12.4%) wrote nothing, and every metric counting
  // successful edits counted them.
  const module = ['def alpha():', '    return 1', '', '', 'def beta():', '    return 2', ''].join('\n');
  let decisions: { kind: string; [k: string]: unknown }[];
  let written: string;

  beforeEach(async () => {
    decisions = [];
    written = '';
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'agent' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockImplementation(async () => Buffer.from(written || module) as never);
    vi.spyOn(workspace.fs, 'writeFile').mockImplementation(async (_u, c) => {
      written = Buffer.from(c as Uint8Array).toString('utf-8');
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const ctx = () => ({ logDecision: (d: never) => decisions.push(d) }) as never;
  /** As in the loop, which records the run's own edits. */
  const afterOwnEdit = () =>
    ({
      logDecision: (d: never) => decisions.push(d),
      appliedEdits: new Map([['m.py', [{ search: '    return 1', replace: '    return 99' }]]]),
    }) as never;
  const outcomes = () => decisions.filter((d) => d.kind === 'edit_outcome');

  it('reports applied=true and a parse verdict when bytes change', async () => {
    const msg = await editMsg({ path: 'm.py', search: '    return 1', replace: '    return 99' }, ctx());
    expect(msg).toContain('File edited');
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toMatchObject({ path: 'm.py', applied: true });
    expect(['ok', 'unchecked', 'not-worse']).toContain(outcomes()[0].parses);
  });

  it('reports applied=FALSE when the edit was already applied and nothing is written', async () => {
    // The 12.4%. Both calls return success; only the flag tells them apart.
    await editMsg({ path: 'm.py', search: '    return 1', replace: '    return 99' }, ctx());
    const before = written;
    const msg = await editMsg({ path: 'm.py', search: '    return 1', replace: '    return 99' }, afterOwnEdit());
    expect(msg).toContain('No change needed');
    expect(written).toBe(before);
    expect(outcomes()).toHaveLength(2);
    expect(outcomes()[0].applied).toBe(true);
    expect(outcomes()[1].applied).toBe(false);
  });

  it('does not claim a parse verdict for an edit that wrote nothing', async () => {
    await editMsg({ path: 'm.py', search: '    return 1', replace: '    return 99' }, ctx());
    await editMsg({ path: 'm.py', search: '    return 1', replace: '    return 99' }, afterOwnEdit());
    expect(outcomes()[1]).toMatchObject({ applied: false, parses: 'unchecked' });
    expect(outcomes()[1].writesSinceVerify).toBeUndefined();
  });

  it('emits nothing when there is no sink, and still applies the edit', async () => {
    // Tools are called outside the loop in unit tests and direct callers; the
    // emit site must never be load-bearing.
    const msg = await editMsg({ path: 'm.py', search: '    return 1', replace: '    return 99' });
    expect(msg).toContain('File edited');
    expect(decisions).toHaveLength(0);
  });

  it('does not record applied=true for a write that threw', async () => {
    // The record says what reached the disk, so it is emitted after the write,
    // not on the way to it.
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'writeFile').mockRejectedValue(new Error('EACCES'));
    const msg = await editMsg({ path: 'm.py', search: '    return 1', replace: '    return 99' }, ctx());
    expect(msg).toContain('EACCES');
    expect(outcomes().filter((d) => d.applied)).toHaveLength(0);
  });

  it('emits no outcome at all when the edit is REFUSED', async () => {
    const msg = await editMsg({ path: 'm.py', search: 'nowhere in the file', replace: 'x' }, ctx());
    expect(msg).not.toContain('File edited');
    expect(outcomes()).toHaveLength(0);
  });
});

// #107: fence-write coercion turns a printed code block into write_file. A
// block holding only the new function parsed fine and replaced the whole file.
describe('write_file synthesized from a printed fence', () => {
  const calculator = 'def add(a, b):\n    return a + b\n\n\ndef subtract(a, b):\n    return a - b\n';
  const snippet = 'def multiply(a, b):\n    return a * b\n';

  async function setup(existing: string) {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from(existing) as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);
    return vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
  }

  afterEach(() => vi.restoreAllMocks());

  it('refuses a snippet that would delete what the file defines', async () => {
    const write = await setup(calculator);
    await expect(
      writeFile({ path: 'calculator.py', content: snippet }, { synthesizedFromFence: true }),
    ).rejects.toThrow(/missing add, subtract/);
    expect(write).not.toHaveBeenCalled();
  });

  it('writes a fence that holds the whole file plus the change', async () => {
    const write = await setup(calculator);
    const result = await writeFile(
      { path: 'calculator.py', content: calculator + '\n\n' + snippet },
      { synthesizedFromFence: true },
    );
    expect(result).toBe('File written: calculator.py');
    expect(write).toHaveBeenCalledOnce();
  });

  it("leaves a write the model called itself to the model's judgement", async () => {
    const write = await setup(calculator);
    await writeFile({ path: 'calculator.py', content: snippet }, {});
    expect(write).toHaveBeenCalledOnce();
  });

  // #164 ML-16: a script with no def/class/const lines has nothing for the
  // definition check to miss, so printing just its loop replaced the file.
  const train = [
    'import torch',
    'from model import Net',
    'net = Net()',
    'opt = torch.optim.SGD(net.parameters(), lr=0.1)',
    'for epoch in range(10):',
    '    loss = net.step(opt)',
    '    print(epoch, loss)',
    "torch.save(net.state_dict(), 'net.pt')",
    '',
  ].join('\n');

  it('refuses a fence holding only part of a definition-free script (the ML-16 case)', async () => {
    const write = await setup(train);
    await expect(
      writeFile(
        { path: 'train.py', content: 'for epoch in range(20):\n    loss = net.step(opt)\n    print(epoch, loss)\n' },
        { synthesizedFromFence: true },
      ),
    ).rejects.toThrow(/keeps only 2 of the 8 lines/);
    expect(write).not.toHaveBeenCalled();
  });

  it('writes a fence that is the whole script with the change', async () => {
    const write = await setup(train);
    await writeFile(
      { path: 'train.py', content: train.replace('range(10)', 'range(20)') },
      { synthesizedFromFence: true },
    );
    expect(write).toHaveBeenCalledOnce();
  });

  it('a file of fewer than 3 lines is left to the definition check', async () => {
    const write = await setup('x = 1\nprint(x)\n');
    await writeFile({ path: 'tiny.py', content: 'y = 2\n' }, { synthesizedFromFence: true });
    expect(write).toHaveBeenCalledOnce();
  });
});

describe('keptLineShare', () => {
  it('counts the non-blank lines of the old file found anywhere in the new one, trimmed', () => {
    expect(keptLineShare('a\n\n  b\nc\nd\n', 'b\nzz\na\n')).toEqual({ lines: 4, kept: 0.5 });
    expect(keptLineShare('\n\n', 'x')).toEqual({ lines: 0, kept: 1 });
  });
});

describe('droppedTopLevelDefinitions', () => {
  it('finds top-level definitions across languages that the new content lacks', () => {
    const ts = 'export function a() {}\nexport const b = 1;\nclass C {\n  method() {}\n}\n';
    expect(droppedTopLevelDefinitions(ts, 'export function a() {}')).toEqual(['b', 'C']);
    const go = 'func (s *Server) Start() {}\nfunc helper() {}\ntype Server struct{}\n';
    expect(droppedTopLevelDefinitions(go, 'func helper() {}')).toEqual(['Start', 'Server']);
  });

  it('ignores indented definitions, which a rewritten body may rename', () => {
    expect(
      droppedTopLevelDefinitions('class A:\n    def old(self): pass\n', 'class A:\n    def new(self): pass\n'),
    ).toEqual([]);
  });
});

// #109: the window was N non-blank replace lines but N PHYSICAL file lines, so
// a region with a blank line in it came back short and its tail was duplicated.
describe('findIntentTarget — regions with blank lines', () => {
  it('returns the whole region the replacement covers', () => {
    const file = 'TOTAL = compute_subtotal(items, tax_rate, shipping)\n\nprint(format_currency(TOTAL))\n';
    const replace = "TOTAL = compute_subtotal(items, tax_rate, shipping, region)\nprint(format_currency(TOTAL, 'USD'))";
    // Two non-blank lines in, two non-blank lines out. The old result stopped
    // at the blank line, so the print line was left in place and the
    // replacement's print line was added after it -- printed twice.
    expect(findIntentTarget(file, replace)).toBe(
      'TOTAL = compute_subtotal(items, tax_rate, shipping)\n\nprint(format_currency(TOTAL))',
    );
  });
});

// #109: the audit-mode edit path did not pass `within`.
describe('editFile audit mode with within', () => {
  afterEach(() => {
    __setDefaultAuditBufferForTests(null);
    vi.restoreAllMocks();
  });

  it('edits the occurrence after the locator', async () => {
    const buf = new AuditBuffer();
    __setDefaultAuditBufferForTests(buf);
    vi.spyOn(settings, 'getConfig').mockReturnValue({ agentMode: 'audit' } as never);
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('## One\nvalue\n## Two\nvalue\n') as never);
    const context = { config: { agentMode: 'audit' } as never, filesReadThisTurn: new Set(['notes.md']) };

    await editFile({ path: 'notes.md', search: 'value', replace: 'changed', within: '## Two' }, context as never);

    expect(buf.read('notes.md').content).toBe('## One\nvalue\n## Two\nchanged\n');
  });
});

// #108: the content hash was recorded before the syntax guard refused a write.
describe('write_file circular-write history', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not record a write the syntax guard refused', async () => {
    const { workspace } = await import('vscode');
    vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('export const a = 1;\n') as never);
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValue(undefined as never);
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValue(undefined as never);
    const writeHistoryByFile = new Map<string, Set<string>>();
    const broken = 'export const a = (;\n';

    await expect(writeFile({ path: 'a.ts', content: broken }, { writeHistoryByFile })).rejects.toThrow(/refused/);
    expect(writeHistoryByFile.get('a.ts')?.size ?? 0).toBe(0);
    // The retry gets the same syntax refusal, not "byte-identical to a version you already wrote".
    await expect(writeFile({ path: 'a.ts', content: broken }, { writeHistoryByFile })).rejects.toThrow(/refused/);
  });
});
