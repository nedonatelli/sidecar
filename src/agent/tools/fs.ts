import { workspace, Uri } from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import { existsSync } from 'fs';
import type { ToolDefinition } from '../../ollama/types.js';
import {
  validateFilePath,
  workspaceNamePrefix,
  workspaceNamePrefixRefusal,
  resolveRoot,
  isSensitiveFile,
  isProtectedWritePath,
  resolveRootUri,
  realPathRefusal,
  type ToolExecutorContext,
  type ToolExecutor,
  type RegisteredTool,
  type RecordedEdit,
} from './shared.js';
import { compactSourceFile, outlineSourceFile } from './compression.js';
import { getDefaultAuditBuffer } from '../audit/auditBuffer.js';
import { isAuditModeActive } from './auditHelper.js';
import { getAuditDecorationProvider } from '../../testing/auditDecorations.js';
import { computeLineDiff } from './diffUtils.js';
import { DIFF_STREAM_PREFIX } from './diffStream.js';
import { editWouldBreakSyntax, canParseSyntax, ensureParser, tryLiteralEscapeRecovery } from './syntaxCheck.js';
import { findSkippedLinesMatch, skippedLinesError } from './skippedLines.js';
import { droppedUsedImports, droppedImportError } from './droppedImports.js';
import { changedFiles, mutated, noop, type ToolOutcome } from './toolOutcome.js';
import {
  findEditMatch,
  findEditMatches,
  matchToleranceNote,
  applyEol,
  detectEol,
  type MatchTier,
} from './editMatch.js';
import { delimiterBalance, balanceEquals } from '../delimiters.js';
import {
  decodeFile,
  encodeFile,
  unencodableChars,
  unencodableMessage,
  UTF8,
  type FileEncoding,
} from './fileEncoding.js';

/**
 * Read buffered content for a workspace-relative path if Audit Mode
 * has it. Returns undefined to mean "fall through to real disk" — the
 * deleted case (buffer marked-for-delete) is surfaced explicitly so
 * the caller can emit a "file not found" response for the agent.
 */
async function readDiskViaWorkspace(
  context: ToolExecutorContext | undefined,
  relPath: string,
): Promise<string | undefined> {
  return (await readDiskWithEncoding(context, relPath))?.text;
}

/**
 * The file's text as the agent's writes left it: Audit Mode's buffered copy
 * when there is one, otherwise the disk. Undefined when it can't be read, or
 * the buffer marks it deleted.
 */
export async function readCurrentText(
  context: ToolExecutorContext | undefined,
  relPath: string,
): Promise<string | undefined> {
  if (isAuditModeActive(context)) {
    const buf = getDefaultAuditBuffer().read(relPath);
    if (buf.deleted) return undefined;
    if (buf.content !== undefined) return buf.content;
  }
  return readDiskViaWorkspace(context, relPath);
}

/** The file's text and the encoding it was read in (see fileEncoding.ts), or undefined when it cannot be read. */
async function readDiskWithEncoding(
  context: ToolExecutorContext | undefined,
  relPath: string,
): Promise<{ text: string; encoding: FileEncoding } | undefined> {
  try {
    const fileUri = Uri.joinPath(resolveRootUri(context), relPath);
    return decodeFile(await workspace.fs.readFile(fileUri));
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Streaming diff helpers
// ---------------------------------------------------------------------------

const DIFF_PREFIX = DIFF_STREAM_PREFIX;

// ---------------------------------------------------------------------------
// edit_file search-not-found recovery helper
// ---------------------------------------------------------------------------

/**
 * When a search string isn't found verbatim, find the file region that most
 * closely matches it and return it so the model can correct its search string
 * without a separate read_file round-trip.
 *
 * Strategy: split the search into lines, slide a same-height window over the
 * file, score each window by the number of lines that appear (in any order)
 * as substrings of that window. Return the top-scoring window plus a few
 * lines of context on each side, capped to 20 lines total.
 */
function grepLines(fileText: string, keywords: string[]): { lineNo: number; line: string }[] {
  const results: { lineNo: number; line: string }[] = [];
  const lines = fileText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    if (keywords.some((kw) => lower.includes(kw))) {
      results.push({ lineNo: i + 1, line: lines[i] });
    }
  }
  return results;
}

/**
 * Build grep hints from a search/replace string: extract distinctive
 * keywords (≥5 chars) and find which lines in the file contain them.
 * Returns a formatted hint telling the model exactly which lines to read,
 * so it can get the precise text and construct a correct search string.
 */
function buildGrepHint(fileText: string, searchOrReplace: string): string | null {
  const keywords = searchOrReplace
    .split(/\W+/)
    .filter((w) => w.length >= 5)
    .map((w) => w.toLowerCase())
    .slice(0, 4); // top 4 most distinctive words
  if (keywords.length === 0) return null;

  const hits = grepLines(fileText, keywords.slice(0, 2)); // grep with top 2
  if (hits.length === 0) return null;

  const top = hits.slice(0, 3); // show at most 3 matching lines
  const lineList = top.map((h) => `  line ${h.lineNo}: ${h.line.trim().slice(0, 80)}`).join('\n');
  const readCall = `read_file(path="${'<file>'}", start_line=${Math.max(1, top[0].lineNo - 2)}, end_line=${top[0].lineNo + 2})`;
  return `Grep for [${keywords.slice(0, 2).join(', ')}] found these lines:\n${lineList}\n→ Call \`${readCall}\` to get the exact text, then use it verbatim as your search string.`;
}
/**
 * The score of every `windowSize`-line window of `fileLines`, by start line: the
 * summed `weights` of the words it holds. No word spans a line, so a word is in
 * a window when it is in one of its lines; each line is scanned once and the
 * counts slide. Joining and rescanning every window took 48 s for a 730-line
 * replace on a 3,824-line file, blocking the extension host (#163 ML-33).
 * `wordsIn` returns the indices of the words a lowercased line holds.
 */
function windowScores(
  fileLines: string[],
  windowSize: number,
  weights: number[],
  wordsIn: (lowerLine: string) => number[],
): number[] {
  const perLine = fileLines.map((l) => wordsIn(l.toLowerCase()));
  const counts = new Array<number>(weights.length).fill(0);
  let score = 0;
  const scores: number[] = [];
  for (let i = 0; i < fileLines.length; i++) {
    for (const w of perLine[i]) if (counts[w]++ === 0) score += weights[w];
    if (i >= windowSize) for (const w of perLine[i - windowSize]) if (--counts[w] === 0) score -= weights[w];
    if (i >= windowSize - 1) scores.push(score);
  }
  return scores;
}

/**
 * The search-height window holding the most of the search's words (≥4 chars,
 * as substrings, each occurrence in the search counted), earliest on a tie.
 * Null below 30% of them, to avoid showing noise.
 */
function nearestWindow(
  fileText: string,
  search: string,
): { fileLines: string[]; bestIdx: number; windowSize: number } | null {
  const searchLines = search
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (searchLines.length === 0) return null;

  const searchWords = search
    .split(/\W+/)
    .filter((w) => w.length >= 4)
    .map((w) => w.toLowerCase());
  if (searchWords.length === 0) return null;

  const multiplicity = new Map<string, number>();
  for (const w of searchWords) multiplicity.set(w, (multiplicity.get(w) ?? 0) + 1);
  const words = [...multiplicity.keys()];

  const fileLines = fileText.split('\n');
  const windowSize = Math.max(searchLines.length, 1);
  const scores = windowScores(
    fileLines,
    windowSize,
    words.map((w) => multiplicity.get(w)!),
    (lower) => words.flatMap((w, i) => (lower.includes(w) ? [i] : [])),
  );
  let bestScore = 0;
  let bestIdx = -1;
  scores.forEach((score, i) => {
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  });

  if (bestIdx < 0 || bestScore < Math.ceil(searchWords.length * 0.3)) return null;
  return { fileLines, bestIdx, windowSize };
}

function findNearestMatch(fileText: string, search: string): string | null {
  const nearest = nearestWindow(fileText, search);
  if (!nearest) return null;
  const { fileLines, bestIdx, windowSize } = nearest;

  const contextLines = 3;
  const start = Math.max(0, bestIdx - contextLines);
  const end = Math.min(fileLines.length, bestIdx + windowSize + contextLines);
  return fileLines.slice(start, end).join('\n');
}

/**
 * Find the region in the file that the model INTENDS to replace, using
 * the desired new content (replace) to locate the target. Differs from
 * findNearestMatch in two ways:
 *
 *   1. It uses `replace` (what the model wants to write) rather than
 *      `search` (which is wrong). The model's desired output has keyword
 *      overlap with the existing target region even when the search
 *      string doesn't match — e.g. both old and new contain "eslint" and
 *      "tsc" around the lint-detection if-block.
 *
 *   2. It returns ONLY the core window (no surrounding context lines) so
 *      the result can be passed directly to text.replace() without
 *      accidentally removing the context lines around the target.
 *
 * Returns null when confidence is below `minConfidenceRatio` (default 40%)
 * so low-signal guesses are rejected rather than silently corrupting
 * unrelated regions. A caller retrying after repeated identical failures
 * (see recordEditFailure) may pass a lower ratio — the file/replace content
 * is unchanged between attempts, so re-running at the SAME ratio would
 * reject again for the same reason; loosening it is the only way a retry
 * can find something the stricter first pass didn't.
 */
/**
 * Detect an edit whose intent is ALREADY SATISFIED by the file.
 *
 * A search-not-found failure has two very different causes, and telling the
 * model "search string not found" for both is what produced a live loop
 * (v0.119 dogfood): llama3.2 renamed `greet`→`welcome` correctly on iteration
 * 1, verified it, then kept re-sending the rename. Each retry failed with
 * "search string not found" — technically true, uselessly so — and it edited
 * until cycle detection bailed. The file was right the whole time.
 *
 * Two signals, both deterministic:
 *
 * 1. Exact outcome: the replacement text is present verbatim exactly once, the
 *    searched-for text is gone, and that occurrence is where this edit would
 *    have landed: this run's own edit wrote it, or no other place in the file
 *    resembles the search as much. Being somewhere in the file is not enough
 *    (#572): with `parse(x, strict=True)` already in `b()`, a mistyped search
 *    for `a()`'s `parse(x)` was told it was done, and `a()` was never fixed.
 *    This is the only signal that can see an edit whose delta is pure
 *    punctuation or an operator (`a < b` → `a >= b`): the token heuristic
 *    below compares identifier sets, which such an edit leaves identical, so
 *    without this check a landed operator fix reads as "search string not
 *    found" forever (v0.122 gemma4: fixed `max` correctly on iteration 2, then
 *    burned 14 iterations re-sending the edit).
 *
 * 2. Token delta: the tokens the edit meant to REMOVE are absent from the
 *    file, and the tokens it meant to ADD are present. Nothing is left to do.
 *    Deliberately conservative — it fires only when the search introduces at
 *    least one distinctive token that is now gone AND every distinctive token
 *    the replacement adds is already there, so a half-finished rename (old
 *    name still present somewhere) still reads as a normal failure.
 */
function isEditAlreadyApplied(
  fileText: string,
  search: string,
  replace: string,
  ownEdits?: Array<{ search: string; replace: string }>,
): boolean {
  const norm = (s: string) => s.replace(/\r\n/g, '\n');
  const text = norm(fileText);
  const replaced = norm(replace);
  if (replaced.trim().length >= 5 && !text.includes(norm(search))) {
    const at = text.indexOf(replaced);
    if (at !== -1 && text.indexOf(replaced, at + 1) === -1) {
      if (ownEdits?.some((e) => norm(e.replace).includes(replaced))) return true;
      if (isBestPlaceFor(text, norm(search), at, replaced)) return true;
    }
  }

  const tokens = (s: string) => new Set((s.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []).map((t) => t));
  const searchTokens = tokens(search);
  const replaceTokens = tokens(replace);

  const removed = [...searchTokens].filter((t) => !replaceTokens.has(t));
  const added = [...replaceTokens].filter((t) => !searchTokens.has(t));
  if (removed.length === 0 || added.length === 0) return false;

  const gone = removed.every((t) => !new RegExp(`\\b${t}\\b`).test(fileText));
  const present = added.every((t) => new RegExp(`\\b${t}\\b`).test(fileText));
  if (!gone || !present) return false;
  // ...and the replacement itself is in the file, whitespace aside (#160
  // ML-06). Token sets alone answered "applied earlier" for a search with one
  // misremembered identifier (`sub_total` for `subtotal`: "gone") whose
  // replace added a name used elsewhere in the file (`round(`: "present"), on
  // a file the run had never touched -- nothing written, and the model told
  // not to retry. 27 of 711 recorded multi-line answers had a replacement
  // that was nowhere in the file.
  return findEditMatch(fileText, replace, replace) !== null;
}

/** The answer to an edit that matched and leaves the file as it is. */
function identicalResult(filePath: string): string {
  return (
    `No change needed: ${filePath} already has this text — your replacement is identical to what is ` +
    `there now, so nothing was written.\n\nIf you meant to change something, read the file and make ` +
    `'replace' differ from the current text; otherwise this part is already done.`
  );
}

/**
 * Whether the lines holding `replaced` (at offset `at`) resemble `search` more
 * than any other place in the file does, by shared words. A tie is a no: the
 * edit may have been meant for the other place.
 */
function isBestPlaceFor(text: string, search: string, at: number, replaced: string): boolean {
  const wordsIn = (s: string): string[] => s.match(/\w+/g) ?? [];
  const wanted = new Set(wordsIn(search));
  if (wanted.size === 0) return false;
  const shared = (s: string): number => new Set(wordsIn(s).filter((w) => wanted.has(w))).size;
  const lines = text.split('\n');
  const first = text.slice(0, at).split('\n').length - 1;
  const last = first + replaced.replace(/\n$/, '').split('\n').length - 1;
  const best = shared(lines.slice(first, last + 1).join('\n'));
  const size = search.replace(/\n$/, '').split('\n').length;
  for (let i = 0; i + size <= lines.length; i++) {
    if (i <= last && i + size > first) continue; // overlaps the place itself
    if (shared(lines.slice(i, i + size).join('\n')) >= best) return false;
  }
  return best > 0;
}

/**
 * An inferred (fuzzy) replacement is structurally safe only when it preserves
 * the file's delimiter balance — i.e. `replace` opens and closes exactly as
 * many brackets as the region it replaces.
 *
 * Why this exists (v0.119 dogfood, live file corruption): `findIntentTarget`
 * sizes its window by the REPLACE string's line count. A model asked to rename
 * `greet` sent a one-line replace, so the window was the single line
 * `export function greet(name: string): string {` — a block HEADER (curly +1).
 * Replacing it with a self-contained one-liner (curly 0) orphaned the old body
 * (`return …` / `}`), dropped `export`, and left a syntax error. The tool
 * reported SUCCESS, so the model "fixed" it four more times, each pass
 * mangling further; the run only ended when cycle detection bailed at
 * iteration 22 with the file broken on disk.
 *
 * Balance mismatch means the replacement cannot be a drop-in for the region,
 * regardless of how well the fuzzy scorer liked it — so refuse to guess.
 */
function isStructurallySafeReplacement(filePath: string, target: string, replace: string): boolean {
  // The delimiter-balance heuristic is a FALLBACK, not the gate.
  //
  // It predates the tree-sitter syntax guard (both landed in the same v0.119
  // session) and is strictly weaker: an edit that breaks structure makes the
  // file stop parsing, which the syntax check catches with a real grammar. The
  // heuristic, by contrast, is measurably unreliable — run over real source, it
  // reports a NON-ZERO balance for complete, valid files:
  //     TypeScript  72/900   (regex literals: /\{|\}/ — braces inside a regex)
  //     Rust        58/344   (lifetimes: &'a str — the ' reads as a string open)
  //     Python      14/400   (# comments and ''' strings are not modelled)
  // Every one of those is a FALSE REFUSAL of a legitimate edit.
  //
  // So it now runs only where the syntax guard cannot: a language with no
  // grammar. There, a rough structural signal beats none. Where a grammar
  // exists — which is every language people actually edit here — the parse
  // decides, and this never fires.
  if (canParseSyntax(filePath)) return true;
  return balanceEquals(delimiterBalance(target), delimiterBalance(replace));
}

/**
 * Below the apply bar, the fuzzy matcher SUGGESTS rather than writes.
 *
 * A wrong region that happens to parse is silent corruption of untouched code:
 * the syntax guard cannot see it, because the result IS valid — it is just valid
 * in the wrong place. So a merely-plausible guess is never written. It is handed
 * to the model as the exact text to copy into `search`, which routes the edit
 * back through the exact-match path where every guard applies. That keeps the
 * recovery value (the model gets the precise text it needs) at zero risk to the
 * file: a bad suggestion costs one retry.
 *
 * See APPLY_MARGIN for the bar above which a guess is trustworthy enough to
 * write without asking.
 */
function suggestRegionError(filePath: string, candidate: string, why: string): string {
  return (
    `Error: edit_file did not apply this edit to ${filePath} — ${why}. The file was NOT modified.\n\n` +
    `The closest matching region in the file is:\n\`\`\`\n${candidate}\n\`\`\`\n\n` +
    `If that is the code you meant to change, call edit_file again with 'search' set to EXACTLY that text ` +
    `(copy it byte-for-byte) and your new version in 'replace'. If it is not, call read_file to find the ` +
    `right text first.

` +
    // Copying the quoted block into BOTH fields is the single most common way
    // this suggestion is misread: 29 of the 130 identical-edit failures across
    // three 50-task SWE-bench runs had a search string that came from a
    // suggestion like this one. Naming the mistake costs one line.
    `Do NOT paste the block above into 'replace' as well — 'replace' must be the text you want AFTERWARDS. ` +
    `If the two are the same the edit changes nothing and will be rejected.`
  );
}

/**
 * Margin required to APPLY an inferred edit without asking: the winning window
 * must beat the runner-up by this many distinctive words. Measured over 1,700
 * real edits from eleven repositories:
 *
 *     margin 1 → 6.7% of committed guesses rewrite the WRONG region
 *     margin 2 → 1.3%
 *     margin 3 → 0.0%   (177 commitments, zero wrong)
 *
 * So a guess is written to disk only when it is unambiguous by that measure.
 */
const APPLY_MARGIN = 3;

/** Margin required merely to SUGGEST a region to the model. A suggestion writes nothing, so it can be looser. */
const SUGGEST_MARGIN = 1;

/**
 * Locate the region a model most likely meant to rewrite, from its `replace`
 * text alone. Returns null when it cannot tell — declining is always safe;
 * naming the wrong region is not.
 *
 * Ground-truthed against 1,700 real edits mined from the git history of eleven
 * repositories (SideCar, flask, requests, fastapi, pip, black, pytest, httpx,
 * attrs, ripgrep, fd), which fixed three genuine bugs in the original:
 *
 *   1. TIES WENT TO THE FIRST WINDOW. `score > best` is strictly greater, so
 *      among equally-scoring windows it silently took the earliest one in the
 *      file. In code, where patterns repeat, that is a coin flip dressed as a
 *      decision — and it is why even a 100%-of-words match was wrong a quarter
 *      of the time. Ambiguity now DECLINES.
 *   2. SUBSTRING, NOT WORD, MATCHING. `window.includes('name')` also matched
 *      `filename`; `get` matched `target`. Scores were inflated by coincidence.
 *   3. NO MARGIN. A best score barely ahead of the runner-up was treated as
 *      certainty. A win must now be clear.
 *
 * Exported for the oracle (findIntentTarget.oracle.test.ts); not part of the
 * tool surface.
 */
export function findIntentTarget(
  fileText: string,
  replace: string,
  minConfidenceRatio = 0.4,
  minMargin = 1,
): string | null {
  const words = [
    ...new Set(
      replace
        .split(/\W+/)
        .filter((w) => w.length >= 4)
        .map((w) => w.toLowerCase()),
    ),
  ];
  if (words.length === 0) return null;

  const fileLines = fileText.split('\n');
  const windowSize = Math.max(replace.split('\n').filter((l) => l.trim()).length, 1);

  // Word-boundary scoring: `name` must not match `filename`. A word holds only
  // word characters, so it is bounded exactly when it is a whole token of the
  // line split on non-word characters.
  const index = new Map(words.map((w, i) => [w, i]));
  const scores = windowScores(
    fileLines,
    windowSize,
    words.map(() => 1),
    (lower) => [
      ...new Set(
        lower
          .split(/\W+/)
          .map((t) => index.get(t))
          .filter((i) => i !== undefined),
      ),
    ],
  );

  let best = 0;
  let bestIdx = -1;
  let runnerUp = 0;
  let bestTied = false;

  for (let i = 0; i < scores.length; i++) {
    const score = scores[i];

    if (score > best) {
      runnerUp = best;
      best = score;
      bestIdx = i;
      bestTied = false;
    } else if (score === best && best > 0 && i !== bestIdx) {
      // A second window scores exactly as well. We cannot tell them apart, and
      // guessing here is what rewrote the wrong code.
      bestTied = true;
    } else if (score > runnerUp) {
      runnerUp = score;
    }
  }

  if (bestIdx < 0) return null;
  if (bestTied) return null; // ambiguous → decline
  if (best < Math.ceil(words.length * minConfidenceRatio)) return null;

  // The win must be CLEAR: at least one distinctive word more than the next-best
  // candidate. Without this, "5 words matched here, 5 there" reads as certainty.
  if (best - runnerUp < minMargin) return null;

  // Return `windowSize` NON-BLANK lines from the winning start, the unit
  // `windowSize` is counted in. The scoring window above is that many PHYSICAL
  // lines, so a region with blank lines in it came back short: only part of
  // the block was replaced and its tail ended up in the file twice. Scoring is
  // left as it is, so which region wins (and whether one does) is unchanged.
  let end = bestIdx;
  for (let seen = 0; end < fileLines.length && seen < windowSize; end++) {
    if (fileLines[end].trim()) seen++;
  }
  // In a CRLF file the last line keeps its '\r'. The replacement goes in
  // without it, which left a bare LF where the region ended (#163 ML-34).
  return fileLines.slice(bestIdx, end).join('\n').replace(/\r$/, '');
}

/**
 * Why splicing `replace` over an inferred `region` would write wrong bytes, or
 * null when it would not (#163 ML-20). The region is chosen from `replace`
 * alone, as many lines tall as replace, and replace goes in as written. Manual
 * review of recorded inferred writes found wrong bytes in 8 of 20, in three
 * shapes, each checked here:
 *
 * - The region stops short: a string or block continues on the next line, and
 *   its tail is left in place, so the file has it twice (django-15902,
 *   formsets.py). Seen as a distinctive word of `replace` that the region lacks
 *   and that occurs in the file ONLY on the line just before or after it.
 *   Common words (`return`, `self`) occur elsewhere and do not count.
 * - Replace starts at a different indentation from the region, so its lines
 *   land at the model's indentation, not the file's.
 * - Replace is one line holding literal `\n` escapes the region does not: the
 *   model escaped its newlines, and they would be written as backslashes.
 *
 * The caller then falls through to the suggest tier, which quotes the region
 * to the model and writes nothing.
 */
function inferredWriteProblem(fileText: string, region: string, replace: string): string | null {
  const firstLine = (s: string) => s.split('\n').find((l) => l.trim()) ?? '';
  const indent = (l: string) => /^[ \t]*/.exec(l)![0];
  if (indent(firstLine(replace)) !== indent(firstLine(region))) return 'indentation';

  if (!replace.includes('\n') && /\\n/.test(replace) && !/\\n/.test(region)) return 'escaped newlines';

  const lines = fileText.split('\n');
  const start = fileText.slice(0, fileText.indexOf(region)).split('\n').length - 1;
  const end = start + region.split('\n').length; // first line after the region
  const neighbour = (from: number, step: number): string => {
    for (let i = from; i >= 0 && i < lines.length; i += step) if (lines[i].trim()) return lines[i];
    return '';
  };
  const adjacent = [neighbour(start - 1, -1), neighbour(end, 1)].map((l) => l.toLowerCase());
  const regionLower = region.toLowerCase();
  const fileLower = fileText.toLowerCase();
  for (const w of new Set(replace.toLowerCase().split(/\W+/))) {
    if (w.length < 4) continue;
    const re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    if (new RegExp(re.source).test(regionLower)) continue; // not `re`: a global regex keeps lastIndex
    for (const line of adjacent) {
      const here = line.match(re)?.length ?? 0;
      if (here > 0 && here === (fileLower.match(re)?.length ?? 0)) return 'region cut short';
    }
  }
  return null;
}

/**
 * Like findNearestMatch but returns a wider window (up to maxLines).
 * Used for the "file not read this turn" injection where we want to
 * show enough context that the model can see the full code block
 * (comment + if statement + body) rather than just the comment line.
 */
function findNearestMatchWide(fileText: string, search: string, maxLines = 25): string | null {
  const nearest = nearestWindow(fileText, search);
  if (!nearest) return null;
  const { fileLines, bestIdx, windowSize } = nearest;

  // Wide context: enough to show the full surrounding code block
  const half = Math.floor((maxLines - windowSize) / 2);
  const start = Math.max(0, bestIdx - half);
  const end = Math.min(fileLines.length, bestIdx + windowSize + half);
  return fileLines.slice(start, end).join('\n');
}

/**
 * Detect a verbatim-repeated failing `edit_file` call for the same path — the
 * signature of a weak model that got a hint (nearest-match / search-not-found)
 * and resubmitted the identical broken call instead of adapting. Both
 * "search === replace" and "search not found" are unrecoverable-without-more-
 * info failures (the tool can only show a hint, not safely guess the intended
 * change), so a verbatim repeat means the hint didn't land — escalating to a
 * blunter instruction is the only lever left before cycle detection bails the
 * whole run. Records the new signature as a side effect so the NEXT call can
 * be checked against this one; returns false (never escalates) when the
 * tracker is absent (unit tests / non-loop calls).
 */
function recordEditFailure(
  context: ToolExecutorContext | undefined,
  filePath: string,
  search: string,
  replace: string,
): number {
  const signature = `${search.length}:${replace.length}:${search} ${replace}`;
  const map = context?.editFailureSignatures;
  if (!map) return 1;
  const prev = map.get(filePath);
  let count = 1;
  if (prev) {
    const sepIdx = prev.indexOf('|');
    const prevCount = Number(prev.slice(0, sepIdx));
    const prevSignature = prev.slice(sepIdx + 1);
    if (prevSignature === signature && Number.isFinite(prevCount)) count = prevCount + 1;
  }
  map.set(filePath, `${count}|${signature}`);
  return count;
}

/** Clear a path's failure-repeat tracking after a successful edit, so a LATER
 *  distinct failure isn't mistaken for a repeat of an already-fixed one. */
function clearEditFailure(context: ToolExecutorContext | undefined, filePath: string): void {
  context?.editFailureSignatures?.delete(filePath);
  context?.editFailureSignatures?.delete(noChangeKey(filePath));
}

const noChangeKey = (filePath: string): string => `${filePath}\0no-change`;

/**
 * A "No change needed" answer for `filePath`, with the count of times in a row
 * this exact edit got it (#160 ML-73). It is a success, so the executor's
 * bounce counter and the edit-failure tracking both reset on it, and an
 * identical resend of an applied edit got the identical answer with no
 * escalation: 121 of 787 recorded chains got it twice or more, 21 four to
 * eleven times. The count lives under its own key and only a real write clears
 * it, so the second identical resend says so.
 */
function noChangeAnswer(
  context: ToolExecutorContext | undefined,
  filePath: string,
  search: string,
  replace: string,
  message: string,
): string {
  const map = context?.editFailureSignatures;
  const signature = `${search.length}:${replace.length}:${search} ${replace}`;
  let count = 1;
  const prev = map?.get(noChangeKey(filePath));
  if (prev) {
    const sep = prev.indexOf('|');
    if (prev.slice(sep + 1) === signature) count = Number(prev.slice(0, sep)) + 1;
  }
  map?.set(noChangeKey(filePath), `${count}|${signature}`);
  if (count < 2) return message;
  return (
    `${message}\n\nYou have now sent this same edit ${count} times, and ${filePath} already had it every time. ` +
    `Sending it again cannot change anything: finish, or move on to what is still undone.`
  );
}

// ---------------------------------------------------------------------------
// Filesystem tools: read_file / write_file / edit_file / list_directory.
// All four route through VS Code's workspace.fs (rather than node:fs) so
// that virtual filesystems, remote workspaces, and the workspace trust
// layer behave correctly.

export const readFileDef: ToolDefinition = {
  name: 'read_file',
  description:
    'Read the contents of a file at the given relative path. ' +
    'Use when you already know the filename and need to see its current contents before editing or analyzing it. ' +
    'Not for searching file contents — use `grep` for text matches, `search_files` for glob filename matches, or `list_directory` to explore a folder first. ' +
    'Binary files (images, PDFs, compiled artifacts) return unreadable output; prefer `list_directory` to confirm the file type first. ' +
    'Modes: `full` (default) returns the raw file. `compact` strips block comments, full-line // and # comments, trailing whitespace, and runs of blank lines — use it when reading a large file just to understand what it does, before editing. `outline` returns only top-level signatures (imports, classes, functions, types) — use it for a high-level map of a large file you do NOT plan to edit. ' +
    'If you plan to call `edit_file` after reading, use `full` mode — the `search` argument has to match the file verbatim, and compact/outline strip text that might be inside your search string. ' +
    'To read only part of a large file, pass `start_line` and/or `end_line` (1-based, inclusive) — the returned text is the raw lines with NO line-number prefixes, so you can copy it straight into an `edit_file` `search`. A line range takes precedence over `mode`. ' +
    'Example: `read_file(path="src/utils.ts")` for full contents, `read_file(path="src/large.ts", mode="compact")` for a leaner read, `read_file(path="src/big.ts", start_line=40, end_line=55)` for just those lines.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path from the project root' },
      mode: {
        type: 'string',
        enum: ['full', 'compact', 'outline'],
        description:
          'Output mode. `full` (default) returns raw file contents. `compact` strips comments and blank-line runs. `outline` returns signatures only. Ignored when a line range is given.',
      },
      start_line: {
        type: 'integer',
        description:
          'First line to return (1-based, inclusive). Omit to start at line 1. Use with end_line to read a range from a large file.',
      },
      end_line: {
        type: 'integer',
        description: 'Last line to return (1-based, inclusive). Omit to read to end of file.',
      },
    },
    required: ['path'],
  },
  nondeterministicOutput: true,
};

