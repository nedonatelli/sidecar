// Scratch cleanup's file rules (#387, #418, #511, #541, #662): which files a
// run created are scratch. Pure, and free of `vscode`, so recorded runs can be
// replayed through them. The run-time half is in scratchCleanup.ts.

const SCRIPT_EXT = /\.(py|js|mjs|cjs|ts|sh)$/i;
/**
 * Names that mark scratch anywhere outside a test directory, matched against the stem:
 * a `repro`, `reproduce`, `reproduction` or `scratch` word anywhere (`simple_repro`,
 * `tmp_reproduce_issue`, `bug_reproduction`), or `test_` followed by `repro`,
 * `issue`, `fix` or `bug` (#662).
 */
const SCRATCH_ANYWHERE =
  /(^|[_.-])(repro|reproduce|reproduction|scratch)([_.-]|\d|$)|^test_(repro|issue|fix|bug)([_.-]|$)/i;
/**
 * Names that mark scratch only at the workspace root, matched against the stem: a
 * checking or digging verb, or `tmp` / `temp`, as the prefix (`verify_fix`,
 * `inspect_enum`, `trace_issue`, `tmp_test_converter`), or a `_test` / `_debug` /
 * `_check` / `_verification` suffix (`comprehensive_test`, `deep_debug`),
 * optionally numbered (#662). Below the root these are module names
 * (`auth/verify_token.py`, `sensors/temp_probe.py`).
 */
const SCRATCH_AT_ROOT =
  /^_?(verify|debug|check|compare|test|inspect|investigate|trace|understand|analy[sz]e|explore|diagnose|tmp|temp)([_.-]|\d|$)|[_-](tests?|debug|check|verify|verification)\d*$/i;
