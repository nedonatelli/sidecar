import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspace } from 'vscode';
import type { LoopState } from './state.js';
import type { AgentCallbacks } from '../loop.js';
import type { ToolUseContentBlock } from '../../ollama/types.js';
import { failed, mutated, type ToolOutcome } from '../tools/toolOutcome.js';
import {
  isScratchCandidate,
  madeByRun,
  noteScratchToolCalls,
  selectScratchFiles,
  definesTests,
  scratchDestination,
  initScratchRunState,
  captureScratchBaseline,
  cleanupScratchAtTermination,
} from './scratchCleanup.js';

describe('isScratchCandidate (#387, #418)', () => {
  it.each([
    'reproduce_issue.py',
    'reproduce.py',
    'repro.py',
    'repro_issue.py',
    'verify_fix.py',
    'debug_output.js',
    'debug_x.py',
    'scratch.ts',
    'scratch.py',
    'check_roots.py',
    'check_fix.py',
    'compare_simps.py',
    'test_repro.py',
    'test_repro_null_byte.py',
    'test_kronecker.py',
    'test_version.ts',
    'pkg/repro_issue.py',
    'sympy/core/scratch.py',
    // #662: a scratch word anywhere in the name, below the root too.
    'tmp_reproduce_issue.py',
    'simple_repro.py',
    'bug_reproduction.py',
    'reproduction_final.py',
    '_repro_tmp.py',
    'repro2.py',
    'sympy/simple_repro.py',
    // #662: at the root, tmp/temp and more digging verbs as a prefix, or a _test/_debug suffix.
    'tmp_test_converter.py',
    'temp_check.py',
    'inspect_enum.py',
    'investigate_apart.py',
    'trace_issue.py',
    'understand_fix2.py',
    'comprehensive_test.py',
    'final_test.py',
    'deep_debug.py',
    'final_verification.py',
  ])('marks %s', (rel) => {
    expect(isScratchCandidate(rel)).toBe(true);
  });

  it.each([
    'sympy/core/tests/test_mod_fix.py',
    'tests/utils_tests/test_autoreload_null_byte.py',
    'src/newModule.ts',
    'README.md',
    'conftest_notes.txt',
    '.sidecar/scratchpad/run-1/reproduce_issue.py',
    // #418: config and entry files, and deliverables, at the root.
    'jest.config.js',
    'conftest.py',
    'setup.py',
    'vite.config.ts',
    'eslint.config.mjs',
    'noxfile.py',
    'manage.py',
    'convert.py',
    'example.py',
    'run.sh',
    // #418: prefixes need a boundary and a script extension.
    'pkg/test_fixtures.py',
    'src/verify-email.tsx',
    'src/VerifyEmail.tsx',
    'verifier.py',
    'reproducible.md',
    '.github/workflows/check_links.yml',
    // #418: the generic verbs are modules away from the root.
    'myapp/debug_toolbar.py',
    'auth/verify_token.py',
    'src/verify-email.ts',
    // #418: never under a test directory.
    'tests/test_issue_1234.py',
    'tests/test_repro_issue.py',
    'tests/ordering/test_issue.py',
    'tests/roots/test-ext-autodoc/target/repro_issue.py',
    'src/__tests__/repro.test.ts',
    'pkg/testing/scratch.py',
    'spec/repro_spec.ts',
    // #662: the root-only names are modules below the root, and a scratch word needs a boundary.
    'sensors/temp_probe.py',
    'pkg/tmp_utils.py',
    'pkg/comprehensive_test.py',
    'sympy/inspect_args.py',
    'src/trace_utils.ts',
    'pkg/reproducible.py',
    'templates.py',
    'tracer.py',
    'contest.py',
  ])('leaves %s alone', (rel) => {
    expect(isScratchCandidate(rel)).toBe(false);
  });
});