export const writeFileDef: ToolDefinition = {
  name: 'write_file',
  description:
    'Create a new file, or overwrite an existing file completely, with the given content. ' +
    'Use when creating a brand-new file or when replacing >50% of an existing file. ' +
    'Not for surgical changes to an existing file — use `edit_file` for small targeted edits, which is safer because it leaves the rest of the file untouched and reviewable. ' +
    '**Overwrites existing content silently** — call `read_file` first if there is any chance the file already exists and you need to preserve parts of it. ' +
    'Example: `write_file(path="src/hello.ts", content="export const hello = () => \'hi\';")`.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path from the project root' },
      content: { type: 'string', description: 'Full file content to write' },
    },
    required: ['path', 'content'],
  },
};

export const editFileDef: ToolDefinition = {
  name: 'edit_file',
  description:
    'Edit an existing file by replacing an exact search string with a replacement. ' +
    'Use for surgical changes — renaming a function, updating a single line, adding an import. ' +
    'Not for creating a file or doing a full rewrite — use `write_file` for those. ' +
    '`search` must resolve to ONE location. If it appears several times, pass `within` (a unique line just above the edit, e.g. the enclosing `class`/`def`) rather than growing `search` — every line you add to `search` must be repeated verbatim in `replace` or it is DELETED. To change every occurrence instead, pass `replace_all: true`. ' +
    'When in doubt, call `read_file` first and copy-paste the target text directly into `search`. ' +
    'There is ONE operation: substitution. To ADD text, put an anchor in `search` and REPEAT that anchor inside `replace` alongside the new code — dropping the anchor from `replace` DELETES it. ' +
    'Example: `edit_file(path="src/utils.ts", search="function greet(name: string)", replace="function greet(name: string, greeting = \'Hello\')")`. ' +
    'Insert example — add a comment above a function by restating the function line: `edit_file(path="src/utils.ts", search="export function greet(", replace="/** Greets someone. */\\nexport function greet(")`.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path from the project root' },
      search: {
        type: 'string',
        description:
          'Exact text to find — whitespace and indentation must match the file byte-for-byte. Keep it to the text you are CHANGING; disambiguate with `within`, not with extra lines, since anything extra here must be repeated in `replace` or it is deleted.',
      },
      replace: {
        type: 'string',
        description:
          'New text to substitute for the search match. Must differ from search — identical fields are an error. If it is very short and appears verbatim inside search, the call warns; read_file to verify.',
      },
      within: {
        type: 'string',
        description:
          'Optional locator: unique text just ABOVE the edit (enclosing `class`/`def`, a docstring, a comment) saying which occurrence you mean. `search` is matched only at or after it. Must appear exactly once. Never written to the file, never repeated in `replace`. Not usable with `replace_all`.',
      },
      replace_all: {
        type: 'boolean',
        description:
          'Replace EVERY occurrence of `search` instead of requiring a unique match. Use when the same text repeats. Default false.',
      },
    },
    // Only `path` is structurally required. search/replace presence is
    // enforced INSIDE the executor, where file existence is knowable: small
    // models constantly call edit_file with one of them missing on a file
    // that doesn't exist yet (creation intent — the content is in whichever
    // field they filled). A dispatcher schema bounce dead-ends them
    // (measured: 1 recovery in 41 bounces); the executor coerces instead.
    required: ['path'],
  },
};

export const deleteFileDef: ToolDefinition = {
  name: 'delete_file',
  description:
    'Permanently delete a file at the given relative path. ' +
    'Use when the user explicitly asks you to remove or delete a file, or when a refactor requires removing a deprecated module. ' +
    'Not for emptying a file — use `write_file` with empty content if you want to keep the file but clear it. ' +
    'Not for deleting directories — this tool only removes individual files. ' +
    'Example: `delete_file(path="src/legacy.ts")`.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path from the project root' },
    },
    required: ['path'],
  },
};