/** A name that says scratch outright, whatever the file holds or wherever it sits. Matched against the stem. */
const NAMED_SCRATCH = /(^|[_.-])(repro|reproduce|reproduction|scratch)([_.-]|\d|$)/i;
/** Test definitions, by language: a file with one is a test, not scratch (#541). Python follows pytest's `test*` / `Test*` collection. */
const PY_TESTS = /^[ \t]*(?:async[ \t]+)?def[ \t]+test\w*[ \t]*\(|^[ \t]*class[ \t]+Test\w*/m;
const JS_TESTS = /^[ \t]*(?:describe|it|test)(?:\.\w+)?[ \t]*\(/m;
/** What a test file's name says it tests: `app` for `test_app.py`, `app.test.ts`, `app_spec.js`. Matched against the stem. */
const TESTED_NAME = /^tests?[_-](.+)$|^(.+?)[._-](?:tests?|spec)$/i;
/** A directory segment that holds tests. */
const TEST_DIR = /^(tests?|__tests__|testing|specs?|e2e)$|^tests?[_-]|[_-]tests?$/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether this run's own tools made `rel`: a file tool wrote it, or a command names it. Pure. */
export function madeByRun(rel: string, written: ReadonlySet<string>, commands: readonly string[]): boolean {
  for (const w of written) {
    if (w === rel || w.endsWith(`/${rel}`)) return true;
  }
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  const named = new RegExp(`(^|[^\\w.-])${escapeRe(base)}($|[^\\w.-])`);
  return commands.some((c) => named.test(c));
}

/** Whether a created file's name and place mark it as scratch. `rel` is workspace-relative, forward slashes. */
export function isScratchCandidate(rel: string): boolean {
  if (rel.startsWith('.sidecar/')) return false;
  const parts = rel.split('/');
  const base = parts.pop() ?? '';
  if (!SCRIPT_EXT.test(base)) return false;
  if (parts.some((d) => TEST_DIR.test(d))) return false;
  const stem = base.replace(SCRIPT_EXT, '');
  if (SCRATCH_ANYWHERE.test(stem)) return true;
  return parts.length === 0 && SCRATCH_AT_ROOT.test(stem);
}

/**
 * Whether a created file under a test directory is named as scratch outright
 * (`tests/reproduce_issue.py`, `tests/delete/repro.py`). Such a file moves only
 * when it defines no tests: a `test_repro_issue.py` with test functions may be
 * the regression test the change needs (#662). Path only; `selectScratchFiles`
 * checks the contents.
 */
export function isTestDirScratchName(rel: string): boolean {
  if (rel.startsWith('.sidecar/')) return false;
  const parts = rel.split('/');
  const base = parts.pop() ?? '';
  if (!SCRIPT_EXT.test(base) || !parts.some((d) => TEST_DIR.test(d))) return false;
  return NAMED_SCRATCH.test(base.replace(SCRIPT_EXT, ''));
}

/**
 * What counts as a reference to a candidate in a file that stays (#662): its
 * file name (`python repro.py`), an import of it as a module (`import repro`,
 * `from pkg.repro import x`, `from .repro import x`, `python -m repro`,
 * `.. automodule:: repro`), or a quoted path or module name that ends in it
 * (`'./repro'`, `"repro_settings"`). A bare word is not one: a file defining
 * `def test_union_issue():` does not refer to `test_union_issue.py`.
 */
function referencePattern(stem: string, base: string): RegExp {
  const s = escapeRe(stem);
  return new RegExp(
    [
      `(^|[^\\w.-])${escapeRe(base)}($|[^\\w.-])`,
      `\\b(from|import)[ \\t]+([\\w.]+[ \\t]*,[ \\t]*)*\\.*([\\w]+\\.)*${s}\\b`,
      `-m[ \\t]+([\\w]+\\.)*${s}\\b`,
      `::[ \\t]*([\\w]+\\.)*${s}\\b`,
      `['"\`]([^'"\`\\s]*[/.])?${s}(\\.\\w+)?['"\`]`,
    ].join('|'),
  );
}

/** The root-only prefix a file name starts with, lower-cased, or null. */
function rootPrefix(base: string): string | null {
  const m = SCRATCH_AT_ROOT.exec(base.replace(SCRIPT_EXT, ''));
  return m ? (m[1] ?? m[3] ?? '').toLowerCase() : null;
}

/** Whether a file's text defines tests in its language. Shell scripts never do. Pure. */
export function definesTests(base: string, text: string): boolean {
  if (/\.py$/i.test(base)) return PY_TESTS.test(text);
  if (/\.(js|mjs|cjs|ts)$/i.test(base)) return JS_TESTS.test(text);
  return false;
}

/**
 * Of the files the run created, the ones to move. Pure.
 *
 * @param created   workspace-relative paths of files the run created and that still exist
 * @param contents  the text of every other file in the change (created or edited), for the reference check
 * @param userText  the user's request
 * @param rootFiles names of the files at the workspace root that the run did not create, and of its directories
 */
export function selectScratchFiles(
  created: readonly string[],
  contents: ReadonlyMap<string, string>,
  userText: string,
  rootFiles: readonly string[] = [],
): string[] {
  const rootHas = new Set(rootFiles.filter((b) => SCRIPT_EXT.test(b)).map(rootPrefix));
  // Everything at the root a test file could be beside: what was there, what the run created, the top of each changed path.
  const rootNames = new Set(
    [...rootFiles, ...created, ...contents.keys()].map((p) =>
      p
        .split('/')[0]
        .replace(/\.[^.]+$/, '')
        .toLowerCase(),
    ),
  );
  // The candidates that pass the name rules, with the pattern that finds a reference to each.
  const toMove = new Map<string, RegExp>();
  for (const rel of created) {
    const inTestDir = !isScratchCandidate(rel);
    if (inTestDir && !isTestDirScratchName(rel)) continue;
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    if (userText.includes(base)) continue;
    const stem = base.replace(/\.[^.]+$/, '');
    const text = contents.get(rel);
    // Under a test directory, only a readable file that defines no tests (#662).
    if (inTestDir && (text === undefined || definesTests(base, text))) continue;
    // A root-only prefix the project already uses at its root (`test_app.py` next to `app.py`).
    if (!rel.includes('/') && !SCRATCH_ANYWHERE.test(stem) && rootHas.has(rootPrefix(base))) continue;
    // A file that defines tests is a test, below the root or beside what it names at the root,
    // unless its name says scratch outright (#541).
    if (text !== undefined && definesTests(base, text) && !NAMED_SCRATCH.test(stem)) {
      const tested = TESTED_NAME.exec(stem);
      const named = tested ? (tested[1] ?? tested[2]).toLowerCase() : null;
      if (rel.includes('/') || (named !== null && rootNames.has(named))) continue;
    }
    toMove.set(rel, referencePattern(stem, base));
  }
  // A reference keeps a candidate only when it comes from a file that stays
  // (#511): `repro.py` importing `repro_settings.py` used to keep the helper
  // while `repro.py` itself was moved. Dropping one candidate can make it keep
  // others, so repeat until nothing changes. A file that stays includes a
  // candidate kept by the rules above, and every file the run edited.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [rel, ref] of toMove) {
      for (const [other, text] of contents) {
        if (other !== rel && !toMove.has(other) && ref.test(text)) {
          toMove.delete(rel);
          changed = true;
          break;
        }
      }
    }
  }
  return created.filter((rel) => toMove.has(rel));
}