describe('madeByRun (#418)', () => {
  it('counts a path a file tool wrote', () => {
    expect(madeByRun('reproduce_issue.py', new Set(['reproduce_issue.py']), [])).toBe(true);
    expect(madeByRun('pkg/repro.py', new Set(['pkg/repro.py']), [])).toBe(true);
  });

  it.each([
    "cat <<'EOF' > reproduce_issue.py\nprint(1)\nEOF",
    'python reproduce_issue.py',
    'python ./reproduce_issue.py && echo ok',
    `python -c "open('reproduce_issue.py','w').write('x')"`,
  ])('counts a file a command names: %s', (cmd) => {
    expect(madeByRun('reproduce_issue.py', new Set(), [cmd])).toBe(true);
  });

  it('does not count a file no call of this run named', () => {
    expect(madeByRun('reproduce_issue.py', new Set(['pkg/mod.py']), ['python -m pytest tests'])).toBe(false);
    // A longer name is not the file.
    expect(madeByRun('repro.py', new Set(), ['python repro.py.bak', 'cat old_repro.py'])).toBe(false);
  });
});

describe('selectScratchFiles (#387)', () => {
  it('selects scratch files nothing else in the change refers to', () => {
    const created = ['reproduce_issue.py', 'tests/test_regression.py'];
    const contents = new Map([
      ['reproduce_issue.py', 'from pkg import f\nprint(f())\n'],
      ['tests/test_regression.py', 'def test_f(): ...\n'],
      ['pkg/mod.py', 'def f(): return 1\n'],
    ]);
    expect(selectScratchFiles(created, contents, 'fix f')).toEqual(['reproduce_issue.py']);
  });

  it('keeps a scratch-named file a file that stays imports', () => {
    const created = ['pkg/fixtures/repro_issue.py', 'tests/test_ext_autodoc.py'];
    const contents = new Map([
      ['pkg/fixtures/repro_issue.py', 'class A: ...\n'],
      ['tests/test_ext_autodoc.py', "actual = do_autodoc(app, 'class', 'fixtures.repro_issue.A')\n"],
    ]);
    // The test is under a test directory, so it stays, and so does the fixture it uses.
    expect(selectScratchFiles(created, contents, '')).toEqual([]);
  });

  // #511: a reference from a file that is itself moved used to keep the file it named.
  it('moves a helper that only a moved scratch file imports', () => {
    const created = ['repro.py', 'repro_settings.py'];
    const contents = new Map([
      ['repro.py', 'import repro_settings\nfrom pkg import f\nprint(f())\n'],
      ['repro_settings.py', 'DEBUG = True\n'],
    ]);
    expect(selectScratchFiles(created, contents, '')).toEqual(['repro.py', 'repro_settings.py']);
  });

  it('moves a chain of scratch files that refer to each other (django-16910)', () => {
    const created = ['repro.py', 'repro_models.py', 'repro_test.py'];
    const contents = new Map([
      ['repro_test.py', 'from repro_models import Main\n'],
      ['repro_models.py', 'import repro\nclass Main: ...\n'],
      ['repro.py', 'import django\n'],
      ['django/db/models/query.py', 'def only(self, *fields): ...\n'],
    ]);
    expect(selectScratchFiles(created, contents, '')).toEqual(['repro.py', 'repro_models.py', 'repro_test.py']);
  });

  it('moves scratch files that refer to each other in a cycle', () => {
    const contents = new Map([
      ['repro_a.py', 'import repro_b\n'],
      ['repro_b.py', 'import repro_a\n'],
    ]);
    expect(selectScratchFiles(['repro_a.py', 'repro_b.py'], contents, '')).toEqual(['repro_a.py', 'repro_b.py']);
  });

  it('keeps what a candidate kept for another reason refers to, and what source refers to', () => {
    // The user named repro.py, so it stays, and its helper stays with it.
    const named = new Map([
      ['repro.py', 'import repro_helpers\n'],
      ['repro_helpers.py', 'X = 1\n'],
    ]);
    expect(selectScratchFiles(['repro.py', 'repro_helpers.py'], named, 'run repro.py')).toEqual([]);
    // An edited source file imports the script: it stays, and a scratch file that only it names is moved.
    const fromSource = new Map([
      ['pkg/mod.py', 'from scratch_util import helper\n'],
      ['scratch_util.py', 'def helper(): ...\n'],
      ['reproduce_issue.py', 'import scratch_util\n'],
    ]);
    expect(selectScratchFiles(['reproduce_issue.py', 'scratch_util.py'], fromSource, '')).toEqual([
      'reproduce_issue.py',
    ]);
  });

  it('does not count a longer name containing the stem as a reference', () => {
    const contents = new Map([['pkg/mod.py', 'reproduce_issue_count = 0\n']]);
    expect(selectScratchFiles(['reproduce_issue.py'], contents, '')).toEqual(['reproduce_issue.py']);
  });

  // #662: what a reference is. In django-13158, `tmp_reproduce_issue.py` defined `def test_union_issue():`,
  // which kept `test_union_issue.py`.
  it('does not count a function of the same name as a reference', () => {
    const contents = new Map([
      ['tmp_reproduce_issue.py', 'def test_union_issue():\n    assert qs.union(qs2).none().count() == 0\n'],
      ['pkg/mod.py', 'def test_union_issue_helper(): ...\n'],
    ]);
    expect(selectScratchFiles(['tmp_reproduce_issue.py', 'test_union_issue.py'], contents, '')).toEqual([
      'tmp_reproduce_issue.py',
      'test_union_issue.py',
    ]);
    // A test function in a kept file has the stem's name too (sympy-22840).
    const kept = new Map([['sympy/simplify/tests/test_cse.py', 'def test_matrixsymbol_cse():\n    ...\n']]);
    expect(selectScratchFiles(['test_matrixsymbol_cse.py'], kept, '')).toEqual(['test_matrixsymbol_cse.py']);
  });

  it.each([
    ['its file name', 'run.sh', 'python repro_helper.py\n'],
    ['an import', 'pkg/mod.py', 'import os, repro_helper\n'],
    ['a from-import', 'pkg/mod.py', 'from repro_helper import make\n'],
    ['an import from a package', 'pkg/mod.py', 'from pkg import repro_helper\n'],
    ['a dotted import', 'pkg/mod.py', 'from pkg.repro_helper import make\n'],
    ['python -m', 'Makefile', 'check:\n\tpython -m repro_helper\n'],
    ['a quoted module name', 'pkg/settings.py', "os.environ['DJANGO_SETTINGS_MODULE'] = 'repro_helper'\n"],
    ['a quoted dotted name', 'pkg/urls.py', "ROOT_URLCONF = 'pkg.repro_helper'\n"],
    ['a quoted relative path', 'src/index.ts', "import { make } from './repro_helper';\n"],
    ['a reST automodule', 'docs/index.rst', '.. automodule:: repro_helper\n   :members:\n'],
  ])('counts %s as a reference (#662)', (_what, other, text) => {
    expect(selectScratchFiles(['repro_helper.py'], new Map([[other, text]]), '')).toEqual([]);
  });

  // #662: under a test directory, a file named as scratch outright moves when it defines no tests.
  it('moves a repro-named script under a test directory only when it defines no tests', () => {
    const contents = new Map([
      ['tests/reproduce_issue.py', 'from django.conf import settings\nsettings.configure()\nprint(run())\n'],
      ['tests/delete/repro.py', 'class ReproTests(TestCase):\n    def test_delete_clears_pk(self): ...\n'],
      ['tests/test_repro_issue.py', 'def test_issue():\n    assert f() == 1\n'],
      ['tests/test_http_fix.py', 'print(parse_http_date("x"))\n'],
      ['testing/reproduce_issue_v2.py', 'print(1)\n'],
    ]);
    expect(selectScratchFiles([...contents.keys()], contents, '')).toEqual([
      'tests/reproduce_issue.py',
      'testing/reproduce_issue_v2.py',
    ]);
    // Unread (too big, or gone): it stays.
    expect(selectScratchFiles(['tests/reproduce_issue.py'], new Map(), '')).toEqual([]);
    // A test that stays and imports it keeps it.
    const used = new Map([
      ['tests/repro_models.py', 'class Thing(models.Model): ...\n'],
      ['tests/test_thing.py', 'from .repro_models import Thing\n\ndef test_thing(): ...\n'],
    ]);
    expect(selectScratchFiles(['tests/repro_models.py'], used, '')).toEqual([]);
  });

  it('keeps a file the user asked for by name', () => {
    expect(selectScratchFiles(['repro.py'], new Map(), 'Write repro.py that shows the crash')).toEqual([]);
  });

  it('keeps a root test_ file when the project already keeps test_ files at its root (#418)', () => {
    expect(selectScratchFiles(['test_parser.py'], new Map(), 'add tests', ['app.py', 'test_app.py'])).toEqual([]);
    expect(selectScratchFiles(['test_parser.py'], new Map(), 'add tests', ['app.py', 'README.md'])).toEqual([
      'test_parser.py',
    ]);
    // The strong prefixes don't depend on the convention.
    expect(selectScratchFiles(['test_repro.py'], new Map(), '', ['test_app.py'])).toEqual(['test_repro.py']);
  });

  // #541: below the root, a created file that defines tests is a test, unless its name says scratch outright.
  it('keeps a test-defining file below the root, and still moves repro-named and test-free scripts', () => {
    const contents = new Map([
      ['src/test_fix_parser.py', 'class TestParser:\n    def test_empty(self): ...\n'],
      [
        'src/utils/test_utils.ts',
        "import { add } from './utils';\ndescribe('add', () => {\n  it('adds', () => {});\n});\n",
      ],
      ['src/test_repro_crash.py', 'def test_crash():\n    crash()\n'],
      ['test_repro.py', 'def test_crash():\n    crash()\n'],
      ['test_issue.py', 'from pkg import f\nprint(f())\n'],
      ['reproduce_issue.py', 'from pkg import f\nprint(f())\n'],
      ['check.sh', 'test -f out.txt && echo ok\n'],
    ]);
    expect(selectScratchFiles([...contents.keys()], contents, 'fix the parser')).toEqual([
      'src/test_repro_crash.py',
      'test_repro.py',
      'test_issue.py',
      'reproduce_issue.py',
      'check.sh',
    ]);
  });

  // In recorded SWE runs, 31 of the 32 test-defining files the broad rule kept were root self-checks.
  it('still moves a root file that defines tests: the agent checking its own fix', () => {
    const contents = new Map([
      ['test_fix.py', 'from pkg import f\n\ndef test_fix():\n    assert f() == 1\n'],
      ['test_fix_verification.py', 'def test_verify():\n    assert True\n'],
      ['test_proxy_issue.py', 'class TestProxy:\n    def test_it(self): ...\n'],
    ]);
    expect(selectScratchFiles([...contents.keys()], contents, 'fix the proxy')).toEqual([...contents.keys()]);
  });

  // #541's own case: a new project asked for tests gets `test_app.py` beside `app.py`.
  it('keeps a root test file that defines tests when what it names is at the root', () => {
    const tests = 'from app import add\n\ndef test_add():\n    assert add(1, 2) == 3\n';
    const only = (extra: [string, string][]) => new Map<string, string>([['test_app.py', tests], ...extra]);
    // app.py was already there.
    expect(selectScratchFiles(['test_app.py'], only([]), 'write tests', ['app.py'])).toEqual([]);
    // A package directory counts: `app/`.
    expect(selectScratchFiles(['test_app.py'], only([]), 'write tests', ['app', 'README.md'])).toEqual([]);
    // The run wrote app.py too.
    expect(
      selectScratchFiles(['app.py', 'test_app.py'], only([['app.py', 'def add(a, b): ...\n']]), 'build it'),
    ).toEqual([]);
    // JS naming: utils.test.ts beside utils.ts.
    const js = new Map([['utils.test.ts', "describe('add', () => {\n  it('adds', () => {});\n});\n"]]);
    expect(selectScratchFiles(['utils.test.ts'], js, 'write tests', ['utils.ts'])).toEqual([]);
    // Nothing called app at the root: the same file moves.
    expect(selectScratchFiles(['test_app.py'], only([]), 'write tests', ['README.md'])).toEqual(['test_app.py']);
  });
});