export const listDirectoryDef: ToolDefinition = {
  name: 'list_directory',
  nondeterministicOutput: true,
  description:
    'List the files and folders in a directory, one entry per line with type markers. ' +
    'Use when orienting yourself in an unfamiliar project, or when you need to confirm a file exists before reading it. ' +
    'Not for finding files by pattern (use `search_files` for globs like `**/*.test.ts`) or for searching contents (use `grep`). ' +
    'Empty path or `.` lists the project root. ' +
    'Example: `list_directory(path="src/agent")`.',
  input_schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Relative directory path from the project root (empty or "." for project root)',
      },
    },
    required: [],
  },
};

/**
 * read_file. A path that starts with the workspace's own folder name, when no
 * such folder exists (`app/answer.py` with the root at `/app`), reads the file
 * at the root when it is there, and says so (#670).
 */
export async function readFile(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const hit = workspaceNamePrefix(input.path as string, context);
  if (hit && existsSync(path.join(resolveRoot(context), hit.stripped))) {
    const out = await readFileAt({ ...input, path: hit.stripped }, context);
    return (
      `Note: read "${hit.stripped}". Paths are relative to the workspace root, which already is ${hit.name}/, ` +
      `and it has no "${hit.name}" folder, so "${input.path as string}" means this file.\n${out}`
    );
  }
  return readFileAt(input, context);
}

async function readFileAt(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const filePath = input.path as string;
  const pathError = validateFilePath(filePath);
  if (pathError) throw new Error(pathError);
  if (isSensitiveFile(filePath)) {
    return `Warning: "${filePath}" appears to contain secrets or credentials. Reading this file would send its contents to the LLM provider. Use read_file on a non-sensitive file instead, or ask the user to provide the needed information directly.`;
  }
  // Judged again on the file the path really reaches: a link out of the
  // workspace, or another name for a credential file.
  const realError = realPathRefusal(resolveRootUri(context).fsPath, filePath, 'read');
  if (realError) throw new Error(realError);
  const mode = input.mode as string | undefined;
  const startLine = toLineNum(input.start_line);
  const endLine = toLineNum(input.end_line);

  // Audit Mode read-through: if the agent previously wrote this file
  // during the same session, return the buffered content rather than
  // the stale disk contents. Keeps multi-step edits stacking correctly.
  if (isAuditModeActive(context)) {
    const bufState = getDefaultAuditBuffer().read(filePath);
    if (bufState.buffered) {
      if (bufState.deleted) {
        throw new Error(`Error: File not found (${filePath}) — deleted in Audit Buffer pending review.`);
      }
      const text = bufState.content ?? '';
      return applyReadView(text, mode, startLine, endLine, filePath);
    }
    // Not buffered — fall through to real disk.
  }

  // resolveRootUri consults `context.cwd` first so ShadowWorkspace-pinned
  // reads see the shadow's state (including the agent's own in-progress
  // writes) instead of main-tree content.
  const fileUri = Uri.joinPath(resolveRootUri(context), filePath);
  let bytes: Uint8Array;
  try {
    bytes = await workspace.fs.readFile(fileUri);
  } catch (err: unknown) {
    // A directory path leaks a raw `EISDIR: illegal operation on a directory`
    // with an absolute path — seen 7× in one llama3.2 run, never converted.
    // Name the tool that actually handles directories.
    const isDir =
      err instanceof Error &&
      (err.message.includes('EISDIR') || (err as { code?: string }).code === 'FileIsADirectory');
    if (isDir) {
      throw new Error(
        `Error: "${filePath}" is a directory, not a file. Use list_directory(path="${filePath}") to see its ` +
          `contents, then read_file on a specific file inside it.`,
      );
    }
    const isNotFound =
      err instanceof Error && (err.message.includes('ENOENT') || (err as { code?: string }).code === 'FileNotFound');
    if (!isNotFound) throw err;

    // Render a found file relative to the root WE resolved, not via
    // `workspace.asRelativePath`. That API resolves against the extension host's
    // workspace folders, which are not the root here when the agent is pinned to a
    // Shadow Workspace or a temp dir — the eval harness got back absolute
    // `/var/folders/T/…` paths, so the model was handed a wall of noise instead of
    // `src/utils.ts`. resolveRootUri is the same root `read_file` just read from,
    // so it is correct in every context.
    // Compared with separators and the drive prefix normalised: on Windows the
    // root URI's `.path` is `/C:/Users/...` while a found file can arrive as
    // `C:\Users\...`, and a byte-wise prefix test fails on both counts. The
    // fallback then handed the model absolute backslash paths -- 218 read_file
    // failures in one SWE matrix carried suggestions it could not use.
    const uriPath = (u: { path?: string; fsPath?: string }): string =>
      (u.path ?? u.fsPath ?? '').replace(/\\/g, '/').replace(/^\/(?=[A-Za-z]:\/)/, '');
    const rootPath = uriPath(resolveRootUri(context)).replace(/\/$/, '');
    const rel = (u: { path?: string; fsPath?: string }): string => {
      const p = uriPath(u);
      return rootPath && p.toLowerCase().startsWith(rootPath.toLowerCase() + '/')
        ? p.slice(rootPath.length + 1)
        : workspace.asRelativePath(u as never, false);
    };

    // Suggest similarly-named files so the model can self-correct without
    // needing a separate list_directory call.
    const basename = path.posix.basename(filePath);
    const similar = await workspace.findFiles(`**/${basename}`, '**/node_modules/**', 5);
    if (similar.length > 0) {
      const suggestions = similar.map(rel).join('\n  - ');
      // Throw so the executor sets is_error:true on the tool_result — the
      // eval harness and completion gate both check is_error to detect
      // file-not-found. The helpful message is still visible to the model.
      throw new Error(
        `File not found: ${filePath}\nDid you mean one of these?\n  - ${suggestions}\nUse list_directory to explore the directory structure if none match.`,
      );
    }
    // No file by that name anywhere. Telling the model to "use search_files" here
    // is a dead end and we have watched it die: qwen2.5-coder asked for
    // src/helpers.ts, was told to search, ran search_files("*helpers*"), got "No
    // files found", and gave up — while src/utils.ts, the file it actually needed,
    // sat one directory listing away. Searching for a filename the model INVENTED
    // can never succeed; that is the one query guaranteed to return nothing.
    //
    // We know what is in that directory. Say it, and point the model at content
    // search (the symbol it is after) rather than name search.
    const dir = path.posix.dirname(filePath);
    const dirGlob = dir && dir !== '.' ? `${dir}/*` : '*';
    const siblings = await workspace.findFiles(dirGlob, '**/node_modules/**', 20);
    if (siblings.length > 0) {
      const listing = siblings.map(rel).sort().join('\n  - ');
      throw new Error(
        `File not found: ${filePath}\nNo file named "${basename}" exists. ` +
          `${dir && dir !== '.' ? `The directory \`${dir}/\`` : 'The workspace root'} contains:\n  - ${listing}\n\n` +
          `If one of these is the file you want, read it. If not, search by CONTENT — ` +
          `grep for the symbol or text you are looking for — rather than by filename: ` +
          `you already know the name you guessed does not exist.`,
      );
    }

    throw new Error(
      `File not found: ${filePath}\nNo file named "${basename}" exists in the workspace, and ` +
        `${dir && dir !== '.' ? `\`${dir}/\` has no files either` : 'the workspace root appears empty'}. ` +
        `Use list_directory to see the real structure, or grep for the symbol you are after — ` +
        `do not search for the filename you guessed.`,
    );
  }
  // Decoded as the edit will decode it, so a search copied from this read matches.
  const { text } = decodeFile(bytes);
  // Track this file as read so editFile knows the model has current content.
  const readKey = path.posix.normalize(filePath.split(path.sep).join('/'));
  context?.filesReadThisTurn?.add(readKey);
  // A read refreshes the model's memory of the file: it is no longer stale
  // with respect to its own earlier edits.
  context?.editedSinceRead?.delete(readKey);
  return applyReadView(text, mode, startLine, endLine, filePath);
}

/** Coerce a line-number input (number or numeric string, as weak models send
 *  either) to a positive integer, or undefined if it isn't one. */
function toLineNum(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined;
}

/**
 * Apply the requested view to raw file text. A line range (start_line/end_line,
 * 1-based inclusive) takes precedence over mode and returns the raw lines with NO
 * line-number prefix, so the slice can be copied verbatim into an edit_file
 * `search`. Without a range, mode selects full/compact/outline.
 */
export function applyReadView(
  text: string,
  mode: string | undefined,
  startLine?: number,
  endLine?: number,
  filePath = '',
): string {
  if (startLine !== undefined || endLine !== undefined) {
    const lines = text.split('\n');
    const start = Math.max(1, startLine ?? 1);
    const end = Math.min(lines.length, endLine ?? lines.length);
    if (start > lines.length) {
      return `(file has ${lines.length} line${lines.length === 1 ? '' : 's'}; requested start_line ${start} is past the end)`;
    }
    if (start > end) {
      return `(empty range: start_line ${start} is after end_line ${end})`;
    }
    return lines.slice(start - 1, end).join('\n');
  }
  if (mode === 'compact') return compactSourceFile(text, filePath);
  if (mode === 'outline') return outlineSourceFile(text);
  return text;
}

/**
 * Consecutive write_file calls allowed to a single path with no intervening
 * verification before the next one is soft-blocked. Create + two rewrites, then
 * the model must run/diagnose the file before rewriting a 4th time.
 */
export const MAX_UNVERIFIED_REWRITES = 3;

/** True if `filePath` matches an entry in `set` exactly or as a `/`-boundary
 * path suffix (handles relative vs absolute). NOT a bare-basename match, so
 * `src/util.py` doesn't collide with `test/util.py`. */
function pathInSetByBasename(filePath: string, set: Set<string>): boolean {
  const f = filePath.toLowerCase();
  for (const p of set) {
    const q = p.toLowerCase();
    if (q === f || q.endsWith('/' + f) || f.endsWith('/' + q)) return true;
  }
  return false;
}

/** The keys of `coll` that name `filePath` (the same suffix match as {@link pathInSetByBasename}). */
function keysForPath(coll: { keys(): IterableIterator<string> }, filePath: string): string[] {
  const f = filePath.toLowerCase();
  return [...coll.keys()].filter((p) => {
    const q = p.toLowerCase();
    return q === f || q.endsWith('/' + f) || f.endsWith('/' + q);
  });
}

/**
 * The first recorded edit that `content` undoes: the edit's old text (`search`)
 * is back and its new text (`replace`) is gone, or, for an edit that deleted
 * text, the deleted text is back. That is the thrash the edit-over-rewrite
 * guard exists for: a rewrite that brings back the bug an edit fixed (#692).
 */
export function undoneEdit(content: string, edits: readonly RecordedEdit[]): RecordedEdit | undefined {
  const norm = (s: string) => s.replace(/\r\n/g, '\n');
  const c = norm(content);
  for (const e of edits) {
    const search = norm(e.search);
    const replace = norm(e.replace);
    if (!search.trim()) continue;
    if (c.includes(search) && (!replace.trim() || !c.includes(replace))) return e;
  }
  return undefined;
}

/** The first line of `text`, trimmed and cut to `max` characters, for a refusal message. */
function firstLineOf(text: string, max = 80): string {
  const line = (text.split(/\r?\n/).find((l) => l.trim()) ?? '').trim();
  return line.length > max ? line.slice(0, max) + '…' : line;
}

// A definition at column 0: def/class/function, a top-level const/let/var, Go
// func (with or without a receiver), Rust fn, Ruby def. Indented ones are
// methods or locals, which a rewritten class body may legitimately rename.
const TOP_LEVEL_DEFINITION =
  /^(?:export\s+(?:default\s+)?)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:def|class|function\*?|fn|func(?:\s*\([^)]*\))?|const|let|var|interface|type|struct|enum)\s+([A-Za-z_]\w*)/gm;

/**
 * Names defined at the top level of `current` that `next` never mentions.
 * Non-empty means writing `next` over `current` deletes those definitions.
 */
export function droppedTopLevelDefinitions(current: string, next: string): string[] {
  const names = new Set<string>();
  for (const m of current.matchAll(TOP_LEVEL_DEFINITION)) names.add(m[1]);
  return [...names].filter((n) => !new RegExp(`\\b${n}\\b`).test(next));
}

/**
 * The non-blank lines of `current` and the share of them `next` still has
 * (compared trimmed, anywhere in `next`). A fence-write keeping under half of
 * an existing file replaces it rather than editing it (#164 ML-16): a script
 * with no def/class/const lines -- imports, setup, a loop, a save -- has no
 * definition for droppedTopLevelDefinitions to miss, so printing just the loop
 * wrote the loop over the whole file.
 */
export function keptLineShare(current: string, next: string): { lines: number; kept: number } {
  const old = current
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (old.length === 0) return { lines: 0, kept: 1 };
  const have = new Set(next.split(/\r\n|\r|\n/).map((l) => l.trim()));
  return { lines: old.length, kept: old.filter((l) => have.has(l)).length / old.length };
}

/** A fence-write keeping less than this share of a file's lines is refused (measured on 349 recorded fence-writes: every write the definition guard blocked keeps less, and every write that kept more was allowed by it). */
const FENCE_WRITE_MIN_KEPT = 0.5;
/** Below this many non-blank lines a file is too small for the share to mean anything. */
const FENCE_WRITE_MIN_LINES = 3;

export async function writeFile(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const filePath = input.path as string;
  const pathError = validateFilePath(filePath);
  if (pathError) throw new Error(pathError);
  // `app/x` with the root at /app and no app/ folder (#670).
  const prefixError = workspaceNamePrefixRefusal(filePath, context);
  if (prefixError) throw new Error(prefixError);
  const protectedError = isProtectedWritePath(filePath);
  if (protectedError) throw new Error(protectedError);
  if (isSensitiveFile(filePath)) {
    throw new Error(
      `Error: "${filePath}" appears to contain secrets or credentials. The agent is not permitted to write to this file.`,
    );
  }
  // Judged again on the file the path really reaches (a link, an 8.3 short name).
  const realError = realPathRefusal(resolveRootUri(context).fsPath, filePath, 'write');
  if (realError) throw new Error(realError);
  let content = input.content as string;

  // --- Rewrite-thrash guards (per-run state threaded via context) ---

  // 0. Enforce edit-over-rewrite. Once the model is making targeted edits to a
  // file, a full write_file would clobber them — regenerating the whole file
  // re-introduces the bug the edit just fixed (dogfooding caught exactly that
  // write→edit→write→edit loop on a recurring syntax error). Force edit_file.
  //
  // Exception: content identical to the file's current state clobbers nothing.
  // That is a model re-stating the finished file (usually a final-state code
  // block auto-converted to write_file), and the clobber lecture is actively
  // wrong there — v0.122 gemma4 fixed `max` via edit_file, printed the correct
  // final file, was told it "keeps re-introducing the bug", and spiralled into
  // re-fixing a file that was already right. Confirm the state instead.
  // Set when a rewrite of an edited file passes the guard below: once it is
  // written, it is the file's new starting point, so the lock and the edit
  // record are cleared and only later edits count (#692).
  let releaseEditLock = false;
  const clearEditLock = () => {
    if (!releaseEditLock) return;
    const locked = context?.filesEditedViaEditTool;
    if (locked) for (const k of keysForPath(locked, filePath)) locked.delete(k);
    const record = context?.editsByFile;
    if (record) for (const k of keysForPath(record, filePath)) record.delete(k);
  };
  if (context?.filesEditedViaEditTool && pathInSetByBasename(filePath, context.filesEditedViaEditTool)) {
    const currentText = isAuditModeActive(context)
      ? (getDefaultAuditBuffer().read(filePath).content ?? (await readDiskViaWorkspace(context, filePath)))
      : await readDiskViaWorkspace(context, filePath);
    const norm = (s: string) => s.replace(/\r\n/g, '\n').replace(/\n$/, '');
    if (currentText !== undefined && norm(currentText) === norm(content)) {
      context?.recordOutcome?.(noop(filePath));
      return (
        `No change needed: \`${filePath}\` already matches this content exactly — your earlier edit is in place ` +
        `and the file is in the state you want. Do NOT rewrite it or repeat the edit. If the task is complete, ` +
        `say so and finish; otherwise move on to the next step.`
      );
    }
    // Refuse only a rewrite that undoes one of the file's recorded edits
    // (#692). A rewrite that undoes none is a deliberate redesign: in a
    // Terminal-Bench run the model wrote solve.py, ran it, edited it, then
    // rewrote it with a new route plan, and this guard refused the redesign,
    // so it never ran. Without a record of the edits (a non-loop call), every
    // rewrite is refused as before.
    const editKeys = context.editsByFile ? keysForPath(context.editsByFile, filePath) : [];
    const edits = editKeys.flatMap((k) => context.editsByFile?.get(k) ?? []);
    const undone = edits.length > 0 ? undoneEdit(content, edits) : undefined;
    if (edits.length === 0 || undone) {
      const which = undone
        ? ` This rewrite undoes your edit that changed \`${firstLineOf(undone.search)}\`` +
          (undone.replace.trim() ? ` to \`${firstLineOf(undone.replace)}\`` : '') +
          `: the old text is back and the new text is gone.`
        : '';
      throw new Error(
        `write_file to \`${filePath}\` was NOT applied. You've been making targeted edits to this file, and a full ` +
          `rewrite would clobber them — regenerating the whole file keeps re-introducing the bug you just fixed with ` +
          `edit_file.${which} Make this change with edit_file instead: put the exact current lines in \`search\` and ` +
          `the new lines in \`replace\`. To replace a whole section, pass that entire block as \`search\` and the new ` +
          `block as \`replace\`. Read the file first if you're unsure of the current text.`,
      );
    }
    releaseEditLock = true;
  }

  // A write the model never called: the loop built it from a code fence the
  // model printed. That fence is often only the new code ("add multiply to
  // calculator.py" -> just the new function), and it parses, so nothing else
  // stopped it replacing the whole file. Refuse when it would delete what's there.
  if (context?.synthesizedFromFence) {
    const currentText = isAuditModeActive(context)
      ? (getDefaultAuditBuffer().read(filePath).content ?? (await readDiskViaWorkspace(context, filePath)))
      : await readDiskViaWorkspace(context, filePath);
    const dropped = currentText ? droppedTopLevelDefinitions(currentText, content) : [];
    if (dropped.length > 0) {
      const shown = dropped.slice(0, 5).join(', ') + (dropped.length > 5 ? `, and ${dropped.length - 5} more` : '');
      throw new Error(
        `Nothing was written to \`${filePath}\`. You made no tool call, and the code block you printed is not the ` +
          `whole file: it is missing ${shown}, which the file has now, so writing it would delete them. Add your ` +
          `change with edit_file (put the existing lines it goes next to in \`search\`), or call write_file with ` +
          `the COMPLETE file.`,
      );
    }
    const share = currentText ? keptLineShare(currentText, content) : { lines: 0, kept: 1 };
    if (share.lines >= FENCE_WRITE_MIN_LINES && share.kept < FENCE_WRITE_MIN_KEPT) {
      throw new Error(
        `Nothing was written to \`${filePath}\`. You made no tool call, and the code block you printed is not the ` +
          `whole file: it keeps only ${Math.round(share.kept * share.lines)} of the ${share.lines} lines the file ` +
          `has now, so writing it would delete the rest. Add your change with edit_file (put the existing lines it ` +
          `goes next to in \`search\`), or, to replace the file on purpose, call write_file with the COMPLETE file.`,
      );
    }
  }

  const writeHistory = context?.writeHistoryByFile;
  const contentHash = writeHistory ? crypto.createHash('sha256').update(content).digest('hex') : undefined;

  // 1. Circular rewrite: content byte-identical to a version already written to
  // this path this run — a no-op on disk and the signature of A→B→A thrash.
  // Returning a soft-block instead of a false "success" tells the model nothing
  // changed and points it at edit_file; cycleDetection skips blocked circular
  // writes so the run continues. Identical content is never progress.
  if (writeHistory && contentHash !== undefined && writeHistory.get(filePath)?.has(contentHash)) {
    context?.recordOutcome?.(noop(filePath));
    return (
      `No change written — the content is byte-identical to a version you already wrote to \`${filePath}\` ` +
      `this session, so the file is unchanged. Stop rewriting the whole file: if you need to change something, ` +
      `use edit_file to modify ONLY the specific lines. If you believe it is already correct, verify it instead — ` +
      `write a test that imports this module and asserts its behavior, then run it.`
    );
  }

  // 2. Verify-before-rewrite: too many consecutive rewrites of this file with no
  // verification in between. Rewriting blind never surfaces bugs — dogfooding
  // caught qwen3.5 rewriting a GUI 7× without ever running it, converging on a
  // NameError one execution would have caught. Force the feedback step.
  if (context?.writesSinceVerifyByFile) {
    const n = (context.writesSinceVerifyByFile.get(filePath) ?? 0) + 1;
    context.writesSinceVerifyByFile.set(filePath, n);
    if (n > MAX_UNVERIFIED_REWRITES) {
      throw new Error(
        `This write was NOT applied. You've rewritten \`${filePath}\` ${n} times without running or checking it ` +
          `once — rewriting blind doesn't surface bugs (a NameError, a wrong result, a dead button only appear when ` +
          `the code RUNS). Verify the current file before rewriting again: call get_diagnostics, or run it / a test ` +
          `that imports it. Then fix exactly what the output reports with edit_file — change only the broken lines, ` +
          `do not regenerate the whole file.`,
      );
    }
  }

  // Record the content hash for circular detection -- only once the write is
  // committed. It used to be recorded before the syntax guard below, so a
  // refused write's next attempt was told it was "byte-identical to a version
  // you already wrote" when nothing had been written at all.
  const recordWrite = () => {
    if (!writeHistory || contentHash === undefined) return;
    const set = writeHistory.get(filePath);
    if (set) set.add(contentHash);
    else writeHistory.set(filePath, new Set([contentHash]));
  };

  // Audit Mode: divert the write to the in-memory buffer instead of
  // touching disk. The agent sees a normal success response and keeps
  // working against the buffered state; user reviews later and either
  // flushes (applies every buffered change atomically) or rejects.
  if (isAuditModeActive(context)) {
    const buffered = getDefaultAuditBuffer().read(filePath).content ?? (await readDiskViaWorkspace(context, filePath));
    const auditDropped = buffered !== undefined ? droppedUsedImports(filePath, buffered, content) : [];
    if (auditDropped.length > 0) throw new Error(droppedImportError(filePath, auditDropped, { tool: 'write_file' }));
    recordWrite();
    await getDefaultAuditBuffer().write(filePath, content, (p) => readDiskViaWorkspace(context, p));
    clearEditLock();
    getAuditDecorationProvider()?.refresh();
    context?.recordOutcome?.(mutated(filePath, 'audit'));
    return `File written: ${filePath} (buffered for audit review)`;
  }

  const rootUri = resolveRootUri(context);
  const fileUri = Uri.joinPath(rootUri, filePath);
  // Create parent directories in the same root the file write targets.
  const dir = path.dirname(filePath);
  if (dir && dir !== '.') {
    await workspace.fs.createDirectory(Uri.joinPath(rootUri, dir));
  }

  // Read the original ONCE — the syntax guard, the edit timeline, and the
  // streaming diff all need it, and a second read would consume a different
  // snapshot (and, in tests, a different mock).
  const existing = await readDiskWithEncoding(context, filePath);
  const original = existing?.text;
  const encoding = existing?.encoding ?? UTF8;

  // Keep an existing file's line endings (#165 ML-66). Models send LF; every
  // one of the 80 recorded write_file calls over a CRLF file wrote LF, so the
  // diff showed every line changed. edit_file already writes the file's own
  // endings. Only an all-LF content is converted -- CRs the model sent are its own.
  if (original !== undefined && !content.includes('\r')) {
    const { eol } = detectEol(original);
    if (eol !== '\n' && /\r\n|\r/.test(original)) content = applyEol(content, eol);
  }
  // A cp1252 file cannot store every character; refuse before anything is recorded.
  const badChars = unencodableChars(content, encoding);
  if (badChars.length > 0) throw new Error(unencodableMessage(filePath, badChars));

  // Syntax guard — the same invariant edit_file enforces: never write source
  // that does not parse. Live v0.119 dogfood: asked to add a JSDoc comment,
  // llama3.2 sidestepped edit_file entirely and called write_file with
  // `@tsdoc \n\nfunction welcome(name: string): string {…` — dropping `export`,
  // writing a non-comment, and clobbering a clean file with unparseable source.
  // Every corruption defense lived in edit_file, so this sailed through and
  // reported success. An absent file reads as empty, which parses clean, so the
  // same rule covers creation. Fails open when no grammar applies (md, json…).
  const syntax = await editWouldBreakSyntax(filePath, original ?? '', content);
  let escapeRecoveryNote = '';
  if (syntax.refuse) {
    // Code-as-text recovery: content serialized with literal \n escapes
    // (llama3.2's signature failure) decodes to valid source — apply the
    // decoded variant only when the parse gate proves it, and disclose.
    const recovered =
      context?.config?.codeAsTextRecoveryEnabled === true
        ? await tryLiteralEscapeRecovery(filePath, original ?? '', content)
        : null;
    if (recovered === null) {
      throw new Error(
        (syntax.message ?? '').replace('edit_file refused this edit to', 'write_file refused this write to') +
          `\n\nTo change part of a file, prefer edit_file(path, search, replace) — it edits in place instead of ` +
          `replacing the whole file.`,
      );
    }
    content = recovered;
    escapeRecoveryNote =
      `\n[note: your content contained literal \\n escape sequences where line breaks belong. They were ` +
      `decoded to real newlines and the decoded file parses cleanly. Send content with real line breaks, ` +
      `not \\n escapes.]`;
  }

  // The same dropped-import check edit_file runs (#334). A whole-file rewrite is
  // the way around a refused edit: in the #336 canary, django-11583 resubmitted
  // a refused edit 8 times, then rewrote autoreload.py with write_file and broke
  // 50 tests instead of 24.
  if (original !== undefined) {
    const droppedByWrite = droppedUsedImports(filePath, original, content);
    if (droppedByWrite.length > 0)
      throw new Error(droppedImportError(filePath, droppedByWrite, { tool: 'write_file' }));
  }

  recordWrite();
  if (context?.editTimeline && !context.cwd) {
    context.editTimeline.record(filePath, original, content);
  }

  // The file's own encoding and BOM (#165 ML-14): see fileEncoding.ts.
  await workspace.fs.writeFile(fileUri, encodeFile(content, encoding));
  clearEditLock();
  context?.workspaceIndex?.invalidateFile(filePath);

  if (context?.onOutput) {
    const patch = computeLineDiff(original ?? '', content, filePath);
    if (patch) context.onOutput(DIFF_PREFIX + patch);
  }

  context?.recordOutcome?.(mutated(filePath));
  return `File written: ${filePath}` + escapeRecoveryNote;
}

/**
 * Directive error for `search: ""`. The old path fell through to the
 * multiple-match branch — an empty string "appears" at every character, so the
 * model was told "search appears 69 times, add more surrounding context",
 * which is unactionable when there is no string to add context to. Observed
 * as qwen2.5-coder's and llama3.2's standard add-code move on the calculator
 * session: search="" + the new functions in replace. Name the two calls that
 * actually do what they want.
 */
function emptySearchError(filePath: string): string {
  return (
    `Error: edit_file failed — 'search' is empty. edit_file replaces an EXACT existing string, so 'search' must ` +
    `contain the current text you want to replace. The file was NOT modified. To ADD new code instead, repeat the ` +
    `anchor inside 'replace': call edit_file(path="${filePath}", search=<an existing line, copied verbatim>, ` +
    `replace=<that same line, then your new code>), or write_file(path="${filePath}", content=<the COMPLETE file ` +
    `including your new code>).`
  );
}

/** `text` occurs in `file` once both have LF line endings and no trailing whitespace on any line. */
export function containsIgnoringLineEnds(file: string, text: string): boolean {
  const norm = (s: string): string =>
    s
      .split(/\r\n|\r|\n/)
      .map((l) => l.replace(/[ \t]+$/, ''))
      .join('\n');
  const want = norm(text).replace(/^\n+|\n+$/g, '');
  return want.length > 0 && norm(file).includes(want);
}