describe('definesTests (#541)', () => {
  it('finds pytest functions and classes, and JS/TS describe/it/test calls', () => {
    expect(definesTests('t.py', 'import x\n\nasync def test_async():\n    pass\n')).toBe(true);
    expect(definesTests('t.py', 'class TestThing(unittest.TestCase):\n    pass\n')).toBe(true);
    expect(definesTests('t.py', 'def helper():\n    print("test_add")\n')).toBe(false);
    expect(definesTests('t.ts', "test.each([1, 2])('n=%i', (n) => {});\n")).toBe(true);
    expect(definesTests('t.js', "console.log('it(works)');\nconst describe = 1;\n")).toBe(false);
    expect(definesTests('t.sh', 'def test_x():\n')).toBe(false);
  });
});

describe('cleanupScratchAtTermination (#387)', () => {
  let root: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf-8' });
  const spies: ReturnType<typeof vi.spyOn>[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch387-'));
    // Real git and real files: the mock's workspace.fs is a stub, so route it to node's fs.
    spies.push(
      vi.spyOn(workspace.fs, 'stat').mockImplementation(async (u) => {
        const st = await fs.promises.stat((u as { fsPath: string }).fsPath);
        return { type: st.isDirectory() ? 2 : 1, size: st.size, ctime: st.ctimeMs, mtime: st.mtimeMs };
      }),
      vi
        .spyOn(workspace.fs, 'readFile')
        .mockImplementation(async (u) => fs.promises.readFile((u as { fsPath: string }).fsPath)),
      vi
        .spyOn(workspace.fs, 'writeFile')
        .mockImplementation(async (u, c) => fs.promises.writeFile((u as { fsPath: string }).fsPath, c)),
      vi
        .spyOn(workspace.fs, 'readDirectory')
        .mockImplementation(async (u) =>
          (await fs.promises.readdir((u as { fsPath: string }).fsPath, { withFileTypes: true })).map(
            (d) => [d.name, d.isDirectory() ? 2 : 1] as [string, number],
          ),
        ),
      vi.spyOn(workspace.fs, 'createDirectory').mockImplementation(async (u) => {
        await fs.promises.mkdir((u as { fsPath: string }).fsPath, { recursive: true });
      }),
      vi
        .spyOn(workspace.fs, 'rename')
        .mockImplementation(async (a, b) =>
          fs.promises.rename((a as { fsPath: string }).fsPath, (b as { fsPath: string }).fsPath),
        ),
    );
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete process.env[k];
    git('init', '-q');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    fs.mkdirSync(path.join(root, 'pkg'));
    fs.writeFileSync(path.join(root, 'pkg/mod.py'), 'def f(): return 0\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
  });

  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeState(userText = 'fix f', editedFiles: string[] = []): LoopState {
    return {
      runId: 'run-1',
      scratch: initScratchRunState(true, userText),
      gateState: { editedFiles: new Set(editedFiles) },
      toolOutcomes: new Map(),
      logger: undefined,
    } as unknown as LoopState;
  }
  /** What noteScratchToolCalls records after a batch: a file tool's write, or a shell command. */
  const wrote = (state: LoopState, rel: string) => state.scratch!.written.add(rel);
  const ran = (state: LoopState, command: string) => state.scratch!.commands.push(command);
  const callbacks = () => ({ onText: vi.fn() }) as unknown as AgentCallbacks & { onText: ReturnType<typeof vi.fn> };

  it('moves a scratch file the run created, shell-written or not, and leaves git status clean of it', async () => {
    fs.writeFileSync(path.join(root, 'notes_before.py'), 'x = 1\n'); // untracked before the run: not ours
    const state = makeState('fix f', ['pkg/mod.py']);
    await captureScratchBaseline(state, root);

    fs.writeFileSync(path.join(root, 'pkg/mod.py'), 'def f(): return 1\n');
    fs.writeFileSync(path.join(root, 'reproduce_issue.py'), 'from pkg.mod import f\nprint(f())\n');
    ran(state, "cat <<'EOF' > reproduce_issue.py\nfrom pkg.mod import f\nprint(f())\nEOF");
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'tests/test_mod_fix.py'), 'def test_f(): ...\n');
    wrote(state, 'tests/test_mod_fix.py');
    const cb = callbacks();
    await cleanupScratchAtTermination(state, root, cb);

    expect(fs.existsSync(path.join(root, 'reproduce_issue.py'))).toBe(false);
    expect(fs.readFileSync(path.join(root, scratchDestination('run-1', 'reproduce_issue.py')), 'utf-8')).toContain(
      'print(f())',
    );
    expect(fs.existsSync(path.join(root, 'notes_before.py'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'tests/test_mod_fix.py'))).toBe(true);
    // No .sidecar/.gitignore exists here: the run folder ignores itself.
    expect(git('status', '--porcelain', '--untracked-files=all')).not.toContain('.sidecar');
    expect(cb.onText).toHaveBeenCalledWith(expect.stringContaining('reproduce_issue.py'));
  });

  it('moves a repro script under a test directory when that is all the run left (#662)', async () => {
    const state = makeState('fix f', ['pkg/mod.py']);
    await captureScratchBaseline(state, root);
    fs.writeFileSync(path.join(root, 'pkg/mod.py'), 'def f(): return 1\n');
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'tests/reproduce_issue.py'), 'from pkg.mod import f\nprint(f())\n');
    wrote(state, 'tests/reproduce_issue.py');
    await cleanupScratchAtTermination(state, root, callbacks());
    expect(fs.existsSync(path.join(root, 'tests/reproduce_issue.py'))).toBe(false);
    expect(fs.existsSync(path.join(root, scratchDestination('run-1', 'tests/reproduce_issue.py')))).toBe(true);
  });

  it('does nothing when it is off', async () => {
    const state = makeState();
    state.scratch!.enabled = false;
    await captureScratchBaseline(state, root);
    fs.writeFileSync(path.join(root, 'reproduce_issue.py'), 'print(1)\n');
    ran(state, 'python reproduce_issue.py');
    const cb = callbacks();
    await cleanupScratchAtTermination(state, root, cb);
    expect(fs.existsSync(path.join(root, 'reproduce_issue.py'))).toBe(true);
    expect(cb.onText).not.toHaveBeenCalled();
  });

  it('without git, moves only files write_file created', async () => {
    fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
    const state = makeState();
    state.ratchet = { originals: new Map([['verify_fix.py', null]]) } as LoopState['ratchet'];
    await captureScratchBaseline(state, root);
    fs.writeFileSync(path.join(root, 'verify_fix.py'), 'print(1)\n');
    wrote(state, 'verify_fix.py');
    fs.writeFileSync(path.join(root, 'reproduce_issue.py'), 'print(2)\n'); // shell-made: unknown without git
    ran(state, 'cat > reproduce_issue.py');
    await cleanupScratchAtTermination(state, root, callbacks());
    expect(fs.existsSync(path.join(root, 'verify_fix.py'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'reproduce_issue.py'))).toBe(true);
  });

  it('keeps the files #418 lists, and still moves the scratch next to them', async () => {
    const state = makeState('Set up jest and write a script that converts CSV to JSON');
    await captureScratchBaseline(state, root);
    const kept = [
      'jest.config.js',
      'conftest.py',
      'setup.py',
      'vite.config.ts',
      'eslint.config.mjs',
      'noxfile.py',
      'manage.py',
      'convert.py',
      'pkg/test_fixtures.py',
      'verifier.py',
      'reproducible.md',
      'src/verify-email.tsx',
      'src/VerifyEmail.tsx',
      'myapp/debug_toolbar.py',
      '.github/workflows/check_links.yml',
      'tests/test_issue_1234.py',
    ];
    for (const rel of kept) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'x = 1\n');
      wrote(state, rel);
    }
    fs.writeFileSync(path.join(root, 'reproduce_issue.py'), 'print(1)\n');
    ran(state, "cat <<'EOF' > reproduce_issue.py\nprint(1)\nEOF\npython reproduce_issue.py");
    fs.writeFileSync(path.join(root, 'check_fix.py'), 'print(2)\n');
    wrote(state, 'check_fix.py');
    await cleanupScratchAtTermination(state, root, callbacks());

    for (const rel of kept) expect(fs.existsSync(path.join(root, rel)), rel).toBe(true);
    expect(fs.existsSync(path.join(root, 'reproduce_issue.py'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'check_fix.py'))).toBe(false);
  });

  it('keeps a scratch-named file no call of this run wrote or named (a background agent, the user)', async () => {
    const state = makeState();
    await captureScratchBaseline(state, root);
    fs.writeFileSync(path.join(root, 'reproduce_other.py'), 'print(1)\n'); // someone else's, mid-run
    fs.writeFileSync(path.join(root, 'repro.py'), 'print(2)\n');
    ran(state, 'python repro.py');
    await cleanupScratchAtTermination(state, root, callbacks());
    expect(fs.existsSync(path.join(root, 'reproduce_other.py'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'repro.py'))).toBe(false);
  });

  it('keeps a new root test_ file when the project keeps its tests at the root', async () => {
    fs.writeFileSync(path.join(root, 'test_mod.py'), 'def test_f(): ...\n');
    git('add', '-A');
    git('commit', '-qm', 'root tests');
    const state = makeState('add a test for g');
    await captureScratchBaseline(state, root);
    fs.writeFileSync(path.join(root, 'test_g.py'), 'def test_g(): ...\n');
    wrote(state, 'test_g.py');
    await cleanupScratchAtTermination(state, root, callbacks());
    expect(fs.existsSync(path.join(root, 'test_g.py'))).toBe(true);
  });
});