export async function editFile(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const filePath = input.path as string;
  const pathError = validateFilePath(filePath);
  if (pathError) throw new Error(pathError);
  // `app/x` with the root at /app and no app/ folder (#670).
  const prefixError = workspaceNamePrefixRefusal(filePath, context);
  if (prefixError) throw new Error(prefixError);
  const protectedError = isProtectedWritePath(filePath);
  if (protectedError) throw new Error(protectedError);
  if (isSensitiveFile(filePath)) {
    throw new Error(
      `Error: "${filePath}" appears to contain secrets or credentials. The agent is not permitted to edit this file.`,
    );
  }
  // Judged again on the file the path really reaches (a link, an 8.3 short name).
  const realError = realPathRefusal(resolveRootUri(context).fsPath, filePath, 'write');
  if (realError) throw new Error(realError);
  const search = typeof input.search === 'string' ? (input.search as string) : undefined;
  const rawReplace = typeof input.replace === 'string' ? (input.replace as string) : undefined;
  // insert_before / insert_after / new_text were REMOVED. They existed to help
  // weak models ADD text without restating the anchor in `replace`, but the
  // field names contradicted their own semantics: `insert_after` was documented
  // as the payload while its name reads as a position, and V1 advertised no
  // field for the payload at all — so a model taking the plain-English reading
  // had nowhere to put the new code. Measured on gemma4 (3 reps, frozen code):
  // ten pathological events under the V1 insert surface — eight bounces for a
  // dropped `path`, eight fused-anchor 'recoveries' that reported File edited
  // while duplicating text five times over — and ZERO once the payload had a
  // home. Every other agent (Claude Code, Aider, Cline, apply_patch) exposes a
  // single span-replacement primitive for the same reason: one unambiguous
  // operation beats several overlapping ones. Insertion is now expressed the
  // industry-standard way — anchor in `search`, anchor plus new code in
  // `replace` — which the duplicated-tail repair and syntax guard below already
  // protect against the classic 'replace ate the function' mistake.
  const replace = rawReplace;
  // replace_all: change EVERY occurrence of `search` in one call. Without it a
  // search that appears N times is rejected as ambiguous, forcing the model into
  // N context-disambiguated edits — where weak models thrash (gemma4 on django-11099:
  // the identical regex lived in two validators, and it looped on the "appears 2
  // times" rejection until cycle detection bailed, despite knowing the fix).
  const replaceAll = input.replace_all === true;
  const within = typeof input.within === 'string' ? input.within : undefined;

  // Creation-intent coercion. Small models constantly call edit_file with
  // one of search/replace missing on a file that doesn't exist yet — the
  // content they want is sitting in whichever field they filled (observed
  // live: edit_file({path: 'out/f1.md', search: 'k4q9-alpha'}) for the task
  // "create f1 containing k4q9-alpha"). Teaching errors measured 1 recovery
  // in 41 bounces, so on a NONEXISTENT file the call is executed as a
  // write_file with a loud disclosure. On an existing file the missing
  // field stays a hard error — there the intent really is ambiguous.
  if (search === undefined || replace === undefined) {
    if (search === undefined && replace === undefined) {
      throw new Error(
        `Error: edit_file requires 'search' (the current text in the file) and 'replace' (the new text). ` +
          `To CREATE a new file, use write_file(path="${filePath}", content="...").`,
      );
    }
    let fileExists: boolean;
    if (isAuditModeActive(context)) {
      const bufState = getDefaultAuditBuffer().read(filePath);
      fileExists = bufState.buffered
        ? !bufState.deleted
        : (await readDiskViaWorkspace(context, filePath)) !== undefined;
    } else {
      fileExists = (await readDiskViaWorkspace(context, filePath)) !== undefined;
    }
    if (!fileExists) {
      const filled = replace !== undefined ? 'replace' : 'search';
      const content = replace ?? search ?? '';
      const note =
        `[note: ${filePath} did not exist — edit_file cannot edit it, so the '${filled}' text was written as ` +
        `the full content of a NEW file. To create files, call write_file(path, content) directly.]\n`;
      return note + (await writeFile({ path: filePath, content }, context));
    }
    // MISSING SEARCH, PRESENT REPLACE — infer the target region.
    //
    // Live v0.119 dogfood: asked to add a JSDoc comment, llama3.2 sent
    // edit_file with only `replace` (the complete new text) NINE times in a
    // row. It read the file three times in between and still never produced a
    // `search` field — telling it to "copy the exact text into search" simply
    // does not land on this model class. The intent, though, is unambiguous:
    // it wants the region that `replace` supersedes to become `replace`.
    //
    // So infer it, exactly as the search-not-found path does, and let the
    // structural + syntax guards decide whether the result is safe. That keeps
    // the deterministic-recovery contract (paramRemap / toolNameAlias): a
    // wrong-but-unambiguous call is executed and the correction is disclosed,
    // rather than bounced into a loop. When inference is unsafe or impossible,
    // the error now hands the model the EXACT text to use as `search`.
    if (search === undefined && replace !== undefined) {
      const currentText = isAuditModeActive(context)
        ? (getDefaultAuditBuffer().read(filePath).content ?? (await readDiskViaWorkspace(context, filePath)) ?? '')
        : ((await readDiskViaWorkspace(context, filePath)) ?? '');

      const target = findIntentTarget(currentText, replace, 0.4, APPLY_MARGIN);
      if (target && currentText.includes(target) && target !== replace) {
        await ensureParser(filePath);
        if (isStructurallySafeReplacement(filePath, target, replace)) {
          const inferred = currentText.replace(target, () => replace);
          const syntax = await editWouldBreakSyntax(filePath, currentText, inferred);
          if (!syntax.refuse) {
            return await editFile({ path: filePath, search: target, replace }, context).then(
              (r) =>
                `[note: 'search' was missing. The region your 'replace' text supersedes was inferred and used as ` +
                `the search string. Always pass 'search' explicitly — it is the exact current text to replace.]\n${r}`,
            );
          }
        }

        // INSERTION intent. edit_file only replaces, but models routinely use it
        // to ADD something — "add a JSDoc comment above welcome" — by sending
        // only the new text in `replace`. Replacing the target with it then
        // destroys the target (the comment would eat the function header), which
        // the syntax guard correctly refuses, and the task fails with the file
        // untouched (live v0.119: qwen2.5-coder, three attempts, no JSDoc).
        //
        // If the replacement cannot stand in for the target but CAN sit in front
        // of it and still parse, that is what the model meant. Try it, and
        // disclose that it was treated as an insertion.
        if (!replace.includes(target)) {
          const insertion = currentText.replace(target, () => `${replace}\n${target}`);
          const insertSyntax = await editWouldBreakSyntax(filePath, currentText, insertion);
          if (!insertSyntax.refuse && insertion !== currentText) {
            return await editFile({ path: filePath, search: target, replace: `${replace}\n${target}` }, context).then(
              (r) =>
                `[note: 'search' was missing, and your 'replace' text could not stand in for any existing ` +
                `region — so it was INSERTED immediately before the closest matching code instead of ` +
                `overwriting it. To insert deliberately, pass the existing text in 'search' and ` +
                `'<new text>\\n<existing text>' in 'replace'.]\n${r}`,
            );
          }
        }
      }

      // Not unambiguous enough to write. Hand over the best candidate region so
      // the model can resend with an exact `search` (a suggestion writes nothing,
      // so it is allowed a looser bar than an application).
      const suggestion = findIntentTarget(currentText, replace, 0.4, SUGGEST_MARGIN);
      const nearest = suggestion ?? findNearestMatchWide(currentText, replace, 25) ?? currentText.slice(0, 800);
      recordEditFailure(context, filePath, '', replace);
      throw new Error(
        `Error: edit_file requires 'search' — the EXACT text currently in ${filePath} that you want to replace. ` +
          `You sent only 'replace'.\n\n` +
          `Copy this into 'search' (it is the current text, byte-for-byte):\n\`\`\`\n${nearest}\n\`\`\`\n\n` +
          `Then put your new version in 'replace'. To rewrite the whole file instead, call ` +
          `write_file(path="${filePath}", content="…").`,
      );
    }

    const missing = search === undefined ? 'search' : 'replace';
    throw new Error(
      `Error: edit_file on an existing file requires both 'search' (the current text) and 'replace' (the new text); ` +
        `'${missing}' is missing. Call read_file(path="${filePath}") and copy the exact text you want to change into 'search'.`,
    );
  }

  if (search === replace) {
    let hint =
      'The search field must contain the CURRENT text in the file (what you are replacing). ' +
      'The replace field contains the NEW text (what you want it to say). They cannot be the same.';
    const currentContent = isAuditModeActive(context)
      ? (getDefaultAuditBuffer().read(filePath).content ?? (await readDiskViaWorkspace(context, filePath)))
      : await readDiskViaWorkspace(context, filePath);
    // Whether `search` is already in the file, judged the way the edit itself is
    // applied: line endings and trailing whitespace do not count (#328). With a
    // plain includes(), every no-op on a CRLF file looked like text NOT in the
    // file, and the model was told its correct anchor must be "the text
    // CURRENTLY in the file" while being shown that same text — 76 of the 82
    // recorded "closest matching region" no-ops in the #328 replay.
    const searchInFile = !!currentContent && containsIgnoringLineEnds(currentContent, search);
    if (currentContent) {
      // Two opposite mistakes land here, and they need opposite corrections.
      //
      // The text already in the file means `search` was RIGHT and `replace` is
      // the field at fault. Telling that model to fix `search` sends it to
      // correct the one field it got right — measured on gemma4:e4b during
      // `rename-function-across-callers`, which sent the current import line in
      // both fields and was answered with "COPY THIS INTO YOUR search FIELD"
      // followed by the text it had just sent. It recovered, but on iteration
      // 11 of 12, and ran out before finishing the rename.
      //
      // Text NOT in the file means the model wrote its intended new version in
      // both fields, and `search` is the one to fix — the original case here.
      if (searchInFile) {
        hint =
          'Your search field is CORRECT — that text is in the file exactly as you sent it. ' +
          'The problem is the replace field: it holds that same text, so the edit would change nothing. ' +
          'Put your intended NEW version of it in replace and send the call again — search does not need to change.';
      } else {
        const nearest = findNearestMatch(currentContent, search);
        if (nearest) {
          hint =
            'search = CURRENT file text (copy exactly). replace = NEW text (what you want).\n\n' +
            `COPY THIS INTO YOUR search FIELD — it is what the file currently says:\n\`\`\`\n${nearest}\n\`\`\`\n\n` +
            'Your replace field should contain the updated version of the above text.';
        }
      }
    }
    // search === replace: the model put the NEW text in both fields. Suggest the
    // region it most likely meant; never guess-and-write (see suggestRegionError).
    if (currentContent && !searchInFile) {
      const intentTarget = findIntentTarget(currentContent, search);
      if (intentTarget && currentContent.includes(intentTarget) && intentTarget !== search) {
        recordEditFailure(context, filePath, search, replace);
        throw new Error(
          suggestRegionError(
            filePath,
            intentTarget,
            `'search' and 'replace' are identical, so there is no change to make — 'search' must be the text ` +
              `CURRENTLY in the file and 'replace' the new version`,
          ),
        );
      }
    }
    const failureCount = recordEditFailure(context, filePath, search, replace);
    if (failureCount >= 2) {
      // search === replace carries NO information about the intended change
      // (both fields are identical) — unlike the search-not-found case below,
      // there's no candidate content to retry a looser auto-repair against.
      // The only lever left is a MORE PRECISE hint: prefer an exact-line-number
      // grep hit over the fuzzy nearest-match block, since the model has
      // already ignored the fuzzy block once (or twice).
      const preciseHint = currentContent ? buildGrepHint(currentContent, search) : null;
      throw new Error(
        `Error: edit_file failed AGAIN — you resubmitted the EXACT SAME search and replace text as your ` +
          `last call to ${filePath}, which failed for the same reason${failureCount > 2 ? ` (attempt ${failureCount})` : ''}. ` +
          `Repeating an identical call will never work. You MUST change your approach: (1) call read_file on ` +
          `${filePath} right now, (2) copy the CURRENT text you want to change into search VERBATIM, and ` +
          `(3) write your DIFFERENT intended new text into replace. search and replace must not be the same string.` +
          `\n${preciseHint ?? hint}`,
      );
    }
    throw new Error(
      `Error: edit_file failed — search and replace text are identical; no change would be made.\n${hint}`,
    );
  }

  // If the replacement is a short substring of the search string the edit
  // will silently truncate context (e.g. replacing a full function signature
  // with just "string"). Warn so the model re-reads and self-corrects.
  const partialReplaceWarning =
    replace.length > 0 && replace.length < search.length / 2 && search.includes(replace)
      ? ` Warning: replace text (${replace.length} chars) is a substring of search text (${search.length} chars) — call read_file to verify the result is correct before continuing.`
      : '';

  // Report the outcome as DATA, split into the facts the success string fuses.
  // The no-change path returns success and writes nothing: 704 of 5,689
  // "successful" edits across 3,510 recorded runs were exactly this, and
  // nothing downstream could tell them from a real write.
  const reportOutcome = (applied: boolean, parses: 'ok' | 'unchecked' | 'not-worse', tier?: string): void => {
    context?.logDecision?.({
      kind: 'edit_outcome',
      path: filePath,
      applied,
      parses,
      // +1 because this write has not been counted yet; 1 means "nothing has
      // been run against this file since it changed".
      writesSinceVerify: applied ? (context?.writesSinceVerifyByFile?.get(filePath) ?? 0) + 1 : undefined,
      tier,
    });
  };

  // Audit Mode: read the current state (from buffer if already there,
  // else from disk), apply the substring replacement, and write the
  // result back to the buffer. The buffer's own write() method handles
  // the create-vs-modify classification + originalContent capture.
  if (isAuditModeActive(context)) {
    const buf = getDefaultAuditBuffer();
    const bufState = buf.read(filePath);
    let currentText: string;
    // What accepting the buffer will write the file in.
    const disk = await readDiskWithEncoding(context, filePath);
    if (bufState.buffered) {
      if (bufState.deleted)
        throw new Error(`Error: File not found in buffer (${filePath}) — was deleted earlier this session.`);
      // In the buffered + not-deleted branch, `content` is always a
      // string (AuditBuffer only emits `content: undefined` for the
      // deleted op), but the type system can't infer that from the
      // struct shape alone — default to empty string defensively.
      currentText = bufState.content ?? '';
    } else {
      if (disk === undefined) {
        throw new Error(
          `Error: ${filePath} does not exist, so it cannot be edited. ` +
            `To CREATE a new file, call write_file(path="${filePath}", content="...") with the full desired content. ` +
            `Use edit_file only to change files that already exist.`,
        );
      }
      currentText = disk.text;
    }
    const resolvedAudit = await resolveEditedText({
      filePath,
      text: currentText,
      search,
      replace,
      replaceAll,
      // Audit mode gets the same locator as a direct edit; without it a
      // `within` call was resolved against the whole file (#109).
      within,
      stalePrefix: buildStalePrefix(filePath, context, search, currentText),
      context,
    });
    if (resolvedAudit.newText === null) {
      reportOutcome(false, 'unchecked');
      context?.recordOutcome?.(noop(filePath));
      return resolvedAudit.message;
    }
    const auditDropped = droppedUsedImports(filePath, currentText, resolvedAudit.newText);
    if (auditDropped.length > 0) {
      reportOutcome(false, 'unchecked');
      const repeat = recordEditFailure(context, filePath, search ?? '', replace ?? '');
      throw new Error(droppedImportError(filePath, auditDropped, { repeat }));
    }
    // The checks a direct edit gets below. Without them an edit that changed
    // nothing was buffered and reported as "File edited", and accepting text the
    // file's encoding can't hold silently converted the file to UTF-8 (#572).
    const auditBadChars = disk ? unencodableChars(resolvedAudit.newText, disk.encoding) : [];
    if (auditBadChars.length > 0) {
      reportOutcome(false, 'unchecked');
      throw new Error(unencodableMessage(filePath, auditBadChars));
    }
    if (resolvedAudit.newText === currentText) {
      reportOutcome(false, resolvedAudit.syntax ?? 'unchecked', resolvedAudit.tier);
      context?.recordOutcome?.(noop(filePath));
      return noChangeAnswer(context, filePath, search, replace, identicalResult(filePath));
    }
    const auditPatch = computeLineDiff(currentText, resolvedAudit.newText, filePath);
    await buf.write(filePath, resolvedAudit.newText, (p) => readDiskViaWorkspace(context, p));
    reportOutcome(true, resolvedAudit.syntax ?? 'unchecked', resolvedAudit.tier);
    getAuditDecorationProvider()?.refresh();
    clearEditFailure(context, filePath);
    const auditLine =
      resolvedAudit.summary ?? `File edited: ${filePath} (buffered for audit review)${partialReplaceWarning}`;
    context?.recordOutcome?.(mutated(filePath, 'audit'));
    return `${resolvedAudit.prefixNote}${auditLine}${resolvedAudit.suffixNote}${editDiffSuffix(auditPatch, context)}`;
  }

  const fileUri = Uri.joinPath(resolveRootUri(context), filePath);
  let bytes: Uint8Array;
  try {
    bytes = await workspace.fs.readFile(fileUri);
  } catch (err: unknown) {
    // A directory path leaks a raw `EISDIR: illegal operation on a directory`
    // with an absolute path — seen 7× in one llama3.2 run, never converted.
    // Name the tool that actually handles directories.
    const isDir =
      err instanceof Error &&
      (err.message.includes('EISDIR') || (err as { code?: string }).code === 'FileIsADirectory');
    if (isDir) {
      throw new Error(
        `Error: "${filePath}" is a directory, not a file. Use list_directory(path="${filePath}") to see its ` +
          `contents, then read_file on a specific file inside it.`,
      );
    }
    const isNotFound =
      err instanceof Error && (err.message.includes('ENOENT') || (err as { code?: string }).code === 'FileNotFound');
    if (!isNotFound) throw err;
    // The #1 small-model failure on file CREATION: edit_file on a path that
    // doesn't exist yet. The raw ENOENT gave no recovery route (observed
    // live: llama3.2 looped edit→ENOENT→search for 24 iterations, never
    // discovering write_file). Name the fix explicitly.
    throw new Error(
      `Error: ${filePath} does not exist, so it cannot be edited. ` +
        `To CREATE a new file, call write_file(path="${filePath}", content="...") with the full desired content. ` +
        `Use edit_file only to change files that already exist.`,
    );
  }
  // In the file's own encoding (#165 ML-14): a cp1252 file decoded as UTF-8
  // had every non-ASCII byte written back as U+FFFD on the first edit.
  const { text, encoding } = decodeFile(bytes);

  // If the model is editing a file it hasn't explicitly read this turn,
  // inject the nearest relevant section so it has current file context.
  // This structurally closes the gap where models call edit_file without
  // calling read_file first, leading to wrong search strings.
  const normalizedPath = path.posix.normalize(filePath.split(path.sep).join('/'));
  const hasReadFile = context?.filesReadThisTurn?.has(normalizedPath) ?? true;
  // The model read this file, then changed it (an earlier edit_file or
  // write_file of its own), and has not read it since. A search string that
  // misses now is most likely quoted from the version BEFORE that change.
  // Measured on a 300-run SWE-bench matrix: 27% of search-not-found edits
  // (91 of 337) were exactly this, and the error said only "not found".
  const stalePrefix = buildStalePrefix(filePath, context, search, text);
  const unreadPrefix =
    !hasReadFile && context?.filesReadThisTurn !== undefined
      ? (() => {
          // Grep-first: find the exact line numbers for keywords from the
          // search/replace content. This seeds the model with "line 42 contains
          // X" so it can call read_file(start_line=40, end_line=44) to get the
          // exact text, rather than guessing at the search string.
          const grepResult = buildGrepHint(text, search + '\n' + replace);
          if (grepResult) {
            return `[You have not read ${filePath} this turn. ${grepResult.replace('<file>', filePath)}]\n\n`;
          }
          const section = findNearestMatchWide(text, search + '\n' + replace, 25);
          return section
            ? `[You have not read ${filePath} this turn. Current file section near your intended edit:\n\`\`\`\n${section}\n\`\`\`\nUse the exact text from above as your search string — it must match the file byte-for-byte.]\n\n`
            : `[You have not read ${filePath} this turn. Call read_file first to see the current content before editing.]\n\n`;
        })()
      : '';

  const resolved = await resolveEditedText({
    filePath,
    text,
    search,
    replace,
    replaceAll,
    within,
    unreadPrefix,
    stalePrefix,
    context,
  });
  if (resolved.newText === null) {
    // Nothing is written, so nothing can have broken: 'ok' would claim the gate
    // ran when it never had a new text to check.
    reportOutcome(false, 'unchecked');
    context?.recordOutcome?.(noop(filePath));
    return resolved.message;
  }
  const newText = resolved.newText;

  // An import the edit removed while the file still uses its name breaks the
  // module at import time (#334).
  const dropped = droppedUsedImports(filePath, text, newText);
  if (dropped.length > 0) {
    reportOutcome(false, 'unchecked');
    const repeat = recordEditFailure(context, filePath, search ?? '', replace ?? '');
    throw new Error(droppedImportError(filePath, dropped, { repeat }));
  }

  const badChars = unencodableChars(newText, encoding);
  if (badChars.length > 0) {
    reportOutcome(false, 'unchecked');
    throw new Error(unencodableMessage(filePath, badChars));
  }

  // An edit that resolves to the file's own bytes changes nothing (#160
  // ML-05): a replace equal to what the indent tier matched, or a duplicated-
  // tail trim that left exactly the match. It was written back and reported
  // as "File edited" with an empty diff -- 31 of 5,687 success-class calls.
  if (newText === text) {
    reportOutcome(false, resolved.syntax ?? 'unchecked', resolved.tier);
    context?.recordOutcome?.(noop(filePath));
    return noChangeAnswer(context, filePath, search, replace, identicalResult(filePath));
  }

  const patch = computeLineDiff(text, newText, filePath);
  if (context?.onOutput && patch) context.onOutput(DIFF_PREFIX + patch);
  clearEditFailure(context, filePath);

  // Record to edit timeline before overwriting.
  // Skip when cwd is set (shadow workspace).
  if (context?.editTimeline && !context.cwd) {
    context.editTimeline.record(filePath, text, newText);
  }

  await workspace.fs.writeFile(fileUri, encodeFile(newText, encoding));
  // After the write, so a write that throws is never recorded as applied; and
  // from the bytes themselves, so no resolver path can report a write that
  // changed nothing as a change.
  reportOutcome(newText !== text, resolved.syntax ?? 'unchecked', resolved.tier);
  context?.workspaceIndex?.invalidateFile(filePath);
  // NO unreadPrefix on success. That prefix is corrective guidance for a FAILED
  // edit — "[You have not read this file… use the exact text from above as your
  // search string — it must match byte-for-byte]" — and gluing it onto a
  // successful edit reads as "something is wrong, fix your search string". Live
  // v0.119 dogfood: the rename landed on iteration 1, the success message
  // carried this preamble, and the model dutifully re-read the file and
  // re-issued the same edit. The edit worked; only the message said otherwise.
  //
  // OUTCOME-VISIBILITY (flagged, default off). "File edited: <path>" tells the
  // model nothing about WHAT changed, so it cannot tell a correct edit from a
  // wrong-but-applied one (gemma4 duplicated a function and read the same success
  // string as a model that did it right). Optionally append a BOUNDED diff so the
  // model can see — and self-verify — the outcome. Bounded because extra context
  // can overwhelm a weak model (LOCAL_MAX_SYSTEM_CHARS); the char cap is the config
  // value, and the A/B decides whether it helps or is just noise.
  const successLine = resolved.summary ?? `File edited: ${filePath}${partialReplaceWarning}`;
  context?.recordOutcome?.(mutated(filePath));
  return `${resolved.prefixNote}${successLine}${resolved.suffixNote}${editDiffSuffix(patch, context)}`;
}

/**
 * Outcome of resolving an edit against the current file text. `newText: null`
 * means the file is already in the requested state and nothing should be
 * written; otherwise `newText` is what the caller must persist.
 */
export type ResolvedEdit =
  | { newText: null; message: string }
  | {
      newText: string;
      summary?: string;
      prefixNote: string;
      suffixNote: string;
      /** What the parse gate DETERMINED, not merely that it declined to refuse. */
      syntax?: import('./syntaxCheck.js').SyntaxVerdict;
      /** How `search` matched: 'exact' or the tolerance tier that resolved it. */
      tier?: string;
    };

/**
 * The edit_file guard + repair core: given the CURRENT text of a file and a
 * search/replace pair, decide what the file should become. Every persistence
 * mode — disk, audit buffer, review-mode shadow store — routes through this, so
 * a guard added here protects all three. Historically each mode carried its own
 * `text.includes(search)` copy and the weaker copies silently corrupted files
 * (review mode's used the STRING form of String.replace, so a `$&` in the
 * replacement was interpreted as a regex reference).
 *
 * Throws the teaching errors. Returns `newText: null` when the file already
 * matches the requested outcome.
 */
/**
 * Lines that introduce a named definition, across the languages the edit tools
 * see most. Deliberately shallow: this feeds a COUNT comparison, not a parse,
 * and a pattern that misses a definition only makes the guard quieter.
 *
 * A miss on one side of an edit is not quiet, though: a definition the pattern
 * reads in `search` but not in its modified form in `replace` counts as
 * dropped (#162 ML-42). So each form takes what follows the name -- a call or
 * parameter list, a return type, a nested call in a decorator -- and a keyword
 * starting a line of prose (`class attributes are ...`) is not a definition.
 */