describe('noteScratchToolCalls (#418)', () => {
  const tu = (id: string, name: string, input: Record<string, unknown>): ToolUseContentBlock => ({
    type: 'tool_use',
    id,
    name,
    input,
  });

  it('records what file tools changed and what commands ran, through aliases, and nothing else', () => {
    const state = {
      scratch: initScratchRunState(true, ''),
      toolOutcomes: new Map<string, ToolOutcome>([
        ['a', mutated('repro.py')],
        ['b', mutated('pkg/mod.py')],
        ['c', failed('verify_fix.py')],
        ['d', mutated('gone.py')],
      ]),
    } as unknown as LoopState;
    noteScratchToolCalls(state, [
      tu('a', 'write_file', { path: 'repro.py' }),
      tu('b', 'str_replace', { path: 'pkg/mod.py' }),
      tu('c', 'write_file', { path: 'verify_fix.py' }),
      tu('d', 'delete_file', { path: 'gone.py' }),
      tu('e', 'bash', { command: 'python repro.py' }),
      tu('f', 'run_command', { command_id: 'cmd-1' }),
      tu('g', 'grep', { pattern: 'scratch.py' }),
    ]);
    expect([...state.scratch!.written].sort()).toEqual(['pkg/mod.py', 'repro.py']);
    expect(state.scratch!.commands).toEqual(['python repro.py']);
  });

  it('records nothing when cleanup is off', () => {
    const state = {
      scratch: initScratchRunState(false, ''),
      toolOutcomes: new Map([['a', mutated('repro.py')]]),
    } as unknown as LoopState;
    noteScratchToolCalls(state, [tu('a', 'write_file', { path: 'repro.py' })]);
    expect(state.scratch!.written.size).toBe(0);
  });
});