const DEFINITION_LINE =
  /^\s*(?:@\w[\w.]*\s*(?:\(.*\))?\s*$|(?:async\s+)?def\s+\w+\s*[([]|class\s+\w+\s*(?:[(:{<]|extends\b|implements\b|$)|(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*[\w$]*\s*[(<]|(?:export\s+)?(?:const|let|var)\s+\w[\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]+)?=>|(?:public|private|protected|static)\s+(?:[\w$<>[\],?.]+\s+)*[\w$]+\s*[(=;:<{])/;

/** A decorator line: removing one leaves no body behind. */
const DECORATOR_LINE = /^\s*@\w[\w.]*\s*(?:\(.*\))?\s*$/;

function countDefinitions(text: string): number {
  return text.split('\n').filter((l) => DEFINITION_LINE.test(l)).length;
}

/**
 * A `replace` holding fewer definitions than its `search` deletes one.
 *
 * The count, not the text, is the signal: a rename legitimately rewrites a
 * `def` line (1 -> 1) and must stay legal, while the live corruption dropped
 * the header entirely (1 -> 0). Returns the first definition line that
 * disappeared, for the error message; null when nothing was lost.
 *
 * This is the only guard that can see this edit. Delimiter balance is nearly
 * blind on Python, the tokens align, and the orphaned body re-indents into the
 * preceding method — so the result still parses and the syntax guard passes it.
 */
function droppedDefinition(search: string, replace: string): string | null {
  if (countDefinitions(replace) >= countDefinitions(search)) return null;
  const kept = new Set(replace.split('\n').map((l) => l.trim()));
  return search.split('\n').find((l) => DEFINITION_LINE.test(l) && !kept.has(l.trim())) ?? null;
}

/**
 * An empty `replace` over whole lines that deletes each definition in them
 * entirely -- header, body, and a closing bracket -- or deletes only
 * decorators. Nothing is left to attach to the code above, which is the
 * corruption the dropped-definition guard exists for, so the deletion is
 * allowed (#162 ML-43). Bodies are found by indentation.
 */
function deletesWholeDefinitions(text: string, start: number, end: number, replace: string): boolean {
  if (replace.trim() !== '') return false;
  // Whole lines only: a span ending in its newline ends its line.
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEndAt = text.indexOf('\n', end);
  const rest = text[end - 1] === '\n' ? '' : text.slice(end, lineEndAt === -1 ? text.length : lineEndAt);
  if (text.slice(lineStart, start).trim() !== '' || rest.trim() !== '') return false;
  const lines = text.split('\n');
  const first = text.slice(0, lineStart).split('\n').length - 1;
  const last = text.slice(0, Math.max(start, end - 1)).split('\n').length - 1;
  const indent = (l: string) => l.length - l.trimStart().length;
  for (let i = first; i <= last; i++) {
    if (!DEFINITION_LINE.test(lines[i]) || DECORATOR_LINE.test(lines[i])) continue;
    const next = lines.slice(last + 1).find((l) => l.trim() !== '');
    const h = indent(lines[i]);
    // A deeper line is the rest of the body; a bracket at the header's own
    // indentation is its closing line.
    if (next !== undefined && (indent(next) > h || (indent(next) === h && /^\s*[)\]}]/.test(next)))) return false;
  }
  return true;
}

/**
 * Suggest a concrete `within` value: the nearest preceding line that is unique
 * in the file. A named field beats an abstract instruction — the model can copy
 * this straight back, the same reason the search-not-found path hands over the
 * actual file text instead of describing it.
 */
function buildWithinHint(text: string, search: string, matchStart: number): string {
  const before = text.slice(0, matchStart).split('\n').slice(-12).reverse();
  for (const line of before) {
    const t = line.trim();
    if (t.length < 4 || t === search.trim()) continue;
    if (text.split(t).length - 1 === 1) {
      return `\n\nFor example, to target the occurrence nearest your search: within="${t.replace(/"/g, '\\"')}"`;
    }
  }
  return '';
}

/** How far from its locator a `within`-scoped match may sit before we refuse. */
const WITHIN_MAX_LINES = 40;

/**
 * Resolve `within` to the offset the search should be measured from.
 *
 * `within` exists to break the conflation that causes the corruption above:
 * it carries the "where", so `search` can stay short enough to mirror into
 * `replace` without error. It must be unique — an ambiguous locator would just
 * move the ambiguity one field over.
 *
 * Throws the teaching error; returns the offset to search from.
 */
function resolveWithin(text: string, within: string, filePath: string): number {
  // A multi-line locator written with LF never matched a CRLF file byte for
  // byte: 73 of 77 recorded failures of such a locator were this (#161 ML-31).
  // The search is already matched across line endings; so is the locator now.
  if (within.includes('\n') && text.includes('\r\n') && !text.includes(within)) {
    within = within.replace(/\r?\n/g, '\r\n');
  }
  const count = text.split(within).length - 1;
  if (count === 0) {
    throw new Error(
      `Error: edit_file 'within' not found in ${filePath} — the locator text does not appear in the file. ` +
        `The file was NOT modified. 'within' must be text currently in the file, copied byte-for-byte, that is ` +
        `near the edit and appears exactly once (a class line, a docstring, a comment). Call read_file to check it.`,
    );
  }
  if (count > 1) {
    throw new Error(
      `Error: edit_file 'within' appears ${count} times in ${filePath}, so it cannot identify one location. ` +
        `The file was NOT modified. Pick a locator that is unique — the enclosing class or function line is ` +
        `usually the shortest one that is.`,
    );
  }
  return text.indexOf(within);
}

/**
 * The model read this file, then changed it (an earlier edit_file or
 * write_file of its own), and has not read it since. A search string that
 * misses now is most likely quoted from the version BEFORE that change.
 * Measured on a 300-run SWE-bench matrix: 27% of search-not-found edits (91
 * of 337) were exactly this, and the error said only "not found".
 */
function buildStalePrefix(filePath: string, context?: ToolExecutorContext, search?: string, text?: string): string {
  const key = path.posix.normalize(filePath.split(path.sep).join('/'));
  const own = search === undefined ? undefined : replacedByOwnEdit(context?.appliedEdits?.get(key), search);
  if (own) return ownEditPrefix(filePath, own, text);
  const hasRead = context?.filesReadThisTurn?.has(key) ?? false;
  const changed = context?.editedSinceRead?.has(key) ?? false;
  return hasRead && changed
    ? `[${filePath} has CHANGED since you last read it — your own earlier edit modified it, so the text you ` +
        `remember may no longer be there. The recovery text below is from the CURRENT file; use it, or ` +
        `call read_file on the region you are changing before retrying.]\n\n`
    : '';
}

/** Line endings and trailing spaces aside, as the comparison a reader would make. */
function normalizeForStale(s: string): string {
  return s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();
}

/**
 * The model's own earlier edit to this file that removed `search`: the search
 * is part of what that edit searched for and not part of what it wrote. A
 * re-read clears editedSinceRead, so the "CHANGED" note above stays silent,
 * yet in e4b's SWE-bench runs 24-29% of failed edits were exactly this: the
 * model searched for text its own applied edit had replaced, often to make the
 * same change again. The most recent such edit wins.
 */
function replacedByOwnEdit(
  edits: Array<{ search: string; replace: string }> | undefined,
  search: string,
): { search: string; replace: string } | undefined {
  const s = normalizeForStale(search);
  // A brace or a bare keyword is in every edit; it says nothing about which one.
  if (!edits || s.replace(/\s/g, '').length < 8) return undefined;
  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i];
    if (normalizeForStale(e.search).includes(s) && !normalizeForStale(e.replace).includes(s)) return e;
  }
  return undefined;
}

const OWN_EDIT_SHOWN_LINES = 20;

/**
 * Names the edit, and shows what it wrote while that text is still in the
 * file: the usual next step is to edit the new text, or to notice the change
 * is already made.
 */
function ownEditPrefix(filePath: string, edit: { replace: string }, text?: string): string {
  const written = normalizeForStale(edit.replace);
  const stillThere = written.length > 0 && text !== undefined && normalizeForStale(text).includes(written);
  const lines = written.split('\n');
  const shown =
    lines.length > OWN_EDIT_SHOWN_LINES
      ? `${lines.slice(0, OWN_EDIT_SHOWN_LINES).join('\n')}\n… (${lines.length - OWN_EDIT_SHOWN_LINES} more lines)`
      : written;
  return (
    `[Your search is text that one of your own earlier edit_file calls already replaced in ${filePath}, ` +
    `so it is no longer in the file. ` +
    (stillThere
      ? `That edit wrote:\n\`\`\`\n${shown}\n\`\`\`\nIf that already makes the change you want, do not edit ` +
        `again. Otherwise search for the text as it is now.]\n\n`
      : `Its text has changed again since then; call read_file on the region before retrying.]\n\n`)
  );
}

/**
 * What edit_file would write for this call, for the approval preview: the
 * same base text and the same resolution the tool itself applies, so the diff
 * the user approves is the edit that lands. Null when the call does not take
 * that path (a missing field, a search that does not resolve); the caller then
 * shows the raw arguments instead of a diff.
 */
export async function previewEditFile(
  input: Record<string, unknown>,
  context?: ToolExecutorContext,
): Promise<string | null> {
  const { path: filePath, search, replace } = input;
  if (typeof filePath !== 'string' || typeof search !== 'string' || typeof replace !== 'string') return null;
  if (search === replace) return null;
  const base = isAuditModeActive(context)
    ? (getDefaultAuditBuffer().read(filePath).content ?? (await readDiskViaWorkspace(context, filePath)))
    : await readDiskViaWorkspace(context, filePath);
  if (base === undefined) return null;
  try {
    // No context: a preview must not count toward the repeated-failure state.
    const resolved = await resolveEditedText({
      filePath,
      text: base,
      search,
      replace,
      replaceAll: input.replace_all === true,
      within: typeof input.within === 'string' ? input.within : undefined,
    });
    return resolved.newText;
  } catch {
    return null;
  }
}

export async function resolveEditedText(params: {
  filePath: string;
  text: string;
  search: string;
  replace: string;
  replaceAll?: boolean;
  within?: string;
  unreadPrefix?: string;
  /** See buildStalePrefix: non-empty when the file changed since the model last read it. */
  stalePrefix?: string;
  context?: ToolExecutorContext;
}): Promise<ResolvedEdit> {
  const { filePath, text, search, replace, within, context } = params;
  const replaceAll = params.replaceAll ?? false;
  const unreadPrefix = params.unreadPrefix ?? '';
  const stalePrefix = params.stalePrefix ?? '';
  // Before matching: an empty search matches nothing, and the tolerance tiers
  // would report it as a plain miss. The model needs the directive error that
  // names insert_after / write_file instead.
  if (search === '') {
    throw new Error(`${unreadPrefix}${emptySearchError(filePath)}`);
  }
  // Byte-exact first, then the whitespace tiers (line endings, trailing
  // whitespace, indentation). They resolve to a real byte span, so every guard
  // below still runs against real file bytes — and they run BEFORE the
  // intent-based fuzzy recovery, which guesses at the region from word overlap
  // and is far less certain than "the same text with different line endings".
  // A `replace` that drops a definition its `search` carried deletes it.
  // Computed here, refused only where the edit would WRITE (#162 ML-21): a real
  // match below, or an inferred edit. It used to be refused before matching,
  // so edits that could not apply were told their replace "drops a definition"
  // -- 89 of 241 verified refusals over 4,784 recorded runs, 20 of the
  // no-match ones already applied. The model spent a call following that
  // advice, then got not-found; for an applied edit, the not-found path would
  // have said "No change needed". No tolerance tier writes without passing
  // the check: every write below goes through refuseDropped().
  const dropped = droppedDefinition(search, replace);
  const refuseDropped = (): never => {
    recordEditFailure(context, filePath, search, replace);
    throw new Error(
      `${unreadPrefix}Error: edit_file refused this edit to ${filePath} — your 'replace' drops the line ` +
        `\`${(dropped ?? '').trim()}\`, which your 'search' contained. The file was NOT modified. ` +
        `edit_file substitutes: everything in 'search' and missing from 'replace' is DELETED, and deleting a ` +
        `definition leaves its body attached to whatever precedes it — which still parses, so nothing downstream ` +
        `would catch it. Either repeat that line inside 'replace' alongside your change, or shorten 'search' to ` +
        `just the line you are changing and pass the enclosing definition in 'within' to disambiguate. To ` +
        `delete the definition, put its whole block in 'search' -- decorators, header, body, and any closing ` +
        `bracket -- and send an empty 'replace'.`,
    );
  };

  // `within` carries the "where" so `search` can carry only the "what". Both
  // roles in one field is what makes a model grow `search` for uniqueness and
  // then fail to mirror the growth into `replace`, silently deleting the
  // difference. A locator is never echoed into `replace`, so it cannot be lost.
  let anchorAt = 0;
  // Set when `within` was given but could not be resolved (absent, or not
  // unique). Deferred rather than thrown so the fallback below can run.
  let locatorError: Error | null = null;
  if (within !== undefined && within !== '') {
    if (replaceAll) {
      throw new Error(
        `${unreadPrefix}Error: edit_file cannot combine 'within' with 'replace_all' — one narrows to a single ` +
          `location, the other changes every occurrence. The file was NOT modified. Drop 'within' to change all ` +
          `occurrences, or drop 'replace_all' to change only the one near your locator.`,
      );
    }
    // An unresolvable locator is NOT fatal on its own — see the deferred
    // re-throw below. Hold the error instead of letting it end the call, so the
    // whole-file fallback gets the chance it was written for.
    try {
      anchorAt = resolveWithin(text, within, filePath);
      // Slice at the start of the locator's line. Sliced at the locator
      // itself, a mid-line `within` made offset 0 look like a line start:
      // the exact match was lost and the indent tier de-indented the edit
      // (ML-23).
      anchorAt = text.lastIndexOf('\n', anchorAt - 1) + 1;
    } catch (err) {
      locatorError = err as Error;
    }
  }

  // With an unresolved locator there is no anchor to slice from, so measure
  // against the whole file and let the deferred check below decide.
  const matchOptions = { rebaseColumnZero: /\.pyi?$/i.test(filePath) };
  let match =
    within && !locatorError
      ? findEditMatch(text.slice(anchorAt), search, replace, matchOptions)
      : findEditMatch(text, search, replace, matchOptions);

  /**
   * `within` exists to pick ONE of several candidate locations. When `search`
   * occurs exactly once in the whole file there are no candidates to choose
   * between, so the locator decides nothing -- and must not be able to veto the
   * edit. It could before: the slice starts at the anchor, so a search sitting
   * ABOVE the locator simply vanished and the model was told "search string not
   * found" about text plainly present in the file. That reading sends it off to
   * rewrite the search string, which was never the problem.
   *
   * Measured over the multi-line not-found failures in three 50-task SWE-bench
   * runs, on files still at their base commit: 13 of 42 failed exactly this
   * way, and ALL 13 had exactly one whole-file occurrence. A redundant locator
   * was the entire cause.
   *
   * Uniqueness is what makes the fallback safe. The distance guard below exists
   * to stop a wrong locator steering an AMBIGUOUS search into the wrong region;
   * where there is one occurrence, there is no other region to land in.
   */
  let anchorRedundant = false;
  const fallBackToWholeFile = (): boolean => {
    const whole = findEditMatch(text, search, replace, matchOptions);
    if (!whole || whole.count !== 1) return false;
    match = whole;
    anchorAt = 0; // so the re-base below is a no-op on an already whole-file span
    anchorRedundant = true;
    return true;
  };
  if (within && !match) fallBackToWholeFile();

  // The search is in the file more than once, but only above the locator, so
  // the slice below it holds none and the fallback (one occurrence only) does
  // not apply. "Search string not found" sent the model to rewrite a search
  // that was fine; the locator is what has to move (#161 ML-74).
  if (within && !locatorError && !match) {
    const above = findEditMatches(text, search, replace, matchOptions);
    if (above.length > 1) {
      const lineOf = (offset: number) => text.slice(0, offset).split('\n').length;
      recordEditFailure(context, filePath, search, replace);
      throw new Error(
        `${unreadPrefix}Error: edit_file did not apply this edit to ${filePath} — your search occurs ` +
          `${above.length} times in the file (lines ${above.map((m) => lineOf(m.start)).join(', ')}), all above ` +
          `your 'within' locator (line ${lineOf(anchorAt)}). 'within' marks where the search begins, so only text ` +
          `below it is searched. The file was NOT modified. Set 'within' to a line just above the occurrence you mean.`,
      );
    }
  }

  /**
   * A locator that could not be resolved gets the SAME treatment as one that
   * turned out to be redundant, and for the same reason: `within` only decides
   * anything when `search` is ambiguous. Where the search text occurs exactly
   * once there is no other region to land in, so a broken locator has nothing
   * to break.
   *
   * This used to be fatal. `resolveWithin` threw, several hundred lines before
   * `fallBackToWholeFile` existed to rescue precisely this case, so the two
   * commonest locator problems could never reach it. Measured over 15,152
   * recorded edit_file calls: a locator that was not unique failed 343 times
   * and one absent from the file 265 times, against 47 for the distance guard
   * — the only one that did reach the fallback.
   *
   * The cost was real, not theoretical. Taking the same (file, search) tried
   * BOTH with and without a locator inside one run — 304 such pairs — 96
   * succeeded only WITHOUT it against 63 only WITH it (McNemar p=0.011), and
   * 59% of those 96 died here.
   *
   * Three outcomes, by what the whole file actually says:
   *   one match    the locator was decorative; proceed and say so.
   *   many matches the locator was NEEDED and was unusable; its error is the
   *                one the model has to fix, so raise it.
   *   no match     the search text is the problem, not the locator. Fall
   *                through to the not-found path, whose recovery text quotes
   *                the real file — strictly more useful than a locator
   *                complaint about an edit that could not land anyway.
   */
  if (locatorError) {
    if (match && match.count === 1) {
      // Skips the distance guard and the re-base below, both of which assume a
      // resolved anchor. `anchorAt` is still 0, so the span is already
      // whole-file relative.
      anchorRedundant = true;
    } else if (match && match.count > 1) {
      throw new Error(`${unreadPrefix}${locatorError.message}`);
    }
  }

  // Say plainly that the locator was the problem. Silently ignoring it would
  // teach the model nothing, and it would keep paying for anchors it does not
  // need on the next edit.
  // Two different things land here, so name the right one. A locator that could
  // not be resolved at all is a different mistake from one that resolved and
  // turned out to be unnecessary, and telling the model "it did not contain the
  // search text" about a locator that is not in the file at all would send it
  // looking in the wrong place.
  const anchorRedundantNote = () =>
    anchorRedundant
      ? `[note: ${
          locatorError
            ? `your 'within' locator could not be used (${locatorError.message
                .replace(/^Error: edit_file /, '')
                .replace(/ The file was NOT modified\..*$/, '')
                .trim()}), but the search`
            : `your 'within' locator did not contain the search text, but the search`
        } matched exactly once in ${filePath}, so the locator was not needed and was ignored. ` +
        `Pass 'within' only when 'search' really appears more than once.]
`
      : '';
  if (within && match && !anchorRedundant) {
    const anchorLine = text.slice(0, anchorAt).split('\n').length;
    const matchLine = text.slice(0, anchorAt + match.start).split('\n').length;
    if (matchLine - anchorLine > WITHIN_MAX_LINES && !fallBackToWholeFile()) {
      // A wrong locator that quietly edits a distant region is the worst
      // outcome available here — worse than any error. Refuse instead.
      throw new Error(
        `${unreadPrefix}Error: edit_file refused this edit to ${filePath} — the nearest match for 'search' is ` +
          `${matchLine - anchorLine} lines past your 'within' locator, too far to be the location you meant. ` +
          `The file was NOT modified. Choose a locator immediately above the edit.`,
      );
    }
    // Re-base onto the whole file and collapse to the one occurrence the
    // locator selected, so every downstream guard sees real file offsets and
    // the ambiguity branch cannot re-fire on siblings before the anchor.
    match.start += anchorAt;
    match.end += anchorAt;
    match.count = 1;
  }
  if (!match) {
    // Already applied? The rename the model is retrying may have LANDED on an
    // earlier iteration — the old tokens are gone, the new ones are present.
    // Saying "search string not found" there is true but useless, and it drove
    // a live edit loop until cycle detection bailed. Say what is actually true.
    const key = path.posix.normalize(filePath.split(path.sep).join('/'));
    if (isEditAlreadyApplied(text, search, replace, context?.appliedEdits?.get(key))) {
      context?.editFailureSignatures?.delete(filePath);
      const applied =
        `No change needed: ${filePath} already contains the result of this edit. The text you searched for is ` +
        `gone and your replacement is already present — this change was applied earlier, so the file is ` +
        `already in the state you want.\n\nDo NOT repeat this edit. If the overall task is complete, say so ` +
        `and finish; if other files still need changing, move on to those.`;
      return { newText: null, message: noChangeAnswer(context, filePath, search, replace, applied) };
    }

    // The model's `search` did not match. Two tiers, both measured against 1,700
    // real edits:
    //
    //   APPLY   — only when the match is UNAMBIGUOUS (beats the runner-up by
    //             APPLY_MARGIN distinctive words). Zero wrong regions at that bar.
    //   SUGGEST — otherwise, hand the candidate region to the model to copy into
    //             `search`, and write nothing. A wrong region that happens to
    //             parse is silent corruption the syntax guard cannot see, so a
    //             merely-plausible guess never touches disk.
    const applyTarget = findIntentTarget(text, replace, 0.4, APPLY_MARGIN);
    if (applyTarget) await ensureParser(filePath);
    if (
      applyTarget &&
      text.includes(applyTarget) &&
      applyTarget !== replace &&
      !inferredWriteProblem(text, applyTarget, replace) &&
      // The only structural guard where there is no grammar; the missing-search
      // path already applied it (#163 ML-46).
      isStructurallySafeReplacement(filePath, applyTarget, replace)
    ) {
      // Splice by offset with the replacement in the file's line endings — the
      // string form of String.replace would expand `$&`/`$1` in model text, and
      // an LF replacement dropped into a CRLF file leaves mixed endings.
      const at = text.indexOf(applyTarget);
      const inferredText =
        text.slice(0, at) + applyEol(replace, detectEol(text).eol) + text.slice(at + applyTarget.length);
      if (dropped) refuseDropped(); // an inferred edit writes too
      const inferSyntax = await editWouldBreakSyntax(filePath, text, inferredText);
      if (!inferSyntax.refuse) {
        return {
          newText: inferredText,
          summary:
            `Applied inferred edit to ${filePath}: your 'search' text did not match, but exactly one region ` +
            `unambiguously corresponds to your replacement, so it was used.\n` +
            `Replaced:\n\`\`\`\n${applyTarget}\n\`\`\`\nWith:\n\`\`\`\n${replace}\n\`\`\`\n` +
            `Pass 'search' explicitly next time — it is the exact current text to replace.`,
          prefixNote: '',
          suffixNote: '',
          // Recorded in edit_outcome like any other write: the guard ran and
          // decided, and the tier says how the region was found (#163 ML-71).
          syntax: inferSyntax.verdict,
          tier: 'inferred',
        };
      }
    }

    // Every search line is in the file, in order, but the search left out a
    // line between two of them (usually a comment or blank line). The region
    // is certain here, so name it and the skipped lines, instead of guessing.
    const skipped = findSkippedLinesMatch(text, search);
    if (skipped) {
      recordEditFailure(context, filePath, search, replace);
      throw new Error(`${stalePrefix}${unreadPrefix}${skippedLinesError(filePath, skipped)}`);
    }

    const suggestTarget = findIntentTarget(text, replace, 0.4, SUGGEST_MARGIN);
    if (suggestTarget && text.includes(suggestTarget) && suggestTarget !== replace) {
      recordEditFailure(context, filePath, search, replace);
      throw new Error(
        `${stalePrefix}${unreadPrefix}` +
          suggestRegionError(filePath, suggestTarget, `your 'search' text does not appear in the file`),
      );
    }

    const failureCount = recordEditFailure(context, filePath, search, replace);
    // Third+ identical failure: findIntentTarget already ran above at the
    // default confidence and either found nothing or found `replace` itself
    // (a no-op) — both dead ends at that threshold. Retry looser rather than
    // just repeating the same hint a model has already ignored twice.
    if (failureCount >= 3) {
      // A LOW-confidence fuzzy match (0.2) writing to disk after repeated
      // failures was the weakest guess in the tool. The matcher is wrong
      // about the region 30% of the time it commits at ANY threshold, so
      // this now suggests the region instead of rewriting it.
      const looseTarget = findIntentTarget(text, replace, 0.2);
      if (looseTarget && text.includes(looseTarget) && looseTarget !== replace) {
        throw new Error(
          stalePrefix +
            unreadPrefix +
            suggestRegionError(
              filePath,
              looseTarget,
              `your 'search' text still does not appear in the file after ${failureCount} attempts`,
            ),
        );
      }
    }

    const grepHint2 = buildGrepHint(text, search) ?? buildGrepHint(text, replace);
    const nearest = findNearestMatch(text, search);
    const hint = grepHint2
      ? `\n\n${grepHint2.replace('<file>', filePath)}`
      : nearest
        ? `\n\nNearest matching region in the file (use this as your search string):\n\`\`\`\n${nearest}\n\`\`\``
        : '\n\nCall read_file to see the exact current content.';
    if (failureCount >= 2) {
      throw new Error(
        `${stalePrefix}${unreadPrefix}Error: edit_file failed AGAIN — you resubmitted the EXACT SAME search and replace ` +
          `text as your last call to ${filePath}, which failed for the same reason. Repeating an identical call ` +
          `will never work. You MUST call read_file on ${filePath} right now and copy the CURRENT text VERBATIM ` +
          `into search.${hint}`,
      );
    }
    throw new Error(
      `${stalePrefix}${unreadPrefix}Error: edit_file failed — search string not found in ${filePath}. The file was NOT modified.${hint}`,
    );
  }
  // The search matched: this edit would write, so a dropped definition is real
  // -- unless the edit deletes it whole.
  if (dropped && !(match.count === 1 && deletesWholeDefinitions(text, match.start, match.end, replace))) {
    refuseDropped();
  }
  if (match.count > 1) {
    // replace_all: the caller wants EVERY occurrence changed. Each occurrence
    // is spliced at its own span with its own adapted replacement (a tolerance
    // tier can match occurrences that differ in whitespace; splitting on the
    // first one's bytes left those untouched but counted them as replaced),
    // by offset so `$&`/`$1` in model text stay literal. It gets the guards a
    // single edit gets: an occurrence inside a longer word (`greet` in
    // `greeting`) is a different name and is left alone, and the result must
    // parse and must not shadow a top-level definition.
    if (replaceAll) {
      const all = findEditMatches(text, search, replace, matchOptions);
      // Occurrences that overlap (`x/m/x` in `x/m/x/m/x`, one per line) cannot
      // all be replaced; changing some while reporting all would misstate the
      // edit (ML-28).
      if (match.count > all.length) {
        recordEditFailure(context, filePath, search, replace);
        throw new Error(
          `${unreadPrefix}Error: edit_file refused this edit to ${filePath} — your search occurs ${match.count} ` +
            `times, and some of those occurrences overlap, so replace_all cannot change each one. The file was NOT ` +
            `modified. Search for text that does not overlap itself, or make the edits one at a time with 'within'.`,
        );
      }
      const whole = all.filter((m) => tokenSplit(text, m.start, m.end) === null);
      const inWords = all.length - whole.length;
      if (whole.length === 0) {
        recordEditFailure(context, filePath, search, replace);
        throw new Error(
          `${unreadPrefix}Error: edit_file refused this edit to ${filePath} — every one of the ${all.length} ` +
            `occurrences of your search is part of a longer word, so replacing them would splice into tokens. ` +
            `The file was NOT modified. Search for whole identifiers or lines.`,
        );
      }
      let newTextAll = text;
      for (const m of [...whole].reverse()) {
        newTextAll = newTextAll.slice(0, m.start) + m.replacement + newTextAll.slice(m.end);
      }
      const allSyntax = await editWouldBreakSyntax(filePath, text, newTextAll);
      if (allSyntax.refuse) {
        recordEditFailure(context, filePath, search, replace);
        throw new Error(`${unreadPrefix}${allSyntax.message}`);
      }
      const dupAll = introducedTopLevelDuplicate(filePath, text, newTextAll);
      if (dupAll) {
        recordEditFailure(context, filePath, search, replace);
        throw new Error(`${unreadPrefix}${shadowDefinitionError(filePath, dupAll)}`);
      }
      clearEditFailure(context, filePath);
      const skippedNote = inWords
        ? `; ${inWords} more inside longer words (e.g. \`${wordAround(text, all.find((m) => !whole.includes(m))!)}\`) left unchanged`
        : '';
      return {
        newText: newTextAll,
        summary: `File edited: ${filePath} (replace_all — ${whole.length} occurrences replaced${skippedNote})`,
        syntax: allSyntax.verdict,
        tier: match.tier,
        prefixNote: matchToleranceNote(match, filePath, text, search),
        suffixNote: '',
      };
    }
    // Ambiguity is counted at the tier that matched: if the search is unique
    // byte-for-byte it is unique, full stop, even when a laxer tier would have
    // found siblings. Only a search that NEEDED the tolerance is judged by it.
    const where = match.tier === 'exact' ? '' : ` (ignoring ${TIER_LABEL[match.tier]})`;
    // Order matters: this message is read at the moment the model decides what
    // to do next, and it used to present `replace_all` as a coequal escape from
    // ambiguity. It is the cheaper of the two options — "add surrounding
    // context" is exactly what a small model cannot do — so models took it.
    // Live: granite4.1:3b answered "appears 20 times" with replace_all and
    // rewrote all twenty validators when the task named one. It reported
    // success; nothing downstream could see the damage.
    //
    // `within` leads because it resolves the ambiguity WITHOUT enlarging
    // `search`, so there is nothing extra to mirror into `replace`.
    const locatorHint = buildWithinHint(text, search, match.start);
    throw new Error(
      `${unreadPrefix}Error: edit_file failed — search string appears ${match.count} times in ${filePath}${where}. ` +
        `The file was NOT modified.\n\n` +
        `FIX: add \`within\` — unique text just ABOVE the one you mean (the enclosing class/def line, a docstring, ` +
        `a comment). \`search\` then matches only after it, and stays exactly as you already wrote it.` +
        `${locatorHint}\n\n` +
        `Only if you truly intend to change all ${match.count} places: \`replace_all: true\` rewrites EVERY ` +
        `occurrence in ${filePath}. That is ${match.count} separate edits — do not use it to escape this error.`,
    );
  }

  // Token-boundary guard. An exact substring match still corrupts the file when
  // the search string starts or ends in the MIDDLE of an identifier, because
  // the splice cuts a token in half. Live v0.119 dogfood corruption: the model
  // searched `greet(name: string): s` (ending inside `string`) and replaced it
  // with `welcome(name: string)`, leaving `export function welcome(name: string)tring): string {`.
  // Bracket balance was preserved, so the structural guard could not see it —
  // the defect is lexical, not structural. Requiring the match to align with
  // token boundaries also blocks the classic rename hazard (search `greet`
  // silently mangling `greeting`).
  const matchStart = match.start;
  const matchEnd = match.end;
  const matchedText = text.slice(matchStart, matchEnd);
  const edge = tokenSplit(text, matchStart, matchEnd);
  if (edge) {
    recordEditFailure(context, filePath, search, replace);
    const context40 = text.slice(Math.max(0, matchStart - 20), Math.min(text.length, matchEnd + 20));
    throw new Error(
      `Error: edit_file refused this edit to ${filePath} — the search string ${edge} in the middle of a ` +
        `word, so replacing it would splice into a token and corrupt the file. The file was NOT modified.\n\n` +
        `Your search matched here:\n\`\`\`\n${context40}\n\`\`\`\n\n` +
        `Extend your search string to whole tokens (start and end at a word boundary — include the complete ` +
        `identifier, and ideally the full line or block you intend to change), then retry.`,
    );
  }

  // Splice by SPAN, never by String.replace: the span is what the tolerance
  // tiers resolved, and slicing keeps `$&`-style sequences in the replacement
  // as literal text.
  const splice = (withText: string) => text.slice(0, matchStart) + withText + text.slice(matchEnd);
  const replacement = match.replacement;
  const rawNewText = splice(replacement);

  // Syntax guard — the general invariant behind the structural and lexical
  // guards above: an edit must not make a parsing file stop parsing. Catches
  // what the cheaper rules cannot, e.g. a model sending regex-ESCAPED source
  // (`function welcome\(name: s\)`) — balanced, token-aligned, and complete
  // garbage (live v0.119 dogfood, llama3.2). Fails open when no grammar
  // applies, so unsupported languages behave exactly as before.
  let newText = rawNewText;
  let duplicateTrimNote = '';

  // DUPLICATED-TAIL REPAIR. A very common weak-model mistake: `search` names the
  // block HEADER but `replace` restates the whole block — header AND body —
  // because the model is thinking "here is what the code should look like".
  // Substituting then duplicates the body and the file stops parsing.
  //
  // Live v0.119, qwen2.5-coder adding a JSDoc comment:
  //   search  = "export function welcome(name: string): string {"
  //   replace = "/** … */\nexport function welcome(…): string {\n  return …;\n}"
  // The trailing part of `replace` after the search text is EXACTLY the text
  // that already follows the match in the file, so it is provably redundant.
  // Trim it and the edit is precisely what the model meant: an insertion.
  const searchIdxInReplace = replacement.indexOf(matchedText);
  if (searchIdxInReplace !== -1) {
    const trailing = replacement.slice(searchIdxInReplace + matchedText.length);
    const afterMatch = text.slice(matchEnd);
    if (trailing.length > 0 && afterMatch.startsWith(trailing)) {
      const trimmedReplace = replacement.slice(0, searchIdxInReplace + matchedText.length);
      const trimmedText = splice(trimmedReplace);
      const trimmedSyntax = await editWouldBreakSyntax(filePath, text, trimmedText);
      const originalSyntax = await editWouldBreakSyntax(filePath, text, rawNewText);
      // Rewrite when the trim rescues the edit -- and also when the duplicate
      // still parses (#160 ML-04): a Python method body restated after an
      // insertion parses fine twice, so it was written twice and reported
      // "File edited" (128 of 5,662 recorded successes; 77 of 88 duplicated
      // blocks were still in the file at the end of the run). That second
      // case is limited to languages the syntax check covers and to a restated
      // tail of at least one whole line. Unparsed files (.rst, templates) keep
      // the old rule: their recorded cases were a deliberately added closing
      // tag, not a restatement.
      const restatesWholeLines = trailing.includes('\n') && trailing.trim() !== '';
      const parsedLanguage = originalSyntax.verdict !== 'unchecked';
      if (
        !trimmedSyntax.refuse &&
        (originalSyntax.refuse || (parsedLanguage && !originalSyntax.refuse && restatesWholeLines))
      ) {
        newText = trimmedText;
        duplicateTrimNote =
          `[note: your 'replace' restated text that already follows the match (the block body), which would ` +
          `have duplicated it. The redundant tail was trimmed and the edit applied as an insertion. To ADD ` +
          `text, put the anchor in 'search' and repeat it at the start of 'replace', followed by only the new ` +
          `text.]\n`;
      }
    }
  }

  const syntax = await editWouldBreakSyntax(filePath, text, newText);
  let escapeRecoveryNote = '';
  if (syntax.refuse) {
    // Same code-as-text escape recovery as write_file — the replace text
    // arrived as an escaped string (`def multiply(a, b):\n    return a * b`
    // with literal backslash-n). Decode, and keep it only if the parse gate
    // proves the decode fixed the file.
    const recovered =
      context?.config?.codeAsTextRecoveryEnabled === true
        ? await tryLiteralEscapeRecovery(filePath, text, newText)
        : null;
    if (recovered === null) {
      recordEditFailure(context, filePath, search, replace);
      throw new Error(`${unreadPrefix}${syntax.message}`);
    }
    newText = recovered;
    escapeRecoveryNote =
      `\n[note: your replace text contained literal \\n escape sequences where line breaks belong. They were ` +
      `decoded to real newlines and the decoded file parses cleanly. Send replace text with real line breaks, ` +
      `not \\n escapes.]`;
  }

  // Shadow-definition guard. A weak model told to CHANGE an existing top-level
  // value often ADDS a second definition instead of editing the first — anchoring
  // on a nearby comment — leaving the original below it. The later definition
  // wins, so the "fix" is a silent no-op that still PARSES (the syntax guard can't
  // see it). Live: gemma4 on django-10914 added `FILE_UPLOAD_PERMISSIONS = 0o644`
  // above the existing `= None`, read the diff, declared success, and committed a
  // patch that changed nothing. Refuse the edit and point at the real target.
  const dup = introducedTopLevelDuplicate(filePath, text, newText);
  if (dup) {
    recordEditFailure(context, filePath, search, replace);
    throw new Error(`${unreadPrefix}${shadowDefinitionError(filePath, dup)}`);
  }

  return {
    newText,
    prefixNote: anchorRedundantNote() + matchToleranceNote(match, filePath, text, search) + duplicateTrimNote,
    suffixNote: escapeRecoveryNote,
    // After an escape recovery the ORIGINAL verdict was 'refuse'; the recovery
    // only proceeds when the decoded text parses, so report that, not the
    // verdict of the text we threw away.
    syntax: escapeRecoveryNote ? 'ok' : syntax.verdict,
    tier: match?.tier,
  };
}

/**
 * Files where a second top-level definition silently replaces the first.
 * Elsewhere a repeated `NAME =` at column 0 is something else: Markdown prose,
 * a TOML key under another table, a shell or Makefile reassignment (#162 ML-44).
 */
const SHADOW_GUARDED = /\.(?:py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i;

/**
 * Top-level (column-0) definitions in `text`: assignments (`X =`, `X: T =`),
 * Python `def`/`class`, and JS/TS `function`/`class`/`const`/`let`/`var`. Maps
 * name → the 1-based lines it's defined on. Column-0-only keeps it to module
 * scope (indented = inside a function/class/block, a different namespace) and
 * dodges the tree-sitter-scope ambiguity of the flat symbol list.
 *
 * Not definitions: a line inside a Python triple-quoted string, and an
 * assignment built on the name's prior value (`x = f(x)`), which needs the
 * earlier one to exist (#162 ML-44, ML-70).
 */
function topLevelDefs(text: string): Map<string, number[]> {
  const defs = new Map<string, number[]>();
  const add = (name: string, line: number): void => {
    const arr = defs.get(name);
    if (arr) arr.push(line);
    else defs.set(name, [line]);
  };
  const lines = text.split('\n');
  let inString: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const startsInString = inString !== null;
    for (const q of ln.match(/"{3}|'{3}/g) ?? []) {
      if (inString === null) inString = q;
      else if (q === inString) inString = null;
    }
    if (startsInString || ln.length === 0 || /^\s/.test(ln)) continue; // module scope only
    let m: RegExpMatchArray | null;
    // NAME = ... or NAME: Type = ...  (excludes ==, +=, <=, etc. via the =(?![=]) tail)
    if ((m = ln.match(/^([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=(?!=)/))) {
      // `x` or `x.attr` on the right reads the prior value; `obj.x` does not.
      const reads = ln
        .slice(m[0].length)
        .split(/[^\w$.]+/)
        .some((tok) => tok === m![1] || tok.startsWith(`${m![1]}.`));
      if (!reads) add(m[1], i + 1);
    } else if ((m = ln.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)/))) add(m[1], i + 1);
    else if ((m = ln.match(/^class\s+([A-Za-z_]\w*)/))) add(m[1], i + 1);
    else if (
      (m = ln.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/))
    )
      add(m[1], i + 1);
  }
  return defs;
}

/** Which edge of `text[start, end)` cuts through a word, or null when the span
 *  starts and ends on token boundaries. */
function tokenSplit(text: string, start: number, end: number): 'starts' | 'ends' | 'starts and ends' | null {
  const isWordChar = (c: string | undefined) => c !== undefined && /\w/.test(c);
  const splitsStart = isWordChar(text[start - 1]) && isWordChar(text[start]);
  const splitsEnd = end > start && isWordChar(text[end - 1]) && isWordChar(text[end]);
  return splitsStart && splitsEnd ? 'starts and ends' : splitsStart ? 'starts' : splitsEnd ? 'ends' : null;
}

/** The whole word containing a match, for naming a skipped occurrence. */
function wordAround(text: string, m: { start: number; end: number }): string {
  let s = m.start;
  let e = m.end;
  while (s > 0 && /\w/.test(text[s - 1])) s--;
  while (e < text.length && /\w/.test(text[e])) e++;
  return text.slice(s, e).trim();
}

interface ShadowDuplicate {
  name: string;
  lines: number[];
  /** Whether the line the edit added is the last definition, so the one that wins. */
  addedLast: boolean;
}

/** The refusal for an edit that would add a second top-level definition. */
function shadowDefinitionError(filePath: string, dup: ShadowDuplicate): string {
  // Which line wins depends on where the edit put its line (#162 ML-70).
  const earlier = dup.lines.slice(0, -1);
  const effect = dup.addedLast
    ? `Your line comes last, so it takes effect, but it leaves the earlier definition (line` +
      `${earlier.length > 1 ? 's' : ''} ${earlier.join(', ')}) as dead code that still reads as the value.`
    : `The LAST top-level definition wins, so adding a second \`${dup.name}\` is usually a no-op — the existing ` +
      `line overrides the one you added.`;
  return (
    `Error: edit_file refused this edit to ${filePath} — it would define \`${dup.name}\` at the ` +
    `top level ${dup.lines.length} times (lines ${dup.lines.join(', ')}), which it isn't in the current file. ` +
    `${effect} To CHANGE an existing top-level \`${dup.name}\`, put its CURRENT line ` +
    `in \`search\` and the new version in \`replace\` (do not add a second definition). The file was NOT modified.`
  );
}

/** A top-level name the edit newly duplicated: present ≥2× in `newText` and more
 *  times than in `oldText`. Null when the edit introduced no such shadow, or the
 *  file is not one where a later definition replaces an earlier one. */
function introducedTopLevelDuplicate(filePath: string, oldText: string, newText: string): ShadowDuplicate | null {
  if (!SHADOW_GUARDED.test(filePath)) return null;
  const before = topLevelDefs(oldText);
  const after = topLevelDefs(newText);
  for (const [name, lines] of after) {
    if (lines.length >= 2 && lines.length > (before.get(name)?.length ?? 0)) {
      const oldLines = oldText.split('\n');
      const kept = new Set((before.get(name) ?? []).map((n) => oldLines[n - 1]));
      const newLines = newText.split('\n');
      return { name, lines, addedLast: !kept.has(newLines[lines[lines.length - 1] - 1]) };
    }
  }
  return null;
}

/** How a tier's tolerance reads in an ambiguity error. */
const TIER_LABEL: Record<MatchTier, string> = {
  exact: '',
  eol: 'line-ending differences',
  'trailing-space': 'trailing whitespace',
  indent: 'indentation',
  'blank-lines': 'blank lines',
};

/**
 * A capped diff to append to a successful edit_file result, or '' when disabled.
 * Gated by `editFile.resultDiffChars` (0 = off) so the outcome-visibility change is
 * measurable as an A/B rather than shipped on a guess. Truncates on a line boundary
 * so the model never sees a half-line of diff.
 */
export function editDiffSuffix(patch: string | null, context?: ToolExecutorContext): string {
  const cap = context?.config?.editResultDiffChars ?? 0;
  if (cap <= 0 || !patch) return '';
  let shown = patch;
  if (patch.length > cap) {
    const cut = patch.lastIndexOf('\n', cap);
    shown = patch.slice(0, cut > 0 ? cut : cap) + '\n… (diff truncated)';
  }
  return `\nWhat changed (verify this is what you intended):\n${shown}`;
}

export async function deleteFile(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const filePath = input.path as string;
  const pathError = validateFilePath(filePath);
  if (pathError) throw new Error(pathError);
  // `app/x` with the root at /app and no app/ folder (#670).
  const prefixError = workspaceNamePrefixRefusal(filePath, context);
  if (prefixError) throw new Error(prefixError);
  const protectedError = isProtectedWritePath(filePath);
  if (protectedError) throw new Error(protectedError);
  if (isSensitiveFile(filePath)) {
    throw new Error(
      `Error: "${filePath}" appears to contain secrets or credentials. The agent is not permitted to delete this file.`,
    );
  }
  // Judged again on the file the path really reaches (a link, an 8.3 short name).
  const realError = realPathRefusal(resolveRootUri(context).fsPath, filePath, 'write');
  if (realError) throw new Error(realError);

  if (isAuditModeActive(context)) {
    await getDefaultAuditBuffer().deleteFile(filePath, (p) => readDiskViaWorkspace(context, p));
    getAuditDecorationProvider()?.refresh();
    context?.recordOutcome?.(mutated(filePath, 'audit'));
    return `File deleted: ${filePath} (buffered for audit review)`;
  }

  const fileUri = Uri.joinPath(resolveRootUri(context), filePath);

  if (context?.editTimeline && !context.cwd) {
    const original = await readDiskViaWorkspace(context, filePath);
    context.editTimeline.record(filePath, original, '');
  }

  await workspace.fs.delete(fileUri, { useTrash: true });
  context?.recordOutcome?.(mutated(filePath));
  return `File deleted: ${filePath}`;
}

export async function listDirectory(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const dirPath = (input.path as string) || '.';
  // `.` is the workspace root itself — skip validation for the empty
  // path, otherwise run the same relative-path guard every other file
  // tool uses. Cycle-2 audit: this used to accept raw paths without
  // validateFilePath, so a crafted input like `../../..` or an
  // absolute path could at least attempt a readDirectory outside
  // the workspace boundary. VS Code's fs layer enforces workspace
  // trust independently, but belt-and-suspenders is the right shape.
  if (dirPath !== '.' && dirPath !== '') {
    const pathError = validateFilePath(dirPath) ?? realPathRefusal(resolveRootUri(context).fsPath, dirPath, 'read');
    if (pathError) throw new Error(pathError);
  }
  const dirUri = Uri.joinPath(resolveRootUri(context), dirPath);
  const entries = await workspace.fs.readDirectory(dirUri);
  return entries.map(([name, type]) => `${type === 2 ? '📁 ' : '📄 '}${name}`).join('\n');
}

/**
 * After a successful write or edit, the model's memory of the file is behind
 * the file. Record that (ToolExecutorContext.editedSinceRead) so a later
 * edit_file miss can say "this file changed since you read it" instead of a
 * bare "not found". Success is the mutation summary line; audit-buffered
 * writes count too, since the model edits against the buffered content.
 */
/**
 * A call that changed the file makes the model's earlier read stale. Decided
 * from the call's outcome (ADR-008): matching the "File edited:" line missed
 * inferred edits, whose summary replaces it (#362).
 */
function markWrittenSinceRead(exec: ToolExecutor): ToolExecutor {
  return async (input, context) => {
    if (!context?.editedSinceRead) return exec(input, context);
    let outcome: ToolOutcome | undefined;
    const inner = context.recordOutcome;
    const ctx: ToolExecutorContext = {
      ...context,
      recordOutcome: (o) => {
        outcome = o;
        inner?.(o);
      },
    };
    const result = await exec(input, ctx);
    for (const p of changedFiles(outcome)) {
      context.editedSinceRead.add(p);
      // write_file replaces the whole file, so earlier edits say nothing about it.
      if (typeof input.search !== 'string' || typeof input.replace !== 'string') {
        context.appliedEdits?.delete(p);
        continue;
      }
      const edits = context.appliedEdits?.get(p) ?? [];
      edits.push({ search: input.search, replace: input.replace });
      context.appliedEdits?.set(p, edits);
    }
    return result;
  };
}

/**
 * A successful read refreshes the model's memory of the file, whichever path
 * served it (disk or the audit buffer): it is no longer "edited since read".
 */
function markRead(exec: ToolExecutor): ToolExecutor {
  return async (input, context) => {
    const result = await exec(input, context);
    const p = typeof input.path === 'string' ? input.path : undefined;
    if (p) {
      const key = path.posix.normalize(p.split(path.sep).join('/'));
      context?.filesReadThisTurn?.add(key);
      context?.editedSinceRead?.delete(key);
    }
    return result;
  };
}

export const fsTools: RegisteredTool[] = [
  { definition: readFileDef, executor: markRead(readFile), requiresApproval: false },
  { definition: writeFileDef, executor: markWrittenSinceRead(writeFile), requiresApproval: true },
  { definition: editFileDef, executor: markWrittenSinceRead(editFile), requiresApproval: true },
  { definition: deleteFileDef, executor: deleteFile, requiresApproval: true },
  { definition: listDirectoryDef, executor: listDirectory, requiresApproval: false },
];
